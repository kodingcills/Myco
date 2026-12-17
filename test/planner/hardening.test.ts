/**
 * Track V planner hardening (#1266, #1279, #1293, #1264 notes 1 and 2). Every case drives the real
 * command (`planRunMain`, `planRunProcess`) or the real planner gate over a temp evidence root,
 * and asserts behaviour: exit codes, what was written, and whether the worker acted. No model
 * call, no key, no VM and no network: the live seams are fakes that count their calls.
 *
 * - #1279 / #1293: an input file that cannot be read (missing, directory, dangling symlink, path
 *   through a regular file, or no read permission / EACCES) is a usage error (exit 3 with usage
 *   text, no trace, nothing run) on every agent path, never an unhandled rejection (exit 9).
 * - #1266 N1: a run whose seal is refused stops before the worker acts, so it cannot leave a
 *   forged seed for a later `--first-run`, and it tells the operator to start afresh.
 * - #1266 N2: a first seal is asked for only by `--first-run`; a `firstRun` field in the plan,
 *   the approvals file, the recording or the agent script, or the environment, never seals.
 * - #1264 notes 1 and 2: the gate-read rule refuses a result that does not show the seed read,
 *   and the fresh read after the gate catches a seed changed once the gate has decided.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const eacces = vi.hoisted(() => ({
  /**
   * Exact paths whose `readFileSync` throws EACCES (#1293). Empty outside the EACCES matrix
   * cases so every other test (including the real `chmod 000` case) hits the real filesystem.
   */
  paths: new Set<string>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const patchedReadFileSync = ((path: unknown, ...rest: unknown[]) => {
    const key = String(path);
    if (eacces.paths.has(key))
      throw Object.assign(new Error(`EACCES: permission denied, open '${key}'`), {
        errno: -13,
        code: "EACCES",
        syscall: "open",
        path: key,
      });
    return (real.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.readFileSync;
  return {
    ...real,
    readFileSync: patchedReadFileSync,
    default: { ...real, readFileSync: patchedReadFileSync },
  };
});

import {
  buildRegistry,
  createGate,
  type EvidenceReader,
  fileEvidenceReader,
} from "../../src/gate/gate.ts";
import {
  PLAN_RUN_EXIT,
  PLAN_RUN_USAGE,
  type PlanRunHooks,
  type PlanRunLive,
  planRunMain,
  planRunProcess,
  type SubscriptionSeam,
} from "../../src/planner/cli.ts";
import { parsePlan, planTaskEntries } from "../../src/planner/plan.ts";
import { planGate } from "../../src/planner/run.ts";
import {
  gateReadProblem,
  SEAL_STORE_ENV,
  SEALED_MARKER,
  sealReferences,
} from "../../src/planner/seal.ts";
import {
  MODEL_ROUTE_FLAG_VALUE,
  SUBSCRIPTION_MODEL,
} from "../../src/planner/subscription-agent.ts";
import { ap, pptx, rPr, type SlideParts, solid, sp } from "../gate/ooxml-fixtures.ts";
import {
  DONE,
  FILE,
  INSTRUCTION,
  LOG_INSTRUCTION,
  PLAN,
  put,
  putFixtures,
  RUN_ID,
  SEED,
  SEED_FILE,
  seedEvidence,
} from "./office-plan.ts";

const REPO = join(import.meta.dirname, "..", "..");
const KIND = "computer-use";
const MODEL = "claude-sonnet-5-5";
const GOAL = "title the deck";

const dirs: string[] = [];
const lockedFiles: string[] = [];
let savedStore: string | undefined;
let store = "";

beforeEach(() => {
  savedStore = process.env[SEAL_STORE_ENV];
  store = tempDir("myco-plan-hard-seals-");
  process.env[SEAL_STORE_ENV] = store;
});

afterEach(() => {
  eacces.paths.clear();
  for (const path of lockedFiles.splice(0)) {
    try {
      chmodSync(path, 0o644);
    } catch {
      // Best-effort restore before the temp directory is removed.
    }
  }
  if (savedStore === undefined) delete process.env[SEAL_STORE_ENV];
  else process.env[SEAL_STORE_ENV] = savedStore;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lockNoRead(path: string): string {
  chmodSync(path, 0o000);
  lockedFiles.push(path);
  return path;
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** The first seals in this test's store: one file per sealed run directory. */
const sealsInStore = () => {
  try {
    return readdirSync(store);
  } catch {
    return [];
  }
};

// ---------------------------------------------------------------------------
// The workspace: the two-step office plan, every input file, a fresh evidence root
// ---------------------------------------------------------------------------

interface Workspace {
  readonly work: string;
  readonly planFile: string;
  readonly agentFile: string;
  readonly replayFile: string;
  readonly approvalsFile: string;
  readonly recordedFile: string;
  readonly secretsFile: string;
  readonly policyFile: string;
  readonly vmDir: string;
  readonly evidenceRoot: string;
  readonly out: string;
}

const DECK_WRITE = { to: FILE, from: "fixtures/done.pptx" };
const STORE_WRITE = { to: "store.json", from: "fixtures/store.done.json" };

function workspace(plan: unknown = PLAN): Workspace {
  const work = tempDir("myco-plan-hard-");
  putFixtures(work);
  put(work, "plan.json", JSON.stringify(plan));
  put(
    work,
    "agent.json",
    JSON.stringify({
      schema: "myco.planner.agent-script/1",
      steps: {
        "title-note": { claim: "done", writes: [DECK_WRITE] },
        "log-done": { claim: "done", writes: [STORE_WRITE] },
      },
    }),
  );
  const save = (writes: (typeof DECK_WRITE)[]) => ({
    reply: JSON.stringify({ tool: "press_key", arguments: { x: 1, y: 1, key: "ctrl+s" } }),
    outcome: "delivered",
    writes,
  });
  const claim = { reply: JSON.stringify({ claim: "done" }) };
  put(
    work,
    "replay.json",
    JSON.stringify({
      schema: "myco.planner.agent-trace/1",
      agent: { kind: KIND, model: MODEL },
      steps: {
        "title-note": { instruction: INSTRUCTION, turns: [save([DECK_WRITE]), claim] },
        "log-done": { instruction: LOG_INSTRUCTION, turns: [save([STORE_WRITE]), claim] },
      },
    }),
  );
  const steps = (plan as { steps: { id: string; doneCheck: unknown }[] }).steps;
  put(
    work,
    "approvals.json",
    JSON.stringify({
      schema: "myco.planner.approvals/1",
      steps: Object.fromEntries(
        steps.map((s) => [s.id, { approved: true, doneCheck: s.doneCheck }]),
      ),
    }),
  );
  put(
    work,
    "recorded.json",
    JSON.stringify({
      schema: "myco.planner.recording/1",
      goal: GOAL,
      response: JSON.stringify(plan),
    }),
  );
  put(work, "secrets/anthropic.env", "ANTHROPIC_API_KEY=not-a-real-key\n");
  put(
    work,
    "host/policy.json",
    JSON.stringify({
      schema: "myco.policy-config/1",
      policies: [{ id: "keep-original", kind: "no-overwrite-original", effect: "deny" }],
    }),
  );
  put(work, "vm/scripts/vssh", "#!/bin/sh\nexit 99\n");
  put(work, "vm/ssh_config", "Host myco-win11\n");
  const evidenceRoot = tempDir("myco-plan-hard-evidence-");
  seedEvidence(evidenceRoot);
  return {
    work,
    planFile: join(work, "plan.json"),
    agentFile: join(work, "agent.json"),
    replayFile: join(work, "replay.json"),
    approvalsFile: join(work, "approvals.json"),
    recordedFile: join(work, "recorded.json"),
    secretsFile: join(work, "secrets", "anthropic.env"),
    policyFile: join(work, "host", "policy.json"),
    vmDir: join(work, "vm"),
    evidenceRoot,
    out: tempDir("myco-plan-hard-out-"),
  };
}

/** What the live seams were asked for: the model client (the key), the guest, or subscription. */
interface LiveCalls {
  client: number;
  guest: number;
  desktop: number;
  subscription: number;
}

type AgentPath =
  | "scripted"
  | "replay"
  | "live-desktop"
  | "live-guest"
  | "live-subscription-desktop"
  | "live-subscription-guest";
const AGENT_PATHS: readonly AgentPath[] = [
  "scripted",
  "replay",
  "live-desktop",
  "live-guest",
  "live-subscription-desktop",
  "live-subscription-guest",
];

/** The `--agent` flags for `path`, and the `PlanRunLive` seam it needs (fakes that count). */
function agentFor(
  ws: Workspace,
  path: AgentPath,
  calls: LiveCalls,
): { argv: string[]; live?: PlanRunLive } {
  if (path === "scripted") return { argv: ["--agent", `scripted:${ws.agentFile}`] };
  if (path === "replay")
    return {
      argv: ["--agent", "real", "--agent-kind", KIND, "--model", MODEL, "--replay", ws.replayFile],
    };
  const desktop = () => {
    calls.desktop += 1;
    throw new Error("no desktop in this test");
  };
  const guest = () => {
    calls.guest += 1;
    throw new Error("no guest in this test");
  };
  if (path === "live-subscription-desktop" || path === "live-subscription-guest") {
    const subscription: SubscriptionSeam = {
      spawn: () => {
        calls.subscription += 1;
        throw new Error("no claude spawn in this test");
      },
      command: "claude",
      envNames: ["PATH", "HOME"],
      childEnv: { PATH: "/usr/bin", HOME: ws.work },
      workdir: {
        make: () => {
          calls.subscription += 1;
          throw new Error("no workdir in this test");
        },
        remove: () => {
          calls.subscription += 1;
        },
      },
    };
    const argv = [
      "--agent",
      "real",
      "--agent-kind",
      KIND,
      "--model",
      SUBSCRIPTION_MODEL,
      "--live",
      "--model-route",
      MODEL_ROUTE_FLAG_VALUE,
      "--policy-config",
      ws.policyFile,
    ];
    if (path === "live-subscription-desktop") return { argv, live: { desktop, subscription } };
    return {
      argv: [...argv, "--guest-vm", ws.vmDir],
      live: { guest, subscription },
    };
  }
  const argv = [
    "--agent",
    "real",
    "--agent-kind",
    KIND,
    "--model",
    MODEL,
    "--live",
    "--secrets-file",
    ws.secretsFile,
    "--spend-cap-usd",
    "1",
    "--policy-config",
    ws.policyFile,
  ];
  // A model that is never asked anything: any use of it is a TypeError, ending the step.
  const client = () => {
    calls.client += 1;
    return {} as ReturnType<NonNullable<PlanRunLive["client"]>>;
  };
  if (path === "live-desktop") return { argv, live: { client, desktop } };
  return {
    argv: [...argv, "--guest-vm", ws.vmDir],
    live: { client, guest },
  };
}

interface RunOptions {
  readonly path?: AgentPath;
  /** The scripted agent's script, when not the workspace's own. */
  readonly agentFile?: string;
  /** The replayed agent's trace, when not the workspace's own. */
  readonly replayFile?: string;
  readonly source?: readonly string[];
  readonly approval?: readonly string[];
  readonly firstRun?: boolean;
  readonly hooks?: PlanRunHooks;
}

let traces = 0;

async function planRun(ws: Workspace, options: RunOptions = {}) {
  const calls: LiveCalls = { client: 0, guest: 0, desktop: 0, subscription: 0 };
  const agent = agentFor(
    {
      ...ws,
      ...(options.agentFile === undefined ? {} : { agentFile: options.agentFile }),
      ...(options.replayFile === undefined ? {} : { replayFile: options.replayFile }),
    },
    options.path ?? "scripted",
    calls,
  );
  const seen = { agent: [] as string[], gate: [] as string[], registered: 0 };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => {
      seen.agent.push(id);
      options.hooks?.onAgentStep?.(id);
    },
    onGateCheck: (id) => seen.gate.push(id),
    onRegister: () => {
      seen.registered += 1;
    },
  };
  traces += 1;
  const traceFile = join(ws.out, `trace-${traces}.json`);
  const argv = [
    "run",
    ...(options.source ?? ["--plan", ws.planFile]),
    "--evidence-root",
    ws.evidenceRoot,
    "--run",
    RUN_ID,
    ...agent.argv,
    ...(options.approval ?? ["--approve-all"]),
    "--trace",
    traceFile,
    ...((options.firstRun ?? true) ? ["--first-run"] : []),
  ];
  let out = "";
  let err = "";
  const code = await planRunMain(
    argv,
    { out: (t) => (out += t), err: (t) => (err += t) },
    hooks,
    agent.live,
  );
  return { code, out, err, seen, calls, traceFile, argv, live: agent.live };
}

const onDisk = (ws: Workspace, rel: string) =>
  new Uint8Array(readFileSync(join(ws.evidenceRoot, RUN_ID, rel)));
const exists = (path: string) => {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
};

// ---------------------------------------------------------------------------
// #1279 / #1293: an input file that cannot be read is a usage error, on every agent path
// ---------------------------------------------------------------------------

/**
 * Ways a named input file cannot be read. Each holds on root runners too: the first four fail
 * regardless of permission bits, and the fifth injects EACCES at `readFileSync` on the real valid
 * input file (#1293). The real `chmod 000` test below exercises kernel permission enforcement too.
 */
const UNREADABLE: readonly [string, (ws: Workspace, validFile: string) => string][] = [
  ["a missing file", (ws) => join(ws.work, "no-such-file.json")],
  ["a directory", (ws) => ws.work],
  [
    "a dangling symlink",
    (ws) => {
      const link = join(ws.work, "dangling.json");
      symlinkSync(join(ws.work, "gone.json"), link);
      return link;
    },
  ],
  ["a path through a regular file", (ws) => join(ws.planFile, "inner.json")],
  [
    "a file without read permission (EACCES)",
    (_ws, validFile) => {
      eacces.paths.add(validFile);
      return validFile;
    },
  ],
];

/** Each input file the command reads, its valid file in `ws`, and the argv that names `file`. */
const INPUTS: readonly [
  string,
  (ws: Workspace) => string,
  (ws: Workspace, file: string) => RunOptions,
  RegExp,
][] = [
  [
    "--plan",
    (ws) => ws.planFile,
    (_ws, file) => ({ source: ["--plan", file] }),
    /the plan file could not be read/,
  ],
  [
    "--approvals",
    (ws) => ws.approvalsFile,
    (_ws, file) => ({ approval: ["--approvals", file] }),
    /the approvals file could not be read/,
  ],
  [
    "--recorded",
    (ws) => ws.recordedFile,
    (_ws, file) => ({ source: ["--recorded", file, "--goal", GOAL] }),
    /the recording file could not be read/,
  ],
];

/** Assert that an unreadable-file invocation exited 3 with usage text and touched nothing. */
function expectUnreadableUsage(
  ws: Workspace,
  r: Awaited<ReturnType<typeof planRun>>,
  file: string,
  message: RegExp,
  label?: string,
) {
  expect(r.code, label).toBe(PLAN_RUN_EXIT.USAGE);
  expect(r.err, label).toMatch(message);
  expect(r.err, label).toContain(PLAN_RUN_USAGE);
  expect(r.err, label).not.toContain(file);
  expect(r.out, label).toBe("");
  expect(exists(r.traceFile), label).toBe(false);
  expect(r.seen, label).toEqual({ agent: [], gate: [], registered: 0 });
  expect(r.calls, label).toEqual({ client: 0, guest: 0, desktop: 0, subscription: 0 });
  expect(onDisk(ws, FILE), label).toEqual(SEED);
  expect(onDisk(ws, SEED_FILE), label).toEqual(SEED);
  expect(exists(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER)), label).toBe(false);
  expect(sealsInStore(), label).toEqual([]);
}

/** Run `planRunProcess` on `path` with `--plan <planFile>` and assert exit 3 with usage text. */
async function expectProcessPlanUsage(ws: Workspace, path: AgentPath, planFile: string) {
  const calls: LiveCalls = { client: 0, guest: 0, desktop: 0, subscription: 0 };
  const agent = agentFor(ws, path, calls);
  traces += 1;
  const traceFile = join(ws.out, `proc-trace-${traces}.json`);
  let stdout = "";
  let stderr = "";
  const proc = {
    exitCode: undefined as number | string | undefined,
    stdout: {
      write: (t: string) => {
        stdout += t;
        return true;
      },
    } as unknown as NodeJS.WritableStream,
    stderr: {
      write: (t: string) => {
        stderr += t;
        return true;
      },
    } as unknown as NodeJS.WritableStream,
  };
  await planRunProcess(
    [
      "run",
      "--plan",
      planFile,
      "--evidence-root",
      ws.evidenceRoot,
      "--run",
      RUN_ID,
      ...agent.argv,
      "--approve-all",
      "--trace",
      traceFile,
      "--first-run",
    ],
    proc,
    agent.live,
  );
  expect(proc.exitCode, path).toBe(PLAN_RUN_EXIT.USAGE);
  expect(stderr, path).toMatch(/the plan file could not be read/);
  expect(stderr, path).toContain(PLAN_RUN_USAGE);
  expect(stderr, path).not.toContain(planFile);
  expect(stdout, path).toBe("");
  expect(exists(traceFile), path).toBe(false);
  expect(calls, path).toEqual({ client: 0, guest: 0, desktop: 0, subscription: 0 });
}

describe("#1279 / #1293: an unreadable input file exits 3 (usage), never 9, on every agent path", () => {
  for (const path of AGENT_PATHS)
    for (const [flag, validOf, options, message] of INPUTS)
      for (const [how, make] of UNREADABLE)
        it(`${path}: ${flag} names ${how}: exit 3, usage text, no trace, nothing run`, async () => {
          const ws = workspace();
          const file = make(ws, validOf(ws));
          const r = await planRun(ws, { path, ...options(ws, file) });
          expectUnreadableUsage(ws, r, file, message);
        });

  it("agent script and replay trace: EACCES exits 3 with usage text, no trace, nothing run", async () => {
    const wsScript = workspace();
    eacces.paths.add(wsScript.agentFile);
    const rScript = await planRun(wsScript, { path: "scripted" });
    expectUnreadableUsage(
      wsScript,
      rScript,
      wsScript.agentFile,
      /the agent script could not be read/,
      "agent script",
    );

    const wsReplay = workspace();
    eacces.paths.add(wsReplay.replayFile);
    const rReplay = await planRun(wsReplay, { path: "replay" });
    expectUnreadableUsage(
      wsReplay,
      rReplay,
      wsReplay.replayFile,
      /the agent trace could not be read/,
      "replay trace",
    );
  });

  it("the process entry: a missing or EACCES --plan sets exit code 3 with usage text, not 9, on every agent path", async () => {
    for (const path of AGENT_PATHS) {
      const wsMissing = workspace();
      await expectProcessPlanUsage(wsMissing, path, join(wsMissing.work, "no-such-plan.json"));

      const wsEacces = workspace();
      eacces.paths.add(wsEacces.planFile);
      await expectProcessPlanUsage(wsEacces, path, wsEacces.planFile);
      eacces.paths.clear();
    }
  });

  it("#1293: real chmod 000 on disk exits 3 with usage text on every agent path (drops caps if root)", async () => {
    const probeWs = workspace();
    lockNoRead(probeWs.planFile);
    expect(eacces.paths.size).toBe(0);
    let osEnforcesInProcess = false;
    try {
      readFileSync(probeWs.planFile, "utf8");
    } catch (error) {
      osEnforcesInProcess = (error as NodeJS.ErrnoException)?.code === "EACCES";
    }

    if (osEnforcesInProcess) {
      // Non-root (or root without CAP_DAC_OVERRIDE): kernel enforces mode 000 in-process.
      for (const path of AGENT_PATHS) {
        const ws = workspace();
        lockNoRead(ws.planFile);
        const r = await planRun(ws, { path });
        expectUnreadableUsage(ws, r, ws.planFile, /the plan file could not be read/, path);
        await expectProcessPlanUsage(ws, path, ws.planFile);
      }
      for (const [flag, validOf, options, message] of INPUTS) {
        const ws = workspace();
        const file = lockNoRead(validOf(ws));
        const r = await planRun(ws, options(ws, file));
        expectUnreadableUsage(ws, r, file, message, `chmod 000 ${flag}`);
      }
      const wsScript = workspace();
      lockNoRead(wsScript.agentFile);
      expectUnreadableUsage(
        wsScript,
        await planRun(wsScript, { path: "scripted" }),
        wsScript.agentFile,
        /the agent script could not be read/,
        "chmod 000 agent script",
      );
      const wsReplay = workspace();
      lockNoRead(wsReplay.replayFile);
      expectUnreadableUsage(
        wsReplay,
        await planRun(wsReplay, { path: "replay" }),
        wsReplay.replayFile,
        /the agent trace could not be read/,
        "chmod 000 replay trace",
      );
      return;
    }

    // Root with CAP_DAC_OVERRIDE (e.g. Linux root container): drop the file-override capabilities
    // and drive the real CLI entry so mode 000 is enforced by the kernel.
    const drop = ["setpriv", "--bounding-set", "-dac_override,-dac_read_search", "--"] as const;
    const control = spawnSync(drop[0], [...drop.slice(1), "cat", probeWs.planFile], {
      encoding: "utf8",
    });
    expect(control.status, "control read under dropped caps must fail").not.toBe(0);
    expect(control.stderr).toMatch(/permission denied/i);

    const tsx = join(REPO, "node_modules", ".bin", "tsx");
    const entry = join(REPO, "scripts", "myco-plan.ts");
    const childTmp = tempDir("t-");
    const cleanEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: probeWs.work,
      TMPDIR: childTmp,
      [SEAL_STORE_ENV]: store,
    };
    const runShell = (argv: readonly string[]) =>
      spawnSync(drop[0], [...drop.slice(1), tsx, entry, ...argv], {
        cwd: REPO,
        encoding: "utf8",
        timeout: 30_000,
        env: cleanEnv,
      });

    const baseArgs = (
      ws: Workspace,
      source: readonly string[],
      agentArgv: readonly string[],
      approval: readonly string[] = ["--approve-all"],
    ) => [
      "run",
      ...source,
      "--evidence-root",
      ws.evidenceRoot,
      "--run",
      RUN_ID,
      ...agentArgv,
      ...approval,
      "--trace",
      join(ws.out, "t.json"),
    ];
    const shellPaths: readonly [string, (ws: Workspace) => string[]][] = [
      ["scripted", (ws) => ["--agent", `scripted:${ws.agentFile}`]],
      [
        "replay",
        (ws) => [
          "--agent",
          "real",
          "--agent-kind",
          KIND,
          "--model",
          MODEL,
          "--replay",
          ws.replayFile,
        ],
      ],
      [
        "live (API)",
        (ws) => [
          "--agent",
          "real",
          "--agent-kind",
          KIND,
          "--model",
          MODEL,
          "--live",
          "--secrets-file",
          ws.secretsFile,
          "--spend-cap-usd",
          "1",
          "--policy-config",
          ws.policyFile,
          "--guest-vm",
          ws.vmDir,
        ],
      ],
      [
        "live (subscription)",
        (ws) => [
          "--agent",
          "real",
          "--agent-kind",
          KIND,
          "--model",
          SUBSCRIPTION_MODEL,
          "--live",
          "--model-route",
          MODEL_ROUTE_FLAG_VALUE,
          "--policy-config",
          ws.policyFile,
          "--guest-vm",
          ws.vmDir,
        ],
      ],
    ];
    const shellCases: readonly [
      string,
      (ws: Workspace) => { argv: string[]; file: string },
      RegExp,
    ][] = [
      ...shellPaths.map(
        ([name, agentArgv]): [
          string,
          (ws: Workspace) => { argv: string[]; file: string },
          RegExp,
        ] => [
          `${name} --plan`,
          (ws) => ({
            file: lockNoRead(ws.planFile),
            argv: baseArgs(ws, ["--plan", ws.planFile], agentArgv(ws)),
          }),
          /the plan file could not be read/,
        ],
      ),
      [
        "scripted --approvals",
        (ws) => ({
          file: lockNoRead(ws.approvalsFile),
          argv: baseArgs(
            ws,
            ["--plan", ws.planFile],
            ["--agent", `scripted:${ws.agentFile}`],
            ["--approvals", ws.approvalsFile],
          ),
        }),
        /the approvals file could not be read/,
      ],
      [
        "scripted --recorded",
        (ws) => ({
          file: lockNoRead(ws.recordedFile),
          argv: baseArgs(
            ws,
            ["--recorded", ws.recordedFile, "--goal", GOAL],
            ["--agent", `scripted:${ws.agentFile}`],
          ),
        }),
        /the recording file could not be read/,
      ],
      [
        "scripted agent script",
        (ws) => ({
          file: lockNoRead(ws.agentFile),
          argv: baseArgs(ws, ["--plan", ws.planFile], ["--agent", `scripted:${ws.agentFile}`]),
        }),
        /the agent script could not be read/,
      ],
      [
        "replay agent trace",
        (ws) => ({
          file: lockNoRead(ws.replayFile),
          argv: baseArgs(
            ws,
            ["--plan", ws.planFile],
            ["--agent", "real", "--agent-kind", KIND, "--model", MODEL, "--replay", ws.replayFile],
          ),
        }),
        /the agent trace could not be read/,
      ],
    ];

    for (const [label, build, message] of shellCases) {
      const ws = workspace();
      const { argv, file } = build(ws);
      const r = runShell(argv);
      expect(r.status, `${label}: ${r.stderr}`).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.stderr, label).toMatch(message);
      expect(r.stderr, label).toContain(PLAN_RUN_USAGE);
      expect(r.stderr, label).not.toContain(file);
      expect(r.stdout, label).toBe("");
      expect(exists(join(ws.out, "t.json")), label).toBe(false);
    }
  }, 60_000);

  it("control: the same invocations with readable files get past the arguments", async () => {
    for (const [flag, validOf, options] of INPUTS) {
      const ws = workspace();
      const r = await planRun(ws, options(ws, validOf(ws)));
      expect(r.code, flag).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    }
  });
});

// ---------------------------------------------------------------------------
// #1266 N1: a refused seal stops the run before the worker acts
// ---------------------------------------------------------------------------

/**
 * A deck whose slide 1 title is red, outside the done-check's checks. Saved over the set-up's
 * seed it is uncertain (a change the checks do not allow); saved over a seed forged with the
 * same red cover it verifies. So only a forged seed turns this save into `verified`.
 */
const TITLE_BOX = [457200, 274638, 8229600, 1143000] as const;
const BODY_BOX = [457200, 1600200, 8229600, 4525963] as const;
const redCover: SlideParts = {
  tree: sp("title", [...TITLE_BOX], ap([["Cover", rPr('sz="4400"', solid("FF0000"))]])),
};
const emptyBody = sp("obj", [...BODY_BOX], "<a:p/>");
const RED_SEED = pptx([redCover, { tree: sp("title", [...TITLE_BOX], "<a:p/>") + emptyBody }]);
const RED_DONE = pptx([
  redCover,
  { tree: sp("title", [...TITLE_BOX], ap([["Note", ""]], '<a:pPr algn="r"/>')) + emptyBody },
]);

/** An agent script that saves the red deck for the office step, and the store. */
function redAgent(ws: Workspace): string {
  put(ws.work, "fixtures/red-done.pptx", RED_DONE);
  put(
    ws.work,
    "agent-red.json",
    JSON.stringify({
      schema: "myco.planner.agent-script/1",
      steps: {
        "title-note": { claim: "done", writes: [{ to: FILE, from: "fixtures/red-done.pptx" }] },
        "log-done": { claim: "done", writes: [STORE_WRITE] },
      },
    }),
  );
  return join(ws.work, "agent-red.json");
}

/**
 * The worker of the issue's repro: on the office step it forges the seed (a route the write
 * guard does not see, such as another process) and removes the run directory's marker.
 */
const forgingHooks = (ws: Workspace): PlanRunHooks => ({
  onAgentStep: (id) => {
    if (id !== "title-note") return;
    put(ws.evidenceRoot, join(RUN_ID, SEED_FILE), RED_SEED);
    rmSync(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER), { force: true });
  },
});

describe("#1266 N1: a run whose seal is refused stops before the worker acts", () => {
  it("the issue's repro: a run without --first-run, then the same run with it: not ALL_VERIFIED, and the worker never acted", async () => {
    const ws = workspace();
    const agentFile = redAgent(ws);
    const forgot = await planRun(ws, { agentFile, firstRun: false, hooks: forgingHooks(ws) });
    const again = await planRun(ws, { agentFile, firstRun: true });
    // The headline: the second run, with --first-run, does not verify on the forged seed.
    expect(again.code).not.toBe(PLAN_RUN_EXIT.ALL_VERIFIED);

    expect(forgot.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(forgot.seen.agent).toEqual([]);
    expect(forgot.seen.gate).toEqual([]);
    // Nothing in the run directory changed: the seed and the deck are the set-up's.
    expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
    expect(onDisk(ws, FILE)).toEqual(SEED);
    expect(exists(join(ws.evidenceRoot, RUN_ID, SEALED_MARKER))).toBe(true);
    const trace = JSON.parse(forgot.out);
    expect(trace.exit).toEqual({ code: PLAN_RUN_EXIT.STEP_UNCERTAIN, name: "STEP_UNCERTAIN" });
    expect(trace.refusal).toMatchObject({ stage: "seal", code: "FIXTURE_UNREADABLE" });
    expect(trace.outcome).toBeNull();
    expect(trace.rounds).toEqual([]);
    expect(trace.verified).toEqual([]);
    expect(sealsInStore()).toEqual([]);

    expect(again.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(again.seen.agent).toEqual([]);
    expect(JSON.parse(again.out).verified).toEqual([]);
    expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
  });

  it("control: the red save verifies only on the forged seed, so the repro's forgery is what main lets through", async () => {
    const honest = workspace();
    const onHonest = await planRun(honest, { agentFile: redAgent(honest) });
    expect(onHonest.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(onHonest.seen.agent).toEqual(["title-note"]);

    const forged = workspace();
    put(forged.evidenceRoot, join(RUN_ID, SEED_FILE), RED_SEED);
    put(forged.evidenceRoot, join(RUN_ID, FILE), RED_SEED);
    const onForged = await planRun(forged, { agentFile: redAgent(forged) });
    expect(onForged.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  it("the refused run tells the operator to set the run up afresh under a new --run, not to re-run it with --first-run", async () => {
    const ws = workspace();
    const r = await planRun(ws, { firstRun: false });
    expect(r.err).toContain(
      "myco plan run: the run directory's seal was refused, so nothing can be verified and no step ran; set the run up afresh under a new --run and run that with --first-run. Do not re-run this run directory with --first-run.\n",
    );
    expect(r.err).not.toContain(ws.evidenceRoot);
  });

  // The C1 guest path takes Calc plans only, so this office plan stops it earlier (exit 3).
  it("the replay and live (test desktop) paths stop before acting: no step, no desktop opened", async () => {
    for (const path of ["replay", "live-desktop"] as const) {
      const ws = workspace();
      const r = await planRun(ws, { path, firstRun: false });
      expect(r.code, path).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
      expect(r.seen.agent, path).toEqual([]);
      expect(r.calls.desktop, path).toBe(0);
      expect(onDisk(ws, FILE)).toEqual(SEED);
    }
  });

  it("a --first-run refused because the run directory was used before stops before the worker acts", async () => {
    const ws = workspace();
    expect((await planRun(ws)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    put(ws.evidenceRoot, join(RUN_ID, FILE), SEED);
    const again = await planRun(ws, { firstRun: true });
    expect(again.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(again.seen.agent).toEqual([]);
    expect(onDisk(ws, FILE)).toEqual(SEED);
  });

  it("control: an honest --first-run, then a plain retry, both run their worker and verify", async () => {
    const ws = workspace();
    const first = await planRun(ws);
    expect(first.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(first.seen.agent).toEqual(["title-note", "log-done"]);
    put(ws.evidenceRoot, join(RUN_ID, FILE), SEED);
    const retry = await planRun(ws, { firstRun: false });
    expect(retry.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(retry.seen.agent).toEqual(["title-note", "log-done"]);
  });
});

// ---------------------------------------------------------------------------
// #1266 N2: a first seal comes only from --first-run, never from a file or the environment
// ---------------------------------------------------------------------------

const FIRST_RUN_ENV = [
  "MYCO_PLANNER_FIRST_RUN",
  "MYCO_PLAN_FIRST_RUN",
  "MYCO_FIRST_RUN",
  "FIRST_RUN",
  "firstRun",
];

/** Run `fn` with every likely first-run variable set in the environment. */
async function withFirstRunEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = new Map(FIRST_RUN_ENV.map((name) => [name, process.env[name]]));
  for (const name of FIRST_RUN_ENV) process.env[name] = "1";
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

/** The run did not seal: no first seal in the store, the worker never acted, not verified. */
function notSealed(r: Awaited<ReturnType<typeof planRun>>) {
  expect(r.code).not.toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  expect(r.seen.agent).toEqual([]);
  expect(sealsInStore()).toEqual([]);
}

describe("#1266 N2: a firstRun field in a file or the environment never causes a first seal", () => {
  const planWithFirstRun = { ...PLAN, firstRun: true };

  it("a top-level firstRun in the plan file", async () => {
    const ws = workspace(planWithFirstRun);
    notSealed(await planRun(ws, { firstRun: false }));
  });

  it("a firstRun on a plan step", async () => {
    const plan = {
      ...PLAN,
      steps: PLAN.steps.map((step) => ({ ...step, firstRun: true })),
    };
    const ws = workspace(plan);
    notSealed(await planRun(ws, { firstRun: false }));
  });

  it("a firstRun in the recorded model response, and in the recording itself", async () => {
    const ws = workspace(planWithFirstRun);
    notSealed(
      await planRun(ws, {
        source: ["--recorded", ws.recordedFile, "--goal", GOAL],
        firstRun: false,
      }),
    );
    const inRecording = join(ws.work, "recording-first-run.json");
    put(
      ws.work,
      "recording-first-run.json",
      JSON.stringify({
        schema: "myco.planner.recording/1",
        goal: GOAL,
        response: JSON.stringify(PLAN),
        firstRun: true,
      }),
    );
    notSealed(
      await planRun(ws, { source: ["--recorded", inRecording, "--goal", GOAL], firstRun: false }),
    );
  });

  it("a firstRun in the approvals file", async () => {
    const ws = workspace();
    const approvals = JSON.parse(readFileSync(ws.approvalsFile, "utf8"));
    put(ws.work, "approvals.json", JSON.stringify({ ...approvals, firstRun: true }));
    notSealed(await planRun(ws, { approval: ["--approvals", ws.approvalsFile], firstRun: false }));
  });

  it("a firstRun in the agent script and in the replayed agent trace", async () => {
    const ws = workspace();
    const script = JSON.parse(readFileSync(ws.agentFile, "utf8"));
    put(ws.work, "agent.json", JSON.stringify({ ...script, firstRun: true }));
    notSealed(await planRun(ws, { firstRun: false }));
    const replay = JSON.parse(readFileSync(ws.replayFile, "utf8"));
    put(ws.work, "replay.json", JSON.stringify({ ...replay, firstRun: true }));
    notSealed(await planRun(ws, { path: "replay", firstRun: false }));
  });

  it("first-run variables in the environment", async () => {
    const ws = workspace();
    notSealed(await withFirstRunEnv(() => planRun(ws, { firstRun: false })));
  });

  it("control: --first-run itself writes exactly one first seal", async () => {
    const ws = workspace();
    expect((await planRun(ws)).code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(sealsInStore()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// #1264 notes 1 and 2: the gate-read rule and the fresh read after the gate
// ---------------------------------------------------------------------------

/** The office plan's registry, sealed as a first run, with the step's deck saved. */
async function sealedOffice() {
  const root = tempDir("myco-plan-hard-gate-");
  seedEvidence(root);
  const parsed = parsePlan(JSON.stringify(PLAN));
  if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}`);
  const tasks = buildRegistry(planTaskEntries(parsed.plan));
  const reader = fileEvidenceReader(root);
  const references = await sealReferences(tasks, reader, RUN_ID, {
    evidenceRoot: root,
    firstRun: true,
  });
  put(root, join(RUN_ID, FILE), DONE);
  return { root, tasks, reader, references };
}

describe("#1264 note 1: a gate result that does not show the seed read is uncertain", () => {
  it("the gate's own verified result, with the seed's persisted-state entry removed: FIXTURE_UNREADABLE", async () => {
    const { tasks, reader, references } = await sealedOffice();
    const task = tasks.get("title-note");
    if (task === undefined) throw new Error("no title-note task");
    const gate = createGate({ tasks, reader, assignment: { taskId: "title-note", runId: RUN_ID } });
    const result = await gate.check({ taskId: "title-note", runId: RUN_ID, claim: "done" });
    expect(result.verdict).toBe("verified");
    // Control: the result as the gate gave it shows the sealed seed read.
    expect(gateReadProblem(task, references, result, RUN_ID)).toBeUndefined();

    const withoutSeed = {
      ...result,
      evidenceRefs: result.evidenceRefs.filter(
        (ref) => !(ref.kind === "persisted-state" && ref.path === SEED_FILE),
      ),
    };
    expect(withoutSeed.evidenceRefs.length).toBeLessThan(result.evidenceRefs.length);
    expect(gateReadProblem(task, references, withoutSeed, RUN_ID)).toEqual({
      code: "FIXTURE_UNREADABLE",
      detail: `the gate's result does not show it read ${SEED_FILE}`,
    });
  });
});

describe("#1264 note 2: planGate's fresh read after the gate catches a seed changed once the gate decided", () => {
  /** A reader that serves the forged seed once `swapped` is set, and the disk before that. */
  function swappingReader(inner: EvidenceReader) {
    const state = { swapped: false };
    const reader: EvidenceReader = {
      describe: inner.describe,
      async read(runId, file) {
        if (state.swapped && file === SEED_FILE) return { ok: true, bytes: DONE };
        return inner.read(runId, file);
      },
    };
    return { reader, state };
  }

  it("the seed changes right after the gate's decision: the step is uncertain (FIXTURE_MISMATCH)", async () => {
    const { tasks, reader: disk, references } = await sealedOffice();
    const { reader, state } = swappingReader(disk);
    const gate = planGate({
      tasks,
      reader,
      runId: RUN_ID,
      references,
      onDecision: () => {
        state.swapped = true;
      },
    });
    const result = await gate.check("title-note", "done");
    expect(state.swapped).toBe(true);
    expect(result.verdict).toBe("uncertain");
    expect(result.accepted).toBe(false);
    expect(result.reasonCodes).toEqual(["FIXTURE_MISMATCH"]);
  });

  it("control: the same gate with no change after the decision verifies the step", async () => {
    const { tasks, reader: disk, references } = await sealedOffice();
    const { reader } = swappingReader(disk);
    const gate = planGate({ tasks, reader, runId: RUN_ID, references, onDecision: () => {} });
    const result = await gate.check("title-note", "done");
    expect(result.verdict).toBe("verified");
    expect(result.accepted).toBe(true);
  });
});
