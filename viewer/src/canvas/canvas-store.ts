import { create } from "zustand";
import { finalCheckMayVerify, hasOpenAsk, isRetired } from "./run-verdict.ts";
import type {
  CanvasNode,
  CanvasScenario,
  CanvasSnapshot,
  NodeOverride,
  OperatorActLog,
  PendingOperatorAction,
  ZoomLevel,
} from "./types.ts";
import {
  buildCanvasSnapshot,
  FINAL_CHECK_GATE_SEC,
  isStrictlyAfterCausalPoint,
  MERGE_GATE_SEC,
  MERGE_HOLD_SEC,
  SOYLENT_GATE_SEC,
  TIMELINE_DURATION_SEC,
  UMBRELLA_FAIL_SEC,
  UMBRELLA_FORK_GATE_SEC,
} from "./w1-timeline.ts";

export const LAYOUT_STORAGE_KEY = "myco-canvas-layout-v2";
export const GROUP_ZOOM_THRESHOLD = 0.5;
export const CARD_ZOOM_MIN = 1.0;
export const FOCUS_ZOOM_THRESHOLD = 1.5;

export interface SavedCoord {
  x: number;
  y: number;
  pinned?: boolean;
}

export interface SavedLayoutPayload {
  movableLayout: boolean;
  positions: Record<string, SavedCoord>;
  groupPositions: Record<string, SavedCoord>;
  expandedGroups: Record<string, boolean>;
}

function sanitizeCoords(raw: unknown): Record<string, SavedCoord> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, SavedCoord> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (
      v &&
      typeof v === "object" &&
      typeof (v as SavedCoord).x === "number" &&
      Number.isFinite((v as SavedCoord).x) &&
      typeof (v as SavedCoord).y === "number" &&
      Number.isFinite((v as SavedCoord).y)
    ) {
      out[k] = {
        x: Math.round((v as SavedCoord).x),
        y: Math.round((v as SavedCoord).y),
        pinned: Boolean((v as SavedCoord).pinned),
      };
    }
  }
  return out;
}

function sanitizeBooleans(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

export function loadSavedLayout(): SavedLayoutPayload {
  const empty: SavedLayoutPayload = {
    movableLayout: false,
    positions: {},
    groupPositions: {},
    expandedGroups: {},
  };
  if (typeof localStorage === "undefined") return empty;
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<SavedLayoutPayload>;
    if (!parsed || typeof parsed !== "object") return empty;
    return {
      movableLayout: Boolean(parsed.movableLayout),
      positions: sanitizeCoords(parsed.positions),
      groupPositions: sanitizeCoords(parsed.groupPositions),
      expandedGroups: sanitizeBooleans(parsed.expandedGroups),
    };
  } catch {
    return empty;
  }
}

export function persistSavedLayout(payload: SavedLayoutPayload) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private mode refusals.
  }
}

export function deriveZoomLevel(zoom: number, focusedNodeId?: string): ZoomLevel {
  if (focusedNodeId || zoom >= FOCUS_ZOOM_THRESHOLD) return "focus";
  if (zoom < CARD_ZOOM_MIN) return "group";
  return "card";
}

export interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CameraPanRequest {
  seq: number;
  nodeId: string;
  instant: boolean;
}

export interface CanvasStoreState {
  scenario: CanvasScenario;
  worstCase: boolean;
  forkParam: boolean;
  timelineT: number;
  playing: boolean;
  previewsEnabled: boolean;
  movableLayout: boolean;
  savedPositions: Record<string, SavedCoord>;
  groupPositions: Record<string, SavedCoord>;
  expandedGroups: Record<string, boolean>;
  selectedNodeId?: string;
  selectedByKeyboard: boolean;
  focusedNodeId?: string;
  focusOriginRect: RectBox | null;
  focusInstant: boolean;
  focusExpandTree: boolean;
  pixelMode: boolean;
  followRun: boolean;
  commandMenuOpen: boolean;
  shortcutsOpen: boolean;
  zoomPercent: number;
  zoomLevel: ZoomLevel;
  activeStreamCount: number;
  nodeOverrides: Record<string, NodeOverride>;
  playbackEventSeq: number;
  playbackSessionId: number;
  forkGateVerifiedAt?: number;
  forkGateVerifiedSeq?: number;
  soylentGateVerifiedAt?: number;
  soylentGateVerifiedSeq?: number;
  mergeGateVerifiedAt?: number;
  mergeGateVerifiedSeq?: number;
  finalCheckGateVerifiedAt?: number;
  finalCheckGateVerifiedSeq?: number;
  nodeGateVerifiedAt: Record<string, number>;
  nodeGateVerifiedSeq: Record<string, number>;
  pendingActions: PendingOperatorAction[];
  operatorLog: OperatorActLog[];
  fitRequestCount: number;
  cameraPanRequest: CameraPanRequest | null;
  replayCount: number;

  setScenario(scenario: CanvasScenario): void;
  setWorstCase(enabled: boolean): void;
  setForkParam(enabled: boolean): void;
  setTimelineT(t: number): void;
  advancePlayback(t: number, umbrellaResolved: boolean): void;
  setPlaying(playing: boolean): void;
  setPreviewsEnabled(enabled: boolean): void;
  setMovableLayout(enabled: boolean): void;
  setNodePosition(id: string, x: number, y: number, pinned?: boolean): void;
  setGroupPosition(id: string, x: number, y: number, pinned?: boolean): void;
  togglePinNode(id: string, currentX: number, currentY: number): void;
  togglePinGroup(id: string, currentX: number, currentY: number): void;
  resetLayout(): void;
  toggleGroupExpanded(groupId: string): void;
  selectNode(id?: string, byKeyboard?: boolean): void;
  panToNode(id: string, instant?: boolean): void;
  openFocus(
    id: string,
    opts?: { instant?: boolean; originRect?: RectBox | null; expandTree?: boolean },
  ): void;
  closeFocus(instant?: boolean): void;
  setPixelMode(enabled: boolean): void;
  setFollowRun(enabled: boolean): void;
  setCommandMenuOpen(open: boolean): void;
  setShortcutsOpen(open: boolean): void;
  setZoomMetrics(zoomPercent: number, zoomLevel: ZoomLevel, activeStreamCount: number): void;
  requestFit(): void;
  replayDemo(): void;
  reloadPersistedLayout(): void;

  togglePauseNode(id: string): void;
  retryFromCp1(id: string): void;
  forkFromCp1(id: string): void;
  takeOverNode(id: string): void;
  handBackFixedIt(id: string): void;
  answerAsk(id: string): void;
  recordOperatorInput(id: string, kind: "key" | "click"): void;
  resolveHold(id: string, resolution: "approved" | "rejected" | "fixed-it"): void;
  undoHoldResolution(id: string): void;
  pinElement(nodeId: string, elementId: string, label: string, value: string): void;

  proposeFieldEdit(nodeId: string, nodeName: string, fieldId: string, newValue: string): void;
  proposeInjectAction(nodeId: string, nodeName: string, actionLabel: string): void;
  confirmOperatorAction(actionId: string): void;
  cancelOperatorAction(actionId: string): void;
}

const initialLayout = loadSavedLayout();

function persistFromState(s: {
  movableLayout: boolean;
  savedPositions: Record<string, SavedCoord>;
  groupPositions: Record<string, SavedCoord>;
  expandedGroups: Record<string, boolean>;
}) {
  persistSavedLayout({
    movableLayout: s.movableLayout,
    positions: s.savedPositions,
    groupPositions: s.groupPositions,
    expandedGroups: s.expandedGroups,
  });
}

function clearGateEntries(
  current: Record<string, number>,
  ...ids: string[]
): Record<string, number> {
  let changed = false;
  for (const id of ids) {
    if (id in current) {
      changed = true;
      break;
    }
  }
  if (!changed) return current;
  const next = { ...current };
  for (const id of ids) {
    delete next[id];
  }
  return next;
}

/**
 * Reads the run as the canvas shows it BEFORE this tick. Merge's gate may fire only once every
 * upstream node is settled, and final check's only once merge reads Verified and no node in the
 * run has an open question (spec §4.4 "No override, ever"; §4.5). An Approve, Answer or Hand
 * back never satisfies these by itself: they read node statuses, which only gate events verify.
 */
export function priorGateReadiness(s: CanvasStoreState): {
  upstreamSettled: boolean;
  mergeVerified: boolean;
  anyOpenAsk: boolean;
} {
  const snap = snapshotFromState(s);
  const upstream = snap.nodes.filter((n) => n.layer < 2);
  return {
    upstreamSettled: upstream.every(
      (n) => (n.status === "verified" || isRetired(n)) && !hasOpenAsk(n),
    ),
    mergeVerified: snap.nodes.some((n) => n.id === "merge" && n.status === "verified"),
    anyOpenAsk: !finalCheckMayVerify(snap.nodes),
  };
}

export function hasPendingCeilingGate(s: CanvasStoreState, umbrellaResolved: boolean): boolean {
  if (s.timelineT < TIMELINE_DURATION_SEC) return false;

  const umbrellaOv = s.nodeOverrides["extract-umbrella"];
  const forkOv = s.nodeOverrides["extract-umbrella-f1"];
  const umbrellaForked = Boolean(s.forkParam || umbrellaOv?.forkedFromCp1);
  if (umbrellaForked && !forkOv?.takeoverActive && s.forkGateVerifiedAt === undefined) {
    return true;
  }

  const soylentOv = s.nodeOverrides["extract-soylent"];
  if (
    soylentOv?.askAnswered &&
    !soylentOv?.takeoverActive &&
    s.soylentGateVerifiedAt === undefined
  ) {
    return true;
  }

  const merge = s.nodeOverrides.merge;
  const mergeResumed =
    !merge?.takeoverActive &&
    merge?.holdResolution !== "rejected" &&
    (merge?.holdResolution === "approved" || merge?.takeoverResolvedAs === "fixed-it");
  // A merge blocked by an open upstream node (for example an unanswered question) has no pending
  // gate: playback stops at the ceiling instead of spinning until the operator answers.
  if (
    umbrellaResolved &&
    mergeResumed &&
    s.mergeGateVerifiedAt === undefined &&
    priorGateReadiness(s).upstreamSettled
  ) {
    return true;
  }

  const finalOv = s.nodeOverrides["final-check"];
  if (
    umbrellaResolved &&
    mergeResumed &&
    s.mergeGateVerifiedAt !== undefined &&
    !finalOv?.takeoverActive &&
    s.finalCheckGateVerifiedAt === undefined &&
    priorGateReadiness(s).mergeVerified
  ) {
    return true;
  }

  return false;
}

export const useCanvasStore = create<CanvasStoreState>((set, get) => ({
  scenario: "w1",
  worstCase: false,
  forkParam: false,
  timelineT: 0,
  playing: true,
  previewsEnabled: false,
  movableLayout: initialLayout.movableLayout,
  savedPositions: initialLayout.positions,
  groupPositions: initialLayout.groupPositions,
  expandedGroups: initialLayout.expandedGroups,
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
  zoomPercent: 100,
  zoomLevel: "card",
  activeStreamCount: 0,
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
  fitRequestCount: 0,
  cameraPanRequest: null,
  replayCount: 0,

  setScenario: (scenario) =>
    set((s) => ({
      scenario,
      selectedNodeId: undefined,
      selectedByKeyboard: false,
      focusedNodeId: undefined,
      pixelMode: false,
      playbackSessionId: scenario !== s.scenario ? s.playbackSessionId + 1 : s.playbackSessionId,
      fitRequestCount: s.fitRequestCount + 1,
    })),
  setWorstCase: (worstCase) =>
    set((s) => {
      const nextPlaying = worstCase ? false : s.playing;
      return {
        worstCase,
        timelineT: worstCase && s.timelineT < UMBRELLA_FAIL_SEC ? UMBRELLA_FAIL_SEC : s.timelineT,
        playing: nextPlaying,
        playbackSessionId:
          nextPlaying !== s.playing ? s.playbackSessionId + 1 : s.playbackSessionId,
      };
    }),
  setForkParam: (forkParam) => set({ forkParam }),
  setTimelineT: (t) =>
    set((s) =>
      Number.isFinite(t) ? { timelineT: Math.max(0, Math.min(TIMELINE_DURATION_SEC, t)) } : s,
    ),
  advancePlayback: (t, umbrellaResolved) =>
    set((s) => {
      if (!Number.isFinite(t)) return s;
      const timelineT = Math.max(0, Math.min(TIMELINE_DURATION_SEC, t));
      // Gate events require genuine forward playback progression (`t > s.timelineT`, including
      // ticks crossing or advancing past the clamped 60s ceiling). Zero-delta or backward calls
      // (after scrub/seek, pause/resume with dt <= 0, or non-advancing ceiling ticks) never emit
      // gate events or advance the causal sequence.
      if (!(t > s.timelineT)) {
        return timelineT === s.timelineT ? s : { timelineT };
      }
      const nextSeq = s.playbackEventSeq + 1;

      const umbrellaOv = s.nodeOverrides["extract-umbrella"];
      const forkOv = s.nodeOverrides["extract-umbrella-f1"];
      const umbrellaForked = Boolean(s.forkParam || umbrellaOv?.forkedFromCp1);
      const forkGateFires =
        s.forkGateVerifiedAt === undefined &&
        umbrellaForked &&
        !forkOv?.takeoverActive &&
        timelineT >= UMBRELLA_FORK_GATE_SEC &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: umbrellaOv?.forkedAt,
          seq: umbrellaOv?.forkedSeq,
        }) &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: forkOv?.takeoverStartedAt,
          seq: forkOv?.takeoverStartedSeq,
        }) &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: forkOv?.takeoverHandedBackAt,
          seq: forkOv?.takeoverHandedBackSeq,
        });
      const forkGateVerifiedAt = forkGateFires ? timelineT : s.forkGateVerifiedAt;
      const forkGateVerifiedSeq = forkGateFires ? nextSeq : s.forkGateVerifiedSeq;

      const soylentOv = s.nodeOverrides["extract-soylent"];
      const soylentGateFires =
        s.soylentGateVerifiedAt === undefined &&
        Boolean(soylentOv?.askAnswered) &&
        !soylentOv?.takeoverActive &&
        timelineT >= SOYLENT_GATE_SEC &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: soylentOv?.askAnsweredAt,
          seq: soylentOv?.askAnsweredSeq,
        }) &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: soylentOv?.takeoverStartedAt,
          seq: soylentOv?.takeoverStartedSeq,
        }) &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: soylentOv?.takeoverHandedBackAt,
          seq: soylentOv?.takeoverHandedBackSeq,
        });
      const soylentGateVerifiedAt = soylentGateFires ? timelineT : s.soylentGateVerifiedAt;
      const soylentGateVerifiedSeq = soylentGateFires ? nextSeq : s.soylentGateVerifiedSeq;

      const merge = s.nodeOverrides.merge;
      const mergeResumed =
        !merge?.takeoverActive &&
        merge?.holdResolution !== "rejected" &&
        (merge?.holdResolution === "approved" || merge?.takeoverResolvedAs === "fixed-it");
      // Read the run as shown before this tick, at most once, and only when a gate could fire.
      let readiness: ReturnType<typeof priorGateReadiness> | undefined;
      const prior = () => {
        readiness ??= priorGateReadiness(s);
        return readiness;
      };
      const mergeGateFires =
        s.mergeGateVerifiedAt === undefined &&
        umbrellaResolved &&
        mergeResumed &&
        timelineT >= MERGE_GATE_SEC &&
        prior().upstreamSettled &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: merge?.holdResolvedAt,
          seq: merge?.holdResolvedSeq,
        }) &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: merge?.takeoverStartedAt,
          seq: merge?.takeoverStartedSeq,
        }) &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: merge?.takeoverHandedBackAt,
          seq: merge?.takeoverHandedBackSeq,
        });
      const mergeGateVerifiedAt = mergeGateFires ? timelineT : s.mergeGateVerifiedAt;
      const mergeGateVerifiedSeq = mergeGateFires ? nextSeq : s.mergeGateVerifiedSeq;

      // Final-check gate requires merge to have ALREADY been verified on an earlier tick
      // (so priorMergeGateAt was already set before this tick) AND strictly after priorMergeGate
      // in causal order (greater time, or greater sequence at the clamped 60s ceiling).
      const finalOv = s.nodeOverrides["final-check"];
      const priorMergeGateAt = s.mergeGateVerifiedAt;
      const priorMergeGateSeq = s.mergeGateVerifiedSeq;
      const mergeAlreadyVerified =
        umbrellaResolved &&
        mergeResumed &&
        priorMergeGateAt !== undefined &&
        timelineT >= priorMergeGateAt &&
        isStrictlyAfterCausalPoint(priorMergeGateAt, priorMergeGateSeq, {
          at: merge?.holdResolvedAt,
          seq: merge?.holdResolvedSeq,
        }) &&
        isStrictlyAfterCausalPoint(priorMergeGateAt, priorMergeGateSeq, {
          at: merge?.takeoverStartedAt,
          seq: merge?.takeoverStartedSeq,
        }) &&
        isStrictlyAfterCausalPoint(priorMergeGateAt, priorMergeGateSeq, {
          at: merge?.takeoverHandedBackAt,
          seq: merge?.takeoverHandedBackSeq,
        }) &&
        isStrictlyAfterCausalPoint(priorMergeGateAt, priorMergeGateSeq, {
          at: merge?.retriedAt,
          seq: merge?.retriedSeq,
        });
      const finalCheckGateFires =
        s.finalCheckGateVerifiedAt === undefined &&
        mergeAlreadyVerified &&
        !finalOv?.takeoverActive &&
        timelineT >= FINAL_CHECK_GATE_SEC &&
        prior().mergeVerified &&
        !prior().anyOpenAsk &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: priorMergeGateAt,
          seq: priorMergeGateSeq,
        }) &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: finalOv?.takeoverStartedAt,
          seq: finalOv?.takeoverStartedSeq,
        }) &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: finalOv?.takeoverHandedBackAt,
          seq: finalOv?.takeoverHandedBackSeq,
        }) &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: finalOv?.retriedAt,
          seq: finalOv?.retriedSeq,
        });
      const finalCheckGateVerifiedAt = finalCheckGateFires ? timelineT : s.finalCheckGateVerifiedAt;
      const finalCheckGateVerifiedSeq = finalCheckGateFires ? nextSeq : s.finalCheckGateVerifiedSeq;

      let nodeGateVerifiedAt = s.nodeGateVerifiedAt;
      let nodeGateVerifiedSeq = s.nodeGateVerifiedSeq;
      const initechOv = s.nodeOverrides["extract-initech"];
      if (
        initechOv?.takeoverResolvedAs === "fixed-it" &&
        !initechOv.takeoverActive &&
        nodeGateVerifiedAt["extract-initech"] === undefined &&
        timelineT >= 41 &&
        isStrictlyAfterCausalPoint(timelineT, nextSeq, {
          at: initechOv.takeoverHandedBackAt,
          seq: initechOv.takeoverHandedBackSeq,
        })
      ) {
        nodeGateVerifiedAt = { ...nodeGateVerifiedAt, "extract-initech": timelineT };
        nodeGateVerifiedSeq = { ...nodeGateVerifiedSeq, "extract-initech": nextSeq };
      }

      return {
        timelineT,
        playbackEventSeq: nextSeq,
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
      };
    }),
  setPlaying: (playing) =>
    set((s) =>
      s.playing === playing ? s : { playing, playbackSessionId: s.playbackSessionId + 1 },
    ),
  setPreviewsEnabled: (previewsEnabled) => set({ previewsEnabled }),
  setMovableLayout: (movableLayout) => {
    const s = get();
    persistFromState({ ...s, movableLayout });
    set({ movableLayout });
  },
  setNodePosition: (id, x, y, pinned = true) => {
    const s = get();
    const savedPositions = {
      ...s.savedPositions,
      [id]: { x: Math.round(x), y: Math.round(y), pinned },
    };
    persistFromState({ ...s, savedPositions });
    set({ savedPositions });
  },
  setGroupPosition: (id, x, y, pinned = true) => {
    const s = get();
    const groupPositions = {
      ...s.groupPositions,
      [id]: { x: Math.round(x), y: Math.round(y), pinned },
    };
    persistFromState({ ...s, groupPositions });
    set({ groupPositions });
  },
  togglePinNode: (id, currentX, currentY) => {
    const s = get();
    const existing = s.savedPositions[id];
    const savedPositions = { ...s.savedPositions };
    if (existing?.pinned) {
      delete savedPositions[id];
    } else {
      savedPositions[id] = { x: Math.round(currentX), y: Math.round(currentY), pinned: true };
    }
    persistFromState({ ...s, savedPositions });
    set({ savedPositions });
  },
  togglePinGroup: (id, currentX, currentY) => {
    const s = get();
    const existing = s.groupPositions[id];
    const groupPositions = { ...s.groupPositions };
    if (existing?.pinned) {
      delete groupPositions[id];
    } else {
      groupPositions[id] = { x: Math.round(currentX), y: Math.round(currentY), pinned: true };
    }
    persistFromState({ ...s, groupPositions });
    set({ groupPositions });
  },
  resetLayout: () => {
    const s = get();
    const savedPositions = {};
    const groupPositions = {};
    persistFromState({ ...s, savedPositions, groupPositions });
    set({ savedPositions, groupPositions, fitRequestCount: s.fitRequestCount + 1 });
  },
  toggleGroupExpanded: (groupId) =>
    set((s) => {
      const expandedGroups = { ...s.expandedGroups, [groupId]: !s.expandedGroups[groupId] };
      persistFromState({ ...s, expandedGroups });
      return { expandedGroups };
    }),
  selectNode: (selectedNodeId, byKeyboard = false) =>
    set({ selectedNodeId, selectedByKeyboard: Boolean(selectedNodeId && byKeyboard) }),
  panToNode: (nodeId, instant = false) =>
    set((s) => ({
      selectedNodeId: nodeId,
      selectedByKeyboard: instant,
      cameraPanRequest: { seq: (s.cameraPanRequest?.seq ?? 0) + 1, nodeId, instant },
    })),
  openFocus: (id, opts) =>
    set({
      selectedNodeId: id,
      selectedByKeyboard: Boolean(opts?.instant),
      focusedNodeId: id,
      focusOriginRect: opts?.originRect ?? null,
      focusInstant: opts?.instant ?? false,
      focusExpandTree: opts?.expandTree ?? false,
      pixelMode: false,
    }),
  closeFocus: (instant = false) =>
    set({
      focusedNodeId: undefined,
      pixelMode: false,
      focusInstant: instant,
      focusExpandTree: false,
    }),
  setPixelMode: (pixelMode) => set({ pixelMode }),
  setFollowRun: (followRun) => set({ followRun }),
  setCommandMenuOpen: (commandMenuOpen) => set({ commandMenuOpen }),
  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
  setZoomMetrics: (zoomPercent, zoomLevel, activeStreamCount) =>
    set((s) =>
      s.zoomPercent === zoomPercent &&
      s.zoomLevel === zoomLevel &&
      s.activeStreamCount === activeStreamCount
        ? s
        : { zoomPercent, zoomLevel, activeStreamCount },
    ),
  requestFit: () => set((s) => ({ fitRequestCount: s.fitRequestCount + 1 })),
  replayDemo: () =>
    set((s) => ({
      timelineT: 0,
      playing: true,
      forkParam: false,
      selectedNodeId: undefined,
      selectedByKeyboard: false,
      focusedNodeId: undefined,
      pixelMode: false,
      nodeOverrides: {},
      playbackEventSeq: 0,
      playbackSessionId: s.playbackSessionId + 1,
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
      replayCount: s.replayCount + 1,
    })),
  reloadPersistedLayout: () => {
    const loaded = loadSavedLayout();
    set({
      movableLayout: loaded.movableLayout,
      savedPositions: loaded.positions,
      groupPositions: loaded.groupPositions,
      expandedGroups: loaded.expandedGroups,
    });
  },

  togglePauseNode: (id) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      return {
        nodeOverrides: { ...s.nodeOverrides, [id]: { ...prev, paused: !prev.paused } },
      };
    }),
  retryFromCp1: (id) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      const nextSeq = s.playbackEventSeq + 1;
      const clearedIds = id === "extract-globex" ? [id, "extract-globex-2"] : [id];
      const nextPlaying =
        id === "extract-umbrella" && s.timelineT === UMBRELLA_FAIL_SEC ? true : s.playing;
      return {
        playbackEventSeq: nextSeq,
        playbackSessionId:
          nextPlaying !== s.playing ? s.playbackSessionId + 1 : s.playbackSessionId,
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: { ...prev, retriedFromCp1: true, retriedAt: s.timelineT, retriedSeq: nextSeq },
        },
        forkGateVerifiedAt: id === "extract-umbrella-f1" ? undefined : s.forkGateVerifiedAt,
        forkGateVerifiedSeq: id === "extract-umbrella-f1" ? undefined : s.forkGateVerifiedSeq,
        soylentGateVerifiedAt: id === "extract-soylent" ? undefined : s.soylentGateVerifiedAt,
        soylentGateVerifiedSeq: id === "extract-soylent" ? undefined : s.soylentGateVerifiedSeq,
        mergeGateVerifiedAt: id === "merge" ? undefined : s.mergeGateVerifiedAt,
        mergeGateVerifiedSeq: id === "merge" ? undefined : s.mergeGateVerifiedSeq,
        finalCheckGateVerifiedAt:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        finalCheckGateVerifiedSeq:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedSeq,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, ...clearedIds),
        nodeGateVerifiedSeq: clearGateEntries(s.nodeGateVerifiedSeq, ...clearedIds),
        playing: nextPlaying,
      };
    }),
  forkFromCp1: (id) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      const nextSeq = s.playbackEventSeq + 1;
      const clearedIds = id === "extract-umbrella" ? [id, "extract-umbrella-f1"] : [id];
      const nextPlaying =
        id === "extract-umbrella" && s.timelineT === UMBRELLA_FAIL_SEC ? true : s.playing;
      return {
        playbackEventSeq: nextSeq,
        playbackSessionId:
          nextPlaying !== s.playing ? s.playbackSessionId + 1 : s.playbackSessionId,
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: { ...prev, forkedFromCp1: true, forkedAt: s.timelineT, forkedSeq: nextSeq },
        },
        forkGateVerifiedAt: id === "extract-umbrella" ? undefined : s.forkGateVerifiedAt,
        forkGateVerifiedSeq: id === "extract-umbrella" ? undefined : s.forkGateVerifiedSeq,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, ...clearedIds),
        nodeGateVerifiedSeq: clearGateEntries(s.nodeGateVerifiedSeq, ...clearedIds),
        playing: nextPlaying,
        operatorLog: [
          ...s.operatorLog,
          {
            id: `op-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            nodeId: id,
            nodeName: id,
            kind: "fork-from-cp1",
            detail: "fork from cp1",
            resolvedAs: "forked",
            timestamp: new Date().toISOString().slice(11, 19),
            gateImpact: "none",
          },
        ],
      };
    }),
  takeOverNode: (id) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      const nextSeq = s.playbackEventSeq + 1;
      const nextPlaying =
        id === "extract-umbrella" && s.timelineT === UMBRELLA_FAIL_SEC ? true : s.playing;
      return {
        playbackEventSeq: nextSeq,
        playbackSessionId:
          nextPlaying !== s.playing ? s.playbackSessionId + 1 : s.playbackSessionId,
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: {
            ...prev,
            takeoverActive: true,
            takeoverStartedAt: s.timelineT,
            takeoverStartedSeq: nextSeq,
            takeoverResolvedAs: undefined,
            takeoverKeys: prev.takeoverKeys ?? 0,
            takeoverClicks: prev.takeoverClicks ?? 0,
          },
        },
        forkGateVerifiedAt: id === "extract-umbrella-f1" ? undefined : s.forkGateVerifiedAt,
        forkGateVerifiedSeq: id === "extract-umbrella-f1" ? undefined : s.forkGateVerifiedSeq,
        soylentGateVerifiedAt: id === "extract-soylent" ? undefined : s.soylentGateVerifiedAt,
        soylentGateVerifiedSeq: id === "extract-soylent" ? undefined : s.soylentGateVerifiedSeq,
        mergeGateVerifiedAt: id === "merge" ? undefined : s.mergeGateVerifiedAt,
        mergeGateVerifiedSeq: id === "merge" ? undefined : s.mergeGateVerifiedSeq,
        finalCheckGateVerifiedAt:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        finalCheckGateVerifiedSeq:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedSeq,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, id),
        nodeGateVerifiedSeq: clearGateEntries(s.nodeGateVerifiedSeq, id),
        playing: nextPlaying,
      };
    }),
  handBackFixedIt: (id) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      const nextSeq = s.playbackEventSeq + 1;
      return {
        playbackEventSeq: nextSeq,
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: {
            ...prev,
            takeoverActive: false,
            takeoverResolvedAs: "fixed-it",
            takeoverHandedBackAt: s.timelineT,
            takeoverHandedBackSeq: nextSeq,
          },
        },
        forkGateVerifiedAt: id === "extract-umbrella-f1" ? undefined : s.forkGateVerifiedAt,
        forkGateVerifiedSeq: id === "extract-umbrella-f1" ? undefined : s.forkGateVerifiedSeq,
        soylentGateVerifiedAt: id === "extract-soylent" ? undefined : s.soylentGateVerifiedAt,
        soylentGateVerifiedSeq: id === "extract-soylent" ? undefined : s.soylentGateVerifiedSeq,
        mergeGateVerifiedAt: id === "merge" ? undefined : s.mergeGateVerifiedAt,
        mergeGateVerifiedSeq: id === "merge" ? undefined : s.mergeGateVerifiedSeq,
        finalCheckGateVerifiedAt:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        finalCheckGateVerifiedSeq:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedSeq,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, id),
        nodeGateVerifiedSeq: clearGateEntries(s.nodeGateVerifiedSeq, id),
        operatorLog: [
          ...s.operatorLog,
          {
            id: `op-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            nodeId: id,
            nodeName: id,
            kind: "takeover-handback",
            detail: `${prev.takeoverKeys ?? 4} keys, ${prev.takeoverClicks ?? 2} clicks`,
            resolvedAs: "fixed-it",
            timestamp: new Date().toISOString().slice(11, 19),
            gateImpact: "none",
          },
        ],
      };
    }),
  answerAsk: (id) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      const nextSeq = s.playbackEventSeq + 1;
      return {
        playbackEventSeq: nextSeq,
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: {
            ...prev,
            askAnswered: true,
            askAnsweredAt: s.timelineT,
            askAnsweredSeq: nextSeq,
            extraActions: [
              ...(prev.extraActions ?? []),
              {
                id: `op-ask-${Date.now()}`,
                timeOffset: "you",
                label: "use row 2 as header",
                policy: "allow",
                source: "a11y",
                isOperator: true,
              },
            ],
          },
        },
        soylentGateVerifiedAt: id === "extract-soylent" ? undefined : s.soylentGateVerifiedAt,
        soylentGateVerifiedSeq: id === "extract-soylent" ? undefined : s.soylentGateVerifiedSeq,
        finalCheckGateVerifiedAt: id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        finalCheckGateVerifiedSeq: id === "final-check" ? undefined : s.finalCheckGateVerifiedSeq,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, id),
        nodeGateVerifiedSeq: clearGateEntries(s.nodeGateVerifiedSeq, id),
        operatorLog: [
          ...s.operatorLog,
          {
            id: `op-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            nodeId: id,
            nodeName: id,
            kind: "answer-ask",
            detail: "use row 2 as header",
            resolvedAs: "answered",
            timestamp: new Date().toISOString().slice(11, 19),
            gateImpact: "none",
          },
        ],
      };
    }),
  recordOperatorInput: (id, kind) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      return {
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: {
            ...prev,
            takeoverKeys: (prev.takeoverKeys ?? 0) + (kind === "key" ? 1 : 0),
            takeoverClicks: (prev.takeoverClicks ?? 0) + (kind === "click" ? 1 : 0),
          },
        },
      };
    }),
  resolveHold: (id, resolution) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      const nextSeq = s.playbackEventSeq + 1;
      const nextOv: NodeOverride = {
        ...prev,
        holdResolution: resolution,
        holdResolvedAt: s.timelineT,
        holdResolvedSeq: nextSeq,
      };
      if (resolution === "fixed-it") {
        nextOv.takeoverActive = true;
        nextOv.takeoverStartedAt = s.timelineT;
        nextOv.takeoverStartedSeq = nextSeq;
        nextOv.takeoverResolvedAs = undefined;
        nextOv.takeoverKeys = prev.takeoverKeys ?? 0;
        nextOv.takeoverClicks = prev.takeoverClicks ?? 0;
      } else if (resolution === "rejected") {
        nextOv.takeoverActive = undefined;
        nextOv.takeoverResolvedAs = undefined;
      }
      // Approving the merge hold where autoplay paused for it resumes playback, as Fork does at
      // the 0:30 failure pause. It resumes time only; it records no gate and touches no other node.
      const nextPlaying =
        id === "merge" && resolution === "approved" && s.timelineT === MERGE_HOLD_SEC
          ? true
          : s.playing;
      return {
        playing: nextPlaying,
        playbackSessionId:
          nextPlaying !== s.playing ? s.playbackSessionId + 1 : s.playbackSessionId,
        playbackEventSeq: nextSeq,
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: nextOv,
        },
        mergeGateVerifiedAt: id === "merge" ? undefined : s.mergeGateVerifiedAt,
        mergeGateVerifiedSeq: id === "merge" ? undefined : s.mergeGateVerifiedSeq,
        finalCheckGateVerifiedAt:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        finalCheckGateVerifiedSeq:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedSeq,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, id),
        nodeGateVerifiedSeq: clearGateEntries(s.nodeGateVerifiedSeq, id),
        operatorLog: [
          ...s.operatorLog,
          {
            id: `op-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            nodeId: id,
            nodeName: id,
            kind: "hold-resolve",
            detail: resolution,
            resolvedAs: resolution,
            timestamp: new Date().toISOString().slice(11, 19),
            gateImpact: "none",
          },
        ],
      };
    }),
  undoHoldResolution: (id) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      const nextSeq = s.playbackEventSeq + 1;
      const nextOv: NodeOverride = {
        ...prev,
        holdResolution: undefined,
        holdResolvedAt: undefined,
        holdResolvedSeq: undefined,
        takeoverActive: undefined,
        takeoverStartedAt: undefined,
        takeoverStartedSeq: undefined,
        takeoverResolvedAs: undefined,
        takeoverHandedBackAt: undefined,
        takeoverHandedBackSeq: undefined,
        paused: false,
      };
      return {
        playbackEventSeq: nextSeq,
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: nextOv,
        },
        mergeGateVerifiedAt: id === "merge" ? undefined : s.mergeGateVerifiedAt,
        mergeGateVerifiedSeq: id === "merge" ? undefined : s.mergeGateVerifiedSeq,
        finalCheckGateVerifiedAt:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        finalCheckGateVerifiedSeq:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedSeq,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, id),
        nodeGateVerifiedSeq: clearGateEntries(s.nodeGateVerifiedSeq, id),
      };
    }),
  pinElement: (nodeId, elementId, label, value) =>
    set((s) => {
      const snap = buildCanvasSnapshot(
        s.scenario,
        s.timelineT,
        s.nodeOverrides,
        s.savedPositions,
        s.movableLayout,
        s.expandedGroups,
        {
          forkParam: s.forkParam,
          worstCase: s.worstCase,
          groupPositions: s.groupPositions,
          forkGateVerifiedAt: s.forkGateVerifiedAt,
          forkGateVerifiedSeq: s.forkGateVerifiedSeq,
          soylentGateVerifiedAt: s.soylentGateVerifiedAt,
          soylentGateVerifiedSeq: s.soylentGateVerifiedSeq,
          mergeGateVerifiedAt: s.mergeGateVerifiedAt,
          mergeGateVerifiedSeq: s.mergeGateVerifiedSeq,
          finalCheckGateVerifiedAt: s.finalCheckGateVerifiedAt,
          finalCheckGateVerifiedSeq: s.finalCheckGateVerifiedSeq,
          nodeGateVerifiedAt: s.nodeGateVerifiedAt,
          nodeGateVerifiedSeq: s.nodeGateVerifiedSeq,
        },
      );
      const node = snap.nodes.find((n) => n.id === nodeId);
      if (!node) return s;
      const prev = s.nodeOverrides[nodeId] ?? {};
      const fields = [...(prev.pinnedFields ?? node.pinnedFields)];
      if (!fields.some((f) => f.id === elementId)) {
        fields.push({ id: elementId, label, value, source: node.source, editable: true });
      }
      const pinnedIds = [...(prev.pinnedElementIds ?? []), elementId];
      return {
        nodeOverrides: {
          ...s.nodeOverrides,
          [nodeId]: { ...prev, pinnedFields: fields, pinnedElementIds: pinnedIds },
        },
      };
    }),

  proposeFieldEdit: (nodeId, nodeName, fieldId, newValue) =>
    set((s) => ({
      pendingActions: [
        ...s.pendingActions.filter(
          (a) => !(a.nodeId === nodeId && a.fieldId === fieldId && a.status === "pending"),
        ),
        {
          id: `steer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          nodeId,
          nodeName,
          kind: "edit-field",
          summary: `Set ${fieldId} to ${newValue}?`,
          fieldId,
          newValue,
          status: "pending",
          timestamp: new Date().toISOString().slice(11, 19),
        },
      ],
    })),

  proposeInjectAction: (nodeId, nodeName, actionLabel) =>
    set((s) => ({
      pendingActions: [
        ...s.pendingActions,
        {
          id: `steer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          nodeId,
          nodeName,
          kind: "inject-action",
          summary: `Run ${actionLabel}?`,
          actionLabel,
          status: "pending",
          timestamp: new Date().toISOString().slice(11, 19),
        },
      ],
    })),

  confirmOperatorAction: (actionId) =>
    set((s) => {
      const target = s.pendingActions.find((a) => a.id === actionId && a.status === "pending");
      if (!target) return s;
      const snap = buildCanvasSnapshot(
        s.scenario,
        s.timelineT,
        s.nodeOverrides,
        s.savedPositions,
        s.movableLayout,
        s.expandedGroups,
        {
          forkParam: s.forkParam,
          worstCase: s.worstCase,
          groupPositions: s.groupPositions,
          forkGateVerifiedAt: s.forkGateVerifiedAt,
          forkGateVerifiedSeq: s.forkGateVerifiedSeq,
          soylentGateVerifiedAt: s.soylentGateVerifiedAt,
          soylentGateVerifiedSeq: s.soylentGateVerifiedSeq,
          mergeGateVerifiedAt: s.mergeGateVerifiedAt,
          mergeGateVerifiedSeq: s.mergeGateVerifiedSeq,
          finalCheckGateVerifiedAt: s.finalCheckGateVerifiedAt,
          finalCheckGateVerifiedSeq: s.finalCheckGateVerifiedSeq,
          nodeGateVerifiedAt: s.nodeGateVerifiedAt,
          nodeGateVerifiedSeq: s.nodeGateVerifiedSeq,
        },
      );
      const node = snap.nodes.find((n) => n.id === target.nodeId);
      if (!node) return s;
      const prev = s.nodeOverrides[target.nodeId] ?? {};
      let nextOverride: NodeOverride = { ...prev };
      if (target.kind === "edit-field" && target.fieldId && target.newValue !== undefined) {
        const baseFields = prev.pinnedFields ?? node.pinnedFields;
        const exists = baseFields.some((f) => f.id === target.fieldId);
        const fields = exists
          ? baseFields.map((f) => (f.id === target.fieldId ? { ...f, value: target.newValue! } : f))
          : [
              ...baseFields,
              {
                id: target.fieldId,
                label: target.fieldId,
                value: target.newValue,
                source: node.source,
                editable: true,
              },
            ];
        nextOverride = {
          ...nextOverride,
          pinnedFields: fields,
          extraActions: [
            ...(prev.extraActions ?? []),
            {
              id: `op-act-${actionId}`,
              timeOffset: "you",
              label: `set ${target.fieldId} to ${target.newValue}`,
              policy: "allow",
              source: node.source,
              isOperator: true,
            },
          ],
        };
      } else if (target.kind === "inject-action" && target.actionLabel) {
        nextOverride = {
          ...nextOverride,
          extraActions: [
            ...(prev.extraActions ?? []),
            {
              id: `op-act-${actionId}`,
              timeOffset: "you",
              label: target.actionLabel,
              policy: "allow",
              source: node.source,
              isOperator: true,
            },
          ],
        };
      }
      return {
        nodeOverrides: { ...s.nodeOverrides, [target.nodeId]: nextOverride },
        pendingActions: s.pendingActions.map((a) =>
          a.id === actionId ? { ...a, status: "confirmed" } : a,
        ),
        operatorLog: [
          ...s.operatorLog,
          {
            id: actionId,
            nodeId: target.nodeId,
            nodeName: target.nodeName,
            kind: target.kind,
            detail:
              target.kind === "edit-field"
                ? `set ${target.fieldId} to ${target.newValue}`
                : (target.actionLabel ?? target.summary),
            resolvedAs: "operator-handoff",
            timestamp: target.timestamp,
            gateImpact: "none",
          },
        ],
      };
    }),

  cancelOperatorAction: (actionId) =>
    set((s) => ({
      pendingActions: s.pendingActions.map((a) =>
        a.id === actionId ? { ...a, status: "cancelled" } : a,
      ),
    })),
}));

export interface AutoplayScheduler {
  requestFrame: (cb: (now: number) => void) => number;
  cancelFrame: (id: number) => void;
  now: () => number;
}

/**
 * 1x autoplay timeline loop (0:00 -> 1:00 over 60s), pausing at 0:30 failure & 0:50 merge hold.
 * Checks live store state (`playing`, `scenario`, and `playbackSessionId`) plus per-frame token
 * so queued or stale animation-frame callbacks dispatched after Pause or a Pause/Play cycle
 * can never advance time, record gate events, or reschedule themselves.
 */
export function startAutoplayLoop(
  sessionId: number,
  scheduler: AutoplayScheduler = {
    requestFrame: (cb) => requestAnimationFrame(cb),
    cancelFrame: (id) => cancelAnimationFrame(id),
    now: () => performance.now(),
  },
): () => void {
  let active = true;
  let raf = 0;
  let frameSeq = 0;
  let last = scheduler.now();

  const scheduleNext = () => {
    const expectedSeq = ++frameSeq;
    raf = scheduler.requestFrame((now) => step(now, expectedSeq));
  };

  const step = (now: number, expectedSeq: number) => {
    if (!active || expectedSeq !== frameSeq) return;
    const store = useCanvasStore.getState();
    if (!store.playing || store.scenario !== "w1" || store.playbackSessionId !== sessionId) {
      return;
    }

    const dtSec = Math.min(0.1, Math.max(0, (now - last) / 1000));
    last = now;
    const prevT = store.timelineT;
    const nextT = prevT + dtSec;

    const uOv = store.nodeOverrides["extract-umbrella"];
    const umbrellaResolved = Boolean(
      store.forkParam ||
        uOv?.forkedFromCp1 ||
        uOv?.retriedFromCp1 ||
        uOv?.takeoverActive ||
        uOv?.takeoverResolvedAs,
    );
    if (!umbrellaResolved && prevT < UMBRELLA_FAIL_SEC && nextT >= UMBRELLA_FAIL_SEC) {
      store.setTimelineT(UMBRELLA_FAIL_SEC);
      store.setPlaying(false);
      return;
    }

    const mOv = store.nodeOverrides.merge;
    const mergeResolved = Boolean(mOv?.holdResolution || mOv?.takeoverResolvedAs);
    if (!mergeResolved && prevT < MERGE_HOLD_SEC && nextT >= MERGE_HOLD_SEC) {
      store.setTimelineT(MERGE_HOLD_SEC);
      store.setPlaying(false);
      return;
    }

    store.advancePlayback(nextT, umbrellaResolved);
    const afterStore = useCanvasStore.getState();
    if (
      !afterStore.playing ||
      afterStore.scenario !== "w1" ||
      afterStore.playbackSessionId !== sessionId
    ) {
      return;
    }
    if (nextT >= TIMELINE_DURATION_SEC && !hasPendingCeilingGate(afterStore, umbrellaResolved)) {
      afterStore.setPlaying(false);
      return;
    }

    scheduleNext();
  };

  scheduleNext();
  return () => {
    active = false;
    frameSeq += 1;
    scheduler.cancelFrame(raf);
  };
}

export function getActiveSnapshot(): CanvasSnapshot {
  return snapshotFromState(useCanvasStore.getState());
}

function snapshotFromState(s: CanvasStoreState): CanvasSnapshot {
  return buildCanvasSnapshot(
    s.scenario,
    s.timelineT,
    s.nodeOverrides,
    s.savedPositions,
    s.movableLayout,
    s.expandedGroups,
    {
      forkParam: s.forkParam,
      worstCase: s.worstCase,
      groupPositions: s.groupPositions,
      forkGateVerifiedAt: s.forkGateVerifiedAt,
      forkGateVerifiedSeq: s.forkGateVerifiedSeq,
      soylentGateVerifiedAt: s.soylentGateVerifiedAt,
      soylentGateVerifiedSeq: s.soylentGateVerifiedSeq,
      mergeGateVerifiedAt: s.mergeGateVerifiedAt,
      mergeGateVerifiedSeq: s.mergeGateVerifiedSeq,
      finalCheckGateVerifiedAt: s.finalCheckGateVerifiedAt,
      finalCheckGateVerifiedSeq: s.finalCheckGateVerifiedSeq,
      nodeGateVerifiedAt: s.nodeGateVerifiedAt,
      nodeGateVerifiedSeq: s.nodeGateVerifiedSeq,
    },
  );
}

export function nodeSortOrder(nodes: readonly CanvasNode[]): CanvasNode[] {
  return [...nodes].sort(
    (a, b) => a.layer - b.layer || a.row - b.row || a.name.localeCompare(b.name),
  );
}
