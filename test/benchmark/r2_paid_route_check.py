"""R2 G4 acceptance test (e): the route still refuses a token variable (lead ruling on #1308).

The ruling rejects option 2 (a token through the environment): ``PAID_ROUTE_ENV`` keeps
refusing every token variable, ``CLAUDE_CODE_OAUTH_TOKEN`` included. argv: the repository root.
Prints one JSON object; the TypeScript test reads it.
"""

import json
from pathlib import Path
import sys

ROOT = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(ROOT / "src/osworld-route"))
import myco_claude_code_agent as route  # noqa: E402

TOKEN = "CLAUDE_CODE_OAUTH_TOKEN"
report = {
    "inPaidRouteEnv": TOKEN in route.PAID_ROUTE_ENV,
    "inChildEnvKeys": TOKEN in route.CHILD_ENV_KEYS,
    "passedToChild": TOKEN in route.child_env({TOKEN: "dummy", "PATH": "/usr/bin"}),
}
saved = route.CHILD_ENV_KEYS
route.CHILD_ENV_KEYS = saved + (TOKEN,)
try:
    route.child_env({TOKEN: "dummy"})
    report["widenedAllowlist"] = "started"
except route.PaidRouteRefused as exc:
    report["widenedAllowlist"] = str(exc)
finally:
    route.CHILD_ENV_KEYS = saved
print(json.dumps(report))
