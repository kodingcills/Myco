import { GitBranch, Hand, ListTree, Pause, Pin, Play, SquareTerminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ScreenBox } from "../../canvas/canvas-renderer.ts";
import { useCanvasStore } from "../../canvas/canvas-store.ts";
import { recoveryLocked } from "../../canvas/run-verdict.ts";
import type { CanvasNode } from "../../canvas/types.ts";
import { GuardedButton } from "./GuardedButton.tsx";

const TOOLBAR_H = 28;
const TOOLBAR_W = 160; // 6 * 24 + 5 * 2 + 2 * 2 + small slack
const TOOLBAR_GAP = 8;

function intersects(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

export function computeToolbarPosition(
  box: ScreenBox,
  allBoxes: readonly ScreenBox[],
  stageWidth: number,
  stageHeight: number,
): { left: number; top: number; placement: "above" | "below" } {
  const nodeBoxes = allBoxes.filter((b) => b.kind === "node");
  const baseLeft = Math.max(4, Math.min(stageWidth - TOOLBAR_W - 4, Math.round(box.x)));

  const aboveTop = Math.round(box.y - TOOLBAR_H - TOOLBAR_GAP);
  const aboveCollides =
    aboveTop < 4 ||
    nodeBoxes.some((other) =>
      intersects(baseLeft, aboveTop, TOOLBAR_W, TOOLBAR_H, other.x, other.y, other.w, other.h),
    );

  if (!aboveCollides) {
    return { left: baseLeft, top: aboveTop, placement: "above" };
  }

  const belowTop = Math.round(box.y + box.h + TOOLBAR_GAP);
  const belowCollides =
    belowTop + TOOLBAR_H > stageHeight - 4 ||
    nodeBoxes.some((other) =>
      intersects(baseLeft, belowTop, TOOLBAR_W, TOOLBAR_H, other.x, other.y, other.w, other.h),
    );

  if (!belowCollides) {
    return { left: baseLeft, top: belowTop, placement: "below" };
  }

  // Fallback: place to the right or left of the card without overlapping any node
  const rightLeft = Math.round(box.x + box.w + TOOLBAR_GAP);
  const rightTop = Math.max(4, Math.min(stageHeight - TOOLBAR_H - 4, Math.round(box.y)));
  if (
    rightLeft + TOOLBAR_W <= stageWidth - 4 &&
    !nodeBoxes.some((other) =>
      intersects(rightLeft, rightTop, TOOLBAR_W, TOOLBAR_H, other.x, other.y, other.w, other.h),
    )
  ) {
    return { left: rightLeft, top: rightTop, placement: "above" };
  }

  const leftLeft = Math.round(box.x - TOOLBAR_W - TOOLBAR_GAP);
  if (
    leftLeft >= 4 &&
    !nodeBoxes.some((other) =>
      intersects(leftLeft, rightTop, TOOLBAR_W, TOOLBAR_H, other.x, other.y, other.w, other.h),
    )
  ) {
    return { left: leftLeft, top: rightTop, placement: "above" };
  }

  return {
    left: baseLeft,
    top: Math.max(4, Math.min(stageHeight - TOOLBAR_H - 4, aboveTop >= 4 ? aboveTop : belowTop)),
    placement: aboveTop >= 4 ? "above" : "below",
  };
}

export function CanvasQuickToolbar({
  node,
  liveDesktop,
  box,
  allBoxes,
  stageWidth,
  stageHeight,
  visible,
  fromKeyboard,
  onPointerEnter,
  onPointerLeave,
}: {
  node: CanvasNode;
  liveDesktop?: boolean;
  box: ScreenBox;
  allBoxes: readonly ScreenBox[];
  stageWidth: number;
  stageHeight: number;
  visible: boolean;
  fromKeyboard: boolean;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const togglePauseNode = useCanvasStore((s) => s.togglePauseNode);
  const takeOverNode = useCanvasStore((s) => s.takeOverNode);
  const handBackFixedIt = useCanvasStore((s) => s.handBackFixedIt);
  const openFocus = useCanvasStore((s) => s.openFocus);
  const togglePinNode = useCanvasStore((s) => s.togglePinNode);
  const forkFromCp1 = useCanvasStore((s) => s.forkFromCp1);

  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [shownTooltipId, setShownTooltipId] = useState<string | null>(null);
  const tooltipWarmRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    };
  }, []);

  function handleBtnEnter(id: string) {
    setHoveredId(id);
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    if (tooltipWarmRef.current) {
      setShownTooltipId(id);
    } else {
      timerRef.current = window.setTimeout(() => {
        tooltipWarmRef.current = true;
        setShownTooltipId(id);
      }, 400);
    }
  }

  function handleToolbarLeave() {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    tooltipWarmRef.current = false;
    setHoveredId(null);
    setShownTooltipId(null);
    onPointerLeave();
  }

  const pos = computeToolbarPosition(box, allBoxes, stageWidth, stageHeight);
  const isTakeover = node.status === "takeover" || Boolean(node.takeover?.active);

  const actions = [
    {
      id: "pause",
      label: node.paused ? "Resume" : "Pause",
      icon: node.paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />,
      pressed: Boolean(node.paused),
      onClick: () => togglePauseNode(node.id),
    },
    {
      id: "takeover",
      label: liveDesktop ? "Focus desktop" : isTakeover ? "Hand back" : "Take over",
      icon: <Hand aria-hidden="true" />,
      pressed: !liveDesktop && isTakeover,
      guarded: !liveDesktop,
      onClick: () => {
        if (liveDesktop) {
          openFocus(node.id, {
            originRect: { left: box.x, top: box.y, width: box.w, height: box.h },
          });
        } else if (isTakeover) {
          handBackFixedIt(node.id);
        } else {
          takeOverNode(node.id);
        }
      },
    },
    {
      id: "inject",
      label: "Inject action",
      icon: <SquareTerminal aria-hidden="true" />,
      pressed: false,
      onClick: () =>
        openFocus(node.id, {
          originRect: { left: box.x, top: box.y, width: box.w, height: box.h },
        }),
    },
    {
      id: "tree",
      label: "Element tree",
      icon: <ListTree aria-hidden="true" />,
      pressed: false,
      onClick: () =>
        openFocus(node.id, {
          originRect: { left: box.x, top: box.y, width: box.w, height: box.h },
          expandTree: true,
        }),
    },
    {
      id: "pin",
      label: node.pinnedPosition ? "Unpin" : "Pin",
      icon: <Pin aria-hidden="true" />,
      pressed: Boolean(node.pinnedPosition),
      onClick: () => togglePinNode(node.id, node.x, node.y),
    },
    {
      id: "fork",
      label: "Fork from checkpoint 1",
      icon: <GitBranch aria-hidden="true" />,
      pressed: false,
      guarded: true,
      onClick: () => forkFromCp1(node.id),
    },
  ].filter(
    (action) =>
      (action.id !== "fork" || (!node.replacementRunning && !node.supersededBy)) &&
      (action.id !== "takeover" || liveDesktop || isTakeover || !recoveryLocked(node)),
  );

  const activeTip = actions.find((a) => a.id === shownTooltipId && a.id === hoveredId);

  return (
    <div
      data-canvas-quick-toolbar
      data-visible={visible ? "true" : "false"}
      data-keyboard={fromKeyboard ? "true" : undefined}
      role="toolbar"
      aria-label={`Quick actions for ${node.name}`}
      style={{ left: pos.left, top: pos.top }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={handleToolbarLeave}
    >
      {actions.map((act) => {
        const shared = {
          "data-canvas-btn": true,
          "data-compact": "true",
          "data-icon-only": "true",
          "aria-label": act.label,
          "aria-pressed": act.pressed || undefined,
          onMouseEnter: () => handleBtnEnter(act.id),
          onFocus: () => setShownTooltipId(act.id),
          onBlur: () => setShownTooltipId(null),
        };
        // Take over, Hand back and Fork can appear under a resting pointer: shared consent guard.
        return act.guarded ? (
          <GuardedButton
            key={act.id}
            action={`${act.label}:${node.id}`}
            stopClickPropagation
            onActivate={act.onClick}
            {...shared}
          >
            {act.icon}
          </GuardedButton>
        ) : (
          <button
            key={act.id}
            type="button"
            {...shared}
            onClick={(e) => {
              e.stopPropagation();
              act.onClick();
            }}
          >
            {act.icon}
          </button>
        );
      })}
      {activeTip && (
        <span
          role="tooltip"
          data-canvas-tooltip
          data-placement={pos.placement}
          className="type-small text-text-primary"
        >
          {activeTip.label}
        </span>
      )}
    </div>
  );
}
