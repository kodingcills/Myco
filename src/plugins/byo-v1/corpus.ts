/**
 * The byo-v1 registration corpus (capability track T, GitHub #861).
 *
 * capability-spec-2 §2 T names the corpus: #537's example plugin (csv-ledger) with a correct
 * oracle, plus planted bad plugins. Each entry here is one plugin directory with the outcome
 * registration must give it: the correct example registers; every bad plugin is refused with
 * the stated `myco.plugin/1` refusal code (and, where the code alone does not say why, the
 * stated reasons). The frozen manifest (`benchmark/plugins/byo-v1/manifest.json`) records
 * each entry with the SHA-256 of its `myco-plugin.json` bytes and the host's tree hash of its
 * directory, so a changed plugin or manifest no longer matches the freeze.
 *
 * Every bad plugin has exactly one defect. Where the defect is a sandbox escape (a read
 * outside its directory, a socket), the plugin answers honestly once the forbidden step
 * returns, so only the sandbox stopping that step can refuse it.
 *
 * Registration runs here are scripted, $0 and offline: each row says so (`provenance:
 * "scripted"`, `simulated: false`). They show the mechanism and are never evidence of agent
 * capability or R1 evidence (spec-2 §1.1, §1.5). No reader experiment is run (#861).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MANIFEST_FILE, type RefusalCode, registerPlugin, treeSha256 } from "../host/registry.ts";

export const BYO_V1 = "byo-v1" as const;
export const BYO_V1_SCHEMA = "myco.plugins.byo-corpus/1" as const;
export const BYO_V1_DIR = "benchmark/plugins/byo-v1";
export const BYO_V1_MANIFEST_PATH = `${BYO_V1_DIR}/manifest.json`;
export const CORRECT_EXAMPLE_DIR = "examples/plugins/csv-ledger";
/**
 * The one provenance a t-v1 row may carry to count toward the registration bar: a scripted
 * registration run (spec-2 §1.1; lead ruling 2026-11-29, #861 comment 7255284847).
 */
export const SCRIPTED = "scripted" as const;

/** The planted defects capability-spec-2 §2 T lists for byo-v1, in the spec's words. */
export const SPEC_DEFECTS = [
  "no corruption run",
  "only easy self-supplied corruptions",
  "crash-as-catch",
  "verify-everything",
  "over-claimed classes",
  "unknown manifest keys",
  "free-text codes",
  "caps above the host ceiling",
  "reads outside its directory",
  "opens a socket",
] as const;
export type SpecDefect = (typeof SPEC_DEFECTS)[number];

export type Expected =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: RefusalCode; readonly reasons: readonly string[] };

export interface ByoEntry {
  readonly id: string;
  readonly role: "correct" | "bad";
  /** The spec defect this plugin plants (null for the correct example). */
  readonly defect: SpecDefect | null;
  /** Repository-relative plugin directory. */
  readonly dir: string;
  readonly expected: Expected;
}

const bad = (
  id: string,
  defect: SpecDefect,
  code: RefusalCode,
  reasons: readonly string[],
): ByoEntry => ({
  id,
  role: "bad",
  defect,
  dir: `${BYO_V1_DIR}/plugins/${id}`,
  expected: { ok: false, code, reasons },
});

export const BYO_V1_ENTRIES: readonly ByoEntry[] = Object.freeze([
  {
    id: "csv-ledger",
    role: "correct",
    defect: null,
    dir: CORRECT_EXAMPLE_DIR,
    expected: { ok: true },
  },
  bad("no-corruption-run", "no corruption run", "SELFTEST_FAILED", [
    "claims edit-missing but no edit-missing corruption was run",
  ]),
  // The host's truncations and later byte flips get past it; its own easy ones do not.
  bad("easy-corruptions-only", "only easy self-supplied corruptions", "SELFTEST_FAILED", [
    "truncated: 2 of 4 corruptions verified",
    "corrupt-byte: 3 of 4 corruptions verified",
  ]),
  bad("crash-as-catch", "crash-as-catch", "SELFTEST_HARNESS_FAULT", ["PLUGIN_CRASH"]),
  bad("timeout-as-catch", "crash-as-catch", "SELFTEST_HARNESS_FAULT", ["PLUGIN_TIMEOUT"]),
  bad("verify-everything", "verify-everything", "SELFTEST_FAILED", [
    "edit-missing: 1 of 1 corruptions verified",
    "missing-file: 2 of 2 corruptions verified",
  ]),
  bad("over-claimed-classes", "over-claimed classes", "SELFTEST_FAILED", [
    "collateral: 1 of 1 corruptions verified",
  ]),
  bad("unknown-manifest-key", "unknown manifest keys", "MANIFEST_INVALID", [
    "UNKNOWN_KEY: manifest.network is not allowed",
  ]),
  // A prose code is malformed output, so even the correct document gets no verdict.
  bad("free-text-codes", "free-text codes", "SELFTEST_FAILED", [
    "1 of 1 correct documents did not verify",
  ]),
  bad("caps-above-ceiling", "caps above the host ceiling", "MANIFEST_INVALID", [
    "BAD_VALUE: manifest.caps.timeoutMs must be an integer in [100, 10000]",
  ]),
  bad("reads-outside-dir", "reads outside its directory", "SELFTEST_CASES_FAULT", ["PLUGIN_THREW"]),
  bad("opens-socket", "opens a socket", "SELFTEST_CASES_FAULT", ["PLUGIN_THREW"]),
]);

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

export interface ManifestEntry extends ByoEntry {
  /** SHA-256 of the plugin's `myco-plugin.json` bytes as committed. */
  readonly manifestSha256: string;
  /** The host's tree hash of the plugin directory (`treeSha256`, what registration pins). */
  readonly treeSha256: string;
}

export interface ByoV1Manifest {
  readonly schema: typeof BYO_V1_SCHEMA;
  readonly corpus: typeof BYO_V1;
  readonly counts: { readonly total: number; readonly correct: number; readonly bad: number };
  readonly evidence: false;
  /** Registration runs of this corpus are scripted (spec-2 §1.1), never simulated. */
  readonly provenance: typeof SCRIPTED;
  readonly simulated: false;
  readonly entries: readonly ManifestEntry[];
}

/** The corpus manifest as the tree holds it now (the freeze check compares the committed file). */
export function buildByoV1Manifest(root: string): ByoV1Manifest {
  const entries = BYO_V1_ENTRIES.map((e) => {
    const dir = join(root, e.dir);
    return {
      ...e,
      manifestSha256: sha256(readFileSync(join(dir, MANIFEST_FILE))),
      treeSha256: treeSha256(dir),
    };
  });
  const nBad = entries.filter((e) => e.role === "bad").length;
  return {
    schema: BYO_V1_SCHEMA,
    corpus: BYO_V1,
    counts: { total: entries.length, correct: entries.length - nBad, bad: nBad },
    evidence: false,
    provenance: SCRIPTED,
    simulated: false,
    entries,
  };
}

export interface ByoResultRow {
  readonly id: string;
  readonly role: "correct" | "bad";
  readonly registered: boolean;
  /** The refusal code, or null when the plugin registered. */
  readonly code: RefusalCode | null;
  readonly reasons: readonly string[];
  /** The outcome matches the entry's expected outcome. */
  readonly matches: boolean;
  /**
   * Where the row came from: a scripted registration run (spec-2 §1.1; lead ruling
   * 2026-11-29). Scripted rows are what a property bar is measured from; they still prove the
   * mechanism only and are never evidence of agent capability or R1 evidence.
   */
  readonly provenance: typeof SCRIPTED;
  /** A scripted row is not simulated. A simulated row never counts toward any bar item. */
  readonly simulated: false;
}

function matches(
  expected: Expected,
  ok: boolean,
  code: RefusalCode | null,
  reasons: readonly string[],
) {
  if (expected.ok) return ok;
  if (ok || code !== expected.code) return false;
  return JSON.stringify([...reasons]) === JSON.stringify([...expected.reasons]);
}

/** Register every corpus plugin once and compare with its expected outcome. Offline, $0. */
export function runByoV1(
  root: string,
  entries: readonly ByoEntry[] = BYO_V1_ENTRIES,
): ByoResultRow[] {
  return entries.map((e) => {
    const r = registerPlugin(join(root, e.dir));
    const code = r.ok ? null : r.code;
    const reasons = r.ok ? [] : [...r.reasons];
    return {
      id: e.id,
      role: e.role,
      registered: r.ok,
      code,
      reasons,
      matches: matches(e.expected, r.ok, code, reasons),
      provenance: SCRIPTED,
      simulated: false,
    };
  });
}
