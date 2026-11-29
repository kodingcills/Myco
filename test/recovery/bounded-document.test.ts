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
    for (const bad of [[1, 2, 3], "doc", null, { byteLength: 1 }]) {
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
  it("defaults are finite and positive", () => {
    expect(DOCUMENT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(Number.isSafeInteger(DOCUMENT_TIMEOUT_MS)).toBe(true);
    expect(DRAIN_TIMEOUT_MS).toBeGreaterThan(0);
    expect(Number.isSafeInteger(DRAIN_TIMEOUT_MS)).toBe(true);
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
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => build(document, { documentTimeoutMs: bad })).toThrow(/documentTimeoutMs/);
      expect(() => build(document, { drainTimeoutMs: bad })).toThrow(/drainTimeoutMs/);
    }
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
    expect(await settleWithin(closing)).toEqual({ drained: true });
    expect(order).toEqual(["write landed", "close resolved"]);
    expect(await call).toEqual({ ok: true });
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
    expect(await settleWithin(closing)).toEqual({ drained: true });
    expect(order).toEqual(["write landed", "close resolved"]);
  });

  it("a write still running at the drain deadline gives drained: false, promptly", async () => {
    const t = build({ read: async () => enc("x"), write: never }, { drainTimeoutMs: 20 });
    void t.call("snapshot_restore_start");
    expect(await settleWithin(t.close())).toEqual({ drained: false });
  });

  it("a read still running at the drain deadline gives drained: false", async () => {
    const t = build({ read: never, write: async () => {} }, { drainTimeoutMs: 20 });
    const take = t.call("checkpoint_take");
    expect(await settleWithin(t.close())).toEqual({ drained: false });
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
    expect(await settleWithin(closing)).toEqual({ drained: true });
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
    expect(await settleWithin(t.close(), 50)).toEqual({ drained: true });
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
