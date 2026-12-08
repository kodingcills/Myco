/**
 * IDENTITY MATCHING shared by every export surface (#580 O1, lead ruling 02:55Z): the episode
 * export (`src/episode/identity.ts`, `closed.ts`), track U's container (`src/dataset/closed.ts`),
 * release packaging (`src/benchmark/release/package.ts`) and track Q's bundles
 * (`src/proof/identity.ts`). One fold and one rule for which parts of a configured string are
 * looked for, so the surfaces cannot drift apart.
 *
 *  - `identityFold`: NFKC, then FULL Unicode case folding (upper-case then lower-case until the
 *    value stops changing, so `ß`, `ẞ` and `SS` all fold to `ss`, dotless `ı` and `İ` to `i`;
 *    final `ς` mapped to `σ` after the fold, because lower-casing picks one from context), then
 *    accents stripped (#579 O2, `stripAccents`), then letters and digits only. Both sides (the
 *    configured string and the value) fold.
 *  - `identityNeedles`: the folded forms looked for, by substring, for one configured string:
 *    the WHOLE string from `IDENTITY_WHOLE_MIN_CHARS` (2) folded characters (a full name matches
 *    every joined form, `FirstLast`, `first.last`, `First-Last`); its FIRST DOTTED LABEL from 2
 *    (`first` of `first.last`); and, when it has several whitespace-separated words, EACH WORD of
 *    at least `IDENTITY_WORD_MIN_CHARS` (3) folded characters ALONE (#553/#562's rule, now on
 *    every surface). So with `First Last` configured, `<first>_trial`, `<Last>2`, `xx<first>`,
 *    `<first>Trial` and `runFirst` all match; a word of 1 or 2 characters (`Al`, `Li`) is not
 *    looked for alone (it would match nearly every id).
 *
 * WORDS (#609 item 2). A string with whitespace in it is a full name: each whitespace-separated
 * word is looked for, AND each part of a word split on hyphens (any `\p{Pd}` dash, and the
 * look-alikes in `NAME_HYPHEN_LOOKALIKES`, such as the minus sign `−`) and
 * apostrophes (`'`, `‘`, `’`, `ʼ`, `＇` and the others in `NAME_APOSTROPHES`), so with `Jean-Luc X` configured, `jean_t` and `luc_t`
 * match, and with `O'Brien X`, `brien_t`. The whole word stays a needle beside its parts, so a
 * word whose parts are each under 3 characters (`Al-Li X`: `alli`) is still looked for, as before
 * #609. The parts from splitting on dashes and apostrophes alone also stay as needles when
 * look-alikes split them further. Both splits add the word with their separators removed,
 * because the fold keeps modifier letters such as `ʼ`. A string WITHOUT
 * whitespace is split the same way (#609 item 2, the strongest reading): with a lone `Jean-Luc`
 * line configured, `jean_t` matches, and with an account `jean-luc`, `luc_t`. The one exception
 * is a HOST NAME (class `HOST_NAME_CLASS` on the episode export, track U and release packaging;
 * Q's `hostnames`): `my-box` or `Tiffanys-MacBook-Pro` stays one word, matched whole (and by its
 * first dotted label), as before, since it is not a name and its parts are common words (`pro`).
 * A word or part of a configured string is never exempted (a false refusal at worst, never a
 * leak).
 *
 * ONE RULE FOR CONFIGURED STRINGS ON EVERY SURFACE (#609 item 1). The fold, the whole-string
 * floor (2), the dotted label and the single-word rule are identical on the episode export,
 * track U, release packaging (`src/benchmark/release/package.ts`) and Q: each passes
 * `IDENTITY_WHOLE_MIN_CHARS` to `heldEntries`/`identityNeedles`. What still differs is only
 * WHICH host values each surface adds as sources, not how a source is matched: the episode
 * export, track U and release packaging take #560's host sources (an account of 3+ characters
 * not in `GENERIC_ACCOUNTS`, a host name's first DNS label of 4+), while Q adds the host account
 * and full host name from 2 characters with no generic exemption (stricter; left as is, since
 * loosening it would let a value Q refuses today pass).
 *
 * Imports nothing outside `src/export-guard` (and nothing from `src/benchmark`).
 */
import { stripAccents } from "./fold.ts";

/** A word of a multi-word configured string is matched alone from this many folded characters. */
export const IDENTITY_WORD_MIN_CHARS = 3;

/**
 * A configured string (whole, or its first dotted label) is matched from this many folded
 * characters, on every export surface (#609 item 1: Q's floor, the strictest).
 */
export const IDENTITY_WHOLE_MIN_CHARS = 2;

/**
 * Account names too generic to look for as a HOST account (#560's list: their home paths are
 * caught as paths). The one copy (#609 item 3): `src/episode/identity.ts` and
 * `src/dataset/hygiene.ts` re-export it. It never exempts a configured identity string.
 */
export const GENERIC_ACCOUNTS: ReadonlySet<string> = new Set([
  "root",
  "user",
  "runner",
  "admin",
  "ubuntu",
  "node",
  "nobody",
  "vscode",
  "codespace",
]);

/**
 * Apostrophe-like characters that split a word of a full name (#609 item 2; round 2, N5): the
 * ASCII and typographic apostrophes and quotes, the fullwidth one, the grave and acute accents,
 * the prime, and the modifier letters and script marks used as apostrophes or glottal stops
 * (`ʼ` U+02BC, `ʻ` U+02BB, `ʹ` U+02B9, `ʾ` U+02BE, `ʿ` U+02BF, `ꞌ` U+A78C, Armenian `՚`, Hebrew
 * geresh `׳`). The modifier letters are letters the fold keeps, hence the separators-removed
 * needle beside the whole word.
 */
export const NAME_APOSTROPHES = "'‘’‛ʼ＇`´′ʻʹʾʿꞌ՚׳";

/**
 * Hyphen look-alikes outside `\p{Pd}` that also split a word of a full name (#609 round 2, N1):
 * the minus sign U+2212, the hyphen bullet U+2043, the modifier letter minus U+02D7, the heavy
 * minus U+2796 and the soft hyphen U+00AD. So `Jean−Luc` (with U+2212) gives `jean` and `luc`.
 */
export const NAME_HYPHEN_LOOKALIKES = String.fromCodePoint(0x2212, 0x2043, 0x02d7, 0x2796, 0x00ad);

const DASH_AND_APOSTROPHE_SEPARATORS = new RegExp(`[\\p{Pd}${NAME_APOSTROPHES}]+`, "u");
const NAME_PART_SEPARATORS = new RegExp(
  `[\\p{Pd}${NAME_HYPHEN_LOOKALIKES}${NAME_APOSTROPHES}]+`,
  "u",
);

/**
 * The entry class of a host name on the episode export, track U and release packaging: the one
 * source whose whitespace-free form is NOT split on dashes and apostrophes (`identityNeedles`'
 * `hostName`). Every other entry (an identity-file line, an account) is (#609 item 2).
 */
export const HOST_NAME_CLASS = "hostname";

/** Full Unicode case folding by round trip (see the module comment). */
export function caseFold(text: string): string {
  let cur = text.normalize("NFKC");
  for (let i = 0; i < 4; i++) {
    const next = cur.toUpperCase().toLowerCase().normalize("NFKC");
    if (next === cur) break;
    cur = next;
  }
  return cur.replace(/ς/g, "σ");
}

/** The form identity matching compares (both sides): case and accents folded, letters and digits. */
export function identityFold(text: string): string {
  return stripAccents(caseFold(text)).replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * The folded needles for one configured string: the whole string and its first dotted label
 * when each has at least `wholeMin` folded characters, and each whitespace-separated word and
 * each part of a word (split on dashes and apostrophes) of at least `IDENTITY_WORD_MIN_CHARS`
 * folded characters (#609 item 2: a lone `Jean-Luc` gives `jean` and `luc`). For a `hostName`
 * the words and parts are looked for only when it has several whitespace-separated words, so
 * `my-box` is matched whole only. Never printed.
 */
export function identityNeedles(raw: string, wholeMin: number, hostName = false): string[] {
  const out: string[] = [];
  const add = (f: string, min: number) => {
    if (f.length >= min && !out.includes(f)) out.push(f);
  };
  add(identityFold(raw), wholeMin);
  const label = raw.split(".")[0];
  if (label !== undefined && label !== raw) add(identityFold(label), wholeMin);
  const words = raw.trim().split(/\s+/);
  if (words.length > 1 || !hostName)
    for (const w of words) {
      add(identityFold(w), IDENTITY_WORD_MIN_CHARS);
      const parts = w.split(NAME_PART_SEPARATORS);
      for (const f of [parts.join(""), ...parts]) add(identityFold(f), IDENTITY_WORD_MIN_CHARS);

      // A look-alike may split a previously matched part into pieces below the floor.
      const dashAndApostropheParts = w.split(DASH_AND_APOSTROPHE_SEPARATORS);
      for (const f of [dashAndApostropheParts.join(""), ...dashAndApostropheParts])
        add(identityFold(f), IDENTITY_WORD_MIN_CHARS);
    }
  return out;
}

/** A configured entry: a class or kind, and the configured string (never printed). */
export type IdentityPair = readonly [string, string];

/**
 * The needles of each entry of one entry list, computed once per list and wholeMin. Looked up
 * by the list object (a WeakMap: nothing outlives the caller's list) but VALID ONLY FOR THE
 * CONTENT it was built from: the configured strings are kept beside the needles and compared on
 * every use, so a list mutated after first use (an entry pushed, replaced or removed) is
 * recomputed, never matched against stale needles (round-1 nit 1 on #603). The classes are kept
 * and compared too: an entry whose class alone changes (to or from `HOST_NAME_CLASS`)
 * changes its needles (#609 item 2).
 */
const NEEDLES = new WeakMap<
  readonly IdentityPair[],
  { min: number; classes: string[]; raws: string[]; needles: string[][] }
>();
function needlesOf(entries: readonly IdentityPair[], wholeMin: number): string[][] {
  const hit = NEEDLES.get(entries);
  if (
    hit !== undefined &&
    hit.min === wholeMin &&
    hit.raws.length === entries.length &&
    hit.raws.every((r, i) => r === entries[i]?.[1] && hit.classes[i] === entries[i]?.[0])
  )
    return hit.needles;
  const classes = entries.map(([cls]) => cls);
  const raws = entries.map(([, raw]) => raw);
  const needles = entries.map(([cls, raw]) =>
    identityNeedles(raw, wholeMin, cls === HOST_NAME_CLASS),
  );
  NEEDLES.set(entries, { min: wholeMin, classes, raws, needles });
  return needles;
}

/**
 * The indices (in order) of every entry `value` holds: the folded value contains one of the
 * entry's needles (`identityNeedles`: whole string, first dotted label, words and word parts of
 * 3+ characters; an entry of class `HOST_NAME_CLASS` is a `hostName`). Every surface
 * passes `IDENTITY_WHOLE_MIN_CHARS` as `wholeMin`.
 */
export function heldEntries(
  value: string,
  entries: readonly IdentityPair[],
  wholeMin: number,
): number[] {
  const v = identityFold(value);
  const out: number[] = [];
  for (const [i, ns] of needlesOf(entries, wholeMin).entries())
    if (ns.some((n) => v.includes(n))) out.push(i);
  return out;
}
