// biome-ignore-all lint/suspicious/noConsole: the live check's report goes to stdout.
/**
 * #1418 live check: each candidate key sent to Cua's `press_key` in a Calc cell editor, with a
 * guest screenshot before and after it. No model. What it sends and what passes:
 * `scripts/c1-key-shot-check-core.ts`.
 *
 * Usage (the coordinator runs it, under the VM lock; never in CI, never by a builder):
 *
 *   pnpm exec tsx scripts/c1-key-shot-check.ts --out DIR [--vm DIR] [--token-file PATH]
 *
 * Steps:
 *   1. Under the VM lock, with the guest up and signed in (as for any C1 step), and #1417's
 *      screenshot fix on the branch: deploy this checkout's agent,
 *      `agent/bootstrap/deploy-to-vm.sh "$PWD/agent"`. It copies the package, starts myco-agent
 *      in the interactive session, writes a fresh token to `~/.myco-token` and verifies ping.
 *   2. Run this script from the checkout with `--out` set to a new host folder (for example
 *      `myco-runs/c1-keyshot-001`). It takes the VM lock unless an ancestor holds it (exit 10
 *      if another driver does), reads the agent token from the token file (default
 *      `~/.myco-token`, never the environment), opens the SSH tunnel, ends any Calc left open,
 *      stages a one-cell CSV and the plan run's Calc profile under
 *      `C:\myco\plan-runs\<runId>\` and `C:\myco\plan-profiles\<runId>\`, launches Calc on it,
 *      finds its window, opens Cua's MCP channel over ssh (`--vm`, default `~/VMs/myco-win11`),
 *      sends the keys, and ends Calc. Nothing is saved: the CSV is never written by Calc.
 *   3. Check: exit 0; `pass: true`; `agentManifest` equal to the branch's own
 *      (`src/baseline/agent-manifest.ts` over `agent/myco_agent`); the `control-a` pair shows
 *      `a` then `aa`, and the `backspace` and `char-minus` pairs show what key probe 4 showed.
 *   4. For each `candidate` key, compare its `before` (`<nn>-<id>-k1.png`) and `after`
 *      (`<nn>-<id>-k2.png`) PNGs in `--out` against its
 *      `expect`. A key arrived as itself only if the `after` shot shows exactly that change;
 *      Cua's `isError: false` and the hook alone are not enough.
 *   5. Post the JSON report and the per-key verdicts (with the shots) on #1418. Shots also stay
 *      under `C:\myco\plan-shots\<runId>\`.
 *
 * Exit codes: 0 every step ran and every shot saved and read back; 1 any did not; 3 could not
 * set up (agent, Calc or Cua); 10 VM locked. Every line printed passes through `redactToken`.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { connectC1 } from "../src/baseline/c1.ts";
import {
  C1_UNO_SOCKET,
  type C1GuestShell,
  c1GuestVm,
  c1SweepVmDir,
  cuaMcpChannel,
  findCalcWindow,
  launchCalc,
  waitUnoReady,
} from "../src/baseline/c1-guest.ts";
import { cleanupTrialGuest } from "../src/integration/guest-health.ts";
import {
  DEFAULT_TOKEN_FILE,
  readTokenFile,
  redactToken,
  tokenFileFromArgv,
  tunnelOptionsFor,
} from "../src/integration/session-info-core.ts";
import { acquireVmLockUnlessOwnedByAncestor, VmLockedError } from "../src/integration/vm-lock.ts";
import { c1GuestRunDir } from "../src/planner/c1-desktop.ts";
import {
  C1_PLAN_CALC_PROFILE_XCU,
  c1GuestShotPath,
  c1PlanProfileDir,
  c1PlanProfileXcu,
} from "../src/planner/c1-guest.ts";
import { AgentClient, SshTunnel } from "../src/win/agent-client.ts";
import { runKeyShotCheck } from "./c1-key-shot-check-core.ts";

const LABEL = "[key-shot]";

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("--"))
    throw new Error(`usage: ${name} needs a value`);
  return value;
}

/** A run id `c1GuestRunDir` keeps as written: `keyshot-<UTC stamp>`. */
function keyShotRunId(now: Date): string {
  return `keyshot-${now
    .toISOString()
    .replace(/[^0-9]/g, "")
    .slice(0, 14)}`;
}

async function main(argv: string[]): Promise<number> {
  let secret = "";
  const say = (text: string): void => console.log(redactToken(text, secret));
  const message = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  let out: string;
  let vmDir: string;
  let tokenFile: string;
  try {
    const outFlag = flag(argv, "--out");
    if (outFlag === undefined) throw new Error("usage: --out DIR is required (a new host folder)");
    out = resolve(outFlag);
    const vmFlag = flag(argv, "--vm");
    vmDir = vmFlag === undefined ? c1SweepVmDir(os.homedir()) : vmFlag;
    if (!isAbsolute(vmDir)) throw new Error("usage: --vm needs an absolute path");
    tokenFile = tokenFileFromArgv(argv) ?? DEFAULT_TOKEN_FILE;
  } catch (error) {
    say(message(error));
    return 3;
  }

  let lock: ReturnType<typeof acquireVmLockUnlessOwnedByAncestor>;
  try {
    lock = acquireVmLockUnlessOwnedByAncestor({ driver: "c1-key-shot-check.ts" });
  } catch (error) {
    say(
      error instanceof VmLockedError
        ? `REFUSED_VM_LOCKED: holder ${error.holder}`
        : `REFUSED_VM_LOCKED: ${message(error)}`,
    );
    return 10;
  }

  const shell: C1GuestShell = {
    execFileSync,
    spawn,
    sleep,
    log: (...args) => say(args.map(String).join(" ")),
  };
  const vm = c1GuestVm(vmDir);
  const runId = keyShotRunId(new Date());
  const channel = cuaMcpChannel(shell, vm);
  let client: AgentClient | undefined;
  try {
    mkdirSync(out, { recursive: true });
    secret = readTokenFile(tokenFile);
    const tunnel = new SshTunnel(tunnelOptionsFor(secret, process.env));
    try {
      await tunnel.start();
      client = new AgentClient(tunnel, { token: secret });
      const agent = client;

      // Set-up, as a plan run's step does it (`src/planner/c1-guest.ts`, `connect`).
      const ended = await cleanupTrialGuest({ client: agent, runRoot: c1GuestRunDir(runId) });
      if (ended.errors.length > 0) throw new Error("the Calc left open could not be ended");
      const csv = `${c1GuestRunDir(runId)}keys.csv`;
      await agent.writeFile(csv, Buffer.from("x\n", "utf8"));
      await agent.writeFile(c1PlanProfileXcu(runId), Buffer.from(C1_PLAN_CALC_PROFILE_XCU, "utf8"));
      await launchCalc(agent, csv, C1_UNO_SOCKET, { userInstallation: c1PlanProfileDir(runId) });
      const window = await findCalcWindow(shell, vm, LABEL);
      await waitUnoReady(agent, "A1", shell, LABEL);
      const mcp = await channel.connect();
      // The harness's own MCP handshake (initialize); its channel is not used for the keys.
      await connectC1(mcp, window);

      const report = await runKeyShotCheck({
        agent,
        cua: mcp,
        window,
        sleep,
        shotPath: (index, id, when) =>
          c1GuestShotPath(
            runId,
            `${String(index).padStart(2, "0")}-${id}`,
            when === "before" ? 1 : 2,
          ),
        keep: (guestPath, bytes) => {
          const host = join(out, basename(guestPath.replaceAll("\\", "/")));
          writeFileSync(host, bytes);
          return host;
        },
      });
      const text = JSON.stringify({ runId, ...report }, null, 2);
      writeFileSync(join(out, "report.json"), `${redactToken(text, secret)}\n`);
      say(text);
      return report.pass ? 0 : 1;
    } finally {
      await channel.closeTransport().catch(() => {});
      if (client !== undefined)
        await cleanupTrialGuest({ client, runRoot: c1GuestRunDir(runId) }).catch(() => {});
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
