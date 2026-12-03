"""What the patched OSWorld runner imports, names and constructs (ruling (a), #954; read only).

    python3 -I osworld_runner_patch_check.py <patched run_multienv_claude.py>

Parses the runner (never runs it) and prints JSON: every module it imports (``imports``), every
name and attribute it uses (``names``), and every call target as dotted text (``calls``). The
TypeScript test asserts the runner never reaches the paid client: no import of the Anthropic SDK
or of OSWorld's stock agent package, no ``AnthropicAgent``, no API sample call, and the agent
built from the $0 route's file.
"""

import ast
import json
import sys

with open(sys.argv[1], encoding="utf-8") as f:
    tree = ast.parse(f.read())

imports, names, calls = set(), set(), set()
for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        imports.update(alias.name for alias in node.names)
    elif isinstance(node, ast.ImportFrom):
        imports.add(node.module or "")
        names.update(alias.name for alias in node.names)
    elif isinstance(node, ast.Name):
        names.add(node.id)
    elif isinstance(node, ast.Attribute):
        names.add(node.attr)
    if isinstance(node, ast.Call):
        calls.add(ast.unparse(node.func))
print(json.dumps({"imports": sorted(imports), "names": sorted(names), "calls": sorted(calls)}))
