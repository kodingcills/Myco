/**
 * docs/ci.md, "What runs on a pull request" and "Security posture": no `pull_request_target`
 * trigger, no job reads a secret, `actions/checkout` runs with `persist-credentials: false`,
 * and event data reaches a `run:` script through `env:`, never through `${{ }}`.
 *
 * The enforcement of these four rules is scripts/ci-hygiene-check.py (rules
 * pull-request-target, no-secrets, persist-credentials, run-interpolation), which reads a
 * YAML parse. The required `check` job and its macOS shards run it in every mode, in the
 * step `Workflow security rules (parser, every mode)`, together with
 * test/ci-hygiene/test_ci_hygiene_probes.py, which runs every #1280 verifier probe through it.
 *
 * This file is an extra, defence-in-depth layer, not the enforcement and not complete. It
 * runs the same four rules on `.github/workflows/*.y(a)ml` and
 * `.github/actions/**\/action.y(a)ml` (its name puts it in the safety set, so every PR runs
 * it). The Node side has no YAML parser, so the rules here read the text, and they catch
 * ordinary spellings only. The `unreadable` rule refuses some forms a parser reads
 * differently, but not all: the round 2 verifier of #1280 found 25 forms (a job id `run`,
 * comment-wrapped expressions, flow collections over two lines, U+00A0, `?` without a
 * space, and others) that pass this file and that the parser checker refuses. The forms
 * refused here:
 *  - unreadable: a carriage return outside CRLF; and on every line that is YAML structure
 *    (not a `run:` or `shell:` script body or another block scalar body) an explicit `?` key
 *    or `:` value indicator, an anchor or tag on any node, a backslash in a double-quoted
 *    scalar (an escape or a line join), and a quoted scalar that does not close on its line;
 *  - pull-request-target: the word anywhere except on a line that is only a comment;
 *  - no-secrets: any `${{ }}` in the file (comments included) whose expression reads the
 *    `secrets` context, any `secrets:` key, and any expression it cannot read;
 *  - persist-credentials: each `uses: actions/checkout@...` (any letter case) needs, in its
 *    step, one block `with:` holding one `persist-credentials: false`; a `uses:` or `run:`
 *    value that is an alias, anchor or tag, a merge key `<<`, a flow mapping holding a
 *    step key, a tab in the indentation, a character YAML 1.1 reads as a line break, and a
 *    step this reader cannot delimit all fail;
 *  - run-interpolation: every `${{ }}` in a `run:` or `shell:` value (the key line plus
 *    every deeper line) reads only the `runner` and `matrix` contexts.
 * Not covered here: everything else ci-hygiene-check.py checks (permissions, pins, runners,
 * required-check uniqueness), a matrix whose values come from an expression, and inputs
 * that actions interpolate themselves (`actions/github-script`'s `script:`).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const SAFE_RUN = new Set(["runner", "matrix"]);
const SCRIPT_KEY = "(?:run|shell)";
const LITERALS = new Set(["true", "false", "null", "nan", "infinity"]);
const STEP_KEYS = /[{,]\s*["']?(uses|run|with|persist-credentials|secrets|steps)["']?\s*:/;
// NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR: line breaks to YAML 1.1 only.
const YAML11_BREAKS = [0x85, 0x2028, 0x2029].map((c) => String.fromCharCode(c));

interface Scan {
  violations: string[];
  checkouts: number;
  runs: number;
}

/** The body of each `${{ ... }}`; null for one that never closes. Single-quoted strings are
 * skipped when looking for the closing `}}` (`''` is an escaped quote), as GitHub does. */
function expressionBodies(text: string): (string | null)[] {
  const out: (string | null)[] = [];
  let pos = 0;
  for (;;) {
    const start = text.indexOf("${{", pos);
    if (start === -1) return out;
    let i = start + 3;
    let quoted = false;
    let end = -1;
    while (i < text.length) {
      if (text[i] === "'") {
        if (quoted && text.startsWith("''", i)) {
          i += 2;
          continue;
        }
        quoted = !quoted;
      } else if (!quoted && text.startsWith("}}", i)) {
        end = i;
        break;
      }
      i++;
    }
    if (end === -1) {
      out.push(null);
      return out;
    }
    out.push(text.slice(start + 3, end));
    pos = end + 2;
  }
}

/** The contexts an expression reads, lower-cased; null when a string never closes. */
function contextRoots(body: string): Set<string> | null {
  let kept = "";
  for (let i = 0; i < body.length; ) {
    if (body[i] !== "'") {
      kept += body[i];
      i++;
      continue;
    }
    let j = i + 1;
    let k: number;
    for (;;) {
      k = body.indexOf("'", j);
      if (k === -1) return null;
      if (body.startsWith("''", k)) {
        j = k + 2;
        continue;
      }
      break;
    }
    kept += " ";
    i = k + 1;
  }
  const roots = new Set<string>();
  for (const m of kept.matchAll(/[A-Za-z_][A-Za-z0-9_-]*/g)) {
    const at = m.index as number;
    const prev = at > 0 ? (kept[at - 1] as string) : "";
    if (prev && /[.\w-]/.test(prev)) continue; // a property name, or the tail of 1e3
    const after = kept.slice(at + m[0].length).trimStart();
    if (after.startsWith("(")) continue; // a function
    const word = m[0].toLowerCase();
    if (!LITERALS.has(word)) roots.add(word);
  }
  return roots;
}

const indentOf = (line: string) => (/^ */.exec(line) as RegExpExecArray)[0].length;
const blank = (line: string) => /^\s*(#.*)?$/.test(line);
/** A `key:` line: [key column, inline value without a trailing comment], or null. */
function keyLine(line: string, key: string): [number, string] | null {
  const m = new RegExp(`^(\\s*(?:-\\s+)*)(["']?)${key}\\2\\s*:(?:\\s+(.*?))?\\s*$`).exec(line);
  if (!m) return null;
  const value = (m[3] ?? "").replace(/(^|\s)#.*$/, "").trim();
  return [(m[1] as string).length, value];
}
const unquote = (v: string) => /^(["'])(.*)\1$/.exec(v)?.[2] ?? v;

/** What one structural line (not script text) holds that this reader refuses, and the column
 * of the key or item that owns a block scalar (`|`, `>`) opened on it. */
interface LineRead {
  problem: string | null;
  block: number | null;
}

/** Reads one line token by token as YAML would, and fails closed on what the text-level rules
 * cannot see through: an explicit `?` key or `:` value indicator, an anchor or tag on any
 * node, a backslash in a double-quoted scalar (an escape), and a quoted scalar that does not
 * close on its line. */
function readLine(line: string): LineRead {
  const space = (j: number) => j >= line.length || /\s/.test(line[j] as string);
  const refuse = (problem: string): LineRead => ({ problem, block: null });
  let flow = 0;
  let atNode = true;
  let owner = indentOf(line);
  let token = owner;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (/\s/.test(c)) continue;
    if (c === "#" && (i === 0 || space(i - 1))) break;
    if (atNode) {
      if (flow === 0 && c === "-" && space(i + 1)) {
        owner = i;
        continue;
      }
      if ((c === "?" || c === ":") && space(i + 1))
        return refuse(`an explicit \`${c}\` key or value indicator`);
      if (c === "&" || c === "!") return refuse("an anchor or tag");
      if (c === "|" || c === ">") return { problem: null, block: owner };
      if (c === "[" || c === "{") {
        flow++;
        continue;
      }
      token = i;
      atNode = false;
      if (c === '"' || c === "'") {
        let j = i + 1;
        for (; j < line.length; j++) {
          if (c === '"' && line[j] === "\\")
            return refuse("a backslash (an escape) in a double-quoted scalar");
          if (c === "'" && line.startsWith("''", j)) j++;
          else if (line[j] === c) break;
        }
        if (j >= line.length) return refuse("a quoted scalar that does not close on its line");
        i = j;
        if (line[i + 1] === ":") {
          owner = token;
          atNode = true;
          i++;
        }
        continue;
      }
    }
    if (c === ":" && (space(i + 1) || (flow > 0 && /[,[\]{}]/.test(line[i + 1] as string)))) {
      owner = token;
      atNode = true;
    } else if (flow > 0 && c === ",") atNode = true;
    else if (flow > 0 && (c === "]" || c === "}")) flow--;
  }
  return { problem: null, block: null };
}

function scanWorkflow(text: string, rel = "workflow.yml"): Scan {
  const violations: string[] = [];
  const add = (rule: string, line: number, msg: string) =>
    violations.push(`${rule} ${rel}:${line}: ${msg}`);
  if (YAML11_BREAKS.some((c) => text.includes(c)))
    add("persist-credentials", 0, "a character YAML 1.1 reads as a line break");
  const lines = text.split(/\r?\n/);

  // run: and shell: values, and the lines that belong to them (script text, not YAML
  // structure). GitHub runs a `shell:` template with `{0}` as the script, so it is script too.
  const runBody = new Set<number>();
  let runs = 0;
  for (let n = 0; n < lines.length; n++) {
    if (runBody.has(n)) continue;
    const k = keyLine(lines[n] as string, SCRIPT_KEY);
    if (!k) continue;
    const key = keyLine(lines[n] as string, "run") ? "run" : "shell";
    if (key === "run") runs++;
    const [col, value] = k;
    let body = (lines[n] as string).slice((lines[n] as string).indexOf(":", col) + 1);
    let m = n + 1;
    while (
      m < lines.length &&
      ((lines[m] as string).trim() === "" || indentOf(lines[m] as string) > col)
    ) {
      body += `\n${lines[m]}`;
      runBody.add(m);
      m++;
    }
    if (/^[*&!]/.test(value))
      add("run-interpolation", n + 1, `\`${key}:\` is an alias, anchor or tag`);
    for (const expr of expressionBodies(body)) {
      const roots = expr === null ? null : contextRoots(expr);
      if (roots === null)
        add("run-interpolation", n + 1, `\`${key}:\` holds an expression this reader cannot read`);
      else {
        const bad = [...roots].filter((r) => !SAFE_RUN.has(r)).sort();
        if (bad.length > 0)
          add("run-interpolation", n + 1, `\`${key}:\` interpolates ${bad.join(", ")}; use env:`);
      }
    }
  }

  // unreadable: what a parser would read differently from the rules below.
  if (/\r(?!\n)/.test(text)) add("unreadable", 0, "a carriage return that is not part of CRLF");
  const scriptText = new Set(runBody);
  for (let n = 0; n < lines.length; n++) {
    if (scriptText.has(n)) continue;
    const line = lines[n] as string;
    const run = keyLine(line, SCRIPT_KEY);
    // A plain or block script value is script text; only its key, or a quoted value, is YAML.
    const read = readLine(
      run && !/^["']/.test(run[1]) ? line.slice(0, line.indexOf(":", run[0]) + 1) : line,
    );
    if (read.problem) add("unreadable", n + 1, read.problem);
    if (read.block === null) continue;
    for (let m = n + 1; m < lines.length; m++) {
      const next = lines[m] as string;
      if (next.trim() !== "" && indentOf(next) <= read.block) break;
      scriptText.add(m);
    }
  }

  // no-secrets, over the whole text.
  for (const expr of expressionBodies(text)) {
    const roots = expr === null ? null : contextRoots(expr);
    if (roots === null) add("no-secrets", 0, "an expression this reader cannot read");
    else if (roots.has("secrets"))
      add("no-secrets", 0, "an expression reads the `secrets` context");
  }

  let checkouts = 0;
  lines.forEach((line, n) => {
    if (/^\s*#/.test(line)) return;
    if (/^ *\t/.test(line)) add("persist-credentials", n + 1, "a tab in the indentation");
    if (line.includes("pull_request_target"))
      add("pull-request-target", n + 1, "a `pull_request_target` trigger");
    if (keyLine(line, "secrets") || /[{,]\s*["']?secrets["']?\s*:/.test(line))
      add("no-secrets", n + 1, "a `secrets:` key");
    if (runBody.has(n)) return;
    const structural = line.replace(/\$\{\{.*?\}\}/g, "");
    if (/(^|[\s{,[-])<<\s*:/.test(structural))
      add("persist-credentials", n + 1, "a YAML merge key");
    if (STEP_KEYS.test(structural))
      add("persist-credentials", n + 1, "a step key inside a flow mapping");
    const u = keyLine(line, "uses");
    if (!u) return;
    const [col, value] = u;
    if (value === "" || /^[*&!|>]/.test(value)) {
      add("persist-credentials", n + 1, "`uses:` is not a literal on its line");
      return;
    }
    if (!/^actions\/checkout@/i.test(unquote(value))) return;
    checkouts++;
    const problem = checkoutProblem(lines, n, col);
    if (problem) add("persist-credentials", n + 1, problem);
  });
  return { violations, checkouts, runs };
}

/** Why the checkout step whose `uses:` key sits at (line n, column col) does not set
 * `persist-credentials: false`, or null when it does. */
function checkoutProblem(lines: string[], n: number, col: number): string | null {
  const contentCol = (line: string) =>
    ((/^(\s*(?:-\s+)*)/.exec(line) as RegExpExecArray)[1] as string).length;
  let start = n;
  if (!/^\s*-\s/.test(lines[n] as string)) {
    start = -1;
    for (let m = n - 1; m >= 0; m--) {
      const line = lines[m] as string;
      if (blank(line)) continue;
      if (indentOf(line) >= col) continue;
      if (/^\s*-\s/.test(line) && contentCol(line) === col) start = m;
      break;
    }
    if (start === -1) return "cannot find the step this `uses:` belongs to";
  }
  let end = start + 1;
  const inStep = (line: string) => blank(line) || indentOf(line) >= col;
  while (end < lines.length && inStep(lines[end] as string)) end++;
  const withs: number[] = [];
  for (let m = start; m < end; m++) {
    const k = keyLine(lines[m] as string, "with");
    if (k && k[0] === col) withs.push(m);
  }
  if (withs.length === 0) return "no `with:`; set `persist-credentials: false`";
  if (withs.length > 1) return "more than one `with:`";
  const w = withs[0] as number;
  if ((keyLine(lines[w] as string, "with") as [number, string])[1] !== "")
    return "`with:` is written inline; write it as a block";
  const children: number[] = [];
  for (let m = w + 1; m < end; m++) {
    const line = lines[m] as string;
    if (blank(line)) continue;
    if (indentOf(line) <= col) break;
    children.push(m);
  }
  if (children.length === 0) return "`with:` is empty";
  const childCol = indentOf(lines[children[0] as number] as string);
  const isItem = (line: string) => indentOf(line) === childCol && /^\s*-(\s|$)/.test(line);
  if (children.some((m) => isItem(lines[m] as string))) return "`with:` is a list, not a mapping";
  const persist = children.filter(
    (m) =>
      indentOf(lines[m] as string) === childCol &&
      keyLine(lines[m] as string, "persist-credentials") !== null,
  );
  if (persist.length !== 1)
    return `${persist.length} \`persist-credentials\` keys; need exactly one, set to false`;
  const value = (
    keyLine(lines[persist[0] as number] as string, "persist-credentials") as [number, string]
  )[1];
  if (!/^(false|False|FALSE|"false"|'false')$/.test(value))
    return `\`persist-credentials\` is \`${value}\`; it must be false`;
  return null;
}

function files(): string[] {
  const out: string[] = [];
  const wf = join(ROOT, ".github", "workflows");
  for (const f of readdirSync(wf)) if (/\.ya?ml$/i.test(f)) out.push(join(wf, f));
  const walk = (dir: string) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return; // no .github/actions directory
    }
    for (const e of entries) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (/^action\.ya?ml$/i.test(e)) out.push(p);
    }
  };
  walk(join(ROOT, ".github", "actions"));
  return out.sort();
}

describe("this repo's workflows pass the CI security rules (required check)", () => {
  const texts = files().map((f) => [f, readFileSync(f, "utf8")] as const);
  const scans = texts.map(([f, text]) => scanWorkflow(text, relative(ROOT, f)));

  it("found workflows, checkout steps and run steps to check", () => {
    expect(scans.length).toBeGreaterThanOrEqual(1);
    // Every line that names actions/checkout was read as a checkout step.
    const named = texts.reduce((s, [, t]) => s + (t.match(/actions\/checkout@/gi) ?? []).length, 0);
    expect(scans.reduce((s, x) => s + x.checkouts, 0)).toBe(named);
    expect(named).toBeGreaterThanOrEqual(1);
    expect(scans.reduce((s, x) => s + x.runs, 0)).toBeGreaterThanOrEqual(1);
  });

  it("no pull_request_target, no secret read, no persisted credentials, no event data in run:", () => {
    expect(scans.flatMap((s) => s.violations)).toEqual([]);
  });
});

const SHA = "11d5960a326750d5838078e36cf38b85af677262";
/** A GitHub Actions expression, and its opening, built so no plain string holds `${`. */
const OPEN = "$" + "{{";
const gha = (body: string) => `${OPEN} ${body} }}`;
const CLEAN = `name: CI
on:
  pull_request:
permissions:
  contents: read
jobs:
  check:
    runs-on: \${{ matrix.os }}
    steps:
      - name: Checkout
        uses: actions/checkout@${SHA} # v4.4.0
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/checkout@${SHA} # v4.4.0
        with:
          persist-credentials: "false"
      - run: echo \${{ runner.os == 'Linux' && '--with-deps' || '' }} \${{ matrix.os }}
      - name: env
        env:
          TITLE: \${{ github.event.pull_request.title }}
        run: |
          set -e
          echo "$TITLE"
`;
const rules = (text: string) => scanWorkflow(text).violations.map((v) => v.split(" ")[0]);
function mutate(old: string, next: string): string {
  if (!CLEAN.includes(old)) throw new Error(`fixture has no ${old}`);
  return CLEAN.replace(old, next);
}

describe("each rule bites on a seeded violation", () => {
  it("control: the clean fixture passes", () => {
    const scan = scanWorkflow(CLEAN);
    expect(scan.violations).toEqual([]);
    expect([scan.checkouts, scan.runs]).toEqual([2, 2]);
  });

  it("pull-request-target: as a trigger, but not in a comment line", () => {
    expect(rules(mutate("  pull_request:\n", "  pull_request_target:\n"))).toContain(
      "pull-request-target",
    );
    expect(rules(mutate("on:\n  pull_request:\n", "on: [push, pull_request_target]\n"))).toContain(
      "pull-request-target",
    );
    expect(rules(mutate("on:\n", "# never pull_request_target\non:\n"))).toEqual([]);
  });

  /** The rules the fixture breaks with its block `run:` line, or its inline one, replaced. */
  const inBlockRun = (line: string) =>
    rules(mutate('          echo "$TITLE"\n', `          ${line}\n`));
  const inLineRun = (tail: string) =>
    rules(mutate("      - run: echo", `      - run: echo ${tail}`));
  /** The rules the fixture breaks once `line` is added to the env-step's `env:`. */
  const withEnv = (line: string) =>
    rules(mutate("          TITLE:", `          ${line}\n          TITLE:`));
  const withJobKey = (line: string) => rules(mutate("    runs-on:", `    ${line}\n    runs-on:`));

  for (const expr of ["secrets.NPM", "Secrets['X']", "toJSON(secrets)", "SECRETS . X"])
    it(`no-secrets: \${{ ${expr} }}`, () => {
      expect(withEnv(`T: \${{ ${expr} }}`)).toContain("no-secrets");
    });

  it("no-secrets: a secrets: key, block or flow, and an unreadable expression", () => {
    expect(withJobKey("secrets: inherit")).toContain("no-secrets");
    expect(withJobKey("with: {secrets: inherit}")).toContain("no-secrets");
    expect(withEnv(`T: ${OPEN} 'open }}`)).toContain("no-secrets");
  });

  it("no-secrets: a literal or a property named secrets is not a read", () => {
    expect(withEnv(`T: ${gha("format('secrets')")}`)).toEqual([]);
    expect(withEnv(`T: ${gha("github.event.secrets")}`)).toEqual([]);
  });

  const persistCases: [string, string, string][] = [
    [
      "missing key",
      "          fetch-depth: 0\n          persist-credentials: false\n",
      "          fetch-depth: 0\n",
    ],
    ["true", "persist-credentials: false", "persist-credentials: true"],
    ["YAML 1.1 no", "persist-credentials: false", "persist-credentials: no"],
    ["expression", "persist-credentials: false", `persist-credentials: ${gha("false")}`],
    ["no with", '        with:\n          persist-credentials: "false"\n', ""],
    [
      "inline with",
      '        with:\n          persist-credentials: "false"\n',
      "        with: {persist-credentials: false}\n",
    ],
    [
      "array-wrapped with",
      '          persist-credentials: "false"\n',
      '          - persist-credentials: "false"\n',
    ],
    [
      "duplicate key",
      "          persist-credentials: false\n",
      "          persist-credentials: false\n          persist-credentials: true\n",
    ],
    [
      "upper-case owner, no key",
      `        uses: actions/checkout@${SHA} # v4.4.0\n        with:\n          fetch-depth: 0\n          persist-credentials: false`,
      `        uses: Actions/Checkout@${SHA} # v4.4.0\n        with:\n          fetch-depth: 0`,
    ],
    ["alias uses", `        uses: actions/checkout@${SHA} # v4.4.0`, "        uses: *co"],
    ["merge key", "          fetch-depth: 0\n", "          <<: *w\n"],
    ["tab indent", "          fetch-depth: 0\n", "\t  fetch-depth: 0\n"],
    [
      "YAML 1.1 line break",
      "          fetch-depth: 0\n",
      `          fetch-depth: 0${YAML11_BREAKS[1]}\n`,
    ],
  ];
  for (const [name, old, next] of persistCases)
    it(`persist-credentials: ${name}`, () => {
      expect(rules(mutate(old, next))).toContain("persist-credentials");
    });

  for (const expr of [
    "github.event.pull_request.title",
    "github.head_ref",
    "github['head_ref']",
    "inputs.x",
    "env.TITLE",
    "steps.a.outputs.b",
    "needs.plan.outputs.mode",
    "format('{0}', github.head_ref)",
  ])
    it(`run-interpolation: \${{ ${expr} }} in run:`, () => {
      expect(inBlockRun(`echo "\${{ ${expr} }}"`)).toContain("run-interpolation");
      expect(inLineRun(`\${{ ${expr} }}`)).toContain("run-interpolation");
    });

  it("run-interpolation: an alias run: and an unreadable expression fail", () => {
    expect(rules(mutate("      - run: echo", "      - run: *script\n      - run: echo"))).toContain(
      "run-interpolation",
    );
    expect(inBlockRun(`echo ${OPEN} github.head_ref`)).toContain("run-interpolation");
  });
});

describe("the guard refuses what it cannot read (round 1 verifier probes)", () => {
  const step = (text: string) => mutate("      - name: env\n", `${text}      - name: env\n`);
  const trigger = (text: string) => mutate("on:\n  pull_request:\n", text);
  const jobKey = (text: string) => mutate("    runs-on:", `    ${text}\n    runs-on:`);
  const envKey = (text: string) =>
    mutate("          TITLE:", `          ${text}\n          TITLE:`);
  const headRef = gha("github.head_ref");
  const checkout = `      - uses: actions/checkout@${SHA} # v4.4.0\n        with:\n          persist-credentials: "false"\n`;
  /** The guard fails a workflow on a violation, or when a line naming actions/checkout@ was
   * not read as a checkout step (the repo test's count backstop). */
  const guardFails = (text: string) => {
    const scan = scanWorkflow(text);
    const named = (text.match(/actions\/checkout@/gi) ?? []).length;
    return scan.violations.length > 0 || scan.checkouts !== named;
  };
  const probes: [string, string][] = [
    // Escapes in double-quoted scalars, and the backslash-newline join.
    ["escaped run key", step(`      - "ru\\x6e": echo ${headRef}\n`)],
    ["escaped expression opener in run:", step(`      - run: "echo \\x24{{ github.head_ref }}"\n`)],
    ["escaped secrets expression, \\x7b", envKey(`T: "$\\x7b{ secrets.X }}"`)],
    ["escaped secrets expression, \\u0024", envKey(`T: "\\u0024{{ secrets.X }}"`)],
    [
      "backslash-newline join into a secrets expression",
      envKey(`T: "$\\\n            {{ secrets.X }}"`),
    ],
    [
      "backslash-newline join in run:",
      step(`      - run: "echo $\\\n          {{ github.head_ref }}"\n`),
    ],
    ["escaped trigger in a flow list", trigger(`on: ["pull_request\\x5ftarget"]\n`)],
    ["escaped trigger key", trigger(`on:\n  "pull_request_t\\x61rget":\n`)],
    ["escaped checkout name, no with:", step(`      - uses: "actions/check\\x6fut@${SHA}"\n`)],
    ["escaped secrets: key", jobKey(`"secr\\x65ts": inherit`)],
    [
      "escaped duplicate persist-credentials key",
      mutate(
        "persist-credentials: false\n",
        'persist-credentials: false\n          "persist-credential\\x73": true\n',
      ),
    ],
    // Explicit keys.
    ["? run / : value", step(`      - ? run\n        : echo ${headRef}\n`)],
    ["? secrets / : inherit", jobKey("? secrets\n    : inherit")],
    ["? pull_request_target", trigger("on:\n  ? pull_request_target\n")],
    ["? uses / : checkout", step(`      - ? uses\n        : actions/checkout@${SHA}\n`)],
    ["a bare : value line", step("      - name: x\n        : echo\n")],
    // An anchor or tag before a key, or on any node.
    ["&k run:", step(`      - name: a\n        &k run: echo ${headRef}\n`)],
    ["!!str run:", step(`      - name: a\n        !!str run: echo ${headRef}\n`)],
    ["! run:", step(`      - name: a\n        ! run: echo ${headRef}\n`)],
    ["&s secrets:", jobKey("&s secrets: inherit")],
    ["!!str secrets:", jobKey("!!str secrets: inherit")],
    ["&a uses: checkout", step(`      - &a uses: actions/checkout@${SHA}\n`)],
    ["anchor in a flow mapping", step(`      - {&a run: echo ${headRef}}\n`)],
    ["anchor on a value", step("      - name: &n x\n        run: echo\n")],
    // A quoted scalar continued on the next line, at the key's indentation.
    ["double-quoted run: continued", step(`      - run: "echo\n        ${headRef}"\n`)],
    ["single-quoted run: continued", step(`      - run: 'echo\n        ${headRef}'\n`)],
    [
      "persist-credentials inside a quoted ref:",
      mutate(
        "          fetch-depth: 0\n          persist-credentials: false\n",
        '          ref: "x\n          persist-credentials: false\n          "\n',
      ),
    ],
    [
      "with: inside a quoted name:",
      mutate(
        checkout,
        `      - uses: actions/checkout@${SHA} # v4.4.0\n        name: "x\n        with:\n          persist-credentials: false\n        "\n`,
      ),
    ],
    // A carriage return outside CRLF.
    ["CR: trigger behind a comment", trigger("on:\n  # c\r  pull_request_target:\n")],
    ["CR: run behind a name", step(`      - name: x\r        run: echo ${headRef}\n`)],
    ["CR: secrets: behind a comment", jobKey("# c\r    secrets: inherit")],
    ["CR: checkout behind a comment", step(`      # c\r      - uses: actions/checkout@${SHA}\n`)],
    [
      "CR: duplicate persist-credentials",
      mutate(
        "persist-credentials: false\n",
        "persist-credentials: false\r          persist-credentials: true\n",
      ),
    ],
  ];
  for (const [name, text] of probes)
    it(`unreadable: ${name}`, () => {
      expect(rules(text)).toContain("unreadable");
      expect(guardFails(text)).toBe(true);
    });

  it("the four rules broken at once with escapes (verifier 1's end-to-end plant)", () => {
    const text = step(
      `      - uses: "actions/check\\x6fut@${SHA}"\n      - env:\n          M: "$\\x7b{ secrets.M }}"\n        "ru\\x6e": echo ${headRef}\n`,
    ).replace("on:\n  pull_request:\n", 'on: ["pull_request\\x5ftarget"]\n');
    expect(guardFails(text)).toBe(true);
    expect(rules(text).filter((r) => r === "unreadable")).toHaveLength(4);
  });

  it("run-interpolation: event data in a shell: template, on a step or in defaults", () => {
    const title = gha("github.event.pull_request.title");
    expect(
      rules(step(`      - shell: bash -c "echo ${title}; {0}"\n        run: echo\n`)),
    ).toContain("run-interpolation");
    expect(
      rules(jobKey(`defaults:\n      run:\n        shell: bash -c '${headRef} {0}'`)),
    ).toContain("run-interpolation");
    expect(
      rules(step(`      - shell: bash -c "${gha("runner.os")} {0}"\n        run: echo\n`)),
    ).toEqual([]);
  });

  it("control: script and block scalar text, and plain quoting, are not refused", () => {
    const text = step(
      [
        `      - uses: actions/github-script@${SHA}`,
        "        with:",
        "          script: |",
        "            ? x",
        '            const a = "open',
        '            "\\x41" & !b',
        "      - name: 'it''s \"fine\"'",
        "        run: |",
        '          printf "a\\tb\\n" \\',
        "            ? &x !y",
        '      - "name": "a # b"',
        '        with: {a: "b", c: \'d\', e: [f, "g"]}',
        '        run: echo "x: \'y" # c',
        "",
      ].join("\n"),
    );
    expect(scanWorkflow(text).violations).toEqual([]);
    expect(scanWorkflow(`${CLEAN.replace(/\n/g, "\r\n")}`).violations).toEqual([]);
  });
});

// #1280 round 3 (coordinator ruling 2026-12-11): the parser checker is the enforcement, and
// it runs in the required `check` job and each macOS shard. This file is in the safety set,
// so every mode of `check` runs this pin: removing the parser step, or adding an `if:`,
// `continue-on-error` or any other key to it, fails a required check here. The workflow
// logic around the step (every mode runs it, a failing command fails it, no PyYAML fails
// it) is executed in test/ci-hygiene/test_ci_plan.py.
const PARSER_STEPS = [
  "      - uses: actions/setup-python@a26af69be951a213d495a4c3e4e4022e16d87065 # v5.6.0",
  "        id: hygiene-python",
  "        with:",
  '          python-version: "3.12"',
  "          update-environment: false",
  "      - name: Install PyYAML (hash pinned)",
  "        env:",
  `          HYGIENE_PYTHON: ${gha("steps.hygiene-python.outputs.python-path")}`,
  "        run: |",
  '          "$HYGIENE_PYTHON" -m venv "$RUNNER_TEMP/hygiene-venv"',
  '          export PATH="$RUNNER_TEMP/hygiene-venv/bin:$PATH"',
  "          python3 -m pip install --require-hashes --only-binary :all: --no-deps -r scripts/ci-hygiene-requirements.txt",
  "      - name: Workflow security rules (parser, every mode)",
  "        run: |",
  '          export PATH="$RUNNER_TEMP/hygiene-venv/bin:$PATH"',
  "          python3 -I scripts/ci-hygiene-check.py",
  "          python3 -I -m unittest discover -s test/ci-hygiene -p 'test_ci_hygiene_*.py'",
  "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0",
].join("\n");

/** The lines of top-level job `key` in ci.yml, up to the next job key. */
function ciJob(key: string): string {
  const lines = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8").split("\n");
  const start = lines.indexOf(`  ${key}:`);
  expect(start, `no job ${key}`).toBeGreaterThan(-1);
  let end = start + 1;
  while (end < lines.length && !/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[end] as string)) end++;
  return lines.slice(start, end).join("\n");
}

describe("the parser checker runs in the required check jobs (#1280 round 3, #1268)", () => {
  for (const key of ["check-ubuntu-shard", "check-macos-shard"]) {
    it(`${key}: the parser steps, verbatim, with no key that could skip or excuse them`, () => {
      const job = ciJob(key);
      expect(job.split(PARSER_STEPS).length - 1).toBe(1);
      expect(job).not.toMatch(/continue-on-error|^ {4}defaults:|^ {6}shell:|^ {8}shell:/m);
    });
  }

  for (const [report, shard] of [
    ["check", "check-ubuntu-shard"],
    ["check-macos", "check-macos-shard"],
  ] as const) {
    it(`${report}: requires ${shard} to succeed, with no key that could excuse failure`, () => {
      const job = ciJob(report);
      expect(job).toContain(`needs: [plan, ${shard}]`);
      expect(job).toContain(`SHARDS_RESULT: ${gha(`needs.${shard}.result`)}`);
      expect(job).not.toMatch(/continue-on-error|^ {4}defaults:|^ {6}shell:|^ {8}shell:/m);
    });
  }
});

describe("the expression reader", () => {
  it("finds the contexts an expression reads", () => {
    expect([...(contextRoots(" format('{0}', github.head_ref) ") ?? [])]).toEqual(["github"]);
    expect([...(contextRoots(" 1e3 > 0 && true ") ?? [])]).toEqual([]);
    expect([...(contextRoots(" 'it''s' == runner.os ") ?? [])]).toEqual(["runner"]);
    expect(contextRoots(" 'open ")).toBeNull();
    expect(expressionBodies(`a ${gha("x")} b ${gha("'y}}'")}`)).toEqual([" x ", " 'y}}' "]);
    expect(expressionBodies(`${OPEN} open`)).toEqual([null]);
  });
});
