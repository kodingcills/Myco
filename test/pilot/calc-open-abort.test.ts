/**
 * #749 item 3: an abort-aware Calc open. `openInCalcVia` takes the trial deadline's signal and
 * stops as soon as it aborts (in the launch, in a UNO call, or in the poll wait), so it never
 * runs past the deadline; `VmTrialStep` classifies a Calc open that the deadline cut short as a
 * `timeout` harness fault, not a `transport-error`. Either way it is a harness fault, never an
 * agent outcome, and the agent is never started. Fakes only: no VM.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HarnessFault } from "../../src/pilot/runner.ts";
import {
  type CalcClient,
  CalcOpenAborted,
  type GuestChannel,
  openInCalcOver,
  openInCalcVia,
  VM_FAULT,
  type VmBackend,
  VmTrialStep,
} from "../../src/pilot/vm-capture.ts";
import { PUBLISHED, ROOT, tmp } from "./helpers.ts";

/** Rejects after `ms`, so a mutant that ignores the signal fails promptly instead of hanging. */
const within = <T>(p: Promise<T>, ms = 300): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms),
    ),
  ]);

const never = <T>() => new Promise<T>(() => {});

describe("openInCalcVia: abort-aware (#749 item 3)", () => {
  it("an already-aborted signal: rejects with CalcOpenAborted and launches nothing", async () => {
    const ac = new AbortController();
    ac.abort();
    let launched = 0;
    const p = openInCalcVia(
      {
        launch: async () => {
          launched++;
          return 1;
        },
        unoEval: async () => ({ ok: true }),
      },
      "C:\\d\\doc.csv",
      { signal: ac.signal },
    );
    await expect(within(p)).rejects.toBeInstanceOf(CalcOpenAborted);
    expect(launched).toBe(0);
  });

  it("aborts during a launch that never returns: rejects promptly", async () => {
    const ac = new AbortController();
    const p = openInCalcVia({ launch: never, unoEval: never }, "C:\\d\\doc.csv", {
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 20);
    await expect(within(p)).rejects.toBeInstanceOf(CalcOpenAborted);
  });

  it("aborts during a UNO call that never returns: rejects promptly, well inside the 60 s bound", async () => {
    const ac = new AbortController();
    let unoCalls = 0;
    const p = openInCalcVia(
      {
        launch: async () => 1,
        unoEval: () => {
          unoCalls++;
          return never();
        },
      },
      "C:\\d\\doc.csv",
      { signal: ac.signal, timeoutMs: 60_000 },
    );
    setTimeout(() => ac.abort(), 20);
    await expect(within(p)).rejects.toBeInstanceOf(CalcOpenAborted);
    expect(unoCalls).toBe(1);
  });

  it("aborts during the poll wait: rejects promptly and polls no more", async () => {
    const ac = new AbortController();
    let unoCalls = 0;
    const p = openInCalcVia(
      {
        launch: async () => 1,
        unoEval: async () => {
          unoCalls++;
          throw new Error("no listener");
        },
      },
      "C:\\d\\doc.csv",
      { signal: ac.signal, sleep: () => never(), timeoutMs: 60_000, pollMs: 500 },
    );
    setTimeout(() => ac.abort(), 20);
    await expect(within(p)).rejects.toBeInstanceOf(CalcOpenAborted);
    expect(unoCalls).toBe(1);
  });

  it("a UNO failure after the abort is still CalcOpenAborted (the deadline wins), not the UNO error", async () => {
    const ac = new AbortController();
    let waits = 0;
    const p = openInCalcVia(
      {
        launch: async () => 1,
        unoEval: async () => {
          ac.abort();
          throw new Error("no listener");
        },
      },
      "C:\\d\\doc.csv",
      // The wait yields a macrotask, so a mutant that keeps polling cannot starve `within`'s timer.
      {
        signal: ac.signal,
        sleep: () => {
          waits++;
          return new Promise<void>((r) => setImmediate(r));
        },
        timeoutMs: 60_000,
      },
    );
    await expect(within(p)).rejects.toBeInstanceOf(CalcOpenAborted);
    // The abort ends the open at once: no poll wait is even scheduled after it.
    expect(waits).toBe(0);
  });

  it("without an abort it still resolves once Calc answers (the signal changes nothing else)", async () => {
    const ac = new AbortController();
    let tries = 0;
    await within(
      openInCalcVia(
        {
          launch: async () => 1,
          unoEval: async () => {
            tries++;
            if (tries < 2) throw new Error("no listener");
            return { ok: true };
          },
        },
        "C:\\d\\doc.csv",
        { signal: ac.signal, sleep: async () => {} },
      ),
    );
    expect(tries).toBe(2);
  });

  it("the real channel's openInCalc (openInCalcOver) passes the step's signal through", async () => {
    const client: CalcClient = { launch: async () => 1, unoEval: never };
    const ac = new AbortController();
    const p = openInCalcOver(client)("C:\\d\\doc.csv", ac.signal);
    setTimeout(() => ac.abort(), 20);
    await expect(within(p)).rejects.toBeInstanceOf(CalcOpenAborted);
  });

  it("realVmBackend's channel uses openInCalcOver (the signal-passing wiring)", () => {
    const src = readFileSync(join(ROOT, "src", "pilot", "vm-capture.ts"), "utf8");
    const real = src.slice(src.indexOf("export function realVmBackend("));
    expect(real).toContain("openInCalc: openInCalcOver(client),");
    expect(real).not.toMatch(/openInCalcVia\(/);
  });
});

/** A fake backend whose channel's openInCalc is `calc`; records events. */
function fakeBackend(calc: GuestChannel["openInCalc"]) {
  const events: string[] = [];
  const files = new Map<string, Buffer>();
  const backend: VmBackend = {
    async reset() {
      events.push("reset");
      return { bootClass: "cold" };
    },
    async deploy() {
      events.push("deploy");
    },
    async probeHcu() {
      events.push("hcu-probe");
    },
    // #743 (merged with #764): the post-agent backstop; these trials stop before the agent.
    async confirmHcu() {
      events.push("hcu-confirm");
    },
    async open() {
      events.push("open");
      return {
        async writeFile(p, b) {
          files.set(p, Buffer.from(b));
          return b.length;
        },
        async readFile(p) {
          const b = files.get(p);
          if (b === undefined) throw new Error("missing");
          return b;
        },
        async openInCalc(p, signal) {
          events.push("calc");
          return calc(p, signal);
        },
        async close() {
          events.push("close");
        },
      };
    },
  };
  return { backend, events };
}

const task1 = () => {
  const t = PUBLISHED.find((x) => x.taskId === "fc-v1-001");
  if (t === undefined) throw new Error("fixture");
  return t;
};

const prepare = async (backend: VmBackend, signal: AbortSignal) => {
  const step = new VmTrialStep(
    { backend, repoRoot: ROOT, trialSnapshot: "trial-base-v4" },
    { task: task1(), runId: "k", trialKey: "r1p-fc-v1-001-a1", trialDir: tmp(), signal },
  );
  return within(
    step.prepare().then(
      () => null,
      (e: unknown) => e,
    ),
    1_000,
  );
};

describe("VmTrialStep: a Calc open cut short by the deadline is a timeout fault (#749 item 3)", () => {
  it("the step passes its own trial signal to openInCalc", async () => {
    const ac = new AbortController();
    let seen: AbortSignal | undefined;
    const { backend } = fakeBackend(async (_p, signal) => {
      seen = signal;
    });
    expect(await prepare(backend, ac.signal)).toBeNull();
    expect(seen).toBe(ac.signal);
  });

  it("the deadline passes during the open (real openInCalcVia on a hanging UNO): timeout, calcTimeout, channel closed, no HCU probe", async () => {
    const ac = new AbortController();
    const client: CalcClient = {
      launch: async () => 1,
      unoEval: () => {
        setTimeout(() => ac.abort(), 10);
        return never();
      },
    };
    const { backend, events } = fakeBackend(openInCalcOver(client));
    const fault = await prepare(backend, ac.signal);
    expect(fault).toBeInstanceOf(HarnessFault);
    expect((fault as HarnessFault).harnessClass).toBe("timeout");
    expect((fault as HarnessFault).message).toBe(VM_FAULT.calcTimeout);
    expect(events).not.toContain("hcu-probe");
    expect(events.at(-1)).toBe("close");
  });

  it("a Calc failure with the deadline not passed stays transport-error (VM_FAULT.calc)", async () => {
    const ac = new AbortController();
    const { backend, events } = fakeBackend(async () => {
      throw new Error("calc-uno-timeout");
    });
    const fault = await prepare(backend, ac.signal);
    expect((fault as HarnessFault).harnessClass).toBe("transport-error");
    expect((fault as HarnessFault).message).toBe(VM_FAULT.calc);
    expect(events).not.toContain("hcu-probe");
    expect(events.at(-1)).toBe("close");
  });

  it("the timeout message is a fixed code-only string, distinct from the transport one", () => {
    expect(VM_FAULT.calcTimeout).toBe(
      "the trial deadline passed while the seeded document opened in Calc",
    );
    expect(VM_FAULT.calcTimeout).not.toBe(VM_FAULT.calc);
  });
});
