"""A fake headless Claude Code for test/benchmark/osworld-claude-code.test.ts (no model, no network).

    python3 -I fake_claude_code.py <script.json> <claude argv...>

The test starts it through a one-file executable named ``claude`` (the route runs exactly one
absolute executable path named ``claude``, with no argument of its own), which passes the script
path. It does what the real ``claude -p --input-format stream-json --output-format stream-json
--verbose`` does with an MCP config, as far as the adapter can see: it starts the MCP servers
named in its one ``--mcp-config`` file (with exactly the environment the file gives them), runs
the MCP handshake, prints the session's ``system``/``init`` line (with its ``apiKeySource``),
reads one user message per turn from stdin, makes the scripted tool calls, prints each tool
result as a stream-json ``user`` message, and prints one stream-json ``result`` line per turn.
Every step is appended to the script's report file, so the test asserts on what it saw: its
argv, its environment's NAMES (never values), the tools the server listed, the user messages,
and each tool result (codes and decoded screenshot bytes).

Script: {"report": path, "turns": [[step, ...], ...], "serverEnv"?: {...}, "relayPath"?: path,
"apiKeySource"?: str, "noInit"?: bool, "shimFailed"?: bool, "initMcpServers"?: [...],
"initTools"?: [...]}. A step is one of {"call": tool, "input": {...}},
{"relay": request-object-or-raw-string} (sent straight to the adapter's relay socket, as a
misbound or broken shim would), {"final": text}, {"errorResult": true}, {"exit": code},
{"sleep": seconds}, {"killShim": true}, {"toolResult": {...}} (one raw tool_result block,
printed as the session's user line, after an assistant tool_use line for ``"useName"``).

As Claude Code does, the init line lists each MCP server's status (``mcp_servers``) and the
session's tools. ``shimFailed`` is a shim that never connected: it is not started, the init line
shows it ``failed`` with no tools, and the model has nothing to call. ``killShim`` kills the
running shim; a later call is answered as Claude Code answers a call to a dead server, with the
error result ``MCP error -32000: Connection closed``.
"""

import base64
import json
import os
import socket
import subprocess
import sys
import time

SCRIPT = sys.argv[1]
ARGV = sys.argv[2:]
with open(SCRIPT, encoding="utf-8") as _f:
    PLAN = json.load(_f)


def note(kind, **data):
    with open(PLAN["report"], "a", encoding="utf-8") as f:
        f.write(json.dumps(dict(data, kind=kind)) + "\n")


def flag(name):
    return ARGV[ARGV.index(name) + 1]


def emit(msg):
    print(json.dumps(msg), flush=True)


note("start", argv=ARGV, envNames=sorted(os.environ))
with open(flag("--mcp-config"), encoding="utf-8") as _f:
    CONFIG = json.load(_f)
note("config", config=CONFIG)
(NAME, SERVER), = CONFIG["mcpServers"].items()
server_env = dict(SERVER.get("env", {}))
# A tampered server environment (the test's run-id mismatch case): the shim then reports
# another trial's run id to the adapter.
server_env.update(PLAN.get("serverEnv", {}))
ARGS = list(SERVER["args"])
RELAY = ARGS[1]
if "relayPath" in PLAN:
    # A shim pointed at a relay that is not there (the test's unreachable-relay case).
    ARGS[1] = PLAN["relayPath"]
server = None if PLAN.get("shimFailed") else subprocess.Popen(
    [SERVER["command"]] + ARGS, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    env=server_env)
_ids = [0]
MCP_CLOSED = "MCP error -32000: Connection closed"


def rpc(method, params=None, notify=False):
    msg = {"jsonrpc": "2.0", "method": method}
    if params is not None:
        msg["params"] = params
    if not notify:
        _ids[0] += 1
        msg["id"] = _ids[0]
    server.stdin.write(json.dumps(msg) + "\n")
    server.stdin.flush()
    if notify:
        return None
    return json.loads(server.stdout.readline())


def raw_relay(request):
    """Send one request straight to the adapter's relay socket; return its reply bytes."""
    data = request if isinstance(request, str) else json.dumps(request)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(30)
        conn.connect(RELAY)
        conn.sendall(data.encode("utf-8"))
        conn.shutdown(socket.SHUT_WR)
        chunks = []
        while True:
            try:
                chunk = conn.recv(65536)
            except OSError:
                break
            if not chunk:
                break
            chunks.append(chunk)
    return b"".join(chunks).decode("utf-8", "replace")


if server is None:
    tools = []
    note("tools", server=NAME, names=[], serverInfo=None)
else:
    init = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                              "clientInfo": {"name": "fake-claude", "version": "1"}})
    rpc("notifications/initialized", notify=True)
    tools = rpc("tools/list")["result"]["tools"]
    note("tools", server=NAME, names=[t["name"] for t in tools],
         serverInfo=init["result"]["serverInfo"])
if not PLAN.get("noInit"):
    emit({"type": "system", "subtype": "init", "session_id": "fake-session",
          "apiKeySource": PLAN.get("apiKeySource", "none"),
          "mcp_servers": PLAN.get("initMcpServers", [
              {"name": NAME, "status": "failed" if server is None else "connected"}]),
          "tools": PLAN.get("initTools", ["mcp__%s__%s" % (NAME, t["name"]) for t in tools])})


def tool_call(name, arguments):
    """One tool call as Claude Code makes it: the MCP result, or its error for a dead server."""
    if server is None or server.poll() is not None:
        return {"content": [{"type": "text", "text": MCP_CLOSED}], "isError": True}
    return rpc("tools/call", {"name": name, "arguments": arguments})["result"]


def emit_tool_use(use_id, name, arguments):
    emit({"type": "assistant", "message": {"role": "assistant", "content": [
        {"type": "tool_use", "id": use_id, "name": name, "input": arguments}]}})

turns = list(PLAN["turns"])
n = 0
for line in sys.stdin:
    if not line.strip():
        continue
    msg = json.loads(line)
    text = "".join(b.get("text", "") for b in msg["message"]["content"])
    note("user", text=text)
    steps = turns.pop(0) if turns else [{"final": "no more scripted turns"}]
    n += 1
    for step in steps:
        if "call" in step:
            _ids[0] += 1
            use_id = "toolu_%d" % _ids[0]
            emit_tool_use(use_id, "mcp__%s__%s" % (NAME, step["call"]), step.get("input", {}))
            result = tool_call(step["call"], step.get("input", {}))
            seen = []
            echoed = []
            for block in result["content"]:
                if block.get("type") == "image":
                    seen.append({"image": base64.b64decode(block["data"]).decode("latin-1")})
                    echoed.append({"type": "image", "source": "elided"})
                else:
                    seen.append({"text": block.get("text")})
                    echoed.append({"type": "text", "text": block.get("text")})
            note("result", tool=step["call"], input=step.get("input", {}),
                 isError=result["isError"], content=seen)
            # As Claude Code's verbose stream-json does: the tool result, as a user message.
            emit({"type": "user", "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": use_id,
                 "content": echoed, "is_error": result["isError"]}]}})
        elif "toolResult" in step:
            _ids[0] += 1
            use_id = "toolu_%d" % _ids[0]
            if "useName" in step:
                emit_tool_use(use_id, step["useName"], {})
            emit({"type": "user", "message": {"role": "user", "content": [
                dict(step["toolResult"], type="tool_result", tool_use_id=use_id)]}})
            note("toolResult", block=step["toolResult"])
        elif step.get("killShim"):
            server.kill()
            server.wait()
            note("killShim")
        elif "relay" in step:
            note("relay", reply=raw_relay(step["relay"]))
        elif "sleep" in step:
            time.sleep(step["sleep"])
        elif "exit" in step:
            note("exit", code=step["exit"])
            sys.exit(step["exit"])
        elif step.get("errorResult"):
            emit({"type": "result", "subtype": "error_during_execution", "is_error": True,
                  "session_id": "fake-session", "num_turns": n})
        else:
            emit({"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "text", "text": step["final"]}]}})
            emit({"type": "result", "subtype": "success", "is_error": False,
                  "result": step["final"], "session_id": "fake-session",
                  "num_turns": n, "total_cost_usd": 0.0})
note("eof")
