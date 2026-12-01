/**
 * Repo-wide (GitHub #652): every capability pre-registration's analysis entry point calls the
 * shared capability-analysis guard before any decision.
 *
 * For each active `docs/product/capability-prereg/<track>-v<k>/prereg.json` it reads the analysis
 * entry point (`analysis.script`, a path or `{ path }`), walks its relative imports with the
 * TypeScript AST, and requires that
 *  - the walk reaches `src/capability/analysis-guard.ts`;
 *  - some reached module calls `guardCapabilityAnalysis(...)` and `guardedVerdict(...)`,
 *    imported from the guard (so the verdict goes through the guard);
 *  - the pre-registration pins the guard by its current SHA-256 under `analysis.modules`, so
 *    the pre-registration hash covers it;
 *  - no guard call passes, as a pack's `committedHash`, the same expression it passes as
 *    `preregHash` (round-1 B1 on #716: that makes rule 3's commit check a tautology).
 * A pre-registration with no identifiable entry point fails: a new track's analysis cannot
 * land without adopting the guard. The detector is itself tested on fixtures.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { checkTV1Freeze } from "../../scripts/t-v1-freeze.ts";
import { CAPABILITY_ANALYSIS_GUARD_PATH } from "../../src/capability/analysis-guard.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const PREREG_DIR = "docs/product/capability-prereg";
const REQUIRED_CALLS = ["guardCapabilityAnalysis", "guardedVerdict"] as const;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The analysis entry point and the analysis files a pre-registration pins, path -> SHA-256,
 * across the shapes the tracks use:
 *  - the body is the document itself, or its `preregistration` member (track S);
 *  - `analysis` is a list of `{ path, sha256 }` (track V), or an object with any of
 *    `modules` / `files` (a list of `{ path, sha256 }`, or a `{ path: sha256 }` map),
 *    `script` (a path with `scriptSha256`, or `{ path, sha256 }`) and `module` with
 *    `moduleSha256` (track P);
 *  - the entry point is `analysis.script`, else the first `.ts` file named by the analysis
 *    command (`analysis.command`, or `analysisCommand` beside a list-shaped `analysis`).
 */
function analysisPins(raw: unknown): {
  entry: string | undefined;
  pins: Map<string, unknown>;
} {
  const pins = new Map<string, unknown>();
  const body = isObj(raw) && isObj(raw.preregistration) ? raw.preregistration : raw;
  if (!isObj(body)) return { entry: undefined, pins };
  const analysis = body.analysis;
  const addList = (list: unknown) => {
    if (Array.isArray(list))
      for (const m of list) if (isObj(m) && typeof m.path === "string") pins.set(m.path, m.sha256);
  };
  let entry: string | undefined;
  let command: unknown = body.analysisCommand;
  if (Array.isArray(analysis)) addList(analysis);
  else if (isObj(analysis)) {
    addList(analysis.modules);
    if (Array.isArray(analysis.files)) addList(analysis.files);
    else if (isObj(analysis.files))
      for (const [path, sha] of Object.entries(analysis.files)) pins.set(path, sha);
    const script = analysis.script;
    if (typeof script === "string") {
      entry = script;
      pins.set(script, analysis.scriptSha256);
    } else if (isObj(script) && typeof script.path === "string") {
      entry = script.path;
      pins.set(script.path, script.sha256);
    }
    if (typeof analysis.module === "string") pins.set(analysis.module, analysis.moduleSha256);
    command = analysis.command ?? command;
  }
  if (entry === undefined && typeof command === "string")
    entry = command.split(/\s+/).find((w) => /^[\w./-]+\.ts$/.test(w));
  return { entry, pins };
}

/** The text of property `name` of an object literal (`name: e` gives e, shorthand gives name). */
function propertyText(obj: ts.ObjectLiteralExpression, name: string, sf: ts.SourceFile) {
  for (const p of obj.properties) {
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return p.name.text;
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name)
      return p.initializer.getText(sf).replace(/\s+/g, "");
  }
  return undefined;
}

/**
 * Round-1 B1 on #716 (track J): a guard call whose `committedHash` is the very expression it
 * passes as `preregHash` makes rule 3's "the pack's commit holds this pre-registration" check
 * a tautology. Every `committedHash` inside the call's `packs` is compared, as written, to
 * `preregHash`; each equal one is returned with its line.
 */
function selfSuppliedCommittedHash(
  call: ts.CallExpression,
  sf: ts.SourceFile,
): { line: number; text: string }[] {
  const arg = call.arguments[0];
  if (arg === undefined || !ts.isObjectLiteralExpression(arg)) return [];
  const want = propertyText(arg, "preregHash", sf);
  if (want === undefined) return [];
  const out: { line: number; text: string }[] = [];
  const seek = (n: ts.Node) => {
    if (ts.isObjectLiteralExpression(n)) {
      const got = propertyText(n, "committedHash", sf);
      if (got === want)
        out.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text: got });
    }
    ts.forEachChild(n, seek);
  };
  for (const p of arg.properties)
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "packs")
      seek(p.initializer);
  return out;
}

/** Problems with one pre-registration's adoption of the guard; empty when it adopts it. */
function adoptionProblems(root: string, preregPath: string): string[] {
  const problems: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(root, preregPath), "utf8"));
  } catch {
    return ["prereg.json does not parse"];
  }
  const { entry, pins } = analysisPins(raw);
  if (typeof entry !== "string" || entry.length === 0)
    return ["no analysis entry point (analysis.script or the analysis command)"];
  const entryFull = resolve(root, entry);
  if (!existsSync(entryFull)) return [`the entry point ${entry} does not exist`];

  const guardFull = resolve(root, CAPABILITY_ANALYSIS_GUARD_PATH);
  const seen = new Set<string>();
  const calls = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file) || !existsSync(file)) return;
    seen.add(file);
    if (file === guardFull) return;
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    // Local names bound to the guard's exports in this module.
    const fromGuard = new Map<string, string>();
    const walk = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text.startsWith(".")
      ) {
        const target = resolve(dirname(file), node.moduleSpecifier.text);
        if (
          target === guardFull &&
          ts.isImportDeclaration(node) &&
          node.importClause?.namedBindings &&
          ts.isNamedImports(node.importClause.namedBindings)
        )
          for (const el of node.importClause.namedBindings.elements)
            fromGuard.set(el.name.text, (el.propertyName ?? el.name).text);
        visit(target);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const imported = fromGuard.get(node.expression.text);
        if (imported !== undefined) calls.add(imported);
        if (imported === "guardCapabilityAnalysis")
          for (const t of selfSuppliedCommittedHash(node, source))
            problems.push(
              `${relative(root, file)}:${t.line}: committedHash is the analysed pre-registration's own hash (${t.text}), not a lookup at the pack's commit`,
            );
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  };
  visit(entryFull);

  if (!seen.has(guardFull))
    problems.push(`${entry} does not reach ${CAPABILITY_ANALYSIS_GUARD_PATH}`);
  for (const name of REQUIRED_CALLS)
    if (!calls.has(name)) problems.push(`no module reached from ${entry} calls ${name}()`);

  const actual = existsSync(guardFull)
    ? createHash("sha256").update(readFileSync(guardFull)).digest("hex")
    : null;
  if (!pins.has(CAPABILITY_ANALYSIS_GUARD_PATH))
    problems.push("the analysis does not pin the guard");
  else if (pins.get(CAPABILITY_ANALYSIS_GUARD_PATH) !== actual)
    problems.push("the analysis pins another guard SHA-256");
  return problems;
}

// t-v1's retired entry point and guard are pinned to the round-one tree. Validate
// that freeze byte for byte. The current t-v2 analysis goes through the AST checks.
const HISTORICAL_T_V1 = `${PREREG_DIR}/t-v1/prereg.json`;
const preregs = readdirSync(join(ROOT, PREREG_DIR), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => `${PREREG_DIR}/${d.name}/prereg.json`)
  .filter((p) => existsSync(join(ROOT, p)));

describe("every capability pre-registration's analysis calls the shared guard (#652)", () => {
  it("finds every track's pre-registration on main", () => {
    expect(preregs).toEqual(
      expect.arrayContaining(
        ["i", "j", "k", "m", "p", "r", "s", "v"].map((t) => `${PREREG_DIR}/${t}-v1/prereg.json`),
      ),
    );
  });

  it("t-v1 keeps the audited historical entry point and guard pins, with t-v2 active", () => {
    expect(preregs).toContain(`${PREREG_DIR}/t-v2/prereg.json`);
    expect(checkTV1Freeze(ROOT)).toBe(
      "1b518b8323b4cfac1ccb50441364ac1be512c60b283a28d43755725aebe4a8d6",
    );
  });

  for (const p of preregs.filter((path) => path !== HISTORICAL_T_V1))
    it(`${p}: the entry point calls the guard, and the guard is pinned`, () => {
      expect(adoptionProblems(ROOT, p)).toEqual([]);
    });
});

describe("the adoption detector", () => {
  const guardSrc = readFileSync(join(ROOT, CAPABILITY_ANALYSIS_GUARD_PATH));
  const guardSha = createHash("sha256").update(guardSrc).digest("hex");
  function fixture(files: Record<string, string>, analysis: unknown): [string, string] {
    const root = mkdtempSync(join(tmpdir(), "guard-adoption-"));
    const put = (path: string, text: string | Buffer) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    put(CAPABILITY_ANALYSIS_GUARD_PATH, guardSrc);
    for (const [path, text] of Object.entries(files)) put(path, text);
    const prereg = `${PREREG_DIR}/x-v1/prereg.json`;
    put(prereg, JSON.stringify({ analysis }));
    return [root, prereg];
  }
  const pinned = (script: unknown) => ({
    script,
    modules: [{ path: CAPABILITY_ANALYSIS_GUARD_PATH, sha256: guardSha }],
  });
  const imp = (from: string) =>
    `import { guardCapabilityAnalysis, guardedVerdict } from "${from}";\n`;
  const CALLS =
    "const g = guardCapabilityAnalysis(x);\nexport const v = guardedVerdict(g, true);\n";
  const rel = (from: string) =>
    `./${relative(dirname(from), CAPABILITY_ANALYSIS_GUARD_PATH)}`.replace("./../", "../");

  it("accepts an entry point that calls both, directly or through an imported module", () => {
    const a = "src/x/analysis.ts";
    expect(adoptionProblems(...fixture({ [a]: imp(rel(a)) + CALLS }, pinned(a)))).toEqual([]);
    const s = "scripts/x.ts";
    expect(
      adoptionProblems(
        ...fixture(
          { [a]: imp(rel(a)) + CALLS, [s]: 'import { v } from "../src/x/analysis.ts";\n' },
          pinned({ path: s }),
        ),
      ),
    ).toEqual([]);
  });

  it("rejects an entry point that never reaches the guard", () => {
    const a = "src/x/analysis.ts";
    expect(adoptionProblems(...fixture({ [a]: "export const v = 1;\n" }, pinned(a)))).toEqual([
      `${a} does not reach ${CAPABILITY_ANALYSIS_GUARD_PATH}`,
      `no module reached from ${a} calls guardCapabilityAnalysis()`,
      `no module reached from ${a} calls guardedVerdict()`,
    ]);
  });

  it("rejects an entry point that imports the guard but never calls it", () => {
    const a = "src/x/analysis.ts";
    const text = `${imp(rel(a))}export const keep = [guardCapabilityAnalysis, guardedVerdict];\n`;
    expect(adoptionProblems(...fixture({ [a]: text }, pinned(a)))).toEqual([
      `no module reached from ${a} calls guardCapabilityAnalysis()`,
      `no module reached from ${a} calls guardedVerdict()`,
    ]);
  });

  it("rejects a same-named local function that is not the guard's", () => {
    const a = "src/x/analysis.ts";
    const text = `function guardCapabilityAnalysis(x: unknown) { return x; }\nfunction guardedVerdict(..._a: unknown[]) { return "shown"; }\n${CALLS}`;
    expect(adoptionProblems(...fixture({ [a]: text }, pinned(a))).length).toBeGreaterThan(0);
  });

  it("rejects a guard call whose committedHash is its own preregHash (round-1 B1 on #716)", () => {
    const a = "src/x/analysis.ts";
    const call = (preregHash: string, committed: string) =>
      `${imp(rel(a))}declare const hash: string, h: { x: string }, lookup: (c: string) => string | null;\n` +
      `const g = guardCapabilityAnalysis({ prereg: 1, ${preregHash}, packs: [{ recordedHash: "r", ${committed} }], rows: [] });\n` +
      "export const v = guardedVerdict(g, true);\n";
    const run = (text: string) => adoptionProblems(...fixture({ [a]: text }, pinned(a)));
    expect(run(call("preregHash: hash", "committedHash: hash"))).toEqual([
      `${a}:3: committedHash is the analysed pre-registration's own hash (hash), not a lookup at the pack's commit`,
    ]);
    expect(run(call("preregHash: h.x", "committedHash: h . x"))).toHaveLength(1);
    expect(run(call("preregHash", "committedHash: preregHash"))).toHaveLength(1);
    // A lookup at the pack's commit, or a separately derived value, is accepted.
    expect(run(call("preregHash: hash", 'committedHash: lookup("c")'))).toEqual([]);
    expect(run(call("preregHash: hash", "committedHash: h.x"))).toEqual([]);
  });

  it("rejects a guard that is not pinned, or pinned at another SHA-256", () => {
    const a = "src/x/analysis.ts";
    const files = { [a]: imp(rel(a)) + CALLS };
    expect(adoptionProblems(...fixture(files, { script: a }))).toEqual([
      "the analysis does not pin the guard",
    ]);
    expect(
      adoptionProblems(
        ...fixture(files, {
          script: a,
          modules: [{ path: CAPABILITY_ANALYSIS_GUARD_PATH, sha256: "0".repeat(64) }],
        }),
      ),
    ).toEqual(["the analysis pins another guard SHA-256"]);
  });

  it("reads every track's pin shape: files map or list, script/module pairs, a list, S's wrapper", () => {
    const a = "src/x/analysis.ts";
    const s = "scripts/x-analysis.ts";
    const files = { [a]: imp(rel(a)) + CALLS, [s]: 'import { v } from "../src/x/analysis.ts";\n' };
    const G = CAPABILITY_ANALYSIS_GUARD_PATH;
    const cmd = `npx tsx ${s} --pack <pack>`;
    const shapes: Record<string, unknown> = {
      "I: files map + command": { analysis: { command: cmd, files: { [s]: "x", [G]: guardSha } } },
      "M/R: files list + command": {
        analysis: { command: cmd, files: [{ path: s }, { path: G, sha256: guardSha }] },
      },
      "P: script + module pairs": {
        analysis: { script: s, scriptSha256: "x", module: G, moduleSha256: guardSha },
      },
      "V: a list + analysisCommand": {
        analysisCommand: cmd,
        analysis: [{ path: s }, { path: G, sha256: guardSha }],
      },
      "S: preregistration wrapper": {
        preregistration: {
          analysis: { script: { path: s }, modules: [{ path: G, sha256: guardSha }] },
        },
      },
    };
    for (const [name, doc] of Object.entries(shapes)) {
      const [root, prereg] = fixture(files, {});
      writeFileSync(join(root, prereg), JSON.stringify(doc));
      expect(adoptionProblems(root, prereg), name).toEqual([]);
      // The same shape with the guard's pin at another SHA-256 is rejected.
      writeFileSync(join(root, prereg), JSON.stringify(doc).replaceAll(guardSha, "0".repeat(64)));
      expect(adoptionProblems(root, prereg), name).toEqual([
        "the analysis pins another guard SHA-256",
      ]);
    }
  });

  it("rejects a pre-registration with no entry point, or a missing one", () => {
    expect(adoptionProblems(...fixture({}, { modules: [] }))).toEqual([
      "no analysis entry point (analysis.script or the analysis command)",
    ]);
    expect(adoptionProblems(...fixture({}, { command: "npx tsx <pack>", modules: [] }))).toEqual([
      "no analysis entry point (analysis.script or the analysis command)",
    ]);
    expect(adoptionProblems(...fixture({}, pinned("src/x/gone.ts")))).toEqual([
      "the entry point src/x/gone.ts does not exist",
    ]);
  });
});
