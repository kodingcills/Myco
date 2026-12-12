import { Check, CircleHelp, FolderOpen, Minus, X } from "lucide-react";
import { type ChangeEvent, type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import planText from "../../../examples/planner/plan.json?raw";
import recordingText from "../../../examples/planner/recorded-goal.json?raw";
import runTraceText from "../../fixtures/plan/run-trace.json?raw";
import { ensureGeneralSansStylesheet } from "../canvas/canvas-palette.ts";
import { doneCheckText, type PlanGraph, readPlan, readRecordedGoal } from "../data/plan.ts";
import { type PlanRun, type PlanRunRead, readPlanRun, verdictDisplay } from "../data/plan-run.ts";

/** Where the recorded example lives on main; shown to the operator verbatim. */
export const PLAN_SOURCE = "examples/planner/plan.json";
export const RECORDING_SOURCE = "examples/planner/recorded-goal.json";
/** The recorded run's trace, made offline by `myco plan run` (see the fixture's README). */
export const RUN_TRACE_SOURCE = "viewer/fixtures/plan/run-trace.json";

/** A file the operator opened in this browser. `text` is `undefined` when it could not be read. */
export interface OpenedFile {
  readonly name: string;
  readonly text: string | undefined;
}

/** The operator's own plan and run trace; either may be missing while the other is open. */
export interface OpenedRun {
  readonly plan?: OpenedFile | undefined;
  readonly trace?: OpenedFile | undefined;
}

export type OpenKind = "plan" | "trace";

export interface PlanViewProps {
  /** The plan file's text; `undefined` when no plan file was found. */
  readonly planText: string | undefined;
  /** The `myco.planner.recording/1` file's text naming the goal the plan was recorded for. */
  readonly recordingText: string | undefined;
  /**
   * The `myco.planner.run-trace/1` text of a recorded run of this plan; `undefined` when no
   * trace file was found, which shows an error and no verdicts.
   */
  readonly runText?: string | undefined;
  /** The goal the operator submitted. */
  readonly goal: string;
  /** The goal field's current text (defaults to `goal`). */
  readonly draft?: string;
  readonly onDraft?: (draft: string) => void;
  readonly onSubmit?: (goal: string) => void;
  /**
   * The plan and trace the operator opened. When set, the screen shows only these files and
   * nothing from the bundled example; when `undefined`, the bundled example is shown.
   */
  readonly opened?: OpenedRun | undefined;
  /** A file the operator picked; the caller reads it in the browser and sets `opened`. */
  readonly onOpen?: (kind: OpenKind, file: File) => void;
  /** Leaves the opened files and goes back to the bundled example. */
  readonly onShowExample?: () => void;
}

/**
 * The planned-DAG screen. By default: a goal field, and the recorded plan for the recorded goal.
 * There is no live planner behind it. The only plan it can show by default is the one recorded
 * on main, and only for the exact goal it was recorded for, the same rule the CLI's recorded
 * proposer applies (`RecordedProposer` in `src/planner/propose.ts`). The operator can instead
 * open their own plan file and the run trace `myco plan run` wrote for it; the files are
 * read in the browser and never leave it.
 */
export function PlanView({
  planText: text,
  recordingText: recording,
  runText,
  goal,
  draft = goal,
  onDraft,
  onSubmit,
  opened,
  onOpen,
  onShowExample,
}: PlanViewProps) {
  const recorded = useMemo(() => readRecordedGoal(recording), [recording]);
  const plan = useMemo(() => readPlan(text), [text]);
  const run = useMemo(
    () => (plan.ok ? readPlanRun(runText, plan.plan) : undefined),
    [plan, runText],
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSubmit?.(draft);
  };
  if (opened)
    return (
      <div data-canvas-app data-plan-app>
        <header data-canvas-header>
          <span data-plan-brand>myco</span>
          <h1 data-plan-title>Your plan run</h1>
        </header>
        <main data-plan-main>
          <RunOpener opened={opened} onOpen={onOpen} onShowExample={onShowExample} />
          <OpenedRunBody opened={opened} />
        </main>
      </div>
    );
  return (
    <div data-canvas-app data-plan-app>
      <header data-canvas-header>
        <span data-plan-brand>myco</span>
        <h1 data-plan-title>Plan a goal</h1>
      </header>
      <main data-plan-main>
        <RunOpener opened={undefined} onOpen={onOpen} onShowExample={onShowExample} />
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
          <p>
            <span data-plan-strong>Recorded run.</span> Each step's verdict comes from the trace in{" "}
            {RUN_TRACE_SOURCE}, recorded offline by myco plan run with the example's scripted agent.
            The real gate decided each step against fixture state; nothing runs here.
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
          run={run}
          onUseRecorded={recorded.ok ? () => onSubmit?.(recorded.goal) : undefined}
        />
      </main>
    </div>
  );
}

/**
 * Opens the operator's own plan and run trace. The picked file goes to `onOpen` and is read in
 * the browser: nothing is uploaded.
 */
function RunOpener({
  opened,
  onOpen,
  onShowExample,
}: {
  opened: OpenedRun | undefined;
  onOpen: ((kind: OpenKind, file: File) => void) | undefined;
  onShowExample: (() => void) | undefined;
}) {
  const planInput = useRef<HTMLInputElement>(null);
  const traceInput = useRef<HTMLInputElement>(null);
  const picked = (kind: OpenKind) => (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    // Clear the input so picking the same file again still reads it afresh.
    event.currentTarget.value = "";
    if (file) onOpen?.(kind, file);
  };
  return (
    <section data-plan-open aria-label="Open your own run">
      <p>
        <span data-plan-strong>Open your own run.</span> Open a plan file and the run trace that
        myco plan run wrote for it. The files are read in this browser only: nothing is uploaded and
        no model call is made.
      </p>
      <div data-plan-open-actions>
        <button data-canvas-btn type="button" onClick={() => planInput.current?.click()}>
          <FolderOpen aria-hidden="true" />
          Open plan
        </button>
        <button data-canvas-btn type="button" onClick={() => traceInput.current?.click()}>
          <FolderOpen aria-hidden="true" />
          Open run trace
        </button>
        {opened ? (
          <button data-canvas-btn data-ghost="true" type="button" onClick={onShowExample}>
            Show the recorded example
          </button>
        ) : null}
      </div>
      {opened?.plan ? (
        <p data-plan-opened-file>
          <span data-plan-muted>Plan file </span>
          <span data-plan-strong>{opened.plan.name}</span>
        </p>
      ) : null}
      {opened?.trace ? (
        <p data-plan-opened-file>
          <span data-plan-muted>Run trace </span>
          <span data-plan-strong>{opened.trace.name}</span>
        </p>
      ) : null}
      <input
        ref={planInput}
        hidden
        type="file"
        accept=".json,application/json"
        aria-label="Plan file to open"
        onChange={picked("plan")}
      />
      <input
        ref={traceInput}
        hidden
        type="file"
        accept=".json,application/json"
        aria-label="Run trace to open"
        onChange={picked("trace")}
      />
    </section>
  );
}

/**
 * The operator's opened plan, with the verdicts of the opened trace. Only the opened files are
 * read here, with the same readers as the bundled example, so nothing is shown as verified
 * unless the opened trace verifies it for this plan.
 */
function OpenedRunBody({ opened }: { opened: OpenedRun }) {
  const { plan: planFile, trace: traceFile } = opened;
  const plan = useMemo(() => {
    if (planFile === undefined) return undefined;
    if (planFile.text === undefined)
      return { ok: false as const, problem: `${planFile.name} could not be read` };
    return readPlan(planFile.text);
  }, [planFile]);
  const run = useMemo((): PlanRunRead | undefined => {
    if (plan?.ok !== true || traceFile === undefined) return undefined;
    if (traceFile.text === undefined)
      return { ok: false, problem: `${traceFile.name} could not be read` };
    return readPlanRun(traceFile.text, plan.plan);
  }, [plan, traceFile]);
  if (plan === undefined)
    return (
      <p data-plan-status role="status">
        Open the plan file this run trace was written for.
      </p>
    );
  if (!plan.ok) return <Problem title="Can't read this plan" detail={plan.problem} />;
  return (
    <>
      {traceFile === undefined ? (
        <p data-plan-status role="status">
          No run trace is open, so no step shows a verdict.
        </p>
      ) : null}
      {run?.ok === false ? (
        <Problem title="Can't read this run trace" detail={run.problem} />
      ) : null}
      {run?.ok ? (
        <p data-plan-muted data-plan-run-line>
          Run {run.run.runId}, exit {run.run.exitCode} {run.run.exitName}
        </p>
      ) : null}
      <PlanDag plan={plan.plan} run={run?.ok ? run.run : undefined} />
    </>
  );
}

function PlanBody({
  goal,
  recorded,
  plan,
  run,
  onUseRecorded,
}: {
  goal: string;
  recorded: ReturnType<typeof readRecordedGoal>;
  plan: ReturnType<typeof readPlan>;
  run: PlanRunRead | undefined;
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
  return (
    <>
      {run?.ok === false ? (
        <Problem title="Can't read the recorded run" detail={run.problem} />
      ) : null}
      {run?.ok ? (
        <p data-plan-muted data-plan-run-line>
          Recorded run {run.run.runId}, exit {run.run.exitCode} {run.run.exitName}
        </p>
      ) : null}
      <PlanDag plan={plan.plan} run={run?.ok ? run.run : undefined} />
    </>
  );
}

const VERDICT_GLYPHS = {
  Verified: Check,
  Refuted: X,
  Uncertain: CircleHelp,
  "Not accepted": CircleHelp,
  "No verdict": Minus,
} as const;

/** A step's recorded verdict: glyph, word and colour together, never colour alone. */
function StepVerdictLine({ display }: { display: ReturnType<typeof verdictDisplay> }) {
  const Icon = VERDICT_GLYPHS[display.label];
  return (
    <div data-plan-verdict-block>
      <p data-plan-verdict={display.label}>
        <Icon aria-hidden="true" />
        <span>{display.label}</span>
      </p>
      <p data-plan-verdict-detail>{display.detail}</p>
    </div>
  );
}

function Problem({ title, detail }: { title: string; detail: string }) {
  return (
    <div data-plan-status role="alert">
      <h2 data-plan-title>{title}</h2>
      <p data-plan-detail>{detail}</p>
    </div>
  );
}

function PlanDag({
  plan,
  run,
}: {
  plan: PlanGraph;
  /** The recorded run, only when its trace was read and matched this plan. */
  run: PlanRun | undefined;
}) {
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
              {run ? <StepVerdictLine display={verdictDisplay(run.verdicts.get(step.id))} /> : null}
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

/**
 * `#/plan`: the planned-DAG screen for the recorded example on main, or for a plan and run trace
 * the operator opens. Opened files are read with `File.text()` in the browser; nothing is sent
 * anywhere.
 */
export function PlanApp() {
  const recorded = useMemo(() => readRecordedGoal(recordingText), []);
  const initial = recorded.ok ? recorded.goal : "";
  const [goal, setGoal] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [opened, setOpened] = useState<OpenedRun | undefined>(undefined);
  // The latest pick of each kind wins, even if an earlier, slower read finishes after it.
  const picks = useRef({ plan: 0, trace: 0 });
  useEffect(() => {
    ensureGeneralSansStylesheet();
  }, []);
  const open = (kind: OpenKind, file: File) => {
    const pick = ++picks.current[kind];
    file.text().then(
      (text) => settle(text),
      () => settle(undefined),
    );
    function settle(text: string | undefined) {
      if (picks.current[kind] !== pick) return;
      setOpened((previous) => ({ ...previous, [kind]: { name: file.name, text } }));
    }
  };
  return (
    <PlanView
      planText={planText}
      recordingText={recordingText}
      runText={runTraceText}
      goal={goal}
      draft={draft}
      onDraft={setDraft}
      onSubmit={(next) => {
        setDraft(next);
        setGoal(next);
      }}
      opened={opened}
      onOpen={open}
      onShowExample={() => {
        picks.current.plan++;
        picks.current.trace++;
        setOpened(undefined);
      }}
    />
  );
}
