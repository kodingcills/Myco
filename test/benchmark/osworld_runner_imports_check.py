"""The patched runner's top-level imports, for the fake patched runner (#1097 F2).

    python3 -I -B osworld_runner_imports_check.py <module_dir> <import statement> [...]

Executes each import the committed runner patch adds at the top of ``run_multienv_claude.py``
(the TypeScript side reads the statements from the patch file), with the run's staged module
directory first on the search path, as the launcher's ``PYTHONPATH`` puts it. A module that is
neither staged there nor in the standard library fails the import here, as it would fail the
real runner before any trial: exit 1 and one ``IMPORT_FAILED:<statement>`` line per failure. A
staged module must load from the module directory itself, never from anywhere else.

Standard library only; no network, no model, no VM.
"""
import ast
import os
import sys

MODULE_DIR = os.path.realpath(sys.argv[1])
script_dir = os.path.dirname(os.path.realpath(__file__))
sys.path[:] = [MODULE_DIR] + [p for p in sys.path if p and os.path.realpath(p) != script_dir]

failed = []
for statement in sys.argv[2:]:
    try:
        tree = ast.parse(statement)
        (node,) = tree.body
        if isinstance(node, ast.Import):
            names = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom) and node.level == 0:
            names = [node.module]
        else:
            raise ValueError("expected an absolute import")
        exec(compile(tree, "<runner import>", "exec"), {})
        for name in names:
            root = name.split(".")[0]
            staged = os.path.join(MODULE_DIR, root + ".py")
            where = getattr(sys.modules[root], "__file__", None)
            if os.path.isfile(staged) and (where is None or os.path.realpath(where) != staged):
                raise ImportError("module did not load from staging")
    except Exception:
        failed.append(statement)
for statement in failed:
    print("IMPORT_FAILED:%s" % statement)
sys.exit(1 if failed else 0)
