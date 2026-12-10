/**
 * Track C, c-v1 (#863): the mutation table stays in step with the tree. Every anchor occurs
 * exactly once in its file (so `scripts/c-v1-mutation-proof.ts` mutates exactly one place),
 * every guard of c-v1 bar item 4 has a mutant, and every named killer test exists under that
 * exact name. The proof itself (each mutant applied, its killer run alone and failing) is not
 * run in CI: it edits the source in place; its result is in the PR.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BAR_ITEMS_DESCRIBE,
  CV1_GUARDS,
  MUTANTS,
  PROVENANCE_DESCRIBE,
} from "../../src/agent-checks/c-v1/mutation-table.ts";
import { frozenCases, SHARDS, shardOf } from "./pc-v2-run.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("c-v1 mutation table", () => {
  it("has unique ids, and every anchor occurs exactly once and is really changed", () => {
    expect(new Set(MUTANTS.map((m) => m.id)).size).toBe(MUTANTS.length);
    for (const m of MUTANTS) {
      expect(m.edits.length, m.id).toBeGreaterThan(0);
      for (const e of m.edits) {
        expect(read(e.file).split(e.anchor).length - 1, `${m.id}: ${e.file}`).toBe(1);
        expect(e.replacement, m.id).not.toBe(e.anchor);
      }
    }
  });

  it("covers every guard of bar item 4, and nothing else", () => {
    expect([...new Set(MUTANTS.map((m) => m.guard))].sort()).toEqual([...CV1_GUARDS].sort());
  });

  it("names, for each planted-check guard, a frozen pc-v2 case in the shard that runs it", () => {
    const cases = frozenCases();
    const planted = MUTANTS.filter((x) => x.killedBy.file.includes("pc-v2-shard-"));
    // No mutant may still name a pc-v1 shard: c-v1 pins pc-v2, and pc-v1 is no longer run.
    expect(MUTANTS.filter((x) => /pc-v1/.test(`${x.killedBy.file} ${x.killedBy.name}`))).toEqual(
      [],
    );
    expect(planted.length).toBeGreaterThan(0);
    for (const m of planted) {
      const match = /^pc-v2 conformance, shard (\d) of (\d) > pc-v2 (.+)$/.exec(m.killedBy.name);
      expect(match, m.id).not.toBeNull();
      const [, shard, of, id] = match as RegExpExecArray;
      expect(Number(of)).toBe(SHARDS);
      const index = cases.findIndex((c) => c.id === id);
      expect(index, `${m.id}: ${id}`).toBeGreaterThanOrEqual(0);
      expect(Number(shard), m.id).toBe(shardOf(index) + 1);
      expect(m.killedBy.file).toBe(`test/agent-checks/pc-v2-shard-${shard}.test.ts`);
      expect(read(m.killedBy.file)).toContain(`conformanceShard(${shardOf(index)})`);
    }
  });

  it("names, for each provenance guard, a test of the c-v1 analysis that exists", () => {
    const prov = MUTANTS.filter((m) => m.guard === "provenance");
    expect(prov.length).toBeGreaterThan(0);
    for (const m of prov) {
      expect(m.killedBy.file).toBe("test/agent-checks/c-v1-analysis.test.ts");
      const prefix = `${PROVENANCE_DESCRIBE} > `;
      expect(m.killedBy.name.startsWith(prefix), m.id).toBe(true);
      const it = m.killedBy.name.slice(prefix.length);
      expect(read(m.killedBy.file), m.id).toContain(`it("${it}"`);
    }
  });

  it("names, for each bar-item check, a test of the c-v1 analysis that exists", () => {
    const bar = MUTANTS.filter((m) => m.guard === "bar-item checks");
    expect(bar.map((m) => m.id)).toEqual([
      "refusal-signal-ignored",
      "accepted-without-r5",
      "signal-advisory-unchecked",
      "signal-label-unchecked",
      "table-count-unchecked",
      "refusal-outcome-unchecked",
      "acceptance-outcome-unchecked",
      "control-status-unchecked",
      "limit-code-unchecked",
      "limit-evidence-unchecked",
      "unmanifested-claim-accepted",
    ]);
    for (const m of bar) {
      expect(m.killedBy.file).toBe("test/agent-checks/c-v1-analysis.test.ts");
      expect(
        m.edits.every((e) => e.file === "src/agent-checks/c-v1/analysis.ts"),
        m.id,
      ).toBe(true);
      const prefix = `${BAR_ITEMS_DESCRIBE} > `;
      expect(m.killedBy.name.startsWith(prefix), m.id).toBe(true);
      const it = m.killedBy.name.slice(prefix.length);
      expect(read(m.killedBy.file), m.id).toContain(`it("${it}"`);
    }
  });

  it("names, for every other guard, a describe and test that exist in the named file", () => {
    const others = MUTANTS.filter(
      (m) =>
        !m.killedBy.file.includes("pc-v2-shard-") &&
        m.guard !== "provenance" &&
        m.guard !== "bar-item checks",
    );
    for (const m of others) {
      const [describe, it, ...rest] = m.killedBy.name.split(" > ");
      expect(rest, m.id).toEqual([]);
      const src = read(m.killedBy.file);
      expect(src, m.id).toContain(`describe("${describe}"`);
      expect(src, m.id).toContain(`"${it}"`);
    }
  });

  it("only mutates the guards' own files", () => {
    const files = new Set(MUTANTS.flatMap((m) => m.edits.map((e) => e.file)));
    expect([...files].sort()).toEqual([
      "scripts/c-v1-analysis.ts",
      "src/agent-checks/c-v1/analysis.ts",
      "src/agent-checks/check.ts",
      "src/plugins/host/registry.ts",
    ]);
  });
});
