/**
 * The t-v2 pre-registration of capability track T (GitHub #861): the registration property,
 * capability-spec-2 §2 T. Status: **draft**.
 *
 * `docs/product/capability-prereg/t-v2/prereg.json` holds `{ schema, preregistration,
 * preregSha256 }`; the pre-registration hash is the SHA-256 of the canonical JSON (keys
 * sorted, no whitespace) of `preregistration`. `loadTV2Prereg` refuses, with a code, a file
 * whose hash, pinned files or spec bar text no longer match the tree.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const TV2_PREREG_PATH = "docs/product/capability-prereg/t-v2/prereg.json";
export const TV1_PREREG_SCHEMA = "myco.capability-prereg/1" as const;
export const SPEC_PATH = "docs/product/capability-spec-2.md";

export class TV1Refusal extends Error {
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

export const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");

/** The t-v2 pre-registration hash of a parsed `preregistration` member. */
export function tv1PreregSha256(preregistration: unknown): string {
  return sha256(canonicalJson(preregistration));
}

/** The hash of a whole parsed prereg.json file (the prereg-freeze check's hasher for t-v2). */
export function tv1FileHash(parsed: unknown): string {
  return tv1PreregSha256((parsed as { preregistration?: unknown }).preregistration);
}

/** The registration bar of capability-spec-2 §2 T, verbatim (the item list, 1 to 5). */
export function specRegistrationBar(specText: string): string {
  const at = specText.indexOf("### T. Bring your own app");
  if (at < 0) throw new TV1Refusal("SPEC_BAR_NOT_FOUND");
  const t = specText.slice(at);
  const start = t.indexOf("- **Registration (property, all must hold):**");
  const end = t.indexOf("- **Reader experiment", start);
  if (start < 0 || end < 0) throw new TV1Refusal("SPEC_BAR_NOT_FOUND");
  return t.slice(start, end).trimEnd();
}

export interface PinnedFile {
  readonly path: string;
  readonly sha256: string;
}

export interface TV1Preregistration {
  readonly track: "T";
  readonly version: "t-v1" | "t-v2";
  readonly status: "draft";
  readonly bar: { readonly text: string; readonly sha256: string };
  readonly corpus: {
    readonly version: "byo-v1";
    readonly manifest: PinnedFile;
    readonly counts: { readonly total: number; readonly correct: number; readonly bad: number };
  };
  readonly mutationTable: {
    readonly table: PinnedFile;
    readonly proof: PinnedFile;
    readonly mutants: number;
  };
  readonly analysis: { readonly script: PinnedFile; readonly modules: readonly PinnedFile[] };
  /** The conformance runner (#1044): the one writer of t-v2 results files. */
  readonly conformance: { readonly script: PinnedFile; readonly modules: readonly PinnedFile[] };
  readonly leadRulingPending: readonly string[];
  readonly [k: string]: unknown;
}

export interface TV1PreregFile {
  readonly schema: typeof TV1_PREREG_SCHEMA;
  readonly preregistration: TV1Preregistration;
  readonly preregSha256: string;
}

/** Every file the pre-registration pins, with its pinned SHA-256. */
export function pinnedFiles(p: TV1Preregistration): PinnedFile[] {
  return [
    p.corpus.manifest,
    p.mutationTable.table,
    p.mutationTable.proof,
    p.analysis.script,
    ...p.analysis.modules,
    p.conformance.script,
    ...p.conformance.modules,
  ];
}

/**
 * Load the committed t-v2 pre-registration and check it against the tree. Refuses with a
 * code: `PREREG_UNREADABLE`, `PREREG_HASH_MISMATCH` (the recorded hash is not the hash of the
 * content), `PINNED_FILE_CHANGED` (a pinned file's bytes differ), `SPEC_BAR_CHANGED` (the bar
 * in the spec is not the pinned text).
 */
export function loadTV2Prereg(root: string): { file: TV1PreregFile; hash: string } {
  let file: TV1PreregFile;
  try {
    file = JSON.parse(readFileSync(join(root, TV2_PREREG_PATH), "utf8")) as TV1PreregFile;
  } catch {
    throw new TV1Refusal("PREREG_UNREADABLE");
  }
  if (file?.schema !== TV1_PREREG_SCHEMA || file.preregistration?.version !== "t-v2")
    throw new TV1Refusal("PREREG_UNREADABLE");
  const hash = tv1PreregSha256(file.preregistration);
  if (file.preregSha256 !== hash) throw new TV1Refusal("PREREG_HASH_MISMATCH");
  for (const f of pinnedFiles(file.preregistration)) {
    let actual: string | null = null;
    try {
      actual = sha256(readFileSync(join(root, f.path)));
    } catch {
      actual = null;
    }
    if (actual !== f.sha256) throw new TV1Refusal("PINNED_FILE_CHANGED");
  }
  const bar = specRegistrationBar(readFileSync(join(root, SPEC_PATH), "utf8"));
  if (bar !== file.preregistration.bar.text || sha256(bar) !== file.preregistration.bar.sha256)
    throw new TV1Refusal("SPEC_BAR_CHANGED");
  return { file, hash };
}
