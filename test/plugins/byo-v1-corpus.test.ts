/**
 * byo-v1, the frozen registration corpus of capability track T (GitHub #861).
 *
 * capability-spec-2 §2 T, registration bar items 1 to 3:
 *  1. every planted bad plugin is refused at registration, each with its expected code;
 *  2. the correct example (csv-ledger) registers;
 *  3. a registered plugin whose files change is refused at use (`PLUGIN_CHANGED`).
 * And the freeze: the committed manifest matches the tree (each plugin's manifest SHA-256 and
 * tree hash), and the corpus covers every planted defect the spec lists.
 *
 * Every row here is scripted and offline: mechanism, never evidence.
 */
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BYO_V1_ENTRIES,
  BYO_V1_MANIFEST_PATH,
  buildByoV1Manifest,
  runByoV1,
  SPEC_DEFECTS,
} from "../../src/plugins/byo-v1/corpus.ts";
import {
  CORPUS_REGISTRATION_DESCRIBE,
  corpusRefusalItName,
} from "../../src/plugins/byo-v1/mutation-table.ts";
import { registerPlugin, runPluginOracle } from "../../src/plugins/host/registry.ts";
import { cleanupPlugins, tempDir, utf8 } from "./helpers.ts";

afterAll(cleanupPlugins);

const ROOT = resolve(import.meta.dirname, "..", "..");
const T = 120_000;

/** The byo-v1 "Task set" paragraph of capability-spec-2 §2 T, as one line. */
function specTaskSet(): string {
  const spec = readFileSync(join(ROOT, "docs/product/capability-spec-2.md"), "utf8");
  const t = spec.slice(spec.indexOf("### T. Bring your own app"));
  const start = t.indexOf("**Task set.** Registration corpus `byo-v1`");
  const end = t.indexOf("Reader experiment:", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return t.slice(start, end).replace(/\s+/g, " ");
}

describe("byo-v1 corpus: the freeze", () => {
  it("the committed manifest matches the tree (manifest SHA-256 and tree hash per plugin)", () => {
    const committed = JSON.parse(readFileSync(join(ROOT, BYO_V1_MANIFEST_PATH), "utf8"));
    expect(committed).toEqual(JSON.parse(JSON.stringify(buildByoV1Manifest(ROOT))));
  });

  it("every planted defect the spec lists is in the spec's byo-v1 paragraph and has a plugin", () => {
    const text = specTaskSet();
    for (const d of SPEC_DEFECTS) {
      expect(text, d).toContain(d);
      expect(
        BYO_V1_ENTRIES.some((e) => e.role === "bad" && e.defect === d),
        d,
      ).toBe(true);
    }
    // One correct example, named by the spec.
    expect(text).toContain("csv-ledger");
    expect(BYO_V1_ENTRIES.filter((e) => e.role === "correct").map((e) => e.id)).toEqual([
      "csv-ledger",
    ]);
  });

  it("every bad plugin has an expected refusal code; ids and directories are unique", () => {
    for (const e of BYO_V1_ENTRIES) expect(e.expected.ok, e.id).toBe(e.role === "correct");
    expect(new Set(BYO_V1_ENTRIES.map((e) => e.id)).size).toBe(BYO_V1_ENTRIES.length);
    expect(new Set(BYO_V1_ENTRIES.map((e) => e.dir)).size).toBe(BYO_V1_ENTRIES.length);
  });

  it("the manifest says the corpus is never evidence", () => {
    const m = buildByoV1Manifest(ROOT);
    expect(m).toMatchObject({ evidence: false, provenance: "scripted", simulated: false });
    expect(m.counts).toEqual({ total: 12, correct: 1, bad: 11 });
  });
});

describe(CORPUS_REGISTRATION_DESCRIBE, () => {
  // Each test registers only its own plugin, so the mutation proof can run one test alone.
  const row = (id: string) => {
    const e = BYO_V1_ENTRIES.find((x) => x.id === id);
    if (e === undefined) throw new Error(`no entry ${id}`);
    const [r] = runByoV1(ROOT, [e]);
    if (r === undefined) throw new Error(`no row ${id}`);
    return r;
  };

  it(
    "the correct example registers",
    () => {
      expect(row("csv-ledger")).toMatchObject({ registered: true, code: null, matches: true });
    },
    T,
  );

  for (const e of BYO_V1_ENTRIES.filter((x) => x.role === "bad"))
    it(
      corpusRefusalItName(e),
      () => {
        const r = row(e.id);
        expect(r.registered).toBe(false);
        if (e.expected.ok) throw new Error("a bad plugin must expect a refusal");
        expect(r.code).toBe(e.expected.code);
        expect(r.reasons).toEqual(e.expected.reasons);
        expect(r.matches).toBe(true);
      },
      T,
    );

  it(
    "100% of the planted bad plugins are refused, each with a code",
    () => {
      const bad = BYO_V1_ENTRIES.filter((e) => e.role === "bad").map((e) => row(e.id));
      expect(bad.length).toBe(11);
      expect(bad.filter((r) => !r.registered && r.code !== null).length).toBe(11);
      expect(bad.every((r) => r.provenance === "scripted" && r.simulated === false)).toBe(true);
    },
    T,
  );
});

describe("byo-v1 corpus: a changed plugin is refused at use (bar item 3)", () => {
  it(
    "the correct example, registered then edited: PLUGIN_CHANGED",
    () => {
      const dir = tempDir("myco-byo-v1-");
      cpSync(join(ROOT, "examples/plugins/csv-ledger"), dir, { recursive: true });
      const r = registerPlugin(dir);
      if (!r.ok) throw new Error(`setup: ${r.code}`);
      const doc = { fileName: "ledger.csv", bytes: utf8("x") };
      // Control: before the edit the registered plugin runs (the plugin, not the host, answers).
      expect(runPluginOracle(r.registration, doc, {})).toMatchObject({ codeSource: "plugin" });
      writeFileSync(join(dir, "README.md"), `${readFileSync(join(dir, "README.md"), "utf8")}\n`);
      expect(runPluginOracle(r.registration, doc, {})).toMatchObject({
        status: "uncertain",
        code: "PLUGIN_CHANGED",
        codeSource: "host",
      });
    },
    T,
  );
});
