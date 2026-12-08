"""Runtime pin for the OSWorld office tasks' Hugging Face assets (#1021; #682, #954 ruling (c)).

The pinned upstream task JSONs fetch their seed and gold files from
``https://huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache/resolve/main/...``, a
moving branch. Ruling (c) allows those assets only by runtime download, referenced by pin,
never committed or redistributed. The task JSONs stay byte-identical (their digests are
pinned), so the pin is applied here, in the harness layer Myco controls:

- ``pin_example(example)`` returns a copy of one task configuration in which every Hugging
  Face URL is the pinned revision. A ``resolve/main/`` URL of the pinned dataset is rewritten
  to ``resolve/<HF_REVISION>/``; an already-pinned URL is kept. Anything else on a Hugging Face
  host (another revision, branch or tag, another repository, another URL form, plain http, a
  URL inside a longer string such as a shell command) raises ``HfPinRefused`` with a code, so
  the task never starts on an unpinned input.
- ``install_fetch_guard()`` wraps ``requests.sessions.Session.request`` (the call under
  ``requests.get``, which OSWorld's setup controller and cloud-file getter use) and
  ``Session.send`` (which gets the prepared request, for the first hop and for every redirect
  hop) so that any request to a Hugging Face hub host that is not a pinned dataset URL raises
  ``HfPinRefused`` before it is sent. The send check judges the prepared URL, the exact host
  and path requests sends to. A fetch from ``main`` that bypassed ``pin_example`` is refused,
  not made. Redirect hops are judged as a chain (#1169, ``check_hop``): a pinned resolve URL
  may continue only to its own same-revision resolve-cache hop or to a recorded content
  delivery host, and those are refused as a first hop or after an unpinned start.

A URL that contains a backslash, an ASCII control character or whitespace is refused by every
check (two URL parsers can read a different host from it), and so is any URL that cannot be
parsed: the guard fails closed.

The documented runner patch (src/gate-hooks/osworld/run_multienv_claude.gate.patch) installs
the guard once at import and pins each example before ``run_single_example``. A refusal is a
harness fault: the task writes no score and the R1 grader reads it as ungradable, never as an
agent outcome. No file is downloaded, cached or written by this module.

The constants below must equal ``OSWORLD_HF_ASSETS`` in src/benchmark/upstream/pins.ts, and a
run stamp carries this file's SHA-256 (src/benchmark/upstream/r1-grade.ts).
"""

import copy
import re
import threading
from urllib.parse import parse_qsl, unquote, urlsplit

HF_REPO = "xlangai/ubuntu_osworld_file_cache"
HF_REVISION = "e28460ae734cb1b33901d232cef8747c20ccd677"
HF_MOVING_REF = "main"

PINNED_PREFIX = "https://huggingface.co/datasets/" + HF_REPO + "/resolve/" + HF_REVISION + "/"
MOVING_PREFIX = "https://huggingface.co/datasets/" + HF_REPO + "/resolve/" + HF_MOVING_REF + "/"

# Hosts whose content changes with a branch: the hub itself (and its short alias).
HF_HUB_HOSTS = ("huggingface.co", "www.huggingface.co", "hf.co", "www.hf.co")
HF_DOMAINS = ("huggingface.co", "hf.co")

# #1169: the redirect chains Hugging Face really returns for a pinned resolve URL (recorded
# 2026-12-07 with HEAD requests, location headers only; see test/benchmark/hf_asset_pin_check.py):
#
# - a plain git file: 307 to the RELATIVE location
#   /api/resolve-cache/datasets/<repo>/<revision>/<file path, "/" encoded as %2F>?<query>,
#   which answers 200. The query is "<form-encoded /datasets/<repo>/resolve/<revision>/<path>>="
#   then "etag=<quoted git oid>".
# - an LFS (Xet) file: 302 to an ABSOLUTE signed URL on a content delivery host,
#   https://us.aws.cdn.hf.co/xet-bridge-us/<id>/<hash>?<signed query>, which answers 200.
#
# The send check accepts exactly these hops, and only inside a chain that started from (or
# passed through) a pinned resolve URL; the same hosts are refused as a first hop. Everything
# else on a Hugging Face host stays refused (fail closed).
CACHE_PREFIX = "https://huggingface.co/api/resolve-cache/datasets/" + HF_REPO + "/" + HF_REVISION + "/"
# Content delivery hosts seen in the recording. Another host (another region, another CDN) is
# refused until it is recorded and added here. The CDN URL is signed and content addressed, but
# this check does not prove what bytes it serves: integrity is covered by the optional LFS
# sha256 check of a downloaded file, not by the CDN URL.
HF_CDN_HOSTS = ("us.aws.cdn.hf.co",)

# Codes (fail closed; never shown to the agent).
UNPINNED_REVISION = "HF_ASSET_REVISION_UNPINNED"
OTHER_REPO = "HF_ASSET_REPO_NOT_PINNED"
BAD_URL = "HF_ASSET_URL_REFUSED"
EMBEDDED_URL = "HF_ASSET_URL_EMBEDDED"
FETCH_UNPINNED = "HF_FETCH_UNPINNED"
CODES = (UNPINNED_REVISION, OTHER_REPO, BAD_URL, EMBEDDED_URL, FETCH_UNPINNED)

_URL_TOKEN = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://[^\s\"'<>]+")
_HF_MENTION = re.compile(r"(?i)huggingface\.co")
# Both are used only with ``fullmatch``: ``$`` with ``match`` also accepts a final newline
# (#1170 round 1, B1).
_SEGMENT = re.compile(r"[A-Za-z0-9._~%+()=,@-]+")
_ETAG = re.compile(r'"[0-9a-f]{40}(?:[0-9a-f]{24})?"')


class HfPinRefused(Exception):
    """A Hugging Face fetch that is not the pinned revision. ``code`` is one of CODES."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def _unsafe(url):
    """True when the URL holds a backslash, an ASCII control character or any whitespace.

    ``urlsplit`` keeps a backslash inside the authority, while urllib3 (under requests) ends
    the authority there, so the two would judge different hosts. No such URL is judged at all.
    """
    return any(c == "\\" or c.isspace() or ord(c) < 0x20 or ord(c) == 0x7F for c in url)


def _host(url):
    """The URL's host as a resolver would see it, or ``None`` when it cannot be normalised.

    Percent-decoded, IDNA-mapped (full-width letters and the ideographic full stop map to their
    ASCII forms), lower case, with no trailing dot: ``huggingface.co.`` and
    ``HUGGINGFACE.CO`` are the hub. ``None`` (an unsafe character, an unparsable or an
    unencodable host) makes every caller fail closed.
    """
    if _unsafe(url):
        return None
    try:
        host = urlsplit(url).hostname
    except ValueError:
        return None
    if not host:
        return ""
    try:
        host = unquote(host).encode("idna").decode("ascii")
    except UnicodeError:
        return None
    return host.lower().rstrip(".")


def is_hf_url(url):
    """True when the URL's host is a Hugging Face host (the hub or any of its subdomains), or
    when its host cannot be normalised (fail closed)."""
    host = _host(url)
    if host is None:
        return True
    return any(host == d or host.endswith("." + d) for d in HF_DOMAINS)


def _file_path_ok(rest):
    """The ``<domain>/<taskId>/<file>`` part: plain segments, no query, fragment or dot hops.

    Each segment is also judged percent-decoded: an encoded dot hop, path separator,
    backslash or control character (``%2e%2e``, ``%2f``, ``%5c``, ``%00``) is refused, so no
    segment can mean anything but one file-path segment to the server. Encoded characters
    that are part of a file name (``%20``, ``%23``: the pinned task set uses both) are kept.
    """
    if not rest or "?" in rest or "#" in rest:
        return False
    for s in rest.split("/"):
        if not _SEGMENT.fullmatch(s):
            return False
        decoded = unquote(s)
        if decoded in (".", "..") or any(c in "/\\" or ord(c) < 0x20 or ord(c) == 0x7F for c in decoded):
            return False
    return True


def is_pinned_url(url):
    """True only for ``https://huggingface.co/datasets/<HF_REPO>/resolve/<HF_REVISION>/<path>``."""
    return (isinstance(url, str) and url.startswith(PINNED_PREFIX)
            and _file_path_ok(url[len(PINNED_PREFIX):]))


def pin_url(url):
    """The pinned form of one URL. Non-Hugging Face URLs are returned unchanged."""
    if not is_hf_url(url):
        return url
    if _unsafe(url):  # backslash, control character or whitespace: never judged, never kept
        raise HfPinRefused(BAD_URL)
    if is_pinned_url(url):
        return url
    if url.startswith(PINNED_PREFIX):  # pinned prefix, but a dot hop, query or bad segment
        raise HfPinRefused(BAD_URL)
    if url.startswith(MOVING_PREFIX):
        rest = url[len(MOVING_PREFIX):]
        if _file_path_ok(rest):
            return PINNED_PREFIX + rest
        raise HfPinRefused(BAD_URL)
    try:
        parts = urlsplit(url)
    except ValueError:  # unparsable (for example an unclosed IPv6 bracket): fail closed, coded
        raise HfPinRefused(BAD_URL) from None
    path = parts.path.split("/")
    # /datasets/<owner>/<name>/resolve/<rev>/... on exactly the hub host (any other spelling
    # of the host, such as a trailing dot or upper case, is refused below as BAD_URL)
    if (parts.scheme == "https" and parts.netloc == "huggingface.co" and len(path) > 5
            and path[1] == "datasets" and path[4] == "resolve"):
        if "/".join(path[2:4]) != HF_REPO:
            raise HfPinRefused(OTHER_REPO)
        raise HfPinRefused(UNPINNED_REVISION)
    raise HfPinRefused(BAD_URL)


def _pin_string(value, counts):
    tokens = _URL_TOKEN.findall(value)
    hf_tokens = [t for t in tokens if is_hf_url(t)]
    if not hf_tokens:
        if _HF_MENTION.search(value):
            raise HfPinRefused(EMBEDDED_URL)
        return value
    if value != hf_tokens[0] or len(tokens) != 1:
        raise HfPinRefused(EMBEDDED_URL)
    pinned = pin_url(value)
    counts["rewritten" if pinned != value else "kept"] += 1
    return pinned


def _walk(node, counts):
    if isinstance(node, str):
        return _pin_string(node, counts)
    if isinstance(node, dict):
        return {k: _walk(v, counts) for k, v in node.items()}
    if isinstance(node, list):
        return [_walk(v, counts) for v in node]
    return node


def pin_example_counted(example):
    """``(pinned copy, {"rewritten": n, "kept": m})``; raises HfPinRefused on any other HF URL."""
    counts = {"rewritten": 0, "kept": 0}
    return _walk(copy.deepcopy(example), counts), counts


def pin_example(example):
    """A copy of one task configuration with every Hugging Face URL pinned (see module doc)."""
    return pin_example_counted(example)[0]


def _cache_hop_ok(url, path):
    """True only for the resolve-cache hop of the pinned repo, revision and file ``path``.

    ``url`` must start with ``CACHE_PREFIX`` exactly, so the owner, name and revision segments
    are compared as written, never decoded: an encoded slash, dot hop or double encoding there
    is refused. The file part is one segment (``/`` encoded as ``%2F``) that, unquoted once,
    must equal ``path`` (the pinned hop's file path, unquoted once) and hold no ``%`` after
    that one unquote (no double encoding). The query must be the recorded form: the
    form-encoded pinned resolve path with an empty value, then ``etag`` with a quoted oid.
    """
    if not url.startswith(CACHE_PREFIX) or "#" in url:
        return False
    segment, sep, query = url[len(CACHE_PREFIX):].partition("?")
    if not sep or "/" in segment or not _SEGMENT.fullmatch(segment):
        return False
    decoded = unquote(segment)
    if decoded != path or "%" in decoded:
        return False
    try:
        pairs = parse_qsl(query, keep_blank_values=True, strict_parsing=True)
    except ValueError:
        return False
    resolve_path = "/datasets/" + HF_REPO + "/resolve/" + HF_REVISION + "/" + path
    return (len(pairs) == 2 and pairs[0] == (resolve_path, "") and pairs[1][0] == "etag"
            and bool(_ETAG.fullmatch(pairs[1][1])))


def _cdn_hop_ok(url):
    """True for an https URL on exactly one of ``HF_CDN_HOSTS`` (no port, no userinfo).

    The signed query and the path are not judged (see ``HF_CDN_HOSTS``): the chain rule in
    ``check_hop`` is what ties this hop to the pinned revision.
    """
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    return parts.scheme == "https" and parts.netloc in HF_CDN_HOSTS and not parts.fragment


def check_hop(url, prev=None):
    """Judge one hop of a request chain; return the chain state after it, or raise.

    ``prev`` is the state the previous accepted hop returned, ``None`` for a first hop. A state
    is ``("pinned", path)`` after a pinned resolve URL, ``("cache", path)`` after its
    resolve-cache hop, ``("cdn", None)`` after a CDN hop and ``("other", None)`` after a
    non-Hugging Face URL. ``path`` is the pinned file path, unquoted once.

    - A pinned resolve URL is accepted anywhere.
    - After a pinned hop: only its resolve-cache hop (``_cache_hop_ok``) or a CDN hop.
      After a resolve-cache hop: only a CDN hop. After a CDN hop: nothing.
    - A first hop, or a hop in a chain that started off Hugging Face: any non-Hugging Face URL;
      every other Hugging Face URL (any hub form, a resolve-cache URL, a CDN host) is refused.

    A URL with a backslash, a control character or whitespace, and a host that cannot be
    parsed or normalised, are refused whatever the chain (fail closed). Every refusal is
    ``HF_FETCH_UNPINNED``.
    """
    if isinstance(url, bytes):
        url = url.decode("utf-8", "replace")
    url = str(url)
    if _host(url) is None:
        raise HfPinRefused(FETCH_UNPINNED)
    if is_pinned_url(url):
        return ("pinned", unquote(url[len(PINNED_PREFIX):]))
    kind = prev[0] if prev else None
    if kind == "pinned" and _cache_hop_ok(url, prev[1]):
        return ("cache", prev[1])
    if kind in ("pinned", "cache") and _cdn_hop_ok(url):
        return ("cdn", None)
    if kind in (None, "other") and not is_hf_url(url):
        return ("other", None)
    raise HfPinRefused(FETCH_UNPINNED)


def check_fetch(url):
    """Judge a first hop (``check_hop(url)``): refuse any Hugging Face URL that is not a
    pinned dataset URL, including a resolve-cache URL and a CDN host reached from no pinned
    hop. Returns the chain state."""
    return check_hop(url, None)


_CHAIN = threading.local()


def install_fetch_guard(requests_module=None):
    """Wrap ``Session.request`` and ``Session.send`` of ``requests.sessions`` with
    ``check_fetch``. Idempotent.

    ``request`` is judged on the URL the caller gives, as a first hop. ``send`` is judged on the
    prepared request's ``url``: the exact URL requests hands its adapter, after its own parsing
    and re-quoting (a relative ``Location`` is already joined to the previous hop's URL), for
    the first hop and for every redirect hop. requests follows redirects inside the outer
    ``send`` (``resolve_redirects`` calls ``send`` once per hop), so a ``send`` made while
    another is running on the same thread is the next hop of that chain and is judged by
    ``check_hop`` against the previous hop's state; an outermost ``send`` is a first hop.
    So in-process code running inside a pinned hop (a response hook, an adapter) could send a
    CDN URL as if it were that hop's redirect; the pinned OSWorld checkout has no such hooks or
    nested sessions.
    A prepared request without a ``url`` is refused.
    """
    if requests_module is None:
        import requests as requests_module  # noqa: PLC0415 - the runner's own dependency
    session = requests_module.sessions.Session
    original_request = session.request
    original_send = session.send
    if not getattr(original_request, "myco_hf_guard", False):

        def request(self, method, url, *args, **kwargs):
            check_fetch(url)
            return original_request(self, method, url, *args, **kwargs)

        request.myco_hf_guard = True
        session.request = request
    if not getattr(original_send, "myco_hf_guard", False):

        def send(self, prepared, *args, **kwargs):
            url = getattr(prepared, "url", None)
            if url is None:
                raise HfPinRefused(FETCH_UNPINNED)
            chain = _CHAIN.__dict__.setdefault("states", [])
            if chain:  # a redirect hop of the chain the outer send started
                chain[-1] = check_hop(url, chain[-1])
                return original_send(self, prepared, *args, **kwargs)
            chain.append(check_fetch(url))
            try:
                return original_send(self, prepared, *args, **kwargs)
            finally:
                chain.pop()

        send.myco_hf_guard = True
        session.send = send
