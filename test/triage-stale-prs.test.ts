import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TriageReport } from "../scripts/triage-stale-prs.ts";

let temp: string;
const fixture = "test/fixtures/triage-stale-prs";

function triage(...args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/triage-stale-prs.ts", "--fixture", fixture, ...args],
    { encoding: "utf8" },
  );
}

function selection() {
  return ["--before", "2026-12-01"];
}

describe("stale PR triage", () => {
  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "myco-triage-test-"));
  });
  afterEach(() => {
    rmSync(temp, { recursive: true, force: true });
  });

  it("classifies each stale PR once, in bucket and priority order", () => {
    const result = triage(...selection(), "--json");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const data: TriageReport = JSON.parse(result.stdout);
    expect(data.counts).toEqual({
      "CLOSE-ON-MAIN": 2,
      "CLOSE-SUPERSEDED": 2,
      PORT: 4,
      "SYNC-AND-MERGE": 5,
      "REVIEW-PURPOSE": 1,
    });
    expect(data.rows.map(({ number }) => number)).toEqual([
      867, 876, 882, 890, 910, 915, 945, 907, 920, 930, 895, 940, 925, 900,
    ]);
    expect(data.rows).toEqual(
      expect.arrayContaining([
        // No Purpose line and no track tag: flagged for review, never closed automatically.
        expect.objectContaining({ number: 900, bucket: "REVIEW-PURPOSE" }),
        // An M2 or track tag ties a PR to M2 even without a Purpose line (m2-plan-draft section 7).
        expect.objectContaining({ number: 895, bucket: "SYNC-AND-MERGE" }),
        // Only the latest run of a check counts: a failure followed by a pass is not failing.
        expect.objectContaining({ number: 920, failingChecks: [] }),
        expect.objectContaining({ number: 907, attribution: true, bucket: "PORT", orderRank: 4 }),
        expect.objectContaining({ number: 915, attribution: true, bucket: "PORT" }),
        expect.objectContaining({
          number: 910,
          attribution: true,
          failingChecks: ["attribution guard", "unit tests"],
        }),
        expect.objectContaining({
          number: 920,
          tier: 1,
          reason: expect.stringContaining("fresh Tier 1 verification"),
        }),
        expect.objectContaining({
          number: 925,
          tier: 2,
          reason: expect.stringContaining("fresh Tier 2 verification"),
        }),
        expect.objectContaining({
          number: 930,
          tier: 0,
          failingChecks: [],
          reason: expect.stringContaining("merge on green"),
        }),
      ]),
    );
  });

  it("writes byte-identical Markdown and JSON for repeated runs", () => {
    const first = join(temp, "first.md");
    const second = join(temp, "second.md");
    const a = triage(...selection(), "--out", first, "--json");
    const b = triage(...selection(), "--out", second, "--json");
    expect([a.status, b.status]).toEqual([0, 0]);
    expect(a.stdout).toBe(b.stdout);
    const markdown = readFileSync(first, "utf8");
    expect(markdown).toBe(readFileSync(second, "utf8"));
    expect(markdown.split("\n")[0]).toMatch(/^Purpose: .*M2/);
    expect(markdown).toContain(
      "| #907 | Track A &#124; exporter | 0000038b | 0 | None | Yes | PORT |",
    );
  });

  it("refuses to overwrite an existing report", () => {
    const path = join(temp, "existing.md");
    expect(triage("--prs", "882", "--out", path).status).toBe(0);
    const original = readFileSync(path, "utf8");
    const retry = triage("--prs", "907", "--out", path, "--json");
    expect(retry.status).toBe(1);
    expect(retry.stderr).toContain("EEXIST");
    expect(retry.stdout).toBe("");
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("filters explicit numbers and supports an inclusive range for date selection", () => {
    const explicit = triage("--prs", "935,882,935,1200", "--json");
    const ranged = triage(...selection(), "--range", "882:907", "--json");
    expect([explicit.status, ranged.status]).toEqual([0, 0]);
    expect((JSON.parse(explicit.stdout) as TriageReport).rows.map((row) => row.number)).toEqual([
      882, 935,
    ]);
    expect((JSON.parse(ranged.stdout) as TriageReport).rows.map((row) => row.number)).toEqual([
      882, 890, 907, 895, 900,
    ]);
  });
});
