/**
 * Planner-side fail-closed rules for done-checks whose gate decision rests on reference
 * evidence (capability track V, #1224, slice 4 round 2). The outer-loop ruling of 2026-12-10
 * allows a planner-side rule here, because without one a step the gate's own R1 set-up would
 * answer `uncertain` could end `verified`. Nothing in `src/gate/*` changes; these rules only
 * ever turn a `verified` into a refusal or an `uncertain`, never the other way.
 *
 * Two rules:
 *
 * 1. A done-check that may name a sealed seed must name one (`missingSeedProblem`). The
 *    `osworld-instruction` family compares a saved document with its seed only when the spec
 *    names `seed`; with checks on a document and no seed, the seed comparison and the deck
 *    audit's seed rules are skipped. Whether a seed could be named is asked of the gate's own
 *    `checkSpec` (the same spec with a seed added), so the planner keeps no reader list.
 *
 * 2. Reference evidence belongs to the task set-up, never to the worker. A reference file is a
 *    file a task registers under the seal folder (`osworld/seed/`), which the gate reads with no
 *    digest in the spec. The worker may not write one, nor a file registered for another step,
 *    nor a task's sealed fixture (`agentWriteProblem`). And because a write can come by routes no
 *    adapter sees (a symlink, another process, a caller without the guard), each reference
 *    file's digest is recorded at registration (`sealReferences`). After every gate call the
 *    digest of the bytes the gate itself decided on, from its own result, must match the seal
 *    (`gateReadProblem`), so a file forged for the gate's read and restored afterwards is
 *    caught; a fresh read must match too (`referenceProblem`). A change, a missing record, or a
 *    file that could not be read is `uncertain`.
 */
import { createHash } from "node:crypto";
import type { GateResult } from "../gate/api.ts";
import { FAMILIES } from "../gate/families.ts";
import type { EvidenceReader, GateTask, TaskRegistry } from "../gate/gate.ts";
import { SEED_PREFIX } from "../gate/osworld-instruction.ts";

/** A seed path the gate accepts, used only to ask whether a spec could name a seed. */
const PROBE_SEED = `${SEED_PREFIX}home/user/probe`;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Why a done-check must not be trusted for lack of a sealed seed, or undefined. A spec that
 * omits `seed` while the gate would accept the same spec with one is refused. A spec the gate
 * refuses outright is left to `buildRegistry` (it is undecidable either way).
 */
export function missingSeedProblem(familyId: string, spec: unknown): string | undefined {
  const family = FAMILIES.get(familyId);
  if (family === undefined || !isPlainObject(spec) || spec.seed !== undefined) return undefined;
  if (family.checkSpec(spec) !== undefined) return undefined;
  const withSeed = { ...spec, seed: PROBE_SEED };
  if (family.checkSpec(withSeed) !== undefined) return undefined;
  // Only a family that would then read the seed as evidence needs one.
  if (!(family.stateFiles?.(withSeed, PROBE_SEED) ?? []).includes(PROBE_SEED)) return undefined;
  return "spec.seed is required: a done-check with checks on a document must name its sealed seed, or the gate cannot compare the saved document with the untouched one";
}

const key = (path: string) => path.toLowerCase();

/** Inside the seal folder, compared without letter case (a case-insensitive disk aliases). */
function isSealPath(path: string): boolean {
  return key(path).startsWith(key(SEED_PREFIX));
}

/** The task's reference files: what it registers under the seal folder, other than its state file. */
export function referenceFiles(task: GateTask): string[] {
  return (task.stateFiles ?? [task.stateFile]).filter(
    (file) => file !== task.stateFile && isSealPath(file),
  );
}

/**
 * Why the worker performing `stepId` may not write `to` (a path relative to the run), or
 * undefined. Refused: anything under the seal folder; a file registered for another step that
 * is not also registered as this step's own output; a task's sealed fixture. Compared without
 * letter case.
 */
export function agentWriteProblem(
  tasks: TaskRegistry,
  stepId: string,
  to: string,
): string | undefined {
  const own = tasks.get(stepId);
  if (own === undefined) return "the step has no registered done-check";
  const target = key(to);
  if (isSealPath(to)) return "the worker may not write sealed reference evidence";
  const ownOutput = new Set(
    (own.stateFiles ?? [own.stateFile]).filter((file) => !isSealPath(file)).map(key),
  );
  for (const task of tasks.values()) {
    const fixture = task.family.sealedFixture?.(task.spec)?.file;
    if (fixture !== undefined && key(fixture) === target)
      return "the worker may not write a sealed fixture";
    if (task.id === stepId || ownOutput.has(target)) continue;
    if ((task.stateFiles ?? [task.stateFile]).some((file) => key(file) === target))
      return "the worker may not write a file registered for another step";
  }
  return undefined;
}

/** Each reference file's sha256 at registration; null when it could not be read then. */
export interface ReferenceSeal {
  readonly runId: string;
  readonly digests: ReadonlyMap<string, string | null>;
}

async function digestOf(
  reader: EvidenceReader,
  runId: string,
  file: string,
): Promise<string | null> {
  try {
    const got = await reader.read(runId, file);
    return got.ok ? createHash("sha256").update(got.bytes).digest("hex") : null;
  } catch {
    return null;
  }
}

/**
 * Record every registered reference file's digest. Call it once the registry is built and
 * before the worker acts on any step.
 */
export async function sealReferences(
  tasks: TaskRegistry,
  reader: EvidenceReader,
  runId: string,
): Promise<ReferenceSeal> {
  const digests = new Map<string, string | null>();
  for (const task of tasks.values())
    for (const file of referenceFiles(task))
      if (!digests.has(file)) digests.set(file, await digestOf(reader, runId, file));
  return { runId, digests };
}

export type ReferenceProblem = {
  /** `FIXTURE_MISMATCH`: the bytes changed. `FIXTURE_UNREADABLE`: no seal, or no bytes to compare. */
  readonly code: "FIXTURE_MISMATCH" | "FIXTURE_UNREADABLE";
  readonly detail: string;
};

/** Each of `task`'s reference files with its sealed digest, or why there is none to compare. */
function sealedDigests(
  task: GateTask,
  seal: ReferenceSeal | undefined,
  runId: string,
): ReferenceProblem | Array<readonly [file: string, digest: string]> {
  const files = referenceFiles(task);
  if (files.length === 0) return [];
  if (seal === undefined || seal.runId !== runId)
    return {
      code: "FIXTURE_UNREADABLE",
      detail: "the step reads reference evidence that was not sealed at registration",
    };
  const pairs: Array<readonly [string, string]> = [];
  for (const file of files) {
    const sealed = seal.digests.get(file);
    if (sealed === undefined || sealed === null)
      return { code: "FIXTURE_UNREADABLE", detail: `${file} could not be read when it was sealed` };
    pairs.push([file, sealed]);
  }
  return pairs;
}

/**
 * Whether the bytes the gate decided on are the sealed ones: for each of `task`'s reference
 * files, every `persisted-state` entry the gate's `result` records for it must carry the sealed
 * digest, and there must be one. This closes the gap between the gate's read and any later
 * check, so a file forged for the gate's read and restored afterwards is caught.
 */
export function gateReadProblem(
  task: GateTask,
  seal: ReferenceSeal | undefined,
  result: GateResult,
  runId: string,
): ReferenceProblem | undefined {
  const pairs = sealedDigests(task, seal, runId);
  if (!Array.isArray(pairs)) return pairs;
  for (const [file, sealed] of pairs) {
    const read = result.evidenceRefs.filter(
      (ref) => ref.kind === "persisted-state" && ref.runId === runId && ref.path === file,
    );
    if (read.length === 0)
      return {
        code: "FIXTURE_UNREADABLE",
        detail: `the gate's result does not show it read ${file}`,
      };
    if (read.some((ref) => ref.sha256 !== sealed))
      return {
        code: "FIXTURE_MISMATCH",
        detail: `${file} as the gate read it differs from the bytes sealed at registration`,
      };
  }
  return undefined;
}

/** Whether `task`'s reference files still hold the bytes sealed at registration (a fresh read). */
export async function referenceProblem(
  task: GateTask,
  seal: ReferenceSeal | undefined,
  reader: EvidenceReader,
  runId: string,
): Promise<ReferenceProblem | undefined> {
  const pairs = sealedDigests(task, seal, runId);
  if (!Array.isArray(pairs)) return pairs;
  for (const [file, sealed] of pairs) {
    const now = await digestOf(reader, runId, file);
    if (now !== sealed)
      return {
        code: now === null ? "FIXTURE_UNREADABLE" : "FIXTURE_MISMATCH",
        detail: `${file} changed after registration`,
      };
  }
  return undefined;
}
