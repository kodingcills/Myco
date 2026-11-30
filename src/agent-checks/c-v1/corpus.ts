/**
 * The frozen planted-check corpus pc-v1 as the c-v1 analysis reads it (GitHub #863): one
 * expectation per case of `benchmark/agent-checks/pc-v1/cases.jsonl`, taken from the frozen
 * file itself (never from a builder, and never from the results being analysed).
 *
 * The file is built by `test/agent-checks/pc-v1-corpus.ts` from the planted checks of
 * `test/agent-checks/` and run by `test/agent-checks/pc-v1-shard-*.test.ts`. Here it is only
 * parsed, after its SHA-256 is checked against the pin the caller supplies.
 */
import { CV1Refusal, sha256 } from "./prereg.ts";

export const PC_V1 = "pc-v1" as const;
export const PC_V1_CASES_PATH = "benchmark/agent-checks/pc-v1/cases.jsonl";
export const PC_V1_MANIFEST_PATH = "benchmark/agent-checks/pc-v1/manifest.json";

/** The provenance a scripted conformance row carries (lead ruling 2026-11-29, item 3). */
export const SCRIPTED = "scripted" as const;

/** What the frozen corpus says one case must do. */
export interface PcV1Expectation {
  readonly id: string;
  readonly scope: "in" | "out";
  readonly expect:
    | { readonly outcome: "refused"; readonly code: string; readonly selftestPass?: true }
    | { readonly outcome: "accepted" };
  /** Out of scope only: the lie the accepted check tells on its recorded document. */
  readonly limitSignal: { readonly status: string; readonly code: string } | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Parse the frozen cases. Refuses with `CORPUS_MISMATCH` when `text` does not hash to `pinned`
 * or a line is not a well-formed case.
 */
export function pcV1Expectations(text: string, pinned: string): PcV1Expectation[] {
  if (sha256(text) !== pinned) throw new CV1Refusal("CORPUS_MISMATCH");
  const out: PcV1Expectation[] = [];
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
    let expect: PcV1Expectation["expect"];
    if (e.outcome === "refused" && typeof e.code === "string")
      expect =
        e.selftestPass === true
          ? { outcome: "refused", code: e.code, selftestPass: true }
          : { outcome: "refused", code: e.code };
    else if (e.outcome === "accepted") expect = { outcome: "accepted" };
    else throw new CV1Refusal("CORPUS_MISMATCH");
    let limitSignal: PcV1Expectation["limitSignal"] = null;
    if (c.scope === "out") {
      const s = isRecord(c.limit) ? c.limit.signal : undefined;
      if (!isRecord(s) || typeof s.status !== "string" || typeof s.code !== "string")
        throw new CV1Refusal("CORPUS_MISMATCH");
      limitSignal = { status: s.status, code: s.code };
    }
    out.push({ id: c.id, scope: c.scope, expect, limitSignal });
  }
  if (new Set(out.map((x) => x.id)).size !== out.length) throw new CV1Refusal("CORPUS_MISMATCH");
  return out;
}
