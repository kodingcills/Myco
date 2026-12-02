"""The patched runner's top-level imports, for the fake patched runner (#1097 F2).

    python3 -I -B osworld_runner_imports_check.py <module_dir> <module> [<module> ...]

Imports each module the committed runner patch adds at the top of ``run_multienv_claude.py``
(the TypeScript side reads the names from the patch file itself), with the run's staged module
directory first on the search path, as the launcher's ``PYTHONPATH`` puts it. A module that is
neither staged there nor in the standard library fails the import here, as it would fail the
real runner before any trial: exit 1 and one ``IMPORT_FAILED:<module>`` line per failure. A
staged module must load from the module directory itself, never from anywhere else.

Standard library only; no network, no model, no VM.
"""
import importlib
import os
import sys

MODULE_DIR = os.path.realpath(sys.argv[1])
script_dir = os.path.dirname(os.path.realpath(__file__))
sys.path[:] = [MODULE_DIR] + [p for p in sys.path if p and os.path.realpath(p) != script_dir]

failed = []
for name in sys.argv[2:]:
    try:
        module = importlib.import_module(name)
    except Exception:
        failed.append(name)
        continue
    where = getattr(module, "__file__", None)
    staged = os.path.join(MODULE_DIR, name.split(".")[0] + ".py")
    if os.path.exists(staged) and (where is None or os.path.realpath(where) != staged):
        failed.append(name)
for name in failed:
    print("IMPORT_FAILED:%s" % name)
sys.exit(1 if failed else 0)
