/**
 * Track V (#1224), lead ruling outer-20261212T0535Z-trackv-A: `myco plan run --agent real --live
 * --model-route subscription`, the subscription model route.
 *
 * The model is headless Claude Code on the Claude subscription, through the TIF-268 transport
 * (`src/baseline/hcu-shell-live/planner.ts`). Here `claude` is a FAKE spawn (`fakeClaude`) that
 * answers recorded stream-json (`system/init` with `apiKeySource: "none"`, then a `result`), and
 * the desktop is the slice-5a test desktop: a fake that reports the files each action saved. The
 * runs go through operator approval and the REAL gate over a temp evidence root.
 *
 * No live call, no network, no key: `fetch` is trapped, a `claude` first on PATH fails the file
 * if anything runs it, and the key readers are spied on and must never be called. Every
 * assertion is about exit codes, what the trace records and labels, what reached the child (argv,
 * environment, stdin) and what landed on disk.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shellSubscriptionSeam } from "../../scripts/myco-plan-subscription.ts";
import type { Screenshot } from "../../src/baseline/c1.ts";
import { OUTPUT_CEILING, parseHcuShellDecision } from "../../src/baseline/hcu-shell/decision.ts";
import {
  HCU_PLANNER_MODEL,
  PLANNER_ARGV,
  PLANNER_FIXED_ENV,
} from "../../src/baseline/hcu-shell-live/planner.ts";
import type { Action } from "../../src/baseline/index.ts";
import { createPlanner, MAX_OUTPUT, SONNET } from "../../src/baseline/planner.ts";
import { readSecretFromFile, resolveAnthropicKey } from "../../src/baseline/secret-file.ts";
import {
  API_CREDENTIAL_NAMES,
  CHILD_ENV_ALLOWLIST,
  childEnv,
  type SpawnFn,
} from "../../src/pilot/claude-cli.ts";
import {
  HARNESS_FAULT_STAGE,
  HARNESS_FAULT_TEXT,
  PLAN_RUN_EXIT,
  PLAN_RUN_USAGE,
  type PlanRunHooks,
  type PlanRunLive,
  planRunMain,
  SUBSCRIPTION_SPAWN_UNAVAILABLE,
  type SubscriptionSeam,
} from "../../src/planner/cli.ts";
import { LIVE_MODEL } from "../../src/planner/live-agent.ts";
import {
  type DesktopEffect,
  PLANNER_PROMPT,
  type PlanDesktop,
} from "../../src/planner/real-agent.ts";
import { type AgentStep, PlanHarnessFault } from "../../src/planner/run.ts";
import {
  comparableWithC1ApiArm,
  MAX_TRANSIENT_RETRIES,
  openSubscriptionModel,
  reportedOutputTokens,
  SUBSCRIPTION_MODEL,
  SUBSCRIPTION_ROUTE,
  SUBSCRIPTION_ROUTE_DIFFERENCES,
  SubscriptionSeamRefused,
  subscriptionReplyDecision,
  TRANSIENT_BACKOFF_MS,
  traceModelRoute,
} from "../../src/planner/subscription-agent.ts";
import {
  fakeClaude,
  init,
  okReply,
  result,
  stream,
  useClaudeTrap,
  useFetchTrap,
} from "../baseline/hcu-shell-live/helpers.ts";
import {
  DONE,
  FILE,
  INSTRUCTION,
  LOG_INSTRUCTION,
  PLAN,
  put,
  putFixtures,
  RUN_ID,
  seedEvidence,
} from "./office-plan.ts";
import { expectRunEndedEqualsTrace, type RunEventLine, type TraceEnd } from "./run-ended.ts";

vi.mock("../../src/baseline/secret-file.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/baseline/secret-file.ts")>();
  return {
    ...real,
    readSecretFromFile: vi.fn(real.readSecretFromFile),
    resolveAnthropicKey: vi.fn(real.resolveAnthropicKey),
  };
});

const claudeTrap = useClaudeTrap();
useFetchTrap();

const SEAL_STORE = mkdtempSync(join(tmpdir(), "myco-plan-sub-seals-"));
const previousStore = process.env.MYCO_PLANNER_SEAL_STORE;
process.env.MYCO_PLANNER_SEAL_STORE = SEAL_STORE;
afterAll(() => {
  rmSync(SEAL_STORE, { recursive: true, force: true });
  if (previousStore === undefined) delete process.env.MYCO_PLANNER_SEAL_STORE;
  else process.env.MYCO_PLANNER_SEAL_STORE = previousStore;
});

const REPO = join(import.meta.dirname, "..", "..");
const KIND = "computer-use";
const MODEL = "claude-sonnet-5-5";
/** A dummy value standing in for a key. Never a real key. */
const DUMMY = "dummy-value-for-tests-only";

const readKey = vi.mocked(readSecretFromFile);
const envKey = vi.mocked(resolveAnthropicKey);
beforeEach(() => {
  readKey.mockClear();
  envKey.mockClear();
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// Replies, the fake desktop, the workspace
// ---------------------------------------------------------------------------

const reply = {
  click: JSON.stringify({ tool: "click", arguments: { x: 480, y: 120 } }),
  type: (text: string) =>
    JSON.stringify({ tool: "type_text", arguments: { x: 480, y: 120, text } }),
  key: (key: string) => JSON.stringify({ tool: "press_key", arguments: { x: 480, y: 120, key } }),
  done: JSON.stringify({ claim: "done" }),
};
const EDIT = [
  reply.click,
  reply.type("Note"),
  reply.key("ctrl+r"),
  reply.key("ctrl+s"),
  reply.done,
];
const LOG = [reply.key("ctrl+s"), reply.done];
const ok = (texts: readonly string[]) => texts.map((t) => okReply(t));

const SHOT: Screenshot = { mimeType: "image/png", data: "iVBORw0KGgo=" };
const isSave = (action: Action) =>
  action.tool === "press_key" && (action.arguments as { key?: unknown }).key === "ctrl+s";
function honestEffect(action: Action, stepId: string): DesktopEffect {
  if (!isSave(action)) return { outcome: "delivered", writes: [] };
  return {
    outcome: "delivered",
    writes: [
      stepId === "title-note"
        ? { to: FILE, bytes: DONE }
        : { to: "store.json", bytes: new TextEncoder().encode('{"items":["deck updated"]}') },
    ],
  };
}
function fakeDesktop() {
  const actions: { stepId: string; action: Action }[] = [];
  return {
    actions,
    desktop: (step: AgentStep): PlanDesktop => ({
      async screenshot() {
        return SHOT;
      },
      async execute(action) {
        actions.push({ stepId: step.id, action });
        return honestEffect(action, step.id);
      },
    }),
  };
}

const POLICY = {
  schema: "myco.policy-config/1",
  policies: [{ id: "keep-original", kind: "no-overwrite-original", effect: "deny" }],
};

interface Workspace {
  readonly planFile: string;
  readonly secretsFile: string;
  readonly policyFile: string;
  readonly evidenceRoot: string;
  readonly work: string;
  readonly out: string;
}
function workspace(): Workspace {
  const work = tempDir("myco-plan-sub-");
  put(work, "plan.json", JSON.stringify(PLAN));
  putFixtures(work);
  // A planted secrets file: the route must never open it.
  put(work, "secrets/anthropic.env", `ANTHROPIC_API_KEY=${DUMMY}\n`);
  put(work, "host/policy.json", JSON.stringify(POLICY));
  const evidenceRoot = tempDir("myco-plan-sub-evidence-");
  seedEvidence(evidenceRoot);
  return {
    planFile: join(work, "plan.json"),
    secretsFile: join(work, "secrets", "anthropic.env"),
    policyFile: join(work, "host", "policy.json"),
    evidenceRoot,
    work,
    out: tempDir("myco-plan-sub-out-"),
  };
}

const subArgs = (ws: Workspace, extra: readonly string[] = []): string[] => [
  "--agent",
  "real",
  "--agent-kind",
  KIND,
  "--model",
  MODEL,
  "--live",
  "--model-route",
  "subscription",
  "--policy-config",
  ws.policyFile,
  ...extra,
];

/** A clean parent environment: allowlisted names, plus ones that must never reach the child. */
const CLEAN_ENV = {
  HOME: "/home/operator",
  PATH: "/usr/bin",
  LANG: "C.UTF-8",
  MYCO_AGENT_TOKEN: "guest-token-dummy",
  SOME_OTHER_SECRET: DUMMY,
};

/** What the shell's seam passes for `env`: every name, and the allowlisted values only. */
const seamEnv = (env: Record<string, string | undefined>) => ({
  envNames: Object.keys(env),
  childEnv: childEnv(env, CHILD_ENV_ALLOWLIST),
});

/** Each call's working directory, made and removed through the seam; the test sees both. */
function workdirs() {
  const made: string[] = [];
  const removed: string[] = [];
  return {
    made,
    removed,
    workdir: {
      make: () => {
        const dir = tempDir("myco-plan-sub-cwd-");
        made.push(dir);
        return dir;
      },
      remove: (dir: string) => {
        removed.push(dir);
        rmSync(dir, { recursive: true, force: true });
      },
    },
  };
}

function seam(
  claude: ReturnType<typeof fakeClaude>,
  env: Record<string, string | undefined> = CLEAN_ENV,
  sleeps: number[] = [],
  dirs = workdirs(),
): SubscriptionSeam {
  return {
    spawn: claude.spawn,
    command: "claude",
    ...seamEnv(env),
    workdir: dirs.workdir,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
}

let traces = 0;
async function run(
  ws: Workspace,
  agentArgs: readonly string[],
  live: PlanRunLive | undefined,
  opts: { readonly firstRun?: boolean } = {},
) {
  const seen = { agent: [] as string[], gate: [] as string[], registered: [] as string[] };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => seen.agent.push(id),
    onGateCheck: (id) => seen.gate.push(id),
    onRegister: (ids) => seen.registered.push(...ids),
  };
  traces += 1;
  const traceFile = join(ws.out, `trace-${traces}.json`);
  let out = "";
  let err = "";
  const argv = [
    "run",
    "--plan",
    ws.planFile,
    "--evidence-root",
    ws.evidenceRoot,
    "--run",
    RUN_ID,
    ...agentArgs,
    "--approve-all",
    "--trace",
    traceFile,
    ...(opts.firstRun === false ? [] : ["--first-run"]),
  ];
  const code = await planRunMain(
    argv,
    { out: (t) => (out += t), err: (t) => (err += t) },
    hooks,
    live,
  );
  return { code, trace: out === "" ? null : JSON.parse(out), out, err, seen, traceFile };
}

/** A subscription-route run with the fake CLI and the fake desktop. */
async function subRun(
  ws: Workspace,
  claude: ReturnType<typeof fakeClaude>,
  opts: {
    env?: Record<string, string | undefined>;
    sleeps?: number[];
    extra?: string[];
    dirs?: ReturnType<typeof workdirs>;
    seam?: Partial<SubscriptionSeam>;
    firstRun?: boolean;
  } = {},
) {
  const desk = fakeDesktop();
  const r = await run(
    ws,
    subArgs(ws, opts.extra),
    {
      desktop: desk.desktop,
      subscription: { ...seam(claude, opts.env, opts.sleeps, opts.dirs), ...opts.seam },
    },
    opts.firstRun === undefined ? {} : { firstRun: opts.firstRun },
  );
  return { ...r, desk };
}

const onDisk = (ws: Workspace, rel: string) =>
  new Uint8Array(readFileSync(join(ws.evidenceRoot, RUN_ID, rel)));

const noKeyRead = () => {
  expect(readKey).not.toHaveBeenCalled();
  expect(envKey).not.toHaveBeenCalled();
};

// ---------------------------------------------------------------------------
// Acceptance
// ---------------------------------------------------------------------------

describe("acceptance (#1224 triage gate 3)", () => {
  it("--live with no --secrets-file and no route refuses, as on main: exit 3 and the API route's message", async () => {
    const ws = workspace();
    const args = subArgs(ws).filter((a) => a !== "--model-route" && a !== "subscription");
    const r = await run(ws, args, { desktop: fakeDesktop().desktop });
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err).toBe(
      `myco plan run: --live needs --secrets-file <path>; the key is never read from env\n${PLAN_RUN_USAGE}`,
    );
    expect(existsSync(r.traceFile)).toBe(false);
    noKeyRead();
  });

  it("the subscription route runs both steps through the gate with no key: ALL_VERIFIED, labelled with its route and served model", async () => {
    const ws = workspace();
    const claude = fakeClaude(ok([...EDIT, ...LOG]));
    const { code, trace, err, seen, desk } = await subRun(ws, claude);
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(trace.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(trace.verified).toEqual(["title-note", "log-done"]);
    expect(seen.gate).toEqual(["title-note", "log-done"]);
    expect(onDisk(ws, FILE)).toEqual(DONE);
    expect(desk.actions).toHaveLength(5);
    // The sealed record (the run trace) names the route, the model it served, and what it measured.
    expect(trace.agent).toEqual({
      adapter: "real",
      kind: KIND,
      model: MODEL,
      mode: "live",
      route: SUBSCRIPTION_ROUTE,
      likeForLikeWithC1ApiArm: false,
      subscription: {
        requestedModel: MODEL,
        servedModels: [MODEL],
        apiKeySource: "none",
        calls: 7,
        transientRetries: 0,
        promptTokens: 7000,
        completionTokens: 140,
        halt: null,
      },
    });
    expect(trace.agent).not.toHaveProperty("spend");
    // The summary says the same, and that it is not like-for-like with the C1 API arm.
    expect(err).toBe(
      `myco plan run: ALL_VERIFIED (exit 0)\nmyco plan run: model route ${SUBSCRIPTION_ROUTE}, model ${MODEL}; not like-for-like with the C1 API arm\n`,
    );
    expect(comparableWithC1ApiArm(trace)).toEqual({
      comparable: false,
      reason: expect.stringContaining("not like-for-like"),
    });
    // Seven headless calls, each the transport's argv, each the planner route's prompt (#1434)
    // with the screenshot. This desktop reports no taken Save, so no turn carries a code.
    expect(claude.calls).toHaveLength(7);
    for (const [i, call] of claude.calls.entries()) {
      expect(call.command).toBe("claude");
      expect(call.args).toEqual(PLANNER_ARGV);
      const message = JSON.parse(call.stdin);
      const instruction = i < EDIT.length ? INSTRUCTION : LOG_INSTRUCTION;
      expect(message).toEqual({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: SHOT.data } },
            { type: "text", text: `${PLANNER_PROMPT}\nTask: ${instruction}` },
          ],
        },
      });
    }
    noKeyRead();
  });
});

// ---------------------------------------------------------------------------
// (a) Every new check fails closed
// ---------------------------------------------------------------------------

describe("the route flag fails closed (exit 3, nothing spawned, no key read, no trace)", () => {
  const refuses = async (
    ws: Workspace,
    args: string[],
    message: string | RegExp,
    live?: PlanRunLive,
  ) => {
    const claude = fakeClaude(ok([reply.done]));
    const r = await run(
      ws,
      args,
      live ?? { desktop: fakeDesktop().desktop, subscription: seam(claude) },
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    if (typeof message === "string")
      expect(r.err).toBe(`myco plan run: ${message}\n${PLAN_RUN_USAGE}`);
    else expect(r.err).toMatch(message);
    expect(r.seen.registered).toEqual([]);
    expect(existsSync(r.traceFile)).toBe(false);
    expect(claude.calls).toEqual([]);
    noKeyRead();
  };

  it.each([
    "api",
    "api-messages",
    "Subscription",
    "SUBSCRIPTION",
    "subscription ",
    " subscription",
    "[subscription]",
    '["subscription"]',
    "{}",
    "null",
    "subscription,api",
    SUBSCRIPTION_ROUTE,
  ])("an unknown, malformed or array-wrapped route value %j", async (value) => {
    const ws = workspace();
    const args = subArgs(ws).map((a) => (a === "subscription" ? value : a));
    await refuses(
      ws,
      args,
      "--model-route must be subscription; the API route is --live without --model-route",
    );
  });

  it("an empty route value", async () => {
    const ws = workspace();
    await refuses(
      ws,
      subArgs(ws).map((a) => (a === "subscription" ? "" : a)),
      "--model-route needs a value",
    );
  });

  it("the route flag twice", async () => {
    const ws = workspace();
    await refuses(ws, subArgs(ws, ["--model-route", "subscription"]), "--model-route given twice");
  });

  it("the route flag without --live: with --replay, with a scripted agent", async () => {
    const ws = workspace();
    const noLive = subArgs(ws).filter((a) => a !== "--live");
    await refuses(ws, noLive, "--model-route goes only with --live");
    await refuses(
      ws,
      ["--agent", `scripted:${join(ws.work, "script.json")}`, "--model-route", "subscription"],
      "--model-route goes only with --live",
    );
  });

  it("--secrets-file with the route: refused, and the planted secrets file is never read", async () => {
    const ws = workspace();
    await refuses(
      ws,
      subArgs(ws, ["--secrets-file", ws.secretsFile]),
      "--model-route subscription reads no key: --secrets-file is refused",
    );
  });

  it("--spend-cap-usd with the route", async () => {
    const ws = workspace();
    await refuses(
      ws,
      subArgs(ws, ["--spend-cap-usd", "1"]),
      "--model-route subscription meters no per-call spend: --spend-cap-usd is refused",
    );
  });

  it("a --model other than the transport's", async () => {
    const ws = workspace();
    await refuses(
      ws,
      subArgs(ws).map((a) => (a === MODEL ? "claude-opus-5-5" : a)),
      `--model-route subscription drives only the subscription transport's model: --model ${MODEL}`,
    );
  });

  it("no --policy-config, as the API route", async () => {
    const ws = workspace();
    const args = subArgs(ws).filter((a) => a !== "--policy-config" && a !== ws.policyFile);
    await refuses(ws, args, "--live needs --policy-config <file>; every live action is policed");
  });

  it("no subscription seam handed in: refused before any input file is read", async () => {
    const ws = workspace();
    rmSync(ws.planFile);
    await refuses(ws, subArgs(ws), SUBSCRIPTION_SPAWN_UNAVAILABLE, {
      desktop: fakeDesktop().desktop,
    });
  });

  it("no seam at all: the --live no-desktop refusal, as the API route", async () => {
    const ws = workspace();
    const r = await run(ws, subArgs(ws), undefined);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err).toContain("no desktop or guest connection was handed in");
    expect(existsSync(r.traceFile)).toBe(false);
    noKeyRead();
  });
});

// ---------------------------------------------------------------------------
// (c) Leak guard: no key is read, no key-named variable reaches the child
// ---------------------------------------------------------------------------

describe("no key: construction refuses on an API-path variable, and the child never carries one", () => {
  it.each(API_CREDENTIAL_NAMES)(
    "%s set in the parent environment refuses the route (exit 3) by name, before the plan is read: no spawn, no trace, no value quoted",
    async (name) => {
      const ws = workspace();
      // The plan file is gone: the refusal must come before it is read.
      rmSync(ws.planFile);
      const claude = fakeClaude(ok([reply.done]));
      const r = await subRun(ws, claude, { env: { ...CLEAN_ENV, [name]: DUMMY } });
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.err).toBe(
        `myco plan run: --model-route subscription refused: api-key-path-configured: API-path variable(s) configured: ${name} (names checked, values never read)\n${PLAN_RUN_USAGE}`,
      );
      expect(r.err).not.toContain(DUMMY);
      expect(existsSync(r.traceFile)).toBe(false);
      expect(r.seen.registered).toEqual([]);
      expect(r.seen.agent).toEqual([]);
      expect(claude.calls).toEqual([]);
      noKeyRead();
    },
  );

  it("the transport's own construction preflight refuses too (PlannerHalt), spawning nothing", () => {
    const claude = fakeClaude(ok([reply.done]));
    for (const name of API_CREDENTIAL_NAMES)
      expect(() =>
        openSubscriptionModel({
          spawn: claude.spawn,
          command: "claude",
          ...seamEnv({ ...CLEAN_ENV, [name]: DUMMY }),
          workdir: workdirs().workdir,
        }),
      ).toThrow(expect.objectContaining({ code: "api-key-path-configured" }));
    expect(claude.calls).toEqual([]);
  });

  it("the child gets only allowlisted names plus the output ceiling; no other value reaches its env or stdin", async () => {
    const ws = workspace();
    const claude = fakeClaude(ok([...EDIT, ...LOG]));
    const r = await subRun(ws, claude);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    for (const call of claude.calls) {
      expect(call.env).toEqual({
        HOME: CLEAN_ENV.HOME,
        PATH: CLEAN_ENV.PATH,
        LANG: CLEAN_ENV.LANG,
        ...PLANNER_FIXED_ENV,
      });
      for (const name of Object.keys(call.env))
        expect([...CHILD_ENV_ALLOWLIST, ...Object.keys(PLANNER_FIXED_ENV)]).toContain(name);
      expect(call.stdin).not.toContain(DUMMY);
      expect(call.stdin).not.toContain(CLEAN_ENV.MYCO_AGENT_TOKEN);
      expect(JSON.stringify(call.args)).not.toContain(DUMMY);
    }
    expect(r.out).not.toContain(DUMMY);
    expect(r.out).not.toContain(CLEAN_ENV.MYCO_AGENT_TOKEN);
    noKeyRead();
  });

  it("the shell entry with ANTHROPIC_API_KEY set: exit 3 at the preflight, and neither claude nor ssh ever ran", () => {
    const ws = workspace();
    const bin = join(ws.work, "bin");
    const marker = join(ws.work, "ran");
    put(bin, "ssh", `#!/bin/sh\necho ssh >> "${marker}"\nexit 99\n`);
    put(bin, "claude", `#!/bin/sh\necho claude >> "${marker}"\nexit 99\n`);
    spawnSync("chmod", ["755", join(bin, "ssh"), join(bin, "claude")]);
    const vm = join(ws.work, "vm");
    put(vm, "scripts/vssh", `#!/bin/sh\necho vssh >> "${marker}"\nexit 99\n`);
    put(vm, "ssh_config", "Host myco-win11\n");
    const traceFile = join(ws.out, "entry.json");
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(REPO, "scripts", "myco-plan.ts"),
        "run",
        "--plan",
        ws.planFile,
        "--evidence-root",
        ws.evidenceRoot,
        "--run",
        RUN_ID,
        ...subArgs(ws, ["--guest-vm", vm]),
        "--approve-all",
        "--trace",
        traceFile,
        "--first-run",
      ],
      {
        cwd: REPO,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          HOME: ws.work,
          ANTHROPIC_API_KEY: DUMMY,
        },
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(PLAN_RUN_EXIT.USAGE);
    expect(child.stderr).toBe(
      `myco plan run: --model-route subscription refused: api-key-path-configured: API-path variable(s) configured: ANTHROPIC_API_KEY (names checked, values never read)\n${PLAN_RUN_USAGE}`,
    );
    expect(child.stderr).not.toContain(DUMMY);
    expect(child.stdout).toBe("");
    expect(existsSync(traceFile)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Halts: harness faults, never agent outcomes (exit 11), and (d) the in-task retries
// ---------------------------------------------------------------------------

describe("route faults halt the run with their own code (HARNESS_HALT, 11), never an agent outcome", () => {
  const errorResult = (extra: Record<string, unknown> = {}, text = "") => ({
    stdout: stream(
      init(),
      result(text, { is_error: true, subtype: "error_during_execution", ...extra }),
    ),
    code: 1,
  });
  const halts: [string, { stdout: string; stderr?: string; code?: number | null }, string][] = [
    [
      "API-key auth source",
      { stdout: stream(init({ apiKeySource: "ANTHROPIC_API_KEY" }), result(reply.done)) },
      "planner-api-key-path",
    ],
    [
      "apiKeyHelper auth source",
      { stdout: stream(init({ apiKeySource: "apiKeyHelper" }), result(reply.done)) },
      "planner-api-key-path",
    ],
    ["no init event", { stdout: stream(result(reply.done)) }, "planner-auth-source-unknown"],
    [
      "another model",
      { stdout: stream(init({ model: "claude-opus-5-5" }), result(reply.done)) },
      "planner-model-mismatch",
    ],
    ["auth 401", errorResult({ api_error_status: 401 }), "planner-auth"],
    ["billing 402", errorResult({ api_error_status: 402 }), "planner-billing"],
    [
      "usage quota",
      errorResult({}, "Claude usage limit reached. Your limit will reset at 3pm"),
      "planner-usage-limit",
    ],
    [
      "usage quota as a clean undecided reply",
      { stdout: stream(init(), result("5-hour limit reached ∙ resets 3pm")) },
      "planner-usage-limit",
    ],
    [
      "an unclassified error result",
      { ...errorResult({}), stderr: "something odd" },
      "planner-error-result",
    ],
    ["unparseable output", { stdout: "not json at all" }, "planner-transport-error"],
  ];

  it.each(halts)(
    "%s: exit 11, no outcome, the step never reaches the gate, no further call",
    async (_l, bad, code) => {
      const ws = workspace();
      // The title step completes; the log step's first call faults.
      const claude = fakeClaude([...ok(EDIT), bad, ...ok(LOG)]);
      const r = await subRun(ws, claude);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
      expect(r.trace.outcome).toBeNull();
      expect(r.trace.refusal).toEqual({
        stage: "model-route",
        code,
        stepId: "log-done",
        detail: expect.any(String),
      });
      expect(r.trace.verified).toEqual(["title-note"]);
      expect(r.trace.rounds).toHaveLength(1);
      expect(r.seen.gate).toEqual(["title-note"]);
      expect(r.trace.agent.subscription.halt).toEqual({ code, detail: expect.any(String) });
      expect(claude.calls).toHaveLength(EDIT.length + 1);
      expect(r.out).not.toContain(DUMMY);
      noKeyRead();
    },
  );

  it("a transient 529 is retried on the same turn with backoff, counted, and the run goes on", async () => {
    const ws = workspace();
    const transient = errorResult({ api_error_status: 529 });
    const claude = fakeClaude([transient, transient, ...ok([...EDIT, ...LOG])]);
    const sleeps: number[] = [];
    const r = await subRun(ws, claude, { sleeps });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(sleeps).toEqual(TRANSIENT_BACKOFF_MS.slice(0, 2));
    expect(r.trace.agent.subscription).toMatchObject({ calls: 9, transientRetries: 2, halt: null });
    // The retried turn re-sent the same input: the first three stdins are identical.
    expect(new Set(claude.calls.slice(0, 3).map((c) => c.stdin)).size).toBe(1);
    // No turn of the step budget was spent on the retries: five actions, as without them.
    expect(r.desk.actions).toHaveLength(5);
  });

  it("transient limits that outlast the retries halt planner-rate-limit (exit 11)", async () => {
    const ws = workspace();
    const claude = fakeClaude([
      { stdout: "", stderr: "API Error: 429 Too Many Requests", code: 1 },
    ]);
    const sleeps: number[] = [];
    const r = await subRun(ws, claude, { sleeps });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.refusal).toMatchObject({
      stage: "model-route",
      code: "planner-rate-limit",
      stepId: "title-note",
    });
    expect(sleeps).toEqual(TRANSIENT_BACKOFF_MS);
    expect(claude.calls).toHaveLength(MAX_TRANSIENT_RETRIES + 1);
    expect(r.trace.agent.subscription).toMatchObject({ transientRetries: MAX_TRANSIENT_RETRIES });
    expect(r.seen.gate).toEqual([]);
  });

  it("a call past its deadline halts planner-timeout and is killed", async () => {
    const claude = fakeClaude([{ stdout: "", hang: true }]);
    const sub = openSubscriptionModel({
      spawn: claude.spawn,
      command: "claude",
      ...seamEnv(CLEAN_ENV),
      workdir: workdirs().workdir,
      callTimeoutMs: 5,
    });
    await expect(sub.model.act(INSTRUCTION, SHOT)).rejects.toMatchObject({
      code: "planner-timeout",
    });
    expect(claude.signals).toContain("SIGTERM");
    // Halted: the next turn makes no call.
    await expect(sub.model.act(INSTRUCTION, SHOT)).rejects.toMatchObject({
      code: "planner-timeout",
    });
    expect(claude.calls).toHaveLength(1);
  });

  it("an undecodable clean reply is the agent's turn: AGENT_FAILED (exit 8), not a halt", async () => {
    for (const text of [
      "I clicked it.",
      `{"claim":"done"}${" ".repeat(4096)}`,
      '{"tool":"drag"}',
    ]) {
      const ws = workspace();
      const claude = fakeClaude(ok([text]));
      const r = await subRun(ws, claude);
      expect(r.code, text.slice(0, 20)).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(r.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
      expect(r.trace.agent.subscription.halt).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// Round 2 (verifier B1, N1-N3, N5): every way a call can end without a decision
// ---------------------------------------------------------------------------

/** A partial reply, as a cut-off at the ceiling leaves it: JSON that never closes. */
const PARTIAL = `{"tool":"type_text","arguments":{"x":480,"y":120,"text":"${"a".repeat(3000)}`;
const usage = (output: unknown) => ({
  input_tokens: 1000,
  output_tokens: output,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});
const assistant = (stopReason: unknown) => ({
  type: "assistant",
  message: { role: "assistant", content: [], stop_reason: stopReason },
});

/**
 * The step's first call returns `bad`; expect a halt with `code` and nothing sealed as an outcome.
 * With `tokens`, the halted call's reported tokens must be in the run's record (#1319 F2).
 */
async function expectHalt(
  bad: { stdout: string; stderr?: string },
  code: string,
  tokens?: { readonly promptTokens: number; readonly completionTokens: number },
) {
  const ws = workspace();
  const claude = fakeClaude([bad, ...ok([...EDIT, ...LOG])]);
  const r = await subRun(ws, claude);
  expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
  expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
  expect(r.trace.outcome).toBeNull();
  expect(r.trace.refusal).toEqual({
    stage: "model-route",
    code,
    stepId: "title-note",
    detail: expect.any(String),
  });
  expect(r.trace.agent.subscription.halt).toEqual({ code, detail: expect.any(String) });
  expect(r.seen.gate).toEqual([]);
  expect(r.desk.actions).toEqual([]);
  expect(claude.calls).toHaveLength(1);
  if (tokens !== undefined) {
    expect(r.trace.agent.subscription.promptTokens).toBe(tokens.promptTokens);
    expect(r.trace.agent.subscription.completionTokens).toBe(tokens.completionTokens);
    expect(r.trace.agent.subscription.calls).toBe(1);
  }
  noKeyRead();
  return r;
}

/** The step's first call returns `reply`; the run goes on as the agent's turn. */
async function expectAgentTurn(reply: { stdout: string }) {
  const ws = workspace();
  const claude = fakeClaude([reply]);
  const r = await subRun(ws, claude);
  expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
  expect(r.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
  expect(r.trace.agent.subscription.halt).toBeNull();
  return r;
}

describe("B1: a reply cut off at the output ceiling halts (planner-output-truncated), never AGENT_FAILED", () => {
  it("P1, variant 1: partial JSON with output tokens at the ceiling and no stop reason", async () => {
    await expectHalt(
      { stdout: stream(init(), result(PARTIAL, { usage: usage(OUTPUT_CEILING) })) },
      "planner-output-truncated",
    );
  });

  it("P1, variant 2: stop_reason max_tokens on both the assistant and the result event", async () => {
    await expectHalt(
      {
        stdout: stream(
          init(),
          assistant("max_tokens"),
          result(PARTIAL, { usage: usage(OUTPUT_CEILING), stop_reason: "max_tokens" }),
        ),
      },
      "planner-output-truncated",
    );
  });

  it.each([
    ["the result event alone", stream(init(), result(PARTIAL, { stop_reason: "max_tokens" }))],
    ["an assistant event alone", stream(init(), assistant("max_tokens"), result(PARTIAL))],
    [
      "output tokens above the ceiling",
      stream(init(), result(PARTIAL, { usage: usage(OUTPUT_CEILING + 1) })),
    ],
  ])("max_tokens or the ceiling on %s: halt, with few reported tokens too", async (_l, stdout) => {
    await expectHalt({ stdout }, "planner-output-truncated");
  });

  it("just under the ceiling, ended end_turn, no decision: the agent's turn (AGENT_FAILED)", async () => {
    for (const stop of ["end_turn", "stop_sequence"])
      await expectAgentTurn({
        stdout: stream(
          init(),
          assistant(stop),
          result(PARTIAL, { usage: usage(OUTPUT_CEILING - 1), stop_reason: stop }),
        ),
      });
  });

  it("a reply that decodes to a decision is the agent's, even at the ceiling", async () => {
    const ws = workspace();
    const atCeiling = (text: string) => ({
      stdout: stream(init(), result(text, { usage: usage(OUTPUT_CEILING) })),
    });
    const claude = fakeClaude([...EDIT, ...LOG].map(atCeiling));
    const r = await subRun(ws, claude);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });
});

describe("round 3 B1: a reply flagged as cut off halts even when its text decodes to a decision (as src/baseline/planner.ts throws)", () => {
  // The step's first reply is a valid decision; only its end says it was cut off.
  const decided = reply.click;
  const failure = JSON.stringify({ claim: "failure" });

  // #1319 F1: a reply that decodes to a CLAIM is flagged the same way (mutant W5: a claim
  // returned before the cut-off check). For a claim, "no desktop action" checks nothing; the
  // halt, the null outcome and no gate check are what matter.
  const claims: readonly (readonly [string, string, string])[] = [
    ["done", reply.done, "done"],
    ["failure", failure, "failure"],
  ];
  const claimRows: [string, string, string, unknown][] = claims.flatMap(([name, text, claim]) => [
    [
      `claim ${name}: max_tokens on the result event`,
      text,
      stream(init(), result(text, { stop_reason: "max_tokens" })),
      claim,
    ],
    [
      `claim ${name}: max_tokens on an assistant event, the result ended end_turn`,
      text,
      stream(init(), assistant("max_tokens"), result(text, { stop_reason: "end_turn" })),
      claim,
    ],
    [
      `claim ${name}: 1025 output tokens, one above the ceiling`,
      text,
      stream(init(), result(text, { usage: usage(OUTPUT_CEILING + 1) })),
      claim,
    ],
    [
      `claim ${name}: 5000 output tokens with end_turn`,
      text,
      stream(init(), result(text, { usage: usage(5000), stop_reason: "end_turn" })),
      claim,
    ],
  ]) as [string, string, string, unknown][];

  it.each(claimRows)(
    "%s: exit 11 planner-output-truncated, no outcome, no gate check",
    async (_l, text, stdout, claim) => {
      // The reply really does decode to the claim: only the cut-off flag stops it.
      expect(subscriptionReplyDecision(text)).toBe(claim);
      const r = await expectHalt({ stdout }, "planner-output-truncated");
      expect(r.trace.verified).toEqual([]);
      expect(r.trace.rounds).toEqual([]);
    },
  );

  // #1319 F2 (mutant W13): a call that halts after a clean read adds the tokens it reported.
  it("Q1 cut-off halt records the halted call's tokens (1000 prompt, 1024 completion)", async () => {
    await expectHalt(
      {
        stdout: stream(
          init(),
          assistant("max_tokens"),
          result(decided, { usage: usage(OUTPUT_CEILING), stop_reason: "max_tokens" }),
        ),
      },
      "planner-output-truncated",
      { promptTokens: 1000, completionTokens: OUTPUT_CEILING },
    );
  });

  it("Q14 above-ceiling halt records the halted call's tokens (1000 prompt, 5000 completion)", async () => {
    await expectHalt(
      { stdout: stream(init(), result(decided, { usage: usage(5000) })) },
      "planner-output-truncated",
      { promptTokens: 1000, completionTokens: 5000 },
    );
  });

  it.each([
    [
      "Q1: max_tokens on the assistant and the result event, 1024 output tokens",
      stream(
        init(),
        assistant("max_tokens"),
        result(decided, { usage: usage(OUTPUT_CEILING), stop_reason: "max_tokens" }),
      ),
    ],
    [
      "max_tokens on the result event alone",
      stream(init(), result(decided, { stop_reason: "max_tokens" })),
    ],
    [
      "Q15: max_tokens on an assistant event alone, 20 output tokens",
      stream(init(), assistant("max_tokens"), result(decided, { usage: usage(20) })),
    ],
    [
      "max_tokens on an assistant event alone, the result ended end_turn",
      stream(init(), assistant("max_tokens"), result(decided, { stop_reason: "end_turn" })),
    ],
    [
      "1025 output tokens, one above the ceiling, no stop reason",
      stream(init(), result(decided, { usage: usage(OUTPUT_CEILING + 1) })),
    ],
    [
      "Q14: 5000 output tokens, no stop reason",
      stream(init(), result(decided, { usage: usage(5000) })),
    ],
    [
      "1025 output tokens with end_turn",
      stream(
        init(),
        result(decided, { usage: usage(OUTPUT_CEILING + 1), stop_reason: "end_turn" }),
      ),
    ],
    [
      "max_tokens with no usage",
      stream(init(), result(decided, { usage: undefined, stop_reason: "max_tokens" })),
    ],
  ])("%s: exit 11 planner-output-truncated, no outcome, no desktop action", async (_l, stdout) => {
    // The reply really does decode: only the cut-off flag stops it.
    expect(subscriptionReplyDecision(decided)).toEqual({
      tool: "click",
      arguments: { x: 480, y: 120 },
    });
    const r = await expectHalt({ stdout }, "planner-output-truncated");
    expect(r.trace.verified).toEqual([]);
    expect(r.trace.rounds).toEqual([]);
  });

  it("a cut-off decided reply on step 2 halts there; step 1's verified work stays", async () => {
    const ws = workspace();
    const cut = {
      stdout: stream(
        init(),
        assistant("max_tokens"),
        result(LOG[0] ?? reply.done, { stop_reason: "max_tokens" }),
      ),
    };
    const claude = fakeClaude([...ok(EDIT), cut, ...ok(LOG)]);
    const r = await subRun(ws, claude);
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toMatchObject({ code: "planner-output-truncated", stepId: "log-done" });
    expect(r.trace.verified).toEqual(["title-note"]);
    // Step 1's four actions only: the cut-off ctrl+s of step 2 was never executed.
    expect(r.desk.actions).toHaveLength(4);
    expect(claude.calls).toHaveLength(EDIT.length + 1);
  });

  it.each([
    ["pause_turn", "pause_turn"],
    ["an unknown stop reason (V23)", "tool_use"],
    ["an unknown string", "something_new"],
    // The reference compares stop_reason === "max_tokens"; a wrapped value is not it.
    ["array-wrapped max_tokens (not max_tokens, as in the reference)", ["max_tokens"]],
    ["end_turn", "end_turn"],
    ["stop_sequence", "stop_sequence"],
  ])(
    "a decided reply ended %s stays the agent's decision: ALL_VERIFIED, no halt",
    async (_l, stop) => {
      const ws = workspace();
      const claude = fakeClaude(
        [...EDIT, ...LOG].map((t) => ({
          stdout: stream(init(), assistant(stop), result(t, { stop_reason: stop })),
        })),
      );
      const r = await subRun(ws, claude);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(r.trace.agent.subscription.halt).toBeNull();
      expect(r.desk.actions).toHaveLength(5);
    },
  );

  it("a decided reply at exactly the ceiling ended end_turn stays the agent's (not flagged)", async () => {
    const ws = workspace();
    const claude = fakeClaude(
      [...EDIT, ...LOG].map((t) => ({
        stdout: stream(
          init(),
          assistant("end_turn"),
          result(t, { usage: usage(OUTPUT_CEILING), stop_reason: "end_turn" }),
        ),
      })),
    );
    const r = await subRun(ws, claude);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.agent.subscription.halt).toBeNull();
  });

  it("the ceiling is the reference planner's: OUTPUT_CEILING is MAX_OUTPUT, 1024", () => {
    expect(OUTPUT_CEILING).toBe(MAX_OUTPUT);
    expect(OUTPUT_CEILING).toBe(1024);
  });
});

describe("round 3 B2: a spawn failure halts planner-spawn-failed (a harness fault, never AGENT_FAILED)", () => {
  it("a seam whose spawn throws: exit 11, no outcome, no desktop action, every working directory removed", async () => {
    const ws = workspace();
    const claude = fakeClaude(ok([...EDIT, ...LOG]));
    const dirs = workdirs();
    let spawns = 0;
    const r = await subRun(ws, claude, {
      dirs,
      seam: {
        spawn: () => {
          spawns += 1;
          throw new Error("spawn claude ENOENT");
        },
      },
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual({
      stage: "model-route",
      code: "planner-spawn-failed",
      stepId: "title-note",
      detail: expect.any(String),
    });
    expect(r.trace.agent.subscription.halt).toEqual({
      code: "planner-spawn-failed",
      detail: expect.any(String),
    });
    expect(r.desk.actions).toEqual([]);
    expect(r.seen.gate).toEqual([]);
    expect(spawns).toBe(1);
    expect(claude.calls).toEqual([]);
    expect(dirs.made).toHaveLength(1);
    expect(dirs.removed).toEqual(dirs.made);
    for (const dir of dirs.made) expect(existsSync(dir)).toBe(false);
    noKeyRead();
  });
});

describe("N5: a model refusal halts planner-refusal (as the API route's planner throws), whatever the reply decodes to", () => {
  it.each([
    [
      "on the result event, with a valid decision",
      stream(init(), result(reply.done, { stop_reason: "refusal" })),
    ],
    [
      "on an assistant event, with no decision",
      stream(init(), assistant("refusal"), result("I can't help with that.")),
    ],
  ])("%s", async (_l, stdout) => {
    await expectHalt({ stdout }, "planner-refusal");
  });

  // #1319 F2 (mutant W13): the refused call's reported tokens are in the run's record.
  it("a refusal halt records the refused call's tokens (1000 prompt, 20 completion)", async () => {
    await expectHalt(
      { stdout: stream(init(), result(reply.click, { stop_reason: "refusal" })) },
      "planner-refusal",
      { promptTokens: 1000, completionTokens: 20 },
    );
  });

  // #1319 round-3 N1 (mutant W14): refusal is checked before the cut-off, as in the reference
  // planner, so a reply that carries both halts planner-refusal.
  it.each([
    [
      "refusal on the result, max_tokens on an assistant event",
      stream(init(), assistant("max_tokens"), result(reply.click, { stop_reason: "refusal" })),
    ],
    [
      "refusal on an assistant event, max_tokens on the result, 5000 output tokens",
      stream(
        init(),
        assistant("refusal"),
        result(reply.done, { usage: usage(5000), stop_reason: "max_tokens" }),
      ),
    ],
  ])("both refusal and max_tokens (%s): planner-refusal", async (_l, stdout) => {
    await expectHalt({ stdout }, "planner-refusal");
  });
});

describe("#1319 F3: the output-token count is read on its own for the above-ceiling check", () => {
  const over = (siblings: Record<string, unknown>) => ({
    usage: { ...usage(5000), ...siblings },
  });

  it.each([
    ["input_tokens a string", over({ input_tokens: "1000" })],
    ["input_tokens missing", { usage: { output_tokens: 5000 } }],
    ["input_tokens null", over({ input_tokens: null })],
    ["a cache field a string", over({ cache_read_input_tokens: "0" })],
    ["a cache field fractional", over({ cache_creation_input_tokens: 0.5 })],
    ["1025 output tokens, input_tokens negative", { usage: { ...usage(1025), input_tokens: -1 } }],
  ])(
    "a decided reply above the ceiling with %s: planner-output-truncated, never executed",
    async (_l, extra) => {
      expect(subscriptionReplyDecision(reply.click)).toBeDefined();
      const r = await expectHalt(
        { stdout: stream(init(), result(reply.click, extra)) },
        "planner-output-truncated",
      );
      expect(r.trace.verified).toEqual([]);
    },
  );

  it("a claim above the ceiling with an unreadable sibling halts too", async () => {
    await expectHalt(
      { stdout: stream(init(), result(reply.done, over({ input_tokens: "x" }))) },
      "planner-output-truncated",
    );
  });

  it.each([
    ["output tokens a string", { usage: usage("5000") }],
    ["output tokens negative", { usage: usage(-5) }],
    ["usage array-wrapped", { usage: [usage(5000)] }],
    ["usage empty", { usage: {} }],
    ["usage null", { usage: null }],
    // #1322 round 2 C3 (mutants V2, V3, V4, V5): no other shape is unwrapped or coerced.
    ["usage a JSON string of a usage object", { usage: JSON.stringify(usage(5000)) }],
    ["usage a number", { usage: 5000 }],
    ["usage nested under usage", { usage: { usage: { output_tokens: 5000 } } }],
    ["output tokens array-wrapped", { usage: usage([5000]) }],
  ])(
    "a decided reply with no readable output count (%s) stays the agent's: the listed difference",
    async (_l, extra) => {
      const ws = workspace();
      const claude = fakeClaude(
        [...EDIT, ...LOG].map((t) => ({ stdout: stream(init(), result(t, extra)) })),
      );
      const r = await subRun(ws, claude);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(r.trace.agent.subscription.halt).toBeNull();
    },
  );

  // #1322 round 1 B4 (coordinator ruling): any number above the ceiling is a count above the
  // ceiling, as the API route's planner throws on each of these. `1e999` is written into the
  // stream as raw JSON text, which parses to Infinity (JSON.stringify would turn it into null).
  const RAW = 987654321;
  it.each([
    ["9007199254740992 (2^53, past the safe integers)", "9007199254740992"],
    ["1e21", "1e21"],
    ["1e999 (parses to Infinity)", "1e999"],
    ["1025.5 (fractional)", "1025.5"],
    // #1322 round 2 C1 (mutants V7a, V7b, V7c): a fraction between 1024 and 1025 is above.
    ["1024.5 (between 1024 and 1025)", "1024.5"],
    ["1024.0000001 (just above 1024)", "1024.0000001"],
    ["1024.4 (rounds down to 1024)", "1024.4"],
    // #1322 round 2 V26: finite counts far past 1e21 are still above the ceiling.
    ["1e22", "1e22"],
    ["1e300", "1e300"],
  ])(
    "a decided reply reporting %s output tokens halts planner-output-truncated, never executed",
    async (_l, raw) => {
      const stdout = stream(init(), result(reply.click, { usage: usage(RAW) })).replace(
        String(RAW),
        raw,
      );
      expect(stdout).toContain(`"output_tokens":${raw}`);
      const r = await expectHalt({ stdout }, "planner-output-truncated");
      expect(r.trace.verified).toEqual([]);
    },
  );

  it("the reader: a non-numeric, negative or NaN count is no count; any non-negative number is", () => {
    const at = (output: unknown) => [{ type: "result", usage: { output_tokens: output } }];
    expect(reportedOutputTokens(at(Number.NaN))).toBeUndefined();
    expect(reportedOutputTokens(at(-5))).toBeUndefined();
    expect(reportedOutputTokens(at("5000"))).toBeUndefined();
    expect(reportedOutputTokens(at(null))).toBeUndefined();
    expect(reportedOutputTokens(at(1025.5))).toBe(1025.5);
    expect(reportedOutputTokens(at(1e21))).toBe(1e21);
    expect(reportedOutputTokens(at(Number.POSITIVE_INFINITY))).toBe(Number.POSITIVE_INFINITY);
    expect(reportedOutputTokens(at(1024))).toBe(1024);
  });

  it("a NaN count is not JSON: the stream cannot be read, so the call halts and is never executed", async () => {
    const stdout = stream(init(), result(reply.click, { usage: usage(RAW) })).replace(
      String(RAW),
      "NaN",
    );
    const r = await expectHalt({ stdout }, "planner-transport-error");
    expect(r.trace.verified).toEqual([]);
  });

  // #1322 round 1 B2: a real result event carries a stop reason; the read holds with one.
  it.each([
    ["end_turn", "end_turn"],
    ["pause_turn", "pause_turn"],
  ])(
    "a decided reply above the ceiling with an unreadable sibling and stop_reason %s halts",
    async (_l, stop) => {
      const r = await expectHalt(
        {
          stdout: stream(
            init(),
            result(reply.click, { ...over({ input_tokens: "x" }), stop_reason: stop }),
          ),
        },
        "planner-output-truncated",
      );
      expect(r.trace.verified).toEqual([]);
    },
  );

  // #1322 round 1 B5: the recorded totals stay 0 / 0 when the full usage cannot be read.
  it("a halted above-ceiling call with an unreadable sibling records 0 prompt / 0 completion tokens", async () => {
    await expectHalt(
      { stdout: stream(init(), result(reply.click, over({ input_tokens: "x" }))) },
      "planner-output-truncated",
      { promptTokens: 0, completionTokens: 0 },
    );
  });

  // #1322 round 1 B1: only the last `result` event's own `usage` is read.
  it.each([
    [
      "two results: 20 readable, then 5000 with an unreadable sibling",
      () => [result(reply.click), result(reply.click, over({ input_tokens: "x" }))],
    ],
    [
      "a result of 5000 with an unreadable sibling, then a trailing non-result event",
      () => [
        result(reply.click, over({ input_tokens: "x" })),
        { type: "system", subtype: "status" },
      ],
    ],
  ])("%s: the last result's count halts planner-output-truncated", async (_l, events) => {
    const r = await expectHalt({ stdout: stream(init(), ...events()) }, "planner-output-truncated");
    expect(r.trace.verified).toEqual([]);
  });

  it.each<readonly [string, (t: string) => unknown[]]>([
    [
      "two results: 5000 with an unreadable sibling, then 20 with one",
      (t: string) => [
        result(t, over({ input_tokens: "x" })),
        result(t, { usage: { ...usage(20), input_tokens: "x" } }),
      ],
    ],
    // #1324 G5 (mutant X32): with three results, only the last result's usage is read.
    [
      "three results: 20, 5000 with an unreadable sibling, then 20",
      (t: string) => [result(t), result(t, over({ input_tokens: "x" })), result(t)],
    ],
    [
      "two results: 5000 with an unreadable sibling, then one with no usage",
      (t: string) => [result(t, over({ input_tokens: "x" })), result(t, { usage: undefined })],
    ],
    // #1322 round 2 C4 (mutant V1b): an unreadable count on the last result is not skipped.
    ...(
      [
        ['"5000" (a string)', "5000"],
        ["-5", -5],
        ["null", null],
      ] as const
    ).map(
      ([name, value]) =>
        [
          `two results: 5000 with an unreadable sibling, then output_tokens ${name}`,
          (t: string) => [
            result(t, over({ input_tokens: "x" })),
            result(t, { usage: usage(value) }),
          ],
        ] as const,
    ),
    [
      "usage only on an assistant event's message.usage",
      (t: string) => [
        { type: "assistant", message: { role: "assistant", content: [], usage: usage(5000) } },
        result(t, { usage: undefined }),
      ],
    ],
    [
      "usage only on result.message.usage",
      (t: string) => [result(t, { usage: undefined, message: { usage: usage(5000) } })],
    ],
  ])(
    "%s: no count above the ceiling in the last result's usage, so the decision is the agent's",
    async (_l, events) => {
      const ws = workspace();
      const claude = fakeClaude(
        [...EDIT, ...LOG].map((t) => ({ stdout: stream(init(), ...events(t)) })),
      );
      const r = await subRun(ws, claude);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(r.trace.agent.subscription.halt).toBeNull();
    },
  );

  // #1322 round 1 B3: exactly at the ceiling, read on its own, is not flagged.
  it("a decided reply at exactly 1024 output tokens with an unreadable sibling stays the agent's", async () => {
    const ws = workspace();
    const claude = fakeClaude(
      [...EDIT, ...LOG].map((t) => ({
        stdout: stream(init(), result(t, { usage: { ...usage(1024), input_tokens: "x" } })),
      })),
    );
    const r = await subRun(ws, claude);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.agent.subscription.halt).toBeNull();
    expect(r.trace.agent.subscription).toMatchObject({ promptTokens: 0, completionTokens: 0 });
  });

  it.each([
    ["usage empty", { usage: {} }],
    ["output tokens fractional", { usage: usage(20.5) }],
    ["input_tokens a string, 20 output tokens", { usage: { ...usage(20), input_tokens: "x" } }],
  ])(
    "an undecided reply with %s halts planner-output-unmeasured (fails closed)",
    async (_l, extra) => {
      await expectHalt(
        { stdout: stream(init(), result("I clicked it.", extra)) },
        "planner-output-unmeasured",
      );
    },
  );

  it("a decided reply under the ceiling with an unreadable sibling stays the agent's", async () => {
    const ws = workspace();
    const claude = fakeClaude(
      [...EDIT, ...LOG].map((t) => ({
        stdout: stream(init(), result(t, { usage: { ...usage(20), input_tokens: "x" } })),
      })),
    );
    const r = await subRun(ws, claude);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.agent.subscription.halt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #1322 round 3: the count read, end to end and as a matrix of explicit axes
// ---------------------------------------------------------------------------

/** A number written into a stream, then swapped for raw JSON text (`1e999`, `-0`, `1024.0`). */
const PLACEHOLDER = 987654321;
const withRaw = (stdout: string, raw: string) => {
  expect(stdout.split(String(PLACEHOLDER))).toHaveLength(2);
  return stdout.replace(String(PLACEHOLDER), raw);
};
/** A usage whose input_tokens cannot be read, beside `output`. */
const unreadable = (output: unknown) => ({ ...usage(output), input_tokens: "x" });

describe("#1322 round 2 C2, C5, C6, V9b: the count read beside cache counts, on a later call, with a refusal", () => {
  // C2 (mutants V8, V8b): the cache fields are prompt tokens, never output tokens.
  it.each([
    ["30000 read, 12000 created", 30000, 12000],
    ["5000 read", 5000, 0],
    ["5000 created", 0, 5000],
  ])(
    "decided replies with 20 output tokens and large cache counts (%s) are the agent's: ALL_VERIFIED, every prompt token recorded",
    async (_l, read, created) => {
      const ws = workspace();
      const cached = {
        input_tokens: 1000,
        output_tokens: 20,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: created,
      };
      const claude = fakeClaude(
        [...EDIT, ...LOG].map((t) => ({ stdout: stream(init(), result(t, { usage: cached })) })),
      );
      const r = await subRun(ws, claude);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(r.trace.agent.subscription.halt).toBeNull();
      expect(r.desk.actions).toHaveLength(5);
      expect(r.trace.agent.subscription).toMatchObject({
        calls: 7,
        promptTokens: 7 * (1000 + read + created),
        completionTokens: 7 * 20,
      });
    },
  );

  it.each([
    ["a cache_creation count", { input_tokens: 1000, cache_creation_input_tokens: 5000 }],
    ["a cache_read count", { input_tokens: 1000, cache_read_input_tokens: 5000 }],
    ["both cache counts", { cache_read_input_tokens: 30000, cache_creation_input_tokens: 12000 }],
  ])(
    "decided replies with %s and no output_tokens stay the agent's: ALL_VERIFIED, 0 / 0 recorded",
    async (_l, cached) => {
      const ws = workspace();
      const claude = fakeClaude(
        [...EDIT, ...LOG].map((t) => ({ stdout: stream(init(), result(t, { usage: cached })) })),
      );
      const r = await subRun(ws, claude);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(r.trace.agent.subscription.halt).toBeNull();
      expect(r.trace.agent.subscription).toMatchObject({ promptTokens: 0, completionTokens: 0 });
    },
  );

  // C5 (mutant V18): the count is read on every call of the run, not only the first.
  it.each([
    [
      "5000, clean usage",
      (t: string) => stream(init(), result(t, { usage: usage(5000) })),
      { promptTokens: 2000, completionTokens: 5020 },
    ],
    [
      "5000 with an unreadable sibling",
      (t: string) => stream(init(), result(t, { usage: unreadable(5000) })),
      { promptTokens: 1000, completionTokens: 20 },
    ],
    [
      "5000 with an unreadable sibling, ended end_turn",
      (t: string) =>
        stream(init(), result(t, { usage: unreadable(5000), stop_reason: "end_turn" })),
      { promptTokens: 1000, completionTokens: 20 },
    ],
    [
      "1024.5",
      (t: string) => withRaw(stream(init(), result(t, { usage: usage(PLACEHOLDER) })), "1024.5"),
      { promptTokens: 1000, completionTokens: 20 },
    ],
  ])(
    "a decided reply on the run's second call reporting %s halts on call 2: 1 action, no gate check",
    async (_l, second, tokens) => {
      const ws = workspace();
      const [first = reply.click, next = reply.done, ...rest] = EDIT;
      expect(subscriptionReplyDecision(next)).toBeDefined();
      const claude = fakeClaude([
        okReply(first),
        { stdout: second(next) },
        ...ok([...rest, ...LOG]),
      ]);
      const r = await subRun(ws, claude);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
      expect(r.trace.outcome).toBeNull();
      expect(r.trace.refusal).toEqual({
        stage: "model-route",
        code: "planner-output-truncated",
        stepId: "title-note",
        detail: expect.any(String),
      });
      expect(r.desk.actions).toEqual([
        { stepId: "title-note", action: subscriptionReplyDecision(first) },
      ]);
      expect(r.seen.gate).toEqual([]);
      expect(r.trace.verified).toEqual([]);
      expect(claude.calls).toHaveLength(2);
      expect(r.trace.agent.subscription).toMatchObject({ calls: 2, ...tokens });
    },
  );

  // C6 (mutants V10, V11): the refusal is checked first, and its tokens recorded as read.
  it.each([
    [
      "5000 with an unreadable sibling",
      stream(init(), result(reply.click, { usage: unreadable(5000), stop_reason: "refusal" })),
    ],
    [
      "1e999 with an unreadable sibling",
      withRaw(
        stream(
          init(),
          result(reply.click, { usage: unreadable(PLACEHOLDER), stop_reason: "refusal" }),
        ),
        "1e999",
      ),
    ],
    [
      "1025.5 with an unreadable sibling",
      withRaw(
        stream(
          init(),
          result(reply.click, { usage: unreadable(PLACEHOLDER), stop_reason: "refusal" }),
        ),
        "1025.5",
      ),
    ],
    [
      "1025.5, clean siblings",
      withRaw(
        stream(init(), result(reply.click, { usage: usage(PLACEHOLDER), stop_reason: "refusal" })),
        "1025.5",
      ),
    ],
  ])(
    "a refusal beside an above-ceiling count (%s) halts planner-refusal, 0 / 0 recorded",
    async (_l, stdout) => {
      await expectHalt({ stdout }, "planner-refusal", { promptTokens: 0, completionTokens: 0 });
    },
  );

  it.each([
    [
      "on the result event",
      stream(init(), result(reply.click, { usage: usage(5000), stop_reason: "refusal" })),
    ],
    [
      "on an assistant event",
      stream(init(), assistant("refusal"), result(reply.click, { usage: usage(5000) })),
    ],
  ])(
    "a refusal %s with a clean 5000 halts planner-refusal and records 1000 / 5000",
    async (_l, stdout) => {
      await expectHalt({ stdout }, "planner-refusal", {
        promptTokens: 1000,
        completionTokens: 5000,
      });
    },
  );

  // V9b: max_tokens halts whatever the readable count, 0 included.
  it.each([
    ["0, clean usage", usage(0), { promptTokens: 1000, completionTokens: 0 }],
    ["0 with an unreadable sibling", unreadable(0), { promptTokens: 0, completionTokens: 0 }],
    ["1, clean usage", usage(1), { promptTokens: 1000, completionTokens: 1 }],
  ])(
    "a decided reply ended max_tokens with output_tokens %s halts planner-output-truncated",
    async (_l, u, tokens) => {
      const r = await expectHalt(
        { stdout: stream(init(), result(reply.click, { usage: u, stop_reason: "max_tokens" })) },
        "planner-output-truncated",
        tokens,
      );
      expect(r.trace.verified).toEqual([]);
    },
  );
});

/*
 * The count read as a matrix. Each axis is written out below; every cell runs the route's model
 * (`openSubscriptionModel`, the fake CLI) and asserts the exact outcome: the halt code or the
 * returned decision, the number of calls, and the recorded prompt / completion tokens.
 *
 * The expected outcome of a cell follows the stated rules (CLAUDE.md section 6, the B4 ruling,
 * SUBSCRIPTION_ROUTE_DIFFERENCES), with each value's reading labelled by hand:
 *  1. stop_reason refusal halts planner-refusal; then max_tokens halts planner-output-truncated;
 *  2. a number above the ceiling as the last result's usage.output_tokens halts
 *     planner-output-truncated, whatever the siblings and the claim;
 *  3. a decided reply (an action, done, failure) is then the agent's decision;
 *  4. an undecided reply: a fully readable usage at or above the ceiling halts
 *     planner-output-truncated; no fully readable usage halts planner-output-unmeasured; a stop
 *     reason other than end_turn or stop_sequence halts planner-stop-reason-unknown; else the
 *     agent's turn;
 *  5. a call's tokens are recorded only when its last result's usage is fully readable (every
 *     field a non-negative safe integer): input plus both cache counts, and output.
 */

/** One value of `output_tokens`, as raw JSON text, and how the route must read it. */
interface CountValue {
  /** Raw JSON text; undefined means the key is missing. */
  readonly raw: string | undefined;
  /** "above": a number above the ceiling; "within": a number at or under it; "none": no count. */
  readonly count: "above" | "within" | "none";
  /** The count when the whole usage can be read (a non-negative safe integer), else absent. */
  readonly whole?: number;
}

const COUNT_VALUES: readonly CountValue[] = [
  { raw: "1025", count: "above", whole: 1025 },
  { raw: "5000", count: "above", whole: 5000 },
  { raw: "5000.0", count: "above", whole: 5000 },
  { raw: "1.025e3", count: "above", whole: 1025 },
  { raw: "9007199254740991", count: "above", whole: 9007199254740991 },
  { raw: "1024.0000001", count: "above" },
  { raw: "1024.4", count: "above" },
  { raw: "1024.5", count: "above" },
  { raw: "1024.9999", count: "above" },
  { raw: "1025.5", count: "above" },
  { raw: "9007199254740992", count: "above" },
  { raw: "9007199254740993", count: "above" },
  { raw: "1e21", count: "above" },
  { raw: "1e22", count: "above" },
  { raw: "1e300", count: "above" },
  { raw: "1.7976931348623157e308", count: "above" },
  { raw: "1e999", count: "above" },
  { raw: "0", count: "within", whole: 0 },
  { raw: "1", count: "within", whole: 1 },
  { raw: "20", count: "within", whole: 20 },
  { raw: "1023", count: "within", whole: 1023 },
  { raw: "1024", count: "within", whole: 1024 },
  { raw: "1024.0", count: "within", whole: 1024 },
  { raw: "1.024e3", count: "within", whole: 1024 },
  { raw: "-0", count: "within", whole: 0 },
  { raw: "1023.5", count: "within" },
  { raw: "1023.9999999", count: "within" },
  { raw: "0.5", count: "within" },
  { raw: "1e-7", count: "within" },
  { raw: "5e-324", count: "within" },
  { raw: "-1", count: "none" },
  { raw: "-5", count: "none" },
  { raw: "-5000", count: "none" },
  { raw: "-5000.5", count: "none" },
  { raw: "-1e999", count: "none" },
  { raw: '"5000"', count: "none" },
  { raw: '"20"', count: "none" },
  { raw: '""', count: "none" },
  { raw: '"1e999"', count: "none" },
  { raw: "null", count: "none" },
  { raw: "true", count: "none" },
  { raw: "false", count: "none" },
  { raw: "[5000]", count: "none" },
  { raw: "[]", count: "none" },
  { raw: '{"output_tokens":5000}', count: "none" },
  { raw: undefined, count: "none" },
];

/** Where the count sits. Only the last result event's own `usage.output_tokens` is read. */
const COUNT_PLACES = [
  "the only result's usage",
  "the last of two results (the first a clean 20)",
  "the last of three results (the first two clean 20)",
  "an earlier result (the last has no usage)",
  "an assistant event's message.usage",
  "result.message.usage",
  "usage nested under usage",
  "a sibling key (outputTokens)",
  "the result event's top level",
] as const;
type CountPlace = (typeof COUNT_PLACES)[number];
const PLACE_IS_READ: Record<CountPlace, boolean> = {
  "the only result's usage": true,
  "the last of two results (the first a clean 20)": true,
  "the last of three results (the first two clean 20)": true,
  "an earlier result (the last has no usage)": false,
  "an assistant event's message.usage": false,
  "result.message.usage": false,
  "usage nested under usage": false,
  "a sibling key (outputTokens)": false,
  "the result event's top level": false,
};

/** The other usage fields beside the count, and the prompt tokens they add when readable. */
const SIBLINGS = {
  clean: { fields: { input_tokens: 1000 }, prompt: 1000 },
  "large cache counts": {
    fields: {
      input_tokens: 1000,
      cache_read_input_tokens: 30000,
      cache_creation_input_tokens: 12000,
    },
    prompt: 43000,
  },
  // #1324 G1 (mutants X29, X30, X36): extra keys the real CLI emits on `usage`.
  "real CLI extra keys": {
    fields: {
      input_tokens: 1000,
      cache_read_input_tokens: 30000,
      cache_creation_input_tokens: 12000,
      service_tier: "standard",
      server_tool_use: { web_search_requests: 0 },
      cache_creation: { ephemeral_5m_input_tokens: 12000, ephemeral_1h_input_tokens: 0 },
      iterations: [],
    },
    prompt: 43000,
  },
  "input_tokens unreadable": { fields: { input_tokens: "x" }, prompt: undefined },
  "a cache count unreadable": {
    fields: { input_tokens: 1000, cache_creation_input_tokens: -1 },
    prompt: undefined,
  },
} as const;
type SiblingKind = keyof typeof SIBLINGS;
const SIBLING_KINDS = Object.keys(SIBLINGS) as SiblingKind[];

// #1324 G2 (mutants X13, X14, X16): include `stop_sequence` and an unknown stop reason (`tool_use`).
const STOP_REASONS = [
  undefined,
  "end_turn",
  "stop_sequence",
  "pause_turn",
  "tool_use",
  "max_tokens",
  "refusal",
] as const;
type StopReason = (typeof STOP_REASONS)[number];

// #1324 G3 (mutants X8, X9, X10, X24): include a reply that follows one transient retry.
const CALLS_OF_RUN = ["first", "later", "after one transient retry"] as const;
type CallOfRun = (typeof CALLS_OF_RUN)[number];

/**
 * The reply text and its hand-written expected decision: actions (#1324 G4: click, type_text,
 * press_key), the two claims, and prose that decodes to no decision (#1324 N2: oracle does not
 * call the route's own decoder).
 */
const CLAIMS = {
  click: { text: reply.click, decision: { tool: "click", arguments: { x: 480, y: 120 } } },
  type_text: {
    text: reply.type("Note"),
    decision: { tool: "type_text", arguments: { x: 480, y: 120, text: "Note" } },
  },
  press_key: {
    text: reply.key("ctrl+s"),
    decision: { tool: "press_key", arguments: { x: 480, y: 120, key: "ctrl+s" } },
  },
  done: { text: reply.done, decision: "done" },
  failure: { text: JSON.stringify({ claim: "failure" }), decision: "failure" },
  "no decision": { text: "I clicked it.", decision: undefined },
} as const;
type ClaimKind = keyof typeof CLAIMS;
const CLAIM_KINDS = Object.keys(CLAIMS) as ClaimKind[];

interface CountCell {
  readonly value: CountValue;
  readonly place: CountPlace;
  readonly siblings: SiblingKind;
  readonly stop: StopReason;
  readonly call: CallOfRun;
  readonly claim: ClaimKind;
}

/**
 * #1324 N2: when the count key is absent, "a sibling key (outputTokens)" produces the exact
 * same stream as "the only result's usage". Skip those duplicate cells.
 */
const isDuplicateMatrixCell = (place: CountPlace, value: CountValue) =>
  place === "a sibling key (outputTokens)" && value.raw === undefined;

/** The cell's stream: the count placed per its axis, written as raw JSON text. */
function cellStream(cell: CountCell): string {
  const text = CLAIMS[cell.claim].text;
  const stop = cell.stop === undefined ? {} : { stop_reason: cell.stop };
  const countKey = cell.place === "a sibling key (outputTokens)" ? "outputTokens" : "output_tokens";
  const u: Record<string, unknown> = { ...SIBLINGS[cell.siblings].fields };
  if (cell.value.raw !== undefined) u[countKey] = PLACEHOLDER;
  const events: unknown[] = (() => {
    switch (cell.place) {
      case "the only result's usage":
      case "a sibling key (outputTokens)":
        return [result(text, { usage: u, ...stop })];
      case "the last of two results (the first a clean 20)":
        return [result(text), result(text, { usage: u, ...stop })];
      case "the last of three results (the first two clean 20)":
        return [result(text), result(text), result(text, { usage: u, ...stop })];
      case "an earlier result (the last has no usage)":
        return [result(text, { usage: u }), result(text, { usage: undefined, ...stop })];
      case "an assistant event's message.usage":
        return [
          { type: "assistant", message: { role: "assistant", content: [], usage: u } },
          result(text, { usage: undefined, ...stop }),
        ];
      case "result.message.usage":
        return [result(text, { usage: undefined, message: { usage: u }, ...stop })];
      case "usage nested under usage":
        return [result(text, { usage: { usage: u }, ...stop })];
      case "the result event's top level":
        return [result(text, { usage: undefined, ...u, ...stop })];
    }
  })();
  const out = stream(init(), ...events);
  return cell.value.raw === undefined ? out : withRaw(out, cell.value.raw);
}

interface CellOutcome {
  /** The halt code, or null when the call returned. */
  readonly halt: string | null;
  /** The decision returned (an action, "done", "failure"), or undefined. */
  readonly decision: unknown;
  readonly calls: number;
  readonly transientRetries: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
}

/** The first call of a "later" cell: a clean click, 1000 prompt and 20 completion tokens. */
const FIRST_CALL = { promptTokens: 1000, completionTokens: 20 };

/** A transient 529 error result that triggers one in-task retry without spending a turn. */
const TRANSIENT_529 = {
  stdout: stream(
    init(),
    result("", { is_error: true, subtype: "error_during_execution", api_error_status: 529 }),
  ),
  code: 1,
};

/** What the stated rules say the cell must do (see the block comment above). */
function expectedCell(cell: CountCell): CellOutcome {
  const read = PLACE_IS_READ[cell.place];
  const prompt = SIBLINGS[cell.siblings].prompt;
  const whole = read && prompt !== undefined ? cell.value.whole : undefined;
  const before = cell.call === "later" ? FIRST_CALL : { promptTokens: 0, completionTokens: 0 };
  const decided = cell.claim !== "no decision";
  const halt = ((): string | null => {
    if (cell.stop === "refusal") return "planner-refusal";
    if (cell.stop === "max_tokens") return "planner-output-truncated";
    if (read && cell.value.count === "above") return "planner-output-truncated";
    if (decided) return null;
    if (whole !== undefined && whole >= OUTPUT_CEILING) return "planner-output-truncated";
    if (whole === undefined) return "planner-output-unmeasured";
    if (cell.stop !== undefined && cell.stop !== "end_turn" && cell.stop !== "stop_sequence")
      return "planner-stop-reason-unknown";
    return null;
  })();
  return {
    halt,
    decision: halt === null ? CLAIMS[cell.claim].decision : undefined,
    calls: cell.call === "first" ? 1 : 2,
    transientRetries: cell.call === "after one transient retry" ? 1 : 0,
    promptTokens: before.promptTokens + (whole === undefined ? 0 : (prompt ?? 0)),
    completionTokens: before.completionTokens + (whole ?? 0),
  };
}

/**
 * Run one call's stream through the route's model with the fake CLI (nothing else is faked); on
 * a "later" call, a clean click comes first; on "after one transient retry", a transient 529
 * error result comes first on the same turn.
 */
async function runStream(stdout: string, call: CallOfRun): Promise<CellOutcome> {
  const replies =
    call === "later"
      ? [okReply(reply.click), { stdout }]
      : call === "after one transient retry"
        ? [TRANSIENT_529, { stdout }]
        : [{ stdout }];
  const sleeps: number[] = [];
  const claude = fakeClaude(replies);
  const route = openSubscriptionModel({
    spawn: claude.spawn,
    command: "claude",
    ...seamEnv(CLEAN_ENV),
    workdir: { make: () => "/nonexistent/myco-plan-sub-cwd", remove: () => {} },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  if (call === "later") {
    const first = await route.model.act(INSTRUCTION, SHOT);
    expect(first.decision).toEqual(CLAIMS.click.decision);
  }
  let decision: unknown;
  try {
    decision = (await route.model.act(INSTRUCTION, SHOT)).decision;
  } catch (error) {
    if (route.halted() !== error) throw error;
  }
  const record = route.record();
  expect(sleeps).toEqual(call === "after one transient retry" ? [TRANSIENT_BACKOFF_MS[0]] : []);
  expect(claude.calls).toHaveLength(record.calls);
  return {
    halt: record.halt?.code ?? null,
    decision,
    calls: record.calls,
    transientRetries: record.transientRetries,
    promptTokens: record.promptTokens,
    completionTokens: record.completionTokens,
  };
}
const runCell = (cell: CountCell) => runStream(cellStream(cell), cell.call);

/** The cells whose outcome differs from the rules, labelled (empty when all hold). */
async function wrongCells<T>(
  cells: readonly T[],
  run: (cell: T) => Promise<CellOutcome>,
  want: (cell: T) => CellOutcome,
  label: (cell: T) => unknown,
) {
  const got = await Promise.all(cells.map(run));
  return cells.flatMap((cell, i) => {
    const expected = want(cell);
    const actual = got[i];
    const same =
      actual !== undefined &&
      JSON.stringify(actual) === JSON.stringify(expected) &&
      Object.is(actual.completionTokens, expected.completionTokens);
    return same ? [] : [{ cell: label(cell), want: expected, got: actual }];
  });
}

const stopName = (stop: StopReason) => stop ?? "no stop reason";

describe("#1322 round 3 + #1324: the count read, every cell of the axes asserts its exact outcome", () => {
  it("the axes, size, hand labels and uniqueness of the matrix", () => {
    expect({
      values: COUNT_VALUES.length,
      places: COUNT_PLACES.length,
      siblings: SIBLING_KINDS.length,
      stops: STOP_REASONS.length,
      calls: CALLS_OF_RUN.length,
      claims: CLAIM_KINDS.length,
    }).toEqual({ values: 46, places: 9, siblings: 5, stops: 7, calls: 3, claims: 6 });
    // Every value kind of the round-2 verdict's table 2 is on the value axis.
    const raws = COUNT_VALUES.map((v) => v.raw);
    for (const raw of ["1024.0000001", "1024.4", "1024.5", "1e22", "1e300", "1e999", "-0"])
      expect(raws).toContain(raw);
    // Each hand label agrees with how JSON parses the raw text.
    for (const v of COUNT_VALUES) {
      if (v.raw === undefined) continue;
      const parsed: unknown = JSON.parse(v.raw);
      if (v.count === "above")
        expect(typeof parsed === "number" && parsed > 1024, v.raw).toBe(true);
      if (v.count === "within")
        expect(typeof parsed === "number" && parsed >= 0 && parsed <= 1024, v.raw).toBe(true);
      const safe = typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0;
      expect(safe, v.raw).toBe(v.whole !== undefined);
      if (v.whole !== undefined) expect(parsed === v.whole, v.raw).toBe(true);
    }
    // Each hand-written claim decision agrees with the decoder (pinned against createPlanner below).
    for (const kind of CLAIM_KINDS)
      expect(subscriptionReplyDecision(CLAIMS[kind].text), kind).toEqual(CLAIMS[kind].decision);
    // #1324 N2: no two matrix cells build the same stream (checked across place × value × siblings × stop;
    // claim texts and call modes are each distinct).
    expect(new Set(CLAIM_KINDS.map((k) => CLAIMS[k].text)).size).toBe(CLAIM_KINDS.length);
    const streams = new Set<string>();
    let total = 0;
    for (const place of COUNT_PLACES)
      for (const value of COUNT_VALUES) {
        if (isDuplicateMatrixCell(place, value)) continue;
        for (const siblings of SIBLING_KINDS)
          for (const stop of STOP_REASONS) {
            total += 1;
            streams.add(
              cellStream({ value, place, siblings, stop, call: "first", claim: "click" }),
            );
          }
      }
    expect(total).toBe((8 * 46 + 45) * 5 * 7);
    expect(streams.size).toBe(total);
    // The matrix reaches every outcome the rules allow.
    const reached = new Set<string>();
    for (const value of COUNT_VALUES)
      for (const place of COUNT_PLACES) {
        if (isDuplicateMatrixCell(place, value)) continue;
        for (const siblings of SIBLING_KINDS)
          for (const stop of STOP_REASONS)
            for (const call of CALLS_OF_RUN)
              for (const claim of CLAIM_KINDS) {
                const want = expectedCell({ value, place, siblings, stop, call, claim });
                reached.add(
                  want.halt ?? (want.decision === undefined ? "no decision" : "decision"),
                );
              }
      }
    expect([...reached].sort()).toEqual([
      "decision",
      "no decision",
      "planner-output-truncated",
      "planner-output-unmeasured",
      "planner-refusal",
      "planner-stop-reason-unknown",
    ]);
  });

  it.each(
    COUNT_PLACES.flatMap((place) =>
      STOP_REASONS.flatMap((stop) =>
        CALLS_OF_RUN.map((call) => [place, stopName(stop), call, stop] as const),
      ),
    ),
  )(
    "count in %s, %s, %s call: every value, sibling kind and claim",
    async (place, _s, call, stop) => {
      const cells: CountCell[] = [];
      for (const value of COUNT_VALUES) {
        if (isDuplicateMatrixCell(place, value)) continue;
        for (const siblings of SIBLING_KINDS)
          for (const claim of CLAIM_KINDS)
            cells.push({ value, place, siblings, stop, call, claim });
      }
      const expectedValues = place === "a sibling key (outputTokens)" ? 45 : 46;
      expect(cells).toHaveLength(expectedValues * 5 * 6);
      const wrong = await wrongCells(cells, runCell, expectedCell, (cell) => ({
        ...cell,
        value: cell.value.raw ?? "(missing)",
        stop: stopName(cell.stop),
      }));
      expect(wrong).toEqual([]);
    },
  );

  // The `usage` value itself, each shape holding 5000 where it can: none is a readable count.
  const USAGE_SHAPES: readonly (readonly [string, unknown])[] = [
    ["absent", undefined],
    ["null", null],
    ["an empty array", []],
    ["array-wrapped", [usage(5000)]],
    ["a string", "5000"],
    ["a JSON string of a usage object", JSON.stringify(usage(5000))],
    ["a number", 5000],
    ["true", true],
    ["an empty object", {}],
    ["nested under usage", { usage: usage(5000) }],
    ["under modelUsage", { modelUsage: { [MODEL]: { outputTokens: 5000 } } }],
    ["camelCase outputTokens", { inputTokens: 1000, outputTokens: 5000 }],
  ];

  it("usage of each other shape is no count: every stop reason, call of the run and claim", async () => {
    const cells = USAGE_SHAPES.flatMap(([shape, value]) =>
      STOP_REASONS.flatMap((stop) =>
        CALLS_OF_RUN.flatMap((call) =>
          CLAIM_KINDS.map((claim) => ({ shape, value, stop, call, claim })),
        ),
      ),
    );
    expect(cells).toHaveLength(12 * 7 * 3 * 6);
    const wrong = await wrongCells(
      cells,
      (cell) => {
        const stop = cell.stop === undefined ? {} : { stop_reason: cell.stop };
        const text = CLAIMS[cell.claim].text;
        return runStream(stream(init(), result(text, { usage: cell.value, ...stop })), cell.call);
      },
      // The same outcome as a count that is missing from a readable place.
      (cell) =>
        expectedCell({
          value: { raw: undefined, count: "none" },
          place: "the only result's usage",
          siblings: "clean",
          stop: cell.stop,
          call: cell.call,
          claim: cell.claim,
        }),
      (cell) => ({
        shape: cell.shape,
        stop: stopName(cell.stop),
        call: cell.call,
        claim: cell.claim,
      }),
    );
    expect(wrong).toEqual([]);
  });
});

describe("#1324 N1: where a stop reason is read, and exact-case untrimmed matching", () => {
  const stopPlacements: readonly (readonly [string, (text: string, stop: string) => unknown[]])[] =
    [
      // X1: an assistant event after the result event is still scanned.
      [
        "an assistant event after the result",
        (text, stop) => [result(text, { stop_reason: "end_turn" }), assistant(stop)],
      ],
      // X2: earlier result events are scanned, not only the last result.
      [
        "the first of two result events (the second ended end_turn)",
        (text, stop) => [
          result(text, { stop_reason: stop }),
          result(text, { stop_reason: "end_turn" }),
        ],
      ],
      // X4: result.message.stop_reason is scanned.
      [
        "result.message.stop_reason",
        (text, stop) => [
          result(text, { message: { role: "assistant", content: [], stop_reason: stop } }),
        ],
      ],
      // X5: an assistant event's top-level stop_reason is scanned.
      [
        "an assistant event's top-level stop_reason",
        (text, stop) => [
          { type: "assistant", stop_reason: stop, message: { role: "assistant", content: [] } },
          result(text, { stop_reason: "end_turn" }),
        ],
      ],
    ];

  it.each(
    stopPlacements.flatMap(([where, events]) => [
      [where, "max_tokens", "planner-output-truncated", reply.click, events] as const,
      [where, "refusal", "planner-refusal", reply.click, events] as const,
      [where, "pause_turn", "planner-stop-reason-unknown", "I clicked it.", events] as const,
    ]),
  )(
    "%s carrying %s halts %s and records 1000 / 20 tokens",
    async (_where, stop, code, text, events) => {
      const r = await expectHalt({ stdout: stream(init(), ...events(text, stop)) }, code, {
        promptTokens: 1000,
        completionTokens: 20,
      });
      expect(r.trace.verified).toEqual([]);
    },
  );

  // X17: stop reasons are compared as given (no trim, no case-folding).
  it.each(["MAX_TOKENS", " max_tokens ", "REFUSAL", " refusal "])(
    "decided reply with non-canonical stop_reason %j is not folded or trimmed: ALL_VERIFIED",
    async (stop) => {
      const ws = workspace();
      const claude = fakeClaude(
        [...EDIT, ...LOG].map((t) => ({
          stdout: stream(init(), assistant(stop), result(t, { stop_reason: stop })),
        })),
      );
      const r = await subRun(ws, claude);
      expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(r.trace.agent.subscription.halt).toBeNull();
      expect(r.desk.actions).toHaveLength(5);
    },
  );

  it.each(["MAX_TOKENS", "END_TURN", " end_turn ", "STOP_SEQUENCE"])(
    "undecided reply with non-canonical stop_reason %j halts planner-stop-reason-unknown",
    async (stop) => {
      await expectHalt(
        { stdout: stream(init(), result("I clicked it.", { stop_reason: stop })) },
        "planner-stop-reason-unknown",
        { promptTokens: 1000, completionTokens: 20 },
      );
    },
  );

  it("a stop_reason on a non-result, non-assistant event is ignored: ALL_VERIFIED", async () => {
    const ws = workspace();
    const claude = fakeClaude(
      [...EDIT, ...LOG].map((t) => ({
        stdout: stream(
          init(),
          { type: "system", subtype: "status", stop_reason: "max_tokens" },
          result(t, { stop_reason: "end_turn" }),
        ),
      })),
    );
    const r = await subRun(ws, claude);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.agent.subscription.halt).toBeNull();
  });

  it("a null stop_reason on an undecided reply under the ceiling is ignored: AGENT_FAILED", async () => {
    await expectAgentTurn({
      stdout: stream(init(), assistant(null), result("I clicked it.", { stop_reason: null })),
    });
  });
});

describe("an undecided reply whose end cannot be read halts (fails closed)", () => {
  it.each([
    ["no usage", { usage: undefined }],
    ["usage null", { usage: null }],
    ["usage array-wrapped", { usage: [usage(20)] }],
    ["output tokens a string", { usage: usage("20") }],
  ])("%s: planner-output-unmeasured", async (_l, extra) => {
    await expectHalt(
      { stdout: stream(init(), result("I clicked it.", extra)) },
      "planner-output-unmeasured",
    );
  });

  it.each([
    ["pause_turn", "pause_turn"],
    ["tool_use", "tool_use"],
    ["array-wrapped max_tokens", ["max_tokens"]],
    ["a number", 5],
    ["an empty string", ""],
  ])("stop reason %s: planner-stop-reason-unknown", async (_l, stop) => {
    await expectHalt(
      { stdout: stream(init(), result("I clicked it.", { stop_reason: stop })) },
      "planner-stop-reason-unknown",
    );
  });

  it("a decided reply with no usage is still the agent's decision", async () => {
    const ws = workspace();
    const claude = fakeClaude(
      [...EDIT, ...LOG].map((t) => ({ stdout: stream(init(), result(t, { usage: undefined })) })),
    );
    const r = await subRun(ws, claude);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace.agent.subscription).toMatchObject({ promptTokens: 0, completionTokens: 0 });
  });
});

describe("N2: the catch-all fault, the decoder the quota rule asks, the served model", () => {
  it("an unexpected failure (the call's working directory cannot be made) halts planner-fault-unknown", async () => {
    const ws = workspace();
    const claude = fakeClaude(ok([...EDIT, ...LOG]));
    const r = await subRun(ws, claude, {
      seam: {
        workdir: {
          make: () => {
            throw new Error("ENOSPC");
          },
          remove: () => {},
        },
      },
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toMatchObject({ stage: "model-route", code: "planner-fault-unknown" });
    expect(r.trace.agent.subscription.halt).toMatchObject({ code: "planner-fault-unknown" });
    expect(r.err).not.toContain("ENOSPC");
    expect(claude.calls).toEqual([]);
  });

  // #1224 c1-live-001-r2: the user message is built by the harness from the harness's own
  // screenshot, before any call. A throw there was uncaught and ended the step AGENT_FAILED;
  // it is a harness fault, so the run halts planner-input-unbuildable.
  it("a model input that cannot be built from the screenshot halts planner-input-unbuildable, no call made", async () => {
    const ws = workspace();
    const claude = fakeClaude(ok([...EDIT, ...LOG]));
    const desk = fakeDesktop();
    // A data field JSON cannot encode: building the stream-json message throws.
    const unencodable = { mimeType: "image/png", data: 1n } as unknown as Screenshot;
    const r = await run(ws, subArgs(ws), {
      desktop: (step) => ({ ...desk.desktop(step), screenshot: async () => unencodable }),
      subscription: seam(claude),
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toMatchObject({
      stage: "model-route",
      code: "planner-input-unbuildable",
      stepId: "title-note",
    });
    expect(r.trace.agent.subscription.halt).toMatchObject({ code: "planner-input-unbuildable" });
    expect(r.trace.agent.subscription.calls).toBe(0);
    expect(claude.calls).toEqual([]);
    expect(desk.actions).toEqual([]);
    expect(r.err).not.toContain("BigInt");
  });

  // The run c1-live-001-r2 case on this route: the desktop's first screenshot carries a guest
  // set-up fault. The route did not halt, so the run halts on the harness fault itself.
  it("a desktop harness fault (guest set-up) on this route: HARNESS_HALT with stage harness, 0 calls", async () => {
    const ws = workspace();
    const claude = fakeClaude(ok([...EDIT, ...LOG]));
    const desk = fakeDesktop();
    const r = await run(ws, subArgs(ws), {
      desktop: (step) => ({
        ...desk.desktop(step),
        screenshot: async () => {
          throw new PlanHarnessFault("guest-setup-uno");
        },
      }),
      subscription: seam(claude),
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toEqual({
      stage: HARNESS_FAULT_STAGE,
      code: "guest-setup-uno",
      stepId: "title-note",
      detail: HARNESS_FAULT_TEXT,
    });
    expect(r.trace.agent.subscription.halt).toBeNull();
    expect(r.trace.agent.subscription.calls).toBe(0);
    expect(claude.calls).toEqual([]);
  });

  it("the quota rule asks the C1 decoder, not the hcu+shell one: they disagree on a shell request", async () => {
    const shellRequest = JSON.stringify({ shell: "cat", path: "doc.csv" });
    // The two decoders disagree on this reply: hcu+shell decides, C1 does not.
    expect(parseHcuShellDecision(shellRequest)).toEqual({ shell: "cat", path: "doc.csv" });
    expect(subscriptionReplyDecision(shellRequest)).toBeUndefined();
    // So on this route it is a clean reply with no decision, and the quota text on stderr halts.
    await expectHalt(
      { stdout: stream(init(), result(shellRequest)), stderr: "5-hour limit reached ∙ resets 3pm" },
      "planner-usage-limit",
    );
  });

  it("servedModels comes from the init event: a model mismatch records the model the CLI ran", async () => {
    const r = await expectHalt(
      { stdout: stream(init({ model: "claude-opus-5-5" }), result(reply.click)) },
      "planner-model-mismatch",
    );
    expect(r.trace.agent.subscription.requestedModel).toBe(MODEL);
    expect(r.trace.agent.subscription.servedModels).toEqual(["claude-opus-5-5"]);
    expect(r.err).toContain("model claude-opus-5-5; not like-for-like with the C1 API arm");
  });

  it("a served model that is not a short id is never recorded", async () => {
    const r = await expectHalt(
      { stdout: stream(init({ model: "free text, with spaces" }), result(reply.click)) },
      "planner-model-mismatch",
    );
    expect(r.trace.agent.subscription.servedModels).toEqual([]);
  });
});

describe("N3: each call runs in its own fresh working directory, removed after the call", () => {
  /** A spawn that records each call's cwd and whether it existed then. */
  function cwdSpy(claude: ReturnType<typeof fakeClaude>) {
    const seen: { cwd: string; existed: boolean }[] = [];
    const spawn: SpawnFn = (command, args, options) => {
      const cwd = String(options.cwd);
      seen.push({ cwd, existed: existsSync(cwd) });
      return claude.spawn(command, args, options);
    };
    return { seen, spawn };
  }

  it("a full run: one directory per call, each removed, none left", async () => {
    const ws = workspace();
    const claude = fakeClaude(ok([...EDIT, ...LOG]));
    const spy = cwdSpy(claude);
    const dirs = workdirs();
    const r = await subRun(ws, claude, { dirs, seam: { spawn: spy.spawn } });
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(spy.seen.map((s) => s.cwd)).toEqual(dirs.made);
    expect(spy.seen.every((s) => s.existed)).toBe(true);
    expect(new Set(dirs.made).size).toBe(claude.calls.length);
    expect(dirs.removed).toEqual(dirs.made);
    for (const dir of dirs.made) expect(existsSync(dir)).toBe(false);
  });

  it("removed on a halt, on a transient retry and on a timeout too", async () => {
    const ws = workspace();
    const transient = {
      stdout: stream(
        init(),
        result("", { is_error: true, subtype: "error_during_execution", api_error_status: 529 }),
      ),
      code: 1,
    };
    const claude = fakeClaude([
      transient,
      { stdout: stream(init({ apiKeySource: "user" }), result(reply.done)) },
    ]);
    const dirs = workdirs();
    const r = await subRun(ws, claude, { dirs });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(dirs.made).toHaveLength(2);
    expect(dirs.removed).toEqual(dirs.made);

    const hang = fakeClaude([{ stdout: "", hang: true }]);
    const timed = workdirs();
    const sub = openSubscriptionModel({
      spawn: hang.spawn,
      command: "claude",
      ...seamEnv(CLEAN_ENV),
      workdir: timed.workdir,
      callTimeoutMs: 5,
    });
    await expect(sub.model.act(INSTRUCTION, SHOT)).rejects.toMatchObject({
      code: "planner-timeout",
    });
    expect(timed.removed).toEqual(timed.made);
    expect(timed.made).toHaveLength(1);
  });

  it("the shell's workdir makes an empty directory and removes it", () => {
    const { workdir } = shellSubscriptionSeam({ HOME: "/home/operator" });
    const dir = workdir.make();
    try {
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      workdir.remove(dir);
    }
    expect(existsSync(dir)).toBe(false);
  });
});

describe("N1: only names and allowlisted values cross into src/planner", () => {
  it("the shell's seam carries every name, but only the allowlisted values", () => {
    const env = { ...CLEAN_ENV, USER: "operator", TERM: "xterm", ANOTHER: DUMMY };
    const s = shellSubscriptionSeam(env);
    expect(s.envNames).toEqual(Object.keys(env));
    expect(s.childEnv).toEqual({
      HOME: env.HOME,
      PATH: env.PATH,
      LANG: env.LANG,
      USER: "operator",
      TERM: "xterm",
    });
    const carried = JSON.stringify({ envNames: s.envNames, childEnv: s.childEnv });
    expect(carried).not.toContain(DUMMY);
    expect(carried).not.toContain(CLEAN_ENV.MYCO_AGENT_TOKEN);
  });

  it.each([
    [
      "a non-allowlisted value",
      { childEnv: { HOME: "/h", MYCO_AGENT_TOKEN: "guest-token-dummy" } },
    ],
    ["a value whose name is not in envNames", { envNames: ["PATH"], childEnv: { HOME: "/h" } }],
    ["a non-string value", { childEnv: { HOME: 1 } }],
    ["an array-wrapped childEnv", { childEnv: [{ HOME: "/h" }] }],
    ["a null childEnv", { childEnv: null }],
    ["envNames not an array", { envNames: "HOME,PATH" }],
    ["a non-string name", { envNames: ["HOME", 7] }],
  ])("%s refuses the route (exit 3), nothing spawned, no trace", async (_l, bad) => {
    const ws = workspace();
    rmSync(ws.planFile);
    const claude = fakeClaude(ok([reply.done]));
    const r = await subRun(ws, claude, { seam: bad as unknown as Partial<SubscriptionSeam> });
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err).toBe(
      `myco plan run: --model-route subscription refused: the subscription seam passed an environment that is not names plus allowlisted values; nothing ran\n${PLAN_RUN_USAGE}`,
    );
    expect(r.err).not.toContain("guest-token-dummy");
    expect(existsSync(r.traceFile)).toBe(false);
    expect(claude.calls).toEqual([]);
    // Construction refuses the same way when called directly.
    expect(() =>
      openSubscriptionModel({
        spawn: claude.spawn,
        command: "claude",
        ...seamEnv(CLEAN_ENV),
        ...(bad as object),
        workdir: workdirs().workdir,
      }),
    ).toThrow(SubscriptionSeamRefused);
  });
});

// ---------------------------------------------------------------------------
// The decision contract, the model, the labels, the docs
// ---------------------------------------------------------------------------

describe("same decision contract and model as the API route", () => {
  it("the transport's model is the API route's model", () => {
    expect(HCU_PLANNER_MODEL).toBe(SONNET);
    expect(SUBSCRIPTION_MODEL).toBe(LIVE_MODEL);
  });

  it("a reply decodes exactly as createPlanner decodes it", async () => {
    const texts = [
      reply.done,
      JSON.stringify({ claim: "failure" }),
      reply.click,
      reply.type("Note"),
      reply.key("ctrl+s"),
      '{"claim":"done","extra":1}',
      '{"claim":"maybe"}',
      '{"tool":"click","arguments":{"x":-1,"y":0}}',
      '{"tool":"click","arguments":{"x":"1","y":0}}',
      '{"tool":"scroll","arguments":{"x":1,"y":0}}',
      "[]",
      '["{\\"claim\\":\\"done\\"}"]',
      "null",
      "",
      "not json",
      `  ${reply.done}  `,
      `${reply.click}${" ".repeat(4090)}`,
    ];
    for (const text of texts) {
      const request = (async (url: string | URL | Request) =>
        String(url).endsWith("/count_tokens")
          ? Response.json({ input_tokens: 1500 })
          : Response.json({
              content: [{ type: "text", text }],
              usage: { input_tokens: 1500, output_tokens: 100 },
              stop_reason: "end_turn",
            })) as typeof fetch;
      const api = await createPlanner(request, { ANTHROPIC_API_KEY: DUMMY }).act(INSTRUCTION, SHOT);
      expect(subscriptionReplyDecision(text), text.slice(0, 40)).toEqual(api.decision);
    }
  });
});

// ---------------------------------------------------------------------------
// #1311 A round 2 (B1): the subscription route with --events, and its exit 11
// ---------------------------------------------------------------------------

describe("#1311 A: the subscription route with --events; a halt stays HARNESS_HALT (11) and run-ended says so", () => {
  type Event = Record<string, unknown> & { seq: number; kind: string };

  /** The events file, each line whole JSON. */
  function readEvents(path: string): Event[] {
    if (!existsSync(path)) return [];
    const text = readFileSync(path, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    return text
      .slice(0, -1)
      .split("\n")
      .map((line) => JSON.parse(line) as Event);
  }
  const kindsOf = (events: readonly Event[]) =>
    events.map((e) => (e.stepId === undefined ? e.kind : `${e.kind}:${e.stepId}`));

  /** A subscription-route run with `--events <out>/events.jsonl`. */
  async function eventsRun(
    claude: ReturnType<typeof fakeClaude>,
    opts: { env?: Record<string, string | undefined>; firstRun?: boolean } = {},
  ) {
    const ws = workspace();
    const eventsFile = join(tempDir("myco-plan-sub-events-"), "events.jsonl");
    const r = await subRun(ws, claude, { ...opts, extra: ["--events", eventsFile] });
    return { ...r, ws, eventsFile, events: readEvents(eventsFile) };
  }

  /**
   * The events say what the trace says: seq from 0, every line this run's, each round's
   * `step-decided` equal to the trace round without its claim, and `run-ended` (last, once)
   * equal to the trace's exit, outcome, refusal and verified.
   */
  function expectEventsEqualTrace(events: readonly Event[], trace: Record<string, unknown>) {
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
    for (const e of events) expect(e.runId).toBe(RUN_ID);
    const decided = events
      .filter((e) => e.kind === "step-decided")
      .map(({ seq: _s, runId: _r, kind: _k, ...rest }) => rest);
    expect(decided).toEqual(
      (trace.rounds as Array<Record<string, unknown>>).map(({ claim: _c, ...rest }) => rest),
    );
    expect(events.filter((e) => e.kind === "run-ended")).toHaveLength(1);
    expect(events.at(-1)).toEqual({
      seq: events.length - 1,
      runId: RUN_ID,
      kind: "run-ended",
      exit: trace.exit,
      outcome: trace.outcome,
      refusal: trace.refusal,
      verified: trace.verified,
    });
    // The shared check every --events test uses (it also asserts run-started and its schema).
    expectRunEndedEqualsTrace(events as readonly RunEventLine[], trace as unknown as TraceEnd);
  }

  it("S1: the route runs ALL_VERIFIED with --events: every step is followed, and stdout and stderr equal the run without --events", async () => {
    const r = await eventsRun(fakeClaude(ok([...EDIT, ...LOG])));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(kindsOf(r.events)).toEqual([
      "run-started",
      "plan-approved",
      "step-started:title-note",
      "step-decided:title-note",
      "step-started:log-done",
      "step-decided:log-done",
      "run-ended",
    ]);
    expect(r.events[1]).toMatchObject({ steps: ["title-note", "log-done"] });
    expectEventsEqualTrace(r.events, r.trace);
    noKeyRead();

    const plain = await subRun(workspace(), fakeClaude(ok([...EDIT, ...LOG])));
    expect(plain.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.out).toBe(plain.out);
    expect(r.err).toBe(plain.err);
  });

  const secondStepHalts: [string, { stdout: string; stderr?: string; code?: number }, string][] = [
    [
      "auth 401",
      {
        stdout: stream(
          init(),
          result("", {
            is_error: true,
            subtype: "error_during_execution",
            api_error_status: 401,
          }),
        ),
        code: 1,
      },
      "planner-auth",
    ],
    [
      "billing 402",
      {
        stdout: stream(
          init(),
          result("", {
            is_error: true,
            subtype: "error_during_execution",
            api_error_status: 402,
          }),
        ),
        code: 1,
      },
      "planner-billing",
    ],
    [
      "usage quota",
      { stdout: stream(init(), result("5-hour limit reached ∙ resets 3pm")) },
      "planner-usage-limit",
    ],
    [
      "another model",
      { stdout: stream(init({ model: "claude-opus-5-5" }), result(reply.done)) },
      "planner-model-mismatch",
    ],
    ["unparseable output", { stdout: "not json at all" }, "planner-transport-error"],
  ];

  it.each(secondStepHalts)(
    "S2: %s on the second step: exit 11, never AGENT_FAILED; the halted step is started, never decided; run-ended equals the trace",
    async (_l, bad, code) => {
      const r = await eventsRun(fakeClaude([...ok(EDIT), bad, ...ok(LOG)]));
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.exit).toEqual({ code: 11, name: "HARNESS_HALT" });
      expect(r.trace.outcome).toBeNull();
      expect(r.trace.refusal).toEqual({
        stage: "model-route",
        code,
        stepId: "log-done",
        detail: expect.any(String),
      });
      expect(r.trace.verified).toEqual(["title-note"]);
      expect(r.trace.rounds).toHaveLength(1);
      expect(kindsOf(r.events)).toEqual([
        "run-started",
        "plan-approved",
        "step-started:title-note",
        "step-decided:title-note",
        "step-started:log-done",
        "run-ended",
      ]);
      expectEventsEqualTrace(r.events, r.trace);
      expect(r.events.at(-1)).toMatchObject({
        exit: { code: 11, name: "HARNESS_HALT" },
        outcome: null,
        refusal: { stage: "model-route", code, stepId: "log-done" },
      });
      noKeyRead();

      const plain = await subRun(workspace(), fakeClaude([...ok(EDIT), bad, ...ok(LOG)]));
      expect(plain.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.out).toBe(plain.out);
      expect(r.err).toBe(plain.err);
    },
  );

  it("S3: a halt on the first call (rate limit past the retries): exit 11, and run-ended equals the trace", async () => {
    const r = await eventsRun(
      fakeClaude([{ stdout: "", stderr: "API Error: 429 Too Many Requests", code: 1 }]),
    );
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toMatchObject({
      stage: "model-route",
      code: "planner-rate-limit",
      stepId: "title-note",
    });
    expect(kindsOf(r.events)).toEqual([
      "run-started",
      "plan-approved",
      "step-started:title-note",
      "run-ended",
    ]);
    expectEventsEqualTrace(r.events, r.trace);
    expect(r.events.at(-1)).toMatchObject({ exit: { code: 11, name: "HARNESS_HALT" } });
  });

  // S4 is refused at the arguments: `parseArgs` asks the route's preflight before any events
  // writer exists. The later refusal when the route opens (cli.ts, stage 4) is not reachable
  // through the CLI, since the same preflight has already passed by then.
  it("S4: an API-path variable named in the environment refuses the route at the arguments, before any events writer exists: exit 3, no events file, no trace", async () => {
    const claude = fakeClaude(ok([reply.done]));
    const r = await eventsRun(claude, { env: { ...CLEAN_ENV, ANTHROPIC_API_KEY: DUMMY } });
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err).toContain("--model-route subscription refused: api-key-path-configured");
    expect(existsSync(r.eventsFile)).toBe(false);
    expect(existsSync(r.traceFile)).toBe(false);
    expect(r.seen.agent).toEqual([]);
    expect(claude.calls).toEqual([]);
    noKeyRead();
  });

  it("S5: the call watchdog (180 s, SIGTERM to the child) halts planner-timeout: exit 11, and run-ended equals the trace", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const claude = fakeClaude([{ stdout: "", hang: true }]);
      let settled = false;
      const pending = eventsRun(claude).finally(() => {
        settled = true;
      });
      // Real turns of the event loop between steps of the fake clock, until the run ends.
      for (let i = 0; i < 1000 && !settled; i += 1) {
        await new Promise((done) => setImmediate(done));
        vi.advanceTimersByTime(10_000);
      }
      const r = await pending;
      expect(claude.signals).toContain("SIGTERM");
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.refusal).toMatchObject({
        stage: "model-route",
        code: "planner-timeout",
        stepId: "title-note",
      });
      expect(kindsOf(r.events)).toEqual([
        "run-started",
        "plan-approved",
        "step-started:title-note",
        "run-ended",
      ]);
      expectEventsEqualTrace(r.events, r.trace);
    } finally {
      vi.useRealTimers();
    }
  });

  it("S6: a refused seal (no --first-run on a fresh run directory) stops before the worker acts: run-started and run-ended only, equal to the trace", async () => {
    const claude = fakeClaude(ok([...EDIT, ...LOG]));
    const r = await eventsRun(claude, { firstRun: false });
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(r.trace.refusal).toMatchObject({ stage: "seal" });
    expect(kindsOf(r.events)).toEqual(["run-started", "run-ended"]);
    expectEventsEqualTrace(r.events, r.trace);
    expect(r.seen.agent).toEqual([]);
    expect(claude.calls).toEqual([]);
  });
});

describe("results are labelled with the model route; only the API route compares with the C1 API arm", () => {
  it("traceModelRoute and comparableWithC1ApiArm", () => {
    const api = { agent: { adapter: "real", mode: "live", spend: {} } };
    const sub = { agent: { adapter: "real", mode: "live", route: SUBSCRIPTION_ROUTE } };
    expect(traceModelRoute(api)).toBe("api-messages");
    expect(comparableWithC1ApiArm(api)).toEqual({ comparable: true });
    expect(traceModelRoute(sub)).toBe(SUBSCRIPTION_ROUTE);
    expect(comparableWithC1ApiArm(sub).comparable).toBe(false);
    for (const bad of [
      null,
      [],
      "live",
      {},
      { agent: [] },
      { agent: { mode: "replay" } },
      { agent: { mode: "live", route: "api-messages" } },
      { agent: { mode: "live", route: "x" } },
      { agent: { mode: "live", route: [SUBSCRIPTION_ROUTE] } },
      [{ agent: { mode: "live" } }],
    ]) {
      expect(comparableWithC1ApiArm(bad).comparable, JSON.stringify(bad)).toBe(false);
    }
  });

  it("a halted run is labelled too", async () => {
    const ws = workspace();
    const claude = fakeClaude([
      { stdout: stream(init({ apiKeySource: "user" }), result(reply.done)) },
    ]);
    const r = await subRun(ws, claude);
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.agent).toMatchObject({
      route: SUBSCRIPTION_ROUTE,
      likeForLikeWithC1ApiArm: false,
    });
    expect(r.trace.agent.subscription.servedModels).toEqual([]);
    expect(r.err).toContain(
      `model ${MODEL} (no call served); not like-for-like with the C1 API arm`,
    );
  });
});

describe("docs and the shell seam", () => {
  it("docs/planner/plan-run.md lists every difference from the API route, verbatim", () => {
    const doc = readFileSync(join(REPO, "docs", "planner", "plan-run.md"), "utf8");
    for (const item of SUBSCRIPTION_ROUTE_DIFFERENCES) expect(doc).toContain(item);
  });

  it("the shell's subscription seam reads no agent token and adds no token flag", () => {
    const text = readFileSync(join(REPO, "scripts", "myco-plan-subscription.ts"), "utf8");
    expect(text).not.toContain("--guest-token-file");
    expect(text).not.toMatch(/MYCO_AGENT_TOKEN|fromEnv|readSecretFromFile|resolveAnthropicKey/);
  });

  it("propose stays API-only: the route flag is refused there (exit 3, nothing spawned)", async () => {
    const ws = workspace();
    let err = "";
    const code = await planRunMain(
      [
        "propose",
        "--goal",
        "g",
        "--out",
        join(ws.out, "rec.json"),
        "--model",
        MODEL,
        "--model-route",
        "subscription",
      ],
      { out: () => {}, err: (t) => (err += t) },
    );
    expect(code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(err).toContain("myco plan propose:");
    expect(existsSync(join(ws.out, "rec.json"))).toBe(false);
    noKeyRead();
  });

  it("the trapped claude on PATH was never run", () => {
    expect(existsSync(claudeTrap.marker)).toBe(false);
  });
});
