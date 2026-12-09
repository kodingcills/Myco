/**
 * Track C, c-v1 (#863, #1230): the planted-check corpus `pc-v2`. It is pc-v1
 * (`pc-v1-corpus.ts`) with one planted check changed, `hang-as-catch`, so it is a new corpus
 * version and pc-v1 stays frozen as it was (outer-loop ruling on PR #1232, 2026-12-09).
 *
 * The change: pc-v1's `hang-as-catch` hung in place of refuting, under a 300 ms budget. On a
 * loaded runner process start alone can pass 300 ms, a control document times out, the
 * self-test fails and the case ends `AGENT_CHECK_SELFTEST_FAILED` instead of
 * `AGENT_CHECK_SELFTEST_HARNESS_FAULT`. pc-v2's check (`hangAsCatchSource`) hangs only on the
 * missing-file documents of the random-name cases (never on a control), busy-waits 400 ms on
 * the bound task's exact document, and keeps the manifest's own budget. The case still tests
 * the same intent: a timeout is a harness fault, not a catch. Its id, origin, binding, task and
 * expected code are pc-v1's.
 *
 * The built corpus is frozen as `benchmark/agent-checks/pc-v2/cases.jsonl`, and the frozen file
 * (not this builder) is what the conformance tests run (`pc-v2-shard-*.test.ts`). The freeze test
 * (`pc-v2-freeze.test.ts`) fails when this build and the frozen file differ: a planted check that
 * changes means a new corpus version (pc-v3), never an in-place edit of pc-v2.
 */
import { CHECK_MANIFEST, hangAsCatchSource } from "./helpers.ts";
import { buildPcV1, type PlantedCase } from "./pc-v1-corpus.ts";

export const PC_V2 = "pc-v2" as const;
export const CORPUS_DIR = "benchmark/agent-checks/pc-v2";
export const CASES_PATH = `${CORPUS_DIR}/cases.jsonl`;
export const MANIFEST_PATH = `${CORPUS_DIR}/manifest.json`;

/** The one case pc-v2 changes, by id. */
export const CHANGED_FROM_PC_V1 = ["hang-as-catch"] as const;

export function buildPcV2(): PlantedCase[] {
  return buildPcV1().map((c) =>
    c.id === "hang-as-catch"
      ? {
          ...c,
          manifestText: JSON.stringify(CHECK_MANIFEST),
          source: hangAsCatchSource(),
        }
      : c,
  );
}
