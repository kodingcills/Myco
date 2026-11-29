/**
 * Capability track N (#653, #654): the bar-trial row's `fixSnapshots` field, built host-side
 * after the run from the broker's snapshot records and the independent grader's grades.
 *
 * Kept out of `snapshot.ts` on purpose: the gate reaches `snapshot.ts` (through the broker), and
 * this module takes the grader's call, so it must sit outside the gate's import closure. It
 * imports nothing from the gate, the grader or the analysis; the harness passes the grader's
 * call in (`gradeBytes`).
 */
import { type HandoffSnapshotRecord, sha256OfBytes } from "./snapshot.ts";

/** A grade of document bytes by the independent grader. */
export type HoGrade = "pass" | "fail" | "ungradable";

/**
 * Host-captured document snapshots for one trial, bound to it by `runId` and `taskId`: per
 * handoff, in log order, the SHA-256 of the document when it opened (pre-fix) and when it closed
 * (post-fix), the independent grader's grade of the post-fix bytes, and the SHA-256 of the
 * post-run document. `null`: the capture failed.
 */
export interface HoFixSnapshots {
  readonly runId: string;
  readonly taskId: string;
  readonly finalSha256: string | null;
  readonly handoffs: readonly {
    readonly runId: string;
    readonly taskId: string;
    readonly handoffId: string;
    readonly preSha256: string | null;
    readonly postSha256: string | null;
    readonly postGrade: HoGrade;
  }[];
}

/**
 * The bar-trial row's `fixSnapshots` field: each handoff's snapshot addresses (with the trial
 * each was captured in) and the independent grader's grade of its post-fix bytes, and the
 * address of the post-run document captured for `trial`. `gradeBytes` is the harness's call into
 * the grader; a snapshot whose bytes are missing is `ungradable` and keeps its `null` address.
 * Records are copied as captured, never re-bound: a record from another trial keeps its own
 * `runId`/`taskId`, and the analysis refuses it.
 */
export function fixSnapshotsField(
  trial: { readonly runId: string; readonly taskId: string },
  records: readonly HandoffSnapshotRecord[],
  bytesOf: (sha: string) => Uint8Array | null,
  gradeBytes: (bytes: Uint8Array) => HoGrade,
  finalBytes: Uint8Array | null,
): HoFixSnapshots {
  return {
    runId: trial.runId,
    taskId: trial.taskId,
    finalSha256: finalBytes === null ? null : sha256OfBytes(finalBytes),
    handoffs: records.map((r) => {
      const post = r.postSha256 === null ? null : bytesOf(r.postSha256);
      return {
        runId: r.runId,
        taskId: r.taskId,
        handoffId: r.handoffId,
        preSha256: r.preSha256,
        postSha256: post === null ? null : r.postSha256,
        postGrade: post === null ? "ungradable" : gradeBytes(post),
      };
    }),
  };
}
