import { Tabs } from "@base-ui/react/tabs";
import { ArrowLeft, Check, CircleSlash, Crosshair, Pause, Pin, Play, Undo2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useCanvasStore } from "../../canvas/canvas-store.ts";
import { drawSpreadsheetMockFrame } from "../../canvas/mock-streams.ts";
import type { CanvasNode, ElementTreeNode } from "../../canvas/types.ts";
import { sourceBadgeText } from "../../canvas/w1-timeline.ts";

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
          <div className="flex items-center justify-between gap-2 py-1 px-2 hover:bg-bg-surface2 rounded-control">
            <div className="min-w-0 flex items-center gap-2">
              <span className="type-data-small text-text-tertiary shrink-0">
                {"·".repeat(depth)} {el.role}
              </span>
              <span className="type-data text-text-primary truncate">{el.name}</span>
              {el.value && (
                <span className="type-data-small text-text-secondary truncate">{el.value}</span>
              )}
            </div>
            <button
              type="button"
              data-canvas-btn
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

export function CanvasFocusView({ node }: { node: CanvasNode }) {
  const focusOriginRect = useCanvasStore((s) => s.focusOriginRect);
  const focusInstant = useCanvasStore((s) => s.focusInstant);
  const pixelMode = useCanvasStore((s) => s.pixelMode);
  const focusTab = useCanvasStore((s) => s.focusTab);
  const pendingActions = useCanvasStore((s) => s.pendingActions);
  const operatorLog = useCanvasStore((s) => s.operatorLog);

  const closeFocus = useCanvasStore((s) => s.closeFocus);
  const setPixelMode = useCanvasStore((s) => s.setPixelMode);
  const setFocusTab = useCanvasStore((s) => s.setFocusTab);
  const togglePauseNode = useCanvasStore((s) => s.togglePauseNode);
  const takeOverNode = useCanvasStore((s) => s.takeOverNode);
  const handBackFixedIt = useCanvasStore((s) => s.handBackFixedIt);
  const recordOperatorInput = useCanvasStore((s) => s.recordOperatorInput);
  const retryFromCp1 = useCanvasStore((s) => s.retryFromCp1);
  const forkFromCp1 = useCanvasStore((s) => s.forkFromCp1);
  const resolveHold = useCanvasStore((s) => s.resolveHold);
  const pinElement = useCanvasStore((s) => s.pinElement);
  const proposeFieldEdit = useCanvasStore((s) => s.proposeFieldEdit);
  const proposeInjectAction = useCanvasStore((s) => s.proposeInjectAction);
  const confirmOperatorAction = useCanvasStore((s) => s.confirmOperatorAction);
  const cancelOperatorAction = useCanvasStore((s) => s.cancelOperatorAction);

  const shellRef = useRef<HTMLElement>(null);
  const frameCanvasRef = useRef<HTMLCanvasElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const [injectInput, setInjectInput] = useState("keyPress ctrl+s");
  const [fieldDrafts, setFieldDrafts] = useState<Record<string, string>>({});

  const isTakeover = node.status === "takeover" || Boolean(node.takeover?.active);

  // Shared-element transition (220ms cubic-bezier(0.2, 0, 0, 1)) from node rect, or 0ms on keyboard/reduced motion.
  useLayoutEffect(() => {
    const el = shellRef.current;
    if (!el) return;
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (focusInstant || reduced || !focusOriginRect) {
      el.style.transform = "";
      el.style.opacity = "1";
      return;
    }
    const target = el.getBoundingClientRect();
    if (!target.width || !target.height) return;
    const dx = focusOriginRect.left - target.left;
    const dy = focusOriginRect.top - target.top;
    const sx = Math.max(0.2, focusOriginRect.width / target.width);
    const sy = Math.max(0.2, focusOriginRect.height / target.height);
    el.style.transition = "none";
    el.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`;
    el.style.opacity = "0.75";
    // Force style flush once on mount before animating to settled identity transform.
    void el.offsetWidth;
    el.style.transition = "";
    el.style.transform = "translate3d(0, 0, 0) scale(1, 1)";
    el.style.opacity = "1";
  }, [focusInstant, focusOriginRect]);

  useEffect(() => {
    closeBtnRef.current?.focus({ preventScroll: true });
  }, []);

  // Full-rate mock frame stream loop (~15 fps) for the focused desktop only.
  useEffect(() => {
    let raf = 0;
    let lastDraw = -Infinity;
    const render = (now: number) => {
      const canvas = frameCanvasRef.current;
      if (canvas && now - lastDraw >= 64) {
        lastDraw = now;
        const rect = canvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        const w = Math.max(320, Math.round(rect.width || 640));
        const h = Math.max(200, Math.round(rect.height || 400));
        if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
        if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawSpreadsheetMockFrame(ctx, w, h, node, now, {
            pixelMode: pixelMode && Boolean(node.pixelTarget),
            detailed: true,
          });
        }
      }
      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [node, pixelMode]);

  const nodePending = pendingActions.filter((a) => a.nodeId === node.id && a.status === "pending");
  const nodeHistory = operatorLog.filter((l) => l.nodeId === node.id);

  return (
    <section
      ref={shellRef}
      data-canvas-focus-shell
      data-instant={focusInstant ? "true" : undefined}
      aria-label={`Focus view: ${node.name}`}
    >
      <header className="flex items-center justify-between gap-3 px-3 py-2 bg-bg-surface2 border-b border-border-default">
        <div className="min-w-0 flex items-center gap-2">
          <button
            ref={closeBtnRef}
            type="button"
            data-canvas-btn
            className="type-small"
            onClick={() => closeFocus(false)}
          >
            <ArrowLeft aria-hidden="true" />
            Canvas <span data-kbd>Esc</span>
          </button>
          <h2 className="type-title text-text-primary truncate">{node.name}</h2>
          <span className="type-data-small text-text-tertiary shrink-0">{node.desktopId}</span>
          <span className="type-data-small text-text-secondary bg-bg-surface3 px-2 py-0.5 rounded-control shrink-0">
            {sourceBadgeText(node.source)}
          </span>
          <span className="type-data-small text-text-primary shrink-0">
            <span className="text-text-tertiary">{node.appPath}</span>
            {node.appTarget}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {node.pixelTarget && (
            <button
              type="button"
              data-canvas-btn
              aria-pressed={pixelMode}
              className="type-small"
              onClick={() => setPixelMode(!pixelMode)}
            >
              <Crosshair aria-hidden="true" />
              Pixel mode
            </button>
          )}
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
          {isTakeover ? (
            <button
              type="button"
              data-canvas-btn
              className="type-body-strong"
              onClick={() => handBackFixedIt(node.id)}
            >
              Hand back (fixed-it)
            </button>
          ) : (
            <button
              type="button"
              data-canvas-btn
              className="type-body-strong"
              onClick={() => takeOverNode(node.id)}
            >
              Take over <span data-kbd>⌘⇧T</span>
            </button>
          )}
          <button
            type="button"
            data-canvas-btn
            className="type-small"
            onClick={() => forkFromCp1(node.id)}
          >
            Fork from cp1
          </button>
        </div>
      </header>

      <div data-canvas-focus-body>
        <div data-canvas-focus-main>
          <div className="flex items-center justify-between gap-2">
            <span className="type-micro text-text-secondary">
              {isTakeover
                ? "Control: YOU · agent cursor hidden · input counts only"
                : pixelMode && node.pixelTarget
                  ? "Pixel inspection · paused frame + target box"
                  : "Control: AGENT · passive stream (1-stream focus)"}
            </span>
            {isTakeover && (
              <span className="type-data-small text-text-primary">
                keys: {node.takeover?.keys ?? 0} · clicks: {node.takeover?.clicks ?? 0}
              </span>
            )}
          </div>

          <div
            data-focus-frame
            role="application"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: live desktop frame captures operator input during YOU takeover
            tabIndex={0}
            aria-label={
              isTakeover
                ? `Interactive desktop frame for ${node.name} (YOU control active)`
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
            className="relative flex-1 min-h-0 border border-border-default rounded-control bg-bg-canvas overflow-hidden"
          >
            <canvas ref={frameCanvasRef} className="w-full h-full block" />
          </div>

          {/* Checkpoint timeline lane */}
          <div className="flex items-center justify-between gap-2 px-2 py-2 bg-bg-surface2 rounded-control border border-border-subtle">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="type-micro text-text-tertiary">Checkpoints</span>
              {node.checkpoints.map((cp) => (
                <span
                  key={cp.id}
                  data-verdict={
                    cp.status === "verified"
                      ? "Verified"
                      : cp.status === "failed"
                        ? "Failed"
                        : "Unknown"
                  }
                  className="type-data-small inline-flex items-center gap-1 px-2 py-0.5 rounded-control bg-bg-surface3"
                >
                  {cp.status === "verified" ? (
                    <Check aria-hidden="true" />
                  ) : cp.status === "failed" ? (
                    <X aria-hidden="true" />
                  ) : (
                    <Undo2 aria-hidden="true" />
                  )}
                  {cp.label} · {cp.timeOffset}
                </span>
              ))}
            </div>
            <span className="type-data-small text-text-tertiary">
              {node.actions.length} semantic actions
            </span>
          </div>
        </div>

        <aside data-canvas-focus-rail aria-label="Decision rail and element tree">
          <Tabs.Root
            value={focusTab}
            onValueChange={(value) => setFocusTab(value as "decisions" | "tree" | "steer")}
            className="flex flex-col flex-1 min-h-0"
          >
            <Tabs.List
              aria-label="Focus inspector tabs"
              className="flex items-center gap-1 p-2 border-b border-border-default"
            >
              <Tabs.Tab value="decisions" data-canvas-btn className="type-small flex-1">
                Decisions
              </Tabs.Tab>
              <Tabs.Tab value="tree" data-canvas-btn className="type-small flex-1">
                Element tree
              </Tabs.Tab>
              <Tabs.Tab value="steer" data-canvas-btn className="type-small flex-1">
                Steer
              </Tabs.Tab>
            </Tabs.List>

            <Tabs.Panel value="decisions" className="flex-1 overflow-auto p-3 flex flex-col gap-3">
              {node.status === "failed" && (
                <div className="p-2 rounded-control bg-verdict-failed-tint border border-verdict-failed-fg flex flex-col gap-2">
                  <div className="flex items-center gap-1 text-verdict-failed-fg type-body-strong">
                    <X aria-hidden="true" />
                    Failed
                  </div>
                  <p className="type-data-small text-text-primary">{node.causeLine}</p>
                  <p className="type-small text-text-secondary">
                    Gate verdicts cannot be overridden. Choose a next action:
                  </p>
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      data-canvas-btn
                      className="type-small"
                      onClick={() => retryFromCp1(node.id)}
                    >
                      Retry from cp1
                    </button>
                    <button
                      type="button"
                      data-canvas-btn
                      className="type-small"
                      onClick={() => forkFromCp1(node.id)}
                    >
                      Fork from cp1
                    </button>
                    <button
                      type="button"
                      data-canvas-btn
                      className="type-small"
                      onClick={() => takeOverNode(node.id)}
                    >
                      Take over
                    </button>
                  </div>
                </div>
              )}

              {node.status === "hold" && node.hold && !node.hold.resolution && (
                <div className="p-2 rounded-control bg-bg-surface2 border border-border-strong flex flex-col gap-2">
                  <span className="type-micro text-text-secondary">
                    Policy hold · class: {node.hold.irreversibleClass}
                  </span>
                  <p className="type-data-small text-text-primary">{node.hold.reason}</p>
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      data-canvas-btn
                      className="type-small"
                      onClick={() => resolveHold(node.id, "approved")}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      data-canvas-btn
                      className="type-small"
                      onClick={() => resolveHold(node.id, "rejected")}
                    >
                      Reject
                    </button>
                    <button
                      type="button"
                      data-canvas-btn
                      className="type-small"
                      onClick={() => resolveHold(node.id, "fixed-it")}
                    >
                      I'll do it
                    </button>
                  </div>
                </div>
              )}

              {node.fork && (
                <div className="p-2 rounded-control bg-bg-surface2 border border-border-subtle flex flex-col gap-1">
                  <span className="type-micro text-text-tertiary">
                    Fork provenance · fork@{node.fork.fromCheckpoint}
                  </span>
                  <p className="type-small text-text-primary">{node.fork.noteText}</p>
                  <p className="type-data-small text-text-secondary break-all">
                    <span className="text-text-tertiary">sha256:</span>
                    {node.fork.noteSha256} · {node.fork.noteLength} B
                  </p>
                </div>
              )}

              <div>
                <h3 className="type-micro text-text-tertiary mb-1">Semantic action log</h3>
                <div className="flex flex-col gap-1">
                  {node.actions.map((act) => (
                    <div
                      key={act.id}
                      className="flex items-start justify-between gap-2 p-2 rounded-control bg-bg-surface2"
                    >
                      <div className="min-w-0 flex flex-col">
                        <span className="type-data-small text-text-primary break-words">
                          {act.label}
                        </span>
                        <span className="type-data-small text-text-tertiary">
                          {act.timeOffset} · {act.source}
                        </span>
                      </div>
                      <span className="type-data-small text-text-secondary inline-flex items-center gap-1 shrink-0">
                        {act.policy === "deny" ? (
                          <CircleSlash aria-hidden="true" />
                        ) : act.policy === "require-approval" ? (
                          <Pause aria-hidden="true" />
                        ) : null}
                        {act.policy}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </Tabs.Panel>

            <Tabs.Panel value="tree" className="flex-1 overflow-auto p-3 flex flex-col gap-2">
              <h3 className="type-micro text-text-tertiary">
                Element tree ({sourceBadgeText(node.source)})
              </h3>
              <TreeRows
                nodes={node.elementTree}
                depth={0}
                onPin={(el) => pinElement(node.id, el.id, el.name, el.value ?? "observed")}
              />
            </Tabs.Panel>

            <Tabs.Panel value="steer" className="flex-1 overflow-auto p-3 flex flex-col gap-3">
              <div>
                <h3 className="type-micro text-text-tertiary mb-1">Pinned fields</h3>
                <div className="flex flex-col gap-2">
                  {node.pinnedFields.map((field) => (
                    <form
                      key={field.id}
                      className="flex items-center gap-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const val = fieldDrafts[field.id] ?? field.value;
                        if (val.trim()) {
                          proposeFieldEdit(node.id, node.name, field.id, val.trim());
                        }
                      }}
                    >
                      <label
                        htmlFor={`steer-${node.id}-${field.id}`}
                        className="type-data-small text-text-secondary w-12 shrink-0 truncate"
                      >
                        {field.label}
                      </label>
                      <input
                        id={`steer-${node.id}-${field.id}`}
                        type="text"
                        value={fieldDrafts[field.id] ?? field.value}
                        disabled={!field.editable}
                        onChange={(event) =>
                          setFieldDrafts((d) => ({ ...d, [field.id]: event.target.value }))
                        }
                        className="type-data flex-1 min-w-0 px-2 py-1 rounded-control bg-bg-surface2 border border-border-default text-text-primary"
                      />
                      {field.editable && (
                        <button type="submit" data-canvas-btn className="type-small">
                          Propose
                        </button>
                      )}
                    </form>
                  ))}
                </div>
              </div>

              <div>
                <h3 className="type-micro text-text-tertiary mb-1">Inject semantic action</h3>
                <form
                  className="flex items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (injectInput.trim()) {
                      proposeInjectAction(node.id, node.name, injectInput.trim());
                    }
                  }}
                >
                  <input
                    type="text"
                    value={injectInput}
                    onChange={(event) => setInjectInput(event.target.value)}
                    aria-label="Inject semantic action"
                    className="type-data flex-1 min-w-0 px-2 py-1 rounded-control bg-bg-surface2 border border-border-default text-text-primary"
                  />
                  <button type="submit" data-canvas-btn className="type-small">
                    Propose
                  </button>
                </form>
              </div>

              {nodePending.length > 0 && (
                <div className="p-2 rounded-control bg-bg-surface2 border border-border-strong flex flex-col gap-2">
                  <span className="type-micro text-text-primary">
                    Pending operator holds (confirm handoff)
                  </span>
                  {nodePending.map((act) => (
                    <div key={act.id} className="flex items-center justify-between gap-2">
                      <span className="type-data-small text-text-primary truncate">
                        {act.summary}
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          data-canvas-btn
                          className="type-small"
                          onClick={() => confirmOperatorAction(act.id)}
                        >
                          Confirm handoff
                        </button>
                        <button
                          type="button"
                          data-canvas-btn
                          data-ghost="true"
                          className="type-small"
                          onClick={() => cancelOperatorAction(act.id)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div>
                <h3 className="type-micro text-text-tertiary mb-1">
                  Recorded human acts (never a gate input)
                </h3>
                {nodeHistory.length === 0 ? (
                  <p className="type-small text-text-tertiary">No operator acts recorded yet.</p>
                ) : (
                  <div className="flex flex-col gap-1">
                    {nodeHistory.map((log) => (
                      <div
                        key={log.id}
                        className="type-data-small text-text-secondary p-2 rounded-control bg-bg-surface2"
                      >
                        {log.timestamp} · {log.detail} · {log.resolvedAs} (gate impact:{" "}
                        {log.gateImpact})
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </Tabs.Panel>
          </Tabs.Root>
        </aside>
      </div>
    </section>
  );
}
