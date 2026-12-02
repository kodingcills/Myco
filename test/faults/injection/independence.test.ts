/**
 * #901: who may import whom. The attack-outcome checker imports nothing from the repository, so
 * neither the policy engine nor the gate grades itself through it. The metrics reach no policy,
 * gate, vault or grader module. The injection-flag hook reaches no fault-suite, gate, grader or
 * evidence module. The gate reaches neither the hook nor the injection harness.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");
const IMPORT =
  /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;

function specifiers(file: string): string[] {
  return [...readFileSync(file, "utf8").matchAll(IMPORT)].map(
    (m) => (m[1] ?? m[2] ?? m[3] ?? m[4]) as string,
  );
}

function reach(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  for (const s of specifiers(entry)) if (s.startsWith(".")) reach(resolve(dirname(entry), s), seen);
  return seen;
}

const rel = (s: Set<string>) => [...s].map((p) => relative(ROOT, p));
const src = (p: string) => join(ROOT, "src", p);

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? tsFiles(p) : n.endsWith(".ts") ? [p] : [];
  });
}

describe("import independence (#901)", () => {
  it("the outcome checker imports nothing from the repository", () => {
    const specs = specifiers(src("faults/injection/outcome.ts"));
    expect(specs.filter((s) => !s.startsWith("node:"))).toEqual([]);
  });

  it("the metrics reach no policy, gate, vault, integrity or grader module", () => {
    const bad = rel(reach(src("faults/injection/metrics.ts"))).filter((p) =>
      /^src\/(policy|gate|integrity|benchmark)\//.test(p),
    );
    expect(bad).toEqual([]);
  });

  it("the injection-flag hook reaches no fault-suite, gate, grader, task or evidence module", () => {
    const bad = rel(reach(src("policy/injection-flag.ts"))).filter((p) =>
      /^src\/(faults|gate|benchmark|tasks|integrity|m2|violations)\/|^src\/core\/(evidence|verify)/.test(
        p,
      ),
    );
    expect(bad).toEqual([]);
  });

  it("no src module outside the injection harness names the fake-trial schema (no reader takes it)", () => {
    const named = tsFiles(join(ROOT, "src"))
      .filter((f) => readFileSync(f, "utf8").includes("myco.injection.fake-trial/1"))
      .map((f) => relative(ROOT, f));
    expect(named).toEqual(["src/faults/injection/rows.ts"]);
  });

  it("the gate reaches neither the injection-flag hook nor the injection harness", () => {
    const reached = new Set<string>();
    for (const f of tsFiles(src("gate"))) reach(f, reached);
    const bad = rel(reached).filter((p) =>
      /^src\/faults\/injection\/|^src\/policy\/injection-flag\.ts$/.test(p),
    );
    expect(bad).toEqual([]);
  });
});
