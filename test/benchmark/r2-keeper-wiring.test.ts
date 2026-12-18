/**
 * R2 G1/G2 keeper wiring (#1308 open item 7; ruling outer-20261217T0943Z-r2-gate-spec-path,
 * step 3). Fakes only: no network, VM, container, model or paid API.
 *
 * - R1 is untouched: R1's staged module list, `ROUTE_MODULES`, `STAGED_MODULES` and both R1
 *   patches are held to their bytes at main; an R1 launch refuses the keeper.
 * - R2's staged list is R1's plus the keeper; an R2 launch (`--r2`) stages it at its pin, runs
 *   only R2's runner and passes the runner the registered task digest and the run directory.
 * - R2's patch applies cleanly to the pinned runner after R1's patch (the committed fixture is
 *   held to `OSWORLD_HARNESS.patchedAgentRunnerSha256`), to `R2_PATCHED_AGENT_RUNNER_SHA256`.
 * - The patched R2 runner, run once against a fake DesktopEnv with the REAL keeper
 *   (r2_runner_keeper_check.py): a task file not at the registered digest is refused before the
 *   HF pin and any setup; a pinned one is armed before the episode, and the manifest is written
 *   after `evaluate`.
 * - R2's grader read (`r2-scored-grade.ts`) refuses a missing, malformed or mismatched manifest,
 *   re-hashes kept files nested anywhere in a getter's value, and refuses a kept file named
 *   outside `osworld-scored/` or that is a symbolic link. The registered task digest is read only
 *   from a task listed exactly once, with a 64-hex digest.
 * - The runner image's entry point picks R2's checkout only with `--r2`; the Dockerfile builds it,
 *   and its R2 import check, run against a fake R2 checkout (r2_dockerfile_import_check.py), loads
 *   the keeper from the path the launcher stages it from.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseR1LaunchArgs, R1_ROUTE_MODULES, R2_ROUTE_MODULES } from "../../scripts/r1-launch.ts";
import {
  LaunchError,
  launchR1Trial,
  MODULE_DIR,
  type R1TrialLaunch,
  type RunnerInvocation,
} from "../../src/benchmark/upstream/launch.ts";
import { OSWORLD_HARNESS, OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import { R2_CURRENT_PREREG } from "../../src/benchmark/upstream/prereg.ts";
import {
  ROUTE_MODULES,
  RUN_STAMP_FILE,
  runStampSha256,
  STAGED_MODULES,
} from "../../src/benchmark/upstream/r1-grade.ts";
import {
  R2_KEEPER,
  R2_OSWORLD_IN_IMAGE,
  R2_PATCHED_AGENT_RUNNER_SHA256,
  R2_RUNNER_PATCH,
  r2RegisteredTaskFileSha256,
  readR2Prereg,
} from "../../src/benchmark/upstream/r2-runner.ts";
import {
  gradeR2Scored,
  gradeR2ScoredRun,
  R2_SCORED_CODES,
} from "../../src/benchmark/upstream/r2-scored-grade.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const shaFile = (rel: string) => sha(readFileSync(join(ROOT, rel)));
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    // The keeper leaves osworld-scored read-only; make it removable.
    spawnSync("chmod", ["-R", "u+w", d]);
    rmSync(d, { recursive: true, force: true });
  }
});
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

/** R1's patched runner at the pin (committed copy, held to its pinned digest below). */
const R1_PATCHED_RUNNER =
  "test/benchmark/fixtures/osworld-0ad41bee/run_multienv_claude.r1-patched.py";
const CHECK = join(ROOT, "test/benchmark/r2_runner_keeper_check.py");
const KEEPER_DIR = join(ROOT, "src/benchmark/upstream");
const DRAFT = readR2Prereg(ROOT) as {
  taskSelection: { tasks: { taskId: string; taskFileSha256: string }[] };
  fidelityGapControls: { gap: string; implementation?: { moduleSha256?: string } }[];
};
const R2_TASK = DRAFT.taskSelection.tasks[0] as { taskId: string; taskFileSha256: string };
const CLAUDE = "/opt/claude/bin/claude";

/** R1's runner patched with R2's patch, in a fresh directory; null when `git apply` refuses. */
function applyR2Patch(patchText = readFileSync(join(ROOT, R2_RUNNER_PATCH), "utf8")) {
  const d = tmp("r2-patch-");
  mkdirSync(join(d, "scripts", "python"), { recursive: true });
  cpSync(join(ROOT, R1_PATCHED_RUNNER), join(d, OSWORLD_HARNESS.agentRunner));
  writeFileSync(join(d, "r2.patch"), patchText);
  const r = spawnSync("git", ["apply", "r2.patch"], { cwd: d, encoding: "utf8" });
  if (r.status !== 0) return null;
  return join(d, OSWORLD_HARNESS.agentRunner);
}

/** A synthetic OSWorld checkout at the pin whose runner file holds `runner` (path to copy). */
function fakeCheckout(runner: string | null): string {
  const d = tmp("r2-osworld-");
  mkdirSync(join(d, ".git"));
  writeFileSync(join(d, ".git", "HEAD"), `${OSWORLD_PIN.commit}\n`);
  for (const rel of Object.keys(OSWORLD_HARNESS.files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), `synthetic ${rel}\n`);
  }
  if (runner !== null) cpSync(runner, join(d, OSWORLD_HARNESS.agentRunner));
  mkdirSync(join(d, "evaluation_examples"));
  writeFileSync(
    join(d, "evaluation_examples", "test_all.json"),
    JSON.stringify({ multi_apps: [R2_TASK.taskId, "not-an-r2-task"] }),
  );
  return d;
}

const cliArgs = (osworld: string, results: string, extra: string[] = []) => [
  "--osworld",
  osworld,
  "--results-root",
  results,
  "--run-prefix",
  "r2-p",
  "--task",
  R2_TASK.taskId,
  "--arm",
  "no-gate",
  "--provider",
  "myco-fleet",
  "--model",
  "claude-sonnet-5-5",
  "--max-steps",
  "32",
  "--image",
  `myco-osworld-desktop@sha256:${"a".repeat(64)}`,
  "--claude",
  CLAUDE,
  "--task-timeout",
  "100",
  "--turn-timeout",
  "100",
  ...extra,
];

function launchCode(opts: R1TrialLaunch, run: (i: RunnerInvocation) => number = () => 0) {
  try {
    launchR1Trial({ ...opts, runnerHost: hostFake }, run, {});
    return "LAUNCHED";
  } catch (e) {
    if (e instanceof LaunchError) return e.message;
    throw e;
  }
}
/** A fake `run` that records each invocation and exits 0. */
const recordInto =
  (seen: RunnerInvocation[]) =>
  (i: RunnerInvocation): number => {
    seen.push(i);
    return 0;
  };
const hostFake = () => ({
  os: "linux",
  kernel: "6.0",
  arch: "arm64",
  container: false,
  userns: {
    maxUserNamespaces: "1",
    unprivilegedUsernsClone: null,
    apparmorRestrictUnprivilegedUserns: "0",
  },
});

describe("R2 keeper wiring: R1 is untouched (#1308 item 7)", () => {
  it("R1's staged module list, ROUTE_MODULES, STAGED_MODULES and both R1 patches keep their bytes at main", () => {
    expect(sha(JSON.stringify(R1_ROUTE_MODULES))).toBe(
      "e1fc60b2798624be00367bb1f39e522a783acb1ef38d0f15d0bde720ff327799",
    );
    expect(sha(JSON.stringify(ROUTE_MODULES))).toBe(
      "172a853e4f6b000417bb449825ae721f3c9aba6d99b4b4a0ee3f507a8e06d79f",
    );
    expect(sha(JSON.stringify(STAGED_MODULES))).toBe(
      "2bbd459787abf03706f4cc879dbf77e6cb25c29ba0044978e7c58c8b1e01804c",
    );
    expect(shaFile("src/gate-hooks/osworld/run_multienv_claude.gate.patch")).toBe(
      "e3ddb22586e61191fd44a7f9391d6e754afcda12b70d19166a200fd84a48f258",
    );
    expect(shaFile("src/benchmark/upstream/fleet/desktop_env_providers.patch")).toBe(
      "70222e0cc0cda0397958b94e4f7fd0370bcbf98aab463551cdf87eac897b2e7d",
    );
    expect(R1_ROUTE_MODULES).not.toContain(R2_KEEPER.repoPath);
    expect(Object.hasOwn(ROUTE_MODULES, R2_KEEPER.name)).toBe(false);
  });

  it("an R1 launch (no --r2) stages R1's list only, passes no R2 flag, and refuses the keeper", () => {
    const results = tmp("r2-results-");
    const osw = fakeCheckout(null);
    const opts = parseR1LaunchArgs(cliArgs(osw, results)) as R1TrialLaunch;
    expect(opts).not.toHaveProperty("r2");
    expect(opts.extraModules).toEqual(R1_ROUTE_MODULES.map((rel) => join(ROOT, rel)));
    const seen: RunnerInvocation[] = [];
    expect(launchCode(opts, recordInto(seen))).toBe("LAUNCHED");
    const runDir = join(results, `r2-p-${R2_TASK.taskId}`);
    expect(readdirSync(join(runDir, MODULE_DIR)).sort()).toEqual(
      [...Object.keys(STAGED_MODULES), ...R1_ROUTE_MODULES.map((p) => basename(p))].sort(),
    );
    const args = (seen[0] as RunnerInvocation).args;
    expect(args.filter((a) => a.startsWith("--myco_r2_"))).toEqual([]);
    // The keeper as an extra module of an R1 launch: refused (it is not an R1 module).
    const withKeeper = {
      ...opts,
      resultsRoot: tmp("r2-results-"),
      extraModules: R2_ROUTE_MODULES.map((rel) => join(ROOT, rel)),
    };
    expect(launchCode(withKeeper)).toMatch(/^(EXTRA_MODULE_NOT_PINNED|MODULE_NOT_AT_PIN):/);
  });
});

describe("R2 keeper wiring: R2's staged list and launch", () => {
  it("R2's list is R1's plus the keeper, at the draft's pinned digest, and --r2 selects it (once)", () => {
    expect(R2_ROUTE_MODULES).toEqual([...R1_ROUTE_MODULES, R2_KEEPER.repoPath]);
    expect(basename(R2_KEEPER.repoPath)).toBe(R2_KEEPER.name);
    expect(shaFile(R2_KEEPER.repoPath)).toBe(R2_KEEPER.sha256);
    for (const g of ["G1", "G2"])
      expect(
        DRAFT.fidelityGapControls.find((x) => x.gap === g)?.implementation?.moduleSha256,
        g,
      ).toBe(R2_KEEPER.sha256);
    const osw = fakeCheckout(null);
    const opts = parseR1LaunchArgs(cliArgs(osw, "/r", ["--r2"])) as R1TrialLaunch;
    expect(opts.r2).toBe(true);
    expect(opts.extraModules).toEqual(R2_ROUTE_MODULES.map((rel) => join(ROOT, rel)));
    expect(parseR1LaunchArgs(cliArgs(osw, "/r", ["--r2", "--r2"]))).toBeNull();
  });

  it("an R2 launch stages and stamps the keeper and passes R2's runner the run directory and the registered task digest", () => {
    const runner = applyR2Patch() as string;
    const osw = fakeCheckout(runner);
    const results = tmp("r2-results-");
    const opts = parseR1LaunchArgs(cliArgs(osw, results, ["--r2"])) as R1TrialLaunch;
    const seen: RunnerInvocation[] = [];
    expect(launchCode(opts, recordInto(seen))).toBe("LAUNCHED");
    const runDir = join(results, `r2-p-${R2_TASK.taskId}`);
    const moduleDir = join(runDir, MODULE_DIR);
    expect(readdirSync(moduleDir)).toContain(R2_KEEPER.name);
    expect(sha(readFileSync(join(moduleDir, R2_KEEPER.name)))).toBe(R2_KEEPER.sha256);
    const stamp = JSON.parse(readFileSync(join(runDir, RUN_STAMP_FILE), "utf8"));
    expect(stamp.imports.staged[R2_KEEPER.name]).toBe(R2_KEEPER.sha256);
    expect(stamp.harness.files[OSWORLD_HARNESS.agentRunner]).toBe(R2_PATCHED_AGENT_RUNNER_SHA256);
    const args = (seen[0] as RunnerInvocation).args;
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    expect(args.filter((a) => a.startsWith("--myco_r2_"))).toEqual([
      "--myco_r2_run_dir",
      "--myco_r2_task_sha256",
    ]);
    expect(at("--myco_r2_run_dir")).toBe(runDir);
    expect(at("--myco_r2_task_sha256")).toBe(R2_TASK.taskFileSha256);
    expect(R2_TASK.taskFileSha256).toBe(r2RegisteredTaskFileSha256(DRAFT, R2_TASK.taskId));
  });

  it("an R2 launch refuses R1's runner, a missing or off-pin keeper and a task the R2 pre-registration does not list, before the runner starts", () => {
    const runner = applyR2Patch() as string;
    const started: RunnerInvocation[] = [];
    const run = recordInto(started);
    const base = (osw: string, extra: string[] = []) =>
      ({
        ...(parseR1LaunchArgs(
          cliArgs(osw, tmp("r2-results-"), ["--r2", ...extra]),
        ) as R1TrialLaunch),
      }) as R1TrialLaunch;
    // R1's patched runner (the keeper is not called): refused.
    expect(launchCode(base(fakeCheckout(join(ROOT, R1_PATCHED_RUNNER))), run)).toBe(
      "R2_RUNNER_NOT_PATCHED",
    );
    expect(launchCode(base(fakeCheckout(null)), run)).toBe("R2_RUNNER_NOT_PATCHED");
    const osw = fakeCheckout(runner);
    // R1's list in R2 mode: the keeper is not staged.
    expect(
      launchCode({ ...base(osw), extraModules: R1_ROUTE_MODULES.map((r) => join(ROOT, r)) }, run),
    ).toBe("R2_KEEPER_NOT_STAGED");
    // The keeper off its pin.
    const offPin = join(tmp("r2-keeper-"), R2_KEEPER.name);
    writeFileSync(offPin, `${readFileSync(join(ROOT, R2_KEEPER.repoPath), "utf8")}\n`);
    const r1Paths = R1_ROUTE_MODULES.map((r) => join(ROOT, r));
    expect(launchCode({ ...base(osw), extraModules: [...r1Paths, offPin] }, run)).toBe(
      `MODULE_NOT_AT_PIN:${R2_KEEPER.name}`,
    );
    // A task in OSWorld's list that R2 does not register.
    expect(launchCode({ ...base(osw), taskId: "not-an-r2-task" }, run)).toBe(
      "R2_TASK_NOT_REGISTERED",
    );
    expect(started).toEqual([]);
  });
});

describe("R2 keeper wiring: the R2 patch on the pinned runner", () => {
  it("the fixture is R1's patched runner at its pin, and R2's patch applies cleanly to it, to the pinned R2 digest", () => {
    expect(OSWORLD_HARNESS.commit).toBe("0ad41bee56565efe7bb3c3a5ebc67590a1b8276f");
    expect(shaFile(R1_PATCHED_RUNNER)).toBe(OSWORLD_HARNESS.patchedAgentRunnerSha256);
    const patched = applyR2Patch();
    expect(patched).not.toBeNull();
    expect(sha(readFileSync(patched as string))).toBe(R2_PATCHED_AGENT_RUNNER_SHA256);
    const patch = readFileSync(join(ROOT, R2_RUNNER_PATCH), "utf8");
    // R2-only: it touches the runner alone, never lib_run_single, DesktopEnv or the providers.
    expect([...patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1])).toEqual([
      OSWORLD_HARNESS.agentRunner,
    ]);
  });
});

/** Run R2's patched runner once against the fake DesktopEnv; its JSON report. */
function fakeRun(runner: string, taskId: string, digest: string) {
  const work = tmp("r2-fake-env-");
  const r = spawnSync("python3", ["-I", "-B", CHECK, runner, KEEPER_DIR, work, taskId, digest], {
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(r.status, r.stderr).toBe(0);
  const line = r.stdout.trim().split("\n").at(-1) as string;
  return {
    work,
    runDir: join(work, "run"),
    ...(JSON.parse(line) as {
      events: string[];
      errors: string[];
      scores: number[];
      manifest: Record<string, unknown> | null;
      registered: string;
    }),
  };
}
const ZERO = "0".repeat(64);
const STAMP = "5".repeat(64);

describe("R2 keeper wiring: fake-env run of the patched R2 runner", () => {
  const runner = () => applyR2Patch() as string;

  for (const taskId of ["task-a", "slide-pane-task"]) {
    it(`fake-env (${taskId}): a task file off the registered digest is refused before the HF pin and any setup, and no episode runs`, () => {
      const out = fakeRun(runner(), taskId, ZERO);
      expect(out.events).not.toContain("pin");
      expect(out.events).not.toContain("setup");
      expect(out.events).not.toContain("reset");
      expect(out.events).not.toContain("run_single_example");
      expect(out.events).not.toContain("evaluate");
      expect(out.errors).toEqual(["TASK_FILE_NOT_PINNED"]);
      expect(out.manifest?.codes).toEqual(["TASK_FILE_NOT_PINNED"]);
      expect(out.manifest?.evaluate).toBe("notCalled");
      expect(
        gradeR2Scored(out.runDir, {
          runStampSha256: STAMP,
          taskId,
          taskFileSha256: out.registered,
        }),
      ).toEqual({
        gradable: false,
        codes: ["SCORED_EVALUATE_NOT_RETURNED", "TASK_FILE_NOT_PINNED"],
      });
    });

    it(`fake-env (${taskId}): a pinned task file is checked before setup, the keeper armed before the episode, and the manifest written after evaluate`, () => {
      const out = fakeRun(runner(), taskId, "file");
      const firstSetup = out.events.findIndex((e) => e === "setup" || e === "reset");
      expect(out.events.indexOf("pin")).toBeGreaterThanOrEqual(0);
      expect(out.events.indexOf("pin")).toBeLessThan(firstSetup);
      expect(out.events).toContain("evaluate");
      expect(out.errors).toEqual([]);
      const m = out.manifest as Record<string, unknown>;
      expect(m).not.toBeNull();
      expect(m.evaluate).toBe("returned");
      expect(m.runStampSha256).toBe(STAMP);
      expect(m.taskId).toBe(taskId);
      expect(m.codes).toEqual([]);
      expect((m.taskFile as Record<string, unknown>).sha256BeforeRewrite).toBe(out.registered);
      expect(
        (m.getters as { index: string; called: boolean }[]).map((g) => [g.index, g.called]),
      ).toEqual([
        ["result-0", true],
        ["expected-0", true],
      ]);
      expect(
        readFileSync(join(out.runDir, "osworld-scored", "getters", "result-0.txt"), "utf8"),
      ).toBe("scored output");
      expect(
        gradeR2Scored(out.runDir, {
          runStampSha256: STAMP,
          taskId,
          taskFileSha256: out.registered,
        }),
      ).toMatchObject({ gradable: true });
    });
  }
});

describe("R2 keeper wiring: R2's grader reads osworld-scored/manifest.json, fail closed", () => {
  /** A writable copy of a kept run directory (the keeper's own is read-only). */
  function keptCopy() {
    const out = fakeRun(applyR2Patch() as string, "task-a", "file");
    const copy = join(tmp("r2-grade-"), "run");
    cpSync(out.runDir, copy, { recursive: true });
    spawnSync("chmod", ["-R", "u+w", copy]);
    return { dir: copy, registered: out.registered };
  }
  const manifestPath = (d: string) => join(d, "osworld-scored", "manifest.json");
  const editManifest = (d: string, edit: (m: Record<string, unknown>) => void) => {
    const m = JSON.parse(readFileSync(manifestPath(d), "utf8"));
    edit(m);
    writeFileSync(manifestPath(d), JSON.stringify(m));
  };
  const codes = (
    d: string,
    registered: string,
    over: Partial<{ stamp: string; task: string }> = {},
  ) => {
    const r = gradeR2Scored(d, {
      runStampSha256: over.stamp ?? STAMP,
      taskId: over.task ?? "task-a",
      taskFileSha256: registered,
    });
    return r.gradable ? [] : r.codes;
  };
  const C = R2_SCORED_CODES;

  it("grader: refuses a trial with no manifest", () => {
    const { dir, registered } = keptCopy();
    expect(codes(dir, registered)).toEqual([]);
    rmSync(manifestPath(dir));
    expect(codes(dir, registered)).toEqual([C.missing]);
    rmSync(join(dir, "osworld-scored"), { recursive: true });
    expect(codes(dir, registered)).toEqual([C.missing]);
  });

  it("grader: refuses a malformed manifest (not JSON, another schema, a wrong shape, not a file)", () => {
    const { dir, registered } = keptCopy();
    const original = readFileSync(manifestPath(dir));
    writeFileSync(manifestPath(dir), "{not json");
    expect(codes(dir, registered)).toEqual([C.malformed]);
    for (const edit of [
      (m: Record<string, unknown>) => (m.schema = "myco.r2-osworld-scored/2"),
      (m: Record<string, unknown>) => (m.getters = "none"),
      (m: Record<string, unknown>) => (m.codes = [1]),
      (m: Record<string, unknown>) => (m.evaluate = "maybe"),
      (m: Record<string, unknown>) => delete m.taskId,
    ]) {
      writeFileSync(manifestPath(dir), original);
      editManifest(dir, edit);
      expect(codes(dir, registered)).toEqual([C.malformed]);
    }
    rmSync(manifestPath(dir));
    mkdirSync(manifestPath(dir));
    expect(codes(dir, registered)).toEqual([C.malformed]);
  });

  it("grader: refuses a mismatched manifest (another run stamp, task or task digest), a not-kept code, and a kept file changed after the keeper wrote it", () => {
    const { dir, registered } = keptCopy();
    expect(codes(dir, registered, { stamp: "6".repeat(64) })).toEqual([C.stampMismatch]);
    expect(codes(dir, registered, { task: "task-b" })).toEqual([C.taskMismatch]);
    expect(codes(dir, ZERO)).toEqual([C.taskFileNotPinned]);
    const original = readFileSync(manifestPath(dir));
    // The manifest's own task-file record, each digest on its own, with no code saying so.
    for (const [field, value] of [
      ["sha256BeforeRewrite", ZERO],
      ["registeredSha256", ZERO],
      ["sha256AfterRewrite", null],
    ] as const) {
      writeFileSync(manifestPath(dir), original);
      editManifest(dir, (m) => ((m.taskFile as Record<string, unknown>)[field] = value));
      expect(codes(dir, registered), field).toEqual([C.taskFileNotPinned]);
    }
    writeFileSync(manifestPath(dir), original);
    editManifest(dir, (m) => (m.taskFile = null));
    expect(codes(dir, registered)).toEqual([C.taskFileNotPinned]);
    writeFileSync(manifestPath(dir), original);
    editManifest(dir, (m) => (m.runStampSha256 = null));
    expect(codes(dir, registered)).toEqual([C.stampMismatch]);
    writeFileSync(manifestPath(dir), original);
    editManifest(
      dir,
      (m) =>
        (((m.getters as { codes?: string[] }[])[0] as { codes?: string[] }).codes = [
          "GETTER_VALUE_NOT_KEPT",
        ]),
    );
    expect(codes(dir, registered)).toEqual(["GETTER_VALUE_NOT_KEPT"]);
    writeFileSync(manifestPath(dir), original);
    editManifest(dir, (m) => (m.codes = ["SCORED_FILE_NOT_KEPT"]));
    expect(codes(dir, registered)).toEqual(["SCORED_FILE_NOT_KEPT"]);
    writeFileSync(manifestPath(dir), original);
    editManifest(dir, (m) => (m.evaluate = "raised"));
    expect(codes(dir, registered)).toEqual([C.evaluateNotReturned]);
    writeFileSync(manifestPath(dir), original);
    writeFileSync(join(dir, "osworld-scored", "getters", "result-0.txt"), "another output");
    expect(codes(dir, registered)).toEqual([C.fileDigestMismatch]);
  });

  it("grader: gradeR2ScoredRun takes the stamp digest and task from the run's own stamp and the registered digest from the R2 pre-registration", () => {
    const { dir, registered } = keptCopy();
    const unsigned = { schema: "fake", runId: "r2-p-task-a", taskId: "task-a" };
    const stampSha = runStampSha256(unsigned as never);
    editManifest(dir, (m) => (m.runStampSha256 = stampSha));
    writeFileSync(join(dir, RUN_STAMP_FILE), JSON.stringify({ ...unsigned, sha256: stampSha }));
    const prereg = { taskSelection: { tasks: [{ taskId: "task-a", taskFileSha256: registered }] } };
    expect(gradeR2ScoredRun(dir, prereg)).toMatchObject({ gradable: true });
    expect(gradeR2ScoredRun(dir, { taskSelection: { tasks: [] } })).toEqual({
      gradable: false,
      codes: [C.taskNotRegistered],
    });
    writeFileSync(join(dir, RUN_STAMP_FILE), JSON.stringify({ ...unsigned, sha256: ZERO }));
    expect(gradeR2ScoredRun(dir, prereg)).toEqual({ gradable: false, codes: [C.stampInvalid] });
    rmSync(join(dir, RUN_STAMP_FILE));
    expect(gradeR2ScoredRun(dir, prereg)).toEqual({ gradable: false, codes: [C.stampInvalid] });
  });

  /** The kept run with getter 0's kept value replaced by `kept`; the grader's codes. */
  function keptValueCodes(d: string, registered: string, original: Buffer, kept: unknown) {
    writeFileSync(manifestPath(d), original);
    editManifest(d, (m) => {
      ((m.getters as Record<string, unknown>[])[0] as Record<string, unknown>).kept = kept;
    });
    return codes(d, registered);
  }

  it("grader: re-hashes a kept file nested in a getter's value (a record in a record, in an array, in a record's array)", () => {
    const { dir, registered } = keptCopy();
    const original = readFileSync(manifestPath(dir));
    const scored = join(dir, "osworld-scored");
    const rel = "getters/deck/result-0.pptx";
    mkdirSync(join(scored, "getters", "deck"), { recursive: true });
    writeFileSync(join(scored, rel), "slide bytes");
    // As the slide getters keep it: {pptx: {file, sha256}}, the file record one level down.
    const nested = { pptx: { file: rel, sha256: sha("slide bytes") } };
    const shapes = [nested, [nested], { decks: [nested] }];
    for (const kept of shapes) expect(keptValueCodes(dir, registered, original, kept)).toEqual([]);
    writeFileSync(join(scored, rel), "another deck");
    for (const kept of shapes)
      expect(keptValueCodes(dir, registered, original, kept), JSON.stringify(kept)).toEqual([
        C.fileDigestMismatch,
      ]);
  });

  it("grader: refuses a kept file named outside osworld-scored (a .. step, absolute, the manifest) even at its true digest", () => {
    const { dir, registered } = keptCopy();
    const original = readFileSync(manifestPath(dir));
    // A file outside osworld-scored whose recorded digest is right: only the path refuses it.
    writeFileSync(join(dir, "outside.txt"), "outside");
    const outside = sha("outside");
    for (const file of ["../outside.txt", "getters/../../outside.txt", join(dir, "outside.txt")])
      expect(keptValueCodes(dir, registered, original, { file, sha256: outside }), file).toEqual([
        C.fileDigestMismatch,
      ]);
    const manifestSha = sha(readFileSync(manifestPath(dir)));
    expect(
      keptValueCodes(dir, registered, original, { file: "manifest.json", sha256: manifestSha }),
    ).toEqual([C.fileDigestMismatch]);
    // The same bytes inside osworld-scored are accepted.
    writeFileSync(join(dir, "osworld-scored", "getters", "inside.txt"), "outside");
    expect(
      keptValueCodes(dir, registered, original, { file: "getters/inside.txt", sha256: outside }),
    ).toEqual([]);
  });

  it("grader: refuses a kept file that is a symbolic link, even to a file with the recorded bytes", () => {
    const { dir, registered } = keptCopy();
    const original = readFileSync(manifestPath(dir));
    const getters = join(dir, "osworld-scored", "getters");
    writeFileSync(join(getters, "real.txt"), "kept bytes");
    symlinkSync("real.txt", join(getters, "link.txt"));
    const digest = sha("kept bytes");
    expect(
      keptValueCodes(dir, registered, original, { file: "getters/real.txt", sha256: digest }),
    ).toEqual([]);
    expect(
      keptValueCodes(dir, registered, original, { file: "getters/link.txt", sha256: digest }),
    ).toEqual([C.fileDigestMismatch]);
  });

  it("grader: the registered task digest is read only from a task listed exactly once, with a 64-hex digest", () => {
    const d = "a".repeat(64);
    const one = { taskId: "task-a", taskFileSha256: d };
    const reg = (tasks: unknown[]) =>
      r2RegisteredTaskFileSha256({ taskSelection: { tasks } }, "task-a");
    expect(reg([one, { taskId: "task-b", taskFileSha256: "b".repeat(64) }])).toBe(d);
    // Listed twice, at the same digest or another: not registered.
    expect(reg([one, one])).toBeNull();
    expect(reg([one, { taskId: "task-a", taskFileSha256: "b".repeat(64) }])).toBeNull();
    // A digest that is not 64 lowercase hex characters: not registered.
    for (const bad of [
      "A".repeat(64),
      "a".repeat(63),
      "a".repeat(65),
      `${"a".repeat(63)}g`,
      ` ${"a".repeat(64)}`,
      "",
      7,
      null,
    ])
      expect(reg([{ taskId: "task-a", taskFileSha256: bad }]), String(bad)).toBeNull();
    // And the run-level read refuses either as an unregistered task.
    const { dir } = keptCopy();
    const unsigned = { schema: "fake", runId: "r2-p-task-a", taskId: "task-a" };
    const stampSha = runStampSha256(unsigned as never);
    writeFileSync(join(dir, RUN_STAMP_FILE), JSON.stringify({ ...unsigned, sha256: stampSha }));
    for (const tasks of [[one, one], [{ taskId: "task-a", taskFileSha256: "abc" }]])
      expect(gradeR2ScoredRun(dir, { taskSelection: { tasks } })).toEqual({
        gradable: false,
        codes: [C.taskNotRegistered],
      });
  });
});

describe("R2 keeper wiring: the runner image", () => {
  const ENTRYPOINT = join(ROOT, "src/benchmark/upstream/runner/entrypoint.sh");

  /** The entry point's launch with a fake tsx under a fake MYCO; the argv it would run. */
  function entrypointLaunch(extra: string[]): string[] {
    const fake = tmp("r2-entry-");
    const bin = join(fake, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "tsx"), '#!/bin/bash\nprintf "%s\\n" "$@"\n');
    chmodSync(join(bin, "tsx"), 0o755);
    const text = readFileSync(ENTRYPOINT, "utf8").replace(
      "readonly MYCO=/opt/myco\n",
      `readonly MYCO=${fake}\n`,
    );
    const script = join(fake, "entrypoint.sh");
    writeFileSync(script, text);
    const r = spawnSync(
      "bash",
      [script, "launch", "--runner-image-digest", `sha256:${"d".repeat(64)}`, ...extra],
      { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
    );
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim().split("\n");
  }

  it("the entry point runs R2's checkout only with --r2, and R1's otherwise", () => {
    const r1 = entrypointLaunch([]);
    expect(r1[r1.indexOf("--osworld") + 1]).toBe("/opt/osworld");
    const r2 = entrypointLaunch(["--r2"]);
    expect(r2[r2.indexOf("--osworld") + 1]).toBe(R2_OSWORLD_IN_IMAGE);
    expect(r2).toContain("--r2");
  });

  it("the Dockerfile keeps R1's checkout as it was and builds R2's from it with the R2 patch alone", () => {
    const dockerfile = readFileSync(join(ROOT, "src/benchmark/upstream/runner/Dockerfile"), "utf8");
    expect(dockerfile).toContain(
      "git -C /opt/osworld apply /tmp/run_multienv_claude.gate.patch /tmp/desktop_env_providers.patch",
    );
    expect(dockerfile).toContain(`COPY ${R2_RUNNER_PATCH} /tmp/r2/`);
    expect(dockerfile).toContain(`cp -a /opt/osworld ${R2_OSWORLD_IN_IMAGE}`);
    expect(dockerfile).toContain(
      `git -C ${R2_OSWORLD_IN_IMAGE} apply /tmp/r2/run_multienv_claude.r2-keeper.patch`,
    );
    // The R2 patch is applied only to R2's checkout, after R1's checkout is patched and copied.
    expect(dockerfile.match(/apply \S*r2-keeper\.patch/g)).toHaveLength(1);
    expect(dockerfile).not.toMatch(/git -C \/opt\/osworld apply \S*r2-keeper/);
    expect(dockerfile.indexOf("/tmp/desktop_env_providers.patch \\")).toBeLessThan(
      dockerfile.indexOf(`cp -a /opt/osworld ${R2_OSWORLD_IN_IMAGE}`),
    );
    expect(dockerfile).toContain(`chown -R runner:runner /opt/osworld ${R2_OSWORLD_IN_IMAGE}`);
    expect(existsSync(join(ROOT, R2_CURRENT_PREREG))).toBe(true);
  });

  it("the Dockerfile's R2 import check, run against a fake R2 checkout, loads the keeper from the path the launcher stages it from", () => {
    const dockerfile = readFileSync(join(ROOT, "src/benchmark/upstream/runner/Dockerfile"), "utf8");
    const line = dockerfile.match(
      /^RUN cd \/opt\/osworld-r2 && PYTHONPATH=(\S+) \\\n\s*\/opt\/r1-venv\/bin\/python -c "([^"]*)"/m,
    );
    expect(line, "the Dockerfile's R2 import check").not.toBeNull();
    const [, pythonPath, code] = line as RegExpMatchArray;
    // A fake R2 checkout: just enough desktop_env and lib_run_single for the check's imports.
    const osw = realpathSync(tmp("r2-image-"));
    const stub = (rel: string, text = "") => {
      mkdirSync(dirname(join(osw, rel)), { recursive: true });
      writeFileSync(join(osw, rel), text);
    };
    for (const rel of [
      "desktop_env/__init__.py",
      "desktop_env/desktop_env.py",
      "desktop_env/providers/__init__.py",
      "lib_run_single.py",
    ])
      stub(rel);
    stub(
      "desktop_env/providers/base.py",
      "class Provider:\n    pass\n\n\nclass VMManager:\n    pass\n",
    );
    // The image's paths, mapped: /opt/myco is this checkout, /opt/osworld-r2 the fake one.
    const paths = (pythonPath as string)
      .split(":")
      .map((p) =>
        p === R2_OSWORLD_IN_IMAGE
          ? osw
          : p.replace(/^\/opt\/myco(?=\/|$)/, ROOT.replace(/\/$/, "")),
      );
    expect(paths.filter((p) => p.startsWith("/opt/"))).toEqual([]);
    const r = spawnSync(
      "python3",
      ["-B", join(ROOT, "test/benchmark/r2_dockerfile_import_check.py"), code as string],
      {
        cwd: osw,
        encoding: "utf8",
        timeout: 60_000,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PYTHONPATH: paths.join(":") },
      },
    );
    expect(r.status, r.stderr).toBe(0);
    const loaded = JSON.parse(r.stdout.trim().split("\n").at(-1) as string) as Record<
      string,
      string | null
    >;
    // The keeper, from src/benchmark/upstream (where R2_ROUTE_MODULES stages it from).
    expect(loaded[basename(R2_KEEPER.name, ".py")]).toBe(join(ROOT, R2_KEEPER.repoPath));
    expect(loaded.hf_asset_pin).toBe(join(ROOT, "src/benchmark/upstream/hf_asset_pin.py"));
    expect(loaded.myco_fleet_provider).toBe(
      join(ROOT, "src/benchmark/upstream/fleet/myco_fleet_provider.py"),
    );
    // DesktopEnv and the task loop from the R2 checkout (the working directory).
    expect(loaded["desktop_env.desktop_env"]).toBe(join(osw, "desktop_env", "desktop_env.py"));
    expect(loaded.lib_run_single).toBe(join(osw, "lib_run_single.py"));
  });
});
