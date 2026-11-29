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
 *  - each record names the trial it was captured in (`runId`, `taskId`, from the broker's own
 *    binding), so a record joined to the wrong trial is refused by the analysis;
 *  - a capture that fails or finds no document is recorded as `null`, never as some other
 *    snapshot, and the byte-diff rule treats a `null` as an incomplete record (fail closed).
 *
 * This module grades nothing and imports nothing from the gate, the grader or the analysis. The
 * gate reaches it (gate → agent server → broker → here), so the row field built from the
 * grader's grades lives in `fix-snapshots.ts`, outside the gate's import closure.
 */
import { createHash } from "node:crypto";

/** Reads the trial document's bytes host-side. Returns null when there is no document. */
export interface DocumentSnapshotter {
  capture(): Uint8Array | null;
}

/**
 * One handoff's snapshots, by content address, bound to the trial the broker serves.
 * `null`: the capture failed or found nothing.
 */
export interface HandoffSnapshotRecord {
  readonly runId: string;
  readonly taskId: string;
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
 * missing, returns no document, returns something that is not bytes, or throws. A failure
 * report that itself throws is swallowed: a diagnostic sink can never turn a failed capture into
 * an exception on the caller's path (the agent's `request`).
 */
export function captureInto(
  snapshotter: DocumentSnapshotter | undefined,
  store: SnapshotStore,
  onFailure: (message: string) => void,
): string | null {
  if (snapshotter === undefined) return null;
  const report = (message: string) => {
    try {
      onFailure(message);
    } catch {
      // The sink is operator-side only; losing one diagnostic must not fail the handoff.
    }
  };
  let bytes: unknown;
  try {
    bytes = snapshotter.capture();
  } catch (error) {
    report(`handoff snapshot capture failed: ${String(error)}`);
    return null;
  }
  if (!(bytes instanceof Uint8Array)) {
    report("handoff snapshot: no document bytes captured");
    return null;
  }
  return store.put(bytes);
}
