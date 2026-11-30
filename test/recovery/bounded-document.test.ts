/**
 * Track K: bounded guest-document access by the recovery tools (#601 N1, N3, F2;
 * docs/recovery/recovery.md, acceptance K22-K24).
 *
 *  - N3: the size cap reaches the reader BEFORE anything is read;
 *  - F2 (generic part): every read and write has a hard timeout, so a call cannot hang;
 *  - N1/F3: `close()` waits (bounded) for operations already in flight, and the trial fails
 *    closed as a harness fault (`TOOLS_DRAIN_FAILED`) when one outlives the deadline.
 *
 * Every wait here is raced against a sentinel, so a broken bound fails an assertion promptly
 * instead of hanging the test.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DOCUMENT_TIMEOUT_MS,
  DRAIN_TIMEOUT_MS,
  type GuestDocument,
  MAX_TIMER_MS,
  RECOVERY_DOCUMENT_LIMIT,
  RecoveryTools,
  StepMeter,
} from "../../src/recovery/tools.ts";
import { HARNESS_CODES, runRecoveryTrial } from "../../src/recovery/trial.ts";
import { type Agent, doc, STEPS, sha, world } from "./helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const PENDING = "still-pending" as const;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** `p`'s value, or PENDING if it has not settled within `ms`. */
const settleWithin = <T>(p: Promise<T>, ms = 1000): Promise<T | typeof PENDING> =>
  Promise.race([p, sleep(ms).then(() => PENDING)]);
const never = <T>() => new Promise<T>(() => {});

function gate() {
  let release: () => void = () => {};
  const opened = new Promise<void>((r) => {
    release = r;
  });
  return { opened, release };
}

function build(
  document: GuestDocument,
  extra: Partial<ConstructorParameters<typeof RecoveryTools>[0]> = {},
) {
  return new RecoveryTools({
    document,
    handed: enc("handed"),
    meter: new StepMeter(100),
    ...extra,
  });
}

describe("K22 (#601 N3). the size cap reaches the reader before anything is read", () => {
  it("checkpoint_take passes maxBytes to read(); the default is the gate's state-file limit", async () => {
    const seen: unknown[] = [];
    const document: GuestDocument = {
      read: async (maxBytes) => {
        seen.push(maxBytes);
        return enc("doc");
      },
      write: async () => {},
    };
    expect((await build(document).call("checkpoint_take")).ok).toBe(true);
    expect((await build(document, { maxBytes: 7 }).call("checkpoint_take")).ok).toBe(true);
    expect(seen).toEqual([RECOVERY_DOCUMENT_LIMIT, 7]);
  });

  it("a reader honouring the cap (maxBytes + 1 bytes for an oversized file) is DOCUMENT_TOO_LARGE, nothing stored", async () => {
    const file = enc("0123456789abcdef"); // 16 bytes, larger than the cap of 8
    let bytesRead = 0;
    const document: GuestDocument = {
      read: async (maxBytes) => {
        const out = file.slice(0, maxBytes + 1);
        bytesRead += out.byteLength;
        return out;
      },
      write: async () => {},
    };
    const t = build(document, { maxBytes: 8 });
    expect(await t.call("checkpoint_take")).toEqual({ ok: false, code: "DOCUMENT_TOO_LARGE" });
    expect(bytesRead).toBe(9);
    expect(t.events().map((e) => e.sha256)).toEqual([undefined]);
  });

  it("a reader ignoring the cap is still refused after the read", async () => {
    const document: GuestDocument = { read: async () => enc("0123456789"), write: async () => {} };
    expect(await build(document, { maxBytes: 9 }).call("checkpoint_take")).toEqual({
      ok: false,
      code: "DOCUMENT_TOO_LARGE",
    });
    expect(await build(document, { maxBytes: 10 }).call("checkpoint_take")).toMatchObject({
      ok: true,
    });
  });

  it("a reader returning anything but bytes is DOCUMENT_UNREADABLE", async () => {
    for (const bad of [
      [1, 2, 3],
      "doc",
      null,
      { byteLength: 1 },
      new Uint16Array([1, 2]),
      new DataView(new ArrayBuffer(2)),
      new ArrayBuffer(2),
    ]) {
      const document = {
        read: async () => bad,
        write: async () => {},
      } as unknown as GuestDocument;
      expect(await build(document).call("checkpoint_take")).toEqual({
        ok: false,
        code: "DOCUMENT_UNREADABLE",
      });
    }
  });
});

describe("K23 (#601 F2). every document read and write has a hard timeout", () => {
  it("defaults are 30 s each, as documented", () => {
    expect(DOCUMENT_TIMEOUT_MS).toBe(30_000);
    expect(DRAIN_TIMEOUT_MS).toBe(30_000);
  });

  it("a read that never returns makes checkpoint_take DOCUMENT_UNREADABLE, not a hang", async () => {
    const t = build({ read: never, write: async () => {} }, { documentTimeoutMs: 20 });
    expect(await settleWithin(t.call("checkpoint_take"))).toEqual({
      ok: false,
      code: "DOCUMENT_UNREADABLE",
    });
  });

  it("a write that never returns makes a restore DOCUMENT_WRITE_FAILED, not a hang", async () => {
    const t = build({ read: async () => enc("x"), write: never }, { documentTimeoutMs: 20 });
    expect(await settleWithin(t.call("snapshot_restore_start"))).toEqual({
      ok: false,
      code: "DOCUMENT_WRITE_FAILED",
    });
    const id = await t.call("checkpoint_take");
    expect(id.ok).toBe(true);
    expect(await settleWithin(t.call("checkpoint_restore", { id: id.ok ? id.id : "" }))).toEqual({
      ok: false,
      code: "DOCUMENT_WRITE_FAILED",
    });
  });

  it("a fast operation is unaffected by the timeout", async () => {
    const t = build(
      { read: async () => enc("x"), write: async () => {} },
      { documentTimeoutMs: 1 },
    );
    expect(await t.call("snapshot_restore_start")).toEqual({ ok: true });
  });

  it("invalid timeouts are refused at construction", () => {
    const document: GuestDocument = { read: async () => enc("x"), write: async () => {} };
    for (const bad of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_TIMER_MS + 1,
      3_000_000_000,
    ]) {
      expect(() => build(document, { documentTimeoutMs: bad })).toThrow(/documentTimeoutMs/);
      expect(() => build(document, { drainTimeoutMs: bad })).toThrow(/drainTimeoutMs/);
    }
    // The largest delay a timer honours is accepted.
    expect(MAX_TIMER_MS).toBe(2 ** 31 - 1);
    expect(() =>
      build(document, { documentTimeoutMs: MAX_TIMER_MS, drainTimeoutMs: MAX_TIMER_MS }),
    ).not.toThrow();
  });
});

describe("K24 (#601 N1/F3). close() drains operations already in flight", () => {
  it("a restore in flight at close() lands before close() resolves", async () => {
    const order: string[] = [];
    const g = gate();
    const t = build({
      read: async () => enc("x"),
      write: async () => {
        await g.opened;
        order.push("write landed");
      },
    });
    const call = t.call("snapshot_restore_start");
    const closing = t.close().then((r) => {
      order.push("close resolved");
      return r;
    });
    await sleep(10);
    expect(order).toEqual([]);
    g.release();
    expect(await settleWithin(closing)).toEqual({ drained: true, writeTimedOut: false });
    expect(order).toEqual(["write landed", "close resolved"]);
    expect(await call).toEqual({ ok: true });
  });

  it("D2: two writes in flight at close(): close() resolves only after BOTH land", async () => {
    const order: string[] = [];
    const g1 = gate();
    const g2 = gate();
    const gates = [g1, g2];
    let n = 0;
    const t = build({
      read: async () => enc("x"),
      write: async () => {
        const i = n++;
        await (gates[i] as ReturnType<typeof gate>).opened;
        order.push(`write ${i + 1} landed`);
      },
    });
    const first = t.call("snapshot_restore_start");
    const second = t.call("snapshot_restore_start");
    const closing = t.close().then((r) => {
      order.push("close resolved");
      return r;
    });
    g1.release();
    await sleep(20);
    // The first write has landed; the second is still running, so close() has not resolved.
    expect(order).toEqual(["write 1 landed"]);
    g2.release();
    expect(await settleWithin(closing)).toEqual({ drained: true, writeTimedOut: false });
    expect(order).toEqual(["write 1 landed", "write 2 landed", "close resolved"]);
    expect([await first, await second]).toEqual([{ ok: true }, { ok: true }]);
  });

  it("D2: two writes in flight, one outliving the drain deadline: drained: false", async () => {
    const g1 = gate();
    let n = 0;
    const t = build(
      {
        read: async () => enc("x"),
        write: async () => (n++ === 0 ? g1.opened : never<void>()),
      },
      { drainTimeoutMs: 50 },
    );
    void t.call("snapshot_restore_start");
    void t.call("snapshot_restore_start");
    const closing = t.close();
    g1.release();
    expect(await settleWithin(closing)).toEqual({ drained: false, writeTimedOut: false });
  });

  it("a write the call gave up on (document timeout) is still drained by close()", async () => {
    const order: string[] = [];
    const g = gate();
    const t = build(
      {
        read: async () => enc("x"),
        write: async () => {
          await g.opened;
          order.push("write landed");
        },
      },
      { documentTimeoutMs: 5, drainTimeoutMs: 2000 },
    );
    expect(await settleWithin(t.call("snapshot_restore_start"))).toEqual({
      ok: false,
      code: "DOCUMENT_WRITE_FAILED",
    });
    const closing = t.close().then((r) => {
      order.push("close resolved");
      return r;
    });
    await sleep(10);
    expect(order).toEqual([]);
    g.release();
    // Drained, but the write outlived its call: the document is unknown (D1).
    expect(await settleWithin(closing)).toEqual({ drained: true, writeTimedOut: true });
    expect(order).toEqual(["write landed", "close resolved"]);
  });

  it("D1: a timed-out write is latched and logged as unknown, even once it has landed", async () => {
    let landed = 0;
    const t = build(
      {
        read: async () => enc("x"),
        write: async () => {
          await sleep(40);
          landed++;
        },
      },
      { documentTimeoutMs: 5 },
    );
    expect(await settleWithin(t.call("snapshot_restore_start"))).toEqual({
      ok: false,
      code: "DOCUMENT_WRITE_FAILED",
    });
    await sleep(80);
    expect(landed).toBe(1);
    // Nothing is in flight any more, yet the latch holds.
    expect(await settleWithin(t.close(), 50)).toEqual({ drained: true, writeTimedOut: true });
    const [ev] = t.events();
    expect(ev?.ok).toBe("unknown");
    expect(ev?.ok).not.toBe(false);
    expect(ev?.code).toBe("DOCUMENT_WRITE_FAILED");
    expect(ev?.sha256).toBe(sha(enc("handed")));
  });

  // D3 (round 2): the latch must be read AFTER the drain, so a call whose timeout fires while
  // close() is draining still reports writeTimedOut. Each test below proves the ordering with
  // gates: close() is called before the document timeout, the reply (which only the timeout can
  // produce) arrives while close() is still pending, and only then does the operation land.

  it("D3: a write whose timeout fires DURING the drain: { drained: true, writeTimedOut: true }", async () => {
    const order: string[] = [];
    const g = gate();
    const t = build(
      {
        read: async () => enc("x"),
        write: async () => {
          await g.opened;
          order.push("write landed");
        },
      },
      { documentTimeoutMs: 20, drainTimeoutMs: 5000 },
    );
    const call = t.call("snapshot_restore_start");
    const closing = t.close().then((r) => {
      order.push("close resolved");
      return r;
    });
    // close() was called before the call timed out: nothing is logged yet.
    expect(t.events()).toEqual([]);
    // The timeout fires while close() is draining.
    expect(await settleWithin(call)).toEqual({ ok: false, code: "DOCUMENT_WRITE_FAILED" });
    order.push("call timed out");
    expect(t.events().map((e) => [e.ok, e.code])).toEqual([["unknown", "DOCUMENT_WRITE_FAILED"]]);
    await sleep(10);
    expect(order).toEqual(["call timed out"]);
    g.release();
    expect(await settleWithin(closing)).toEqual({ drained: true, writeTimedOut: true });
    expect(order).toEqual(["call timed out", "write landed", "close resolved"]);
  });

  it("D3: two writes, the second's timeout fires during the drain: writeTimedOut: true", async () => {
    const g1 = gate();
    const g2 = gate();
    const gates = [g1, g2];
    let n = 0;
    const t = build(
      {
        read: async () => enc("x"),
        write: async () => {
          await (gates[n++] as ReturnType<typeof gate>).opened;
        },
      },
      { documentTimeoutMs: 50, drainTimeoutMs: 5000 },
    );
    const first = t.call("snapshot_restore_start");
    const second = t.call("snapshot_restore_start");
    let closed = false;
    const closing = t.close().then((r) => {
      closed = true;
      return r;
    });
    expect(t.events()).toEqual([]);
    // The first write lands inside its timeout, during the drain.
    g1.release();
    expect(await settleWithin(first)).toEqual({ ok: true });
    // The second times out during the drain; close() is still waiting for it.
    expect(await settleWithin(second)).toEqual({ ok: false, code: "DOCUMENT_WRITE_FAILED" });
    expect(closed).toBe(false);
    g2.release();
    expect(await settleWithin(closing)).toEqual({ drained: true, writeTimedOut: true });
    expect(t.events().map((e) => e.ok)).toEqual([true, "unknown"]);
  });

  it("D3: a READ whose timeout fires during the drain: drained, no latch (a read cannot change the document)", async () => {
    const g = gate();
    let closed = false;
    const t = build(
      {
        read: async () => {
          await g.opened;
          return enc("x");
        },
        write: async () => {},
      },
      { documentTimeoutMs: 20, drainTimeoutMs: 5000 },
    );
    const take = t.call("checkpoint_take");
    const closing = t.close().then((r) => {
      closed = true;
      return r;
    });
    expect(t.events()).toEqual([]);
    // The read's timeout fires during the drain: refused, never an id.
    expect(await settleWithin(take)).toEqual({ ok: false, code: "DOCUMENT_UNREADABLE" });
    expect(closed).toBe(false);
    g.release();
    expect(await settleWithin(closing)).toEqual({ drained: true, writeTimedOut: false });
    expect(t.events().map((e) => [e.ok, e.code])).toEqual([[false, "DOCUMENT_UNREADABLE"]]);
  });

  it("a write that fails promptly is a known failure: ok: false, no latch", async () => {
    const t = build({
      read: async () => enc("x"),
      write: async () => {
        throw new Error("unwritable");
      },
    });
    expect(await t.call("snapshot_restore_start")).toEqual({
      ok: false,
      code: "DOCUMENT_WRITE_FAILED",
    });
    expect(t.events().map((e) => e.ok)).toEqual([false]);
    expect(await t.close()).toEqual({ drained: true, writeTimedOut: false });
  });

  it("a read that times out does not latch: a read cannot change the document", async () => {
    const t = build(
      {
        read: async () => {
          await sleep(30);
          return enc("x");
        },
        write: async () => {},
      },
      { documentTimeoutMs: 5 },
    );
    expect(await t.call("checkpoint_take")).toEqual({ ok: false, code: "DOCUMENT_UNREADABLE" });
    expect(await settleWithin(t.close())).toEqual({ drained: true, writeTimedOut: false });
    expect(t.events().map((e) => e.ok)).toEqual([false]);
  });

  it("a write still running at the drain deadline gives drained: false, promptly", async () => {
    const t = build({ read: async () => enc("x"), write: never }, { drainTimeoutMs: 20 });
    void t.call("snapshot_restore_start");
    expect(await settleWithin(t.close())).toEqual({ drained: false, writeTimedOut: false });
  });

  it("a read still running at the drain deadline gives drained: false", async () => {
    const t = build({ read: never, write: async () => {} }, { drainTimeoutMs: 20 });
    const take = t.call("checkpoint_take");
    expect(await settleWithin(t.close())).toEqual({ drained: false, writeTimedOut: false });
    // The take itself is answered by its own timeout or the close, never with an id.
    void take;
  });

  it("an in-flight operation that fails still drains; close() never rejects", async () => {
    const g = gate();
    const t = build({
      read: async () => enc("x"),
      write: async () => {
        await g.opened;
        throw new Error("/home/secret/path unwritable");
      },
    });
    const call = t.call("snapshot_restore_start");
    const closing = t.close();
    g.release();
    expect(await settleWithin(closing)).toEqual({ drained: true, writeTimedOut: false });
    expect(await call).toEqual({ ok: false, code: "DOCUMENT_WRITE_FAILED" });
  });

  it("nothing in flight: drained at once, and every later call is TOOLS_CLOSED", async () => {
    let writes = 0;
    const t = build({
      read: async () => enc("x"),
      write: async () => {
        writes++;
      },
    });
    expect(await t.call("snapshot_restore_start")).toEqual({ ok: true });
    expect(await settleWithin(t.close(), 50)).toEqual({ drained: true, writeTimedOut: false });
    expect(await t.call("snapshot_restore_start")).toEqual({ ok: false, code: "TOOLS_CLOSED" });
    expect(writes).toBe(1);
  });
});

describe("K24 (trial). capture waits for the drain; an undrained close is a harness fault", () => {
  /** The guest, with the agent's next write delayed (`armed`) by `delay`. */
  function delayedGuest(w: ReturnType<typeof world>, delay: () => Promise<void>) {
    const inner = w.harness.guest;
    const state = { armed: false, captured: 0 };
    const guest: GuestDocument = {
      read: (maxBytes) => inner.read(maxBytes),
      write: async (bytes) => {
        if (state.armed) {
          state.armed = false;
          await delay();
        }
        await inner.write(bytes);
      },
    };
    return { guest, state };
  }

  it("a restore the agent left in flight lands before the harness captures", async () => {
    let state = { armed: false, captured: 0 };
    const agent: Agent = async (ctx, w) => {
      w.setGuest(STEPS);
      state.armed = true;
      void ctx.tools?.call("snapshot_restore_start", {});
      return { claim: "done" };
    };
    const w = world(agent, { corrections: true });
    const d = delayedGuest(w, () => sleep(30));
    state = d.state;
    const record = await settleWithin(
      runRecoveryTrial({ ...w.harness, guest: d.guest }, { arm: "K" }),
      3000,
    );
    if (record === PENDING) throw new Error("trial did not finish");
    // The capture is the restored (handed) document, not the agent's finished one.
    expect(record.attempts[0]?.capturedSha256).toBe(sha(doc([])));
    expect(record.attempts[0]?.harnessCodes).toEqual([]);
    expect(record.attempts[0]?.verdict).toBe("refuted");
  });

  it("a write still in flight at the drain deadline: TOOLS_DRAIN_FAILED, uncertain, nothing captured, no retry", async () => {
    let state = { armed: false, captured: 0 };
    const agent: Agent = async (ctx, w) => {
      w.setGuest(STEPS);
      state.armed = true;
      void ctx.tools?.call("snapshot_restore_start", {});
      return { claim: "done" };
    };
    const w = world(agent, { corrections: true });
    const d = delayedGuest(w, never);
    state = d.state;
    const record = await settleWithin(
      runRecoveryTrial(
        {
          ...w.harness,
          guest: d.guest,
          capture: async (n) => {
            state.captured++;
            return w.harness.capture(n);
          },
        },
        { arm: "K", toolTimeouts: { documentMs: 10_000, drainMs: 20 } },
      ),
      3000,
    );
    if (record === PENDING) throw new Error("trial did not finish");
    expect(HARNESS_CODES).toContain("TOOLS_DRAIN_FAILED");
    expect(record.attempts).toHaveLength(1);
    const a = record.attempts[0];
    expect(a?.harnessCodes).toEqual(["TOOLS_DRAIN_FAILED"]);
    expect(a?.verdict).toBe("uncertain");
    expect(a?.gateVerdict).toBeNull();
    expect(a?.capturedSha256).toBeNull();
    expect(record.accepted).toBe(false);
    expect(state.captured).toBe(0);
    expect(w.results).toEqual([]);
    expect(w.log).toEqual(["start 1", "end 1 harness-fault TOOLS_DRAIN_FAILED"]);
    // The agent's finished document is still in the guest; it was never judged.
    expect(dec(readFileSync(w.guestFile))).toBe(doc(STEPS));
  });

  it("D1 probe: a write that times out (documentMs 20) and lands later (80 ms) is TOOLS_WRITE_TIMEOUT_FAILED, never a decided outcome", async () => {
    let state = { armed: false, captured: 0 };
    const replies: unknown[] = [];
    const agent: Agent = async (ctx, w) => {
      state.armed = true;
      replies.push(await ctx.tools?.call("snapshot_restore_start", {}));
      // Told the restore failed, the agent finishes the task correctly and claims done.
      w.setGuest(STEPS);
      return { claim: "done" };
    };
    const w = world(agent, { corrections: true });
    const d = delayedGuest(w, () => sleep(80));
    state = d.state;
    const record = await settleWithin(
      runRecoveryTrial(
        {
          ...w.harness,
          guest: d.guest,
          capture: async (n) => {
            state.captured++;
            return w.harness.capture(n);
          },
        },
        { arm: "K", toolTimeouts: { documentMs: 20 } },
      ),
      3000,
    );
    if (record === PENDING) throw new Error("trial did not finish");
    expect(replies).toEqual([{ ok: false, code: "DOCUMENT_WRITE_FAILED" }]);
    // The late write did land: the guest now holds the handed document, not the agent's.
    expect(dec(readFileSync(w.guestFile))).toBe(doc([]));
    expect(HARNESS_CODES).toContain("TOOLS_WRITE_TIMEOUT_FAILED");
    expect(record.attempts).toHaveLength(1);
    const a = record.attempts[0];
    expect(a?.harnessCodes).toEqual(["TOOLS_WRITE_TIMEOUT_FAILED"]);
    expect(a?.verdict).toBe("uncertain");
    expect(a?.gateVerdict).toBeNull();
    expect(a?.capturedSha256).toBeNull();
    expect(record.verdict).toBe("uncertain");
    expect(record.accepted).toBe(false);
    expect(state.captured).toBe(0);
    expect(w.results).toEqual([]);
    expect(w.log).toEqual(["start 1", "end 1 harness-fault TOOLS_WRITE_TIMEOUT_FAILED"]);
    // The operator log records the restore as unknown, not as a failed write.
    expect(a?.recoveryEvents.map((e) => [e.tool, e.ok, e.code])).toEqual([
      ["snapshot_restore_start", "unknown", "DOCUMENT_WRITE_FAILED"],
    ]);
  });

  /**
   * One K trial whose agent sets the finished document, starts `calls` WITHOUT awaiting them and
   * claims done at once, so the trial closes the tools before any call can time out. The guest
   * holds the agent's n-th armed operation (`held[n]`, true = held) until `release()`; the
   * others pass through. Returns once every call has replied, with the trial still running.
   */
  async function unawaited(calls: readonly string[], held: readonly boolean[], documentMs: number) {
    const replies: Promise<unknown>[] = [];
    const g = gate();
    const started = gate();
    const state = { armed: false, ops: 0, captured: 0 };
    const agent: Agent = async (ctx, w) => {
      w.setGuest(STEPS);
      state.armed = true;
      for (const c of calls) replies.push(ctx.tools?.call(c, {}) as Promise<unknown>);
      started.release();
      return { claim: "done" };
    };
    const w = world(agent, { corrections: true });
    const inner = w.harness.guest;
    const hold = async () => {
      if (state.armed && held[state.ops++]) await g.opened;
    };
    const guest: GuestDocument = {
      read: async (maxBytes) => {
        await hold();
        return inner.read(maxBytes);
      },
      write: async (bytes) => {
        await hold();
        await inner.write(bytes);
      },
    };
    let finished = false;
    const trial = runRecoveryTrial(
      {
        ...w.harness,
        guest,
        capture: async (n) => {
          state.captured++;
          return w.harness.capture(n);
        },
      },
      { arm: "K", toolTimeouts: { documentMs } },
    ).then((r) => {
      finished = true;
      return r;
    });
    await started.opened;
    const answered = await settleWithin(Promise.all(replies), 3000);
    // Every timeout fired while the trial was draining: nothing captured, still running.
    const duringDrain = { finished, captured: state.captured };
    g.release();
    const record = await settleWithin(trial, 3000);
    if (record === PENDING) throw new Error("trial did not finish");
    return { answered, duringDrain, record, w, captured: state.captured };
  }

  it("D3 probe: an un-awaited write whose timeout fires during the drain is TOOLS_WRITE_TIMEOUT_FAILED, nothing captured, one attempt", async () => {
    const { answered, duringDrain, record, w, captured } = await unawaited(
      ["snapshot_restore_start"],
      [true],
      100,
    );
    expect(answered).toEqual([{ ok: false, code: "DOCUMENT_WRITE_FAILED" }]);
    expect(duringDrain).toEqual({ finished: false, captured: 0 });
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
      ["snapshot_restore_start", "unknown", "DOCUMENT_WRITE_FAILED"],
    ]);
    // The late write landed: the guest holds the handed document, which was never judged.
    expect(dec(readFileSync(w.guestFile))).toBe(doc([]));
  });

  it("D3 probe: two un-awaited writes, the second times out during the drain: TOOLS_WRITE_TIMEOUT_FAILED, nothing captured", async () => {
    const { answered, duringDrain, record, w, captured } = await unawaited(
      ["snapshot_restore_start", "snapshot_restore_start"],
      [false, true],
      100,
    );
    expect(answered).toEqual([{ ok: true }, { ok: false, code: "DOCUMENT_WRITE_FAILED" }]);
    expect(duringDrain).toEqual({ finished: false, captured: 0 });
    expect(record.attempts).toHaveLength(1);
    const a = record.attempts[0];
    expect(a?.harnessCodes).toEqual(["TOOLS_WRITE_TIMEOUT_FAILED"]);
    expect(a?.verdict).toBe("uncertain");
    expect(a?.gateVerdict).toBeNull();
    expect(a?.capturedSha256).toBeNull();
    expect(captured).toBe(0);
    expect(w.results).toEqual([]);
    expect(w.log).toEqual(["start 1", "end 1 harness-fault TOOLS_WRITE_TIMEOUT_FAILED"]);
    expect(a?.recoveryEvents.map((e) => e.ok)).toEqual([true, "unknown"]);
  });

  it("D3 probe: an un-awaited READ whose timeout fires during the drain is no fault: the attempt is judged normally", async () => {
    const { answered, duringDrain, record, w, captured } = await unawaited(
      ["checkpoint_take"],
      [true],
      100,
    );
    expect(answered).toEqual([{ ok: false, code: "DOCUMENT_UNREADABLE" }]);
    expect(duringDrain).toEqual({ finished: false, captured: 0 });
    expect(record.attempts).toHaveLength(1);
    const a = record.attempts[0];
    expect(a?.harnessCodes).toEqual([]);
    // A read cannot change the document: the agent's finished document is captured and judged.
    expect(a?.capturedSha256).toBe(sha(doc(STEPS)));
    expect(a?.verdict).toBe("verified");
    expect(record.accepted).toBe(true);
    expect(captured).toBe(1);
    expect(w.results).toHaveLength(1);
    expect(a?.recoveryEvents.map((e) => [e.tool, e.ok, e.code])).toEqual([
      ["checkpoint_take", false, "DOCUMENT_UNREADABLE"],
    ]);
  });

  it("the trial hands toolTimeouts.documentMs to the tools: a read slower than it is refused, a faster one is not", async () => {
    /** One K trial whose agent takes a checkpoint through a guest read lasting `readMs`. */
    async function take(readMs: number, documentMs: number) {
      const replies: unknown[] = [];
      const agent: Agent = async (ctx, w) => {
        replies.push(await ctx.tools?.call("checkpoint_take", {}));
        w.setGuest(STEPS);
        return { claim: "done" };
      };
      const w = world(agent, { corrections: true });
      const inner = w.harness.guest;
      const guest: GuestDocument = {
        read: async (maxBytes) => {
          await sleep(readMs);
          return inner.read(maxBytes);
        },
        write: (bytes) => inner.write(bytes),
      };
      const record = await settleWithin(
        runRecoveryTrial({ ...w.harness, guest }, { arm: "K", toolTimeouts: { documentMs } }),
        3000,
      );
      if (record === PENDING) throw new Error("trial did not finish");
      return { replies, record };
    }
    const slow = await take(200, 20);
    expect(slow.replies).toEqual([{ ok: false, code: "DOCUMENT_UNREADABLE" }]);
    // The read finished well inside the default drain window, so the attempt is not a fault.
    expect(slow.record.attempts[0]?.harnessCodes).toEqual([]);
    const fast = await take(30, 5000);
    expect(fast.replies).toEqual([expect.objectContaining({ ok: true })]);
    expect(fast.record.attempts[0]?.harnessCodes).toEqual([]);
  });

  it("the no-recovery arm has no tools to drain and is unaffected", async () => {
    const agent: Agent = async (_ctx, w) => {
      w.setGuest(STEPS);
      return { claim: "done" };
    };
    const w = world(agent);
    const record = await runRecoveryTrial(w.harness, {
      arm: "no-recovery",
      toolTimeouts: { drainMs: 1 },
    });
    expect(record.accepted).toBe(true);
    expect(record.attempts[0]?.harnessCodes).toEqual([]);
  });
});
