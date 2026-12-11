/**
 * docs/ci.md, "What runs on a pull request" and "Security posture": no `pull_request_target`
 * trigger, no job reads a secret, `actions/checkout` runs with `persist-credentials: false`,
 * and event data reaches a `run:` script through `env:`, never through `${{ }}`.
 *
 * scripts/ci-hygiene-check.py enforces these (rules pull-request-target, no-secrets,
 * persist-credentials, run-interpolation) from a YAML parse, but only in
 * `ci hygiene (workflows)`, which is not a required check. This file runs the same four rules
 * on `.github/workflows/*.y(a)ml` and `.github/actions/**\/action.y(a)ml` in the required
 * `check` job (its name puts it in the safety set, so every PR runs it). The Node side has
 * no YAML parser, so the rules here read the text, and fail closed wherever the text could
 * hide what a parser would see:
 *  - pull-request-target: the word anywhere except on a line that is only a comment;
 *  - no-secrets: any `${{ }}` in the file (comments included) whose expression reads the
 *    `secrets` context, any `secrets:` key, and any expression it cannot read;
 *  - persist-credentials: each `uses: actions/checkout@...` (any letter case) needs, in its
 *    step, one block `with:` holding one `persist-credentials: false`; a `uses:` or `run:`
 *    value that is an alias, anchor or tag, a merge key `<<`, a flow mapping holding a
 *    step key, a tab in the indentation, a character YAML 1.1 reads as a line break, and a
 *    step this reader cannot delimit all fail;
 *  - run-interpolation: every `${{ }}` in a `run:` value (the key line plus every deeper
 *    line) reads only the `runner` and `matrix` contexts.
 * Not covered here: everything else ci-hygiene-check.py checks (permissions, pins, runners,
 * required-check uniqueness), a matrix whose values come from an expression, and inputs
 * that actions interpolate themselves (`actions/github-script`'s `script:`).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const SAFE_RUN = new Set(["runner", "matrix"]);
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

function scanWorkflow(text: string, rel = "workflow.yml"): Scan {
  const violations: string[] = [];
  const add = (rule: string, line: number, msg: string) =>
    violations.push(`${rule} ${rel}:${line}: ${msg}`);
  if (YAML11_BREAKS.some((c) => text.includes(c)))
    add("persist-credentials", 0, "a character YAML 1.1 reads as a line break");
  const lines = text.split(/\r?\n/);

  // run: values, and the lines that belong to them (script text, not YAML structure).
  const runBody = new Set<number>();
  let runs = 0;
  for (let n = 0; n < lines.length; n++) {
    if (runBody.has(n)) continue;
    const k = keyLine(lines[n] as string, "run");
    if (!k) continue;
    runs++;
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
    if (/^[*&!]/.test(value)) add("run-interpolation", n + 1, "`run:` is an alias, anchor or tag");
    for (const expr of expressionBodies(body)) {
      const roots = expr === null ? null : contextRoots(expr);
      if (roots === null)
        add("run-interpolation", n + 1, "`run:` holds an expression this reader cannot read");
      else {
        const bad = [...roots].filter((r) => !SAFE_RUN.has(r)).sort();
        if (bad.length > 0)
          add("run-interpolation", n + 1, `\`run:\` interpolates ${bad.join(", ")}; use env:`);
      }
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
