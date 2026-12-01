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
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/benchmark/upstream/import.ts";
import {
  DESKTOP_LEDGER_ENV,
  IMAGE_ENV,
  LaunchError,
  launchR1Trial,
  type R1TrialLaunch,
  RUN_STAMP_ENV,
  type RunnerInvocation,
} from "../../src/benchmark/upstream/launch.ts";
import { MYCO_FLEET, OSWORLD_HARNESS, OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import {
  DESKTOP_LEDGER_FILE,
  DESKTOP_LEDGER_SCHEMA,
  gradeR1Run,
  RUN_STAMP_FILE,
  RUN_STAMP_SCHEMA,
  type RunStamp,
  resultTxtPath,
  runStampSha256,
} from "../../src/benchmark/upstream/r1-grade.ts";
import { pinnedStamp } from "./upstream-fixture.ts";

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
const MODEL = "model-x";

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
    JSON.stringify({ libreoffice_calc: ["task-1", "task-3"], libreoffice_writer: ["task-2"] }),
  );
  return d;
}

const launchOpts = (osworldDir: string, resultsRoot: string, over: Partial<R1TrialLaunch> = {}) =>
  ({
    osworldDir,
    repoRoot: ROOT,
    resultsRoot,
    runPrefix: "r1-a",
    taskId: "task-1",
    arm: "no-gate",
    model: MODEL,
    maxSteps: 50,
    imageRef: IMAGE_REF,
    pythonPath: ["/opt/hook"],
    ...over,
  }) satisfies R1TrialLaunch;

/** What upstream's runner and the fleet provider would write, from the invocation alone. */
function fakeUpstream(score: string, digests: readonly string[]) {
  const seen: { inv: RunnerInvocation; stampAtStart: string | null }[] = [];
  const run = (inv: RunnerInvocation) => {
    const resultDir = inv.args[inv.args.indexOf("--result_dir") + 1] as string;
    const stampPath = join(resultDir, RUN_STAMP_FILE);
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
      resultTxt: "claude_computer_use/screenshot/model-x/libreoffice_calc/task-1/result.txt",
    });
    expect(s.sha256).toBe(runStampSha256(s));
    // The harness digests are those of the checkout's actual bytes (not the pins), and the
    // fleet digests those of this repository's files; no image digest from configuration.
    for (const rel of Object.keys(OSWORLD_HARNESS.files))
      expect(s.harness.files[rel], rel).toBe(sha256Hex(`synthetic ${rel}\n`));
    expect(s.harness.fleetFiles).toEqual(MYCO_FLEET.files);
    expect(s.harness).toMatchObject({ commit: OSWORLD_PIN.commit, provider: "myco-fleet" });
    expect("imageDigest" in s.harness).toBe(false);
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
      },
    );
    const inv = up.seen[0]?.inv as RunnerInvocation;
    const runner = inv.args[0] as string;
    expect(runner).toBe(join(osw, OSWORLD_HARNESS.agentRunner));
    expect(sha256Hex(readFileSync(runner))).toBe(
      out.stamp.harness.files[OSWORLD_HARNESS.agentRunner],
    );
    const path = inv.env.PYTHONPATH?.split(":") ?? [];
    expect(path).toEqual([osw, join(ROOT, "src/benchmark/upstream/fleet"), "/opt/hook"]);
    // The provider module the runner imports is the one stamped.
    expect(sha256Hex(readFileSync(join(path[1] as string, "myco_fleet_provider.py")))).toBe(
      out.stamp.harness.fleetFiles[MYCO_FLEET.adapter],
    );
    expect(inv.cwd).toBe(osw);
    const flag = (f: string) => inv.args[inv.args.indexOf(f) + 1];
    expect(flag("--provider_name")).toBe("myco-fleet");
    expect(flag("--result_dir")).toBe(out.runDir);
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
    // that, never for its stamp, which the grader accepts as this run's.
    const g = gradeR1Run(out.runDir, {
      runId: out.runId,
      taskId: "task-1",
      registeredImageDigest: REGISTERED,
    });
    expect(g.status).toBe("ungradable");
    expect(g.imageDigest).toBe(REGISTERED);
    expect(g.lastAction).toBe("DONE");
    expect(g.codes.length).toBeGreaterThan(0);
    expect(g.codes.every((c) => c.startsWith("HARNESS_FILE_MODIFIED:"))).toBe(true);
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
    expect(refused({ imageRef: "myco-osworld-desktop:local" })).toBe("IMAGE_NOT_DIGEST_PINNED");
    expect(refused({ arm: "self-check-rules" })).toBe("ARM_NOT_REGISTERED");
    expect(refused({ runPrefix: "../x" })).toBe("RUN_PREFIX_INVALID");
    expect(refused({ model: "a/b" })).toBe("MODEL_INVALID");
    expect(refused({ maxSteps: 0 })).toBe("MAX_STEPS_INVALID");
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
    digests?: readonly (string | null)[];
    score?: string;
  } = {},
) {
  const taskId = opts.taskId ?? "task-1";
  const runId = opts.runId ?? `r1-a-${taskId}`;
  const runDir = join(results, runId);
  mkdirSync(runDir, { recursive: true });
  const { imageDigest: _none, ...harness } = pinnedStamp();
  const unsigned: Omit<RunStamp, "sha256"> = {
    schema: RUN_STAMP_SCHEMA,
    runId,
    taskId,
    arm: "no-gate",
    resultTxt: resultTxtPath(MODEL, "libreoffice_calc", taskId),
    harness,
  };
  const stamp: RunStamp = { ...unsigned, sha256: runStampSha256(unsigned) };
  writeFileSync(join(runDir, RUN_STAMP_FILE), JSON.stringify(stamp));
  const lines = (opts.digests ?? [REGISTERED]).map((d) =>
    JSON.stringify({
      schema: DESKTOP_LEDGER_SCHEMA,
      container: "c",
      imageDigest: d,
      runStamp: stamp.sha256,
    }),
  );
  if (lines.length > 0) writeFileSync(join(runDir, DESKTOP_LEDGER_FILE), `${lines.join("\n")}\n`);
  const result = join(runDir, stamp.resultTxt);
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
      imageDigest: REGISTERED,
      status: "pass",
      upstreamScore: 1,
      lastAction: null,
      codes: ["UPSTREAM_EVALUATE_PASS"],
    });
    const f = pinnedRun(tmp("r1-run-"), { score: "0.0\n" });
    expect(gradeR1Run(f.runDir, expectFor(f))).toMatchObject({ status: "fail", upstreamScore: 0 });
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
      "claude_computer_use/screenshot/model-x/libreoffice_calc/task-2/result.txt",
      "claude_computer_use/screenshot/model-x/../../result.txt",
      "pyautogui/screenshot/model-x/libreoffice_calc/task-1/result.txt",
      "claude_computer_use/screenshot/model-x/libreoffice_calc/task-1/score.txt",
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
    // A result.txt anywhere else in the run directory is never read.
    const r = pinnedRun(tmp("r1-run-"));
    rmSync(join(r.runDir, r.stamp.resultTxt));
    writeFileSync(join(r.runDir, "result.txt"), "1.0\n");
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
});
