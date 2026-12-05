import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import tokens from "../../docs/design/tokens.json" with { type: "json" };
import { setCanvasFont } from "../src/canvas/canvas-font.ts";
import {
  createCanvasMotionState,
  renderCanvasWorld,
  statusStyleFor,
} from "../src/canvas/canvas-renderer.ts";
import {
  type AutoplayScheduler,
  getActiveSnapshot,
  hasPendingCeilingGate,
  LAYOUT_STORAGE_KEY,
  loadSavedLayout,
  startAutoplayLoop,
  useCanvasStore,
} from "../src/canvas/canvas-store.ts";
import {
  drawSpreadsheetMockFrame,
  MAX_ACTIVE_STREAMS,
  MOCK_FRAME_LABEL,
  MockStreamPool,
  selectActiveStreamIds,
} from "../src/canvas/mock-streams.ts";
import type { NodeOverride } from "../src/canvas/types.ts";
import {
  buildCanvasSnapshot,
  FINAL_CHECK_GATE_SEC,
  isChipStatus,
  MERGE_GATE_SEC,
  SOYLENT_GATE_SEC,
  STAGE_FRAME_W_SINGLE,
  UMBRELLA_FORK_GATE_SEC,
  W1_SUPPLIERS,
} from "../src/canvas/w1-timeline.ts";
import { CanvasApp } from "../src/components/canvas/CanvasApp.tsx";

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

function createRecordingCanvasCtx() {
  const texts: string[] = [];
  const fonts: string[] = [];
  const dashedStrokes: string[] = [];
  const cubicStrokes: Array<{
    strokeStyle: string;
    lineWidth: number;
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
  }> = [];
  const savedState: Array<{ dashed: boolean; strokeStyle: string; lineWidth: number }> = [];
  let currentFont = "";
  let currentStrokeStyle = "";
  let currentLineWidth = 1;
  let dashed = false;
  let pendingCubic: { fromX: number; fromY: number; toX: number; toY: number } | null = null;
  let lastMove: { x: number; y: number } | null = null;
  const ctx = {
    get font() {
      return currentFont;
    },
    set font(v: string) {
      currentFont = v;
      fonts.push(v);
    },
    fillStyle: "",
    get strokeStyle() {
      return currentStrokeStyle;
    },
    set strokeStyle(v: string) {
      currentStrokeStyle = v;
    },
    get lineWidth() {
      return currentLineWidth;
    },
    set lineWidth(v: number) {
      currentLineWidth = v;
    },
    globalAlpha: 1,
    textBaseline: "middle",
    textAlign: "left",
    save() {
      savedState.push({
        dashed,
        strokeStyle: currentStrokeStyle,
        lineWidth: currentLineWidth,
      });
    },
    restore() {
      const prev = savedState.pop();
      dashed = prev?.dashed ?? false;
      currentStrokeStyle = prev?.strokeStyle ?? "";
      currentLineWidth = prev?.lineWidth ?? 1;
    },
    fillRect() {},
    strokeRect() {},
    beginPath() {
      pendingCubic = null;
      lastMove = null;
    },
    closePath() {},
    moveTo(x: number, y: number) {
      lastMove = { x, y };
    },
    lineTo() {},
    arcTo() {},
    arc() {},
    stroke() {
      if (dashed) dashedStrokes.push(currentStrokeStyle);
      if (pendingCubic) {
        cubicStrokes.push({
          strokeStyle: currentStrokeStyle,
          lineWidth: currentLineWidth,
          ...pendingCubic,
        });
      }
    },
    fill() {},
    setLineDash(pattern: number[]) {
      dashed = pattern.length > 0;
    },
    setTransform() {},
    bezierCurveTo(_c1x: number, _c1y: number, _c2x: number, _c2y: number, x: number, y: number) {
      if (lastMove) {
        pendingCubic = { fromX: lastMove.x, fromY: lastMove.y, toX: x, toY: y };
      }
    },
    translate() {},
    scale() {},
    clip() {},
    measureText(s: string) {
      return { width: s.length * 7 };
    },
    fillText(s: string) {
      texts.push(s);
    },
  } as unknown as CanvasRenderingContext2D;
  return { ctx, texts, fonts, dashedStrokes, cubicStrokes };
}

/**
 * Merge waits on every extract (spec §4.4, issue 1111): soylent's question must be answered and its
 * gate recorded by real forward playback before any merge gate can fire. Records that gate at
 * `at` and restores the clock, without touching any other node's gate.
 */
/**
 * The worst-case fixture keeps four extracts running and fourteen items waiting on the operator,
 * so merge and final check must never record a gate or read Verified, whatever the operator does.
 */
function expectWorstCaseStaysUnverified(name: string) {
  const s = useCanvasStore.getState();
  expect(s.mergeGateVerifiedAt, name).toBeUndefined();
  expect(s.finalCheckGateVerifiedAt, name).toBeUndefined();
  const snap = getActiveSnapshot();
  expect(snap.nodes.find((n) => n.id === "merge")?.status, name).not.toBe("verified");
  expect(snap.nodes.find((n) => n.id === "final-check")?.status, name).not.toBe("verified");
  expect(hasPendingCeilingGate(s, true), name).toBe(false);
}

function settleSoylentGate(at = SOYLENT_GATE_SEC + 1) {
  const store = useCanvasStore.getState();
  const restoreT = store.timelineT;
  store.setTimelineT(at - 0.05);
  store.answerAsk("extract-soylent");
  // One genuine forward playback tick records soylent's gate through the store's own rules.
  store.advancePlayback(at, true);
  expect(useCanvasStore.getState().soylentGateVerifiedAt).toBe(at);
  useCanvasStore.getState().setTimelineT(restoreT);
}

beforeEach(() => {
  const storage = createFakeStorage();
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
  useCanvasStore.setState({
    scenario: "w1",
    worstCase: false,
    forkParam: false,
    timelineT: 0,
    playing: true,
    previewsEnabled: false,
    movableLayout: false,
    savedPositions: {},
    groupPositions: {},
    expandedGroups: {},
    selectedNodeId: undefined,
    selectedByKeyboard: false,
    focusedNodeId: undefined,
    focusOriginRect: null,
    focusInstant: false,
    focusExpandTree: false,
    pixelMode: false,
    followRun: false,
    commandMenuOpen: false,
    shortcutsOpen: false,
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

test("W1 timeline is coherent: t=0 queued nodes empty, 0:30 pauses without auto-fork, decisions include allow/hold/deny", () => {
  const s0 = buildCanvasSnapshot("w1", 0);
  expect(s0.runTitle).toBe("Collect Q3 prices from 12 supplier sheets");
  for (const supplier of W1_SUPPLIERS) {
    const node = s0.nodes.find((n) => n.id === `extract-${supplier}`)!;
    expect(node.status).toBe("queued");
    expect(node.pinnedFields).toEqual([]);
    expect(node.actions).toEqual([]);
    expect(node.hasSensed).toBe(false);
  }
  expect(s0.nodes.find((n) => n.id === "merge")?.pinnedFields).toEqual([]);
  expect(s0.nodes.find((n) => n.id === "final-check")?.actions).toEqual([]);

  // Past 0:30 without fork or user action clamps to paused failure at 0:30 and creates NO umbrella·f1
  const sPaused = buildCanvasSnapshot("w1", 45);
  expect(sPaused.timelineT).toBe(30);
  expect(sPaused.pausedForFailure).toBe(true);
  expect(sPaused.nodes.some((n) => n.id === "extract-umbrella-f1")).toBe(false);
  expect(sPaused.needsYouNodeIds).toContain("extract-umbrella");

  // Automatic agent retry globex·2 exists at t=30 without user action
  expect(sPaused.nodes.some((n) => n.id === "extract-globex-2")).toBe(true);
  expect(sPaused.edges.some((e) => e.kind === "retry" && e.to === "extract-globex-2")).toBe(true);

  // Fork creates exactly one new node (umbrella·f1) with fork@cp1 and winner edge
  const sFork = buildCanvasSnapshot("w1", 45, { "extract-umbrella": { forkedFromCp1: true } });
  expect(sFork.nodes.length).toBe(sPaused.nodes.length + 1);
  const forkNode = sFork.nodes.find((n) => n.id === "extract-umbrella-f1")!;
  expect(forkNode.fork?.fromCheckpoint).toBe("cp1");
  expect(sFork.edges.some((e) => e.kind === "fork" && e.to === "extract-umbrella-f1")).toBe(true);
  expect(sFork.edges.some((e) => e.kind === "winner" && e.from === "extract-umbrella-f1")).toBe(
    true,
  );

  // Decisions list includes allow, hold (require-approval), and deny (concise verb + target)
  const s50NoForkGate = buildCanvasSnapshot("w1", 50, {}, {}, false, {}, { forkParam: true });
  expect(s50NoForkGate.nodes.find((n) => n.id === "extract-umbrella-f1")?.status).toBe("running");
  expect(
    s50NoForkGate.nodes.find((n) => n.id === "extract-umbrella-f1")?.verdictLabel,
  ).toBeUndefined();
  expect(
    s50NoForkGate.nodes.find((n) => n.id === "extract-umbrella")?.supersededBy,
  ).toBeUndefined();

  const s50 = buildCanvasSnapshot(
    "w1",
    50,
    {},
    {},
    false,
    {},
    { forkParam: true, forkGateVerifiedAt: UMBRELLA_FORK_GATE_SEC },
  );
  const allActions = s50.nodes.flatMap((n) => n.actions);
  expect(allActions.some((a) => a.policy === "allow")).toBe(true);
  expect(allActions.some((a) => a.policy === "require-approval")).toBe(true);
  expect(allActions.some((a) => a.policy === "deny" && a.label === "open old-prices.xlsx")).toBe(
    true,
  );

  // Retired / superseded Failed nodes collapse to chips and stay included in stage failed tally
  const globexRetired = s50.nodes.find((n) => n.id === "extract-globex")!;
  expect(globexRetired.status).toBe("failed");
  expect(globexRetired.supersededBy).toBe("globex·2");
  expect(isChipStatus(globexRetired.status, globexRetired.supersededBy)).toBe(true);

  const umbrellaRetired = s50.nodes.find((n) => n.id === "extract-umbrella")!;
  expect(umbrellaRetired.status).toBe("failed");
  expect(umbrellaRetired.supersededBy).toBe("umbrella·f1");
  expect(isChipStatus(umbrellaRetired.status, umbrellaRetired.supersededBy)).toBe(true);
  expect(s50.stageFrame.tallies.failed).toBe(2);

  // Single-column stage layout for widths < 1440
  const sSingle = buildCanvasSnapshot("w1", 20, {}, {}, false, {}, { stageCols: 1 });
  expect(sSingle.stageFrame.w).toBe(STAGE_FRAME_W_SINGLE);
  expect(
    sSingle.nodes.filter((n) => n.stageGroup === "extract").every((n) => n.subColumn === 0),
  ).toBe(true);

  // Pixel target on umbrella matches row 3 (B3 vs A3)
  expect(umbrellaRetired.pixelTarget?.caption).toBe(
    "Read cell B3 (Category) with text recognition, 61% sure. Expected cell A3 (Item #).",
  );

  // Final check turns Verified at 0:58 ONLY after its own gate event following merge verification.
  const s58Unapproved = buildCanvasSnapshot("w1", 58, {}, {}, false, {}, { forkParam: true });
  expect(s58Unapproved.nodes.find((n) => n.id === "final-check")?.status).toBe("queued");

  const s58MergeOnly = buildCanvasSnapshot(
    "w1",
    58,
    { merge: { holdResolution: "approved" }, "extract-soylent": { askAnswered: true } },
    {},
    false,
    {},
    {
      forkParam: true,
      forkGateVerifiedAt: UMBRELLA_FORK_GATE_SEC,
      soylentGateVerifiedAt: SOYLENT_GATE_SEC,
      mergeGateVerifiedAt: MERGE_GATE_SEC,
    },
  );
  expect(s58MergeOnly.nodes.find((n) => n.id === "final-check")?.status).toBe("running");
  expect(s58MergeOnly.nodes.find((n) => n.id === "final-check")?.verdictLabel).toBeUndefined();

  const s58Approved = buildCanvasSnapshot(
    "w1",
    58,
    { merge: { holdResolution: "approved" }, "extract-soylent": { askAnswered: true } },
    {},
    false,
    {},
    {
      forkParam: true,
      forkGateVerifiedAt: UMBRELLA_FORK_GATE_SEC,
      soylentGateVerifiedAt: SOYLENT_GATE_SEC,
      mergeGateVerifiedAt: MERGE_GATE_SEC,
      finalCheckGateVerifiedAt: FINAL_CHECK_GATE_SEC,
    },
  );
  expect(s58Approved.nodes.find((n) => n.id === "final-check")?.status).toBe("verified");
  // The same fixture without soylent's gate: merge and final check must refuse their gates.
  const s58NoSoylentGate = buildCanvasSnapshot(
    "w1",
    58,
    { merge: { holdResolution: "approved" } },
    {},
    false,
    {},
    {
      forkParam: true,
      forkGateVerifiedAt: UMBRELLA_FORK_GATE_SEC,
      mergeGateVerifiedAt: MERGE_GATE_SEC,
      finalCheckGateVerifiedAt: FINAL_CHECK_GATE_SEC,
    },
  );
  expect(s58NoSoylentGate.nodes.find((n) => n.id === "extract-soylent")?.status).toBe("asks");
  expect(s58NoSoylentGate.nodes.find((n) => n.id === "merge")?.status).not.toBe("verified");
  expect(s58NoSoylentGate.nodes.find((n) => n.id === "final-check")?.status).not.toBe("verified");
  expect(s58Approved.nodes.find((n) => n.id === "final-check")?.verdictLabel).toBe("Verified");
  expect(s58Approved.assisted).toBe(true);
});

test("operator decisions (Approve, Reject, I'll do it, Hand back) NEVER set or overwrite gate verdicts at fixed time", () => {
  const fixedT = 68;
  const base = buildCanvasSnapshot("w1", fixedT, {}, {}, false, {}, { forkParam: true });
  const baseMerge = base.nodes.find((n) => n.id === "merge")!;
  expect(baseMerge.status).toBe("hold");
  expect(baseMerge.verdictLabel).toBeUndefined();

  // Approve records operator decision separately and resumes running — never sets Verified
  const store = useCanvasStore.getState();
  store.resolveHold("merge", "approved");
  const afterApprove = buildCanvasSnapshot(
    "w1",
    fixedT,
    useCanvasStore.getState().nodeOverrides,
    {},
    false,
    {},
    { forkParam: true },
  );
  const approvedMerge = afterApprove.nodes.find((n) => n.id === "merge")!;
  expect(approvedMerge.hold?.resolution).toBe("approved");
  // Soylent still asks, so the approved merge waits and says why (round 2, UX concern 3).
  expect(approvedMerge.status).toBe("queued");
  expect(approvedMerge.queuedReason).toBe("waits for extract soylent to be answered");
  expect(approvedMerge.status).not.toBe("verified");
  expect(approvedMerge.verdictLabel).toBeUndefined();

  // Reject records operator decision separately and pauses — never sets Failed
  useCanvasStore.setState({ nodeOverrides: {} });
  useCanvasStore.getState().resolveHold("merge", "rejected");
  const afterReject = buildCanvasSnapshot(
    "w1",
    fixedT,
    useCanvasStore.getState().nodeOverrides,
    {},
    false,
    {},
    { forkParam: true },
  );
  const rejectedMerge = afterReject.nodes.find((n) => n.id === "merge")!;
  expect(rejectedMerge.hold?.resolution).toBe("rejected");
  expect(rejectedMerge.status).toBe("hold");
  expect(rejectedMerge.status).not.toBe("failed");
  expect(rejectedMerge.verdictLabel).toBeUndefined();

  // Undo restores pending hold cleanly
  useCanvasStore.getState().undoHoldResolution("merge");
  const afterUndo = buildCanvasSnapshot(
    "w1",
    fixedT,
    useCanvasStore.getState().nodeOverrides,
    {},
    false,
    {},
    { forkParam: true },
  );
  const undoneMerge = afterUndo.nodes.find((n) => n.id === "merge")!;
  expect(undoneMerge.hold?.resolution).toBeUndefined();
  expect(undoneMerge.status).toBe("hold");

  // I'll do it enters human control (takeover) — never sets Verified
  useCanvasStore.setState({ nodeOverrides: {} });
  useCanvasStore.getState().resolveHold("merge", "fixed-it");
  const afterFixedIt = buildCanvasSnapshot(
    "w1",
    fixedT,
    useCanvasStore.getState().nodeOverrides,
    {},
    false,
    {},
    { forkParam: true },
  );
  const fixedItMerge = afterFixedIt.nodes.find((n) => n.id === "merge")!;
  expect(fixedItMerge.hold?.resolution).toBe("fixed-it");
  expect(fixedItMerge.status).toBe("takeover");
  expect(fixedItMerge.takeover?.active).toBe(true);
  expect(fixedItMerge.status).not.toBe("verified");
  expect(fixedItMerge.verdictLabel).toBeUndefined();

  // Handing back the same merge preserves its verdict at the same late snapshot.
  useCanvasStore.getState().handBackFixedIt("merge");
  const afterMergeHandBack = buildCanvasSnapshot(
    "w1",
    fixedT,
    useCanvasStore.getState().nodeOverrides,
    {},
    false,
    {},
    { forkParam: true },
  );
  const handedBackMerge = afterMergeHandBack.nodes.find((n) => n.id === "merge")!;
  expect(handedBackMerge.takeover).toMatchObject({ active: false, resolvedAs: "fixed-it" });
  // Soylent still asks, so the handed-back merge waits for it (round 2, UX concern 3).
  expect(handedBackMerge.status).toBe("queued");
  expect(handedBackMerge.queuedReason).toBe("waits for extract soylent to be answered");
  expect(handedBackMerge.verdictLabel).toBeUndefined();

  // Standalone hand-back on merge at fixed t=68 also preserves its verdict.
  useCanvasStore.setState({ nodeOverrides: {} });
  useCanvasStore.getState().handBackFixedIt("merge");
  const afterStandaloneHandBack = buildCanvasSnapshot(
    "w1",
    fixedT,
    useCanvasStore.getState().nodeOverrides,
    {},
    false,
    {},
    { forkParam: true },
  );
  const standaloneMerge = afterStandaloneHandBack.nodes.find((n) => n.id === "merge")!;
  expect(standaloneMerge.takeover).toMatchObject({ active: false, resolvedAs: "fixed-it" });
  expect(standaloneMerge.status).toBe("queued");
  expect(standaloneMerge.queuedReason).toBe("waits for extract soylent to be answered");
  expect(standaloneMerge.verdictLabel).toBeUndefined();

  // Hand back on initech takeover at fixed t=30 returns to running — never sets Verified
  useCanvasStore.setState({ nodeOverrides: {} });
  useCanvasStore.getState().handBackFixedIt("extract-initech");
  const afterHandBack = buildCanvasSnapshot("w1", 30, useCanvasStore.getState().nodeOverrides);
  const initech = afterHandBack.nodes.find((n) => n.id === "extract-initech")!;
  expect(initech.takeover?.resolvedAs).toBe("fixed-it");
  expect(initech.takeover?.active).toBe(false);
  expect(initech.status).toBe("running");
  expect(initech.status).not.toBe("verified");
  expect(initech.verdictLabel).toBeUndefined();
});

test("replay records the merge gate event separately from operator resolution and scrubbing", () => {
  const store = useCanvasStore.getState();
  store.setForkParam(true);
  store.setTimelineT(50);
  settleSoylentGate();
  store.resolveHold("merge", "approved");
  store.advancePlayback(53.9, true);
  const verdict = () => getActiveSnapshot().nodes.find((node) => node.id === "merge")?.verdictLabel;
  expect(verdict()).toBeUndefined();
  store.setTimelineT(54);
  expect(verdict()).toBeUndefined();
  store.advancePlayback(54.1, true);
  expect(verdict()).toBe("Verified");
  store.setTimelineT(54);
  expect(verdict()).toBeUndefined();
  store.setTimelineT(58);
  expect(verdict()).toBe("Verified");
  store.replayDemo();
  expect(useCanvasStore.getState().mergeGateVerifiedAt).toBeUndefined();
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  expect(useCanvasStore.getState().soylentGateVerifiedAt).toBeUndefined();
  expect(useCanvasStore.getState().forkGateVerifiedAt).toBeUndefined();
});

test("final-check requires its own gate event after eligibility: late merge approval at 59s never verifies final-check on the same tick", () => {
  // Exact R1 blocker reproduction: fork already legitimately verified, paused at t=59, approve merge.
  useCanvasStore.setState({
    scenario: "w1",
    worstCase: false,
    forkParam: true,
    timelineT: 59,
    playing: false,
    nodeOverrides: {
      "extract-umbrella": { forkedFromCp1: true, forkedAt: 30 },
    },
    forkGateVerifiedAt: UMBRELLA_FORK_GATE_SEC,
    soylentGateVerifiedAt: undefined,
    mergeGateVerifiedAt: undefined,
    finalCheckGateVerifiedAt: undefined,
    nodeGateVerifiedAt: {},
    pendingActions: [],
    operatorLog: [],
  });

  const store = useCanvasStore.getState();
  settleSoylentGate();
  store.resolveHold("merge", "approved");
  expect(useCanvasStore.getState().mergeGateVerifiedAt).toBeUndefined();
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();

  // First playback tick at 59.1 records merge's gate event, NOT final-check's.
  store.advancePlayback(59.1, true);
  expect(useCanvasStore.getState().mergeGateVerifiedAt).toBe(59.1);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  const snapAt591 = getActiveSnapshot();
  const mergeAt591 = snapAt591.nodes.find((n) => n.id === "merge")!;
  const finalAt591 = snapAt591.nodes.find((n) => n.id === "final-check")!;
  expect(mergeAt591.status).toBe("verified");
  expect(mergeAt591.verdictLabel).toBe("Verified");
  expect(finalAt591.status).toBe("running");
  expect(finalAt591.verdictLabel).toBeUndefined();

  // Negative controls: same-tick repeat and scrubbing forward without playback must NOT verify final-check.
  store.advancePlayback(59.1, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  expect(
    getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
  ).toBeUndefined();

  for (const scrubT of [59.1, 59.5, 60, 68]) {
    store.setTimelineT(scrubT);
    const scrubbed = getActiveSnapshot().nodes.find((n) => n.id === "final-check")!;
    expect(scrubbed.status).toBe("running");
    expect(scrubbed.verdictLabel).toBeUndefined();
  }

  // Negative control: backward playback call from 60 -> 59.2 must NOT verify final-check.
  store.advancePlayback(59.2, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  expect(
    getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
  ).toBeUndefined();

  // Positive control: genuine forward playback (59.1 -> 59.2, > 59.1 && >= 58) verifies final-check.
  store.setTimelineT(59.1);
  store.advancePlayback(59.2, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBe(59.2);
  const finalAt592 = getActiveSnapshot().nodes.find((n) => n.id === "final-check")!;
  expect(finalAt592.status).toBe("verified");
  expect(finalAt592.verdictLabel).toBe("Verified");

  // Scrubbing back before finalCheckGateVerifiedAt returns final-check to running.
  store.setTimelineT(59.1);
  expect(getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status).toBe("running");
  expect(
    getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
  ).toBeUndefined();

  // Operator takeover + hand-back on final-check invalidates the prior gate until a fresh later gate tick.
  store.setTimelineT(59.3);
  store.takeOverNode("final-check");
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  expect(getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status).toBe("takeover");
  expect(
    getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
  ).toBeUndefined();
  store.handBackFixedIt("final-check");
  store.advancePlayback(59.3, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  store.setTimelineT(60);
  expect(
    getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
  ).toBeUndefined();
  // Negative control: backward playback from 60 -> 59.4 does not re-verify.
  store.advancePlayback(59.4, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  // Positive control: genuine forward playback from 59.3 -> 59.4 re-verifies.
  store.setTimelineT(59.3);
  store.advancePlayback(59.4, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBe(59.4);
  expect(getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel).toBe(
    "Verified",
  );

  // Rejecting or undoing merge clears BOTH mergeGateVerifiedAt and finalCheckGateVerifiedAt.
  store.setTimelineT(50);
  store.resolveHold("merge", "rejected");
  expect(useCanvasStore.getState().mergeGateVerifiedAt).toBeUndefined();
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  store.setTimelineT(60);
  expect(getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status).toBe("queued");
  expect(
    getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
  ).toBeUndefined();

  // Direct snapshot defense-in-depth: equal merge and final-check gate timestamps cannot verify final-check.
  const sameTickSnap = buildCanvasSnapshot(
    "w1",
    59.1,
    { merge: { holdResolution: "approved" }, "extract-soylent": { askAnswered: true } },
    {},
    false,
    {},
    {
      forkParam: true,
      forkGateVerifiedAt: UMBRELLA_FORK_GATE_SEC,
      soylentGateVerifiedAt: SOYLENT_GATE_SEC,
      mergeGateVerifiedAt: 59.1,
      finalCheckGateVerifiedAt: 59.1,
    },
  );
  expect(sameTickSnap.nodes.find((n) => n.id === "merge")?.status).toBe("verified");
  expect(sameTickSnap.nodes.find((n) => n.id === "final-check")?.status).toBe("running");
  expect(sameTickSnap.nodes.find((n) => n.id === "final-check")?.verdictLabel).toBeUndefined();

  // Normal earlier timeline progression: merge verifies at 54.1, final-check waits until >= 58.
  useCanvasStore.getState().replayDemo();
  store.setForkParam(true);
  store.setPlaying(false);
  store.setTimelineT(50);
  store.advancePlayback(50.05, true); // records the fork gate on its own tick
  settleSoylentGate();
  store.resolveHold("merge", "approved");
  store.advancePlayback(54.1, true);
  expect(useCanvasStore.getState().mergeGateVerifiedAt).toBe(54.1);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  store.advancePlayback(FINAL_CHECK_GATE_SEC - 0.1, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBeUndefined();
  expect(getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status).toBe("running");
  store.advancePlayback(FINAL_CHECK_GATE_SEC, true);
  expect(useCanvasStore.getState().finalCheckGateVerifiedAt).toBe(FINAL_CHECK_GATE_SEC);
  expect(getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel).toBe(
    "Verified",
  );
});

test("final-check completes via a distinct later playback event at the 60s ceiling across all three W1 variants", () => {
  const ceilingVariants = [
    { name: "w1-operator-fork", forkParam: false, worstCase: false },
    { name: "w1-fork-param", forkParam: true, worstCase: false },
    { name: "w1-worst-operator-fork", forkParam: false, worstCase: true },
  ] as const;

  for (const variant of ceilingVariants) {
    useCanvasStore.getState().replayDemo();
    const store = useCanvasStore.getState();
    store.setWorstCase(variant.worstCase);
    store.setForkParam(variant.forkParam);
    store.setPlaying(false);

    // Establish a legitimately verified umbrella fork first.
    if (!variant.forkParam) {
      store.setTimelineT(30);
      store.forkFromCp1("extract-umbrella");
      store.setPlaying(false);
    } else {
      store.setTimelineT(30);
    }
    store.advancePlayback(UMBRELLA_FORK_GATE_SEC, true);
    expect(useCanvasStore.getState().forkGateVerifiedAt, variant.name).toBe(UMBRELLA_FORK_GATE_SEC);

    // Approve Merge at 59.95 s while paused, then advance across 60 s (60.05 s -> clamped 60 s).
    store.setTimelineT(59.95);
    settleSoylentGate();
    store.resolveHold("merge", "approved");
    store.advancePlayback(60.05, true);
    if (variant.worstCase) {
      store.advancePlayback(60.1, true);
      expectWorstCaseStaysUnverified(variant.name);
      continue;
    }

    const afterMergeTick = useCanvasStore.getState();
    expect(afterMergeTick.timelineT, variant.name).toBe(60);
    expect(afterMergeTick.mergeGateVerifiedAt, variant.name).toBe(60);
    expect(afterMergeTick.mergeGateVerifiedSeq, variant.name).toBeDefined();
    expect(afterMergeTick.finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(hasPendingCeilingGate(afterMergeTick, true), variant.name).toBe(true);

    const snap1 = getActiveSnapshot();
    expect(snap1.nodes.find((n) => n.id === "merge")?.status, variant.name).toBe("verified");
    expect(snap1.nodes.find((n) => n.id === "merge")?.verdictLabel, variant.name).toBe("Verified");
    expect(snap1.nodes.find((n) => n.id === "final-check")?.status, variant.name).toBe("running");
    expect(
      snap1.nodes.find((n) => n.id === "final-check")?.verdictLabel,
      variant.name,
    ).toBeUndefined();

    // Negative control 1: zero-delta repeat at 60 s does not record final-check's gate.
    store.advancePlayback(60, true);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");

    // Negative control 2: scrubbing alone never records final-check's gate.
    store.setTimelineT(59.95);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("queued");
    store.setTimelineT(60);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");

    // Negative control 3: direct snapshot with equal ceiling timestamps & equal/missing seq cannot verify.
    const sameSeqSnap = buildCanvasSnapshot(
      "w1",
      60,
      useCanvasStore.getState().nodeOverrides,
      {},
      false,
      {},
      {
        forkParam: variant.forkParam,
        worstCase: variant.worstCase,
        forkGateVerifiedAt: UMBRELLA_FORK_GATE_SEC,
        soylentGateVerifiedAt: afterMergeTick.soylentGateVerifiedAt,
        soylentGateVerifiedSeq: afterMergeTick.soylentGateVerifiedSeq,
        mergeGateVerifiedAt: 60,
        mergeGateVerifiedSeq: afterMergeTick.mergeGateVerifiedSeq,
        finalCheckGateVerifiedAt: 60,
        finalCheckGateVerifiedSeq: afterMergeTick.mergeGateVerifiedSeq,
      },
    );
    expect(sameSeqSnap.nodes.find((n) => n.id === "final-check")?.status, variant.name).toBe(
      "running",
    );
    expect(
      sameSeqSnap.nodes.find((n) => n.id === "final-check")?.verdictLabel,
      variant.name,
    ).toBeUndefined();

    // Positive control: a distinct later eligible playback tick at the ceiling (e.g. 60 + 0.016s)
    // records final-check's own gate event even though display time remains clamped at 60 s.
    store.advancePlayback(60.016, true);
    const afterFinalTick = useCanvasStore.getState();
    expect(afterFinalTick.timelineT, variant.name).toBe(60);
    expect(afterFinalTick.finalCheckGateVerifiedAt, variant.name).toBe(60);
    expect(afterFinalTick.finalCheckGateVerifiedSeq, variant.name).toBeGreaterThan(
      afterFinalTick.mergeGateVerifiedSeq!,
    );
    expect(hasPendingCeilingGate(afterFinalTick, true), variant.name).toBe(false);
    const snap2 = getActiveSnapshot();
    expect(snap2.nodes.find((n) => n.id === "final-check")?.status, variant.name).toBe("verified");
    expect(snap2.nodes.find((n) => n.id === "final-check")?.verdictLabel, variant.name).toBe(
      "Verified",
    );

    // Stale lifecycle controls at the ceiling: takeover + hand-back clears prior gate,
    // same-tick & scrub stay Running, stale seq snapshot stays Running, later tick re-verifies.
    const staleFinalSeq = afterFinalTick.finalCheckGateVerifiedSeq!;
    store.takeOverNode("final-check");
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
      variant.name,
    ).toBeUndefined();
    store.handBackFixedIt("final-check");
    store.advancePlayback(60, true);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    store.setTimelineT(59.9);
    store.setTimelineT(60);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");

    const staleFinalSnap = buildCanvasSnapshot(
      "w1",
      60,
      useCanvasStore.getState().nodeOverrides,
      {},
      false,
      {},
      {
        forkParam: variant.forkParam,
        worstCase: variant.worstCase,
        forkGateVerifiedAt: UMBRELLA_FORK_GATE_SEC,
        soylentGateVerifiedAt: afterFinalTick.soylentGateVerifiedAt,
        soylentGateVerifiedSeq: afterFinalTick.soylentGateVerifiedSeq,
        mergeGateVerifiedAt: 60,
        mergeGateVerifiedSeq: afterFinalTick.mergeGateVerifiedSeq,
        finalCheckGateVerifiedAt: 60,
        finalCheckGateVerifiedSeq: staleFinalSeq,
      },
    );
    expect(staleFinalSnap.nodes.find((n) => n.id === "final-check")?.status, variant.name).toBe(
      "running",
    );

    store.advancePlayback(60.05, true);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
      variant.name,
    ).toBe("Verified");

    // Reject & Undo clear both merge and final-check ceiling gates and never keep autoplay pending.
    store.resolveHold("merge", "rejected");
    expect(useCanvasStore.getState().mergeGateVerifiedAt, variant.name).toBeUndefined();
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(hasPendingCeilingGate(useCanvasStore.getState(), true), variant.name).toBe(false);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("queued");

    store.undoHoldResolution("merge");
    expect(useCanvasStore.getState().mergeGateVerifiedAt, variant.name).toBeUndefined();
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(hasPendingCeilingGate(useCanvasStore.getState(), true), variant.name).toBe(false);
  }
});

test("scrub-to-60s, seek, pause/resume, zero-elapsed, and negative-elapsed NEVER manufacture final-check Verified across all three W1 variants", () => {
  const variants = [
    { name: "w1-operator-fork", forkParam: false, worstCase: false },
    { name: "w1-fork-param", forkParam: true, worstCase: false },
    { name: "w1-worst-operator-fork", forkParam: false, worstCase: true },
  ] as const;

  for (const variant of variants) {
    useCanvasStore.getState().replayDemo();
    const store = useCanvasStore.getState();
    store.setWorstCase(variant.worstCase);
    store.setForkParam(variant.forkParam);
    store.setPlaying(false);

    // 1. Legitimately verify umbrella fork.
    store.setTimelineT(30);
    if (!variant.forkParam) {
      store.forkFromCp1("extract-umbrella");
      store.setPlaying(false);
    }
    store.advancePlayback(UMBRELLA_FORK_GATE_SEC, true);
    expect(useCanvasStore.getState().forkGateVerifiedAt, variant.name).toBe(UMBRELLA_FORK_GATE_SEC);

    // 2. Exact R3 FAIL setup: approve Merge at 58.875 s, advance to 59.125 s so Merge verifies
    //    and Final check has no gate yet.
    store.setTimelineT(58.875);
    settleSoylentGate();
    store.resolveHold("merge", "approved");
    store.advancePlayback(59.125, true);
    if (variant.worstCase) {
      store.advancePlayback(59.25, true);
      expectWorstCaseStaysUnverified(variant.name);
      continue;
    }
    expect(useCanvasStore.getState().mergeGateVerifiedAt, variant.name).toBe(59.125);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");
    const seqAfterMerge = useCanvasStore.getState().playbackEventSeq;

    // Entry path A (scrub to 60s while paused): must keep Final check Running.
    store.setTimelineT(60);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(useCanvasStore.getState().playbackEventSeq, variant.name).toBe(seqAfterMerge);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");

    // Entry path B (zero-elapsed ceiling tick from 60s — exact R3 FINAL FAIL): must stay Running.
    store.advancePlayback(60, true);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(useCanvasStore.getState().playbackEventSeq, variant.name).toBe(seqAfterMerge);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
      variant.name,
    ).toBeUndefined();

    // Entry path C (pause/resume toggle without forward time): must stay Running.
    store.setPlaying(true);
    store.setPlaying(false);
    store.advancePlayback(60, true);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");

    // Entry path D (negative-elapsed playback call from 60s -> 59.5s & sub-ceiling zero-elapsed 59.5 -> 59.5):
    store.advancePlayback(59.5, true);
    expect(useCanvasStore.getState().timelineT, variant.name).toBe(59.5);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(useCanvasStore.getState().playbackEventSeq, variant.name).toBe(seqAfterMerge);
    store.advancePlayback(59.5, true);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");

    // Entry path E (seek back to 59.125s and forward to 60s, plus NaN guard):
    store.setTimelineT(Number.NaN);
    store.advancePlayback(Number.NaN, true);
    store.setTimelineT(59.125);
    store.setTimelineT(60);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");

    // Positive control 1 (sub-ceiling genuine forward playback: 59.125 -> 59.25):
    store.setTimelineT(59.125);
    store.advancePlayback(59.25, true);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBe(59.25);
    expect(useCanvasStore.getState().playbackEventSeq, variant.name).toBe(seqAfterMerge + 1);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("verified");
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
      variant.name,
    ).toBe("Verified");

    // Positive control 2 (ceiling genuine forward playback after hand-back at 60s):
    store.setTimelineT(60);
    store.takeOverNode("final-check");
    store.handBackFixedIt("final-check");
    store.advancePlayback(60, true);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    store.advancePlayback(60.016, true);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBe(60);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
      variant.name,
    ).toBe("Verified");
  }
});

test("queued autoplay animation frames cannot advance playback or record gates after Pause or a Pause/Play cycle", () => {
  const variants = [
    { name: "w1-operator-fork", forkParam: false, worstCase: false },
    { name: "w1-fork-param", forkParam: true, worstCase: false },
    { name: "w1-worst-operator-fork", forkParam: false, worstCase: true },
  ] as const;

  for (const variant of variants) {
    useCanvasStore.getState().replayDemo();
    const store = useCanvasStore.getState();
    store.setWorstCase(variant.worstCase);
    store.setForkParam(variant.forkParam);
    store.setPlaying(false);

    // Establish verified fork + Merge gate at 59.125s, then scrub to 60s while paused.
    store.setTimelineT(30);
    if (!variant.forkParam) {
      store.forkFromCp1("extract-umbrella");
      store.setPlaying(false);
    }
    store.advancePlayback(UMBRELLA_FORK_GATE_SEC, true);
    store.setTimelineT(58.875);
    settleSoylentGate();
    store.resolveHold("merge", "approved");
    store.advancePlayback(59.125, true);
    store.setTimelineT(60);
    if (variant.worstCase) {
      expectWorstCaseStaysUnverified(variant.name);
      continue;
    }

    expect(useCanvasStore.getState().mergeGateVerifiedAt, variant.name).toBe(59.125);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(useCanvasStore.getState().playing, variant.name).toBe(false);
    const seqBefore = useCanvasStore.getState().playbackEventSeq;

    let clockMs = 1_000;
    const frames: Array<{ id: number; cb: (now: number) => void; cancelled: boolean }> = [];
    let nextId = 1;
    const scheduler: AutoplayScheduler = {
      requestFrame: (cb) => {
        const id = nextId++;
        frames.push({ id, cb, cancelled: false });
        return id;
      },
      cancelFrame: (id) => {
        const entry = frames.find((f) => f.id === id);
        if (entry) entry.cancelled = true;
      },
      now: () => clockMs,
    };

    // Case 1: Queued callback dispatched AFTER Pause (even before effect cleanup runs).
    store.setPlaying(true);
    const session1 = useCanvasStore.getState().playbackSessionId;
    const cleanup1 = startAutoplayLoop(session1, scheduler);
    const queuedAfterPlay = frames.at(-1)!;
    const countBeforeDispatch = frames.length;

    store.setPlaying(false);
    expect(useCanvasStore.getState().playing, variant.name).toBe(false);
    clockMs += 32;
    queuedAfterPlay.cb(clockMs);

    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(useCanvasStore.getState().playbackEventSeq, variant.name).toBe(seqBefore);
    expect(useCanvasStore.getState().playing, variant.name).toBe(false);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");
    expect(frames.length, variant.name).toBe(countBeforeDispatch);
    cleanup1();

    // Case 2a: Stale callback dispatched AFTER a synchronous Pause -> Play before cleanup runs.
    store.setPlaying(true);
    const session2 = useCanvasStore.getState().playbackSessionId;
    const cleanup2 = startAutoplayLoop(session2, scheduler);
    const staleCbBeforeCleanup = frames.at(-1)!;

    store.setPlaying(false);
    store.setPlaying(true);
    const session3 = useCanvasStore.getState().playbackSessionId;
    expect(session3, variant.name).toBeGreaterThan(session2);
    expect(useCanvasStore.getState().playing, variant.name).toBe(true);

    const countBeforeStale = frames.length;
    clockMs += 32;
    staleCbBeforeCleanup.cb(clockMs);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(useCanvasStore.getState().playbackEventSeq, variant.name).toBe(seqBefore);
    expect(useCanvasStore.getState().playing, variant.name).toBe(true);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("running");
    expect(frames.length, variant.name).toBe(countBeforeStale);

    // Case 2b: Same stale callback dispatched after cleanup while live session 3 is active.
    cleanup2();
    const cleanup3 = startAutoplayLoop(session3, scheduler);
    const liveCb3 = frames.at(-1)!;
    const countWithLive3 = frames.length;
    clockMs += 32;
    staleCbBeforeCleanup.cb(clockMs);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBeUndefined();
    expect(useCanvasStore.getState().playbackEventSeq, variant.name).toBe(seqBefore);
    expect(useCanvasStore.getState().playing, variant.name).toBe(true);
    expect(frames.length, variant.name).toBe(countWithLive3);

    // Case 3 (positive control): Ordinary resumed forward playback via live session 3 verifies
    // final-check at the 60s ceiling and stops cleanly; duplicate invocation is ignored.
    clockMs += 32;
    liveCb3.cb(clockMs);
    expect(useCanvasStore.getState().finalCheckGateVerifiedAt, variant.name).toBe(60);
    expect(useCanvasStore.getState().playbackEventSeq, variant.name).toBe(seqBefore + 1);
    expect(useCanvasStore.getState().playing, variant.name).toBe(false);
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.status,
      variant.name,
    ).toBe("verified");
    expect(
      getActiveSnapshot().nodes.find((n) => n.id === "final-check")?.verdictLabel,
      variant.name,
    ).toBe("Verified");

    clockMs += 32;
    liveCb3.cb(clockMs);
    expect(useCanvasStore.getState().playbackEventSeq, variant.name).toBe(seqBefore + 1);
    cleanup3();
  }
});

test("extract-soylent answerAsk NEVER manufactures Verified at frozen time or scrub; requires a later gate event", () => {
  for (const frozenT of [46, 50, 60, 68]) {
    useCanvasStore.getState().replayDemo();
    const store = useCanvasStore.getState();
    store.setForkParam(true);
    store.setPlaying(false);
    store.setTimelineT(frozenT);

    const before = getActiveSnapshot().nodes.find((n) => n.id === "extract-soylent")!;
    expect(before.status).toBe("asks");
    expect(before.verdictLabel).toBeUndefined();

    store.answerAsk("extract-soylent");
    expect(useCanvasStore.getState().soylentGateVerifiedAt).toBeUndefined();
    expect(useCanvasStore.getState().operatorLog.at(-1)?.gateImpact).toBe("none");

    const after = getActiveSnapshot().nodes.find((n) => n.id === "extract-soylent")!;
    expect(after.status).toBe("running");
    expect(after.asksResolved).toBe(true);
    expect(after.verdictLabel).toBeUndefined();

    for (const scrubT of [35, 45, 46, 50, 58, 60, 68]) {
      store.setTimelineT(scrubT);
      const scrubbed = getActiveSnapshot().nodes.find((n) => n.id === "extract-soylent")!;
      expect(scrubbed.status).not.toBe("verified");
      expect(scrubbed.verdictLabel).toBeUndefined();
    }
  }

  // Zero-delta playback tick at the exact answer timestamp must not fire a gate event;
  // only strictly later playback >= SOYLENT_GATE_SEC records the gate event.
  useCanvasStore.getState().replayDemo();
  const store = useCanvasStore.getState();
  store.setForkParam(true);
  store.setPlaying(false);
  store.setTimelineT(50);
  store.answerAsk("extract-soylent");
  store.advancePlayback(50, true);
  expect(useCanvasStore.getState().soylentGateVerifiedAt).toBeUndefined();
  expect(
    getActiveSnapshot().nodes.find((n) => n.id === "extract-soylent")?.verdictLabel,
  ).toBeUndefined();

  store.advancePlayback(50.1, true);
  expect(useCanvasStore.getState().soylentGateVerifiedAt).toBe(50.1);
  expect(getActiveSnapshot().nodes.find((n) => n.id === "extract-soylent")?.status).toBe(
    "verified",
  );
  expect(getActiveSnapshot().nodes.find((n) => n.id === "extract-soylent")?.verdictLabel).toBe(
    "Verified",
  );

  // Scrubbing before the recorded gate timestamp clears the verified projection.
  store.setTimelineT(50);
  expect(getActiveSnapshot().nodes.find((n) => n.id === "extract-soylent")?.status).toBe("running");
  expect(
    getActiveSnapshot().nodes.find((n) => n.id === "extract-soylent")?.verdictLabel,
  ).toBeUndefined();

  // Answering early (t=36) waits for playback to reach SOYLENT_GATE_SEC (46).
  useCanvasStore.getState().replayDemo();
  store.setForkParam(true);
  store.setPlaying(false);
  store.setTimelineT(36);
  store.answerAsk("extract-soylent");
  store.advancePlayback(SOYLENT_GATE_SEC - 0.1, true);
  expect(useCanvasStore.getState().soylentGateVerifiedAt).toBeUndefined();
  store.advancePlayback(SOYLENT_GATE_SEC, true);
  expect(useCanvasStore.getState().soylentGateVerifiedAt).toBe(SOYLENT_GATE_SEC);
  expect(getActiveSnapshot().nodes.find((n) => n.id === "extract-soylent")?.verdictLabel).toBe(
    "Verified",
  );
});

test("Reject and Undo clear stale mergeGateVerifiedAt and NEVER verify on subsequent scrub forward", () => {
  const verifyMergeViaPlayback = () => {
    useCanvasStore.getState().replayDemo();
    const store = useCanvasStore.getState();
    store.setForkParam(true);
    store.setPlaying(false);
    store.setTimelineT(50);
    store.advancePlayback(50.05, true); // records the fork gate on its own tick
    settleSoylentGate();
    store.resolveHold("merge", "approved");
    store.advancePlayback(54.1, true);
    expect(useCanvasStore.getState().mergeGateVerifiedAt).toBe(54.1);
    const verifiedMerge = getActiveSnapshot().nodes.find((n) => n.id === "merge")!;
    expect(verifiedMerge.status).toBe("verified");
    expect(verifiedMerge.verdictLabel).toBe("Verified");
    return store;
  };

  // Path A: verify -> scrub back to 50 -> Reject -> scrub forward & advance playback
  const storeA = verifyMergeViaPlayback();
  storeA.setTimelineT(50);
  storeA.resolveHold("merge", "rejected");
  expect(useCanvasStore.getState().mergeGateVerifiedAt).toBeUndefined();

  for (const forwardT of [50, 54, 54.1, 55, 58, 60, 68]) {
    storeA.setTimelineT(forwardT);
    const snap = getActiveSnapshot();
    const merge = snap.nodes.find((n) => n.id === "merge")!;
    const finalCheck = snap.nodes.find((n) => n.id === "final-check")!;
    expect(merge.hold?.resolution).toBe("rejected");
    expect(merge.status).toBe("hold");
    expect(merge.verdictLabel).toBeUndefined();
    expect(finalCheck.status).toBe("queued");
    expect(finalCheck.verdictLabel).toBeUndefined();
  }
  storeA.advancePlayback(56, true);
  expect(useCanvasStore.getState().mergeGateVerifiedAt).toBeUndefined();
  expect(getActiveSnapshot().nodes.find((n) => n.id === "merge")?.verdictLabel).toBeUndefined();

  // Path B: verify -> scrub back to 50 -> Undo -> scrub forward & advance playback
  const storeB = verifyMergeViaPlayback();
  storeB.setTimelineT(50);
  storeB.undoHoldResolution("merge");
  expect(useCanvasStore.getState().mergeGateVerifiedAt).toBeUndefined();

  for (const forwardT of [50, 54, 54.1, 55, 58, 60, 68]) {
    storeB.setTimelineT(forwardT);
    const snap = getActiveSnapshot();
    const merge = snap.nodes.find((n) => n.id === "merge")!;
    const finalCheck = snap.nodes.find((n) => n.id === "final-check")!;
    expect(merge.hold?.resolution).toBeUndefined();
    expect(merge.status).toBe("hold");
    expect(merge.verdictLabel).toBeUndefined();
    expect(finalCheck.status).toBe("queued");
    expect(finalCheck.verdictLabel).toBeUndefined();
  }
  storeB.advancePlayback(56, true);
  expect(useCanvasStore.getState().mergeGateVerifiedAt).toBeUndefined();
  expect(getActiveSnapshot().nodes.find((n) => n.id === "merge")?.verdictLabel).toBeUndefined();

  // Defense-in-depth: even a direct snapshot call with stale mergeGateVerifiedAt cannot verify
  // a rejected or unresolved hold.
  const staleOverrideCases: Array<Record<string, NodeOverride>> = [
    { merge: { holdResolution: "rejected" } },
    {},
  ];
  for (const overrides of staleOverrideCases) {
    const staleSnap = buildCanvasSnapshot(
      "w1",
      55,
      overrides,
      {},
      false,
      {},
      { forkParam: true, mergeGateVerifiedAt: 54.1 },
    );
    const merge = staleSnap.nodes.find((n) => n.id === "merge")!;
    expect(merge.status).toBe("hold");
    expect(merge.verdictLabel).toBeUndefined();
  }
});

test("forkFromCp1 NEVER couples extract-umbrella-f1 to clock time; requires a subsequent gate event", () => {
  for (const frozenT of [30, 44, 45, 50, 60, 68]) {
    useCanvasStore.getState().replayDemo();
    const store = useCanvasStore.getState();
    store.setForkParam(false);
    store.setPlaying(false);
    store.setTimelineT(frozenT);

    store.forkFromCp1("extract-umbrella");
    expect(useCanvasStore.getState().forkGateVerifiedAt).toBeUndefined();
    expect(useCanvasStore.getState().operatorLog.at(-1)?.gateImpact).toBe("none");

    const snap = getActiveSnapshot();
    const parent = snap.nodes.find((n) => n.id === "extract-umbrella")!;
    const child = snap.nodes.find((n) => n.id === "extract-umbrella-f1")!;
    expect(child.status).toBe("running");
    expect(child.verdictLabel).toBeUndefined();
    expect(parent.status).toBe("failed");
    expect(parent.verdictLabel).toBe("Failed");
    expect(parent.supersededBy).toBeUndefined();

    // Scrubbing to any t without a playback gate event never verifies the fork child.
    for (const scrubT of [30, 44, 45, 50, 58, 60, 68]) {
      store.setTimelineT(scrubT);
      const scrubbed = getActiveSnapshot();
      const sParent = scrubbed.nodes.find((n) => n.id === "extract-umbrella")!;
      const sChild = scrubbed.nodes.find((n) => n.id === "extract-umbrella-f1")!;
      expect(sChild.status).toBe("running");
      expect(sChild.verdictLabel).toBeUndefined();
      expect(sParent.supersededBy).toBeUndefined();
    }
  }

  // Zero-delta playback at the fork timestamp does not fire a gate event;
  // strictly later playback >= UMBRELLA_FORK_GATE_SEC verifies the fork child and retires parent.
  useCanvasStore.getState().replayDemo();
  const store = useCanvasStore.getState();
  store.setForkParam(false);
  store.setPlaying(false);
  store.setTimelineT(50);
  store.forkFromCp1("extract-umbrella");
  store.advancePlayback(50, true);
  expect(useCanvasStore.getState().forkGateVerifiedAt).toBeUndefined();
  expect(
    getActiveSnapshot().nodes.find((n) => n.id === "extract-umbrella-f1")?.verdictLabel,
  ).toBeUndefined();

  store.advancePlayback(50.1, true);
  expect(useCanvasStore.getState().forkGateVerifiedAt).toBe(50.1);
  const afterGate = getActiveSnapshot();
  expect(afterGate.nodes.find((n) => n.id === "extract-umbrella-f1")?.status).toBe("verified");
  expect(afterGate.nodes.find((n) => n.id === "extract-umbrella-f1")?.verdictLabel).toBe(
    "Verified",
  );
  expect(afterGate.nodes.find((n) => n.id === "extract-umbrella")?.supersededBy).toBe(
    "umbrella·f1",
  );
});

test("hard gate-integrity invariant: no operator action sets or preserves Verified across all timelines and sampled times", () => {
  type Variant = {
    name: string;
    scenario: "w1" | "scale";
    forkParam: boolean;
    worstCase: boolean;
    targets: string[];
    sampledTimes: number[];
    scrubTimes: number[];
  };
  const w1SampledTimes = [0, 18, 30, 35, 44, 46, 50, 54, 58, 60, 68];
  const w1ScrubTimes = [0, 30, 44, 46, 50, 55, 60, 68];
  const variants: Variant[] = [
    {
      name: "w1",
      scenario: "w1",
      forkParam: false,
      worstCase: false,
      targets: [
        "extract-soylent",
        "extract-umbrella",
        "extract-initech",
        "extract-globex",
        "extract-acme",
        "merge",
        "final-check",
      ],
      sampledTimes: w1SampledTimes,
      scrubTimes: w1ScrubTimes,
    },
    {
      name: "w1-fork",
      scenario: "w1",
      forkParam: true,
      worstCase: false,
      targets: [
        "extract-soylent",
        "extract-umbrella",
        "extract-umbrella-f1",
        "extract-initech",
        "merge",
        "final-check",
      ],
      sampledTimes: w1SampledTimes,
      scrubTimes: w1ScrubTimes,
    },
    {
      name: "w1-worst",
      scenario: "w1",
      forkParam: false,
      worstCase: true,
      targets: ["extract-soylent", "extract-umbrella", "extract-acme", "merge", "final-check"],
      sampledTimes: [0, 20, 30, 50, 60],
      scrubTimes: [0, 30, 50, 60],
    },
    {
      name: "scale",
      scenario: "scale",
      forkParam: false,
      worstCase: false,
      targets: [
        "scale-ext-001",
        "scale-ext-020",
        "scale-ext-056",
        "scale-ext-057",
        "scale-ext-058",
        "scale-merge-1",
        "scale-final",
      ],
      sampledTimes: [0, 30, 60],
      scrubTimes: [0, 30, 60],
    },
  ];

  type ActionSpec = {
    name: string;
    invalidatesTargetVerified: boolean;
    run: (targetId: string) => void;
  };
  const actions: ActionSpec[] = [
    {
      name: "answerAsk",
      invalidatesTargetVerified: true,
      run: (id) => useCanvasStore.getState().answerAsk(id),
    },
    {
      name: "Approve",
      invalidatesTargetVerified: true,
      run: (id) => useCanvasStore.getState().resolveHold(id, "approved"),
    },
    {
      name: "I'll do it",
      invalidatesTargetVerified: true,
      run: (id) => useCanvasStore.getState().resolveHold(id, "fixed-it"),
    },
    {
      name: "Reject",
      invalidatesTargetVerified: true,
      run: (id) => useCanvasStore.getState().resolveHold(id, "rejected"),
    },
    {
      name: "Undo",
      invalidatesTargetVerified: false,
      run: (id) => useCanvasStore.getState().undoHoldResolution(id),
    },
    {
      name: "forkFromCp1",
      invalidatesTargetVerified: false,
      run: (id) => useCanvasStore.getState().forkFromCp1(id),
    },
    {
      name: "retryFromCp1",
      invalidatesTargetVerified: true,
      run: (id) => useCanvasStore.getState().retryFromCp1(id),
    },
    {
      name: "takeOver",
      invalidatesTargetVerified: true,
      run: (id) => useCanvasStore.getState().takeOverNode(id),
    },
    {
      name: "handBackFixedIt",
      invalidatesTargetVerified: true,
      run: (id) => useCanvasStore.getState().handBackFixedIt(id),
    },
    {
      name: "confirmFieldEdit",
      invalidatesTargetVerified: false,
      run: (id) => {
        const s = useCanvasStore.getState();
        s.proposeFieldEdit(id, id, "C9", "9.99");
        const pending = useCanvasStore.getState().pendingActions.at(-1);
        if (pending) s.confirmOperatorAction(pending.id);
      },
    },
    {
      name: "togglePause",
      invalidatesTargetVerified: false,
      run: (id) => useCanvasStore.getState().togglePauseNode(id),
    },
  ];

  const assertCoherence = (snap: ReturnType<typeof getActiveSnapshot>, ctx: string) => {
    for (const node of snap.nodes) {
      if (node.status !== "verified") {
        expect(node.verdictLabel, `${ctx}: non-verified ${node.id} had Verified label`).not.toBe(
          "Verified",
        );
      } else {
        expect(node.hold?.resolution, `${ctx}: verified ${node.id} has rejected hold`).not.toBe(
          "rejected",
        );
        expect(node.takeover?.active, `${ctx}: verified ${node.id} has active takeover`).not.toBe(
          true,
        );
      }
    }
  };

  for (const variant of variants) {
    for (const t of variant.sampledTimes) {
      for (const targetId of variant.targets) {
        for (const action of actions) {
          useCanvasStore.setState({
            scenario: variant.scenario,
            worstCase: variant.worstCase,
            forkParam: variant.forkParam,
            timelineT: t,
            playing: false,
            nodeOverrides: {},
            playbackEventSeq: 0,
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

          const beforeSnap = getActiveSnapshot();
          const beforeVerifiedIds = new Set(
            beforeSnap.nodes
              .filter((n) => n.status === "verified" || n.verdictLabel === "Verified")
              .map((n) => n.id),
          );
          const beforeTarget = beforeSnap.nodes.find((n) => n.id === targetId);
          const ctx = `${variant.name} t=${t} ${action.name}(${targetId})`;

          action.run(targetId);

          // No operator action may record any gate timestamp.
          const st = useCanvasStore.getState();
          expect(st.forkGateVerifiedAt, `${ctx}: set forkGateVerifiedAt`).toBeUndefined();
          expect(st.soylentGateVerifiedAt, `${ctx}: set soylentGateVerifiedAt`).toBeUndefined();
          expect(st.mergeGateVerifiedAt, `${ctx}: set mergeGateVerifiedAt`).toBeUndefined();
          expect(
            st.finalCheckGateVerifiedAt,
            `${ctx}: set finalCheckGateVerifiedAt`,
          ).toBeUndefined();
          expect(st.nodeGateVerifiedAt, `${ctx}: set nodeGateVerifiedAt`).toEqual({});

          const afterSnap = getActiveSnapshot();
          assertCoherence(afterSnap, ctx);

          // 1. No operator action may flip the target or any spawned child to Verified at frozen t.
          const afterTarget = afterSnap.nodes.find((n) => n.id === targetId);
          if (
            afterTarget &&
            (action.invalidatesTargetVerified || !beforeVerifiedIds.has(targetId))
          ) {
            expect(afterTarget.status, `${ctx}: target became/stayed verified`).not.toBe(
              "verified",
            );
            expect(afterTarget.verdictLabel, `${ctx}: target verdictLabel Verified`).not.toBe(
              "Verified",
            );
          }

          // Any newly spawned node (e.g. fork child extract-umbrella-f1 or retry child extract-globex-2)
          // must never spawn Verified.
          for (const node of afterSnap.nodes) {
            if (!beforeSnap.nodes.some((b) => b.id === node.id)) {
              expect(node.status, `${ctx}: spawned ${node.id} verified`).not.toBe("verified");
              expect(node.verdictLabel, `${ctx}: spawned ${node.id} Verified label`).not.toBe(
                "Verified",
              );
            }
          }

          // When unclamping did not jump timelineT (beforeSnap.timelineT === afterSnap.timelineT),
          // no node at all may newly become Verified.
          if (beforeSnap.timelineT === afterSnap.timelineT) {
            for (const node of afterSnap.nodes) {
              if (!beforeVerifiedIds.has(node.id)) {
                expect(node.status, `${ctx}: ${node.id} newly verified`).not.toBe("verified");
                expect(node.verdictLabel, `${ctx}: ${node.id} newly Verified label`).not.toBe(
                  "Verified",
                );
              }
            }
          }

          // 2. Scrubbing to any sampled t without playback must never verify the acted-upon target
          // (or any operator-triggered fork/retry child).
          for (const scrubT of variant.scrubTimes) {
            useCanvasStore.getState().setTimelineT(scrubT);
            const scrubSnap = getActiveSnapshot();
            assertCoherence(scrubSnap, `${ctx} scrub=${scrubT}`);
            const scrubTarget = scrubSnap.nodes.find((n) => n.id === targetId);
            if (scrubTarget && action.invalidatesTargetVerified) {
              expect(
                scrubTarget.status,
                `${ctx} scrub=${scrubT}: target verified without gate`,
              ).not.toBe("verified");
              expect(
                scrubTarget.verdictLabel,
                `${ctx} scrub=${scrubT}: target Verified label without gate`,
              ).not.toBe("Verified");
            }
            if (action.name === "forkFromCp1" && targetId === "extract-umbrella") {
              const forkChild = scrubSnap.nodes.find((n) => n.id === "extract-umbrella-f1");
              if (forkChild) {
                expect(forkChild.status, `${ctx} scrub=${scrubT}: fork child verified`).not.toBe(
                  "verified",
                );
                expect(
                  forkChild.verdictLabel,
                  `${ctx} scrub=${scrubT}: fork child Verified label`,
                ).not.toBe("Verified");
              }
            }
            if (action.name === "retryFromCp1" && targetId === "extract-globex") {
              const retryChild = scrubSnap.nodes.find((n) => n.id === "extract-globex-2");
              if (retryChild) {
                expect(retryChild.status, `${ctx} scrub=${scrubT}: retry child verified`).not.toBe(
                  "verified",
                );
                expect(
                  retryChild.verdictLabel,
                  `${ctx} scrub=${scrubT}: retry child Verified label`,
                ).not.toBe("Verified");
              }
            }
            // Unused variable guard: verify beforeTarget was sampled cleanly
            void beforeTarget;
          }
        }
      }
    }
  }

  // Confirm constants remain aligned with the scripted timeline milestones.
  expect(MERGE_GATE_SEC).toBe(54);
  expect(SOYLENT_GATE_SEC).toBe(46);
  expect(UMBRELLA_FORK_GATE_SEC).toBe(44);
  expect(FINAL_CHECK_GATE_SEC).toBe(58);
}, 15_000);

test("changing layout tokens changes running cards and rendered group cells", async () => {
  vi.resetModules();
  vi.doMock("../../docs/design/tokens.json", () => ({
    default: {
      ...tokens,
      layout: {
        ...tokens.layout,
        canvasCardWidth: 316,
        canvasCardHeight: 224,
        canvasGroupCell: 32,
      },
    },
  }));
  try {
    const { buildCanvasSnapshot } = await import("../src/canvas/w1-timeline.ts");
    const { createCanvasMotionState, nodeDimensions, renderCanvasWorld } = await import(
      "../src/canvas/canvas-renderer.ts"
    );
    const snapshot = buildCanvasSnapshot("w1", 10);
    const acme = snapshot.nodes.find((node) => node.id === "extract-acme")!;
    expect(acme.status).toBe("running");
    expect(nodeDimensions(acme)).toEqual({ w: 316, h: 224 });
    const cardWorld = renderCanvasWorld({
      ctx: createRecordingCanvasCtx().ctx,
      width: 1440,
      height: 900,
      dpr: 1,
      snapshot,
      camera: { panX: 0, panY: 0, zoom: 1 },
      previewsEnabled: false,
      nowMs: 0,
      reducedMotion: true,
      streamPool: new MockStreamPool(),
      motionState: createCanvasMotionState(),
    });
    expect(cardWorld.hitBoxes.find((box) => box.id === acme.id)).toMatchObject({
      w: 316,
      h: 224,
    });
    const { hitBoxes } = renderCanvasWorld({
      ctx: createRecordingCanvasCtx().ctx,
      width: 1440,
      height: 900,
      dpr: 1,
      snapshot,
      camera: { panX: 0, panY: 0, zoom: 0.4 },
      previewsEnabled: false,
      nowMs: 0,
      reducedMotion: true,
      streamPool: new MockStreamPool(),
      motionState: createCanvasMotionState(),
    });
    expect(hitBoxes.find((box) => box.id === acme.id)).toMatchObject({ w: 32, h: 32 });
  } finally {
    vi.doUnmock("../../docs/design/tokens.json");
    vi.resetModules();
  }
});

test("verdict colors are accents only: policy holds, asks, and vision-fallback never use verdict colors", () => {
  const verdictColors = new Set([
    tokens.color.canvas.verdict.verified,
    tokens.color.canvas.verdict.needsYou,
    tokens.color.canvas.verdict.failed,
  ]);
  expect(verdictColors.has(statusStyleFor("hold").fg)).toBe(false);
  expect(verdictColors.has(statusStyleFor("hold").ringColor ?? "")).toBe(false);
  expect(verdictColors.has(statusStyleFor("asks").fg)).toBe(false);
  expect(verdictColors.has(statusStyleFor("vision-fallback").fg)).toBe(false);
  expect(statusStyleFor("verified").fg).toBe(tokens.color.canvas.verdict.verified);
  expect(statusStyleFor("failed").fg).toBe(tokens.color.canvas.verdict.failed);
});

test("fork and retry draw neutral lineage connectors, and hovering a still-running fork stays neutral while verified outcomes keep green", () => {
  const snapshot = buildCanvasSnapshot("w1", 41, {}, {}, false, {}, { forkParam: true });
  expect(
    snapshot.edges.filter((edge) => edge.kind === "fork" || edge.kind === "retry"),
  ).toHaveLength(2);
  const { ctx, dashedStrokes, fonts } = createRecordingCanvasCtx();
  renderCanvasWorld({
    ctx,
    width: 1440,
    height: 900,
    dpr: 1,
    snapshot,
    camera: { panX: 0, panY: 0, zoom: 1 },
    previewsEnabled: false,
    nowMs: 0,
    reducedMotion: true,
    streamPool: new MockStreamPool(),
    motionState: createCanvasMotionState(),
  });
  expect(dashedStrokes).toEqual([
    tokens.color.canvas.border.strong,
    tokens.color.canvas.border.strong,
  ]);
  expect(fonts.length).toBeGreaterThan(0);
  for (const font of fonts) {
    expect(font).toMatch(/px "General Sans", system-ui, -apple-system, "Segoe UI", sans-serif$/);
  }

  // Hovering a still-running extract-umbrella-f1 at paused t=50 must paint its fan-in connector
  // neutral text.primary (#E6E8EB), NEVER Verified green (#3FB950).
  const runningForkSnap = buildCanvasSnapshot(
    "w1",
    50,
    { "extract-umbrella": { forkedFromCp1: true, forkedAt: 50 } },
    {},
    false,
    {},
    { forkParam: false },
  );
  const runningForkNode = runningForkSnap.nodes.find((n) => n.id === "extract-umbrella-f1")!;
  expect(runningForkNode.status).toBe("running");
  expect(runningForkNode.verdictLabel).toBeUndefined();

  const runningRec = createRecordingCanvasCtx();
  renderCanvasWorld({
    ctx: runningRec.ctx,
    width: 1440,
    height: 900,
    dpr: 1,
    snapshot: runningForkSnap,
    camera: { panX: 0, panY: 0, zoom: 1 },
    hoveredNodeId: "extract-umbrella-f1",
    previewsEnabled: false,
    nowMs: 0,
    reducedMotion: true,
    streamPool: new MockStreamPool(),
    motionState: createCanvasMotionState(),
  });
  const sfRightRunning = runningForkSnap.stageFrame.x + runningForkSnap.stageFrame.w;
  const highlightedRunningFanIn = runningRec.cubicStrokes.filter(
    (s) => s.lineWidth === 1.75 && Math.abs(s.fromX - sfRightRunning) < 1,
  );
  expect(highlightedRunningFanIn).toHaveLength(1);
  expect(highlightedRunningFanIn[0]?.strokeStyle).toBe(tokens.color.canvas.text.primary);
  expect(highlightedRunningFanIn[0]?.strokeStyle).not.toBe(tokens.color.canvas.verdict.verified);

  // Positive control: once extract-umbrella-f1 has an actual Verified gate outcome,
  // hovering its fan-in connector paints Verified green (#3FB950).
  const verifiedForkSnap = buildCanvasSnapshot(
    "w1",
    50,
    { "extract-umbrella": { forkedFromCp1: true, forkedAt: 30 } },
    {},
    false,
    {},
    { forkParam: true, forkGateVerifiedAt: UMBRELLA_FORK_GATE_SEC },
  );
  const verifiedForkNode = verifiedForkSnap.nodes.find((n) => n.id === "extract-umbrella-f1")!;
  expect(verifiedForkNode.status).toBe("verified");
  expect(verifiedForkNode.verdictLabel).toBe("Verified");

  const verifiedRec = createRecordingCanvasCtx();
  renderCanvasWorld({
    ctx: verifiedRec.ctx,
    width: 1440,
    height: 900,
    dpr: 1,
    snapshot: verifiedForkSnap,
    camera: { panX: 0, panY: 0, zoom: 1 },
    hoveredNodeId: "extract-umbrella-f1",
    previewsEnabled: false,
    nowMs: 0,
    reducedMotion: true,
    streamPool: new MockStreamPool(),
    motionState: createCanvasMotionState(),
  });
  const sfRightVerified = verifiedForkSnap.stageFrame.x + verifiedForkSnap.stageFrame.w;
  const highlightedVerifiedFanIn = verifiedRec.cubicStrokes.filter(
    (s) => s.lineWidth === 1.75 && Math.abs(s.fromX - sfRightVerified) < 1,
  );
  expect(highlightedVerifiedFanIn).toHaveLength(1);
  expect(highlightedVerifiedFanIn[0]?.strokeStyle).toBe(tokens.color.canvas.verdict.verified);
});

test("canvas font guard throws below 12px and mock frames use sentence-case provenance in General Sans", () => {
  const rec = createRecordingCanvasCtx();
  expect(() => setCanvasFont(rec.ctx, "11px Inter")).toThrow("below 12px floor");
  expect(() => setCanvasFont(rec.ctx, "12px Inter")).not.toThrow();

  const snap = buildCanvasSnapshot("w1", 20);
  const node = snap.nodes.find((n) => n.id === "extract-initech")!;

  const detailedRec = createRecordingCanvasCtx();
  drawSpreadsheetMockFrame(detailedRec.ctx, 640, 400, node, 1000, { detailed: true });
  expect(MOCK_FRAME_LABEL).toBe("Mock · Not evidence");
  expect(detailedRec.texts).toContain(MOCK_FRAME_LABEL);

  const thumbRec = createRecordingCanvasCtx();
  drawSpreadsheetMockFrame(thumbRec.ctx, 184, 76, node, 1000, { detailed: false });
  expect(thumbRec.texts).toContain(MOCK_FRAME_LABEL);
  for (const recorded of [detailedRec, thumbRec]) {
    expect(recorded.fonts.length).toBeGreaterThan(0);
    for (const font of recorded.fonts) {
      expect(font).toMatch(/px "General Sans", system-ui, -apple-system, "Segoe UI", sans-serif$/);
    }
  }
});

test("group layout persistence survives reload and handles missing storage keys", () => {
  // Missing keys in stored payload must normalize cleanly
  localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ movableLayout: true }));
  const partial = loadSavedLayout();
  expect(partial.movableLayout).toBe(true);
  expect(partial.positions).toEqual({});
  expect(partial.groupPositions).toEqual({});
  expect(partial.expandedGroups).toEqual({});

  // Persist group position + expanded state and reload
  const store = useCanvasStore.getState();
  store.setGroupPosition("group-extract", 320, 48, true);
  store.toggleGroupExpanded("group-extract");

  useCanvasStore.setState({ groupPositions: {}, expandedGroups: {} });
  useCanvasStore.getState().reloadPersistedLayout();

  const reloaded = useCanvasStore.getState();
  expect(reloaded.groupPositions["group-extract"]).toEqual({ x: 320, y: 48, pinned: true });
  expect(reloaded.expandedGroups["group-extract"]).toBe(true);

  const snap = buildCanvasSnapshot(
    "w1",
    20,
    {},
    reloaded.savedPositions,
    reloaded.movableLayout,
    reloaded.expandedGroups,
    { groupPositions: reloaded.groupPositions },
  );
  expect(snap.stageFrame.x).toBe(320);
  expect(snap.stageFrame.y).toBe(48);
});

test("Scale mode has 100 nodes with 12-node Live shelf and stream cap <= 12", () => {
  const scale = buildCanvasSnapshot("scale", 20);
  expect(scale.runTitle).toBe("Collect Q3 prices from 96 supplier sheets");
  expect(scale.nodes).toHaveLength(100);
  expect(scale.liveShelfNodeIds).toHaveLength(12);

  expect(
    selectActiveStreamIds({
      nodes: scale.nodes,
      zoomLevel: "group",
      previewsEnabled: false,
      scenario: "scale",
      liveShelfNodeIds: scale.liveShelfNodeIds,
    }),
  ).toEqual([]);

  const scaleStreams = selectActiveStreamIds({
    nodes: scale.nodes,
    zoomLevel: "group",
    previewsEnabled: true,
    scenario: "scale",
    liveShelfNodeIds: scale.liveShelfNodeIds,
  });
  expect(scaleStreams.length).toBeLessThanOrEqual(MAX_ACTIVE_STREAMS);
  expect(scaleStreams.length).toBe(12);
});

test("worst-case mode includes all break-ui stress fixtures", () => {
  const s20 = buildCanvasSnapshot("w1", 20, {}, {}, false, {}, { worstCase: true });
  expect(s20.needsYouNodeIds).toHaveLength(1);

  const s30 = buildCanvasSnapshot("w1", 30, {}, {}, false, {}, { worstCase: true });
  expect(s30.needsYouNodeIds).toHaveLength(14);
  const acme = s30.nodes.find((n) => n.id === "extract-acme")!;
  expect(acme.name).toBe("Wiśniewska-Kowalczyk Industrial Holdings");
  expect(acme.appTarget).toBe("northwind-industries-holdings-price-list-final-v7.xlsx");
  expect(
    acme.pinnedFields.some(
      (f) => f.label === "Average unit price (ex VAT)" && f.value === "1,284,906.55",
    ),
  ).toBe(true);
  expect(s30.nodes.find((n) => n.id === "extract-globex")?.name).toBe("高橋精密工業株式会社");
  expect(s30.nodes.find((n) => n.id === "extract-wayne")?.actions).toEqual([]);
  expect(s30.nodes.find((n) => n.id === "extract-stark")?.actions[0]?.label.length).toBe(80);
});

test("steering edits and injected actions require confirmation and never alter verdicts", () => {
  useCanvasStore.setState({ timelineT: 30, playing: false });
  const store = useCanvasStore.getState();
  store.proposeFieldEdit("extract-umbrella", "extract umbrella", "C9", "6.80");
  store.proposeInjectAction("extract-umbrella", "extract umbrella", "keyPress ctrl+s");

  let state = useCanvasStore.getState();
  expect(state.pendingActions).toHaveLength(2);
  expect(state.pendingActions[0]?.summary).toBe("Set C9 to 6.80?");

  for (const act of state.pendingActions) {
    store.confirmOperatorAction(act.id);
  }
  state = useCanvasStore.getState();
  expect(state.pendingActions.every((a) => a.status === "confirmed")).toBe(true);
  expect(state.operatorLog).toHaveLength(2);
  expect(state.operatorLog.every((l) => l.gateImpact === "none")).toBe(true);

  const snap = buildCanvasSnapshot("w1", 30, state.nodeOverrides);
  const umbrella = snap.nodes.find((n) => n.id === "extract-umbrella")!;
  expect(umbrella.status).toBe("failed");
  expect(umbrella.verdictLabel).toBe("Failed");
  expect(umbrella.pinnedFields.find((f) => f.id === "C9")?.value).toBe("6.80");
  expect(umbrella.actions.at(-1)?.isOperator).toBe(true);
});

test("CanvasApp renders quiet chrome, no Ledger/Lane picker, sentence-case errors, and zero banned strings", () => {
  const html = renderToStaticMarkup(<CanvasApp />);
  expect(html).toContain("Collect Q3 prices from 12 supplier sheets");
  expect(html).toContain("Demo");
  expect(html).not.toContain("Ledger");
  expect(html).not.toContain("Lane");
  expect(html).not.toContain("STALE_CELL_REF");
  expect(html).not.toContain("TARGET_MISMATCH");
  expect(html).not.toContain("Gate verdicts cannot be overridden");
  expect(html).not.toContain("Hand back resolves as");
  expect(html).not.toContain("PASSIVE STREAM");
  expect(html).not.toContain("NEVER A GATE INPUT");
});
