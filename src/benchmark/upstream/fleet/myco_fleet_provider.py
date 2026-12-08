"""DesktopEnv provider for the Myco Linux fleet (public R1, #682; lead rulings 14:05Z and 14:37Z).

OSWorld's ``DesktopEnv`` asks a provider to start a machine, report where its controller
listens, and reset it. This provider does that with one container per desktop, from the fleet
image (``Dockerfile`` next to this file): Xvfb, the AT-SPI bus, LibreOffice with its GTK3 VCL
plugin, pyautogui and python-xlib, and OSWorld's own controller server (``desktop_env/server``
at the pin, unmodified). Everything else (task setup, the controller, the agent's actions, the
postconfig, the getters and the metrics) is OSWorld's own code at the pin. Every arm of the R1
uses this provider with the same image digest.

Registration: OSWorld picks a provider by name in ``desktop_env/providers/__init__.py`` and
lists clean-start providers in ``desktop_env/desktop_env.py``. The documented patch
``desktop_env_providers.patch`` adds the name ``myco-fleet`` to both, and nothing else; the
pinned harness stamp carries the patched digests (src/benchmark/upstream/pins.ts).

Behaviour:

* ``get_vm_path`` returns the image reference from ``MYCO_FLEET_IMAGE``. It must be pinned by
  digest (``name@sha256:<64 hex>``). It never downloads anything, and refuses any screen size
  but the image's 1920x1080.
* ``start_emulator`` runs ``docker run -d --rm`` with the guest ports published on 127.0.0.1
  only, then waits until the desktop is ready (``desktop_ready``): the controller answers a
  screenshot, the accessibility tree comes back from the AT-SPI bus, and a pyautogui command
  that opens the X display through python-xlib runs through the controller's ``/execute``. A
  desktop missing any of these is stopped and refused with a code, never used.
* Right after ``docker run``, ``start_emulator`` asks the container runtime which image the
  container runs (``docker inspect --format {{.Image}}``: the image's content digest, never the
  configured reference). A desktop without one is stopped and refused (#759). When the R1
  launcher set ``MYCO_FLEET_DESKTOP_LEDGER`` (a path in the trial's run directory), it appends
  one JSON line per desktop: the container, that digest and the run stamp's SHA-256 from
  ``MYCO_FLEET_RUN_STAMP``. ``r1-grade.ts`` grades the trial only if every desktop ran the
  pre-registered digest.
* ``revert_to_snapshot`` stops the container: a fresh container is the reset, as with OSWorld's
  own docker provider. ``save_state`` is not supported.
* ``read_guest_file`` (#1092) copies one file out of the running desktop on the host side,
  with ``docker cp <container>:<path> -``: the docker daemon reads the container's filesystem,
  so no guest process (the agent's, the controller server, the evaluator's getters) is asked
  for the bytes, and a link in the guest is never followed. It answers ``("present", bytes)``
  for a regular file within the size limit, ``("missing", None)`` when the running desktop has
  no such file, and ``("unreadable", None)`` for a link, a directory, any other file type or a
  file over the limit. Anything else (no container, docker failing, an archive that is not one
  member named as asked) raises ``FleetError``: a harness fault, never a guest state.
* ``desktop_call`` (#1122) posts one JSON body to the desktop's own controller server and
  returns ``(status, bytes)``, status 0 when no answer came back. It accepts only the fixed
  calls in ``DESKTOP_CALLS`` (``ps -C soffice.bin -o state=,nlwp=`` and ``wmctrl -l`` on ``/execute``,
  OSWorld's close_window request, the R1 Impress tasks' launch and the save-prompt probe)
  and refuses any other route or body with a code before anything is sent. The arm (b) capture
  closes LibreOffice through it before copying the profile and starts Impress again after, so
  the route modules hold no network client of their own.
* The default HTTP client bounds each whole exchange by its timeout, not each socket read, so
  a server that trickles its answer is cut off at the deadline.

The docker CLI and the HTTP client are injectable so the tests drive this module with fakes
(test/benchmark/osworld-fleet.test.ts). It reads no secret and passes none through argv.
"""

import http.client
import io
import json
import os
import re
import selectors
import shutil
import signal
import socket
import subprocess
import tarfile
import threading
import time
import urllib.parse
import uuid

from desktop_env.providers.base import Provider, VMManager

PROVIDER_NAME = "myco-fleet"
IMAGE_ENV = "MYCO_FLEET_IMAGE"
MEMORY_ENV = "MYCO_FLEET_MEMORY"
DEFAULT_MEMORY = "2g"
SHM_SIZE = "512m"
SCREEN_SIZE = (1920, 1080)
CONTAINER_PREFIX = "myco-fleet-"
# DesktopEnv's own port order: controller server, chromium, vnc, vlc.
GUEST_PORTS = (5000, 9222, 8006, 8080)
READY_TIMEOUT_S = 180.0
READY_POLL_S = 0.5
IMAGE_REF = re.compile(r"^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$")
IMAGE_DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")
LEDGER_ENV = "MYCO_FLEET_DESKTOP_LEDGER"
RUN_STAMP_ENV = "MYCO_FLEET_RUN_STAMP"
LEDGER_SCHEMA = "myco.fleet.desktop/1"
MEMORY = re.compile(r"^[1-9][0-9]*[mg]$")
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
# Run through the controller exactly as DesktopEnv runs an action: `python -c ...`.
PYAUTOGUI_PROBE = (
    "import pyautogui, Xlib.display; Xlib.display.Display(); "
    "w, h = pyautogui.size(); print('MYCO_PYAUTOGUI_OK %dx%d' % (w, h))"
)
# read_guest_file: an absolute guest path of plain segments; the archive docker writes for one
# file is its header blocks, the data and the end blocks, so it may exceed the file's limit by
# at most this much before the file itself is over the limit.
GUEST_PATH = re.compile(r"^(/[A-Za-z0-9._-]+)+$")
ARCHIVE_SLACK = 64 * 1024
COPY_TIMEOUT_S = 120
STDERR_LIMIT = 65536
# The R1 evidence driver's trial register (scripts/r1-evidence-drive.sh, #1166). When it is
# set, ``docker cp`` starts through this shim, which as the new session's leader appends its
# group's id to the register before it execs docker (as scripts/r1-runner-bound.mjs does for
# the runner), so the driver's sweep finds and stops a copy still running after the worker died.
TRIAL_GROUPS_ENV = "MYCO_R1_TRIAL_GROUPS"
REGISTER_SHIM = 'printf "%s\\n" "$$" >> "$MYCO_R1_TRIAL_GROUPS" || exit 127; exec "$@"'
# What docker prints when the path does not exist in the container (CLI and daemon wordings).
COPY_MISSING = re.compile(r"No such container:path|Could not find the file")
# This fixed probe runs with the controller's desktop D-Bus session. Only a visible modal
# with LibreOffice's Save / Don't Save / Cancel buttons in an unambiguous Impress session
# is positive evidence. No document text or window titles leave the guest.
SAVE_PROMPT_REQUEST = {"command": ["myco-impress-save-prompt"], "shell": False}
SAVE_PROMPT_SCRIPT = r"""
import pyatspi as a

def buttons(node, depth):
    if node.getRole() == a.ROLE_PUSH_BUTTON and node.getState().contains(a.STATE_SHOWING):
        return {node.name.replace("_", "").replace("’", "'").casefold()}
    return set().union(*(buttons(child, depth - 1) for child in node)) if depth else set()

for app in a.Registry.getDesktop(0):
    if app.name.casefold() not in ("soffice", "soffice.bin", "libreoffice"):
        continue
    frames = [window for window in app if window.getRole() == a.ROLE_FRAME]
    if len(frames) != 1 or not frames[0].name.endswith(" - LibreOffice Impress"):
        continue
    for window in app:
        if window.getRole() not in (a.ROLE_DIALOG, a.ROLE_ALERT):
            continue
        state = window.getState()
        if (state.contains(a.STATE_MODAL) and state.contains(a.STATE_SHOWING)
                and buttons(window, 6) == {"save", "don't save", "cancel"}):
            print("IMPRESS_SAVE_PROMPT")
            raise SystemExit(0)
"""

# desktop_call (#1122): exactly the calls the arm (b) capture makes to the desktop's
# controller server, and nothing else (round 2, B2): whether LibreOffice runs, the window list,
# OSWorld's own close_window request for LibreOffice's windows, and the R1 Impress tasks' own
# launch step. Each body is compared in canonical JSON, so another command, a shell string, an
# extra or missing key or a value of another type (0 for false) is refused.
DESKTOP_CALLS = (
    ("/execute", {"command": ["ps", "-C", "soffice.bin", "-o", "state=,nlwp="], "shell": False}),
    ("/execute", {"command": ["wmctrl", "-l"], "shell": False}),
    ("/execute", SAVE_PROMPT_REQUEST),
    ("/setup/close_window", {"window_name": "LibreOffice", "strict": False, "by_class": False}),
    ("/setup/launch", {"command": ["libreoffice", "--impress"], "shell": False}),
)
DESKTOP_ROUTES = tuple(sorted({route for route, _ in DESKTOP_CALLS}))
DESKTOP_CALL_TIMEOUT_S = 10.0
# N2: the default HTTP client reads an answer in pieces of at most this many bytes, each one
# socket read, so its deadline is checked between reads (``_http``).
HTTP_READ_CHUNK = 65536


class FleetError(RuntimeError):
    """A fleet desktop could not be used. The message is a code."""


def image_ref_problems(ref):
    """Codes for an image reference that is not pinned by digest; empty when it is."""
    if not isinstance(ref, str) or not IMAGE_REF.match(ref):
        return ["IMAGE_NOT_DIGEST_PINNED"]
    return []


def _http(method, url, body=None, timeout=10.0):
    """Default HTTP client: (status, bytes). Errors become status 0.

    ``timeout`` bounds the whole exchange (round 2, N2), not each socket read: the connect has
    it, and once connected a timer shuts the socket down at the deadline, so a server that
    sends its headers or its answer a byte at a time is cut off there (status 0). A status
    outside 2xx comes back with no body, as before.
    """
    data = None if body is None else json.dumps(body).encode()
    deadline = time.monotonic() + timeout
    parts = urllib.parse.urlsplit(url)
    path = (parts.path or "/") + ("?" + parts.query if parts.query else "")
    conn = None
    timer = None
    expired = threading.Event()
    try:
        if parts.scheme != "http" or not parts.hostname:
            return 0, b""
        conn = http.client.HTTPConnection(parts.hostname, parts.port, timeout=timeout)
        conn.connect()
        left = deadline - time.monotonic()
        if left <= 0:
            return 0, b""
        timer = threading.Timer(left, _http_expire, (conn.sock, expired))
        timer.daemon = True
        timer.start()
        conn.request(method, path, body=data, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        out = []
        while True:
            chunk = resp.read1(HTTP_READ_CHUNK)
            if not chunk:
                break
            out.append(chunk)
        if expired.is_set() or time.monotonic() > deadline:
            return 0, b""
        if not 200 <= resp.status < 300:
            return resp.status, b""
        return resp.status, b"".join(out)
    except (http.client.HTTPException, OSError, ValueError):
        return 0, b""
    finally:
        if timer is not None:
            timer.cancel()
        if conn is not None:
            conn.close()


def _canonical(value):
    """Canonical JSON of a request body, or None when it is not plain JSON data."""
    try:
        return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError):
        return None


def desktop_call_allowed(route, body):
    """True only for exactly one of the fixed calls in ``DESKTOP_CALLS`` (B2).

    The body must be a dict whose canonical JSON equals that route's fixed body: no other
    command, no shell string, no extra or missing key, and no value of another JSON type
    (``0`` is not ``false``). What is compared is what ``_http`` sends: the body's JSON.
    """
    if not isinstance(body, dict):
        return False
    seen = _canonical(body)  # None (not plain JSON) equals no fixed body
    return any(
        route == allowed_route and seen == _canonical(allowed_body)
        for allowed_route, allowed_body in DESKTOP_CALLS)


def _http_expire(sock, expired):
    """At the deadline: end every blocked read on the exchange's socket (N2)."""
    expired.set()
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


def desktop_ready(base_url, http=_http):
    """Codes for every way the desktop behind ``base_url`` is not usable; empty when ready.

    SCREENSHOT_UNAVAILABLE: the controller does not return a PNG screenshot.
    A11Y_TREE_UNAVAILABLE: ``/accessibility`` does not return an AT-SPI desktop tree.
    PYAUTOGUI_UNAVAILABLE: pyautogui with python-xlib cannot drive the display.
    """
    out = []
    status, body = http("GET", base_url + "/screenshot")
    if status != 200 or not body.startswith(PNG_MAGIC):
        out.append("SCREENSHOT_UNAVAILABLE")
    status, body = http("GET", base_url + "/accessibility")
    tree = None
    if status == 200:
        try:
            tree = json.loads(body.decode("utf-8")).get("AT")
        except (ValueError, AttributeError, UnicodeDecodeError):
            tree = None
    if not isinstance(tree, str) or not tree.lstrip().startswith("<desktop-frame"):
        out.append("A11Y_TREE_UNAVAILABLE")
    status, body = http("POST", base_url + "/execute",
                        {"command": ["python", "-c", PYAUTOGUI_PROBE], "shell": False})
    result = {}
    if status == 200:
        try:
            result = json.loads(body.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            result = {}
    output = result.get("output") if isinstance(result, dict) else None
    if (not isinstance(result, dict) or result.get("returncode") != 0
            or not isinstance(output, str)
            or ("MYCO_PYAUTOGUI_OK %dx%d" % SCREEN_SIZE) not in output):
        out.append("PYAUTOGUI_UNAVAILABLE")
    return out


def _docker(args):
    """Default docker CLI runner: stdout text; raises FleetError on failure."""
    try:
        done = subprocess.run(["docker"] + list(args), capture_output=True, text=True,
                              timeout=120, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        raise FleetError("DOCKER_UNAVAILABLE") from exc
    if done.returncode != 0:
        raise FleetError("DOCKER_FAILED")
    return done.stdout


def _kill_copy(proc):
    """Kill a docker copy and everything still in its process group (started as its own)."""
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        proc.kill()
    except OSError:
        pass


def _docker_copy(args, limit):
    """Default bounded docker runner for ``docker cp ... -``: (returncode, stdout, stderr).

    stdout is the archive bytes, or None when docker wrote more than ``limit`` bytes (the
    process is killed: an oversized guest file never fills the host's memory). A docker that
    cannot start raises FleetError; one that runs past ``COPY_TIMEOUT_S`` (read when the call
    runs) is killed and reported as returncode -9 with no bytes and no stderr.

    Both pipes are read together, without blocking, against one deadline. On the cut-off or the
    deadline the call stops reading, kills docker's process group and closes its pipe ends, so
    a writer that still holds a pipe open (a child docker left behind, even one outside the
    group) can never keep this call waiting. A docker that closes both pipes but does not exit
    is waited for only until the same deadline, then killed with its group and reported as -9.

    docker runs in a new session (its own process group, killed whole above). Under the R1
    evidence driver (``MYCO_R1_TRIAL_GROUPS`` set) that group is registered in the trial's
    register before docker starts (REGISTER_SHIM), so the driver can stop a copy that outlives
    this worker; a shim that cannot register exits 127 without starting docker.
    """
    argv = ["docker"] + list(args)
    if os.environ.get(TRIAL_GROUPS_ENV):
        if shutil.which("docker") is None:
            raise FleetError("DOCKER_UNAVAILABLE")
        argv = ["/bin/sh", "-c", REGISTER_SHIM, "myco-docker-copy"] + argv
    try:
        proc = subprocess.Popen(argv, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, start_new_session=True)
    except OSError as exc:
        raise FleetError("DOCKER_UNAVAILABLE") from exc
    deadline = time.monotonic() + COPY_TIMEOUT_S
    out_fd, err_fd = proc.stdout.fileno(), proc.stderr.fileno()
    data, err = bytearray(), bytearray()
    over = timed_out = False
    selector = selectors.DefaultSelector()
    try:
        selector.register(out_fd, selectors.EVENT_READ)
        selector.register(err_fd, selectors.EVENT_READ)
        while selector.get_map() and not over:
            left = deadline - time.monotonic()
            if left <= 0:
                timed_out = True
                break
            for key, _events in selector.select(left):
                chunk = os.read(key.fd, 65536)
                if not chunk:
                    selector.unregister(key.fd)
                elif key.fd == out_fd:
                    data += chunk
                    over = len(data) > limit
                    if over:
                        # Stop at once: no more is read from either pipe.
                        break
                else:
                    err += chunk[:max(0, STDERR_LIMIT - len(err))]
    finally:
        selector.close()
        if over or timed_out:
            _kill_copy(proc)
        proc.stdout.close()
        proc.stderr.close()
    if over or timed_out:
        # Killed above: the wait returns at once.
        code = proc.wait()
    else:
        try:
            code = proc.wait(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            _kill_copy(proc)
            proc.wait()
            timed_out = True
    if timed_out:
        return -9, b"", ""
    return code, (None if over else bytes(data)), err.decode("utf-8", "replace")


def guest_archive_file(data, name, limit):
    """Read the one file docker's archive holds: (status, bytes), as ``read_guest_file`` returns.

    The first member must be named ``name``. A regular file alone in the archive and within
    ``limit`` is ``present``; a link, a directory, another file type or a file over the limit
    is ``unreadable``. An archive that cannot be read, is empty, names another file or holds a
    regular file next to other members raises FleetError (GUEST_ARCHIVE_INVALID).
    """
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
            members = archive.getmembers()
            if not members or members[0].name != name:
                raise FleetError("GUEST_ARCHIVE_INVALID")
            first = members[0]
            if not first.isreg():
                return "unreadable", None
            if len(members) != 1:
                raise FleetError("GUEST_ARCHIVE_INVALID")
            if first.size > limit:
                return "unreadable", None
            body = archive.extractfile(first).read()
    except (tarfile.TarError, OSError, EOFError) as exc:
        raise FleetError("GUEST_ARCHIVE_INVALID") from exc
    # Belt and braces, not reachable today: tarfile raises ReadError first at every cut of a
    # member's data (#1096 round 1, V7). Kept so a short read can never be "present" if a later
    # tarfile stops raising there.
    if len(body) != first.size:
        raise FleetError("GUEST_ARCHIVE_INVALID")
    return "present", body


class MycoFleetVMManager(VMManager):
    """No registry: every desktop is a fresh container from one digest-pinned image."""

    def __init__(self, registry_path=""):
        pass

    def initialize_registry(self, **kwargs):
        pass

    def add_vm(self, vm_path, **kwargs):
        pass

    def delete_vm(self, vm_path, region=None, **kwargs):
        pass

    def occupy_vm(self, vm_path, pid, region=None, **kwargs):
        pass

    def list_free_vms(self, **kwargs):
        return []

    def check_and_clean(self, **kwargs):
        pass

    def get_vm_path(self, os_type="Ubuntu", region=None, screen_size=SCREEN_SIZE, **kwargs):
        if tuple(screen_size) != SCREEN_SIZE:
            raise FleetError("SCREEN_SIZE_UNSUPPORTED")
        ref = os.environ.get(IMAGE_ENV, "")
        problems = image_ref_problems(ref)
        if problems:
            raise FleetError(problems[0])
        return ref


class MycoFleetProvider(Provider):
    """One container per desktop; a fresh container is the reset."""

    def __init__(self, region=None, docker=None, http=None, sleep=time.sleep,
                 clock=time.monotonic, ready_timeout=READY_TIMEOUT_S, docker_copy=None):
        super().__init__(region)
        self.docker = docker or _docker
        self.docker_copy = docker_copy or _docker_copy
        self.http = http or _http
        self.sleep = sleep
        self.clock = clock
        self.ready_timeout = ready_timeout
        self.container = None
        self.ports = None
        self.ready_problems = None
        self.image_digest = None

    def _memory(self):
        mem = os.environ.get(MEMORY_ENV, DEFAULT_MEMORY)
        if not MEMORY.match(mem):
            raise FleetError("MEMORY_LIMIT_INVALID")
        return mem

    def _published_port(self, guest_port):
        out = self.docker(["port", self.container, "%d/tcp" % guest_port])
        first = (out.strip().splitlines() or [""])[0]
        host, _, port = first.rpartition(":")
        if host != "127.0.0.1" or not port.isdigit():
            raise FleetError("PORT_NOT_PUBLISHED")
        return int(port)

    def _runtime_image_digest(self):
        """The image digest the container runtime reports for this container (not config)."""
        out = self.docker(["inspect", "--format", "{{.Image}}", self.container]).strip()
        if not IMAGE_DIGEST.match(out):
            raise FleetError("IMAGE_DIGEST_UNAVAILABLE")
        return out

    def _record_desktop(self, digest):
        """Append this desktop to the run's ledger, when the launcher named one."""
        path = os.environ.get(LEDGER_ENV, "")
        if not path:
            return
        entry = {"schema": LEDGER_SCHEMA, "container": self.container, "imageDigest": digest,
                 "runStamp": os.environ.get(RUN_STAMP_ENV) or None}
        try:
            with open(path, "a", encoding="utf-8") as f:
                f.write(json.dumps(entry, sort_keys=True) + "\n")
        except OSError as exc:
            raise FleetError("DESKTOP_LEDGER_UNWRITABLE") from exc

    def start_emulator(self, path_to_vm, headless=True, os_type="Ubuntu"):
        problems = image_ref_problems(path_to_vm)
        if problems:
            raise FleetError(problems[0])
        if os_type != "Ubuntu":
            raise FleetError("OS_TYPE_UNSUPPORTED")
        memory = self._memory()
        name = CONTAINER_PREFIX + uuid.uuid4().hex[:12]
        args = ["run", "-d", "--rm", "--name", name, "--memory=" + memory,
                "--shm-size=" + SHM_SIZE, "--label", "myco.fleet=" + PROVIDER_NAME]
        for port in GUEST_PORTS:
            args += ["-p", "127.0.0.1::%d" % port]
        args.append(path_to_vm)
        self.docker(args)
        self.container = name
        try:
            self.image_digest = self._runtime_image_digest()
            self._record_desktop(self.image_digest)
            self.ports = tuple(self._published_port(p) for p in GUEST_PORTS)
            base = "http://127.0.0.1:%d" % self.ports[0]
            deadline = self.clock() + self.ready_timeout
            while True:
                self.ready_problems = desktop_ready(base, self.http)
                if not self.ready_problems:
                    return
                if self.clock() >= deadline:
                    raise FleetError(self.ready_problems[0])
                self.sleep(READY_POLL_S)
        except Exception:
            self.stop_emulator(path_to_vm)
            raise

    def get_ip_address(self, path_to_vm):
        if self.ports is None:
            raise FleetError("NOT_STARTED")
        return "127.0.0.1:%d:%d:%d:%d" % self.ports

    def read_guest_file(self, path_to_vm, guest_path, limit):
        """Copy one file out of this provider's running desktop, on the host side (#1092).

        Returns ``("present", bytes)``, ``("missing", None)`` or ``("unreadable", None)`` (see the
        module docstring). Raises FleetError for a harness fault: no started desktop, an image
        reference or guest path that is not well formed, docker failing, a "missing" answer
        from a desktop docker does not report running, or an archive that is not as asked.
        """
        if image_ref_problems(path_to_vm):
            raise FleetError("IMAGE_NOT_DIGEST_PINNED")
        if (not isinstance(guest_path, str) or not GUEST_PATH.match(guest_path)
                or any(seg in (".", "..") for seg in guest_path.split("/"))):
            raise FleetError("GUEST_PATH_INVALID")
        if type(limit) is not int or limit < 1:
            raise FleetError("GUEST_LIMIT_INVALID")
        name = self.container
        if name is None:
            raise FleetError("NOT_STARTED")
        code, data, err = self.docker_copy(["cp", "%s:%s" % (name, guest_path), "-"],
                                           limit + ARCHIVE_SLACK)
        if data is None:
            # More archive than the limit allows: the guest file is over the limit.
            return "unreadable", None
        if code != 0:
            if COPY_MISSING.search(err or ""):
                running = self.docker(["inspect", "--format", "{{.State.Running}}", name])
                if running.strip() == "true":
                    return "missing", None
            raise FleetError("GUEST_COPY_FAILED")
        return guest_archive_file(data, guest_path.rsplit("/", 1)[1], limit)

    def desktop_call(self, path_to_vm, route, body):
        """POST a fixed JSON body to this provider's desktop server (#1122, N3).

        The arm (b) capture closes LibreOffice and starts Impress again through it
        (src/osworld-route/myco_profile_capture.py), the way OSWorld's own setup and postconfig
        steps reach the same server. Only the calls in ``DESKTOP_CALLS`` are sent, so the
        holder cannot run any other command in the guest (round 2, B2). Returns
        ``(status, bytes)``; status 0 when no HTTP answer came back. Raises FleetError, before
        anything is sent, for an image reference not pinned by digest, a route outside
        ``DESKTOP_ROUTES`` (``DESKTOP_ROUTE_INVALID``), any body that is not exactly one of that
        route's fixed bodies (``DESKTOP_BODY_INVALID``) or no started desktop.
        """
        if image_ref_problems(path_to_vm):
            raise FleetError("IMAGE_NOT_DIGEST_PINNED")
        if not isinstance(route, str) or route not in DESKTOP_ROUTES:
            raise FleetError("DESKTOP_ROUTE_INVALID")
        if not desktop_call_allowed(route, body):
            raise FleetError("DESKTOP_BODY_INVALID")
        if self.ports is None:
            raise FleetError("NOT_STARTED")
        if body == SAVE_PROMPT_REQUEST:
            body = {"command": ["/usr/bin/timeout", "3s", "/usr/bin/python3", "-c",
                                SAVE_PROMPT_SCRIPT], "shell": False}
        return self.http("POST", "http://127.0.0.1:%d%s" % (self.ports[0], route), body,
                         DESKTOP_CALL_TIMEOUT_S)

    def save_state(self, path_to_vm, snapshot_name):
        raise NotImplementedError("myco-fleet has no snapshots: a fresh container is the reset")

    def revert_to_snapshot(self, path_to_vm, snapshot_name):
        self.stop_emulator(path_to_vm)

    def stop_emulator(self, path_to_vm, *args, **kwargs):
        name, self.container, self.ports = self.container, None, None
        if name is None:
            return
        try:
            self.docker(["rm", "-f", name])
        except FleetError:
            pass
