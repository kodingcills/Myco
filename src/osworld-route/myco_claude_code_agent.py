"""A $0 model route for the OSWorld public path: headless Claude Code on the Ultra plan (#954, item 1).

The pinned runner's agent, OSWorld's ``AnthropicAgent``, calls the paid Anthropic API (or
Vertex/Bedrock). This adapter takes its place in OSWorld's own loop
(``lib_run_single.run_single_example``): it has the runner-facing contract that loop and the
DONE gate hook use (``reset(...)``, ``predict(instruction, obs) -> (response, actions)``, a
``messages`` list the hook appends its one feedback message to), and it drives one headless
Claude Code session per episode instead of the API.

How an episode runs:

* the first ``predict`` starts ``claude`` (``launch_argv``: print mode, stream-json in and out,
  no settings sources, ``--strict-mcp-config`` with one MCP config that starts only the
  ``myco-osworld`` shim, ``--tools ""``, ``--allowedTools`` exactly the shim's ``screenshot`` and
  ``computer``, permission mode ``dontAsk``) and sends the task instruction as the first user
  message. The launch is Track I's shared shim design (#856 ruling 1, PR #875), pinned and
  audited by src/integrity/osworld-shim.ts; ``launch_record`` is what the audit reads;
* each ``computer`` call the shim relays becomes ONE OSWorld action, in the shape the stock
  agent returns (``{"name": "computer", "action_type": "tool_use", "command": <pyautogui
  code>}``), which ``predict`` returns to the loop; the loop runs it through ``env.step``
  (OSWorld's controller and server, unchanged) and the next ``predict`` answers the call with
  the new screenshot. ``screenshot`` calls are answered from the current observation and cost
  no step. A malformed action is answered with a code and costs no step;
* when Claude Code ends its turn without a tool call, ``predict`` returns upstream's ``DONE``
  special action with the final message as the claim (as ``AnthropicAgent`` emits DONE when
  Claude ends a turn without a tool call). The DONE gate hook decides; if it refuses, it
  appends one user message (codes only, or the self-check's dump) and the next ``predict``
  sends it to the same live session, which continues on the same step budget.

Arm parity is unchanged: every arm runs this same adapter; only the hook's DONE handling
differs between arms.

Never the paid API: the ``claude`` process gets an environment built from an allowlist of
non-secret names (``CHILD_ENV_KEYS``); every name that would route Claude Code to the API,
Bedrock or Vertex (``PAID_ROUTE_ENV``) is left out, and a launch whose environment still holds
one is refused (``PaidRouteRefused``). Claude Code then uses the subscription login stored under
the user's home. No key passes through this module, its argv or its records.

Harness faults are never agent outcomes: a session that exits, errors or times out before its
turn ends raises ``HarnessFault`` (the episode ends with no result, so the R1 grader reads it as
ungradable), never a DONE or a FAIL.

The trial binding (``myco_bind_trial``, called by the hook's ``wrap_agent``) names the trial's
task and run ids and returns the run's decision recorder (myco_run_record.py), so every DONE
decision is persisted in the run directory.

Standard library only; it imports nothing from the gate, the hook, OSWorld or the grader.
"""

import json
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from base64 import b64encode

from myco_osworld_shim import RUN_ENV, SERVER_NAME, STEP_BUDGET_ENV, TOOL_NAMES
from myco_run_record import NAME, DecisionRecorder

ROUTE = "headless-claude-code-ultra"
ROUTE_SCHEMA = "myco.osworld.model-route/1"
SHIM_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "myco_osworld_shim.py")
ALLOWED_TOOLS = tuple("mcp__%s__%s" % (SERVER_NAME, t) for t in TOOL_NAMES)
# The one system-prompt addition: how to end, in AnthropicAgent's terms (a turn without a tool
# call is DONE). Identical in every arm; it names no gate.
SYSTEM_PROMPT = ("Use the screenshot and computer tools to do the task on the desktop. When the "
                 "task is complete, end your turn with a short summary and no tool call.")

# The only environment names the claude process gets (none of them is a credential).
CHILD_ENV_KEYS = ("HOME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "USER", "LOGNAME",
                  "TMPDIR", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR")
# Names that would send Claude Code to the paid API, Bedrock or Vertex. Never passed.
PAID_ROUTE_ENV = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
                  "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_VERTEX_BASE_URL",
                  "ANTHROPIC_VERTEX_PROJECT_ID", "CLAUDE_CODE_USE_BEDROCK",
                  "CLAUDE_CODE_USE_VERTEX", "AWS_BEARER_TOKEN_BEDROCK")

TEXT_LIMIT = 2000
SOCKET_DIR_PREFIX = "myco-shim-"
REQUEST_LIMIT = 1024 * 1024
DONE = "DONE"
WAIT = "WAIT"

# xdotool-style key names (the computer-use convention) -> pyautogui key names.
KEY_NAMES = {
    "return": "enter", "enter": "enter", "kp_enter": "enter", "escape": "esc", "esc": "esc",
    "backspace": "backspace", "tab": "tab", "space": "space", "delete": "delete",
    "insert": "insert", "home": "home", "end": "end", "page_up": "pageup", "prior": "pageup",
    "pageup": "pageup", "page_down": "pagedown", "next": "pagedown", "pagedown": "pagedown",
    "up": "up", "down": "down", "left": "left", "right": "right", "ctrl": "ctrl",
    "control": "ctrl", "control_l": "ctrl", "control_r": "ctrlright", "alt": "alt",
    "alt_l": "alt", "alt_r": "altright", "shift": "shift", "shift_l": "shift",
    "shift_r": "shiftright", "super": "win", "super_l": "win", "super_r": "winright",
    "meta": "win", "cmd": "win", "win": "win", "caps_lock": "capslock", "menu": "apps",
    "print": "printscreen",
}
KEY_NAMES.update({"f%d" % i: "f%d" % i for i in range(1, 13)})
PRINTABLE_KEY = re.compile(r"^[a-z0-9`\-=\[\]\\;',./!@#$%^&*()_+{}|:\"<>?~]$")


class ActionRefused(Exception):
    """A computer-use call that maps to no OSWorld action. Answered with this code; no step."""


class HarnessFault(Exception):
    """The route failed, not the agent: the episode ends with no result (never DONE or FAIL)."""


class PaidRouteRefused(HarnessFault):
    """A launch whose environment could reach the paid API. Never started."""


def _point(value, screen, code):
    if (not isinstance(value, list) or len(value) != 2
            or not all(type(v) is int for v in value)):
        raise ActionRefused(code)
    x, y = value
    if not (0 <= x < screen[0] and 0 <= y < screen[1]):
        raise ActionRefused("COORDINATE_OFF_SCREEN")
    return x, y


def key_names(combo):
    """'ctrl+shift+s' -> ['ctrl', 'shift', 's'] in pyautogui names; refuses unknown keys."""
    if not isinstance(combo, str) or not combo or len(combo) > 100:
        raise ActionRefused("KEY_INVALID")
    out = []
    for part in combo.split("+"):
        low = part.strip().lower()
        if low in KEY_NAMES:
            out.append(KEY_NAMES[low])
        elif PRINTABLE_KEY.match(low):
            out.append(low)
        else:
            raise ActionRefused("KEY_UNKNOWN")
    return out


def computer_action(arguments, screen):
    """One computer-use call -> one OSWorld action (pyautogui code, or WAIT), or ActionRefused.

    Every value the agent supplies enters the code only as a validated int or as a Python
    string literal (``repr``), so no call can inject code into the guest.
    """
    if not isinstance(arguments, dict):
        raise ActionRefused("BAD_ARGUMENTS")
    action = arguments.get("action")
    clicks = {"left_click": "click", "right_click": "rightClick", "middle_click": "middleClick",
              "double_click": "doubleClick", "triple_click": "tripleClick",
              "mouse_move": "moveTo"}
    if action in clicks:
        x, y = _point(arguments.get("coordinate"), screen, "COORDINATE_INVALID")
        return "pyautogui.%s(%d, %d)\n" % (clicks[action], x, y)
    if action == "left_click_drag":
        x0, y0 = _point(arguments.get("start_coordinate"), screen, "COORDINATE_INVALID")
        x1, y1 = _point(arguments.get("coordinate"), screen, "COORDINATE_INVALID")
        return ("pyautogui.moveTo(%d, %d)\npyautogui.dragTo(%d, %d, duration=0.5, "
                "button='left')\n" % (x0, y0, x1, y1))
    if action == "type":
        text = arguments.get("text")
        if not isinstance(text, str) or not text or len(text) > TEXT_LIMIT:
            raise ActionRefused("TEXT_INVALID")
        return "pyautogui.typewrite(%r, interval=0.01)\n" % (text,)
    if action == "key":
        keys = key_names(arguments.get("text"))
        if len(keys) == 1:
            return "pyautogui.press(%r)\n" % (keys[0],)
        return "pyautogui.hotkey(%s)\n" % ", ".join(repr(k) for k in keys)
    if action == "scroll":
        x, y = _point(arguments.get("coordinate"), screen, "COORDINATE_INVALID")
        direction = arguments.get("scroll_direction")
        amount = arguments.get("scroll_amount", 3)
        if type(amount) is not int or not 1 <= amount <= 50:
            raise ActionRefused("SCROLL_AMOUNT_INVALID")
        if direction in ("up", "down"):
            n = amount if direction == "up" else -amount
            return "pyautogui.moveTo(%d, %d)\npyautogui.scroll(%d)\n" % (x, y, n)
        if direction in ("left", "right"):
            n = amount if direction == "right" else -amount
            return "pyautogui.moveTo(%d, %d)\npyautogui.hscroll(%d)\n" % (x, y, n)
        raise ActionRefused("SCROLL_DIRECTION_INVALID")
    if action == "wait":
        return WAIT
    raise ActionRefused("ACTION_UNSUPPORTED")


def child_env(parent):
    """The claude process's environment: allowlisted non-secret names only, never a paid route."""
    env = {k: parent[k] for k in CHILD_ENV_KEYS if k in parent and isinstance(parent[k], str)}
    leaked = [k for k in PAID_ROUTE_ENV if k in env]
    if leaked:
        raise PaidRouteRefused("PAID_API_ROUTE_REFUSED")
    return env


def mcp_config(python, relay_path, run_id, step_budget):
    """The MCP config the launch loads: the shim and nothing else (Claude Code's shape)."""
    return {"mcpServers": {SERVER_NAME: {
        "command": python,
        "args": [SHIM_FILE, relay_path, "mcp"],
        "env": {RUN_ENV: run_id, STEP_BUDGET_ENV: str(step_budget)},
    }}}


def mcp_config_text(config):
    """The config file's bytes, as src/integrity/launch.ts ``mcpConfigJson`` writes them."""
    return json.dumps(config, indent=2, ensure_ascii=False) + "\n"


def launch_argv(model_id, mcp_config_path):
    """Claude Code's argv after the executable: Track I's shim launch, multi-turn over stdin."""
    return ["-p", "--model", model_id, "--input-format", "stream-json", "--output-format",
            "stream-json", "--verbose", "--setting-sources", "", "--strict-mcp-config",
            "--mcp-config", mcp_config_path, "--tools", "", "--allowedTools",
            ",".join(ALLOWED_TOOLS), "--permission-mode", "dontAsk", "--append-system-prompt",
            SYSTEM_PROMPT]


def user_message(text):
    """One stream-json user message."""
    return {"type": "user", "message": {"role": "user", "content": [{"type": "text",
                                                                     "text": text}]}}


def screenshot_content(obs):
    """The observation's screenshot as MCP image content, or None."""
    shot = obs.get("screenshot") if isinstance(obs, dict) else None
    if not isinstance(shot, (bytes, bytearray)) or not shot:
        return None
    return {"type": "image", "data": b64encode(bytes(shot)).decode("ascii"),
            "mimeType": "image/png"}


def tool_result(content, is_error=False):
    return {"content": content, "isError": is_error}


def code_result(code):
    return tool_result([{"type": "text", "text": "SHIM_ERROR %s" % code}], True)


class Session:
    """One live headless Claude Code process and the relay socket its shim calls back on."""

    def __init__(self, argv, env, cwd, relay_path, stderr_path, popen=subprocess.Popen):
        self.events = queue.Queue()
        self.relay_path = relay_path
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.listener.bind(relay_path)
        self.listener.listen(4)
        self.listener.settimeout(0.2)
        self.closed = False
        self.idle = False
        self.pending = None
        self.stderr = open(stderr_path, "wb")
        try:
            self.proc = popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=self.stderr, env=env, cwd=cwd, start_new_session=True)
        except OSError as exc:
            self.close()
            raise HarnessFault("CLAUDE_NOT_STARTED") from exc
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._accept, daemon=True).start()

    def _read(self):
        for raw in self.proc.stdout:
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            if isinstance(msg, dict) and msg.get("type") == "result":
                self.events.put(("result", msg))
        self.events.put(("eof", None))

    def _accept(self):
        while not self.closed:
            try:
                conn, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            try:
                conn.settimeout(30)
                chunks, size = [], 0
                while size <= REQUEST_LIMIT:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    size += len(chunk)
                    chunks.append(chunk)
                request = json.loads(b"".join(chunks).decode("utf-8"))
            except (OSError, ValueError):
                conn.close()
                continue
            self.events.put(("call", (conn, request)))

    def send_user(self, text):
        self.idle = False
        try:
            self.proc.stdin.write((json.dumps(user_message(text)) + "\n").encode("utf-8"))
            self.proc.stdin.flush()
        except (OSError, ValueError) as exc:
            raise HarnessFault("CLAUDE_STDIN_CLOSED") from exc

    @staticmethod
    def reply(conn, result):
        try:
            conn.sendall(json.dumps(result).encode("utf-8"))
        except OSError:
            pass
        finally:
            conn.close()

    def next_event(self, timeout):
        try:
            return self.events.get(timeout=max(0.0, timeout))
        except queue.Empty:
            return ("timeout", None)

    def close(self):
        self.closed = True
        if self.pending is not None:
            self.reply(self.pending, code_result("EPISODE_ENDED"))
            self.pending = None
        try:
            self.listener.close()
        except OSError:
            pass
        proc = getattr(self, "proc", None)
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(5)
        if proc is not None and proc.stdin:
            try:
                proc.stdin.close()
            except OSError:
                pass
        self.stderr.close()
        shutil.rmtree(os.path.dirname(self.relay_path), ignore_errors=True)


class ClaudeCodeAgent:
    """Drop-in for the runner's agent: one headless Claude Code session per episode, $0 API."""

    def __init__(self, run_dir, model_id, step_budget, claude_command=("claude",),
                 python=sys.executable, screen_size=(1920, 1080), turn_timeout_s=900,
                 environ=None, popen=subprocess.Popen, clock=time.monotonic):
        if not (isinstance(run_dir, str) and os.path.isabs(run_dir) and os.path.isdir(run_dir)):
            raise ValueError("the route needs an existing absolute run directory")
        if not (isinstance(model_id, str) and model_id and not model_id.startswith("-")):
            raise ValueError("the route needs a model id")
        if type(step_budget) is not int or step_budget < 1:
            raise ValueError("the route needs a positive step budget")
        if not claude_command or not all(isinstance(a, str) and a for a in claude_command):
            raise ValueError("the route needs the claude command")
        self.run_dir = run_dir
        self.model_id = model_id
        self.step_budget = step_budget
        self.claude_command = list(claude_command)
        self.python = python
        self.screen = tuple(screen_size)
        self.turn_timeout_s = turn_timeout_s
        self.environ = os.environ if environ is None else environ
        self.popen = popen
        self.clock = clock
        self.messages = []
        self.task_id = None
        self.run_id = None
        self._session = None
        self._seen = 0
        self._claim = ""
        self._turn = 0

    @classmethod
    def from_route_file(cls, path, **kwargs):
        """Build the route from the plumbing plan's route file (src/benchmark/upstream/plumbing.ts)."""
        with open(path, encoding="utf-8") as fh:
            route = json.load(fh)
        if not isinstance(route, dict) or route.get("schema") != ROUTE_SCHEMA \
                or route.get("route") != ROUTE:
            raise ValueError("not a %s route file" % ROUTE)
        return cls(route["runDir"], route["modelId"], route["stepBudget"],
                   claude_command=route.get("claudeCommand", ["claude"]),
                   turn_timeout_s=route.get("turnTimeoutS", 900), **kwargs)

    # -- the hook's trial binding -------------------------------------------------------------

    def myco_bind_trial(self, task_id, run_id):
        """Bind the next episode to one trial; return the run's decision recorder (#954)."""
        if not (isinstance(task_id, str) and NAME.match(task_id)
                and isinstance(run_id, str) and NAME.match(run_id)):
            raise ValueError("a trial needs plain task and run ids")
        self._end_session()
        self.task_id, self.run_id = task_id, run_id
        return DecisionRecorder(self.run_dir, task_id, run_id)

    # -- the runner's contract ----------------------------------------------------------------

    def reset(self, *args, **kwargs):
        self._end_session()
        self.messages = []
        self._seen = 0
        self._claim = ""
        self._turn = 0

    def predict(self, instruction, obs=None, *args, **kwargs):
        if self.run_id is None:
            raise HarnessFault("TRIAL_NOT_BOUND")
        try:
            return self._predict(instruction, obs)
        except HarnessFault as fault:
            self._record({"event": "harness-fault", "code": str(fault)})
            self._end_session()
            raise

    def close(self):
        self._end_session()

    # -- internals ----------------------------------------------------------------------------

    def trial_dir(self):
        return os.path.join(self.run_dir, "claude-code", self.run_id)

    def _record(self, event):
        """The route's own episode record (harness side, never shown to the agent)."""
        folder = self.trial_dir()
        os.makedirs(folder, exist_ok=True)
        with open(os.path.join(folder, "episode.jsonl"), "a", encoding="utf-8") as fh:
            fh.write(json.dumps(dict(event, runId=self.run_id, taskId=self.task_id),
                                sort_keys=True) + "\n")

    def launch_record(self, relay_path):
        """The exact launch (argv, MCP servers, config path) in launch.ts's AgentLaunchPlan shape."""
        config_path = os.path.join(self.trial_dir(), "mcp.json")
        config = mcp_config(self.python, relay_path, self.run_id, self.step_budget)
        return {"argv": launch_argv(self.model_id, config_path),
                "mcpServers": config["mcpServers"], "mcpConfigPath": config_path}

    def _start(self, instruction):
        env = child_env(self.environ)
        folder = self.trial_dir()
        os.makedirs(folder, exist_ok=True)
        relay_dir = tempfile.mkdtemp(prefix=SOCKET_DIR_PREFIX)
        relay_path = os.path.join(relay_dir, "relay.sock")
        plan = self.launch_record(relay_path)
        with open(plan["mcpConfigPath"], "w", encoding="utf-8") as fh:
            fh.write(mcp_config_text({"mcpServers": plan["mcpServers"]}))
        with open(os.path.join(folder, "launch.json"), "w", encoding="utf-8") as fh:
            fh.write(json.dumps(dict(plan, route=ROUTE, modelId=self.model_id,
                                     stepBudget=self.step_budget,
                                     envNames=sorted(env)), indent=2) + "\n")
        try:
            session = Session(self.claude_command + plan["argv"], env, folder, relay_path,
                              os.path.join(folder, "claude.stderr"), popen=self.popen)
        except OSError as exc:
            shutil.rmtree(relay_dir, ignore_errors=True)
            raise HarnessFault("RELAY_NOT_STARTED") from exc
        self._session = session
        self._record({"event": "start", "route": ROUTE, "modelId": self.model_id})
        session.send_user(instruction if isinstance(instruction, str) else "")
        return session

    def _end_session(self):
        if self._session is not None:
            self._session.close()
            self._session = None

    def _new_user_text(self):
        new = self.messages[self._seen:]
        self._seen = len(self.messages)
        texts = []
        for m in new:
            if isinstance(m, dict) and m.get("role") == "user":
                for block in m.get("content") or []:
                    if isinstance(block, dict) and block.get("type") == "text":
                        texts.append(str(block.get("text", "")))
        return "\n\n".join(texts) if texts else None

    def _predict(self, instruction, obs):
        session = self._session
        shot = screenshot_content(obs)
        if session is None:
            self._seen = len(self.messages)
            session = self._start(instruction)
        elif session.pending is not None:
            conn, session.pending = session.pending, None
            content = [{"type": "text", "text": "ok"}] + ([shot] if shot else [])
            session.reply(conn, tool_result(content))
        else:
            text = self._new_user_text()
            if text is not None:
                session.send_user(text)
            elif session.idle:
                return self._claim, [{"action_type": DONE, "raw_response": self._claim}]
        deadline = self.clock() + self.turn_timeout_s
        while True:
            kind, value = session.next_event(deadline - self.clock())
            if kind == "timeout":
                raise HarnessFault("TURN_TIMEOUT")
            if kind == "eof":
                raise HarnessFault("CLAUDE_EXITED")
            if kind == "result":
                self._turn += 1
                self._record({"event": "turn-end", "turn": self._turn,
                              "subtype": value.get("subtype"),
                              "isError": value.get("is_error") is True,
                              "numTurns": value.get("num_turns"),
                              "costUsdEstimate": value.get("total_cost_usd"),
                              "costLabel": "token-derived estimate"})
                if value.get("is_error") is not False or value.get("subtype") != "success":
                    raise HarnessFault("CLAUDE_TURN_ERROR")
                session.idle = True
                result = value.get("result")
                self._claim = result if isinstance(result, str) else ""
                return self._claim, [{"action_type": DONE, "raw_response": self._claim}]
            conn, request = value
            if (not isinstance(request, dict) or request.get("runId") != self.run_id
                    or request.get("tool") not in TOOL_NAMES):
                session.reply(conn, code_result("RELAY_REQUEST_INVALID"))
                continue
            arguments = request.get("input")
            if request["tool"] == "screenshot" or (
                    isinstance(arguments, dict) and arguments.get("action") == "screenshot"):
                session.reply(conn, tool_result([shot]) if shot else code_result("NO_SCREENSHOT"))
                continue
            try:
                command = computer_action(arguments, self.screen)
            except ActionRefused as refused:
                session.reply(conn, code_result(str(refused)))
                continue
            session.pending = conn
            if command == WAIT:
                return "", [{"action_type": WAIT}]
            return "", [{"name": "computer", "action_type": "tool_use", "command": command}]
