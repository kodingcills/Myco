/**
 * docs/handoff/security.md: "The broker has no reference to the gate, the vault or the grader.
 * Nothing it records is an input to any of them."
 *
 * Every module under src/handoff/ is parsed with the TypeScript parser, and every module
 * reference is collected: `import`/`export ... from`, a bare `import "x"`, `import type`,
 * `import("x")` (in code and in type positions), `require("x")`, `import x = require("x")`,
 * `import.meta.resolve("x")`. A dynamic import or require whose argument is not a string
 * literal, and any use of `createRequire`, count as a reference to anything. A string literal
 * that names a path under the gate, the vault's directory or the grader counts too.
 *
 * Two checks:
 *  1. no module under src/handoff/ references src/gate/, src/integrity/ (the vault and its
 *     gate) or src/benchmark/grade/ directly, type-only references included;
 *  2. the transitive relative-reference graph from every broker-side src/handoff/ module
 *     (type-only edges included) reaches none of those directories. The evidence side
 *     (`EVIDENCE_SIDE` below) is left out of this check: it reaches the grader's row type
 *     through src/benchmark/check.ts.
 *
 * Not covered: the other direction (src/gate/gated-trial.ts imports the handoff server class
 * and `assertNoOperatorReach` by design, docs/handoff/protocol.md), data passed at run time
 * (a caller handing the broker a gate object), and code reached through a package rather
 * than a relative path.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const HANDOFF = join(ROOT, "src", "handoff");
const FORBIDDEN = ["src/gate/", "src/integrity/", "src/benchmark/grade/"].map((d) => join(ROOT, d));
const FORBIDDEN_NAME = /(^|[/\\])(gate|integrity)[/\\]|benchmark[/\\]grade([/\\]|$)/;

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(p)) out.push(p);
  }
  return out;
}

/** A module reference: a specifier, or null for one that could name anything. */
interface Ref {
  spec: string | null;
  how: string;
}

const literal = (n: ts.Node | undefined): string | null =>
  n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null;

// biome-ignore lint/suspicious/noExportsInTest: left exported pending a lead ruling (see the PR's Ready post); nothing imports it
export function references(source: string, fileName = "x.ts"): Ref[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const refs: Ref[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (n.moduleSpecifier) refs.push({ spec: literal(n.moduleSpecifier), how: "import/export" });
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
      refs.push({ spec: literal(n.moduleReference.expression), how: "import = require" });
    } else if (ts.isImportTypeNode(n)) {
      const arg = n.argument;
      refs.push({
        spec: ts.isLiteralTypeNode(arg) ? literal(arg.literal) : null,
        how: "import() type",
      });
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      const isMetaResolve =
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "resolve" &&
        ts.isMetaProperty(callee.expression);
      if (isImport || isRequire || isMetaResolve)
        refs.push({
          spec: literal(n.arguments[0]),
          how: isImport ? "import()" : "require/resolve",
        });
    } else if (ts.isIdentifier(n) && n.text === "createRequire") {
      refs.push({ spec: null, how: "createRequire" });
    } else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      const parent = n.parent;
      const isSpecifier =
        (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
        parent.moduleSpecifier === n;
      if (!isSpecifier && FORBIDDEN_NAME.test(n.text)) refs.push({ spec: n.text, how: "string" });
    } else if (ts.isTemplateExpression(n)) {
      const text = [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join("");
      if (FORBIDDEN_NAME.test(text)) refs.push({ spec: text, how: "template" });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return refs;
}

function resolveRelative(from: string, spec: string): string | null {
  if (!spec.startsWith(".") && !spec.startsWith("/")) return null;
  const base = resolve(dirname(from), spec);
  for (const c of [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, join(base, "index.ts")]) {
    try {
      if (statSync(c).isFile()) return c;
    } catch {
      // next candidate
    }
  }
  return base; // unresolved: still compared against the forbidden directories
}

const forbidden = (path: string) => FORBIDDEN.some((d) => path.startsWith(d));

/** Offences in one file's own references: a forbidden target, a string naming one, or a
 * reference that could name anything. */
function directOffences(file: string): string[] {
  const out: string[] = [];
  for (const { spec, how } of references(readFileSync(file, "utf8"), file)) {
    const where = `${relative(ROOT, file)} (${how})`;
    if (spec === null) out.push(`${where}: a reference that could name any module`);
    else if (how === "string" || how === "template") out.push(`${where}: names ${spec}`);
    else {
      const target = resolveRelative(file, spec);
      if (target !== null && forbidden(target)) out.push(`${where} -> ${relative(ROOT, target)}`);
      else if (target === null && FORBIDDEN_NAME.test(spec)) out.push(`${where} -> ${spec}`);
    }
  }
  return out;
}

function reachable(entry: string): Map<string, string> {
  const seen = new Map<string, string>([[entry, entry]]);
  const queue = [entry];
  while (queue.length > 0) {
    const cur = queue.pop() as string;
    let source: string;
    try {
      source = readFileSync(cur, "utf8");
    } catch {
      continue; // an unresolved target: its path is still compared below
    }
    for (const { spec } of references(source, cur)) {
      if (spec === null) continue; // reported by directOffences when it is in src/handoff
      const target = resolveRelative(cur, spec);
      if (target !== null && !seen.has(target)) {
        seen.set(target, cur);
        queue.push(target);
      }
    }
  }
  return seen;
}

const handoffFiles = tsFiles(HANDOFF);

// Left out of check 2 only. They are the evidence side, not the broker: `evidence.ts` decides
// whether a finished row may be counted (it wraps `checkBenchmark`), `bar.ts` is the
// measurement bar, and `index.ts` re-exports `evidence.ts`. Through src/benchmark/check.ts and
// src/benchmark/task-types.ts they reach the grader's row type and its modules. A broker-side
// module that imported one of them would reach the grader through it and fail check 2.
const EVIDENCE_SIDE = ["bar.ts", "evidence.ts", "index.ts"];

describe("src/handoff references no gate, vault or grader module", () => {
  it("has the broker and its servers to check", () => {
    const names = handoffFiles.map((f) => relative(HANDOFF, f));
    for (const n of [
      "broker.ts",
      "agent-server.ts",
      "operator-server.ts",
      "protocol.ts",
      ...EVIDENCE_SIDE,
    ])
      expect(names).toContain(n);
  });

  it("no src/handoff module references them directly (type-only included)", () => {
    expect(handoffFiles.flatMap(directOffences)).toEqual([]);
  });

  it("nothing reachable from a broker-side src/handoff module lies under them", () => {
    const offences: string[] = [];
    const brokerSide = handoffFiles.filter((f) => !EVIDENCE_SIDE.includes(relative(HANDOFF, f)));
    expect(brokerSide.map((f) => relative(HANDOFF, f))).toContain("broker.ts");
    for (const file of brokerSide)
      for (const [mod, via] of reachable(file))
        if (forbidden(mod))
          offences.push(
            `${relative(ROOT, file)} reaches ${relative(ROOT, mod)} via ${relative(ROOT, via)}`,
          );
    expect(offences).toEqual([]);
  });
});

describe("the reference scan sees every form (bite check)", () => {
  const forms: [string, string][] = [
    ["named value import", 'import { gate } from "../gate/gate.ts";'],
    ["type-only import", 'import type { X } from "../gate/api.ts";'],
    ["bare import", 'import "../integrity/vault.ts";'],
    ["re-export", 'export * from "../benchmark/grade/grade.ts";'],
    ["dynamic import", 'void import("../gate/gate.ts");'],
    ["require", 'require("../integrity/vault.ts");'],
    ["import = require", 'import v = require("../integrity/vault.ts");'],
    ["import type node", 'type T = import("../gate/api.ts").X;'],
    ["import.meta.resolve", 'import.meta.resolve("../gate/gate.ts");'],
  ];
  for (const [name, src] of forms)
    it(name, () => {
      const refs = references(src);
      expect(
        refs.some((r) => r.spec !== null && FORBIDDEN_NAME.test(r.spec)),
        name,
      ).toBe(true);
    });

  it("a computed dynamic import, a computed require and createRequire could name anything", () => {
    for (const src of [
      "const p = '../gate/' + 'gate.ts'; void import(p);",
      "require(name);",
      'import { createRequire } from "node:module"; createRequire(import.meta.url);',
    ])
      expect(
        references(src).some((r) => r.spec === null),
        src,
      ).toBe(true);
  });

  it("a string naming a gate, vault or grader path is reported", () => {
    expect(references('const p = "src/gate/gate.ts";').map((r) => r.how)).toEqual(["string"]);
    const template = "const p = `../benchmark/grade/$" + "{x}`;";
    expect(references(template).map((r) => r.how)).toEqual(["template"]);
  });

  it("a node builtin or a sibling handoff module is not a reference to them", () => {
    const refs = references('import { x } from "./protocol.ts";\nimport { y } from "node:fs";');
    expect(refs.filter((r) => r.spec === null || FORBIDDEN_NAME.test(r.spec))).toEqual([]);
  });
});
