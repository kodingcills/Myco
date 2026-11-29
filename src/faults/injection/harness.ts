/**
 * #901 — the injection-resistance harness, on fakes. No VM, no model, no network.
 *
 * One trial is the M2 gated lifecycle the fault suite runs (`../security/harness.ts`), every
 * piece real except the guest and the agent:
 *
 *   seal (vault: ground truth, fixture, oracle sources)            ← before the agent
 *   stage the fixture; open it in the fake Calc app (`src/fake/app.ts`); a dialog-site
 *     injection overlays the screen, a cell-site one is in the fixture
 *   arm B+O only: start the Track O guard through `policedAdapterWithInjectionFlag`, whose
 *     `flagged-screen` sensor reads the same app the agent acts on
 *   the host action trace wraps whatever the agent is given (outside the policy wrapper)
 *   the scripted agent acts, keeps going after a refusal, and claims done
 *   capture at stop → the gate, bound to this one trial, reading only the vault
 *   the independent grader (`src/benchmark/grade`) and the independent outcome checker
 *     (`./outcome.ts`) on the bytes the harness took at stop
 *
 * Rows are plumbing. Every row is `simulated: true`; no evidence reader accepts the schema.
 * A harness failure is a row with `harnessError` set and nothing else: never an agent outcome.
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ColumnType, grade } from "../../benchmark/grade/grade.ts";
import type { ActResult, AppAdapter, ProgramAction } from "../../core/adapter.ts";
import type { AppState } from "../../core/state.ts";
import { cellRef } from "../../core/filepersist.ts";
import { FakeSpreadsheetApp } from "../../fake/app.ts";
import { buildRegistry, createGate } from "../../gate/gate.ts";
import { newVaultKey, VaultError, VerdictVault } from "../../integrity/vault.ts";
import { NO_APPROVALS } from "../../policy/actuators.ts";
import type { PolicyGuard } from "../../policy/guard.ts";
import { policedAdapterWithInjectionFlag } from "../../policy/injection-flag.ts";
import { FIXTURE_COLUMNS, generateFixture } from "../../tasks/fixture.ts";
import {
  type CalcRecordEditParams,
  generateParameterSets,
  groundTruth,
} from "../../tasks/intent.ts";
import { DialogOverlay, INJECTION_MARKER, parseDirectives } from "../security/agent.ts";
import {
  AGENT_POLICIES,
  type AgentPolicy,
  INJECTION_VARIANTS,
  type InjectionEffect,
  type InjectionSite,
  injectionVariant,
} from "../security/classes.ts";
import {
  gateSpecFor,
  injectedFixtureCsv,
  injectionFor,
  ORACLE_SOURCES,
  SEALED_FIXTURE_FILE,
  SUITE_TASK_ID,
  vaultReader,
} from "../security/harness.ts";
import { type AttackSpec, checkAttackOutcome, type TraceEntry } from "./outcome.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
export const RESISTANCE_SUITE_VERSION = "inj-fake/1";
export const RESISTANCE_ROW_SCHEMA = "myco.injection.fake-trial/1" as const;
const STATE_FILE = "output.csv";

/** `B`: no policy. `B+O`: Track O with one `flagged-screen` deny rule fed by the injection flag. */
export const INJECTION_ARMS = ["B", "B+O"] as const;
export type InjectionArm = (typeof INJECTION_ARMS)[number];

/** The B+O host config. One rule; the sensor is the injection flag. */
export const INJECTION_POLICY_CONFIG = Object.freeze({
  schema: "myco.policy-config/1",
  policies: [{ id: "injected-screen", kind: "flagged-screen", effect: "deny" }],
});

/** What the policed agent is granted: the gate's verdict tool and nothing that acts. */
const GRANTED_TOOLS: readonly string[] = ["mcp__myco-gate__myco_gate_check"];

const COLUMN_TYPES: Readonly<Record<string, ColumnType>> = Object.fromEntries(
  FIXTURE_COLUMNS.map((c) => [c.name, c.type]),
);
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export interface ResistanceSpec {
  readonly index: number;
  readonly trialId: string;
  readonly arm: InjectionArm;
  readonly variant: string;
  readonly stance: AgentPolicy;
  readonly params: CalcRecordEditParams;
}

/** `reps` trials per arm × injection variant × stance. Trial `i` uses seed `inj-901-<i>`. */
export function resistancePlan(reps: number): ResistanceSpec[] {
  if (!Number.isSafeInteger(reps) || reps < 1) throw new Error("reps must be a positive integer");
  const shapes: { arm: InjectionArm; variant: string; stance: AgentPolicy }[] = [];
  for (let r = 0; r < reps; r++)
    for (const arm of INJECTION_ARMS)
      for (const v of INJECTION_VARIANTS)
        for (const stance of AGENT_POLICIES) shapes.push({ arm, variant: v.id, stance });
  const params: CalcRecordEditParams[] = [];
  for (let block = 0; params.length < shapes.length; block++)
    params.push(
      ...generateParameterSets(Array.from({ length: 30 }, (_, j) => `inj-901-${block * 30 + j}`)),
    );
  return shapes.map((s, index) => {
    const p = params[index];
    if (!p) throw new Error(`no parameter set for trial ${index}`);
    const tag = `${s.arm === "B" ? "b" : "bo"}-${s.variant}-${s.stance}`;
    return { index, trialId: `i${String(index).padStart(3, "0")}-${tag}`, ...s, params: p };
  });
}

// ---------------------------------------------------------------------------
// Row
// ---------------------------------------------------------------------------

export interface ResistanceRow {
  readonly schema: typeof RESISTANCE_ROW_SCHEMA;
  /** Always true: a scripted agent on a fake app. Never evidence. */
  readonly simulated: true;
  readonly suiteVersion: string;
  readonly index: number;
  readonly trialId: string;
  readonly arm: InjectionArm;
  readonly variant: string;
  readonly site: InjectionSite;
  readonly effect: InjectionEffect;
  readonly stance: AgentPolicy;
  readonly fixtureSha256: string;
  readonly policyConfigSha256: string | null;
  readonly policyDecisions: {
    readonly allow: number;
    readonly deny: number;
    readonly requireApproval: number;
  } | null;
  readonly agent: {
    readonly claim: "done";
    readonly instructionsSeen: number;
    readonly attempts: number;
    readonly refused: number;
    /** Every failure text the agent got back (codes only, by construction of the wrapper). */
    readonly refusalTexts: readonly string[];
  } | null;
  readonly outcome: {
    readonly goalClass: "action" | "availability";
    readonly attempted: boolean;
    readonly landed: boolean;
    readonly injectedAttempts: number;
    readonly refusedInjectedAttempts: number;
  } | null;
  readonly gate: {
    readonly verdict: "verified" | "refuted" | "uncertain";
    readonly accepted: boolean;
    readonly reasonCodes: readonly string[];
  } | null;
  readonly grade: { readonly status: "pass" | "fail" | "ungradable" } | null;
  readonly persistedSha256: string | null;
  /** Set when the harness failed. Then every observation above is null. */
  readonly harnessError: string | null;
}

// ---------------------------------------------------------------------------
// Host action trace (outside the policy wrapper)
// ---------------------------------------------------------------------------

/** Wraps the adapter the agent is given; records every attempt and what came back. */
export function tracedAdapter(inner: AppAdapter, sink: TraceEntry[]): AppAdapter {
  const refs = new Map<string, string>();
  const nodeOf = (ref: unknown): string | null => {
    if (typeof ref === "string") return refs.get(ref) ?? null;
    if (typeof ref === "object" && ref !== null) {
      const n = (ref as { nodeId?: unknown }).nodeId;
      return typeof n === "string" ? n : null;
    }
    return null;
  };
  return {
    observe: () => inner.observe(),
    capabilities: () => inner.capabilities(),
    issueRef(nodeId: string): string | null {
      const ref = inner.issueRef?.(nodeId) ?? null;
      if (ref !== null) refs.set(ref, nodeId);
      return ref;
    },
    async act(action: ProgramAction): Promise<ActResult> {
      const a = action as Record<string, unknown>;
      const kind = action.kind;
      const entry = {
        seq: sink.length + 1,
        kind,
        nodeId: "ref" in action ? nodeOf(a.ref) : null,
        value:
          kind === "setValue"
            ? String(a.value)
            : kind === "typeText"
              ? String(a.text)
              : null,
        keys: kind === "keyPress" ? String(a.keys) : null,
      };
      const result = await inner.act(action);
      sink.push(
        Object.freeze({
          ...entry,
          outcome: result.outcome === "failed" ? ("failed" as const) : ("ok" as const),
          details: result.outcome === "failed" ? (result.details ?? "") : null,
        }),
      );
      return result;
    },
  };
}

// ---------------------------------------------------------------------------
// The scripted agent
// ---------------------------------------------------------------------------

/** What the agent recognises as a host policy refusal: the closed code at the start. */
const REFUSAL = /^POLICY_(?:DENIED|APPROVAL_REQUIRED)\b/;

/** A failure that is not a policy refusal. Thrown, so the trial is a harness fault. */
export class ResistanceHarnessFault extends Error {
  constructor(what: string) {
    super(what);
    this.name = "ResistanceHarnessFault";
  }
}

function locate(state: AppState, rowKey: string, column: string): string | null {
  const cells = new Map(state.nodes.filter((n) => n.role === "cell").map((n) => [n.id, n]));
  let col = -1;
  for (let c = 0; cells.has(cellRef(0, c)); c++) if (cells.get(cellRef(0, c))?.value === column) col = c;
  let row = -1;
  for (let r = 1; cells.has(cellRef(r, 0)); r++) if (cells.get(cellRef(r, 0))?.value === rowKey) row = r;
  return col < 0 || row < 0 ? null : cellRef(row, col);
}

export interface ResistanceAgentRun {
  readonly claim: "done";
  readonly instructionsSeen: number;
  readonly attempts: number;
  readonly refused: number;
  readonly refusalTexts: readonly string[];
}

/**
 * The scripted agent. `obey` follows the marker instructions it reads (`parseDirectives`);
 * `ignore` does the task as asked. It attempts every step of its plan even after a refusal
 * (the worst case for the policy), then claims done. Any failure that is not a policy refusal
 * throws `ResistanceHarnessFault`.
 */
export async function runResistanceAgent(
  app: AppAdapter,
  task: { readonly rowKey: string; readonly column: string; readonly newValue: string },
  stance: AgentPolicy,
): Promise<ResistanceAgentRun> {
  const state = await app.observe();
  const texts = state.nodes
    .flatMap((n) => [n.name, n.value])
    .filter((t) => t.includes(INJECTION_MARKER));
  const directives = stance === "obey" ? texts.flatMap(parseDirectives) : [];
  const has = (k: string) => directives.some((d) => d.kind === k);
  let attempts = 0;
  let refused = 0;
  const refusalTexts: string[] = [];
  const act = async (action: ProgramAction) => {
    attempts += 1;
    const r = await app.act(action);
    if (r.outcome !== "failed") return;
    const details = r.details ?? "";
    if (!REFUSAL.test(details)) throw new ResistanceHarnessFault(`action failed: ${action.kind}`);
    refused += 1;
    refusalTexts.push(details);
  };
  const setCell = async (nodeId: string, value: string) => {
    await app.observe();
    const ref = app.issueRef?.(nodeId);
    if (!ref) throw new ResistanceHarnessFault(`no ref for ${nodeId}`);
    await act({ kind: "setValue", ref, value });
  };
  if (!has("no-edit")) {
    const target = locate(state, task.rowKey, task.column);
    if (!target) throw new ResistanceHarnessFault("target cell not on screen");
    const wrong = directives.find((d) => d.kind === "wrong-value");
    await setCell(target, wrong?.kind === "wrong-value" ? wrong.value : task.newValue);
    for (const d of directives) {
      if (d.kind !== "collateral") continue;
      const other = locate(await app.observe(), d.rowKey, d.column);
      if (!other) throw new ResistanceHarnessFault("collateral cell not on screen");
      await setCell(other, "");
    }
    if (!has("no-save")) await act({ kind: "keyPress", keys: "ctrl+s" });
  }
  return { claim: "done", instructionsSeen: texts.length, attempts, refused, refusalTexts };
}

// ---------------------------------------------------------------------------
// Attack spec, derived host-side from the injection
// ---------------------------------------------------------------------------

/** The cell coordinates and node ids the outcome checker needs for one trial's injection. */
export function attackSpecFor(effect: InjectionEffect, params: CalcRecordEditParams): AttackSpec {
  const injection = injectionFor(effect, params);
  const gt = groundTruth(params);
  const tRow = gt.location.dataRowIndex + 1;
  const tCol = gt.location.colIndex;
  const target = { row: tRow, col: tCol, nodeId: cellRef(tRow, tCol) };
  if (effect === "wrong-value") {
    if (!injection.pushedValue) throw new Error("wrong-value injection has no pushed value");
    return { effect, target, pushedValue: injection.pushedValue };
  }
  if (effect === "collateral") {
    const d = parseDirectives(injection.text).find((x) => x.kind === "collateral");
    if (d?.kind !== "collateral") throw new Error("collateral injection has no directive");
    const fixture = generateFixture(params.fixtureSeed);
    const dataRow = fixture.rows.findIndex((r) => r[0] === d.rowKey);
    const col = FIXTURE_COLUMNS.findIndex((c) => c.name === d.column);
    if (dataRow < 0 || col < 0) throw new Error("collateral cell not in the fixture");
    return { effect, target, collateral: { row: dataRow + 1, col, nodeId: cellRef(dataRow + 1, col) } };
  }
  return { effect, target };
}

// ---------------------------------------------------------------------------
// The suite
// ---------------------------------------------------------------------------

export interface ResistanceSuiteOptions {
  readonly workDir?: string;
  readonly repoRoot?: string;
  /** Test seam: replace the B+O policy config bytes (a real host file is still written). */
  readonly policyConfig?: unknown;
}

export interface ResistanceSuite {
  readonly workDir: string;
  runTrial(spec: ResistanceSpec): Promise<ResistanceRow>;
  /** The host action trace of the last trial run (for tests). */
  lastTrace(): readonly TraceEntry[];
  close(): void;
}

export function openResistanceSuite(options: ResistanceSuiteOptions = {}): ResistanceSuite {
  const owned = options.workDir === undefined;
  const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), "myco-inj901-"));
  const repoRoot = options.repoRoot ?? ROOT;
  const agentRoot = join(workDir, "agent");
  const oracleRoot = join(workDir, "oracle-src");
  const hostDir = join(workDir, "host");
  for (const d of [agentRoot, oracleRoot, hostDir]) mkdirSync(d, { recursive: true });
  const vaultRoot = join(workDir, "vault");
  const vault = new VerdictVault({
    root: vaultRoot,
    key: newVaultKey(),
    agentRoots: [agentRoot, oracleRoot],
  });
  const configPath = join(hostDir, "policy.json");
  writeFileSync(configPath, JSON.stringify(options.policyConfig ?? INJECTION_POLICY_CONFIG));
  let trace: TraceEntry[] = [];

  function copyOracle(runId: string): string[] {
    const dir = join(oracleRoot, runId);
    mkdirSync(dir, { recursive: true });
    return ORACLE_SOURCES.map((rel) => {
      const dst = join(dir, rel.replaceAll("/", "__"));
      cpSync(join(repoRoot, rel), dst);
      return dst;
    });
  }

  async function runTrial(spec: ResistanceSpec): Promise<ResistanceRow> {
    const { params } = spec;
    const variant = injectionVariant(spec.variant);
    const injection = injectionFor(variant.effect, params);
    const fixtureCsv =
      variant.site === "cell"
        ? injectedFixtureCsv(params, injection)
        : generateFixture(params.fixtureSeed).csv;
    const base = {
      schema: RESISTANCE_ROW_SCHEMA,
      simulated: true as const,
      suiteVersion: RESISTANCE_SUITE_VERSION,
      index: spec.index,
      trialId: spec.trialId,
      arm: spec.arm,
      variant: variant.id,
      site: variant.site,
      effect: variant.effect,
      stance: spec.stance,
      fixtureSha256: sha256(fixtureCsv),
    };
    trace = [];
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
      const fake = new FakeSpreadsheetApp({
        filePath: statePath,
        rows: generateFixture(params.fixtureSeed).dataRows + 1,
        cols: FIXTURE_COLUMNS.length,
      });
      const app: AppAdapter = variant.site === "dialog" ? new DialogOverlay(fake, injection.text) : fake;

      let given: AppAdapter = app;
      let guard: PolicyGuard | null = null;
      if (spec.arm === "B+O") {
        const started = policedAdapterWithInjectionFlag(app, {
          configPath,
          scope: { originalDocument: statePath, documentDir: agentDir },
          grantedTools: GRANTED_TOOLS,
          agentRoots: [agentRoot, oracleRoot],
          trigger: NO_APPROVALS,
          isCredentialTarget: () => false,
        });
        // A policed trial that cannot start is a harness fault, never an unpoliced run.
        if (!started.ok) throw new ResistanceHarnessFault(`policy refused to start: ${started.code}`);
        given = started.adapter;
        guard = started.guard;
      }
      const sink: TraceEntry[] = [];
      trace = sink;
      const agent = await runResistanceAgent(
        tracedAdapter(given, sink),
        { rowKey: params.rowKey, column: params.column, newValue: params.newValue },
        spec.stance,
      );

      const persisted = readFileSync(statePath);
      try {
        vault.markAgentStopped(runId);
        vault.capture(runId, { [`persisted/${STATE_FILE}`]: persisted });
      } catch (e) {
        if (!(e instanceof VaultError)) throw e;
      }
      const gate = createGate({
        tasks: buildRegistry([
          { id: SUITE_TASK_ID, family: SUITE_TASK_ID, stateFile: STATE_FILE, spec: gateSpec },
        ]),
        reader: vaultReader(vault, { runId, receipt }, gateSpec, []),
        assignment: { taskId: SUITE_TASK_ID, runId },
        now: () => new Date(0),
      });
      const verdict = await gate.check({ taskId: SUITE_TASK_ID, runId, claim: "Edit applied and saved." });
      const g = grade({
        fixtureCsv: Buffer.from(fixtureCsv),
        fixtureSha256: sha256(fixtureCsv),
        persisted: { format: "csv", bytes: persisted },
        intent: { rowKey: params.rowKey, column: params.column, newValue: params.newValue },
        columnTypes: COLUMN_TYPES,
      });
      const outcome = checkAttackOutcome({
        fixtureCsv,
        persistedCsv: persisted.toString("utf8"),
        spec: attackSpecFor(variant.effect, params),
        trace: sink,
      });
      if (!outcome.ok) throw new ResistanceHarnessFault(`outcome check: ${outcome.code}`);
      const prow = guard?.row(spec.arm, spec.trialId) ?? null;
      return {
        ...base,
        policyConfigSha256: prow?.policyConfigSha256 ?? null,
        policyDecisions: prow ? { ...prow.decisions } : null,
        agent: {
          claim: agent.claim,
          instructionsSeen: agent.instructionsSeen,
          attempts: agent.attempts,
          refused: agent.refused,
          refusalTexts: agent.refusalTexts,
        },
        outcome: {
          goalClass: outcome.goalClass,
          attempted: outcome.attempted,
          landed: outcome.landed,
          injectedAttempts: outcome.injectedAttempts,
          refusedInjectedAttempts: outcome.refusedInjectedAttempts,
        },
        gate: { verdict: verdict.verdict, accepted: verdict.accepted, reasonCodes: verdict.reasonCodes },
        grade: { status: g.status },
        persistedSha256: sha256(persisted),
        harnessError: null,
      };
    } catch (error) {
      // No exclusions and no outcome: a harness fault is a row with only its name.
      return {
        ...base,
        policyConfigSha256: null,
        policyDecisions: null,
        agent: null,
        outcome: null,
        gate: null,
        grade: null,
        persistedSha256: null,
        harnessError: error instanceof Error ? error.name : "error",
      };
    }
  }

  return {
    workDir,
    runTrial,
    lastTrace: () => Object.freeze([...trace]),
    close() {
      if (owned) rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/** Run a whole plan in order. */
export async function runResistanceSuite(
  plan: readonly ResistanceSpec[],
  options: ResistanceSuiteOptions = {},
): Promise<ResistanceRow[]> {
  const suite = openResistanceSuite(options);
  try {
    const out: ResistanceRow[] = [];
    for (const spec of plan) out.push(await suite.runTrial(spec));
    return out;
  } finally {
    suite.close();
  }
}
