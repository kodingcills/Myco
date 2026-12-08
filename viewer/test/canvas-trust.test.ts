import { beforeEach, expect, test } from "vitest";
import {
  type AutoplayScheduler,
  getActiveSnapshot,
  startAutoplayLoop,
  useCanvasStore,
} from "../src/canvas/canvas-store.ts";
import { deriveRunVerdict } from "../src/canvas/run-verdict.ts";
import type { CanvasSnapshot } from "../src/canvas/types.ts";

// Acceptance tests for issue 1111 MUST-FIX 1 (the trust bug, spec §4.4 "No override, ever", §4.5).
// They drive the real autoplay loop with a fake frame clock, exactly as the Play button does.

function createFakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
  };
}

/** A frame clock that advances 100 ms per frame (one autoplay step of 0.1 s timeline time). */
function createFrameClock() {
  let now = 0;
  let queue: Array<{ id: number; cb: (now: number) => void }> = [];
  let nextId = 1;
  const scheduler: AutoplayScheduler = {
    requestFrame: (cb) => {
      const id = nextId++;
      queue.push({ id, cb });
      return id;
    },
    cancelFrame: (id) => {
      queue = queue.filter((f) => f.id !== id);
    },
    now: () => now,
  };
  /** Runs frames until the loop stops or `untilT` is reached. */
  const run = (untilT = Number.POSITIVE_INFINITY, maxFrames = 2000) => {
    for (let i = 0; i < maxFrames && queue.length > 0; i++) {
      if (useCanvasStore.getState().timelineT >= untilT) return;
      const frame = queue.shift()!;
      now += 100;
      frame.cb(now);
    }
  };
  return { scheduler, run };
}

/** Presses Play the way CanvasApp does: set playing, then start a loop bound to the new session. */
function pressPlay(clock: ReturnType<typeof createFrameClock>): () => void {
  const store = useCanvasStore.getState();
  if (!store.playing) store.setPlaying(true);
  return startAutoplayLoop(useCanvasStore.getState().playbackSessionId, clock.scheduler);
}

function node(snap: CanvasSnapshot, id: string) {
  const n = snap.nodes.find((x) => x.id === id);
  if (!n) throw new Error(`node ${id} missing`);
  return n;
}

/** Plays 0:00 → 0:30, forks the umbrella extract, plays to the 0:50 merge hold, approves it. */
function playForkAndApprove(clock: ReturnType<typeof createFrameClock>) {
  useCanvasStore.getState().replayDemo();
  let stop = pressPlay(clock);
  clock.run();
  expect(useCanvasStore.getState().timelineT).toBe(30);
  expect(useCanvasStore.getState().playing).toBe(false);
  stop();

  useCanvasStore.getState().forkFromCp1("extract-umbrella");
  stop = pressPlay(clock);
  clock.run();
  expect(useCanvasStore.getState().timelineT).toBe(50);
  expect(useCanvasStore.getState().playing).toBe(false);
  stop();

  const atHold = getActiveSnapshot();
  expect(node(atHold, "merge").status).toBe("hold");
  expect(node(atHold, "extract-soylent").status).toBe("asks");

  useCanvasStore.getState().resolveHold("merge", "approved");
  return pressPlay(clock);
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: createFakeStorage(),
    configurable: true,
    writable: true,
  });
  useCanvasStore.setState({
    scenario: "w1",
    worstCase: false,
    forkParam: false,
    timelineT: 0,
    playing: false,
    nodeOverrides: {},
    playbackEventSeq: 0,
    playbackSessionId: 0,
    forkGateVerifiedAt: undefined,
    forkGateVerifiedSeq: undefined,
    soylentGateVerifiedAt: undefined,
    soylentGateVerifiedSeq: undefined,
    mergeGateVerifiedAt: undefined,
    mergeGateVerifiedSeq: undefined,
    finalCheckGateVerifiedAt: undefined,
    finalCheckGateVerifiedSeq: undefined,
    nodeGateVerifiedAt: {},
    nodeGateVerifiedSeq: {},
    pendingActions: [],
    operatorLog: [],
  });
});

test("trust bug: Play, Fork from cp1 at 0:30, Approve at 0:50, soylent unanswered ends NOT Verified at 1:00", () => {
  const clock = createFrameClock();
  const stop = playForkAndApprove(clock);
  clock.run();
  stop();

  const s = useCanvasStore.getState();
  expect(s.timelineT).toBe(60);
  // Cause 1: the merge gate must wait on every extract, so no merge or final gate is recorded.
  expect(s.mergeGateVerifiedAt).toBeUndefined();
  expect(s.finalCheckGateVerifiedAt).toBeUndefined();

  const snap = getActiveSnapshot();
  expect(node(snap, "extract-soylent").status).toBe("asks");
  expect(node(snap, "merge").status).not.toBe("verified");
  expect(node(snap, "merge").verdictLabel).toBeUndefined();
  expect(node(snap, "final-check").status).not.toBe("verified");
  expect(node(snap, "final-check").verdictLabel).toBeUndefined();
  expect(snap.needsYouNodeIds).toContain("extract-soylent");

  // Cause 2: the run verdict derives from all nodes, not from the final check alone.
  const verdict = deriveRunVerdict(snap);
  expect(verdict.verified).toBe(false);
  expect(verdict.openAsks).toEqual(["extract-soylent"]);
});

test("trust bug: Verified appears only after soylent is answered and real gate events fire", () => {
  const clock = createFrameClock();
  let stop = playForkAndApprove(clock);
  clock.run(55);
  stop();

  // Cause 3: the Approve at 0:50 must not freeze or cancel soylent's pending answer.
  expect(useCanvasStore.getState().nodeOverrides["extract-soylent"]).toBeUndefined();
  expect(node(getActiveSnapshot(), "extract-soylent").status).toBe("asks");
  expect(useCanvasStore.getState().playing).toBe(true);

  useCanvasStore.getState().answerAsk("extract-soylent");
  // Answering is an operator decision, never a verdict.
  expect(useCanvasStore.getState().soylentGateVerifiedAt).toBeUndefined();
  expect(deriveRunVerdict(getActiveSnapshot()).verified).toBe(false);

  stop = startAutoplayLoop(useCanvasStore.getState().playbackSessionId, clock.scheduler);
  clock.run();
  stop();

  const s = useCanvasStore.getState();
  expect(s.timelineT).toBe(60);
  expect(s.soylentGateVerifiedAt).toBeDefined();
  expect(s.mergeGateVerifiedAt).toBeDefined();
  expect(s.finalCheckGateVerifiedAt).toBeDefined();
  // Strict causal order: soylent gate, then merge gate, then final-check gate.
  expect(s.soylentGateVerifiedSeq!).toBeLessThan(s.mergeGateVerifiedSeq!);
  expect(s.mergeGateVerifiedSeq!).toBeLessThan(s.finalCheckGateVerifiedSeq!);

  const snap = getActiveSnapshot();
  expect(node(snap, "extract-soylent").status).toBe("verified");
  expect(node(snap, "merge").status).toBe("verified");
  expect(node(snap, "final-check").status).toBe("verified");
  expect(deriveRunVerdict(snap)).toMatchObject({ verified: true, openAsks: [] });
});

test("trust bug: answering soylent after the run reached 1:00 needs a new forward gate event before Verified", () => {
  const clock = createFrameClock();
  let stop = playForkAndApprove(clock);
  clock.run();
  stop();
  expect(useCanvasStore.getState().playing).toBe(false);

  useCanvasStore.getState().answerAsk("extract-soylent");
  const frozen = getActiveSnapshot();
  expect(node(frozen, "merge").status).not.toBe("verified");
  expect(node(frozen, "final-check").status).not.toBe("verified");
  expect(deriveRunVerdict(frozen).verified).toBe(false);

  // Scrubbing alone never records a gate.
  useCanvasStore.getState().setTimelineT(59);
  useCanvasStore.getState().setTimelineT(60);
  expect(deriveRunVerdict(getActiveSnapshot()).verified).toBe(false);

  // Real Play from 0:59 records soylent, merge and final gates in order and then stops.
  useCanvasStore.getState().setTimelineT(59);
  stop = pressPlay(clock);
  clock.run();
  stop();
  const s = useCanvasStore.getState();
  expect(s.soylentGateVerifiedSeq!).toBeLessThan(s.mergeGateVerifiedSeq!);
  expect(s.mergeGateVerifiedSeq!).toBeLessThan(s.finalCheckGateVerifiedSeq!);
  expect(deriveRunVerdict(getActiveSnapshot()).verified).toBe(true);
});

test("a stale merge gate recorded before soylent's gate never verifies merge (render guard)", () => {
  // Forge store state as if an older build had recorded the merge and final gates while soylent
  // still asked. The snapshot must refuse them: merge's gate has to follow every extract's gate.
  useCanvasStore.getState().replayDemo();
  useCanvasStore.getState().setPlaying(false);
  useCanvasStore.setState({
    timelineT: 60,
    nodeOverrides: {
      "extract-umbrella": { forkedFromCp1: true, forkedAt: 30, forkedSeq: 1 },
      merge: { holdResolution: "approved", holdResolvedAt: 50, holdResolvedSeq: 3 },
    },
    playbackEventSeq: 9,
    forkGateVerifiedAt: 44,
    forkGateVerifiedSeq: 2,
    mergeGateVerifiedAt: 54,
    mergeGateVerifiedSeq: 4,
    finalCheckGateVerifiedAt: 58,
    finalCheckGateVerifiedSeq: 5,
  });
  let snap = getActiveSnapshot();
  expect(node(snap, "extract-soylent").status).toBe("asks");
  expect(node(snap, "merge").status).not.toBe("verified");
  expect(node(snap, "final-check").status).not.toBe("verified");
  expect(deriveRunVerdict(snap).verified).toBe(false);

  // Even with soylent answered and gated, a merge gate older than soylent's gate is stale.
  useCanvasStore.setState((s) => ({
    nodeOverrides: {
      ...s.nodeOverrides,
      "extract-soylent": { askAnswered: true, askAnsweredAt: 55, askAnsweredSeq: 6 },
    },
    soylentGateVerifiedAt: 56,
    soylentGateVerifiedSeq: 7,
  }));
  snap = getActiveSnapshot();
  expect(node(snap, "extract-soylent").status).toBe("verified");
  expect(node(snap, "merge").status).not.toBe("verified");
  expect(node(snap, "final-check").status).not.toBe("verified");
  expect(deriveRunVerdict(snap).verified).toBe(false);
});

test("run verdict derives from every node: one open node blocks it even if final check reads verified", () => {
  useCanvasStore.getState().replayDemo();
  const base = getActiveSnapshot();
  const allVerified: CanvasSnapshot = {
    ...base,
    needsYouNodeIds: [],
    nodes: base.nodes.map((n) => ({
      ...n,
      status: "verified",
      verdictLabel: "Verified",
      asksResolved: undefined,
    })),
  };
  expect(deriveRunVerdict(allVerified).verified).toBe(true);

  const withAsk: CanvasSnapshot = {
    ...allVerified,
    nodes: allVerified.nodes.map((n) =>
      n.id === "extract-soylent" ? { ...n, status: "asks", verdictLabel: undefined } : n,
    ),
  };
  expect(deriveRunVerdict(withAsk)).toMatchObject({
    verified: false,
    openAsks: ["extract-soylent"],
  });

  const withRunning: CanvasSnapshot = {
    ...allVerified,
    nodes: allVerified.nodes.map((n) =>
      n.id === "extract-acme" ? { ...n, status: "running", verdictLabel: undefined } : n,
    ),
  };
  expect(deriveRunVerdict(withRunning).verified).toBe(false);

  const withNeedsYou: CanvasSnapshot = { ...allVerified, needsYouNodeIds: ["extract-acme"] };
  expect(deriveRunVerdict(withNeedsYou).verified).toBe(false);

  // A failed node replaced by a verified retry is retired, not open.
  const withRetired: CanvasSnapshot = {
    ...allVerified,
    nodes: allVerified.nodes.map((n) =>
      n.id === "extract-acme" ? { ...n, status: "failed", supersededBy: "acme retry" } : n,
    ),
  };
  expect(deriveRunVerdict(withRetired).verified).toBe(true);

  const withFailed: CanvasSnapshot = {
    ...allVerified,
    nodes: allVerified.nodes.map((n) =>
      n.id === "extract-acme" ? { ...n, status: "failed", supersededBy: undefined } : n,
    ),
  };
  expect(deriveRunVerdict(withFailed).verified).toBe(false);
});
