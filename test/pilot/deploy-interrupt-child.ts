/**
 * Test helper (not a test): a stand-in pilot for #966 N2 / #1041 B1. It runs the real
 * `runDeploy` with every default (the real process group, the real group probe and this
 * process's own interrupt listeners) on a local stand-in deploy script under `<repo>`. No VM,
 * no network.
 *
 *   node --import tsx test/pilot/deploy-interrupt-child.ts <repo> <mode> <stopAtMs> <graceMs>
 *
 * `mode` is `run` (nothing stops the deploy; the test interrupts it while it runs), `abort`
 * (the trial deadline's abort at `stopAtMs`) or `bound` (the deploy's bound is `stopAtMs`).
 * It prints `STOPPING` once the abort or the bound has fired, and `REJECTED <message>` when the
 * deploy rejects. It then stays alive 3 s and prints `ALIVE`, as a pilot that went on to
 * re-run the trial in place would.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { SpawnFn } from "../../src/pilot/claude-cli.ts";
import { runDeploy } from "../../src/pilot/vm-capture.ts";

const [repo, mode, stopAt, grace] = process.argv.slice(2);
const stopAtMs = Number(stopAt);
const ac = new AbortController();
const say = (line: string) => process.stdout.write(`${line}\n`);

const deploy = runDeploy({
  repoRoot: repo as string,
  spawn: spawn as unknown as SpawnFn,
  tokenOut: join(repo as string, "token"),
  env: { ...process.env },
  echo: () => {},
  signal: ac.signal,
  timeoutMs: mode === "bound" ? stopAtMs : 60_000,
  killGraceMs: Number(grace),
});
if (mode === "abort")
  setTimeout(() => {
    ac.abort();
    say("STOPPING");
  }, stopAtMs);
if (mode === "bound") setTimeout(() => say("STOPPING"), stopAtMs + 20);

deploy.then(
  () => say("RESOLVED"),
  (error: unknown) => {
    say(`REJECTED ${String(error)}`);
    setTimeout(() => say("ALIVE"), 3_000);
  },
);
