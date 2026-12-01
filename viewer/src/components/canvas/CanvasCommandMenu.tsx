import { Dialog } from "@base-ui/react/dialog";
import { Command } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { nodeSortOrder, useCanvasStore } from "../../canvas/canvas-store.ts";
import type { CanvasSnapshot } from "../../canvas/types.ts";

export interface CanvasCommand {
  id: string;
  label: string;
  detail?: string;
  shortcut?: string;
  run: () => void;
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

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const commands = useMemo<CanvasCommand[]>(() => {
    const store = useCanvasStore.getState();
    const list: CanvasCommand[] = [
      {
        id: "zoom-card",
        label: "Zoom: Card level (default)",
        detail: "280×168 structured cards",
        run: () => onZoomLevel("card"),
      },
      {
        id: "zoom-group",
        label: "Zoom: Group level",
        detail: "Collapsed stage strips",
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
        label: followRun ? "Disable follow run" : "Enable follow run",
        shortcut: "F",
        run: () => store.setFollowRun(!followRun),
      },
      {
        id: "toggle-previews",
        label: previewsEnabled ? "Turn off live card previews" : "Turn on live card previews",
        detail: "1-2 fps mock streams on active cards",
        run: () => store.setPreviewsEnabled(!previewsEnabled),
      },
      {
        id: "toggle-movable",
        label: movableLayout
          ? "Switch to computed lineage layout"
          : "Enable movable & pinned layout",
        detail: "Persists moved/pinned coordinates in localStorage",
        run: () => store.setMovableLayout(!movableLayout),
      },
      {
        id: "reset-layout",
        label: "Reset layout to computed lineage",
        run: () => store.resetLayout(),
      },
      {
        id: "toggle-scenario",
        label:
          scenario === "w1"
            ? "Switch to Scale mode (100 nodes / 12 streams)"
            : "Switch to W1 walkthrough (12 suppliers)",
        run: () => store.setScenario(scenario === "w1" ? "scale" : "w1"),
      },
    ];

    for (const group of snapshot.groups) {
      list.push({
        id: `group-${group.id}`,
        label: group.expanded ? `Collapse ${group.label}` : `Expand ${group.label}`,
        detail: `${group.nodeIds.length} nodes`,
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
        detail: 'TARGET_MISMATCH · "Category" vs "Item #"',
        run: () => {
          store.openFocus(umbrella.id, { instant: true, tab: "decisions" });
          store.setPixelMode(true);
        },
      });
      list.push({
        id: "umbrella-fork",
        label: "Fork extract umbrella from cp1",
        run: () => store.forkFromCp1(umbrella.id),
      });
    }

    const mergeNode = snapshot.nodes.find((n) => n.id === "merge" && n.status === "hold");
    if (mergeNode) {
      list.push({
        id: "merge-approve",
        label: "Approve merge overwrite hold (q3-summary.xlsx)",
        run: () => store.resolveHold("merge", "approved"),
      });
      list.push({
        id: "merge-reject",
        label: "Reject merge overwrite hold",
        run: () => store.resolveHold("merge", "rejected"),
      });
    }

    for (const node of nodeSortOrder(snapshot.nodes).slice(0, 24)) {
      list.push({
        id: `select-${node.id}`,
        label: `Select ${node.name}`,
        detail: `${node.desktopId} · ${node.status} · ${node.appTarget}`,
        run: () => store.selectNode(node.id),
      });
      list.push({
        id: `focus-${node.id}`,
        label: `Focus ${node.name}`,
        detail: `${node.desktopId} · ${node.status} · ${node.appTarget}`,
        shortcut: "Enter",
        run: () => store.openFocus(node.id, { instant: true }),
      });
    }

    return list;
  }, [snapshot, previewsEnabled, movableLayout, followRun, pixelMode, scenario, onZoomLevel]);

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
          <div className="flex items-center gap-2 px-3 py-2 border-b border-border-default">
            <Command aria-hidden="true" className="text-text-secondary shrink-0" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              placeholder="Jump to node, zoom, steer, or toggle mode…"
              aria-label="Filter commands"
              className="w-full min-w-0 bg-transparent type-body text-text-primary outline-none"
            />
            <span data-kbd>Esc</span>
          </div>
          <div role="listbox" aria-label="Commands" className="overflow-auto p-1">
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
                      ? "w-full flex items-center justify-between gap-2 px-3 py-1 rounded-control bg-bg-surface2 text-left"
                      : "w-full flex items-center justify-between gap-2 px-3 py-1 rounded-control text-left hover:bg-bg-surface2"
                  }
                >
                  <span className="min-w-0 flex flex-col">
                    <span className="type-body-strong text-text-primary truncate">{cmd.label}</span>
                    {cmd.detail && (
                      <span className="type-data-small text-text-tertiary truncate">
                        {cmd.detail}
                      </span>
                    )}
                  </span>
                  {cmd.shortcut && <span data-kbd>{cmd.shortcut}</span>}
                </button>
              ))
            )}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
