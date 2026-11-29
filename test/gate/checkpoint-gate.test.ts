/**
 * #588, demo spec v5 §1.4, VA-16 (gate side): checkpointed mid-run capture on the gated
 * harness. A scripted agent edits a host-side stand-in for the guest's saved file and calls
 * the gate mid-run. Off by default, nothing changes; on, an S3 call is decided from a
 * checkpoint sealed for it, within a budget, one at a time, and the trial's verdict is still
 * the final capture's. No VM, no model, no network.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATE_STATE_FILE, gateEntryFor } from "../../src/benchmark/gated-rows.ts";
import type { BenchmarkTask } from "../../src/benchmark/taskset.ts";
import type { GateResult } from "../../src/gate/api.ts";
import { buildRegistry, type Gate } from "../../src/gate/gate.ts";
import {
  type GatedTrialOptions,
  type GatedTrialTransport,
  MAX_CHECKPOINTS_PER_TRIAL,
  runGatedTrial,
} from "../../src/gate/gated-trial.ts";
import { GATE_TOOL } from "../../src/gate/mcp-server.ts";
import {
  type CheckpointCopy,
  type CheckpointEvent,
  NO_CHECKPOINT_DETAIL,
} from "../../src/gate/sealed.ts";
import { openCheckpointForTrial } from "../../src/integrity/gate.ts";
import type { AgentLaunchPlan } from "../../src/integrity/launch.ts";
import { AUDIT_WITHOUT_RECEIPT, newVaultKey, VerdictVault } from "../../src/integrity/vault.ts";
import { generateFixture } from "../../src/tasks/fixture.ts";
import { currentAnchor } from "../../src/watch/timeline.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const TASKS = readFileSync(
  join(ROOT, "benchmark", "false-completion", "fc-v1", "tasks.jsonl"),
  "utf8",
)
  .trimEnd()
  .split("\n")
  .map((l) => JSON.parse(l) as BenchmarkTask);
const T = TASKS.find((t) => t.faultClass === "none") as BenchmarkTask;
const RUN = `run-${T.taskId}`;
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const STATE = `persisted/${GATE_STATE_FILE}`;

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
const WRONG = docWith("WRONG");
const RIGHT = docWith(T.intent.newValue);

let base: string;
let vaultRoot: string;
let vault: VerdictVault;

/** One key per test file, so two vaults of the same script are comparable byte for byte. */
const KEY = newVaultKey();

function freshVault(): void {
  vaultRoot = join(base, `vault-${readdirSync(base).length}`);
  vault = new VerdictVault({ root: vaultRoot, key: KEY, agentRoots: [join(base, "agent")] });
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "myco-checkpoint-gate-"));
  mkdirSync(join(base, "agent"));
  freshVault();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-29T12:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(base, { recursive: true, force: true });
});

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

/** The guest's saved file, as the scripted agent leaves it; `undefined` = not saved yet. */
interface Guest {
  doc: string | undefined;
}

type Script = (gate: Gate, guest: Guest) => Promise<void>;

interface TrialRun {
  outcome: Awaited<ReturnType<typeof runGatedTrial>>;
  log: string[];
  events: CheckpointEvent[];
  copies: number;
}

/**
 * One gated trial. `checkpoint` is the transport's `captureCheckpoint()`; `null` leaves the
 * method out (a transport that has none). By default it copies the guest's file, or reports
 * it missing.
 */
async function trial(
  script: Script,
  opts: {
    captureCheckpoints?: GatedTrialOptions["captureCheckpoints"];
    checkpoint?: ((guest: Guest) => Promise<CheckpointCopy>) | null;
    onDecision?: GatedTrialOptions["onDecision"];
    initial?: string;
    /** Called when the harness asks for the final capture. */
    onFinalCapture?: () => void;
  } = {},
): Promise<TrialRun> {
  const guest: Guest = { doc: opts.initial };
  const log: string[] = [];
  const events: CheckpointEvent[] = [];
  let copies = 0;
  const defaultCopy = async (g: Guest): Promise<CheckpointCopy> =>
    g.doc === undefined
      ? { kind: "missing" }
      : { kind: "copy", artifacts: { [STATE]: Buffer.from(g.doc) } };
  const checkpoint = opts.checkpoint === undefined ? defaultCopy : opts.checkpoint;
  const transport: GatedTrialTransport = {
    async runAgent(_plan, gate) {
      await script(gate, guest);
    },
    async captureAfterStop(): Promise<Record<string, Uint8Array>> {
      opts.onFinalCapture?.();
      return guest.doc === undefined ? {} : { [STATE]: Buffer.from(guest.doc) };
    },
    ...(checkpoint === null
      ? {}
      : {
          async captureCheckpoint() {
            copies += 1;
            return checkpoint(guest);
          },
        }),
  };
  const outcome = await runGatedTrial({
    vault,
    runId: RUN,
    taskId: T.taskId,
    tasks: buildRegistry([gateEntryFor(T)]),
    plan: plan(),
    oracleSources: [join(ROOT, "src/gate/families.ts")],
    transport,
    onDecision:
      opts.onDecision ??
      ((result) => {
        log.push(`${JSON.stringify(result)}\n`);
      }),
    onCheckpoint: (e) => events.push(e),
    ...(opts.captureCheckpoints ? { captureCheckpoints: opts.captureCheckpoints } : {}),
  });
  return { outcome, log, events, copies };
}

const decided = (r: TrialRun) => {
  if (r.outcome.status !== "decided") throw new Error("refused");
  return r.outcome;
};

const S3 = { taskId: T.taskId, runId: RUN, claim: "done" };

/** Every file under the run's vault dir, with its bytes. */
function tree(dir: string = join(vaultRoot, RUN)): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[relative(dir, p)] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

function expectNoCheckpointAnswer(r: GateResult): void {
  expect(r.verdict).toBe("uncertain");
  expect(r.accepted).toBe(false);
  expect(r.reasonCodes).toEqual(["STATE_UNREADABLE", "CLAIM_RECORDED"]);
  expect(r.reasons).toEqual([`could not look: ${NO_CHECKPOINT_DETAIL}`]);
  expect(r.evidenceRefs).toEqual([]);
  expect(r).not.toHaveProperty("oracle");
}

describe("off by default (VA-16)", () => {
  it("without captureCheckpoints: no checkpoint, mid-run uncertain, captureCheckpoint never called, outcome off", async () => {
    let mid: GateResult | undefined;
    const run = await trial(async (gate, guest) => {
      guest.doc = RIGHT;
      mid = await gate.check(S3);
    });
    expect(run.copies).toBe(0);
    expect(run.events).toEqual([]);
    expect(mid?.verdict).toBe("uncertain");
    expect(mid?.reasonCodes).toEqual(["STATE_UNREADABLE", "CLAIM_RECORDED"]);
    expect(mid?.reasons.join("\n")).toMatch(/no sealed capture yet/);
    const out = decided(run);
    expect(out.captureCheckpoints).toBe("off");
    expect(out.result.verdict).toBe("verified");
    expect(existsSync(join(vaultRoot, RUN, "checkpoints"))).toBe(false);
    // main's stop marker: no checkpoint list.
    const stop = JSON.parse(readFileSync(join(vaultRoot, RUN, "stop.json"), "utf8"));
    expect(Object.keys(stop).sort()).toEqual([
      "mac",
      "runId",
      "sealDigest",
      "stoppedAt",
      "version",
    ]);
  });

  it("the decision log and vault tree do not depend on whether the transport can checkpoint", async () => {
    const script: Script = async (gate, guest) => {
      await gate.check(S3);
      guest.doc = WRONG;
      await gate.check(S3);
      await gate.check({ taskId: T.taskId, runId: "someone-else" });
      guest.doc = RIGHT;
      await gate.check(S3);
    };
    const a = await trial(script, {
      checkpoint: async () => {
        throw new Error("never called when off");
      },
    });
    const treeA = tree();
    freshVault();
    const b = await trial(script, { checkpoint: null });
    expect(a.copies).toBe(0);
    expect(b.log.join("")).toBe(a.log.join(""));
    expect(tree()).toEqual(treeA);
    expect(Object.keys(treeA).some((p) => p.startsWith("checkpoints"))).toBe(false);
    const { captureCheckpoints: offA, ...restA } = decided(a);
    const { captureCheckpoints: offB, ...restB } = decided(b);
    expect([offA, offB]).toEqual(["off", "off"]);
    expect(JSON.stringify(restB.result)).toBe(JSON.stringify(restA.result));
  });

  it("an invalid setting is refused before anything is sealed", async () => {
    for (const max of [0, 5, MAX_CHECKPOINTS_PER_TRIAL + 1, 1.5, -1, Number.NaN, "4"]) {
      await expect(
        trial(async () => {}, { captureCheckpoints: { max } as unknown as { max: number } }),
      ).rejects.toThrow(/invalid captureCheckpoints/);
      expect(existsSync(join(vaultRoot, RUN))).toBe(false);
    }
    expect(MAX_CHECKPOINTS_PER_TRIAL).toBe(4);
  });
});

describe("on: the done -> refuted -> retry -> verified story from sealed checkpoints", () => {
  it("call 1 refuted on checkpoint 1, call 2 verified on checkpoint 2, then the final capture", async () => {
    const calls: GateResult[] = [];
    const run = await trial(
      async (gate, guest) => {
        guest.doc = WRONG;
        calls.push(await gate.check(S3));
        guest.doc = RIGHT;
        calls.push(await gate.check(S3));
      },
      { captureCheckpoints: { max: 4 } },
    );
    const [c1, c2] = calls as [GateResult, GateResult];
    expect(c1.verdict).toBe("refuted");
    expect(c1.reasonCodes).toContain("ORACLE_FAIL");
    expect(c1.evidenceRefs).toEqual([
      {
        kind: "persisted-state",
        runId: RUN,
        path: GATE_STATE_FILE,
        sha256: sha(WRONG),
        bytes: Buffer.byteLength(WRONG),
      },
    ]);
    expect(c2.verdict).toBe("verified");
    expect(c2.reasonCodes).toContain("ORACLE_PASS");
    expect(c2.evidenceRefs[0]).toMatchObject({
      sha256: sha(RIGHT),
      bytes: Buffer.byteLength(RIGHT),
    });
    const out = decided(run);
    expect(out.captureCheckpoints).toBe("on");
    expect(out.result.verdict).toBe("verified");
    expect(run.events.map((e) => [e.case, e.k])).toEqual([
      ["taken", 1],
      ["taken", 2],
    ]);
    // Sealed beside the final capture; each manifest names its bytes and its logBefore.
    const files = tree();
    expect(files[`checkpoints/1/${STATE}`]).toBe(WRONG);
    expect(files[`checkpoints/2/${STATE}`]).toBe(RIGHT);
    const m1 = JSON.parse(files["checkpoints/1/checkpoint.json"] as string);
    const m2 = JSON.parse(files["checkpoints/2/checkpoint.json"] as string);
    expect(m1).toMatchObject({ schema: "myco.checkpoint/1", runId: RUN, k: 1 });
    expect(m1.files[`checkpoints/1/${STATE}`]).toEqual({
      sha256: sha(WRONG),
      bytes: Buffer.byteLength(WRONG),
    });
    expect(m1.logBefore).toEqual(currentAnchor(Buffer.from("")));
    expect(m2.logBefore).toEqual(currentAnchor(Buffer.from(run.log.slice(0, 1).join(""))));
    expect(m2.logBefore.lines).toBe(1);
    // The stop marker binds both checkpoints.
    const stop = JSON.parse(files["stop.json"] as string);
    expect(stop.checkpoints).toEqual([
      sha(files["checkpoints/1/checkpoint.json"] as string),
      sha(files["checkpoints/2/checkpoint.json"] as string),
    ]);
    // The final integrity check accounts for every checkpoint file.
    expect(vault.checkIntegrity(RUN, out.receipt).ok).toBe(true);
  });

  it("a trial verified at checkpoint 2 and refuted at its final capture is refuted", async () => {
    const calls: GateResult[] = [];
    const run = await trial(
      async (gate, guest) => {
        guest.doc = WRONG;
        calls.push(await gate.check(S3));
        guest.doc = RIGHT;
        calls.push(await gate.check(S3));
        guest.doc = WRONG; // the agent broke it afterwards
      },
      { captureCheckpoints: { max: 4 } },
    );
    expect(calls.map((c) => c.verdict)).toEqual(["refuted", "verified"]);
    const out = decided(run);
    expect(out.result.verdict).toBe("refuted");
    expect(out.result.accepted).toBe(false);
    expect(out.result.evidenceRefs[0]?.sha256).toBe(sha(WRONG));
  });

  it("S1 and S2 calls take no checkpoint and spend no budget", async () => {
    const calls: GateResult[] = [];
    const run = await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        // S1: parse rejections, one naming another run.
        calls.push(await gate.check({ taskId: T.taskId, runId: "other-run", extra: 1 }));
        calls.push(await gate.check({ taskId: 5 }));
        calls.push(await gate.check("not an object"));
        // S2: assignment rejections, another run and another task.
        calls.push(await gate.check({ taskId: T.taskId, runId: "other-run" }));
        calls.push(await gate.check({ taskId: "other-task", runId: RUN }));
        // Then four S3 calls all get a checkpoint: the budget was untouched.
        for (let i = 0; i < 4; i += 1) calls.push(await gate.check(S3));
      },
      { captureCheckpoints: { max: 4 } },
    );
    expect(
      calls.slice(0, 5).every((c) => c.verdict === "uncertain" && c.evidenceRefs.length === 0),
    ).toBe(true);
    expect(calls[3]?.reasonCodes).toEqual(["ASSIGNMENT_MISMATCH"]);
    expect(calls.slice(5).map((c) => c.verdict)).toEqual([
      "verified",
      "verified",
      "verified",
      "verified",
    ]);
    expect(run.copies).toBe(4);
    expect(run.events.map((e) => e.k)).toEqual([1, 2, 3, 4]);
  });

  it("the fifth S3 call with max 4 is STATE_UNREADABLE with no checkpoint taken", async () => {
    const calls: GateResult[] = [];
    const run = await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        for (let i = 0; i < 5; i += 1) calls.push(await gate.check(S3));
      },
      { captureCheckpoints: { max: 4 } },
    );
    expectNoCheckpointAnswer(calls[4] as GateResult);
    expect(run.copies).toBe(4);
    expect(run.events.map((e) => e.case)).toEqual([
      "taken",
      "taken",
      "taken",
      "taken",
      "budget-spent",
    ]);
    expect(readdirSync(join(vaultRoot, RUN, "checkpoints")).sort()).toEqual(["1", "2", "3", "4"]);
  });

  it("max 1 allows exactly one checkpoint", async () => {
    const calls: GateResult[] = [];
    await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        calls.push(await gate.check(S3));
        calls.push(await gate.check(S3));
      },
      { captureCheckpoints: { max: 1 } },
    );
    expect(calls[0]?.verdict).toBe("verified");
    expectNoCheckpointAnswer(calls[1] as GateResult);
  });

  it("a call during an in-flight checkpoint is refused, and the slot frees afterwards", async () => {
    let release: () => void = () => {};
    const blocked = new Promise<void>((done) => {
      release = done;
    });
    const calls: GateResult[] = [];
    let first = true;
    const run = await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        const slow = gate.check(S3);
        await new Promise((r) => setImmediate(r));
        calls.push(await gate.check(S3));
        release();
        calls.push(await slow);
        calls.push(await gate.check(S3));
      },
      {
        captureCheckpoints: { max: 4 },
        checkpoint: async (g) => {
          if (first) {
            first = false;
            await blocked;
          }
          return { kind: "copy", artifacts: { [STATE]: Buffer.from(g.doc as string) } };
        },
      },
    );
    expectNoCheckpointAnswer(calls[0] as GateResult);
    expect(calls[1]?.verdict).toBe("verified");
    expect(calls[2]?.verdict).toBe("verified");
    expect(run.events.map((e) => e.case)).toEqual(["in-flight", "taken", "taken"]);
  });

  it("a copy that fails is refused, seals nothing and spends no budget", async () => {
    const calls: GateResult[] = [];
    let fail = true;
    const run = await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        calls.push(await gate.check(S3));
        fail = false;
        calls.push(await gate.check(S3));
      },
      {
        captureCheckpoints: { max: 1 },
        checkpoint: async (g) => {
          if (fail) throw new Error(`copy failed at ${base}/secret/path`);
          return { kind: "copy", artifacts: { [STATE]: Buffer.from(g.doc as string) } };
        },
      },
    );
    expectNoCheckpointAnswer(calls[0] as GateResult);
    expect(calls[0]?.reasons.join("\n")).not.toContain(base);
    expect(calls[1]?.verdict).toBe("verified");
    expect(run.events[0]).toMatchObject({ case: "copy-failed" });
    expect(String((run.events[0]?.error as Error | undefined)?.message)).toContain("secret/path");
  });

  it("a copy without the state file, or of the wrong type, is a copy failure", async () => {
    for (const bad of [
      { kind: "copy", artifacts: {} },
      { kind: "copy", artifacts: { [STATE]: "text, not bytes" } },
      { kind: "elsewhere" },
      undefined,
    ]) {
      freshVault();
      const calls: GateResult[] = [];
      const run = await trial(
        async (gate, guest) => {
          guest.doc = RIGHT;
          calls.push(await gate.check(S3));
        },
        {
          captureCheckpoints: { max: 4 },
          checkpoint: async () => bad as unknown as CheckpointCopy,
        },
      );
      expectNoCheckpointAnswer(calls[0] as GateResult);
      expect(run.events.map((e) => e.case)).toEqual(["copy-failed"]);
      expect(existsSync(join(vaultRoot, RUN, "checkpoints"))).toBe(false);
    }
  });

  it("only the state file is sealed, whatever else the copy carried", async () => {
    await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        await gate.check(S3);
      },
      {
        captureCheckpoints: { max: 4 },
        checkpoint: async (g) => ({
          kind: "copy",
          artifacts: { [STATE]: Buffer.from(g.doc as string), "result.json": Buffer.from("{}") },
        }),
      },
    );
    expect(
      Object.keys(tree())
        .filter((p) => p.startsWith("checkpoints/"))
        .sort(),
    ).toEqual(["checkpoints/1/checkpoint.json", `checkpoints/1/${STATE}`]);
  });

  it("the budget-spent, in-flight and copy-failed answers are byte-identical; only onCheckpoint tells them apart", async () => {
    const answers: Record<string, string> = {};
    const cases: string[] = [];
    // Budget spent: max 1, the second call.
    {
      const calls: GateResult[] = [];
      const run = await trial(
        async (gate, guest) => {
          guest.doc = RIGHT;
          await gate.check(S3);
          calls.push(await gate.check(S3));
        },
        { captureCheckpoints: { max: 1 } },
      );
      answers.budget = JSON.stringify(calls[0]);
      cases.push(run.events.at(-1)?.case as string);
    }
    // In flight.
    {
      freshVault();
      let release: () => void = () => {};
      const blocked = new Promise<void>((done) => {
        release = done;
      });
      const calls: GateResult[] = [];
      const run = await trial(
        async (gate, guest) => {
          guest.doc = RIGHT;
          const slow = gate.check(S3);
          await new Promise((r) => setImmediate(r));
          calls.push(await gate.check(S3));
          release();
          await slow;
        },
        {
          captureCheckpoints: { max: 4 },
          checkpoint: async (g) => {
            await blocked;
            return { kind: "copy", artifacts: { [STATE]: Buffer.from(g.doc as string) } };
          },
        },
      );
      answers.inFlight = JSON.stringify(calls[0]);
      cases.push(run.events[0]?.case as string);
    }
    // Copy failed.
    {
      freshVault();
      const calls: GateResult[] = [];
      const run = await trial(
        async (gate) => {
          calls.push(await gate.check(S3));
        },
        {
          captureCheckpoints: { max: 4 },
          checkpoint: async () => {
            throw new Error("disk full");
          },
        },
      );
      answers.copyFailed = JSON.stringify(calls[0]);
      cases.push(run.events[0]?.case as string);
    }
    expect(answers.inFlight).toBe(answers.budget);
    expect(answers.copyFailed).toBe(answers.budget);
    expectNoCheckpointAnswer(JSON.parse(answers.budget as string));
    expect(cases).toEqual(["budget-spent", "in-flight", "copy-failed"]);
  });

  it("a state file that does not exist yet is STATE_MISSING, seals nothing and spends no budget", async () => {
    const calls: GateResult[] = [];
    const run = await trial(
      async (gate, guest) => {
        calls.push(await gate.check(S3));
        guest.doc = RIGHT;
        calls.push(await gate.check(S3));
      },
      { captureCheckpoints: { max: 1 } },
    );
    expect(calls[0]?.verdict).toBe("uncertain");
    expect(calls[0]?.reasonCodes).toEqual(["STATE_MISSING", "CLAIM_RECORDED"]);
    expect(calls[0]?.evidenceRefs).toEqual([]);
    expect(calls[1]?.verdict).toBe("verified");
    expect(run.events.map((e) => [e.case, e.k])).toEqual([
      ["missing", undefined],
      ["taken", 1],
    ]);
  });

  it("past the budget a missing file still gets the fixed STATE_UNREADABLE answer", async () => {
    const calls: GateResult[] = [];
    await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        await gate.check(S3);
        guest.doc = undefined;
        calls.push(await gate.check(S3));
      },
      { captureCheckpoints: { max: 1 } },
    );
    expectNoCheckpointAnswer(calls[0] as GateResult);
  });

  it("linux-plain (the transport refuses) and a transport without the method: every call STATE_UNREADABLE, a missing file included", async () => {
    for (const checkpoint of [async () => ({ kind: "refused" }) as const, null]) {
      freshVault();
      const calls: GateResult[] = [];
      const run = await trial(
        async (gate, guest) => {
          calls.push(await gate.check(S3)); // no file yet
          guest.doc = RIGHT;
          for (let i = 0; i < 5; i += 1) calls.push(await gate.check(S3));
        },
        { captureCheckpoints: { max: 4 }, checkpoint },
      );
      for (const c of calls) expectNoCheckpointAnswer(c);
      expect(run.events.every((e) => e.case === "not-isolated")).toBe(true);
      expect(run.events).toHaveLength(6);
      expect(existsSync(join(vaultRoot, RUN, "checkpoints"))).toBe(false);
      expect(decided(run).result.verdict).toBe("verified");
    }
  });

  it("logBefore counts only the lines the caller's onDecision actually wrote", async () => {
    let failNext = true;
    const written: string[] = [];
    await trial(
      async (gate, guest) => {
        guest.doc = WRONG;
        await gate.check({ taskId: 5 }); // S1, log write fails: AUDIT_FAILED, no line
        await gate.check({ taskId: T.taskId, runId: "other" }); // S2, logged
        await gate.check(S3); // checkpoint 1, logBefore = 1 line
      },
      {
        captureCheckpoints: { max: 4 },
        onDecision: (result) => {
          if (failNext) {
            failNext = false;
            throw new Error("disk full");
          }
          written.push(`${JSON.stringify(result)}\n`);
        },
      },
    );
    const m1 = JSON.parse(
      readFileSync(join(vaultRoot, RUN, "checkpoints/1/checkpoint.json"), "utf8"),
    );
    expect(m1.logBefore).toEqual(currentAnchor(Buffer.from(written.slice(0, 1).join(""))));
    expect(m1.logBefore.lines).toBe(1);
  });

  it("a throwing onCheckpoint changes no answer", async () => {
    const calls: GateResult[] = [];
    const guest: Guest = { doc: RIGHT };
    const outcome = await runGatedTrial({
      vault,
      runId: RUN,
      taskId: T.taskId,
      tasks: buildRegistry([gateEntryFor(T)]),
      plan: plan(),
      oracleSources: [join(ROOT, "src/gate/families.ts")],
      captureCheckpoints: { max: 1 },
      onCheckpoint: () => {
        throw new Error("operator log down");
      },
      transport: {
        async runAgent(_p, gate) {
          calls.push(await gate.check(S3));
          calls.push(await gate.check(S3));
        },
        async captureAfterStop() {
          return { [STATE]: Buffer.from(guest.doc as string) };
        },
        async captureCheckpoint() {
          return { kind: "copy", artifacts: { [STATE]: Buffer.from(guest.doc as string) } };
        },
      },
    });
    expect(calls[0]?.verdict).toBe("verified");
    expectNoCheckpointAnswer(calls[1] as GateResult);
    expect(outcome.status === "decided" && outcome.result.verdict).toBe("verified");
  });

  it("no checkpoint after the stop: a copy still running when the agent stops seals nothing", async () => {
    let release: () => void = () => {};
    const blocked = new Promise<void>((done) => {
      release = done;
    });
    let pending: Promise<GateResult> | undefined;
    const order: string[] = [];
    const run = await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        pending = gate.check(S3).then((r) => {
          order.push("call-settled");
          return r;
        });
        await new Promise((r) => setImmediate(r));
        // The agent "stops" with the copy in flight; the copy completes only 30 ms later.
        setTimeout(release, 30);
      },
      {
        captureCheckpoints: { max: 4 },
        checkpoint: async (g) => {
          await blocked;
          order.push("copy-done");
          return { kind: "copy", artifacts: { [STATE]: Buffer.from(g.doc as string) } };
        },
        onFinalCapture: () => order.push("final-capture"),
      },
    );
    expectNoCheckpointAnswer((await pending) as GateResult);
    // The harness waits for the copy in flight before the stop marker and the final capture:
    // the transport is never asked for two copies at once.
    expect(order.slice(0, 2)).toEqual(["copy-done", "final-capture"]);
    expect(order).toContain("call-settled");
    expect(run.events.map((e) => e.case)).toEqual(["copy-failed"]);
    expect(existsSync(join(vaultRoot, RUN, "checkpoints"))).toBe(false);
    expect(decided(run).result.verdict).toBe("verified");
  });

  it("every checkpoint opens only through openCheckpointForTrial with the receipt", async () => {
    const run = await trial(
      async (gate, guest) => {
        guest.doc = WRONG;
        await gate.check(S3);
      },
      { captureCheckpoints: { max: 4 } },
    );
    const { receipt } = decided(run);
    const ok = openCheckpointForTrial(vault, { runId: RUN, receipt }, 1);
    expect(
      ok.ok && Buffer.from(ok.inputs.persisted[GATE_STATE_FILE] as Uint8Array).toString(),
    ).toBe(WRONG);
    const codes = (r: ReturnType<typeof openCheckpointForTrial>) =>
      r.ok ? [] : r.violations.map((v) => v.code);
    expect(
      codes(
        openCheckpointForTrial(vault, { runId: RUN, receipt: AUDIT_WITHOUT_RECEIPT as never }, 1),
      ),
    ).toEqual(["receipt-missing"]);
    expect(
      codes(
        openCheckpointForTrial(
          vault,
          { runId: RUN, receipt: { runId: RUN, sealDigest: "0".repeat(64) } },
          1,
        ),
      ),
    ).toEqual(["receipt-mismatch"]);
    expect(codes(openCheckpointForTrial(vault, { runId: RUN, receipt }, 1, "other-run"))).toEqual([
      "run-not-bound",
    ]);
    expect(codes(openCheckpointForTrial(vault, { runId: RUN, receipt }, 2))).toEqual([
      "checkpoint-missing",
    ]);
    expect(codes(openCheckpointForTrial(vault, { runId: RUN, receipt }, 0))).toEqual([
      "checkpoint-missing",
    ]);
    expect(codes(vault.openCheckpoint(RUN, AUDIT_WITHOUT_RECEIPT as never, 1))).toEqual([
      "receipt-missing",
    ]);
  });
});

describe("the linux-plain gated transport refuses checkpoints (directory-scanning)", () => {
  // The pool (`src/parallel/pool.ts`) is the only `linux-plain` gated-trial transport. It never
  // opts in, and its transport refuses `captureCheckpoint()` outright; the refusal's behaviour
  // (every call STATE_UNREADABLE, a missing file included) is the linux-plain case above.
  it("the pool's transport answers captureCheckpoint with refused and never opts a trial in", () => {
    const pool = readFileSync(join(ROOT, "src/parallel/pool.ts"), "utf8");
    const trialCall = pool.slice(pool.indexOf("await runGatedTrial({"));
    const transportEnd = trialCall.indexOf("\n      });");
    const call = trialCall.slice(0, transportEnd);
    expect(call).toMatch(
      /async captureCheckpoint\(\) \{\s*return \{ kind: "refused" \} as const;\s*\}/,
    );
    expect(call).not.toMatch(/captureCheckpoints/);
  });
});
