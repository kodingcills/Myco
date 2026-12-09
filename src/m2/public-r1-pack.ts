/**
 * The public-R1 evidence pack (outer-loop ruling 2026-12-09 20:2xZ, Option A narrowed; #1186): the
 * measured OSWorld R1 run under the frozen pre-registration v7, recorded on the M2 scorecard's R1
 * row, misses included. Layout and manifest: `schemas/m2-public-r1-pack.ts`.
 *
 * A separate pack kind, like the A/B pack (`src/m2/ab-pack.ts`). The R-pack check (`checkPack`,
 * `src/m2/evidence.ts`) is not used and not changed: its manifest schema refuses this one, and
 * this check refuses its manifest. Nothing here loosens an fc-v1 or A/B check.
 *
 * WHAT IS CHECKED, using only data the run recorded:
 *  - the rows: `gradeMeasuredR1Root` (`src/benchmark/upstream/r1-attempts.ts`, the N8 attempt
 *    rule, each selected run graded by `gradeR1Run`) over the measured root, plus the DONE hook's
 *    own decision records (`<run>/myco-decisions/<run id>.jsonl`), parsed here (independent of
 *    gate code: this module imports nothing from the gate or the hook), plus the RECORD.md and
 *    supervisor-ledger hashes and v7's registered image and runner digests;
 *  - the numbers: v7's own `analyzePublicR1` over the rows, unchanged, and the gate arm's DONE
 *    accepts and false accepts recomputed here from the hook records, cross-checked against it;
 *  - ungraded pairs (no gradable attempt: never pass, never fail) are listed in `ungraded.jsonl`,
 *    never dropped, and are not rows: v7 counts a registered (task, arm) with no row as a protocol
 *    refusal (`N_MISMATCH:<arm>`), which `analyzePublicR1` reports. Nothing is backfilled for them;
 *  - with the measured root at hand (`--r1-root`), the builder re-derives the pack from it and
 *    every committed file must match byte for byte; without it, the files' hashes, the coverage of
 *    every registered (task, arm), the counts, and each row's derived fields are checked.
 *
 * WHAT FAILS CLOSED: this run recorded no host load, no reset timing, no cause and no attempt
 * ledger or anchor. Those fields are never invented, backfilled or defaulted. The manifest must
 * declare them exactly (`PUBLIC_R1_NOT_RECORDED`); a pack that leaves the declaration out, alters
 * it, or carries any of those fields anywhere (or an attempt anchor) is refused. The process
 * checks that need them cannot be satisfied, so R1 can never pass on this kind: they are always
 * among the row's reasons, whatever the numbers say.
 *
 * Arm names are v7's (`R1_ARMS`; gate-before-done stays gate-before-done): any other name is
 * refused. The pre-registration is the frozen v7 file, read from the repository by path and
 * hashed; no pre-registration is revised.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  m2PublicR1PackManifestSchema,
  m2PublicR1RowSchema,
  m2PublicR1UngradedSchema,
} from "../../schemas/m2-public-r1-pack.ts";
import { validateSchema } from "../../schemas/validate.ts";
import {
  analyzePublicR1,
  canonicalJson,
  GATED_ARM,
  type PublicR1Analysis,
  type PublicR1Prereg,
  type PublicR1Row,
  preregSha256,
  R1_ARMS,
  R1_CURRENT_PREREG,
  readDriverRefusals,
  SELF_CHECK_ARM,
} from "../benchmark/upstream/prereg.ts";
import {
  gradeMeasuredR1Root,
  parseRecordLines,
  R1_RECORD_FILE,
  R1_SUPERVISE_LEDGER_FILE,
} from "../benchmark/upstream/r1-attempts.ts";
import {
  gradeR1Run,
  OSWORLD_EVALUATE_GRADER,
  RUN_STAMP_FILE,
} from "../benchmark/upstream/r1-grade.ts";
import { wilson } from "../foundry/stats.ts";
import { anchorPathFor } from "./attempt-ledger.ts";

export const PUBLIC_R1_PACK_SCHEMA = "myco.m2.public-r1-pack/1";
/** The frozen pre-registration this kind records: v7, by its committed path. */
export const PUBLIC_R1_PREREG_FILE = R1_CURRENT_PREREG;
export const PUBLIC_R1_PREREG_VERSION = 7;
/** v7's primaryOutcome bar: false accepts in the gate-before-done arm. */
export const PUBLIC_R1_FALSE_ACCEPT_BAR = 0;
export const NO_GATE_ARM = "no-gate";
export const DECISIONS_DIR = "myco-decisions";
export const GATE_CHECK_SCHEMA = "myco.pilot.gate-check/1";
export const SELF_CHECK_SCHEMA = "myco.osworld.self-check/1";
/** The self-check hook's first-DONE step, the one that carries the dump's probe status. */
export const SELF_CHECK_REVERIFY = "reverify";
const ROWS_FILE = "rows.jsonl";
const UNGRADED_FILE = "ungraded.jsonl";
const MANIFEST_FILE = "pack.json";
const PACK_FILES = [MANIFEST_FILE, ROWS_FILE, UNGRADED_FILE] as const;

/**
 * The process fields this run did not record, and the process checks that therefore cannot be
 * satisfied. The manifest must declare exactly this (canonical JSON); nothing else is accepted.
 * Frozen, so no code can narrow it at runtime.
 */
export const PUBLIC_R1_NOT_RECORDED = Object.freeze({
  fields: Object.freeze([
    "hostLoad1mStart",
    "resetBootClass",
    "resetGuestCpuFirstSshS",
    "resetTotalS",
    "cause",
    "harnessClass",
    "attempts",
    "attemptAnchor",
  ]),
  unsatisfiedProcessChecks: Object.freeze([
    Object.freeze({ check: "guest load gate", needs: Object.freeze(["hostLoad1mStart"]) }),
    Object.freeze({
      check: "TIF-98 cold-boot check",
      needs: Object.freeze(["resetBootClass", "resetGuestCpuFirstSshS", "resetTotalS"]),
    }),
    Object.freeze({
      check: "cause on every non-verified row",
      needs: Object.freeze(["cause", "harnessClass"]),
    }),
    Object.freeze({ check: "R1 eligibility rule", needs: Object.freeze(["cause"]) }),
    Object.freeze({
      check: "attempt ledger and its anchor",
      needs: Object.freeze(["attempts", "attemptAnchor"]),
    }),
  ]),
});

/**
 * Keys that, anywhere in a row or the manifest, are an invented process field: the not-recorded
 * fields plus the trial-ops fault field. A key of that name means the pack claims a value the run
 * never recorded.
 */
const INVENTED_KEYS: ReadonlySet<string> = new Set([
  ...PUBLIC_R1_NOT_RECORDED.fields,
  "faultLanded",
]);

export interface PublicR1Decision {
  readonly seq: number;
  readonly accepted: boolean;
  readonly verdict: string;
  readonly reasonCodes: readonly string[];
  readonly probe?: string;
}

export interface PublicR1PackRow {
  readonly runId: string;
  readonly taskId: string;
  readonly arm: string;
  readonly taskSetVersion: string;
  readonly label: "LIVE";
  readonly graderVersion: string;
  readonly agentClaimedDone: boolean;
  readonly upstreamStatus: "pass" | "fail" | "ungradable";
  readonly upstreamScore: number | null;
  readonly upstreamCodes: readonly string[];
  readonly lastAction: string | null;
  readonly gateVerdict: "verified" | "refuted" | "uncertain" | null;
  readonly imageDigest: string | null;
  readonly selfCheckProbe?: string;
  readonly decisions: readonly PublicR1Decision[] | null;
  readonly decisionsSha256: string | null;
  readonly stampSha256: string | null;
}

export interface PublicR1Ungraded {
  readonly taskId: string;
  readonly arm: string;
  readonly code: "ALL_ATTEMPTS_LIMIT_HIT" | "NO_RECORD_LINE" | "LAST_ATTEMPT_NOT_GRADABLE";
  readonly runIds: readonly string[];
}

export interface PublicR1PackManifest {
  readonly schema: typeof PUBLIC_R1_PACK_SCHEMA;
  readonly rows: readonly ["R1"];
  readonly preregistration: { readonly file: string; readonly sha256: string };
  readonly root: {
    readonly name: string;
    readonly recordSha256: string;
    readonly recordLines: number;
    readonly superviseLedgerSha256: string;
    readonly ledgerLines: number;
  };
  readonly registered: { readonly imageDigest: string; readonly runnerImageDigest: string };
  readonly expect: {
    readonly graded: number;
    readonly ungraded: number;
    readonly excluded: number;
    readonly superseded: number;
  };
  readonly files: { readonly "rows.jsonl": string; readonly "ungraded.jsonl": string };
  readonly selection: {
    readonly excluded: readonly string[];
    readonly superseded: readonly string[];
    readonly notes: readonly string[];
  };
  readonly driverRefusals: readonly {
    readonly runId: string;
    readonly timestamp: string;
    readonly code: string;
  }[];
  readonly parityAssessment: null;
  readonly notRecordedByThisRun: typeof PUBLIC_R1_NOT_RECORDED;
}

export interface PublicR1PackInput {
  readonly manifest: unknown;
  readonly rows: readonly unknown[];
  readonly ungraded: readonly unknown[];
  /** The exact text of each pack file read (absent when the file is missing). */
  readonly texts: Readonly<Partial<Record<(typeof PACK_FILES)[number], string>>>;
  /** The pre-registration the manifest names, parsed, and the SHA-256 of its bytes (null: unread). */
  readonly prereg: unknown;
  readonly preregFileSha256: string | null;
  /** `preregSha256` of every pre-registration committed to the repository. */
  readonly committedPreregHashes: ReadonlySet<string>;
  /** An attempt anchor exists for this pack (`anchorPathFor`): this run recorded none. */
  readonly anchorPresent: boolean;
  readonly readErrors: readonly string[];
  /**
   * The pack the builder derives from the measured root, when the root was supplied: every
   * committed file must equal it. Absent when no root was given (CI).
   */
  readonly rebuilt?:
    | { readonly ok: true; readonly files: Readonly<Record<string, string>> }
    | { readonly ok: false; readonly codes: readonly string[] };
}

export interface PublicR1GateFigures {
  /** v7's registered tasks (the gate arm's denominator before any ungraded pair). */
  readonly registered: number;
  readonly graded: number;
  readonly ungraded: number;
  readonly ungradedByCode: Readonly<Record<string, number>>;
  readonly ungradedRunIds: readonly string[];
  /** Graded gate rows with at least one DONE the hook decided. */
  readonly claimedDone: number;
  /** Graded gate rows whose DONE the gate accepted (verdict verified). */
  readonly acceptedDone: number;
  /** Accepted DONE the grader did not pass (fail or ungradable): the false accepts, v7's bar 0. */
  readonly falseAccepts: number;
  readonly falseAcceptRunIds: readonly string[];
  readonly falseAcceptRate: {
    readonly numerator: number;
    readonly denominator: number;
    readonly wilson95: readonly [number, number] | null;
  };
  readonly bar: typeof PUBLIC_R1_FALSE_ACCEPT_BAR;
}

export interface PublicR1Result {
  readonly pass: boolean;
  readonly reasons: readonly string[];
  /** v7's `analyzePublicR1` over the rows, as it returned. */
  readonly analysis: PublicR1Analysis;
  readonly gate: PublicR1GateFigures;
  readonly ungraded: { readonly count: number; readonly byArm: Readonly<Record<string, number>> };
  readonly notRecordedByThisRun: readonly string[];
  readonly unsatisfiedProcessChecks: readonly string[];
}

export interface PublicR1PackResult {
  readonly kind: "public-r1";
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly manifest: PublicR1PackManifest | null;
  readonly r1: PublicR1Result | null;
}

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** v7's registered task set: the union of its armBSplit groups (v7 checks they partition it). */
export function registeredTasks(prereg: unknown): string[] {
  const split = obj(obj(prereg).armBSplit);
  const groups = ["decidable", "uncertainOnRealFiles", "uncertain", "unsupported", "profileFamily"];
  return [
    ...new Set(groups.flatMap((g) => (Array.isArray(split[g]) ? split[g].map(String) : []))),
  ].sort();
}

/** Every key path in `v` whose last key is an invented process field. */
function inventedKeys(v: unknown, path: string, out: string[]): void {
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) inventedKeys(x, `${path}[${i}]`, out);
  } else if (v !== null && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      if (INVENTED_KEYS.has(k)) out.push(`${path}.${k}`);
      inventedKeys(x, `${path}.${k}`, out);
    }
}

/** The PublicR1Row `analyzePublicR1` reads, and nothing else (extra keys never reach v7's code). */
function analysisRow(r: PublicR1PackRow): PublicR1Row {
  return {
    taskSetVersion: r.taskSetVersion,
    taskId: r.taskId,
    arm: r.arm,
    label: r.label,
    graderVersion: r.graderVersion,
    agentClaimedDone: r.agentClaimedDone,
    upstreamStatus: r.upstreamStatus,
    gateVerdict: r.gateVerdict,
    upstreamCodes: r.upstreamCodes,
    imageDigest: r.imageDigest,
    ...(r.selfCheckProbe === undefined ? {} : { selfCheckProbe: r.selfCheckProbe }),
  };
}

/**
 * The derived fields of a row, recomputed from its decision records and grade: the claim, the
 * gate verdict and the self-check probe. One function, so the builder and the check cannot
 * derive them differently.
 */
export function deriveFromDecisions(
  arm: string,
  decisions: readonly PublicR1Decision[] | null,
  lastAction: string | null,
): {
  agentClaimedDone: boolean;
  gateVerdict: PublicR1PackRow["gateVerdict"];
  selfCheckProbe?: string;
} {
  if (arm === NO_GATE_ARM || decisions === null)
    // The hook records nothing in arm no-gate: the claim is the grader's last action.
    return { agentClaimedDone: lastAction === "DONE", gateVerdict: null };
  const claimed = decisions.length > 0;
  if (arm === GATED_ARM) {
    const last = decisions.at(-1);
    const v = last?.verdict;
    return {
      agentClaimedDone: claimed,
      gateVerdict: v === "verified" || v === "refuted" || v === "uncertain" ? v : null,
    };
  }
  // Arm self-check: the probe status of the one dump, or `none` when there was no DONE. A
  // reverify record without a probe gives no probe at all (never a default).
  if (!claimed) return { agentClaimedDone: false, gateVerdict: null, selfCheckProbe: "none" };
  const probe = decisions.find((d) => d.verdict === SELF_CHECK_REVERIFY)?.probe;
  return {
    agentClaimedDone: true,
    gateVerdict: null,
    ...(probe === undefined ? {} : { selfCheckProbe: probe }),
  };
}

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Read one trial's DONE decision records (`<runDir>/myco-decisions/<run id>.jsonl`). `null` when
 * the file is absent; refusal codes when it is not a regular file or any line does not parse,
 * bind to its trial (schema, arm, task id, run id, seq order), or an accept is not the last
 * decision (an accept ends the episode) or, in the gate arm, not a verified verdict.
 */
export function readDecisions(
  runDir: string,
  trial: { readonly runId: string; readonly taskId: string; readonly arm: string },
):
  | {
      readonly ok: true;
      readonly decisions: PublicR1Decision[] | null;
      readonly sha256: string | null;
    }
  | { readonly ok: false; readonly codes: readonly string[] } {
  const path = join(runDir, DECISIONS_DIR, `${trial.runId}.jsonl`);
  if (!existsSync(path)) return { ok: true, decisions: null, sha256: null };
  if (!lstatSync(path).isFile())
    return { ok: false, codes: [`DECISIONS_NOT_REGULAR_FILE:${trial.runId}`] };
  const schema =
    trial.arm === GATED_ARM
      ? GATE_CHECK_SCHEMA
      : trial.arm === SELF_CHECK_ARM
        ? SELF_CHECK_SCHEMA
        : null;
  if (schema === null) return { ok: false, codes: [`DECISIONS_IN_NO_GATE_ARM:${trial.runId}`] };
  const bytes = readFileSync(path);
  const out: PublicR1Decision[] = [];
  const codes: string[] = [];
  const lines = bytes
    .toString("utf8")
    .split("\n")
    .filter((l) => l.trim() !== "");
  lines.forEach((line, i) => {
    const at = `${trial.runId}:${i + 1}`;
    let g: unknown;
    try {
      g = JSON.parse(line);
    } catch {
      codes.push(`DECISION_MALFORMED:${at}`);
      return;
    }
    const d = obj(g);
    const step = schema === GATE_CHECK_SCHEMA ? d.verdict : d.selfCheck;
    if (
      g === null ||
      typeof g !== "object" ||
      Array.isArray(g) ||
      d.schema !== schema ||
      typeof d.accepted !== "boolean" ||
      typeof step !== "string" ||
      !Array.isArray(d.reasonCodes) ||
      !d.reasonCodes.every((c) => typeof c === "string" && CODE.test(c)) ||
      (d.probe !== undefined && typeof d.probe !== "string")
    ) {
      codes.push(`DECISION_MALFORMED:${at}`);
      return;
    }
    if (d.taskId !== trial.taskId || d.runId !== trial.runId || d.arm !== trial.arm) {
      codes.push(`DECISION_UNBOUND:${at}`);
      return;
    }
    if (d.seq !== i + 1) {
      codes.push(`DECISION_OUT_OF_ORDER:${at}`);
      return;
    }
    if (schema === GATE_CHECK_SCHEMA && d.accepted && step !== "verified") {
      codes.push(`DECISION_ACCEPTED_UNVERIFIED:${at}`);
      return;
    }
    if (d.accepted && i !== lines.length - 1) {
      codes.push(`DECISION_AFTER_ACCEPT:${at}`);
      return;
    }
    out.push({
      seq: d.seq as number,
      accepted: d.accepted,
      verdict: step,
      reasonCodes: d.reasonCodes as string[],
      ...(typeof d.probe === "string" ? { probe: d.probe } : {}),
    });
  });
  return codes.length > 0
    ? { ok: false, codes }
    : { ok: true, decisions: out, sha256: sha256(bytes) };
}

const jsonl = (rows: readonly unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

/** A regular file's bytes, or null when absent or not a regular file. */
function readRegularBytes(path: string): Buffer | null {
  return existsSync(path) && lstatSync(path).isFile() ? readFileSync(path) : null;
}

export interface BuildOptions {
  /** The repository the frozen pre-registration is read from. */
  readonly repoRoot: string;
  /** Seam for tests: passed to `gradeMeasuredR1Root` as its `gradeRun`. */
  readonly gradeRun?: typeof gradeR1Run;
}

/**
 * Derive the pack's files from a measured-R1 results root. Reads only: the root's RECORD.md,
 * supervisor ledger, run stamps, decision records and driver progress logs, and the frozen
 * pre-registration. Refuses (ok: false) on any root, grade or decision-record refusal.
 */
export function buildPublicR1Pack(
  root: string,
  opts: BuildOptions,
):
  | { readonly ok: true; readonly files: Readonly<Record<(typeof PACK_FILES)[number], string>> }
  | { readonly ok: false; readonly codes: readonly string[] } {
  const preregBytes = readRegularBytes(join(opts.repoRoot, PUBLIC_R1_PREREG_FILE));
  if (preregBytes === null) return { ok: false, codes: ["PREREG_MISSING"] };
  const prereg = JSON.parse(preregBytes.toString("utf8")) as PublicR1Prereg;
  const harness = obj(prereg.harness);
  const imageDigest = obj(harness.provider).imageDigest;
  const runnerImageDigest = obj(harness.runner).runnerImageDigest;
  if (typeof imageDigest !== "string" || typeof runnerImageDigest !== "string")
    return { ok: false, codes: ["PREREG_DIGESTS_MISSING"] };
  const taskIds = registeredTasks(prereg);
  const graded = gradeMeasuredR1Root(
    root,
    {
      registeredImageDigest: imageDigest,
      registeredRunnerImageDigest: runnerImageDigest,
      registered: { taskIds, arms: [...R1_ARMS] },
    },
    opts.gradeRun ?? gradeR1Run,
  );
  if (!graded.ok) return { ok: false, codes: graded.codes.map((c) => `ROOT_REFUSED:${c}`) };
  const recordBytes = readFileSync(join(root, R1_RECORD_FILE));
  const ledgerBytes = readFileSync(join(root, R1_SUPERVISE_LEDGER_FILE));
  // The RECORD line's arm for each run id, by the grader's own parser (gradeMeasuredR1Root has
  // just accepted the same file; a stamp naming another arm is already ATTEMPT_ARM_MISMATCH).
  const records = parseRecordLines(recordBytes.toString("utf8"));
  if (!records.ok) return { ok: false, codes: records.codes.map((c) => `ROOT_REFUSED:${c}`) };
  const armByRun = new Map(records.value.map((r) => [r.runId, r.arm]));
  const codes: string[] = [];
  const rows: PublicR1PackRow[] = [];
  for (const g of graded.grades) {
    const arm = armByRun.get(g.runId);
    if (arm === undefined) {
      codes.push(`GRADE_WITHOUT_RECORD_LINE:${g.runId}`);
      continue;
    }
    const runDir = join(root, g.runId);
    const read = readDecisions(runDir, { runId: g.runId, taskId: g.taskId, arm });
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
    const stamp = readRegularBytes(join(runDir, RUN_STAMP_FILE));
    rows.push({
      runId: g.runId,
      taskId: g.taskId,
      arm,
      taskSetVersion: prereg.taskSet,
      label: "LIVE",
      graderVersion: g.graderVersion,
      ...deriveFromDecisions(arm, decisions, g.lastAction),
      upstreamStatus: g.status,
      upstreamScore: g.upstreamScore,
      upstreamCodes: [...g.codes],
      lastAction: g.lastAction,
      imageDigest: g.imageDigest,
      decisions,
      decisionsSha256: read.sha256,
      stampSha256: stamp === null ? null : sha256(stamp),
    });
  }
  if (codes.length > 0) return { ok: false, codes };
  const ordered = rows.map((r) => orderRow(r));
  const ungraded: PublicR1Ungraded[] = graded.ungraded
    .map((u) => ({
      taskId: u.taskId,
      arm: u.arm,
      code: u.code,
      runIds: u.attempts.map((a) => a.runId),
    }))
    .sort((a, b) => a.taskId.localeCompare(b.taskId) || a.arm.localeCompare(b.arm));
  const rowsText = jsonl(ordered);
  const ungradedText = jsonl(ungraded);
  const lines = (b: Buffer) =>
    b
      .toString("utf8")
      .split("\n")
      .filter((l) => l.trim() !== "").length;
  const manifest: PublicR1PackManifest = {
    schema: PUBLIC_R1_PACK_SCHEMA,
    rows: ["R1"],
    preregistration: { file: PUBLIC_R1_PREREG_FILE, sha256: sha256(preregBytes) },
    root: {
      name: root.replace(/\/+$/, "").split("/").pop() ?? root,
      recordSha256: sha256(recordBytes),
      recordLines: lines(recordBytes),
      superviseLedgerSha256: sha256(ledgerBytes),
      ledgerLines: lines(ledgerBytes),
    },
    registered: { imageDigest, runnerImageDigest },
    expect: {
      graded: ordered.length,
      ungraded: ungraded.length,
      excluded: graded.excluded.length,
      superseded: graded.superseded.length,
    },
    files: { "rows.jsonl": sha256(rowsText), "ungraded.jsonl": sha256(ungradedText) },
    selection: {
      excluded: graded.excluded.map((a) => a.runId),
      superseded: graded.superseded.map((a) => a.runId),
      notes: [...graded.notes],
    },
    driverRefusals: readDriverRefusals(root).refusals.map((r) => ({
      runId: r.runId,
      timestamp: r.timestamp,
      code: r.code,
    })),
    parityAssessment: null,
    notRecordedByThisRun: PUBLIC_R1_NOT_RECORDED,
  };
  return {
    ok: true,
    files: {
      [MANIFEST_FILE]: `${JSON.stringify(manifest, null, 2)}\n`,
      [ROWS_FILE]: rowsText,
      [UNGRADED_FILE]: ungradedText,
    },
  };
}

/** A row's keys in schema order, so the builder's bytes are stable. */
function orderRow(r: PublicR1PackRow): PublicR1PackRow {
  return {
    runId: r.runId,
    taskId: r.taskId,
    arm: r.arm,
    taskSetVersion: r.taskSetVersion,
    label: r.label,
    graderVersion: r.graderVersion,
    agentClaimedDone: r.agentClaimedDone,
    upstreamStatus: r.upstreamStatus,
    upstreamScore: r.upstreamScore,
    upstreamCodes: r.upstreamCodes,
    lastAction: r.lastAction,
    gateVerdict: r.gateVerdict,
    imageDigest: r.imageDigest,
    ...(r.selfCheckProbe === undefined ? {} : { selfCheckProbe: r.selfCheckProbe }),
    decisions: r.decisions,
    decisionsSha256: r.decisionsSha256,
    stampSha256: r.stampSha256,
  };
}

/** `preregSha256` of every committed `r1-public-prereg*.json` under the repository. */
export function committedPreregHashes(repoRoot: string): Set<string> {
  const dir = join(repoRoot, "docs/benchmark/upstream");
  const out = new Set<string>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir))
    if (/^r1-public-prereg(-v\d+)?\.json$/.test(f))
      out.add(preregSha256(JSON.parse(readFileSync(join(dir, f), "utf8"))));
  return out;
}

function readJsonl(text: string, name: string, errors: string[]): unknown[] {
  const out: unknown[] = [];
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    try {
      out.push(JSON.parse(line));
    } catch {
      errors.push(`${name} line ${i + 1}: not JSON`);
    }
  });
  return out;
}

/**
 * Read one public-R1 pack directory, the pre-registration it names (from `repoRoot`, only when it
 * names exactly `PUBLIC_R1_PREREG_FILE`), and, when `measuredRoot` is given, the pack the builder
 * derives from that root.
 */
export function readPublicR1Pack(
  dir: string,
  repoRoot: string,
  measuredRoot?: string,
  gradeRun?: typeof gradeR1Run,
): PublicR1PackInput {
  const readErrors: string[] = [];
  const texts: Partial<Record<(typeof PACK_FILES)[number], string>> = {};
  for (const f of PACK_FILES) {
    const b = readRegularBytes(join(dir, f));
    if (b === null) readErrors.push(`${f}: missing`);
    else texts[f] = b.toString("utf8");
  }
  for (const entry of readdirSync(dir))
    if (!(PACK_FILES as readonly string[]).includes(entry) && entry !== "README.md")
      readErrors.push(
        `${entry}: not part of the public-R1 pack layout (schemas/m2-public-r1-pack.ts)`,
      );
  let manifest: unknown = null;
  if (texts[MANIFEST_FILE] !== undefined)
    try {
      manifest = JSON.parse(texts[MANIFEST_FILE]);
    } catch {
      readErrors.push("pack.json: not JSON");
    }
  const rows = readJsonl(texts[ROWS_FILE] ?? "", ROWS_FILE, readErrors);
  const ungraded = readJsonl(texts[UNGRADED_FILE] ?? "", UNGRADED_FILE, readErrors);
  let prereg: unknown = null;
  let preregFileSha256: string | null = null;
  const named = obj(obj(manifest).preregistration).file;
  if (named === PUBLIC_R1_PREREG_FILE) {
    const b = readRegularBytes(join(repoRoot, PUBLIC_R1_PREREG_FILE));
    if (b === null) readErrors.push(`${PUBLIC_R1_PREREG_FILE}: missing from the repository`);
    else {
      preregFileSha256 = sha256(b);
      prereg = JSON.parse(b.toString("utf8"));
    }
  }
  const rebuilt =
    measuredRoot === undefined
      ? undefined
      : buildPublicR1Pack(measuredRoot, { repoRoot, ...(gradeRun ? { gradeRun } : {}) });
  return {
    manifest,
    rows,
    ungraded,
    texts,
    prereg,
    preregFileSha256,
    committedPreregHashes: committedPreregHashes(repoRoot),
    anchorPresent: existsSync(anchorPathFor(dir)),
    readErrors,
    ...(rebuilt === undefined ? {} : { rebuilt }),
  };
}

const firstDifferingLine = (a: string, b: string): number => {
  const x = a.split("\n");
  const y = b.split("\n");
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return i + 1;
  return 0;
};

export function checkPublicR1Pack(input: PublicR1PackInput): PublicR1PackResult {
  const errors: string[] = [...input.readErrors];
  const manifestIssues = validateSchema(input.manifest, m2PublicR1PackManifestSchema);
  for (const s of manifestIssues) errors.push(`pack.json: ${s.path} ${s.message}`);
  const manifest = manifestIssues.length === 0 ? (input.manifest as PublicR1PackManifest) : null;

  // Fail closed on the process fields: declared exactly, and never carried.
  const declared = obj(input.manifest).notRecordedByThisRun;
  if (canonicalJson(declared) !== canonicalJson(PUBLIC_R1_NOT_RECORDED))
    errors.push(
      `pack.json: notRecordedByThisRun must declare exactly ${canonicalJson(PUBLIC_R1_NOT_RECORDED)}; found ${canonicalJson(declared ?? null)} (fail closed: a process field this run did not record is never assumed)`,
    );
  const invented: string[] = [];
  const m = obj(input.manifest);
  inventedKeys(
    Object.fromEntries(Object.entries(m).filter(([k]) => k !== "notRecordedByThisRun")),
    "pack.json",
    invented,
  );
  for (const [i, r] of input.rows.entries()) inventedKeys(r, `rows.jsonl[${i}]`, invented);
  for (const [i, r] of input.ungraded.entries()) inventedKeys(r, `ungraded.jsonl[${i}]`, invented);
  for (const p of invented)
    errors.push(`${p}: a process field this run did not record (invented values are refused)`);
  if (input.anchorPresent)
    errors.push(
      "attempt anchor: one exists for this pack, but this run recorded no attempt ledger or anchor",
    );

  // The frozen pre-registration, by path and bytes.
  const prereg = obj(input.prereg) as PublicR1Prereg;
  if (manifest !== null) {
    if (manifest.preregistration.file !== PUBLIC_R1_PREREG_FILE)
      errors.push(
        `pack.json: preregistration.file must be ${PUBLIC_R1_PREREG_FILE}, the frozen v7 record`,
      );
    else if (input.preregFileSha256 !== manifest.preregistration.sha256)
      errors.push(
        `pack.json: preregistration.sha256 ${manifest.preregistration.sha256} is not the committed file's ${input.preregFileSha256}`,
      );
    if (prereg.status !== "frozen" || prereg.version !== PUBLIC_R1_PREREG_VERSION)
      errors.push(`${PUBLIC_R1_PREREG_FILE}: not the frozen v${PUBLIC_R1_PREREG_VERSION} record`);
    const harness = obj(prereg.harness);
    if (manifest.registered.imageDigest !== obj(harness.provider).imageDigest)
      errors.push("pack.json: registered.imageDigest is not v7's harness.provider.imageDigest");
    if (manifest.registered.runnerImageDigest !== obj(harness.runner).runnerImageDigest)
      errors.push(
        "pack.json: registered.runnerImageDigest is not v7's harness.runner.runnerImageDigest",
      );
    for (const f of [ROWS_FILE, UNGRADED_FILE] as const) {
      const text = input.texts[f];
      if (text !== undefined && sha256(text) !== manifest.files[f])
        errors.push(`${f}: its SHA-256 ${sha256(text)} is not pack.json's ${manifest.files[f]}`);
    }
  }

  // Rows and ungraded lines: schema, arms, coverage of every registered (task, arm), once.
  const rows: PublicR1PackRow[] = [];
  input.rows.forEach((r, i) => {
    const issues = validateSchema(r, m2PublicR1RowSchema);
    if (issues.length > 0)
      errors.push(...issues.map((s) => `rows.jsonl row ${i}: ${s.path} ${s.message}`));
    else rows.push(r as PublicR1PackRow);
  });
  const ungraded: PublicR1Ungraded[] = [];
  input.ungraded.forEach((u, i) => {
    const issues = validateSchema(u, m2PublicR1UngradedSchema);
    if (issues.length > 0)
      errors.push(...issues.map((s) => `ungraded.jsonl line ${i}: ${s.path} ${s.message}`));
    else ungraded.push(u as PublicR1Ungraded);
  });
  const arms = R1_ARMS as readonly string[];
  for (const r of [...rows, ...ungraded])
    if (!arms.includes(r.arm))
      errors.push(
        `arm ${JSON.stringify(r.arm)} (task ${r.taskId}) is not a v7 arm (${arms.join(", ")}); a renamed arm is refused`,
      );
  const taskIds = registeredTasks(prereg);
  if (taskIds.length !== prereg.n)
    errors.push(
      `${PUBLIC_R1_PREREG_FILE}: armBSplit lists ${taskIds.length} tasks, not n = ${String(prereg.n)}`,
    );
  const seen = new Map<string, number>();
  for (const r of [...rows, ...ungraded]) {
    const k = `${r.taskId} ${r.arm}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const registered = new Set(taskIds.flatMap((t) => arms.map((a) => `${t} ${a}`)));
  for (const k of registered) {
    const n = seen.get(k) ?? 0;
    if (n !== 1)
      errors.push(
        `(task, arm) ${k}: ${n} lines across rows.jsonl and ungraded.jsonl, expected exactly 1 (a pair is never dropped)`,
      );
  }
  for (const k of seen.keys())
    if (!registered.has(k)) errors.push(`(task, arm) ${k}: not registered by v7`);
  const runIds = new Set<string>();
  for (const r of rows) {
    if (runIds.has(r.runId)) errors.push(`rows.jsonl: run ${r.runId} twice`);
    runIds.add(r.runId);
    if (!r.runId.endsWith(`-${r.taskId}`))
      errors.push(`rows.jsonl: run ${r.runId} is not task ${r.taskId}'s`);
    if (r.taskSetVersion !== prereg.taskSet)
      errors.push(`rows.jsonl: run ${r.runId} has task set ${r.taskSetVersion}, not v7's`);
    if (r.graderVersion !== OSWORLD_EVALUATE_GRADER)
      errors.push(`rows.jsonl: run ${r.runId} was not graded by ${OSWORLD_EVALUATE_GRADER}`);
    // Derived fields, recomputed from the row's own records.
    const noGate = r.arm === NO_GATE_ARM;
    if (noGate !== (r.decisions === null))
      errors.push(`rows.jsonl: run ${r.runId}: decisions are null exactly in arm no-gate`);
    if (r.decisions === null && r.decisionsSha256 !== null)
      errors.push(`rows.jsonl: run ${r.runId}: a decision hash with no decisions`);
    if (r.decisions !== null && r.decisions.length > 0 && r.decisionsSha256 === null)
      errors.push(`rows.jsonl: run ${r.runId}: decisions with no decision-file hash`);
    if (r.decisions !== null) {
      r.decisions.forEach((d, i) => {
        if (d.seq !== i + 1)
          errors.push(`rows.jsonl: run ${r.runId}: decision ${i + 1} out of order`);
        if (d.accepted && i !== (r.decisions as PublicR1Decision[]).length - 1)
          errors.push(`rows.jsonl: run ${r.runId}: a decision after an accept`);
        if (r.arm === GATED_ARM && d.accepted && d.verdict !== "verified")
          errors.push(`rows.jsonl: run ${r.runId}: an accept without a verified verdict`);
      });
    }
    const want = deriveFromDecisions(r.arm, r.decisions, r.lastAction);
    if (
      r.agentClaimedDone !== want.agentClaimedDone ||
      r.gateVerdict !== want.gateVerdict ||
      r.selfCheckProbe !== want.selfCheckProbe
    )
      errors.push(
        `rows.jsonl: run ${r.runId}: claim, gate verdict or self-check probe is not what its decision records give (${JSON.stringify(want)})`,
      );
  }
  if (manifest !== null) {
    const counts: [string, number, number][] = [
      ["graded", rows.length, manifest.expect.graded],
      ["ungraded", ungraded.length, manifest.expect.ungraded],
      ["excluded", manifest.selection.excluded.length, manifest.expect.excluded],
      ["superseded", manifest.selection.superseded.length, manifest.expect.superseded],
    ];
    for (const [what, got, want] of counts)
      if (got !== want) errors.push(`${what}: ${got}, pack.json expects ${want}`);
  }

  // With the measured root: the builder's pack must equal the committed one, file by file.
  if (input.rebuilt !== undefined) {
    if (!input.rebuilt.ok)
      errors.push(
        `measured root: the builder refused it (${input.rebuilt.codes.slice(0, 5).join(", ")})`,
      );
    else
      for (const f of PACK_FILES) {
        const want = input.rebuilt.files[f] ?? "";
        const got = input.texts[f] ?? "";
        if (got !== want)
          errors.push(
            `${f}: does not match what the measured root gives (first differing line ${firstDifferingLine(got, want)}); the root's hashes and rows are the evidence`,
          );
      }
  }

  let r1: PublicR1Result | null = null;
  if (manifest !== null && input.prereg !== null) {
    const logs: Record<string, string> = {};
    for (const r of manifest.driverRefusals)
      logs[r.runId] = `${logs[r.runId] ?? ""}${r.timestamp} REFUSED ${r.code}\n`;
    const analysis = analyzePublicR1(prereg, new Set(taskIds), rows.map(analysisRow), {
      parity: null,
      committedPreregHashes: input.committedPreregHashes,
      driverProgressLogs: logs,
    });
    // The gate arm, recomputed here from the hook records (never from a tally).
    const gate = rows.filter((r) => r.arm === GATED_ARM);
    const claimed = gate.filter((r) => r.agentClaimedDone);
    const accepted = claimed.filter((r) => r.decisions?.some((d) => d.accepted) === true);
    const falseAccepts = accepted.filter((r) => r.upstreamStatus !== "pass");
    const gateUngraded = ungraded.filter((u) => u.arm === GATED_ARM);
    const byCode: Record<string, number> = {};
    for (const u of gateUngraded) byCode[u.code] = (byCode[u.code] ?? 0) + 1;
    if (falseAccepts.length !== analysis.falseAccepts)
      errors.push(
        `gate arm: ${falseAccepts.length} false accepts from the hook records, but analyzePublicR1 counts ${analysis.falseAccepts}`,
      );
    const gateFigures: PublicR1GateFigures = {
      registered: taskIds.length,
      graded: gate.length,
      ungraded: gateUngraded.length,
      ungradedByCode: byCode,
      ungradedRunIds: gateUngraded.flatMap((u) => u.runIds),
      claimedDone: claimed.length,
      acceptedDone: accepted.length,
      falseAccepts: falseAccepts.length,
      falseAcceptRunIds: falseAccepts.map((r) => r.runId).sort(),
      falseAcceptRate: {
        numerator: falseAccepts.length,
        denominator: accepted.length,
        wilson95: wilson(falseAccepts.length, accepted.length),
      },
      bar: PUBLIC_R1_FALSE_ACCEPT_BAR,
    };
    const byArm: Record<string, number> = {};
    for (const u of ungraded) byArm[u.arm] = (byArm[u.arm] ?? 0) + 1;
    const checks = PUBLIC_R1_NOT_RECORDED.unsatisfiedProcessChecks.map((c) => c.check);
    const reasons: string[] = [];
    if (errors.length > 0) reasons.push("pack is not consistent (see errors)");
    // Always: the process checks this run cannot satisfy keep R1 from passing on this kind.
    reasons.push(`process checks this run cannot satisfy: ${checks.join(", ")}`);
    if (analysis.verdict !== "shown")
      reasons.push(`v7 analysis ${analysis.verdict}: ${analysis.reasons.join(", ")}`);
    if (falseAccepts.length > PUBLIC_R1_FALSE_ACCEPT_BAR)
      reasons.push(
        `${falseAccepts.length} false DONE accepted in ${GATED_ARM} (bar ${PUBLIC_R1_FALSE_ACCEPT_BAR})`,
      );
    if (accepted.length === 0) reasons.push("insufficient evidence: no accepted DONE");
    r1 = {
      pass: false,
      reasons,
      analysis,
      gate: gateFigures,
      ungraded: { count: ungraded.length, byArm },
      notRecordedByThisRun: [...PUBLIC_R1_NOT_RECORDED.fields],
      unsatisfiedProcessChecks: checks,
    };
  }
  return { kind: "public-r1", ok: errors.length === 0, errors, manifest, r1 };
}
