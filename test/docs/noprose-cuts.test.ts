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

const cuts = readCuts();

describe("no-prose P2-6/P2-7 cuts (docs/agent-text-audit.md §7)", () => {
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
        const plan = docsOnlyPlan();
        expect(plan.mode).toBe("docs");
        const lists = ["smoke", "safety", "scanners"] as const;
        const listed = lists.flatMap((k) => (plan[k] ?? "").split(" "));
        expect(listed).toContain(c.guard);
        // In every mode but full (which runs every test) the required job runs those lists.
        const run = step(job("check"), NARROW_STEP);
        expect(run).toContain("        if: env.MODE != 'full'");
        for (const k of lists) expect(run.join("\n")).toContain(`\${{ needs.plan.outputs.${k} }}`);
        expect(run.join("\n")).toContain(NARROW_RUN);
        return;
      }
      if (!c.via.startsWith("step:")) throw new Error(`unknown via: ${c.via}`);
      const lines = step(job(c.job), c.via.slice("step:".length));
      expect(
        lines.some((l) => /^ {8}(if|continue-on-error):/.test(l)),
        "the step is conditional",
      ).toBe(false);
      const discover = lines
        .map((l) => /unittest discover -s (\S+) -p '([^']+)'/.exec(l))
        .find((m) => m !== null);
      if (!discover) throw new Error("the step runs no unittest discover");
      expect(dirname(c.guard)).toBe(discover[1]);
      expect(basename(c.guard)).toMatch(glob(discover[2] as string));
    },
    60_000, // the planner reads every source file: about 6 s
  );
});
