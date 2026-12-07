#!/usr/bin/env python3
"""Model-free fleet probe for #1172: OSWorld's open_file and the parity sample's setup steps.

Part A, one fresh myco-fleet desktop: upload a small .xlsx, .docx and .pptx (made on the host with
openpyxl, python-docx and python-pptx from OSWorld's requirements), POST /setup/open_file for each
and record the HTTP status and the `wmctrl -l` line whose title contains the file name.

Part B: for each task in docs/benchmark/upstream/r1-parity-sample-v2.json, a fresh desktop runs only
the task's setup steps through OSWorld's own SetupController (task file checked against the
sample's SHA-256 and pinned by hf_asset_pin, as the parity harness does). No agent step, no
evaluation, no model.

Run it from a scratch directory under the Myco VM lock, with OSWorld's host-side venv, e.g.
  DOCKER_CONTEXT=... MYCO_FLEET_IMAGE=NAME@sha256:<64 hex> \
    venv/bin/python -I scripts/fleet-setup-probe.py --osworld <OSWorld@pin> --out report.json
It writes one JSON report and exits 0 only when every check passes.
"""

import argparse
import datetime
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time

MYCO = Path(__file__).resolve().parents[1]
FLEET = MYCO / "src/benchmark/upstream/fleet"
SAMPLE = MYCO / "docs/benchmark/upstream/r1-parity-sample-v2.json"
OPEN_TIMEOUT_S = 300
# Distinct stems: the server also matches a window title on the name without its extension.
PROBE_FILES = ("myco_probe_calc.xlsx", "myco_probe_writer.docx", "myco_probe_impress.pptx")


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def make_probe_files(directory):
    import docx  # noqa: PLC0415 - OSWorld's host requirements
    import openpyxl  # noqa: PLC0415
    import pptx  # noqa: PLC0415

    paths = {}
    wb = openpyxl.Workbook()
    wb.active["A1"] = "myco probe 1172"
    paths["xlsx"] = os.path.join(directory, PROBE_FILES[0])
    wb.save(paths["xlsx"])
    doc = docx.Document()
    doc.add_paragraph("myco probe 1172")
    paths["docx"] = os.path.join(directory, PROBE_FILES[1])
    doc.save(paths["docx"])
    deck = pptx.Presentation()
    deck.slides.add_slide(deck.slide_layouts[0]).shapes.title.text = "myco probe 1172"
    paths["pptx"] = os.path.join(directory, PROBE_FILES[2])
    deck.save(paths["pptx"])
    return paths


def wmctrl_lines(http_server, requests):
    r = requests.post(http_server + "/execute", json={"command": ["wmctrl", "-l"], "shell": False},
                      timeout=60)
    r.raise_for_status()
    return [l for l in (r.json().get("output") or "").splitlines() if l.strip()]


def part_a(make_env, requests, report):
    env = make_env()
    out = {"runtimeImageDigest": getattr(env.provider, "image_digest", None), "files": []}
    report["openFile"] = out
    try:
        server = env.controller.http_server
        with tempfile.TemporaryDirectory() as tmp:
            local = make_probe_files(tmp)
            for ext, path in local.items():
                name = os.path.basename(path)
                guest = "/home/user/" + name
                env.setup_controller._upload_file_setup([{"local_path": path, "path": guest}])
                started = time.monotonic()
                r = requests.post(server + "/setup/open_file", json={"path": guest},
                                  timeout=OPEN_TIMEOUT_S + 30)
                entry = {"ext": ext, "path": guest, "status": r.status_code,
                         "body": r.text.strip()[:300],
                         "seconds": round(time.monotonic() - started, 1)}
                entry["wmctrl"] = [l for l in wmctrl_lines(server, requests) if name in l]
                entry["ok"] = r.status_code == 200 and bool(entry["wmctrl"])
                out["files"].append(entry)
    finally:
        env.close()
    return all(f["ok"] for f in out["files"]) and len(out["files"]) == 3


def part_b(make_env, osworld_parity, osworld, cache_root, report):
    sample = json.loads(SAMPLE.read_text(encoding="utf-8"))
    results = []
    report["setupOnly"] = results
    for task in sample["tasks"]:
        entry = {"taskId": task["taskId"], "domain": task["domain"], "steps": None, "ok": False,
                 "error": None}
        results.append(entry)
        config = osworld_parity.load_task(osworld, task)
        entry["steps"] = [c["type"] for c in config["config"]]
        started = time.monotonic()
        env = make_env()
        try:
            entry["runtimeImageDigest"] = getattr(env.provider, "image_digest", None)
            cache = os.path.join(cache_root, task["taskId"])
            os.makedirs(cache, exist_ok=True)  # as DesktopEnv._set_task_info does before setup
            env.setup_controller.reset_cache_dir(cache)
            entry["ok"] = env.setup_controller.setup(config["config"], False) is True
            opened = [c["parameters"]["path"] for c in config["config"] if c["type"] == "open"]
            if opened:
                lines = wmctrl_lines(env.controller.http_server, sys.modules["requests"])
                entry["wmctrl"] = [l for l in lines
                                   if any(os.path.splitext(os.path.basename(p))[0] in l
                                          for p in opened)]
        except Exception as exc:  # noqa: BLE001 - recorded, the probe continues
            entry["error"] = f"{type(exc).__name__}: {str(exc)[:400]}"
        finally:
            entry["seconds"] = round(time.monotonic() - started, 1)
            env.close()
    return all(r["ok"] for r in results) and len(results) == len(sample["tasks"])


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0], allow_abbrev=False)
    p.add_argument("--osworld", required=True)
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--skip-open-file", action="store_true")
    p.add_argument("--skip-setup", action="store_true")
    args = p.parse_args(argv)
    image = os.environ.get("MYCO_FLEET_IMAGE", "")
    if not re.fullmatch(r"[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}", image):
        p.exit(2, "REFUSED: IMAGE_NOT_DIGEST_PINNED\n")
    out = args.out.open("x", encoding="utf-8")
    sys.path[:0] = [str(FLEET), str(FLEET.parent)]
    import osworld_parity  # noqa: PLC0415
    import requests  # noqa: PLC0415

    osworld = os.path.abspath(args.osworld)
    if osworld_parity.git_head(osworld) != osworld_parity.OSWORLD_COMMIT:
        p.exit(2, "REFUSED: OSWORLD_NOT_AT_PIN\n")
    make_env = osworld_parity.real_env_factory(osworld, "myco-fleet")
    report = {"schema": "myco.fleet-setup-probe.v1", "startedAt": utc_now(), "imageRef": image,
              "osworldCommit": osworld_parity.OSWORLD_COMMIT, "openFile": None, "setupOnly": None}
    ok = True
    with out, tempfile.TemporaryDirectory() as cache_root:
        try:
            if not args.skip_open_file:
                ok = part_a(make_env, requests, report) and ok
            if not args.skip_setup:
                ok = part_b(make_env, osworld_parity, osworld, cache_root, report) and ok
        except Exception as exc:  # noqa: BLE001
            report["error"] = f"{type(exc).__name__}: {str(exc)[:400]}"
            ok = False
        report["verdict"] = "PASS" if ok else "FAIL"
        report["finishedAt"] = utc_now()
        json.dump(report, out, indent=2)
        out.write("\n")
    print(report["verdict"], flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
