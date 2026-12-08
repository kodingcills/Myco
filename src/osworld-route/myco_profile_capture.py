"""Capture the desktop's LibreOffice profile for the arm (b) gate on each DONE (#1092).

The gate's ``libreoffice-profile`` oracle (src/gate/lo-profile.ts, #956/#990) judges a task from
LibreOffice's persisted user profile, read from the run's evidence location:
``<evidence root>/<runId>/osworld/libreoffice/registrymodifications.xcu``. Nothing put it there,
so every gated DONE on the two plumbing tasks was ``uncertain`` STATE_MISSING. This module puts
it there, once per DONE, before the gate is asked.

How it is wired (the documented runner patch, docs/benchmark/upstream/gate-hook.md):

* the patch builds ``GuestProfile(env.provider.read_guest_file, env.path_to_vm,
  env.provider.desktop_call)``: the fleet provider's host-side file copy
  (src/benchmark/upstream/fleet/myco_fleet_provider.py, which runs ``docker cp`` on the desktop's
  own container), the image reference, and the provider's call to the desktop's own controller
  server on three fixed routes (#1122). All three are the provider's bound methods or a string.
  Nothing that closes over the environment, its task configuration, its evaluator or its cache
  crosses, and this module holds no network client of its own;
* the DONE gate hook's ``wrap_agent`` binds it to the one trial in arm ``gate-before-done`` only,
  with the evidence root taken from the operator's gate command itself (its one
  ``--evidence-root``), so the capture writes exactly where that trial's gate reads;
* the hook calls the bound ``ProfileCapture`` with the trial's ids on every DONE, before the
  gate check. A capture that raises ends the episode as a harness fault (the hook's
  ``StateNotCaptured``): never an agent outcome, never an acceptance.

What one capture does, in order:

1. checks the call names this trial (``TRIAL_MISMATCH`` otherwise);
2. makes ``<runId>/osworld/libreoffice`` under the evidence root, refusing a link or a
   non-directory on the way (the gate refuses a link below the root too);
3. removes any copy already there, so a copy from an earlier DONE, an earlier episode of the
   same run id or anything else is never what the gate reads, and removes its own temporary
   files (regular files named as ``_write`` names them) left by a crashed earlier episode;
4. closes LibreOffice cleanly, if it is running, and waits for it to exit (#1122, below);
5. asks the desktop for its profile through the provider, host side (never through the agent
   or the evaluator's getters);
6. writes a present profile atomically (a fresh temporary file, fsync, rename, fsync of the
   directory). With LibreOffice not running at the DONE, a missing profile, or one that is a
   link, a directory or over the limit, leaves no copy: the gate's own STATE_MISSING refusal,
   never ``verified``. After this capture closed LibreOffice, a missing profile is a fault;
7. reopens Impress if step 4 closed it, and waits for its window.

Close before copy (#1122). LibreOffice keeps some settings in memory and writes them to the
profile only when it shuts down: the 2026-12-03/04 plumbing trial's DONE-time copy was a valid
profile with no ``/org.openoffice.Office.Impress/MultiPaneGUI`` entry, although the agent had
changed View > Slide Pane, so every gate decision was ``uncertain``. OSWorld reads an
application's persisted state after closing it: its postconfig ``close_window`` step (the
server's ``/setup/close_window``, which runs ``wmctrl -c``, a window-manager close request, as
the title bar's close button sends; ``desktop_env/server/main.py`` at the pin). This capture
uses that same route of the desktop's own controller server, through the provider's
``desktop_call``, never a mid-run flush trick:

* it checks the process state of each ``soffice.bin`` through the server's ``/execute``. If none are live,
  the profile on disk is already final, and steps 4 and 7 are skipped;
* otherwise it sends ``close_window`` for every window whose title names LibreOffice, again on
  each poll while ``soffice.bin`` still runs (the Start Center, a second window), and waits at
  most ``CLOSE_TIMEOUT_S`` for the process to exit. Only then is the profile copied;
* a close timeout with a confirmed Impress save prompt refuses the DONE with
  ``IMPRESS_UNSAVED_CLOSE_TIMEOUT`` (#1128 N3). Other close timeouts, an unreachable server,
  or a profile missing after the close raise
  ``CaptureFault``: the hook ends the episode as a harness fault (``StateNotCaptured``), never an
  agent outcome and never a verdict, and the gate is never asked with stale state;
* then it reopens Impress through the server's ``/setup/launch`` with the task configurations'
  own launch command (``REOPEN_COMMAND``, the ``launch`` step of both R1 Impress tasks at the
  pin) and waits at most ``REOPEN_TIMEOUT_S`` for a "LibreOffice Impress" window. LibreOffice
  must be started by the server: only its environment has the desktop's session D-Bus, without
  which LibreOffice's UI is not on the accessibility bus.

Why reopen (the episode after a capture): every DONE in arm ``gate-before-done`` is judged, and
either way the episode needs Impress back. A refused DONE hands the agent its next turn, which it
cannot use with Impress closed; an accepted DONE goes to OSWorld's evaluation, which for
``ef9d12bd`` reads the live accessibility tree of Impress. Impress reopens from the profile it
just wrote, so the settings the R1 Impress tasks are about (the slide pane, auto-save) are as the
agent left them; a document opens new and untitled, as the task's own launch step opened it. A
document with unsaved changes can hold the close at its save prompt, leaving Impress open for
the agent to resolve. Arms ``no-gate`` and ``self-check`` take no capture, so they do not
close Impress.

Any failure in steps 2 to 7 (the server or the provider failing, an answer outside its closed
shape, a write failing) raises ``CaptureFault`` with a code. The evidence root is on the host,
where the agent, which acts only inside its desktop, cannot write. The time a capture takes runs
inside the DONE's turn and counts against the task's wall clock.

Standard library only. It imports nothing from the gate, the hook, OSWorld or the grader.
"""

import json
import os
import re
import time

# Where LibreOffice keeps the guest user's profile in the fleet desktop (the Dockerfile's
# profile, user ``user``), and where the gate's tasks read the copy (src/gate/osworld-tasks.json).
GUEST_PROFILE = "/home/user/.config/libreoffice/4/user/registrymodifications.xcu"
EVIDENCE_DIRS = ("osworld", "libreoffice")
PROFILE_FILE = "registrymodifications.xcu"
# The gate's own state-file limit (src/gate/gate.ts STATE_FILE_LIMIT).
PROFILE_LIMIT = 16 * 1024 * 1024
NAME = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
STATUSES = ("present", "missing", "unreadable")
# The capture's own temporary file names (``_write``): one per DONE, by its place in the episode.
TEMP_FILE = re.compile(r"^\.%s\.[0-9]+\.tmp$" % re.escape(PROFILE_FILE))

# Closing and reopening LibreOffice (#1122), through the desktop's controller server. The
# timeouts are read when a capture runs. A close that has not ended LibreOffice within
# CLOSE_TIMEOUT_S, or a reopen with no Impress window within REOPEN_TIMEOUT_S, is a fault.
CLOSE_TIMEOUT_S = 30
REOPEN_TIMEOUT_S = 60
POLL_S = 0.5
# LibreOffice's one process, whatever module (Impress, Calc, the Start Center) shows a window.
LIBREOFFICE_PROCESS = "soffice.bin"
# The server's close_window step, as OSWorld's postconfig sends it: every window whose title
# names LibreOffice (wmctrl's own match: a substring of the title, any case).
CLOSE_REQUEST = {"window_name": "LibreOffice", "strict": False, "by_class": False}
# The launch step of both R1 Impress tasks (ef9d12bd, 2cd43775) at the pin.
REOPEN_COMMAND = ["libreoffice", "--impress"]
# What every Impress window's title ends with (OSWorld's activate_window steps name it so).
IMPRESS_TITLE = "LibreOffice Impress"
RESPONSE_LIMIT = 1024 * 1024
UNSAVED_CLOSE_TIMEOUT = "IMPRESS_UNSAVED_CLOSE_TIMEOUT"


class CaptureFault(Exception):
    """The capture failed, not the agent. The message is a code; the hook ends the episode."""


def _plain(value):
    # fullmatch: "$" alone also matches before a trailing newline (#1096 N-b).
    return isinstance(value, str) and bool(NAME.fullmatch(value)) and value not in (".", "..")


class Desktop:
    """The desktop's controller server, reached only through the provider's ``desktop_call``."""

    __slots__ = ("_call", "_vm_path")

    def __init__(self, call, vm_path):
        self._call = call
        self._vm_path = vm_path

    def post(self, route, body):
        """One JSON POST: (status, body bytes). Raises ``CaptureFault`` (``SERVER_UNREACHABLE``)
        when no HTTP answer came back or the provider fails, and ``SERVER_ANSWER_INVALID`` for
        an answer outside the provider's (status, bytes) shape."""
        try:
            answer = self._call(self._vm_path, route, body)
        except Exception as exc:  # noqa: BLE001 - any provider failure is a harness fault
            raise CaptureFault("SERVER_UNREACHABLE") from exc
        if not (isinstance(answer, tuple) and len(answer) == 2 and type(answer[0]) is int
                and isinstance(answer[1], bytes)):
            raise CaptureFault("SERVER_ANSWER_INVALID")
        status, raw = answer
        if status == 0:
            raise CaptureFault("SERVER_UNREACHABLE")
        return status, raw[:RESPONSE_LIMIT]


def _execute(base, command):
    """Run one fixed command through ``/execute``, returning exit status, stdout and stderr."""
    status, raw = base.post("/execute", {"command": command, "shell": False})
    try:
        reply = json.loads(raw.decode("utf-8")) if status == 200 else None
    except ValueError:
        reply = None
    if (not isinstance(reply, dict) or type(reply.get("returncode")) is not int
            or not isinstance(reply.get("output"), str) or not isinstance(reply.get("error"), str)):
        raise CaptureFault("SERVER_ANSWER_INVALID")
    return reply["returncode"], reply["output"], reply["error"]


def libreoffice_running(base):
    """Check for live threads in every matching process, even without a window."""
    code, output, error = _execute(base, ["ps", "-C", LIBREOFFICE_PROCESS, "-o", "state=,nlwp="])
    rows = output.strip().splitlines()
    if error:
        raise CaptureFault("SERVER_ANSWER_INVALID")
    if code == 1 and not rows:
        return False  # procps found no matching process
    if code != 0 or not rows or any(
            not re.fullmatch(r"[DRSITtWXZ][ \t]+[1-9][0-9]*", row.strip()) for row in rows):
        raise CaptureFault("SERVER_ANSWER_INVALID")
    # A defunct leader can still have siblings writing the profile (#1141).
    # Only a lone zombie is safe to ignore, including unreaped children of PID 1 (#1139).
    return any(row.split() != ["Z", "1"] for row in rows)


def impress_window_open(base):
    """True when the window manager lists a window whose title names LibreOffice Impress."""
    code, output, _ = _execute(base, ["wmctrl", "-l"])
    return code == 0 and any(line.rstrip().endswith(IMPRESS_TITLE)
                             for line in output.splitlines())


def impress_save_prompt_open(base):
    code, output, _ = _execute(base, ["myco-impress-save-prompt"])
    return code == 0 and output.strip() == "IMPRESS_SAVE_PROMPT"


def close_libreoffice(base, sleep=time.sleep, clock=time.monotonic):
    """Ask LibreOffice to close cleanly and wait until its process has exited.

    Returns False when LibreOffice was not running (nothing to close), True once it has exited
    after this close. On timeout, returns UNSAVED_CLOSE_TIMEOUT for a confirmed Impress save
    prompt or raises CaptureFault (CLOSE_TIMEOUT). The profile is never read after a timeout.
    """
    if not libreoffice_running(base):
        return False
    deadline = clock() + CLOSE_TIMEOUT_S
    while True:
        status, _ = base.post("/setup/close_window", CLOSE_REQUEST)
        if status != 200:
            raise CaptureFault("CLOSE_REQUEST_FAILED")
        sleep(POLL_S)
        if not libreoffice_running(base):
            return True
        if clock() >= deadline:
            try:
                if impress_save_prompt_open(base):
                    return UNSAVED_CLOSE_TIMEOUT
            except CaptureFault as exc:
                raise CaptureFault("CLOSE_TIMEOUT") from exc
            raise CaptureFault("CLOSE_TIMEOUT")


def reopen_impress(base, sleep=time.sleep, clock=time.monotonic):
    """Start Impress again as the task's own launch step did, and wait for its window."""
    status, _ = base.post("/setup/launch", {"command": list(REOPEN_COMMAND), "shell": False})
    if status != 200:
        raise CaptureFault("REOPEN_REQUEST_FAILED")
    deadline = clock() + REOPEN_TIMEOUT_S
    while True:
        if libreoffice_running(base) and impress_window_open(base):
            return
        if clock() >= deadline:
            raise CaptureFault("REOPEN_TIMEOUT")
        sleep(POLL_S)


class GuestProfile:
    """What the runner patch hands the hook: the provider's guest file copy, the image ref and
    the provider's desktop server call (#1122).

    It holds those three in ``__slots__`` (no ``__dict__``, no closure) and exposes one call,
    ``bind``, which the hook makes once per trial in arm ``gate-before-done``.
    """

    __slots__ = ("_read", "_vm_path", "_call")

    def __init__(self, read, vm_path, call):
        if not callable(read):
            raise ValueError("a guest profile needs the provider's guest file reader")
        if not callable(call):
            raise ValueError("a guest profile needs the provider's desktop call")
        self._read = read
        self._vm_path = vm_path
        self._call = call

    def bind(self, task_id, run_id, evidence_root):
        return ProfileCapture(self._read, self._vm_path, self._call, task_id, run_id,
                              evidence_root)


class ProfileCapture:
    """One trial's capture: ``capture({"taskId", "runId", "seq"})`` on each DONE, or raises."""

    __slots__ = ("_read", "_vm_path", "_call", "task_id", "run_id", "evidence_root", "folder",
                 "path")

    def __init__(self, read, vm_path, call, task_id, run_id, evidence_root):
        if not callable(read):
            raise ValueError("a capture needs the provider's guest file reader")
        if not callable(call):
            raise ValueError("a capture needs the provider's desktop call")
        if not (_plain(task_id) and _plain(run_id)):
            raise ValueError("a capture needs plain task and run ids")
        # No "." or ".." segment: the gate resolves its root lexically, the OS would resolve
        # these after links, and the two must name the same folder.
        if not (isinstance(evidence_root, str) and os.path.isabs(evidence_root)
                and not any(seg in (".", "..") for seg in evidence_root.split("/"))
                and os.path.isdir(evidence_root)):
            raise ValueError("a capture needs an existing absolute evidence root")
        self._read = read
        self._vm_path = vm_path
        self._call = call
        self.task_id = task_id
        self.run_id = run_id
        self.evidence_root = evidence_root
        self.folder = os.path.join(evidence_root, run_id, *EVIDENCE_DIRS)
        self.path = os.path.join(self.folder, PROFILE_FILE)

    def __call__(self, entry):
        if (not isinstance(entry, dict) or entry.get("taskId") != self.task_id
                or entry.get("runId") != self.run_id):
            raise CaptureFault("TRIAL_MISMATCH")
        seq = entry.get("seq")
        if type(seq) is not int or seq < 1:
            raise CaptureFault("SEQ_INVALID")
        self._prepare()
        base = Desktop(self._call, self._vm_path)
        # #1122: only a profile LibreOffice has finished writing is ever read.
        closed = close_libreoffice(base)
        if closed == UNSAVED_CLOSE_TIMEOUT:
            return closed
        try:
            answer = self._read(self._vm_path, GUEST_PROFILE, PROFILE_LIMIT)
        except Exception as exc:  # noqa: BLE001 - any provider failure is a harness fault
            raise CaptureFault("GUEST_READ_FAILED") from exc
        if not (isinstance(answer, tuple) and len(answer) == 2 and answer[0] in STATUSES):
            raise CaptureFault("GUEST_ANSWER_INVALID")
        status, data = answer
        if status != "present":
            if data is not None:
                raise CaptureFault("GUEST_ANSWER_INVALID")
            if closed and status == "missing":
                # LibreOffice wrote its profile as it closed; none there is the harness's fault.
                raise CaptureFault("PROFILE_MISSING_AFTER_CLOSE")
        else:
            if not isinstance(data, bytes) or len(data) > PROFILE_LIMIT:
                raise CaptureFault("GUEST_ANSWER_INVALID")
            self._write(data, seq)
        if closed:
            reopen_impress(base)
        return status

    def _prepare(self):
        """Make the trial's evidence folder (no links) and remove any copy already in it, and
        this trial's own temporary files left by a capture that crashed mid-write."""
        here = self.evidence_root
        for part in (self.run_id,) + EVIDENCE_DIRS:
            here = os.path.join(here, part)
            try:
                os.mkdir(here, 0o755)
            except FileExistsError:
                pass
            except OSError as exc:
                raise CaptureFault("EVIDENCE_DIR_FAILED") from exc
            if os.path.islink(here) or not os.path.isdir(here):
                raise CaptureFault("EVIDENCE_DIR_INVALID")
        try:
            os.unlink(self.path)
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise CaptureFault("STALE_COPY_NOT_REMOVED") from exc
        if os.path.lexists(self.path):
            raise CaptureFault("STALE_COPY_NOT_REMOVED")
        # A crashed earlier episode of this run id can leave ``.<file>.<seq>.tmp`` behind; its
        # O_EXCL open would then fail every later capture at that seq. Only a regular file with
        # exactly this name (fullmatch: not the name plus a trailing newline) is removed: a link,
        # a directory or any other name is left alone (never followed, never deleted), and a
        # leftover the write cannot replace still fails closed at the O_EXCL open.
        try:
            with os.scandir(self.folder) as entries:
                stale = [e.path for e in entries
                         if TEMP_FILE.fullmatch(e.name) and e.is_file(follow_symlinks=False)]
        except OSError as exc:
            raise CaptureFault("STALE_COPY_NOT_REMOVED") from exc
        for path in stale:
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
            except OSError as exc:
                raise CaptureFault("STALE_COPY_NOT_REMOVED") from exc

    def _write(self, data, seq):
        """Write the copy atomically: a fresh temporary file, fsync, rename, fsync the folder."""
        tmp = os.path.join(self.folder, ".%s.%d.tmp" % (PROFILE_FILE, seq))
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(tmp, flags, 0o644)
        except OSError as exc:
            raise CaptureFault("CAPTURE_WRITE_FAILED") from exc
        try:
            try:
                view = memoryview(data)
                while view:
                    view = view[os.write(fd, view):]
                os.fsync(fd)
            finally:
                os.close(fd)
            os.replace(tmp, self.path)
            dfd = os.open(self.folder, os.O_RDONLY)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
        except OSError as exc:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise CaptureFault("CAPTURE_WRITE_FAILED") from exc
