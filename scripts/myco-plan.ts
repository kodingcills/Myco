/**
 * `myco plan run`: run a plan through operator approval, then the real gate (#1224 slice 3).
 * Operator CLI only, never an agent tool.
 *
 *   pnpm myco-plan run (--plan <file> | --recorded <file> --goal <text>) --evidence-root <dir>
 *     --run <runId> (--agent scripted:<file> | --agent real --agent-kind <kind> --model <id>
 *     (--replay <trace> | --live --secrets-file <path> --spend-cap-usd <n>
 *     --policy-config <file> --guest-vm <dir>)) (--approve-all | --approvals <file>)
 *     --trace <file>
 *
 * `--live` acts on the C1 Windows guest (slice 5b-2): this entry passes the real guest
 * connection (`c1ShellGuest`) as the `guest` seam, never a `desktop`, built from Node's own
 * process functions, `SshTunnel` and `AgentClient`. Nothing opens until a live step runs, after
 * approval and the key read; the tunnel and the Cua channel are closed when the run ends. The
 * VM is never reset. Guest set-up progress goes to stderr; the agent token never does.
 *
 * `--live --model-route subscription` (#1224) drives the model through headless Claude Code on
 * the Claude subscription instead of the Messages API: no `--secrets-file`, no
 * `--spend-cap-usd`. Only then does this entry also hand in the subscription seam
 * (`scripts/myco-plan-subscription.ts`: Node's `spawn`, `claude`, and the parent environment,
 * whose names the transport's preflight checks and of which only allowlisted names reach the
 * child). Every other run gets exactly the guest seam, as before.
 *
 *   pnpm myco-plan propose --goal <text> --out <file> --model <id> --secrets-file <path>
 *     --spend-cap-usd <n>
 *
 * `propose` (slice 6) asks the live model for a plan and writes its raw reply to `--out` as a
 * recording; it reaches `planProposeMain` through `planRunProcess` with the same argv, and uses
 * the default text-only Messages client (`src/baseline/plan-text-model.ts`). It never opens the
 * guest. Its key comes from `--secrets-file` only, never from the environment.
 *
 *   pnpm myco-plan preflight --guest-vm <dir> --evidence-root <dir>
 *
 * `preflight` runs `run --live`'s once-per-run guest set-up through the same `c1ShellGuest`
 * (`guest.preflight`) and stops after the agent's identity check, then closes the tunnel. It
 * reads no key, plan or policy config and runs no step.
 *
 * #1354: both deploy the myco-agent in this checkout to the guest (`agent/`, through
 * `agent/bootstrap/deploy-to-vm.sh --agent-only`) before starting it, and refuse an agent that
 * reports another manifest hash. `agentIdentity` puts both hashes in the run trace.
 *
 * See docs/planner/plan-run.md. All logic lives in src/planner/cli.ts; `planRunProcess` never
 * rejects, so an unexpected failure exits 9 with fixed text, never with a stack trace.
 */
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { c1ShellGuest } from "../src/planner/c1-guest.ts";
import { planRunProcess } from "../src/planner/cli.ts";
import { AgentClient, SshTunnel } from "../src/win/agent-client.ts";
import { shellSubscriptionSeam } from "./myco-plan-subscription.ts";

const guest = c1ShellGuest({
  shell: {
    execFileSync,
    spawn,
    sleep,
    log: (...args) => process.stderr.write(`myco plan run: guest: ${args.map(String).join(" ")}\n`),
  },
  transport: {
    newTunnel: ({ configFile }) => new SshTunnel({ configFile }),
    overTunnel: (tunnel, config) => AgentClient.overTunnel(tunnel as SshTunnel, config),
  },
});

try {
  // `preflight` gets the guest check only, plus the subscription seam only when
  // `--probe-subscription` is explicitly passed; every other subcommand gets the guest connection.
  if (process.argv[2] === "preflight")
    await planRunProcess(process.argv.slice(2), process, {
      preflight: guest.preflight,
      ...(process.argv.includes("--probe-subscription")
        ? { subscription: shellSubscriptionSeam() }
        : {}),
    });
  // The subscription seam is handed in only when the route flag is given, so the API route's
  // call is unchanged; the flag's value is still checked by the command itself.
  else if (process.argv.includes("--model-route"))
    await planRunProcess(process.argv.slice(2), process, {
      guest: guest.connect,
      agentIdentity: guest.agentIdentity,
      subscription: shellSubscriptionSeam(),
    });
  else
    await planRunProcess(process.argv.slice(2), process, {
      guest: guest.connect,
      agentIdentity: guest.agentIdentity,
    });
} finally {
  await guest.close().catch(() => {});
}
