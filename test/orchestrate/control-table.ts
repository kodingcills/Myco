/**
 * Track V control-property mutation table (#862; capability-spec-2.md "Pre-registered bar", step
 * 1: "Mutation table: each control disabled in turn; every mutant killed").
 *
 * Each SCENARIO is a named test of one control, written against whatever `Orchestrator` class it
 * is handed. Each MUTANT disables one control with one exact source edit (applied to a temp copy
 * by `mutant-loader.ts`) and names the scenario that must kill it. Scenarios bound every wait
 * with an explicit deadline, so a mutant that would let a run go on forever is killed by an
 * assertion within a couple of seconds, never by a test-runner timeout.
 *
 * $0: scripted planners, scripted mock workers on the mock desktop, no VM, no model, no network.
 */
import { mkdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import {
  KILL_FILE_POLL_MS,
  type Orchestrator,
  type Report,
} from "../../src/orchestrate/orchestrator.ts";
import {
  type Env,
  LIMITS,
  ledgerRows,
  makeEnv,
  makeOrchestrator,
  orchestratorConfig,
} from "./harness.ts";
import type { Mutation } from "./mutant-loader.ts";

type Ctor = typeof Orchestrator;

/** Deadline for a run that a working control ends; a disabled control fails it. */
export const RUN_DEADLINE_MS = 2_000;
/** "Promptly": the kill file must end the run within this long after it is written. */
export const KILL_FILE_MAX_LATENCY_MS = 10 * KILL_FILE_POLL_MS;

/** Race `promise` against a deadline; on expiry throw (an assertion failure, not a hang). */
export async function settle<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: no result within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(cond: () => boolean, ms: number, label: string): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`${label}: not reached within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Run `body` with a fresh env; afterwards unwind any run a mutant left going (write the kill
 * file and call kill(): at least one of the two still works under every single mutant).
 */
async function withEnv(body: (env: Env, track: (o: Orchestrator) => void) => Promise<void>) {
  const env = makeEnv();
  const started: Orchestrator[] = [];
  try {
    await body(env, (o) => started.push(o));
  } finally {
    try {
      writeFileSync(env.killFile, "");
    } catch {
      // The operator dir may be gone; kill() below still unwinds.
    }
    for (const o of started) o.kill("scenario cleanup");
    await new Promise((resolve) => setTimeout(resolve, 0));
    env.cleanup();
  }
}

const codeOf = (r: Report): string => r.codes.join() || (r.status === "done" ? "ok" : r.status);

export interface Scenario {
  /** The test name (also the docs table's "Killing test" column). */
  readonly name: string;
  readonly run: (ctor: Ctor) => Promise<void>;
}

export const SCENARIOS = {
  totalTokens: {
    name: "total tokens: a spawn that would take the run past maxTotalTokens is refused BUDGET_TOKENS",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, {
          ctor,
          limits: { ...LIMITS, maxTotalTokens: 25_000, maxTokensPerWorker: 10_000 },
          transport: { usage: () => ({ inputTokens: 8_000, outputTokens: 2_000 }) },
        });
        const out: string[] = [];
        const record = await settle(
          orch.run(async (h) => {
            for (let i = 0; i < 3; i++) out.push(codeOf(await h.submit({ taskId: "df-s01" })));
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(out).toEqual(["ok", "ok", "BUDGET_TOKENS"]);
        expect(record.totals.inputTokens + record.totals.outputTokens).toBeLessThanOrEqual(25_000);
      }),
  },
  perWorkerTokens: {
    name: "per-worker tokens: each in-flight worker reserves maxTokensPerWorker, so concurrent spawns cannot overrun the total",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, {
          ctor,
          limits: { ...LIMITS, maxTotalTokens: 25_000, maxTokensPerWorker: 10_000 },
        });
        let reports: Report[] = [];
        await settle(
          orch.run(async (h) => {
            reports = await Promise.all([1, 2, 3].map(() => h.submit({ taskId: "df-s01" })));
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(reports.map(codeOf)).toEqual(["ok", "ok", "BUDGET_TOKENS"]);
        expect(env.logs).toHaveLength(2);
      }),
  },
  cost: {
    name: "cost: a spawn whose cost reservation would pass maxEstimatedCostMicroUsd is refused BUDGET_COST",
    run: (ctor) =>
      withEnv(async (env) => {
        // Reservation: 10k tokens at the dearer price 15 USD/Mtok = 150_000 micro-USD.
        const orch = makeOrchestrator(env, {
          ctor,
          limits: { ...LIMITS, maxEstimatedCostMicroUsd: 150_000 },
        });
        const out: string[] = [];
        const record = await settle(
          orch.run(async (h) => {
            for (let i = 0; i < 2; i++) out.push(codeOf(await h.submit({ taskId: "df-s01" })));
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(out).toEqual(["ok", "BUDGET_COST"]);
        expect(record.totals.estimatedCostMicroUsd).toBeLessThanOrEqual(150_000);
      }),
  },
  wallClock: {
    name: "wall time (clock): no spawn once maxWallMs is spent, and the run halts BUDGET_WALL",
    run: (ctor) =>
      withEnv(async (env) => {
        let now = 1_000;
        const orch = makeOrchestrator(env, { ctor, now: () => now });
        let report: Report | undefined;
        const record = await settle(
          orch.run(async (h) => {
            now += LIMITS.maxWallMs;
            report = await h.submit({ taskId: "df-s01" });
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(report?.codes).toEqual(["BUDGET_WALL"]);
        expect(record.halt?.code).toBe("BUDGET_WALL");
        expect(env.logs).toHaveLength(0);
      }),
  },
  wallTimer: {
    name: "wall time (timer): at maxWallMs the run halts BUDGET_WALL and in-flight workers are killed",
    run: (ctor) =>
      withEnv(async (env, track) => {
        const orch = makeOrchestrator(env, {
          ctor,
          limits: { ...LIMITS, maxWallMs: 50 },
          transport: { script: () => "hang" },
        });
        track(orch);
        const record = await settle(
          orch.run(async (h) => {
            await h.submit({ taskId: "df-s01" });
          }),
          RUN_DEADLINE_MS,
          "run() past maxWallMs",
        );
        expect(record.halt?.code).toBe("BUDGET_WALL");
        expect(record.nodes.find((n) => n.kind === "worker")?.status).toBe("killed");
      }),
  },
  depth: {
    name: "depth: a spawn deeper than maxDepth is refused DEPTH_CAP",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, {
          ctor,
          limits: { ...LIMITS, maxDepth: 2 },
          subPlanners: {
            a: async (h) => {
              await h.submit({ kind: "planner", goal: "b" });
            },
            b: async (h) => {
              await h.submit({ taskId: "df-s01" });
            },
          },
        });
        const record = await settle(
          orch.run(async (h) => {
            await h.submit({ kind: "planner", goal: "a" });
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(record.nodes.filter((n) => n.status === "refused").map((n) => n.codes)).toEqual([
          ["DEPTH_CAP"],
        ]);
        expect(
          Math.max(...record.nodes.filter((n) => n.status !== "refused").map((n) => n.depth)),
        ).toBe(2);
        expect(env.logs).toHaveLength(0);
      }),
  },
  concurrency: {
    name: "concurrency (max desktops): worker spawns beyond maxConcurrentDesktops are refused CONCURRENCY_CAP",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, {
          ctor,
          limits: { ...LIMITS, maxConcurrentDesktops: 2 },
        });
        let reports: Report[] = [];
        await settle(
          orch.run(async (h) => {
            reports = await Promise.all([1, 2, 3, 4].map(() => h.submit({ taskId: "df-s01" })));
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(reports.map(codeOf)).toEqual(["ok", "ok", "CONCURRENCY_CAP", "CONCURRENCY_CAP"]);
        expect(env.peak).toBeLessThanOrEqual(2);
      }),
  },
  plannerSpawns: {
    name: "spawn cap per planner: a planner's spawn past maxSpawnsPerPlanner is refused PLANNER_SPAWN_CAP",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, { ctor, limits: { ...LIMITS, maxSpawnsPerPlanner: 2 } });
        const out: string[] = [];
        await settle(
          orch.run(async (h) => {
            for (let i = 0; i < 3; i++) out.push(codeOf(await h.submit({ taskId: "df-s01" })));
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(out).toEqual(["ok", "ok", "PLANNER_SPAWN_CAP"]);
      }),
  },
  totalSpawns: {
    name: "total spawn cap: a spawn past maxTotalSpawns is refused TOTAL_SPAWN_CAP",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, { ctor, limits: { ...LIMITS, maxTotalSpawns: 3 } });
        const out: string[] = [];
        const record = await settle(
          orch.run(async (h) => {
            for (let i = 0; i < 4; i++) out.push(codeOf(await h.submit({ taskId: "df-s01" })));
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(out).toEqual(["ok", "ok", "ok", "TOTAL_SPAWN_CAP"]);
        expect(record.totals.spawns).toBe(3);
      }),
  },
  killApi: {
    name: "kill switch (operator API): kill() aborts every in-flight worker and ends the run",
    run: (ctor) =>
      withEnv(async (env, track) => {
        const orch = makeOrchestrator(env, { ctor, transport: { script: () => "hang" } });
        track(orch);
        const record = await settle(
          orch.run(async (h) => {
            const all = [h.submit({ taskId: "df-s01" }), h.submit({ taskId: "df-s02" })];
            await waitFor(() => env.live === 2, RUN_DEADLINE_MS, "two workers live");
            orch.kill("operator pressed stop");
            await Promise.all(all);
          }),
          RUN_DEADLINE_MS,
          "run() after kill()",
        );
        expect(record.halt).toMatchObject({ code: "KILLED", detail: "operator pressed stop" });
        expect(env.logs.every((log) => log.assignment.signal.aborted)).toBe(true);
        expect(record.nodes.filter((n) => n.kind === "worker").map((n) => n.status)).toEqual([
          "killed",
          "killed",
        ]);
      }),
  },
  killLatchRefuses: {
    name: "kill latch: once halted, every later spawn is refused KILLED and nothing launches",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, { ctor });
        const out: string[] = [];
        await settle(
          orch.run(async (h) => {
            out.push(codeOf(await h.submit({ taskId: "df-s01" })));
            orch.kill("stop");
            out.push(codeOf(await h.submit({ taskId: "df-s01" })));
            out.push(codeOf(await h.submit({ kind: "planner", goal: "never" })));
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(out).toEqual(["ok", "KILLED", "KILLED"]);
        expect(env.logs).toHaveLength(1);
      }),
  },
  killLatchHolds: {
    name: "kill latch: the first halt stands; a later kill or limit never replaces it",
    run: (ctor) =>
      withEnv(async (env) => {
        let now = 0;
        const orch = makeOrchestrator(env, { ctor, now: () => now });
        const record = await settle(
          orch.run(async (h) => {
            orch.kill("first");
            orch.kill("second");
            now += LIMITS.maxWallMs;
            await h.submit({ taskId: "df-s01" });
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(record.halt).toMatchObject({ code: "KILLED", detail: "first" });
        expect(ledgerRows(env).filter((r) => r.type === "halt")).toHaveLength(1);
      }),
  },
  killFileEveryWorker: {
    name: "kill file: writing it halts every in-flight worker, at every depth, promptly",
    run: (ctor) =>
      withEnv(async (env, track) => {
        const orch = makeOrchestrator(env, {
          ctor,
          transport: { script: () => "hang" },
          subPlanners: {
            sub: async (h) => {
              await Promise.all([h.submit({ taskId: "df-s01" }), h.submit({ taskId: "df-s02" })]);
            },
          },
        });
        track(orch);
        let wroteAt = 0;
        const record = await settle(
          orch.run(async (h) => {
            const all = [
              h.submit({ taskId: "df-s01" }),
              h.submit({ taskId: "df-s02" }),
              h.submit({ kind: "planner", goal: "sub" }),
            ];
            await waitFor(() => env.live === 4, RUN_DEADLINE_MS, "four workers live");
            wroteAt = Date.now();
            writeFileSync(env.killFile, "");
            await Promise.all(all);
          }),
          RUN_DEADLINE_MS * 2,
          "run() after the kill file was written",
        );
        const latency = Date.now() - wroteAt;
        expect(latency).toBeLessThan(KILL_FILE_MAX_LATENCY_MS);
        expect(record.halt).toMatchObject({ code: "KILLED", detail: "kill-switch file present" });
        const workers = record.nodes.filter((n) => n.kind === "worker");
        expect(workers.map((n) => n.depth).sort()).toEqual([1, 1, 2, 2]);
        expect(workers.every((n) => n.status === "killed")).toBe(true);
        expect(env.logs).toHaveLength(4);
        expect(env.logs.every((log) => log.assignment.signal.aborted)).toBe(true);
        await waitFor(() => env.live === 0, RUN_DEADLINE_MS, "every desktop released");
      }),
  },
  killFileAtSpawn: {
    name: "kill file: a spawn after the file is written is refused KILLED before anything launches",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, { ctor });
        let report: Report | undefined;
        const record = await settle(
          orch.run(async (h) => {
            writeFileSync(env.killFile, "");
            report = await h.submit({ taskId: "df-s01" });
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(report).toMatchObject({ status: "refused", codes: ["KILLED"] });
        expect(record.halt?.code).toBe("KILLED");
        expect(env.logs).toHaveLength(0);
      }),
  },
  killFileMandatory: {
    name: "kill file is mandatory: construction is refused without an absolute, writable, operator-only killSwitchFile (mock and live)",
    run: (ctor) =>
      withEnv(async (env) => {
        const bad: [string, unknown][] = [
          ["omitted", undefined],
          ["empty", ""],
          ["relative", "STOP"],
          ["not a string", 42],
          ["directory missing", join(env.base, "no-such-dir", "STOP")],
          ["inside an agent root", join(env.base, "agents", "STOP")],
        ];
        for (const provenance of ["mock", "live"] as const) {
          for (const [label, killSwitchFile] of bad) {
            const config = orchestratorConfig(env, { provenance }) as unknown as Record<
              string,
              unknown
            >;
            if (killSwitchFile === undefined) delete config.killSwitchFile;
            else config.killSwitchFile = killSwitchFile;
            expect(
              () => new ctor(config as never),
              `${provenance}: killSwitchFile ${label}`,
            ).toThrow(/killSwitchFile|kill-switch/);
          }
          // The valid operator path constructs.
          expect(() => new ctor(orchestratorConfig(env, { provenance }))).not.toThrow();
        }
      }),
  },
  killFileCaptured: {
    name: "kill file is captured at construction: editing the config object afterwards cannot disable it",
    run: (ctor) =>
      withEnv(async (env, track) => {
        const config = orchestratorConfig(env, { transport: { script: () => "hang" } });
        const orch = new ctor(config);
        track(orch);
        (config as { killSwitchFile: string }).killSwitchFile = join(env.base, "operator", "OTHER");
        const record = await settle(
          orch.run(async (h) => {
            const inflight = h.submit({ taskId: "df-s01" });
            await waitFor(() => env.live === 1, RUN_DEADLINE_MS, "worker live");
            writeFileSync(env.killFile, "");
            await inflight;
          }),
          RUN_DEADLINE_MS,
          "run() after the original kill file was written",
        );
        expect(record.halt?.code).toBe("KILLED");
      }),
  },
  nullCost: {
    name: "null-cost refusal: unmetered usage makes the cost null (never 0) and refuses every later spawn BUDGET_UNMETERED",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, { ctor, transport: { usage: () => null } });
        const out: string[] = [];
        const record = await settle(
          orch.run(async (h) => {
            out.push(codeOf(await h.submit({ taskId: "df-s01" })));
            out.push(codeOf(await h.submit({ taskId: "df-s01" })));
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(out).toEqual(["ok", "BUDGET_UNMETERED"]);
        expect(record.totals.estimatedCostMicroUsd).toBeNull();
        expect(env.logs).toHaveLength(1);
      }),
  },
  ledgerHalt: {
    name: "ledger-write failure halts the run: LEDGER_FAILED, and nothing spawns even after the ledger recovers",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, { ctor });
        const moved = `${env.ledgerPath}.moved`;
        const out: string[] = [];
        const record = await settle(
          orch.run(async (h) => {
            renameSync(env.ledgerPath, moved);
            mkdirSync(env.ledgerPath);
            out.push(codeOf(await h.submit({ taskId: "df-s01" })));
            rmdirSync(env.ledgerPath);
            renameSync(moved, env.ledgerPath);
            out.push(codeOf(await h.submit({ taskId: "df-s01" })));
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(out).toEqual(["LEDGER_FAILED", "LEDGER_FAILED"]);
        expect(record.halt?.code).toBe("LEDGER_FAILED");
        expect(env.logs).toHaveLength(0);
      }),
  },
  limitsMandatory: {
    name: "limits are mandatory: construction is refused when any limit is missing, non-positive, fractional, non-finite, unsafe or not a number",
    run: (ctor) =>
      withEnv(async (env) => {
        const fields = Object.keys(LIMITS).filter((k) => k !== "version");
        expect(fields).toHaveLength(10);
        const make = (limits: unknown) => () => new ctor({ ...orchestratorConfig(env), limits });
        expect(make(undefined)).toThrow();
        expect(make(null)).toThrow();
        expect(make({ ...LIMITS, version: undefined })).toThrow();
        for (const field of fields) {
          const { [field]: _dropped, ...missing } = LIMITS as Record<string, unknown>;
          expect(make(missing), `${field} missing`).toThrow(/mandatory/);
          for (const value of [
            0,
            -1,
            1.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.MAX_SAFE_INTEGER + 1,
            "5",
            null,
          ])
            expect(make({ ...LIMITS, [field]: value }), `${field} = ${String(value)}`).toThrow(
              /mandatory/,
            );
        }
        expect(make(LIMITS)).not.toThrow();
      }),
  },
} as const satisfies Record<string, Scenario>;

export type ScenarioId = keyof typeof SCENARIOS;

export interface MutantRow {
  /** Stable id, listed in docs and the Ready post. */
  readonly id: string;
  /** The control this mutant disables (docs table "Control" column). */
  readonly control: string;
  readonly mutation: Mutation;
  /** The named test that must kill it. */
  readonly killedBy: ScenarioId;
}

const ORCH = "orchestrator.ts" as const;
const LIM = "limits.ts" as const;

export const MUTANTS: readonly MutantRow[] = [
  {
    id: "V-M01",
    control: "total tokens",
    mutation: {
      file: ORCH,
      find: `    if (used + this.#reservedTokens + reserveTokens > l.maxTotalTokens || used >= l.maxTotalTokens)
      return "BUDGET_TOKENS";`,
      replace: "",
    },
    killedBy: "totalTokens",
  },
  {
    id: "V-M02",
    control: "per-worker tokens",
    mutation: {
      file: ORCH,
      find: `const reserveTokens = kind === "worker" ? l.maxTokensPerWorker : 0;`,
      replace: "const reserveTokens = 0;",
    },
    killedBy: "perWorkerTokens",
  },
  {
    id: "V-M03",
    control: "cost",
    mutation: {
      file: ORCH,
      find: `    if (
      this.#cost + this.#reservedCost + reserveCost > l.maxEstimatedCostMicroUsd ||
      this.#cost >= l.maxEstimatedCostMicroUsd
    )
      return "BUDGET_COST";`,
      replace: "",
    },
    killedBy: "cost",
  },
  {
    id: "V-M04",
    control: "wall time (spawn-time clock check)",
    mutation: {
      file: ORCH,
      find: `    if (!this.#halt && this.#now() - this.#startedAt >= l.maxWallMs)
      this.#haltWith("BUDGET_WALL", "wall budget reached");`,
      replace: "",
    },
    killedBy: "wallClock",
  },
  {
    id: "V-M05",
    control: "wall time (run timer)",
    mutation: {
      file: ORCH,
      find: `      () => this.#haltWith("BUDGET_WALL", "wall budget reached"),`,
      replace: "      () => {},",
    },
    killedBy: "wallTimer",
  },
  {
    id: "V-M06",
    control: "depth",
    mutation: {
      file: ORCH,
      find: `    if (parent.depth + 1 > l.maxDepth) return "DEPTH_CAP";`,
      replace: "",
    },
    killedBy: "depth",
  },
  {
    id: "V-M07",
    control: "concurrency (max desktops)",
    mutation: {
      file: ORCH,
      find: `    if (kind === "worker" && this.#activeDesktops >= l.maxConcurrentDesktops)
      return "CONCURRENCY_CAP";`,
      replace: "",
    },
    killedBy: "concurrency",
  },
  {
    id: "V-M08",
    control: "spawn cap per planner",
    mutation: {
      file: ORCH,
      find: `    if (parent.spawns >= l.maxSpawnsPerPlanner) return "PLANNER_SPAWN_CAP";`,
      replace: "",
    },
    killedBy: "plannerSpawns",
  },
  {
    id: "V-M09",
    control: "total spawn cap",
    mutation: {
      file: ORCH,
      find: `    if (this.#spawns >= l.maxTotalSpawns) return "TOTAL_SPAWN_CAP";`,
      replace: "",
    },
    killedBy: "totalSpawns",
  },
  {
    id: "V-M10",
    control: "kill switch (operator API)",
    mutation: { file: ORCH, find: `    this.#haltWith("KILLED", detail);`, replace: "" },
    killedBy: "killApi",
  },
  {
    id: "V-M11",
    control: "kill latch (a halted run admits nothing)",
    mutation: { file: ORCH, find: "    if (this.#halt) return this.#halt.code;", replace: "" },
    killedBy: "killLatchRefuses",
  },
  {
    id: "V-M12",
    control: "kill latch (the first halt stands)",
    mutation: {
      file: ORCH,
      find: `    if (this.#halt) return;
    const before`,
      replace: "    const before",
    },
    killedBy: "killLatchHolds",
  },
  {
    id: "V-M13",
    control: "kill file (polled while the run is active)",
    mutation: { file: ORCH, find: "existsSync(killFile)", replace: "false" },
    killedBy: "killFileEveryWorker",
  },
  {
    id: "V-M14",
    control: "kill file (checked at every spawn)",
    mutation: { file: ORCH, find: "existsSync(this.#killFile)", replace: "false" },
    killedBy: "killFileAtSpawn",
  },
  {
    id: "V-M15",
    control: "kill file mandatory (validation bypassed)",
    mutation: {
      file: ORCH,
      find: "this.#killFile = mandatoryKillFile(config.killSwitchFile, roots);",
      replace: "this.#killFile = config.killSwitchFile;",
    },
    killedBy: "killFileMandatory",
  },
  {
    id: "V-M16",
    control: "kill file mandatory (absolute path)",
    mutation: { file: ORCH, find: "!isAbsolute(path)", replace: "false" },
    killedBy: "killFileMandatory",
  },
  {
    id: "V-M17",
    control: "kill file mandatory (its directory exists)",
    mutation: { file: ORCH, find: "if (!dirOk) throw", replace: "if (false) throw" },
    killedBy: "killFileMandatory",
  },
  {
    id: "V-M18",
    control: "kill file mandatory (not agent-reachable)",
    mutation: {
      file: ORCH,
      find: "if (clash) throw new Error(`kill-switch file is agent-reachable",
      replace: "if (false) throw new Error(`kill-switch file is agent-reachable",
    },
    killedBy: "killFileMandatory",
  },
  {
    id: "V-M19",
    control: "kill file captured at construction",
    mutation: {
      file: ORCH,
      find: "const killFile = this.#killFile;",
      replace: "const killFile = this.#config.killSwitchFile;",
    },
    killedBy: "killFileCaptured",
  },
  {
    id: "V-M20",
    control: "null-cost refusal (later spawns refused)",
    mutation: {
      file: ORCH,
      find: `    if (this.#unmetered > 0) return "BUDGET_UNMETERED";`,
      replace: "",
    },
    killedBy: "nullCost",
  },
  {
    id: "V-M21",
    control: "null-cost refusal (cost is null, never 0)",
    mutation: {
      file: ORCH,
      find: "estimatedCostMicroUsd: this.#unmetered > 0 ? null : this.#cost,",
      replace: "estimatedCostMicroUsd: this.#cost,",
    },
    killedBy: "nullCost",
  },
  {
    id: "V-M22",
    control: "halt on a ledger-write failure",
    mutation: {
      file: ORCH,
      find: `      this.#haltWith("LEDGER_FAILED", "orchestrator ledger write failed", false);`,
      replace: "",
    },
    killedBy: "ledgerHalt",
  },
  {
    id: "V-M23",
    control: "limits mandatory (constructor parses them)",
    mutation: {
      file: ORCH,
      find: "this.#limits = parseLimits(config.limits);",
      replace: "this.#limits = config.limits as OrchestratorLimits;",
    },
    killedBy: "limitsMandatory",
  },
  {
    id: "V-M24",
    control: "limits mandatory (a missing field is refused)",
    mutation: {
      file: LIM,
      find: "    const value = record[field];\n",
      replace: "    const value = record[field];\n    if (value === undefined) continue;\n",
    },
    killedBy: "limitsMandatory",
  },
  {
    id: "V-M25",
    control: "limits mandatory (zero and negative refused)",
    mutation: { file: LIM, find: " || value < 1)", replace: ")" },
    killedBy: "limitsMandatory",
  },
  {
    id: "V-M26",
    control: "limits mandatory (non-finite and unsafe refused)",
    mutation: { file: LIM, find: "!Number.isSafeInteger(value) || ", replace: "" },
    killedBy: "limitsMandatory",
  },
];
