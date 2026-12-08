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
 *
 * OSWorld's recording updater (#1175): every record, fleet and reference, must carry
 * `recordingUpdate: "off"` (`PARITY_RECORDING_UPDATE`), or it is refused:
 * `RECORD_RECORDING_UPDATE_MISSING` (absent or not a string), `RECORD_RECORDING_UPDATE_WRONG`.
 * Its run stamp must say `recordingUpdate: "off"` too, or the record is refused with
 * `RECORD_STAMP_RECORDING_UPDATE_WRONG` (absent, another value, or no stamp object).
 *
 * Inputs (#1167 round 3; lead ruling: invariant 1 covers every input): `assessParity` makes one
 * plain-data copy of the sample, the records (stamps and hypervisor stamps included) and the
 * pre-registration at its entry (`plain-data.ts`), and every check, including
 * `harnessStampProblems`, reads only that copy. An input that is not plain JSON-safe data (a
 * Proxy, an accessor, a function, a symbol, a cycle, a non-finite number, another prototype) is
 * refused whole with `PARITY_INPUT_NOT_PLAIN:<path>:<why>` before any of it is read.
 * `analyzePublicR1` does the same for its pre-registration and the assessment.
 */
import { MYCO_FLEET } from "./pins.ts";
import { NotPlainData, plainCopy } from "./plain-data.ts";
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
  /** OSWorld's recording updater mode the run used; must be `PARITY_RECORDING_UPDATE` (#1175). */
  readonly recordingUpdate?: unknown;
}
/**
 * #1175 (lead ruling 2026-12-07, option 1): OSWorld's guest recording updater is `off` for both
 * parity arms, so both run the same OSWorld code path. The harness passes it to every
 * `DesktopEnv` (osworld_parity.py RECORDING_UPDATE, the same value) and writes it in every record.
 */
export const PARITY_RECORDING_UPDATE = "off";
export type ParityReferenceMode = "utm" | "qemu";

const HEX64 = /^[0-9a-f]{64}$/;

/** A plain (copied) object, not an array. */
type Plain = Readonly<Record<string, unknown>>;
const isPlainObject = (v: unknown): v is Plain =>
  v !== null && typeof v === "object" && !Array.isArray(v);
/** A key or label part for a copied value; never calls into the value (copies have no prototype). */
const part = (v: unknown): string =>
  typeof v === "string" ? v : (JSON.stringify(v) ?? "undefined");

/** Null when the copied stamp names the registered mode completely; else the refusal code. */
function hypervisorProblem(hv: unknown, registered: ParityReferenceMode): string | null {
  if (!isPlainObject(hv)) return "RECORD_HYPERVISOR_MISSING";
  const h = hv as { mode?: unknown; qemuVersion?: unknown; imageDescriptorSha256?: unknown };
  if (typeof h.mode !== "string") return "RECORD_HYPERVISOR_MISSING";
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

const statusOf = (r: Plain | undefined): ParityStatus => {
  if (r === undefined) return "missing";
  if (typeof r.score !== "number" || !Number.isFinite(r.score)) return "ungradable";
  return r.score === R1_PASS_SCORE ? "pass" : "fail";
};

/** The refusal for inputs that are not plain data: nothing in them was read. */
const notPlain = (e: NotPlainData): ParityAssessment => ({
  passed: false,
  sampleSha256: "",
  reasons: [`PARITY_INPUT_NOT_PLAIN:${e.where}:${e.why}`],
  tasks: [],
  referenceMode: null,
});

export function assessParity(
  sampleInput: ParitySample,
  subset: ReadonlySet<string>,
  recordsInput: readonly ParityRecord[],
  preregInput: unknown,
): ParityAssessment {
  // #1167 round 3 (lead ruling: invariant 1 covers every input): one plain-data copy of each
  // input, here, refusing anything that is not plain data (plain-data.ts says how Proxies and
  // accessors are detected without being read). Nothing below reads an input again.
  let sample: unknown;
  let records: unknown;
  let prereg: unknown;
  try {
    sample = plainCopy(sampleInput, "sample");
    records = plainCopy(recordsInput, "records");
    prereg = plainCopy(preregInput, "prereg");
  } catch (e) {
    if (e instanceof NotPlainData) return notPlain(e);
    throw e;
  }
  if (!isPlainObject(sample)) return notPlain(new NotPlainData("sample", "PROTOTYPE"));
  if (!Array.isArray(records)) return notPlain(new NotPlainData("records", "ARRAY_SHAPE"));
  return assessPlain(sample as unknown as ParitySample, subset, records as Plain[], prereg);
}

/** `assessParity` on its copies only. */
function assessPlain(
  sample: ParitySample,
  subset: ReadonlySet<string>,
  records: readonly unknown[],
  prereg: unknown,
): ParityAssessment {
  const referenceMode = parityReferenceMode(prereg);
  const sampleSha256 = preregSha256(sample);
  const reasons = paritySampleProblems(sample, subset).map((p) => `SAMPLE_INVALID:${p}`);
  if (referenceMode !== "utm" && referenceMode !== "qemu")
    reasons.push("REFERENCE_HYPERVISOR_NOT_REGISTERED");
  const tasks = Array.isArray(sample.tasks) ? sample.tasks : [];
  const declared = new Set(tasks.map((t) => t.taskId));
  const byKey = new Map<string, Plain>();
  for (const [index, r] of records.entries()) {
    if (!isPlainObject(r)) {
      reasons.push(`PARITY_RECORD_NOT_OBJECT:${index}`);
      continue;
    }
    // #1164 B1-c: a record's env is used as a key, a lookup and the reference test below; a
    // non-string (["reference"] stringifies to "reference") would be filed as the reference while
    // the strict hypervisor test skipped it. Fail closed: such a record is refused and not counted.
    if (typeof r.env !== "string") {
      reasons.push(`PARITY_RECORD_ENV_INVALID:${index}`);
      continue;
    }
    const env = r.env as ParityEnv;
    const where = `${env}:${part(r.taskId)}:${part(r.sequence)}`;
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
    // #1175: every record, both envs, names the recording updater mode, and it is `off`.
    if (typeof r.recordingUpdate !== "string")
      reasons.push(`RECORD_RECORDING_UPDATE_MISSING:${where}`);
    else if (r.recordingUpdate !== PARITY_RECORDING_UPDATE)
      reasons.push(`RECORD_RECORDING_UPDATE_WRONG:${where}`);
    // #1176 verifier note: the record's run stamp says `off` too (the harness writes both).
    if ((r.stamp as Plain | null | undefined)?.recordingUpdate !== PARITY_RECORDING_UPDATE)
      reasons.push(`RECORD_STAMP_RECORDING_UPDATE_WRONG:${where}`);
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
