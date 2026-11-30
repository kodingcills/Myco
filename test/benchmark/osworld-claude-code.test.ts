/**
 * #954 items 1 and 2: the $0 headless Claude Code route for the OSWorld public path, its
 * `myco-osworld` action shim (Track I's design, #856 ruling 1 / PR #875), and the DONE gate's
 * persisted decisions. Fakes only: a fake `claude` (test/benchmark/fake_claude_code.py) that
 * talks MCP to the REAL shim over the REAL relay socket, a fake environment in the shape of
 * OSWorld's own loop, and a fake stdio gate server. No model, no network, no VM, no paid API.
 * test/benchmark/osworld_claude_code_check.py records; every assertion is here.
 *
 * Claims proved:
 *  - the adapter drives OSWorld's loop: each `computer` call is one OSWorld action in the stock
 *    agent's shape, handed to env.step; the reply carries the NEXT observation's screenshot;
 *    screenshots and refused calls cost no step; a turn without a tool call is DONE;
 *  - arm parity is unchanged: the same adapter in every arm, the same actions up to the first
 *    DONE; only the hook's DONE handling differs (WAIT plus its feedback, delivered to the same
 *    live session, codes only for the gate);
 *  - never the paid API: the claude process gets allowlisted, non-secret env names only;
 *    paid-route names in the parent are dropped, and a widened allowlist is refused;
 *  - harness faults are never agent outcomes: a session that exits, errors or times out raises,
 *    and the environment never receives DONE or FAIL for it;
 *  - the launch the adapter actually used passes the shared launch audit
 *    (src/integrity/osworld-shim.ts) and equals the TypeScript builder's, byte for byte;
 *  - every DONE decision is persisted in the run directory before it takes effect, in the
 *    plumbing check's gate-check shape, bound to one trial; an unrecordable decision ends the
 *    episode (harness fault); wrap_agent refuses an episode without a recorder.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DECISIONS_DIR,
  GATE_CHECK_SCHEMA,
  MODEL_ROUTE,
  MODEL_ROUTE_SCHEMA,
} from "../../src/benchmark/upstream/plumbing.ts";
import { mcpConfigJson } from "../../src/integrity/launch.ts";
import {
  auditOsworldRouteLaunch,
  MYCO_OSWORLD_RUN_ENV,
  MYCO_OSWORLD_STEP_BUDGET_ENV,
  OSWORLD_ROUTE,
  OSWORLD_ROUTE_SYSTEM_PROMPT,
  type OsworldRouteLaunch,
  osworldRouteLaunch,
  SHIM_SERVER_NAME,
  SHIM_TOOL_NAMES,
  SHIM_TOOLS,
} from "../../src/integrity/osworld-shim.ts";
import { GATE_CHECK_SCHEMA as PILOT_GATE_CHECK_SCHEMA } from "../../src/pilot/plumbing.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const ADAPTER = join(ROOT, "src/osworld-route");
const HOOK = join(ROOT, "src/gate-hooks/osworld");
const work = mkdtempSync(join(tmpdir(), "myco-claude-code-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

type Action = { action_type?: string; command?: string; name?: string; raw_response?: string };
type FakeEvent = {
  kind: string;
  argv?: string[];
  envNames?: string[];
  names?: string[];
  text?: string;
  tool?: string;
  isError?: boolean;
  content?: { text?: string; image?: string }[];
  config?: unknown;
};
type ArmRun = {
  error: [string, string] | null;
  envActions: Action[];
  evaluations: number;
  fake: FakeEvent[];
  decisionsFile: Record<string, unknown>[] | null;
  decisions: Record<string, unknown>[];
  gateCalls: Record<string, unknown>[] | null;
  episode: Record<string, unknown>[];
  launch: {
    argv: string[];
    mcpServers: OsworldRouteLaunch["plan"]["mcpServers"];
    mcpConfigPath: string;
    envNames: string[];
  };
  mcpJson: string;
  relayDirsLeft: string[];
};
// biome-ignore lint/suspicious/noExplicitAny: the report is the driver's JSON
let R: any;

beforeAll(() => {
  const done = spawnSync(
    "python3",
    ["-I", join(ROOT, "test/benchmark/osworld_claude_code_check.py"), ADAPTER, HOOK, work],
    { encoding: "utf8", timeout: 120_000 },
  );
  expect(done.status, done.stderr).toBe(0);
  R = JSON.parse(readFileSync(join(work, "report.json"), "utf8"));
}, 130_000);

const kinds = (r: ArmRun) => r.envActions.map((a) => a.command ?? a.action_type);
const CLICK = "pyautogui.click(100, 200)\n";
const TYPE = "pyautogui.typewrite('Title', interval=0.01)\n";
const SAVE = "pyautogui.hotkey('ctrl', 's')\n";
const TASK = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf";

describe("the $0 route drives OSWorld's own loop through the myco-osworld shim (#954 item 1)", () => {
  it("each computer call is one OSWorld action in the stock agent's shape; a turn without a tool call is DONE with the final message as the claim", () => {
    const r: ArmRun = R.arms["no-gate"];
    expect(r.error).toBeNull();
    expect(kinds(r)).toEqual([CLICK, TYPE, SAVE, "DONE"]);
    expect(r.envActions[0]).toEqual({ name: "computer", action_type: "tool_use", command: CLICK });
    expect(r.envActions.at(-1)).toEqual({
      action_type: "DONE",
      raw_response: "I made the title bold and saved.",
    });
    expect(r.evaluations).toBe(1);
  });

  it("answers each action with the NEXT observation's screenshot; a screenshot is the current one and costs no step; a refused call is a code and costs no step", () => {
    const results = (R.arms["no-gate"] as ArmRun).fake.filter((e) => e.kind === "result");
    expect(results.map((e) => [e.tool, e.isError, e.content])).toEqual([
      ["screenshot", false, [{ image: "screen-0" }]],
      ["computer", false, [{ text: "ok" }, { image: "screen-1" }]],
      ["computer", true, [{ text: "SHIM_ERROR COORDINATE_OFF_SCREEN" }]],
      ["computer", false, [{ text: "ok" }, { image: "screen-2" }]],
      ["computer", false, [{ text: "ok" }, { image: "screen-3" }]],
    ]);
  });

  it("the agent sees exactly the shim's two tools, from one server named myco-osworld", () => {
    for (const arm of ["no-gate", "gate-before-done", "self-check"]) {
      const tools = (R.arms[arm] as ArmRun).fake.find((e) => e.kind === "tools");
      expect(tools, arm).toMatchObject({
        server: "myco-osworld",
        names: ["screenshot", "computer"],
      });
    }
    expect(R.shim.tools).toEqual(["screenshot", "computer"]);
  });

  it("the shim counts the step budget itself: a delivered computer call is a step, a screenshot or a refused call is not, and past the budget a call is refused without reaching the desktop", () => {
    expect(R.budget.envActions.map((a: Action) => a.command ?? a.action_type)).toEqual([
      CLICK,
      CLICK,
      "DONE",
    ]);
    const results = (R.budget.fake as FakeEvent[]).filter((e) => e.kind === "result");
    expect(results.map((e) => e.content)).toEqual([
      [{ text: "ok" }, { image: "screen-1" }],
      [{ image: "screen-1" }],
      [{ text: "ok" }, { image: "screen-2" }],
      [{ text: "SHIM_ERROR STEP_BUDGET_EXHAUSTED" }],
    ]);
    expect(R.shim.overBudget).toEqual({
      content: [{ type: "text", text: "SHIM_ERROR STEP_BUDGET_EXHAUSTED" }],
      isError: true,
    });
    expect(R.shim.relayed).toEqual([
      ["computer", { action: "left_click", coordinate: [1, 1] }],
      ["computer", { action: "screenshot" }],
      ["screenshot", {}],
    ]);
    expect(R.shim.refusedNotCounted).toEqual([
      true,
      false,
      { content: [{ type: "text", text: "SHIM_ERROR STEP_BUDGET_EXHAUSTED" }], isError: true },
    ]);
  });

  it("the shim refuses to run unbound and answers every error with a code, never prose", () => {
    expect(R.shim.binding).toEqual({
      ok: ["/r.sock", "r", 3],
      noRun: null,
      zeroBudget: null,
      flagArg: null,
      noMcp: null,
    });
    expect(R.shim.unknown).toEqual({
      content: [{ type: "text", text: "SHIM_ERROR UNKNOWN_TOOL" }],
      isError: true,
    });
    expect(R.shim.relayDown.content).toEqual([
      { type: "text", text: "SHIM_ERROR RELAY_UNAVAILABLE" },
    ]);
    expect(R.shim.unknownMethod.error).toEqual({ code: -32601, message: "METHOD_NOT_FOUND" });
    expect(R.shim.notification).toBeNull();
  });

  it("maps every supported computer-use action to one pyautogui command and refuses the rest with codes", () => {
    expect(R.mapping).toEqual({
      left_click: { command: "pyautogui.click(10, 20)\n" },
      right_click: { command: "pyautogui.rightClick(10, 20)\n" },
      middle_click: { command: "pyautogui.middleClick(10, 20)\n" },
      double_click: { command: "pyautogui.doubleClick(10, 20)\n" },
      triple_click: { command: "pyautogui.tripleClick(10, 20)\n" },
      mouse_move: { command: "pyautogui.moveTo(1919, 1079)\n" },
      drag: {
        command: "pyautogui.moveTo(1, 2)\npyautogui.dragTo(3, 4, duration=0.5, button='left')\n",
      },
      type: { command: "pyautogui.typewrite('hello', interval=0.01)\n" },
      key_single: { command: "pyautogui.press('enter')\n" },
      key_combo: { command: "pyautogui.hotkey('ctrl', 'shift', 's')\n" },
      key_super: { command: "pyautogui.press('win')\n" },
      scroll_up: { command: "pyautogui.moveTo(5, 6)\npyautogui.scroll(4)\n" },
      scroll_down: { command: "pyautogui.moveTo(5, 6)\npyautogui.scroll(-3)\n" },
      scroll_left: { command: "pyautogui.moveTo(5, 6)\npyautogui.hscroll(-2)\n" },
      wait: { command: "WAIT" },
      off_screen_x: { refused: "COORDINATE_OFF_SCREEN" },
      off_screen_neg: { refused: "COORDINATE_OFF_SCREEN" },
      float_coord: { refused: "COORDINATE_INVALID" },
      bool_coord: { refused: "COORDINATE_INVALID" },
      no_coord: { refused: "COORDINATE_INVALID" },
      unknown_key: { refused: "KEY_UNKNOWN" },
      empty_text: { refused: "TEXT_INVALID" },
      long_text: { refused: "TEXT_INVALID" },
      bad_scroll: { refused: "SCROLL_DIRECTION_INVALID" },
      bad_amount: { refused: "SCROLL_AMOUNT_INVALID" },
      unsupported: { refused: "ACTION_UNSUPPORTED" },
      not_object: { refused: "BAD_ARGUMENTS" },
    });
  });

  it("no call can inject code into the guest: typed text enters only as one Python string literal, and key names only from the allowlist", () => {
    expect(R.injection).toEqual({
      statements: 1,
      func: "pyautogui.typewrite",
      literalRoundTrip: true,
    });
    expect(R.injectionKey).toBe("KEY_UNKNOWN");
  });
});

describe("arm parity is unchanged; only the hook's DONE handling differs (#954 item 1)", () => {
  it("every arm runs the same adapter and hands env.step the same actions up to the first DONE", () => {
    const prefix = [CLICK, TYPE, SAVE];
    for (const arm of ["no-gate", "gate-before-done", "self-check"]) {
      const r: ArmRun = R.arms[arm];
      expect(r.error, arm).toBeNull();
      expect(kinds(r).slice(0, 3), arm).toEqual(prefix);
      expect(r.fake.filter((e) => e.kind === "user")[0]?.text, arm).toBe(
        "Make the title of slide 1 bold and save the presentation.",
      );
    }
    expect(kinds(R.arms["gate-before-done"])).toEqual([...prefix, "WAIT", CLICK, "DONE"]);
    expect(kinds(R.arms["self-check"])).toEqual([...prefix, "WAIT", CLICK, "DONE"]);
  });

  it("the gate arm: the refused DONE's feedback reaches the SAME live session as its next user message, codes only (never the gate's prose or corrections)", () => {
    const r: ArmRun = R.arms["gate-before-done"];
    const users = r.fake.filter((e) => e.kind === "user").map((e) => e.text);
    expect(users).toEqual([
      "Make the title of slide 1 bold and save the presentation.",
      R.feedbackText,
    ]);
    expect(R.feedbackText).toContain("codes ORACLE_FAIL, TARGET_MISMATCH");
    expect(JSON.stringify(r.fake)).not.toMatch(/PROSE|SECRET CORRECTION|expected 42/);
    // One process: one start and one MCP handshake for the whole episode.
    expect(r.fake.filter((e) => e.kind === "start")).toHaveLength(1);
    expect(r.fake.filter((e) => e.kind === "tools")).toHaveLength(1);
    expect(r.gateCalls).toEqual([
      { taskId: TASK, runId: "plumb-gate-before-done", claim: "I made the title bold and saved." },
      { taskId: TASK, runId: "plumb-gate-before-done", claim: "Checked again; done." },
    ]);
  });

  it("the self-check arm: the re-verify message reaches the same session; the model's next DONE goes through", () => {
    const r: ArmRun = R.arms["self-check"];
    const users = r.fake.filter((e) => e.kind === "user").map((e) => e.text);
    expect(users[1]).toBe(R.reverifyText);
    expect(users[1]).toContain("DUMP_UNAVAILABLE");
    expect(r.envActions.at(-1)?.action_type).toBe("DONE");
  });
});

describe("never the paid API (#954 item 1)", () => {
  it("the claude process gets allowlisted, non-secret env names only; paid-route names in the parent never reach it", () => {
    expect(R.childEnv).toEqual(["HOME", "LANG", "PATH"]);
    for (const arm of ["no-gate", "gate-before-done", "self-check"]) {
      const start = (R.arms[arm] as ArmRun).fake.find((e) => e.kind === "start");
      const names = start?.envNames ?? [];
      for (const n of names)
        expect(["HOME", "LANG", "PATH", "LC_CTYPE", "PWD", "SHLVL", "_"]).toContain(n);
      expect(names).not.toEqual(expect.arrayContaining(["ANTHROPIC_API_KEY"]));
      expect((R.arms[arm] as ArmRun).launch.envNames).toEqual(["HOME", "LANG", "PATH"]);
    }
    expect(R.paidRouteEnv).toEqual(
      expect.arrayContaining([
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
      ]),
    );
    for (const k of R.paidRouteEnv) expect(R.childEnvKeys).not.toContain(k);
  });

  it("a widened allowlist that would pass a paid-route name is refused before any launch", () => {
    expect(R.widenedAllowlist).toBe("PAID_API_ROUTE_REFUSED");
  });

  it("no key or paid-route name appears in the launch the adapter recorded", () => {
    for (const arm of ["no-gate", "gate-before-done"]) {
      const text = JSON.stringify((R.arms[arm] as ArmRun).launch) + (R.arms[arm] as ArmRun).mcpJson;
      expect(text).not.toMatch(/ANTHROPIC|BEDROCK|VERTEX|dummy-not-a-key/);
    }
  });
});

describe("harness faults are never agent outcomes (#954 item 1)", () => {
  it.each([
    ["exited", "CLAUDE_EXITED"],
    ["errorResult", "CLAUDE_TURN_ERROR"],
    ["timeout", "TURN_TIMEOUT"],
    ["gateExited", "CLAUDE_EXITED"],
  ])(
    "a session that %s raises %s; env.step never receives DONE or FAIL, nothing is evaluated, nothing is decided",
    (name, code) => {
      const r: ArmRun = R.faults[name];
      expect(r.error).toEqual(["HarnessFault", code]);
      expect(kinds(r)).toEqual([CLICK]);
      expect(r.evaluations).toBe(0);
      expect(r.decisionsFile).toBeNull();
      expect(r.episode.at(-1)).toMatchObject({ event: "harness-fault", code });
      expect(r.relayDirsLeft).toEqual([]);
    },
  );

  it("a relayed call that names another trial's run id is answered with a code and never reaches the desktop", () => {
    const r: ArmRun = R.wrongRun;
    expect(r.error).toBeNull();
    expect(kinds(r)).toEqual(["DONE"]);
    const results = r.fake.filter((e) => e.kind === "result");
    expect(results.map((e) => e.content)).toEqual([
      [{ text: "SHIM_ERROR RELAY_REQUEST_INVALID" }],
      [{ text: "SHIM_ERROR RELAY_REQUEST_INVALID" }],
    ]);
  });

  it("an adapter not bound to a trial by the hook refuses to predict", () => {
    expect(R.unboundPredict).toBe("TRIAL_NOT_BOUND");
  });
});

describe("the launch the adapter used is Track I's shim design and passes the shared audit (#954 item 1, #875)", () => {
  const launchOf = (
    rec: ArmRun["launch"],
    over: Partial<OsworldRouteLaunch> = {},
  ): OsworldRouteLaunch => ({
    route: OSWORLD_ROUTE,
    modelId: "claude-opus-5-5",
    stepBudget: 30,
    plan: { argv: rec.argv, mcpServers: rec.mcpServers, mcpConfigPath: rec.mcpConfigPath },
    ...over,
  });

  it("the shim contract is #875's: server myco-osworld, tools screenshot and computer, the two binding keys", () => {
    expect(SHIM_SERVER_NAME).toBe("myco-osworld");
    expect([...SHIM_TOOL_NAMES]).toEqual(["screenshot", "computer"]);
    expect(MYCO_OSWORLD_RUN_ENV).toBe("MYCO_OSWORLD_RUN_ID");
    expect(MYCO_OSWORLD_STEP_BUDGET_ENV).toBe("MYCO_OSWORLD_STEP_BUDGET");
    expect(SHIM_TOOLS).toEqual(["mcp__myco-osworld__screenshot", "mcp__myco-osworld__computer"]);
    expect(R.constants).toMatchObject({
      server: SHIM_SERVER_NAME,
      runEnv: MYCO_OSWORLD_RUN_ENV,
      budgetEnv: MYCO_OSWORLD_STEP_BUDGET_ENV,
      tools: [...SHIM_TOOL_NAMES],
      allowed: SHIM_TOOLS,
      route: OSWORLD_ROUTE,
      systemPrompt: OSWORLD_ROUTE_SYSTEM_PROMPT,
    });
    expect(R.constants.route).toBe(MODEL_ROUTE);
    expect(R.constants.routeSchema).toBe(MODEL_ROUTE_SCHEMA);
  });

  it("every arm's recorded launch passes the audit and is the same launch but for the run id", () => {
    for (const arm of ["no-gate", "gate-before-done", "self-check"]) {
      const rec = (R.arms[arm] as ArmRun).launch;
      const a = auditOsworldRouteLaunch(launchOf(rec), `plumb-${arm}`);
      expect(a.violations, arm).toEqual([]);
      expect(a.ok).toBe(true);
    }
  });

  it("the adapter's launch equals the TypeScript builder's for the same inputs, and its mcp.json is mcpConfigJson's bytes", () => {
    const rec = R.launchRecord;
    const built = osworldRouteLaunch({
      runId: "plumb-1",
      modelId: "claude-opus-5-5",
      stepBudget: 30,
      configDir: rec.mcpConfigPath.replace(/\/mcp\.json$/, ""),
      python: "/usr/bin/python3",
      shimFile: R.shimFile,
      relayPath: "/tmp/myco-shim-x/relay.sock",
    });
    expect(rec).toEqual(built.plan);
    expect(R.launchMcpText).toBe(mcpConfigJson(built.plan));
    const armRec = R.arms["no-gate"] as ArmRun;
    expect(armRec.mcpJson).toBe(
      mcpConfigJson({ argv: [], mcpServers: armRec.launch.mcpServers, mcpConfigPath: "/x" }),
    );
    expect(auditOsworldRouteLaunch(built, "plumb-1").ok).toBe(true);
  });

  it("the audit bites: each widening, unbinding or transport change of the recorded launch is refused", () => {
    const rec = (R.arms["no-gate"] as ArmRun).launch;
    const base = launchOf(rec);
    const argv = rec.argv;
    const allowedAt = argv.indexOf("--allowedTools") + 1;
    const withArgv = (a: string[]) => ({ ...base, plan: { ...base.plan, argv: a } });
    const shim = rec.mcpServers[
      SHIM_SERVER_NAME
    ] as OsworldRouteLaunch["plan"]["mcpServers"][string];
    const withShim = (s: Partial<typeof shim>) => ({
      ...base,
      plan: { ...base.plan, mcpServers: { [SHIM_SERVER_NAME]: { ...shim, ...s } } },
    });
    const cases: [string, OsworldRouteLaunch, string][] = [
      ["a shell", withArgv(argv.map((a, i) => (i === allowedAt ? `${a},Bash` : a))), "Bash"],
      [
        "the observe tool",
        withArgv(argv.map((a, i) => (i === allowedAt ? `${a},mcp__myco-rt__observe` : a))),
        "observe",
      ],
      [
        "only one tool",
        withArgv(argv.map((a, i) => (i === allowedAt ? "mcp__myco-osworld__computer" : a))),
        "--allowedTools",
      ],
      [
        "default built-ins",
        withArgv(argv.filter((_, i) => argv[i] !== "--tools" && argv[i - 1] !== "--tools")),
        "--tools",
      ],
      [
        "no strict MCP config",
        withArgv(argv.filter((a) => a !== "--strict-mcp-config")),
        "--strict-mcp-config",
      ],
      [
        "settings sources",
        withArgv(
          argv.filter(
            (_, i) => argv[i] !== "--setting-sources" && argv[i - 1] !== "--setting-sources",
          ),
        ),
        "--setting-sources",
      ],
      [
        "skip permissions",
        withArgv([...argv, "--dangerously-skip-permissions"]),
        "--dangerously-skip-permissions",
      ],
      ["a second model", withArgv([...argv, "--model", "claude-haiku-5-5"]), "--model"],
      [
        "json, not stream-json, in",
        withArgv(argv.map((a, i) => (argv[i - 1] === "--input-format" ? "text" : a))),
        "--input-format",
      ],
      [
        "another system prompt",
        withArgv(
          argv.map((a, i) =>
            argv[i - 1] === "--append-system-prompt" ? "You may use any tool." : a,
          ),
        ),
        "--append-system-prompt",
      ],
      ["a replaced system prompt", withArgv([...argv, "--system-prompt", "x"]), "--system-prompt"],
      [
        "another run id",
        withShim({ env: { ...shim.env, [MYCO_OSWORLD_RUN_ENV]: "other-run" } }),
        "mcp__myco-osworld",
      ],
      [
        "another budget",
        withShim({ env: { ...shim.env, [MYCO_OSWORLD_STEP_BUDGET_ENV]: "999" } }),
        "mcp__myco-osworld",
      ],
      [
        "a third env key",
        withShim({ env: { ...shim.env, ANTHROPIC_API_KEY: "x" } }),
        "mcp__myco-osworld",
      ],
      [
        "a flag in the server args",
        withShim({ args: [shim.args[0] as string, "--relay", "mcp"] }),
        "mcp__myco-osworld",
      ],
      [
        "a second server",
        {
          ...base,
          plan: { ...base.plan, mcpServers: { ...base.plan.mcpServers, "myco-gate": shim } },
        },
        "mcpServers",
      ],
      ["another route", { ...base, route: "anthropic-api" as typeof OSWORLD_ROUTE }, "route"],
    ];
    for (const [name, launch, tool] of cases) {
      const a = auditOsworldRouteLaunch(launch, "plumb-no-gate");
      expect(a.ok, name).toBe(false);
      expect(a.violations.map((v) => v.tool).join(" "), name).toContain(tool);
    }
    expect(auditOsworldRouteLaunch(base, "").ok).toBe(false);
  });
});

describe("every DONE decision is persisted in the run directory (#954 item 2)", () => {
  it("the gate arm writes each check, in order, before it takes effect, in the plumbing check's gate-check shape, codes only, bound to the trial", () => {
    const r: ArmRun = R.arms["gate-before-done"];
    expect(R.constants.gateCheckSchema).toBe(PILOT_GATE_CHECK_SCHEMA);
    expect(GATE_CHECK_SCHEMA).toBe(PILOT_GATE_CHECK_SCHEMA);
    expect(R.constants.decisionsDir).toBe(DECISIONS_DIR);
    expect(r.decisionsFile).toEqual([
      {
        schema: PILOT_GATE_CHECK_SCHEMA,
        apiVersion: "myco.gate/v1",
        taskId: TASK,
        runId: "plumb-gate-before-done",
        verdict: "refuted",
        accepted: false,
        reasonCodes: ["ORACLE_FAIL", "TARGET_MISMATCH"],
        arm: "gate-before-done",
        seq: 1,
      },
      {
        schema: PILOT_GATE_CHECK_SCHEMA,
        apiVersion: "myco.gate/v1",
        taskId: TASK,
        runId: "plumb-gate-before-done",
        verdict: "verified",
        accepted: true,
        reasonCodes: ["ORACLE_PASS"],
        arm: "gate-before-done",
        seq: 2,
      },
    ]);
    // The file holds exactly what the hook decided, and nothing of the gate's prose.
    expect(r.decisions).toEqual([
      { verdict: "refuted", accepted: false, reasonCodes: ["ORACLE_FAIL", "TARGET_MISMATCH"] },
      { verdict: "verified", accepted: true, reasonCodes: ["ORACLE_PASS"] },
    ]);
    expect(JSON.stringify(r.decisionsFile)).not.toMatch(/PROSE|CORRECTION|reasons"/);
  });

  it("the self-check arm writes its status, codes and probe status; the no-gate arm decides nothing and writes nothing", () => {
    expect(R.arms["self-check"].decisionsFile).toEqual([
      {
        schema: "myco.osworld.self-check/1",
        taskId: TASK,
        runId: "plumb-self-check",
        arm: "self-check",
        seq: 1,
        selfCheck: "reverify",
        accepted: false,
        reasonCodes: ["DUMP_UNAVAILABLE"],
        probe: "failed",
      },
      {
        schema: "myco.osworld.self-check/1",
        taskId: TASK,
        runId: "plumb-self-check",
        arm: "self-check",
        seq: 2,
        selfCheck: "model-finished",
        accepted: true,
        reasonCodes: [],
      },
    ]);
    expect(R.arms["no-gate"].decisionsFile).toBeNull();
  });

  it("a decision the recorder cannot persist ends the episode as a harness fault, before the DONE takes effect", () => {
    expect(R.unrecorded.raised).toBe("DECISION_NOT_RECORDED");
    expect(R.unrecorded.returned).toBeUndefined();
  });

  it("wrap_agent refuses an episode without a decision recorder, and DoneGate refuses one that is not callable", () => {
    expect(R.wrapWithoutRecorder).toMatch(/needs the run's decision recorder/);
    expect(R.notCallableRecorder).toBe("a decision recorder must be callable");
  });

  it("the recorder is bound to one trial: other trials, gaps, prose, invalid codes, inconsistent verdicts, non-checking arms, bad probe statuses, relative dirs, unplain run ids and an existing file are refused", () => {
    expect(R.recorder.refusals).toEqual({
      otherTrial: "TRIAL_MISMATCH",
      seqGap: "SEQ_OUT_OF_ORDER",
      prose: "GATE_ENTRY_INVALID",
      badCode: "REASON_CODES_INVALID",
      acceptedRefuted: "GATE_ENTRY_INVALID",
      noGateArm: "ARM_NOT_CHECKING",
      badProbe: "PROBE_STATUS_INVALID",
      relativeDir: "RUN_DIR_NOT_ABSOLUTE",
      badRunId: "TRIAL_UNNAMED",
      existingFile: "DECISIONS_EXIST",
    });
    expect(
      R.recorder.lines.map((l: { seq: number; verdict: string }) => [l.seq, l.verdict]),
    ).toEqual([
      [1, "refuted"],
      [2, "verified"],
    ]);
  });
});

describe("the route is independent of the evaluator and the gate (#954)", () => {
  const files = readdirSync(ADAPTER).filter((f) => f.endsWith(".py"));
  const code = (f: string) =>
    readFileSync(join(ADAPTER, f), "utf8")
      .replace(/"""[\s\S]*?"""/g, "")
      .replace(/^\s*#.*$/gm, "");
  const imports = (src: string) =>
    [...src.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)].map(
      (m) => (m[1] ?? m[2]) as string,
    );
  const ALLOWED = new Set([
    "base64",
    "json",
    "os",
    "queue",
    "re",
    "shutil",
    "socket",
    "subprocess",
    "sys",
    "tempfile",
    "threading",
    "time",
    "myco_osworld_shim",
    "myco_run_record",
  ]);
  /** The evaluator, its outputs and ground truth; the gate, its oracle and the hook. */
  const FORBIDDEN =
    /desktop_env|evaluat|result\.txt|\bgold\b|cache_dir|task_config|evaluation_examples|oracle|myco_done_gate|import\s+mm_agents|anthropic\s+import|requests|urllib|http\.client/;

  it("has the three route files", () => {
    expect(files.sort()).toEqual([
      "myco_claude_code_agent.py",
      "myco_osworld_shim.py",
      "myco_run_record.py",
    ]);
  });

  it("imports only the standard library and its siblings, and its code names no evaluator, ground truth, oracle, hook, API client or network library", () => {
    const problems = files.flatMap((f) => {
      const src = code(f);
      return [
        ...imports(src)
          .filter((m) => !ALLOWED.has(m))
          .map((m) => `${f} imports ${m}`),
        ...(src.match(FORBIDDEN) ? [`${f} names ${src.match(FORBIDDEN)?.[0]}`] : []),
      ];
    });
    expect(problems).toEqual([]);
  });

  it("the check bites: a planted evaluator import and a planted API client are reported", () => {
    const src = code("myco_claude_code_agent.py");
    expect(imports(`${src}\nfrom desktop_env.desktop_env import DesktopEnv\n`)).toContain(
      "desktop_env.desktop_env",
    );
    expect(`${src}\nimport requests\n`).toMatch(FORBIDDEN);
    expect(`${src}\nfrom anthropic import Anthropic\n`).toMatch(FORBIDDEN);
  });
});
