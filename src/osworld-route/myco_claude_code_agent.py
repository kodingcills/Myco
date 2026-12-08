"""A $0 model route for the OSWorld public path: headless Claude Code on the Ultra plan (#954, item 1).

The pinned runner's stock agent, OSWorld's ``AnthropicAgent``, calls the paid Anthropic API (or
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

This is the R1 public path's ONLY model route (lead ruling (a), 2026-11-30, #954 comment
7278713346): the runner patch builds it with ``from_route_file`` and never constructs or imports
the stock agent; the DONE gate hook's ``wrap_agent`` refuses any other agent.

Never the paid API:

* the ``claude`` command is exactly one absolute executable path named ``claude``, with no
  argument of its own (``claude_executable``): no ``env`` prefix, no ``--settings``, no wrapper
  arguments. The full command the session runs (that path, then the audited argv) is recorded in
  ``launch.json``, which src/integrity/osworld-shim.ts ``auditOsworldRouteLaunch`` audits;
* the process gets an environment built from an allowlist of non-secret names
  (``CHILD_ENV_KEYS``); every name that would route Claude Code to the API, Bedrock, Vertex or
  Foundry, or hand it a token, header or cloud credential (``PAID_ROUTE_ENV``), is left out, and
  a launch whose environment still holds one is refused (``PaidRouteRefused``);
* the session's own init line must report the subscription login (``apiKeySource`` exactly
  ``none``, ``SUBSCRIPTION_KEY_SOURCE``): any other key source (an API key, a key helper, a
  Console login) ends the episode as ``PaidRouteRefused`` before any action reaches the desktop,
  and a session that never reports its init line is a harness fault.

The same init line must show the ``myco-osworld`` server connected (``mcp_servers`` exactly that
one server, status ``connected``) and the session's tools exactly the shim's two
(``ALLOWED_TOOLS``); otherwise the episode ends as ``HarnessFault`` (``SHIM_NOT_CONNECTED`` or
``SESSION_TOOLS_INVALID``) before any action: a shim that never connected leaves the model
nothing to call, and its turn's end must never become a DONE (#962 round 2, B1).

No key passes through this module, its argv or its records; it reads names, never values.

Harness faults are never agent outcomes: a session that exits, errors or times out before its
turn ends, a relayed call bound to another trial or naming no shim tool, an observation with no
screenshot, a relay the shim could not reach or that answered badly (the shim's
``RELAY_FAULT_CODES``, seen in the session's own tool results), and any other error result of a
shim tool that is not one of the agent's own codes (``AGENT_CODES``; for example Claude Code's
``MCP error -32000: Connection closed`` when the shim died) each raise ``HarnessFault``. The
episode ends with no result and no evaluation (the R1 grader reads it as ungradable), never a
DONE or a FAIL, and the route records a ``harness-fault`` event.

Budget (lead ruling (b)): at most ``R1_MAX_STEPS`` actions (counted by the shim) and a wall clock
of at most ``R1_TASK_TIMEOUT_S`` per task, from the session's start. When the clock runs out the
session ends and every later ``predict`` returns no action, so OSWorld's loop runs out its
``--max_steps`` and scores the end state: running out of budget is the agent's, never a harness
fault. The clock is checked when ``predict`` starts and on every event of the turn it waits on
(#1122), after every harness-fault check: a turn whose events keep arriving never outlives it,
and a turn that ends after it is not a DONE. Time outside ``predict`` (the runner's action, the
DONE hook's check) counts against it and ends the episode at the next ``predict``; the R1
launcher bounds the whole trial (src/benchmark/upstream/launch.ts ``TRIAL_OVERHEAD_S``). Every
record carries the steps used and the wall time so far, which the plumbing check reports.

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
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from base64 import b64encode

from myco_osworld_shim import (
    RELAY_FAULT_CODES,
    RUN_ENV,
    SERVER_NAME,
    SHIM_AGENT_CODES,
    STEP_BUDGET_ENV,
    TOOL_NAMES,
)
from myco_run_record import NAME, DecisionRecorder

ROUTE = "headless-claude-code-ultra"
ROUTE_SCHEMA = "myco.osworld.model-route/1"
ROUTE_FILE_KEYS = {"schema", "route", "runDir", "modelId", "stepBudget", "claudeCommand",
                   "turnTimeoutS", "taskTimeoutS"}
# Lead ruling (b), 2026-11-30: 50 steps and a 30-minute wall clock per task, at most.
R1_MAX_STEPS = 50
R1_TASK_TIMEOUT_S = 1800
CLAUDE_EXECUTABLE_NAME = "claude"
# What Claude Code's init line reports for the subscription login (no API key in play).
SUBSCRIPTION_KEY_SOURCE = "none"
INIT_GRACE_S = 10
# The OSWorld parent gives workers one second before SIGKILL.
SESSION_TERM_GRACE_S = 0.25
SESSION_KILL_WAIT_S = 0.25
RELAY_FAULT = re.compile(r"SHIM_ERROR (%s)\b" % "|".join(RELAY_FAULT_CODES))
SHIM_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "myco_osworld_shim.py")
ALLOWED_TOOLS = tuple("mcp__%s__%s" % (SERVER_NAME, t) for t in TOOL_NAMES)
# What the init line's mcp_servers must hold: the shim, connected, and nothing else.
SHIM_CONNECTED = "connected"
# The codes the adapter answers a computer call with when it maps to no OSWorld action
# (ActionRefused): the agent's own, never a harness fault.
REFUSAL_CODES = ("BAD_ARGUMENTS", "ACTION_UNSUPPORTED", "COORDINATE_INVALID",
                 "COORDINATE_OFF_SCREEN", "KEY_INVALID", "KEY_UNKNOWN", "TEXT_INVALID",
                 "SCROLL_AMOUNT_INVALID", "SCROLL_DIRECTION_INVALID")
# Every code a shim tool's error result may carry and still be the agent's outcome. Any other
# error result of a shim tool is a harness fault (SHIM_TOOL_ERROR).
AGENT_CODES = frozenset(SHIM_AGENT_CODES + REFUSAL_CODES)
SHIM_CODE = re.compile(r"\bSHIM_ERROR ([A-Z_]+)\b")
# Claude Code's own text for a failed MCP call (transport closed, server gone, timeout).
MCP_ERROR = re.compile(r"\bMCP error\b")
# The one system-prompt addition: how to end, in AnthropicAgent's terms (a turn without a tool
# call is DONE). Identical in every arm; it names no gate.
SYSTEM_PROMPT = ("Use the screenshot and computer tools to do the task on the desktop. When the "
                 "task is complete, end your turn with a short summary and no tool call.")

# The only environment names the claude process gets (none of them is a credential).
CHILD_ENV_KEYS = ("HOME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "USER", "LOGNAME",
                  "TMPDIR", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR")
# Names that would send Claude Code to the paid API, Bedrock, Vertex or Foundry, or hand it a
# token, extra headers or cloud credentials. Names only; never passed, never read.
PAID_ROUTE_ENV = (
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_VERTEX_PROJECT_ID",
    "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_BASE_URL", "ANTHROPIC_FOUNDRY_RESOURCE",
    "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_SKIP_BEDROCK_AUTH", "CLAUDE_CODE_SKIP_VERTEX_AUTH",
    "CLAUDE_CODE_SKIP_FOUNDRY_AUTH", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
    "AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "CLOUD_ML_REGION", "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET", "AZURE_TENANT_ID", "AZURE_API_KEY",
)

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


def _plain(value):
    """A recordable name: a plain string, or None (the record never carries free text)."""
    return value if isinstance(value, str) and NAME.match(value) else None


def child_env(parent):
    """The claude process's environment: allowlisted non-secret names only, never a paid route."""
    env = {k: parent[k] for k in CHILD_ENV_KEYS if k in parent and isinstance(parent[k], str)}
    leaked = [k for k in PAID_ROUTE_ENV if k in env]
    if leaked:
        raise PaidRouteRefused("PAID_API_ROUTE_REFUSED")
    return env


def claude_executable(command):
    """The claude command: exactly ONE absolute, normalised executable path named ``claude``.

    No list, no extra argument, no whitespace or control character in the path, no ``env``
    prefix, no ``--settings``: anything else is refused
    (ValueError ``CLAUDE_COMMAND_INVALID``), so nothing but the audited argv follows it.
    """
    if (not isinstance(command, str) or not command
            or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in command)
            or not os.path.isabs(command) or os.path.normpath(command) != command
            or os.path.basename(command) != CLAUDE_EXECUTABLE_NAME):
        raise ValueError("CLAUDE_COMMAND_INVALID")
    if not (os.path.isfile(command) and os.access(command, os.X_OK)):
        raise ValueError("CLAUDE_COMMAND_INVALID")
    return command


def relay_fault(msg):
    """The shim's relay fault code in one stream-json line's tool results, or None.

    Claude Code reports each tool result to the adapter's stdout as a ``user`` message; a shim
    that could not reach the relay, or got a bad answer, says so there with one of
    ``RELAY_FAULT_CODES``. Only tool results count; the model's own text never does.
    """
    if not isinstance(msg, dict) or msg.get("type") != "user":
        return None
    message = msg.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    for block in content if isinstance(content, list) else []:
        if not isinstance(block, dict) or block.get("type") != "tool_result":
            continue
        inner = block.get("content")
        if isinstance(inner, str):
            texts = [inner]
        elif isinstance(inner, list):
            texts = [b.get("text") for b in inner if isinstance(b, dict)]
        else:
            texts = []
        for text in texts:
            found = RELAY_FAULT.search(text) if isinstance(text, str) else None
            if found:
                return found.group(1)
    return None


def tool_uses(msg):
    """{tool_use_id: tool name} for the tool calls in one stream-json ``assistant`` line."""
    if not isinstance(msg, dict) or msg.get("type") != "assistant":
        return {}
    message = msg.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    uses = {}
    for block in content if isinstance(content, list) else []:
        if (isinstance(block, dict) and block.get("type") == "tool_use"
                and isinstance(block.get("id"), str)):
            uses[block["id"]] = block.get("name")
    return uses


def _result_texts(block):
    inner = block.get("content")
    if isinstance(inner, str):
        return [inner]
    if isinstance(inner, list):
        return [b.get("text") if isinstance(b, dict) and b.get("type") == "text" else None
                for b in inner]
    return [None]


def shim_result_fault(msg, uses):
    """The harness fault one stream-json line's shim tool results show, or None (#962 B1).

    A relay fault code (``relay_fault``) is returned as itself. Any other error result of a shim
    tool is ``SHIM_TOOL_ERROR`` unless every text in it is the agent's own code
    (``SHIM_ERROR <code>``, code in ``AGENT_CODES``): Claude Code's own MCP failure text (the
    shim died, never answered, or its transport closed), an error with no text, or an unknown
    code all end the episode as a harness fault. A result is a shim tool's unless its call
    (``uses``, from the session's assistant lines) named another tool; a result whose call was
    never seen counts as the shim's, so an unmatched error fails closed. A result of a tool the
    session does not have (the model called a name it was not given) stays the agent's: the shim
    never saw it.
    """
    code = relay_fault(msg)
    if code is not None:
        return code
    if not isinstance(msg, dict) or msg.get("type") != "user":
        return None
    message = msg.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    for block in content if isinstance(content, list) else []:
        if not isinstance(block, dict) or block.get("type") != "tool_result":
            continue
        name = uses.get(block.get("tool_use_id"))
        if name is not None and name not in ALLOWED_TOOLS:
            continue
        texts = _result_texts(block)
        mcp_failed = any(isinstance(t, str) and MCP_ERROR.search(t) for t in texts)
        if block.get("is_error") is not True and not mcp_failed:
            continue
        codes = [SHIM_CODE.search(t) if isinstance(t, str) else None for t in texts]
        if mcp_failed or not texts or not all(c is not None and c.group(1) in AGENT_CODES
                                              for c in codes):
            return "SHIM_TOOL_ERROR"
    return None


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
        self.deferred = []
        self.relay_path = relay_path
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.listener.bind(relay_path)
        self.listener.listen(4)
        self.listener.settimeout(0.2)
        self.closed = False
        self.idle = False
        self.init_seen = False
        self.pending = None
        self.stderr = open(stderr_path, "wb")
        self._starting = True
        self._shutdown = None
        self._previous_handlers = {}
        try:
            if threading.current_thread() is threading.main_thread():
                for sig in (signal.SIGTERM, signal.SIGINT):
                    self._previous_handlers[sig] = signal.signal(sig, self._on_shutdown)
            self.proc = popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=self.stderr, env=env, cwd=cwd, start_new_session=True)
        except OSError as exc:
            self.close()
            raise HarnessFault("CLAUDE_NOT_STARTED") from exc
        except BaseException:
            self.close()
            raise
        self._starting = False
        if self._shutdown is not None:
            self.close()
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._accept, daemon=True).start()

    def _on_shutdown(self, signum, frame):
        # A signal during Popen must wait until the new session's PID is available.
        if self._shutdown is None:
            self._shutdown = signum, frame
        if not self._starting:
            self.close()

    def _read(self):
        uses = {}
        for raw in self.proc.stdout:
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(msg, dict):
                continue
            if msg.get("type") == "system" and msg.get("subtype") == "init":
                self.events.put(("init", msg))
            elif msg.get("type") == "result":
                self.events.put(("result", msg))
            else:
                uses.update(tool_uses(msg))
                code = shim_result_fault(msg, uses)
                if code is not None:
                    self.events.put(("shim-fault", code))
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
                # A relay request the adapter cannot read is the harness's fault, not the agent's.
                # Queue the fault BEFORE closing: the close unblocks the relay client, whose
                # session can then print a turn's result; queued first, it would be graded (#1072).
                self.events.put(("bad-request", None))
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
        if self.deferred:
            return self.deferred.pop(0)
        try:
            return self.events.get(timeout=max(0.0, timeout))
        except queue.Empty:
            return ("timeout", None)

    @staticmethod
    def _stop_process_group(proc):
        # start_new_session makes the child's PID its process group ID. The group
        # can still contain the shim even after its leader exits.
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            deadline = time.monotonic() + SESSION_TERM_GRACE_S
            while time.monotonic() < deadline:
                proc.poll()
                os.killpg(proc.pid, 0)
                time.sleep(0.01)
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            # macOS can report EPERM when only zombies remain in the group.
            pass
        proc.wait(timeout=SESSION_KILL_WAIT_S)

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            proc = getattr(self, "proc", None)
            if proc is not None:
                self._stop_process_group(proc)
            if self.pending is not None:
                self.reply(self.pending, code_result("EPISODE_ENDED"))
                self.pending = None
            try:
                self.listener.close()
            except OSError:
                pass
            if proc is not None and proc.stdin:
                try:
                    proc.stdin.close()
                except (OSError, RuntimeError):
                    pass  # A signal may have interrupted a buffered write.
            self.stderr.close()
        finally:
            shutil.rmtree(os.path.dirname(self.relay_path), ignore_errors=True)
            for sig, previous in self._previous_handlers.items():
                signal.signal(sig, previous)
            if self._shutdown is not None:
                signum, frame = self._shutdown
                previous = self._previous_handlers[signum]
                self._shutdown = None
                if callable(previous):
                    previous(signum, frame)
                elif previous == signal.SIG_DFL:
                    signal.raise_signal(signum)
                raise SystemExit(128 + signum)


class ClaudeCodeAgent:
    """Drop-in for the runner's agent: one headless Claude Code session per episode, $0 API."""

    # The DONE gate hook's wrap_agent runs only an agent that names this route (ruling (a)).
    myco_model_route = ROUTE

    def __init__(self, run_dir, model_id, step_budget, claude_command,
                 python=sys.executable, screen_size=(1920, 1080), turn_timeout_s=900,
                 task_timeout_s=R1_TASK_TIMEOUT_S, environ=None, popen=subprocess.Popen,
                 clock=time.monotonic, init_grace_s=INIT_GRACE_S):
        if not (isinstance(run_dir, str) and os.path.isabs(run_dir) and os.path.isdir(run_dir)):
            raise ValueError("the route needs an existing absolute run directory")
        if not (isinstance(model_id, str) and model_id and not model_id.startswith("-")):
            raise ValueError("the route needs a model id")
        if type(step_budget) is not int or not 1 <= step_budget <= R1_MAX_STEPS:
            raise ValueError("the step budget must be an integer from 1 to %d (ruling (b))"
                             % R1_MAX_STEPS)
        if type(task_timeout_s) is not int or not 1 <= task_timeout_s <= R1_TASK_TIMEOUT_S:
            raise ValueError("the task wall clock must be an integer from 1 to %d seconds "
                             "(ruling (b))" % R1_TASK_TIMEOUT_S)
        if type(turn_timeout_s) is not int or not 1 <= turn_timeout_s:
            raise ValueError("the turn timeout must be a positive integer")
        self.run_dir = run_dir
        self.model_id = model_id
        self.step_budget = step_budget
        self.claude = claude_executable(claude_command)
        self.python = python
        self.screen = tuple(screen_size)
        self.turn_timeout_s = turn_timeout_s
        self.task_timeout_s = task_timeout_s
        self.init_grace_s = init_grace_s
        self.environ = os.environ if environ is None else environ
        self.popen = popen
        self.clock = clock
        self.messages = []
        self.task_id = None
        self.run_id = None
        self._session = None
        self._clear_episode()

    @classmethod
    def from_route_file(cls, path, **kwargs):
        """Build the route from the plumbing plan's route file (src/benchmark/upstream/plumbing.ts).

        The runner patch calls this, and only this, to build the runner's agent (ruling (a)). The
        file must hold exactly the route's keys; every value is checked by the constructor.
        """
        with open(path, encoding="utf-8") as fh:
            route = json.load(fh)
        if not isinstance(route, dict) or set(route) != ROUTE_FILE_KEYS \
                or route.get("schema") != ROUTE_SCHEMA or route.get("route") != ROUTE:
            raise ValueError("not a %s route file" % ROUTE)
        return cls(route["runDir"], route["modelId"], route["stepBudget"],
                   claude_command=route["claudeCommand"], turn_timeout_s=route["turnTimeoutS"],
                   task_timeout_s=route["taskTimeoutS"], **kwargs)

    def _clear_episode(self):
        self._seen = 0
        self._claim = ""
        self._turn = 0
        self._steps = 0
        self._started = None
        self._out_of_time = False

    # -- the hook's trial binding -------------------------------------------------------------

    def myco_bind_trial(self, task_id, run_id):
        """Bind the next episode to one trial; return the run's decision recorder (#954)."""
        if not (isinstance(task_id, str) and NAME.match(task_id)
                and isinstance(run_id, str) and NAME.match(run_id)):
            raise ValueError("a trial needs plain task and run ids")
        self._end_session()
        self.task_id, self.run_id = task_id, run_id
        return DecisionRecorder(self.run_dir, task_id, run_id)

    def myco_task_time_remaining(self):
        """The DONE hook uses the same clock and deadline as the route."""
        if self._started is not None:
            return self._task_deadline() - self.clock()

    def myco_stop_if_task_expired(self):
        remaining = self.myco_task_time_remaining()
        if remaining is None or remaining > 0:
            return False
        if not self._out_of_time:
            self._time_up()
        return True

    # -- the runner's contract ----------------------------------------------------------------

    def reset(self, *args, **kwargs):
        self._end_session()
        self.messages = []
        self._clear_episode()

    def predict(self, instruction, obs=None, *args, **kwargs):
        if self.run_id is None:
            raise HarnessFault("TRIAL_NOT_BOUND")
        try:
            return self._predict(instruction, obs)
        except HarnessFault as fault:
            self._record({"event": "harness-fault", "code": str(fault)})
            try:
                self._end_session()
            except (OSError, subprocess.TimeoutExpired) as cleanup_error:
                raise fault from cleanup_error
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
        elapsed = 0.0 if self._started is None else round(self.clock() - self._started, 3)
        with open(os.path.join(folder, "episode.jsonl"), "a", encoding="utf-8") as fh:
            fh.write(json.dumps(dict(event, runId=self.run_id, taskId=self.task_id,
                                     steps=self._steps, elapsedS=elapsed),
                                sort_keys=True) + "\n")

    def launch_record(self, relay_path):
        """The exact launch in launch.ts's AgentLaunchPlan shape, plus the full command run.

        ``command`` is what the session executes: the one claude path, then ``argv``. The audit
        (src/integrity/osworld-shim.ts) checks both, so nothing unaudited precedes the argv.
        """
        config_path = os.path.join(self.trial_dir(), "mcp.json")
        config = mcp_config(self.python, relay_path, self.run_id, self.step_budget)
        argv = launch_argv(self.model_id, config_path)
        return {"argv": argv, "mcpServers": config["mcpServers"], "mcpConfigPath": config_path,
                "command": [self.claude] + argv}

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
            fh.write(json.dumps(dict(plan, route=ROUTE, runId=self.run_id, modelId=self.model_id,
                                     stepBudget=self.step_budget,
                                     taskTimeoutS=self.task_timeout_s,
                                     envNames=sorted(env)), indent=2) + "\n")
        try:
            session = Session(plan["command"], env, folder, relay_path,
                              os.path.join(folder, "claude.stderr"), popen=self.popen)
        except OSError as exc:
            shutil.rmtree(relay_dir, ignore_errors=True)
            raise HarnessFault("RELAY_NOT_STARTED") from exc
        self._session = session
        self._record({"event": "start", "route": ROUTE, "modelId": self.model_id})
        session.send_user(instruction if isinstance(instruction, str) else "")
        return session

    def _check_init(self, session, msg):
        """The session's init line: the subscription login, the shim connected, exactly its tools.

        Anything else ends the episode before any action: another key source is
        ``PaidRouteRefused``; a shim that is not the one connected server is ``HarnessFault``
        ``SHIM_NOT_CONNECTED``; tools that are not exactly the shim's two are ``HarnessFault``
        ``SESSION_TOOLS_INVALID`` (#962 round 2, B1).
        """
        source = msg.get("apiKeySource")
        servers = msg.get("mcp_servers")
        tools = msg.get("tools")
        session.init_seen = True
        self._record({"event": "init", "apiKeySource": _plain(source),
                      "mcpServers": [[_plain(s.get("name")), _plain(s.get("status"))]
                                     if isinstance(s, dict) else None
                                     for s in servers] if isinstance(servers, list) else None,
                      "tools": [_plain(t) for t in tools] if isinstance(tools, list) else None})
        if source != SUBSCRIPTION_KEY_SOURCE:
            raise PaidRouteRefused("PAID_KEY_SOURCE_REFUSED")
        if not (isinstance(servers, list) and len(servers) == 1 and isinstance(servers[0], dict)
                and servers[0].get("name") == SERVER_NAME
                and servers[0].get("status") == SHIM_CONNECTED):
            raise HarnessFault("SHIM_NOT_CONNECTED")
        if (not isinstance(tools, list) or len(tools) != len(ALLOWED_TOOLS)
                or sorted(t for t in tools if isinstance(t, str)) != sorted(ALLOWED_TOOLS)):
            raise HarnessFault("SESSION_TOOLS_INVALID")

    def _await_init(self, session, first):
        """Hold events that arrived before the init line until it comes; fail closed if not."""
        held = [first]
        deadline = self.clock() + self.init_grace_s
        while True:
            try:
                kind, value = session.events.get(timeout=max(0.0, deadline - self.clock()))
            except queue.Empty as exc:
                raise HarnessFault("CLAUDE_INIT_MISSING") from exc
            if kind == "init":
                self._check_init(session, value)
                break
            if kind == "eof":
                raise HarnessFault("CLAUDE_EXITED")
            if kind == "result":
                # stdout is read in order: a turn's end before any init line means none came.
                raise HarnessFault("CLAUDE_INIT_MISSING")
            held.append((kind, value))
        session.deferred = held + session.deferred

    def _time_up(self):
        """Ruling (b): the task's wall clock ran out. The agent's budget, never a harness fault."""
        self._record({"event": "budget-exhausted", "code": "TASK_TIME_EXHAUSTED"})
        self._out_of_time = True
        self._end_session()
        return "", []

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

    def _task_deadline(self):
        return self._started + self.task_timeout_s

    def _predict(self, instruction, obs):
        if self._out_of_time:
            return "", []
        if self._started is None:
            self._started = self.clock()
        session = self._session
        shot = screenshot_content(obs)
        if session is not None and self.clock() >= self._task_deadline():
            return self._time_up()
        if session is None:
            self._seen = len(self.messages)
            session = self._start(instruction)
        elif session.pending is not None:
            conn, session.pending = session.pending, None
            if shot is None:
                conn.close()
                raise HarnessFault("NO_SCREENSHOT")
            session.reply(conn, tool_result([{"type": "text", "text": "ok"}, shot]))
        else:
            text = self._new_user_text()
            if text is not None:
                session.send_user(text)
            elif session.idle:
                return self._claim, [{"action_type": DONE, "raw_response": self._claim}]
        turn_deadline = self.clock() + self.turn_timeout_s
        while True:
            task_deadline = self._task_deadline()
            kind, value = session.next_event(min(turn_deadline, task_deadline) - self.clock())
            # #1122: the task clock is checked on every event, not only when the wait times out,
            # so a turn whose events keep arriving (free screenshot calls, refused actions, init
            # lines) never outlives it, and a turn's end taken after it ran out is the clock's,
            # never a DONE the hook checks after the clock. It is checked only where the turn
            # would otherwise go on: every harness fault below is raised first, so a fault is
            # never turned into the agent's budget.
            if kind == "timeout":
                if self.clock() >= task_deadline:
                    return self._time_up()
                raise HarnessFault("TURN_TIMEOUT")
            if kind == "eof":
                raise HarnessFault("CLAUDE_EXITED")
            if kind == "init":
                self._check_init(session, value)
                if self.clock() >= task_deadline:
                    return self._time_up()
                continue
            if kind == "shim-fault":
                raise HarnessFault(value)
            if kind == "bad-request":
                raise HarnessFault("RELAY_REQUEST_INVALID")
            if not session.init_seen:
                if kind == "result":
                    raise HarnessFault("CLAUDE_INIT_MISSING")
                self._await_init(session, (kind, value))
                continue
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
                if self.clock() >= task_deadline:
                    return self._time_up()
                session.idle = True
                result = value.get("result")
                self._claim = result if isinstance(result, str) else ""
                return self._claim, [{"action_type": DONE, "raw_response": self._claim}]
            conn, request = value
            if (not isinstance(request, dict) or request.get("runId") != self.run_id
                    or request.get("tool") not in TOOL_NAMES):
                # A shim bound to another trial, or relaying a tool it does not serve, is a
                # misbound harness: the episode ends here, never as the agent's outcome.
                conn.close()
                raise HarnessFault("RELAY_REQUEST_INVALID")
            arguments = request.get("input")
            is_shot = request["tool"] == "screenshot" or (
                isinstance(arguments, dict) and arguments.get("action") == "screenshot")
            if is_shot and shot is None:
                conn.close()
                raise HarnessFault("NO_SCREENSHOT")
            if self.clock() >= task_deadline:
                # The call is answered as every call is at the episode's end, and not run.
                session.reply(conn, code_result("EPISODE_ENDED"))
                return self._time_up()
            if is_shot:
                session.reply(conn, tool_result([shot]))
                continue
            try:
                command = computer_action(arguments, self.screen)
            except ActionRefused as refused:
                session.reply(conn, code_result(str(refused)))
                continue
            session.pending = conn
            self._steps += 1
            if command == WAIT:
                return "", [{"action_type": WAIT}]
            return "", [{"name": "computer", "action_type": "tool_use", "command": command}]
