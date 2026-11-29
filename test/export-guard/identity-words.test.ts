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
 *  - item 2: in a name with whitespace, hyphens and apostrophes also split words;
 *  - item 3: one `GENERIC_ACCOUNTS`, in `src/export-guard`, re-exported;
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

/** The three surfaces' verdict on `value`, each configured exactly as an exporter would be. */
interface Config {
  readonly lines?: readonly string[];
  readonly account?: string;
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
  });
  const episode = eJoined({ task: { taskSetVersion: value } }, eEntries).length > 0;
  // Track U: the same configuration through its hygiene options.
  const hygiene = {
    hostIdentity: false,
    identity: { user: cfg.account ?? "zz", host: "zz" },
    ...(file === undefined ? {} : { identityFile: file }),
  };
  const uStrings = identityStrings(hygiene);
  const u = uJoined({ task: { taskSetVersion: value } }, uStrings).length > 0;
  // Release packaging: the same hygiene options; one finding in a file's line refuses the build.
  const bundled = { path: "f.txt", bytes: new TextEncoder().encode(value) };
  const release = scanFile(bundled, releaseEntries({ hygiene }), { hygiene }).length > 0;
  // Q: every configured string is a name.
  const q =
    compileIdentity({
      names: [...(cfg.lines ?? []), ...(cfg.account === undefined ? [] : [cfg.account])],
      homes: [],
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

  it("the joined whole is still held, and a 2-character part is not looked for alone", () => {
    const name = `${A}-${B} ${LAST}`;
    expect(surfaces(`${A}${B}${LAST}`, { lines: [name] })).toEqual(ALL);
    const two = ["Z", "k"].join("");
    expect(surfaces(`${two.toLowerCase()}_t`, { lines: [`${two}-${B} ${LAST}`] })).toEqual(NONE);
  });

  it("a string WITHOUT whitespace (a host or account shape) stays one word, as documented", () => {
    const hostShape = `${A.toLowerCase()}-${B.toLowerCase()}`;
    expect(surfaces(`${A.toLowerCase()}_t`, { lines: [hostShape] })).toEqual(NONE);
    expect(surfaces(`${A}${B}7`, { lines: [hostShape] })).toEqual(ALL);
  });
});

describe("#609 item 3: one GENERIC_ACCOUNTS, in src/export-guard", () => {
  it("the episode export and U re-export the shared set, and no other src file defines one", () => {
    expect(episodeGeneric).toBe(GENERIC_ACCOUNTS);
    expect(hygieneGeneric).toBe(GENERIC_ACCOUNTS);
    expect([...GENERIC_ACCOUNTS].sort()).toEqual([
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
    const root = join(import.meta.dirname, "..", "..");
    const definers = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => readFileSync(join(root, "src", f), "utf8").includes('"codespace"'));
    expect(definers).toEqual([join("export-guard", "identity-words.ts")]);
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
    expect(readme).toContain("hyphens and apostrophes also separate words");
    expect(readme).toContain("exempt no account name");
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
