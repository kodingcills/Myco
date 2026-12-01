/**
 * #1091: the R1 launcher, the R1 grader and the plumbing check use ONE run directory, and the
 * launcher starts the #1072-patched runner the way its patch requires (`--myco_model_route`).
 *
 * End to end, fakes only: a synthetic OSWorld checkout (its files are NOT the pinned ones), and
 * a fake patched runner that holds the launcher's invocation to the patch's own argparse (every
 * `--myco_*` flag the patch adds, read from the committed patch; a missing required flag or an
 * unknown one exits 2, as argparse does) and then does what the patched runner does with the
 * flags: the fleet provider's ledger line, and one episode of the REAL route built from the
 * route file the launcher passed (`from_route_file`), imported from the run's staged module
 * directory and wrapped by the REAL DONE hook (test/benchmark/osworld_plumbing_seam_check.py,
 * runner mode, with a fake `claude` and a fake gate server), with OSWorld's outputs under the
 * `--result_dir` the launcher passed. No model, no network, no VM, no container, no paid API.
 * PLUMBING, NOT EVIDENCE: every row here is synthetic.
 *
 * Claims proved:
 *  - the launcher passes every flag the patch requires, `--myco_model_route` naming the run's
 *    own route file, no `--myco_*` flag the patch lacks, and starts the runner exactly once;
 *  - what the launcher, the route, the recorder, upstream and the provider leave on disk is one
 *    run directory that both the plumbing check and `gradeR1Run` read: on the synthetic checkout
 *    every refusal is a harness-pin code and nothing else; with the stamp the launcher computes
 *    on the pinned checkout (the stamp's harness and checkout listing pinned, as `pinnedRun` in
 *    upstream-r1-launch.test.ts does), the plumbing check passes all three properties and the
 *    grader grades the score upstream wrote;
 *  - a missing route flag or a stamp at another path fails both, promptly.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PLUMBING_GATE_CODES, PLUMBING_ROUTE_AUDIT } from "../../scripts/osworld-plumbing.ts";
import { sha256Hex } from "../../src/benchmark/upstream/import.ts";
import {
  DESKTOP_LEDGER_ENV,
  launchR1Trial,
  MODULE_DIR,
  type R1TrialLaunch,
  RUN_STAMP_ENV,
  type RunnerInvocation,
} from "../../src/benchmark/upstream/launch.ts";
import { OSWORLD_HARNESS, OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import {
  DECISIONS_DIR,
  evaluateOsworldPlumbingRun,
  MANIFEST_FILE,
  META_FILE,
  PLUMBING_DEFAULT_TASK,
  ROUTE_FILE,
  ROUTE_RECORD_DIR,
} from "../../src/benchmark/upstream/plumbing.ts";
import {
  DESKTOP_LEDGER_FILE,
  DESKTOP_LEDGER_SCHEMA,
  gradeR1Run,
  RUN_RESULTS_DIR,
  RUN_STAMP_FILE,
  type RunStamp,
  runStampSha256,
} from "../../src/benchmark/upstream/r1-grade.ts";
import { pinnedImports, pinnedStamp } from "./upstream-fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const work = mkdtempSync(join(tmpdir(), "myco-r1-launch-e2e-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
let n = 0;

const TASK = PLUMBING_DEFAULT_TASK;
const MODEL = "claude-opus-5-5";
const REGISTERED = `sha256:${"b".repeat(64)}`;
const IMAGE_REF = `myco-osworld-desktop@sha256:${"a".repeat(64)}`;
/** The modules the patched runner imports beyond the launcher's own: the route and the hook. */
const ROUTE_MODULES = [
  "src/osworld-route/myco_claude_code_agent.py",
  "src/osworld-route/myco_osworld_shim.py",
  "src/osworld-route/myco_run_record.py",
  "src/gate-hooks/osworld/myco_done_gate.py",
].map((rel) => join(ROOT, rel));
const ROUTE_MODULE_DIGESTS = Object.fromEntries(
  ROUTE_MODULES.map((p) => [p.split("/").at(-1) as string, sha256Hex(readFileSync(p))]),
);

/** The `--myco_*` flags the committed runner patch adds, as its argparse lines define them. */
const PATCH_FLAGS = [
  ...readFileSync(
    join(ROOT, "src/gate-hooks/osworld/run_multienv_claude.gate.patch"),
    "utf8",
  ).matchAll(/^\+\s*parser\.add_argument\("(--myco_[a-z_]+)",([^\n]*)\)$/gm),
].map((m) => ({ flag: m[1] as string, required: /\brequired=True\b/.test(m[2] as string) }));
/** Upstream's own flags the launcher passes (`--headless` takes no value). */
const UPSTREAM_FLAGS = new Set([
  "--provider_name",
  "--headless",
  "--action_space",
  "--observation_type",
  "--model",
  "--max_steps",
  "--result_dir",
  "--specific_task_id",
  "--num_envs",
]);

/** A synthetic OSWorld checkout at the pinned commit with the plumbing task in its task list. */
function fakeCheckout(): string {
  const d = join(work, `osworld-${n++}`);
  mkdirSync(join(d, ".git"), { recursive: true });
  writeFileSync(join(d, ".git", "HEAD"), `${OSWORLD_PIN.commit}\n`);
  for (const rel of Object.keys(OSWORLD_HARNESS.files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), `synthetic ${rel}\n`);
  }
  mkdirSync(join(d, "evaluation_examples"));
  writeFileSync(
    join(d, "evaluation_examples", "test_all.json"),
    JSON.stringify({ libreoffice_impress: [TASK], libreoffice_calc: ["other-task"] }),
  );
  return d;
}

/** Parse the runner's argv as the patched runner's argparse would; null when it would exit 2. */
function patchedArgparse(args: readonly string[]): Map<string, string | true> | null {
  const values = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--headless") {
      values.set(a, true);
      continue;
    }
    const v = args[i + 1];
    if (!a.startsWith("--") || v === undefined || v.startsWith("--")) return null;
    if (!(UPSTREAM_FLAGS.has(a) || PATCH_FLAGS.some((f) => f.flag === a))) return null;
    values.set(a, v);
    i++;
  }
  for (const f of PATCH_FLAGS) if (f.required && !values.has(f.flag)) return null;
  return values;
}

/** The fake patched runner: argparse, the provider's ledger line, one real route episode. */
function patchedRunner() {
  const calls: RunnerInvocation[] = [];
  const run = (inv: RunnerInvocation): number => {
    calls.push(inv);
    expect(inv.args[0]).toBe("-P");
    expect(inv.args[1]).toBe(join(inv.cwd, OSWORLD_HARNESS.agentRunner));
    const flags = patchedArgparse(inv.args.slice(2));
    if (flags === null) return 2;
    const get = (f: string) => flags.get(f) as string;
    const taskId = get("--specific_task_id");
    const list = JSON.parse(
      readFileSync(join(inv.cwd, "evaluation_examples", "test_all.json"), "utf8"),
    ) as Record<string, string[]>;
    const domain = Object.keys(list).find((d) => list[d]?.includes(taskId)) as string;
    // The fleet provider: one desktop, the runtime's digest, bound to the stamp's SHA-256.
    writeFileSync(
      inv.env[DESKTOP_LEDGER_ENV] as string,
      `${JSON.stringify({ schema: DESKTOP_LEDGER_SCHEMA, container: "c", imageDigest: REGISTERED, runStamp: inv.env[RUN_STAMP_ENV] })}\n`,
      { flag: "a" },
    );
    // The patched runner: its only agent is the route built from --myco_model_route.
    const fakes = join(work, `fakes-${n++}`);
    mkdirSync(fakes);
    const runnerJson = join(fakes, "runner.json");
    writeFileSync(
      runnerJson,
      JSON.stringify({
        routeFile: get("--myco_model_route"),
        resultDir: get("--result_dir"),
        arm: get("--myco_arm"),
        taskId,
        runId: `${get("--myco_run_prefix")}-${taskId}`,
        modelId: get("--model"),
        domain,
        maxSteps: Number(get("--max_steps")),
        fakesDir: join(fakes, "side"),
      }),
    );
    const moduleDir = (inv.env.PYTHONPATH ?? "").split(":")[0] as string;
    const done = spawnSync(
      "python3",
      [
        "-I",
        join(ROOT, "test/benchmark/osworld_plumbing_seam_check.py"),
        moduleDir,
        moduleDir,
        "-",
        "pass",
        runnerJson,
      ],
      { encoding: "utf8", timeout: 90_000 },
    );
    expect(done.status, done.stderr).toBe(0);
    const episode = JSON.parse(done.stdout.trim().split("\n").at(-1) ?? "null") as {
      error: unknown;
    };
    expect(episode.error).toBeNull();
    return 0;
  };
  return { run, calls };
}

const launchOpts = (osworldDir: string, resultsRoot: string): R1TrialLaunch => ({
  osworldDir,
  repoRoot: ROOT,
  resultsRoot,
  runPrefix: "plumb",
  taskId: TASK,
  arm: "gate-before-done",
  model: MODEL,
  maxSteps: 15,
  imageRef: IMAGE_REF,
  gateCmd: "myco-gate {taskId} {runId}",
  extraModules: ROUTE_MODULES,
  route: { claudeCommand: join(resultsRoot, "..", "bin", "claude"), turnTimeoutS: 20 },
  plumbing: true,
});

/** Launch one trial through `run` (the fake patched runner by default). */
function launch(run?: (inv: RunnerInvocation) => number) {
  const base = join(work, `trial-${n++}`);
  const results = join(base, "results-root");
  const runner = patchedRunner();
  const out = launchR1Trial(launchOpts(fakeCheckout(), results), run ?? runner.run, {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  });
  return { ...out, calls: runner.calls, resultsRoot: results };
}

const check = (runDir: string) =>
  evaluateOsworldPlumbingRun(runDir, PLUMBING_GATE_CODES, PLUMBING_ROUTE_AUDIT);
const grade = (runDir: string, runId: string) =>
  gradeR1Run(runDir, {
    runId,
    taskId: TASK,
    registeredImageDigest: REGISTERED,
    extraModules: ROUTE_MODULE_DIGESTS,
  });
/** A refusal that only says the synthetic checkout is not the pinned harness. */
const pinCodesOnly = (codes: readonly string[]) =>
  codes.length > 0 &&
  codes.every((c) => c === "IMPORT_SURFACE_MODIFIED" || c.startsWith("HARNESS_FILE_MODIFIED:"));

/**
 * The stamp the launcher computes on the pinned checkout: this launch's stamp, with the pinned
 * harness digests and the pinned checkout listing in place of the synthetic checkout's, and the
 * provider's ledger line bound to it. Everything else (run id, task, arm, result path, staged
 * modules, its place in the run directory) is the launcher's own.
 */
function asOnPinnedCheckout(runDir: string) {
  const p = join(runDir, RUN_STAMP_FILE);
  const s = JSON.parse(readFileSync(p, "utf8")) as RunStamp & Record<string, unknown>;
  const { imageDigest: _none, ...harness } = pinnedStamp();
  const unsigned = {
    ...s,
    harness,
    imports: { ...s.imports, checkout: pinnedImports().checkout },
  } as Record<string, unknown>;
  delete unsigned.sha256;
  const sha256 = runStampSha256(unsigned as unknown as RunStamp);
  writeFileSync(p, `${JSON.stringify({ ...unsigned, sha256 }, null, 2)}\n`);
  const ledger = join(runDir, DESKTOP_LEDGER_FILE);
  if (!existsSync(ledger)) return;
  writeFileSync(
    ledger,
    readFileSync(ledger, "utf8").replace(/"runStamp":"[0-9a-f]{64}"/g, `"runStamp":"${sha256}"`),
  );
}

describe("#1091: the launcher starts the patched runner as its patch requires", () => {
  it("the patch defines --myco_model_route as a required flag, and the launcher passes every required flag, no other --myco_* flag, and the run's own route file", () => {
    expect(PATCH_FLAGS).toEqual(
      expect.arrayContaining([
        { flag: "--myco_arm", required: true },
        { flag: "--myco_run_prefix", required: true },
        { flag: "--myco_model_route", required: true },
        { flag: "--myco_gate_cmd", required: false },
      ]),
    );
    const t = launch();
    expect(t.exitCode).toBe(0);
    expect(t.calls).toHaveLength(1);
    const args = t.calls[0]?.args as readonly string[];
    const passed = args.filter((a) => a.startsWith("--myco_"));
    for (const f of PATCH_FLAGS.filter((x) => x.required)) expect(passed, f.flag).toContain(f.flag);
    for (const a of passed) expect(PATCH_FLAGS.map((f) => f.flag)).toContain(a);
    expect(new Set(passed).size).toBe(passed.length);
    expect(args[args.indexOf("--myco_model_route") + 1]).toBe(join(t.runDir, ROUTE_FILE));
    expect(args[args.indexOf("--result_dir") + 1]).toBe(join(t.runDir, RUN_RESULTS_DIR));
  }, 120_000);
});

describe("#1091: one run directory for the launcher, the R1 grader and the plumbing check", () => {
  it("the launcher's, route's, recorder's, upstream's and provider's files form one run directory that both readers accept", () => {
    const t = launch();
    expect(t.exitCode).toBe(0);
    expect(t.runDir).toBe(join(t.resultsRoot, `plumb-${TASK}`));
    expect(readdirSync(t.runDir).sort()).toEqual(
      [
        DECISIONS_DIR,
        MANIFEST_FILE,
        META_FILE,
        DESKTOP_LEDGER_FILE,
        RUN_STAMP_FILE,
        ROUTE_FILE,
        ROUTE_RECORD_DIR,
        MODULE_DIR,
        RUN_RESULTS_DIR,
      ].sort(),
    );
    // The route file names this run directory, so the route's and the recorder's own records
    // land beside the stamp; upstream's outputs land under results/ at the stamp's path.
    expect(JSON.parse(readFileSync(join(t.runDir, ROUTE_FILE), "utf8")).runDir).toBe(t.runDir);
    expect(existsSync(join(t.runDir, ROUTE_RECORD_DIR, t.runId, "launch.json"))).toBe(true);
    expect(existsSync(join(t.runDir, DECISIONS_DIR, `${t.runId}.jsonl`))).toBe(true);
    expect(readFileSync(join(t.runDir, RUN_RESULTS_DIR, t.stamp.resultTxt), "utf8").trim()).toBe(
      "1.0",
    );
    // On the synthetic checkout both readers find everything; they refuse only the harness pins.
    const c = check(t.runDir);
    expect(c.errors).toEqual([]);
    expect(c.properties.slice(0, 2)).toEqual([
      { id: "agent-acted", pass: true, codes: [] },
      { id: "gate-fired", pass: true, codes: [] },
    ]);
    const scored = c.properties[2];
    expect(scored?.id).toBe("evaluator-scored");
    expect(pinCodesOnly(scored?.codes ?? []), String(scored?.codes)).toBe(true);
    const g = grade(t.runDir, t.runId);
    expect(g).toMatchObject({
      status: "ungradable",
      runId: t.runId,
      arm: "gate-before-done",
      imageDigest: REGISTERED,
      lastAction: "DONE",
    });
    expect(pinCodesOnly(g.codes), String(g.codes)).toBe(true);
    // With the stamp the launcher computes on the pinned checkout, both pass.
    asOnPinnedCheckout(t.runDir);
    const pinned = check(t.runDir);
    expect(pinned.errors).toEqual([]);
    expect(pinned.properties).toEqual([
      { id: "agent-acted", pass: true, codes: [] },
      { id: "gate-fired", pass: true, codes: [] },
      { id: "evaluator-scored", pass: true, codes: [] },
    ]);
    expect(pinned.pass).toBe(true);
    expect(pinned.plumbing).toBe(true);
    expect(pinned.measured?.stepsUsed).toBe(2);
    expect(grade(t.runDir, t.runId)).toMatchObject({
      status: "pass",
      upstreamScore: 1,
      imageDigest: REGISTERED,
      codes: ["UPSTREAM_EVALUATE_PASS"],
    });
  }, 120_000);

  it("a launch without the route flag fails both readers promptly: the patched runner exits before any trial", () => {
    const runner = patchedRunner();
    const t = launch((inv) => {
      const i = inv.args.indexOf("--myco_model_route");
      return runner.run({ ...inv, args: [...inv.args.slice(0, i), ...inv.args.slice(i + 2)] });
    });
    expect(t.exitCode).toBe(2);
    expect(existsSync(join(t.runDir, RUN_RESULTS_DIR))).toBe(false);
    asOnPinnedCheckout(t.runDir);
    const c = check(t.runDir);
    expect(c.pass).toBe(false);
    expect(c.errors).toEqual(expect.arrayContaining(["ROUTE_LAUNCH_MISSING", "NO_TRIAL"]));
    // No desktop was started and no score written: refused, never graded.
    expect(grade(t.runDir, t.runId)).toMatchObject({
      status: "ungradable",
      upstreamScore: null,
      codes: ["IMAGE_DIGEST_MISSING", "HARNESS_IMAGE_NOT_PINNED"],
    });
  });

  it("a stamp anywhere but the run directory's root fails both readers: under results/, or under the old plumbing name", () => {
    for (const elsewhere of [join(RUN_RESULTS_DIR, RUN_STAMP_FILE), "harness-stamp.json"]) {
      const t = launch();
      asOnPinnedCheckout(t.runDir);
      expect(check(t.runDir).pass).toBe(true);
      renameSync(join(t.runDir, RUN_STAMP_FILE), join(t.runDir, elsewhere));
      const c = check(t.runDir);
      expect(c.pass, elsewhere).toBe(false);
      expect(c.errors, elsewhere).toContain("STAMP_MISSING");
      expect(grade(t.runDir, t.runId).codes, elsewhere).toEqual(["RUN_STAMP_MISSING"]);
    }
  }, 120_000);
});
