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
  const linkDir = mkdtempSync(join(tmpdir(), "myco-801-scripts-"));
  const linkedRoot = join(linkDir, "repo");
  symlinkSync(ROOT, linkedRoot, "dir");

  for (const { script, ran } of FIXED) {
    it(script, { timeout: 120_000 }, () => {
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", join(linkedRoot, "scripts", script)],
        { cwd: ROOT, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] },
      );
      expect(r.error).toBeUndefined();
      ran(r);
    });
  }
});

/**
 * The scan guard (B1). It parses each file and reports every hand-written "am I the script
 * being run?" check, in any of these spellings:
 * - `argv-index`: element 1 of `process.argv` read by index: `process.argv[1]`,
 *   `process.argv["1"]`, `process.argv.slice(k)[1 - k]`.
 * - `argv-at`: `process.argv.at(n)` (or on `.slice(k)`) that may be element 1: n + k = 1, a
 *   negative n, or an n that is not a literal.
 * - `argv-destructure`: an array pattern on `process.argv` (or `.slice(k)`) that binds element 1,
 *   in a declaration or an assignment, a rest element included.
 * - `argv-alias`: `process.argv`, or `process.argv.slice(k)` with k < 2 or not a literal, used
 *   as a value (stored, passed, returned) rather than indexed or called on directly.
 * - `meta-compare`: `===`, `!==`, `==` or `!=` with `import.meta.url` or `import.meta.filename`
 *   (bare, or inside `fileURLToPath(...)`, a template, any expression) on either side; also
 *   `endsWith`/`startsWith`/`includes`/`localeCompare` with one of them as receiver or argument.
 * - `meta-main`: `import.meta.main`; `require-main`: `require.main`.
 * It does not follow values through variables (`const i = 1; process.argv[i]`); a comparison of
 * such a value with `import.meta.url` is still `meta-compare`.
 */
function rawEntryChecks(source: string, fileName = "probe.ts"): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: string[] = [];
  const hit = (code: string, n: ts.Node) =>
    hits.push(`${code}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
  const strip = (n: ts.Expression): ts.Expression => {
    let e = n;
    while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) {
      e = e.expression;
    }
    return e;
  };
  const isProcessArgv = (n: ts.Expression): boolean => {
    const e = strip(n);
    if (ts.isPropertyAccessExpression(e)) {
      return (
        e.name.text === "argv" && ts.isIdentifier(e.expression) && e.expression.text === "process"
      );
    }
    if (ts.isElementAccessExpression(e)) {
      return (
        ts.isStringLiteralLike(e.argumentExpression) &&
        e.argumentExpression.text === "argv" &&
        ts.isIdentifier(e.expression) &&
        e.expression.text === "process"
      );
    }
    return false;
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
  /** `process.argv` -> 0, `process.argv.slice(k)` -> k, `.slice(?)` -> NaN, else undefined. */
  const argvBase = (n: ts.Expression): number | undefined => {
    const e = strip(n);
    if (isProcessArgv(e)) return 0;
    if (
      ts.isCallExpression(e) &&
      ts.isPropertyAccessExpression(e.expression) &&
      e.expression.name.text === "slice" &&
      isProcessArgv(e.expression.expression)
    ) {
      if (e.arguments.length === 0) return 0;
      return literalInt(e.arguments[0]) ?? Number.NaN;
    }
    return undefined;
  };
  const isMetaProp = (n: ts.Node, names: string[]): boolean =>
    ts.isPropertyAccessExpression(n) &&
    ts.isMetaProperty(n.expression) &&
    n.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    names.includes(n.name.text);
  const mentionsMetaPath = (n: ts.Node): boolean =>
    isMetaProp(n, ["url", "filename"]) || (ts.forEachChild(n, mentionsMetaPath) ?? false);
  const destructure = (
    elements: readonly ts.Node[],
    base: number,
    isRest: (el: ts.Node) => boolean,
    at: ts.Node,
  ) => {
    elements.forEach((el, i) => {
      if (ts.isOmittedExpression(el)) return;
      if (Number.isNaN(base) || base + i === 1 || (isRest(el) && base + i <= 1)) {
        hit("argv-destructure", at);
      }
    });
  };
  const EQUALITY = [
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken,
  ];
  const STRING_TESTS = ["endsWith", "startsWith", "includes", "localeCompare"];

  const visit = (node: ts.Node): void => {
    if (ts.isElementAccessExpression(node) && !isProcessArgv(node)) {
      const base = argvBase(node.expression);
      const idx = literalInt(node.argumentExpression);
      if (base !== undefined && idx !== undefined && (Number.isNaN(base) || base + idx === 1)) {
        hit("argv-index", node);
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "at"
    ) {
      const base = argvBase(node.expression.expression);
      if (base !== undefined) {
        const idx = literalInt(node.arguments[0]);
        if (idx === undefined || Number.isNaN(base) || (idx < 0 ? base <= 1 : base + idx === 1)) {
          hit("argv-at", node);
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const base = argvBase(node.initializer);
      if (base !== undefined && ts.isArrayBindingPattern(node.name)) {
        destructure(
          node.name.elements,
          base,
          (el) => ts.isBindingElement(el) && el.dotDotDotToken !== undefined,
          node,
        );
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isArrayLiteralExpression(strip(node.left))
    ) {
      const base = argvBase(node.right);
      if (base !== undefined) {
        destructure(
          (strip(node.left) as ts.ArrayLiteralExpression).elements,
          base,
          ts.isSpreadElement,
          node,
        );
      }
    }
    if (ts.isExpression(node) && strip(node) === node && argvBase(node) !== undefined) {
      const base = argvBase(node) as number;
      let p = node.parent;
      while (
        p &&
        (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p))
      ) {
        p = p.parent;
      }
      const usedDirectly =
        (ts.isPropertyAccessExpression(p) && strip(p.expression) === node) ||
        (ts.isElementAccessExpression(p) && strip(p.expression) === node) ||
        (ts.isVariableDeclaration(p) && ts.isArrayBindingPattern(p.name)) ||
        (ts.isBinaryExpression(p) &&
          p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isArrayLiteralExpression(strip(p.left)));
      const partOfSlice =
        isProcessArgv(node) &&
        ts.isPropertyAccessExpression(p) &&
        p.name.text === "slice" &&
        ts.isCallExpression(p.parent);
      if (!usedDirectly && !partOfSlice && (Number.isNaN(base) || base < 2)) {
        hit("argv-alias", node);
      }
    }
    if (ts.isBinaryExpression(node) && EQUALITY.includes(node.operatorToken.kind)) {
      if (mentionsMetaPath(node.left) || mentionsMetaPath(node.right)) hit("meta-compare", node);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      STRING_TESTS.includes(node.expression.name.text) &&
      (mentionsMetaPath(node.expression.expression) || node.arguments.some(mentionsMetaPath))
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

describe("the scan guard catches every spelling of a hand-written entry check (B1)", () => {
  // The round-1 verifier's two surviving mutants, verbatim.
  it("G1: a destructured second element compared with import.meta.url", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the template is source text under test
    const g1 = "const [, self] = process.argv; if (import.meta.url === `file://${self}`) main();";
    expect(codes(g1)).toEqual(["argv-destructure", "meta-compare"]);
  });

  it("G2: process.argv.at(1) inside a comparison with import.meta.url", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the template is source text under test
    const g2 = "if (import.meta.url === `file://${process.argv.at(1)}`) main();";
    expect(codes(g2)).toEqual(["argv-at", "meta-compare"]);
  });

  // One rule per sample, so dropping any one rule fails exactly its sample.
  const ONLY: [string, string][] = [
    ["const self = process.argv[1];", "argv-index"],
    ['const self = process.argv["1"];', "argv-index"],
    ["const self = process.argv.slice(1)[0];", "argv-index"],
    ["const self = (process.argv.slice(0))[1];", "argv-index"],
    ["const self = process.argv.at(1);", "argv-at"],
    ["const self = process.argv.at(-1);", "argv-at"],
    ["const self = process.argv.slice(1).at(0);", "argv-at"],
    ["const self = process.argv.at(n);", "argv-at"],
    ["const [, self] = process.argv;", "argv-destructure"],
    ["const [self] = process.argv.slice(1);", "argv-destructure"],
    ["const [node, ...rest] = process.argv;", "argv-destructure"],
    ["const [...all] = process.argv;", "argv-destructure"],
    ["let all; [...all] = process.argv.slice(1);", "argv-destructure"],
    ["let self; [, self] = process.argv;", "argv-destructure"],
    ["const a = process.argv;", "argv-alias"],
    ["check(process.argv);", "argv-alias"],
    ["check(process.argv.slice(1));", "argv-alias"],
    ["check(process.argv.slice(n));", "argv-alias"],
    ["if (fileURLToPath(import.meta.url) === resolve(p)) main();", "meta-compare"],
    ["if (import.meta.url !== pathToFileURL(p).href) process.exit(0);", "meta-compare"],
    ["if (import.meta.filename == p) main();", "meta-compare"],
    ["if (p.endsWith(fileURLToPath(import.meta.url))) main();", "meta-compare"],
    ["if (import.meta.url.includes(p)) main();", "meta-compare"],
    ["if (import.meta.main) main();", "meta-main"],
    ["if (require.main === module) main();", "require-main"],
  ];
  for (const [source, code] of ONLY) {
    it(`${code}: ${source}`, () => {
      expect(codes(source)).toEqual([code]);
    });
  }

  // Normal argv and import.meta use in scripts/ is not a hit.
  const CLEAN = [
    "main(process.argv.slice(2));",
    "const first = process.argv[2]; const second = process.argv[3];",
    "const [, , first] = process.argv;",
    "const [first, ...rest] = process.argv.slice(2);",
    "const [...args] = process.argv.slice(2);",
    'const json = process.argv.includes("--json");',
    'const i = process.argv.indexOf("--perf"); const v = process.argv[i + 1];',
    "for (let i = 2; i < process.argv.length; i++) use(process.argv[i]);",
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
});

/**
 * Entry points still on a hand-written check. Both are live-run runners (Orgo VMs, the Sai arm),
 * which builders must not touch outside a brief that names them; each is a listed follow-up.
 * This list may only shrink: a hand-written check in any spelling above, in any .ts file under
 * scripts/ or .github/scripts/, fails this test. scripts/entry-point.ts is the one exempt file.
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
