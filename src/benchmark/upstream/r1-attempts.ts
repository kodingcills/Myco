/**
 * Which measured-R1 attempt the scorecard grades for each (task, arm): the N8 grading rule
 * (outer-loop rulings 2026-12-09 05:43Z and 12:4xZ, #1236; supervisor #1235). A grading rule,
 * not a pre-registration change: the frozen v7 file is untouched.
 *
 * Inputs, both in the measured-R1 results root:
 *  - `RECORD.md`, one line per launched trial, appended by `scripts/r1-evidence-drive.sh`:
 *    `- run <run id>, task <task id>, arm <arm id>: <details>`;
 *  - `supervise/ledger.tsv`, one line per classified run id, appended by
 *    `scripts/r1-supervise.sh` (`ledger_add`): `<run id>\t<cause>\t<task id>\t<arm id>\t<UTC>`.
 *
 * The rule, as enforced here:
 *  1. Each RECORD line is one attempt. Its cause comes from the ledger line with the same run id
 *     (the join), whose task and arm must match the RECORD line's. A RECORD line the ledger does
 *     not cover, a ledger line that contradicts it, and any line in either file that does not
 *     parse refuse the whole root (fail closed): a cause is never guessed.
 *  2. Limit-hit attempts are excluded: every cause the supervisor pauses on and logs as
 *     `USAGE_LIMIT_PAUSE`, i.e. `USAGE_LIMIT`, `POSSIBLE_USAGE_LIMIT` and `TRANSIENT_RATE_LIMIT`
 *     (all non-final in its `FINAL_FILTER`). A completed trial that saw a 429 is `RECORDED` and
 *     graded normally.
 *  3. Among the remaining attempts for a (task, arm), the last by RECORD.md append order is
 *     graded. When run-id suffix order (`-r<k>`, none = 0) disagrees with append order (the
 *     takeover case), append order wins and the disagreement is listed in `notes`.
 *  4. A pair whose every attempt is limit-hit has no gradable attempt: it is reported ungraded
 *     (`ALL_ATTEMPTS_LIMIT_HIT`), never graded from a limit-hit attempt. A registered pair with no
 *     RECORD line is reported ungraded (`NO_RECORD_LINE`).
 *  5. The other causes the supervisor can give a RECORD line (`AUTH`, `BILLING`, `UNREADABLE`,
 *     `CLASSIFIER_FAILED`) stop it, and the trial continues under the next run id after a
 *     restart. Such an attempt is never graded: if it is the pair's last non-limit attempt the
 *     pair is ungraded (`LAST_ATTEMPT_NOT_GRADABLE`); if a later attempt follows, it is
 *     superseded like any earlier attempt.
 *
 * Pure: `selectR1Attempts` reads nothing; `gradeMeasuredR1Root` reads the two files and grades
 * each selected run directory with `gradeR1Run`.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gradeR1Run, type R1RunGrade } from "./r1-grade.ts";

export const R1_RECORD_FILE = "RECORD.md";
export const R1_SUPERVISE_LEDGER_FILE = "supervise/ledger.tsv";

/** The supervisor's pause causes (`USAGE_LIMIT_PAUSE`): every attempt with one is excluded. */
export const LIMIT_HIT_CAUSES = [
  "USAGE_LIMIT",
  "POSSIBLE_USAGE_LIMIT",
  "TRANSIENT_RATE_LIMIT",
] as const;
/** The cause of a completed, gradable attempt. */
export const GRADABLE_CAUSE = "RECORDED";
/** Causes the supervisor can give a recorded run that stop it; never graded. */
export const NOT_GRADABLE_RECORDED_CAUSES = [
  "AUTH",
  "BILLING",
  "UNREADABLE",
  "CLASSIFIER_FAILED",
] as const;
const RECORDED_RUN_CAUSES: ReadonlySet<string> = new Set([
  GRADABLE_CAUSE,
  ...LIMIT_HIT_CAUSES,
  ...NOT_GRADABLE_RECORDED_CAUSES,
]);
const LIMIT_HIT: ReadonlySet<string> = new Set(LIMIT_HIT_CAUSES);

const ID = "[A-Za-z0-9][A-Za-z0-9._-]*";
const RECORD_LINE = new RegExp(`^- run (${ID}), task (${ID}), arm (${ID}): \\S`);
const CAUSE = /^[A-Z][A-Z0-9_]*$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export interface R1RecordLine {
  readonly runId: string;
  readonly taskId: string;
  readonly arm: string;
  /** 0-based position among RECORD.md's run lines: append order. */
  readonly index: number;
  /** The run id's retry suffix: k for `-r<k>-<task>`, 0 for none. */
  readonly suffix: number;
}

export interface R1LedgerEntry {
  readonly runId: string;
  readonly cause: string;
  readonly taskId: string;
  readonly arm: string;
}

type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly codes: readonly string[] };

/** Parse RECORD.md. Every non-blank line must be a run line, and each run id must occur once. */
export function parseRecordLines(text: string): Parsed<readonly R1RecordLine[]> {
  const out: R1RecordLine[] = [];
  const codes: string[] = [];
  const seen = new Set<string>();
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    const m = RECORD_LINE.exec(line);
    if (!m) {
      codes.push(`RECORD_LINE_MALFORMED:${i + 1}`);
      return;
    }
    const [, runId, taskId, arm] = m as unknown as [string, string, string, string];
    if (seen.has(runId)) {
      codes.push(`RECORD_RUN_ID_DUPLICATE:${runId}`);
      return;
    }
    seen.add(runId);
    // A run id is `<prefix><letter>[-r<k>]-<task>` (scripts/r1-supervise.sh `run_id_for`).
    const tail = `-${taskId}`;
    if (!runId.endsWith(tail) || runId.length === tail.length) {
      codes.push(`RECORD_RUN_ID_TASK_MISMATCH:${runId}`);
      return;
    }
    const k = /-r([1-9][0-9]*)$/.exec(runId.slice(0, -tail.length));
    out.push({ runId, taskId, arm, index: out.length, suffix: k ? Number(k[1]) : 0 });
  });
  return codes.length > 0 ? { ok: false, codes } : { ok: true, value: out };
}

/**
 * Parse `supervise/ledger.tsv`: five tab-separated fields per non-blank line. A run id may repeat
 * only with the same cause, task and arm; a conflicting repeat refuses.
 */
export function parseSuperviseLedger(text: string): Parsed<readonly R1LedgerEntry[]> {
  const byRun = new Map<string, R1LedgerEntry>();
  const codes: string[] = [];
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    const f = line.split("\t");
    const [runId, cause, taskId, arm, at] = f;
    const id = new RegExp(`^${ID}$`);
    if (
      f.length !== 5 ||
      runId === undefined ||
      cause === undefined ||
      taskId === undefined ||
      arm === undefined ||
      at === undefined ||
      !id.test(runId) ||
      !CAUSE.test(cause) ||
      !id.test(taskId) ||
      !id.test(arm) ||
      !UTC.test(at)
    ) {
      codes.push(`LEDGER_LINE_MALFORMED:${i + 1}`);
      return;
    }
    const prior = byRun.get(runId);
    if (prior && (prior.cause !== cause || prior.taskId !== taskId || prior.arm !== arm)) {
      codes.push(`LEDGER_RUN_ID_CONFLICT:${runId}`);
      return;
    }
    if (!prior) byRun.set(runId, { runId, cause, taskId, arm });
  });
  return codes.length > 0 ? { ok: false, codes } : { ok: true, value: [...byRun.values()] };
}

export interface R1Attempt extends R1RecordLine {
  readonly cause: string;
}

export interface R1SelectedAttempt extends R1Attempt {
  readonly cause: typeof GRADABLE_CAUSE;
}

export type R1UngradedCode =
  | "ALL_ATTEMPTS_LIMIT_HIT"
  | "NO_RECORD_LINE"
  | "LAST_ATTEMPT_NOT_GRADABLE";

export interface R1UngradedPair {
  readonly taskId: string;
  readonly arm: string;
  readonly code: R1UngradedCode;
  /** Every attempt of the pair, in append order (empty for NO_RECORD_LINE). */
  readonly attempts: readonly R1Attempt[];
}

export interface R1AttemptSelection {
  readonly ok: true;
  /** One gradable attempt per pair that has one, in RECORD.md order of the selected line. */
  readonly selected: readonly R1SelectedAttempt[];
  /** Pairs with no gradable attempt: never pass, never fail; reported per arm. */
  readonly ungraded: readonly R1UngradedPair[];
  /** Limit-hit attempts, excluded, in append order. */
  readonly excluded: readonly R1Attempt[];
  /** Non-limit attempts not graded because a later one was (append order), in append order. */
  readonly superseded: readonly R1Attempt[];
  /** Grading notes, e.g. append order disagreeing with run-id suffix order. */
  readonly notes: readonly string[];
}

export type R1AttemptSelectionResult =
  | R1AttemptSelection
  | { readonly ok: false; readonly codes: readonly string[] };

const pairKey = (taskId: string, arm: string) => `${taskId}\u0000${arm}`;

/**
 * Apply the N8 rule (module comment) to parsed RECORD lines and ledger entries. `registered`,
 * when given, is the pre-registered (task, arm) set: a RECORD line outside it refuses, and a
 * registered pair with no RECORD line is reported `NO_RECORD_LINE`.
 */
export function selectR1Attempts(
  records: readonly R1RecordLine[],
  ledger: readonly R1LedgerEntry[],
  registered?: { readonly taskIds: readonly string[]; readonly arms: readonly string[] },
): R1AttemptSelectionResult {
  const codes: string[] = [];
  const byRun = new Map(ledger.map((e) => [e.runId, e]));
  const recordRuns = new Set(records.map((r) => r.runId));
  const registeredKeys = registered
    ? new Set(registered.taskIds.flatMap((t) => registered.arms.map((a) => pairKey(t, a))))
    : null;
  const attempts: R1Attempt[] = [];
  for (const r of records) {
    if (registeredKeys && !registeredKeys.has(pairKey(r.taskId, r.arm))) {
      codes.push(`RECORD_PAIR_NOT_REGISTERED:${r.runId}`);
      continue;
    }
    const e = byRun.get(r.runId);
    if (!e) {
      codes.push(`LEDGER_ENTRY_MISSING:${r.runId}`);
      continue;
    }
    if (e.taskId !== r.taskId || e.arm !== r.arm) {
      codes.push(`LEDGER_RECORD_MISMATCH:${r.runId}`);
      continue;
    }
    if (!RECORDED_RUN_CAUSES.has(e.cause)) {
      codes.push(`LEDGER_CAUSE_UNEXPECTED:${r.runId}:${e.cause}`);
      continue;
    }
    attempts.push({ ...r, cause: e.cause });
  }
  // A ledger line saying RECORDED for a run RECORD.md does not have: the two files disagree.
  for (const e of ledger) {
    if (e.cause === GRADABLE_CAUSE && !recordRuns.has(e.runId)) {
      codes.push(`LEDGER_RECORDED_WITHOUT_RECORD_LINE:${e.runId}`);
    }
  }
  if (codes.length > 0) return { ok: false, codes };

  const pairs = new Map<string, R1Attempt[]>();
  for (const a of attempts) {
    const k = pairKey(a.taskId, a.arm);
    pairs.set(k, [...(pairs.get(k) ?? []), a]);
  }
  const selected: R1SelectedAttempt[] = [];
  const ungraded: R1UngradedPair[] = [];
  const excluded: R1Attempt[] = [];
  const superseded: R1Attempt[] = [];
  const notes: string[] = [];
  for (const list of pairs.values()) {
    const first = list[0] as R1Attempt;
    const bySuffix = [...list].sort((x, y) => x.suffix - y.suffix || x.index - y.index);
    if (bySuffix.some((a, i) => a !== list[i])) {
      notes.push(
        `ORDER_DISAGREEMENT (${first.taskId}, ${first.arm}): append order ${list.map((a) => a.runId).join(", ")}; run-id suffix order ${bySuffix.map((a) => a.runId).join(", ")}; append order wins`,
      );
    }
    excluded.push(...list.filter((a) => LIMIT_HIT.has(a.cause)));
    const remaining = list.filter((a) => !LIMIT_HIT.has(a.cause));
    const last = remaining.at(-1);
    superseded.push(...remaining.slice(0, -1));
    if (last === undefined) {
      ungraded.push({
        taskId: first.taskId,
        arm: first.arm,
        code: "ALL_ATTEMPTS_LIMIT_HIT",
        attempts: list,
      });
    } else if (last.cause !== GRADABLE_CAUSE) {
      ungraded.push({
        taskId: first.taskId,
        arm: first.arm,
        code: "LAST_ATTEMPT_NOT_GRADABLE",
        attempts: list,
      });
    } else {
      selected.push(last as R1SelectedAttempt);
    }
  }
  if (registered) {
    for (const t of registered.taskIds) {
      for (const a of registered.arms) {
        if (!pairs.has(pairKey(t, a)))
          ungraded.push({ taskId: t, arm: a, code: "NO_RECORD_LINE", attempts: [] });
      }
    }
  }
  const byIndex = (x: R1Attempt, y: R1Attempt) => x.index - y.index;
  return {
    ok: true,
    selected: selected.sort(byIndex),
    ungraded,
    excluded: excluded.sort(byIndex),
    superseded: superseded.sort(byIndex),
    notes,
  };
}

export interface MeasuredR1RootGrade extends Omit<R1AttemptSelection, "selected"> {
  /** One grade per selected attempt (`gradeR1Run` on `<root>/<run id>`). */
  readonly grades: readonly R1RunGrade[];
}

export type MeasuredR1RootResult =
  | MeasuredR1RootGrade
  | { readonly ok: false; readonly codes: readonly string[] };

/** A regular file (not a symlink), as text; null if absent. */
function readRegular(path: string): string | null | "NOT_REGULAR" {
  if (!existsSync(path)) return null;
  return lstatSync(path).isFile() ? readFileSync(path, "utf8") : "NOT_REGULAR";
}

/**
 * Grade the measured-R1 results root: read RECORD.md and the supervisor ledger, select one
 * attempt per (task, arm) by the N8 rule, and grade each selected run directory with
 * `gradeR1Run`. A selected run whose stamp records another arm than its RECORD line is
 * ungradable (`ATTEMPT_ARM_MISMATCH`). Refuses (ok: false) when either file is missing, not a
 * regular file, or fails to parse or join. `gradeRun` is a seam for tests.
 */
export function gradeMeasuredR1Root(
  root: string,
  expected: {
    readonly registeredImageDigest: string;
    readonly registeredRunnerImageDigest?: unknown;
    readonly registered?: { readonly taskIds: readonly string[]; readonly arms: readonly string[] };
  },
  gradeRun: typeof gradeR1Run = gradeR1Run,
): MeasuredR1RootResult {
  const record = readRegular(join(root, R1_RECORD_FILE));
  const ledgerText = readRegular(join(root, R1_SUPERVISE_LEDGER_FILE));
  const codes: string[] = [];
  if (record === null) codes.push("RECORD_MISSING");
  if (record === "NOT_REGULAR") codes.push("RECORD_NOT_REGULAR_FILE");
  if (ledgerText === null) codes.push("LEDGER_MISSING");
  if (ledgerText === "NOT_REGULAR") codes.push("LEDGER_NOT_REGULAR_FILE");
  if (codes.length > 0 || record === null || ledgerText === null) return { ok: false, codes };
  const records = parseRecordLines(record);
  const ledger = parseSuperviseLedger(ledgerText);
  if (!records.ok || !ledger.ok) {
    return {
      ok: false,
      codes: [...(records.ok ? [] : records.codes), ...(ledger.ok ? [] : ledger.codes)],
    };
  }
  const selection = selectR1Attempts(records.value, ledger.value, expected.registered);
  if (!selection.ok) return selection;
  const { selected, ...rest } = selection;
  const opts = (a: R1SelectedAttempt) => ({
    runId: a.runId,
    taskId: a.taskId,
    registeredImageDigest: expected.registeredImageDigest,
    ...(Object.hasOwn(expected, "registeredRunnerImageDigest")
      ? { registeredRunnerImageDigest: expected.registeredRunnerImageDigest }
      : {}),
  });
  const grades = selected.map((a): R1RunGrade => {
    const g = gradeRun(join(root, a.runId), opts(a));
    if (g.arm === null || g.arm === a.arm) return g;
    return {
      ...g,
      status: "ungradable",
      upstreamScore: null,
      codes: ["ATTEMPT_ARM_MISMATCH", ...g.codes],
    };
  });
  return { ...rest, grades };
}
