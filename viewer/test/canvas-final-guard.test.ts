import { beforeEach, expect, test, vi } from "vitest";

// The final-check guards are a second line behind the merge guards: no real store or snapshot
// path reaches "merge Verified while a node asks" today. These tests control the shared
// predicate so that each call site (store gate and snapshot projection) is exercised on its own:
// removing either call fails an assertion here (issue 1111 round 2, verifier note).
vi.mock("../src/canvas/run-verdict.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/canvas/run-verdict.ts")>();
  return {
    ...real,
    finalCheckMayVerify: vi.fn(real.finalCheckMayVerify),
    realFinalCheckMayVerify: real.finalCheckMayVerify,
  };
});

const runVerdict = await import("../src/canvas/run-verdict.ts");
const { getActiveSnapshot, useCanvasStore } = await import("../src/canvas/canvas-store.ts");
const {
  buildCanvasSnapshot,
  FINAL_CHECK_GATE_SEC,
  MERGE_GATE_SEC,
  SOYLENT_GATE_SEC,
  UMBRELLA_FORK_GATE_SEC,
} = await import("../src/canvas/w1-timeline.ts");
const predicate = vi.mocked(runVerdict.finalCheckMayVerify);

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

/** A fully legitimate run up to merge's gate: fork, soylent answered and gated, merge approved. */
function settleThroughMerge() {
  const store = useCanvasStore.getState();
  store.replayDemo();
  store.setForkParam(true);
  store.setPlaying(false);
  store.setTimelineT(SOYLENT_GATE_SEC - 0.5);
  store.answerAsk("extract-soylent");
  store.advancePlayback(SOYLENT_GATE_SEC + 0.5, true); // fork and soylent gates
  store.setTimelineT(50);
  store.resolveHold("merge", "approved");
  store.setPlaying(false);
  store.advancePlayback(MERGE_GATE_SEC + 0.1, true); // merge gate
  const s = useCanvasStore.getState();
  expect(s.forkGateVerifiedAt).toBeDefined();
  expect(s.soylentGateVerifiedAt).toBeDefined();
  expect(s.mergeGateVerifiedAt).toBe(MERGE_GATE_SEC + 0.1);
  store.advancePlayback(FINAL_CHECK_GATE_SEC - 0.5, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: createFakeStorage(),
    configurable: true,
    writable: true,
  });
  predicate.mockReset();
  predicate.mockImplementation((nodes) => !nodes.some(runVerdict.hasOpenAsk));
});

test("finalCheckMayVerify is false whenever any node has an open question", () => {
  const real = (runVerdict as unknown as { realFinalCheckMayVerify: typeof predicate })
    .realFinalCheckMayVerify;
  const verified = { status: "verified" as const };
  expect(real([verified, verified])).toBe(true);
  expect(real([verified, { status: "asks" }])).toBe(false);
  expect(real([verified, { status: "asks", asksResolved: true }])).toBe(true);
  expect(real([{ status: "running" }, { status: "hold" }])).toBe(true);
});

test("store: the final-check gate never fires while the predicate reports an open question", () => {
  settleThroughMerge();
  predicate.mockReturnValue(false);
  useCanvasStore.getState().advancePlayback(FINAL_CHECK_GATE_SEC + 0.1, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  expect(predicate).toHaveBeenCalled();

  // Positive control: with the predicate clear, the same next tick records the gate.
  predicate.mockImplementation((nodes) => !nodes.some(runVerdict.hasOpenAsk));
  useCanvasStore.getState().advancePlayback(FINAL_CHECK_GATE_SEC + 0.2, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBe(FINAL_CHECK_GATE_SEC + 0.2);
});

test("snapshot: final check never reads Verified while the predicate reports an open question", () => {
  const options = {
    forkParam: true,
    forkGateVerifiedAt: UMBRELLA_FORK_GATE_SEC,
    soylentGateVerifiedAt: SOYLENT_GATE_SEC,
    mergeGateVerifiedAt: MERGE_GATE_SEC,
    finalCheckGateVerifiedAt: FINAL_CHECK_GATE_SEC,
  };
  const overrides = {
    merge: { holdResolution: "approved" as const },
    "extract-soylent": { askAnswered: true },
  };
  const clear = buildCanvasSnapshot("w1", 60, overrides, {}, false, {}, options);
  expect(clear.nodes.find((n) => n.id === "final-check")?.status).toBe("verified");

  predicate.mockReturnValue(false);
  const blocked = buildCanvasSnapshot("w1", 60, overrides, {}, false, {}, options);
  expect(blocked.nodes.find((n) => n.id === "merge")?.status).toBe("verified");
  expect(blocked.nodes.find((n) => n.id === "final-check")?.status).not.toBe("verified");
  expect(blocked.nodes.find((n) => n.id === "final-check")?.verdictLabel).toBeUndefined();
});

test("sanity: the active snapshot reflects the store after a full legitimate run", () => {
  settleThroughMerge();
  useCanvasStore.getState().advancePlayback(FINAL_CHECK_GATE_SEC + 0.1, true);
  expect(getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status).toBe("verified");
});
