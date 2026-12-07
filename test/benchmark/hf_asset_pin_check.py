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
from urllib.parse import urljoin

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
# #1169: redirect chains recorded from the real hub on 2026-12-07 (HEAD requests, redirects not
# followed; location headers only). The CDN's signed query is replaced by its parameter names
# with placeholder values. Nothing here is fetched.
REV = pin.HF_REVISION
REC_PATH = "libreoffice_calc/1334ca3e-f9e3-4db8-9ca7-b4c653be7d17/Zoom_Out_Oversized_Cells.xlsx"
REC_START = BASE + REV + "/" + REC_PATH
CACHE_BASE = "/api/resolve-cache/datasets/xlangai/ubuntu_osworld_file_cache/"
QKEY_BASE = "%2Fdatasets%2Fxlangai%2Fubuntu_osworld_file_cache%2Fresolve%2F" + REV + "%2F"
REC_ETAG = "&etag=%2267778a414a652ed80a00ef39567b14994f379018%22"
REC_SEGMENT = "libreoffice_calc%2F1334ca3e-f9e3-4db8-9ca7-b4c653be7d17%2FZoom_Out_Oversized_Cells.xlsx"
REC_QUERY = "?" + QKEY_BASE + REC_SEGMENT + "=" + REC_ETAG
# HTTP/2 307, relative location (plain git file, x-linked-size 7176); the next hop answers 200.
REC_LOCATION = CACHE_BASE + REV + "/" + REC_SEGMENT + REC_QUERY
# A file name with %20: the path keeps %20, the form-encoded query key has "+".
SPACE_PATH = ("libreoffice_writer/0a0faba3-5580-44df-965d-f562a99b291c/"
              "04%20CHIN9505%20EBook%20Purchasing%20info%202021%20Jan.docx")
SPACE_LOCATION = (CACHE_BASE + REV + "/libreoffice_writer%2F0a0faba3-5580-44df-965d-f562a99b291c%2F"
                  "04%20CHIN9505%20EBook%20Purchasing%20info%202021%20Jan.docx?" + QKEY_BASE
                  + "libreoffice_writer%2F0a0faba3-5580-44df-965d-f562a99b291c%2F"
                  "04+CHIN9505+EBook+Purchasing+info+2021+Jan.docx="
                  "&etag=%225929f87bf5ca2c304e10f082fdd87703fed52b8e%22")
# A file name with %23.
HASH_PATH = "libreoffice_calc/7efeb4b1-3d19-4762-b163-63328d66303b/Order_Sales_Serial%23.xlsx"
HASH_SEGMENT = "libreoffice_calc%2F7efeb4b1-3d19-4762-b163-63328d66303b%2FOrder_Sales_Serial%23.xlsx"
HASH_LOCATION = (CACHE_BASE + REV + "/" + HASH_SEGMENT + "?" + QKEY_BASE + HASH_SEGMENT
                 + "=&etag=%22010ed9680b3f80e2c684deff4f2ff9aef4efb9d4%22")
# HTTP/2 302 to an absolute content delivery URL (an Xet file); the next hop answers 200.
XET_PATH = "libreoffice_writer/88fe4b2d-3040-4c70-9a70-546a47764b48/CCCH9003_Tutorial_guidelines.docx"
CDN_PATH = "/xet-bridge-us/6835d7e81900f053ee3c7c9e/d06a0392dce4f3a9fc1a5f74c520179d8dd723b424688929c96de0ae255f3627"
CDN_QUERY = ("?response-content-disposition=x&xip=x&user_id=x&X-Xet-Cas-Uid=x&response-content-type=x"
             "&Expires=1&Policy=x&Signature=x&Key-Pair-Id=x&Hash-Algorithm=SHA256")
XET_LOCATION = "https://us.aws.cdn.hf.co" + CDN_PATH + CDN_QUERY

# Mutations of the recorded resolve-cache location (each must be refused, the pinned hop sent
# and the mutated hop not).
OTHER_FILE_SEGMENT = REC_SEGMENT.replace(".xlsx", "_gold.xlsx")
CACHE_MUTATIONS = {
    # the repo segment
    "otherRepo": REC_LOCATION.replace("/ubuntu_osworld_file_cache/", "/ubuntu_osworld/", 1),
    "otherOwner": REC_LOCATION.replace("/xlangai/", "/someone/", 1),
    "encodedRepoSlash": REC_LOCATION.replace("xlangai/ubuntu", "xlangai%2Fubuntu", 1),
    "encodedRepoChar": REC_LOCATION.replace("/xlangai/", "/%78langai/", 1),
    "doubleEncodedRepoChar": REC_LOCATION.replace("/xlangai/", "/%2578langai/", 1),
    # the revision segment
    "otherRevision": REC_LOCATION.replace("/" + REV + "/", "/" + OTHER_SHA + "/", 1),
    "mainRevision": REC_LOCATION.replace("/" + REV + "/", "/main/", 1),
    "shortRevision": REC_LOCATION.replace("/" + REV + "/", "/" + REV[:7] + "/", 1),
    "branchRevision": REC_LOCATION.replace("/" + REV + "/", "/refs%2Fpr%2F1/", 1),
    "encodedRevision": REC_LOCATION.replace("/" + REV + "/", "/%65" + REV[1:] + "/", 1),
    "doubleEncodedRevision": REC_LOCATION.replace("/" + REV + "/", "/%2565" + REV[1:] + "/", 1),
    "revisionDotHop": REC_LOCATION.replace("/" + REV + "/", "/" + REV + "/../main/", 1),
    "revisionEncodedDotHop": REC_LOCATION.replace("/" + REV + "/", "/" + REV + "%2F..%2Fmain/", 1),
    # the path prefix
    "prefixModels": REC_LOCATION.replace("/resolve-cache/datasets/", "/resolve-cache/models/", 1),
    "prefixSpaces": REC_LOCATION.replace("/resolve-cache/datasets/", "/resolve-cache/spaces/", 1),
    "prefixNoDatasets": REC_LOCATION.replace("/resolve-cache/datasets/", "/resolve-cache/", 1),
    "prefixUpperApi": REC_LOCATION.replace("/api/", "/API/", 1),
    "prefixResolve": REC_LOCATION.replace("/api/resolve-cache/", "/api/resolve/", 1),
    "prefixEncodedSlash": REC_LOCATION.replace("/api/resolve-cache/", "/api%2Fresolve-cache/", 1),
    # the file part
    "otherFile": REC_LOCATION.replace(REC_SEGMENT, OTHER_FILE_SEGMENT),
    "otherFileSameQuery": CACHE_BASE + REV + "/" + OTHER_FILE_SEGMENT + REC_QUERY,
    "fileLiteralSlashes": REC_LOCATION.replace(REC_SEGMENT, REC_PATH, 1),
    "fileDotHop": REC_LOCATION.replace(REC_SEGMENT, "libreoffice_calc%2F..%2F" + REC_SEGMENT, 1),
    "fileEncodedDotHop": REC_LOCATION.replace(REC_SEGMENT, "%2e%2e%2F" + REC_SEGMENT, 1),
    "fileDoubleEncodedSlash": REC_LOCATION.replace(REC_SEGMENT, REC_SEGMENT.replace("%2F", "%252F"), 1),
    "fileDoubleEncodedChar": REC_LOCATION.replace(REC_SEGMENT, REC_SEGMENT.replace("Zoom", "%255Aoom"), 1),
    # absolute vs relative location
    "absoluteAliasHost": "https://hf.co" + REC_LOCATION,
    "absoluteWwwHost": "https://www.huggingface.co" + REC_LOCATION,
    "absolutePlainHttp": "http://huggingface.co" + REC_LOCATION,
    "absoluteOtherHost": "https://example.invalid" + REC_LOCATION,
    "absolutePort": "https://huggingface.co:443" + REC_LOCATION,
    "absoluteUserinfo": "https://x@huggingface.co" + REC_LOCATION,
    "protocolRelativeOtherHost": "//example.invalid" + REC_LOCATION,
    "relativeNoLeadingSlash": REC_LOCATION.lstrip("/"),
    # the query
    "queryMissing": REC_LOCATION.split("?")[0],
    "queryOtherKey": REC_LOCATION.replace("&etag=", "&xtag=", 1),
    "queryExtra": REC_LOCATION + "&download=true",
    "queryOtherRevisionKey": REC_LOCATION.replace("%2F" + REV + "%2F", "%2Fmain%2F", 1),
    "queryOtherFileKey": REC_LOCATION.replace("Cells.xlsx=", "Cells_gold.xlsx=", 1),
    "queryBadEtag": REC_LOCATION.replace("%2267778a", "%22zz778a", 1),
    # #1170 round 1, B1: an encoded trailing newline in each part. (A raw newline never reaches
    # the guard as such: URL joining strips it, and _unsafe refuses one in any URL it judges.)
    "queryEtagTrailingNewline": REC_LOCATION + "%0A",
    "repoSegmentNewline": REC_LOCATION.replace("/ubuntu_osworld_file_cache/", "/ubuntu_osworld_file_cache%0A/", 1),
    "revisionSegmentNewline": REC_LOCATION.replace("/" + REV + "/", "/" + REV + "%0A/", 1),
    "fileSegmentNewline": CACHE_BASE + REV + "/" + REC_SEGMENT + "%0A" + REC_QUERY,
    "fileAndQueryKeyNewline": REC_LOCATION.replace(REC_SEGMENT, REC_SEGMENT + "%0A"),
    "fragment": REC_LOCATION + "#x",
}
# Content delivery hops after a pinned hop: only the recorded host, exactly.
CDN_MUTATIONS = {
    "cdnOtherRegion": "https://eu.aws.cdn.hf.co" + CDN_PATH + CDN_QUERY,
    "cdnOldLfsHost": "https://cdn-lfs.huggingface.co/repos/ab/cd/blob",
    "cdnXethubHost": "https://cas-bridge.xethub.hf.co" + CDN_PATH + CDN_QUERY,
    "cdnPlainHttp": "http://us.aws.cdn.hf.co" + CDN_PATH + CDN_QUERY,
    "cdnPort": "https://us.aws.cdn.hf.co:443" + CDN_PATH + CDN_QUERY,
    "cdnUserinfo": "https://x@us.aws.cdn.hf.co" + CDN_PATH + CDN_QUERY,
    "cdnTrailingDot": "https://us.aws.cdn.hf.co." + CDN_PATH + CDN_QUERY,
    "cdnUpperCase": "https://US.AWS.CDN.HF.CO" + CDN_PATH + CDN_QUERY,
    "cdnLookalike": "https://us.aws.cdn.hf.co.example.invalid" + CDN_PATH + CDN_QUERY,
    "cdnOtherNonHf": "https://example.invalid" + CDN_PATH + CDN_QUERY,
}

# The fake server's redirects: url -> Location of the next hop (relative locations are joined to
# the hop's URL, as requests does).
REDIRECTS = {
    "https://example.invalid/redirects-to-hub-main": BASE + "main/" + FILE,
    BASE + pin.HF_REVISION + "/redirects/to-cdn.xlsx": XET_LOCATION,
    BASE + pin.HF_REVISION + "/redirects/to-old-cdn.xlsx": "https://cdn-lfs.huggingface.co/repos/ab/cd/blob",
    BASE + pin.HF_REVISION + "/redirects/to-hub-main.xlsx": BASE + "main/" + FILE,
    REC_START: REC_LOCATION,
    BASE + REV + "/" + SPACE_PATH: SPACE_LOCATION,
    BASE + REV + "/" + HASH_PATH: HASH_LOCATION,
    BASE + REV + "/" + XET_PATH: XET_LOCATION,
    "https://example.invalid/redirects-to-pinned": REC_START,
    "https://example.invalid/redirects-to-cache": "https://huggingface.co" + REC_LOCATION,
    "https://example.invalid/redirects-to-cdn": XET_LOCATION,
}
# The routes the fake server answers with; a chain case swaps some in for one request.
ROUTES = dict(REDIRECTS)


class FakeSession:
    calls = []

    def request(self, method, url, *args, **kwargs):
        if isinstance(url, bytes):
            url = url.decode()
        return self.send(Prepared(PREPARE.get(url, url)))

    def send(self, prepared, *args, **kwargs):
        FakeSession.calls.append(prepared.url)
        nxt = ROUTES.get(prepared.url)
        if nxt is not None:
            return self.send(Prepared(urljoin(prepared.url, nxt)), allow_redirects=False)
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
    "pinnedRedirectToOldCdn": via_send(s.request, "GET",
                                       BASE + pin.HF_REVISION + "/redirects/to-old-cdn.xlsx"),
    "pinnedRedirectToHubMain": via_send(s.request, "GET",
                                        BASE + pin.HF_REVISION + "/redirects/to-hub-main.xlsx"),
    "directSendMain": via_send(s.send, Prepared(BASE + "main/" + FILE)),
    "directSendPinned": via_send(s.send, Prepared(BASE + pin.HF_REVISION + "/" + FILE)),
    "directSendBackslash": via_send(s.send, Prepared(UNSAFE_CASES["backslashOtherUserinfo"])),
    "directSendUnparsable": via_send(s.send, Prepared(HOST_CASES["unparsableOpenBracket"])),
    "directSendNoUrl": via_send(s.send, NoUrl()),
}


# #1169: whole redirect chains. "sent" lists every hop that went out, in order.
def chain_case(start, routes=None):
    ROUTES.clear()
    ROUTES.update(REDIRECTS)
    ROUTES.update(routes or {})
    try:
        return via_send(s.request, "GET", start)
    finally:
        ROUTES.clear()
        ROUTES.update(REDIRECTS)


CDN_DIRECT = "https://us.aws.cdn.hf.co" + CDN_PATH + CDN_QUERY
CACHE_ABSOLUTE = "https://huggingface.co" + REC_LOCATION
chains = {
    "recordedCache": chain_case(REC_START),
    "recordedCacheSpace": chain_case(BASE + REV + "/" + SPACE_PATH),
    "recordedCacheHash": chain_case(BASE + REV + "/" + HASH_PATH),
    "recordedCdn": chain_case(BASE + REV + "/" + XET_PATH),
    "absoluteSameHost": chain_case(REC_START, {REC_START: CACHE_ABSOLUTE}),
    "cacheThenCdn": chain_case(REC_START, {CACHE_ABSOLUTE: CDN_DIRECT}),
    "unpinnedStartToPinnedToCache": chain_case("https://example.invalid/redirects-to-pinned"),
    # refused: a hop the pinned chain does not allow
    "cacheThenCache": chain_case(REC_START, {CACHE_ABSOLUTE: REC_LOCATION + "&x"}),
    "cacheThenOtherHost": chain_case(REC_START, {CACHE_ABSOLUTE: "https://example.invalid/x"}),
    "cacheThenHubMain": chain_case(REC_START, {CACHE_ABSOLUTE: BASE + "main/" + REC_PATH}),
    "cdnThenCdn": chain_case(BASE + REV + "/" + XET_PATH, {CDN_DIRECT: CDN_DIRECT + "&x=1"}),
    "cdnThenCache": chain_case(BASE + REV + "/" + XET_PATH, {CDN_DIRECT: CACHE_ABSOLUTE}),
    "pinnedThenOtherHost": chain_case(REC_START, {REC_START: "https://example.invalid/x"}),
    # refused: a resolve-cache or CDN hop with no pinned hop before it
    "cacheFirstHop": chain_case(CACHE_ABSOLUTE),
    "cdnFirstHop": chain_case(CDN_DIRECT),
    "cacheFromUnpinnedStart": chain_case("https://example.invalid/redirects-to-cache"),
    "cdnFromUnpinnedStart": chain_case("https://example.invalid/redirects-to-cdn"),
    "cacheDirectSend": via_send(s.send, Prepared(CACHE_ABSOLUTE)),
    "cdnDirectSend": via_send(s.send, Prepared(CDN_DIRECT)),
}
for name, location in CACHE_MUTATIONS.items():
    chains["cache_" + name] = chain_case(REC_START, {REC_START: location})
for name, location in CDN_MUTATIONS.items():
    chains["cdn_" + name] = chain_case(BASE + REV + "/" + XET_PATH, {BASE + REV + "/" + XET_PATH: location})

report["chains"] = {
    "recorded": {"start": REC_START, "location": REC_LOCATION, "cdnLocation": XET_LOCATION},
    "cases": chains,
    "cacheMutations": sorted(CACHE_MUTATIONS),
    "cdnMutations": sorted(CDN_MUTATIONS),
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
