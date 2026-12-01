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
import { buildCanvasSnapshot } from "./w1-timeline.ts";

export const LAYOUT_STORAGE_KEY = "myco-canvas-layout-v1";
export const GROUP_ZOOM_THRESHOLD = 0.4;
export const FOCUS_ZOOM_THRESHOLD = 1.5;

export type FocusTab = "decisions" | "tree" | "steer";

interface SavedLayoutPayload {
  movableLayout?: boolean;
  positions?: Record<string, { x: number; y: number; pinned?: boolean }>;
}

function loadSavedLayout(): SavedLayoutPayload {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedLayoutPayload;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function persistSavedLayout(
  movableLayout: boolean,
  positions: Record<string, { x: number; y: number; pinned?: boolean }>,
) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ movableLayout, positions }));
  } catch {
    // Ignore storage quota / privacy mode refusals.
  }
}

export function deriveZoomLevel(
  zoom: number,
  visibleNodeCount: number,
  focusedNodeId?: string,
): ZoomLevel {
  if (focusedNodeId || zoom >= FOCUS_ZOOM_THRESHOLD) return "focus";
  if (zoom < GROUP_ZOOM_THRESHOLD || visibleNodeCount > 12) return "group";
  return "card";
}

export interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CanvasStoreState {
  scenario: CanvasScenario;
  timelineT: number;
  playing: boolean;
  previewsEnabled: boolean;
  movableLayout: boolean;
  savedPositions: Record<string, { x: number; y: number; pinned?: boolean }>;
  expandedGroups: Record<string, boolean>;
  selectedNodeId?: string;
  focusedNodeId?: string;
  focusOriginRect: RectBox | null;
  focusInstant: boolean;
  pixelMode: boolean;
  followRun: boolean;
  commandMenuOpen: boolean;
  shortcutsOpen: boolean;
  focusTab: FocusTab;
  zoomPercent: number;
  zoomLevel: ZoomLevel;
  activeStreamCount: number;
  nodeOverrides: Record<string, NodeOverride>;
  pendingActions: PendingOperatorAction[];
  operatorLog: OperatorActLog[];
  fitRequestCount: number;

  setScenario(scenario: CanvasScenario): void;
  setTimelineT(t: number): void;
  setPlaying(playing: boolean): void;
  setPreviewsEnabled(enabled: boolean): void;
  setMovableLayout(enabled: boolean): void;
  setNodePosition(id: string, x: number, y: number, pinned?: boolean): void;
  togglePinNode(id: string, currentX: number, currentY: number): void;
  resetLayout(): void;
  toggleGroupExpanded(groupId: string): void;
  selectNode(id?: string): void;
  openFocus(
    id: string,
    opts?: { instant?: boolean; originRect?: RectBox | null; tab?: FocusTab },
  ): void;
  closeFocus(instant?: boolean): void;
  setPixelMode(enabled: boolean): void;
  setFollowRun(enabled: boolean): void;
  setCommandMenuOpen(open: boolean): void;
  setShortcutsOpen(open: boolean): void;
  setFocusTab(tab: FocusTab): void;
  setZoomMetrics(zoomPercent: number, zoomLevel: ZoomLevel, activeStreamCount: number): void;
  requestFit(): void;

  togglePauseNode(id: string): void;
  retryFromCp1(id: string): void;
  forkFromCp1(id: string): void;
  takeOverNode(id: string): void;
  handBackFixedIt(id: string): void;
  recordOperatorInput(id: string, kind: "key" | "click"): void;
  resolveHold(id: string, resolution: "approved" | "rejected" | "fixed-it"): void;
  pinElement(nodeId: string, elementId: string, label: string, value: string): void;

  proposeFieldEdit(nodeId: string, nodeName: string, fieldId: string, newValue: string): void;
  proposeInjectAction(nodeId: string, nodeName: string, actionLabel: string): void;
  confirmOperatorAction(actionId: string): void;
  cancelOperatorAction(actionId: string): void;
}

const initialLayout = loadSavedLayout();

export const useCanvasStore = create<CanvasStoreState>((set, get) => ({
  scenario: "w1",
  timelineT: 68,
  playing: false,
  previewsEnabled: false,
  movableLayout: initialLayout.movableLayout ?? false,
  savedPositions: initialLayout.positions ?? {},
  expandedGroups: {},
  selectedNodeId: "extract-umbrella",
  focusedNodeId: undefined,
  focusOriginRect: null,
  focusInstant: false,
  pixelMode: false,
  followRun: false,
  commandMenuOpen: false,
  shortcutsOpen: false,
  focusTab: "decisions",
  zoomPercent: 95,
  zoomLevel: "card",
  activeStreamCount: 0,
  nodeOverrides: {},
  pendingActions: [],
  operatorLog: [],
  fitRequestCount: 0,

  setScenario: (scenario) =>
    set({
      scenario,
      selectedNodeId: scenario === "scale" ? "scale-ext-049" : "extract-umbrella",
      focusedNodeId: undefined,
      pixelMode: false,
      fitRequestCount: get().fitRequestCount + 1,
    }),
  setTimelineT: (t) => set({ timelineT: Math.max(0, Math.min(100, t)) }),
  setPlaying: (playing) => set({ playing }),
  setPreviewsEnabled: (previewsEnabled) => set({ previewsEnabled }),
  setMovableLayout: (movableLayout) => {
    persistSavedLayout(movableLayout, get().savedPositions);
    set({ movableLayout });
  },
  setNodePosition: (id, x, y, pinned = true) => {
    const next = { ...get().savedPositions, [id]: { x: Math.round(x), y: Math.round(y), pinned } };
    persistSavedLayout(get().movableLayout, next);
    set({ savedPositions: next });
  },
  togglePinNode: (id, currentX, currentY) => {
    const existing = get().savedPositions[id];
    const next = { ...get().savedPositions };
    if (existing?.pinned) {
      delete next[id];
    } else {
      next[id] = { x: Math.round(currentX), y: Math.round(currentY), pinned: true };
    }
    const movableLayout = true;
    persistSavedLayout(movableLayout, next);
    set({ movableLayout, savedPositions: next });
  },
  resetLayout: () => {
    persistSavedLayout(get().movableLayout, {});
    set({ savedPositions: {}, fitRequestCount: get().fitRequestCount + 1 });
  },
  toggleGroupExpanded: (groupId) =>
    set((s) => ({
      expandedGroups: { ...s.expandedGroups, [groupId]: !s.expandedGroups[groupId] },
    })),
  selectNode: (selectedNodeId) => set({ selectedNodeId }),
  openFocus: (id, opts) =>
    set({
      selectedNodeId: id,
      focusedNodeId: id,
      focusOriginRect: opts?.originRect ?? null,
      focusInstant: opts?.instant ?? false,
      focusTab: opts?.tab ?? "decisions",
      pixelMode: false,
    }),
  closeFocus: (instant = false) =>
    set({
      focusedNodeId: undefined,
      pixelMode: false,
      focusInstant: instant,
    }),
  setPixelMode: (pixelMode) => set({ pixelMode }),
  setFollowRun: (followRun) => set({ followRun }),
  setCommandMenuOpen: (commandMenuOpen) => set({ commandMenuOpen }),
  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
  setFocusTab: (focusTab) => set({ focusTab }),
  setZoomMetrics: (zoomPercent, zoomLevel, activeStreamCount) =>
    set((s) =>
      s.zoomPercent === zoomPercent &&
      s.zoomLevel === zoomLevel &&
      s.activeStreamCount === activeStreamCount
        ? s
        : { zoomPercent, zoomLevel, activeStreamCount },
    ),
  requestFit: () => set((s) => ({ fitRequestCount: s.fitRequestCount + 1 })),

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
      return {
        nodeOverrides: { ...s.nodeOverrides, [id]: { ...prev, retriedFromCp1: true } },
      };
    }),
  forkFromCp1: (id) =>
    set((s) => {
      const prev = s.nodeOverrides[id] ?? {};
      return {
        nodeOverrides: { ...s.nodeOverrides, [id]: { ...prev, forkedFromCp1: true } },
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
            takeoverResolvedAs: undefined,
            takeoverKeys: prev.takeoverKeys ?? 0,
            takeoverClicks: prev.takeoverClicks ?? 0,
          },
        },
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
          },
        },
        operatorLog: [
          ...s.operatorLog,
          {
            id: `op-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            nodeId: id,
            nodeName: id,
            kind: "takeover-handback",
            detail: `keys: ${prev.takeoverKeys ?? 4}, clicks: ${prev.takeoverClicks ?? 2}`,
            resolvedAs: "fixed-it",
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
      return {
        nodeOverrides: {
          ...s.nodeOverrides,
          [id]: { ...prev, holdResolution: resolution },
        },
        operatorLog: [
          ...s.operatorLog,
          {
            id: `op-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            nodeId: id,
            nodeName: id,
            kind: "hold-resolve",
            detail: `operator:${resolution}`,
            resolvedAs: resolution,
            timestamp: new Date().toISOString().slice(11, 19),
            gateImpact: "none",
          },
        ],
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
        ...s.pendingActions,
        {
          id: `steer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          nodeId,
          nodeName,
          kind: "edit-field",
          summary: `set ${fieldId} = ${newValue}`,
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
          summary: actionLabel,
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
      );
      const node = snap.nodes.find((n) => n.id === target.nodeId);
      if (!node) return s;
      const prev = s.nodeOverrides[target.nodeId] ?? {};
      let nextOverride = { ...prev };
      if (target.kind === "edit-field" && target.fieldId && target.newValue !== undefined) {
        const fields = (prev.pinnedFields ?? node.pinnedFields).map((f) =>
          f.id === target.fieldId ? { ...f, value: target.newValue! } : f,
        );
        nextOverride = {
          ...nextOverride,
          pinnedFields: fields,
          extraActions: [
            ...(prev.extraActions ?? []),
            {
              id: `op-act-${actionId}`,
              timeOffset: "operator",
              label: `operator: set ${target.fieldId} = ${target.newValue}`,
              policy: "allow",
              source: node.source,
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
              timeOffset: "operator",
              label: `operator: ${target.actionLabel}`,
              policy: "allow",
              source: node.source,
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
            detail: target.summary,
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
  );
}

export function nodeSortOrder(nodes: readonly CanvasNode[]): CanvasNode[] {
  return [...nodes].sort(
    (a, b) => a.layer - b.layer || a.row - b.row || a.name.localeCompare(b.name),
  );
}
