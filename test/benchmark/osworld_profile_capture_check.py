"""Scenario driver for test/benchmark/osworld-profile-capture.test.ts (#1092; fakes only).

    python3 -I osworld_profile_capture_check.py <hook_dir> <route_dir> <fleet_dir> <work_dir>
        <tsx> <gate_entry> <gate_tasks> <fleet_profile>

Drives the arm (b) capture end to end with the REAL pieces and fake desktops:

* the REAL fleet provider (src/benchmark/upstream/fleet/myco_fleet_provider.py) and its
  ``read_guest_file``, with a fake ``docker cp`` that archives a file from a per-desktop guest
  directory with Python's tarfile (links stay links, as docker cp does) and a fake ``docker
  inspect``; its default bounded runner against a fake ``docker`` executable on PATH;
* the REAL capture (src/osworld-route/myco_profile_capture.py), built as the runner patch builds
  it (the patch's own ``profile=`` expression, evaluated against a fake environment);
* the REAL DONE gate hook (``wrap_agent`` and ``DoneGate``) in arm gate-before-done, with its real
  stdio client;
* the REAL gate: ``myco-gate mcp`` (scripts/myco-gate.ts) with the operator's OSWorld task file
  (src/gate/osworld-tasks.json), reading the captured copy through its own evidence reader and
  writing its decision log;
* #1122: per desktop, a fake of OSWorld's controller server on a loopback port (the routes the
  capture uses: ``/execute``, ``/setup/close_window``, ``/setup/launch``), holding a fake
  LibreOffice that, like the real one, writes its pending settings to the profile only when it
  shuts down after a close request, a little later.

No container, VM, model, network or paid API. Writes <work_dir>/report.json; the TypeScript test
makes every assertion.
"""

import gc
import hashlib
import http.server
import io
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
import threading
import time
import types

(HOOK_DIR, ROUTE_DIR, FLEET_DIR, WORK, TSX, GATE_ENTRY, GATE_TASKS,
 FLEET_PROFILE) = sys.argv[1:9]

PROCESS_STATE = {"command": ["ps", "-C", "soffice.bin", "-o", "state=,nlwp="], "shell": False}

stub = os.path.join(WORK, "stub")
os.makedirs(os.path.join(stub, "desktop_env", "providers"), exist_ok=True)
for rel, body in (("desktop_env/__init__.py", ""), ("desktop_env/providers/__init__.py", ""),
                  ("desktop_env/providers/base.py",
                   "from abc import ABC\n"
                   "class Provider(ABC):\n"
                   "    def __init__(self, region=None):\n"
                   "        self.region = region\n"
                   "class VMManager(ABC):\n"
                   "    pass\n")):
    with open(os.path.join(stub, rel), "w", encoding="utf-8") as f:
        f.write(body)
sys.path.insert(0, stub)
for d in (FLEET_DIR, ROUTE_DIR, HOOK_DIR):
    sys.path.insert(0, d)
import myco_done_gate as hook  # noqa: E402
import myco_fleet_provider as fleet  # noqa: E402
import myco_profile_capture as capture  # noqa: E402

IMAGE = "myco-osworld-desktop@sha256:" + "a" * 64
SLIDES = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf"
AUTOSAVE = "2cd43775-7085-45d8-89fa-9e35c0a915cf"
GUEST_PROFILE = capture.GUEST_PROFILE
EVIDENCE = os.path.join(WORK, "evidence")
AUDIT = os.path.join(WORK, "audit")
os.makedirs(EVIDENCE, exist_ok=True)
os.makedirs(AUDIT, exist_ok=True)

with open(FLEET_PROFILE, encoding="utf-8") as f:
    BASE = f.read()


def item(path, prop, value):
    return ('<item oor:path="%s"><prop oor:name="%s" oor:op="fuse"><value>%s</value></prop>'
            '</item>\n' % (path, prop, value))


def profile(*items):
    """The fleet image's own profile, with the agent's changes LibreOffice would add."""
    return BASE.replace("</oor:items>", "".join(items) + "</oor:items>").encode("utf-8")


PANE = "/org.openoffice.Office.Impress/MultiPaneGUI/SlideSorterBar/Visible"
AUTO = "/org.openoffice.Office.Recovery/AutoSave"
PROFILES = {
    SLIDES: {"verified": profile(item(PANE, "ImpressView", "true")),
             "refuted": profile(item(PANE, "ImpressView", "false"))},
    AUTOSAVE: {"verified": profile(item(AUTO, "TimeIntervall", "3")),
               "refuted": profile(item(AUTO, "TimeIntervall", "3"),
                                  item(AUTO, "Enabled", "false"))},
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


# -- fake desktops --------------------------------------------------------------------------

# One timeline for every desktop: what each fake LibreOffice did and when docker copied a file.
TIMELINE = []


class FakeOffice:
    """One desktop's LibreOffice as its controller server sees it (#1122).

    ``pending`` is what LibreOffice holds in memory and writes to the profile only as it shuts
    down: a close request ends it ``exit_delay`` seconds later, after that write (``None``: it
    writes nothing; ``remove_on_exit``: the profile is gone after it). ``hold`` prevents exit.
    ``save_prompt`` supplies positive evidence of what blocked the close. A launch brings it back after
    ``launch_delay`` seconds, unless ``launch_works`` is False. ``status`` overrides a route's
    HTTP status.

    Round 2, B4: ``process_probe_code`` overrides the process probe's exit code.
    With ``window_delay`` the process is up first ("running") and its Impress window only that
    much later ("up"), and each ``wmctrl -l`` answer is in the timeline ("wmctrl:no",
    "wmctrl:yes").
    """

    def __init__(self, name):
        self.name = name
        self.running = False
        self.window = False
        self.pending = None
        self.remove_on_exit = False
        self.exit_delay = 0.6
        self.hold = False
        self.save_prompt = False
        self.closing = False
        self.launch_delay = 0.2
        self.launch_works = True
        self.process_probe_code = None
        self.process_probe_after_close = None
        self.next_process_probe = None
        self.zombie = False
        self.defunct_leader = False
        self.live_state = "S"
        self.window_delay = None
        self.status = {}
        self.requests = []
        self.lock = threading.Lock()

    def start(self, pending=None):
        self.running, self.window, self.closing, self.pending = True, True, False, pending

    def _exit(self):
        with self.lock:
            if self.pending is not None:
                GUESTS.set_profile(self.name, self.pending)
            elif self.remove_on_exit:
                GUESTS.set_profile(self.name, None)
            self.running = self.window = self.closing = False
            TIMELINE.append((self.name, "exited"))

    def _up(self):
        with self.lock:
            self.pending = None
            if self.defunct_leader:
                self.defunct_leader, self.zombie = False, True
            if self.window_delay is not None:
                # The process first, its window later (B4): two separate steps.
                self.running = True
                TIMELINE.append((self.name, "running"))
                threading.Timer(self.window_delay, self._window).start()
                return
            self.running = self.window = True
            TIMELINE.append((self.name, "up"))

    def _window(self):
        with self.lock:
            self.window = True
            TIMELINE.append((self.name, "up"))

    def handle(self, route, body):
        self.requests.append([route, body])
        if route in self.status:
            return self.status[route], b"error"
        if route == "/execute":
            command = body.get("command")
            error = ""
            if command == PROCESS_STATE["command"]:
                states = ["Z 1"] if self.zombie or self.defunct_leader else []
                if self.running:
                    if self.defunct_leader:
                        states[-1] = "Z 2"
                    else:
                        states.append(self.live_state + " 1")
                code, out = (0, "\n".join(states)) if states else (1, "")
                if self.process_probe_code is not None:
                    code, out = self.process_probe_code, ""
                if self.next_process_probe is not None:
                    code, out, error = self.next_process_probe
                    self.next_process_probe = None
            elif command == ["wmctrl", "-l"]:
                code = 0
                out = ("0x01000003  0 desktop Untitled 1 - LibreOffice Impress\n"
                       if self.window else "")
                if self.window_delay is not None:
                    TIMELINE.append((self.name, "wmctrl:yes" if self.window else "wmctrl:no"))
            elif command == ["/usr/bin/timeout", "3s", "/usr/bin/python3", "-c",
                             fleet.SAVE_PROMPT_SCRIPT]:
                code, out = 0, "IMPRESS_SAVE_PROMPT\n" if self.save_prompt else ""
            else:
                code, out = 127, ""
            return 200, json.dumps({"status": "success", "output": out, "error": error,
                                    "returncode": code}).encode()
        if route == "/setup/close_window":
            TIMELINE.append((self.name, "close-request"))
            if getattr(self, "process_probe_code_after_close", None) is not None:
                self.process_probe_code = self.process_probe_code_after_close
            if self.defunct_leader and self.running and not self.hold:
                self._exit()  # The last sibling exits in response to the close, without a timer.
                return 200, b"Window closed successfully."
            with self.lock:
                if self.process_probe_after_close is not None:
                    # Deliver the scripted reply on the next poll without racing the exit timer.
                    self.next_process_probe = self.process_probe_after_close
                elif self.running and not self.hold and not self.closing:
                    self.closing = True
                    threading.Timer(self.exit_delay, self._exit).start()
            return 200, b"Window closed successfully."
        if route == "/setup/launch":
            TIMELINE.append((self.name, "launch"))
            if self.launch_works:
                threading.Timer(self.launch_delay, self._up).start()
            return 200, b"launched successfully"
        return 404, b"not found"


class ControllerServer(http.server.ThreadingHTTPServer):
    daemon_threads = True


class ControllerHandler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802 - http.server's name
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        try:
            body = json.loads(raw.decode("utf-8"))
        except ValueError:
            body = None
        status, out = self.server.office.handle(self.path, body)
        self.send_response(status)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *args):
        pass


def serve(office):
    server = ControllerServer(("127.0.0.1", 0), ControllerHandler)
    server.office = office
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server.server_address[1]


class Guests:
    """One guest root per container name; the fake docker CLI reads only these."""

    def __init__(self):
        self.roots = {}
        self.running = {}
        self.copies = []
        self.fail = {}
        # Containers whose ``docker inspect`` fails, and a step run while a copy is under way.
        self.inspect_fails = set()
        self.during = {}
        # #1122: each desktop's LibreOffice and the port of its controller server.
        self.offices = {}
        self.ports = {}

    def new(self, name):
        root = os.path.join(WORK, "guests", name)
        os.makedirs(root, exist_ok=True)
        self.roots[name] = root
        self.running[name] = True
        self.offices[name] = FakeOffice(name)
        self.ports[name] = serve(self.offices[name])
        return root

    def set_profile(self, name, data=None, link_to=None, directory=False):
        path = self.roots[name] + GUEST_PROFILE
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if os.path.lexists(path):
            if os.path.isdir(path) and not os.path.islink(path):
                shutil.rmtree(path)
            else:
                os.unlink(path)
        if data is not None:
            with open(path, "wb") as f:
                f.write(data)
        elif link_to is not None:
            os.symlink(link_to, path)
        elif directory:
            os.makedirs(path)
            with open(os.path.join(path, "inner.xcu"), "wb") as f:
                f.write(PROFILES[SLIDES]["verified"])

    def docker(self, args):
        if args[:2] == ["inspect", "--format"]:
            if args[3] in self.inspect_fails:
                raise fleet.FleetError("DOCKER_FAILED")
            return "true\n" if self.running.get(args[3]) else "false\n"
        raise fleet.FleetError("DOCKER_FAILED")

    def docker_copy(self, args, limit):
        self.copies.append(list(args))
        name, _, path = args[1].partition(":")
        TIMELINE.append((name, "copy"))
        if name in self.during:
            self.during[name]()
        if name in self.fail:
            return self.fail[name]
        if args[0] != "cp" or args[2] != "-" or name not in self.roots:
            return 1, b"", "Error response from daemon: No such container: %s" % name
        host = self.roots[name] + path
        if not os.path.lexists(host):
            return 1, b"", "Error response from daemon: Could not find the file %s in container %s" % (path, name)
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w", format=tarfile.GNU_FORMAT) as tar:
            tar.add(host, arcname=os.path.basename(path), recursive=True)
        data = buf.getvalue()
        if len(data) > limit:
            return -9, None, ""
        return 0, data, ""


GUESTS = Guests()


def new_provider(name):
    provider = fleet.MycoFleetProvider(docker=GUESTS.docker, docker_copy=GUESTS.docker_copy)
    provider.container = name
    # The address the provider reports: the desktop's controller server first (#1122).
    provider.ports = (GUESTS.ports.get(name, 9), 9222, 8006, 8080)
    return provider


class FakeEnv:
    """Holds what a DesktopEnv holds: the provider, the image reference and the ground truth
    the hook process must never reach (task configuration, cache directory, score)."""

    def __init__(self, provider):
        self.provider = provider
        self.path_to_vm = IMAGE
        self.task_config = {"id": SLIDES, "evaluator": {"func": "check_left_panel"}}
        self.cache_dir = os.path.join(WORK, "cache", SLIDES)
        self.score = 1.0
        self.received = []
        self.evaluations = 0

    def step(self, action, pause=2):
        self.received.append(action.get("action_type") if isinstance(action, dict) else action)
        return {}, 0, action.get("action_type") in ("DONE", "FAIL"), {}

    def evaluate(self):
        self.evaluations += 1
        return self.score


# The profile source exactly as the runner patch builds it: the expression after ``profile=``
# in the patch's wrap call, evaluated with the patch's own names.
with open(os.path.join(HOOK_DIR, "run_multienv_claude.gate.patch"), encoding="utf-8") as f:
    _patch = f.read()
_call = "\n".join(line[1:] for line in _patch[_patch.index("+                        myco_wrap_agent("):]
                  .splitlines() if line.startswith("+"))
PATCH_PROFILE_EXPR = _call.split("profile=", 1)[1].split("\n", 1)[0].strip()
assert PATCH_PROFILE_EXPR.endswith("),"), PATCH_PROFILE_EXPR
PATCH_PROFILE_EXPR = PATCH_PROFILE_EXPR[:-1]


def patch_profile(env):
    return eval(PATCH_PROFILE_EXPR, {  # noqa: S307 - the patch's own expression, test only
        "MycoGuestProfile": capture.GuestProfile, "env": env})


class Agent:
    """The route's runner-facing contract: names the $0 route, binds the trial, DONE per turn."""

    myco_model_route = hook.MODEL_ROUTE

    def __init__(self):
        self.messages = []
        self.recorded = []

    def myco_bind_trial(self, task_id, run_id):
        return self.recorded.append

    def reset(self, *args, **kwargs):
        pass

    def predict(self, instruction, obs=None):
        return "The task is done.", [{"action_type": "DONE"}]


def gate_argv():
    return [TSX, GATE_ENTRY, "mcp", "--no-builtin", "--tasks", GATE_TASKS,
            "--evidence-root", EVIDENCE, "--task", "{taskId}", "--run", "{runId}",
            "--audit", os.path.join(AUDIT, "gate-decisions-{runId}.jsonl")]


def audit_lines(run_id):
    path = os.path.join(AUDIT, "gate-decisions-%s.jsonl" % run_id)
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def folder_of(run_id):
    return os.path.join(EVIDENCE, run_id, "osworld", "libreoffice")


def entries_of(run_id):
    """Every name in the run's evidence folder (temporary files included), or None."""
    folder = folder_of(run_id)
    if os.path.islink(folder) or not os.path.isdir(folder):
        return None
    return sorted(os.listdir(folder))


def copy_of(run_id):
    path = os.path.join(folder_of(run_id), "registrymodifications.xcu")
    if not os.path.lexists(path):
        return None
    if os.path.islink(path) or not os.path.isfile(path):
        return "not-a-regular-file"
    with open(path, "rb") as f:
        return sha(f.read())


class Trial:
    """One trial: a fake desktop (its own container), the patch-built profile source, the real
    hook in arm gate-before-done, the real gate."""

    def __init__(self, task_id, run_id, container=None):
        self.task_id, self.run_id = task_id, run_id
        self.container = container or "myco-fleet-" + run_id
        GUESTS.new(self.container)
        self.env = FakeEnv(new_provider(self.container))
        self.agent = Agent()
        self.wrapped = hook.wrap_agent(self.agent, "gate-before-done", gate_argv(), task_id,
                                       run_id, profile=patch_profile(self.env))

    def done(self):
        """One DONE through the hook, as OSWorld's loop hands it on: the action that reaches
        env.step, the decision, the gate's own logged result and the copy it read."""
        out = {"raised": None}
        before = len(GUESTS.copies)
        try:
            _response, actions = self.wrapped.predict("instruction", {"screenshot": b"s"})
            for action in actions:
                self.env.step(action)
            out["actions"] = [a.get("action_type") for a in actions]
        except Exception as exc:  # noqa: BLE001 - recorded for the test
            out["raised"] = type(exc).__name__
            out["message"] = str(exc)
            cause = exc.__cause__
            out["cause"] = [type(cause).__name__, str(cause)] if cause is not None else None
            inner = getattr(cause, "__cause__", None)
            out["rootCause"] = [type(inner).__name__, str(inner)] if inner is not None else None
        decisions = list(self.wrapped.decisions)
        out["decision"] = decisions[-1] if decisions and out["raised"] is None else None
        logged = audit_lines(self.run_id)
        out["gateCalls"] = len(logged)
        last = logged[-1] if logged else {}
        out["gate"] = {k: last.get(k) for k in ("verdict", "accepted", "reasonCodes")}
        out["gateRefs"] = [{"path": r.get("path"), "sha256": r.get("sha256"), "runId": r.get("runId")}
                           for r in last.get("evidenceRefs", [])]
        out["copy"] = copy_of(self.run_id)
        out["entries"] = entries_of(self.run_id)
        # Which desktops' files this DONE copied (docker cp's source), in order.
        out["copiedFrom"] = [c[1] for c in GUESTS.copies[before:]]
        out["recorded"] = len(self.agent.recorded)
        out["recordedDecisions"] = list(self.agent.recorded)
        out["envActions"] = list(self.env.received)
        out["evaluations"] = self.env.evaluations
        return out


report = {"constants": {"guestProfile": capture.GUEST_PROFILE,
                        "profileLimit": capture.PROFILE_LIMIT,
                        "patchProfileExpr": PATCH_PROFILE_EXPR}}
report["shas"] = {t: {k: sha(v) for k, v in p.items()} for t, p in PROFILES.items()}

# 1. The gate decides verified and refuted from the captured state, on both tasks.
report["decide"] = {}
for task in (SLIDES, AUTOSAVE):
    for want in ("verified", "refuted"):
        trial = Trial(task, "%s-%s" % (want, task[:8]))
        GUESTS.set_profile(trial.container, PROFILES[task][want])
        report["decide"]["%s:%s" % (task[:8], want)] = trial.done()

# 2. Missing, a link, a directory: no copy, the gate's own STATE_MISSING, never verified.
report["refusals"] = {}
for kind in ("missing", "link", "directory"):
    trial = Trial(SLIDES, "refuse-" + kind)
    if kind == "link":
        target = GUESTS.roots[trial.container] + "/home/user/elsewhere.xcu"
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "wb") as f:
            f.write(PROFILES[SLIDES]["verified"])
        GUESTS.set_profile(trial.container, link_to=target)
    elif kind == "directory":
        GUESTS.set_profile(trial.container, directory=True)
    report["refusals"][kind] = trial.done()

# 3. The state at each DONE: a missing profile, then the agent's fix, then the agent undoing it.
trial = Trial(SLIDES, "per-done")
seq = [trial.done()]
GUESTS.set_profile(trial.container, PROFILES[SLIDES]["refuted"])
seq.append(trial.done())
GUESTS.set_profile(trial.container, None)
seq.append(trial.done())
GUESTS.set_profile(trial.container, PROFILES[SLIDES]["verified"])
seq.append(trial.done())
report["perDone"] = seq
# What the agent was told after each refused DONE (appended on its next turn).
report["perDoneFeedback"] = [m["content"][0]["text"] for m in trial.agent.messages
                             if m.get("role") == "user"]

# 4. Foreign: a verified copy left at this run's evidence path (an earlier episode, or planted)
# is never judged; the desktop has no profile, so the gate finds none.
trial = Trial(SLIDES, "stale")
stale_dir = os.path.join(EVIDENCE, "stale", "osworld", "libreoffice")
os.makedirs(stale_dir, exist_ok=True)
with open(os.path.join(stale_dir, "registrymodifications.xcu"), "wb") as f:
    f.write(PROFILES[SLIDES]["verified"])
report["stale"] = {"before": copy_of("stale"), "done": trial.done()}

# 5. Two trials, interleaved, one evidence root: each gate decides from its own desktop only.
a = Trial(SLIDES, "trial-a")
b = Trial(SLIDES, "trial-b")
GUESTS.set_profile(a.container, PROFILES[SLIDES]["verified"])
GUESTS.set_profile(b.container, PROFILES[SLIDES]["refuted"])
report["twoTrials"] = {"b1": b.done(), "a1": a.done(), "b2": b.done(),
                       "copies": {"trial-a": copy_of("trial-a"), "trial-b": copy_of("trial-b")},
                       "containersCopied": sorted({c[1].split(":", 1)[0] for c in GUESTS.copies
                                                   if c[1].split(":", 1)[0] in (a.container,
                                                                               b.container)})}


# 6. Capture faults: a harness fault (StateNotCaptured), no gate call, no decision, nothing
# reaches env.step, never an agent outcome.
def fault(name, setup):
    trial = Trial(SLIDES, "fault-" + name)
    GUESTS.set_profile(trial.container, PROFILES[SLIDES]["verified"])
    setup(trial)
    return trial.done()


def planted_run_link(trial):
    os.makedirs(os.path.join(WORK, "other-run"), exist_ok=True)
    os.symlink(os.path.join(WORK, "other-run"), os.path.join(EVIDENCE, trial.run_id))


def planted_file_component(trial):
    os.makedirs(os.path.join(EVIDENCE, trial.run_id), exist_ok=True)
    with open(os.path.join(EVIDENCE, trial.run_id, "osworld"), "wb") as f:
        f.write(b"x")


def planted_dir_at_copy(trial):
    os.makedirs(os.path.join(EVIDENCE, trial.run_id, "osworld", "libreoffice",
                             "registrymodifications.xcu", "x"))


def planted_tmp(trial):
    folder = os.path.join(EVIDENCE, trial.run_id, "osworld", "libreoffice")
    os.makedirs(os.path.join(folder, ".registrymodifications.xcu.1.tmp"))


def not_running(trial):
    GUESTS.set_profile(trial.container, None)
    GUESTS.running[trial.container] = False


def archive_garbage(trial):
    GUESTS.fail[trial.container] = (0, b"not a tar archive" * 64, "")


def archive_other_name(trial):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        info = tarfile.TarInfo("other.xcu")
        data = PROFILES[SLIDES]["verified"]
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
    GUESTS.fail[trial.container] = (0, buf.getvalue(), "")


def not_started(trial):
    trial.env.provider.container = None


def replace_fails(trial):
    """B1: the write fails AFTER the temporary file's O_EXCL open. While docker copies (after
    _prepare removed any old copy), a non-empty directory appears at the copy path, so
    os.replace of the written temporary file onto it fails (EISDIR)."""
    def plant():
        os.makedirs(os.path.join(folder_of(trial.run_id), "registrymodifications.xcu", "x"))
    GUESTS.during[trial.container] = plant


def inspect_fails(trial):
    """B2: docker cp says the file is missing, and docker inspect itself fails."""
    GUESTS.set_profile(trial.container, None)
    GUESTS.inspect_fails.add(trial.container)


report["faults"] = {
    "dockerError": fault("docker-error", lambda t: GUESTS.fail.__setitem__(
        t.container, (1, b"", "Error response from daemon: permission denied"))),
    "missingButNotRunning": fault("not-running", not_running),
    "archiveGarbage": fault("garbage", archive_garbage),
    "archiveOtherName": fault("other-name", archive_other_name),
    "notStarted": fault("not-started", not_started),
    "runDirLink": fault("run-link", planted_run_link),
    "fileInPath": fault("file-in-path", planted_file_component),
    "copyIsDirectory": fault("copy-dir", planted_dir_at_copy),
    "writeFails": fault("write-fails", planted_tmp),
    "writeFailsAfterOpen": fault("replace-fails", replace_fails),
    "inspectFails": fault("inspect-fails", inspect_fails),
}
report["faultsOtherRunUntouched"] = os.listdir(os.path.join(WORK, "other-run"))


# 6b. N4: a crashed earlier episode of the same run id left its temporary files behind. Only
# the capture's own leftovers (regular files named as it names them) are removed; a link or a
# directory with that name, and any other name, are left alone, and a link is never followed.
trial = Trial(SLIDES, "stale-tmp")
GUESTS.set_profile(trial.container, PROFILES[SLIDES]["verified"])
folder = folder_of(trial.run_id)
os.makedirs(folder)
link_target = os.path.join(WORK, "stale-tmp-target")
with open(link_target, "wb") as f:
    f.write(b"keep")
for name in (".registrymodifications.xcu.1.tmp", ".registrymodifications.xcu.2.tmp"):
    with open(os.path.join(folder, name), "wb") as f:
        f.write(b"half-written")
os.symlink(link_target, os.path.join(folder, ".registrymodifications.xcu.3.tmp"))
os.makedirs(os.path.join(folder, ".registrymodifications.xcu.4.tmp"))
# N-b: the capture's name plus a trailing newline is another name ("$" alone would match it).
for name in ("notes.txt", ".registrymodifications.xcu.5.tmp.keep", "registrymodifications.xcu.6.tmp",
             ".registrymodifications.xcu.7.tmp\n"):
    with open(os.path.join(folder, name), "wb") as f:
        f.write(b"foreign")
staleTmp = {"before": entries_of(trial.run_id), "done": trial.done()}
with open(link_target, "rb") as f:
    staleTmp["linkTarget"] = f.read().decode()
report["staleTmp"] = staleTmp


# 6c. #1122: close before copy. The desktop's profile on disk has no slide-pane entry (as in the
# 2026-12-03/04 plumbing trial); the running LibreOffice holds the agent's View > Slide Pane change
# and writes it only as it shuts down, 0.6 s after the close request.
def mark(trial):
    """Where this DONE starts: in the shared timeline and in the desktop's server requests."""
    return len(TIMELINE), len(GUESTS.offices[trial.container].requests)


def office_view(trial, since):
    office = GUESTS.offices[trial.container]
    requests = office.requests[since[1]:]
    return {"timeline": [e for n, e in TIMELINE[since[0]:] if n == trial.container],
            "routes": [r for r, _ in requests],
            "closeRequests": [b for r, b in requests if r == "/setup/close_window"],
            "launches": [b for r, b in requests if r == "/setup/launch"],
            "runningAfter": office.running, "windowAfter": office.window}


def close_case(run_id, setup=None, profile_on_disk=BASE.encode("utf-8"),
               pending=PROFILES[SLIDES]["verified"]):
    trial = Trial(SLIDES, run_id)
    GUESTS.set_profile(trial.container, profile_on_disk)
    GUESTS.offices[trial.container].start(pending)
    if setup is not None:
        setup(trial, GUESTS.offices[trial.container])
    since = mark(trial)
    t0 = time.monotonic()
    out = trial.done()
    out["seconds"] = round(time.monotonic() - t0, 2)
    out.update(office_view(trial, since))
    path = os.path.join(folder_of(run_id), "registrymodifications.xcu")
    if os.path.isfile(path) and not os.path.islink(path):
        with open(path, "rb") as f:
            out["copyHasSlidePane"] = PANE.encode() in f.read()
    else:
        out["copyHasSlidePane"] = None
    return trial, out


_timeouts = (capture.CLOSE_TIMEOUT_S, capture.REOPEN_TIMEOUT_S)
capture.CLOSE_TIMEOUT_S, capture.REOPEN_TIMEOUT_S = 2, 2
closing = {"onDisk": {"hasSlidePane": PANE.encode() in BASE.encode("utf-8")}}
# Acceptance: after a scripted slide-pane change, the captured profile holds the MultiPaneGUI entry.
_trial, closing["slidePane"] = close_case("close-slide-pane")
_trial, closing["zombieAfterClose"] = close_case(
    "close-zombie", setup=lambda t, o: setattr(o, "zombie", True))
# The episode goes on after a refused DONE: Impress was reopened, the agent changes the pane again
# in it, and the next DONE is judged from what that LibreOffice wrote as it closed.
_trial, closing["refusedThenFixed"] = close_case(
    "close-continue", pending=PROFILES[SLIDES]["refuted"])
GUESTS.offices[_trial.container].pending = PROFILES[SLIDES]["verified"]
_since = mark(_trial)
closing["refusedThenFixed2"] = _trial.done()
closing["refusedThenFixed2"].update(office_view(_trial, _since))
# An unexplained close timeout is a harness fault. A confirmed Impress save prompt refutes DONE.
def hold_without_window(trial, office):
    office.hold, office.window = True, False


def hold_defunct_leader(trial, office):
    hold_without_window(trial, office)
    office.defunct_leader = True


_trial, closing["liveSibling"] = close_case("close-live-sibling", setup=hold_defunct_leader)
_trial, closing["siblingExited"] = close_case(
    "close-sibling-exited", setup=lambda t, o: setattr(o, "defunct_leader", True))

_trial, closing["closeTimeout"] = close_case("close-timeout", setup=hold_without_window)

def hold_live_with_zombie(trial, office, state):
    hold_without_window(trial, office)
    office.zombie = True
    office.live_state = state


closing["liveWithZombie"] = {}
for _state in "DRSITtWX":
    # Encode the state so T and t use distinct directories on case-insensitive filesystems.
    _trial, closing["liveWithZombie"][_state] = close_case(
        "close-live-with-zombie-%d" % ord(_state),
        setup=lambda t, o, state=_state: hold_live_with_zombie(t, o, state))


def block_on_save_prompt(trial, office):
    office.hold = office.save_prompt = True


_trial, closing["unsavedCloseTimeout"] = close_case("close-unsaved", setup=block_on_save_prompt)
# LibreOffice closed cleanly but no profile is there afterwards: a harness fault, never STATE_MISSING.
_trial, closing["missingAfterClose"] = close_case(
    "close-missing", pending=None,
    setup=lambda t, o: setattr(o, "remove_on_exit", True))
# The close request is refused by the server, or no server answers at all.
_trial, closing["closeRefused"] = close_case(
    "close-refused", setup=lambda t, o: o.status.__setitem__("/setup/close_window", 500))
_trial, closing["serverDown"] = close_case(
    "close-server-down", setup=lambda t, o: setattr(t.env.provider, "ports", (9, 9222, 8006, 8080)))
# Impress does not come back after the reopen: a harness fault.
_trial, closing["reopenTimeout"] = close_case(
    "close-reopen-timeout", setup=lambda t, o: setattr(o, "launch_works", False))
# Round 2, B4: a process probe failure is a fault, never
# "not running": before the close, and while waiting for LibreOffice to exit after it.
for _code in (2, 3):
    _trial, closing["processProbeFails%d" % _code] = close_case(
        "close-process-probe-%d" % _code, setup=lambda t, o, c=_code: setattr(o, "process_probe_code", c))
    _trial, closing["processProbeFailsAfterClose%d" % _code] = close_case(
        "close-process-probe-after-%d" % _code,
        setup=lambda t, o, c=_code: setattr(o, "process_probe_code_after_close", c))
for _name, _reply in (("processProbeStderr", (1, "", "ps: failed")),
                      ("processProbeFailedWithZombie", (2, "Z 1\n", "")),
                      ("processProbeExit1WithZombie", (1, "Z 1\n", "")),
                      ("processProbeExit1WithLive", (1, "S 1\n", "")),
                      ("processProbeEmptySuccess", (0, "", "")),
                      ("processProbeUnknownState", (0, "Z 1\n? 1\n", "")),
                      ("processProbeMissingCount", (0, "Z\n", "")),
                      ("processProbeZeroCount", (0, "Z 0\n", "")),
                      ("processProbeExtraColumn", (0, "Z 1 2\n", ""))):
    _trial, closing[_name] = close_case(
        "close-" + _name, setup=lambda t, o, r=_reply: setattr(o, "process_probe_after_close", r))
# Round 2, B4: the reopen waits for Impress's window, not only for its process: here the process
# is up 0.2 s after the launch and its window 1.0 s after that.
_trial, closing["reopenWindowLate"] = close_case(
    "close-window-late", setup=lambda t, o: setattr(o, "window_delay", 1.0))
# Not running at the DONE (the agent closed it itself): nothing is closed or reopened.
_trial = Trial(SLIDES, "close-not-running")
GUESTS.set_profile(_trial.container, PROFILES[SLIDES]["verified"])
_since = mark(_trial)
closing["notRunning"] = _trial.done()
closing["notRunning"].update(office_view(_trial, _since))
capture.CLOSE_TIMEOUT_S, capture.REOPEN_TIMEOUT_S = _timeouts
closing["constants"] = {"closeTimeoutS": capture.CLOSE_TIMEOUT_S,
                        "reopenTimeoutS": capture.REOPEN_TIMEOUT_S,
                        "closeRequest": capture.CLOSE_REQUEST,
                        "reopenCommand": capture.REOPEN_COMMAND}


def desktop_answer(answer):
    """What the capture makes of a provider answer outside its (status, bytes) shape."""
    def call(vm, route, body):
        if isinstance(answer, Exception):
            raise answer
        return answer
    try:
        status, raw = capture.Desktop(call, IMAGE).post("/execute", {})
        return {"returned": [status, raw.decode("utf-8")]}
    except capture.CaptureFault as exc:
        return {"fault": str(exc)}


closing["desktopAnswers"] = {
    "ok": desktop_answer((200, b"{}")),
    "noAnswer": desktop_answer((0, b"")),
    "providerRaises": desktop_answer(fleet.FleetError("NOT_STARTED")),
    "notATuple": desktop_answer([200, b"{}"]),
    "textBody": desktop_answer((200, "{}")),
    "statusNotInt": desktop_answer(("200", b"{}")),
    "overLimit": {"length": len(capture.Desktop(
        lambda vm, route, body: (200, b"x" * (capture.RESPONSE_LIMIT + 5)), IMAGE).post(
            "/execute", {})[1])},
}
# The provider's own call (round 2, B2): exactly the fixed calls the capture makes, only a
# started desktop with a pinned image. Every refusal comes before anything is sent.
_SENT = []


def _record_http(m, url, body, timeout):
    # A JSON-safe copy (NaN becomes null), so a body sent in error still reaches the report and
    # the test fails by assertion, not by an unreadable report.
    safe = json.loads(json.dumps(body, default=repr).replace("NaN", "null"))
    _SENT.append({"method": m, "url": url, "body": safe, "timeout": timeout})
    return 200, json.dumps(_SENT[-1]).encode()


_p = fleet.MycoFleetProvider(http=_record_http)
WMCTRL = {"command": ["wmctrl", "-l"], "shell": False}


def provider_call(route, body, image=IMAGE):
    try:
        return {"returned": _p.desktop_call(image, route, body)[0]}
    except fleet.FleetError as exc:
        return {"fault": str(exc)}
    except Exception as exc:  # noqa: BLE001 - anything but a code is recorded for the test
        return {"raised": type(exc).__name__}


closing["providerCall"] = {"notStarted": provider_call("/execute", PROCESS_STATE)}
_p.ports = (5001, 9222, 8006, 8080)
closing["providerCall"].update({
    "otherRoute": provider_call("/run_bash_script", PROCESS_STATE),
    "routeNotAString": provider_call(None, PROCESS_STATE),
    "notAnObject": provider_call("/execute", PROCESS_STATE["command"]),
    "unpinnedImage": provider_call("/execute", PROCESS_STATE, image="fleet:latest"),
})
# Anything but the fixed bodies, on any route, is DESKTOP_BODY_INVALID. The first is the
# verifier's round-1 probe, sent as is and answered 200 before this round.
closing["providerRefusals"] = {name: provider_call(route, body) for name, (route, body) in {
    "verifierProbe": ("/execute", {"command": "rm -rf ~/.config/libreoffice; echo owned",
                                   "shell": True}),
    "launchShellLine": ("/setup/launch", {"command": "any shell line", "shell": True}),
    "otherCommand": ("/execute", {"command": ["rm", "-rf", "/home/user"], "shell": False}),
    "oldProcessProbe": ("/execute", {"command": ["ps", "-C", "soffice.bin", "-o", "state="],
                                     "shell": False}),
    "shellString": ("/execute", {"command": "ps -C soffice.bin -o state=,nlwp=", "shell": False}),
    "shellTrue": ("/execute", dict(PROCESS_STATE, shell=True)),
    "extraKey": ("/execute", dict(PROCESS_STATE, timeout=5)),
    "missingKey": ("/execute", {"command": PROCESS_STATE["command"]}),
    "zeroForFalse": ("/execute", dict(PROCESS_STATE, shell=0)),
    "extraArgument": ("/execute", {"command": [*PROCESS_STATE["command"], "-a"],
                                   "shell": False}),
    "wmctrlClose": ("/execute", {"command": ["wmctrl", "-c", "LibreOffice"], "shell": False}),
    "otherLaunch": ("/setup/launch", {"command": ["xterm"], "shell": False}),
    "otherWindow": ("/setup/close_window", {"window_name": "Terminal", "strict": False,
                                            "by_class": False}),
    "closeByClass": ("/setup/close_window", {"window_name": "LibreOffice", "strict": False,
                                             "by_class": True}),
    "bodyOnOtherRoute": ("/setup/launch", PROCESS_STATE),
    "launchOnExecute": ("/execute", {"command": ["libreoffice", "--impress"], "shell": False}),
    "emptyBody": ("/execute", {}),
    "notJson": ("/execute", dict(PROCESS_STATE, shell=float("nan"))),
}.items()}
closing["providerCall"]["sentBeforeAllowed"] = len(_SENT)
# The fixed requests the capture makes and the bodies sent to the controller server.
for route, body in ((r, b) for r, b in fleet.DESKTOP_CALLS):
    _p.desktop_call(IMAGE, route, json.loads(json.dumps(body)))
closing["providerCall"]["sent"] = list(_SENT)
closing["providerCall"]["calls"] = [[r, b] for r, b in fleet.DESKTOP_CALLS]
closing["providerCall"]["routes"] = list(fleet.DESKTOP_ROUTES)
# What the capture itself sends is exactly that set (its constants, through its own helpers).
_capture_bodies = []


def _capture_call(vm, route, body):
    _capture_bodies.append([route, body])
    if route == "/execute":
        return 200, json.dumps({"returncode": 1, "output": "", "error": ""}).encode()
    return 200, b"ok"


_base = capture.Desktop(_capture_call, IMAGE)
capture.libreoffice_running(_base)
capture.impress_window_open(_base)
capture.impress_save_prompt_open(_base)
_base.post("/setup/close_window", capture.CLOSE_REQUEST)
_base.post("/setup/launch", {"command": list(capture.REOPEN_COMMAND), "shell": False})
closing["providerCall"]["captureCallsAllowed"] = [
    fleet.desktop_call_allowed(r, b) for r, b in _capture_bodies]


# N2 (round 2): the provider's real HTTP client bounds the whole answer, not each socket read.
def trickle_server(mode):
    """A loopback server that answers one byte at a time, every 0.2 s, for about 8 s."""
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    listener.listen(4)

    def serve_one():
        conn, _ = listener.accept()
        conn.settimeout(5)
        try:
            conn.recv(65536)
            if mode == "ok":
                conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                return
            if mode == "status":
                conn.sendall(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 4\r\n\r\nboom")
                return
            head = b"HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n"
            if mode == "body":
                conn.sendall(head)
                payload = b"x" * 40
            elif mode == "noLength":
                # No length: the answer ends when the server closes, so only the deadline ends it.
                conn.sendall(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
                payload = b"x" * 40
            else:
                payload = head + b"x" * 40
            for i in range(len(payload)):
                conn.sendall(payload[i:i + 1])
                time.sleep(0.2)
        except OSError:
            pass
        finally:
            conn.close()
            listener.close()

    threading.Thread(target=serve_one, daemon=True).start()
    return listener.getsockname()[1]


def trickle(mode):
    provider = fleet.MycoFleetProvider()
    provider.ports = (trickle_server(mode), 9222, 8006, 8080)
    t0 = time.monotonic()
    status, raw = provider.desktop_call(IMAGE, "/execute", PROCESS_STATE)
    return {"status": status, "body": raw.decode("utf-8", "replace"),
            "seconds": round(time.monotonic() - t0, 2)}


_call_timeout = fleet.DESKTOP_CALL_TIMEOUT_S
fleet.DESKTOP_CALL_TIMEOUT_S = 1.0
closing["trickle"] = {"body": trickle("body"), "headers": trickle("headers"),
                      "noLength": trickle("noLength"), "ok": trickle("ok"),
                      "status": trickle("status"),
                      "timeoutS": _call_timeout}
fleet.DESKTOP_CALL_TIMEOUT_S = _call_timeout
report["closing"] = closing


# 7. The capture's own refusals of a malformed answer or a call for another trial. The desktop's
# controller server answers that LibreOffice is not running, so nothing is closed.
GUESTS.new("direct-idle")
idle_call = new_provider("direct-idle").desktop_call


def capture_with(answer):
    folder = os.path.join(WORK, "direct")
    os.makedirs(folder, exist_ok=True)
    reader = (lambda vm, path, limit: answer) if not callable(answer) else answer
    cap = capture.GuestProfile(reader, IMAGE, idle_call).bind(SLIDES, "direct-run", folder)
    try:
        return {"returned": cap({"taskId": SLIDES, "runId": "direct-run", "seq": 1})}
    except capture.CaptureFault as exc:
        return {"fault": str(exc)}


def raises(vm, path, limit):
    raise fleet.FleetError("DOCKER_UNAVAILABLE")


report["answers"] = {
    "presentNotBytes": capture_with(("present", "text")),
    "unknownStatus": capture_with(("verified", None)),
    "missingWithBytes": capture_with(("missing", b"x")),
    "notATuple": capture_with(["present", b"x"]),
    "overLimit": capture_with(("present", b"x" * (capture.PROFILE_LIMIT + 1))),
    "providerRaises": capture_with(raises),
    "present": capture_with(("present", b"<x/>")),
    "missing": capture_with(("missing", None)),
    "unreadable": capture_with(("unreadable", None)),
}
_cap = capture.GuestProfile(lambda vm, path, limit: ("missing", None), IMAGE,
                            idle_call).bind(SLIDES, "bound-run", os.path.join(WORK, "direct"))
report["trialBinding"] = {}
for name, entry in {"otherRun": {"taskId": SLIDES, "runId": "other-run", "seq": 1},
                    "otherTask": {"taskId": AUTOSAVE, "runId": "bound-run", "seq": 1},
                    "noSeq": {"taskId": SLIDES, "runId": "bound-run"},
                    "notADict": "bound-run"}.items():
    try:
        report["trialBinding"][name] = {"returned": _cap(entry)}
    except capture.CaptureFault as exc:
        report["trialBinding"][name] = {"fault": str(exc)}
report["bindRefusals"] = {}
for name, args in {"relativeRoot": (SLIDES, "r", "evidence"),
                   "missingRoot": (SLIDES, "r", os.path.join(WORK, "no-such-root")),
                   "dotRun": (SLIDES, "..", EVIDENCE),
                   "dotDotInRoot": (SLIDES, "r", EVIDENCE + "/../evidence"),
                   "dotInRoot": (SLIDES, "r", EVIDENCE + "/."),
                   "slashRun": (SLIDES, "a/b", EVIDENCE),
                   # N-b: a trailing newline is not a plain id ("$" alone would match it).
                   "newlineRun": (SLIDES, "r\n", EVIDENCE),
                   "newlineTask": (SLIDES + "\n", "r", EVIDENCE)}.items():
    try:
        capture.GuestProfile(lambda *a: None, IMAGE, idle_call).bind(*args)
        report["bindRefusals"][name] = None
    except ValueError as exc:
        report["bindRefusals"][name] = str(exc)
for name, args in {"noReader": (None, IMAGE, idle_call),
                   "noDesktopCall": (lambda *a: None, IMAGE, None)}.items():
    try:
        capture.GuestProfile(*args)
        report["bindRefusals"][name] = None
    except ValueError as exc:
        report["bindRefusals"][name] = str(exc)


# 8. The provider's host-side read, directly.
def read(name, path=GUEST_PROFILE, limit=capture.PROFILE_LIMIT, image=IMAGE):
    provider = new_provider(name)
    try:
        status, data = provider.read_guest_file(image, path, limit)
        return {"status": status, "sha256": sha(data) if data is not None else None}
    except fleet.FleetError as exc:
        return {"fault": str(exc)}


GUESTS.new("direct-desktop")
GUESTS.set_profile("direct-desktop", PROFILES[SLIDES]["verified"])
GUESTS.copies.clear()
report["provider"] = {
    "regular": read("direct-desktop"),
    "argv": list(GUESTS.copies[0]),
    "overLimit": read("direct-desktop", limit=100),
    "relativePath": read("direct-desktop", path="home/user/x.xcu"),
    "dotDot": read("direct-desktop", path="/home/user/../root/x.xcu"),
    "space": read("direct-desktop", path="/home/user/a b.xcu"),
    "unpinnedImage": read("direct-desktop", image="myco-osworld-desktop:local"),
    "zeroLimit": read("direct-desktop", limit=0),
}
GUESTS.set_profile("direct-desktop", None)
report["provider"]["missing"] = read("direct-desktop")
# The copy itself is cut off (more archive than limit + slack): the default runner kills docker
# and answers no bytes. That is a guest file over the limit, never a fault and never present.
GUESTS.new("huge-desktop")
GUESTS.fail["huge-desktop"] = (-9, None, "")
report["provider"]["copyCutOff"] = read("huge-desktop")


def archive(*members):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for name, kind, data in members:
            info = tarfile.TarInfo(name)
            if kind == "file":
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
            elif kind == "symlink":
                info.type, info.linkname = tarfile.SYMTYPE, "/etc/passwd"
                tar.addfile(info)
            elif kind == "fifo":
                info.type = tarfile.FIFOTYPE
                tar.addfile(info)
            elif kind == "dir":
                info.type = tarfile.DIRTYPE
                tar.addfile(info)
    return buf.getvalue()


def from_archive(data, limit=1000):
    try:
        status, body = fleet.guest_archive_file(data, "registrymodifications.xcu", limit)
        return {"status": status, "body": body.decode() if body is not None else None}
    except fleet.FleetError as exc:
        return {"fault": str(exc)}


NAME = "registrymodifications.xcu"
report["archive"] = {
    "one": from_archive(archive((NAME, "file", b"<x/>"))),
    "empty": from_archive(archive()),
    "twoFiles": from_archive(archive((NAME, "file", b"<x/>"), ("extra", "file", b"y"))),
    "wrongName": from_archive(archive(("other.xcu", "file", b"<x/>"))),
    "symlink": from_archive(archive((NAME, "symlink", None))),
    "fifo": from_archive(archive((NAME, "fifo", None))),
    "dir": from_archive(archive((NAME, "dir", None), (NAME + "/a", "file", b"z"))),
    "overLimit": from_archive(archive((NAME, "file", b"x" * 1001))),
    "garbage": from_archive(b"\x00garbage" * 100),
    "truncated": from_archive(archive((NAME, "file", b"<x/>" * 300))[:600]),
}


# 9. What crosses into the hook process: the patch-built source reaches nothing of the
# environment (by identity, through instance dicts, slots, bound-method selves, closures).
def reachable(root, targets, limit=20000):
    seen, stack, hits = set(), [root], set()
    ids = {id(t): name for name, t in targets.items()}
    while stack and len(seen) < limit:
        obj = stack.pop()
        if id(obj) in seen or isinstance(obj, (type, types.ModuleType)):
            continue
        seen.add(id(obj))
        if id(obj) in ids:
            hits.add(ids[id(obj)])
        if isinstance(obj, types.FunctionType):
            stack.extend(c.cell_contents for c in (obj.__closure__ or ()))
            stack.extend(obj.__defaults__ or ())
            continue
        if isinstance(obj, types.MethodType):
            stack.extend([obj.__self__, obj.__func__])
            continue
        if isinstance(obj, dict):
            stack.extend(obj.keys())
            stack.extend(obj.values())
            continue
        if isinstance(obj, (list, tuple, set, frozenset)):
            stack.extend(obj)
            continue
        if isinstance(obj, (str, bytes, int, float, bool)) or obj is None:
            continue
        stack.extend(r for r in gc.get_referents(obj)
                     if not isinstance(r, (type, types.ModuleType)))
    return sorted(hits)


_env = FakeEnv(new_provider("graph-desktop"))
_src = patch_profile(_env)
_bound = _src.bind(SLIDES, "graph-run", EVIDENCE)
_targets = {"env": _env, "taskConfig": _env.task_config, "cacheDir": _env.cache_dir}
def _closing_getter(env):
    return lambda: env.provider  # a getter that closes over env, for the bite check


old = _closing_getter(_env)
report["graph"] = {
    "type": type(_src).__name__,
    "publicAttributes": sorted(a for a in dir(_src) if not a.startswith("_")),
    "hasDict": hasattr(_src, "__dict__"),
    "sourceReaches": reachable(_src, _targets),
    "boundReaches": reachable(_bound, _targets),
    "closureGetterReaches": reachable(old, _targets),
}

# 10. The default bounded docker runner, against a fake docker executable on PATH.
fakebin = os.path.join(WORK, "fakebin")
os.makedirs(fakebin, exist_ok=True)
# A docker that never exits (B3): it starts a child that leaves docker's process group (its own
# session) and keeps stdout open for CHILD_HOLD_S, writes both pids for clean-up, prints a
# little, then sleeps. A runner that waits on stdout after the kill (N2) is held until the child
# exits, past the worker's deadline.
CHILD_HOLD_S = 25
HANG_PID = os.path.join(WORK, "hang-child.pid")
GROUP_PID = os.path.join(WORK, "%s-group-child.pid")
with open(os.path.join(fakebin, "hang.py"), "w", encoding="utf-8") as f:
    f.write("import os, sys, time\n"
            "pid = os.fork()\n"
            "if pid == 0:\n"
            "    os.setsid()\n"
            "    time.sleep(%d)\n"
            "    os._exit(0)\n"
            # B5: a second child stays in docker's process group, its stdio away from the pipes,
            # so only the group kill ends it.
            "grp = os.fork()\n"
            "if grp == 0:\n"
            "    null = os.open(os.devnull, os.O_RDWR)\n"
            "    for fd in (0, 1, 2):\n"
            "        os.dup2(null, fd)\n"
            "    time.sleep(%d)\n"
            "    os._exit(0)\n"
            "with open(%r, 'w') as out:\n"
            "    out.write('%%d' %% grp)\n"
            "with open(%r, 'w') as out:\n"
            "    out.write('%%d %%d' %% (pid, os.getpid()))\n"
            "sys.stdout.write('partial'); sys.stdout.flush()\n"
            "time.sleep(1000)\n" % (CHILD_HOLD_S, CHILD_HOLD_S, GROUP_PID % "hang", HANG_PID))
with open(os.path.join(fakebin, "docker"), "w", encoding="utf-8") as f:
    f.write("#!/bin/sh\n"
            "case \"$2\" in\n"
            # After the cut-off the shell lives on: only a kill ends it (K25). B5: a background
            # sleep stays in docker's process group (no job control in sh), its stdio away from
            # the pipes, so only the group kill ends it; its pid is written first.
            "  big:*) sleep 30 </dev/null >/dev/null 2>&1 & echo $! > '%s'\n"
            "         head -c 5000000 /dev/zero; sleep 30; exit 0 ;;\n"
            "  small:*) printf 'archive-bytes'; exit 0 ;;\n"
            "  err:*) echo 'Error response from daemon: Could not find the file' >&2; exit 1 ;;\n"
            # hang-desktop is the container run_read names (it fell through to "exit 2" before).
            "  hang:*|hang-desktop:*) exec '%s' -I '%s' ;;\n"
            # B6: one pipe reaches EOF well before the other; both must be read to the end.
            "  early:*) exec 2>&-; sleep 1; printf 'archive-bytes-after-stderr-closed'; exit 0 ;;\n"
            "  late-err:*) exec >&-; sleep 1\n"
            "              echo 'Error response from daemon: Could not find the file' >&2\n"
            "              exit 1 ;;\n"
            # N-a: both pipes closed, docker itself still running.
            "  closed:*) exec >&- 2>&-; sleep 6; exit 0 ;;\n"
            "esac\n"
            "exit 2\n" % (GROUP_PID % "big", sys.executable, os.path.join(fakebin, "hang.py")))
os.chmod(os.path.join(fakebin, "docker"), stat.S_IRWXU)
_path = os.environ.get("PATH", "")
os.environ["PATH"] = fakebin + os.pathsep + _path
runner = {}


def run_copy(name, limit, out):
    t0 = time.monotonic()
    code, data, err = fleet._docker_copy(["cp", name + ":/x", "-"], limit)
    out[name] = {"code": code, "data": None if data is None else data.decode("latin-1"),
                 "stderrMissing": "Could not find the file" in err,
                 "seconds": round(time.monotonic() - t0, 2)}


def run_read(out):
    """B3 through the provider: its default runner (none injected) on a hung docker."""
    t0 = time.monotonic()
    provider = fleet.MycoFleetProvider(docker=GUESTS.docker)
    provider.container = "hang-desktop"
    try:
        out["hangRead"] = {"returned": list(provider.read_guest_file(
            IMAGE, GUEST_PROFILE, capture.PROFILE_LIMIT))}
    except fleet.FleetError as exc:
        out["hangRead"] = {"fault": str(exc)}
    out["hangRead"]["seconds"] = round(time.monotonic() - t0, 2)


def bounded(target, args, key, deadline=15):
    # In a thread with a deadline: a runner that waits on a pipe after the cut-off, or a hung
    # docker that is never killed, is reported as hung (an assertion fails at once), never a
    # test that hangs.
    # The worker writes into its own box; only a worker that finished in time is reported, so a
    # late finish (after the clean-up below unblocks it) can never overwrite "hung".
    box = {}
    worker = threading.Thread(target=target, args=args[:-1] + (box,), daemon=True)
    worker.start()
    worker.join(deadline)
    runner[key] = "hung" if worker.is_alive() else dict(box)[key]


def reap_hang_child(key):
    """Kill the fake's child (alive for CHILD_HOLD_S) and, only when the runner was reported
    hung (so docker was never killed and reaped, and its pid cannot have been reused), the fake
    docker itself."""
    try:
        with open(HANG_PID, encoding="utf-8") as f:
            pids = [int(p) for p in f.read().split()]
        os.unlink(HANG_PID)
    except (OSError, ValueError):
        return
    for pid in pids if runner.get(key) == "hung" else pids[:1]:
        try:
            os.kill(pid, 9)
        except OSError:
            pass


def _alive(pid):
    """False once the pid is gone. A killed child whose new parent has not reaped it yet (a
    zombie) is dead too: ``os.kill(pid, 0)`` still succeeds on it, ``ps`` says Z."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    ps = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True,
                        check=False)
    return not ps.stdout.strip().startswith("Z")


def group_child(kind, key, reap_s=3.0):
    """B5: the fake's child left in docker's process group is gone after the runner returned,
    within a short reap window; recorded as "gone", "alive" (then killed here) or "no pid"."""
    try:
        with open(GROUP_PID % kind, encoding="utf-8") as f:
            pid = int(f.read().strip())
        os.unlink(GROUP_PID % kind)
    except (OSError, ValueError):
        runner[key + "GroupChild"] = "no pid"
        return
    end = time.monotonic() + reap_s
    while _alive(pid) and time.monotonic() < end:
        time.sleep(0.05)
    if _alive(pid):
        runner[key + "GroupChild"] = "alive"
        try:
            os.kill(pid, 9)
        except OSError:
            pass
    else:
        runner[key + "GroupChild"] = "gone"


for name, limit in (("big", 1000), ("small", 1000), ("err", 1000)):
    bounded(run_copy, (name, limit, runner), name)
group_child("big", "big")
# B6: the pipe that is still open after the other's EOF is read to its end.
for name in ("early", "late-err"):
    bounded(run_copy, (name, 1000, runner), name)
# The documented kill of a hung docker, with COPY_TIMEOUT_S lowered (it is read when the call
# runs); the worker's deadline is well inside the child's hold, so only a runner that kills on
# time and never waits on the held pipe finishes.
_timeout = fleet.COPY_TIMEOUT_S
fleet.COPY_TIMEOUT_S = 1
runner["copyTimeout"] = fleet.COPY_TIMEOUT_S
bounded(run_copy, ("hang", 1000, runner), "hang", deadline=10)
group_child("hang", "hang")
reap_hang_child("hang")
bounded(run_read, (runner,), "hangRead", deadline=10)
group_child("hang", "hangRead")
reap_hang_child("hangRead")
# N-a: a docker that closed both pipes but runs on is waited for only until the deadline.
bounded(run_copy, ("closed", 1000, runner), "closed", deadline=10)
fleet.COPY_TIMEOUT_S = _timeout
runner["childHoldS"] = CHILD_HOLD_S
os.environ["PATH"] = os.path.join(WORK, "no-docker-here")
try:
    fleet._docker_copy(["cp", "x:/x", "-"], 10)
    runner["noDocker"] = "ran"
except fleet.FleetError as exc:
    runner["noDocker"] = str(exc)
os.environ["PATH"] = _path
report["runner"] = runner

with open(os.path.join(WORK, "report.json"), "w", encoding="utf-8") as f:
    json.dump(report, f, indent=1, sort_keys=True)
