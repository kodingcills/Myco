/**
 * #770 (#762 F1): the trial snapshot is part of the pilot and A/B plans. The plan resolves it
 * from `reset-trial-vm.sh`'s default, so a default change changes the plan hash; the VM step
 * names it to the reset explicitly; every arm row records it; and resume refuses a row
 * recorded on another snapshot. #785: the real backend's reset closure, the plan's trial bases
 * agree with the reset script's, and exported rows are checked against the arm config's
 * snapshot. Fakes only: no VM, no `claude`, no network.
 */
import { type ChildProcess, type SpawnOptions, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { benchmarkArmRowSchema } from "../../schemas/benchmark-ledger.ts";
import { validateSchema } from "../../schemas/validate.ts";
import {
  type BenchmarkArmRow,
  checkBenchmark,
  trialSnapshotRowsError,
} from "../../src/benchmark/check.ts";
import { checkCorrectionsAb } from "../../src/m2/corrections-ab.ts";
import { armConfig, diffArmConfigs, loadPrereg } from "../../src/pilot/ab.ts";
import type { SpawnFn } from "../../src/pilot/claude-transport.ts";
import {
  checkTrialSnapshot,
  configSha256,
  DEFAULT_PACING,
  pilotConfig,
  RESET_TRIAL_VM_SCRIPT,
  resolveTrialSnapshot,
  TRIAL_BASES,
  TRIAL_SNAPSHOT_PATTERN,
  trialSnapshotFromResetScript,
} from "../../src/pilot/config.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import { ledgerRows, loadLedger, PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import { loadReviewedConfig, REVIEWED_CONFIG } from "../../src/pilot/reviewed.ts";
import { HarnessFault, runPilot, trialSnapshotMismatches } from "../../src/pilot/runner.ts";
import {
  realReset,
  resetTrialVmArgs,
  runReset,
  type VmBackend,
  VmTrialStep,
} from "../../src/pilot/vm-capture.ts";
import { abConfig, stage0Arms } from "../m2/ab-fixture.ts";
import { config, dryRun, PUBLISHED, ROOT, SOURCES, tmp } from "./helpers.ts";

const RESET_SCRIPT = readFileSync(join(ROOT, RESET_TRIAL_VM_SCRIPT), "utf8");
const DEFAULT_LINE = /^SNAPSHOT=\$\{1:-\$\{MYCO_TRIAL_SNAPSHOT:-([^}]*)\}\}$/m;
/** The checked-in reset script, with its default snapshot changed to `name`. */
const withDefault = (name: string) =>
  RESET_SCRIPT.replace(DEFAULT_LINE, `SNAPSHOT=\${1:-\${MYCO_TRIAL_SNAPSHOT:-${name}}}`);
const scriptDefault = () => (DEFAULT_LINE.exec(RESET_SCRIPT) as RegExpExecArray)[1] as string;

describe("#770: the plan binds the trial snapshot", () => {
  it("the plan's snapshot is the reset script's default, and the committed config records it", () => {
    expect(resolveTrialSnapshot()).toBe(scriptDefault());
    expect(config().trialSnapshot).toBe(scriptDefault());
    const committed = JSON.parse(readFileSync(join(ROOT, REVIEWED_CONFIG), "utf8"));
    expect(committed.trialSnapshot).toBe(scriptDefault());
  });

  it("a default change in reset-trial-vm.sh invalidates the old plan hash", () => {
    const old = configSha256(config());
    const moved = resolveTrialSnapshot(withDefault("trial-base-v3"));
    expect(moved).toBe("trial-base-v3");
    const next = pilotConfig(PUBLISHED, DEFAULT_PACING, moved);
    expect(next.trialSnapshot).toBe("trial-base-v3");
    expect(configSha256(next)).not.toBe(old);
    // The same default gives the same hash: the snapshot is the only change.
    expect(configSha256(pilotConfig(PUBLISHED, DEFAULT_PACING, resolveTrialSnapshot()))).toBe(old);
  });

  it("the old plan hash no longer launches a plan on the moved default (live runner refuses)", async () => {
    const old = config();
    const moved = pilotConfig(PUBLISHED, DEFAULT_PACING, "trial-base-v3");
    const liveDriver = { ...fakeDriver(), simulated: false as const };
    const clock = virtualClock();
    await expect(
      runPilot({
        config: moved,
        published: PUBLISHED,
        outDir: tmp(),
        repoRoot: ROOT,
        oracleSources: SOURCES,
        driver: liveDriver,
        plannerModelId: moved.model,
        liveLaunchSha256: configSha256(old),
        sleep: clock.sleep,
        now: clock.now,
      }),
    ).rejects.toThrow(/liveLaunchSha256 equal to the approved plan's configSha256/);
  });

  it("a committed config on another snapshot is refused as drift", () => {
    const committed = JSON.parse(readFileSync(join(ROOT, REVIEWED_CONFIG), "utf8"));
    const file = join(tmp(), "c.json");
    writeFileSync(file, JSON.stringify({ ...committed, trialSnapshot: "trial-base-v3" }));
    expect(() => loadReviewedConfig(ROOT, PUBLISHED, {}, file)).toThrow(/drifted/);
    const { trialSnapshot: _dropped, ...without } = committed;
    writeFileSync(file, JSON.stringify(without));
    expect(() => loadReviewedConfig(ROOT, PUBLISHED, {}, file)).toThrow(/drifted/);
  });

  it("both A/B arms carry the plan's snapshot, so abPlanSha256 binds it too", () => {
    const loaded = loadPrereg(ROOT);
    const on = armConfig(loaded, 0, "on", PUBLISHED);
    const off = armConfig(loaded, 0, "off", PUBLISHED);
    expect(on.trialSnapshot).toBe(scriptDefault());
    expect(off.trialSnapshot).toBe(scriptDefault());
    expect(diffArmConfigs(on, off)).toEqual([]);
    expect(diffArmConfigs(on, { ...off, trialSnapshot: "trial-base-v3" })).toEqual([
      "the arms differ at trialSnapshot (only corrections may differ)",
    ]);
  });

  it("resolution fails closed: no default line, two of them, or a non-trial-base default", () => {
    expect(() => trialSnapshotFromResetScript("#!/bin/bash\n")).toThrow(/found 0/);
    expect(() =>
      trialSnapshotFromResetScript(`${RESET_SCRIPT}\nSNAPSHOT=\${1:-\${MYCO_TRIAL_SNAPSHOT:-x}}\n`),
    ).toThrow(/found 2/);
    for (const bad of ["clean-base", "m1-agent-live", "cua-c1-base", "trial-base-v0", ""])
      expect(() => trialSnapshotFromResetScript(withDefault(bad)), bad).toThrow(
        /not a Myco trial base/,
      );
    expect(() => pilotConfig(PUBLISHED, DEFAULT_PACING, "clean-base-live")).toThrow(
      /not a Myco trial base/,
    );
  });
});

// ---------------------------------------------------------------------------------------------

/** A fake `spawn` for the reset: records argv, prints a boot line, exits `code`. */
function fakeResetSpawn(code = 0) {
  const calls: { command: string; args: readonly string[] }[] = [];
  const spawn: SpawnFn = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const err = new PassThrough();
    Object.assign(child, { stdout: new PassThrough(), stderr: err, kill: () => true });
    setImmediate(() => {
      err.end("reset-trial-vm: boot class=cold first_ssh_s=120\n");
      setImmediate(() => child.emit("close", code));
    });
    return child;
  };
  return { spawn, calls };
}

describe("#770: the VM step names the plan's snapshot to the reset", () => {
  it("the real reset runs reset-trial-vm.sh with the snapshot as its one explicit argument", async () => {
    const fake = fakeResetSpawn();
    const r = await runReset({
      repoRoot: "/repo",
      snapshot: "trial-base-v2",
      spawn: fake.spawn,
      inheritLockFd: false,
      env: {},
    });
    expect(r.bootClass).toBe("cold");
    expect(fake.calls).toEqual([
      { command: "bash", args: [join("/repo", "scripts", "reset-trial-vm.sh"), "trial-base-v2"] },
    ]);
    expect(resetTrialVmArgs("/repo", "trial-base-v3")).toEqual([
      join("/repo", "scripts", "reset-trial-vm.sh"),
      "trial-base-v3",
    ]);
  });

  it("the reset refuses a snapshot that is not a trial base before spawning anything", async () => {
    const fake = fakeResetSpawn();
    for (const bad of ["", "clean-base", "m1-agent-live", "trial-base-v3;reboot"])
      await expect(
        runReset({
          repoRoot: "/repo",
          snapshot: bad,
          spawn: fake.spawn,
          inheritLockFd: false,
          env: {},
        }),
        bad,
      ).rejects.toThrow(/not a Myco trial base/);
    expect(fake.calls).toEqual([]);
  });

  it("VmTrialStep passes the plan's snapshot (not a default) to every reset", async () => {
    const seen: (string | undefined)[] = [];
    const backend: VmBackend = {
      async reset(snapshot) {
        seen.push(snapshot);
        return { bootClass: "cold" };
      },
      async deploy() {
        throw new Error("stop after the reset");
      },
      open: () => Promise.reject(new Error("unreached")),
      probeHcu: () => Promise.reject(new Error("unreached")),
      confirmHcu: () => Promise.reject(new Error("unreached")),
    };
    const task = PUBLISHED.find((t) => t.taskId === "fc-v1-001");
    if (task === undefined) throw new Error("fixture");
    for (const snap of ["trial-base-v2", "trial-base-v3"]) {
      const step = new VmTrialStep(
        { backend, repoRoot: ROOT, trialSnapshot: snap },
        {
          task,
          runId: "k",
          trialKey: "r1p-fc-v1-001-a1",
          trialDir: tmp(),
          signal: new AbortController().signal,
        },
      );
      await expect(step.prepare()).rejects.toBeInstanceOf(HarnessFault);
    }
    expect(seen).toEqual(["trial-base-v2", "trial-base-v3"]);
  });
});

// ---------------------------------------------------------------------------------------------

const rowsOf = (dir: string) => ledgerRows(loadLedger(join(dir, PROGRESS_FILE))).armRows;

describe("#770: every arm row records its snapshot; resume refuses a mismatch", () => {
  it("every row of a run records the plan's snapshot, and the row schema admits it", async () => {
    const dir = tmp();
    await dryRun(dir);
    const rows = rowsOf(dir);
    expect(rows).toHaveLength(30);
    for (const row of rows) {
      expect(row.trialSnapshot).toBe(scriptDefault());
      expect(validateSchema(row, benchmarkArmRowSchema)).toEqual([]);
    }
    expect(
      validateSchema({ ...rows[0], trialSnapshot: "clean-base" }, benchmarkArmRowSchema),
    ).not.toEqual([]);
  });

  it("an A/B-labelled row records the snapshot next to its experiment marker", async () => {
    const dir = tmp();
    const clock = virtualClock();
    const cfg = { ...config(), trials: ["fc-v1-001"] };
    await runPilot({
      config: cfg,
      published: PUBLISHED,
      outDir: dir,
      repoRoot: ROOT,
      oracleSources: SOURCES,
      driver: fakeDriver(),
      plannerModelId: PILOT_DRY_RUN_PLANNER,
      armRowLabel: { experiment: { id: "corrections-ab", stage: 0, arm: "on", seed: "s" } },
      sleep: clock.sleep,
      now: clock.now,
    });
    const [row] = rowsOf(dir);
    expect(row?.experiment).toMatchObject({ id: "corrections-ab", arm: "on" });
    expect(row?.trialSnapshot).toBe(cfg.trialSnapshot);
  });

  it("resume refuses a run directory holding a row recorded on another snapshot", async () => {
    const dir = tmp();
    await dryRun(dir, { pacing: { maxAttemptsPerTrial: 3 } });
    const path = join(dir, PROGRESS_FILE);
    const text = readFileSync(path, "utf8");
    const plan = `"trialSnapshot":"${scriptDefault()}"`;
    expect(text).toContain(plan);
    // One row (the first) says it ran on another base; the header still matches the plan.
    writeFileSync(path, text.replace(plan, `"trialSnapshot":"trial-base-v2"`));
    const driver = fakeDriver();
    await expect(dryRun(dir, { pacing: { maxAttemptsPerTrial: 3 }, driver })).rejects.toThrow(
      /1 row\(s\) not recorded on the plan's trial snapshot .*"trial-base-v2".*refusing to resume/,
    );
    expect(driver.launched).toEqual([]);
  });

  it("resume refuses a row that recorded no snapshot at all", async () => {
    const dir = tmp();
    await dryRun(dir);
    const path = join(dir, PROGRESS_FILE);
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.replace(`,"trialSnapshot":"${scriptDefault()}"`, ""));
    await expect(dryRun(dir)).rejects.toThrow(/1 row\(s\) not recorded .*: null\)/);
  });

  it("trialSnapshotMismatches: rows on the plan's snapshot and row-less ends pass (#770)", () => {
    const ends = [
      { trialKey: "a", armRow: { trialSnapshot: "trial-base-v3" } },
      { trialKey: "b", armRow: null },
      { trialKey: "c", armRow: { trialSnapshot: "trial-base-v4" } },
      { trialKey: "d", armRow: {} },
    ] as unknown as Parameters<typeof trialSnapshotMismatches>[0];
    expect(trialSnapshotMismatches(ends, "trial-base-v3")).toEqual([
      'c: "trial-base-v4"',
      "d: null",
    ]);
  });
});

// ---------------------------------------------------------------------------------------------

describe("#785 F1: the real backend's reset forwards the snapshot it is given", () => {
  /** A fake `spawn` that records argv and options, then exits 0 with a boot line. */
  function recordingSpawn() {
    const calls: { command: string; args: readonly string[]; options: SpawnOptions }[] = [];
    const spawn: SpawnFn = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter() as ChildProcess & EventEmitter;
      const err = new PassThrough();
      Object.assign(child, { stdout: new PassThrough(), stderr: err, kill: () => true });
      setImmediate(() => {
        err.end("reset-trial-vm: boot class=fast first_ssh_s=30\n");
        setImmediate(() => child.emit("close", 0));
      });
      return child;
    };
    return { spawn, calls };
  }

  it("realReset spawns reset-trial-vm.sh with exactly the snapshot it was called with", async () => {
    const fake = recordingSpawn();
    const env = { PATH: "/bin" };
    const reset = realReset({ repoRoot: "/repo", inheritLockFd: false }, fake.spawn, env);
    for (const snap of ["trial-base-v2", "trial-base-v3"])
      expect(await reset(snap)).toEqual({ bootClass: "fast" });
    expect(fake.calls.map((c) => [c.command, c.args])).toEqual([
      ["bash", [join("/repo", "scripts", "reset-trial-vm.sh"), "trial-base-v2"]],
      ["bash", [join("/repo", "scripts", "reset-trial-vm.sh"), "trial-base-v3"]],
    ]);
    expect(fake.calls.every((c) => c.options.env === env)).toBe(true);
    expect(fake.calls[0]?.options.stdio).toEqual(["ignore", "inherit", "pipe"]);
  });

  it("realReset passes the lock descriptor through only when asked, and refuses a non-trial base", async () => {
    const fake = recordingSpawn();
    await realReset({ repoRoot: "/r", inheritLockFd: true }, fake.spawn, {})("trial-base-v4");
    const stdio = fake.calls[0]?.options.stdio;
    expect(Array.isArray(stdio) && stdio[9]).toBe(9);
    await expect(
      realReset({ repoRoot: "/r", inheritLockFd: false }, fake.spawn, {})("clean-base"),
    ).rejects.toThrow(/not a Myco trial base/);
    expect(fake.calls).toHaveLength(1);
  });

  it("realVmBackend's reset IS realReset over its own spawn (the one wiring line)", () => {
    // realVmBackend refuses to be built under a test runner, so its one wiring line is pinned
    // here: the backend's reset is the closure the tests above drive, with no other reset.
    const src = readFileSync(join(ROOT, "src/pilot/vm-capture.ts"), "utf8");
    const start = src.indexOf("export function realVmBackend(");
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start, src.indexOf("\n}\n", start));
    expect(body.match(/\breset\b\s*[:(]/g)).toEqual(["reset:"]);
    expect(body).toContain("    reset: realReset(opts, spawn),\n");
    expect(body).not.toContain("runReset(");
  });
});

describe("#785 nit 3: the plan's trial bases are the reset script's", () => {
  const caseLine = RESET_SCRIPT.split("\n").find((l) => /^\s+clean-base\|.*\) ;;$/.test(l));
  const envLine = RESET_SCRIPT.split("\n").find((l) =>
    l.startsWith(`if [ "$#" -eq 0 ] && [ -n "\${MYCO_TRIAL_SNAPSHOT:-}" ]`),
  );
  const bases = (line: string | undefined) =>
    [...new Set((line ?? "").match(/trial-base-v[0-9]+/g) ?? [])].sort();

  it("TRIAL_BASES equals the trial bases reset-trial-vm.sh allowlists (restore and default)", () => {
    expect(caseLine).toBeDefined();
    expect(envLine).toBeDefined();
    expect(bases(caseLine)).toEqual([...TRIAL_BASES].sort());
    expect(bases(envLine)).toEqual([...TRIAL_BASES].sort());
    expect(TRIAL_BASES).toContain(scriptDefault());
  });

  it("the plan refuses a name the pattern admits but the script would refuse", () => {
    for (const ok of TRIAL_BASES) expect(checkTrialSnapshot(ok)).toBe(ok);
    for (const bad of ["trial-base-v1", "trial-base-v5", "trial-base-v9", "trial-base-v40"]) {
      expect(TRIAL_SNAPSHOT_PATTERN.test(bad), bad).toBe(true);
      expect(() => checkTrialSnapshot(bad), bad).toThrow(/not one of the trial bases/);
      expect(() => pilotConfig(PUBLISHED, DEFAULT_PACING, bad), bad).toThrow(
        /not one of the trial bases/,
      );
      expect(() => trialSnapshotFromResetScript(withDefault(bad)), bad).toThrow(
        /not one of the trial bases/,
      );
    }
  });
});

describe("#785 F4: exported rows are checked against the arm config's snapshot", () => {
  const PLAN = scriptDefault();
  /** fc-v1 rows with a Claude planner and corrections off (the A/B fixture's OFF arm, unlabelled). */
  const offArm = (snap: string | null) => {
    const { off } = stage0Arms();
    const arm = off.arm.map(({ experiment: _e, ...r }) =>
      snap === null ? r : { ...r, trialSnapshot: snap },
    );
    return { arm: arm as Record<string, unknown>[], grades: off.grades };
  };
  const opts = (arm: readonly Record<string, unknown>[]) => ({
    expectTrials: { "myco-gate": arm.length },
    expectUnregistrable: {
      "myco-gate": arm.filter((r) => (r.gate as { unregistrable?: boolean }).unregistrable).length,
    },
  });
  /**
   * Tamper the LAST row (#948 round 1, D1): "every row" must hold beyond row 0, so a check
   * that reads only the first row fails these tests.
   */
  const edit = (
    arm: readonly Record<string, unknown>[],
    f: (r: Record<string, unknown>) => Record<string, unknown>,
  ) => [...arm.slice(0, -1), f(arm[arm.length - 1] as Record<string, unknown>)];
  const lastKey = (arm: readonly Record<string, unknown>[]) =>
    String(arm[arm.length - 1]?.trialKey);

  it("rows on the arm config's snapshot pass, as plumbing and as evidence", () => {
    const { arm, grades } = offArm(PLAN);
    expect(checkBenchmark(arm, grades, { ...opts(arm), trialSnapshot: PLAN }).errors).toEqual([]);
    expect(
      checkBenchmark(arm, grades, { ...opts(arm), trialSnapshot: PLAN, evidence: true }).errors,
    ).toEqual([]);
  });

  it("a row on another snapshot, or with none, is refused when the arm config's is given", () => {
    const { arm, grades } = offArm(PLAN);
    const other = edit(arm, (r) => ({ ...r, trialSnapshot: "trial-base-v2" }));
    const errs = checkBenchmark(other, grades, { ...opts(arm), trialSnapshot: PLAN }).errors;
    expect(errs).toEqual([
      `1 row(s) not recorded on the arm config's trial snapshot ${PLAN} (${lastKey(arm)}: "trial-base-v2")`,
    ]);
    // Under evidence too: the off row is refused, and is the only snapshot refusal.
    expect(
      checkBenchmark(other, grades, { ...opts(arm), trialSnapshot: PLAN, evidence: true }).errors,
    ).toEqual([
      `1 row(s) not recorded on the arm config's trial snapshot ${PLAN} (${lastKey(arm)}: "trial-base-v2")`,
    ]);
    const none = edit(arm, ({ trialSnapshot: _s, ...r }) => r);
    expect(checkBenchmark(none, grades, { ...opts(arm), trialSnapshot: PLAN }).errors).toEqual([
      `1 row(s) not recorded on the arm config's trial snapshot ${PLAN} (${lastKey(arm)}: null)`,
    ]);
    // Without an arm config the plumbing check reads neither (unchanged behaviour).
    expect(checkBenchmark(other, grades, opts(arm)).errors).toEqual([]);
  });

  it("trialSnapshotRowsError reads raw rows: a non-object or schema-invalid row counts as off", () => {
    expect(trialSnapshotRowsError([{ trialSnapshot: PLAN }], PLAN)).toBeNull();
    expect(
      trialSnapshotRowsError(
        [null, 7, { trialKey: "k", trialSnapshot: 4 }, { trialSnapshot: PLAN }],
        PLAN,
      ),
    ).toBe(
      `3 row(s) not recorded on the arm config's trial snapshot ${PLAN} (undefined: null, undefined: null, k: 4)`,
    );
    // #948 N1: exact string, never a coercion. A snapshot that stringifies to the plan's name
    // (an array holding it, a boxed string) is off.
    expect(
      trialSnapshotRowsError(
        [
          { trialKey: "a", trialSnapshot: PLAN },
          { trialKey: "b", trialSnapshot: [PLAN] },
          { trialKey: "c", trialSnapshot: { toString: () => PLAN } },
        ],
        PLAN,
      ),
    ).toBe(
      `2 row(s) not recorded on the arm config's trial snapshot ${PLAN} (b: ${JSON.stringify([PLAN])}, c: {})`,
    );
  });

  it("evidence refuses rows that record a snapshot when no arm config's snapshot is given", () => {
    const { arm, grades } = offArm(PLAN);
    const errs = checkBenchmark(arm, grades, { ...opts(arm), evidence: true }).errors;
    expect(errs).toEqual([
      `${arm.length} row(s) record a trialSnapshot (${String(arm[0]?.trialKey)}), but no arm config's snapshot was given to check them against (--run-config): never evidence unchecked`,
    ]);
    // Rows from runners that record no snapshot are not touched by this rule.
    const bare = offArm(null);
    expect(
      checkBenchmark(bare.arm, bare.grades, { ...opts(bare.arm), evidence: true }).errors,
    ).toEqual([]);
    // #948 D1: one row past the first that records a snapshot is enough to refuse.
    const mid = Math.floor(bare.arm.length / 2);
    expect(mid).toBeGreaterThan(0);
    const oneRecorded = bare.arm.map((r, i) => (i === mid ? { ...r, trialSnapshot: PLAN } : r));
    expect(
      checkBenchmark(oneRecorded, bare.grades, { ...opts(bare.arm), evidence: true }).errors,
    ).toEqual([
      `1 row(s) record a trialSnapshot (${String(bare.arm[mid]?.trialKey)}), but no arm config's snapshot was given to check them against (--run-config): never evidence unchecked`,
    ]);
  });

  it("benchmark-check --run-config binds the rows; --evidence without it refuses snapshot rows", () => {
    const dir = tmp();
    const { arm, grades } = offArm(PLAN);
    const write = (name: string, rows: readonly unknown[]) => {
      writeFileSync(join(dir, name), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
      return join(dir, name);
    };
    const gradesFile = write("grades.jsonl", grades);
    const cfgFile = join(dir, "run-config.json");
    writeFileSync(cfgFile, JSON.stringify(config()));
    const unreg = String(opts(arm).expectUnregistrable["myco-gate"]);
    const cli = (armFile: string, extra: string[]) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/benchmark-check.ts",
          "--arm",
          armFile,
          "--grades",
          gradesFile,
          "--expect",
          `myco-gate=${arm.length}`,
          "--expect-unregistrable",
          `myco-gate=${unreg}`,
          ...extra,
        ],
        { cwd: ROOT, encoding: "utf8" },
      );
    const good = write("arm.jsonl", arm);
    expect(cli(good, ["--run-config", cfgFile]).status).toBe(0);
    // --evidence also binds the whole fc-v1 task set, which these 30 rows are not, so both
    // exit 1; only the run without --run-config carries the snapshot refusal.
    const errorsOf = (r: { stdout: string }) => JSON.parse(r.stdout).errors as string[];
    const evCfg = cli(good, ["--run-config", cfgFile, "--evidence"]);
    expect(errorsOf(evCfg).filter((e) => /trialSnapshot|trial snapshot/.test(e))).toEqual([]);
    const evNoCfg = cli(good, ["--evidence"]);
    expect(evNoCfg.status).toBe(1);
    expect(errorsOf(evNoCfg).filter((e) => /trialSnapshot|trial snapshot/.test(e))).toEqual([
      `${arm.length} row(s) record a trialSnapshot (${String(arm[0]?.trialKey)}), but no arm config's snapshot was given to check them against (--run-config): never evidence unchecked`,
    ]);
    const bad = write(
      "arm-other.jsonl",
      edit(arm, (r) => ({ ...r, trialSnapshot: "trial-base-v2" })),
    );
    const refused = cli(bad, ["--run-config", cfgFile]);
    expect(refused.status).toBe(1);
    expect(errorsOf(refused)).toContain(
      `1 row(s) not recorded on the arm config's trial snapshot ${PLAN} (${lastKey(arm)}: "trial-base-v2")`,
    );
    // A run config that names no trial base is a usage error, never a silent skip.
    for (const [content, why] of [
      ["{not json", /not a readable JSON file/],
      [
        JSON.stringify({ ...config(), trialSnapshot: "trial-base-v9" }),
        /"trial-base-v9" is not a Myco trial base/,
      ],
      [JSON.stringify({ trials: [] }), /null is not a Myco trial base/],
    ] as const) {
      writeFileSync(cfgFile, content);
      const r = cli(good, ["--run-config", cfgFile]);
      expect(r.status, content).toBe(2);
      expect(r.stderr).toMatch(why);
    }
    // A bare --run-config (no path, or another flag where the path goes) exits 2 too.
    for (const extra of [["--run-config"], ["--run-config", "--evidence"]]) {
      const r = cli(good, extra);
      expect(r.status, extra.join(" ")).toBe(2);
      expect(r.stderr).toMatch(/--run-config needs a run-config\.json path/);
    }
  }, 60_000);

  it("the corrections A/B analysis binds each arm's rows to its run config's snapshot", () => {
    const arms = stage0Arms();
    const withSnap = (rows: readonly BenchmarkArmRow[], snap: string) =>
      rows.map((r) => ({ ...r, trialSnapshot: snap }));
    const input = (offRows: readonly unknown[], cfgSnap: unknown) => ({
      on: { arm: withSnap(arms.on.arm, PLAN), grades: arms.on.grades },
      off: { arm: offRows, grades: arms.off.grades },
      runConfigs: {
        on: { ...abConfig("on"), trialSnapshot: cfgSnap },
        off: { ...abConfig("off"), trialSnapshot: cfgSnap },
      },
    });
    const snapErrors = (r: { errors: readonly string[] }) =>
      r.errors.filter((e) => /trial snapshot/.test(e));
    const good = withSnap(arms.off.arm, PLAN);
    expect(snapErrors(checkCorrectionsAb(input(good, PLAN), { stage: 0 }))).toEqual([]);
    // The LAST row is tampered (#948 round 1, D1): every row is checked, not just the first.
    const last = good[good.length - 1] as BenchmarkArmRow;
    const other = [...good.slice(0, -1), { ...last, trialSnapshot: "trial-base-v2" }];
    expect(snapErrors(checkCorrectionsAb(input(other, PLAN), { stage: 0 }))).toEqual([
      `corrections-OFF ledger: 1 row(s) not recorded on the arm config's trial snapshot ${PLAN} (${last.trialKey}: "trial-base-v2")`,
    ]);
    // A run config whose snapshot is not a string binds nothing: every row is refused.
    expect(snapErrors(checkCorrectionsAb(input(good, 4), { stage: 0 }))).toHaveLength(2);
    // Not even one that would stringify to the plan's name (an array holding it).
    expect(snapErrors(checkCorrectionsAb(input(good, [PLAN]), { stage: 0 }))).toHaveLength(2);
    // #948 N3: run configs that record no snapshot cannot bind rows that record one, so such
    // rows (here mixing bases) are refused per arm, never checked unbound.
    const unbound = (onRows: readonly unknown[], offRows: readonly unknown[]) =>
      snapErrors(
        checkCorrectionsAb(
          {
            ...input(offRows, PLAN),
            on: { arm: onRows, grades: arms.on.grades },
            runConfigs: { on: abConfig("on"), off: abConfig("off") },
          },
          { stage: 0 },
        ),
      );
    const onSnap = withSnap(arms.on.arm, PLAN);
    expect(unbound(onSnap, other)).toEqual([
      `corrections-ON ledger: ${onSnap.length} row(s) record a trialSnapshot (${onSnap[0]?.trialKey}), but the ON run config records no trial snapshot to bind them to`,
      `corrections-OFF ledger: ${other.length} row(s) record a trialSnapshot (${other[0]?.trialKey}), but the OFF run config records no trial snapshot to bind them to`,
    ]);
    // One row past the first is enough.
    const mid = Math.floor(arms.off.arm.length / 2);
    const oneOff = arms.off.arm.map((r, i) => (i === mid ? { ...r, trialSnapshot: PLAN } : r));
    expect(unbound(arms.on.arm, oneOff)).toEqual([
      `corrections-OFF ledger: 1 row(s) record a trialSnapshot (${arms.off.arm[mid]?.trialKey}), but the OFF run config records no trial snapshot to bind them to`,
    ]);
    // Rows and configs that both record none (other producers) are unchanged: no refusal.
    expect(unbound(arms.on.arm, arms.off.arm)).toEqual([]);
  });

  it("#948 N2: each arm's rows bind to ITS OWN run config's snapshot, not the other arm's", () => {
    const arms = stage0Arms();
    const withSnap = (rows: readonly BenchmarkArmRow[], snap: string) =>
      rows.map((r) => ({ ...r, trialSnapshot: snap }));
    const OTHER = "trial-base-v2";
    expect(OTHER).not.toBe(PLAN);
    const run = (offRows: readonly unknown[]) =>
      checkCorrectionsAb(
        {
          on: { arm: withSnap(arms.on.arm, PLAN), grades: arms.on.grades },
          off: { arm: offRows, grades: arms.off.grades },
          runConfigs: {
            on: { ...abConfig("on"), trialSnapshot: PLAN },
            off: { ...abConfig("off"), trialSnapshot: OTHER },
          },
        },
        { stage: 0 },
      ).errors;
    // OFF rows on the OFF config's snapshot: no snapshot refusal (the arms' configs still
    // differ, which the parity check refuses on its own).
    const offOnOther = run(withSnap(arms.off.arm, OTHER));
    expect(offOnOther.filter((e) => /trial snapshot/.test(e))).toEqual([]);
    expect(offOnOther).toContain("the arms ran differently apart from corrections: trialSnapshot");
    // OFF rows on the ON config's snapshot: every OFF row is refused against OFF's own.
    const offOnPlan = run(withSnap(arms.off.arm, PLAN));
    expect(offOnPlan.filter((e) => /trial snapshot/.test(e))).toEqual([
      expect.stringMatching(
        new RegExp(
          `^corrections-OFF ledger: ${arms.off.arm.length} row\\(s\\) not recorded on the arm config's trial snapshot ${OTHER} `,
        ),
      ),
    ]);
  });
});
