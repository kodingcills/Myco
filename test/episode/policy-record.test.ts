/**
 * #600: track O's decision log in `myco.episode/1` (`harness.policy`). The schema closes it, and
 * `validateEpisode`'s POLICY rules refuse a log that is garbled or forged: one rule, one red
 * test. The build picks it field by field. The export allowlist writes it as closed values only
 * (#553's pattern), so it can carry no identity, home path or host name (#560's rules): a value
 * off its grammar refuses the export by path, never by value.
 */
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EPISODE_POLICY_MAX_ENTRIES } from "../../schemas/episode.ts";
import { episodeProblem } from "../../src/dataset/export.ts";
import { buildEpisode } from "../../src/episode/build.ts";
import { closeEpisode, ExportInputError, openStrings } from "../../src/episode/closed.ts";
import { exportDataset, validateDataset } from "../../src/episode/export.ts";
import { EpisodeStore } from "../../src/episode/store.ts";
import type { Episode, EpisodePolicyEntry, EpisodePolicyRecord } from "../../src/episode/types.ts";
import { canonicalJson, episodeIdOf, validateEpisode } from "../../src/episode/validate.ts";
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

  it("a gated trial that says policies were on carries the log; other sources are not bound", () => {
    const base = draft();
    const on = { ...base, harness: { ...base.harness, flags: { policy: true } } };
    expect(policy(on)).toEqual(["POLICY $.harness.policy"]);
    const demo = { ...on, provenance: { ...on.provenance, source: "demo-mock" as const } };
    expect(policy(demo)).toEqual([]);
    const off = { ...base, harness: { ...base.harness, flags: { policy: false } } };
    expect(policy(off)).toEqual([]);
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

  it("track U's own mirror does not admit the log yet: it refuses a policed episode (fail closed)", () => {
    const r = buildEpisode(policed(POLICY_RECORD), new Map(), HOST);
    if (!r.ok) throw new Error("did not build");
    expect(episodeProblem(r.episode)).toMatchObject({ path: "$.harness" });
    const plain = buildEpisode(draft(), new Map(), HOST);
    if (!plain.ok) throw new Error("did not build");
    expect(episodeProblem(plain.episode)).toBeNull();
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
