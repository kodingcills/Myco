"""Track and stop every process of one R1 evidence trial (#1158 round 2, B1).

scripts/r1-evidence-drive.sh holds the VM lock for a trial. The launcher's runner starts in a
new session (scripts/r1-runner-bound.mjs), so it is in no process group of the driver's, and it
can outlive the launcher. The driver therefore tracks the trial by the process table, with this
file, and releases the lock only when nothing it tracked is left.

  python3 -I r1-trial-procs.py scan SIGNAL ROOT DRIVER DRIVER_PGID [TOKEN...]
  python3 -I r1-trial-procs.py hold DRIVER_PGID TOKEN...

- A token is `<pid>:<start time>`, so a reused pid is never mistaken for a tracked process.
- `scan` prints, on one line, the tokens of every live (non-zombie) process of the trial: ROOT
  (the driver's outer bound, counted only while its parent is DRIVER), every still-live process
  named by a TOKEN, and, to a fixed point, every child of one of those and every member of one
  of their process groups other than DRIVER_PGID. When SIGNAL is not `-` it then sends it to
  each of those processes and to each of those groups. It exits 1 when the process table
  cannot be read, so the driver never mistakes an unread table for an empty trial.
- `hold` is the keeper the driver leaves behind when SIGKILL did not end the trial. It starts
  its own session, keeps the descriptors it inherited (the driver's lock descriptor among them)
  and exits only when no process of the trial is left; while the table cannot be read it keeps
  holding.
"""

import os
import signal
import subprocess
import sys
import time


def table():
    out = subprocess.run(
        ["ps", "-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="],
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    ).stdout
    rows = {}
    for line in out.splitlines():
        parts = line.split(None, 4)
        if len(parts) < 5:
            continue
        try:
            pid, ppid, pgid = int(parts[0]), int(parts[1]), int(parts[2])
        except ValueError:
            continue
        rows[pid] = (ppid, pgid, parts[3], "_".join(parts[4].split()))
    return rows


def trial(rows, root, driver, driver_pgid, tokens):
    def live(pid):
        return pid in rows and "Z" not in rows[pid][2]

    members = set()
    for token in tokens:
        pid, _, start = token.partition(":")
        if pid.isdigit() and live(int(pid)) and rows[int(pid)][3] == start:
            members.add(int(pid))
    if root > 1 and live(root) and rows[root][0] == driver:
        members.add(root)
    excluded = {os.getpid(), driver}
    changed = True
    while changed:
        changed = False
        groups = {rows[p][1] for p in members} - {driver_pgid, 0, 1}
        for pid, (ppid, pgid, _, _) in rows.items():
            if pid in members or pid in excluded or not live(pid):
                continue
            if ppid in members or pgid in groups:
                members.add(pid)
                changed = True
    groups = {rows[p][1] for p in members} - {driver_pgid, 0, 1}
    return members, groups


def tokens_of(rows, members):
    return " ".join(f"{pid}:{rows[pid][3]}" for pid in sorted(members))


def scan(argv):
    sig, root, driver, driver_pgid = argv[0], int(argv[1]), int(argv[2]), int(argv[3])
    try:
        rows = table()
    except (OSError, subprocess.SubprocessError):
        return 1
    members, groups = trial(rows, root, driver, driver_pgid, argv[4:])
    print(tokens_of(rows, members))
    if sig != "-":
        number = getattr(signal, f"SIG{sig}")
        for pid in members:
            try:
                os.kill(pid, number)
            except OSError:
                pass
        for pgid in groups:
            try:
                os.killpg(pgid, number)
            except OSError:
                pass
    return 0


def hold(argv):
    driver_pgid, tokens = int(argv[0]), argv[1:]
    try:
        os.setsid()
    except OSError:
        pass
    while True:
        try:
            rows = table()
        except (OSError, subprocess.SubprocessError):
            time.sleep(1)
            continue
        members, _ = trial(rows, 0, 0, driver_pgid, tokens)
        if not members:
            return 0
        tokens = tokens_of(rows, members).split()
        time.sleep(1)


if __name__ == "__main__":
    command, rest = (sys.argv[1], sys.argv[2:]) if len(sys.argv) > 1 else ("", [])
    if command == "scan" and len(rest) >= 4:
        sys.exit(scan(rest))
    if command == "hold" and len(rest) >= 2:
        sys.exit(hold(rest))
    print("Usage: r1-trial-procs.py scan SIGNAL ROOT DRIVER DRIVER_PGID [TOKEN...] | hold DRIVER_PGID TOKEN...", file=sys.stderr)
    sys.exit(2)
