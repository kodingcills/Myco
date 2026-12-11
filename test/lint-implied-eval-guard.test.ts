import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

// docs/architecture/m1.md (ADR-0002 consequences): no `eval()` of task-supplied strings.
// Biome's recommended `security/noGlobalEval` refuses `eval(s)` but not `new Function(s)`;
// biome.json turns on `nursery/noImpliedEval` at error level for the Function constructor
// and string timers. `pnpm lint` (the required `check` job, every mode but docs) runs Biome
// with that config; these tests lint probe files with it and check each shape is refused
// and a plain function passes. A nursery rule can be renamed or promoted by a Biome update:
// these probes then fail, rather than the rule silently going away.
//
// Not refused (measured on probes with Biome 2.6.8, so the rule's reach is stated, not
// assumed): see NOT_CAUGHT below. The closed-predicate-language half of the m1.md sentence is
// a design rule no lint can check.

const repo = resolve(import.meta.dirname, "..");
const biome = join(repo, "node_modules", ".bin", "biome");

function lint(body: string): { status: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "eval-lint-"));
  copyFileSync(join(repo, "biome.json"), join(dir, "biome.json"));
  writeFileSync(join(dir, "probe.ts"), `${body}\nexport {};\n`);
  const res = spawnSync(biome, ["lint", "--vcs-enabled=false", "probe.ts"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: res.status, out: `${res.stdout}\n${res.stderr}` };
}

const CAUGHT = [
  'new Function("a", "return a")(1);',
  'Function("return 1")();',
  'globalThis.Function("return 1")();',
  "const f = new Function();\nvoid f;",
  'setTimeout("tick()", 1);',
  'eval("1");',
];

const NOT_CAUGHT = [
  'const F = Function;\nnew F("x");',
  'Reflect.construct(Function, ["x"]);',
  '(() => {}).constructor("x");',
  'new (Function)("x");',
  'new Function.prototype.constructor("x");',
  "declare const code: string;\nsetTimeout(code, 1);",
];

describe("code built from a string fails the lint", () => {
  test("control: a plain function passes", () => {
    const { status, out } = lint("const f = (a: number) => a + 1;\nvoid f;");
    expect(status, out).toBe(0);
  });

  for (const body of CAUGHT)
    test(body, () => {
      const { status, out } = lint(body);
      expect(status, out).toBe(1);
    });
});

describe("shapes the lint does not refuse (recorded in docs/agent-text-audit.md)", () => {
  // If Biome starts refusing one of these, this fails: move it to CAUGHT and update the audit.
  for (const body of NOT_CAUGHT)
    test(body, () => {
      const { status, out } = lint(body);
      expect(status, out).toBe(0);
    });
});
