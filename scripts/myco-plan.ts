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
 * (`guest.preflight`) and stops after the agent ping, then closes the tunnel. It reads no key,
 * plan or policy config and runs no step.
 *
 * See docs/planner/plan-run.md. All logic lives in src/planner/cli.ts; `planRunProcess` never
 * rejects, so an unexpected failure exits 9 with fixed text, never with a stack trace.
 */
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { c1ShellGuest } from "../src/planner/c1-guest.ts";
import { planRunProcess } from "../src/planner/cli.ts";
import { AgentClient, SshTunnel } from "../src/win/agent-client.ts";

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
  // `preflight` gets the guest check only; every other subcommand gets the guest connection.
  if (process.argv[2] === "preflight")
    await planRunProcess(process.argv.slice(2), process, { preflight: guest.preflight });
  else await planRunProcess(process.argv.slice(2), process, { guest: guest.connect });
} finally {
  await guest.close().catch(() => {});
}
