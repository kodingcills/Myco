import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { DESKTOP_LEDGER_ENV, RUN_STAMP_ENV } from "../../src/benchmark/upstream/launch.ts";
import { patchedRunner } from "./upstream-r1-launch-fakes.ts";

const work = process.env.MYCO_TEST_RUNNER_DIR;
if (!work) throw new Error("Missing fake runner directory");
const args = process.argv.slice(2);
appendFileSync(join(work, "invocations.jsonl"), `${JSON.stringify(args)}\n`);
process.exitCode = patchedRunner(work).run({
  command: process.execPath,
  args,
  cwd: process.cwd(),
  env: {
    PYTHONPATH: process.env.PYTHONPATH ?? "",
    [DESKTOP_LEDGER_ENV]: process.env[DESKTOP_LEDGER_ENV] ?? "",
    [RUN_STAMP_ENV]: process.env[RUN_STAMP_ENV] ?? "",
  },
  // The bound is the parent's (spawnRunner already applies it to this process); the fake
  // runner starts no process of its own, so nothing here reads it.
  timeoutS: Number.POSITIVE_INFINITY,
});
