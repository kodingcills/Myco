"""Load docs/benchmark/upstream/r2-parity-sample-v1.json the way osworld_parity.py --sample does.

argv: the repository root, the sample file, and an OSWorld stand-in directory holding the sample's
task files at the pin (written from the pinned snapshot by
test/benchmark/r2-parity-sample-v1.test.ts). No Docker, no VM, no network, no model.

It parses the sample as ``main`` does (``json.load``), walks every task's sequences in the order
``records_for`` runs them (``SEQUENCES``), loads each task config through ``load_task`` (which
refuses a task file whose SHA-256 differs, and pins the config's Hugging Face assets), and
compiles every ``tool_use`` command with the prefix the controller adds, without running it. A
command may name a Hugging Face URL only if its own task config, as ``load_task`` pins it, names
that exact pinned URL; any other exits non-zero. It prints one JSON object: the sample's canonical
SHA-256 as ``sample_sha256`` computes it, the task ids in order, the action types per sequence,
and the Hugging Face URLs each sequence's commands name.
"""

import json
from pathlib import Path
import re
import sys

ROOT = Path(sys.argv[1]).resolve()
SAMPLE = Path(sys.argv[2]).resolve()
OSWORLD = Path(sys.argv[3]).resolve()
sys.path[:0] = [str(ROOT / "src/benchmark/upstream/fleet")]
import osworld_parity as parity  # noqa: E402
import hf_asset_pin  # noqa: E402 - on sys.path once osworld_parity is imported

# PythonController.execute_python_command's prefix at the pin, as the sample's actionFormat states.
PREFIX = "import pyautogui; import time; "

with open(SAMPLE, encoding="utf-8") as f:
    sample = json.load(f)

# Every Hugging Face URL a command names (task 1f18aa87's known-good fetches its expected output).
HF_URL = re.compile(r"https://(?:www\.)?(?:huggingface\.co|hf\.co)/[^'\"\s]*")


def strings(node):
    if isinstance(node, str):
        yield node
    elif isinstance(node, dict):
        for v in node.values():
            yield from strings(v)
    elif isinstance(node, list):
        for v in node:
            yield from strings(v)


out = {"sha256": parity.sample_sha256(sample), "taskIds": [], "actions": {}, "hfUrls": {}}
for task in sample["tasks"]:
    out["taskIds"].append(task["taskId"])
    config = parity.load_task(str(OSWORLD), task)
    # A command may fetch only a URL its own pinned task config names, in its pinned form.
    allowed = {s for s in strings(config) if hf_asset_pin.is_pinned_url(s)}
    for sequence, key in parity.SEQUENCES:
        types = []
        urls = []
        for i, action in enumerate(task[key]):
            types.append(action["action_type"])
            if action["action_type"] == "tool_use":
                compile(PREFIX + action["command"], f"{task['taskId']}:{key}:{i}", "exec")
                for url in HF_URL.findall(action["command"]):
                    if url not in allowed:
                        sys.exit(f"{task['taskId']}:{key}:{i}: {url} is not a pinned URL of its task")
                    urls.append(url)
        out["actions"][f"{task['taskId']}:{sequence}"] = types
        out["hfUrls"][f"{task['taskId']}:{sequence}"] = urls
print(json.dumps(out, sort_keys=True))
