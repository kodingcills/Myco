#!/usr/bin/env python3
"""Check the R1 Impress starting state and its persistence on a fresh fleet desktop."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

MYCO = Path(__file__).resolve().parents[1]
TASK_ID = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf"
PATCHED_FILES = (
    "scripts/python/run_multienv_claude.py",
    "lib_run_single.py",
    "desktop_env/desktop_env.py",
    "desktop_env/providers/__init__.py",
)
SETUP_STAGES = {
    "stock setup", "initial hidden pane", "clean close", "reopen",
    "template picker dismissal", "reopened hidden pane", "explicit persisted ImpressView=false",
}
PROBE_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
# #1177 (lead ruling 2026-12-07 17:1xZ, pre-registration v6): OSWorld's recording updater is off
# for the setup probe, as for the live runner and both parity arms (#1176). Passed explicitly to
# DesktopEnv; a conflicting OSWORLD_RECORDING_UPDATE is refused; the report records the mode.
RECORDING_UPDATE = "off"
RECORDING_UPDATE_ENV = "OSWORLD_RECORDING_UPDATE"


def check_recording_update():
    """Refuse an environment naming another recording updater mode (the value is never printed)."""
    value = os.environ.get(RECORDING_UPDATE_ENV)
    if value is not None and value != RECORDING_UPDATE:
        raise ProbeError("RECORDING_UPDATE_MISMATCH")


class ProbeError(Exception):
    def __init__(self, code, verdict="FAIL"):
        super().__init__(code)
        self.code = code
        self.verdict = verdict


class ProbeArguments(argparse.ArgumentParser):
    def error(self, message):
        # Unknown arguments can carry values that must stay out of logs.
        self.exit(2, "REFUSED: expected --image and --out only (no route or Claude options)\n")


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


@contextmanager
def step(report, name):
    started = time.monotonic()
    result = {"name": name, "ok": False, "errorCode": None}
    try:
        yield
        result["ok"] = True
    except Exception as exc:
        error = exc if isinstance(exc, ProbeError) else ProbeError(name.upper() + "_FAILED")
        result["errorCode"] = error.code
        if not report["reasonCodes"]:
            report["verdict"] = error.verdict
        report["reasonCodes"].append(error.code)
        raise
    finally:
        result["durationMs"] = round((time.monotonic() - started) * 1000, 3)
        report["steps"].append(result)


def checkout_commit(directory):
    commit = subprocess.check_output(
        ["git", "rev-parse", "--verify", "HEAD"], cwd=directory, stderr=subprocess.DEVNULL, text=True,
    ).strip()
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ProbeError("COMMIT_INVALID")
    return commit


def record_checkout(report, osworld):
    report["mycoCommit"] = checkout_commit(MYCO)
    report["osworldCommit"] = checkout_commit(osworld)
    for rel in PATCHED_FILES:
        report["patchedFileSha256"][rel] = hashlib.sha256((osworld / rel).read_bytes()).hexdigest()
    upstream = MYCO / "src/benchmark/upstream"
    pins = json.loads((upstream / "osworld-import-surface.json").read_text(encoding="utf-8"))
    prereg = json.loads((MYCO / "docs/benchmark/upstream/r1-public-prereg-v3.json").read_text(encoding="utf-8"))
    if report["osworldCommit"] != prereg["harness"]["commit"]:
        raise ProbeError("OSWORLD_NOT_AT_PIN")
    if report["patchedFileSha256"] != {rel: pins[rel] for rel in PATCHED_FILES}:
        raise ProbeError("OSWORLD_PATCH_MISMATCH")


def read_profile(env, setup, capture):
    status, data = env.provider.read_guest_file(env.path_to_vm, capture.GUEST_PROFILE, capture.PROFILE_LIMIT)
    evidence = {"status": "unreadable", "itemXml": None, "value": None, "explicitHidden": False}
    if status == "missing":
        evidence["status"] = "missing_file"
        return evidence
    if status != "present" or not isinstance(data, bytes) or not 0 < len(data) <= capture.PROFILE_LIMIT:
        return evidence

    try:
        root = setup._xml(data.decode("utf-8"))
    except (ValueError, ET.ParseError):
        evidence["status"] = "invalid_xml"
        return evidence
    oor = setup.OOR
    path = setup.PANE_PATH
    if root.tag != oor + "items":
        evidence["status"] = "invalid_xml"
        return evidence
    props = root.findall(f"./item[@{oor}path='{path}']/prop[@{oor}name='ImpressView']")
    if not props:
        evidence["status"] = "missing_entry"
        return evidence
    if len(props) != 1:
        evidence["status"] = "invalid_entry"
        return evidence

    prop = props[0]
    if (prop.attrib != {oor + "name": "ImpressView", oor + "op": "fuse"}
            or (prop.text or "").strip() or len(prop) != 1 or prop[0].tag != "value"
            or prop[0].attrib or len(prop[0]) or (prop[0].tail or "").strip()
            or prop[0].text not in ("true", "false")):
        evidence["status"] = "invalid_entry"
        return evidence
    value = prop[0].text
    # Keep only the matched boolean property, even when its source item has other properties.
    evidence.update(status="present", value=value, explicitHidden=setup._explicit_hidden_profile(data), itemXml=(
        f'<item xmlns:oor="{oor[1:-1]}" oor:path="{path}">'
        f'<prop oor:name="ImpressView" oor:op="fuse"><value>{value}</value></prop></item>'
    ))
    return evidence


def run_probe(report, osworld):
    env = None
    try:
        with step(report, "checkout"):
            record_checkout(report, osworld)
        with step(report, "imports"):
            upstream = MYCO / "src/benchmark/upstream"
            sys.path[:0] = [str(upstream / "fleet"), str(upstream), str(MYCO / "src/osworld-route"), str(osworld)]
            from desktop_env.desktop_env import DesktopEnv
            from hf_asset_pin import install_fetch_guard, pin_example
            import myco_impress_setup as setup
            import myco_profile_capture as capture

            install_fetch_guard()
        with step(report, "task_config"):
            config = osworld / "evaluation_examples/examples/libreoffice_impress" / (TASK_ID + ".json")
            example = json.loads(config.read_text(encoding="utf-8"))
            if example.get("id") != TASK_ID or setup.SLIDE_PANE_TASK != TASK_ID:
                raise ProbeError("TASK_ID_MISMATCH")
        with step(report, "hf_asset_pin"):
            example = pin_example(example)
        with step(report, "desktop_env"):
            image = report["imageRef"]
            os.environ["MYCO_FLEET_IMAGE"] = image
            # An operator shell can also have variables left over from a trial.
            for name in ("MYCO_FLEET_DESKTOP_LEDGER", "MYCO_FLEET_RUN_STAMP"):
                os.environ.pop(name, None)
            check_recording_update()
            env = DesktopEnv(
                path_to_vm=None, action_space="claude_computer_use", provider_name="myco-fleet",
                region="us-east-1", snapshot_name="init_state", screen_size=(1920, 1080), headless=True,
                os_type="Ubuntu", require_a11y_tree=False, enable_proxy=False, client_password="",
                recording_update=RECORDING_UPDATE,
            )
            digest = getattr(env.provider, "image_digest", None)
            if not isinstance(digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
                raise ProbeError("RUNTIME_IMAGE_DIGEST_INVALID")
            report["runtimeImageDigest"] = digest
        with step(report, "prepare_slide_pane"):
            try:
                # Shared runner setup calls env.reset with the HF-pinned task config.
                setup.prepare_slide_pane(env, example)
            except setup.SetupInvalid as exc:
                if isinstance(exc.__cause__, ProbeError):
                    raise exc.__cause__
                # SetupInvalid exposes its stage in a fixed message. Keep other exception text out of the report.
                prefix, _, stage = str(exc).partition(": ")
                if prefix == "SETUP_INVALID" and stage in SETUP_STAGES:
                    report["setupStage"] = stage
                raise ProbeError("SETUP_INVALID", verdict="SETUP_INVALID") from exc
        with step(report, "pane_check"):
            report["paneState"] = setup._impress_ui(env.controller)
            if report["paneState"] != "hidden":
                raise ProbeError("PANE_NOT_HIDDEN")
        with step(report, "xcu_before_close"):
            report["xcuBeforeClose"] = read_profile(env, setup, capture)
            if not report["xcuBeforeClose"]["explicitHidden"]:
                raise ProbeError("IMPRESS_VIEW_NOT_FALSE_BEFORE_CLOSE")
        with step(report, "extra_clean_close"):
            desktop = capture.Desktop(env.provider.desktop_call, env.path_to_vm)
            if capture.close_libreoffice(desktop) is not True:
                raise ProbeError("EXTRA_CLOSE_NOT_CONFIRMED")
        with step(report, "xcu_after_close"):
            report["xcuAfterClose"] = read_profile(env, setup, capture)
            if not report["xcuAfterClose"]["explicitHidden"]:
                raise ProbeError("IMPRESS_VIEW_NOT_FALSE_AFTER_CLOSE")
    finally:
        if env is not None:
            with step(report, "desktop_cleanup"):
                env.close()


def main(argv=None):
    parser = ProbeArguments(description=__doc__, allow_abbrev=False)
    parser.add_argument("--image", required=True)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args(argv)
    if not re.fullmatch(r"[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}", args.image):
        parser.exit(2, "REFUSED: IMAGE_NOT_DIGEST_PINNED\n")
    try:
        output = args.out.open("x", encoding="utf-8")
    except FileExistsError:
        print("REFUSED: OUTPUT_EXISTS", file=sys.stderr)
        return 2
    except OSError:
        print("REFUSED: OUTPUT_UNWRITABLE", file=sys.stderr)
        return 2

    with output:
        report = {
            "schema": "myco.r1-setup-probe.v1", "startedAt": utc_now(), "finishedAt": None,
            "osworldCommit": None, "mycoCommit": None, "patchedFileSha256": {}, "imageRef": args.image,
            "runtimeImageDigest": None, "recordingUpdate": RECORDING_UPDATE, "setupStage": None, "taskId": TASK_ID, "steps": [],
            "paneState": None, "xcuBeforeClose": None,
            "xcuAfterClose": None, "verdict": "FAIL", "reasonCodes": [],
        }
        interrupted = False

        def handle_interrupt(_signum, _frame):
            nonlocal interrupted
            # Upstream cleans up a partially started desktop on Exception, and its retries may swallow it.
            interrupted = True
            raise ProbeError("PROBE_INTERRUPTED")

        previous_handlers = {sig: signal.getsignal(sig) for sig in PROBE_SIGNALS}
        try:
            for sig in previous_handlers:
                signal.signal(sig, handle_interrupt)
            run_probe(report, Path.cwd())
        except Exception:
            if not interrupted and not report["reasonCodes"]:
                report["reasonCodes"].append("PROBE_FAILED")
        else:
            report["verdict"] = "PASS"
        finally:
            for sig, previous in previous_handlers.items():
                signal.signal(sig, previous)
        if interrupted:
            report["verdict"] = "FAIL"
            if "PROBE_INTERRUPTED" not in report["reasonCodes"]:
                report["reasonCodes"].insert(0, "PROBE_INTERRUPTED")
        report["finishedAt"] = utc_now()
        json.dump(report, output, indent=2)
        output.write("\n")
    print(report["verdict"], *report["reasonCodes"], flush=True)
    return 0 if report["verdict"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
