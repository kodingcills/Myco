"""Exercise the probe with a fake DesktopEnv and the real shared setup helpers."""

import ast
from contextlib import redirect_stderr, redirect_stdout
from functools import partial
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
PROBE_PATH = Path(sys.argv.pop(1)).resolve()
spec = importlib.util.spec_from_file_location("setup_probe", PROBE_PATH)
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)
sys.path[:0] = [str(ROOT / "src/osworld-route"), str(ROOT / "src/benchmark/upstream")]
import hf_asset_pin as hf
import myco_impress_setup as setup
import myco_profile_capture as capture

IMAGE = "registry.invalid/fleet@sha256:" + "1" * 64
RUNTIME_DIGEST = "sha256:" + "2" * 64
COMMIT = "a" * 40
MYCO_COMMIT = "b" * 40
ACTIVE = 's:active="true" s:showing="true" s:visible="true"'
PRIVATE = "private-profile-sentinel"


class FakeDesktop:
    def __init__(self, failure, interrupt):
        self.failure = failure
        self.interrupt = interrupt
        self.provider = self.controller = self
        self.image_digest = RUNTIME_DIGEST
        self.path_to_vm = IMAGE
        self.running = False
        self.closes = 0
        self.observations = 0
        self.events = []

    def reset(self, task_config):
        self.events.append("reset")
        assert task_config == {"id": probe.TASK_ID, "asset": hf.PINNED_PREFIX + "fixture.odp"}
        if self.interrupt is not None:
            try:
                signal.raise_signal(self.interrupt)
            except Exception:
                self.events.append("swallowed signal exception")
        self.running = True

    def get_accessibility_tree(self):
        self.events.append("AX")
        self.observations += 1
        assert self.running
        pane = self.failure == "setup visible" or (self.failure == "pane visible" and self.observations == 3)
        slides = '<panel name="Slides View"/>' if pane else ""
        return f'''<desktop-frame xmlns:s="{setup.STATE[1:-1]}">
          <application name="soffice"><frame name="Fake - LibreOffice Impress" {ACTIVE}>
            <document-presentation {ACTIVE}/>{slides}
          </frame></application></desktop-frame>'''

    def desktop_call(self, path, route, body):
        assert path == IMAGE
        if route == "/setup/close_window":
            assert body == capture.CLOSE_REQUEST and self.running
            self.events.append("close Impress")
            self.closes += 1
            if self.closes == 2 and self.failure == "extra close failed":
                return 500, b""
            self.running = False
            return 200, b""
        if route == "/setup/launch":
            assert body == {"command": ["libreoffice", "--impress"], "shell": False} and not self.running
            self.events.append("reopen Impress")
            self.running = True
            return 200, b""
        assert route == "/execute" and body["shell"] is False
        command = body["command"]
        if command == ["ps", "-C", "soffice.bin", "-o", "state=,nlwp="]:
            if not self.running and self.failure == "gone before extra close" and self.closes == 1:
                self.events.append("no process to close")
                return 200, b'{"returncode": 1, "output": "", "error": ""}'
            output = "S 4\n" if self.running else "Z 1\n"
        else:
            assert command == ["wmctrl", "-l"] and self.running
            output = "0x1 0 host Fake - LibreOffice Impress\n"
        return 200, json.dumps({"returncode": 0, "output": output, "error": ""}).encode()

    def execute_python_command(self, command):
        assert command == "pyautogui.press('esc')" and self.running
        self.events.append("escape")
        return {"returncode": 0, "error": ""}

    def read_guest_file(self, path, guest_path, limit):
        assert (path, guest_path, limit) == (IMAGE, capture.GUEST_PROFILE, capture.PROFILE_LIMIT)
        self.events.append("read XCU" if self.running else "read XCU after close")
        value = "false"
        parent_write = ""
        if self.failure == "gone before extra close" and self.events.count("read XCU") == 2:
            self.running = False
        if self.closes == 2:
            assert not self.running
            if self.failure == "read failed":
                raise RuntimeError(PRIVATE)
            if self.failure == "entry removed":
                value = None
            if self.failure == "entry changed":
                value = "true"
            if self.failure == "private value":
                value = PRIVATE
            if self.failure == "parent node writes pane":
                parent = setup.PANE_PATH.rsplit("/", 1)[0]
                parent_write = f"""<item oor:path="{parent}">
                  <node oor:name="Visible" oor:op="fuse">
                    <prop oor:name="ImpressView" oor:op="fuse"><value>true</value></prop>
                  </node>
                </item>"""
        target = f'<prop oor:name="ImpressView" oor:op="fuse"><value>{value}</value></prop>' if value else ""
        sibling = f'<prop oor:name="Other" oor:op="fuse"><value>{PRIVATE}</value></prop>'
        return "present", f'''<oor:items xmlns:oor="{setup.OOR[1:-1]}">
          <item oor:path="/org.openoffice.Other/Property">{sibling}</item>
          <item oor:path="{setup.PANE_PATH}">{target}{sibling}</item>
          {parent_write}
        </oor:items>'''.encode()

    def close(self):
        self.events.append("close env")
        if self.failure == "cleanup failed":
            raise RuntimeError(PRIVATE)


class SetupProbeTest(unittest.TestCase):
    def setUp(self):
        fixture = TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        root = Path(fixture.name)
        self.myco = root / "myco"
        self.osworld = root / "osworld"
        self.out = root / "report.json"
        assets = self.myco / "src/benchmark/upstream"
        prereg = self.myco / "docs/benchmark/upstream"
        assets.mkdir(parents=True)
        prereg.mkdir(parents=True)
        self.pins = {}
        for rel in probe.PATCHED_FILES:
            patched = self.osworld / rel
            patched.parent.mkdir(parents=True, exist_ok=True)
            patched.write_text(rel, encoding="utf-8")
            self.pins[rel] = hashlib.sha256(rel.encode()).hexdigest()
        (assets / "osworld-import-surface.json").write_text(json.dumps(self.pins), encoding="utf-8")
        (prereg / "r1-public-prereg-v3.json").write_text(json.dumps({"harness": {"commit": COMMIT}}), encoding="utf-8")
        task = self.osworld / "evaluation_examples/examples/libreoffice_impress" / (probe.TASK_ID + ".json")
        task.parent.mkdir(parents=True)
        task.write_text(json.dumps({"id": probe.TASK_ID, "asset": hf.MOVING_PREFIX + "fixture.odp"}), encoding="utf-8")
        old_cwd = Path.cwd()
        os.chdir(self.osworld)
        self.addCleanup(os.chdir, old_cwd)

    def run_scenario(self, failure=None, *, extra_close_result=True, interrupt=None, extra_env=None):
        desktop = FakeDesktop(failure, interrupt)
        created = []

        class Session:
            def request(self, *_args):
                raise AssertionError("no network in the fake")

            send = request

        def create_env(**kwargs):
            self.assertEqual(os.environ["MYCO_FLEET_IMAGE"], IMAGE)
            self.assertNotIn("MYCO_FLEET_DESKTOP_LEDGER", os.environ)
            self.assertTrue(Session.request.myco_hf_guard)
            self.assertEqual(kwargs, {
                "path_to_vm": None, "action_space": "claude_computer_use", "provider_name": "myco-fleet",
                "region": "us-east-1", "snapshot_name": "init_state", "screen_size": (1920, 1080),
                "headless": True, "os_type": "Ubuntu", "require_a11y_tree": False, "enable_proxy": False,
                "client_password": "",
                # #1177 (v6): the recording updater off, explicitly, never the environment default.
                "recording_update": "off",
            })
            created.append(kwargs)
            return desktop

        desktop_module = ModuleType("desktop_env.desktop_env")
        desktop_module.DesktopEnv = create_env
        requests = ModuleType("requests")
        requests.sessions = SimpleNamespace(Session=Session)
        modules = {"desktop_env": ModuleType("desktop_env"), "desktop_env.desktop_env": desktop_module, "requests": requests}
        prepare_fast = partial(setup.prepare_slide_pane, sleep=lambda _: None)
        close_fast = partial(capture.close_libreoffice, sleep=lambda _: None)

        def extra_close(base):
            closed = close_fast(base)
            return extra_close_result if closed is True else closed

        with (patch.object(probe, "MYCO", self.myco), patch.object(sys, "path", sys.path.copy()),
              patch.dict(sys.modules, modules),
              patch.dict(os.environ, {"MYCO_FLEET_DESKTOP_LEDGER": PRIVATE, **(extra_env or {})}),
              patch.object(probe, "checkout_commit", side_effect=[MYCO_COMMIT, COMMIT]),
              patch.object(setup, "prepare_slide_pane", prepare_fast),
              patch.object(setup, "close_libreoffice", close_fast),
              patch.object(capture, "close_libreoffice", extra_close), redirect_stdout(io.StringIO()) as stdout):
            code = probe.main(["--image", IMAGE, "--out", str(self.out)])
        raw = self.out.read_text(encoding="utf-8")
        self.assertNotIn(PRIVATE, raw + stdout.getvalue())
        if desktop.events:
            self.assertEqual(desktop.events.count("close env"), 1)
            self.assertEqual(desktop.events[-1], "close env")
        self.created = created
        return code, json.loads(raw), desktop.events

    def test_pass_when_entry_persists(self):
        code, report, events = self.run_scenario()
        self.assertEqual((code, report["verdict"], report["reasonCodes"]), (0, "PASS", []))
        self.assertEqual(report["recordingUpdate"], "off")
        self.assertEqual(len(self.created), 1)
        self.assertEqual(report["paneState"], "hidden")
        self.assertEqual(report["schema"], "myco.r1-setup-probe.v1")
        self.assertEqual(report["taskId"], probe.TASK_ID)
        self.assertEqual(report["imageRef"], IMAGE)
        self.assertEqual(report["runtimeImageDigest"], RUNTIME_DIGEST)
        self.assertIsNone(report["setupStage"])
        self.assertEqual(report["patchedFileSha256"], self.pins)
        self.assertEqual((report["osworldCommit"], report["mycoCommit"]), (COMMIT, MYCO_COMMIT))
        self.assertTrue(report["startedAt"].endswith("Z") and report["finishedAt"].endswith("Z"))
        self.assertTrue(all(s["ok"] and s["durationMs"] >= 0 and s["errorCode"] is None for s in report["steps"]))
        self.assertEqual(events, ["reset", "AX", "close Impress", "reopen Impress", "escape", "AX", "read XCU",
                                  "AX", "read XCU", "close Impress", "read XCU after close", "close env"])
        for key in ("xcuBeforeClose", "xcuAfterClose"):
            evidence = report[key]
            self.assertEqual(evidence["value"], "false")
            self.assertTrue(evidence["explicitHidden"])
            item = ET.fromstring(evidence["itemXml"])
            self.assertEqual(item.attrib, {setup.OOR + "path": setup.PANE_PATH})
            self.assertEqual(len(item), 1)
            self.assertEqual(item[0].get(setup.OOR + "name"), "ImpressView")

    def test_recording_update_off_in_environment_is_accepted(self):
        code, report, _ = self.run_scenario(extra_env={"OSWORLD_RECORDING_UPDATE": "off"})
        self.assertEqual((code, report["verdict"], report["recordingUpdate"]), (0, "PASS", "off"))

    def test_conflicting_recording_update_refused_before_desktop(self):
        for mode in ("auto", "check", ""):
            with self.subTest(mode=mode):
                self.out.unlink(missing_ok=True)
                code, report, _ = self.run_scenario(extra_env={"OSWORLD_RECORDING_UPDATE": mode})
                self.assertEqual((code, report["verdict"], report["reasonCodes"]),
                                 (1, "FAIL", ["RECORDING_UPDATE_MISMATCH"]))
                self.assertEqual(self.created, [])
                self.assertIsNone(report["runtimeImageDigest"])

    def test_extra_close_requires_true(self):
        for result in (False, None):
            with self.subTest(result=result):
                code, report, events = self.run_scenario(extra_close_result=result)
                self.out.unlink()
                self.assertEqual((code, report["verdict"], report["reasonCodes"]),
                                 (1, "FAIL", ["EXTRA_CLOSE_NOT_CONFIRMED"]))
                self.assertEqual(events[-2:], ["close Impress", "close env"])
                self.assertIsNone(report["xcuAfterClose"])

    def test_already_gone_does_not_confirm_extra_close(self):
        code, report, events = self.run_scenario("gone before extra close")
        self.assertEqual((code, report["verdict"], report["reasonCodes"]),
                         (1, "FAIL", ["EXTRA_CLOSE_NOT_CONFIRMED"]))
        self.assertEqual(events[-3:], ["read XCU", "no process to close", "close env"])
        self.assertTrue(report["xcuBeforeClose"]["explicitHidden"])
        self.assertIsNone(report["xcuAfterClose"])

    def test_parent_node_write_invalidates_explicit_hidden_after_close(self):
        code, report, _ = self.run_scenario("parent node writes pane")
        self.assertEqual((code, report["verdict"], report["reasonCodes"]),
                         (1, "FAIL", ["IMPRESS_VIEW_NOT_FALSE_AFTER_CLOSE"]))
        self.assertEqual(report["xcuAfterClose"]["value"], "false")
        self.assertFalse(report["xcuAfterClose"]["explicitHidden"])

    def test_after_close_verdict_obeys_setup_predicate(self):
        predicate = setup._explicit_hidden_profile
        with patch.object(setup, "_explicit_hidden_profile", side_effect=[True, True, False]) as check:
            code, report, _ = self.run_scenario()
        self.assertEqual(check.call_count, 3)
        self.assertTrue(predicate(check.call_args.args[0]))
        self.assertEqual((code, report["verdict"], report["reasonCodes"]),
                         (1, "FAIL", ["IMPRESS_VIEW_NOT_FALSE_AFTER_CLOSE"]))

    def test_swallowed_signal_forces_fail_after_successful_checks(self):
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            with self.subTest(sig=sig.name):
                code, report, events = self.run_scenario(interrupt=sig)
                self.out.unlink()
                self.assertIn("swallowed signal exception", events)
                self.assertTrue(all(step["ok"] for step in report["steps"]))
                self.assertTrue(report["xcuAfterClose"]["explicitHidden"])
                self.assertEqual((code, report["verdict"], report["reasonCodes"]),
                                 (1, "FAIL", ["PROBE_INTERRUPTED"]))

    def test_fail_when_entry_disappears_after_close(self):
        # Mutation check: copying xcuBeforeClose instead of reading again returns PASS here.
        code, report, _ = self.run_scenario("entry removed")
        self.assertEqual((code, report["verdict"]), (1, "FAIL"))
        self.assertEqual(report["reasonCodes"], ["IMPRESS_VIEW_NOT_FALSE_AFTER_CLOSE"])
        self.assertEqual(report["xcuBeforeClose"]["value"], "false")
        self.assertEqual(report["xcuAfterClose"]["status"], "missing_entry")
        self.assertIsNone(report["xcuAfterClose"]["itemXml"])

    def test_fail_when_entry_changes_after_close(self):
        code, report, _ = self.run_scenario("entry changed")
        self.assertEqual((code, report["verdict"], report["xcuAfterClose"]["value"]), (1, "FAIL", "true"))

    def test_unexpected_target_value_stays_out_of_report(self):
        code, report, _ = self.run_scenario("private value")
        self.assertEqual((code, report["xcuAfterClose"]["status"]), (1, "invalid_entry"))
        self.assertIsNone(report["xcuAfterClose"]["value"])

    def test_setup_invalid_stops_before_probe_checks(self):
        code, report, events = self.run_scenario("setup visible")
        self.assertEqual((code, report["verdict"], report["reasonCodes"]), (1, "SETUP_INVALID", ["SETUP_INVALID"]))
        self.assertEqual(report["setupStage"], "initial hidden pane")
        self.assertEqual(report["runtimeImageDigest"], RUNTIME_DIGEST)
        self.assertEqual(events, ["reset", "AX", "close env"])
        self.assertEqual([s["name"] for s in report["steps"][-2:]], ["prepare_slide_pane", "desktop_cleanup"])
        self.assertIsNone(report["paneState"])
        self.assertIsNone(report["xcuBeforeClose"])
        self.assertIsNone(report["xcuAfterClose"])

    def test_cleanup_on_other_failures(self):
        for failure, error, last_action in (
            ("pane visible", "PANE_NOT_HIDDEN", "AX"),
            ("extra close failed", "EXTRA_CLEAN_CLOSE_FAILED", "close Impress"),
            ("read failed", "XCU_AFTER_CLOSE_FAILED", "read XCU after close"),
            ("cleanup failed", "DESKTOP_CLEANUP_FAILED", "read XCU after close"),
        ):
            with self.subTest(failure=failure):
                code, report, events = self.run_scenario(failure)
                self.assertEqual((code, report["verdict"], report["reasonCodes"]), (1, "FAIL", [error]))
                self.assertEqual(events[-2:], [last_action, "close env"])
                self.out.unlink()

    def test_refuses_wrong_patch_before_boot(self):
        (self.osworld / probe.PATCHED_FILES[0]).write_text("changed", encoding="utf-8")
        code, report, events = self.run_scenario()
        self.assertEqual((code, report["reasonCodes"], events), (1, ["OSWORLD_PATCH_MISMATCH"], []))

    def test_existing_output_refused(self):
        self.out.write_text("keep", encoding="utf-8")
        with patch.object(probe, "run_probe") as run, redirect_stderr(io.StringIO()):
            self.assertEqual(probe.main(["--image", IMAGE, "--out", str(self.out)]), 2)
        run.assert_not_called()
        self.assertEqual(self.out.read_text(encoding="utf-8"), "keep")

    def test_model_arguments_refused(self):
        for option in ("--route", "--route-file", "--myco_model_route", "--claude", "--claude-path"):
            for extra in ([option, PRIVATE], [f"{option}={PRIVATE}"]):
                with self.subTest(option=option), redirect_stderr(io.StringIO()) as stderr:
                    with self.assertRaises(SystemExit) as exited:
                        probe.main(["--image", IMAGE, "--out", str(self.out), *extra])
                    self.assertEqual(exited.exception.code, 2)
                    self.assertNotIn(PRIVATE, stderr.getvalue())
                    self.assertFalse(self.out.exists())

    def test_static_import_boundary(self):
        source = ast.parse(PROBE_PATH.read_text(encoding="utf-8"))
        imported = set()
        for node in ast.walk(source):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                imported.add(node.module.split(".")[0])
        self.assertTrue({"desktop_env", "myco_impress_setup", "myco_profile_capture", "hf_asset_pin"} <= imported)
        self.assertFalse(imported & {"mm_agents", "myco_claude_code_agent", "myco_done_gate", "lib_run_single"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
