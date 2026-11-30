"""Scenario driver for test/benchmark/osworld-claude-code.test.ts (#954; fakes only).

    python3 -I osworld_claude_code_check.py <adapter_dir> <hook_dir> <work_dir>

Runs the $0 headless Claude Code adapter (src/osworld-route) inside the shape of
OSWorld's own loop (lib_run_single.run_single_example: reset, predict, env.step per action,
evaluate), wrapped by the real DONE gate hook (src/gate-hooks/osworld/myco_done_gate.py) in each
arm, with a fake environment, a fake stdio gate server and a fake ``claude`` executable
(test/benchmark/fake_claude_code.py) that talks MCP to the real ``myco-osworld`` shim over the
real relay socket. No model, no network, no VM. It writes <work_dir>/report.json; the
TypeScript test makes every assertion.
"""

import ast
import json
import os
import shutil
import sys
import tempfile

ADAPTER, HOOK, WORK = sys.argv[1], sys.argv[2], sys.argv[3]
sys.path.insert(0, ADAPTER)
sys.path.insert(0, HOOK)
import myco_claude_code_agent as route  # noqa: E402
import myco_done_gate as hook  # noqa: E402
import myco_osworld_shim as shim  # noqa: E402
import myco_run_record as rec  # noqa: E402

FAKE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake_claude_code.py")
INSTRUCTION = "Make the title of slide 1 bold and save the presentation."
# The parent environment the route is started from: it holds paid-route names (dummy values,
# never a real key) that must never reach the claude process.
PARENT_ENV = {"HOME": WORK, "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "C.UTF-8",
              "ANTHROPIC_API_KEY": "dummy-not-a-key", "CLAUDE_CODE_USE_BEDROCK": "1",
              "ANTHROPIC_BASE_URL": "http://127.0.0.1:9", "MYCO_UNRELATED": "x"}
report = {}

CLICK = {"call": "computer", "input": {"action": "left_click", "coordinate": [100, 200]}}
TYPE = {"call": "computer", "input": {"action": "type", "text": "Title"}}
SAVE = {"call": "computer", "input": {"action": "key", "text": "ctrl+s"}}
SHOT = {"call": "screenshot", "input": {}}
BAD = {"call": "computer", "input": {"action": "left_click", "coordinate": [99999, 1]}}
TURNS = [[SHOT, CLICK, BAD, TYPE, SAVE, {"final": "I made the title bold and saved."}],
         [CLICK, {"final": "Checked again; done."}]]


class FakeEnv:
    """DesktopEnv.step's contract: DONE/FAIL end the episode, WAIT is a no-op."""

    def __init__(self):
        self.received = []
        self.n = 0
        self.vm_ip = "127.0.0.1"
        self.evaluations = 0

    def reset(self, task_config=None):
        self.n = 0

    def obs(self):
        return {"screenshot": ("screen-%d" % self.n).encode()}

    def step(self, action, pause=2):
        self.received.append(action)
        self.n += 1
        kind = action.get("action_type") if isinstance(action, dict) else action
        return self.obs(), 0, kind in ("DONE", "FAIL"), {}

    def evaluate(self):
        self.evaluations += 1
        return 1.0


def local_loop(agent, env, max_steps):
    """The shape of lib_run_single.run_single_example's loop."""
    env.reset(task_config={"id": "t"})
    agent.reset(vm_ip=env.vm_ip)
    obs = env.obs()
    done = False
    step_idx = 0
    while not done and step_idx < max_steps:
        _response, actions = agent.predict(INSTRUCTION, obs)
        for action in actions:
            obs, _reward, done, _info = env.step(action, 0)
            if done:
                break
        step_idx += 1
    return env.evaluate()


def fresh_dir(name):
    d = os.path.join(WORK, name)
    shutil.rmtree(d, ignore_errors=True)
    os.makedirs(d)
    return d


def fake_claude(run_dir, turns, server_env=None):
    script = os.path.join(run_dir, "fake-script.json")
    log = os.path.join(run_dir, "fake-report.jsonl")
    with open(script, "w", encoding="utf-8") as f:
        json.dump({"report": log, "turns": turns, "serverEnv": server_env or {}}, f)
    return [sys.executable, FAKE, script], log


def read_jsonl(path):
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def gate_server(run_dir, replies):
    """A fake myco-gate stdio server: answers each tools/call with the next scripted reply."""
    queue_file = os.path.join(run_dir, "gate-replies.json")
    calls = os.path.join(run_dir, "gate-calls.jsonl")
    with open(queue_file, "w", encoding="utf-8") as f:
        json.dump(replies, f)
    server = os.path.join(run_dir, "gate_server.py")
    with open(server, "w", encoding="utf-8") as f:
        f.write(
            "import json, sys\n"
            "q, log = sys.argv[1], sys.argv[2]\n"
            "for line in sys.stdin:\n"
            "    m = json.loads(line)\n"
            "    if m.get('method') == 'tools/call':\n"
            "        with open(log, 'a') as g: g.write(json.dumps(m['params']['arguments']) + '\\n')\n"
            "        r = json.load(open(q)); reply = r.pop(0); json.dump(r, open(q, 'w'))\n"
            "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result':"
            " {'content': [], 'structuredContent': reply, 'isError': False}}), flush=True)\n")
    return [sys.executable, "-I", server, queue_file, calls], calls


def reply(verdict, accepted, codes):
    return {"apiVersion": "myco.gate/v1", "verdict": verdict, "accepted": accepted,
            "reasonCodes": codes, "reasons": ["PROSE THE AGENT MUST NEVER SEE"],
            "corrections": [{"kind": "target-value", "requested": "SECRET CORRECTION"}]}


def no_desktop(_vm_path):
    raise RuntimeError("no desktop in this test: the dump is unavailable")


def run_arm(arm, turns=TURNS, replies=None, max_steps=15, turn_timeout_s=10, server_env=None,
            name=None):
    run_dir = fresh_dir("arm-" + (name or arm))
    command, log = fake_claude(run_dir, turns, server_env)
    agent = route.ClaudeCodeAgent(run_dir, "claude-opus-5-5", 30, claude_command=command,
                                  environ=PARENT_ENV, turn_timeout_s=turn_timeout_s)
    gate_argv, calls = (gate_server(run_dir, replies) if arm == "gate-before-done"
                        else (None, None))
    controller = hook.ControllerHandle(no_desktop, "fleet@sha256:" + "a" * 64)
    run_id = "plumb-" + arm
    wrapped = hook.wrap_agent(agent, arm, gate_argv, task_id="ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
                              run_id=run_id, controller=controller)
    env = FakeEnv()
    out = {"error": None}
    try:
        out["score"] = local_loop(wrapped, env, max_steps)
    except Exception as exc:  # noqa: BLE001 - recorded for the test
        out["error"] = [type(exc).__name__, str(exc)]
    finally:
        agent.close()
    out["envActions"] = env.received
    out["evaluations"] = env.evaluations
    out["fake"] = read_jsonl(log)
    out["decisionsFile"] = read_jsonl(rec.decisions_path(run_dir, run_id))
    out["decisions"] = wrapped.decisions
    out["gateCalls"] = read_jsonl(calls) if calls else None
    out["episode"] = read_jsonl(os.path.join(run_dir, "claude-code", run_id, "episode.jsonl"))
    with open(os.path.join(run_dir, "claude-code", run_id, "launch.json"), encoding="utf-8") as f:
        out["launch"] = json.load(f)
    with open(os.path.join(run_dir, "claude-code", run_id, "mcp.json"), encoding="utf-8") as f:
        out["mcpJson"] = f.read()
    out["relayDirsLeft"] = sorted(d for d in os.listdir(tempfile.gettempdir())
                                  if d.startswith(route.SOCKET_DIR_PREFIX))
    return out


report["arms"] = {
    "no-gate": run_arm("no-gate"),
    "gate-before-done": run_arm("gate-before-done", replies=[
        reply("refuted", False, ["ORACLE_FAIL", "TARGET_MISMATCH"]),
        reply("verified", True, ["ORACLE_PASS"])]),
    "self-check": run_arm("self-check"),
}
report["feedbackText"] = hook.feedback_text("refuted", ["ORACLE_FAIL", "TARGET_MISMATCH"])
report["reverifyText"] = hook.reverify_text(None)
report["childEnvKeys"] = list(route.CHILD_ENV_KEYS)
report["paidRouteEnv"] = list(route.PAID_ROUTE_ENV)

# Harness faults: the session exits mid-turn, ends its turn in error, or never ends it.
report["faults"] = {
    "exited": run_arm("no-gate", turns=[[CLICK, {"exit": 3}]]),
    "errorResult": run_arm("no-gate", turns=[[CLICK, {"errorResult": True}]]),
    "timeout": run_arm("no-gate", turns=[[CLICK, {"sleep": 30}]], turn_timeout_s=2),
    "gateExited": run_arm("gate-before-done", turns=[[CLICK, {"exit": 3}]],
                          replies=[reply("verified", True, ["ORACLE_PASS"])]),
}
# A shim that reports another trial's run id: the adapter answers with a code and acts on
# nothing for it.
report["wrongRun"] = run_arm("no-gate", turns=[[CLICK, SHOT, {"final": "done"}]],
                             server_env={shim.RUN_ENV: "another-trial"}, name="wrong-run")

# The shim's own step budget (each computer call is a step; screenshots are free).
budget_dir = fresh_dir("budget")
command, log = fake_claude(budget_dir, [[CLICK, SHOT, CLICK, CLICK, {"final": "done"}]])
agent = route.ClaudeCodeAgent(budget_dir, "claude-opus-5-5", 2, claude_command=command,
                              environ=PARENT_ENV)
wrapped = hook.wrap_agent(agent, "no-gate", None, task_id="t1", run_id="budget-1")
env = FakeEnv()
try:
    local_loop(wrapped, env, 15)
finally:
    agent.close()
report["budget"] = {"envActions": env.received, "fake": read_jsonl(log)}

# The paid-route refusal is checked after the allowlist, so a widened allowlist still fails.
report["childEnv"] = sorted(route.child_env(PARENT_ENV))
_saved = route.CHILD_ENV_KEYS
route.CHILD_ENV_KEYS = _saved + ("ANTHROPIC_API_KEY",)
try:
    route.child_env(PARENT_ENV)
    report["widenedAllowlist"] = "started"
except route.PaidRouteRefused as exc:
    report["widenedAllowlist"] = str(exc)
finally:
    route.CHILD_ENV_KEYS = _saved

# The action mapping: every supported action, every refusal, and no code injection.
SCREEN = (1920, 1080)
cases = {
    "left_click": {"action": "left_click", "coordinate": [10, 20]},
    "right_click": {"action": "right_click", "coordinate": [10, 20]},
    "middle_click": {"action": "middle_click", "coordinate": [10, 20]},
    "double_click": {"action": "double_click", "coordinate": [10, 20]},
    "triple_click": {"action": "triple_click", "coordinate": [10, 20]},
    "mouse_move": {"action": "mouse_move", "coordinate": [1919, 1079]},
    "drag": {"action": "left_click_drag", "start_coordinate": [1, 2], "coordinate": [3, 4]},
    "type": {"action": "type", "text": "hello"},
    "key_single": {"action": "key", "text": "Return"},
    "key_combo": {"action": "key", "text": "ctrl+shift+s"},
    "key_super": {"action": "key", "text": "super"},
    "scroll_up": {"action": "scroll", "coordinate": [5, 6], "scroll_direction": "up",
                  "scroll_amount": 4},
    "scroll_down": {"action": "scroll", "coordinate": [5, 6], "scroll_direction": "down"},
    "scroll_left": {"action": "scroll", "coordinate": [5, 6], "scroll_direction": "left",
                    "scroll_amount": 2},
    "wait": {"action": "wait"},
    "off_screen_x": {"action": "left_click", "coordinate": [1920, 5]},
    "off_screen_neg": {"action": "left_click", "coordinate": [-1, 5]},
    "float_coord": {"action": "left_click", "coordinate": [1.5, 5]},
    "bool_coord": {"action": "left_click", "coordinate": [True, 5]},
    "no_coord": {"action": "left_click"},
    "unknown_key": {"action": "key", "text": "ctrl+hyper"},
    "empty_text": {"action": "type", "text": ""},
    "long_text": {"action": "type", "text": "x" * 2001},
    "bad_scroll": {"action": "scroll", "coordinate": [5, 6], "scroll_direction": "sideways"},
    "bad_amount": {"action": "scroll", "coordinate": [5, 6], "scroll_direction": "up",
                   "scroll_amount": 0},
    "unsupported": {"action": "cursor_position"},
    "not_object": ["left_click"],
}
mapping = {}
for name, args in cases.items():
    try:
        mapping[name] = {"command": route.computer_action(args, SCREEN)}
    except route.ActionRefused as exc:
        mapping[name] = {"refused": str(exc)}
report["mapping"] = mapping
NASTY = "a'); import os; os.system('rm -rf ~') #\n\"\\ \u00e9"
nasty = route.computer_action({"action": "type", "text": NASTY}, SCREEN)
try:
    tree = ast.parse(nasty)
    call = tree.body[0].value
    report["injection"] = {
        "statements": len(tree.body),
        "func": ast.unparse(call.func),
        "literalRoundTrip": ast.literal_eval(call.args[0]) == NASTY,
    }
except (SyntaxError, ValueError, AttributeError, IndexError) as exc:
    report["injection"] = {"unparseable": type(exc).__name__}
nasty_key = None
try:
    route.computer_action({"action": "key", "text": "ctrl+'); import os; ('"}, SCREEN)
except route.ActionRefused as exc:
    nasty_key = str(exc)
report["injectionKey"] = nasty_key

# The shim on its own: binding, budget, unknown tools, codes-only errors.
sent = []
s = shim.Shim("/relay", "run-1", 1, send=lambda *a: sent.append(a) or {"content": [],
                                                                     "isError": False})
report["shim"] = {
    "binding": {
        "ok": shim.binding(["shim.py", "/r.sock", "mcp"],
                           {shim.RUN_ENV: "r", shim.STEP_BUDGET_ENV: "3"}),
        "noRun": shim.binding(["shim.py", "/r.sock", "mcp"], {shim.STEP_BUDGET_ENV: "3"}),
        "zeroBudget": shim.binding(["shim.py", "/r.sock", "mcp"],
                                   {shim.RUN_ENV: "r", shim.STEP_BUDGET_ENV: "0"}),
        "flagArg": shim.binding(["shim.py", "--relay", "mcp"],
                                {shim.RUN_ENV: "r", shim.STEP_BUDGET_ENV: "3"}),
        "noMcp": shim.binding(["shim.py", "/r.sock"],
                              {shim.RUN_ENV: "r", shim.STEP_BUDGET_ENV: "3"}),
    },
    "first": s.call("computer", {"action": "left_click", "coordinate": [1, 1]}),
    "freeShot": s.call("computer", {"action": "screenshot"}),
    "screenshotTool": s.call("screenshot", {}),
    "overBudget": s.call("computer", {"action": "left_click", "coordinate": [1, 1]}),
    "unknown": s.call("bash", {"command": "cat /etc/passwd"}),
    "relayed": [list(a[2:4]) for a in sent],
    "tools": [t["name"] for t in shim.TOOLS],
    "listReply": s.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})["result"]["tools"],
    "unknownMethod": s.handle({"jsonrpc": "2.0", "id": 2, "method": "resources/list"}),
    "notification": s.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}),
    "relayDown": shim.relay(os.path.join(WORK, "no-such.sock"), "run-1", "screenshot", {}),
}
_answers = [{"content": [{"type": "text", "text": "SHIM_ERROR KEY_UNKNOWN"}], "isError": True},
            {"content": [], "isError": False},
            {"content": [], "isError": False}]
s2 = shim.Shim("/relay", "run-1", 1, send=lambda *a: _answers.pop(0))
report["shim"]["refusedNotCounted"] = [
    s2.call("computer", {"action": "key", "text": "hyper"})["isError"],
    s2.call("computer", {"action": "left_click", "coordinate": [1, 1]})["isError"],
    s2.call("computer", {"action": "left_click", "coordinate": [1, 1]}),
]

# The recorder: one trial, in order, closed codes-only shapes, never over an old file.
rec_dir = fresh_dir("recorder")
r = rec.DecisionRecorder(rec_dir, "task-1", "run-1")
GOOD = {"verdict": "refuted", "accepted": False, "reasonCodes": ["ORACLE_FAIL"],
        "arm": "gate-before-done", "taskId": "task-1", "runId": "run-1", "seq": 1}


def refusal(fn):
    try:
        fn()
        return None
    except rec.RecordRefused as exc:
        return str(exc)


refusals = {
    "otherTrial": refusal(lambda: r(dict(GOOD, runId="run-2"))),
    "seqGap": refusal(lambda: r(dict(GOOD, seq=2))),
    "prose": refusal(lambda: r(dict(GOOD, reasons=["expected 42"]))),
    "badCode": refusal(lambda: r(dict(GOOD, reasonCodes=["expected 42 in B2"]))),
    "acceptedRefuted": refusal(lambda: r(dict(GOOD, accepted=True))),
    "noGateArm": refusal(lambda: r(dict(GOOD, arm="no-gate"))),
    "badProbe": refusal(lambda: r({"selfCheck": "reverify", "accepted": False,
                                   "reasonCodes": [], "probe": "ok; cat gold",
                                   "arm": "self-check", "taskId": "task-1", "runId": "run-1",
                                   "seq": 1})),
    "relativeDir": refusal(lambda: rec.DecisionRecorder("runs/x", "t", "r")),
    "badRunId": refusal(lambda: rec.DecisionRecorder(rec_dir, "t", "../escape")),
}
r(GOOD)
r(dict(GOOD, seq=2, verdict="verified", accepted=True, reasonCodes=["ORACLE_PASS"]))
again = rec.DecisionRecorder(rec_dir, "task-1", "run-1")
refusals["existingFile"] = refusal(lambda: again(GOOD))
report["recorder"] = {"refusals": refusals,
                      "lines": read_jsonl(rec.decisions_path(rec_dir, "run-1"))}


class Agent:
    def __init__(self):
        self.messages = []

    def reset(self, *a, **k):
        pass

    def predict(self, instruction, obs=None):
        return "done", [{"action_type": "DONE", "raw_response": "done"}]


class Gate:
    def check(self, request):
        return {"apiVersion": "myco.gate/v1", "verdict": "verified", "accepted": True,
                "reasonCodes": ["ORACLE_PASS"]}


def boom(entry):
    raise OSError("disk full")


g = hook.DoneGate(Agent(), "gate-before-done", gate=Gate(), task_id="t", run_id="r",
                  recorder=boom)
try:
    report["unrecorded"] = {"returned": g.predict("x", {})}
except hook.DecisionNotRecorded as exc:
    report["unrecorded"] = {"raised": str(exc), "inMemory": g.decisions}
try:
    hook.wrap_agent(Agent(), "no-gate", None, "t", "r")
    report["wrapWithoutRecorder"] = "started"
except ValueError as exc:
    report["wrapWithoutRecorder"] = str(exc)
try:
    hook.DoneGate(Agent(), "no-gate", recorder="not callable")
    report["notCallableRecorder"] = "started"
except ValueError as exc:
    report["notCallableRecorder"] = str(exc)
report["unboundPredict"] = None
try:
    route.ClaudeCodeAgent(WORK, "m", 3, environ=PARENT_ENV).predict("x", {})
except route.HarnessFault as exc:
    report["unboundPredict"] = str(exc)

# The exact launch the adapter records, for the TypeScript audit (src/integrity/osworld-shim.ts).
la = route.ClaudeCodeAgent(fresh_dir("launch"), "claude-opus-5-5", 30, python="/usr/bin/python3")
la.myco_bind_trial("ef9d12bd-bcee-4ba0-a40e-918400f43ddf", "plumb-1")
report["launchRecord"] = la.launch_record("/tmp/myco-shim-x/relay.sock")
report["launchMcpText"] = route.mcp_config_text({"mcpServers": report["launchRecord"]["mcpServers"]})
report["shimFile"] = route.SHIM_FILE
report["constants"] = {"server": shim.SERVER_NAME, "runEnv": shim.RUN_ENV,
                       "budgetEnv": shim.STEP_BUDGET_ENV, "tools": list(shim.TOOL_NAMES),
                       "allowed": list(route.ALLOWED_TOOLS), "route": route.ROUTE,
                       "routeSchema": route.ROUTE_SCHEMA, "systemPrompt": route.SYSTEM_PROMPT,
                       "gateCheckSchema": rec.GATE_CHECK_SCHEMA,
                       "selfCheckSchema": rec.SELF_CHECK_SCHEMA,
                       "decisionsDir": rec.DECISIONS_DIR}

with open(os.path.join(WORK, "report.json"), "w", encoding="utf-8") as f:
    json.dump(report, f, indent=1, default=str)
