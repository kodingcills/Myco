import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  formatNarrationTime,
  type NarrationStep,
  scrubNarration,
} from "../../canvas/agent-narration.ts";

const nothingThisStep = "Nothing shared for this step.";
const nothingThisRun = "This agent shared no reasoning for this run.";
const nothingYet = "Nothing shared yet.";

const hasVisibleText = ({ blocks }: NarrationStep) => blocks.some(({ text }) => text.trim());

export function AgentNarrationPanel({
  steps,
  selectedStep,
  onSeek,
  onBackToLive,
  simulated,
  running,
}: {
  steps: readonly NarrationStep[];
  /** The node is still working, so an empty transcript is not final. */
  running?: boolean;
  selectedStep?: number;
  onSeek: (step: NarrationStep) => void;
  onBackToLive?: () => void;
  simulated?: boolean;
}) {
  const panelId = useId();
  const list = useRef<HTMLOListElement>(null);
  const followedTop = useRef(0);
  const [following, setFollowing] = useState(Boolean(onBackToLive));

  const newest = steps.at(-1);
  const newestStep = newest?.step;
  const newestBlocks = newest?.blocks;

  // Only scroll the transcript. Moving an ancestor would also move the desktop.
  useLayoutEffect(() => {
    if (newestStep !== undefined && newestBlocks && following && list.current) {
      list.current.scrollTop = list.current.scrollHeight;
      followedTop.current = list.current.scrollTop;
    }
  }, [newestStep, newestBlocks, following]);

  return (
    <section data-agent-narration aria-label="Agent narration">
      <header>
        <div data-narration-heading>
          <h3 className="type-body-strong">Agent narration</h3>
          {onBackToLive && !following && (
            <button
              type="button"
              data-canvas-text-link
              className="type-small"
              onClick={() => {
                onBackToLive();
                setFollowing(true);
              }}
            >
              Back to live
            </button>
          )}
        </div>
        <p className="type-small text-text-secondary">
          {simulated ? "Simulated agent account." : "The agent’s own account."} Separate from run
          evidence.
        </p>
      </header>
      {steps.some(hasVisibleText) ? (
        <ol
          ref={list}
          data-narration-scroll
          onScroll={(event) => {
            if (following && Math.abs(event.currentTarget.scrollTop - followedTop.current) > 1) {
              setFollowing(false);
            }
          }}
        >
          {steps.map((entry) => {
            const { step, timestamp, offset, blocks } = entry;
            const entryId = `${panelId}-${step}`;
            return (
              <li key={step}>
                <button
                  type="button"
                  data-narration-step
                  aria-label={`Go to step ${step}`}
                  aria-describedby={`${entryId}-time ${entryId}-body`}
                  aria-current={selectedStep === step ? "step" : undefined}
                  onClick={() => {
                    setFollowing(false);
                    onSeek(entry);
                  }}
                >
                  <span data-narration-meta className="type-small">
                    <span>Step {step}</span>
                    {timestamp ? (
                      <time id={`${entryId}-time`} dateTime={timestamp} title={timestamp}>
                        {formatNarrationTime(timestamp)}
                      </time>
                    ) : (
                      <span>
                        {offset === undefined ? "Time unrecorded" : `+${offset.toFixed(1)}s`}
                      </span>
                    )}
                  </span>
                  <span id={`${entryId}-body`} data-narration-body>
                    {blocks.map(({ kind, text }, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: Transcript blocks are immutable and ordered within each step.
                      <span key={index} data-narration-text className="type-body">
                        {kind === "summary" && (
                          <span data-narration-summary className="type-small text-text-secondary">
                            Reasoning summary
                          </span>
                        )}
                        {scrubNarration(text)}
                      </span>
                    ))}
                    {!hasVisibleText(entry) && (
                      <span className="type-small text-text-secondary">{nothingThisStep}</span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="type-body text-text-secondary">
          {running ? (steps.length ? nothingYet : "Waiting for the first step.") : nothingThisRun}
        </p>
      )}
    </section>
  );
}
