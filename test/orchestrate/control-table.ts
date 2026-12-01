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
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, vi } from "vitest";
import { type TrialIsolation, tempDirIsolation } from "../../src/orchestrate/isolation.ts";
import { LIMIT_CEILINGS } from "../../src/orchestrate/limits.ts";
import type { Orchestrator, Report } from "../../src/orchestrate/orchestrator.ts";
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
/**
 * "Promptly": the kill file must end the run within this long after it is written. An absolute
 * bound, not a multiple of `KILL_FILE_POLL_MS`, so raising the poll interval cannot loosen it.
 */
export const KILL_FILE_MAX_LATENCY_MS = 1_000;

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
async function withEnv(
  body: (env: Env, track: (o: Orchestrator) => void) => Promise<void>,
  isolation?: (root: string) => TrialIsolation,
) {
  const env = makeEnv(isolation);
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

/**
 * Run a scenario once per provenance, each with its own env: the kill file binds a `live` run
 * exactly as it binds a `mock` one (both on the mock transport; $0).
 */
async function forEachProvenance(
  body: (provenance: "mock" | "live") => Promise<void>,
): Promise<void> {
  for (const provenance of ["mock", "live"] as const) await body(provenance);
}

const codeOf = (r: Report): string => r.codes.join() || (r.status === "done" ? "ok" : r.status);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What an operator does to stop a run: write the literal configured path. True when the
 * watcher's own check (`existsSync` of that same string) then sees a file there.
 */
function operatorWriteSeen(path: string): boolean {
  try {
    writeFileSync(path, "STOP");
  } catch {
    // The write failed; the watcher's view below is what decides.
  }
  return existsSync(path);
}

/**
 * The lead's ruled ceilings (comment 7281516885 on #866, 2026-11-30), written out literally and
 * never derived from `LIMIT_CEILINGS`, so a move of any ceiling in either direction fails a test.
 */
export const RULED_CEILINGS = {
  maxTotalTokens: 4_000_000,
  maxTokensPerWorker: 800_000,
  maxEstimatedCostMicroUsd: 40_000_000,
  estimateMicroUsdPerMInputTokens: 20_000_000,
  estimateMicroUsdPerMOutputTokens: 100_000_000,
  maxWallMs: 18_000_000,
  maxDepth: 4,
  maxConcurrentDesktops: 8,
  maxSpawnsPerPlanner: 16,
  maxTotalSpawns: 24,
} as const;

/** The four structural ceilings the ruling tightened, with the proposed values it replaced. */
export const TIGHTENED_FROM = {
  maxDepth: 20,
  maxConcurrentDesktops: 40,
  maxSpawnsPerPlanner: 80,
  maxTotalSpawns: 120,
} as const;

/** `n` as it is written in `limits.ts` (underscore thousands separators). */
export function sourceNumber(n: number): string {
  return n.toLocaleString("en-US").replaceAll(",", "_");
}

/** The frozen v-v1 limits (the ceilings are 10x these, the four structural ones 2x). */
export function frozenV1Limits(): Record<string, number> {
  const path = join(
    import.meta.dirname,
    "..",
    "..",
    "docs",
    "product",
    "capability-prereg",
    "v-v1",
    "prereg.json",
  );
  return (JSON.parse(readFileSync(path, "utf8")) as { limits: Record<string, number> }).limits;
}

/** Isolation whose provisioning takes `delayMs`, counting provisions and releases. */
function slowIsolation(delayMs: number, counts: { provisioned: number; released: number }) {
  return (root: string): TrialIsolation => {
    const inner = tempDirIsolation(root);
    return {
      agentRoots: inner.agentRoots,
      async provision(runId) {
        await sleep(delayMs);
        const trial = await inner.provision(runId);
        counts.provisioned += 1;
        return {
          runId: trial.runId,
          workspace: trial.workspace,
          async release() {
            counts.released += 1;
            await trial.release();
          },
        };
      },
    };
  };
}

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
    name: "kill file: writing it halts every in-flight worker, at every depth, promptly (mock and live)",
    run: (ctor) =>
      forEachProvenance((provenance) =>
        withEnv(async (env, track) => {
          const orch = makeOrchestrator(env, {
            ctor,
            provenance,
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
            `${provenance}: run() after the kill file was written`,
          );
          const latency = Date.now() - wroteAt;
          expect(record.provenance).toBe(provenance);
          expect(latency, provenance).toBeLessThan(KILL_FILE_MAX_LATENCY_MS);
          expect(record.halt, provenance).toMatchObject({
            code: "KILLED",
            detail: "kill-switch file present",
          });
          const workers = record.nodes.filter((n) => n.kind === "worker");
          expect(workers.map((n) => n.depth).sort()).toEqual([1, 1, 2, 2]);
          expect(workers.every((n) => n.status === "killed")).toBe(true);
          expect(env.logs).toHaveLength(4);
          expect(env.logs.every((log) => log.assignment.signal.aborted)).toBe(true);
          await waitFor(() => env.live === 0, RUN_DEADLINE_MS, "every desktop released");
        }),
      ),
  },
  killFileAtSpawn: {
    name: "kill file: a spawn after the file is written is refused KILLED before anything launches (mock and live)",
    run: (ctor) =>
      forEachProvenance((provenance) =>
        withEnv(async (env) => {
          const orch = makeOrchestrator(env, { ctor, provenance });
          let report: Report | undefined;
          const record = await settle(
            orch.run(async (h) => {
              writeFileSync(env.killFile, "");
              report = await h.submit({ taskId: "df-s01" });
            }),
            RUN_DEADLINE_MS,
            `${provenance}: run()`,
          );
          expect(record.provenance).toBe(provenance);
          expect(report, provenance).toMatchObject({ status: "refused", codes: ["KILLED"] });
          expect(record.halt?.code, provenance).toBe("KILLED");
          expect(env.logs, provenance).toHaveLength(0);
        }),
      ),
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
  killFileNeverInert: {
    name: "kill file is never inert: construction refuses every path an operator write cannot turn into a file the watcher sees, and the valid path is left absent",
    run: (ctor) =>
      withEnv(async (env) => {
        const op = join(env.base, "operator");
        writeFileSync(join(op, "afile"), "");
        writeFileSync(join(op, "PRESENT"), "");
        mkdirSync(join(op, "DIRSTOP"));
        const deep = `${op}${`/${"d".repeat(200)}`.repeat(22)}/STOP`;
        // [label, path, refusal, an operator write of the path is inert]
        const cases: [string, string, RegExp, boolean][] = [
          ["trailing slash", `${op}/STOP/`, /path separator/, true],
          ["NUL byte", `${op}/STOP\u0000x`, /NUL byte/, true],
          ["name longer than NAME_MAX", `${op}/${"S".repeat(300)}`, /NAME_MAX/, true],
          ["path longer than PATH_MAX", deep, /PATH_MAX/, true],
          ["parent is a file", join(op, "afile", "STOP"), /parent does not exist or is not/, true],
          ["parent missing", join(env.base, "missing", "STOP"), /parent does not exist/, true],
          ["already present (a directory)", join(op, "DIRSTOP"), /already present/, false],
          ["already present (a file)", join(op, "PRESENT"), /already present/, false],
        ];
        // An unwritable parent: chmod 0500 for a normal user; root ignores modes, so on Linux
        // root uses /proc, where nobody can create a file.
        const root = process.getuid?.() === 0;
        if (!root) {
          const ro = join(op, "ro");
          mkdirSync(ro);
          chmodSync(ro, 0o500);
          cases.push(["parent not writable", join(ro, "STOP"), /operator write of it fails/, true]);
        } else if (process.platform === "linux") {
          cases.push([
            "parent not writable",
            `/proc/myco-stop-${process.pid}`,
            /operator write of it fails/,
            true,
          ]);
        }
        for (const [label, killSwitchFile, refusal, inert] of cases) {
          expect(
            () => new ctor(orchestratorConfig(env, { killSwitchFile })),
            `killSwitchFile ${label}`,
          ).toThrow(refusal);
          if (inert)
            expect(operatorWriteSeen(killSwitchFile), `${label}: operator write`).toBe(false);
        }
        // The valid path constructs, and its construction probe is gone again (else the run
        // would halt at once); an operator write of it is then seen.
        new ctor(orchestratorConfig(env));
        expect(existsSync(env.killFile)).toBe(false);
        expect(operatorWriteSeen(env.killFile)).toBe(true);
      }),
  },
  haltedWhileProvisioning: {
    name: "halted while provisioning: a worker whose desktop is still provisioning when the kill file is written never launches; its desktop is torn down and it is recorded killed, unmetered, cost null (mock and live)",
    run: (ctor) =>
      forEachProvenance((provenance) => {
        const counts = { provisioned: 0, released: 0 };
        return withEnv(
          async (env, track) => {
            const orch = makeOrchestrator(env, {
              ctor,
              provenance,
              transport: { script: () => "hang" },
            });
            track(orch);
            const record = await settle(
              orch.run(async (h) => {
                setTimeout(() => writeFileSync(env.killFile, ""), 20);
                await h.submit({ taskId: "df-s01" });
              }),
              RUN_DEADLINE_MS,
              `${provenance}: run() after the kill file was written`,
            );
            expect(record.provenance).toBe(provenance);
            expect(record.halt?.code, provenance).toBe("KILLED");
            expect(
              record.nodes.find((n) => n.kind === "worker"),
              provenance,
            ).toMatchObject({
              status: "killed",
              codes: ["KILLED"],
            });
            // Never metered, so never free: counted unmetered, and the cost is null (not 0).
            expect(record.totals, provenance).toMatchObject({
              workers: 1,
              inputTokens: 0,
              outputTokens: 0,
              unmetered: 1,
              estimatedCostMicroUsd: null,
            });
            expect(env.logs).toHaveLength(0);
            expect(env.live).toBe(0);
            // Provisioning (200 ms) finishes after run() returned: still nothing launches.
            await sleep(600);
            expect(counts, provenance).toEqual({ provisioned: 1, released: 1 });
            expect(env.logs).toHaveLength(0);
            expect(env.live).toBe(0);
          },
          slowIsolation(200, counts),
        );
      }),
  },
  haltedBeforeLaunchSettled: {
    name: "halted before launch, settled before run end: the worker's own verdict row says killed with no usage, and it is counted unmetered with a null cost, never zero usage (mock and live)",
    run: (ctor) =>
      forEachProvenance((provenance) =>
        withEnv(async (env, track) => {
          const diagnostics: string[] = [];
          const orch = makeOrchestrator(env, {
            ctor,
            provenance,
            transport: { script: () => "hang" },
            onDiagnostic: (stage) => diagnostics.push(stage),
          });
          track(orch);
          // The halt lands while the worker awaits `provision`, which settles at once, so the
          // worker reaches its halt check (and records itself) before the run ends.
          const record = await settle(
            orch.run(async (h) => {
              const pending = h.submit({ taskId: "df-s01" });
              orch.kill("halt while provisioning");
              await pending;
            }),
            RUN_DEADLINE_MS,
            `${provenance}: run()`,
          );
          expect(record.provenance).toBe(provenance);
          expect(record.halt?.code, provenance).toBe("KILLED");
          const verdicts = ledgerRows(env).filter((r) => r.type === "verdict");
          expect(verdicts, `${provenance}: the worker settled before run end`).toHaveLength(1);
          expect(verdicts[0], provenance).toMatchObject({
            nodeId: "w1",
            status: "killed",
            codes: ["KILLED"],
            usage: null,
          });
          expect(
            record.nodes.find((n) => n.kind === "worker"),
            provenance,
          ).toMatchObject({
            status: "killed",
            gateCodes: [],
            codes: ["KILLED"],
          });
          expect(record.totals, provenance).toMatchObject({
            workers: 1,
            inputTokens: 0,
            outputTokens: 0,
            unmetered: 1,
            estimatedCostMicroUsd: null,
          });
          expect(diagnostics, provenance).not.toContain("isolation");
          expect(env.logs).toHaveLength(0);
        }),
      ),
  },
  killFileNotLedger: {
    name: "kill file is not the ledger: construction refuses a killSwitchFile that resolves to the ledger path (mock and live)",
    run: (ctor) =>
      forEachProvenance((provenance) =>
        withEnv(async (env) => {
          const dir = dirname(env.ledgerPath);
          const name = basename(env.ledgerPath);
          mkdirSync(join(dir, "x"));
          const link = join(env.base, "ledger-dir-link");
          symlinkSync(dir, link);
          // The literal path, then spellings that resolve to it (`.`, `..`, a symlinked parent).
          const same = [
            env.ledgerPath,
            `${dir}/./${name}`,
            `${dir}/x/../${name}`,
            `${link}/${name}`,
          ];
          for (const killSwitchFile of same)
            expect(
              () => new ctor(orchestratorConfig(env, { provenance, killSwitchFile })),
              `${provenance}: killSwitchFile ${killSwitchFile}`,
            ).toThrow(/ledger path/);
          expect(existsSync(env.ledgerPath), provenance).toBe(false);
          // A sibling of the ledger is a valid kill file.
          expect(
            () =>
              new ctor(
                orchestratorConfig(env, {
                  provenance,
                  killSwitchFile: join(dirname(env.ledgerPath), "STOP-NEXT-TO-LEDGER"),
                }),
              ),
          ).not.toThrow();
        }),
      ),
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
  limitCeilings: {
    name: "limit ceilings: every limit above its absolute ceiling (huge values included) is refused at construction, before any timer is armed",
    run: (ctor) =>
      withEnv(async (env) => {
        const fields = Object.keys(LIMITS).filter((k) => k !== "version");
        expect(Object.keys(LIMIT_CEILINGS).sort()).toEqual([...fields].sort());
        // Ceilings: at most 10x the frozen v-v1 values, the four ruled structural ones at most
        // 2x; wall time at most 24 h and below setTimeout's 2^31-1 ms limit.
        const v1 = frozenV1Limits();
        for (const field of fields) {
          const ceiling = LIMIT_CEILINGS[field as keyof typeof LIMIT_CEILINGS];
          const factor = field in TIGHTENED_FROM ? 2 : 10;
          expect(ceiling, field).toBeLessThanOrEqual(factor * (v1[field] as number));
        }
        expect(LIMIT_CEILINGS.maxWallMs).toBeLessThanOrEqual(24 * 3_600_000);
        expect(LIMIT_CEILINGS.maxWallMs).toBeLessThan(2 ** 31 - 1);
        const make = (limits: unknown) => () => new ctor({ ...orchestratorConfig(env), limits });
        const timeout = vi.spyOn(globalThis, "setTimeout");
        const interval = vi.spyOn(globalThis, "setInterval");
        try {
          for (const field of fields) {
            const ceiling = LIMIT_CEILINGS[field as keyof typeof LIMIT_CEILINGS];
            expect(make({ ...LIMITS, [field]: ceiling }), `${field} at its ceiling`).not.toThrow();
            for (const value of [
              ceiling + 1,
              10 * ceiling,
              2 ** 31 - 1,
              2 ** 31,
              Number.MAX_SAFE_INTEGER,
            ])
              expect(make({ ...LIMITS, [field]: value }), `${field} = ${value}`).toThrow(/ceiling/);
          }
          // Construction (refused or not) arms nothing: no timer overflow can be what refuses.
          expect(timeout).not.toHaveBeenCalled();
          expect(interval).not.toHaveBeenCalled();
        } finally {
          timeout.mockRestore();
          interval.mockRestore();
        }
      }),
  },
  ceilingValues: {
    name: "ruled ceiling values: each of the 10 limits accepts exactly its ruled ceiling and refuses one above it",
    run: (ctor) =>
      withEnv(async (env) => {
        const fields = Object.keys(LIMITS).filter((k) => k !== "version");
        expect(Object.keys(RULED_CEILINGS).sort()).toEqual([...fields].sort());
        // The repo's table holds exactly the ruled values (catches a moved value in src/).
        expect({ ...LIMIT_CEILINGS }).toEqual(RULED_CEILINGS);
        // The class under test enforces exactly the ruled values (catches a moved value in the
        // copy a mutant loads): the ruled value is accepted, one above it is refused.
        const make = (limits: unknown) => () => new ctor({ ...orchestratorConfig(env), limits });
        for (const field of Object.keys(RULED_CEILINGS) as (keyof typeof RULED_CEILINGS)[]) {
          const ruled = RULED_CEILINGS[field];
          expect(make({ ...LIMITS, [field]: ruled }), `${field} = ${ruled} (ruled)`).not.toThrow();
          expect(make({ ...LIMITS, [field]: ruled + 1 }), `${field} = ${ruled + 1}`).toThrow(
            new RegExp(`limits\\.${field} exceeds its ceiling ${ruled}$`),
          );
        }
      }),
  },
  totalTokensExact: {
    name: "total tokens (exactly spent): once metered usage equals maxTotalTokens, even a sub-planner spawn (no reservation) is refused BUDGET_TOKENS",
    run: (ctor) =>
      withEnv(async (env) => {
        const orch = makeOrchestrator(env, {
          ctor,
          limits: { ...LIMITS, maxTotalTokens: 20_000 },
        });
        let report: Report | undefined;
        await settle(
          orch.run(async (h) => {
            orch.chargePlanner(h.nodeId, { inputTokens: 20_000, outputTokens: 0 });
            report = await h.submit({ kind: "planner", goal: "never" });
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(report).toMatchObject({ status: "refused", codes: ["BUDGET_TOKENS"] });
      }),
  },
  costExact: {
    name: "cost (exactly spent): once the estimated cost equals maxEstimatedCostMicroUsd, even a sub-planner spawn (no reservation) is refused BUDGET_COST",
    run: (ctor) =>
      withEnv(async (env) => {
        // 50k input tokens at 3 USD/Mtok = 150_000 micro-USD, the whole cost budget.
        const orch = makeOrchestrator(env, {
          ctor,
          limits: { ...LIMITS, maxEstimatedCostMicroUsd: 150_000 },
        });
        let report: Report | undefined;
        await settle(
          orch.run(async (h) => {
            orch.chargePlanner(h.nodeId, { inputTokens: 50_000, outputTokens: 0 });
            report = await h.submit({ kind: "planner", goal: "never" });
          }),
          RUN_DEADLINE_MS,
          "run()",
        );
        expect(report).toMatchObject({ status: "refused", codes: ["BUDGET_COST"] });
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
      find: "this.#killFile = mandatoryKillFile(config.killSwitchFile, roots, config.ledger.path);",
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
    mutation: {
      file: ORCH,
      find: "if (!dirOk) killFileRefused(",
      replace: "if (false) killFileRefused(",
    },
    killedBy: "killFileNeverInert",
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
  {
    id: "V-M27",
    control: "kill file never inert (no trailing separator)",
    mutation: {
      file: ORCH,
      find: `if (path.endsWith("/") || path.endsWith(sep))`,
      replace: "if (false)",
    },
    killedBy: "killFileNeverInert",
  },
  {
    id: "V-M28",
    control: "kill file never inert (no NUL byte)",
    mutation: { file: ORCH, find: 'if (path.includes("\\u0000"))', replace: "if (false)" },
    killedBy: "killFileNeverInert",
  },
  {
    id: "V-M29",
    control: "kill file never inert (name within NAME_MAX)",
    mutation: {
      file: ORCH,
      find: "if (Buffer.byteLength(basename(path)) > KILL_FILE_NAME_MAX)",
      replace: "if (false)",
    },
    killedBy: "killFileNeverInert",
  },
  {
    id: "V-M30",
    control: "kill file never inert (path within PATH_MAX)",
    mutation: {
      file: ORCH,
      find: "if (Buffer.byteLength(path) >= KILL_FILE_PATH_MAX)",
      replace: "if (false)",
    },
    killedBy: "killFileNeverInert",
  },
  {
    id: "V-M31",
    control: "kill file never inert (parent is a directory, not merely present)",
    mutation: {
      file: ORCH,
      find: "dirOk = statSync(dirname(path)).isDirectory();",
      replace: "dirOk = existsSync(dirname(path));",
    },
    killedBy: "killFileNeverInert",
  },
  {
    id: "V-M32",
    control: "kill file never inert (not already present)",
    mutation: {
      file: ORCH,
      find: "if (present(path)) killFileRefused(",
      replace: "if (false) killFileRefused(",
    },
    killedBy: "killFileNeverInert",
  },
  {
    id: "V-M33",
    control: "kill file never inert (operator write proven at construction)",
    mutation: {
      file: ORCH,
      find: `  try {
    writeFileSync(path, "", { flag: "wx" });
  } catch (error) {
    killFileRefused(
      \`an operator write of it fails (\${(error as NodeJS.ErrnoException).code ?? "error"})\`,
    );
  }
  const seen = existsSync(path);
  try {
    unlinkSync(path);
  } catch {
    killFileRefused("its construction probe could not be removed");
  }
  if (!seen) killFileRefused("a file written at it is not seen by the watcher");
`,
      replace: "",
    },
    killedBy: "killFileNeverInert",
  },
  {
    id: "V-M34",
    control: "kill file never inert (the construction probe is removed)",
    mutation: { file: ORCH, find: "    unlinkSync(path);\n", replace: "" },
    killedBy: "killFileNeverInert",
  },
  {
    id: "V-M35",
    control: "halt before launch (no trial starts after a halt)",
    mutation: {
      file: ORCH,
      find: `      if (this.#halt || w.controller.signal.aborted)
        throw Object.assign(new Error("halted before launch"), { haltedBeforeLaunch: true });
`,
      replace: "",
    },
    killedBy: "haltedWhileProvisioning",
  },
  ...(Object.keys(LIMIT_CEILINGS) as (keyof typeof LIMIT_CEILINGS)[]).map(
    (field, i): MutantRow => ({
      id: `V-M${36 + i}`,
      control: `limit ceiling (${field})`,
      mutation: {
        file: LIM,
        find: `  ${field}: ${LIMIT_CEILINGS[field].toLocaleString("en-US").replaceAll(",", "_")},\n`,
        replace: `  ${field}: Number.MAX_SAFE_INTEGER,\n`,
      },
      killedBy: "limitCeilings",
    }),
  ),
  {
    id: "V-M46",
    control: "limit ceiling (the check itself)",
    mutation: {
      file: LIM,
      find: "    if (!(value <= LIMIT_CEILINGS[field]))\n",
      replace: "    if (false)\n",
    },
    killedBy: "limitCeilings",
  },
  {
    id: "V-M47",
    control: "total tokens (exactly spent)",
    mutation: { file: ORCH, find: " || used >= l.maxTotalTokens)", replace: ")" },
    killedBy: "totalTokensExact",
  },
  {
    id: "V-M48",
    control: "cost (exactly spent)",
    mutation: {
      file: ORCH,
      find: ` ||
      this.#cost >= l.maxEstimatedCostMicroUsd`,
      replace: "",
    },
    killedBy: "costExact",
  },
  {
    id: "V-M49",
    control: "kill file on a live run (polled)",
    mutation: {
      file: ORCH,
      find: "if (!this.#halt && existsSync(killFile))",
      replace: 'if (!this.#halt && this.#config.provenance !== "live" && existsSync(killFile))',
    },
    killedBy: "killFileEveryWorker",
  },
  {
    id: "V-M50",
    control: "kill file on a live run (checked at every spawn)",
    mutation: {
      file: ORCH,
      find: "if (!this.#halt && existsSync(this.#killFile))",
      replace:
        'if (!this.#halt && this.#config.provenance !== "live" && existsSync(this.#killFile))',
    },
    killedBy: "killFileAtSpawn",
  },
  {
    id: "V-M51",
    control: "halt before launch (never metered, so never zero usage)",
    mutation: {
      file: ORCH,
      find: `        result = { status: "killed", gateCodes: [], codes: ["KILLED"] };
      } else {`,
      replace: `        usage = { inputTokens: 0, outputTokens: 0 };
        result = { status: "killed", gateCodes: [], codes: ["KILLED"] };
      } else {`,
    },
    killedBy: "haltedBeforeLaunchSettled",
  },
  {
    id: "V-M52",
    control: "halt before launch (a halt, not an isolation failure)",
    mutation: {
      file: ORCH,
      find: "if (tag?.haltedBeforeLaunch === true) {",
      replace: "if (false) {",
    },
    killedBy: "haltedBeforeLaunchSettled",
  },
  {
    id: "V-M53",
    control: "kill file not the ledger",
    mutation: {
      file: ORCH,
      find: "if (within(real, ledger) && within(ledger, real))",
      replace: "if (false)",
    },
    killedBy: "killFileNotLedger",
  },
  // Each ruled ceiling moved one step down, then one step up (V-M54 to V-M73), then each of the
  // four tightened ceilings put back to the proposed value the ruling replaced (V-M74 to V-M77).
  // The table requires a distinct `find` per row, and V-M36 to V-M45 already use the full
  // indented line, so each family anchors on a different, still exactly-once, slice of that
  // same `LIMIT_CEILINGS` line: `-1` drops the indent, `+1` drops the newline, the revert both.
  ...(Object.keys(RULED_CEILINGS) as (keyof typeof RULED_CEILINGS)[]).flatMap(
    (field, i): MutantRow[] => {
      const ruled = sourceNumber(RULED_CEILINGS[field]);
      return [
        {
          id: `V-M${54 + 2 * i}`,
          control: `ruled ceiling value (${field} -1)`,
          mutation: {
            file: LIM,
            find: `${field}: ${ruled},\n`,
            replace: `${field}: ${sourceNumber(RULED_CEILINGS[field] - 1)},\n`,
          },
          killedBy: "ceilingValues",
        },
        {
          id: `V-M${55 + 2 * i}`,
          control: `ruled ceiling value (${field} +1)`,
          mutation: {
            file: LIM,
            find: `  ${field}: ${ruled},`,
            replace: `  ${field}: ${sourceNumber(RULED_CEILINGS[field] + 1)},`,
          },
          killedBy: "ceilingValues",
        },
      ];
    },
  ),
  ...(Object.keys(TIGHTENED_FROM) as (keyof typeof TIGHTENED_FROM)[]).map(
    (field, i): MutantRow => ({
      id: `V-M${74 + i}`,
      control: `ruled ceiling value (${field} back to ${TIGHTENED_FROM[field]})`,
      mutation: {
        file: LIM,
        find: `${field}: ${sourceNumber(RULED_CEILINGS[field])},`,
        replace: `${field}: ${sourceNumber(TIGHTENED_FROM[field])},`,
      },
      killedBy: "ceilingValues",
    }),
  ),
];
