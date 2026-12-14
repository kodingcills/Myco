"""R2 item 6 (#1308): drive src/benchmark/upstream/hf_task_pins.py with fakes.

    python3 -I -B hf_task_pins_check.py <src/benchmark/upstream> <OSWorld stand-in> <R2 draft>

The OSWorld stand-in holds the 35 R2 primary task files at the pin (written from the pinned
snapshot by test/benchmark/hf-task-pins.test.ts). No network: an audit hook refuses every socket
connect and name lookup, and the fetch guard is installed on fake ``requests`` modules whose
``Session.send`` only records its calls and answers with bytes held here. Nothing is downloaded.
"""

import hashlib
import json
import os
import sys
import types
import unittest
from pathlib import Path
from urllib.parse import urljoin

UPSTREAM_DIR, OSWORLD, DRAFT = sys.argv.pop(1), Path(sys.argv.pop(1)), Path(sys.argv.pop(1))
NETWORK = []


def no_network(event, args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "urllib.Request"):
        NETWORK.append(event)
        raise RuntimeError("network refused in tests: " + event)


sys.addaudithook(no_network)
sys.path.insert(0, UPSTREAM_DIR)
import hf_asset_pin as hf  # noqa: E402
import hf_task_pins as tp  # noqa: E402

sys.path.insert(0, str(Path(UPSTREAM_DIR) / "fleet"))
import osworld_parity as parity  # noqa: E402

T47 = "47f7c0ce-a5fb-4100-a5e6-65cd0e7429e5"
T88 = "881deb30-9549-4583-a841-8270c65f2a17"
E28 = "e28460ae734cb1b33901d232cef8747c20ccd677"
OWN47 = "0e9ac70ded1ffb24ffb9c72cb20c16bcdcb6a836"
OWN88 = "249d2aa77e3e3d0c0220405b251236c376044f2f"
BASE = "https://huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache/resolve/"

# The 24 pins as published in #1308 issuecomment-7698673711 (lead ruling
# outer-20261214T1220Z-881deb30), copied row by row: task, revision, file, size, sha256.
PUBLISHED = """
47f7c0ce | e28460ae734cb1b33901d232cef8747c20ccd677 | Robotic_Workshop_Infographics.pptx | 381651 | 48860d92c6cd10e3492abad596fc15c5eb56a1d6d9508c886a75b8757bcad06d
47f7c0ce | e28460ae734cb1b33901d232cef8747c20ccd677 | landscape.mp4 | 9362831 | d39162e1d519e978261ad4ae824d4446f511936c80d5ce2e085cf617eae04c35
47f7c0ce | e28460ae734cb1b33901d232cef8747c20ccd677 | landscape_8s.png | 2255682 | 4c290a3bc688272a6f6c2b3a965029ad95d81cde25bb028a8b5803e401d4e725
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | customer-information-sheet-for-inward-payments-to-hong-kong.pdf | 325824 | 6917e48e10e0e97d681f821f7c3ec3556ff2917901bf14f5d49727c5bbc3a8b3
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | ecs15.pdf | 142850 | 83f5aa554bb129b431733ac9157fb0024b3d17a0ccb193e557fd6b9deead3a7d
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | ecs16.pdf | 83414 | b495e549d5920a7e01fd09ea1d73630442ba57a4686ffb2e5507658ad22a3cd4
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | ecs17.pdf | 61563 | c069c5beae098968b894d2995230ef318efcf55646fe66b14fae69c347afa435
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | ecs18.pdf | 34295 | ed32fe82f027b74f7f15ddba998c5fb9e596495823a071cecc8fa66395b54377
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | ecs19.pdf | 52415 | ee4a6059222c436a10fad59859f26086466f4c35fcf0e8ae8f1114b858603936
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | ecs20.pdf | 71781 | 1235e7542c5d5f11e07f5091f9103d84094c56938880604d813d557a7358b013
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | ecs21.pdf | 60133 | c31e5e282176184d3c89d89bd5ee301a668dd8d04eb993447b3fce06ed464ffd
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | ecs22.pdf | 34505 | 23f870f0d7844bf4e33d5e3e75be699d16d46d147273ee24cc5483fb41362b3b
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | ecs23.pdf | 39866 | 813ccb13a3293f4506998b0c0041099b8d6827ec9090942adcdb61292dd2da07
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | grf15.pdf | 104127 | 8b261f7626f6a8ba9cc18d829353e5b179d377e7249dd72ac514ea068ce7bfae
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | grf16.pdf | 65416 | 8bae643fe33fba98aa467619d9278caa5d2693ffa5a19dda758714a700265253
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | grf17.pdf | 62448 | fe9c5a6272791118a94386ecd70e0198a5b1daff7757816dbafafaf1e0a88d03
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | grf18.pdf | 36777 | 75aabf4ac6be1810f56e49c4b8ffe2e54cd242cab02c8cdcb7e178d63f79965f
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | grf19.pdf | 53233 | f4259b1dd297d7402fa5b59c23216c91b5a3b93dd1fdf4eb16aedefb639fc904
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | grf20.pdf | 59534 | 992efbaf69d2a8215dbfd79d35a6351e81ffba93f498c6db2213c14ac568048d
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | grf21.pdf | 61448 | c5f4561313fa63a1510a0b9f8aff3945626db5014022f7a4706ab29a721e4292
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | grf22.pdf | 35734 | 9dd404f1617523ba087fbc9fba6dbbbb1ed093b992072f22d197966e6ec4dab1
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | grf23.pdf | 40536 | b41ae005ed3a09f73dc2a1cfb406a1e6b14423293e49f8c00729cc89cdf5bba5
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | supported_rate.xlsx | 5262 | e866c2d2843fe32b2a34f66011ffedb20d0b737c1f84ad822f1390d3145dd09f
881deb30 | 249d2aa77e3e3d0c0220405b251236c376044f2f | supported_rate_gt.xlsx | 5700 | 02b7f5bb054f542d644ee318165cc6b9c79c9bee07b1370038edec2b1e5703be
"""
# The two files whose e28460ae copies differ (issuecomment-7698068192): sizes measured there.
E28_DIFFERS = {"supported_rate.xlsx": 6122, "supported_rate_gt.xlsx": 6562}

DRAFT_JSON = json.loads(DRAFT.read_text(encoding="utf-8"))
PRIMARY = [t for t in DRAFT_JSON["taskSelection"]["tasks"] if t["inPrimarySet"]]


def raw(task_id):
    task = next(t for t in PRIMARY if t["taskId"] == task_id)
    return json.loads((OSWORLD / task["taskFile"]).read_text(encoding="utf-8"))


def hf_urls(node):
    if isinstance(node, str):
        return [node] if "huggingface" in node else []
    if isinstance(node, dict):
        return [u for v in node.values() for u in hf_urls(v)]
    if isinstance(node, list):
        return [u for v in node for u in hf_urls(v)]
    return []


def refused(fn, *args):
    try:
        fn(*args)
    except hf.HfPinRefused as exc:
        return exc.code
    return None


class Prepared:
    def __init__(self, url):
        self.url = url


class Response:
    def __init__(self, content):
        self.content = content


def fake_requests(routes, bodies):
    """A fake requests module: request prepares and calls send; send records the URL, follows
    ``routes`` (url -> Location) by calling send again, and answers ``bodies[url]``."""

    class FakeSession:
        calls = []

        def request(self, method, url, *args, **kwargs):
            return self.send(Prepared(url))

        def send(self, prepared, *args, **kwargs):
            FakeSession.calls.append(prepared.url)
            nxt = routes.get(prepared.url)
            if nxt is not None:
                return self.send(Prepared(urljoin(prepared.url, nxt)), allow_redirects=False)
            return Response(bodies.get(prepared.url, b""))

    module = types.ModuleType("requests")
    module.sessions = types.SimpleNamespace(Session=FakeSession)
    return module, FakeSession


class TablePatch:
    """Stand in a test table for PINNED_URLS (the fakes cannot serve the real bytes)."""

    def __init__(self, table):
        self.table = table

    def __enter__(self):
        self.saved = tp.PINNED_URLS
        tp.PINNED_URLS = self.table

    def __exit__(self, *exc):
        tp.PINNED_URLS = self.saved


class PinTableTest(unittest.TestCase):
    def test_the_table_is_the_24_published_pins_exactly(self):
        rows = [[c.strip() for c in line.split("|")] for line in PUBLISHED.strip().splitlines()]
        self.assertEqual(len(rows), 24)
        published = {}
        for prefix, rev, name, size, sha in rows:
            task_id = {T47[:8]: T47, T88[:8]: T88}[prefix]
            published[(task_id, rev, name)] = (int(size), sha)
        table = {(t, p["revision"], n): v for t, p in tp.TASK_PINS.items()
                 for n, v in p["files"].items()}
        self.assertEqual(table, published)
        self.assertEqual(sorted(tp.TASK_PINS), [T47, T88])
        self.assertEqual({t: p["taskRevision"] for t, p in tp.TASK_PINS.items()},
                         {T47: OWN47, T88: OWN88})
        self.assertEqual(tp.TASK_PINS[T47]["revision"], hf.HF_REVISION)
        self.assertEqual(tp.TASK_PINS[T88]["revision"], OWN88)
        for (size, sha) in table.values():
            self.assertTrue(isinstance(size, int) and size > 0)
            self.assertRegex(sha, r"^[0-9a-f]{64}$")
        # The fetched URLs: one per pinned file, each in its own task's directory.
        self.assertEqual(len(tp.PINNED_URLS), 24)
        for url, entry in tp.PINNED_URLS.items():
            self.assertEqual(url, BASE + entry["revision"] + "/" + entry["path"])
            self.assertEqual(entry["path"].split("/")[:2], ["multi_apps", entry["taskId"]])
        # Never the e28460ae copies of 881deb30's two differing files; their sizes differ there.
        for name, e28_size in E28_DIFFERS.items():
            self.assertNotIn(BASE + E28 + "/multi_apps/" + T88 + "/" + name, tp.PINNED_URLS)
            self.assertNotEqual(tp.TASK_PINS[T88]["files"][name][0], e28_size)

    def test_the_table_names_every_hf_reference_of_the_two_task_files(self):
        # Each task file names exactly its pinned files at its own revision, nothing else; and
        # 881deb30's own expected-output sha256 (in its evaluator) is the pinned one.
        for task_id, own in ((T47, OWN47), (T88, OWN88)):
            urls = hf_urls(raw(task_id))
            prefix = BASE + own + "/multi_apps/" + task_id + "/"
            self.assertTrue(all(u.startswith(prefix) for u in urls), urls)
            self.assertEqual(sorted(u[len(prefix):] for u in urls),
                             sorted(tp.TASK_PINS[task_id]["files"]))
        expected = raw(T88)["evaluator"]["expected"]
        self.assertTrue(expected["path"].endswith("/supported_rate_gt.xlsx"))
        self.assertEqual(expected["sha256"], tp.TASK_PINS[T88]["files"]["supported_rate_gt.xlsx"][1])

class PinExampleTest(unittest.TestCase):
    def test_47f7c0ce_is_rewritten_to_e28460ae_and_881deb30_kept_at_its_own_revision(self):
        out, counts = tp.pin_example_counted(raw(T47))
        self.assertEqual(counts, {"rewritten": 3, "kept": 0})
        self.assertEqual(sorted(hf_urls(out)), sorted(
            BASE + E28 + "/multi_apps/" + T47 + "/" + n for n in tp.TASK_PINS[T47]["files"]))
        out, counts = tp.pin_example_counted(raw(T88))
        self.assertEqual(counts, {"rewritten": 0, "kept": 21})
        self.assertEqual(hf_urls(out), hf_urls(raw(T88)))
        self.assertTrue(all(u in tp.PINNED_URLS for u in hf_urls(out)))
        # The pinned copy is a copy; the input is unchanged.
        r = raw(T47)
        tp.pin_example(r)
        self.assertEqual(r, raw(T47))
        # An already-pinned 47f7c0ce config is kept as is.
        self.assertEqual(tp.pin_example_counted(tp.pin_example(raw(T47)))[1],
                         {"rewritten": 0, "kept": 3})

    def test_every_other_task_keeps_hf_asset_pins_rule_unchanged(self):
        others = [t["taskId"] for t in PRIMARY if t["taskId"] not in (T47, T88)]
        self.assertEqual(len(others), 33)
        for task_id in others:
            config = raw(task_id)
            self.assertEqual(tp.pin_example_counted(config), hf.pin_example_counted(config), task_id)
        # A config without an id, or not a dict, goes to hf_asset_pin too.
        url = BASE + "main/libreoffice_calc/t/a.xlsx"
        self.assertEqual(tp.pin_example({"x": url}), {"x": BASE + E28 + "/libreoffice_calc/t/a.xlsx"})
        self.assertEqual(tp.pin_example([url]), [BASE + E28 + "/libreoffice_calc/t/a.xlsx"])

    def test_anything_else_in_a_pinned_task_or_a_pinned_revision_elsewhere_is_refused(self):
        def with_url(task_id, url, embedded=False):
            config = raw(task_id)
            config["config"][-1]["parameters"]["extra"] = ("curl " + url) if embedded else url
            return config

        U = hf.UNPINNED_REVISION
        cases = {
            # a file the table does not list, at the task's own or pinned revision
            "47 unlisted own": (with_url(T47, BASE + OWN47 + "/multi_apps/" + T47 + "/other.png"), U),
            "47 unlisted pinned": (with_url(T47, BASE + E28 + "/multi_apps/" + T47 + "/other.png"), U),
            # 881deb30's expected output at e28460ae: never used
            "88 gt at e28460ae": (with_url(T88, BASE + E28 + "/multi_apps/" + T88
                                           + "/supported_rate_gt.xlsx"), U),
            # main, or another revision, inside a pinned task
            "47 main": (with_url(T47, BASE + "main/multi_apps/" + T47 + "/landscape.mp4"), U),
            "88 other revision": (with_url(T88, BASE + OWN47 + "/multi_apps/" + T88 + "/ecs15.pdf"), U),
            # another task's file under a pinned task's id
            "88 other task dir": (with_url(T88, BASE + OWN88 + "/multi_apps/" + T47 + "/ecs15.pdf"), U),
            # a pinned URL with anything after it
            "88 query": (with_url(T88, BASE + OWN88 + "/multi_apps/" + T88 + "/ecs15.pdf?x=1"), U),
            "88 dot hop": (with_url(T88, BASE + OWN88 + "/multi_apps/" + T88 + "/../" + T88
                                    + "/ecs15.pdf"), U),
            # a URL inside a longer string, or a bare mention
            "47 embedded": (with_url(T47, BASE + E28 + "/multi_apps/" + T47 + "/landscape.mp4",
                                     embedded=True), hf.EMBEDDED_URL),
            "88 mention": (with_url(T88, "see huggingface.co"), hf.EMBEDDED_URL),
            # another hub host or plain http
            "88 alias host": (with_url(T88, "https://hf.co/datasets/xlangai/ubuntu_osworld_file_cache"
                                       "/resolve/" + OWN88 + "/multi_apps/" + T88 + "/ecs15.pdf"), U),
            "88 http": (with_url(T88, BASE.replace("https", "http") + OWN88 + "/multi_apps/" + T88
                                 + "/ecs15.pdf"), U),
        }
        for name, (config, code) in cases.items():
            self.assertEqual(refused(tp.pin_example, config), code, name)
        # A pinned task's URL inside any other task is judged by hf_asset_pin: refused there.
        other = next(t["taskId"] for t in PRIMARY if t["taskId"] not in (T47, T88))
        for url in (BASE + OWN88 + "/multi_apps/" + T88 + "/ecs15.pdf",
                    BASE + OWN47 + "/multi_apps/" + T47 + "/landscape.mp4"):
            self.assertEqual(refused(tp.pin_example, with_url(other, url)), U)


class VerifyAndGuardTest(unittest.TestCase):
    URL = BASE + OWN88 + "/multi_apps/" + T88 + "/ecs15.pdf"
    GOOD = b"pinned bytes"
    TABLE = {URL: {"taskId": T88, "revision": OWN88, "path": "multi_apps/" + T88 + "/ecs15.pdf",
                   "size": len(GOOD), "sha256": hashlib.sha256(GOOD).hexdigest()}}

    def test_verify_holds_size_then_sha256(self):
        t = self.TABLE
        self.assertIsNone(refused(tp.verify, self.URL, self.GOOD, t))
        self.assertIsNone(refused(tp.verify, self.URL, bytearray(self.GOOD), t))
        self.assertEqual(refused(tp.verify, self.URL, self.GOOD + b"x", t), tp.SIZE_MISMATCH)
        self.assertEqual(refused(tp.verify, self.URL, self.GOOD[:-1], t), tp.SIZE_MISMATCH)
        self.assertEqual(refused(tp.verify, self.URL, b"", t), tp.SIZE_MISMATCH)
        self.assertEqual(refused(tp.verify, self.URL, None, t), tp.SIZE_MISMATCH)
        self.assertEqual(refused(tp.verify, self.URL, "pinned bytes", t), tp.SIZE_MISMATCH)
        self.assertEqual(refused(tp.verify, self.URL, b"Pinned bytes", t), tp.SHA256_MISMATCH)
        self.assertEqual(refused(tp.verify, self.URL + "x", self.GOOD, t), hf.FETCH_UNPINNED)
        # Against the real pins: the right size with other bytes, or any other size, is refused.
        for url, entry in tp.PINNED_URLS.items():
            self.assertEqual(refused(tp.verify, url, b"\0" * entry["size"]), tp.SHA256_MISMATCH)
            self.assertEqual(refused(tp.verify, url, b"\0" * (entry["size"] - 1)), tp.SIZE_MISMATCH)

    def guard(self, routes=None, bodies=None):
        module, session = fake_requests(routes or {}, bodies or {})
        tp.install_fetch_guard(module)
        return session(), session

    def outcome(self, fn, *args):
        try:
            r = fn(*args)
        except hf.HfPinRefused as exc:
            return "refused:" + exc.code
        return r.content

    def test_the_guard_returns_a_pinned_file_only_with_its_pinned_bytes(self):
        with TablePatch(self.TABLE):
            for body, want in ((self.GOOD, self.GOOD), (self.GOOD + b"!", "refused:" + tp.SIZE_MISMATCH),
                               (b"Pinned bytes", "refused:" + tp.SHA256_MISMATCH)):
                s, cls = self.guard(bodies={self.URL: body})
                self.assertEqual(self.outcome(s.request, "GET", self.URL), want)
                self.assertEqual(self.outcome(s.send, Prepared(self.URL)), want)
                self.assertEqual(cls.calls, [self.URL, self.URL])
        # With the real table, a fake's bytes for every pinned URL are refused, with the right
        # size too.
        for url, entry in tp.PINNED_URLS.items():
            for body, code in ((b"\0" * entry["size"], tp.SHA256_MISMATCH),
                               (b"\0" * (entry["size"] + 1), tp.SIZE_MISMATCH)):
                s, _ = self.guard(bodies={url: body})
                self.assertEqual(self.outcome(s.request, "GET", url), "refused:" + code, url)

    def test_the_guard_follows_the_recorded_redirect_forms_at_the_pinned_revision(self):
        seg = "multi_apps%2F" + T88 + "%2Fecs15.pdf"
        qkey = ("%2Fdatasets%2Fxlangai%2Fubuntu_osworld_file_cache%2Fresolve%2F" + OWN88 + "%2F" + seg)
        cache = ("/api/resolve-cache/datasets/xlangai/ubuntu_osworld_file_cache/" + OWN88 + "/" + seg
                 + "?" + qkey + "=&etag=%22" + "a" * 40 + "%22")
        cdn = "https://us.aws.cdn.hf.co/xet-bridge-us/x/y?Signature=x"
        cache_abs = "https://huggingface.co" + cache
        with TablePatch(self.TABLE):
            cases = {
                "cache": ({self.URL: cache}, cache_abs, self.GOOD),
                "cdn": ({self.URL: cdn}, cdn, self.GOOD),
                "cacheThenCdn": ({self.URL: cache, cache_abs: cdn}, cdn, self.GOOD),
                "cacheWrongBytes": ({self.URL: cache}, cache_abs, "refused:" + tp.SHA256_MISMATCH),
                # a non-HF start that redirects to the pinned URL: its bytes are verified too
                "otherStart": ({"https://example.invalid/a": self.URL}, self.URL,
                               "refused:" + tp.SIZE_MISMATCH),
                # hops the pinned chain does not allow
                "cacheOtherRevision": ({self.URL: cache.replace("/" + OWN88 + "/", "/" + E28 + "/", 1)},
                                       None, "refused:" + hf.FETCH_UNPINNED),
                "cacheOtherFile": ({self.URL: cache.replace("ecs15", "ecs16")}, None,
                                   "refused:" + hf.FETCH_UNPINNED),
                "toMain": ({self.URL: BASE + "main/multi_apps/" + T88 + "/ecs15.pdf"}, None,
                           "refused:" + hf.FETCH_UNPINNED),
                "toOtherHost": ({self.URL: "https://example.invalid/x"}, None,
                                "refused:" + hf.FETCH_UNPINNED),
                "cdnThenCdn": ({self.URL: cdn, cdn: cdn + "&x"}, None, "refused:" + hf.FETCH_UNPINNED),
            }
            for name, (routes, final, want) in cases.items():
                if want == self.GOOD:
                    bodies = {final: self.GOOD}
                elif final is not None:
                    bodies = {final: b"Pinned bytes" if "Wrong" in name else b"x"}
                else:
                    bodies = {}
                s, cls = self.guard(routes, bodies)
                start = next(iter(routes)) if name == "otherStart" else self.URL
                self.assertEqual(self.outcome(s.request, "GET", start), want, name)

    def test_every_other_fetch_is_judged_as_hf_asset_pin_judges_it(self):
        e28_other = BASE + E28 + "/libreoffice_calc/t/a.xlsx"
        cases = {
            BASE + "main/multi_apps/" + T88 + "/ecs15.pdf": "refused:" + hf.FETCH_UNPINNED,
            BASE + OWN88 + "/multi_apps/" + T88 + "/not-pinned.pdf": "refused:" + hf.FETCH_UNPINNED,
            BASE + OWN47 + "/multi_apps/" + T47 + "/landscape.mp4": "refused:" + hf.FETCH_UNPINNED,
            e28_other: b"any",
            BASE + E28 + "/multi_apps/other-task/a.xlsx": b"any",
            "https://example.invalid/a": b"any",
            "https://us.aws.cdn.hf.co/x": "refused:" + hf.FETCH_UNPINNED,
        }
        for url, want in cases.items():
            s, _ = self.guard(bodies={url: b"any"})
            self.assertEqual(self.outcome(s.request, "GET", url), want, url)
            self.assertEqual(want.startswith("refused:") if isinstance(want, str) else False,
                             refused(hf.check_fetch, url) is not None, url)

    def test_no_url_to_a_pinned_tasks_dir_is_accepted_unless_it_is_a_pin(self):
        # #1356 round 1, B1: hf_asset_pin's guard accepts any resolve URL at e28460ae, so these
        # reached the network with no byte check. The ruling never uses 881deb30's e28460ae
        # copies (supported_rate_gt.xlsx is its expected output) and pins only the 24 files.
        def d(rev, task_id, name):
            return BASE + rev + "/multi_apps/" + task_id + "/" + name

        hub_alias = "https://hf.co/datasets/xlangai/ubuntu_osworld_file_cache/resolve/"
        e28_cache = ("https://huggingface.co/api/resolve-cache/datasets/xlangai/ubuntu_osworld_file_cache/"
                     + E28 + "/multi_apps%2F" + T88 + "%2Fsupported_rate_gt.xlsx?x=&etag=%22" + "a" * 40 + "%22")
        urls = {
            # the verifier's repro rows: each was accepted by hf_asset_pin's rule
            "88 gt @e28": d(E28, T88, "supported_rate_gt.xlsx"),
            "88 rate @e28": d(E28, T88, "supported_rate.xlsx"),
            "88 ecs15 @e28": d(E28, T88, "ecs15.pdf"),
            "47 unlisted @e28": d(E28, T47, "other.png"),
            # any revision, any listed or unlisted file, any encoding of the directory
            "88 unlisted @own": d(OWN88, T88, "other.png"),
            "88 gt @main": d("main", T88, "supported_rate_gt.xlsx"),
            "47 png @own47": d(OWN47, T47, "landscape_8s.png"),
            "47 png @88": d(OWN88, T47, "landscape_8s.png"),
            "88 gt @e28 encoded dash": d(E28, T88.replace("-", "%2D", 1), "supported_rate_gt.xlsx"),
            "88 gt @e28 double encoded": d(E28, T88.replace("-", "%252D", 1), "supported_rate_gt.xlsx"),
            "88 gt @e28 upper": d(E28, T88.upper(), "supported_rate_gt.xlsx"),
            "88 gt @e28 encoded slash": BASE + E28 + "/multi_apps%2F" + T88 + "/supported_rate_gt.xlsx",
            "88 gt @e28 alias host": hub_alias + E28 + "/multi_apps/" + T88 + "/supported_rate_gt.xlsx",
            "88 gt @e28 cache": e28_cache,
            "88 pinned + query": d(OWN88, T88, "supported_rate_gt.xlsx") + "?download=1",
        }
        for name, url in urls.items():
            self.assertNotIn(url, tp.PINNED_URLS, name)
            self.assertEqual(refused(tp.check_hop, url), hf.FETCH_UNPINNED, name)
            # ... as a first hop, and as a redirect hop of any chain, never sent.
            for prev in (("other", None), ("pinned", "libreoffice_calc/t/a.xlsx"), ("cdn", None)):
                self.assertEqual(refused(tp.check_hop, url, prev), hf.FETCH_UNPINNED, name)
            s, cls = self.guard(bodies={url: b"\0" * 6562})
            self.assertEqual(self.outcome(s.request, "GET", url), "refused:" + hf.FETCH_UNPINNED, name)
            self.assertEqual(self.outcome(s.send, Prepared(url)), "refused:" + hf.FETCH_UNPINNED, name)
            s, cls = self.guard(routes={"https://example.invalid/a": url}, bodies={url: b"x"})
            self.assertEqual(self.outcome(s.request, "GET", "https://example.invalid/a"),
                             "refused:" + hf.FETCH_UNPINNED, name)
            self.assertEqual(cls.calls, ["https://example.invalid/a"], name)
        # The same file at its pinned revision is accepted (and then byte-checked).
        self.assertEqual(tp.check_hop(d(OWN88, T88, "supported_rate_gt.xlsx")),
                         ("task", d(OWN88, T88, "supported_rate_gt.xlsx")))
        self.assertEqual(tp.check_hop(d(E28, T47, "landscape_8s.png")),
                         ("task", d(E28, T47, "landscape_8s.png")))
        # No other R2 primary task's Hugging Face URL names either task, so none is affected.
        for t in PRIMARY:
            if t["taskId"] in (T47, T88):
                continue
            for u in hf_urls(raw(t["taskId"])):
                self.assertFalse(tp._names_pinned_task(u), u)

    def test_a_chain_reaches_at_most_one_pinned_file(self):
        # #1356 round 1, N6: pinned A redirecting to pinned B would be judged against B's pin.
        a = BASE + OWN88 + "/multi_apps/" + T88 + "/ecs15.pdf"
        b = BASE + OWN88 + "/multi_apps/" + T88 + "/supported_rate_gt.xlsx"
        size, sha = tp.TASK_PINS[T88]["files"]["supported_rate_gt.xlsx"]
        s, cls = self.guard(routes={a: b}, bodies={b: b"\0" * size})
        self.assertEqual(self.outcome(s.request, "GET", a), "refused:" + hf.FETCH_UNPINNED)
        self.assertEqual(cls.calls, [a])
        # A non-HF start, or an hf_asset_pin chain, that redirects to one pinned URL is still
        # judged against that URL's pin.
        s, _ = self.guard(routes={"https://example.invalid/a": b}, bodies={b: b"\0" * size})
        self.assertEqual(self.outcome(s.request, "GET", "https://example.invalid/a"),
                         "refused:" + tp.SHA256_MISMATCH)

    def test_the_task_cache_hop_must_have_the_recorded_query(self):
        # #1356 round 1, N1: the resolve-cache hop's query shape and etag are judged.
        seg = "multi_apps%2F" + T88 + "%2Fecs15.pdf"
        qkey = ("%2Fdatasets%2Fxlangai%2Fubuntu_osworld_file_cache%2Fresolve%2F" + OWN88 + "%2F" + seg)
        head = ("https://huggingface.co/api/resolve-cache/datasets/xlangai/ubuntu_osworld_file_cache/"
                + OWN88 + "/" + seg)
        good = head + "?" + qkey + "=&etag=%22" + "a" * 40 + "%22"
        prev = ("task", self.URL)
        with TablePatch(self.TABLE):
            self.assertEqual(tp.check_hop(good, prev), ("task-cache", self.URL))
            bad = {
                "no query": head,
                "bad etag": head + "?" + qkey + "=&etag=%22" + "g" * 40 + "%22",
                "unquoted etag": head + "?" + qkey + "=&etag=" + "a" * 40,
                "other key": head + "?" + qkey + "=&tag=%22" + "a" * 40 + "%22",
                "extra pair": good + "&x=1",
                "other resolve path": head + "?" + qkey.replace(OWN88, E28) + "=&etag=%22" + "a" * 40 + "%22",
                "value on path": head + "?" + qkey + "=1&etag=%22" + "a" * 40 + "%22",
                "fragment": good + "#x",
            }
            for name, url in bad.items():
                self.assertEqual(refused(tp.check_hop, url, prev), hf.FETCH_UNPINNED, name)

    def test_install_is_idempotent_marked_and_never_shadowed(self):
        module, session = fake_requests({}, {})
        tp.install_fetch_guard(module)
        req, snd = session.request, session.send
        tp.install_fetch_guard(module)
        self.assertIs(session.request, req)
        self.assertIs(session.send, snd)
        for fn in (req, snd):
            self.assertTrue(fn.myco_hf_guard and fn.myco_hf_task_pins)
        hf.install_fetch_guard(module)  # a later hf_asset_pin install is a no-op
        self.assertIs(session.request, req)
        self.assertIs(session.send, snd)
        # hf_asset_pin's guard first would refuse the pinned URLs: the install refuses instead.
        module, session = fake_requests({}, {})
        hf.install_fetch_guard(module)
        self.assertEqual(refused(tp.install_fetch_guard, module), tp.GUARD_SHADOWED)
        self.assertFalse(getattr(session.send, "myco_hf_task_pins", False))
        # A prepared request without a url is refused.
        module, session = fake_requests({}, {})
        tp.install_fetch_guard(module)
        self.assertEqual(refused(session().send, object()), hf.FETCH_UNPINNED)

    def test_no_network(self):
        self.assertEqual(NETWORK, [])


class RealEnvFactoryTest(unittest.TestCase):
    """#1356 round 1, B2: the real-run entry point, ``osworld_parity.real_env_factory``, installs
    this module's guard, so a drifted pinned file is refused on the real path too. Step 4 of
    r2-setup-check hashes only setup downloads: each task's evaluator-only reference (881deb30's
    expected output ``supported_rate_gt.xlsx``, 47f7c0ce's ``landscape_8s.png``) is pinned by
    this guard alone. With a fake ``requests`` and a fake ``desktop_env.desktop_env``, as
    osworld_fleet_check.py's #1021 B3 test does."""

    EVALUATOR_ONLY = (
        (T88, OWN88, "supported_rate_gt.xlsx"),
        (T47, E28, "landscape_8s.png"),
    )

    def run_factory(self, routes, bodies):
        import importlib.abc  # noqa: PLC0415
        import importlib.machinery  # noqa: PLC0415

        module, session = fake_requests(routes, bodies)
        made = {}

        class FakeDesktopEnv:
            def __init__(self, **kwargs):
                made.update(kwargs)

        class Loader(importlib.abc.Loader):
            def create_module(self, spec):
                return None

            def exec_module(self, mod):
                mod.DesktopEnv = FakeDesktopEnv

        class Finder(importlib.abc.MetaPathFinder):
            def find_spec(self, name, path=None, target=None):
                if name == "desktop_env":
                    return importlib.machinery.ModuleSpec(name, Loader(), is_package=True)
                if name == "desktop_env.desktop_env":
                    return importlib.machinery.ModuleSpec(name, Loader())
                return None

        saved = {k: sys.modules.pop(k, None)
                 for k in ("requests", "desktop_env", "desktop_env.desktop_env")}
        saved_path = list(sys.path)
        saved_env = os.environ.pop(parity.RECORDING_UPDATE_ENV, None)
        finder = Finder()
        sys.modules["requests"] = module
        sys.meta_path.insert(0, finder)
        try:
            parity.real_env_factory(str(OSWORLD), "myco-fleet")()
        finally:
            sys.meta_path.remove(finder)
            sys.path[:] = saved_path
            if saved_env is not None:
                os.environ[parity.RECORDING_UPDATE_ENV] = saved_env
            for k, v in saved.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v
        self.assertEqual(made.get("provider_name"), "myco-fleet")
        return session(), session

    def fetch(self, s, url):
        try:
            return s.request("GET", url).content
        except hf.HfPinRefused as exc:
            return "refused:" + exc.code

    def test_the_real_factory_refuses_a_drifted_evaluator_only_file(self):
        for task_id, rev, name in self.EVALUATOR_ONLY:
            url = BASE + rev + "/multi_apps/" + task_id + "/" + name
            self.assertIn(url, tp.PINNED_URLS, name)
            size, sha = tp.TASK_PINS[task_id]["files"][name]
            for body, code in ((b"\0" * size, tp.SHA256_MISMATCH),
                               (b"\0" * (size + 1), tp.SIZE_MISMATCH),
                               (b"\0" * (size - 1), tp.SIZE_MISMATCH),
                               (b"", tp.SIZE_MISMATCH)):
                s, cls = self.run_factory({}, {url: body})
                self.assertEqual(self.fetch(s, url), "refused:" + code, (name, len(body)))
                self.assertEqual(cls.calls, [url], name)
            # ... also through the recorded CDN redirect form.
            cdn = "https://us.aws.cdn.hf.co/xet-bridge-us/x/y?Signature=x"
            s, _ = self.run_factory({url: cdn}, {cdn: b"\0" * size})
            self.assertEqual(self.fetch(s, url), "refused:" + tp.SHA256_MISMATCH, name)

    def test_the_real_factory_returns_exactly_the_pinned_bytes(self):
        good = b"pinned bytes"
        for task_id, rev, name in self.EVALUATOR_ONLY:
            url = BASE + rev + "/multi_apps/" + task_id + "/" + name
            table = {url: dict(tp.PINNED_URLS[url], size=len(good),
                               sha256=hashlib.sha256(good).hexdigest())}
            with TablePatch(table):
                s, _ = self.run_factory({}, {url: good})
                self.assertEqual(self.fetch(s, url), good, name)

    def test_the_real_factory_refuses_881deb30s_e28460ae_expected_output(self):
        url = BASE + E28 + "/multi_apps/" + T88 + "/supported_rate_gt.xlsx"
        s, cls = self.run_factory({}, {url: b"\0" * 6562})
        self.assertEqual(self.fetch(s, url), "refused:" + hf.FETCH_UNPINNED)
        self.assertEqual(cls.calls, [])


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]], verbosity=1)
