"""Does the runner's environment set-up import the AWS provider? (#1117; no VM, no model.)

    python3 -I -B osworld_runner_provider_import_check.py <runner.py> <osworld checkout> \
        <hook dir> -- <runner flags>

Runs the smallest real slice of the runner's ``run_env_tasks`` set-up path: the runner's own
``config()`` parses ``<runner flags>`` (the launcher's flags), and the runner's own
``run_env_tasks`` runs with them, both taken from the runner's source as written. Only its
collaborators are fakes: ``DesktopEnv`` records its arguments and starts nothing, the agent
class records its route file, and the task queue is empty, so the loop ends at once. The hook
directory supplies the real ``RUNNER_ARMS`` that ``config()`` checks ``--myco_arm`` against.

The OSWorld checkout is first on the search path, so the real AWS provider is importable.
Every request for a module under ``desktop_env.providers.aws`` is recorded and refused at two
levels: the slice's own import statements, and the import system's finders (which also see a
parent-package or indirect import). The refusal means the provider's module body never runs,
so nothing reads a ``.env`` file through it. Prints JSON:

- ``awsImportAttempts``: every refused request, in order (none on a correct runner);
- ``awsModulesLoaded``: every ``desktop_env.providers.aws*`` key left in ``sys.modules``;
- ``dotenvLoaded``: whether ``dotenv`` was imported;
- ``awsEnvPresent``: whether any ``AWS_`` variable was set for this process (it must not be;
  only the answer is printed, never a name or value);
- ``desktopEnv``: the provider, region and snapshot name ``DesktopEnv`` was built with, or null;
- ``agentRoute``: the route file the agent was built from, or null;
- ``envClosed``: whether the runner closed the environment;
- ``errors``: the runner's logged process-level errors.

Standard library only.
"""

import argparse
import ast
import builtins
import importlib.abc
import json
import logging
import multiprocessing
import os
import queue
import random
import re
import shlex
import sys
import time

RUNNER, OSWORLD, HOOK_DIR = (os.path.realpath(p) for p in sys.argv[1:4])
if sys.argv[4] != "--":
    sys.exit("usage: runner osworld hook_dir -- <runner flags>")
FLAGS = sys.argv[5:]
AWS = "desktop_env.providers.aws"

attempts = []


def is_aws(name):
    return name == AWS or name.startswith(AWS + ".")


class AwsTrap(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if is_aws(fullname):
            attempts.append(fullname)
            raise ImportError("MYCO_AWS_IMPORT_TRAPPED:" + fullname)
        return None


def trapped_import(name, globals=None, locals=None, fromlist=(), level=0):
    if level == 0 and is_aws(name):
        attempts.append(name)
        raise ImportError("MYCO_AWS_IMPORT_TRAPPED:" + name)
    return builtins.__import__(name, globals, locals, fromlist, level)


script_dir = os.path.dirname(os.path.realpath(__file__))
sys.path[:] = [OSWORLD, HOOK_DIR] + [p for p in sys.path if p and os.path.realpath(p) != script_dir]
sys.meta_path.insert(0, AwsTrap())
from myco_done_gate import RUNNER_ARMS  # noqa: E402  (the hook, standard library only)

with open(RUNNER, encoding="utf-8") as f:
    tree = ast.parse(f.read(), RUNNER)
wanted = {"config", "run_env_tasks"}
funcs = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in wanted]
if {n.name for n in funcs} != wanted:
    sys.exit("runner lacks config() or run_env_tasks()")


class Records(logging.Handler):
    def __init__(self):
        super().__init__()
        self.errors = []

    def emit(self, record):
        if record.levelno >= logging.ERROR:
            self.errors.append(record.getMessage())


records = Records()
logger = logging.getLogger("myco.runner-slice")
logger.propagate = False
logger.addHandler(records)
logger.setLevel(logging.DEBUG)

built = {"desktopEnv": None, "agentRoute": None, "agentClosed": False, "envClosed": False}


class FakeDesktopEnv:
    def __init__(self, **kwargs):
        built["desktopEnv"] = {
            k: kwargs.get(k) for k in ("provider_name", "region", "snapshot_name")
        }

    def close(self):
        built["envClosed"] = True


class FakeRouteAgent:
    @classmethod
    def from_route_file(cls, path):
        built["agentRoute"] = path
        return cls()

    def close(self):
        built["agentClosed"] = True


class FakeStockAgent:
    def __init__(self, **kwargs):
        built["agentRoute"] = "STOCK_AGENT"


class EmptyQueue:
    def get(self, timeout=None):
        raise queue.Empty


slice_builtins = dict(vars(builtins))
slice_builtins["__import__"] = trapped_import
namespace = {
    "__builtins__": slice_builtins,
    "__name__": "run_multienv_claude_slice",
    "argparse": argparse,
    "json": json,
    "os": os,
    "random": random,
    "re": re,
    "shlex": shlex,
    "sys": sys,
    "time": time,
    "current_process": multiprocessing.current_process,
    "logger": logger,
    "DesktopEnv": FakeDesktopEnv,
    "MycoClaudeCodeAgent": FakeRouteAgent,
    "AnthropicAgent": FakeStockAgent,
    "MYCO_ARMS": RUNNER_ARMS,
}
exec(compile(ast.Module(body=funcs, type_ignores=[]), RUNNER, "exec"), namespace)

sys.argv = [RUNNER] + FLAGS
args = namespace["config"]()
namespace["run_env_tasks"](EmptyQueue(), args, [])

print(
    json.dumps(
        {
            "awsImportAttempts": attempts,
            "awsModulesLoaded": sorted(m for m in sys.modules if is_aws(m)),
            "dotenvLoaded": "dotenv" in sys.modules,
            "awsEnvPresent": any(k.startswith("AWS_") for k in os.environ),
            "desktopEnv": built["desktopEnv"],
            "agentRoute": built["agentRoute"],
            "agentClosed": built["agentClosed"],
            "envClosed": built["envClosed"],
            "errors": records.errors,
        }
    )
)
