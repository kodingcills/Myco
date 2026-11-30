/**
 * #575 (TIF-98): the optional trial-start CPU reading. About 3 minutes after the reset reported
 * the guest ready, `VmTrialStep` reads the QEMU guest process's cumulative CPU seconds once and
 * records it, with the seconds since ready, on `host-capture.json`. Optional means: a reading
 * that cannot be taken never fails, delays or faults a trial and is never an agent outcome; it
 * is recorded as `missing` with a code. Fakes only: no VM, no real `ps` of a guest.
 */
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpawnFn } from "../../src/pilot/claude-transport.ts";
import { HarnessFault } from "../../src/pilot/runner.ts";
import {
  HOST_CAPTURE_FILE,
  parsePsCpuTime,
  QEMU_EXECUTABLE,
  QEMU_PS_ARGS,
  qemuCpuSecondsFromPs,
  readQemuCpuSeconds,
  TRIAL_START_CPU_DELAY_MS,
  type TrialStartCpu,
  trialStartCpuLog,
  VM_FAULT,
  type VmBackend,
  VmTrialStep,
} from "../../src/pilot/vm-capture.ts";
import { PUBLISHED, ROOT, tmp } from "./helpers.ts";

const LAUNCHER =
  "/Applications/UTM.app/Contents/XPCServices/QEMUHelper.xpc/Contents/MacOS/QEMULauncher.app/Contents/MacOS/QEMULauncher";

describe("parsePsCpuTime (#575)", () => {
  it("reads macOS and Linux `ps -o time=` values as whole seconds", () => {
    expect(parsePsCpuTime("7:51.23")).toBe(471);
    expect(parsePsCpuTime("  71:51.99 ")).toBe(4311);
    expect(parsePsCpuTime("00:07:51")).toBe(471);
    expect(parsePsCpuTime("1:02:03")).toBe(3723);
    expect(parsePsCpuTime("1-02:03:04")).toBe(93784);
    expect(parsePsCpuTime("0:00.00")).toBe(0);
  });

  it("refuses anything that is not a time", () => {
    for (const bad of ["", "abc", "7", "7:61", "1:60:00", "-1:00", "7:5x", "1-2", "7:51.2.3"])
      expect(parsePsCpuTime(bad), bad).toBeNull();
  });
});

describe("qemuCpuSecondsFromPs (#575)", () => {
  it("reads exactly one QEMULauncher process by its executable's basename", () => {
    const out = [`  1 0:01.00 /sbin/launchd`, `4242 7:51.23 ${LAUNCHER}`, `77 0:02.00 ssh`].join(
      "\n",
    );
    expect(qemuCpuSecondsFromPs(out)).toBe(471);
    expect(qemuCpuSecondsFromPs(`9 1:00.00 ${QEMU_EXECUTABLE}\n`)).toBe(60);
  });

  it("is null with no guest process, or with two (it cannot tell which is the trial's)", () => {
    expect(qemuCpuSecondsFromPs(`1 0:01.00 /sbin/launchd\n`)).toBeNull();
    expect(qemuCpuSecondsFromPs("")).toBeNull();
    expect(qemuCpuSecondsFromPs(`1 1:00.00 ${LAUNCHER}\n2 2:00.00 ${LAUNCHER}\n`)).toBeNull();
  });

  it("matches the basename exactly, not a path or name that contains it", () => {
    expect(qemuCpuSecondsFromPs(`1 1:00.00 /x/QEMULauncher.app/Contents/MacOS/helper\n`)).toBe(
      null,
    );
    expect(qemuCpuSecondsFromPs(`1 1:00.00 /x/QEMULauncherX\n`)).toBeNull();
    expect(qemuCpuSecondsFromPs(`1 1:00.00 /x/myQEMULauncher\n`)).toBeNull();
  });

  it("is null when the one guest process's time is unreadable", () => {
    expect(qemuCpuSecondsFromPs(`1 n/a ${LAUNCHER}\n`)).toBeNull();
  });
});

/** A fake child process: stdout, `close` and `error` driven by the test. */
function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    kill: (sig?: string) => boolean;
    killed: string | null;
  };
  child.stdout = new EventEmitter();
  child.killed = null;
  child.kill = (sig?: string) => {
    child.killed = sig ?? "SIGTERM";
    return true;
  };
  return child;
}

describe("readQemuCpuSeconds (#575): one bounded `ps`, never rejects", () => {
  it("runs `ps -Ao pid=,time=,comm=` and reads the guest's CPU seconds", async () => {
    const calls: { cmd: string; args: readonly string[] }[] = [];
    const child = fakeChild();
    const spawn = ((cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      setTimeout(() => {
        child.stdout.emit("data", Buffer.from(`4242 7:51.23 ${LAUNCHER}\n`));
        child.emit("close", 0);
      }, 1);
      return child;
    }) as unknown as SpawnFn;
    expect(await readQemuCpuSeconds(spawn, 1_000)).toBe(471);
    expect(calls).toEqual([{ cmd: "ps", args: ["-Ao", "pid=,time=,comm="] }]);
    expect(QEMU_PS_ARGS).toEqual(["-Ao", "pid=,time=,comm="]);
  });

  it("a non-zero exit is null, even with readable output", async () => {
    const child = fakeChild();
    const spawn = (() => {
      setTimeout(() => {
        child.stdout.emit("data", Buffer.from(`4242 7:51.23 ${LAUNCHER}\n`));
        child.emit("close", 1);
      }, 1);
      return child;
    }) as unknown as SpawnFn;
    expect(await readQemuCpuSeconds(spawn, 1_000)).toBeNull();
  });

  it("a spawn that throws, or an `error` event, is null", async () => {
    const throwing = (() => {
      throw new Error("ENOENT");
    }) as unknown as SpawnFn;
    expect(await readQemuCpuSeconds(throwing, 1_000)).toBeNull();
    const child = fakeChild();
    const erroring = (() => {
      setTimeout(() => child.emit("error", new Error("EACCES")), 1);
      return child;
    }) as unknown as SpawnFn;
    expect(await readQemuCpuSeconds(erroring, 1_000)).toBeNull();
  });

  it("a `ps` that never ends is killed at the bound and is null, promptly", async () => {
    const child = fakeChild();
    const spawn = (() => child) as unknown as SpawnFn;
    const t0 = Date.now();
    const bounded = Promise.race([
      readQemuCpuSeconds(spawn, 20),
      new Promise<string>((r) => setTimeout(() => r("did not settle within 500 ms"), 500)),
    ]);
    expect(await bounded).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(child.killed).toBe("SIGKILL");
  });
});

const task1 = () => {
  const t = PUBLISHED.find((x) => x.taskId === "fc-v1-001");
  if (t === undefined) throw new Error("fixture");
  return t;
};

/** A fake backend; `sampler` is its `qemuCpuSeconds` (absent: a backend without one). */
function fakeBackend(sampler?: () => Promise<number | null>, reset?: VmBackend["reset"]) {
  const files = new Map<string, Buffer>();
  let sampled = 0;
  const backend: VmBackend = {
    reset: reset ?? (async () => ({ bootClass: "cold" })),
    async deploy() {},
    async probeHcu() {},
    async confirmHcu() {},
    async open() {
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
        async openInCalc() {},
        async close() {},
      };
    },
    ...(sampler === undefined
      ? {}
      : {
          qemuCpuSeconds: () => {
            sampled++;
            return sampler();
          },
        }),
  };
  return { backend, sampledCount: () => sampled };
}

function newStep(backend: VmBackend, log: string[], extra: { trialStartCpuDelayMs?: number } = {}) {
  return new VmTrialStep(
    {
      backend,
      repoRoot: ROOT,
      trialSnapshot: "trial-base-v4",
      log: (l) => log.push(l),
      ...extra,
    },
    {
      task: task1(),
      runId: "k",
      trialKey: "r1p-fc-v1-001-a1",
      trialDir: tmp(),
      signal: new AbortController().signal,
    },
  );
}

const hostCapture = async (step: VmTrialStep) => {
  const files = await step.capture();
  const bytes = files[HOST_CAPTURE_FILE];
  if (bytes === undefined) throw new Error("no host capture");
  return JSON.parse(new TextDecoder().decode(bytes)) as { trialStartCpu: TrialStartCpu };
};

describe("VmTrialStep: the trial-start CPU reading (#575)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-11-29T10:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is taken once, 3 minutes after ready, and recorded on host-capture.json", async () => {
    expect(TRIAL_START_CPU_DELAY_MS).toBe(180_000);
    const { backend, sampledCount } = fakeBackend(async () => 471);
    const log: string[] = [];
    const step = newStep(backend, log);
    await step.prepare();
    await vi.advanceTimersByTimeAsync(TRIAL_START_CPU_DELAY_MS - 1);
    expect(sampledCount()).toBe(0);
    expect(step.trialStartCpu).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(sampledCount()).toBe(1);
    const want: TrialStartCpu = { status: "read", qemuCpuS: 471, secondsSinceReady: 180 };
    expect(step.trialStartCpu).toEqual(want);
    expect(log).toContain(
      "r1p-fc-v1-001-a1: trial-start-cpu: read qemu_cpu_s=471 seconds_since_ready=180",
    );
    await vi.advanceTimersByTimeAsync(10 * TRIAL_START_CPU_DELAY_MS);
    expect(sampledCount()).toBe(1);
    expect((await hostCapture(step)).trialStartCpu).toEqual(want);
  });

  it("counts seconds since ready from when the reset resolved, not from the step's start", async () => {
    const { backend } = fakeBackend(
      async () => 300,
      async () => {
        await new Promise((r) => setTimeout(r, 150_000)); // a 150 s reset
        return { bootClass: "cold" };
      },
    );
    const step = newStep(backend, [], { trialStartCpuDelayMs: 200_000 });
    const p = step.prepare();
    await vi.advanceTimersByTimeAsync(150_000);
    await p;
    await vi.advanceTimersByTimeAsync(199_999);
    expect(step.trialStartCpu).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(step.trialStartCpu).toEqual({ status: "read", qemuCpuS: 300, secondsSinceReady: 200 });
  });

  it("a trial that ends first: `missing trial-ended-first`, and the sampler is never called", async () => {
    const { backend, sampledCount } = fakeBackend(async () => 471);
    const log: string[] = [];
    const step = newStep(backend, log);
    await step.prepare();
    await vi.advanceTimersByTimeAsync(60_000);
    const hc = await hostCapture(step);
    expect(hc.trialStartCpu).toEqual({ status: "missing", reason: "trial-ended-first" });
    await vi.advanceTimersByTimeAsync(10 * TRIAL_START_CPU_DELAY_MS);
    expect(sampledCount()).toBe(0);
    expect(step.trialStartCpu).toEqual({ status: "missing", reason: "trial-ended-first" });
    expect(log).toContain("r1p-fc-v1-001-a1: trial-start-cpu: missing trial-ended-first");
  });

  it("a sample still in flight when the trial ends never overwrites the settled record", async () => {
    let answer: (v: number) => void = () => {};
    const { backend } = fakeBackend(() => new Promise<number>((r) => (answer = r)));
    const step = newStep(backend, []);
    await step.prepare();
    await vi.advanceTimersByTimeAsync(TRIAL_START_CPU_DELAY_MS);
    const hc = await hostCapture(step);
    answer(999);
    await vi.advanceTimersByTimeAsync(1);
    expect(hc.trialStartCpu).toEqual({ status: "missing", reason: "trial-ended-first" });
    expect(step.trialStartCpu).toEqual({ status: "missing", reason: "trial-ended-first" });
  });

  it("a backend with no sampler: `missing no-sampler`; the trial runs as before", async () => {
    const { backend } = fakeBackend();
    const log: string[] = [];
    const step = newStep(backend, log);
    await step.prepare();
    expect(step.trialStartCpu).toEqual({ status: "missing", reason: "no-sampler" });
    expect((await hostCapture(step)).trialStartCpu).toEqual({
      status: "missing",
      reason: "no-sampler",
    });
    expect(log).toContain("r1p-fc-v1-001-a1: trial-start-cpu: missing no-sampler");
  });

  const unreadable: [string, () => Promise<number | null>][] = [
    ["rejects", () => Promise.reject(new Error("ps failed"))],
    [
      "throws synchronously",
      () => {
        throw new Error("boom");
      },
    ],
    ["answers null", async () => null],
    ["answers NaN", async () => Number.NaN],
    ["answers Infinity", async () => Number.POSITIVE_INFINITY],
    ["answers a negative number", async () => -1],
    ["answers a non-number", async () => "471" as unknown as number],
  ];
  for (const [name, sampler] of unreadable)
    it(`a sampler that ${name}: \`missing unreadable\`, never a fault or an outcome`, async () => {
      const { backend } = fakeBackend(sampler);
      const step = newStep(backend, []);
      await step.prepare();
      await vi.advanceTimersByTimeAsync(TRIAL_START_CPU_DELAY_MS);
      expect(step.trialStartCpu).toEqual({ status: "missing", reason: "unreadable" });
      const hc = await hostCapture(step);
      expect(hc.trialStartCpu).toEqual({ status: "missing", reason: "unreadable" });
    });

  it("a failed reset: the same reset fault as before, and no reading is scheduled", async () => {
    const { backend, sampledCount } = fakeBackend(
      async () => 471,
      async () => {
        throw new Error("reset failed");
      },
    );
    const step = newStep(backend, []);
    const err = await step.prepare().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HarnessFault);
    expect((err as HarnessFault).message).toBe(VM_FAULT.reset);
    await step.close();
    await vi.advanceTimersByTimeAsync(10 * TRIAL_START_CPU_DELAY_MS);
    expect(sampledCount()).toBe(0);
    expect(step.trialStartCpu).toBeNull();
  });

  it("a fault after the reset keeps its own fault: close() settles silently, logs nothing", async () => {
    const { backend } = fakeBackend(async () => 471);
    const log: string[] = [];
    const step = newStep(
      {
        ...backend,
        deploy: async () => {
          throw new Error("deploy failed");
        },
      },
      log,
    );
    const err = await step.prepare().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HarnessFault);
    expect((err as HarnessFault).message).toBe(VM_FAULT.deploy);
    await step.close();
    expect(step.trialStartCpu).toEqual({ status: "missing", reason: "trial-ended-first" });
    expect(log.filter((l) => l.includes("trial-start-cpu"))).toEqual([]);
  });

  it("a harness log that throws never escapes: prepare, the reading and capture all stand", async () => {
    const throwingLog = () => {
      throw new Error("log write failed");
    };
    for (const sampler of [undefined, async () => 471]) {
      const { backend } = fakeBackend(sampler);
      const step = new VmTrialStep(
        { backend, repoRoot: ROOT, trialSnapshot: "trial-base-v4", log: throwingLog },
        {
          task: task1(),
          runId: "k",
          trialKey: "r1p-fc-v1-001-a1",
          trialDir: tmp(),
          signal: new AbortController().signal,
        },
      );
      await step.prepare();
      await vi.advanceTimersByTimeAsync(TRIAL_START_CPU_DELAY_MS);
      const hc = await hostCapture(step);
      expect(hc.trialStartCpu.status).toBe(sampler === undefined ? "missing" : "read");
    }
    const { backend } = fakeBackend(async () => 471);
    const early = new VmTrialStep(
      { backend, repoRoot: ROOT, trialSnapshot: "trial-base-v4", log: throwingLog },
      {
        task: task1(),
        runId: "k",
        trialKey: "r1p-fc-v1-001-a1",
        trialDir: tmp(),
        signal: new AbortController().signal,
      },
    );
    await early.prepare();
    expect((await hostCapture(early)).trialStartCpu).toEqual({
      status: "missing",
      reason: "trial-ended-first",
    });
  });

  it("the timer never holds the process open (unref'd)", async () => {
    vi.useRealTimers();
    const spy = vi.spyOn(globalThis, "setTimeout");
    try {
      const { backend } = fakeBackend(async () => 1);
      const step = newStep(backend, []);
      await step.prepare();
      const handles = spy.mock.results
        .filter((_, i) => spy.mock.calls[i]?.[1] === TRIAL_START_CPU_DELAY_MS)
        .map((r) => r.value as NodeJS.Timeout);
      expect(handles).toHaveLength(1);
      expect(handles[0]?.hasRef()).toBe(false);
      await step.close();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("trialStartCpuLog (#575): codes and numbers only", () => {
  it("formats both kinds", () => {
    expect(trialStartCpuLog({ status: "read", qemuCpuS: 70, secondsSinceReady: 181 })).toBe(
      "trial-start-cpu: read qemu_cpu_s=70 seconds_since_ready=181",
    );
    expect(trialStartCpuLog({ status: "missing", reason: "unreadable" })).toBe(
      "trial-start-cpu: missing unreadable",
    );
  });
});

describe("the real backend wires the reading (#575)", () => {
  const src = readFileSync(join(ROOT, "src", "pilot", "vm-capture.ts"), "utf8");
  const real = src.slice(src.indexOf("export function realVmBackend("));

  it("realVmBackend reads the QEMU CPU through readQemuCpuSeconds on its own spawn", () => {
    expect(real).toContain("qemuCpuSeconds: () => readQemuCpuSeconds(spawn),");
  });
});
