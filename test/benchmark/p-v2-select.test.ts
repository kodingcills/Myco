/**
 * Track P p-v2 (draft, #858): the OSWorld `multi_apps` LibreOffice subset. The selection rule,
 * the placement rule, the per-task asset licence record and the checkpoint oracle families,
 * against synthetic facts and against the committed snapshot and manifest. No network: the
 * snapshot is committed, and extraction runs on a fake checkout in a temporary directory.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkPV2 } from "../../src/benchmark/p-v2-analysis.ts";
import {
  buildManifest,
  checkpointOracles,
  extractSnapshot,
  GOLD_FILE_GETTERS,
  isSelected,
  jsonDigest,
  libreOfficeApp,
  type Manifest,
  OSWORLD_COMMIT,
  OSWORLD_LICENSE,
  OSWORLD_LICENSE_SHA256,
  OSWORLD_REPO,
  P_V2_MANIFEST_PATH,
  P_V2_SNAPSHOT_PATH,
  P_V2_SNAPSHOT_SCHEMA,
  P_V2_SNAPSHOT_SCHEMA_V1,
  placement,
  taskFacts,
  type UpstreamSnapshot,
  type UpstreamTaskFacts,
  urlSource,
} from "../../src/benchmark/p-v2-select.ts";
import { OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const readJson = (p: string): unknown => JSON.parse(readFileSync(join(ROOT, p), "utf8"));
const SNAPSHOT = readJson(P_V2_SNAPSHOT_PATH) as UpstreamSnapshot;
const MANIFEST = readJson(P_V2_MANIFEST_PATH) as Manifest;
const PREREG = readJson("docs/product/capability-prereg/p-v2/prereg.json") as {
  taskSet: { n: number; taskIds: string[] };
  placement: { counts: { fleet: number; vm: number } };
};

/** LibreOffice-only, download and open, file getters: the one shape the fleet takes. */
const base: UpstreamTaskFacts = {
  taskId: "t-1",
  taskFile: "evaluation_examples/examples/multi_apps/t-1.json",
  taskFileSha256: "0".repeat(64),
  relatedApps: ["libreoffice_calc", "libreoffice_writer"],
  configStepTypes: ["download", "open"],
  launchedPrograms: [],
  urlSources: ["huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache"],
  getterTypes: ["cloud_file", "vm_file"],
  evaluatorFuncs: ["compare_table"],
};
const facts = (over: Partial<UpstreamTaskFacts>): UpstreamTaskFacts => ({ ...base, ...over });

describe("selection rule: names at least one LibreOffice app, nothing else", () => {
  it("maps the alias table, case- and space-insensitively", () => {
    expect(libreOfficeApp("libreoffice_calc")).toBe("calc");
    expect(libreOfficeApp(" Calc ")).toBe("calc");
    expect(libreOfficeApp("Writer")).toBe("writer");
    expect(libreOfficeApp("libreoffice_impress")).toBe("impress");
    expect(libreOfficeApp("libreoffice")).toBe("unspecified");
    expect(libreOfficeApp("libreoffice_calcx")).toBeNull();
    expect(libreOfficeApp("chrome")).toBeNull();
    expect(libreOfficeApp("toString")).toBeNull();
  });

  it("selects any task naming a LibreOffice app and no other", () => {
    expect(isSelected(facts({ relatedApps: ["chrome", "LibreOffice_Calc "] }))).toBe(true);
    expect(isSelected(facts({ relatedApps: ["Writer", "chrome", "os"] }))).toBe(true);
    expect(isSelected(facts({ relatedApps: ["libreoffice"] }))).toBe(true);
    expect(isSelected(facts({ relatedApps: ["chrome", "os"] }))).toBe(false);
    expect(isSelected(facts({ relatedApps: [] }))).toBe(false);
  });

  it("drops nothing for feasibility, evaluator, other apps, assets or placement", () => {
    const awkward = facts({
      relatedApps: ["libreoffice_writer", "thunderbird", "os"],
      configStepTypes: ["googledrive", "login"],
      launchedPrograms: ["/bin/bash"],
      urlSources: ["scholar.google.com/citations"],
      getterTypes: ["info_from_website"],
      evaluatorFuncs: ["infeasible"],
    });
    expect(isSelected(awkward)).toBe(true);
    expect(placement(awkward).target).toBe("vm");
  });

  it("on the committed snapshot: 101 multi_apps ids, 56 selected, exactly the prereg's ids", () => {
    expect(SNAPSHOT.upstream.commit).toBe(OSWORLD_COMMIT);
    expect(SNAPSHOT.upstream.licenseSha256).toBe(OSWORLD_LICENSE_SHA256);
    expect(SNAPSHOT.upstream.domain).toBe("multi_apps");
    expect(SNAPSHOT.tasks).toHaveLength(101);
    const selected = SNAPSHOT.tasks.filter(isSelected).map((t) => t.taskId);
    expect(selected).toHaveLength(56);
    expect(PREREG.taskSet.n).toBe(56);
    expect(PREREG.taskSet.taskIds).toEqual(selected);
    expect(MANIFEST.tasks.map((t) => t.taskId)).toEqual(selected);
    for (const t of SNAPSHOT.tasks.filter((x) => !isSelected(x)))
      expect(t.relatedApps.every((a) => libreOfficeApp(a) === null)).toBe(true);
  });

  it("the subset spans calc, writer and impress; counts as stated", () => {
    expect(MANIFEST.counts).toEqual({
      multiApps: 101,
      selected: 56,
      infeasible: 1,
      perLibreOfficeApp: { calc: 31, impress: 8, unspecified: 1, writer: 27 },
      multipleLibreOfficeApps: 9,
      perPlacement: { fleet: 4, vm: 52 },
      sourcesComplete: 56,
      goldFileUrlsNotExtracted: 0,
    });
    expect(MANIFEST.exclusions).toEqual({});
  });
});

describe("placement rule: fleet only when nothing needs more than LibreOffice (fail closed)", () => {
  it("the LibreOffice-only download-and-open shape is fleet", () => {
    expect(placement(base)).toEqual({ target: "fleet", reasons: [] });
  });

  it.each([
    [{ relatedApps: ["libreoffice_calc", "os"] }, "APP_NOT_ON_FLEET:os"],
    [{ relatedApps: ["libreoffice_calc", "Chrome"] }, "APP_NOT_ON_FLEET:chrome"],
    [{ relatedApps: [] }, "APPS_UNKNOWN"],
    [{ configStepTypes: ["download", "googledrive"] }, "STEP_NOT_ON_FLEET:googledrive"],
    [{ configStepTypes: ["something_new"] }, "STEP_NOT_ON_FLEET:something_new"],
    [{ launchedPrograms: ["/bin/bash"] }, "PROGRAM_NOT_ON_FLEET:/bin/bash"],
    [{ launchedPrograms: ["python"] }, "PROGRAM_NOT_ON_FLEET:python"],
    [{ launchedPrograms: ["google-chrome"] }, "PROGRAM_NOT_ON_FLEET:google-chrome"],
    [{ launchedPrograms: ["UNREADABLE"] }, "PROGRAM_NOT_ON_FLEET:UNREADABLE"],
    [{ getterTypes: ["vm_file", "info_from_website"] }, "GETTER_NOT_ON_FLEET:info_from_website"],
    [{ getterTypes: ["vm_command_line"] }, "GETTER_NOT_ON_FLEET:vm_command_line"],
  ])("%j is vm with %s", (over, code) => {
    const p = placement(facts(over as Partial<UpstreamTaskFacts>));
    expect(p.target).toBe("vm");
    expect(p.reasons).toContain(code);
  });

  it("libreoffice launched by a step stays fleet", () => {
    expect(
      placement(facts({ configStepTypes: ["launch"], launchedPrograms: ["libreoffice"] })),
    ).toEqual({ target: "fleet", reasons: [] });
  });

  it("on the committed manifest: exactly four fleet tasks, every vm task has a reason", () => {
    const fleet = MANIFEST.tasks.filter((t) => t.placement.target === "fleet").map((t) => t.taskId);
    expect(fleet.sort()).toEqual(
      [
        "51f5801c-18b3-4f25-b0c3-02f85507a078",
        "5bc63fb9-276a-4439-a7c1-9dc76401737f",
        "bc2b57f3-686d-4ec9-87ce-edf850b7e442",
        "eb303e01-261e-4972-8c07-c9b4e7a4922a",
      ].sort(),
    );
    expect(PREREG.placement.counts).toEqual({ fleet: 4, vm: 52 });
    for (const t of MANIFEST.tasks) {
      expect(t.placement.target === "vm").toBe(t.placement.reasons.length > 0);
      expect(t.otherApps.length === 0 || t.placement.target === "vm").toBe(true);
    }
  });
});

describe("asset licence, recorded per task", () => {
  const INCOMPLETE = /^UNVERIFIED: the source list is incomplete/;
  const snapFacts = new Map(SNAPSHOT.tasks.map((t) => [t.taskId, t]));

  // Each runs on the committed file AND on the builder's output, so a code change is caught by
  // behaviour, not only by the digest pin.
  const BOTH: [string, Manifest][] = [
    ["the committed manifest", MANIFEST],
    ["the builder's output", buildManifest(SNAPSHOT)],
  ];

  const HF_CACHE = "huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache";
  const NONE = /^none: the task config names no http\(s\) URL/;
  const byId = (m: Manifest, id: string) => m.tasks.find((t) => t.taskId === id);

  it.each(BOTH)(
    "snapshot /2 (re-extracted at the pin): in %s every source list is complete",
    (_n, m) => {
      expect(SNAPSHOT.schema).toBe(P_V2_SNAPSHOT_SCHEMA);
      for (const t of m.tasks) {
        expect(t.assets.taskConfigLicence).toContain("Apache-2.0");
        expect(t.assets.taskConfigLicence).toContain(OSWORLD_LICENSE_SHA256);
        expect(t.assets.sourcesComplete, t.taskId).toBe(true);
        expect(t.assets.notExtracted, t.taskId).toEqual([]);
        expect(t.assets.fileLicence, t.taskId).toMatch(
          t.assets.sources.length === 0 ? NONE : /^UNVERIFIED: no per-file licence/,
        );
      }
      // 53 tasks name the HF file cache; 2 name no URL; 1 (the infeasible one) names only pages.
      expect(m.tasks.filter((t) => t.assets.sources.includes(HF_CACHE))).toHaveLength(53);
      expect(
        m.tasks
          .filter((t) => t.assets.sources.length === 0)
          .map((t) => t.taskId)
          .sort(),
      ).toEqual(["2373b66a-092d-44cb-bfd7-82e86e7a3b4d", "e1fc0df3-c8b9-4ee7-864c-d0b590d3aa56"]);
      expect(
        m.tasks
          .filter((t) => t.assets.sources.length > 0 && !t.assets.sources.includes(HF_CACHE))
          .map((t) => t.taskId),
      ).toEqual(["6d72aad6-187a-4392-a4c4-ed87269c51cf"]);
      expect(
        m.tasks.filter((t) => t.assets.sources.some((s) => !s.startsWith("huggingface.co/"))),
      ).toHaveLength(21);
    },
  );

  it.each(BOTH)("in %s every task with a cloud_file getter records its gold-file host", (_n, m) => {
    // At the pin all 49 gold-file URLs of the 42 cloud_file tasks are on the HF file cache.
    const cloud = m.tasks.filter((t) =>
      (snapFacts.get(t.taskId) as UpstreamTaskFacts).getterTypes.includes("cloud_file"),
    );
    expect(cloud).toHaveLength(42);
    for (const t of cloud) expect(t.assets.sources, t.taskId).toContain(HF_CACHE);
    // Round-1 verifier B2: this task's only HF URL is its cloud_file gold file.
    const dd = byId(m, "dd60633f-2c72-42ba-8547-6f2c8cb0fdb0");
    expect(dd?.assets.sources).toEqual([
      "colab.research.google.com/drive/1JMLa53HDuA-i7ZBmqV7ZnA3c_fvtXnx-",
      HF_CACHE,
    ]);
    expect(dd?.assets.fileLicence).toMatch(/^UNVERIFIED: no per-file licence/);
  });

  it.each(BOTH)("in %s a cache_file getter is no gold-file URL (relative cache path)", (_n, m) => {
    // e1fc0df3's cache_file paths are "grep.out" and "apt.out", the stdout of its evaluator
    // postconfig commands (getters/file.py:235, controllers/setup.py:679-680 at the pin).
    const e1 = byId(m, "e1fc0df3-c8b9-4ee7-864c-d0b590d3aa56");
    expect(snapFacts.get("e1fc0df3-c8b9-4ee7-864c-d0b590d3aa56")?.getterTypes).toEqual([
      "cache_file",
      "rule",
    ]);
    expect(e1?.assets).toMatchObject({ sources: [], sourcesComplete: true, notExtracted: [] });
    expect(e1?.assets.fileLicence).toMatch(NONE);
    // 415ef462 has a cache_file getter too; its HF source comes from its cloud_file getter.
    const f4 = snapFacts.get("415ef462-bed3-493a-ac36-ca8c6d23bf1b");
    expect(f4?.getterTypes).toContain("cache_file");
    expect(f4?.getterTypes).toContain("cloud_file");
    expect(GOLD_FILE_GETTERS).toEqual(new Set(["cloud_file"]));
  });

  it("only a /2 snapshot can record 'none'; /1 and unknown schemas stay incomplete", () => {
    const snap = (t: UpstreamTaskFacts, schema: string): UpstreamSnapshot =>
      ({ ...SNAPSHOT, schema, tasks: [t] }) as UpstreamSnapshot;
    const noUrl = facts({ urlSources: [], getterTypes: ["vm_file", "rule"] });
    const v2 = buildManifest(snap(noUrl, P_V2_SNAPSHOT_SCHEMA)).tasks[0];
    expect(v2?.assets).toMatchObject({ sourcesComplete: true, notExtracted: [] });
    expect(v2?.assets.fileLicence).toMatch(/^none/);
    expect(buildManifest(snap(base, P_V2_SNAPSHOT_SCHEMA)).tasks[0]?.assets.fileLicence).toMatch(
      /^UNVERIFIED: no per-file licence/,
    );
    for (const schema of [P_V2_SNAPSHOT_SCHEMA_V1, "myco.p-v2.upstream-snapshot/9"]) {
      const m = buildManifest(snap(noUrl, schema));
      expect(m.tasks[0]?.assets.sourcesComplete).toBe(false);
      expect(m.tasks[0]?.assets.fileLicence).toMatch(INCOMPLETE);
      expect(m.counts.sourcesComplete).toBe(0);
    }
    const gold = buildManifest(snap(facts({ urlSources: [] }), P_V2_SNAPSHOT_SCHEMA_V1));
    expect(gold.tasks[0]?.assets.notExtracted).toEqual(["GOLD_FILE_URLS_NOT_EXTRACTED:cloud_file"]);
    expect(gold.counts.goldFileUrlsNotExtracted).toBe(1);
    // A cache_file getter names no URL, so a /1 snapshot misses nothing for it.
    const cache = buildManifest(
      snap(facts({ urlSources: [], getterTypes: ["cache_file", "rule"] }), P_V2_SNAPSHOT_SCHEMA_V1),
    );
    expect(cache.tasks[0]?.assets.notExtracted).toEqual([]);
    expect(cache.counts.goldFileUrlsNotExtracted).toBe(0);
  });

  it("the pin values copied into p-v2-select.ts equal src/benchmark/upstream/pins.ts", () => {
    expect(OSWORLD_COMMIT).toBe(OSWORLD_PIN.commit);
    expect(OSWORLD_LICENSE_SHA256).toBe(OSWORLD_PIN.licenseSha256);
    expect(OSWORLD_REPO).toBe(OSWORLD_PIN.repo);
    expect(OSWORLD_LICENSE).toBe(OSWORLD_PIN.license);
  });
});

describe("checkpoint oracles: listed as required work, each needing an R5 self-test", () => {
  it("one family per app; an unspecified LibreOffice needs all three; unknown apps surface", () => {
    expect(checkpointOracles(base)).toEqual(["lo-calc-saved-state", "lo-writer-saved-state"]);
    expect(checkpointOracles(facts({ relatedApps: ["libreoffice", "Chrome"] }))).toEqual([
      "chrome-state",
      "lo-calc-saved-state",
      "lo-impress-saved-state",
      "lo-writer-saved-state",
    ]);
    expect(checkpointOracles(facts({ relatedApps: ["calc", "zzz"] }))).toEqual([
      "lo-calc-saved-state",
      "unmapped:zzz",
    ]);
  });

  it.each([
    ["the committed manifest", MANIFEST],
    ["the builder's output", buildManifest(SNAPSHOT)],
  ])("every family in %s is required work with an R5 self-test, none unmapped", (_n, m) => {
    const fams = m.checkpointOracleFamilies;
    expect(fams.map((f) => f.id)).toEqual([
      "chrome-state",
      "fs-state",
      "image-file-state",
      "lo-calc-saved-state",
      "lo-impress-saved-state",
      "lo-writer-saved-state",
      "pdf-file-state",
      "thunderbird-state",
      "vlc-state",
      "vscode-state",
    ]);
    for (const f of fams) {
      expect(f.status).toBe("required work: not built");
      expect(f.r5SelfTest).toMatch(/^required: must pass the R5 oracle-mutation self-test/);
      expect(f.reads).not.toMatch(/^UNMAPPED/);
      expect(f.tasks).toBe(m.tasks.filter((t) => t.checkpointOracles.includes(f.id)).length);
    }
    for (const t of m.tasks) expect(t.checkpointOracles.length).toBeGreaterThan(0);
  });
});

describe("the committed manifest is rebuilt from the snapshot, never edited", () => {
  it("tasks.json equals buildManifest(snapshot) and the pin check passes", () => {
    expect(jsonDigest(MANIFEST)).toBe(jsonDigest(buildManifest(SNAPSHOT)));
    expect(MANIFEST.snapshotSha256).toBe(jsonDigest(SNAPSHOT));
    expect(checkPV2(ROOT)).toEqual([]);
  });

  it("an edited task in tasks.json is MANIFEST_DRIFT", () => {
    const dir = mkdtempSync(join(tmpdir(), "p-v2-drift-"));
    try {
      for (const p of [
        "docs/product/capability-prereg/p-v2/prereg.json",
        "docs/product/capability-prereg/p-v2/prereg.sha256",
        P_V2_SNAPSHOT_PATH,
        "src/benchmark/p-v2-analysis.ts",
        "src/benchmark/p-v2-select.ts",
        "src/benchmark/cross-app-prereg.ts",
        "src/capability/analysis-guard.ts",
        "scripts/p-v2.ts",
      ]) {
        mkdirSync(join(dir, p, ".."), { recursive: true });
        writeFileSync(join(dir, p), readFileSync(join(ROOT, p)));
      }
      const edited = structuredClone(MANIFEST) as unknown as {
        tasks: { placement: { target: string } }[];
      };
      const first = edited.tasks[0] as { placement: { target: string } };
      first.placement.target = first.placement.target === "vm" ? "fleet" : "vm";
      mkdirSync(join(dir, P_V2_MANIFEST_PATH, ".."), { recursive: true });
      writeFileSync(join(dir, P_V2_MANIFEST_PATH), JSON.stringify(edited));
      const problems = checkPV2(dir);
      expect(problems).toContain("MANIFEST_DRIFT: tasks.json is not buildManifest(snapshot)");
      expect(problems).toContain("PIN: taskSet.manifestSha256");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("extraction from a checkout (filesystem only, fake checkout)", () => {
  const dir = mkdtempSync(join(tmpdir(), "p-v2-osworld-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const licence = "fake licence bytes\n";
  const licenceSha = createHash("sha256").update(licence).digest("hex");
  writeFileSync(join(dir, "LICENSE"), licence);
  mkdirSync(join(dir, "evaluation_examples/examples/multi_apps"), { recursive: true });
  writeFileSync(
    join(dir, "evaluation_examples/test_all.json"),
    JSON.stringify({ multi_apps: ["b", "a", "c", "d"], libreoffice_calc: ["zz"] }),
  );
  const a = {
    instruction: "Use the table at https://page.example/doc/x.",
    related_apps: ["libreoffice_calc", "os"],
    config: [
      {
        type: "download",
        parameters: {
          files: [
            { url: "https://huggingface.co/datasets/x/y/resolve/main/f.xlsx?dl=1", path: "/p" },
          ],
        },
      },
      {
        type: "execute",
        parameters: {
          command: ["/bin/bash", "-c", "wget -q http://cmd.example/dl/h.csv; nautilus ."],
        },
      },
      { type: "launch", parameters: { command: "libreoffice --calc /p" } },
    ],
    evaluator: {
      func: ["compare_table", "check_list", "compare_table"],
      result: [{ type: "vm_file", path: "/home/user/out.xlsx" }, { type: "vm_command_line" }],
      // Upstream's shapes at the pin: a cloud_file getter carries its URL in `path`, a string or
      // a list with `multi` (getters/file.py:55-71). A cache_file getter's `path` is a relative
      // path in the cache dir (file.py:235), written by a command's `stdout`. No `url` member.
      postconfig: [
        { type: "command", parameters: { command: ["apt", "list"], stdout: "apt.out" } },
      ],
      expected: [
        { type: "cloud_file", path: "https://gold.example/files/one/g.xlsx", dest: "g.xlsx" },
        {
          type: "cloud_file",
          path: ["https://gold2.example/a/b/c/d.docx", "https://gold3.example/e.pptx"],
          dest: ["d.docx", "e.pptx"],
          multi: true,
        },
        { type: "cache_file", path: "apt.out" },
      ],
    },
  };
  const b = { related_apps: ["chrome"], config: [], evaluator: { func: "infeasible" } };
  // The round-1 B2 shape: no config download, the only asset is the gold file in `path`.
  const c = {
    related_apps: ["libreoffice_writer"],
    config: [],
    evaluator: {
      func: "compare_docx_files",
      result: { type: "vm_file", path: "/home/user/x.docx" },
      expected: { type: "cloud_file", path: "https://gold.example/only/x.docx" },
    },
  };
  // The e1fc0df3 shape: only cache_file getters reading postconfig stdout; no URL anywhere.
  const d = {
    related_apps: ["libreoffice_writer"],
    config: [{ type: "launch", parameters: { command: ["libreoffice", "--writer"] } }],
    evaluator: {
      postconfig: [
        { type: "command", parameters: { command: ["grep", "-r", "x", "/p"], stdout: "grep.out" } },
      ],
      func: "check_list",
      result: { type: "cache_file", path: "grep.out" },
      expected: { type: "rule", rules: { expect: ["x"] } },
    },
  };
  const aText = JSON.stringify(a);
  writeFileSync(join(dir, "evaluation_examples/examples/multi_apps/a.json"), aText);
  writeFileSync(join(dir, "evaluation_examples/examples/multi_apps/b.json"), JSON.stringify(b));
  writeFileSync(join(dir, "evaluation_examples/examples/multi_apps/c.json"), JSON.stringify(c));
  writeFileSync(join(dir, "evaluation_examples/examples/multi_apps/d.json"), JSON.stringify(d));

  it("refuses a checkout whose LICENSE is not the pinned one", () => {
    expect(() => extractSnapshot(dir)).toThrow(/^LICENSE_MISMATCH/);
  });

  it("reads multi_apps in test_all order and extracts each config's facts", () => {
    const s = extractSnapshot(dir, licenceSha);
    expect(s.schema).toBe(P_V2_SNAPSHOT_SCHEMA);
    expect(s.tasks.map((t) => t.taskId)).toEqual(["b", "a", "c", "d"]);
    const fa = s.tasks[1] as UpstreamTaskFacts;
    expect(fa).toEqual({
      taskId: "a",
      taskFile: "evaluation_examples/examples/multi_apps/a.json",
      taskFileSha256: createHash("sha256").update(aText).digest("hex"),
      relatedApps: ["libreoffice_calc", "os"],
      configStepTypes: ["download", "execute", "launch"],
      launchedPrograms: ["/bin/bash", "libreoffice"],
      urlSources: [
        "cmd.example/dl/h.csv",
        "gold.example/files/one/g.xlsx",
        "gold2.example/a/b/c",
        "gold3.example/e.pptx",
        "huggingface.co/datasets/x/y",
        "page.example/doc/x",
      ],
      getterTypes: ["cache_file", "cloud_file", "vm_command_line", "vm_file"],
      evaluatorFuncs: ["compare_table", "check_list", "compare_table"],
    });
    const m = buildManifest(s);
    expect(m.tasks.map((t) => t.taskId)).toEqual(["a", "c", "d"]);
    for (const t of m.tasks) {
      expect(t.assets.sourcesComplete).toBe(true);
      expect(t.assets.notExtracted).toEqual([]);
      expect(t.assets.fileLicence).toMatch(
        t.taskId === "d" ? /^none: the task config names no http\(s\) URL/ : /^UNVERIFIED: no/,
      );
    }
    expect(m.counts).toMatchObject({ sourcesComplete: 3, goldFileUrlsNotExtracted: 0 });
  });

  it("a cache_file getter's relative path is no source: the e1fc0df3 shape records 'none'", () => {
    const s = extractSnapshot(dir, licenceSha);
    expect(s.tasks[3]).toMatchObject({
      taskId: "d",
      urlSources: [],
      getterTypes: ["cache_file", "rule"],
    });
    // The same task read through a /1 snapshot is not flagged either: cache_file names no URL.
    const v1 = buildManifest({ ...s, schema: P_V2_SNAPSHOT_SCHEMA_V1 });
    expect(v1.tasks.find((t) => t.taskId === "d")?.assets.notExtracted).toEqual([]);
  });

  it("a gold file named only in a cloud_file path is a source, never 'no asset'", () => {
    const s = extractSnapshot(dir, licenceSha);
    expect(s.tasks[2]?.urlSources).toEqual(["gold.example/only/x.docx"]);
    const c = buildManifest(s).tasks[1];
    expect(c?.taskId).toBe("c");
    expect(c?.assets.sources).toEqual(["gold.example/only/x.docx"]);
    expect(c?.assets.fileLicence).not.toMatch(/^none/);
  });

  it("refuses a test_all.json whose multi_apps is not a list of ids", () => {
    const bad = mkdtempSync(join(tmpdir(), "p-v2-bad-"));
    try {
      writeFileSync(join(bad, "LICENSE"), licence);
      mkdirSync(join(bad, "evaluation_examples"), { recursive: true });
      writeFileSync(
        join(bad, "evaluation_examples/test_all.json"),
        JSON.stringify({ multi_apps: [1] }),
      );
      expect(() => extractSnapshot(bad, licenceSha)).toThrow(/^TEST_ALL_MALFORMED/);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  });

  it("urlSource keeps host and three path segments, drops query and non-http", () => {
    expect(urlSource("https://h.example/a/b/c/d/e?q=1#f")).toBe("h.example/a/b/c");
    expect(urlSource("https://scholar.google.com/citations?user=X")).toBe(
      "scholar.google.com/citations",
    );
    expect(urlSource("file:///etc/passwd")).toBeNull();
    expect(
      taskFacts("x", "x.json", JSON.stringify({ config: [{ type: "launch" }] })).launchedPrograms,
    ).toEqual(["UNREADABLE"]);
  });
});
