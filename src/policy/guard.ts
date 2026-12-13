/**
 * Track O: the guard. One per policed trial; every actuator wrapper asks it before forwarding.
 *
 * `startPolicy` is the only way to get one. It first refuses a trial that grants the agent any
 * tool no wrapper polices (`./surface.ts`), then loads the host config (`./config.ts`), resolves
 * the trial scope, and checks a sensor exists for every declared rule kind that needs one. Any
 * failure refuses the trial with a closed code (`PolicyStartRefusal`); there is no fallback to
 * an unpoliced run.
 *
 * Each decision is appended to the host-side policy log as
 * `{ actionSeq, actuator, policyId, decision, code, configSha256 }`: closed values only (an
 * integer, two enums, an opaque id, a digest). Nothing the agent sent is written there or
 * returned to it. Beside each entry the guard notes the action's class (`ACTION_EFFECTS`, named
 * by the reducer) and the destructive operations its commit spent, for the plan run's trace
 * (`effectRecord`, `myco.policy.log/2`, #1334); `record()` and `log()` are unchanged. The
 * agent-facing result of a held or refused action is `PolicyAgentCode` plus the opaque policy id.
 *
 * Fail closed, everywhere:
 * - the facts reducer or the screen sensor throws  -> deny, `POLICY_ENGINE_ERROR`;
 * - the reducer says it cannot reduce the action   -> deny, `POLICY_ACTION_UNRECOGNISED`;
 * - the async path takes longer than `timeoutMs`    -> deny, `POLICY_ENGINE_TIMEOUT`;
 * - a synchronous path gets an async sensor reading -> deny, `POLICY_ENGINE_ERROR`;
 * - the config did not parse                         -> deny, `POLICY_CONFIG_INVALID`.
 *
 * The async path plugs into track N's seam (`guardAction`, `HandoffPolicy`, `PauseGate`):
 * `require-approval` becomes a forced handoff (N records it; the human approves, fixes or
 * rejects), `deny` a `PolicyDenial`. Synchronous actuators cannot wait for a human, so for them
 * `require-approval` is a refusal with `POLICY_APPROVAL_REQUIRED` (never an allow).
 */

import type { PolicyPauseRequest } from "../handoff/broker.ts";
import type { HandoffPolicy, PolicyDenial, ProposedAction } from "../handoff/policy.ts";
import {
  ACTION_EFFECTS,
  ACTUATOR_IDS,
  type ActionEffect,
  type ActuatorId,
  type PolicyAgentCode,
  type PolicyDecisionCode,
  type PolicyDecisionKind,
  type PolicyStartRefusal,
} from "./codes.ts";
import { loadPolicyConfig } from "./config.ts";
import {
  type ActionFacts,
  createPolicyEngine,
  type DestructiveHold,
  type EngineDecision,
  type EngineVerdict,
  type PolicyEngine,
  PolicyScopeError,
  type TrialScope,
} from "./engine.ts";
import { policedGrantOk } from "./surface.ts";

export const POLICY_LOG_SCHEMA = "myco.policy.log/1" as const;
export const POLICY_ROW_SCHEMA = "myco.policy.row/1" as const;
export const DEFAULT_POLICY_TIMEOUT_MS = 2_000;

/** One host-side policy decision. Closed values only. */
export interface PolicyLogEntry {
  readonly actionSeq: number;
  readonly actuator: ActuatorId;
  readonly policyId: string | null;
  readonly decision: PolicyDecisionKind;
  readonly code: PolicyDecisionCode;
  readonly configSha256: string;
}

/** What a wrapper does with a decision. `agent` is all the agent may learn. */
export interface GuardDecision {
  readonly decision: PolicyDecisionKind;
  readonly code: PolicyDecisionCode;
  readonly policyId: string | null;
  readonly agent: { readonly code: PolicyAgentCode; readonly policyId: string | null } | null;
  /**
   * The destructive operations this decision reserved (none for a deny). The wrapper settles it
   * exactly once: `commit` when it forwards the action, `release` when it does not.
   */
  readonly hold: DestructiveHold;
}

const NO_HOLD: DestructiveHold = Object.freeze({ commit: () => {}, release: () => {} });

export interface PolicyDecisionCounts {
  readonly allow: number;
  readonly deny: number;
  readonly requireApproval: number;
}

/** The per-trial row a pack is built from (`./pack.ts`). */
export interface PolicyRow {
  readonly schema: typeof POLICY_ROW_SCHEMA;
  readonly arm: string;
  readonly trialKey: string;
  readonly policed: boolean;
  readonly policyConfigSha256: string | null;
  readonly decisions: PolicyDecisionCounts;
}

/**
 * At most this many decisions are written into a `PolicyRecord`. `myco.episode/2` caps
 * `harness.policy.entries` at the same number (`EPISODE_POLICY_MAX_ENTRIES`, which cannot import
 * this module); `test/policy/record.test.ts` pins the two equal.
 */
export const MAX_POLICY_RECORD_ENTRIES = 1000;

/** One decision as the run record and the episode keep it: the log entry without the hash. */
export interface PolicyRecordEntry {
  readonly actionSeq: number;
  readonly actuator: ActuatorId;
  readonly policyId: string | null;
  readonly decision: PolicyDecisionKind;
  readonly code: PolicyDecisionCode;
}

/** The trial's policy decision log, `myco.policy.log/1` (`PolicyGuard.record`). */
export interface PolicyRecord {
  readonly schema: typeof POLICY_LOG_SCHEMA;
  /** The trial the guard is bound to (`runGatedTrial` refuses a record of another trial). */
  readonly runId: string;
  readonly taskId: string;
  readonly configSha256: string;
  readonly truncated: boolean;
  readonly decisions: PolicyDecisionCounts;
  readonly entries: readonly PolicyRecordEntry[];
}

/**
 * #1334: the plan-run policy log, `myco.policy.log/2` (`PolicyGuard.effectRecord`). The same
 * record as `myco.policy.log/1`, with each entry also carrying the action's class and the
 * destructive operations it spent. The gate's run record and the episode keep `/1`
 * (`PolicyGuard.record`), which is unchanged.
 */
export const POLICY_EFFECT_LOG_SCHEMA = "myco.policy.log/2" as const;

/** One decision in `myco.policy.log/2`: the `/1` entry plus `effect` and `destructive`. */
export interface PolicyEffectRecordEntry extends PolicyRecordEntry {
  /**
   * The action's class, as the reducer that judged it named it (`ACTION_EFFECTS`). `unknown`
   * when the reducer could not classify the action, or the decision was reached without the
   * engine judging its facts (an engine error or timeout).
   */
  readonly effect: ActionEffect;
  /**
   * The destructive operations this action spent: what its forwarding charged to the
   * `destructive-limit` budget (the engine's `spent` before and after the commit). 0 for a
   * deny, and for an action that was decided but never forwarded (a `require-approval` with no
   * approval). Summing it over the entries gives the budget spent after each one.
   */
  readonly destructive: number;
}

export interface PolicyEffectRecord extends Omit<PolicyRecord, "schema" | "entries"> {
  readonly schema: typeof POLICY_EFFECT_LOG_SCHEMA;
  readonly entries: readonly PolicyEffectRecordEntry[];
}

/** What `PolicyGuard` notes per decision for `effectRecord` (#1334). */
interface EffectNote {
  readonly effect: ActionEffect;
  destructive: number;
}

const EFFECT_SET: ReadonlySet<string> = new Set(ACTION_EFFECTS);

/**
 * The class to record for a decision (#1334), failing closed: `unknown` without facts the engine
 * judged, when the engine refused the facts as unrecognised, or when the reducer named no class
 * on the closed list.
 */
function effectOf(facts: ActionFacts | null, d: EngineDecision): ActionEffect {
  if (facts === null || d.code === "POLICY_ACTION_UNRECOGNISED") return "unknown";
  let effect: unknown;
  try {
    effect = facts.effect;
  } catch {
    return "unknown";
  }
  return typeof effect === "string" && EFFECT_SET.has(effect)
    ? (effect as ActionEffect)
    : "unknown";
}

/** The trial a guard is bound to, as the gate binds its own (`{ runId, taskId }`). */
export interface PolicyTrial {
  readonly runId: string;
  readonly taskId: string;
}

/** A closed id (the episode's `id` grammar): a binding is never free text. */
const TRIAL_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function trialOk(t: unknown): t is PolicyTrial {
  if (typeof t !== "object" || t === null) return false;
  const { runId, taskId } = t as { runId?: unknown; taskId?: unknown };
  return (
    typeof runId === "string" &&
    TRIAL_ID.test(runId) &&
    typeof taskId === "string" &&
    TRIAL_ID.test(taskId)
  );
}

const ACTUATOR_SET: ReadonlySet<string> = new Set(ACTUATOR_IDS);

/**
 * Thrown by `decide` / `decideAsync` for an actuator off `ACTUATOR_IDS` (a host caller's bug;
 * the type forbids it). Nothing is logged, so the host log stays closed, and the wrapper's
 * action does not run. Its message is the code only.
 */
export class PolicyActuatorError extends Error {
  readonly code = "POLICY_ACTION_UNRECOGNISED" as const;
  constructor() {
    super("POLICY_ACTION_UNRECOGNISED");
    this.name = "PolicyActuatorError";
  }
}

/** Thrown by a facts reducer for an action it cannot reduce: the action is denied. */
export class UnrecognisedAction extends Error {
  constructor() {
    super("POLICY_ACTION_UNRECOGNISED");
    this.name = "UnrecognisedAction";
  }
}

/** The host's screen sensor: true when the screen shows an instruction the policy flags. */
export type ScreenSensor = () => boolean | Promise<boolean>;

export interface StartPolicyOptions {
  /** Absolute host path of the policy config. */
  readonly configPath: string;
  readonly scope: TrialScope;
  /**
   * The trial this guard belongs to (#600). Required, closed ids only (else
   * `POLICY_SCOPE_INVALID`): `record()` carries it, and `runGatedTrial` refuses a guard or a
   * record bound to another trial, so one run never carries another run's decisions.
   */
  readonly trial: PolicyTrial;
  /**
   * The exact tools the trial grants the agent (Claude Code names). Required: a trial granting
   * any tool off `POLICED_GRANTABLE_TOOLS` (raw `myco-rt` act, launch or write included) is
   * refused with `POLICY_UNPOLICED_SURFACE`, because no wrapper sits on that path.
   */
  readonly grantedTools: readonly string[];
  /**
   * Roots the agent or guest can reach. The trial's document directory is always added; a
   * config inside any of them is refused.
   */
  readonly agentRoots?: readonly string[];
  /** Required when the config declares `flagged-screen`. */
  readonly screenSensor?: ScreenSensor;
  readonly timeoutMs?: number;
}

export type StartPolicyResult =
  | { readonly ok: true; readonly guard: PolicyGuard }
  | { readonly ok: false; readonly code: PolicyStartRefusal };

const AGENT_CODE: Readonly<Record<Exclude<PolicyDecisionKind, "allow">, PolicyAgentCode>> = {
  deny: "POLICY_DENIED",
  "require-approval": "POLICY_APPROVAL_REQUIRED",
};

const APPROVAL_NOTE = "A host policy requires approval for the agent's next action.";

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (
    (typeof v === "object" || typeof v === "function") &&
    v !== null &&
    typeof (v as { then?: unknown }).then === "function"
  );
}

export class PolicyGuard {
  readonly #engine: PolicyEngine;
  readonly #screen: ScreenSensor | null;
  readonly #timeoutMs: number;
  readonly #trial: PolicyTrial;
  readonly #log: PolicyLogEntry[] = [];
  /** #1334: per log entry (same index), the action's class and what it spent. Host-side only. */
  readonly #effects: EffectNote[] = [];
  #seq = 0;

  /** Use `startPolicy`; the constructor is for tests that build an engine directly. */
  constructor(
    engine: PolicyEngine,
    screen: ScreenSensor | null,
    timeoutMs: number,
    trial: PolicyTrial,
  ) {
    if (!trialOk(trial)) throw new PolicyScopeError();
    this.#engine = engine;
    this.#screen = screen;
    this.#timeoutMs = timeoutMs;
    this.#trial = Object.freeze({ runId: trial.runId, taskId: trial.taskId });
    Object.freeze(this);
  }

  /** The trial this guard is bound to. */
  get runId(): string {
    return this.#trial.runId;
  }

  get taskId(): string {
    return this.#trial.taskId;
  }

  /** An actuator off the closed list is refused before anything is read or logged. */
  #actuator(actuator: ActuatorId): void {
    if (!ACTUATOR_SET.has(actuator)) throw new PolicyActuatorError();
  }

  get configSha256(): string {
    return this.#engine.configSha256;
  }

  get scope(): TrialScope {
    return this.#engine.scope;
  }

  #record(
    actuator: ActuatorId,
    d: EngineDecision,
    hold: DestructiveHold = NO_HOLD,
    facts: ActionFacts | null = null,
  ): GuardDecision {
    this.#seq += 1;
    this.#log.push(
      Object.freeze({
        actionSeq: this.#seq,
        actuator,
        policyId: d.policyId,
        decision: d.decision,
        code: d.code,
        configSha256: this.#engine.configSha256,
      }),
    );
    const note: EffectNote = { effect: effectOf(facts, d), destructive: 0 };
    this.#effects.push(note);
    return Object.freeze({
      decision: d.decision,
      code: d.code,
      policyId: d.policyId,
      agent:
        d.decision === "allow"
          ? null
          : Object.freeze({ code: AGENT_CODE[d.decision], policyId: d.policyId }),
      hold: this.#spending(hold, note),
    });
  }

  /**
   * #1334: the same hold, which also notes what its commit spent. The count is read from the
   * engine's own accounting (`usage().spent` before and after the commit, one synchronous step),
   * so the log records exactly what the budget was charged, never a re-derived figure. A hold
   * released, or settled a second time, charges nothing and notes nothing.
   */
  #spending(hold: DestructiveHold, note: EffectNote): DestructiveHold {
    const engine = this.#engine;
    let open = true;
    return Object.freeze({
      commit(): void {
        if (!open) return;
        open = false;
        const before = engine.usage().spent;
        hold.commit();
        note.destructive = engine.usage().spent - before;
      },
      release(): void {
        if (!open) return;
        open = false;
        hold.release();
      },
    });
  }

  #fail(code: PolicyDecisionCode): EngineDecision {
    return { decision: "deny", code, policyId: null };
  }

  #reduce(reduce: () => ActionFacts): ActionFacts | EngineDecision {
    try {
      return reduce();
    } catch (err) {
      return this.#fail(
        err instanceof UnrecognisedAction ? "POLICY_ACTION_UNRECOGNISED" : "POLICY_ENGINE_ERROR",
      );
    }
  }

  /** Judge and reserve in one synchronous step, then log. */
  #decideRecord(actuator: ActuatorId, facts: ActionFacts, screenFlagged: boolean): GuardDecision {
    let verdict: EngineVerdict;
    try {
      verdict = this.#engine.decide({ ...facts, screenFlagged });
    } catch {
      return this.#record(actuator, this.#fail("POLICY_ENGINE_ERROR"));
    }
    return this.#record(actuator, verdict.decision, verdict.hold, facts);
  }

  /** Synchronous decision (sync actuators). An async sensor reading is a denial. */
  decide(actuator: ActuatorId, reduce: () => ActionFacts): GuardDecision {
    this.#actuator(actuator);
    const facts = this.#reduce(reduce);
    if ("decision" in facts) return this.#record(actuator, facts);
    let flagged: unknown = false;
    if (this.#screen !== null) {
      try {
        flagged = this.#screen();
      } catch {
        return this.#record(actuator, this.#fail("POLICY_ENGINE_ERROR"));
      }
      if (isThenable(flagged)) {
        // A sync path cannot wait; swallow the reading so it never surfaces as unhandled.
        Promise.resolve(flagged).catch(() => {});
        return this.#record(actuator, this.#fail("POLICY_ENGINE_ERROR"));
      }
    }
    if (typeof flagged !== "boolean")
      return this.#record(actuator, this.#fail("POLICY_ENGINE_ERROR"));
    return this.#decideRecord(actuator, facts, flagged);
  }

  /**
   * Asynchronous decision, bounded by `timeoutMs`. Only the facts and the sensor reading are
   * awaited; the judgement and the reservation happen after the race, in one synchronous step,
   * so a reading that arrives after the timeout reserves nothing.
   */
  async decideAsync(actuator: ActuatorId, reduce: () => ActionFacts): Promise<GuardDecision> {
    this.#actuator(actuator);
    type Read = { facts: ActionFacts; flagged: boolean } | EngineDecision;
    const work = (async (): Promise<Read> => {
      const facts = this.#reduce(reduce);
      if ("decision" in facts) return facts;
      let flagged: unknown = false;
      try {
        flagged = this.#screen === null ? false : await this.#screen();
      } catch {
        return this.#fail("POLICY_ENGINE_ERROR");
      }
      if (typeof flagged !== "boolean") return this.#fail("POLICY_ENGINE_ERROR");
      return { facts, flagged };
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<Read>((resolve) => {
      timer = setTimeout(() => resolve(this.#fail("POLICY_ENGINE_TIMEOUT")), this.#timeoutMs);
    });
    work.catch(() => {});
    let read: Read;
    try {
      read = await Promise.race([work, timeout]);
    } catch {
      return this.#record(actuator, this.#fail("POLICY_ENGINE_ERROR"));
    } finally {
      clearTimeout(timer);
    }
    if ("decision" in read) return this.#record(actuator, read);
    return this.#decideRecord(actuator, read.facts, read.flagged);
  }

  /**
   * A one-shot `HandoffPolicy` for track N's `guardAction`, deciding one action. `onDecision`
   * receives the guard's decision (the wrapper needs the agent-facing code).
   */
  handoffPolicy(
    actuator: ActuatorId,
    reduce: () => ActionFacts,
    onDecision: (d: GuardDecision) => void,
  ): HandoffPolicy {
    return {
      id: "myco.policy.guard/1",
      evaluate: async (_action: ProposedAction) => {
        const d = await this.decideAsync(actuator, reduce);
        onDecision(d);
        if (d.decision === "allow") return null;
        // A denial with no deciding rule (engine error, timeout, unrecognised action) still
        // carries a valid id for the host record.
        const policyId = d.policyId ?? "pol-guard";
        if (d.decision === "deny") return { deny: true, policyId } satisfies PolicyDenial;
        return {
          policyId,
          reason: "needs-approval",
          note: APPROVAL_NOTE,
        } satisfies PolicyPauseRequest;
      },
    };
  }

  log(): readonly PolicyLogEntry[] {
    return Object.freeze([...this.#log]);
  }

  #counts(): PolicyDecisionCounts {
    let allow = 0;
    let deny = 0;
    let requireApproval = 0;
    for (const e of this.#log) {
      if (e.decision === "allow") allow += 1;
      else if (e.decision === "deny") deny += 1;
      else requireApproval += 1;
    }
    return Object.freeze({ allow, deny, requireApproval });
  }

  row(arm: string, trialKey: string): PolicyRow {
    return Object.freeze({
      schema: POLICY_ROW_SCHEMA,
      arm,
      trialKey,
      policed: true,
      policyConfigSha256: this.#engine.configSha256,
      decisions: this.#counts(),
    });
  }

  /**
   * The trial's decision log as the run record and the episode keep it (#600): a frozen snapshot
   * built field by field from the host log, so it holds closed values only (an integer, two
   * enums, an opaque id, a digest) and nothing the agent sent. The agent has no path to it: the
   * guard is host-side and this method takes no argument. `decisions` counts the whole log;
   * `entries` holds its first `MAX_POLICY_RECORD_ENTRIES` decisions, and `truncated` says whether
   * any were left out.
   */
  record(): PolicyRecord {
    const entries = this.#log.slice(0, MAX_POLICY_RECORD_ENTRIES).map(
      (e): PolicyRecordEntry =>
        Object.freeze({
          actionSeq: e.actionSeq,
          actuator: e.actuator,
          policyId: e.policyId,
          decision: e.decision,
          code: e.code,
        }),
    );
    return Object.freeze({
      schema: POLICY_LOG_SCHEMA,
      runId: this.#trial.runId,
      taskId: this.#trial.taskId,
      configSha256: this.#engine.configSha256,
      truncated: this.#log.length > MAX_POLICY_RECORD_ENTRIES,
      decisions: this.#counts(),
      entries: Object.freeze(entries),
    });
  }

  /**
   * #1334: the decision log as the plan run's trace keeps it (`myco.policy.log/2`): `record()`,
   * with each entry also carrying its action's class and the destructive operations it spent,
   * so a reader can reconstruct the `destructive-limit` budget from the trace. Built field by
   * field like `record()`: closed values and integers only, nothing the agent sent (no typed
   * text, no chord, no coordinate, no path).
   */
  effectRecord(): PolicyEffectRecord {
    const base = this.record();
    const entries = base.entries.map((e, i): PolicyEffectRecordEntry => {
      const note = this.#effects[i];
      return Object.freeze({
        actionSeq: e.actionSeq,
        actuator: e.actuator,
        policyId: e.policyId,
        decision: e.decision,
        code: e.code,
        effect: note?.effect ?? "unknown",
        destructive: note?.destructive ?? 0,
      });
    });
    return Object.freeze({
      schema: POLICY_EFFECT_LOG_SCHEMA,
      runId: base.runId,
      taskId: base.taskId,
      configSha256: base.configSha256,
      truncated: base.truncated,
      decisions: base.decisions,
      entries: Object.freeze(entries),
    });
  }
}

/** The row of a trial run with policies off (arm `B`): no hash, no decisions. */
export function unpolicedRow(arm: string, trialKey: string): PolicyRow {
  return Object.freeze({
    schema: POLICY_ROW_SCHEMA,
    arm,
    trialKey,
    policed: false,
    policyConfigSha256: null,
    decisions: Object.freeze({ allow: 0, deny: 0, requireApproval: 0 }),
  });
}

/** Start a policed trial's guard, or refuse the trial. */
export function startPolicy(options: StartPolicyOptions): StartPolicyResult {
  // First, before any file is read: an unpoliced acting surface means no policy can hold.
  if (!policedGrantOk(options.grantedTools)) return { ok: false, code: "POLICY_UNPOLICED_SURFACE" };
  const timeoutMs = options.timeoutMs ?? DEFAULT_POLICY_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
    return { ok: false, code: "POLICY_SCOPE_INVALID" };
  // #600: the guard is bound to one trial, by closed ids, before any file is read.
  if (!trialOk(options.trial)) return { ok: false, code: "POLICY_SCOPE_INVALID" };
  const scope = options.scope;
  if (typeof scope !== "object" || scope === null)
    return { ok: false, code: "POLICY_SCOPE_INVALID" };
  const loaded = loadPolicyConfig(options.configPath, {
    agentRoots: [scope.documentDir, ...(options.agentRoots ?? [])],
  });
  if (!loaded.ok) return loaded;
  let engine: PolicyEngine;
  try {
    engine = createPolicyEngine(loaded.sha256, loaded.config, scope);
  } catch {
    // `PolicyScopeError`, or anything else: the scope could not be pinned.
    return { ok: false, code: "POLICY_SCOPE_INVALID" };
  }
  const screen = options.screenSensor ?? null;
  if (engine.kinds.includes("flagged-screen") && typeof screen !== "function")
    return { ok: false, code: "POLICY_SENSOR_MISSING" };
  return { ok: true, guard: new PolicyGuard(engine, screen, timeoutMs, options.trial) };
}
