/**
 * No-prose P2-6/P2-7 follow-up: every prose cut recorded in docs/agent-text-audit.md §7 is gone
 * from its file, and the guard that now carries the rule is a real test on a required job's path.
 *
 * The cut list is the fenced `json` block after the `<!-- noprose-cuts -->` marker in
 * docs/agent-text-audit.md. Each entry names the cut text, the guard test, the required job and
 * how that job reaches the guard:
 *   - `"via": "plan"`: for a docs-only change, its narrowest mode, the planner
 *     (`scripts/ci-plan.py`) lists the guard in its smoke, safety or directory-scanning set, and
 *     the required `check` job runs those sets in every mode but full (which runs every test).
 *   - `"via": "step:<name>"`: the required job runs the step `<name>` with no `if:` and no
 *     `continue-on-error:`, and its `unittest discover -s <dir> -p '<glob>'` line selects the guard.
 * The list's `row` values must be exactly the Row cells of §7's `**cut**` rows, in both
 * directions, so a row cannot say "cut" without the list watching its prose, and the list cannot
 * name a row the table keeps.
 * That the guard fails when its rule is broken is shown by the mutations in §7, not here.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "..", "..");
const AUDIT = "docs/agent-text-audit.md";
const MARK = "<!-- noprose-cuts -->";

type Cut = { row: string; file: string; cut: string; guard: string; job: string; via: string };

/** The cut list from the audit doc; throws when the marker or its block is missing or malformed. */
function readCuts(): Cut[] {
  const text = readFileSync(join(REPO, AUDIT), "utf8");
  const at = text.indexOf(MARK);
  if (at === -1) throw new Error(`${AUDIT} has no ${MARK} cut list`);
  const block = /^```json\n([\s\S]*?)\n```$/m.exec(text.slice(at + MARK.length));
  if (!block) throw new Error(`no json block after ${MARK}`);
  const list: unknown = JSON.parse(block[1] as string);
  if (!Array.isArray(list) || list.length === 0) throw new Error("the cut list is empty");
  for (const c of list) {
    for (const key of ["row", "file", "cut", "guard", "job", "via"])
      if (typeof c?.[key] !== "string" || c[key] === "")
        throw new Error(`cut entry lacks ${key}: ${JSON.stringify(c)}`);
  }
  return list as Cut[];
}

const SECTION = "## 7. P2-6/P2-7 prose cuts";
const HEADER = "| Row (file, rule) | Decision | Guard test | Required job | Mutation | Result |";
const DECISIONS = ["keep", "**cut**"];

type Row = {
  row: string;
  decision: string;
  guard: string;
  job: string;
  mutation: string;
  result: string;
};

/**
 * The §7 decision table. §7 runs from its heading to the next `## ` heading or the end of the
 * file. Outside fenced code blocks, every line of §7 that contains `|` must be a well-formed row
 * of one table: it starts at column 0 with `|`, ends with `|`, has 6 cells and no escaped pipe,
 * and the table's lines are contiguous and end before the cut-list marker. Any other line with a
 * `|` throws, so a row cannot drop out of the check by losing a cell, gaining an indent, losing
 * its leading pipe or sitting in a second table.
 */
function readTable(text: string): Row[] {
  const from = text.indexOf(`\n${SECTION}\n`);
  if (from === -1) throw new Error(`${AUDIT} has no "${SECTION}" section`);
  const next = text.indexOf("\n## ", from + 1);
  const lines = text.slice(from + 1, next === -1 ? undefined : next).split("\n");
  const marker = lines.indexOf(MARK);
  if (marker === -1) throw new Error(`${MARK} is not in "${SECTION}"`);
  const at: number[] = [];
  let fenced = false;
  lines.forEach((l, i) => {
    if (/^ {0,3}(```|~~~)/.test(l)) fenced = !fenced;
    else if (!fenced && l.includes("|")) at.push(i);
  });
  if (fenced) throw new Error("§7 has an unclosed code fence");
  if (at.length === 0) throw new Error("§7 has no table");
  const first = at[0] as number;
  at.forEach((i, k) => {
    const l = lines[i] as string;
    if (i !== first + k) throw new Error(`§7 line with | outside the one table: ${l}`);
    if (i > marker) throw new Error(`§7 table line after ${MARK}: ${l}`);
    if (!l.startsWith("|") || !l.endsWith("|")) throw new Error(`malformed §7 table line: ${l}`);
    if (l.includes("\\|")) throw new Error(`escaped pipe in a §7 row: ${l}`);
  });
  const [header, rule, ...body] = at.map((i) => lines[i] as string);
  if (header !== HEADER) throw new Error(`unexpected §7 table header: ${header}`);
  if (rule !== "|---|---|---|---|---|---|") throw new Error("§7 table has no separator line");
  if (body.length === 0) throw new Error("§7 table has no rows");
  return body.map((l) => {
    const cells = l
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length !== 6) throw new Error(`§7 row is not 6 cells: ${l}`);
    const [row, decision, guard, job, mutation, result] = cells as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    return { row, decision, guard, job, mutation, result };
  });
}

const auditText = () => readFileSync(join(REPO, AUDIT), "utf8");

/** `text` with `from` replaced by `to`; throws unless `from` occurs exactly once. */
function swap(text: string, from: string, to: string): string {
  const at = text.indexOf(from);
  if (at === -1 || text.indexOf(from, at + 1) !== -1)
    throw new Error(`expected exactly one ${JSON.stringify(from.slice(0, 60))}`);
  return text.slice(0, at) + to + text.slice(at + from.length);
}

/** The backticked tokens in `s`. */
const ticks = (s: string) => [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);

/** A repo path with a directory and an extension, and an optional `:line` suffix. */
const REPO_PATH = /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z]+)(:\S*)?$/;

/** The planner's sets a §7 Required job cell can name, by the cell's words. */
const SETS = { "smoke set": "smoke", "safety set": "safety", "directory-scanning set": "scanners" };

/** A doc's short name, as §2 keys its rows: `docs/architecture/runtime.md` is `runtime`. */
const short = (path: string) => basename(path).replace(/\.md$/, "");

/**
 * The §2 row keys, as `<doc>:<lines>`: every line number or range in a §2 row's first cell. The
 * doc is the row's own prefix (`runtime: 209–210`) or else the first file its `###` heading names.
 */
function sectionTwoKeys(text: string): Set<string> {
  const two = text.slice(text.indexOf("\n## 2. Claims\n"), text.indexOf("\n## 3. "));
  const keys = new Set<string>();
  let doc = "";
  for (const l of two.split("\n")) {
    if (l.startsWith("### ")) doc = short(ticks(l)[0] ?? "");
    if (!l.startsWith("| ")) continue;
    let first = (l.split("|")[1] as string).trim().replace(/\(now [^)]*\)/g, "");
    let rowDoc = doc;
    const pre = /^([A-Za-z0-9-]+): (.*)$/.exec(first);
    if (pre) [rowDoc, first] = [pre[1] as string, pre[2] as string];
    for (const m of first.matchAll(/\d+(?:–\d+)?/g)) keys.add(`${rowDoc}:${m[0]}`);
  }
  return keys;
}

/**
 * The §7 follow-up text this PR added to §3 (each P2-6/P2-7 row, from "Follow-up (§7)" to the end
 * of its cell) and §4 (the "P2-6/P2-7 prose-cut follow-up (§7)" paragraph).
 */
function followUps(text: string): string[] {
  const out: string[] = [];
  for (const l of text.split("\n")) {
    if (/^\| P2-[67] \|/.test(l)) {
      const at = l.indexOf("Follow-up (§7)");
      if (at === -1) throw new Error(`no §7 follow-up in §3 row: ${l.slice(0, 40)}`);
      out.push(l.slice(at, l.indexOf(" |", at)));
    }
    if (l.startsWith("P2-6/P2-7 prose-cut follow-up (§7):")) out.push(l);
  }
  if (out.length !== 3) throw new Error(`expected 3 §7 follow-ups in §3 and §4, got ${out.length}`);
  return out;
}

/**
 * Each line reference after a backticked doc name, as `<doc>:<lines>`: `x.md` 1–5, 7–13 and 251
 * gives three. A number followed by `→` is a byte count (`docs/ci.md` 52243 → 52062), skipped.
 */
function docLineRefs(s: string): string[] {
  const refs: string[] = [];
  const re = /`([^`]+\.md)` (\d+(?:–\d+)?(?:(?:, | and )\d+(?:–\d+)?)*)( →)?/g;
  for (const m of s.matchAll(re)) {
    if (m[3]) continue;
    for (const r of (m[2] as string).matchAll(/\d+(?:–\d+)?/g))
      refs.push(`${short(m[1] as string)}:${r[0]}`);
  }
  return refs;
}

/** Whitespace-insensitive text, so a cut cannot hide behind a re-wrapped line. */
const flat = (s: string) => s.replace(/\s+/g, " ").trim();

const required: string[] = JSON.parse(
  readFileSync(join(REPO, "scripts/ci-required-checks.json"), "utf8"),
).required;

/** The planner's outputs for a pull request that changes only one new, unnamed doc. */
function docsOnlyPlan(): Record<string, string> {
  const res = spawnSync(
    "python3",
    ["-I", "scripts/ci-plan.py", "--event", "pull_request", "--files", "docs/zz-noprose-probe.md"],
    { cwd: REPO, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
  );
  if (res.status !== 0) throw new Error(`ci-plan.py failed: ${res.stderr}`);
  const out: Record<string, string> = {};
  for (const line of res.stdout.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/** The lines of top-level job `key` in ci.yml, up to the next job key. */
function job(key: string): string[] {
  const lines = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8").split(/\r?\n/);
  const start = lines.indexOf(`  ${key}:`);
  if (start === -1) throw new Error(`ci.yml has no job ${key}`);
  let end = start + 1;
  while (end < lines.length && !/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[end] as string)) end++;
  return lines.slice(start, end);
}

/** The lines of the step named `name` in a job (6-space step items), or throws. */
function step(jobLines: string[], name: string): string[] {
  const start = jobLines.indexOf(`      - name: ${name}`);
  if (start === -1) throw new Error(`no step named ${name}`);
  let end = start + 1;
  while (
    end < jobLines.length &&
    !/^ {6}- /.test(jobLines[end] as string) &&
    !/^ {0,5}\S/.test(jobLines[end] as string)
  )
    end++;
  return jobLines.slice(start, end);
}

/** A shell glob with `*` only, as a whole-name regex. */
function glob(g: string): RegExp {
  const parts = g.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join(".*")}$`);
}

/** The `check` step that runs the planner's lists in every mode but full, and its command. */
const NARROW_STEP = "Test (core smoke, safety set, directory-scanning tests and doc tests)";
const NARROW_RUN = "pnpm exec vitest run $SMOKE $SAFETY $SCANNERS $DOC_TESTS";

/** The job that executes `jobKey`'s steps: `jobKey` itself, or its shard job when it is
 * an aggregate report job (verifying the report job requires the shard job to succeed). */
function stepsJob(jobKey: string): string[] {
  const lines = job(jobKey);
  if (jobKey === "check") {
    const text = lines.join("\n");
    if (text.includes("needs: [plan, check-ubuntu-shard]")) {
      expect(text).toContain("needs.check-ubuntu-shard.result");
      expect(text).toContain('if [ "$SHARDS_RESULT" != "success" ]; then');
      expect(text).toContain("exit 1");
      return job("check-ubuntu-shard");
    }
  }
  return lines;
}

/** Whether step `name` of job `jobKey` runs unconditionally and its `unittest discover` selects `guard`. */
function stepRunsGuard(jobKey: string, name: string, guard: string): void {
  const lines = step(stepsJob(jobKey), name);
  expect(
    lines.some((l) => /^ {8}(if|continue-on-error):/.test(l)),
    "the step is conditional",
  ).toBe(false);
  const discover = lines
    .map((l) => /unittest discover -s (\S+) -p '([^']+)'/.exec(l))
    .find((m) => m !== null);
  if (!discover) throw new Error("the step runs no unittest discover");
  expect(dirname(guard), guard).toBe(discover[1]);
  expect(basename(guard), guard).toMatch(glob(discover[2] as string));
}

let planCache: Record<string, string> | undefined;
const plan = () => {
  planCache ??= docsOnlyPlan();
  return planCache;
};

const cuts = readCuts();

describe("the §7 table reader fails closed (round 2 verifier, B1)", () => {
  const text = auditText();
  const ROW = "| `docs/ci.md` no persisted credentials | **cut** |";
  const HOSTED = "| `docs/ci.md` GitHub-hosted runners only | keep |";
  const HOSTED_CUT = "| `docs/ci.md` GitHub-hosted runners only | **cut** |";
  const ENTRY = /,\n {2}\{\n {4}"row": "`docs\/ci\.md` no persisted credentials",[\s\S]*?\n {2}\}/;
  const hostedLine = (t: string) =>
    t.split("\n").find((l) => l.startsWith(HOSTED_CUT) || l.startsWith(HOSTED)) as string;

  it("reads the real table", () => {
    expect(readTable(text).length).toBeGreaterThan(0);
    expect(ENTRY.test(text), "the persisted-credentials list entry").toBe(true);
  });

  it("a **cut** row with one leading space, its list entry dropped, throws", () => {
    const t = swap(text, `\n${ROW}`, `\n ${ROW}`).replace(ENTRY, "");
    expect(() => readTable(t)).toThrow(/malformed §7 table line/);
  });

  it("a keep row relabelled **cut** with one leading space throws", () => {
    const t = swap(text, `\n${HOSTED}`, `\n ${HOSTED_CUT}`);
    expect(() => readTable(t)).toThrow(/malformed §7 table line/);
  });

  it("a keep row relabelled **cut** with its leading `| ` removed throws", () => {
    const t = swap(text, `\n${HOSTED}`, `\n${HOSTED_CUT.slice(2)}`);
    expect(() => readTable(t)).toThrow(/malformed §7 table line/);
  });

  it("a **cut** row moved into a second table after the list throws", () => {
    const row = swap(hostedLine(text), HOSTED, HOSTED_CUT);
    const moved = swap(text, `\n${hostedLine(text)}`, "");
    const t = `${moved.trimEnd()}\n\n${HEADER}\n|---|---|---|---|---|---|\n${row}\n`;
    expect(() => readTable(t)).toThrow(/outside the one table|after <!-- noprose-cuts -->/);
  });

  it("a second table before the list, or a stray `|` line, throws", () => {
    const row = hostedLine(text);
    const two = swap(text, `\n${row}`, `\n${row}\n\n${HEADER}\n|---|---|---|---|---|---|`);
    expect(() => readTable(two)).toThrow(/outside the one table/);
    const stray = swap(text, `\n${MARK}`, `\nsee a | b\n\n${MARK}`);
    expect(() => readTable(stray)).toThrow(/outside the one table/);
  });
});

describe("no-prose P2-6/P2-7 cuts (docs/agent-text-audit.md §7)", () => {
  const table = readTable(auditText());

  it("every §7 row's decision is exactly keep or **cut**", () => {
    for (const t of table) expect(DECISIONS, `${t.row}: ${t.decision}`).toContain(t.decision);
  });

  it("§7 has 14 rows, 2 of them **cut** (a forgotten row or cut fails here)", () => {
    expect(table.map((t) => t.decision)).toHaveLength(14);
    expect(table.filter((t) => t.decision === "**cut**")).toHaveLength(2);
  });

  it("every path a §7 row names exists, with no line number; each Row cell starts with one", () => {
    for (const t of table) {
      const first = ticks(t.row)[0] ?? "";
      expect(t.row.startsWith(`\`${first}\``) && REPO_PATH.test(first), t.row).toBe(true);
      for (const cell of Object.values(t))
        for (const tok of ticks(cell)) {
          expect(tok, `a line number in §7: ${tok}`).not.toMatch(/^:\d/);
          const m = REPO_PATH.exec(tok);
          if (!m) continue;
          expect(m[2], `a line number in §7: ${tok}`).toBeUndefined();
          expect(existsSync(join(REPO, m[1] as string)), `${m[1]} is missing`).toBe(true);
        }
    }
  });

  it("every planner set and step a §7 Required job cell names runs its guard", () => {
    let lastStep = "";
    for (const t of table) {
      const guards = ticks(t.guard).filter((g) => REPO_PATH.test(g) && g.startsWith("test/"));
      for (const [words, key] of Object.entries(SETS)) {
        if (!t.job.includes(words)) continue;
        const ts = guards.filter((g) => g.endsWith(".test.ts"));
        expect(ts.length, `${t.row}: no guard for "${words}"`).toBeGreaterThan(0);
        for (const g of ts)
          expect((plan()[key] ?? "").split(" "), `${t.row}: ${g} in ${key}`).toContain(g);
      }
      const named = /^`check`, step `([^`]+)`/.exec(t.job);
      if (named) lastStep = named[1] as string;
      if (named || t.job.startsWith("`check`, same step")) {
        expect(lastStep, `${t.row}: "same step" with no step before it`).not.toBe("");
        for (const g of guards.filter((x) => x.endsWith(".py")))
          stepRunsGuard("check", lastStep, g);
        for (const s of ticks(t.guard).filter((x) => x.startsWith("scripts/")))
          expect(step(stepsJob("check"), lastStep).join("\n"), `${t.row}: ${s}`).toContain(s);
      }
      if (t.job.includes("`pnpm lint` (every mode but docs)")) {
        const lint = step(stepsJob("check"), "Lint");
        expect(lint).toContain("        if: env.MODE != 'docs'");
        expect(lint).toContain("        run: pnpm lint");
      }
      const not = /in `([^`]+)`, not required/.exec(t.job);
      if (not) {
        expect(job("ci-hygiene").join("\n")).toContain(`name: ${not[1]}`);
        expect(required).not.toContain(not[1]);
      }
    }
  }, 60_000); // the planner reads every source file: about 6 s

  it("each line reference in the §3 and §4 §7 follow-ups is a §2 row key", () => {
    const text = auditText();
    const keys = sectionTwoKeys(text);
    const refs = followUps(text).flatMap(docLineRefs);
    expect(refs.length).toBeGreaterThan(10);
    for (const r of refs) expect(keys, `${r} is not a §2 row`).toContain(r);
  });

  it("each cut entry's row names its file", () => {
    for (const c of cuts) expect(c.row.startsWith(`\`${c.file}\` `), c.row).toBe(true);
  });

  it("the cut list is exactly the §7 cut rows, each once, in both directions", () => {
    const cutRows = table.filter((t) => t.decision === "**cut**").map((t) => t.row);
    const listed = cuts.map((c) => c.row);
    expect(new Set(cutRows).size, "a §7 row appears twice").toBe(cutRows.length);
    expect(new Set(listed).size, "a cut-list row appears twice").toBe(listed.length);
    for (const r of cutRows) expect(listed, `§7 cuts ${r} but the list omits it`).toContain(r);
    for (const r of listed) expect(cutRows, `the list has ${r}, not a §7 cut row`).toContain(r);
  });

  it.each(cuts.map((c) => [c.row, c] as const))("%s: the prose is gone", (_row, c) => {
    const text = flat(readFileSync(join(REPO, c.file), "utf8"));
    expect(text.includes(flat(c.cut)), `${c.file} still holds: ${c.cut}`).toBe(false);
  });

  it.each(cuts.map((c) => [c.row, c] as const))(
    "%s: the guard exists and a required job runs it",
    (_row, c) => {
      expect(existsSync(join(REPO, c.guard)), `${c.guard} is missing`).toBe(true);
      expect(required, `${c.job} (ubuntu-latest) is not a required check`).toContain(
        `${c.job} (ubuntu-latest)`,
      );
      if (c.via === "plan") {
        expect(c.job).toBe("check");
        expect(plan().mode).toBe("docs");
        const lists = ["smoke", "safety", "scanners"] as const;
        const listed = lists.flatMap((k) => (plan()[k] ?? "").split(" "));
        expect(listed).toContain(c.guard);
        // In every mode but full (which runs every test) the required job runs those lists.
        const run = step(stepsJob("check"), NARROW_STEP);
        expect(run).toContain("        if: env.MODE != 'full'");
        for (const k of lists) expect(run.join("\n")).toContain(`\${{ needs.plan.outputs.${k} }}`);
        expect(run.join("\n")).toContain(NARROW_RUN);
        return;
      }
      if (!c.via.startsWith("step:")) throw new Error(`unknown via: ${c.via}`);
      stepRunsGuard(c.job, c.via.slice("step:".length), c.guard);
    },
    60_000, // the planner reads every source file: about 6 s
  );
});
