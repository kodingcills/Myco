/**
 * The public-R1 run stamp (#745, #759): the operator launcher computes the harness stamp from
 * the files it runs and writes it into the trial's run directory before the runner starts,
 * bound to the run id and the `result.txt` path; the fleet provider's desktop ledger carries
 * the image digest the container runtime reported; `gradeR1Run` grades a trial only from
 * those, so a hand-edited or copied stamp, a missing digest or a digest other than the
 * pre-registered one is refused.
 *
 * Fakes only: a synthetic OSWorld checkout (its files are NOT the pinned ones), a fake runner
 * that writes what upstream and the provider would, and hand-built run directories carrying a
 * pinned harness. No process, container, model or network. Rows here are synthetic inputs,
 * not results.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/benchmark/upstream/import.ts";
import {
  checkoutImportSurface,
  DESKTOP_LEDGER_ENV,
  IMAGE_ENV,
  LaunchError,
  launchR1Trial,
  MODULE_DIR,
  PYCACHE_DIR,
  probeRunnerHost,
  type R1TrialLaunch,
  RUN_STAMP_ENV,
  RUNNER_TIMED_OUT_EXIT,
  type RunnerInvocation,
  TRIAL_OVERHEAD_S,
} from "../../src/benchmark/upstream/launch.ts";
import {
  MYCO_FLEET,
  OSWORLD_HARNESS,
  OSWORLD_HF_ASSETS,
  OSWORLD_PIN,
  OSWORLD_ROUTE_MODULES,
} from "../../src/benchmark/upstream/pins.ts";
import { ROUTE_FILE } from "../../src/benchmark/upstream/plumbing.ts";
import { R1_FINAL_BUDGET, R1_MODEL } from "../../src/benchmark/upstream/prereg.ts";
import {
  DESKTOP_LEDGER_FILE,
  DESKTOP_LEDGER_SCHEMA,
  DONE_HOOK,
  gradeR1Run,
  IMPORT_LAYOUT,
  importSurfaceSha256,
  R1_RECORDING_UPDATE,
  RECORDING_UPDATE_ENV,
  ROUTE_MODULES,
  RUN_RESULTS_DIR,
  RUN_STAMP_FILE,
  RUN_STAMP_SCHEMA,
  RUNNER_USERNS_SYSCTLS,
  type RunnerHost,
  type RunStamp,
  resultTxtPath,
  runStampSha256,
} from "../../src/benchmark/upstream/r1-grade.ts";
import {
  DONE_HOOK_NAME,
  DONE_HOOK_REL,
  EXTRA_MODULE_PINS,
  pinnedImports,
  pinnedStamp,
} from "./upstream-fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

const REGISTERED = `sha256:${"b".repeat(64)}`;
const OTHER = `sha256:${"c".repeat(64)}`;
const IMAGE_REF = `myco-osworld-desktop@sha256:${"a".repeat(64)}`;
/** The pre-registered R1 model (#1094); the launcher refuses any other. */
const MODEL = R1_MODEL.id;
const CLAUDE = "/opt/claude/bin/claude";

/** A synthetic OSWorld checkout at the pinned commit: every harness file present, NOT pinned bytes. */
function fakeCheckout(): string {
  const d = tmp("r1-launch-osworld-");
  mkdirSync(join(d, ".git"));
  writeFileSync(join(d, ".git", "HEAD"), `${OSWORLD_PIN.commit}\n`);
  for (const rel of Object.keys(OSWORLD_HARNESS.files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), `synthetic ${rel}\n`);
  }
  mkdirSync(join(d, "evaluation_examples"));
  writeFileSync(
    join(d, "evaluation_examples", "test_all.json"),
    // task-4 is filed under two domains: its result.txt path is ambiguous.
    JSON.stringify({
      libreoffice_calc: ["task-1", "task-3", "task-4"],
      libreoffice_writer: ["task-2", "task-4"],
    }),
  );
  return d;
}

/**
 * The extra modules every launch stages: the committed route and capture modules, each held to
 * its pin (`OSWORLD_ROUTE_MODULES`), and the DONE hook at its digest-only pin (#1103).
 */
const HOOK_REL = DONE_HOOK_REL;
const HOOK = join(ROOT, HOOK_REL);
const ROUTE_PATHS = Object.values(EXTRA_MODULE_PINS).map((pin) => join(ROOT, pin.repoPath));
const ROUTE_STAGED = Object.fromEntries(
  Object.entries(EXTRA_MODULE_PINS).map(([name, pin]) => [name, pin.sha256]),
);

const launchOpts = (osworldDir: string, resultsRoot: string, over: Partial<R1TrialLaunch> = {}) =>
  ({
    osworldDir,
    repoRoot: ROOT,
    resultsRoot,
    runPrefix: "r1-a",
    taskId: "task-1",
    arm: "no-gate",
    model: MODEL,
    // v4 (#1148): an evidence launch runs on exactly the final cap, 32 steps and 100 s.
    maxSteps: R1_FINAL_BUDGET.maxSteps,
    imageRef: IMAGE_REF,
    extraModules: ROUTE_PATHS,
    route: {
      claudeCommand: CLAUDE,
      turnTimeoutS: 60,
      taskTimeoutS: R1_FINAL_BUDGET.taskWallClockS,
    },
    ...over,
  }) satisfies R1TrialLaunch;

/** What upstream's runner and the fleet provider would write, from the invocation alone. */
function fakeUpstream(score: string, digests: readonly string[]) {
  const seen: { inv: RunnerInvocation; stampAtStart: string | null }[] = [];
  const run = (inv: RunnerInvocation) => {
    const resultDir = inv.args[inv.args.indexOf("--result_dir") + 1] as string;
    const stampPath = join(dirname(resultDir), RUN_STAMP_FILE);
    seen.push({
      inv,
      stampAtStart: existsSync(stampPath) ? readFileSync(stampPath, "utf8") : null,
    });
    for (const d of digests)
      writeFileSync(
        inv.env[DESKTOP_LEDGER_ENV] as string,
        `${JSON.stringify({ schema: DESKTOP_LEDGER_SCHEMA, container: "c", imageDigest: d, runStamp: inv.env[RUN_STAMP_ENV] })}\n`,
        { flag: "a" },
      );
    const stamp = JSON.parse(readFileSync(stampPath, "utf8")) as RunStamp;
    const result = join(resultDir, stamp.resultTxt);
    mkdirSync(dirname(result), { recursive: true });
    writeFileSync(result, score);
    writeFileSync(join(dirname(result), "traj.jsonl"), '{"action":"DONE"}\n');
    return 0;
  };
  return { run, seen };
}

describe("#1177 (pre-registration v6): the live runner runs with OSWorld's recording updater off", () => {
  it('the runner patch builds the runner\'s DesktopEnv with recording_update="off", explicitly', () => {
    const patch = readFileSync(
      join(ROOT, "src/gate-hooks/osworld/run_multienv_claude.gate.patch"),
      "utf8",
    );
    // The added line sits inside the DesktopEnv(...) call the runner builds, in the patch's
    // own hunk, never as an environment default.
    const call = /\n {9}env = DesktopEnv\(\n([\s\S]*?)\n {9}\)\n/.exec(
      patch.replaceAll(/\n[-+ ]/g, "\n "),
    );
    expect(call).not.toBeNull();
    expect(patch).toContain(
      '\n+            recording_update="off",  # Myco R1 (#1177): the recording updater off, explicitly, as parity ran\n',
    );
    expect(call?.[1]).toContain('recording_update="off"');
    expect(patch).not.toMatch(/OSWORLD_RECORDING_UPDATE/);
    expect(OSWORLD_HARNESS.patchedFiles["scripts/python/run_multienv_claude.py"]).toBe(
      OSWORLD_HARNESS.patchedAgentRunnerSha256,
    );
  });

  it('writes recordingUpdate: "off" in the stamp and OSWORLD_RECORDING_UPDATE=off in the runner\'s environment; the grader accepts that stamp', () => {
    const osw = fakeCheckout();
    const results = tmp("r1-launch-recording-");
    const up = fakeUpstream("1.0\n", [REGISTERED]);
    const out = launchR1Trial(launchOpts(osw, results), up.run, { PATH: "/usr/bin" });
    expect(out.stamp.recordingUpdate).toBe(R1_RECORDING_UPDATE);
    expect(out.stamp.recordingUpdate).toBe("off");
    expect(out.stamp.sha256).toBe(runStampSha256(out.stamp));
    expect(up.seen[0]?.inv.env[RECORDING_UPDATE_ENV]).toBe("off");
    // An operator environment that already says off is accepted and kept off.
    const same = launchR1Trial(
      launchOpts(osw, tmp("r1-launch-recording-same-")),
      fakeUpstream("1.0\n", [REGISTERED]).run,
      { [RECORDING_UPDATE_ENV]: "off" },
    );
    expect(same.stamp.recordingUpdate).toBe("off");
  });

  it("refuses a conflicting OSWORLD_RECORDING_UPDATE before anything starts (RECORDING_UPDATE_MISMATCH)", () => {
    const osw = fakeCheckout();
    for (const mode of ["auto", "check", "", "OFF"]) {
      const results = tmp("r1-launch-recording-bad-");
      const up = fakeUpstream("1.0\n", [REGISTERED]);
      expect(
        () => launchR1Trial(launchOpts(osw, results), up.run, { [RECORDING_UPDATE_ENV]: mode }),
        mode,
      ).toThrow(new LaunchError("RECORDING_UPDATE_MISMATCH"));
      expect(up.seen, mode).toHaveLength(0);
      expect(existsSync(join(results, "r1-a-task-1")), mode).toBe(false);
    }
  });

  it("the grader refuses a stamp without recordingUpdate or with another value, even when re-hashed", () => {
    for (const [edit, code] of [
      [
        (s: Record<string, unknown>) => Reflect.deleteProperty(s, "recordingUpdate"),
        "RUN_STAMP_RECORDING_UPDATE_MISSING",
      ],
      [
        (s: Record<string, unknown>) => Object.assign(s, { recordingUpdate: "auto" }),
        "RUN_STAMP_RECORDING_UPDATE_WRONG",
      ],
      [
        (s: Record<string, unknown>) => Object.assign(s, { recordingUpdate: "check" }),
        "RUN_STAMP_RECORDING_UPDATE_WRONG",
      ],
      [
        (s: Record<string, unknown>) => Object.assign(s, { recordingUpdate: null }),
        "RUN_STAMP_RECORDING_UPDATE_MISSING",
      ],
    ] as const) {
      const r = pinnedRun(tmp("r1-run-recording-"), { digests: [REGISTERED] });
      editStamp(r.runDir, edit, true);
      const g = gradeR1Run(r.runDir, expectFor(r));
      expect(g.status, code).toBe("ungradable");
      expect(g.codes, code).toEqual([code]);
    }
  });
});

describe("#1187: the run stamp records where the runner ran (OS, kernel, user-namespace setting)", () => {
  const LINUX_HOST: RunnerHost = {
    os: "linux",
    kernel: "6.8.0-117-generic",
    arch: "arm64",
    container: true,
    userns: {
      apparmorRestrictUnprivilegedUserns: "0",
      unprivilegedUsernsClone: "1",
      maxUserNamespaces: "15447",
    },
  };

  it("writes the launcher's runner host into the stamp, bound by its digest, and the grader still accepts it", () => {
    const osw = fakeCheckout();
    const results = tmp("r1-launch-host-");
    const up = fakeUpstream("1.0\n", [REGISTERED]);
    const out = launchR1Trial(
      launchOpts(osw, results, {
        runnerHost: () => LINUX_HOST,
        runnerImageDigest: `sha256:${"7".repeat(64)}`,
      }),
      up.run,
      { PATH: "/usr/bin" },
    );
    expect(out.stamp.runnerHost).toEqual(LINUX_HOST);
    expect(out.stamp.sha256).toBe(runStampSha256(out.stamp));
    const onDisk = JSON.parse(readFileSync(join(out.runDir, RUN_STAMP_FILE), "utf8")) as RunStamp;
    expect(onDisk.runnerHost).toEqual(LINUX_HOST);
    // An edit to the recorded host (say, the setting rewritten to 0 after a run at 1) breaks the
    // stamp's digest, so the grader refuses it.
    editStamp(out.runDir, (s: Record<string, unknown>) => {
      (
        s.runnerHost as { userns: Record<string, string> }
      ).userns.apparmorRestrictUnprivilegedUserns = "1";
    });
    const g = gradeR1Run(out.runDir, expectFor({ runId: out.runId, taskId: "task-1" }));
    expect(g.status).toBe("ungradable");
    expect(g.codes).toContain("RUN_STAMP_DIGEST_MISMATCH");
  });

  it("#1198 round 2: writes the resolved runner image digest into the stamp (null without one) and refuses any other shape", () => {
    const osw = fakeCheckout();
    const digest = `sha256:${"7".repeat(64)}`;
    const up = fakeUpstream("1.0\n", [REGISTERED]);
    const host = launchR1Trial(launchOpts(osw, tmp("r1-launch-runner-null-")), up.run, {
      PATH: "/usr/bin",
    });
    expect(host.stamp.runnerImageDigest).toBeNull();
    expect(Object.hasOwn(host.stamp, "runnerImageDigest")).toBe(true);
    const inRunner = launchR1Trial(
      launchOpts(osw, tmp("r1-launch-runner-digest-"), { runnerImageDigest: digest }),
      fakeUpstream("1.0\n", [REGISTERED]).run,
      { PATH: "/usr/bin" },
    );
    expect(inRunner.stamp.runnerImageDigest).toBe(digest);
    expect(inRunner.stamp.sha256).toBe(runStampSha256(inRunner.stamp));
    const onDisk = JSON.parse(
      readFileSync(join(inRunner.runDir, RUN_STAMP_FILE), "utf8"),
    ) as RunStamp;
    expect(onDisk.runnerImageDigest).toBe(digest);
    for (const bad of [
      `127.0.0.1:55097/myco-r1-runner@${digest}`,
      `sha256:${"A".repeat(64)}`,
      "PENDING_REBUILD_FROM_MAIN",
      "",
    ]) {
      const results = tmp("r1-launch-runner-bad-");
      const bup = fakeUpstream("1.0\n", [REGISTERED]);
      expect(
        () => launchR1Trial(launchOpts(osw, results, { runnerImageDigest: bad }), bup.run, {}),
        bad,
      ).toThrow(new LaunchError("RUNNER_IMAGE_DIGEST_INVALID"));
      expect(bup.seen, bad).toHaveLength(0);
    }
  });

  it("#1198 round 3 (B3): a launch in a container without --runner-image-digest is refused before anything starts, so a runner trial never records null", () => {
    const osw = fakeCheckout();
    const inContainer = { ...LINUX_HOST, container: true };
    for (const runnerImageDigest of [undefined, null]) {
      const results = tmp("r1-launch-container-null-");
      const up = fakeUpstream("1.0\n", [REGISTERED]);
      expect(
        () =>
          launchR1Trial(
            launchOpts(osw, results, {
              runnerHost: () => inContainer,
              ...(runnerImageDigest === undefined ? {} : { runnerImageDigest }),
            }),
            up.run,
            {},
          ),
        String(runnerImageDigest),
      ).toThrow(new LaunchError("RUNNER_IMAGE_DIGEST_REQUIRED"));
      expect(up.seen).toHaveLength(0);
      expect(readdirSync(results)).toEqual([]);
    }
    // On the host (no container) a launch without one still runs and records null.
    const onHost = launchR1Trial(
      launchOpts(osw, tmp("r1-launch-host-null-"), {
        runnerHost: () => ({ ...LINUX_HOST, container: false }),
      }),
      fakeUpstream("1.0\n", [REGISTERED]).run,
      { PATH: "/usr/bin" },
    );
    expect(onHost.stamp.runnerImageDigest).toBeNull();
    expect(onHost.stamp.runnerHost?.container).toBe(false);
  });

  it("probeRunnerHost reads the three user-namespace sysctls from /proc/sys, null where a file is missing (macOS), and the container marker", () => {
    const files: Record<string, string> = {
      "kernel/apparmor_restrict_unprivileged_userns": "1\n",
      "user/max_user_namespaces": "15447\n",
    };
    const seen: string[] = [];
    const h = probeRunnerHost(
      (rel) => {
        seen.push(rel);
        return files[rel] ?? null;
      },
      (p) => p === "/.dockerenv",
    );
    expect(seen.sort()).toEqual(Object.values(RUNNER_USERNS_SYSCTLS).sort());
    expect(h.userns).toEqual({
      apparmorRestrictUnprivilegedUserns: "1",
      unprivilegedUsernsClone: null,
      maxUserNamespaces: "15447",
    });
    expect(h.container).toBe(true);
    expect(h.os).toBe(process.platform);
    expect(h.kernel.length).toBeGreaterThan(0);
    const mac = probeRunnerHost(
      () => null,
      () => false,
    );
    expect(mac.userns).toEqual({
      apparmorRestrictUnprivilegedUserns: null,
      unprivilegedUsernsClone: null,
      maxUserNamespaces: null,
    });
    expect(mac.container).toBe(false);
  });

  it("without an injected reader the launcher stamps this process's own host", () => {
    const out = launchR1Trial(
      launchOpts(fakeCheckout(), tmp("r1-launch-host-real-")),
      fakeUpstream("1.0\n", [REGISTERED]).run,
      { PATH: "/usr/bin" },
    );
    expect(out.stamp.runnerHost?.os).toBe(process.platform);
    expect(out.stamp.runnerHost?.arch).toBe(process.arch);
    expect(Object.keys(out.stamp.runnerHost?.userns ?? {}).sort()).toEqual(
      Object.keys(RUNNER_USERNS_SYSCTLS).sort(),
    );
  });
});

describe("the launcher computes the stamp from the files it runs (#745)", () => {
  it("writes the stamp into the trial's run directory before the runner starts, bound to the run id and the result.txt path", () => {
    const osw = fakeCheckout();
    const results = tmp("r1-launch-results-");
    const up = fakeUpstream("1.0\n", [REGISTERED]);
    const out = launchR1Trial(launchOpts(osw, results), up.run, { PATH: "/usr/bin" });
    expect(out.exitCode).toBe(0);
    expect(out.runId).toBe("r1-a-task-1");
    expect(out.runDir).toBe(join(results, "r1-a-task-1"));
    const [call] = up.seen;
    // On disk before the runner started, byte for byte what the launcher returned.
    expect(call?.stampAtStart).not.toBeNull();
    expect(JSON.parse(call?.stampAtStart as string)).toEqual(out.stamp);
    const s = out.stamp;
    expect(s).toMatchObject({
      schema: RUN_STAMP_SCHEMA,
      runId: "r1-a-task-1",
      taskId: "task-1",
      arm: "no-gate",
      resultTxt:
        "claude_computer_use/screenshot/claude-sonnet-5-5/libreoffice_calc/task-1/result.txt",
    });
    expect(s.sha256).toBe(runStampSha256(s));
    // The harness digests are those of the checkout's actual bytes (not the pins), and the
    // fleet digests those of this repository's files; no image digest from configuration.
    for (const rel of Object.keys(OSWORLD_HARNESS.files))
      expect(s.harness.files[rel], rel).toBe(sha256Hex(`synthetic ${rel}\n`));
    expect(s.harness.fleetFiles).toEqual(MYCO_FLEET.files);
    expect(s.harness).toMatchObject({ commit: OSWORLD_PIN.commit, provider: "myco-fleet" });
    expect("imageDigest" in s.harness).toBe(false);
    // The import record: the staged modules' bytes and every module file in the checkout.
    expect(s.imports).toEqual({
      layout: IMPORT_LAYOUT,
      staged: {
        "myco_fleet_provider.py": MYCO_FLEET.files[MYCO_FLEET.adapter],
        "hf_asset_pin.py": OSWORLD_HF_ASSETS.moduleSha256,
        ...ROUTE_STAGED,
      },
      checkout: Object.fromEntries(
        Object.keys(OSWORLD_HARNESS.files).map((rel) => [rel, sha256Hex(`synthetic ${rel}\n`)]),
      ),
    });
  });

  it("runs exactly the files it hashed, one trial per launch, and hands the provider the ledger path and the stamp's digest", () => {
    const osw = fakeCheckout();
    const results = tmp("r1-launch-results-");
    const up = fakeUpstream("1.0\n", [REGISTERED]);
    const out = launchR1Trial(
      launchOpts(osw, results, { arm: "gate-before-done", gateCmd: "gate {taskId} {runId}" }),
      up.run,
      {
        PATH: "/usr/bin",
        // The caller's interpreter variables never reach the runner.
        PYTHONPATH: "/evil",
        PYTHONHOME: "/evil",
        PYTHONSTARTUP: "/evil/x.py",
        PYTHONUSERBASE: "/evil",
      },
    );
    const inv = up.seen[0]?.inv as RunnerInvocation;
    // Safe-path mode: the runner's own directory (scripts/python) is never searched.
    expect(inv.command).toBe("python3");
    expect(inv.args[0]).toBe("-P");
    const runner = inv.args[1] as string;
    expect(runner).toBe(join(osw, OSWORLD_HARNESS.agentRunner));
    expect(sha256Hex(readFileSync(runner))).toBe(
      out.stamp.harness.files[OSWORLD_HARNESS.agentRunner],
    );
    // The search path is the run's fresh module directory, then the checkout: nothing else.
    const moduleDir = join(out.runDir, MODULE_DIR);
    expect(inv.env.PYTHONPATH?.split(":")).toEqual([moduleDir, osw]);
    expect(
      Object.keys(inv.env)
        .filter((k) => k.startsWith("PYTHON"))
        .sort(),
    ).toEqual(["PYTHONPATH", "PYTHONPYCACHEPREFIX", "PYTHONSAFEPATH"]);
    expect(inv.env.PYTHONSAFEPATH).toBe("1");
    expect(inv.env.PYTHONPYCACHEPREFIX).toBe(join(out.runDir, PYCACHE_DIR));
    // The module directory holds exactly the stamped modules, byte for byte: the provider and
    // the HF asset pin the runner imports are the ones stamped (and pinned).
    const stagedOnDisk = Object.fromEntries(
      Object.keys(out.stamp.imports.staged).map((n) => [
        n,
        sha256Hex(readFileSync(join(moduleDir, n))),
      ]),
    );
    expect(stagedOnDisk).toEqual(out.stamp.imports.staged);
    expect(stagedOnDisk["myco_fleet_provider.py"]).toBe(
      out.stamp.harness.fleetFiles[MYCO_FLEET.adapter],
    );
    expect(stagedOnDisk["hf_asset_pin.py"]).toBe(out.stamp.harness.hfAssets?.moduleSha256);
    expect(inv.cwd).toBe(osw);
    const flag = (f: string) => inv.args[inv.args.indexOf(f) + 1];
    expect(flag("--provider_name")).toBe("myco-fleet");
    // #1091: upstream writes under the run directory's results/, the stamp stays at its root.
    expect(flag("--result_dir")).toBe(join(out.runDir, RUN_RESULTS_DIR));
    // #1072/#1091: the patched runner's required route flag names the run's own route file.
    expect(flag("--myco_model_route")).toBe(join(out.runDir, ROUTE_FILE));
    expect(JSON.parse(readFileSync(join(out.runDir, ROUTE_FILE), "utf8"))).toEqual({
      schema: "myco.osworld.model-route/1",
      route: "headless-claude-code-ultra",
      modelId: MODEL,
      stepBudget: 32,
      runDir: out.runDir,
      claudeCommand: CLAUDE,
      turnTimeoutS: 60,
      taskTimeoutS: 100,
    });
    // #1122: the runner is bounded: the task clock plus the documented allowance for what runs
    // outside it (desktop starts, the settles, the evaluator, shutdown). No bound at all let a
    // stuck trial run past --task-timeout until someone stopped it by hand.
    expect(inv.timeoutS).toBe(100 + TRIAL_OVERHEAD_S);
    expect(TRIAL_OVERHEAD_S).toBe(1500);
    expect(out.timedOut).toBe(false);
    expect(flag("--specific_task_id")).toBe("task-1");
    expect(flag("--num_envs")).toBe("1");
    expect(flag("--myco_arm")).toBe("gate-before-done");
    expect(flag("--myco_run_prefix")).toBe("r1-a");
    expect(flag("--myco_gate_cmd")).toBe("gate {taskId} {runId}");
    expect(flag("--model")).toBe(MODEL);
    expect(inv.env).toMatchObject({
      PATH: "/usr/bin",
      [IMAGE_ENV]: IMAGE_REF,
      [DESKTOP_LEDGER_ENV]: join(out.runDir, DESKTOP_LEDGER_FILE),
      [RUN_STAMP_ENV]: out.stamp.sha256,
    });
    // The fake checkout is not the pinned harness: the trial is graded ungradable for exactly
    // that (its module files and its pinned files), never for its stamp, which the grader
    // accepts as this run's.
    const expected = {
      runId: out.runId,
      taskId: "task-1",
      registeredImageDigest: REGISTERED,
    };
    const g = gradeR1Run(out.runDir, expected);
    expect(g.status).toBe("ungradable");
    expect(g.imageDigest).toBe(REGISTERED);
    expect(g.lastAction).toBe("DONE");
    expect(g).toMatchObject({ runId: "r1-a-task-1", arm: "gate-before-done" });
    expect(g.codes[0]).toBe("IMPORT_SURFACE_MODIFIED");
    expect(g.codes.length).toBeGreaterThan(1);
    expect(g.codes.slice(1).every((c) => c.startsWith("HARNESS_FILE_MODIFIED:"))).toBe(true);
    // #1103: the staged route modules are graded against their pins only. A module digest a
    // caller supplies changes nothing, and the stamp binds the route file the launcher wrote.
    const callerSays = { ...expected, extraModules: { "myco_done_gate.py": "0".repeat(64) } };
    expect(gradeR1Run(out.runDir, callerSays as typeof expected).codes).toEqual(g.codes);
    expect(out.stamp.routeSha256).toBe(sha256Hex(readFileSync(join(out.runDir, ROUTE_FILE))));
  });

  it("R2 G4: with runDirPremade the launcher writes into the empty run directory the driver made, and refuses a missing, non-directory or non-empty one", () => {
    const osw = fakeCheckout();
    const results = tmp("r1-launch-results-");
    const runDir = join(results, "r1-a-task-1");
    const calls: RunnerInvocation[] = [];
    const launch = () =>
      launchR1Trial(launchOpts(osw, results, { runDirPremade: true }), (inv) => {
        calls.push(inv);
        return 0;
      });
    const code = () => {
      try {
        launch();
        return "LAUNCHED";
      } catch (e) {
        expect(e).toBeInstanceOf(LaunchError);
        return (e as Error).message;
      }
    };
    expect(code()).toBe("RUN_DIR_NOT_PREMADE");
    writeFileSync(runDir, "");
    expect(code()).toBe("RUN_DIR_NOT_PREMADE");
    rmSync(runDir);
    const elsewhere = tmp("r1-launch-elsewhere-");
    symlinkSync(elsewhere, runDir);
    expect(code()).toBe("RUN_DIR_NOT_PREMADE");
    rmSync(runDir);
    mkdirSync(runDir);
    writeFileSync(join(runDir, "left-over"), "");
    expect(code()).toBe("RUN_DIR_NOT_EMPTY");
    rmSync(join(runDir, "left-over"));
    expect(calls).toEqual([]);
    const out = launch();
    expect(out.runDir).toBe(runDir);
    expect(existsSync(join(runDir, RUN_STAMP_FILE))).toBe(true);
    expect(calls).toHaveLength(1);
    // Without the option, the same existing directory is refused as before.
    const again = tmp("r1-launch-results-");
    mkdirSync(join(again, "r1-a-task-1"));
    expect(() => launchR1Trial(launchOpts(osw, again, {}), () => 0)).toThrow("RUN_DIR_EXISTS");
  });

  it("#1122: the runner's bound follows the route's own task clock, and a runner stopped at it is reported as timed out, never as a result", () => {
    const osw = fakeCheckout();
    const results = tmp("r1-launch-results-");
    const seen: RunnerInvocation[] = [];
    const out = launchR1Trial(
      launchOpts(osw, results, {
        route: { claudeCommand: CLAUDE, turnTimeoutS: 30, taskTimeoutS: 100 },
      }),
      (inv) => {
        seen.push(inv);
        return RUNNER_TIMED_OUT_EXIT;
      },
      { PATH: "/usr/bin" },
    );
    expect(seen.map((inv) => inv.timeoutS)).toEqual([100 + TRIAL_OVERHEAD_S]);
    expect(JSON.parse(readFileSync(join(out.runDir, ROUTE_FILE), "utf8")).taskTimeoutS).toBe(100);
    expect(out.exitCode).toBe(RUNNER_TIMED_OUT_EXIT);
    expect(out.timedOut).toBe(true);
  });

  it("refuses to launch, before the runner starts, on a reused run directory, a checkout off the pin, a task outside OSWorld's list, an unpinned image or an unregistered arm", () => {
    const osw = fakeCheckout();
    const results = tmp("r1-launch-results-");
    const calls: RunnerInvocation[] = [];
    const run = (inv: RunnerInvocation) => calls.push(inv) && 0;
    const refused = (over: Partial<R1TrialLaunch>, dir = osw) => {
      try {
        launchR1Trial(launchOpts(dir, results, over), run);
        return "LAUNCHED";
      } catch (e) {
        expect(e).toBeInstanceOf(LaunchError);
        return (e as Error).message;
      }
    };
    // A run directory that already exists (an old result.txt upstream would skip as finished).
    mkdirSync(join(results, "r1-a-task-3"));
    expect(refused({ taskId: "task-3" })).toBe("RUN_DIR_EXISTS");
    expect(refused({ taskId: "task-9" })).toBe("TASK_NOT_IN_TASK_LIST");
    // Filed under two domains, the task's result.txt path is not one path: refused.
    expect(refused({ taskId: "task-4" })).toBe("TASK_NOT_IN_TASK_LIST");
    expect(refused({ imageRef: "myco-osworld-desktop:local" })).toBe("IMAGE_NOT_DIGEST_PINNED");
    expect(refused({ arm: "self-check-rules" })).toBe("ARM_NOT_REGISTERED");
    expect(refused({ runPrefix: "../x" })).toBe("RUN_PREFIX_INVALID");
    expect(refused({ model: "a/b" })).toBe("MODEL_INVALID");
    // #1094: only the pre-registered R1 model, claude-sonnet-5-5, launches; any other is refused.
    for (const model of ["claude-opus-5-5", "claude-haiku-5-5", "model-x"])
      expect(refused({ model }), model).toBe("MODEL_NOT_PREREGISTERED");
    expect(refused({ maxSteps: 0 })).toBe("MAX_STEPS_INVALID");
    // #1091: the route file the runner needs is refused as the plumbing plan refuses it (one
    // absolute `claude`, the ruled 50-step and 1800 s cap), and a plumbing trial needs the
    // plan's own task and the gated arm. Nothing is created for a refused launch.
    expect(refused({ route: { claudeCommand: "claude" } })).toBe("MODEL_ROUTE_INVALID");
    expect(refused({ route: { claudeCommand: `${CLAUDE} --settings x` } })).toBe(
      "MODEL_ROUTE_INVALID",
    );
    expect(refused({ route: { claudeCommand: CLAUDE, taskTimeoutS: 1801 } })).toBe(
      "MODEL_ROUTE_INVALID",
    );
    expect(refused({ maxSteps: 51 })).toBe("MODEL_ROUTE_INVALID");
    expect(refused({ route: undefined as unknown as R1TrialLaunch["route"] })).toBe(
      "MODEL_ROUTE_INVALID",
    );
    expect(refused({ plumbing: true })).toBe("PLUMBING_ARM_NOT_GATED");
    expect(refused({ plumbing: true, arm: "gate-before-done" })).toBe("PLUMBING_PLAN_REFUSED");
    expect(existsSync(join(results, "r1-a-task-1"))).toBe(false);
    // Extra keys on the route input never rebind the route file to another directory, model or
    // budget: it is bound to this run.
    const rebound = launchR1Trial(
      launchOpts(osw, tmp("r1-launch-results-"), {
        taskId: "task-2",
        route: {
          claudeCommand: CLAUDE,
          turnTimeoutS: 60,
          taskTimeoutS: R1_FINAL_BUDGET.taskWallClockS,
          runDir: "/elsewhere",
          modelId: "other",
          stepBudget: 1,
        } as unknown as R1TrialLaunch["route"],
      }),
      () => 0,
    );
    expect(JSON.parse(readFileSync(join(rebound.runDir, ROUTE_FILE), "utf8"))).toMatchObject({
      runDir: rebound.runDir,
      modelId: MODEL,
      stepBudget: 32,
    });
    const offPin = fakeCheckout();
    writeFileSync(join(offPin, ".git", "HEAD"), `${"0".repeat(40)}\n`);
    expect(refused({}, offPin)).toBe("OSWORLD_NOT_AT_PIN");
    expect(calls).toEqual([]);
    // A second launch of the same trial is refused: its directory now exists.
    expect(refused({})).toBe("LAUNCHED");
    expect(refused({})).toBe("RUN_DIR_EXISTS");
    expect(calls).toHaveLength(1);
  });
});

/**
 * A run directory as the launcher, upstream and the provider leave it, but with the pinned
 * harness (the launcher's own output on a real pinned checkout).
 */
function pinnedRun(
  results: string,
  opts: {
    runId?: string;
    taskId?: string;
    domain?: string;
    digests?: readonly (string | null)[];
    /** Ledger entries' schema (default: the ledger schema; undefined drops the field). */
    schema?: unknown;
    score?: string;
    /** Edits to the launcher's import record before the stamp is hashed (as a launch would). */
    imports?: (i: { layout: unknown; staged: unknown; checkout: unknown }) => void;
  } = {},
) {
  const taskId = opts.taskId ?? "task-1";
  const runId = opts.runId ?? `r1-a-${taskId}`;
  const runDir = join(results, runId);
  mkdirSync(runDir, { recursive: true });
  const { imageDigest: _none, ...harness } = pinnedStamp();
  const imports = structuredClone(pinnedImports()) as {
    layout: unknown;
    staged: unknown;
    checkout: unknown;
  };
  opts.imports?.(imports);
  const route = `${JSON.stringify({ synthetic: "route", runDir })}\n`;
  writeFileSync(join(runDir, ROUTE_FILE), route);
  const unsigned = {
    schema: RUN_STAMP_SCHEMA,
    runId,
    taskId,
    arm: "no-gate",
    resultTxt: resultTxtPath(MODEL, opts.domain ?? "libreoffice_calc", taskId),
    harness,
    imports,
    routeSha256: sha256Hex(route),
    // #1177 (v6): the launcher writes the recording updater mode.
    recordingUpdate: "off",
    // #1198 round 3 (B3): a host launch records it ran outside a container, with no runner
    // image digest.
    runnerHost: {
      os: "darwin",
      kernel: "25.0.0",
      arch: "arm64",
      container: false,
      userns: {
        apparmorRestrictUnprivilegedUserns: null,
        unprivilegedUsernsClone: null,
        maxUserNamespaces: null,
      },
    },
    runnerImageDigest: null,
  } as unknown as Omit<RunStamp, "sha256">;
  const stamp: RunStamp = { ...unsigned, sha256: runStampSha256(unsigned) };
  writeFileSync(join(runDir, RUN_STAMP_FILE), JSON.stringify(stamp));
  const schema = "schema" in opts ? opts.schema : DESKTOP_LEDGER_SCHEMA;
  const lines = (opts.digests ?? [REGISTERED]).map((d) =>
    JSON.stringify({
      schema,
      container: "c",
      imageDigest: d,
      runStamp: stamp.sha256,
    }),
  );
  if (lines.length > 0) writeFileSync(join(runDir, DESKTOP_LEDGER_FILE), `${lines.join("\n")}\n`);
  const result = join(runDir, RUN_RESULTS_DIR, stamp.resultTxt);
  mkdirSync(dirname(result), { recursive: true });
  writeFileSync(result, opts.score ?? "1.0\n");
  return { runDir, runId, taskId, stamp };
}
const expectFor = (r: { runId: string; taskId: string }, registeredImageDigest = REGISTERED) => ({
  runId: r.runId,
  taskId: r.taskId,
  registeredImageDigest,
});
/** Rewrite a run's stamp with `edit`, re-hashing it when `rehash` (a forger who recomputes). */
function editStamp(runDir: string, edit: (s: Record<string, unknown>) => void, rehash = false) {
  const p = join(runDir, RUN_STAMP_FILE);
  const s = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  edit(s);
  if (rehash) s.sha256 = runStampSha256(s as unknown as RunStamp);
  writeFileSync(p, JSON.stringify(s));
}

describe("gradeR1Run grades a trial only from the stamp its launch wrote (#745)", () => {
  it("accepts the launcher's stamp: the score upstream wrote at the stamped path, with the runtime digest", () => {
    const r = pinnedRun(tmp("r1-run-"));
    expect(gradeR1Run(r.runDir, expectFor(r))).toEqual({
      graderVersion: `osworld-desktopenv-evaluate@${OSWORLD_PIN.commit}`,
      taskId: "task-1",
      // The run id and the arm the stamp recorded, for the row (N2).
      runId: "r1-a-task-1",
      arm: "no-gate",
      imageDigest: REGISTERED,
      status: "pass",
      upstreamScore: 1,
      lastAction: null,
      codes: ["UPSTREAM_EVALUATE_PASS"],
    });
    const f = pinnedRun(tmp("r1-run-"), { score: "0.0\n" });
    expect(gradeR1Run(f.runDir, expectFor(f))).toMatchObject({ status: "fail", upstreamScore: 0 });
  });

  it("#1148: a run directory whose traj.jsonl records SETUP_INVALID and that has no result.txt grades SETUP_INVALID; one with neither grades RESULT_MISSING; one with a result is graded as before", () => {
    const exampleDir = (r: { runDir: string; stamp: RunStamp }) =>
      dirname(join(r.runDir, RUN_RESULTS_DIR, r.stamp.resultTxt));
    const slidePane = {
      taskId: "ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
      domain: "libreoffice_impress",
    };
    const setupRecord = (taskId: string) =>
      `${JSON.stringify({ Error: `libreoffice_impress/${taskId} - SETUP_INVALID: reopened hidden pane` })}\n`;
    const invalid = pinnedRun(tmp("r1-run-"), slidePane);
    rmSync(join(exampleDir(invalid), "result.txt"));
    writeFileSync(join(exampleDir(invalid), "traj.jsonl"), setupRecord(invalid.taskId));
    expect(gradeR1Run(invalid.runDir, expectFor(invalid))).toMatchObject({
      status: "ungradable",
      upstreamScore: null,
      arm: "no-gate",
      codes: ["SETUP_INVALID"],
    });
    const missing = pinnedRun(tmp("r1-run-"));
    rmSync(join(exampleDir(missing), "result.txt"));
    expect(gradeR1Run(missing.runDir, expectFor(missing)).codes).toEqual(["RESULT_MISSING"]);
    const scored = pinnedRun(tmp("r1-run-"), slidePane);
    writeFileSync(join(exampleDir(scored), "traj.jsonl"), setupRecord(scored.taskId));
    expect(gradeR1Run(scored.runDir, expectFor(scored))).toMatchObject({
      status: "pass",
      codes: ["UPSTREAM_EVALUATE_PASS"],
    });
  });

  it("refuses a hand-edited stamp: any field changed after the launch no longer matches its digest", () => {
    const edits: [string, (s: Record<string, unknown>) => void][] = [
      [
        "arm",
        (s) => {
          s.arm = "gate-before-done";
        },
      ],
      [
        "harness file",
        (s) => {
          (s.harness as { files: Record<string, string> }).files["lib_run_single.py"] = "0".repeat(
            64,
          );
        },
      ],
      [
        "commit",
        (s) => {
          (s.harness as Record<string, unknown>).commit = "1".repeat(40);
        },
      ],
      [
        "digest",
        (s) => {
          s.sha256 = "f".repeat(64);
        },
      ],
      [
        "no digest",
        (s) => {
          delete s.sha256;
        },
      ],
    ];
    for (const [what, edit] of edits) {
      const r = pinnedRun(tmp("r1-run-"));
      editStamp(r.runDir, edit);
      const g = gradeR1Run(r.runDir, expectFor(r));
      expect(g, what).toMatchObject({
        status: "ungradable",
        upstreamScore: null,
        imageDigest: null,
        runId: r.runId,
        arm: null,
      });
      expect(g.codes, what).toContain("RUN_STAMP_DIGEST_MISMATCH");
    }
    // A stamp with no schema, or none at all, or not JSON.
    const noSchema = pinnedRun(tmp("r1-run-"));
    editStamp(
      noSchema.runDir,
      (s) => {
        delete s.schema;
      },
      true,
    );
    expect(gradeR1Run(noSchema.runDir, expectFor(noSchema)).codes).toEqual(["RUN_STAMP_SCHEMA"]);
    const gone = pinnedRun(tmp("r1-run-"));
    rmSync(join(gone.runDir, RUN_STAMP_FILE));
    expect(gradeR1Run(gone.runDir, expectFor(gone)).codes).toEqual(["RUN_STAMP_MISSING"]);
    writeFileSync(join(gone.runDir, RUN_STAMP_FILE), "{not json");
    expect(gradeR1Run(gone.runDir, expectFor(gone)).codes).toEqual(["RUN_STAMP_UNPARSEABLE"]);
  });

  it("refuses a copied stamp: another run's or another task's stamp, a renamed run directory, or a run graded as another", () => {
    const results = tmp("r1-run-");
    const a = pinnedRun(results, { runId: "r1-a-task-1" });
    const b = pinnedRun(results, { runId: "r1-b-task-1" });
    // Run a's stamp copied into run b's directory.
    cpSync(join(a.runDir, RUN_STAMP_FILE), join(b.runDir, RUN_STAMP_FILE));
    expect(gradeR1Run(b.runDir, expectFor(b)).codes).toEqual(["RUN_STAMP_OTHER_RUN"]);
    // Run a graded as run b (its stamp is intact, but it is not b's).
    expect(gradeR1Run(a.runDir, expectFor(b)).codes).toEqual(["RUN_STAMP_OTHER_RUN"]);
    // Run a's whole directory copied under run c's name.
    const c = join(results, "r1-c-task-1");
    cpSync(a.runDir, c, { recursive: true });
    expect(gradeR1Run(c, { ...expectFor(a), runId: "r1-c-task-1" }).codes).toEqual([
      "RUN_STAMP_OTHER_RUN",
    ]);
    expect(gradeR1Run(c, expectFor(a)).codes).toEqual(["RUN_STAMP_OTHER_RUN"]);
    // Another task's stamp in a run directory of the same name.
    const t2 = pinnedRun(tmp("r1-run-"), { runId: "r1-a-task-1", taskId: "task-2" });
    expect(gradeR1Run(t2.runDir, { ...expectFor(t2), taskId: "task-1" }).codes).toEqual([
      "RUN_STAMP_OTHER_TASK",
    ]);
    // A re-hashed stamp whose run id was changed is still another run's directory.
    const d = pinnedRun(tmp("r1-run-"));
    editStamp(
      d.runDir,
      (s) => {
        s.runId = "r1-z-task-1";
      },
      true,
    );
    expect(gradeR1Run(d.runDir, expectFor(d)).codes).toEqual(["RUN_STAMP_OTHER_RUN"]);
  });

  it("reads result.txt only at the path the stamp names, which must be upstream's path for the task", () => {
    for (const bad of [
      "claude_computer_use/screenshot/claude-sonnet-5-5/libreoffice_calc/task-2/result.txt",
      "claude_computer_use/screenshot/claude-sonnet-5-5/../../result.txt",
      "pyautogui/screenshot/claude-sonnet-5-5/libreoffice_calc/task-1/result.txt",
      "claude_computer_use/screenshot/claude-sonnet-5-5/libreoffice_calc/task-1/score.txt",
      "result.txt",
    ]) {
      const r = pinnedRun(tmp("r1-run-"));
      editStamp(
        r.runDir,
        (s) => {
          s.resultTxt = bad;
        },
        true,
      );
      expect(gradeR1Run(r.runDir, expectFor(r)).codes, bad).toEqual(["RUN_STAMP_RESULT_PATH"]);
    }
    // A `..`, `.` or empty segment in the model or the domain slot is refused even with the task
    // id in its place; a passing score is planted where the path would resolve, so a read there
    // would grade it.
    for (const bad of [
      "claude_computer_use/screenshot/../../task-1/result.txt",
      "claude_computer_use/screenshot/../libreoffice_calc/task-1/result.txt",
      "claude_computer_use/screenshot/./libreoffice_calc/task-1/result.txt",
      "claude_computer_use/screenshot//libreoffice_calc/task-1/result.txt",
      "claude_computer_use/screenshot/claude-sonnet-5-5/../task-1/result.txt",
      "claude_computer_use/screenshot/claude-sonnet-5-5/./task-1/result.txt",
      "claude_computer_use/screenshot/claude-sonnet-5-5//task-1/result.txt",
    ]) {
      const r = pinnedRun(tmp("r1-run-"));
      const planted = join(r.runDir, RUN_RESULTS_DIR, bad);
      expect(planted.startsWith(`${join(r.runDir, RUN_RESULTS_DIR)}/`), bad).toBe(true);
      mkdirSync(dirname(planted), { recursive: true });
      writeFileSync(planted, "1.0\n");
      editStamp(
        r.runDir,
        (s) => {
          s.resultTxt = bad;
        },
        true,
      );
      expect(gradeR1Run(r.runDir, expectFor(r)), bad).toMatchObject({
        status: "ungradable",
        upstreamScore: null,
        codes: ["RUN_STAMP_RESULT_PATH"],
      });
    }
    // A result.txt anywhere else in the run directory is never read.
    const r = pinnedRun(tmp("r1-run-"));
    rmSync(join(r.runDir, RUN_RESULTS_DIR, r.stamp.resultTxt));
    writeFileSync(join(r.runDir, "result.txt"), "1.0\n");
    writeFileSync(join(r.runDir, RUN_RESULTS_DIR, "result.txt"), "1.0\n");
    // #1091: nor the stamped path taken from the run directory instead of its results/.
    mkdirSync(join(r.runDir, dirname(r.stamp.resultTxt)), { recursive: true });
    writeFileSync(join(r.runDir, r.stamp.resultTxt), "1.0\n");
    expect(gradeR1Run(r.runDir, expectFor(r)).codes).toEqual(["RESULT_MISSING"]);
  });
});

describe("gradeR1Run refuses a run whose desktops did not all run the pre-registered image (#759)", () => {
  it("a mismatched digest is refused; matching digests are accepted", () => {
    const ok = pinnedRun(tmp("r1-run-"), { digests: [REGISTERED, REGISTERED] });
    expect(gradeR1Run(ok.runDir, expectFor(ok))).toMatchObject({
      status: "pass",
      imageDigest: REGISTERED,
    });
    const other = pinnedRun(tmp("r1-run-"), { digests: [OTHER] });
    expect(gradeR1Run(other.runDir, expectFor(other))).toMatchObject({
      status: "ungradable",
      upstreamScore: null,
      imageDigest: OTHER,
      codes: ["HARNESS_IMAGE_NOT_REGISTERED"],
    });
    // The pre-registered digest decides: the same run passes against its own digest only.
    expect(gradeR1Run(other.runDir, expectFor(other, OTHER)).status).toBe("pass");
    const mixed = pinnedRun(tmp("r1-run-"), { digests: [REGISTERED, OTHER] });
    expect(gradeR1Run(mixed.runDir, expectFor(mixed))).toMatchObject({
      status: "ungradable",
      imageDigest: null,
      codes: ["IMAGE_DIGEST_MIXED", "HARNESS_IMAGE_NOT_PINNED"],
    });
  });

  it("a missing digest is refused: no ledger, an empty ledger, or a desktop with no runtime digest", () => {
    const none = pinnedRun(tmp("r1-run-"), { digests: [] });
    expect(gradeR1Run(none.runDir, expectFor(none)).codes).toEqual([
      "IMAGE_DIGEST_MISSING",
      "HARNESS_IMAGE_NOT_PINNED",
    ]);
    writeFileSync(join(none.runDir, DESKTOP_LEDGER_FILE), "\n");
    expect(gradeR1Run(none.runDir, expectFor(none)).status).toBe("ungradable");
    for (const d of [null, "", "sha256:abc", IMAGE_REF]) {
      const r = pinnedRun(tmp("r1-run-"), { digests: [REGISTERED, d] });
      expect(gradeR1Run(r.runDir, expectFor(r)), String(d)).toMatchObject({
        status: "ungradable",
        imageDigest: null,
        codes: ["IMAGE_DIGEST_MISSING", "HARNESS_IMAGE_NOT_PINNED"],
      });
    }
  });

  it("a ledger line that is not a desktop ledger entry (wrong or missing schema) is refused", () => {
    for (const schema of ["myco.fleet.desktop/2", "", null, undefined]) {
      const r = pinnedRun(tmp("r1-run-"), { schema });
      expect(gradeR1Run(r.runDir, expectFor(r)), String(schema)).toMatchObject({
        status: "ungradable",
        imageDigest: null,
        codes: ["IMAGE_DIGEST_MISSING", "HARNESS_IMAGE_NOT_PINNED"],
      });
    }
    // One good entry does not carry a bad one.
    const r = pinnedRun(tmp("r1-run-"));
    writeFileSync(
      join(r.runDir, DESKTOP_LEDGER_FILE),
      `${JSON.stringify({ container: "c", imageDigest: REGISTERED, runStamp: r.stamp.sha256 })}\n`,
      { flag: "a" },
    );
    expect(gradeR1Run(r.runDir, expectFor(r)).codes).toEqual([
      "IMAGE_DIGEST_MISSING",
      "HARNESS_IMAGE_NOT_PINNED",
    ]);
  });

  it("a ledger line from another run's stamp is refused", () => {
    const r = pinnedRun(tmp("r1-run-"));
    writeFileSync(
      join(r.runDir, DESKTOP_LEDGER_FILE),
      `${JSON.stringify({ schema: DESKTOP_LEDGER_SCHEMA, container: "c", imageDigest: REGISTERED, runStamp: "e".repeat(64) })}\n`,
      { flag: "a" },
    );
    expect(gradeR1Run(r.runDir, expectFor(r))).toMatchObject({
      status: "ungradable",
      codes: ["DESKTOP_LEDGER_OTHER_RUN", "HARNESS_IMAGE_NOT_PINNED"],
    });
  });

  it("a ledger line bound to no run stamp (null or absent, as the provider writes with the stamp variable unset or blank) is refused", () => {
    const unbound: [string, Record<string, unknown>][] = [
      ["null", { runStamp: null }],
      ["absent", {}],
    ];
    for (const [what, stampField] of unbound) {
      const line = JSON.stringify({
        schema: DESKTOP_LEDGER_SCHEMA,
        container: "c",
        imageDigest: REGISTERED,
        ...stampField,
      });
      // Next to a correctly bound line: one bound desktop does not carry an unbound one.
      const r = pinnedRun(tmp("r1-run-"));
      writeFileSync(join(r.runDir, DESKTOP_LEDGER_FILE), `${line}\n`, { flag: "a" });
      expect(gradeR1Run(r.runDir, expectFor(r)), what).toMatchObject({
        status: "ungradable",
        upstreamScore: null,
        imageDigest: null,
        codes: ["DESKTOP_LEDGER_OTHER_RUN", "HARNESS_IMAGE_NOT_PINNED"],
      });
      // As the run's only desktop.
      const only = pinnedRun(tmp("r1-run-"));
      writeFileSync(join(only.runDir, DESKTOP_LEDGER_FILE), `${line}\n`);
      expect(gradeR1Run(only.runDir, expectFor(only)), `${what}, only line`).toMatchObject({
        status: "ungradable",
        upstreamScore: null,
        imageDigest: null,
        codes: ["DESKTOP_LEDGER_OTHER_RUN", "HARNESS_IMAGE_NOT_PINNED"],
      });
    }
  });
});

describe("#745 B2: the stamp is bound to the modules the runner actually imports", () => {
  const LISTING = JSON.parse(
    readFileSync(join(ROOT, OSWORLD_HARNESS.importSurface), "utf8"),
  ) as Record<string, string>;
  const launchRefusal = (osw: string, over: Partial<R1TrialLaunch> = {}) => {
    const calls: RunnerInvocation[] = [];
    try {
      launchR1Trial(launchOpts(osw, tmp("r1-launch-results-"), over), (inv) => {
        calls.push(inv);
        return 0;
      });
      return "LAUNCHED";
    } catch (e) {
      expect(e).toBeInstanceOf(LaunchError);
      expect(calls).toEqual([]);
      return (e as Error).message;
    } finally {
      expect(calls.length).toBeLessThanOrEqual(1);
    }
  };
  const plant = (osw: string, rel: string, text = "raise SystemExit('planted')\n") => {
    mkdirSync(dirname(join(osw, rel)), { recursive: true });
    writeFileSync(join(osw, rel), text);
  };

  it("the committed listing is the pinned checkout's: its digest is the pin, and it holds every pinned harness file at its pinned (patched) digest", () => {
    expect(importSurfaceSha256(LISTING)).toBe(OSWORLD_HARNESS.importSurfaceSha256);
    for (const [rel, digest] of Object.entries(OSWORLD_HARNESS.files))
      expect(LISTING[rel], rel).toBe(OSWORLD_HARNESS.patchedFiles[rel] ?? digest);
    // The runner's own imports at the pin that no harness pin covered are in it too.
    for (const rel of ["lib_results_logger.py", "lib_run_errors.py", "desktop_env/__init__.py"])
      expect(LISTING[rel], rel).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(LISTING).some((r) => r.startsWith("desktop_env/evaluators/metrics/"))).toBe(
      true,
    );
    // No staged module and no start-up module is importable from the pinned checkout.
    expect(
      Object.keys(LISTING).filter((r) =>
        /^(?:scripts\/python\/)?(?:myco_fleet_provider|hf_asset_pin|myco_done_gate|sitecustomize|usercustomize)\b/.test(
          r,
        ),
      ),
    ).toEqual([]);
  });

  it("refuses to launch when a planted module would shadow a staged one, or a start-up module is planted, in the checkout root or the runner's directory", () => {
    for (const [rel, code] of [
      ["myco_fleet_provider.py", "IMPORT_COLLISION:myco_fleet_provider"],
      ["scripts/python/myco_fleet_provider.py", "IMPORT_COLLISION:myco_fleet_provider"],
      ["myco_fleet_provider/__init__.py", "IMPORT_COLLISION:myco_fleet_provider"],
      ["hf_asset_pin.py", "IMPORT_COLLISION:hf_asset_pin"],
      [
        "scripts/python/hf_asset_pin.cpython-312-x86_64-linux-gnu.so",
        "IMPORT_COLLISION:hf_asset_pin",
      ],
      ["myco_done_gate.py", "IMPORT_COLLISION:myco_done_gate"],
      ["sitecustomize.py", "IMPORT_COLLISION:sitecustomize"],
      ["scripts/python/usercustomize.pyc", "IMPORT_COLLISION:usercustomize"],
    ] as const) {
      const osw = fakeCheckout();
      plant(osw, rel);
      expect(launchRefusal(osw), rel).toBe(code);
    }
    // A symbolic link that names a staged module is refused the same way.
    const linked = fakeCheckout();
    symlinkSync(HOOK, join(linked, "hf_asset_pin.py"));
    expect(launchRefusal(linked)).toBe("IMPORT_COLLISION:hf_asset_pin");
  });

  it("refuses an extra module that is not one myco_*.py file, or is missing", () => {
    const osw = fakeCheckout();
    const named = (n: string) => {
      const p = join(tmp("r1-launch-extra-"), n);
      writeFileSync(p, "x = 1\n");
      return p;
    };
    for (const bad of [
      named("done_gate.py"),
      named("myco_done_gate.pyc"),
      named("myco_Done.py"),
      named("lib_run_single.py"),
      named("myco_fleet_provider.py"),
    ])
      expect(launchRefusal(osw, { extraModules: [bad] }), bad).toBe("EXTRA_MODULE_INVALID");
    expect(launchRefusal(osw, { extraModules: [HOOK, named("myco_done_gate.py")] })).toBe(
      "EXTRA_MODULE_INVALID",
    );
    expect(
      launchRefusal(osw, { extraModules: [join(tmp("r1-launch-extra-"), "myco_gone.py")] }),
    ).toBe("MODULE_MISSING:myco_gone.py");
  });

  it("#1103: refuses an extra module that is not a pinned route, hook or capture module, or is at any other digest, before anything is written or started", () => {
    const osw = fakeCheckout();
    const results = tmp("r1-launch-results-");
    const refusal = (extraModules: readonly string[]) => {
      try {
        launchR1Trial(launchOpts(osw, results, { extraModules }), () => {
          throw new Error("the runner must not start");
        });
        return "LAUNCHED";
      } catch (e) {
        expect(e).toBeInstanceOf(LaunchError);
        return (e as Error).message;
      }
    };
    const copyOf = (rel: string, extra: string) => {
      const p = join(tmp("r1-launch-extra-"), rel.split("/").at(-1) as string);
      writeFileSync(p, Buffer.concat([readFileSync(join(ROOT, rel)), Buffer.from(extra)]));
      return p;
    };
    // An unpinned myco_*.py name.
    const unpinned = join(tmp("r1-launch-extra-"), "myco_extra.py");
    writeFileSync(unpinned, "x = 1\n");
    expect(refusal([...ROUTE_PATHS, unpinned])).toBe("EXTRA_MODULE_NOT_PINNED:myco_extra.py");
    // The DONE hook is pinned by digest only: with the hook not yet staged, any further module
    // is taken for the hook and must be at its digest.
    const routeOnly = ROUTE_PATHS.filter((p) => !p.endsWith(`/${DONE_HOOK_NAME}`));
    expect(routeOnly).toHaveLength(Object.keys(OSWORLD_ROUTE_MODULES).length);
    expect(refusal([...routeOnly, unpinned])).toBe(`MODULE_NOT_AT_PIN:${DONE_HOOK.label}`);
    // Exactly one further module: a second copy of the hook's very bytes, under another
    // name, is refused even at the hook's digest.
    const second = join(tmp("r1-launch-extra-"), "myco_second.py");
    writeFileSync(second, readFileSync(HOOK));
    expect(refusal([...ROUTE_PATHS, second])).toBe("EXTRA_MODULE_NOT_PINNED:myco_second.py");
    // Each pinned module, one byte off (or replaced outright), is refused: a route or capture
    // module by name, the hook by its neutral label.
    for (const [name, pin] of Object.entries(EXTRA_MODULE_PINS)) {
      const label = name === DONE_HOOK_NAME ? DONE_HOOK.label : name;
      const others = ROUTE_PATHS.filter((p) => !p.endsWith(`/${name}`));
      expect(refusal([...others, copyOf(pin.repoPath, "\n")]), name).toBe(
        `MODULE_NOT_AT_PIN:${label}`,
      );
      expect(refusal([...others, copyOf(pin.repoPath, "\nimport os\n")]), name).toBe(
        `MODULE_NOT_AT_PIN:${label}`,
      );
    }
    // Nothing was written: no run directory exists under the results root.
    expect(existsSync(join(results, "r1-a-task-1"))).toBe(false);
    // The committed bytes launch.
    const up = fakeUpstream("1.0\n", [REGISTERED]);
    expect(launchR1Trial(launchOpts(osw, results), up.run).exitCode).toBe(0);
    expect(up.seen).toHaveLength(1);
  });

  it("hashes every module file the runner can import from the checkout, not only the pinned ones; the grader refuses a clean-harness stamp that carries them", () => {
    const osw = fakeCheckout();
    // Unpinned modules the runner imports, a planted package, a shadow in the runner's own
    // directory (inert under -P, still recorded), an extension module and a linked package.
    plant(osw, "lib_results_logger.py");
    plant(osw, "desktop_env/evaluators/metrics/planted.py");
    plant(osw, "desktop_env/evaluators/metrics/table/__init__.py");
    plant(osw, "scripts/python/lib_run_single.py");
    plant(osw, "anthropic.so");
    plant(osw, "evaluation_examples/notes.txt", "not a module\n");
    plant(osw, "desktop_env/__pycache__/desktop_env.cpython-312.pyc", "never read\n");
    const elsewhere = tmp("r1-launch-elsewhere-");
    plant(elsewhere, "requests/__init__.py");
    symlinkSync(join(elsewhere, "requests"), join(osw, "requests"));
    const surface = checkoutImportSurface(osw);
    for (const rel of [
      "lib_results_logger.py",
      "desktop_env/evaluators/metrics/planted.py",
      "desktop_env/evaluators/metrics/table/__init__.py",
      "scripts/python/lib_run_single.py",
      "anthropic.so",
    ])
      expect(surface[rel], rel).toBe(sha256Hex(readFileSync(join(osw, rel))));
    expect(surface.requests).toBe(`symlink:${join(elsewhere, "requests")}`);
    expect(surface["requests/__init__.py"]).toBeUndefined();
    expect(surface["evaluation_examples/notes.txt"]).toBeUndefined();
    expect(surface["desktop_env/__pycache__/desktop_env.cpython-312.pyc"]).toBeUndefined();
    const up = fakeUpstream("1.0\n", [REGISTERED]);
    const out = launchR1Trial(launchOpts(osw, tmp("r1-launch-results-")), up.run);
    expect(out.stamp.imports.checkout).toEqual(surface);
  });

  it("refuses a stamp whose import record is not the pinned one, even when every pinned harness file is clean (a planted, changed, removed, linked or shadowing module)", () => {
    const pass = pinnedRun(tmp("r1-run-"));
    expect(gradeR1Run(pass.runDir, expectFor(pass)).status).toBe("pass");
    const checkoutEdits: [string, (c: Record<string, string>) => void][] = [
      [
        "planted evaluator module",
        (c) => {
          c["desktop_env/evaluators/metrics/planted.py"] = "1".repeat(64);
        },
      ],
      [
        "changed unpinned module the runner imports",
        (c) => {
          c["lib_results_logger.py"] = "2".repeat(64);
        },
      ],
      [
        "removed module",
        (c) => {
          delete c["lib_run_errors.py"];
        },
      ],
      [
        "shadow in the runner's directory",
        (c) => {
          c["scripts/python/myco_fleet_provider.py"] = MYCO_FLEET.files[
            MYCO_FLEET.adapter
          ] as string;
        },
      ],
      [
        "linked package",
        (c) => {
          c.requests = "symlink:/elsewhere/requests";
        },
      ],
    ];
    for (const [what, edit] of checkoutEdits) {
      const r = pinnedRun(tmp("r1-run-"), {
        imports: (i) => edit(i.checkout as Record<string, string>),
      });
      const g = gradeR1Run(r.runDir, expectFor(r));
      expect(g, what).toMatchObject({
        status: "ungradable",
        upstreamScore: null,
        imageDigest: REGISTERED,
        arm: "no-gate",
        codes: ["IMPORT_SURFACE_MODIFIED"],
      });
    }
    const staged = (i: Record<string, unknown>) => i.staged as Record<string, string>;
    const recordEdits: [string, (i: Record<string, unknown>) => void, readonly string[]][] = [
      [
        "other layout",
        (i) => Object.assign(i, { layout: "myco.r1.imports/0" }),
        ["IMPORT_LAYOUT_MISMATCH"],
      ],
      ["no layout", (i) => Reflect.deleteProperty(i, "layout"), ["IMPORT_LAYOUT_MISMATCH"]],
      [
        "staged provider changed",
        (i) => Object.assign(staged(i), { "myco_fleet_provider.py": "3".repeat(64) }),
        ["IMPORT_STAGED_MODIFIED:myco_fleet_provider.py"],
      ],
      [
        "staged HF pin missing",
        (i) => Reflect.deleteProperty(staged(i), "hf_asset_pin.py"),
        ["IMPORT_STAGED_MISSING:hf_asset_pin.py"],
      ],
      [
        "unexpected staged module",
        (i) => Object.assign(staged(i), { "myco_extra.py": "4".repeat(64) }),
        ["IMPORT_STAGED_UNEXPECTED:myco_extra.py"],
      ],
      [
        "no staged record",
        (i) => Reflect.deleteProperty(i, "staged"),
        [
          "IMPORT_STAGED_MISSING",
          "IMPORT_STAGED_MISSING:hf_asset_pin.py",
          "IMPORT_STAGED_MISSING:myco_claude_code_agent.py",
          "IMPORT_STAGED_MISSING:myco_document_capture.py",
          "IMPORT_STAGED_MISSING:myco_document_targets.py",
          "IMPORT_STAGED_MISSING:myco_fleet_provider.py",
          "IMPORT_STAGED_MISSING:myco_impress_setup.py",
          "IMPORT_STAGED_MISSING:myco_osworld_shim.py",
          "IMPORT_STAGED_MISSING:myco_profile_capture.py",
          "IMPORT_STAGED_MISSING:myco_run_record.py",
          "IMPORT_STAGED_MISSING:done-hook",
        ],
      ],
      [
        "no checkout record",
        (i) => Reflect.deleteProperty(i, "checkout"),
        ["IMPORT_SURFACE_MISSING"],
      ],
      [
        "checkout not a map",
        (i) => Object.assign(i, { checkout: ["lib_run_single.py"] }),
        ["IMPORT_SURFACE_MISSING"],
      ],
    ];
    for (const [what, edit, codes] of recordEdits) {
      const r = pinnedRun(tmp("r1-run-"), {
        imports: (i) => edit(i as unknown as Record<string, unknown>),
      });
      expect(gradeR1Run(r.runDir, expectFor(r)), what).toMatchObject({
        status: "ungradable",
        codes,
      });
    }
    // No import record at all (a stamp from before #745 B2, re-hashed).
    const old = pinnedRun(tmp("r1-run-"));
    editStamp(
      old.runDir,
      (s) => {
        delete s.imports;
      },
      true,
    );
    const oldSha = (JSON.parse(readFileSync(join(old.runDir, RUN_STAMP_FILE), "utf8")) as RunStamp)
      .sha256;
    writeFileSync(
      join(old.runDir, DESKTOP_LEDGER_FILE),
      `${JSON.stringify({ schema: DESKTOP_LEDGER_SCHEMA, container: "c", imageDigest: REGISTERED, runStamp: oldSha })}\n`,
    );
    expect(gradeR1Run(old.runDir, expectFor(old)).codes).toEqual(["IMPORTS_MISSING"]);
  });

  it("#1103: grades the route, hook and capture modules against their pins only, never a digest the caller supplies", () => {
    const pass = pinnedRun(tmp("r1-run-"));
    expect(gradeR1Run(pass.runDir, expectFor(pass)).status).toBe("pass");
    expect(
      (JSON.parse(readFileSync(join(pass.runDir, RUN_STAMP_FILE), "utf8")) as RunStamp).imports
        .staged,
    ).toMatchObject(ROUTE_STAGED);
    /** `gradeR1Run` with a module map from its caller (no longer a parameter: it must be ignored). */
    const withCaller = (r: { runId: string; taskId: string; runDir: string }, mods: object) =>
      gradeR1Run(r.runDir, { ...expectFor(r), extraModules: mods } as ReturnType<typeof expectFor>);
    expect(Object.keys(EXTRA_MODULE_PINS)).toHaveLength(Object.keys(ROUTE_MODULES).length + 1);
    for (const name of Object.keys(EXTRA_MODULE_PINS)) {
      // The DONE hook is reported under its neutral label (pinned by digest only).
      const label = name === DONE_HOOK_NAME ? DONE_HOOK.label : name;
      const other = "6".repeat(64);
      // Staged at another digest: refused, even when the caller vouches for that digest.
      const changed = pinnedRun(tmp("r1-run-"), {
        imports: (i) => Object.assign(i.staged as Record<string, string>, { [name]: other }),
      });
      const want = { status: "ungradable", upstreamScore: null };
      expect(gradeR1Run(changed.runDir, expectFor(changed)), name).toMatchObject({
        ...want,
        codes: [`IMPORT_STAGED_MODIFIED:${label}`],
      });
      expect(withCaller(changed, { [name]: other }), name).toMatchObject({
        ...want,
        codes: [`IMPORT_STAGED_MODIFIED:${label}`],
      });
      // Not staged: refused, even when the caller expects no such module.
      const dropped = pinnedRun(tmp("r1-run-"), {
        imports: (i) => Reflect.deleteProperty(i.staged as Record<string, string>, name),
      });
      expect(withCaller(dropped, {}), name).toMatchObject({
        ...want,
        codes: [`IMPORT_STAGED_MISSING:${label}`],
      });
      // The pinned run passes whatever digest the caller names.
      expect(withCaller(pass, { [name]: other }).status, name).toBe("pass");
    }
  });

  it("#1103: grades the DONE hook by its digest-only pin: exactly one further staged module, at that digest", () => {
    const want = { status: "ungradable", upstreamScore: null };
    const run = (edit: (s: Record<string, string>) => void) => {
      const r = pinnedRun(tmp("r1-run-"), {
        imports: (i) => edit(i.staged as Record<string, string>),
      });
      return gradeR1Run(r.runDir, expectFor(r));
    };
    // The committed hook's digest is the pin (the grader never names its path).
    expect(sha256Hex(readFileSync(HOOK))).toBe(DONE_HOOK.sha256);
    // The hook at another digest, under its own name: refused under the neutral label.
    expect(
      run((s) => {
        s[DONE_HOOK_NAME] = "7".repeat(64);
      }),
    ).toMatchObject({ ...want, codes: [`IMPORT_STAGED_MODIFIED:${DONE_HOOK.label}`] });
    // The hook at another digest, under another myco_*.py name: the same refusal.
    expect(
      run((s) => {
        delete s[DONE_HOOK_NAME];
        s["myco_other.py"] = "7".repeat(64);
      }),
    ).toMatchObject({ ...want, codes: [`IMPORT_STAGED_MODIFIED:${DONE_HOOK.label}`] });
    // A second further module beside the hook at its pin: unexpected, whatever its digest.
    for (const digest of ["8".repeat(64), DONE_HOOK.sha256])
      expect(
        run((s) => {
          s["myco_second.py"] = digest;
        }),
        digest,
      ).toMatchObject({ ...want, codes: ["IMPORT_STAGED_UNEXPECTED:myco_second.py"] });
    // Two further modules, neither at the pin: the hook is missing and both are unexpected.
    expect(
      run((s) => {
        delete s[DONE_HOOK_NAME];
        Object.assign(s, { "myco_a.py": "8".repeat(64), "myco_b.py": "9".repeat(64) });
      }),
    ).toMatchObject({
      ...want,
      codes: [
        "IMPORT_STAGED_UNEXPECTED:myco_a.py",
        "IMPORT_STAGED_UNEXPECTED:myco_b.py",
        `IMPORT_STAGED_MISSING:${DONE_HOOK.label}`,
      ],
    });
    // A non-myco module at the hook's digest is never taken for the hook.
    expect(
      run((s) => {
        delete s[DONE_HOOK_NAME];
        s["sitecustomize.py"] = DONE_HOOK.sha256;
      }),
    ).toMatchObject({
      ...want,
      codes: [
        "IMPORT_STAGED_UNEXPECTED:sitecustomize.py",
        `IMPORT_STAGED_MISSING:${DONE_HOOK.label}`,
      ],
    });
  });

  it("#1103 F3: refuses a run whose route file on disk is not the one its stamp records", () => {
    const r = pinnedRun(tmp("r1-run-"));
    expect(gradeR1Run(r.runDir, expectFor(r)).status).toBe("pass");
    const p = join(r.runDir, ROUTE_FILE);
    const original = readFileSync(p);
    writeFileSync(p, original.toString("utf8").replace("route", "rout3"));
    expect(gradeR1Run(r.runDir, expectFor(r))).toMatchObject({
      status: "ungradable",
      upstreamScore: null,
      codes: ["ROUTE_FILE_MODIFIED"],
    });
    rmSync(p);
    expect(gradeR1Run(r.runDir, expectFor(r)).codes).toEqual(["ROUTE_FILE_MISSING"]);
    writeFileSync(p, original);
    expect(gradeR1Run(r.runDir, expectFor(r)).status).toBe("pass");
    // Re-stamping the edited file needs the stamp re-signed, and that breaks the ledger binding.
    writeFileSync(p, `${original.toString("utf8")} `);
    editStamp(r.runDir, (s) => Object.assign(s, { routeSha256: sha256Hex(readFileSync(p)) }), true);
    expect(gradeR1Run(r.runDir, expectFor(r))).toMatchObject({
      status: "ungradable",
      codes: expect.arrayContaining(["DESKTOP_LEDGER_OTHER_RUN"]),
    });
    // A stamp without the route digest is refused outright.
    const none = pinnedRun(tmp("r1-run-"));
    editStamp(none.runDir, (s) => Reflect.deleteProperty(s, "routeSha256"), true);
    expect(gradeR1Run(none.runDir, expectFor(none)).codes).toEqual(["RUN_STAMP_NO_ROUTE"]);
  });
});
