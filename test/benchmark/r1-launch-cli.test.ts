/**
 * #1097: the R1 operator command (scripts/r1-launch.ts) only parses its options and calls the
 * R1 launcher (`launchR1Trial`). End to end on the launcher e2e test's fakes (a synthetic
 * OSWorld checkout and a fake patched runner held to the committed patch's argparse and
 * top-level imports, running the REAL route and DONE hook). No model, no network, no VM, no
 * container, no paid API. PLUMBING, NOT EVIDENCE: every row here is synthetic.
 *
 * Claims proved:
 *  - the plumbing trial's command line (pinned task, `myco-fleet`, arm `gate-before-done`,
 *    `--plumbing`) produces one run directory, `<results root>/<run prefix>-<task>`, that
 *    `scripts/osworld-plumbing.ts check` and `gradeR1Run` both pass (with the stamp the launcher
 *    computes on the pinned checkout), and starts the runner exactly once;
 *  - the argv that reaches the runner is the one the committed patch's argparse defines, with
 *    the run's own route file, and the route options, the plumbing flag, the task, the arm and
 *    the gate command reach the launcher unchanged;
 *  - the staged extra modules are exactly the committed list, and the runner can import every
 *    module the patch imports from them;
 *  - a launch the launcher refuses exits 2 with the launcher's own code and creates no run
 *    directory; a usage error exits 2 and starts nothing.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runOsworldPlumbingCli } from "../../scripts/osworld-plumbing.ts";
import {
  parseR1LaunchArgs,
  R1_ROUTE_MODULES,
  REPO_ROOT,
  runnerKillGraceS,
  runR1LaunchCli,
  spawnRunner,
} from "../../scripts/r1-launch.ts";
import { sha256Hex } from "../../src/benchmark/upstream/import.ts";
import {
  LaunchError,
  launchR1Trial,
  RUNNER_TIMED_OUT_EXIT,
  type RunnerInvocation,
} from "../../src/benchmark/upstream/launch.ts";
import { MYCO_FLEET, OSWORLD_ROUTE_MODULES } from "../../src/benchmark/upstream/pins.ts";
import { MANIFEST_FILE, ROUTE_FILE } from "../../src/benchmark/upstream/plumbing.ts";
import {
  DONE_HOOK,
  gradeR1Run,
  ROUTE_MODULES,
  RUN_RESULTS_DIR,
  STAGED_MODULES,
} from "../../src/benchmark/upstream/r1-grade.ts";
import { socketTempDir } from "../helpers/tmp.ts";
import { DONE_HOOK_NAME, DONE_HOOK_REL, EXTRA_MODULE_PINS } from "./upstream-fixture.ts";
import {
  asOnPinnedCheckout,
  check,
  fakeCheckout,
  IMAGE_REF,
  MODEL,
  PATCH_FLAGS,
  PATCH_IMPORTS,
  patchedArgparse,
  patchedRunner,
  patchImportFailures,
  REGISTERED,
  ROOT,
  TASK,
} from "./upstream-r1-launch-fakes.ts";

let work: string | undefined;
beforeAll(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "myco-r1-launch-cli-")));
});
afterAll(() => {
  if (work !== undefined) rmSync(work, { recursive: true, force: true });
});
function workDir(): string {
  if (work === undefined) throw new Error("work dir not initialized");
  return work;
}
let n = 0;

const GATE_CMD = "myco-gate {taskId} {runId}";
const ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
const MODULE_DIGESTS = Object.fromEntries(
  R1_ROUTE_MODULES.map((rel) => [basename(rel), sha256Hex(readFileSync(join(ROOT, rel)))]),
);

/** A fresh trial location: the synthetic checkout, the results root and the claude path. */
function trial() {
  const root = workDir();
  const base = join(root, `trial-${n++}`);
  return {
    osworld: fakeCheckout(root),
    results: join(base, "results-root"),
    claude: join(base, "bin", "claude"),
  };
}

/** The plumbing trial's command line, with options replaced or dropped (`null`). */
function argv(t: ReturnType<typeof trial>, change: Record<string, string | null> = {}): string[] {
  const opts: Record<string, string | null> = {
    "--osworld": t.osworld,
    "--results-root": t.results,
    "--run-prefix": "plumb",
    "--task": TASK,
    "--arm": "gate-before-done",
    "--provider": MYCO_FLEET.provider,
    "--model": MODEL,
    "--max-steps": "15",
    "--image": IMAGE_REF,
    "--claude": t.claude,
    "--turn-timeout": "20",
    "--gate-cmd": GATE_CMD,
    ...change,
  };
  const out: string[] = [];
  for (const [k, v] of Object.entries(opts)) if (v !== null) out.push(k, v);
  return [...out, "--plumbing"];
}

function cli(args: readonly string[], run?: (inv: RunnerInvocation) => number) {
  const runner = patchedRunner(workDir());
  const calls: RunnerInvocation[] = [];
  let text = "";
  const code = runR1LaunchCli(
    args,
    (s) => {
      text += s;
    },
    (inv) => {
      calls.push(inv);
      return (run ?? runner.run)(inv);
    },
    ENV,
  );
  return { code, text, calls, importFailures: runner.importFailures };
}

const runDirOf = (t: ReturnType<typeof trial>) => join(t.results, `plumb-${TASK}`);

function executable(t: ReturnType<typeof trial>, args: string[]) {
  const fakeDir = mkdtempSync(join(workDir(), "process-"));
  const python = join(fakeDir, "fake-python");
  const fake = join(ROOT, "test/benchmark/r1-launch-fake-process.ts");
  const tsx = join(ROOT, "node_modules/tsx/dist/cli.mjs");
  writeFileSync(
    python,
    '#!/bin/sh\nexec "$MYCO_TEST_NODE" "$MYCO_TEST_TSX" "$MYCO_TEST_FAKE" "$@"\n',
    {
      mode: 0o700,
    },
  );
  const child = spawnSync(
    process.execPath,
    [tsx, join(ROOT, "scripts/r1-launch.ts"), "--python", python, ...args],
    {
      cwd: t.osworld,
      env: {
        ...ENV,
        MYCO_TEST_NODE: process.execPath,
        MYCO_TEST_TSX: tsx,
        MYCO_TEST_FAKE: fake,
        MYCO_TEST_RUNNER_DIR: fakeDir,
        MYCO_TEST_SOCKET_TMP: socketTempDir("mrs-"),
      },
      encoding: "utf8",
      timeout: 90_000,
    },
  );
  if (child.error) throw child.error;
  return { ...child, marker: join(fakeDir, "invocations.jsonl") };
}

describe("r1-launch executable", () => {
  it("launches the fake runner process once with the route and completes the DONE seam", () => {
    const t = trial();
    const r = executable(t, argv(t));
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("runner exit 0");
    const calls = readFileSync(r.marker, "utf8").trim().split("\n");
    expect(calls).toHaveLength(1);
    const args = JSON.parse(calls[0] as string) as string[];
    expect(patchedArgparse(args.slice(2))?.get("--myco_model_route")).toBe(
      join(runDirOf(t), ROUTE_FILE),
    );
    expect(existsSync(join(runDirOf(t), RUN_RESULTS_DIR))).toBe(true);
  }, 120_000);

  it.each(["--plumbing", "--unknown", "", undefined])(
    "refuses a missing gate command followed by %s before staging or spawning",
    (next) => {
      const t = trial();
      const args = argv(t, { "--gate-cmd": null }).slice(0, -1);
      const r = executable(t, [...args, "--gate-cmd", ...(next === undefined ? [] : [next])]);
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stdout).toMatch(/^usage: r1-launch\.ts /);
      expect(existsSync(t.results)).toBe(false);
      expect(existsSync(r.marker)).toBe(false);
    },
  );
});

describe("#1097: the plumbing trial's command line", () => {
  it("produces one run directory that the plumbing check and gradeR1Run both pass, and starts the runner once", () => {
    const t = trial();
    const r = cli(argv(t));
    expect(r.code, r.text).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.importFailures).toEqual([[]]);
    const runDir = runDirOf(t);
    expect(r.text).toContain(`run dir ${runDir}\n`);
    expect(r.text).toContain(`LAUNCHED: run plumb-${TASK}, arm gate-before-done, task ${TASK}`);
    expect(r.text).toContain("runner exit 0");
    // Only the launcher's own results root holds anything: the one run directory.
    expect(readdirSync(t.results)).toEqual([`plumb-${TASK}`]);
    // With the stamp the launcher computes on the pinned checkout, both readers pass.
    asOnPinnedCheckout(runDir);
    const c = check(runDir);
    expect(c.errors).toEqual([]);
    expect(c.pass).toBe(true);
    let out = "";
    expect(
      runOsworldPlumbingCli(["check", "--run-dir", runDir], (s) => (out += s)),
      out,
    ).toBe(0);
    expect(
      gradeR1Run(runDir, {
        runId: `plumb-${TASK}`,
        taskId: TASK,
        registeredImageDigest: REGISTERED,
      }),
    ).toMatchObject({ status: "pass", upstreamScore: 1, codes: ["UPSTREAM_EVALUATE_PASS"] });
  }, 120_000);

  it("its argv reaches the runner exactly as the committed patch's argparse defines, with the run's own route file", () => {
    const t = trial();
    const r = cli(argv(t, { "--task-timeout": "600" }));
    expect(r.code, r.text).toBe(0);
    const args = r.calls[0]?.args as readonly string[];
    const flags = patchedArgparse(args.slice(2));
    expect(flags).not.toBeNull();
    const runDir = runDirOf(t);
    const passed = args.filter((a) => a.startsWith("--myco_"));
    for (const f of PATCH_FLAGS.filter((x) => x.required)) expect(passed, f.flag).toContain(f.flag);
    for (const a of passed) expect(PATCH_FLAGS.map((f) => f.flag)).toContain(a);
    expect(flags?.get("--myco_model_route")).toBe(join(runDir, ROUTE_FILE));
    expect(flags?.get("--myco_arm")).toBe("gate-before-done");
    expect(flags?.get("--myco_run_prefix")).toBe("plumb");
    expect(flags?.get("--myco_gate_cmd")).toBe(GATE_CMD);
    expect(flags?.get("--provider_name")).toBe(MYCO_FLEET.provider);
    expect(flags?.get("--specific_task_id")).toBe(TASK);
    expect(flags?.get("--model")).toBe(MODEL);
    expect(flags?.get("--max_steps")).toBe("15");
    expect(flags?.get("--result_dir")).toBe(join(runDir, RUN_RESULTS_DIR));
    // The route options reach the route file unchanged; the plumbing flag wrote the plan files.
    const route = JSON.parse(readFileSync(join(runDir, ROUTE_FILE), "utf8"));
    expect(route).toMatchObject({
      runDir,
      claudeCommand: t.claude,
      turnTimeoutS: 20,
      taskTimeoutS: 600,
    });
    expect(JSON.parse(readFileSync(join(runDir, MANIFEST_FILE), "utf8")).plumbing).toBe(true);
  }, 120_000);

  it("the launch it hands the launcher is the options, unchanged, with the committed module list", () => {
    const t = trial();
    expect(parseR1LaunchArgs(argv(t, { "--task-timeout": "600" }))).toEqual({
      osworldDir: t.osworld,
      repoRoot: REPO_ROOT,
      resultsRoot: t.results,
      runPrefix: "plumb",
      taskId: TASK,
      arm: "gate-before-done",
      model: MODEL,
      maxSteps: 15,
      imageRef: IMAGE_REF,
      gateCmd: GATE_CMD,
      extraModules: R1_ROUTE_MODULES.map((rel) => join(REPO_ROOT, rel)),
      route: { claudeCommand: t.claude, turnTimeoutS: 20, taskTimeoutS: 600 },
      plumbing: true,
    });
    const noPlumbing = argv(t).filter((a) => a !== "--plumbing");
    expect(parseR1LaunchArgs(noPlumbing)?.plumbing).toBe(false);
    // #1198 round 2: the runner digest the driver resolved goes to the launcher unchanged.
    const digest = `sha256:${"7".repeat(64)}`;
    expect(parseR1LaunchArgs(argv(t, { "--runner-image-digest": digest }))?.runnerImageDigest).toBe(
      digest,
    );
    expect(parseR1LaunchArgs(argv(t))).not.toHaveProperty("runnerImageDigest");
    // R2 G4: --run-dir-premade (once) reaches the launcher; absent, nothing is added.
    expect(parseR1LaunchArgs(argv(t))).not.toHaveProperty("runDirPremade");
    expect(parseR1LaunchArgs([...argv(t), "--run-dir-premade"])?.runDirPremade).toBe(true);
    expect(parseR1LaunchArgs([...argv(t), "--run-dir-premade", "--run-dir-premade"])).toBeNull();
  });
});

describe("#1097: the staged modules are one committed list", () => {
  it("names the DONE hook and the route's modules (gate-hook.md), each a file in this checkout", () => {
    expect([...R1_ROUTE_MODULES].sort()).toEqual(
      [
        "src/gate-hooks/osworld/myco_done_gate.py",
        "src/osworld-route/myco_claude_code_agent.py",
        "src/osworld-route/myco_document_capture.py",
        "src/osworld-route/myco_document_targets.py",
        "src/osworld-route/myco_impress_setup.py",
        "src/osworld-route/myco_osworld_shim.py",
        "src/osworld-route/myco_profile_capture.py",
        "src/osworld-route/myco_run_record.py",
      ].sort(),
    );
    for (const rel of R1_ROUTE_MODULES) expect(existsSync(join(REPO_ROOT, rel)), rel).toBe(true);
  });

  it("#1103: that list is exactly the pinned route and capture modules and the DONE hook, so every one it stages is held to a pin", () => {
    expect([...R1_ROUTE_MODULES].sort()).toEqual(
      [...Object.keys(OSWORLD_ROUTE_MODULES), DONE_HOOK_REL].sort(),
    );
    for (const [name, digest] of Object.entries(MODULE_DIGESTS))
      expect(EXTRA_MODULE_PINS[name]?.sha256, name).toBe(digest);
    // The hook, pinned by digest only (`DONE_HOOK`), is the one further module.
    expect(MODULE_DIGESTS[DONE_HOOK_NAME]).toBe(DONE_HOOK.sha256);
    expect(Object.hasOwn(ROUTE_MODULES, DONE_HOOK_NAME)).toBe(false);
  });

  it("the run stamp stages exactly the launcher's pinned modules and that list, and the runner imports every module the patch imports from them", () => {
    const t = trial();
    const r = cli(argv(t));
    expect(r.code, r.text).toBe(0);
    const stamp = JSON.parse(readFileSync(join(runDirOf(t), "myco-run-stamp.json"), "utf8"));
    expect(Object.keys(stamp.imports.staged).sort()).toEqual(
      [...Object.keys(STAGED_MODULES), ...R1_ROUTE_MODULES.map((p) => basename(p))].sort(),
    );
    for (const [name, digest] of Object.entries(MODULE_DIGESTS))
      expect(stamp.imports.staged[name], name).toBe(digest);
    expect(PATCH_IMPORTS.length).toBeGreaterThan(0);
    expect(r.importFailures).toEqual([[]]);
    const moduleDir = r.calls[0]?.env.PYTHONPATH?.split(":")[0];
    expect(moduleDir).toBeDefined();
    const missingExport = "from myco_claude_code_agent import NoSuchExport as MycoClaudeCodeAgent";
    expect(patchImportFailures(moduleDir as string, [missingExport])).toEqual([missingExport]);
  }, 120_000);
});

describe("#1097: refusals are the launcher's own codes", () => {
  const cases: [string, Record<string, string | null>, string][] = [
    [
      "an invalid route (a relative claude path)",
      { "--claude": "bin/claude" },
      "PLUMBING_PLAN_REFUSED",
    ],
    ["a non-gated plumbing arm", { "--arm": "no-gate" }, "PLUMBING_ARM_NOT_GATED"],
    ["an unpinned task", { "--task": "other-task" }, "PLUMBING_PLAN_REFUSED"],
    ["an unregistered arm", { "--arm": "best-of-3" }, "ARM_NOT_REGISTERED"],
    [
      "an image not pinned by digest",
      { "--image": "myco-osworld-desktop:latest" },
      "IMAGE_NOT_DIGEST_PINNED",
    ],
    ["a step budget that is not a number", { "--max-steps": "many" }, "MAX_STEPS_INVALID"],
  ];
  for (const [what, change, code] of cases) {
    it(`${what}: exit 2, REFUSED: ${code}, no run directory, nothing started`, () => {
      const t = trial();
      const args = argv(t, change);
      const r = cli(args);
      expect(r.code).toBe(2);
      expect(r.text).toBe(`REFUSED: ${code}\n`);
      expect(r.calls).toEqual([]);
      expect(existsSync(t.results)).toBe(false);
      // The code is the launcher's own for the same launch.
      const opts = parseR1LaunchArgs(args);
      expect(opts).not.toBeNull();
      expect(() => launchR1Trial(opts as NonNullable<typeof opts>, () => 0, ENV)).toThrow(
        new LaunchError(code),
      );
    });
  }

  it("an invalid route without --plumbing: MODEL_ROUTE_INVALID, no run directory", () => {
    const t = trial();
    const r = cli(argv(t, { "--claude": "bin/claude" }).filter((a) => a !== "--plumbing"));
    expect(r.code).toBe(2);
    expect(r.text).toBe("REFUSED: MODEL_ROUTE_INVALID\n");
    expect(r.calls).toEqual([]);
    expect(existsSync(t.results)).toBe(false);
  });

  it("a runner that exits non-zero: exit 1", () => {
    const t = trial();
    const r = cli(argv(t), () => 3);
    expect(r.code).toBe(1);
    expect(r.text).toContain("runner exit 3");
    expect(r.text).not.toContain("RUNNER_TIMED_OUT");
  });

  it("#1122: a runner stopped at the trial's bound: exit 1 and RUNNER_TIMED_OUT, a harness fault", () => {
    const t = trial();
    const r = cli(argv(t), () => RUNNER_TIMED_OUT_EXIT);
    expect(r.code).toBe(1);
    expect(r.text).toContain(`runner exit ${RUNNER_TIMED_OUT_EXIT}\n  RUNNER_TIMED_OUT: `);
  });
});

describe("#1122: the real runner start is bounded", () => {
  const inv = (command: string, args: string[], timeoutS: number): RunnerInvocation => ({
    command,
    args,
    cwd: tmpdir(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    timeoutS,
  });

  it("a runner still running at timeoutS is stopped (SIGTERM) and reported as RUNNER_TIMED_OUT_EXIT", () => {
    const t0 = Date.now();
    // Shorter than the test's own timeout, so an unbounded start fails by assertion (exit 0).
    expect(spawnRunner(inv("sleep", ["3"], 0.5))).toBe(RUNNER_TIMED_OUT_EXIT);
    expect(Date.now() - t0).toBeLessThan(2_500);
  });

  it("a runner that ends within its bound keeps its own exit code", () => {
    expect(spawnRunner(inv("sh", ["-c", "exit 3"], 30))).toBe(3);
    expect(spawnRunner(inv("true", [], 30))).toBe(0);
  });

  it("round 2, B3: the bound is hard: a runner that ignores SIGTERM is killed (SIGKILL, with its process group) a short grace after the bound, and reported as RUNNER_TIMED_OUT_EXIT", () => {
    const dir = mkdtempSync(join(tmpdir(), "r1-bound-"));
    const t0 = Date.now();
    // The child sleep inherits the ignored SIGTERM, so only the group's SIGKILL ends either.
    const code = spawnRunner(
      inv("sh", ["-c", `trap '' TERM; sleep 8 & echo $! > ${dir}/sleep.pid; wait; sleep 8`], 0.5),
    );
    const elapsed = Date.now() - t0;
    expect(code).toBe(RUNNER_TIMED_OUT_EXIT);
    // 0.5 s bound plus the 1 s grace, not the 8 s the runner would take.
    expect(elapsed).toBeLessThan(3_000);
    expect(elapsed).toBeGreaterThanOrEqual(1_400);
    // Its background child went with it (the whole group was killed).
    const pid = Number(readFileSync(join(dir, "sleep.pid"), "utf8"));
    expect(pid).toBeGreaterThan(0);
    // Gone, or a zombie its new parent has not reaped yet: it no longer runs.
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    expect(state.stdout.trim().replace(/^Z.*/, "")).toBe("");
  }, 20_000);

  it("round 2, B4: a runner stopped at the bound that then exits 0 by itself (as OSWorld's SIGTERM handler does) is still reported as RUNNER_TIMED_OUT_EXIT, never its own exit code", () => {
    const dir = mkdtempSync(join(tmpdir(), "r1-bound-"));
    const t0 = Date.now();
    const code = spawnRunner(
      inv("sh", ["-c", `trap 'echo stopped > ${dir}/marker; exit 0' TERM; sleep 8 & wait`], 0.5),
    );
    const elapsed = Date.now() - t0;
    expect(code).toBe(RUNNER_TIMED_OUT_EXIT);
    // It really ran its own handler and exited 0 at the SIGTERM, before any SIGKILL.
    expect(readFileSync(join(dir, "marker"), "utf8")).toBe("stopped\n");
    expect(elapsed).toBeLessThan(1_400);
  }, 20_000);

  it("round 2, B3: the grace is a tenth of the bound, at least 1 s and at most 30 s", () => {
    expect(runnerKillGraceS(0.5)).toBe(1);
    expect(runnerKillGraceS(100)).toBe(10);
    expect(runnerKillGraceS(1800 + 1500)).toBe(30);
  });
});

describe("#1097: usage errors start nothing", () => {
  const cases: [string, (t: ReturnType<typeof trial>) => string[]][] = [
    ["a missing required option", (t) => argv(t, { "--image": null })],
    ["an unknown option (a misspelt --plumbing)", (t) => [...argv(t), "--plumbng"]],
    ["a repeated option", (t) => [...argv(t), "--arm", "no-gate"]],
    ["a repeated --plumbing", (t) => [...argv(t), "--plumbing"]],
    ["another provider", (t) => argv(t, { "--provider": "docker" })],
    ["an option without a value", (t) => [...argv(t, { "--python": null }), "--python"]],
  ];
  for (const [what, make] of cases) {
    it(`${what}: exit 2 with the usage line, no run directory`, () => {
      const t = trial();
      const r = cli(make(t));
      expect(r.code).toBe(2);
      expect(r.text).toMatch(/^usage: r1-launch\.ts /);
      expect(r.calls).toEqual([]);
      expect(existsSync(t.results)).toBe(false);
    });
  }
});
