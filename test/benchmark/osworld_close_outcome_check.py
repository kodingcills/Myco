"""Socket-free regression of the gated DONE decision at the Impress close deadline."""

import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "src/osworld-route"), str(ROOT / "src/gate-hooks/osworld")]
import myco_done_gate as hook
import myco_profile_capture as capture
import myco_run_record as record


class CloseOutcome(unittest.TestCase):
    def check_done(self, probe):
        with TemporaryDirectory() as root:
            calls = []
            now = 0

            def sleep(seconds):
                nonlocal now
                now += seconds

            def desktop_call(vm, route, body):
                calls.append((route, body))
                if route == "/setup/close_window":
                    return 200, b"ok"
                if body["command"] == ["pgrep", "-x", "soffice.bin"]:
                    code, output = 0, "123\n"
                else:
                    self.assertEqual(body["command"], ["myco-impress-save-prompt"])
                    code, output = probe
                return 200, json.dumps({"returncode": code, "output": output}).encode()

            read = unittest.mock.Mock(side_effect=AssertionError("profile read after timeout"))
            gate = unittest.mock.Mock()
            trial = capture.ProfileCapture(read, "vm", desktop_call, "task", "run", root)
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
                    outcome = (type(exc).__name__, str(exc.__cause__))
            gate.check.assert_not_called()
            read.assert_not_called()
            self.assertEqual(now, capture.CLOSE_TIMEOUT_S)
            self.assertEqual(calls[-1][1]["command"], ["myco-impress-save-prompt"])
            path = Path(record.decisions_path(root, "run"))
            decision = json.loads(path.read_text()) if path.exists() else None
            return outcome, decision

    def test_unsaved_impress_close_refutes_done(self):
        outcome, decision = self.check_done((0, "IMPRESS_SAVE_PROMPT\n"))
        self.assertEqual(outcome, ("actions", ["WAIT"]))
        self.assertEqual(decision["verdict"], "refuted")
        self.assertIs(decision["accepted"], False)
        self.assertEqual(decision["reasonCodes"], ["IMPRESS_UNSAVED_CLOSE_TIMEOUT"])

    def test_other_close_timeouts_are_harness_faults(self):
        for probe in ((0, ""), (124, "IMPRESS_SAVE_PROMPT\n"), (0, "unrecognized\n")):
            with self.subTest(probe=probe):
                self.assertEqual(self.check_done(probe), (("StateNotCaptured", "CLOSE_TIMEOUT"),
                                                         None))


if __name__ == "__main__":
    unittest.main()
