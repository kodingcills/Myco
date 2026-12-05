/**
 * The harness's post-stop gate result of one pilot trial, persisted in its trial directory
 * (#737 item 1; #674's stated gap). The R1 runner writes `trials/<trialKey>/gate-result.json`
 * for every trial the gate DECIDED (`runGatedTrial` returned `decided`), after the agent and
 * its servers stopped, and records the file's sha256 on the arm row (`gateResultSha256`), so a
 * proof bundle built from the run directory (`src/proof/from-pilot.ts`) can carry a verdict
 * record whose codes come from the gate, never inferred.
 *
 * Codes only, a closed shape: the gate's verdict, `accepted`, reason codes (`REASON_CODES`),
 * the evidence refs' kind, digest and size, and which oracle decided (family, version, spec
 * digest). Never the gate's free-text `reasons`, never the corrections (they quote the agent's
 * own cell values), never the refs' paths, never the agent's claim echo.
 *
 * The same module gives the bytes of `gate-tasks.json` (`gateTasksBytes`), so the runner writes
 * and digests the very same bytes (#737 item 2: `gateTasksSha256` on the arm row).
 */
import { createHash } from "node:crypto";
import { gateEntryFor, registerTask } from "../benchmark/gated-rows.ts";
import type { BenchmarkTask } from "../benchmark/taskset.ts";
import { GATE_API_VERSION, type GateResult, isSafeId, REASON_CODES } from "../gate/api.ts";

export const GATE_RESULT_FILE = "gate-result.json";
export const GATE_RESULT_SCHEMA = "myco.pilot.gate-result/1" as const;
/** The gate registry the runner writes into each trial directory before the agent starts. */
export const GATE_TASKS_FILE = "gate-tasks.json";

const HEX64 = /^[0-9a-f]{64}$/;
const VERDICTS = ["verified", "refuted", "uncertain"] as const;
const REF_KINDS = ["persisted-state", "sealed-fixture"] as const;
/** The only reason-code lists the gate writes beside `verified` (joined with commas). */
const VERIFIED_CODES = ["ORACLE_PASS", "ORACLE_PASS,CLAIM_RECORDED"];
/**
 * The progress header's marker that the runner binds `gate-tasks.json` (every arm row) and
 * `gate-result.json` (every trial the gate decided) by digest (#737). Runs written before #737
 * have no marker. A marked header also carries `gateTasks` (`gateTasksBinding`): written once,
 * before any trial, from the plan alone, so whether a row must bind a gate decision is read from
 * the header, never from the row being checked (round-2 D1: a row can rewrite its own `gate`).
 * It also carries `trialKeyPrefix`, so the task a trial belongs to is read from its trial key and
 * the header (`headerTrialOf`), never from the trial's own lines (#1001: a row can rewrite its
 * own task id).
 */
export const GATE_BINDING = "myco.pilot.gate-binding/1" as const;

/** One task's entry in the progress header's `gateTasks` (see `gateTasksBinding`). */
export interface GateTaskBinding {
  /** sha256 of the `gate-tasks.json` bytes the runner writes for the task (`gateTasksBytes`). */
  readonly sha256: string;
  /** Whether the gate registry accepts the task (`registerTask`): its gate is then always called. */
  readonly registrable: boolean;
}

/**
 * The progress header's `gateTasks`: per task id of the plan, the digest of its
 * `gate-tasks.json` and whether the gate registers it. Both follow from the task alone, so the
 * runner writes them before the first trial and every row is checked against them.
 */
export function gateTasksBinding(
  tasks: readonly BenchmarkTask[],
): Readonly<Record<string, GateTaskBinding>> {
  return Object.fromEntries(
    tasks.map((t) => [
      t.taskId,
      { sha256: sha256Hex(gateTasksBytes(t)), registrable: registerTask(t).ok },
    ]),
  );
}

/**
 * The trial's task entry of a header's `gateTasks`, or undefined when the header has none for
 * it or the entry is not exactly `{ sha256: 64 hex, registrable: boolean }`. Never throws.
 */
export function headerGateTask(header: unknown, taskId: string): GateTaskBinding | undefined {
  if (!isObj(header) || !isObj(header.gateTasks) || !Object.hasOwn(header.gateTasks, taskId))
    return undefined;
  const e = header.gateTasks[taskId];
  if (
    !isObj(e) ||
    Object.keys(e).length !== 2 ||
    typeof e.sha256 !== "string" ||
    !HEX64.test(e.sha256) ||
    typeof e.registrable !== "boolean"
  )
    return undefined;
  return { sha256: e.sha256, registrable: e.registrable };
}

/** The trial-key prefixes the runner accepts (`runPilot`'s `trialKeyPrefix`). */
export const TRIAL_KEY_PREFIX = /^[a-z0-9-]{1,32}$/;

/** The trial key (and gate run id) the runner writes for a task's attempt. */
export function trialKeyFor(prefix: string, taskId: string, attempt: number): string {
  return `${prefix}-${taskId}-a${attempt}`;
}

/**
 * #1001 (round-3 D1 on #888): the task and attempt a trial key names, read from the trial key
 * and the marked header's `trialKeyPrefix` alone (written once, before any trial). Undefined
 * when the header binds no well-formed prefix or the key is not
 * `trialKeyFor(prefix, taskId, attempt)` for a non-empty task id and a positive attempt. Nothing
 * in the trial's own lines is read, so a trial key always names the same task, and so (through
 * the header's `gateTasks`) the same "must this trial bind a gate decision?". Never throws.
 */
export function headerTrialOf(
  header: unknown,
  trialKey: string,
): { readonly taskId: string; readonly attempt: number } | undefined {
  if (!isObj(header)) return undefined;
  const prefix = header.trialKeyPrefix;
  if (typeof prefix !== "string" || !TRIAL_KEY_PREFIX.test(prefix)) return undefined;
  const m = /^(.+)-a([1-9][0-9]{0,8})$/.exec(trialKey);
  if (m === null) return undefined;
  const taskId = (m[1] as string).slice(prefix.length + 1);
  const attempt = Number(m[2]);
  // The round trip refuses another prefix, a missing separator and a leading-zero attempt.
  if (taskId === "" || trialKeyFor(prefix, taskId, attempt) !== trialKey) return undefined;
  return { taskId, attempt };
}

export interface GateResultRef {
  readonly kind: (typeof REF_KINDS)[number];
  readonly sha256: string;
  readonly bytes: number;
}

export interface GateResultRecord {
  readonly schema: typeof GATE_RESULT_SCHEMA;
  readonly apiVersion: typeof GATE_API_VERSION;
  readonly taskId: string;
  readonly runId: string;
  readonly verdict: (typeof VERDICTS)[number];
  readonly accepted: boolean;
  readonly reasonCodes: readonly string[];
  readonly evidenceRefs: readonly GateResultRef[];
  readonly oracle?: {
    readonly family: string;
    readonly version: string;
    readonly specSha256: string;
  };
}

export const sha256Hex = (b: Uint8Array | string): string =>
  createHash("sha256").update(b).digest("hex");

/** The exact bytes of a trial's `gate-tasks.json` (written and digested from this one value). */
export function gateTasksBytes(task: BenchmarkTask): string {
  return `${JSON.stringify({ tasks: [gateEntryFor(task)] }, null, 2)}\n`;
}

/** The codes-only record of the gate's post-stop result (see the header for what is left out). */
export function gateResultRecord(result: GateResult): GateResultRecord {
  return {
    schema: GATE_RESULT_SCHEMA,
    apiVersion: result.apiVersion,
    taskId: result.request.taskId ?? "",
    runId: result.request.runId ?? "",
    verdict: result.verdict,
    accepted: result.accepted,
    reasonCodes: [...result.reasonCodes],
    evidenceRefs: result.evidenceRefs.map((r) => ({
      kind: r.kind,
      sha256: r.sha256,
      bytes: r.bytes,
    })),
    ...(result.oracle === undefined
      ? {}
      : {
          oracle: {
            family: result.oracle.family,
            version: result.oracle.version,
            specSha256: result.oracle.specSha256,
          },
        }),
  };
}

/** The bytes the runner writes for a record (and digests onto the arm row). */
export function gateResultBytes(record: GateResultRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const keysWithin = (o: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(o).every((k) => allowed.includes(k));

const RECORD_KEYS = [
  "schema",
  "apiVersion",
  "taskId",
  "runId",
  "verdict",
  "accepted",
  "reasonCodes",
  "evidenceRefs",
  "oracle",
];

/**
 * Parse a persisted gate result, or undefined when it is not exactly the closed shape above:
 * an unknown key, a non-code reason, an `accepted` that disagrees with `verified`, a `verified`
 * with any code list but `ORACLE_PASS` (and `CLAIM_RECORDED`) or with no oracle, a digest that
 * is not 64 hex characters, an id outside the gate's safe-id grammar. Never throws.
 */
export function parseGateResultRecord(text: string): GateResultRecord | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObj(v) || !keysWithin(v, RECORD_KEYS)) return undefined;
  if (v.schema !== GATE_RESULT_SCHEMA || v.apiVersion !== GATE_API_VERSION) return undefined;
  if (typeof v.taskId !== "string" || !isSafeId(v.taskId)) return undefined;
  if (typeof v.runId !== "string" || !isSafeId(v.runId)) return undefined;
  if (!VERDICTS.includes(v.verdict as (typeof VERDICTS)[number])) return undefined;
  if (typeof v.accepted !== "boolean" || v.accepted !== (v.verdict === "verified"))
    return undefined;
  const codes = v.reasonCodes;
  if (
    !Array.isArray(codes) ||
    codes.length === 0 ||
    !codes.every((c) => (REASON_CODES as readonly unknown[]).includes(c))
  )
    return undefined;
  // `verified` comes from the oracle's pass alone (`src/gate/gate.ts`, `finish`): exactly
  // `ORACLE_PASS`, then `CLAIM_RECORDED` when the agent made a claim, and the oracle that
  // decided. Any other code beside a `verified` is not a result the gate writes.
  if (
    v.verdict === "verified" &&
    (!VERIFIED_CODES.includes(codes.join(",")) || !Object.hasOwn(v, "oracle"))
  )
    return undefined;
  const refs = v.evidenceRefs;
  if (
    !Array.isArray(refs) ||
    !refs.every(
      (r) =>
        isObj(r) &&
        keysWithin(r, ["kind", "sha256", "bytes"]) &&
        REF_KINDS.includes(r.kind as (typeof REF_KINDS)[number]) &&
        typeof r.sha256 === "string" &&
        HEX64.test(r.sha256) &&
        Number.isSafeInteger(r.bytes) &&
        (r.bytes as number) >= 0,
    )
  )
    return undefined;
  if (Object.hasOwn(v, "oracle")) {
    const o = v.oracle;
    if (
      !isObj(o) ||
      !keysWithin(o, ["family", "version", "specSha256"]) ||
      typeof o.family !== "string" ||
      !isSafeId(o.family) ||
      typeof o.version !== "string" ||
      !isSafeId(o.version) ||
      typeof o.specSha256 !== "string" ||
      !HEX64.test(o.specSha256)
    )
      return undefined;
  }
  return v as unknown as GateResultRecord;
}
