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
 *  - never the paid API (lead ruling (a), #954 comment 7278713346): the paid client cannot be
 *    reached, failing closed (an import trap over every scenario; the stock agent refused by
 *    wrap_agent in every arm; the runner patch removes the stock agent, its import and the
 *    runner's API sample call and builds the route); the claude command is exactly one absolute
 *    path named claude, recorded in launch.json and audited; the process gets allowlisted,
 *    non-secret env names only; the session's init line must report the subscription login;
 *  - harness faults are never agent outcomes: a session that exits, errors or times out, a
 *    misbound or broken relay, an observation with no screenshot, a shim that never connected
 *    or died, session tools that are not exactly the shim's two, and any shim tool error that is
 *    not the agent's own code each raise, record a harness-fault event, and nothing is evaluated;
 *  - ruling (b): at most 50 steps and a 30-minute wall clock per task; running out of the clock
 *    ends the episode and the end state is scored (the agent's budget, never a harness fault);
 *  - the launch the adapter actually used passes the shared launch audit
 *    (src/integrity/osworld-shim.ts) and equals the TypeScript builder's, byte for byte;
 *  - every DONE decision is persisted in the run directory before it takes effect, in the
 *    plumbing check's gate-check shape, bound to one trial; an unrecordable decision ends the
 *    episode (harness fault); wrap_agent and DoneGate refuse an episode without a recorder.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OSWORLD_HARNESS } from "../../src/benchmark/upstream/pins.ts";
import {
  DECISIONS_DIR,
  GATE_CHECK_SCHEMA,
  MODEL_ROUTE,
  MODEL_ROUTE_SCHEMA,
  SUBSCRIPTION_KEY_SOURCE,
} from "../../src/benchmark/upstream/plumbing.ts";
import { R1_BUDGET_CAP } from "../../src/benchmark/upstream/prereg.ts";
import { mcpConfigJson } from "../../src/integrity/launch.ts";
import {
  auditOsworldRouteLaunch,
  CLAUDE_EXECUTABLE_NAME,
  MYCO_OSWORLD_RUN_ENV,
  MYCO_OSWORLD_STEP_BUDGET_ENV,
  OSWORLD_ROUTE,
  OSWORLD_ROUTE_SYSTEM_PROMPT,
  type OsworldRouteLaunch,
  osworldRouteLaunch,
  PAID_ROUTE_ENV,
  ROUTE_CHILD_ENV_KEYS,
  SHIM_SERVER_NAME,
  SHIM_TOOL_NAMES,
  SHIM_TOOLS,
} from "../../src/integrity/osworld-shim.ts";
import { GATE_CHECK_SCHEMA as PILOT_GATE_CHECK_SCHEMA } from "../../src/pilot/plumbing.ts";
import { socketTempDir, tempDir } from "../helpers/tmp.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const ADAPTER = join(ROOT, "src/osworld-route");
const HOOK = join(ROOT, "src/gate-hooks/osworld");
let work = "";
// The driver's private temp directory (#1119): it asserts that no `myco-shim-*` relay directory
// is left in its temp directory. Other test files run the real route in parallel (the plumbing
// seam, the R1 launch end to end), and their live relay directories in the shared system temp
// directory failed that assertion under CI's `affected` run. socketTempDir keeps nested relay
// socket paths under the 104-byte AF_UNIX limit whatever TMPDIR is, and it is made in beforeAll
// so a run that skips every test here makes none (#1202).
let driverTmp: string | undefined;
afterAll(() => {
  if (work !== "") rmSync(work, { recursive: true, force: true });
  if (driverTmp !== undefined) rmSync(driverTmp, { recursive: true, force: true });
});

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
    command: string[];
    runId: string;
    modelId: string;
    stepBudget: number;
    taskTimeoutS: number;
  };
  mcpJson: string;
  relayDirsLeft: string[];
  claude: string;
};
// biome-ignore lint/suspicious/noExplicitAny: the report is the driver's JSON
let R: any;

beforeAll(() => {
  work = tempDir("myco-claude-code-");
  driverTmp = socketTempDir("mcc-");
  const done = spawnSync(
    "python3",
    ["-I", join(ROOT, "test/benchmark/osworld_claude_code_check.py"), ADAPTER, HOOK, work],
    { encoding: "utf8", timeout: 120_000, env: { ...process.env, TMPDIR: driverTmp } },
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
      notMcp: null,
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
        expect([
          "HOME",
          "LANG",
          "PATH",
          "LC_CTYPE",
          "PWD",
          "SHLVL",
          "_",
          ...(process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : []),
        ]).toContain(n);
      expect(names).not.toEqual(expect.arrayContaining(["ANTHROPIC_API_KEY"]));
      expect((R.arms[arm] as ArmRun).launch.envNames).toEqual(["HOME", "LANG", "PATH"]);
    }
    for (const k of R.paidRouteEnv) expect(R.childEnvKeys).not.toContain(k);
  });

  it("N3: the backstop names Foundry, CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_CUSTOM_HEADERS and the cloud credentials, and the Python and TypeScript lists are the same", () => {
    expect(R.paidRouteEnv).toEqual(
      expect.arrayContaining([
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_CUSTOM_HEADERS",
        "ANTHROPIC_FOUNDRY_API_KEY",
        "ANTHROPIC_FOUNDRY_BASE_URL",
        "ANTHROPIC_FOUNDRY_RESOURCE",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "AWS_BEARER_TOKEN_BEDROCK",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "AZURE_CLIENT_SECRET",
      ]),
    );
    expect(R.paidRouteEnv).toEqual([...PAID_ROUTE_ENV]);
    expect(R.childEnvKeys).toEqual([...ROUTE_CHILD_ENV_KEYS]);
    // Names only: the module never reads or prints a value of these names.
    const src = readFileSync(join(ADAPTER, "myco_claude_code_agent.py"), "utf8");
    expect(src).not.toMatch(/environ(?:\.get)?\s*[[(]\s*["'](?:ANTHROPIC|CLAUDE_CODE|AWS|AZURE)/);
  });

  it("a widened allowlist that would pass a paid-route name is refused before any launch", () => {
    expect(R.widenedAllowlist).toBe("PAID_API_ROUTE_REFUSED");
  });

  it("no key or paid-route name appears in the launch the adapter recorded", () => {
    for (const arm of ["no-gate", "gate-before-done"]) {
      const text = JSON.stringify((R.arms[arm] as ArmRun).launch) + (R.arms[arm] as ArmRun).mcpJson;
      expect(text).not.toMatch(/ANTHROPIC|BEDROCK|VERTEX|FOUNDRY|OAUTH|AWS_|dummy/);
    }
  });

  it("N2: the session's init line must report the subscription login; an API key, a key helper, or no init line at all ends the episode before any action, with nothing evaluated", () => {
    expect(SUBSCRIPTION_KEY_SOURCE).toBe("none");
    expect(R.constants.keySource).toBe(SUBSCRIPTION_KEY_SOURCE);
    const cases: [string, string, string][] = [
      ["apiKey", "PaidRouteRefused", "PAID_KEY_SOURCE_REFUSED"],
      ["helper", "PaidRouteRefused", "PAID_KEY_SOURCE_REFUSED"],
      ["noInit", "HarnessFault", "CLAUDE_INIT_MISSING"],
      ["noInitCall", "HarnessFault", "CLAUDE_INIT_MISSING"],
    ];
    for (const [name, type, code] of cases) {
      const r: ArmRun = R.keySource[name];
      expect(r.error, name).toEqual([type, code]);
      expect(r.envActions, name).toEqual([]);
      expect(r.evaluations, name).toBe(0);
      expect(r.episode.at(-1), name).toMatchObject({ event: "harness-fault", code });
    }
    // The subscription login is recorded, name only.
    expect((R.arms["no-gate"] as ArmRun).episode.find((e) => e.event === "init")).toMatchObject({
      apiKeySource: "none",
    });
    expect(
      R.keySource.apiKey.episode.find((e: { event: string }) => e.event === "init"),
    ).toMatchObject({
      apiKeySource: "ANTHROPIC_API_KEY",
    });
  });
});

describe("ruling (a): the paid client cannot be reached; the route is the only model route (#954 comment 7278713346)", () => {
  it("no scenario in this file ever imports the Anthropic SDK or OSWorld's stock agent package: an import trap installed before the route and the hook were loaded fails closed, and its positive control bites", () => {
    expect(R.paidClient.attempts).toEqual([]);
    expect(R.paidClient.loaded).toEqual([]);
    expect(R.paidClient.attemptsAfterAll).toEqual([]);
    expect(R.paidClient.control).toBe("PAID_CLIENT_UNREACHABLE");
  });

  it("wrap_agent refuses the stock agent in every arm before the episode starts, even with a trial binding and a recorder; its predict (the paid API) never runs", () => {
    const want =
      "STOCK_AGENT_REFUSED: the R1 public path runs only the $0 headless Claude Code route (lead ruling (a), #954)";
    expect(R.stockAgent.refusals).toEqual({
      "no-gate": want,
      "gate-before-done": want,
      "self-check": want,
      "self-check-rules": want,
      instanceAttribute: want,
    });
    expect(R.stockAgent.paidCalls).toEqual([]);
    expect(R.constants.hookRoute).toBe(OSWORLD_ROUTE);
  });

  const PATCH = readFileSync(join(HOOK, "run_multienv_claude.gate.patch"), "utf8");
  const added = PATCH.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
  const removed = PATCH.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---"));

  it("the runner patch removes the stock agent's import, its construction and the runner's paid API sample call, and builds the route from its route file; nothing it adds names the paid client", () => {
    expect(removed).toContain("-from mm_agents.anthropic import AnthropicAgent");
    expect(removed).toContain("-            agent = AnthropicAgent(");
    expect(removed).toContain("-    from mm_agents.anthropic.utils import validate_model_support");
    expect(removed).toContain(
      "-    if not validate_model_support(args.model, **validation_kwargs):",
    );
    expect(added).toContain(
      "+                        agent = MycoClaudeCodeAgent.from_route_file(args.myco_model_route)",
    );
    expect(added).toContain(
      '+    parser.add_argument("--myco_model_route", type=str, required=True)',
    );
    expect(added.join("\n")).toMatch(
      /^\+from myco_claude_code_agent import ClaudeCodeAgent as MycoClaudeCodeAgent\b/m,
    );
    expect(added.join("\n")).not.toMatch(
      /AnthropicAgent\(|anthropic import|validate_model_support|import anthropic/,
    );
    // The pins name the route as the runner's agent.
    expect(OSWORLD_HARNESS.agent).toBe(
      "src/osworld-route/myco_claude_code_agent.py#ClaudeCodeAgent",
    );
  });

  it("the route file the runner reads holds exactly the route's keys; a claude command with an env prefix, --settings or a list, a step budget over 50 and a clock over 1800 s are refused", () => {
    expect(R.constants.routeFileKeys).toEqual([
      "claudeCommand",
      "modelId",
      "route",
      "runDir",
      "schema",
      "stepBudget",
      "taskTimeoutS",
      "turnTimeoutS",
    ]);
    expect(R.routeFile).toEqual({
      ok: { stepBudget: 50, taskTimeoutS: 1800, claude: true },
      envPrefix: { refused: "CLAUDE_COMMAND_INVALID" },
      settings: { refused: "CLAUDE_COMMAND_INVALID" },
      list: { refused: "CLAUDE_COMMAND_INVALID" },
      overSteps: { refused: "the step budget must be an integer from 1 to 50 (ruling (b))" },
      overClock: {
        refused: "the task wall clock must be an integer from 1 to 1800 seconds (ruling (b))",
      },
      noClock: { refused: "not a headless-claude-code-ultra route file" },
      extraKey: { refused: "not a headless-claude-code-ultra route file" },
    });
  });
});

describe("B2: the claude command is exactly one executable path, recorded and audited (#962 round 1)", () => {
  it("the adapter refuses the verifier's probes (an env prefix carrying paid-route names, --settings with an env block) and every other command that is not one absolute, normalised, existing executable path named claude", () => {
    expect(CLAUDE_EXECUTABLE_NAME).toBe("claude");
    expect(R.constants.executableName).toBe(CLAUDE_EXECUTABLE_NAME);
    const refused = "CLAUDE_COMMAND_INVALID";
    expect(R.commandRefusals).toEqual({
      envPrefix: refused,
      settings: refused,
      oneElementList: refused,
      bareName: refused,
      relative: refused,
      envBinary: refused,
      otherName: refused,
      dotDot: refused,
      missing: refused,
      withSpaceArgs: refused,
      spacedDir: refused,
      empty: refused,
      absolute: true,
    });
  });

  it("launch.json records the full command: the one claude path, then exactly the audited argv", () => {
    for (const arm of ["no-gate", "gate-before-done", "self-check"]) {
      const r = R.arms[arm] as ArmRun;
      expect(r.launch.command, arm).toEqual([r.claude, ...r.launch.argv]);
      expect(r.fake.find((e) => e.kind === "start")?.argv, arm).toEqual(r.launch.argv);
      expect(r.launch.runId, arm).toBe(`plumb-${arm}`);
      expect(r.launch.taskTimeoutS, arm).toBe(1800);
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

  // B1 (#962 round 1): round 1 answered these with a code and the episode ended as an evaluated
  // DONE. Each is the harness's fault: HarnessFault, no evaluation, no DONE, a recorded event.
  it.each([
    ["wrongRun", "RELAY_REQUEST_INVALID", [], "a shim bound to another trial's run id"],
    [
      "wrongTool",
      "RELAY_REQUEST_INVALID",
      [CLICK],
      "a relayed call naming a tool the shim does not serve",
    ],
    ["badRequest", "RELAY_REQUEST_INVALID", [CLICK], "a relay request the adapter cannot read"],
    ["noScreenshot", "NO_SCREENSHOT", [], "a screenshot call on an observation with no screenshot"],
    [
      "noScreenshotAfterAction",
      "NO_SCREENSHOT",
      [CLICK],
      "an action whose next observation has no screenshot",
    ],
    ["relayDown", "RELAY_UNAVAILABLE", [], "a shim that cannot reach the relay"],
    [
      "relayDownGate",
      "RELAY_UNAVAILABLE",
      [],
      "a shim that cannot reach the relay, in the gate arm",
    ],
  ])(
    "B1: %s raises HarnessFault %s: the episode ends with no evaluation, no DONE, no decision and a recorded harness-fault event (%s)",
    (name, code, actions) => {
      const r: ArmRun = R.harnessFaults[name];
      expect(r.error).toEqual(["HarnessFault", code]);
      expect(kinds(r)).toEqual(actions);
      expect(kinds(r)).not.toContain("DONE");
      expect(r.evaluations).toBe(0);
      expect(r.decisionsFile).toBeNull();
      expect(r.gateCalls ?? []).toEqual([]);
      expect(r.episode.at(-1)).toMatchObject({ event: "harness-fault", code });
      expect(r.relayDirsLeft).toEqual([]);
    },
  );

  // #1072 (the #962 fold): the accept thread must queue its harness fault BEFORE it closes the
  // unreadable relay connection. The close unblocks the client, whose session then prints a turn's
  // `result`; queued first, that `result` would be graded as a DONE. The driver holds the gap
  // open with no sleep: the close returns only once the client's `result` is queued.
  it("B1: an unreadable relay request is a harness fault even when the client's result is queued the instant its connection closes (the Session._accept race)", () => {
    const r: ArmRun & {
      gap: { held: boolean; queuedBeforeClose?: string[]; heldUntil?: string }[];
      queued: string[][];
    } = R.acceptRace;
    expect(r.error).toEqual(["HarnessFault", "RELAY_REQUEST_INVALID"]);
    expect(kinds(r)).toEqual([CLICK]);
    expect(r.evaluations).toBe(0);
    expect(r.decisionsFile).toBeNull();
    expect(r.episode.at(-1)).toMatchObject({
      event: "harness-fault",
      code: "RELAY_REQUEST_INVALID",
    });
    expect(r.relayDirsLeft).toEqual([]);
    // The gap really was held, on the one unreadable request, and the fault was already queued
    // when the connection closed; the hold ended on the result or on the episode's end.
    expect(r.gap).toHaveLength(1);
    expect(r.gap[0]?.held).toBe(true);
    expect(r.gap[0]?.queuedBeforeClose?.at(-1)).toBe("bad-request");
    expect(["result", "ended"]).toContain(r.gap[0]?.heldUntil);
    const queued = r.queued[0] ?? [];
    if (queued.includes("result")) {
      expect(queued.indexOf("bad-request")).toBeLessThan(queued.indexOf("result"));
    }
  });

  it("B1: the shim answers a relay it cannot reach, or a malformed relay reply, with a relay fault code, and the fault latches: no later call is relayed or counted", () => {
    expect(R.shim.relayFaults).toEqual({
      notJson: "SHIM_ERROR RELAY_REPLY_MALFORMED",
      notResult: "SHIM_ERROR RELAY_REPLY_MALFORMED",
      empty: "SHIM_ERROR RELAY_REPLY_MALFORMED",
      codes: ["RELAY_UNAVAILABLE", "RELAY_REPLY_TOO_LARGE", "RELAY_REPLY_MALFORMED"],
    });
    expect(R.shim.latched).toEqual({
      first: { content: [{ type: "text", text: "SHIM_ERROR RELAY_UNAVAILABLE" }], isError: true },
      next: { content: [{ type: "text", text: "SHIM_ERROR RELAY_UNAVAILABLE" }], isError: true },
      relayed: 1,
      steps: 0,
    });
    expect(R.shim.latchedMalformed).toEqual({
      first: {
        content: [{ type: "text", text: "SHIM_ERROR RELAY_REPLY_MALFORMED" }],
        isError: true,
      },
      next: {
        content: [{ type: "text", text: "SHIM_ERROR RELAY_REPLY_MALFORMED" }],
        isError: true,
      },
      relayed: 1,
      steps: 0,
    });
    // The model saw the code before the episode ended; the adapter read it from the session's
    // own tool results, never from the model's text.
    // (The session may make one more, latched, call before the adapter stops it.)
    const seen = (R.harnessFaults.relayDown as ArmRun).fake.filter((e) => e.kind === "result");
    expect(seen.length).toBeGreaterThanOrEqual(1);
    for (const e of seen) expect(e.content).toEqual([{ text: "SHIM_ERROR RELAY_UNAVAILABLE" }]);
    expect(R.relayFaultParse).toEqual({
      listContent: "RELAY_REPLY_MALFORMED",
      stringContent: "RELAY_UNAVAILABLE",
      agentCode: null,
      assistantText: null,
      userText: null,
    });
  });

  // B1 (#962 round 2): a shim that never connected or died ended as an evaluated DONE (score 0).
  it.each([
    [
      "neverConnected",
      "SHIM_NOT_CONNECTED",
      [],
      "the init line shows myco-osworld failed, no tools",
    ],
    ["neverConnectedGate", "SHIM_NOT_CONNECTED", [], "the same, in the gate arm"],
    [
      "died",
      "SHIM_TOOL_ERROR",
      [],
      "the first tool result is 'MCP error -32000: Connection closed'",
    ],
    ["diedMidEpisode", "SHIM_TOOL_ERROR", [CLICK], "the shim dies after one delivered action"],
    ["diedGate", "SHIM_TOOL_ERROR", [], "the shim dies, in the gate arm"],
    ["extraServer", "SHIM_NOT_CONNECTED", [], "a second MCP server next to the shim"],
    ["pendingServer", "SHIM_NOT_CONNECTED", [], "the shim listed but not connected"],
    ["noServers", "SHIM_NOT_CONNECTED", [], "an init line with no mcp_servers"],
    ["extraTool", "SESSION_TOOLS_INVALID", [], "a tool beyond the shim's two"],
    ["missingTool", "SESSION_TOOLS_INVALID", [], "one of the shim's tools missing"],
    ["duplicateTool", "SESSION_TOOLS_INVALID", [], "one shim tool listed twice"],
    [
      "nonStringTool",
      "SESSION_TOOLS_INVALID",
      [],
      "the shim's two tools and one that is not a name",
    ],
    ["noTools", "SESSION_TOOLS_INVALID", [], "an init line with no tools"],
    ["unknownCode", "SHIM_TOOL_ERROR", [], "a shim tool error with a code that is not the agent's"],
    ["mcpErrorUnflagged", "SHIM_TOOL_ERROR", [], "Claude Code's MCP failure text without the flag"],
    ["unmatchedError", "SHIM_TOOL_ERROR", [], "an error result whose call was never seen"],
  ])(
    "B1 (round 2): %s raises HarnessFault %s before any DONE: no evaluation, no decision, no gate call, a recorded harness-fault event (%s)",
    (name, code, actions) => {
      const r: ArmRun = R.shimFaults[name];
      expect(r.error).toEqual(["HarnessFault", code]);
      expect(kinds(r)).toEqual(actions);
      expect(kinds(r)).not.toContain("DONE");
      expect(r.evaluations).toBe(0);
      expect(r.decisionsFile).toBeNull();
      expect(r.gateCalls ?? []).toEqual([]);
      expect(r.episode.at(-1)).toMatchObject({ event: "harness-fault", code });
      expect(r.episode.map((e) => e.event)).not.toContain("turn-end");
      expect(r.relayDirsLeft).toEqual([]);
    },
  );

  it("B1 (round 2): the init line is recorded (names only) and must show the shim connected with exactly its two tools", () => {
    const tools = SHIM_TOOL_NAMES.map((t) => `mcp__${SHIM_SERVER_NAME}__${t}`);
    for (const arm of ["no-gate", "gate-before-done", "self-check"]) {
      expect((R.arms[arm] as ArmRun).episode.find((e) => e.event === "init")).toMatchObject({
        apiKeySource: "none",
        mcpServers: [[SHIM_SERVER_NAME, "connected"]],
        tools,
      });
    }
    expect(
      (R.shimFaults.neverConnected as ArmRun).episode.find((e) => e.event === "init"),
    ).toMatchObject({ mcpServers: [[SHIM_SERVER_NAME, "failed"]], tools: [] });
    // The fake really started no shim, and the model really had nothing to call.
    const fake = (R.shimFaults.neverConnected as ArmRun).fake;
    expect(fake.find((e) => e.kind === "tools")?.names).toEqual([]);
    expect(fake.filter((e) => e.kind === "result")).toEqual([]);
    // The died case: the session saw Claude Code's transport error, and nothing reached the desktop.
    const died = (R.shimFaults.died as ArmRun).fake.filter((e) => e.kind === "result");
    expect(died).toEqual([
      expect.objectContaining({
        isError: true,
        content: [{ text: "MCP error -32000: Connection closed" }],
      }),
    ]);
  });

  it("B1 (round 2): only the agent's own codes stay the agent's; every other shim tool error is a harness fault, read from tool results only", () => {
    expect(R.shimResultParse).toEqual({
      connectionClosed: "SHIM_TOOL_ERROR",
      agentCode: null,
      budgetCode: null,
      relayCode: "RELAY_UNAVAILABLE",
      unknownCode: "SHIM_TOOL_ERROR",
      codeAndMcpError: "SHIM_TOOL_ERROR",
      agentCodeAndImage: "SHIM_TOOL_ERROR",
      noText: "SHIM_TOOL_ERROR",
      noContent: "SHIM_TOOL_ERROR",
      success: null,
      successNoFlag: null,
      mcpErrorNoFlag: "SHIM_TOOL_ERROR",
      otherTool: null,
      unseenCall: "SHIM_TOOL_ERROR",
      assistantLine: null,
    });
    expect(R.toolUses).toEqual({ toolu_7: `mcp__${SHIM_SERVER_NAME}__computer` });
    // Controls in a live episode: a tool the session was never given, and an agent code Claude
    // Code prefixed, stay the agent's and the episode goes on to an evaluated DONE.
    for (const name of ["notGivenTool", "prefixedAgentCode"]) {
      const r: ArmRun = R.shimAgentResults[name];
      expect(r.error, name).toBeNull();
      expect(kinds(r), name).toEqual(["DONE"]);
      expect(r.evaluations, name).toBe(1);
    }
  });

  it("B1 (round 2): every code the shim or the adapter answers with is classed, either a relay fault or an agent code; nothing else is the agent's", () => {
    const c = R.codeClasses as {
      refused: string[];
      shimErrors: string[];
      adapterCodeResults: string[];
      agentCodes: string[];
      relayFaults: string[];
    };
    expect(c.agentCodes).toEqual([
      "ACTION_UNSUPPORTED",
      "BAD_ARGUMENTS",
      "COORDINATE_INVALID",
      "COORDINATE_OFF_SCREEN",
      "KEY_INVALID",
      "KEY_UNKNOWN",
      "SCROLL_AMOUNT_INVALID",
      "SCROLL_DIRECTION_INVALID",
      "STEP_BUDGET_EXHAUSTED",
      "TEXT_INVALID",
      "UNKNOWN_TOOL",
    ]);
    for (const code of c.refused) expect(c.agentCodes, code).toContain(code);
    for (const code of c.shimErrors) {
      expect([...c.agentCodes, ...c.relayFaults], code).toContain(code);
    }
    for (const code of c.relayFaults) expect(c.agentCodes).not.toContain(code);
    // EPISODE_ENDED answers a call left open when the adapter closes the session; nothing reads
    // the session after that, so it is never an agent outcome.
    expect(c.adapterCodeResults).toEqual(["EPISODE_ENDED"]);
    expect(c.agentCodes).not.toContain("EPISODE_ENDED");
  });

  it("budget and bad-argument codes stay the agent's: an off-screen click and an exhausted step budget are codes, and the episode goes on to its DONE and is evaluated", () => {
    expect((R.arms["no-gate"] as ArmRun).error).toBeNull();
    expect(R.budget.envActions.at(-1)).toMatchObject({ action_type: "DONE" });
  });

  it("an adapter not bound to a trial by the hook refuses to predict", () => {
    expect(R.unboundPredict).toBe("TRIAL_NOT_BOUND");
  });
});

describe("ruling (b): at most 50 steps and a 30-minute wall clock per task (#954 comment 7278713346)", () => {
  it("the route refuses a step budget over 50 or a task clock over 1800 s (or not a whole number), and its caps are the ruled ones", () => {
    expect(R.constants.maxSteps).toBe(R1_BUDGET_CAP.maxSteps);
    expect(R.constants.taskTimeoutS).toBe(R1_BUDGET_CAP.taskWallClockS);
    expect(R.budgetRefusals).toEqual({
      steps51: "the step budget must be an integer from 1 to 50 (ruling (b))",
      steps0: "the step budget must be an integer from 1 to 50 (ruling (b))",
      clock1801: "the task wall clock must be an integer from 1 to 1800 seconds (ruling (b))",
      clock0: "the task wall clock must be an integer from 1 to 1800 seconds (ruling (b))",
      clockFloat: "the task wall clock must be an integer from 1 to 1800 seconds (ruling (b))",
    });
  });

  it("when the task clock runs out mid-turn the session ends and the end state is scored: the agent's budget, never a harness fault, never a DONE", () => {
    for (const name of ["timeUp", "timeUpGate"]) {
      const r: ArmRun = R[name];
      expect(r.error, name).toBeNull();
      expect(kinds(r), name).toEqual([CLICK]);
      expect(r.evaluations, name).toBe(1);
      expect(r.decisionsFile, name).toBeNull();
      expect(
        r.episode.some((e) => e.event === "harness-fault"),
        name,
      ).toBe(false);
      const last = r.episode.at(-1) as {
        event: string;
        code: string;
        elapsedS: number;
        steps: number;
      };
      expect(last, name).toMatchObject({
        event: "budget-exhausted",
        code: "TASK_TIME_EXHAUSTED",
        steps: 1,
      });
      expect(last.elapsedS, name).toBeGreaterThanOrEqual(3);
      expect(last.elapsedS, name).toBeLessThan(15);
      expect(r.relayDirsLeft, name).toEqual([]);
    }
  });

  type ClockCase = {
    error: [string, string] | null;
    returned?: [string, unknown[]];
    eventsSeen: number;
    elapsedS: number;
    sessionClosed: boolean;
    replies: unknown[];
    episode: { event: string; code?: string }[] | null;
    after: [string, unknown[]] | null;
  };

  it("#1122: the task clock ends the turn on every event, not only when the wait times out: a stream of free screenshot calls, refused actions or init lines never outlives it", () => {
    const c = R.taskClock as Record<string, ClockCase>;
    for (const name of ["screenshots", "refused", "inits"]) {
      const r = c[name] as ClockCase;
      // The clock is 60 s and moves one second per event: the turn ends at the clock, not at
      // the session's cap of 5000 events (EVENTS_NEVER_STOPPED).
      expect(r.error, name).toBeNull();
      expect(r.returned, name).toEqual(["", []]);
      expect(r.eventsSeen, name).toBe(60);
      expect(r.elapsedS, name).toBe(60);
      expect(r.sessionClosed, name).toBe(true);
      expect(r.episode?.at(-1), name).toMatchObject({
        event: "budget-exhausted",
        code: "TASK_TIME_EXHAUSTED",
      });
      expect(
        r.episode?.some((e) => e.event === "harness-fault"),
        name,
      ).toBe(false);
      // Every later predict returns no action: OSWorld's loop runs out and scores the end state.
      expect(r.after, name).toEqual(["", []]);
    }
    // The call that came in after the clock is answered with the episode's end, never run.
    expect(c.screenshots?.replies.at(-2)).toEqual({
      content: [{ type: "text", text: "SHIM_ERROR EPISODE_ENDED" }],
      isError: true,
    });
  });

  it("#1122: a turn's end taken after the clock ran out is the clock's, never a DONE (no DONE check after the clock); a harness fault that comes in after the clock is still a harness fault", () => {
    const c = R.taskClock as Record<string, ClockCase>;
    const late = c.lateResult as ClockCase;
    expect(late.error).toBeNull();
    expect(late.returned).toEqual(["", []]);
    expect(late.episode?.at(-1)).toMatchObject({
      event: "budget-exhausted",
      code: "TASK_TIME_EXHAUSTED",
    });
    expect(late.after).toEqual(["", []]);
    expect(c.lateErrorResult?.error).toEqual(["HarnessFault", "CLAUDE_TURN_ERROR"]);
    expect(c.lateShimFault?.error).toEqual(["HarnessFault", "RELAY_UNAVAILABLE"]);
    for (const name of ["lateErrorResult", "lateShimFault"])
      expect(
        (c[name] as ClockCase).episode?.some((e) => e.event === "budget-exhausted"),
        name,
      ).toBe(false);
  });

  type GatedClockCase = {
    returned: [string, unknown[]];
    after: [string, unknown[]] | null;
    closed: boolean;
    calls: unknown[][];
    gateChecks: number;
    decisions: { verdict: string; accepted: boolean }[] | null;
    episode: { event: string; code?: string }[];
  };
  const captureCalls = [["capture", 99]];
  const gateCalls = [...captureCalls, ["gate", 99.25, 0.75]];

  it.each([
    ["captureLate", captureCalls],
    ["captureAtDeadline", captureCalls],
    ["gateLate", gateCalls],
    ["gateAtDeadline", gateCalls],
  ])("ends the evidence task when %s, without acceptance or DONE", (name, calls) => {
    const r = R.gatedTaskClock[name] as GatedClockCase;
    expect(r.calls).toEqual(calls);
    expect(r.gateChecks).toBe(calls.length - 1);
    expect(r.returned).toEqual(["", []]);
    expect(r.decisions).toBeNull();
    expect(r.closed).toBe(true);
    expect(r.after).toEqual(["", []]);
    expect(r.episode.filter((e) => e.event === "budget-exhausted")).toEqual([
      expect.objectContaining({ code: "TASK_TIME_EXHAUSTED" }),
    ]);
  });

  it("persists acceptance and forwards DONE when capture and verification finish within 100 s", () => {
    const r = R.gatedTaskClock.withinBudget as GatedClockCase;
    expect(r.calls).toEqual(gateCalls);
    expect(r.gateChecks).toBe(1);
    expect(r.returned).toEqual(["Done.", [{ action_type: "DONE", raw_response: "Done." }]]);
    expect(r.decisions).toEqual([expect.objectContaining({ verdict: "verified", accepted: true })]);
    expect(r.closed).toBe(false);
  });

  it("every route record carries the steps used and the wall time so far (what the first plumbing trial measures)", () => {
    const ep = (R.arms["gate-before-done"] as ArmRun).episode as {
      event: string;
      steps: number;
      elapsedS: number;
    }[];
    for (const e of ep) {
      expect(Number.isInteger(e.steps)).toBe(true);
      expect(typeof e.elapsedS).toBe("number");
    }
    expect(ep.map((e) => e.event)).toEqual(["start", "init", "turn-end", "turn-end"]);
    expect(ep.at(-1)?.steps).toBe(4);
    const times = ep.map((e) => e.elapsedS);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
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
    command: rec.command,
    envNames: rec.envNames,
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
      claudeExecutable: R.realClaude,
      envNames: ["HOME", "LANG", "PATH"],
    });
    expect(rec).toEqual({ ...built.plan, command: built.command });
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
      // B2: the verifier's probes, as the record would show them, and their variants.
      [
        "an env prefix carrying paid-route names",
        {
          ...base,
          command: [
            "/usr/bin/env",
            "ANTHROPIC_API_KEY=dummy",
            "ANTHROPIC_BASE_URL=http://x",
            "CLAUDE_CODE_USE_BEDROCK=1",
            ...base.command,
          ],
        },
        "command",
      ],
      [
        "--settings with an env block, in the command",
        {
          ...base,
          command: [base.command[0] as string, "--settings", '{"env":{}}', ...argv],
        },
        "command",
      ],
      [
        "--settings with an env block, in the argv too",
        {
          ...withArgv([...argv, "--settings", '{"env":{"ANTHROPIC_API_KEY":"x"}}']),
          command: [
            base.command[0] as string,
            ...argv,
            "--settings",
            '{"env":{"ANTHROPIC_API_KEY":"x"}}',
          ],
        },
        "--settings",
      ],
      ["a relative claude", { ...base, command: ["claude", ...argv] }, "command"],
      ["another executable", { ...base, command: ["/usr/bin/node", ...argv] }, "command"],
      [
        "an unnormalised claude path",
        { ...base, command: ["/opt/x/../x/claude", ...argv] },
        "command",
      ],
      ["no command recorded", { ...base, command: [] }, "command"],
      [
        "a command whose argv is not the audited one",
        { ...base, command: [base.command[0] as string, ...argv, "--model", "x"] },
        "command",
      ],
      ["a paid-route env name", { ...base, envNames: ["HOME", "ANTHROPIC_API_KEY"] }, "env"],
      ["an unlisted env name", { ...base, envNames: ["HOME", "PATH", "MYCO_UNRELATED"] }, "env"],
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

  it("N5: DoneGate built directly with no recorder refuses in every arm, as wrap_agent does", () => {
    const want =
      "every arm needs the run's decision recorder: DONE decisions are persisted in the run directory (#954)";
    expect(R.doneGateWithoutRecorder).toEqual({
      "no-gate": want,
      "gate-before-done": want,
      "self-check": want,
      "self-check-rules": want,
    });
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
      // V16 and V12: a symlinked run directory or decisions directory; nothing written there.
      runDirSymlink: "RUN_DIR_INVALID",
      decisionsDirSymlink: "DECISIONS_DIR_INVALID",
      elsewhereWritten: [],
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
    "hashlib", // #1191: the document capture hashes each copy it records.
    "json",
    "os",
    "queue",
    "re",
    "shutil",
    "signal", // #1130 handles runner SIGTERM and SIGINT.
    "socket",
    "subprocess",
    "sys",
    "tempfile",
    "threading",
    "time",
    "myco_document_targets",
    "myco_osworld_shim",
    "myco_profile_capture",
    "myco_run_record",
    "xml.etree.ElementTree",
  ]);
  /** The evaluator, its outputs and ground truth; the gate, its oracle and the hook. */
  const FORBIDDEN =
    /desktop_env|evaluat|result\.txt|\bgold\b|cache_dir|task_config|evaluation_examples|oracle|myco_done_gate|import\s+mm_agents|anthropic\s+import|requests|urllib|http\.client/;

  it("has the route, task setup and profile capture files", () => {
    expect(files.sort()).toEqual([
      "myco_claude_code_agent.py",
      // #1191: arm (b)'s document capture and seed seal, and its generated target table.
      "myco_document_capture.py",
      "myco_document_targets.py",
      "myco_impress_setup.py",
      "myco_osworld_shim.py",
      "myco_profile_capture.py",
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
