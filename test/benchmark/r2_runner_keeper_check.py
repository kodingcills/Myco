"""Run R2's patched OSWorld runner's task loop once against a fake DesktopEnv (#1308 item 7).

    python3 -I -B r2_runner_keeper_check.py RUNNER KEEPER_DIR WORK TASK_ID DIGEST

RUNNER is the runner file after R1's patch and R2's keeper patch (the TypeScript test builds it
from the committed fixture and patch). KEEPER_DIR holds the REAL keeper,
``myco_r2_scored.py``. WORK is an empty scratch directory. TASK_ID is the task the queue hands
the runner; ``slide-pane-task`` is the one the stubbed shared Impress setup prepares itself
(``prepare_slide_pane``), any other is set up by ``env.reset`` inside the task loop. DIGEST is
the registered task digest the runner gets (``--myco_r2_task_sha256``): ``file`` for the task
file's own SHA-256, anything else is passed as it is.

Everything OSWorld and the R1 route provide is a stub that records what happens, in order, in
``events``: ``pin`` (the HF asset pin), ``setup`` (the shared Impress setup), ``reset`` (the
task loop's reset), ``getter:<role>`` and ``evaluate``. The runner module itself is imported
from RUNNER unchanged and its ``run_env_tasks`` runs once. Prints JSON: the events, the task
errors the runner logged, and the keeper's manifest (null when none was written).

No network, no VM, no container, no model.
"""

import hashlib
import importlib.util
import json
import os
import sys
import types

RUNNER, KEEPER_DIR, WORK, TASK_ID, DIGEST = sys.argv[1:6]
SLIDE_PANE_TASK = "slide-pane-task"
DOMAIN = "multi_apps"

events = []
errors = []


def stub(name, **attrs):
    mod = types.ModuleType(name)
    for key, value in attrs.items():
        setattr(mod, key, value)
    sys.modules[name] = mod
    return mod


class Provider:
    def read_guest_file(self, *a, **k):
        return b""

    def desktop_call(self, *a, **k):
        return None

    def get_ip_address(self, *a, **k):
        return "127.0.0.1"


class Controller:
    def end_recording(self, *a, **k):
        return None


def command_getter(env, config):
    events.append("getter:result")
    return "scored output"


def rule_getter(env, config):
    events.append("getter:expected")
    return config.get("rules")


class DesktopEnv:
    """The fake environment: reset resolves the getters, evaluate calls them (as upstream's)."""

    def __init__(self, **kwargs):
        self.provider = Provider()
        self.controller = Controller()
        self.path_to_vm = "fake-vm"
        self.cache_dir = os.path.join(WORK, "cache")
        self.evaluator = None
        self.result_getter = None
        self.expected_getter = None

    def reset(self, task_config=None, **kwargs):
        events.append("reset")
        self.evaluator = task_config["evaluator"]
        self.result_getter = command_getter
        self.expected_getter = rule_getter

    def evaluate(self):
        events.append("evaluate")
        result = self.result_getter(self, self.evaluator["result"])
        expected = self.expected_getter(self, self.evaluator["expected"])
        return 1.0 if result and expected is not None else 0.0

    def close(self):
        events.append("close")


def run_single_example(agent, env, example, max_steps, instruction, args, result_dir, scores,
                       *, task_prepared=False):
    events.append("run_single_example")
    if not task_prepared:
        env.reset(task_config=example)
    scores.append(env.evaluate())


def pin_example(example):
    events.append("pin")
    return dict(example, pinned=True)


def prepare_slide_pane(env, example):
    events.append("setup")
    env.reset(task_config=example)


class Agent:
    @classmethod
    def from_route_file(cls, path):
        return cls()

    def close(self):
        return None


def wrap_agent(agent, *a, **k):
    return agent


def log_task_error(example, message, result_dir, args):
    errors.append(message)


class Handle:
    def __init__(self, *a, **k):
        pass


stub("dotenv", load_dotenv=lambda *a, **k: None)
stub("lib_run_single", run_single_example=run_single_example)
stub("lib_results_logger", log_task_error=log_task_error)
stub("desktop_env")
stub("desktop_env.desktop_env", DesktopEnv=DesktopEnv)
stub("myco_claude_code_agent", ClaudeCodeAgent=Agent)
stub("myco_done_gate", RUNNER_ARMS=("no-gate",), ControllerHandle=Handle, wrap_agent=wrap_agent)
stub("myco_profile_capture", GuestProfile=Handle)
stub("myco_document_capture", GuestDocument=Handle)
stub("myco_impress_setup", SLIDE_PANE_TASK=SLIDE_PANE_TASK, prepare_slide_pane=prepare_slide_pane)
stub("hf_asset_pin", install_fetch_guard=lambda: None, pin_example=pin_example)
sys.path.insert(0, KEEPER_DIR)

os.chdir(WORK)
os.makedirs("logs")
os.makedirs(os.path.join(WORK, "cache"))
examples = os.path.join("evaluation_examples", "examples", DOMAIN)
os.makedirs(examples)
task = {
    "id": TASK_ID,
    "instruction": "fake task",
    "config": [],
    "evaluator": {
        "func": "fake_metric",
        "result": {"type": "vm_command_line", "command": "echo scored"},
        "expected": {"type": "rule", "rules": {"expect": "scored output"}},
    },
}
task_bytes = json.dumps(task, indent=2).encode("utf-8")
with open(os.path.join(examples, TASK_ID + ".json"), "wb") as f:
    f.write(task_bytes)
registered = hashlib.sha256(task_bytes).hexdigest() if DIGEST == "file" else DIGEST
run_dir = os.path.join(WORK, "run")
os.makedirs(run_dir)
os.environ["MYCO_FLEET_RUN_STAMP"] = "5" * 64

sys.argv = [
    RUNNER, "--provider_name", "myco-fleet", "--model", "fake-model", "--myco_arm", "no-gate", "--myco_run_prefix", "r2",
    "--myco_model_route", os.path.join(WORK, "route.json"), "--result_dir",
    os.path.join(WORK, "results"), "--myco_r2_run_dir", run_dir, "--myco_r2_task_sha256",
    registered,
]
spec = importlib.util.spec_from_file_location("myco_r2_patched_runner", RUNNER)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class Queue:
    def __init__(self, items):
        self.items = list(items)

    def get(self, timeout=None):
        if not self.items:
            raise RuntimeError("empty")
        return self.items.pop(0)


scores = []
runner.run_env_tasks(Queue([(DOMAIN, TASK_ID)]), runner.args, scores)
manifest_path = os.path.join(run_dir, "osworld-scored", "manifest.json")
manifest = None
if os.path.exists(manifest_path):
    with open(manifest_path, encoding="utf-8") as f:
        manifest = json.load(f)
print(json.dumps({"events": events, "errors": errors, "scores": scores, "manifest": manifest,
                  "registered": registered}))
