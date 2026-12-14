"""R2 fidelity gaps G1 and G2: keep what OSWorld scored, and hash the task file (#1308 item 7).

The R2 pre-registration draft (``docs/benchmark/upstream/r2-public-prereg-draft-v1.json``,
``fidelityGapControls``) registers two controls this module implements, under the readings the
lead ruled on #1308 (issuecomment-7686136444, "the builder's narrow readings stand"):

G1. After DesktopEnv.evaluate's postconfig and before the desktop is removed, for every getter
the evaluator calls (result and expected), keep the value ``keptValueByGetter`` names for its
type under ``<run>/osworld-scored/``, read-only. The digests go in a separate per-run manifest,
``<run>/osworld-scored/manifest.json``, which names the run stamp's ``sha256``; the sealed run
stamp is never touched. A getter's index is ``result-<i>`` or ``expected-<i>``, ``i`` its
position in the evaluator's ``result`` or ``expected`` list (0 for a single getter).

G2. The task file's SHA-256 as the runner read it (its raw bytes), before the HF-revision
rewrite, must equal the registered ``taskFileSha256`` or the run is ungradable
(``TASK_FILE_NOT_PINNED``). After the rewrite (``hf_asset_pin.pin_example`` rewrites the parsed
dict, not file bytes), the digest is the SHA-256 of the rewritten example's canonical JSON:
``json.dumps(sort_keys=True, ensure_ascii=False, separators=(",", ":"))``, UTF-8. Both go in
the same per-run manifest (``taskFile``), for the reason G1's go there: the stamp is sealed
before the runner reads the task file.

How the runner uses it, per task (``ScoredKeeper``):

* ``keeper.load_example(config_path, example, pin)`` where the runner pins the HF assets: it
  reads ``config_path``'s bytes again, refuses them unless they parse to the ``example`` the
  runner holds and hash to the registered digest, and returns ``pin(example)``. A refusal
  writes the manifest and raises ``TaskFileNotPinned``.
* ``keeper.arm(env)`` before ``lib_run_single.run_single_example``: it shadows ``env.evaluate``
  on that instance only. The shadow wraps the getters DesktopEnv resolved at reset
  (``env.result_getter``, ``env.expected_getter``) with recorders, calls the class's own
  ``evaluate`` unchanged (postconfig, getters, metrics: DesktopEnv.evaluate is untouched), keeps
  each called getter's value right after it returns, writes the manifest and returns
  ``evaluate``'s own result, or re-raises its own exception. Keeping never raises into the
  runner: a value it cannot keep is recorded with its code.

What is kept, by getter type (``KEPT_VALUE``; a type outside it is ``GETTER_TYPE_NOT_REGISTERED``):

* ``vm_file``: each guest file the getter downloaded to ``env.cache_dir/<dest>`` during the call
  (a file written or changed by the call), copied to ``osworld-scored/<guest path>``; a guest
  path the getter could not read (nothing written) is recorded ``read: false``.
* ``vm_command_line``: the returned string, UTF-8, to ``getters/<index>.txt``; null as null.
* ``cache_file``: the bytes at the returned host path, to ``getters/<index>``.
* ``cloud_file``: each URL and the SHA-256 of ``env.cache_dir/<dest>`` (a fixed reference).
* ``local_file``: the path and the SHA-256 of the file at the returned path (a fixed reference).
* ``background_image_in_slide``, ``audio_in_slide``: the ``.pptx`` the call wrote into the
  cache (exactly one; the getter reads it from the guest), kept as a vm_file at
  ``osworld-scored/<ppt_file_path>``, and the bytes at the returned path, to
  ``getters/<index><suffix>``; null as null.
* ``accessibility_tree``: the returned string, UTF-8, to ``getters/<index>.xml``; null as null.
* ``rule``: nothing; the rule is pinned by the task file's digest.
* no getter (``none``, upstream's infeasible case): nothing; the manifest says ``noGetter``.

Codes (``notKeptCodes``): ``SCORED_FILE_NOT_KEPT`` when a guest file was read (by ``vm_file`` or
inside a slide getter) and its bytes are not kept; ``GETTER_VALUE_NOT_KEPT`` when another kept
value is missing. Each makes the trial ungradable. Getters the evaluator never called (an
``or``/``and`` short cut) have ``called: false`` and nothing kept.

Standard library only. It imports nothing from OSWorld, the gate or the grader.
"""

import hashlib
import json
import os
import re

MANIFEST_SCHEMA = "myco.r2-osworld-scored/1"
SCORED_DIR = "osworld-scored"
MANIFEST_FILE = "manifest.json"
GETTERS_DIR = "getters"
RUN_STAMP_ENV = "MYCO_FLEET_RUN_STAMP"
SHA256 = re.compile(r"^[0-9a-f]{64}$")

#: Every getter type R2 registers a kept value for (``keptValueByGetter``'s keys).
KEPT_VALUE = (
    "vm_file",
    "vm_command_line",
    "cache_file",
    "cloud_file",
    "local_file",
    "background_image_in_slide",
    "audio_in_slide",
    "accessibility_tree",
    "rule",
    "none",
)
SLIDE_TYPES = ("background_image_in_slide", "audio_in_slide")

SCORED_FILE_NOT_KEPT = "SCORED_FILE_NOT_KEPT"
GETTER_VALUE_NOT_KEPT = "GETTER_VALUE_NOT_KEPT"
GETTER_TYPE_NOT_REGISTERED = "GETTER_TYPE_NOT_REGISTERED"
TASK_FILE_NOT_PINNED = "TASK_FILE_NOT_PINNED"
HF_PIN_REFUSED = "HF_PIN_REFUSED"
RUN_STAMP_UNNAMED = "RUN_STAMP_UNNAMED"
EVALUATE_NOT_CALLED = "EVALUATE_NOT_CALLED"


class TaskFileNotPinned(Exception):
    """The task file the runner read is not the registered one (``TASK_FILE_NOT_PINNED``)."""


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def canonical_json_sha256(value):
    """SHA-256 of ``value`` as canonical JSON (sorted keys, no spaces, UTF-8, no escaping)."""
    text = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return sha256_bytes(text.encode("utf-8"))


def getter_slots(evaluator):
    """The getters an evaluator names, in the order DesktopEnv.evaluate calls them.

    Each is ``(index, role, position, config)``: ``result-<i>`` then ``expected-<i>`` for each
    metric ``i``. A role given as one object is position 0. An ``expected`` entry that is null
    or empty is no getter. A task with no ``result`` has no getter (``none``).
    """
    def as_list(value):
        if value is None:
            return []
        return list(value) if isinstance(value, list) else [value]

    results = as_list(evaluator.get("result")) if evaluator.get("result") else []
    expected = as_list(evaluator.get("expected")) if evaluator.get("expected") else []
    slots = []
    for i in range(max(len(results), len(expected))):
        if i < len(results) and results[i]:
            slots.append(("result-%d" % i, "result", i, results[i]))
        if i < len(expected) and expected[i]:
            slots.append(("expected-%d" % i, "expected", i, expected[i]))
    return slots


def getter_types(evaluator):
    """The getter types an evaluator uses, ``none`` for a task with no getter."""
    slots = getter_slots(evaluator)
    if not any(role == "result" for _, role, _, _ in slots):
        return {"none"} | {cfg.get("type") for _, _, _, cfg in slots}
    return {cfg.get("type") for _, _, _, cfg in slots}


def _stat(path):
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_ino, st.st_size, st.st_mtime_ns)


def _cache_listing(cache_dir):
    try:
        names = os.listdir(cache_dir)
    except OSError:
        return {}
    return {name: _stat(os.path.join(cache_dir, name)) for name in names}


def _guest_rel(guest_path):
    """``osworld-scored``-relative path for a guest path, or None if it is not a plain one."""
    if not isinstance(guest_path, str) or not guest_path.startswith("/"):
        return None
    parts = [p for p in guest_path.split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        return None
    if parts[0] in (GETTERS_DIR, MANIFEST_FILE):
        return None
    return "/".join(parts)


class ScoredKeeper:
    """One task's G1 keeper and G2 task-file check, bound to its run directory."""

    def __init__(self, run_dir, task_id, registered_task_sha256, run_stamp_sha256=None):
        self.run_dir = run_dir
        self.root = os.path.join(run_dir, SCORED_DIR)
        self.task_id = task_id
        self.registered = registered_task_sha256
        if run_stamp_sha256 is None:
            run_stamp_sha256 = os.environ.get(RUN_STAMP_ENV)
        self.run_stamp = run_stamp_sha256 if isinstance(run_stamp_sha256, str) and \
            SHA256.match(run_stamp_sha256) else None
        self.task_file = None
        self.task_codes = []
        self.entries = []
        self.no_getter = None
        self.evaluate = "notCalled"
        self.written = False
        os.makedirs(self.root, exist_ok=False)

    # G2 -------------------------------------------------------------------------------------

    def load_example(self, config_path, example, pin):
        """The HF-pinned example, after checking the task file the runner read (G2)."""
        with open(config_path, "rb") as f:
            raw = f.read()
        before = sha256_bytes(raw)
        self.task_file = {
            "path": config_path,
            "registeredSha256": self.registered,
            "sha256BeforeRewrite": before,
            "sha256AfterRewrite": None,
        }
        try:
            same = json.loads(raw.decode("utf-8")) == example
        except ValueError:
            same = False
        if not same or before != self.registered:
            self.task_codes.append(TASK_FILE_NOT_PINNED)
            self.write_manifest()
            raise TaskFileNotPinned(TASK_FILE_NOT_PINNED)
        try:
            pinned = pin(example)
        except Exception:
            self.task_codes.append(HF_PIN_REFUSED)
            self.write_manifest()
            raise
        self.task_file["sha256AfterRewrite"] = canonical_json_sha256(pinned)
        return pinned

    # G1 -------------------------------------------------------------------------------------

    def arm(self, env):
        """Shadow ``env.evaluate`` on this instance with the keeping evaluate (G1)."""
        original = type(env).evaluate
        keeper = self

        def evaluate():
            wrapped = keeper._wrap_getters(env)
            try:
                result = original(env)
            except BaseException:
                keeper.evaluate = "raised"
                raise
            else:
                keeper.evaluate = "returned"
                return result
            finally:
                for name, value in wrapped.items():
                    setattr(env, name, value)
                keeper.write_manifest()

        env.evaluate = evaluate
        return evaluate

    def _wrap_getters(self, env):
        slots = getter_slots(env.evaluator)
        self.no_getter = not any(role == "result" for _, role, _, _ in slots)
        by_slot = {}
        for index, role, position, cfg in slots:
            entry = {"index": index, "type": cfg.get("type"), "called": False}
            if entry["type"] not in KEPT_VALUE or entry["type"] == "none":
                entry["codes"] = [GETTER_TYPE_NOT_REGISTERED]
            self.entries.append(entry)
            by_slot[(role, position)] = entry
        saved = {}
        for role, name in (("result", "result_getter"), ("expected", "expected_getter")):
            getter = getattr(env, name, None)
            saved[name] = getter
            if isinstance(getter, list):
                setattr(env, name, [self._recorder(g, by_slot.get((role, i)))
                                    for i, g in enumerate(getter)])
            else:
                setattr(env, name, self._recorder(getter, by_slot.get((role, 0))))
        return saved

    def _recorder(self, getter, entry):
        if getter is None or entry is None:
            return getter
        keeper = self

        def recorded(env, config):
            before = keeper._before(env, entry["type"], config)
            try:
                value = getter(env, config)
            except BaseException:
                entry["called"] = True
                entry["raised"] = True
                raise
            entry["called"] = True
            try:
                keeper._keep(env, entry, config, value, before)
            except Exception:
                entry.setdefault("codes", []).append(
                    SCORED_FILE_NOT_KEPT if entry["type"] in ("vm_file",) + SLIDE_TYPES
                    else GETTER_VALUE_NOT_KEPT)
            return value

        return recorded

    def _before(self, env, kind, config):
        cache_dir = getattr(env, "cache_dir", None) or ""
        if kind == "vm_file":
            return {d: _stat(os.path.join(cache_dir, d)) for d in self._pairs(config)[1]
                    if isinstance(d, str)}
        if kind in SLIDE_TYPES:
            return _cache_listing(cache_dir)
        return None

    @staticmethod
    def _pairs(config):
        if config.get("multi", False):
            paths, dests = config.get("path") or [], config.get("dest") or []
        else:
            paths, dests = [config.get("path")], [config.get("dest")]
        return list(paths), list(dests)

    def _put(self, rel, data):
        dest = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        tmp = dest + ".myco-tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, dest)
        return {"file": rel, "sha256": sha256_bytes(data), "bytes": len(data)}

    def _copy_guest_file(self, guest_path, local):
        rel = _guest_rel(guest_path)
        if rel is None:
            raise ValueError("guest path not plain")
        with open(local, "rb") as f:
            data = f.read()
        return dict(guestPath=guest_path, read=True, **self._put(rel, data))

    def _keep(self, env, entry, config, value, before):
        kind = entry["type"]
        codes = entry.setdefault("codes", [])
        cache_dir = getattr(env, "cache_dir", None) or ""
        index = entry["index"]
        if kind == "vm_file":
            kept = []
            for guest_path, dest in zip(*self._pairs(config)):
                local = os.path.join(cache_dir, dest) if isinstance(dest, str) else None
                now = _stat(local) if local else None
                if now is None or now == before.get(dest):
                    kept.append({"guestPath": guest_path, "read": False})
                    continue
                try:
                    kept.append(self._copy_guest_file(guest_path, local))
                except (OSError, ValueError):
                    kept.append({"guestPath": guest_path, "read": True, "file": None})
                    codes.append(SCORED_FILE_NOT_KEPT)
            entry["kept"] = kept
        elif kind in ("vm_command_line", "accessibility_tree"):
            if value is None:
                entry["kept"] = {"value": None}
            elif isinstance(value, str):
                suffix = ".txt" if kind == "vm_command_line" else ".xml"
                entry["kept"] = self._put("%s/%s%s" % (GETTERS_DIR, index, suffix),
                                          value.encode("utf-8"))
            else:
                entry["kept"] = None
                codes.append(GETTER_VALUE_NOT_KEPT)
        elif kind == "cache_file":
            try:
                with open(value, "rb") as f:
                    entry["kept"] = dict(cachePath=config.get("path"),
                                         **self._put("%s/%s" % (GETTERS_DIR, index), f.read()))
            except (OSError, TypeError, ValueError):
                entry["kept"] = None
                codes.append(GETTER_VALUE_NOT_KEPT)
        elif kind == "cloud_file":
            kept = []
            for url, dest in zip(*self._pairs(config)):
                try:
                    with open(os.path.join(cache_dir, dest), "rb") as f:
                        kept.append({"url": url, "sha256": sha256_bytes(f.read())})
                except (OSError, TypeError):
                    kept.append({"url": url, "sha256": None})
                    codes.append(GETTER_VALUE_NOT_KEPT)
            entry["kept"] = kept
        elif kind == "local_file":
            try:
                with open(value, "rb") as f:
                    entry["kept"] = {"path": config.get("path"), "sha256": sha256_bytes(f.read())}
            except (OSError, TypeError, ValueError):
                entry["kept"] = None
                codes.append(GETTER_VALUE_NOT_KEPT)
        elif kind in SLIDE_TYPES:
            after = _cache_listing(cache_dir)
            written = sorted(name for name, st in after.items()
                             if name.lower().endswith(".pptx") and st is not None
                             and before.get(name) != st)
            kept = {"pptx": None, "value": None}
            if len(written) == 1:
                try:
                    kept["pptx"] = self._copy_guest_file(config.get("ppt_file_path"),
                                                         os.path.join(cache_dir, written[0]))
                except (OSError, ValueError):
                    kept["pptx"] = {"guestPath": config.get("ppt_file_path"), "read": True,
                                    "file": None}
                    codes.append(SCORED_FILE_NOT_KEPT)
            elif value is not None or written:
                # The slide's media came from a .pptx read from the guest, which is not kept.
                kept["pptx"] = {"guestPath": config.get("ppt_file_path"), "read": True,
                                "file": None}
                codes.append(SCORED_FILE_NOT_KEPT)
            else:
                kept["pptx"] = {"guestPath": config.get("ppt_file_path"), "read": False}
            if value is not None:
                try:
                    suffix = os.path.splitext(value)[1] if isinstance(value, str) else ""
                    with open(value, "rb") as f:
                        kept["value"] = self._put("%s/%s%s" % (GETTERS_DIR, index, suffix),
                                                  f.read())
                except (OSError, TypeError, ValueError):
                    codes.append(GETTER_VALUE_NOT_KEPT)
            entry["kept"] = kept
        elif kind == "rule":
            entry["kept"] = {"pinnedBy": "taskFileSha256"}
        if not codes:
            del entry["codes"]

    # The manifest -----------------------------------------------------------------------------

    def manifest(self):
        codes = list(self.task_codes)
        if self.run_stamp is None:
            codes.append(RUN_STAMP_UNNAMED)
        if self.task_file is None:
            codes.append(TASK_FILE_NOT_PINNED)
        if self.evaluate == "notCalled" and not self.task_codes:
            codes.append(EVALUATE_NOT_CALLED)
        for entry in self.entries:
            codes.extend(entry.get("codes", []))
        return {
            "schema": MANIFEST_SCHEMA,
            "runStampSha256": self.run_stamp,
            "taskId": self.task_id,
            "taskFile": self.task_file,
            "evaluate": self.evaluate,
            "noGetter": self.no_getter,
            "getters": self.entries,
            "codes": sorted(set(codes)),
        }

    def write_manifest(self):
        """Write the manifest once, then make everything under ``osworld-scored`` read-only.

        Never raises: a manifest that cannot be written is missing, which the grader reads as
        nothing kept (fail closed).
        """
        if self.written:
            return False
        self.written = True
        try:
            data = (json.dumps(self.manifest(), indent=2, sort_keys=True) + "\n").encode("utf-8")
            path = os.path.join(self.root, MANIFEST_FILE)
            with open(path, "xb") as f:
                f.write(data)
            for top, dirs, files in os.walk(self.root, topdown=False):
                for name in files:
                    os.chmod(os.path.join(top, name), 0o444)
                for name in dirs:
                    os.chmod(os.path.join(top, name), 0o555)
            os.chmod(self.root, 0o555)
            return True
        except Exception:
            return False


def inventory():
    """The registered getter types, as a set (``keptValueByGetter``'s keys)."""
    return set(KEPT_VALUE)


__all__ = [
    "KEPT_VALUE", "MANIFEST_FILE", "MANIFEST_SCHEMA", "SCORED_DIR", "ScoredKeeper",
    "TaskFileNotPinned", "canonical_json_sha256", "getter_slots", "getter_types", "inventory",
]
