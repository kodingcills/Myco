/**
 * #1091: the R1 launcher, the R1 grader and the plumbing check use ONE run directory, and the
 * launcher starts the #1072-patched runner the way its patch requires (`--myco_model_route`).
 *
 * End to end, fakes only: a synthetic OSWorld checkout (its files are NOT the pinned ones), and
 * a fake patched runner that holds the launcher's invocation to the patch's own argparse (every
 * `--myco_*` flag the patch adds, read from the committed patch; a missing required flag or an
 * unknown one exits 2, as argparse does), imports every module the patch imports at the top of
 * the runner, read from the patch, from the run's staged module directory (#1097 F2; a module
 * the launch did not stage exits 1, as the real runner fails at import), and then does what the
 * patched runner does with the flags: the fleet provider's ledger line, and one episode of the REAL route built from the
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
 *  - a missing route flag or a stamp at another path fails both, promptly;
 *  - a launch that stages one of the operator command's modules fewer fails at import (F2);
 *  - the stamp records the route file's SHA-256, and a route file edited, replaced or removed
 *    after launch, or a stamp without that digest, fails both readers (#1103 F3).
 * The fakes live in upstream-r1-launch-fakes.ts, shared with the operator command's test.
 */
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { R1_ROUTE_MODULES } from "../../scripts/r1-launch.ts";
import { sha256Hex } from "../../src/benchmark/upstream/import.ts";
import {
  LaunchError,
  launchR1Trial,
  MODULE_DIR,
  type R1TrialLaunch,
  type RunnerInvocation,
} from "../../src/benchmark/upstream/launch.ts";
import {
  DECISIONS_DIR,
  MANIFEST_FILE,
  META_FILE,
  ROUTE_FILE,
  ROUTE_RECORD_DIR,
} from "../../src/benchmark/upstream/plumbing.ts";
import { R1_BUDGET_CAP, R1_FINAL_BUDGET } from "../../src/benchmark/upstream/prereg.ts";
import {
  DESKTOP_LEDGER_FILE,
  DESKTOP_LEDGER_SCHEMA,
  gradeR1Run,
  RUN_RESULTS_DIR,
  RUN_STAMP_FILE,
  type RunStamp,
  runStampSha256,
} from "../../src/benchmark/upstream/r1-grade.ts";
import {
  asOnPinnedCheckout,
  check,
  fakeCheckout,
  IMAGE_REF,
  MODEL,
  PATCH_FLAGS,
  PATCH_IMPORTS,
  patchedRunner,
  pinCodesOnly,
  REGISTERED,
  ROOT,
  TASK,
} from "./upstream-r1-launch-fakes.ts";

let work: string | undefined;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "myco-r1-launch-e2e-"));
});
afterAll(() => {
  if (work !== undefined) rmSync(work, { recursive: true, force: true });
});
function workDir(): string {
  if (work === undefined) throw new Error("work dir not initialized");
  return work;
}
let n = 0;

/** The modules the patched runner imports beyond the launcher's own (the operator command's list). */
const ROUTE_MODULES = R1_ROUTE_MODULES.map((rel) => join(ROOT, rel));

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
  const root = workDir();
  const base = join(root, `trial-${n++}`);
  const results = join(base, "results-root");
  const runner = patchedRunner(root);
  const out = launchR1Trial(launchOpts(fakeCheckout(root), results), run ?? runner.run, {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  });
  return {
    ...out,
    calls: runner.calls,
    importFailures: runner.importFailures,
    resultsRoot: results,
  };
}

const grade = (runDir: string, runId: string) =>
  gradeR1Run(runDir, {
    runId,
    taskId: TASK,
    registeredImageDigest: REGISTERED,
  });
describe("#1097 F2: the fake runner imports what the committed patch imports at the top of the runner", () => {
  it("reads the patch's top-level import statements, including profile capture", () => {
    expect(PATCH_IMPORTS).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^from myco_claude_code_agent import ClaudeCodeAgent /),
        expect.stringMatching(/^from myco_done_gate import /),
        expect.stringMatching(/^from myco_profile_capture import GuestProfile /),
        expect.stringMatching(/^from hf_asset_pin import /),
      ]),
    );
  });

  it("a launch that stages one module fewer fails at import, before any trial, as the real runner would", () => {
    const root = workDir();
    for (const dropped of ROUTE_MODULES) {
      const base = join(root, `trial-${n++}`);
      const results = join(base, "results-root");
      const runner = patchedRunner(root);
      const t = launchR1Trial(
        {
          ...launchOpts(fakeCheckout(root), results),
          extraModules: ROUTE_MODULES.filter((p) => p !== dropped),
        },
        runner.run,
        { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      );
      const name = dropped.split("/").at(-1) as string;
      expect(t.exitCode, name).toBe(1);
      expect(runner.importFailures[0]?.length, name).toBeGreaterThan(0);
      expect(existsSync(join(t.runDir, RUN_RESULTS_DIR)), name).toBe(false);
      asOnPinnedCheckout(t.runDir);
      expect(check(t.runDir).pass, name).toBe(false);
    }
  }, 120_000);
});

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
    const runner = patchedRunner(workDir());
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

describe("#1103 F3: the route file the runner got is bound into the run stamp", () => {
  it("the stamp records the SHA-256 of the route file the launcher wrote; a route file edited, replaced or removed after launch fails both readers", () => {
    const t = launch();
    asOnPinnedCheckout(t.runDir);
    expect(check(t.runDir).pass).toBe(true);
    const routeFile = join(t.runDir, ROUTE_FILE);
    const original = readFileSync(routeFile);
    expect(t.stamp.routeSha256).toBe(sha256Hex(original));
    const stamped = JSON.parse(readFileSync(join(t.runDir, RUN_STAMP_FILE), "utf8"));
    expect(stamped.routeSha256).toBe(sha256Hex(original));
    // Edited after launch: a larger step budget, the same run directory and model.
    const edited = JSON.parse(original.toString("utf8"));
    edited.stepBudget = 50;
    for (const [what, content] of [
      ["edited", `${JSON.stringify(edited, null, 2)}\n`],
      ["one byte added", `${original.toString("utf8")} `],
    ] as const) {
      writeFileSync(routeFile, content);
      const c = check(t.runDir);
      expect(c.pass, what).toBe(false);
      expect(c.properties[2]?.codes, what).toEqual(["ROUTE_FILE_MODIFIED"]);
      expect(grade(t.runDir, t.runId), what).toMatchObject({
        status: "ungradable",
        upstreamScore: null,
        codes: ["ROUTE_FILE_MODIFIED"],
      });
    }
    rmSync(routeFile);
    expect(check(t.runDir).properties[2]?.codes).toEqual(["ROUTE_FILE_MISSING"]);
    expect(grade(t.runDir, t.runId).codes).toEqual(["ROUTE_FILE_MISSING"]);
    // Restored to the launcher's bytes, both pass again.
    writeFileSync(routeFile, original);
    expect(check(t.runDir).pass).toBe(true);
    expect(grade(t.runDir, t.runId).status).toBe("pass");
  }, 120_000);

  it.each([
    ["symlink", symlinkSync],
    ["hard link", linkSync],
    ["directory", (_original: string, routeFile: string) => mkdirSync(routeFile)],
  ] as const)(
    "refuses a %s in place of the route file in both readers",
    (_kind, replace) => {
      // The launcher writes the route and stamp. Stub only the runner's score and desktop ledger.
      const t = launch(() => 0);
      const result = join(t.runDir, RUN_RESULTS_DIR, t.stamp.resultTxt);
      mkdirSync(dirname(result), { recursive: true });
      writeFileSync(result, "1.0\n");
      writeFileSync(
        join(t.runDir, DESKTOP_LEDGER_FILE),
        `${JSON.stringify({ schema: DESKTOP_LEDGER_SCHEMA, imageDigest: REGISTERED, runStamp: t.stamp.sha256 })}\n`,
      );
      asOnPinnedCheckout(t.runDir);
      expect(check(t.runDir).properties[2]?.pass).toBe(true);
      expect(grade(t.runDir, t.runId).status).toBe("pass");

      const routeFile = join(t.runDir, ROUTE_FILE);
      const original = join(t.runDir, "original-route.json");
      renameSync(routeFile, original);
      replace(original, routeFile);

      const c = check(t.runDir);
      const g = grade(t.runDir, t.runId);
      expect([c.properties[2]?.pass, g.status]).toEqual([false, "ungradable"]);
      expect(c.properties[2]?.codes).toEqual(["ROUTE_FILE_INVALID"]);
      expect(g).toMatchObject({ upstreamScore: null, codes: ["ROUTE_FILE_INVALID"] });
    },
    120_000,
  );

  it("a stamp without the route digest (or with a malformed one) is refused by both readers, even re-signed", () => {
    const t = launch();
    asOnPinnedCheckout(t.runDir);
    const p = join(t.runDir, RUN_STAMP_FILE);
    const s = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    for (const routeSha256 of [undefined, "", "A".repeat(64), 7]) {
      const { sha256: _old, routeSha256: _route, ...rest } = s;
      const unsigned = routeSha256 === undefined ? rest : { ...rest, routeSha256 };
      writeFileSync(
        p,
        JSON.stringify({ ...unsigned, sha256: runStampSha256(unsigned as never) }, null, 2),
      );
      const label = String(routeSha256);
      expect(grade(t.runDir, t.runId).codes, label).toEqual(["RUN_STAMP_NO_ROUTE"]);
      expect(check(t.runDir).properties[2]?.codes, label).toEqual(["RUN_STAMP_NO_ROUTE"]);
    }
  }, 120_000);
});

describe("#1148: an evidence launch runs on exactly the pre-registered final cap (v4: 32 steps, 100 s)", () => {
  /** Launch with `over`; the code a refusal carries, or LAUNCHED with the run's route file. */
  const attempt = (over: Partial<R1TrialLaunch>) => {
    const root = workDir();
    const results = join(root, `budget-${n++}`, "results-root");
    const opts = { ...launchOpts(fakeCheckout(root), results), ...over };
    const started: RunnerInvocation[] = [];
    try {
      const out = launchR1Trial(opts, (inv) => started.push(inv) && 0, { PATH: "/usr/bin" });
      return {
        code: "LAUNCHED",
        started: started.length,
        route: JSON.parse(readFileSync(join(out.runDir, ROUTE_FILE), "utf8")),
        stamp: JSON.parse(readFileSync(join(out.runDir, RUN_STAMP_FILE), "utf8")),
      };
    } catch (e) {
      if (!(e instanceof LaunchError)) throw e;
      expect(existsSync(results), e.message).toBe(false);
      return { code: e.message, started: started.length, route: null, stamp: null };
    }
  };
  const claudeAt = (base: string) => join(base, "bin", "claude");
  const evidence = (maxSteps: number, taskTimeoutS: number, arm = "no-gate") =>
    attempt({
      plumbing: false,
      arm,
      maxSteps,
      route: { claudeCommand: claudeAt(workDir()), turnTimeoutS: 20, taskTimeoutS },
    });

  it("refuses a non-plumbing --max-steps or --task-timeout other than 32 and 100, before anything is written or started", () => {
    expect(R1_FINAL_BUDGET).toEqual({ maxSteps: 32, taskWallClockS: 100 });
    expect(evidence(50, 100)).toMatchObject({ code: "MAX_STEPS_NOT_PREREGISTERED", started: 0 });
    expect(evidence(31, 100)).toMatchObject({ code: "MAX_STEPS_NOT_PREREGISTERED", started: 0 });
    expect(evidence(32, 1800)).toMatchObject({
      code: "TASK_TIMEOUT_NOT_PREREGISTERED",
      started: 0,
    });
    expect(evidence(32, 101)).toMatchObject({
      code: "TASK_TIMEOUT_NOT_PREREGISTERED",
      started: 0,
    });
    // An omitted --task-timeout takes the route's default, the 1800 s outer cap: refused too.
    expect(
      attempt({
        plumbing: false,
        arm: "no-gate",
        maxSteps: 32,
        route: { claudeCommand: claudeAt(workDir()), turnTimeoutS: 20 },
      }),
    ).toMatchObject({ code: "TASK_TIMEOUT_NOT_PREREGISTERED", started: 0 });
  });

  it.each(["no-gate", "gate-before-done", "self-check"])(
    "launches arm %s at 32 steps and 100 s, and the route file records that budget",
    (arm) => {
      expect(evidence(32, 100, arm)).toMatchObject({
        code: "LAUNCHED",
        started: 1,
        route: { stepBudget: 32, taskTimeoutS: 100 },
      });
    },
  );

  it("defaults an omitted evidence turn timeout to 100 s and refuses a longer explicit timeout", () => {
    const opts = { plumbing: false, arm: "no-gate", maxSteps: 32 };
    const route = { claudeCommand: claudeAt(workDir()), taskTimeoutS: 100 };
    expect(attempt({ ...opts, route })).toMatchObject({
      code: "LAUNCHED",
      started: 1,
      route: { stepBudget: 32, taskTimeoutS: 100, turnTimeoutS: 100 },
      // Lead ruling 2026-12-06: the run record logs the effective value and that it was defaulted.
      stamp: { turnTimeout: { seconds: 100, source: "defaulted" } },
    });
    expect(attempt({ ...opts, route: { ...route, turnTimeoutS: 101 } })).toMatchObject({
      code: "MODEL_ROUTE_INVALID",
      started: 0,
    });
  });

  it("the run stamp records the effective turn timeout and whether it was passed or defaulted, inside the stamp's digest", () => {
    const opts = { plumbing: false, arm: "no-gate", maxSteps: 32 };
    const route = { claudeCommand: claudeAt(workDir()), taskTimeoutS: 100 };
    const explicit = attempt({ ...opts, route: { ...route, turnTimeoutS: 60 } });
    expect(explicit).toMatchObject({
      code: "LAUNCHED",
      route: { turnTimeoutS: 60 },
      stamp: { turnTimeout: { seconds: 60, source: "explicit" } },
    });
    // An explicit 100 is still explicit: the source is what the launch passed, not the value.
    expect(attempt({ ...opts, route: { ...route, turnTimeoutS: 100 } })).toMatchObject({
      stamp: { turnTimeout: { seconds: 100, source: "explicit" } },
    });
    // The value always equals the route file the stamp binds, and the field is under the digest.
    const stamp = explicit.stamp as RunStamp;
    expect(stamp.turnTimeout?.seconds).toBe(explicit.route.turnTimeoutS);
    expect(stamp.sha256).toBe(runStampSha256(stamp));
    const edited = { ...stamp, turnTimeout: { seconds: 60, source: "defaulted" as const } };
    expect(runStampSha256(edited)).not.toBe(stamp.sha256);
  });

  it("--plumbing keeps its own limits: 50 steps and 1800 s still launch", () => {
    expect(R1_BUDGET_CAP).toEqual({ maxSteps: 50, taskWallClockS: 1800 });
    expect(
      attempt({
        plumbing: true,
        maxSteps: 50,
        route: { claudeCommand: claudeAt(workDir()), taskTimeoutS: 1800 },
      }),
    ).toMatchObject({
      code: "LAUNCHED",
      started: 1,
      route: { stepBudget: 50, taskTimeoutS: 1800, turnTimeoutS: 900 },
      stamp: { turnTimeout: { seconds: 900, source: "defaulted" } },
    });
  });
});
