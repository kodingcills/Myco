/**
 * #923: pin the fr-v1 value verdict's tables (§5.1 tasks, §5.2 demonstration families) and its
 * counts (§1) to the frozen manifest `fr-v1-manifest.json` and to the fixture sizes from
 * `dataRowsForSeed`. A later edit of either side that makes them disagree fails here: task ids
 * and order, families, fixtures and their data-row counts, targets, the quoted name values,
 * the per-family task lists, and the keep/fix/cut counts.
 *
 * This reads the committed manifest file, never the builder: `fr-v1.test.ts` already holds that
 * the committed file equals `buildFrV1()`, and the verdict was written about the frozen file.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dataRowsForSeed } from "../../src/tasks/fixture.ts";
import { PREREG_DIR, ROOT } from "./helpers.ts";

const VERDICT_PATH = join(ROOT, "docs/benchmark/fr-v1-value-verdict-2026-11-29.md");

interface ManifestTask {
  taskId: string;
  demonstrationFamily: string;
  fixtureSeed: string;
  intent: { rowKey: string; column: string; newValue: string };
}
interface ManifestFamily {
  family: string;
  fixtureSeed: string;
}
interface Manifest {
  taskSetVersion: string;
  demonstrationFamilies: ManifestFamily[];
  tasks: ManifestTask[];
}

const manifest = JSON.parse(
  readFileSync(join(PREREG_DIR, "fr-v1-manifest.json"), "utf8"),
) as Manifest;
const verdict = readFileSync(VERDICT_PATH, "utf8");

/** The lines of one `### <heading>` section, up to the next heading of any level. */
function section(doc: string, heading: string): string[] {
  const lines = doc.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start < 0) throw new Error(`verdict section not found: ${heading}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,6} /.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The body rows of the first markdown table in `lines`, as trimmed cells. */
function tableRows(lines: string[]): string[][] {
  const isRow = (l: string): boolean => l.trim().startsWith("|");
  const first = lines.findIndex(isRow);
  if (first < 0) throw new Error("no markdown table in section");
  const after = lines.slice(first).findIndex((l) => !isRow(l));
  const table = after < 0 ? lines.slice(first) : lines.slice(first, first + after);
  // header, separator, then body rows
  expect(table.length).toBeGreaterThanOrEqual(2);
  expect(table[1]).toMatch(/^\|(\s*-+\s*\|)+\s*$/);
  return table.slice(2).map((l) =>
    l
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim()),
  );
}

const shortFamily = (family: string): string => {
  const m = /^record-edit:(\w+)$/.exec(family);
  if (!m?.[1]) throw new Error(`unexpected family id: ${family}`);
  return m[1];
};
const shortSeed = (seed: string): string => {
  const m = /^fr-v1-(a-\d{2}|b-\d{2})$/.exec(seed);
  if (!m?.[1]) throw new Error(`unexpected task fixture seed: ${seed}`);
  return m[1];
};
const taskNumber = (taskId: string): string => {
  const m = /^fr-v1-(\d{3})$/.exec(taskId);
  if (!m?.[1]) throw new Error(`unexpected task id: ${taskId}`);
  return m[1];
};
const verdictWord = (cell: string): string => {
  const m = /^(keep|fix|cut)\b/.exec(cell);
  if (!m?.[1]) throw new Error(`verdict cell does not start with keep, fix or cut: ${cell}`);
  return m[1];
};
const countOf = (words: string[], w: string): number => words.filter((x) => x === w).length;

const taskRows = tableRows(section(verdict, "### 5.1 fr-v1 tasks (30)"));
const familyRows = tableRows(section(verdict, "### 5.2 fr-v1 demonstration families (4)"));

describe("fr-v1 value verdict §5.1 is pinned to the manifest", () => {
  it("has one row per manifest task, in manifest order, with 11 cells each", () => {
    expect(manifest.taskSetVersion).toBe("fr-v1");
    expect(taskRows.map((r) => r[0])).toEqual(manifest.tasks.map((t) => t.taskId));
    for (const row of taskRows) expect(row).toHaveLength(11);
  });

  it("each row's family, fixture, fixture size and target match the manifest task", () => {
    manifest.tasks.forEach((t, i) => {
      const row = taskRows[i] as string[];
      expect(row[1], `${t.taskId} family`).toBe(shortFamily(t.demonstrationFamily));
      expect(row[2], `${t.taskId} fixture`).toBe(
        `${shortSeed(t.fixtureSeed)} (${dataRowsForSeed(t.fixtureSeed)})`,
      );
      expect(row[3], `${t.taskId} target`).toBe(`${t.intent.rowKey} / ${t.intent.column}`);
      // A task edits its family's column.
      expect(t.intent.column, `${t.taskId} column`).toBe(shortFamily(t.demonstrationFamily));
    });
  });

  it("the name rows quote the task's own value, and no other row quotes a REVISED value", () => {
    manifest.tasks.forEach((t, i) => {
      const realism = (taskRows[i] as string[])[4] as string;
      const quoted = realism.match(/`REVISED-\d+`/g) ?? [];
      if (t.intent.column === "name") {
        expect(quoted, `${t.taskId} realism`).toEqual([`\`${t.intent.newValue}\``]);
      } else {
        expect(quoted, `${t.taskId} realism`).toEqual([]);
      }
    });
  });
});

describe("fr-v1 value verdict §5.2 is pinned to the manifest", () => {
  it("has one row per manifest family, in manifest order", () => {
    expect(familyRows.map((r) => r[0])).toEqual(
      manifest.demonstrationFamilies.map((f) => `\`${f.family}\``),
    );
    for (const row of familyRows) expect(row).toHaveLength(9);
  });

  it("each row's demonstration fixture, its size and its task list match the manifest", () => {
    manifest.demonstrationFamilies.forEach((f, i) => {
      const row = familyRows[i] as string[];
      expect(row[1], `${f.family} fixture`).toBe(
        `\`${f.fixtureSeed}\` (${dataRowsForSeed(f.fixtureSeed)})`,
      );
      const tasks = manifest.tasks
        .filter((t) => t.demonstrationFamily === f.family)
        .map((t) => taskNumber(t.taskId));
      expect(row[2], `${f.family} tasks`).toBe(tasks.join(", "));
    });
  });

  it("the family task lists partition the manifest's tasks", () => {
    const listed = familyRows.flatMap((r) => (r[2] as string).split(", "));
    expect(listed.sort()).toEqual(manifest.tasks.map((t) => taskNumber(t.taskId)).sort());
  });
});

describe("fr-v1 value verdict states R3 and the spec citation without overstating them (#923)", () => {
  // Joined on whitespace so a re-wrap of the markdown neither hides nor fakes a phrase.
  const flat = verdict.replace(/\s+/g, " ");

  it("R3 and the §1 row read as an expectation: the hcu+shell baseline has not run", () => {
    expect(flat).not.toContain("The baseline fails on driving the GUI");
    expect(flat).not.toContain("**R3. The baseline fails on the GUI");
    expect(flat).toContain("We expect the baseline to fail on driving the GUI");
    expect(flat).toContain("**R3. We expect the baseline to fail on the GUI, not on the task.**");
    expect(flat).toContain("the hcu+shell baseline has not run");
    expect(flat).toContain(
      "The hcu+shell baseline has not run (`docs/research/m2-hcu-shell-arm.md:3`",
    );
  });

  it("the capability-spec citation says the strata were dropped, not that they exist", () => {
    expect(flat).not.toMatch(/capability-spec-2\.md:476-478` already names/);
    expect(flat).toContain("this split was dropped in favour of fr-v1");
  });

  it("says that run_workflow is not built yet, citing the r-v1 README", () => {
    expect(flat).toContain(
      "The `run_workflow` agent tool is not built yet: the r-v1 README lists it among the arms still to build (`docs/product/capability-prereg/r-v1/README.md:49`)",
    );
    const readme = readFileSync(join(PREREG_DIR, "README.md"), "utf8").split("\n");
    expect(readme[48]).toContain("the `run_workflow` agent tool");
  });

  it("P3 also gives the paper's 178-task figure", () => {
    const p3 = verdict.split("\n").find((l) => l.startsWith("| P3 |"));
    expect(p3).toContain("178-task figure");
  });
});

describe("fr-v1 value verdict counts agree with the tables and the manifest", () => {
  const taskVerdicts = taskRows.map((r) => verdictWord(r[10] as string));
  const familyVerdicts = familyRows.map((r) => verdictWord(r[8] as string));

  it("the §1 counts table states the tables' keep/fix/cut totals", () => {
    const brief = section(verdict, "## 1. Verdicts in brief");
    const countsAt = brief.findIndex((l) => l.startsWith("Counts by verdict"));
    expect(countsAt).toBeGreaterThanOrEqual(0);
    const counts = tableRows(brief.slice(countsAt));
    const byItem = new Map(counts.map((r) => [r[0], r.slice(1)]));
    const expectRow = (item: string, total: number, words: string[]): void => {
      expect(byItem.get(item), item).toEqual([
        String(total),
        String(countOf(words, "keep")),
        String(countOf(words, "fix")),
        String(countOf(words, "cut")),
      ]);
    };
    expectRow("fr-v1 tasks", manifest.tasks.length, taskVerdicts);
    expectRow(
      "fr-v1 demonstration families",
      manifest.demonstrationFamilies.length,
      familyVerdicts,
    );
    expect(counts).toHaveLength(2);
  });

  it("the §1 brief rows and the section headings state the same totals", () => {
    const brief = new Map(
      tableRows(section(verdict, "## 1. Verdicts in brief")).map((r) => [r[0], r[1] as string]),
    );
    const tasksBrief = brief.get(`${manifest.tasks.length} tasks`);
    expect(tasksBrief).toBeDefined();
    expect(tasksBrief).toMatch(
      new RegExp(
        `^Keep ${countOf(taskVerdicts, "keep")}, fix ${countOf(taskVerdicts, "fix")}, cut ${countOf(taskVerdicts, "cut")}\\.`,
      ),
    );
    const familiesBrief = brief.get(
      `${manifest.demonstrationFamilies.length} demonstration families`,
    );
    expect(familiesBrief).toBeDefined();
    expect(familiesBrief).toMatch(
      new RegExp(
        `^Keep ${countOf(familyVerdicts, "keep")}, fix ${countOf(familyVerdicts, "fix")}, cut ${countOf(familyVerdicts, "cut")}\\.`,
      ),
    );
    expect(verdict).toContain(`### 5.1 fr-v1 tasks (${manifest.tasks.length})`);
    expect(verdict).toContain(
      `### 5.2 fr-v1 demonstration families (${manifest.demonstrationFamilies.length})`,
    );
  });
});
