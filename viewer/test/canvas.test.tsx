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
  getActiveSnapshot,
  LAYOUT_STORAGE_KEY,
  loadSavedLayout,
  useCanvasStore,
} from "../src/canvas/canvas-store.ts";
import {
  drawSpreadsheetMockFrame,
  MAX_ACTIVE_STREAMS,
  MOCK_FRAME_LABEL,
  MockStreamPool,
  selectActiveStreamIds,
} from "../src/canvas/mock-streams.ts";
import {
  buildCanvasSnapshot,
  isChipStatus,
  STAGE_FRAME_W_SINGLE,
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
  const savedState: Array<{ dashed: boolean; strokeStyle: string }> = [];
  let currentFont = "";
  let currentStrokeStyle = "";
  let dashed = false;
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
    lineWidth: 1,
    globalAlpha: 1,
    textBaseline: "middle",
    textAlign: "left",
    save() {
      savedState.push({ dashed, strokeStyle: currentStrokeStyle });
    },
    restore() {
      const prev = savedState.pop();
      dashed = prev?.dashed ?? false;
      currentStrokeStyle = prev?.strokeStyle ?? "";
    },
    fillRect() {},
    strokeRect() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arcTo() {},
    arc() {},
    stroke() {
      if (dashed) dashedStrokes.push(currentStrokeStyle);
    },
    fill() {},
    setLineDash(pattern: number[]) {
      dashed = pattern.length > 0;
    },
    setTransform() {},
    bezierCurveTo() {},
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
  return { ctx, texts, fonts, dashedStrokes };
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
    mergeGateVerifiedAt: undefined,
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
  const s50 = buildCanvasSnapshot("w1", 50, {}, {}, false, {}, { forkParam: true });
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
    "resolved B3 'Category' via ocr ~ 0.61, expected A3 'Item #'",
  );

  // Final check turns Verified at 0:58 after the merge gate event.
  const s58Unapproved = buildCanvasSnapshot("w1", 58, {}, {}, false, {}, { forkParam: true });
  expect(s58Unapproved.nodes.find((n) => n.id === "final-check")?.status).toBe("queued");

  const s58Approved = buildCanvasSnapshot(
    "w1",
    58,
    { merge: { holdResolution: "approved" }, "extract-soylent": { askAnswered: true } },
    {},
    false,
    {},
    { forkParam: true, mergeGateVerifiedAt: 54 },
  );
  expect(s58Approved.nodes.find((n) => n.id === "final-check")?.status).toBe("verified");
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
  expect(approvedMerge.status).toBe("running");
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
  expect(handedBackMerge.status).toBe("running");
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
  expect(standaloneMerge.status).toBe("running");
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
});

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
    tokens.color.verdict.verified.fg,
    tokens.color.verdict.recovered.fg,
    tokens.color.verdict.failed.fg,
    tokens.color.verdict.unknown.fg,
  ]);
  expect(verdictColors.has(statusStyleFor("hold").fg)).toBe(false);
  expect(verdictColors.has(statusStyleFor("hold").ringColor ?? "")).toBe(false);
  expect(verdictColors.has(statusStyleFor("asks").fg)).toBe(false);
  expect(verdictColors.has(statusStyleFor("vision-fallback").fg)).toBe(false);
  expect(statusStyleFor("verified").fg).toBe(tokens.color.verdict.verified.fg);
  expect(statusStyleFor("failed").fg).toBe(tokens.color.verdict.failed.fg);
});

test("fork and retry draw neutral lineage connectors", () => {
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
  expect(dashedStrokes).toEqual([tokens.color.border.strong, tokens.color.border.strong]);
  expect(fonts.length).toBeGreaterThan(0);
  for (const font of fonts) {
    expect(font).toMatch(/px "Source Serif 4 Variable", serif$/);
  }
});

test("canvas font guard throws below 12px and mock frames use sentence-case provenance in Source Serif", () => {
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
      expect(font).toMatch(/px "Source Serif 4 Variable", serif$/);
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
      (f) => f.label === "averageUnitPriceExVat" && f.value === "1,284,906.55",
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
