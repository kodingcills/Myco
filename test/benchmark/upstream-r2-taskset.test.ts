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
 * by the draft's rules passes. Every expectation below comes from the draft's text or from
 * synthetic data written here, never from the importer's own constants. The free words the
 * importer cannot derive (the three parenthesised notes and the statement's round-1 tail) are
 * pinned here by exact text.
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
  countsStatementProblems,
  deriveR2TaskSet,
  R2_SNAPSHOT_PATH,
  type R2TaskSet,
  r2DraftDrift,
  reasonTextProblems,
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

/** The reasons in the draft's precedence order (exclusionRule.precedence). */
const REASONS = ["SETUP_NEEDS_CREDENTIALS", "NEEDS_SOCAT", "NEEDS_PROXY", "NEEDS_LIVE_SITE"];
/** fallbackRule's programs and open-file types, as the draft lists them (checked below). */
const DRAFT_FALLBACK_PROGRAMS = [
  "nautilus",
  "gnome-terminal",
  "google-chrome",
  "socat",
  "vlc",
  "code",
  "thunderbird",
  "gimp",
];
const DRAFT_OPEN_TYPES = [".xlsx", ".ods", ".docx", ".odt", ".pptx", ".odp"];
/** The only free words in the reason texts: one parenthesised note on each of three tasks. */
const NOTES: Record<string, string> = {
  "6f4073b8": "(look up the conferences' meeting cities)",
  "7ff48d5b": "(find addresses of check-in machines)",
  e1fc0df3: "(install the LanguageTool extension)",
};
/** The statement's round-1 history after its fallback sentence (out of item 4's scope). */
const STATEMENT_TAIL =
  "The round-1 fallback had 21 tasks: 17 drop because related_apps lists os or terminal and 1 (5bc63fb9) because its setup opens a .json file; 5 of those 21 had a non-HF host only in the source field, which this rule does not read.";
/**
 * fallbackRule.derivation around its "Remaining: id (hash), …." list (the list is compared with the
 * derived set by the importer). The head restates the round-1 rule's drops; the tail describes the
 * three current fallback tasks' setup steps, open types, download hosts and result getter. Neither
 * is derived: both are pinned here by exact text, as is fallbackRule.roundOneCount.
 */
const DERIVATION_HEAD =
  "Re-derived from upstream OSWorld at 0ad41bee: of the round-1 fallback's 21 tasks, 4 list terminal (2b9493d7, 3680a5ee, ee9a3c83, f7dfbef3), 13 list os (00fa164e, 02ce9a50, 1f18aa87, 2373b66a, 3a93cae4, 5df7b33a, 7e287123, 81c425f5, 869de13e, 881deb30, 8df7e444, b5062e3e, bb83cab4; 5df7b33a and b5062e3e also launch nautilus) and 5bc63fb9 opens a .json file the image maps to no application. ";
const DERIVATION_TAIL =
  "Each has only download and open setup steps, a .pptx or .xlsx open, huggingface.co downloads only, and a vm_file result getter.";
const ROUND_ONE_COUNT = 21;

/** The numbers exclusionRule.counts.statement restates. */
interface StatementNumbers {
  readonly before: number;
  readonly after: number;
  /** First-reason counts in precedence order. */
  readonly first: readonly number[];
  readonly gives: number;
  readonly removes: number;
  readonly fbBefore: number;
  readonly fbAfter: number;
}
const statementText = (n: StatementNumbers) =>
  `Primary: ${n.before} candidates before, ${n.after} after (${REASONS.map(
    (r, i) => [r, n.first[i] as number] as const,
  )
    .filter(([, c]) => c > 0)
    .map(([r, c]) => `-${c} ${r}`)
    .join(
      ", ",
    )}, by first reason). Fallback: the narrowed rule gives ${n.gives} tasks, and exclusion removes ${n.removes === 0 ? "none" : n.removes} of them (${n.fbBefore} before, ${n.fbAfter} after). ${STATEMENT_TAIL}`;
/** The numbers the draft states. */
const PIN_NUMBERS: StatementNumbers = {
  before: 56,
  after: 35,
  first: [4, 10, 2, 5],
  gives: 3,
  removes: 0,
  fbBefore: 3,
  fbAfter: 3,
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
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
const counts = (d: Obj) => (sel(d).exclusionRule as Obj).counts as Obj;

const id = (id8: string) => {
  const c = derived.candidates.find((x) => x.taskId.startsWith(id8));
  if (c === undefined) throw new Error(`no candidate ${id8}`);
  return c.taskId;
};
const task = (d: Obj, id8: string) => tasksOf(d).find((t) => t.taskId === id(id8)) as Obj;
const excl = (d: Obj, id8: string) => exclusionsOf(d).find((e) => e.taskId === id(id8)) as Obj;
const reasons = (d: Obj, id8: string) => excl(d, id8).reasons as Obj;
const text = (id8: string, r: string, what: string) =>
  `REASON_TEXT_DIFFERS ${id(id8)} ${r}: ${what}`;
const stmt = (what: string) => `STATEMENT_DIFFERS exclusionRule.counts.statement: ${what}`;
const ZERO = "00000000-0000-0000-0000-000000000000";

/** The free words, pinned by exact text: the three notes and the statement's tail. */
const pinnedTextDrift = (d: Obj): string[] => {
  const p: string[] = [];
  const rule = isObj(sel(d)) ? (sel(d).exclusionRule as unknown) : undefined;
  const list = isObj(rule) && Array.isArray(rule.exclusions) ? rule.exclusions : [];
  for (const e of list) {
    if (!isObj(e) || typeof e.taskId !== "string" || !isObj(e.reasons)) continue;
    const notes = Object.values(e.reasons).flatMap((t) =>
      typeof t === "string" ? (t.match(/\([^)]*\)/g) ?? []) : [],
    );
    const want = NOTES[e.taskId.slice(0, 8)];
    if (JSON.stringify(notes) !== JSON.stringify(want === undefined ? [] : [want]))
      p.push(`NOTE_DIFFERS ${e.taskId}`);
  }
  const s = isObj(rule) && isObj(rule.counts) ? rule.counts.statement : undefined;
  const m = typeof s === "string" ? /\. Fallback: [^.]*\(\d+ before, \d+ after\)\. /.exec(s) : null;
  if (m === null || (s as string).slice(m.index + m[0].length) !== STATEMENT_TAIL)
    p.push("STATEMENT_TAIL_DIFFERS");
  const fb = isObj(sel(d)) ? (sel(d).fallbackRule as unknown) : undefined;
  const dv = isObj(fb) ? fb.derivation : undefined;
  const head = `${DERIVATION_HEAD}Remaining: `;
  const tail = `. ${DERIVATION_TAIL}`;
  if (
    typeof dv !== "string" ||
    !dv.startsWith(head) ||
    !dv.endsWith(tail) ||
    dv.length < head.length + tail.length ||
    dv.slice(head.length, dv.length - tail.length).includes(".")
  )
    p.push("DERIVATION_TEXT_DIFFERS");
  if (!isObj(fb) || fb.roundOneCount !== ROUND_ONE_COUNT) p.push("ROUND_ONE_COUNT_DIFFERS");
  return p;
};
/** Everything that differs: the importer's comparison plus the pinned free words. */
const drift = (d: Obj, set: R2TaskSet = derived) => [
  ...r2DraftDrift(set, d),
  ...pinnedTextDrift(d),
];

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

type Case = [string, (d: Obj) => void, () => string[]];

/**
 * Every number the record states that the derived sets decide, each changed by -1 and by +1, with
 * the code it must give. `numbers` is what the record's statement states.
 */
const countCases = (numbers: StatementNumbers): Case[] => {
  const fields: [string, (d: Obj) => Obj, string, string][] = [
    ["candidateRule.count", (d) => sel(d).candidateRule as Obj, "count", "candidateRule.count"],
    ["primaryRule.count", (d) => sel(d).primaryRule as Obj, "count", "primaryRule.count"],
    [
      "primaryRule.countBeforeExclusion",
      (d) => sel(d).primaryRule as Obj,
      "countBeforeExclusion",
      "primaryRule.countBeforeExclusion",
    ],
    ["fallbackRule.count", (d) => sel(d).fallbackRule as Obj, "count", "fallbackRule.count"],
    [
      "fallbackRule.countBeforeExclusion",
      (d) => sel(d).fallbackRule as Obj,
      "countBeforeExclusion",
      "fallbackRule.countBeforeExclusion",
    ],
    ...[
      "candidates",
      "excluded",
      "primaryAfterExclusion",
      "fallbackBeforeExclusion",
      "fallbackAfterExclusion",
    ].map((k): [string, (d: Obj) => Obj, string, string] => [
      `exclusionRule.counts.${k}`,
      counts,
      k,
      `exclusionRule.${k}`,
    ]),
    ...["byFirstReason", "byAnyReason"].flatMap((k) =>
      REASONS.map((r): [string, (d: Obj) => Obj, string, string] => [
        `exclusionRule.counts.${k}.${r}`,
        (d) => counts(d)[k] as Obj,
        r,
        `exclusionRule.${k}`,
      ]),
    ),
  ];
  const statementFields: [string, (n: StatementNumbers, v: number) => StatementNumbers, number][] =
    [
      ["primary before", (n, v) => ({ ...n, before: v }), numbers.before],
      ["primary after", (n, v) => ({ ...n, after: v }), numbers.after],
      ...REASONS.map(
        (_r, i): [string, (n: StatementNumbers, v: number) => StatementNumbers, number] => [
          `by first reason`,
          (n, v) => ({ ...n, first: n.first.map((x, j) => (j === i ? v : x)) }),
          numbers.first[i] as number,
        ],
      ),
      ["fallback gives", (n, v) => ({ ...n, gives: v }), numbers.gives],
      ["fallback removes", (n, v) => ({ ...n, removes: v }), numbers.removes],
      ["fallback before", (n, v) => ({ ...n, fbBefore: v }), numbers.fbBefore],
      ["fallback after", (n, v) => ({ ...n, fbAfter: v }), numbers.fbAfter],
    ];
  // Free texts that restate a count once: [name, container, key, the words around the number].
  const restated: [string, (d: Obj) => Obj, string, (n: number) => string, number][] = [
    [
      "primaryRule.requires",
      (d) => sel(d).primaryRule as Obj,
      "requires",
      (n) => `these ${n} tasks'`,
      numbers.after,
    ],
    ["provenance", sel, "provenance", (n) => `The ${n} candidate ids `, numbers.before],
    [
      "disjointFromR1",
      sel,
      "disjointFromR1",
      (n) => `0 of the ${n} candidate ids `,
      numbers.before,
    ],
  ];
  const cases: Case[] = [];
  // A deleted, null or wrongly typed number is drift, never a pass.
  for (const [name, at, key, code] of fields)
    for (const [how, change] of [
      ["deleted", (o: Obj) => delete o[key]],
      ["null", (o: Obj) => (o[key] = null)],
      ["as a string", (o: Obj) => (o[key] = String(o[key]))],
      ["array-wrapped", (o: Obj) => (o[key] = [o[key]])],
    ] as const)
      cases.push([`${name} ${how}`, (d) => change(at(d)), () => [`COUNT_DIFFERS ${code}`]]);
  for (const [name, at, key, words, n] of restated) {
    const code = (c: string) => () => [`RESTATED_COUNT_${c} ${name}`];
    const swap = (to: string) => (d: Obj) => {
      const s = at(d)[key] as string;
      if (!s.includes(words(n))) throw new Error(`${name} lacks ${words(n)}`);
      at(d)[key] = s.replace(words(n), to);
    };
    cases.push(
      [`${name} deleted`, (d) => delete at(d)[key], code("UNREADABLE")],
      [`${name} not a string`, (d) => (at(d)[key] = [at(d)[key]]), code("UNREADABLE")],
      [`${name}: its count unreadable`, swap(words(n).replace(`${n}`, "many")), code("UNREADABLE")],
      [`${name}: its count stated twice`, swap(`${words(n)}${words(n)}`), code("UNREADABLE")],
    );
    for (const delta of [-1, 1])
      cases.push([
        `${name}: its count ${delta > 0 ? "+1" : "-1"}`,
        swap(words(n + delta)),
        code("DIFFERS"),
      ]);
  }
  for (const delta of [-1, 1]) {
    for (const [name, at, key, code] of fields)
      cases.push([
        `${name} ${delta > 0 ? "+1" : "-1"}`,
        (d) => {
          at(d)[key] = (at(d)[key] as number) + delta;
        },
        () => [`COUNT_DIFFERS ${code}`],
      ]);
    for (const [i, [what, set, v]] of statementFields.entries()) {
      if (v + delta < 0) continue;
      cases.push([
        `statement: ${what} (${i}) ${delta > 0 ? "+1" : "-1"}`,
        (d) => {
          counts(d).statement = statementText(set(numbers, v + delta));
        },
        () => [stmt(what)],
      ]);
    }
  }
  return cases;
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
    expect(drift(freshDraft())).toEqual([]);
    // The draft's primary set is the derived one, id for id.
    const recordedPrimary = tasksOf(freshDraft())
      .filter((t) => t.inPrimarySet === true)
      .map((t) => t.taskId);
    expect(recordedPrimary).toEqual(derived.primary);
  });

  it("the free words are exactly the pinned ones: the statement is its numbers plus the pinned tail", () => {
    expect(counts(freshDraft()).statement).toBe(statementText(PIN_NUMBERS));
    expect(pinnedTextDrift(freshDraft())).toEqual([]);
  });

  describe("fails on a deliberately drifted record", () => {
    it("one changed hash", () => {
      const d = freshDraft();
      const t = tasksOf(d)[7] as Obj;
      t.taskFileSha256 = `0${(t.taskFileSha256 as string).slice(1)}`;
      expect(drift(d)).toEqual([`HASH_DIFFERS ${t.taskId}`]);
    });

    it("one extra task", () => {
      const d = freshDraft();
      const extra = { ...(tasksOf(d)[0] as Obj), taskId: ZERO };
      tasksOf(d).push(extra);
      expect(drift(d)).toEqual(
        expect.arrayContaining([`TASK_NOT_DERIVED ${ZERO}`, "TASK_ORDER_DIFFERS"]),
      );
    });

    it("one dropped task", () => {
      const d = freshDraft();
      const [gone] = tasksOf(d).splice(3, 1) as [Obj];
      expect(drift(d)).toEqual(
        expect.arrayContaining([`TASK_NOT_RECORDED ${gone.taskId}`, "TASK_ORDER_DIFFERS"]),
      );
    });

    it("one dropped exclusion", () => {
      const d = freshDraft();
      const [gone] = exclusionsOf(d).splice(5, 1) as [Obj];
      expect(drift(d)).toEqual(expect.arrayContaining([`EXCLUSION_NOT_RECORDED ${gone.taskId}`]));
    });

    it("one changed exclusion reason, first reason or reason text", () => {
      const d = freshDraft();
      const e = exclusionsOf(d).find(
        (x) => x.firstReason === "NEEDS_SOCAT" && !("NEEDS_PROXY" in (x.reasons as Obj)),
      ) as Obj;
      (e.reasons as Obj).NEEDS_PROXY = "proxy: true";
      expect(drift(d)).toContain(`REASONS_DIFFER ${e.taskId}`);
      const d2 = freshDraft();
      const e2 = exclusionsOf(d2)[0] as Obj;
      e2.firstReason = "NEEDS_LIVE_SITE";
      expect(drift(d2)).toEqual([`FIRST_REASON_DIFFERS ${e2.taskId}`]);
      const d3 = freshDraft();
      const e3 = exclusionsOf(d3).find(
        (x) => x.taskId === "3e3fc409-bff3-4905-bf16-c968eee3f807",
      ) as Obj;
      (e3.reasons as Obj).NEEDS_LIVE_SITE = "host www.example.org; chrome in related_apps";
      expect(drift(d3)).toEqual([`REASON_TEXT_DIFFERS ${e3.taskId} NEEDS_LIVE_SITE: hosts`]);
    });

    it("a primary task marked excluded, or an excluded task marked primary", () => {
      const d = freshDraft();
      const t = tasksOf(d).find((x) => x.inPrimarySet === true) as Obj;
      t.inPrimarySet = false;
      expect(drift(d)).toEqual([`PRIMARY_MEMBERSHIP_DIFFERS ${t.taskId}`]);
      const d2 = freshDraft();
      const t2 = tasksOf(d2).find((x) => x.inPrimarySet === false) as Obj;
      t2.inPrimarySet = true;
      expect(drift(d2)).toEqual([`PRIMARY_MEMBERSHIP_DIFFERS ${t2.taskId}`]);
    });

    it("a changed pin or count", () => {
      const d = freshDraft();
      (sel(d).upstream as Obj).commit = "0".repeat(40);
      (sel(d).primaryRule as Obj).count = 36;
      expect(drift(d)).toEqual(["UPSTREAM_PIN_DIFFERS", "COUNT_DIFFERS primaryRule.count"]);
    });
  });

  describe("one drift case per comparison and per reason-text clause, each with its exact code", () => {
    const restate = (d: Obj, from: string, to: string) => {
      const s = counts(d).statement as string;
      if (!s.includes(from)) throw new Error(`statement lacks ${from}`);
      counts(d).statement = s.replace(from, to);
    };
    const derivation = (d: Obj, from: string, to: string) => {
      const fb = sel(d).fallbackRule as Obj;
      const s = fb.derivation as string;
      if (!s.includes(from)) throw new Error(`derivation lacks ${from}`);
      fb.derivation = s.replace(from, to);
    };
    const live = (id8: string, t: string) => (d: Obj) => {
      reasons(d, id8).NEEDS_LIVE_SITE = t;
    };
    const liveText =
      (id8: string, ...what: string[]) =>
      () =>
        what.map((w) => text(id8, "NEEDS_LIVE_SITE", w));

    const cases: Case[] = [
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
        "hash: only the last character differs",
        (d) => {
          const t = task(d, "00fa164e");
          const h = t.taskFileSha256 as string;
          t.taskFileSha256 = `${h.slice(0, -1)}${h.endsWith("0") ? "1" : "0"}`;
        },
        () => [`HASH_DIFFERS ${id("00fa164e")}`],
      ],
      [
        "hash: upper-case",
        (d) => {
          const t = task(d, "00fa164e");
          t.taskFileSha256 = (t.taskFileSha256 as string).toUpperCase();
        },
        () => [`HASH_DIFFERS ${id("00fa164e")}`],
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
        "inPrimarySet: an excluded task marked primary",
        (d) => (task(d, "2373b66a").inPrimarySet = true),
        () => [`PRIMARY_MEMBERSHIP_DIFFERS ${id("2373b66a")}`],
      ],
      [
        "inPrimarySet: a primary task marked out",
        (d) => (task(d, "00fa164e").inPrimarySet = false),
        () => [`PRIMARY_MEMBERSHIP_DIFFERS ${id("00fa164e")}`],
      ],
      [
        "inPrimarySet: not a boolean",
        (d) => (task(d, "00fa164e").inPrimarySet = "true"),
        () => [`PRIMARY_MEMBERSHIP_DIFFERS ${id("00fa164e")}`],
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
        "the exclusions list in another order (the draft states no order)",
        (d) => exclusionsOf(d).reverse(),
        () => [],
      ],
      [
        "a task's excluded list in another order (compared as a set)",
        (d) => (task(d, "22a4636f").excluded as string[]).reverse(),
        () => [],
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
        "credential steps: trailing words",
        (d) =>
          (reasons(d, "0c825995").SETUP_NEEDS_CREDENTIALS =
            "config steps googledrive, login and more"),
        () => [text("0c825995", "SETUP_NEEDS_CREDENTIALS", "credential steps")],
      ],
      [
        "credential steps: leading words",
        (d) =>
          (reasons(d, "0c825995").SETUP_NEEDS_CREDENTIALS = "no config steps googledrive, login"),
        () => [text("0c825995", "SETUP_NEEDS_CREDENTIALS", "credential steps")],
      ],
      [
        "socat location",
        (d) => (reasons(d, "0c825995").NEEDS_SOCAT = "socat in config and postconfig"),
        () => [text("0c825995", "NEEDS_SOCAT", "socat location")],
      ],
      [
        "socat location: trailing words",
        (d) => (reasons(d, "0c825995").NEEDS_SOCAT = "socat in config only"),
        () => [text("0c825995", "NEEDS_SOCAT", "socat location")],
      ],
      [
        "proxy",
        (d) => (reasons(d, "da52d699").NEEDS_PROXY = "proxy: false"),
        () => [text("da52d699", "NEEDS_PROXY", "proxy")],
      ],
      [
        "proxy: trailing words",
        (d) => (reasons(d, "da52d699").NEEDS_PROXY = "proxy: true (not really)"),
        () => [text("da52d699", "NEEDS_PROXY", "proxy"), `NOTE_DIFFERS ${id("da52d699")}`],
      ],
      [
        "proxy: trailing words, no note",
        (d) => (reasons(d, "da52d699").NEEDS_PROXY = "proxy: true, sometimes"),
        () => [text("da52d699", "NEEDS_PROXY", "proxy")],
      ],
      [
        "proxy: leading words",
        (d) => (reasons(d, "da52d699").NEEDS_PROXY = "no proxy: true"),
        () => [text("da52d699", "NEEDS_PROXY", "proxy")],
      ],
      [
        "hosts: one host dropped",
        live("22a4636f", "hosts news.google.com, www.deepl.com; chrome in related_apps"),
        liveText("22a4636f", "hosts"),
      ],
      [
        "hosts: one host added",
        live("3e3fc409", "hosts www.example.org, www.imdb.com; chrome in related_apps"),
        liveText("3e3fc409", "hosts"),
      ],
      [
        "hosts: host clause on a task with none",
        live("0c825995", "host www.example.org; chrome in related_apps"),
        liveText("0c825995", "hosts"),
      ],
      [
        "hosts: listed out of order",
        live("22a4636f", "hosts x.com, www.deepl.com, news.google.com; chrome in related_apps"),
        liveText("22a4636f", "hosts"),
      ],
      [
        "hosts: 'hosts' for one host",
        live("3e3fc409", "hosts www.imdb.com; chrome in related_apps"),
        liveText("3e3fc409", "hosts"),
      ],
      [
        "hosts: 'host' for several hosts",
        live("22a4636f", "host news.google.com, www.deepl.com, x.com; chrome in related_apps"),
        liveText("22a4636f", "hosts"),
      ],
      [
        "hosts: a second host clause, different",
        live("3e3fc409", "host www.example.org; host www.imdb.com; chrome in related_apps"),
        liveText("3e3fc409", "unreadable clause", "hosts"),
      ],
      [
        "hosts: a second host clause, the same",
        live("3e3fc409", "host www.imdb.com; host www.imdb.com; chrome in related_apps"),
        liveText("3e3fc409", "unreadable clause"),
      ],
      [
        "host location: 'in the instruction' dropped",
        live("deec51c9", "host arxiv.org; chrome in related_apps"),
        liveText("deec51c9", "host location"),
      ],
      [
        "host location: 'in the instruction' added",
        live("3e3fc409", "host www.imdb.com in the instruction; chrome in related_apps"),
        liveText("3e3fc409", "host location"),
      ],
      [
        "chrome: clause dropped",
        live("3e3fc409", "host www.imdb.com"),
        liveText("3e3fc409", "chrome"),
      ],
      [
        "chrome: clause added",
        live(
          "2373b66a",
          "config runs apt-get update and apt-get install sysstat; chrome in related_apps",
        ),
        liveText("2373b66a", "chrome"),
      ],
      [
        "chrome: clause repeated",
        live("3e3fc409", "host www.imdb.com; chrome in related_apps; chrome in related_apps"),
        liveText("3e3fc409", "unreadable clause"),
      ],
      // config runs: parts joined by " and ", installs equal both ways.
      [
        "installs: clause on a task with none",
        live("68a25bd4", "chrome in related_apps; config runs apt-get install x"),
        liveText("68a25bd4", "installs"),
      ],
      [
        "installs: an install command not stated",
        live("2373b66a", "config runs apt-get update"),
        liveText("2373b66a", "installs"),
      ],
      [
        "installs: a negation (round-2 repro)",
        live("2373b66a", "config runs no apt-get install"),
        liveText("2373b66a", "unreadable clause", "installs"),
      ],
      [
        "installs: an extra install (round-2 repro)",
        live("2373b66a", "config runs apt-get install sysstat and pip install torch"),
        liveText("2373b66a", "installs"),
      ],
      [
        "installs: a wrong package (round-2 repro)",
        live("2373b66a", "config runs apt-get install chromium"),
        liveText("2373b66a", "installs"),
      ],
      [
        "installs: extra trailing claims (round-2 repro)",
        live(
          "2373b66a",
          "config runs apt-get update and apt-get install sysstat, also socat in postconfig and proxy: true",
        ),
        liveText("2373b66a", "unreadable clause", "installs"),
      ],
      [
        "installs: the install stated twice",
        live(
          "2373b66a",
          "config runs apt-get update and apt-get install sysstat and apt-get install sysstat",
        ),
        liveText("2373b66a", "installs"),
      ],
      [
        "installs: another program word",
        live("2373b66a", "config runs apt-get update and apt install sysstat"),
        liveText("2373b66a", "installs"),
      ],
      [
        "installs: a second config runs clause",
        live("2373b66a", "config runs apt-get update; config runs apt-get install sysstat"),
        liveText("2373b66a", "unreadable clause", "installs"),
      ],
      [
        "updates: an update the config does not run",
        live("2373b66a", "config runs apt update and apt-get install sysstat"),
        liveText("2373b66a", "updates"),
      ],
      [
        "unreadable clause: an extra claim",
        live("68a25bd4", "chrome in related_apps; also socat in postconfig"),
        liveText("68a25bd4", "unreadable clause"),
      ],
      [
        "unreadable clause: a negation",
        live("68a25bd4", "chrome in related_apps; no proxy"),
        liveText("68a25bd4", "unreadable clause"),
      ],
      // The notes: free words, pinned by exact text.
      [
        "notes: two notes",
        live("6f4073b8", "chrome in related_apps (look up the conferences' meeting cities) (b)"),
        () => [
          ...liveText("6f4073b8", "unreadable clause", "chrome")(),
          `NOTE_DIFFERS ${id("6f4073b8")}`,
        ],
      ],
      [
        "notes: a note that makes claims",
        live("6f4073b8", "chrome in related_apps (not chrome; socat in postconfig; proxy: true)"),
        () => [`NOTE_DIFFERS ${id("6f4073b8")}`],
      ],
      [
        "notes: a note dropped",
        live("7ff48d5b", "chrome in related_apps"),
        () => [`NOTE_DIFFERS ${id("7ff48d5b")}`],
      ],
      [
        "notes: a note added",
        live("68a25bd4", "chrome in related_apps (look it up)"),
        () => [`NOTE_DIFFERS ${id("68a25bd4")}`],
      ],
      [
        "notes: a note not at the end",
        live("e1fc0df3", "chrome in related_apps (install the LanguageTool extension); no proxy"),
        () => [...liveText("e1fc0df3", "unreadable clause", "chrome")()],
      ],
      // Structure of counts.statement (each of its numbers is held both ways below).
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
        "statement: a zero-count reason listed",
        (d) => restate(d, "-5 NEEDS_LIVE_SITE, by", "-5 NEEDS_LIVE_SITE, -0 NEEDS_PROXY, by"),
        () => [stmt("by first reason")],
      ],
      [
        "statement: primary sentence unreadable",
        (d) => restate(d, "Primary: ", "Primary set: "),
        () => [stmt("primary sentence unreadable")],
      ],
      [
        "statement: words before the primary sentence",
        (d) => restate(d, "Primary: ", "Note. Primary: "),
        () => [stmt("primary sentence unreadable")],
      ],
      [
        "statement: a sentence between the primary and fallback sentences",
        (d) => restate(d, "by first reason). Fallback", "by first reason). See below. Fallback"),
        () => [stmt("fallback sentence unreadable")],
      ],
      [
        "statement: fallback sentence unreadable",
        (d) => restate(d, "Fallback: the narrowed", "Fallback: a narrowed"),
        () => [stmt("fallback sentence unreadable")],
      ],
      [
        "statement: not a string",
        (d) => (counts(d).statement = [counts(d).statement]),
        () => [stmt("not a string"), "STATEMENT_TAIL_DIFFERS"],
      ],
      [
        "statement: tail changed",
        (d) => restate(d, "had 21 tasks", "had 20 tasks"),
        () => ["STATEMENT_TAIL_DIFFERS"],
      ],
      [
        "statement: a contradicting fallback sentence in the tail",
        (d) =>
          restate(
            d,
            "The round-1",
            "Fallback: the narrowed rule gives 9 tasks, and exclusion removes none of them (9 before, 9 after). The round-1",
          ),
        () => ["STATEMENT_TAIL_DIFFERS"],
      ],
      [
        "statement: a contradicting primary count appended",
        (d) => restate(d, "does not read.", "does not read. Primary after exclusion: 30 tasks."),
        () => ["STATEMENT_TAIL_DIFFERS"],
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
      // fallbackRule.derivation's three id (hash) pairs.
      [
        "derivation: a hash changed (round-2 repro)",
        (d) => derivation(d, "1edf2e97", "00000000"),
        () => ["FALLBACK_DERIVATION_DIFFERS fallbackRule.derivation"],
      ],
      [
        "derivation: only a hash's last character changed",
        (d) =>
          derivation(d, "a79ca3e072bf8db4240daea2c6560ae63", "a79ca3e072bf8db4240daea2c6560ae64"),
        () => ["FALLBACK_DERIVATION_DIFFERS fallbackRule.derivation"],
      ],
      [
        "derivation: an id changed",
        (d) => derivation(d, "Remaining: 51f5801c", "Remaining: 51f5801d"),
        () => ["FALLBACK_DERIVATION_DIFFERS fallbackRule.derivation"],
      ],
      [
        "derivation: two pairs swapped",
        (d) =>
          derivation(
            d,
            "bc2b57f3 (f899e89893ad060587a0824191d404a11d7cefee91d0e875b455d3ae4e3499b3), eb303e01 (d5a85d2e1c9fb50581ab56f434b48ea8db9ec9e416004cda8dad938262c5c833)",
            "eb303e01 (d5a85d2e1c9fb50581ab56f434b48ea8db9ec9e416004cda8dad938262c5c833), bc2b57f3 (f899e89893ad060587a0824191d404a11d7cefee91d0e875b455d3ae4e3499b3)",
          ),
        () => ["FALLBACK_DERIVATION_DIFFERS fallbackRule.derivation"],
      ],
      [
        "derivation: a pair dropped",
        (d) =>
          derivation(
            d,
            ", eb303e01 (d5a85d2e1c9fb50581ab56f434b48ea8db9ec9e416004cda8dad938262c5c833)",
            "",
          ),
        () => ["FALLBACK_DERIVATION_DIFFERS fallbackRule.derivation"],
      ],
      [
        "derivation: a pair added",
        (d) =>
          derivation(
            d,
            "d938262c5c833).",
            "d938262c5c833), 5bc63fb9 (ee3f35a58f218a9d14552ee168348a463c8f55cef01ac8ccdc51981543bcae23).",
          ),
        () => ["FALLBACK_DERIVATION_DIFFERS fallbackRule.derivation"],
      ],
      [
        "derivation: a pair unreadable",
        (d) => derivation(d, "bc2b57f3 (f899", "bc2b57f3 (sha f899"),
        () => ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation"],
      ],
      [
        "derivation: no Remaining list",
        (d) => derivation(d, "Remaining: ", "Kept: "),
        () => ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation", "DERIVATION_TEXT_DIFFERS"],
      ],
      [
        "derivation: not a string",
        (d) => ((sel(d).fallbackRule as Obj).derivation = ["x"]),
        () => ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation", "DERIVATION_TEXT_DIFFERS"],
      ],
      // A field deleted, one case per per-task and per-exclusion comparison (B12).
      [
        "taskFileSha256 deleted",
        (d) => delete task(d, "00fa164e").taskFileSha256,
        () => [`HASH_DIFFERS ${id("00fa164e")}`],
      ],
      [
        "taskFile deleted",
        (d) => delete task(d, "00fa164e").taskFile,
        () => [`TASK_FILE_DIFFERS ${id("00fa164e")}`],
      ],
      [
        "relatedApps deleted",
        (d) => delete task(d, "00fa164e").relatedApps,
        () => [`RELATED_APPS_DIFFER ${id("00fa164e")}`],
      ],
      [
        "excluded deleted",
        (d) => delete task(d, "00fa164e").excluded,
        () => [`EXCLUDED_DIFFERS ${id("00fa164e")}`],
      ],
      [
        "inPrimarySet deleted (primary task)",
        (d) => delete task(d, "00fa164e").inPrimarySet,
        () => [`PRIMARY_MEMBERSHIP_DIFFERS ${id("00fa164e")}`],
      ],
      [
        "inPrimarySet deleted (excluded task)",
        (d) => delete task(d, "2373b66a").inPrimarySet,
        () => [`PRIMARY_MEMBERSHIP_DIFFERS ${id("2373b66a")}`],
      ],
      [
        "inFallbackSet deleted (fallback task)",
        (d) => delete task(d, "51f5801c").inFallbackSet,
        () => [`FALLBACK_MEMBERSHIP_DIFFERS ${id("51f5801c")}`],
      ],
      [
        "inFallbackSet deleted (other task)",
        (d) => delete task(d, "00fa164e").inFallbackSet,
        () => [`FALLBACK_MEMBERSHIP_DIFFERS ${id("00fa164e")}`],
      ],
      [
        "inFallbackSet: not a boolean",
        (d) => (task(d, "51f5801c").inFallbackSet = "true"),
        () => [`FALLBACK_MEMBERSHIP_DIFFERS ${id("51f5801c")}`],
      ],
      [
        "a task's taskId deleted",
        (d) => delete task(d, "00fa164e").taskId,
        () => ["MALFORMED_TASK", `TASK_NOT_RECORDED ${id("00fa164e")}`, "TASK_ORDER_DIFFERS"],
      ],
      [
        "a task's taskId not a string",
        (d) => (task(d, "00fa164e").taskId = 7),
        () => ["MALFORMED_TASK", `TASK_NOT_RECORDED ${id("00fa164e")}`, "TASK_ORDER_DIFFERS"],
      ],
      [
        "firstReason deleted",
        (d) => delete excl(d, "0c825995").firstReason,
        () => [`FIRST_REASON_DIFFERS ${id("0c825995")}`],
      ],
      [
        "firstReason changed where it is NEEDS_LIVE_SITE",
        (d) => (excl(d, "2373b66a").firstReason = "NEEDS_PROXY"),
        () => [`FIRST_REASON_DIFFERS ${id("2373b66a")}`],
      ],
      [
        "firstReason changed where it is NEEDS_PROXY",
        (d) => (excl(d, "da52d699").firstReason = "NEEDS_LIVE_SITE"),
        () => [`FIRST_REASON_DIFFERS ${id("da52d699")}`],
      ],
      [
        "an exclusion's reasons deleted",
        (d) => delete excl(d, "2373b66a").reasons,
        () => ["MALFORMED_EXCLUSION", `EXCLUSION_NOT_RECORDED ${id("2373b66a")}`],
      ],
      [
        "an exclusion's taskId deleted",
        (d) => delete excl(d, "2373b66a").taskId,
        () => ["MALFORMED_EXCLUSION", `EXCLUSION_NOT_RECORDED ${id("2373b66a")}`],
      ],
      [
        "an exclusion's taskId not a string",
        (d) => (excl(d, "2373b66a").taskId = 7),
        () => ["MALFORMED_EXCLUSION", `EXCLUSION_NOT_RECORDED ${id("2373b66a")}`],
      ],
      [
        "upstream.commit deleted",
        (d) => delete (sel(d).upstream as Obj).commit,
        () => ["UPSTREAM_PIN_DIFFERS"],
      ],
      [
        "upstream.repo deleted",
        (d) => delete (sel(d).upstream as Obj).repo,
        () => ["UPSTREAM_PIN_DIFFERS"],
      ],
      [
        "upstream.commit: a prefix of the pin",
        (d) => ((sel(d).upstream as Obj).commit = "0ad41bee"),
        () => ["UPSTREAM_PIN_DIFFERS"],
      ],
      // The by-reason count objects as wholes (their entries are held one by one below).
      ...(["byFirstReason", "byAnyReason"] as const).flatMap((k): Case[] => [
        [
          `exclusionRule.counts.${k} deleted`,
          (d) => delete counts(d)[k],
          () => [`COUNT_DIFFERS exclusionRule.${k}`],
        ],
        [
          `exclusionRule.counts.${k} array-wrapped`,
          (d) => (counts(d)[k] = [counts(d)[k]]),
          () => [`COUNT_DIFFERS exclusionRule.${k}`],
        ],
        [
          `exclusionRule.counts.${k}: an extra reason key`,
          (d) => ((counts(d)[k] as Obj).NEEDS_GPU = 0),
          () => [`COUNT_DIFFERS exclusionRule.${k}`],
        ],
        [
          `exclusionRule.counts.${k}: keys in another order (the draft states no order)`,
          (d) => {
            const o = counts(d)[k] as Obj;
            counts(d)[k] = Object.fromEntries(Object.entries(o).reverse());
          },
          () => [],
        ],
      ]),
      [
        "exclusionRule.counts deleted",
        (d) => delete (sel(d).exclusionRule as Obj).counts,
        () => [
          ...[
            "candidates",
            "excluded",
            "primaryAfterExclusion",
            "byFirstReason",
            "byAnyReason",
            "fallbackBeforeExclusion",
            "fallbackAfterExclusion",
          ].map((k) => `COUNT_DIFFERS exclusionRule.${k}`),
          stmt("not a string"),
          "STATEMENT_TAIL_DIFFERS",
        ],
      ],
      [
        "candidateRule deleted",
        (d) => delete sel(d).candidateRule,
        () => ["COUNT_DIFFERS candidateRule.count"],
      ],
      [
        "primaryRule deleted",
        (d) => delete sel(d).primaryRule,
        () => [
          "COUNT_DIFFERS primaryRule.count",
          "COUNT_DIFFERS primaryRule.countBeforeExclusion",
          "RESTATED_COUNT_UNREADABLE primaryRule.requires",
        ],
      ],
      [
        "fallbackRule deleted",
        (d) => delete sel(d).fallbackRule,
        () => [
          "COUNT_DIFFERS fallbackRule.count",
          "COUNT_DIFFERS fallbackRule.countBeforeExclusion",
          "FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation",
          "DERIVATION_TEXT_DIFFERS",
          "ROUND_ONE_COUNT_DIFFERS",
        ],
      ],
      [
        "statement deleted",
        (d) => delete counts(d).statement,
        () => [stmt("not a string"), "STATEMENT_TAIL_DIFFERS"],
      ],
      [
        "statement: no space after the primary sentence",
        (d) => restate(d, "by first reason). Fallback", "by first reason).Fallback"),
        () => [
          stmt("primary sentence unreadable"),
          stmt("fallback sentence unreadable"),
          "STATEMENT_TAIL_DIFFERS",
        ],
      ],
      [
        "statement: removes 0, where the record writes none",
        (d) => restate(d, "removes none", "removes 0"),
        () => [stmt("fallback sentence unreadable")],
      ],
      // Updates: a stated update must be one the config runs, whatever else is stated (B12).
      [
        "updates: two stated updates, the first not run (round-3 repro)",
        live("2373b66a", "config runs apt update and apt-get update and apt-get install sysstat"),
        liveText("2373b66a", "updates"),
      ],
      [
        "updates: two stated updates, the second not run",
        live("2373b66a", "config runs apt-get update and apt update and apt-get install sysstat"),
        liveText("2373b66a", "updates"),
      ],
      // fallbackRule.derivation: its pairs' format (read by the importer) and the rest (pinned).
      [
        "derivation: Remaining not at a sentence start",
        (d) => derivation(d, "application. Remaining: ", "application. See Remaining: "),
        () => ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation", "DERIVATION_TEXT_DIFFERS"],
      ],
      [
        "derivation: the first pair's taskFileSha256 label dropped",
        (d) => derivation(d, "51f5801c (taskFileSha256 ", "51f5801c ("),
        () => ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation"],
      ],
      [
        "derivation: a taskFileSha256 label on a later pair",
        (d) => derivation(d, "bc2b57f3 (", "bc2b57f3 (taskFileSha256 "),
        () => ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation"],
      ],
      [
        "derivation: its last sentence changed (round-3 repro)",
        (d) => derivation(d, "a vm_file result getter", "a cloud_file result getter"),
        () => ["DERIVATION_TEXT_DIFFERS"],
      ],
      [
        "derivation: its last sentence changed, same length",
        (d) => derivation(d, "a vm_file result getter", "a vm_path result getter"),
        () => ["DERIVATION_TEXT_DIFFERS"],
      ],
      [
        "derivation: its round-1 part changed",
        (d) => derivation(d, "4 list terminal", "3 list terminal"),
        () => ["DERIVATION_TEXT_DIFFERS"],
      ],
      [
        "derivation: a sentence added after the pairs",
        (d) => derivation(d, "c833). Each", "c833). All pass. Each"),
        () => ["DERIVATION_TEXT_DIFFERS"],
      ],
      [
        "derivation deleted",
        (d) => delete (sel(d).fallbackRule as Obj).derivation,
        () => ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation", "DERIVATION_TEXT_DIFFERS"],
      ],
      [
        "fallbackRule.roundOneCount changed",
        (d) => ((sel(d).fallbackRule as Obj).roundOneCount = 99),
        () => ["ROUND_ONE_COUNT_DIFFERS"],
      ],
      [
        "fallbackRule.roundOneCount deleted",
        (d) => delete (sel(d).fallbackRule as Obj).roundOneCount,
        () => ["ROUND_ONE_COUNT_DIFFERS"],
      ],
      // Every number, both ways.
      ...countCases(PIN_NUMBERS),
    ];

    it.each(cases)("%s", (_name, mutate, want) => {
      const d = freshDraft();
      mutate(d);
      expect(drift(d)).toEqual(want());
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

    it("the statement lists only the reasons with a non-zero first-reason count", () => {
      // No reason has a zero first-reason count at the pin, so this is checked on its own.
      const want = {
        candidates: 56,
        primaryAfterExclusion: 39,
        byFirstReason: {
          SETUP_NEEDS_CREDENTIALS: 4,
          NEEDS_SOCAT: 10,
          NEEDS_PROXY: 0,
          NEEDS_LIVE_SITE: 3,
        },
        fallbackBeforeExclusion: 3,
        fallbackAfterExclusion: 3,
      };
      const n = { ...PIN_NUMBERS, after: 39, first: [4, 10, 0, 3] };
      expect(countsStatementProblems(statementText(n), want)).toEqual([]);
      const listed = statementText(n).replace(
        "-10 NEEDS_SOCAT, -3",
        "-10 NEEDS_SOCAT, -0 NEEDS_PROXY, -3",
      );
      expect(countsStatementProblems(listed, want)).toEqual(["by first reason"]);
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
      // This test's own lists are the draft's.
      const fb = (s.fallbackRule as Obj).rule as string;
      const last = DRAFT_FALLBACK_PROGRAMS.at(-1);
      expect(fb).toContain(
        `no command naming ${DRAFT_FALLBACK_PROGRAMS.slice(0, -1).join(", ")} or ${last})`,
      );
      expect(fb).toContain(`(${DRAFT_OPEN_TYPES.join(", ")})`);
      expect(ex.precedence).toContain(`in the order ${REASONS.join(", ")};`);
    });
  });

  describe("exclusion removes a fallback task (a synthetic derived set: 51f5801c also sets proxy)", () => {
    // The pin's fallback set loses nothing to exclusion, so before and after are both 3 there.
    // Here 51f5801c is NEEDS_PROXY: the fallback set is 3 before exclusion and 2 after.
    const FB = id("51f5801c");
    const set: R2TaskSet = {
      ...derived,
      candidates: derived.candidates.map((c) =>
        c.taskId === FB
          ? { ...c, excluded: ["NEEDS_PROXY"], evidence: { ...c.evidence, proxy: true } }
          : c,
      ),
      primary: derived.primary.filter((x) => x !== FB),
    };
    const NUMBERS: StatementNumbers = {
      before: 56,
      after: 34,
      first: [4, 10, 3, 5],
      gives: 3,
      removes: 1,
      fbBefore: 3,
      fbAfter: 2,
    };
    /** The record that matches `set`, written out by hand. */
    const record = () => {
      const d = freshDraft();
      Object.assign(task(d, "51f5801c"), {
        excluded: ["NEEDS_PROXY"],
        inPrimarySet: false,
        inFallbackSet: false,
      });
      exclusionsOf(d).push({
        taskId: FB,
        firstReason: "NEEDS_PROXY",
        reasons: { NEEDS_PROXY: "proxy: true" },
      });
      const c = counts(d);
      Object.assign(c, { excluded: 22, primaryAfterExclusion: 34, fallbackAfterExclusion: 2 });
      (c.byFirstReason as Obj).NEEDS_PROXY = 3;
      (c.byAnyReason as Obj).NEEDS_PROXY = 13;
      c.statement = statementText(NUMBERS);
      const prim = sel(d).primaryRule as Obj;
      prim.count = 34;
      prim.requires = (prim.requires as string).replace("these 35 tasks'", "these 34 tasks'");
      (sel(d).fallbackRule as Obj).count = 2;
      return d;
    };

    it("the matching record has no drift; the pin's record drifts in every after-exclusion number", () => {
      expect(drift(record(), set)).toEqual([]);
      expect(drift(freshDraft(), set)).toEqual([
        `EXCLUDED_DIFFERS ${FB}`,
        `PRIMARY_MEMBERSHIP_DIFFERS ${FB}`,
        `FALLBACK_MEMBERSHIP_DIFFERS ${FB}`,
        `EXCLUSION_NOT_RECORDED ${FB}`,
        "COUNT_DIFFERS exclusionRule.excluded",
        "COUNT_DIFFERS exclusionRule.primaryAfterExclusion",
        "COUNT_DIFFERS exclusionRule.byFirstReason",
        "COUNT_DIFFERS exclusionRule.byAnyReason",
        "COUNT_DIFFERS exclusionRule.fallbackAfterExclusion",
        stmt("primary after"),
        stmt("by first reason"),
        stmt("fallback removes"),
        stmt("fallback after"),
        "COUNT_DIFFERS primaryRule.count",
        "COUNT_DIFFERS fallbackRule.count",
        "RESTATED_COUNT_DIFFERS primaryRule.requires",
      ]);
    });

    const cases: Case[] = [
      [
        "inFallbackSet: the excluded fallback task marked in",
        (d) => (task(d, "51f5801c").inFallbackSet = true),
        () => [`FALLBACK_MEMBERSHIP_DIFFERS ${FB}`],
      ],
      [
        "fallbackRule.count: the before-exclusion number",
        (d) => ((sel(d).fallbackRule as Obj).count = 3),
        () => ["COUNT_DIFFERS fallbackRule.count"],
      ],
      [
        "fallbackRule.countBeforeExclusion: the after-exclusion number",
        (d) => ((sel(d).fallbackRule as Obj).countBeforeExclusion = 2),
        () => ["COUNT_DIFFERS fallbackRule.countBeforeExclusion"],
      ],
      [
        "counts.fallbackAfterExclusion: the before-exclusion number",
        (d) => (counts(d).fallbackAfterExclusion = 3),
        () => ["COUNT_DIFFERS exclusionRule.fallbackAfterExclusion"],
      ],
      [
        "counts.fallbackBeforeExclusion: the after-exclusion number",
        (d) => (counts(d).fallbackBeforeExclusion = 2),
        () => ["COUNT_DIFFERS exclusionRule.fallbackBeforeExclusion"],
      ],
      [
        "statement: after given as the before-exclusion number",
        (d) => (counts(d).statement = statementText({ ...NUMBERS, fbAfter: 3 })),
        () => [stmt("fallback after")],
      ],
      [
        "statement: removes none",
        (d) => (counts(d).statement = statementText({ ...NUMBERS, removes: 0 })),
        () => [stmt("fallback removes")],
      ],
      ["derivation: unchanged, it lists the fallback set before exclusion", () => {}, () => []],
      ...countCases(NUMBERS),
    ];

    it.each(cases)("%s", (_name, mutate, want) => {
      const d = record();
      mutate(d);
      expect(drift(d, set)).toEqual(want());
    });
  });

  describe("the importer applies only the rules the draft states (synthetic upstream)", () => {
    const LICENSE = OSWORLD_PIN.licenseFile;
    const run = (tasks: Obj[], unlisted: Obj[] = []) => {
      const files = new Map<string, string>([
        [LICENSE, ""],
        [
          "evaluation_examples/test_all.json",
          JSON.stringify({ multi_apps: tasks.map((t) => t.id) }),
        ],
      ]);
      for (const t of [...tasks, ...unlisted])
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
    const cmd = (command: unknown, type = "command") => ({ type, parameters: { command } });
    const open = (path: string) => ({ type: "open", parameters: { path } });
    const download = (url: string) => ({
      type: "download",
      parameters: { files: [{ url, path: "/home/user/a.xlsx" }] },
    });
    const excludedBy = (set: R2TaskSet) =>
      Object.fromEntries(set.candidates.map((c) => [c.taskId, c.excluded]));
    const evidenceOf = (set: R2TaskSet, taskId: string) => {
      const c = set.candidates.find((x) => x.taskId === taskId);
      if (c === undefined) throw new Error(`no candidate ${taskId}`);
      return c.evidence;
    };

    it("candidateRule: listed under multi_apps, and a related_apps entry that, normalised, matches the pattern", () => {
      const set = run(
        [
          { id: "c-libreoffice", related_apps: ["libreoffice"] },
          { id: "c-upper", related_apps: ["LibreOffice_Calc"] },
          { id: "c-calc", related_apps: ["calc"] },
          { id: "c-calc-dash", related_apps: ["my-calc"] },
          { id: "c-calc-underscore", related_apps: ["gnome_calc"] },
          { id: "c-calc-padded", related_apps: [" calc "] },
          { id: "c-calculator", related_apps: ["calculator"] },
          { id: "c-excalc", related_apps: ["excalc"] },
          { id: "c-calc-digit", related_apps: ["calc2"] },
          { id: "c-writer", related_apps: ["typewriter"] },
          { id: "c-impress", related_apps: ["impressive"] },
          { id: "c-impress-upper", related_apps: ["IMPRESS"] },
          { id: "c-second-entry", related_apps: ["os", "writer"] },
          { id: "c-chrome", related_apps: ["chrome", "os"] },
          { id: "c-none", related_apps: [] },
          { id: "c-not-strings", related_apps: [1, { calc: true }] },
          { id: "c-office", related_apps: ["libre office"] },
        ],
        [{ id: "c-unlisted", related_apps: ["calc"] }],
      );
      expect(set.candidates.map((c) => c.taskId)).toEqual([
        "c-calc",
        "c-calc-dash",
        "c-calc-padded",
        "c-calc-underscore",
        "c-impress",
        "c-impress-upper",
        "c-libreoffice",
        "c-second-entry",
        "c-upper",
        "c-writer",
      ]);
    });

    it("SETUP_NEEDS_CREDENTIALS: a googledrive or login config step", () => {
      const app = { related_apps: ["calc"] };
      const set = run([
        { ...app, id: "k-gdrive", config: [{ type: "googledrive", parameters: {} }] },
        { ...app, id: "k-login", config: [{ type: "login", parameters: {} }] },
        {
          ...app,
          id: "k-both",
          config: [
            { type: "login", parameters: {} },
            { type: "googledrive", parameters: {} },
          ],
        },
        { ...app, id: "k-post", evaluator: { postconfig: [{ type: "login", parameters: {} }] } },
        { ...app, id: "k-other", config: [{ type: "Login", parameters: {} }] },
        {
          ...app,
          id: "k-second-step",
          config: [{ type: "open", parameters: { path: "/a.xlsx" } }, { type: "login" }],
        },
        { ...app, id: "k-twice", config: [{ type: "login" }, { type: "login" }] },
      ]);
      expect(excludedBy(set)).toEqual({
        "k-both": ["SETUP_NEEDS_CREDENTIALS"],
        "k-gdrive": ["SETUP_NEEDS_CREDENTIALS"],
        "k-login": ["SETUP_NEEDS_CREDENTIALS"],
        "k-other": [],
        "k-post": [],
        "k-second-step": ["SETUP_NEEDS_CREDENTIALS"],
        "k-twice": ["SETUP_NEEDS_CREDENTIALS"],
      });
      // Each step type is stated once, however often the config has it.
      expect(
        reasonTextProblems(
          "SETUP_NEEDS_CREDENTIALS",
          "config steps login",
          evidenceOf(set, "k-twice"),
        ),
      ).toEqual([]);
      const r = "SETUP_NEEDS_CREDENTIALS";
      expect(
        reasonTextProblems(r, "config steps googledrive, login", evidenceOf(set, "k-both")),
      ).toEqual([]);
      expect(reasonTextProblems(r, "config steps login", evidenceOf(set, "k-login"))).toEqual([]);
      expect(reasonTextProblems(r, "config steps login", evidenceOf(set, "k-both"))).toEqual([
        "credential steps",
      ]);
    });

    it("NEEDS_SOCAT: a config or postconfig command runs socat (the word, exactly)", () => {
      const app = { related_apps: ["calc"] };
      const post = (c: unknown) => ({ postconfig: [c] });
      const set = run([
        { ...app, id: "s-config", config: [cmd("socat tcp-listen:9222,fork tcp:localhost:1337")] },
        { ...app, id: "s-post", evaluator: post(cmd("socat a b")) },
        { ...app, id: "s-both", config: [cmd(["socat", "a"])], evaluator: post(cmd("socat b")) },
        { ...app, id: "s-path", config: [cmd("/usr/bin/socat a b")] },
        { ...app, id: "s-launch", config: [cmd(["socat", "a"], "launch")] },
        { ...app, id: "s-substring", config: [cmd("socatx a; nosocat b; my_socat c")] },
        { ...app, id: "s-not-a-command", config: [open("/home/user/socat.xlsx")] },
        { ...app, id: "s-evaluator-not-postconfig", evaluator: { result: cmd("socat a") } },
        { ...app, id: "s-second-step", config: [open("/a.xlsx"), cmd("socat a b")] },
        {
          ...app,
          id: "s-post-second-step",
          evaluator: { postconfig: [cmd("sleep 1"), cmd("socat a b")] },
        },
      ]);
      expect(excludedBy(set)).toEqual({
        "s-both": ["NEEDS_SOCAT"],
        "s-config": ["NEEDS_SOCAT"],
        "s-evaluator-not-postconfig": [],
        "s-launch": ["NEEDS_SOCAT"],
        "s-not-a-command": [],
        "s-path": ["NEEDS_SOCAT"],
        "s-post": ["NEEDS_SOCAT"],
        "s-post-second-step": ["NEEDS_SOCAT"],
        "s-second-step": ["NEEDS_SOCAT"],
        "s-substring": [],
      });
      expect(
        reasonTextProblems(
          "NEEDS_SOCAT",
          "socat in postconfig and config",
          evidenceOf(set, "s-both"),
        ),
      ).toEqual(["socat location"]);
      const r = "NEEDS_SOCAT";
      expect(
        reasonTextProblems(r, "socat in config and postconfig", evidenceOf(set, "s-both")),
      ).toEqual([]);
      expect(reasonTextProblems(r, "socat in postconfig", evidenceOf(set, "s-post"))).toEqual([]);
      expect(reasonTextProblems(r, "socat in config", evidenceOf(set, "s-post"))).toEqual([
        "socat location",
      ]);
      expect(reasonTextProblems(r, "socat in config", evidenceOf(set, "s-both"))).toEqual([
        "socat location",
      ]);
    });

    it("NEEDS_PROXY: proxy is exactly true", () => {
      const app = { related_apps: ["calc"] };
      const set = run([
        { ...app, id: "p-true", proxy: true },
        { ...app, id: "p-string", proxy: "true" },
        { ...app, id: "p-one", proxy: 1 },
        { ...app, id: "p-false", proxy: false },
        { ...app, id: "p-absent" },
      ]);
      expect(excludedBy(set)).toEqual({
        "p-absent": [],
        "p-false": [],
        "p-one": [],
        "p-string": [],
        "p-true": ["NEEDS_PROXY"],
      });
    });

    it("NEEDS_LIVE_SITE: an http(s) host other than huggingface.co in config, evaluator or instruction", () => {
      const app = { related_apps: ["calc"] };
      const set = run([
        { ...app, id: "h-config-http", config: [download("http://example.org/a.xlsx")] },
        { ...app, id: "h-config-https", config: [download("https://example.org/a.xlsx")] },
        {
          ...app,
          id: "h-evaluator",
          evaluator: { expected: { type: "cloud_file", path: "https://example.org/b.xlsx" } },
        },
        { ...app, id: "h-instruction", instruction: "Read https://example.org/page first." },
        {
          ...app,
          id: "h-hf",
          config: [download("https://huggingface.co/a.xlsx")],
          evaluator: { expected: { path: "https://huggingface.co/b.xlsx" } },
          instruction: "See https://huggingface.co/x.",
        },
        { ...app, id: "h-hf-upper", config: [download("https://HuggingFace.co/a.xlsx")] },
        { ...app, id: "h-hf-subdomain", config: [download("https://cdn.huggingface.co/a.xlsx")] },
        { ...app, id: "h-hf-suffix", config: [download("https://huggingface.co.example.org/a")] },
        { ...app, id: "h-no-scheme", config: [download("example.org/a.xlsx")] },
        { ...app, id: "h-ftp", config: [download("ftp://example.org/a.xlsx")] },
        { ...app, id: "h-source", source: "https://example.org/forum" },
        // Any evaluator key and any config step, not only `expected` or the first step (B11).
        {
          ...app,
          id: "h-evaluator-result",
          evaluator: { result: { type: "cloud_file", path: "https://example.org/r.xlsx" } },
        },
        {
          ...app,
          id: "h-evaluator-postconfig",
          evaluator: { postconfig: [download("https://example.org/p.xlsx")] },
        },
        {
          ...app,
          id: "h-config-second-step",
          config: [open("/a.xlsx"), download("https://example.org/a.xlsx")],
        },
      ]);
      for (const x of ["h-evaluator-result", "h-evaluator-postconfig", "h-config-second-step"])
        expect(
          reasonTextProblems("NEEDS_LIVE_SITE", "host example.org", evidenceOf(set, x)),
          x,
        ).toEqual([]);
      expect(excludedBy(set)).toEqual({
        "h-config-http": ["NEEDS_LIVE_SITE"],
        "h-config-https": ["NEEDS_LIVE_SITE"],
        "h-config-second-step": ["NEEDS_LIVE_SITE"],
        "h-evaluator": ["NEEDS_LIVE_SITE"],
        "h-evaluator-postconfig": ["NEEDS_LIVE_SITE"],
        "h-evaluator-result": ["NEEDS_LIVE_SITE"],
        "h-ftp": [],
        "h-hf": [],
        "h-hf-subdomain": ["NEEDS_LIVE_SITE"],
        "h-hf-suffix": ["NEEDS_LIVE_SITE"],
        "h-hf-upper": [],
        "h-instruction": ["NEEDS_LIVE_SITE"],
        "h-no-scheme": [],
        "h-source": [],
      });
    });

    it("NEEDS_LIVE_SITE: 'in the instruction' only when the hosts appear in neither the config nor the evaluator", () => {
      const app = { related_apps: ["calc"], instruction: "Use https://a.example/x." };
      const set = run([
        { ...app, id: "i-only" },
        { ...app, id: "i-and-evaluator", evaluator: { expected: { path: "https://b.example/y" } } },
        { ...app, id: "i-and-config", config: [download("https://b.example/y")] },
      ]);
      const r = "NEEDS_LIVE_SITE";
      const ev = (x: string) => evidenceOf(set, x);
      expect(reasonTextProblems(r, "host a.example in the instruction", ev("i-only"))).toEqual([]);
      expect(reasonTextProblems(r, "host a.example", ev("i-only"))).toEqual(["host location"]);
      for (const x of ["i-and-evaluator", "i-and-config"]) {
        expect(reasonTextProblems(r, "hosts a.example, b.example", ev(x)), x).toEqual([]);
        expect(
          reasonTextProblems(r, "hosts a.example, b.example in the instruction", ev(x)),
          x,
        ).toEqual(["host location"]);
      }
    });

    it("NEEDS_LIVE_SITE: chrome in related_apps, exactly", () => {
      const set = run([
        { id: "r-chrome", related_apps: ["calc", "chrome"] },
        { id: "r-chrome-upper", related_apps: ["calc", "Chrome"] },
        { id: "r-google-chrome", related_apps: ["calc", "google_chrome"] },
        { id: "r-chromium", related_apps: ["calc", "chromium"] },
        { id: "r-chrome-padded", related_apps: ["calc", "chrome "] },
      ]);
      expect(excludedBy(set)).toEqual({
        "r-chrome": ["NEEDS_LIVE_SITE"],
        "r-chrome-padded": [],
        "r-chrome-upper": ["NEEDS_LIVE_SITE"],
        "r-chromium": [],
        "r-google-chrome": [],
      });
    });

    it("NEEDS_LIVE_SITE: a config command that runs apt-get, apt or pip install; an update alone does not", () => {
      const app = { related_apps: ["calc"] };
      const set = run([
        { ...app, id: "a-1", config: [cmd("sudo apt-get update")] },
        { ...app, id: "a-2", config: [cmd("sudo apt update")] },
        { ...app, id: "a-3", config: [cmd("sudo apt-get update && sudo apt-get install -y x")] },
        { ...app, id: "a-4", config: [cmd("sudo apt install x")] },
        { ...app, id: "a-5", config: [cmd("pip install x && echo done; ls")] },
        { ...app, id: "a-6", config: [cmd(["pip", "install", "x", "y"], "execute")] },
        // The program word and `install` are whole words. (Whether `pip3 install` or
        // `apt-get -y install` are the stated forms is an open reading for the freeze step, by
        // the coordinator's ruling; this test asserts neither way.)
        { ...app, id: "a-word", config: [cmd("myapt install x; apt-getter install y")] },
        { ...app, id: "a-x-pip", config: [cmd("x-pip install y")] },
        { ...app, id: "a-installer", config: [cmd("pip installer x")] },
        { ...app, id: "a-install-dash", config: [cmd("apt-get install-x")] },
        // Installs are read in the config only, in every config step (B11).
        { ...app, id: "a-post", evaluator: { postconfig: [cmd("pip install x")] } },
        { ...app, id: "a-second-step", config: [open("/a.xlsx"), cmd("pip install y")] },
        // Two installs across two steps (B12).
        {
          ...app,
          id: "a-two",
          config: [cmd("apt-get update && apt-get install -y a"), cmd("pip install b")],
        },
        { ...app, id: "a-two-one-command", config: [cmd("pip install a && apt install b")] },
        // An install's arguments end where its shell command ends.
        { ...app, id: "a-semi", config: [cmd("pip install x; ls")] },
        { ...app, id: "a-pipe", config: [cmd("pip install x | tee log")] },
        { ...app, id: "a-newline", config: [cmd("pip install x\nls")] },
        { ...app, id: "a-or", config: [cmd("pip install x || true")] },
        // `updatex` is no update.
        { ...app, id: "a-updatex", config: [cmd("apt-get updatex && apt-get install y")] },
      ]);
      expect(excludedBy(set)).toEqual({
        "a-1": [],
        "a-2": [],
        "a-3": ["NEEDS_LIVE_SITE"],
        "a-4": ["NEEDS_LIVE_SITE"],
        "a-5": ["NEEDS_LIVE_SITE"],
        "a-6": ["NEEDS_LIVE_SITE"],
        "a-install-dash": [],
        "a-installer": [],
        "a-newline": ["NEEDS_LIVE_SITE"],
        "a-or": ["NEEDS_LIVE_SITE"],
        "a-pipe": ["NEEDS_LIVE_SITE"],
        "a-post": [],
        "a-second-step": ["NEEDS_LIVE_SITE"],
        "a-semi": ["NEEDS_LIVE_SITE"],
        "a-two": ["NEEDS_LIVE_SITE"],
        "a-two-one-command": ["NEEDS_LIVE_SITE"],
        "a-updatex": ["NEEDS_LIVE_SITE"],
        "a-word": [],
        "a-x-pip": [],
      });
      const rt = (t: string, x: string) =>
        reasonTextProblems("NEEDS_LIVE_SITE", t, evidenceOf(set, x));
      expect(rt("config runs pip install y", "a-second-step")).toEqual([]);
      // Every install, in the order the config runs them, each with its arguments.
      expect(
        rt("config runs apt-get update and apt-get install -y a and pip install b", "a-two"),
      ).toEqual([]);
      expect(rt("config runs apt-get install -y a and pip install b", "a-two")).toEqual([]);
      expect(rt("config runs pip install b and apt-get install -y a", "a-two")).toEqual([
        "installs",
      ]);
      expect(rt("config runs apt-get install -y a", "a-two")).toEqual(["installs"]);
      expect(rt("config runs pip install b", "a-two")).toEqual(["installs"]);
      expect(rt("config runs pip install a and apt install b", "a-two-one-command")).toEqual([]);
      expect(rt("config runs pip install a", "a-two-one-command")).toEqual(["installs"]);
      for (const x of ["a-semi", "a-pipe", "a-newline", "a-or"])
        expect(rt("config runs pip install x", x), x).toEqual([]);
      expect(rt("config runs apt-get install y", "a-updatex")).toEqual([]);
      expect(rt("config runs apt-get update and apt-get install y", "a-updatex")).toEqual([
        "updates",
      ]);
      const r = "NEEDS_LIVE_SITE";
      const ev = (x: string) => evidenceOf(set, x);
      expect(
        reasonTextProblems(r, "config runs apt-get update and apt-get install -y x", ev("a-3")),
      ).toEqual([]);
      expect(reasonTextProblems(r, "config runs apt-get install -y x", ev("a-3"))).toEqual([]);
      expect(reasonTextProblems(r, "config runs apt-get install x", ev("a-3"))).toEqual([
        "installs",
      ]);
      // An install's arguments end where its shell command ends.
      expect(reasonTextProblems(r, "config runs pip install x", ev("a-5"))).toEqual([]);
      expect(reasonTextProblems(r, "config runs pip install x y", ev("a-6"))).toEqual([]);
      expect(reasonTextProblems(r, "config runs pip install x", ev("a-6"))).toEqual(["installs"]);
      expect(reasonTextProblems(r, "config runs apt update and apt install x", ev("a-4"))).toEqual([
        "updates",
      ]);
    });

    it("fallbackRule: each stated condition removes a task, and nothing else does", () => {
      const ok = {
        related_apps: ["libreoffice_calc", "Writer"],
        config: [open("/home/user/a.XLSX")],
      };
      const apps = (id: string, ...related_apps: string[]) => ({ ...ok, id, related_apps });
      const opens = (id: string, ...paths: string[]) => ({ ...ok, id, config: paths.map(open) });
      const set = run([
        { ...ok, id: "f-ok" },
        { ...ok, id: "f-noconfig", config: [] },
        {
          ...ok,
          id: "f-download",
          config: [{ type: "download", parameters: {} }, open("/x/b.odp")],
        },
        // related_apps: every entry, normalised, matches the anchored pattern.
        apps("f-app-libreoffice", "libreoffice"),
        apps("f-app-impress", "impress"),
        apps("f-app-writer", "writer"),
        apps("f-app-calc", "calc"),
        apps("f-app-lo-impress", "LibreOffice_Impress"),
        apps("f-app-lo-writer", "libreoffice writer"),
        apps("f-app-lo-calc-spaces", "libreoffice  calc"),
        apps("f-app-extra-after", "libreoffice calc extra"),
        apps("f-app-extra-before", "x calc"),
        apps("f-app-base", "libreoffice_base"),
        apps("f-app-padded", " calc"),
        apps("f-os", "libreoffice_calc", "os"),
        apps("f-terminal", "calc", "terminal"),
        // No launch step and no command naming one of the draft's programs (whole names).
        { ...ok, id: "f-launch", config: [cmd(["libreoffice"], "launch")] },
        // In any config step, not only the first (B11).
        { ...ok, id: "f-launch-second", config: [open("/a.xlsx"), cmd(["libreoffice"], "launch")] },
        { ...ok, id: "f-cmd-second", config: [open("/a.xlsx"), cmd("nautilus /home/user")] },
        ...DRAFT_FALLBACK_PROGRAMS.map((prog) => ({
          ...ok,
          id: `f-cmd-${prog}`,
          config: [cmd(`${prog} /home/user`)],
        })),
        { ...ok, id: "f-cmd-path", config: [cmd("/usr/bin/gimp a.png")] },
        { ...ok, id: "f-cmd-execute-gimp", config: [cmd(["gimp", "a.png"], "execute")] },
        { ...ok, id: "f-cmd-words", config: [cmd("ls codes vscode gimp2 xvlc")] },
        { ...ok, id: "f-execute", config: [cmd("python -c pass", "execute"), open("/a/b.docx")] },
        // Every open step opens one of the draft's file types, read from the extension only.
        ...DRAFT_OPEN_TYPES.map((t) => opens(`f-open-${t.slice(1)}`, `/home/user/a${t}`)),
        opens("f-open-upper", "/home/user/A.ODS"),
        opens("f-open-xls", "/home/user/a.xls"),
        opens("f-open-csv", "/home/user/a.csv"),
        opens("f-json", "/home/user/a.json"),
        opens("f-pdf", "/home/user/a.pdf"),
        opens("f-noext", "/home/user/xlsx"),
        opens("f-dotfile", "/home/user/.xlsx"),
        opens("f-dir-ext", "/home/a.xlsx/b"),
        opens("f-double-ext", "/home/user/a.json.xlsx"),
        opens("f-second-open", "/home/user/a.xlsx", "/home/user/b.json"),
        { ...ok, id: "f-nopath", config: [{ type: "open", parameters: {} }] },
        // Exclusion is no fallback condition: the fallback set before exclusion keeps it.
        { ...ok, id: "f-proxy", proxy: true },
      ]);
      expect(set.fallback).toEqual(
        [
          "f-ok",
          "f-noconfig",
          "f-download",
          "f-app-libreoffice",
          "f-app-impress",
          "f-app-writer",
          "f-app-calc",
          "f-app-lo-impress",
          "f-app-lo-writer",
          "f-app-lo-calc-spaces",
          "f-cmd-words",
          "f-execute",
          "f-open-xlsx",
          "f-open-ods",
          "f-open-docx",
          "f-open-odt",
          "f-open-pptx",
          "f-open-odp",
          "f-open-upper",
          "f-double-ext",
          "f-proxy",
        ].sort(),
      );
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
