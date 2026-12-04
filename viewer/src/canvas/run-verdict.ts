import type { CanvasNode, CanvasSnapshot } from "./types.ts";

/**
 * The run verdict derives from every node, never from the final check alone (spec §4.4, §4.5).
 * A run is Verified only when no node has an open question, nothing waits on the operator, and
 * every node is either Verified or a failed attempt already replaced by a Verified retry.
 * No operator decision (Approve, Answer, Hand back) can make this true by itself: it reads only
 * node statuses, and node statuses reach Verified only from recorded gate events.
 */
export interface RunVerdict {
  verified: boolean;
  /** Ids of nodes whose question is still unanswered. */
  openAsks: string[];
  /** Ids of nodes that are neither Verified nor retired. */
  openNodes: string[];
}

export function hasOpenAsk(node: Pick<CanvasNode, "status" | "asksResolved">): boolean {
  return node.status === "asks" && !node.asksResolved;
}

export function isRetired(node: Pick<CanvasNode, "status" | "supersededBy">): boolean {
  return node.status === "failed" && Boolean(node.supersededBy);
}

/**
 * The final check may read Verified, and its gate may fire, only while no node in the run has an
 * open question. Today the merge guards already block this state; this predicate is the second,
 * independent line (store `priorGateReadiness`, snapshot final-check guard).
 */
export function finalCheckMayVerify(
  nodes: ReadonlyArray<Pick<CanvasNode, "status" | "asksResolved">>,
): boolean {
  return !nodes.some(hasOpenAsk);
}

/**
 * A failed node whose retry or fork is already running, or already replaced it, offers no second
 * Retry, Fork or Take over anywhere: cards, Focus, the strip, keyboard T and the command menu.
 */
export function recoveryLocked(
  node: Pick<CanvasNode, "status" | "supersededBy" | "replacementRunning">,
): boolean {
  return node.status === "failed" && Boolean(node.supersededBy || node.replacementRunning);
}

export function deriveRunVerdict(
  snapshot: Pick<CanvasSnapshot, "nodes" | "needsYouNodeIds">,
): RunVerdict {
  const openAsks = snapshot.nodes.filter(hasOpenAsk).map((n) => n.id);
  const openNodes = snapshot.nodes
    .filter((n) => n.status !== "verified" && !isRetired(n))
    .map((n) => n.id);
  const verified =
    snapshot.nodes.length > 0 &&
    openAsks.length === 0 &&
    openNodes.length === 0 &&
    snapshot.needsYouNodeIds.length === 0;
  return { verified, openAsks, openNodes };
}
