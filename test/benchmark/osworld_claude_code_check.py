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
import queue
import shutil
import socket
import stat
import sys
import tempfile
import threading
import time
import types
from unittest.mock import patch

ADAPTER, HOOK, WORK = sys.argv[1], sys.argv[2], sys.argv[3]


class PaidClientTrap:
    """Lead ruling (a): the paid client cannot be reached. Installed BEFORE the route and the hook
    are imported: any import of the Anthropic SDK or of OSWorld's stock agent package fails closed
    and is recorded, for the whole run of every arm below."""

    PAID = ("anthropic", "mm_agents")

    def __init__(self):
        self.attempts = []

    def find_spec(self, name, path=None, target=None):
        if name.split(".")[0] in self.PAID:
            self.attempts.append(name)
            raise ImportError("PAID_CLIENT_UNREACHABLE")
        return None


TRAP = PaidClientTrap()
for _name in list(sys.modules):
    if _name.split(".")[0] in PaidClientTrap.PAID:
        del sys.modules[_name]
sys.meta_path.insert(0, TRAP)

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
              "ANTHROPIC_BASE_URL": "http://127.0.0.1:9", "CLAUDE_CODE_OAUTH_TOKEN": "dummy",
              "ANTHROPIC_CUSTOM_HEADERS": "x-dummy: 1", "CLAUDE_CODE_USE_FOUNDRY": "1",
              "AWS_SECRET_ACCESS_KEY": "dummy", "MYCO_UNRELATED": "x"}
report = {}
# Relay directories some other process left behind are not this run's (only new ones count).
RELAY_DIRS_BEFORE = frozenset(os.listdir(tempfile.gettempdir()))

CLICK = {"call": "computer", "input": {"action": "left_click", "coordinate": [100, 200]}}
TYPE = {"call": "computer", "input": {"action": "type", "text": "Title"}}
SAVE = {"call": "computer", "input": {"action": "key", "text": "ctrl+s"}}
SHOT = {"call": "screenshot", "input": {}}
BAD = {"call": "computer", "input": {"action": "left_click", "coordinate": [99999, 1]}}
TURNS = [[SHOT, CLICK, BAD, TYPE, SAVE, {"final": "I made the title bold and saved."}],
         [CLICK, {"final": "Checked again; done."}]]


class FakeEnv:
    """DesktopEnv.step's contract: DONE/FAIL end the episode, WAIT is a no-op.

    ``blank_from``: from that observation on, the observation has no screenshot (a broken
    environment, the harness's fault)."""

    def __init__(self, blank_from=None):
        self.received = []
        self.n = 0
        self.vm_ip = "127.0.0.1"
        self.evaluations = 0
        self.blank_from = blank_from

    def reset(self, task_config=None):
        self.n = 0

    def obs(self):
        if self.blank_from is not None and self.n >= self.blank_from:
            return {"screenshot": None}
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


def claude_wrapper(folder, script):
    """One executable file named ``claude`` that runs the fake with its script: the route runs
    exactly one absolute path named claude, with no argument of its own."""
    bin_dir = os.path.join(folder, "bin")
    os.makedirs(bin_dir, exist_ok=True)
    path = os.path.join(bin_dir, "claude")
    with open(path, "w", encoding="utf-8") as f:
        f.write("#!%s -I\nimport runpy, sys\nsys.argv = [%r, %r] + sys.argv[1:]\n"
                "runpy.run_path(%r, run_name='__main__')\n" % (sys.executable, FAKE, script, FAKE))
    os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


def fake_claude(run_dir, turns, server_env=None, **extra):
    script = os.path.join(run_dir, "fake-script.json")
    log = os.path.join(run_dir, "fake-report.jsonl")
    with open(script, "w", encoding="utf-8") as f:
        json.dump(dict({"report": log, "turns": turns, "serverEnv": server_env or {}}, **extra), f)
    return claude_wrapper(run_dir, script), log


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


class NoCapture:
    """Stands in for the runner patch's GuestProfile (#1092): arm gate-before-done binds it and
    calls the bound capture on each DONE. The gate here is a fake that reads nothing; the real
    capture is covered in test/benchmark/osworld-profile-capture.test.ts."""

    def bind(self, task_id, run_id, evidence_root):
        return lambda entry: None


def run_arm(arm, turns=TURNS, replies=None, max_steps=15, turn_timeout_s=10, server_env=None,
            name=None, task_timeout_s=1800, init_grace_s=10, blank_from=None, **fake_extra):
    run_dir = fresh_dir("arm-" + (name or arm))
    command, log = fake_claude(run_dir, turns, server_env, **fake_extra)
    agent = route.ClaudeCodeAgent(run_dir, "claude-opus-5-5", 30, claude_command=command,
                                  environ=PARENT_ENV, turn_timeout_s=turn_timeout_s,
                                  task_timeout_s=task_timeout_s, init_grace_s=init_grace_s)
    gate_argv, calls = (gate_server(run_dir, replies) if arm == "gate-before-done"
                        else (None, None))
    controller = hook.ControllerHandle(no_desktop, "fleet@sha256:" + "a" * 64)
    run_id = "plumb-" + arm
    if gate_argv is not None:
        gate_argv = gate_argv + ["--evidence-root", run_dir]
    wrapped = hook.wrap_agent(agent, arm, gate_argv, task_id="ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
                              run_id=run_id, controller=controller, profile=NoCapture())
    env = FakeEnv(blank_from)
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
                                  if d.startswith(route.SOCKET_DIR_PREFIX)
                                  and d not in RELAY_DIRS_BEFORE)
    out["claude"] = command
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
# B1 (#962 round 1): harness faults the round-1 route turned into graded agent outcomes. Each
# must end the episode with no evaluation, no result and a recorded harness-fault event.
report["harnessFaults"] = {
    # A shim bound to another trial's run id (a misbound harness).
    "wrongRun": run_arm("no-gate", turns=[[CLICK, SHOT, {"final": "done"}]],
                        server_env={shim.RUN_ENV: "another-trial"}, name="wrong-run"),
    # A relayed call that names a tool the shim does not serve (V1: the adapter's own check).
    "wrongTool": run_arm("no-gate", turns=[[CLICK, {"relay": {
        "runId": "plumb-no-gate", "tool": "bash", "input": {"command": "id"}}},
        {"final": "done"}]], name="wrong-tool"),
    # A relay request the adapter cannot read.
    "badRequest": run_arm("no-gate", turns=[[CLICK, {"relay": "not json"}, {"final": "done"}]],
                          name="bad-request"),
    # A screenshot call on an observation with no screenshot.
    "noScreenshot": run_arm("no-gate", turns=[[SHOT, {"final": "done"}]], blank_from=0,
                            name="no-screenshot"),
    # An action whose next observation has no screenshot.
    "noScreenshotAfterAction": run_arm("no-gate", turns=[[CLICK, CLICK, {"final": "done"}]],
                                       blank_from=1, name="no-screenshot-after"),
    # A shim that cannot reach the relay (RELAY_UNAVAILABLE): seen in the session's tool results.
    "relayDown": run_arm("no-gate", turns=[[SHOT, CLICK, {"final": "done"}]],
                         relayPath=os.path.join(WORK, "no-such-relay.sock"), name="relay-down"),
    # The same in the gate arm: no gate call, no decision.
    "relayDownGate": run_arm("gate-before-done", turns=[[SHOT, {"final": "done"}]],
                             replies=[reply("verified", True, ["ORACLE_PASS"])],
                             relayPath=os.path.join(WORK, "no-such-relay.sock"),
                             name="relay-down-gate"),
}


# #1072 (the #962 fold): the race in Session._accept on a relay request the adapter cannot read.
# The accept thread closes that connection and queues its harness fault; the close unblocks the
# relay client, whose session goes on to print a turn's `result`, which the stdout reader thread
# queues. If the close came first, the `result` could be queued first and graded as a DONE. This
# arm holds that gap open deterministically, with no sleep: the session's own code runs unchanged,
# but the connection's close() in the accept thread returns only once the client's `result` is in
# the event queue (or the session has ended). So whatever the adapter queues after its close is
# queued after the `result`: the worst interleaving, every run.
GAP_HOLD_S = 10  # an upper bound only: the result is queued within milliseconds of the close.
GAP_SESSIONS = []


class GapQueue(queue.Queue):
    """The session's event queue, watched: every kind put, in order, and when a result came in."""

    def __init__(self):
        super().__init__()
        self.kinds = []
        self.result_in = threading.Event()

    def put(self, item, *args, **kwargs):
        self.kinds.append(item[0])
        super().put(item, *args, **kwargs)
        if item[0] == "result":
            self.result_in.set()


class GapConn:
    """A relay connection whose close(), in the accept thread, holds the gap open."""

    def __init__(self, conn, session, accept_thread):
        self._conn, self._session, self._accept_thread = conn, session, accept_thread

    def __getattr__(self, name):
        return getattr(self._conn, name)

    def close(self):
        s = self._session
        if threading.current_thread() is not self._accept_thread:
            # The main thread's replies and closes are not this race: no hold.
            return self._conn.close()
        s.gap["held"] = True
        s.gap["queuedBeforeClose"] = list(s.events.kinds)
        self._conn.close()
        deadline = time.monotonic() + GAP_HOLD_S
        while not (s.events.result_in.is_set() or s.ended.is_set()):
            if time.monotonic() >= deadline:
                break
            s.events.result_in.wait(0.05)
        s.gap["heldUntil"] = ("result" if s.events.result_in.is_set()
                              else "ended" if s.ended.is_set() else "bound")
        s.released.set()
        return None


class GapListener:
    """The relay listener: each accepted connection is a GapConn; closing it ends any hold."""

    def __init__(self, sock, session):
        self._sock, self._session = sock, session

    def __getattr__(self, name):
        return getattr(self._sock, name)

    def accept(self):
        conn, addr = self._sock.accept()
        return GapConn(conn, self._session, threading.current_thread()), addr

    def close(self):
        self._session.ended.set()
        return self._sock.close()


class GapSession(route.Session):
    """route.Session with its queue and listener watched; none of its methods is overridden."""

    @property
    def events(self):
        return self._gap_events

    @events.setter
    def events(self, _fresh):
        self._gap_events = GapQueue()
        self.gap = {"held": False}
        self.ended = threading.Event()
        self.released = threading.Event()
        GAP_SESSIONS.append(self)

    @property
    def listener(self):
        return self._gap_listener

    @listener.setter
    def listener(self, sock):
        self._gap_listener = GapListener(sock, self)


def run_accept_race():
    del GAP_SESSIONS[:]
    saved = route.Session
    route.Session = GapSession
    try:
        out = run_arm("no-gate", turns=[[CLICK, {"relay": "not json"}, {"final": "done"}]],
                      name="accept-race")
    finally:
        route.Session = saved
    for s in GAP_SESSIONS:
        # The episode has ended, so a hold still open releases within one 0.05 s wait.
        if s.gap["held"]:
            s.released.wait(GAP_HOLD_S)
    out["gap"] = [dict(s.gap) for s in GAP_SESSIONS]
    out["queued"] = [list(s.events.kinds) for s in GAP_SESSIONS]
    return out


report["acceptRace"] = run_accept_race()
# B1 (#962 round 2): a shim that never connected, or died, and any other shim tool error that is
# not the agent's own code. Each is the harness's fault, never a graded DONE.
COMPUTER_TOOL = "mcp__%s__computer" % shim.SERVER_NAME
report["shimFaults"] = {
    # The init line shows myco-osworld failed and no tools; the model has nothing to call.
    "neverConnected": run_arm("no-gate", turns=[[{"final": "done"}]], shimFailed=True,
                              name="never-connected"),
    "neverConnectedGate": run_arm("gate-before-done", turns=[[{"final": "done"}]],
                                  replies=[reply("verified", True, ["ORACLE_PASS"])],
                                  shimFailed=True, name="never-connected-gate"),
    # The init line shows it connected; the first tool result is Claude Code's transport error.
    "died": run_arm("no-gate", turns=[[{"killShim": True}, SHOT, {"final": "done"}]],
                    name="died"),
    # It dies after one delivered action.
    "diedMidEpisode": run_arm("no-gate", turns=[[CLICK, {"killShim": True}, CLICK,
                                                 {"final": "done"}]], name="died-mid"),
    "diedGate": run_arm("gate-before-done", turns=[[{"killShim": True}, SHOT, {"final": "done"}]],
                        replies=[reply("verified", True, ["ORACLE_PASS"])], name="died-gate"),
    # A second server next to the shim, or a connected shim listed twice.
    "extraServer": run_arm("no-gate", turns=[[{"final": "done"}]], initMcpServers=[
        {"name": shim.SERVER_NAME, "status": "connected"}, {"name": "other", "status": "connected"}],
        name="extra-server"),
    "pendingServer": run_arm("no-gate", turns=[[{"final": "done"}]], initMcpServers=[
        {"name": shim.SERVER_NAME, "status": "pending"}], name="pending-server"),
    "noServers": run_arm("no-gate", turns=[[{"final": "done"}]], initMcpServers=None,
                         name="no-servers"),
    # Tools that are not exactly the shim's two.
    "extraTool": run_arm("no-gate", turns=[[{"final": "done"}]],
                         initTools=list(route.ALLOWED_TOOLS) + ["Bash"], name="extra-tool"),
    "missingTool": run_arm("no-gate", turns=[[{"final": "done"}]],
                           initTools=[route.ALLOWED_TOOLS[0]], name="missing-tool"),
    "duplicateTool": run_arm("no-gate", turns=[[{"final": "done"}]],
                             initTools=[route.ALLOWED_TOOLS[0]] * 2, name="duplicate-tool"),
    "nonStringTool": run_arm("no-gate", turns=[[{"final": "done"}]],
                             initTools=list(route.ALLOWED_TOOLS) + [7], name="non-string-tool"),
    "noTools": run_arm("no-gate", turns=[[{"final": "done"}]], initTools=None, name="no-tools"),
    # A shim tool error carrying a code that is not the agent's.
    "unknownCode": run_arm("no-gate", turns=[[{"toolResult": {"is_error": True, "content": [
        {"type": "text", "text": "SHIM_ERROR SOMETHING_NEW"}]}, "useName": COMPUTER_TOOL},
        {"final": "done"}]], name="unknown-code"),
    # Claude Code's MCP failure text without the error flag.
    "mcpErrorUnflagged": run_arm("no-gate", turns=[[{"toolResult": {"content": [
        {"type": "text", "text": "MCP error -32001: Request timed out"}]},
        "useName": COMPUTER_TOOL}, {"final": "done"}]], name="mcp-unflagged"),
    # An error result whose call was never seen: fails closed.
    "unmatchedError": run_arm("no-gate", turns=[[{"toolResult": {"is_error": True,
                                                                 "content": "boom"}},
                                                 {"final": "done"}]], name="unmatched"),
}
# Controls: these stay the agent's. A tool the session was never given (the shim never saw the
# call), and an agent code Claude Code prefixed, both go on to an evaluated DONE.
report["shimAgentResults"] = {
    "notGivenTool": run_arm("no-gate", turns=[[{"toolResult": {"is_error": True, "content":
        "<tool_use_error>Error: No such tool available: Bash</tool_use_error>"},
        "useName": "Bash"}, {"final": "done"}]], name="not-given-tool"),
    "prefixedAgentCode": run_arm("no-gate", turns=[[{"toolResult": {"is_error": True, "content":
        "Error: SHIM_ERROR KEY_UNKNOWN"}, "useName": COMPUTER_TOOL}, {"final": "done"}]],
        name="prefixed-agent-code"),
}
# N2: the session's init line must report the subscription login; anything else fails closed.
report["keySource"] = {
    "apiKey": run_arm("no-gate", turns=[[CLICK, {"final": "done"}]],
                      apiKeySource="ANTHROPIC_API_KEY", name="key-api"),
    "helper": run_arm("no-gate", turns=[[{"final": "done"}]], apiKeySource="apiKeyHelper",
                      name="key-helper"),
    "noInit": run_arm("no-gate", turns=[[{"final": "done"}]], noInit=True, name="no-init"),
    "noInitCall": run_arm("no-gate", turns=[[CLICK, {"final": "done"}]], noInit=True,
                          init_grace_s=2, name="no-init-call"),
}
# Ruling (b): the per-task wall clock. Running out is the agent's budget: no harness fault,
# the episode ends and the end state is scored.
report["timeUp"] = run_arm("no-gate", turns=[[CLICK, {"sleep": 30}]], task_timeout_s=3,
                           turn_timeout_s=20, name="time-up")
report["timeUpGate"] = run_arm("gate-before-done", turns=[[CLICK, {"sleep": 30}]],
                               replies=[reply("verified", True, ["ORACLE_PASS"])],
                               task_timeout_s=3, turn_timeout_s=20, name="time-up-gate")


# #1122: the task clock ends a turn whatever keeps arriving. A session (the route's own wait
# loop, unchanged) whose events never stop: each next_event returns at once with one more event
# and the clock moves on by one second. Deterministic, no sleep: a route that checks its clock
# only when the wait times out never returns here, and the session gives up after EVENT_CAP
# events (EVENTS_NEVER_STOPPED).
EVENT_CAP = 5000


class TickClock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class StreamConn:
    def __init__(self, log):
        self.log = log

    def sendall(self, data):
        self.log.append(json.loads(data.decode("utf-8")))

    def close(self):
        self.log.append("closed")


class StreamSession:
    """Stands in for route.Session: what next_event hands the loop, one event per second."""

    def __init__(self, clock, make_event):
        self.clock, self.make_event = clock, make_event
        self.pending = None
        self.idle = False
        self.init_seen = True
        self.deferred = []
        self.events_seen = 0
        self.closed = False
        self.replies = []

    def next_event(self, timeout):
        self.events_seen += 1
        if self.events_seen > EVENT_CAP:
            raise RuntimeError("EVENTS_NEVER_STOPPED")
        self.clock.t += 1.0
        return self.make_event(self)

    reply = staticmethod(route.Session.reply)

    def send_user(self, text):
        pass

    def close(self):
        self.closed = True


def stream_case(make_event, name, task_timeout_s=60):
    run_dir = fresh_dir("stream-" + name)
    clock = TickClock()
    command, _log = fake_claude(run_dir, [])
    agent = route.ClaudeCodeAgent(run_dir, "claude-opus-5-5", 30, claude_command=command,
                                  environ=PARENT_ENV, task_timeout_s=task_timeout_s,
                                  turn_timeout_s=task_timeout_s, clock=clock)
    agent.myco_bind_trial("ef9d12bd-bcee-4ba0-a40e-918400f43ddf", "plumb-stream-" + name)
    session = StreamSession(clock, make_event)
    agent._session, agent._started = session, clock()
    out = {"error": None}
    try:
        response, actions = agent.predict(INSTRUCTION, {"screenshot": b"screen"})
        out["returned"] = [response, actions]
    except Exception as exc:  # noqa: BLE001 - recorded for the test
        out["error"] = [type(exc).__name__, str(exc)]
    out["eventsSeen"] = session.events_seen
    out["elapsedS"] = clock() - 1000.0
    out["sessionClosed"] = session.closed
    out["replies"] = session.replies
    out["episode"] = read_jsonl(os.path.join(run_dir, "claude-code", agent.run_id,
                                             "episode.jsonl"))
    # After the clock: every later predict returns no action (never a new session).
    out["after"] = (list(agent.predict(INSTRUCTION, {"screenshot": b"screen"}))
                    if out["error"] is None else None)
    return out


def screenshot_call(session):
    return ("call", (StreamConn(session.replies), {
        "runId": "plumb-stream-screenshots", "tool": "screenshot", "input": {}}))


def refused_call(session):
    return ("call", (StreamConn(session.replies), {
        "runId": "plumb-stream-refused", "tool": "computer",
        "input": {"action": "left_click", "coordinate": [99999, 1]}}))


def init_line(session):
    return ("init", {"type": "system", "subtype": "init", "apiKeySource": "none",
                     "mcp_servers": [{"name": shim.SERVER_NAME, "status": "connected"}],
                     "tools": list(route.ALLOWED_TOOLS)})


def late_result(session):
    """The turn's end, taken from the queue only after the clock ran out (the clock passed 60 s
    while next_event was returning it)."""
    session.clock.t += 120.0
    return ("result", {"type": "result", "subtype": "success", "is_error": False,
                       "result": "Done.", "num_turns": 1})


def late_error_result(session):
    session.clock.t += 120.0
    return ("result", {"type": "result", "subtype": "error_during_execution", "is_error": True})


def late_shim_fault(session):
    session.clock.t += 120.0
    return ("shim-fault", "RELAY_UNAVAILABLE")


report["taskClock"] = {
    "screenshots": stream_case(screenshot_call, "screenshots"),
    "refused": stream_case(refused_call, "refused"),
    "inits": stream_case(init_line, "inits"),
    "lateResult": stream_case(late_result, "late-result"),
    # Harness faults are raised before the clock is looked at: never turned into the budget.
    "lateErrorResult": stream_case(late_error_result, "late-error-result"),
    "lateShimFault": stream_case(late_shim_fault, "late-shim-fault"),
}


def gated_clock_case(name, capture_at, gate_at):
    run_dir = fresh_dir("gated-clock-" + name)
    clock = TickClock()
    start = clock()
    command, _ = fake_claude(run_dir, [])
    agent = route.ClaudeCodeAgent(run_dir, "claude-opus-5-5", 32, claude_command=command,
                                 task_timeout_s=100, turn_timeout_s=100, clock=clock)
    calls = []

    class Profile:
        def bind(self, task_id, run_id, evidence_root):
            return self.capture

        def capture(self, request):
            calls.append(["capture", clock() - start])
            clock.t = start + capture_at

    def gate_reply(*args, timeout, **kwargs):
        calls.append(["gate", clock() - start, timeout])
        clock.t = start + gate_at
        msg = {"id": 2, "result": {"structuredContent": reply("verified", True, [])}}
        return types.SimpleNamespace(stdout=json.dumps(msg))

    run_id = "gated-clock-" + name
    wrapped = hook.wrap_agent(agent, "gate-before-done", ["gate", "--evidence-root", run_dir],
                              task_id="slide-pane", run_id=run_id, profile=Profile())
    result = {"subtype": "success", "is_error": False, "result": "Done."}
    session = StreamSession(clock, lambda _: ("result", result))
    agent._started, agent._session = start, session
    clock.t = start + 98  # StreamSession advances one second before returning DONE at 99 s.
    with (patch.object(hook.subprocess, "run", side_effect=gate_reply),
          patch.object(wrapped.gate, "check", wraps=wrapped.gate.check) as checked):
        returned = wrapped.predict(INSTRUCTION)
    after = wrapped.predict(INSTRUCTION) if not returned[1] else None
    return {
        "returned": returned, "after": after, "calls": calls, "gateChecks": checked.call_count,
        "closed": session.closed,
        "decisions": read_jsonl(rec.decisions_path(run_dir, run_id)),
        "episode": read_jsonl(os.path.join(agent.trial_dir(), "episode.jsonl")),
    }


report["gatedTaskClock"] = {
    "captureLate": gated_clock_case("capture-late", 101, 101),
    "captureAtDeadline": gated_clock_case("capture-at-deadline", 100, 100),
    "gateLate": gated_clock_case("gate-late", 99.25, 101),
    "gateAtDeadline": gated_clock_case("gate-at-deadline", 99.25, 100),
    "withinBudget": gated_clock_case("within-budget", 99.25, 99.75),
}

# Ruling (a): the stock agent never runs. wrap_agent refuses it in every arm before the episode
# starts, even when it offers a trial binding and a recorder, so its predict (the paid API) never
# runs. It lives in a module named like OSWorld's, built here because the trap refuses imports.
stock_module = types.ModuleType("stock_agents_for_test")
exec("class AnthropicAgent:\n"  # noqa: S102 - a fake stock agent, test only
     "    calls = []\n"
     "    def __init__(self):\n        self.messages = []\n"
     "    def reset(self, *a, **k):\n        pass\n"
     "    def predict(self, instruction, obs=None):\n"
     "        AnthropicAgent.calls.append('PAID_API_CALL')\n"
     "        return 'done', [{'action_type': 'DONE'}]\n"
     "    def myco_bind_trial(self, task_id, run_id):\n        return lambda entry: None\n",
     stock_module.__dict__)
stock = {}
for arm in hook.RUNNER_ARMS:
    try:
        hook.wrap_agent(stock_module.AnthropicAgent(), arm,
                        ["true"] if arm == "gate-before-done" else None, task_id="t",
                        run_id="r", controller=hook.ControllerHandle(no_desktop, "img"))
        stock[arm] = "started"
    except ValueError as exc:
        stock[arm] = str(exc)


class NamedRouteOnInstance(stock_module.AnthropicAgent):
    """A stock agent with the route's name set on the instance, not its class: refused too."""


_named = NamedRouteOnInstance()
_named.myco_model_route = route.ROUTE
try:
    hook.wrap_agent(_named, "no-gate", None, task_id="t", run_id="r")
    stock["instanceAttribute"] = "started"
except ValueError as exc:
    stock["instanceAttribute"] = str(exc)
report["stockAgent"] = {"refusals": stock, "paidCalls": list(stock_module.AnthropicAgent.calls)}
report["paidClient"] = {"attempts": list(TRAP.attempts),
                        "loaded": sorted(m for m in sys.modules
                                         if m.split(".")[0] in PaidClientTrap.PAID)}
# Positive control: the trap does catch an import of the paid client.
try:
    __import__("anthropic")
    report["paidClient"]["control"] = "imported"
except ImportError as exc:
    report["paidClient"]["control"] = str(exc)
TRAP.attempts.clear()

# B2: the claude command is exactly one absolute executable path named claude, nothing else.
real_claude = report["arms"]["no-gate"]["claude"]
cmd_dir = fresh_dir("commands")
not_claude = os.path.join(cmd_dir, "claude-wrapper")
shutil.copy(real_claude, not_claude)
# An existing, executable file named claude whose path holds whitespace (an argument could hide).
spaced_dir = os.path.join(cmd_dir, "with space")
os.makedirs(spaced_dir)
spaced_claude = os.path.join(spaced_dir, "claude")
shutil.copy(real_claude, spaced_claude)
commands = {
    "envPrefix": ["/usr/bin/env", "ANTHROPIC_API_KEY=dummy", "ANTHROPIC_BASE_URL=http://x",
                  "CLAUDE_CODE_USE_BEDROCK=1", real_claude],
    "settings": [real_claude, "--settings", '{"env": {"ANTHROPIC_API_KEY": "dummy"}}'],
    "oneElementList": [real_claude],
    "bareName": "claude",
    "relative": "bin/claude",
    "envBinary": "/usr/bin/env",
    "otherName": not_claude,
    "dotDot": os.path.join(cmd_dir, "..", "commands", "bin", "claude"),
    "missing": os.path.join(cmd_dir, "nowhere", "claude"),
    "withSpaceArgs": real_claude + " --settings x",
    "spacedDir": spaced_claude,
    "empty": "",
}
command_refusals = {}
for name, value in commands.items():
    try:
        route.ClaudeCodeAgent(cmd_dir, "m", 3, claude_command=value, environ=PARENT_ENV)
        command_refusals[name] = "accepted"
    except ValueError as exc:
        command_refusals[name] = str(exc)
command_refusals["absolute"] = route.ClaudeCodeAgent(
    cmd_dir, "m", 3, claude_command=real_claude, environ=PARENT_ENV).claude == real_claude
report["commandRefusals"] = command_refusals


def route_file(**over):
    path = os.path.join(cmd_dir, "route-%d.json" % len(os.listdir(cmd_dir)))
    data = {"schema": route.ROUTE_SCHEMA, "route": route.ROUTE, "runDir": cmd_dir,
            "modelId": "claude-opus-5-5", "stepBudget": 50, "claudeCommand": real_claude,
            "turnTimeoutS": 900, "taskTimeoutS": 1800}
    data.update(over)
    for k in [k for k, v in data.items() if v is None]:
        del data[k]
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)
    try:
        a = route.ClaudeCodeAgent.from_route_file(path, environ=PARENT_ENV)
        return {"stepBudget": a.step_budget, "taskTimeoutS": a.task_timeout_s,
                "claude": a.claude == real_claude}
    except (ValueError, KeyError) as exc:
        return {"refused": str(exc)}


report["routeFile"] = {
    "ok": route_file(),
    "envPrefix": route_file(claudeCommand=commands["envPrefix"]),
    "settings": route_file(claudeCommand=commands["settings"]),
    "list": route_file(claudeCommand=[real_claude]),
    "overSteps": route_file(stepBudget=51),
    "overClock": route_file(taskTimeoutS=1801),
    "noClock": route_file(taskTimeoutS=None),
    "extraKey": route_file(settings={"env": {"ANTHROPIC_API_KEY": "dummy"}}),
}
report["budgetRefusals"] = {}
for name, kwargs in {"steps51": {"step_budget": 51}, "steps0": {"step_budget": 0},
                     "clock1801": {"task_timeout_s": 1801}, "clock0": {"task_timeout_s": 0},
                     "clockFloat": {"task_timeout_s": 60.5}}.items():
    args = dict({"step_budget": 3}, **kwargs)
    try:
        route.ClaudeCodeAgent(cmd_dir, "m", args.pop("step_budget"), claude_command=real_claude,
                              environ=PARENT_ENV, **args)
        report["budgetRefusals"][name] = "accepted"
    except ValueError as exc:
        report["budgetRefusals"][name] = str(exc)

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
        # V9: three arguments, but the last one is not `mcp`.
        "notMcp": shim.binding(["shim.py", "/r.sock", "stdio"],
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


def bad_relay_result(answer):
    """Run ``shim.relay`` once against a relay socket that answers with ``answer`` bytes."""
    folder = tempfile.mkdtemp(prefix="myco-bad-relay-")
    path = os.path.join(folder, "relay.sock")
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.settimeout(30)
    srv.bind(path)
    srv.listen(1)

    def serve():
        with srv:
            try:
                conn, _ = srv.accept()
            except OSError:
                return
            with conn:
                # Wait for the client's write shutdown before sending and closing the reply.
                while conn.recv(65536):
                    pass
                conn.sendall(answer)

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    try:
        return shim.relay(path, "run-1", "screenshot", {})
    finally:
        thread.join(timeout=5)
        shutil.rmtree(folder, ignore_errors=True)


def bad_relay(answer):
    """A relay socket that answers one request with ``answer`` bytes (a broken adapter)."""
    return bad_relay_result(answer)["content"][0]["text"]


report["shim"]["relayFaults"] = {
    "notJson": bad_relay(b"<html>"),
    "notResult": bad_relay(b'{"content": "x", "isError": false}'),
    "empty": bad_relay(b""),
    "codes": list(shim.RELAY_FAULT_CODES),
}
# A relay fault latches: no later call is relayed, and each gets the same code.
_latch_sent = []
s3 = shim.Shim("/relay", "run-1", 5, send=lambda *a: _latch_sent.append(a) or (
    shim.error_result("RELAY_UNAVAILABLE") if len(_latch_sent) == 1
    else {"content": [], "isError": False}))
report["shim"]["latched"] = {
    "first": s3.call("screenshot", {}),
    "next": s3.call("computer", {"action": "left_click", "coordinate": [1, 1]}),
    "relayed": len(_latch_sent),
    "steps": s3.steps,
}
_malformed_sent = []
s4 = shim.Shim("/relay", "run-1", 5, send=lambda *a: _malformed_sent.append(a) or (
    bad_relay_result(b"<html>") if len(_malformed_sent) == 1
    else {"content": [], "isError": False}))
report["shim"]["latchedMalformed"] = {
    "first": s4.call("screenshot", {}),
    "next": s4.call("computer", {"action": "left_click", "coordinate": [1, 1]}),
    "relayed": len(_malformed_sent),
    "steps": s4.steps,
}
# The adapter reads relay faults from the session's tool results only, never the model's text.
report["relayFaultParse"] = {
    "listContent": route.relay_fault({"type": "user", "message": {"role": "user", "content": [
        {"type": "tool_result", "content": [{"type": "text",
                                             "text": "SHIM_ERROR RELAY_REPLY_MALFORMED"}]}]}}),
    "stringContent": route.relay_fault({"type": "user", "message": {"content": [
        {"type": "tool_result", "content": "Error: SHIM_ERROR RELAY_UNAVAILABLE"}]}}),
    "agentCode": route.relay_fault({"type": "user", "message": {"content": [
        {"type": "tool_result", "content": "SHIM_ERROR STEP_BUDGET_EXHAUSTED"}]}}),
    "assistantText": route.relay_fault({"type": "assistant", "message": {"content": [
        {"type": "text", "text": "SHIM_ERROR RELAY_UNAVAILABLE"}]}}),
    "userText": route.relay_fault({"type": "user", "message": {"content": [
        {"type": "text", "text": "SHIM_ERROR RELAY_UNAVAILABLE"}]}}),
}


def tool_line(block, use_id="toolu_1"):
    return {"type": "user", "message": {"role": "user", "content": [
        dict(block, type="tool_result", tool_use_id=use_id)]}}


_shim_uses = {"toolu_1": COMPUTER_TOOL, "toolu_2": "Bash"}
report["shimResultParse"] = {
    name: route.shim_result_fault(tool_line(block, use_id), _shim_uses)
    for name, (block, use_id) in {
        "connectionClosed": ({"is_error": True, "content": [
            {"type": "text", "text": "MCP error -32000: Connection closed"}]}, "toolu_1"),
        "agentCode": ({"is_error": True, "content": [
            {"type": "text", "text": "SHIM_ERROR COORDINATE_OFF_SCREEN"}]}, "toolu_1"),
        "budgetCode": ({"is_error": True, "content": "SHIM_ERROR STEP_BUDGET_EXHAUSTED"},
                       "toolu_1"),
        "relayCode": ({"is_error": True, "content": "SHIM_ERROR RELAY_UNAVAILABLE"}, "toolu_1"),
        "unknownCode": ({"is_error": True, "content": "SHIM_ERROR NOT_A_CODE"}, "toolu_1"),
        "codeAndMcpError": ({"is_error": True, "content":
                             "SHIM_ERROR KEY_UNKNOWN MCP error -32000"}, "toolu_1"),
        "agentCodeAndImage": ({"is_error": True, "content": [
            {"type": "text", "text": "SHIM_ERROR KEY_UNKNOWN"},
            {"type": "image", "data": "x"}]}, "toolu_1"),
        "noText": ({"is_error": True, "content": []}, "toolu_1"),
        "noContent": ({"is_error": True}, "toolu_1"),
        "success": ({"is_error": False, "content": [{"type": "text", "text": "ok"}]}, "toolu_1"),
        "successNoFlag": ({"content": [{"type": "text", "text": "ok"}]}, "toolu_1"),
        "mcpErrorNoFlag": ({"content": "MCP error -32001: Request timed out"}, "toolu_1"),
        "otherTool": ({"is_error": True, "content": "No such tool available: Bash"}, "toolu_2"),
        "unseenCall": ({"is_error": True, "content": "boom"}, "toolu_9"),
    }.items()
}
report["shimResultParse"]["assistantLine"] = route.shim_result_fault(
    {"type": "assistant", "message": {"content": [{"type": "text",
                                                   "text": "MCP error -32000"}]}}, _shim_uses)
report["toolUses"] = route.tool_uses({"type": "assistant", "message": {"content": [
    {"type": "text", "text": "x"}, {"type": "tool_use", "id": "toolu_7", "name": COMPUTER_TOOL},
    {"type": "tool_use", "id": 7, "name": "nope"}]}})


# Every code the shim and the adapter can answer the agent with is classified: either a relay
# fault (harness) or an agent code. A code added to either file without a class fails here.
def literal_codes(path, call):
    with open(path, encoding="utf-8") as f:
        tree = ast.parse(f.read())
    return sorted({n.args[0].value for n in ast.walk(tree)
                   if isinstance(n, ast.Call) and getattr(n.func, "id", None) == call
                   and n.args and isinstance(n.args[0], ast.Constant)})


report["codeClasses"] = {
    "refused": literal_codes(route.__file__, "ActionRefused"),
    "shimErrors": literal_codes(shim.__file__, "error_result"),
    "adapterCodeResults": literal_codes(route.__file__, "code_result"),
    "agentCodes": sorted(route.AGENT_CODES),
    "relayFaults": list(shim.RELAY_FAULT_CODES),
}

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
# V16: a run directory that is a symlink. V12: a decisions directory that is a symlink.
elsewhere = fresh_dir("recorder-elsewhere")
link_run = os.path.join(WORK, "recorder-link")
if os.path.lexists(link_run):
    os.remove(link_run)
os.symlink(elsewhere, link_run)
refusals["runDirSymlink"] = refusal(lambda: rec.DecisionRecorder(link_run, "task-1", "run-1"))
linked_dir = fresh_dir("recorder-linked-decisions")
os.symlink(elsewhere, os.path.join(linked_dir, rec.DECISIONS_DIR))
refusals["decisionsDirSymlink"] = refusal(
    lambda: rec.DecisionRecorder(linked_dir, "task-1", "run-1")(GOOD))
refusals["elsewhereWritten"] = sorted(os.listdir(elsewhere))
report["recorder"] = {"refusals": refusals,
                      "lines": read_jsonl(rec.decisions_path(rec_dir, "run-1"))}


class Agent:
    """Names the route, as the adapter does; binds a trial but supplies no recorder."""

    myco_model_route = route.ROUTE

    def __init__(self):
        self.messages = []

    def reset(self, *a, **k):
        pass

    def predict(self, instruction, obs=None):
        return "done", [{"action_type": "DONE", "raw_response": "done"}]

    def myco_bind_trial(self, task_id, run_id):
        return None


class Gate:
    def check(self, request):
        return {"apiVersion": "myco.gate/v1", "verdict": "verified", "accepted": True,
                "reasonCodes": ["ORACLE_PASS"]}


def boom(entry):
    raise OSError("disk full")


g = hook.DoneGate(Agent(), "gate-before-done", gate=Gate(), task_id="t", run_id="r",
                  recorder=boom, capture=lambda entry: None)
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
# N5: DoneGate built directly with no recorder refuses, in every arm, as wrap_agent does.
report["doneGateWithoutRecorder"] = {}
for arm in hook.RUNNER_ARMS:
    kwargs = ({"gate": Gate(), "task_id": "t", "run_id": "r", "capture": lambda entry: None}
              if arm == "gate-before-done" else {})
    if arm in hook.SELF_CHECK_ARMS:
        kwargs["controller"] = hook.ControllerHandle(no_desktop, "img")
    try:
        hook.DoneGate(Agent(), arm, **kwargs)
        report["doneGateWithoutRecorder"][arm] = "started"
    except ValueError as exc:
        report["doneGateWithoutRecorder"][arm] = str(exc)
report["unboundPredict"] = None
try:
    route.ClaudeCodeAgent(WORK, "m", 3, claude_command=real_claude, environ=PARENT_ENV).predict(
        "x", {})
except route.HarnessFault as exc:
    report["unboundPredict"] = str(exc)

# The exact launch the adapter records, for the TypeScript audit (src/integrity/osworld-shim.ts).
la = route.ClaudeCodeAgent(fresh_dir("launch"), "claude-opus-5-5", 30, python="/usr/bin/python3",
                           claude_command=real_claude)
la.myco_bind_trial("ef9d12bd-bcee-4ba0-a40e-918400f43ddf", "plumb-1")
report["launchRecord"] = la.launch_record("/tmp/myco-shim-x/relay.sock")
report["realClaude"] = real_claude
report["launchMcpText"] = route.mcp_config_text({"mcpServers": report["launchRecord"]["mcpServers"]})
report["shimFile"] = route.SHIM_FILE
report["constants"] = {"server": shim.SERVER_NAME, "runEnv": shim.RUN_ENV,
                       "budgetEnv": shim.STEP_BUDGET_ENV, "tools": list(shim.TOOL_NAMES),
                       "allowed": list(route.ALLOWED_TOOLS), "route": route.ROUTE,
                       "routeSchema": route.ROUTE_SCHEMA, "systemPrompt": route.SYSTEM_PROMPT,
                       "gateCheckSchema": rec.GATE_CHECK_SCHEMA,
                       "selfCheckSchema": rec.SELF_CHECK_SCHEMA,
                       "decisionsDir": rec.DECISIONS_DIR, "hookRoute": hook.MODEL_ROUTE,
                       "maxSteps": route.R1_MAX_STEPS, "taskTimeoutS": route.R1_TASK_TIMEOUT_S,
                       "keySource": route.SUBSCRIPTION_KEY_SOURCE,
                       "executableName": route.CLAUDE_EXECUTABLE_NAME,
                       "routeFileKeys": sorted(route.ROUTE_FILE_KEYS)}
# The ruling (a) check ran over everything above: no paid client import was ever attempted.
report["paidClient"]["attemptsAfterAll"] = list(TRAP.attempts)

with open(os.path.join(WORK, "report.json"), "w", encoding="utf-8") as f:
    json.dump(report, f, indent=1, default=str)
