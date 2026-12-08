"""Track and stop every process of one R1 evidence trial (#1158 rounds 2 and 3, B1).

scripts/r1-evidence-drive.sh holds the VM lock for a trial. Each of the trial's two bounds
(scripts/r1-runner-bound.mjs: the driver's wall cap around the launcher, and the launcher's own
bound around the runner) starts its child in a new session, so the trial's processes are in no
process group of the driver's and can outlive the launcher. The driver therefore tracks the
trial by the process table, with this file, and releases the lock only when nothing of the
trial is left.

  python3 -I r1-trial-procs.py scan SIGNAL ROOT DRIVER DRIVER_PGID REGISTER RETIRED [TOKEN...]
  python3 -I r1-trial-procs.py hold DRIVER_PGID REGISTER RETIRED [TOKEN...]
  python3 -I r1-trial-procs.py docker TIMEOUT_S ARG [ARG...]

The trial's identity is its register, REGISTER: a file the driver creates empty before the
launch and names in MYCO_R1_TRIAL_GROUPS. A bound that finds that variable starts its child
through a /bin/sh shim that, as the leader of the new session, appends its own pid (the new
process group's id) to the register before it execs the real command. So every process group
the trial creates is in the register before any code of the launcher or the runner runs, and a
member of one is found however many of its ancestors have died. A group can never gain a
member once it is empty, so a registered group that a scan finds empty is retired for good
(RETIRED, a comma-separated list, `-` for none, carried by the driver from scan to scan) and
its id is never signalled again, even if the system reuses it. The register is read before the
process table, so a group registered after the table was read is never mistaken for an empty one.

- A token is `<pid>:<start time>`, so a reused pid is never mistaken for a tracked process.
- `scan` prints two lines: the tokens of every live (non-zombie) process of the trial, then the
  retired groups. A process belongs to the trial when it is ROOT (the driver's outer bound,
  counted only while its parent is DRIVER), a still-live process named by a TOKEN, a member of
  a registered group that is not retired, or, to a fixed point, a child of a member or a member
  of a member's process group other than DRIVER_PGID. When SIGNAL is not `-` it then sends it
  to each of those processes and to each of those groups. It exits 1 when the process table or
  the register cannot be read, so the driver never mistakes an unread table for an empty trial.
- `hold` is the keeper the driver leaves behind when SIGKILL did not end the trial. It starts
  its own session, keeps the descriptors it inherited (the driver's lock descriptor among them)
  and exits only when no process of the trial is left; while the table cannot be read it keeps
  holding.

Known limit: a descendant that leaves its group (setsid or setpgid) is followed only through its
parent, so it escapes when its parent dies before a scan (once a second) has seen it. In the
real trial tree two places start a new session, and neither escapes this way. The agent's
`claude` keeps a live parent on SIGINT, SIGTERM, SIGHUP and SIGQUIT, because the bounds pass a
hangup or a quit on as SIGTERM and the runner's worker stops `claude` through Session's close
before it exits. The fleet provider's `docker cp` registers its new group in the register
before docker starts (#1166), so a copy still running after its worker died is found as a
member of a registered group. A SIGKILL of the runner's processes is not covered. The register
is re-read on every scan, so truncating or rewriting it mid-trial loses the trial's identity.
"""

import math
import os
import signal
import subprocess
import sys
import time

KEEPER_DOCKER_TIMEOUT_S = 5.0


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


def registered(path):
    """The process groups named in the register; an unreadable register raises OSError."""
    if path == "-":
        return set()
    with open(path, encoding="ascii", errors="replace") as f:
        return {int(word) for word in f.read().split() if word.isdigit() and int(word) > 1}


def parse_retired(arg):
    return {int(word) for word in arg.split(",") if word.isdigit()}


def trial(rows, root, driver, driver_pgid, tokens, register, retired):
    def live(pid):
        return pid in rows and "Z" not in rows[pid][2]

    live_groups = {rows[p][1] for p in rows if live(p)}
    retired = retired | {g for g in register if g not in live_groups}
    registry = register - retired - {driver_pgid, 0, 1}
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
        groups = ({rows[p][1] for p in members} | registry) - {driver_pgid, 0, 1}
        for pid, (ppid, pgid, _, _) in rows.items():
            if pid in members or pid in excluded or not live(pid):
                continue
            if ppid in members or pgid in groups:
                members.add(pid)
                changed = True
    groups = ({rows[p][1] for p in members} | registry) - {driver_pgid, 0, 1}
    return members, groups, retired


def tokens_of(rows, members):
    return " ".join(f"{pid}:{rows[pid][3]}" for pid in sorted(members))


def retired_of(retired):
    return ",".join(str(g) for g in sorted(retired)) or "-"


def scan(argv):
    sig, root, driver, driver_pgid = argv[0], int(argv[1]), int(argv[2]), int(argv[3])
    try:
        register = registered(argv[4])
        rows = table()
    except (OSError, subprocess.SubprocessError):
        return 1
    members, groups, retired = trial(
        rows, root, driver, driver_pgid, argv[6:], register, parse_retired(argv[5])
    )
    print(tokens_of(rows, members))
    print(retired_of(retired))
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


def run_docker(timeout_s, args):
    """Run `docker *args` in its own session with a hard wall timeout; kill its group on timeout."""
    try:
        proc = subprocess.Popen(
            ["docker", *args],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
    except OSError as exc:
        return 127, "", f"{exc}\n"
    try:
        out, err = proc.communicate(timeout=timeout_s)
        return proc.returncode, out, err
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.communicate(timeout=5)
        except Exception:
            pass
        return 124, "", "DOCKER_TIMEOUT\n"


def docker_cmd(argv):
    try:
        timeout_s = float(argv[0])
    except ValueError:
        return 2
    if not math.isfinite(timeout_s) or timeout_s <= 0 or len(argv) < 2:
        return 2
    # Ignore group signals while the bounded docker call runs (<= 5 s) so a SIGTERM, SIGINT,
    # SIGHUP or SIGQUIT to the driver's process group during the post-LAUNCH_END sweep cannot
    # kill this helper and orphan the hung docker client in its own session (#1193 B2).
    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGQUIT, signal.SIGTERM):
        signal.signal(sig, signal.SIG_IGN)
    rc, out, err = run_docker(timeout_s, argv[1:])
    if out:
        sys.stdout.write(out)
    if err:
        sys.stderr.write(err)
    return rc


def container_absent(name):
    """True when no named runner container is tracked, or docker confirms it is gone.

    A timeout (124), start failure (127), running/stopped state (0) or any docker error other
    than an explicit 'No such object' / 'No such container' returns False so the keeper keeps
    holding the lock and retries.
    """
    if not name:
        return True
    rc, out, err = run_docker(
        KEEPER_DOCKER_TIMEOUT_S,
        ["container", "inspect", "-f", "{{.State.Running}}", name],
    )
    if rc in (0, 124, 127):
        return False
    combined = out + err
    return "No such object" in combined or "No such container" in combined


def hold(argv):
    driver_pgid, path, retired, tokens = int(argv[0]), argv[1], parse_retired(argv[2]), argv[3:]
    container = os.environ.get("MYCO_R1_KEEPER_CONTAINER", "")
    try:
        os.setsid()
    except OSError:
        pass
    while True:
        try:
            register = registered(path)
            rows = table()
        except (OSError, subprocess.SubprocessError):
            time.sleep(1)
            continue
        members, _, retired = trial(rows, 0, 0, driver_pgid, tokens, register, retired)
        if not members and container_absent(container):
            return 0
        tokens = tokens_of(rows, members).split()
        time.sleep(1)


if __name__ == "__main__":
    command, rest = (sys.argv[1], sys.argv[2:]) if len(sys.argv) > 1 else ("", [])
    if command == "scan" and len(rest) >= 6:
        sys.exit(scan(rest))
    if command == "hold" and len(rest) >= 3:
        sys.exit(hold(rest))
    if command == "docker" and len(rest) >= 2:
        sys.exit(docker_cmd(rest))
    print(
        "Usage: r1-trial-procs.py scan SIGNAL ROOT DRIVER DRIVER_PGID REGISTER RETIRED [TOKEN...]"
        " | hold DRIVER_PGID REGISTER RETIRED [TOKEN...]"
        " | docker TIMEOUT_S ARG [ARG...]",
        file=sys.stderr,
    )
    sys.exit(2)
