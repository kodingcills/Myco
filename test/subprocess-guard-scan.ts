/**
 * #604 F3: the scanner behind `test/subprocess-guard.test.ts`, the repo-wide guard that every
 * test subprocess which could reach a live `claude` launch runs with the three locks of
 * `test/pilot/launch-guard.test.ts` (PR #598 round 2, D2):
 *  - a TRAP `claude` first on PATH (an executable named `claude` written into a directory
 *    that the file puts first on PATH), so a regressed guard runs the trap, never the CLI;
 *  - `VITEST: "1"` in the child environment, so `realVmBackend` refuses to be built;
 *  - a `timeout` on the call, so a regression fails fast instead of sleeping through pacing;
 * and an explicit `env` (never `process.env` passed whole), so the trap PATH and VITEST are
 * what the child gets and no inherited credential variable reaches it.
 *
 * Which scripts count is computed, not listed: a "live-capable" module is one whose source
 * names the `claude` command as a string literal, or one that imports such a module, directly
 * or transitively (relative imports under `src/` and `scripts/`). A new script that reaches the
 * live driver joins the guard with no list edit.
 *
 * Pure functions over file text, so `test/subprocess-guard.test.ts` also runs them on synthetic
 * sources (each rule is shown to flag what it must).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** A string literal naming the `claude` command (in code; comments are stripped first). */
const CLAUDE_LITERAL = /["']claude["']/;

/** `src` without block comments and `//` line comments (a `//` inside a URL string is kept). */
export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[ \t])\/\/.*$/gm, "$1");
}

/** Every `.ts` file under `dir`, recursively (no `node_modules`), as absolute paths. */
export function tsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (name.endsWith(".ts")) out.push(p);
  }
  return out.sort();
}

/** The relative `.ts` modules `src` (the text of `file`) imports or re-exports. */
export function relativeImports(file: string, src: string): string[] {
  const out: string[] = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+\.ts)["']/g;
  for (let m = re.exec(src); m !== null; m = re.exec(src))
    out.push(resolve(dirname(file), m[1] as string));
  return out;
}

/**
 * The live-capable modules among `sources` (path to text): those naming the `claude` command,
 * and every module importing one, to a fixed point.
 */
export function liveCapable(sources: ReadonlyMap<string, string>): Set<string> {
  return new Set(liveChains(sources).keys());
}

/**
 * For each live-capable module, the import chain that makes it so: the module itself, then
 * each import, ending at the module that names the `claude` command (for the guard's report).
 */
export function liveChains(sources: ReadonlyMap<string, string>): Map<string, string[]> {
  const chains = new Map<string, string[]>();
  for (const [file, src] of sources)
    if (CLAUDE_LITERAL.test(stripComments(src))) chains.set(file, [file]);
  const imports = new Map<string, string[]>();
  for (const [file, src] of sources) imports.set(file, relativeImports(file, src));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [file, deps] of imports) {
      if (chains.has(file)) continue;
      const via = deps.find((d) => chains.has(d));
      if (via !== undefined) {
        chains.set(file, [file, ...(chains.get(via) as string[])]);
        grew = true;
      }
    }
  }
  return chains;
}

/** One subprocess call in a test file: the callee and its argument text. */
export interface SubprocessCall {
  readonly callee: string;
  /** 1-based line of the call. */
  readonly line: number;
  readonly args: string;
}

// Spelled at run time, so this file is not one of the calls it finds.
const CALLEES = ["spawnSync", "execFileSync", "execSync", "spawn", "execFile", "exec"];
const CALL_RE = new RegExp(`(?<![\\w.$])(${CALLEES.join("|")})\\s*\\(`, "g");

/** The text from just after `open` (an opening bracket) to its matching close. */
function balanced(src: string, open: number): string {
  let depth = 1;
  let i = open + 1;
  let quote: string | null = null;
  for (; i < src.length && depth > 0; i++) {
    const c = src[i] as string;
    if (quote !== null) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
  }
  return src.slice(open + 1, i - 1);
}

/** Every call of a Node subprocess function in `src` (not methods such as `re.exec(`). */
export function subprocessCalls(src: string): SubprocessCall[] {
  const out: SubprocessCall[] = [];
  CALL_RE.lastIndex = 0;
  for (let m = CALL_RE.exec(src); m !== null; m = CALL_RE.exec(src)) {
    const open = m.index + m[0].length - 1;
    out.push({
      callee: m[1] as string,
      line: src.slice(0, m.index).split("\n").length,
      args: balanced(src, open),
    });
  }
  return out;
}

/**
 * The text of `const <id> = ...` in `src` (to the end of that statement), or null. One level
 * of indirection is how the repo's tests pass a script path or the options object
 * (`const CLI = join(ROOT, "scripts", ...)`, `const opts = {...}`).
 */
export function constDefinition(src: string, id: string): string | null {
  const m = new RegExp(`(?:^|\\n)([ \\t]*)(?:export\\s+)?const\\s+${id}\\b[^=]*=`).exec(src);
  if (m === null) return null;
  const indent = (m[1] as string).length;
  let depth = 0;
  let quote: string | null = null;
  const start = m.index + m[0].length;
  for (let i = start; i < src.length; i++) {
    const c = src[i] as string;
    if (quote !== null) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && c === ";") return src.slice(start, i);
    else if (depth === 0 && c === "\n") {
      const next = /^([ \t]*)(\S)/.exec(src.slice(i + 1));
      if (next === null || (next[1] as string).length <= indent) return src.slice(start, i);
    }
  }
  return src.slice(start);
}

/** `args` with the definitions of the identifiers it names appended (two levels). */
export function resolvedText(src: string, args: string): string {
  let text = args;
  const seen = new Set<string>();
  for (let level = 0; level < 2; level++) {
    const ids = new Set(text.match(/\b[A-Za-z_$][\w$]*\b/g) ?? []);
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const def = constDefinition(src, id);
      if (def !== null) text += `\n${def}`;
    }
  }
  return text;
}

/** Commands that can run a repo script (directly, or through a path passed in). */
const RUNNERS = /^\s*(?:["'](?:npx|node|pnpm|tsx|bash|sh)["']|process\.execPath)\s*,/;

export interface GuardProblem {
  readonly file: string;
  readonly line: number;
  readonly why: string;
}

/**
 * The guard's problems for one test file (`rel`, its text `src`), given the basenames of the
 * live-capable scripts. A file is in scope when it names one of them. In scope, every
 * subprocess call that names one (after resolving constants) or runs a runner (`npx`, `node`,
 * `pnpm`, `tsx`, `bash`, `sh`, `process.execPath`) must carry a `timeout` and an explicit `env`
 * (never `process.env` whole), and the file must set `VITEST: "1"` and put a trap `claude`
 * first on PATH.
 */
export function guardProblems(
  rel: string,
  src: string,
  liveScripts: readonly string[],
): GuardProblem[] {
  const named = liveScripts.filter((s) => src.includes(s));
  if (named.length === 0) return [];
  const problems: GuardProblem[] = [];
  const calls = subprocessCalls(src).filter((c) => {
    const text = resolvedText(src, c.args);
    return RUNNERS.test(c.args) || liveScripts.some((s) => text.includes(s));
  });
  if (calls.length === 0) return [];
  for (const c of calls) {
    const text = resolvedText(src, c.args);
    if (!/\btimeout\s*:/.test(text))
      problems.push({ file: rel, line: c.line, why: `${c.callee} has no timeout` });
    if (!/\benv\b\s*[:,}]/.test(text))
      problems.push({ file: rel, line: c.line, why: `${c.callee} passes no explicit env` });
    if (/\benv\s*:\s*process\.env\b(?!\.)|\.\.\.\s*process\.env\b(?!\.)/.test(text))
      problems.push({
        file: rel,
        line: c.line,
        why: `${c.callee} passes process.env whole (the trap PATH and VITEST must be what the child gets)`,
      });
  }
  if (!/\bVITEST\s*:\s*["']1["']/.test(src) && !usesHelper(src, VITEST_HELPERS))
    problems.push({ file: rel, line: 1, why: `runs ${named.join(", ")} without VITEST: "1"` });
  if (!hasTrap(src))
    problems.push({
      file: rel,
      line: 1,
      why: `runs ${named.join(", ")} without a trap claude first on PATH`,
    });
  return problems;
}

/**
 * The shared trap helpers, by the function name a test calls and the test file defining it.
 * `test/subprocess-guard.test.ts` checks each definition has an inline trap (`hasInlineTrap`)
 * and, for `VITEST_HELPERS`, sets `VITEST: "1"` in the environment it returns.
 */
export const TRAP_HELPERS: Readonly<Record<string, string>> = {
  trapClaude: "test/trap-claude.ts",
  useClaudeTrap: "test/baseline/hcu-shell-live/helpers.ts",
};
export const VITEST_HELPERS: Readonly<Record<string, string>> = {
  trapClaude: "test/trap-claude.ts",
};

/** Whether `src` imports one of `helpers` from its defining file and calls it. */
function usesHelper(src: string, helpers: Readonly<Record<string, string>>): boolean {
  return Object.entries(helpers).some(([name, file]) => {
    const base = (file.split("/").pop() as string).replace(/\.ts$/, "");
    return (
      new RegExp(
        `import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["'][^"']*/${base}\\.ts["']`,
      ).test(src) && new RegExp(`\\b${name}\\(`).test(src)
    );
  });
}

/** Whether `src` has a trap `claude` (`hasInlineTrap`) or uses a shared trap helper. */
export function hasTrap(src: string): boolean {
  return hasInlineTrap(src) || usesHelper(src, TRAP_HELPERS);
}

/**
 * Whether `src` writes an executable named `claude` into a directory `DIR`
 * (`writeFileSync(join(DIR, "claude"), ...)`, or through `const BIN = join(DIR, "claude")`),
 * makes it executable (`chmodSync` of the same path) and puts `DIR` first on a PATH
 * (`` PATH: `${DIR}:... `` or `` PATH = `${DIR}${delimiter}... ``).
 */
export function hasInlineTrap(src: string): boolean {
  const dirs = new Map<string, string[]>(); // DIR -> the path expressions naming DIR/claude
  const joinRe = /join\(\s*([A-Za-z_$][\w$]*)\s*,\s*["']claude["']\s*\)/g;
  for (let m = joinRe.exec(src); m !== null; m = joinRe.exec(src)) {
    const dir = m[1] as string;
    const forms = dirs.get(dir) ?? [`join(${dir}, "claude")`];
    const bound = /const\s+([A-Za-z_$][\w$]*)\s*=\s*$/.exec(src.slice(0, m.index));
    if (bound !== null) forms.push(bound[1] as string);
    dirs.set(dir, forms);
  }
  for (const [dir, forms] of dirs) {
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const path = forms.map(esc).join("|");
    const written = new RegExp(`writeFileSync\\(\\s*(?:${path})\\s*,`).test(src);
    const executable = new RegExp(`chmodSync\\(\\s*(?:${path})\\s*,`).test(src);
    const first = new RegExp(`PATH\\s*[:=]\\s*\`\\$\\{${esc(dir)}\\}(?::|\\$\\{delimiter\\})`).test(
      src,
    );
    if (written && executable && first) return true;
  }
  return false;
}

/**
 * The live-capable scripts (`scripts/**`) of the repo at `root`, by path under `scripts/`,
 * each with its import chain (repo-relative) to the module that names the `claude` command.
 */
export function liveScriptChains(root: string): Map<string, string[]> {
  const sources = new Map<string, string>();
  for (const dir of ["src", "scripts"])
    for (const f of tsFiles(join(root, dir))) sources.set(f, readFileSync(f, "utf8"));
  const out = new Map<string, string[]>();
  for (const [f, chain] of liveChains(sources))
    if (relative(root, f).startsWith(`scripts${"/"}`))
      out.set(
        relative(join(root, "scripts"), f),
        chain.map((c) => relative(root, c)),
      );
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
}

/** The live-capable scripts' paths under `scripts/`, from the repo at `root`. */
export function liveScripts(root: string): string[] {
  return [...liveScriptChains(root).keys()];
}
