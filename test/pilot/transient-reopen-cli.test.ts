/**
 * #606 item 5 through the CLI the runbook names: `m2-r1-pilot.ts reopen-transient`. Usage errors
 * exit 2, a refusal exits 3 and writes nothing, and a capped trial is re-opened (one line
 * appended). The trap `claude` is first on PATH, VITEST=1, the env is minimal and every call has
 * a timeout (#604 F3). No `claude`, no model, no VM.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HarnessFault } from "../../src/pilot/claude-cli.ts";
import { configSha256 } from "../../src/pilot/config.ts";
import { fakeDriver, virtualClock } from "../../src/pilot/dry-run.ts";
import { PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import { loadReviewedConfig } from "../../src/pilot/reviewed.ts";
import { LOCK_FILE, PAUSE_FILE, runPilot } from "../../src/pilot/runner.ts";
import { trapClaude } from "../trap-claude.ts";
import { PUBLISHED, ROOT, SOURCES, tmp } from "./helpers.ts";

const trap = trapClaude("myco-reopen-trap-");
const CLI = join(ROOT, "scripts", "m2-r1-pilot.ts");
const cli = (args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], {
    cwd: ROOT,
    env: trap.env(),
    encoding: "utf8",
    timeout: 45_000,
    killSignal: "SIGKILL",
  });

const TASK = "fc-v1-001";

/** A live run directory (the reviewed config, a fake live driver) whose trial is capped. */
async function capped(): Promise<string> {
  const out = tmp();
  const cfg = loadReviewedConfig(ROOT, PUBLISHED);
  for (const pause of [true, false]) {
    const clock = virtualClock();
    await runPilot({
      config: cfg,
      published: PUBLISHED,
      outDir: out,
      repoRoot: ROOT,
      oracleSources: SOURCES,
      driver: {
        ...fakeDriver({
          beforeAgent: () => {
            if (pause) writeFileSync(join(out, PAUSE_FILE), "");
            throw new HarnessFault("rate-limit", "API Error: 429");
          },
        }),
        simulated: false,
      },
      plannerModelId: cfg.model,
      liveLaunchSha256: configSha256(cfg),
      only: [TASK],
      sleep: clock.sleep,
      now: clock.now,
    });
    rmSync(join(out, PAUSE_FILE), { force: true });
  }
  return out;
}

describe("#606 item 5: m2-r1-pilot.ts reopen-transient", () => {
  it("usage: every flag is required (exit 2)", { timeout: 60_000 }, () => {
    const r = cli(["reopen-transient", "--out", tmp(), "--task", TASK]);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/reopen-transient needs --out DIR --task TASK_ID --lead-decision/);
  });

  it("refuses a trial that is not capped (exit 3), writing nothing", {
    timeout: 60_000,
  }, async () => {
    const out = await capped();
    const before = readFileSync(join(out, PROGRESS_FILE), "utf8");
    const r = cli([
      "reopen-transient",
      "--out",
      out,
      "--task",
      "fc-v1-002",
      "--lead-decision",
      "ruling",
      "--operator",
      "owner",
    ]);
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toMatch(/refusing to re-open fc-v1-002: the trial is not started/);
    expect(readFileSync(join(out, PROGRESS_FILE), "utf8")).toBe(before);
  });

  it("re-opens a capped trial: one transient-reopen line, exit 0", {
    timeout: 60_000,
  }, async () => {
    const out = await capped();
    const before = readFileSync(join(out, PROGRESS_FILE), "utf8");
    const r = cli([
      "reopen-transient",
      "--out",
      out,
      "--task",
      TASK,
      "--lead-decision",
      "lead ruling (link)",
      "--operator",
      "vm owner",
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ taskId: TASK, afterAttempt: 2, transientBefore: 2 });
    const after = readFileSync(join(out, PROGRESS_FILE), "utf8");
    expect(after.startsWith(before)).toBe(true);
    const added = after.slice(before.length).trimEnd().split("\n");
    expect(added).toHaveLength(1);
    expect(JSON.parse(added[0] as string)).toMatchObject({
      event: "transient-reopen",
      taskId: TASK,
      leadDecision: "lead ruling (link)",
      operator: "vm owner",
    });
  });

  it("#890 D2: a live runner holding pilot.lock is a refusal (exit 3), ledger and lock bytes unchanged", {
    timeout: 60_000,
  }, async () => {
    const out = await capped();
    // A live pid (this test process) holds the run directory, as a running `launch` would.
    const lock = join(out, LOCK_FILE);
    writeFileSync(lock, `${process.pid}\n`);
    const before = readFileSync(join(out, PROGRESS_FILE));
    const files = readdirSync(out).sort();
    const r = cli([
      "reopen-transient",
      "--out",
      out,
      "--task",
      TASK,
      "--lead-decision",
      "lead ruling (link)",
      "--operator",
      "vm owner",
    ]);
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toMatch(
      new RegExp(`refusing to re-open ${TASK}: .*another pilot runner \\(pid ${process.pid}\\)`),
    );
    expect(readFileSync(join(out, PROGRESS_FILE)).equals(before)).toBe(true);
    // The holder's lock is left as it was, and nothing else was written.
    expect(readFileSync(lock, "utf8")).toBe(`${process.pid}\n`);
    expect(readdirSync(out).sort()).toEqual(files);
  });
});
