/**
 * The gate on TIF-266's verdict vault (TIF-274 prerequisite; #470 follow-up F2, #471/#478
 * follow-up F2).
 *
 * A gated run's gate reads persisted state from exactly one place: the sealed host capture
 * of the one trial it is bound to. `createSealedGate` builds a TIF-265 gate whose
 * assignment run id IS the binding's run id and whose reader is `sealedEvidenceReader`, so:
 *
 * - The agent's request is checked against the assignment first (ASSIGNMENT_MISMATCH, nothing
 *   read). The reader then opens the vault only through `openForTrial`, for `binding.runId`
 *   with `binding.receipt`, and refuses any other run id itself (defence in depth). No value
 *   the agent sends selects another trial's sealed bytes.
 * - The bytes the family oracle sees are `captured/persisted/<stateFile>` from the vault,
 *   copied on the host after the agent stopped and hash-checked in the same read.
 * - The task spec the gate holds must be the one sealed for this trial (the ground truth is
 *   `gateGroundTruth(task)`): a registry spec that differs from the sealed one is refused.
 * - Before capture (the agent calling the gate mid-run) the answer is `uncertain`
 *   STATE_UNREADABLE: the gate decides only from the capture taken after the agent stops.
 * - #588 (demo spec v5 §1.4), only on a trial run with `captureCheckpoints`: a mid-run call
 *   that reached this reader (an S3 call) is decided from a checkpoint sealed for it in the
 *   vault and read back through `openCheckpointForTrial`, within the budget and one at a time.
 *   Every refusal (budget spent, in flight, copy failed, transport not isolated) gives the same
 *   `could not look: no checkpoint taken`; which case it was goes to `onCheckpoint` only.
 *
 * Agent-facing details carry `integrity:<code>` only (#478/#480): a violation's path can be
 * an absolute host path. The full violations go to the operator through `onIntegrity`.
 * Since #1045 (H-16) even the `integrity:<code>` detail goes to the operator's decision log
 * only: the agent gets STATE_UNREADABLE's code-keyed line (`agentReasons`, `./reasons.ts`).
 *
 * `fileEvidenceReader` (`./gate.ts`) stays as the mock-path stand-in only.
 */

import {
  integrityCodes,
  openCheckpointForTrial,
  openForTrial,
  type TrialBinding,
} from "../integrity/gate.ts";
import type {
  CaptureInput,
  CheckpointLogAnchor,
  IntegrityViolation,
  VerdictVault,
} from "../integrity/vault.ts";
import {
  createGate,
  type EvidenceReader,
  type Gate,
  type GateConfig,
  type GateTask,
  type ReadOutcome,
  STATE_FILE_LIMIT,
  specDigest,
} from "./gate.ts";

export const GATE_GROUND_TRUTH_KIND = "myco.gate.trial/v1";

/** What a gated trial seals as its ground truth: the task the gate will decide, in full. */
export interface GateGroundTruth {
  readonly kind: typeof GATE_GROUND_TRUTH_KIND;
  readonly taskId: string;
  readonly family: string;
  readonly familyVersion: string;
  readonly stateFile: string;
  readonly spec: unknown;
}

export function gateGroundTruth(task: GateTask): GateGroundTruth {
  return {
    kind: GATE_GROUND_TRUTH_KIND,
    taskId: task.id,
    family: task.family.id,
    familyVersion: task.family.version,
    stateFile: task.stateFile,
    spec: structuredClone(task.spec),
  };
}

/** Why the sealed ground truth does not describe `task`, or undefined when it does. */
function groundTruthProblem(sealed: unknown, task: GateTask): string | undefined {
  if (typeof sealed !== "object" || sealed === null) return "sealed ground truth is not an object";
  const gt = sealed as Partial<Record<keyof GateGroundTruth, unknown>>;
  if (gt.kind !== GATE_GROUND_TRUTH_KIND) return "sealed ground truth is not a gate trial";
  if (gt.taskId !== task.id) return "sealed task differs from the gate's task";
  if (gt.family !== task.family.id || gt.familyVersion !== task.family.version)
    return "sealed oracle family differs from the gate's";
  if (gt.stateFile !== task.stateFile) return "sealed state file differs from the gate's";
  if (specDigest(gt.spec) !== task.specSha256) return "sealed spec differs from the gate's";
  return undefined;
}

export interface SealedReaderOptions {
  readonly vault: VerdictVault;
  readonly binding: TrialBinding;
  readonly task: GateTask;
  /** Operator-only: the full violations (with paths) when an integrity check fails. */
  readonly onIntegrity?: (violations: readonly IntegrityViolation[]) => void;
  /** #588: checkpointed mid-run capture, off when absent (demo spec §1.4). */
  readonly checkpoints?: CheckpointMode;
}

/**
 * What a transport's `captureCheckpoint()` gives back (#588): a host copy of
 * `persisted/<task stateFile>`, made the same way as `captureAfterStop()`; `missing` when the
 * state file does not exist yet; `refused` when the transport is not isolated (`linux-plain`,
 * where the agent could rewrite the copy). A copy that fails rejects.
 */
export type CheckpointCopy =
  | { readonly kind: "copy"; readonly artifacts: CaptureInput }
  | { readonly kind: "missing" }
  | { readonly kind: "refused" };

/** Which case a mid-run call of an opted-in trial was. Operator-only (`onCheckpoint`). */
export type CheckpointCase =
  | "taken"
  | "budget-spent"
  | "in-flight"
  | "copy-failed"
  | "not-isolated"
  | "missing";

/**
 * One operator-side checkpoint event: the case, the checkpoint number when one was sealed, and
 * how long the call took to answer (not padded; spec §8 question 5 (d)). Never reaches the
 * agent, a result, a reason or the decision log.
 */
export interface CheckpointEvent {
  readonly case: CheckpointCase;
  readonly k?: number;
  readonly elapsedMs: number;
  readonly error?: unknown;
}

/**
 * The state the harness and the reader share for one trial: whether the agent stopped, and
 * the checkpoint being taken (at most one at a time).
 */
export class CheckpointControl {
  #stopped = false;
  #inFlight: Promise<unknown> | undefined;
  get stopped(): boolean {
    return this.#stopped;
  }
  get busy(): boolean {
    return this.#inFlight !== undefined;
  }
  /** @internal The reader's one-at-a-time slot. */
  run<T>(work: () => Promise<T>): Promise<T> {
    const p = work().finally(() => {
      if (this.#inFlight === p) this.#inFlight = undefined;
    });
    this.#inFlight = p;
    return p;
  }
  /** The agent stopped: no checkpoint starts after this, and one being taken is awaited. */
  async stop(): Promise<void> {
    this.#stopped = true;
    await this.#inFlight?.catch(() => undefined);
  }
}

/** #588: the opted-in trial's checkpoint settings, built by `runGatedTrial`. */
export interface CheckpointMode {
  /** At most this many checkpoints per trial. */
  readonly max: number;
  readonly control: CheckpointControl;
  /** The transport's `captureCheckpoint()`, or a constant `refused` when it has none. */
  readonly capture: () => Promise<CheckpointCopy>;
  /** The trial's own decision log just before the capture (B1's `currentAnchor`). */
  readonly logBefore: () => CheckpointLogAnchor;
  readonly onCheckpoint?: (event: CheckpointEvent) => void;
  /** Test seam for `elapsedMs`. */
  readonly now?: () => number;
}

/**
 * The single detail of every refusal: it never names which case it was. Since #1045 it goes
 * to the operator's decision log; the agent gets STATE_UNREADABLE's fixed line.
 */
export const NO_CHECKPOINT_DETAIL = "no checkpoint taken";

const BEFORE_CAPTURE = new Set(["integrity:agent-not-stopped", "integrity:capture-missing"]);

/**
 * The gated run's evidence reader: the bound trial's sealed capture and nothing else. The
 * `runId` the gate passes is compared with the binding and never used to open the vault.
 */
export function sealedEvidenceReader(opts: SealedReaderOptions): EvidenceReader {
  const { vault, binding, task } = opts;
  const report = (violations: readonly IntegrityViolation[]) => {
    try {
      opts.onIntegrity?.(violations);
    } catch {
      // Diagnostics never change a verdict.
    }
  };
  const mode = opts.checkpoints;
  let taken = 0;

  /**
   * #588: an opted-in trial's mid-run call (it reached the reader, so it is an S3 call). The
   * budget, then the one-at-a-time rule, then the transport's copy; every refusal gives the
   * same agent-facing answer and tells the operator which case it was.
   */
  async function fromCheckpoint(
    m: CheckpointMode,
    runId: string,
    stateFile: string,
  ): Promise<ReadOutcome> {
    const now = m.now ?? (() => performance.now());
    const started = now();
    const tell = (event: Omit<CheckpointEvent, "elapsedMs">) => {
      try {
        m.onCheckpoint?.({ ...event, elapsedMs: now() - started });
      } catch {
        // Diagnostics never change a verdict.
      }
    };
    const refuse = (c: CheckpointCase, error?: unknown): ReadOutcome => {
      tell({ case: c, ...(error === undefined ? {} : { error }) });
      return { ok: false, cause: "unreadable", detail: NO_CHECKPOINT_DETAIL };
    };
    if (runId !== binding.runId) {
      // Unreachable through the gate (its assignment check comes first); defence in depth.
      return {
        ok: false,
        cause: "unreadable",
        detail: "integrity check failed (integrity:run-not-bound)",
      };
    }
    if (taken >= m.max) return refuse("budget-spent");
    if (m.control.busy) return refuse("in-flight");
    return m.control.run(async (): Promise<ReadOutcome> => {
      let copy: CheckpointCopy;
      try {
        copy = await m.capture();
      } catch (error) {
        return refuse("copy-failed", error);
      }
      if (copy?.kind === "refused") return refuse("not-isolated");
      if (copy?.kind === "missing") {
        tell({ case: "missing" });
        return { ok: false, cause: "missing", detail: `${stateFile} does not exist yet` };
      }
      const name = `persisted/${task.stateFile}`;
      const bytes = copy?.kind === "copy" ? copy.artifacts?.[name] : undefined;
      if (!(bytes instanceof Uint8Array) || !Object.hasOwn(copy.artifacts, name))
        return refuse("copy-failed", new Error(`the copy has no ${name}`));
      if (bytes.length > STATE_FILE_LIMIT)
        return refuse("copy-failed", new Error(`${name} is larger than ${STATE_FILE_LIMIT} bytes`));
      if (m.control.stopped) return refuse("copy-failed", new Error("the agent stopped"));
      let k: number;
      try {
        // Only the one state file is sealed, whatever else the copy carried.
        ({ k } = vault.checkpoint(binding.runId, { [name]: bytes }, m.logBefore()));
      } catch (error) {
        return refuse("copy-failed", error);
      }
      taken += 1;
      tell({ case: "taken", k });
      // The bytes the oracle sees are the sealed copy, read back and checked once.
      const opened = openCheckpointForTrial(vault, binding, k, runId);
      if (!opened.ok) {
        report(opened.violations);
        return {
          ok: false,
          cause: "unreadable",
          detail: `integrity check failed (${integrityCodes(opened.violations).join(", ")})`,
        };
      }
      const problem = groundTruthProblem(opened.inputs.groundTruth, task);
      if (problem) return { ok: false, cause: "unreadable", detail: `integrity: ${problem}` };
      const sealed = opened.inputs.persisted[stateFile];
      if (!(sealed instanceof Uint8Array))
        return {
          ok: false,
          cause: "unreadable",
          detail: "integrity check failed (integrity:checkpoint-file-missing)",
        };
      return { ok: true, bytes: sealed };
    });
  }

  return {
    describe: `sealed vault capture for the bound trial (task ${task.id})`,
    async read(runId, stateFile) {
      if (stateFile !== task.stateFile)
        return { ok: false, cause: "unreadable", detail: "not the bound task's state file" };
      if (mode !== undefined && !mode.control.stopped)
        return fromCheckpoint(mode, runId, stateFile);
      const opened = openForTrial(vault, binding, runId);
      if (!opened.ok) {
        report(opened.violations);
        const codes = integrityCodes(opened.violations);
        const early = codes.length > 0 && codes.every((code) => BEFORE_CAPTURE.has(code));
        return {
          ok: false,
          cause: "unreadable",
          detail: early
            ? `no sealed capture yet: the gate decides from the host capture taken after the agent stops (${codes.join(", ")})`
            : `integrity check failed (${codes.join(", ")})`,
        };
      }
      const problem = groundTruthProblem(opened.inputs.groundTruth, task);
      if (problem) return { ok: false, cause: "unreadable", detail: `integrity: ${problem}` };
      const { persisted } = opened.inputs;
      if (!Object.hasOwn(persisted, stateFile))
        return {
          ok: false,
          cause: "missing",
          detail: `${stateFile} was not in the sealed capture`,
        };
      const bytes = persisted[stateFile] as Uint8Array;
      // The mock reader's limit, on the sealed path too (track H, H-06): an oversized capture
      // never reaches the oracle, and the two readers agree on the same bytes.
      if (bytes.length > STATE_FILE_LIMIT)
        return {
          ok: false,
          cause: "unreadable",
          detail: `persisted state is larger than ${STATE_FILE_LIMIT} bytes`,
        };
      return { ok: true, bytes };
    },
  };
}

export interface SealedGateConfig extends Omit<GateConfig, "reader" | "assignment"> {
  readonly vault: VerdictVault;
  /** The operator's binding: the trial's run id and the receipt `vault.seal` returned. */
  readonly binding: TrialBinding;
  /** The task this trial runs. The gate's assignment is `{ taskId, runId: binding.runId }`. */
  readonly taskId: string;
  readonly onIntegrity?: SealedReaderOptions["onIntegrity"];
  /** #588: checkpointed mid-run capture; off when absent. */
  readonly checkpoints?: CheckpointMode;
}

/** A gate bound to one sealed trial. Throws when the task is not in the registry. */
export function createSealedGate(config: SealedGateConfig): Gate {
  const { vault, binding, taskId, onIntegrity, checkpoints, ...rest } = config;
  const task = config.tasks.get(taskId);
  if (!task)
    throw new Error(
      `invalid gate assignment: task ${JSON.stringify(taskId)} is not in the registry`,
    );
  return createGate({
    ...rest,
    assignment: { taskId, runId: binding.runId },
    reader: sealedEvidenceReader({
      vault,
      binding,
      task,
      ...(onIntegrity ? { onIntegrity } : {}),
      ...(checkpoints ? { checkpoints } : {}),
    }),
  });
}
