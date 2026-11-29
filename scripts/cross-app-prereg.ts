/**
 * Track P pre-registration p-v1: check it, print its run order, or analyse a pack against it.
 *
 *   npx tsx scripts/cross-app-prereg.ts check
 *   npx tsx scripts/cross-app-prereg.ts schedule
 *   npx tsx scripts/cross-app-prereg.ts analyze <pack.json>
 *
 * `check` exits 1 if the committed prereg disagrees with its hash file or with anything it
 * pins (task set manifest, task ids, this script, the analysis module). `analyze` runs the
 * same check first and refuses to analyse under an inconsistent prereg; it prints the result
 * as JSON and exits 0 for a decided result (shown or not shown), 1 otherwise (refused,
 * lead-ruling-pending, incomplete). While the prereg lists any lead ruling as pending, no
 * pack is decided. A pack whose recorded commit does not hold this pre-registration
 * (`git show <commit>:<prereg>`) is refused by the shared guard (#652). A row with a planner other than the pre-registered model id, or with a
 * `simulated` marker that is not exactly `false`, is refused (`SIMULATED_ROW`); a scripted
 * row that carries the real planner id and no marker is not detectable here (see the
 * prereg README).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  analyzePPack,
  assignmentSchedule,
  loadPPrereg,
  P_PREREG_PATH,
  type PPack,
  preregHash,
} from "../src/benchmark/cross-app-prereg.ts";

const ROOT = resolve(import.meta.dirname, "..");

/** The pre-registration hash as committed at `commit` (`git show`), or null (#652 rule 3). */
function preregHashAt(commit: string): string | null {
  const r = spawnSync("git", ["show", `${commit}:${P_PREREG_PATH}`], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (r.status !== 0) return null;
  try {
    return preregHash(JSON.parse(r.stdout));
  } catch {
    return null;
  }
}
const [command, arg] = process.argv.slice(2);
const loaded = loadPPrereg(ROOT);

function failOnPrereg(): void {
  if (loaded.problems.length > 0) {
    process.stderr.write(`prereg p-v1 inconsistent: ${loaded.problems.join(", ")}\n`);
    process.exit(1);
  }
}

if (command === "check") {
  failOnPrereg();
  process.stdout.write(`prereg p-v1 ok: ${loaded.hash}\n`);
} else if (command === "schedule") {
  failOnPrereg();
  const schedule = assignmentSchedule(
    loaded.prereg.taskSet.taskIds,
    loaded.prereg.seeds.assignment,
  );
  process.stdout.write(schedule.map((s, i) => `${i}\t${s.arm}\t${s.taskId}\n`).join(""));
} else if (command === "analyze" && arg !== undefined) {
  failOnPrereg();
  const pack = JSON.parse(readFileSync(arg, "utf8")) as PPack;
  const result = analyzePPack(pack, loaded.prereg, loaded.hash, preregHashAt);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.decision === "shown" || result.decision === "not-shown" ? 0 : 1);
} else {
  process.stderr.write("usage: cross-app-prereg.ts check | schedule | analyze <pack.json>\n");
  process.exit(2);
}
