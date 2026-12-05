"""Persist the OSWorld DONE gate's decisions in the run directory (#954, item 2).

The DONE gate hook (src/gate-hooks/osworld/myco_done_gate.py) keeps its decisions in
``DoneGate.decisions`` and hands each one to the run's recorder before it takes effect; it does
no file access itself (its static check forbids it). This module is that recorder.

One trial, one file: ``<run_dir>/myco-decisions/<run_id>.jsonl``, one JSON line per DONE
decision, appended and fsynced before the decision takes effect. A recorder is bound to ONE
trial (task id and run id): an entry for another trial, an entry out of order, a run id that
is not a plain name, a decision file that already exists when the trial's first decision
arrives, or any field outside the closed shapes below is refused. A refusal raises; the hook
turns that into ``DecisionNotRecorded``, a harness fault that ends the episode with no result
(never an agent outcome, never an acceptance).

Record shapes, codes only (no prose, no reasons text, no corrections):

* arm ``gate-before-done``: the plumbing check's gate-check record (``GATE_CHECK_SCHEMA``, the
  shape ``src/pilot/plumbing.ts`` reads: schema, apiVersion, taskId, runId, verdict, accepted,
  reasonCodes) plus ``arm`` and ``seq``;
* arms ``self-check`` and ``self-check-rules``: ``SELF_CHECK_SCHEMA`` with taskId, runId, arm,
  seq, selfCheck, accepted, reasonCodes and, when the hook ran the probe, its status.

Standard library only. It imports nothing from the gate, the hook, OSWorld or the grader.
"""

import json
import os
import re

DECISIONS_DIR = "myco-decisions"
GATE_CHECK_SCHEMA = "myco.pilot.gate-check/1"
SELF_CHECK_SCHEMA = "myco.osworld.self-check/1"
GATE_API_VERSION = "myco.gate/v1"
NAME = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
CODE = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
VERDICTS = ("verified", "refuted", "uncertain")
SELF_CHECKS = ("reverify", "model-finished", "ok", "problem")
GATE_FIELDS = {"verdict", "accepted", "reasonCodes", "arm", "taskId", "runId", "seq"}
SELF_CHECK_FIELDS = {"selfCheck", "accepted", "reasonCodes", "probe", "arm", "taskId", "runId",
                     "seq"}
PROBE = re.compile(r"^(ok|failed|isolation-unavailable|denied: [^\s]{1,128})$")


class RecordRefused(Exception):
    """A decision this recorder will not write. The hook ends the episode (harness fault)."""


def decisions_path(run_dir, run_id):
    """Where one trial's decisions live."""
    return os.path.join(run_dir, DECISIONS_DIR, "%s.jsonl" % run_id)


def _codes(value):
    if not isinstance(value, list) or not all(isinstance(c, str) and CODE.match(c) for c in value):
        raise RecordRefused("REASON_CODES_INVALID")
    return list(value)


def record_line(entry):
    """The closed, codes-only record for one hook decision entry; refuses anything else."""
    if not isinstance(entry, dict):
        raise RecordRefused("ENTRY_NOT_OBJECT")
    arm = entry.get("arm")
    base = {"taskId": entry.get("taskId"), "runId": entry.get("runId")}
    if not all(isinstance(v, str) and NAME.match(v) for v in base.values()):
        raise RecordRefused("TRIAL_UNNAMED")
    seq = entry.get("seq")
    if type(seq) is not int or seq < 1:
        raise RecordRefused("SEQ_INVALID")
    if type(entry.get("accepted")) is not bool:
        raise RecordRefused("ACCEPTED_INVALID")
    if arm == "gate-before-done":
        if set(entry) != GATE_FIELDS or entry["verdict"] not in VERDICTS:
            raise RecordRefused("GATE_ENTRY_INVALID")
        if entry["accepted"] and entry["verdict"] != "verified":
            raise RecordRefused("GATE_ENTRY_INVALID")
        return {"schema": GATE_CHECK_SCHEMA, "apiVersion": GATE_API_VERSION, **base,
                "verdict": entry["verdict"], "accepted": entry["accepted"],
                "reasonCodes": _codes(entry["reasonCodes"]), "arm": arm, "seq": seq}
    if arm in ("self-check", "self-check-rules"):
        keys = set(entry)
        if not keys <= SELF_CHECK_FIELDS or not (SELF_CHECK_FIELDS - {"probe"}) <= keys:
            raise RecordRefused("SELF_CHECK_ENTRY_INVALID")
        if entry["selfCheck"] not in SELF_CHECKS:
            raise RecordRefused("SELF_CHECK_ENTRY_INVALID")
        out = {"schema": SELF_CHECK_SCHEMA, **base, "arm": arm, "seq": seq,
               "selfCheck": entry["selfCheck"], "accepted": entry["accepted"],
               "reasonCodes": _codes(entry["reasonCodes"])}
        if "probe" in entry:
            if not (isinstance(entry["probe"], str) and PROBE.match(entry["probe"])):
                raise RecordRefused("PROBE_STATUS_INVALID")
            out["probe"] = entry["probe"]
        return out
    raise RecordRefused("ARM_NOT_CHECKING")


class DecisionRecorder:
    """The run's recorder for one trial: ``recorder(entry)`` persists one decision or raises."""

    def __init__(self, run_dir, task_id, run_id):
        if not (isinstance(run_dir, str) and os.path.isabs(run_dir)):
            raise RecordRefused("RUN_DIR_NOT_ABSOLUTE")
        if os.path.islink(run_dir) or not os.path.isdir(run_dir):
            raise RecordRefused("RUN_DIR_INVALID")
        for v in (task_id, run_id):
            if not (isinstance(v, str) and NAME.match(v)):
                raise RecordRefused("TRIAL_UNNAMED")
        self.run_dir = run_dir
        self.task_id = task_id
        self.run_id = run_id
        self.path = decisions_path(run_dir, run_id)
        self.written = 0

    def __call__(self, entry):
        line = record_line(entry)
        if line["taskId"] != self.task_id or line["runId"] != self.run_id:
            raise RecordRefused("TRIAL_MISMATCH")
        # One episode per trial: decisions arrive in order, starting at 1.
        if line["seq"] != self.written + 1:
            raise RecordRefused("SEQ_OUT_OF_ORDER")
        folder = os.path.dirname(self.path)
        if os.path.islink(folder):
            raise RecordRefused("DECISIONS_DIR_INVALID")
        os.makedirs(folder, exist_ok=True)
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
        if self.written == 0:
            # The trial's first decision creates the file: a file left by another episode of
            # the same run id is refused, never appended to.
            flags |= os.O_EXCL
        data = (json.dumps(line, sort_keys=True) + "\n").encode("utf-8")
        try:
            fd = os.open(self.path, flags, 0o644)
        except FileExistsError as exc:
            raise RecordRefused("DECISIONS_EXIST") from exc
        try:
            if os.write(fd, data) != len(data):
                raise RecordRefused("SHORT_WRITE")
            os.fsync(fd)
        finally:
            os.close(fd)
        self.written += 1
