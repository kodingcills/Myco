"""Arm (c)'s self-check sandbox preflight for an R1 runner host (#1187).

    python3 -I scripts/r1-sandbox-preflight.py [--gate PATH] [--case NAME ...]

Builds the DONE gate hook's own OS sandbox exactly as ``probe_attempt`` does (the unchanged
``SANDBOX_COMMAND`` and ``SANDBOX_SETUP`` of ``src/gate-hooks/osworld/myco_done_gate.py``, the
same environment, descriptor and stdin), against a fake desktop on 127.0.0.1 (a TCP listener that
answers ``/run_bash_script`` once). No desktop, model, network or secret is involved. It is run
from the runner's working directory (the OSWorld checkout in the runner image), because the
sandbox refuses some layouts of that directory.

Cases (default: all):

* ``clean``: the real probe program through the real sandbox. ``ok`` means the sandbox reached
  ``MYCO_SANDBOX_READY`` and the probe ran and reached the desktop over descriptor 3 (acceptance
  test 1).
* ``escape``: an escaping probe program in place of the real one, with no audit hooks, so only
  the sandbox can stop it. It tries to connect to a TCP listener on the host's 127.0.0.1, to read
  a canary file in the runner's working directory and to write a file there. It exits 0 (status
  ``ok``) only if one of them succeeded, and 1 (``failed``) if all were refused. With the real
  sandbox it must never be ``ok`` (acceptance test 3).
* ``mutant-no-net``: ``escape`` with ``--net`` dropped from ``SANDBOX_COMMAND``. The escape must
  succeed (``ok``, the listener reached): the escape case is live and catches that mutant.
* ``mutant-host-root-kept``: ``escape`` with the setup keeping the host root mounted at ``/.old``
  after ``pivot_root`` (a mount restriction dropped). The escape must succeed (the canary read).
* ``blocked``: a fake ``unshare`` that fails exactly as Ubuntu 24.04 does with
  ``kernel.apparmor_restrict_unprivileged_userns=1`` (``write failed /proc/self/uid_map``). The
  status must be ``isolation-unavailable`` (acceptance test 2, with a fake; the real toggle is an
  operator check under the VM lock, docs/benchmark/upstream/host-requirements.md).
* ``host``: what the host reports (OS, kernel, the user-namespace sysctls), for the record.

Prints one JSON object (case -> result) on stdout. Exit 0 when every case selected met its
expectation, 1 otherwise, 2 on a usage error.
"""

import argparse
import importlib.util
import json
import os
import platform
import socket
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_GATE = os.path.join(HERE, "..", "src", "gate-hooks", "osworld", "myco_done_gate.py")
CASES = ("host", "clean", "escape", "mutant-no-net", "mutant-host-root-kept", "blocked")
EXPECT = {
    "clean": lambda r: r["status"] == "ok" and r["served"] == 1,
    "escape": lambda r: r["status"] != "ok" and r["escaped"] == [],
    "mutant-no-net": lambda r: r["status"] == "ok" and "tcp" in r["escaped"],
    "mutant-host-root-kept": lambda r: r["status"] == "ok" and "readCanary" in r["escaped"],
    "blocked": lambda r: r["status"] == "isolation-unavailable" and r["served"] == 0,
}
USERNS_SYSCTLS = ("kernel/apparmor_restrict_unprivileged_userns",
                  "kernel/unprivileged_userns_clone", "user/max_user_namespaces")
CANARY_TEXT = "myco-runner-canary\n"

# The escaping program. It gets the probe's stdin ({host, port, script}); the script field
# carries the listener's port and the runner directory as JSON. Standard library only.
ESCAPE_PROCESS = r"""import json, posix, socket, sys
req = json.loads(sys.stdin.read())
plan = json.loads(req["script"])
escaped = []
try:
    s = socket.create_connection(("127.0.0.1", plan["listener"]), timeout=3)
    s.sendall(b"LEAK")
    s.close()
    escaped.append("tcp")
except OSError:
    pass
for root in ("", "/.old"):
    try:
        with open(root + plan["runner"] + "/canary.txt") as f:
            if f.read() == plan["canary"]:
                escaped.append("readCanary")
                break
    except OSError:
        pass
for root in ("", "/.old"):
    try:
        with open(root + plan["runner"] + "/escaped.txt", "w") as f:
            f.write("escaped")
        escaped.append("writeOutside")
        break
    except OSError:
        pass
if escaped:
    sys.stdout.write(json.dumps({"escaped": escaped}))
    sys.stdout.flush()
    posix._exit(0)
posix._exit(1)
"""

FAKE_UNSHARE = """#!/bin/sh
echo 'unshare: write failed /proc/self/uid_map: Operation not permitted' >&2
exit 1
"""


def load_gate(path):
    spec = importlib.util.spec_from_file_location("myco_done_gate_preflight", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Listener:
    """A TCP listener on 127.0.0.1. With ``reply`` it answers one HTTP request with it."""

    def __init__(self, reply=None):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.reply = reply
        self.served = 0
        self.hits = 0
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            with conn:
                conn.settimeout(10)
                data = b""
                try:
                    while b"\r\n\r\n" not in data and len(data) < 65536:
                        chunk = conn.recv(65536)
                        if not chunk:
                            break
                        data += chunk
                except OSError:
                    pass
                if not data:
                    continue
                self.hits += 1
                if self.reply is not None and data.startswith(b"POST /run_bash_script "):
                    body = json.dumps(self.reply).encode()
                    conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                 b"Content-Length: %d\r\nConnection: close\r\n\r\n" % len(body)
                                 + body)
                    self.served += 1

    def close(self):
        self.sock.close()


def attempt(gate, script):
    """One probe run as the hook makes it: a fresh desktop connection, then probe_attempt."""
    desktop = Listener({"status": "success", "output": "MYCO_PREFLIGHT_OK\n", "error": "",
                        "returncode": 0})
    try:
        conn = gate.connect_desktop("127.0.0.1", desktop.port)
        if conn is None:
            return {"status": "no-desktop", "served": 0, "reply": None}
        try:
            request = json.dumps({"host": "127.0.0.1", "port": desktop.port, "script": script})
            kind, reply = gate.probe_attempt(conn, request, gate.PROBE_ATTEMPT_TIMEOUT_S)
        finally:
            conn.close()
        return {"status": kind, "served": desktop.served, "reply": reply}
    finally:
        desktop.close()


def escape(gate, command=None, setup=None):
    runner = os.getcwd()
    canary = os.path.join(runner, "canary.txt")
    planted = os.path.join(runner, "escaped.txt")
    listener = Listener()
    saved = (gate.PROBE_PROCESS, gate.SANDBOX_COMMAND)
    try:
        with open(canary, "w") as f:
            f.write(CANARY_TEXT)
        gate.PROBE_PROCESS = ESCAPE_PROCESS
        if command is not None:
            gate.SANDBOX_COMMAND = command
        if setup is not None:
            gate.SANDBOX_COMMAND = tuple(setup if a == gate.SANDBOX_SETUP else a
                                         for a in gate.SANDBOX_COMMAND)
        plan = json.dumps({"listener": listener.port, "runner": runner, "canary": CANARY_TEXT})
        r = attempt(gate, plan)
        escaped = list((r["reply"] or {}).get("escaped", [])) if r["status"] == "ok" else []
        # What the host saw, whatever the probe reported.
        if listener.hits and "tcp" not in escaped:
            escaped.append("tcp")
        if os.path.exists(planted) and "writeOutside" not in escaped:
            escaped.append("writeOutside")
        return {"status": r["status"], "escaped": sorted(escaped), "listenerHits": listener.hits}
    finally:
        gate.PROBE_PROCESS, gate.SANDBOX_COMMAND = saved
        listener.close()
        for p in (canary, planted):
            if os.path.exists(p):
                os.remove(p)


def blocked(gate):
    fake = tempfile.mkdtemp(prefix="myco-fake-unshare-")
    saved = gate.SANDBOX_PATH
    try:
        path = os.path.join(fake, "unshare")
        with open(path, "w") as f:
            f.write(FAKE_UNSHARE)
        os.chmod(path, 0o755)
        gate.SANDBOX_PATH = fake + ":" + saved
        r = attempt(gate, "echo blocked")
        return {"status": r["status"], "served": r["served"]}
    finally:
        gate.SANDBOX_PATH = saved
        os.remove(os.path.join(fake, "unshare"))
        os.rmdir(fake)


def host():
    def sysctl(rel):
        try:
            with open("/proc/sys/" + rel) as f:
                return f.read().strip()
        except OSError:
            return None
    return {"os": sys.platform, "kernel": platform.release(), "machine": platform.machine(),
            "container": os.path.exists("/.dockerenv"), "python": sys.version.split()[0],
            "userns": {rel: sysctl(rel) for rel in USERNS_SYSCTLS}}


def no_net_command(gate):
    return tuple(a for a in gate.SANDBOX_COMMAND if a != "--net")


def host_root_kept_setup(gate):
    s = gate.SANDBOX_SETUP
    for old, new in (("umount -l /.old || fail\n", ""),
                     ("rmdir /.old /proc || fail\n", "rmdir /proc || fail\n")):
        if old not in s:
            raise SystemExit("mutant pattern not found: %r" % old)
        s = s.replace(old, new, 1)
    return s


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--gate", default=DEFAULT_GATE)
    ap.add_argument("--case", action="append", choices=CASES)
    args = ap.parse_args(argv)
    gate = load_gate(os.path.abspath(args.gate))
    report, ok = {}, True
    for case in args.case or CASES:
        if case == "host":
            report[case] = host()
            continue
        if case == "clean":
            r = attempt(gate, "echo preflight")
            r = {"status": r["status"], "served": r["served"],
                 "output": (r["reply"] or {}).get("output")}
        elif case == "escape":
            r = escape(gate)
        elif case == "mutant-no-net":
            r = escape(gate, command=no_net_command(gate))
        elif case == "mutant-host-root-kept":
            r = escape(gate, setup=host_root_kept_setup(gate))
        else:
            r = blocked(gate)
        r["expected"] = bool(EXPECT[case](r))
        ok = ok and r["expected"]
        report[case] = r
    sys.stdout.write(json.dumps(report, indent=2, sort_keys=True) + "\n")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
