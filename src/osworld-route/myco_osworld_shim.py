"""The ``myco-osworld`` action shim: an MCP stdio server with exactly two tools (#954, item 1).

Track I's shim design (#856 ruling 1, PR #875), shared rather than built twice: headless Claude
Code gets exactly ``screenshot`` and ``computer`` (computer-use) from one MCP server named
``myco-osworld``, bound to one trial and one step budget by exactly two environment keys,
``MYCO_OSWORLD_RUN_ID`` and ``MYCO_OSWORLD_STEP_BUDGET``, started with positional arguments
that end in ``mcp`` and carry no flag (src/integrity/osworld-shim.ts pins the same contract and
audits the launch).

    python3 -I myco_osworld_shim.py <relay_socket> mcp

The shim acts on nothing itself. Each tool call is relayed, as one JSON line
``{"runId", "tool", "input"}``, to the relay socket the adapter
(``myco_claude_code_agent.ClaudeCodeAgent``) listens on in the OSWorld runner's process; the
adapter turns a ``computer`` call into the OSWorld action the runner hands to ``env.step`` and
answers with the next observation's screenshot. So every action goes through OSWorld's own
loop, controller and server, exactly as the stock agent's actions do.

A relay the shim cannot reach, or one that answers badly, is a harness fault, never the agent's:
the call is answered with one of ``RELAY_FAULT_CODES``, and every later call gets the same code
without being relayed (the fault latches). The adapter sees that code in the session's own tool
results and ends the episode with ``HarnessFault`` (no result, no evaluation). So does any other
error result of a shim tool that is not one of the agent's codes (``SHIM_AGENT_CODES`` and the
adapter's refusal codes), such as Claude Code's own error when this server died.

The step budget is counted here: each ``computer`` call the adapter delivered as an action is
one step (a screenshot, or a call refused with a code, is not); past the budget a call is
answered ``STEP_BUDGET_EXHAUSTED`` and not relayed. OSWorld's own ``--max_steps`` caps the loop
as well. Every error the agent sees is a code
(``SHIM_ERROR <CODE>``), never prose. Standard library only: it imports nothing from the gate,
the hook, OSWorld or the grader, and reads no file.
"""

import json
import os
import socket
import sys

SERVER_NAME = "myco-osworld"
RUN_ENV = "MYCO_OSWORLD_RUN_ID"
STEP_BUDGET_ENV = "MYCO_OSWORLD_STEP_BUDGET"
TOOL_NAMES = ("screenshot", "computer")
PROTOCOL_VERSION = "2025-06-18"
RELAY_TIMEOUT_S = 900
REPLY_LIMIT = 16 * 1024 * 1024
# The relay failed, not the agent: the adapter turns each of these into a HarnessFault.
RELAY_FAULT_CODES = ("RELAY_UNAVAILABLE", "RELAY_REPLY_TOO_LARGE", "RELAY_REPLY_MALFORMED")
# The shim's other codes: the agent's own (a call it should not have made, or its budget). Any
# error result of a shim tool that carries neither these nor the adapter's refusal codes is a
# harness fault (myco_claude_code_agent.shim_result_fault).
SHIM_AGENT_CODES = ("UNKNOWN_TOOL", "BAD_ARGUMENTS", "STEP_BUDGET_EXHAUSTED")

# The computer-use actions the adapter maps to OSWorld actions (myco_claude_code_agent.py).
COMPUTER_ACTIONS = ("left_click", "right_click", "middle_click", "double_click", "triple_click",
                    "mouse_move", "left_click_drag", "type", "key", "scroll", "wait",
                    "screenshot")

TOOLS = [
    {
        "name": "screenshot",
        "description": "Take a screenshot of the desktop. Costs no step.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "computer",
        "description": (
            "Perform one mouse or keyboard action on the desktop (one step) and get a "
            "screenshot back. Coordinates are screen pixels [x, y]. key takes xdotool-style "
            "names joined by '+', e.g. 'ctrl+s', 'Return'."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": list(COMPUTER_ACTIONS)},
                "coordinate": {"type": "array", "items": {"type": "integer"},
                               "minItems": 2, "maxItems": 2},
                "start_coordinate": {"type": "array", "items": {"type": "integer"},
                                     "minItems": 2, "maxItems": 2},
                "text": {"type": "string"},
                "scroll_direction": {"type": "string",
                                     "enum": ["up", "down", "left", "right"]},
                "scroll_amount": {"type": "integer", "minimum": 1, "maximum": 50},
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
]


def error_result(code):
    """A tool error the agent sees: a code, never prose."""
    return {"content": [{"type": "text", "text": "SHIM_ERROR %s" % code}], "isError": True}


def relay(path, run_id, tool, arguments):
    """One tool call to the adapter; its reply (MCP tool result) or a code."""
    request = (json.dumps({"runId": run_id, "tool": tool, "input": arguments}) + "\n").encode()
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(RELAY_TIMEOUT_S)
            conn.connect(path)
            conn.sendall(request)
            conn.shutdown(socket.SHUT_WR)
            chunks, size = [], 0
            while True:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                size += len(chunk)
                if size > REPLY_LIMIT:
                    return error_result("RELAY_REPLY_TOO_LARGE")
                chunks.append(chunk)
    except OSError:
        return error_result("RELAY_UNAVAILABLE")
    try:
        reply = json.loads(b"".join(chunks).decode("utf-8"))
    except ValueError:
        return error_result("RELAY_REPLY_MALFORMED")
    if (not isinstance(reply, dict) or not isinstance(reply.get("content"), list)
            or type(reply.get("isError")) is not bool):
        return error_result("RELAY_REPLY_MALFORMED")
    return {"content": reply["content"], "isError": reply["isError"]}


class Shim:
    """The server's state: one trial, one budget, the steps used."""

    def __init__(self, relay_path, run_id, step_budget, send=relay):
        self.relay_path = relay_path
        self.run_id = run_id
        self.step_budget = step_budget
        self.steps = 0
        self.send = send
        self.fault = None

    def _relay(self, name, arguments):
        """Relay one call; a relay fault latches, so no later call is relayed."""
        result = self.send(self.relay_path, self.run_id, name, arguments)
        content = result.get("content") if result.get("isError") is True else None
        text = content[0].get("text") if isinstance(content, list) and len(content) == 1 \
            and isinstance(content[0], dict) else None
        for code in RELAY_FAULT_CODES:
            if text == "SHIM_ERROR %s" % code:
                self.fault = code
        return result

    def call(self, name, arguments):
        if self.fault is not None:
            return error_result(self.fault)
        if name not in TOOL_NAMES:
            return error_result("UNKNOWN_TOOL")
        if not isinstance(arguments, dict):
            return error_result("BAD_ARGUMENTS")
        if name != "computer" or arguments.get("action") == "screenshot":
            return self._relay(name, arguments)
        if self.steps >= self.step_budget:
            return error_result("STEP_BUDGET_EXHAUSTED")
        result = self._relay(name, arguments)
        # A step is an action the desktop received; a refused or undelivered call is not one.
        if result.get("isError") is False:
            self.steps += 1
        return result

    def handle(self, msg):
        """One JSON-RPC message in; the reply object, or None for a notification."""
        if not isinstance(msg, dict):
            return {"jsonrpc": "2.0", "id": None,
                    "error": {"code": -32600, "message": "INVALID_REQUEST"}}
        method, mid = msg.get("method"), msg.get("id")
        if "id" not in msg:
            return None
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        if method == "initialize":
            version = params.get("protocolVersion")
            return {"jsonrpc": "2.0", "id": mid, "result": {
                "protocolVersion": version if isinstance(version, str) else PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME, "version": "1"}}}
        if method == "ping":
            return {"jsonrpc": "2.0", "id": mid, "result": {}}
        if method == "tools/list":
            return {"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}}
        if method == "tools/call":
            return {"jsonrpc": "2.0", "id": mid,
                    "result": self.call(params.get("name"), params.get("arguments", {}))}
        return {"jsonrpc": "2.0", "id": mid,
                "error": {"code": -32601, "message": "METHOD_NOT_FOUND"}}


def binding(argv, environ):
    """The shim's binding from its argv and environment, or None when it is not bound."""
    if len(argv) != 3 or argv[2] != "mcp" or argv[1].startswith("-") or not argv[1]:
        return None
    run_id = environ.get(RUN_ENV, "")
    budget = environ.get(STEP_BUDGET_ENV, "")
    if not run_id or not budget.isdigit() or int(budget) < 1:
        return None
    return argv[1], run_id, int(budget)


def main():
    bound = binding(sys.argv, os.environ)
    if bound is None:
        sys.stderr.write("SHIM_UNBOUND\n")
        return 2
    shim = Shim(*bound)
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            out = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "PARSE_ERROR"}}
        else:
            out = shim.handle(msg)
        if out is not None:
            sys.stdout.write(json.dumps(out) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
