import { Popover } from "@base-ui/react/popover";
import { Command, LocateFixed, Pause, Play, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type CameraState,
  computeDefaultCardCamera,
  computeFitCamera,
  nodeDimensions,
  renderCanvasWorld,
  type ScreenBox,
} from "../../canvas/canvas-renderer.ts";
import { nodeSortOrder, useCanvasStore } from "../../canvas/canvas-store.ts";
import { MockStreamPool } from "../../canvas/mock-streams.ts";
import type { CanvasNode, NodeStatus, ZoomLevel } from "../../canvas/types.ts";
import { buildCanvasSnapshot } from "../../canvas/w1-timeline.ts";
import { CanvasCommandMenu } from "./CanvasCommandMenu.tsx";
import { CanvasFocusView } from "./CanvasFocusView.tsx";
import { CanvasNodeOverlay } from "./CanvasNodeOverlay.tsx";

const CANVAS_SHORTCUTS = [
  ["⌘K", "Open command menu"],
  ["J / K", "Next / previous node"],
  ["Enter", "Focus selected node (or expand group)"],
  ["Esc", "Step out / close menu / clear selection"],
  ["F", "Follow active run (panning breaks follow)"],
  ["0", "Fit graph in view"],
  ["P", "Pin / unpin selected node position"],
  ["T / ⌘⇧T", "Take over / hand back (fixed-it)"],
  ["+ / −", "Zoom in / out"],
  ["?", "Show shortcuts"],
] as const;

type DragSession =
  | { kind: "pan"; startX: number; startY: number; panX: number; panY: number }
  | { kind: "node"; id: string; startX: number; startY: number; nodeX: number; nodeY: number };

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
      };
      setCamera: (panX: number, panY: number, zoom: number) => void;
      drainFrameTimes: () => number[];
    };
  }
}

export function CanvasApp() {
  const scenario = useCanvasStore((s) => s.scenario);
  const timelineT = useCanvasStore((s) => s.timelineT);
  const playing = useCanvasStore((s) => s.playing);
  const previewsEnabled = useCanvasStore((s) => s.previewsEnabled);
  const movableLayout = useCanvasStore((s) => s.movableLayout);
  const savedPositions = useCanvasStore((s) => s.savedPositions);
  const expandedGroups = useCanvasStore((s) => s.expandedGroups);
  const selectedNodeId = useCanvasStore((s) => s.selectedNodeId);
  const focusedNodeId = useCanvasStore((s) => s.focusedNodeId);
  const followRun = useCanvasStore((s) => s.followRun);
  const shortcutsOpen = useCanvasStore((s) => s.shortcutsOpen);
  const zoomPercent = useCanvasStore((s) => s.zoomPercent);
  const zoomLevel = useCanvasStore((s) => s.zoomLevel);
  const activeStreamCount = useCanvasStore((s) => s.activeStreamCount);
  const nodeOverrides = useCanvasStore((s) => s.nodeOverrides);
  const pendingActions = useCanvasStore((s) => s.pendingActions);
  const fitRequestCount = useCanvasStore((s) => s.fitRequestCount);

  const snapshot = useMemo(
    () =>
      buildCanvasSnapshot(
        scenario,
        timelineT,
        nodeOverrides,
        savedPositions,
        movableLayout,
        expandedGroups,
      ),
    [scenario, timelineT, nodeOverrides, savedPositions, movableLayout, expandedGroups],
  );

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cameraRef = useRef<CameraState>({ panX: 60, panY: 40, zoom: 0.88 });
  const streamPoolRef = useRef<MockStreamPool | null>(null);
  if (!streamPoolRef.current) streamPoolRef.current = new MockStreamPool();

  const hitBoxesRef = useRef<ScreenBox[]>([]);
  const lastRenderMetricsRef = useRef<{
    zoomLevel: ZoomLevel;
    zoomPercent: number;
    activeStreamCount: number;
    visibleNodeCount: number;
  }>({
    zoomLevel: "card",
    zoomPercent: 88,
    activeStreamCount: 0,
    visibleNodeCount: 0,
  });

  const [hoveredNodeId, setHoveredNodeId] = useState<string>();
  const [isDragging, setIsDragging] = useState(false);
  const [stageSize, setStageSize] = useState({ width: 1440, height: 760 });
  const [selectedBox, setSelectedBox] = useState<ScreenBox>();
  const dragRef = useRef<DragSession | null>(null);
  const syncTimerRef = useRef<number | undefined>(undefined);
  const zoomReadoutRef = useRef<HTMLSpanElement>(null);

  const verifiedTransitionsRef = useRef(new Map<string, number>());
  const forkTransitionsRef = useRef(new Map<string, number>());
  const prevStatusRef = useRef(new Map<string, NodeStatus>());
  const prevEdgesRef = useRef(new Set<string>());
  const initializedCameraRef = useRef(false);
  const frameTimesRef = useRef<number[]>([]);

  // Track newly verified nodes (240ms settle once) and newly added fork edges (200ms draw).
  useEffect(() => {
    const now = performance.now();
    for (const node of snapshot.nodes) {
      const prev = prevStatusRef.current.get(node.id);
      if (prev && prev !== "verified" && node.status === "verified") {
        verifiedTransitionsRef.current.set(node.id, now);
      }
      prevStatusRef.current.set(node.id, node.status);
    }
    for (const edge of snapshot.edges) {
      if (edge.kind === "fork" && !prevEdgesRef.current.has(edge.id)) {
        forkTransitionsRef.current.set(edge.id, now);
      }
      prevEdgesRef.current.add(edge.id);
    }
  }, [snapshot]);

  // Measure canvas stage size.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };
    const observer = new ResizeObserver(update);
    observer.observe(el);
    update();
    return () => observer.disconnect();
  }, []);

  // Initialize default Card camera on first mount or explicit fit/scenario switch.
  useEffect(() => {
    if (!stageSize.width || !stageSize.height) return;
    if (!initializedCameraRef.current) {
      initializedCameraRef.current = true;
      cameraRef.current = computeDefaultCardCamera(snapshot, stageSize.width, stageSize.height);
    }
  }, [snapshot, stageSize.width, stageSize.height]);

  useEffect(() => {
    if (fitRequestCount === 0 || !stageSize.width || !stageSize.height) return;
    cameraRef.current =
      scenario === "scale"
        ? computeFitCamera(snapshot, stageSize.width, stageSize.height, true)
        : computeDefaultCardCamera(snapshot, stageSize.width, stageSize.height);
  }, [fitRequestCount, scenario, snapshot, stageSize.width, stageSize.height]);

  // Scripted timeline playback loop.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(100, now - last);
      last = now;
      const store = useCanvasStore.getState();
      const next = store.timelineT + (dt / 1000) * 6;
      if (next >= 100) {
        store.setTimelineT(100);
        store.setPlaying(false);
      } else {
        store.setTimelineT(next);
        raf = requestAnimationFrame(step);
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // Follow run centers on the active running/hold/failed node when followRun is enabled.
  useEffect(() => {
    if (!followRun || focusedNodeId) return;
    const target =
      snapshot.nodes.find(
        (n) => n.status === "hold" || n.status === "failed" || n.status === "takeover",
      ) ?? snapshot.nodes.find((n) => n.status === "running");
    if (!target) return;
    const { w, h } = nodeDimensions(target);
    const zoom = Math.max(0.75, cameraRef.current.zoom);
    cameraRef.current = {
      zoom,
      panX: stageSize.width / 2 - (target.x + w / 2) * zoom,
      panY: stageSize.height / 2 - (target.y + h / 2) * zoom,
    };
  }, [followRun, focusedNodeId, snapshot, stageSize.width, stageSize.height]);

  const scheduleOverlayAndMetricsSync = useCallback(() => {
    if (syncTimerRef.current !== undefined) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = undefined;
      const m = lastRenderMetricsRef.current;
      useCanvasStore.getState().setZoomMetrics(m.zoomPercent, m.zoomLevel, m.activeStreamCount);
      const selId = useCanvasStore.getState().selectedNodeId;
      const box = selId ? hitBoxesRef.current.find((b) => b.id === selId) : undefined;
      setSelectedBox(box);
    }, 90);
  }, []);

  // Main Canvas 2D render loop (zero React state churn during pan/zoom).
  useEffect(() => {
    let raf = 0;
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const frame = (now: number) => {
      const canvas = canvasRef.current;
      if (canvas && stageSize.width > 0 && stageSize.height > 0) {
        const dpr = window.devicePixelRatio || 1;
        const targetW = Math.round(stageSize.width * dpr);
        const targetH = Math.round(stageSize.height * dpr);
        if (canvas.width !== targetW) canvas.width = targetW;
        if (canvas.height !== targetH) canvas.height = targetH;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          const t0 = performance.now();
          const out = renderCanvasWorld({
            ctx,
            width: stageSize.width,
            height: stageSize.height,
            dpr,
            snapshot,
            camera: cameraRef.current,
            selectedNodeId,
            hoveredNodeId,
            focusedNodeId,
            previewsEnabled,
            nowMs: now,
            reducedMotion,
            streamPool: streamPoolRef.current!,
            verifiedTransitions: verifiedTransitionsRef.current,
            forkTransitions: forkTransitionsRef.current,
          });
          const frameMs = performance.now() - t0;
          frameTimesRef.current.push(frameMs);
          if (frameTimesRef.current.length > 1200) frameTimesRef.current.shift();
          hitBoxesRef.current = out.hitBoxes;
          const prev = lastRenderMetricsRef.current;
          lastRenderMetricsRef.current = {
            zoomLevel: out.zoomLevel,
            zoomPercent: out.zoomPercent,
            activeStreamCount: out.activeStreamIds.length,
            visibleNodeCount: out.visibleNodeIds.size,
          };
          if (zoomReadoutRef.current) {
            zoomReadoutRef.current.textContent = `${out.zoomPercent}% (${out.zoomLevel})`;
          }
          if (
            prev.zoomLevel !== out.zoomLevel ||
            prev.activeStreamCount !== out.activeStreamIds.length
          ) {
            useCanvasStore
              .getState()
              .setZoomMetrics(out.zoomPercent, out.zoomLevel, out.activeStreamIds.length);
          }
          if (!dragRef.current) {
            const box = selectedNodeId
              ? out.hitBoxes.find((b) => b.id === selectedNodeId)
              : undefined;
            setSelectedBox((current) => {
              if (
                current?.id === box?.id &&
                current?.x === box?.x &&
                current?.y === box?.y &&
                current?.w === box?.w &&
                current?.h === box?.h
              ) {
                return current;
              }
              return box;
            });
          }
        }
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [snapshot, stageSize, selectedNodeId, hoveredNodeId, focusedNodeId, previewsEnabled]);

  // Expose deterministic inspection/perf hook on window.
  useEffect(() => {
    window.__MYCO_CANVAS__ = {
      getState: () => ({
        ...lastRenderMetricsRef.current,
        nodeCount: snapshot.nodes.length,
        panX: cameraRef.current.panX,
        panY: cameraRef.current.panY,
        zoom: cameraRef.current.zoom,
      }),
      setCamera: (panX: number, panY: number, zoom: number) => {
        cameraRef.current = { panX, panY, zoom };
      },
      drainFrameTimes: () => {
        const copy = frameTimesRef.current.slice();
        frameTimesRef.current.length = 0;
        return copy;
      },
    };
    return () => {
      delete window.__MYCO_CANVAS__;
    };
  }, [snapshot.nodes.length]);

  const zoomAt = useCallback(
    (factor: number, clientX?: number, clientY?: number, triggerFocus = true) => {
      const rect = stageRef.current?.getBoundingClientRect();
      const cx = clientX !== undefined && rect ? clientX - rect.left : stageSize.width / 2;
      const cy = clientY !== undefined && rect ? clientY - rect.top : stageSize.height / 2;
      const cur = cameraRef.current;
      const nextZoom = Math.max(0.14, Math.min(2.2, cur.zoom * factor));
      const worldX = (cx - cur.panX) / cur.zoom;
      const worldY = (cy - cur.panY) / cur.zoom;
      cameraRef.current = {
        zoom: nextZoom,
        panX: cx - worldX * nextZoom,
        panY: cy - worldY * nextZoom,
      };
      useCanvasStore.getState().setFollowRun(false);
      if (triggerFocus && nextZoom >= 1.5 && !useCanvasStore.getState().focusedNodeId) {
        const sel = useCanvasStore.getState().selectedNodeId ?? snapshot.nodes[0]?.id;
        if (sel) useCanvasStore.getState().openFocus(sel, { instant: true });
      }
      scheduleOverlayAndMetricsSync();
    },
    [stageSize.width, stageSize.height, snapshot.nodes, scheduleOverlayAndMetricsSync],
  );

  const applyNamedZoomLevel = useCallback(
    (level: "group" | "card" | "fit") => {
      const store = useCanvasStore.getState();
      if (store.focusedNodeId) store.closeFocus(true);
      if (level === "group") {
        // Ensure extract group is collapsed and camera centers the full lineage at <=39% zoom.
        if (store.expandedGroups["group-extract"]) store.toggleGroupExpanded("group-extract");
        cameraRef.current = computeFitCamera(
          snapshot,
          stageSize.width,
          stageSize.height,
          true,
          0.39,
        );
      } else if (level === "card") {
        cameraRef.current = computeDefaultCardCamera(snapshot, stageSize.width, stageSize.height);
      } else {
        cameraRef.current = computeFitCamera(snapshot, stageSize.width, stageSize.height, false);
      }
      scheduleOverlayAndMetricsSync();
    },
    [snapshot, stageSize.width, stageSize.height, scheduleOverlayAndMetricsSync],
  );

  // Wheel pan & pinch/wheel zoom (passive: false to prevent browser scroll/zoom).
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
        const cur = cameraRef.current;
        cameraRef.current = {
          ...cur,
          panX: cur.panX - event.deltaX,
          panY: cur.panY - event.deltaY,
        };
        useCanvasStore.getState().setFollowRun(false);
        scheduleOverlayAndMetricsSync();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt, scheduleOverlayAndMetricsSync]);

  // Global keyboard handler (0 ms transitions, never animate keyboard actions).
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

      if (mod && event.shiftKey && key === "t") {
        event.preventDefault();
        const targetId = store.focusedNodeId ?? store.selectedNodeId;
        if (targetId) {
          const n = snapshot.nodes.find((item) => item.id === targetId);
          if (n?.status === "takeover" || n?.takeover?.active) store.handBackFixedIt(targetId);
          else store.takeOverNode(targetId);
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
          store.closeFocus(true);
          if (cameraRef.current.zoom >= 1.5) {
            cameraRef.current = { ...cameraRef.current, zoom: 1.0 };
          }
          requestAnimationFrame(() => stageRef.current?.focus({ preventScroll: true }));
        } else {
          store.selectNode(undefined);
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
          store.selectNode(nextNode.id);
          // Pan gently in 0ms if node is outside current viewport
          const cur = cameraRef.current;
          const sx = nextNode.x * cur.zoom + cur.panX;
          const sy = nextNode.y * cur.zoom + cur.panY;
          if (sx < 24 || sx > stageSize.width - 280 || sy < 24 || sy > stageSize.height - 160) {
            const { w, h } = nodeDimensions(nextNode);
            cameraRef.current = {
              ...cur,
              panX: stageSize.width / 2 - (nextNode.x + w / 2) * cur.zoom,
              panY: stageSize.height / 2 - (nextNode.y + h / 2) * cur.zoom,
            };
          }
        }
        return;
      }

      if (event.key === "Enter" && !store.focusedNodeId) {
        const targetEl = event.target;
        // Let buttons/links handle their own Enter key.
        if (targetEl instanceof HTMLElement && targetEl.matches("button, a, input")) return;
        event.preventDefault();
        if (
          lastRenderMetricsRef.current.zoomLevel === "group" &&
          !expandedGroups["group-extract"]
        ) {
          store.toggleGroupExpanded("group-extract");
          cameraRef.current = computeDefaultCardCamera(snapshot, stageSize.width, stageSize.height);
          return;
        }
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
        if (node) store.togglePinNode(node.id, node.x, node.y);
        return;
      }

      if (key === "t") {
        event.preventDefault();
        const targetId = store.focusedNodeId ?? store.selectedNodeId;
        if (targetId) {
          const n = snapshot.nodes.find((item) => item.id === targetId);
          if (n?.status === "takeover" || n?.takeover?.active) store.handBackFixedIt(targetId);
          else store.takeOverNode(targetId);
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
  }, [snapshot, expandedGroups, stageSize.width, stageSize.height, applyNamedZoomLevel, zoomAt]);

  const focusedNode = focusedNodeId
    ? snapshot.nodes.find((n) => n.id === focusedNodeId)
    : undefined;
  const selectedNode =
    !focusedNode && zoomLevel === "card" && selectedNodeId
      ? snapshot.nodes.find((n) => n.id === selectedNodeId)
      : undefined;

  const pendingOperator = pendingActions.filter((a) => a.status === "pending");
  const needsYouNodes = snapshot.needsYouNodeIds
    .map((id) => snapshot.nodes.find((n) => n.id === id))
    .filter((n): n is CanvasNode => Boolean(n));
  const needsYouCount = needsYouNodes.length + pendingOperator.length;
  const pinnedCount = Object.values(savedPositions).filter((p) => p.pinned).length;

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
      <header data-canvas-header>
        <div className="min-w-0 flex items-center gap-2">
          <a href="#/" className="type-body-strong text-text-primary shrink-0">
            myco
          </a>
          <span
            data-example-badge
            className="type-data-small px-1 py-0.5 rounded-control bg-bg-surface3 border border-border-strong text-text-primary shrink-0"
            title="Simulated prototype data — never R1 or gate evidence"
          >
            EXAMPLE DATA
          </span>
          <h1
            className="type-run-title text-text-primary truncate min-w-0"
            title={snapshot.runTitle}
          >
            {snapshot.runTitle}
          </h1>
          {snapshot.assisted && (
            <span
              data-assisted-badge
              className="type-data-small px-1 py-0.5 rounded-control bg-bg-surface3 border border-border-strong text-text-primary shrink-0"
            >
              ASSISTED
            </span>
          )}
        </div>

        <div className="grow" />

        <div className="flex items-center gap-1 shrink-0">
          <fieldset aria-label="Scenario" className="flex items-center gap-1">
            <button
              type="button"
              data-canvas-btn
              aria-pressed={scenario === "w1"}
              className="type-small"
              onClick={() => useCanvasStore.getState().setScenario("w1")}
            >
              W1 · 12
            </button>
            <button
              type="button"
              data-canvas-btn
              aria-pressed={scenario === "scale"}
              className="type-small"
              onClick={() => useCanvasStore.getState().setScenario("scale")}
            >
              Scale · 100
            </button>
          </fieldset>

          <button
            type="button"
            data-canvas-btn
            aria-pressed={previewsEnabled}
            className="type-small"
            onClick={() => useCanvasStore.getState().setPreviewsEnabled(!previewsEnabled)}
          >
            Previews
          </button>

          <button
            type="button"
            data-canvas-btn
            aria-pressed={movableLayout}
            className="type-small"
            onClick={() => useCanvasStore.getState().setMovableLayout(!movableLayout)}
            title="Allow dragging and pinning node positions (persists in localStorage)"
          >
            Movable
          </button>

          {movableLayout && pinnedCount > 0 && (
            <button
              type="button"
              data-canvas-btn
              data-ghost="true"
              className="type-small"
              aria-label="Reset layout"
              onClick={() => useCanvasStore.getState().resetLayout()}
            >
              <RotateCcw aria-hidden="true" />
              Reset
            </button>
          )}

          <button
            type="button"
            data-canvas-btn
            aria-pressed={followRun}
            className="type-small"
            onClick={() => useCanvasStore.getState().setFollowRun(!followRun)}
          >
            <LocateFixed aria-hidden="true" />
            Follow
          </button>

          <div className="flex items-center gap-1 px-2 py-0.5 rounded-control bg-bg-surface2 border border-border-default">
            <button
              type="button"
              data-canvas-btn
              data-ghost="true"
              aria-label={playing ? "Pause demo timeline" : "Play demo timeline"}
              onClick={() => useCanvasStore.getState().setPlaying(!playing)}
            >
              {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
            </button>
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(timelineT)}
              aria-label="Demo timeline scrubber"
              onChange={(event) => {
                useCanvasStore.getState().setPlaying(false);
                useCanvasStore.getState().setTimelineT(Number(event.target.value));
              }}
              data-canvas-scrub
            />
            <span className="type-data-small text-text-secondary w-12 text-right">
              {Math.round(timelineT)}%
            </span>
          </div>

          <button
            type="button"
            data-canvas-btn
            className="type-small"
            onClick={() => useCanvasStore.getState().setCommandMenuOpen(true)}
          >
            <Command aria-hidden="true" />
            <span data-kbd>⌘K</span>
          </button>

          <Popover.Root
            open={shortcutsOpen}
            onOpenChange={(open) => useCanvasStore.getState().setShortcutsOpen(open)}
          >
            <Popover.Trigger data-canvas-btn aria-label="Canvas shortcuts">
              ?
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner align="end">
                <Popover.Popup data-popup data-canvas-sheet className="p-3">
                  <Popover.Title className="type-title mb-2">Canvas shortcuts</Popover.Title>
                  <dl data-shortcuts>
                    {CANVAS_SHORTCUTS.map(([k, desc]) => (
                      <div key={k}>
                        <dt className="type-data-small">{k}</dt>
                        <dd className="type-small">{desc}</dd>
                      </div>
                    ))}
                  </dl>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        </div>
      </header>

      {needsYouCount > 0 && (
        <section data-canvas-needs-you aria-label="Needs you">
          <span className="type-micro text-verdict-recovered-fg shrink-0">
            Needs you ({needsYouCount})
          </span>
          {needsYouNodes.map((node) => (
            <div
              key={node.id}
              className="flex items-center gap-2 max-w-full min-w-0 px-2 py-1 rounded-control bg-bg-surface2 border border-border-default"
            >
              <span className="type-body-strong text-text-primary shrink-0">{node.name}</span>
              <span
                className="type-data-small text-text-secondary truncate min-w-0"
                title={
                  node.hold
                    ? `hold · ${node.hold.irreversibleClass} ${node.hold.target}`
                    : `asks · ${node.asksReason}`
                }
              >
                {node.hold
                  ? `hold · ${node.hold.irreversibleClass} ${node.hold.target}`
                  : `asks · ${node.asksReason}`}
              </span>
              {node.hold ? (
                <>
                  <button
                    type="button"
                    data-canvas-btn
                    className="type-small"
                    onClick={() => useCanvasStore.getState().resolveHold(node.id, "approved")}
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    data-canvas-btn
                    className="type-small"
                    onClick={() => useCanvasStore.getState().resolveHold(node.id, "rejected")}
                  >
                    Reject
                  </button>
                  <button
                    type="button"
                    data-canvas-btn
                    className="type-small"
                    onClick={() => useCanvasStore.getState().resolveHold(node.id, "fixed-it")}
                  >
                    I'll do it
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    data-canvas-btn
                    className="type-small"
                    onClick={() => useCanvasStore.getState().openFocus(node.id, { instant: true })}
                  >
                    Focus
                  </button>
                  <button
                    type="button"
                    data-canvas-btn
                    className="type-small"
                    onClick={() => useCanvasStore.getState().takeOverNode(node.id)}
                  >
                    Take over
                  </button>
                </>
              )}
            </div>
          ))}

          {pendingOperator.map((act) => (
            <div
              key={act.id}
              className="flex items-center gap-2 px-2 py-1 rounded-control bg-bg-surface3 border border-border-strong"
            >
              <span className="type-data-small text-text-primary">
                operator hold · {act.nodeName}: {act.summary}
              </span>
              <button
                type="button"
                data-canvas-btn
                className="type-small"
                onClick={() => useCanvasStore.getState().confirmOperatorAction(act.id)}
              >
                Confirm handoff
              </button>
              <button
                type="button"
                data-canvas-btn
                data-ghost="true"
                className="type-small"
                onClick={() => useCanvasStore.getState().cancelOperatorAction(act.id)}
              >
                Cancel
              </button>
            </div>
          ))}
        </section>
      )}

      <main
        ref={stageRef}
        data-canvas-stage
        // biome-ignore lint/a11y/noNoninteractiveTabindex: interactive canvas stage receives keyboard focus for J/K/Enter navigation
        tabIndex={0}
        aria-label="S3 Run canvas"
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
              useCanvasStore.getState().toggleGroupExpanded(hit.id);
              cameraRef.current = computeDefaultCardCamera(
                snapshot,
                stageSize.width,
                stageSize.height,
              );
              scheduleOverlayAndMetricsSync();
              return;
            }
            if (hit && hit.kind === "node") {
              useCanvasStore.getState().selectNode(hit.id);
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
            };
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (drag) {
              if (drag.kind === "pan") {
                useCanvasStore.getState().setFollowRun(false);
                cameraRef.current = {
                  ...cameraRef.current,
                  panX: drag.panX + (event.clientX - drag.startX),
                  panY: drag.panY + (event.clientY - drag.startY),
                };
              } else {
                const z = cameraRef.current.zoom;
                useCanvasStore
                  .getState()
                  .setNodePosition(
                    drag.id,
                    drag.nodeX + (event.clientX - drag.startX) / z,
                    drag.nodeY + (event.clientY - drag.startY) / z,
                    true,
                  );
              }
              return;
            }
            const hit = hitTest(event.clientX, event.clientY);
            setHoveredNodeId(hit?.kind === "node" ? hit.id : undefined);
          }}
          onPointerUp={(event) => {
            if (dragRef.current) {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
              dragRef.current = null;
              setIsDragging(false);
              scheduleOverlayAndMetricsSync();
            }
          }}
          onDoubleClick={(event) => {
            const hit = hitTest(event.clientX, event.clientY);
            if (hit && hit.kind === "node") {
              useCanvasStore.getState().openFocus(hit.id, {
                originRect: { left: hit.x, top: hit.y, width: hit.w, height: hit.h },
              });
            }
          }}
        />

        {selectedNode && !isDragging && <CanvasNodeOverlay node={selectedNode} box={selectedBox} />}

        {focusedNode && (
          <>
            <div data-canvas-focus-backdrop aria-hidden="true" />
            <CanvasFocusView node={focusedNode} />
          </>
        )}
      </main>

      <footer data-canvas-status>
        <div className="flex items-center gap-3 type-data-small text-text-secondary">
          <span>nodes {snapshot.nodes.length}</span>
          <span>live {activeStreamCount}/12</span>
          <span>needs-you {needsYouCount}</span>
          <span>
            zoom{" "}
            <span ref={zoomReadoutRef}>
              {zoomPercent}% ({zoomLevel})
            </span>
          </span>
          <span>layout {movableLayout ? `movable (${pinnedCount} pinned)` : "computed"}</span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              data-canvas-btn
              data-ghost="true"
              className="type-data-small"
              onClick={() => applyNamedZoomLevel("group")}
            >
              Group
            </button>
            <button
              type="button"
              data-canvas-btn
              data-ghost="true"
              className="type-data-small"
              onClick={() => applyNamedZoomLevel("card")}
            >
              Card
            </button>
            <button
              type="button"
              data-canvas-btn
              data-ghost="true"
              className="type-data-small"
              onClick={() => applyNamedZoomLevel("fit")}
            >
              Fit
            </button>
          </div>
        </div>
        <span className="type-data-small text-text-tertiary truncate">
          J/K nav · Enter focus · Esc out · F follow · 0 fit · P pin · T takeover · ⌘K menu
        </span>
      </footer>

      <CanvasCommandMenu snapshot={snapshot} onZoomLevel={applyNamedZoomLevel} />
    </div>
  );
}
