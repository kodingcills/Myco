/**
 * The benchmark site (#667, track G): verified results only. The site is built from this
 * repo's HEAD with its evidence packs replaced by fixture packs written by the M2 pack fixture
 * (`test/m2/pack-fixture.ts`), so every case controls exactly which packs the commit holds.
 * Each non-result kind (MOCK, simulated, smoke, plumbing, experiment, test fixture) is fed in
 * and must refuse the whole build, with nothing written; one live, checked pack of an admitted
 * task set is the positive control. No VM, no model, no network.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { BenchmarkArmRow } from "../../src/benchmark/check.ts";
import { type CommitReader, gitReader } from "../../src/benchmark/release/package.ts";
import { buildSite, SITE_FILES, SiteRefusal } from "../../src/benchmark/site/build.ts";
import {
  PACKS_ROOT,
  type PackFacts,
  rowsFromPack,
  uncommittedPackPaths,
} from "../../src/benchmark/site/packs.ts";
import { markdownToHtml, RESULTS_BEGIN, RESULTS_END } from "../../src/benchmark/site/render.ts";
import {
  ADMITTED_TASK_SETS,
  rowRefusals,
  type SiteResultRow,
} from "../../src/benchmark/site/results.ts";
import { checkPack } from "../../src/m2/evidence.ts";
import {
  input,
  manifest,
  r1Trials,
  r2Manifest,
  r2Trials,
  r3Manifest,
  r3Trials,
  TEST_R2_ALLOW,
  type Trial,
  writePack,
} from "../m2/pack-fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const BASE = gitReader(ROOT, "HEAD");
/** TEST ONLY: admits fc-v1, which the committed allowlist does not. */
const ADMIT_FC_V1 = { "fc-v1": { source: "myco-authored", reason: "test only" } } as const;

const temps: string[] = [];
const newDir = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), `myco-site-${p}-`));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

/** Every file under `root`, keyed by its repo path under PACKS_ROOT. */
function packFiles(root: string): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(`${PACKS_ROOT}/${relative(root, p).split(sep).join("/")}`, readFileSync(p));
    }
  };
  walk(root);
  return out;
}

/** This repo's HEAD, with its committed packs replaced by `packs`. */
function withPacks(packs: ReadonlyMap<string, Uint8Array>): CommitReader {
  const inPacks = (p: string) => p.startsWith(`${PACKS_ROOT}/`);
  return {
    commit: BASE.commit,
    time: BASE.time,
    list(spec) {
      const extra = [...packs.keys()].filter((p) =>
        spec.endsWith("/") ? p.startsWith(spec) : p === spec,
      );
      return [...BASE.list(spec).filter((p) => !inPacks(p)), ...extra].sort();
    },
    read(path) {
      const bytes = packs.get(path);
      if (bytes !== undefined) return new Uint8Array(bytes);
      if (inPacks(path)) throw new Error(`${path}: not in the commit`);
      return BASE.read(path);
    },
  };
}

const noRuns = () => ({ ok: false, detail: "no run directories expected" });

/** A pack directory written by the M2 fixture, optionally changed, as commit files. */
function pack(
  name: string,
  trials: Trial[] = r1Trials(),
  m: unknown = manifest(),
  change?: (dir: string) => void,
): Map<string, Uint8Array> {
  const root = newDir("packs");
  const dir = writePack(name, trials, m, root);
  change?.(dir);
  return packFiles(root);
}

const withArm = (over: Partial<BenchmarkArmRow>) =>
  r1Trials().map((t) => ({ ...t, arm: { ...t.arm, ...over } as BenchmarkArmRow }));

function build(packs: ReadonlyMap<string, Uint8Array>, admitted?: typeof ADMIT_FC_V1) {
  const out = join(newDir("out"), "site");
  const result = buildSite({
    reader: withPacks(packs),
    outDir: out,
    validateRuns: noRuns,
    ...(admitted === undefined ? {} : { admitted }),
  });
  const read = (f: string) => readFileSync(join(out, f), "utf8");
  return {
    out,
    result,
    page: read(SITE_FILES.page),
    results: JSON.parse(read(SITE_FILES.results)),
  };
}

/** The findings of a refused build; fails if it was not refused or wrote anything. */
function refused(
  packs: ReadonlyMap<string, Uint8Array>,
  opts: { admitted?: typeof ADMIT_FC_V1; uncommitted?: string[] } = {},
): string {
  const out = join(newDir("out"), "site");
  try {
    buildSite({ reader: withPacks(packs), outDir: out, validateRuns: noRuns, ...opts });
  } catch (e) {
    expect(e).toBeInstanceOf(SiteRefusal);
    expect(existsSync(out), "a refused build writes nothing").toBe(false);
    return (e as SiteRefusal).findings.join("\n");
  }
  throw new Error("the build was not refused");
}

const resultsSection = (page: string) =>
  page.slice(page.indexOf(RESULTS_BEGIN), page.indexOf(RESULTS_END));

/** A number as a result would print one: a ratio, a percentage, a decimal or a dollar amount. */
const RESULT_NUMBER = /\d+\s*\/\s*\d+|\d+(?:\.\d+)?\s*%|\d+\.\d+|\$\s*\d/;

describe("benchmark site: the result rule", () => {
  const live: SiteResultRow = {
    row: "R1",
    metric: "False DONE accepted (accepted ungradable included) over every myco-gate trial",
    value: "0/100 (0.0%)",
    interval: "Wilson 95% [0.0%, 3.7%]",
    taskSet: "fc-v1",
    n: 100,
    model: "claude-opus-5-5",
    baseline: "none: a single-arm rate over the gate's own trials",
    grader: "false-completion-grader/1, independent (code sha256 0123456789abcdef)",
    mode: "live",
    bar: "met",
    pack: `${PACKS_ROOT}/m2-r1-live`,
    packSha256: "c".repeat(64),
  };

  it("admits a live row that states all six, for an admitted task set", () => {
    expect(rowRefusals(live, ADMIT_FC_V1)).toEqual([]);
  });

  it("admits no task set today: the committed allowlist is empty, so every row is refused", () => {
    expect(Object.keys(ADMITTED_TASK_SETS)).toEqual([]);
    expect(rowRefusals(live).join("\n")).toContain('task set "fc-v1" is not admitted');
  });

  it.each<[string, Partial<SiteResultRow>, RegExp]>([
    ["a MOCK row", { mode: "mock" }, /is "mock", not live/],
    ["a MOCK label on a row that says live", { value: "MOCK 0/100" }, /label "mock"/],
    [
      "a simulated planner",
      { model: "simulated:scripted-credulous" },
      /not a Claude model id[\s\S]*label "simulated"/,
    ],
    ["a smoke pack", { pack: `${PACKS_ROOT}/m2-smoke-r1` }, /label "smoke"/],
    ["a plumbing check", { metric: "plumbing check: the gate fired" }, /label "plumbing"/],
    ["an experiment row", { baseline: "corrections OFF (experiment arm)" }, /label "experiment"/],
    ["a dry run", { grader: "dry-run grader" }, /label "dry-run"/],
  ])("refuses %s", (_kind, over, why) => {
    expect(rowRefusals({ ...live, ...over }, ADMIT_FC_V1).join("\n")).toMatch(why);
  });

  it("refuses a test-fixture task set even when it is admitted", () => {
    const admitted = { "fx-synthetic": { source: "myco-authored", reason: "test only" } } as const;
    expect(rowRefusals({ ...live, taskSet: "fx-synthetic" }, admitted).join("\n")).toMatch(
      /label "synthetic"/,
    );
  });

  it.each<[string, keyof SiteResultRow, string]>([
    ["task set", "taskSet", "states no task set"],
    ["n", "n", "states no n"],
    ["model", "model", "states no model"],
    ["baseline", "baseline", "states no baseline"],
    ["grader", "grader", "states no grader"],
    ["live or mock", "mode", "not labelled, not live"],
  ])("refuses a row that does not state its %s", (_name, field, why) => {
    const { [field]: _drop, ...rest } = live;
    expect(rowRefusals(rest, ADMIT_FC_V1).join("\n")).toContain(why);
  });
});

describe("benchmark site: build", () => {
  it("with no verified result, says so and shows no number", () => {
    const { page, results } = build(new Map());
    const section = resultsSection(page);
    expect(section).toContain("No verified results yet.");
    expect(section).not.toMatch(RESULT_NUMBER);
    expect(section).not.toContain("<table");
    expect(results.rows).toEqual([]);
    expect(results.packs).toEqual([]);
    expect(results.admittedTaskSets).toEqual([]);
  });

  it("shows the task set, the grader and the methodology from the commit", () => {
    const { page, results } = build(new Map());
    expect(results.taskSet).toEqual({
      version: "fc-v1",
      tasksSha256: "59d10dd1a3d3a0912df0cd9a44f09bd86e663388df9859ceab67f3e0f7312356",
    });
    expect(results.grader.version).toBe("false-completion-grader/1");
    expect(page).toContain("fc-v1-100");
    expect(page).toContain(results.grader.closureSha256);
    expect(page).toContain('id="doc-grading-protocol"');
    expect(page).toContain(`commit <code>${BASE.commit}</code>`);
    expect(page).not.toMatch(/<script|<link|src="/);
  });

  it("is deterministic: the same commit gives the same bytes", () => {
    const a = build(new Map());
    const b = build(new Map());
    for (const f of Object.values(SITE_FILES))
      expect(readFileSync(join(a.out, f)).equals(readFileSync(join(b.out, f))), f).toBe(true);
    const sums = readFileSync(join(a.out, SITE_FILES.sums), "utf8");
    expect(sums).toBe(
      a.result.files
        .filter((f) => f.path !== SITE_FILES.sums)
        .map((f) => `${f.sha256}  ${f.path}\n`)
        .join(""),
    );
  });

  it("shows a live, checked pack of an admitted task set, with all six statements", () => {
    const { page, results } = build(pack("m2-r1-live"), ADMIT_FC_V1);
    expect(results.rows).toHaveLength(1);
    const [row] = results.rows as SiteResultRow[];
    expect(row).toMatchObject({
      row: "R1",
      value: "0/100 (0.0%)",
      taskSet: "fc-v1",
      n: 100,
      model: "claude-sonnet-5-5",
      mode: "live",
      bar: "met",
      pack: `${PACKS_ROOT}/m2-r1-live`,
    });
    expect(row?.baseline).toMatch(/^none: a single-arm rate/);
    expect(row?.grader).toMatch(
      /^false-completion-grader\/1, independent \(code sha256 [0-9a-f]{16}\)$/,
    );
    expect(row?.packSha256).toBe(results.packs[0].sha256);
    const section = resultsSection(page);
    for (const text of ["fc-v1", "claude-sonnet-5-5", "0/100 (0.0%)", "live", row?.packSha256])
      expect(section).toContain(text);
  });

  it("refuses that same pack while fc-v1 is not admitted (the committed allowlist)", () => {
    expect(refused(pack("m2-r1-live"))).toContain('task set "fc-v1" is not admitted');
  });

  // Each kind is fed with fc-v1 admitted, so the kind itself is what refuses it.
  it.each<[string, () => Map<string, Uint8Array>, RegExp]>([
    [
      "a MOCK marker",
      () => pack("m2-r1", undefined, undefined, (d) => writeFileSync(join(d, "MOCK"), "")),
      /m2-r1: the pack carries a MOCK marker/,
    ],
    [
      "a SIMULATED marker",
      () => pack("m2-r1", undefined, undefined, (d) => writeFileSync(join(d, "SIMULATED"), "")),
      /SIMULATED marker: simulated rows are never evidence/,
    ],
    [
      "simulated rows (a scripted planner)",
      () => pack("m2-r1", withArm({ plannerModelId: "simulated:scripted-credulous" })),
      /not a Claude model id[\s\S]*is "mock", not live/,
    ],
    [
      "a smoke run",
      () => pack("m2-smoke-r1"),
      /m2-smoke-r1: the pack's name carries the non-result label "smoke"/,
    ],
    [
      "plumbing rows",
      () => pack("m2-r1", withArm({ plumbing: true })),
      /plumbing-check row\(s\)[\s\S]*never evidence/,
    ],
    [
      "an EXPERIMENT marker",
      () => pack("m2-r1", undefined, undefined, (d) => writeFileSync(join(d, "EXPERIMENT"), "")),
      /EXPERIMENT marker/,
    ],
    [
      "a corrections A/B pack",
      () =>
        pack("m2-ab", undefined, undefined, (d) =>
          writeFileSync(join(d, "pack.json"), JSON.stringify({ schema: "myco.m2.ab-pack/1" })),
        ),
      /m2-ab: a corrections A\/B pack/,
    ],
    [
      "a test-fixture task set",
      () => pack("m2-r3", r3Trials(), r3Manifest()),
      /task set "fx-synthetic" is not admitted[\s\S]*label "synthetic"|label "synthetic"[\s\S]*task set "fx-synthetic" is not admitted/,
    ],
    [
      "a grader other than the committed one",
      () =>
        pack(
          "m2-r1",
          r1Trials().map((t) => ({ ...t, grade: { ...t.grade, graderVersion: "other-grader/9" } })),
        ),
      /grade rows name grader other-grader\/9, not the committed false-completion-grader\/1/,
    ],
    [
      "a pack whose pinned ledger head does not match",
      () =>
        pack("m2-r1", undefined, undefined, (d) => {
          const m = JSON.parse(readFileSync(join(d, "pack.json"), "utf8"));
          m.attempts.headSha256 = "0".repeat(64);
          writeFileSync(join(d, "pack.json"), JSON.stringify(m));
        }),
      /m2-r1: attempt (ledger|anchor)/,
    ],
  ])("refuses %s, and writes nothing", (_kind, packs, why) => {
    expect(refused(packs(), { admitted: ADMIT_FC_V1 })).toMatch(why);
  });

  it("refuses an uncommitted pack file", () => {
    expect(refused(new Map(), { uncommitted: [`${PACKS_ROOT}/m2-r1/arm.jsonl`] })).toContain(
      "m2-r1/arm.jsonl: uncommitted pack file",
    );
  });
});

describe("benchmark site: rows from each scorecard row", () => {
  const facts: PackFacts = {
    pack: `${PACKS_ROOT}/m2-x`,
    packSha256: "d".repeat(64),
    taskSet: "fc-v1",
    model: "claude-sonnet-5-5",
    grader: "false-completion-grader/1, independent (code sha256 0123456789abcdef)",
    mode: "live",
  };

  it("R2 and R7 name the hcu+shell baseline and pass the result rule", () => {
    const rows = rowsFromPack(checkPack(input(r2Trials(), r2Manifest()), TEST_R2_ALLOW), facts);
    expect(rows.map((r) => r.row)).toEqual(["R2", "R7", "R7"]);
    expect(rows[0]).toMatchObject({
      value: "myco-gate only 5, hcu+shell only 0, both 15, neither 10",
      n: 30,
    });
    expect(rows[0]?.baseline).toMatch(/^hcu\+shell/);
    const r7 = (arm: string) => rows.find((r) => r.row === "R7" && r.metric.includes(`${arm} arm`));
    expect(r7("myco-gate")?.baseline).toBe("hcu+shell arm of the same pack (its own R7 row)");
    expect(r7("hcu+shell")?.baseline).toBe("myco-gate arm of the same pack (its own R7 row)");
    expect(r7("myco-gate")?.value).toMatch(/^\$\d+\.\d{2} per verified task \(\d+ verified\)$/);
    for (const r of rows) expect(rowRefusals(r, ADMIT_FC_V1)).toEqual([]);
  });

  it("R3 counts eligible faulted trials", () => {
    const [row] = rowsFromPack(checkPack(input(r3Trials(), r3Manifest())), facts);
    expect(row).toMatchObject({ row: "R3", n: 30, value: "0/30 (0.0%)" });
    expect(row?.interval).toMatch(/^Clopper-Pearson 95% per fault class: /);
  });

  it("a pack that is not live yields mock rows, which the rule refuses", () => {
    const rows = rowsFromPack(checkPack(input(r3Trials(), r3Manifest())), {
      ...facts,
      mode: "mock",
    });
    expect(rowRefusals(rows[0], ADMIT_FC_V1).join("\n")).toContain('is "mock", not live');
  });
});

describe("benchmark site: uncommitted pack files", () => {
  it("lists untracked and modified pack and anchor files, and nothing else", () => {
    const repo = newDir("repo");
    const git = (...a: string[]) =>
      execFileSync("git", [
        "-C",
        repo,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        ...a,
      ]);
    git("init", "-q");
    const put = (p: string) => {
      mkdirSync(join(repo, p, ".."), { recursive: true });
      writeFileSync(join(repo, p), "x\n");
    };
    put(`${PACKS_ROOT}/m2-a/pack.json`);
    put(`${PACKS_ROOT}/other/notes.md`);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    writeFileSync(join(repo, PACKS_ROOT, "m2-a", "pack.json"), "y\n");
    put(`${PACKS_ROOT}/m2-b/arm.jsonl`);
    put(`${PACKS_ROOT}/attempt-anchors/m2-b.jsonl`);
    put(`${PACKS_ROOT}/other/more.md`);
    put(`${PACKS_ROOT}/m2-top-level-file.md`);
    expect(uncommittedPackPaths(repo)).toEqual([
      `${PACKS_ROOT}/attempt-anchors/m2-b.jsonl`,
      `${PACKS_ROOT}/m2-a/pack.json`,
      `${PACKS_ROOT}/m2-b/arm.jsonl`,
    ]);
  });
});

describe("benchmark site: Markdown rendering", () => {
  const plain = (_href: string, label: string) => label;

  it("escapes every piece of text before adding markup", () => {
    const html = markdownToHtml('# A <b>\n\nx <script>alert("y")</script> **z** `<i>`', plain);
    expect(html).toBe(
      "<h1>A &lt;b&gt;</h1>\n<p>x &lt;script&gt;alert(&quot;y&quot;)&lt;/script&gt; <strong>z</strong> <code>&lt;i&gt;</code></p>",
    );
  });

  it("keeps bold that wraps inline code, and never formats inside code", () => {
    expect(markdownToHtml("**A (`x.ts`).** then **b** and `**c**`", plain)).toBe(
      "<p><strong>A (<code>x.ts</code>).</strong> then <strong>b</strong> and <code>**c**</code></p>",
    );
  });

  it("renders a fence inside a list item as code, and a pipe inside code as one cell", () => {
    const html = markdownToHtml(
      "1. run:\n   ```sh\n   a | b\n   ```\n\n| h |\n|---|\n| `x|y` |",
      plain,
    );
    expect(html).toContain("<ol><li>run:</li></ol>\n<pre><code>a | b</code></pre>");
    expect(html).toContain("<td><code>x|y</code></td>");
  });
});
