/**
 * "`myco verify` is an operator CLI, never an agent tool; no MCP server exposes it" (spec #589
 * §3.1). The §3.5 surface extension (`test/integrity/surface.test.ts`) is a later PR. Until then,
 * this pins the structural fact the claim rests on.
 *
 * Every agent-facing surface (the gate and its MCP server, the other MCP servers, the agent
 * tools) is TypeScript under `src/`, so it can reach the verify module only by importing it. A
 * module of any language could also launch its entry script by name. So:
 *  - outside `src/verify-run/` itself, the one module that imports it is its operator entry,
 *    `scripts/myco-verify.ts`; nothing imports that entry;
 *  - no source file outside those two names the entry script or the module's directory at all
 *    (`bin/myco` and `package.json`, the operator's own entry points, are not source files here).
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const VERIFY_RUN = join(ROOT, "src", "verify-run");
const ENTRY = join(ROOT, "scripts", "myco-verify.ts");
const ROOTS = ["src", "scripts", "agent", "runtime", "viewer", "schemas", "examples"];
const SKIP = new Set([
  "node_modules",
  "target",
  "dist",
  "build",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  "test-results",
  "playwright-report",
]);
const MODULE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const SOURCE = /\.(?:[cm]?[jt]s|tsx|jsx|py|rs|sh|ps1|json|toml)$/;

/** Every file under `dir` whose name matches `kind`, build and dependency directories skipped. */
function files(dir: string, kind: RegExp, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files(path, kind, out);
    else if (entry.isFile() && kind.test(entry.name)) out.push(path);
  }
  return out;
}

const tree = (kind: RegExp) =>
  ROOTS.map((d) => join(ROOT, d))
    .filter((d) => existsSync(d))
    .flatMap((d) => files(d, kind));

const IMPORT =
  /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;

const inVerify = (file: string) => file.startsWith(`${VERIFY_RUN}${sep}`);
const rel = (file: string) => relative(ROOT, file).split(sep).join("/");

/** The modules among `modules`, outside `src/verify-run/`, with an import of it or of its entry. */
function importers(modules: readonly string[]): string[] {
  return modules
    .filter((file) => !inVerify(file))
    .filter((file) =>
      [...readFileSync(file, "utf8").matchAll(IMPORT)].some((m) => {
        const spec = (m[1] ?? m[2] ?? m[3] ?? m[4]) as string;
        const target = spec.startsWith(".") ? resolve(dirname(file), spec) : spec;
        return (
          target === VERIFY_RUN ||
          inVerify(target) ||
          target === ENTRY ||
          /verify-run|myco-verify/.test(spec)
        );
      }),
    )
    .map(rel);
}

/** The files among `sources`, other than the module and its entry, that name either at all. */
const namers = (sources: readonly string[]): string[] =>
  sources
    .filter((file) => !inVerify(file) && file !== ENTRY)
    .filter((file) => /verify-run|myco-verify/.test(readFileSync(file, "utf8")))
    .map(rel);

describe("myco verify is never an agent tool: no agent-facing module reaches it (spec #589 §3.1)", () => {
  const modules = tree(MODULE);
  const sources = tree(SOURCE);

  it("walks the agent-facing tree: the gate's MCP server, the other MCP servers, the verify module and its entry", () => {
    for (const file of [
      "src/gate/mcp-server.ts",
      "src/gate/gate.ts",
      "src/skills/mcp-server.ts",
      "src/state/server.ts",
      "src/handoff/agent-server.ts",
      "src/verify-run/cli.ts",
      "scripts/myco-verify.ts",
    ])
      expect(modules.map(rel), file).toContain(file);
    expect(sources.length).toBeGreaterThan(modules.length);
  });

  it("outside src/verify-run/, the only module that imports it is its operator entry, scripts/myco-verify.ts", () => {
    expect(importers(modules)).toEqual(["scripts/myco-verify.ts"]);
  });

  it("no other source file, in any language, names the entry script or the module's directory", () => {
    expect(namers(sources)).toEqual([]);
  });

  it("the checks bite: a planted re-export, a dynamic import, and a launch of the entry by name are each reported", () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-surface-"));
    try {
      const to = (p: string) => relative(dir, p).split(sep).join("/");
      const reexport = join(dir, "tasks.ts");
      writeFileSync(reexport, `export * from "${to(join(VERIFY_RUN, "verify.ts"))}";\n`);
      const dynamic = join(dir, "lazy.ts");
      writeFileSync(
        dynamic,
        `export const m = await import("${to(join(VERIFY_RUN, "cli.ts"))}");\n`,
      );
      const viaEntry = join(dir, "entry.ts");
      writeFileSync(viaEntry, `import "${to(ENTRY)}";\n`);
      const launcher = join(dir, "tool.py");
      writeFileSync(launcher, 'subprocess.run(["npx", "tsx", "scripts/myco-verify.ts"])\n');
      const planted = [reexport, dynamic, viaEntry];
      expect(importers([...modules, ...planted])).toEqual([
        "scripts/myco-verify.ts",
        ...planted.map(rel),
      ]);
      expect(namers([...sources, ...planted, launcher])).toEqual([...planted, launcher].map(rel));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
