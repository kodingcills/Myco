/**
 * #600: track O's decision log in `myco.episode/2` (`harness.policy`). The schema closes it, and
 * `validateEpisode`'s POLICY rules refuse a log that is garbled or forged: one rule, one red
 * test. The build picks it field by field. The export allowlist writes it as closed values only
 * (#553's pattern), so it can carry no identity, home path or host name (#560's rules): a value
 * off its grammar refuses the export by path, never by value.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EPISODE_POLICY_MAX_DECISIONS, EPISODE_POLICY_MAX_ENTRIES } from "../../schemas/episode.ts";
import { episodeProblem } from "../../src/dataset/export.ts";
import { buildEpisode } from "../../src/episode/build.ts";
import { closeEpisode, ExportInputError, openStrings } from "../../src/episode/closed.ts";
import { exportDataset, validateDataset } from "../../src/episode/export.ts";
import { EpisodeStore } from "../../src/episode/store.ts";
import type { Episode, EpisodePolicyEntry, EpisodePolicyRecord } from "../../src/episode/types.ts";
import { canonicalJson, episodeIdOf, validateEpisode } from "../../src/episode/validate.ts";
import { projectEpisode } from "../../src/proof/episode-ref.ts";
import { draft, HOST, POLICY_RECORD, scratch } from "./helpers.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const dir = (p: string) => {
  const d = scratch(p);
  made.push(d);
  return d;
};

type Draft = ReturnType<typeof draft>;

/** A draft with policies on and `policy` as its log (a gated trial unless `source` says not). */
function policed(policy: unknown, over: Partial<Draft> = {}): Draft {
  const base = draft(over);
  return {
    ...base,
    harness: {
      ...base.harness,
      flags: { policy: true },
      policy: policy as EpisodePolicyRecord,
    },
  };
}

/** The built episode's issue codes, or [] when it built. */
function issues(d: Draft): string[] {
  const r = buildEpisode(d, new Map(), HOST);
  return r.ok ? [] : r.issues.map((i) => `${i.code} ${i.path}`);
}

/** POLICY_RECORD with entry `i` replaced. */
function withEntry(i: number, e: Partial<EpisodePolicyEntry>): EpisodePolicyRecord {
  return {
    ...POLICY_RECORD,
    entries: POLICY_RECORD.entries.map((x, k) => (k === i ? { ...x, ...e } : x)),
  };
}

/** A record of `n` allowed decisions (truncated or not). */
function allows(n: number, counted: number, truncated: boolean): EpisodePolicyRecord {
  return {
    schema: "myco.policy.log/1",
    configSha256: "9".repeat(64),
    truncated,
    decisions: { allow: counted, deny: 0, requireApproval: 0 },
    entries: Array.from({ length: n }, (_, i) => ({
      actionSeq: i + 1,
      actuator: "linux-actuator.act" as const,
      policyId: null,
      decision: "allow" as const,
      code: "POLICY_ALLOWED" as const,
    })),
  };
}

describe("harness.policy: optional, closed, and consistent", () => {
  it("a valid log builds and round-trips unchanged", () => {
    const r = buildEpisode(policed(POLICY_RECORD), new Map(), HOST);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.episode.harness.policy).toEqual(POLICY_RECORD);
    const back = JSON.parse(canonicalJson(r.episode)) as Episode;
    expect(validateEpisode(back, { host: HOST })).toEqual([]);
  });

  it("absent when no guard ran: the episode has no policy key, so its bytes and id are as before", () => {
    const r = buildEpisode(draft(), new Map(), HOST);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect("policy" in r.episode.harness).toBe(false);
    expect(canonicalJson(r.episode)).not.toContain('"policy":{');
    // A `policy: undefined` draft writes the same bytes as one without the key.
    const base = draft();
    const u = buildEpisode(
      { ...base, harness: { ...base.harness, policy: undefined } },
      new Map(),
      HOST,
    );
    expect(u.ok && u.episode.episodeId).toBe(r.episode.episodeId);
  });

  it("the build picks the log field by field: anything else riding on it is never written", () => {
    const smuggled = {
      ...POLICY_RECORD,
      rules: ["keep-original"],
      decisions: { ...POLICY_RECORD.decisions, note: "x" },
      entries: POLICY_RECORD.entries.map((e) => ({ ...e, text: "typed by the agent" })),
    };
    const r = buildEpisode(policed(smuggled), new Map(), HOST);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.episode.harness.policy).toEqual(POLICY_RECORD);
    expect(canonicalJson(r.episode)).not.toContain("typed by the agent");
    expect(canonicalJson(r.episode)).not.toContain("keep-original");
  });

  it("SCHEMA: an opaque id only (never a rule's own name), closed enums, at most the cap", () => {
    expect(issues(policed(withEntry(1, { policyId: "keep-original" })))[0]).toMatch(/^SCHEMA/);
    expect(issues(policed(withEntry(1, { code: "POLICY_SOMETHING" as never })))[0]).toMatch(
      /^SCHEMA/,
    );
    expect(issues(policed(withEntry(1, { actuator: "myco-rt.act" as never })))[0]).toMatch(
      /^SCHEMA/,
    );
    expect(issues(policed(withEntry(1, { actionSeq: 0 })))[0]).toMatch(/^SCHEMA/);
    expect(issues(policed({ ...POLICY_RECORD, configSha256: "x" }))[0]).toMatch(/^SCHEMA/);
    expect(issues(policed({ ...POLICY_RECORD, schema: "myco.policy.log/2" }))[0]).toMatch(
      /^SCHEMA/,
    );
    const over = allows(EPISODE_POLICY_MAX_ENTRIES + 1, EPISODE_POLICY_MAX_ENTRIES + 1, true);
    expect(issues(policed(over))[0]).toMatch(/^SCHEMA/);
  });

  it("SCHEMA: closed at every level (unknown fields in the log, its counts and an entry)", () => {
    const built = buildEpisode(policed(POLICY_RECORD), new Map(), HOST);
    if (!built.ok) throw new Error("did not build");
    const edits: [string, (p: Record<string, unknown>) => void][] = [
      ["$.harness.policy", (p) => Object.assign(p, { rules: [] })],
      [
        "$.harness.policy.decisions",
        (p) => Object.assign(p.decisions as object, { overridden: 0 }),
      ],
      [
        "$.harness.policy.entries[0]",
        (p) => Object.assign((p.entries as object[])[0] as object, { text: "x" }),
      ],
    ];
    for (const [path, edit] of edits) {
      const ep = JSON.parse(canonicalJson(built.episode)) as { harness: { policy: never } };
      edit(ep.harness.policy);
      const found = validateEpisode(ep, { host: HOST }).map((i) => `${i.code} ${i.path}`);
      expect(found, path).toContain(`SCHEMA ${path}`);
    }
  });
});

describe("myco.episode/2: the log is a new version, and every v1 episode is valid as before (round 2, D1)", () => {
  const GOLDEN = join(import.meta.dirname, "fixtures", "v1-gated-policy-flag-no-log.jsonl");
  /** Written by origin/main's own writer (pre-#600): a gated trial claiming policies on, no log. */
  const golden = () => readFileSync(GOLDEN, "utf8");

  it("a v1 episode origin/main's writer built still validates, and keeps its bytes and its id", () => {
    const text = golden();
    const ep = JSON.parse(text) as Episode;
    expect(ep.schema).toBe("myco.episode/1");
    expect(ep.provenance.source).toBe("gated-trial");
    expect(ep.harness.flags.policy).toBe(true);
    expect("policy" in ep.harness).toBe(false);
    expect(validateEpisode(ep, { host: HOST })).toEqual([]);
    expect(episodeIdOf(ep)).toBe(ep.episodeId);
    expect(ep.episodeId).toBe("ea96db57fa79a459ada5a70212f439863d7f62239f5e161a4c1920eab44c761a");
    // This head's writer, given the same draft, writes the same bytes.
    const base = draft();
    const r = buildEpisode(
      {
        ...base,
        harness: { ...base.harness, flags: { policy: true, handoff: null, assisted: null } },
      },
      new Map(),
      HOST,
    );
    expect(r.ok && `${canonicalJson(r.episode)}\n`).toBe(text);
    // So the other v1 readers read it as before.
    expect(episodeProblem(ep)).toBeNull();
    const projected = projectEpisode(ep);
    expect(projected.ok && projected.projection.ref.schema).toBe("myco.episode/1");
  });

  it("the writer emits v2 exactly when a guard's log is given", () => {
    const plain = buildEpisode(draft(), new Map(), HOST);
    expect(plain.ok && plain.episode.schema).toBe("myco.episode/1");
    const pol = buildEpisode(policed(POLICY_RECORD), new Map(), HOST);
    expect(pol.ok && pol.episode.schema).toBe("myco.episode/2");
  });

  it("a v1 episode cannot carry the log: the v1 schema is origin/main's, unchanged", () => {
    const pol = buildEpisode(policed(POLICY_RECORD), new Map(), HOST);
    if (!pol.ok) throw new Error("did not build");
    const relabelled = { ...pol.episode, schema: "myco.episode/1" as const };
    const v1 = { ...relabelled, episodeId: episodeIdOf(relabelled) };
    const found = validateEpisode(v1, { host: HOST }).map((i) => `${i.code} ${i.path}`);
    expect(found).toContain("SCHEMA $.harness");
  });

  it("Track U's mirror and Q's bundle read a v2 episode as v2 (#919), and refuse a version neither knows", () => {
    const pol = buildEpisode(policed(POLICY_RECORD), new Map(), HOST);
    if (!pol.ok) throw new Error("did not build");
    // Track U's dataset mirror reads v2 (its schema and main's POLICY rules).
    expect(episodeProblem(pol.episode)).toBeNull();
    // Q's proof bundle references it under its own version.
    const projected = projectEpisode(pol.episode);
    expect(projected.ok && projected.projection.ref.schema).toBe("myco.episode/2");
    // A v1 episode still reads in both, as v1.
    const plain = buildEpisode(draft(), new Map(), HOST);
    if (!plain.ok) throw new Error("did not build");
    expect(episodeProblem(plain.episode)).toBeNull();
    const v1 = projectEpisode(plain.episode);
    expect(v1.ok && v1.projection.ref.schema).toBe("myco.episode/1");
    // A version neither reader knows is refused by its version, never read as another one.
    const relabelled = { ...pol.episode, schema: "myco.episode/3" as never };
    const v3 = { ...relabelled, episodeId: episodeIdOf(relabelled) };
    expect(episodeProblem(v3)).toEqual({ path: "$.schema", detail: "const" });
    expect(projectEpisode(v3).ok).toBe(false);
  });

  it("an export's manifest names v1 unless it holds a v2 episode, and validateDataset holds it to that", () => {
    const plainRoot = join(dir("v1-store"), "s");
    const plain = EpisodeStore.open(plainRoot, { simulated: true, host: HOST });
    expect(plain.record(draft(), new Map()).status).toBe("written");
    const v1Out = join(dir("v1-out"), "ds");
    expect(
      exportDataset({ stores: [plainRoot], out: v1Out, simulated: true, host: HOST }).episodeSchema,
    ).toBe("myco.episode/1");
    expect(validateDataset(v1Out, HOST)).toEqual([]);

    const polRoot = join(dir("v2-store"), "s");
    const pol = EpisodeStore.open(polRoot, { simulated: true, host: HOST });
    expect(pol.record(policed(POLICY_RECORD), new Map()).status).toBe("written");
    const v2Out = join(dir("v2-out"), "ds");
    expect(
      exportDataset({ stores: [polRoot, plainRoot], out: v2Out, simulated: true, host: HOST })
        .episodeSchema,
    ).toBe("myco.episode/2");
    expect(validateDataset(v2Out, HOST)).toEqual([]);
    // A manifest claiming v1 over a v2 episode is refused.
    const mPath = join(v2Out, "manifest.json");
    const m = JSON.parse(readFileSync(mPath, "utf8")) as { episodeSchema: string };
    writeFileSync(mPath, `${JSON.stringify({ ...m, episodeSchema: "myco.episode/1" }, null, 2)}\n`);
    expect(validateDataset(v2Out, HOST)).toContain(
      "manifest counts, hashes or provenance do not match the dataset",
    );
  });
});

describe("validateEpisode POLICY rules (each guard has its own red test)", () => {
  const policy = (d: Draft) => issues(d).filter((s) => s.startsWith("POLICY"));

  it("a log needs flags.policy true", () => {
    const base = policed(POLICY_RECORD);
    for (const flag of [null, false]) {
      const d = { ...base, harness: { ...base.harness, flags: { policy: flag } } };
      expect(policy(d)).toEqual(["POLICY $.harness.flags.policy"]);
    }
  });

  it("a myco.episode/2 episode carries the log, from any source; a v1 episode is not bound", () => {
    // v2 without the log (a v2 the writer never makes): refused.
    const built = buildEpisode(policed(POLICY_RECORD), new Map(), HOST);
    if (!built.ok) throw new Error("did not build");
    const { policy: _p, ...harness } = built.episode.harness;
    for (const source of ["gated-trial", "demo-mock"] as const) {
      const bare = {
        ...built.episode,
        harness,
        provenance: { ...built.episode.provenance, source },
      };
      const v2 = { ...bare, episodeId: episodeIdOf(bare as Episode) };
      expect(
        validateEpisode(v2, { host: HOST }).map((i) => `${i.code} ${i.path}`),
        source,
      ).toEqual(["POLICY $.harness.policy"]);
    }
    // v1 claiming policies on with no log, gated or not: valid, exactly as before #600.
    const base = draft();
    const on = { ...base, harness: { ...base.harness, flags: { policy: true } } };
    expect(issues(on)).toEqual([]);
    const demo = { ...on, provenance: { ...on.provenance, source: "demo-mock" as const } };
    expect(issues(demo)).toEqual([]);
  });

  it("entries are numbered 1..n in order", () => {
    expect(policy(policed(withEntry(2, { actionSeq: 7 })))).toEqual([
      "POLICY $.harness.policy.entries[2]",
    ]);
    const swapped = {
      ...POLICY_RECORD,
      entries: [
        POLICY_RECORD.entries[1],
        POLICY_RECORD.entries[0],
        ...POLICY_RECORD.entries.slice(2),
      ],
    };
    expect(policy(policed(swapped)).length).toBeGreaterThan(0);
  });

  it("untruncated: the counts equal the entries' tally, kind by kind", () => {
    for (const decisions of [
      { allow: 0, deny: 3, requireApproval: 1 },
      { allow: 1, deny: 2, requireApproval: 1 },
      { allow: 1, deny: 3, requireApproval: 0 },
      { allow: 2, deny: 2, requireApproval: 1 },
      { allow: 1, deny: 3, requireApproval: 2 },
    ])
      expect(policy(policed({ ...POLICY_RECORD, decisions })), JSON.stringify(decisions)).toEqual([
        "POLICY $.harness.policy.decisions",
      ]);
  });

  it("truncated: exactly the cap shown, more counted, and no kind counted below its tally", () => {
    const cap = EPISODE_POLICY_MAX_ENTRIES;
    expect(policy(policed(allows(cap, cap + 5, true)))).toEqual([]);
    expect(policy(policed(allows(cap, cap, false)))).toEqual([]);
    // Truncated, yet fewer entries than the cap.
    expect(policy(policed(allows(cap - 1, cap + 5, true)))).toEqual([
      "POLICY $.harness.policy.decisions",
    ]);
    // Truncated, yet the counts cover no more than the entries.
    expect(policy(policed(allows(cap, cap, true)))).toEqual(["POLICY $.harness.policy.decisions"]);
    // Truncated, the total is larger, but allows are counted below what the entries show.
    const low = allows(cap, cap, true);
    const lowAllows = { ...low, decisions: { allow: cap - 1, deny: 10, requireApproval: 0 } };
    expect(policy(policed(lowAllows))).toEqual(["POLICY $.harness.policy.decisions"]);
    // Untruncated and more counted than shown.
    expect(policy(policed(allows(3, 4, false)))).toEqual(["POLICY $.harness.policy.decisions"]);
  });

  it("truncated: no deny and no require-approval counted below its tally either (round 2, D4)", () => {
    const cap = EPISODE_POLICY_MAX_ENTRIES;
    // cap - 2 allows, then one no-rule deny and one rule require-approval.
    const shown = allows(cap, cap, true);
    const entries = shown.entries.map((e, i) =>
      i === cap - 2
        ? { ...e, decision: "deny" as const, code: "POLICY_ACTION_UNRECOGNISED" as const }
        : i === cap - 1
          ? {
              ...e,
              decision: "require-approval" as const,
              code: "POLICY_FLAGGED_SCREEN" as const,
              policyId: "pol-0123456789ab",
            }
          : e,
    ) as EpisodePolicyEntry[];
    const rec = (decisions: EpisodePolicyRecord["decisions"]) => ({ ...shown, entries, decisions });
    expect(policy(policed(rec({ allow: cap, deny: 1, requireApproval: 1 })))).toEqual([]);
    // The total covers more than shown, but the deny the entries show is not counted.
    expect(policy(policed(rec({ allow: cap + 5, deny: 0, requireApproval: 1 })))).toEqual([
      "POLICY $.harness.policy.decisions",
    ]);
    // Likewise the require-approval.
    expect(policy(policed(rec({ allow: cap + 5, deny: 1, requireApproval: 0 })))).toEqual([
      "POLICY $.harness.policy.decisions",
    ]);
  });

  it("truncated: the total is bounded (round 2: a log cannot claim any total)", () => {
    const cap = EPISODE_POLICY_MAX_ENTRIES;
    expect(policy(policed(allows(cap, EPISODE_POLICY_MAX_DECISIONS, true)))).toEqual([]);
    expect(policy(policed(allows(cap, EPISODE_POLICY_MAX_DECISIONS + 1, true)))).toEqual([
      "POLICY $.harness.policy.decisions",
    ]);
    expect(policy(policed(allows(cap, Number.MAX_SAFE_INTEGER, true)))).toEqual([
      "POLICY $.harness.policy.decisions",
    ]);
  });

  it("each entry is one the guard can write", () => {
    const at = (i: number) => [`POLICY $.harness.policy.entries[${i}]`];
    const refused: [string, number, Partial<EpisodePolicyEntry>][] = [
      ["allow with a policy id", 0, { policyId: "pol-0123456789ab" }],
      ["allow with a rule's code", 0, { code: "POLICY_OVERWRITE_ORIGINAL" }],
      ["POLICY_ALLOWED as a deny", 1, { code: "POLICY_ALLOWED", policyId: null }],
      ["a rule's deny with no id", 1, { policyId: null }],
      ["a rule's code as an allow", 1, { decision: "allow" }],
      ["require-approval with no id", 2, { policyId: null }],
      ["require-approval on a no-rule code", 2, { code: "POLICY_ENGINE_ERROR", policyId: null }],
      ["a no-rule code with an id", 3, { policyId: "pol-0123456789ab" }],
      ["a no-rule code as require-approval", 3, { decision: "require-approval" }],
      ["a timeout as an allow", 3, { code: "POLICY_ENGINE_TIMEOUT", decision: "allow" }],
      ["an unparseable config with no id", 4, { policyId: null }],
      ["an unparseable config as require-approval", 4, { decision: "require-approval" }],
    ];
    for (const [name, i, e] of refused) {
      // Keep the counts consistent so only the entry rule speaks.
      const rec = withEntry(i, e);
      const tally = { allow: 0, deny: 0, requireApproval: 0 };
      for (const x of rec.entries)
        if (x.decision === "allow") tally.allow++;
        else if (x.decision === "deny") tally.deny++;
        else tally.requireApproval++;
      expect(policy(policed({ ...rec, decisions: tally })), name).toEqual(at(i));
    }
  });
});

describe("the export writes the log as closed values only", () => {
  it("closes it byte for byte: every policy string is in its closed grammar", () => {
    const r = buildEpisode(policed(POLICY_RECORD), new Map(), HOST);
    if (!r.ok) throw new Error("did not build");
    const closed = closeEpisode(r.episode);
    expect(closed.harness.policy).toEqual(POLICY_RECORD);
    expect(openStrings(closed)).toEqual([]);
  });

  it("a value off its grammar refuses the export by path, never by value (no guessing, no hashing)", () => {
    const r = buildEpisode(policed(POLICY_RECORD), new Map(), HOST);
    if (!r.ok) throw new Error("did not build");
    const leak = ["/home/", "qzplant", "user/x"].join("");
    const cases: [string, (p: EpisodePolicyRecord) => unknown][] = [
      ["$.harness.policy.entries[].policyId", () => withEntry(1, { policyId: leak })],
      ["$.harness.policy.entries[].code", () => withEntry(1, { code: leak as never })],
      ["$.harness.policy.entries[].actuator", () => withEntry(1, { actuator: leak as never })],
      ["$.harness.policy.entries[].decision", () => withEntry(1, { decision: leak as never })],
      ["$.harness.policy.configSha256", (p) => ({ ...p, configSha256: leak })],
      ["$.harness.policy.schema", (p) => ({ ...p, schema: leak })],
    ];
    for (const [path, edit] of cases) {
      const ep = {
        ...r.episode,
        harness: { ...r.episode.harness, policy: edit(POLICY_RECORD) },
      } as unknown as Episode;
      let thrown: unknown;
      try {
        closeEpisode(ep);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, path).toBeInstanceOf(ExportInputError);
      expect((thrown as Error).message, path).toContain(path);
      expect((thrown as Error).message, path).not.toContain("qzplant");
    }
  });

  it("end to end: a policed episode stores, exports and validates; the dataset carries no host identity", () => {
    const root = join(dir("pol-store"), "s");
    const store = EpisodeStore.open(root, { simulated: true, host: HOST });
    expect(store.record(policed(POLICY_RECORD), new Map()).status).toBe("written");
    const out = join(dir("pol-out"), "ds");
    exportDataset({ stores: [root], out, simulated: true, host: HOST });
    expect(validateDataset(out, HOST)).toEqual([]);
    const files = readdirSync(join(out, "episodes"));
    expect(files).toHaveLength(1);
    const text = readFileSync(join(out, "episodes", files[0] as string), "utf8");
    const ep = JSON.parse(text) as Episode;
    expect(ep.harness.policy).toEqual(POLICY_RECORD);
    expect(ep.episodeId).toBe(episodeIdOf(ep));
    for (const s of [HOST.home, HOST.tmp, HOST.user])
      expect(text.includes(s as string), "a host identity in the dataset").toBe(false);
    expect(
      [HOST.home, HOST.tmp, HOST.user].every((s) => typeof s === "string" && s.length > 0),
    ).toBe(true);
  });
});
