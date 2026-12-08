"""Socket-free regression of the gated DONE decision at the Impress close deadline (#1128 N3).

Every desktop call goes through the real fleet provider's ``desktop_call`` with a fake HTTP
client, so the save-prompt request is expanded exactly as on the fleet. Three kinds of probe
answer the expanded request:

* a canned answer (an exit code and output, as OSWorld's ``/execute`` returns them);
* a probe call that fails (round 2, B1): the provider raising, no answer, an HTTP error, an
  answer that is not the ``/execute`` shape;
* the committed ``SAVE_PROMPT_SCRIPT`` itself (round 2, B2), run by this Python in a child
  process against a fake ``pyatspi`` accessibility tree, its exit code and stdout returned as
  ``/execute`` would return them.

Only a confirmed prompt may refute the DONE. Every other close timeout must stay the harness
fault ``StateNotCaptured`` (cause ``CLOSE_TIMEOUT``), with no gate call, no profile read and no
decision recorded.

Run with ``python3 -B test/benchmark/osworld_close_outcome_check.py``; the vitest suite
test/benchmark/osworld-profile-capture.test.ts runs it in CI.
"""

import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
_STUB = TemporaryDirectory()
_stub = Path(_STUB.name)
(_stub / "desktop_env/providers").mkdir(parents=True)
(_stub / "desktop_env/__init__.py").write_text("")
(_stub / "desktop_env/providers/__init__.py").write_text("")
(_stub / "desktop_env/providers/base.py").write_text(
    "from abc import ABC\n"
    "class Provider(ABC):\n"
    "    def __init__(self, region=None):\n"
    "        self.region = region\n"
    "class VMManager(ABC):\n"
    "    pass\n")
sys.path[:0] = [str(ROOT / "src/osworld-route"), str(ROOT / "src/gate-hooks/osworld"),
                str(ROOT / "src/benchmark/upstream/fleet"), str(_stub)]
import myco_done_gate as hook  # noqa: E402
import myco_fleet_provider as fleet  # noqa: E402
import myco_profile_capture as capture  # noqa: E402
import myco_run_record as record  # noqa: E402

IMAGE = "myco-osworld-desktop@sha256:" + "a" * 64
PROBE = ["myco-impress-save-prompt"]
EXPANDED = ["/usr/bin/timeout", "3s", "/usr/bin/python3", "-c"]

# A stand-in for pyatspi with the calls the probe makes: Registry.getDesktop(0), and on each
# node getRole(), getState().contains(), .name and iteration over its children. The tree is
# read from the JSON file named by MYCO_FAKE_ATSPI_TREE: a list of applications, each node
# {"role", "name", "states", "children"}. "import-fails" and "registry-fails" model a guest
# without the bindings and an accessibility bus that does not answer.
FAKE_PYATSPI = r'''
import json, os

with open(os.environ["MYCO_FAKE_ATSPI_TREE"], encoding="utf-8") as _f:
    _SPEC = json.load(_f)
if _SPEC == "import-fails":
    raise ImportError("No module named 'gi'")

ROLE_APPLICATION = "application"
ROLE_FRAME = "frame"
ROLE_DIALOG = "dialog"
ROLE_ALERT = "alert"
ROLE_PANEL = "panel"
ROLE_PUSH_BUTTON = "push button"
STATE_SHOWING = "showing"
STATE_MODAL = "modal"


class _States:
    def __init__(self, names):
        self._names = frozenset(names)

    def contains(self, state):
        return state in self._names


class _Node:
    def __init__(self, spec):
        self.name = spec.get("name", "")
        self._role = spec.get("role", ROLE_PANEL)
        self._states = spec.get("states", [])
        self._children = [_Node(child) for child in spec.get("children", [])]

    def getRole(self):
        return self._role

    def getState(self):
        return _States(self._states)

    def __iter__(self):
        return iter(self._children)


class _Registry:
    def getDesktop(self, index):
        if index != 0 or _SPEC == "registry-fails":
            raise RuntimeError("accessibility bus not available")
        return _Node({"role": "desktop frame", "children": _SPEC})


Registry = _Registry()
'''


def button(name, showing=True):
    return {"role": "push button", "name": name, "states": ["showing"] if showing else []}


def nest(node, levels):
    """``node`` wrapped in ``levels`` panels."""
    for _ in range(levels):
        node = {"role": "panel", "states": ["showing"], "children": [node]}
    return node


SAVE_BUTTONS = [button("_Save"), button("Don’t Save"), button("_Cancel"),
                button("_Help", showing=False)]


def prompt(buttons=None, states=("modal", "showing"), role="dialog", levels=2):
    return {"role": role, "name": "Save Document?", "states": list(states),
            "children": [nest(b, levels) for b in (SAVE_BUTTONS if buttons is None else buttons)]}


def impress(name="Untitled 1 - LibreOffice Impress"):
    return {"role": "frame", "name": name, "states": ["showing"]}


def office(*windows, name="soffice"):
    return {"role": "application", "name": name, "children": list(windows)}


# The one tree the probe must call a save prompt, and its variants on each guarded property.
POSITIVE = [office(impress(), prompt())]
AMBIGUOUS = {
    "two-impress-frames": [office(impress(), impress("Untitled 2 - LibreOffice Impress"),
                                  prompt())],
    "impress-and-writer-frames": [office(impress(), impress("Untitled 2 - LibreOffice Writer"),
                                         prompt())],
    "writer-frame": [office(impress("Untitled 1 - LibreOffice Writer"), prompt())],
    "start-center-only": [office(impress("LibreOffice"), prompt())],
    "no-frame": [office(prompt())],
    "other-application": [office(impress(), prompt(), name="gedit")],
    "dialog-not-modal": [office(impress(), prompt(states=("showing",)))],
    "dialog-not-showing": [office(impress(), prompt(states=("modal",)))],
    "panel-not-dialog": [office(impress(), prompt(role="panel"))],
    "extra-showing-button": [office(impress(), prompt(SAVE_BUTTONS + [button("Save _As")]))],
    "missing-button": [office(impress(), prompt(SAVE_BUTTONS[1:]))],
    "hidden-button": [office(impress(), prompt([button("_Save", showing=False)]
                                               + SAVE_BUTTONS[1:]))],
    "other-buttons": [office(impress(), prompt([button("_Yes"), button("_No"),
                                                button("_Cancel")]))],
    "buttons-too-deep": [office(impress(), prompt(levels=6))],
    "prompt-under-frame-only": [office(dict(impress(), children=[prompt()]))],
    "no-application": [],
    "import-fails": "import-fails",
    "registry-fails": "registry-fails",
}


def tree_probe(tree):
    """Run the expanded probe command's script here, against ``tree`` as fake pyatspi."""

    def probe(script):
        with TemporaryDirectory() as fake:
            Path(fake, "pyatspi.py").write_text(FAKE_PYATSPI)
            spec = Path(fake, "tree.json")
            spec.write_text(json.dumps(tree))
            done = subprocess.run(
                [sys.executable, "-c", script], capture_output=True, text=True, timeout=60,
                env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "PYTHONPATH": fake,
                     "MYCO_FAKE_ATSPI_TREE": str(spec)})
        return 200, json.dumps({"status": "success", "output": done.stdout,
                                "error": done.stderr, "returncode": done.returncode}).encode()

    return probe


def answered(code, output):
    return lambda script: (200, json.dumps({"status": "success", "output": output,
                                            "error": "", "returncode": code}).encode())


def raises(exc):
    def probe(script):
        raise exc

    return probe


# Probe calls that fail: none of them is evidence of a save prompt (round 2, B1).
FAILED_PROBES = {
    "provider-raises": (raises(OSError("connection reset")), "SERVER_UNREACHABLE"),
    "provider-times-out": (raises(TimeoutError("timed out")), "SERVER_UNREACHABLE"),
    "no-answer": (lambda script: (0, b""), "SERVER_UNREACHABLE"),
    "http-500": (lambda script: (500, b'{"returncode": 0, "output": "IMPRESS_SAVE_PROMPT\\n"}'),
                 "SERVER_ANSWER_INVALID"),
    "invalid-json": (lambda script: (200, b"IMPRESS_SAVE_PROMPT"), "SERVER_ANSWER_INVALID"),
    "not-utf8": (lambda script: (200, b"\xff\xfe"), "SERVER_ANSWER_INVALID"),
    "returncode-missing": (lambda script: (200, b'{"output": "IMPRESS_SAVE_PROMPT\\n"}'),
                           "SERVER_ANSWER_INVALID"),
    "returncode-not-int": (lambda script: (200, b'{"returncode": "0", '
                                                b'"output": "IMPRESS_SAVE_PROMPT\\n"}'),
                           "SERVER_ANSWER_INVALID"),
    "output-not-string": (lambda script: (200, b'{"returncode": 0, "output": null}'),
                          "SERVER_ANSWER_INVALID"),
    "answer-not-a-pair": (lambda script: [200, b"{}"], "SERVER_ANSWER_INVALID"),
}
# Probes that answer, but not with a confirmed prompt.
AMBIGUOUS_ANSWERS = {
    "empty": answered(0, ""),
    "timeout-exit-with-marker": answered(124, "IMPRESS_SAVE_PROMPT\n"),
    "error-exit-with-marker": answered(1, "IMPRESS_SAVE_PROMPT\n"),
    "unrecognized": answered(0, "unrecognized\n"),
    "marker-plus-more": answered(0, "IMPRESS_SAVE_PROMPT\nIMPRESS_SAVE_PROMPT\n"),
}


class CloseOutcome(unittest.TestCase):
    def check_done(self, probe):
        """One gated DONE whose close times out, the probe answered by ``probe(script)``.

        Returns ``(outcome, decision)``: outcome is ``("actions", actions)`` or the raised
        exception's type, its cause and its cause's cause (``None`` when there is none).
        """
        with TemporaryDirectory() as root:
            calls = []
            sent = []
            now = 0

            def sleep(seconds):
                nonlocal now
                now += seconds

            def http(method, url, body, timeout):
                sent.append(body)
                self.assertEqual(method, "POST")
                self.assertEqual(timeout, fleet.DESKTOP_CALL_TIMEOUT_S)
                if url == "http://127.0.0.1:5001/setup/close_window":
                    return 200, b"ok"
                self.assertEqual(url, "http://127.0.0.1:5001/execute")
                if body["command"] == ["ps", "-C", "soffice.bin", "-o", "state=,nlwp="]:
                    return 200, json.dumps({"returncode": 0, "output": "S 1\n", "error": ""}).encode()
                # The probe, as the provider expands it: a bounded run of the committed script.
                self.assertEqual(body, {"command": EXPANDED + [fleet.SAVE_PROMPT_SCRIPT],
                                        "shell": False})
                return probe(body["command"][4])

            provider = fleet.MycoFleetProvider(http=http)
            provider.ports = (5001, 9222, 8006, 8080)

            def desktop_call(vm, route, body):
                calls.append((route, body))
                return provider.desktop_call(vm, route, body)

            read = Mock(side_effect=AssertionError("profile read after timeout"))
            gate = Mock()
            trial = capture.ProfileCapture(read, IMAGE, desktop_call, "task", "run", root)
            recorder = record.DecisionRecorder(root, "task", "run")
            agent = SimpleNamespace(predict=lambda *args: ("claim", ["DONE"]))
            wrapped = hook.DoneGate(agent, "gate-before-done", gate, "task", "run",
                                    recorder=recorder, capture=trial)
            close = capture.close_libreoffice
            with patch.object(capture, "close_libreoffice",
                              lambda base: close(base, sleep=sleep, clock=lambda: now)):
                try:
                    _, actions = wrapped.predict("instruction")
                    outcome = ("actions", actions)
                except hook.StateNotCaptured as exc:
                    cause = exc.__cause__
                    outcome = (type(exc).__name__, str(cause),
                               None if cause.__cause__ is None else str(cause.__cause__))
            gate.check.assert_not_called()
            read.assert_not_called()
            self.assertEqual(now, capture.CLOSE_TIMEOUT_S)
            # The probe is asked once, last, after the deadline; nothing is reopened.
            self.assertEqual(calls[-1], ("/execute", {"command": PROBE, "shell": False}))
            self.assertEqual([c for c in calls if c[1].get("command") == PROBE], [calls[-1]])
            self.assertNotIn("/setup/launch", [route for route, _ in calls])
            self.assertEqual(len(sent), len(calls))
            path = Path(record.decisions_path(root, "run"))
            decision = json.loads(path.read_text()) if path.exists() else None
            return outcome, decision

    def assert_harness_fault(self, probe, inner=None):
        self.assertEqual(self.check_done(probe),
                         (("StateNotCaptured", "CLOSE_TIMEOUT", inner), None))

    def assert_refuted(self, probe):
        outcome, decision = self.check_done(probe)
        self.assertEqual(outcome, ("actions", ["WAIT"]))
        self.assertEqual(decision["verdict"], "refuted")
        self.assertIs(decision["accepted"], False)
        self.assertEqual(decision["reasonCodes"], ["IMPRESS_UNSAVED_CLOSE_TIMEOUT"])

    def test_unsaved_impress_close_refutes_done(self):
        self.assert_refuted(answered(0, "IMPRESS_SAVE_PROMPT\n"))

    def test_other_close_timeouts_are_harness_faults(self):
        for name, probe in AMBIGUOUS_ANSWERS.items():
            with self.subTest(probe=name):
                self.assert_harness_fault(probe)

    def test_failed_probe_is_close_timeout_harness_fault(self):
        for name, (probe, inner) in FAILED_PROBES.items():
            with self.subTest(probe=name):
                self.assert_harness_fault(probe, inner)

    def test_embedded_probe_confirms_single_impress_save_prompt(self):
        self.assert_refuted(tree_probe(POSITIVE))
        # The same prompt as a GTK alert, its buttons six levels down: still the prompt.
        self.assert_refuted(tree_probe([office(impress(), prompt(role="alert", levels=5))]))
        # Other applications and other LibreOffice dialogs around it do not hide it.
        self.assert_refuted(tree_probe([
            office(name="gedit"),
            office(impress(), prompt([button("_OK")]), prompt(), name="soffice.bin")]))

    def test_embedded_probe_answers_ambiguous_trees_cleanly(self):
        # Not vacuous: on every ambiguous tree but the two broken buses, the committed script
        # runs to the end and prints nothing; it does not fail its way to a harness fault.
        for name, tree in AMBIGUOUS.items():
            with self.subTest(tree=name):
                _, raw = tree_probe(tree)(fleet.SAVE_PROMPT_SCRIPT)
                reply = json.loads(raw)
                if name in ("import-fails", "registry-fails"):
                    self.assertEqual((reply["returncode"], reply["output"]), (1, ""))
                else:
                    self.assertEqual((reply["returncode"], reply["output"], reply["error"]),
                                     (0, "", ""))

    def test_embedded_probe_ambiguous_trees_are_harness_faults(self):
        for name, tree in AMBIGUOUS.items():
            with self.subTest(tree=name):
                self.assert_harness_fault(tree_probe(tree))


if __name__ == "__main__":
    unittest.main()
