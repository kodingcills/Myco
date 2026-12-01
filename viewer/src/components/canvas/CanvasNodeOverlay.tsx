import { useState } from "react";
import type { ScreenBox } from "../../canvas/canvas-renderer.ts";
import { useCanvasStore } from "../../canvas/canvas-store.ts";
import type { CanvasNode } from "../../canvas/types.ts";

export function CanvasNodeOverlay({ node, box }: { node: CanvasNode; box?: ScreenBox }) {
  const openFocus = useCanvasStore((s) => s.openFocus);
  const togglePauseNode = useCanvasStore((s) => s.togglePauseNode);
  const takeOverNode = useCanvasStore((s) => s.takeOverNode);
  const handBackFixedIt = useCanvasStore((s) => s.handBackFixedIt);
  const retryFromCp1 = useCanvasStore((s) => s.retryFromCp1);
  const forkFromCp1 = useCanvasStore((s) => s.forkFromCp1);
  const resolveHold = useCanvasStore((s) => s.resolveHold);
  const togglePinNode = useCanvasStore((s) => s.togglePinNode);
  const proposeFieldEdit = useCanvasStore((s) => s.proposeFieldEdit);
  const proposeInjectAction = useCanvasStore((s) => s.proposeInjectAction);

  const [editingFieldId, setEditingFieldId] = useState<string>();
  const [editValue, setEditValue] = useState("");
  const [injecting, setInjecting] = useState(false);
  const [injectText, setInjectText] = useState("setValue C9 = 2.75");

  const isTakeover = node.status === "takeover" || node.takeover?.active;

  return (
    <section
      data-canvas-node-overlay
      data-instant="true"
      aria-label={`Selected node ${node.name} actions`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="type-body-strong text-text-primary truncate">{node.name}</span>
        <span className="type-data-small text-text-tertiary shrink-0">
          {node.desktopId} · {node.status}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          data-canvas-btn
          className="type-small"
          onClick={() =>
            openFocus(node.id, {
              originRect: box ? { left: box.x, top: box.y, width: box.w, height: box.h } : null,
            })
          }
        >
          Focus
        </button>
        <button
          type="button"
          data-canvas-btn
          className="type-small"
          aria-pressed={Boolean(node.paused)}
          onClick={() => togglePauseNode(node.id)}
        >
          {node.paused ? "Resume" : "Pause"}
        </button>
        {isTakeover ? (
          <button
            type="button"
            data-canvas-btn
            className="type-small"
            onClick={() => handBackFixedIt(node.id)}
          >
            Hand back (fixed-it)
          </button>
        ) : (
          <button
            type="button"
            data-canvas-btn
            className="type-small"
            onClick={() => takeOverNode(node.id)}
          >
            Take over
          </button>
        )}
        <button
          type="button"
          data-canvas-btn
          className="type-small"
          onClick={() => setInjecting((v) => !v)}
        >
          Inject action
        </button>
        <button
          type="button"
          data-canvas-btn
          className="type-small"
          onClick={() =>
            openFocus(node.id, {
              instant: true,
              tab: "tree",
            })
          }
        >
          Full tree
        </button>
        <button
          type="button"
          data-canvas-btn
          className="type-small"
          aria-pressed={Boolean(node.pinnedPosition)}
          onClick={() => togglePinNode(node.id, node.x, node.y)}
        >
          {node.pinnedPosition ? "Unpin" : "Pin"}
        </button>
        <button
          type="button"
          data-canvas-btn
          className="type-small"
          onClick={() => forkFromCp1(node.id)}
        >
          Fork from cp1
        </button>
      </div>

      {node.status === "failed" && (
        <div className="flex flex-wrap items-center gap-1 pt-1 border-t border-border-subtle">
          <span className="type-data-small text-verdict-failed-fg mr-1">
            {node.causeLine ?? "Checkpoint failed"}
          </span>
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
      )}

      {node.status === "hold" && node.hold && !node.hold.resolution && (
        <div className="flex flex-wrap items-center gap-1 pt-1 border-t border-border-subtle">
          <span className="type-data-small text-verdict-recovered-fg mr-1">
            Hold ({node.hold.irreversibleClass})
          </span>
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
      )}

      {node.pinnedFields.some((f) => f.editable) && (
        <div className="flex flex-wrap items-center gap-1 pt-1 border-t border-border-subtle">
          <span className="type-micro text-text-tertiary">Steer field:</span>
          {node.pinnedFields
            .filter((f) => f.editable)
            .slice(0, 3)
            .map((field) =>
              editingFieldId === field.id ? (
                <form
                  key={field.id}
                  className="inline-flex items-center gap-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (editValue.trim()) {
                      proposeFieldEdit(node.id, node.name, field.id, editValue.trim());
                    }
                    setEditingFieldId(undefined);
                  }}
                >
                  <input
                    type="text"
                    value={editValue}
                    onChange={(event) => setEditValue(event.target.value)}
                    aria-label={`New value for ${field.label}`}
                    data-canvas-field-input
                    className="type-data-small bg-bg-surface2 border border-border-strong rounded-control px-2 py-0.5 text-text-primary min-w-0"
                  />
                  <button type="submit" data-canvas-btn className="type-small">
                    Propose
                  </button>
                </form>
              ) : (
                <button
                  key={field.id}
                  type="button"
                  data-canvas-btn
                  className="type-data-small"
                  onClick={() => {
                    setEditingFieldId(field.id);
                    setEditValue(field.value);
                  }}
                >
                  {field.label}={field.value}
                </button>
              ),
            )}
        </div>
      )}

      {injecting && (
        <form
          className="flex items-center gap-1 pt-1 border-t border-border-subtle"
          onSubmit={(event) => {
            event.preventDefault();
            if (injectText.trim()) {
              proposeInjectAction(node.id, node.name, injectText.trim());
              setInjecting(false);
            }
          }}
        >
          <input
            type="text"
            value={injectText}
            onChange={(event) => setInjectText(event.target.value)}
            aria-label="Semantic action to inject"
            className="type-data-small flex-1 min-w-0 bg-bg-surface2 border border-border-strong rounded-control px-2 py-0.5 text-text-primary"
          />
          <button type="submit" data-canvas-btn className="type-small">
            Propose
          </button>
        </form>
      )}
    </section>
  );
}
