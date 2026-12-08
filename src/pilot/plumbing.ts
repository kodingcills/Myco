/**
 * The Windows VM path's single-trial plumbing check (#756, the owner's 2:37 PM ET ruling of
 * 2026-11-27). One trial, serial, run before any measured Windows-path trial, that shows from
 * RECORDED ledger and summary fields only (never environment or secret content) that:
 *
 *  1. `agent-acted`: the agent acted on the desktop: at least one HCU action delivered before
 *     its DONE claim (the actuator's `hcu-actions.jsonl`, written by `scripts/myco-hcu.ts` into
 *     the trial directory, inside the attempt's start..end window, and the arm row's claim
 *     `done`);
 *  2. `gate-fired`: the gate fired: a `myco.gate/v1` check recorded with its reason codes,
 *     bound to this trial's task and run (`gate-check.json`, written by the runner in plumbing
 *     mode from the harness's own post-stop check), agreeing with the arm row's verdict. The
 *     gate must have DECIDED: `verified` with `ORACLE_PASS` or `refuted` with `ORACLE_FAIL`.
 *     An `uncertain` verdict, any harness, gate-error or request code (`GATE_CODE_CLASS`), or
 *     an arm row whose cause is the harness fails the property;
 *  3. `evaluator-scored`: the evaluator scored the end state: an independent grade recorded
 *     (`grades.jsonl` in the plumbing directory, the output of `scripts/benchmark-grade.ts`),
 *     bound to the trial, with a pass/fail status (not `ungradable`) over the very document the
 *     arm row recorded, which must still be on disk with that digest.
 *
 * This module never imports the grader (`src/benchmark/grade`, grader independence): it reads
 * the grade ROW the separate grader CLI wrote, validated against the closed grade-row schema.
 * It never reads the environment: `resolveTrialBase` takes variable NAMES only.
 *
 * A failure is a harness or plumbing problem: it blocks the measured run and is never counted.
 * Plumbing rows are labelled `plumbing: true` and are never evidence: `plumbingRowsError`
 * (`src/benchmark/check.ts`) refuses them in every benchmark check and every M2 pack, and the
 * proof export refuses a plumbing run.
 *
 * The measured-run launchers (`launchR1Live`, `launchAbLive`) refuse to start unless
 * `plumbingLaunchRefusals` finds a passing plumbing check for the SAME plan hash and trial base;
 * they re-evaluate the plumbing directory from its recorded files (a summary file is never
 * trusted on its own).
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { benchmarkArmRowSchema, benchmarkGradeRowSchema } from "../../schemas/benchmark-ledger.ts";
import { validateSchema } from "../../schemas/validate.ts";
import type { BenchmarkArmRow } from "../benchmark/check.ts";
import { GATE_API_VERSION, REASON_CODES, type ReasonCode } from "../gate/api.ts";
import { ACTION_TOOLS, HCU_ACTION_LOG_FILE, HCU_ACTION_SCHEMA } from "./hcu-actuator.ts";
import { type AttemptRecord, type LedgerState, loadLedger, PROGRESS_FILE } from "./ledger.ts";

// The actuator's action record lives beside the actuator (`scripts/myco-hcu.ts` imports only
// `hcu-actuator.ts`); re-exported here for the check's readers.
export { actionRecorder, HCU_ACTION_LOG_FILE, HCU_ACTION_SCHEMA } from "./hcu-actuator.ts";

export const PLUMBING_CHECK_SCHEMA = "myco.pilot.plumbing-check/1" as const;
/** Where `plumbing-check` writes its summary (a convenience copy: the launcher re-evaluates). */
export const PLUMBING_CHECK_FILE = "plumbing-check.json";
/** The independent grader's output for the plumbing trial, placed in the plumbing directory. */
export const PLUMBING_GRADES_FILE = "grades.jsonl";
/** The harness's own post-stop gate check, codes only (written by the runner in plumbing mode). */
export const GATE_CHECK_FILE = "gate-check.json";
export const GATE_CHECK_SCHEMA = "myco.pilot.gate-check/1" as const;
/** The captured document the runner writes beside each decided trial. */
const DOC_FILE = "doc.csv";
/** The runner's `SIMULATED_FILE` marker (not imported: the runner imports this module). */
const SIMULATED_MARKER = "SIMULATED";
const SIMULATED_PREFIX = "simulated:";

/** The plumbing identity in a plumbing run's ledger header. */
export interface PlumbingHeader {
  /** The plan hash the check is for (the R1 pilot: the config's `configSha256`). */
  readonly planSha256: string;
  /** The trial base the reset restores (`resolveTrialBase`). */
  readonly trialBase: string;
}

/** One actuator action as `scripts/myco-hcu.ts` records it: tool and outcome codes only. */
export interface HcuActionRecord {
  readonly schema: typeof HCU_ACTION_SCHEMA;
  readonly seq: number;
  readonly tool: (typeof ACTION_TOOLS)[number];
  readonly outcome: string;
  readonly at: string;
}

/** The harness's post-stop `myco.gate/v1` check, codes only (no reasons text, no refs). */
export interface GateCheckRecord {
  readonly schema: typeof GATE_CHECK_SCHEMA;
  readonly apiVersion: string;
  readonly taskId: string;
  readonly runId: string;
  readonly verdict: "verified" | "refuted" | "uncertain";
  readonly accepted: boolean;
  readonly reasonCodes: readonly string[];
}

export type PlumbingPropertyId = "agent-acted" | "gate-fired" | "evaluator-scored";
export const PLUMBING_PROPERTIES: readonly PlumbingPropertyId[] = [
  "agent-acted",
  "gate-fired",
  "evaluator-scored",
];

export interface PlumbingProperty {
  readonly id: PlumbingPropertyId;
  readonly pass: boolean;
  /** Failure codes; empty when the property passes. */
  readonly codes: readonly string[];
}

export interface PlumbingResult {
  readonly schema: typeof PLUMBING_CHECK_SCHEMA;
  /** Always true: a plumbing check is never evidence. */
  readonly plumbing: true;
  readonly pass: boolean;
  readonly planSha256: string | null;
  readonly trialBase: string | null;
  readonly trialKey: string | null;
  /** Run-level failure codes (the directory is not one valid live plumbing trial). */
  readonly errors: readonly string[];
  readonly properties: readonly PlumbingProperty[];
}

const SHA256 = /^[0-9a-f]{64}$/;
const TRIAL_BASE = /^[A-Za-z0-9._-]{1,64}$/;

const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A regular file (never a symlink) or null when absent; anything else is `undefined`. */
function readRegular(path: string): Buffer | null | undefined {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return null;
  }
  if (!st.isFile()) return undefined;
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

function isPlumbingHeader(v: unknown): v is PlumbingHeader {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const h = v as Record<string, unknown>;
  return (
    Object.keys(h).length === 2 &&
    typeof h.planSha256 === "string" &&
    SHA256.test(h.planSha256) &&
    typeof h.trialBase === "string" &&
    TRIAL_BASE.test(h.trialBase)
  );
}

const ms = (iso: unknown): number =>
  typeof iso === "string" && /^\d{4}-\d{2}-\d{2}T/.test(iso) ? Date.parse(iso) : Number.NaN;

function agentActed(trialDir: string, rec: AttemptRecord, row: BenchmarkArmRow): readonly string[] {
  const codes: string[] = [];
  if (row.claim !== "done") codes.push("NO_DONE_CLAIM");
  const raw = readRegular(join(trialDir, HCU_ACTION_LOG_FILE));
  if (raw === null) return [...codes, "HCU_ACTION_LOG_MISSING"];
  if (raw === undefined) return [...codes, "HCU_ACTION_LOG_UNREADABLE"];
  const text = raw.toString("utf8");
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const from = ms(rec.start.at);
  const to = ms(rec.end?.at);
  if (Number.isNaN(from) || Number.isNaN(to)) return [...codes, "ATTEMPT_WINDOW_UNREADABLE"];
  let delivered = 0;
  let malformed = false;
  let outside = false;
  for (let i = 0; i < lines.length; i++) {
    let a: Record<string, unknown>;
    try {
      a = JSON.parse(lines[i] as string) as Record<string, unknown>;
    } catch {
      malformed = true;
      continue;
    }
    if (
      a === null ||
      typeof a !== "object" ||
      a.schema !== HCU_ACTION_SCHEMA ||
      a.seq !== i + 1 ||
      !(ACTION_TOOLS as readonly unknown[]).includes(a.tool) ||
      typeof a.outcome !== "string" ||
      Number.isNaN(ms(a.at))
    ) {
      malformed = true;
      continue;
    }
    const t = ms(a.at);
    if (t < from || t > to) {
      outside = true;
      continue;
    }
    if (a.outcome === "delivered") delivered++;
  }
  if (malformed) codes.push("HCU_ACTION_LOG_MALFORMED");
  if (outside) codes.push("HCU_ACTION_OUTSIDE_ATTEMPT");
  if (delivered === 0) codes.push("NO_DELIVERED_ACTION");
  return codes;
}

/**
 * What each `myco.gate/v1` reason code says about whether the gate DECIDED the trial (#756 round
 * 1, D1). "The gate fired" means a real oracle decision over the end state: `verified` with
 * `ORACLE_PASS`, or `refuted` with `ORACLE_FAIL` (and its detail codes). Typed over every
 * `ReasonCode`, so a code added to the gate's vocabulary must be classified here before this
 * compiles.
 *  - `pass` / `fail`: the oracle's decision code for `verified` / `refuted`;
 *  - `fail-detail`: a detail that accompanies `ORACLE_FAIL` only;
 *  - `info`: informational, never changes the verdict;
 *  - `undecided`: the oracle ran but could not decide (the verdict is `uncertain`);
 *  - `no-decision`: the gate could not decide for a harness, gate-error or request reason (the
 *    harness codes of `gatedArmRow`, an oracle that threw or answered malformed, a refused
 *    request). Any of these fails the property, whatever the verdict says.
 */
export const GATE_CODE_CLASS = {
  ORACLE_PASS: "pass",
  ORACLE_FAIL: "fail",
  TARGET_MISMATCH: "fail-detail",
  DOCUMENT_COLLATERAL: "fail-detail",
  SHEET_SET_MISMATCH: "fail-detail",
  CLAIM_RECORDED: "info",
  ORACLE_UNCERTAIN: "undecided",
  STATE_CORRUPT: "undecided",
  ORACLE_ERROR: "no-decision",
  ORACLE_INVALID_OUTPUT: "no-decision",
  STATE_MISSING: "no-decision",
  STATE_UNREADABLE: "no-decision",
  FIXTURE_UNREADABLE: "no-decision",
  FIXTURE_MISMATCH: "no-decision",
  AUDIT_FAILED: "no-decision",
  INVALID_REQUEST: "no-decision",
  UNSUPPORTED_API_VERSION: "no-decision",
  UNKNOWN_FIELD: "no-decision",
  ORACLE_INPUT_REJECTED: "no-decision",
  ASSIGNMENT_MISMATCH: "no-decision",
  UNKNOWN_TASK: "no-decision",
} as const satisfies Record<
  ReasonCode,
  "pass" | "fail" | "fail-detail" | "info" | "undecided" | "no-decision"
>;

/** The codes a real decision may carry, per decided verdict; its decision code is required. */
const DECISION_CODES = {
  verified: { required: "pass", allowed: ["pass", "info"] },
  refuted: { required: "fail", allowed: ["fail", "fail-detail", "info"] },
} as const;

/**
 * Codes for a gate check whose codes are all in `REASON_CODES`: did the gate decide? Also the
 * decision rule of the Linux OSWorld path's plumbing check (#954, `gateDecisionCodes`).
 */
function decisionCodes(verdict: unknown, reasonCodes: readonly ReasonCode[]): string[] {
  const classes = reasonCodes.map((c) => GATE_CODE_CLASS[c]);
  if (classes.includes("no-decision")) return ["GATE_HARNESS_CODE"];
  if (verdict !== "verified" && verdict !== "refuted") return [];
  const want = DECISION_CODES[verdict];
  if (
    !classes.includes(want.required) ||
    classes.some((k) => !(want.allowed as readonly string[]).includes(k))
  )
    return ["GATE_NOT_DECIDED"];
  return [];
}

/**
 * The same decision rule for a caller that holds codes already checked against `REASON_CODES`
 * (the Linux OSWorld plumbing check, src/benchmark/upstream/plumbing.ts, which imports no gate
 * code and is handed this rule and the vocabulary by its caller). Fails closed on an unknown code.
 */
export function gateDecisionCodes(verdict: unknown, reasonCodes: readonly string[]): string[] {
  if (reasonCodes.some((c) => !(REASON_CODES as readonly string[]).includes(c)))
    return ["GATE_CHECK_UNKNOWN_CODE"];
  return decisionCodes(verdict, reasonCodes as readonly ReasonCode[]);
}

function gateFired(trialDir: string, rec: AttemptRecord, row: BenchmarkArmRow): readonly string[] {
  const codes: string[] = [];
  if (row.gate === null || row.gate.called !== true) codes.push("GATE_NOT_CALLED");
  if (row.gate?.unregistrable === true) codes.push("GATE_UNREGISTRABLE");
  // The row itself says the harness, not the agent or the oracle, failed to deliver (D1).
  if (row.cause?.kind === "harness") codes.push("ROW_HARNESS_CAUSE");
  const raw = readRegular(join(trialDir, GATE_CHECK_FILE));
  if (raw === null) return [...codes, "GATE_CHECK_MISSING"];
  if (raw === undefined) return [...codes, "GATE_CHECK_UNREADABLE"];
  let g: Record<string, unknown>;
  try {
    g = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  } catch {
    return [...codes, "GATE_CHECK_MALFORMED"];
  }
  if (g === null || typeof g !== "object" || Array.isArray(g) || g.schema !== GATE_CHECK_SCHEMA)
    return [...codes, "GATE_CHECK_MALFORMED"];
  if (g.apiVersion !== GATE_API_VERSION) codes.push("GATE_CHECK_NOT_V1");
  if (g.taskId !== rec.start.taskId || g.runId !== rec.start.runId)
    codes.push("GATE_CHECK_UNBOUND");
  const reasonCodes = g.reasonCodes;
  if (!Array.isArray(reasonCodes) || reasonCodes.length === 0) codes.push("GATE_CHECK_NO_CODES");
  else if (reasonCodes.some((c) => !(REASON_CODES as readonly unknown[]).includes(c)))
    codes.push("GATE_CHECK_UNKNOWN_CODE");
  else codes.push(...decisionCodes(g.verdict, reasonCodes as ReasonCode[]));
  if (
    !["verified", "refuted", "uncertain"].includes(g.verdict as string) ||
    g.accepted !== (g.verdict === "verified")
  )
    codes.push("GATE_CHECK_MALFORMED");
  else {
    // `uncertain` is the gate saying it could not decide: the gate did not fire (D1).
    if (g.verdict === "uncertain") codes.push("GATE_UNDECIDED");
    if (row.gate === null || g.verdict !== row.gate.verdict) codes.push("GATE_VERDICT_MISMATCH");
  }
  return codes;
}

function evaluatorScored(dir: string, trialDir: string, row: BenchmarkArmRow): readonly string[] {
  const codes: string[] = [];
  if (row.persistedSha256 === null) codes.push("NO_DOCUMENT_CAPTURED");
  else {
    const doc = readRegular(join(trialDir, DOC_FILE));
    if (doc === null || doc === undefined) codes.push("DOCUMENT_MISSING");
    else if (sha256Hex(doc) !== row.persistedSha256) codes.push("DOCUMENT_MISMATCH");
  }
  const raw = readRegular(join(dir, PLUMBING_GRADES_FILE));
  if (raw === null) return [...codes, "GRADE_MISSING"];
  if (raw === undefined) return [...codes, "GRADE_UNREADABLE"];
  const mine: unknown[] = [];
  for (const line of raw.toString("utf8").split("\n")) {
    if (line.trim() === "") continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      return [...codes, "GRADE_INVALID"];
    }
    if ((v as { trialKey?: unknown } | null)?.trialKey === row.trialKey) mine.push(v);
  }
  if (mine.length === 0) return [...codes, "GRADE_MISSING"];
  if (mine.length > 1) return [...codes, "GRADE_DUPLICATE"];
  const g = mine[0];
  if (validateSchema(g, benchmarkGradeRowSchema).length > 0) return [...codes, "GRADE_INVALID"];
  const grade = g as {
    taskId: string;
    status: string;
    fixtureSha256: string;
    persistedSha256: string | null;
  };
  if (grade.taskId !== row.taskId) codes.push("GRADE_UNBOUND");
  if (grade.fixtureSha256 !== row.fixtureSha256) codes.push("GRADE_FIXTURE_MISMATCH");
  if (grade.persistedSha256 === null || grade.persistedSha256 !== row.persistedSha256)
    codes.push("GRADE_DOCUMENT_MISMATCH");
  if (grade.status !== "pass" && grade.status !== "fail") codes.push("GRADE_UNSCORED");
  return codes;
}

/** The codes-only record of the harness's post-stop `myco.gate/v1` check (plumbing mode). */
export function gateCheckRecord(result: {
  readonly apiVersion: string;
  readonly verdict: "verified" | "refuted" | "uncertain";
  readonly accepted: boolean;
  readonly reasonCodes: readonly string[];
  readonly request: { readonly taskId?: string; readonly runId?: string };
}): GateCheckRecord {
  return {
    schema: GATE_CHECK_SCHEMA,
    apiVersion: result.apiVersion,
    taskId: result.request.taskId ?? "",
    runId: result.request.runId ?? "",
    verdict: result.verdict,
    accepted: result.accepted,
    reasonCodes: [...result.reasonCodes],
  };
}

function failedAll(code: string): PlumbingProperty[] {
  return PLUMBING_PROPERTIES.map((id) => ({ id, pass: false, codes: [code] }));
}

/**
 * Evaluate one plumbing run directory from its recorded files: the progress ledger, the trial
 * directory's action log, gate check and document, and the grader's rows. Never throws for a
 * bad directory: every problem is a code.
 */
export function evaluatePlumbingRun(dir: string): PlumbingResult {
  const root = resolve(dir);
  const errors: string[] = [];
  let state: LedgerState | null = null;
  try {
    state = existsSync(join(root, PROGRESS_FILE)) ? loadLedger(join(root, PROGRESS_FILE)) : null;
    if (state === null) errors.push("LEDGER_MISSING");
  } catch {
    errors.push("LEDGER_UNREADABLE");
  }
  const header = state?.header ?? null;
  if (state !== null && header === null) errors.push("LEDGER_NO_HEADER");
  const plumbing = (header as { plumbing?: unknown } | null)?.plumbing;
  const ident = isPlumbingHeader(plumbing) ? plumbing : null;
  if (header !== null && ident === null) errors.push("NOT_PLUMBING_RUN");
  // N2: the plan the run was configured with must be the plan the plumbing identity names.
  if (header !== null && ident !== null && header.configSha256 !== ident.planSha256)
    errors.push("PLAN_SHA_MISMATCH");
  if (header !== null && header.simulated !== false) errors.push("SIMULATED_RUN");
  if (existsSync(join(root, SIMULATED_MARKER)) && !errors.includes("SIMULATED_RUN"))
    errors.push("SIMULATED_RUN");

  let rec: AttemptRecord | null = null;
  if (state !== null && header !== null) {
    const all = [...state.byTask.values()];
    if (all.length !== 1) errors.push("NOT_ONE_TRIAL");
    else if ((all[0] as readonly AttemptRecord[]).length !== 1) errors.push("NOT_ONE_ATTEMPT");
    else rec = (all[0] as readonly AttemptRecord[])[0] as AttemptRecord;
  }
  let row: BenchmarkArmRow | null = null;
  if (rec !== null) {
    if (rec.end === null) errors.push("TRIAL_OPEN");
    else if (rec.end.outcome !== "decided") errors.push("HARNESS_FAULT");
    else {
      const r = rec.end.armRow;
      if (r === null || validateSchema(r, benchmarkArmRowSchema).length > 0)
        errors.push("ARM_ROW_INVALID");
      else {
        if (r.plumbing !== true) errors.push("ROW_NOT_PLUMBING");
        if (r.trialKey !== rec.start.trialKey || r.taskId !== rec.start.taskId)
          errors.push("ROW_UNBOUND");
        // #770: the row records the snapshot the trial reset onto; it must be the base the
        // plumbing identity names (or the check would vouch for another base than it ran on).
        if (ident !== null && r.trialSnapshot !== ident.trialBase)
          errors.push("TRIAL_BASE_MISMATCH");
        if (r.plannerModelId.startsWith(SIMULATED_PREFIX) && !errors.includes("SIMULATED_RUN"))
          errors.push("SIMULATED_RUN");
        row = r;
      }
    }
  }

  let properties: PlumbingProperty[];
  if (rec === null || row === null) properties = failedAll("RUN_INVALID");
  else {
    const trialDir = join(root, "trials", rec.start.trialKey);
    const found: Record<PlumbingPropertyId, readonly string[]> = {
      "agent-acted": agentActed(trialDir, rec, row),
      "gate-fired": gateFired(trialDir, rec, row),
      "evaluator-scored": evaluatorScored(root, trialDir, row),
    };
    properties = PLUMBING_PROPERTIES.map((id) => ({
      id,
      pass: found[id].length === 0,
      codes: found[id],
    }));
  }
  return {
    schema: PLUMBING_CHECK_SCHEMA,
    plumbing: true,
    pass: errors.length === 0 && properties.every((p) => p.pass),
    planSha256: ident?.planSha256 ?? null,
    trialBase: ident?.trialBase ?? null,
    trialKey: rec?.start.trialKey ?? null,
    errors,
    properties,
  };
}

/** The operator's report: one PASS/FAIL line per property, codes only. */
export function formatPlumbingReport(r: PlumbingResult): string {
  const lines = [
    `PLUMBING CHECK (never evidence): ${r.pass ? "PASS" : "FAIL"}`,
    `  plan ${r.planSha256 ?? "unknown"}, trial base ${r.trialBase ?? "unknown"}, trial ${r.trialKey ?? "none"}`,
  ];
  if (r.errors.length > 0) lines.push(`  run: FAIL ${r.errors.join(", ")}`);
  for (const p of r.properties)
    lines.push(`  ${p.id}: ${p.pass ? "PASS" : `FAIL ${p.codes.join(", ")}`}`);
  if (!r.pass)
    lines.push(
      "  A failure is a harness or plumbing problem: it blocks the measured run and is never counted.",
    );
  return `${lines.join("\n")}\n`;
}

/**
 * The trial base the per-trial reset restores: the plan's `trialSnapshot` (#770), which every
 * reset is given as an explicit argument and which the plan hash binds. (A plan built from this
 * checkout takes it from `scripts/reset-trial-vm.sh`'s default, `resolveTrialSnapshot`.)
 * `envNames` are environment variable NAMES only (never a value): when `MYCO_TRIAL_SNAPSHOT`
 * is set, a launch is still refused (fail closed: a snapshot override in the operator's
 * environment is never part of a plumbing-checked or measured run).
 */
export function resolveTrialBase(
  trialSnapshot: string,
  envNames: readonly string[],
): { readonly trialBase: string } | { readonly refusal: string } {
  if (envNames.includes("MYCO_TRIAL_SNAPSHOT"))
    return {
      refusal:
        "MYCO_TRIAL_SNAPSHOT is set: a snapshot override in the environment is never part of a plumbing-checked or measured run; unset it",
    };
  if (!TRIAL_BASE.test(trialSnapshot))
    return { refusal: "the plan names no valid trial snapshot: the trial base is unknown" };
  return { trialBase: trialSnapshot };
}

/**
 * Why a measured-run launch must not start (#756): [] only when `plumbingDir` holds a passing
 * plumbing check for the same plan hash and trial base. The directory is re-evaluated from its
 * recorded files; it must not be the measured run's own directory.
 */
export function plumbingLaunchRefusals(
  plumbingDir: string | undefined,
  want: { readonly planSha256: string; readonly trialBase: string; readonly outDir: string },
): string[] {
  if (plumbingDir === undefined || plumbingDir === "")
    return [
      "no plumbing check: run one Windows trial in plumbing mode for this plan and trial base, grade it, pass plumbing-check, then give its directory with --plumbing-dir DIR (#756)",
    ];
  if (resolve(plumbingDir) === resolve(want.outDir))
    return [
      "the plumbing directory is the measured run's own directory: a plumbing check is never part of a measured run",
    ];
  const r = evaluatePlumbingRun(plumbingDir);
  const out: string[] = [];
  if (!r.pass) {
    const failed = [
      ...r.errors,
      ...r.properties.filter((p) => !p.pass).map((p) => `${p.id}: ${p.codes.join("+")}`),
    ];
    out.push(`the plumbing check does not pass (${failed.join("; ")})`);
  }
  if (r.planSha256 !== want.planSha256)
    out.push(
      `the plumbing check is for plan ${r.planSha256 ?? "unknown"}, not this launch's plan ${want.planSha256}`,
    );
  if (r.trialBase !== want.trialBase)
    out.push(
      `the plumbing check ran on trial base ${r.trialBase ?? "unknown"}, not this launch's ${want.trialBase}`,
    );
  return out;
}
