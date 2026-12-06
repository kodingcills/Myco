/**
 * Fleet parity assessment for the public R1 (lead rulings 2026-11-27 14:05Z, 14:37Z, 15:21Z;
 * #741). The pre-declared sample (docs/benchmark/upstream/r1-parity-sample.json) lists OSWorld
 * LibreOffice tasks, each with a scripted known-good and known-bad action sequence. The parity
 * harness (src/benchmark/upstream/fleet/osworld_parity.py) runs each sequence through upstream
 * `DesktopEnv` and `DesktopEnv.evaluate()` on one environment and writes one record per (task,
 * sequence). This module only reads those records.
 *
 * Per task:
 *  - INCOMPLETE: a record for one of the four (env, sequence) runs is missing;
 *  - SEQUENCE_INVALID: on the reference the known-good sequence is not a pass (exactly 1.0) or
 *    the known-bad one is not a gradable fail; the sample, not the fleet, is wrong;
 *  - MATCH: the fleet gives the reference's status for both sequences (pass, fail);
 *  - GAP: it does not, including an ungradable fleet run (a stated gap).
 * Parity passes only when the sample's shape is sound, every record is admissible and every
 * task matches. A record is admissible when it is LIVE-SCRIPTED (never MOCK or simulated:
 * `simulated` must be absent or exactly false), graded by the upstream evaluate path at the pin,
 * for this exact sample (its SHA-256), from that environment's provider, with a harness stamp
 * that passes `harnessStampProblems`, and unique per (env, task, sequence). Reasons are codes.
 *
 * The reference's hypervisor (#1164 rounds 2 and 3, B1): the caller passes the pre-registration
 * itself, never a mode, and the mode is derived from it (`parityReferenceMode(prereg)`; plain QEMU
 * from v4). Every reference record must carry `hypervisor.mode` equal to it (in QEMU mode also
 * QEMU's version line and the vmdk descriptor's SHA-256), or it is refused:
 * `RECORD_HYPERVISOR_MISSING`, `RECORD_HYPERVISOR_WRONG`. A pre-registration that registers no
 * mode refuses the assessment (`REFERENCE_HYPERVISOR_NOT_REGISTERED`). The assessment records the
 * mode it was assessed under (`referenceMode`), and `analyzePublicR1` refuses an assessment whose
 * mode is not its own pre-registration's (`PARITY_REFERENCE_MODE_MISMATCH`, `PARITY_NOT_PASSED`).
 * A record whose `env` is not a string is refused (`PARITY_RECORD_ENV_INVALID:<index>`) and never
 * counted for either environment (B1-c).
 */
import { MYCO_FLEET } from "./pins.ts";
import { PARITY_RULE_PHRASE, parityReferenceMode, preregSha256 } from "./prereg.ts";
import type { HarnessStamp } from "./r1-grade.ts";
import { harnessStampProblems, OSWORLD_EVALUATE_GRADER, R1_PASS_SCORE } from "./r1-grade.ts";

export const PARITY_ENVS = { fleet: MYCO_FLEET.provider, reference: MYCO_FLEET.referenceProvider };
export type ParityEnv = keyof typeof PARITY_ENVS;
export const PARITY_SEQUENCES = ["known-good", "known-bad"] as const;

export interface ParityTask {
  readonly taskId: string;
  readonly knownGood: readonly unknown[];
  readonly knownBad: readonly unknown[];
  readonly [k: string]: unknown;
}
export interface ParitySample {
  readonly schema: string;
  readonly taskSet: string;
  readonly rule: string;
  readonly envs: Readonly<Record<string, { readonly provider: string }>>;
  readonly tasks: readonly ParityTask[];
  readonly [k: string]: unknown;
}
export interface ParityRecord {
  readonly label: string;
  readonly env: string;
  readonly provider: string;
  readonly taskId: string;
  readonly sequence: string;
  readonly score: number | null;
  readonly graderVersion: string;
  readonly sampleSha256: string;
  readonly hostLabel: string;
  readonly stamp: HarnessStamp;
  readonly simulated?: unknown;
  /** Reference records only: the hypervisor that ran them (B1). */
  readonly hypervisor?: unknown;
}
export type ParityReferenceMode = "utm" | "qemu";

const HEX64 = /^[0-9a-f]{64}$/;

/** A record's hypervisor stamp, each field read exactly once (null when there is no object). */
interface HypervisorSnapshot {
  readonly mode: unknown;
  readonly qemuVersion: unknown;
  readonly imageDescriptorSha256: unknown;
}
/**
 * Every field `assessParity` uses, read exactly once into a frozen plain object (#1167 B1). A
 * record built with accessors or as a Proxy can answer differently on each read; the checks and
 * the counting below read only this snapshot, so they all see the same value.
 */
interface RecordSnapshot {
  readonly env: unknown;
  readonly provider: unknown;
  readonly taskId: unknown;
  readonly sequence: unknown;
  readonly label: unknown;
  readonly simulated: unknown;
  readonly graderVersion: unknown;
  readonly sampleSha256: unknown;
  readonly hostLabel: unknown;
  readonly score: unknown;
  readonly stamp: unknown;
  readonly hypervisor: HypervisorSnapshot | null;
}
function snapshotRecord(r: ParityRecord): RecordSnapshot {
  const h: unknown = r.hypervisor;
  let hypervisor: HypervisorSnapshot | null = null;
  if (h !== null && typeof h === "object") {
    const o = h as { mode?: unknown; qemuVersion?: unknown; imageDescriptorSha256?: unknown };
    hypervisor = Object.freeze({
      mode: o.mode,
      qemuVersion: o.qemuVersion,
      imageDescriptorSha256: o.imageDescriptorSha256,
    });
  }
  return Object.freeze({
    env: r.env as unknown,
    provider: r.provider as unknown,
    taskId: r.taskId as unknown,
    sequence: r.sequence as unknown,
    label: r.label as unknown,
    simulated: r.simulated,
    graderVersion: r.graderVersion as unknown,
    sampleSha256: r.sampleSha256 as unknown,
    hostLabel: r.hostLabel as unknown,
    score: r.score as unknown,
    stamp: r.stamp as unknown,
    hypervisor,
  });
}

/** Null when the snapshot names the registered mode completely; else the refusal code. */
function hypervisorProblem(
  h: HypervisorSnapshot | null,
  registered: ParityReferenceMode,
): string | null {
  if (!h || typeof h.mode !== "string") return "RECORD_HYPERVISOR_MISSING";
  if (h.mode !== registered) return "RECORD_HYPERVISOR_WRONG";
  if (
    h.mode === "qemu" &&
    (typeof h.qemuVersion !== "string" ||
      !h.qemuVersion.startsWith("QEMU emulator version ") ||
      typeof h.imageDescriptorSha256 !== "string" ||
      !HEX64.test(h.imageDescriptorSha256))
  )
    return "RECORD_HYPERVISOR_MISSING";
  return null;
}
export type ParityStatus = "pass" | "fail" | "ungradable" | "missing";
export interface ParityTaskResult {
  readonly taskId: string;
  readonly verdict: "MATCH" | "GAP" | "SEQUENCE_INVALID" | "INCOMPLETE";
  readonly fleet: Readonly<Record<(typeof PARITY_SEQUENCES)[number], ParityStatus>>;
  readonly reference: Readonly<Record<(typeof PARITY_SEQUENCES)[number], ParityStatus>>;
}
export interface ParityAssessment {
  readonly passed: boolean;
  readonly sampleSha256: string;
  readonly reasons: readonly string[];
  readonly tasks: readonly ParityTaskResult[];
  /** The reference mode the assessment was made under, from its pre-registration (B1). */
  readonly referenceMode: ParityReferenceMode | null;
}

const ACTION = (a: unknown): boolean => {
  if (!a || typeof a !== "object") return false;
  const t = (a as { action_type?: unknown }).action_type;
  if (t === "DONE" || t === "FAIL" || t === "WAIT") return true;
  return t === "tool_use" && typeof (a as { command?: unknown }).command === "string";
};

/** Codes for every way the sample misses what the parity ruling requires. */
export function paritySampleProblems(sample: ParitySample, subset: ReadonlySet<string>): string[] {
  const out: string[] = [];
  if (sample.schema !== "myco.parity.sample/1") out.push("PARITY_SCHEMA");
  if (typeof sample.rule !== "string" || !sample.rule.includes(PARITY_RULE_PHRASE))
    out.push("PARITY_RULE_MISSING");
  if (
    sample.envs?.fleet?.provider !== PARITY_ENVS.fleet ||
    sample.envs?.reference?.provider !== PARITY_ENVS.reference
  )
    out.push("PARITY_ENVS_WRONG");
  const tasks = Array.isArray(sample.tasks) ? sample.tasks : [];
  if (tasks.length === 0) out.push("PARITY_SAMPLE_EMPTY");
  const ids = new Set<string>();
  for (const t of tasks) {
    if (!subset.has(t.taskId)) out.push(`PARITY_TASK_OUTSIDE_SUBSET:${t.taskId}`);
    if (ids.has(t.taskId)) out.push(`PARITY_TASK_DUPLICATE:${t.taskId}`);
    ids.add(t.taskId);
    for (const key of ["knownGood", "knownBad"] as const) {
      const seq = t[key];
      if (!Array.isArray(seq) || seq.length === 0 || !seq.every(ACTION))
        out.push(`PARITY_SEQUENCE_MALFORMED:${t.taskId}:${key}`);
    }
  }
  return out;
}

const statusOf = (r: RecordSnapshot | undefined): ParityStatus => {
  if (r === undefined) return "missing";
  if (typeof r.score !== "number" || !Number.isFinite(r.score)) return "ungradable";
  return r.score === R1_PASS_SCORE ? "pass" : "fail";
};

export function assessParity(
  sample: ParitySample,
  subset: ReadonlySet<string>,
  records: readonly ParityRecord[],
  prereg: unknown,
): ParityAssessment {
  const referenceMode = parityReferenceMode(prereg);
  const sampleSha256 = preregSha256(sample);
  const reasons = paritySampleProblems(sample, subset).map((p) => `SAMPLE_INVALID:${p}`);
  if (referenceMode !== "utm" && referenceMode !== "qemu")
    reasons.push("REFERENCE_HYPERVISOR_NOT_REGISTERED");
  const tasks = Array.isArray(sample.tasks) ? sample.tasks : [];
  const declared = new Set(tasks.map((t) => t.taskId));
  const byKey = new Map<string, RecordSnapshot>();
  for (const [index, record] of records.entries()) {
    // #1167 B1: every field is read once, here; nothing below reads `record` again.
    const r = snapshotRecord(record);
    // #1164 B1-c: a record's env is used as a key, a lookup and the reference test below; a
    // non-string (["reference"] stringifies to "reference") would be filed as the reference while
    // the strict hypervisor test skipped it. Fail closed: such a record is refused and not counted.
    if (typeof r.env !== "string") {
      reasons.push(`PARITY_RECORD_ENV_INVALID:${index}`);
      continue;
    }
    const env = r.env as ParityEnv;
    const where = `${env}:${String(r.taskId)}:${String(r.sequence)}`;
    if (r.label !== "LIVE-SCRIPTED") reasons.push(`RECORD_NOT_LIVE:${where}`);
    if (r.simulated !== undefined && r.simulated !== false)
      reasons.push(`RECORD_SIMULATED:${where}`);
    if (r.graderVersion !== OSWORLD_EVALUATE_GRADER) reasons.push(`RECORD_NOT_UPSTREAM:${where}`);
    if (r.sampleSha256 !== sampleSha256) reasons.push(`RECORD_OTHER_SAMPLE:${where}`);
    if (!Object.hasOwn(PARITY_ENVS, env) || r.provider !== PARITY_ENVS[env])
      reasons.push(`RECORD_PROVIDER_WRONG:${where}`);
    else if (harnessStampProblems(r.stamp as HarnessStamp, PARITY_ENVS[env]).length > 0)
      reasons.push(`RECORD_HARNESS_NOT_PINNED:${where}`);
    if (env === "reference" && (referenceMode === "utm" || referenceMode === "qemu")) {
      const problem = hypervisorProblem(r.hypervisor, referenceMode);
      if (problem !== null) reasons.push(`${problem}:${where}`);
    }
    if (typeof r.hostLabel !== "string" || r.hostLabel.trim() === "")
      reasons.push(`RECORD_HOST_UNLABELLED:${where}`);
    if (
      typeof r.taskId !== "string" ||
      !declared.has(r.taskId) ||
      typeof r.sequence !== "string" ||
      !(PARITY_SEQUENCES as readonly string[]).includes(r.sequence)
    )
      reasons.push(`RECORD_NOT_DECLARED:${where}`);
    if (byKey.has(where)) reasons.push(`RECORD_DUPLICATE:${where}`);
    byKey.set(where, r);
  }
  const results: ParityTaskResult[] = tasks.map((t) => {
    const side = (env: ParityEnv) => ({
      "known-good": statusOf(byKey.get(`${env}:${t.taskId}:known-good`)),
      "known-bad": statusOf(byKey.get(`${env}:${t.taskId}:known-bad`)),
    });
    const fleet = side("fleet");
    const reference = side("reference");
    const all = [...Object.values(fleet), ...Object.values(reference)];
    let verdict: ParityTaskResult["verdict"];
    if (all.includes("missing")) verdict = "INCOMPLETE";
    else if (reference["known-good"] !== "pass" || reference["known-bad"] !== "fail")
      verdict = "SEQUENCE_INVALID";
    else if (fleet["known-good"] === "pass" && fleet["known-bad"] === "fail") verdict = "MATCH";
    else verdict = "GAP";
    return { taskId: t.taskId, verdict, fleet, reference };
  });
  for (const r of results) if (r.verdict !== "MATCH") reasons.push(`TASK_${r.verdict}:${r.taskId}`);
  return { passed: reasons.length === 0, sampleSha256, reasons, tasks: results, referenceMode };
}
