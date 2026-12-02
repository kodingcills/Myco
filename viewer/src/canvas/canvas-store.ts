import { create } from "zustand";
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
  MERGE_GATE_SEC,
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
  forkGateVerifiedAt?: number;
  soylentGateVerifiedAt?: number;
  mergeGateVerifiedAt?: number;
  finalCheckGateVerifiedAt?: number;
  nodeGateVerifiedAt: Record<string, number>;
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
  forkGateVerifiedAt: undefined,
  soylentGateVerifiedAt: undefined,
  mergeGateVerifiedAt: undefined,
  finalCheckGateVerifiedAt: undefined,
  nodeGateVerifiedAt: {},
  pendingActions: [],
  operatorLog: [],
  fitRequestCount: 0,
  cameraPanRequest: null,
  replayCount: 0,

  setScenario: (scenario) =>
    set({
      scenario,
      selectedNodeId: undefined,
      selectedByKeyboard: false,
      focusedNodeId: undefined,
      pixelMode: false,
      fitRequestCount: get().fitRequestCount + 1,
    }),
  setWorstCase: (worstCase) =>
    set((s) => ({
      worstCase,
      timelineT: worstCase && s.timelineT < UMBRELLA_FAIL_SEC ? UMBRELLA_FAIL_SEC : s.timelineT,
      playing: worstCase ? false : s.playing,
    })),
  setForkParam: (forkParam) => set({ forkParam }),
  setTimelineT: (t) => set({ timelineT: Math.max(0, Math.min(TIMELINE_DURATION_SEC, t)) }),
  advancePlayback: (t, umbrellaResolved) =>
    set((s) => {
      const timelineT = Math.max(0, Math.min(TIMELINE_DURATION_SEC, t));

      const umbrellaOv = s.nodeOverrides["extract-umbrella"];
      const forkOv = s.nodeOverrides["extract-umbrella-f1"];
      const umbrellaForked = Boolean(s.forkParam || umbrellaOv?.forkedFromCp1);
      const forkGateFires =
        umbrellaForked &&
        !forkOv?.takeoverActive &&
        timelineT >= UMBRELLA_FORK_GATE_SEC &&
        (umbrellaOv?.forkedAt === undefined || timelineT > umbrellaOv.forkedAt) &&
        (forkOv?.takeoverStartedAt === undefined || timelineT > forkOv.takeoverStartedAt) &&
        (forkOv?.takeoverHandedBackAt === undefined || timelineT > forkOv.takeoverHandedBackAt);
      const forkGateVerifiedAt = s.forkGateVerifiedAt ?? (forkGateFires ? timelineT : undefined);

      const soylentOv = s.nodeOverrides["extract-soylent"];
      const soylentGateFires =
        Boolean(soylentOv?.askAnswered) &&
        !soylentOv?.takeoverActive &&
        timelineT >= SOYLENT_GATE_SEC &&
        (soylentOv?.askAnsweredAt === undefined || timelineT > soylentOv.askAnsweredAt) &&
        (soylentOv?.takeoverStartedAt === undefined || timelineT > soylentOv.takeoverStartedAt) &&
        (soylentOv?.takeoverHandedBackAt === undefined ||
          timelineT > soylentOv.takeoverHandedBackAt);
      const soylentGateVerifiedAt =
        s.soylentGateVerifiedAt ?? (soylentGateFires ? timelineT : undefined);

      const merge = s.nodeOverrides.merge;
      const mergeResumed =
        !merge?.takeoverActive &&
        merge?.holdResolution !== "rejected" &&
        (merge?.holdResolution === "approved" || merge?.takeoverResolvedAs === "fixed-it");
      const mergeGateFires =
        umbrellaResolved &&
        mergeResumed &&
        timelineT >= MERGE_GATE_SEC &&
        (merge?.holdResolvedAt === undefined || timelineT > merge.holdResolvedAt) &&
        (merge?.takeoverStartedAt === undefined || timelineT > merge.takeoverStartedAt) &&
        (merge?.takeoverHandedBackAt === undefined || timelineT > merge.takeoverHandedBackAt);
      const mergeGateVerifiedAt = s.mergeGateVerifiedAt ?? (mergeGateFires ? timelineT : undefined);

      // Final-check gate requires merge to have ALREADY been verified on an earlier tick
      // (strictly timelineT > s.mergeGateVerifiedAt) and timelineT >= FINAL_CHECK_GATE_SEC.
      const finalOv = s.nodeOverrides["final-check"];
      const priorMergeGateAt = s.mergeGateVerifiedAt;
      const mergeAlreadyVerified =
        umbrellaResolved &&
        mergeResumed &&
        priorMergeGateAt !== undefined &&
        timelineT >= priorMergeGateAt &&
        (merge?.holdResolvedAt === undefined || priorMergeGateAt > merge.holdResolvedAt) &&
        (merge?.takeoverStartedAt === undefined || priorMergeGateAt > merge.takeoverStartedAt) &&
        (merge?.takeoverHandedBackAt === undefined ||
          priorMergeGateAt > merge.takeoverHandedBackAt) &&
        (merge?.retriedAt === undefined || priorMergeGateAt > merge.retriedAt);
      const finalCheckGateFires =
        mergeAlreadyVerified &&
        !finalOv?.takeoverActive &&
        timelineT >= FINAL_CHECK_GATE_SEC &&
        timelineT > priorMergeGateAt &&
        (finalOv?.takeoverStartedAt === undefined || timelineT > finalOv.takeoverStartedAt) &&
        (finalOv?.takeoverHandedBackAt === undefined || timelineT > finalOv.takeoverHandedBackAt) &&
        (finalOv?.retriedAt === undefined || timelineT > finalOv.retriedAt);
      const finalCheckGateVerifiedAt =
        s.finalCheckGateVerifiedAt ?? (finalCheckGateFires ? timelineT : undefined);

      let nodeGateVerifiedAt = s.nodeGateVerifiedAt;
      const initechOv = s.nodeOverrides["extract-initech"];
      if (
        initechOv?.takeoverResolvedAs === "fixed-it" &&
        !initechOv.takeoverActive &&
        nodeGateVerifiedAt["extract-initech"] === undefined &&
        timelineT >= 41 &&
        (initechOv.takeoverHandedBackAt === undefined || timelineT > initechOv.takeoverHandedBackAt)
      ) {
        nodeGateVerifiedAt = { ...nodeGateVerifiedAt, "extract-initech": timelineT };
      }

      return {
        timelineT,
        forkGateVerifiedAt,
        soylentGateVerifiedAt,
        mergeGateVerifiedAt,
        finalCheckGateVerifiedAt,
        nodeGateVerifiedAt,
      };
    }),
  setPlaying: (playing) => set({ playing }),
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
      forkGateVerifiedAt: undefined,
      soylentGateVerifiedAt: undefined,
      mergeGateVerifiedAt: undefined,
      finalCheckGateVerifiedAt: undefined,
      nodeGateVerifiedAt: {},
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
      const clearedIds = id === "extract-globex" ? [id, "extract-globex-2"] : [id];
      return {
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: { ...prev, retriedFromCp1: true, retriedAt: s.timelineT },
        },
        forkGateVerifiedAt: id === "extract-umbrella-f1" ? undefined : s.forkGateVerifiedAt,
        soylentGateVerifiedAt: id === "extract-soylent" ? undefined : s.soylentGateVerifiedAt,
        mergeGateVerifiedAt: id === "merge" ? undefined : s.mergeGateVerifiedAt,
        finalCheckGateVerifiedAt:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, ...clearedIds),
        playing: id === "extract-umbrella" && s.timelineT === UMBRELLA_FAIL_SEC ? true : s.playing,
      };
    }),
  forkFromCp1: (id) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      const clearedIds = id === "extract-umbrella" ? [id, "extract-umbrella-f1"] : [id];
      return {
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: { ...prev, forkedFromCp1: true, forkedAt: s.timelineT },
        },
        forkGateVerifiedAt: id === "extract-umbrella" ? undefined : s.forkGateVerifiedAt,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, ...clearedIds),
        playing: id === "extract-umbrella" && s.timelineT === UMBRELLA_FAIL_SEC ? true : s.playing,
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
      return {
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: {
            ...prev,
            takeoverActive: true,
            takeoverStartedAt: s.timelineT,
            takeoverResolvedAs: undefined,
            takeoverKeys: prev.takeoverKeys ?? 0,
            takeoverClicks: prev.takeoverClicks ?? 0,
          },
        },
        forkGateVerifiedAt: id === "extract-umbrella-f1" ? undefined : s.forkGateVerifiedAt,
        soylentGateVerifiedAt: id === "extract-soylent" ? undefined : s.soylentGateVerifiedAt,
        mergeGateVerifiedAt: id === "merge" ? undefined : s.mergeGateVerifiedAt,
        finalCheckGateVerifiedAt:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, id),
        playing: id === "extract-umbrella" && s.timelineT === UMBRELLA_FAIL_SEC ? true : s.playing,
      };
    }),
  handBackFixedIt: (id) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      return {
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: {
            ...prev,
            takeoverActive: false,
            takeoverResolvedAs: "fixed-it",
            takeoverHandedBackAt: s.timelineT,
          },
        },
        forkGateVerifiedAt: id === "extract-umbrella-f1" ? undefined : s.forkGateVerifiedAt,
        soylentGateVerifiedAt: id === "extract-soylent" ? undefined : s.soylentGateVerifiedAt,
        mergeGateVerifiedAt: id === "merge" ? undefined : s.mergeGateVerifiedAt,
        finalCheckGateVerifiedAt:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, id),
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
      return {
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: {
            ...prev,
            askAnswered: true,
            askAnsweredAt: s.timelineT,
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
        finalCheckGateVerifiedAt: id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, id),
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
      const nextOv: NodeOverride = {
        ...prev,
        holdResolution: resolution,
        holdResolvedAt: s.timelineT,
      };
      if (resolution === "fixed-it") {
        nextOv.takeoverActive = true;
        nextOv.takeoverStartedAt = s.timelineT;
        nextOv.takeoverResolvedAs = undefined;
        nextOv.takeoverKeys = prev.takeoverKeys ?? 0;
        nextOv.takeoverClicks = prev.takeoverClicks ?? 0;
      } else if (resolution === "rejected") {
        nextOv.takeoverActive = undefined;
        nextOv.takeoverResolvedAs = undefined;
      }
      return {
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: nextOv,
        },
        mergeGateVerifiedAt: id === "merge" ? undefined : s.mergeGateVerifiedAt,
        finalCheckGateVerifiedAt:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, id),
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
      const nextOv: NodeOverride = {
        ...prev,
        holdResolution: undefined,
        holdResolvedAt: undefined,
        takeoverActive: undefined,
        takeoverStartedAt: undefined,
        takeoverResolvedAs: undefined,
        takeoverHandedBackAt: undefined,
        paused: false,
      };
      return {
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: nextOv,
        },
        mergeGateVerifiedAt: id === "merge" ? undefined : s.mergeGateVerifiedAt,
        finalCheckGateVerifiedAt:
          id === "merge" || id === "final-check" ? undefined : s.finalCheckGateVerifiedAt,
        nodeGateVerifiedAt: clearGateEntries(s.nodeGateVerifiedAt, id),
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
          soylentGateVerifiedAt: s.soylentGateVerifiedAt,
          mergeGateVerifiedAt: s.mergeGateVerifiedAt,
          finalCheckGateVerifiedAt: s.finalCheckGateVerifiedAt,
          nodeGateVerifiedAt: s.nodeGateVerifiedAt,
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
          soylentGateVerifiedAt: s.soylentGateVerifiedAt,
          mergeGateVerifiedAt: s.mergeGateVerifiedAt,
          finalCheckGateVerifiedAt: s.finalCheckGateVerifiedAt,
          nodeGateVerifiedAt: s.nodeGateVerifiedAt,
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
              label: `set ${target.fieldId} = ${target.newValue}`,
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
                ? `set ${target.fieldId} = ${target.newValue}`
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

export function getActiveSnapshot(): CanvasSnapshot {
  const s = useCanvasStore.getState();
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
      soylentGateVerifiedAt: s.soylentGateVerifiedAt,
      mergeGateVerifiedAt: s.mergeGateVerifiedAt,
      finalCheckGateVerifiedAt: s.finalCheckGateVerifiedAt,
      nodeGateVerifiedAt: s.nodeGateVerifiedAt,
    },
  );
}

export function nodeSortOrder(nodes: readonly CanvasNode[]): CanvasNode[] {
  return [...nodes].sort(
    (a, b) => a.layer - b.layer || a.row - b.row || a.name.localeCompare(b.name),
  );
}
