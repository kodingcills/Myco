/**
 * #1311 part B: a scripted `myco plan run --events` over `examples/planner/`, run by the real
 * command (`planRunMain`, real gate, scripted agent: no model, no network, $0) and held at each
 * agent and gate hook, so a test sees the events file, and the screen following it, while the
 * run is in progress. Shared by the vitest check and the headless Playwright journey.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
export const EXAMPLES = join(REPO, "examples", "planner");
export const EXAMPLE_PLAN = join(EXAMPLES, "plan.json");
const WORKER = new URL("./paused-plan-run.worker.mjs", import.meta.url);

export type Held = { readonly kind: "held"; readonly at: string };
export type Done = { readonly kind: "done"; readonly code: number; readonly err: string };

export interface PausedRun {
  readonly events: string;
  readonly trace: string;
  /** The next hold (`agent:<id>` or `gate:<id>`), or the run's end. */
  next(): Promise<Held | Done>;
  /** Lets the held run go on to its next hold. */
  release(): void;
  stop(): Promise<void>;
}

/** A scratch place for one or more runs, with a seal store of its own; `close` removes it. */
export function runPlace() {
  const dir = mkdtempSync(join(tmpdir(), "myco-plan-live-"));
  const out = join(dir, "out");
  mkdirSync(out);
  const root = join(dir, "evidence");
  mkdirSync(root);
  const seals = join(dir, "seals");
  mkdirSync(seals);
  return {
    out,
    root,
    seals,
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface RunOptions {
  readonly place: ReturnType<typeof runPlace>;
  /** The agent script under examples/planner, or an absolute path (default `agent.json`). */
  readonly agent?: string;
  readonly runId?: string;
  /** The events file's name in the place's output folder. */
  readonly eventsName: string;
}

export function startPausedRun(options: RunOptions): PausedRun {
  const { place } = options;
  const events = join(place.out, options.eventsName);
  const trace = join(place.out, `${options.eventsName}.trace.json`);
  const agentScript =
    options.agent === undefined
      ? join(EXAMPLES, "agent.json")
      : isAbsolute(options.agent)
        ? options.agent
        : join(EXAMPLES, options.agent);
  const argv = [
    "run",
    "--plan",
    EXAMPLE_PLAN,
    "--evidence-root",
    place.root,
    "--run",
    options.runId ?? "example",
    "--agent",
    `scripted:${agentScript}`,
    "--approve-all",
    "--trace",
    trace,
    "--events",
    events,
  ];
  const shared = new SharedArrayBuffer(4);
  const gate = new Int32Array(shared);
  const worker = new Worker(WORKER, {
    workerData: { argv, shared },
    // tsx would otherwise keep a compile cache in the temp dir, outside the run's own place.
    env: { ...process.env, MYCO_PLANNER_SEAL_STORE: place.seals, TSX_DISABLE_CACHE: "1" },
  });
  const queue: (Held | Done)[] = [];
  const waiting: ((message: Held | Done) => void)[] = [];
  let failure: Error | undefined;
  const deliver = (message: Held | Done) => {
    const wake = waiting.shift();
    if (wake) wake(message);
    else queue.push(message);
  };
  worker.on("message", (message: Held | Done) => deliver(message));
  worker.on("error", (error) => {
    failure = error;
    deliver({ kind: "done", code: -1, err: String(error) });
  });
  return {
    events,
    trace,
    next: () => {
      if (failure) return Promise.reject(failure);
      const ready = queue.shift();
      if (ready) return Promise.resolve(ready);
      return new Promise((resolve) => waiting.push(resolve));
    },
    release: () => {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    },
    stop: async () => {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      await worker.terminate();
    },
  };
}
