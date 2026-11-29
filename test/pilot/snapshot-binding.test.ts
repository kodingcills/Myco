/**
 * #770 (#762 F1): the trial snapshot is part of the pilot and A/B plans. The plan resolves it
 * from `reset-trial-vm.sh`'s default, so a default change changes the plan hash; the VM step
 * names it to the reset explicitly; every arm row records it; and resume refuses a row
 * recorded on another snapshot. Fakes only: no VM, no `claude`, no network.
 */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { benchmarkArmRowSchema } from "../../schemas/benchmark-ledger.ts";
import { validateSchema } from "../../schemas/validate.ts";
import { armConfig, diffArmConfigs, loadPrereg } from "../../src/pilot/ab.ts";
import type { SpawnFn } from "../../src/pilot/claude-transport.ts";
import {
  configSha256,
  DEFAULT_PACING,
  pilotConfig,
  RESET_TRIAL_VM_SCRIPT,
  resolveTrialSnapshot,
  trialSnapshotFromResetScript,
} from "../../src/pilot/config.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import { ledgerRows, loadLedger, PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import { loadReviewedConfig, REVIEWED_CONFIG } from "../../src/pilot/reviewed.ts";
import { HarnessFault, runPilot, trialSnapshotMismatches } from "../../src/pilot/runner.ts";
import {
  resetTrialVmArgs,
  runReset,
  type VmBackend,
  VmTrialStep,
} from "../../src/pilot/vm-capture.ts";
import { dryRun } from "./dry-run-helper.ts";
import { config, PUBLISHED, ROOT, SOURCES, tmp } from "./helpers.ts";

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
    const moved = resolveTrialSnapshot(withDefault("trial-base-v9"));
    expect(moved).toBe("trial-base-v9");
    const next = pilotConfig(PUBLISHED, DEFAULT_PACING, moved);
    expect(next.trialSnapshot).toBe("trial-base-v9");
    expect(configSha256(next)).not.toBe(old);
    // The same default gives the same hash: the snapshot is the only change.
    expect(configSha256(pilotConfig(PUBLISHED, DEFAULT_PACING, resolveTrialSnapshot()))).toBe(old);
  });

  it("the old plan hash no longer launches a plan on the moved default (live runner refuses)", async () => {
    const old = config();
    const moved = pilotConfig(PUBLISHED, DEFAULT_PACING, "trial-base-v9");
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
    writeFileSync(file, JSON.stringify({ ...committed, trialSnapshot: "trial-base-v9" }));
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
    expect(diffArmConfigs(on, { ...off, trialSnapshot: "trial-base-v9" })).toEqual([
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
      snapshot: "trial-base-v7",
      spawn: fake.spawn,
      inheritLockFd: false,
      env: {},
    });
    expect(r.bootClass).toBe("cold");
    expect(fake.calls).toEqual([
      { command: "bash", args: [join("/repo", "scripts", "reset-trial-vm.sh"), "trial-base-v7"] },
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
    for (const snap of ["trial-base-v7", "trial-base-v3"]) {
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
    expect(seen).toEqual(["trial-base-v7", "trial-base-v3"]);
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

  it("trialSnapshotMismatches: rows on the plan's snapshot and row-less ends pass", () => {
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
