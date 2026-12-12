/**
 * R2 draft open item 4: the task set is pinned. The R2 importer (src/benchmark/upstream/
 * r2-taskset.ts), run from the pin alone, re-derives the 56 candidates, their task-file hashes,
 * every exclusion with its reasons, and the 35-task primary set, and this test compares that
 * derived data with the draft's record (taskSelection), failing on any drift.
 *
 * Offline, from a pinned snapshot: benchmark/upstream/r2-taskset/*.json.gz holds only raw git
 * objects of OSWorld at the pin (the commit, the trees on each path, and the blobs of LICENSE,
 * test_all.json and the 101 listed multi_apps task files). Every object is verified by its git
 * object id as it is read, from the pinned commit id down (src/benchmark/upstream/
 * git-snapshot.ts), so its bytes are the pin's bytes whoever built it; the file's SHA-256 is also
 * pinned here. Rebuild or check it against a clone with scripts/r2-taskset-snapshot.ts.
 *
 * The comparison is on derived data, never on code text: any importer that derives the same set
 * by the draft's rules passes.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  type GitSnapshot,
  gitObjectId,
  gitSnapshotReader,
  parseGitSnapshot,
  SnapshotError,
} from "../../src/benchmark/upstream/git-snapshot.ts";
import { ImportError } from "../../src/benchmark/upstream/import.ts";
import { OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import {
  deriveR2TaskSet,
  FALLBACK_PROGRAMS,
  R2_SNAPSHOT_PATH,
  r2DraftDrift,
} from "../../src/benchmark/upstream/r2-taskset.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const DRAFT_PATH = "docs/benchmark/upstream/r2-public-prereg-draft-v1.json";
/** SHA-256 of the committed snapshot file. Change only with a rebuilt, re-checked snapshot. */
const SNAPSHOT_SHA256 = "541c14d9034c47ae9965f70dd728216c5388d38caabbab089d2bb8085490d553";
/**
 * SHA-256 of the draft's selection-rule wording (candidateRule.rule, exclusionRule.rule, .reasons,
 * .precedence, fallbackRule.rule). If the wording changes, re-read the importer against it first.
 */
const RULE_WORDING_SHA256 = "9a1b092aa80db743212b94a6d5aaab40f2a83f87c85e14d8d82d21f1987956c3";

type Obj = Record<string, unknown>;
const snapshotBytes = readFileSync(join(ROOT, R2_SNAPSHOT_PATH));
const loadSnapshot = (): GitSnapshot =>
  parseGitSnapshot(JSON.parse(gunzipSync(snapshotBytes).toString("utf8")));
const draftText = readFileSync(join(ROOT, DRAFT_PATH), "utf8");
const freshDraft = () => JSON.parse(draftText) as Obj;
const derive = (s: GitSnapshot = loadSnapshot()) =>
  deriveR2TaskSet(gitSnapshotReader(s, OSWORLD_PIN), OSWORLD_PIN);
const derived = derive();

const sel = (d: Obj) => d.taskSelection as Obj;
const tasksOf = (d: Obj) => sel(d).tasks as Obj[];
const exclusionsOf = (d: Obj) => (sel(d).exclusionRule as Obj).exclusions as Obj[];

/** A copy of the snapshot with one object's body replaced (its id kept). */
const withObject = (s: GitSnapshot, oid: string, body: Uint8Array | undefined): GitSnapshot => {
  const objects: Record<string, string> = { ...s.objects };
  if (body === undefined) delete objects[oid];
  else objects[oid] = Buffer.from(body).toString("base64");
  return { ...s, objects };
};
const blobOf = (s: GitSnapshot, rel: string) => {
  // Find the blob id by re-reading through a reader and matching the bytes' id.
  const bytes = gitSnapshotReader(s, OSWORLD_PIN).readFile(rel);
  return { oid: gitObjectId("blob", bytes), bytes };
};

describe("R2 task set pinned (draft open item 4)", () => {
  it("reads only the pinned snapshot, whose file digest is pinned and whose every object verifies to the pin", () => {
    expect(createHash("sha256").update(snapshotBytes).digest("hex")).toBe(SNAPSHOT_SHA256);
    const s = loadSnapshot();
    expect(s.commit).toBe(OSWORLD_PIN.commit);
    expect(s.repo).toBe(OSWORLD_PIN.repo);
    const reader = gitSnapshotReader(s, OSWORLD_PIN);
    deriveR2TaskSet(reader, OSWORLD_PIN);
    // Every committed object is one the derivation read and verified: nothing else is kept.
    expect([...reader.used].sort()).toEqual(Object.keys(s.objects).sort());
    expect(Object.keys(s.objects)).toHaveLength(108);
  });

  it("re-derives exactly the draft's record: 56 candidates, their hashes, 21 exclusions with reasons, 35 primary", () => {
    expect(derived.candidates).toHaveLength(56);
    expect(derived.primary).toHaveLength(35);
    expect(r2DraftDrift(derived, freshDraft())).toEqual([]);
    // The draft's primary set is the derived one, id for id.
    const recordedPrimary = tasksOf(freshDraft())
      .filter((t) => t.inPrimarySet === true)
      .map((t) => t.taskId);
    expect(recordedPrimary).toEqual(derived.primary);
  });

  describe("fails on a deliberately drifted record", () => {
    it("one changed hash", () => {
      const d = freshDraft();
      const t = tasksOf(d)[7] as Obj;
      t.taskFileSha256 = `0${(t.taskFileSha256 as string).slice(1)}`;
      expect(r2DraftDrift(derived, d)).toEqual([`HASH_DIFFERS ${t.taskId}`]);
    });

    it("one extra task", () => {
      const d = freshDraft();
      const extra = { ...(tasksOf(d)[0] as Obj), taskId: "00000000-0000-0000-0000-000000000000" };
      tasksOf(d).push(extra);
      expect(r2DraftDrift(derived, d)).toEqual(
        expect.arrayContaining([
          "TASK_NOT_DERIVED 00000000-0000-0000-0000-000000000000",
          "TASK_ORDER_DIFFERS",
        ]),
      );
    });

    it("one dropped task", () => {
      const d = freshDraft();
      const [gone] = tasksOf(d).splice(3, 1) as [Obj];
      expect(r2DraftDrift(derived, d)).toEqual(
        expect.arrayContaining([`TASK_NOT_RECORDED ${gone.taskId}`, "TASK_ORDER_DIFFERS"]),
      );
    });

    it("one dropped exclusion", () => {
      const d = freshDraft();
      const [gone] = exclusionsOf(d).splice(5, 1) as [Obj];
      expect(r2DraftDrift(derived, d)).toEqual(
        expect.arrayContaining([`EXCLUSION_NOT_RECORDED ${gone.taskId}`]),
      );
    });

    it("one changed exclusion reason, first reason or reason text", () => {
      const d = freshDraft();
      const e = exclusionsOf(d).find(
        (x) => x.firstReason === "NEEDS_SOCAT" && !("NEEDS_PROXY" in (x.reasons as Obj)),
      ) as Obj;
      (e.reasons as Obj).NEEDS_PROXY = "proxy: true";
      expect(r2DraftDrift(derived, d)).toContain(`REASONS_DIFFER ${e.taskId}`);
      const d2 = freshDraft();
      const e2 = exclusionsOf(d2)[0] as Obj;
      e2.firstReason = "NEEDS_LIVE_SITE";
      expect(r2DraftDrift(derived, d2)).toEqual([`FIRST_REASON_DIFFERS ${e2.taskId}`]);
      const d3 = freshDraft();
      const e3 = exclusionsOf(d3).find(
        (x) => x.taskId === "3e3fc409-bff3-4905-bf16-c968eee3f807",
      ) as Obj;
      (e3.reasons as Obj).NEEDS_LIVE_SITE = "host www.example.org; chrome in related_apps";
      expect(r2DraftDrift(derived, d3)).toEqual([
        `REASON_TEXT_DIFFERS ${e3.taskId} NEEDS_LIVE_SITE: hosts`,
      ]);
    });

    it("a primary task marked excluded, or an excluded task marked primary", () => {
      const d = freshDraft();
      const t = tasksOf(d).find((x) => x.inPrimarySet === true) as Obj;
      t.inPrimarySet = false;
      expect(r2DraftDrift(derived, d)).toEqual([`PRIMARY_MEMBERSHIP_DIFFERS ${t.taskId}`]);
    });

    it("a changed pin or count", () => {
      const d = freshDraft();
      (sel(d).upstream as Obj).commit = "0".repeat(40);
      (sel(d).primaryRule as Obj).count = 36;
      expect(r2DraftDrift(derived, d)).toEqual([
        "UPSTREAM_PIN_DIFFERS",
        "COUNT_DIFFERS primaryRule.count",
      ]);
    });
  });

  describe("one drift case per comparison and per reason-text clause, each with its exact code", () => {
    const id = (id8: string) => {
      const c = derived.candidates.find((x) => x.taskId.startsWith(id8));
      if (c === undefined) throw new Error(`no candidate ${id8}`);
      return c.taskId;
    };
    const task = (d: Obj, id8: string) => tasksOf(d).find((t) => t.taskId === id(id8)) as Obj;
    const excl = (d: Obj, id8: string) => exclusionsOf(d).find((e) => e.taskId === id(id8)) as Obj;
    const reasons = (d: Obj, id8: string) => excl(d, id8).reasons as Obj;
    const counts = (d: Obj) => (sel(d).exclusionRule as Obj).counts as Obj;
    const restate = (d: Obj, from: string, to: string) => {
      const s = counts(d).statement as string;
      if (!s.includes(from)) throw new Error(`statement lacks ${from}`);
      counts(d).statement = s.replace(from, to);
    };
    const text = (id8: string, r: string, what: string) =>
      `REASON_TEXT_DIFFERS ${id(id8)} ${r}: ${what}`;
    const stmt = (what: string) => `STATEMENT_DIFFERS exclusionRule.counts.statement: ${what}`;
    const ZERO = "00000000-0000-0000-0000-000000000000";

    const cases: [string, (d: Obj) => void, () => string[]][] = [
      // The pin.
      [
        "upstream.commit",
        (d) => ((sel(d).upstream as Obj).commit = "0".repeat(40)),
        () => ["UPSTREAM_PIN_DIFFERS"],
      ],
      [
        "upstream.repo",
        (d) => ((sel(d).upstream as Obj).repo = "https://github.com/x/OSWorld"),
        () => ["UPSTREAM_PIN_DIFFERS"],
      ],
      [
        "upstream array-wrapped",
        (d) => (sel(d).upstream = [sel(d).upstream]),
        () => ["UPSTREAM_PIN_DIFFERS"],
      ],
      ["upstream missing", (d) => delete sel(d).upstream, () => ["UPSTREAM_PIN_DIFFERS"]],
      ["upstream null", (d) => (sel(d).upstream = null), () => ["UPSTREAM_PIN_DIFFERS"]],
      // The task list.
      [
        "two tasks swapped",
        (d) => tasksOf(d).splice(0, 2, tasksOf(d)[1] as Obj, tasksOf(d)[0] as Obj),
        () => ["TASK_ORDER_DIFFERS"],
      ],
      [
        "a duplicated task",
        (d) => tasksOf(d).push({ ...(tasksOf(d)[0] as Obj) }),
        () => [`DUPLICATE_TASK ${id("00fa164e")}`, "TASK_ORDER_DIFFERS"],
      ],
      [
        "a task that is not an object",
        (d) => (tasksOf(d)[0] = "x" as unknown as Obj),
        () => ["MALFORMED_TASK", `TASK_NOT_RECORDED ${id("00fa164e")}`, "TASK_ORDER_DIFFERS"],
      ],
      [
        "taskFile",
        (d) => (task(d, "00fa164e").taskFile = "evaluation_examples/examples/multi_apps/x.json"),
        () => [`TASK_FILE_DIFFERS ${id("00fa164e")}`],
      ],
      [
        "relatedApps: one app dropped",
        (d) => (task(d, "00fa164e").relatedApps as string[]).pop(),
        () => [`RELATED_APPS_DIFFER ${id("00fa164e")}`],
      ],
      [
        "relatedApps: reordered",
        (d) => (task(d, "00fa164e").relatedApps as string[]).reverse(),
        () => [`RELATED_APPS_DIFFER ${id("00fa164e")}`],
      ],
      [
        "excluded: one reason dropped",
        (d) => (task(d, "0c825995").excluded as string[]).pop(),
        () => [`EXCLUDED_DIFFERS ${id("0c825995")}`],
      ],
      [
        "excluded: one reason added",
        (d) => (task(d, "2373b66a").excluded as string[]).push("NEEDS_PROXY"),
        () => [`EXCLUDED_DIFFERS ${id("2373b66a")}`],
      ],
      [
        "excluded: not an array",
        (d) => (task(d, "2373b66a").excluded = "NEEDS_LIVE_SITE"),
        () => [`EXCLUDED_DIFFERS ${id("2373b66a")}`],
      ],
      [
        "inFallbackSet: a fallback task marked out",
        (d) => (task(d, "51f5801c").inFallbackSet = false),
        () => [`FALLBACK_MEMBERSHIP_DIFFERS ${id("51f5801c")}`],
      ],
      [
        "inFallbackSet: another task marked in",
        (d) => (task(d, "5bc63fb9").inFallbackSet = true),
        () => [`FALLBACK_MEMBERSHIP_DIFFERS ${id("5bc63fb9")}`],
      ],
      // The exclusion list.
      [
        "an exclusion that is not an object",
        (d) => exclusionsOf(d).push("x" as unknown as Obj),
        () => ["MALFORMED_EXCLUSION"],
      ],
      [
        "an exclusion with array-wrapped reasons",
        (d) => (excl(d, "2373b66a").reasons = [reasons(d, "2373b66a")]),
        () => ["MALFORMED_EXCLUSION", `EXCLUSION_NOT_RECORDED ${id("2373b66a")}`],
      ],
      [
        "a duplicated exclusion",
        (d) => exclusionsOf(d).push({ ...(exclusionsOf(d)[0] as Obj) }),
        () => [`DUPLICATE_EXCLUSION ${id("0c825995")}`],
      ],
      [
        "an exclusion for a primary task",
        (d) =>
          exclusionsOf(d).push({
            taskId: id("00fa164e"),
            firstReason: "NEEDS_PROXY",
            reasons: { NEEDS_PROXY: "proxy: true" },
          }),
        () => [`EXCLUSION_NOT_DERIVED ${id("00fa164e")}`],
      ],
      [
        "an exclusion for a non-candidate",
        (d) =>
          exclusionsOf(d).push({
            taskId: ZERO,
            firstReason: "NEEDS_PROXY",
            reasons: { NEEDS_PROXY: "proxy: true" },
          }),
        () => [`EXCLUSION_NOT_A_CANDIDATE ${ZERO}`],
      ],
      [
        "an exclusion dropped",
        (d) => exclusionsOf(d).splice(exclusionsOf(d).indexOf(excl(d, "2373b66a")), 1),
        () => [`EXCLUSION_NOT_RECORDED ${id("2373b66a")}`],
      ],
      [
        "a reason dropped",
        (d) => delete reasons(d, "0c825995").NEEDS_LIVE_SITE,
        () => [`REASONS_DIFFER ${id("0c825995")}`],
      ],
      // Reason texts, one clause at a time.
      [
        "credential steps",
        (d) => (reasons(d, "0c825995").SETUP_NEEDS_CREDENTIALS = "config steps googledrive"),
        () => [text("0c825995", "SETUP_NEEDS_CREDENTIALS", "credential steps")],
      ],
      [
        "socat location",
        (d) => (reasons(d, "0c825995").NEEDS_SOCAT = "socat in config and postconfig"),
        () => [text("0c825995", "NEEDS_SOCAT", "socat location")],
      ],
      [
        "proxy",
        (d) => (reasons(d, "da52d699").NEEDS_PROXY = "proxy: false"),
        () => [text("da52d699", "NEEDS_PROXY", "proxy")],
      ],
      [
        "hosts: one host dropped",
        (d) =>
          (reasons(d, "22a4636f").NEEDS_LIVE_SITE =
            "hosts news.google.com, www.deepl.com; chrome in related_apps"),
        () => [text("22a4636f", "NEEDS_LIVE_SITE", "hosts")],
      ],
      [
        "hosts: one host added",
        (d) =>
          (reasons(d, "3e3fc409").NEEDS_LIVE_SITE =
            "hosts www.example.org, www.imdb.com; chrome in related_apps"),
        () => [text("3e3fc409", "NEEDS_LIVE_SITE", "hosts")],
      ],
      [
        "hosts: host clause on a task with none",
        (d) =>
          (reasons(d, "0c825995").NEEDS_LIVE_SITE = "host www.example.org; chrome in related_apps"),
        () => [text("0c825995", "NEEDS_LIVE_SITE", "hosts")],
      ],
      [
        "hosts: 'hosts' for one host",
        (d) =>
          (reasons(d, "3e3fc409").NEEDS_LIVE_SITE = "hosts www.imdb.com; chrome in related_apps"),
        () => [text("3e3fc409", "NEEDS_LIVE_SITE", "hosts")],
      ],
      [
        "host location: 'in the instruction' dropped",
        (d) => (reasons(d, "deec51c9").NEEDS_LIVE_SITE = "host arxiv.org; chrome in related_apps"),
        () => [text("deec51c9", "NEEDS_LIVE_SITE", "host location")],
      ],
      [
        "host location: 'in the instruction' added",
        (d) =>
          (reasons(d, "3e3fc409").NEEDS_LIVE_SITE =
            "host www.imdb.com in the instruction; chrome in related_apps"),
        () => [text("3e3fc409", "NEEDS_LIVE_SITE", "host location")],
      ],
      [
        "chrome: clause dropped",
        (d) => (reasons(d, "3e3fc409").NEEDS_LIVE_SITE = "host www.imdb.com"),
        () => [text("3e3fc409", "NEEDS_LIVE_SITE", "chrome")],
      ],
      [
        "chrome: clause added",
        (d) =>
          (reasons(d, "2373b66a").NEEDS_LIVE_SITE =
            "config runs apt-get update and apt-get install sysstat; chrome in related_apps"),
        () => [text("2373b66a", "NEEDS_LIVE_SITE", "chrome")],
      ],
      [
        "installs: clause on a task with none",
        (d) =>
          (reasons(d, "6f4073b8").NEEDS_LIVE_SITE =
            "chrome in related_apps; config runs apt-get install x"),
        () => [text("6f4073b8", "NEEDS_LIVE_SITE", "installs")],
      ],
      [
        "installs: an install command not stated",
        (d) => (reasons(d, "2373b66a").NEEDS_LIVE_SITE = "config runs apt-get update"),
        () => [text("2373b66a", "NEEDS_LIVE_SITE", "install apt-get install")],
      ],
      [
        "unreadable clause: an extra claim",
        (d) =>
          (reasons(d, "6f4073b8").NEEDS_LIVE_SITE =
            "chrome in related_apps; also socat in postconfig"),
        () => [text("6f4073b8", "NEEDS_LIVE_SITE", "unreadable clause")],
      ],
      [
        "unreadable clause: a negation",
        (d) => (reasons(d, "6f4073b8").NEEDS_LIVE_SITE = "chrome in related_apps; no proxy"),
        () => [text("6f4073b8", "NEEDS_LIVE_SITE", "unreadable clause")],
      ],
      // Counts.
      ...(
        [
          "candidates",
          "excluded",
          "primaryAfterExclusion",
          "fallbackBeforeExclusion",
          "fallbackAfterExclusion",
        ] as const
      ).map((k): [string, (d: Obj) => void, () => string[]] => [
        `exclusionRule.counts.${k}`,
        (d) => (counts(d)[k] = (counts(d)[k] as number) + 1),
        () => [`COUNT_DIFFERS exclusionRule.${k}`],
      ]),
      ...(["byFirstReason", "byAnyReason"] as const).flatMap((k) =>
        ["SETUP_NEEDS_CREDENTIALS", "NEEDS_SOCAT", "NEEDS_PROXY", "NEEDS_LIVE_SITE"].map(
          (r): [string, (d: Obj) => void, () => string[]] => [
            `exclusionRule.counts.${k}.${r}`,
            (d) => {
              const o = counts(d)[k] as Obj;
              o[r] = (o[r] as number) + 1;
            },
            () => [`COUNT_DIFFERS exclusionRule.${k}`],
          ],
        ),
      ),
      [
        "candidateRule.count",
        (d) => ((sel(d).candidateRule as Obj).count = 57),
        () => ["COUNT_DIFFERS candidateRule.count"],
      ],
      [
        "primaryRule.count",
        (d) => ((sel(d).primaryRule as Obj).count = 36),
        () => ["COUNT_DIFFERS primaryRule.count"],
      ],
      [
        "primaryRule.countBeforeExclusion",
        (d) => ((sel(d).primaryRule as Obj).countBeforeExclusion = 57),
        () => ["COUNT_DIFFERS primaryRule.countBeforeExclusion"],
      ],
      [
        "fallbackRule.count",
        (d) => ((sel(d).fallbackRule as Obj).count = 2),
        () => ["COUNT_DIFFERS fallbackRule.count"],
      ],
      [
        "fallbackRule.countBeforeExclusion",
        (d) => ((sel(d).fallbackRule as Obj).countBeforeExclusion = 4),
        () => ["COUNT_DIFFERS fallbackRule.countBeforeExclusion"],
      ],
      // The numbers counts.statement restates.
      [
        "statement: primary before",
        (d) => restate(d, "56 candidates before", "57 candidates before"),
        () => [stmt("primary before")],
      ],
      [
        "statement: primary after",
        (d) => restate(d, "35 after (", "36 after ("),
        () => [stmt("primary after")],
      ],
      [
        "statement: a first-reason count",
        (d) => restate(d, "-10 NEEDS_SOCAT", "-9 NEEDS_SOCAT"),
        () => [stmt("by first reason")],
      ],
      [
        "statement: a first reason dropped",
        (d) => restate(d, "-2 NEEDS_PROXY, ", ""),
        () => [stmt("by first reason")],
      ],
      [
        "statement: first reasons reordered",
        (d) => restate(d, "-10 NEEDS_SOCAT, -2 NEEDS_PROXY", "-2 NEEDS_PROXY, -10 NEEDS_SOCAT"),
        () => [stmt("by first reason")],
      ],
      [
        "statement: primary sentence unreadable",
        (d) => restate(d, "Primary: ", "Primary set: "),
        () => [stmt("primary sentence unreadable")],
      ],
      [
        "statement: fallback gives",
        (d) => restate(d, "gives 3 tasks", "gives 4 tasks"),
        () => [stmt("fallback gives")],
      ],
      [
        "statement: fallback removes",
        (d) => restate(d, "removes none of them", "removes 1 of them"),
        () => [stmt("fallback removes")],
      ],
      [
        "statement: fallback before",
        (d) => restate(d, "(3 before,", "(4 before,"),
        () => [stmt("fallback before")],
      ],
      [
        "statement: fallback after",
        (d) => restate(d, "3 after).", "2 after)."),
        () => [stmt("fallback after")],
      ],
      [
        "statement: fallback sentence unreadable",
        (d) => restate(d, "Fallback: the narrowed", "Fallback: a narrowed"),
        () => [stmt("fallback sentence unreadable")],
      ],
      [
        "statement: not a string",
        (d) => (counts(d).statement = [counts(d).statement]),
        () => [stmt("not a string")],
      ],
      [
        "statement: the round-1 verifier's repro",
        (d) => {
          counts(d).fallbackAfterExclusion = 2;
          restate(
            d,
            "35 after (-4 SETUP_NEEDS_CREDENTIALS, -10 NEEDS_SOCAT",
            "36 after (-4 SETUP_NEEDS_CREDENTIALS, -9 NEEDS_SOCAT",
          );
        },
        () => [
          "COUNT_DIFFERS exclusionRule.fallbackAfterExclusion",
          stmt("primary after"),
          stmt("by first reason"),
        ],
      ],
    ];

    it.each(cases)("%s", (_name, mutate, want) => {
      const d = freshDraft();
      mutate(d);
      expect(r2DraftDrift(derived, d)).toEqual(want());
    });

    it("a reason text that is not a string, in any shape, is drift with its own code", () => {
      for (const r of ["NEEDS_PROXY", "NEEDS_LIVE_SITE"])
        for (const bad of [
          ["the task sets no proxy"],
          ["proxy: true"],
          1,
          0,
          null,
          true,
          {},
          { text: "proxy: true" },
        ]) {
          const d = freshDraft();
          reasons(d, "da52d699")[r] = bad;
          expect(r2DraftDrift(derived, d), `${r} = ${JSON.stringify(bad)}`).toEqual([
            `REASON_TEXT_NOT_A_STRING ${id("da52d699")} ${r}`,
          ]);
        }
    });

    it("the draft's selection rules are worded as the importer implements them", () => {
      // Pinned so a rewording of any stated rule fails here and sends the reader to the importer.
      const s = sel(freshDraft());
      const ex = s.exclusionRule as Obj;
      const wording = JSON.stringify([
        (s.candidateRule as Obj).rule,
        ex.rule,
        ex.reasons,
        ex.precedence,
        (s.fallbackRule as Obj).rule,
      ]);
      expect(createHash("sha256").update(wording).digest("hex")).toBe(RULE_WORDING_SHA256);
    });
  });

  describe("the importer applies only the rules the draft states", () => {
    const LICENSE = OSWORLD_PIN.licenseFile;
    const run = (tasks: Obj[]) => {
      const files = new Map<string, string>([
        [LICENSE, ""],
        [
          "evaluation_examples/test_all.json",
          JSON.stringify({ multi_apps: tasks.map((t) => t.id) }),
        ],
      ]);
      for (const t of tasks)
        files.set(`evaluation_examples/examples/multi_apps/${t.id}.json`, JSON.stringify(t));
      const reader = {
        readFile: (rel: string) => {
          const f = files.get(rel);
          if (f === undefined) throw new Error(`missing ${rel}`);
          return new TextEncoder().encode(f);
        },
        listDir: () => [],
        exists: (rel: string) => files.has(rel),
      };
      const pin = {
        ...OSWORLD_PIN,
        licenseFile: LICENSE,
        licenseSha256: createHash("sha256").update("").digest("hex"),
      };
      return deriveR2TaskSet(reader, pin);
    };
    const cmd = (command: string) => ({ type: "command", parameters: { command } });
    const open = (path: string) => ({ type: "open", parameters: { path } });

    it("NEEDS_LIVE_SITE: an install from a live repository triggers it; an update alone does not", () => {
      const set = run([
        { id: "a-1", related_apps: ["calc"], config: [cmd("sudo apt-get update")] },
        { id: "a-2", related_apps: ["calc"], config: [cmd("sudo apt update")] },
        {
          id: "a-3",
          related_apps: ["calc"],
          config: [cmd("sudo apt-get update && sudo apt-get install -y x")],
        },
        { id: "a-4", related_apps: ["calc"], config: [cmd("sudo apt install x")] },
        { id: "a-5", related_apps: ["calc"], config: [cmd("pip install x")] },
        { id: "a-6", related_apps: ["calc"], config: [cmd("pip3 install x")] },
      ]);
      expect(Object.fromEntries(set.candidates.map((c) => [c.taskId, c.excluded]))).toEqual({
        "a-1": [],
        "a-2": [],
        "a-3": ["NEEDS_LIVE_SITE"],
        "a-4": ["NEEDS_LIVE_SITE"],
        "a-5": ["NEEDS_LIVE_SITE"],
        "a-6": ["NEEDS_LIVE_SITE"],
      });
      expect(set.primary).toEqual(["a-1", "a-2"]);
    });

    it("fallbackRule: each stated condition removes a task, and nothing else does", () => {
      const ok = {
        related_apps: ["libreoffice_calc", "Writer"],
        config: [open("/home/user/a.XLSX")],
      };
      const set = run([
        { ...ok, id: "f-ok" },
        { ...ok, id: "f-noconfig", config: [] },
        {
          ...ok,
          id: "f-download",
          config: [{ type: "download", parameters: {} }, open("/x/b.odp")],
        },
        { ...ok, id: "f-os", related_apps: ["libreoffice_calc", "os"] },
        { ...ok, id: "f-terminal", related_apps: ["calc", "terminal"] },
        {
          ...ok,
          id: "f-launch",
          config: [{ type: "launch", parameters: { command: ["libreoffice"] } }],
        },
        ...FALLBACK_PROGRAMS.map((prog) => ({
          ...ok,
          id: `f-cmd-${prog}`,
          config: [cmd(`${prog} /home/user`)],
        })),
        { ...ok, id: "f-json", config: [open("/home/user/a.json")] },
        { ...ok, id: "f-pdf", config: [open("/home/user/a.pdf")] },
        { ...ok, id: "f-nopath", config: [{ type: "open", parameters: {} }] },
        { ...ok, id: "f-noext", config: [open("/home/user/xlsx")] },
        { ...ok, id: "f-proxy", proxy: true },
      ]);
      expect(set.fallback).toEqual(["f-download", "f-noconfig", "f-ok", "f-proxy"]);
      // The fallback set after exclusion is the primary set restricted to it.
      expect(set.primary).not.toContain("f-proxy");
    });

    it("re-derives the draft's three fallback tasks at the pin", () => {
      expect(derived.fallback.map((x) => x.slice(0, 8))).toEqual([
        "51f5801c",
        "bc2b57f3",
        "eb303e01",
      ]);
      expect(derived.fallback.every((x) => derived.primary.includes(x))).toBe(true);
    });
  });

  describe("fails closed on missing, empty, malformed and array-wrapped inputs", () => {
    it("the draft record", () => {
      for (const bad of [undefined, null, {}, [], "x", 1, [freshDraft()]])
        expect(r2DraftDrift(derived, bad)).not.toEqual([]);
      const empty = freshDraft();
      sel(empty).tasks = [];
      expect(r2DraftDrift(derived, empty)).toContain("NO_TASKS");
      const wrapped = freshDraft();
      sel(wrapped).tasks = [tasksOf(wrapped)];
      expect(r2DraftDrift(derived, wrapped)).toContain("MALFORMED_TASK");
      const noExcl = freshDraft();
      delete (sel(noExcl).exclusionRule as Obj).exclusions;
      expect(r2DraftDrift(derived, noExcl)).toEqual(["NO_EXCLUSIONS"]);
    });

    it("the snapshot", () => {
      const raw = JSON.parse(gunzipSync(snapshotBytes).toString("utf8")) as Obj;
      for (const bad of [
        undefined,
        null,
        "",
        [],
        [raw],
        {},
        { ...raw, objects: {} },
        { ...raw, objects: [] },
      ])
        expect(() => parseGitSnapshot(bad)).toThrow(SnapshotError);
      expect(() => parseGitSnapshot({ ...raw, commit: "0ad41bee" })).toThrow(SnapshotError);
      expect(() => parseGitSnapshot({ ...raw, objects: { nothex: "" } })).toThrow(SnapshotError);
      const s = loadSnapshot();
      expect(() => gitSnapshotReader({ ...s, commit: "0".repeat(40) }, OSWORLD_PIN)).toThrow(
        /SNAPSHOT_WRONG_COMMIT/,
      );
      expect(() => gitSnapshotReader(s, { ...OSWORLD_PIN, repo: "https://example.org/x" })).toThrow(
        /SNAPSHOT_WRONG_REPO/,
      );
      expect(() => gitSnapshotReader(withObject(s, s.commit, undefined), OSWORLD_PIN)).toThrow(
        /OBJECT_MISSING/,
      );
    });

    it("a tampered, missing or truncated task file, or a tampered listing, never derives", () => {
      const s = loadSnapshot();
      const rel =
        "evaluation_examples/examples/multi_apps/2373b66a-092d-44cb-bfd7-82e86e7a3b4d.json";
      const { oid, bytes } = blobOf(s, rel);
      // Same id, changed bytes (e.g. the apt-get step removed, which would move it into primary).
      const edited = new TextEncoder().encode(
        new TextDecoder().decode(bytes).replace("apt-get install sysstat", "true"),
      );
      expect(() => derive(withObject(s, oid, edited))).toThrow(/OBJECT_HASH_MISMATCH/);
      expect(() => derive(withObject(s, oid, bytes.subarray(0, 10)))).toThrow(
        /OBJECT_HASH_MISMATCH/,
      );
      expect(() => derive(withObject(s, oid, undefined))).toThrow(/OBJECT_MISSING/);
      const listing = blobOf(s, "evaluation_examples/test_all.json");
      expect(() => derive(withObject(s, listing.oid, new TextEncoder().encode("{}")))).toThrow(
        SnapshotError,
      );
    });

    it("the importer's own inputs: listing, ids and task files", () => {
      const files = new Map<string, string>([
        ["LICENSE", ""],
        ["evaluation_examples/test_all.json", JSON.stringify({ multi_apps: ["a-1"] })],
      ]);
      const reader = {
        readFile: (rel: string) => {
          const f = files.get(rel);
          if (f === undefined) throw new Error(`missing ${rel}`);
          return new TextEncoder().encode(f);
        },
        listDir: () => [],
        exists: (rel: string) => files.has(rel),
      };
      const pin = {
        ...OSWORLD_PIN,
        licenseSha256: createHash("sha256").update("").digest("hex"),
      };
      expect(() => deriveR2TaskSet(reader, OSWORLD_PIN)).toThrow(/LICENSE_CHANGED/);
      expect(() => deriveR2TaskSet(reader, pin)).toThrow(/TASK_FILE_MISSING/);
      const task = "evaluation_examples/examples/multi_apps/a-1.json";
      for (const [listing, file, code] of [
        ["", "{}", /UNREADABLE_JSON/],
        ["[]", "{}", /TEST_ALL_NOT_AN_OBJECT/],
        [JSON.stringify([{ multi_apps: ["a-1"] }]), "{}", /TEST_ALL_NOT_AN_OBJECT/],
        ["{}", "{}", /DOMAIN_NOT_LISTED/],
        [JSON.stringify({ multi_apps: [] }), "{}", /DOMAIN_NOT_LISTED/],
        [JSON.stringify({ multi_apps: ["../x"] }), "{}", /BAD_TASK_ID/],
        [
          JSON.stringify({ multi_apps: ["a-1", "a-1"] }),
          JSON.stringify({ id: "a-1", related_apps: [] }),
          /DUPLICATE_TASK_ID/,
        ],
        [JSON.stringify({ multi_apps: ["a-1"] }), "", /UNREADABLE_JSON/],
        [JSON.stringify({ multi_apps: ["a-1"] }), "[]", /TASK_ID_MISMATCH/],
        [
          JSON.stringify({ multi_apps: ["a-1"] }),
          JSON.stringify([{ id: "a-1" }]),
          /TASK_ID_MISMATCH/,
        ],
        [
          JSON.stringify({ multi_apps: ["a-1"] }),
          JSON.stringify({ id: "a-2" }),
          /TASK_ID_MISMATCH/,
        ],
        [JSON.stringify({ multi_apps: ["a-1"] }), JSON.stringify({ id: "a-1" }), /NO_RELATED_APPS/],
      ] as [string, string, RegExp][]) {
        files.set("evaluation_examples/test_all.json", listing);
        files.set(task, file);
        expect(() => deriveR2TaskSet(reader, pin), `${listing} / ${file}`).toThrow(code);
      }
      // ImportError, not a crash, for every one of them.
      expect(() => deriveR2TaskSet(reader, pin)).toThrow(ImportError);
    });
  });
});
