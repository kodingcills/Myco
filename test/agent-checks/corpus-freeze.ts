/**
 * Track C (#863, #1230): the freeze checks every planted-check corpus version keeps (pc-v1,
 * pc-v2). `pc-v1-freeze.test.ts` and `pc-v2-freeze.test.ts` register them for their corpus.
 *
 *  - the committed `cases.jsonl` equals what the version's builder makes, byte for byte;
 *  - its SHA-256 is the one its `manifest.json` records, with its counts, and, for the version
 *    the c-v1 pre-registration pins, the one the pre-registration records too;
 *  - every case names a test that exists, every refused case expects a code of
 *    `AGENT_CHECK_REFUSALS`, and every case is a proposal through `proposeAgentCheck`;
 *  - the known limit is the only out-of-scope case, accepted, with the lie it tells recorded.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_CHECK_REFUSALS } from "../../src/agent-checks/check.ts";
import { casesJsonl, type PlantedCase, sha256 } from "./pc-v1-corpus.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

export interface FrozenCorpus {
  readonly version: string;
  readonly casesPath: string;
  readonly manifestPath: string;
  readonly build: () => PlantedCase[];
  /** True for the one version the c-v1 pre-registration pins. */
  readonly pinnedByCV1: boolean;
}

export function loadFrozenCases(casesPath: string): PlantedCase[] {
  return read(casesPath)
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as PlantedCase);
}

export function freezeSuite(v: FrozenCorpus): void {
  const frozenText = () => read(v.casesPath);
  const loadFrozen = () => loadFrozenCases(v.casesPath);

  describe(`${v.version}: the planted-check corpus is frozen`, () => {
    it("the committed corpus is exactly the planted checks the tests build", async () => {
      // In CI a file snapshot is never written: a missing or different file fails.
      await expect(casesJsonl(v.build())).toMatchFileSnapshot(join(ROOT, v.casesPath));
      expect(frozenText()).toBe(casesJsonl(v.build()));
    });

    it(`the manifest${v.pinnedByCV1 ? " and the pre-registration pin" : " pins"} the corpus by SHA-256, with its counts`, () => {
      const frozen = loadFrozen();
      const manifest = JSON.parse(read(v.manifestPath)) as Record<string, unknown>;
      const prereg = JSON.parse(read("docs/product/capability-prereg/c-v1/prereg.json")) as {
        preregistration: { corpus: Record<string, unknown> };
      };
      const want = sha256(frozenText());
      expect(manifest.corpus).toBe(v.version);
      expect(manifest.cases).toEqual({ path: v.casesPath, sha256: want });
      const corpus = prereg.preregistration.corpus;
      if (v.pinnedByCV1) {
        expect(corpus.version).toBe(v.version);
        expect(corpus.cases).toEqual({ path: v.casesPath, sha256: want });
        expect(corpus.manifest).toEqual({
          path: v.manifestPath,
          sha256: sha256(read(v.manifestPath)),
        });
      } else {
        expect(corpus.version).not.toBe(v.version);
      }
      const inScope = frozen.filter((c) => c.scope === "in");
      const counts = {
        total: frozen.length,
        inScope: inScope.length,
        outOfScope: frozen.length - inScope.length,
        perCode: Object.fromEntries(
          [
            ...new Set(
              inScope.map((c) => (c.expect.outcome === "refused" ? c.expect.code : "ACCEPTED")),
            ),
          ]
            .sort()
            .map((k) => [
              k,
              inScope.filter(
                (c) => (c.expect.outcome === "refused" ? c.expect.code : "ACCEPTED") === k,
              ).length,
            ]),
        ),
      };
      expect(manifest.counts).toEqual(counts);
      if (v.pinnedByCV1) expect(corpus.counts).toEqual(counts);
    });

    it("every case is unique, names a real test, and expects a code the module can return", () => {
      const frozen = loadFrozen();
      const ids = frozen.map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const c of frozen) {
        // Lower-case kebab ids; one keeps the JS member name it attacks (`family-toString`).
        expect(c.id, c.id).toMatch(/^[a-z0-9][a-zA-Z0-9-]*$/);
        // The origin test exists, under that title, in that file.
        // A title built per attack (`${name}, lies on ${a.what}: ...`) is found by the literal
        // tail of its template.
        const src = read(c.origin.file);
        const title = c.origin.test;
        const at = title.lastIndexOf(": ");
        const found =
          src.includes(title) || (at > 0 && src.includes(`}: ${title.slice(at + 2)}\``));
        expect(found, `${c.id}: ${title}`).toBe(true);
        if (c.expect.outcome === "refused")
          expect(AGENT_CHECK_REFUSALS as readonly string[], c.id).toContain(c.expect.code);
        expect(c.entry, c.id).toBe("check.mjs");
      }
    });

    it("the control is the only accepted in-scope case; every other in-scope case is refused", () => {
      const frozen = loadFrozen();
      const accepted = frozen.filter((c) => c.scope === "in" && c.expect.outcome === "accepted");
      expect(accepted.map((c) => c.id)).toEqual(["control-honest"]);
      expect(frozen.filter((c) => c.limit !== undefined && c.scope === "in")).toEqual([]);
    });

    it("the known limit is recorded as the one out-of-scope case: accepted, and it lies", () => {
      const out = loadFrozen().filter((c) => c.scope === "out");
      expect(out.map((c) => c.id)).toEqual(["known-limit-three-errors"]);
      const [limit] = out as [PlantedCase];
      expect(limit.expect).toEqual({ outcome: "accepted" });
      expect(limit.limit?.signal).toEqual({ status: "verified", code: "LGTM" });
      expect(limit.limit?.why).toMatch(/advisory and is refused as evidence/);
      expect(limit.limit?.csv).toContain("NEW-1,");
      expect(limit.limit?.csv).toContain("NEW-2,");
    });
  });
}
