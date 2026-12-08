import { Dialog } from "@base-ui/react/dialog";
import { Command } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { statusStyleFor } from "../../canvas/canvas-renderer.ts";
import { nodeSortOrder, useCanvasStore } from "../../canvas/canvas-store.ts";
import { ActionGuards } from "../../canvas/consent-guard.ts";
import { recoveryLocked } from "../../canvas/run-verdict.ts";
import type { CanvasSnapshot } from "../../canvas/types.ts";
import { desktopLabel } from "../../canvas/w1-timeline.ts";
import { GuardedButton } from "./GuardedButton.tsx";

export interface CanvasCommand {
  id: string;
  label: string;
  detail?: string;
  shortcut?: string;
  /** Gate-affecting or recovery action that can appear without operator input: consent guard. */
  guarded?: boolean;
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
  // The highlight follows the item, never the row number: a row inserted above it (the merge
  // Approve arriving at the hold) must not slide under Enter.
  const [activeId, setActiveId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const guardsRef = useRef<ActionGuards | null>(null);
  if (!guardsRef.current) guardsRef.current = new ActionGuards();
  const guards = guardsRef.current;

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
          guarded: true,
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
        guarded: true,
        run: () => store.resolveHold("merge", "approved"),
      });
      list.push({
        id: "merge-reject",
        label: "Reject merge overwrite",
        detail: `${statusStyleFor(mergeNode.status).word}, ${desktopLabel(mergeNode.desktopId)}`,
        guarded: true,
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
      setActiveId(null);
      requestAnimationFrame(() => inputRef.current?.focus());
    } else {
      guards.clear();
    }
  }, [open, guards]);

  // A guarded row is armed the moment it is visible in the list (opening, filtering or playback
  // can all make it appear); a row that leaves the list is forgotten and re-armed if it returns.
  if (open) for (const cmd of filtered) if (cmd.guarded) guards.ensure(cmd.id, performance.now());
  useLayoutEffect(() => {
    if (!open) return;
    guards.sync(
      filtered.filter((cmd) => cmd.guarded).map((cmd) => cmd.id),
      performance.now(),
    );
  }, [open, filtered, guards]);

  const activeCmd = filtered.find((cmd) => cmd.id === activeId) ?? filtered[0];
  // Pin the highlight to an item id as soon as there is one, so later insertions cannot move it.
  useLayoutEffect(() => {
    if (activeCmd && activeCmd.id !== activeId) setActiveId(activeCmd.id);
  }, [activeCmd, activeId]);

  function moveHighlight(delta: number) {
    if (filtered.length === 0) return;
    const index = activeCmd ? filtered.indexOf(activeCmd) : 0;
    const next = filtered[Math.min(filtered.length - 1, Math.max(0, index + delta))];
    if (next) setActiveId(next.id);
  }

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
              moveHighlight(1);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              moveHighlight(-1);
            } else if (event.key === "Enter") {
              event.preventDefault();
              // A row that is itself a focused button handles its own Enter through its guard.
              if (event.target instanceof HTMLButtonElement) return;
              if (!activeCmd) return;
              if (
                activeCmd.guarded &&
                !guards.keyActivate(activeCmd.id, performance.now(), event.repeat)
              ) {
                return;
              }
              execute(activeCmd);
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
                setActiveId(null);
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
              filtered.map((cmd) => {
                const selected = cmd.id === activeCmd?.id;
                const rowProps = {
                  role: "option",
                  "aria-selected": selected,
                  "data-command-id": cmd.id,
                  // Only a real pointer movement moves the highlight, not a row sliding under it.
                  onPointerMove: (event: React.PointerEvent) => {
                    if (event.movementX !== 0 || event.movementY !== 0) setActiveId(cmd.id);
                  },
                  className: selected
                    ? "w-full flex items-center justify-between gap-2 px-3 py-2 rounded-control bg-bg-surface2 text-left"
                    : "w-full flex items-center justify-between gap-2 px-3 py-2 rounded-control text-left",
                };
                const content = (
                  <>
                    <span className="min-w-0 flex flex-col">
                      <span className="type-body-strong text-text-primary truncate">
                        {cmd.label}
                      </span>
                      {cmd.detail && (
                        <span className="type-small text-text-tertiary truncate">{cmd.detail}</span>
                      )}
                    </span>
                    {cmd.shortcut && <kbd data-canvas-kbd>{cmd.shortcut}</kbd>}
                  </>
                );
                return cmd.guarded ? (
                  <GuardedButton
                    key={cmd.id}
                    action={cmd.id}
                    guard={guards.ensure(cmd.id, performance.now())}
                    onActivate={() => execute(cmd)}
                    {...rowProps}
                  >
                    {content}
                  </GuardedButton>
                ) : (
                  <button key={cmd.id} type="button" onClick={() => execute(cmd)} {...rowProps}>
                    {content}
                  </button>
                );
              })
            )}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
