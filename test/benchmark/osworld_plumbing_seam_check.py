"""Scenario driver for test/benchmark/osworld-plumbing-seam.test.ts (#962 follow-up 3; fakes only).

    python3 -I osworld_plumbing_seam_check.py <adapter_dir> <hook_dir> <run_dir> <scenario>

The run directory was planned by the TypeScript plumbing plan (``planOsworldPlumbing``): its
manifest and its route file. This driver builds the REAL route from that route file, exactly as
the runner patch does (``ClaudeCodeAgent.from_route_file``), wraps it with the REAL DONE gate
hook in the gated arm (with a fake stdio gate server), and runs one episode in the shape of
OSWorld's own loop with a fake ``claude`` (test/benchmark/fake_claude_code.py) that talks MCP to
the real shim. It writes what OSWorld's runner writes for the trial (``traj.jsonl`` and, when
the episode ended, ``result.txt``) under the run's ``results`` directory. The route writes its
own ``launch.json`` and ``episode.jsonl`` and the hook's recorder writes the decisions. The
TypeScript test then runs the REAL plumbing check over the directory. No model, no network, no
VM.

Scenarios: ``pass`` (two actions, a refused DONE, a verified DONE) and ``never-connected`` (the
init line shows the shim failed; the route must end the episode as a harness fault).

Runner mode (#1091, test/benchmark/upstream-r1-launch-e2e.test.ts):

    python3 -I osworld_plumbing_seam_check.py <module_dir> <module_dir> - <scenario> <runner.json>

The fake patched runner hands over what the real one takes from its argv: the route file
(``--myco_model_route``), the result dir (``--result_dir``), the arm, the task, the run id
(``<--myco_run_prefix>-<task>``), the model, the task's domain and the step budget, plus a
directory for the test's fakes. Nothing is read from a plumbing manifest: the route builds
itself from the route file alone, and writes its records to the run directory that file names.
"""

import json
import os
import stat
import sys

ADAPTER, HOOK, RUN_DIR, SCENARIO = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
sys.path.insert(0, ADAPTER)
sys.path.insert(0, HOOK)
import myco_claude_code_agent as route  # noqa: E402
import myco_done_gate as hook  # noqa: E402
import myco_profile_capture as capture  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
FAKE = os.path.join(HERE, "fake_claude_code.py")
INSTRUCTION = "Make the title of slide 1 bold and save the presentation."
CLICK = {"call": "computer", "input": {"action": "left_click", "coordinate": [100, 200]}}
SAVE = {"call": "computer", "input": {"action": "key", "text": "ctrl+s"}}


def reply(verdict, accepted, codes):
    return {"apiVersion": "myco.gate/v1", "verdict": verdict, "accepted": accepted,
            "reasonCodes": codes}


def write_fake_claude(path, script):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write("#!%s -I\nimport runpy, sys\nsys.argv = [%r, %r] + sys.argv[1:]\n"
                "runpy.run_path(%r, run_name='__main__')\n" % (sys.executable, FAKE, script, FAKE))
    os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def gate_server(folder, replies):
    """A fake myco-gate stdio server: answers each tools/call with the next scripted reply."""
    queue_file = os.path.join(folder, "gate-replies.json")
    with open(queue_file, "w", encoding="utf-8") as f:
        json.dump(replies, f)
    server = os.path.join(folder, "gate_server.py")
    with open(server, "w", encoding="utf-8") as f:
        f.write(
            "import json, sys\n"
            "q = sys.argv[1]\n"
            "for line in sys.stdin:\n"
            "    m = json.loads(line)\n"
            "    if m.get('method') == 'tools/call':\n"
            "        r = json.load(open(q)); reply = r.pop(0); json.dump(r, open(q, 'w'))\n"
            "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result':"
            " {'content': [], 'structuredContent': reply, 'isError': False}}), flush=True)\n")
    return [sys.executable, "-I", server, queue_file]


class FakeEnv:
    """DesktopEnv.step's contract: DONE/FAIL end the episode, WAIT is a no-op."""

    def __init__(self):
        self.n = 0
        self.vm_ip = "127.0.0.1"

    def obs(self):
        return {"screenshot": ("screen-%d" % self.n).encode()}

    def step(self, action, pause=2):
        self.n += 1
        kind = action.get("action_type") if isinstance(action, dict) else action
        return self.obs(), 0, kind in ("DONE", "FAIL"), {}


def no_desktop(_vm_path):
    raise RuntimeError("no desktop in this test")


if len(sys.argv) > 5:
    with open(sys.argv[5], encoding="utf-8") as f:
        runner = json.load(f)
    manifest = {k: runner[k] for k in ("arm", "taskId", "runId", "modelId", "domain", "maxSteps")}
    route_file, result_dir, side = runner["routeFile"], runner["resultDir"], runner["fakesDir"]
else:
    with open(os.path.join(RUN_DIR, "plumbing-run.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    route_file = os.path.join(RUN_DIR, "model-route.json")
    result_dir = os.path.join(RUN_DIR, "results")
    side = os.path.join(RUN_DIR, "test-fakes")
with open(route_file, encoding="utf-8") as f:
    claude = json.load(f)["claudeCommand"]
os.makedirs(side, exist_ok=True)
plan = {"report": os.path.join(side, "fake-report.jsonl"),
        "turns": [[CLICK, SAVE, {"final": "Saved."}], [{"final": "Checked; done."}]]}
if SCENARIO == "never-connected":
    plan["shimFailed"] = True
script = os.path.join(side, "fake-script.json")
with open(script, "w", encoding="utf-8") as f:
    json.dump(plan, f)
write_fake_claude(claude, script)

environ = {"HOME": side, "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "C.UTF-8"}
agent = route.ClaudeCodeAgent.from_route_file(route_file, environ=environ)


def no_office(_vm_path, route_name, body):
    """The provider's desktop call to a desktop with no matching LibreOffice process."""
    if route_name == "/execute" and body.get("command") == [
            "ps", "-C", "soffice.bin", "-o", "state=,nlwp="]:
        return 200, json.dumps({"status": "success", "output": "", "error": "",
                                "returncode": 1}).encode()
    return 500, b""

evidence = os.path.join(side, "evidence")
os.makedirs(evidence, exist_ok=True)
wrapped = hook.wrap_agent(
    agent, manifest["arm"],
    gate_server(side, [reply("refuted", False, ["ORACLE_FAIL", "TARGET_MISMATCH"]),
                       reply("verified", True, ["ORACLE_PASS"])]) + ["--evidence-root", evidence],
    task_id=manifest["taskId"], run_id=manifest["runId"],
    controller=hook.ControllerHandle(no_desktop, "fleet@sha256:" + "a" * 64),
    # #1092: the real capture, with a desktop that has no profile (the fake gate reads nothing)
    # and, #1122, no LibreOffice running, so nothing is closed or reopened.
    profile=capture.GuestProfile(lambda vm, path, limit: ("missing", None),
                                 "fleet@sha256:" + "a" * 64, no_office))

example = os.path.join(result_dir, "claude_computer_use", "screenshot",
                       manifest["modelId"], manifest["domain"], manifest["taskId"])
os.makedirs(example, exist_ok=True)
env = FakeEnv()
out = {"error": None}
try:
    # The shape of lib_run_single.run_single_example: one traj.jsonl line per action, then the
    # evaluator's score in result.txt once the loop ends.
    wrapped.reset(vm_ip=env.vm_ip)
    obs = env.obs()
    done = False
    step_idx = 0
    with open(os.path.join(example, "traj.jsonl"), "w", encoding="utf-8") as traj:
        while not done and step_idx < manifest["maxSteps"]:
            _response, actions = wrapped.predict(INSTRUCTION, obs)
            for action in actions:
                obs, _reward, done, _info = env.step(action, 0)
                traj.write(json.dumps({"step_num": step_idx + 1, "action": action}) + "\n")
                if done:
                    break
            step_idx += 1
    with open(os.path.join(example, "result.txt"), "w", encoding="utf-8") as f:
        f.write("1.0\n")
except Exception as exc:  # noqa: BLE001 - recorded for the test
    out["error"] = [type(exc).__name__, str(exc)]
finally:
    agent.close()
print(json.dumps(out))
