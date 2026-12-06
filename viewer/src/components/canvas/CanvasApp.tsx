import { Popover } from "@base-ui/react/popover";
import {
  Check,
  Circle,
  CircleHelp,
  Hand,
  MoreHorizontal,
  Pause,
  Play,
  RotateCcw,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getMinCanvasFontObserved } from "../../canvas/canvas-font.ts";
import { ensureGeneralSansStylesheet } from "../../canvas/canvas-palette.ts";
import {
  type CameraState,
  computeDefaultCardCamera,
  computeFitCamera,
  createCanvasMotionState,
  nodeDimensions,
  renderCanvasWorld,
  type ScreenBox,
  type StableFitState,
  stableFitCamera,
} from "../../canvas/canvas-renderer.ts";
import { nodeSortOrder, startAutoplayLoop, useCanvasStore } from "../../canvas/canvas-store.ts";
import { ActionGuards, CONSENT_GUARD_MS } from "../../canvas/consent-guard.ts";
import { DesktopStreams, desktopStreamRequested } from "../../canvas/desktop-streams.ts";
import { MockStreamPool } from "../../canvas/mock-streams.ts";
import { deriveRunVerdict, recoveryLocked } from "../../canvas/run-verdict.ts";
import type { CanvasNode, NodeOverride, NodeStatus, ZoomLevel } from "../../canvas/types.ts";
import {
  buildCanvasSnapshot,
  FINAL_CHECK_GATE_SEC,
  formatTimelineClock,
  MERGE_GATE_SEC,
  MERGE_HOLD_SEC,
  SOYLENT_GATE_SEC,
  TIMELINE_DURATION_SEC,
  UMBRELLA_FAIL_SEC,
  UMBRELLA_FORK_GATE_SEC,
} from "../../canvas/w1-timeline.ts";
import { CanvasCommandMenu } from "./CanvasCommandMenu.tsx";
import { CanvasFocusView } from "./CanvasFocusView.tsx";
import { CanvasQuickToolbar } from "./CanvasQuickToolbar.tsx";
import { GuardedButton } from "./GuardedButton.tsx";

const CANVAS_SHORTCUTS = [
  ["⌘K", "Open command menu"],
  ["J / K", "Move between nodes"],
  ["Enter", "Open selected node"],
  ["Esc", "Return to canvas"],
  ["F", "Follow active run"],
  ["0", "Fit graph in view"],
  ["P", "Pin selected node or group"],
  ["T / ⌘⇧T", "Take over or hand back"],
  ["R", "Replay demo timeline"],
  ["+ / −", "Zoom in or out"],
  ["?", "Show menu and shortcuts"],
] as const;

const pluralRules = new Intl.PluralRules("en-US");
function needsYouCountText(n: number): string {
  return `${n} ${pluralRules.select(n) === "one" ? "needs" : "need"} you`;
}
function nodesCountWord(n: number): string {
  return pluralRules.select(n) === "one" ? "node" : "nodes";
}

type DragSession =
  | { kind: "pan"; startX: number; startY: number; panX: number; panY: number; moved: boolean }
  | {
      kind: "node";
      id: string;
      startX: number;
      startY: number;
      nodeX: number;
      nodeY: number;
      moved: boolean;
    }
  | {
      kind: "group";
      id: string;
      startX: number;
      startY: number;
      groupX: number;
      groupY: number;
      moved: boolean;
    };

interface CameraPanAnim {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  zoom: number;
  startMs: number;
  durationMs: number;
}

declare global {
  interface Window {
    __MYCO_CANVAS__?: {
      getState: () => {
        zoomLevel: ZoomLevel;
        zoomPercent: number;
        activeStreamCount: number;
        visibleNodeCount: number;
        nodeCount: number;
        panX: number;
        panY: number;
        zoom: number;
        timelineT: number;
        playing: boolean;
        playbackEventSeq: number;
        playbackSessionId: number;
        selectedNodeId?: string;
        focusedNodeId?: string;
        minCanvasFontPx: number;
        nodeStatuses: Record<string, NodeStatus>;
        mergeGateVerifiedAt?: number;
        finalCheckGateVerifiedAt?: number;
        soylentGateVerifiedAt?: number;
      };
      setCamera: (panX: number, panY: number, zoom: number) => void;
      drainFrameTimes: () => number[];
      getHitBoxes: () => ScreenBox[];
      setTimelineT: (t: number, playing?: boolean) => void;
      advancePlaybackTo: (t: number) => void;
      openFocusWithOrigin: (nodeId: string) => void;
      triggerMotionState: (
        kind: "verified" | "chipStart",
        nodeId: string,
        elapsedMs: number,
      ) => void;
    };
  }
}

function parseCanvasHashParams(): URLSearchParams {
  if (typeof location === "undefined") return new URLSearchParams();
  const hash = location.hash || "";
  const qIdx = hash.indexOf("?");
  const params = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : "");
  // Also merge search params (e.g., ?v=2) when present
  if (location.search) {
    const searchParams = new URLSearchParams(location.search);
    for (const [k, v] of searchParams.entries()) {
      if (!params.has(k)) params.set(k, v);
    }
  }
  return params;
}

function updateHashParam(key: string, value: string | null) {
  if (typeof location === "undefined" || typeof history === "undefined") return;
  const hash = location.hash || "#/canvas";
  const qIdx = hash.indexOf("?");
  const base = qIdx >= 0 ? hash.slice(0, qIdx) : hash;
  const params = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : "");
  if (value === null) params.delete(key);
  else params.set(key, value);
  const qs = params.toString();
  const nextHash = qs ? `${base}?${qs}` : base;
  history.replaceState(null, "", `${location.pathname}${location.search}${nextHash}`);
}

function NeedsYouGlyph({ status }: { status: NodeStatus }) {
  if (status === "failed")
    return <X aria-hidden="true" className="text-verdict-failed-fg shrink-0" />;
  if (status === "hold") return <Pause aria-hidden="true" className="text-text-primary shrink-0" />;
  if (status === "asks")
    return <CircleHelp aria-hidden="true" className="text-text-primary shrink-0" />;
  return <Hand aria-hidden="true" className="text-text-primary shrink-0" />;
}

/** The strip uses the shared consent guard window (kept as a named export for older callers). */
export const NEEDS_YOU_GUARD_MS = CONSENT_GUARD_MS;

function needsYouAction(node: CanvasNode): { id: string; label: string; run: () => void } {
  const store = useCanvasStore.getState();
  if (node.status === "hold") {
    return {
      id: `approve:${node.id}`,
      label: "Approve",
      run: () => store.resolveHold(node.id, "approved"),
    };
  }
  if (node.status === "asks") {
    return { id: `answer:${node.id}`, label: "Answer", run: () => store.answerAsk(node.id) };
  }
  if (node.status === "takeover") {
    return {
      id: `handback:${node.id}`,
      label: "Hand back",
      run: () => store.handBackFixedIt(node.id),
    };
  }
  return {
    id: `fork:${node.id}`,
    label: "Fork from checkpoint 1",
    run: () => store.forkFromCp1(node.id),
  };
}

/**
 * One needs-you item. It is keyed by node and status, so every item gets its own button, guarded
 * by the shared consent guard (`GuardedButton`). After acting, focus moves to the strip itself,
 * which is a neutral target, so a second Enter does nothing.
 */
function NeedsYouItem({ node, onActed }: { node: CanvasNode; onActed: () => void }) {
  const action = needsYouAction(node);
  return (
    <div data-canvas-needs-item data-needs-you-node={node.id} className="min-w-0">
      <NeedsYouGlyph status={node.status} />
      <button
        type="button"
        data-canvas-text-link
        className="type-body-strong text-text-primary shrink-0"
        onClick={(e) => useCanvasStore.getState().panToNode(node.id, e.detail === 0)}
      >
        {node.name}
      </button>
      <span className="type-body text-text-secondary truncate min-w-0">
        {node.needsYouReason ??
          (node.status === "hold"
            ? "wants to overwrite q3-summary.xlsx"
            : node.status === "asks"
              ? "asks about merged cells in row 2"
              : "failed at checkpoint 2")}
      </span>
      <GuardedButton
        action={action.id}
        data-canvas-btn
        data-primary="true"
        data-compact="true"
        data-needs-you-action={node.id}
        className="type-small shrink-0"
        onActivate={() => {
          action.run();
          onActed();
        }}
      >
        {action.label}
      </GuardedButton>
    </div>
  );
}

/** The shortcut action T (and Cmd/Ctrl+Shift+T) would run on a node, if any. */
function takeOverShortcutId(node: CanvasNode): string | undefined {
  if (node.status === "takeover" || node.takeover?.active) return `handback:${node.id}`;
  return recoveryLocked(node) ? undefined : `takeover:${node.id}`;
}

export function CanvasApp() {
  const [desktopStreams, setDesktopStreams] = useState(() =>
    typeof location !== "undefined" && desktopStreamRequested(location)
      ? new DesktopStreams()
      : undefined,
  );
  useEffect(() => {
    const sync = () =>
      setDesktopStreams((current) =>
        desktopStreamRequested(location) ? (current ?? new DesktopStreams()) : undefined,
      );
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  useEffect(() => {
    if (!desktopStreams) return;
    window.addEventListener("pagehide", desktopStreams.handBack);
    return () => {
      window.removeEventListener("pagehide", desktopStreams.handBack);
      desktopStreams.close();
    };
  }, [desktopStreams]);
  const scenario = useCanvasStore((s) => s.scenario);
  const worstCase = useCanvasStore((s) => s.worstCase);
  const forkParam = useCanvasStore((s) => s.forkParam);
  const timelineT = useCanvasStore((s) => s.timelineT);
  const playing = useCanvasStore((s) => s.playing);
  const playbackSessionId = useCanvasStore((s) => s.playbackSessionId);
  const previewsEnabled = useCanvasStore((s) => s.previewsEnabled);
  const movableLayout = useCanvasStore((s) => s.movableLayout);
  const savedPositions = useCanvasStore((s) => s.savedPositions);
  const groupPositions = useCanvasStore((s) => s.groupPositions);
  const expandedGroups = useCanvasStore((s) => s.expandedGroups);
  const selectedNodeId = useCanvasStore((s) => s.selectedNodeId);
  const selectedByKeyboard = useCanvasStore((s) => s.selectedByKeyboard);
  const focusedNodeId = useCanvasStore((s) => s.focusedNodeId);
  const followRun = useCanvasStore((s) => s.followRun);
  const shortcutsOpen = useCanvasStore((s) => s.shortcutsOpen);
  const zoomPercent = useCanvasStore((s) => s.zoomPercent);
  const zoomLevel = useCanvasStore((s) => s.zoomLevel);
  const activeStreamCount = useCanvasStore((s) => s.activeStreamCount);
  const nodeOverrides = useCanvasStore((s) => s.nodeOverrides);
  const forkGateVerifiedAt = useCanvasStore((s) => s.forkGateVerifiedAt);
  const forkGateVerifiedSeq = useCanvasStore((s) => s.forkGateVerifiedSeq);
  const soylentGateVerifiedAt = useCanvasStore((s) => s.soylentGateVerifiedAt);
  const soylentGateVerifiedSeq = useCanvasStore((s) => s.soylentGateVerifiedSeq);
  const mergeGateVerifiedAt = useCanvasStore((s) => s.mergeGateVerifiedAt);
  const mergeGateVerifiedSeq = useCanvasStore((s) => s.mergeGateVerifiedSeq);
  const finalCheckGateVerifiedAt = useCanvasStore((s) => s.finalCheckGateVerifiedAt);
  const finalCheckGateVerifiedSeq = useCanvasStore((s) => s.finalCheckGateVerifiedSeq);
  const nodeGateVerifiedAt = useCanvasStore((s) => s.nodeGateVerifiedAt);
  const nodeGateVerifiedSeq = useCanvasStore((s) => s.nodeGateVerifiedSeq);
  const fitRequestCount = useCanvasStore((s) => s.fitRequestCount);
  const cameraPanRequest = useCanvasStore((s) => s.cameraPanRequest);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cameraRef = useRef<CameraState>({ panX: 12, panY: 12, zoom: 1.0 });
  const cameraPanAnimRef = useRef<CameraPanAnim | null>(null);
  const pendingZoomParamRef = useRef<number | null>(null);
  const streamPoolRef = useRef<MockStreamPool | null>(null);
  if (!streamPoolRef.current) streamPoolRef.current = new MockStreamPool();

  const motionStateRef = useRef(createCanvasMotionState());
  const prevNodesRef = useRef(
    new Map<
      string,
      {
        status: NodeStatus;
        x: number;
        y: number;
        lastActionId?: string;
        actionCount: number;
        droppedLabel?: string;
        fields: Map<string, string>;
      }
    >(),
  );
  const prevEdgesRef = useRef(new Set<string>());
  const prevColCompleteRef = useRef(new Map<string, boolean>());

  const hitBoxesRef = useRef<ScreenBox[]>([]);
  const lastRenderMetricsRef = useRef<{
    zoomLevel: ZoomLevel;
    zoomPercent: number;
    activeStreamCount: number;
    visibleNodeCount: number;
  }>({
    zoomLevel: "card",
    zoomPercent: 100,
    activeStreamCount: 0,
    visibleNodeCount: 0,
  });

  const [hoveredNodeId, setHoveredNodeId] = useState<string>();
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string>();
  const [toolbarHovered, setToolbarHovered] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [demoMenuOpen, setDemoMenuOpen] = useState(false);
  const initialW = typeof window !== "undefined" ? window.innerWidth : 1440;
  const initialH = typeof window !== "undefined" ? Math.max(400, window.innerHeight - 72) : 828;
  const [stageSize, setStageSize] = useState({ width: initialW, height: initialH });
  const stageSizeRef = useRef({ width: initialW, height: initialH });
  const [renderedBoxes, setRenderedBoxes] = useState<ScreenBox[]>([]);
  const dragRef = useRef<DragSession | null>(null);
  const syncTimerRef = useRef<number | undefined>(undefined);
  const hoverClearTimerRef = useRef<number | undefined>(undefined);
  const zoomReadoutRef = useRef<HTMLSpanElement>(null);
  const focusCloseFnRef = useRef<((instant: boolean) => void) | null>(null);
  const initializedCameraRef = useRef(false);
  // Fit-to-window is the default (issue 1111): the camera refits to the graph on every layout change
  // and resize until the operator pans or zooms. Fit turns it back on.
  const autoFitRef = useRef(true);
  const lastFitRequestRef = useRef(-1);
  const stableFitRef = useRef<StableFitState | null>(null);
  const lastFitTRef = useRef(0);
  const lastFitSizeRef = useRef({ w: 0, h: 0 });
  const needsYouStripRef = useRef<HTMLElement>(null);
  const frameTimesRef = useRef<number[]>([]);
  const frozenMotionNowRef = useRef<number | null>(null);

  // Apply URL parameters on mount and hashchange (§8)
  useEffect(() => {
    const applyParams = () => {
      prevNodesRef.current.clear();
      prevEdgesRef.current.clear();
      prevColCompleteRef.current.clear();
      motionStateRef.current = createCanvasMotionState();
      frozenMotionNowRef.current = null;
      const params = parseCanvasHashParams();
      const scenarioParam = params.get("scenario") === "scale" ? "scale" : "w1";
      const worst = params.get("worst") === "1";
      const fork = params.get("fork") === "1";
      const previews = params.get("previews") === "1";
      const sel = params.get("sel") ?? undefined;
      const focus = params.get("focus") ?? undefined;
      const pixel = params.get("pixel") === "1";
      const tParam = params.get("t");
      const zoomParam = params.get("zoom");

      const hasT = tParam !== null && tParam !== "";
      const parsedT = hasT ? Number.parseFloat(tParam) : worst ? UMBRELLA_FAIL_SEC : 0;
      const safeT = Number.isFinite(parsedT)
        ? Math.max(0, Math.min(TIMELINE_DURATION_SEC, parsedT))
        : 0;

      const overrides: Record<string, NodeOverride> = {};
      if (fork) {
        overrides["extract-umbrella"] = { forkedFromCp1: true, forkedAt: UMBRELLA_FAIL_SEC };
      }
      if (fork && safeT >= 58) {
        overrides["extract-soylent"] = { askAnswered: true, askAnsweredAt: 35 };
        overrides.merge = { holdResolution: "approved", holdResolvedAt: MERGE_HOLD_SEC };
      }

      if (zoomParam !== null && Number.isFinite(Number.parseFloat(zoomParam))) {
        pendingZoomParamRef.current = Number.parseFloat(zoomParam);
      } else {
        pendingZoomParamRef.current = null;
      }

      const prevStore = useCanvasStore.getState();
      useCanvasStore.setState({
        scenario: scenarioParam,
        worstCase: worst,
        forkParam: fork,
        timelineT: focus && !hasT && !worst ? UMBRELLA_FAIL_SEC : safeT,
        playing: !hasT && !worst && !focus && scenarioParam === "w1",
        previewsEnabled: previews,
        selectedNodeId: focus ?? sel,
        selectedByKeyboard: false,
        focusedNodeId: focus,
        focusOriginRect: null,
        focusInstant: Boolean(focus),
        pixelMode: Boolean(focus && pixel),
        nodeOverrides: overrides,
        playbackEventSeq: 0,
        playbackSessionId: prevStore.playbackSessionId + 1,
        forkGateVerifiedAt:
          fork && safeT >= UMBRELLA_FORK_GATE_SEC ? UMBRELLA_FORK_GATE_SEC : undefined,
        forkGateVerifiedSeq: undefined,
        soylentGateVerifiedAt: fork && safeT >= FINAL_CHECK_GATE_SEC ? SOYLENT_GATE_SEC : undefined,
        soylentGateVerifiedSeq: undefined,
        mergeGateVerifiedAt: fork && safeT >= FINAL_CHECK_GATE_SEC ? MERGE_GATE_SEC : undefined,
        mergeGateVerifiedSeq: undefined,
        finalCheckGateVerifiedAt:
          fork && safeT >= FINAL_CHECK_GATE_SEC ? FINAL_CHECK_GATE_SEC : undefined,
        finalCheckGateVerifiedSeq: undefined,
        nodeGateVerifiedAt: {},
        nodeGateVerifiedSeq: {},
        fitRequestCount: prevStore.fitRequestCount + 1,
      });
      initializedCameraRef.current = false;
    };

    applyParams();
    window.addEventListener("hashchange", applyParams);
    return () => window.removeEventListener("hashchange", applyParams);
  }, []);

  const stageCols: 1 | 2 = stageSize.width > 0 && stageSize.width < 1440 ? 1 : 2;

  const snapshot = useMemo(
    () =>
      buildCanvasSnapshot(
        scenario,
        timelineT,
        nodeOverrides,
        savedPositions,
        movableLayout,
        expandedGroups,
        {
          forkParam,
          worstCase,
          stageCols,
          groupPositions,
          forkGateVerifiedAt,
          forkGateVerifiedSeq,
          soylentGateVerifiedAt,
          soylentGateVerifiedSeq,
          mergeGateVerifiedAt,
          mergeGateVerifiedSeq,
          finalCheckGateVerifiedAt,
          finalCheckGateVerifiedSeq,
          nodeGateVerifiedAt,
          nodeGateVerifiedSeq,
        },
      ),
    [
      scenario,
      timelineT,
      nodeOverrides,
      savedPositions,
      movableLayout,
      expandedGroups,
      forkParam,
      worstCase,
      stageCols,
      groupPositions,
      forkGateVerifiedAt,
      forkGateVerifiedSeq,
      soylentGateVerifiedAt,
      soylentGateVerifiedSeq,
      mergeGateVerifiedAt,
      mergeGateVerifiedSeq,
      finalCheckGateVerifiedAt,
      finalCheckGateVerifiedSeq,
      nodeGateVerifiedAt,
      nodeGateVerifiedSeq,
    ],
  );

  // Track state transitions for §6 motion (verified fold, chip-to-card, FLIP, action arrival, value change, fork draw)
  useEffect(() => {
    const now = performance.now();
    const ms = motionStateRef.current;

    for (const node of snapshot.nodes) {
      const prev = prevNodesRef.current.get(node.id);
      const latestAct = node.actions.at(-1);
      const fieldMap = new Map<string, string>();
      for (const f of node.pinnedFields) fieldMap.set(f.id, f.value);

      if (prev) {
        if (
          prev.status !== "verified" &&
          node.status === "verified" &&
          !ms.verifiedAt.has(node.id)
        ) {
          ms.verifiedAt.set(node.id, now);
        }
        if (prev.status === "queued" && node.status !== "queued") {
          ms.chipStartAt.set(node.id, now);
        }
        if (Math.abs(prev.x - node.x) > 1 || Math.abs(prev.y - node.y) > 1) {
          ms.flipFrom.set(node.id, { x: prev.x, y: prev.y, atMs: now });
        }
        if (
          latestAct &&
          latestAct.id !== prev.lastActionId &&
          node.actions.length > prev.actionCount
        ) {
          const dropped =
            node.actions.length > 3 ? node.actions[node.actions.length - 4]?.label : undefined;
          ms.actionArrivals.set(node.id, {
            actionId: latestAct.id,
            atMs: now,
            droppedLabel: dropped,
          });
        }
        for (const f of node.pinnedFields) {
          const oldVal = prev.fields.get(f.id);
          if (oldVal !== undefined && oldVal !== f.value) {
            let map = ms.valueChanges.get(node.id);
            if (!map) {
              map = new Map();
              ms.valueChanges.set(node.id, map);
            }
            map.set(f.id, now);
          }
        }
      }
      prevNodesRef.current.set(node.id, {
        status: node.status,
        x: node.x,
        y: node.y,
        lastActionId: latestAct?.id,
        actionCount: node.actions.length,
        fields: fieldMap,
      });
    }

    for (const edge of snapshot.edges) {
      if (edge.kind === "fork" && !prevEdgesRef.current.has(edge.id)) {
        ms.forkAt.set(edge.id, now);
      }
      prevEdgesRef.current.add(edge.id);
    }

    for (const ce of snapshot.columnEdges) {
      const was = prevColCompleteRef.current.get(ce.id);
      if (was === false && ce.complete) {
        ms.edgeCompleteAt.set(ce.id, now);
      }
      prevColCompleteRef.current.set(ce.id, ce.complete);
    }
  }, [snapshot]);

  const renderParamsRef = useRef({
    snapshot,
    selectedNodeId,
    hoveredNodeId,
    hoveredEdgeId,
    focusedNodeId,
    previewsEnabled,
    desktopStreams,
  });
  renderParamsRef.current = {
    snapshot,
    selectedNodeId,
    hoveredNodeId,
    hoveredEdgeId,
    focusedNodeId,
    previewsEnabled,
    desktopStreams,
  };

  const drawFrameNow = useCallback((now: number) => {
    const panAnim = cameraPanAnimRef.current;
    if (panAnim) {
      const p = Math.min(1, (now - panAnim.startMs) / panAnim.durationMs);
      const e = 1 - (1 - p) ** 3;
      cameraRef.current = {
        panX: panAnim.fromX + (panAnim.toX - panAnim.fromX) * e,
        panY: panAnim.fromY + (panAnim.toY - panAnim.fromY) * e,
        zoom: panAnim.zoom,
      };
      if (p >= 1) cameraPanAnimRef.current = null;
    }

    const canvas = canvasRef.current;
    const stageEl = stageRef.current;
    if (!canvas || !stageEl) return;

    const liveRect = stageEl.getBoundingClientRect();
    const width = liveRect.width > 0 ? liveRect.width : stageSizeRef.current.width;
    const height = liveRect.height > 0 ? liveRect.height : stageSizeRef.current.height;
    if (width <= 0 || height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const rp = renderParamsRef.current;
    const desktopStreams = rp.desktopStreams;
    const t0 = performance.now();
    const out = renderCanvasWorld({
      ctx,
      width,
      height,
      dpr,
      snapshot: rp.snapshot,
      camera: cameraRef.current,
      selectedNodeId: rp.selectedNodeId,
      hoveredNodeId: rp.hoveredNodeId,
      hoveredEdgeId: rp.hoveredEdgeId,
      focusedNodeId: rp.focusedNodeId,
      previewsEnabled: rp.previewsEnabled,
      nowMs: frozenMotionNowRef.current ?? now,
      reducedMotion,
      streamPool: desktopStreams ?? streamPoolRef.current!,
      motionState: motionStateRef.current,
    });
    let streamCount = out.activeStreamIds.length;
    if (desktopStreams) {
      const activeIds = new Set(out.activeStreamIds);
      const desktops = rp.snapshot.nodes
        .filter((node) => activeIds.has(node.id))
        .map((node) => node.desktopId);
      const unique = [...new Set(desktops)];
      const mode = unique.length === 0 ? "off" : rp.focusedNodeId ? "focus" : "thumbnails";
      desktopStreams.setView(mode, unique);
      streamCount = unique.filter((id) => desktopStreams.isLive(id)).length;
    }
    const frameMs = performance.now() - t0;
    frameTimesRef.current.push(frameMs);
    if (frameTimesRef.current.length > 1200) frameTimesRef.current.shift();
    hitBoxesRef.current = out.hitBoxes;

    const prev = lastRenderMetricsRef.current;
    lastRenderMetricsRef.current = {
      zoomLevel: out.zoomLevel,
      zoomPercent: out.zoomPercent,
      activeStreamCount: streamCount,
      visibleNodeCount: out.visibleNodeIds.size,
    };
    if (zoomReadoutRef.current) {
      zoomReadoutRef.current.textContent = `${out.zoomPercent}%`;
    }
    if (
      prev.zoomLevel !== out.zoomLevel ||
      prev.zoomPercent !== out.zoomPercent ||
      prev.activeStreamCount !== streamCount
    ) {
      useCanvasStore.getState().setZoomMetrics(out.zoomPercent, out.zoomLevel, streamCount);
    }

    if (!dragRef.current && !panAnim) {
      setRenderedBoxes((current) => {
        if (current.length !== out.hitBoxes.length) return out.hitBoxes.slice();
        for (let i = 0; i < current.length; i++) {
          const a = current[i]!;
          const b = out.hitBoxes[i]!;
          if (
            a.id !== b.id ||
            Math.abs(a.x - b.x) > 0.5 ||
            Math.abs(a.y - b.y) > 0.5 ||
            Math.abs(a.w - b.w) > 0.5 ||
            Math.abs(a.h - b.h) > 0.5
          ) {
            return out.hitBoxes.slice();
          }
        }
        return current;
      });
    }
  }, []);

  // Synchronously size canvas from getBoundingClientRect in first layout effect and redraw on every ResizeObserver tick
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const syncAndDraw = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const prevW = stageSizeRef.current.width;
      const prevH = stageSizeRef.current.height;
      stageSizeRef.current = { width: rect.width, height: rect.height };
      if (prevW < 1440 !== rect.width < 1440) {
        initializedCameraRef.current = false;
      }
      const resized = Math.abs(prevW - rect.width) > 0.5 || Math.abs(prevH - rect.height) > 0.5;
      if (!initializedCameraRef.current || (resized && autoFitRef.current)) {
        initializedCameraRef.current = true;
        cameraPanAnimRef.current = null;
        cameraRef.current =
          pendingZoomParamRef.current !== null
            ? { panX: 0, panY: 0, zoom: pendingZoomParamRef.current }
            : computeFitCamera(renderParamsRef.current.snapshot, rect.width, rect.height);
      }
      drawFrameNow(performance.now());
      if (Math.abs(prevW - rect.width) > 0.5 || Math.abs(prevH - rect.height) > 0.5) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };
    syncAndDraw();
    const observer = new ResizeObserver(syncAndDraw);
    observer.observe(el);
    return () => observer.disconnect();
  }, [drawFrameNow]);

  // Re-initialize camera when fitRequestCount or snapshot layout changes
  useLayoutEffect(() => {
    const el = stageRef.current;
    const rect = el?.getBoundingClientRect();
    const w = rect && rect.width > 0 ? rect.width : stageSize.width;
    const h = rect && rect.height > 0 ? rect.height : stageSize.height;
    if (!w || !h) return;
    const fitRequested = fitRequestCount !== lastFitRequestRef.current;
    lastFitRequestRef.current = fitRequestCount;
    if (fitRequested && pendingZoomParamRef.current === null) autoFitRef.current = true;
    const autoRefit = autoFitRef.current && !useCanvasStore.getState().focusedNodeId;
    if (!initializedCameraRef.current || fitRequested || autoRefit) {
      initializedCameraRef.current = true;
      if (pendingZoomParamRef.current !== null) {
        cameraPanAnimRef.current = null;
        cameraRef.current = { panX: 0, panY: 0, zoom: pendingZoomParamRef.current };
        autoFitRef.current = false;
      } else if (!cameraPanAnimRef.current) {
        // Automatic refits keep a stable level while the run plays; Fit, a resize, a scrub
        // backwards, a replay, a pause (the 0:30 and 0:50 holds) and the end start fresh.
        const paused = !useCanvasStore.getState().playing;
        const wentBack = snapshot.timelineT < lastFitTRef.current;
        const sizeChanged = w !== lastFitSizeRef.current.w || h !== lastFitSizeRef.current.h;
        if (fitRequested || paused || wentBack || sizeChanged) stableFitRef.current = null;
        const next = stableFitCamera(snapshot, w, h, stableFitRef.current);
        stableFitRef.current = next.state;
        cameraRef.current = next.camera;
        lastFitTRef.current = snapshot.timelineT;
        lastFitSizeRef.current = { w, h };
      }
      drawFrameNow(performance.now());
    }
  }, [fitRequestCount, snapshot, stageSize.width, stageSize.height, drawFrameNow]);

  // Link General Sans (online only) and redraw the canvas whenever a font finishes loading.
  useEffect(() => {
    if (typeof document === "undefined" || !("fonts" in document)) return;
    ensureGeneralSansStylesheet();
    let active = true;
    const redraw = () => {
      if (active) drawFrameNow(performance.now());
    };
    void document.fonts.ready.then(redraw);
    document.fonts.addEventListener("loadingdone", redraw);
    return () => {
      active = false;
      document.fonts.removeEventListener("loadingdone", redraw);
    };
  }, [drawFrameNow]);

  // Camera pan request (220ms cubic-bezier(0.2, 0, 0, 1) on pointer, 0ms on keyboard/reduced motion)
  useEffect(() => {
    if (!cameraPanRequest) return;
    const target = snapshot.nodes.find((n) => n.id === cameraPanRequest.nodeId);
    if (!target) return;
    const { w, h } = nodeDimensions(target);
    const cur = cameraRef.current;
    const zoom = Math.max(cur.zoom, 1.0);
    const toX = Math.round(stageSize.width / 2 - (target.x + w / 2) * zoom);
    const toY = Math.round(stageSize.height / 2 - (target.y + h / 2) * zoom);
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    autoFitRef.current = false;
    if (cameraPanRequest.instant || reduced) {
      cameraPanAnimRef.current = null;
      cameraRef.current = { panX: toX, panY: toY, zoom };
    } else {
      cameraPanAnimRef.current = {
        fromX: cur.panX,
        fromY: cur.panY,
        toX,
        toY,
        zoom,
        startMs: performance.now(),
        durationMs: 220,
      };
    }
  }, [cameraPanRequest, snapshot.nodes, stageSize.width, stageSize.height]);

  // 1x autoplay timeline loop (0:00 -> 1:00 over 60s), pausing at 0:30 failure & 0:50 merge hold
  useEffect(() => {
    if (!playing || scenario !== "w1") return;
    const live = useCanvasStore.getState();
    if (!live.playing || live.scenario !== "w1" || live.playbackSessionId !== playbackSessionId) {
      return;
    }
    return startAutoplayLoop(playbackSessionId);
  }, [playing, scenario, playbackSessionId]);

  // Follow run tracks the active attention/running node
  useEffect(() => {
    if (!followRun || focusedNodeId) return;
    const target =
      snapshot.nodes.find(
        (n) =>
          n.status === "hold" ||
          n.status === "failed" ||
          n.status === "asks" ||
          n.status === "takeover",
      ) ?? snapshot.nodes.find((n) => n.status === "running");
    if (!target) return;
    const { w, h } = nodeDimensions(target);
    const zoom = Math.max(1.0, cameraRef.current.zoom);
    autoFitRef.current = false;
    cameraRef.current = {
      zoom,
      panX: Math.round(stageSize.width / 2 - (target.x + w / 2) * zoom),
      panY: Math.round(stageSize.height / 2 - (target.y + h / 2) * zoom),
    };
  }, [followRun, focusedNodeId, snapshot, stageSize.width, stageSize.height]);

  const scheduleMetricsSync = useCallback(() => {
    if (syncTimerRef.current !== undefined) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = undefined;
      const m = lastRenderMetricsRef.current;
      useCanvasStore.getState().setZoomMetrics(m.zoomPercent, m.zoomLevel, m.activeStreamCount);
      setRenderedBoxes(hitBoxesRef.current.slice());
    }, 60);
  }, []);

  // Main Canvas 2D render loop (zero React re-renders during pan/zoom)
  useEffect(() => {
    let raf = 0;
    const frame = (now: number) => {
      drawFrameNow(now);
      raf = requestAnimationFrame(frame);
    };
    drawFrameNow(performance.now());
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [drawFrameNow]);

  // Deterministic inspection, perf, and motion-strip hook on window
  useEffect(() => {
    window.__MYCO_CANVAS__ = {
      getState: () => {
        const s = useCanvasStore.getState();
        return {
          ...lastRenderMetricsRef.current,
          nodeCount: snapshot.nodes.length,
          panX: cameraRef.current.panX,
          panY: cameraRef.current.panY,
          zoom: cameraRef.current.zoom,
          timelineT: s.timelineT,
          playing: s.playing,
          playbackEventSeq: s.playbackEventSeq,
          playbackSessionId: s.playbackSessionId,
          selectedNodeId: s.selectedNodeId,
          focusedNodeId: s.focusedNodeId,
          minCanvasFontPx: getMinCanvasFontObserved(),
          nodeStatuses: Object.fromEntries(
            renderParamsRef.current.snapshot.nodes.map((n) => [n.id, n.status]),
          ),
          mergeGateVerifiedAt: s.mergeGateVerifiedAt,
          finalCheckGateVerifiedAt: s.finalCheckGateVerifiedAt,
          soylentGateVerifiedAt: s.soylentGateVerifiedAt,
        };
      },
      setCamera: (panX: number, panY: number, zoom: number) => {
        cameraPanAnimRef.current = null;
        autoFitRef.current = false;
        cameraRef.current = { panX, panY, zoom };
      },
      drainFrameTimes: () => {
        const copy = frameTimesRef.current.slice();
        frameTimesRef.current.length = 0;
        return copy;
      },
      getHitBoxes: () => hitBoxesRef.current.slice(),
      setTimelineT: (t: number, isPlaying = false) => {
        useCanvasStore.getState().setPlaying(isPlaying);
        useCanvasStore.getState().setTimelineT(t);
      },
      advancePlaybackTo: (t: number) => {
        const store = useCanvasStore.getState();
        const uOv = store.nodeOverrides["extract-umbrella"];
        const umbrellaResolved = Boolean(
          store.forkParam ||
            uOv?.forkedFromCp1 ||
            uOv?.retriedFromCp1 ||
            uOv?.takeoverActive ||
            uOv?.takeoverResolvedAs,
        );
        store.advancePlayback(t, umbrellaResolved);
      },
      openFocusWithOrigin: (nodeId: string) => {
        const box = hitBoxesRef.current.find((b) => b.kind === "node" && b.id === nodeId);
        useCanvasStore.getState().openFocus(nodeId, {
          instant: false,
          originRect: box ? { left: box.x, top: box.y, width: box.w, height: box.h } : null,
        });
      },
      triggerMotionState: (kind, nodeId, elapsedMs) => {
        const base = 10_000;
        frozenMotionNowRef.current = base + elapsedMs;
        if (kind === "verified") {
          motionStateRef.current.verifiedAt.set(nodeId, base);
        } else {
          motionStateRef.current.chipStartAt.set(nodeId, base);
        }
      },
    };
    return () => {
      delete window.__MYCO_CANVAS__;
    };
  }, [snapshot.nodes.length]);

  const zoomAt = useCallback(
    (factor: number, clientX?: number, clientY?: number, triggerFocus = true) => {
      cameraPanAnimRef.current = null;
      const rect = stageRef.current?.getBoundingClientRect();
      const cx = clientX !== undefined && rect ? clientX - rect.left : stageSize.width / 2;
      const cy = clientY !== undefined && rect ? clientY - rect.top : stageSize.height / 2;
      // Hit-test pointer target BEFORE updating camera so wheel-zoom-to-Focus targets the node under the pointer
      let pointerHitNode: ScreenBox | undefined;
      if (clientX !== undefined && clientY !== undefined && rect) {
        const px = clientX - rect.left;
        const py = clientY - rect.top;
        for (let i = hitBoxesRef.current.length - 1; i >= 0; i--) {
          const box = hitBoxesRef.current[i]!;
          if (
            box.kind === "node" &&
            px >= box.x &&
            px <= box.x + box.w &&
            py >= box.y &&
            py <= box.y + box.h
          ) {
            pointerHitNode = box;
            break;
          }
        }
      }
      const cur = cameraRef.current;
      const nextZoom = Math.max(0.2, Math.min(2.0, cur.zoom * factor));
      autoFitRef.current = false;
      const worldX = (cx - cur.panX) / cur.zoom;
      const worldY = (cy - cur.panY) / cur.zoom;
      cameraRef.current = {
        zoom: nextZoom,
        panX: cx - worldX * nextZoom,
        panY: cy - worldY * nextZoom,
      };
      useCanvasStore.getState().setFollowRun(false);
      if (triggerFocus && nextZoom >= 1.5 && !useCanvasStore.getState().focusedNodeId) {
        const targetId =
          pointerHitNode?.id ?? useCanvasStore.getState().selectedNodeId ?? snapshot.nodes[0]?.id;
        if (targetId) {
          useCanvasStore.getState().openFocus(targetId, {
            instant: !pointerHitNode,
            originRect: pointerHitNode
              ? {
                  left: pointerHitNode.x,
                  top: pointerHitNode.y,
                  width: pointerHitNode.w,
                  height: pointerHitNode.h,
                }
              : null,
          });
        }
      }
      scheduleMetricsSync();
    },
    [stageSize.width, stageSize.height, snapshot.nodes, scheduleMetricsSync],
  );

  const applyNamedZoomLevel = useCallback(
    (level: "group" | "card" | "fit") => {
      const store = useCanvasStore.getState();
      pendingZoomParamRef.current = null;
      cameraPanAnimRef.current = null;
      if (store.focusedNodeId) store.closeFocus(true);
      autoFitRef.current = level === "fit";
      if (level === "group") {
        cameraRef.current = computeFitCamera(snapshot, stageSize.width, stageSize.height, true);
      } else if (level === "card") {
        cameraRef.current = computeDefaultCardCamera(snapshot, stageSize.width, stageSize.height);
      } else {
        cameraRef.current = computeFitCamera(snapshot, stageSize.width, stageSize.height, false);
      }
      scheduleMetricsSync();
    },
    [snapshot, stageSize.width, stageSize.height, scheduleMetricsSync],
  );

  // Wheel pan & pinch/wheel zoom
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (useCanvasStore.getState().focusedNodeId) return;
      event.preventDefault();
      if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) < 1) {
        const factor = event.deltaY < 0 ? 1.12 : 0.89;
        zoomAt(factor, event.clientX, event.clientY, true);
      } else {
        cameraPanAnimRef.current = null;
        autoFitRef.current = false;
        const cur = cameraRef.current;
        cameraRef.current = {
          ...cur,
          panX: cur.panX - event.deltaX,
          panY: cur.panY - event.deltaY,
        };
        useCanvasStore.getState().setFollowRun(false);
        scheduleMetricsSync();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt, scheduleMetricsSync]);

  // Keyboard Take over and Hand back go through the shared consent guard: a shortcut acts only
  // once its action has been available for the guard window.
  const shortcutGuardsRef = useRef<ActionGuards | null>(null);
  if (!shortcutGuardsRef.current) shortcutGuardsRef.current = new ActionGuards();
  const shortcutGuards = shortcutGuardsRef.current;
  useLayoutEffect(() => {
    const ids: string[] = [];
    for (const node of snapshot.nodes) {
      const id = takeOverShortcutId(node);
      if (id) ids.push(id);
    }
    shortcutGuards.sync(ids, performance.now());
  }, [snapshot, shortcutGuards]);

  // Global keyboard handler (0 ms transitions, never animate keyboard actions)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const store = useCanvasStore.getState();
      const key = event.key.toLowerCase();
      const mod = event.metaKey || event.ctrlKey;
      const editable =
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          event.target.matches("input:not([type=range]), textarea, select"));

      if (mod && key === "k") {
        event.preventDefault();
        store.setCommandMenuOpen(!store.commandMenuOpen);
        return;
      }

      if (!desktopStreams && mod && event.shiftKey && key === "t") {
        event.preventDefault();
        const targetId = store.focusedNodeId ?? store.selectedNodeId;
        if (targetId) {
          const n = snapshot.nodes.find((item) => item.id === targetId);
          const id = n ? takeOverShortcutId(n) : undefined;
          if (
            n &&
            id &&
            shortcutGuardsRef.current?.keyActivate(id, performance.now(), event.repeat)
          ) {
            if (id.startsWith("handback:")) store.handBackFixedIt(targetId);
            else store.takeOverNode(targetId);
          }
        }
        return;
      }

      if (store.commandMenuOpen) return;

      if (event.key === "Escape") {
        event.preventDefault();
        if (store.shortcutsOpen) {
          store.setShortcutsOpen(false);
        } else if (store.pixelMode) {
          store.setPixelMode(false);
        } else if (store.focusedNodeId) {
          // Keyboard Esc is 0ms instant (§6)
          if (focusCloseFnRef.current) focusCloseFnRef.current(true);
          else store.closeFocus(true);
          if (cameraRef.current.zoom >= 1.5) {
            cameraRef.current = { ...cameraRef.current, zoom: 1.0 };
          }
          requestAnimationFrame(() => stageRef.current?.focus({ preventScroll: true }));
        } else {
          store.selectNode(undefined, false);
        }
        return;
      }

      if (editable) return;

      if (key === "?") {
        event.preventDefault();
        store.setShortcutsOpen(!store.shortcutsOpen);
        return;
      }

      if (key === "j" || key === "k") {
        event.preventDefault();
        const ordered = nodeSortOrder(snapshot.nodes);
        if (!ordered.length) return;
        const curId = store.focusedNodeId ?? store.selectedNodeId;
        const curIdx = ordered.findIndex((n) => n.id === curId);
        const nextIdx =
          curIdx < 0
            ? 0
            : key === "j"
              ? Math.min(ordered.length - 1, curIdx + 1)
              : Math.max(0, curIdx - 1);
        const nextNode = ordered[nextIdx]!;
        if (store.focusedNodeId) {
          store.openFocus(nextNode.id, { instant: true });
        } else {
          store.selectNode(nextNode.id, true);
        }
        return;
      }

      if (event.key === "Enter" && !store.focusedNodeId) {
        const targetEl = event.target;
        if (targetEl instanceof HTMLElement && targetEl.matches("button, a, input")) return;
        // Focus parks on the needs-you strip after an action: Enter there does nothing.
        if (targetEl instanceof HTMLElement && targetEl.closest("[data-canvas-needs-you]")) return;
        event.preventDefault();
        const targetId = store.selectedNodeId ?? snapshot.nodes[0]?.id;
        if (targetId) store.openFocus(targetId, { instant: true });
        return;
      }

      if (key === "f") {
        event.preventDefault();
        store.setFollowRun(!store.followRun);
        return;
      }

      if (key === "0") {
        event.preventDefault();
        applyNamedZoomLevel("fit");
        return;
      }

      if (key === "p") {
        event.preventDefault();
        const targetId = store.focusedNodeId ?? store.selectedNodeId;
        const node = snapshot.nodes.find((n) => n.id === targetId);
        if (node) {
          store.togglePinNode(node.id, node.x, node.y);
        } else {
          store.togglePinGroup(
            snapshot.stageFrame.id,
            snapshot.stageFrame.x,
            snapshot.stageFrame.y,
          );
        }
        return;
      }

      if (!desktopStreams && key === "t") {
        event.preventDefault();
        const targetId = store.focusedNodeId ?? store.selectedNodeId;
        if (targetId) {
          const n = snapshot.nodes.find((item) => item.id === targetId);
          const id = n ? takeOverShortcutId(n) : undefined;
          if (
            n &&
            id &&
            shortcutGuardsRef.current?.keyActivate(id, performance.now(), event.repeat)
          ) {
            if (id.startsWith("handback:")) store.handBackFixedIt(targetId);
            else store.takeOverNode(targetId);
          }
        }
        return;
      }

      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        if (!store.focusedNodeId) zoomAt(1.25, undefined, undefined, true);
        return;
      }

      if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        if (store.focusedNodeId) {
          store.closeFocus(true);
          cameraRef.current = { ...cameraRef.current, zoom: 1.0 };
        } else {
          zoomAt(0.8, undefined, undefined, false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [snapshot, applyNamedZoomLevel, zoomAt, desktopStreams]);

  const focusedNode = focusedNodeId
    ? snapshot.nodes.find((n) => n.id === focusedNodeId)
    : undefined;

  const needsYouNodes = snapshot.needsYouNodeIds
    .map((id) => snapshot.nodes.find((n) => n.id === id))
    .filter((n): n is CanvasNode => Boolean(n));
  const needsYouCount = needsYouNodes.length;
  const needsYouTopNode =
    needsYouNodes[0]?.status === "takeover" && desktopStreams ? undefined : needsYouNodes[0];
  // Each strip item is its own keyed element (node and status).
  const needsYouTopKey = needsYouNodes[0]
    ? `${needsYouNodes[0].id}:${needsYouNodes[0].status}`
    : "";

  const pinnedNodeCount = Object.values(savedPositions).filter((p) => p.pinned).length;
  const pinnedGroupCount = Object.values(groupPositions).filter((p) => p.pinned).length;
  const pinnedCount = pinnedNodeCount + pinnedGroupCount;

  // The run verdict derives from EVERY node (spec §4.4, §4.5), never from the final check alone:
  // one open question anywhere keeps the run out of Verified.
  const runVerdict = deriveRunVerdict(snapshot);
  const runVerified = runVerdict.verified;
  const runNeedsYou = !runVerified && (runVerdict.openAsks.length > 0 || needsYouCount > 0);

  // Live count in status bar: Scale mode shows 12 live when previews ON and 0 live when OFF;
  // W1 shows active stream count when previews ON, or currently active running/takeover nodes otherwise.
  const runningNodeCount = snapshot.nodes.filter(
    (n) => n.status === "running" || n.status === "vision-fallback" || n.status === "takeover",
  ).length;
  const statusLiveCount =
    desktopStreams || scenario === "scale"
      ? activeStreamCount
      : previewsEnabled
        ? activeStreamCount
        : runningNodeCount;

  // Quick-action toolbar target: hovered node OR keyboard-selected node at Card zoom
  const toolbarTargetId =
    !focusedNode && !isDragging && zoomLevel === "card"
      ? (hoveredNodeId ?? (selectedByKeyboard ? selectedNodeId : undefined))
      : undefined;
  const toolbarNode = toolbarTargetId
    ? snapshot.nodes.find((n) => n.id === toolbarTargetId)
    : undefined;
  const toolbarBox = toolbarTargetId
    ? renderedBoxes.find((b) => b.kind === "node" && b.id === toolbarTargetId)
    : undefined;

  // Interactive card action button rows (Card zoom only, placed strictly inside each compact card at y+96)
  const interactiveCardBoxes = useMemo(() => {
    if (focusedNode || isDragging || zoomLevel !== "card") return [];
    const byId = new Map<string, CanvasNode>();
    for (const n of snapshot.nodes) byId.set(n.id, n);
    const items: Array<{ node: CanvasNode; box: ScreenBox }> = [];
    for (const box of renderedBoxes) {
      if (box.kind !== "node") continue;
      const node = byId.get(box.id);
      if (!node) continue;
      if (
        (node.status === "failed" && !node.supersededBy && !node.replacementRunning) ||
        (node.status === "hold" &&
          (!node.hold?.resolution || node.hold.resolution === "rejected")) ||
        node.status === "asks" ||
        node.status === "takeover"
      ) {
        items.push({ node, box });
      }
    }
    return items;
  }, [focusedNode, isDragging, zoomLevel, snapshot.nodes, renderedBoxes]);

  function hitTest(clientX: number, clientY: number): ScreenBox | undefined {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return undefined;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    for (let i = hitBoxesRef.current.length - 1; i >= 0; i--) {
      const box = hitBoxesRef.current[i]!;
      if (x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h) return box;
    }
    return undefined;
  }

  return (
    <div data-canvas-app>
      {/* App bar: 40 tall, bg.surface1, no bottom border — title + status left, one quiet menu right */}
      <header data-canvas-header>
        <div className="min-w-0 flex items-center gap-3">
          <a href="#/" className="type-body-strong text-text-tertiary shrink-0">
            myco
          </a>
          <h1
            className="type-run-title text-text-primary truncate min-w-0"
            title={snapshot.runTitle}
          >
            {snapshot.runTitle}
          </h1>
          <span
            data-run-state={runVerified ? "verified" : runNeedsYou ? "needs-you" : "running"}
            className="type-small text-text-secondary inline-flex items-center gap-1 shrink-0"
          >
            {runVerified ? (
              <Check aria-hidden="true" data-verdict-accent="verified" />
            ) : (
              <Circle
                aria-hidden="true"
                className="fill-current"
                data-verdict-accent={runNeedsYou ? "needs-you" : "neutral"}
              />
            )}
            {runVerified ? "Verified" : runNeedsYou ? "Needs you" : "Running"}
          </span>
          {runVerified && snapshot.assisted && (
            <span data-assisted-badge className="type-small text-text-tertiary shrink-0">
              Assisted
            </span>
          )}
        </div>

        <div className="grow" />

        <Popover.Root
          open={shortcutsOpen}
          onOpenChange={(open) => useCanvasStore.getState().setShortcutsOpen(open)}
        >
          <Popover.Trigger
            data-canvas-btn
            data-ghost="true"
            data-icon-only="true"
            aria-label="Run menu"
            className="type-small shrink-0"
          >
            <MoreHorizontal aria-hidden="true" />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner align="end" sideOffset={6}>
              <Popover.Popup data-canvas-sheet className="p-3">
                <div className="flex flex-col gap-1 mb-3">
                  <button
                    type="button"
                    data-canvas-menu-item
                    aria-pressed={followRun}
                    className="type-small"
                    onClick={() => useCanvasStore.getState().setFollowRun(!followRun)}
                  >
                    <span>Follow active run</span>
                    <span className="text-text-tertiary">{followRun ? "On" : "F"}</span>
                  </button>
                  <button
                    type="button"
                    data-canvas-menu-item
                    className="type-small"
                    onClick={() => {
                      useCanvasStore.getState().setShortcutsOpen(false);
                      useCanvasStore.getState().setCommandMenuOpen(true);
                    }}
                  >
                    <span>Command menu</span>
                    <span className="text-text-tertiary">⌘K</span>
                  </button>
                  <button
                    type="button"
                    data-canvas-menu-item
                    className="type-small"
                    onClick={() => {
                      useCanvasStore.getState().setShortcutsOpen(false);
                      applyNamedZoomLevel("fit");
                    }}
                  >
                    <span>Fit graph in view</span>
                    <span className="text-text-tertiary">0</span>
                  </button>
                  <button
                    type="button"
                    data-canvas-menu-item
                    className="type-small"
                    onClick={() => {
                      useCanvasStore.getState().setShortcutsOpen(false);
                      useCanvasStore.getState().replayDemo();
                    }}
                  >
                    <span>Replay timeline</span>
                    <span className="text-text-tertiary">R</span>
                  </button>
                </div>
                <Popover.Title className="type-small text-text-tertiary mb-2">
                  Shortcuts
                </Popover.Title>
                <dl data-shortcuts>
                  {CANVAS_SHORTCUTS.filter(
                    ([, desc]) => !desktopStreams || !desc.includes("Take over"),
                  ).map(([k, desc]) => (
                    <div key={k}>
                      <dt className="type-small text-text-secondary">{k}</dt>
                      <dd className="type-small text-text-tertiary">{desc}</dd>
                    </div>
                  ))}
                </dl>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </header>

      {/* Needs-you strip: one quiet line, one primary action; secondary actions live on the card */}
      {needsYouTopNode && (
        <section data-canvas-needs-you aria-label="Needs you" ref={needsYouStripRef} tabIndex={-1}>
          <span data-needs-you-count className="type-small text-text-secondary shrink-0">
            {needsYouCountText(needsYouCount)}
          </span>
          <NeedsYouItem
            key={needsYouTopKey}
            node={needsYouTopNode}
            onActed={() => {
              needsYouStripRef.current?.focus({ preventScroll: true });
            }}
          />
          {needsYouCount > 1 && (
            <button
              type="button"
              data-canvas-text-link
              className="type-small text-text-tertiary shrink-0"
              onClick={(e) => {
                const second = needsYouNodes[1];
                if (second) useCanvasStore.getState().panToNode(second.id, e.detail === 0);
              }}
            >
              +{needsYouCount - 1} more
            </button>
          )}
        </section>
      )}

      {/* Main canvas stage */}
      <main
        ref={stageRef}
        data-canvas-stage
        // biome-ignore lint/a11y/noNoninteractiveTabindex: interactive canvas stage receives keyboard focus for J/K/Enter navigation
        tabIndex={0}
        aria-label="Run canvas"
        onPointerLeave={() => {
          if (hoverClearTimerRef.current !== undefined) {
            window.clearTimeout(hoverClearTimerRef.current);
            hoverClearTimerRef.current = undefined;
          }
          setToolbarHovered(false);
          setHoveredNodeId(undefined);
          setHoveredEdgeId(undefined);
        }}
      >
        <canvas
          ref={canvasRef}
          data-canvas-world
          data-dragging={isDragging ? "true" : undefined}
          onPointerDown={(event) => {
            if (focusedNode) return;
            stageRef.current?.focus({ preventScroll: true });
            const hit = hitTest(event.clientX, event.clientY);
            if (hit && hit.kind === "group") {
              event.currentTarget.setPointerCapture(event.pointerId);
              setIsDragging(true);
              dragRef.current = {
                kind: "group",
                id: hit.id,
                startX: event.clientX,
                startY: event.clientY,
                groupX: hit.worldX,
                groupY: hit.worldY,
                moved: false,
              };
              return;
            }
            if (hit && hit.kind === "node") {
              useCanvasStore.getState().selectNode(hit.id, false);
              if (movableLayout) {
                const node = snapshot.nodes.find((n) => n.id === hit.id);
                if (node) {
                  event.currentTarget.setPointerCapture(event.pointerId);
                  setIsDragging(true);
                  dragRef.current = {
                    kind: "node",
                    id: node.id,
                    startX: event.clientX,
                    startY: event.clientY,
                    nodeX: node.x,
                    nodeY: node.y,
                    moved: false,
                  };
                  return;
                }
              }
            }
            event.currentTarget.setPointerCapture(event.pointerId);
            setIsDragging(true);
            dragRef.current = {
              kind: "pan",
              startX: event.clientX,
              startY: event.clientY,
              panX: cameraRef.current.panX,
              panY: cameraRef.current.panY,
              moved: false,
            };
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (drag) {
              const dist = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
              if (dist > 4) drag.moved = true;
              if (drag.kind === "pan") {
                cameraPanAnimRef.current = null;
                if (drag.moved) autoFitRef.current = false;
                useCanvasStore.getState().setFollowRun(false);
                cameraRef.current = {
                  ...cameraRef.current,
                  panX: drag.panX + (event.clientX - drag.startX),
                  panY: drag.panY + (event.clientY - drag.startY),
                };
              } else if (drag.kind === "node" && drag.moved) {
                const z = cameraRef.current.zoom;
                useCanvasStore
                  .getState()
                  .setNodePosition(
                    drag.id,
                    drag.nodeX + (event.clientX - drag.startX) / z,
                    drag.nodeY + (event.clientY - drag.startY) / z,
                    true,
                  );
              } else if (drag.kind === "group" && drag.moved) {
                const z = Math.max(0.4, cameraRef.current.zoom);
                useCanvasStore
                  .getState()
                  .setGroupPosition(
                    drag.id,
                    drag.groupX + (event.clientX - drag.startX) / z,
                    drag.groupY + (event.clientY - drag.startY) / z,
                    true,
                  );
              }
              return;
            }
            const hit = hitTest(event.clientX, event.clientY);
            if (hoverClearTimerRef.current !== undefined) {
              window.clearTimeout(hoverClearTimerRef.current);
              hoverClearTimerRef.current = undefined;
            }
            if (hit?.kind === "node") {
              setHoveredNodeId(hit.id);
              setHoveredEdgeId(undefined);
            } else if (hit?.kind === "edge") {
              setHoveredEdgeId(hit.id);
              if (!toolbarHovered) setHoveredNodeId(undefined);
            } else {
              setHoveredEdgeId(undefined);
              if (!toolbarHovered) {
                hoverClearTimerRef.current = window.setTimeout(() => {
                  setHoveredNodeId(undefined);
                }, 80);
              }
            }
          }}
          onPointerUp={(event) => {
            const drag = dragRef.current;
            if (drag) {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
              if (drag.kind === "group" && !drag.moved) {
                useCanvasStore.getState().toggleGroupExpanded(drag.id);
              }
              dragRef.current = null;
              setIsDragging(false);
              scheduleMetricsSync();
            }
          }}
          onDoubleClick={(event) => {
            const hit = hitTest(event.clientX, event.clientY);
            if (hit && hit.kind === "node") {
              useCanvasStore.getState().openFocus(hit.id, {
                instant: false,
                originRect: { left: hit.x, top: hit.y, width: hit.w, height: hit.h },
              });
            }
          }}
        />

        {/* In-card interactive button rows (y + 96 inside failed, hold, asks, takeover cards) */}
        {interactiveCardBoxes.map(({ node, box }) => (
          <div
            key={`card-actions-${node.id}`}
            data-canvas-card-actions
            style={{
              left: Math.round(box.x + 12 * cameraRef.current.zoom),
              top: Math.round(box.y + 96 * cameraRef.current.zoom),
              maxWidth: Math.round(box.w - 24 * cameraRef.current.zoom),
            }}
            onPointerEnter={() => setHoveredNodeId(node.id)}
          >
            {node.status === "failed" && !node.supersededBy && !node.replacementRunning && (
              <>
                <GuardedButton
                  action={`retry:${node.id}`}
                  data-canvas-btn
                  data-compact="true"
                  className="type-small"
                  aria-label="Retry from checkpoint 1"
                  title="Retry from checkpoint 1"
                  onActivate={() => useCanvasStore.getState().retryFromCp1(node.id)}
                >
                  Retry
                </GuardedButton>
                <GuardedButton
                  action={`fork:${node.id}`}
                  data-canvas-btn
                  data-compact="true"
                  className="type-small"
                  aria-label="Fork from checkpoint 1"
                  title="Fork from checkpoint 1"
                  onActivate={() => useCanvasStore.getState().forkFromCp1(node.id)}
                >
                  Fork
                </GuardedButton>
                {!desktopStreams && (
                  <GuardedButton
                    action={`takeover:${node.id}`}
                    data-canvas-btn
                    data-compact="true"
                    className="type-small"
                    onActivate={() => useCanvasStore.getState().takeOverNode(node.id)}
                  >
                    Take over
                  </GuardedButton>
                )}
              </>
            )}
            {node.status === "hold" && node.hold?.resolution === "rejected" && (
              <>
                <GuardedButton
                  action={`undo:${node.id}`}
                  data-canvas-btn
                  data-compact="true"
                  className="type-small"
                  onActivate={() => useCanvasStore.getState().undoHoldResolution(node.id)}
                >
                  Undo
                </GuardedButton>
                <GuardedButton
                  action={`approve-instead:${node.id}`}
                  data-canvas-btn
                  data-primary="true"
                  data-compact="true"
                  className="type-small"
                  onActivate={() => useCanvasStore.getState().resolveHold(node.id, "approved")}
                >
                  Approve instead
                </GuardedButton>
              </>
            )}
            {node.status === "hold" && !node.hold?.resolution && (
              <>
                <GuardedButton
                  action={`approve:${node.id}`}
                  data-canvas-btn
                  data-primary="true"
                  data-compact="true"
                  className="type-small"
                  onActivate={() => useCanvasStore.getState().resolveHold(node.id, "approved")}
                >
                  Approve
                </GuardedButton>
                <GuardedButton
                  action={`reject:${node.id}`}
                  data-canvas-btn
                  data-compact="true"
                  className="type-small"
                  onActivate={() => useCanvasStore.getState().resolveHold(node.id, "rejected")}
                >
                  Reject
                </GuardedButton>
                <GuardedButton
                  action={`fixit:${node.id}`}
                  data-canvas-btn
                  data-compact="true"
                  className="type-small"
                  onActivate={() => useCanvasStore.getState().resolveHold(node.id, "fixed-it")}
                >
                  I'll do it
                </GuardedButton>
              </>
            )}
            {node.status === "asks" && (
              <>
                <GuardedButton
                  action={`answer:${node.id}`}
                  data-canvas-btn
                  data-primary="true"
                  data-compact="true"
                  className="type-small"
                  onActivate={() => useCanvasStore.getState().answerAsk(node.id)}
                >
                  Answer
                </GuardedButton>
                {!desktopStreams && (
                  <GuardedButton
                    action={`takeover:${node.id}`}
                    data-canvas-btn
                    data-compact="true"
                    className="type-small"
                    onActivate={() => useCanvasStore.getState().takeOverNode(node.id)}
                  >
                    Take over
                  </GuardedButton>
                )}
              </>
            )}
            {!desktopStreams && node.status === "takeover" && (
              <GuardedButton
                action={`handback:${node.id}`}
                data-canvas-btn
                data-primary="true"
                data-compact="true"
                className="type-small"
                title="You fixed this step. The run will show as Assisted."
                onActivate={() => useCanvasStore.getState().handBackFixedIt(node.id)}
              >
                Hand back
              </GuardedButton>
            )}
          </div>
        ))}

        {/* Quick actions toolbar on node hover or keyboard focus (never covers another node) */}
        {toolbarNode && toolbarBox && (
          <CanvasQuickToolbar
            node={toolbarNode}
            liveDesktop={Boolean(desktopStreams)}
            box={toolbarBox}
            allBoxes={renderedBoxes}
            stageWidth={stageSize.width}
            stageHeight={stageSize.height}
            visible={true}
            fromKeyboard={Boolean(selectedByKeyboard && selectedNodeId === toolbarNode.id)}
            onPointerEnter={() => {
              if (hoverClearTimerRef.current !== undefined) {
                window.clearTimeout(hoverClearTimerRef.current);
              }
              setToolbarHovered(true);
            }}
            onPointerLeave={() => {
              setToolbarHovered(false);
              setHoveredNodeId(undefined);
            }}
          />
        )}

        {/* In-place Focus view (no scrim) */}
        {focusedNode && (
          <CanvasFocusView
            key={desktopStreams ? focusedNode.id : undefined}
            node={focusedNode}
            desktopStreams={desktopStreams}
            stageRef={stageRef}
            onRegisterClose={(fn) => {
              focusCloseFnRef.current = fn;
            }}
          />
        )}
      </main>

      {/* Status bar: quiet playback + zoom + single Demo popover (zero collisions at 1024/1280/1440) */}
      <footer data-canvas-status data-live-count={statusLiveCount}>
        <div className="flex items-center gap-2 min-w-0 grow">
          <button
            type="button"
            data-canvas-btn
            data-ghost="true"
            data-compact="true"
            data-icon-only="true"
            aria-label={playing ? "Pause demo" : "Play demo"}
            onClick={() => {
              const s = useCanvasStore.getState();
              s.setPlaying(!s.playing);
            }}
          >
            {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
          </button>
          <input
            type="range"
            min={0}
            max={TIMELINE_DURATION_SEC}
            step={1}
            value={Math.round(snapshot.timelineT)}
            aria-label="Demo timeline"
            onChange={(event) => {
              useCanvasStore.getState().setPlaying(false);
              useCanvasStore.getState().setTimelineT(Number(event.target.value));
            }}
            data-canvas-scrub
          />
          <span className="type-small text-text-secondary shrink-0">
            {formatTimelineClock(snapshot.timelineT)} / 1:00
          </span>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span ref={zoomReadoutRef} className="type-small text-text-secondary shrink-0">
            {zoomPercent}%
          </span>

          <Popover.Root open={demoMenuOpen} onOpenChange={setDemoMenuOpen}>
            <Popover.Trigger
              data-canvas-btn
              data-ghost="true"
              data-compact="true"
              aria-label="Demo controls"
              className="type-small text-text-secondary"
            >
              <SlidersHorizontal aria-hidden="true" />
              Demo
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner align="end" side="top" sideOffset={8}>
                <Popover.Popup data-canvas-sheet className="p-4">
                  <div className="flex flex-col gap-3">
                    <div className="flex items-center justify-between gap-4">
                      <span data-example-badge className="type-small text-text-tertiary">
                        Example data
                      </span>
                      <span className="type-small text-text-secondary">
                        {snapshot.nodes.length} {nodesCountWord(snapshot.nodes.length)} ·{" "}
                        {statusLiveCount} live · {needsYouCountText(needsYouCount)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="type-small text-text-secondary">Scenario</span>
                      <fieldset data-canvas-segmented aria-label="Scenario">
                        <button
                          type="button"
                          data-canvas-btn
                          data-compact="true"
                          aria-pressed={scenario === "w1"}
                          className="type-small"
                          onClick={() => {
                            useCanvasStore.getState().setScenario("w1");
                            updateHashParam("scenario", null);
                          }}
                        >
                          Run 1
                        </button>
                        <button
                          type="button"
                          data-canvas-btn
                          data-compact="true"
                          aria-pressed={scenario === "scale"}
                          className="type-small"
                          onClick={() => {
                            useCanvasStore.getState().setScenario("scale");
                            updateHashParam("scenario", "scale");
                          }}
                        >
                          Scale 100
                        </button>
                      </fieldset>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="type-small text-text-secondary">Dataset</span>
                      <fieldset data-canvas-segmented aria-label="Dataset">
                        <button
                          type="button"
                          data-canvas-btn
                          data-compact="true"
                          aria-pressed={!worstCase}
                          className="type-small"
                          onClick={() => {
                            useCanvasStore.getState().setWorstCase(false);
                            updateHashParam("worst", null);
                          }}
                        >
                          Demo data
                        </button>
                        <button
                          type="button"
                          data-canvas-btn
                          data-compact="true"
                          aria-pressed={worstCase}
                          className="type-small"
                          onClick={() => {
                            useCanvasStore.getState().setWorstCase(true);
                            updateHashParam("worst", "1");
                          }}
                        >
                          Worst case
                        </button>
                      </fieldset>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="type-small text-text-secondary">Live previews</span>
                      <button
                        type="button"
                        data-canvas-btn
                        data-compact="true"
                        aria-pressed={previewsEnabled}
                        className="type-small"
                        onClick={() => {
                          const next = !previewsEnabled;
                          useCanvasStore.getState().setPreviewsEnabled(next);
                          updateHashParam("previews", next ? "1" : null);
                        }}
                      >
                        {previewsEnabled ? "On" : "Off"}
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="type-small text-text-secondary">
                        {pinnedCount > 0 ? `Layout: ${pinnedCount} pinned` : "Layout: auto"}
                      </span>
                      <div className="flex items-center gap-2">
                        {pinnedCount > 0 && (
                          <button
                            type="button"
                            data-canvas-btn
                            data-compact="true"
                            className="type-small"
                            onClick={() => useCanvasStore.getState().resetLayout()}
                          >
                            Reset
                          </button>
                        )}
                        <button
                          type="button"
                          data-canvas-btn
                          data-compact="true"
                          className="type-small"
                          onClick={() => useCanvasStore.getState().replayDemo()}
                        >
                          <RotateCcw aria-hidden="true" />
                          Replay
                        </button>
                      </div>
                    </div>

                    <div className="type-small text-text-tertiary">
                      J / K move · Enter open · Esc back · ⌘K commands
                    </div>
                  </div>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        </div>
      </footer>

      <CanvasCommandMenu snapshot={snapshot} onZoomLevel={applyNamedZoomLevel} />
    </div>
  );
}
