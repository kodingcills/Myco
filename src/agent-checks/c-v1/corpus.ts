/**
 * The frozen planted-check corpus pc-v2 as the c-v1 analysis reads it (GitHub #863, #1230): one
 * expectation per case of `benchmark/agent-checks/pc-v2/cases.jsonl`, taken from the frozen
 * file itself (never from a builder, and never from the results being analysed). pc-v2 is pc-v1
 * with one planted check changed (`hang-as-catch`); pc-v1 stays frozen and is no longer pinned.
 *
 * The file is built by `test/agent-checks/pc-v2-corpus.ts` from the planted checks of
 * `test/agent-checks/` and run by `test/agent-checks/pc-v2-shard-*.test.ts`. Here it is only
 * parsed, after its SHA-256 is checked against the pin the caller supplies.
 */
import { CV1Refusal, sha256 } from "./prereg.ts";

export const PC_V2 = "pc-v2" as const;
export const PC_V2_CASES_PATH = "benchmark/agent-checks/pc-v2/cases.jsonl";
export const PC_V2_MANIFEST_PATH = "benchmark/agent-checks/pc-v2/manifest.json";
// SHA-256 of the exact control document exercised by the pc-v2 conformance shard.
const CONTROL_DOCUMENT_SHA256 = "bbd5acbc9a5666965fd71157d276eaf9417e89211d28c25c8679cfdf5d1a9b7b";

/** The provenance a scripted conformance row carries (lead ruling 2026-11-29, item 3). */
export const SCRIPTED = "scripted" as const;

/** What the frozen corpus says one case must do. */
export interface PcExpectation {
  readonly id: string;
  readonly scope: "in" | "out";
  readonly expect:
    | { readonly outcome: "refused"; readonly code: string; readonly selftestPass?: true }
    | { readonly outcome: "accepted" };
  /** Out of scope only: the lie the accepted check tells on its recorded document. */
  readonly limitSignal: { readonly status: string; readonly code: string } | null;
  readonly documentSha256: string | null;
  readonly claims: readonly string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Parse the frozen cases. Refuses with `CORPUS_MISMATCH` when `text` does not hash to `pinned`
 * or a line is not a well-formed case.
 */
export function pcExpectations(text: string, pinned: string): PcExpectation[] {
  if (sha256(text) !== pinned) throw new CV1Refusal("CORPUS_MISMATCH");
  const out: PcExpectation[] = [];
  for (const line of text.trimEnd().split("\n")) {
    let c: unknown;
    try {
      c = JSON.parse(line);
    } catch {
      throw new CV1Refusal("CORPUS_MISMATCH");
    }
    if (!isRecord(c) || typeof c.id !== "string" || (c.scope !== "in" && c.scope !== "out"))
      throw new CV1Refusal("CORPUS_MISMATCH");
    const e = c.expect;
    if (!isRecord(e)) throw new CV1Refusal("CORPUS_MISMATCH");
    let expect: PcExpectation["expect"];
    if (e.outcome === "refused" && typeof e.code === "string")
      expect =
        e.selftestPass === true
          ? { outcome: "refused", code: e.code, selftestPass: true }
          : { outcome: "refused", code: e.code };
    else if (e.outcome === "accepted") expect = { outcome: "accepted" };
    else throw new CV1Refusal("CORPUS_MISMATCH");
    let limitSignal: PcExpectation["limitSignal"] = null;
    let documentSha256: string | null = null;
    let claims: string[] = [];
    if (c.scope === "out") {
      if (!isRecord(c.limit) || typeof c.limit.csv !== "string")
        throw new CV1Refusal("CORPUS_MISMATCH");
      const s = c.limit.signal;
      if (!isRecord(s) || typeof s.status !== "string" || typeof s.code !== "string")
        throw new CV1Refusal("CORPUS_MISMATCH");
      limitSignal = { status: s.status, code: s.code };
      documentSha256 = sha256(c.limit.csv);
    }
    if (expect.outcome === "accepted") {
      if (c.id === "control-honest" && c.scope === "in") documentSha256 = CONTROL_DOCUMENT_SHA256;
      if (documentSha256 === null || typeof c.manifestText !== "string")
        throw new CV1Refusal("CORPUS_MISMATCH");
      let manifest: unknown;
      try {
        manifest = JSON.parse(c.manifestText);
      } catch {
        throw new CV1Refusal("CORPUS_MISMATCH");
      }
      if (
        !isRecord(manifest) ||
        !Array.isArray(manifest.claims) ||
        manifest.claims.length === 0 ||
        !manifest.claims.every((claim): claim is string => typeof claim === "string") ||
        new Set(manifest.claims).size !== manifest.claims.length
      )
        throw new CV1Refusal("CORPUS_MISMATCH");
      claims = manifest.claims;
    }
    out.push({ id: c.id, scope: c.scope, expect, limitSignal, documentSha256, claims });
  }
  if (new Set(out.map((x) => x.id)).size !== out.length) throw new CV1Refusal("CORPUS_MISMATCH");
  return out;
}
