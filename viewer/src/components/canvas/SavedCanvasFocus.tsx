import { useEffect, useMemo } from "react";
import { type NarrationStep, providerNarration } from "../../canvas/agent-narration.ts";
import { CANVAS_FONT_FAMILY, ensureGeneralSansStylesheet } from "../../canvas/canvas-palette.ts";
import type { StepRow } from "../../data/steps.ts";
import { type OpenedRun, useViewer } from "../../store.ts";
import { BitmapCanvas, Screenshots, useScreenshotAsset } from "../Screenshots.tsx";
import { Scrubber } from "../Scrubber.tsx";
import { AgentNarrationPanel } from "./AgentNarrationPanel.tsx";

function RecordedDesktop({ row }: { row?: StepRow }) {
  const image = useScreenshotAsset(row?.screenshot?.value, "original", true);
  const label = `Desktop frame for step ${row?.step}`;
  return (
    <div data-focus-frame data-recorded-frame data-frame-step={row?.step}>
      {image.kind === "ready" &&
        ("bitmap" in image ? (
          <BitmapCanvas bitmap={image.bitmap} label={label} />
        ) : (
          <img src={image.url} alt={label} />
        ))}
      {image.kind !== "ready" && (
        <p role="status" className="type-body text-text-secondary">
          {image.kind === "loading" ? "Loading desktop frame" : "No desktop frame recorded"}
        </p>
      )}
    </div>
  );
}

export function SavedCanvasFocus({
  run,
  rows,
  index,
  digits,
  onClose,
}: {
  run: OpenedRun;
  rows: StepRow[];
  index: Map<number, number>;
  digits: number;
  onClose: () => void;
}) {
  const selected = useViewer((state) => state.selection.step);
  const selectStep = useViewer((state) => state.selectStep);
  const row = rows[index.get(selected ?? -1) ?? 0];
  const steps = useMemo<NarrationStep[]>(
    () =>
      rows
        .map((row) => {
          let timestamp = row.timestamp;
          const narration = row.events.flatMap(({ kind, event }) => {
            if (kind !== "extended") return [];
            const content = providerNarration(event);
            if (content.length && typeof event.timestamp === "string")
              timestamp ??= event.timestamp;
            return content;
          });
          const time = Date.parse(timestamp ?? "");
          return {
            step: row.step,
            timestamp: Number.isFinite(time) ? new Date(time).toISOString() : undefined,
            blocks: narration,
          };
        })
        .sort((a, b) => a.step - b.step),
    [rows],
  );

  useEffect(() => {
    ensureGeneralSansStylesheet();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div data-canvas-app>
      <Screenshots files={run.files}>
        <section data-canvas-focus-shell data-recorded-focus aria-label="Focus view of saved run">
          <div data-canvas-focus-body>
            <div data-canvas-focus-main>
              <header data-canvas-focus-header>
                <h2 className="type-body-strong truncate">{run.name}</h2>
                <button type="button" data-canvas-btn className="type-small" onClick={onClose}>
                  Back to run
                </button>
              </header>
              <div data-canvas-focus-stage>
                <RecordedDesktop row={row} />
              </div>
              <Scrubber
                rows={rows}
                index={index}
                digits={digits}
                fontFamily={CANVAS_FONT_FAMILY}
                canvasPalette
              />
            </div>
            <aside data-canvas-focus-rail aria-label="Run details">
              <AgentNarrationPanel
                steps={steps}
                selectedStep={row?.step}
                onSeek={({ step }) => selectStep(step)}
              />
            </aside>
          </div>
        </section>
      </Screenshots>
    </div>
  );
}
