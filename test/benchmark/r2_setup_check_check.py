"""Exercise scripts/r2-setup-check.py with fake desktops over every real R2 primary task config.

argv: the script, an OSWorld stand-in directory (the 35 primary task files at the pin, written
from the pinned snapshot by test/benchmark/r2-setup-check.test.ts, and a .git/HEAD at the pin),
and the R2 draft. No Docker, no VM, no network, no model: the desktops, the desktop server's
/execute and the VM lock path are fakes; osworld_parity (load_task, the task-file hash check and
the HF pin) and the draft are real.
"""

from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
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

DRAFT_JSON = json.loads(DRAFT.read_text(encoding="utf-8"))
PROVIDER = DRAFT_JSON["harness"]["provider"]
PRIMARY = [t for t in DRAFT_JSON["taskSelection"]["tasks"] if t["inPrimarySet"]]
IDS = [t["taskId"] for t in PRIMARY]
OTHER_DIGEST = "sha256:" + "e" * 64


# At the pin these two primary tasks fetch their Hugging Face assets at other revisions of the
# pinned dataset than hf_asset_pin.HF_REVISION, so the real load_task refuses them
# (HF_ASSET_REVISION_UNPINNED) and the live setup check, as built, fails them.
# test_the_real_hf_pin_fails_two_tasks records that; the other tests use ParityShim, which
# lets only these two through unpinned, so the rest of the logic is tested over all 35 tasks.
HF_OTHER_REVISION = {"47f7c0ce": "0e9ac70ded1ffb24ffb9c72cb20c16bcdcb6a836",
                     "881deb30": "249d2aa77e3e3d0c0220405b251236c376044f2f"}


def raw_config(task_id):
    task = next(t for t in PRIMARY if t["taskId"] == task_id)
    return json.loads((OSWORLD / task["taskFile"]).read_text(encoding="utf-8"))


def expected_config(task_id):
    """The config the script hands to setup: HF-pinned, or raw for the two shimmed tasks."""
    raw = raw_config(task_id)
    return raw if task_id[:8] in HF_OTHER_REVISION else hf.pin_example(raw)


def downloaded_paths(steps):
    return [f["path"] for s in steps if s["type"] == "download" for f in s["parameters"]["files"]]


def opened_only_paths(steps):
    downloaded = downloaded_paths(steps)
    return [s["parameters"]["path"] for s in steps
            if s["type"] == "open" and s["parameters"]["path"] not in downloaded]


class ParityShim:
    """The real osworld_parity, except load_task skips the HF pin for HF_OTHER_REVISION only."""

    def __getattr__(self, name):
        return getattr(parity, name)

    def load_task(self, osworld, task):
        if task["taskId"][:8] not in HF_OTHER_REVISION:
            return parity.load_task(osworld, task)
        path = os.path.join(osworld, task["taskFile"])
        if parity.sha256_file(path) != task["taskFileSha256"]:
            raise parity.ParityError("TASK_FILE_CHANGED")
        with open(path, encoding="utf-8") as f:
            return json.load(f)


SHIM = ParityShim()


class Response:
    def __init__(self, body):
        self.body = body

    def raise_for_status(self):
        pass

    def json(self):
        return self.body


class Fleet:
    """Fake desktops. ``faults`` maps a task id prefix to one fault for that task's desktop."""

    def __init__(self, faults=None):
        self.faults = faults or {}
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
        assert json["shell"] is False and command[:2] == ["stat", "--format=%F|%s"], command
        path = command[2]
        env.stats.append(path)
        if path in env.dirs:
            return Response({"returncode": 0, "output": "directory|4096\n"})
        if path in env.fs:
            return Response({"returncode": 0, "output": "regular file|%d\n" % env.fs[path]})
        return Response({"returncode": 1, "output": "", "error": "No such file"})


class FakeEnv:
    def __init__(self, fleet, n):
        self.fleet = fleet
        self.provider = self
        self.setup_controller = self
        self.controller = self
        self.http_server = "http://fake-desktop-%d" % n
        self.image_digest = PROVIDER["imageDigest"]
        self.fs = {}
        self.dirs = set()
        self.stats = []
        self.steps = None
        self.cache = None
        self.closed = False
        self.fault_name = None

    def reset_cache_dir(self, cache):
        assert os.path.isdir(cache)
        self.cache = cache

    def setup(self, steps, use_proxy):
        assert use_proxy is False and self.cache is not None and not self.closed
        self.steps = steps
        self.fault_name = self.fleet.fault(steps)
        if self.fault_name == "raises":
            raise RuntimeError("download failed: private-detail-" + "x" * 400)
        for step in steps:
            if step["type"] == "download":
                for f in step["parameters"]["files"]:
                    # Every HF URL the desktop is asked to fetch is the pinned one (the two
                    # shimmed tasks keep their own revision; see HF_OTHER_REVISION).
                    if "huggingface" in f["url"]:
                        allowed = [hf.PINNED_PREFIX] + [
                            hf.PINNED_PREFIX.replace(hf.HF_REVISION, rev)
                            for rev in HF_OTHER_REVISION.values()]
                        assert any(f["url"].startswith(a) for a in allowed), f["url"]
                    self.fs[f["path"]] = 1234
            if step["type"] == "open":
                # OSWorld's open needs the file; in a real setup an earlier step (a download or
                # an unzip) made it. The fake has no shell, so an opened path is taken as made.
                self.fs.setdefault(step["parameters"]["path"], 4321)
        if self.fault_name == "missing":
            last = [p for s in steps if s["type"] == "download" for p in
                    [f["path"] for f in s["parameters"]["files"]]][-1]
            del self.fs[last]
        if self.fault_name == "directory":
            # The setup left a directory, not a file, at its first downloaded path.
            first = downloaded_paths(steps)[0]
            del self.fs[first]
            self.dirs.add(first)
        if self.fault_name == "open missing":
            # A path the setup only opens (no download writes it) is absent afterwards.
            del self.fs[opened_only_paths(steps)[-1]]
        if self.fault_name == "false":
            return False
        if self.fault_name == "none":
            return None
        return True

    def close(self):
        self.closed = True
        if self.fault_name == "close raises":
            raise RuntimeError("cleanup")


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

    def run_check(self, fleet, osworld=OSWORLD, draft=DRAFT, out=None, parity_module=SHIM):
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = check.main(["--osworld", str(osworld), "--out", str(out or self.out)],
                              draft_path=draft, make_env_for=fleet.make_env_for, post=fleet.post,
                              parity=parity_module)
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
            self.assertTrue(all(f["present"] and f["kind"] == "regular file" for f in rec["files"]))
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
        # The lock file names this driver; the run released it.
        self.assertRegex(self.lock_path.read_text(), r"^\d+ r2-setup-check\n$")

    def test_the_real_hf_pin_fails_two_tasks_before_any_desktop(self):
        # With the real load_task, the two tasks whose assets are at another HF revision fail
        # with the pin's code, start no desktop, and the run is a FAIL: the live run would
        # report the same unless the pin or a ruling changes first. Nothing is dropped.
        fleet = Fleet()
        code, stdout, _ = self.run_check(fleet, parity_module=parity)
        self.assertEqual(code, 1)
        self.assertEqual(stdout.split(), ["FAIL", "33/35", "47f7c0ce", "881deb30"])
        r = self.report()
        failed = [(t["taskId"][:8], t["codes"], t["steps"]) for t in r["tasks"]
                  if t["status"] != "pass"]
        self.assertEqual(failed, [("47f7c0ce", ["HF_ASSET_REVISION_UNPINNED"], None),
                                  ("881deb30", ["HF_ASSET_REVISION_UNPINNED"], None)])
        self.assertEqual(len(r["tasks"]), 35)
        self.assertEqual(len(fleet.envs), 33)
        for prefix, rev in HF_OTHER_REVISION.items():
            self.assertIn("/resolve/" + rev + "/", json.dumps(raw_config(
                next(i for i in IDS if i.startswith(prefix)))))
            self.assertNotEqual(rev, hf.HF_REVISION)

    def test_a_broken_setup_fails_its_task_and_the_run_and_the_rest_still_run(self):
        faults = {"00fa164e": "false", "1f18aa87": "raises", "d9b7c649": "missing",
                  "eb303e01": "none", "7f35355e": "close raises"}
        fleet = Fleet(faults)
        code, stdout, _ = self.run_check(fleet)
        self.assertEqual(code, 1)
        self.assertEqual(stdout.split()[:2], ["FAIL", "31/35"])
        r = self.report()
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual((r["passed"], r["failed"]), (31, 4))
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
        self.assertEqual([f["present"] for f in missing["files"]], [False])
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
        for task_id, path, kind, size in (
                (dir_task, downloaded_paths(configs[dir_task])[0], "directory", 4096),
                (open_task, opened_only_paths(configs[open_task])[-1], None, None)):
            rec = by[task_id]
            self.assertEqual((rec["status"], rec["codes"], rec["setupReturned"]),
                             ("fail", ["FILE_MISSING"], True), task_id)
            bad = [f for f in rec["files"] if not f["present"]]
            self.assertEqual(bad, [{"path": path, "present": False, "kind": kind, "bytes": size}])
        for t in by.values():
            if t["taskId"] not in (dir_task, open_task):
                self.assertEqual(t["status"], "pass", t["taskId"])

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

    def test_expected_files_reads_download_and_open_paths_only(self):
        steps = [
            {"type": "command", "parameters": {"command": ["mkdir", "-p", "/home/user/x"]}},
            {"type": "download", "parameters": {"files": [{"url": "u1", "path": "/a"},
                                                          {"url": "u2", "path": "/b c"}]}},
            {"type": "open", "parameters": {"path": "/a"}},
            {"type": "launch", "parameters": {"command": ["vlc", "/d"]}},
            {"type": "open", "parameters": {"path": "/e"}},
        ]
        self.assertEqual(check.expected_files(steps), ["/a", "/b c", "/e"])
        self.assertEqual(check.expected_files([]), [])


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]], verbosity=1)
