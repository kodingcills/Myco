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
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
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

/**
 * #831 item 3 (round-2 N6 of #713): the checks above read text, so a computed import path
 * (`import("../verify-" + "run/cli.ts")`) or a launch of `bin/myco` with `verify` as an argument
 * got past them. This part reads the import graph instead. Every TypeScript and JavaScript
 * module under the scanned roots is parsed with the TypeScript compiler, and each edge is taken
 * from the syntax tree: `import` and `export … from` declarations, `import x = require()`,
 * `import("…")` types, and `import()` and `require()` calls. A relative, absolute, `file:` or
 * self-referencing (`@myco/core/…`) specifier is resolved the way Node and `tsx` resolve it
 * (extension, `.js` written for `.ts`, a directory's `index`).
 *  - The set of modules that reach `src/verify-run/` through the graph, at any depth, is exactly
 *    its operator entry. So no agent-facing module reaches it through a chain of re-exports.
 *  - A call whose specifier is not a literal is an edge the graph cannot follow, so it fails
 *    closed: every module with one is listed, and the list is pinned. The one there today is the
 *    plugin child (`src/plugins/sdk/child.ts`), which imports the plugin entry it was started
 *    with, inside `node --permission` with reads allowed only in the SDK and plugin directories.
 *  - A launch needs no import. No module's string literals name the launcher (`bin/myco`), and
 *    no call passes the launcher, or a program named `myco`, together with `verify`; the same
 *    two checks run on the text of every other source file (Python, shell, Rust, JSON, TOML).
 * Not seen (a follow-up): a launcher path that is itself computed (`"bin/" + "my" + "co"`).
 */
const SELF = "@myco/core/";
const RESOLVE_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx"];

/** Where `spec`, written in `from`, lands: a file or directory path, or null for a package. */
function resolveSpec(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("file:")) base = new URL(spec).pathname;
  else if (spec.startsWith(SELF)) base = join(ROOT, spec.slice(SELF.length));
  else if (spec.startsWith(".") || spec.startsWith("/")) base = resolve(dirname(from), spec);
  else return null;
  const isFile = (p: string) => existsSync(p) && statSync(p).isFile();
  const candidates = [
    base,
    ...RESOLVE_EXT.map((e) => base + e),
    ...(base.endsWith(".js") ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`] : []),
    ...RESOLVE_EXT.map((e) => join(base, `index${e}`)),
  ];
  return candidates.find(isFile) ?? base;
}

interface ModuleEdges {
  /** Every resolved target (a file, or the directory or path it named if nothing resolved). */
  readonly targets: readonly string[];
  /** The `import()` and `require()` calls whose specifier is not a literal. */
  readonly computed: number;
  /** Literals naming the launcher, and calls passing the launcher (or `myco`) with `verify`. */
  readonly launches: readonly string[];
}

const LAUNCHER_PATH = /(?:^|[/\s"'`])bin\/myco(?![\w.-])/;
const isLauncher = (s: string) => LAUNCHER_PATH.test(s) || basename(s.trim()) === "myco";

function literalText(node: ts.Node): string | null {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null;
}

/** The import edges, computed specifiers and launcher launches of one module, from its AST. */
function moduleEdges(file: string): ModuleEdges {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const specs: string[] = [];
  const launches: string[] = [];
  let computed = 0;
  const walk = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined
    ) {
      const text = literalText(node.moduleSpecifier);
      if (text === null) computed += 1;
      else specs.push(text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const text = literalText(node.moduleReference.expression);
      if (text === null) computed += 1;
      else specs.push(text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const text = literalText(node.argument.literal);
      if (text !== null) specs.push(text);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire =
        (ts.isIdentifier(callee) && callee.text === "require") ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "require");
      if (isImport || isRequire) {
        const arg = node.arguments[0];
        const text = arg === undefined ? null : literalText(arg);
        if (text === null) computed += 1;
        else specs.push(text);
      }
      // A launch: the launcher, or a program named `myco`, passed with `verify` in one call.
      const args = node.arguments.flatMap((a) =>
        ts.isArrayLiteralExpression(a) ? [...a.elements] : [a],
      );
      const texts = args.map(literalText).filter((t): t is string => t !== null);
      if (texts.some(isLauncher) && texts.includes("verify"))
        launches.push(`a call passes ${texts.find(isLauncher)} with verify`);
    }
    if (ts.isArrayLiteralExpression(node)) {
      const texts = node.elements.map(literalText).filter((t): t is string => t !== null);
      if (texts.some(isLauncher) && texts.includes("verify"))
        launches.push(`an argument list holds ${texts.find(isLauncher)} with verify`);
    }
    const text = literalText(node);
    if (text !== null && LAUNCHER_PATH.test(text)) launches.push("a literal names bin/myco");
    if (ts.isTemplateExpression(node)) {
      const parts = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)];
      if (parts.some((p) => LAUNCHER_PATH.test(p))) launches.push("a template names bin/myco");
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  const targets = specs.map((s) => resolveSpec(file, s)).filter((t): t is string => t !== null);
  return { targets, computed, launches };
}

const reachesVerify = (target: string) =>
  target === VERIFY_RUN || inVerify(target) || target === ENTRY;

/** The modules outside `src/verify-run/` that reach it through the import graph, at any depth. */
function graphReachers(graph: ReadonlyMap<string, ModuleEdges>): string[] {
  const reach = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const [file, edges] of graph) {
      if (inVerify(file) || reach.has(file)) continue;
      if (edges.targets.some((t) => reachesVerify(t) || reach.has(t))) {
        reach.add(file);
        grew = true;
      }
    }
  }
  return [...reach].map(rel).sort();
}

const computedImporters = (graph: ReadonlyMap<string, ModuleEdges>): string[] =>
  [...graph]
    .filter(([, e]) => e.computed > 0)
    .map(([f, e]) => `${rel(f)}: ${e.computed}`)
    .sort();

const launchers = (graph: ReadonlyMap<string, ModuleEdges>): string[] =>
  [...graph]
    .filter(([f, e]) => !inVerify(f) && f !== ENTRY && e.launches.length > 0)
    .map(([f]) => rel(f))
    .sort();

/** The same launcher checks on the text of a source file that is not a JS/TS module. */
const LAUNCH_TEXT = /["'`]([^"'`\s]*\/)?myco["'`]\s*,\s*["'`]verify["'`]/;
const textLaunchers = (sources: readonly string[]): string[] =>
  sources
    .filter((file) => !MODULE.test(file))
    .filter((file) => {
      const text = readFileSync(file, "utf8");
      return LAUNCHER_PATH.test(text) || LAUNCH_TEXT.test(text);
    })
    .map(rel)
    .sort();

const graphOf = (modules: readonly string[]) =>
  new Map(modules.map((file) => [file, moduleEdges(file)] as const));

describe("myco verify is never an agent tool: the import graph (#831 item 3, spec §3.5)", () => {
  const modules = tree(MODULE);
  const sources = tree(SOURCE);
  const graph = graphOf(modules);

  it("the graph is real: the entry's edge to the CLI and the gate server's edges resolve to files", () => {
    expect(graph.get(ENTRY)?.targets).toContain(join(VERIFY_RUN, "cli.ts"));
    const gate = graph.get(join(ROOT, "src", "gate", "mcp-server.ts"));
    expect(gate?.targets.length).toBeGreaterThan(0);
    for (const t of gate?.targets ?? []) expect(existsSync(t), t).toBe(true);
  });

  it("the only module outside src/verify-run/ that reaches it, at any depth, is its operator entry", () => {
    expect(graphReachers(graph)).toEqual(["scripts/myco-verify.ts"]);
  });

  it("a computed import()/require() is an edge the graph cannot follow: the modules with one are pinned", () => {
    expect(computedImporters(graph)).toEqual(["src/plugins/sdk/child.ts: 1"]);
  });

  it("no module launches the launcher with verify, and no module or other source file names bin/myco", () => {
    expect(launchers(graph)).toEqual([]);
    expect(textLaunchers(sources)).toEqual([]);
  });

  it("the checks bite: the computed path, the launch through bin/myco, and re-exports at depth are each reported", () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-graph-"));
    try {
      const to = (p: string) => relative(dir, p).split(sep).join("/");
      const plant = (name: string, text: string) => {
        const file = join(dir, name);
        writeFileSync(file, text);
        return file;
      };
      // Round-2 plant 13: a computed path, with no literal name of the module.
      const computedPath = plant(
        "mcp-server.ts",
        'export const m = await import("../verify-" + "run/cli.ts");\n',
      );
      const computedRequire = plant("old.cjs", "const p = 'x'; module.exports = require(p);\n");
      // Round-2 plant 14: a launch through the launcher, and the same with a bare `myco`.
      const viaLauncher = plant(
        "skills.ts",
        'import { spawn } from "node:child_process";\nspawn("node", ["bin/myco", "verify", "r"]);\n',
      );
      const viaPath = plant("path.ts", 'execFileSync("myco", ["verify", "r", "--json"]);\n');
      const named = plant("named.ts", `const tool = \`\${root}/bin/myco\`;\n`);
      // Re-exports with no verify name in the second and third hop: found through the graph.
      const hop1 = plant("hop1.ts", `export * from "${to(join(VERIFY_RUN, "verify.ts"))}";\n`);
      const hop2 = plant("hop2.ts", 'export * from "./hop1.ts";\n');
      const hop3 = plant("hop3.ts", 'export { verifyRun } from "./hop2.js";\n');
      const dirHop = plant("dirhop.ts", `export * from "${to(VERIFY_RUN)}/verify";\n`);
      const self = plant("self.ts", 'export * from "@myco/core/src/verify-run/cli.ts";\n');
      const typeOnly = plant("types.ts", 'export type V = typeof import("./hop1.ts");\n');
      const py = plant("tool.py", 'subprocess.run(["bin/myco", "verify", run_id])\n');
      const pyBare = plant("tool2.py", "subprocess.run(['myco', 'verify', run_id])\n");

      // Reuse the repo graph already parsed above (#1182): only the planted temp-dir files
      // are new, so re-parsing every repo module here only burned CPU under CI load.
      const planted = new Map([
        ...graph,
        ...graphOf([
          computedPath,
          computedRequire,
          viaLauncher,
          viaPath,
          named,
          hop1,
          hop2,
          hop3,
          dirHop,
          self,
          typeOnly,
        ]),
      ]);
      expect(computedImporters(planted)).toEqual(
        [
          "src/plugins/sdk/child.ts: 1",
          `${rel(computedPath)}: 1`,
          `${rel(computedRequire)}: 1`,
        ].sort(),
      );
      expect(launchers(planted)).toEqual([viaLauncher, viaPath, named].map(rel).sort());
      expect(graphReachers(planted)).toEqual(
        ["scripts/myco-verify.ts", ...[hop1, hop2, hop3, dirHop, self, typeOnly].map(rel)].sort(),
      );
      expect(textLaunchers([...sources, py, pyBare])).toEqual([py, pyBare].map(rel).sort());
      // The text scan above sees none of hop2, hop3 or the computed path: the graph is what finds them.
      expect(namers([hop2, hop3, computedPath, viaLauncher])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
