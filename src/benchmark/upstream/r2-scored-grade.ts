/**
 * R2's grader read of what the runner kept (#1308 open item 7, G1 and G2; ruling
 * outer-20261217T0943Z-r2-gate-spec-path, step 3): `gradeR2Scored` and `r2ScoredRunProblems`.
 *
 * R2's runner calls the keeper (`myco_r2_scored.py`, wired by `r2-runner.ts`), which writes
 * `<run>/osworld-scored/manifest.json` once, read-only. A trial is gradable only when that
 * manifest is there, well-formed, names this run's stamp (`runStampSha256`) and task, records the
 * task file at the registered digest before the HF rewrite (G2) and a digest after it, shows
 * `DesktopEnv.evaluate` returned, carries no not-kept code (its own `codes` and every getter's,
 * read independently of its summary) and every file it names under `osworld-scored/` still has
 * the digest it recorded. Anything else is ungradable: a harness fault, never an agent outcome
 * (CLAUDE.md section 6), returned as codes only. R1's grader (`r1-grade.ts`) is unchanged; this
 * module only reads its stamp file name and stamp digest.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUN_STAMP_FILE, type RunStamp, runStampSha256 } from "./r1-grade.ts";
import { r2RegisteredTaskFileSha256 } from "./r2-runner.ts";

/** The keeper's manifest, as `myco_r2_scored.py` writes it. */
export const R2_SCORED_SCHEMA = "myco.r2-osworld-scored/1";
export const R2_SCORED_DIR = "osworld-scored";
export const R2_SCORED_MANIFEST = "manifest.json";

/** Codes this read adds (the manifest's own not-kept codes are passed through as they are). */
export const R2_SCORED_CODES = {
  missing: "SCORED_MANIFEST_MISSING",
  malformed: "SCORED_MANIFEST_MALFORMED",
  stampMismatch: "SCORED_MANIFEST_STAMP_MISMATCH",
  taskMismatch: "SCORED_MANIFEST_TASK_MISMATCH",
  taskFileNotPinned: "TASK_FILE_NOT_PINNED",
  evaluateNotReturned: "SCORED_EVALUATE_NOT_RETURNED",
  fileDigestMismatch: "SCORED_FILE_DIGEST_MISMATCH",
  stampInvalid: "RUN_STAMP_INVALID",
  taskNotRegistered: "R2_TASK_NOT_REGISTERED",
} as const;

export interface R2ScoredExpect {
  /** The run stamp's own `sha256` (the trial's). */
  readonly runStampSha256: string;
  readonly taskId: string;
  /** The R2 pre-registration's `taskFileSha256` for the task. */
  readonly taskFileSha256: string;
}

export type R2ScoredRead =
  | { readonly gradable: true; readonly manifest: Readonly<Record<string, unknown>> }
  | { readonly gradable: false; readonly codes: readonly string[] };

const SHA256 = /^[0-9a-f]{64}$/;
const EVALUATE = new Set(["returned", "raised", "notCalled"]);
const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");
const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A manifest of the keeper's shape, or null. */
function wellFormed(m: unknown): Readonly<Record<string, unknown>> | null {
  if (!isRecord(m) || m.schema !== R2_SCORED_SCHEMA) return null;
  if (m.runStampSha256 !== null && typeof m.runStampSha256 !== "string") return null;
  if (typeof m.taskId !== "string") return null;
  if (m.taskFile !== null && !isRecord(m.taskFile)) return null;
  if (typeof m.evaluate !== "string" || !EVALUATE.has(m.evaluate)) return null;
  if (m.noGetter !== null && typeof m.noGetter !== "boolean") return null;
  if (!isStringArray(m.codes)) return null;
  if (!Array.isArray(m.getters)) return null;
  for (const g of m.getters) {
    if (!isRecord(g) || typeof g.index !== "string" || typeof g.called !== "boolean") return null;
    if (g.codes !== undefined && !isStringArray(g.codes)) return null;
  }
  return m;
}

/** Every `{file, sha256}` record a getter's kept value holds (files under `osworld-scored/`). */
function keptFiles(v: unknown, out: { file: string; sha256: unknown }[] = []) {
  if (Array.isArray(v)) for (const x of v) keptFiles(x, out);
  else if (isRecord(v)) {
    if (typeof v.file === "string") out.push({ file: v.file, sha256: v.sha256 });
    for (const x of Object.values(v)) if (isRecord(x) || Array.isArray(x)) keptFiles(x, out);
  }
  return out;
}

/** A plain relative path under `osworld-scored/` (no `.`/`..`, not absolute, not the manifest). */
const plainRel = (rel: string) => {
  const parts = rel.split("/");
  return (
    rel !== "" &&
    !rel.startsWith("/") &&
    parts.every((p) => p !== "" && p !== "." && p !== "..") &&
    rel !== R2_SCORED_MANIFEST
  );
};

/**
 * Read `<runDir>/osworld-scored/manifest.json` for the trial `expect` names. Gradable only when
 * every check holds; otherwise the sorted, distinct codes (fail closed).
 */
export function gradeR2Scored(runDir: string, expect: R2ScoredExpect): R2ScoredRead {
  const C = R2_SCORED_CODES;
  const root = join(runDir, R2_SCORED_DIR);
  const path = join(root, R2_SCORED_MANIFEST);
  let raw: Buffer;
  try {
    if (!lstatSync(path).isFile()) return { gradable: false, codes: [C.malformed] };
    raw = readFileSync(path);
  } catch {
    return { gradable: false, codes: [C.missing] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return { gradable: false, codes: [C.malformed] };
  }
  const m = wellFormed(parsed);
  if (m === null) return { gradable: false, codes: [C.malformed] };

  const codes = new Set<string>(m.codes as string[]);
  if (!SHA256.test(expect.runStampSha256) || m.runStampSha256 !== expect.runStampSha256)
    codes.add(C.stampMismatch);
  if (m.taskId !== expect.taskId) codes.add(C.taskMismatch);
  const tf = m.taskFile as Readonly<Record<string, unknown>> | null;
  if (
    tf === null ||
    !SHA256.test(expect.taskFileSha256) ||
    tf.registeredSha256 !== expect.taskFileSha256 ||
    tf.sha256BeforeRewrite !== expect.taskFileSha256 ||
    typeof tf.sha256AfterRewrite !== "string" ||
    !SHA256.test(tf.sha256AfterRewrite)
  )
    codes.add(C.taskFileNotPinned);
  if (m.evaluate !== "returned") codes.add(C.evaluateNotReturned);
  for (const g of m.getters as Readonly<Record<string, unknown>>[]) {
    for (const code of (g.codes as string[] | undefined) ?? []) codes.add(code);
    for (const { file, sha256 } of keptFiles(g.kept)) {
      let ok = false;
      if (plainRel(file) && typeof sha256 === "string") {
        try {
          const p = join(root, file);
          ok = lstatSync(p).isFile() && sha256Hex(readFileSync(p)) === sha256;
        } catch {
          ok = false;
        }
      }
      if (!ok) codes.add(C.fileDigestMismatch);
    }
  }
  if (codes.size > 0) return { gradable: false, codes: [...codes].sort() };
  return { gradable: true, manifest: m };
}

/**
 * The same read for a run directory alone: the expected stamp digest and task come from the
 * run's own stamp (`myco-run-stamp.json`, which must hash to its `sha256`), and the registered
 * task digest from the R2 pre-registration `prereg` (`R2_CURRENT_PREREG`, parsed).
 */
export function gradeR2ScoredRun(runDir: string, prereg: unknown): R2ScoredRead {
  const C = R2_SCORED_CODES;
  let stamp: unknown;
  try {
    stamp = JSON.parse(readFileSync(join(runDir, RUN_STAMP_FILE), "utf8"));
  } catch {
    return { gradable: false, codes: [C.stampInvalid] };
  }
  if (!isRecord(stamp) || typeof stamp.sha256 !== "string" || typeof stamp.taskId !== "string")
    return { gradable: false, codes: [C.stampInvalid] };
  const { sha256, ...unsigned } = stamp;
  if (runStampSha256(unsigned as Omit<RunStamp, "sha256">) !== sha256)
    return { gradable: false, codes: [C.stampInvalid] };
  const registered = r2RegisteredTaskFileSha256(prereg, stamp.taskId);
  if (registered === null) return { gradable: false, codes: [C.taskNotRegistered] };
  return gradeR2Scored(runDir, {
    runStampSha256: sha256,
    taskId: stamp.taskId,
    taskFileSha256: registered,
  });
}
