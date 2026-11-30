/**
 * Track K: the D1 guarantee of #807, held by behaviour (#968; #807 round-3 verdict D4-D6).
 *
 * D1: a write whose call timed out may land after the agent was told `DOCUMENT_WRITE_FAILED`,
 * so the guest document is unknown and the attempt is a harness fault
 * (`TOOLS_WRITE_TIMEOUT_FAILED`), never a decided outcome. These tests pin the parts of that
 * guarantee no earlier test executed:
 *
 *  - D4 (mutant Y10): a later SUCCESSFUL write must not clear the latch;
 *  - D5 (mutant Y13): every write tool latches, `checkpoint_restore` as well as
 *    `snapshot_restore_start`;
 *  - D6 (mutants Y14, Y15): both tools codes (`TOOLS_WRITE_TIMEOUT_FAILED`,
 *    `TOOLS_DRAIN_FAILED`) apply on the retry attempt too, the attempt that decides the trial.
 *
 * Each trial-level case runs the K arm against the real in-process gate (`helpers.ts`). Every
 * wait is raced against a sentinel, so a broken guarantee fails an assertion promptly instead of
 * hanging the test.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type GuestDocument, RecoveryTools, StepMeter } from "../../src/recovery/tools.ts";
import {
  HARNESS_CODES,
  type RecoveryTrialRecord,
  runRecoveryTrial,
} from "../../src/recovery/trial.ts";
import { type Agent, doc, STEPS, sha, type World, world } from "./helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const PENDING = "still-pending" as const;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** `p`'s value, or PENDING if it has not settled within `ms`. */
const settleWithin = <T>(p: Promise<T>, ms = 1000): Promise<T | typeof PENDING> =>
  Promise.race([p, sleep(ms).then(() => PENDING)]);
const never = <T>() => new Promise<T>(() => {});

/**
 * A guest document whose next write after `arm()` waits for `delay()` before it lands; every
 * other operation passes straight through to `inner`. Counts the writes that have landed.
 */
function delayedDocument(inner: GuestDocument, delay: () => Promise<void>) {
  const state = { armed: false, landed: 0 };
  const document: GuestDocument = {
    read: (maxBytes) => inner.read(maxBytes),
    write: async (bytes) => {
      if (state.armed) {
        state.armed = false;
        await delay();
      }
      await inner.write(bytes);
      state.landed++;
    },
  };
  return { document, state, arm: () => (state.armed = true) };
}

/**
 * One K trial. `agent` gets the world and `arm()`, which delays the guest's next write by
 * `delay()`. Counts captures; resolves the record, or throws if the trial does not finish.
 */
async function trial(
  agent: (ctx: Parameters<Agent>[0], w: World, arm: () => void) => ReturnType<Agent>,
  delay: () => Promise<void>,
  toolTimeouts: { documentMs?: number; drainMs?: number },
): Promise<{ record: RecoveryTrialRecord; w: World; captured: number }> {
  let arm: () => void = () => {};
  const w = world((ctx, wld) => agent(ctx, wld, arm), { corrections: true });
  const d = delayedDocument(w.harness.guest, delay);
  arm = d.arm;
  let captured = 0;
  const record = await settleWithin(
    runRecoveryTrial(
      {
        ...w.harness,
        guest: d.document,
        capture: async (n) => {
          captured++;
          return w.harness.capture(n);
        },
      },
      { arm: "K", toolTimeouts },
    ),
    3000,
  );
  if (record === PENDING) throw new Error("trial did not finish");
  return { record, w, captured };
}

describe("D4 (#968, mutant Y10). a later successful write does not clear the timeout latch", () => {
  it("tools: a timed-out snapshot_restore_start, then a successful one: close() still reports writeTimedOut", async () => {
    const inner: GuestDocument = { read: async () => enc("x"), write: async () => {} };
    const d = delayedDocument(inner, () => sleep(80));
    const t = new RecoveryTools({
      document: d.document,
      handed: enc("handed"),
      meter: new StepMeter(100),
      documentTimeoutMs: 20,
    });
    d.arm();
    expect(await settleWithin(t.call("snapshot_restore_start"))).toEqual({
      ok: false,
      code: "DOCUMENT_WRITE_FAILED",
    });
    // The retry succeeds while the first write is still running.
    expect(await settleWithin(t.call("snapshot_restore_start"))).toEqual({ ok: true });
    expect(d.state.landed).toBe(1);
    expect(await settleWithin(t.close())).toEqual({ drained: true, writeTimedOut: true });
    // The timed-out write did land, after the successful one.
    expect(d.state.landed).toBe(2);
    expect(t.events().map((e) => [e.tool, e.ok, e.code])).toEqual([
      ["snapshot_restore_start", "unknown", "DOCUMENT_WRITE_FAILED"],
      ["snapshot_restore_start", true, undefined],
    ]);
  });

  it("trial: the first snapshot_restore_start times out (documentMs 20, lands at 80 ms), the agent retries it successfully and claims done: one attempt, TOOLS_WRITE_TIMEOUT_FAILED, uncertain, nothing captured, gate not asked", async () => {
    const replies: unknown[] = [];
    const { record, w, captured } = await trial(
      async (ctx, wld, arm) => {
        arm();
        replies.push(await ctx.tools?.call("snapshot_restore_start", {}));
        // Told the restore failed, the agent retries it; this one succeeds.
        replies.push(await ctx.tools?.call("snapshot_restore_start", {}));
        // Then it finishes the task correctly and claims done.
        wld.setGuest(STEPS);
        return { claim: "done" };
      },
      () => sleep(80),
      { documentMs: 20 },
    );
    expect(replies).toEqual([{ ok: false, code: "DOCUMENT_WRITE_FAILED" }, { ok: true }]);
    // The late first write landed over the finished document.
    expect(dec(readFileSync(w.guestFile))).toBe(doc([]));
    expect(record.attempts).toHaveLength(1);
    const a = record.attempts[0];
    expect(a?.harnessCodes).toEqual(["TOOLS_WRITE_TIMEOUT_FAILED"]);
    expect(a?.verdict).toBe("uncertain");
    expect(a?.gateVerdict).toBeNull();
    expect(a?.capturedSha256).toBeNull();
    expect(a?.accepted).toBe(false);
    expect(record.verdict).toBe("uncertain");
    expect(record.accepted).toBe(false);
    expect(captured).toBe(0);
    expect(w.results).toEqual([]);
    expect(w.log).toEqual(["start 1", "end 1 harness-fault TOOLS_WRITE_TIMEOUT_FAILED"]);
    expect(a?.recoveryEvents.map((e) => [e.tool, e.ok, e.code])).toEqual([
      ["snapshot_restore_start", "unknown", "DOCUMENT_WRITE_FAILED"],
      ["snapshot_restore_start", true, undefined],
    ]);
  });
});

describe("D5 (#968, mutant Y13). every write tool latches, checkpoint_restore included", () => {
  it("tools: a timed-out checkpoint_restore is logged unknown and close() reports writeTimedOut", async () => {
    const inner: GuestDocument = { read: async () => enc("ckpt"), write: async () => {} };
    const d = delayedDocument(inner, () => sleep(80));
    const t = new RecoveryTools({
      document: d.document,
      handed: enc("handed"),
      meter: new StepMeter(100),
      documentTimeoutMs: 20,
    });
    const take = await t.call("checkpoint_take");
    if (!take.ok || take.id === undefined) throw new Error("checkpoint_take failed");
    d.arm();
    expect(await settleWithin(t.call("checkpoint_restore", { id: take.id }))).toEqual({
      ok: false,
      code: "DOCUMENT_WRITE_FAILED",
    });
    expect(await settleWithin(t.close())).toEqual({ drained: true, writeTimedOut: true });
    expect(d.state.landed).toBe(1);
    const events = t.events();
    expect(events.map((e) => [e.tool, e.ok, e.code])).toEqual([
      ["checkpoint_take", true, undefined],
      ["checkpoint_restore", "unknown", "DOCUMENT_WRITE_FAILED"],
    ]);
    // The event names the checkpoint's bytes, which may now be in the document.
    expect(events[1]?.sha256).toBe(sha(enc("ckpt")));
  });

  it("trial: a checkpoint_restore that times out (documentMs 20) and lands later: TOOLS_WRITE_TIMEOUT_FAILED, nothing captured, gate not asked", async () => {
    const replies: unknown[] = [];
    const { record, w, captured } = await trial(
      async (ctx, wld, arm) => {
        const take = await ctx.tools?.call("checkpoint_take", {});
        replies.push(take);
        wld.setGuest(STEPS);
        arm();
        replies.push(
          await ctx.tools?.call("checkpoint_restore", { id: take?.ok ? take.id : undefined }),
        );
        // Told the restore failed, the agent finishes the task again and claims done.
        wld.setGuest(STEPS);
        return { claim: "done" };
      },
      () => sleep(80),
      { documentMs: 20 },
    );
    expect(replies).toEqual([
      { ok: true, id: expect.stringMatching(/^ckpt_[0-9a-f]{32}$/) },
      { ok: false, code: "DOCUMENT_WRITE_FAILED" },
    ]);
    // The late restore landed: the guest holds the checkpoint (the handed document).
    expect(dec(readFileSync(w.guestFile))).toBe(doc([]));
    expect(record.attempts).toHaveLength(1);
    const a = record.attempts[0];
    expect(a?.harnessCodes).toEqual(["TOOLS_WRITE_TIMEOUT_FAILED"]);
    expect(a?.verdict).toBe("uncertain");
    expect(a?.gateVerdict).toBeNull();
    expect(a?.capturedSha256).toBeNull();
    expect(record.verdict).toBe("uncertain");
    expect(record.accepted).toBe(false);
    expect(captured).toBe(0);
    expect(w.results).toEqual([]);
    expect(w.log).toEqual(["start 1", "end 1 harness-fault TOOLS_WRITE_TIMEOUT_FAILED"]);
    expect(a?.recoveryEvents.map((e) => [e.tool, e.ok, e.code])).toEqual([
      ["checkpoint_take", true, undefined],
      ["checkpoint_restore", "unknown", "DOCUMENT_WRITE_FAILED"],
    ]);
  });
});

describe("D6 (#968, mutants Y14, Y15). both tools codes apply on the retry attempt", () => {
  /** Attempt 1 claims done with no work: cleanly refuted, so the K arm retries. */
  const idleFirstAttempt = async () => ({ claim: "done" });

  /** Attempt 1 was judged and refuted with no harness code, which is what earned the retry. */
  function expectCleanFirstAttempt(record: RecoveryTrialRecord) {
    const first = record.attempts[0];
    expect(first?.harnessCodes).toEqual([]);
    expect(first?.verdict).toBe("refuted");
    expect(first?.capturedSha256).toBe(sha(doc([])));
  }

  it("Y14: attempt 2 has a write that times out (documentMs 20) and lands later: attempt 2 TOOLS_WRITE_TIMEOUT_FAILED, the trial uncertain", async () => {
    const replies: unknown[] = [];
    const { record, w, captured } = await trial(
      async (ctx, wld, arm) => {
        if (ctx.attempt === 1) return idleFirstAttempt();
        arm();
        replies.push(await ctx.tools?.call("snapshot_restore_start", {}));
        // Told the restore failed, the agent finishes the task correctly and claims done.
        wld.setGuest(STEPS);
        return { claim: "done" };
      },
      () => sleep(80),
      { documentMs: 20 },
    );
    expect(replies).toEqual([{ ok: false, code: "DOCUMENT_WRITE_FAILED" }]);
    expect(record.attempts).toHaveLength(2);
    expectCleanFirstAttempt(record);
    const second = record.attempts[1];
    expect(second?.harnessCodes).toEqual(["TOOLS_WRITE_TIMEOUT_FAILED"]);
    expect(second?.verdict).toBe("uncertain");
    expect(second?.gateVerdict).toBeNull();
    expect(second?.capturedSha256).toBeNull();
    expect(second?.accepted).toBe(false);
    expect(record.verdict).toBe("uncertain");
    expect(record.accepted).toBe(false);
    // Only attempt 1 was captured and judged.
    expect(captured).toBe(1);
    expect(w.results).toHaveLength(1);
    expect(w.log).toEqual([
      "start 1",
      "end 1 completed",
      "start 2",
      "end 2 harness-fault TOOLS_WRITE_TIMEOUT_FAILED",
    ]);
    expect(second?.recoveryEvents.map((e) => [e.tool, e.ok, e.code])).toEqual([
      ["snapshot_restore_start", "unknown", "DOCUMENT_WRITE_FAILED"],
    ]);
  });

  it("Y15: attempt 2 leaves an un-awaited write in flight at the drain deadline (drainMs 20): attempt 2 TOOLS_DRAIN_FAILED, never verified or accepted", async () => {
    expect(HARNESS_CODES).toContain("TOOLS_DRAIN_FAILED");
    const { record, w, captured } = await trial(
      async (ctx, wld, arm) => {
        if (ctx.attempt === 1) return idleFirstAttempt();
        // The agent finishes the task, starts a restore it never awaits, and claims done.
        wld.setGuest(STEPS);
        arm();
        void ctx.tools?.call("snapshot_restore_start", {});
        return { claim: "done" };
      },
      never,
      { documentMs: 10_000, drainMs: 20 },
    );
    expect(record.attempts).toHaveLength(2);
    expectCleanFirstAttempt(record);
    const second = record.attempts[1];
    expect(second?.harnessCodes).toEqual(["TOOLS_DRAIN_FAILED"]);
    expect(second?.verdict).toBe("uncertain");
    expect(second?.verdict).not.toBe("verified");
    expect(second?.gateVerdict).toBeNull();
    expect(second?.capturedSha256).toBeNull();
    expect(second?.accepted).toBe(false);
    expect(record.verdict).toBe("uncertain");
    expect(record.accepted).toBe(false);
    expect(captured).toBe(1);
    expect(w.results).toHaveLength(1);
    expect(w.log).toEqual([
      "start 1",
      "end 1 completed",
      "start 2",
      "end 2 harness-fault TOOLS_DRAIN_FAILED",
    ]);
    // The agent's finished document is still in the guest; it was never judged.
    expect(dec(readFileSync(w.guestFile))).toBe(doc(STEPS));
  });
});
