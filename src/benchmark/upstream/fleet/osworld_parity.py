"""Parity harness: score scripted action sequences with upstream DesktopEnv.evaluate() (#741).

Lead ruling 14:05Z: before any live run, a pre-declared small sample of OSWorld LibreOffice
tasks (docs/benchmark/upstream/r1-parity-sample-v2.json from pre-registration v5; the first
sample, r1-parity-sample.json, is parity attempt 4's record) must score the same on the Myco fleet as
on OSWorld's reference environment, with the same scripted known-good and known-bad action
sequences on both, graded by the upstream evaluator, recorded per task. No model is involved.

For one environment, this script runs every sequence of every sample task (or one task) as
OSWorld's own loop would: ``DesktopEnv(provider_name=..., action_space="claude_computer_use")``,
``env.reset(task_config=task)`` (OSWorld's own setup steps), ``env.step(action)`` for each
scripted action (PythonController), then ``env.evaluate()`` (postconfig, getters, metric, the
FAIL-action rule). It appends one JSON record per (task, sequence) to ``--out``. The analysis is
``src/benchmark/upstream/parity.ts`` (``assessParity``).

  python3 -I osworld_parity.py --osworld <checkout at the pin, providers patch applied> \
      --env fleet --host-label "<host>" --out parity-fleet.jsonl [--task <id>]

``--env reference`` runs against OSWorld's guest image (utm-reference provider; stated
deviation, 15:21Z; plain QEMU with HVF from 2026-12-06 17:10Z, see below). It is refused unless ``--reference-approved`` names the comment that
approved the run: the reference run waits for Tiffany's OK and the ~40 GB disk question
(14:37Z ruling). Myco's tooling and CI never run either environment; the tests drive
``run_sequence`` and ``main`` with fakes.

The reference's hypervisor (round 2 of #1164, B1). The current pre-registration
(``R1_CURRENT_PREREG`` in src/benchmark/upstream/prereg.ts) names it in
``parity.reference.hypervisor``; from v4 (lead ruling 2026-12-06 17:10Z) that is plain QEMU with
HVF. ``--env reference`` is refused (``REFERENCE_HYPERVISOR_NOT_REGISTERED``) unless the
provider's mode (``MYCO_REFERENCE_HYPERVISOR``, unset meaning ``utm``) is the one registered, and
every reference record carries ``hypervisor``: the mode, and in QEMU mode QEMU's version line
and the SHA-256 of the image's vmdk descriptor (``MYCO_REFERENCE_IMAGE``).

OSWorld's guest recording updater (#1175, lead ruling 2026-12-07, option 1): at the pin every
``DesktopEnv`` boot and restore runs ``ensure_recording_server`` in the mode its
``recording_update`` argument names, falling back to ``OSWORLD_RECORDING_UPDATE`` and then
``auto`` (``desktop_env/desktop_env.py:106-141``); in ``auto`` it refuses the ARM reference
image's recording code. The updater touches only screen recording, which
``DesktopEnv.evaluate()`` never reads. The harness turns it ``off`` for BOTH arms, so both run
the same OSWorld code path: every ``DesktopEnv`` it builds gets ``recording_update="off"``
explicitly, a run is refused (``PARITY_RECORDING_UPDATE_MISMATCH``) when
``OSWORLD_RECORDING_UPDATE`` is set to anything else, and every record and run stamp carries
``recordingUpdate: "off"`` (``assessParity`` refuses a record without it).
"""

import argparse
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys

OSWORLD_COMMIT = "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f"
OSWORLD_REPO = "https://github.com/xlang-ai/OSWorld"
GRADER_VERSION = "osworld-desktopenv-evaluate@" + OSWORLD_COMMIT
LABEL = "LIVE-SCRIPTED"
PROVIDERS = {"fleet": "myco-fleet", "reference": "utm-reference"}
SEQUENCES = (("known-good", "knownGood"), ("known-bad", "knownBad"))
APPROVAL = re.compile(r"^https://github\.com/kodingcills/Myco/(pull|issues)/[0-9]+#issuecomment-[0-9]+$")
HERE = os.path.dirname(os.path.abspath(__file__))
# The OSWorld files a run's stamp records (the same keys as OSWORLD_HARNESS.files in
# src/benchmark/upstream/pins.ts; test/benchmark/osworld-fleet.test.ts checks they agree).
HARNESS_FILES = (
    "scripts/python/run_multienv_claude.py",
    "lib_run_single.py",
    "desktop_env/desktop_env.py",
    "desktop_env/controllers/python.py",
    "desktop_env/controllers/setup.py",
    "mm_agents/anthropic/main.py",
    "mm_agents/anthropic/utils.py",
    "desktop_env/providers/__init__.py",
    "desktop_env/providers/base.py",
    "desktop_env/server/__init__.py",
    "desktop_env/server/main.py",
    "desktop_env/server/pyxcursor.py",
    "desktop_env/server/screen_recording.py",
)
# The Myco files each environment's provider runs (repo-relative; pins.ts MYCO_FLEET).
FLEET_FILES = {
    "myco-fleet": (
        "src/benchmark/upstream/fleet/Dockerfile",
        "src/benchmark/upstream/fleet/run-user-bus.conf",
        "src/benchmark/upstream/fleet/vlcrc",
        "src/benchmark/upstream/fleet/code-no-sandbox.sh",
        "src/benchmark/upstream/fleet/start.sh",
        "src/benchmark/upstream/fleet/registrymodifications.xcu",
        "src/benchmark/upstream/fleet/requirements-fleet.txt",
        "src/benchmark/upstream/fleet/server.sha256",
        "src/benchmark/upstream/fleet/myco_fleet_provider.py",
        "src/benchmark/upstream/fleet/desktop_env_providers.patch",
    ),
    "utm-reference": (
        "src/benchmark/upstream/fleet/myco_fleet_provider.py",
        "src/benchmark/upstream/fleet/utm_reference_provider.py",
        "src/benchmark/upstream/fleet/desktop_env_providers.patch",
    ),
}
REPO_ROOT = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))
# The reference provider's mode switch and settings (utm_reference_provider.py; the tests check
# the names agree).
HYPERVISOR_ENV = "MYCO_REFERENCE_HYPERVISOR"
IMAGE_ENV = "MYCO_REFERENCE_IMAGE"
QEMU_ENV = "MYCO_REFERENCE_QEMU"
QEMU_BINARY = "/opt/homebrew/bin/qemu-system-aarch64"
# The pre-registered parity.reference.hypervisor text -> the provider mode it names
# (prereg.ts PARITY_REFERENCE_HYPERVISOR and PARITY_REFERENCE_HYPERVISOR_V4).
HYPERVISOR_MODES = {
    "UTM (QEMU with HVF)": "utm",
    "QEMU with HVF (plain qemu-system-aarch64, no UTM)": "qemu",
}
# #1175: OSWorld's recording updater mode for every DesktopEnv of both arms, and the variable
# upstream falls back to (desktop_env/desktop_env.py at the pin). parity.ts
# PARITY_RECORDING_UPDATE is the same value.
RECORDING_UPDATE = "off"
RECORDING_UPDATE_ENV = "OSWORLD_RECORDING_UPDATE"
PREREG_MODULE = "src/benchmark/upstream/prereg.ts"
CURRENT_PREREG = re.compile(r'^export const R1_CURRENT_PREREG = "([^"]+)";$', re.M)
# #1021: the Hugging Face asset pin (src/benchmark/upstream/hf_asset_pin.py). Every task config
# is pinned before env.reset, a real run installs the fetch guard, and the stamp records the pin.
UPSTREAM_DIR = os.path.dirname(HERE)
HF_PIN_MODULE = "src/benchmark/upstream/hf_asset_pin.py"
if UPSTREAM_DIR not in sys.path:
    sys.path.insert(0, UPSTREAM_DIR)
import hf_asset_pin  # noqa: E402
# R2 item 6 (#1308, lead ruling outer-20261214T1220Z-881deb30): two tasks are pinned per task, by
# SHA-256 and size (src/benchmark/upstream/hf_task_pins.py); every other task by hf_asset_pin as
# before. load_task pins through it and a real run installs its fetch guard.
import hf_task_pins  # noqa: E402


class ParityError(Exception):
    """The parity run cannot go ahead. The message is a code."""


def canonical_json(value):
    """The same canonical JSON as src/benchmark/upstream/prereg.ts canonicalJson."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sample_sha256(sample):
    return hashlib.sha256(canonical_json(sample).encode("utf-8")).hexdigest()


def sha256_file(path):
    if not os.path.isfile(path):
        return None
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def stamp(osworld_dir, commit, provider, image_digest):
    """What this run used: OSWorld's harness files and the provider's Myco files, by digest."""
    files = {}
    for rel in HARNESS_FILES:
        digest = sha256_file(os.path.join(osworld_dir, rel))
        if digest is not None:
            files[rel] = digest
    fleet = {}
    for rel in FLEET_FILES[provider]:
        digest = sha256_file(os.path.join(REPO_ROOT, rel))
        if digest is not None:
            fleet[rel] = digest
    hf_assets = {"repo": hf_asset_pin.HF_REPO, "revision": hf_asset_pin.HF_REVISION,
                 "moduleSha256": sha256_file(os.path.join(REPO_ROOT, HF_PIN_MODULE))}
    return {"repo": OSWORLD_REPO, "commit": commit, "files": files, "provider": provider,
            "imageDigest": image_digest, "fleetFiles": fleet, "hfAssets": hf_assets,
            "recordingUpdate": RECORDING_UPDATE}


def check_recording_update():
    """#1175: refuse a run whose environment names another recording updater mode. The harness
    passes ``recording_update="off"`` explicitly, so upstream never reads the variable; a
    conflicting value still means the operator expected something else, so nothing runs."""
    value = os.environ.get(RECORDING_UPDATE_ENV)
    if value is not None and value != RECORDING_UPDATE:
        raise ParityError("PARITY_RECORDING_UPDATE_MISMATCH")


def registered_reference_mode(repo_root=REPO_ROOT):
    """The hypervisor mode the current pre-registration registers for the reference."""
    try:
        with open(os.path.join(repo_root, PREREG_MODULE), encoding="utf-8") as f:
            found = CURRENT_PREREG.search(f.read())
        if found is None:
            raise ParityError("REFERENCE_HYPERVISOR_NOT_REGISTERED")
        with open(os.path.join(repo_root, found.group(1)), encoding="utf-8") as f:
            prereg = json.load(f)
        text = prereg["parity"]["reference"]["hypervisor"]
    except (OSError, ValueError, KeyError, TypeError):
        raise ParityError("REFERENCE_HYPERVISOR_NOT_REGISTERED") from None
    mode = HYPERVISOR_MODES.get(text) if isinstance(text, str) else None
    if mode is None:
        raise ParityError("REFERENCE_HYPERVISOR_NOT_REGISTERED")
    return mode


def provider_mode():
    """The reference provider's mode, read as the provider reads it (unset means utm)."""
    return os.environ.get(HYPERVISOR_ENV, "") or "utm"


def qemu_version(binary):
    """QEMU's first version line, or None."""
    try:
        done = subprocess.run([binary, "--version"], capture_output=True, text=True, timeout=30,
                              check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    line = done.stdout.splitlines()[0].strip() if done.returncode == 0 and done.stdout else ""
    return line or None


def reference_hypervisor(mode, version_of=qemu_version):
    """What each reference record says about the hypervisor that ran it."""
    out = {"mode": mode}
    if mode == "qemu":
        image = os.environ.get(IMAGE_ENV, "")
        digest = sha256_file(image) if os.path.isabs(image) else None
        if digest is None:
            raise ParityError("REFERENCE_IMAGE_MISSING")
        version = version_of(os.environ.get(QEMU_ENV, "") or QEMU_BINARY)
        if not version:
            raise ParityError("REFERENCE_QEMU_MISSING")
        out["qemuVersion"] = version
        out["imageDescriptorSha256"] = digest
    return out


def run_sequence(make_env, task_config, actions):
    """Run one scripted sequence through upstream's env; return (score or None, error code or None)."""
    env = make_env()
    try:
        env.reset(task_config=task_config)
        for action in actions:
            env.step(action)
        score = env.evaluate()
    except Exception:  # noqa: BLE001 - any failure is recorded as ungradable, never a score
        return None, "RUN_RAISED"
    finally:
        try:
            env.close()
        except Exception:  # noqa: BLE001
            pass
    if isinstance(score, bool) or not isinstance(score, (int, float)):
        return None, "SCORE_NOT_A_NUMBER"
    return float(score), None


def load_task(osworld_dir, task):
    path = os.path.join(osworld_dir, task["taskFile"])
    if sha256_file(path) != task["taskFileSha256"]:
        raise ParityError("TASK_FILE_CHANGED")
    with open(path, encoding="utf-8") as f:
        config = json.load(f)
    try:
        return hf_task_pins.pin_example(config)
    except hf_asset_pin.HfPinRefused as exc:
        raise ParityError(exc.code) from None


def records_for(sample, osworld_dir, env_name, make_env, host_label, image_digest, commit,
                task_id=None, now=None, hypervisor=None):
    provider = PROVIDERS[env_name]
    if env_name == "reference" and not (isinstance(hypervisor, dict)
                                        and hypervisor.get("mode") in HYPERVISOR_MODES.values()):
        raise ParityError("REFERENCE_HYPERVISOR_UNRECORDED")
    check_recording_update()
    run_stamp = stamp(osworld_dir, commit, provider, image_digest)
    digest = sample_sha256(sample)
    out = []
    tasks = [t for t in sample["tasks"] if task_id is None or t["taskId"] == task_id]
    if not tasks:
        raise ParityError("TASK_NOT_IN_SAMPLE")
    for task in tasks:
        config = load_task(osworld_dir, task)
        for sequence, key in SEQUENCES:
            score, error = run_sequence(make_env, config, task[key])
            record = {
                "schema": "myco.parity.record/1",
                "label": LABEL,
                "env": env_name,
                "provider": provider,
                "taskId": task["taskId"],
                "sequence": sequence,
                "score": score,
                "error": error,
                "graderVersion": GRADER_VERSION,
                "sampleSha256": digest,
                "hostLabel": host_label,
                "recordingUpdate": RECORDING_UPDATE,
                "at": (now or (lambda: datetime.datetime.now(datetime.timezone.utc)
                                .strftime("%Y-%m-%dT%H:%M:%SZ")))(),
                "stamp": run_stamp,
            }
            if env_name == "reference":
                record["hypervisor"] = dict(hypervisor)
            out.append(record)
    return out


def real_env_factory(osworld_dir, provider):
    """Upstream DesktopEnv with the patched provider registry. Imported only when running.
    Every env it makes has OSWorld's recording updater off (#1175), named explicitly."""
    check_recording_update()
    for path in (HERE, osworld_dir):
        if path not in sys.path:
            sys.path.insert(0, path)
    try:
        hf_task_pins.install_fetch_guard()
    except hf_asset_pin.HfPinRefused as exc:
        raise ParityError(exc.code) from None
    from desktop_env.desktop_env import DesktopEnv  # noqa: PLC0415 - only in a real run

    def make():
        return DesktopEnv(provider_name=provider, action_space="claude_computer_use",
                          screen_size=(1920, 1080), headless=True, os_type="Ubuntu",
                          require_a11y_tree=False, enable_proxy=False,
                          recording_update=RECORDING_UPDATE)
    return make


def git_head(osworld_dir):
    head = os.path.join(osworld_dir, ".git", "HEAD")
    if not os.path.isfile(head):
        return None
    with open(head, encoding="utf-8") as f:
        value = f.read().strip()
    return value if re.match(r"^[0-9a-f]{40}$", value) else None


def main(argv=None, make_env_for=real_env_factory, version_of=qemu_version, repo_root=REPO_ROOT):
    """``repo_root`` is where the current pre-registration is read (the tests point it at a
    stand-in repository); the command line has no way to name a mode or a pre-registration."""
    p = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    p.add_argument("--osworld", required=True)
    # The sample the current pre-registration (v5) pins: v2, lead ruling 2026-12-07. The first
    # sample stays as parity attempt 4's record; records carry the sample's hash and
    # assessParity refuses a record from any other sample (RECORD_OTHER_SAMPLE).
    p.add_argument("--sample", default=os.path.join(REPO_ROOT, "docs/benchmark/upstream/r1-parity-sample-v2.json"))
    p.add_argument("--env", required=True, choices=sorted(PROVIDERS))
    p.add_argument("--host-label", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--task", default=None)
    p.add_argument("--reference-approved", default=None)
    args = p.parse_args(argv)
    if args.env == "reference" and not APPROVAL.match(args.reference_approved or ""):
        raise ParityError("REFERENCE_RUN_NOT_APPROVED")
    if not args.host_label.strip():
        raise ParityError("HOST_UNLABELLED")
    check_recording_update()
    commit = git_head(args.osworld)
    if commit != OSWORLD_COMMIT:
        raise ParityError("OSWORLD_NOT_AT_PIN")
    image_digest = None
    if args.env == "fleet":
        ref = os.environ.get("MYCO_FLEET_IMAGE", "")
        image_digest = ref.rpartition("@")[2] if "@sha256:" in ref else None
        if image_digest is None:
            raise ParityError("IMAGE_NOT_DIGEST_PINNED")
    hypervisor = None
    if args.env == "reference":
        mode = provider_mode()
        if mode != registered_reference_mode(repo_root):
            raise ParityError("REFERENCE_HYPERVISOR_NOT_REGISTERED")
        hypervisor = reference_hypervisor(mode, version_of)
    with open(args.sample, encoding="utf-8") as f:
        sample = json.load(f)
    records = records_for(sample, args.osworld, args.env,
                          make_env_for(args.osworld, PROVIDERS[args.env]),
                          args.host_label, image_digest, commit, args.task,
                          hypervisor=hypervisor)
    with open(args.out, "a", encoding="utf-8") as f:
        for r in records:
            f.write(json.dumps(r, sort_keys=True) + "\n")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ParityError as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(2)
