"""Load docs/benchmark/upstream/r2-parity-sample-v1.json the way osworld_parity.py --sample does.

argv: the repository root, the sample file, and an OSWorld stand-in directory holding the sample's
task files at the pin (written from the pinned snapshot by
test/benchmark/r2-parity-sample-v1.test.ts). No Docker, no VM, no network, no model.

It parses the sample as ``main`` does (``json.load``), walks every task's sequences in the order
``records_for`` runs them (``SEQUENCES``), loads each task config through ``load_task`` (which
refuses a task file whose SHA-256 differs, and pins the config's Hugging Face assets), and
compiles every ``tool_use`` command with the prefix the controller adds, without running it. It
prints one JSON object: the sample's canonical SHA-256 as ``sample_sha256`` computes it, the task
ids in order, and the action types per sequence.
"""

import json
from pathlib import Path
import sys

ROOT = Path(sys.argv[1]).resolve()
SAMPLE = Path(sys.argv[2]).resolve()
OSWORLD = Path(sys.argv[3]).resolve()
sys.path[:0] = [str(ROOT / "src/benchmark/upstream/fleet")]
import osworld_parity as parity  # noqa: E402

# PythonController.execute_python_command's prefix at the pin, as the sample's actionFormat states.
PREFIX = "import pyautogui; import time; "

with open(SAMPLE, encoding="utf-8") as f:
    sample = json.load(f)

out = {"sha256": parity.sample_sha256(sample), "taskIds": [], "actions": {}}
for task in sample["tasks"]:
    out["taskIds"].append(task["taskId"])
    parity.load_task(str(OSWORLD), task)
    for sequence, key in parity.SEQUENCES:
        types = []
        for i, action in enumerate(task[key]):
            types.append(action["action_type"])
            if action["action_type"] == "tool_use":
                compile(PREFIX + action["command"], f"{task['taskId']}:{key}:{i}", "exec")
        out["actions"][f"{task['taskId']}:{sequence}"] = types
print(json.dumps(out, sort_keys=True))
