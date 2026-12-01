/**
 * #897 (Track U Q2): the fast-desktops ranking memo keeps its own evidence legend.
 * A claim not read in primary text must carry UNVERIFIED next to its kind
 * (verifier round 1 on #916, B1 and B2).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const DOC = readFileSync(
  join(ROOT, "docs", "research", "fast-desktops", "q2-techniques.md"),
  "utf8",
);
const BODY = DOC.slice(0, DOC.indexOf("\n## Sources"));
/** The memo's claims: everything after the legend and before the source list. */
const CLAIMS = BODY.slice(BODY.indexOf("\n## 0."));
const SOURCES = DOC.slice(DOC.indexOf("\n## Sources"));

/** Sources the memo lists as read only through a search summary. */
const SEARCH_ONLY_HEADING = "**Vendor documentation (search summary only";
const SEARCH_ONLY_SUBJECTS = ["Red Hat", "Hyper-V", "Windows Sandbox"];

/**
 * The unit a label applies to: a non-table line, a table cell, or a whole table row
 * whose first cell names a search-summary-only subject (a §5.1 row is about one product).
 */
function units(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    if (!line.startsWith("|")) return [line];
    const cells = line.split(" | ");
    return SEARCH_ONLY_SUBJECTS.some((s) => cells[0]?.includes(s)) ? [line] : cells;
  });
}

/** Every evidence label of kind V or P in a unit, e.g. "[V]" or "[P, UNVERIFIED]". */
function labels(unit: string): string[] {
  return unit.match(/\*\*\[[VP](?:, [^\]]+)?\]\*\*/g) ?? [];
}

describe("docs/research/fast-desktops/q2-techniques.md evidence labels", () => {
  it("the legend's stated count matches its rows", () => {
    const legend = DOC.slice(
      DOC.indexOf("| label | meaning |"),
      DOC.indexOf("\n\n", DOC.indexOf("| label | meaning |")),
    );
    const rows = legend.split("\n").filter((l) => l.startsWith("| **")).length;
    const words = ["zero", "one", "two", "three", "four", "five", "six", "seven"];
    expect(BODY).toContain(`one of ${words[rows]} kinds`);
  });

  it("no paper claim carries a bare [P]: no paper text was read (§9)", () => {
    const bare = units(CLAIMS).filter((u) => labels(u).some((l) => l === "**[P]**"));
    expect(bare).toEqual([]);
  });

  it("every search-summary note in a table carries UNVERIFIED in the note or the label just before it", () => {
    const rows = CLAIMS.split("\n").filter((l) => l.startsWith("|"));
    const notes: string[] = [];
    for (const row of rows) {
      for (const m of row.matchAll(/search summar/gi)) {
        const open = row.lastIndexOf("(", m.index);
        const close = row.indexOf(")", m.index);
        // The parenthesised note, plus the label written right before it, if any.
        notes.push(row.slice(Math.max(0, open - 25), close + 1));
      }
    }
    expect(notes.length).toBeGreaterThan(0);
    for (const note of notes) expect(note, note).toContain("UNVERIFIED");
  });

  it("claims about search-summary-only sources never carry a bare [V]", () => {
    expect(SOURCES).toContain(SEARCH_ONLY_HEADING);
    const hits = units(CLAIMS).filter(
      (u) => SEARCH_ONLY_SUBJECTS.some((s) => u.includes(s)) && labels(u).length > 0,
    );
    expect(hits.length).toBeGreaterThanOrEqual(SEARCH_ONLY_SUBJECTS.length);
    for (const unit of hits) {
      for (const label of labels(unit)) expect(label, unit).toContain("UNVERIFIED");
    }
  });

  it("Cloud Hypervisor's snapshot row states the n-2 guarantee from its primary text (B1)", () => {
    const row = CLAIMS.split("\n").find((l) => l.startsWith("| Cloud Hypervisor |"));
    expect(row).toBeDefined();
    expect(row).not.toMatch(/not supported across versions/i);
    expect(row).toContain('("n-2")');
    expect(row).toContain("README.md:281-283");
    expect(row).toContain("docs/live_migration.md:396-403");
    expect(row).toContain("cloud-hypervisor/cloud-hypervisor@");
    const searchOnly = SOURCES.slice(SOURCES.indexOf(SEARCH_ONLY_HEADING));
    const searchOnlyList = searchOnly.slice(0, searchOnly.indexOf("\n\n"));
    expect(searchOnlyList).not.toContain("Cloud Hypervisor");
  });
});
