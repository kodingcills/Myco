"""Capture the desktop's LibreOffice profile for the arm (b) gate on each DONE (#1092).

The gate's ``libreoffice-profile`` oracle (src/gate/lo-profile.ts, #956/#990) judges a task from
LibreOffice's persisted user profile, read from the run's evidence location:
``<evidence root>/<runId>/osworld/libreoffice/registrymodifications.xcu``. Nothing put it there,
so every gated DONE on the two plumbing tasks was ``uncertain`` STATE_MISSING. This module puts
it there, once per DONE, before the gate is asked.

How it is wired (the documented runner patch, docs/benchmark/upstream/gate-hook.md):

* the patch builds ``GuestProfile(env.provider.read_guest_file, env.path_to_vm)``: the fleet
  provider's host-side file copy (src/benchmark/upstream/fleet/myco_fleet_provider.py, which runs
  ``docker cp`` on the desktop's own container) and the image reference. Nothing that closes over
  the environment, its task configuration, its evaluator or its cache crosses;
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
4. asks the desktop for its profile through the provider, host side (never through the agent,
   the controller server or the evaluator's getters);
5. writes a present profile atomically (a fresh temporary file, fsync, rename, fsync of the
   directory). A missing profile, or one that is a link, a directory or over the limit, leaves
   no copy: the gate's own STATE_MISSING refusal, never ``verified``.

Any failure in steps 2 to 5 (the provider raising, an answer outside its closed shape, a write
failing) raises ``CaptureFault`` with a code. The evidence root is on the host, where the agent,
which acts only inside its desktop, cannot write.

Standard library only. It imports nothing from the gate, the hook, OSWorld or the grader.
"""

import os
import re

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


class CaptureFault(Exception):
    """The capture failed, not the agent. The message is a code; the hook ends the episode."""


def _plain(value):
    # fullmatch: "$" alone also matches before a trailing newline (#1096 N-b).
    return isinstance(value, str) and bool(NAME.fullmatch(value)) and value not in (".", "..")


class GuestProfile:
    """What the runner patch hands the hook: the provider's guest file copy and the image ref.

    It holds those two in ``__slots__`` (no ``__dict__``, no closure) and exposes one call,
    ``bind``, which the hook makes once per trial in arm ``gate-before-done``.
    """

    __slots__ = ("_read", "_vm_path")

    def __init__(self, read, vm_path):
        if not callable(read):
            raise ValueError("a guest profile needs the provider's guest file reader")
        self._read = read
        self._vm_path = vm_path

    def bind(self, task_id, run_id, evidence_root):
        return ProfileCapture(self._read, self._vm_path, task_id, run_id, evidence_root)


class ProfileCapture:
    """One trial's capture: ``capture({"taskId", "runId", "seq"})`` on each DONE, or raises."""

    __slots__ = ("_read", "_vm_path", "task_id", "run_id", "evidence_root", "folder", "path")

    def __init__(self, read, vm_path, task_id, run_id, evidence_root):
        if not callable(read):
            raise ValueError("a capture needs the provider's guest file reader")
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
            return status
        if not isinstance(data, bytes) or len(data) > PROFILE_LIMIT:
            raise CaptureFault("GUEST_ANSWER_INVALID")
        self._write(data, seq)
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
