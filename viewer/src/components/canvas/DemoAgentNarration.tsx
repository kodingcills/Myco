import { useState } from "react";
import type { NarrationBlock, NarrationStep } from "../../canvas/agent-narration.ts";
import type { SemanticAction } from "../../canvas/types.ts";
import { AgentNarrationPanel } from "./AgentNarrationPanel.tsx";

const noNarration: readonly NarrationBlock[] = [];
const acmeNarration: Record<string, readonly NarrationBlock[]> = {
  "acme-a1": [
    {
      kind: "message",
      text: "I’ll open the supplier workbook and find the quarter’s price sheet.",
    },
  ],
  "acme-a2": [
    {
      kind: "message",
      text: "I found the price table. I’ll read the item and unit price columns.",
    },
    { kind: "summary", text: "The header row identifies the columns I need for the extract." },
  ],
  "acme-a4": [{ kind: "message", text: "I’ll save the workbook with the updated unit price." }],
};

export function DemoAgentNarration({
  actions,
  live,
  running,
  timeline,
  onSeek,
  onResume,
}: {
  actions: readonly SemanticAction[];
  live: boolean;
  running: boolean;
  timeline: number;
  onSeek: (offset: number) => void;
  onResume: (offset: number) => void;
}) {
  const [seen, setSeen] = useState({ timeline, actions });
  // A seek rewinds the desktop while the transcript keeps the steps that already arrived.
  if (timeline > seen.timeline || (timeline === seen.timeline && actions !== seen.actions)) {
    setSeen({ timeline, actions });
  }
  const current = actions.filter((action) => !action.isOperator && action.atSec !== undefined);
  const steps: NarrationStep[] = seen.actions
    .filter((action) => !action.isOperator && action.atSec !== undefined)
    .toSorted((a, b) => (a.atSec ?? 0) - (b.atSec ?? 0))
    .map(({ id, atSec }, index) => ({
      step: index + 1,
      offset: atSec,
      blocks: acmeNarration[id] ?? noNarration,
    }));
  const selectedOffset = current.reduce((latest, { atSec }) => Math.max(latest, atSec ?? 0), -1);
  return (
    <AgentNarrationPanel
      steps={steps}
      selectedStep={steps.findLast(({ offset }) => offset === selectedOffset)?.step}
      onSeek={({ offset }) => {
        if (offset !== undefined) onSeek(offset);
      }}
      onBackToLive={live ? () => onResume(seen.timeline) : undefined}
      running={running}
      simulated
    />
  );
}
