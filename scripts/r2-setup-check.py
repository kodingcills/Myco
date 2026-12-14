#!/usr/bin/env python3
"""R2 setup check (R2 draft open item 6): every R2 primary task's setup, once, on the pinned image.

The R2 draft's parity rule (docs/benchmark/upstream/r2-public-prereg-draft-v1.json, parity.rule):
every R2 task's setup config runs once on the fleet with no agent and must leave each file the
setup downloads or opens present. This script does exactly that for every task in
taskSelection.tasks with inPrimarySet true (the ruled primary set, open item 3), and records pass
or fail per task in one JSON report. A setup check, not a parity score: no agent, no model, no
action, no evaluation.

Per task, on a fresh myco-fleet desktop (one container per task, as the provider resets):
  1. the task file is read from the OSWorld checkout, checked against the draft's taskFileSha256
     and HF-pinned (osworld_parity.load_task, as the parity harness does): by hf_task_pins for
     47f7c0ce and 881deb30 (per-task revisions, each file pinned by SHA-256 and size; #1308, lead
     ruling outer-20261214T1220Z-881deb30), by hf_asset_pin for every other task;
  2. OSWorld's own SetupController runs the task's config, as #1316's step-3 probe ran it
     (scripts/fleet-setup-probe.py part B): reset_cache_dir, then setup(config, False);
  3. each guest path the config downloads (download.parameters.files[].path) or opens
     (open.parameters.path) is stat'ed through the desktop server's /execute and must be of the
     kind the config's own steps leave there (expected_files), never a kind read from the run:
       - a downloaded path: a non-empty regular file (GNU stat %F "regular file"; a 0-byte file
         is "regular empty file" and fails), unless a later step of the config removes it
         (rm of the path or of a directory above it), when it must be absent;
       - an opened path: a directory when an earlier mkdir, or an unzip -d / tar -C destination,
         of the config made it; otherwise a non-empty regular file.
     A config command the rule cannot read (a relative path with no cd before it, ~, $, a glob,
     an unclosed quote) fails the task before any desktop starts: CONFIG_UNREADABLE.
  4. each downloaded path whose URL is one of hf_task_pins' pinned URLs must, on the desktop, be
     exactly the pinned file: its size (from the stat) and its SHA-256 (sha256sum through
     /execute) must equal the pin, else HF_ASSET_SIZE_MISMATCH or HF_ASSET_SHA256_MISMATCH. The
     parity layer's fetch guard refuses the same mismatch when the file is fetched; a setup that
     raises with one of hf_task_pins' codes fails the task with that code. A pinned file that
     drifts is refused, never scored.
A task passes only when the runtime image digest is the R2 pin, setup returns True, nothing
raises, every such path is of its expected kind and every pinned file is its pinned bytes. Every
other outcome is a fail with its codes: FILE_MISSING when an expected file or directory is not
there as that kind, FILE_NOT_REMOVED when a path the config removes is still there, and step 4's
codes. One task's failure never stops the rest; the report says which tasks failed and why.

Refusals, before any desktop starts (exit 2, no report): MYCO_FLEET_IMAGE is not exactly the
draft's harness.provider.imageRef (IMAGE_NOT_R2_PIN); the OSWorld checkout is not at the pin
(OSWORLD_NOT_AT_PIN); the draft's primary set is not the ruled 35 tasks (PRIMARY_SET_DRIFT); the
report already exists (OUTPUT_EXISTS); the VM lock is held (VM_LOCKED). OSWorld's recording
updater is off, as for every parity arm (osworld_parity.real_env_factory).

Run on the R2 host (coordinator Mac, arm64 colima, containerd image store), from the OSWorld
checkout at the pin with the providers patch applied, with OSWorld's host-side venv:
  DOCKER_CONTEXT=colima \\
  MYCO_FLEET_IMAGE=myco-osworld-desktop@sha256:c9d4de84517320cf9f13062349f2684075ec9cd7f839e5ba8c602346c8c20157 \\
    <venv>/bin/python -I -B <myco>/scripts/r2-setup-check.py --osworld . --out <run dir>/r2-setup-check.json
It exits 0 only when every primary task passes.
"""

import argparse
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import posixpath
import shlex
import sys
import tempfile
import time

MYCO = Path(__file__).resolve().parents[1]
FLEET = MYCO / "src/benchmark/upstream/fleet"
DRAFT = MYCO / "docs/benchmark/upstream/r2-public-prereg-draft-v1.json"
SCHEMA = "myco.r2-setup-check/1"
# The ruled primary set (open item 3, lead ruling outer-20261211T1935Z-r2-rulings): 35 tasks.
RULED_PRIMARY_COUNT = 35
LOCK_ENV = "MYCO_VM_LOCK_PATH"
LOCK_DEFAULT = "/tmp/myco-win11.vm.lock"  # scripts/vm-lock.sh's lock file: same inode, same flock
LOCK_DRIVER = "r2-setup-check"
EXECUTE_TIMEOUT_S = 60
ERROR_TEXT_LIMIT = 200


class Refused(Exception):
    """The check cannot run. The message is a code."""


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def canonical_sha256(value):
    data = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def primary_tasks(draft):
    """The draft's primary set, in the draft's order; refuses anything but the ruled 35 tasks."""
    selection = draft["taskSelection"]
    tasks = [t for t in selection["tasks"] if t.get("inPrimarySet") is True]
    ids = [t["taskId"] for t in tasks]
    ruling = next((i for i in draft["openItems"] if i.get("item") == 3), {}).get("ruling") or {}
    if (len(tasks) != RULED_PRIMARY_COUNT or len(set(ids)) != len(ids)
            or selection["primaryRule"].get("count") != RULED_PRIMARY_COUNT
            or ruling.get("taskSet") != "primary" or ruling.get("tasks") != RULED_PRIMARY_COUNT
            or any(t.get("excluded") for t in tasks)):
        raise Refused("PRIMARY_SET_DRIFT")
    return tasks


FILE = "regular file"
DIRECTORY = "directory"
ABSENT = "absent"
SHELLS = ("/bin/bash", "bash", "/bin/sh", "sh")
TRACKED = ("cd", "mkdir", "rm", "unzip", "tar")


def shell_commands(step):
    """The argv of each simple command a command or execute step runs (split at ; && || |)."""
    cmd = (step.get("parameters") or {}).get("command")
    if isinstance(cmd, list) and len(cmd) >= 3 and cmd[0] in SHELLS and cmd[1] == "-c":
        text = cmd[2]
    elif isinstance(cmd, list):
        return [[str(a) for a in cmd]]
    elif isinstance(cmd, str):
        text = cmd
    else:
        return []
    out = []
    for line in text.splitlines():
        lex = shlex.shlex(line, posix=True, punctuation_chars=";&|")
        lex.whitespace_split = True
        current = []
        for tok in lex:  # an unclosed quote raises ValueError
            if tok and set(tok) <= set(";&|"):
                if current:
                    out.append(current)
                current = []
            else:
                current.append(tok)
        if current:
            out.append(current)
    return out


def _guest_path(arg, cwd):
    if any(c in arg for c in "~$*?[") or (not arg.startswith("/") and cwd is None):
        raise ValueError("unreadable path in a setup command: " + arg[:80])
    return posixpath.normpath(posixpath.join(cwd or "/", arg))


def _ancestors(path):
    out = []
    while path not in ("/", ""):
        out.append(path)
        path = posixpath.dirname(path)
    return out


def expected_files(steps):
    """``[(path, expected kind)]`` for each guest path the setup downloads or opens, in config
    order, once each. The kind is derived from the config's own steps only (module docstring):
    FILE, DIRECTORY, or ABSENT for a downloaded path a later step removes. ValueError when a
    command of the config cannot be read."""
    expected = {}  # path -> kind, in first-seen order
    made_dirs = set()
    for step in steps:
        kind = step.get("type")
        params = step.get("parameters") or {}
        if kind == "download":
            for f in params.get("files") or []:
                expected[f.get("path")] = FILE
        elif kind == "open":
            path = params.get("path")
            if not isinstance(path, str) or not path.startswith("/"):
                expected.setdefault(path, FILE)  # guest_stat reports it absent
                continue
            norm = posixpath.normpath(path)
            if expected.get(path) is None:
                expected[path] = DIRECTORY if norm in made_dirs else FILE
        elif kind in ("command", "execute"):
            cwd = None
            for argv in shell_commands(step):
                name, args = posixpath.basename(argv[0]), argv[1:]
                if name not in TRACKED:
                    continue
                if name == "cd":
                    cwd = _guest_path(args[0], cwd) if args else None
                elif name == "mkdir":
                    for a in (a for a in args if not a.startswith("-")):
                        made_dirs.update(_ancestors(_guest_path(a, cwd)))
                elif name == "rm":
                    for a in (a for a in args if not a.startswith("-")):
                        gone = _guest_path(a, cwd)
                        for p in expected:
                            if isinstance(p, str) and (posixpath.normpath(p) == gone or
                                                       p.startswith(gone + "/")):
                                expected[p] = ABSENT
                else:  # unzip -d DIR, tar -C DIR / --directory[=]DIR: DIR is a directory after
                    flag = "-d" if name == "unzip" else "-C"
                    for i, a in enumerate(args):
                        dest = None
                        if a in (flag, "--directory") and i + 1 < len(args):
                            dest = args[i + 1]
                        elif name == "tar" and a.startswith("--directory="):
                            dest = a.partition("=")[2]
                        if dest is not None:
                            made_dirs.update(_ancestors(_guest_path(dest, cwd)))
    return list(expected.items())


def kind_ok(expected, found):
    """Whether ``found`` (guest_stat's result) is the expected kind."""
    if expected == ABSENT:
        return found is None
    if found is None or found[0] != expected:
        return False
    return expected != FILE or (isinstance(found[1], int) and found[1] > 0)


def guest_stat(http_server, path, post):
    """``(kind, bytes)`` of a guest path through the desktop server's /execute, or None if absent."""
    if not isinstance(path, str) or not path.startswith("/"):
        return None
    r = post(http_server + "/execute",
             json={"command": ["stat", "--format=%F|%s", path], "shell": False},
             timeout=EXECUTE_TIMEOUT_S)
    r.raise_for_status()
    body = r.json()
    if body.get("returncode") != 0:
        return None
    kind, _, size = (body.get("output") or "").strip().partition("|")
    return kind, int(size) if size.isdigit() else None


def guest_sha256(http_server, path, post):
    """The SHA-256 (hex) of a guest file through the desktop server's /execute, or None."""
    r = post(http_server + "/execute", json={"command": ["sha256sum", path], "shell": False},
             timeout=EXECUTE_TIMEOUT_S)
    r.raise_for_status()
    body = r.json()
    if body.get("returncode") != 0:
        return None
    digest = (body.get("output") or "").split(" ", 1)[0].strip()
    return digest if len(digest) == 64 and all(c in "0123456789abcdef" for c in digest) else None


def pinned_assets(steps, asset_pins):
    """``{guest path: pin}`` for each downloaded file whose URL is a pinned URL of ``asset_pins``
    (hf_task_pins.PINNED_URLS: URL -> size and SHA-256)."""
    out = {}
    for step in steps:
        if step.get("type") == "download":
            for f in (step.get("parameters") or {}).get("files") or []:
                pin = asset_pins.get(f.get("url")) if isinstance(f.get("url"), str) else None
                if pin is not None:
                    out[f.get("path")] = pin
    return out


def check_task(task, osworld, make_env, parity, post, pinned_digest, cache_root, asset_pins=None):
    entry = {"taskId": task["taskId"], "taskFileSha256": task["taskFileSha256"], "status": "fail",
             "codes": [], "steps": None, "files": [], "setupReturned": None,
             "runtimeImageDigest": None, "error": None, "seconds": None}
    started = time.monotonic()
    env = None
    try:
        try:
            config = parity.load_task(osworld, task)
        except parity.ParityError as exc:  # TASK_FILE_CHANGED or an HF pin refusal
            entry["codes"].append(str(exc))
            return entry
        steps = config.get("config") or []
        entry["steps"] = [s.get("type") for s in steps]
        try:
            expected = expected_files(steps)
        except ValueError as exc:  # derived before any desktop starts, never from the run
            entry["codes"].append("CONFIG_UNREADABLE")
            entry["error"] = f"{type(exc).__name__}: {str(exc)[:ERROR_TEXT_LIMIT]}"
            return entry
        assets = pinned_assets(steps, parity.hf_task_pins.PINNED_URLS if asset_pins is None
                               else asset_pins)
        env = make_env()
        entry["runtimeImageDigest"] = getattr(env.provider, "image_digest", None)
        if entry["runtimeImageDigest"] != pinned_digest:
            entry["codes"].append("IMAGE_DIGEST_MISMATCH")
            return entry
        cache = os.path.join(cache_root, task["taskId"])
        os.makedirs(cache, exist_ok=True)  # as DesktopEnv._set_task_info does before setup
        env.setup_controller.reset_cache_dir(cache)
        returned = env.setup_controller.setup(steps, False)
        entry["setupReturned"] = returned if isinstance(returned, bool) else repr(returned)[:40]
        if returned is not True:
            entry["codes"].append("SETUP_RETURNED_FALSE")
        server = env.controller.http_server
        for path, want in expected:
            found = guest_stat(server, path, post)
            ok = kind_ok(want, found)
            entry["files"].append({"path": path, "expected": want, "ok": ok,
                                   "kind": found[0] if found else None,
                                   "bytes": found[1] if found else None})
            code = "FILE_NOT_REMOVED" if want == ABSENT else "FILE_MISSING"
            if not ok and code not in entry["codes"]:
                entry["codes"].append(code)
            pin = assets.get(path) if want == FILE and ok else None
            if pin is not None:  # step 4: the pinned bytes, by size, then by SHA-256
                if found[1] != pin["size"]:
                    code = parity.hf_task_pins.SIZE_MISMATCH
                elif guest_sha256(server, path, post) != pin["sha256"]:
                    code = parity.hf_task_pins.SHA256_MISMATCH
                else:
                    code = None
                if code is not None and code not in entry["codes"]:
                    entry["codes"].append(code)
        if not entry["codes"]:
            entry["status"] = "pass"
    except Exception as exc:  # noqa: BLE001 - recorded per task; the check goes on
        # A fetch the parity layer's guard refused for a pinned file's bytes keeps its own code.
        code = getattr(exc, "code", None)
        entry["codes"].append(code if code in (parity.hf_task_pins.SIZE_MISMATCH,
                                               parity.hf_task_pins.SHA256_MISMATCH)
                              else "SETUP_RAISED")
        entry["error"] = f"{type(exc).__name__}: {str(exc)[:ERROR_TEXT_LIMIT]}"
        entry["status"] = "fail"
    finally:
        if env is not None:
            try:
                env.close()
            except Exception as exc:  # noqa: BLE001 - a leaked desktop is reported, not hidden
                entry["closeError"] = type(exc).__name__
        entry["seconds"] = round(time.monotonic() - started, 1)
    return entry


def acquire_vm_lock():
    """Take scripts/vm-lock.sh's flock (non-blocking); the returned file holds it until exit."""
    path = os.environ.get(LOCK_ENV) or LOCK_DEFAULT
    f = open(path, "a+", encoding="utf-8")  # noqa: SIM115 - held for the whole run
    try:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        f.close()
        raise Refused("VM_LOCKED") from None
    f.truncate(0)
    f.write(f"{os.getpid()} {LOCK_DRIVER}\n")
    f.flush()
    return f


def load_parity():
    for p in (str(FLEET), str(FLEET.parent)):
        if p not in sys.path:
            sys.path.insert(0, p)
    import osworld_parity  # noqa: PLC0415

    return osworld_parity


def real_post():
    import requests  # noqa: PLC0415 - OSWorld's host venv

    return requests.post


def run(args, draft_path, make_env_for, post, parity, lock=acquire_vm_lock, asset_pins=None):
    draft = json.loads(Path(draft_path).read_text(encoding="utf-8"))
    provider = draft["harness"]["provider"]
    image = os.environ.get("MYCO_FLEET_IMAGE", "")
    if image != provider["imageRef"] or not image.endswith("@" + provider["imageDigest"]):
        raise Refused("IMAGE_NOT_R2_PIN")
    tasks = primary_tasks(draft)
    osworld = os.path.abspath(args.osworld)
    if parity.git_head(osworld) != parity.OSWORLD_COMMIT:
        raise Refused("OSWORLD_NOT_AT_PIN")
    if args.out.exists() or args.out.is_symlink():
        raise Refused("OUTPUT_EXISTS")
    held = lock()
    try:
        try:
            make_env = make_env_for(osworld, "myco-fleet")
        except parity.ParityError as exc:  # e.g. PARITY_RECORDING_UPDATE_MISMATCH
            raise Refused(str(exc)) from None
        try:
            out = args.out.open("x", encoding="utf-8")
        except FileExistsError:
            raise Refused("OUTPUT_EXISTS") from None
        with out:
            report = {
                "schema": SCHEMA, "startedAt": utc_now(), "finishedAt": None,
                "imageRef": image, "imageDigest": provider["imageDigest"],
                "osworldCommit": parity.OSWORLD_COMMIT, "recordingUpdate": parity.RECORDING_UPDATE,
                "draftSha256": hashlib.sha256(Path(draft_path).read_bytes()).hexdigest(),
                "primarySetSha256": canonical_sha256(
                    [[t["taskId"], t["taskFileSha256"]] for t in tasks]),
                "taskCount": len(tasks), "tasks": [], "passed": 0, "failed": 0, "verdict": "FAIL",
            }
            with tempfile.TemporaryDirectory() as cache_root:
                for task in tasks:
                    report["tasks"].append(check_task(task, osworld, make_env, parity, post,
                                                      provider["imageDigest"], cache_root,
                                                      asset_pins))
            report["passed"] = sum(1 for t in report["tasks"] if t["status"] == "pass")
            report["failed"] = len(report["tasks"]) - report["passed"]
            ok = report["passed"] == len(tasks) == RULED_PRIMARY_COUNT
            report["verdict"] = "PASS" if ok else "FAIL"
            report["finishedAt"] = utc_now()
            json.dump(report, out, indent=2)
            out.write("\n")
    finally:
        held.close()
    return report


def main(argv=None, draft_path=DRAFT, make_env_for=None, post=None, parity=None,
         lock=acquire_vm_lock, asset_pins=None):
    """``asset_pins`` (tests only; the command line cannot set it) stands in for
    hf_task_pins.PINNED_URLS in step 4, so fake desktops can serve bytes that match a pin."""
    p = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0], allow_abbrev=False)
    p.add_argument("--osworld", required=True)
    p.add_argument("--out", required=True, type=Path)
    args = p.parse_args(argv)
    try:
        parity = parity or load_parity()
        report = run(args, draft_path, make_env_for or parity.real_env_factory,
                     post or real_post(), parity, lock, asset_pins)
    except Refused as exc:
        print("REFUSED: " + str(exc), file=sys.stderr, flush=True)
        return 2
    failed = [t["taskId"][:8] for t in report["tasks"] if t["status"] != "pass"]
    print(report["verdict"], f"{report['passed']}/{report['taskCount']}", *failed, flush=True)
    return 0 if report["verdict"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
