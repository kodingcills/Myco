/**
 * scripts/entry-point.ts (#801): "is this module the script being run?" compares REAL paths,
 * so a script run through a symlinked or extensionless path still runs its CLI, and an
 * undecidable answer runs nothing and exits 1 (ENTRY_UNDECIDED): never a silent exit 0.
 */
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  currentEntryState,
  entryState,
  entryUndecidedLine,
  isEntryPoint,
} from "../scripts/entry-point.ts";
import { trapClaude } from "./trap-claude.ts";

const ROOT = join(import.meta.dirname, "..");

describe("entryState", () => {
  const base = mkdtempSync(join(tmpdir(), "myco-entry-"));
  const realDir = join(base, "real");
  mkdirSync(realDir);
  const script = join(realDir, "cli.ts");
  const other = join(realDir, "other.ts");
  writeFileSync(script, "");
  writeFileSync(other, "");
  symlinkSync(realDir, join(base, "linked-dir"), "dir");
  symlinkSync(script, join(base, "linked-file.ts"), "file");
  const url = pathToFileURL(script).href;

  it("is main for the script's own path, as typed, relative or without its extension", () => {
    expect(entryState(url, script)).toBe("main");
    expect(entryState(url, relative(process.cwd(), script))).toBe("main");
    expect(entryState(url, join(realDir, "cli"))).toBe("main");
  });

  it("is main when run through a symlinked directory or a symlinked file", () => {
    expect(entryState(url, join(base, "linked-dir", "cli.ts"))).toBe("main");
    expect(entryState(url, join(base, "linked-dir", "cli"))).toBe("main");
    expect(entryState(url, join(base, "linked-file.ts"))).toBe("main");
    // And the other way round: the module URL is the symlinked one.
    expect(entryState(pathToFileURL(join(base, "linked-dir", "cli.ts")).href, script)).toBe("main");
  });

  it("is imported when another script is running", () => {
    expect(entryState(url, other)).toBe("imported");
    expect(entryState(url, join(base, "linked-dir", "other.ts"))).toBe("imported");
  });

  // N2: scripts/orgo/run.ts and scripts/sai/run.ts share a basename; comparing names alone
  // would call either one the entry when the other runs.
  it("is imported for another file with the same basename", () => {
    mkdirSync(join(base, "orgo"));
    mkdirSync(join(base, "sai"));
    const orgo = join(base, "orgo", "run.ts");
    const sai = join(base, "sai", "run.ts");
    writeFileSync(orgo, "");
    writeFileSync(sai, "");
    expect(entryState(pathToFileURL(orgo).href, sai)).toBe("imported");
    expect(entryState(pathToFileURL(sai).href, orgo)).toBe("imported");
    expect(entryState(pathToFileURL(orgo).href, join(base, "sai", "run"))).toBe("imported");
    expect(entryState(pathToFileURL(sai).href, sai)).toBe("main");
  });

  it("is undecided without argv[1], for a missing path or a non-file module URL", () => {
    expect(entryState(url, undefined)).toBe("undecided");
    expect(entryState(url, "")).toBe("undecided");
    expect(entryState(url, join(base, "no-such-file.ts"))).toBe("undecided");
    expect(entryState(pathToFileURL(join(base, "gone.ts")).href, script)).toBe("undecided");
    expect(entryState("data:text/javascript,0", script)).toBe("undecided");
  });

  it("currentEntryState reads argv[1]", () => {
    expect(currentEntryState(url, ["node", script, "--x"])).toBe("main");
    expect(currentEntryState(url, ["node", other])).toBe("imported");
    expect(currentEntryState(url, ["node"])).toBe("undecided");
  });
});

describe("isEntryPoint", () => {
  const base = mkdtempSync(join(tmpdir(), "myco-entry-io-"));
  const script = join(base, "cli.ts");
  const other = join(base, "other.ts");
  writeFileSync(script, "");
  writeFileSync(other, "");
  const url = pathToFileURL(script).href;

  function probe(moduleUrl: string, argv: string[]) {
    const errs: string[] = [];
    const codes: number[] = [];
    const ran = isEntryPoint(moduleUrl, argv, {
      err: (s) => errs.push(s),
      setExitCode: (c) => codes.push(c),
    });
    return { ran, errs, codes };
  }

  it("runs (true) for the entry, silently", () => {
    expect(probe(url, ["node", script])).toEqual({ ran: true, errs: [], codes: [] });
  });

  it("does not run (false) when imported, silently and without an exit code", () => {
    expect(probe(url, ["node", other])).toEqual({ ran: false, errs: [], codes: [] });
  });

  it("does not run when undecided, says ENTRY_UNDECIDED and sets exit 1, never 0", () => {
    for (const argv of [["node"], ["node", ""], ["node", join(base, "no-such-file.ts")]]) {
      expect(probe(url, argv), JSON.stringify(argv)).toEqual({
        ran: false,
        errs: [entryUndecidedLine("cli")],
        codes: [1],
      });
    }
    expect(probe("data:text/javascript,0", ["node", script]).codes).toEqual([1]);
  });

  it("names the script in the ENTRY_UNDECIDED line", () => {
    expect(entryUndecidedLine("m2-corrections-ab-run")).toBe(
      "m2-corrections-ab-run: ENTRY_UNDECIDED: cannot tell whether this file is the entry script (no real path for process.argv[1]); nothing ran. Run it by its path in the repository\n",
    );
  });

  it("reads process.argv by default: this test file is not vitest's entry", () => {
    expect(isEntryPoint(import.meta.url)).toBe(false);
  });
});

/**
 * Every scripts/*.ts entry point that decided "am I being run?" by comparing import.meta.url
 * with process.argv[1] (#801's list). Each one runs through a symlinked directory with no
 * input and must visibly run its CLI: a usage error (non-zero) or its output. Before the fix
 * each exited 0 with no output at all.
 */
const FIXED: { script: string; ran: (r: ReturnType<typeof spawnSync>) => void }[] = [
  {
    script: "audit-false-success.ts",
    ran: (r) => {
      expect(r.status).not.toBe(0);
      expect(String(r.stderr)).toContain("usage: audit-false-success.ts");
    },
  },
  {
    script: "c1-arm-report.ts",
    ran: (r) => {
      expect(r.status).not.toBe(0);
      expect(String(r.stderr)).toContain("usage: c1-arm-report.ts");
    },
  },
  {
    script: "replay-arm-rows.ts",
    ran: (r) => {
      expect(r.status).not.toBe(0);
      expect(String(r.stderr)).toContain("usage: replay-arm-rows.ts");
    },
  },
  {
    script: "m1-corrupt-suite-params.ts",
    ran: (r) => {
      expect(r.status).toBe(0);
      expect(JSON.parse(String(r.stdout))).toEqual(expect.any(Array));
      expect((JSON.parse(String(r.stdout)) as unknown[]).length).toBeGreaterThan(0);
    },
  },
  {
    script: "m2-hcu-shell-cost.ts",
    ran: (r) => {
      expect(r.status).toBe(0);
      expect(String(r.stdout)).toContain("generated by scripts/m2-hcu-shell-cost.ts");
    },
  },
];

describe("scripts run through a symlinked directory run their CLI (#801)", () => {
  const trap = trapClaude("myco-801-trap-");
  const linkDir = mkdtempSync(join(tmpdir(), "myco-801-scripts-"));
  const linkedRoot = join(linkDir, "repo");
  symlinkSync(ROOT, linkedRoot, "dir");

  for (const { script, ran } of FIXED) {
    it(script, { timeout: 120_000 }, () => {
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", join(linkedRoot, "scripts", script)],
        {
          cwd: ROOT,
          // #604 F3: m2-corrections-ab-run.ts is live-capable, so the trap `claude` is first on
          // PATH, VITEST=1, and the env is minimal (no credential variable reaches the child).
          env: trap.env(),
          encoding: "utf8",
          timeout: 60_000,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      expect(r.error).toBeUndefined();
      ran(r);
    });
  }
});

/**
 * The scan guard (B1, round 3). It parses each file (TypeScript syntax tree; no type checker, no
 * scopes, names matched as text) and reports four codes.
 *
 * `argv`: any use of `process.argv` outside a short allowlist. An `.argv` or `["argv"]` read counts
 * as `process.argv` when its left side is `process`, `<anything>.process` or `<anything>["process"]`
 * (`globalThis.process`), or a name imported from `process` / `node:process` (default, namespace,
 * `{ default as p }`). The allowed uses, which are the shapes the real tree needs:
 * - `.length`, `.includes(...)`, `.indexOf(...)`;
 * - `.slice(k, ...)` or `.at(k)` with a literal k >= 2 (the slice result is then free to use);
 * - `[k]` with a literal k >= 2;
 * - `[i]` or `[i + n]` (literal n >= 1) where `i` is declared in the initializer of a `for`
 *   statement that encloses the read;
 * - `[i + n]` (literal n >= 1) where `i` is declared `const i = <argv>.indexOf(...)` in the file;
 * - an array pattern in a declaration whose first two slots are holes (`const [, , a] = ...`).
 * Anything else is a hit: `[1]`, `[0]`, `.at(1)`, `.slice(1)`, `.slice()`, `.find(...)`, spreading,
 * storing or passing it (`Reflect.get(process.argv, 1)`), `for...of`, a non-literal index outside
 * the two index rules. Also a hit: `argv` imported by name, and `{ argv }` destructured.
 *
 * `meta-compare`: a comparison where an operand, receiver or argument mentions (anywhere inside it)
 * `import.meta.url`, `.filename`, `.dirname`, `.resolve` or `import.meta[...]`. Comparisons:
 * `===`, `!==`, `==`, `!=`, `Object.is(...)`, and the methods `endsWith`, `startsWith`, `includes`,
 * `indexOf`, `lastIndexOf`, `localeCompare`, `equals`.
 *
 * `meta-main`: `import.meta.main`. `require-main`: `require.main`.
 *
 * What it cannot catch (pinned below in "known gaps", each passes the scan):
 * 1. A module path held in a variable, compared with argv read through an allowed use:
 *    `const here = fileURLToPath(import.meta.url); if (process.argv.includes(here)) main();`
 * 2. A comparison form outside the list (`switch`/`case`, `new Set(...).has`, a RegExp,
 *    `path.relative`), reached through an allowed index rule:
 *    `for (let i = 1; i < 2; i++) switch (process.argv[i]) { case fileURLToPath(import.meta.url): main(); }`
 * 3. argv reached without a recognised process read (`Reflect.get(process, "argv")`, an alias
 *    `const p = process`), compared with a module path not named as above (`const { url } = import.meta`):
 *    `const { url } = import.meta; if (pathToFileURL(Reflect.get(process, "argv")[1]).href === url) main();`
 * These are examples, not a complete list: the guard is a syntax scan, so it can only promise the
 * cases above. Anything it does not name (for example `process.mainModule`) is not caught.
 */
function rawEntryChecks(source: string, fileName = "probe.ts"): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: string[] = [];
  const hit = (code: string, n: ts.Node) =>
    hits.push(`${code}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
  const isWrapper = (n: ts.Node): n is ts.Expression & { expression: ts.Expression } =>
    ts.isParenthesizedExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isSatisfiesExpression(n);
  const strip = (n: ts.Expression): ts.Expression => {
    let e = n;
    while (isWrapper(e)) e = e.expression;
    return e;
  };
  /** The first parent that is not a parenthesis, `!` or type assertion. */
  const up = (n: ts.Node): ts.Node => {
    let p = n.parent;
    while (p && isWrapper(p)) p = p.parent;
    return p;
  };
  const literalInt = (n: ts.Expression | undefined): number | undefined => {
    if (n === undefined) return undefined;
    const e = strip(n);
    if (ts.isNumericLiteral(e) || ts.isStringLiteralLike(e)) {
      return /^\d+$/.test(e.text) ? Number(e.text) : undefined;
    }
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken) {
      const v = literalInt(e.operand);
      return v === undefined ? undefined : -v;
    }
    return undefined;
  };
  // Local names bound by any import from "process" or "node:process" (default, namespace, named).
  const processNames = new Set(["process"]);
  for (const st of sf.statements) {
    if (
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      ["process", "node:process"].includes(st.moduleSpecifier.text) &&
      st.importClause
    ) {
      const { name, namedBindings } = st.importClause;
      if (name) processNames.add(name.text);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) {
        processNames.add(namedBindings.name.text);
      }
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const el of namedBindings.elements) {
          if ((el.propertyName ?? el.name).text === "default") processNames.add(el.name.text);
        }
      }
    }
  }
  /** `process`, a name imported from the process module, or `<anything>.process`. */
  const isProcess = (n: ts.Expression): boolean => {
    const e = strip(n);
    if (ts.isIdentifier(e)) return processNames.has(e.text);
    if (ts.isPropertyAccessExpression(e)) return e.name.text === "process";
    return (
      ts.isElementAccessExpression(e) &&
      ts.isStringLiteralLike(e.argumentExpression) &&
      e.argumentExpression.text === "process"
    );
  };
  /** An `.argv` or `["argv"]` read on a process object. */
  const isArgv = (n: ts.Node): n is ts.Expression =>
    (ts.isPropertyAccessExpression(n) && n.name.text === "argv" && isProcess(n.expression)) ||
    (ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression) &&
      n.argumentExpression.text === "argv" &&
      isProcess(n.expression));
  const isArgvCall = (n: ts.Expression, method: string): n is ts.CallExpression => {
    const e = strip(n);
    return (
      ts.isCallExpression(e) &&
      ts.isPropertyAccessExpression(e.expression) &&
      e.expression.name.text === method &&
      isArgv(strip(e.expression.expression))
    );
  };
  // Names declared `const i = <argv>.indexOf(...)` anywhere in the file.
  const indexOfConsts = new Set<string>();
  const collect = (n: ts.Node): void => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      ts.isVariableDeclarationList(n.parent) &&
      (n.parent.flags & ts.NodeFlags.Const) !== 0 &&
      isArgvCall(n.initializer, "indexOf")
    ) {
      indexOfConsts.add(n.name.text);
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const declaredByEnclosingFor = (name: string, at: ts.Node): boolean => {
    for (let p: ts.Node | undefined = at.parent; p; p = p.parent) {
      if (
        ts.isForStatement(p) &&
        p.initializer &&
        ts.isVariableDeclarationList(p.initializer) &&
        p.initializer.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)
      ) {
        return true;
      }
    }
    return false;
  };
  const allowedIndex = (index: ts.Expression, at: ts.Node): boolean => {
    const k = literalInt(index);
    if (k !== undefined) return k >= 2;
    const e = strip(index);
    if (ts.isIdentifier(e)) return declaredByEnclosingFor(e.text, at);
    if (
      ts.isBinaryExpression(e) &&
      e.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      ts.isIdentifier(strip(e.left))
    ) {
      const n = literalInt(e.right);
      const name = (strip(e.left) as ts.Identifier).text;
      return (
        n !== undefined && n >= 1 && (declaredByEnclosingFor(name, at) || indexOfConsts.has(name))
      );
    }
    return false;
  };
  const allowedArgvUse = (argv: ts.Expression): boolean => {
    const p = up(argv);
    if (ts.isPropertyAccessExpression(p) && strip(p.expression) === argv) {
      const method = p.name.text;
      if (method === "length") return true;
      const call = up(p);
      if (!ts.isCallExpression(call) || strip(call.expression) !== p) return false;
      if (method === "includes" || method === "indexOf") return true;
      if (method === "slice" || method === "at") {
        const k = literalInt(call.arguments[0]);
        return k !== undefined && k >= 2;
      }
      return false;
    }
    if (ts.isElementAccessExpression(p) && strip(p.expression) === argv) {
      return allowedIndex(p.argumentExpression, p);
    }
    if (
      ts.isVariableDeclaration(p) &&
      p.initializer !== undefined &&
      strip(p.initializer) === argv &&
      ts.isArrayBindingPattern(p.name)
    ) {
      const [first, second] = p.name.elements;
      return (
        first !== undefined &&
        second !== undefined &&
        ts.isOmittedExpression(first) &&
        ts.isOmittedExpression(second)
      );
    }
    return false;
  };
  const isImportMeta = (n: ts.Node): boolean =>
    ts.isMetaProperty(n) &&
    n.keywordToken === ts.SyntaxKind.ImportKeyword &&
    n.name.text === "meta";
  const isMetaProp = (n: ts.Node, names: string[]): boolean =>
    ts.isPropertyAccessExpression(n) && isImportMeta(n.expression) && names.includes(n.name.text);
  const META_PATHS = ["url", "filename", "dirname", "resolve"];
  const mentionsMetaPath = (n: ts.Node): boolean =>
    isMetaProp(n, META_PATHS) ||
    (ts.isElementAccessExpression(n) && isImportMeta(n.expression)) ||
    (ts.forEachChild(n, mentionsMetaPath) ?? false);
  const EQUALITY = [
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken,
  ];
  const COMPARE_METHODS = [
    "endsWith",
    "startsWith",
    "includes",
    "indexOf",
    "lastIndexOf",
    "localeCompare",
    "equals",
  ];

  const visit = (node: ts.Node): void => {
    if (isArgv(node) && !allowedArgvUse(node)) hit("argv", node);
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === "argv") {
      hit("argv", node);
    }
    if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      (node.propertyName ?? node.name).getText(sf) === "argv"
    ) {
      hit("argv", node);
    }
    if (ts.isBinaryExpression(node) && EQUALITY.includes(node.operatorToken.kind)) {
      if (mentionsMetaPath(node.left) || mentionsMetaPath(node.right)) hit("meta-compare", node);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      COMPARE_METHODS.includes(node.expression.name.text) &&
      (mentionsMetaPath(node.expression.expression) || node.arguments.some(mentionsMetaPath))
    ) {
      hit("meta-compare", node);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "is" &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "Object" &&
      node.arguments.some(mentionsMetaPath)
    ) {
      hit("meta-compare", node);
    }
    if (isMetaProp(node, ["main"])) hit("meta-main", node);
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "main" &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require"
    ) {
      hit("require-main", node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

const codes = (source: string) =>
  [...new Set(rawEntryChecks(source).map((h) => h.split(":")[0]))].sort();

describe("the scan guard: argv outside the allowlist, and comparisons with an import.meta path (B1)", () => {
  // Surviving mutants of rounds 1 (G1, G2) and 2 (S1, S2), verbatim, and the two the round-3
  // brief named. Each must report exactly these codes.
  const PLANTED: [string, string, string[]][] = [
    [
      "G1",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the template is source text under test
      "const [, self] = process.argv; if (import.meta.url === `file://${self}`) main();",
      ["argv", "meta-compare"],
    ],
    [
      "G2",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the template is source text under test
      "if (import.meta.url === `file://${process.argv.at(1)}`) main();",
      ["argv", "meta-compare"],
    ],
    [
      "S1",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the template is source text under test
      "if (`${import.meta.dirname}/myco-run.ts` === process.argv.slice(1).shift()) process.exit(await main(process.argv.slice(2)));",
      ["argv", "meta-compare"],
    ],
    [
      "S2",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the template is source text under test
      "const i = 1; if (Object.is(import.meta.url, `file://${process.argv[i]}`)) process.exit(await main(process.argv.slice(2)));",
      ["argv", "meta-compare"],
    ],
    ["Reflect.get", "const self = Reflect.get(process.argv, 1);", ["argv"]],
    ["spread", "const self = [...process.argv][1];", ["argv"]],
  ];
  for (const [name, source, expected] of PLANTED) {
    it(`${name}: ${source}`, () => {
      expect(codes(source)).toEqual(expected);
    });
  }

  // Each sample reports `argv` and nothing else. Most are one step past an allowed use, so
  // widening any allowlist entry fails at least one of them.
  const ARGV = [
    "const self = process.argv[1];",
    "const node = process.argv[0];",
    'const self = process.argv["1"];',
    'const self = process["argv"][1];',
    "const self = globalThis.process.argv[1];",
    'import proc from "node:process"; const self = proc.argv[1];',
    'import * as proc from "process"; const self = proc.argv[1];',
    'import { default as proc } from "node:process"; const self = proc.argv[1];',
    'const self = globalThis["process"].argv[1];',
    "const self = process.argv.at(1);",
    "const self = process.argv.at(-1);",
    "const self = process.argv.at(n);",
    "const self = process.argv.slice(1)[0];",
    "const all = process.argv.slice();",
    "const rest = process.argv.slice(n);",
    "const tail = process.argv.slice(-2)[0];",
    'const self = process.argv.find((a) => a.endsWith(".ts"));',
    "const self = process.argv.filter(Boolean)[1];",
    "const self = process.argv.toReversed().at(-2);",
    "const self = process.argv.shift();",
    "const [, self] = process.argv;",
    "const [node] = process.argv;",
    "const [, ...rest] = process.argv;",
    "let a; [, , a] = process.argv;",
    "const a = process.argv;",
    "check(process.argv);",
    "for (const a of process.argv) use(a);",
    'import { argv } from "node:process";',
    'import { argv as av } from "node:process";',
    "const { argv } = process;",
    "const { argv: av } = process;",
    "const i = 1; const self = process.argv[i];",
    "for (let i = 0; i < 3; i++) {} const self = process.argv[i];",
    "for (let i = 0; i < 3; i++) use(process.argv[i - 1]);",
    "for (let i = 0; i < 3; i++) use(process.argv[i + j]);",
    'const i = process.argv.indexOf("--x"); const self = process.argv[i];',
    'let i = process.argv.indexOf("--x"); const v = process.argv[i + 1];',
    'const i = other.indexOf("--x"); const v = process.argv[i + 1];',
    'const i = process.argv.indexOf("--x"); const v = process.argv[i + 0];',
  ];
  for (const source of ARGV) {
    it(`argv: ${source}`, () => {
      expect(codes(source)).toEqual(["argv"]);
    });
  }

  // Each sample reports one non-argv code. One sample per operator, method and import.meta
  // name, and the import.meta side on the right as well as the left.
  const ONLY: [string, string][] = [
    ["if (fileURLToPath(import.meta.url) === resolve(p)) main();", "meta-compare"],
    ["if (resolve(p) === fileURLToPath(import.meta.url)) main();", "meta-compare"],
    ["if (import.meta.url !== pathToFileURL(p).href) process.exit(0);", "meta-compare"],
    ["if (import.meta.filename == p) main();", "meta-compare"],
    ["if (p != import.meta.filename) process.exit(0);", "meta-compare"],
    ["if (join(import.meta.dirname, name) === p) main();", "meta-compare"],
    ['if (import.meta.resolve("./x.ts") === u) main();', "meta-compare"],
    ['if (import.meta["url"] === u) main();', "meta-compare"],
    ["if (Object.is(u, import.meta.url)) main();", "meta-compare"],
    ["if (buf.equals(import.meta.url)) main();", "meta-compare"],
    ["if (p.endsWith(fileURLToPath(import.meta.url))) main();", "meta-compare"],
    ["if (import.meta.filename.startsWith(p)) main();", "meta-compare"],
    ["if (import.meta.url.includes(p)) main();", "meta-compare"],
    ["if (list.indexOf(import.meta.filename) >= 0) main();", "meta-compare"],
    ["if (list.lastIndexOf(import.meta.filename) >= 0) main();", "meta-compare"],
    ["if (!import.meta.url.localeCompare(u)) main();", "meta-compare"],
    ["if (import.meta.main) main();", "meta-main"],
    ["if (require.main === module) main();", "require-main"],
  ];
  for (const [source, code] of ONLY) {
    it(`${code}: ${source}`, () => {
      expect(codes(source)).toEqual([code]);
    });
  }

  // Each allowed use, including the real tree's own shapes (c1-sweep.ts, s-v1-analysis.ts,
  // gen-viewer-fixtures.ts), and normal import.meta use: not a hit.
  const CLEAN = [
    "main(process.argv.slice(2));",
    "const args = process.argv.slice(2, 4);",
    "const first = process.argv[2]; const second = process.argv[3];",
    "const first = process.argv.at(2);",
    "const [, , first] = process.argv;",
    "const [, , ...rest] = process.argv;",
    "const [first, ...rest] = process.argv.slice(2);",
    "const n = process.argv.length;",
    "const launch = { argv: example.argv };",
    'const json = process.argv.includes("--json");',
    'const i = process.argv.indexOf("--perf"); const v = process.argv[i + 1];',
    "for (let i = 0; i < process.argv.length; i += 1) { const a = process.argv[i]; const v = process.argv[i + 1]; }",
    'const dir = process.argv.slice(2).find((a) => !a.startsWith("--"));',
    "const last = process.argv.slice(2).at(-1);",
    'const here = new URL("../x", import.meta.url);',
    'const root = resolve(import.meta.dirname, "..");',
    "const dir = dirname(fileURLToPath(import.meta.url));",
    "if (isEntryPoint(import.meta.url)) main();",
    "const s = currentEntryState(import.meta.url);",
  ];
  for (const source of CLEAN) {
    it(`clean: ${source}`, () => {
      expect(rawEntryChecks(source)).toEqual([]);
    });
  }

  // What the guard cannot catch, stated in its doc comment. Each is a complete entry check that
  // passes the scan. If a later change catches one, move it to the cases above.
  const KNOWN_GAPS = [
    "const here = fileURLToPath(import.meta.url); if (process.argv.includes(here)) main();",
    "for (let i = 1; i < 2; i++) switch (process.argv[i]) { case fileURLToPath(import.meta.url): main(); }",
    "for (let i = 1; i < 2; i++) if (new Set([fileURLToPath(import.meta.url)]).has(process.argv[i])) main();",
    "for (let i = 1; i < 2; i++) if (new RegExp(import.meta.filename).test(process.argv[i])) main();",
    "for (let i = 1; i < 2; i++) if (!relative(import.meta.filename, process.argv[i])) main();",
    'const { url } = import.meta; if (pathToFileURL(Reflect.get(process, "argv")[1]).href === url) main();',
    "const p = process; const { url } = import.meta; if (pathToFileURL(p.argv[1]).href === url) main();",
    "if (process.mainModule === module) main();",
  ];
  for (const source of KNOWN_GAPS) {
    it(`known gap, not caught: ${source}`, () => {
      expect(rawEntryChecks(source)).toEqual([]);
    });
  }
});

/**
 * Entry points still on a hand-written check. Both are live-run runners (Orgo VMs, the Sai arm),
 * which builders must not touch outside a brief that names them; each is a listed follow-up.
 * This list may only shrink: any .ts file under scripts/ or .github/scripts/ in which the scan
 * above reports a hit fails this test; a check in one of the scan's known gaps does not.
 * scripts/entry-point.ts is the one exempt file.
 */
const KNOWN_RAW = ["scripts/orgo/run.ts", "scripts/sai/run.ts"];
const SCANNED = ["scripts", ".github/scripts"];

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : tsFiles(full);
    return /\.(m|c)?ts$/.test(e.name) ? [full] : [];
  });
}

describe("no entry point under scripts/ or .github/scripts/ checks by hand (#801)", () => {
  const files = SCANNED.flatMap((d) => tsFiles(join(ROOT, d))).map((f) =>
    relative(ROOT, f).split("\\").join("/"),
  );

  it("scans the files it claims to", () => {
    expect(files).toContain("scripts/ci-required-green.ts");
    expect(files).toContain("scripts/m2-corrections-ab-run.ts");
    expect(files).toContain(".github/scripts/attribution-guard.ts");
    expect(files.length).toBeGreaterThan(50);
  });

  it("only the listed runners check by hand; scripts/entry-point.ts is the one helper", () => {
    const raw = files
      .filter((f) => rawEntryChecks(readFileSync(join(ROOT, f), "utf8"), f).length > 0)
      .sort();
    expect(raw).toEqual(["scripts/entry-point.ts", ...KNOWN_RAW].sort());
  });

  it("each fixed script, ci-required-green and the attribution guard use the helper", () => {
    for (const script of [...FIXED.map((f) => f.script), "ci-required-green.ts"]) {
      const text = readFileSync(join(ROOT, "scripts", script), "utf8");
      expect(text, script).toContain('from "./entry-point.ts"');
      expect(text, script).toMatch(/^if \(isEntryPoint\(import\.meta\.url\)\)/m);
    }
    const guard = readFileSync(join(ROOT, ".github", "scripts", "attribution-guard.ts"), "utf8");
    expect(guard).toContain('from "../../scripts/entry-point.ts"');
    expect(guard).toMatch(/^if \(isEntryPoint\(import\.meta\.url\)\)/m);
    const ab = readFileSync(join(ROOT, "scripts", "m2-corrections-ab-run.ts"), "utf8");
    expect(ab).toContain('from "./entry-point.ts"');
    expect(ab).toMatch(/^ {2}currentEntryState\(import\.meta\.url\),$/m);
  });
});
