/**
 * t-v1 registration bar item 5 (GitHub #861): the mutation table stays in step with the tree.
 *
 * `scripts/byo-v1-mutation-proof.ts` runs the mutants (it edits src/ in place, so it is not run
 * in CI). This test keeps what it would run honest: every guard bar item 5 names has a mutant,
 * every anchor occurs exactly once in its file (so the mutant really applies to this tree),
 * every edit changes the file, and every killing test named exists in its file.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BYO_V1_ENTRIES } from "../../src/plugins/byo-v1/corpus.ts";
import {
  BAR_ITEM_5_GUARDS,
  CORPUS_REGISTRATION_DESCRIBE,
  corpusRefusalItName,
  MUTANTS,
} from "../../src/plugins/byo-v1/mutation-table.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("t-v1 mutation table (bar item 5)", () => {
  it("names exactly the guards of the spec's bar item 5", () => {
    const spec = read("docs/product/capability-spec-2.md").replace(/\s+/g, " ");
    const item5 = spec.slice(
      spec.indexOf("5. Mutation table:"),
      spec.indexOf("- **Reader experiment"),
    );
    expect(item5).toContain(
      "R5 check, host-derived corruptions, crash-as-catch, tree hash, sandbox flags and caps each disabled in turn",
    );
    for (const g of BAR_ITEM_5_GUARDS) expect(item5, g).toContain(g);
  });

  it("every guard has at least one mutant; ids are unique", () => {
    for (const g of BAR_ITEM_5_GUARDS)
      expect(
        MUTANTS.some((m) => m.guard === g),
        g,
      ).toBe(true);
    expect(new Set(MUTANTS.map((m) => m.id)).size).toBe(MUTANTS.length);
    expect(MUTANTS.length).toBe(16);
  });

  for (const m of MUTANTS)
    it(`${m.id}: every anchor occurs exactly once and the edits change the file`, () => {
      const files = new Map<string, string>();
      for (const e of m.edits) {
        const text = files.get(e.file) ?? read(e.file);
        expect(text.split(e.anchor).length - 1, `${e.file}: ${JSON.stringify(e.anchor)}`).toBe(1);
        expect(e.replacement).not.toBe(e.anchor);
        files.set(
          e.file,
          text.replace(e.anchor, () => e.replacement),
        );
      }
      for (const [file, text] of files) expect(text).not.toBe(read(file));
    });

  for (const m of MUTANTS)
    it(`${m.id}: the killing test exists (${m.killedBy.file})`, () => {
      const text = read(m.killedBy.file);
      const [describeName, itName, ...rest] = m.killedBy.name.split(" > ");
      expect(rest).toEqual([]);
      if (describeName === CORPUS_REGISTRATION_DESCRIBE) {
        expect(text).toContain("describe(CORPUS_REGISTRATION_DESCRIBE");
        expect(BYO_V1_ENTRIES.filter((e) => e.role === "bad").map(corpusRefusalItName)).toContain(
          itName,
        );
        return;
      }
      expect(text).toContain(`describe(${JSON.stringify(describeName)}`);
      // A literal it() name, or an it.each("%s ...") row whose name fills the placeholder.
      const literal = text.includes(JSON.stringify(itName));
      const each = /^(\w+) is denied$/.exec(itName ?? "");
      const row =
        each !== null && text.includes(`"${each[1]}",`) && text.includes('"%s is denied"');
      expect(literal || row, itName).toBe(true);
    });
});
