// biome-ignore-all lint/suspicious/noConsole: the live check's report goes to stdout.
/**
 * #1417 live check: 30 guest screenshots in a row, no model, under the VM lock. The loop and
 * what passes: `scripts/c1-shot-loop-core.ts`.
 *
 * Usage (the coordinator runs it; never in CI):
 *
 *   pnpm exec tsx scripts/c1-shot-loop.ts [--token-file PATH] [--count N]
 *
 * Steps:
 *   1. Under the VM lock, with the guest up and signed in (as for any C1 step), deploy this
 *      checkout's agent: `agent/bootstrap/deploy-to-vm.sh "$PWD/agent"`. It copies the package,
 *      starts myco-agent in the interactive session, writes a fresh token to `~/.myco-token`
 *      and verifies ping.
 *   2. Run this script from the checkout. It takes the VM lock unless an ancestor holds it (exit
 *      10 if another driver does), reads the agent token from the token file (default
 *      `~/.myco-token`, never the environment), opens the SSH tunnel, and runs the loop.
 *   3. Check: exit 0; `failed: 0`; `keyTraceRan: true`; `pngReadBack: true`; `agentManifest`
 *      equal to the branch's own (`src/baseline/agent-manifest.ts` over `agent/myco_agent`).
 *   4. Post the JSON report on #1417. Shots stay under `C:\myco\plan-shots\<runId>\`.
 *
 * Exit codes: 0 every shot saved; 1 any shot failed; 3 could not reach the agent; 10 VM locked.
 * Every line printed passes through `redactToken`.
 */
import process from "node:process";
import {
  DEFAULT_TOKEN_FILE,
  readTokenFile,
  redactToken,
  tokenFileFromArgv,
  tunnelOptionsFor,
} from "../src/integration/session-info-core.ts";
import { acquireVmLockUnlessOwnedByAncestor, VmLockedError } from "../src/integration/vm-lock.ts";
import { AgentClient, SshTunnel } from "../src/win/agent-client.ts";
import { runShotLoop, SHOT_LOOP_COUNT, shotLoopRunId } from "./c1-shot-loop-core.ts";

function countFromArgv(argv: string[]): number {
  const i = argv.indexOf("--count");
  if (i === -1) return SHOT_LOOP_COUNT;
  const count = Number(argv[i + 1]);
  if (!Number.isSafeInteger(count) || count < 1 || count > 200) {
    throw new Error("usage: --count needs an integer 1-200");
  }
  return count;
}

async function main(argv: string[]): Promise<number> {
  let secret = "";
  const say = (text: string): void => console.log(redactToken(text, secret));
  const message = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  let count: number;
  let tokenFile: string;
  try {
    count = countFromArgv(argv);
    tokenFile = tokenFileFromArgv(argv) ?? DEFAULT_TOKEN_FILE;
  } catch (error) {
    say(message(error));
    return 3;
  }

  let lock: ReturnType<typeof acquireVmLockUnlessOwnedByAncestor>;
  try {
    lock = acquireVmLockUnlessOwnedByAncestor({ driver: "c1-shot-loop.ts" });
  } catch (error) {
    say(
      error instanceof VmLockedError
        ? `REFUSED_VM_LOCKED: holder ${error.holder}`
        : `REFUSED_VM_LOCKED: ${message(error)}`,
    );
    return 10;
  }

  try {
    secret = readTokenFile(tokenFile);
    const tunnel = new SshTunnel(tunnelOptionsFor(secret, process.env));
    try {
      await tunnel.start();
      const client = new AgentClient(tunnel, { token: secret });
      const report = await runShotLoop(client, { runId: shotLoopRunId(new Date()), count });
      say(JSON.stringify(report, null, 2));
      return report.pass ? 0 : 1;
    } finally {
      await tunnel.stop();
    }
  } catch (error) {
    say(message(error));
    return 3;
  } finally {
    lock?.release();
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 3;
  },
);
