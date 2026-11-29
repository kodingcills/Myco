/**
 * #572 N4: a live run does not rest on the driver's own `simulated` flag alone. Every decided
 * trial on a live run takes its row from a report that carries the live transport's actuator
 * state and transcript tool calls (`liveReportProblem`); a driver that calls itself live but
 * reports neither stops the run as a harness bug, with no row written. Fake drivers only: no
 * claude, no model, no VM.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { registerTask } from "../../src/benchmark/gated-rows.ts";
import { configSha256 } from "../../src/pilot/config.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import { ledgerRows, loadLedger, PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import { NO_TRANSPORT_PHASES } from "../../src/pilot/phase-timing.ts";
import {
  type AgentReport,
  LOCK_FILE,
  liveReportProblem,
  type PilotDriver,
  runPilot,
} from "../../src/pilot/runner.ts";
import { actuatorRecord, config, PUBLISHED, ROOT, SOURCES, tmp } from "./helpers.ts";

type Extra = Partial<Pick<AgentReport, "actuator" | "toolCalls">>;

/** A fake driver that calls itself live and adds `extra` to every report. */
function liveDriver(extra: Extra, simulated = false): PilotDriver {
  const inner = fakeDriver();
  return {
    simulated,
    transport(ctx) {
      const t = inner.transport(ctx);
      return {
        runAgent: (p, g) => t.runAgent(p, g),
        captureAfterStop: () => t.captureAfterStop(),
        report: () => ({ ...t.report(), ...extra }),
        phases: () => t.phases?.() ?? NO_TRANSPORT_PHASES,
      };
    },
  };
}

const cfg = config();
const byId = new Map(PUBLISHED.map((t) => [t.taskId, t]));
const trialTasks = cfg.trials.map((id) => byId.get(id));
const registrable = trialTasks.find((t) => t !== undefined && registerTask(t).ok)?.taskId;
const unregistrable = trialTasks.find((t) => t !== undefined && !registerTask(t).ok)?.taskId;

function run(outDir: string, driver: PilotDriver, only: readonly string[], live = true) {
  const clock = virtualClock();
  return runPilot({
    config: cfg,
    published: PUBLISHED,
    outDir,
    repoRoot: ROOT,
    oracleSources: SOURCES,
    driver,
    plannerModelId: live ? cfg.model : PILOT_DRY_RUN_PLANNER,
    ...(live ? { liveLaunchSha256: configSha256(cfg) } : {}),
    only,
    sleep: clock.sleep,
    now: clock.now,
  });
}

const LIVE_SHAPED: Extra = { actuator: actuatorRecord(), toolCalls: [] };

describe("#572 N4: a live run's rows come only from the live transport's reports", () => {
  it("the config has both a registrable and an unregistrable trial to exercise", () => {
    expect(registrable).toBeTypeOf("string");
    expect(unregistrable).toBeTypeOf("string");
  });

  it("liveReportProblem names what is missing, and passes a live-shaped report", () => {
    const base: AgentReport = { claim: "done", usage: null };
    expect(liveReportProblem(base)).toBe("no-actuator-state");
    expect(liveReportProblem({ ...base, toolCalls: [] })).toBe("no-actuator-state");
    expect(liveReportProblem({ ...base, actuator: actuatorRecord() })).toBe("no-tool-calls");
    expect(liveReportProblem({ ...base, ...LIVE_SHAPED })).toBeNull();
  });

  for (const [name, extra, code] of [
    ["no actuator state and no tool calls", {}, "no-actuator-state"],
    ["tool calls but no actuator state", { toolCalls: [] }, "no-actuator-state"],
    ["actuator state but no tool calls", { actuator: actuatorRecord() }, "no-tool-calls"],
  ] as const) {
    for (const kind of ["registrable", "unregistrable"] as const) {
      it(`a self-declared live driver reporting ${name} stops the run before any row (${kind} task)`, async () => {
        const id = kind === "registrable" ? registrable : unregistrable;
        const dir = tmp();
        await expect(run(dir, liveDriver(extra), [id as string])).rejects.toThrow(
          new RegExp(`not the live transport's \\(${code}\\); no row is written`),
        );
        const state = loadLedger(join(dir, PROGRESS_FILE));
        expect(state.header).toMatchObject({ simulated: false });
        // The attempt started and was never closed: no decided row, no fault row.
        const { armRows, faulted } = ledgerRows(state);
        expect(armRows).toEqual([]);
        expect(faulted).toEqual([]);
        expect([...state.byTask.values()].flat().map((r) => r.end)).toEqual([null]);
        expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
      });
    }
  }

  it("a live-shaped report on a live run decides both kinds of trial", async () => {
    const dir = tmp();
    const result = await run(dir, liveDriver(LIVE_SHAPED), [
      registrable as string,
      unregistrable as string,
    ]);
    expect(result).toMatchObject({ status: "complete", ran: 2 });
    const { armRows } = ledgerRows(loadLedger(join(dir, PROGRESS_FILE)));
    expect(armRows).toHaveLength(2);
  });

  it("a simulated run still decides on a report without actuator state (the dry run's fake)", async () => {
    const dir = tmp();
    const result = await run(dir, liveDriver({}, true), [registrable as string], false);
    expect(result).toMatchObject({ status: "complete", ran: 1 });
    expect(loadLedger(join(dir, PROGRESS_FILE)).header).toMatchObject({ simulated: true });
  });
});
