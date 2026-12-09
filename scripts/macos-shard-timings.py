#!/usr/bin/env python3
"""Write test/setup/macos-shard-timings.json from macOS shard job logs (#1238).

Usage, from the repo root, with one log per macOS shard job of a few successful
full-mode runs on main (both shards of each run, so every file is covered):

    gh run view --repo kodingcills/Myco --job <job id> --log > <dir>/<job id>.log
    python3 scripts/macos-shard-timings.py <dir>/*.log

vitest's default reporter prints one line per test file, such as
` ✓ test/foo.test.ts (12 tests) 3456ms`. This script takes every such line in each
log (gh may label the steps `UNKNOWN STEP`, so it does not filter by step; in full
mode only the `Test` step prints such lines), keeps the median per file over the logs
that ran it, and writes the file test/setup/duration-sequencer.ts reads. A file with
no time on its line (all its tests skipped) counts as 0 ms. Standard library only.
"""

import json
import re
import statistics
import sys
from pathlib import Path

OUT = Path("test/setup/macos-shard-timings.json")
# Colour codes, as the raw escape byte or as the two characters `^[` gh prints for it.
ANSI = re.compile(r"(?:\x1b|\^\[)\[[0-9;]*m")
JOB = re.compile(r"check shard (\d+)/(\d+) \(macos-latest\)")
FILE_LINE = re.compile(r"^ [✓×↓] (\S+\.test\.tsx?) \(\d+ tests?[^)]*\)(?: (\d+)ms)?$")
# `gh run view --log` lines: "<job name>\t<step name>\t<ISO timestamp> <text>".
STAMP = re.compile(r"^\d{4}-\d\d-\d\dT[0-9:.]+Z ")


def parse(log: Path) -> dict[str, int]:
    files: dict[str, int] = {}
    for raw in log.read_text(encoding="utf-8", errors="replace").splitlines():
        parts = raw.split("\t", 2)
        if len(parts) != 3 or not JOB.search(parts[0]):
            continue
        text = ANSI.sub("", STAMP.sub("", parts[2]))
        m = FILE_LINE.match(text)
        if m:
            files[m.group(1)] = int(m.group(2) or 0)
    return files


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__, file=sys.stderr)
        return 2
    seen: dict[str, list[int]] = {}
    for name in argv:
        files = parse(Path(name))
        if not files:
            print(f"{name}: no vitest file lines from a macOS shard job", file=sys.stderr)
            return 1
        for path, ms in files.items():
            seen.setdefault(path, []).append(ms)
    durations = {path: round(statistics.median(ms)) for path, ms in sorted(seen.items())}
    doc = {
        "about": "Median macOS vitest time per test file, in ms, from main's CI shard logs. "
        "Read by test/setup/duration-sequencer.ts; regenerate with scripts/macos-shard-timings.py (#1238).",
        "logs": sorted(Path(n).stem for n in argv),
        "durations": durations,
    }
    OUT.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    print(f"{OUT}: {len(durations)} files, {sum(durations.values()) / 1000:.0f} s in all, from {len(argv)} logs")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
