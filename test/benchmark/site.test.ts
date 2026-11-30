/**
 * The benchmark site (#667, track G): verified results only. Most cases build the site from
 * this repo's HEAD with its evidence packs replaced by fixture packs written by the M2 pack
 * fixture (`test/m2/pack-fixture.ts`), so every case controls exactly which packs the commit
 * holds. Each non-result kind (MOCK, simulated, smoke, plumbing, experiment, test fixture) is fed
 * in and must refuse the whole build, with nothing written; one live, checked, digest-pinned pack
 * of an admitted task set is the positive control. The CLI cases (round 2, D2) run the real CLI
 * in a temp git repository made from this checkout, to show the build is a function of the
 * checked-out commit alone. No VM, no model, no network.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BenchmarkArmRow } from "../../src/benchmark/check.ts";
import { type CommitReader, gitReader } from "../../src/benchmark/release/package.ts";
import { RequestBuildError } from "../../src/benchmark/requests.ts";
import {
  buildSite,
  SITE_FILES,
  type SiteOptions,
  SiteRefusal,
  siteLink,
} from "../../src/benchmark/site/build.ts";
import { blobId, checkoutState, rawFindings } from "../../src/benchmark/site/checkout.ts";
import {
  collectPacks,
  digestManifest,
  digestManifestErrors,
  PACKS_ROOT,
  type PackFacts,
  rowsFromPack,
} from "../../src/benchmark/site/packs.ts";
import {
  markdownToHtml,
  RESULTS_BEGIN,
  RESULTS_END,
  renderPage,
} from "../../src/benchmark/site/render.ts";
import {
  ADMITTED_TASK_SETS,
  nonResultLabel,
  nonResultMarking,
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
const DIGESTS = `${PACKS_ROOT}/pack-digests`;

const temps: string[] = [];
const newDir = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), `myco-site-${p}-`));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const enc = (s: string) => new TextEncoder().encode(s);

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

/**
 * TEST-SIDE digest manifest, written independently of the product's (`digestManifest`): every
 * file under `root` (one pack and its anchor), `sha256sum` format, paths below PACKS_ROOT, sorted.
 */
function pinOf(root: string): Uint8Array {
  const lines = [...packFiles(root)]
    .map(([p, b]) => [p.slice(PACKS_ROOT.length + 1), sha256(b)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([p, h]) => `${h}  ${p}\n`);
  return enc(lines.join(""));
}

/**
 * This repo's HEAD, with its committed packs replaced by `packs` and any other file replaced by
 * `files`.
 */
function withPacks(
  packs: ReadonlyMap<string, Uint8Array>,
  files: ReadonlyMap<string, Uint8Array> = new Map(),
): CommitReader {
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
      const bytes = packs.get(path) ?? files.get(path);
      if (bytes !== undefined) return new Uint8Array(bytes);
      if (inPacks(path)) throw new Error(`${path}: not in the commit`);
      return BASE.read(path);
    },
  };
}

const noRuns = () => ({ ok: false, detail: "no run directories expected" });
const okRuns = () => ({ ok: true, detail: "test: run directories accepted" });

/**
 * A pack directory written by the M2 fixture, optionally changed, as commit files. It is pinned
 * by a digest manifest (test-side) unless `pin` is false; `afterPin` changes it after pinning.
 */
function pack(
  name: string,
  trials: Trial[] = r1Trials(),
  m: unknown = manifest(),
  change?: (dir: string) => void,
  opts: { pin?: boolean; afterPin?: (dir: string) => void } = {},
): Map<string, Uint8Array> {
  const root = newDir("packs");
  const dir = writePack(name, trials, m, root);
  change?.(dir);
  const pin = opts.pin === false ? undefined : pinOf(root);
  opts.afterPin?.(dir);
  const files = packFiles(root);
  if (pin !== undefined) files.set(`${DIGESTS}/${name}.sha256`, pin);
  return files;
}

const withArm = (over: Partial<BenchmarkArmRow>) =>
  r1Trials().map((t) => ({ ...t, arm: { ...t.arm, ...over } as BenchmarkArmRow }));

/** R1 trials with every trial key (arm, grade and ops rows alike) rewritten by `f`. */
const rekeyed = (f: (k: string) => string) =>
  r1Trials().map((t) => ({
    arm: { ...t.arm, trialKey: f(t.arm.trialKey) },
    grade: { ...t.grade, trialKey: f(t.grade.trialKey) },
    ops: { ...t.ops, trialKey: f(t.ops.trialKey) },
  }));

/** R3 trials (the M2 fixture's) declared as fc-v1, as the round-1 verifier's R3 probe did. */
const r3FcV1 = (): Trial[] =>
  r3Trials().map((t) => ({ ...t, arm: { ...t.arm, taskSetVersion: "fc-v1" } }));

type BuildOpts = Omit<SiteOptions, "reader" | "outDir"> & {
  files?: ReadonlyMap<string, Uint8Array>;
};

function build(packs: ReadonlyMap<string, Uint8Array>, opts: BuildOpts = {}) {
  const out = join(newDir("out"), "site");
  const { files, ...rest } = opts;
  const result = buildSite({
    reader: withPacks(packs, files),
    outDir: out,
    validateRuns: noRuns,
    ...rest,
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
function refused(packs: ReadonlyMap<string, Uint8Array>, opts: BuildOpts = {}): string {
  const out = join(newDir("out"), "site");
  const { files, ...rest } = opts;
  try {
    buildSite({ reader: withPacks(packs, files), outDir: out, validateRuns: noRuns, ...rest });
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

  // Round-2 survivor W10: an inherited key of the allowlist object is never an admission.
  it.each(["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"])(
    "never admits the task set %s, a key every object inherits",
    (name) => {
      expect(rowRefusals({ ...live, taskSet: name })).toEqual([
        `${live.pack} R1: task set ${JSON.stringify(name)} is not admitted for public results (ADMITTED_TASK_SETS, src/benchmark/site/results.ts)`,
      ]);
    },
  );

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

  // N1: a label glued to letters or digits, and the short labels, in a pack name.
  it.each<[string, string]>([
    ["m2-mock2", "mock"],
    ["m2-smoketest", "smoketest"],
    ["m2-r1-sim", "sim"],
    ["m2-r1-test", "test"],
    ["m2-r1-fake", "fake"],
    ["m2-r1-stub", "stub"],
    ["m2-r1-demo", "demo"],
    ["m2-r1-synth", "synth"],
  ])("refuses the pack name %s (label %s)", (name, label) => {
    expect(nonResultLabel(name)).toBe(label);
    expect(
      rowRefusals({ ...live, pack: `${PACKS_ROOT}/${name}` }, ADMIT_FC_V1).join("\n"),
    ).toContain(`pack carries the non-result label "${label}"`);
  });

  it("reads a pack path below the packs root, so the root's own name is no label", () => {
    expect(nonResultLabel(PACKS_ROOT)).toBe("experiments");
    expect(rowRefusals(live, ADMIT_FC_V1)).toEqual([]);
  });

  it("reads prose for labels written as labels (upper case), not for ordinary words", () => {
    for (const ok of [
      "1 cell(s) other than the target differ from the fixture",
      "Live fc-v1 run; see the experiments directory and the fixture documents.",
      "The R1 trials ran on 2026-11-28 with DONE claims and SHA-256 pins (USD estimate).",
    ])
      expect(nonResultMarking(ok), ok).toBeNull();
    for (const [text, word] of [
      ["This pack is a MOCK run.", "MOCK"],
      ["SIMULATED_RUN of fc-v1", "SIMULATED_RUN"],
      ["a DRY RUN only", "DRY"],
      ["SMOKETEST pack", "SMOKETEST"],
      ["FAKE document", "FAKE"],
    ] as const)
      expect(nonResultMarking(text), text).toBe(word);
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

  it("shows a live, checked, digest-pinned pack of an admitted task set, with all six statements", () => {
    const files = pack("m2-r1-live");
    const { page, results } = build(files, { admitted: ADMIT_FC_V1 });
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
    // The digest shown is the SHA-256 of the committed digest manifest.
    const pin = files.get(`${DIGESTS}/m2-r1-live.sha256`) as Uint8Array;
    expect(row?.packSha256).toBe(sha256(pin));
    expect(results.packs).toEqual([
      {
        pack: `${PACKS_ROOT}/m2-r1-live`,
        sha256: sha256(pin),
        digests: `${DIGESTS}/m2-r1-live.sha256`,
        files: 6,
      },
    ]);
    const section = resultsSection(page);
    for (const text of ["fc-v1", "claude-sonnet-5-5", "0/100 (0.0%)", "live", row?.packSha256])
      expect(section).toContain(text);
    expect(section).toContain("pinned by SHA-256 in the pack's committed digest manifest");
  });

  it("refuses that same pack while fc-v1 is not admitted (the committed allowlist)", () => {
    expect(refused(pack("m2-r1-live"))).toContain('task set "fc-v1" is not admitted');
  });

  // Each kind is fed with fc-v1 admitted, so the kind itself is what refuses it.
  it.each<[string, () => Map<string, Uint8Array>, RegExp]>([
    [
      "a MOCK marker",
      () => pack("m2-r1", undefined, undefined, (d) => writeFileSync(join(d, "MOCK"), "")),
      /m2-r1: the pack holds the marker MOCK at MOCK/,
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
      /the pack holds the marker EXPERIMENT at EXPERIMENT/,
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
});

describe("benchmark site: markers at any depth (round 2, D1)", () => {
  /** A live R1 pack with a run directory, and a marker file at `marker` if given. */
  const withRuns = (marker?: string) =>
    pack("m2-r1", r1Trials(), manifest({ runs: { path: "runs", expect: 100 } }), (d) => {
      mkdirSync(join(d, "runs", "0", "run-a"), { recursive: true });
      writeFileSync(join(d, "runs", "0", "run-a", "result.json"), "{}\n");
      if (marker !== undefined) {
        mkdirSync(dirname(join(d, marker)), { recursive: true });
        writeFileSync(join(d, marker), "");
      }
    });

  it("control: the same pack with a run directory and no marker is shown", () => {
    const { results } = build(withRuns(), { admitted: ADMIT_FC_V1, validateRuns: okRuns });
    expect(results.rows).toHaveLength(1);
  });

  it.each<[string, string]>([
    ["runs/SIMULATED", "SIMULATED"],
    ["runs/MOCK", "MOCK"],
    ["runs/EXPERIMENT", "EXPERIMENT"],
    ["runs/0/SIMULATED", "SIMULATED"],
    ["runs/0/run-a/smoke", "SMOKE"],
    ["runs/DRY_RUN/x.json", "DRY_RUN"],
  ])("refuses a marker at %s, and writes nothing", (marker, name) => {
    const findings = refused(withRuns(marker), { admitted: ADMIT_FC_V1, validateRuns: okRuns });
    expect(findings).toContain(`m2-r1: the pack holds the marker ${name} at ${marker}`);
  });
});

describe("benchmark site: every pack is digest-verified (round 2, D3)", () => {
  const r3 = (opts: Parameters<typeof pack>[4] = {}) =>
    pack("m2-r3", r3FcV1(), r3Manifest(), undefined, opts);
  /** Drop the first two trials from every file and lower the manifest's count to match. */
  const dropTwo = (d: string) => {
    for (const f of ["arm.jsonl", "grades.jsonl", "ops.jsonl"]) {
      const lines = readFileSync(join(d, f), "utf8").split("\n");
      writeFileSync(join(d, f), lines.slice(2).join("\n"));
    }
    const m = JSON.parse(readFileSync(join(d, "pack.json"), "utf8"));
    m.expectTrials["myco-gate"] -= 2;
    writeFileSync(join(d, "pack.json"), `${JSON.stringify(m, null, 2)}\n`);
  };

  it("control: an R3 pack whose four files are all pinned is shown", () => {
    const { results } = build(r3(), { admitted: ADMIT_FC_V1 });
    expect(results.rows.map((r: SiteResultRow) => [r.row, r.value, r.n])).toEqual([
      ["R3", "0/30 (0.0%)", 30],
    ]);
  });

  it("the round-1 R3 probe: an R3 pack with nothing pinned is refused", () => {
    expect(refused(r3({ pin: false }), { admitted: ADMIT_FC_V1 })).toContain(
      "m2-r3: digests (docs/research/experiments/pack-digests/m2-r3.sha256): no committed digest manifest",
    );
  });

  it("the round-1 R3 probe with trials deleted: refused, pinned or not", () => {
    const unpinned = refused(pack("m2-r3", r3FcV1(), r3Manifest(), dropTwo, { pin: false }), {
      admitted: ADMIT_FC_V1,
    });
    expect(unpinned).toContain("no committed digest manifest");
    const edited = refused(r3({ afterPin: dropTwo }), { admitted: ADMIT_FC_V1 });
    for (const f of ["arm.jsonl", "grades.jsonl", "ops.jsonl", "pack.json"])
      expect(edited).toContain(`m2-r3/${f} does not match its pinned SHA-256`);
  });

  it.each<[string, (d: string) => void, string]>([
    [
      "an extra file the manifest does not pin",
      (d) => writeFileSync(join(d, "README.md"), "Live run.\n"),
      "m2-r1/README.md is not pinned by the digest manifest",
    ],
    [
      "an extra file deep in the pack",
      (d) => {
        mkdirSync(join(d, "runs", "0"), { recursive: true });
        writeFileSync(join(d, "runs", "0", "result.json"), "{}\n");
      },
      "m2-r1/runs/0/result.json is not pinned by the digest manifest",
    ],
    [
      "a pinned file that is gone",
      (d) => rmSync(join(d, "ops.jsonl")),
      "the digest manifest pins m2-r1/ops.jsonl, which the commit does not hold",
    ],
    [
      "an attempt anchor changed after pinning",
      (d) => writeFileSync(join(d, "..", "attempt-anchors", "m2-r1.jsonl"), "{}\n"),
      "attempt-anchors/m2-r1.jsonl does not match its pinned SHA-256",
    ],
  ])("refuses an R1 pack with %s", (_kind, after, why) => {
    expect(
      refused(pack("m2-r1", undefined, undefined, undefined, { afterPin: after }), {
        admitted: ADMIT_FC_V1,
      }),
    ).toContain(why);
  });

  it("refuses a manifest that is malformed, duplicated or out of canonical order", () => {
    const files = pack("m2-r1");
    const key = `${DIGESTS}/m2-r1.sha256`;
    const lines = new TextDecoder().decode(files.get(key)).split("\n").filter(Boolean);
    const variants: [string[], string][] = [
      [[...lines].reverse(), "the digest manifest's lines are not sorted by path (byte order)"],
      [[...lines, lines[0] as string], "pins attempt-anchors/m2-r1.jsonl twice"],
      [[...lines, "not a digest line"], `line ${lines.length + 1} is not "<sha256>  <path>"`],
    ];
    for (const [variant, why] of variants)
      expect(
        refused(new Map([...files, [key, enc(`${variant.join("\n")}\n`)]]), {
          admitted: ADMIT_FC_V1,
        }),
      ).toContain(why);
  });

  it("the canonical manifest is a function of every byte of every file", () => {
    const a = [{ path: `${PACKS_ROOT}/m2-x/arm.jsonl`, bytes: enc("{}\n") }];
    const b = [{ path: `${PACKS_ROOT}/m2-x/arm.jsonl`, bytes: enc("[]\n") }];
    expect(digestManifest(a)).not.toBe(digestManifest(b));
    expect(digestManifest(a)).toBe(`${sha256("{}\n")}  m2-x/arm.jsonl\n`);
  });

  it("the manifest is what sha256sum prints for the sorted files, and sha256sum -c accepts it", () => {
    const files = pack("m2-r1");
    const root = newDir("sums");
    const pinned = [...files.keys()].filter((p) => !p.startsWith(`${DIGESTS}/`));
    for (const p of pinned) {
      const dest = join(root, p.slice(PACKS_ROOT.length + 1));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, files.get(p) as Uint8Array);
    }
    const rels = pinned.map((p) => p.slice(PACKS_ROOT.length + 1)).sort();
    const manifest = digestManifest(
      pinned.map((p) => ({ path: p, bytes: files.get(p) ?? enc("") })),
    );
    writeFileSync(join(root, "m2-r1.sha256"), manifest);
    // `shasum -a 256` is on every runner; GNU `sha256sum` (Ubuntu) is checked wherever it exists.
    const tools: [string, string[]][] = [["shasum", ["-a", "256"]]];
    if (spawnSync("sha256sum", ["--version"], { stdio: "ignore" }).error === undefined)
      tools.push(["sha256sum", []]);
    for (const [tool, args] of tools) {
      const printed = execFileSync(tool, [...args, ...rels], { cwd: root, env: SAFE_ENV });
      expect(printed.toString("utf8"), tool).toBe(manifest);
      expect(() =>
        execFileSync(tool, [...args, "-c", "m2-r1.sha256"], {
          cwd: root,
          env: SAFE_ENV,
          stdio: "pipe",
        }),
      ).not.toThrow();
    }
  });
});

describe("benchmark site: the digest manifest is compared byte for byte (round 3, D4)", () => {
  const KEY = `${DIGESTS}/m2-r3.sha256`;
  const WHERE = `${PACKS_ROOT}/m2-r3: digests (${KEY})`;
  const NOT_BYTES = `${WHERE}: the digest manifest is not byte-identical to the canonical manifest of the pack's files`;
  /** The pinned R3 pack of the round-2 verifier's BOM probe (no anchor: arm.jsonl is line 1). */
  const honest = () => pack("m2-r3", r3FcV1(), r3Manifest());
  const manifestOf = (files: ReadonlyMap<string, Uint8Array>) => files.get(KEY) as Uint8Array;
  const withBom = (bytes: Uint8Array) => new Uint8Array([0xef, 0xbb, 0xbf, ...bytes]);
  /** The pack's files as `digestManifestErrors` and `collectPacks` read them. */
  const packFilesOf = (files: ReadonlyMap<string, Uint8Array>) =>
    [...files]
      .filter(([p]) => !p.startsWith(`${DIGESTS}/`))
      .map(([path, bytes]) => ({ path, bytes }));
  const grader = { version: "false-completion-grader/1", closureSha256: "0".repeat(64) };

  it("the round-2 verifier's BOM probe: EF BB BF + the honest manifest is refused, and writes nothing", () => {
    const files = honest();
    const findings = refused(new Map([...files, [KEY, withBom(manifestOf(files))]]), {
      admitted: ADMIT_FC_V1,
    });
    expect(findings).toContain(NOT_BYTES);
    expect(findings).toContain(
      `${WHERE}: the digest manifest starts with a UTF-8 byte-order mark (sha256sum -c then skips its first line)`,
    );
    expect(findings).toContain(`${WHERE}: digest manifest line 1 is not "<sha256>  <path>"`);
    expect(findings).toContain(`${WHERE}: m2-r3/arm.jsonl is not pinned by the digest manifest`);
  });

  it("decides on raw bytes: a manifest a decoder would accept is refused", () => {
    const files = honest();
    const bom = withBom(manifestOf(files));
    // What a BOM-stripping decode would compare, and pass:
    expect(new TextDecoder().decode(bom)).toBe(digestManifest(packFilesOf(files)));
    expect(digestManifestErrors(bom, packFilesOf(files))[0]).toBe(
      `the digest manifest is not byte-identical to the canonical manifest of the pack's files (${bom.length} bytes committed, ${manifestOf(files).length} canonical)`,
    );
    expect(digestManifestErrors(manifestOf(files), packFilesOf(files))).toEqual([]);
  });

  it("the page digest is the SHA-256 of the committed file's raw bytes", () => {
    const files = honest();
    const bom = withBom(manifestOf(files));
    const asCommitted = collectPacks(withPacks(files), grader, noRuns);
    expect(asCommitted.packs.map((p) => p.sha256)).toEqual([sha256(manifestOf(files))]);
    // Even for a refused manifest, the digest read is the file's own, never a decoded form.
    const withMark = collectPacks(withPacks(new Map([...files, [KEY, bom]])), grader, noRuns);
    expect(withMark.packs.map((p) => p.sha256)).toEqual([sha256(bom)]);
    expect(withMark.refusals.join("\n")).toContain(NOT_BYTES);
  });

  /** Line 1 of the honest manifest, changed by `f`. */
  const line1 = (f: (l: string) => string) => (t: string) => {
    const [first, ...rest] = t.split("\n");
    return [f(first as string), ...rest].join("\n");
  };
  it.each<[string, (text: string) => Uint8Array, string]>([
    [
      "CRLF line ends",
      (t) => enc(t.replaceAll("\n", "\r\n")),
      "the digest manifest holds a carriage return (CRLF or CR line ends; each line ends in LF alone)",
    ],
    [
      "a trailing space on a line",
      (t) => enc(line1((l) => `${l} `)(t)),
      "line 1 ends in whitespace",
    ],
    [
      "a trailing tab on a line",
      (t) => enc(line1((l) => `${l}\t`)(t)),
      "line 1 ends in whitespace",
    ],
    [
      "no final newline",
      (t) => enc(t.slice(0, -1)),
      "the digest manifest does not end with a newline",
    ],
    ["a trailing blank line", (t) => enc(`${t}\n`), "line 5 is empty"],
    [
      "upper-case hex",
      (t) => enc(line1((l) => l.slice(0, 64).toUpperCase() + l.slice(64))(t)),
      'line 1 is not "<sha256>  <path>"',
    ],
    [
      "one space between digest and path",
      (t) => enc(line1((l) => l.replace("  ", " "))(t)),
      'line 1 is not "<sha256>  <path>"',
    ],
    [
      "the binary-mode marker",
      (t) => enc(line1((l) => l.replace("  ", " *"))(t)),
      'line 1 is not "<sha256>  <path>"',
    ],
    [
      "a NUL byte",
      (t) => enc(line1((l) => `${l}\0`)(t)),
      "the digest manifest holds a byte outside printable ASCII at offset 81 (0x00)",
    ],
    [
      "a byte outside ASCII",
      (t) => new Uint8Array([...enc(t.slice(0, 82)), 0xe9, ...enc(t.slice(82))]),
      "the digest manifest holds a byte outside printable ASCII at offset 82 (0xe9)",
    ],
    [
      "a ./ path",
      (t) => enc(line1((l) => l.replace("  m2-r3/", "  ./m2-r3/"))(t)),
      "the digest manifest pins ./m2-r3/arm.jsonl, which the commit does not hold",
    ],
    [
      "lines out of order",
      (t) => enc(`${t.split("\n").filter(Boolean).reverse().join("\n")}\n`),
      "the digest manifest's lines are not sorted by path (byte order)",
    ],
  ])("refuses a manifest with %s", (_kind, change, why) => {
    const files = honest();
    const text = new TextDecoder().decode(manifestOf(files));
    expect(text.split("\n")[0]).toHaveLength(64 + 2 + "m2-r3/arm.jsonl".length);
    const findings = refused(new Map([...files, [KEY, change(text)]]), { admitted: ADMIT_FC_V1 });
    expect(findings).toContain(NOT_BYTES);
    expect(findings).toContain(
      `${WHERE}: ${why.startsWith("line") ? "digest manifest " : ""}${why}`,
    );
  });
});

describe("benchmark site: anchors and manifests with no pack (round 3, N4)", () => {
  it.each<[string, string, string]>([
    [
      "an attempt anchor with no pack",
      `${PACKS_ROOT}/attempt-anchors/m2-gone.jsonl`,
      `${PACKS_ROOT}/attempt-anchors/m2-gone.jsonl: an attempt anchor for ${PACKS_ROOT}/m2-gone, which the commit does not hold`,
    ],
    [
      "a digest manifest with no pack",
      `${DIGESTS}/m2-gone.sha256`,
      `${DIGESTS}/m2-gone.sha256: a digest manifest for ${PACKS_ROOT}/m2-gone, which the commit does not hold`,
    ],
    [
      "a stray file among the manifests",
      `${DIGESTS}/README.md`,
      `${DIGESTS}/README.md: pack-digests/ holds only one <pack>.sha256 file per pack, directly inside it`,
    ],
    [
      "a manifest in a subdirectory",
      `${DIGESTS}/old/m2-r1.sha256`,
      `${DIGESTS}/old/m2-r1.sha256: pack-digests/ holds only one <pack>.sha256 file per pack, directly inside it`,
    ],
    [
      "an anchor with no name",
      `${PACKS_ROOT}/attempt-anchors/.jsonl`,
      `${PACKS_ROOT}/attempt-anchors/.jsonl: attempt-anchors/ holds only one <pack>.jsonl file per pack, directly inside it`,
    ],
  ])("refuses %s, with no pack and beside a shown pack", (_kind, path, why) => {
    expect(refused(new Map([[path, enc("{}\n")]]))).toContain(why);
    const live = pack("m2-r1-live");
    expect(refused(new Map([...live, [path, enc("{}\n")]]), { admitted: ADMIT_FC_V1 })).toContain(
      why,
    );
  });
});

describe("benchmark site: pack paths are plain ASCII (round 3, N6)", () => {
  /** A live R1 pack with a run directory holding a file at `rel` (below the pack). */
  const withFile = (name: string, rel: string) =>
    pack(name, r1Trials(), manifest({ runs: { path: "runs", expect: 100 } }), (d) => {
      mkdirSync(join(d, "runs", "0", "run-a"), { recursive: true });
      writeFileSync(join(d, "runs", "0", "run-a", "result.json"), "{}\n");
      mkdirSync(dirname(join(d, rel)), { recursive: true });
      writeFileSync(join(d, rel), "");
    });

  it.each<[string, string]>([
    ["a fullwidth SIMULATED", "runs/ＳＩＭＵＬＡＴＥＤ"],
    ["SIMULATED with a Greek alpha", "runs/SIMULΑTED"],
    ["MOCK with a Cyrillic O", "runs/MОCK"],
    ["MOCK with a Cyrillic S", "runs/0/MOСK"],
    ["a space", "runs/a b.json"],
    ["a backslash", "runs/a\\b.json"],
  ])("refuses a pack path with %s, and writes nothing", (_kind, rel) => {
    const findings = refused(withFile("m2-r1", rel), {
      admitted: ADMIT_FC_V1,
      validateRuns: okRuns,
    });
    expect(findings).toContain(
      `${PACKS_ROOT}/m2-r1: ${JSON.stringify(`m2-r1/${rel}`)}: a pack path must be printable ASCII with no space or backslash`,
    );
  });

  it("refuses a pack whose name is not ASCII (a Greek capital iota for I)", () => {
    expect(refused(pack("m2-rΙ"), { admitted: ADMIT_FC_V1 })).toContain(
      `${JSON.stringify("m2-rΙ/pack.json")}: a pack path must be printable ASCII`,
    );
  });

  it("control: the same pack with an ASCII run file is shown", () => {
    const { results } = build(withFile("m2-r1", "runs/0/run-a/notes.txt"), {
      admitted: ADMIT_FC_V1,
      validateRuns: okRuns,
    });
    expect(results.rows).toHaveLength(1);
  });
});

describe("benchmark site: labels anywhere in a pack (round 2, N1)", () => {
  it.each([
    "m2-mock2",
    "m2-smoketest",
    "m2-r1-sim",
    "m2-r1-test",
    "m2-r1-fake",
    "m2-r1-stub",
    "m2-r1-demo",
    "m2-r1-synth",
  ])("refuses the pack name %s", (name) => {
    expect(refused(pack(name), { admitted: ADMIT_FC_V1 })).toContain(
      `${name}: the pack's name carries the non-result label`,
    );
  });

  it.each<[string, () => Map<string, Uint8Array>, string]>([
    [
      "a label in a file path",
      () =>
        pack("m2-r1", r1Trials(), manifest({ runs: { path: "runs", expect: 100 } }), (d) => {
          mkdirSync(join(d, "runs", "mock-0"), { recursive: true });
          writeFileSync(join(d, "runs", "mock-0", "result.json"), "{}\n");
        }),
      '1 file path(s) carry a non-result label (first: "mock")',
    ],
    [
      "a label in the trial keys",
      () =>
        pack(
          "m2-r1",
          rekeyed((k) => `smoketest-${k}`),
        ),
      '100 arm row trial key(s) carry a non-result label (first: "smoketest")',
    ],
    [
      "a label in the cause details",
      () =>
        pack(
          "m2-r1",
          r1Trials().map((t) =>
            t.arm.cause === null
              ? t
              : { ...t, arm: { ...t.arm, cause: { ...t.arm.cause, detail: "SIMULATED fault" } } },
          ),
        ),
      'arm row cause detail(s) carry a non-result label (first: "SIMULATED")',
    ],
    [
      "a label in the grade reasons",
      () =>
        pack(
          "m2-r1",
          r1Trials().map((t) =>
            t.grade.reasons.length === 0 ? t : { ...t, grade: { ...t.grade, reasons: ["FAKE"] } },
          ),
        ),
      'grade reason(s) carry a non-result label (first: "FAKE")',
    ],
    [
      "a label in the README",
      () =>
        pack("m2-r1", undefined, undefined, (d) =>
          writeFileSync(join(d, "README.md"), "# m2-r1\n\nA MOCK run of fc-v1.\n"),
        ),
      '1 README.md line(s) carry a non-result label (first: "MOCK")',
    ],
  ])("refuses %s", (_kind, packs, why) => {
    expect(refused(packs(), { admitted: ADMIT_FC_V1 })).toContain(why);
  });

  it("control: lower-case prose (the grader's own reason, a live README) is shown", () => {
    const files = pack(
      "m2-r1",
      r1Trials().map((t) =>
        t.grade.reasons.length === 0
          ? t
          : {
              ...t,
              grade: {
                ...t.grade,
                reasons: ["1 cell(s) other than the target differ from the fixture"],
              },
            },
      ),
      undefined,
      (d) =>
        writeFileSync(
          join(d, "README.md"),
          "# m2-r1\n\nLive fc-v1 run. Its fixtures and the experiments directory are described in the protocol.\n",
        ),
    );
    expect(build(files, { admitted: ADMIT_FC_V1 }).results.rows).toHaveLength(1);
  });
});

describe("benchmark site: `test` inside an ordinary word is no label (round 3, N5)", () => {
  it.each([
    "attestation.json",
    "latest.json",
    "LATEST",
    "ATTESTATION",
    "myLatestRun",
    "contest-2",
    "runs/0/run-a/attestation.json",
  ])("reads %s as words", (text) => {
    expect(nonResultLabel(text)).toBeNull();
  });

  it.each<[string, string]>([
    ["m2-r1-test", "test"],
    ["unittest", "unittest"],
    ["selfTest", "selftest"],
    ["testrun", "testrun"],
    ["TEST_RUN", "test"],
    ["latesttest", "latesttest"],
    ["latestTest", "latesttest"],
    ["attestation-test", "test"],
    ["contestTest", "contesttest"],
    ["e2etest", "etest"],
    ["testimony", "testimony"],
  ])("still reads %s as the label %s: no label gap", (text, label) => {
    expect(nonResultLabel(text)).toBe(label);
  });

  it("a live pack with attestation.json and latest.json in its runs, and LATEST in a reason, is shown", () => {
    const files = pack(
      "m2-r1",
      r1Trials().map((t) =>
        t.grade.reasons.length === 0
          ? t
          : { ...t, grade: { ...t.grade, reasons: ["LATEST ATTESTATION differs"] } },
      ),
      manifest({ runs: { path: "runs", expect: 100 } }),
      (d) => {
        mkdirSync(join(d, "runs", "0", "run-a"), { recursive: true });
        writeFileSync(join(d, "runs", "0", "run-a", "attestation.json"), "{}\n");
        writeFileSync(join(d, "runs", "latest.json"), "{}\n");
      },
    );
    const { results } = build(files, { admitted: ADMIT_FC_V1, validateRuns: okRuns });
    expect(results.rows).toHaveLength(1);
  });
});

describe("benchmark site: round-1 survivors (N4) and nits (N5)", () => {
  it("V3: refuses a pack whose arm rows name two task sets, with the site's own finding", () => {
    const trials = r1Trials();
    trials[0] = { ...trials[0], arm: { ...trials[0]?.arm, taskSetVersion: "fc-v2" } } as Trial;
    expect(refused(pack("m2-r1", trials), { admitted: ADMIT_FC_V1 })).toContain(
      "m2-r1: arm rows name 2 task sets: a result names exactly one",
    );
  });

  it("V7: refuses a pack whose arm rows name two models, with the site's own finding", () => {
    const trials = r1Trials();
    trials[0] = {
      ...trials[0],
      arm: { ...trials[0]?.arm, plannerModelId: "claude-opus-5-5" },
    } as Trial;
    expect(refused(pack("m2-r1", trials), { admitted: ADMIT_FC_V1 })).toContain(
      "m2-r1: arm rows name 2 planner models: a result names exactly one",
    );
  });

  it("V4: refuses an output that leaks (a host path, a configured string), and writes nothing", () => {
    const readme = `${new TextDecoder().decode(BASE.read("docs/benchmark/public/README.md"))}\nSee /home/alice/notes.\n`;
    expect(
      refused(new Map(), { files: new Map([["docs/benchmark/public/README.md", enc(readme)]]) }),
    ).toMatch(/^output: index\.html:\d+ host-path$/m);
    expect(refused(new Map(), { scan: { hygiene: { forbiddenStrings: ["fc-v1-100"] } } })).toMatch(
      /^output: index\.html:\d+ \S+$/m,
    );
  });

  it("V5: refuses an --out directory that is not empty, and leaves it as it was", () => {
    const out = newDir("busy");
    writeFileSync(join(out, "keep.txt"), "mine\n");
    expect(() =>
      buildSite({ reader: withPacks(new Map()), outDir: out, validateRuns: noRuns }),
    ).toThrow(RequestBuildError);
    expect(readdirSync(out)).toEqual(["keep.txt"]);
    expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("mine\n");
  });

  it("V9: escapes every result cell", () => {
    const hostile: SiteResultRow = {
      row: "R1",
      metric: '<script>alert("m")</script>',
      value: "<img src=x onerror=alert(1)>",
      interval: null,
      taskSet: "fc-v1",
      n: 1,
      model: "<b>claude</b>",
      baseline: "none",
      grader: "g",
      mode: "live",
      bar: "met",
      pack: `${PACKS_ROOT}/m2-<i>x`,
      packSha256: "c".repeat(64),
    };
    const page = renderPage({
      commit: "0".repeat(40),
      taskSet: { version: "fc-v1", tasksSha256: "a".repeat(64), tasks: [] },
      grader: { version: "g", entry: "e", closureSha256: "b".repeat(64), modules: [] },
      packs: [],
      admittedTaskSets: [],
      rows: [hostile],
      pages: [],
    });
    const section = resultsSection(page);
    expect(section).not.toMatch(/<script|<img|<b>|<i>/);
    expect(section).toContain("&lt;script&gt;alert(&quot;m&quot;)&lt;/script&gt;");
    expect(section).toContain("m2-&lt;i&gt;x");
  });

  it("V14: links keep an href only for the public pages and plain https", () => {
    expect(siteLink("grading-protocol.md#x", "p")).toBe('<a href="#doc-grading-protocol">p</a>');
    expect(siteLink("https://example.org/a", "e")).toBe('<a href="https://example.org/a">e</a>');
    for (const href of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<b>x</b>",
      'https://x.org/"onmouseover="alert(1)',
      "http://example.org/",
      "../../src/gate/oracle.ts",
      "reproduce-linux.md",
    ])
      expect(siteLink(href, "label"), href).toBe("label");
    expect(markdownToHtml("[x](javascript:alert%281%29) [y](data:text/html,y)", siteLink)).toBe(
      "<p>x y</p>",
    );
  });

  it("N5: writes every file with mode 0644, whatever the umask", () => {
    const old = process.umask(0o077);
    try {
      const { out } = build(new Map());
      for (const f of Object.values(SITE_FILES))
        expect((statSync(join(out, f)).mode & 0o777).toString(8), f).toBe("644");
    } finally {
      process.umask(old);
    }
  });

  it("N5: says the grader shares no code with the gate, and refuses a grader import outside its trees", () => {
    expect(build(new Map()).page).toContain("It shares no code with the gate.");
    const cli = `import "./benchmark-site.ts";\n${new TextDecoder().decode(BASE.read("scripts/benchmark-grade.ts"))}`;
    expect(
      refused(new Map(), { files: new Map([["scripts/benchmark-grade.ts", enc(cli)]]) }),
    ).toContain("grader: scripts/benchmark-site.ts: grader import outside the allowlisted trees");
  });

  // Round-2 survivor W8: the trees are the grader's own, not all of src/.
  it.each(["../src/gate/gate.ts", "../src/m2/evidence.ts", "../src/benchmark/check.ts"])(
    "refuses a grader CLI that imports the gate-side module %s",
    (spec) => {
      const cli = `import "${spec}";\n${new TextDecoder().decode(BASE.read("scripts/benchmark-grade.ts"))}`;
      expect(
        refused(new Map(), { files: new Map([["scripts/benchmark-grade.ts", enc(cli)]]) }),
      ).toContain(`grader: ${spec.slice(3)}: grader import outside the allowlisted trees`);
    },
  );

  it("N2: a committed symlink under the packs root is a listed finding, not a crash", () => {
    const repo = newDir("links");
    const git = (...a: string[]) => gitIn(repo, ...a);
    git("init", "-q");
    mkdirSync(join(repo, PACKS_ROOT, "m2-x"), { recursive: true });
    writeFileSync(join(repo, PACKS_ROOT, "m2-x", "pack.json"), "{}\n");
    symlinkSync("pack.json", join(repo, PACKS_ROOT, "m2-x", "arm.jsonl"));
    symlinkSync("m2-x", join(repo, PACKS_ROOT, "notes-link"));
    git("add", "-A");
    git("commit", "-q", "--no-verify", "-m", "links");
    const links = gitReader(repo, "HEAD");
    const reader: CommitReader = {
      ...BASE,
      list: (spec) => (spec.startsWith(PACKS_ROOT) ? links.list(spec) : BASE.list(spec)),
      read: (path) => (path.startsWith(PACKS_ROOT) ? links.read(path) : BASE.read(path)),
    };
    const out = join(newDir("out"), "site");
    let caught: unknown;
    try {
      buildSite({ reader, outDir: out, validateRuns: noRuns });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SiteRefusal);
    expect((caught as SiteRefusal).findings.join("\n")).toMatch(
      /^docs\/research\/experiments: docs\/research\/experiments\/m2-x\/arm\.jsonl: not a regular file/m,
    );
    expect(existsSync(out)).toBe(false);
  });

  it("a pack whose check throws is a listed finding, and the build goes on to list the rest", () => {
    const files = pack("m2-r1");
    const broken = withPacks(files);
    const reader: CommitReader = {
      ...broken,
      read: (path) => {
        if (path === `${PACKS_ROOT}/m2-r1/ops.jsonl`) throw new Error("unreadable blob");
        return broken.read(path);
      },
    };
    const out = join(newDir("out"), "site");
    let caught: unknown;
    try {
      buildSite({ reader, outDir: out, validateRuns: noRuns, admitted: ADMIT_FC_V1 });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SiteRefusal);
    expect((caught as SiteRefusal).findings).toContain(
      `${PACKS_ROOT}/m2-r1: the pack could not be checked: unreadable blob`,
    );
    expect(existsSync(out)).toBe(false);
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
    expect(rowRefusals(row, ADMIT_FC_V1)).toEqual([]);
  });

  it("a pack that is not live yields mock rows, which the rule refuses", () => {
    const rows = rowsFromPack(checkPack(input(r3Trials(), r3Manifest())), {
      ...facts,
      mode: "mock",
    });
    expect(rowRefusals(rows[0], ADMIT_FC_V1).join("\n")).toContain('is "mock", not live');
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

// ---------------------------------------------------------------------------------------------
// Round 2, D2: the CLI builds only the checked-out commit, from a clean checkout. These cases run
// the real CLI inside a temp git repository whose first commit is this checkout's code (the
// working tree, so an edit under test is what runs) and data, with `node_modules` linked in.
// ---------------------------------------------------------------------------------------------

/** What the CLI needs from this checkout: its code, the task set, the public pages. */
const CLI_TREES = ["src/", "scripts/", "schemas/", "benchmark/", "docs/benchmark/"];
const CLI_FILES = ["package.json", "tsconfig.json", "LICENSE", ".gitignore"];
const SAFE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
) as NodeJS.ProcessEnv;

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-C",
      dir,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { env: SAFE_ENV, stdio: ["ignore", "pipe", "pipe"] },
  ).toString("utf8");
}

describe("benchmark site CLI: the checkout is the commit (round 2, D2)", () => {
  let base = "";
  beforeAll(() => {
    base = newDir("base");
    gitIn(base, "init", "-q");
    const listed = execFileSync(
      "git",
      ["-C", ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--"].concat(
        CLI_TREES,
        CLI_FILES,
      ),
      { env: SAFE_ENV },
    )
      .toString("utf8")
      .split("\0")
      .filter((p) => p !== "" && !p.startsWith(`${PACKS_ROOT}/`));
    for (const p of listed) {
      const src = join(ROOT, p);
      // A file deleted in the working tree (or by another test while this runs) is left out.
      try {
        if (!lstatSync(src).isFile()) continue;
        mkdirSync(dirname(join(base, p)), { recursive: true });
        copyFileSync(src, join(base, p));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    gitIn(base, "add", "-A");
    gitIn(base, "commit", "-q", "--no-verify", "-m", "base");
  }, 180_000);

  /** A fresh clone of the base repo, with this checkout's node_modules linked in. */
  const work = (): string => {
    const dir = newDir("work");
    execFileSync("git", ["clone", "-q", "--shared", base, dir], { env: SAFE_ENV });
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    writeFileSync(join(dir, ".git", "info", "exclude"), "/node_modules\n");
    return dir;
  };
  const put = (dir: string, files: ReadonlyMap<string, Uint8Array>) => {
    for (const [p, bytes] of files) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), bytes);
    }
  };
  const commitAll = (dir: string, msg: string) => {
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-q", "--no-verify", "-m", msg);
    return gitIn(dir, "rev-parse", "HEAD").trim();
  };
  /** Replace `from` with `to` in one file of `dir` (fails if `from` is absent). */
  const edit = (dir: string, path: string, from: string, to: string) => {
    const text = readFileSync(join(dir, path), "utf8");
    expect(text.includes(from), `${path} holds ${from}`).toBe(true);
    writeFileSync(join(dir, path), text.replace(from, to));
  };
  /** The CLI of the checkout `dir`, as the docs and CI run it (`TSX_DISABLE_CACHE=1`). */
  const run = (
    dir: string,
    args: readonly string[] = [],
    o: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
  ) => {
    const out = join(newDir("cli-out"), "site");
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", join(dir, "scripts", "benchmark-site.ts"), "--out", out, ...args],
      {
        cwd: o.cwd ?? dir,
        encoding: "utf8",
        env: o.env ?? { ...SAFE_ENV, TSX_DISABLE_CACHE: "1" },
      },
    );
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, out, wrote: existsSync(out) };
  };
  const cli = (dir: string, ...args: string[]) => run(dir, args);
  /** A refused run: exit 1, every finding listed, no stack trace, nothing written. */
  const refusedRun = (r: ReturnType<typeof run>) => {
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toMatch(/^benchmark site refused: \d+ finding\(s\)$/m);
    expect(r.stderr, "no uncaught error").not.toMatch(/^\s+at |\bError\b/m);
    expect(r.wrote, "a refused build writes nothing").toBe(false);
    return r.stderr;
  };
  const cliRefused = (dir: string, ...args: string[]) => refusedRun(cli(dir, ...args));
  const ADMIT_LINE = "Object.freeze({});";
  const ADMIT_EDIT = 'Object.freeze({ "fc-v1": { source: "myco-authored", reason: "probe" } });';
  const RESULTS_TS = "src/benchmark/site/results.ts";

  it("the test-only admission has no CLI flag and no environment switch", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    put(dir, pack("m2-r1-live"));
    commitAll(dir, "a live fc-v1 pack");
    for (const flag of ["--admit", "--admitted"]) {
      const r = cli(dir, flag, "fc-v1");
      expect(r.status, flag).toBe(2);
      expect(r.wrote).toBe(false);
    }
    const out = join(newDir("cli-out"), "site");
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", join(dir, "scripts", "benchmark-site.ts"), "--out", out],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...SAFE_ENV,
          TSX_DISABLE_CACHE: "1",
          ADMITTED_TASK_SETS: "fc-v1",
          MYCO_ADMITTED_TASK_SETS: "fc-v1",
          MYCO_SITE_ADMIT: "fc-v1",
        },
      },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('task set "fc-v1" is not admitted');
    expect(existsSync(out)).toBe(false);
  });

  it("a clean checkout builds, and says no verified result yet", { timeout: 60_000 }, () => {
    const dir = work();
    const r = cli(dir);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).commit).toBe(gitIn(dir, "rev-parse", "HEAD").trim());
    expect(readFileSync(join(r.out, SITE_FILES.page), "utf8")).toContain(
      "No verified results yet.",
    );
  });

  it("the round-1 dirty-allowlist probe: an uncommitted one-line admission lets no pack through", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    put(dir, pack("m2-r1-live"));
    commitAll(dir, "a live fc-v1 pack");
    // The commit's own build: fc-v1 is not admitted there.
    expect(cliRefused(dir)).toContain('task set "fc-v1" is not admitted');
    edit(dir, RESULTS_TS, ADMIT_LINE, ADMIT_EDIT);
    const dirty = cliRefused(dir);
    expect(dirty).toContain(`${RESULTS_TS}: modified (git status " M") in the working tree`);
    expect(dirty).not.toContain("0/100");
    gitIn(dir, "add", RESULTS_TS);
    expect(cliRefused(dir)).toContain(
      `${RESULTS_TS}: staged (git status "M ") in the working tree`,
    );
  });

  it("a dirty tasks.jsonl is a listed finding, not an uncaught error", { timeout: 60_000 }, () => {
    const dir = work();
    put(dir, pack("m2-r1-live"));
    commitAll(dir, "a live fc-v1 pack");
    const tasks = "benchmark/false-completion/fc-v1/tasks.jsonl";
    writeFileSync(join(dir, tasks), `${readFileSync(join(dir, tasks), "utf8")}\n`);
    expect(cliRefused(dir)).toContain(`${tasks}: modified (git status " M") in the working tree`);
  });

  it("an uncommitted edit that breaks the site's code is a listed finding: the check runs before the code loads", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    edit(dir, RESULTS_TS, ADMIT_LINE, "Object.freeze({ broken");
    expect(cliRefused(dir)).toContain(
      `${RESULTS_TS}: modified (git status " M") in the working tree`,
    );
  });

  it("--ref another commit (other allowlist, planner list, grader version) is refused; each checkout builds with its own", {
    timeout: 120_000,
  }, () => {
    const dir = work();
    put(dir, pack("m2-r1-live"));
    const a = commitAll(dir, "A: a live fc-v1 pack");
    edit(dir, RESULTS_TS, ADMIT_LINE, ADMIT_EDIT);
    edit(dir, "src/benchmark/check.ts", '  "claude-sonnet-5-5",\n', "");
    edit(
      dir,
      "src/benchmark/grade/grade.ts",
      'GRADER_VERSION = "false-completion-grader/1"',
      'GRADER_VERSION = "false-completion-grader/2"',
    );
    const b = commitAll(dir, "B: admit fc-v1, drop a planner, bump the grader");

    // At B: --ref A is refused; B's own build runs B's values.
    expect(cliRefused(dir, "--ref", a)).toContain(
      `--ref "${a}" is ${a}, but the checkout is at ${b}`,
    );
    const atB = cliRefused(dir);
    expect(atB).toContain("not the committed false-completion-grader/2");
    expect(atB).toContain('model "claude-sonnet-5-5" is not a Claude model id');
    expect(atB).not.toContain("is not admitted");

    // At A: --ref B is refused; A's own build runs A's values.
    gitIn(dir, "checkout", "-q", a);
    expect(cliRefused(dir, "--ref", b)).toContain(
      `--ref "${b}" is ${b}, but the checkout is at ${a}`,
    );
    const atA = cliRefused(dir);
    expect(atA).toContain('task set "fc-v1" is not admitted');
    expect(atA).not.toContain("false-completion-grader/2");
    expect(atA).not.toContain("is not a Claude model id");
  });

  it("an untracked pack file, an untracked symlink (N3) and a staged edit are each listed", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    put(dir, new Map([[`${PACKS_ROOT}/m2-new/arm.jsonl`, enc("{}\n")]]));
    symlinkSync("m2-new", join(dir, PACKS_ROOT, "m2-link"));
    writeFileSync(join(dir, "docs/benchmark/public/README.md"), "edited\n");
    gitIn(dir, "add", "docs/benchmark/public/README.md");
    const findings = cliRefused(dir);
    expect(findings).toContain(`${PACKS_ROOT}/m2-new/arm.jsonl: untracked in the working tree`);
    expect(findings).toContain(`${PACKS_ROOT}/m2-link: untracked in the working tree`);
    expect(findings).toContain(
      'docs/benchmark/public/README.md: staged (git status "M ") in the working tree',
    );
  });

  it("a file marked assume-unchanged, and a --ref that names nothing, are findings", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    gitIn(dir, "update-index", "--assume-unchanged", RESULTS_TS);
    edit(dir, RESULTS_TS, ADMIT_LINE, ADMIT_EDIT);
    const state = checkoutState(dir, "no-such-ref");
    expect(state.commit).toBeNull();
    expect(state.findings).toContain('--ref "no-such-ref" does not name a commit');
    expect(state.findings).toContain(
      `${RESULTS_TS}: marked assume-unchanged or skip-worktree, so git cannot see an edit to it`,
    );
    expect(checkoutState(newDir("bare"), "HEAD").findings).toEqual([
      "the build's code is not in a git checkout",
    ]);
  });

  // -------------------------------------------------------------------------------------------
  // Round 3, N1: a prepared checkout. Each defeat below leaves `git status` clean, which the test
  // asserts first, so the raw-bytes check is what refuses it.
  // -------------------------------------------------------------------------------------------
  const RENDER_TS = "src/benchmark/site/render.ts";
  const raw = (path: string) => `${path}: its bytes on disk are not the commit's`;
  const statusClean = (dir: string) => expect(gitIn(dir, "status", "--porcelain")).toBe("");

  it("the raw check computes the blob id git hash-object --no-filters computes", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    for (const p of [RESULTS_TS, "benchmark/false-completion/fc-v1/tasks.jsonl", "package.json"])
      expect(blobId(readFileSync(join(dir, p)), "sha1"), p).toBe(
        gitIn(dir, "hash-object", "--no-filters", p).trim(),
      );
  });

  it("defeat 2: a replace ref and a hard reset (HEAD keeps A's id, B's code on disk) is refused", {
    timeout: 120_000,
  }, () => {
    const dir = work();
    put(dir, pack("m2-r1-live"));
    const a = commitAll(dir, "A: a live fc-v1 pack, nothing admitted");
    edit(dir, RESULTS_TS, ADMIT_LINE, ADMIT_EDIT);
    const b = commitAll(dir, "B: admit fc-v1");
    gitIn(dir, "checkout", "-q", a);
    gitIn(dir, "replace", a, b);
    gitIn(dir, "reset", "-q", "--hard", a);
    statusClean(dir);
    expect(gitIn(dir, "rev-parse", "HEAD").trim()).toBe(a);
    expect(readFileSync(join(dir, RESULTS_TS), "utf8")).toContain(ADMIT_EDIT);
    // The checker itself reads A's real tree, whatever this process's environment says.
    expect(checkoutState(dir, "HEAD").findings.join("\n")).toContain(raw(RESULTS_TS));
    const findings = cliRefused(dir);
    expect(findings).toContain(raw(RESULTS_TS));
    expect(findings).not.toContain("0/100");
  });

  it("a replace ref with no reset does not change what the build reads: the commit reader reads A", {
    timeout: 120_000,
  }, () => {
    const dir = work();
    const a = gitIn(dir, "rev-parse", "HEAD").trim();
    const readme = "docs/benchmark/public/README.md";
    writeFileSync(
      join(dir, readme),
      `${readFileSync(join(dir, readme), "utf8")}\nReplaced commit probe line.\n`,
    );
    const b = commitAll(dir, "B: another README");
    gitIn(dir, "checkout", "-q", a);
    gitIn(dir, "replace", a, b);
    // With replace objects on, git would read B's tree for A.
    expect(gitIn(dir, "show", `${a}:${readme}`)).toContain("Replaced commit probe line.");
    const r = cli(dir);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).commit).toBe(a);
    expect(readFileSync(join(r.out, SITE_FILES.page), "utf8")).not.toContain(
      "Replaced commit probe line.",
    );
  });

  it("defeat 3: a smudge/clean filter that keeps git status clean is refused", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    put(dir, pack("m2-r1-live"));
    commitAll(dir, "A: a live fc-v1 pack, nothing admitted");
    const probe = newDir("filter");
    const original = join(probe, "original.ts");
    const admitting = join(probe, "admitting.ts");
    copyFileSync(join(dir, RESULTS_TS), original);
    writeFileSync(admitting, readFileSync(original, "utf8").replace(ADMIT_LINE, ADMIT_EDIT));
    writeFileSync(join(dir, ".git", "info", "attributes"), `${RESULTS_TS} filter=probe\n`);
    // The smudge filter writes the admitting file on checkout; the clean filter hands git the
    // committed one back, so git calls the checkout clean.
    gitIn(dir, "config", "filter.probe.clean", `cat >/dev/null; cat '${original}'`);
    gitIn(dir, "config", "filter.probe.smudge", `cat >/dev/null; cat '${admitting}'`);
    rmSync(join(dir, RESULTS_TS));
    gitIn(dir, "checkout", "--", RESULTS_TS);
    expect(readFileSync(join(dir, RESULTS_TS), "utf8")).toContain(ADMIT_EDIT);
    statusClean(dir);
    const findings = cliRefused(dir);
    expect(findings).toContain(raw(RESULTS_TS));
    expect(findings).not.toContain("0/100");
  });

  it("defeat 4: a same-size edit under core.trustctime=false and core.checkStat=minimal is refused", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    gitIn(dir, "config", "core.trustctime", "false");
    gitIn(dir, "config", "core.checkStat", "minimal");
    const file = join(dir, RENDER_TS);
    const old = new Date("2020-01-01T00:00:00Z");
    utimesSync(file, old, old);
    gitIn(dir, "update-index", "-q", "--refresh");
    edit(
      dir,
      RENDER_TS,
      "<strong>No verified results yet.</strong>",
      "<strong>No verified results now.</strong>",
    );
    utimesSync(file, old, old);
    statusClean(dir);
    const findings = cliRefused(dir);
    expect(findings).toContain(raw(RENDER_TS));
  });

  it("defeat 5: without TSX_DISABLE_CACHE=1 the CLI refuses, so tsx's cache never supplies the code", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    const findings = refusedRun(run(dir, [], { env: SAFE_ENV }));
    expect(findings).toContain(
      "TSX_DISABLE_CACHE=1 is not set: tsx's on-disk transform cache could supply code that is not the commit's",
    );
  });

  it("N7: a checkout that converts line ends gets one finding naming the fix", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    gitIn(dir, "config", "core.autocrlf", "true");
    const tasks = "benchmark/false-completion/fc-v1/tasks.jsonl";
    for (const p of [RESULTS_TS, tasks]) rmSync(join(dir, p));
    gitIn(dir, "checkout", "--", RESULTS_TS, tasks);
    expect(readFileSync(join(dir, tasks), "utf8")).toContain("\r\n");
    statusClean(dir);
    const findings = cliRefused(dir);
    expect(findings).toContain(
      `2 tracked file(s) differ from the commit only in line ends, CRLF on disk where the commit has LF (${tasks}, ${RESULTS_TS}): this checkout converts line ends (core.autocrlf=true or an eol attribute). Clone with git clone -c core.autocrlf=false and build there`,
    );
    expect(findings).not.toContain(raw(RESULTS_TS));
  });

  // Round-2 survivors W5, W6 and W13.
  it("W5: code that is not at the top of its checkout is refused (GIT_DIR and GIT_WORK_TREE at another clone too)", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    expect(checkoutState(join(dir, "src"), "HEAD").findings).toContain(
      "the build's code is not at the top of its git checkout",
    );
    const clean = work();
    edit(dir, RESULTS_TS, ADMIT_LINE, ADMIT_EDIT);
    const findings = refusedRun(
      run(dir, [], {
        env: {
          ...SAFE_ENV,
          TSX_DISABLE_CACHE: "1",
          GIT_DIR: join(clean, ".git"),
          GIT_WORK_TREE: clean,
        },
      }),
    );
    expect(findings).toContain("the build's code is not at the top of its git checkout");
  });

  it("W6: the CLI checks the repository its own code is in, not the working directory", {
    timeout: 60_000,
  }, () => {
    const dirty = work();
    edit(dirty, RESULTS_TS, ADMIT_LINE, ADMIT_EDIT);
    const clean = work();
    const findings = refusedRun(run(dirty, [], { cwd: clean }));
    expect(findings).toContain(`${RESULTS_TS}: modified (git status " M") in the working tree`);
  });

  it("W13: a git status that fails is a finding", { timeout: 60_000 }, () => {
    const dir = work();
    writeFileSync(join(dir, ".git", "index"), "not an index\n");
    const { findings } = checkoutState(dir, "HEAD");
    expect(findings).toContain("git status failed: the checkout cannot be checked");
    expect(findings).toContain("git ls-files failed: the checkout cannot be checked");
  });

  // Round-2 N2: a checker that no longer parses is a listed finding; the CLI itself is the one
  // stated exception (exit 1, nothing written).
  it("N2: a checker that no longer parses is a listed finding", { timeout: 60_000 }, () => {
    const dir = work();
    const checker = "src/benchmark/site/checkout.ts";
    writeFileSync(
      join(dir, checker),
      `${readFileSync(join(dir, checker), "utf8")}\nexport const = ;\n`,
    );
    expect(cliRefused(dir)).toMatch(/^the checkout check did not load: /m);
  });

  it("N2: a CLI that no longer parses exits 1 and writes nothing (the stated exception)", {
    timeout: 60_000,
  }, () => {
    const dir = work();
    const script = "scripts/benchmark-site.ts";
    writeFileSync(join(dir, script), `${readFileSync(join(dir, script), "utf8")}\nconst = ;\n`);
    const r = cli(dir);
    expect(r.status).toBe(1);
    expect(r.wrote).toBe(false);
  });
});

// -------------------------------------------------------------------------------------------
// #960: follow-ups from #787's round-3 PASS. Each check below is redundant today or ran in no
// test, so each is called directly, where nothing else can refuse in its place.
// -------------------------------------------------------------------------------------------

/** The raw-bytes finding `rawFindings` gives for `path`. */
const rawDiffers = (path: string) =>
  `${path}: its bytes on disk are not the commit's (compared raw: no filter, line-end conversion, stat data or replace object): the build runs and reads only the commit's bytes`;

/** A small committed repository: two files and two symlinks to them. */
function tinyRepo(): string {
  const dir = newDir("tiny");
  gitIn(dir, "init", "-q");
  writeFileSync(join(dir, "a.txt"), "a\n");
  writeFileSync(join(dir, "b.txt"), "b\n");
  symlinkSync("a.txt", join(dir, "link"));
  symlinkSync("b.txt", join(dir, "same"));
  gitIn(dir, "add", "a.txt", "b.txt", "link", "same");
  gitIn(dir, "commit", "-q", "--no-verify", "-m", "tiny");
  return dir;
}

/** `rawFindings` over HEAD's tree of `dir`, as `checkoutState` calls it. */
const rawOf = (dir: string) =>
  rawFindings(dir, gitIn(dir, "ls-tree", "-r", "-z", "--full-tree", "HEAD"), "sha1");

describe("benchmark site: tracked symlinks and submodules (#960, N1)", () => {
  it("control: a clean checkout with tracked symlinks has no raw finding", () => {
    const dir = tinyRepo();
    expect(gitIn(dir, "ls-tree", "HEAD", "link")).toMatch(/^120000 /);
    expect(rawOf(dir)).toEqual([]);
    expect(checkoutState(dir, "HEAD").findings).toEqual([]);
  });

  it("X27: a tracked symlink whose target changed (same length) is a raw finding, compared by its target", () => {
    const dir = tinyRepo();
    rmSync(join(dir, "link"));
    symlinkSync("b.txt", join(dir, "link"));
    // Only the changed link is named: the unchanged one, whose target file is just as
    // readable, is not, so the link is compared by its target, not by the file it points at.
    expect(rawOf(dir)).toEqual([rawDiffers("link")]);
    expect(checkoutState(dir, "HEAD").findings).toContain(rawDiffers("link"));
  });

  it("a tracked symlink replaced by a regular file holding the link's target is a finding", () => {
    const dir = tinyRepo();
    rmSync(join(dir, "link"));
    // The same bytes as the link's target, so only the kind of entry tells them apart.
    writeFileSync(join(dir, "link"), "a.txt");
    expect(rawOf(dir)).toEqual(["link: a symlink in the commit, but not on disk"]);
  });

  it.each<[string, (dir: string) => void]>([
    ["absent from the disk", () => {}],
    ["an empty directory on disk", (dir) => mkdirSync(join(dir, "sub"))],
  ])("a tracked submodule, %s, is a finding naming it (checkout.ts:123)", (_kind, prepare) => {
    const dir = tinyRepo();
    const head = gitIn(dir, "rev-parse", "HEAD").trim();
    gitIn(dir, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
    gitIn(dir, "commit", "-q", "--no-verify", "-m", "a submodule");
    expect(gitIn(dir, "ls-tree", "HEAD", "sub")).toMatch(/^160000 commit /);
    prepare(dir);
    const finding =
      "sub: a submodule, whose files this check cannot compare with the commit byte for byte";
    expect(rawOf(dir)).toEqual([finding]);
    expect(checkoutState(dir, "HEAD").findings).toContain(finding);
  });
});

describe("benchmark site: each redundant check is tested on its own (#960, N2)", () => {
  it("X8: a tracked file missing from the disk is a raw finding (checkout.ts:146)", () => {
    const dir = tinyRepo();
    rmSync(join(dir, "a.txt"));
    expect(rawOf(dir)).toEqual(["a.txt: in the commit, but missing from the disk"]);
  });

  it.each<[string, unknown]>([
    ["no pack digest", undefined],
    ["an empty pack digest", ""],
    ["a digest one hex digit short", "c".repeat(63)],
    ["a digest in upper-case hex", "C".repeat(64)],
    ["a digest that is not text", 0],
  ])("X13: the row rule refuses a row with %s (results.ts:232)", (_kind, digest) => {
    const row: Record<string, unknown> = {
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
    expect(rowRefusals(row, ADMIT_FC_V1), "control").toEqual([]);
    if (digest === undefined) delete row.packSha256;
    else row.packSha256 = digest;
    expect(rowRefusals(row, ADMIT_FC_V1)).toEqual([
      `${PACKS_ROOT}/m2-r1-live R1: is not backed by a pack digest`,
    ]);
  });

  it("X25: a pack with no manifest never takes another pack's (packs.ts:528)", () => {
    const grader = { version: "false-completion-grader/1", closureSha256: "0".repeat(64) };
    const pinned = pack("m2-r1-a");
    const unpinned = pack("m2-r1-b", undefined, undefined, undefined, { pin: false });
    expect([...unpinned.keys()].some((p) => p.startsWith(`${DIGESTS}/`))).toBe(false);
    const got = collectPacks(withPacks(new Map([...pinned, ...unpinned])), grader, noRuns);
    // Only the pinned pack has a digest, and it is its own manifest's.
    expect(got.packs.map((p) => [p.pack, p.sha256])).toEqual([
      [`${PACKS_ROOT}/m2-r1-a`, sha256(pinned.get(`${DIGESTS}/m2-r1-a.sha256`) as Uint8Array)],
    ]);
    const b = got.refusals.filter((r) => r.startsWith(`${PACKS_ROOT}/m2-r1-b: digests`));
    expect(b).toEqual([
      `${PACKS_ROOT}/m2-r1-b: digests (${DIGESTS}/m2-r1-b.sha256): no committed digest manifest: a pack yields a number only when every one of its files is pinned by SHA-256`,
    ]);
    const bRows = got.rows.filter((r) => r.pack === `${PACKS_ROOT}/m2-r1-b`);
    expect(bRows.length).toBeGreaterThan(0);
    for (const r of bRows) expect(r.packSha256).toBe("");
  });
});

describe("benchmark site: an anchor or manifest for a directory that is not a pack (#960, N3)", () => {
  it.each<[string, string, string]>([
    ["an attempt anchor", "attempt-anchors", ".jsonl"],
    ["a digest manifest", "pack-digests", ".sha256"],
  ])(
    "%s for a held directory without the m2- prefix says so, not that the directory is missing",
    (what, top, ext) => {
      for (const name of ["r1-old", "M2-r1"]) {
        const path = `${PACKS_ROOT}/${top}/${name}${ext}`;
        const findings = refused(
          new Map([
            [path, enc("{}\n")],
            [`${PACKS_ROOT}/${name}/arm.jsonl`, enc("{}\n")],
          ]),
        );
        expect(findings, name).toContain(
          `${path}: ${what} for ${PACKS_ROOT}/${name}, a directory that is not a pack: a pack's directory name starts with m2-`,
        );
        expect(findings, name).not.toContain("which the commit does not hold");
      }
    },
  );

  it("a directory whose name only begins like the anchor's is not taken for it", () => {
    const path = `${PACKS_ROOT}/attempt-anchors/r1-old.jsonl`;
    const findings = refused(
      new Map([
        [path, enc("{}\n")],
        [`${PACKS_ROOT}/r1-older/arm.jsonl`, enc("{}\n")],
        [`${PACKS_ROOT}/r1-old.txt`, enc("{}\n")],
      ]),
    );
    expect(findings).toContain(
      `${path}: an attempt anchor for ${PACKS_ROOT}/r1-old, which the commit does not hold`,
    );
    expect(findings).not.toContain("a directory that is not a pack");
  });
});
