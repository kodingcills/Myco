/**
 * #1021 (R1 public path; #682 licence check, #954 ruling (c)): OSWorld's Hugging Face assets
 * are fetched at runtime by pin, never from the moving `main` branch, and each run records the
 * pin. The runtime rewrite and fetch guard are src/benchmark/upstream/hf_asset_pin.py, loaded by
 * the documented runner patch and by the parity harness; the grader refuses a run stamp that
 * does not record the pin.
 *
 * Fakes only: the Python side runs under an audit hook that refuses every socket connect and
 * name lookup, and the fetch guard wraps a fake `requests` module. Nothing is downloaded.
 * The same rewrite over every pinned task JSON of the office subset, from a fresh OSWorld clone,
 * runs in test/benchmark/upstream-r1-grade.test.ts (the upstream CI job).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/benchmark/upstream/import.ts";
import { OSWORLD_HF_ASSETS, OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import {
  gradeR1Example,
  type HarnessStamp,
  harnessStampProblems,
  stampHarness,
} from "../../src/benchmark/upstream/r1-grade.ts";
import { pinnedStamp } from "./upstream-fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const MODULE = join(ROOT, OSWORLD_HF_ASSETS.module);
const PATCH = join(ROOT, "src/gate-hooks/osworld/run_multienv_claude.gate.patch");
const hasPython = spawnSync("python3", ["--version"]).status === 0;
const BASE = `https://huggingface.co/datasets/${OSWORLD_HF_ASSETS.repo}/resolve/`;
const PINNED_PREFIX = `${BASE}${OSWORLD_HF_ASSETS.revision}/`;
const FILE = "libreoffice_calc/357ef137-7eeb-4c80-a3bb-0951f26a8aff/Multiply_Time_Number.xlsx";
const ZERO_DOWNLOAD = [
  "2cd43775-7085-45d8-89fa-9e35c0a915cf",
  "ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
];

// Round 2: the case names hf_asset_pin_check.py adds to both the pin_url and the guard cases.
// B2: an already-pinned URL with a bad path.
const PINNED_PATH_CASES = [
  "pinnedDotHop",
  "pinnedEncodedDotHop",
  "pinnedSingleDot",
  "pinnedQuery",
  "pinnedFragment",
  "pinnedEmptySegment",
  "pinnedEmptyPath",
];
// B1: other spellings of a hub host, each with a main and a pinned path, plus a host that
// cannot be normalised (refused, fail closed).
const HOST_CASES = [
  ...[
    "trailingDot",
    "trailingDots",
    "upperTrailingDot",
    "fullWidth",
    "ideographicDot",
    "ideographicTrailingDot",
    "percentEncodedDot",
    "wwwTrailingDot",
    "aliasTrailingDot",
    // Round 3, B6: a percent-encoded upper-case host (kills mutant X1, no lower()).
    "percentUpper",
    "percentAllUpper",
    // Round 3, B5: userinfo and an explicit port.
    "userinfo",
    "cdnUserinfo",
    "port",
  ].flatMap((h) => [`${h}Main`, `${h}Pinned`]),
  "unencodableHost",
  // Round 3, N2/N3: urlsplit raises ValueError; refused with a code, never treated as non-HF.
  "unparsableOpenBracket",
  "unparsableCloseBracket",
];
// Round 3, B5: a backslash, an ASCII control character or whitespace, whatever the host.
const UNSAFE_CASES = [
  "backslashCdnUserinfo",
  "backslashOtherUserinfo",
  "backslashPath",
  "backslashPinnedPath",
  "backslashNotHf",
  "tabInHost",
  "newlineInPath",
  "nulInHost",
  "delInPath",
  "spaceInPath",
  "leadingSpace",
  "ideographicSpace",
  "spaceInRevision",
];
// Round 3, N4: a path segment is judged percent-decoded too.
const ENCODED_SEGMENT_CASES = [
  "pinnedEncodedSlashHop",
  "pinnedEncodedSlash",
  "pinnedEncodedBackslash",
  "pinnedEncodedNul",
  "mainEncodedSlashHop",
];
const ENCODED_FILE_NAME = "libreoffice_writer/0a0faba3/04%20Purchasing%20info%23.docx";

type Obj = Record<string, unknown>;
type Hops = { result: string; sent: string[] };
type Chains = {
  recorded: { start: string; location: string; cdnLocation: string };
  cases: Record<string, Hops>;
  cacheMutations: string[];
  cdnMutations: string[];
};
function refusedAll<T>(names: string[], value: T): Record<string, T> {
  return Object.fromEntries(names.map((n) => [n, value]));
}
function runCheck(): Obj {
  const args = [
    "-I",
    join(ROOT, "test/benchmark/hf_asset_pin_check.py"),
    join(ROOT, "src/benchmark/upstream"),
    join(ROOT, "benchmark/upstream/osworld-office-v1/tasks.jsonl"),
  ];
  const done = spawnSync("python3", args, {
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  if (done.status !== 0) throw new Error(`check script failed: ${done.stderr}`);
  return JSON.parse(done.stdout) as Obj;
}

describe("the Hugging Face asset pin is recorded beside the OSWorld pin", () => {
  it("pins the dataset the licence check confirmed, at a full commit SHA, never main", () => {
    expect(OSWORLD_HF_ASSETS).toMatchObject({
      repo: "xlangai/ubuntu_osworld_file_cache",
      repoType: "dataset",
      revision: "e28460ae734cb1b33901d232cef8747c20ccd677",
      movingRef: "main",
      license: "apache-2.0",
      module: "src/benchmark/upstream/hf_asset_pin.py",
    });
    expect(OSWORLD_HF_ASSETS.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(OSWORLD_HF_ASSETS.revision).not.toBe(OSWORLD_HF_ASSETS.movingRef);
  });

  it("records the SHA-256 of the runtime rewrite module the runner loads", () => {
    expect(sha256Hex(readFileSync(MODULE))).toBe(OSWORLD_HF_ASSETS.moduleSha256);
  });

  it("the module downloads, caches and writes nothing itself (runtime fetch by upstream only, never redistributed)", () => {
    const code = readFileSync(MODULE, "utf8")
      .replace(/"""[\s\S]*?"""/g, "")
      .replace(/^\s*#.*$/gm, "");
    expect(code).not.toMatch(/\bopen\(|\.write\(|urlopen|requests\.get|socket|subprocess|os\./);
    const imports = [...code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)]
      .map((m) => m[1] ?? m[2])
      .sort();
    expect(imports).toEqual(["copy", "re", "requests", "threading", "urllib.parse"]);
  });
});

describe("a run stamp records the Hugging Face pin, and the grader refuses a run without it", () => {
  const PINNED = pinnedStamp();

  it("stampHarness records the pinned dataset, revision and the module's digest from the repo", () => {
    const stamp = stampHarness(OSWORLD_PIN.commit, () => null, {
      provider: "myco-fleet",
      imageDigest: null,
      readRepoFile: (rel) => readFileSync(join(ROOT, rel)),
    });
    expect(stamp.hfAssets).toEqual({
      repo: OSWORLD_HF_ASSETS.repo,
      revision: OSWORLD_HF_ASSETS.revision,
      moduleSha256: OSWORLD_HF_ASSETS.moduleSha256,
    });
    const missing = stampHarness(OSWORLD_PIN.commit, () => null, {
      provider: "myco-fleet",
      imageDigest: null,
      readRepoFile: () => null,
    });
    expect(missing.hfAssets?.moduleSha256).toBeNull();
  });

  it("a pinned stamp has no HF problems", () => {
    expect(harnessStampProblems(PINNED)).toEqual([]);
    expect(harnessStampProblems(pinnedStamp("utm-reference"), "utm-reference")).toEqual([]);
  });

  it("refuses a stamp with no pin, another revision or dataset, or a modified or missing rewrite module: ungradable, never a pass", () => {
    const { hfAssets: _drop, ...noPin } = PINNED;
    const hf = PINNED.hfAssets as NonNullable<HarnessStamp["hfAssets"]>;
    const cases: [HarnessStamp, string][] = [
      [noPin as HarnessStamp, "HF_ASSET_PIN_MISSING"],
      [{ ...PINNED, hfAssets: null as never }, "HF_ASSET_PIN_MISSING"],
      [{ ...PINNED, hfAssets: { ...hf, revision: "main" } }, "HF_ASSET_PIN_MISMATCH"],
      [{ ...PINNED, hfAssets: { ...hf, revision: "0".repeat(40) } }, "HF_ASSET_PIN_MISMATCH"],
      [{ ...PINNED, hfAssets: { ...hf, repo: "xlangai/ubuntu_osworld" } }, "HF_ASSET_PIN_MISMATCH"],
      [
        { ...PINNED, hfAssets: { ...hf, moduleSha256: "1".repeat(64) } },
        "HF_ASSET_MODULE_MODIFIED",
      ],
      [{ ...PINNED, hfAssets: { ...hf, moduleSha256: null } }, "HF_ASSET_MODULE_MODIFIED"],
    ];
    for (const [stamp, code] of cases) {
      expect(harnessStampProblems(stamp), code).toEqual([code]);
      expect(
        // The pre-registered image digest (#759) is the pinned stamp's own, so only the HF
        // pin decides.
        gradeR1Example({
          taskId: "t",
          stamp,
          files: { resultTxt: "1.0\n", trajJsonl: null },
          registeredImageDigest: PINNED.imageDigest as string,
        }),
        code,
      ).toMatchObject({ status: "ungradable", upstreamScore: null, codes: [code] });
    }
  });
});

describe("the documented runner patch pins every example and installs the fetch guard", () => {
  const patch = readFileSync(PATCH, "utf8");
  const added = patch
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1));

  it("imports the rewrite and installs the fetch guard once, at import, before any task runs", () => {
    expect(added).toContain(
      "from hf_asset_pin import install_fetch_guard as myco_hf_fetch_guard, pin_example as myco_pin_hf_assets  # Myco HF asset pin (#1021)",
    );
    expect(added).toContain("myco_hf_fetch_guard()");
    expect(added.indexOf("myco_hf_fetch_guard()")).toBeLessThan(added.indexOf("import shlex"));
  });

  it("pins the example inside the per-task try before setup and run_single_example", () => {
    const lines = patch.split("\n");
    const at = lines.indexOf("+                    example = myco_pin_hf_assets(example)");
    expect(at).toBeGreaterThan(0);
    expect(lines[at - 1]).toBe("                 try:");
    const run = lines.indexOf("                     lib_run_single.run_single_example(");
    const setup = lines.indexOf("+                        prepare_slide_pane(env, example)");
    expect(setup).toBeGreaterThan(at);
    expect(run).toBeGreaterThan(setup);
    const wrapperEnd = lines.indexOf("                         env,", run);
    expect(wrapperEnd).toBeGreaterThan(run);
    expect(lines[wrapperEnd + 1]).toBe("                         example,");
    const nextFile = lines.indexOf("--- a/lib_run_single.py");
    expect(nextFile).toBeGreaterThan(wrapperEnd);
    expect(
      lines
        .slice(0, nextFile)
        .filter((l) => l.startsWith("+") && /\bexample\b(?!_id)/.test(l))
        .map((l) => l.slice(1)),
    ).toEqual([
      "                    example = myco_pin_hf_assets(example)",
      "                        prepare_slide_pane(env, example)",
    ]);
  });
});

it("python3 is present where CI runs this suite (the HF pin tests must not skip there)", () => {
  if (process.env.CI) expect(hasPython).toBe(true);
});

describe.runIf(hasPython)("hf_asset_pin.py (fakes only, no network)", () => {
  const report = runCheck();

  it("downloads nothing: no socket connect or name lookup happened", () => {
    expect(report.network).toEqual([]);
  });

  it("its constants equal OSWORLD_HF_ASSETS", () => {
    expect(report.constants).toEqual({
      repo: OSWORLD_HF_ASSETS.repo,
      revision: OSWORLD_HF_ASSETS.revision,
      movingRef: OSWORLD_HF_ASSETS.movingRef,
      pinnedPrefix: PINNED_PREFIX,
      codes: [
        "HF_ASSET_REVISION_UNPINNED",
        "HF_ASSET_REPO_NOT_PINNED",
        "HF_ASSET_URL_REFUSED",
        "HF_ASSET_URL_EMBEDDED",
        "HF_FETCH_UNPINNED",
      ],
    });
  });

  it("rewrites resolve/main of the pinned dataset to the pinned revision and refuses every other Hugging Face URL with a code", () => {
    expect(report.pinUrl).toEqual({
      main: PINNED_PREFIX + FILE,
      pinned: PINNED_PREFIX + FILE,
      otherSha: "refused:HF_ASSET_REVISION_UNPINNED",
      otherBranch: "refused:HF_ASSET_REVISION_UNPINNED",
      otherRepo: "refused:HF_ASSET_REPO_NOT_PINNED",
      blobForm: "refused:HF_ASSET_URL_REFUSED",
      plainHttp: "refused:HF_ASSET_URL_REFUSED",
      shortAlias: "refused:HF_ASSET_URL_REFUSED",
      mainWithQuery: "refused:HF_ASSET_URL_REFUSED",
      mainDotHop: "refused:HF_ASSET_URL_REFUSED",
      mainEmptyPath: "refused:HF_ASSET_URL_REFUSED",
      cdn: "refused:HF_ASSET_URL_REFUSED",
      notHf: "https://example.invalid/seed.xlsx",
      lookalikeHost: "https://huggingface.co.example.invalid/datasets/x/resolve/main/a",
      mainEncodedFileName: PINNED_PREFIX + ENCODED_FILE_NAME,
      pinnedEncodedFileName: PINNED_PREFIX + ENCODED_FILE_NAME,
      ...refusedAll(
        [...PINNED_PATH_CASES, ...HOST_CASES, ...UNSAFE_CASES, ...ENCODED_SEGMENT_CASES],
        "refused:HF_ASSET_URL_REFUSED",
      ),
    });
  });

  it("refuses any URL with a backslash, an ASCII control character or whitespace, whatever the host: urlsplit and urllib3 would read different hosts (the verdict's three backslash forms prepare to huggingface.co) (round 3, B5)", () => {
    const u = report.pinUrl as Obj;
    const g = (report.guard as { cases: Obj }).cases;
    for (const name of UNSAFE_CASES) {
      expect(u[name], name).toBe("refused:HF_ASSET_URL_REFUSED");
      expect(g[name], name).toEqual({ result: "refused:HF_FETCH_UNPINNED", sent: false });
    }
    expect(g.notHfSpace).toEqual({ result: "refused:HF_FETCH_UNPINNED", sent: false });
  });

  it("refuses the userinfo and port spellings of the hub, pinned path or main, in pin_url and the guard (round 3, B5)", () => {
    const u = report.pinUrl as Obj;
    const g = (report.guard as { cases: Obj }).cases;
    for (const h of ["userinfo", "cdnUserinfo", "port"])
      for (const name of [`${h}Main`, `${h}Pinned`]) {
        expect(u[name], name).toBe("refused:HF_ASSET_URL_REFUSED");
        expect(g[name], name).toEqual({ result: "refused:HF_FETCH_UNPINNED", sent: false });
      }
  });

  it("lower-cases a percent-encoded host after decoding it: %48uggingface.co and an all-upper encoded host are the hub, pinned path or main (round 3, B6, kills X1)", () => {
    const u = report.pinUrl as Obj;
    const g = (report.guard as { cases: Obj }).cases;
    for (const h of ["percentUpper", "percentAllUpper"])
      for (const name of [`${h}Main`, `${h}Pinned`]) {
        expect(u[name], name).toBe("refused:HF_ASSET_URL_REFUSED");
        expect(g[name], name).toEqual({ result: "refused:HF_FETCH_UNPINNED", sent: false });
      }
  });

  it("fails closed, with a code, on a URL that cannot be parsed (the ValueError branch): pin_url raises HF_ASSET_URL_REFUSED, not a bare ValueError, and the guard refuses it unsent (round 3, N2, N3)", () => {
    const u = report.pinUrl as Obj;
    const g = (report.guard as { cases: Obj }).cases;
    for (const name of ["unparsableOpenBracket", "unparsableCloseBracket"]) {
      expect(u[name], name).toBe("refused:HF_ASSET_URL_REFUSED");
      expect(g[name], name).toEqual({ result: "refused:HF_FETCH_UNPINNED", sent: false });
    }
  });

  it("judges each path segment percent-decoded: an encoded separator, backslash or control character is refused; encoded file-name characters (%20, %23) are kept (round 3, N4)", () => {
    const u = report.pinUrl as Obj;
    const g = (report.guard as { cases: Obj }).cases;
    for (const name of ENCODED_SEGMENT_CASES) {
      expect(u[name], name).toBe("refused:HF_ASSET_URL_REFUSED");
      expect(g[name], name).toEqual({ result: "refused:HF_FETCH_UNPINNED", sent: false });
    }
    expect(u.mainEncodedFileName).toBe(PINNED_PREFIX + ENCODED_FILE_NAME);
    expect(g.pinnedEncodedFileName).toEqual({ result: "response", sent: true });
    expect(g.mainEncodedFileName).toEqual({ result: "refused:HF_FETCH_UNPINNED", sent: false });
  });

  it("guards the prepared request in Session.send: the exact URL the adapter gets, on the first hop and every redirect hop; a hop to an unpinned hub URL is refused unsent, a pinned hop to the CDN passes (round 3, B5 option 2, N1)", () => {
    const s = (report.guard as { send: Obj }).send;
    const chainsReport = report.chains as Chains;
    const pinnedFile = `${PINNED_PREFIX}${FILE}`;
    const refusedNothingSent = { result: "refused:HF_FETCH_UNPINNED", sent: [] };
    expect(s).toEqual({
      // The caller's URL passes the request check; the prepared URL is the hub's main.
      preparedToHubMain: refusedNothingSent,
      // A non-HF URL redirects to the hub's main: the first hop goes, the second does not.
      redirectToHubMain: {
        result: "refused:HF_FETCH_UNPINNED",
        sent: ["https://example.invalid/redirects-to-hub-main"],
      },
      // #1169: a pinned hop to the recorded CDN host passes; another HF CDN host does not.
      pinnedRedirectToCdn: {
        result: "response",
        sent: [`${PINNED_PREFIX}redirects/to-cdn.xlsx`, chainsReport.recorded.cdnLocation],
      },
      pinnedRedirectToOldCdn: {
        result: "refused:HF_FETCH_UNPINNED",
        sent: [`${PINNED_PREFIX}redirects/to-old-cdn.xlsx`],
      },
      pinnedRedirectToHubMain: {
        result: "refused:HF_FETCH_UNPINNED",
        sent: [`${PINNED_PREFIX}redirects/to-hub-main.xlsx`],
      },
      directSendMain: refusedNothingSent,
      directSendPinned: { result: "response", sent: [pinnedFile] },
      directSendBackslash: refusedNothingSent,
      directSendUnparsable: refusedNothingSent,
      directSendNoUrl: refusedNothingSent,
    });
  });

  // #1169: redirect chains recorded from the real hub (location headers only; see the check
  // script). A relative location is joined to the hop's URL before it is judged, as requests does.
  describe("#1169: Hugging Face's own same-revision redirects (recorded chains)", () => {
    const chains = report.chains as Chains;
    const c = chains.cases;
    const start = chains.recorded.start;
    const cache = `https://huggingface.co${chains.recorded.location}`;
    const refusedAfterStart = (first: string): Hops => ({
      result: "refused:HF_FETCH_UNPINNED",
      sent: [first],
    });

    it("the recorded pinned chains pass: 307 to the relative resolve-cache location (plain, %20 and %23 file names), and 302 to the recorded CDN host", () => {
      expect(c.recordedCache).toEqual({ result: "response", sent: [start, cache] });
      for (const name of ["recordedCacheSpace", "recordedCacheHash", "recordedCdn"]) {
        expect(c[name]?.result, name).toBe("response");
        expect(c[name]?.sent, name).toHaveLength(2);
      }
      expect(c.recordedCdn?.sent[1]).toBe(chains.recorded.cdnLocation);
      // The same hop given as an absolute URL on the hub host is the same URL after the join.
      expect(c.absoluteSameHost).toEqual({ result: "response", sent: [start, cache] });
      // A pinned hop reached from a non-HF start still continues to its own cache hop.
      expect(c.unpinnedStartToPinnedToCache?.result).toBe("response");
      expect(c.cacheThenCdn?.result).toBe("response");
    });

    it("MUTANT-ANY-RESOLVE-CACHE: refuses a resolve-cache hop of another repo, revision, branch, short revision, path prefix or file, or with an encoding trick in any segment, absolute or relative; the pinned hop goes, the mutated hop does not", () => {
      expect(chains.cacheMutations.length).toBeGreaterThanOrEqual(40);
      for (const name of chains.cacheMutations)
        expect(c[`cache_${name}`], name).toEqual(refusedAfterStart(start));
      // The ones a mutant accepting any resolve-cache path would let through, named.
      for (const name of [
        "otherRepo",
        "otherOwner",
        "otherRevision",
        "mainRevision",
        "shortRevision",
        "branchRevision",
        "encodedRepoSlash",
        "encodedRevision",
        "doubleEncodedRevision",
        "prefixModels",
        "otherFile",
        "otherFileSameQuery",
        "fileDoubleEncodedSlash",
        "queryOtherRevisionKey",
      ])
        expect(c[`cache_${name}`], name).toEqual(refusedAfterStart(start));
    });

    it("ETAG-FULLMATCH: refuses an encoded trailing newline (%0A) after the etag and at the end of the repo, revision and file segments (#1170 round 1, B1: `$` with `.match` accepts a final newline)", () => {
      for (const name of [
        "queryEtagTrailingNewline",
        "repoSegmentNewline",
        "revisionSegmentNewline",
        "fileSegmentNewline",
        "fileAndQueryKeyNewline",
      ]) {
        expect(chains.cacheMutations, name).toContain(name);
        expect(c[`cache_${name}`], name).toEqual(refusedAfterStart(start));
      }
    });

    it("a CDN hop passes only on the recorded host, exactly, and only after a pinned or resolve-cache hop; a resolve-cache or CDN URL is refused as a first hop or from an unpinned start", () => {
      const xetStart = c.recordedCdn?.sent[0] as string;
      for (const name of chains.cdnMutations)
        expect(c[`cdn_${name}`], name).toEqual(refusedAfterStart(xetStart));
      const none: Hops = { result: "refused:HF_FETCH_UNPINNED", sent: [] };
      expect(c.cacheFirstHop).toEqual(none);
      expect(c.cdnFirstHop).toEqual(none);
      expect(c.cacheDirectSend).toEqual(none);
      expect(c.cdnDirectSend).toEqual(none);
      expect(c.cacheFromUnpinnedStart).toEqual(
        refusedAfterStart("https://example.invalid/redirects-to-cache"),
      );
      expect(c.cdnFromUnpinnedStart).toEqual(
        refusedAfterStart("https://example.invalid/redirects-to-cdn"),
      );
    });

    it("after a resolve-cache hop only a CDN hop may follow, after a CDN hop nothing, and a pinned hop may not leave Hugging Face", () => {
      for (const name of ["cacheThenCache", "cacheThenOtherHost", "cacheThenHubMain"])
        expect(c[name], name).toEqual({
          result: "refused:HF_FETCH_UNPINNED",
          sent: [start, cache],
        });
      for (const name of ["cdnThenCdn", "cdnThenCache"]) {
        expect(c[name]?.result, name).toBe("refused:HF_FETCH_UNPINNED");
        expect(c[name]?.sent, name).toHaveLength(2);
      }
      expect(c.pinnedThenOtherHost).toEqual(refusedAfterStart(start));
    });
  });

  it("refuses an already-pinned URL whose path has a dot hop (plain or encoded), a query, a fragment or an empty segment: requests would normalise /<pin>/../main/ to main (round 2, B2)", () => {
    const u = report.pinUrl as Obj;
    for (const name of PINNED_PATH_CASES) expect(u[name]).toBe("refused:HF_ASSET_URL_REFUSED");
    const g = (report.guard as { cases: Obj }).cases;
    for (const name of PINNED_PATH_CASES)
      expect(g[name]).toEqual({ result: "refused:HF_FETCH_UNPINNED", sent: false });
  });

  it("normalises the host (trailing dot, case, IDNA, percent-encoding) before every check: no other spelling of a hub host passes as non-HF or is sent, pinned or not (round 2, B1)", () => {
    const u = report.pinUrl as Obj;
    const g = (report.guard as { cases: Obj }).cases;
    for (const name of HOST_CASES) {
      expect(u[name]).toBe("refused:HF_ASSET_URL_REFUSED");
      expect(g[name]).toEqual({ result: "refused:HF_FETCH_UNPINNED", sent: false });
    }
  });

  it("pins every HF URL in a task config (download steps and gold cloud_file paths, single and multi) and changes nothing else; the input is not mutated", () => {
    const ex = report.example as {
      pinned: Obj;
      counts: Obj;
      inputUnchanged: boolean;
      plainWrapperSame: boolean;
    };
    expect(ex.counts).toEqual({ rewritten: 3, kept: 1 });
    expect(ex.inputUnchanged).toBe(true);
    expect(ex.plainWrapperSame).toBe(true);
    const text = JSON.stringify(ex.pinned);
    expect(text).not.toContain("/resolve/main/");
    const p = ex.pinned as {
      config: { parameters: { files?: { url: string }[] } }[];
      evaluator: { expected: { path: string | string[] }[]; options: unknown };
      instruction: string;
    };
    expect(p.config[0]?.parameters.files?.map((f) => f.url)).toEqual([
      PINNED_PREFIX + FILE,
      "https://example.invalid/other.bin",
    ]);
    expect(p.evaluator.expected.map((e) => e.path)).toEqual([
      PINNED_PREFIX + FILE.replace(".xlsx", "_gold.xlsx"),
      [`${PINNED_PREFIX}a/b/1.xlsx`, `${PINNED_PREFIX}a/b/2.xlsx`],
    ]);
    expect(p.evaluator.options).toEqual([{ rules: [1, 2.5, null, true] }]);
    expect(p.instruction).toBe("Fill the cell.");
  });

  it("refuses a task whose download or gold file is another revision or dataset, or whose HF URL sits inside a command", () => {
    expect(report.exampleRefusals).toEqual({
      otherSha: "refused:HF_ASSET_REVISION_UNPINNED",
      otherRepo: "refused:HF_ASSET_REPO_NOT_PINNED",
      goldOtherSha: "refused:HF_ASSET_REVISION_UNPINNED",
      embeddedInCommand: "refused:HF_ASSET_URL_EMBEDDED",
      embeddedPinned: "refused:HF_ASSET_URL_EMBEDDED",
      bareHostMention: "refused:HF_ASSET_URL_EMBEDDED",
      trailingDotHost: "refused:HF_ASSET_URL_REFUSED",
      fullWidthHost: "refused:HF_ASSET_URL_REFUSED",
      pinnedDotHop: "refused:HF_ASSET_URL_REFUSED",
      backslashHost: "refused:HF_ASSET_URL_REFUSED",
      percentUpperHost: "refused:HF_ASSET_URL_REFUSED",
      unparsableHost: "refused:HF_ASSET_URL_REFUSED",
    });
  });

  it("covers the committed task set: all 253 HF asset URLs of the 115 HF-dependent tasks are rewritten, none left on main, none refused; the two zero-download tasks are untouched", () => {
    expect(report.committed).toEqual({
      tasks: 117,
      rewritten: 253,
      kept: 0,
      withHf: 115,
      zeroHf: ZERO_DOWNLOAD,
      leftOnMain: 0,
      unpinnedHf: 0,
      refused: [],
    });
  });

  it("the fetch guard refuses any request to a Hugging Face hub host that is not the pinned dataset revision, before it is sent; other hosts pass", () => {
    const g = report.guard as { cases: Obj; idempotent: boolean; marked: boolean };
    const refused = { result: "refused:HF_FETCH_UNPINNED", sent: false };
    const sent = { result: "response", sent: true };
    expect(g.cases).toEqual({
      pinned: sent,
      main: refused,
      otherSha: refused,
      shortAliasMain: refused,
      wwwMain: refused,
      plainHttpPinned: refused,
      apiInfo: refused,
      bytesMain: refused,
      // #1169: a CDN host reached from no pinned hop is refused.
      cdn: refused,
      notHf: sent,
      cdnTrailingDot: refused,
      notHfTrailingDot: sent,
      notHfSpace: refused,
      pinnedEncodedFileName: sent,
      mainEncodedFileName: refused,
      ...refusedAll(
        [...PINNED_PATH_CASES, ...HOST_CASES, ...UNSAFE_CASES, ...ENCODED_SEGMENT_CASES],
        refused,
      ),
    });
    expect(g.idempotent).toBe(true);
    expect(g.marked).toBe(true);
  });
  // The same check against the 117 pinned task JSONs of a fresh OSWorld clone runs in the
  // upstream CI job's R1 harness step: test/benchmark/upstream-r1-grade.test.ts.
});
