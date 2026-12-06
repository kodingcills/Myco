"""Scenario driver for test/benchmark/osworld-fleet.test.ts (MOCK, plumbing only).

Drives the Myco fleet provider (src/benchmark/upstream/fleet/myco_fleet_provider.py), the UTM
parity-reference provider and the parity harness (osworld_parity.py) with fakes: a fake docker
CLI, a fake utmctl, a stand-in for OSWorld's controller server on 127.0.0.1 (one per behaviour:
healthy, no accessibility tree, pyautogui or python-xlib missing, no screenshot), and fake
DesktopEnv objects. Writes <work_dir>/report.json; the TypeScript test makes every assertion.

    python3 -I osworld_fleet_check.py <fleet_dir> <work_dir> [<osworld_checkout>]

Without a checkout, ``desktop_env.providers.base`` is a stand-in with upstream's two abstract
classes. With an OSWorld checkout at the pin (the upstream CI job), the real base classes are
used, and the provider registration patch is applied to a copy of upstream's
``desktop_env/providers/__init__.py`` to show ``create_vm_manager_and_provider`` resolves both
names. No container, VM, image, model or network beyond 127.0.0.1.
"""

import hashlib
import http.server
import importlib.abc
import importlib.machinery
import json
import os
import shutil
import subprocess
import sys
import threading
import types

FLEET_DIR, WORK = sys.argv[1], sys.argv[2]
OSWORLD = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None
PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 16
TREE = '<desktop-frame xmlns:st="uri:deskat:state.at-spi.gnome.org"><application name="soffice"/></desktop-frame>'

if OSWORLD:
    sys.path.insert(0, OSWORLD)
else:
    stub = os.path.join(WORK, "stub")
    os.makedirs(os.path.join(stub, "desktop_env", "providers"), exist_ok=True)
    open(os.path.join(stub, "desktop_env", "__init__.py"), "w").close()
    with open(os.path.join(stub, "desktop_env", "providers", "__init__.py"), "w") as f:
        f.write("")
    with open(os.path.join(stub, "desktop_env", "providers", "base.py"), "w") as f:
        f.write(
            "from abc import ABC\n"
            "class Provider(ABC):\n"
            "    def __init__(self, region=None):\n"
            "        self.region = region\n"
            "class VMManager(ABC):\n"
            "    pass\n"
        )
    sys.path.insert(0, stub)
sys.path.insert(0, FLEET_DIR)
import myco_fleet_provider as fleet  # noqa: E402
import osworld_parity as parity  # noqa: E402
import utm_reference_provider as ref  # noqa: E402

DIGEST_REF = "myco-osworld-desktop@sha256:" + "a" * 64


class Controller(http.server.BaseHTTPRequestHandler):
    """Stand-in for OSWorld's desktop_env/server, with one behaviour per server instance."""

    def log_message(self, *args):
        pass

    def _send(self, status, body, ctype="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        mode = self.server.mode
        self.server.seen.append(("GET", self.path, None))
        if self.path == "/screenshot":
            if mode == "noScreenshot":
                return self._send(500, b"")
            return self._send(200, PNG, "image/png")
        if self.path == "/accessibility":
            if mode == "noA11y":  # pyatspi cannot reach the AT-SPI registry: Flask's 500
                return self._send(500, b"<html>Internal Server Error</html>", "text/html")
            if mode == "a11yNotTree":
                return self._send(200, json.dumps({"AT": "Currently not implemented"}).encode())
            return self._send(200, json.dumps({"AT": TREE}).encode())
        return self._send(404, b"")

    def do_POST(self):
        mode = self.server.mode
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])).decode())
        self.server.seen.append(("POST", self.path, body))
        if self.path != "/execute":
            return self._send(404, b"")
        if mode == "noPyautogui":
            out = {"status": "success", "output": "", "returncode": 1,
                   "error": "ModuleNotFoundError: No module named 'pyautogui'"}
        elif mode == "noXlib":
            out = {"status": "success", "output": "", "returncode": 1,
                   "error": "Xlib.error.DisplayNameError: Bad display name"}
        elif mode == "wrongSize":
            out = {"status": "success", "output": "MYCO_PYAUTOGUI_OK 1280x800\n",
                   "returncode": 0, "error": ""}
        else:
            out = {"status": "success", "output": "MYCO_PYAUTOGUI_OK 1920x1080\n",
                   "returncode": 0, "error": ""}
        return self._send(200, json.dumps(out).encode())


def serve(mode):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Controller)
    srv.mode = mode
    srv.seen = []
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


MODES = ["healthy", "noA11y", "a11yNotTree", "noPyautogui", "noXlib", "wrongSize", "noScreenshot"]
servers = {m: serve(m) for m in MODES}


# The image ID the fake container runtime reports: deliberately not the reference's digest, so
# a provider that copied the configured digest instead of asking the runtime is caught.
RUNTIME_DIGEST = "sha256:" + "c" * 64


class FakeDocker:
    def __init__(self, port, image_id=RUNTIME_DIGEST):
        self.port = port
        self.image_id = image_id
        self.calls = []

    def __call__(self, args):
        self.calls.append(list(args))
        if args[0] == "port":
            return "127.0.0.1:%d\n" % (self.port if args[2] == "5000/tcp" else 40000 + len(self.calls))
        if args[0] == "inspect":
            return self.image_id + "\n"
        return ""


def fleet_start(mode, image=DIGEST_REF, image_id=RUNTIME_DIGEST, ledger=None, run_stamp=None):
    docker = FakeDocker(servers[mode].server_address[1], image_id)
    provider = fleet.MycoFleetProvider(docker=docker, sleep=lambda s: None, ready_timeout=0)
    out = {"error": None, "ip": None}
    saved = dict(os.environ)
    for key, value in ((fleet.LEDGER_ENV, ledger), (fleet.RUN_STAMP_ENV, run_stamp)):
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value
    try:
        provider.start_emulator(image, True, "Ubuntu")
        out["ip"] = provider.get_ip_address(image)
        out["imageDigest"] = provider.image_digest
        provider.revert_to_snapshot(image, "init_state")
    except fleet.FleetError as exc:
        out["error"] = str(exc)
    finally:
        os.environ.clear()
        os.environ.update(saved)
    out["docker"] = docker.calls
    out["containerAfter"] = provider.container
    return out


def read_ledger(path):
    if not os.path.isfile(path):
        return None
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


report = {"constants": {"provider": fleet.PROVIDER_NAME, "ref": ref.PROVIDER_NAME,
                        "guestPorts": list(fleet.GUEST_PORTS), "probe": fleet.PYAUTOGUI_PROBE,
                        "screen": list(fleet.SCREEN_SIZE)}}
report["ready"] = {m: fleet.desktop_ready("http://127.0.0.1:%d" % s.server_address[1])
                   for m, s in servers.items()}
report["readyUnreachable"] = fleet.desktop_ready("http://127.0.0.1:9")
report["executeSent"] = [b for (meth, path, b) in servers["healthy"].seen if path == "/execute"][0]
report["start"] = {m: fleet_start(m) for m in ("healthy", "noA11y", "noPyautogui", "noXlib")}
report["startTagImage"] = fleet_start("healthy", image="myco-osworld-desktop:local")

# #759: the desktop ledger records the digest the container runtime reports, per desktop.
ledger_path = os.path.join(WORK, "ledger", "myco-fleet-desktops.jsonl")
os.makedirs(os.path.dirname(ledger_path), exist_ok=True)
STAMP_SHA = "d" * 64
report["ledger"] = {
    "first": fleet_start("healthy", ledger=ledger_path, run_stamp=STAMP_SHA),
    "second": fleet_start("healthy", ledger=ledger_path, run_stamp=STAMP_SHA),
    # A desktop that fails readiness was still started: it is recorded too.
    "refusedDesktop": fleet_start("noA11y", ledger=ledger_path, run_stamp=STAMP_SHA),
}
report["ledger"]["entries"] = read_ledger(ledger_path)
no_digest_path = os.path.join(WORK, "ledger", "no-digest.jsonl")
report["ledger"]["noRuntimeDigest"] = fleet_start("healthy", image_id="", ledger=no_digest_path,
                                                  run_stamp=STAMP_SHA)
report["ledger"]["noRuntimeDigestEntries"] = read_ledger(no_digest_path)
# A runtime answer that is not a sha256 image ID (short, upper-case, a tag, a repo digest) is
# refused like an empty one, and never recorded.
malformed_path = os.path.join(WORK, "ledger", "malformed-digest.jsonl")
report["ledger"]["malformedRuntimeDigest"] = {
    bad: fleet_start("healthy", image_id=bad, ledger=malformed_path, run_stamp=STAMP_SHA)
    for bad in ["sha256:abc", "sha256:" + "A" * 64, "myco-osworld-desktop:local",
                "myco-osworld-desktop@sha256:" + "e" * 64, "e" * 64]}
report["ledger"]["malformedRuntimeDigestEntries"] = read_ledger(malformed_path)
report["ledger"]["unwritable"] = fleet_start(
    "healthy", ledger=os.path.join(WORK, "ledger", "missing-dir", "x.jsonl"), run_stamp=STAMP_SHA)
report["ledger"]["unset"] = fleet_start("healthy")
report["ledger"]["runtimeDigest"] = RUNTIME_DIGEST
report["ledger"]["stampSha"] = STAMP_SHA
report["imageRefs"] = {r: fleet.image_ref_problems(r) for r in
                       [DIGEST_REF, "myco-osworld-desktop:local", "", "x@sha256:" + "a" * 63,
                        "ubuntu@sha256:" + "A" * 64]}


def manager_path(env_value, screen=(1920, 1080)):
    if env_value is None:
        os.environ.pop(fleet.IMAGE_ENV, None)
    else:
        os.environ[fleet.IMAGE_ENV] = env_value
    try:
        return fleet.MycoFleetVMManager().get_vm_path("Ubuntu", None, screen_size=screen)
    except fleet.FleetError as exc:
        return "ERR:" + str(exc)


report["manager"] = {
    "digest": manager_path(DIGEST_REF),
    "tag": manager_path("myco-osworld-desktop:local"),
    "unset": manager_path(None),
    "otherScreen": manager_path(DIGEST_REF, (1280, 720)),
    "freeVms": fleet.MycoFleetVMManager().list_free_vms(),
}
try:
    fleet.MycoFleetProvider().save_state(DIGEST_REF, "s")
    report["saveState"] = "returned"
except NotImplementedError:
    report["saveState"] = "NotImplementedError"

# The UTM reference provider: never run for real; utmctl is a fake.
utm_calls = []
os.environ[ref.ENDPOINT_ENV] = "127.0.0.1:%d:9222:8006:8080" % servers["healthy"].server_address[1]
rp = ref.UtmReferenceProvider(utmctl=lambda a: utm_calls.append(list(a)) or "",
                              sleep=lambda s: None, ready_timeout=0)
rp.start_emulator("OSWorld Ubuntu arm", True, "Ubuntu")
report["utm"] = {"ip": rp.get_ip_address("OSWorld Ubuntu arm")}
rp.revert_to_snapshot("OSWorld Ubuntu arm", "init_state")
report["utm"]["calls"] = utm_calls
os.environ[ref.ENDPOINT_ENV] = "10.0.0.5:5000:9222:8006:8080"
try:
    rp.get_ip_address("OSWorld Ubuntu arm")
    report["utm"]["badEndpoint"] = None
except ref.ReferenceError as exc:
    report["utm"]["badEndpoint"] = str(exc)
os.environ[ref.ENDPOINT_ENV] = "127.0.0.1:%d:9222:8006:8080" % servers["noA11y"].server_address[1]
utm_calls.clear()
try:
    rp.start_emulator("OSWorld Ubuntu arm", True, "Ubuntu")
    report["utm"]["noA11y"] = None
except ref.ReferenceError as exc:
    report["utm"]["noA11y"] = str(exc)
report["utm"]["noA11yCalls"] = list(utm_calls)
# The same UTM calls with the hypervisor switch set to "utm" explicitly.
os.environ[ref.HYPERVISOR_ENV] = "utm"
os.environ[ref.ENDPOINT_ENV] = "127.0.0.1:%d:9222:8006:8080" % servers["healthy"].server_address[1]
utm_calls.clear()
rp.start_emulator("OSWorld Ubuntu arm", True, "Ubuntu")
rp.revert_to_snapshot("OSWorld Ubuntu arm", "init_state")
report["utm"]["explicitCalls"] = list(utm_calls)
os.environ[ref.HYPERVISOR_ENV] = "vmware"
try:
    rp.start_emulator("OSWorld Ubuntu arm", True, "Ubuntu")
    report["utm"]["badHypervisor"] = None
except ref.ReferenceError as exc:
    report["utm"]["badHypervisor"] = str(exc)
del os.environ[ref.HYPERVISOR_ENV]

# The plain QEMU mode (MYCO_REFERENCE_HYPERVISOR=qemu): never runs QEMU; the launcher, the
# process table and kill are fakes. The image, firmware and binary are empty stand-in files.
qd = os.path.join(WORK, "qemu-ref")
os.makedirs(os.path.join(qd, "image"), exist_ok=True)
os.makedirs(os.path.join(qd, "bin"), exist_ok=True)
Q_IMAGE = os.path.join(qd, "image", "Virtual Disk.vmdk")
Q_BIN = os.path.join(qd, "bin", "qemu-system-aarch64")
Q_FW = os.path.join(qd, "edk2-aarch64-code.fd")
Q_VARS = os.path.join(qd, "edk2-arm-vars.fd")
Q_RUN = os.path.join(qd, "run")
for path in (Q_IMAGE, Q_BIN, Q_FW, Q_VARS):
    with open(path, "wb") as f:
        f.write(b"stand-in")
os.chmod(Q_BIN, 0o755)
Q_ENV = {ref.HYPERVISOR_ENV: "qemu", ref.IMAGE_ENV: Q_IMAGE, ref.QEMU_ENV: Q_BIN,
         ref.FIRMWARE_ENV: Q_FW, ref.VARS_ENV: Q_VARS, ref.RUN_DIR_ENV: Q_RUN}


class FakeProcs:
    """A fake process table: launch writes the pidfile and an overlay file, as QEMU would."""

    def __init__(self, pid=4242, command=None):
        self.pid = pid
        self.command = command
        self.live = set()
        self.launches = []
        self.kills = []
        self.tmp_files = []

    def launch(self, argv, env):
        self.launches.append({"argv": list(argv), "tmpdir": env.get("TMPDIR")})
        pidfile = argv[argv.index("-pidfile") + 1]
        with open(pidfile, "w", encoding="ascii") as f:
            f.write("%d\n" % self.pid)
        overlay = os.path.join(env["TMPDIR"], "vl.overlay")
        with open(overlay, "wb") as f:
            f.write(b"guest writes")
        self.tmp_files.append(overlay)
        self.live.add(self.pid)

    def command_of(self, pid):
        if self.command is not None:
            return self.command
        return "%s -name %s -accel hvf" % (Q_BIN, ref.QEMU_NAME)

    def kill(self, pid, sig):
        self.kills.append([pid, int(sig)])
        self.live.discard(pid)

    def alive(self, pid):
        return pid in self.live


def qemu_provider(procs, **kw):
    return ref.UtmReferenceProvider(launch=procs.launch, command_of=procs.command_of,
                                    kill=procs.kill, alive=procs.alive, sleep=lambda s: None,
                                    ready_timeout=0, **kw)


def with_env(env, fn):
    saved = dict(os.environ)
    os.environ.update(env)
    try:
        return fn()
    finally:
        os.environ.clear()
        os.environ.update(saved)


def qemu_start(env, path=Q_IMAGE, procs=None):
    procs = procs or FakeProcs()
    qp = qemu_provider(procs)

    def go():
        try:
            qp.start_emulator(path, True, "Ubuntu")
            return None
        except ref.ReferenceError as exc:
            return str(exc)
    return with_env(env, go), procs, qp


healthy_port = servers["healthy"].server_address[1]
ENDPOINT_OK = "127.0.0.1:%d:19222:18006:18080" % healthy_port
qr = {"refused": {}}
seen_before = len(servers["healthy"].seen)
err, procs, qp = qemu_start(dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK}))
qr["start"] = {"error": err, "launches": procs.launches,
               "probed": [list(s[:2]) for s in servers["healthy"].seen[seen_before:]],
               "pidfileAfterStart": os.path.isfile(os.path.join(Q_RUN, "disposable", "qemu.pid")),
               "overlayAfterStart": all(os.path.isfile(p) for p in procs.tmp_files)}
qr["ip"] = with_env(dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK}), lambda: qp.get_ip_address(Q_IMAGE))
qr["vmPath"] = with_env(Q_ENV, lambda: ref.UtmReferenceVMManager().get_vm_path("Ubuntu"))
with_env(Q_ENV, lambda: qp.revert_to_snapshot(Q_IMAGE, "init_state"))
qr["revert"] = {"kills": procs.kills, "disposableLeft": os.path.exists(os.path.join(Q_RUN, "disposable")),
                "overlayLeft": any(os.path.exists(p) for p in procs.tmp_files)}
# A second start is the clean image again: a fresh disposable folder and vars copy.
err2, procs2, qp2 = qemu_start(dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK}))
with_env(Q_ENV, lambda: qp2.stop_emulator(Q_IMAGE))
qr["stop"] = {"error": err2, "kills": procs2.kills,
              "disposableLeft": os.path.exists(os.path.join(Q_RUN, "disposable")),
              "serialLogDir": os.path.isdir(Q_RUN)}
# The pidfile names a live process that is not this QEMU (a reused pid): never signalled.
err3, procs3, qp3 = qemu_start(dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK}),
                               procs=FakeProcs(pid=777, command="/usr/bin/some-other-daemon --x"))
with_env(Q_ENV, lambda: qp3.stop_emulator(Q_IMAGE))
qr["stopForeign"] = {"error": err3, "kills": procs3.kills,
                     "disposableLeft": os.path.exists(os.path.join(Q_RUN, "disposable"))}
# A guest without the accessibility tree: refused after the wait, stopped and discarded.
noa11y = "127.0.0.1:%d:19222:18006:18080" % servers["noA11y"].server_address[1]
err4, procs4, _ = qemu_start(dict(Q_ENV, **{ref.ENDPOINT_ENV: noa11y}))
qr["noA11y"] = {"error": err4, "kills": procs4.kills, "launches": len(procs4.launches),
                "disposableLeft": os.path.exists(os.path.join(Q_RUN, "disposable"))}
refusals = {
    "imageMissing": (dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK}), os.path.join(qd, "nope.vmdk")),
    "imageNotVmdk": (dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK}), Q_FW),
    "imageRelative": (dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK}), "image/Virtual Disk.vmdk"),
    "firmwareMissing": (dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK, ref.FIRMWARE_ENV: Q_FW + ".x"}), Q_IMAGE),
    "varsMissing": (dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK, ref.VARS_ENV: Q_VARS + ".x"}), Q_IMAGE),
    "binaryMissing": (dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK, ref.QEMU_ENV: Q_BIN + ".x"}), Q_IMAGE),
    "binaryNotExecutable": (dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK, ref.QEMU_ENV: Q_FW}), Q_IMAGE),
    "portTooHigh": (dict(Q_ENV, **{ref.ENDPOINT_ENV: "127.0.0.1:70000:19222:18006:18080"}), Q_IMAGE),
    "portRepeated": (dict(Q_ENV, **{ref.ENDPOINT_ENV: "127.0.0.1:15000:15000:18006:18080"}), Q_IMAGE),
    "allInterfaces": (dict(Q_ENV, **{ref.ENDPOINT_ENV: "0.0.0.0:15000:19222:18006:18080"}), Q_IMAGE),
    "runDirRelative": (dict(Q_ENV, **{ref.ENDPOINT_ENV: ENDPOINT_OK, ref.RUN_DIR_ENV: "run"}), Q_IMAGE),
}
for name, (env, path) in refusals.items():
    e, p, _ = qemu_start(env, path=path)
    qr["refused"][name] = {"error": e, "launches": len(p.launches)}
qr["vmPathMissing"] = None
try:
    with_env(dict(Q_ENV, **{ref.IMAGE_ENV: os.path.join(qd, "nope.vmdk")}),
             lambda: ref.UtmReferenceVMManager().get_vm_path("Ubuntu"))
except ref.ReferenceError as exc:
    qr["vmPathMissing"] = str(exc)
qr["paths"] = {"image": Q_IMAGE, "bin": Q_BIN, "firmware": Q_FW, "run": Q_RUN}
report["qemu"] = qr

# Upstream's own registry with the documented patch applied (only with a checkout).
if OSWORLD:
    reg = os.path.join(WORK, "registry")
    for rel in ("desktop_env/__init__.py", "desktop_env/providers/__init__.py",
                "desktop_env/providers/base.py"):
        os.makedirs(os.path.dirname(os.path.join(reg, rel)), exist_ok=True)
        shutil.copyfile(os.path.join(OSWORLD, rel), os.path.join(reg, rel))
    shutil.copyfile(os.path.join(OSWORLD, "desktop_env/desktop_env.py"),
                    os.path.join(reg, "desktop_env/desktop_env.py"))
    applied = subprocess.run(["git", "apply", os.path.join(FLEET_DIR, "desktop_env_providers.patch")],
                             cwd=reg, capture_output=True, text=True)
    probe = os.path.join(WORK, "registry_probe.py")
    with open(probe, "w", encoding="utf-8") as f:
        f.write(
            "import json, sys\n"
            "sys.path[:0] = [%r, %r]\n"
            "from desktop_env.providers import create_vm_manager_and_provider as f\n"
            "m1, p1 = f('myco-fleet', None)\n"
            "m2, p2 = f('utm-reference', None)\n"
            "print(json.dumps([type(m1).__name__, type(p1).__name__, type(m2).__name__,"
            " type(p2).__name__]))\n" % (reg, FLEET_DIR)
        )
    done = subprocess.run([sys.executable, "-I", probe], capture_output=True, text=True)
    report["registry"] = {"applied": applied.returncode, "classes": json.loads(done.stdout or "null"),
                          "stderr": done.stderr[-2000:]}

# The parity harness with fake DesktopEnv objects. Its own task-file hash check and stamping run.
osw = os.path.join(WORK, "osworld")
os.makedirs(os.path.join(osw, ".git"), exist_ok=True)
with open(os.path.join(osw, ".git", "HEAD"), "w") as f:
    f.write(parity.OSWORLD_COMMIT + "\n")
tasks = []
for i, name in enumerate(["calc-a", "writer-b"]):
    rel = "evaluation_examples/examples/x/%s.json" % name
    os.makedirs(os.path.dirname(os.path.join(osw, rel)), exist_ok=True)
    body = json.dumps({"id": name, "config": [], "evaluator": {"func": "x"}}).encode()
    with open(os.path.join(osw, rel), "wb") as f:
        f.write(body)
    tasks.append({"taskId": name, "taskFile": rel, "taskFileSha256": hashlib.sha256(body).hexdigest(),
                  "knownGood": [{"action_type": "tool_use", "command": "pyautogui.press('a')"},
                                {"action_type": "DONE"}],
                  "knownBad": [{"action_type": "DONE"}]})
sample = {"schema": "myco.parity.sample/1", "taskSet": "osworld-office-v1",
          "rule": "Parity must pass before any live run.",
          "envs": {"fleet": {"provider": "myco-fleet"}, "reference": {"provider": "utm-reference"}},
          "tasks": tasks}
with open(os.path.join(WORK, "sample.json"), "w") as f:
    json.dump(sample, f)


class FakeEnv:
    """Scores 1.0 iff the action list is a task's known-good list (or per `override`)."""

    log = []

    def __init__(self, override=None, raise_on=None):
        self.override = override or {}
        self.raise_on = raise_on
        self.task = None
        self.actions = []

    def reset(self, task_config=None):
        self.task = task_config["id"]
        FakeEnv.log.append(("reset", self.task))

    def step(self, action, pause=2):
        if self.raise_on == self.task:
            raise RuntimeError("controller down")
        self.actions.append(action)

    def evaluate(self):
        good = next(t for t in tasks if t["taskId"] == self.task)["knownGood"]
        score = 1.0 if self.actions == good else 0.0
        return self.override.get((self.task, score), score)

    def close(self):
        FakeEnv.log.append(("close", self.task))


def run_env(env_name, **kw):
    return parity.records_for(sample, osw, env_name, lambda: FakeEnv(**kw), "synthetic-host",
                              "sha256:" + "a" * 64 if env_name == "fleet" else None,
                              parity.OSWORLD_COMMIT, now=lambda: "2026-11-27T00:00:00Z")


report["parity"] = {
    "fleet": run_env("fleet"),
    "reference": run_env("reference"),
    # The fleet scores writer-b's known-good as 0.0: a gap.
    "fleetGap": run_env("fleet", override={("writer-b", 1.0): 0.0}),
    # The fleet's controller fails on calc-a: ungradable, never a score.
    "fleetRaises": run_env("fleet", raise_on="calc-a"),
    "envLog": FakeEnv.log,
    "sampleSha256": parity.sample_sha256(sample),
    "harnessFiles": list(parity.HARNESS_FILES),
    "fleetFiles": {k: list(v) for k, v in parity.FLEET_FILES.items()},
    "grader": parity.GRADER_VERSION,
}


def hf_load(url):
    """#1021: what the parity harness hands env.reset for a task whose download names ``url``."""
    rel = "evaluation_examples/examples/x/hf.json"
    body = json.dumps({"id": "hf", "config": [{"type": "download", "parameters": {
        "files": [{"url": url, "path": "/home/user/a.xlsx"}]}}]}).encode()
    with open(os.path.join(osw, rel), "wb") as f:
        f.write(body)
    try:
        config = parity.load_task(osw, {"taskFile": rel,
                                        "taskFileSha256": hashlib.sha256(body).hexdigest()})
        return config["config"][0]["parameters"]["files"][0]["url"]
    except parity.ParityError as exc:
        return "refused:" + str(exc)


HF_BASE = "https://huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache/resolve/"
report["parity"]["hfPin"] = {
    "main": hf_load(HF_BASE + "main/libreoffice_calc/t/a.xlsx"),
    "otherRevision": hf_load(HF_BASE + "0123456789abcdef0123456789abcdef01234567/libreoffice_calc/t/a.xlsx"),
}


def real_factory_report():
    """#1021 round 2 (B3): run the real-run entry point, real_env_factory, with a fake
    ``requests`` module and a fake ``desktop_env.desktop_env``, and record whether it installed
    the fetch guard, and whether that happened before upstream's DesktopEnv was imported."""
    seen = {"guardAtImport": None, "made": None}

    class Prepared:
        def __init__(self, url):
            self.url = url

    class FakeSession:
        calls = []

        def request(self, method, url, *args, **kwargs):
            return self.send(Prepared(url))

        def send(self, prepared, *args, **kwargs):
            FakeSession.calls.append(prepared.url)
            return "response"

    fake_requests = types.ModuleType("requests")
    fake_requests.sessions = types.SimpleNamespace(Session=FakeSession)
    original_request = FakeSession.request
    original_send = FakeSession.send

    class FakeDesktopEnv:
        def __init__(self, **kwargs):
            seen["made"] = kwargs

    class Loader(importlib.abc.Loader):
        def create_module(self, spec):
            return None

        def exec_module(self, module):
            seen["guardAtImport"] = (getattr(FakeSession.request, "myco_hf_guard", False) is True
                                     and getattr(FakeSession.send, "myco_hf_guard", False) is True)
            module.DesktopEnv = FakeDesktopEnv

    class Finder(importlib.abc.MetaPathFinder):
        def find_spec(self, name, path=None, target=None):
            if name == "desktop_env.desktop_env":
                return importlib.machinery.ModuleSpec(name, Loader())
            return None

    saved = {k: sys.modules.pop(k, None) for k in ("requests", "desktop_env.desktop_env")}
    saved_path = list(sys.path)
    finder = Finder()
    sys.modules["requests"] = fake_requests
    sys.meta_path.insert(0, finder)
    try:
        make = parity.real_env_factory(osw, "myco-fleet")
        make()
        session = FakeSession()
        fetch = {}
        for name, url in (("main", HF_BASE + "main/libreoffice_calc/t/a.xlsx"),
                          ("pinned", HF_BASE + parity.hf_asset_pin.HF_REVISION + "/libreoffice_calc/t/a.xlsx"),
                          ("trailingDotMain", HF_BASE.replace("huggingface.co/", "huggingface.co./")
                           + "main/libreoffice_calc/t/a.xlsx")):
            n = len(FakeSession.calls)
            try:
                result = session.request("GET", url)
            except parity.hf_asset_pin.HfPinRefused as exc:
                result = "refused:" + exc.code
            fetch[name] = {"result": result, "sent": len(FakeSession.calls) > n}
        n = len(FakeSession.calls)
        try:
            result = session.send(Prepared(HF_BASE + "main/libreoffice_calc/t/a.xlsx"))
        except parity.hf_asset_pin.HfPinRefused as exc:
            result = "refused:" + exc.code
        fetch["sendMain"] = {"result": result, "sent": len(FakeSession.calls) > n}
        return {
            "guardInstalled": FakeSession.request is not original_request
            and getattr(FakeSession.request, "myco_hf_guard", False) is True
            and FakeSession.send is not original_send
            and getattr(FakeSession.send, "myco_hf_guard", False) is True,
            "guardAtImport": seen["guardAtImport"],
            "provider": (seen["made"] or {}).get("provider_name"),
            "fetch": fetch,
        }
    finally:
        sys.meta_path.remove(finder)
        sys.path[:] = saved_path
        for k, v in saved.items():
            if v is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = v


report["parity"]["realFactory"] = real_factory_report()
with open(os.path.join(osw, tasks[0]["taskFile"]), "ab") as f:
    f.write(b" ")
try:
    run_env("fleet")
    report["parity"]["taskChanged"] = None
except parity.ParityError as exc:
    report["parity"]["taskChanged"] = str(exc)


def main_err(argv, env=None):
    saved = dict(os.environ)
    os.environ.pop("MYCO_FLEET_IMAGE", None)
    os.environ.update(env or {})
    try:
        parity.main(argv, make_env_for=lambda o, p: (lambda: FakeEnv()))
        return "OK"
    except parity.ParityError as exc:
        return str(exc)
    finally:
        os.environ.clear()
        os.environ.update(saved)


base = ["--osworld", osw, "--sample", os.path.join(WORK, "sample.json"), "--out",
        os.path.join(WORK, "main.jsonl"), "--host-label", "synthetic-host"]
report["parityMain"] = {
    "referenceUnapproved": main_err(base + ["--env", "reference"]),
    "referenceBadApproval": main_err(base + ["--env", "reference", "--reference-approved", "yes"]),
    "fleetNoImage": main_err(base + ["--env", "fleet"]),
    "fleetTagImage": main_err(base + ["--env", "fleet"], {"MYCO_FLEET_IMAGE": "x:local"}),
    "unlabelled": main_err(["--osworld", osw, "--sample", os.path.join(WORK, "sample.json"),
                            "--out", os.path.join(WORK, "main.jsonl"), "--host-label", " ",
                            "--env", "fleet"], {"MYCO_FLEET_IMAGE": DIGEST_REF}),
}

for s in servers.values():
    s.shutdown()
with open(os.path.join(WORK, "report.json"), "w", encoding="utf-8") as f:
    json.dump(report, f)
