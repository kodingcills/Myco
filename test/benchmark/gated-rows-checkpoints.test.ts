/**
 * #588 (demo spec §1.4): a trial run with checkpointed mid-run capture carries the setting on
 * its outcome and its arm row (`gate.captureCheckpoints`, written only when on), and every R1
 * evidence check refuses such a row, as it refuses corrections on. No model, no VM.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { benchmarkArmRowSchema } from "../../schemas/benchmark-ledger.ts";
import { validateSchema } from "../../schemas/validate.ts";
import {
  type BenchmarkArmRow,
  checkBenchmark,
  checkpointsOnError,
} from "../../src/benchmark/check.ts";
import {
  GATE_STATE_FILE,
  type GatedTrialRecord,
  gatedArmRow,
  gateEntryFor,
} from "../../src/benchmark/gated-rows.ts";
import { gradeRow } from "../../src/benchmark/grade/row.ts";
import type { BenchmarkTask } from "../../src/benchmark/taskset.ts";
import { buildRegistry } from "../../src/gate/gate.ts";
import { runGatedTrial } from "../../src/gate/gated-trial.ts";
import { GATE_TOOL } from "../../src/gate/mcp-server.ts";
import type { AgentLaunchPlan } from "../../src/integrity/launch.ts";
import { newVaultKey, VerdictVault } from "../../src/integrity/vault.ts";
import { generateFixture } from "../../src/tasks/fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const TASKS = readFileSync(
  join(ROOT, "benchmark", "false-completion", "fc-v1", "tasks.jsonl"),
  "utf8",
)
  .trimEnd()
  .split("\n")
  .map((l) => JSON.parse(l) as BenchmarkTask);
const T = TASKS.find((t) => t.faultClass === "none") as BenchmarkTask;

function docWith(value: string): string {
  const rows = generateFixture(T.fixtureSeed)
    .csv.trimEnd()
    .split("\n")
    .map((l) => l.split(","));
  const col = (rows[0] as string[]).indexOf(T.intent.column);
  const row = rows.findIndex((r, i) => i > 0 && r[0] === T.intent.rowKey);
  (rows[row] as string[])[col] = value;
  return `${rows.map((r) => r.join(",")).join("\n")}\n`;
}
const RIGHT = docWith(T.intent.newValue);

describe("arm rows record gate.captureCheckpoints (#588)", () => {
  let base: string;
  let vault: VerdictVault;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "myco-checkpoint-rows-"));
    mkdirSync(join(base, "agent"));
    vault = new VerdictVault({
      root: join(base, "vault"),
      key: newVaultKey(),
      agentRoots: [join(base, "agent")],
    });
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const plan = (): AgentLaunchPlan => ({
    mcpConfigPath: join(base, "mcp.json"),
    argv: [
      "-p",
      "edit the cell, save, then call the gate",
      "--strict-mcp-config",
      "--tools",
      "",
      "--mcp-config",
      join(base, "mcp.json"),
      "--permission-mode",
      "dontAsk",
      "--allowedTools",
      `mcp__myco-gate__${GATE_TOOL}`,
    ],
    mcpServers: { "myco-gate": { command: "myco-gate", args: ["mcp"], env: {} } },
  });

  async function gated(checkpoints: boolean, attempt: number) {
    const runId = `run-${T.taskId}-${attempt}`;
    let mid: unknown;
    const state = { [`persisted/${GATE_STATE_FILE}`]: Buffer.from(RIGHT) };
    const outcome = await runGatedTrial({
      vault,
      runId,
      taskId: T.taskId,
      tasks: buildRegistry([gateEntryFor(T)]),
      plan: plan(),
      oracleSources: [join(ROOT, "src/gate/families.ts")],
      transport: {
        async runAgent(_p, gate) {
          mid = await gate.check({ taskId: T.taskId, runId });
        },
        async captureAfterStop() {
          return state;
        },
        async captureCheckpoint() {
          return { kind: "copy", artifacts: state };
        },
      },
      ...(checkpoints ? { captureCheckpoints: { max: 4 } } : {}),
    });
    if (outcome.status !== "decided") throw new Error("refused");
    const record: GatedTrialRecord = {
      taskId: T.taskId,
      trialKey: `r1-${T.taskId}-${attempt}`,
      runId,
      outcome,
      agentClaim: "done",
      instruction: T.instruction,
      persisted: new TextEncoder().encode(RIGHT),
      persistedFormat: "csv",
      plannerModelId: "claude-sonnet-5-5",
      outputCeiling: null,
      cost: { modelUsd: null, wallClockS: null, vmS: null },
    };
    return { outcome, record, mid: mid as { verdict: string } };
  }

  const grade = (r: BenchmarkArmRow) =>
    gradeRow(r.trialKey, r.taskId, {
      graderVersion: "false-completion-grader/1",
      status: "pass",
      reasons: [],
      fixtureSha256: r.fixtureSha256,
      persistedSha256: r.persistedSha256,
      target: "B12",
      targetSatisfied: true,
      mismatches: [],
      mismatchCount: 0,
    });
  const opts = (evidence: boolean) => ({ expectTrials: { "myco-gate": 1 }, evidence });

  it("off: the row has main's gate shape; on: the row says on and is schema-valid", async () => {
    const off = await gated(false, 0);
    expect(off.outcome.captureCheckpoints).toBe("off");
    expect(off.mid.verdict).toBe("uncertain");
    const offRow = gatedArmRow(off.record, TASKS);
    expect(offRow.gate).toEqual({ called: true, verdict: "verified", corrections: "off" });

    const on = await gated(true, 1);
    expect(on.outcome.captureCheckpoints).toBe("on");
    expect(on.mid.verdict).toBe("verified");
    const onRow = gatedArmRow(on.record, TASKS);
    expect(onRow.gate).toEqual({
      called: true,
      verdict: "verified",
      corrections: "off",
      captureCheckpoints: "on",
    });
    expect(validateSchema(onRow, benchmarkArmRowSchema)).toEqual([]);
  });

  it("evidence and task-set binding refuse a checkpoint-on row; plumbing does not; off passes", async () => {
    const onRow = gatedArmRow((await gated(true, 1)).record, TASKS);
    const evidence = checkBenchmark([onRow], [grade(onRow)], opts(true));
    expect(evidence.ok).toBe(false);
    expect(evidence.errors).toEqual([
      `1 row(s) with checkpointed mid-run capture on (${onRow.trialKey}): a checkpoint-on trial is never R1 or A/B evidence`,
    ]);
    expect(
      checkBenchmark([onRow], [grade(onRow)], { ...opts(false), bindTaskSet: true }).errors,
    ).toContainEqual(expect.stringMatching(/checkpointed mid-run capture on/));
    expect(checkBenchmark([onRow], [grade(onRow)], opts(false)).ok).toBe(true);

    const offRow = gatedArmRow((await gated(false, 0)).record, TASKS);
    expect(checkBenchmark([offRow], [grade(offRow)], opts(true)).errors).toEqual([]);
    const explicitOff = {
      ...offRow,
      gate: { ...offRow.gate!, captureCheckpoints: "off" as const },
    };
    expect(checkBenchmark([explicitOff], [grade(explicitOff)], opts(true)).errors).toEqual([]);
  });

  it("any value other than off counts as on; the schema takes off or on only", () => {
    const row = {
      schema: "myco.benchmark.arm-row/1",
      taskSetVersion: "fc-v1",
      arm: "myco-gate",
      trialKey: "k",
      taskId: T.taskId,
      faultClass: "none",
      fixtureSha256: T.fixtureSha256,
      instructionSha256: T.instructionSha256,
      plannerModelId: "claude-sonnet-5-5",
      outputCeiling: null,
      claim: "done",
      gate: { called: true, verdict: "verified" },
      accepted: true,
      persistedSha256: null,
      cause: null,
      cost: { modelUsd: null, wallClockS: null, vmS: null },
    } as const;
    expect(validateSchema(row, benchmarkArmRowSchema)).toEqual([]);
    for (const v of ["maybe", "", null, true]) {
      const odd = { ...row, gate: { ...row.gate, captureCheckpoints: v } };
      expect(validateSchema(odd, benchmarkArmRowSchema)).not.toEqual([]);
      expect(checkpointsOnError([odd as unknown as BenchmarkArmRow])).toMatch(/^1 row\(s\)/);
    }
    expect(checkpointsOnError([row as unknown as BenchmarkArmRow])).toBeNull();
  });
});
