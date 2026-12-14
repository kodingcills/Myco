"""Python's own answer to the R2 parity sample rule, for test/benchmark/upstream-r2-parity-plan.test.ts.

argv: a JSON file holding a list of cases, each {"seed": int, "ids": [str], "k": int or null,
"bits": int}. For each case prints, as one JSON list, {"sample": random.Random(seed).sample(
sorted(ids), k if given else min(10, len(ids))), "bits": the first `bits` getrandbits(32) outputs
of a fresh random.Random(seed)}.
"""

import json
import random
import sys

cases = json.loads(open(sys.argv[1], encoding="utf-8").read())
out = []
for case in cases:
    ids = sorted(case["ids"])
    k = case.get("k")
    sample = random.Random(case["seed"]).sample(ids, min(10, len(ids)) if k is None else k)
    rng = random.Random(case["seed"])
    out.append({"sample": sample, "bits": [rng.getrandbits(32) for _ in range(case.get("bits", 0))]})
print(json.dumps(out))
