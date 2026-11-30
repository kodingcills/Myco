/**
 * #606 S3, S4 and item 5 (live driver follow-ups from #598): the ledger-durable transient cap
 * (at most one extra cold reset per trial, in total; lead ruling, PR #598 round 2, D3).
 *
 *  - S4: one transient limit, then PAUSE, then a resume with default pacing gives the trial
 *    exactly `a1` and `a2` (the verifier's test that kills mutant V8, "`transientFaultCounts`
 *    records only counts >= 2").
 *  - S3: a torn `end` line that may have recorded a rate limit still counts after resume closes
 *    the attempt as a `crash`; a torn end that positively names another outcome does not.
 *  - Item 5: the lead-approved re-open (`reopenTransientTrial`) grants exactly one more
 *    transient re-run, and refuses (writing nothing) unless the trial is capped now; and the
 *    same through the CLI the runbook names, `m2-r1-pilot.ts reopen-transient` (usage errors
 *    exit 2, a refusal exits 3 and writes nothing). The CLI cases were a file of their own
 *    before #890 round 3 (B2: the draft CI plan's related-test cap for `src/pilot/runner.ts`).
 *  - #604 N4 / #606 S3: a rate-limit `end` line is in the file before the back-off sleep starts
 *    (`ledger-fsync.test.ts` pins that every append is fsynced before it returns).
 *
 * Every run is a non-simulated fake driver on a virtual clock: no `claude`, no model, no VM. The
 * CLI runs with the trap `claude` first on PATH, VITEST=1, a minimal env and a timeout (#604 F3).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HarnessFault } from "../../src/pilot/claude-cli.ts";
import { configSha256, type PacingConfig } from "../../src/pilot/config.ts";
import { fakeDriver, virtualClock } from "../../src/pilot/dry-run.ts";
import {
  ATTEMPT_SCHEMA,
  AttemptLedger,
  loadLedger,
  PROGRESS_FILE,
  R1_ATTEMPT_LEDGER_FILE,
  readTornEnd,
  transientFaultCounts,
} from "../../src/pilot/ledger.ts";
import { loadReviewedConfig } from "../../src/pilot/reviewed.ts";
import { LOCK_FILE, PAUSE_FILE, type PilotDriver, runPilot } from "../../src/pilot/runner.ts";
import { reopenTransientTrial, TransientReopenRefusal } from "../../src/pilot/transient-reopen.ts";
import { trapClaude } from "../trap-claude.ts";
import { config, dryRun, PUBLISHED, ROOT, SOURCES, tmp } from "./helpers.ts";

const TASK = "fc-v1-001";
const MODEL = "claude-sonnet-5-5";

type Behaviour = (trialKey: string, outDir: string) => void;

/** A live (non-simulated) fake driver whose agent step runs `before` first. */
function liveDriver(before: Behaviour, outDir: string, launched: string[]): PilotDriver {
  return {
    ...fakeDriver({
      beforeAgent: (ctx) => {
        launched.push(ctx.trialKey);
        before(ctx.trialKey, outDir);
      },
    }),
    simulated: false,
  };
}

async function run(outDir: string, before: Behaviour, pacing: Partial<PacingConfig> = {}) {
  const cfg = config(pacing);
  const clock = virtualClock();
  const launched: string[] = [];
  const result = await runPilot({
    config: cfg,
    published: PUBLISHED,
    outDir,
    repoRoot: ROOT,
    oracleSources: SOURCES,
    driver: liveDriver(before, outDir, launched),
    plannerModelId: MODEL,
    liveLaunchSha256: configSha256(cfg),
    only: [TASK],
    sleep: clock.sleep,
    now: clock.now,
  });
  return { result, launched };
}

const rateLimit: Behaviour = () => {
  throw new HarnessFault("rate-limit", "API Error: 429");
};
/** A rate limit, with a PAUSE written first: the run stops before its next start. */
const rateLimitThenPause: Behaviour = (_key, outDir) => {
  writeFileSync(join(outDir, PAUSE_FILE), "");
  throw new HarnessFault("rate-limit", "API Error: 429");
};
const decides: Behaviour = () => {};
const unpause = (outDir: string) => rmSync(join(outDir, PAUSE_FILE), { force: true });
const ledgerPath = (outDir: string) => join(outDir, PROGRESS_FILE);
const keys = (outDir: string) =>
  (loadLedger(ledgerPath(outDir)).byTask.get(TASK) ?? []).map((a) => a.start.trialKey);

describe("#606 S4: one transient limit, PAUSE, resume with default pacing (kills V8)", () => {
  it("gives the trial exactly a1 and a2, then caps it", async () => {
    const out = tmp();
    const first = await run(out, rateLimitThenPause);
    expect(first.launched).toEqual([`r1p-${TASK}-a1`]);
    expect(first.result).toMatchObject({ status: "paused", transientCapped: [] });
    unpause(out);
    const second = await run(out, rateLimit);
    // The ledger holds one limit (count 1): the resume runs ONE more attempt, whose limit caps
    // the trial. Under V8 (counts below 2 dropped) it would run a2 AND a3.
    expect(second.launched).toEqual([`r1p-${TASK}-a2`]);
    expect(second.result).toMatchObject({ status: "paused", transientCapped: [TASK] });
    expect(second.result.reason).toMatch(/no further cold reset/);
    const third = await run(out, rateLimit);
    expect(third.launched).toEqual([]);
    expect(third.result).toMatchObject({ status: "paused", transientCapped: [TASK] });
    expect(keys(out)).toEqual([`r1p-${TASK}-a1`, `r1p-${TASK}-a2`]);
  });
});

describe("#604 N4 / #606 S3: the rate-limit end line is written before the back-off", () => {
  it("when the back-off sleep starts, the ledger's last line is a1's rate-limit end", async () => {
    const out = tmp();
    const cfg = config();
    const clock = virtualClock();
    const atSleep: string[] = [];
    let n = 0;
    await runPilot({
      config: cfg,
      published: PUBLISHED,
      outDir: out,
      repoRoot: ROOT,
      oracleSources: SOURCES,
      driver: liveDriver(
        () => {
          if (++n === 1) throw new HarnessFault("rate-limit", "API Error: 429");
        },
        out,
        [],
      ),
      plannerModelId: MODEL,
      liveLaunchSha256: configSha256(cfg),
      only: [TASK],
      sleep: async (ms) => {
        // The file as it stands when the back-off begins (each append fsyncs before returning).
        atSleep.push(readFileSync(ledgerPath(out), "utf8"));
        await clock.sleep(ms);
      },
      now: clock.now,
    });
    expect(atSleep.length).toBeGreaterThan(0);
    const last = (atSleep[0] as string).trimEnd().split("\n").pop() as string;
    expect(JSON.parse(last)).toMatchObject({
      event: "end",
      trialKey: `r1p-${TASK}-a1`,
      harnessClass: "rate-limit",
    });
  });
});

/** Cut the ledger's last line to its first `keep` bytes and drop the newline: a torn end. */
function tearLastLine(outDir: string, cut: (line: string) => string): string {
  const text = readFileSync(ledgerPath(outDir), "utf8");
  const lines = text.trimEnd().split("\n");
  const last = lines.pop() as string;
  expect(JSON.parse(last)).toMatchObject({ event: "end" });
  const torn = cut(last);
  writeFileSync(ledgerPath(outDir), `${lines.join("\n")}\n${torn}`);
  return torn;
}

const at =
  (needle: string, extra = 0) =>
  (line: string) => {
    const i = line.indexOf(needle);
    expect(i).toBeGreaterThan(0);
    return line.slice(0, i + extra);
  };

describe("#606 S3: a torn end line that may hold a rate limit still counts", () => {
  const mayHoldLimit: readonly (readonly [string, (line: string) => string])[] = [
    ["cut inside the class value", at('"harnessClass":"rate-limit"', 20)],
    ["cut before the class", at('"harnessClass"')],
    ["cut before the outcome", at('"outcome"')],
    ["cut inside the trial key", at('"trialKey":"', 18)],
    ["cut right after the event", at('"trialKey"')],
    ["cut inside the schema", (line) => line.slice(0, 12)],
  ];
  for (const [name, cut] of mayHoldLimit)
    it(`${name}: resume closes a1 as a crash, a2's limit caps the trial (no a3)`, async () => {
      const out = tmp();
      await run(out, rateLimitThenPause);
      tearLastLine(out, cut);
      unpause(out);
      const r = await run(out, rateLimit);
      expect(r.launched).toEqual([`r1p-${TASK}-a2`]);
      expect(r.result).toMatchObject({ status: "paused", transientCapped: [TASK] });
      const list = loadLedger(ledgerPath(out)).byTask.get(TASK) ?? [];
      expect(list.map((a) => a.end?.harnessClass)).toEqual(["crash", "rate-limit"]);
      expect(list[0]?.end?.recovered).toBe(true);
      // Durable: a later resume still counts the torn limit and does not start the trial.
      const again = await run(out, rateLimit);
      expect(again.launched).toEqual([]);
      expect(again.result).toMatchObject({ transientCapped: [TASK] });
    });

  it("a torn end that names another class is not a limit: a2 and a3 run as before", async () => {
    const out = tmp();
    await run(out, (_k, o) => {
      writeFileSync(join(o, PAUSE_FILE), "");
      throw new HarnessFault("timeout", "slow");
    });
    tearLastLine(out, at('"recovered"'));
    unpause(out);
    const r = await run(out, rateLimit);
    expect(r.launched).toEqual([`r1p-${TASK}-a2`, `r1p-${TASK}-a3`]);
    expect(r.result).toMatchObject({ transientCapped: [TASK] });
  });

  it("a torn decided end is not a limit", () => {
    expect(
      readTornEnd(
        `{"schema":"${ATTEMPT_SCHEMA}","event":"end","trialKey":"r1p-x-a1","outcome":"decided","harnessCl`,
      ),
    ).toEqual({ key: "r1p-x-a1", complete: true, mayBeLimit: false });
    expect(
      readTornEnd(
        `{"schema":"${ATTEMPT_SCHEMA}","event":"end","trialKey":"r1p-x-a1","outcome":"harness-fault","harnessClass":null,`,
      ),
    ).toEqual({ key: "r1p-x-a1", complete: true, mayBeLimit: false });
  });

  it("a torn start or header is not an end", () => {
    expect(
      readTornEnd(`{"schema":"${ATTEMPT_SCHEMA}","event":"start","taskId":"fc-v1-001","att`),
    ).toBeNull();
    expect(readTornEnd(`{"schema":"myco.pilot.header/1","configSha`)).toBeNull();
  });

  it("a key cut by the tear matches only the attempts it is a prefix of", () => {
    const rec = (key: string) => ({
      start: { trialKey: key } as never,
      end: null,
    });
    const torn = readTornEnd(
      `{"schema":"${ATTEMPT_SCHEMA}","event":"end","trialKey":"r1p-fc-v1-001-`,
    );
    expect(torn).toEqual({ key: "r1p-fc-v1-001-", complete: false, mayBeLimit: true });
    const byTask = new Map([
      ["fc-v1-001", [rec("r1p-fc-v1-001-a1")]],
      ["fc-v1-002", [rec("r1p-fc-v1-002-a1")]],
    ]);
    expect([...transientFaultCounts(byTask, [torn as never])]).toEqual([["fc-v1-001", 1]]);
    // A complete key matches that attempt only (a1 is not a prefix match for a10).
    const exact = readTornEnd(
      `{"schema":"${ATTEMPT_SCHEMA}","event":"end","trialKey":"r1p-fc-v1-001-a1","outc`,
    );
    const ten = new Map([["fc-v1-001", [rec("r1p-fc-v1-001-a10")]]]);
    expect([...transientFaultCounts(ten, [exact as never])]).toEqual([]);
  });

  it("the writer's end line has the field order readTornEnd relies on", () => {
    const out = tmp();
    const ledger = new AttemptLedger(ledgerPath(out), false);
    ledger.end({
      trialKey: "r1p-x-a1",
      outcome: "harness-fault",
      harnessClass: "rate-limit",
      recovered: false,
      armRow: null,
      cost: null,
    });
    const line = readFileSync(ledgerPath(out), "utf8");
    expect(
      line.startsWith(
        `{"schema":"${ATTEMPT_SCHEMA}","event":"end","trialKey":"r1p-x-a1","outcome":"harness-fault","harnessClass":"rate-limit",`,
      ),
    ).toBe(true);
    expect(readTornEnd(line.slice(0, -10))).toEqual({
      key: "r1p-x-a1",
      complete: true,
      mayBeLimit: true,
    });
  });
});

/** A trial capped after a1 and a2, both rate limits (the S4 shape). */
async function cappedRun(): Promise<string> {
  const out = tmp();
  await run(out, rateLimitThenPause);
  unpause(out);
  const r = await run(out, rateLimit);
  expect(r.result).toMatchObject({ transientCapped: [TASK] });
  return out;
}

const reopen = (outDir: string, over: Partial<Parameters<typeof reopenTransientTrial>[0]> = {}) =>
  reopenTransientTrial({
    outDir,
    taskId: TASK,
    leadDecision: "lead ruling 2026-11-29 (link)",
    operator: "vm owner",
    maxAttemptsPerTrial: 3,
    ...over,
  });

describe("#606 item 5: the lead-approved re-open of a transientCapped trial", () => {
  it("grants exactly one more transient re-run; a limit on it caps the trial again", async () => {
    const out = await cappedRun();
    expect(reopen(out)).toEqual({ taskId: TASK, afterAttempt: 2, transientBefore: 2 });
    const line = readFileSync(ledgerPath(out), "utf8").trimEnd().split("\n").pop() as string;
    expect(JSON.parse(line)).toMatchObject({
      schema: ATTEMPT_SCHEMA,
      event: "transient-reopen",
      taskId: TASK,
      afterAttempt: 2,
      leadDecision: "lead ruling 2026-11-29 (link)",
      operator: "vm owner",
    });
    const r = await run(out, rateLimit);
    expect(r.launched).toEqual([`r1p-${TASK}-a3`]);
    expect(r.result).toMatchObject({ status: "paused", transientCapped: [TASK] });
    // Capped again: nothing more starts until another lead decision.
    expect((await run(out, rateLimit)).launched).toEqual([]);
  });

  it("the re-opened trial decides normally when the limit has cleared", async () => {
    const out = await cappedRun();
    reopen(out);
    const r = await run(out, decides);
    expect(r.launched).toEqual([`r1p-${TASK}-a3`]);
    expect(r.result).toMatchObject({ transientCapped: [] });
    const list = loadLedger(ledgerPath(out)).byTask.get(TASK) ?? [];
    expect(list.map((a) => a.end?.outcome)).toEqual(["harness-fault", "harness-fault", "decided"]);
  });

  const refusals: readonly (readonly [string, () => Promise<string>, RegExp, object?])[] = [
    ["no lead decision", cappedRun, /lead's decision reference is required/, { leadDecision: " " }],
    ["no operator", cappedRun, /operator is required/, { operator: "" }],
    [
      "a trial with one limit (not capped)",
      async () => {
        const out = tmp();
        await run(out, rateLimitThenPause);
        return out;
      },
      /1 counted transient limit\(s\); it is not capped/,
    ],
    [
      "a decided trial",
      async () => {
        const out = tmp();
        await run(out, decides);
        return out;
      },
      /the trial is done, not capped/,
    ],
    [
      "a trial never started",
      async () => {
        const out = tmp();
        await run(out, decides);
        return out;
      },
      /the trial is not started, not capped/,
      { taskId: "fc-v1-002" },
    ],
    ["a missing ledger", async () => tmp(), /does not exist/],
    [
      "a simulated run",
      async () => {
        const out = tmp();
        await dryRun(out);
        return out;
      },
      /a simulated run has no transient cap/,
    ],
    [
      "a corrections A/B arm directory",
      async () => {
        const out = await cappedRun();
        writeFileSync(join(out, R1_ATTEMPT_LEDGER_FILE), "");
        return out;
      },
      /corrections A\/B arm directory/,
    ],
    [
      "a second re-open with no attempt between",
      async () => {
        const out = await cappedRun();
        reopen(out);
        return out;
      },
      /1 counted transient limit\(s\); it is not capped/,
    ],
  ];
  for (const [name, setup, why, over] of refusals)
    it(`refuses ${name}, writing nothing`, async () => {
      const out = await setup();
      const before = existsSync(ledgerPath(out)) ? readFileSync(ledgerPath(out), "utf8") : null;
      expect(() => reopen(out, over)).toThrow(TransientReopenRefusal);
      expect(() => reopen(out, over)).toThrow(why);
      const after = existsSync(ledgerPath(out)) ? readFileSync(ledgerPath(out), "utf8") : null;
      expect(after).toBe(before);
    });

  it("refuses while a runner holds the directory", async () => {
    const out = await cappedRun();
    writeFileSync(join(out, "pilot.lock"), `${process.pid}\n`);
    expect(() => reopen(out)).toThrow(/another pilot runner/);
  });

  it("#890 VF-1: refuses a plumbing-check directory even when its trial reads as capped", async () => {
    const out = await cappedRun();
    // The same capped ledger, its header marked as a plumbing check (#756).
    const [head, ...rest] = readFileSync(ledgerPath(out), "utf8").split("\n");
    const header = {
      ...JSON.parse(head as string),
      plumbing: { planSha256: "0".repeat(64), trialBase: "b" },
    };
    writeFileSync(ledgerPath(out), [JSON.stringify(header), ...rest].join("\n"));
    const before = readFileSync(ledgerPath(out), "utf8");
    expect(() => reopen(out)).toThrow(TransientReopenRefusal);
    expect(() => reopen(out)).toThrow(/a plumbing check never re-runs a trial/);
    expect(readFileSync(ledgerPath(out), "utf8")).toBe(before);
  });

  it("#890 VF-11: a trial capped through a torn end re-opens; its count includes the torn limit", async () => {
    const out = tmp();
    await run(out, rateLimitThenPause);
    tearLastLine(out, at('"outcome"'));
    unpause(out);
    const r = await run(out, rateLimit);
    expect(r.launched).toEqual([`r1p-${TASK}-a2`]);
    expect(r.result).toMatchObject({ transientCapped: [TASK] });
    // One torn (possible) limit plus a2's limit: 2 counted, so the trial is capped and re-opens.
    expect(reopen(out)).toEqual({ taskId: TASK, afterAttempt: 2, transientBefore: 2 });
    expect((await run(out, decides)).launched).toEqual([`r1p-${TASK}-a3`]);
  });

  it("#890 D2: a lock error that is not a live holder is not a refusal; it propagates, nothing written", async () => {
    const out = await cappedRun();
    // The lock path is a directory: acquiring it fails, but no runner holds the run directory.
    mkdirSync(join(out, LOCK_FILE));
    const before = readFileSync(ledgerPath(out), "utf8");
    let thrown: unknown = null;
    try {
      reopen(out);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(TransientReopenRefusal);
    expect(String((thrown as Error).message)).not.toMatch(/refusing to re-open/);
    expect(readFileSync(ledgerPath(out), "utf8")).toBe(before);
  });

  it("the loader refuses a hand-written re-open that breaks the rules", async () => {
    const bad: readonly (readonly [Record<string, unknown>, RegExp])[] = [
      [{ afterAttempt: 1 }, /afterAttempt 1, expected 2/],
      [{ taskId: "fc-v1-009" }, /which has no attempt/],
      [{ leadDecision: "" }, /the lead decision and the operator are required/],
      [{ operator: 7 }, /the lead decision and the operator are required/],
    ];
    for (const [over, why] of bad) {
      const out = await cappedRun();
      const line = {
        schema: ATTEMPT_SCHEMA,
        event: "transient-reopen",
        taskId: TASK,
        afterAttempt: 2,
        leadDecision: "x",
        operator: "y",
        at: "2026-11-29T00:00:00Z",
        ...over,
      };
      writeFileSync(
        ledgerPath(out),
        `${readFileSync(ledgerPath(out), "utf8")}${JSON.stringify(line)}\n`,
      );
      expect(() => loadLedger(ledgerPath(out))).toThrow(why);
    }
    // Twice in a row, with no attempt between.
    const out = await cappedRun();
    reopen(out);
    const last = readFileSync(ledgerPath(out), "utf8").trimEnd().split("\n").pop() as string;
    writeFileSync(ledgerPath(out), `${readFileSync(ledgerPath(out), "utf8")}${last}\n`);
    expect(() => loadLedger(ledgerPath(out))).toThrow(/re-opened again with no attempt between/);
    // After a decided attempt (an agent outcome is final; nothing to re-open).
    const decided = tmp();
    await run(decided, decides);
    const reopenLine = {
      schema: ATTEMPT_SCHEMA,
      event: "transient-reopen",
      taskId: TASK,
      afterAttempt: 1,
      leadDecision: "x",
      operator: "y",
      at: "2026-11-29T00:00:00Z",
    };
    writeFileSync(
      ledgerPath(decided),
      `${readFileSync(ledgerPath(decided), "utf8")}${JSON.stringify(reopenLine)}\n`,
    );
    expect(() => loadLedger(ledgerPath(decided))).toThrow(/not a closed harness fault/);
    // After an attempt with no end yet (the runner died in it).
    const open = tmp();
    await expect(
      run(open, () => {
        throw new Error("simulated runner crash (not a HarnessFault)");
      }),
    ).rejects.toThrow(/simulated runner crash/);
    writeFileSync(
      ledgerPath(open),
      `${readFileSync(ledgerPath(open), "utf8")}${JSON.stringify(reopenLine)}\n`,
    );
    expect(() => loadLedger(ledgerPath(open))).toThrow(/not a closed harness fault/);
  });

  it("each re-open forgives exactly one counted limit", () => {
    const rec = (cls: string) =>
      ({ start: { trialKey: "k" }, end: { harnessClass: cls } }) as never;
    const byTask = new Map([[TASK, [rec("rate-limit"), rec("rate-limit"), rec("rate-limit")]]]);
    expect(transientFaultCounts(byTask, [], new Map([[TASK, 1]])).get(TASK)).toBe(2);
    expect(transientFaultCounts(byTask, [], new Map([[TASK, 3]])).has(TASK)).toBe(false);
    expect(transientFaultCounts(byTask, [], new Map([[TASK, 5]])).has(TASK)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// #606 item 5 through the CLI the runbook names: `m2-r1-pilot.ts reopen-transient`
// ---------------------------------------------------------------------------------------------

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

/** A live run directory (the reviewed config, a fake live driver) whose trial is capped. */
async function cappedReviewed(): Promise<string> {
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
    const out = await cappedReviewed();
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
    const out = await cappedReviewed();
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
    const out = await cappedReviewed();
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
