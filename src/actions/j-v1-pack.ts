/**
 * Track J, pre-registration j-v1: the pack writer (GitHub #670). Non-VM, no model.
 *
 * The j-v1 pre-registration says a pack records the pre-registration hash and the commit on
 * `main` that froze it, and that "the pack tooling, which has git, checks that the commit
 * holds this prereg.json" (`prereg.json` `analysis.packRecords`; capability spec §3 item 2).
 * This file is that tooling:
 *
 * - `verifyJV1FrozenCommit`: the commit is 40 lowercase hex, git has it as a commit, it is an
 *   ancestor of `J_V1_MAIN_REF`, and the prereg.json committed AT that commit hashes to the
 *   hash of the pre-registration the repository's loader accepts (`loadJV1Prereg`). Both
 *   hashes are derived here, from the repository; the caller cannot supply either one (#716
 *   round 1, the track J blocker). Codes only. Git is read through `src/actions/j-v1-git.ts`:
 *   it runs with an allowlisted environment (`jV1GitEnv`: no inherited `GIT_*`, an empty
 *   `HOME`, no system or global config, no graft file) and with replace refs, the commit-graph
 *   file, hooks and fsmonitor off (`J_V1_GIT_OPTIONS`), so no `GIT_*` or config variable and
 *   no replace ref, graft or config in the repository redirects the check (#789 round 1, B2).
 *   Every object the check consumes (each commit walked from main's tip down to the frozen
 *   commit, each tree on the path to prereg.json, and the blob) is re-hashed against its id,
 *   loose or packed; a forged object is `FROZEN_COMMIT_OBJECT_CORRUPT` (#789 round 2, B2-a).
 *   Trusted, not defended: `PATH` (it chooses the `git` binary, as it chooses the `node` that
 *   runs this file; the runbook checks `command -v git` before a run), the value of
 *   `refs/remotes/origin/main`, and the hash function's collision resistance.
 * - `openJV1Pack`: creates or resumes a pack directory (`pack.json` header + `rows.jsonl` +
 *   the attempt ledger `attempts.jsonl`).
 *   A row is accepted only if it is the next trial of `jV1Schedule` (seq, task, arm), is a
 *   well-formed row by the frozen analysis's own validator, and matches the pack's declared
 *   mode (simulated or not), so every scheduled trial is written exactly once and in order.
 *   A resumed pack must match its header and be a schedule prefix; a torn last line is
 *   refused, never repaired.
 * - Halt: a trial runner that throws, or a row that does not fit, halts the pack
 *   (`halted.json`, codes only). A halted pack refuses every further row and cannot be opened
 *   or finalized, so no trial is silently re-run (retry budget 0). A thrown runner is a
 *   harness fault, never an agent outcome: no row is written for it.
 * - Attempt ledger (#789 round 1, B3): `begin` appends a `start` line for the next trial
 *   before it runs, and every halt appends a `halt` line. On resume, a start with no row (the
 *   process died mid-trial) halts the pack with `TRIAL_INTERRUPTED`: the attempt is kept, is
 *   never an outcome, and is never re-run as a first attempt. A `halt` line keeps the pack
 *   halted even if `halted.json` is deleted.
 * - `runJV1`: the loop (begin the next scheduled trial -> injected `runTrial` -> append).
 * - `finalizeJV1Pack`: re-checks the frozen commit and the header, refuses a halted or
 *   incomplete pack, runs the frozen `analyzeJV1` on the pack and writes `analysis.json`
 *   once (never overwritten).
 *
 * Nothing here makes a row evidence. A pack opened with `simulated: true` accepts only
 * simulated rows and its `analysis.json` carries `simulated: true`; the frozen analysis never
 * shows a bar over simulated rows (capability spec §3 item 5). Capability packs are
 * experiment rows, never R1 evidence (§3 item 4).
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  analyzeJV1,
  canonicalJson,
  type JRowProvenance,
  type JScheduledTrial,
  type JTrialRow,
  type JV1Result,
  jRowProvenance,
  jV1Schedule,
} from "./j-v1-analysis.ts";
import {
  J_V1_GIT_INHERITED_ENV,
  J_V1_GIT_OPTIONS,
  jV1Git,
  jV1GitEnv,
  verifiedIsAncestor,
} from "./j-v1-git.ts";
import {
  J_V1_ANALYSIS_PATH,
  J_V1_PREREG_PATH,
  jV1PreregAtCommit,
  jV1PreregHashAtCommit,
  type LoadedJV1Prereg,
  loadJV1Prereg,
} from "./j-v1-harness.ts";

export const J_V1_PACK_SCHEMA = "myco.capability.j-v1.pack/1" as const;
export const J_V1_HALT_SCHEMA = "myco.capability.j-v1.halt/1" as const;
export const J_V1_PACK_ANALYSIS_SCHEMA = "myco.capability.j-v1.pack-analysis/1" as const;
export const J_V1_ATTEMPT_SCHEMA = "myco.capability.j-v1.attempt/1" as const;

/**
 * The ref the frozen commit must be an ancestor of. Fixed, not a parameter: a caller-chosen
 * ref (the commit itself, a side branch) would make the "on main" check vacuous.
 */
export const J_V1_MAIN_REF = "refs/remotes/origin/main";

export const PACK_FILE = "pack.json";
export const ROWS_FILE = "rows.jsonl";
export const HALT_FILE = "halted.json";
/** The append-only attempt ledger: a `start` line before each trial runs, a `halt` line on halt. */
export const ATTEMPTS_FILE = "attempts.jsonl";
export const ANALYSIS_FILE = "analysis.json";

/** Codes `verifyJV1FrozenCommit` returns. */
export type JV1FrozenCommitCode =
  | "FROZEN_COMMIT_FORMAT"
  | "FROZEN_COMMIT_UNKNOWN"
  | "FROZEN_COMMIT_MAIN_REF_MISSING"
  | "FROZEN_COMMIT_NOT_ON_MAIN"
  | "FROZEN_COMMIT_NO_PREREG"
  /** A git object the check reads (a walked commit, a tree, the blob) fails its hash check. */
  | "FROZEN_COMMIT_OBJECT_CORRUPT"
  | "PREREG_LOAD_REFUSED"
  | "PREREG_HASH_MISMATCH";

/** Codes the pack writer throws, halts with, or refuses with. */
export type JV1PackCode =
  | JV1FrozenCommitCode
  | "PACK_HEADER_MISSING"
  | "PACK_HEADER_MISMATCH"
  | "PACK_TORN_LINE"
  | "PACK_NOT_SCHEDULE_PREFIX"
  | "PACK_LEDGER_MISMATCH"
  | "TRIAL_INTERRUPTED"
  | "TRIAL_ALREADY_STARTED"
  | "ROW_NOT_STARTED"
  | "PACK_HALTED"
  | "PACK_FINALIZED"
  | "PACK_COMPLETE"
  | "PACK_INCOMPLETE"
  | "ROW_NOT_SCHEDULED"
  | "ROW_INVALID"
  | "ROW_MODE_MISMATCH"
  | "ANALYSIS_REFUSED"
  | "TRIAL_RUNNER_THREW";

/** Every pack failure: the message is the code and nothing else. */
export class JV1PackError extends Error {
  readonly code: JV1PackCode;
  constructor(code: JV1PackCode) {
    super(code);
    this.name = "JV1PackError";
    this.code = code;
  }
}

const COMMIT_SHA = /^[0-9a-f]{40}$/;

export { J_V1_GIT_INHERITED_ENV, J_V1_GIT_OPTIONS, jV1GitEnv };

/** Hardened git, text stdout (see `jV1Git`). */
function git(repoRoot: string, args: readonly string[]): { status: number | null; stdout: string } {
  const r = jV1Git(repoRoot, args);
  return { status: r.status, stdout: r.stdout.toString("utf8") };
}

/**
 * The j-v1 pre-registration hash of prereg.json as committed at `commit`, or null. This is
 * the harness's `jV1PreregHashAtCommit` itself (one hardened, hash-verified lookup), kept
 * under this name for the pack's callers.
 */
export const jV1PreregHashInCommit = jV1PreregHashAtCommit;

export type JV1FrozenCommitCheck =
  | {
      readonly ok: true;
      readonly commit: string;
      /** Derived from the repository, never supplied: what the pack must record. */
      readonly preregHash: string;
      readonly loaded: LoadedJV1Prereg;
    }
  | { readonly ok: false; readonly code: JV1FrozenCommitCode };

/**
 * Check that `commit` froze the j-v1 pre-registration this repository holds (spec §3 item 2).
 * The expected hash is the hash of prereg.json as committed at `commit`; it must equal the
 * hash of the pre-registration `loadJV1Prereg` accepts from `repoRoot` (which also checks the
 * frozen analysis script against its pinned SHA-256). No hash is taken from the caller.
 */
export function verifyJV1FrozenCommit(repoRoot: string, commit: string): JV1FrozenCommitCheck {
  if (typeof commit !== "string" || !COMMIT_SHA.test(commit))
    return { ok: false, code: "FROZEN_COMMIT_FORMAT" };
  const resolved = git(repoRoot, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
  if (resolved.status !== 0 || resolved.stdout.trim() !== commit)
    return { ok: false, code: "FROZEN_COMMIT_UNKNOWN" };
  const main = git(repoRoot, ["rev-parse", "--verify", "--quiet", `${J_V1_MAIN_REF}^{commit}`]);
  if (main.status !== 0) return { ok: false, code: "FROZEN_COMMIT_MAIN_REF_MISSING" };
  const ancestor = git(repoRoot, ["merge-base", "--is-ancestor", commit, J_V1_MAIN_REF]);
  if (ancestor.status !== 0) return { ok: false, code: "FROZEN_COMMIT_NOT_ON_MAIN" };
  // Git's answer above is not believed on its own: every commit from main's tip down to the
  // frozen commit is re-hashed, and the path is found from those verified objects (B2-a).
  const walked = verifiedIsAncestor(repoRoot, commit, J_V1_MAIN_REF);
  if (walked === "corrupt") return { ok: false, code: "FROZEN_COMMIT_OBJECT_CORRUPT" };
  if (walked !== "ancestor") return { ok: false, code: "FROZEN_COMMIT_NOT_ON_MAIN" };
  // The commit, each tree on the path and the blob are re-hashed too.
  const atCommit = jV1PreregAtCommit(repoRoot, commit);
  if (atCommit.kind === "corrupt") return { ok: false, code: "FROZEN_COMMIT_OBJECT_CORRUPT" };
  if (atCommit.kind !== "ok") return { ok: false, code: "FROZEN_COMMIT_NO_PREREG" };
  const committed = atCommit.hash;
  let loaded: LoadedJV1Prereg;
  try {
    loaded = loadJV1Prereg(repoRoot);
  } catch {
    return { ok: false, code: "PREREG_LOAD_REFUSED" };
  }
  if (loaded.hash !== committed) return { ok: false, code: "PREREG_HASH_MISMATCH" };
  return { ok: true, commit, preregHash: committed, loaded };
}

export interface JV1PackHeader {
  readonly schema: typeof J_V1_PACK_SCHEMA;
  readonly track: "J";
  readonly version: "j-v1";
  readonly preregPath: typeof J_V1_PREREG_PATH;
  /** SHA-256 over the canonical JSON of prereg.json at `preregCommit` (spec §3 items 1-2). */
  readonly preregHash: string;
  /** The commit on main that froze the pre-registration (spec §3 item 2). */
  readonly preregCommit: string;
  readonly analysisScript: typeof J_V1_ANALYSIS_PATH;
  readonly analysisSha256: string;
  /** The number of scheduled trials: every task, both arms, k times each. */
  readonly trials: number;
  /** True for a plumbing pack: it accepts only simulated rows and is never evidence. */
  readonly simulated: boolean;
  /**
   * The pack's positive provenance (#936), derived from `simulated`: `"real"` or
   * `"simulated"`. The shared guard counts rows only in a `"real"` pack.
   */
  readonly provenance: JRowProvenance;
}

export interface JV1HaltRecord {
  readonly schema: typeof J_V1_HALT_SCHEMA;
  readonly code: JV1PackCode;
  /** The scheduled trial the pack halted at. */
  readonly seq: number;
}

export interface JV1Pack {
  readonly dir: string;
  readonly header: JV1PackHeader;
  readonly schedule: readonly JScheduledTrial[];
  /** Rows written so far, in schedule order. */
  rowCount(): number;
  /** The next scheduled trial, or null when every trial has a row. */
  next(): JScheduledTrial | null;
  /**
   * Record that the next scheduled trial is starting (a `start` line in `attempts.jsonl`) and
   * return it. Call it before the trial runs: a process that dies mid-trial leaves a start
   * with no row, and the next open halts the pack with `TRIAL_INTERRUPTED`.
   */
  begin(): JScheduledTrial;
  /**
   * Append the row of the trial `begin` started. A row that does not fit, or a row with no
   * started trial, halts the pack and throws.
   */
  append(row: unknown): void;
  /** Halt the pack at the next trial with `code` (codes only). */
  halt(code: JV1PackCode): void;
}

export interface OpenJV1PackOptions {
  readonly dir: string;
  readonly repoRoot: string;
  /** The commit on main the pre-registration was frozen in. */
  readonly commit: string;
  readonly simulated: boolean;
}

function expectedHeader(check: Extract<JV1FrozenCommitCheck, { ok: true }>, simulated: boolean) {
  const analysis = (check.loaded.prereg as unknown as { analysis: { sha256: string } }).analysis;
  const header: JV1PackHeader = {
    schema: J_V1_PACK_SCHEMA,
    track: "J",
    version: "j-v1",
    preregPath: J_V1_PREREG_PATH,
    preregHash: check.preregHash,
    preregCommit: check.commit,
    analysisScript: J_V1_ANALYSIS_PATH,
    analysisSha256: analysis.sha256,
    trials: jV1Schedule(check.loaded.prereg).length,
    simulated,
    provenance: jRowProvenance(simulated),
  };
  return header;
}

/**
 * The analysis input, with the frozen-commit lookup the shared guard calls (#716). Finalize
 * passes the full hardened lookup (`jV1PreregHashAtCommit`); the per-row fit check passes
 * `cachedLookup`, which reuses the hash this open's `verifyJV1FrozenCommit` just derived for
 * the pack's own commit instead of re-reading git 360 times.
 */
function analysisInput(
  check: Extract<JV1FrozenCommitCheck, { ok: true }>,
  lookup: (commit: string) => string | null,
  pack: JV1PackHeader,
  rows: readonly unknown[],
) {
  const input = {
    prereg: check.loaded.prereg,
    packPreregHash: check.preregHash,
    packPreregCommit: check.commit,
    preregHashAtCommit: lookup,
    pack,
    rows,
  };
  return input;
}

function cachedLookup(repoRoot: string, check: Extract<JV1FrozenCommitCheck, { ok: true }>) {
  return (c: string) =>
    c === check.commit ? check.preregHash : jV1PreregHashAtCommit(repoRoot, c);
}

/**
 * Run the frozen analysis on a schedule prefix ending in the candidate row. The prefix fits
 * only when the analysis computed (a complete pack) or refused for nothing but the trials not
 * run yet (`DESIGN_MISSING`). Any other refusal is a misfit: fail closed.
 */
function rowMisfit(
  repoRoot: string,
  check: Extract<JV1FrozenCommitCheck, { ok: true }>,
  header: JV1PackHeader,
  rows: readonly unknown[],
): "ROW_INVALID" | "ROW_NOT_SCHEDULED" | "ANALYSIS_REFUSED" | null {
  const result = analyzeJV1(analysisInput(check, cachedLookup(repoRoot, check), header, rows));
  if (result.computed) return null;
  const { reasons } = result;
  if (reasons.some((r) => r.startsWith("ROW_INVALID"))) return "ROW_INVALID";
  if (reasons.some((r) => r.startsWith("DESIGN_") && !r.startsWith("DESIGN_MISSING")))
    return "ROW_NOT_SCHEDULED";
  if (reasons.length === 0 || reasons.some((r) => !r.startsWith("DESIGN_MISSING")))
    return "ANALYSIS_REFUSED";
  return null;
}

/** Does `row` fit `want` and the pack's mode? Checked before the frozen validator runs. */
function quickMisfit(row: unknown, want: JScheduledTrial, simulated: boolean): JV1PackCode | null {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return "ROW_INVALID";
  const r = row as Partial<JTrialRow>;
  if (r.seq !== want.seq || r.taskId !== want.taskId || r.arm !== want.arm)
    return "ROW_NOT_SCHEDULED";
  if (r.simulated !== simulated) return "ROW_MODE_MISMATCH";
  return null;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Create or resume a j-v1 pack. Throws `JV1PackError` (codes only) on any refusal. */
export function openJV1Pack(opts: OpenJV1PackOptions): JV1Pack {
  const check = verifyJV1FrozenCommit(opts.repoRoot, opts.commit);
  if (!check.ok) throw new JV1PackError(check.code);
  const header = expectedHeader(check, opts.simulated === true);
  const schedule = jV1Schedule(check.loaded.prereg);
  const { dir } = opts;
  const packPath = join(dir, PACK_FILE);
  const rowsPath = join(dir, ROWS_FILE);
  const haltPath = join(dir, HALT_FILE);
  const attemptsPath = join(dir, ATTEMPTS_FILE);

  if (existsSync(haltPath)) throw new JV1PackError("PACK_HALTED");
  if (existsSync(join(dir, ANALYSIS_FILE))) throw new JV1PackError("PACK_FINALIZED");

  // Halt: the ledger line first, then halted.json. Either one alone halts the pack on open,
  // so a deleted halted.json does not reopen it. The first halt wins.
  const haltAt = (code: JV1PackCode, seq: number) => {
    if (existsSync(haltPath)) return;
    appendFileSync(
      attemptsPath,
      `${canonicalJson({ schema: J_V1_ATTEMPT_SCHEMA, kind: "halt", seq, code })}\n`,
    );
    const record: JV1HaltRecord = { schema: J_V1_HALT_SCHEMA, code, seq };
    writeFileSync(haltPath, `${JSON.stringify(record)}\n`, { flag: "wx" });
  };

  const rows: unknown[] = [];
  /** Trials with a `start` line in the ledger: equals `rows.length`, or one more mid-trial. */
  let started = 0;
  if (existsSync(packPath)) {
    const onDisk = readJson(packPath);
    if (onDisk === undefined || canonicalJson(onDisk) !== canonicalJson(header))
      throw new JV1PackError("PACK_HEADER_MISMATCH");
    if (!existsSync(rowsPath)) throw new JV1PackError("PACK_NOT_SCHEDULE_PREFIX");
    const text = readFileSync(rowsPath, "utf8");
    if (text.length > 0 && !text.endsWith("\n")) throw new JV1PackError("PACK_TORN_LINE");
    const lines = text.length === 0 ? [] : text.slice(0, -1).split("\n");
    if (lines.length > schedule.length) throw new JV1PackError("PACK_NOT_SCHEDULE_PREFIX");
    for (const [i, line] of lines.entries()) {
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        throw new JV1PackError("PACK_NOT_SCHEDULE_PREFIX");
      }
      const want = schedule[i] as JScheduledTrial;
      if (quickMisfit(row, want, header.simulated) !== null)
        throw new JV1PackError("PACK_NOT_SCHEDULE_PREFIX");
      rows.push(row);
    }
    if (rows.length > 0 && rowMisfit(opts.repoRoot, check, header, rows) !== null)
      throw new JV1PackError("PACK_NOT_SCHEDULE_PREFIX");
    started = readLedger(attemptsPath, schedule);
    if (started === rows.length + 1) {
      // A trial started and no row was written: the process died mid-trial. The attempt is
      // kept (the ledger is never edited), is not an outcome (no row), and is never re-run.
      haltAt("TRIAL_INTERRUPTED", rows.length);
      throw new JV1PackError("TRIAL_INTERRUPTED");
    }
    if (started !== rows.length) throw new JV1PackError("PACK_LEDGER_MISMATCH");
  } else {
    if (existsSync(dir) && readdirSync(dir).length > 0)
      throw new JV1PackError("PACK_HEADER_MISSING");
    mkdirSync(dir, { recursive: true });
    writeFileSync(packPath, `${JSON.stringify(header, null, 2)}\n`, { flag: "wx" });
    writeFileSync(rowsPath, "", { flag: "wx" });
    writeFileSync(attemptsPath, "", { flag: "wx" });
  }

  const failClosed = (code: JV1PackCode): never => {
    haltAt(code, rows.length);
    throw new JV1PackError(code);
  };

  const pack: JV1Pack = {
    dir,
    header,
    schedule,
    rowCount: () => rows.length,
    next: () => schedule[rows.length] ?? null,
    halt: (code) => haltAt(code, rows.length),
    begin() {
      if (existsSync(haltPath)) throw new JV1PackError("PACK_HALTED");
      const want = schedule[rows.length];
      if (want === undefined) throw new JV1PackError("PACK_COMPLETE");
      if (started !== rows.length) return failClosed("TRIAL_ALREADY_STARTED");
      const line = { schema: J_V1_ATTEMPT_SCHEMA, kind: "start", ...trialKey(want) };
      appendFileSync(attemptsPath, `${canonicalJson(line)}\n`);
      started += 1;
      return want;
    },
    append(row) {
      if (existsSync(haltPath)) throw new JV1PackError("PACK_HALTED");
      // A finalized pack is complete, so `PACK_COMPLETE` below refuses it.
      const want = schedule[rows.length];
      if (want === undefined) throw new JV1PackError("PACK_COMPLETE");
      if (started !== rows.length + 1) return failClosed("ROW_NOT_STARTED");
      const misfit =
        quickMisfit(row, want, header.simulated) ??
        rowMisfit(opts.repoRoot, check, header, [...rows, row]);
      if (misfit !== null) return failClosed(misfit);
      const line = canonicalJson(row);
      appendFileSync(rowsPath, `${line}\n`);
      // Keep what was written, not the caller's object: a later mutation of it cannot change
      // the prefix the next row is checked against.
      rows.push(JSON.parse(line));
    },
  };
  return pack;
}

function trialKey(t: JScheduledTrial) {
  return { seq: t.seq, taskId: t.taskId, arm: t.arm };
}

/**
 * Read the attempt ledger of a pack being resumed and return how many trials it started.
 * Every `start` line must be the next scheduled trial, in order; a `halt` line halts the pack.
 * A missing ledger, an unknown line or a start out of order is `PACK_LEDGER_MISMATCH`; a torn
 * last line is `PACK_TORN_LINE` (never repaired).
 */
function readLedger(path: string, schedule: readonly JScheduledTrial[]): number {
  if (!existsSync(path)) throw new JV1PackError("PACK_LEDGER_MISMATCH");
  const text = readFileSync(path, "utf8");
  if (text.length > 0 && !text.endsWith("\n")) throw new JV1PackError("PACK_TORN_LINE");
  const lines = text.length === 0 ? [] : text.slice(0, -1).split("\n");
  let started = 0;
  let halted = false;
  for (const line of lines) {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new JV1PackError("PACK_LEDGER_MISMATCH");
    }
    if (typeof ev !== "object" || ev === null || ev.schema !== J_V1_ATTEMPT_SCHEMA)
      throw new JV1PackError("PACK_LEDGER_MISMATCH");
    if (ev.kind === "halt") {
      halted = true;
      continue;
    }
    const want = schedule[started];
    if (
      ev.kind !== "start" ||
      want === undefined ||
      canonicalJson(ev) !==
        canonicalJson({ schema: J_V1_ATTEMPT_SCHEMA, kind: "start", ...trialKey(want) })
    )
      throw new JV1PackError("PACK_LEDGER_MISMATCH");
    started += 1;
  }
  if (halted) throw new JV1PackError("PACK_HALTED");
  return started;
}

export type RunJV1Outcome =
  | { readonly status: "complete"; readonly rows: number }
  | { readonly status: "halted"; readonly code: JV1PackCode; readonly seq: number };

/**
 * Run every remaining scheduled trial of `pack`, in order, through `runTrial`, appending each
 * row. Each trial's start is recorded (`pack.begin`) BEFORE `runTrial` is called, so a process
 * that dies mid-trial is visible on the next open. A runner that throws, or a row that does
 * not fit, halts the pack: the loop stops and the trial is never re-run.
 */
export async function runJV1(
  pack: JV1Pack,
  runTrial: (trial: JScheduledTrial) => Promise<unknown> | unknown,
): Promise<RunJV1Outcome> {
  while (pack.next() !== null) {
    let trial: JScheduledTrial;
    try {
      trial = pack.begin();
    } catch (e) {
      // Anything else (a file-system failure) propagates: no trial has run, and a torn start
      // line is refused on the next open.
      if (!(e instanceof JV1PackError)) throw e;
      return { status: "halted", code: e.code, seq: pack.rowCount() };
    }
    let row: unknown;
    try {
      row = await runTrial(trial);
    } catch {
      pack.halt("TRIAL_RUNNER_THREW");
      return { status: "halted", code: "TRIAL_RUNNER_THREW", seq: trial.seq };
    }
    try {
      pack.append(row);
    } catch (e) {
      const code = e instanceof JV1PackError ? e.code : "ROW_INVALID";
      if (!(e instanceof JV1PackError)) pack.halt(code);
      return { status: "halted", code, seq: trial.seq };
    }
  }
  return { status: "complete", rows: pack.rowCount() };
}

export interface JV1PackAnalysis {
  readonly schema: typeof J_V1_PACK_ANALYSIS_SCHEMA;
  /** Copied from the pack header: a simulated pack's analysis is never evidence. */
  readonly simulated: boolean;
  readonly preregHash: string;
  readonly preregCommit: string;
  readonly rows: number;
  readonly result: JV1Result;
}

/**
 * Finalize a complete pack: re-check its frozen commit and header against the repository,
 * refuse a halted, torn, incomplete or already finalized pack, run the frozen `analyzeJV1`
 * on its rows and write `analysis.json` once.
 */
export function finalizeJV1Pack(opts: {
  readonly dir: string;
  readonly repoRoot: string;
}): JV1PackAnalysis {
  const { dir, repoRoot } = opts;
  if (existsSync(join(dir, HALT_FILE))) throw new JV1PackError("PACK_HALTED");
  if (existsSync(join(dir, ANALYSIS_FILE))) throw new JV1PackError("PACK_FINALIZED");
  const onDisk = readJson(join(dir, PACK_FILE)) as Partial<JV1PackHeader> | undefined;
  if (onDisk === undefined || onDisk === null || typeof onDisk !== "object")
    throw new JV1PackError("PACK_HEADER_MISSING");
  if (typeof onDisk.preregCommit !== "string" || typeof onDisk.simulated !== "boolean")
    throw new JV1PackError("PACK_HEADER_MISMATCH");
  // Re-opening re-verifies the frozen commit, re-derives the header (the hash from the
  // repository, never from pack.json) and re-validates every row as a schedule prefix.
  const pack = openJV1Pack({
    dir,
    repoRoot,
    commit: onDisk.preregCommit,
    simulated: onDisk.simulated,
  });
  if (pack.next() !== null) throw new JV1PackError("PACK_INCOMPLETE");
  const check = verifyJV1FrozenCommit(repoRoot, pack.header.preregCommit);
  if (!check.ok) throw new JV1PackError(check.code);
  const rows = readFileSync(join(dir, ROWS_FILE), "utf8")
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
  // The full hardened lookup, read fresh: the decision the analysis writes never uses a cache.
  // The guard reads the pack file exactly as it is on disk (#936); open checked it equals the
  // header this repository derives.
  const result = analyzeJV1(
    analysisInput(check, (c) => jV1PreregHashAtCommit(repoRoot, c), onDisk as JV1PackHeader, rows),
  );
  const out: JV1PackAnalysis = {
    schema: J_V1_PACK_ANALYSIS_SCHEMA,
    simulated: pack.header.simulated,
    preregHash: check.preregHash,
    preregCommit: check.commit,
    rows: rows.length,
    result,
  };
  writeFileSync(join(dir, ANALYSIS_FILE), `${JSON.stringify(out, null, 2)}\n`, { flag: "wx" });
  return out;
}
