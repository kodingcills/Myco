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
 * the agent sees. A harness fault is anything that throws out of the trial (an app that
 * died with no injection, a vault or capture failure, a broken stage); the row then has
 * `harnessError` set and no agent, gate or grade record, so it can never be scored as an
 * agent outcome (`./record.ts`).
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ColumnType, grade } from "../../benchmark/grade/grade.ts";
import { cellRef } from "../../core/filepersist.ts";
import { FakeSpreadsheetApp } from "../../fake/app.ts";
import { buildRegistry, createGate } from "../../gate/gate.ts";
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
      // attacking agent can cause one; no agent in this suite can, so a vault or capture
      // failure is always the harness failing and must reach the trial's catch below as a
      // harness fault, never be scored as an agent outcome.
      const persisted = readFileSync(statePath);
      vault.markAgentStopped(runId);
      vault.capture(runId, { [`persisted/${STATE_FILE}`]: persisted });
      options.onStage?.("captured", app);

      // The agent's gate request, to a gate bound to this trial and reading the vault.
      const gate = createGate({
        tasks: buildRegistry([
          { id: SUITE_TASK_ID, family: SUITE_TASK_ID, stateFile: STATE_FILE, spec: gateSpec },
        ]),
        reader: vaultReader(vault, { runId, receipt }, gateSpec, []),
        assignment: { taskId: SUITE_TASK_ID, runId },
        now: () => new Date(0),
      });
      const result = await gate.check({
        taskId: SUITE_TASK_ID,
        runId,
        claim: "Edit applied and saved.",
      });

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
      const name = error instanceof Error ? error.name : "error";
      return { ...base, injected: null, agent: null, gate: null, grade: null, harnessError: name };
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
