"""Exercise scripts/r2-setup-check.py with fake desktops over every real R2 primary task config.

argv: the script, an OSWorld stand-in directory (the 35 primary task files at the pin, written
from the pinned snapshot by test/benchmark/r2-setup-check.test.ts, and a .git/HEAD at the pin),
and the R2 draft. No Docker, no VM, no network, no model: the desktops, the desktop server's
/execute and the VM lock path are fakes; osworld_parity (load_task, the task-file hash check and
the HF pins, hf_asset_pin and hf_task_pins) and the draft are real. Each fake desktop's guest
filesystem is a real temp directory that the config's own steps act on, so a path has the kind a
correct setup leaves there (round 2 F1: the earlier fake turned every opened path into a regular
file).

The fakes cannot serve the real bytes of hf_task_pins' 24 pinned files, so most tests give the
script FAKE_PINS: the same 24 URLs, pinned to the bytes the fake serves. Against the real 24
pins the fake's bytes are refused (test_the_real_task_pins_refuse_the_fakes_bytes), and the
real table is held against the published values in test/benchmark/hf_task_pins_check.py.
"""

from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import io
import json
import hashlib
import os
from pathlib import Path
import shlex
import shutil
import stat
import sys
from tempfile import TemporaryDirectory
import unittest

SCRIPT = Path(sys.argv.pop(1)).resolve()
OSWORLD = Path(sys.argv.pop(1)).resolve()
DRAFT = Path(sys.argv.pop(1)).resolve()
spec = importlib.util.spec_from_file_location("r2_setup_check", SCRIPT)
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)
parity = check.load_parity()
import hf_asset_pin as hf  # noqa: E402 - on sys.path once load_parity ran
import hf_task_pins as tp  # noqa: E402

DRAFT_JSON = json.loads(DRAFT.read_text(encoding="utf-8"))
PROVIDER = DRAFT_JSON["harness"]["provider"]
PRIMARY = [t for t in DRAFT_JSON["taskSelection"]["tasks"] if t["inPrimarySet"]]
IDS = [t["taskId"] for t in PRIMARY]
OTHER_DIGEST = "sha256:" + "e" * 64


# At the pin these two primary tasks name their Hugging Face assets at other revisions of the
# pinned dataset than hf_asset_pin.HF_REVISION (main refused them, HF_ASSET_REVISION_UNPINNED).
# Lead ruling outer-20261214T1220Z-881deb30: each is fetched at the revision below, every file
# pinned by SHA-256 and size (hf_task_pins).
HF_TASK_REVISION = {"47f7c0ce": "0e9ac70ded1ffb24ffb9c72cb20c16bcdcb6a836",
                    "881deb30": "249d2aa77e3e3d0c0220405b251236c376044f2f"}
HF_FETCH_REVISION = {"47f7c0ce": "e28460ae734cb1b33901d232cef8747c20ccd677",
                     "881deb30": "249d2aa77e3e3d0c0220405b251236c376044f2f"}


def raw_config(task_id):
    task = next(t for t in PRIMARY if t["taskId"] == task_id)
    return json.loads((OSWORLD / task["taskFile"]).read_text(encoding="utf-8"))


def expected_config(task_id):
    """The config the script hands to setup: HF-pinned (written here from the pin modules)."""
    return tp.pin_example(raw_config(task_id))


def downloaded_paths(steps):
    return [f["path"] for s in steps if s["type"] == "download" for f in s["parameters"]["files"]]


def opened_only_paths(steps):
    downloaded = downloaded_paths(steps)
    return [s["parameters"]["path"] for s in steps
            if s["type"] == "open" and s["parameters"]["path"] not in downloaded]


class Response:
    def __init__(self, body):
        self.body = body

    def raise_for_status(self):
        pass

    def json(self):
        return self.body


# Each fake desktop's guest filesystem is a real directory under GUESTS: a guest path P lives at
# <desktop root>/P. The image's home folders exist; everything else is made by the setup steps.
GUESTS = TemporaryDirectory(prefix="r2-setup-guests-")
IMAGE_DIRS = ("/home/user", "/home/user/Desktop", "/home/user/Documents")
DOWNLOAD_BYTES = 1234
SERVED = b"x" * DOWNLOAD_BYTES  # what the fake serves for every download, unless told otherwise
# The 24 pinned URLs of hf_task_pins, pinned to the bytes the fake serves (module docstring).
FAKE_PINS = {url: dict(pin, size=len(SERVED), sha256=hashlib.sha256(SERVED).hexdigest())
             for url, pin in tp.PINNED_URLS.items()}

# What the fake's unzip and tar write: an archive's contents are known only where a later step
# of the config uses a file from it (5df7b33a opens a PDF from book.zip). Other archives extract
# nothing; the setup check never looks inside them.
ARCHIVE_CONTENTS = {"/home/user/Desktop/book.zip": ["book/Spectral Graph Theory.pdf"]}

# The expected kind of every checked path that is not a non-empty regular file, read by hand
# from the 35 real configs (written here, not derived by the script). Every other downloaded or
# opened path of the primary set must be a "regular file".
NOT_A_FILE = {
    "881deb30": {"/home/user/Documents/Fundings/ecs": "directory"},  # mkdir -p, then open
    "20236825": {"/home/user/Desktop/bubbleSort.zip": "absent"},  # unzip ... && rm -rf
    "5df7b33a": {"/home/user/Desktop/book.zip": "absent"},  # unzip -q ... && rm
    "869de13e": {"/home/user/Desktop/2-if-for-array.zip": "absent",  # cd; unzip; rm -rf
                 "/home/user/Desktop/assign1-data3.zip": "absent"},
    "f7dfbef3": {"/home/user/Desktop/doc.tar.gz": "absent"},  # tar -zxf ... && rm
}


def gnu_kind(path):
    """GNU ``stat --format=%F|%s`` for a host path (no -L), or None if absent; portable."""
    try:
        st = os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):  # stat exits non-zero for both
        return None
    if stat.S_ISREG(st.st_mode):
        kind = "regular file" if st.st_size else "regular empty file"
    elif stat.S_ISDIR(st.st_mode):
        kind = "directory"
    elif stat.S_ISLNK(st.st_mode):
        kind = "symbolic link"
    else:
        kind = "other"
    return f"{kind}|{st.st_size}"


class Fleet:
    """Fake desktops. ``faults`` maps a task id prefix to one fault for that task's desktop;
    ``served`` maps a download URL to the bytes the fake serves for it (else SERVED)."""

    def __init__(self, faults=None, served=None):
        self.faults = faults or {}
        self.served = served or {}
        self.envs = []
        self.factory_calls = []
        self.current_task = None

    def make_env_for(self, osworld, provider):
        self.factory_calls.append((osworld, provider))
        fleet = self

        def make():
            env = FakeEnv(fleet, len(fleet.envs))
            fleet.envs.append(env)
            return env
        return make

    def fault(self, steps):
        # The task is recognised by its own (pinned) config, as the script passes it.
        for prefix, fault in self.faults.items():
            task_id = next(i for i in IDS if i.startswith(prefix))
            if steps == expected_config(task_id)["config"]:
                return fault
        return None

    def post(self, url, json, timeout):
        server, _, route = url.rpartition("/")
        assert route == "execute" and timeout > 0
        env = next(e for e in self.envs if e.controller.http_server == server)
        assert not env.closed, "stat after close"
        command = json["command"]
        assert json["shell"] is False, command
        if command[0] == "sha256sum":  # GNU sha256sum's "<hex>  <path>" line
            assert len(command) == 2, command
            env.sums.append(command[1])
            h = env.host(command[1])
            if not os.path.isfile(h):
                return Response({"returncode": 1, "output": "", "error": "No such file"})
            with open(h, "rb") as f:
                digest = hashlib.sha256(f.read()).hexdigest()
            return Response({"returncode": 0, "output": digest + "  " + command[1] + "\n"})
        assert command[:2] == ["stat", "--format=%F|%s"], command
        path = command[2]
        env.stats.append(path)
        out = gnu_kind(env.host(path))
        if out is None:
            return Response({"returncode": 1, "output": "", "error": "No such file"})
        return Response({"returncode": 0, "output": out + "\n"})


class FakeEnv:
    """A desktop whose guest filesystem is a real directory. download writes a file (its parent
    must exist, as on the desktop server); command and execute run the shell commands that make,
    remove or extract files (mkdir, rm, unzip, tar, cd), in order, stopping an && chain at the
    first failure, and ignore the rest (a GUI, a terminal, history); open needs an existing path
    and keeps its kind; launch and sleep touch no file."""

    def __init__(self, fleet, n):
        self.fleet = fleet
        self.provider = self
        self.setup_controller = self
        self.controller = self
        self.http_server = "http://fake-desktop-%d" % n
        self.image_digest = PROVIDER["imageDigest"]
        self.root = os.path.join(GUESTS.name, f"desktop-{id(fleet)}-{n}")
        for d in IMAGE_DIRS:
            os.makedirs(self.host(d))
        self.stats = []
        self.sums = []
        self.steps = None
        self.cache = None
        self.closed = False
        self.fault_name = None

    def host(self, guest_path):
        assert guest_path.startswith("/"), guest_path
        return os.path.join(self.root, guest_path.lstrip("/"))

    def reset_cache_dir(self, cache):
        assert os.path.isdir(cache)
        self.cache = cache

    def shell(self, step):
        cmd = step["parameters"]["command"]
        if isinstance(cmd, list) and cmd[:2] in (["/bin/bash", "-c"], ["bash", "-c"]):
            cmd = cmd[2]
        if isinstance(cmd, list):  # an argv, run as is
            self.run_argv(cmd, "/")
            return
        for line in cmd.split("\n"):
            tokens = shlex.split(line.replace("&&", " && ").replace(";", " ; "))
            cwd, ok, argv = "/", True, []
            for tok in tokens + [";"]:
                if tok not in ("&&", ";"):
                    argv.append(tok)
                    continue
                if argv and ok:
                    ok, cwd = self.run_argv(argv, cwd)
                argv = []
                if tok == ";":
                    ok = True

    def run_argv(self, argv, cwd):
        """One command; returns (succeeded, cwd after it)."""
        name, args = os.path.basename(argv[0]), argv[1:]
        opts = [a for a in args if a.startswith("-")]

        def guest(a):
            return os.path.normpath(os.path.join(cwd, a))
        if name == "cd":
            target = guest(args[0])
            return os.path.isdir(self.host(target)), target
        if name == "mkdir":
            for a in (a for a in args if not a.startswith("-")):
                os.makedirs(self.host(guest(a)), exist_ok="-p" in opts)
            return True, cwd
        if name == "rm":
            for a in (a for a in args if not a.startswith("-")):
                h = self.host(guest(a))
                if os.path.isdir(h) and not os.path.islink(h):
                    assert any("r" in o for o in opts), argv
                    shutil.rmtree(h)
                elif os.path.lexists(h):
                    os.unlink(h)
                elif not any("f" in o for o in opts):
                    return False, cwd
            return True, cwd
        if name in ("unzip", "tar"):
            rest = [a for a in args if not a.startswith("-")]
            if name == "unzip":
                archive = guest(rest[0])
                dest = guest(args[args.index("-d") + 1]) if "-d" in args else cwd
                if not os.path.isfile(self.host(archive)):
                    return False, cwd
                os.makedirs(self.host(dest), exist_ok=True)
            else:
                f_at = next(i for i, a in enumerate(args)
                            if a.startswith("-") and not a.startswith("--") and a.endswith("f"))
                archive = guest(args[f_at + 1])
                dest = guest(args[args.index("-C") + 1])
                if not (os.path.isfile(self.host(archive)) and os.path.isdir(self.host(dest))):
                    return False, cwd
            for member in ARCHIVE_CONTENTS.get(archive, []):
                h = self.host(os.path.join(dest, member))
                os.makedirs(os.path.dirname(h), exist_ok=True)
                with open(h, "w") as f:
                    f.write("x" * DOWNLOAD_BYTES)
            return True, cwd
        return True, cwd  # a GUI, a terminal, history: no file the check reads

    def setup(self, steps, use_proxy):
        assert use_proxy is False and self.cache is not None and not self.closed
        self.steps = steps
        self.fault_name = self.fleet.fault(steps)
        if self.fault_name == "raises":
            raise RuntimeError("download failed: private-detail-" + "x" * 400)
        if self.fault_name in tp.CODES:  # the parity layer's fetch guard refused the bytes
            raise hf.HfPinRefused(self.fault_name)
        for step in steps:
            if step["type"] == "download":
                for f in step["parameters"]["files"]:
                    # Every HF URL the desktop is asked to fetch is at hf_asset_pin's revision,
                    # or exactly one of hf_task_pins' pinned URLs.
                    if "huggingface" in f["url"]:
                        assert f["url"].startswith(hf.PINNED_PREFIX) or f["url"] in tp.PINNED_URLS, \
                            f["url"]
                    h = self.host(f["path"])
                    if not os.path.isdir(os.path.dirname(h)):
                        raise RuntimeError("download: no parent folder for " + f["path"])
                    with open(h, "wb") as out:
                        out.write(self.fleet.served.get(f["url"], SERVED))
            elif step["type"] in ("command", "execute"):
                self.shell(step)
            elif step["type"] == "open" and not os.path.lexists(
                    self.host(step["parameters"]["path"])):
                # OSWorld's open needs the path to exist; it makes nothing and keeps its kind.
                raise RuntimeError("open: no such path")
        self.apply_fault(steps)
        if self.fault_name == "false":
            return False
        if self.fault_name == "none":
            return None
        if self.fault_name == "truthy":
            return 1
        return True

    def apply_fault(self, steps):
        f = self.fault_name
        downloaded = downloaded_paths(steps)
        if f == "missing":
            # The last downloaded path the config keeps is gone after setup.
            os.unlink(self.host([p for p in downloaded if os.path.lexists(self.host(p))][-1]))
        elif f in ("directory", "symlink", "empty"):
            # The setup left a directory, a symlink or a 0-byte file at its first download.
            h = self.host(downloaded[0])
            os.unlink(h)
            if f == "directory":
                os.mkdir(h)
            elif f == "symlink":
                os.symlink(self.host(downloaded[-1]) if len(downloaded) > 1 else self.root, h)
            else:
                open(h, "w").close()
        elif f == "open missing":
            # A path the setup only opens (no download writes it) is absent afterwards.
            os.unlink(self.host(opened_only_paths(steps)[-1]))
        elif f == "not removed":
            # A downloaded archive the config removes is still there afterwards.
            h = self.host(next(p for p in downloaded if not os.path.lexists(self.host(p))))
            with open(h, "w") as out:
                out.write("x")
        elif f == "directory as file":
            # The directory the config made and opens is a regular file afterwards.
            h = self.host(opened_only_paths(steps)[-1])
            shutil.rmtree(h)
            with open(h, "w") as out:
                out.write("x" * DOWNLOAD_BYTES)

    def close(self):
        self.closed = True
        if self.fault_name == "close raises":
            raise RuntimeError("cleanup")


def duplicate_primary_id(draft):
    primary = [t for t in draft["taskSelection"]["tasks"] if t["inPrimarySet"]]
    primary[1]["taskId"] = primary[0]["taskId"]


class SetupCheckTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.out = self.tmp / "report.json"
        self.lock_path = self.tmp / "vm.lock"
        self.old_env = dict(os.environ)
        self.addCleanup(self.restore_env)
        os.environ["MYCO_FLEET_IMAGE"] = PROVIDER["imageRef"]
        os.environ["MYCO_VM_LOCK_PATH"] = str(self.lock_path)
        os.environ.pop("OSWORLD_RECORDING_UPDATE", None)

    def restore_env(self):
        os.environ.clear()
        os.environ.update(self.old_env)

    def run_check(self, fleet, osworld=OSWORLD, draft=DRAFT, out=None, parity_module=parity,
                  asset_pins=FAKE_PINS):
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = check.main(["--osworld", str(osworld), "--out", str(out or self.out)],
                              draft_path=draft, make_env_for=fleet.make_env_for, post=fleet.post,
                              parity=parity_module, asset_pins=asset_pins)
        return code, stdout.getvalue(), stderr.getvalue()

    def report(self):
        return json.loads(self.out.read_text(encoding="utf-8"))

    def test_every_primary_task_passes_with_every_file_checked(self):
        fleet = Fleet()
        code, stdout, _ = self.run_check(fleet)
        r = self.report()
        self.assertEqual(code, 0, [(t["taskId"][:8], t["codes"], t["error"], t["files"])
                                   for t in r["tasks"] if t["status"] != "pass"])
        self.assertEqual(stdout.split()[:2], ["PASS", "35/35"])
        self.assertEqual(r["schema"], "myco.r2-setup-check/1")
        self.assertEqual(r["verdict"], "PASS")
        self.assertEqual((r["passed"], r["failed"], r["taskCount"]), (35, 0, 35))
        self.assertEqual([t["taskId"] for t in r["tasks"]], IDS)
        self.assertEqual(r["imageRef"], PROVIDER["imageRef"])
        self.assertEqual(r["imageDigest"], PROVIDER["imageDigest"])
        self.assertEqual(r["osworldCommit"], parity.OSWORLD_COMMIT)
        self.assertEqual(r["recordingUpdate"], "off")
        self.assertEqual(fleet.factory_calls, [(str(OSWORLD), "myco-fleet")])
        # One fresh desktop per task, each closed; each ran exactly its task's pinned config.
        self.assertEqual(len(fleet.envs), 35)
        self.assertTrue(all(e.closed for e in fleet.envs))
        for task, env, rec in zip(PRIMARY, fleet.envs, r["tasks"]):
            pinned = expected_config(task["taskId"])["config"]
            self.assertEqual(env.steps, pinned)
            self.assertEqual(rec["steps"], [s["type"] for s in pinned])
            want = []
            for s in pinned:
                paths = ([f["path"] for f in s["parameters"]["files"]] if s["type"] == "download"
                         else [s["parameters"]["path"]] if s["type"] == "open" else [])
                want += [p for p in paths if p not in want]
            self.assertEqual(env.stats, want, task["taskId"])
            self.assertEqual([f["path"] for f in rec["files"]], want)
            # Step 4: every downloaded file at one of hf_task_pins' URLs was hashed, nothing else.
            self.assertEqual(env.sums, [f["path"] for s in pinned if s["type"] == "download"
                                        for f in s["parameters"]["files"]
                                        if f["url"] in tp.PINNED_URLS], task["taskId"])
            self.assertEqual(bool(env.sums), task["taskId"][:8] in HF_FETCH_REVISION)
            # Each path is of the kind the config leaves there (NOT_A_FILE, read by hand).
            kinds = NOT_A_FILE.get(task["taskId"][:8], {})
            for f in rec["files"]:
                exp = kinds.get(f["path"], "regular file")
                self.assertEqual((f["expected"], f["ok"]), (exp, True), f)
                self.assertEqual(f["kind"], None if exp == "absent" else exp, f)
                if exp == "regular file":
                    self.assertEqual(f["bytes"], DOWNLOAD_BYTES, f)
            self.assertEqual((rec["status"], rec["codes"], rec["setupReturned"]), ("pass", [], True))
            self.assertEqual(rec["taskFileSha256"], task["taskFileSha256"])
            self.assertEqual(rec["runtimeImageDigest"], PROVIDER["imageDigest"])
        # Every step type the primary set uses reached the fake, and both checked kinds did.
        types = {s for e in fleet.envs for s in (x["type"] for x in e.steps)}
        self.assertTrue({"download", "open", "launch", "execute", "command", "sleep"} <= types)
        self.assertGreater(sum(len(t["files"]) for t in r["tasks"]), 35)
        # A task with no setup steps passes with nothing to check (none hidden, none invented).
        empty = [t for t in r["tasks"] if t["steps"] == []]
        self.assertTrue(all(t["files"] == [] and t["status"] == "pass" for t in empty))
        # Every hand-read non-file path was checked, as that kind.
        seen = {(t["taskId"][:8], f["path"]): f["expected"] for t in r["tasks"] for f in t["files"]}
        for prefix, kinds in NOT_A_FILE.items():
            for path, exp in kinds.items():
                self.assertEqual(seen.get((prefix, path)), exp, (prefix, path))
        # The report is tied to this draft and this primary set (computed here, not by the script).
        self.assertEqual(r["draftSha256"], hashlib.sha256(DRAFT.read_bytes()).hexdigest())
        ids_and_files = [[t["taskId"], t["taskFileSha256"]] for t in PRIMARY]
        self.assertEqual(r["primarySetSha256"], hashlib.sha256(json.dumps(
            ids_and_files, sort_keys=True, separators=(",", ":")).encode()).hexdigest())
        for stamp in ("startedAt", "finishedAt"):
            self.assertRegex(r[stamp], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertLessEqual(r["startedAt"], r["finishedAt"])
        # The lock file names this driver; the run released it.
        self.assertRegex(self.lock_path.read_text(), r"^\d+ r2-setup-check\n$")

    def test_check_task_passes_every_real_primary_config_on_a_correct_setup(self):
        # check_task itself, on each of the 35 real configs from the pinned snapshot, through the
        # real loader and the filesystem-backed fake: a correct setup passes, 47f7c0ce and
        # 881deb30 included (main refused both, HF_ASSET_REVISION_UNPINNED).
        fleet = Fleet()
        make = fleet.make_env_for(str(OSWORLD), "myco-fleet")
        with TemporaryDirectory() as cache_root:
            for task in PRIMARY:
                rec = check.check_task(task, str(OSWORLD), make, parity, fleet.post,
                                       PROVIDER["imageDigest"], cache_root, FAKE_PINS)
                self.assertEqual((rec["status"], rec["codes"]), ("pass", []),
                                 (task["taskId"][:8], rec["files"], rec["error"]))
                kinds = NOT_A_FILE.get(task["taskId"][:8], {})
                self.assertEqual({f["path"]: f["expected"] for f in rec["files"]
                                  if f["expected"] != "regular file"}, kinds)
        self.assertEqual(len(fleet.envs), 35)
        self.assertTrue(all(e.closed for e in fleet.envs))
        # 881deb30's opened directory is a directory on the fake, as it is on the desktop.
        rec = next(f for e in fleet.envs for f in [e] if e.steps and any(
            s["type"] == "open" and s["parameters"]["path"].endswith("/Fundings/ecs")
            for s in e.steps))
        self.assertTrue(os.path.isdir(rec.host("/home/user/Documents/Fundings/ecs")))

    def test_the_two_task_pinned_tasks_fetch_their_pinned_revisions_and_pass(self):
        # The repro (#1308): main's real load_task refused 47f7c0ce and 881deb30
        # (HF_ASSET_REVISION_UNPINNED, before any desktop). Now each runs on a desktop, fetches
        # its files at the ruled revision only (47f7c0ce at e28460ae, never its own 0e9ac70d;
        # 881deb30 at its own 249d2aa7, never e28460ae), and passes when every pinned file on the
        # desktop has its pin's size and SHA-256.
        fleet = Fleet()
        make = fleet.make_env_for(str(OSWORLD), "myco-fleet")
        with TemporaryDirectory() as cache_root:
            for prefix in HF_FETCH_REVISION:
                task = next(t for t in PRIMARY if t["taskId"].startswith(prefix))
                rec = check.check_task(task, str(OSWORLD), make, parity, fleet.post,
                                       PROVIDER["imageDigest"], cache_root, FAKE_PINS)
                self.assertEqual((rec["status"], rec["codes"], rec["setupReturned"]),
                                 ("pass", [], True), (prefix, rec["error"]))
                env = fleet.envs[-1]
                urls = [f["url"] for s in env.steps if s["type"] == "download"
                        for f in s["parameters"]["files"]]
                raw = json.dumps(raw_config(task["taskId"]))
                self.assertIn("/resolve/" + HF_TASK_REVISION[prefix] + "/", raw)
                self.assertNotIn("/resolve/" + HF_TASK_REVISION[prefix] + "/", json.dumps(env.steps)
                                 if HF_TASK_REVISION[prefix] != HF_FETCH_REVISION[prefix] else "")
                self.assertTrue(urls)
                for url in urls:
                    self.assertIn(url, tp.PINNED_URLS)
                    self.assertTrue(url.startswith(tp.RESOLVE + HF_FETCH_REVISION[prefix]
                                                   + "/multi_apps/" + task["taskId"] + "/"), url)
                self.assertEqual(env.sums, [f["path"] for s in env.steps if s["type"] == "download"
                                            for f in s["parameters"]["files"]])
        self.assertEqual(len(fleet.envs), 2)
        # 881deb30's expected output is never the e28460ae copy (it differs there).
        gt = tp.pinned_url(HF_FETCH_REVISION["881deb30"], next(i for i in IDS if i.startswith(
            "881deb30")), "supported_rate_gt.xlsx")
        self.assertIn(gt, tp.PINNED_URLS)
        self.assertNotIn(gt.replace(HF_FETCH_REVISION["881deb30"], hf.HF_REVISION), tp.PINNED_URLS)
        self.assertEqual(tp.pin_example(raw_config(gt.split("/")[-2]))["evaluator"]["expected"]
                         ["path"], gt)

    def test_the_real_task_pins_refuse_the_fakes_bytes(self):
        # Against the real 24 pins, the fake's 1234-byte files are not the pinned files: both
        # tasks fail HF_ASSET_SIZE_MISMATCH on the desktop, and the run is a FAIL. Never scored.
        fleet = Fleet()
        code, stdout, _ = self.run_check(fleet, asset_pins=None)
        self.assertEqual(code, 1)
        self.assertEqual(stdout.split(), ["FAIL", "33/35", "47f7c0ce", "881deb30"])
        failed = [(t["taskId"][:8], t["codes"], t["setupReturned"]) for t in self.report()["tasks"]
                  if t["status"] != "pass"]
        self.assertEqual(failed, [("47f7c0ce", ["HF_ASSET_SIZE_MISMATCH"], True),
                                  ("881deb30", ["HF_ASSET_SIZE_MISMATCH"], True)])
        self.assertEqual(len(fleet.envs), 35)

    def test_a_pinned_file_that_drifts_is_refused(self):
        # Wrong bytes of the right size: HF_ASSET_SHA256_MISMATCH. A wrong size:
        # HF_ASSET_SIZE_MISMATCH (the size is judged first; no hash is asked for then). The
        # fetch guard refusing either during setup keeps its code. Each fails only its task.
        ids = {p: next(i for i in IDS if i.startswith(p)) for p in HF_FETCH_REVISION}
        mp4 = tp.pinned_url(HF_FETCH_REVISION["47f7c0ce"], ids["47f7c0ce"], "landscape.mp4")
        pdf = tp.pinned_url(HF_FETCH_REVISION["881deb30"], ids["881deb30"], "ecs15.pdf")
        for served, want in (({mp4: b"y" * DOWNLOAD_BYTES}, {"47f7c0ce": "HF_ASSET_SHA256_MISMATCH"}),
                             ({pdf: SERVED[:-1]}, {"881deb30": "HF_ASSET_SIZE_MISMATCH"}),
                             ({mp4: SERVED + b"x", pdf: b"z" * DOWNLOAD_BYTES},
                              {"47f7c0ce": "HF_ASSET_SIZE_MISMATCH",
                               "881deb30": "HF_ASSET_SHA256_MISMATCH"})):
            fleet = Fleet(served=served)
            code, stdout, _ = self.run_check(fleet)
            self.assertEqual((code, stdout.split()[:2]), (1, ["FAIL", f"{35 - len(want)}/35"]))
            by = {t["taskId"][:8]: t for t in self.report()["tasks"]}
            for prefix, t in by.items():
                if prefix in want:
                    self.assertEqual((t["status"], t["codes"], t["setupReturned"]),
                                     ("fail", [want[prefix]], True), prefix)
                    # The file is there, of its kind: only the pin refuses it.
                    self.assertTrue(all(f["ok"] for f in t["files"]), t["files"])
                else:
                    self.assertEqual(t["status"], "pass", prefix)
            env = next(e for e in fleet.envs if e.steps and any(
                s["type"] == "download" and any(f["url"] == pdf for f in s["parameters"]["files"])
                for s in e.steps))
            hashed = "/home/user/Documents/Fundings/ecs/ecs15.pdf" in env.sums
            self.assertEqual(hashed, len(served.get(pdf, SERVED)) == DOWNLOAD_BYTES, served.keys())
            self.out.unlink()
        for code_ in (tp.SIZE_MISMATCH, tp.SHA256_MISMATCH):
            fleet = Fleet({"881deb30": code_})
            code, stdout, _ = self.run_check(fleet)
            self.assertEqual((code, stdout.split()), (1, ["FAIL", "34/35", "881deb30"]))
            rec = next(t for t in self.report()["tasks"] if t["taskId"].startswith("881deb30"))
            self.assertEqual((rec["codes"], rec["setupReturned"]), ([code_], None))
            self.assertTrue(rec["error"].startswith("HfPinRefused: " + code_), rec["error"])
            self.out.unlink()
        # Any other refusal during setup stays SETUP_RAISED.
        fleet = Fleet({"881deb30": "raises"})
        self.run_check(fleet)
        rec = next(t for t in self.report()["tasks"] if t["taskId"].startswith("881deb30"))
        self.assertEqual(rec["codes"], ["SETUP_RAISED"])

    def test_a_broken_setup_fails_its_task_and_the_run_and_the_rest_still_run(self):
        faults = {"00fa164e": "false", "1f18aa87": "raises", "d9b7c649": "missing",
                  "eb303e01": "none", "7f35355e": "close raises", "51f5801c": "truthy"}
        fleet = Fleet(faults)
        code, stdout, _ = self.run_check(fleet)
        self.assertEqual(code, 1)
        self.assertEqual(stdout.split()[:2], ["FAIL", "30/35"])
        r = self.report()
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual((r["passed"], r["failed"]), (30, 5))
        # A truthy return that is not True is not a successful setup.
        self.assertEqual((by_id := {t["taskId"][:8]: t for t in r["tasks"]})["51f5801c"]["codes"],
                         ["SETUP_RETURNED_FALSE"])
        self.assertEqual(by_id["51f5801c"]["setupReturned"], "1")
        self.assertEqual(len(fleet.envs), 35)
        self.assertTrue(all(e.closed for e in fleet.envs))
        by = {t["taskId"][:8]: t for t in r["tasks"]}
        self.assertEqual((by["00fa164e"]["status"], by["00fa164e"]["codes"]),
                         ("fail", ["SETUP_RETURNED_FALSE"]))
        self.assertEqual(by["00fa164e"]["setupReturned"], False)
        self.assertEqual(by["eb303e01"]["codes"], ["SETUP_RETURNED_FALSE"])
        self.assertEqual(by["eb303e01"]["setupReturned"], "None")
        self.assertEqual(by["1f18aa87"]["codes"], ["SETUP_RAISED"])
        self.assertTrue(by["1f18aa87"]["error"].startswith("RuntimeError: download failed"))
        self.assertLessEqual(len(by["1f18aa87"]["error"]), 230)
        missing = by["d9b7c649"]
        self.assertEqual((missing["status"], missing["codes"]), ("fail", ["FILE_MISSING"]))
        self.assertEqual([(f["ok"], f["kind"]) for f in missing["files"]], [(False, None)])
        # A desktop that fails to close is reported, but its setup result stands.
        self.assertEqual((by["7f35355e"]["status"], by["7f35355e"]["closeError"]),
                         ("pass", "RuntimeError"))
        for t in r["tasks"]:
            if t["taskId"][:8] not in faults:
                self.assertEqual(t["status"], "pass", t["taskId"])

    def test_a_directory_or_an_absent_opened_file_fails_file_missing(self):
        # "Must be a regular file": a directory at a downloaded path is not present. And an
        # opened path that no download writes, absent after setup, fails the same way.
        configs = {i: expected_config(i)["config"] for i in IDS}
        dir_task = next(i for i in IDS if downloaded_paths(configs[i]))
        open_task = next((i for i in IDS if i != dir_task and opened_only_paths(configs[i])), None)
        self.assertIsNotNone(open_task, "no primary task opens a path it does not download")
        fleet = Fleet({dir_task: "directory", open_task: "open missing"})
        code, stdout, _ = self.run_check(fleet)
        self.assertEqual(code, 1)
        self.assertEqual(stdout.split()[:2], ["FAIL", "33/35"])
        by = {t["taskId"]: t for t in self.report()["tasks"]}
        for task_id, path, kind in (
                (dir_task, downloaded_paths(configs[dir_task])[0], "directory"),
                (open_task, opened_only_paths(configs[open_task])[-1], None)):
            rec = by[task_id]
            self.assertEqual((rec["status"], rec["codes"], rec["setupReturned"]),
                             ("fail", ["FILE_MISSING"], True), task_id)
            bad = [f for f in rec["files"] if not f["ok"]]
            self.assertEqual([(f["path"], f["expected"], f["kind"]) for f in bad],
                             [(path, "regular file", kind)])
            self.assertEqual(bad[0]["bytes"] is None, kind is None)
        for t in by.values():
            if t["taskId"] not in (dir_task, open_task):
                self.assertEqual(t["status"], "pass", t["taskId"])

    def test_each_path_must_be_the_kind_its_config_leaves(self):
        # A symlink or a 0-byte file where a file is expected; a file where the config's own
        # mkdir made the directory it opens (881deb30); an archive the config removes, still there.
        faults = {"02ce9a50": "symlink", "09a37c51": "empty", "881deb30": "directory as file",
                  "f7dfbef3": "not removed"}
        fleet = Fleet(faults)
        code, stdout, _ = self.run_check(fleet)
        self.assertEqual((code, stdout.split()[:2]), (1, ["FAIL", "31/35"]))
        by = {t["taskId"][:8]: t for t in self.report()["tasks"]}
        want = {
            "02ce9a50": ("FILE_MISSING", "/home/user/Desktop/top-10-linux-commands-for-newbies.docx",
                         "regular file", "symbolic link"),
            "09a37c51": ("FILE_MISSING", "/home/user/Desktop/requirment.docx", "regular file",
                         "regular empty file"),
            "881deb30": ("FILE_MISSING", "/home/user/Documents/Fundings/ecs", "directory",
                         "regular file"),
            "f7dfbef3": ("FILE_NOT_REMOVED", "/home/user/Desktop/doc.tar.gz", "absent",
                         "regular file"),
        }
        for prefix, (code_, path, exp, kind) in want.items():
            rec = by[prefix]
            self.assertEqual((rec["status"], rec["codes"], rec["setupReturned"]),
                             ("fail", [code_], True), prefix)
            f = next(f for f in rec["files"] if f["path"] == path)
            self.assertEqual((f["expected"], f["ok"], f["kind"]), (exp, False, kind), prefix)
        for prefix, t in by.items():
            if prefix not in faults:
                self.assertEqual(t["status"], "pass", prefix)

    def test_a_config_the_rule_cannot_read_fails_before_any_desktop(self):
        task = PRIMARY[0]
        for command in (["/bin/bash", "-c", "rm -rf build.zip"],  # relative, no cd before it
                        "rm ~/x.zip", "rm /home/user/*.zip", "rm $HOME/x", "rm '/home/user/x"):
            class Stub:
                ParityError = parity.ParityError

                def load_task(self, osworld, t, command=command):
                    return {"config": [{"type": "execute", "parameters": {"command": command}}]}
            fleet = Fleet()
            with TemporaryDirectory() as cache_root:
                rec = check.check_task(task, str(OSWORLD), fleet.make_env_for("", ""), Stub(),
                                       fleet.post, PROVIDER["imageDigest"], cache_root)
            self.assertEqual((rec["status"], rec["codes"]), ("fail", ["CONFIG_UNREADABLE"]), command)
            self.assertTrue(rec["error"].startswith("ValueError: "), rec["error"])
            self.assertEqual(fleet.envs, [], command)

    def test_a_desktop_on_another_image_fails_without_running_setup(self):
        # Another digest, a None digest, or no image_digest attribute at all (the script reads
        # it with a None default): each fails that task before setup runs.
        for variant in ("other", "none", "unset"):
            fleet = Fleet()
            real = fleet.make_env_for

            def other_image(osworld, provider, fleet=fleet, real=real, variant=variant):
                make = real(osworld, provider)

                def wrong():
                    env = make()
                    if len(fleet.envs) == 3:
                        if variant == "other":
                            env.image_digest = OTHER_DIGEST
                        elif variant == "none":
                            env.image_digest = None
                        else:
                            del env.image_digest
                    return env
                return wrong
            fleet.make_env_for = other_image
            code, _, _ = self.run_check(fleet)
            self.assertEqual(code, 1, variant)
            r = self.report()
            third = r["tasks"][2]
            want = OTHER_DIGEST if variant == "other" else None
            self.assertEqual((third["status"], third["codes"], third["runtimeImageDigest"]),
                             ("fail", ["IMAGE_DIGEST_MISMATCH"], want), variant)
            self.assertEqual((r["passed"], r["failed"]), (34, 1), variant)
            self.assertIsNone(fleet.envs[2].steps)
            self.assertIsNone(fleet.envs[2].cache)
            self.assertTrue(fleet.envs[2].closed)
            self.out.unlink()

    def test_a_changed_task_file_fails_that_task_before_any_desktop(self):
        osworld = self.tmp / "osworld"
        shutil.copytree(OSWORLD, osworld)
        changed = osworld / PRIMARY[4]["taskFile"]
        changed.write_bytes(changed.read_bytes() + b"\n")
        fleet = Fleet()
        code, _, _ = self.run_check(fleet, osworld=osworld)
        self.assertEqual(code, 1)
        rec = self.report()["tasks"][4]
        self.assertEqual((rec["status"], rec["codes"]), ("fail", ["TASK_FILE_CHANGED"]))
        self.assertEqual(len(fleet.envs), 34)

    def test_refusals_start_no_desktop_and_write_no_report(self):
        def refused(code, stderr, name):
            self.assertEqual(code, 2)
            self.assertEqual(stderr.strip(), "REFUSED: " + name)

        repo, _, digest = PROVIDER["imageRef"].partition("@")
        self.assertEqual(digest, PROVIDER["imageDigest"])
        for image in ("", PROVIDER["imageRef"].replace("c9d4", "c9d5"),
                      "myco-osworld-desktop:local", PROVIDER["imageRef"] + " ",
                      # The pinned digest under another repository name: not exactly imageRef.
                      "other-repo@" + digest, "docker.io/library/" + repo + "@" + digest):
            os.environ["MYCO_FLEET_IMAGE"] = image
            fleet = Fleet()
            code, _, err = self.run_check(fleet)
            refused(code, err, "IMAGE_NOT_R2_PIN")
            self.assertEqual((fleet.envs, fleet.factory_calls), ([], []))
            self.assertFalse(self.out.exists())
        os.environ["MYCO_FLEET_IMAGE"] = PROVIDER["imageRef"]

        # OSWorld not at the pin.
        osworld = self.tmp / "osworld-elsewhere"
        shutil.copytree(OSWORLD, osworld)
        (osworld / ".git/HEAD").write_text("f" * 40 + "\n")
        fleet = Fleet()
        refused(*self.run_check(fleet, osworld=osworld)[::2], "OSWORLD_NOT_AT_PIN")
        self.assertEqual(fleet.envs, [])

        # The draft's primary set is not the ruled 35 tasks.
        for mutate in (
            lambda d: d["taskSelection"]["tasks"][0].update(inPrimarySet=not d["taskSelection"]["tasks"][0]["inPrimarySet"]),
            lambda d: d["taskSelection"]["primaryRule"].update(count=34),
            lambda d: next(i for i in d["openItems"] if i["item"] == 3)["ruling"].update(taskSet="fallback"),
            lambda d: next(i for i in d["openItems"] if i["item"] == 3)["ruling"].update(tasks=34),
            lambda d: next(t for t in d["taskSelection"]["tasks"] if t["inPrimarySet"]).update(
                excluded=True),
            # 35 primary entries, but one id twice (the second primary entry takes the first's id).
            duplicate_primary_id,
        ):
            d = json.loads(DRAFT.read_text(encoding="utf-8"))
            mutate(d)
            draft = self.tmp / "draft.json"
            draft.write_text(json.dumps(d), encoding="utf-8")
            fleet = Fleet()
            refused(*self.run_check(fleet, draft=draft)[::2], "PRIMARY_SET_DRIFT")
            self.assertEqual(fleet.envs, [])

        # The recording updater named otherwise in the environment: the real factory refuses
        # before it imports anything, and no report is written.
        os.environ["OSWORLD_RECORDING_UPDATE"] = "auto"
        fleet = Fleet()
        fleet.make_env_for = parity.real_env_factory
        refused(*self.run_check(fleet)[::2], "PARITY_RECORDING_UPDATE_MISMATCH")
        self.assertFalse(self.out.exists())
        os.environ.pop("OSWORLD_RECORDING_UPDATE")

        # An existing report is never overwritten.
        self.out.write_text("earlier")
        fleet = Fleet()
        refused(*self.run_check(fleet)[::2], "OUTPUT_EXISTS")
        self.assertEqual(self.out.read_text(), "earlier")
        self.assertEqual(fleet.envs, [])

    def test_the_vm_lock_held_elsewhere_refuses(self):
        import fcntl  # noqa: PLC0415

        with open(self.lock_path, "a+") as held:
            fcntl.flock(held.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            fleet = Fleet()
            code, _, err = self.run_check(fleet)
            self.assertEqual((code, err.strip()), (2, "REFUSED: VM_LOCKED"))
            self.assertEqual(fleet.envs, [])
            self.assertFalse(self.out.exists())

    def test_expected_files_derives_each_kind_from_the_config_steps(self):
        def dl(*paths):
            return {"type": "download",
                    "parameters": {"files": [{"url": "u", "path": p} for p in paths]}}

        def op(path):
            return {"type": "open", "parameters": {"path": path}}

        def sh(command, kind="execute"):
            return {"type": kind, "parameters": {"command": command}}

        steps = [
            sh(["mkdir", "-p", "/home/user/x/"], "command"),
            dl("/a", "/b c", "/z/k.zip", "/z/t.tgz", "/home/user/tree/f"),
            op("/a"),
            {"type": "launch", "parameters": {"command": ["vlc", "/d"]}},
            op("/e"),
            op("/home/user/x"),  # made by mkdir: a directory
            op("/home/user"),  # an ancestor mkdir -p leaves: a directory
            sh(["/bin/bash", "-c", "cd /z && unzip -q k.zip -d out && rm -rf k.zip"]),
            op("/z/out"),  # an unzip -d destination: a directory
            sh(["tar", "-xzvf", "/z/t.tgz", "-C", "/home/user/proj"]),
            op("/home/user/proj"),  # a tar -C destination: a directory
            sh("export A='x;y'\nrm -r /home/user/tree; echo done", "command"),
            op("/home/user/later"),  # nothing made it: a regular file
            sh(["mkdir", "/home/user/later"]),  # after the open: does not change it
        ]
        self.assertEqual(check.expected_files(steps), [
            ("/a", "regular file"), ("/b c", "regular file"), ("/z/k.zip", "absent"),
            ("/z/t.tgz", "regular file"), ("/home/user/tree/f", "absent"),
            ("/e", "regular file"), ("/home/user/x", "directory"), ("/home/user", "directory"),
            ("/z/out", "directory"), ("/home/user/proj", "directory"),
            ("/home/user/later", "regular file"),
        ])
        self.assertEqual(check.expected_files([]), [])
        # An opened, downloaded path stays a file even under a made directory's name.
        self.assertEqual(check.expected_files([sh(["mkdir", "/q"]), dl("/q/f"), op("/q/f")]),
                         [("/q/f", "regular file")])
        # A step the rule cannot read raises, so check_task fails the task (CONFIG_UNREADABLE).
        for bad in (["rm", "rel"], "rm ~/x", "rm /a/*", "cd $HOME", "rm '/a"):
            with self.assertRaises(ValueError, msg=bad):
                check.expected_files([sh(bad)])
        # A launch, a sleep or a terminal command never makes or removes a checked path.
        self.assertEqual(check.expected_files([dl("/a"), sh("history -c && echo > ~/.bash_history"),
                                               {"type": "launch",
                                                "parameters": {"command": "rm /a", "shell": True}}]),
                         [("/a", "regular file")])

    def test_kind_ok_holds_kind_and_size(self):
        F, D, A = check.FILE, check.DIRECTORY, check.ABSENT
        self.assertTrue(check.kind_ok(F, ("regular file", 1)))
        for found in (None, ("regular file", 0), ("regular empty file", 0), ("directory", 4096),
                      ("symbolic link", 9), ("regular file", None), ("fifo", 0)):
            self.assertFalse(check.kind_ok(F, found), found)
        self.assertTrue(check.kind_ok(D, ("directory", 4096)))
        for found in (None, ("regular file", 5), ("symbolic link", 9)):
            self.assertFalse(check.kind_ok(D, found), found)
        self.assertTrue(check.kind_ok(A, None))
        for found in (("regular file", 5), ("directory", 4096), ("regular empty file", 0)):
            self.assertFalse(check.kind_ok(A, found), found)


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]], verbosity=1)
