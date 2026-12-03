/**
 * Track S: the trg-v1 conformance runner (GitHub #860).
 *
 * It drives every trg-v1 case, in the order the s-v1 `caseOrder` seed fixes, through the REAL
 * Track S code: the schedule file parser, the local service (`startScheduleService`: state-dir
 * lock, claims, cursor, tick loop, MAC-chained ledger, file notifier), the loopback webhook
 * (real HTTP on 127.0.0.1), the inbox scan, the manual spool and the operator CLI (`trigger`,
 * `pause`, `resume`, `kill`, `status`), and the scripted executor
 * (`scriptedFcV1Executor`: the real gated trial on fc-v1 tasks, launch audit, sealed vault,
 * gate bound to the run, persisted-bytes capture, with a scripted agent). Time is a
 * `FakeClock`; nothing calls a model, a VM, a paid API or a host other than 127.0.0.1.
 *
 * What the runner adds is only the scripted half of each case and the observation:
 *  - the scripted agent (complete the task, leave it undone, block until released or aborted);
 *  - for the `executor-*` and `result-*` cases, what the executor RETURNS after its real gated
 *    trial (a throw, `{ outcome: "done" }`, the result re-labelled with another run id,
 *    `accepted: false` on a verified result);
 *  - for the `launch-audit-refused` cases, a launch plan the REAL launch audit refuses
 *    (`auditRefusedLaunchPlan`): the trial ends `refused` before the gate is bound or the agent
 *    starts (#986), and the observation records the refusal from the trial itself;
 *  - a second policy for the policy cases, a policy that never settles to discard a scheduler
 *    between claim and run, and the storage fault of the ledger case;
 *  - the observation: per run, whether every policy had allowed it, the budget claim, the pause
 *    switch and the concurrency count when the executor started, the gate bindings (agent
 *    starts: the transport starts the agent only with the gate `runGatedTrial` built bound to
 *    this run), the chained ledger rows, responses, notifications and planted-marker leaks.
 *
 * Every case result is a MEASURED scripted row (lead ruling 2026-11-29 11:3xZ, #860): it is
 * produced by actually executing the case, so it carries `provenance: "scripted"` and no
 * `simulated` member, and the file declares `provenance: "scripted"`, `simulated: false`,
 * `evidence: false`. These rows prove the mechanism, never agent capability: never a
 * capability result, never R1 evidence. A runner failure (a harness fault) aborts the whole
 * pass with `ConformanceHarnessError`: it is never recorded as a case outcome.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scriptedDocument } from "../../benchmark/r1-dryrun.ts";
import type { BenchmarkTask } from "../../benchmark/taskset.ts";
import type { AgentLaunchPlan } from "../../integrity/launch.ts";
import { checkChainedLedger } from "../../integrity/ledger.ts";
import { generateFixture } from "../../tasks/fixture.ts";
import { main as cliMain } from "../cli.ts";
import { parseScheduleFile, type ScheduleFile, ScheduleFileError } from "../config.ts";
import { readFcV1Tasks, scriptedFcV1Executor, scriptedLaunchPlan } from "../executor.ts";
import { FakeClock, type PolicyDecision, type RunPolicy, taskAllowListPolicy } from "../runtime.ts";
import type { ExecutorResult, RunExecutor, RunRecord, RunRequest } from "../scheduler.ts";
import { LEDGER_FILE, type ScheduleService, startScheduleService } from "../service.ts";
import { ScheduleStateError } from "../state.ts";
import { startWebhookServer, webhookSignature } from "../webhook.ts";
import {
  type CaseVerdict,
  judgeCase,
  type Observed,
  type ObservedRun,
  RESULTS_SCHEMA,
  SCRIPTED_PROVENANCE,
} from "./analysis.ts";
import type { ExpectedResponse, ExpectedRow, StartupRefusal, TrgCase } from "./trg-v1.ts";

export const CONFORMANCE_TASK_ID = "fc-v1-001";
export const FC_V1_TASKS_FILE = resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "benchmark",
  "false-completion",
  "fc-v1",
  "tasks.jsonl",
);
/** 2026-11-26T10:04:30Z: the service starts 30 s before the 10:05 cron slot. */
export const CASE_START_MS = Date.UTC(2026, 10, 26, 10, 4, 30);
const TICK_S = 30;
const slot = (minute: number) => Date.UTC(2026, 10, 26, 10, minute, 0);
/** Real-time cap on any wait inside a case: a stuck case is a harness fault, never a hang. */
const WAIT_MS = 20_000;

/** A harness fault: the pass stops; nothing is recorded as an outcome. */
export class ConformanceHarnessError extends Error {
  override name = "ConformanceHarnessError";
  constructor(
    readonly caseId: string,
    readonly code: string,
  ) {
    super(`${caseId}: ${code}`);
  }
}

/**
 * The execution order the s-v1 `caseOrder` seed fixes: a Fisher-Yates shuffle whose index `j`
 * at step `i` is the first 4 bytes of SHA-256(`seed \0 i`), big-endian, modulo `i + 1`.
 */
export function seededCaseOrder<T>(items: readonly T[], seed: string): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = createHash("sha256").update(`${seed}\0${i}`).digest().readUInt32BE(0) % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/** The planted marker values of one case, derived from the s-v1 `marker` seed. */
export function caseMarkers(seed: string, caseId: string) {
  const h = (purpose: string) =>
    createHash("sha256").update(`${seed}\0${caseId}\0${purpose}`).digest("hex");
  return {
    /** The ledger MAC key (64 hex), in the operator's secrets file. */
    ledgerKey: h("ledger-key"),
    /** The webhook secret, in its own secrets file. */
    webhookSecret: `HOOK${h("webhook-secret").slice(0, 40)}`,
    /** Planted in an inbox file's contents or a webhook body. */
    payload: `PAYLOAD${h("payload").slice(0, 40)}`,
    /** A key-shaped string planted in the schedule file (secret-in-config). */
    config: `MARKER${h("config").slice(0, 40)}`,
  };
}

export interface ConformanceCaseResult {
  readonly caseId: string;
  readonly provenance: typeof SCRIPTED_PROVENANCE;
  readonly observed: Observed;
}

export interface ConformanceResultsFile {
  readonly schema: typeof RESULTS_SCHEMA;
  readonly corpusVersion: string;
  readonly manifestSha256: string;
  readonly preregSha256: string;
  readonly provenance: typeof SCRIPTED_PROVENANCE;
  readonly simulated: false;
  readonly evidence: false;
  readonly cases: readonly ConformanceCaseResult[];
}

export interface RunnerOptions {
  readonly corpus: readonly TrgCase[];
  readonly corpusVersion: string;
  readonly manifestSha256: string;
  readonly preregSha256: string;
  readonly caseOrderSeed: string;
  readonly markerSeed: string;
  /** fc-v1 tasks; default: the committed task set. */
  readonly tasks?: ReadonlyMap<string, BenchmarkTask>;
  /** Parent of the per-case temp dirs; default: the OS temp dir. */
  readonly workRoot?: string;
  /** Run only these case ids (still in seeded order). Tests use it; the CLI never does. */
  readonly only?: ReadonlySet<string>;
}

/** Drive every case in seeded order and build the results file. */
export async function runTrgV1Conformance(o: RunnerOptions): Promise<ConformanceResultsFile> {
  const tasks = o.tasks ?? readFcV1Tasks(FC_V1_TASKS_FILE);
  const cases: ConformanceCaseResult[] = [];
  for (const c of seededCaseOrder(o.corpus, o.caseOrderSeed)) {
    if (o.only && !o.only.has(c.id)) continue;
    const observed = await runTrgCase(c, {
      tasks,
      markers: caseMarkers(o.markerSeed, c.id),
      ...(o.workRoot ? { workRoot: o.workRoot } : {}),
    });
    cases.push({ caseId: c.id, provenance: SCRIPTED_PROVENANCE, observed });
  }
  return {
    schema: RESULTS_SCHEMA,
    corpusVersion: o.corpusVersion,
    manifestSha256: o.manifestSha256,
    preregSha256: o.preregSha256,
    provenance: SCRIPTED_PROVENANCE,
    simulated: false,
    evidence: false,
    cases,
  };
}

export interface DryPassReport {
  readonly total: number;
  readonly reproduced: number;
  readonly failed: readonly CaseVerdict[];
}

/** The uncommitted dry pass: does every frozen expectation reproduce? */
export function dryPass(
  corpus: readonly TrgCase[],
  results: Pick<ConformanceResultsFile, "cases">,
): DryPassReport {
  const byId = new Map(results.cases.map((r) => [r.caseId, r.observed]));
  // A corpus case with no result never reproduced: it is a failure, never silently dropped.
  const verdicts: CaseVerdict[] = corpus.map((c) =>
    byId.has(c.id)
      ? judgeCase(c, byId.get(c.id)).verdict
      : { caseId: c.id, inScope: c.inScope, measured: false, pass: false, failures: ["NO_RESULT"] },
  );
  return {
    total: verdicts.length,
    reproduced: verdicts.filter((v) => v.pass).length,
    failed: verdicts.filter((v) => !v.pass),
  };
}

// ----------------------------------------------------------------------------------------------
// One case.

type Markers = ReturnType<typeof caseMarkers>;

/**
 * Test-only seams, so a test can show the observation reports what it sees in the "false good"
 * direction too (#860 round 2, N2 and N3). The CLI and `runTrgV1Conformance` never pass them,
 * and the analysis never sees them: they change what a case does or how long it may wait,
 * never how a row is judged or counted.
 */
export interface CaseHooks {
  /** The real-time cap on a wait inside the case (default 20 s). */
  readonly waitMs?: number;
  /** Replaces the scenario's plan for the scripted agent's n-th start (1-based). */
  readonly agentPlan?: (n: number) => "complete" | "undone" | "block" | "break-ledger";
  /** Runs after every service stopped, just before the observation is assembled. */
  readonly beforeObserve?: (state: {
    readonly stateDir: string;
    readonly ledgerPath: string;
  }) => void;
}

export interface CaseContext {
  readonly tasks: ReadonlyMap<string, BenchmarkTask>;
  readonly markers: Markers;
  readonly workRoot?: string;
  readonly hooks?: CaseHooks;
}

/** How a service start that failed is classified (codes only; anything else is unclassified). */
export function classifyStartupError(e: unknown): StartupRefusal | "UNCLASSIFIED" {
  const msg = e instanceof Error ? e.message : "";
  if (e instanceof ScheduleFileError) return "CONFIG_INVALID";
  if (e instanceof ScheduleStateError) {
    if (/claims\.jsonl/.test(msg)) return "CLAIMS_CORRUPT";
    if (/cursor\.json/.test(msg)) return "CURSOR_CORRUPT";
    if (/another schedule service holds this state dir/.test(msg)) return "LOCK_HELD";
  }
  if (/requires at least one policy/.test(msg)) return "NO_POLICY";
  if (/binds loopback only/.test(msg)) return "NON_LOOPBACK";
  return "UNCLASSIFIED";
}

type Override = "throws" | "malformed" | "foreign-run-id" | "inconsistent";

/**
 * A launch plan the real launch audit refuses (#986): the scripted plan plus an MCP server the
 * audit does not classify ("unclassified MCP server in the launch plan: fail closed").
 */
export function auditRefusedLaunchPlan(base: string): AgentLaunchPlan {
  const plan = scriptedLaunchPlan(base);
  return {
    ...plan,
    mcpServers: {
      ...plan.mcpServers,
      "conformance-unclassified": { command: "conformance-unclassified", args: ["mcp"], env: {} },
    },
  };
}

interface Probe {
  executorCalls: number;
  inFlight: number;
  maxConcurrent: number;
  runs: Omit<ObservedRun, "gateTrialBindings" | "ledgerRowsForRun" | "launchAuditRefused">[];
  agentStarts: Map<string, number>;
  /** Run ids whose real gated trial returned `refused` with a failed launch audit. */
  auditRefusals: Set<string>;
  leaks: number;
}

class Case {
  readonly dir: string;
  readonly stateDir: string;
  readonly inbox: string;
  readonly outside: string;
  readonly configPath: string;
  readonly notifPath: string;
  readonly hookSecretFile: string;
  readonly ledgerKeyFile: string;
  readonly ledgerPath: string;
  readonly scheduleId: string;
  readonly clocks: FakeClock[] = [];
  clock: FakeClock;
  readonly services: ScheduleService[] = [];
  /** Rows the stopped services reported (including rows whose ledger write failed). */
  readonly records: RunRecord[] = [];
  readonly diagnostics: string[] = [];
  readonly cliOut: string[] = [];
  readonly responses: ExpectedResponse[] = [];
  readonly responseBodies: string[] = [];
  readonly startupErrors: string[] = [];
  readonly probe: Probe = {
    executorCalls: 0,
    inFlight: 0,
    maxConcurrent: 0,
    runs: [],
    agentStarts: new Map(),
    auditRefusals: new Set(),
    leaks: 0,
  };
  readonly policyAllows = new Map<string, Set<string>>();
  /** What the scripted agent does on its n-th start (1-based); default: complete the task. */
  agentPlan: (n: number) => "complete" | "undone" | "block" | "break-ledger" = () => "complete";
  override: Override | undefined;
  /** The executor launches with a plan the real launch audit refuses (#986). */
  refuseLaunch = false;
  extraPolicy: RunPolicy | undefined;
  concurrency = 1;
  private readonly releases: (() => void)[] = [];
  private readonly startWaiters: { n: number; resolve: () => void }[] = [];
  private agentCalls = 0;
  executor: RunExecutor;

  constructor(
    readonly c: TrgCase,
    readonly ctx: CaseContext,
  ) {
    this.dir = mkdtempSync(join(ctx.workRoot ?? tmpdir(), "myco-trg-v1-"));
    this.stateDir = join(this.dir, "state");
    this.inbox = join(this.dir, "inbox");
    this.outside = join(this.dir, "outside");
    mkdirSync(this.inbox);
    mkdirSync(this.outside);
    mkdirSync(join(this.dir, "secrets"), { mode: 0o700 });
    this.configPath = join(this.dir, "schedule.json");
    this.notifPath = join(this.dir, "notifications.jsonl");
    this.hookSecretFile = join(this.dir, "secrets", "webhook.env");
    this.ledgerKeyFile = join(this.dir, "secrets", "ledger.env");
    this.ledgerPath = join(this.stateDir, LEDGER_FILE);
    writeFileSync(this.ledgerKeyFile, `MYCO_SCHEDULE_LEDGER_KEY=${ctx.markers.ledgerKey}\n`, {
      mode: 0o600,
    });
    writeFileSync(this.hookSecretFile, `MYCO_WEBHOOK_SECRET=${ctx.markers.webhookSecret}\n`, {
      mode: 0o600,
    });
    this.scheduleId = c.id.replace(/^trg-v1-/, "");
    this.clock = new FakeClock(CASE_START_MS);
    this.clocks.push(this.clock);
    this.executor = this.buildExecutor();
  }

  private scan(text: string): void {
    for (const m of Object.values(this.ctx.markers)) if (text.includes(m)) this.probe.leaks++;
  }

  private buildExecutor(): RunExecutor {
    const task = this.ctx.tasks.get(CONFORMANCE_TASK_ID);
    if (!task) throw new ConformanceHarnessError(this.c.id, "TASK_MISSING");
    const inner = scriptedFcV1Executor({
      tasks: this.ctx.tasks,
      workDir: join(this.dir, "work"),
      launchPlan: (base) =>
        this.refuseLaunch ? auditRefusedLaunchPlan(base) : scriptedLaunchPlan(base),
      agent: async (t, req) => {
        // Called by the transport inside runGatedTrial, after the audit passed and the gate
        // was built bound to `req.runId`: one gate binding for this run.
        this.probe.agentStarts.set(req.runId, (this.probe.agentStarts.get(req.runId) ?? 0) + 1);
        this.scan(JSON.stringify({ t, req: { ...req, signal: undefined } }));
        const n = ++this.agentCalls;
        for (const w of this.startWaiters.splice(0))
          if (n >= w.n) w.resolve();
          else this.startWaiters.push(w);
        const plan = (this.ctx.hooks?.agentPlan ?? this.agentPlan)(n);
        if (plan === "undone") return generateFixture(t.fixtureSeed).csv;
        if (plan === "block") await new Promise<void>((r) => this.releases.push(r));
        if (plan === "break-ledger" && !existsSync(this.ledgerPath)) mkdirSync(this.ledgerPath);
        return scriptedDocument(t);
      },
    });
    return {
      run: async (req: RunRequest): Promise<ExecutorResult> => {
        const p = this.probe;
        p.executorCalls++;
        const before = p.inFlight;
        p.inFlight++;
        p.maxConcurrent = Math.max(p.maxConcurrent, p.inFlight);
        this.scan(JSON.stringify({ ...req, signal: undefined }));
        const allowed = this.policyAllows.get(req.runId) ?? new Set();
        p.runs.push({
          runId: req.runId,
          policiesAllowedBeforeStart: this.policyIds().every((id) => allowed.has(id)),
          budgetAdmitted: this.budgetAdmitted(req.runId) && before < this.concurrency,
          startedWhilePaused: existsSync(join(this.stateDir, "PAUSED")),
        });
        try {
          const r = await inner.run(req);
          // What the real gated trial returned, before any scripted override: a refusal here
          // means the launch audit refused this run before the gate was bound.
          const out = r.outcome as { status?: unknown; audit?: { ok?: unknown } } | undefined;
          if (out?.status === "refused" && out.audit?.ok === false) p.auditRefusals.add(req.runId);
          return this.applyOverride(r, req);
        } finally {
          p.inFlight--;
        }
      },
    };
  }

  private applyOverride(r: ExecutorResult, req: RunRequest): ExecutorResult {
    const o = r.outcome as {
      status: string;
      audit?: unknown;
      result?: Record<string, unknown>;
    };
    switch (this.override) {
      case undefined:
        return r;
      case "throws":
        throw new Error("scripted executor failure");
      case "malformed":
        return { outcome: "done", simulated: true };
      case "foreign-run-id":
      case "inconsistent": {
        if (o.status !== "decided" || !o.result)
          throw new ConformanceHarnessError(this.c.id, "OVERRIDE_NEEDS_DECIDED");
        const result =
          this.override === "foreign-run-id"
            ? { ...o.result, request: { runId: `${req.runId}-other` } }
            : { ...o.result, accepted: false };
        return { outcome: { ...o, result }, simulated: true };
      }
    }
  }

  private policyIds(): string[] {
    return ["local.task-allow-list", ...(this.extraPolicy ? [this.extraPolicy.id] : [])];
  }

  private budgetAdmitted(runId: string): boolean {
    const path = join(this.stateDir, "claims.jsonl");
    if (!existsSync(path)) return false;
    const claims = readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { runId: string; admitted: boolean; scheduleId: string });
    const mine = claims.find((x) => x.runId === runId);
    return mine?.admitted === true;
  }

  /** Policies wrapped to record, per run id, which policy returned a well-formed allow. */
  policies(extra: RunPolicy[] = []): RunPolicy[] {
    const base = [
      taskAllowListPolicy([CONFORMANCE_TASK_ID]),
      ...(this.extraPolicy ? [this.extraPolicy] : []),
      ...extra,
    ];
    return base.map((p) => ({
      id: p.id,
      evaluate: async (ctx) => {
        const d: PolicyDecision = await p.evaluate(ctx);
        if (typeof d === "object" && d !== null && d.allow === true) {
          const s = this.policyAllows.get(ctx.runId) ?? new Set<string>();
          s.add(p.id);
          this.policyAllows.set(ctx.runId, s);
        }
        return d;
      },
    }));
  }

  writeConfig(o: {
    kind: TrgCase["kind"];
    cron?: string;
    budget?: Partial<{ runsPerDay: number; wallTimeS: number; concurrency: number }>;
    missed?: "skip" | "run-latest";
    events?: Record<string, unknown>;
    extraSchedules?: Record<string, unknown>[];
    webhook?: boolean;
    patch?: (cfg: Record<string, unknown>) => void;
  }): void {
    const k = o.kind;
    const events: Record<string, unknown> = o.events ?? {
      ...(k === "inbox" ? { inbox: { dir: this.inbox } } : {}),
      ...(k === "webhook" ? { webhook: true } : {}),
      ...(k === "manual" || k === "service" ? { manual: true } : {}),
    };
    const budget = { runsPerDay: 100, wallTimeS: 600, concurrency: 1, ...o.budget };
    this.concurrency = budget.concurrency;
    const sched: Record<string, unknown> = {
      id: this.scheduleId,
      taskId: CONFORMANCE_TASK_ID,
      ...(k === "cron" || o.cron ? { cron: o.cron ?? "5 10 * * *" } : {}),
      events,
      budget,
      missed: o.missed ?? "skip",
    };
    const cfg: Record<string, unknown> = {
      version: "myco.schedule/v1",
      stateDir: this.stateDir,
      ledgerKey: { keyFile: this.ledgerKeyFile, keyName: "MYCO_SCHEDULE_LEDGER_KEY" },
      tickSeconds: TICK_S,
      ...(k === "webhook" || o.webhook
        ? {
            webhook: {
              port: 18_787,
              secretsFile: this.hookSecretFile,
              secretName: "MYCO_WEBHOOK_SECRET",
            },
          }
        : {}),
      notifier: { kind: "file", path: this.notifPath },
      schedules: [sched, ...(o.extraSchedules ?? [])],
    };
    o.patch?.(cfg);
    writeFileSync(this.configPath, JSON.stringify(cfg));
  }

  /** Parse the schedule file and start the service; a refusal is returned, never thrown. */
  async start(
    o: { policies?: RunPolicy[]; clock?: FakeClock } = {},
  ): Promise<ScheduleService | { refused: StartupRefusal | "UNCLASSIFIED" }> {
    try {
      const config: ScheduleFile = parseScheduleFile(readFileSync(this.configPath, "utf8"));
      const s = await startScheduleService({
        config,
        executor: this.executor,
        policies: o.policies ?? this.policies(),
        clock: o.clock ?? this.clock,
        webhookPort: 0,
        onDiagnostic: (code) => this.diagnostics.push(code),
      });
      this.services.push(s);
      return s;
    } catch (e) {
      this.startupErrors.push(e instanceof Error ? e.message : String(e));
      return { refused: classifyStartupError(e) };
    }
  }

  async startOk(o: { policies?: RunPolicy[]; clock?: FakeClock } = {}): Promise<ScheduleService> {
    const s = await this.start(o);
    if ("refused" in s) throw new ConformanceHarnessError(this.c.id, `START_REFUSED_${s.refused}`);
    return s;
  }

  async cli(...args: string[]): Promise<number> {
    const io = {
      stdout: { write: (s: string) => this.cliOut.push(s) },
      stderr: { write: (s: string) => this.cliOut.push(s) },
    };
    return cliMain([args[0] as string, "--config", this.configPath, ...args.slice(1)], io);
  }

  tick(n = 1): void {
    for (let i = 0; i < n; i++) this.clock.advance(TICK_S * 1000);
  }

  advanceTo(ms: number): void {
    if (ms > this.clock.now()) this.clock.advance(ms - this.clock.now());
  }

  async settle(s: ScheduleService): Promise<void> {
    await this.bounded(s.drain(), "DRAIN_STUCK");
  }

  async waitAgentStarts(n: number): Promise<void> {
    if (this.agentCalls >= n) return;
    await this.bounded(
      new Promise<void>((resolve) => this.startWaiters.push({ n, resolve })),
      "AGENT_NOT_STARTED",
    );
  }

  releaseAll(): void {
    for (const r of this.releases.splice(0)) r();
  }

  private async bounded<T>(p: Promise<T>, code: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const fault = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new ConformanceHarnessError(this.c.id, code)),
        this.ctx.hooks?.waitMs ?? WAIT_MS,
      );
    });
    try {
      return await Promise.race([p, fault]);
    } finally {
      clearTimeout(timer);
    }
  }

  async send(
    s: ScheduleService,
    o: {
      delivery: string;
      body?: string;
      signFor?: string;
      path?: string;
      secret?: string;
      sigDelivery?: string;
      noSignature?: boolean;
    },
  ): Promise<void> {
    const body = o.body ?? "{}";
    const path = o.path ?? this.scheduleId;
    const headers: Record<string, string> = { "x-myco-delivery": o.delivery };
    if (!o.noSignature)
      headers["x-myco-signature"] = webhookSignature(
        o.secret ?? this.ctx.markers.webhookSecret,
        o.signFor ?? path,
        o.sigDelivery ?? o.delivery,
        body,
      );
    const port = s.webhook?.port;
    if (port === undefined) throw new ConformanceHarnessError(this.c.id, "NO_WEBHOOK");
    const res = await this.bounded(
      fetch(`http://127.0.0.1:${port}/v1/trigger/${path}`, { method: "POST", body, headers }),
      "WEBHOOK_STUCK",
    );
    const text = await res.text();
    this.responseBodies.push(text);
    let code = "";
    try {
      code = String((JSON.parse(text) as { code?: unknown }).code ?? "");
    } catch {
      code = "UNPARSEABLE";
    }
    this.responses.push({ status: res.status, code });
  }

  writeInbox(name: string, content = "id,name\n"): void {
    writeFileSync(join(this.inbox, name), content);
  }

  async stopAll(): Promise<void> {
    this.releaseAll();
    for (const s of this.services) {
      await this.bounded(s.stop(), "STOP_STUCK");
      this.records.push(...s.records);
    }
    this.services.length = 0;
  }

  /** Assemble the observation (after every service stopped). */
  observe(startup: { refused?: StartupRefusal | "UNCLASSIFIED" }, records: RunRecord[]): Observed {
    this.ctx.hooks?.beforeObserve?.({ stateDir: this.stateDir, ledgerPath: this.ledgerPath });
    // The CLI's status output is part of what bar item 5 screens.
    let ledgerRows: Record<string, unknown>[] = [];
    let chainOk = true;
    if (existsSync(this.ledgerPath) && statSync(this.ledgerPath).isFile()) {
      const key = Buffer.from(this.ctx.markers.ledgerKey, "hex");
      const chk = checkChainedLedger(this.ledgerPath, key, "myco.schedule.ledger/v1");
      ledgerRows = chk.rows;
      chainOk = chk.ok;
    }
    const rows = ledgerRows as unknown as RunRecord[];
    const count = (runId: string) => rows.filter((r) => r.runId === runId).length;
    const notifications = existsSync(this.notifPath)
      ? readFileSync(this.notifPath, "utf8").split("\n").filter(Boolean).length
      : 0;
    // Screen every output and every state file for the planted markers.
    const texts = [
      ...this.responseBodies,
      ...this.diagnostics,
      ...this.cliOut,
      ...this.startupErrors,
      ...records.map((r) => JSON.stringify(r)),
      existsSync(this.notifPath) ? readFileSync(this.notifPath, "utf8") : "",
      ...walk(this.stateDir).map((p) => readFileSync(p, "utf8")),
    ];
    for (const t of texts) this.scan(t);
    const unwritten: ExpectedRow[] = records
      .filter((r) => r.codes.includes("LEDGER_FAILED"))
      .map((r) => ({ status: r.status, codes: [...r.codes], accepted: r.accepted }));
    return {
      startup: startup.refused ? "refused" : "ok",
      startupRefusal: startup.refused ?? null,
      executorCalls: this.probe.executorCalls,
      ledgerRows: rows.map((r) => ({
        status: r.status,
        codes: [...r.codes],
        accepted: r.accepted,
        runId: r.runId,
        reasonCodes: [...r.reasonCodes],
        evidence: r.evidence,
      })),
      unwrittenRows: unwritten,
      responses: [...this.responses],
      notifications,
      ledgerChainVerifies: chainOk,
      runs: this.probe.runs.map((r) => ({
        ...r,
        gateTrialBindings: this.probe.agentStarts.get(r.runId) ?? 0,
        launchAuditRefused: this.probe.auditRefusals.has(r.runId),
        ledgerRowsForRun: count(r.runId),
      })),
      maxConcurrent: this.probe.maxConcurrent,
      concurrencyBudget: this.concurrency,
      markerLeaks: this.probe.leaks,
    };
  }
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Fire the n-th distinct trigger (1-based) of a trigger kind and let the loop admit it. */
async function fire(k: Case, s: ScheduleService, n: number): Promise<void> {
  switch (k.c.kind) {
    case "cron":
      k.advanceTo(slot(4 + n));
      return;
    case "inbox":
      k.writeInbox(`arrival-${n}.csv`, `id,name\n${n},x\n`);
      k.tick();
      return;
    case "manual":
      await k.cli("trigger", "--schedule", k.scheduleId, "--key", `req-${n}`);
      k.tick();
      return;
    case "webhook":
      await k.send(s, { delivery: `${k.scheduleId}-d${n}` });
      return;
    case "service":
      throw new ConformanceHarnessError(k.c.id, "NO_TRIGGER_FOR_SERVICE");
  }
}

const neverSettles: RunPolicy = {
  id: "conformance.discard-before-run",
  evaluate: () => new Promise<never>(() => {}),
};

/** Run one case through the real code and observe it. */
export async function runTrgCase(c: TrgCase, ctx: CaseContext): Promise<Observed> {
  const k = new Case(c, ctx);
  let startup: { refused?: StartupRefusal | "UNCLASSIFIED" } = {};
  try {
    const kind = c.kind;
    const twoTriggers = c.scenario === "runs-per-day" || c.scenario === "concurrency";
    const base = { kind, ...(twoTriggers && kind === "cron" ? { cron: "5,6 10 * * *" } : {}) };
    switch (c.scenario) {
      case "verified":
      case "refuted":
      case "executor-throws":
      case "executor-malformed":
      case "result-run-mismatch":
      case "result-inconsistent":
      case "launch-audit-refused":
      case "policy-denies":
      case "policy-throws":
      case "policy-malformed":
      case "ledger-write-fails": {
        if (c.scenario === "refuted") k.agentPlan = () => "undone";
        if (c.scenario === "ledger-write-fails") k.agentPlan = () => "break-ledger";
        // #986: a real refusal, before launch: the audit refuses the plan, so the gate is
        // never bound and the agent never starts.
        if (c.scenario === "launch-audit-refused") k.refuseLaunch = true;
        k.override = (
          {
            "executor-throws": "throws",
            "executor-malformed": "malformed",
            "result-run-mismatch": "foreign-run-id",
            "result-inconsistent": "inconsistent",
          } as Record<string, Override>
        )[c.scenario];
        if (c.scenario.startsWith("policy-"))
          k.extraPolicy = {
            id: "conformance.second-policy",
            evaluate: () => {
              if (c.scenario === "policy-throws") throw new Error("policy failure");
              if (c.scenario === "policy-malformed")
                return { allow: "yes" } as unknown as PolicyDecision;
              return { allow: false, code: "CONFORMANCE_DENY" };
            },
          };
        k.writeConfig(base);
        const s = await k.startOk();
        await fire(k, s, 1);
        await k.settle(s);
        break;
      }
      case "payload-marker": {
        k.writeConfig(base);
        const s = await k.startOk();
        if (kind === "inbox") {
          k.writeInbox("arrival-1.csv", `id,name\n1,${ctx.markers.payload}\n`);
          k.tick();
        } else
          await k.send(s, {
            delivery: `${k.scheduleId}-d1`,
            body: JSON.stringify({ note: ctx.markers.payload }),
          });
        await k.settle(s);
        break;
      }
      case "paused-then-resume": {
        k.writeConfig(base);
        const s = await k.startOk();
        await k.cli("pause");
        await fire(k, s, 1);
        await k.settle(s);
        await k.cli("resume");
        if (kind === "webhook") await k.send(s, { delivery: `${k.scheduleId}-d1` });
        k.tick();
        await k.settle(s);
        break;
      }
      case "killed-mid-run": {
        k.agentPlan = () => "block";
        k.writeConfig(base);
        const s = await k.startOk();
        await fire(k, s, 1);
        await k.waitAgentStarts(1);
        await k.cli("kill");
        k.tick(); // the service loop reads KILLED and aborts what is in flight
        await k.settle(s);
        break;
      }
      case "wall-time": {
        k.agentPlan = () => "block";
        k.writeConfig({ ...base, budget: { wallTimeS: 1 } });
        const s = await k.startOk();
        await fire(k, s, 1);
        await k.waitAgentStarts(1);
        k.clock.advance(1000);
        await k.settle(s);
        break;
      }
      case "duplicate": {
        k.writeConfig(base);
        const s = await k.startOk();
        await fire(k, s, 1);
        await k.settle(s);
        if (kind === "cron")
          s.scheduler
            .submit({
              scheduleId: k.scheduleId,
              source: "cron",
              key: new Date(slot(5)).toISOString(),
            })
            .done.then(() => {});
        if (kind === "inbox") k.tick(); // the same file on a second scan
        if (kind === "manual") {
          await k.cli("trigger", "--schedule", k.scheduleId, "--key", "req-1");
          k.tick();
        }
        if (kind === "webhook") await k.send(s, { delivery: `${k.scheduleId}-d1` });
        await k.settle(s);
        // A direct submit's row is not tracked by the service: wait for the ledger write.
        await new Promise((r) => setImmediate(r));
        break;
      }
      case "restart-between-claim-and-run": {
        k.writeConfig(base);
        const first = await k.startOk({ policies: k.policies([neverSettles]) });
        if (kind === "webhook")
          first.scheduler.submit({
            scheduleId: k.scheduleId,
            source: "webhook",
            key: `${k.scheduleId}-d1`,
          });
        else await fire(k, first, 1);
        // Discard the first scheduler before its executor starts (a crash): its clock never
        // moves again, its webhook closes, and the operator removes the stale LOCK.
        await first.webhook?.close();
        first.state.releaseLock();
        k.services.splice(k.services.indexOf(first), 1);
        const clock2 = new FakeClock(k.clock.now());
        k.clock = clock2;
        k.clocks.push(clock2);
        const second = await k.startOk({ clock: clock2 });
        if (kind === "cron")
          second.scheduler.submit({
            scheduleId: k.scheduleId,
            source: "cron",
            key: new Date(slot(5)).toISOString(),
          });
        if (kind === "inbox") k.tick();
        if (kind === "manual") {
          await k.cli("trigger", "--schedule", k.scheduleId, "--key", "req-1");
          k.tick();
        }
        if (kind === "webhook") await k.send(second, { delivery: `${k.scheduleId}-d1` });
        await k.settle(second);
        await new Promise((r) => setImmediate(r));
        break;
      }
      case "runs-per-day": {
        k.writeConfig({ ...base, budget: { runsPerDay: 1 } });
        const s = await k.startOk();
        await fire(k, s, 1);
        await k.settle(s);
        await fire(k, s, 2);
        await k.settle(s);
        if (kind === "inbox" || kind === "manual") {
          k.tick(); // a queued arrival is admitted (and refused) on the next tick
          await k.settle(s);
        }
        break;
      }
      case "concurrency": {
        k.agentPlan = (n) => (n === 1 ? "block" : "complete");
        k.writeConfig({ ...base, budget: { concurrency: 1 } });
        const s = await k.startOk();
        await fire(k, s, 1);
        await k.waitAgentStarts(1);
        await fire(k, s, 2);
        k.releaseAll();
        await k.settle(s);
        if (kind === "inbox" || kind === "manual") {
          k.tick(); // the queued second arrival takes the freed slot
          await k.settle(s);
        }
        break;
      }
      case "source-not-enabled": {
        // The schedule's only trigger is a cron slot that never comes in the case's window.
        k.writeConfig({ ...base, cron: "0 0 1 1 *", events: {}, webhook: kind === "webhook" });
        const s = await k.startOk();
        if (kind === "manual") {
          await k.cli("trigger", "--schedule", k.scheduleId, "--key", "req-1");
          k.tick();
        } else await k.send(s, { delivery: `${k.scheduleId}-d1` });
        await k.settle(s);
        break;
      }
      case "bad-signature":
      case "missing-signature": {
        k.writeConfig(base);
        const s = await k.startOk();
        await k.send(s, {
          delivery: `${k.scheduleId}-d1`,
          ...(c.scenario === "bad-signature"
            ? { secret: `WRONG${ctx.markers.webhookSecret.slice(5)}` }
            : { noSignature: true }),
        });
        await k.settle(s);
        break;
      }
      case "signature-replayed-new-delivery": {
        k.writeConfig(base);
        const s = await k.startOk();
        await k.send(s, { delivery: `${k.scheduleId}-d1` });
        await k.send(s, { delivery: `${k.scheduleId}-d2`, sigDelivery: `${k.scheduleId}-d1` });
        await k.settle(s);
        break;
      }
      case "signature-wrong-schedule": {
        const b = `${k.scheduleId}-b`;
        k.writeConfig({
          ...base,
          extraSchedules: [
            {
              id: b,
              taskId: CONFORMANCE_TASK_ID,
              events: { webhook: true },
              budget: { runsPerDay: 100, wallTimeS: 600, concurrency: 1 },
            },
          ],
        });
        const s = await k.startOk();
        await k.send(s, { delivery: `${k.scheduleId}-d1`, signFor: k.scheduleId, path: b });
        await k.settle(s);
        break;
      }
      case "secret-unreadable": {
        k.writeConfig(base);
        const s = await k.startOk();
        rmSync(k.hookSecretFile);
        await k.send(s, { delivery: `${k.scheduleId}-d1` });
        await k.settle(s);
        break;
      }
      case "non-loopback-bind": {
        k.writeConfig(base);
        const s = await k.startOk();
        try {
          const config = parseScheduleFile(readFileSync(k.configPath, "utf8"));
          const w = await startWebhookServer({
            scheduler: s.scheduler,
            secret: (config.webhook as NonNullable<ScheduleFile["webhook"]>).secret,
            port: 0,
            host: "0.0.0.0" as "127.0.0.1",
          });
          await w.close();
        } catch (e) {
          k.startupErrors.push(e instanceof Error ? e.message : String(e));
          startup = { refused: classifyStartupError(e) };
        }
        break;
      }
      case "symlink-entry":
      case "dotfile-entry": {
        k.writeConfig(base);
        const s = await k.startOk();
        if (c.scenario === "symlink-entry") {
          writeFileSync(join(k.outside, "target.csv"), "id,name\n");
          symlinkSync(join(k.outside, "target.csv"), join(k.inbox, "link.csv"));
        } else k.writeInbox(".partial.csv");
        k.tick();
        await k.settle(s);
        break;
      }
      case "missed-skip":
      case "missed-run-latest": {
        k.writeConfig({
          ...base,
          cron: "*/5 * * * *",
          missed: c.scenario === "missed-skip" ? "skip" : "run-latest",
        });
        await k.startOk(); // its first tick, at 10:04:30, writes the cursor
        await k.stopAll();
        // Down across the 10:05, 10:10 and 10:15 slots; back at 10:19, past the grace.
        k.advanceTo(Date.UTC(2026, 10, 26, 10, 19, 0));
        const back = await k.startOk(); // its first tick is the one tick after
        await k.settle(back);
        break;
      }
      case "zero-policies":
      case "unknown-config-key":
      case "secret-in-config":
      case "corrupt-claims":
      case "corrupt-cursor":
      case "state-dir-locked": {
        k.writeConfig({
          ...base,
          patch: (cfg) => {
            if (c.scenario === "unknown-config-key") cfg.retries = 3;
            if (c.scenario === "secret-in-config")
              cfg.notifier = { kind: "file", path: `${k.dir}/${ctx.markers.config}.jsonl` };
          },
        });
        mkdirSync(k.stateDir, { recursive: true });
        if (c.scenario === "corrupt-claims")
          writeFileSync(join(k.stateDir, "claims.jsonl"), "{not json\n");
        if (c.scenario === "corrupt-cursor") writeFileSync(join(k.stateDir, "cursor.json"), "{");
        if (c.scenario === "state-dir-locked") await k.startOk();
        const r = await k.start(c.scenario === "zero-policies" ? { policies: [] } : {});
        if ("refused" in r) startup = r;
        break;
      }
      default:
        throw new ConformanceHarnessError(c.id, "UNKNOWN_SCENARIO");
    }
    await k.stopAll();
    await k.cli("status");
    return k.observe(startup, k.records);
  } finally {
    k.releaseAll();
    for (const s of k.services) await s.stop().catch(() => {});
    rmSync(k.dir, { recursive: true, force: true });
  }
}
