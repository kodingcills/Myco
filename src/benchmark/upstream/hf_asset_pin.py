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
  not made.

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
from urllib.parse import unquote, urlsplit

HF_REPO = "xlangai/ubuntu_osworld_file_cache"
HF_REVISION = "e28460ae734cb1b33901d232cef8747c20ccd677"
HF_MOVING_REF = "main"

PINNED_PREFIX = "https://huggingface.co/datasets/" + HF_REPO + "/resolve/" + HF_REVISION + "/"
MOVING_PREFIX = "https://huggingface.co/datasets/" + HF_REPO + "/resolve/" + HF_MOVING_REF + "/"

# Hosts whose content changes with a branch: the hub itself (and its short alias). Content
# delivery subdomains (cdn-lfs.huggingface.co, *.xethub.hf.co) serve content-addressed blobs
# that a pinned resolve URL redirects to; they are not hub hosts, so the send check lets those
# redirect hops through, and refuses any hop back to a hub host that is not pinned.
HF_HUB_HOSTS = ("huggingface.co", "www.huggingface.co", "hf.co", "www.hf.co")
HF_DOMAINS = ("huggingface.co", "hf.co")

# Codes (fail closed; never shown to the agent).
UNPINNED_REVISION = "HF_ASSET_REVISION_UNPINNED"
OTHER_REPO = "HF_ASSET_REPO_NOT_PINNED"
BAD_URL = "HF_ASSET_URL_REFUSED"
EMBEDDED_URL = "HF_ASSET_URL_EMBEDDED"
FETCH_UNPINNED = "HF_FETCH_UNPINNED"
CODES = (UNPINNED_REVISION, OTHER_REPO, BAD_URL, EMBEDDED_URL, FETCH_UNPINNED)

_URL_TOKEN = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://[^\s\"'<>]+")
_HF_MENTION = re.compile(r"(?i)huggingface\.co")
_SEGMENT = re.compile(r"^[A-Za-z0-9._~%+()=,@-]+$")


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
        if not _SEGMENT.match(s):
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


def check_fetch(url):
    """Refuse a request to a Hugging Face hub host unless it is a pinned dataset URL.

    The host is normalised first (``_host``), so any spelling of a hub host is a hub request,
    and a hub request passes only as the exact pinned prefix on ``huggingface.co``. A URL with
    a backslash, a control character or whitespace, and a host that cannot be parsed or
    normalised, are refused whatever the host (fail closed).
    """
    if isinstance(url, bytes):
        url = url.decode("utf-8", "replace")
    url = str(url)
    host = _host(url)
    if host is None or (host in HF_HUB_HOSTS and not is_pinned_url(url)):
        raise HfPinRefused(FETCH_UNPINNED)


def install_fetch_guard(requests_module=None):
    """Wrap ``Session.request`` and ``Session.send`` of ``requests.sessions`` with
    ``check_fetch``. Idempotent.

    ``request`` is judged on the URL the caller gives. ``send`` is judged on the prepared
    request's ``url``: the exact URL requests hands its adapter, after its own parsing and
    re-quoting, for the first hop and for every redirect hop (requests sends each hop through
    ``Session.send``). A prepared request without a ``url`` is refused.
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
            check_fetch(url)
            return original_send(self, prepared, *args, **kwargs)

        send.myco_hf_guard = True
        session.send = send
