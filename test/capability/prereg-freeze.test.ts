/**
 * The pre-registration freeze check (lead ruling 2026-11-29 01:28Z on #716; capability spec
 * §3 item 3): once run data references a pre-registration's hash, that file is never edited
 * again (a change is a new `-v2` file). An in-place re-hash is allowed only while no run data
 * exists.
 *
 * No track has run data yet, so the rule is proven on fixtures: pure inputs, and a throwaway
 * git repository that goes through the whole lifecycle (re-hash with no run data, run data
 * lands, in-place edit refused, `-v2` accepted). The real repository is then checked with
 * each track's own hash function.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { preregHash as jHash } from "../../src/actions/j-v1-analysis.ts";
import { cv1FileHash as cHash } from "../../src/agent-checks/c-v1/prereg.ts";
import { preregHash as pHash } from "../../src/benchmark/cross-app-prereg.ts";
import {
  checkPreregFreeze,
  findReferences,
  listPreregs,
  PREREG_EDITED_AFTER_RUN_DATA,
  PREREG_REFERENCE_INVALID,
  PREREG_REFERENCE_KEYS,
  scanPreregFreeze,
} from "../../src/capability/prereg-freeze.ts";
import { preregHashOf as vHash } from "../../src/orchestrate/v-prereg.ts";
import { tv1FileHash as tHash } from "../../src/plugins/byo-v1/prereg.ts";
import { canonicalSha256 as rHash } from "../../src/recording-eval/canonical.ts";
import { preregHash as kHash } from "../../src/recovery/prereg.ts";
import {
  type SV1PreregFile,
  preregSha256 as sHash,
} from "../../src/schedule/conformance/prereg.ts";
import { preregHash as mHash } from "../../src/skills/m-prereg.ts";
import { preregHash as iHash } from "../../src/state/prereg.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const H1 = sha("one");
const H2 = sha("two");
const H3 = sha("three");

const V1 = "docs/product/capability-prereg/x-v1/prereg.json";
const V2 = "docs/product/capability-prereg/x-v2/prereg.json";

describe("checkPreregFreeze: run data locks the pre-registration it references", () => {
  it("no run data: nothing is locked, so an in-place re-hash passes", () => {
    const r = checkPreregFreeze({ preregs: [{ path: V1, hash: H2 }], runData: [] });
    expect(r).toMatchObject({ ok: true, locked: [], violations: [], references: [] });
  });

  it("run data referencing the current hash locks that file and passes", () => {
    const r = checkPreregFreeze({
      preregs: [{ path: V1, hash: H1 }],
      runData: [{ path: "runs/x/pack.json", text: JSON.stringify({ preregHash: H1 }) }],
    });
    expect(r.ok).toBe(true);
    expect(r.locked).toEqual([V1]);
    expect(r.references).toEqual([
      { runData: "runs/x/pack.json", key: "preregHash", hash: H1, prereg: V1 },
    ]);
  });

  it("refuses an in-place edit after run data referenced the old hash", () => {
    const r = checkPreregFreeze({
      preregs: [{ path: V1, hash: H2 }],
      runData: [{ path: "runs/x/pack.json", text: JSON.stringify({ preregHash: H1 }) }],
    });
    expect(r.ok).toBe(false);
    expect(r.locked).toEqual([]);
    expect(r.violations).toEqual([
      {
        code: PREREG_EDITED_AFTER_RUN_DATA,
        runData: "runs/x/pack.json",
        key: "preregHash",
        value: H1,
      },
    ]);
  });

  it("a -v2 file beside the untouched v1 passes; only v1 is locked", () => {
    const r = checkPreregFreeze({
      preregs: [
        { path: V1, hash: H1 },
        { path: V2, hash: H2 },
      ],
      runData: [{ path: "runs/x/pack.json", text: JSON.stringify({ preregHash: H1 }) }],
    });
    expect(r).toMatchObject({ ok: true, locked: [V1], violations: [] });
  });

  // The member each track's packs record the hash under (written out here, not read from the
  // module, so a key dropped from the module fails this test).
  const PACK_MEMBERS = [
    ["I, P, S", "preregSha256"],
    ["J", "packPreregHash"],
    ["K", "preregistrationHash"],
    ["M, R, V", "preregHash"],
  ] as const;

  it("the module reads exactly the members the eight tracks' packs use", () => {
    expect([...PREREG_REFERENCE_KEYS].sort()).toEqual(PACK_MEMBERS.map(([, k]) => k).sort());
  });

  it.each(PACK_MEMBERS)("reads track %s's pack member %s", (_tracks, key) => {
    const r = checkPreregFreeze({
      preregs: [{ path: V1, hash: H2 }],
      runData: [{ path: "p.json", text: `{"rows":[{"${key}":"${H1}"}]}` }],
    });
    expect(r.violations.map((v) => [v.code, v.key])).toEqual([[PREREG_EDITED_AFTER_RUN_DATA, key]]);
  });

  it("reads every reference in a JSONL file, not only the first", () => {
    const text = `${JSON.stringify({ preregSha256: H1 })}\n${JSON.stringify({ preregSha256: H3 })}\n`;
    const r = checkPreregFreeze({
      preregs: [{ path: V1, hash: H1 }],
      runData: [{ path: "rows.jsonl", text }],
    });
    expect(r.locked).toEqual([V1]);
    expect(r.violations.map((v) => v.value)).toEqual([H3]);
  });

  it("finds a reference across pretty-printed whitespace", () => {
    expect(findReferences(`{\n  "packPreregHash" :\n    "${H1}"\n}`)).toEqual([
      { key: "packPreregHash", value: H1 },
    ]);
  });

  it.each([
    ["null", "null"],
    ["63 hex", JSON.stringify(H1.slice(1))],
    ["uppercase hex", JSON.stringify(H1.toUpperCase())],
    ["a number", "12"],
    ["an empty string", '""'],
  ])("refuses a reference that is %s", (_name, value) => {
    const r = checkPreregFreeze({
      preregs: [{ path: V1, hash: H1 }],
      runData: [{ path: "p.json", text: `{"preregHash": ${value}}` }],
    });
    expect(r.ok).toBe(false);
    expect(r.violations.map((v) => v.code)).toEqual([PREREG_REFERENCE_INVALID]);
  });

  it("a pre-registration that cannot be hashed locks nothing: a reference to it is refused", () => {
    const r = checkPreregFreeze({
      preregs: [{ path: V1, hash: null }],
      runData: [{ path: "p.json", text: JSON.stringify({ preregHash: H1 }) }],
    });
    expect(r.violations.map((v) => v.code)).toEqual([PREREG_EDITED_AFTER_RUN_DATA]);
  });
});

describe("scanPreregFreeze on a throwaway git repository (no real run data exists yet)", () => {
  const dir = mkdtempSync(join(tmpdir(), "myco-prereg-freeze-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const put = (path: string, value: unknown) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof value === "string" ? value : JSON.stringify(value));
    git("add", "--", path);
  };
  const hashFn = (parsed: unknown) => sha(JSON.stringify(parsed));
  const known = (path: string) => (path.includes("/x-v") ? hashFn : undefined);
  git("init", "-q");

  it("goes through the lifecycle: re-hash, run data, in-place edit refused, -v2 accepted", () => {
    put(V1, { bar: 1 });
    const h1 = hashFn({ bar: 1 });
    expect(scanPreregFreeze(dir, known)).toMatchObject({ ok: true, locked: [] });

    // No run data: an in-place re-hash is allowed.
    put(V1, { bar: 2 });
    const h2 = hashFn({ bar: 2 });
    expect(scanPreregFreeze(dir, known)).toMatchObject({ ok: true, locked: [] });

    // Run data lands, referencing the current hash: the file is locked.
    put("benchmark/runs/x/pack-0001.json", { preregHash: h2, preregCommit: "a".repeat(40) });
    expect(scanPreregFreeze(dir, known)).toMatchObject({ ok: true, locked: [V1] });

    // Editing v1 in place now is refused.
    put(V1, { bar: 3 });
    const edited = scanPreregFreeze(dir, known);
    expect(edited.ok).toBe(false);
    expect(edited.violations).toEqual([
      {
        code: PREREG_EDITED_AFTER_RUN_DATA,
        runData: "benchmark/runs/x/pack-0001.json",
        key: "preregHash",
        value: h2,
      },
    ]);

    // The change as a new -v2 file, with v1 restored, passes.
    put(V1, { bar: 2 });
    put(V2, { bar: 3 });
    expect(scanPreregFreeze(dir, known)).toMatchObject({ ok: true, locked: [V1], violations: [] });
    expect(listPreregs(dir)).toEqual([V1, V2]);
    expect(h1).not.toBe(h2);
  });

  it("ignores test fixtures and the pre-registration directories; reads untracked files never", () => {
    put("test/fixtures/pack.json", { preregHash: H3 });
    put("docs/product/capability-prereg/x-v1/notes.json", { preregHash: H3 });
    writeFileSync(join(dir, "untracked.json"), JSON.stringify({ preregHash: H3 }));
    expect(scanPreregFreeze(dir, known).ok).toBe(true);
    // The same reference anywhere else is read.
    put("evidence/pack.json", { preregHash: H3 });
    expect(scanPreregFreeze(dir, known).violations.map((v) => v.runData)).toEqual([
      "evidence/pack.json",
    ]);
    git("rm", "-q", "--cached", "--", "evidence/pack.json");
  });

  it("refuses a reference to a pre-registration whose hash function is unknown", () => {
    put("docs/product/capability-prereg/y-v1/prereg.json", { bar: 1 });
    put("runs/y.json", { preregSha256: hashFn({ bar: 1 }) });
    const r = scanPreregFreeze(dir, known);
    expect(r.violations.map((v) => [v.code, v.runData])).toEqual([
      [PREREG_EDITED_AFTER_RUN_DATA, "runs/y.json"],
    ]);
  });
});

/** Each track's own pre-registration hash rule, by pre-registration file. */
const HASHERS: Record<string, (parsed: unknown) => string> = {
  "docs/product/capability-prereg/c-v1/prereg.json": cHash,
  "docs/product/capability-prereg/i-v1/prereg.json": iHash,
  // i-v2 (#856) uses i-v1's canonical-JSON rule.
  "docs/product/capability-prereg/i-v2/prereg.json": iHash,
  "docs/product/capability-prereg/j-v1/prereg.json": jHash,
  "docs/product/capability-prereg/k-v1/prereg.json": (p) => kHash(p as Record<string, unknown>),
  "docs/product/capability-prereg/m-v1/prereg.json": mHash,
  // m-v2 (#857) uses m-v1's canonical-JSON rule.
  "docs/product/capability-prereg/m-v2/prereg.json": mHash,
  "docs/product/capability-prereg/p-v1/prereg.json": pHash,
  "docs/product/capability-prereg/r-v1/prereg.json": rHash,
  "docs/product/capability-prereg/s-v1/prereg.json": (p) =>
    sHash((p as SV1PreregFile).preregistration),
  "docs/product/capability-prereg/t-v1/prereg.json": tHash,
  "docs/product/capability-prereg/t-v2/prereg.json": tHash,
  "docs/product/capability-prereg/v-v1/prereg.json": vHash,
};

const readJson = (path: string): unknown => JSON.parse(readFileSync(join(ROOT, path), "utf8"));

describe("the real repository", () => {
  it("every committed pre-registration has its track's hash function registered here", () => {
    expect(listPreregs(ROOT)).toEqual(Object.keys(HASHERS).sort());
  });

  it("each registered function gives the hash the track itself records", () => {
    const t2 = readJson("docs/product/capability-prereg/t-v2/prereg.json");
    expect(tHash(t2)).toBe((t2 as { preregSha256: string }).preregSha256);
    const recorded: Record<string, string> = {
      i: readFileSync(
        join(ROOT, "docs/product/capability-prereg/i-v1/prereg.sha256"),
        "utf8",
      ).trim(),
      p: readFileSync(
        join(ROOT, "docs/product/capability-prereg/p-v1/prereg.sha256"),
        "utf8",
      ).trim(),
      r: readFileSync(
        join(ROOT, "docs/product/capability-prereg/r-v1/prereg.sha256"),
        "utf8",
      ).trim(),
      c: (readJson("docs/product/capability-prereg/c-v1/prereg.json") as { preregSha256: string })
        .preregSha256,
      s: (readJson("docs/product/capability-prereg/s-v1/prereg.json") as { preregSha256: string })
        .preregSha256,
      t: (readJson("docs/product/capability-prereg/t-v1/prereg.json") as { preregSha256: string })
        .preregSha256,
      k: (
        readJson("docs/product/capability-prereg/k-v1/prereg.json") as {
          preregistrationHash: string;
        }
      ).preregistrationHash,
    };
    recorded["i-v2"] = readFileSync(
      join(ROOT, "docs/product/capability-prereg/i-v2/prereg.sha256"),
      "utf8",
    ).trim();
    for (const [track, hash] of Object.entries(recorded)) {
      const path = `docs/product/capability-prereg/${track.includes("-v") ? track : `${track}-v1`}/prereg.json`;
      const fn = HASHERS[path];
      expect(fn, path).toBeDefined();
      expect(fn?.(readJson(path)), path).toBe(hash);
    }
  });

  it("m-v2's registered function gives the hash in its prereg.sha256", () => {
    const path = "docs/product/capability-prereg/m-v2/prereg.json";
    const recorded = readFileSync(
      join(ROOT, "docs/product/capability-prereg/m-v2/prereg.sha256"),
      "utf8",
    ).trim();
    expect(HASHERS[path]?.(readJson(path))).toBe(recorded);
  });

  it("no committed run data references a pre-registration that was edited after it", () => {
    const r = scanPreregFreeze(ROOT, (p) => HASHERS[p]);
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
  });
});
