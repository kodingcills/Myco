"""Capture a task's document for the arm (b) gate, and seal its seed (#1191).

The gate's ``osworld-instruction`` oracle (src/gate/osworld-instruction.ts) judges an office task
from the document the agent saved, read from the run's evidence location:
``<evidence root>/<runId>/<stateFile>`` with ``stateFile`` = ``osworld/<guest path>``. A spec
with checks also compares it with the task's sealed seed, ``<evidence root>/<runId>/osworld/seed/
<guest path>``: the document as the task's setup left it, before the agent's first action. Without
both, every document task is ``uncertain`` (state missing), and a DONE that does the task but
deletes an unrelated sheet or slide could be accepted. This module puts both there.

What it copies comes from ``myco_document_targets.TARGETS`` (generated from the gate's own tasks
file by scripts/build-osworld-instruction-specs.ts): per task, the guest path of the document the
gate reads and the guest path of the seed, or ``None``. Those paths were placed from the task
setup's download, open and launch paths only (lead ruling 1 on #1188); this module reads no task
configuration, no evaluator, no getter and no gold file (test/benchmark/independence.test.ts).

How it is wired (the documented runner patch, docs/benchmark/upstream/gate-hook.md):

* the patch builds ``GuestDocument(env.provider.read_guest_file, env.path_to_vm)``: the fleet
  provider's host-side file copy (``docker cp`` on the desktop's own container) and the image
  reference. Nothing that closes over the environment, its task configuration, its evaluator or
  its cache crosses;
* the DONE gate hook's ``wrap_agent`` binds it to the one trial in arm ``gate-before-done`` only,
  with the evidence root of that trial's own gate command. ``bind`` returns ``None`` for a task
  the table marks ``PROFILE`` (myco_profile_capture.py captures those) or does not list;
* the hook calls ``seal`` once, on the episode's first turn, before the agent's first action is
  taken, and the bound capture on every DONE, before the gate is asked. A ``CaptureFault`` ends
  the episode as a harness fault (the hook's ``StateNotCaptured``): never an agent outcome, never
  an acceptance.

What one copy does: it makes the evidence folder (no links on the way), removes any copy already
there and its own leftover temporary files, asks the provider for the guest file (host side,
never through the agent or the evaluator's getters) and writes a present file atomically (a fresh
temporary file, fsync, rename, fsync of the folder), read-only. It appends one line to the trial's
capture record ``<evidence root>/<runId>/osworld-capture.jsonl``: which file, its status, its
SHA-256 and size. The gate records the SHA-256 of every file it reads as well.

* A document missing at DONE, unreadable or over the limit leaves no copy: the gate's own
  STATE_MISSING refusal, ``uncertain``, never ``verified``.
* A seed that is not present on the first turn is a ``CaptureFault`` (``SEED_MISSING``): the
  setup did not leave the document it opened, so no episode starts that the gate could never
  judge.
* A guest path the fleet provider's path grammar refuses (a space or ``#`` in a file name) is not
  asked for: no copy and no seal, recorded as ``path-unsupported``, so the gate answers
  ``uncertain`` for that task instead of the episode ending (a provider change would need a
  re-pin; see the PR).

The evidence root is on the host, where the agent, which acts only inside its desktop, cannot
write. Standard library and the generated table only; it imports nothing from the gate, the hook,
OSWorld or the grader.
"""

import hashlib
import json
import os
import re

from myco_document_targets import TARGETS

# The gate's own state-file limit (src/gate/gate.ts STATE_FILE_LIMIT).
DOCUMENT_LIMIT = 16 * 1024 * 1024
STATE_DIR = "osworld"
SEED_DIRS = ("osworld", "seed")
RECORD_FILE = "osworld-capture.jsonl"
PROFILE = "PROFILE"
NAME = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
STATUSES = ("present", "missing", "unreadable")
# A guest document path the table may name: under the guest user's home, no "." or ".." segment.
GUEST_DOCUMENT = re.compile(r"^/home/user(/[^/\0]+)+$")
# The fleet provider's own guest path grammar (myco_fleet_provider.py GUEST_PATH, pinned).
PROVIDER_PATH = re.compile(r"^(/[A-Za-z0-9._-]+)+$")
TEMP_FILE = re.compile(r"^\..+\.[0-9]+\.tmp$")


class CaptureFault(Exception):
    """The capture failed, not the agent. The message is a code; the hook ends the episode."""


def _plain(value):
    return isinstance(value, str) and bool(NAME.fullmatch(value)) and value not in (".", "..")


def _guest(path):
    return (isinstance(path, str) and bool(GUEST_DOCUMENT.fullmatch(path))
            and not any(seg in (".", "..") for seg in path.split("/")[1:]))


class GuestDocument:
    """What the runner patch hands the hook: the provider's guest file copy and the image ref.

    It holds those two in ``__slots__`` (no ``__dict__``, no closure) and exposes one call,
    ``bind``, which the hook makes once per trial in arm ``gate-before-done``.
    """

    __slots__ = ("_read", "_vm_path")

    def __init__(self, read, vm_path):
        if not callable(read):
            raise ValueError("a guest document needs the provider's guest file reader")
        self._read = read
        self._vm_path = vm_path

    def bind(self, task_id, run_id, evidence_root):
        """The trial's capture, or ``None`` for a profile task or one the table does not list."""
        target = TARGETS.get(task_id)
        if target is None or target[0] == PROFILE:
            return None
        return DocumentCapture(self._read, self._vm_path, task_id, run_id, evidence_root,
                               target[0], target[1])


class DocumentCapture:
    """One trial's capture: ``seal(entry)`` on the first turn, ``capture(entry)`` on each DONE."""

    __slots__ = ("_read", "_vm_path", "task_id", "run_id", "evidence_root", "document", "seed",
                 "_recorded")

    def __init__(self, read, vm_path, task_id, run_id, evidence_root, document, seed):
        if not callable(read):
            raise ValueError("a capture needs the provider's guest file reader")
        if not (_plain(task_id) and _plain(run_id)):
            raise ValueError("a capture needs plain task and run ids")
        if not (isinstance(evidence_root, str) and os.path.isabs(evidence_root)
                and not any(seg in (".", "..") for seg in evidence_root.split("/"))
                and os.path.isdir(evidence_root)):
            raise ValueError("a capture needs an existing absolute evidence root")
        if not _guest(document) or not (seed is None or _guest(seed)):
            raise ValueError("a capture needs guest paths under /home/user")
        self._read = read
        self._vm_path = vm_path
        self.task_id = task_id
        self.run_id = run_id
        self.evidence_root = evidence_root
        self.document = document
        self.seed = seed
        self._recorded = False

    def _check_entry(self, entry):
        if (not isinstance(entry, dict) or entry.get("taskId") != self.task_id
                or entry.get("runId") != self.run_id):
            raise CaptureFault("TRIAL_MISMATCH")
        seq = entry.get("seq")
        if type(seq) is not int or seq < 0:
            raise CaptureFault("SEQ_INVALID")
        return seq

    def seal(self, entry):
        """Seal the seed (the document as the setup left it) before the agent's first action.

        Returns the capture record line, or ``None`` when the task's spec compares no seed.
        """
        seq = self._check_entry(entry)
        if seq != 0:
            raise CaptureFault("SEQ_INVALID")
        if self.seed is None:
            return None
        line = self._copy(self.seed, SEED_DIRS, seq, "seal")
        if line["status"] not in ("present", "path-unsupported"):
            raise CaptureFault("SEED_MISSING")
        return line

    def __call__(self, entry):
        """Copy the document as saved at this DONE. Returns its status, as the profile capture."""
        seq = self._check_entry(entry)
        if seq < 1:
            raise CaptureFault("SEQ_INVALID")
        return self._copy(self.document, (STATE_DIR,), seq, "capture")["status"]

    # -- one copy ----------------------------------------------------------------------------

    def _folder(self, dirs, guest):
        """Make ``<root>/<runId>/<dirs...>/<guest folders...>`` with no link on the way."""
        here = self.evidence_root
        for part in (self.run_id,) + tuple(dirs) + tuple(guest.split("/")[1:-1]):
            here = os.path.join(here, part)
            try:
                os.mkdir(here, 0o755)
            except FileExistsError:
                pass
            except OSError as exc:
                raise CaptureFault("EVIDENCE_DIR_FAILED") from exc
            if os.path.islink(here) or not os.path.isdir(here):
                raise CaptureFault("EVIDENCE_DIR_INVALID")
        return here

    def _copy(self, guest, dirs, seq, kind):
        folder = self._folder(dirs, guest)
        name = guest.rsplit("/", 1)[1]
        path = os.path.join(folder, name)
        self._remove_stale(folder, path)
        evidence = "/".join(tuple(dirs) + tuple(guest.split("/")[1:]))
        line = {"kind": kind, "seq": seq, "taskId": self.task_id, "runId": self.run_id,
                "guestPath": guest, "evidencePath": evidence}
        if not PROVIDER_PATH.fullmatch(guest):
            line["status"] = "path-unsupported"
            self._record(line)
            return line
        try:
            answer = self._read(self._vm_path, guest, DOCUMENT_LIMIT)
        except Exception as exc:  # noqa: BLE001 - any provider failure is a harness fault
            raise CaptureFault("GUEST_READ_FAILED") from exc
        if not (isinstance(answer, tuple) and len(answer) == 2 and answer[0] in STATUSES):
            raise CaptureFault("GUEST_ANSWER_INVALID")
        status, data = answer
        line["status"] = status
        if status != "present":
            if data is not None:
                raise CaptureFault("GUEST_ANSWER_INVALID")
        else:
            if not isinstance(data, bytes) or len(data) > DOCUMENT_LIMIT:
                raise CaptureFault("GUEST_ANSWER_INVALID")
            self._write(folder, path, name, data, seq)
            line["sha256"] = hashlib.sha256(data).hexdigest()
            line["bytes"] = len(data)
        self._record(line)
        return line

    def _remove_stale(self, folder, path):
        """Remove any copy already at ``path`` and this capture's own leftover temporary files."""
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise CaptureFault("STALE_COPY_NOT_REMOVED") from exc
        if os.path.lexists(path):
            raise CaptureFault("STALE_COPY_NOT_REMOVED")
        try:
            with os.scandir(folder) as entries:
                stale = [e.path for e in entries
                         if TEMP_FILE.fullmatch(e.name) and e.is_file(follow_symlinks=False)]
        except OSError as exc:
            raise CaptureFault("STALE_COPY_NOT_REMOVED") from exc
        for leftover in stale:
            try:
                os.unlink(leftover)
            except FileNotFoundError:
                pass
            except OSError as exc:
                raise CaptureFault("STALE_COPY_NOT_REMOVED") from exc

    def _write(self, folder, path, name, data, seq):
        """Write the copy atomically and read-only: temporary file, fsync, rename, fsync folder."""
        tmp = os.path.join(folder, ".%s.%d.tmp" % (name, seq))
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(tmp, flags, 0o444)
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
            os.replace(tmp, path)
            dfd = os.open(folder, os.O_RDONLY)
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

    def _record(self, line):
        """Append one line to the trial's capture record (a fresh record per episode)."""
        record = os.path.join(self.evidence_root, self.run_id, RECORD_FILE)
        if os.path.islink(record):
            raise CaptureFault("CAPTURE_RECORD_INVALID")
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
        if not self._recorded:
            # The first line of this episode replaces a record an earlier episode left.
            flags |= os.O_TRUNC
        data = (json.dumps(line, sort_keys=True) + "\n").encode("utf-8")
        try:
            fd = os.open(record, flags, 0o644)
            try:
                if os.write(fd, data) != len(data):
                    raise CaptureFault("CAPTURE_RECORD_FAILED")
                os.fsync(fd)
            finally:
                os.close(fd)
        except OSError as exc:
            raise CaptureFault("CAPTURE_RECORD_FAILED") from exc
        self._recorded = True
