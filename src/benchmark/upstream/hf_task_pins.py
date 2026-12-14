"""Per-task Hugging Face asset pins, by SHA-256 and size (R2 item 6, #1308).

Two R2 primary tasks name their Hugging Face assets at revisions of the pinned dataset other than
``hf_asset_pin.HF_REVISION``, so ``hf_asset_pin.pin_example`` refuses both
(``HF_ASSET_REVISION_UNPINNED``). Lead ruling outer-20261214T1220Z-881deb30 (#1308
issuecomment-7698673711): pin each task at the revision whose files match its own expected output,
in the setup layer, keep all 35 tasks, and pin every such file by SHA-256 and size:

- 47f7c0ce at ``e28460ae…``, where its 3 files are byte-identical to its own revision
  ``0e9ac70d…`` (#1308 issuecomment-7698068192);
- 881deb30 at its own revision ``249d2aa7…``. Its ``supported_rate.xlsx`` and
  ``supported_rate_gt.xlsx`` (the expected output) differ at ``e28460ae…``, so those copies are
  never used.

``TASK_PINS`` holds the 24 measured values from issuecomment-7698673711, copied exactly. Every
other task keeps ``hf_asset_pin``'s rule unchanged: this module hands it every other task.

- ``pin_example(example)``: for a task in ``TASK_PINS`` (by its ``id``), every Hugging Face URL in
  its configuration must be exactly one of its pinned files, named at the task's own revision or
  at the pinned one, and is rewritten to the pinned revision; any other Hugging Face URL or
  mention is refused with ``hf_asset_pin``'s codes. Any other task goes to
  ``hf_asset_pin.pin_example`` unchanged.
- ``install_fetch_guard()``: ``hf_asset_pin``'s fetch guard, judged by ``check_hop``, which also
  accepts the 24 pinned URLs (and their same-revision resolve-cache and CDN redirect hops, as
  ``hf_asset_pin`` accepts for its own revision). Any other Hugging Face URL that names one of
  the two tasks, at any revision (881deb30's ``e28460ae…`` copies, or a file the table does not
  list), is refused ``HF_FETCH_UNPINNED`` before it is sent. A request chain that reached a
  pinned URL returns only when the response body is exactly that file's pinned bytes: a
  different size raises ``HF_ASSET_SIZE_MISMATCH`` and different bytes of the same size
  ``HF_ASSET_SHA256_MISMATCH``, before the caller sees the response; a chain that reaches a
  second, different pinned URL is refused. A pinned file that drifts is refused, never scored.

``hf_asset_pin.py`` itself is not changed: its SHA-256 is pinned for R1 run stamps
(``OSWORLD_HF_ASSETS.moduleSha256`` in pins.ts, checked by r1-grade.ts). This module is used by
the parity loader (``osworld_parity.load_task`` and ``real_env_factory``) and so by
scripts/r2-setup-check.py, which also checks each pinned file's size and SHA-256 on the desktop
after setup. No file is downloaded, cached or written by this module.
"""

import copy
import hashlib
import threading
from urllib.parse import parse_qsl, unquote

import hf_asset_pin as hf

RULING = "outer-20261214T1220Z-881deb30"
EVIDENCE = ("#1308 issuecomment-7698068192 (byte identity at e28460ae), "
            "#1308 issuecomment-7698673711 (the 24 measured pins)")

RESOLVE = "https://huggingface.co/datasets/" + hf.HF_REPO + "/resolve/"
CACHE = "https://huggingface.co/api/resolve-cache/datasets/" + hf.HF_REPO + "/"
TASK_DIR = "multi_apps"

# task id -> the revision its task file names, the revision fetched, and each file under
# multi_apps/<task id>/ as (size in bytes, SHA-256). The 24 values of issuecomment-7698673711.
TASK_PINS = {
    "47f7c0ce-a5fb-4100-a5e6-65cd0e7429e5": {
        "taskRevision": "0e9ac70ded1ffb24ffb9c72cb20c16bcdcb6a836",
        "revision": "e28460ae734cb1b33901d232cef8747c20ccd677",
        "files": {
            "Robotic_Workshop_Infographics.pptx":
                (381651, "48860d92c6cd10e3492abad596fc15c5eb56a1d6d9508c886a75b8757bcad06d"),
            "landscape.mp4":
                (9362831, "d39162e1d519e978261ad4ae824d4446f511936c80d5ce2e085cf617eae04c35"),
            "landscape_8s.png":
                (2255682, "4c290a3bc688272a6f6c2b3a965029ad95d81cde25bb028a8b5803e401d4e725"),
        },
    },
    "881deb30-9549-4583-a841-8270c65f2a17": {
        "taskRevision": "249d2aa77e3e3d0c0220405b251236c376044f2f",
        "revision": "249d2aa77e3e3d0c0220405b251236c376044f2f",
        "files": {
            "customer-information-sheet-for-inward-payments-to-hong-kong.pdf":
                (325824, "6917e48e10e0e97d681f821f7c3ec3556ff2917901bf14f5d49727c5bbc3a8b3"),
            "ecs15.pdf": (142850, "83f5aa554bb129b431733ac9157fb0024b3d17a0ccb193e557fd6b9deead3a7d"),
            "ecs16.pdf": (83414, "b495e549d5920a7e01fd09ea1d73630442ba57a4686ffb2e5507658ad22a3cd4"),
            "ecs17.pdf": (61563, "c069c5beae098968b894d2995230ef318efcf55646fe66b14fae69c347afa435"),
            "ecs18.pdf": (34295, "ed32fe82f027b74f7f15ddba998c5fb9e596495823a071cecc8fa66395b54377"),
            "ecs19.pdf": (52415, "ee4a6059222c436a10fad59859f26086466f4c35fcf0e8ae8f1114b858603936"),
            "ecs20.pdf": (71781, "1235e7542c5d5f11e07f5091f9103d84094c56938880604d813d557a7358b013"),
            "ecs21.pdf": (60133, "c31e5e282176184d3c89d89bd5ee301a668dd8d04eb993447b3fce06ed464ffd"),
            "ecs22.pdf": (34505, "23f870f0d7844bf4e33d5e3e75be699d16d46d147273ee24cc5483fb41362b3b"),
            "ecs23.pdf": (39866, "813ccb13a3293f4506998b0c0041099b8d6827ec9090942adcdb61292dd2da07"),
            "grf15.pdf": (104127, "8b261f7626f6a8ba9cc18d829353e5b179d377e7249dd72ac514ea068ce7bfae"),
            "grf16.pdf": (65416, "8bae643fe33fba98aa467619d9278caa5d2693ffa5a19dda758714a700265253"),
            "grf17.pdf": (62448, "fe9c5a6272791118a94386ecd70e0198a5b1daff7757816dbafafaf1e0a88d03"),
            "grf18.pdf": (36777, "75aabf4ac6be1810f56e49c4b8ffe2e54cd242cab02c8cdcb7e178d63f79965f"),
            "grf19.pdf": (53233, "f4259b1dd297d7402fa5b59c23216c91b5a3b93dd1fdf4eb16aedefb639fc904"),
            "grf20.pdf": (59534, "992efbaf69d2a8215dbfd79d35a6351e81ffba93f498c6db2213c14ac568048d"),
            "grf21.pdf": (61448, "c5f4561313fa63a1510a0b9f8aff3945626db5014022f7a4706ab29a721e4292"),
            "grf22.pdf": (35734, "9dd404f1617523ba087fbc9fba6dbbbb1ed093b992072f22d197966e6ec4dab1"),
            "grf23.pdf": (40536, "b41ae005ed3a09f73dc2a1cfb406a1e6b14423293e49f8c00729cc89cdf5bba5"),
            "supported_rate.xlsx":
                (5262, "e866c2d2843fe32b2a34f66011ffedb20d0b737c1f84ad822f1390d3145dd09f"),
            "supported_rate_gt.xlsx":
                (5700, "02b7f5bb054f542d644ee318165cc6b9c79c9bee07b1370038edec2b1e5703be"),
        },
    },
}

# Codes (fail closed; never shown to the agent). The URL and fetch codes are hf_asset_pin's.
SIZE_MISMATCH = "HF_ASSET_SIZE_MISMATCH"
SHA256_MISMATCH = "HF_ASSET_SHA256_MISMATCH"
GUARD_SHADOWED = "HF_TASK_PIN_GUARD_SHADOWED"
CODES = (SIZE_MISMATCH, SHA256_MISMATCH, GUARD_SHADOWED)


def pinned_url(revision, task_id, name):
    return RESOLVE + revision + "/" + TASK_DIR + "/" + task_id + "/" + name


def _index(pins):
    """The fetched URL of each pinned file -> what it must be."""
    out = {}
    for task_id, pin in pins.items():
        for name, (size, sha256) in pin["files"].items():
            out[pinned_url(pin["revision"], task_id, name)] = {
                "taskId": task_id, "revision": pin["revision"],
                "path": TASK_DIR + "/" + task_id + "/" + name, "size": size, "sha256": sha256}
    return out


PINNED_URLS = _index(TASK_PINS)


def verify(url, data, pinned=None):
    """Raise ``HfPinRefused`` unless ``data`` are exactly the pinned bytes of ``url``.

    ``url`` must be one of the pinned URLs (``PINNED_URLS``, or the table ``pinned`` given);
    anything else is ``HF_FETCH_UNPINNED``. The size is judged first, then the SHA-256.
    """
    entry = (PINNED_URLS if pinned is None else pinned).get(url)
    if entry is None:
        raise hf.HfPinRefused(hf.FETCH_UNPINNED)
    if not isinstance(data, (bytes, bytearray)) or len(data) != entry["size"]:
        raise hf.HfPinRefused(SIZE_MISMATCH)
    if hashlib.sha256(bytes(data)).hexdigest() != entry["sha256"]:
        raise hf.HfPinRefused(SHA256_MISMATCH)


def _pin_task_string(value, task_id, pin, counts):
    tokens = hf._URL_TOKEN.findall(value)
    if not any(hf.is_hf_url(t) for t in tokens) and not hf._HF_MENTION.search(value):
        return value
    for revision in (pin["taskRevision"], pin["revision"]):
        prefix = pinned_url(revision, task_id, "")
        if value.startswith(prefix) and value[len(prefix):] in pin["files"]:
            pinned = pinned_url(pin["revision"], task_id, value[len(prefix):])
            counts["rewritten" if pinned != value else "kept"] += 1
            return pinned
    if tokens != [value]:
        raise hf.HfPinRefused(hf.EMBEDDED_URL)
    raise hf.HfPinRefused(hf.UNPINNED_REVISION)


def _walk(node, task_id, pin, counts):
    if isinstance(node, str):
        return _pin_task_string(node, task_id, pin, counts)
    if isinstance(node, dict):
        return {k: _walk(v, task_id, pin, counts) for k, v in node.items()}
    if isinstance(node, list):
        return [_walk(v, task_id, pin, counts) for v in node]
    return node


def pin_example_counted(example):
    """``(pinned copy, {"rewritten": n, "kept": m})``; raises HfPinRefused (see module doc)."""
    task_id = example.get("id") if isinstance(example, dict) else None
    pin = TASK_PINS.get(task_id) if isinstance(task_id, str) else None
    if pin is None:
        return hf.pin_example_counted(example)
    counts = {"rewritten": 0, "kept": 0}
    return _walk(copy.deepcopy(example), task_id, pin, counts), counts


def pin_example(example):
    """A copy of one task configuration with every Hugging Face URL pinned (see module doc)."""
    return pin_example_counted(example)[0]


def _cache_hop_ok(url, entry):
    """``hf_asset_pin._cache_hop_ok`` for a pinned file's own revision and path."""
    prefix = CACHE + entry["revision"] + "/"
    if not url.startswith(prefix) or "#" in url:
        return False
    segment, sep, query = url[len(prefix):].partition("?")
    if not sep or "/" in segment or not hf._SEGMENT.fullmatch(segment):
        return False
    decoded = unquote(segment)
    if decoded != entry["path"] or "%" in decoded:
        return False
    try:
        pairs = parse_qsl(query, keep_blank_values=True, strict_parsing=True)
    except ValueError:
        return False
    resolve_path = "/datasets/" + hf.HF_REPO + "/resolve/" + entry["revision"] + "/" + entry["path"]
    return (len(pairs) == 2 and pairs[0] == (resolve_path, "") and pairs[1][0] == "etag"
            and bool(hf._ETAG.fullmatch(pairs[1][1])))


def _names_pinned_task(url):
    """True for a Hugging Face URL (any hub host, the resolve cache or a CDN host) whose text,
    percent-decoded until it no longer changes and in lower case, holds the id of a task in
    ``TASK_PINS``: any revision, any file, any encoding of the task's directory."""
    if not hf.is_hf_url(url):
        return False
    text = url
    for _ in range(8):
        decoded = unquote(text)
        if decoded == text:
            break
        text = decoded
    else:
        return True  # still changing: fail closed
    text = text.lower()
    return any(task_id in text for task_id in TASK_PINS)


def check_hop(url, prev=None):
    """``hf_asset_pin.check_hop``, plus the pinned URLs of ``TASK_PINS``.

    A pinned URL is accepted anywhere, with state ``("task", url)``. After it only its own
    resolve-cache hop (``("task-cache", url)``) or a CDN hop; after its resolve-cache hop only a
    CDN hop. Any other Hugging Face URL that names a ``TASK_PINS`` task (``_names_pinned_task``:
    at any revision, including ``hf_asset_pin``'s own, so 881deb30's ``e28460ae…`` copies and
    any file the table does not list) is refused, ``HF_FETCH_UNPINNED``. Every other hop is
    judged by ``hf_asset_pin.check_hop`` unchanged.
    """
    if isinstance(url, bytes):
        url = url.decode("utf-8", "replace")
    url = str(url)
    if hf._host(url) is None:
        raise hf.HfPinRefused(hf.FETCH_UNPINNED)
    if url in PINNED_URLS:
        return ("task", url)
    kind = prev[0] if prev else None
    if kind == "task" and _cache_hop_ok(url, PINNED_URLS[prev[1]]):
        return ("task-cache", prev[1])
    if kind in ("task", "task-cache"):
        if hf._cdn_hop_ok(url):
            return ("cdn", None)
        raise hf.HfPinRefused(hf.FETCH_UNPINNED)
    if _names_pinned_task(url):
        raise hf.HfPinRefused(hf.FETCH_UNPINNED)
    return hf.check_hop(url, prev)


_CHAIN = threading.local()


def install_fetch_guard(requests_module=None):
    """Wrap ``Session.request`` and ``Session.send`` as ``hf_asset_pin.install_fetch_guard``
    does, judging each hop with ``check_hop``. Idempotent. A chain that passed one of the pinned
    URLs returns only after ``verify`` accepted the final response's body (read in full here;
    requests keeps it, so the caller's ``iter_content`` still yields it).

    The wrappers also carry ``hf_asset_pin``'s mark, so a later ``hf_asset_pin`` install is a
    no-op. If ``hf_asset_pin``'s own guard is already installed it would refuse the pinned
    URLs first, so this raises ``HF_TASK_PIN_GUARD_SHADOWED`` instead of installing.
    """
    if requests_module is None:
        import requests as requests_module  # noqa: PLC0415 - the runner's own dependency
    session = requests_module.sessions.Session
    original_request = session.request
    original_send = session.send
    if (getattr(original_request, "myco_hf_task_pins", False)
            and getattr(original_send, "myco_hf_task_pins", False)):
        return
    if (getattr(original_request, "myco_hf_guard", False)
            or getattr(original_send, "myco_hf_guard", False)
            or getattr(original_request, "myco_hf_task_pins", False)
            or getattr(original_send, "myco_hf_task_pins", False)):
        raise hf.HfPinRefused(GUARD_SHADOWED)

    def request(self, method, url, *args, **kwargs):
        check_hop(url, None)
        return original_request(self, method, url, *args, **kwargs)

    def send(self, prepared, *args, **kwargs):
        url = getattr(prepared, "url", None)
        if url is None:
            raise hf.HfPinRefused(hf.FETCH_UNPINNED)
        chain = _CHAIN.__dict__.setdefault("chains", [])
        if chain:  # a redirect hop of the chain the outer send started
            state = check_hop(url, chain[-1]["state"])
            if state[0] == "task":
                # One pinned file per chain: a pinned URL that redirects to another pinned URL
                # would have its bytes judged against the other file's pin.
                if chain[-1]["pinned"] not in (None, state[1]):
                    raise hf.HfPinRefused(hf.FETCH_UNPINNED)
                chain[-1]["pinned"] = state[1]
            chain[-1]["state"] = state
            return original_send(self, prepared, *args, **kwargs)
        state = check_hop(url, None)
        chain.append({"state": state, "pinned": state[1] if state[0] == "task" else None})
        try:
            response = original_send(self, prepared, *args, **kwargs)
            pinned = chain[-1]["pinned"]
        finally:
            chain.pop()
        if pinned is not None:
            verify(pinned, getattr(response, "content", None))
        return response

    for fn in (request, send):
        fn.myco_hf_guard = True
        fn.myco_hf_task_pins = True
    session.request = request
    session.send = send
