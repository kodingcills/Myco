/**
 * #588, demo spec v5 §1.4, VA-16 (gate side): checkpointed mid-run capture on the gated
 * harness. A scripted agent edits a host-side stand-in for the guest's saved file and calls
 * the gate mid-run. Off by default, nothing changes; on, an S3 call is decided from a
 * checkpoint sealed for it, within a budget, one at a time, and the trial's verdict is still
 * the final capture's. No VM, no model, no network.
 */
import { createHash, createHmac } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATE_STATE_FILE, gateEntryFor } from "../../src/benchmark/gated-rows.ts";
import type { BenchmarkTask } from "../../src/benchmark/taskset.ts";
import type { GateResult } from "../../src/gate/api.ts";
import { buildRegistry, type Gate, STATE_FILE_LIMIT } from "../../src/gate/gate.ts";
import {
  type GatedTrialOptions,
  type GatedTrialTransport,
  MAX_CHECKPOINTS_PER_TRIAL,
  runGatedTrial,
} from "../../src/gate/gated-trial.ts";
import { GATE_TOOL } from "../../src/gate/mcp-server.ts";
import { agentReasons } from "../../src/gate/reasons.ts";
import {
  CheckpointControl,
  type CheckpointCopy,
  type CheckpointEvent,
  createSealedGate,
  gateGroundTruth,
  NO_CHECKPOINT_DETAIL,
} from "../../src/gate/sealed.ts";
import { integrityCodes, openCheckpointForTrial } from "../../src/integrity/gate.ts";
import type { AgentLaunchPlan } from "../../src/integrity/launch.ts";
import {
  AUDIT_WITHOUT_RECEIPT,
  canonical,
  type IntegrityViolation,
  type IntegrityViolationCode,
  newVaultKey,
  VAULT_FORMAT_VERSION,
  VerdictVault,
} from "../../src/integrity/vault.ts";
import { generateFixture } from "../../src/tasks/fixture.ts";
import { currentAnchor } from "../../src/watch/timeline.ts";
import { operatorCopy } from "./helpers.ts";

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
    onIntegrity?: GatedTrialOptions["onIntegrity"];
    /** Also told every checkpoint event (for a trial that rejects before returning them). */
    onCheckpoint?: (event: CheckpointEvent) => void;
    oracleSources?: readonly string[];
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
    oracleSources: opts.oracleSources ?? [join(ROOT, "src/gate/families.ts")],
    transport,
    ...(opts.onIntegrity ? { onIntegrity: opts.onIntegrity } : {}),
    onDecision:
      opts.onDecision ??
      ((result) => {
        log.push(`${JSON.stringify(result)}\n`);
      }),
    onCheckpoint: (e) => {
      events.push(e);
      opts.onCheckpoint?.(e);
    },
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

/**
 * The fixed no-checkpoint answer as the agent gets it: code-keyed reasons only (H-16, #1045).
 * Given the trial's decision log, the operator's copy of the same answer must be in it with
 * the gate's own detail.
 */
function expectNoCheckpointAnswer(r: GateResult, log?: readonly string[]): void {
  expect(r.verdict).toBe("uncertain");
  expect(r.accepted).toBe(false);
  expect(r.reasonCodes).toEqual(["STATE_UNREADABLE", "CLAIM_RECORDED"]);
  expect(r.reasons).toEqual(agentReasons(r.reasonCodes));
  expect(r.evidenceRefs).toEqual([]);
  expect(r).not.toHaveProperty("oracle");
  if (log)
    expect(log.map((line) => JSON.parse(line) as GateResult)).toContainEqual({
      ...r,
      reasons: [`could not look: ${NO_CHECKPOINT_DETAIL}`],
    });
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
    // The agent gets the codes' lines; the "no sealed capture yet" detail is the operator's.
    expect(mid?.reasons).toEqual(agentReasons(mid?.reasonCodes ?? []));
    const logged = JSON.parse(run.log[0] as string) as GateResult;
    expect(logged.reasons.join("\n")).toMatch(/no sealed capture yet/);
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
    expectNoCheckpointAnswer(calls[4] as GateResult, run.log);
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
    expectNoCheckpointAnswer(calls[0] as GateResult, run.log);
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
    expectNoCheckpointAnswer(calls[0] as GateResult, run.log);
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
      expectNoCheckpointAnswer(calls[0] as GateResult, run.log);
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
      for (const c of calls) expectNoCheckpointAnswer(c, run.log);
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
    expectNoCheckpointAnswer((await pending) as GateResult, run.log);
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

/**
 * Round 2 of #891, D1: the reader's own read-back of the checkpoint it just sealed. The bytes
 * the oracle sees come from `openCheckpointForTrial` with the trial's receipt, never from the
 * transport's copy; when that read-back fails the call is `uncertain` with `integrity:<code>`
 * only and the operator gets the violations. Every case below has the guest's file right, so
 * a reader that decided from the transport's bytes (or skipped the read-back) would answer
 * `verified`.
 */
describe("the mid-run read-back: a checkpoint that fails integrity is never decided (VA-16)", () => {
  const runDir = () => join(vaultRoot, RUN);
  const cpDir = (k: number) => join(runDir(), "checkpoints", String(k));
  const groundTruth = () => join(runDir(), "sealed", "ground-truth.json");

  /** A copy of the oracle source outside the repo, so a route can change or remove it. */
  function oracleCopy(): string {
    const dir = join(base, "oracle");
    mkdirSync(dir, { recursive: true });
    const p = join(dir, "families.ts");
    copyFileSync(join(ROOT, "src/gate/families.ts"), p);
    return p;
  }

  function rewrite(path: string, content: string | Uint8Array): void {
    chmodSync(path, 0o600);
    writeFileSync(path, content);
    chmodSync(path, 0o400);
  }

  /** Run `tamper(k)` right after the vault seals checkpoint `k` and before the reader reads it. */
  function afterEachSeal(tamper: (k: number) => void): void {
    const sealCheckpoint = vault.checkpoint.bind(vault);
    vault.checkpoint = (...args: Parameters<VerdictVault["checkpoint"]>) => {
      const taken = sealCheckpoint(...args);
      tamper(taken.k);
      return taken;
    };
  }

  /**
   * The fixed agent-facing answer of a failed read-back: code-keyed reasons only, no path and
   * no integrity code (H-16, #1045). The operator's logged copy of the same decision carries
   * the integrity codes.
   */
  function expectIntegrityAnswer(
    r: GateResult,
    violations: readonly IntegrityViolation[],
    logged: GateResult | undefined,
  ): void {
    expect(r.verdict).toBe("uncertain");
    expect(r.accepted).toBe(false);
    expect(r.reasonCodes).toEqual(["STATE_UNREADABLE", "CLAIM_RECORDED"]);
    expect(r.reasons).toEqual(agentReasons(r.reasonCodes));
    expect(r.reasons.join("\n")).not.toContain(base);
    expect(r.reasons.join("\n")).not.toContain("integrity");
    expect(r.evidenceRefs).toEqual([]);
    expect(r).not.toHaveProperty("oracle");
    expect(logged).toEqual({
      ...r,
      reasons: [
        `could not look: integrity check failed (${integrityCodes(violations).join(", ")})`,
      ],
    });
    expect((logged as GateResult).reasons.join("\n")).not.toContain(base);
  }

  interface Route {
    name: string;
    code: IntegrityViolationCode;
    /** While the transport takes the copy (`copy`), or after the seal and before the read (`seal`). */
    when: "copy" | "seal";
    tamper: (ctx: { k: number; oracle: string }) => void;
    /** The route needs a checkpoint before the tampered one (the tampered call is the second). */
    second?: boolean;
    /**
     * The trial's own end, when it is not `uncertain`. `rejects`: the harness cannot write the
     * stop marker on a broken seal, so the trial has no verdict (a harness fault, never an
     * agent outcome). `verified`: the route leaves no trace the stop marker could miss (see
     * the route), and the final capture it decides from is intact.
     */
    final?: "rejects" | "verified";
    /** With `final: "rejects"`: what the trial rejects with (default: the broken seal's). */
    rejectsWith?: RegExp;
  }

  const sha256 = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

  /**
   * Round 3 of #891, D7: a stop marker planted between the seal of checkpoint `k` and its
   * read-back. Its list names the checkpoint's true manifest and, unless `sealDigest` is
   * given, the trial's true seal, so the stop-marker check alone can refuse it. `mac`: sign
   * it with the trial's key (`true`) or not (`false`: an all-zero MAC).
   */
  function plantStop(k: number, mac: boolean, sealDigest?: string): void {
    const seal = readFileSync(join(runDir(), "seal.json"));
    const body = {
      version: VAULT_FORMAT_VERSION,
      runId: RUN,
      stoppedAt: new Date().toISOString(),
      sealDigest: sealDigest ?? sha256(seal),
      checkpoints: [sha256(readFileSync(join(cpDir(k), "checkpoint.json")))],
    };
    const signed = {
      ...body,
      mac: mac ? createHmac("sha256", KEY).update(canonical(body)).digest("hex") : "0".repeat(64),
    };
    writeFileSync(join(runDir(), "stop.json"), `${canonical(signed)}\n`, { mode: 0o400 });
  }

  const routes: Route[] = [
    // The sealed side, changed by the transport while it takes the copy.
    {
      name: "the sealed ground truth made writable (the round-1 probe)",
      code: "sealed-file-writable",
      when: "copy",
      tamper: () => chmodSync(groundTruth(), 0o644),
    },
    {
      name: "the sealed ground truth edited",
      code: "sealed-file-hash",
      when: "copy",
      tamper: () => {
        const gt = JSON.parse(readFileSync(groundTruth(), "utf8"));
        gt.spec.newValue = "WRONG";
        rewrite(groundTruth(), JSON.stringify(gt));
      },
    },
    {
      name: "the sealed ground truth deleted",
      code: "sealed-file-missing",
      when: "copy",
      tamper: () => unlinkSync(groundTruth()),
    },
    {
      name: "an oracle source changed",
      code: "oracle-source-hash",
      when: "copy",
      tamper: ({ oracle }) => appendFileSync(oracle, "\n// changed\n"),
    },
    {
      name: "an oracle source removed",
      code: "oracle-source-missing",
      when: "copy",
      tamper: ({ oracle }) => unlinkSync(oracle),
    },
    {
      name: "the seal manifest edited",
      code: "seal-signature",
      // During the copy the vault itself refuses to seal a checkpoint on it (no checkpoint
      // taken); between the seal and the read-back, the read-back catches it.
      when: "seal",
      final: "rejects",
      tamper: () => {
        const p = join(runDir(), "seal.json");
        const m = JSON.parse(readFileSync(p, "utf8"));
        m.oracle.id = "another@1";
        rewrite(p, `${canonical(m)}\n`);
      },
    },
    {
      name: "the run directory opened up",
      code: "vault-permissions",
      when: "copy",
      tamper: () => chmodSync(runDir(), 0o755),
    },
    // The checkpoint itself, changed between the seal and the read-back.
    {
      name: "checkpoint bytes edited",
      code: "checkpoint-file-hash",
      when: "seal",
      tamper: ({ k }) => rewrite(join(cpDir(k), STATE), WRONG),
    },
    {
      name: "manifest re-hashed without the key",
      code: "checkpoint-signature",
      when: "seal",
      tamper: ({ k }) => {
        const p = join(cpDir(k), "checkpoint.json");
        const m = JSON.parse(readFileSync(p, "utf8"));
        m.files[`checkpoints/${k}/${STATE}`].sha256 = "b".repeat(64);
        rewrite(p, `${canonical(m)}\n`);
      },
    },
    {
      name: "the manifest deleted",
      code: "checkpoint-missing",
      when: "seal",
      tamper: ({ k }) => unlinkSync(join(cpDir(k), "checkpoint.json")),
    },
    {
      name: "the checkpoint removed",
      code: "checkpoint-missing",
      when: "seal",
      // Removed before the stop, the checkpoint is one the stop marker never lists: the vault
      // after it looks like a trial that took no checkpoint. The mid-run call is still refused,
      // and the final verdict is the intact final capture's (a checkpoint is never evidence).
      final: "verified",
      tamper: ({ k }) => rmSync(cpDir(k), { recursive: true, force: true }),
    },
    {
      name: "the checkpoint file deleted",
      code: "checkpoint-file-missing",
      when: "seal",
      tamper: ({ k }) => unlinkSync(join(cpDir(k), STATE)),
    },
    {
      name: "an extra file in the checkpoint directory",
      code: "unexpected-file",
      when: "seal",
      tamper: ({ k }) => writeFileSync(join(cpDir(k), "persisted", "extra.csv"), "x"),
    },
    {
      name: "the checkpoint file made writable",
      code: "checkpoint-file-writable",
      when: "seal",
      tamper: ({ k }) => chmodSync(join(cpDir(k), STATE), 0o600),
    },
    {
      name: "the checkpoint file replaced by a hard link",
      code: "checkpoint-file-not-regular",
      when: "seal",
      tamper: ({ k }) => {
        const p = join(cpDir(k), STATE);
        const outside = join(base, "agent", "planted.csv");
        writeFileSync(outside, readFileSync(p));
        chmodSync(outside, 0o400);
        unlinkSync(p);
        linkSync(outside, p);
      },
    },
    {
      name: "the checkpoint file replaced by a symlink",
      code: "checkpoint-file-not-regular",
      when: "seal",
      tamper: ({ k }) => {
        const p = join(cpDir(k), STATE);
        const outside = join(base, "agent", "planted.csv");
        writeFileSync(outside, readFileSync(p));
        unlinkSync(p);
        symlinkSync(outside, p);
      },
    },
    {
      name: "the manifest copied from another trial",
      code: "checkpoint-signature",
      when: "seal",
      tamper: ({ k }) => {
        const other = new VerdictVault({
          root: join(base, "other-vault"),
          key: KEY,
          agentRoots: [join(base, "agent")],
        });
        other.seal(RUN, {
          groundTruth: gateGroundTruth(buildRegistry([gateEntryFor(T)]).get(T.taskId) as never),
          fixtures: {},
          oracle: { id: "x@1", sourceFiles: [join(ROOT, "src/gate/families.ts")] },
        });
        other.checkpoint(RUN, { [STATE]: Buffer.from(RIGHT) }, currentAnchor(Buffer.from("")));
        rewrite(
          join(cpDir(k), "checkpoint.json"),
          readFileSync(join(base, "other-vault", RUN, "checkpoints", "1", "checkpoint.json")),
        );
      },
    },
    {
      name: "checkpoints 1 and 2 swapped before checkpoint 2 is read",
      code: "checkpoint-signature",
      when: "seal",
      second: true,
      tamper: ({ k }) => {
        if (k !== 2) return;
        const tmp = join(runDir(), "checkpoints", "tmp");
        renameSync(cpDir(1), tmp);
        renameSync(cpDir(2), cpDir(1));
        renameSync(tmp, cpDir(2));
      },
    },
    // Round 3, D7: a stop marker planted between the seal and the read-back. The open must
    // check it (kills W18 and W19). The harness then cannot write its own stop marker over it,
    // so the trial rejects with no verdict (a harness fault, never an agent outcome).
    {
      name: "a garbage stop marker planted",
      code: "stop-signature",
      when: "seal",
      final: "rejects",
      rejectsWith: /EEXIST/,
      tamper: () =>
        writeFileSync(join(runDir(), "stop.json"), "not a stop marker\n", { mode: 0o400 }),
    },
    {
      name: "an unsigned stop marker planted",
      code: "stop-signature",
      when: "seal",
      final: "rejects",
      rejectsWith: /EEXIST/,
      tamper: ({ k }) => plantStop(k, false),
    },
    {
      name: "a correctly MAC'd stop marker bound to another seal planted",
      code: "stop-signature",
      when: "seal",
      final: "rejects",
      rejectsWith: /EEXIST/,
      tamper: ({ k }) => plantStop(k, true, "d".repeat(64)),
    },
  ];

  for (const route of routes) {
    it(`${route.name}: ${route.code} at the mid-run call, never decided, and the trial never verified`, async () => {
      const oracle = oracleCopy();
      const batches: (readonly IntegrityViolation[])[] = [];
      const calls: GateResult[] = [];
      // The operator's decision log, in call order (each mid-run call settles before the next).
      const decisions: GateResult[] = [];
      let copies = 0;
      let finalAsked = false;
      const seen: CheckpointEvent[] = [];
      if (route.when === "seal") afterEachSeal((k) => route.tamper({ k, oracle }));
      const running = trial(
        async (gate, guest) => {
          if (route.second) {
            guest.doc = WRONG;
            calls.push(await gate.check(S3));
          }
          guest.doc = RIGHT;
          calls.push(await gate.check(S3));
        },
        {
          captureCheckpoints: { max: 4 },
          oracleSources: [oracle],
          onIntegrity: (v) => batches.push(v),
          onDecision: (r) => {
            decisions.push(r);
          },
          onCheckpoint: (e) => seen.push(e),
          checkpoint: async (g) => {
            copies += 1;
            if (route.when === "copy") route.tamper({ k: copies, oracle });
            return { kind: "copy", artifacts: { [STATE]: Buffer.from(g.doc as string) } };
          },
          onFinalCapture: () => {
            finalAsked = true;
          },
        },
      );
      let run: TrialRun | undefined;
      if (route.final === "rejects")
        await expect(running).rejects.toThrow(route.rejectsWith ?? /not-sealed/);
      else run = await running;
      expect(calls).toHaveLength(route.second ? 2 : 1);
      if (route.second) expect(calls[0]?.verdict).toBe("refuted");
      const mid = calls.at(-1) as GateResult;
      // The operator hears of the failed read-back at the call itself, before any final check.
      const midBatch = batches[0] as readonly IntegrityViolation[];
      expect(midBatch.map((v) => v.code)).toContain(route.code);
      const midLogged = decisions[calls.length - 1];
      expectIntegrityAnswer(mid, midBatch, midLogged);
      expect(midLogged?.reasons[0]).toContain(`integrity:${route.code}`);
      // A checkpoint was sealed for the call: the refusal is the read-back's, not the copy's.
      expect(seen.map((e) => e.case)).toEqual(route.second ? ["taken", "taken"] : ["taken"]);
      if (route.final === "rejects") {
        expect(finalAsked).toBe(false);
        return;
      }
      const out = decided(run as TrialRun);
      expect(out.result.verdict).toBe(route.final ?? "uncertain");
      if (route.final === undefined) expect(out.result.accepted).toBe(false);
    });
  }

  /**
   * Round 3 of #891, D8: today's answers, pinned, for a tamper outside checkpoint `k` and the
   * sealed files the seal lists. The mid-run open reads only the seal, the sealed files, the
   * oracle sources, the stop marker and checkpoint `k` (spec §1.4: "the checkpoint just taken,
   * and nothing else"), so the bytes the oracle decides from are all checked and the call is
   * decided. The whole-vault check at the end still makes the trial `uncertain`, and a
   * checkpoint-on trial is never evidence. Whether the mid-run open should run the whole-vault
   * check is a lead ruling (a product change); if it does, these pins flip on purpose.
   */
  const outside: {
    name: string;
    code: IntegrityViolationCode;
    second?: true;
    tamper: (copy: number) => void;
  }[] = [
    {
      name: "a stray file in checkpoints/",
      code: "unexpected-file",
      tamper: () => {
        mkdirSync(join(runDir(), "checkpoints"), { recursive: true, mode: 0o700 });
        writeFileSync(join(runDir(), "checkpoints", "junk"), "x");
      },
    },
    {
      name: "an extra file under sealed/",
      code: "unexpected-file",
      tamper: () => writeFileSync(join(runDir(), "sealed", "extra.json"), "{}"),
    },
    {
      name: "checkpoint 1's bytes edited while the copy for call 2 is taken",
      code: "checkpoint-file-hash",
      second: true,
      tamper: (copy) => {
        if (copy === 2) rewrite(join(cpDir(1), STATE), RIGHT);
      },
    },
  ];

  for (const route of outside)
    it(`D8 pin: ${route.name}: the mid-run call is decided from checkpoint k; the trial ends uncertain (${route.code})`, async () => {
      const batches: (readonly IntegrityViolation[])[] = [];
      const calls: GateResult[] = [];
      let copies = 0;
      const run = await trial(
        async (gate, guest) => {
          if (route.second) {
            guest.doc = WRONG;
            calls.push(await gate.check(S3));
          }
          guest.doc = RIGHT;
          calls.push(await gate.check(S3));
        },
        {
          captureCheckpoints: { max: 4 },
          onIntegrity: (v) => batches.push(v),
          checkpoint: async (g) => {
            copies += 1;
            route.tamper(copies);
            return { kind: "copy", artifacts: { [STATE]: Buffer.from(g.doc as string) } };
          },
        },
      );
      if (route.second) expect(calls[0]?.verdict).toBe("refuted");
      expect(calls.at(-1)?.verdict).toBe("verified");
      // No violation reported at any mid-run call; only the final check sees the tamper.
      expect(batches).toHaveLength(1);
      expect((batches[0] as readonly IntegrityViolation[]).map((v) => v.code)).toContain(
        route.code,
      );
      const out = decided(run);
      expect(out.result.verdict).toBe("uncertain");
      expect(out.result.accepted).toBe(false);
      expect(out.result.reasons.join("\n")).toContain(`integrity:${route.code}`);
    });

  it("the oracle decides from the sealed copy read back, not from the buffer the transport still holds", async () => {
    // The transport hands back RIGHT and keeps the buffer; once the vault has sealed it, the
    // transport overwrites that buffer in place with a wrong document of the same size. The vault's copy is intact, so the
    // read-back passes and the call is decided from what was sealed.
    const v = T.intent.newValue;
    const wrongSameSize = docWith(`${v.startsWith("X") ? "Y" : "X"}${v.slice(1)}`);
    expect(Buffer.byteLength(wrongSameSize)).toBe(Buffer.byteLength(RIGHT));
    let held: Buffer | undefined;
    afterEachSeal(() => {
      Buffer.from(wrongSameSize).copy(held as Buffer);
    });
    const calls: GateResult[] = [];
    await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        calls.push(await gate.check(S3));
      },
      {
        captureCheckpoints: { max: 4 },
        checkpoint: async (g) => {
          held = Buffer.from(g.doc as string);
          return { kind: "copy", artifacts: { [STATE]: held } };
        },
      },
    );
    expect(held?.toString()).toBe(wrongSameSize);
    expect(calls[0]?.verdict).toBe("verified");
    expect(calls[0]?.evidenceRefs[0]).toMatchObject({ sha256: sha(RIGHT) });
  });

  it("a registry spec that differs from the sealed ground truth is refused on the checkpoint path as on the final path", async () => {
    // The trial sealed a spec that expects "WRONG"; the gate's registry expects the real value,
    // which the guest's file holds. Deciding from the registry alone would be `verified`.
    const real = buildRegistry([gateEntryFor(T)]);
    const entry = gateEntryFor(T);
    const sealedTask = buildRegistry([
      { ...entry, spec: { ...entry.spec, newValue: "WRONG" } },
    ]).get(T.taskId);
    const receipt = vault.seal(RUN, {
      groundTruth: gateGroundTruth(sealedTask as never),
      fixtures: {},
      oracle: { id: "calc-record-edit", sourceFiles: [join(ROOT, "src/gate/families.ts")] },
    });
    const control = new CheckpointControl();
    const events: CheckpointEvent[] = [];
    // `check` returns the operator's copy (the reader's detail), after checking the agent's is
    // its code-keyed projection (H-16, #1045).
    const gate = operatorCopy(
      {
        tasks: real,
        vault,
        binding: { runId: RUN, receipt },
        taskId: T.taskId,
        checkpoints: {
          max: 4,
          control,
          capture: async (): Promise<CheckpointCopy> => ({
            kind: "copy",
            artifacts: { [STATE]: Buffer.from(RIGHT) },
          }),
          logBefore: () => currentAnchor(Buffer.from("")),
          onCheckpoint: (e: CheckpointEvent) => events.push(e),
        },
      },
      createSealedGate,
    );
    const mid = await gate.check(S3);
    expect(events.map((e) => [e.case, e.k])).toEqual([["taken", 1]]);
    expect(mid.verdict).toBe("uncertain");
    expect(mid.accepted).toBe(false);
    expect(mid.reasonCodes).toEqual(["STATE_UNREADABLE", "CLAIM_RECORDED"]);
    expect(mid.reasons).toEqual(["could not look: integrity: sealed spec differs from the gate's"]);
    expect(mid.evidenceRefs).toEqual([]);
    // The final path refuses it with the same answer.
    await control.stop();
    vault.markAgentStopped(RUN);
    vault.capture(RUN, { [STATE]: Buffer.from(RIGHT) });
    const final = await gate.check(S3);
    expect(final.reasons).toEqual(mid.reasons);
    expect(final.verdict).toBe("uncertain");
  });

  it("D2: a copy over STATE_FILE_LIMIT is refused, seals nothing and spends no budget", async () => {
    const calls: GateResult[] = [];
    let big = true;
    const run = await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        calls.push(await gate.check(S3));
        big = false;
        calls.push(await gate.check(S3));
      },
      {
        captureCheckpoints: { max: 1 },
        checkpoint: async (g) => ({
          kind: "copy",
          artifacts: {
            [STATE]: big ? new Uint8Array(STATE_FILE_LIMIT + 1) : Buffer.from(g.doc as string),
          },
        }),
      },
    );
    expectNoCheckpointAnswer(calls[0] as GateResult, run.log);
    expect(run.events.map((e) => [e.case, e.k])).toEqual([
      ["copy-failed", undefined],
      ["taken", 1],
    ]);
    expect(String((run.events[0]?.error as Error | undefined)?.message)).toMatch(
      new RegExp(`larger than ${STATE_FILE_LIMIT} bytes`),
    );
    // Nothing of the oversized copy was sealed: checkpoint 1 is the second call's.
    expect(readFileSync(join(cpDir(1), STATE), "utf8")).toBe(RIGHT);
    expect(existsSync(cpDir(2))).toBe(false);
    expect(calls[1]?.verdict).toBe("verified");
    // Exactly at the limit is not refused for size.
    freshVault();
    const atLimit = await trial(
      async (gate, guest) => {
        guest.doc = RIGHT;
        await gate.check(S3);
      },
      {
        captureCheckpoints: { max: 1 },
        checkpoint: async () => ({
          kind: "copy",
          artifacts: { [STATE]: new Uint8Array(STATE_FILE_LIMIT) },
        }),
      },
    );
    expect(atLimit.events.map((e) => e.case)).toEqual(["taken"]);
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
