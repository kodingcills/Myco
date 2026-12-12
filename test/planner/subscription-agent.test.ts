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
import { createPlanner, MAX_OUTPUT, PROMPT, SONNET } from "../../src/baseline/planner.ts";
import { readSecretFromFile, resolveAnthropicKey } from "../../src/baseline/secret-file.ts";
import {
  API_CREDENTIAL_NAMES,
  CHILD_ENV_ALLOWLIST,
  childEnv,
  type SpawnFn,
} from "../../src/pilot/claude-cli.ts";
import {
  PLAN_RUN_EXIT,
  PLAN_RUN_USAGE,
  type PlanRunHooks,
  type PlanRunLive,
  planRunMain,
  SUBSCRIPTION_SPAWN_UNAVAILABLE,
  type SubscriptionSeam,
} from "../../src/planner/cli.ts";
import { LIVE_MODEL } from "../../src/planner/live-agent.ts";
import type { DesktopEffect, PlanDesktop } from "../../src/planner/real-agent.ts";
import type { AgentStep } from "../../src/planner/run.ts";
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
async function run(ws: Workspace, agentArgs: readonly string[], live: PlanRunLive | undefined) {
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
    "--first-run",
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
  } = {},
) {
  const desk = fakeDesktop();
  const r = await run(ws, subArgs(ws, opts.extra), {
    desktop: desk.desktop,
    subscription: { ...seam(claude, opts.env, opts.sleeps, opts.dirs), ...opts.seam },
  });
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
    // Seven headless calls, each the transport's argv, each the C1 prompt with the screenshot.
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
            { type: "text", text: `${PROMPT}\nTask: ${instruction}` },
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

  it.each([
    [
      "two results: 5000 with an unreadable sibling, then 20 with one",
      (t: string) => [
        result(t, over({ input_tokens: "x" })),
        result(t, { usage: { ...usage(20), input_tokens: "x" } }),
      ],
    ],
    [
      "two results: 5000 with an unreadable sibling, then one with no usage",
      (t: string) => [result(t, over({ input_tokens: "x" })), result(t, { usage: undefined })],
    ],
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
