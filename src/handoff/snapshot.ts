/**
 * Capability track N (#653, #654): host-side document snapshots around each handoff, the bytes
 * the byte-diff fixed-it rule in `src/handoff/bar.ts` is decided from.
 *
 * The broker (`broker.ts`) captures the trial document's bytes twice per handoff:
 *  - `pre`: when the handoff opens, before the operator is notified, so before any human can
 *    touch the desktop (the pre-fix snapshot);
 *  - `post`: when the handoff closes, before the pause gate clears, so before the agent can act
 *    again (the post-fix snapshot).
 * The agent cannot act while a handoff is open (the pause gate), so any difference between `pre`
 * and `post` is a human's change.
 *
 * Integrity:
 *  - the bytes come from a host-side `DocumentSnapshotter` (the harness's own copy of the
 *    document); nothing the agent says or supplies is an input;
 *  - snapshots are content-addressed (SHA-256) and held host-side by the broker; no agent-facing
 *    status, the handoff log (`myco.handoff.log/1`) and the agent's MCP server carry none of them;
 *  - a capture that fails or finds no document is recorded as `null`, never as some other
 *    snapshot, and the byte-diff rule treats a `null` as an incomplete record (fail closed).
 *
 * This module grades nothing and imports nothing from the gate or the grader. The harness grades
 * the snapshot bytes with the independent grader and passes the grade in (`fixSnapshotsField`).
 */
import { createHash } from "node:crypto";

// Defined here, not in `bar.ts`: the gate reaches the broker, and the broker reaches this module,
// so this module must import nothing that reaches `src/benchmark/` (`bar.ts` does).
/** A grade of document bytes by the independent grader. */
export type HoGrade = "pass" | "fail" | "ungradable";

/**
 * Host-captured document snapshots for one trial: per handoff, in log order, the SHA-256 of the
 * document when it opened (pre-fix) and when it closed (post-fix), the independent grader's grade
 * of the post-fix bytes, and the SHA-256 of the post-run document. `null`: the capture failed.
 */
export interface HoFixSnapshots {
  readonly finalSha256: string | null;
  readonly handoffs: readonly {
    readonly handoffId: string;
    readonly preSha256: string | null;
    readonly postSha256: string | null;
    readonly postGrade: HoGrade;
  }[];
}

/** Reads the trial document's bytes host-side. Returns null when there is no document. */
export interface DocumentSnapshotter {
  capture(): Uint8Array | null;
}

/** One handoff's snapshots, by content address. `null`: the capture failed or found nothing. */
export interface HandoffSnapshotRecord {
  readonly handoffId: string;
  readonly preSha256: string | null;
  readonly postSha256: string | null;
}

export const sha256OfBytes = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Content-addressed snapshot bytes. Stores and returns copies, so no caller can alter one. */
export class SnapshotStore {
  private readonly blobs = new Map<string, Uint8Array>();

  put(bytes: Uint8Array): string {
    const sha = sha256OfBytes(bytes);
    if (!this.blobs.has(sha)) this.blobs.set(sha, Uint8Array.from(bytes));
    return sha;
  }

  get(sha: string): Uint8Array | null {
    const b = this.blobs.get(sha);
    return b === undefined ? null : Uint8Array.from(b);
  }
}

/**
 * Capture once into `store`. Returns the content address, or null when the snapshotter is
 * missing, returns no document, returns something that is not bytes, or throws.
 */
export function captureInto(
  snapshotter: DocumentSnapshotter | undefined,
  store: SnapshotStore,
  onFailure: (message: string) => void,
): string | null {
  if (snapshotter === undefined) return null;
  try {
    const bytes = snapshotter.capture();
    if (!(bytes instanceof Uint8Array)) {
      onFailure("handoff snapshot: no document bytes captured");
      return null;
    }
    return store.put(bytes);
  } catch (error) {
    onFailure(`handoff snapshot capture failed: ${String(error)}`);
    return null;
  }
}

/**
 * The bar-trial row's `fixSnapshots` field, built host-side after the run: each handoff's
 * snapshot addresses with the independent grader's grade of its post-fix bytes, and the address
 * of the post-run document. `gradeBytes` is the harness's call into the grader; a snapshot whose
 * bytes are missing is `ungradable` and keeps its `null` address.
 */
export function fixSnapshotsField(
  records: readonly HandoffSnapshotRecord[],
  bytesOf: (sha: string) => Uint8Array | null,
  gradeBytes: (bytes: Uint8Array) => HoGrade,
  finalBytes: Uint8Array | null,
): HoFixSnapshots {
  return {
    finalSha256: finalBytes === null ? null : sha256OfBytes(finalBytes),
    handoffs: records.map((r) => {
      const post = r.postSha256 === null ? null : bytesOf(r.postSha256);
      return {
        handoffId: r.handoffId,
        preSha256: r.preSha256,
        postSha256: post === null ? null : r.postSha256,
        postGrade: post === null ? "ungradable" : gradeBytes(post),
      };
    }),
  };
}
