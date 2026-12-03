"""#1021: drive src/benchmark/upstream/hf_asset_pin.py with fakes and print a JSON report.

    python3 -I hf_asset_pin_check.py <src/benchmark/upstream> <tasks.jsonl> [<OSWorld clone>]

No network: an audit hook refuses every socket connect and name lookup, and the fetch guard
is installed on a fake ``requests`` module whose ``Session.send`` only records its calls.
Nothing is downloaded. With an OSWorld clone at the pin (the upstream CI job), every pinned
task JSON of the office subset is pinned too.
"""

import json
import os
import sys
import types

UPSTREAM_DIR, TASKS_JSONL = sys.argv[1], sys.argv[2]
OSWORLD = sys.argv[3] if len(sys.argv) > 3 else ""

NETWORK = []


def no_network(event, args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "urllib.Request"):
        NETWORK.append(event)
        raise RuntimeError("network refused in tests: " + event)


sys.addaudithook(no_network)
sys.path.insert(0, UPSTREAM_DIR)
import hf_asset_pin as pin  # noqa: E402

BASE = "https://huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache/resolve/"
FILE = "libreoffice_calc/357ef137-7eeb-4c80-a3bb-0951f26a8aff/Multiply_Time_Number.xlsx"
OTHER_SHA = "12b6018a68c581c70be49e090ee4879efbab0b8a"


def outcome(fn, *args):
    try:
        return fn(*args)
    except pin.HfPinRefused as exc:
        return "refused:" + exc.code
    except Exception as exc:  # noqa: BLE001 - any other exception is an uncoded failure, recorded
        return "error:" + type(exc).__name__


report = {
    "constants": {
        "repo": pin.HF_REPO,
        "revision": pin.HF_REVISION,
        "movingRef": pin.HF_MOVING_REF,
        "pinnedPrefix": pin.PINNED_PREFIX,
        "codes": list(pin.CODES),
    },
}

URL_CASES = {
    "main": BASE + "main/" + FILE,
    "pinned": BASE + pin.HF_REVISION + "/" + FILE,
    "otherSha": BASE + OTHER_SHA + "/" + FILE,
    "otherBranch": BASE + "refs%2Fpr%2F1/" + FILE,
    "otherRepo": "https://huggingface.co/datasets/someone/ubuntu_osworld_file_cache/resolve/main/" + FILE,
    "blobForm": "https://huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache/blob/main/" + FILE,
    "plainHttp": "http://huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache/resolve/main/" + FILE,
    "shortAlias": "https://hf.co/datasets/xlangai/ubuntu_osworld_file_cache/resolve/main/" + FILE,
    "mainWithQuery": BASE + "main/" + FILE + "?download=true",
    "mainDotHop": BASE + "main/../" + OTHER_SHA + "/" + FILE,
    "mainEmptyPath": BASE + "main/",
    "cdn": "https://cdn-lfs.huggingface.co/repos/ab/cd/blob",
    "notHf": "https://example.invalid/seed.xlsx",
    "lookalikeHost": "https://huggingface.co.example.invalid/datasets/x/resolve/main/a",
}
# Round 2 (B2): the path check on an already-pinned URL. requests normalises a dot hop after
# the pinned prefix to resolve/main/..., so each of these must be refused, never kept.
PINNED_PATH_CASES = {
    "pinnedDotHop": BASE + pin.HF_REVISION + "/../main/" + FILE,
    "pinnedEncodedDotHop": BASE + pin.HF_REVISION + "/%2e%2e/main/" + FILE,
    "pinnedSingleDot": BASE + pin.HF_REVISION + "/./" + FILE,
    "pinnedQuery": BASE + pin.HF_REVISION + "/" + FILE + "?download=true",
    "pinnedFragment": BASE + pin.HF_REVISION + "/" + FILE + "#x",
    "pinnedEmptySegment": BASE + pin.HF_REVISION + "//" + FILE,
    "pinnedEmptyPath": BASE + pin.HF_REVISION + "/",
}
# Round 2 (B1): other spellings of a hub host. Each names huggingface.co (or hf.co) to a
# resolver, so none may pass as a non-Hugging Face URL, and none may be sent.
HF_PATH = "/datasets/xlangai/ubuntu_osworld_file_cache/resolve/"
HOST_FORMS = {
    "trailingDot": "huggingface.co.",
    "trailingDots": "huggingface.co..",
    "upperTrailingDot": "HUGGINGFACE.CO.",
    "fullWidth": "ｈｕｇｇｉｎｇｆａｃｅ.co",
    "ideographicDot": "huggingface。co",
    "ideographicTrailingDot": "huggingface.co。",
    "percentEncodedDot": "huggingface%2Eco",
    "wwwTrailingDot": "www.huggingface.co.",
    "aliasTrailingDot": "hf.co.",
    # Round 3 (B6): urlsplit lower-cases before it percent-decodes, so these decode to
    # "Huggingface.co" and "HUGGINGFACE.CO"; only the final lower() makes them the hub.
    "percentUpper": "%48uggingface.co",
    "percentAllUpper": "%48%55%47%47%49%4E%47%46%41%43%45.%43%4F",
    # Round 3 (B5): userinfo and an explicit port name the hub too.
    "userinfo": "x@huggingface.co",
    "cdnUserinfo": "cdn-lfs.huggingface.co@huggingface.co",
    "port": "huggingface.co:443",
}
HOST_CASES = {}
for name, host in HOST_FORMS.items():
    HOST_CASES[name + "Main"] = "https://" + host + HF_PATH + "main/" + FILE
    HOST_CASES[name + "Pinned"] = "https://" + host + HF_PATH + pin.HF_REVISION + "/" + FILE
HOST_CASES["unencodableHost"] = "https://a..huggingface.co" + HF_PATH + "main/" + FILE
# Round 3 (N2, N3): a URL urlsplit cannot parse (ValueError) is refused with a code by pin_url
# and refused unsent by the guard, never treated as a non-Hugging Face URL.
HOST_CASES["unparsableOpenBracket"] = "https://[huggingface.co" + HF_PATH + "main/" + FILE
HOST_CASES["unparsableCloseBracket"] = "https://huggingface.co]" + HF_PATH + "main/" + FILE
# Round 3 (B5): a backslash, an ASCII control character or whitespace. urlsplit and urllib3
# (under requests) can read different hosts from such a URL, so it is refused, whatever the
# host. The first three are the verdict's forms: requests prepares each to host huggingface.co.
MAIN_PATH = HF_PATH + "main/" + FILE
UNSAFE_CASES = {
    "backslashCdnUserinfo": "https://huggingface.co\\@cdn-lfs.huggingface.co" + MAIN_PATH,
    "backslashOtherUserinfo": "https://huggingface.co\\@example.com" + MAIN_PATH,
    "backslashPath": "https://huggingface.co" + MAIN_PATH.replace("/", "\\", 6),
    "backslashPinnedPath": BASE + pin.HF_REVISION + "/libreoffice_calc\\" + FILE.split("/", 1)[1],
    "backslashNotHf": "https://example.invalid\\@huggingface.co" + MAIN_PATH,
    "tabInHost": "https://hugging\tface.co" + MAIN_PATH,
    "newlineInPath": BASE + pin.HF_REVISION + "/\n" + FILE,
    "nulInHost": "https://huggingface.co\x00.example.invalid" + MAIN_PATH,
    "delInPath": BASE + pin.HF_REVISION + "/" + FILE + "\x7f",
    "spaceInPath": BASE + "main/" + FILE.replace("/", " /", 1),
    "leadingSpace": " " + BASE + "main/" + FILE,
    "ideographicSpace": "https://huggingface.co　" + MAIN_PATH,
    "spaceInRevision": BASE + "ma in/" + FILE,
}
# Round 3 (N4): each path segment is judged percent-decoded too. An encoded separator,
# backslash or control character is refused; encoded file-name characters (%20, %23, both in
# the pinned task set) are kept.
ENCODED_SEGMENT_CASES = {
    "pinnedEncodedSlashHop": BASE + pin.HF_REVISION + "/%2e%2e%2fmain/" + FILE,
    "pinnedEncodedSlash": BASE + pin.HF_REVISION + "/libreoffice_calc%2F" + FILE.split("/", 1)[1],
    "pinnedEncodedBackslash": BASE + pin.HF_REVISION + "/libreoffice_calc%5c" + FILE.split("/", 1)[1],
    "pinnedEncodedNul": BASE + pin.HF_REVISION + "/" + FILE + "%00",
    "mainEncodedSlashHop": BASE + "main/%2E%2E%2F" + OTHER_SHA + "/" + FILE,
}
FILE_NAME_CHARS = "libreoffice_writer/0a0faba3/04%20Purchasing%20info%23.docx"
URL_CASES["mainEncodedFileName"] = BASE + "main/" + FILE_NAME_CHARS
URL_CASES["pinnedEncodedFileName"] = BASE + pin.HF_REVISION + "/" + FILE_NAME_CHARS
URL_CASES.update(PINNED_PATH_CASES)
URL_CASES.update(HOST_CASES)
URL_CASES.update(UNSAFE_CASES)
URL_CASES.update(ENCODED_SEGMENT_CASES)
report["pinUrl"] = {k: outcome(pin.pin_url, v) for k, v in URL_CASES.items()}

EXAMPLE = {
    "id": "357ef137-7eeb-4c80-a3bb-0951f26a8aff",
    "snapshot": "libreoffice_calc",
    "instruction": "Fill the cell.",
    "config": [
        {"type": "download", "parameters": {"files": [
            {"url": BASE + "main/" + FILE, "path": "/home/user/Multiply_Time_Number.xlsx"},
            {"url": "https://example.invalid/other.bin", "path": "/home/user/other.bin"}]}},
        {"type": "open", "parameters": {"path": "/home/user/Multiply_Time_Number.xlsx"}},
    ],
    "evaluator": {
        "func": ["compare_table", "compare_table"],
        "result": [{"type": "vm_file", "path": "/home/user/Multiply_Time_Number.xlsx", "dest": "a.xlsx"}],
        "expected": [
            {"type": "cloud_file", "path": BASE + "main/" + FILE.replace(".xlsx", "_gold.xlsx"),
             "dest": "gold.xlsx"},
            {"type": "cloud_file", "multi": True, "path": [BASE + "main/a/b/1.xlsx",
                                                           BASE + pin.HF_REVISION + "/a/b/2.xlsx"],
             "dest": ["1.xlsx", "2.xlsx"]},
        ],
        "options": [{"rules": [1, 2.5, None, True]}],
    },
}
before = json.dumps(EXAMPLE, sort_keys=True)
pinned, counts = pin.pin_example_counted(EXAMPLE)
report["example"] = {
    "pinned": pinned,
    "counts": counts,
    "inputUnchanged": json.dumps(EXAMPLE, sort_keys=True) == before,
    "plainWrapperSame": pin.pin_example(EXAMPLE) == pinned,
}


def with_url(url):
    e = json.loads(before)
    e["config"][0]["parameters"]["files"][0]["url"] = url
    return e


report["exampleRefusals"] = {
    "otherSha": outcome(pin.pin_example, with_url(URL_CASES["otherSha"])),
    "otherRepo": outcome(pin.pin_example, with_url(URL_CASES["otherRepo"])),
    "goldOtherSha": outcome(pin.pin_example, {"evaluator": {"expected": {
        "type": "cloud_file", "path": URL_CASES["otherSha"]}}}),
    "embeddedInCommand": outcome(pin.pin_example, {"config": [{"type": "execute", "parameters": {
        "command": ["bash", "-c", "wget " + BASE + "main/" + FILE]}}]}),
    "embeddedPinned": outcome(pin.pin_example, {"config": [{"type": "command", "parameters": {
        "command": "curl -o x " + BASE + pin.HF_REVISION + "/" + FILE}}]}),
    "bareHostMention": outcome(pin.pin_example, {"config": [{"type": "command", "parameters": {
        "command": "wget huggingface.co/datasets/x/resolve/main/a"}}]}),
    "trailingDotHost": outcome(pin.pin_example, with_url(HOST_CASES["trailingDotMain"])),
    "fullWidthHost": outcome(pin.pin_example, with_url(HOST_CASES["fullWidthMain"])),
    "pinnedDotHop": outcome(pin.pin_example, with_url(PINNED_PATH_CASES["pinnedDotHop"])),
    "backslashHost": outcome(pin.pin_example, with_url(UNSAFE_CASES["backslashOtherUserinfo"])),
    "percentUpperHost": outcome(pin.pin_example, with_url(HOST_CASES["percentUpperMain"])),
    "unparsableHost": outcome(pin.pin_example, with_url(HOST_CASES["unparsableOpenBracket"])),
}

# Every asset URL the committed task set records (taken from the pinned task JSONs).
tasks = [json.loads(line) for line in open(TASKS_JSONL, encoding="utf-8") if line.strip()]
committed = {"tasks": len(tasks), "rewritten": 0, "kept": 0, "withHf": 0, "zeroHf": [],
             "leftOnMain": 0, "unpinnedHf": 0, "refused": []}
for t in tasks:
    try:
        out, c = pin.pin_example_counted(t["assets"])
    except pin.HfPinRefused as exc:
        committed["refused"].append([t["taskId"], exc.code])
        continue
    committed["rewritten"] += c["rewritten"]
    committed["kept"] += c["kept"]
    if c["rewritten"] + c["kept"]:
        committed["withHf"] += 1
    else:
        committed["zeroHf"].append(t["taskId"])
    text = json.dumps(out)
    committed["leftOnMain"] += text.count("/resolve/main/")
    committed["unpinnedHf"] += sum(1 for a in out if pin.is_hf_url(a["url"]) and not pin.is_pinned_url(a["url"]))
committed["zeroHf"].sort()
report["committed"] = committed

# The pinned task JSONs themselves, from the clone at the OSWorld pin.
if OSWORLD:
    clone = {"tasks": 0, "rewritten": 0, "kept": 0, "leftOnMain": 0, "refused": [],
             "unchangedOutsideUrls": True}
    for t in tasks:
        with open(os.path.join(OSWORLD, t["taskFile"]), encoding="utf-8") as f:
            raw = json.load(f)
        clone["tasks"] += 1
        try:
            out, c = pin.pin_example_counted(raw)
        except pin.HfPinRefused as exc:
            clone["refused"].append([t["taskId"], exc.code])
            continue
        clone["rewritten"] += c["rewritten"]
        clone["kept"] += c["kept"]
        text = json.dumps(out)
        clone["leftOnMain"] += text.count("/resolve/main/")
        if text.replace(pin.PINNED_PREFIX, pin.MOVING_PREFIX) != json.dumps(raw):
            clone["unchangedOutsideUrls"] = False
    report["clone"] = clone


# The fetch guard on a fake requests module (OSWorld's setup controller and cloud-file getter
# call requests.get, which goes through requests.sessions.Session.request). Like the real one,
# the fake's request prepares the URL and hands the prepared request to self.send, and send
# follows a redirect by calling self.send again with the next prepared hop. Only send "sends"
# (records the URL); nothing leaves the process.
class Prepared:
    def __init__(self, url):
        self.url = url


# What the fake's prepare step turns a given URL into, where it differs from the input: a
# stand-in for a URL parser that reads another host than the guard's (round 3, B5 option 2).
PREPARE = {
    "https://example.invalid/prepares-to-hub-main": BASE + "main/" + FILE,
    # What requests 2.34 really prepares (urllib3 ends the authority at the backslash and the
    # URL is re-quoted): to a non-HF host, so only the request-level check refuses these.
    "https://example.invalid\\@huggingface.co" + MAIN_PATH:
        "https://example.invalid/%5C@huggingface.co" + MAIN_PATH,
    "https://example.invalid/seed file.xlsx": "https://example.invalid/seed%20file.xlsx",
}
# The fake server's redirects: url -> Location of the next hop.
REDIRECTS = {
    "https://example.invalid/redirects-to-hub-main": BASE + "main/" + FILE,
    BASE + pin.HF_REVISION + "/redirects/to-cdn.xlsx": "https://cdn-lfs.huggingface.co/repos/ab/cd/blob",
    BASE + pin.HF_REVISION + "/redirects/to-hub-main.xlsx": BASE + "main/" + FILE,
}


class FakeSession:
    calls = []

    def request(self, method, url, *args, **kwargs):
        if isinstance(url, bytes):
            url = url.decode()
        return self.send(Prepared(PREPARE.get(url, url)))

    def send(self, prepared, *args, **kwargs):
        FakeSession.calls.append(prepared.url)
        if prepared.url in REDIRECTS:
            return self.send(Prepared(REDIRECTS[prepared.url]))
        return "response"


fake = types.ModuleType("requests")
fake.sessions = types.SimpleNamespace(Session=FakeSession)
pin.install_fetch_guard(fake)
first = FakeSession.request
first_send = FakeSession.send
pin.install_fetch_guard(fake)
s = FakeSession()
GUARD_CASES = {
    "pinned": BASE + pin.HF_REVISION + "/" + FILE,
    "main": BASE + "main/" + FILE,
    "otherSha": URL_CASES["otherSha"],
    "shortAliasMain": URL_CASES["shortAlias"],
    "wwwMain": "https://www.huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache/resolve/main/" + FILE,
    "plainHttpPinned": "http://huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache/resolve/"
                       + pin.HF_REVISION + "/" + FILE,
    "apiInfo": "https://huggingface.co/api/datasets/xlangai/ubuntu_osworld_file_cache",
    "bytesMain": (BASE + "main/" + FILE).encode(),
    "cdn": URL_CASES["cdn"],
    "notHf": URL_CASES["notHf"],
    "cdnTrailingDot": "https://cdn-lfs.huggingface.co./repos/ab/cd/blob",
    "notHfTrailingDot": "https://example.invalid./seed.xlsx",
}
GUARD_CASES.update(PINNED_PATH_CASES)
GUARD_CASES.update(HOST_CASES)
GUARD_CASES.update(UNSAFE_CASES)
GUARD_CASES.update(ENCODED_SEGMENT_CASES)
GUARD_CASES["pinnedEncodedFileName"] = URL_CASES["pinnedEncodedFileName"]
GUARD_CASES["mainEncodedFileName"] = URL_CASES["mainEncodedFileName"]
GUARD_CASES["notHfSpace"] = "https://example.invalid/seed file.xlsx"
guard = {}
for name, url in GUARD_CASES.items():
    n = len(FakeSession.calls)
    guard[name] = {"result": outcome(s.request, "GET", url), "sent": len(FakeSession.calls) > n}


# Round 3 (B5 option 2, N1): the send check judges each prepared request, the exact URL the
# adapter gets, for the first hop and every redirect hop. "sent" lists the hops that went out.
def via_send(fn, *args):
    n = len(FakeSession.calls)
    result = outcome(fn, *args)
    return {"result": result, "sent": FakeSession.calls[n:]}


class NoUrl:
    pass


send = {
    "preparedToHubMain": via_send(s.request, "GET", "https://example.invalid/prepares-to-hub-main"),
    "redirectToHubMain": via_send(s.request, "GET", "https://example.invalid/redirects-to-hub-main"),
    "pinnedRedirectToCdn": via_send(s.request, "GET", BASE + pin.HF_REVISION + "/redirects/to-cdn.xlsx"),
    "pinnedRedirectToHubMain": via_send(s.request, "GET",
                                        BASE + pin.HF_REVISION + "/redirects/to-hub-main.xlsx"),
    "directSendMain": via_send(s.send, Prepared(BASE + "main/" + FILE)),
    "directSendPinned": via_send(s.send, Prepared(BASE + pin.HF_REVISION + "/" + FILE)),
    "directSendBackslash": via_send(s.send, Prepared(UNSAFE_CASES["backslashOtherUserinfo"])),
    "directSendUnparsable": via_send(s.send, Prepared(HOST_CASES["unparsableOpenBracket"])),
    "directSendNoUrl": via_send(s.send, NoUrl()),
}
report["guard"] = {
    "cases": guard,
    "send": send,
    "idempotent": FakeSession.request is first and FakeSession.send is first_send,
    "marked": getattr(FakeSession.request, "myco_hf_guard", False) is True
    and getattr(FakeSession.send, "myco_hf_guard", False) is True,
}
report["network"] = NETWORK
print(json.dumps(report, sort_keys=True))
