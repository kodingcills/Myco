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
        "relatedApps: an empty-string entry added",
        (d) => (task(d, "00fa164e").relatedApps as string[]).push(""),
        () => [`RELATED_APPS_DIFFER ${id("00fa164e")}`],
      ],
      [
        "relatedApps: trailing slash on entry",
        (d) => {
          const apps = task(d, "00fa164e").relatedApps as string[];
          apps[apps.length - 1] = `${apps.at(-1)}/`;
        },
        () => [`RELATED_APPS_DIFFER ${id("00fa164e")}`],
      ],
      [
        "taskFile: leading ./",
        (d) => (task(d, "00fa164e").taskFile = `./${task(d, "00fa164e").taskFile as string}`),
        () => [`TASK_FILE_DIFFERS ${id("00fa164e")}`],
      ],
      [
        "hash: sha256: prefix",
        (d) =>
          (task(d, "00fa164e").taskFileSha256 =
            `sha256:${task(d, "00fa164e").taskFileSha256 as string}`),
        () => [`HASH_DIFFERS ${id("00fa164e")}`],
      ],
      [
        "upstream.repo: trailing .git",
        (d) => ((sel(d).upstream as Obj).repo = `${(sel(d).upstream as Obj).repo as string}.git`),
        () => ["UPSTREAM_PIN_DIFFERS"],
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
        "credential steps: reversed order",
        (d) => (reasons(d, "0c825995").SETUP_NEEDS_CREDENTIALS = "config steps login, googledrive"),
        () => [text("0c825995", "SETUP_NEEDS_CREDENTIALS", "credential steps")],
      ],
      [
        "credential steps: a step repeated",
        (d) =>
          (reasons(d, "0c825995").SETUP_NEEDS_CREDENTIALS =
            "config steps googledrive, login, login"),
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
        "hosts: single host repeated",
        live("3e3fc409", "hosts www.imdb.com, www.imdb.com; chrome in related_apps"),
        liveText("3e3fc409", "hosts"),
      ],
      [
        "hosts: last host repeated",
        live(
          "22a4636f",
          "hosts news.google.com, www.deepl.com, x.com, x.com; chrome in related_apps",
        ),
        liveText("22a4636f", "hosts"),
      ],
      [
        "hosts: one host in mixed case",
        live("22a4636f", "hosts News.Google.com, www.deepl.com, x.com; chrome in related_apps"),
        liveText("22a4636f", "hosts"),
      ],
      [
        "hosts: single host in mixed case",
        live("3e3fc409", "host www.IMDb.com; chrome in related_apps"),
        liveText("3e3fc409", "hosts"),
      ],
      [
        "hosts: joined with no space after comma",
        live("22a4636f", "hosts news.google.com,www.deepl.com,x.com; chrome in related_apps"),
        liveText("22a4636f", "hosts"),
      ],
      [
        "hosts: joined with two spaces after comma",
        live("22a4636f", "hosts news.google.com,  www.deepl.com, x.com; chrome in related_apps"),
        liveText("22a4636f", "hosts"),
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
        "installs: package in mixed case",
        live("2373b66a", "config runs apt-get update and apt-get install Sysstat"),
        liveText("2373b66a", "installs"),
      ],
      [
        "installs: extra space inside stated install",
        live("2373b66a", "config runs apt-get update and apt-get install  sysstat"),
        liveText("2373b66a", "unreadable clause", "installs"),
      ],
      [
        "installs: trailing space on stated install",
        live("2373b66a", "config runs apt-get update and apt-get install sysstat "),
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
        "statement: a first reason repeated",
        (d) => restate(d, "-5 NEEDS_LIVE_SITE, by", "-5 NEEDS_LIVE_SITE, -5 NEEDS_LIVE_SITE, by"),
        () => [stmt("by first reason")],
      ],
      [
        "statement: a reason name in lower case",
        (d) => restate(d, "-4 SETUP_NEEDS_CREDENTIALS", "-4 setup_needs_credentials"),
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
        "derivation: the last pair repeated",
        (d) =>
          derivation(
            d,
            "d938262c5c833).",
            "d938262c5c833), eb303e01 (d5a85d2e1c9fb50581ab56f434b48ea8db9ec9e416004cda8dad938262c5c833).",
          ),
        () => ["FALLBACK_DERIVATION_DIFFERS fallbackRule.derivation"],
      ],
      [
        "derivation: an id in upper case",
        (d) => derivation(d, "51f5801c (", "51F5801C ("),
        () => ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation"],
      ],
      [
        "derivation: a hash in upper case",
        (d) =>
          derivation(
            d,
            "1edf2e9713675e3b5eb6007d6dc6645a79ca3e072bf8db4240daea2c6560ae63",
            "1EDF2E9713675E3B5EB6007D6DC6645A79CA3E072BF8DB4240DAEA2C6560AE63",
          ),
        () => ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation"],
      ],
      [
        "derivation: an id and hash in upper case",
        (d) =>
          derivation(
            d,
            "51f5801c (taskFileSha256 1edf2e9713675e3b5eb6007d6dc6645a79ca3e072bf8db4240daea2c6560ae63)",
            "51F5801C (taskFileSha256 1EDF2E9713675E3B5EB6007D6DC6645A79CA3E072BF8DB4240DAEA2C6560AE63)",
          ),
        () => ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation"],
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
        // the coordinator's ruling; this test asserts neither way. Additional B23 open readings left
        // for the freeze step alongside N1, R2, R6, R7, R12, R14 and R22 — each absent at the pin —
        // are P12 [upper-case URL scheme `HTTPS://`], P15 [`parameters.command` in a step type
        // other than `command`/`execute`/`launch`], and P20 [hyphenated `socat-wrapper`].)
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
      expect(reasonTextProblems(r, "config runs apt-get install -y  x", ev("a-3"))).toEqual([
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

  /**
   * Generated matrix 1. Axes, written out:
   * - fields: every field r2DraftDrift compares (FIELDS below, one row per field and its code),
   *   plus the test's own pins (roundOneCount, the statement, the derivation);
   * - value shapes: SHAPES (changed up, changed down, deleted, null, string, number, boolean,
   *   array-wrapped, every entry array-wrapped, object; and, for a lenient comparison's axes,
   *   leading space, case up, case down, normalised ('_' and space swapped), trailing slash, first
   *   character dropped, last character dropped);
   * - positions: for the task fields the first, a middle and the last task, plus the first
   *   excluded and the first fallback task; for the exclusion fields the first, a middle and the
   *   last exclusion; for a reason text the first, a middle and the last exclusion that states that
   *   reason. Single-valued fields have one position.
   * Every cell is generated, and asserts its exact codes. Positions, values and ids come from the
   * draft; the shapes and the codes are written here. A shape is "n/a" only where it is the field's
   * own type or has no meaning for it (a boolean as a boolean, a number's letter case), or where it
   * changes nothing (an empty list made shorter, an upper-case reason upper-cased); those cells are
   * listed, kept apart, and counted as literal numbers below.
   */
  describe("generated matrix 1: every compared field × every value shape × every position", () => {
    // Matrix 1's sizes, as literal numbers (checked by "the axes are complete" below).
    // 84 positions × 19 shapes = 1596 = 1089 cells + 417 n/a by type + 90 n/a for no change.
    const M1_POSITIONS = 84;
    const M1_CELLS = 1089;
    const M1_NA_BY_TYPE = 417;
    const M1_NA_UNCHANGED = 90;
    /** shape → [n/a by type, n/a for no change]. */
    const M1_NA_BY_SHAPE: Record<string, [number, number]> = {
      "changed up": [4, 0],
      "changed down": [6, 3],
      deleted: [0, 0],
      null: [0, 0],
      string: [17, 0],
      number: [0, 0],
      boolean: [10, 0],
      "array-wrapped": [0, 0],
      "entries array-wrapped": [69, 3],
      "last entry repeated": [74, 3],
      object: [0, 0],
      "leading space": [0, 3],
      "trailing space": [0, 3],
      "case up": [19, 13],
      "case down": [29, 38],
      normalised: [46, 18],
      "trailing slash": [61, 0],
      "first char dropped": [41, 3],
      "last char dropped": [41, 3],
    };
    /** field → its number of positions: tasks 5, exclusions 3, each reason's texts 3, else 1. */
    const M1_FIELD_POSITIONS: Record<string, number> = {
      "upstream.repo": 1,
      "upstream.commit": 1,
      "tasks[].taskId": 5,
      "tasks[].taskFile": 5,
      "tasks[].taskFileSha256": 5,
      "tasks[].relatedApps": 5,
      "tasks[].excluded": 5,
      "tasks[].inPrimarySet": 5,
      "tasks[].inFallbackSet": 5,
      "exclusions[].taskId": 3,
      "exclusions[].firstReason": 3,
      "exclusions[].reasons": 3,
      "exclusions[].reasons.SETUP_NEEDS_CREDENTIALS": 3,
      "exclusions[].reasons.NEEDS_SOCAT": 3,
      "exclusions[].reasons.NEEDS_PROXY": 3,
      "exclusions[].reasons.NEEDS_LIVE_SITE": 3,
      "candidateRule.count": 1,
      "primaryRule.count": 1,
      "primaryRule.countBeforeExclusion": 1,
      "fallbackRule.count": 1,
      "fallbackRule.countBeforeExclusion": 1,
      "exclusionRule.counts.candidates": 1,
      "exclusionRule.counts.excluded": 1,
      "exclusionRule.counts.primaryAfterExclusion": 1,
      "exclusionRule.counts.fallbackBeforeExclusion": 1,
      "exclusionRule.counts.fallbackAfterExclusion": 1,
      "exclusionRule.counts.byFirstReason.SETUP_NEEDS_CREDENTIALS": 1,
      "exclusionRule.counts.byFirstReason.NEEDS_SOCAT": 1,
      "exclusionRule.counts.byFirstReason.NEEDS_PROXY": 1,
      "exclusionRule.counts.byFirstReason.NEEDS_LIVE_SITE": 1,
      "exclusionRule.counts.byAnyReason.SETUP_NEEDS_CREDENTIALS": 1,
      "exclusionRule.counts.byAnyReason.NEEDS_SOCAT": 1,
      "exclusionRule.counts.byAnyReason.NEEDS_PROXY": 1,
      "exclusionRule.counts.byAnyReason.NEEDS_LIVE_SITE": 1,
      "exclusionRule.counts.byFirstReason": 1,
      "exclusionRule.counts.byAnyReason": 1,
      "exclusionRule.counts.statement": 1,
      "fallbackRule.derivation": 1,
      "fallbackRule.roundOneCount": 1,
      "primaryRule.requires": 1,
      provenance: 1,
      disjointFromR1: 1,
    };
    const SHAPES = [
      "changed up",
      "changed down",
      "deleted",
      "null",
      "string",
      "number",
      "boolean",
      "array-wrapped",
      "entries array-wrapped",
      "last entry repeated",
      "object",
      // A lenient comparison's own axes (round 3): trimming, case-folding, normalising, and
      // prefix, suffix or substring matching. For a list they change its last entry (normalised:
      // every entry); for an object, its last key; for a text or free text, the whole text.
      "leading space",
      "trailing space",
      "case up",
      "case down",
      "normalised",
      "trailing slash",
      "first char dropped",
      "last char dropped",
    ] as const;
    type Shape = (typeof SHAPES)[number];
    /** string, boolean, number, list (of strings), object (of values), text (a reason text), free text. */
    type Kind = "string" | "boolean" | "number" | "list" | "object" | "text" | "free";
    const DELETE = Symbol("deleted");
    /** n/a by type: the shape is the field's own type, or has no meaning for it (a number's case). */
    const NA = Symbol("n/a");
    /** n/a, nothing to change: the shape leaves this value as it is (an empty list, a lower-case id). */
    const SAME = Symbol("n/a: nothing to change");
    /** A string change; SAME where it changes nothing. */
    const STRING_CHANGES: Partial<Record<Shape, (s: string) => string>> = {
      "leading space": (s) => ` ${s}`,
      "trailing space": (s) => `${s} `,
      "case up": (s) => s.toUpperCase(),
      "case down": (s) => s.toLowerCase(),
      normalised: (s) =>
        s.includes("_") ? s.replace(/_/g, " ") : s.includes(" ") ? s.replace(/ /g, "_") : s,
      "trailing slash": (s) => `${s}/`,
      "first char dropped": (s) => s.slice(1),
      "last char dropped": (s) => s.slice(0, -1),
    };
    type Round3Shape =
      | "leading space"
      | "trailing space"
      | "case up"
      | "case down"
      | "normalised"
      | "trailing slash"
      | "first char dropped"
      | "last char dropped";
    const ROUND3_SHAPES = Object.keys(STRING_CHANGES) as Round3Shape[];
    const isRound3 = (s: Shape): s is Round3Shape => (ROUND3_SHAPES as Shape[]).includes(s);
    const changeString = (shape: Shape, s: string): string | typeof SAME => {
      const out = (STRING_CHANGES[shape] as (s: string) => string)(s);
      return out === s ? SAME : out;
    };
    /** The same change on the last entry of a list (normalised: on every entry). */
    const changeList = (shape: Shape, xs: string[]): unknown => {
      if (xs.length === 0) return SAME;
      if (shape === "normalised") {
        const any = xs.some((x) => x.includes("_"));
        const out = xs.map((x) => (any ? x.replace(/_/g, " ") : x.replace(/ /g, "_")));
        return JSON.stringify(out) === JSON.stringify(xs) ? SAME : out;
      }
      const last = changeString(shape, xs.at(-1) as string);
      return last === SAME ? SAME : [...xs.slice(0, -1), last];
    };
    /** The same change on the last key of an object, its order and values kept. */
    const changeKey = (shape: Shape, o: Obj): unknown => {
      const keys = Object.keys(o);
      if (keys.length === 0) return SAME;
      const last = changeString(shape, keys.at(-1) as string);
      if (last === SAME || keys.includes(last)) return SAME;
      return Object.fromEntries(keys.map((k, j) => [j === keys.length - 1 ? last : k, o[k]]));
    };
    const bump = (s: string, by: number) =>
      `${s.slice(0, -1)}${String.fromCharCode(s.charCodeAt(s.length - 1) + by)}`;
    /** How each reason's text is changed so that exactly one clause code results. */
    const textChange = (r: string, v: string, up: boolean) =>
      r === "NEEDS_LIVE_SITE" ? (up ? `x; ${v}` : `; ${v}`) : up ? `${v} x` : `x ${v}`;
    /** The draft's wording, by reason, for a changed text (written here, not the importer's). */
    const TEXT_CODE: Record<string, string> = {
      SETUP_NEEDS_CREDENTIALS: "credential steps",
      NEEDS_SOCAT: "socat location",
      NEEDS_PROXY: "proxy",
      NEEDS_LIVE_SITE: "unreadable clause",
    };
    /** The value a shape gives. `extra` is a new entry (a list) or [key, value] (an object). */
    const shaped = (kind: Kind, shape: Shape, v: unknown, extra?: unknown): unknown => {
      if (shape === "deleted") return DELETE;
      if (shape === "null") return null;
      if (shape === "array-wrapped") return [v];
      if (shape === "object") return { value: v };
      if (shape === "boolean") return kind === "boolean" ? NA : true;
      if (isRound3(shape)) {
        const r3: Record<Kind, () => unknown> = {
          string: () => changeString(shape, v as string),
          list: () => (shape === "trailing slash" ? NA : changeList(shape, v as string[])),
          object: () => (shape === "trailing slash" ? NA : changeKey(shape, v as Obj)),
          // A number has no case, slash or characters to drop: only a leading or trailing space (a string).
          number: () =>
            shape === "leading space"
              ? ` ${v as number}`
              : shape === "trailing space"
                ? `${v as number} `
                : NA,
          boolean: () =>
            shape === "leading space"
              ? ` ${String(v)}`
              : shape === "trailing space"
                ? `${String(v)} `
                : shape === "case up"
                  ? String(v).toUpperCase()
                  : NA,
          // A reason text: leading/trailing space and letter case (a character dropped or added is
          // "changed up" and "changed down", which give exactly one clause code).
          text: () =>
            ["leading space", "trailing space", "case up", "case down"].includes(shape)
              ? changeString(shape, v as string)
              : NA,
          free: () =>
            ["normalised", "trailing slash"].includes(shape)
              ? NA
              : changeString(shape, v as string),
        };
        return r3[kind]();
      }
      const table: Record<Kind, () => unknown> = {
        string: () => {
          const s = v as string;
          return {
            "changed up": bump(s, 1),
            "changed down": bump(s, -1),
            string: `${s} `,
            number: s.length,
            "entries array-wrapped": NA,
            "last entry repeated": NA,
          }[shape];
        },
        boolean: () =>
          ({
            "changed up": v === true ? NA : true,
            "changed down": v === false ? NA : false,
            string: String(v),
            number: Number(v),
            "entries array-wrapped": NA,
            "last entry repeated": NA,
          })[shape],
        number: () => {
          const n = v as number;
          return {
            "changed up": n + 1,
            "changed down": n - 1,
            string: String(n),
            number: n + 0.5,
            "entries array-wrapped": NA,
            "last entry repeated": NA,
          }[shape];
        },
        list: () => {
          const xs = v as string[];
          return {
            "changed up": extra === undefined ? SAME : [...xs, extra],
            "changed down": xs.length === 0 ? SAME : xs.slice(0, -1),
            string: xs.join(", "),
            number: xs.length,
            "entries array-wrapped": xs.length === 0 ? SAME : xs.map((x) => [x]),
            "last entry repeated": xs.length === 0 ? SAME : [...xs, xs.at(-1)],
          }[shape];
        },
        object: () => {
          const o = v as Obj;
          const keys = Object.keys(o);
          return {
            "changed up":
              extra === undefined
                ? SAME
                : { ...o, [(extra as [string, unknown])[0]]: (extra as [string, unknown])[1] },
            "changed down":
              keys.length === 0
                ? SAME
                : Object.fromEntries(keys.slice(0, -1).map((k) => [k, o[k]])),
            string: JSON.stringify(o),
            number: keys.length,
            "entries array-wrapped":
              keys.length === 0 ? SAME : Object.fromEntries(keys.map((k) => [k, [o[k]]])),
            "last entry repeated": NA,
          }[shape];
        },
        text: () => {
          const [r, s] = [extra as string, v as string];
          return {
            "changed up": textChange(r, s, true),
            "changed down": textChange(r, s, false),
            string: NA,
            number: s.length,
            "entries array-wrapped": NA,
            "last entry repeated": NA,
          }[shape];
        },
        // A free text: a trailing word, a leading word.
        free: () =>
          ({
            "changed up": `${v as string} x`,
            "changed down": `x ${v as string}`,
            string: NA,
            number: 1,
            "entries array-wrapped": NA,
            "last entry repeated": NA,
          })[shape],
      };
      return table[kind]();
    };

    const draft0 = freshDraft();
    // Read defensively: a malformed draft gives failing cells, not a suite that does not load.
    const listOr = (f: () => unknown): Obj[] => {
      try {
        const xs = f();
        return Array.isArray(xs) ? (xs as Obj[]) : [];
      } catch {
        return [];
      }
    };
    const tasks0 = listOr(() => tasksOf(draft0));
    const excl0 = listOr(() => exclusionsOf(draft0));
    const at = (label: string, i: number): [string, number] => [`${label} (#${i + 1})`, i];
    const firstWhere = (xs: Obj[], f: (x: Obj) => boolean) => xs.findIndex(f);
    const TASK_POSITIONS: [string, number][] = [
      at("first task", 0),
      at("a middle task", Math.floor((tasks0.length - 1) / 2)),
      at("last task", tasks0.length - 1),
      at(
        "first excluded task",
        firstWhere(tasks0, (t) => t.inPrimarySet === false),
      ),
      at(
        "first fallback task",
        firstWhere(tasks0, (t) => t.inFallbackSet === true),
      ),
    ];
    const EXCLUSION_POSITIONS: [string, number][] = [
      at("first exclusion", 0),
      at("a middle exclusion", Math.floor((excl0.length - 1) / 2)),
      at("last exclusion", excl0.length - 1),
    ];
    const reasonPositions = (r: string): [string, number][] => {
      const with_ = excl0.flatMap((e, i) =>
        isObj(e) && isObj(e.reasons) && Object.hasOwn(e.reasons, r) ? [i] : [],
      );
      const picks: [string, number][] = [
        [`first ${r} exclusion`, with_[0] as number],
        [`a middle ${r} exclusion`, with_[Math.floor((with_.length - 1) / 2)] as number],
        [`last ${r} exclusion`, with_.at(-1) as number],
      ];
      return picks.map(([l, i]) => at(l, i));
    };
    const notesOf = (reasons: unknown) =>
      isObj(reasons)
        ? Object.values(reasons).flatMap((t) =>
            typeof t === "string" ? (t.match(/\([^)]*\)/g) ?? []) : [],
          )
        : [];
    /** NOTE_DIFFERS when a still well-formed exclusion's notes change (the test's own pin). */
    const noteLost = (e: Obj, reasonsAfter: unknown) =>
      isObj(reasonsAfter) &&
      JSON.stringify(notesOf(reasonsAfter)) !== JSON.stringify(notesOf(e.reasons))
        ? [`NOTE_DIFFERS ${e.taskId}`]
        : [];
    const isString = (v: unknown) => typeof v === "string";
    /**
     * A NEEDS_LIVE_SITE text's clauses, with its one parenthesised note at the end set aside (the
     * reason-text grammar item 4's basis states: clauses joined by "; ", then at most one note).
     */
    const liveClauses = (t: string) => (/^(.*?)(?: \([^()]*\))?$/.exec(t)?.[1] ?? t).split("; ");
    /**
     * The clause codes a NEEDS_LIVE_SITE text gives after a leading space or a change of letter
     * case. A clause the change touches is lost: what it stated (its hosts and where they are, its
     * installs, chrome) is then missing. A leading space or upper case also makes the clause
     * unreadable; lower case leaves its lower-case words readable, so only its values differ.
     */
    const liveTextCodes = (before: string, after: string, shape: Shape): string[] => {
      const [a, b] = [liveClauses(before), liveClauses(after)];
      if (a.length !== b.length) throw new Error(`clauses changed in number: ${after}`);
      const codes = new Set<string>();
      const readable = shape === "case down";
      const installs = (c: string) =>
        c
          .slice("config runs ".length)
          .split(" and ")
          .some((part) => /^(apt-get|apt|pip) install /.test(part));
      for (const [j, c] of a.entries()) {
        if (b[j] === c) continue;
        if (!readable) codes.add("unreadable clause");
        if (/^hosts? /.test(c)) {
          codes.add("hosts");
          if (!readable && c.endsWith(" in the instruction")) codes.add("host location");
        } else if (c.startsWith("config runs ")) {
          // An unreadable clause states no update, and a missing update is no difference.
          if (installs(c)) codes.add("installs");
          else if (readable) codes.add("updates");
        } else if (c === "chrome in related_apps") codes.add("chrome");
        else throw new Error(`not a clause of the grammar: ${c}`);
      }
      return [...codes];
    };

    interface Field {
      name: string;
      kind: Kind;
      key: string;
      positions: [string, number][];
      holder: (d: Obj, i: number) => Obj;
      extra?: (holder: Obj) => unknown;
      /** The codes for `value` at position index `i` (an index into the draft's list). */
      want: (holder: Obj, value: unknown, i: number, shape: Shape) => string[];
    }
    const taskField = (
      key: string,
      kind: Kind,
      code: string,
      extra?: (h: Obj) => unknown,
    ): Field => ({
      name: `tasks[].${key}`,
      kind,
      key,
      positions: TASK_POSITIONS,
      holder: (d, i) => tasksOf(d)[i] as Obj,
      extra,
      want: (h) => [`${code} ${h.taskId}`],
    });
    const single = (
      name: string,
      kind: Kind,
      holder: (d: Obj) => Obj,
      key: string,
      want: string[],
      byShape: Partial<Record<Shape, string[]>> = {},
    ): Field => ({
      name,
      kind,
      key,
      positions: [["the record", 0]],
      holder: (d) => holder(d),
      want: (_h, _v, _i, shape) => byShape[shape] ?? want,
    });
    const COUNT_FIELDS: [string, (d: Obj) => Obj, string, string][] = [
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

    const FIELDS: Field[] = [
      single("upstream.repo", "string", (d) => sel(d).upstream as Obj, "repo", [
        "UPSTREAM_PIN_DIFFERS",
      ]),
      single("upstream.commit", "string", (d) => sel(d).upstream as Obj, "commit", [
        "UPSTREAM_PIN_DIFFERS",
      ]),
      {
        name: "tasks[].taskId",
        kind: "string",
        key: "taskId",
        positions: TASK_POSITIONS,
        holder: (d, i) => tasksOf(d)[i] as Obj,
        want: (h, v) => [
          isString(v) ? `TASK_NOT_DERIVED ${v}` : "MALFORMED_TASK",
          `TASK_NOT_RECORDED ${h.taskId}`,
          "TASK_ORDER_DIFFERS",
        ],
      },
      taskField("taskFile", "string", "TASK_FILE_DIFFERS"),
      taskField("taskFileSha256", "string", "HASH_DIFFERS"),
      taskField("relatedApps", "list", "RELATED_APPS_DIFFER", () => "x"),
      taskField("excluded", "list", "EXCLUDED_DIFFERS", (h) =>
        REASONS.find((r) => !(h.excluded as string[]).includes(r)),
      ),
      taskField("inPrimarySet", "boolean", "PRIMARY_MEMBERSHIP_DIFFERS"),
      taskField("inFallbackSet", "boolean", "FALLBACK_MEMBERSHIP_DIFFERS"),
      {
        name: "exclusions[].taskId",
        kind: "string",
        key: "taskId",
        positions: EXCLUSION_POSITIONS,
        holder: (d, i) => exclusionsOf(d)[i] as Obj,
        want: (h, v) =>
          isString(v)
            ? [
                `EXCLUSION_NOT_A_CANDIDATE ${v}`,
                `EXCLUSION_NOT_RECORDED ${h.taskId}`,
                // The test pins each note to its task's id: under another id it is a new note.
                ...(NOTES[(h.taskId as string).slice(0, 8)] !== undefined &&
                v.slice(0, 8) !== (h.taskId as string).slice(0, 8)
                  ? [`NOTE_DIFFERS ${v}`]
                  : []),
              ]
            : ["MALFORMED_EXCLUSION", `EXCLUSION_NOT_RECORDED ${h.taskId}`],
      },
      {
        name: "exclusions[].firstReason",
        kind: "string",
        key: "firstReason",
        positions: EXCLUSION_POSITIONS,
        holder: (d, i) => exclusionsOf(d)[i] as Obj,
        want: (h) => [`FIRST_REASON_DIFFERS ${h.taskId}`],
      },
      {
        name: "exclusions[].reasons",
        kind: "object",
        key: "reasons",
        positions: EXCLUSION_POSITIONS,
        holder: (d, i) => exclusionsOf(d)[i] as Obj,
        extra: (h) => {
          const r = REASONS.find((x) => !Object.hasOwn(h.reasons as Obj, x));
          return r === undefined ? undefined : [r, "proxy: true"];
        },
        want: (h, v) => {
          if (!isObj(v)) return ["MALFORMED_EXCLUSION", `EXCLUSION_NOT_RECORDED ${h.taskId}`];
          const keys = Object.keys(h.reasons as Obj);
          const sameKeys =
            JSON.stringify(Object.keys(v).sort()) === JSON.stringify([...keys].sort());
          return [
            ...(sameKeys
              ? keys.map((r) => `REASON_TEXT_NOT_A_STRING ${h.taskId} ${r}`)
              : [`REASONS_DIFFER ${h.taskId}`]),
            ...noteLost(h, v),
          ];
        },
      },
      ...REASONS.map(
        (r): Field => ({
          name: `exclusions[].reasons.${r}`,
          kind: "text",
          key: r,
          positions: reasonPositions(r),
          holder: (d, i) => (exclusionsOf(d)[i] as Obj).reasons as Obj,
          extra: () => r,
          want: (h, v, i, shape) => {
            const e = excl0[i] as Obj;
            const after = { ...h };
            if (v === DELETE) delete after[r];
            else after[r] = v;
            if (r === "NEEDS_LIVE_SITE" && isRound3(shape))
              return [
                ...liveTextCodes(h[r] as string, v as string, shape).map(
                  (c) => `REASON_TEXT_DIFFERS ${e.taskId} ${r}: ${c}`,
                ),
                ...noteLost(e, after),
              ];
            return [
              v === DELETE
                ? `REASONS_DIFFER ${e.taskId}`
                : isString(v)
                  ? `REASON_TEXT_DIFFERS ${e.taskId} ${r}: ${TEXT_CODE[r]}`
                  : `REASON_TEXT_NOT_A_STRING ${e.taskId} ${r}`,
              ...noteLost(e, after),
            ];
          },
        }),
      ),
      ...COUNT_FIELDS.map(([name, holder, key, code]) =>
        single(name, "number", holder, key, [`COUNT_DIFFERS ${code}`]),
      ),
      ...["byFirstReason", "byAnyReason"].map(
        (k): Field => ({
          ...single(`exclusionRule.counts.${k}`, "object", counts, k, [
            `COUNT_DIFFERS exclusionRule.${k}`,
          ]),
          extra: () => ["NEEDS_NOTHING", 0],
        }),
      ),
      // Free texts: a trailing or leading word. The statement must open with its primary
      // sentence and end with the pinned tail; the derivation is pinned around its list; the
      // rest of the three restating texts is out of item 4's scope, so a word there is no drift.
      single(
        "exclusionRule.counts.statement",
        "free",
        counts,
        "statement",
        [stmt("not a string"), "STATEMENT_TAIL_DIFFERS"],
        {
          "changed up": ["STATEMENT_TAIL_DIFFERS"],
          "changed down": [stmt("primary sentence unreadable")],
          // It must open with "Primary: " and end with the pinned tail, by exact text.
          "leading space": [stmt("primary sentence unreadable")],
          "trailing space": ["STATEMENT_TAIL_DIFFERS"],
          "first char dropped": [stmt("primary sentence unreadable")],
          "last char dropped": ["STATEMENT_TAIL_DIFFERS"],
          "case up": [
            stmt("primary sentence unreadable"),
            stmt("fallback sentence unreadable"),
            "STATEMENT_TAIL_DIFFERS",
          ],
          "case down": [
            stmt("primary sentence unreadable"),
            stmt("fallback sentence unreadable"),
            "STATEMENT_TAIL_DIFFERS",
          ],
        },
      ),
      single(
        "fallbackRule.derivation",
        "free",
        (d) => sel(d).fallbackRule as Obj,
        "derivation",
        ["FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation", "DERIVATION_TEXT_DIFFERS"],
        {
          "changed up": ["DERIVATION_TEXT_DIFFERS"],
          "changed down": ["DERIVATION_TEXT_DIFFERS"],
          // The pinned head and tail are exact text; "Remaining:" is read as written.
          "leading space": ["DERIVATION_TEXT_DIFFERS"],
          "trailing space": ["DERIVATION_TEXT_DIFFERS"],
          "first char dropped": ["DERIVATION_TEXT_DIFFERS"],
          "last char dropped": ["DERIVATION_TEXT_DIFFERS"],
          "case up": [
            "FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation",
            "DERIVATION_TEXT_DIFFERS",
          ],
          "case down": [
            "FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation",
            "DERIVATION_TEXT_DIFFERS",
          ],
        },
      ),
      single(
        "fallbackRule.roundOneCount",
        "number",
        (d) => sel(d).fallbackRule as Obj,
        "roundOneCount",
        ["ROUND_ONE_COUNT_DIFFERS"],
      ),
      single(
        "primaryRule.requires",
        "free",
        (d) => sel(d).primaryRule as Obj,
        "requires",
        ["RESTATED_COUNT_UNREADABLE primaryRule.requires"],
        // Its words "these 35 tasks'" are read as written; the rest is out of item 4's scope.
        {
          "changed up": [],
          "changed down": [],
          "leading space": [],
          "trailing space": [],
          "first char dropped": [],
          "last char dropped": [],
          "case down": [],
        },
      ),
      // "The 56 candidate ids " opens the text, as written: its first letter is read.
      single("provenance", "free", sel, "provenance", ["RESTATED_COUNT_UNREADABLE provenance"], {
        "changed up": [],
        "changed down": [],
        "leading space": [],
        "trailing space": [],
        "last char dropped": [],
      }),
      // "0 of the 56 candidate ids " opens the text: dropping its "0" leaves no count to read.
      single(
        "disjointFromR1",
        "free",
        sel,
        "disjointFromR1",
        ["RESTATED_COUNT_UNREADABLE disjointFromR1"],
        {
          "changed up": [],
          "changed down": [],
          "leading space": [],
          "trailing space": [],
          "last char dropped": [],
          "case down": [],
        },
      ),
    ];
    /**
     * The words around each restated count, as the importer's comparison reads them, each changed
     * by one word: the count is then unreadable, never read from elsewhere in the text.
     */
    const RESTATED_WORDS: [string, (d: Obj) => Obj, string, string, string[]][] = [
      [
        "primaryRule.requires",
        (d) => sel(d).primaryRule as Obj,
        "requires",
        "these 35 tasks'",
        ["the 35 tasks'", "these 35 task'", "these 35 tasks "],
      ],
      [
        "provenance",
        sel,
        "provenance",
        "The 56 candidate ids ",
        ["The 56 candidates ids ", "The 56 candidate tasks ", "56 candidate ids "],
      ],
      [
        "disjointFromR1",
        sel,
        "disjointFromR1",
        "0 of the 56 candidate ids ",
        ["0 of 56 candidate ids ", "0 of the 56 candidate tasks ", "0 among the 56 candidate ids "],
      ],
    ];
    const wordCells: Case[] = RESTATED_WORDS.flatMap(([name, holder, key, words, variants]) =>
      variants.map(
        (to): Case => [
          `${name} | words changed: ${JSON.stringify(words)} → ${JSON.stringify(to)} | the record`,
          (d) => {
            const s = holder(d)[key] as string;
            if (!s.includes(words)) throw new Error(`${name} lacks ${words}`);
            holder(d)[key] = s.replace(words, to);
          },
          () => [`RESTATED_COUNT_UNREADABLE ${name}`],
        ],
      ),
    );
    // fallbackRule.derivation's list is read at "Remaining: " and its first label as written: a
    // word in another letter case leaves the list unreadable ("Remaining: " also ends the pinned
    // head; the label is inside the list, which only the importer reads).
    for (const [from, to, head] of [
      ["Remaining: ", "remaining: ", true],
      ["(taskFileSha256 ", "(taskfilesha256 ", false],
    ] as const)
      wordCells.push([
        `fallbackRule.derivation | words changed: ${JSON.stringify(from)} → ${JSON.stringify(to)} | the record`,
        (d) => {
          const fb = sel(d).fallbackRule as Obj;
          const s = fb.derivation as string;
          if (s.split(from).length !== 2) throw new Error(`derivation lacks one ${from}`);
          fb.derivation = s.replace(from, to);
        },
        () => [
          "FALLBACK_DERIVATION_UNREADABLE fallbackRule.derivation",
          ...(head ? ["DERIVATION_TEXT_DIFFERS"] : []),
        ],
      ]);
    it.each(wordCells)("%s", (_name, mutate, want) => {
      const d = freshDraft();
      mutate(d);
      expect(drift(d)).toEqual(want());
    });

    const cells: Case[] = [];
    const notApplicable: string[] = [];
    /** n/a because the shape leaves this value as it is (counted apart from n/a by type). */
    const unchanged: string[] = [];
    for (const f of FIELDS)
      for (const [pos, i] of f.positions)
        for (const shape of SHAPES) {
          const name = `${f.name} | ${shape} | ${pos}`;
          let h: Obj;
          let value: unknown;
          let want: string[];
          try {
            h = f.holder(freshDraft(), i);
            value = shaped(f.kind, shape, h[f.key], f.extra?.(h));
            want = value === NA || value === SAME ? [] : f.want(h, value, i, shape);
          } catch (err) {
            // A draft this matrix cannot read at this position is a failing cell, never a
            // suite that does not load (and never a skipped cell).
            cells.push([
              name,
              () => {
                throw new Error(`the draft has no readable value here: ${String(err)}`);
              },
              () => [],
            ]);
            continue;
          }
          if (value === NA) {
            notApplicable.push(name);
            continue;
          }
          if (value === SAME) {
            unchanged.push(name);
            continue;
          }
          cells.push([
            name,
            (d) => {
              const target = f.holder(d, i);
              if (value === DELETE) delete target[f.key];
              else target[f.key] = structuredClone(value);
            },
            () => want,
          ]);
        }

    it.each(cells)("%s", (_name, mutate, want) => {
      const d = freshDraft();
      mutate(d);
      expect([...drift(d)].sort()).toEqual([...want()].sort());
    });

    it("the axes are complete: literal sizes, distinct positions, n/a only by type or no change", () => {
      const fieldCount = FIELDS.length;
      const positionCells = FIELDS.reduce((n, f) => n + f.positions.length, 0);
      // Literal sizes (cells + n/a = positions × shapes holds whatever is dropped, so it is not
      // the check; these numbers are). Moving one shape of one field to n/a, or collapsing two
      // positions, changes one of them.
      expect(SHAPES).toHaveLength(19);
      expect(fieldCount).toBe(42);
      expect(positionCells).toBe(M1_POSITIONS);
      expect(cells).toHaveLength(M1_CELLS);
      expect(notApplicable).toHaveLength(M1_NA_BY_TYPE);
      expect(unchanged).toHaveLength(M1_NA_UNCHANGED);
      expect(cells.length + notApplicable.length + unchanged.length).toBe(
        positionCells * SHAPES.length,
      );
      const naByShape = Object.fromEntries(
        SHAPES.map((s) => [
          s,
          [notApplicable, unchanged].map((xs) => xs.filter((x) => x.split(" | ")[1] === s).length),
        ]),
      );
      expect(naByShape).toEqual(M1_NA_BY_SHAPE);
      // Positions, field by field, as literal numbers, and distinct within a field.
      expect(Object.fromEntries(FIELDS.map((f) => [f.name, f.positions.length]))).toEqual(
        M1_FIELD_POSITIONS,
      );
      for (const f of FIELDS) {
        expect(new Set(f.positions.map(([, i]) => i)).size, f.name).toBe(f.positions.length);
        expect(new Set(f.positions.map(([l]) => l)).size, f.name).toBe(f.positions.length);
      }
      // n/a by type only where the shape is the field's own type or has no meaning for it.
      const byType: Record<Kind, Shape[]> = {
        string: ["entries array-wrapped", "last entry repeated"],
        boolean: [
          "changed up",
          "changed down",
          "boolean",
          "entries array-wrapped",
          "last entry repeated",
          "case down",
          "normalised",
          "trailing slash",
          "first char dropped",
          "last char dropped",
        ],
        number: [
          "entries array-wrapped",
          "last entry repeated",
          "case up",
          "case down",
          "normalised",
          "trailing slash",
          "first char dropped",
          "last char dropped",
        ],
        list: ["trailing slash"],
        object: ["last entry repeated", "trailing slash"],
        text: [
          "string",
          "entries array-wrapped",
          "last entry repeated",
          "normalised",
          "trailing slash",
          "first char dropped",
          "last char dropped",
        ],
        free: [
          "string",
          "entries array-wrapped",
          "last entry repeated",
          "normalised",
          "trailing slash",
        ],
      };
      for (const name of notApplicable) {
        const [field, shape] = name.split(" | ") as [string, Shape];
        const f = FIELDS.find((x) => x.name === field) as Field;
        expect(byType[f.kind], name).toContain(shape);
      }
      // n/a for no change only where the shape can leave a value as it is: a letter case it
      // already has, nothing to normalise, nothing in a list or object to drop, add or change.
      const canBeUnchanged: Record<Kind, Shape[]> = {
        string: ["case up", "case down", "normalised"],
        boolean: [],
        number: [],
        list: [
          "changed up",
          "changed down",
          "entries array-wrapped",
          "last entry repeated",
          ...ROUND3_SHAPES,
        ],
        object: ["changed up", "changed down", "entries array-wrapped", ...ROUND3_SHAPES],
        text: ["case up", "case down"],
        free: ["case up", "case down"],
      };
      for (const name of unchanged) {
        const [field, shape] = name.split(" | ") as [string, Shape];
        const f = FIELDS.find((x) => x.name === field) as Field;
        expect(canBeUnchanged[f.kind], name).toContain(shape);
      }
      // A boolean has exactly one of "changed up" / "changed down": the value it does not hold.
      for (const f of FIELDS.filter((x) => x.kind === "boolean"))
        for (const [pos] of f.positions)
          expect(
            ["changed up", "changed down"].filter((s) =>
              notApplicable.includes(`${f.name} | ${s} | ${pos}`),
            ),
            `${f.name} ${pos}`,
          ).toHaveLength(1);
    });
  });

  /**
   * Generated matrix 2: every stated rule clause × every position it can sit in, each a synthetic
   * upstream task asserting the derived result. Axes, written out:
   * - placements: PLACEMENTS (first, second and last of three config steps; first and last of two
   *   postconfig steps; the evaluator keys expected, result and options; the instruction);
   * - within one command: alone, first of two, second of two (installs and updates);
   * - related_apps positions: first, second and last of three entries;
   * - clauses: candidateRule (listed, normalised, pattern), the four exclusion reasons and their
   *   reason-text clauses (credential steps, socat location, proxy, hosts and host location,
   *   installs, updates, chrome), precedence (every non-empty set of reasons), and fallbackRule
   *   (related_apps, no launch step, no command naming a program, every config open step's type);
   * - what a clause does not read or name: steps of an unlisted type (including types that only
   *   contain, start with or end with a listed word), a URL under every other task key, hosts and
   *   names that only contain, start with or end with the stated one.
   * Whether a clause applies at a placement is written here from the draft's wording ("The config
   * has…", "A config or postconfig command…", "in its config, evaluator or instruction", "a config
   * command that installs…", "whose config launches no program…", "every config open step…").
   */
  describe("generated matrix 2: every stated rule clause × every position (synthetic upstream)", () => {
    const LICENSE = OSWORLD_PIN.licenseFile;
    const derive2 = (tasks: Obj[], unlisted: Obj[] = [], otherDomain: Obj[] = []) => {
      const files = new Map<string, string>([
        [LICENSE, ""],
        [
          "evaluation_examples/test_all.json",
          JSON.stringify({
            chrome: otherDomain.map((t) => t.id),
            multi_apps: tasks.map((t) => t.id),
          }),
        ],
      ]);
      for (const t of [...tasks, ...unlisted, ...otherDomain])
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
      return deriveR2TaskSet(reader, {
        ...OSWORLD_PIN,
        licenseFile: LICENSE,
        licenseSha256: createHash("sha256").update("").digest("hex"),
      });
    };
    const cmd = (command: unknown, type = "command"): Obj => ({ type, parameters: { command } });
    const open = (path: string): Obj => ({ type: "open", parameters: { path } });
    const download = (url: string): Obj => ({
      type: "download",
      parameters: { files: [{ url, path: "/home/user/d.xlsx" }] },
    });
    /** Neutral steps: meet every fallback condition and trigger no reason. */
    const F = open("/home/user/f.xlsx");
    const P: Obj = { type: "sleep", parameters: { seconds: 1 } };
    const PLACEMENTS = [
      "config step 1 of 3",
      "config step 2 of 3",
      "config step 3 of 3",
      "postconfig step 1 of 2",
      "postconfig step 2 of 2",
      "evaluator.expected",
      "evaluator.result",
      "evaluator.options",
      "instruction",
    ] as const;
    type Placement = (typeof PLACEMENTS)[number];
    const CONFIG_PLACEMENTS = PLACEMENTS.filter((p) => p.startsWith("config"));
    const inConfig = (p: Placement) => p.startsWith("config");
    const inPostconfig = (p: Placement) => p.startsWith("postconfig");
    const place = (p: Placement, step: Obj, words: string): Obj => {
      const k = Number(/step (\d)/.exec(p)?.[1] ?? 0) - 1;
      if (inConfig(p)) return { config: [F, F, F].map((s, i) => (i === k ? step : s)) };
      if (inPostconfig(p))
        return {
          config: [F],
          evaluator: { postconfig: [P, P].map((s, i) => (i === k ? step : s)) },
        };
      if (p === "instruction") return { config: [F], instruction: words };
      return { config: [F], evaluator: { [p.slice("evaluator.".length)]: step } };
    };
    const APPS_AT = [
      "related_apps entry 1 of 3",
      "related_apps entry 2 of 3",
      "related_apps entry 3 of 3",
    ];
    const appsWith = (k: number, entry: unknown, fill: [string, string]) => {
      const xs: unknown[] = [...fill];
      xs.splice(k, 0, entry);
      return xs;
    };

    type Check = (set: R2TaskSet, id: string) => void;
    const cells: {
      name: string;
      task: Obj;
      check: Check;
      listing?: "unlisted" | "other domain";
      /** The block of cells it is in, for the literal sizes below. */
      block: string;
    }[] = [];
    let block = "";
    const add = (name: string, task: Obj, check: Check, listing?: "unlisted" | "other domain") =>
      cells.push({ name, task, check, listing, block });
    const cand = (set: R2TaskSet, id: string) => {
      const c = set.candidates.find((x) => x.taskId === id);
      if (c === undefined) throw new Error(`no candidate ${id}`);
      return c;
    };
    const excludedIs =
      (want: string[]): Check =>
      (set, id) =>
        expect(cand(set, id).excluded).toEqual(want);
    const textIs =
      (r: string, t: string, want: string[]): Check =>
      (set, id) =>
        expect(reasonTextProblems(r as never, t, cand(set, id).evidence), t).toEqual(want);
    const both =
      (...cs: Check[]): Check =>
      (set, id) => {
        for (const c of cs) c(set, id);
      };
    const LIVE = "NEEDS_LIVE_SITE";

    // Exclusion reasons × placements. [reason, clause, step, instruction words, applies, the
    // reason text that states it there ("" for none)].
    const hostText = (p: Placement) =>
      p === "instruction" ? "host example.org in the instruction" : "host example.org";
    const REASON_CLAUSES: [
      string,
      string,
      Obj,
      string,
      (p: Placement) => boolean,
      (p: Placement) => string,
    ][] = [
      [
        "SETUP_NEEDS_CREDENTIALS",
        "a googledrive step",
        { type: "googledrive", parameters: {} },
        "googledrive",
        inConfig,
        () => "config steps googledrive",
      ],
      [
        "SETUP_NEEDS_CREDENTIALS",
        "a login step",
        { type: "login", parameters: {} },
        "login",
        inConfig,
        () => "config steps login",
      ],
      [
        "NEEDS_SOCAT",
        "SOCAT in upper case (a command name is case-sensitive: not socat)",
        cmd("SOCAT tcp-listen:9222,fork tcp:localhost:1337"),
        "SOCAT tcp-listen:9222,fork tcp:localhost:1337",
        () => false,
        () => "",
      ],
      [
        "NEEDS_SOCAT",
        "a command running socat",
        cmd("socat tcp-listen:9222,fork tcp:localhost:1337"),
        "socat tcp-listen:9222,fork tcp:localhost:1337",
        (p) => inConfig(p) || inPostconfig(p),
        (p) => `socat in ${inConfig(p) ? "config" : "postconfig"}`,
      ],
      [
        "NEEDS_SOCAT",
        "a launch step running socat (argument list)",
        cmd(["socat", "a", "b"], "launch"),
        "socat a b",
        (p) => inConfig(p) || inPostconfig(p),
        (p) => `socat in ${inConfig(p) ? "config" : "postconfig"}`,
      ],
      [
        LIVE,
        "an http URL",
        download("http://example.org/a.xlsx"),
        "Read http://example.org/a.xlsx first.",
        () => true,
        hostText,
      ],
      [
        LIVE,
        "an https URL",
        download("https://example.org/a.xlsx"),
        "Read https://example.org/a.xlsx first.",
        () => true,
        hostText,
      ],
      [
        LIVE,
        "apt-get install",
        cmd("sudo apt-get install -y x"),
        "sudo apt-get install -y x",
        inConfig,
        () => "config runs apt-get install -y x",
      ],
      [
        LIVE,
        "apt install",
        cmd("apt install x"),
        "apt install x",
        inConfig,
        () => "config runs apt install x",
      ],
      [
        LIVE,
        "pip install",
        cmd(["pip", "install", "x"], "execute"),
        "pip install x",
        inConfig,
        () => "config runs pip install x",
      ],
    ];
    block = "reason clauses × placements";
    for (const [r, clause, step, words, applies, stated] of REASON_CLAUSES)
      for (const p of PLACEMENTS)
        add(
          `${r}: ${clause} | ${p} | ${applies(p) ? "applies" : "does not apply"}`,
          { related_apps: ["calc"], ...place(p, step, words) },
          both(
            excludedIs(applies(p) ? [r] : []),
            ...(applies(p) ? [textIs(r, stated(p), [])] : []),
            // Where it does not apply, nothing of it is evidence either.
            ...(!applies(p) && r === LIVE && stated(p).startsWith("config runs")
              ? [textIs(r, stated(p), ["installs"])]
              : []),
          ),
        );

    // updates ("a stated update must be one the config runs"; an update alone is no trigger).
    block = "updates × placements";
    for (const [u, words] of [
      ["apt-get update", "sudo apt-get update"],
      ["apt update", "apt update"],
    ] as const)
      for (const p of PLACEMENTS)
        add(
          `updates: ${u} | ${p} | ${inConfig(p) ? "a config update" : "not a config update"}`,
          { related_apps: ["calc"], ...place(p, cmd(words), words) },
          both(excludedIs([]), textIs(LIVE, `config runs ${u}`, inConfig(p) ? [] : ["updates"])),
        );

    // Within one command: alone, first of two, second of two; in every config step.
    block = "within one command";
    const WITHIN = [
      "alone",
      "first of two in one command",
      "second of two in one command",
    ] as const;
    const within = (w: (typeof WITHIN)[number], x: string, y: string) =>
      w === "alone" ? x : w === "first of two in one command" ? `${x} && ${y}` : `${y} && ${x}`;
    for (const p of CONFIG_PLACEMENTS)
      for (const w of WITHIN) {
        const c = within(w, "pip install x", "apt install y");
        const all =
          w === "alone"
            ? ["pip install x"]
            : w.startsWith("first")
              ? ["pip install x", "apt install y"]
              : ["apt install y", "pip install x"];
        add(
          `installs: pip install x, ${w} | ${p}`,
          { related_apps: ["calc"], ...place(p, cmd(c), c) },
          both(
            excludedIs([LIVE]),
            textIs(LIVE, `config runs ${all.join(" and ")}`, []),
            ...(all.length === 2
              ? [textIs(LIVE, `config runs ${[...all].reverse().join(" and ")}`, ["installs"])]
              : []),
            ...(all.length === 2 ? [textIs(LIVE, "config runs pip install x", ["installs"])] : []),
          ),
        );
        const uc = within(w, "apt-get update", "apt update");
        add(
          `updates: apt-get update, ${w} | ${p}`,
          { related_apps: ["calc"], ...place(p, cmd(uc), uc) },
          both(
            excludedIs([]),
            textIs(LIVE, "config runs apt-get update", []),
            ...(w === "alone" ? [] : [textIs(LIVE, "config runs apt update", [])]),
          ),
        );
      }

    // Step type × command form: a command is read from a command, execute or launch step, as a
    // string or as an argument list, in every config and postconfig step.
    const STEP_TYPES = ["command", "execute", "launch"] as const;
    const FORMS = ["a string", "an argument list"] as const;
    const STEP_PLACEMENTS = PLACEMENTS.filter((p) => inConfig(p) || inPostconfig(p));
    const COMMANDS: [string, string, (p: Placement) => Check][] = [
      [
        "socat",
        "socat a b",
        (p) =>
          both(
            excludedIs(["NEEDS_SOCAT"]),
            textIs("NEEDS_SOCAT", `socat in ${inConfig(p) ? "config" : "postconfig"}`, []),
          ),
      ],
      [
        "apt-get install",
        "sudo apt-get install -y x",
        (p) =>
          inConfig(p)
            ? both(excludedIs([LIVE]), textIs(LIVE, "config runs apt-get install -y x", []))
            : both(excludedIs([]), textIs(LIVE, "config runs apt-get install -y x", ["installs"])),
      ],
      [
        "pip install",
        "pip install x",
        (p) =>
          inConfig(p)
            ? both(excludedIs([LIVE]), textIs(LIVE, "config runs pip install x", []))
            : both(excludedIs([]), textIs(LIVE, "config runs pip install x", ["installs"])),
      ],
      [
        "apt-get update",
        "sudo apt-get update",
        (p) =>
          both(
            excludedIs([]),
            textIs(LIVE, "config runs apt-get update", inConfig(p) ? [] : ["updates"]),
          ),
      ],
      ...DRAFT_FALLBACK_PROGRAMS.map((prog): [string, string, (p: Placement) => Check] => [
        `fallbackRule, a command naming ${prog}`,
        `${prog} /home/user`,
        (p) => (set, id) => expect(set.fallback.includes(id)).toBe(!inConfig(p)),
      ]),
    ];
    // A config launch step is out of the fallback by the launch clause alone, so "a command
    // naming X" in one holds nothing of its own: those 48 cells are left out. The launch clause
    // has its own cells below (a launch step naming no listed program, string and list).
    block = "step type × command form";
    const launchAlone = (what: string, type: string, p: Placement) =>
      what.startsWith("fallbackRule, a command naming") && type === "launch" && inConfig(p);
    for (const [what, words, check] of COMMANDS)
      for (const type of STEP_TYPES)
        for (const form of FORMS)
          for (const p of STEP_PLACEMENTS)
            if (!launchAlone(what, type, p))
              add(
                `${what}: a ${type} step, ${form} | ${p}`,
                {
                  related_apps: ["calc"],
                  ...place(p, cmd(form === "a string" ? words : words.split(" "), type), words),
                },
                check(p),
              );

    // NEEDS_PROXY: proxy is exactly true. Value shapes.
    block = "proxy shapes";
    for (const [shape, v] of [
      ["true", true],
      ["the string true", "true"],
      ["1", 1],
      ["false", false],
      ["null", null],
      ["array-wrapped true", [true]],
      ["object", { value: true }],
    ] as const)
      add(
        `NEEDS_PROXY: proxy ${shape}`,
        { related_apps: ["calc"], proxy: v },
        both(
          excludedIs(v === true ? ["NEEDS_PROXY"] : []),
          ...(v === true ? [textIs("NEEDS_PROXY", "proxy: true", [])] : []),
        ),
      );

    // NEEDS_PROXY: proxy: true anywhere other than top-level task.proxy does not count (B22).
    block = "proxy placements";
    add(
      "NEEDS_PROXY: proxy true under evaluator | not read",
      { related_apps: ["calc"], config: [F], evaluator: { proxy: true } },
      excludedIs([]),
    );
    for (const p of STEP_PLACEMENTS) {
      add(
        `NEEDS_PROXY: proxy true as step key | ${p} | not read`,
        { related_apps: ["calc"], ...place(p, { type: "sleep", proxy: true, parameters: {} }, "") },
        excludedIs([]),
      );
      add(
        `NEEDS_PROXY: proxy true inside step parameters | ${p} | not read`,
        { related_apps: ["calc"], ...place(p, { type: "sleep", parameters: { proxy: true } }, "") },
        excludedIs([]),
      );
    }
    for (const p of ["evaluator.expected", "evaluator.result", "evaluator.options"] as const)
      add(
        `NEEDS_PROXY: proxy true under ${p} | not read`,
        { related_apps: ["calc"], ...place(p, { proxy: true }, "") },
        excludedIs([]),
      );
    add(
      "NEEDS_PROXY: proxy true in instruction | not read",
      { related_apps: ["calc"], ...place("instruction", {}, "proxy: true") },
      excludedIs([]),
    );

    // Precedence: every non-empty set of reasons gives them in the draft's order.
    block = "precedence";
    const TRIGGER: Record<string, Obj> = {
      SETUP_NEEDS_CREDENTIALS: { config: [{ type: "login", parameters: {} }] },
      NEEDS_SOCAT: { config: [cmd("socat a b")] },
      NEEDS_PROXY: { proxy: true },
      NEEDS_LIVE_SITE: { config: [download("https://example.org/a.xlsx")] },
    };
    for (let mask = 1; mask < 1 << REASONS.length; mask++) {
      const on = REASONS.filter((_r, i) => mask & (1 << i));
      const t: Obj = { related_apps: ["calc"], config: [] as Obj[] };
      for (const r of [...on].reverse()) {
        const trig = TRIGGER[r] as Obj;
        if (trig.config !== undefined) (t.config as Obj[]).push(...(trig.config as Obj[]));
        else Object.assign(t, trig);
      }
      add(`precedence: ${on.join(" + ")}`, t, excludedIs(on));
    }

    // related_apps × entry position. [clause, entry, fillers, expectation].
    const CANDIDATE_ENTRIES: [string, boolean][] = [
      ["libreoffice", true],
      ["LibreOffice", true],
      ["mylibreofficex", true],
      ["libreoffice_impress", true],
      ["calc", true],
      ["Calc", true],
      ["my-calc", true],
      ["gnome_calc", true],
      ["x\tcalc", true],
      ["writer", true],
      ["typewriter", true],
      ["impress", true],
      ["impressive", true],
      ["calculator", false],
      ["excalc", false],
      ["calc2", false],
      ["libre office", false],
      ["libre_office", false],
      ["office", false],
    ];
    block = "candidateRule entries × entry position";
    for (const [entry, yes] of CANDIDATE_ENTRIES)
      for (const [k, where] of APPS_AT.entries())
        add(
          `candidateRule: ${JSON.stringify(entry)} | ${where} | ${yes ? "candidate" : "not a candidate"}`,
          { related_apps: appsWith(k, entry, ["os", "terminal"]) },
          (set, id) => expect(set.candidates.some((c) => c.taskId === id)).toBe(yes),
        );
    // A non-string entry cannot be "normalised as above" and match: it is not every entry.
    const FALLBACK_ENTRIES: [unknown, boolean][] = [
      ["libreoffice", true],
      ["LibreOffice_Calc", true],
      ["libreoffice\tcalc", true],
      ["libreoffice\ncalc", true],
      [1, false],
      [null, false],
      [["calc"], false],
      [{ calc: true }, false],
      ["libreoffice_ calc", true],
      ["LIBREOFFICE__WRITER", true],
      ["libreoffice \t impress", true],
      ["Impress", true],
      ["libreoffice_base", false],
      ["libreoffice-calc", false],
      ["libreoffice.calc", false],
      ["libreoffice-writer", false],
      ["libreoffice.impress", false],
      [" calc", false],
      ["calc ", false],
      ["os", false],
      ["terminal", false],
      ["libreoffice calc extra", false],
      ["mylibreoffice", false],
      // The whole entry is one of the names: a name that only starts or ends one is not.
      ["calcx", false],
      ["xcalc", false],
      ["libreoffice_calcx", false],
      ["impress2", false],
      ["libreoffice_writer_x", false],
    ];
    block = "fallbackRule entries × entry position";
    for (const [entry, yes] of FALLBACK_ENTRIES)
      for (const [k, where] of APPS_AT.entries())
        add(
          `fallbackRule related_apps: ${JSON.stringify(entry)} | ${where} | ${yes ? "in" : "out"}`,
          { related_apps: appsWith(k, entry, ["calc", "writer"]), config: [F] },
          (set, id) => expect(set.fallback.includes(id)).toBe(yes),
        );
    const CHROME_ENTRIES: [string, boolean][] = [
      ["chrome", true],
      ["Chrome", true],
      ["chrome ", false],
      ["google_chrome", false],
      ["chromium", false],
      // Only the word chrome: one that starts or ends with it, or contains it, is not.
      ["xchrome", false],
      ["chromex", false],
      ["chrome_beta", false],
    ];
    block = "chrome entries × entry position";
    for (const [entry, yes] of CHROME_ENTRIES)
      for (const [k, where] of APPS_AT.entries())
        add(
          `NEEDS_LIVE_SITE chrome: ${JSON.stringify(entry)} | ${where} | ${yes ? "applies" : "does not apply"}`,
          { related_apps: appsWith(k, entry, ["calc", "writer"]) },
          both(
            excludedIs(yes ? [LIVE] : []),
            textIs(LIVE, "chrome in related_apps", yes ? [] : ["chrome"]),
          ),
        );

    // candidateRule: listed under multi_apps, and only there.
    block = "candidateRule listing";
    add(
      "candidateRule: listed under multi_apps | candidate",
      { related_apps: ["calc"] },
      (set, id) => expect(set.candidates.some((c) => c.taskId === id)).toBe(true),
    );
    add(
      "candidateRule: a task file, not listed | not a candidate",
      { related_apps: ["calc"] },
      (set, id) => expect(set.candidates.some((c) => c.taskId === id)).toBe(false),
      "unlisted",
    );
    add(
      "candidateRule: listed under another domain only | not a candidate",
      { related_apps: ["calc"] },
      (set, id) => expect(set.candidates.some((c) => c.taskId === id)).toBe(false),
      "other domain",
    );

    // fallbackRule × placements. [clause, step, instruction words, disqualifies there].
    const FALLBACK_CLAUSES: [string, Obj, string, (p: Placement) => boolean][] = [
      [
        "a launch step",
        cmd(["libreoffice", "--calc"], "launch"),
        "launch libreoffice --calc",
        inConfig,
      ],
      ["a launch step with no command", { type: "launch", parameters: {} }, "launch", inConfig],
      // "no launch step": any launch step, whatever its command names (round 3: a string
      // command naming no listed program).
      [
        "a launch step, a string command naming no listed program",
        cmd("libreoffice --calc /home/user/f.xlsx", "launch"),
        "libreoffice --calc /home/user/f.xlsx",
        inConfig,
      ],
      // "every config open step opens a file with one of" the listed types: a type that only
      // starts with, ends with or contains a listed one is not one of them.
      ...[".xlsxm", ".odtx", ".myxlsx", ".xodp", ".docxx", ".ods2", ".pptx2"].map(
        (ext): [string, Obj, string, (p: Placement) => boolean] => [
          `an open of a type that only contains a listed one (${ext})`,
          open(`/home/user/a${ext}`),
          `open /home/user/a${ext}`,
          inConfig,
        ],
      ),
      // "a command naming" a program: a word that only starts or ends with its name is not it.
      ...["gimpx", "mygimp", "vlcx", "xnautilus", "codes", "socatx"].map(
        (word): [string, Obj, string, (p: Placement) => boolean] => [
          `a command naming ${word} (not a listed program)`,
          cmd(`${word} /home/user`),
          `${word} /home/user`,
          () => false,
        ],
      ),
      [
        "GIMP in upper case (a command name is case-sensitive: not gimp)",
        cmd("GIMP /home/user"),
        "GIMP /home/user",
        () => false,
      ],
      ...DRAFT_FALLBACK_PROGRAMS.map((prog): [string, Obj, string, (p: Placement) => boolean] => [
        `a command naming ${prog}`,
        cmd(`${prog} /home/user`),
        `${prog} /home/user`,
        inConfig,
      ]),
      [
        "an open of a type the rule does not list (.json)",
        open("/home/user/a.json"),
        "open /home/user/a.json",
        inConfig,
      ],
      [
        "an open path with trailing space (/home/user/a.xlsx )",
        open("/home/user/a.xlsx "),
        "open /home/user/a.xlsx ",
        inConfig,
      ],
      [
        "an open path with spaces around ( /home/user/a.xlsx )",
        open(" /home/user/a.xlsx "),
        "open  /home/user/a.xlsx ",
        inConfig,
      ],
      ["an open with no path", { type: "open", parameters: {} }, "open", inConfig],
      [
        "a program named in an open path (not a command)",
        open("/home/user/gimp.xlsx"),
        "open /home/user/gimp.xlsx",
        () => false,
      ],
      [
        "a program named in a download URL (not a command)",
        download("https://huggingface.co/x/nautilus.xlsx"),
        "get https://huggingface.co/x/nautilus.xlsx",
        () => false,
      ],
      [
        "an execute step naming no program",
        cmd("python -c pass", "execute"),
        "python -c pass",
        () => false,
      ],
    ];
    block = "fallbackRule clauses × placements";
    for (const [clause, step, words, out] of FALLBACK_CLAUSES)
      for (const p of PLACEMENTS)
        add(
          `fallbackRule: ${clause} | ${p} | ${out(p) ? "out" : "in"}`,
          { related_apps: ["calc"], ...place(p, step, words) },
          (set, id) => expect(set.fallback.includes(id)).toBe(!out(p)),
        );

    // Steps of a type no clause names, in every placement: in the fallback, and no reason. The
    // rules name the googledrive, login, launch and open steps and the command a step runs; a
    // type that only contains, starts with or ends with one of those words is not it.
    const UNLISTED_TYPES = [
      "sleep",
      "frobnicate",
      "login_check",
      "pre_login",
      "xloginx",
      "googledrive_upload",
      "my_googledrive",
      "launcher",
      "relaunch",
      "launch_app",
      "open_file",
      "reopen",
    ];
    block = "unlisted step types × placements";
    for (const type of UNLISTED_TYPES)
      for (const p of PLACEMENTS)
        add(
          `unlisted step type: ${type} | ${p} | in, no reason`,
          { related_apps: ["calc"], ...place(p, { type, parameters: {} }, type) },
          both(excludedIs([]), (set, id) => expect(set.fallback.includes(id)).toBe(true)),
        );

    // Step types in another letter case or with spaces around them are not the named step types
    // ("login", "launch", "open") (B23 pinned).
    const STEP_TYPE_VARIANTS: [string, Obj][] = [
      [" login", { type: " login", parameters: {} }],
      ["login ", { type: "login ", parameters: {} }],
      ["Launch", { type: "Launch", parameters: {} }],
      ["LAUNCH", { type: "LAUNCH", parameters: {} }],
      [" launch", { type: " launch", parameters: {} }],
      ["launch ", { type: "launch ", parameters: {} }],
      ["Open (.json)", { type: "Open", parameters: { path: "/home/user/a.json" } }],
      ["OPEN (.json)", { type: "OPEN", parameters: { path: "/home/user/a.json" } }],
      [" open (.json)", { type: " open", parameters: { path: "/home/user/a.json" } }],
      ["open  (.json)", { type: "open ", parameters: { path: "/home/user/a.json" } }],
    ];
    block = "step-type case and spaces × placements";
    for (const [label, step] of STEP_TYPE_VARIANTS)
      for (const p of PLACEMENTS)
        add(
          `step-type variant: ${label} | ${p} | in, no reason`,
          { related_apps: ["calc"], ...place(p, step, label) },
          both(excludedIs([]), (set, id) => expect(set.fallback.includes(id)).toBe(true)),
        );

    // NEEDS_LIVE_SITE reads a URL "in its config, evaluator or instruction" only: a URL under any
    // other task key is no live site, as a string and inside an object.
    const UNREAD_KEYS = [
      "source",
      "snapshot",
      "related_apps",
      "proxy",
      "possibility_of_env_change",
      "trajectory",
      "notes",
    ];
    block = "URL under an unread key";
    for (const key of UNREAD_KEYS)
      for (const [form, url] of [
        ["a string", "https://example.org/a.xlsx"],
        ["in an object", { url: "https://example.org/a.xlsx" }],
      ] as const)
        add(
          `NEEDS_LIVE_SITE: a URL under ${key}, ${form} | not read`,
          {
            config: [F],
            ...(key === "related_apps"
              ? { related_apps: ["calc", url] }
              : { related_apps: ["calc"], [key]: url }),
          },
          both(excludedIs([]), textIs(LIVE, "host example.org", ["hosts"])),
        );

    // NEEDS_LIVE_SITE allows huggingface.co only: a host that contains it, starts with it or ends
    // with it is another host.
    const HOSTS: [string, boolean][] = [
      ["huggingface.co", false],
      ["nothuggingface.co", true],
      ["huggingface.co.example.org", true],
      ["huggingface.com", true],
      ["xhuggingface.co", true],
    ];
    block = "hosts × placements";
    for (const [host, live] of HOSTS)
      for (const p of PLACEMENTS)
        add(
          `NEEDS_LIVE_SITE host: ${host} | ${p} | ${live ? "applies" : "does not apply"}`,
          {
            related_apps: ["calc"],
            ...place(p, download(`https://${host}/a.xlsx`), `Read https://${host}/a.xlsx first.`),
          },
          both(
            excludedIs(live ? [LIVE] : []),
            textIs(
              LIVE,
              `host ${host}${p === "instruction" ? " in the instruction" : ""}`,
              live ? [] : ["hosts", ...(p === "instruction" ? ["host location"] : [])],
            ),
          ),
        );

    const ids = cells.map((_c, i) => `m2-${i}`);
    const listed = cells.flatMap((c, i) =>
      c.listing === undefined ? [{ ...c.task, id: ids[i] }] : [],
    );
    const unlisted = cells.flatMap((c, i) =>
      c.listing === "unlisted" ? [{ ...c.task, id: ids[i] }] : [],
    );
    const other = cells.flatMap((c, i) =>
      c.listing === "other domain" ? [{ ...c.task, id: ids[i] }] : [],
    );
    const set = derive2(listed, unlisted, other);

    it.each(cells.map((c, i) => [c.name, i] as const))("%s", (_name, i) => {
      (cells[i] as (typeof cells)[number]).check(set, ids[i] as string);
    });

    it("the axes are complete: literal sizes, block by block", () => {
      // Literal numbers, each also written as its axes' product.
      const M2_BLOCKS: Record<string, number> = {
        "reason clauses × placements": 90, // 10 clauses × 9 placements
        "updates × placements": 18, // 2 × 9
        "within one command": 18, // 3 config steps × 3 within × 2
        // 12 commands × 3 step types × 2 forms × 5 step placements = 360, less the 48 cells
        // (8 programs × launch × 2 forms × 3 config steps) the launch clause alone decides.
        "step type × command form": 312,
        "proxy shapes": 7,
        "proxy placements": 15,
        precedence: 15, // 2^4 - 1
        "candidateRule entries × entry position": 57, // 19 × 3
        "fallbackRule entries × entry position": 84, // 28 × 3
        "chrome entries × entry position": 24, // 8 × 3
        "candidateRule listing": 3,
        "fallbackRule clauses × placements": 288, // 32 × 9
        "unlisted step types × placements": 108, // 12 × 9
        "step-type case and spaces × placements": 90, // 10 × 9
        "URL under an unread key": 14, // 7 keys × 2 forms
        "hosts × placements": 45, // 5 × 9
      };
      const byBlock: Record<string, number> = {};
      for (const c of cells) byBlock[c.block] = (byBlock[c.block] ?? 0) + 1;
      expect(byBlock).toEqual(M2_BLOCKS);
      expect(cells).toHaveLength(1188);
      expect(PLACEMENTS).toHaveLength(9);
      expect(CONFIG_PLACEMENTS).toHaveLength(3);
      expect(STEP_PLACEMENTS).toHaveLength(5);
      // The placements put a marked step in nine distinct places, and entry positions are three.
      const MARK: Obj = { type: "mark", parameters: {} };
      expect(new Set(PLACEMENTS.map((p) => JSON.stringify(place(p, MARK, "mark")))).size).toBe(9);
      expect(
        new Set(APPS_AT.map((_w, k) => JSON.stringify(appsWith(k, "mark", ["a", "b"])))).size,
      ).toBe(3);
      expect(new Set(cells.map((c) => c.name)).size).toBe(cells.length);
      // No cell names a program in a config launch step: the launch clause alone decides those.
      expect(
        cells.filter((c) =>
          /^fallbackRule, a command naming .*: a launch step.*\| config/.test(c.name),
        ),
      ).toEqual([]);
    });
  });
});
