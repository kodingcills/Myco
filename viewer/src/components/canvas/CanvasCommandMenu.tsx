import { Dialog } from "@base-ui/react/dialog";
import { Command } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { statusStyleFor } from "../../canvas/canvas-renderer.ts";
import { nodeSortOrder, useCanvasStore } from "../../canvas/canvas-store.ts";
import { recoveryLocked } from "../../canvas/run-verdict.ts";
import type { CanvasSnapshot } from "../../canvas/types.ts";
import { desktopLabel } from "../../canvas/w1-timeline.ts";

export interface CanvasCommand {
  id: string;
  label: string;
  detail?: string;
  shortcut?: string;
  run: () => void;
}

const pluralRules = new Intl.PluralRules("en-US");
function countWord(n: number, one: string, other: string) {
  return `${n} ${pluralRules.select(n) === "one" ? one : other}`;
}

export function CanvasCommandMenu({
  snapshot,
  onZoomLevel,
}: {
  snapshot: CanvasSnapshot;
  onZoomLevel: (level: "group" | "card" | "fit") => void;
}) {
  const open = useCanvasStore((s) => s.commandMenuOpen);
  const setOpen = useCanvasStore((s) => s.setCommandMenuOpen);
  const previewsEnabled = useCanvasStore((s) => s.previewsEnabled);
  const movableLayout = useCanvasStore((s) => s.movableLayout);
  const followRun = useCanvasStore((s) => s.followRun);
  const pixelMode = useCanvasStore((s) => s.pixelMode);
  const scenario = useCanvasStore((s) => s.scenario);
  const worstCase = useCanvasStore((s) => s.worstCase);

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const commands = useMemo<CanvasCommand[]>(() => {
    const store = useCanvasStore.getState();
    const list: CanvasCommand[] = [
      {
        id: "zoom-card",
        label: "Zoom to Card level",
        run: () => onZoomLevel("card"),
      },
      {
        id: "zoom-group",
        label: "Zoom to Group level",
        run: () => onZoomLevel("group"),
      },
      {
        id: "zoom-fit",
        label: "Fit all nodes in view",
        shortcut: "0",
        run: () => onZoomLevel("fit"),
      },
      {
        id: "toggle-follow",
        label: followRun ? "Stop following run" : "Follow run",
        shortcut: "F",
        run: () => store.setFollowRun(!followRun),
      },
      {
        id: "toggle-previews",
        label: previewsEnabled ? "Hide live previews" : "Show live previews",
        run: () => store.setPreviewsEnabled(!previewsEnabled),
      },
      {
        id: "toggle-movable",
        label: movableLayout ? "Use automatic layout" : "Allow moving nodes",
        run: () => store.setMovableLayout(!movableLayout),
      },
      {
        id: "reset-layout",
        label: "Reset pinned positions",
        run: () => store.resetLayout(),
      },
      {
        id: "toggle-scenario",
        label: scenario === "w1" ? "Switch to Scale 100" : "Switch to Run 1 (12 suppliers)",
        run: () => store.setScenario(scenario === "w1" ? "scale" : "w1"),
      },
      {
        id: "toggle-worst",
        label: worstCase ? "Switch to demo data" : "Switch to worst case data",
        run: () => store.setWorstCase(!worstCase),
      },
    ];

    for (const group of snapshot.groups) {
      list.push({
        id: `group-${group.id}`,
        label: group.expanded ? `Collapse ${group.label}` : `Expand ${group.label}`,
        detail: countWord(group.nodeIds.length, "node", "nodes"),
        run: () => store.toggleGroupExpanded(group.id),
      });
    }

    const umbrella = snapshot.nodes.find((n) => n.id === "extract-umbrella");
    if (umbrella) {
      list.push({
        id: "umbrella-pixel",
        label: pixelMode
          ? "Exit Pixel mode on extract umbrella"
          : "Open Pixel mode on extract umbrella",
        detail: `${statusStyleFor(umbrella.status).word}, ${desktopLabel(umbrella.desktopId)}`,
        run: () => {
          store.openFocus(umbrella.id, { instant: true });
          store.setPixelMode(true);
        },
      });
      // No second fork while a retry or fork of the umbrella is running or already replaced it.
      if (!recoveryLocked(umbrella)) {
        list.push({
          id: "umbrella-fork",
          label: "Fork extract umbrella from checkpoint 1",
          detail: `${statusStyleFor(umbrella.status).word}, ${desktopLabel(umbrella.desktopId)}`,
          run: () => store.forkFromCp1(umbrella.id),
        });
      }
    }

    const mergeNode = snapshot.nodes.find((n) => n.id === "merge" && n.status === "hold");
    if (mergeNode) {
      list.push({
        id: "merge-approve",
        label: "Approve merge overwrite",
        detail: `${statusStyleFor(mergeNode.status).word}, ${desktopLabel(mergeNode.desktopId)}`,
        run: () => store.resolveHold("merge", "approved"),
      });
      list.push({
        id: "merge-reject",
        label: "Reject merge overwrite",
        detail: `${statusStyleFor(mergeNode.status).word}, ${desktopLabel(mergeNode.desktopId)}`,
        run: () => store.resolveHold("merge", "rejected"),
      });
    }

    for (const node of nodeSortOrder(snapshot.nodes).slice(0, 24)) {
      const subtitle = `${statusStyleFor(node.status).word}, ${desktopLabel(node.desktopId)}`;
      list.push({
        id: `select-${node.id}`,
        label: `Select ${node.name}`,
        detail: subtitle,
        run: () => store.panToNode(node.id, true),
      });
      list.push({
        id: `focus-${node.id}`,
        label: `Focus ${node.name}`,
        detail: subtitle,
        shortcut: "Enter",
        run: () => store.openFocus(node.id, { instant: true }),
      });
    }

    return list;
  }, [
    snapshot,
    previewsEnabled,
    movableLayout,
    followRun,
    pixelMode,
    scenario,
    worstCase,
    onZoomLevel,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(q) || (cmd.detail?.toLowerCase().includes(q) ?? false),
    );
  }, [commands, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const boundedIndex = Math.min(activeIndex, Math.max(0, filtered.length - 1));

  function execute(cmd: CanvasCommand | undefined) {
    if (!cmd) return;
    setOpen(false);
    cmd.run();
  }

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop data-canvas-cmdk-backdrop />
        <Dialog.Popup
          data-canvas-cmdk-popup
          aria-label="Command menu"
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setActiveIndex((i) => Math.min(filtered.length - 1, i + 1));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActiveIndex((i) => Math.max(0, i - 1));
            } else if (event.key === "Enter") {
              event.preventDefault();
              execute(filtered[boundedIndex]);
            }
          }}
        >
          <div className="flex items-center gap-2 px-4 py-3 bg-bg-surface2">
            <Command aria-hidden="true" className="text-text-secondary shrink-0" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              placeholder="Jump to node, zoom, or toggle view"
              aria-label="Filter commands"
              className="w-full min-w-0 bg-transparent type-body text-text-primary outline-none"
            />
            <kbd data-canvas-kbd>esc</kbd>
          </div>
          <div
            role="listbox"
            aria-label="Commands"
            className="overflow-auto p-2 flex flex-col gap-1"
          >
            {filtered.length === 0 ? (
              <p className="type-small text-text-tertiary px-3 py-2">No matching commands</p>
            ) : (
              filtered.map((cmd, idx) => (
                <button
                  key={cmd.id}
                  type="button"
                  role="option"
                  aria-selected={idx === boundedIndex}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => execute(cmd)}
                  className={
                    idx === boundedIndex
                      ? "w-full flex items-center justify-between gap-2 px-3 py-2 rounded-control bg-bg-surface2 text-left"
                      : "w-full flex items-center justify-between gap-2 px-3 py-2 rounded-control text-left"
                  }
                >
                  <span className="min-w-0 flex flex-col">
                    <span className="type-body-strong text-text-primary truncate">{cmd.label}</span>
                    {cmd.detail && (
                      <span className="type-small text-text-tertiary truncate">{cmd.detail}</span>
                    )}
                  </span>
                  {cmd.shortcut && <kbd data-canvas-kbd>{cmd.shortcut}</kbd>}
                </button>
              ))
            )}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
