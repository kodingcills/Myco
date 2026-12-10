import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

// CLAUDE.md §6: no test is skipped. `pnpm lint` (the required `check` job) runs Biome
// with the repo's biome.json; these tests lint probe files with that same config and
// check that a skipped or focused test fails the lint, and a plain one passes.

const repo = resolve(import.meta.dirname, "..");
const biome = join(repo, "node_modules", ".bin", "biome");

function lint(body: string): { status: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "skip-lint-"));
  copyFileSync(join(repo, "biome.json"), join(dir, "biome.json"));
  const src = `import { describe, it, test } from "vitest";\n\ndescribe("d", () => {\n  ${body}\n});\nvoid test;\nvoid it;\n`;
  writeFileSync(join(dir, "probe.test.ts"), src);
  const res = spawnSync(biome, ["lint", "--vcs-enabled=false", "probe.test.ts"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: res.status, out: `${res.stdout}\n${res.stderr}` };
}

describe("a skipped or focused test fails the lint", () => {
  test("control: a plain test passes", () => {
    const { status, out } = lint('it("a", () => {});');
    expect(status, out).toBe(0);
  });

  for (const body of [
    'it.skip("a", () => {});',
    'test.skip("a", () => {});',
    'describe.skip("a", () => {});',
    'it.concurrent.skip("a", () => {});',
    'it.only("a", () => {});',
    'test.only("a", () => {});',
    'describe.only("a", () => {});',
  ])
    test(body, () => {
      const { status, out } = lint(body);
      expect(status, out).toBe(1);
    });
});
