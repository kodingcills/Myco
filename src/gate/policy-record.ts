/**
 * Capability track O (#600): reading the trial's host policy decision log into the run record.
 *
 * `runGatedTrial` takes the trial's guard structurally (`GatedTrialPolicy`; `PolicyGuard`
 * satisfies it) and never imports the policy engine (`test/policy/boundary.test.ts`). So the
 * record it reads is checked here before it reaches the run record, failing closed with a code
 * (`GatedPolicyRefusal`), never a raw throw and never the offending value:
 *
 *  - bound to its trial: the guard and its record carry the trial's `{ runId, taskId }`, and a
 *    guard or record of another trial is refused (`POLICY_GUARD_WRONG_TRIAL`), the way track N's
 *    broker is bound;
 *  - readable: `record()` throwing, or returning anything but a plain object of the closed shape
 *    (`null`, a string, a non-array `entries`, no `decisions`, a throwing getter), is refused
 *    (`POLICY_RECORD_UNREADABLE` / `POLICY_RECORD_INVALID`);
 *  - closed values only: every string is on its closed list or grammar (the schema id, the
 *    config digest, the actuator ids, the opaque `pol-<12 hex>` id, the decisions and codes), so
 *    no home path, host name or key-shaped string can ride along (`POLICY_RECORD_INVALID`);
 *  - bounded: at most `EPISODE_POLICY_MAX_ENTRIES` entries, read without iterating a longer list,
 *    and at most `EPISODE_POLICY_MAX_DECISIONS` decisions counted (`POLICY_RECORD_TOO_LARGE`);
 *  - consistent: entries numbered 1..n, each one the guard can write, and the counts equal the
 *    entries' tally (or, when truncated, cover more), the same rules `validateEpisode` applies
 *    to `harness.policy` (`POLICY_RECORD_INVALID`).
 *
 * The lists mirror `src/policy/codes.ts` through `schemas/episode.ts`, which
 * `test/policy/record.test.ts` pins equal to the engine's.
 */
import {
  EPISODE_POLICY_ACTUATORS,
  EPISODE_POLICY_CODES,
  EPISODE_POLICY_DECISIONS,
  EPISODE_POLICY_ID_PATTERN,
  EPISODE_POLICY_LOG_SCHEMA,
  EPISODE_POLICY_MAX_DECISIONS,
  EPISODE_POLICY_MAX_ENTRIES,
  EPISODE_POLICY_RULE_CODES,
} from "../../schemas/episode.ts";

/** Why a trial's policy log was refused. Codes only. */
export const GATED_POLICY_REFUSALS = [
  "POLICY_GUARD_WRONG_TRIAL",
  "POLICY_RECORD_UNREADABLE",
  "POLICY_RECORD_INVALID",
  "POLICY_RECORD_TOO_LARGE",
] as const;
export type GatedPolicyRefusal = (typeof GATED_POLICY_REFUSALS)[number];

/** Thrown by `runGatedTrial` when the trial's policy guard or its log is refused. */
export class GatedTrialPolicyError extends Error {
  readonly code: GatedPolicyRefusal;
  constructor(code: GatedPolicyRefusal) {
    super(code);
    this.name = "GatedTrialPolicyError";
    this.code = code;
  }
}

/** One policy decision as the run record keeps it (`myco.policy.log/1`; closed values only). */
export interface GatedPolicyEntry {
  readonly actionSeq: number;
  readonly actuator: (typeof EPISODE_POLICY_ACTUATORS)[number];
  readonly policyId: string | null;
  readonly decision: (typeof EPISODE_POLICY_DECISIONS)[number];
  readonly code: (typeof EPISODE_POLICY_CODES)[number];
}

/** The run record's `policy` field: the host guard's decision log for this trial. */
export interface GatedPolicyRecord {
  readonly schema: typeof EPISODE_POLICY_LOG_SCHEMA;
  /** The trial the guard is bound to. */
  readonly runId: string;
  readonly taskId: string;
  readonly configSha256: string;
  readonly truncated: boolean;
  readonly decisions: {
    readonly allow: number;
    readonly deny: number;
    readonly requireApproval: number;
  };
  readonly entries: readonly GatedPolicyEntry[];
}

/** The policy side of one gated trial (track O). `PolicyGuard` satisfies it. */
export interface GatedTrialPolicy {
  /** The trial this guard is bound to. */
  readonly runId: string;
  readonly taskId: string;
  record(): GatedPolicyRecord;
}

export interface GatedTrialRef {
  readonly runId: string;
  readonly taskId: string;
}

export type GatedPolicyRead =
  | { readonly ok: true; readonly record: GatedPolicyRecord }
  | { readonly ok: false; readonly code: GatedPolicyRefusal };

const ACTUATORS: ReadonlySet<string> = new Set(EPISODE_POLICY_ACTUATORS);
const DECISIONS: ReadonlySet<string> = new Set(EPISODE_POLICY_DECISIONS);
const CODES: ReadonlySet<string> = new Set(EPISODE_POLICY_CODES);
const RULE_CODES: ReadonlySet<string> = new Set(EPISODE_POLICY_RULE_CODES);
const NO_RULE_CODES: ReadonlySet<string> = new Set([
  "POLICY_ACTION_UNRECOGNISED",
  "POLICY_ENGINE_ERROR",
  "POLICY_ENGINE_TIMEOUT",
]);
const POLICY_ID = new RegExp(EPISODE_POLICY_ID_PATTERN);
const SHA256 = /^[0-9a-f]{64}$/;
const RECORD_KEYS = [
  "configSha256",
  "decisions",
  "entries",
  "runId",
  "schema",
  "taskId",
  "truncated",
].join();
const DECISION_KEYS = ["allow", "deny", "requireApproval"].join();
const ENTRY_KEYS = ["actionSeq", "actuator", "code", "decision", "policyId"].join();

function isPlain(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  // An array, a class instance or a proxy of one has another prototype.
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Exactly these own keys, all plain data properties (no getter runs past this point). */
function hasExactly(v: Record<string, unknown>, keys: string): boolean {
  const own = Object.keys(v).sort();
  if (own.join() !== keys) return false;
  return own.every((k) => "value" in (Object.getOwnPropertyDescriptor(v, k) as PropertyDescriptor));
}

function count(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0;
}

/** Whether a guard is bound to this trial. A throwing or non-string binding is not. */
export function guardBoundTo(policy: GatedTrialPolicy, trial: GatedTrialRef): boolean {
  try {
    return policy.runId === trial.runId && policy.taskId === trial.taskId;
  } catch {
    return false;
  }
}

function check(raw: unknown, trial: GatedTrialRef): GatedPolicyRead {
  const invalid = { ok: false, code: "POLICY_RECORD_INVALID" } as const;
  if (!isPlain(raw) || !hasExactly(raw, RECORD_KEYS)) return invalid;
  if (raw.schema !== EPISODE_POLICY_LOG_SCHEMA) return invalid;
  if (typeof raw.runId !== "string" || typeof raw.taskId !== "string") return invalid;
  if (raw.runId !== trial.runId || raw.taskId !== trial.taskId)
    return { ok: false, code: "POLICY_GUARD_WRONG_TRIAL" };
  if (typeof raw.configSha256 !== "string" || !SHA256.test(raw.configSha256)) return invalid;
  if (typeof raw.truncated !== "boolean") return invalid;
  const d = raw.decisions;
  if (!isPlain(d) || !hasExactly(d, DECISION_KEYS)) return invalid;
  if (!count(d.allow) || !count(d.deny) || !count(d.requireApproval)) return invalid;
  const total = d.allow + d.deny + d.requireApproval;
  if (total > EPISODE_POLICY_MAX_DECISIONS) return { ok: false, code: "POLICY_RECORD_TOO_LARGE" };
  const list = raw.entries;
  if (!Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype) return invalid;
  // The length is read before any entry: an oversized list is never iterated.
  if (list.length > EPISODE_POLICY_MAX_ENTRIES)
    return { ok: false, code: "POLICY_RECORD_TOO_LARGE" };
  const tally = { allow: 0, deny: 0, requireApproval: 0 };
  const entries: GatedPolicyEntry[] = [];
  for (let i = 0; i < list.length; i++) {
    // Read through the descriptor so no getter runs: a hole or an accessor reads as undefined.
    const e: unknown = Object.getOwnPropertyDescriptor(list, i)?.value;
    if (!isPlain(e) || !hasExactly(e, ENTRY_KEYS)) return invalid;
    const { actionSeq, actuator, policyId, decision } = e;
    const code = e.code as string;
    if (actionSeq !== i + 1) return invalid;
    // A Set holds strings and never coerces; a regular expression does, hence `typeof` there.
    if (!ACTUATORS.has(actuator as string)) return invalid;
    if (policyId !== null && (typeof policyId !== "string" || !POLICY_ID.test(policyId)))
      return invalid;
    if (!DECISIONS.has(decision as string)) return invalid;
    if (!CODES.has(code)) return invalid;
    // One the guard can write (the same rules as `validateEpisode`'s POLICY check).
    const ok =
      code === "POLICY_ALLOWED"
        ? decision === "allow" && policyId === null
        : RULE_CODES.has(code)
          ? decision !== "allow" && policyId !== null
          : NO_RULE_CODES.has(code)
            ? decision === "deny" && policyId === null
            : decision === "deny" && policyId !== null; // POLICY_CONFIG_INVALID
    if (!ok) return invalid;
    if (decision === "allow") tally.allow += 1;
    else if (decision === "deny") tally.deny += 1;
    else tally.requireApproval += 1;
    entries.push(
      Object.freeze({
        actionSeq,
        actuator: actuator as GatedPolicyEntry["actuator"],
        policyId,
        decision: decision as GatedPolicyEntry["decision"],
        code: code as GatedPolicyEntry["code"],
      }),
    );
  }
  const consistent = raw.truncated
    ? entries.length === EPISODE_POLICY_MAX_ENTRIES &&
      total > EPISODE_POLICY_MAX_ENTRIES &&
      d.allow >= tally.allow &&
      d.deny >= tally.deny &&
      d.requireApproval >= tally.requireApproval
    : d.allow === tally.allow &&
      d.deny === tally.deny &&
      d.requireApproval === tally.requireApproval;
  if (!consistent) return invalid;
  return {
    ok: true,
    record: Object.freeze({
      schema: EPISODE_POLICY_LOG_SCHEMA,
      runId: raw.runId,
      taskId: raw.taskId,
      configSha256: raw.configSha256,
      truncated: raw.truncated,
      decisions: Object.freeze({
        allow: d.allow,
        deny: d.deny,
        requireApproval: d.requireApproval,
      }),
      entries: Object.freeze(entries),
    }),
  };
}

/**
 * Read the guard's decision log for `trial`, checked and copied field by field into a frozen
 * snapshot. Never throws: every failure is a refusal code.
 */
export function readGatedPolicy(policy: GatedTrialPolicy, trial: GatedTrialRef): GatedPolicyRead {
  if (!guardBoundTo(policy, trial)) return { ok: false, code: "POLICY_GUARD_WRONG_TRIAL" };
  let raw: unknown;
  try {
    raw = policy.record();
  } catch {
    return { ok: false, code: "POLICY_RECORD_UNREADABLE" };
  }
  try {
    return check(raw, trial);
  } catch {
    // A proxy or exotic object that throws on inspection.
    return { ok: false, code: "POLICY_RECORD_INVALID" };
  }
}
