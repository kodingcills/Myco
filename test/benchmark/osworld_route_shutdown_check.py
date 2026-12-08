"""Run the route in a fake OSWorld worker and report which processes survive shutdown."""

import json
import multiprocessing
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


FAKE_CLAUDE = """
import json, os, signal, time

signal.signal(signal.SIGTERM, signal.SIG_IGN)
descendant = os.fork()
if descendant == 0:
    time.sleep(30)
    os._exit(0)

if {leader_exits!r}:
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
with open({ready!r} + '.tmp', 'w') as f:
    json.dump(dict(claude=os.getpid(), descendant=descendant, session=os.getsid(0)), f)
os.replace({ready!r} + '.tmp', {ready!r})
time.sleep(30)
"""


def read_ready(path):
    deadline = time.monotonic() + 5
    while not path.exists() and time.monotonic() < deadline:
        time.sleep(0.01)
    return json.loads(path.read_text())


def run_worker(adapter, work, mode):
    sys.path.insert(0, adapter)
    from myco_claude_code_agent import ClaudeCodeAgent

    work = Path(work)
    route_file = work / "route.json"
    route_file.write_text(json.dumps({
        "schema": "myco.osworld.model-route/1", "route": "headless-claude-code-ultra",
        "runDir": str(work), "modelId": "fake", "stepBudget": 2,
        "claudeCommand": str(work / "claude"), "turnTimeoutS": 30, "taskTimeoutS": 30,
    }))
    agent = ClaudeCodeAgent.from_route_file(route_file, environ={})
    agent.myco_bind_trial("fake-task", "fake-run")
    if mode == "normal":
        try:
            agent._start("fake instruction")
            read_ready(work / "ready.json")
        finally:
            agent.close()
    else:
        agent.predict("fake instruction", {"screenshot": b"fake screenshot"})


def run_runner(adapter, work, mode):
    worker = None

    def shutdown(signum, _frame):
        # The OSWorld parent forwards SIGTERM and gives workers one second to exit.
        if worker is not None:
            worker.terminate()
            worker.join(timeout=1)
            if worker.is_alive():
                worker.kill()
                worker.join()
        sys.exit(128 + signum)

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    if mode == "interrupt":
        run_worker(adapter, work, mode)
    else:
        worker = multiprocessing.get_context("fork").Process(
            target=run_worker, args=(adapter, work, mode), daemon=True)
        worker.start()
        worker.join()
        sys.exit(worker.exitcode)


def alive(pid):
    # A reparented descendant can briefly remain as a zombie pending OS reaping.
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True,
                           text=True, timeout=2).stdout.strip()
    return bool(state) and not state.startswith("Z")


def check(adapter, work, mode):
    work = Path(work)
    work.mkdir()
    ready = work / "ready.json"
    claude = work / "claude"
    claude.write_text("#!%s -I\n" % sys.executable + FAKE_CLAUDE.format(
        ready=str(ready), leader_exits=mode == "terminate"))
    claude.chmod(0o700)
    runner = subprocess.Popen([sys.executable, "-I", __file__, adapter, str(work), mode],
                              start_new_session=True)
    try:
        pids = read_ready(ready)
        if mode != "normal":
            runner.send_signal(signal.SIGTERM if mode == "terminate" else signal.SIGINT)
        status = runner.wait(timeout=5)
        survivors = [name for name in ("claude", "descendant") if alive(pids[name])]
        return {"status": status, "separateSession": pids["session"] == pids["claude"],
                "survivors": survivors}
    finally:
        if runner.poll() is None:
            os.killpg(runner.pid, signal.SIGKILL)
            runner.wait(timeout=2)
        # A failed test or teardown mutant must not leave its own fakes running.
        if ready.exists():
            pids = json.loads(ready.read_text())
            for name in ("claude", "descendant"):
                if alive(pids[name]):
                    try:
                        os.kill(pids[name], signal.SIGKILL)
                    except ProcessLookupError:
                        pass


if len(sys.argv) == 4:
    run_runner(*sys.argv[1:])
else:
    adapter_dir, work_dir = sys.argv[1:]
    print(json.dumps({mode: check(adapter_dir, Path(work_dir) / mode, mode)
                      for mode in ("terminate", "interrupt", "normal")}))
