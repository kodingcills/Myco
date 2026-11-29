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
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  identityEntries as releaseEntries,
  scanFile,
} from "../../src/benchmark/release/package.ts";
import {
  EPISODE_FIELD_TREATMENT,
  manifestIdentity,
  RECORD_FIELD_TREATMENT,
  joinedIdentity as uJoined,
} from "../../src/dataset/closed.ts";
import {
  EXPORTER_VERSION,
  ExportRefused,
  exportDataset,
  MANIFEST_FIXED,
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

/** Runs the differential over `configs`: checks, main refusals, and main-refuses/head-passes. */
function differential(configs: readonly Config[]) {
  let checks = 0;
  const mainRefuses: Counts = [0, 0, 0, 0];
  const lost: Counts = [0, 0, 0, 0];
  for (const cfg of configs) {
    const main = mainNeedles(cfg);
    const head = headSurfaces(cfg);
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
  return { checks, mainRefuses, lost };
}

/** Every 2- to 4-letter piece of every key name of the episode and record schemas. */
function keyPieces(): string[] {
  const keys = new Set<string>();
  for (const p of [...Object.keys(EPISODE_FIELD_TREATMENT), ...Object.keys(RECORD_FIELD_TREATMENT)])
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
  });

  it("2,000 fuzzed names from schema-key letters (lines and host accounts): no loss", () => {
    const r = differential(FUZZ_CONFIGS);
    expect(r.checks).toBeGreaterThan(100_000);
    for (const n of r.mainRefuses) expect(n).toBeGreaterThan(0);
    expect(r.lost).toEqual([0, 0, 0, 0]);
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
    // A line that sits inside a schema key (and nowhere in the candidate's values) exports and
    // validates: the key is the format's vocabulary, on episodes, records and the manifest.
    expect(keyPiecesClean).toBeGreaterThan(10);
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
