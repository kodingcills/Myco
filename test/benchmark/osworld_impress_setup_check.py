"""Exercise the patched worker and task loop using a fake desktop and no model."""

import ast
import datetime
from functools import partial
import json
import logging
import os
from pathlib import Path
from queue import Queue
import random
import re
import shlex
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace

RUNNER, LOOP, ROUTE = map(Path, sys.argv[1:4])
sys.path.insert(0, str(ROUTE))
import myco_impress_setup as setup
from myco_profile_capture import GUEST_PROFILE, PROFILE_LIMIT

ARMS = ("no-gate", "gate-before-done", "self-check", "self-check-rules")
OTHER = "2cd43775-7085-45d8-89fa-9e35c0a915cf"
ACTIVE = 's:active="true" s:showing="true" s:visible="true"'
setup.close_libreoffice = partial(setup.close_libreoffice, sleep=lambda _: None)


def tree(pane="hidden"):
    slide = f'<document-presentation {ACTIVE}/>'
    panel = '<document-frame name="Slides View"/>' if pane == "visible" else ""
    extra = f'<frame name="Other - LibreOffice Impress" {ACTIVE}/>' if pane == "ambiguous" else ""
    return f'''<desktop-frame xmlns:s="https://accessibility.ubuntu.example.org/ns/state">
      <application name="soffice"><frame name="Untitled 1 - LibreOffice Impress" {ACTIVE}>
        {slide}{panel}</frame>{extra}</application></desktop-frame>'''


def profile(value):
    prop = (
        f'<prop oor:name="ImpressView" oor:op="fuse"><value>{value}</value></prop>'
        if value is not None else ""
    )
    return f'''<oor:items xmlns:oor="http://openoffice.org/2001/registry">
      <item oor:path="{setup.PANE_PATH}">{prop}</item></oor:items>'''.encode()


def load_function(file, name, globals_):
    source = ast.parse(file.read_text())
    function = next(node for node in source.body if isinstance(node, ast.FunctionDef) and node.name == name)
    exec(compile(ast.Module(body=[function], type_ignores=[]), str(file), "exec"), globals_)
    return globals_[name]


def scenario(arm, failure=None, task=setup.SLIDE_PANE_TASK):
    setup_calls, episode_calls, errors = [], [], []

    class Desktop:
        def __init__(self, **kwargs):
            self.provider = self.controller = self
            self.vm_ip = "fake"
            self.path_to_vm = "image"
            self.running = self.reopened = self.dismissed = False

        def reset(self, task_config):
            setup_calls.append("stock setup")
            assert task_config["id"] == task
            self.running = True

        def desktop_call(self, path, route, body):
            assert path == self.path_to_vm
            if route == "/setup/close_window":
                setup_calls.append("close")
                self.running = False
                return (500 if failure == "close" else 200), b""
            if route == "/setup/launch":
                setup_calls.append("reopen")
                self.running = self.reopened = True
                return (500 if failure == "reopen" else 200), b""
            assert route == "/execute"
            command = body["command"]
            if command[0] == "ps":
                assert command[-1] == "state=,nlwp="
                code, output = (0, "S 4\n") if self.running else (0, "Z 1\n")
            else:
                assert command == ["wmctrl", "-l"]
                code, output = 0, "0x1 0 host Untitled 1 - LibreOffice Impress\n"
            return 200, json.dumps(dict(returncode=code, output=output, error="")).encode()

        def get_accessibility_tree(self):
            setup_calls.append("reopened AX" if self.reopened else "initial AX")
            if self.reopened:
                assert self.dismissed
                if failure == "malformed AX":
                    return "<broken"
            elif failure == "initial visible":
                return tree("visible")
            if failure in ("visible", "ambiguous") and self.reopened:
                return tree(failure)
            return tree()

        def execute_python_command(self, command):
            setup_calls.append("escape")
            assert self.reopened and command == "pyautogui.press('esc')"
            self.dismissed = True
            return {"returncode": 1 if failure == "escape" else 0, "error": ""}

        def read_guest_file(self, path, guest_path, limit):
            setup_calls.append("raw profile")
            assert path == self.path_to_vm and guest_path == GUEST_PROFILE and limit == PROFILE_LIMIT
            if failure == "file missing":
                return "missing", None
            if failure == "malformed XML":
                return "present", b"<broken"
            if failure == "duplicate":
                entry = profile("false").split(b"<prop", 1)[1].split(b"</item>", 1)[0]
                return "present", profile("false").replace(b"</item>", b"<prop" + entry + b"</item>")
            if failure == "conflicting ancestor":
                extra = (
                    f'<item oor:path="{setup.PANE_PATH.rsplit("/", 1)[0]}"><node oor:name="Visible">'
                    '<prop oor:name="ImpressView"><value>true</value></prop></node></item>'
                )
                return "present", profile("false").replace(b"</oor:items>", extra.encode() + b"</oor:items>")
            values = {"missing value": None, "true": "true", "malformed value": "not-a-boolean"}
            return "present", profile(values.get(failure, "false"))

        def get_ip_address(self, _):
            return self.vm_ip

        def _get_obs(self):
            return {"screenshot": b"fake"}

        def start_recording(self):
            pass

        def end_recording(self, _):
            pass

        def step(self, action, _):
            return self._get_obs(), 0, True, {}

        def evaluate(self):
            episode_calls.append("evaluate")
            return 1

        def close(self):
            pass

    class Agent:
        @classmethod
        def from_route_file(cls, _):
            assert task != setup.SLIDE_PANE_TASK or setup_calls[-1] == "raw profile", setup_calls
            episode_calls.append("route construction")
            return cls()

        def reset(self, *args, **kwargs):
            episode_calls.append("agent reset")

        def predict(self, *_):
            episode_calls.append("agent predict")
            if arm == "gate-before-done":
                episode_calls.append("gate")
            return "", [{"action_type": "DONE"}]

        def close(self):
            pass

    def wrap(agent, chosen_arm, *args, **kwargs):
        assert chosen_arm == arm
        episode_calls.append("trial binding")
        return agent

    logger = logging.Logger("fake")
    logger.addHandler(logging.NullHandler())
    clock = SimpleNamespace(sleep=lambda _: None)
    loop = load_function(LOOP, "run_single_example", {
        "datetime": datetime, "json": json, "logger": logger, "os": os, "time": clock,
        "setup_logger": lambda *args: logger, "log_task_completion": lambda *args: None,
    })
    run = load_function(RUNNER, "run_env_tasks", {
        "DesktopEnv": Desktop, "MycoClaudeCodeAgent": Agent, "current_process": lambda: SimpleNamespace(name="test"),
        "MycoControllerHandle": lambda *args: None, "MycoGuestProfile": lambda *args: None,
        "MycoGuestDocument": lambda *args: None,  # #1191: the arm (b) document capture
        "SLIDE_PANE_TASK": setup.SLIDE_PANE_TASK, "myco_pin_hf_assets": lambda example: example,
        "prepare_slide_pane": lambda env, example: setup.prepare_slide_pane(env, example, sleep=clock.sleep),
        "myco_wrap_agent": wrap, "lib_run_single": SimpleNamespace(run_single_example=loop),
        "log_task_error": lambda example, error, *args: errors.append(error),
        "json": json, "logger": logger, "os": os, "random": random, "re": re, "shlex": shlex,
        "time": clock,
    })
    with TemporaryDirectory() as d:
        config = Path(d, "examples", "libreoffice_impress", task + ".json")
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({"id": task, "instruction": "restore the pane"}))
        args = SimpleNamespace(
            region="local", screen_width=1920, screen_height=1080, provider_name="myco-fleet",
            path_to_vm="image", action_space="claude_computer_use", headless=True,
            observation_type="screenshot", client_password="", test_config_base_dir=d,
            result_dir=d, model="model-free", myco_model_route="fake", myco_arm=arm,
            myco_gate_cmd=None, myco_run_prefix="test", max_steps=1, sleep_after_execution=0,
        )
        class ReadyTasks(Queue):
            def get(self, timeout=None):
                return super().get(block=False)

        tasks = ReadyTasks()
        tasks.put(("libreoffice_impress", task))
        scores = []
        run(tasks, args, scores)
        assert bool(list(Path(d).rglob("result.txt"))) == (failure is None)
    return setup_calls, episode_calls, errors, scores


for arm in ARMS:
    calls, episode, errors, scores = scenario(arm)
    assert calls == ["stock setup", "initial AX", "close", "reopen", "escape", "reopened AX", "raw profile"], calls
    assert episode[:4] == ["route construction", "trial binding", "agent reset", "agent predict"], episode
    assert not errors and scores == [1], (errors, scores)
    for failure in (
        "close", "reopen", "escape", "initial visible", "visible", "ambiguous", "malformed AX",
        "file missing", "missing value", "true", "malformed value", "malformed XML", "duplicate",
        "conflicting ancestor",
    ):
        calls, episode, errors, scores = scenario(arm, failure)
        assert len(errors) == 1 and errors[0].startswith("SETUP_INVALID: "), (arm, failure, errors)
        assert not episode and not scores, (arm, failure, episode, scores)
    calls, episode, errors, scores = scenario(arm, task=OTHER)
    assert calls == ["stock setup"] and not errors and scores == [1], (calls, errors, scores)

print("Four arms share setup; all rejection cases precede route and gate; unrelated task resets normally.")
