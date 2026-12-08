"""Record one episode of the arm (b) document capture and seed seal (#1191). FAKES ONLY.

Drives the REAL capture (src/osworld-route/myco_document_capture.py), built as the runner patch
builds it (``GuestDocument(read_guest_file, path_to_vm)``), through the REAL DONE gate hook's
``wrap_agent`` and ``DoneGate``, over a fake desktop: a guest folder on disk behind a fake
``read_guest_file`` with the fleet provider's answer shape. The gate the hook asks is a fake that
accepts; test/benchmark/osworld-document-capture.test.ts runs the REAL gate on the evidence this
writes. No container, VM, model or network.

Usage: python3 osworld_document_capture_check.py <case.json>. Prints one JSON report.
"""

import json
import os
import shutil
import stat
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(ROOT, "src", "gate-hooks", "osworld"))
sys.path.insert(0, os.path.join(ROOT, "src", "osworld-route"))
import myco_document_capture as capture  # noqa: E402
import myco_done_gate as hook  # noqa: E402

IMAGE = "myco-osworld-desktop@sha256:" + "a" * 64

with open(sys.argv[1], encoding="utf-8") as f:
    CASE = json.load(f)
GUEST = CASE["guest"]
EVIDENCE = CASE["evidence"]
TASK = CASE["taskId"]
RUN = CASE["runId"]

READS = []


def read_guest_file(path_to_vm, guest_path, limit):
    """The fleet provider's answer shape: ("present", bytes) | ("missing", None) | ...."""
    READS.append(guest_path)
    if path_to_vm != IMAGE:
        raise RuntimeError("wrong image")
    if CASE.get("readRaisesAfter") is not None and len(READS) > CASE["readRaisesAfter"]:
        raise RuntimeError("docker cp failed")
    host = GUEST + guest_path
    if not os.path.isfile(host):
        return "missing", None
    with open(host, "rb") as fh:
        data = fh.read()
    if len(data) > limit:
        return "unreadable", None
    return "present", data


class FakeGate:
    calls = 0

    def check(self, request):
        FakeGate.calls += 1
        return {"apiVersion": hook.GATE_API_VERSION, "verdict": "verified", "accepted": True,
                "reasonCodes": ["VERIFIED"]}


class FakeProfile:
    calls = []

    def bind(self, task_id, run_id, root):
        def run(entry):
            FakeProfile.calls.append(entry)
            return "present"
        return run


def evidence_files():
    out = []
    for base, _dirs, files in os.walk(EVIDENCE):
        for name in files:
            full = os.path.join(base, name)
            out.append(os.path.relpath(full, EVIDENCE))
    return sorted(out)


class Route:
    """A stand-in for the $0 route: on its turn it saves (or deletes) the agent's document."""

    myco_model_route = hook.MODEL_ROUTE

    def __init__(self):
        self.turns = []
        self.recorded = []

    def myco_bind_trial(self, task_id, run_id):
        return self.recorded.append

    def reset(self, *args, **kwargs):
        return None

    def predict(self, instruction, obs=None, *args, **kwargs):
        # What the evidence already holds when the agent first gets to act.
        self.turns.append({"evidence": evidence_files()})
        for guest_path, source in (CASE.get("save") or {}).items():
            os.makedirs(os.path.dirname(GUEST + guest_path), exist_ok=True)
            shutil.copyfile(source, GUEST + guest_path)
        for guest_path in CASE.get("delete") or []:
            os.unlink(GUEST + guest_path)
        return "done", [{"action_type": "DONE"}]


def main():
    agent = Route()
    report = {"raised": None}
    try:
        wrapped = hook.wrap_agent(
            agent, CASE.get("arm", "gate-before-done"),
            ["myco-gate", "--evidence-root", EVIDENCE] if CASE.get("arm", "gate-before-done")
            == "gate-before-done" else None,
            task_id=TASK, run_id=RUN, profile=FakeProfile(),
            document=capture.GuestDocument(read_guest_file, IMAGE),
            controller=hook.ControllerHandle(lambda *_: "127.0.0.1", IMAGE))
        if wrapped.gate is not None:
            wrapped.gate = FakeGate()
        report["boundDocument"] = isinstance(wrapped.capture, capture.DocumentCapture)
        wrapped.reset()
        _response, actions = wrapped.predict("do the task", {})
        report["actions"] = [a["action_type"] if isinstance(a, dict) else a for a in actions]
    except Exception as exc:  # noqa: BLE001 - the report names it
        report["raised"] = type(exc).__name__
        report["message"] = str(exc)
        cause = exc.__cause__
        report["cause"] = [type(cause).__name__, str(cause)] if cause is not None else None
    record = os.path.join(EVIDENCE, RUN, capture.RECORD_FILE)
    lines = []
    if os.path.exists(record):
        with open(record, encoding="utf-8") as fh:
            lines = [json.loads(line) for line in fh if line.strip()]
    modes = {}
    for rel in evidence_files():
        if rel.endswith(capture.RECORD_FILE):
            continue
        modes[rel] = stat.S_IMODE(os.stat(os.path.join(EVIDENCE, rel)).st_mode)
    report.update({
        "turns": agent.turns, "decisions": agent.recorded, "reads": READS,
        "gateCalls": FakeGate.calls, "profileCalls": len(FakeProfile.calls),
        "evidence": evidence_files(), "record": lines, "modes": modes,
    })
    print(json.dumps(report, sort_keys=True))


main()
