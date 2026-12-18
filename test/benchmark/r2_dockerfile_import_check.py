"""Run the runner image's R2 import check (#1308 item 7) outside the image, against fakes.

test/benchmark/r2-keeper-wiring.test.ts takes the `python -c` code of the Dockerfile's
`RUN cd /opt/osworld-r2 && PYTHONPATH=... python -c "..."` line, maps /opt/myco to this
checkout and /opt/osworld-r2 to a fake checkout (stub desktop_env and lib_run_single), and
runs it here: the working directory and PYTHONPATH are the test's, and the code runs as
`python -c` runs it (the working directory first on sys.path). Prints one JSON line: every
module the check imported, by name, with the file it was loaded from (null for built-ins).

Fakes only: no network, no OSWorld checkout, no container, no model.

    python3 -B r2_dockerfile_import_check.py <code>
"""

import json
import sys

before = set(sys.modules)
# As `python -c` has it: the working directory first, never this script's directory.
sys.path[0] = ""
code = compile(sys.argv[1], "<dockerfile r2 import check>", "exec")
exec(code, {"__name__": "__main__"})  # noqa: S102 - the Dockerfile's own check, test only
print(
    json.dumps(
        {
            name: getattr(sys.modules[name], "__file__", None)
            for name in sorted(set(sys.modules) - before)
        }
    )
)
