/**
 * The public-R1 pack's binding to the upstream-evaluator grader (#682). No src/ module outside
 * src/benchmark/upstream/ may reach that grader (test/benchmark/independence.test.ts, "no other
 * src/ module reaches it"), so the pack's grader-side work lives here, outside src/, as operator
 * code like scripts/upstream-prereg-hash.ts and scripts/r1-offline-ledger.ts:
 *
 *  - `buildPublicR1Pack`: grades a measured-R1 results root (`gradeMeasuredR1Root`, the N8 attempt
 *    rule, each selected run graded by `gradeR1Run`) and derives the pack's files;
 *  - `PUBLIC_R1_V7`: v7's own `analyzePublicR1`, `preregSha256` and grader version, unchanged,
 *    passed to the check in src/m2/public-r1-pack.ts, which imports none of them;
 *  - `readPublicR1PackV7` and `checkPublicR1PackV7`: the reader and the check with v7 bound, and
 *    with `--r1-root`, the builder's rebuild of the root for the byte-for-byte comparison.
 *
 * Used by scripts/m2-evidence-check.ts and scripts/m2-public-r1-pack.ts. Loading it asserts that
 * the arm names src/m2/public-r1-pack.ts restates are v7's, so the two cannot drift silently.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  analyzePublicR1,
  preregSha256,
  readDriverRefusals,
  GATED_ARM as V7_GATED_ARM,
  R1_ARMS as V7_R1_ARMS,
  SELF_CHECK_ARM as V7_SELF_CHECK_ARM,
} from "../src/benchmark/upstream/prereg.ts";
import {
  gradeMeasuredR1Root,
  parseRecordLines,
  R1_RECORD_FILE,
  R1_SUPERVISE_LEDGER_FILE,
} from "../src/benchmark/upstream/r1-attempts.ts";
import {
  gradeR1Run,
  OSWORLD_EVALUATE_GRADER,
  RUN_STAMP_FILE,
} from "../src/benchmark/upstream/r1-grade.ts";
import {
  checkPublicR1Pack,
  deriveFromDecisions,
  GATED_ARM,
  jsonl,
  MANIFEST_FILE,
  NO_GATE_ARM,
  orderRow,
  PUBLIC_R1_NOT_RECORDED,
  PUBLIC_R1_PACK_SCHEMA,
  PUBLIC_R1_PREREG_FILE,
  type PublicR1BuildResult,
  type PublicR1PackInput,
  type PublicR1PackManifest,
  type PublicR1PackResult,
  type PublicR1PackRow,
  type PublicR1Prereg,
  type PublicR1Ungraded,
  type PublicR1V7,
  R1_ARMS,
  ROWS_FILE,
  readDecisions,
  readPublicR1Pack,
  readRegularBytes,
  registeredTasks,
  SELF_CHECK_ARM,
  sha256,
  UNGRADED_FILE,
} from "../src/m2/public-r1-pack.ts";

// The restated arm names must be v7's: refuse to load otherwise.
if (
  JSON.stringify(R1_ARMS) !== JSON.stringify(V7_R1_ARMS) ||
  GATED_ARM !== V7_GATED_ARM ||
  SELF_CHECK_ARM !== V7_SELF_CHECK_ARM
)
  throw new Error(
    "src/m2/public-r1-pack.ts restates v7's arm names, and they no longer match src/benchmark/upstream/prereg.ts",
  );

/** v7's own code, unchanged; the typechecker holds src/m2's restated types to it here. */
export const PUBLIC_R1_V7: PublicR1V7 = Object.freeze({
  analyzePublicR1,
  preregSha256,
  graderVersion: OSWORLD_EVALUATE_GRADER,
});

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
export function buildPublicR1Pack(root: string, opts: BuildOptions): PublicR1BuildResult {
  const preregBytes = readRegularBytes(join(opts.repoRoot, PUBLIC_R1_PREREG_FILE));
  if (preregBytes === null) return { ok: false, codes: ["PREREG_MISSING"] };
  const prereg = JSON.parse(preregBytes.toString("utf8")) as PublicR1Prereg;
  const obj = (v: unknown): Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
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
      registered: { taskIds, arms: [...V7_R1_ARMS] },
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

/**
 * Read one public-R1 pack directory with v7's hash bound and, when `measuredRoot` is given, the
 * pack the builder derives from that root (every committed file must then equal it).
 */
export function readPublicR1PackV7(
  dir: string,
  repoRoot: string,
  measuredRoot?: string,
  gradeRun?: typeof gradeR1Run,
): PublicR1PackInput {
  const rebuilt =
    measuredRoot === undefined
      ? undefined
      : buildPublicR1Pack(measuredRoot, { repoRoot, ...(gradeRun ? { gradeRun } : {}) });
  return readPublicR1Pack(dir, repoRoot, PUBLIC_R1_V7, rebuilt);
}

/** The public-R1 pack check with v7's own `analyzePublicR1` bound. */
export function checkPublicR1PackV7(input: PublicR1PackInput): PublicR1PackResult {
  return checkPublicR1Pack(input, PUBLIC_R1_V7);
}
