"""Exercise src/benchmark/upstream/myco_r2_scored.py (R2 G1 and G2) over every real R2 primary config.

argv: the repository root, an OSWorld stand-in directory (the 35 primary task files at the pin,
written from the pinned snapshot by test/benchmark/r2-scored-keep.test.ts) and the R2 draft. No
Docker, no VM, no network, no model. ``FakeDesktopEnv`` stands in for DesktopEnv at the pin: it
resolves one fake getter per type into ``result_getter``/``expected_getter`` as
``_set_evaluator_info`` does, and its ``evaluate`` runs the postconfig and then calls, per metric,
the result getter and the expected getter, as DesktopEnv.evaluate does. Each fake getter does
what its upstream namesake does to the cache directory (vm_file and cloud_file download to
``cache_dir/<dest>``, the slide getters download the .pptx and write the media they extract).
The HF pin (hf_asset_pin.pin_example) and the draft are real.
"""

import hashlib
import json
import os
from pathlib import Path
import stat
import sys
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(sys.argv.pop(1)).resolve()
OSWORLD = Path(sys.argv.pop(1)).resolve()
DRAFT = Path(sys.argv.pop(1)).resolve()
sys.path[:0] = [str(ROOT / "src/benchmark/upstream")]
import myco_r2_scored as scored  # noqa: E402
import hf_asset_pin as hf  # noqa: E402

DRAFT_JSON = json.loads(DRAFT.read_text(encoding="utf-8"))
PRIMARY = [t for t in DRAFT_JSON["taskSelection"]["tasks"] if t["inPrimarySet"]]
G1 = next(g for g in DRAFT_JSON["fidelityGapControls"] if g["gap"] == "G1")
STAMP_SHA = "5" * 64
# The two primary tasks whose HF assets sit at other revisions (R2 parity plan, known blocker):
# the real pin refuses them.
HF_OTHER_REVISION = {"47f7c0ce", "881deb30"}


def raw_bytes(task):
    return (OSWORLD / task["taskFile"]).read_bytes()


def config(task):
    return json.loads(raw_bytes(task).decode("utf-8"))


def task_by_prefix(prefix):
    return next(t for t in PRIMARY if t["taskId"].startswith(prefix))


def pairs(cfg):
    if cfg.get("multi", False):
        return list(cfg["path"]), list(cfg["dest"])
    return [cfg["path"]], [cfg["dest"]]


class FakeDesktopEnv:
    """DesktopEnv's evaluator surface at the pin, with fake getters and a fake guest."""

    def __init__(self, cache_dir, evaluator, guest, cmd_output="out\n", a11y="<tree/>",
                 local_root=None, metric_scores=None):
        self.cache_dir = cache_dir
        self.evaluator = evaluator
        self.guest = guest
        self.cmd_output = cmd_output
        self.a11y = a11y
        self.local_root = local_root
        self.metric_scores = metric_scores
        self.calls = []
        self.returned = {}
        funcs = evaluator["func"]
        self.metric = funcs
        self.metric_conj = evaluator.get("conj", "and")

        def resolve(value):
            if not value:
                return None if not isinstance(funcs, list) else [None] * len(funcs)
            if isinstance(value, list):
                return [getattr(self, "get_" + v["type"], None) if v else None for v in value]
            return getattr(self, "get_" + value["type"], None)

        self.result_getter = resolve(evaluator.get("result"))
        self.expected_getter = resolve(evaluator.get("expected"))

    # Fake getters, called as upstream calls them: getter(env, config). --------------------------
    @staticmethod
    def get_vm_file(env, cfg):
        out = []
        for p, d in zip(*pairs(cfg)):
            if p in env.guest:
                path = os.path.join(env.cache_dir, d)
                Path(path).write_bytes(env.guest[p])
                out.append(path)
            else:
                out.append(None)
        return out if cfg.get("multi", False) else out[0]

    @staticmethod
    def get_cloud_file(env, cfg):
        out = []
        for url, d in zip(*pairs(cfg)):
            path = os.path.join(env.cache_dir, d)
            if not os.path.exists(path):
                Path(path).write_bytes(b"cloud " + url.encode())
            out.append(path)
        return out if cfg.get("multi", False) else out[0]

    @staticmethod
    def get_vm_command_line(env, cfg):
        return env.cmd_output

    @staticmethod
    def get_accessibility_tree(env, cfg):
        return env.a11y

    @staticmethod
    def get_cache_file(env, cfg):
        path = os.path.join(env.cache_dir, cfg["path"])
        assert os.path.exists(path)
        return path

    @staticmethod
    def get_local_file(env, cfg):
        return os.path.join(env.local_root, cfg["path"])

    @staticmethod
    def get_rule(env, cfg):
        return cfg["rules"]

    @staticmethod
    def _slide(env, cfg, media):
        ppt = cfg["ppt_file_path"]
        if ppt not in env.guest:
            return None
        Path(env.cache_dir, os.path.basename(ppt)).write_bytes(env.guest[ppt])
        out = os.path.join(env.cache_dir, cfg["dest"])
        Path(out).write_bytes(media)
        return out

    @staticmethod
    def get_background_image_in_slide(env, cfg):
        return FakeDesktopEnv._slide(env, cfg, b"\x89PNG image")

    @staticmethod
    def get_audio_in_slide(env, cfg):
        return FakeDesktopEnv._slide(env, cfg, b"RIFF audio")

    # DesktopEnv.evaluate's shape at the pin. ----------------------------------------------------
    def _postconfig(self):
        # 415ef462's postconfig leaves diff.out in the cache for its cache_file getter.
        for cfg in self._configs():
            if cfg and cfg.get("type") == "cache_file":
                Path(self.cache_dir, cfg["path"]).write_bytes(b"diff output\n")

    def _configs(self):
        out = []
        for role in ("result", "expected"):
            v = self.evaluator.get(role)
            if v:
                out.extend(v if isinstance(v, list) else [v])
        return out

    def _score(self, i):
        return 1.0 if self.metric_scores is None else self.metric_scores[i]

    def evaluate(self):
        self._postconfig()
        if self.evaluator["func"] == "infeasible":
            return 0
        ev = self.evaluator
        if isinstance(self.metric, list):
            results = []
            for i, _ in enumerate(self.metric):
                r_cfg = ev["result"][i]
                r = self.result_getter[i](self, r_cfg)
                self.calls.append(("result", i))
                self.returned[("result", i)] = r
                if "expected" in ev and ev["expected"] and ev["expected"][i]:
                    e = self.expected_getter[i](self, ev["expected"][i])
                    self.calls.append(("expected", i))
                    self.returned[("expected", i)] = e
                score = self._score(i)
                if self.metric_conj == "and" and float(score) == 0.0:
                    return 0
                if self.metric_conj == "or" and float(score) == 1.0:
                    return 1
                results.append(score)
            return sum(results) / len(results) if self.metric_conj == "and" else max(results)
        r = self.result_getter(self, ev["result"])
        self.calls.append(("result", 0))
        self.returned[("result", 0)] = r
        if "expected" in ev and ev["expected"]:
            e = self.expected_getter(self, ev["expected"])
            self.calls.append(("expected", 0))
            self.returned[("expected", 0)] = e
        return self._score(0)


def guest_for(evaluator):
    """A guest holding every file the evaluator's vm_file and slide getters read."""
    guest = {}
    for _, _, _, cfg in scored.getter_slots(evaluator):
        if cfg["type"] == "vm_file":
            for p in pairs(cfg)[0]:
                guest[p] = b"guest bytes of " + p.encode()
        elif cfg["type"] in scored.SLIDE_TYPES:
            guest[cfg["ppt_file_path"]] = b"PK pptx " + cfg["ppt_file_path"].encode()
    return guest


class Trial:
    """A run directory with a sealed stamp, a cache, a keeper and a fake desktop."""

    def __init__(self, tmp, task, **env_kw):
        self.task = task
        self.run_dir = os.path.join(tmp, "run")
        os.makedirs(self.run_dir)
        self.stamp_path = os.path.join(self.run_dir, "myco-run-stamp.json")
        Path(self.stamp_path).write_bytes(b'{"sealed": true}\n')
        self.cache = os.path.join(tmp, "cache")
        os.makedirs(self.cache)
        self.local_root = os.path.join(tmp, "osworld-local")
        cfg = config(task)
        self.evaluator = cfg["evaluator"]
        for _, _, _, c in scored.getter_slots(self.evaluator):
            if c["type"] == "local_file":
                p = Path(self.local_root, c["path"])
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(b"local reference bytes")
        self.guest = env_kw.pop("guest", None)
        if self.guest is None:
            self.guest = guest_for(self.evaluator)
        self.env = FakeDesktopEnv(self.cache, self.evaluator, self.guest,
                                  local_root=self.local_root, **env_kw)
        self.keeper = scored.ScoredKeeper(self.run_dir, task["taskId"], task["taskFileSha256"],
                                          STAMP_SHA)

    def load(self):
        return self.keeper.load_example(str(OSWORLD / self.task["taskFile"]), config(self.task),
                                        lambda ex: ex)

    def run(self):
        self.load()
        self.keeper.arm(self.env)
        return self.env.evaluate()

    def manifest(self):
        return json.loads(Path(self.run_dir, scored.SCORED_DIR, scored.MANIFEST_FILE)
                          .read_text(encoding="utf-8"))

    def scored_bytes(self, rel):
        return Path(self.run_dir, scored.SCORED_DIR, rel).read_bytes()


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Inventory(unittest.TestCase):
    def test_every_getter_type_in_the_chosen_set_is_registered_and_kept(self):
        used = set()
        for task in PRIMARY:
            ev = config(task)["evaluator"]
            types = scored.getter_types(ev)
            used |= types
            slots = scored.getter_slots(ev)
            self.assertEqual(sorted({c["type"] for _, r, _, c in slots if r == "result"}),
                             sorted(set(task["resultGetters"])), task["taskId"])
            self.assertEqual(sorted({c["type"] for _, r, _, c in slots if r == "expected"}),
                             sorted(set(task["expectedGetters"])), task["taskId"])
        self.assertEqual(used, set(G1["keptValueByGetter"]))
        self.assertEqual(used, scored.inventory())
        self.assertEqual(len(used), 10)


class KeepsWhatWasScored(unittest.TestCase):
    def check_entry(self, trial, entry, cfg, returned):
        kind = entry["type"]
        self.assertNotIn("codes", entry, entry)
        if kind == "vm_file":
            kept = entry["kept"]
            self.assertEqual([k["guestPath"] for k in kept], pairs(cfg)[0])
            for k in kept:
                self.assertTrue(k["read"])
                self.assertEqual(k["file"], k["guestPath"].lstrip("/"))
                data = trial.scored_bytes(k["file"])
                self.assertEqual(data, trial.guest[k["guestPath"]])
                self.assertEqual(k["sha256"], sha(data))
        elif kind == "vm_command_line":
            self.assertEqual(entry["kept"]["file"], "getters/%s.txt" % entry["index"])
            self.assertEqual(trial.scored_bytes(entry["kept"]["file"]), b"out\n")
        elif kind == "accessibility_tree":
            self.assertEqual(entry["kept"]["file"], "getters/%s.xml" % entry["index"])
            self.assertEqual(trial.scored_bytes(entry["kept"]["file"]), b"<tree/>")
        elif kind == "cache_file":
            self.assertEqual(entry["kept"]["file"], "getters/%s" % entry["index"])
            self.assertEqual(trial.scored_bytes(entry["kept"]["file"]), b"diff output\n")
            self.assertEqual(entry["kept"]["cachePath"], cfg["path"])
        elif kind == "cloud_file":
            urls, dests = pairs(cfg)
            self.assertEqual([k["url"] for k in entry["kept"]], urls)
            for k, d in zip(entry["kept"], dests):
                self.assertEqual(k["sha256"], sha(Path(trial.cache, d).read_bytes()))
        elif kind == "local_file":
            self.assertEqual(entry["kept"], {"path": cfg["path"],
                                             "sha256": sha(b"local reference bytes")})
        elif kind in scored.SLIDE_TYPES:
            pptx = entry["kept"]["pptx"]
            self.assertEqual(pptx["guestPath"], cfg["ppt_file_path"])
            self.assertEqual(trial.scored_bytes(pptx["file"]), trial.guest[cfg["ppt_file_path"]])
            value = entry["kept"]["value"]
            self.assertEqual(value["file"], "getters/%s.%s" % (entry["index"],
                                                               cfg["dest"].rsplit(".", 1)[1]))
            self.assertEqual(trial.scored_bytes(value["file"]), Path(returned).read_bytes())
        elif kind == "rule":
            self.assertEqual(entry["kept"], {"pinnedBy": "taskFileSha256"})
        else:
            self.fail("unexpected type %s" % kind)

    def test_every_primary_task(self):
        for task in PRIMARY:
            with self.subTest(task=task["taskId"][:8]), TemporaryDirectory() as tmp:
                trial = Trial(tmp, task)
                stamp_before = Path(trial.stamp_path).read_bytes()
                result = trial.run()
                self.assertEqual(result, 0 if config(task)["evaluator"]["func"] == "infeasible"
                                 else 1.0)
                m = trial.manifest()
                self.assertEqual(m["schema"], scored.MANIFEST_SCHEMA)
                self.assertEqual(m["runStampSha256"], STAMP_SHA)
                self.assertEqual(m["taskId"], task["taskId"])
                self.assertEqual(m["evaluate"], "returned")
                self.assertEqual(m["codes"], [])
                self.assertEqual(m["taskFile"]["sha256BeforeRewrite"], task["taskFileSha256"])
                slots = scored.getter_slots(trial.evaluator)
                self.assertEqual([e["index"] for e in m["getters"]], [s[0] for s in slots])
                self.assertEqual(m["noGetter"], not any(s[1] == "result" for s in slots))
                for entry, (index, role, i, cfg) in zip(m["getters"], slots):
                    called = (role, i) in trial.env.calls
                    self.assertEqual(entry["called"], called, index)
                    if called:
                        self.check_entry(trial, entry, cfg, trial.env.returned[(role, i)])
                # The sealed stamp is untouched; everything kept is read-only.
                self.assertEqual(Path(trial.stamp_path).read_bytes(), stamp_before)
                for top, dirs, files in os.walk(Path(trial.run_dir, scored.SCORED_DIR)):
                    for name in dirs + files:
                        mode = os.lstat(os.path.join(top, name)).st_mode
                        self.assertEqual(stat.S_IMODE(mode) & 0o222, 0, name)
                self.assertEqual(stat.S_IMODE(os.stat(Path(trial.run_dir,
                                                           scored.SCORED_DIR)).st_mode) & 0o222, 0)

    def test_getter_index_is_role_and_position_in_evaluator_order(self):
        ev = config(task_by_prefix("3680a5ee"))["evaluator"]
        self.assertEqual([s[0] for s in scored.getter_slots(ev)],
                         ["result-0", "expected-0", "result-1", "expected-1"])
        ev = config(task_by_prefix("51f5801c"))["evaluator"]
        self.assertEqual([s[0] for s in scored.getter_slots(ev)], ["result-0", "expected-0"])
        self.assertEqual(scored.getter_slots(config(task_by_prefix("6d72aad6"))["evaluator"]), [])

    def test_uncalled_getters_keep_nothing(self):
        # 02ce9a50 is "or" over three metrics: a first score of 1 ends evaluation.
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("02ce9a50"), metric_scores=[1.0, 0.0, 0.0])
            trial.run()
            m = trial.manifest()
            self.assertEqual([(e["index"], e["called"]) for e in m["getters"]],
                             [("result-0", True), ("expected-0", True), ("result-1", False),
                              ("expected-1", False), ("result-2", False),
                              ("expected-2", False)])
            self.assertEqual(m["codes"], [])
            self.assertNotIn("kept", m["getters"][2])

    def test_no_getter_task(self):
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("6d72aad6"))
            trial.run()
            m = trial.manifest()
            self.assertTrue(m["noGetter"])
            self.assertEqual(m["getters"], [])
            self.assertEqual(m["codes"], [])

    def test_a_guest_file_never_read_is_recorded_as_not_read(self):
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("51f5801c"), guest={})
            trial.run()
            m = trial.manifest()
            self.assertEqual(m["getters"][0]["kept"],
                             [{"guestPath": "/home/user/Desktop/notes.docx", "read": False}])
            self.assertEqual(m["codes"], [])

    def test_a_stale_cache_file_the_call_did_not_rewrite_is_not_read(self):
        # Round 1 note 1, G1-5: a file already at cache_dir/<dest> before the call (an earlier
        # task's download), which the getter does not rewrite (the guest file is unreadable), is
        # recorded read: false and its stale bytes are never kept as scored.
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("51f5801c"), guest={})
            index, _, _, cfg = scored.getter_slots(trial.evaluator)[0]
            self.assertEqual((index, cfg["type"]), ("result-0", "vm_file"))
            stale = Path(trial.cache, pairs(cfg)[1][0])
            stale.write_bytes(b"stale bytes from an earlier task")
            trial.run()
            m = trial.manifest()
            self.assertEqual(m["getters"][0]["kept"],
                             [{"guestPath": "/home/user/Desktop/notes.docx", "read": False}])
            self.assertEqual(m["codes"], [])
            self.assertFalse(Path(trial.run_dir, scored.SCORED_DIR,
                                  "home/user/Desktop/notes.docx").exists())
            self.assertEqual(stale.read_bytes(), b"stale bytes from an earlier task")


class NotKeptCodes(unittest.TestCase):
    def test_scored_file_not_kept_when_the_read_file_cannot_be_copied(self):
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("51f5801c"))
            # A directory where the copy must go: the bytes OSWorld read cannot be kept.
            os.makedirs(Path(trial.run_dir, scored.SCORED_DIR, "home/user/Desktop/notes.docx",
                             "x"))
            self.assertEqual(trial.run(), 1.0)
            m = trial.manifest()
            self.assertEqual(m["getters"][0]["codes"], ["SCORED_FILE_NOT_KEPT"])
            self.assertEqual(m["codes"], ["SCORED_FILE_NOT_KEPT"])

    def test_scored_file_not_kept_when_a_slide_pptx_was_read_but_not_seen(self):
        task = task_by_prefix("47f7c0ce")

        class NoPptxEnv(FakeDesktopEnv):
            @staticmethod
            def get_background_image_in_slide(env, cfg):
                out = os.path.join(env.cache_dir, cfg["dest"])
                Path(out).write_bytes(b"image")
                return out

        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task)
            trial.env = NoPptxEnv(trial.cache, trial.evaluator, trial.guest,
                                  local_root=trial.local_root)
            trial.run()
            m = trial.manifest()
            self.assertEqual(m["getters"][0]["codes"], ["SCORED_FILE_NOT_KEPT"])

    def test_scored_file_not_kept_when_a_slide_call_wrote_more_than_one_pptx(self):
        # Round 1 note 1, G1-10: the slide getters' .pptx is found as the one .pptx the call
        # wrote into the cache. Two written .pptx files are ambiguous: neither is kept as the
        # scored one, and the code says so.
        task = task_by_prefix("47f7c0ce")

        class TwoPptxEnv(FakeDesktopEnv):
            @staticmethod
            def get_background_image_in_slide(env, cfg):
                Path(env.cache_dir, "other.pptx").write_bytes(b"PK another pptx")
                return FakeDesktopEnv._slide(env, cfg, b"\x89PNG image")

        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task)
            trial.env = TwoPptxEnv(trial.cache, trial.evaluator, trial.guest,
                                   local_root=trial.local_root)
            self.assertEqual(trial.run(), 1.0)
            m = trial.manifest()
            entry = m["getters"][0]
            self.assertEqual(entry["type"], "background_image_in_slide")
            self.assertEqual(entry["codes"], ["SCORED_FILE_NOT_KEPT"])
            self.assertEqual(entry["kept"]["pptx"],
                             {"guestPath": config(task)["evaluator"]["result"]["ppt_file_path"],
                              "read": True, "file": None})
            self.assertIn("SCORED_FILE_NOT_KEPT", m["codes"])
            kept_pptx = [name for _, _, files in os.walk(Path(trial.run_dir, scored.SCORED_DIR))
                         for name in files if name.lower().endswith(".pptx")]
            self.assertEqual(kept_pptx, [])

    def test_an_unexpected_keep_error_is_a_code_and_never_reaches_the_runner(self):
        # Round 1 note 1, G1-12b: the fail-closed outer `except` in _recorder. Here `getters`
        # under osworld-scored is a plain file, so keeping the vm_command_line value raises
        # an error _keep does not handle itself. evaluate still returns its own result, and the
        # entry carries GETTER_VALUE_NOT_KEPT (never a silent gap).
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("2b9493d7"))
            Path(trial.run_dir, scored.SCORED_DIR, scored.GETTERS_DIR).write_bytes(b"")
            self.assertEqual(trial.run(), 1.0)
            m = trial.manifest()
            self.assertEqual(m["evaluate"], "returned")
            cmd = [e for e in m["getters"] if e["type"] == "vm_command_line"]
            self.assertEqual(len(cmd), 1)
            self.assertTrue(cmd[0]["called"])
            self.assertEqual(cmd[0]["codes"], ["GETTER_VALUE_NOT_KEPT"])
            self.assertNotIn("kept", cmd[0])
            self.assertEqual(m["codes"], ["GETTER_VALUE_NOT_KEPT"])

    def test_a_slide_getter_returning_an_unreadable_media_path_is_a_code(self):
        # Round 2 N3: the slide's .pptx is kept, but the media path the getter returned cannot
        # be read, so its value is not kept and the entry says so (never a silent gap).
        task = task_by_prefix("47f7c0ce")

        class MissingMediaEnv(FakeDesktopEnv):
            @staticmethod
            def get_background_image_in_slide(env, cfg):
                out = FakeDesktopEnv._slide(env, cfg, b"\x89PNG image")
                os.remove(out)
                return out

        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task)
            trial.env = MissingMediaEnv(trial.cache, trial.evaluator, trial.guest,
                                        local_root=trial.local_root)
            self.assertEqual(trial.run(), 1.0)
            m = trial.manifest()
            entry = m["getters"][0]
            self.assertEqual(entry["type"], "background_image_in_slide")
            self.assertEqual(entry["codes"], ["GETTER_VALUE_NOT_KEPT"])
            self.assertIsNone(entry["kept"]["value"])
            self.assertTrue(entry["kept"]["pptx"]["read"])
            self.assertEqual(m["codes"], ["GETTER_VALUE_NOT_KEPT"])

    def test_a_stale_pptx_in_the_cache_before_a_slide_call_is_not_read(self):
        # Round 2 N3, the slide analogue of G1-5: a .pptx already in cache_dir before the call
        # (an earlier task's download), which the call does not rewrite, is never taken for the
        # one the call read.
        task = task_by_prefix("47f7c0ce")
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task, guest={})
            stale = Path(trial.cache, "stale.pptx")
            stale.write_bytes(b"PK stale pptx from an earlier task")
            trial.run()
            m = trial.manifest()
            entry = m["getters"][0]
            self.assertEqual(entry["kept"],
                             {"pptx": {"guestPath":
                                       config(task)["evaluator"]["result"]["ppt_file_path"],
                                       "read": False},
                              "value": None})
            self.assertEqual(m["codes"], [])
            kept_pptx = [name for _, _, files in os.walk(Path(trial.run_dir, scored.SCORED_DIR))
                         for name in files if name.lower().endswith(".pptx")]
            self.assertEqual(kept_pptx, [])
            self.assertEqual(stale.read_bytes(), b"PK stale pptx from an earlier task")

    def test_evaluate_never_called_is_a_code(self):
        # Round 2 N3: a manifest written for an armed trial whose evaluate never ran says so.
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("51f5801c"))
            trial.load()
            trial.keeper.arm(trial.env)
            trial.keeper.write_manifest()
            m = trial.manifest()
            self.assertEqual(m["evaluate"], "notCalled")
            self.assertEqual(m["codes"], ["EVALUATE_NOT_CALLED"])

    def test_slide_getter_returning_null_reads_no_pptx(self):
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("778efd0a"), guest={})
            trial.run()
            m = trial.manifest()
            self.assertEqual(m["getters"][0]["kept"]["value"], None)
            self.assertEqual(m["getters"][0]["kept"]["pptx"]["read"], False)
            self.assertEqual(m["codes"], [])

    def test_getter_value_not_kept(self):
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("2b9493d7"), cmd_output=42)
            trial.run()
            self.assertEqual(trial.manifest()["codes"], ["GETTER_VALUE_NOT_KEPT"])
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("2b9493d7"), cmd_output=None)
            trial.run()
            m = trial.manifest()
            self.assertEqual(m["getters"][0]["kept"], {"value": None})
            self.assertEqual(m["codes"], [])

        class GoneCache(FakeDesktopEnv):
            @staticmethod
            def get_cache_file(env, cfg):
                return os.path.join(env.cache_dir, "missing")

        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("415ef462"))
            trial.env = GoneCache(trial.cache, trial.evaluator, trial.guest,
                                  local_root=trial.local_root)
            trial.run()
            self.assertEqual(trial.manifest()["codes"], ["GETTER_VALUE_NOT_KEPT"])

    def test_unregistered_getter_type(self):
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("51f5801c"))
            ev = trial.evaluator
            ev["result"] = {"type": "active_tab_info"}
            trial.env.result_getter = lambda env, cfg: {"url": "x"}
            trial.run()
            m = trial.manifest()
            self.assertEqual(m["getters"][0]["codes"], ["GETTER_TYPE_NOT_REGISTERED"])
            self.assertIn("GETTER_TYPE_NOT_REGISTERED", m["codes"])


class EvaluateUntouched(unittest.TestCase):
    def test_values_and_result_pass_through_unchanged(self):
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("869de13e"))
            sentinel = object()
            original = trial.env.result_getter[0]
            seen = []

            def getter(env, cfg):
                seen.append(original(env, cfg))
                return sentinel
            trial.env.result_getter[0] = getter

            class Probe(FakeDesktopEnv):
                pass
            trial.env.__class__ = Probe
            captured = {}

            def evaluate(self):
                captured["r0"] = self.result_getter[0](self, self.evaluator["result"][0])
                return 0.25
            Probe.evaluate = evaluate
            klass_eval = Probe.evaluate
            trial.load()
            trial.keeper.arm(trial.env)
            self.assertEqual(trial.env.evaluate(), 0.25)
            self.assertIs(captured["r0"], sentinel)
            self.assertIs(Probe.evaluate, klass_eval)
            # The getters DesktopEnv resolved are put back after evaluate.
            self.assertIs(trial.env.result_getter[0], getter)

    def test_an_exception_in_evaluate_is_reraised_and_the_manifest_written(self):
        class Boom(FakeDesktopEnv):
            def evaluate(self):
                raise RuntimeError("controller down")

        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("51f5801c"))
            trial.env.__class__ = Boom
            trial.load()
            trial.keeper.arm(trial.env)
            with self.assertRaises(RuntimeError):
                trial.env.evaluate()
            self.assertEqual(trial.manifest()["evaluate"], "raised")

    def test_a_run_directory_keeps_one_scored_set(self):
        with TemporaryDirectory() as tmp:
            trial = Trial(tmp, task_by_prefix("51f5801c"))
            with self.assertRaises(FileExistsError):
                scored.ScoredKeeper(trial.run_dir, "x", "0" * 64, STAMP_SHA)

    def test_a_missing_stamp_digest_is_a_code(self):
        with TemporaryDirectory() as tmp:
            os.environ.pop(scored.RUN_STAMP_ENV, None)
            keeper = scored.ScoredKeeper(tmp, "x", "0" * 64)
            keeper.write_manifest()
            m = json.loads(Path(tmp, scored.SCORED_DIR, scored.MANIFEST_FILE).read_text())
            self.assertIsNone(m["runStampSha256"])
            self.assertIn("RUN_STAMP_UNNAMED", m["codes"])
            self.assertIn("TASK_FILE_NOT_PINNED", m["codes"])


class TaskFileDigests(unittest.TestCase):
    def test_every_primary_task_before_and_after_the_hf_rewrite(self):
        for task in PRIMARY:
            with self.subTest(task=task["taskId"][:8]), TemporaryDirectory() as tmp:
                keeper = scored.ScoredKeeper(tmp, task["taskId"], task["taskFileSha256"],
                                             STAMP_SHA)
                path = str(OSWORLD / task["taskFile"])
                if task["taskId"][:8] in HF_OTHER_REVISION:
                    with self.assertRaises(hf.HfPinRefused):
                        keeper.load_example(path, config(task), hf.pin_example)
                    m = json.loads(Path(tmp, scored.SCORED_DIR, scored.MANIFEST_FILE)
                                   .read_text())
                    self.assertEqual(m["codes"], ["HF_PIN_REFUSED"])
                    continue
                pinned = keeper.load_example(path, config(task), hf.pin_example)
                self.assertEqual(pinned, hf.pin_example(config(task)))
                tf = keeper.task_file
                self.assertEqual(tf["sha256BeforeRewrite"], sha(raw_bytes(task)))
                self.assertEqual(tf["sha256BeforeRewrite"], task["taskFileSha256"])
                canonical = json.dumps(pinned, sort_keys=True, ensure_ascii=False,
                                       separators=(",", ":")).encode("utf-8")
                self.assertEqual(tf["sha256AfterRewrite"], sha(canonical))

    def test_a_changed_task_file_is_not_pinned(self):
        task = task_by_prefix("51f5801c")
        with TemporaryDirectory() as tmp:
            changed = Path(tmp, "task.json")
            changed.write_bytes(raw_bytes(task) + b" ")
            keeper = scored.ScoredKeeper(os.path.join(tmp, "run"), task["taskId"],
                                         task["taskFileSha256"], STAMP_SHA)
            with self.assertRaises(scored.TaskFileNotPinned):
                keeper.load_example(str(changed), config(task), lambda ex: ex)
            m = json.loads(Path(tmp, "run", scored.SCORED_DIR, scored.MANIFEST_FILE).read_text())
            self.assertEqual(m["codes"], ["TASK_FILE_NOT_PINNED"])
            self.assertNotEqual(m["taskFile"]["sha256BeforeRewrite"], task["taskFileSha256"])

    def test_an_example_that_is_not_the_file_is_refused(self):
        task = task_by_prefix("51f5801c")
        with TemporaryDirectory() as tmp:
            keeper = scored.ScoredKeeper(tmp, task["taskId"], task["taskFileSha256"], STAMP_SHA)
            other = config(task)
            other["instruction"] = "something else"
            with self.assertRaises(scored.TaskFileNotPinned):
                keeper.load_example(str(OSWORLD / task["taskFile"]), other, lambda ex: ex)


if __name__ == "__main__":
    unittest.main(verbosity=1)
