/**
 * The gated harness path for one trial (TIF-274 prerequisite; #470 F2, #471/#478 F2).
 *
 * The order is the contract, and each step fails closed:
 *
 *  1. Audit the launch plan (`auditAgentLaunch`): the agent's real argv and MCP servers. A
 *     failing audit ends the trial before anything is sealed or launched.
 *  2. Seal the trial in the vault: ground truth `gateGroundTruth(task)`, fixtures, oracle
 *     sources. The receipt stays in this function's memory.
 *  3. Build the gate bound to `{ runId, receipt }` (`createSealedGate`), and start the agent
 *     through the transport with the *same frozen plan object* that was audited. The agent
 *     may call the gate; before capture every call is `uncertain`, unless the trial opted
 *     into checkpointed mid-run capture (`captureCheckpoints`, #588), where an S3 call is
 *     decided from a checkpoint sealed for it. The trial's verdict is never a checkpoint's.
 *  4. When the transport reports the agent stopped, `markAgentStopped`, then capture the
 *     host copy of the persisted output (and evidence for audit).
 *  5. The harness's own check on the same gate: the trial's verdict, read only from the
 *     sealed capture.
 *
 * The transport is the only part that differs between the mock path and a live run. It must
 * not resolve `runAgent` until the agent process (and its MCP servers) have exited: the vault
 * records the harness's word that the agent stopped (see verdict-integrity.md §2.3).
 */

import { HANDOFF_SERVER_CLASS } from "../handoff/agent-server.ts";
import { assertNoOperatorReach } from "../handoff/operator-server.ts";
import type { HandoffLog } from "../handoff/protocol.ts";
import type { LaunchAudit } from "../integrity/launch.ts";
import { type AgentLaunchPlan, auditAgentLaunch } from "../integrity/launch.ts";
import type {
  CaptureInput,
  IntegrityViolation,
  SealReceipt,
  VerdictVault,
} from "../integrity/vault.ts";
import { currentAnchor } from "../watch/timeline.ts";
import type { GateResult } from "./api.ts";
import type { Gate, GateConfig, TaskRegistry } from "./gate.ts";
import { GATE_TOOL, SERVER_NAME } from "./mcp-server.ts";
import {
  type GatedPolicyRecord,
  type GatedTrialPolicy,
  GatedTrialPolicyError,
  guardBoundTo,
  readGatedPolicy,
} from "./policy-record.ts";
import {
  CheckpointControl,
  type CheckpointCopy,
  type CheckpointEvent,
  type CheckpointMode,
  createSealedGate,
  gateGroundTruth,
} from "./sealed.ts";

export {
  GATED_POLICY_REFUSALS,
  type GatedPolicyEntry,
  type GatedPolicyRead,
  type GatedPolicyRecord,
  type GatedPolicyRefusal,
  type GatedTrialPolicy,
  GatedTrialPolicyError,
  readGatedPolicy,
} from "./policy-record.ts";

/** The gate's MCP tool, classified for the surface audit. */
export const GATE_SERVER_CLASS = {
  [SERVER_NAME]: {
    [GATE_TOOL]: { reach: "gate", note: "TIF-265 verdict tool: takes a task id and run id only" },
  },
} as const;

export interface GatedTrialTransport {
  /**
   * Start the agent with exactly `plan` (the object that was audited) and give it `gate` as
   * its `myco-gate` server. Write `mcpConfigJson(plan)` to `plan.mcpConfigPath` first (the
   * audit pinned the argv's one `--mcp-config` to that path, but does not read the file).
   * Resolve only after the agent process and its servers exited.
   */
  runAgent(plan: AgentLaunchPlan, gate: Gate): Promise<void>;
  /**
   * After the agent stopped: host copies of what the oracle reads, as
   * `persisted/<task stateFile>`, plus any evidence kept for audit (`result.json`, …).
   */
  captureAfterStop(): Promise<CaptureInput>;
  /**
   * #588 (demo spec §1.4), asked for only on a trial run with `captureCheckpoints`: while the
   * agent runs, a host copy of `persisted/<task stateFile>` made the same way as
   * `captureAfterStop()`; `{ kind: "missing" }` when the file does not exist yet. A transport
   * that is not isolated (`linux-plain`) returns `{ kind: "refused" }`; one without this
   * method is treated the same way. A failed copy rejects.
   */
  captureCheckpoint?(): Promise<CheckpointCopy>;
}

/** The most checkpoints a trial may ask for: the spec's proposed budget (§8 question 5 (a)). */
export const MAX_CHECKPOINTS_PER_TRIAL = 4;

export interface GatedTrialOptions {
  readonly vault: VerdictVault;
  readonly runId: string;
  readonly taskId: string;
  readonly tasks: TaskRegistry;
  readonly plan: AgentLaunchPlan;
  readonly transport: GatedTrialTransport;
  readonly fixtures?: Readonly<Record<string, Uint8Array>>;
  /** Absolute host paths of the oracle's source files, hashed at seal time. */
  readonly oracleSources: readonly string[];
  readonly onDecision?: GateConfig["onDecision"];
  readonly onDiagnostic?: GateConfig["onDiagnostic"];
  readonly onIntegrity?: (violations: readonly IntegrityViolation[]) => void;
  /**
   * Agent-safe corrections (M2 scope add B), off when absent. The outcome's `corrections`
   * records the setting so the arm row can (`src/benchmark/gated-rows.ts`), and R1 evidence
   * refuses a row recorded "on" (`correctionsOnError`, `src/benchmark/check.ts`). This
   * function has no notion of an evidence run, so the ledger check is the enforcement point.
   */
  readonly corrections?: GateConfig["corrections"];
  /**
   * Capability track N: the trial's handoff broker. When present, the launch plan may start the
   * `myco-handoff` MCP server (its two tools are classified `agent-local` by
   * `HANDOFF_SERVER_CLASS`); when absent, a plan with the server fails the audit closed. Only
   * that one server class is added: this is not a general way to widen the audit. The broker
   * must be bound to this trial's `{ runId, taskId }`. Once the agent stopped, this function
   * closes the broker (a still-pending handoff is recorded `cancelled`) and puts its log on the
   * `decided` outcome as `handoffs`, so the run record's field comes from the broker, never
   * from a caller remembering to write it. The handoff never reaches the gate, the vault or the
   * verdict (docs/handoff/security.md §4).
   */
  readonly handoff?: GatedTrialHandoff;
  /**
   * #588: checkpointed mid-run capture (demo spec §1.4), off when absent. On, an S3 gate call
   * made while the agent runs is decided from a checkpoint sealed for it, at most `max`
   * (1..`MAX_CHECKPOINTS_PER_TRIAL`) per trial, one at a time. The trial's verdict is still the
   * harness's check on the final capture. The outcome records `captureCheckpoints`, and every
   * R1 and A/B evidence check refuses a trial recorded "on" (`checkpointsOnError`,
   * `src/benchmark/check.ts`), as it refuses corrections.
   */
  readonly captureCheckpoints?: { readonly max: number };
  /** #588, operator-only: which case each mid-run call of an opted-in trial was. */
  readonly onCheckpoint?: (event: CheckpointEvent) => void;
  /**
   * Capability track O (#600): the trial's host policy guard (`PolicyGuard` from `startPolicy`
   * satisfies it). It must be bound to this trial's `{ runId, taskId }`: a guard of another
   * trial is refused before anything is sealed. Once the gate has decided, this function reads
   * the guard's decision log once, checks it (`readGatedPolicy`: bound to this trial, closed
   * values only, bounded, consistent) and puts the checked copy on the `decided` outcome as
   * `policy`, so the run record's field comes from the guard, never from a caller remembering
   * to write it. A refused guard or log throws `GatedTrialPolicyError` with its code, never a
   * raw error and never the value. The guard is never passed to the gate, the vault or the
   * agent, and its log is read only after the agent stopped and the gate decided: it cannot
   * change the verdict. Structural on purpose: the gate never imports the policy engine
   * (`test/policy/boundary.test.ts`).
   */
  readonly policy?: GatedTrialPolicy;
}

/** The handoff side of one gated trial (track N). `HandoffBroker` satisfies `broker`. */
export interface GatedTrialHandoff {
  readonly broker: {
    readonly runId: string;
    readonly taskId: string;
    log(): HandoffLog;
    close(): void;
  };
  /**
   * The operator connection (file path and token). When given, the launch plan is refused
   * before anything is sealed if it names the file or carries the token
   * (`assertNoOperatorReach`, docs/handoff/security.md §2).
   */
  readonly operatorConnection?: { readonly path: string; readonly token: string };
}

export type GatedTrialOutcome =
  | { readonly status: "refused"; readonly audit: LaunchAudit }
  | {
      readonly status: "decided";
      readonly audit: LaunchAudit;
      readonly receipt: SealReceipt;
      /**
       * The harness's own check after the agent stopped, as the operator's decision log has
       * it (the oracle's and the reader's reasons; H-16, #1045). The agent never sees it.
       * When that decision could not be logged (`onDecision` threw), it is the gate's returned
       * result instead: the oracle's codes plus AUDIT_FAILED, verdict `uncertain`, not
       * accepted, with code-keyed reasons. Never an earlier mid-run decision, and never the
       * unlogged decision itself.
       */
      readonly result: GateResult;
      /** Whether the gate had corrections on for this trial's task. */
      readonly corrections: "on" | "off";
      /** #588: whether this trial ran with checkpointed mid-run capture. */
      readonly captureCheckpoints: "on" | "off";
      /** Track N: the broker's log, present exactly when the trial ran with `handoff`. */
      readonly handoffs?: HandoffLog;
      /** Track O (#600): the guard's decision log, present exactly when the trial ran with `policy`. */
      readonly policy?: GatedPolicyRecord;
    };

function frozenPlan(plan: AgentLaunchPlan): AgentLaunchPlan {
  const servers: Record<string, AgentLaunchPlan["mcpServers"][string]> = {};
  for (const [name, server] of Object.entries(plan.mcpServers))
    servers[name] = Object.freeze({
      command: server.command,
      args: Object.freeze([...server.args]),
      env: Object.freeze({ ...server.env }),
    });
  return Object.freeze({
    argv: Object.freeze([...plan.argv]),
    mcpServers: Object.freeze(servers),
    mcpConfigPath: plan.mcpConfigPath,
  });
}

export async function runGatedTrial(opts: GatedTrialOptions): Promise<GatedTrialOutcome> {
  const task = opts.tasks.get(opts.taskId);
  if (!task)
    throw new Error(
      `invalid gate assignment: task ${JSON.stringify(opts.taskId)} is not in the registry`,
    );
  // #588: a malformed or over-budget setting is refused before anything is sealed.
  let checkpointMax: number | undefined;
  if (opts.captureCheckpoints !== undefined) {
    const max: unknown = opts.captureCheckpoints?.max;
    if (
      typeof max !== "number" ||
      !Number.isInteger(max) ||
      max < 1 ||
      max > MAX_CHECKPOINTS_PER_TRIAL
    )
      throw new Error(
        `invalid captureCheckpoints: max must be an integer from 1 to ${MAX_CHECKPOINTS_PER_TRIAL}`,
      );
    checkpointMax = max;
  }
  // One copy, audited and launched: a caller mutating its plan afterwards changes neither.
  const plan = frozenPlan(opts.plan);
  const handoff = opts.handoff;
  if (handoff) {
    if (handoff.broker.runId !== opts.runId || handoff.broker.taskId !== task.id)
      throw new Error("invalid handoff broker: it is bound to a different trial");
    if (handoff.operatorConnection)
      assertNoOperatorReach(
        plan,
        handoff.operatorConnection.path,
        handoff.operatorConnection.token,
      );
  }
  // Track O: a guard of another trial is refused before anything is sealed or launched, so
  // this run can never carry another run's decisions.
  if (opts.policy && !guardBoundTo(opts.policy, { runId: opts.runId, taskId: task.id }))
    throw new GatedTrialPolicyError("POLICY_GUARD_WRONG_TRIAL");
  const audit = auditAgentLaunch(plan, {
    runId: opts.runId,
    extraServers:
      handoff !== undefined ? { ...GATE_SERVER_CLASS, ...HANDOFF_SERVER_CLASS } : GATE_SERVER_CLASS,
  });
  if (!audit.ok) return { status: "refused", audit };

  const receipt = opts.vault.seal(opts.runId, {
    groundTruth: gateGroundTruth(task),
    fixtures: opts.fixtures ?? {},
    oracle: { id: `${task.family.id}@${task.family.version}`, sourceFiles: opts.oracleSources },
  });
  // The operator's copy of the latest logged decision (the agent's copy has code-keyed reasons).
  let lastDecision: GateResult | undefined;
  // #588: off (absent) builds the gate exactly as before; on adds the checkpoint mode and
  // keeps the trial's own decision log in memory (the line `myco-gate --audit` writes), so a
  // checkpoint's `logBefore` is known without reading the log back.
  const control = new CheckpointControl();
  let onDecision = opts.onDecision;
  let checkpoints: CheckpointMode | undefined;
  if (checkpointMax !== undefined) {
    const log: Buffer[] = [];
    const callerOnDecision = opts.onDecision;
    onDecision = async (result) => {
      await callerOnDecision?.(result);
      log.push(Buffer.from(`${JSON.stringify(result)}\n`, "utf8"));
    };
    const transport = opts.transport;
    checkpoints = {
      max: checkpointMax,
      control,
      capture: () =>
        transport.captureCheckpoint
          ? transport.captureCheckpoint()
          : Promise.resolve({ kind: "refused" } as const),
      logBefore: () => currentAnchor(Buffer.concat(log)),
      ...(opts.onCheckpoint ? { onCheckpoint: opts.onCheckpoint } : {}),
    };
  }
  const gate = createSealedGate({
    tasks: opts.tasks,
    vault: opts.vault,
    binding: { runId: opts.runId, receipt },
    taskId: task.id,
    // Recorded only once the log write (and #588's in-memory line) has succeeded: a decision
    // that was not logged never becomes the trial's result.
    onDecision: async (decided: GateResult) => {
      await onDecision?.(decided);
      lastDecision = decided;
    },
    ...(checkpoints ? { checkpoints } : {}),
    ...(opts.onDiagnostic ? { onDiagnostic: opts.onDiagnostic } : {}),
    ...(opts.onIntegrity ? { onIntegrity: opts.onIntegrity } : {}),
    ...(opts.corrections ? { corrections: opts.corrections } : {}),
  });

  // A transport that rejects has not shown the agent stopped: no stop marker, no capture,
  // so the trial has no verdict (the vault stays at seal, and any later check is uncertain).
  try {
    await opts.transport.runAgent(plan, gate);
  } finally {
    // The agent stopped (or the transport failed): no handoff stays open past the attempt.
    handoff?.broker.close();
    // #588: no checkpoint starts from here on, and one still being taken settles first.
    await control.stop();
  }
  opts.vault.markAgentStopped(opts.runId);
  opts.vault.capture(opts.runId, await opts.transport.captureAfterStop());
  // The agent has stopped: this check is the harness's, so the record keeps the operator's
  // copy. A decision that was not logged has no operator copy: the returned one stands.
  lastDecision = undefined;
  const checked = await gate.check({ taskId: task.id, runId: opts.runId });
  const result = lastDecision ?? checked;
  const corrections = opts.corrections?.families.includes(task.family.id) ? "on" : "off";
  // Track O: read only now, after the agent stopped and the gate decided, and checked before
  // it reaches the run record. A refused log is a coded harness fault, never a raw throw.
  let policy: GatedPolicyRecord | undefined;
  if (opts.policy) {
    const read = readGatedPolicy(opts.policy, { runId: opts.runId, taskId: task.id });
    if (!read.ok) throw new GatedTrialPolicyError(read.code);
    policy = read.record;
  }
  return {
    status: "decided",
    audit,
    receipt,
    result,
    corrections,
    captureCheckpoints: checkpointMax === undefined ? "off" : "on",
    ...(handoff ? { handoffs: handoff.broker.log() } : {}),
    ...(policy ? { policy } : {}),
  };
}
