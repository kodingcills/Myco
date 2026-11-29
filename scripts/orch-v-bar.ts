/**
 * Analyse a track V pack under the frozen v-v1 pre-registration (capability track V).
 *
 *   npx tsx scripts/orch-v-bar.ts --pack <pack.json>
 *
 * The pack is `{ "preregHash": "...", "preregCommit": "<40 hex>", "rows": [ ... ] }` (`VBarPack`,
 * `src/orchestrate/v-bar.ts`).
 * The pre-registration, its pinned analysis files and the orch-v1 manifest are checked first
 * (`src/orchestrate/v-prereg.ts`); any drift refuses the run. The pack's `preregCommit` must
 * hold this pre-registration (`git show`; the shared capability-analysis guard, #652). Prints
 * the result as JSON.
 * Exit 0: analysed (shown, not-shown or void) with no lead ruling pending. Exit 3: analysed
 * while a lead ruling is pending (`LEAD_RULING_PENDING`: never shown; #652 rule 1). Exit 2:
 * refused. Exit 1: usage or load error.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { analyseV, type VBarPack } from "../src/orchestrate/v-bar.ts";
import { loadVPrereg, preregHashOf, V_PREREG_PATH } from "../src/orchestrate/v-prereg.ts";

/** The pre-registration hash as committed at `commit` (`git show`), or null (#652 rule 3). */
function preregHashAtCommit(commit: string): string | null {
  const r = spawnSync("git", ["show", `${commit}:${V_PREREG_PATH}`], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  if (r.status !== 0) return null;
  try {
    return preregHashOf(JSON.parse(r.stdout));
  } catch {
    return null;
  }
}

const args = process.argv.slice(2);
const packIndex = args.indexOf("--pack");
const packPath = packIndex >= 0 ? args[packIndex + 1] : undefined;
if (packPath === undefined) {
  process.stderr.write("usage: orch-v-bar.ts --pack <pack.json>\n");
  process.exit(1);
}

let loaded: ReturnType<typeof loadVPrereg>;
try {
  loaded = loadVPrereg(process.cwd());
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

// Fail closed with a code, never a stack trace: an unreadable pack or any throw while analysing
// a malformed one is a refusal (exit 2).
let result: ReturnType<typeof analyseV>;
let pack: VBarPack | undefined;
try {
  pack = JSON.parse(readFileSync(packPath, "utf8")) as VBarPack;
} catch {
  pack = undefined;
}
if (pack === undefined) result = { decision: "refused", reasons: ["PACK_UNREADABLE"] };
else {
  try {
    result = analyseV({
      prereg: loaded.prereg,
      preregHash: loaded.preregHash,
      tasks: loaded.tasks,
      pack,
      preregHashAtCommit,
    });
  } catch {
    result = { decision: "refused", reasons: ["PACK_MALFORMED"] };
  }
}
process.stdout.write(`${JSON.stringify({ preregHash: loaded.preregHash, ...result }, null, 2)}\n`);
process.exit(result.decision === "refused" ? 2 : result.leadRulingPending === true ? 3 : 0);
