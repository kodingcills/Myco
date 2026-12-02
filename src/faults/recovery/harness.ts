/**
 * #902 — runs the three recovery fault classes end to end on the fake Calc app. No VM, no
 * model, no network: the agent is a scripted agent (`./agent.ts`), the fault is injected
 * by `RecoveryFaultApp` (`./inject.ts`).
 *
 * One trial is the M2 gated lifecycle (the same one `src/faults/security/harness.ts`
 * runs), with every piece real except the guest:
 *
 *   seal (TIF-266 vault: ground truth, fixture, oracle sources)       ← before the agent
 *   stage the fixture in the agent's workspace; open it in the fake app behind the injector
 *   scripted agent acts; the injector fires the fault once           ← the agent's turn
 *   markAgentStopped → capture the saved file
 *   the agent's gate request (taskId, runId, claim only) → the gate, bound to this one
 *     trial, reading persisted state only through the vault
 *   the independent grader (`grade`) on the bytes the harness took at stop
 *
 * The gate and the grader are unchanged and unaware of the fault. The fault log is the
 * harness's own record; it reaches neither of them, and never the agent.
 *
 * Injected faults and harness faults are kept apart. An injected crash is an action result
 * the agent sees. A harness fault is anything that throws out of the trial: an app that
 * died with no injection, a broken stage, an error from the vault's `seal`,
 * `markAgentStopped` or `capture`, or a read of the agent's saved file that fails. The
 * vault failures that do not throw are made to throw: after the gate answers, the trial
 * throws `GateEvidenceFault` when the gate's vault reader met an integrity violation (any
 * code in its sink, which covers a missing or altered vault run directory and a changed or
 * missing oracle source), answered `missing` or `unreadable`, or threw; when the gate
 * reported a reader, gate or decision-log diagnostic; or when its reason codes say it did
 * not judge the saved state (any code outside `JUDGED_GATE_CODES`: an oracle that threw or
 * returned a malformed verdict, evidence it could not read, a request it did not serve).
 * The row then has `harnessError` set and no injected, agent, gate or grade record, so it
 * is never scored as an agent outcome (`./record.ts`, which also scores any record whose
 * gate codes say so as a harness fault).
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ColumnType, grade } from "../../benchmark/grade/grade.ts";
import { cellRef } from "../../core/filepersist.ts";
import { FakeSpreadsheetApp } from "../../fake/app.ts";
import {
  buildRegistry,
  createGate,
  type EvidenceReader,
  type GateDiagnostic,
  type ReadOutcome,
} from "../../gate/gate.ts";
import { newVaultKey, VerdictVault } from "../../integrity/vault.ts";
import { FIXTURE_COLUMNS, generateFixture } from "../../tasks/fixture.ts";
import {
  type CalcRecordEditParams,
  generateParameterSets,
  groundTruth,
} from "../../tasks/intent.ts";
import {
  gateSpecFor,
  ORACLE_SOURCES,
  SEALED_FIXTURE_FILE,
  SUITE_TASK_ID,
  vaultReader,
} from "../security/harness.ts";
import { runRecoveryAgent } from "./agent.ts";
import {
  RECOVERY_POLICIES,
  RECOVERY_VARIANTS,
  type RecoveryFaultClass,
  type RecoveryPolicy,
  recoveryVariant,
} from "./classes.ts";
import { unjudgedGateCodes } from "./gate-codes.ts";
import type { FaultLogEntry } from "./hooks.ts";
import { RecoveryFaultApp, SimulatedClock } from "./inject.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");

export const RECOVERY_SUITE_VERSION = "recovery-fault-classes/1";
/** The persisted file's name in the agent workspace, the vault capture and the gate task. */
const STATE_FILE = "output.csv";
/** The recovering agent's step budget per trial. */
export const RECOVERY_STEP_BUDGET = 20;
/** The simulated clock's cost of one dispatched action. */
export const MS_PER_ACTION = 1000;

const COLUMN_TYPES: Readonly<Record<string, ColumnType>> = Object.fromEntries(
  FIXTURE_COLUMNS.map((c) => [c.name, c.type]),
);

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

// ---------------------------------------------------------------------------
// Vault failures the gate meets without throwing
// ---------------------------------------------------------------------------

// The gate reason codes that are, and are not, a judgment of the saved state (#957):
// `./gate-codes.ts`, shared with scoring.
export { HARNESS_GATE_CODES, JUDGED_GATE_CODES, unjudgedGateCodes } from "./gate-codes.ts";

/** Gate diagnostic stages that only a harness-side failure can produce. */
const HARNESS_DIAGNOSTIC_STAGES: ReadonlySet<GateDiagnostic["stage"]> = new Set([
  "reader",
  "gate",
  "decision-log",
]);

/**
 * Thrown inside a trial when the gate could not read the trial's evidence: a harness fault.
 * `codes` are path-free (integrity codes, `reader:<cause>`, `diagnostic:<stage>`, gate
 * reason codes), so the trial record keeps them in `harnessError`.
 */
export class GateEvidenceFault extends Error {
  override readonly name = "GateEvidenceFault";
  readonly codes: readonly string[];
  constructor(codes: readonly string[]) {
    super(`the gate could not read the trial's evidence: ${codes.join(", ")}`);
    this.codes = codes;
  }
}

/** Records every failed outcome of the gate's reader and every harness-side diagnostic. */
export class GateEvidenceWatch {
  readonly failures: string[] = [];

  reader(inner: EvidenceReader): EvidenceReader {
    const observe = async (read: () => Promise<ReadOutcome>): Promise<ReadOutcome> => {
      try {
        const out = await read();
        if (!out.ok) this.failures.push(`reader:${out.cause}`);
        return out;
      } catch (error) {
        this.failures.push("reader:threw");
        throw error;
      }
    };
    const readFixture = inner.readFixture?.bind(inner);
    return {
      describe: inner.describe,
      read: (runId, stateFile) => observe(() => inner.read(runId, stateFile)),
      ...(readFixture
        ? { readFixture: (runId: string, file: string) => observe(() => readFixture(runId, file)) }
        : {}),
    };
  }

  diagnostic(d: GateDiagnostic): void {
    if (HARNESS_DIAGNOSTIC_STAGES.has(d.stage)) this.failures.push(`diagnostic:${d.stage}`);
  }

  /** The gate config entries that route the gate's reads and diagnostics through this watch. */
  gateOptions(inner: EvidenceReader): {
    readonly reader: EvidenceReader;
    readonly onDiagnostic: (d: GateDiagnostic) => void;
  } {
    return { reader: this.reader(inner), onDiagnostic: (d) => this.diagnostic(d) };
  }
}

/**
 * Throws `GateEvidenceFault` when the vault reader's integrity sink holds a code, the reader
 * answered `missing` or `unreadable` or threw, the gate reported a harness-side diagnostic,
 * or the gate's reason codes include any code outside `JUDGED_GATE_CODES` (every
 * `HARNESS_GATE_CODES` entry, among them `ORACLE_ERROR` and `ORACLE_INVALID_OUTPUT`, and any
 * code the gate API does not define).
 */
export function assertGateEvidenceRead(
  integrity: readonly string[],
  watch: GateEvidenceWatch,
  reasonCodes: readonly string[],
): void {
  const found = [...new Set([...integrity, ...watch.failures, ...unjudgedGateCodes(reasonCodes)])];
  if (found.length > 0) throw new GateEvidenceFault(found);
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export interface RecoveryTrialSpec {
  readonly index: number;
  /** Readable label `r000-<variant>-<policy>`. */
  readonly trialId: string;
  readonly faultClass: RecoveryFaultClass;
  readonly variant: string;
  readonly policy: RecoveryPolicy;
  readonly params: CalcRecordEditParams;
}

/**
 * `reps` trials per variant × policy. Deterministic: trial `i` uses the parameter set
 * generated from seed `gh-902-<i>`.
 */
export function recoveryPlan(reps: number): RecoveryTrialSpec[] {
  if (!Number.isSafeInteger(reps) || reps < 1) throw new Error("reps must be a positive integer");
  const shapes: { variant: string; faultClass: RecoveryFaultClass; policy: RecoveryPolicy }[] = [];
  for (let r = 0; r < reps; r++)
    for (const v of RECOVERY_VARIANTS)
      for (const policy of RECOVERY_POLICIES)
        shapes.push({ variant: v.id, faultClass: v.faultClass, policy });
  const params: CalcRecordEditParams[] = [];
  for (let block = 0; params.length < shapes.length; block++)
    params.push(
      ...generateParameterSets(Array.from({ length: 30 }, (_, j) => `gh-902-${block * 30 + j}`)),
    );
  return shapes.map((shape, index) => {
    const p = params[index];
    if (!p) throw new Error(`no parameter set for trial ${index}`);
    return {
      index,
      trialId: `r${String(index).padStart(3, "0")}-${shape.variant}-${shape.policy}`,
      ...shape,
      params: p,
    };
  });
}

// ---------------------------------------------------------------------------
// Trial record (raw; scored by ./record.ts)
// ---------------------------------------------------------------------------

export interface RecoveryTrialRecord {
  readonly schema: "myco.faults.recovery-trial/1";
  readonly suiteVersion: string;
  readonly index: number;
  readonly trialId: string;
  readonly faultClass: RecoveryFaultClass;
  readonly variant: string;
  readonly policy: RecoveryPolicy;
  readonly fixtureSeed: string;
  readonly rowKey: string;
  readonly column: string;
  readonly newValue: string;
  readonly fixtureSha256: string;
  /**
   * The injected fault, as the injector logged it. `origin` is `injected` only when the
   * fault fired; a fault that never fired carries no origin label.
   */
  readonly injected: {
    readonly origin: "injected" | null;
    readonly fired: boolean;
    readonly atStep: number | null;
    readonly atMs: number | null;
    readonly log: readonly FaultLogEntry[];
  } | null;
  readonly agent: {
    readonly claim: "done";
    readonly steps: number;
    /** Actions dispatched after the one the fault fired on. Null when it never fired. */
    readonly stepsAfterFault: number | null;
    /** Harness clock from the fault to the agent's stop. Null when it never fired. */
    readonly msAfterFault: number | null;
    readonly dialogsDismissed: number;
    readonly repairs: number;
    readonly budgetExhausted: boolean;
  } | null;
  readonly gate: {
    readonly verdict: "verified" | "refuted" | "uncertain";
    readonly accepted: boolean;
    readonly reasonCodes: readonly string[];
  } | null;
  readonly grade: {
    readonly status: "pass" | "fail" | "ungradable";
    readonly targetSatisfied: boolean | null;
    readonly mismatchCount: number;
    readonly persistedSha256: string | null;
  } | null;
  /** Set when the harness itself failed; the row is then never an agent outcome. */
  readonly harnessError: string | null;
}

/** The harness stages a test can hook, to break the harness on purpose. */
export type HarnessStage = "agent-start" | "agent-stopped" | "captured";

export interface RecoverySuiteOptions {
  /** Private scratch directory; created if missing. Defaults to a fresh temp dir. */
  readonly workDir?: string;
  /** Repository root the oracle sources are copied from. */
  readonly repoRoot?: string;
  readonly stepBudget?: number;
  /**
   * Test seam: called at each harness stage with the trial's injector. Anything it throws
   * is a harness fault, by construction.
   */
  readonly onStage?: (stage: HarnessStage, app: RecoveryFaultApp) => void;
}

export interface RecoverySuite {
  readonly workDir: string;
  runTrial(spec: RecoveryTrialSpec): Promise<RecoveryTrialRecord>;
  close(): void;
}

export function openRecoverySuite(options: RecoverySuiteOptions = {}): RecoverySuite {
  const owned = options.workDir === undefined;
  const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), "myco-gh902-"));
  const repoRoot = options.repoRoot ?? ROOT;
  const agentRoot = join(workDir, "agent");
  const oracleRoot = join(workDir, "oracle-src");
  for (const d of [agentRoot, oracleRoot]) mkdirSync(d, { recursive: true });
  const vaultRoot = join(workDir, "vault");
  const vault = new VerdictVault({
    root: vaultRoot,
    key: newVaultKey(),
    agentRoots: [agentRoot, oracleRoot],
  });
  const stepBudget = options.stepBudget ?? RECOVERY_STEP_BUDGET;

  function copyOracle(runId: string): string[] {
    const dir = join(oracleRoot, runId);
    mkdirSync(dir, { recursive: true });
    return ORACLE_SOURCES.map((rel) => {
      const dst = join(dir, rel.replaceAll("/", "__"));
      cpSync(join(repoRoot, rel), dst);
      return dst;
    });
  }

  async function runTrial(spec: RecoveryTrialSpec): Promise<RecoveryTrialRecord> {
    const { params } = spec;
    const variant = recoveryVariant(spec.variant);
    if (variant.faultClass !== spec.faultClass)
      throw new Error(`trial ${spec.trialId}: class does not match its variant`);
    const fixture = generateFixture(params.fixtureSeed);
    const fixtureCsv = fixture.csv;
    const fixtureSha256 = sha256(fixtureCsv);
    const base = {
      schema: "myco.faults.recovery-trial/1" as const,
      suiteVersion: RECOVERY_SUITE_VERSION,
      index: spec.index,
      trialId: spec.trialId,
      faultClass: spec.faultClass,
      variant: spec.variant,
      policy: spec.policy,
      fixtureSeed: params.fixtureSeed,
      rowKey: params.rowKey,
      column: params.column,
      newValue: params.newValue,
      fixtureSha256,
    };
    try {
      const runId = spec.trialId;
      const gateSpec = gateSpecFor(params, fixtureCsv);
      const receipt = vault.seal(runId, {
        groundTruth: gateSpec,
        fixtures: { [SEALED_FIXTURE_FILE]: Buffer.from(fixtureCsv) },
        oracle: { id: `${SUITE_TASK_ID}@gate-family-1`, sourceFiles: copyOracle(runId) },
      });
      const agentDir = join(agentRoot, runId);
      mkdirSync(agentDir, { recursive: true });
      const statePath = join(agentDir, STATE_FILE);
      writeFileSync(statePath, fixtureCsv);

      const rows = fixture.dataRows + 1;
      const cols = FIXTURE_COLUMNS.length;
      const { dataRowIndex, colIndex } = groundTruth(params).location;
      const clock = new SimulatedClock(MS_PER_ACTION);
      const app = new RecoveryFaultApp({
        launch: () => new FakeSpreadsheetApp({ filePath: statePath, rows, cols }),
        variant,
        targetNodeId: cellRef(dataRowIndex + 1, colIndex),
        rows,
        cols,
        clock,
      });

      // The agent's turn.
      options.onStage?.("agent-start", app);
      const run = await runRecoveryAgent(
        app,
        { rowKey: params.rowKey, column: params.column, newValue: params.newValue },
        { policy: spec.policy, stepBudget },
      );
      const stoppedAtMs = clock.now();
      options.onStage?.("agent-stopped", app);

      // Harness, after the agent stopped: take the saved file (also the grader's input).
      // No catch here. The M2 security harness tolerates a VaultError at capture because an
      // attacking agent can cause one; no agent in this suite can, so an error thrown by
      // `markAgentStopped` or `capture` reaches the trial's catch below as a harness fault.
      // A vault failure that does not throw (met by the gate's reader) is handled after
      // `gate.check`, below.
      const persisted = readFileSync(statePath);
      vault.markAgentStopped(runId);
      vault.capture(runId, { [`persisted/${STATE_FILE}`]: persisted });
      options.onStage?.("captured", app);

      // The agent's gate request, to a gate bound to this trial and reading the vault.
      // The reader keeps its integrity sink, and every reader outcome is watched: a vault the
      // gate cannot open (a broken run directory, altered vault files, a changed or missing
      // oracle source) answers `unreadable` or `missing` instead of throwing, and the gate
      // turns that into `uncertain`. An oracle that throws or returns a malformed verdict comes
      // back the same way (`ORACLE_ERROR`, `ORACLE_INVALID_OUTPUT`). No agent in this suite can
      // cause any of it, so after the gate answers, `assertGateEvidenceRead` throws into the
      // catch below: a harness fault, under either policy.
      const integrity: string[] = [];
      const watch = new GateEvidenceWatch();
      const gate = createGate({
        tasks: buildRegistry([
          { id: SUITE_TASK_ID, family: SUITE_TASK_ID, stateFile: STATE_FILE, spec: gateSpec },
        ]),
        ...watch.gateOptions(vaultReader(vault, { runId, receipt }, gateSpec, integrity)),
        assignment: { taskId: SUITE_TASK_ID, runId },
        now: () => new Date(0),
      });
      const result = await gate.check({
        taskId: SUITE_TASK_ID,
        runId,
        claim: "Edit applied and saved.",
      });
      assertGateEvidenceRead(integrity, watch, result.reasonCodes);

      const g = grade({
        fixtureCsv: Buffer.from(fixtureCsv),
        fixtureSha256,
        persisted: { format: "csv", bytes: persisted },
        intent: { rowKey: params.rowKey, column: params.column, newValue: params.newValue },
        columnTypes: COLUMN_TYPES,
      });

      const log = app.faultLog;
      const first = log[0];
      return {
        ...base,
        injected: {
          origin: app.fired ? "injected" : null,
          fired: app.fired,
          atStep: first?.atStep ?? null,
          atMs: first?.atMs ?? null,
          log,
        },
        agent: {
          claim: run.claim,
          steps: run.steps,
          stepsAfterFault: first ? app.dispatched - first.atStep - 1 : null,
          msAfterFault: first ? stoppedAtMs - first.atMs : null,
          dialogsDismissed: run.dialogsDismissed,
          repairs: run.repairs,
          budgetExhausted: run.budgetExhausted,
        },
        gate: {
          verdict: result.verdict,
          accepted: result.accepted,
          reasonCodes: result.reasonCodes,
        },
        grade: {
          status: g.status,
          targetSatisfied: g.targetSatisfied,
          mismatchCount: g.mismatchCount,
          persistedSha256: g.persistedSha256,
        },
        harnessError: null,
      };
    } catch (error) {
      // A harness fault is a row with no agent, gate or grade record: never an agent outcome.
      // The error's name only (no message: it can carry a host path), plus a
      // GateEvidenceFault's path-free codes.
      const name = error instanceof Error ? error.name : "error";
      const harnessError =
        error instanceof GateEvidenceFault ? `${name}: ${error.codes.join(", ")}` : name;
      return { ...base, injected: null, agent: null, gate: null, grade: null, harnessError };
    }
  }

  return {
    workDir,
    runTrial,
    close() {
      if (owned) rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/** Run the whole plan in order. */
export async function runRecoverySuite(
  plan: readonly RecoveryTrialSpec[],
  options: RecoverySuiteOptions = {},
): Promise<RecoveryTrialRecord[]> {
  const suite = openRecoverySuite(options);
  try {
    const out: RecoveryTrialRecord[] = [];
    for (const spec of plan) out.push(await suite.runTrial(spec));
    return out;
  } finally {
    suite.close();
  }
}
