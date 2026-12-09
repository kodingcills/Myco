/**
 * The c-v1 pre-registration of capability track C, agent-written checks (GitHub #863): a
 * property bar over the frozen planted-check corpus pc-v2 (pc-v1 until #1230). Status: **draft**.
 *
 * Track C has no section in the capability specs, so its bar is proposed here, in the shape of
 * capability-spec-2 §1.1 (a frozen conformance corpus, 100% of in-scope cases, a mutation
 * table, out-of-scope cases stated), and its ratification is pending.
 *
 * `docs/product/capability-prereg/c-v1/prereg.json` holds `{ schema, preregistration,
 * preregSha256 }`; the pre-registration hash is the SHA-256 of the canonical JSON (keys
 * sorted, no whitespace) of `preregistration`. `loadCV1Prereg` refuses, with a code, a file
 * whose hash, bar hash or pinned files no longer match the tree.
 *
 * Nothing here is imported by `src/agent-checks/check.ts`: it is analysis tooling, and an
 * agent-written check is never the grader.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const CV1_PREREG_PATH = "docs/product/capability-prereg/c-v1/prereg.json";
export const CV1_PREREG_SCHEMA = "myco.capability-prereg/1" as const;

export class CV1Refusal extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** Canonical JSON: object keys sorted, no whitespace. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

export const sha256 = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

/** The c-v1 pre-registration hash of a parsed `preregistration` member. */
export function cv1PreregSha256(preregistration: unknown): string {
  return sha256(canonicalJson(preregistration));
}

/** The hash of a whole parsed prereg.json file (the prereg-freeze check's hasher for c-v1). */
export function cv1FileHash(parsed: unknown): string {
  return cv1PreregSha256((parsed as { preregistration?: unknown }).preregistration);
}

export interface PinnedFile {
  readonly path: string;
  readonly sha256: string;
}

export interface CV1Counts {
  readonly total: number;
  readonly inScope: number;
  readonly outOfScope: number;
  readonly perCode: Readonly<Record<string, number>>;
}

export interface CV1Preregistration {
  readonly track: "C";
  readonly version: "c-v1";
  readonly status: "draft";
  readonly bar: { readonly text: string; readonly sha256: string };
  readonly corpus: {
    readonly version: "pc-v2";
    readonly cases: PinnedFile;
    readonly manifest: PinnedFile;
    readonly counts: CV1Counts;
  };
  readonly mutationTable: {
    readonly table: PinnedFile;
    readonly proof: PinnedFile;
    readonly mutants: number;
  };
  readonly analysis: { readonly script: PinnedFile; readonly modules: readonly PinnedFile[] };
  readonly leadRulingPending: readonly string[];
  readonly [k: string]: unknown;
}

export interface CV1PreregFile {
  readonly schema: typeof CV1_PREREG_SCHEMA;
  readonly preregistration: CV1Preregistration;
  readonly preregSha256: string;
}

/** Every file the pre-registration pins, with its pinned SHA-256. */
export function pinnedFiles(p: CV1Preregistration): PinnedFile[] {
  return [
    p.corpus.cases,
    p.corpus.manifest,
    p.mutationTable.table,
    p.mutationTable.proof,
    p.analysis.script,
    ...p.analysis.modules,
  ];
}

/**
 * Load the committed c-v1 pre-registration and check it against the tree. Refuses with a
 * code: `PREREG_UNREADABLE`, `PREREG_HASH_MISMATCH` (the recorded hash is not the hash of the
 * content), `BAR_HASH_MISMATCH` (the bar text is not the pinned bar hash), `PINNED_FILE_CHANGED`
 * (a pinned file's bytes differ).
 */
export function loadCV1Prereg(root: string): { file: CV1PreregFile; hash: string } {
  return readCV1Prereg((path) => readFileSync(join(root, path)));
}

/** Validate the pre-registration and its pins with a single source of file bytes. */
export function readCV1Prereg(read: (path: string) => Buffer): {
  file: CV1PreregFile;
  hash: string;
} {
  let file: CV1PreregFile;
  try {
    file = JSON.parse(read(CV1_PREREG_PATH).toString("utf8")) as CV1PreregFile;
  } catch {
    throw new CV1Refusal("PREREG_UNREADABLE");
  }
  if (
    file?.schema !== CV1_PREREG_SCHEMA ||
    typeof file.preregistration !== "object" ||
    file.preregistration === null
  )
    throw new CV1Refusal("PREREG_UNREADABLE");
  const hash = cv1PreregSha256(file.preregistration);
  if (file.preregSha256 !== hash) throw new CV1Refusal("PREREG_HASH_MISMATCH");
  const bar = file.preregistration.bar;
  if (typeof bar?.text !== "string" || sha256(bar.text) !== bar.sha256)
    throw new CV1Refusal("BAR_HASH_MISMATCH");
  for (const f of pinnedFiles(file.preregistration)) {
    let actual: string;
    try {
      actual = sha256(read(f.path));
    } catch {
      throw new CV1Refusal("PINNED_FILE_CHANGED");
    }
    if (actual !== f.sha256) throw new CV1Refusal("PINNED_FILE_CHANGED");
  }
  return { file, hash };
}
