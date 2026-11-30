/**
 * The pilot's host-side, append-only progress file (`<out>/pilot-progress.jsonl`): what the
 * runner reads back to resume. It is deliberately NOT named `attempts.jsonl`: that name belongs
 * to the R1 evidence attempt ledger (#518, `src/m2/attempt-ledger.ts`, a hash-chained
 * `myco.m2.attempt-event/1` file pinned by `pack.json`), whose format this file does not
 * follow. The two must never collide in one run directory (`test/pilot/resume.test.ts`). #518 is
 * on main and `checkPack` refuses an R1 pack without that ledger, pin and host-side anchor; the
 * runner does not write them yet, so a pilot run cannot become an R1 pack (refused, by design).
 * TO FILE: write every attempt through #518's `AttemptLedgerWriter` and anchor for R1 evidence;
 * this file stays the runner's own resume state.
 * The corrections A/B mode (`src/pilot/ab.ts`) does write #518's ledger and anchor beside this
 * file, through `runPilot`'s `attemptSink`; the R1 pilot itself still does not.
 *
 * Every attempt is written twice: a `start` line before the agent is launched and an `end`
 * line after the trial is decided or faulted. Lines are only ever appended, each fsynced
 * before the append returns (#604 N4); nothing is rewritten, so the ledger is the history.
 * Resume reads it back:
 *
 *  - a trial with a `decided` end is done and is skipped (never re-run, never a second row);
 *  - a trial whose last attempt ended in a harness fault is re-run in place as the next
 *    attempt, whose `start` names the faulted attempt in `supersedes` (the topped-up-run
 *    ruling, lead 2026-11-26 12:22Z: re-run in place, the faulted attempt kept and linked);
 *  - a `start` with no `end` is an attempt the runner crashed in. On resume it is closed
 *    with an appended `end` (`harness-fault`, class `crash`, `recovered: true`) before
 *    anything else runs, and then re-run like any harness fault;
 *  - a torn last line (the process died mid-write, no trailing newline) is closed by an
 *    appended `torn-previous-line` marker; the torn bytes stay where they are.
 *
 * The first line is a header with the config's sha256 and whether the run is simulated; a
 * resume with a different config or mode is refused (a changed plan is a new run directory).
 * Loading fails closed on anything else: a duplicate start or end, an end with no start, a
 * second decided attempt for a trial, an attempt numbered out of order, a broken link.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { BenchmarkArmRow } from "../benchmark/check.ts";
import { type CostEstimate, estimatedCostPerVerified } from "./cost.ts";

export const HEADER_SCHEMA = "myco.pilot.header/1" as const;
export const ATTEMPT_SCHEMA = "myco.pilot.attempt/1" as const;

/** Harness faults the pilot records. Only these may be re-run; agent outcomes never are. */
export const PILOT_HARNESS_CLASSES = [
  "rate-limit",
  "auth",
  "error-result",
  "timeout",
  "crash",
  "spawn-failed",
  "transport-error",
  /**
   * A credit, billing or quota error from the CLI (TIF-274 live driver). It stops the run at
   * once with a code (fail closed, never a back-off or retry loop); like `auth`, it does not
   * spend the trial's attempt budget, so a resume after the operator fixed the account re-runs
   * the trial.
   */
  "billing",
  /**
   * The subscription's own usage quota ("usage limit reached", "5-hour limit", "Weekly limit
   * reached", "resets at 3pm"; lead ruling, PR #598 round 2, D3). It does not clear by a short
   * wait: it stops the run at once with its own code (`usage-limit`, exit 7), never a back-off
   * or retry, and spends no attempt. The operator takes it to the lead before resuming.
   */
  "usage-limit",
] as const;
export type PilotHarnessClass = (typeof PILOT_HARNESS_CLASSES)[number];

/**
 * Faults of the subscription, not of the trial: a rate or usage limit, or a lost login. The
 * runner backs off and pauses on these instead of spending the trial's attempt budget, so a
 * limit spell never closes a trial: `maxAttemptsPerTrial` counts only the other harness faults
 * (verifier round 1, D1). Ledger growth stays bounded per invocation by the pause
 * (`maxConsecutiveRateLimits` rate limits in a row; one `auth` or `billing` fault stops the
 * run at once).
 */
export const BUDGET_EXEMPT_CLASSES: ReadonlySet<PilotHarnessClass> = new Set([
  "rate-limit",
  "auth",
  "billing",
  "usage-limit",
]);

/** The repeat-failure rule's identity of a harness fault: its class and its message. */
export function faultSignature(harnessClass: PilotHarnessClass, message: string): string {
  return `${harnessClass}\u0000${message}`;
}

/**
 * The repeat-failure signature a resumed run starts from (PR #598 round 2, D1): the last
 * harness fault in the ledger, in file order, that the rule counts, unless a decided attempt
 * came after it. Mirrors the live rule: budget-exempt faults (rate limits, which back off, and
 * the immediate stops) neither set nor clear it, and an `end` appended on resume for a crashed
 * attempt (`recovered`) is the runner's own death, not a failure of the trial, so it is skipped
 * too. A fault end written before `faultMessage` was recorded seeds nothing (null).
 */
export function resumeFaultSignature(ends: readonly EndLine[]): string | null {
  let sig: string | null = null;
  for (const e of ends) {
    if (e.outcome === "decided") sig = null;
    else if (e.harnessClass !== null && !e.recovered && !BUDGET_EXEMPT_CLASSES.has(e.harnessClass))
      sig =
        typeof e.faultMessage === "string" ? faultSignature(e.harnessClass, e.faultMessage) : null;
  }
  return sig;
}

/**
 * What a torn `end` line still says (#606 S3): the trial key it was written for (`complete`
 * false when the tear cut the key itself, so `key` is only its leading part, possibly empty),
 * and whether it may have recorded a transient rate limit. Only positive evidence clears a torn
 * end: an `outcome` of `decided`, a null `harnessClass`, or a complete `harnessClass` other than
 * `rate-limit`. A tear before any of these may hide a limit, so it counts (fail closed).
 */
export interface TornEnd {
  readonly key: string;
  readonly complete: boolean;
  readonly mayBeLimit: boolean;
}

const TORN_END_PREFIX = `{"schema":"${ATTEMPT_SCHEMA}","event":"end","trialKey":"`;

/**
 * Read a torn line as an `end` line, or null when it is not one. The writer serialises an end
 * as `{schema, event, trialKey, outcome, harnessClass, ...}` (`AttemptLedger.end`; the order is
 * pinned by `test/pilot/ledger-durability.test.ts`). A fragment that is still a prefix of the
 * end prefix (the tear came before `"event":"end"` could be told from a start) is read as an
 * end of an unknown trial: fail closed.
 */
export function readTornEnd(fragment: string): TornEnd | null {
  if (fragment.length <= TORN_END_PREFIX.length)
    return TORN_END_PREFIX.startsWith(fragment)
      ? { key: "", complete: false, mayBeLimit: true }
      : null;
  if (!fragment.startsWith(TORN_END_PREFIX)) return null;
  const rest = fragment.slice(TORN_END_PREFIX.length);
  const close = /^(?:[^"\\]|\\.)*"/.exec(rest);
  if (close === null) return { key: rest.replace(/\\$/, ""), complete: false, mayBeLimit: true };
  const key = JSON.parse(`"${close[0]}`) as string;
  const after = rest.slice(close[0].length);
  const cls = /"harnessClass":"([^"\\]*)"/.exec(after);
  const cleared =
    after.includes('"outcome":"decided"') ||
    after.includes('"harnessClass":null') ||
    (cls !== null && cls[1] !== "rate-limit");
  return { key, complete: true, mayBeLimit: !cleared };
}

/**
 * Transient rate-limit faults (429 / 529 / overloaded) per task id, over the whole ledger: every
 * invocation's, so the runner's transient re-run cap is durable across `--resume` (PR #598
 * round 3, F2; lead ruling: at most one extra cold reset per trial in total).
 *
 * #606 S3: an attempt with no `end`, or closed on resume as a `crash`, whose own `end` line is
 * torn in the file and may have recorded a rate limit (`readTornEnd`) counts too: the torn line
 * is the only record of that limit, and dropping it would let the trial have a second extra
 * cold reset. A tear that cut the trial key matches every such attempt whose key starts with
 * what is left (fail closed).
 *
 * #606 item 5 (the lead-approved re-open): each `transient-reopen` line of a task forgives
 * exactly one of its counted limits, so a capped trial gets exactly one more transient re-run
 * (one more cold reset) per lead decision; a limit on that re-run caps it again. `reopens`
 * holds the number of re-opens per task id. The count never goes below 0.
 */
export function transientFaultCounts(
  byTask: ReadonlyMap<string, readonly AttemptRecord[]>,
  tornEnds: readonly TornEnd[] = [],
  reopens: ReadonlyMap<string, number> = new Map(),
): Map<string, number> {
  const limits = tornEnds.filter((t) => t.mayBeLimit);
  const tornLimit = (key: string) =>
    limits.some((t) => (t.complete ? t.key === key : key.startsWith(t.key)));
  const counts = new Map<string, number>();
  for (const [taskId, list] of byTask) {
    const counted = list.filter(
      (a) =>
        a.end?.harnessClass === "rate-limit" ||
        ((a.end === null || (a.end.recovered && a.end.harnessClass === "crash")) &&
          tornLimit(a.start.trialKey)),
    ).length;
    const n = counted - (reopens.get(taskId) ?? 0);
    if (n > 0) counts.set(taskId, n);
  }
  return counts;
}

export interface HeaderLine {
  readonly schema: typeof HEADER_SCHEMA;
  readonly configSha256: string;
  readonly simulated: boolean;
  readonly plannerModelId: string;
  /**
   * Present only on a plumbing-check run (#756, `src/pilot/plumbing.ts`): the plan hash and
   * trial base the one trial checks. Such a run is never evidence.
   */
  readonly plumbing?: { readonly planSha256: string; readonly trialBase: string };
}

export interface StartLine {
  readonly schema: typeof ATTEMPT_SCHEMA;
  readonly event: "start";
  readonly taskId: string;
  readonly attempt: number;
  readonly trialKey: string;
  readonly runId: string;
  /** The faulted attempt this one replaces in place, or null for a first attempt. */
  readonly supersedes: string | null;
  readonly at: string;
}

export interface EndLine {
  readonly schema: typeof ATTEMPT_SCHEMA;
  readonly event: "end";
  readonly trialKey: string;
  readonly outcome: "decided" | "harness-fault";
  readonly harnessClass: PilotHarnessClass | null;
  /** True when the end was appended on resume for an attempt the runner crashed in. */
  readonly recovered: boolean;
  readonly armRow: BenchmarkArmRow | null;
  readonly cost: CostEstimate | null;
  /**
   * A harness fault's message, as the harness wrote it (never agent text, never a credential),
   * so the repeat-failure rule survives `--resume` (PR #598 round 2, D1). Absent on decided
   * ends, on crash closures and on ledgers written before it existed.
   */
  readonly faultMessage?: string;
  readonly at: string;
}

interface TornLine {
  readonly schema: typeof ATTEMPT_SCHEMA;
  readonly event: "torn-previous-line";
  readonly at: string;
}

/**
 * The lead-approved re-open of a `transientCapped` trial (#606 item 5): appended by
 * `reopenTransientTrial` only, never by a run. It forgives one of the trial's counted limits
 * (`transientFaultCounts`), so the trial gets exactly one more transient re-run. It must follow
 * the task's latest attempt (`afterAttempt`), and a task is never re-opened twice with no attempt
 * between. The lead's decision reference and the operator are recorded as given;
 * nothing else changes (the faulted attempts stay, and so does the attempt budget).
 */
export interface TransientReopenLine {
  readonly schema: typeof ATTEMPT_SCHEMA;
  readonly event: "transient-reopen";
  readonly taskId: string;
  /** The task's attempt count when it was re-opened. */
  readonly afterAttempt: number;
  readonly leadDecision: string;
  readonly operator: string;
  readonly at: string;
}

export interface AttemptRecord {
  readonly start: StartLine;
  readonly end: EndLine | null;
}

export interface LedgerState {
  readonly header: HeaderLine | null;
  /** Attempts by task id, in attempt order. */
  readonly byTask: ReadonlyMap<string, readonly AttemptRecord[]>;
  /** Every `end` line, in file order (the order the attempts finished). */
  readonly ends: readonly EndLine[];
  /** The file ends mid-line (a torn write); the next append must close it first. */
  readonly torn: boolean;
  /** Every torn line that reads as an `end` line (`readTornEnd`), in file order (#606 S3). */
  readonly tornEnds: readonly TornEnd[];
  /** Per task id, the number of its `transient-reopen` lines (#606 item 5). */
  readonly reopens: ReadonlyMap<string, number>;
}

export const PROGRESS_FILE = "pilot-progress.jsonl";
/** The R1 evidence attempt ledger's file name (#518). The pilot runner never writes it. */
export const R1_ATTEMPT_LEDGER_FILE = "attempts.jsonl";

export function loadLedger(path: string): LedgerState {
  if (!existsSync(path))
    return {
      header: null,
      byTask: new Map(),
      ends: [],
      torn: false,
      tornEnds: [],
      reopens: new Map(),
    };
  const text = readFileSync(path, "utf8");
  const torn = text.length > 0 && !text.endsWith("\n");
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  let header: HeaderLine | null = null;
  const byTask = new Map<string, AttemptRecord[]>();
  const byKey = new Map<string, { task: string; index: number }>();
  const ends: EndLine[] = [];
  const tornEnds: TornEnd[] = [];
  const reopens = new Map<string, number>();
  const lastReopenAt = new Map<string, number>();
  const fail = (i: number, why: string): never => {
    throw new Error(`${path}:${i + 1}: ${why}`);
  };
  /** Index of the first line that is not a torn write: where the header must be. */
  let headerAt = 0;
  for (let i = 0; i < lines.length; i++) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i] as string);
    } catch {
      const last = i === lines.length - 1;
      const next = lines[i + 1];
      const closed = next?.includes('"event":"torn-previous-line"') === true;
      if ((last && torn) || closed) {
        // A torn write, kept as is. A torn header (the crash hit line 1) moves the header slot
        // past it and its closing marker: the re-written header is then the next line.
        if (header === null && i === headerAt) headerAt = closed ? i + 2 : i + 1;
        const tornEnd = readTornEnd(lines[i] as string);
        if (tornEnd !== null) tornEnds.push(tornEnd);
        continue;
      }
      fail(i, "malformed line");
    }
    const line = parsed as Record<string, unknown>;
    if (header === null && i === headerAt - 1 && line.event === "torn-previous-line") continue;
    if (i === headerAt || (header === null && line.schema === HEADER_SCHEMA)) {
      if (line.schema !== HEADER_SCHEMA || i !== headerAt)
        fail(i, "the first line must be the header");
      header = line as unknown as HeaderLine;
      continue;
    }
    if (line.schema === HEADER_SCHEMA) fail(i, "a second header");
    if (line.schema !== ATTEMPT_SCHEMA) fail(i, `unknown schema ${String(line.schema)}`);
    if (line.event === "torn-previous-line") continue;
    if (line.event === "start") {
      const s = line as unknown as StartLine;
      if (byKey.has(s.trialKey)) fail(i, `duplicate start for ${s.trialKey}`);
      const list = byTask.get(s.taskId) ?? [];
      const prev = list[list.length - 1];
      if (s.attempt !== list.length + 1)
        fail(i, `${s.trialKey}: attempt ${s.attempt}, expected ${list.length + 1}`);
      if (prev !== undefined) {
        if (prev.end === null)
          fail(i, `${s.trialKey}: started before ${prev.start.trialKey} ended`);
        if (prev.end?.outcome !== "harness-fault")
          fail(i, `${s.taskId}: a new attempt after a decided one (agent outcomes are final)`);
        if (s.supersedes !== prev.start.trialKey)
          fail(i, `${s.trialKey}: supersedes ${String(s.supersedes)}, not ${prev.start.trialKey}`);
      } else if (s.supersedes !== null)
        fail(i, `${s.trialKey}: a first attempt supersedes nothing`);
      list.push({ start: s, end: null });
      byTask.set(s.taskId, list);
      byKey.set(s.trialKey, { task: s.taskId, index: list.length - 1 });
      continue;
    }
    if (line.event === "end") {
      const e = line as unknown as EndLine;
      const at = byKey.get(e.trialKey);
      if (at === undefined) fail(i, `end for ${e.trialKey} with no start`);
      const list = byTask.get((at as { task: string }).task) as AttemptRecord[];
      const idx = (at as { index: number }).index;
      const rec = list[idx] as AttemptRecord;
      if (rec.end !== null) fail(i, `duplicate end for ${e.trialKey}`);
      if (e.outcome === "harness-fault" && e.harnessClass === null)
        fail(i, `${e.trialKey}: a harness fault needs a class`);
      if (e.outcome === "decided" && (e.armRow === null || e.harnessClass !== null))
        fail(i, `${e.trialKey}: a decided attempt carries its arm row and no harness class`);
      list[idx] = { start: rec.start, end: e };
      ends.push(e);
      continue;
    }
    if (line.event === "transient-reopen") {
      const r = line as unknown as TransientReopenLine;
      const list = byTask.get(r.taskId);
      const last = list?.[list.length - 1];
      if (list === undefined || last === undefined)
        fail(i, `transient-reopen for ${String(r.taskId)}, which has no attempt`);
      if (r.afterAttempt !== list?.length)
        fail(
          i,
          `transient-reopen for ${r.taskId}: afterAttempt ${String(r.afterAttempt)}, expected ${list?.length}`,
        );
      if (last?.end?.outcome !== "harness-fault")
        fail(i, `transient-reopen for ${r.taskId}: its last attempt is not a closed harness fault`);
      if ((lastReopenAt.get(r.taskId) ?? 0) >= r.afterAttempt)
        fail(i, `transient-reopen for ${r.taskId}: re-opened again with no attempt between`);
      if (!nonBlank(r.leadDecision) || !nonBlank(r.operator))
        fail(
          i,
          `transient-reopen for ${r.taskId}: the lead decision and the operator are required`,
        );
      lastReopenAt.set(r.taskId, r.afterAttempt);
      reopens.set(r.taskId, (reopens.get(r.taskId) ?? 0) + 1);
      continue;
    }
    fail(i, `unknown event ${String(line.event)}`);
  }
  return { header, byTask, ends, torn, tornEnds, reopens };
}

const nonBlank = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/**
 * Append `text` and fsync it before returning (#604 N4; #606 S3). A line is durable once its
 * write returns, so a host power loss cannot drop an `end` line (and with it the transient
 * count and the persisted fault signature) after the runner has acted on it: the back-off,
 * the transient cap and the repeat-failure rule all run after `end` returns. The file is
 * opened for append only; nothing is ever rewritten. The append that creates the file also
 * fsyncs its directory (#890 round 1, N-2), so the new file's entry is durable too: a power loss
 * right after the header cannot lose the progress file itself.
 */
function appendDurably(path: string, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  const created = !existsSync(path);
  const fd = openSync(path, "a");
  try {
    for (let off = 0; off < bytes.length; ) off += writeSync(fd, bytes, off, bytes.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (created) {
    const dirFd = openSync(dirname(path), "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  }
}

/** Append one line (closing a torn last line first, never rewriting it). */
function append(path: string, state: { torn: boolean }, value: unknown): void {
  if (state.torn) {
    const marker: TornLine = {
      schema: ATTEMPT_SCHEMA,
      event: "torn-previous-line",
      at: new Date().toISOString(),
    };
    appendDurably(path, `\n${JSON.stringify(marker)}\n`);
    state.torn = false;
  }
  appendDurably(path, `${JSON.stringify(value)}\n`);
}

/** The writer: append-only, one per runner process (the runner holds a lock file). */
export class AttemptLedger {
  readonly path: string;
  private readonly state: { torn: boolean };

  constructor(path: string, torn: boolean) {
    this.path = path;
    this.state = { torn };
  }

  header(h: Omit<HeaderLine, "schema">): void {
    append(this.path, this.state, { schema: HEADER_SCHEMA, ...h });
  }

  start(s: Omit<StartLine, "schema" | "event" | "at">): void {
    append(this.path, this.state, {
      schema: ATTEMPT_SCHEMA,
      event: "start",
      ...s,
      at: new Date().toISOString(),
    });
  }

  end(e: Omit<EndLine, "schema" | "event" | "at">): void {
    append(this.path, this.state, {
      schema: ATTEMPT_SCHEMA,
      event: "end",
      ...e,
      at: new Date().toISOString(),
    });
  }

  transientReopen(r: Omit<TransientReopenLine, "schema" | "event" | "at">): void {
    append(this.path, this.state, {
      schema: ATTEMPT_SCHEMA,
      event: "transient-reopen",
      ...r,
      at: new Date().toISOString(),
    });
  }
}

/** What resume does with one task. */
export type TaskStatus =
  | { readonly kind: "done"; readonly final: AttemptRecord }
  | { readonly kind: "open"; readonly nextAttempt: number; readonly supersedes: string | null }
  | { readonly kind: "exhausted"; readonly attempts: number }
  | { readonly kind: "crashed"; readonly attempt: AttemptRecord };

export function taskStatus(
  attempts: readonly AttemptRecord[] | undefined,
  maxAttempts: number,
): TaskStatus {
  if (attempts === undefined || attempts.length === 0)
    return { kind: "open", nextAttempt: 1, supersedes: null };
  const last = attempts[attempts.length - 1] as AttemptRecord;
  if (last.end === null) return { kind: "crashed", attempt: last };
  if (last.end.outcome === "decided") return { kind: "done", final: last };
  const spent = attempts.filter(
    (a) => a.end !== null && !BUDGET_EXEMPT_CLASSES.has(a.end.harnessClass as PilotHarnessClass),
  ).length;
  if (spent >= maxAttempts) return { kind: "exhausted", attempts: spent };
  return { kind: "open", nextAttempt: attempts.length + 1, supersedes: last.start.trialKey };
}

/**
 * One attempt's measured estimate, or null. A missing cost, a missing or null
 * `estimatedModelUsd`, or anything that is not a finite non-negative number is UNMEASURED:
 * null, never 0, so one such attempt makes R7's numerator null (verifier round 2, D5).
 */
export function measuredUsd(cost: CostEstimate | null | undefined): number | null {
  const v: unknown = cost?.estimatedModelUsd;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * What `m2-r1-pilot.ts status` prints. `costEstimate.total` is R7's numerator (every attempt,
 * faulted ones included); null when any attempt is unmeasured.
 */
export function pilotStatus(state: LedgerState) {
  const { armRows, faulted, costs } = ledgerRows(state);
  const acceptedByGate = armRows.filter((r) => r.accepted).length;
  // #756: a plumbing-check run's numbers are never cited; say so on every status print.
  const plumbing =
    (state.header !== null && state.header.plumbing !== undefined) ||
    armRows.some((r) => (r as { plumbing?: unknown }).plumbing !== undefined);
  return {
    ...(plumbing
      ? {
          plumbing: true as const,
          plumbingNote:
            "PLUMBING CHECK run (#756): never evidence; these numbers are never cited or counted",
        }
      : {}),
    simulated: state.header?.simulated ?? null,
    decided: armRows.length,
    faultedAttempts: faulted.length,
    acceptedByGate,
    costEstimate: estimatedCostPerVerified(costs, acceptedByGate),
    note: "acceptedByGate is not graded; R7 uses verified = accepted AND graded pass (benchmark-check)",
  };
}

/** The final arm rows (one per decided trial) and every faulted attempt, for the checks. */
export function ledgerRows(state: LedgerState): {
  readonly armRows: BenchmarkArmRow[];
  readonly faulted: EndLine[];
  readonly costs: (number | null)[];
} {
  const armRows: BenchmarkArmRow[] = [];
  const faulted: EndLine[] = [];
  const costs: (number | null)[] = [];
  for (const list of state.byTask.values())
    for (const rec of list) {
      if (rec.end === null) continue;
      costs.push(measuredUsd(rec.end.cost));
      if (rec.end.outcome === "decided" && rec.end.armRow !== null) armRows.push(rec.end.armRow);
      else faulted.push(rec.end);
    }
  return { armRows, faulted, costs };
}
