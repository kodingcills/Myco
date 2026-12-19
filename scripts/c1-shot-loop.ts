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
 *   1. With the guest up and signed in (as for any C1 step), run this script from the checkout.
 *      #1433: it takes the VM lock ONCE (unless an ancestor holds it; exit 10, nothing deployed,
 *      if another driver does) and holds it until it exits, across both:
 *      a. the deploy of this checkout's agent, `agent/bootstrap/deploy-to-vm.sh "$PWD/agent"`,
 *         which copies the package, starts myco-agent in the interactive session, verifies ping
 *         and writes a fresh token to the token file (`MYCO_TOKEN_OUT`, set to the path given
 *         by `--token-file`, default `~/.myco-token`); exit 4 if it fails;
 *      b. the loop: it reads the token from that file (never the environment), opens the SSH
 *         tunnel and takes the shots.
 *      So no other job can take the VM between the deploy and the loop. Do not deploy by hand
 *      first.
 *   2. Check: exit 0; `failed: 0`; `keyTraceRan: true`; `pngReadBack: true`; `agentManifest`
 *      equal to the branch's own (`src/baseline/agent-manifest.ts` over `agent/myco_agent`).
 *   3. Post the JSON report on #1417. Shots stay under `C:\myco\plan-shots\<runId>\`.
 *
 * Exit codes: 0 every shot saved; 1 any shot failed; 3 could not reach the agent; 4 the deploy
 * failed; 10 VM locked. Every line printed passes through `redactToken`.
 */
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TOKEN_FILE,
  readTokenFile,
  redactToken,
  tokenFileFromArgv,
  tunnelOptionsFor,
} from "../src/integration/session-info-core.ts";
import { acquireVmLockUnlessOwnedByAncestor } from "../src/integration/vm-lock.ts";
import { AgentClient, SshTunnel } from "../src/win/agent-client.ts";
import {
  runShotLoop,
  runShotLoopUnderLock,
  SHOT_LOOP_COUNT,
  shotLoopDeployCommand,
  shotLoopRunId,
} from "./c1-shot-loop-core.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The full deploy's budget: it may fetch the guest's wheels and retries its copy (TIF-220). */
const DEPLOY_TIMEOUT_MS = 900_000;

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

  const deploy = shotLoopDeployCommand(REPO_ROOT, tokenFile);
  return runShotLoopUnderLock({
    acquireLock: () => acquireVmLockUnlessOwnedByAncestor({ driver: "c1-shot-loop.ts" }),
    deploy: () => {
      // The deploy's stdout is dropped; its stderr reaches the operator. It is handed a token
      // file path, never a token.
      execFileSync(deploy.file, deploy.args, {
        env: { ...process.env, ...deploy.env },
        stdio: ["ignore", "ignore", "inherit"],
        timeout: DEPLOY_TIMEOUT_MS,
      });
    },
    readToken: () => {
      secret = readTokenFile(tokenFile);
      return secret;
    },
    loop: async (token) => {
      const tunnel = new SshTunnel(tunnelOptionsFor(token, process.env));
      try {
        await tunnel.start();
        const client = new AgentClient(tunnel, { token });
        return await runShotLoop(client, { runId: shotLoopRunId(new Date()), count });
      } finally {
        await tunnel.stop();
      }
    },
    say,
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 3;
  },
);
