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
     and pinned by hf_asset_pin (osworld_parity.load_task, as the parity harness does);
  2. OSWorld's own SetupController runs the task's config, as #1316's step-3 probe ran it
     (scripts/fleet-setup-probe.py part B): reset_cache_dir, then setup(config, False);
  3. each guest path the config downloads (download.parameters.files[].path) or opens
     (open.parameters.path) is stat'ed through the desktop server's /execute; it must be a
     regular file.
A task passes only when the runtime image digest is the R2 pin, setup returns True, nothing
raises and every such file is present. Every other outcome is a fail with its codes. One task's
failure never stops the rest; the report says which tasks failed and why.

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


def expected_files(steps):
    """Each guest path the setup downloads or opens, in config order, once each."""
    out = []
    for step in steps:
        params = step.get("parameters") or {}
        if step.get("type") == "download":
            paths = [f.get("path") for f in params.get("files") or []]
        elif step.get("type") == "open":
            paths = [params.get("path")]
        else:
            continue
        for p in paths:
            if p not in out:
                out.append(p)
    return out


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


def check_task(task, osworld, make_env, parity, post, pinned_digest, cache_root):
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
        for path in expected_files(steps):
            found = guest_stat(server, path, post)
            present = found is not None and found[0] == "regular file"
            entry["files"].append({"path": path, "present": present,
                                   "kind": found[0] if found else None,
                                   "bytes": found[1] if found else None})
            if not present and "FILE_MISSING" not in entry["codes"]:
                entry["codes"].append("FILE_MISSING")
        if not entry["codes"]:
            entry["status"] = "pass"
    except Exception as exc:  # noqa: BLE001 - recorded per task; the check goes on
        entry["codes"].append("SETUP_RAISED")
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


def run(args, draft_path, make_env_for, post, parity, lock=acquire_vm_lock):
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
                                                      provider["imageDigest"], cache_root))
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
         lock=acquire_vm_lock):
    p = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0], allow_abbrev=False)
    p.add_argument("--osworld", required=True)
    p.add_argument("--out", required=True, type=Path)
    args = p.parse_args(argv)
    try:
        parity = parity or load_parity()
        report = run(args, draft_path, make_env_for or parity.real_env_factory,
                     post or real_post(), parity, lock)
    except Refused as exc:
        print("REFUSED: " + str(exc), file=sys.stderr, flush=True)
        return 2
    failed = [t["taskId"][:8] for t in report["tasks"] if t["status"] != "pass"]
    print(report["verdict"], f"{report['passed']}/{report['taskCount']}", *failed, flush=True)
    return 0 if report["verdict"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
