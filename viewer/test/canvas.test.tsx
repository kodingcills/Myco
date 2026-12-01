import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test } from "vitest";
import { useCanvasStore } from "../src/canvas/canvas-store.ts";
import { MAX_ACTIVE_STREAMS, selectActiveStreamIds } from "../src/canvas/mock-streams.ts";
import { buildCanvasSnapshot, W1_SUPPLIERS } from "../src/canvas/w1-timeline.ts";
import { CanvasApp } from "../src/components/canvas/CanvasApp.tsx";

beforeEach(() => {
  useCanvasStore.setState({
    scenario: "w1",
    timelineT: 68,
    playing: false,
    previewsEnabled: false,
    movableLayout: false,
    savedPositions: {},
    expandedGroups: {},
    selectedNodeId: "extract-umbrella",
    focusedNodeId: undefined,
    pixelMode: false,
    followRun: false,
    commandMenuOpen: false,
    shortcutsOpen: false,
    nodeOverrides: {},
    pendingActions: [],
    operatorLog: [],
  });
});

test("W1 snapshot includes all 12 suppliers and every run state across the scripted timeline", () => {
  const s68 = buildCanvasSnapshot("w1", 68);
  expect(s68.runTitle).toBe("Collect Q3 prices from 12 supplier sheets");
  for (const supplier of W1_SUPPLIERS) {
    expect(s68.nodes.some((n) => n.id === `extract-${supplier}`)).toBe(true);
  }
  const statuses = new Set(s68.nodes.map((n) => n.status));
  expect(statuses).toContain("verified");
  expect(statuses).toContain("failed");
  expect(statuses).toContain("hold");
  expect(statuses).toContain("asks");
  expect(statuses).toContain("takeover");
  expect(statuses).toContain("running");
  expect(statuses).toContain("queued");

  const umbrella = s68.nodes.find((n) => n.id === "extract-umbrella")!;
  expect(umbrella.source).toBe("ocr");
  expect(umbrella.causeLine).toBe('TARGET_MISMATCH: mapped "Category", not "Item #"');
  expect(umbrella.pixelTarget).toBeDefined();

  const forkNode = s68.nodes.find((n) => n.id === "extract-umbrella-f1")!;
  expect(forkNode.fork?.fromCheckpoint).toBe("cp1");
  expect(forkNode.fork?.noteSha256).toBeTruthy();
  expect(forkNode.fork?.noteLength).toBeGreaterThan(0);

  expect(s68.edges.some((e) => e.kind === "retry" && e.to === "extract-globex-2")).toBe(true);
  expect(s68.edges.some((e) => e.kind === "fork" && e.to === "extract-umbrella-f1")).toBe(true);
  expect(s68.edges.some((e) => e.kind === "winner" && e.from === "extract-umbrella-f1")).toBe(true);

  const s100 = buildCanvasSnapshot("w1", 100);
  expect(s100.assisted).toBe(true);
  expect(s100.nodes.find((n) => n.id === "final-check")?.status).toBe("verified");
});

test("Scale mode creates 100 nodes and stream selection never exceeds 12 active streams", () => {
  const scale = buildCanvasSnapshot("scale", 68);
  expect(scale.nodes).toHaveLength(100);

  expect(
    selectActiveStreamIds({
      nodes: scale.nodes,
      zoomLevel: "card",
      previewsEnabled: false,
    }),
  ).toEqual([]);

  expect(
    selectActiveStreamIds({
      nodes: scale.nodes,
      zoomLevel: "group",
      previewsEnabled: true,
    }),
  ).toEqual([]);

  const cardStreams = selectActiveStreamIds({
    nodes: scale.nodes,
    zoomLevel: "card",
    previewsEnabled: true,
  });
  expect(cardStreams.length).toBeLessThanOrEqual(MAX_ACTIVE_STREAMS);
  expect(cardStreams.length).toBe(12);

  const focusStreams = selectActiveStreamIds({
    nodes: scale.nodes,
    zoomLevel: "focus",
    focusedNodeId: "scale-ext-049",
    previewsEnabled: false,
  });
  expect(focusStreams).toEqual(["scale-ext-049"]);
});

test("steering edits and injected actions require confirmation and never alter verdicts", () => {
  const store = useCanvasStore.getState();
  store.proposeFieldEdit("extract-umbrella", "extract umbrella", "C9", "9.99");
  store.proposeInjectAction("extract-umbrella", "extract umbrella", "keyPress ctrl+s");

  let state = useCanvasStore.getState();
  expect(state.pendingActions).toHaveLength(2);
  expect(state.pendingActions.every((a) => a.status === "pending")).toBe(true);

  for (const act of state.pendingActions) {
    store.confirmOperatorAction(act.id);
  }
  state = useCanvasStore.getState();
  expect(state.pendingActions.every((a) => a.status === "confirmed")).toBe(true);
  expect(state.operatorLog).toHaveLength(2);
  expect(state.operatorLog.every((l) => l.gateImpact === "none")).toBe(true);

  const snap = buildCanvasSnapshot("w1", 68, state.nodeOverrides);
  const umbrella = snap.nodes.find((n) => n.id === "extract-umbrella")!;
  expect(umbrella.status).toBe("failed");
  expect(umbrella.verdictLabel).toBe("Failed");
  expect(umbrella.pinnedFields.find((f) => f.id === "C9")?.value).toBe("9.99");
  expect(umbrella.actions.at(-1)?.label).toBe("operator: keyPress ctrl+s");
});

test("CanvasApp renders EXAMPLE DATA, Needs-you strip, and status bar", () => {
  const html = renderToStaticMarkup(<CanvasApp />);
  expect(html).toContain("EXAMPLE DATA");
  expect(html).toContain("Collect Q3 prices from 12 supplier sheets");
  expect(html).toContain("Needs you");
  expect(html).toContain("Approve");
  expect(html).toContain("Reject");
  expect(html).toContain("I&#x27;ll do it");
});
