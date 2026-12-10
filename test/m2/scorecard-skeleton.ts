/**
 * docs/m2-scorecard.md as the fixture tests mutate it: every R row PENDING. Since the measured R1
 * run was recorded (the public-R1 pack `m2-r1-measured-v7`, src/m2/public-r1-pack.ts), the
 * committed R1 row cites a pack that the tests' private evidence roots do not hold, so these
 * tests start from the committed file with exactly that row and the status line put back to
 * PENDING. Anything else in the committed file is used as is. Throws if the committed R1 row or
 * status line is not the one this helper expects, so the fixture cannot drift silently.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const R1_CITED = /\| NOT DONE \| `docs\/research\/experiments\/m2-r1-measured-v7\/` \| [^|]+ \|$/;
const STATUS_COMMITTED = "Status: 0 of 8 rows DONE, 7 PENDING, 1 NOT DONE.";
const STATUS_PENDING = "Status: 0 of 8 rows DONE, 8 PENDING, 0 NOT DONE.";

export function scorecardSkeleton(repo = "."): string {
  const doc = readFileSync(join(repo, "docs/m2-scorecard.md"), "utf8");
  const line = doc.split("\n").find((l) => l.startsWith("| R1 |"));
  if (line === undefined || !R1_CITED.test(line) || !doc.includes(STATUS_COMMITTED))
    throw new Error(
      "scorecard-skeleton: the committed R1 row or status line is not the expected one",
    );
  return doc
    .replace(line, line.replace(R1_CITED, "| PENDING | — | — |"))
    .replace(STATUS_COMMITTED, STATUS_PENDING);
}
