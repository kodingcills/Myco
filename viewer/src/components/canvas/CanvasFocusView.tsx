import { clsx } from "clsx";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleHelp,
  CircleSlash,
  Crosshair,
  Hand,
  Pause,
  Pin,
  Play,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { statusStyleFor } from "../../canvas/canvas-renderer.ts";
import { useCanvasStore } from "../../canvas/canvas-store.ts";
import type { DesktopStreams } from "../../canvas/desktop-streams.ts";
import { type MorphHandle, runFocusEnterMorph } from "../../canvas/focus-morph.ts";
import { drawSpreadsheetMockFrame } from "../../canvas/mock-streams.ts";
import { recoveryLocked } from "../../canvas/run-verdict.ts";
import type { CanvasNode, ElementTreeNode, NodeStatus } from "../../canvas/types.ts";
import {
  desktopLabel,
  formatTimelineClock,
  sourceBadgeText,
  TIMELINE_DURATION_SEC,
} from "../../canvas/w1-timeline.ts";
import { DemoAgentNarration } from "./DemoAgentNarration.tsx";
import { GuardedButton } from "./GuardedButton.tsx";
import { LiveDesktopControl, LiveDesktopFrame } from "./LiveDesktop.tsx";

const noSubscription = () => () => {};
const noRevision = () => 0;

function StateGlyph({ status }: { status: NodeStatus }) {
  switch (status) {
    case "verified":
      return <Check aria-hidden="true" className="text-verdict-verified-fg shrink-0" />;
    case "failed":
      return <X aria-hidden="true" className="text-verdict-failed-fg shrink-0" />;
    case "hold":
      return <Pause aria-hidden="true" className="text-text-primary shrink-0" />;
    case "asks":
      return <CircleHelp aria-hidden="true" className="text-text-primary shrink-0" />;
    case "takeover":
      return <Hand aria-hidden="true" className="text-text-primary shrink-0" />;
    case "queued":
      return <Circle aria-hidden="true" className="text-text-tertiary shrink-0" />;
    default:
      return <Circle aria-hidden="true" className="text-text-primary fill-current shrink-0" />;
  }
}

function stateTextClass(status: NodeStatus): string {
  if (status === "verified") return "text-verdict-verified-fg";
  if (status === "failed") return "text-verdict-failed-fg";
  if (status === "queued") return "text-text-tertiary";
  if (status === "vision-fallback") return "text-text-secondary";
  return "text-text-primary";
}

function TreeRows({
  nodes,
  depth,
  onPin,
}: {
  nodes: readonly ElementTreeNode[];
  depth: number;
  onPin: (el: ElementTreeNode) => void;
}) {
  return (
    <>
      {nodes.map((el) => (
        <div key={el.id} className="flex flex-col">
          <div
            data-canvas-tree-row
            style={{ paddingLeft: depth * 12 }}
            className="flex items-center justify-between gap-2"
          >
            <div className="min-w-0 flex items-center gap-2">
              <span className="type-small text-text-tertiary shrink-0">{el.role}</span>
              <span className="type-data text-text-primary truncate">{el.name}</span>
            </div>
            <button
              type="button"
              data-canvas-btn
              data-compact="true"
              data-ghost="true"
              className="type-small shrink-0"
              aria-label={`Pin ${el.name}`}
              aria-pressed={Boolean(el.pinned)}
              onClick={() => onPin(el)}
            >
              <Pin aria-hidden="true" />
              {el.pinned ? "Pinned" : "Pin"}
            </button>
          </div>
          {el.children && <TreeRows nodes={el.children} depth={depth + 1} onPin={onPin} />}
        </div>
      ))}
    </>
  );
}

export function CanvasFocusView({
  node,
  desktopStreams,
  stageRef,
  onRegisterClose,
}: {
  node: CanvasNode;
  desktopStreams?: DesktopStreams;
  stageRef: React.RefObject<HTMLDivElement | null>;
  onRegisterClose: (fn: ((instant: boolean) => void) | null) => void;
}) {
  useSyncExternalStore(
    desktopStreams?.subscribe ?? noSubscription,
    desktopStreams?.snapshot ?? noRevision,
    noRevision,
  );
  useLayoutEffect(
    () => () => desktopStreams?.focusClosed(node.desktopId),
    [desktopStreams, node.desktopId],
  );
  const focusOriginRect = useCanvasStore((s) => s.focusOriginRect);
  const focusInstant = useCanvasStore((s) => s.focusInstant);
  const focusExpandTree = useCanvasStore((s) => s.focusExpandTree);
  const pixelMode = useCanvasStore((s) => s.pixelMode);
  const playing = useCanvasStore((s) => s.playing);
  const scenario = useCanvasStore((s) => s.scenario);
  const timelineT = useCanvasStore((s) => s.timelineT);
  const pendingActions = useCanvasStore((s) => s.pendingActions);
  const operatorLog = useCanvasStore((s) => s.operatorLog);

  const closeFocus = useCanvasStore((s) => s.closeFocus);
  const setPixelMode = useCanvasStore((s) => s.setPixelMode);
  const setTimelineT = useCanvasStore((s) => s.setTimelineT);
  const setPlaying = useCanvasStore((s) => s.setPlaying);
  const togglePauseNode = useCanvasStore((s) => s.togglePauseNode);
  const takeOverNode = useCanvasStore((s) => s.takeOverNode);
  const handBackFixedIt = useCanvasStore((s) => s.handBackFixedIt);
  const answerAsk = useCanvasStore((s) => s.answerAsk);
  const recordOperatorInput = useCanvasStore((s) => s.recordOperatorInput);
  const retryFromCp1 = useCanvasStore((s) => s.retryFromCp1);
  const forkFromCp1 = useCanvasStore((s) => s.forkFromCp1);
  const resolveHold = useCanvasStore((s) => s.resolveHold);
  const undoHoldResolution = useCanvasStore((s) => s.undoHoldResolution);
  const pinElement = useCanvasStore((s) => s.pinElement);
  const proposeFieldEdit = useCanvasStore((s) => s.proposeFieldEdit);
  const proposeInjectAction = useCanvasStore((s) => s.proposeInjectAction);
  const confirmOperatorAction = useCanvasStore((s) => s.confirmOperatorAction);
  const cancelOperatorAction = useCanvasStore((s) => s.cancelOperatorAction);

  const morphRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLElement>(null);
  const frameCanvasRef = useRef<HTMLCanvasElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const morphHandleRef = useRef<MorphHandle | null>(null);
  const closingRef = useRef(false);

  const [editingFieldId, setEditingFieldId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [injectInput, setInjectInput] = useState("");
  const [treeOpen, setTreeOpen] = useState(focusExpandTree);
  const [hoveredTick, setHoveredTick] = useState<{ label: string; pct: number } | null>(null);

  const isTakeover = node.status === "takeover" || Boolean(node.takeover?.active);
  // A live desktop grant is the operator's control: the header reads like the mock takeover
  // ("You", hand glyph) and falls back to the node state the moment the grant ends.
  const liveInControl = Boolean(desktopStreams?.hasGrant(node.desktopId));
  const headerStatus: NodeStatus = liveInControl ? "takeover" : node.status;
  const headerStyle = statusStyleFor(headerStatus);

  useEffect(() => {
    setTreeOpen(focusExpandTree);
  }, [focusExpandTree]);

  const requestClose = useCallback(
    (instant: boolean) => {
      if (closingRef.current) return;
      desktopStreams?.handBack();
      if (instant || !morphHandleRef.current) {
        morphHandleRef.current?.cancel();
        closeFocus(true);
        return;
      }
      closingRef.current = true;
      morphHandleRef.current.reverseToOrigin(() => {
        closingRef.current = false;
        closeFocus(false);
      });
    },
    [closeFocus, desktopStreams],
  );

  useEffect(() => {
    onRegisterClose(requestClose);
    return () => onRegisterClose(null);
  }, [onRegisterClose, requestClose]);

  // §6 Focus enter morph: empty surface1 rect moves card -> panel; content mounts at final size & fades 120..220ms
  useLayoutEffect(() => {
    const morphEl = morphRef.current;
    const contentEl = shellRef.current;
    const stageEl = stageRef.current;
    if (!morphEl || !contentEl) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (focusInstant || !focusOriginRect || !stageEl) {
      morphEl.style.opacity = "0";
      contentEl.style.opacity = "1";
      morphHandleRef.current = null;
      return;
    }

    const handle = runFocusEnterMorph({
      morphEl,
      contentEl,
      originRect: focusOriginRect,
      stageRect: stageEl.getBoundingClientRect(),
      reducedMotion,
    });
    morphHandleRef.current = handle;
    return () => {
      handle.cancel();
      morphHandleRef.current = null;
    };
  }, [focusInstant, focusOriginRect, stageRef]);

  // Live mock desktop frame at 10 fps (100ms); paused completely in Pixel mode
  useEffect(() => {
    if (desktopStreams) return;
    let raf = 0;
    let lastDraw = -Infinity;
    const isPixel = pixelMode && Boolean(node.pixelTarget);

    const drawOnce = (now: number) => {
      const canvas = frameCanvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(320, Math.round(rect.width || 640));
      const h = Math.max(200, Math.round(rect.height || 400));
      if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
      if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawSpreadsheetMockFrame(ctx, w, h, node, playing ? now : timelineT * 1000, {
          pixelMode: isPixel,
          detailed: true,
        });
      }
    };

    if (isPixel) {
      drawOnce(0);
      return;
    }

    const render = (now: number) => {
      if (now - lastDraw >= 100) {
        lastDraw = now;
        drawOnce(now);
      }
      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [node, pixelMode, desktopStreams, playing, timelineT]);

  const scrubAtClientX = useCallback(
    (clientX: number) => {
      const track = trackRef.current;
      if (!track) return;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return;
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      setPlaying(false);
      setTimelineT(frac * TIMELINE_DURATION_SEC);
    },
    [setPlaying, setTimelineT],
  );

  const nodePending = pendingActions.filter((a) => a.nodeId === node.id && a.status === "pending");
  const nodeHistory = operatorLog.filter((l) => l.nodeId === node.id);
  const actionsNewestFirst = [...node.actions].reverse();
  const playheadPct = Math.max(0, Math.min(100, (timelineT / TIMELINE_DURATION_SEC) * 100));

  function commitInlineEdit(fieldId: string) {
    const trimmed = editDraft.trim();
    setEditingFieldId(null);
    if (trimmed) {
      proposeFieldEdit(node.id, node.name, fieldId, trimmed);
    }
  }

  return (
    <>
      <div ref={morphRef} data-canvas-focus-morph aria-hidden="true" />
      <section
        ref={shellRef}
        data-canvas-focus-shell
        data-instant={focusInstant ? "true" : undefined}
        aria-label={`Focus view: ${node.name}`}
      >
        <div data-canvas-focus-body>
          <div data-canvas-focus-main>
            <header data-canvas-focus-header>
              <div className="min-w-0 flex items-center gap-2">
                <h2 className="type-body-strong text-text-primary truncate">{node.name}</h2>
                <span className="type-data text-text-tertiary shrink-0">
                  {desktopLabel(node.desktopId)}
                </span>
                <span
                  data-focus-state
                  data-in-control={liveInControl || undefined}
                  className={clsx(
                    "type-small inline-flex items-center gap-1 shrink-0",
                    stateTextClass(headerStatus),
                  )}
                >
                  <StateGlyph status={headerStatus} />
                  {headerStyle.word}
                </span>
                {!liveInControl && node.status === "queued" && node.queuedReason && (
                  <span data-focus-waiting className="type-small text-text-secondary shrink-0">
                    {node.queuedReason}
                  </span>
                )}
                <span className="type-small text-text-secondary shrink-0">{node.appName}</span>
                <span
                  className="type-data truncate min-w-0"
                  title={`${node.appPath}${node.appTarget}`}
                >
                  <span className="text-text-tertiary">{node.appPath}</span>
                  <span className="text-text-primary">{node.appTarget}</span>
                </span>
                {node.hasSensed && (
                  <span className="type-data text-text-secondary shrink-0">
                    {sourceBadgeText(node.source)}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {!desktopStreams && (
                  <button
                    type="button"
                    data-canvas-btn
                    aria-pressed={Boolean(node.paused)}
                    className="type-small"
                    onClick={() => togglePauseNode(node.id)}
                  >
                    {node.paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
                    {node.paused ? "Resume" : "Pause"}
                  </button>
                )}
                {desktopStreams ? (
                  <LiveDesktopControl streams={desktopStreams} id={node.desktopId} />
                ) : isTakeover ? (
                  <GuardedButton
                    action={`handback:${node.id}`}
                    data-canvas-btn
                    data-primary="true"
                    className="type-small"
                    title="You fixed this step. The run will show as Assisted."
                    onActivate={() => handBackFixedIt(node.id)}
                  >
                    Hand back
                  </GuardedButton>
                ) : recoveryLocked(node) ? null : (
                  <GuardedButton
                    action={`takeover:${node.id}`}
                    data-canvas-btn
                    className="type-small"
                    onActivate={() => takeOverNode(node.id)}
                  >
                    Take over <kbd data-canvas-kbd>⌘⇧T</kbd>
                  </GuardedButton>
                )}
                {!desktopStreams && !recoveryLocked(node) && (
                  <GuardedButton
                    action={`fork:${node.id}`}
                    data-canvas-btn
                    className="type-small"
                    onActivate={() => forkFromCp1(node.id)}
                  >
                    Fork from checkpoint 1
                  </GuardedButton>
                )}
                {!desktopStreams && node.pixelTarget && (
                  <button
                    type="button"
                    data-canvas-btn
                    aria-pressed={pixelMode}
                    className="type-small"
                    onClick={() => setPixelMode(!pixelMode)}
                  >
                    <Crosshair aria-hidden="true" />
                    Pixel
                  </button>
                )}
              </div>
            </header>

            <div data-canvas-focus-stage>
              {desktopStreams ? (
                <LiveDesktopFrame streams={desktopStreams} id={node.desktopId} name={node.name} />
              ) : (
                <div
                  data-focus-frame
                  role="application"
                  // biome-ignore lint/a11y/noNoninteractiveTabindex: live desktop frame captures operator input during takeover
                  tabIndex={0}
                  aria-label={
                    isTakeover
                      ? `Interactive desktop frame for ${node.name}`
                      : `Live desktop frame for ${node.name}`
                  }
                  onClick={() => {
                    if (isTakeover) recordOperatorInput(node.id, "click");
                  }}
                  onKeyDown={(event) => {
                    if (isTakeover && event.key !== "Escape") {
                      event.stopPropagation();
                      recordOperatorInput(node.id, "key");
                    }
                  }}
                >
                  <canvas ref={frameCanvasRef} className="w-full h-full block" />
                </div>
              )}

              {!desktopStreams && pixelMode && node.pixelTarget && (
                <p data-pixel-caption className="type-data text-text-primary">
                  {node.pixelTarget.caption}
                </p>
              )}

              {/* Timeline lane (48 tall), draggable to scrub */}
              <div data-canvas-focus-timeline>
                <span className="type-data text-text-tertiary shrink-0">0:00</span>
                <div
                  ref={trackRef}
                  data-canvas-timeline-track
                  role="slider"
                  tabIndex={0}
                  aria-label="Node timeline scrubber"
                  aria-valuemin={0}
                  aria-valuemax={TIMELINE_DURATION_SEC}
                  aria-valuenow={Math.round(timelineT)}
                  onPointerDown={(e) => {
                    e.currentTarget.setPointerCapture(e.pointerId);
                    scrubAtClientX(e.clientX);
                  }}
                  onPointerMove={(e) => {
                    if (e.buttons === 1) scrubAtClientX(e.clientX);
                  }}
                >
                  <div data-canvas-timeline-line />
                  <div
                    data-canvas-timeline-head
                    style={{ left: `${playheadPct}%` }}
                    aria-hidden="true"
                  />
                  {node.actions.map((act, idx) => {
                    const sec = act.atSec ?? Math.min(TIMELINE_DURATION_SEC, idx * 8 + 4);
                    const pct = (sec / TIMELINE_DURATION_SEC) * 100;
                    return (
                      <button
                        type="button"
                        key={act.id}
                        data-canvas-timeline-tick
                        style={{ left: `${pct}%` }}
                        title={act.label}
                        aria-label={act.label}
                        onClick={() => useCanvasStore.getState().setTimelineT(sec)}
                        onMouseEnter={() => setHoveredTick({ label: act.label, pct })}
                        onMouseLeave={() => setHoveredTick(null)}
                      />
                    );
                  })}
                  {node.checkpoints.map((cp, idx) => {
                    const sec = cp.atSec ?? (idx === 0 ? 15 : 40);
                    const pct = (sec / TIMELINE_DURATION_SEC) * 100;
                    return (
                      <span
                        key={cp.id}
                        data-canvas-timeline-bead
                        data-status={cp.status}
                        style={{ left: `${pct}%` }}
                        title={`${cp.label} ${cp.timeOffset}`}
                      />
                    );
                  })}
                  {hoveredTick && (
                    <span
                      data-canvas-timeline-tip
                      style={{ left: `${hoveredTick.pct}%` }}
                      className="type-data text-text-primary"
                    >
                      {hoveredTick.label}
                    </span>
                  )}
                </div>
                <span className="type-data text-text-tertiary shrink-0">
                  {formatTimelineClock(TIMELINE_DURATION_SEC)}
                </span>
              </div>
            </div>
          </div>

          <aside data-canvas-focus-rail aria-label="Node details">
            {node.status === "failed" && (
              <section data-rail-section className="flex flex-col gap-2">
                <p className="type-body text-text-primary">{node.causeLine}</p>
                {node.errorCode && (
                  <details data-error-details className="type-small text-text-tertiary">
                    <summary data-canvas-text-link className="text-text-secondary">
                      Details
                    </summary>
                    <p className="type-small text-text-tertiary">
                      Error code {node.errorCode.toLowerCase().replaceAll("_", " ")}
                    </p>
                  </details>
                )}
                {node.supersededBy ? (
                  <p className="type-small text-text-secondary">Replaced by {node.supersededBy}</p>
                ) : node.replacementRunning ? (
                  <p data-replacement-running className="type-small text-text-secondary">
                    {node.replacementRunning} is running
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <GuardedButton
                      action={`retry:${node.id}`}
                      data-canvas-btn
                      data-compact="true"
                      className="type-small"
                      onActivate={() => retryFromCp1(node.id)}
                    >
                      Retry from checkpoint 1
                    </GuardedButton>
                    <GuardedButton
                      action={`fork:${node.id}`}
                      data-canvas-btn
                      data-compact="true"
                      className="type-small"
                      onActivate={() => forkFromCp1(node.id)}
                    >
                      Fork from checkpoint 1
                    </GuardedButton>
                    {!desktopStreams && (
                      <GuardedButton
                        action={`takeover:${node.id}`}
                        data-canvas-btn
                        data-compact="true"
                        className="type-small"
                        onActivate={() => takeOverNode(node.id)}
                      >
                        Take over
                      </GuardedButton>
                    )}
                  </div>
                )}
              </section>
            )}

            {node.status === "hold" && node.hold?.resolution === "rejected" && (
              <section data-rail-section className="flex flex-col gap-2">
                <span className="type-body-strong text-text-primary">Rejected by you</span>
                <span className="type-small text-text-secondary truncate">{node.hold.target}</span>
                <div className="flex flex-wrap gap-2">
                  <GuardedButton
                    action={`undo:${node.id}`}
                    data-canvas-btn
                    data-compact="true"
                    className="type-small"
                    onActivate={() => undoHoldResolution(node.id)}
                  >
                    Undo
                  </GuardedButton>
                  <GuardedButton
                    action={`approve-instead:${node.id}`}
                    data-canvas-btn
                    data-primary="true"
                    data-compact="true"
                    className="type-small"
                    onActivate={() => resolveHold(node.id, "approved")}
                  >
                    Approve instead
                  </GuardedButton>
                </div>
              </section>
            )}

            {node.status === "hold" && node.hold && !node.hold.resolution && (
              <section data-rail-section className="flex flex-col gap-2">
                <span className="type-body-strong text-text-primary">Overwrite</span>
                <span className="type-data text-text-primary truncate">{node.hold.target}</span>
                <div className="flex flex-wrap gap-2">
                  <GuardedButton
                    action={`approve:${node.id}`}
                    data-canvas-btn
                    data-primary="true"
                    data-compact="true"
                    className="type-small"
                    onActivate={() => resolveHold(node.id, "approved")}
                  >
                    Approve
                  </GuardedButton>
                  <GuardedButton
                    action={`reject:${node.id}`}
                    data-canvas-btn
                    data-compact="true"
                    className="type-small"
                    onActivate={() => resolveHold(node.id, "rejected")}
                  >
                    Reject
                  </GuardedButton>
                  <GuardedButton
                    action={`fixit:${node.id}`}
                    data-canvas-btn
                    data-compact="true"
                    className="type-small"
                    onActivate={() => resolveHold(node.id, "fixed-it")}
                  >
                    I'll do it
                  </GuardedButton>
                </div>
              </section>
            )}

            {node.status === "asks" && (
              <section data-rail-section className="flex flex-col gap-2">
                <p className="type-body text-text-primary">{node.asksReason}</p>
                <div className="flex flex-wrap gap-2">
                  <GuardedButton
                    action={`answer:${node.id}`}
                    data-canvas-btn
                    data-primary="true"
                    data-compact="true"
                    className="type-small"
                    onActivate={() => answerAsk(node.id)}
                  >
                    Answer
                  </GuardedButton>
                  {!desktopStreams && (
                    <GuardedButton
                      action={`takeover:${node.id}`}
                      data-canvas-btn
                      data-compact="true"
                      className="type-small"
                      onActivate={() => takeOverNode(node.id)}
                    >
                      Take over
                    </GuardedButton>
                  )}
                </div>
              </section>
            )}

            <DemoAgentNarration
              key={node.id}
              actions={node.actions}
              timeline={timelineT}
              live={scenario === "w1"}
              running={node.status !== "verified" && node.status !== "failed"}
              onSeek={(offset) => {
                setPlaying(false);
                setTimelineT(offset);
              }}
              onResume={(offset) => {
                setTimelineT(offset);
                setPlaying(true);
              }}
            />

            {/* Fields section */}
            <section data-rail-section className="flex flex-col gap-2">
              <h3 className="type-small text-text-secondary">Fields</h3>
              <div className="flex flex-col">
                {node.pinnedFields.length === 0 ? (
                  <span className="type-small text-text-tertiary">No fields yet</span>
                ) : (
                  node.pinnedFields.map((field) => {
                    const isEditing = editingFieldId === field.id;
                    const pendingForField = nodePending.find(
                      (a) => a.kind === "edit-field" && a.fieldId === field.id,
                    );
                    return (
                      <div key={field.id} className="flex flex-col">
                        {isEditing ? (
                          <div data-canvas-rail-field>
                            <span
                              data-canvas-field-label
                              className="type-small text-text-tertiary truncate"
                              title={field.label}
                            >
                              {field.label}
                            </span>
                            <input
                              type="text"
                              aria-label={field.label}
                              value={editDraft}
                              // biome-ignore lint/a11y/noAutofocus: inline edit activated explicitly by user
                              autoFocus
                              onChange={(e) => setEditDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commitInlineEdit(field.id);
                                } else if (e.key === "Escape") {
                                  e.stopPropagation();
                                  setEditingFieldId(null);
                                }
                              }}
                              onBlur={() => commitInlineEdit(field.id)}
                              data-canvas-inline-input
                              className="type-data text-text-primary flex-1 min-w-0"
                            />
                          </div>
                        ) : field.editable ? (
                          <button
                            type="button"
                            data-canvas-rail-field
                            onDoubleClick={() => {
                              setEditingFieldId(field.id);
                              setEditDraft(field.value);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                setEditingFieldId(field.id);
                                setEditDraft(field.value);
                              }
                            }}
                          >
                            <span
                              data-canvas-field-label
                              className="type-small text-text-tertiary truncate"
                              title={field.label}
                            >
                              {field.label}
                            </span>
                            <span className="type-data text-text-primary flex-1 min-w-0 truncate">
                              {field.value}
                            </span>
                          </button>
                        ) : (
                          <div data-canvas-rail-field>
                            <span
                              data-canvas-field-label
                              className="type-small text-text-tertiary truncate"
                              title={field.label}
                            >
                              {field.label}
                            </span>
                            <span className="type-data text-text-primary flex-1 min-w-0 truncate">
                              {field.value}
                            </span>
                          </div>
                        )}
                        {pendingForField && (
                          <div data-canvas-pending-row>
                            <span className="type-body text-text-primary flex-1 min-w-0 truncate">
                              {pendingForField.summary}
                            </span>
                            <button
                              type="button"
                              data-canvas-btn
                              data-primary="true"
                              data-compact="true"
                              className="type-small"
                              onClick={() => confirmOperatorAction(pendingForField.id)}
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              data-canvas-btn
                              data-compact="true"
                              className="type-small"
                              onClick={() => cancelOperatorAction(pendingForField.id)}
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* Actions section (newest first, 24 tall rows, no boxes) */}
            <section data-rail-section className="flex flex-col gap-2">
              <h3 className="type-small text-text-secondary">Actions</h3>
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (injectInput.trim()) {
                    proposeInjectAction(node.id, node.name, injectInput.trim());
                    setInjectInput("");
                  }
                }}
              >
                <input
                  type="text"
                  value={injectInput}
                  onChange={(e) => setInjectInput(e.target.value)}
                  placeholder="Inject action"
                  aria-label="Inject action"
                  data-canvas-inline-input
                  className="type-data text-text-primary flex-1 min-w-0"
                />
                <button
                  type="submit"
                  data-canvas-btn
                  data-compact="true"
                  className="type-small shrink-0"
                >
                  Run
                </button>
              </form>

              {nodePending
                .filter((a) => a.kind === "inject-action")
                .map((act) => (
                  <div key={act.id} data-canvas-pending-row>
                    <span className="type-body text-text-primary flex-1 min-w-0 truncate">
                      {act.summary}
                    </span>
                    <button
                      type="button"
                      data-canvas-btn
                      data-primary="true"
                      data-compact="true"
                      className="type-small"
                      onClick={() => confirmOperatorAction(act.id)}
                    >
                      Confirm
                    </button>
                    <button
                      type="button"
                      data-canvas-btn
                      data-compact="true"
                      className="type-small"
                      onClick={() => cancelOperatorAction(act.id)}
                    >
                      Cancel
                    </button>
                  </div>
                ))}

              <div className="flex flex-col">
                {actionsNewestFirst.length === 0 ? (
                  <span className="type-small text-text-tertiary">No actions yet</span>
                ) : (
                  actionsNewestFirst.map((act) => {
                    const policyWord = act.policy === "require-approval" ? "hold" : act.policy;
                    const highlightPolicy = policyWord === "hold" || policyWord === "deny";
                    return (
                      <div key={act.id} data-canvas-rail-action>
                        <span
                          data-canvas-action-time
                          className="type-data text-text-tertiary shrink-0"
                        >
                          {act.timeOffset}
                        </span>
                        <span
                          className="type-data text-text-primary flex-1 min-w-0 truncate"
                          title={act.label}
                        >
                          {act.label}
                        </span>
                        {act.isOperator && (
                          <span className="type-small text-text-secondary shrink-0">you</span>
                        )}
                        <span
                          className={
                            highlightPolicy
                              ? "type-small text-text-primary inline-flex items-center gap-1 shrink-0"
                              : "type-small text-text-tertiary shrink-0"
                          }
                        >
                          {policyWord === "deny" ? (
                            <CircleSlash aria-hidden="true" />
                          ) : policyWord === "hold" ? (
                            <Pause aria-hidden="true" />
                          ) : null}
                          {policyWord}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* Your actions section */}
            {nodeHistory.length > 0 && (
              <section data-rail-section className="flex flex-col gap-2">
                <h3 className="type-small text-text-secondary">Your actions</h3>
                <div className="flex flex-col">
                  {nodeHistory.map((log) => (
                    <div key={log.id} data-canvas-rail-action>
                      <span className="type-data text-text-tertiary shrink-0">{log.timestamp}</span>
                      <span className="type-data text-text-secondary flex-1 min-w-0 truncate">
                        {log.detail}
                      </span>
                      <span className="type-small text-text-secondary shrink-0">you</span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Element tree section (collapsed by default behind a disclosure) */}
            <section data-rail-section className="flex flex-col gap-2">
              <button
                type="button"
                data-canvas-disclosure
                aria-expanded={treeOpen}
                className="type-small text-text-secondary flex items-center gap-1 text-left"
                onClick={() => setTreeOpen((v) => !v)}
              >
                {treeOpen ? (
                  <ChevronDown aria-hidden="true" />
                ) : (
                  <ChevronRight aria-hidden="true" />
                )}
                Element tree
              </button>
              {treeOpen && (
                <div className="flex flex-col">
                  <TreeRows
                    nodes={node.elementTree}
                    depth={0}
                    onPin={(el) => pinElement(node.id, el.id, el.name, el.value ?? "observed")}
                  />
                </div>
              )}
            </section>
          </aside>
        </div>
      </section>
    </>
  );
}
