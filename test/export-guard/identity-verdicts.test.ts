/**
 * #609 round 2: VERDICT-level differential (round-1 verdict, D1).
 *
 * Round 1 compared needle lists only. Track U's detector masked a key that held an identity
 * needle as `<key>` and then looked the field up by the masked path, so with a 2-character
 * needle that sits inside a schema key (`as` in `task`, `on`/`set`/`ion` in `taskSetVersion`)
 * every value under that key went unchecked, and a planted name was exported verbatim. It was
 * already wrong on main for a 3+ character word inside a key (`Ion <Last>`).
 *
 * Here every surface's real verdict is compared against main's rule:
 *  - main's verdict is modelled from a frozen copy of main's needle rule: main refuses a value in
 *    a checked closed field when the value holds one of main's needles. Main's real verdict refused
 *    LESS than that (the key mask above), so the model only makes the check stricter;
 *  - the head's verdict is the real code of each surface: the episode export's and U's
 *    `joinedIdentity` on each closed pattern field at its real nested path, release packaging's
 *    `scanFile`, Q's `compileIdentity`; and, for U, real `exportDataset` + `validateContainer`.
 *  - configurations: every 2- to 4-letter piece of every schema key, as an identity-file line
 *    beside a full name, as a dotted first label, as a hyphen part, as a word, and as a dotted
 *    host account; the `Ion <Last>` case; and 2,000 fuzzed names built from schema-key letters.
 *
 * "Main refuses ⇒ head refuses" must hold on all four surfaces for every check. Every configured
 * value is a fake word built at run time; nothing is printed but counts.
 */
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { datasetRecordSchema } from "../../schemas/dataset-export.ts";
import {
  identityEntries as releaseEntries,
  scanFile,
} from "../../src/benchmark/release/package.ts";
import {
  EPISODE_FIELD_TREATMENT,
  EPISODE_SCHEMA_KEY_TEMPLATES,
  manifestIdentity,
  openEpisodeStrings,
  RECORD_FIELD_TREATMENT,
  RECORD_SCHEMA_KEY_TEMPLATES,
  schemaKeyPaths,
  schemaKeyTemplates,
  joinedIdentity as uJoined,
} from "../../src/dataset/closed.ts";
import { episodeMirrorSchema } from "../../src/dataset/episode.ts";
import {
  EXPORTER_VERSION,
  ExportRefused,
  exportDataset,
  MANIFEST_FIXED,
  validateContainer,
} from "../../src/dataset/export.ts";
import { identityStrings } from "../../src/dataset/hygiene.ts";
import { joinedIdentity as eJoined } from "../../src/episode/closed.ts";
import { identityEntries } from "../../src/episode/identity.ts";
import { GENERIC_ACCOUNTS, identityFold } from "../../src/export-guard/identity-words.ts";
import { compileIdentity } from "../../src/proof/identity.ts";
import { attempt, candidate } from "../dataset/identity-fixture.ts";

const root = mkdtempSync(join(tmpdir(), "myco-eg-iv-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let files = 0;
function identityFile(lines: readonly string[]): string {
  const p = join(root, `identity-${files++}.txt`);
  writeFileSync(p, `${lines.join("\n")}\n`);
  return p;
}

const FIRST = ["Qzx", "first"].join("");
const LAST = ["Qzx", "last"].join("");
const FULL = `${FIRST} ${LAST}`;

/** The closed pattern fields a value is kept verbatim in, as nested objects at their real path. */
const FIELDS: ReadonlyArray<readonly [string, (v: string) => unknown]> = [
  ["$.task.family", (v) => ({ task: { family: v } })],
  ["$.task.taskSetVersion", (v) => ({ task: { taskSetVersion: v } })],
  ["$.task.faultClass", (v) => ({ task: { faultClass: v } })],
  ["$.gate.oracle.family", (v) => ({ gate: { oracle: { family: v } } })],
  ["$.gate.oracle.version", (v) => ({ gate: { oracle: { version: v } } })],
];

/**
 * Every key path of the episode mirror's and the record's JSON SCHEMAS (round 3, D2), read from
 * the schemas here, not from `closed.ts`'s sets, so a wrong set in `closed.ts` cannot hide itself:
 * every key of every type (number, boolean and object fields too), not only the string fields.
 */
const EPISODE_KEYS = [...schemaKeyPaths(episodeMirrorSchema)].sort();
const RECORD_KEYS = [...schemaKeyPaths(datasetRecordSchema)].sort();

interface Config {
  readonly lines: readonly string[];
  readonly account?: string;
}

/** origin/main's needle rule before #609 (a frozen copy): whole from `wholeMin`, words of 3+. */
function needlesBefore609(raw: string, wholeMin: number): string[] {
  const out: string[] = [];
  const whole = identityFold(raw);
  if (whole.length >= wholeMin) out.push(whole);
  const words = raw.trim().split(/\s+/);
  if (words.length > 1)
    for (const w of words) {
      const f = identityFold(w);
      if (f.length >= 3 && !out.includes(f)) out.push(f);
    }
  return out;
}

/** Q's needles before #609: the same rule from 2, plus the first dotted label from 2. */
function qNeedlesBefore609(raw: string): string[] {
  const out = needlesBefore609(raw, 2);
  const label = raw.split(".")[0];
  if (label !== undefined && label !== raw) {
    const f = identityFold(label);
    if (f.length >= 2 && !out.includes(f)) out.push(f);
  }
  return out;
}

/** Main's needles: `[episode, U, release]` share #560's host source; Q adds every account. */
function mainNeedles(cfg: Config): { readonly exporters: string[]; readonly q: string[] } {
  const exporters = cfg.lines.flatMap((l) => needlesBefore609(l, 3));
  const acct = cfg.account;
  if (acct !== undefined && acct.length >= 3 && !GENERIC_ACCOUNTS.has(acct.toLowerCase()))
    exporters.push(...needlesBefore609(acct, 3));
  const q = [...cfg.lines, ...(acct === undefined ? [] : [acct])].flatMap(qNeedlesBefore609);
  return { exporters, q };
}

const holdsAny = (value: string, needles: readonly string[]) => {
  const f = identityFold(value);
  return needles.some((n) => f.includes(n));
};

/** The head's four real surfaces, configured once, as an exporter is configured. */
function headSurfaces(cfg: Config) {
  const file = identityFile(cfg.lines);
  const eEntries = identityEntries({
    identityFile: file,
    users: cfg.account === undefined ? [] : [cfg.account],
  });
  const hygiene = {
    hostIdentity: false,
    identity: { user: cfg.account ?? "zz", host: "zz" },
    identityFile: file,
  };
  const uStrings = identityStrings(hygiene);
  const rEntries = releaseEntries({ hygiene });
  const q = compileIdentity({
    names: [...cfg.lines, ...(cfg.account === undefined ? [] : [cfg.account])],
    homes: [],
  });
  return {
    episode: (shape: unknown) => eJoined(shape, eEntries).length > 0,
    u: (shape: unknown) => uJoined(shape, uStrings).length > 0,
    uRecord: (shape: unknown) => uJoined(shape, uStrings, "record").length > 0,
    uStrings,
    release: (v: string) =>
      scanFile({ path: "f.txt", bytes: new TextEncoder().encode(v) }, rEntries, { hygiene })
        .length > 0,
    q: (v: string) => q.hit(v) !== null,
    hygiene,
  };
}

/** Values a configuration's main needles hold, in joined forms, plus its raw strings. */
function valuesFor(cfg: Config, needles: readonly string[]): string[] {
  const out = new Set<string>();
  for (const n of needles) {
    out.add(`${n}2`);
    out.add(`x${n}`);
    out.add(`${n}-t`);
  }
  for (const l of cfg.lines) out.add(l);
  if (cfg.account !== undefined) out.add(cfg.account);
  return [...out];
}

type Counts = [number, number, number, number];

/**
 * A clean object holding every key path of a schema, with no string value at all (every leaf is
 * `0`, an array holds one item), so only a key can match. Main never refused a schema key (its
 * key mask skipped every key it masked), so main passes it under every configuration.
 */
function skeleton(paths: readonly string[]): Record<string, unknown> {
  const rootObj: Record<string, unknown> = {};
  for (const p of paths) {
    const parts = p
      .slice(2)
      .replace(/\[\]/g, ".[]")
      .split(".")
      .filter((s) => s !== "");
    let node = rootObj as Record<string, unknown> | unknown[];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as string;
      const last = i === parts.length - 1;
      const nextIsArray = parts[i + 1] === "[]";
      if (part === "[]") {
        const arr = node as unknown[];
        if (last) {
          if (arr.length === 0) arr.push(0);
          break;
        }
        if (typeof arr[0] !== "object" || arr[0] === null) arr[0] = nextIsArray ? [] : {};
        node = arr[0] as Record<string, unknown>;
        continue;
      }
      const obj = node as Record<string, unknown>;
      if (last) {
        if (!(part in obj)) obj[part] = 0;
        break;
      }
      if (typeof obj[part] !== "object" || obj[part] === null) obj[part] = nextIsArray ? [] : {};
      node = obj[part] as Record<string, unknown>;
    }
  }
  return rootObj;
}
const EPISODE_SKELETON = skeleton(EPISODE_KEYS);
const RECORD_SKELETON = skeleton(RECORD_KEYS);

/**
 * Runs the differential over `configs`: checks, main refusals, main-refuses/head-passes (`lost`),
 * and main-passes/head-refuses on clean content (`gained`, round 3 D2): the episode and record
 * skeletons above, `[episode export on the episode skeleton, U on both skeletons]`.
 */
function differential(configs: readonly Config[]) {
  let checks = 0;
  const mainRefuses: Counts = [0, 0, 0, 0];
  const lost: Counts = [0, 0, 0, 0];
  const gained: [number, number] = [0, 0];
  for (const cfg of configs) {
    const main = mainNeedles(cfg);
    const head = headSurfaces(cfg);
    checks += 3;
    if (head.episode(EPISODE_SKELETON)) gained[0]++;
    if (head.u(EPISODE_SKELETON)) gained[1]++;
    if (head.uRecord(RECORD_SKELETON)) gained[1]++;
    for (const v of valuesFor(cfg, [...main.exporters, ...main.q])) {
      const mainExp = holdsAny(v, main.exporters);
      const mainQ = holdsAny(v, main.q);
      for (const [, shape] of FIELDS) {
        checks += 2;
        if (mainExp) {
          mainRefuses[0]++;
          mainRefuses[1]++;
          if (!head.episode(shape(v))) lost[0]++;
          if (!head.u(shape(v))) lost[1]++;
        }
      }
      checks += 2;
      if (mainExp) {
        mainRefuses[2]++;
        if (!head.release(v)) lost[2]++;
      }
      if (mainQ) {
        mainRefuses[3]++;
        if (!head.q(v)) lost[3]++;
      }
    }
  }
  return { checks, mainRefuses, lost, gained };
}

/** Every 2- to 4-letter piece of every key name of the episode and record schemas. */
function keyPieces(): string[] {
  const keys = new Set<string>();
  for (const p of [
    ...Object.keys(EPISODE_FIELD_TREATMENT),
    ...Object.keys(RECORD_FIELD_TREATMENT),
    ...EPISODE_KEYS,
    ...RECORD_KEYS,
  ])
    for (const k of p.replace(/\[\]/g, "").split(".")) if (k !== "$") keys.add(k.toLowerCase());
  const out = new Set<string>();
  for (const k of keys)
    for (let len = 2; len <= 4; len++)
      for (let i = 0; i + len <= k.length; i++) out.add(k.slice(i, i + len));
  return [...out].sort();
}

/** A deterministic PRNG (mulberry32), so the fuzz is the same on every run. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fuzzed names from the letters of the schema keys, so their pieces collide with keys. */
function fuzzNames(count: number, seed: number): string[] {
  const rand = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const letters = [..."taskfmilyverionScdpgubhTSVOéø"];
  const spaces = [" ", " ", "\t"];
  const inner = ["-", "–", "'", "’", "ʼ", ".", ""];
  const piece = () =>
    Array.from({ length: 1 + Math.floor(rand() * 5) }, () => pick(letters)).join("");
  const word = () => {
    const n = 1 + Math.floor(rand() * 3);
    let w = piece();
    for (let i = 1; i < n; i++) w += pick(inner) + piece();
    return w;
  };
  return Array.from({ length: count }, () => {
    const n = 1 + Math.floor(rand() * 3);
    let s = word();
    for (let i = 1; i < n; i++) s += pick(spaces) + word();
    return s;
  });
}

const PIECES = keyPieces();
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Configurations whose needles sit inside schema keys (round-1 D1's shapes, every piece). */
const KEY_CONFIGS: Config[] = [
  { lines: [`Ion ${LAST}`] }, // the pre-existing main case
  ...PIECES.flatMap((s): Config[] => [
    { lines: [FULL, cap(s)] },
    { lines: [`${s}.${LAST.toLowerCase()}`] },
    { lines: [`${FIRST}-${cap(s)} ${LAST}`] },
    { lines: [`${cap(s)} ${LAST}`] },
    { lines: [], account: `${s}.${LAST.toLowerCase()}` },
  ]),
];

const FUZZ_CONFIGS: Config[] = [
  ...fuzzNames(1000, 0x6092).map((n): Config => ({ lines: [n] })),
  ...fuzzNames(1000, 0x6093).map((n): Config => ({ lines: [], account: n })),
];

/** The differential and the real exports run thousands of checks: a minute each at most. */
const HEAVY = { timeout: 60_000 };

describe("#609 r2 D1: main's verdict implies the head's, on every surface", HEAVY, () => {
  it("each closed pattern field is checked on the episode export and U (the probe is not vacuous)", () => {
    const head = headSurfaces({ lines: [FULL] });
    for (const [path, shape] of FIELDS) {
      expect(head.episode(shape(`${LAST}2`)), path).toBe(true);
      expect(head.u(shape(`${LAST}2`)), path).toBe(true);
      expect(head.u(shape("plain-1")), path).toBe(false);
    }
  });

  it("U keys: a schema key holding a needle is not itself refused; any other key is, masked", () => {
    const head = headSurfaces({ lines: ["Sk"] });
    // `task` holds `sk`: the schema key is the format's vocabulary, not a value.
    expect(head.u({ task: { taskSetVersion: "plain-1" } })).toBe(false);
    // A key no schema names (only a hand-edited container has one) is checked, and reported as
    // `<key>`, never echoed.
    const strings = identityStrings({
      hostIdentity: false,
      identity: { user: "zz", host: "zz" },
      identityFile: identityFile([FULL]),
    });
    const found = uJoined({ task: { [`${LAST}2`]: "plain-1" } }, strings);
    expect(found.map((f) => f.path)).toEqual(["$.task.<key>"]);
  });

  it("schema-key needles: main refuses ⇒ head refuses, [episode, U, release, Q]", () => {
    expect(PIECES).toEqual(expect.arrayContaining(["as", "on", "le", "set", "ion"]));
    const r = differential(KEY_CONFIGS);
    expect(KEY_CONFIGS.length).toBeGreaterThan(1000);
    expect(r.checks).toBeGreaterThan(50_000);
    for (const n of r.mainRefuses) expect(n).toBeGreaterThan(0);
    expect(r.lost).toEqual([0, 0, 0, 0]);
    // Round 3, D2: and nothing clean that main passed is refused for a schema key's name.
    expect(r.gained).toEqual([0, 0]);
  });

  it("2,000 fuzzed names from schema-key letters (lines and host accounts): no loss", () => {
    const r = differential(FUZZ_CONFIGS);
    expect(r.checks).toBeGreaterThan(100_000);
    for (const n of r.mainRefuses) expect(n).toBeGreaterThan(0);
    expect(r.lost).toEqual([0, 0, 0, 0]);
    expect(r.gained).toEqual([0, 0]);
  });

  it("the clean skeletons hold every schema key path (the `gained` probe is not vacuous)", () => {
    const paths = (v: unknown) => {
      const out = new Set<string>();
      const walk = (n: unknown, p: string) => {
        if (Array.isArray(n)) for (const x of n) walk(x, `${p}[]`);
        else if (n !== null && typeof n === "object")
          for (const [k, x] of Object.entries(n)) {
            out.add(`${p}.${k}`);
            walk(x, `${p}.${k}`);
          }
      };
      walk(v, "$");
      return out;
    };
    expect([...paths(EPISODE_SKELETON)].sort()).toEqual(EPISODE_KEYS);
    expect([...paths(RECORD_SKELETON)].sort()).toEqual(RECORD_KEYS);
    // Number, boolean and object keys are there, under arrays too (round 3, D2).
    for (const p of [
      "$.harness.cost.outputTokens",
      "$.harness.cost.estimateUsd",
      "$.harness.timing.wallClockS",
      "$.actions.items[].seq",
      "$.observations.items[].afterAction",
      "$.simulated",
    ])
      expect(EPISODE_KEYS, p).toContain(p);
    for (const p of ["$.desktop.networkEnforced", "$.capture.size", "$.episode.file", "$.label"])
      expect(RECORD_KEYS, p).toContain(p);
    // With a key outside the schema, the same probe refuses (the probe can fail).
    const head = headSurfaces({ lines: [FULL] });
    expect(head.u({ ...EPISODE_SKELETON, [`${LAST}2`]: 0 })).toBe(true);
    expect(head.uRecord({ ...RECORD_SKELETON, desktop: { [`x${LAST}`]: 0 } })).toBe(true);
  });
});

describe("#609 r2 N1: the U exporter and validateContainer agree on the manifest", HEAVY, () => {
  const hygieneFor = (lines: readonly string[]) => ({
    hostIdentity: false,
    identity: { user: "zz", host: "zz" },
    identityFile: identityFile(lines),
  });
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const TWO = [...letters].flatMap((a) => [...letters].map((b) => `${a.toUpperCase()}${b}`));

  it("all 676 two-letter lines, clean candidate: exported ⇒ valid; fixed manifest strings exempt", () => {
    let exported = 0;
    let refused = 0;
    let disagree = 0;
    let keyPiecesClean = 0;
    for (const line of TWO) {
      const r = attempt(candidate(), hygieneFor([line]));
      if (r.refused === null) {
        exported++;
        if (r.valid.length > 0) disagree++;
        else if (PIECES.includes(line.toLowerCase())) keyPiecesClean++;
      } else refused++;
    }
    expect(exported + refused).toBe(676);
    expect(disagree).toBe(0);
    // #927 item 5: the counts #811 states, pinned. A schema change that moves them is seen here.
    expect(exported).toBe(634);
    expect(refused).toBe(42);
    // A line that sits inside a schema key (and nowhere in the candidate's values) exports and
    // validates: the key is the format's vocabulary, on episodes, records and the manifest.
    expect(keyPiecesClean).toBe(158);
    // Lines only inside the exporter's own manifest strings (its version, `records.jsonl`, the
    // episode format) export and validate.
    for (const line of ["Xp", "Js"]) {
      const r = attempt(candidate(), hygieneFor([line]));
      expect(r.refused, line).toBeNull();
      expect(r.valid, line).toEqual([]);
    }
    expect(exported).toBeGreaterThan(500);
  });

  it("a configured string in a manifest string that is NOT fixed (createdAt) refuses at export", () => {
    // `31` occurs only in the manifest's createdAt here: the exporter refuses before writing,
    // where it used to write a container its own validator then refused.
    const base = mkdtempSync(join(root, "u-"));
    const outDir = join(base, "ds");
    let caught: unknown = null;
    try {
      exportDataset([candidate()], {
        outDir,
        hygiene: hygieneFor(["31"]),
        now: () => new Date("2031-03-31T03:31:31.000Z"),
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ExportRefused);
    expect((caught as ExportRefused).code).toBe("LEAK");
    expect((caught as ExportRefused).where).toBe("manifest.json:$.createdAt");
    expect(existsSync(outDir)).toBe(false);
  });

  it("the exporter's fixed manifest vocabulary is exactly its schema keys and own constants", () => {
    expect(MANIFEST_FIXED.keys.has("$.files.records.jsonl")).toBe(true);
    expect(MANIFEST_FIXED.keys.has("$.counts.excluded")).toBe(true);
    expect([...MANIFEST_FIXED.values.keys()].sort()).toEqual([
      "$.episodeFormat.mirrorPinnedAt",
      "$.episodeFormat.schema",
      "$.exporter",
      "$.records[].label",
      "$.schema",
    ]);
    expect(MANIFEST_FIXED.values.get("$.exporter")).toEqual(new Set([EXPORTER_VERSION]));
    // A hand-edited container whose exporter is another string is still checked.
    const joined = identityStrings(hygieneFor(["Qj"]));
    const m = { exporter: "qj-tool/1" };
    expect(manifestIdentity(m, joined, MANIFEST_FIXED).map((x) => x.path)).toEqual(["$.exporter"]);
  });
});

describe(
  "#609 r2 D1: a real U export refuses what main refused (exportDataset + validateContainer)",
  HEAVY,
  () => {
    const lastLower = LAST.toLowerCase();
    /** Round 1's table, plus the pre-existing `Ion <Last>` case. */
    const TABLE: ReadonlyArray<readonly [string, Config, "family" | "taskSetVersion", string]> = [
      [
        "dotted line in `task`",
        { lines: [`as.${lastLower}`] },
        "taskSetVersion",
        `as.${lastLower}`,
      ],
      ["dotted line, hyphen form", { lines: [`as.${lastLower}`] }, "family", `as-${lastLower}`],
      ["2-character line `as`", { lines: [FULL, "as"] }, "taskSetVersion", `${LAST}2`],
      ["2-character line `On`", { lines: [FULL, "On"] }, "taskSetVersion", `${LAST}2`],
      ["hyphen part `set`", { lines: [`${FIRST}-Set ${LAST}`] }, "taskSetVersion", `${LAST}2`],
      [
        "host account `si.<last>`",
        { lines: [], account: `si.${lastLower}` },
        "taskSetVersion",
        `si.${lastLower}`,
      ],
      ["main's own case `Ion <Last>`", { lines: [`Ion ${LAST}`] }, "taskSetVersion", `${LAST}2`],
      ["control `<First> <Last>`", { lines: [FULL] }, "taskSetVersion", `${LAST}2`],
    ];

    function exportWith(cfg: Config, field: "family" | "taskSetVersion", value: string) {
      const base = candidate().episode;
      const hygiene = {
        hostIdentity: false,
        identity: { user: cfg.account ?? "zz", host: "zz" },
        identityFile: identityFile(cfg.lines),
      };
      const c = candidate({
        task: {
          id: "task-1",
          family: field === "family" ? value : "calc-record-edit",
          taskSetVersion: field === "taskSetVersion" ? value : null,
          faultClass: null,
          instruction: "Set the cell.",
          instructionSha256: base.task.instructionSha256,
          fixtureSha256: base.task.fixtureSha256,
        },
      });
      return attempt(c, hygiene);
    }

    it.each(TABLE)("%s: refused LEAK, the value never written", (_label, cfg, field, value) => {
      const r = exportWith(cfg, field, value);
      expect(r.refused?.code).toBe("LEAK");
      expect(r.written.includes(value)).toBe(false);
    });

    it("every schema-key piece beside a full name: `<Last>2` in each task field is refused", () => {
      let exports = 0;
      let passed = 0;
      const taskKeys = ["task", "family", "tasksetversion", "faultclass"];
      for (const s of PIECES.filter((p) => taskKeys.some((k) => k.includes(p)))) {
        for (const [field, value] of [
          ["taskSetVersion", `${LAST}2`],
          ["family", `${lastLower}2`],
        ] as const) {
          exports++;
          const r = exportWith({ lines: [FULL, cap(s)] }, field, value);
          if (r.refused?.code !== "LEAK" || r.written.includes(value)) passed++;
        }
      }
      expect(exports).toBeGreaterThan(60);
      expect(passed).toBe(0);
    });
  },
);

describe("#609 r3 D2: U's schema keys come from the JSON schemas, every type", HEAVY, () => {
  const hygieneFor = (lines: readonly string[]) => ({
    hostIdentity: false,
    identity: { user: "zz", host: "zz" },
    identityFile: identityFile(lines),
  });

  /** Each key name of both schemas, and each 2- to 4-letter piece of it, as a line. */
  const KEY_LINES = (() => {
    const out = new Set<string>();
    for (const p of [...EPISODE_KEYS, ...RECORD_KEYS]) {
      const k = p.replace(/\[\]/g, "").split(".").at(-1) as string;
      out.add(k);
      const f = k.toLowerCase();
      for (let len = 2; len <= 4; len++)
        for (let i = 0; i + len <= f.length; i++) out.add(cap(f.slice(i, i + len)));
    }
    return [...out].sort();
  })();

  /** The clean candidate's container, exported with nothing configured. */
  const clean = (() => {
    const base = mkdtempSync(join(root, "u-clean-"));
    const dir = join(base, "ds");
    exportDataset([candidate()], { outDir: dir, hygiene: hygieneFor([]) });
    const file = readdirSync(join(dir, "episodes"))[0] as string;
    return {
      dir,
      episode: JSON.parse(readFileSync(join(dir, "episodes", file), "utf8")) as unknown,
      record: JSON.parse(readFileSync(join(dir, "records.jsonl"), "utf8").trim()) as unknown,
      manifest: JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as unknown,
    };
  })();

  /** Every string VALUE (not key) of a JSON value, and of the raw candidate episode. */
  function stringValues(v: unknown, into: string[] = []): string[] {
    if (typeof v === "string") into.push(v);
    else if (Array.isArray(v)) for (const x of v) stringValues(x, into);
    else if (v !== null && typeof v === "object")
      for (const x of Object.values(v)) stringValues(x, into);
    return into;
  }
  const CLEAN_VALUES = [
    ...stringValues(clean.episode),
    ...stringValues(clean.record),
    ...stringValues(clean.manifest),
    ...stringValues(candidate().episode),
  ]
    // A digest is not checked (a content address, never input), so it excludes no line.
    .filter(
      (v) => !/^(h-[0-9a-f]{60}|[0-9a-f]{64}|(episodes|blobs)\/[0-9a-f]{64}\.[a-z]+)$/.test(v),
    )
    .map(identityFold);
  const heldByValue = (line: string) => CLEAN_VALUES.some((v) => v.includes(identityFold(line)));

  /** The same value with every string leaf blanked: only a key can hold a configured string. */
  function blanked(v: unknown): unknown {
    if (typeof v === "string") return "";
    if (Array.isArray(v)) return v.map(blanked);
    if (v !== null && typeof v === "object")
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, blanked(x)]));
    return v;
  }

  it("(a) every key path of both schemas: its name and each piece, clean candidate exports AND validates", () => {
    // A line with a digit (`56` of `sha256`) can sit in the manifest's `createdAt`, which is the
    // clock's time, so it is left to the keys-only test below.
    const keyOnly = KEY_LINES.filter((l) => !heldByValue(l) && !/[0-9]/.test(l));
    const failed: string[] = [];
    for (const line of keyOnly) {
      const r = attempt(candidate(), hygieneFor([line]));
      if (r.refused !== null || r.valid.length > 0) failed.push(line);
    }
    // #927 item 5: pinned, not bounded.
    expect(KEY_LINES.length).toBe(973);
    // Lines that also sit in a clean checked VALUE (`ORACLE_PASS`, `calc-record-edit`, the
    // grader's version, the arm) are refused for that value, as before: a value is checked. The
    // rest sit only in schema keys, and every one of them exports and validates.
    expect(keyOnly.length).toBe(707);
    expect(failed).toEqual([]);
  });

  it("(a) every line, keys only: nothing in the clean container's schema keys is refused", () => {
    const ep = blanked(clean.episode);
    const rec = blanked(clean.record);
    const man = blanked(clean.manifest);
    const failed: string[] = [];
    for (const line of KEY_LINES) {
      const joined = identityStrings(hygieneFor([line]));
      if (
        uJoined(ep, joined).length > 0 ||
        uJoined(rec, joined, "record").length > 0 ||
        manifestIdentity(man, joined, MANIFEST_FIXED).length > 0
      )
        failed.push(line);
    }
    expect(failed).toEqual([]);
    // Not vacuous: the same lines are found in a key the schema does not name.
    const joined = identityStrings(hygieneFor(["outputTokens"]));
    expect(uJoined({ ...(ep as object), harness: { cost: { outputTokens: 0 } } }, joined)).toEqual(
      [],
    );
    // At a path the schema does not name, the same key name is not a schema key.
    expect(uJoined({ ...(ep as object), harness: { outputTokens: 0 } }, joined)).toEqual([
      { kind: expect.any(String), path: "$.harness.<key>" },
    ]);
    expect(uJoined({ ...(ep as object), extra: { outputTokens: 0 } }, joined)).toEqual([
      { kind: expect.any(String), path: "$.extra.<key>" },
    ]);
  });

  it("(b) a full name whose given name sits in a non-string key exports and validates", () => {
    const lastLower = LAST.toLowerCase();
    for (const given of ["Ken", "Tim", "Wall", "Clock", "Seq", "Flag"]) {
      const line = `${given} ${LAST}`;
      const r = attempt(candidate(), hygieneFor([line]));
      expect(r.refused, line).toBeNull();
      expect(r.valid, line).toEqual([]);
      // ...and the values under those keys are still checked: the surname still refuses.
      const base = candidate().episode;
      const leaked = attempt(
        candidate({
          task: {
            id: "task-1",
            family: "calc-record-edit",
            taskSetVersion: `${lastLower}2`,
            faultClass: null,
            instruction: "Set the cell.",
            instructionSha256: base.task.instructionSha256,
            fixtureSha256: base.task.fixtureSha256,
          },
        }),
        hygieneFor([line]),
      );
      expect(leaked.refused?.code, line).toBe("LEAK");
      expect(leaked.written.includes(`${lastLower}2`), line).toBe(false);
    }
  });

  it("(c) a hand-edited key NOT in the schema that holds a configured string is still refused", () => {
    const joined = identityStrings(hygieneFor([`Ken ${LAST}`]));
    const ep = clean.episode as Record<string, Record<string, unknown>>;
    const rec = clean.record as Record<string, Record<string, unknown>>;
    // Next to a non-string schema key, under an array item, at the top, and in a record.
    const harness = ep.harness as Record<string, Record<string, unknown>>;
    const editedCost = {
      ...ep,
      harness: { ...harness, cost: { ...harness.cost, [`${LAST}Tokens`]: 1 } },
    };
    expect(uJoined(editedCost, joined).map((x) => x.path)).toEqual(["$.harness.cost.<key>"]);
    const actions = ep.actions as { items: Array<Record<string, unknown>> };
    const editedItem = {
      ...ep,
      actions: { ...actions, items: [{ ...actions.items[0], [`ken${LAST}`]: 0 }] },
    };
    expect(uJoined(editedItem, joined).map((x) => x.path)).toEqual(["$.actions.items[0].<key>"]);
    expect(uJoined({ ...ep, [LAST]: 0 }, joined).map((x) => x.path)).toEqual(["$.<key>"]);
    const editedRec = { ...rec, desktop: { ...rec.desktop, [`${LAST}Enforced`]: true } };
    expect(uJoined(editedRec, joined, "record").map((x) => x.path)).toEqual(["$.desktop.<key>"]);
    // A schema key in the WRONG place (a record key inside an episode) is not a schema key there.
    expect(
      uJoined({ ...ep, networkEnforced: 0 }, identityStrings(hygieneFor(["Enforced"]))),
    ).toEqual([{ kind: expect.any(String), path: "$.<key>" }]);
    // And `validateContainer` refuses the hand-edited container. #927 item 2: by its SCHEMA, for
    // the edited key (rewriting the file alone gives `EPISODE_HASH`, which proves nothing about
    // the key).
    const edited = join(clean.dir, "..", "edited");
    cpSync(clean.dir, edited, { recursive: true });
    const file = readdirSync(join(edited, "episodes"))[0] as string;
    writeFileSync(join(edited, "episodes", file), JSON.stringify(editedCost));
    const problems = validateContainer(edited, hygieneFor([`Ken ${LAST}`]));
    expect(problems).toContain(
      `EPISODE_SCHEMA episodes/${file}:$.harness.cost additionalProperties`,
    );
    // The unedited container is valid, so the schema line is the edit's.
    expect(validateContainer(clean.dir, hygieneFor([`Ken ${LAST}`]))).toEqual([]);
  });

  it("(d) a key at the OTHER table's schema path is not a schema key there (#927 item 1)", () => {
    const ep = clean.episode as Record<string, unknown>;
    const rec = clean.record as Record<string, unknown>;
    // The paths are a schema path of one table and of that table only.
    expect(RECORD_KEYS).toContain("$.desktop.networkEnforced");
    expect(EPISODE_KEYS).not.toContain("$.desktop.networkEnforced");
    expect(EPISODE_KEYS).toContain("$.harness.cost.outputTokens");
    expect(RECORD_KEYS).not.toContain("$.harness.cost.outputTokens");
    // A record's key inside an episode, at the record's own path: refused, masked.
    const enforced = identityStrings(hygieneFor(["Enforced"]));
    expect(uJoined({ ...ep, desktop: { networkEnforced: true } }, enforced)).toEqual([
      { kind: expect.any(String), path: "$.desktop.<key>" },
    ]);
    // ...and the same key in the record, where the schema names it, is not.
    expect(uJoined(rec, enforced, "record")).toEqual([]);
    // An episode's key inside a record, at the episode's own path: refused, masked.
    const tokens = identityStrings(hygieneFor(["outputTokens"]));
    expect(uJoined({ ...rec, harness: { cost: { outputTokens: 1 } } }, tokens, "record")).toEqual([
      { kind: expect.any(String), path: "$.harness.cost.<key>" },
    ]);
    expect(uJoined(ep, tokens)).toEqual([]);
  });
});

describe("#927 item 3: a key is one segment; a key holding `.` or `[` is never a schema path", () => {
  const hygieneFor = (lines: readonly string[]) => ({
    hostIdentity: false,
    identity: { user: "zz", host: "zz" },
    identityFile: identityFile(lines),
  });
  /** A digits-only configured string: only digits could ride a bracketed key before. */
  const DIGITS = identityStrings(hygieneFor(["31"]));

  it("the templated key paths are one quoted segment per key", () => {
    expect(EPISODE_SCHEMA_KEY_TEMPLATES.has('$."actions"."items"[]."seq"')).toBe(true);
    expect(RECORD_SCHEMA_KEY_TEMPLATES.has('$."desktop"."networkEnforced"')).toBe(true);
    expect(MANIFEST_FIXED.keyTemplates.has('$."files"."records.jsonl"')).toBe(true);
    expect(MANIFEST_FIXED.keyTemplates.has('$."files"."records"."jsonl"')).toBe(false);
    // The same set of key paths as the readable form, each schema.
    for (const [schema, plain] of [
      [episodeMirrorSchema, EPISODE_KEYS],
      [datasetRecordSchema, RECORD_KEYS],
    ] as const)
      expect(
        [...schemaKeyTemplates(schema)]
          .map((t) => t.replace(/\."((?:[^"\\]|\\.)*)"/g, (_m, k: string) => `.${k}`))
          .sort(),
      ).toEqual(plain);
  });

  it("episode: a key `items[31].seq` under `$.actions` is checked and reported as `<key>`", () => {
    const ep = { actions: { "items[31].seq": 0 } };
    expect(uJoined(ep, DIGITS)).toEqual([{ kind: expect.any(String), path: "$.actions.<key>" }]);
    // The real item at the real schema path is not a key leaf at all.
    expect(uJoined({ actions: { items: [{ seq: 31 }] } }, DIGITS)).toEqual([]);
  });

  it("episode: a dotted key spelling a schema path, holding a configured string, is checked", () => {
    const cost = identityStrings(hygieneFor(["Cost"]));
    expect(uJoined({ "harness.cost": { outputTokens: 0 } }, cost)).toEqual([
      { kind: expect.any(String), path: "$.<key>" },
    ]);
    // The real nesting is the schema's key and is not checked.
    expect(uJoined({ harness: { cost: { outputTokens: 0 } } }, cost)).toEqual([]);
  });

  it("record: a bracketed or dotted key templating onto a schema path is checked", () => {
    const enforced = identityStrings(hygieneFor(["Enforced"]));
    expect(uJoined({ "desktop.networkEnforced": true }, enforced, "record")).toEqual([
      { kind: expect.any(String), path: "$.<key>" },
    ]);
    expect(uJoined({ desktop: { networkEnforced: true } }, enforced, "record")).toEqual([]);
  });

  it("manifest (round 2's N9): `records[31].label` is checked; the real `records.jsonl` key is exempt", () => {
    expect(manifestIdentity({ "records[31].label": "positive" }, DIGITS, MANIFEST_FIXED)).toEqual([
      { kind: expect.any(String), path: "$.<key>" },
    ]);
    // `Js` sits in the manifest's real key `records.jsonl` under `files`: exempt there...
    const js = identityStrings(hygieneFor(["Js"]));
    expect(
      manifestIdentity({ files: { "records.jsonl": "0".repeat(64) } }, js, MANIFEST_FIXED),
    ).toEqual([]);
    // ...but the two keys `records` and `jsonl` are not that schema key.
    expect(manifestIdentity({ files: { records: { jsonl: 1 } } }, js, MANIFEST_FIXED)).toEqual([
      { kind: expect.any(String), path: "$.files.records.<key>" },
    ]);
  });
});

describe("#609 r3 N7, N8: the dotted-key guard and the manifest's key and constant rules", () => {
  const hygieneFor = (lines: readonly string[]) => ({
    hostIdentity: false,
    identity: { user: "zz", host: "zz" },
    identityFile: identityFile(lines),
  });

  it("N7: a dotted key spelling a schema path is an open string (the key guard holds)", () => {
    // Its text fits the schema path's own pattern, so without the key guard it would pass.
    expect(openEpisodeStrings({ "gate.oracle.version": "v1" })).toEqual(["$.<key>"]);
  });

  it("N8: a manifest key the schema does not name, holding a configured string, is refused", () => {
    const joined = identityStrings(hygieneFor([`Ken ${LAST}`]));
    expect(
      manifestIdentity({ [`${LAST}s`]: 1 }, joined, MANIFEST_FIXED).map((x) => x.path),
    ).toEqual(["$.<key>"]);
    expect(
      manifestIdentity({ counts: { [`x${LAST}`]: 1 } }, joined, MANIFEST_FIXED).map((x) => x.path),
    ).toEqual(["$.counts.<key>"]);
  });

  it("N8: a manifest schema key under `records[]` is exempt by its templated path", () => {
    // `Ep` sits in `episodeId`, `abe` in `label`: both are keys of `records[]` items.
    for (const line of ["Ep", "Abe"]) {
      const joined = identityStrings(hygieneFor([line]));
      const m = {
        records: [{ episodeId: "0".repeat(64), label: "positive", sha256: "0".repeat(64) }],
      };
      expect(manifestIdentity(m, joined, MANIFEST_FIXED), line).toEqual([]);
      // The same key outside `records[]` is not a schema key there.
      expect(manifestIdentity({ episodeIdx: 1, labels: 1 }, joined, MANIFEST_FIXED).length).toBe(1);
    }
  });

  it("N8: a fixed manifest constant is exempt only at its own path", () => {
    const joined = identityStrings(hygieneFor(["Xp"]));
    // At its own path, the exporter's version is fixed vocabulary.
    expect(manifestIdentity({ exporter: EXPORTER_VERSION }, joined, MANIFEST_FIXED)).toEqual([]);
    // At another path it is checked like any string.
    expect(
      manifestIdentity({ schema: EXPORTER_VERSION }, joined, MANIFEST_FIXED).map((x) => x.path),
    ).toEqual(["$.schema"]);
    expect(
      manifestIdentity({ episodeFormat: { schema: EXPORTER_VERSION } }, joined, MANIFEST_FIXED).map(
        (x) => x.path,
      ),
    ).toEqual(["$.episodeFormat.schema"]);
  });
});
