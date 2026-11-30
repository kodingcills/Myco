"""A fake headless Claude Code for test/benchmark/osworld-claude-code.test.ts (no model, no network).

    python3 -I fake_claude_code.py <script.json> <claude argv...>

It does what the real ``claude -p --input-format stream-json --output-format stream-json`` does
with an MCP config, as far as the adapter can see: it starts the MCP servers named in its one
``--mcp-config`` file (with exactly the environment the file gives them), runs the MCP handshake,
reads one user message per turn from stdin, makes the scripted tool calls, and prints one
stream-json ``result`` line per turn. Every step is appended to the script's report file, so the
test asserts on what it saw: its argv, its environment's NAMES (never values), the tools the
server listed, the user messages, and each tool result (codes and decoded screenshot bytes).

Script: {"report": path, "turns": [[step, ...], ...], "serverEnv"?: {...}}. A step is one of
{"call": tool, "input": {...}}, {"final": text}, {"errorResult": true}, {"exit": code},
{"sleep": seconds}.
"""

import base64
import json
import os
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


note("start", argv=ARGV, envNames=sorted(os.environ))
with open(flag("--mcp-config"), encoding="utf-8") as _f:
    CONFIG = json.load(_f)
note("config", config=CONFIG)
(NAME, SERVER), = CONFIG["mcpServers"].items()
server_env = dict(SERVER.get("env", {}))
# A tampered server environment (the test's run-id mismatch case): the shim then reports
# another trial's run id to the adapter.
server_env.update(PLAN.get("serverEnv", {}))
server = subprocess.Popen([SERVER["command"]] + list(SERVER["args"]),
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                          env=server_env)
_ids = [0]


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


init = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                          "clientInfo": {"name": "fake-claude", "version": "1"}})
rpc("notifications/initialized", notify=True)
tools = rpc("tools/list")["result"]["tools"]
note("tools", server=NAME, names=[t["name"] for t in tools], serverInfo=init["result"]["serverInfo"])
print(json.dumps({"type": "system", "subtype": "init", "session_id": "fake-session",
                  "tools": ["mcp__%s__%s" % (NAME, t["name"]) for t in tools]}), flush=True)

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
            res = rpc("tools/call", {"name": step["call"], "arguments": step.get("input", {})})
            result = res["result"]
            seen = []
            for block in result["content"]:
                if block.get("type") == "image":
                    seen.append({"image": base64.b64decode(block["data"]).decode("latin-1")})
                else:
                    seen.append({"text": block.get("text")})
            note("result", tool=step["call"], input=step.get("input", {}),
                 isError=result["isError"], content=seen)
        elif "sleep" in step:
            time.sleep(step["sleep"])
        elif "exit" in step:
            note("exit", code=step["exit"])
            sys.exit(step["exit"])
        elif step.get("errorResult"):
            print(json.dumps({"type": "result", "subtype": "error_during_execution",
                              "is_error": True, "session_id": "fake-session", "num_turns": n}),
                  flush=True)
        else:
            print(json.dumps({"type": "result", "subtype": "success", "is_error": False,
                              "result": step["final"], "session_id": "fake-session",
                              "num_turns": n, "total_cost_usd": 0.0}), flush=True)
note("eof")
