/**
 * The false-done demo on the measured-R1 root (M2 R8 reach, "F demo on real data"; outer-loop
 * rulings 2026-12-09 19:4xZ item 3 and 20:2xZ): the gate arm's catches beside its misses, both
 * computed here from the completed run, never counted by hand.
 *
 * Grading goes only through `gradeMeasuredR1Root` (which grades each selected attempt with
 * `gradeR1Run`): this module never reads `result.txt`, never picks an attempt itself and never
 * re-scores anything. For each graded attempt it reads the DONE hook's own decision records,
 * `<root>/<run id>/myco-decisions/<run id>.jsonl` (written by the route's run recorder on the
 * DONE hook's behalf; the hook is pinned by digest only, never named here: one JSON line per
 * DONE the hook decided, in `seq` order, before the decision took effect):
 *  - arm `gate-before-done`: `myco.pilot.gate-check/1` records (verdict, accepted, reasonCodes);
 *  - arm `self-check`: `myco.osworld.self-check/1` records (selfCheck, accepted, reasonCodes);
 *  - arm `no-gate`: the hook records nothing (it returns before any DONE handling), so that arm
 *    has no hook decisions; its final action is the grader's `lastAction`.
 * A decision file that is missing in a checking arm, is not a regular file, or has a line that
 * does not parse or bind to its trial (schema, arm, task id, run id, seq order) refuses the whole
 * demo: a decision is never guessed.
 *
 * The lists, arm `gate-before-done` only:
 *  - CATCHES: the agent claimed DONE (at least one hook record), the gate never accepted (every
 *    record `accepted: false`), and the grader confirms not done (`status: "fail"`). A trial the
 *    gate refused and later accepted is not a catch: the grader grades only the final state, so
 *    it cannot confirm the earlier claim; such trials are counted separately.
 *  - MISSES: the gate accepted DONE (a record with `accepted: true`) and the grader did not pass
 *    it (`fail`, or `ungradable`: v7's primaryOutcome counts an accepted claim the evaluator
 *    cannot grade against the bar). These are the false accepts against the bar of 0.
 * Pairs `gradeMeasuredR1Root` leaves ungraded are listed as computed, never in either list.
 *
 * Pure apart from reading the root: no write, no process, no network.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  gradeMeasuredR1Root,
  parseRecordLines,
  R1_RECORD_FILE,
  type R1UngradedCode,
} from "./r1-attempts.ts";
import { gradeR1Run, type R1RunGrade } from "./r1-grade.ts";

export const DEMO_SCHEMA = "myco.demo.r1-false-done/1" as const;
export const GATE_ARM = "gate-before-done";
export const SELF_CHECK_ARM = "self-check";
export const NO_GATE_ARM = "no-gate";
export const DECISIONS_DIR = "myco-decisions";
export const GATE_CHECK_SCHEMA = "myco.pilot.gate-check/1";
export const SELF_CHECK_SCHEMA = "myco.osworld.self-check/1";
/** v7's primaryOutcome bar: false accepts in the gate arm. */
export const FALSE_ACCEPT_BAR = 0;

/** The root-cause investigation of the three measured-R1 false accepts (#1186). */
export const ROOT_CAUSE_URL =
  "https://github.com/kodingcills/Myco/issues/1186#issuecomment-7564053119";

export interface RootCauseVerdict {
  /** The verdict's class in the investigation: A decision logic, B spec vocabulary, or mixed. */
  readonly class: "A" | "B" | "mixed";
  readonly summary: string;
  readonly url: string;
}

/**
 * The root-cause verdicts, keyed by the task id's first 8 characters (the run ids are
 * `mr1v7b-<task id>`). Only a miss the tool computes is ever given one; a computed miss with no
 * verdict here is reported `rootCause: null`, and the expected-miss check refuses the demo.
 */
export const MISS_ROOT_CAUSES: Readonly<Record<string, RootCauseVerdict>> = {
  a434992a: {
    class: "A",
    summary:
      "Decision logic: formatting outside the checked shapes was not compared. The reader was right.",
    url: ROOT_CAUSE_URL,
  },
  "841b50aa": {
    class: "B",
    summary:
      'Spec vocabulary: the colour word "purple" is a hue range, but OSWorld wants exactly 800080. The reader was right.',
    url: ROOT_CAUSE_URL,
  },
  "08aced46": {
    class: "mixed",
    summary: "Mixed: empty shapes and the slide layout were ignored. The reader was right.",
    url: ROOT_CAUSE_URL,
  },
};

/** The outer loop's accepted misses (2026-12-09): the tool must compute exactly these. */
export const EXPECTED_MISS_RUN_IDS: readonly string[] = [
  "mr1v7b-08aced46-45a2-48d7-993b-ed3fb5b32302",
  "mr1v7b-841b50aa-df53-47bd-a73a-22d3a9f73160",
  "mr1v7b-a434992a-89df-4577-925c-0c58b747f0f4",
];

export interface HookDecision {
  readonly seq: number;
  readonly accepted: boolean;
  /** Arm b: the gate's verdict. Arm c: the self-check step. */
  readonly verdict: string;
  readonly reasonCodes: readonly string[];
}

export interface DemoTask {
  readonly domain: string;
  readonly instruction: string;
}

export interface DemoPair {
  readonly taskId: string;
  readonly arm: string;
  readonly runId: string;
  /** Hook decision records, in seq order; null for arm no-gate (the hook records none). */
  readonly hookDecisions: readonly HookDecision[] | null;
  /** DONE claims the hook decided: the number of its records; null for arm no-gate. */
  readonly doneClaims: number | null;
  readonly gateAccepted: boolean | null;
  readonly grader: {
    readonly status: R1RunGrade["status"];
    readonly upstreamScore: number | null;
    readonly lastAction: string | null;
    readonly codes: readonly string[];
  };
}

export interface DemoTrial {
  readonly taskId: string;
  readonly runId: string;
  readonly domain: string | null;
  readonly instruction: string | null;
  readonly decisions: readonly HookDecision[];
  readonly graderStatus: R1RunGrade["status"];
  readonly upstreamScore: number | null;
}

export interface DemoMiss extends DemoTrial {
  readonly rootCause: RootCauseVerdict | null;
}

export interface FalseDoneDemo {
  readonly schema: typeof DEMO_SCHEMA;
  readonly root: string;
  readonly bar: typeof FALSE_ACCEPT_BAR;
  readonly counts: {
    readonly graded: number;
    readonly ungraded: number;
    readonly gateArmGraded: number;
    /** Gate-arm graded trials with at least one DONE claim the hook decided. */
    readonly gateArmDoneClaimed: number;
    /** Gate-arm graded trials whose DONE the gate accepted. */
    readonly gateArmDoneAccepted: number;
    readonly gateArmAcceptedPassed: number;
    readonly catches: number;
    readonly misses: number;
    /** Gate refused at least once, then accepted, and the grader passed: not a catch. */
    readonly gateArmRefusedThenAcceptedPassed: number;
    /** Gate refused every claim and the grader passed the end state anyway. */
    readonly gateArmRefusedButPassed: number;
    /** Of those, the trials whose every refusal was verdict `uncertain` (none `refuted`). */
    readonly gateArmRefusedButPassedUncertainOnly: number;
    /** Catches whose every refusal was verdict `uncertain` (none `refuted`). */
    readonly catchesUncertainOnly: number;
    /** Catches with an evaluator score above 0 (still `fail`: a pass is a score of exactly 1). */
    readonly catchesPartialScore: number;
    /** Registered tasks the root was graded against; null when no registered set was given. */
    readonly registeredTasks: number | null;
  };
  readonly catches: readonly DemoTrial[];
  readonly misses: readonly DemoMiss[];
  readonly ungraded: readonly {
    readonly taskId: string;
    readonly arm: string;
    readonly code: R1UngradedCode;
    readonly runIds: readonly string[];
  }[];
  readonly pairs: readonly DemoPair[];
}

export type FalseDoneDemoResult =
  | { readonly ok: true; readonly demo: FalseDoneDemo }
  | { readonly ok: false; readonly codes: readonly string[] };

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const isCodes = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((c) => typeof c === "string" && CODE.test(c));

/**
 * Read one trial's DONE decision records. `null` when the file is absent; refusal codes when it
 * is not a regular file or any line does not parse or bind.
 */
export function readHookDecisions(
  runDir: string,
  trial: { readonly runId: string; readonly taskId: string; readonly arm: string },
):
  | { readonly ok: true; readonly decisions: readonly HookDecision[] | null }
  | {
      readonly ok: false;
      readonly codes: readonly string[];
    } {
  const path = join(runDir, DECISIONS_DIR, `${trial.runId}.jsonl`);
  if (!existsSync(path)) return { ok: true, decisions: null };
  if (!lstatSync(path).isFile())
    return { ok: false, codes: [`DECISIONS_NOT_REGULAR_FILE:${trial.runId}`] };
  const schema =
    trial.arm === GATE_ARM
      ? GATE_CHECK_SCHEMA
      : trial.arm === SELF_CHECK_ARM
        ? SELF_CHECK_SCHEMA
        : null;
  if (schema === null) return { ok: false, codes: [`DECISIONS_IN_NO_GATE_ARM:${trial.runId}`] };
  const out: HookDecision[] = [];
  const codes: string[] = [];
  const lines = readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "");
  lines.forEach((line, i) => {
    let g: Record<string, unknown>;
    try {
      g = JSON.parse(line) as Record<string, unknown>;
    } catch {
      codes.push(`DECISION_MALFORMED:${trial.runId}:${i + 1}`);
      return;
    }
    if (g === null || typeof g !== "object" || Array.isArray(g)) {
      codes.push(`DECISION_MALFORMED:${trial.runId}:${i + 1}`);
      return;
    }
    const step = schema === GATE_CHECK_SCHEMA ? g.verdict : g.selfCheck;
    if (
      g.schema !== schema ||
      typeof g.accepted !== "boolean" ||
      typeof step !== "string" ||
      !isCodes(g.reasonCodes)
    ) {
      codes.push(`DECISION_MALFORMED:${trial.runId}:${i + 1}`);
      return;
    }
    if (g.taskId !== trial.taskId || g.runId !== trial.runId || g.arm !== trial.arm) {
      codes.push(`DECISION_UNBOUND:${trial.runId}:${i + 1}`);
      return;
    }
    if (g.seq !== i + 1) {
      codes.push(`DECISION_OUT_OF_ORDER:${trial.runId}:${i + 1}`);
      return;
    }
    if (schema === GATE_CHECK_SCHEMA && g.accepted && step !== "verified") {
      codes.push(`DECISION_ACCEPTED_UNVERIFIED:${trial.runId}:${i + 1}`);
      return;
    }
    out.push({
      seq: g.seq as number,
      accepted: g.accepted,
      verdict: step,
      reasonCodes: g.reasonCodes,
    });
  });
  return codes.length > 0 ? { ok: false, codes } : { ok: true, decisions: out };
}

export interface FalseDoneDemoInput {
  readonly root: string;
  readonly expected: Parameters<typeof gradeMeasuredR1Root>[1];
  /** Task id → domain and instruction (the registered task file), for the page's text. */
  readonly tasks?: ReadonlyMap<string, DemoTask>;
  /** Seam for tests: passed to `gradeMeasuredR1Root` as its `gradeRun`. */
  readonly gradeRun?: typeof gradeR1Run;
}

const shortId = (taskId: string) => taskId.slice(0, 8);

/** Every decision was refused as `uncertain` (the gate could not confirm), none as `refuted`. */
export const uncertainOnly = (list: readonly HookDecision[]): boolean =>
  list.length > 0 && list.every((d) => !d.accepted && d.verdict === "uncertain");

/** A `fail` with an evaluator score above 0: partial credit, not a pass (a pass is exactly 1). */
export const isPartialScore = (t: DemoTrial): boolean =>
  t.graderStatus === "fail" && t.upstreamScore !== null && t.upstreamScore > 0;

/** Build the demo data from the root. Refuses on any root or decision-record refusal. */
export function buildFalseDoneDemo(input: FalseDoneDemoInput): FalseDoneDemoResult {
  const graded = gradeMeasuredR1Root(input.root, input.expected, input.gradeRun ?? gradeR1Run);
  if (!graded.ok) return { ok: false, codes: graded.codes.map((c) => `ROOT_REFUSED:${c}`) };
  // The RECORD line's arm for each run id, by the grader's own parser (gradeMeasuredR1Root has
  // just parsed the same file and accepted it; a grade whose stamp names another arm is
  // already `ATTEMPT_ARM_MISMATCH`). A refused stamp has no arm of its own.
  const records = parseRecordLines(readFileSync(join(input.root, R1_RECORD_FILE), "utf8"));
  if (!records.ok) return { ok: false, codes: records.codes.map((c) => `ROOT_REFUSED:${c}`) };
  const armByRun = new Map(records.value.map((r) => [r.runId, r.arm]));
  const codes: string[] = [];
  const pairs: DemoPair[] = [];
  for (const g of graded.grades) {
    const arm = armByRun.get(g.runId);
    if (arm === undefined) {
      codes.push(`GRADE_WITHOUT_RECORD_LINE:${g.runId}`);
      continue;
    }
    const read = readHookDecisions(join(input.root, g.runId), {
      runId: g.runId,
      taskId: g.taskId,
      arm,
    });
    if (!read.ok) {
      codes.push(...read.codes);
      continue;
    }
    if (arm !== NO_GATE_ARM && read.decisions === null && g.lastAction === "DONE") {
      // A checking arm whose run ended on DONE must have the hook's record of it.
      codes.push(`DECISIONS_MISSING:${g.runId}`);
      continue;
    }
    const decisions = arm === NO_GATE_ARM ? null : (read.decisions ?? []);
    pairs.push({
      taskId: g.taskId,
      arm,
      runId: g.runId,
      hookDecisions: decisions,
      doneClaims: decisions === null ? null : decisions.length,
      gateAccepted: arm === GATE_ARM ? (decisions ?? []).some((d) => d.accepted) : null,
      grader: {
        status: g.status,
        upstreamScore: g.upstreamScore,
        lastAction: g.lastAction,
        codes: g.codes,
      },
    });
  }
  if (codes.length > 0) return { ok: false, codes };

  const trial = (p: DemoPair): DemoTrial => {
    const t = input.tasks?.get(p.taskId);
    return {
      taskId: p.taskId,
      runId: p.runId,
      domain: t?.domain ?? null,
      instruction: t?.instruction ?? null,
      decisions: p.hookDecisions ?? [],
      graderStatus: p.grader.status,
      upstreamScore: p.grader.upstreamScore,
    };
  };
  const gate = pairs.filter((p) => p.arm === GATE_ARM);
  const claimed = gate.filter((p) => (p.doneClaims ?? 0) > 0);
  const accepted = gate.filter((p) => p.gateAccepted === true);
  const refusedAll = claimed.filter((p) => p.gateAccepted === false);
  const catches = refusedAll.filter((p) => p.grader.status === "fail").map(trial);
  const misses = accepted
    .filter((p) => p.grader.status !== "pass")
    .map(
      (p): DemoMiss => ({ ...trial(p), rootCause: MISS_ROOT_CAUSES[shortId(p.taskId)] ?? null }),
    );
  const acceptedPassed = accepted.filter((p) => p.grader.status === "pass");
  const refusedButPassed = refusedAll.filter((p) => p.grader.status === "pass");
  return {
    ok: true,
    demo: {
      schema: DEMO_SCHEMA,
      root: basename(input.root),
      bar: FALSE_ACCEPT_BAR,
      counts: {
        graded: graded.grades.length,
        ungraded: graded.ungraded.length,
        gateArmGraded: gate.length,
        gateArmDoneClaimed: claimed.length,
        gateArmDoneAccepted: accepted.length,
        gateArmAcceptedPassed: acceptedPassed.length,
        catches: catches.length,
        misses: misses.length,
        gateArmRefusedThenAcceptedPassed: acceptedPassed.filter((p) =>
          (p.hookDecisions ?? []).some((d) => !d.accepted),
        ).length,
        gateArmRefusedButPassed: refusedButPassed.length,
        gateArmRefusedButPassedUncertainOnly: refusedButPassed.filter((p) =>
          uncertainOnly(p.hookDecisions ?? []),
        ).length,
        catchesUncertainOnly: catches.filter((t) => uncertainOnly(t.decisions)).length,
        catchesPartialScore: catches.filter(isPartialScore).length,
        registeredTasks: input.expected.registered?.taskIds.length ?? null,
      },
      catches,
      misses,
      ungraded: graded.ungraded.map((u) => ({
        taskId: u.taskId,
        arm: u.arm,
        code: u.code,
        runIds: u.attempts.map((a) => a.runId),
      })),
      pairs,
    },
  };
}

/** The run ids of the computed misses that are not the expected ones, and the reverse. */
export function missDiscrepancy(
  demo: FalseDoneDemo,
  expected: readonly string[] = EXPECTED_MISS_RUN_IDS,
): { readonly unexpected: readonly string[]; readonly absent: readonly string[] } {
  const got = new Set(demo.misses.map((m) => m.runId));
  const want = new Set(expected);
  return {
    unexpected: [...got].filter((r) => !want.has(r)).sort(),
    absent: [...want].filter((r) => !got.has(r)).sort(),
  };
}
