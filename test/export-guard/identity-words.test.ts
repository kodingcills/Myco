/**
 * #603 round 2: the claims the round-1 verdict found unexecuted, now executed.
 *
 *  - D2: the single-word rule (and the fold) is IDENTICAL on the episode export, track U and Q;
 *    for whole strings Q is STRICTER (a 2-character configured string, the first dotted label of
 *    a configured string, no generic-account exemption). Booleans `[episode, U, Q]` pin both.
 *  - D1: no exporter writes the dataset README; the docs say publishing it is a manual step.
 *  - Nit 1: the needle cache follows the list's CONTENT, so a list mutated after first use is
 *    matched against its new entries.
 *  - Nit 2: a configured name separated by NBSP, tab or another Unicode space is split into
 *    words (kills "split on space only"), and format characters (ZWJ, ZWSP, soft hyphen, word
 *    joiner) planted in a value are dropped by the fold (kills "format characters kept").
 *
 * #609 (follow-ups from #603), booleans `[episode, U, release, Q]`:
 *  - item 1: one rule for configured strings on every surface (whole from 2, first dotted label
 *    from 2, words of 3+); only the HOST sources differ (Q adds generic accounts);
 *  - item 2: hyphens and apostrophes also split words (the whole word stays a needle); in the
 *    strongest reading, a string WITHOUT whitespace too (a lone `Jean-Luc` line, an account),
 *    except a host name, which stays one word;
 *  - nothing refused before can now pass: every needle of main's rule (a frozen copy) is covered
 *    by a new one, over 3,000 fuzzed names, and no line with a needle is dropped at the source;
 *  - item 3: one `GENERIC_ACCOUNTS`, in `src/export-guard`, re-exported; any other copy in `src`
 *    (TIF-98's leak guard keeps one) is held to parity;
 *  - item 4: the verdict's nits 1-3 (cache replace and `wholeMin`, short-word whole needle, U's
 *    identity-file floor through its real config).
 *
 * Every planted value is a fake word built at run time; no value is printed (booleans compared).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  identityEntries as releaseEntries,
  scanFile,
} from "../../src/benchmark/release/package.ts";
import { joinedIdentity as uJoined } from "../../src/dataset/closed.ts";
import { GENERIC_ACCOUNTS as hygieneGeneric, identityStrings } from "../../src/dataset/hygiene.ts";
import { joinedIdentity as eJoined } from "../../src/episode/closed.ts";
import {
  GENERIC_ACCOUNTS as episodeGeneric,
  heldIdentity,
  type IdentityEntry,
  identityEntries,
} from "../../src/episode/identity.ts";
import {
  GENERIC_ACCOUNTS,
  HOST_NAME_CLASS,
  heldEntries,
  IDENTITY_WHOLE_MIN_CHARS,
  type IdentityPair,
  identityFold,
  identityNeedles,
} from "../../src/export-guard/identity-words.ts";
import { compileIdentity, MIN_IDENTITY } from "../../src/proof/identity.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
function identityFile(...lines: string[]): string {
  const d = mkdtempSync(join(tmpdir(), "myco-eg-iw-"));
  made.push(d);
  const p = join(d, "identity.txt");
  writeFileSync(p, `${lines.join("\n")}\n`);
  return p;
}

const FIRST = ["Qzx", "first"].join("");
const LAST = ["Qzx", "last"].join("");
const FULL = `${FIRST} ${LAST}`;
// Independent of the production separator set.
const LOOKALIKES = [0x2212, 0x2043, 0x02d7, 0x2796, 0x00ad].map((c) => String.fromCodePoint(c));
const MIXED_SEPARATOR_NAME = "Qj−Wv-X Zxlast";

/** The three surfaces' verdict on `value`, each configured exactly as an exporter would be. */
interface Config {
  readonly lines?: readonly string[];
  readonly account?: string;
  /** A host name source (no dots, 4+ characters): each surface's own host-name entry. */
  readonly host?: string;
}
type Verdicts = [boolean, boolean, boolean, boolean];
const ALL: Verdicts = [true, true, true, true];
const NONE: Verdicts = [false, false, false, false];

/** `[episode, U, release, Q]`: each surface's verdict on `value`, configured as an exporter is. */
function surfaces(value: string, cfg: Config): Verdicts {
  const file = cfg.lines === undefined ? undefined : identityFile(...cfg.lines);
  // Episode export: identity file lines and extra accounts; a closed field is refused on a hit.
  const eEntries = identityEntries({
    identityFile: file,
    users: cfg.account === undefined ? [] : [cfg.account],
    hosts: cfg.host === undefined ? [] : [cfg.host],
  });
  const episode = eJoined({ task: { taskSetVersion: value } }, eEntries).length > 0;
  // Track U: the same configuration through its hygiene options.
  const hygiene = {
    hostIdentity: false,
    identity: { user: cfg.account ?? "zz", host: cfg.host ?? "zz" },
    ...(file === undefined ? {} : { identityFile: file }),
  };
  const uStrings = identityStrings(hygiene);
  const u = uJoined({ task: { taskSetVersion: value } }, uStrings).length > 0;
  // Release packaging: the same hygiene options; one finding in a file's line refuses the build.
  const bundled = { path: "f.txt", bytes: new TextEncoder().encode(value) };
  const release = scanFile(bundled, releaseEntries({ hygiene }), { hygiene }).length > 0;
  // Q: every configured string and account is a name; a host name is a `hostnames` entry.
  const q =
    compileIdentity({
      names: [...(cfg.lines ?? []), ...(cfg.account === undefined ? [] : [cfg.account])],
      homes: [],
      hostnames: cfg.host === undefined ? [] : [cfg.host],
    }).hit(value) !== null;
  return [episode, u, release, q];
}

describe("#609 item 1: one rule for configured strings on every surface", () => {
  it("the single-word rule is identical: each word of 3+ characters is held on all four", () => {
    for (const v of [
      `${FIRST.toLowerCase()}_trial`,
      `${LAST}2`,
      `xx${FIRST.toLowerCase()}`,
      `run${LAST.toUpperCase()}`,
    ])
      expect(surfaces(v, { lines: [FULL] })).toEqual(ALL);
    // A 2-character word of a full name is looked for alone on none of them.
    const two = ["Z", "k"].join("");
    expect(surfaces(`${two.toLowerCase()}_trial`, { lines: [`${two} ${LAST}`] })).toEqual(NONE);
  });

  it("a whole configured string of 2 characters is held on all four; 1 character on none", () => {
    const two = ["Q", "j"].join("");
    expect(surfaces(`${two.toLowerCase()}_t`, { lines: [two] })).toEqual(ALL);
    expect(surfaces("q_t", { lines: ["Q"] })).toEqual(NONE);
  });

  it("the first dotted label of a configured string is held on all four", () => {
    const dotted = `${FIRST.toLowerCase()}.${LAST.toLowerCase()}`;
    expect(surfaces(`${FIRST.toLowerCase()}_t`, { lines: [dotted] })).toEqual(ALL);
    // The whole dotted string, in any joined form, is held on all four.
    expect(surfaces(`${FIRST}${LAST}`, { lines: [dotted] })).toEqual(ALL);
    // The first label only: the second label alone is not a needle of a dotted string.
    expect(surfaces(`${LAST.toLowerCase()}_t`, { lines: [dotted] })).toEqual(NONE);
    // A 2-character first label is held; a 1-character one is not looked for alone.
    const two = ["q", "j"].join("");
    expect(surfaces(`${two}_t`, { lines: [`${two}.${LAST.toLowerCase()}`] })).toEqual(ALL);
    expect(surfaces("q_t", { lines: [`q.${LAST.toLowerCase()}`] })).toEqual(NONE);
  });

  it("a host ACCOUNT is a source difference, not a matching one: generic ones only on Q", () => {
    expect(surfaces("runner7", { account: "runner" })).toEqual([false, false, false, true]);
    // A non-generic account is held on all four.
    const acct = ["qzx", "acct"].join("");
    expect(surfaces(`${acct}7`, { account: acct })).toEqual(ALL);
    // A configured identity-file line is never exempted as generic, on any surface.
    expect(surfaces("runner7", { lines: ["runner"] })).toEqual(ALL);
  });

  it("every surface passes the shared floor (no surface keeps its own copy of the number)", () => {
    const root = join(import.meta.dirname, "..", "..");
    expect(IDENTITY_WHOLE_MIN_CHARS).toBe(2);
    expect(MIN_IDENTITY).toBe(IDENTITY_WHOLE_MIN_CHARS);
    for (const f of [
      "src/episode/identity.ts",
      "src/dataset/closed.ts",
      "src/dataset/hygiene.ts",
      "src/benchmark/release/package.ts",
      "src/proof/identity.ts",
    ])
      expect(readFileSync(join(root, f), "utf8").includes("IDENTITY_WHOLE_MIN_CHARS"), f).toBe(
        true,
      );
  });
});

describe("#609 item 2: hyphens and apostrophes split the words of a full name", () => {
  const A = ["Qzx", "jean"].join("");
  const B = ["Qzx", "luc"].join("");
  const HYPHENS = ["-", "‐", "‑", "–", "—", "﹣", "－"];
  const APOSTROPHES = ["'", "‘", "’", "ʼ", "＇"];

  it("with `A-B X` configured, `a_t` and `b_t` are held on all four, for every dash", () => {
    for (const [i, h] of HYPHENS.entries()) {
      const name = `${A}${h}${B} ${LAST}`;
      for (const v of [`${A.toLowerCase()}_t`, `${B.toUpperCase()}2`])
        expect(surfaces(v, { lines: [name] }), `dash ${i}`).toEqual(ALL);
    }
  });

  it("with `A'B X` configured, `b_t` is held on all four, for every apostrophe", () => {
    for (const [i, ap] of APOSTROPHES.entries()) {
      const name = `${A}${ap}${B} ${LAST}`;
      for (const v of [`${A.toLowerCase()}_t`, `xx${B.toLowerCase()}`])
        expect(surfaces(v, { lines: [name] }), `apostrophe ${i}`).toEqual(ALL);
    }
  });

  it("round 2, N3: every part of a THREE-part word is held on all four, any separator mix", () => {
    const C = ["Qzx", "marc"].join("");
    for (const [i, [s1, s2]] of [
      ["-", "-"],
      ["'", "-"],
      ["–", "’"],
    ].entries()) {
      const name = `${A}${s1}${B}${s2}${C} ${LAST}`;
      for (const v of [`${A.toLowerCase()}_t`, `${B}2`, `xx${C.toLowerCase()}`])
        expect(surfaces(v, { lines: [name] }), `mix ${i}`).toEqual(ALL);
    }
  });

  it("round 2, N5: the other apostrophe-like characters split too, on all four", () => {
    // Grave and acute accents, prime, reversed quote, and the modifier letters and script marks
    // used as apostrophes: U+0060 U+00B4 U+2032 U+201B U+02BB U+02B9 U+02BE U+02BF U+A78C
    // U+055A U+05F3. Written as code points so a dropped one is a visible diff here.
    const more = [0x60, 0xb4, 0x2032, 0x201b, 0x2bb, 0x2b9, 0x2be, 0x2bf, 0xa78c, 0x55a, 0x5f3];
    for (const cp of more) {
      const name = `${A}${String.fromCodePoint(cp)}${B} ${LAST}`;
      for (const v of [`${A.toLowerCase()}_t`, `xx${B.toLowerCase()}`])
        expect(surfaces(v, { lines: [name] }), `U+${cp.toString(16)}`).toEqual(ALL);
      // The joined whole stays a needle (the modifier letters are letters the fold keeps).
      expect(surfaces(`${A}${B}7`, { lines: [name] }), `U+${cp.toString(16)}`).toEqual(ALL);
    }
  });

  it("the joined whole is still held, and a 2-character part is not looked for alone", () => {
    const name = `${A}-${B} ${LAST}`;
    expect(surfaces(`${A}${B}${LAST}`, { lines: [name] })).toEqual(ALL);
    const two = ["Z", "k"].join("");
    expect(surfaces(`${two.toLowerCase()}_t`, { lines: [`${two}-${B} ${LAST}`] })).toEqual(NONE);
  });

  it("strongest reading: a lone `A-B` LINE (no whitespace) is split too, on all four", () => {
    // Before: a configured line without whitespace stayed one word, so `a_t` passed every surface.
    for (const [i, sep] of [...HYPHENS, ...APOSTROPHES].entries()) {
      const line = `${A}${sep}${B}`;
      for (const v of [`${A.toLowerCase()}_t`, `xx${B.toUpperCase()}2`])
        expect(surfaces(v, { lines: [line] }), `separator ${i}`).toEqual(ALL);
      // The joined whole stays a needle; a 2-character part is still not looked for alone.
      expect(surfaces(`${A}${B}7`, { lines: [line] }), `separator ${i}`).toEqual(ALL);
      const two = ["Z", "k"].join("");
      expect(surfaces(`${two.toLowerCase()}_t`, { lines: [`${two}${sep}${B}`] })).toEqual(NONE);
    }
    // A three-part lone line: every part.
    const C = ["Qzx", "marc"].join("");
    for (const v of [`${A}_t`, `${B.toLowerCase()}9`, `xx${C}`])
      expect(surfaces(v, { lines: [`${A}-${B}'${C}`] })).toEqual(ALL);
  });

  it("#609 r2 N1: hyphen look-alikes outside \\p{Pd} split too, on all four", () => {
    // U+2212 minus, U+2043 hyphen bullet, U+02D7 modifier minus, U+2796 heavy minus, U+00AD.
    for (const [i, sep] of LOOKALIKES.entries()) {
      for (const cfg of [{ lines: [`${A}${sep}${B}`] }, { lines: [`${A}${sep}${B} ${LAST}`] }]) {
        for (const v of [`${A.toLowerCase()}_t`, `xx${B.toUpperCase()}2`, `${A}${B}7`])
          expect(surfaces(v, cfg), `look-alike ${i}`).toEqual(ALL);
        expect(surfaces("run-1", cfg), `look-alike ${i}`).toEqual(NONE);
      }
      // A host name stays one word with a look-alike too.
      expect(surfaces(`${A.toLowerCase()}_t`, { host: `${A}${sep}MacBook` })).toEqual(NONE);
    }
  });

  it.each(["episode", "track U", "release", "Q"].map((surface, index) => ({ surface, index })))(
    "#609 r3: a mixed-separator fragment is still held on $surface",
    ({ index }) => {
      const cfg = { lines: [MIXED_SEPARATOR_NAME] };
      expect(surfaces("QJWV_trial", cfg)[index]).toBe(true);
      expect(surfaces("QJ_trial", cfg)[index]).toBe(false);
    },
  );

  it("strongest reading: an ACCOUNT without whitespace is split too, on all four", () => {
    const acct = `${A.toLowerCase()}-${B.toLowerCase()}`;
    expect(surfaces(`${B.toLowerCase()}_t`, { account: acct })).toEqual(ALL);
    expect(surfaces(`${A.toLowerCase()}_t`, { account: acct })).toEqual(ALL);
  });

  it("a HOST NAME without whitespace stays one word (its parts are common words)", () => {
    const host = `${A}-MacBook-Pro`;
    // The whole host name is held on all four ...
    expect(surfaces(`run-${host.toLowerCase()}-1`, { host })).toEqual(ALL);
    // ... but its parts are not looked for alone on any of them.
    for (const v of ["macbook_t", "pro_trial", `${A.toLowerCase()}_t`])
      expect(surfaces(v, { host })).toEqual(NONE);
    // The same string as a configured LINE is split (the line is a configured identity).
    expect(surfaces(`${A.toLowerCase()}_t`, { lines: [host] })).toEqual(ALL);
  });

  it("a word whose parts are each under 3 characters is still held whole (the split only adds)", () => {
    // `Al-Li X`: before #609 the word `alli` was a needle; splitting must not drop it.
    const P = ["Q", "j"].join("");
    const R = ["W", "v"].join("");
    for (const [i, sep] of [...HYPHENS, ...APOSTROPHES].entries()) {
      const name = `${P}${sep}${R} ${LAST}`;
      const joinedWord = `${P.toLowerCase()}${R.toLowerCase()}_t`;
      expect(surfaces(joinedWord, { lines: [name] }), `separator ${i}`).toEqual(ALL);
      // Neither 2-character part is looked for alone.
      expect(surfaces(`${P.toLowerCase()}_t`, { lines: [name] }), `separator ${i}`).toEqual(NONE);
    }
  });
});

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

/**
 * Frozen copy of #811's needle rule, with `splitLoneWord` for round 1's broader name rule.
 * Both use Unicode dashes and apostrophes, before the look-alike expansion.
 */
function needlesBeforeLookalikes(raw: string, wholeMin: number, splitLoneWord = false): string[] {
  const out: string[] = [];
  const add = (f: string, min: number) => {
    if (f.length >= min && !out.includes(f)) out.push(f);
  };
  add(identityFold(raw), wholeMin);
  const label = raw.split(".")[0];
  if (label !== undefined && label !== raw) add(identityFold(label), wholeMin);
  const words = raw.trim().split(/\s+/);
  const sep = new RegExp(`[\\p{Pd}${"'‘’‛ʼ＇`´′ʻʹʾʿꞌ՚׳"}]+`, "u");
  if (words.length > 1 || splitLoneWord)
    for (const w of words) {
      const parts = w.split(sep);
      for (const f of [w, parts.join(""), ...parts]) add(identityFold(f), 3);
    }
  return out;
}

/** Every old needle contains a new one, so any value an old needle held, a new one holds. */
const covered = (before: readonly string[], after: readonly string[]) =>
  before.every((o) => after.some((n) => o.includes(n)));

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

/** Synthetic configured strings: 1-3 words of 1-3 parts of 1-5 letters, mixed separators. */
function fuzzNames(count: number, seed: number, extraSeparators: readonly string[]): string[] {
  const rand = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const letters = [..."qzxjwvkQZXJWVKéøß"];
  const spaces = [" ", "  ", "\t", " ", " "];
  const inner = ["-", "‐", "–", "—", "－", "'", "’", "ʼ", "＇", ".", "_", "", ...extraSeparators];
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

describe("#609: nothing refused before can now pass", () => {
  const EXAMPLES = [
    `${["Q", "j"].join("")}-${["W", "v"].join("")} ${LAST}`,
    `${["Q", "j"].join("")}'${["W", "v"].join("")}`,
    `${FIRST}.${LAST}`,
    `${FIRST}-${LAST}`,
    FULL,
  ];
  const NAMES = [...EXAMPLES, ...fuzzNames(3000, 0x609, LOOKALIKES)];

  it("every needle of main's rule is covered by a needle of the new one, on every surface", () => {
    let episodeMisses = 0;
    let qMisses = 0;
    for (const name of NAMES) {
      const after = identityNeedles(name, IDENTITY_WHOLE_MIN_CHARS);
      // The episode export, U and release packaging matched whole strings from 3 before #609.
      if (!covered(needlesBefore609(name, 3), after)) episodeMisses++;
      if (!covered(qNeedlesBefore609(name), after)) qMisses++;
    }
    expect(episodeMisses).toBe(0);
    expect(qMisses).toBe(0);
  });

  it("item 2, strongest reading: only ADDS needles; a host name keeps #811's needles exactly", () => {
    let lost = 0;
    let hostChanged = 0;
    let added = 0;
    // Keep the original corpus for exact hostname parity. The expanded corpus below checks
    // inclusion because a multi-word host can gain needles from the round-2 separators.
    for (const name of [...EXAMPLES, ...fuzzNames(3000, 0x609, [])]) {
      const before = needlesBeforeLookalikes(name, IDENTITY_WHOLE_MIN_CHARS);
      const after = identityNeedles(name, IDENTITY_WHOLE_MIN_CHARS);
      if (!before.every((n) => after.includes(n))) lost++;
      if (after.length > before.length) added++;
      const host = identityNeedles(name, IDENTITY_WHOLE_MIN_CHARS, true);
      if (host.length !== before.length || !before.every((n) => host.includes(n))) hostChanged++;
    }
    expect(lost).toBe(0);
    expect(hostChanged).toBe(0);
    // The fuzz has lone hyphenated and apostrophe lines, so the reading changes something.
    expect(added).toBeGreaterThan(100);
  });

  it("#609 r3: the needle set contains every round-1 needle for names and hosts", () => {
    let lost = 0;
    for (const name of [MIXED_SEPARATOR_NAME, ...NAMES]) {
      for (const host of [false, true]) {
        const before = needlesBeforeLookalikes(name, IDENTITY_WHOLE_MIN_CHARS, !host);
        const after = identityNeedles(name, IDENTITY_WHOLE_MIN_CHARS, host);
        if (!before.every((needle) => after.includes(needle))) lost++;
      }
    }
    expect(lost).toBe(0);
  });

  it("no identity-file line with a needle is dropped at the source (episode, U, release)", () => {
    const file = identityFile(...NAMES);
    const episode = new Set(identityEntries({ identityFile: file }).map(([, raw]) => raw));
    const u = new Set(
      identityStrings({
        hostIdentity: false,
        identity: { user: "zz", host: "zz" },
        identityFile: file,
      })
        .filter(([k]) => k === "identity")
        .map(([, raw]) => raw),
    );
    let dropped = 0;
    for (const name of NAMES)
      if (identityNeedles(name, IDENTITY_WHOLE_MIN_CHARS).length > 0)
        if (!episode.has(name) || !u.has(name)) dropped++;
    expect(dropped).toBe(0);
  });
});

describe("#609 item 3: one GENERIC_ACCOUNTS, in src/export-guard", () => {
  const root = join(import.meta.dirname, "..", "..");
  const sorted = [...GENERIC_ACCOUNTS].sort();

  it("the episode export and U re-export the shared set and define no copy of their own", () => {
    expect(episodeGeneric).toBe(GENERIC_ACCOUNTS);
    expect(hygieneGeneric).toBe(GENERIC_ACCOUNTS);
    expect(sorted).toEqual([
      "admin",
      "codespace",
      "nobody",
      "node",
      "root",
      "runner",
      "ubuntu",
      "user",
      "vscode",
    ]);
    for (const f of ["src/episode/identity.ts", "src/dataset/hygiene.ts"])
      expect(readFileSync(join(root, f), "utf8").includes('"codespace"'), f).toBe(false);
  });

  /**
   * Every bracketed list of string literals (a `new Set([...])`, a plain array, any quote style)
   * that holds 3 or more of the shared names is a generic-account list (round 2, N2: the
   * round-1 test saw only a `new Set` holding `codespace`).
   */
  function accountLists(text: string): string[][] {
    const out: string[][] = [];
    for (const m of text.matchAll(/\[([^[\]]*)\]/g)) {
      const names = [...(m[1] ?? "").matchAll(/(["'`])([^"'`\n]*)\1/g)].map((n) => n[2] ?? "");
      if (names.filter((n) => GENERIC_ACCOUNTS.has(n)).length >= 3) out.push(names.sort());
    }
    return out;
  }

  it("the parity detector finds a drifted copy in any shape (self-test)", () => {
    const without = sorted.filter((n) => n !== "codespace");
    for (const drifted of [
      `const A = new Set([${without.map((n) => `"${n}"`).join(", ")}, "guest"]);`,
      `const B = [${sorted.map((n) => `'${n}'`).join(", ")}, "extra"] as const;`,
      `const C: readonly string[] = [\n  "root",\n  "runner",\n  "admin",\n];`,
    ]) {
      const lists = accountLists(drifted);
      expect(lists.length).toBe(1);
      expect(lists[0]).not.toEqual(sorted);
    }
    // An unrelated list naming one of them (a home path root) is not a generic-account list.
    expect(accountLists(`["home", "Users", "root", "tmp"]`)).toEqual([]);
  });

  it("parity: any other generic-account list in src holds exactly the shared names", () => {
    // TIF-98's leak guard (#816, `src/leak-guard/detect.ts`) keeps #560's list of its own; any
    // such copy must not drift from the shared one.
    const lists = new Map<string, string[][]>();
    for (const f of readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })) {
      if (!f.endsWith(".ts")) continue;
      const found = accountLists(readFileSync(join(root, "src", f), "utf8"));
      if (found.length > 0) lists.set(f, found);
    }
    expect([...lists.keys()]).toContain(join("export-guard", "identity-words.ts"));
    for (const [f, found] of lists) for (const names of found) expect(names, f).toEqual(sorted);
  });
});

describe("D1: the dataset README is published by hand, not by an exporter", () => {
  const root = join(import.meta.dirname, "..", "..");
  const srcFiles = (d: string): string[] =>
    readdirSync(join(root, d), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(root, d, f));

  it("no exporter (episode, U, Q) references a README", () => {
    for (const d of ["src/episode", "src/dataset", "src/proof"])
      for (const f of srcFiles(d)) expect(/readme/i.test(readFileSync(f, "utf8")), f).toBe(false);
  });

  it("the README and the two format docs say publishing it is a manual release step", () => {
    const readme = readFileSync(join(root, "docs/data/README.md"), "utf8");
    expect(readme).toContain("No exporter writes it");
    expect(readme).toContain("a manual step of the release");
    expect(readme).not.toMatch(/published beside every/);
    for (const doc of ["docs/data/episode-format.md", "docs/product/linux-scale.md"]) {
      const text = readFileSync(join(root, doc), "utf8").replace(/\s+/g, " ");
      expect(text, doc).toContain("no exporter writes that README");
      expect(text, doc).toContain("manual release step");
      expect(text, doc).not.toMatch(/README published beside/);
    }
  });

  it("the README states the one rule for configured strings and the host-source difference", () => {
    const readme = readFileSync(join(root, "docs/data/README.md"), "utf8").replace(/\s+/g, " ");
    expect(readme).not.toContain("The rule is the same on all three surfaces");
    // #609 item 1: the old "Q is stricter on whole strings" claim is gone with the difference.
    expect(readme).not.toContain("Q proof bundles are stricter");
    expect(readme).not.toContain("track U start at 3");
    expect(readme).toContain(
      "The rule for configured strings is the same on every export surface: the episode export, track U, release packaging and Q proof bundles.",
    );
    expect(readme).toContain("caught whole from 2 characters, and so is its first dotted label");
    expect(readme).toContain("Hyphens and apostrophes also separate words");
    expect(readme).toContain("a lone `Jean-Luc` line, or an account `jean-luc`, catches `jean_t`");
    expect(readme).toContain("Only the host name is never split into parts");
    expect(readme).not.toContain("In a name with a space in it, hyphens");
    expect(readme).toContain("exempt no account name");
  });

  it("the episode format and linux-scale docs state the #609 rule (floor 2, dotted label, splits)", () => {
    const text = (doc: string) => readFileSync(join(root, doc), "utf8").replace(/\s+/g, " ");
    const episode = text("docs/data/episode-format.md");
    expect(episode).toContain("at least 2 folded characters");
    expect(episode).toContain("also on hyphens and apostrophes");
    expect(episode).toContain("with or without whitespace (a lone `Jean-Luc` line");
    expect(episode).toContain("only a host name without whitespace (`my-box`) is one word");
    expect(episode).not.toContain("a string without whitespace (`my-box`) is one word");
    expect(episode).toContain("first dotted label from 2 characters");
    const linux = text("docs/product/linux-scale.md");
    expect(linux).toContain("Hyphens and apostrophes also separate words");
    expect(linux).toContain("with or without whitespace (a lone `Jean-Luc` line catches `jean_t`");
    expect(linux).not.toContain("In a string with whitespace in it, hyphens");
    expect(linux).toContain(
      "matched whole from 2 folded characters, and by its first dotted label",
    );
  });

  it("round 2: the README and linux-scale state the real-path lookup and the manifest exemption", () => {
    const text = (doc: string) => readFileSync(join(root, doc), "utf8").replace(/\s+/g, " ");
    const readme = text("docs/data/README.md");
    expect(readme).toContain(
      "a schema key that happens to contain a configured string (`task` contains `as`) hides nothing under it",
    );
    expect(readme).toContain("so it never writes a manifest its validator refuses");
    const linux = text("docs/product/linux-scale.md");
    expect(linux).toContain("a field is looked up by its real path");
    expect(linux).toContain(
      "the exporter checks every other manifest string by the same rule before writing",
    );
  });

  it("round 3: the README and linux-scale state the schema-key rule for episodes and records", () => {
    // Executed by test/export-guard/identity-verdicts.test.ts "#609 r3 D2" (a) and (c).
    const text = (doc: string) => readFileSync(join(root, doc), "utf8").replace(/\s+/g, " ");
    expect(text("docs/data/README.md")).toContain(
      "a key at a path the episode's or record's JSON schema names (of any type: string, number, boolean or object) is not itself checked",
    );
    expect(text("docs/product/linux-scale.md")).toContain(
      "a key at a path the episode's or record's JSON schema names, of any type, is not itself checked; a key at any other path is checked like a value",
    );
  });

  it("#927: the README gives the true reason for the schema-key rule and the one-segment match", () => {
    // Executed by test/export-guard/identity-verdicts.test.ts "#927 item 3".
    const text = (doc: string) => readFileSync(join(root, doc), "utf8").replace(/\s+/g, " ");
    const readme = text("docs/data/README.md");
    // A given episode holds fewer than the schema's key paths: "on every export" was loose.
    expect(readme).not.toContain("because the exporter writes it on every export");
    expect(readme).toContain(
      "its name is the format's own vocabulary, taken from the schema and never from input",
    );
    expect(readme).toContain(
      "a key that itself holds `.` or `[` (`items[31].seq`) is never taken for a schema path, in the manifest too",
    );
    expect(text("docs/product/linux-scale.md")).toContain(
      "a key is matched as one segment, so a key that holds `.` or `[` is never taken for a schema path",
    );
    const code = readFileSync(join(root, "src/dataset/closed.ts"), "utf8").replace(
      /\s*\n\s*\/\/\s*/g,
      " ",
    );
    expect(code).not.toContain("the exporter writes it on every export");
  });

  it("the shared module's comment states the same rule (verdict nit 4)", () => {
    const text = readFileSync(join(root, "src/export-guard/identity-words.ts"), "utf8").replace(
      /\s*\n\s*\*\s*/g,
      " ",
    );
    expect(text).toContain("ONE RULE FOR CONFIGURED STRINGS ON EVERY SURFACE");
    expect(text).not.toContain("The whole-string rule is not: Q is stricter");
  });
});

describe("nit 1: the needle cache follows the list's content", () => {
  const OTHER_FIRST = ["Qzx", "second"].join("");
  const OTHER = `${OTHER_FIRST} ${["Qzx", "third"].join("")}`;
  const word = (w: string) => `${w.toLowerCase()}_trial`;

  it("an entry pushed, replaced or removed after first use is honoured", () => {
    const list: IdentityPair[] = [["identity", FULL]];
    expect(heldEntries(word(FIRST), list, 3)).toEqual([0]);
    expect(heldEntries(word(OTHER_FIRST), list, 3)).toEqual([]);
    list.push(["identity", OTHER]);
    expect(heldEntries(word(OTHER_FIRST), list, 3)).toEqual([1]);
    list[0] = ["identity", ["Qzx", "fourth"].join("")];
    expect(heldEntries(word(FIRST), list, 3)).toEqual([]);
    expect(heldEntries(["qzx", "fourth"].join(""), list, 3)).toEqual([0]);
    list.pop();
    expect(heldEntries(word(OTHER_FIRST), list, 3)).toEqual([]);
  });

  it("#609 item 4: a NON-FIRST entry replaced at the same length is honoured", () => {
    const third = ["Qzx", "fifth"].join("");
    const list: IdentityPair[] = [
      ["identity", FULL],
      ["identity", OTHER],
    ];
    expect(heldEntries(word(OTHER_FIRST), list, 3)).toEqual([1]);
    list[1] = ["identity", third];
    expect(list.length).toBe(2);
    expect(heldEntries(word(OTHER_FIRST), list, 3)).toEqual([]);
    expect(heldEntries(word(third), list, 3)).toEqual([1]);
    expect(heldEntries(word(FIRST), list, 3)).toEqual([0]);
  });

  it("#609 item 4: one list used with two wholeMin values gives each its own needles", () => {
    const two = ["Q", "j"].join("");
    const list: IdentityPair[] = [["identity", two]];
    const v = `${two.toLowerCase()}_t`;
    expect(heldEntries(v, list, 2)).toEqual([0]);
    expect(heldEntries(v, list, 3)).toEqual([]);
    expect(heldEntries(v, list, 2)).toEqual([0]);
    expect(heldEntries(v, list, 3)).toEqual([]);
  });

  it("#609 item 2: an entry whose CLASS alone changes (to or from a host name) is honoured", () => {
    const lone = `${FIRST}-${LAST}`;
    const list: IdentityPair[] = [["identity", lone]];
    expect(heldEntries(word(LAST), list, 2)).toEqual([0]);
    list[0] = [HOST_NAME_CLASS, lone];
    expect(heldEntries(word(LAST), list, 2)).toEqual([]);
    expect(heldEntries(`${FIRST}${LAST}`, list, 2)).toEqual([0]);
    list[0] = ["username", lone];
    expect(heldEntries(word(LAST), list, 2)).toEqual([0]);
  });

  it("the same holds through a surface (the episode export's heldIdentity)", () => {
    const entries: IdentityEntry[] = [["identity", FULL]];
    expect(heldIdentity(word(OTHER_FIRST), entries)).toBeUndefined();
    entries.push(["identity", OTHER]);
    expect(heldIdentity(word(OTHER_FIRST), entries) !== undefined).toBe(true);
  });
});

describe("nit 2: separators of a configured name and format characters in a value", () => {
  const SEPARATORS = [" ", "\t", " ", "  ", " \t "];

  it("a name separated by NBSP, tab or another Unicode space is split into words", () => {
    for (const [i, sep] of SEPARATORS.entries()) {
      const name = `${FIRST}${sep}${LAST}`;
      const needles = identityNeedles(name, 3);
      expect(needles.includes(identityFold(FIRST)), `sep ${i}`).toBe(true);
      expect(needles.includes(identityFold(LAST)), `sep ${i}`).toBe(true);
      for (const v of [`${FIRST.toLowerCase()}_trial`, `${LAST}2`])
        expect(surfaces(v, { lines: [name] }), `sep ${i}`).toEqual(ALL);
    }
  });

  it("ZWJ, ZWSP, soft hyphen and word joiner inside a planted word are dropped by the fold", () => {
    const list: IdentityPair[] = [["identity", FULL]];
    for (const [i, fmt] of ["‍", "​", "­", "⁠"].entries()) {
      const v = `${FIRST.slice(0, 3)}${fmt}${FIRST.slice(3)}_trial`;
      expect(identityFold(v) === identityFold(`${FIRST}_trial`), `fmt ${i}`).toBe(true);
      expect(heldEntries(v, list, 3), `fmt ${i}`).toEqual([0]);
      expect(surfaces(v, { lines: [FULL] }), `fmt ${i}`).toEqual(ALL);
    }
  });
});

describe("#609 item 4: the verdict's nits 2 and 3", () => {
  it("nit 2: a multi-word name of only short words is held by its whole folded string", () => {
    const name = `${["Q", "j"].join("")} ${["W", "v"].join("")}`;
    expect(surfaces(`${["q", "j", "w", "v"].join("")}_t`, { lines: [name] })).toEqual(ALL);
    // Its words alone are under 3 characters, so neither is looked for alone.
    expect(surfaces(`${["q", "j"].join("")}_t`, { lines: [name] })).toEqual(NONE);
    expect(surfaces(`${["w", "v"].join("")}_t`, { lines: [name] })).toEqual(NONE);
  });

  it("nit 3: a 3- and a 2-character identity-file line are held on U through its real config", () => {
    for (const s of [["Q", "j", "w"].join(""), ["Q", "j"].join("")]) {
      const file = identityFile(s);
      const strings = identityStrings({
        hostIdentity: false,
        identity: { user: "zz", host: "zz" },
        identityFile: file,
      });
      expect(strings.some(([k, raw]) => k === "identity" && raw === s)).toBe(true);
      expect(uJoined({ task: { taskSetVersion: `${s.toLowerCase()}_t` } }, strings).length).toBe(1);
      expect(surfaces(`${s.toLowerCase()}_t`, { lines: [s] })).toEqual(ALL);
    }
    // A 1-character line is dropped at the source on U and the episode export.
    const file = identityFile("Q");
    expect(
      identityStrings({
        hostIdentity: false,
        identity: { user: "zz", host: "zz" },
        identityFile: file,
      }).length,
    ).toBe(identityStrings({ hostIdentity: false, identity: { user: "zz", host: "zz" } }).length);
  });
});
