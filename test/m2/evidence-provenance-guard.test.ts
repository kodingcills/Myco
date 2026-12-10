import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

// CLAUDE.md §6: simulated, MOCK, smoke and plumbing rows are never evidence.
// `scripts/m2-evidence-check.ts --all` checks every committed m2 evidence pack. It also
// runs in `m2 evidence and scorecard`, which is not a required check; this file runs it
// in the required `check` job (its name puts it in the safety set, so every PR runs it).
//
// Scope: the committed packs under docs/research/experiments/m2-*. Not covered here:
// directories without the m2- prefix (the script does not read them), and rows that never
// become a committed pack (the R1 bar's own refusals are tested under test/benchmark/).

const repo = resolve(import.meta.dirname, "..", "..");
const experiments = join(repo, "docs", "research", "experiments");
const tsx = join(repo, "node_modules", ".bin", "tsx");

function check(root?: string): { status: number | null; out: string } {
  const args = [join(repo, "scripts", "m2-evidence-check.ts"), "--all"];
  if (root !== undefined) args.push("--root", root);
  const res = spawnSync(tsx, args, { cwd: repo, encoding: "utf8", timeout: 120_000 });
  return { status: res.status, out: `${res.stdout}\n${res.stderr}` };
}

const packs = readdirSync(experiments)
  .filter((e) => e.startsWith("m2-") && statSync(join(experiments, e)).isDirectory())
  .sort();

function rowFiles(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f !== "ungraded.jsonl");
}

/** A copy of one committed pack, alone under a fresh root, with `plant` applied. */
function planted(pack: string, plant: (dir: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), "evidence-guard-"));
  const dir = join(root, pack);
  cpSync(join(experiments, pack), dir, { recursive: true });
  plant(dir);
  return root;
}

function setOnFirstRow(dir: string, key: string, value: unknown): void {
  const file = join(dir, rowFiles(dir)[0] as string);
  const lines = readFileSync(file, "utf8").split("\n");
  const row = JSON.parse(lines[0] as string) as Record<string, unknown>;
  row[key] = value;
  lines[0] = JSON.stringify(row);
  writeFileSync(file, lines.join("\n"));
}

describe("committed evidence packs hold no simulated, mock, smoke or plumbing rows", () => {
  test("there is at least one committed m2 pack, and every one passes", () => {
    expect(packs.length).toBeGreaterThan(0);
    const { status, out } = check();
    expect(status, out).toBe(0);
  });

  const plants: [string, (dir: string) => void][] = [
    ["a SIMULATED marker file", (d) => writeFileSync(join(d, "SIMULATED"), "")],
    ["an EXPERIMENT marker file", (d) => writeFileSync(join(d, "EXPERIMENT"), "")],
    ["a row marked simulated", (d) => setOnFirstRow(d, "simulated", true)],
    ["a row marked plumbing", (d) => setOnFirstRow(d, "plumbing", true)],
    ["a row marked smoke", (d) => setOnFirstRow(d, "smoke", true)],
    ["a row with mock provenance", (d) => setOnFirstRow(d, "provenance", "mock")],
    ["a row from an experiment", (d) => setOnFirstRow(d, "experiment", "x")],
    ["a row from a scripted planner", (d) => setOnFirstRow(d, "plannerModelId", "simulated:x")],
  ];
  for (const pack of packs)
    for (const [label, plant] of plants)
      test(`${pack}: ${label} is refused`, () => {
        const { status, out } = check(planted(pack, plant));
        expect(status, out).not.toBe(0);
      });
});
