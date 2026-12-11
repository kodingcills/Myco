import { type FormEvent, useEffect, useMemo, useState } from "react";
import planText from "../../../examples/planner/plan.json?raw";
import recordingText from "../../../examples/planner/recorded-goal.json?raw";
import { ensureGeneralSansStylesheet } from "../canvas/canvas-palette.ts";
import { doneCheckText, type PlanGraph, readPlan, readRecordedGoal } from "../data/plan.ts";

/** Where the recorded example lives on main; shown to the operator verbatim. */
export const PLAN_SOURCE = "examples/planner/plan.json";
export const RECORDING_SOURCE = "examples/planner/recorded-goal.json";

export interface PlanViewProps {
  /** The plan file's text; `undefined` when no plan file was found. */
  readonly planText: string | undefined;
  /** The `myco.planner.recording/1` file's text naming the goal the plan was recorded for. */
  readonly recordingText: string | undefined;
  /** The goal the operator submitted. */
  readonly goal: string;
  /** The goal field's current text (defaults to `goal`). */
  readonly draft?: string;
  readonly onDraft?: (draft: string) => void;
  readonly onSubmit?: (goal: string) => void;
}

/**
 * The planned-DAG screen: a goal field, and the recorded plan for the recorded goal. There is
 * no live planner behind it. The only plan it can show is the one recorded on main, and only
 * for the exact goal it was recorded for, the same rule the CLI's recorded proposer applies
 * (`RecordedProposer` in `src/planner/propose.ts`).
 */
export function PlanView({
  planText: text,
  recordingText: recording,
  goal,
  draft = goal,
  onDraft,
  onSubmit,
}: PlanViewProps) {
  const recorded = useMemo(() => readRecordedGoal(recording), [recording]);
  const plan = useMemo(() => readPlan(text), [text]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSubmit?.(draft);
  };
  return (
    <div data-canvas-app data-plan-app>
      <header data-canvas-header>
        <span data-plan-brand>myco</span>
        <h1 data-plan-title>Plan a goal</h1>
      </header>
      <main data-plan-main>
        <form data-plan-goal onSubmit={submit}>
          <label data-plan-label htmlFor="plan-goal">
            Goal
          </label>
          <input
            id="plan-goal"
            data-plan-input
            type="text"
            value={draft}
            autoComplete="off"
            onChange={(event) => onDraft?.(event.target.value)}
          />
          <button data-canvas-btn type="submit">
            Show plan
          </button>
        </form>
        <section data-plan-note aria-label="About this plan">
          <p>
            <span data-plan-strong>Recorded example.</span> No model is called here: the viewer
            shows the plan recorded in {PLAN_SOURCE} for the goal recorded in {RECORDING_SOURCE}.
          </p>
          {recorded.ok ? (
            <p>
              <span data-plan-muted>Recorded goal </span>
              <span data-plan-recorded-goal>{recorded.goal}</span>
            </p>
          ) : null}
        </section>
        <PlanBody
          goal={goal}
          recorded={recorded}
          plan={plan}
          onUseRecorded={recorded.ok ? () => onSubmit?.(recorded.goal) : undefined}
        />
      </main>
    </div>
  );
}

function PlanBody({
  goal,
  recorded,
  plan,
  onUseRecorded,
}: {
  goal: string;
  recorded: ReturnType<typeof readRecordedGoal>;
  plan: ReturnType<typeof readPlan>;
  onUseRecorded: (() => void) | undefined;
}) {
  if (!recorded.ok)
    return <Problem title="Can't read the recorded goal" detail={recorded.problem} />;
  if (goal.trim() === "")
    return (
      <p data-plan-status role="status">
        Type a goal to see its plan.
      </p>
    );
  if (goal !== recorded.goal)
    return (
      <div data-plan-status role="status">
        <p>No plan is recorded for this goal.</p>
        <p data-plan-muted>
          Only the recorded goal has a plan, and the viewer does not propose new ones.
        </p>
        {onUseRecorded ? (
          <button data-canvas-btn data-ghost="true" type="button" onClick={onUseRecorded}>
            Use the recorded goal
          </button>
        ) : null}
      </div>
    );
  if (!plan.ok) return <Problem title="Can't read this plan" detail={plan.problem} />;
  return <PlanDag plan={plan.plan} />;
}

function Problem({ title, detail }: { title: string; detail: string }) {
  return (
    <div data-plan-status role="alert">
      <h2 data-plan-title>{title}</h2>
      <p data-plan-detail>{detail}</p>
    </div>
  );
}

function PlanDag({ plan }: { plan: PlanGraph }) {
  const columns = Math.max(...plan.layer.values()) + 1;
  // Steps in column order, keeping the file's order within a column.
  const placed = plan.steps
    .map((step, index) => ({ step, index, column: plan.layer.get(step.id) ?? 0 }))
    .sort((a, b) => a.column - b.column || a.index - b.index);
  const rowOf = new Map<string, number>();
  const used = new Map<number, number>();
  for (const { step, column } of placed) {
    const row = used.get(column) ?? 0;
    rowOf.set(step.id, row);
    used.set(column, row + 1);
  }
  const rows = Math.max(...used.values());
  const centre = (id: string) => [(plan.layer.get(id) ?? 0) + 0.5, (rowOf.get(id) ?? 0) + 0.5];
  const label = plan.edges.length
    ? `Dependencies: ${plan.edges.map(([from, to]) => `${from} to ${to}`).join(", ")}`
    : "Dependencies: none";
  return (
    <section data-plan-dag aria-label="Planned steps">
      <p data-plan-muted>
        {plan.steps.length} {plan.steps.length === 1 ? "step" : "steps"}, left to right in
        dependency order
      </p>
      <div data-plan-grid>
        <svg
          data-plan-edges
          role="img"
          aria-label={label}
          viewBox={`0 0 ${columns} ${rows}`}
          preserveAspectRatio="none"
        >
          {plan.edges.map(([from, to]) => {
            const [x1, y1] = centre(from);
            const [x2, y2] = centre(to);
            return (
              <line
                key={`${from}->${to}`}
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
        </svg>
        <ol
          data-plan-nodes
          style={{
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
          }}
        >
          {placed.map(({ step, column }) => (
            <li
              data-plan-node
              key={step.id}
              aria-label={`Step ${step.id}`}
              style={{ gridColumn: column + 1, gridRow: (rowOf.get(step.id) ?? 0) + 1 }}
            >
              <p data-plan-step-id>{step.id}</p>
              <p data-plan-instruction>{step.instruction}</p>
              <p data-plan-muted>
                {step.dependsOn.length === 0 ? "Runs first" : `After ${step.dependsOn.join(", ")}`}
              </p>
              <p data-plan-done-check>{doneCheckText(step.doneCheck)}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

/** `#/plan`: the planned-DAG screen for the recorded example on main. */
export function PlanApp() {
  const recorded = useMemo(() => readRecordedGoal(recordingText), []);
  const initial = recorded.ok ? recorded.goal : "";
  const [goal, setGoal] = useState(initial);
  const [draft, setDraft] = useState(initial);
  useEffect(() => {
    ensureGeneralSansStylesheet();
  }, []);
  return (
    <PlanView
      planText={planText}
      recordingText={recordingText}
      goal={goal}
      draft={draft}
      onDraft={setDraft}
      onSubmit={(next) => {
        setDraft(next);
        setGoal(next);
      }}
    />
  );
}
