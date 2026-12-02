/**
 * Headless Claude Code on the subscription: the pure, dependency-free half of the pilot
 * transport. Moved out of `claude-transport.ts`, `launch.ts`, `config.ts` and `runner.ts`
 * unchanged (TIF-268) so that a second caller, the `hcu+shell` arm's subscription planner,
 * can reuse the same classifier, preflight and environment allowlist WITHOUT loading the
 * pilot runner, which reaches Myco's gate and the benchmark grader. The original modules
 * re-export everything here, so every existing import and test is unchanged.
 *
 * Round 4 (the merge of main's #598 + #607): the classifier here is main's merged one, carried
 * verbatim, with two minimal changes so the hcu+shell arm shares it instead of a copy:
 * `interpretResult`'s "did the run complete" check and failed-run class are extracted,
 * unchanged, into `classOfUncleanRun` (its only caller here is `interpretResult`, with the same
 * fault classes and messages), and `classOfFailure`, `classOfClaimlessCleanResult` and
 * `structuredClass` are exported. `ApiKeyPathFault` moved here with it (`interpretResult`
 * throws it); `runner.ts` re-exports it.
 *
 * Runtime imports: none (type-only imports are erased). `test/pilot/claude-cli.test.ts`
 * pins that.
 */
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { TokenUsage } from "./cost.ts";
import type { PilotHarnessClass } from "./ledger.ts";

/**
 * The planner. Sonnet 5.5 because the hcu+shell arm (R2's other side, TIF-268) runs it, so a
 * later paired run keeps the same model, and because the repo's frozen token rates price it.
 */
export const PILOT_MODEL = "claude-sonnet-5-5";

/** Names passed through to the agent process (values are never read by the harness). */
export const CHILD_ENV_ALLOWLIST: readonly string[] = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "LANG",
  "TERM",
  "TMPDIR",
];

/** A fault of the harness, not the agent: the only kind of attempt that is ever re-run. */
export class HarnessFault extends Error {
  readonly harnessClass: PilotHarnessClass;
  /** Tokens the agent used before the fault, when the transport measured them. */
  readonly usage: TokenUsage | null;
  constructor(harnessClass: PilotHarnessClass, message: string, usage: TokenUsage | null = null) {
    super(message);
    this.name = "HarnessFault";
    this.harnessClass = harnessClass;
    this.usage = usage;
  }
}

/**
 * The CLI ran (or would run) on an API key instead of the operator's subscription. Recorded as
 * an `auth` fault, and it stops the run at once with code `api-key`: never retried, never an
 * agent outcome.
 */
export class ApiKeyPathFault extends HarnessFault {
  constructor(message: string, usage: TokenUsage | null = null) {
    super("auth", message, usage);
    this.name = "ApiKeyPathFault";
  }
}

/** What a clean headless result says: the agent's claim and its token usage. */
export interface ClaudeReport {
  readonly claim: "done" | "not-done" | "no-claim";
  readonly usage: TokenUsage | null;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

/**
 * Claude Code's structured error classes (the SDK assistant message's `error` field), mapped
 * to the pilot's harness classes. Limits and overload back off (unless the run's text names the
 * subscription's usage quota: `refineLimit`); a lost or refused login and a
 * credit, billing or quota error stop the run at once (fail closed, no retry loop); anything
 * else (including an unknown future class) is an unclassified error result.
 */
const ERROR_CLASS: Readonly<Record<string, PilotHarnessClass>> = {
  rate_limit: "rate-limit",
  overloaded: "rate-limit",
  billing_error: "billing",
  authentication_failed: "auth",
  oauth_org_not_allowed: "auth",
  account_on_hold: "auth",
  verification_required: "auth",
  cloud_credential_error: "auth",
};

/** HTTP status of an API error, as Claude Code reports it (`api_error_status`). */
export function classOfStatus(status: number): PilotHarnessClass {
  if (status === 429 || status === 529) return "rate-limit";
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "billing";
  return "error-result";
}

/**
 * Text fallback, only for a run that did NOT complete normally (no result event, an error
 * result, a non-zero exit) and carries no structured class; never for a clean result, whose
 * text is the agent's (fc-v1 fixtures hold qty values 401, 403 and 429). The one exception is
 * `USAGE_LIMIT_TEXT` alone, on a clean result with no claim line, tested on its text and
 * stderr (`interpretResult`). Every vocabulary is applied to the forms of `vocabularyForms`
 * (the spacing forms of the raw text and of the letter-folded text), never directly.
 *
 * Two kinds of limit (lead ruling, PR #598 round 2, D3):
 *  - `USAGE_LIMIT_TEXT`, the subscription's own quota ("usage limit reached", "5-hour limit
 *    reached ∙ resets 3pm", "Weekly limit reached", "Opus limit reached", "resets at 5pm",
 *    "You've hit your limit"):
 *    class `usage-limit`, which stops the run at once with its own code (no retry, no attempt
 *    spent) and goes to the lead. It wins over the transient wording when both appear.
 *  - `RATE_LIMIT_TEXT`, a transient API limit (429 / 529 bodies, "rate limit", "too many
 *    requests", "overloaded"): class `rate-limit`, bounded back-off.
 * The wording varies by plan and version, so the vocabulary is broad;
 * `test/pilot/claude-transport.test.ts` pins it.
 */
export const USAGE_LIMIT_TEXT =
  /usage[ _-]?limit|(?<!rate[ _-]?)limit (?:reached|exceeded|hit)|limit (?:will )?resets?|\bresets? (?:at |on |in )?(?:\d|mon|tue|wed|thu|fri|sat|sun|tomorrow)|(?:weekly|daily|monthly|hourly|session|\d+[ -]?hour|five[ -]hour|opus|sonnet|haiku|fable) limit|(?:you['\u2018\u2019\u02bc]?ve|you have) (?:hit|reached) your (?:usage )?limit/i;

// U+180E (Mongolian vowel separator) is in `\p{Cf}` (Unicode 6.3+); pinned by a test.
const FORMAT_CHARS = /\p{Cf}/gu;
const HYPHENS = /[\u2010-\u2015]/g;

/**
 * Letters of other scripts that render like a Latin letter, and that Latin letter (#648, F-D
 * from #607): the Cyrillic, Greek, Armenian and Latin-extension look-alikes, for the letters
 * the vocabularies spell, of Unicode's confusables data.
 *
 * Source (#804 round 2, N3): `confusables.txt` of Unicode Security Mechanisms (UTS #39)
 * version 17.0.0, dated 2025-07-22. Every key is a single-letter `MA` mapping in that file.
 * `test/pilot/fixtures/confusables-17.0.0-extract.txt` pins the source line of each key (with
 * the whole file's sha256), and `test/pilot/claude-transport.test.ts` checks the table against
 * it. One deliberate difference: Cyrillic І (U+0406) and Greek Ι (U+0399) map to "I", the
 * letter they render as, where the file's skeleton is "l" (it maps Latin "I" itself to "l").
 * The vocabularies are case-insensitive, so the case of a value only follows its key's for
 * readability, and "I" lets them match the "i" of "limit" or "billing".
 *
 * Most keys are NFKC-stable letters, but two are not: NFKC turns the lunate sigmas U+03F2 and
 * U+03F9 into U+03C2 and U+03A3. So `foldLetters` applies the map BEFORE NFKC as well as after
 * it (#804 round 2, B1); the map after NFKC catches look-alikes that NFKC produces, such as
 * mathematical bold alpha U+1D6C2, whose NFKC form is Greek α. Spelled by code point, so no
 * look-alike sits in the source. No vocabulary spells "j", so no "j" look-alike is listed.
 */
export const LOOKALIKE_LETTERS: readonly (readonly [number, string])[] = [
  // Cyrillic small: а с ԁ е һ і ӏ о р ԛ ѕ ѵ ԝ х у ү
  [0x0430, "a"],
  [0x0441, "c"],
  [0x0501, "d"],
  [0x0435, "e"],
  [0x04bb, "h"],
  [0x0456, "i"],
  [0x04cf, "l"],
  [0x043e, "o"],
  [0x0440, "p"],
  [0x051b, "q"],
  [0x0455, "s"],
  [0x0475, "v"],
  [0x051d, "w"],
  [0x0445, "x"],
  [0x0443, "y"],
  [0x04af, "y"],
  // Cyrillic capital: А В С Е Н І К М О Р Ѕ Т Ѵ Ԝ Х У Ү Ӏ
  [0x0410, "A"],
  [0x0412, "B"],
  [0x0421, "C"],
  [0x0415, "E"],
  [0x041d, "H"],
  [0x0406, "I"],
  [0x041a, "K"],
  [0x041c, "M"],
  [0x041e, "O"],
  [0x0420, "P"],
  [0x0405, "S"],
  [0x0422, "T"],
  [0x0474, "V"],
  [0x051c, "W"],
  [0x0425, "X"],
  [0x0423, "Y"],
  [0x04ae, "Y"],
  [0x04c0, "l"],
  // Greek small: α γ ι ν ο ρ υ ϲ
  [0x03b1, "a"],
  [0x03b3, "y"],
  [0x03b9, "i"],
  [0x03bd, "v"],
  [0x03bf, "o"],
  [0x03c1, "p"],
  [0x03c5, "u"],
  [0x03f2, "c"],
  // Greek capital: Α Β Ε Ζ Η Ι Κ Μ Ν Ο Ρ Τ Υ Χ Ϲ
  [0x0391, "A"],
  [0x0392, "B"],
  [0x0395, "E"],
  [0x0396, "Z"],
  [0x0397, "H"],
  [0x0399, "I"],
  [0x039a, "K"],
  [0x039c, "M"],
  [0x039d, "N"],
  [0x039f, "O"],
  [0x03a1, "P"],
  [0x03a4, "T"],
  [0x03a5, "Y"],
  [0x03a7, "X"],
  [0x03f9, "C"],
  // Armenian small: հ ո ս օ
  [0x0570, "h"],
  [0x0578, "n"],
  [0x057d, "u"],
  [0x0585, "o"],
  // Latin extensions: dotless ı, ɑ, ɡ, ɩ, the dental click ǀ
  [0x0131, "i"],
  [0x0251, "a"],
  [0x0261, "g"],
  [0x0269, "i"],
  [0x01c0, "l"],
];
const CONFUSABLES: Readonly<Record<string, string>> = Object.fromEntries(
  LOOKALIKE_LETTERS.map(([code, latin]) => [String.fromCodePoint(code), latin]),
);
const CONFUSABLE = new RegExp(`[${Object.keys(CONFUSABLES).join("")}]`, "gu");

function mapLookalikes(text: string): string {
  return text.replace(CONFUSABLE, (c) => CONFUSABLES[c] ?? c);
}

/**
 * The letter fold (#648): every look-alike letter in `LOOKALIKE_LETTERS` becomes its Latin
 * letter, then NFKC (fullwidth "ｕｓａｇｅ", the "ﬁ" ligature, the Kelvin sign, a fullwidth "／"
 * or "＇", ... become their ASCII forms), then the look-alike map again. The map runs on both
 * sides of NFKC (#804 round 2, B1): before it for the keys NFKC would rewrite (U+03F2, U+03F9),
 * after it for the look-alikes NFKC produces (mathematical Greek letters). Only the
 * vocabularies see this fold, never the claim line (`parseClaim`).
 */
function foldLetters(text: string): string {
  return mapLookalikes(mapLookalikes(text).normalize("NFKC"));
}

/**
 * The spacing forms of `text` (#606 S2, round 2 F-A). Hyphen variants U+2010-U+2015 (incl. the
 * non-breaking U+2011 of "5-hour") become "-". Unicode format characters (`\p{Cf}`:
 * U+200B-U+200D, U+2060, U+FEFF, U+180E, ...) are removed in one form and become a space in
 * the other, so both "usage<ZWSP>limit" and "limit<WJ>reached" match. Then every whitespace
 * run (JS `\s`: NBSP, U+2000-U+200A, U+202F, U+205F, U+3000, tabs, newlines, repeated spaces)
 * becomes one ASCII space, because the vocabularies spell their spaces as literal ASCII spaces.
 */
function spacingForms(text: string): readonly string[] {
  const hyphens = text.replace(HYPHENS, "-");
  return [hyphens.replace(FORMAT_CHARS, ""), hyphens.replace(FORMAT_CHARS, " ")].map((s) =>
    s.replace(/\s+/g, " "),
  );
}

/**
 * The folded forms of `text`: the letter fold (`foldLetters`: the look-alike map, NFKC, the map
 * again; #648), then the spacing forms (`spacingForms`). So quota, billing or auth wording
 * spelled with a Cyrillic or Greek look-alike, in fullwidth letters, or with Unicode spaces,
 * format characters or hyphen variants is classified as its ASCII spelling is: the fold maps
 * text onto the ASCII text it renders as. `matchesVocabulary` also keeps the raw spacing forms.
 */
export function vocabularyForms(text: string): readonly string[] {
  return spacingForms(foldLetters(text));
}

/**
 * Whether `vocabulary` matches `text`; the only way a vocabulary is applied. It is tried on the
 * folded forms (`vocabularyForms`) AND on the raw text's spacing forms (`spacingForms`), which
 * are exactly the forms main matched before #648 (#804 round 2, N1). Taking the union means the
 * fold only adds stops and never removes one main made. Without the raw forms the fold lost
 * stops in three ways: a folded letter glued to a `\b` token became a word character
 * (`ошибка401`, `①401`, a Cyrillic а before "resets"); a lookbehind came to see "rate"
 * (`r<Cyrillic а>te limit reached`); NFKC composed a combining mark into the last letter of a
 * phrase ("too low" + U+0301).
 */
function matchesVocabulary(vocabulary: RegExp, text: string): boolean {
  return [...spacingForms(text), ...vocabularyForms(text)].some((form) => vocabulary.test(form));
}

/**
 * Whether `text` names the subscription's usage quota, on its folded forms
 * (`vocabularyForms`). Every usage-limit decision goes through here, never through
 * `USAGE_LIMIT_TEXT` directly.
 */
export function namesUsageLimit(text: string): boolean {
  return matchesVocabulary(USAGE_LIMIT_TEXT, text);
}

export const RATE_LIMIT_TEXT = /rate[ _-]?limit|too many requests|\b429\b|\b529\b|overloaded/i;

/**
 * Credit, billing and quota wording ("Credit balance is too low", "out of extra usage", "quota
 * exceeded", HTTP 402). Unlike a rate limit these do not clear by waiting, so they stop the run
 * at once with code `billing` (fail closed; never a back-off or retry loop). Checked before the
 * rate-limit vocabulary, after the login vocabulary.
 */
export const BILLING_TEXT =
  /credit balance|out of credits?|credits? (?:(?:are|is|have been|has been) )?(?:exhausted|depleted|used up|ran out)|insufficient (?:credits?|funds|balance)|billing|payment (?:required|failed|method)|\b402\b|quota|out of (?:extra )?usage/i;

export const AUTH_TEXT =
  /invalid (?:api )?key|api key|\/login|not logged in|log[ -]?in again|please (?:log|sign)[ -]?in|authenticat|unauthori[sz]ed|oauth|\b401\b|\b403\b|forbidden|credential|account (?:is )?on hold|verification required|token (?:has )?expired/i;

/**
 * The text-fallback class of an error message, or null when it names none. The order is
 * pinned (`test/pilot/claude-transport.test.ts`): a lost login first, then billing, then the
 * subscription's usage quota, then a transient limit. Each vocabulary is matched on the folded
 * forms (`vocabularyForms`; round 2 F-B), so NBSP or thin-space wording is classified as its
 * ASCII-spaced form is. Only runs that did not complete normally reach here.
 */
export function classOfText(text: string): PilotHarnessClass | null {
  if (matchesVocabulary(AUTH_TEXT, text)) return "auth";
  if (matchesVocabulary(BILLING_TEXT, text)) return "billing";
  if (namesUsageLimit(text)) return "usage-limit";
  if (matchesVocabulary(RATE_LIMIT_TEXT, text)) return "rate-limit";
  return null;
}

/**
 * A structured limit (`rate_limit`, `overloaded`, HTTP 429 / 529) is transient unless the
 * failed run's own text names the subscription's quota: Claude Code reports both through the
 * same structured class, and the quota must stop the run, not back off (D3).
 */
function refineLimit(cls: PilotHarnessClass, text: string): PilotHarnessClass {
  return cls === "rate-limit" && namesUsageLimit(text) ? "usage-limit" : cls;
}

/**
 * The class of a run that did not complete normally, from its structured class and its text
 * (#607 round 3, B2). With no structured class, or only an unmapped one (`error-result`: an
 * unknown `error` string such as `invalid_request` / `server_error`, or an `api_error_status`
 * other than 401/402/403/429/529, e.g. 400 or 500), the text vocabulary decides, so quota,
 * billing or auth wording is never spent as an unclassified error result; with no matching
 * text, the structured class stands (a bare status 500 stays `error-result`). A mapped
 * structured class (auth, billing, rate-limit) wins, refined only by `refineLimit`.
 */
export function classOfFailure(
  structured: PilotHarnessClass | null,
  text: string,
): PilotHarnessClass | null {
  return structured === null || structured === "error-result"
    ? (classOfText(text) ?? structured)
    : refineLimit(structured, text);
}

/**
 * The narrow, numberless billing and auth wording that stops a claimless clean result (#607
 * round 3, L1; lead rule 04:52Z). Exact CLI phrases only: unlike `BILLING_TEXT` / `AUTH_TEXT`
 * ("billing", "quota", "credential", bare 401/403) none of them reads as task data. Matched on
 * the folded forms (`vocabularyForms`). A result with a claim line is never reclassified.
 */
export const CLEAN_RESULT_AUTH_TEXT =
  /please run \/login|not logged in|invalid api key|oauth token has expired/i;
export const CLEAN_RESULT_BILLING_TEXT = /credit balance is too low|out of extra usage/i;

/**
 * The harness class of a claimless clean result, or null when it is the agent's `no-claim`.
 * Tested on its text and stderr together (#606 S1), on each alone, and on each assistant
 * message's text (#993; `interpretResult`). Auth first, then billing, then the usage
 * quota, the same order as `classOfText`.
 */
export function classOfClaimlessCleanResult(text: string): PilotHarnessClass | null {
  if (matchesVocabulary(CLEAN_RESULT_AUTH_TEXT, text)) return "auth";
  if (matchesVocabulary(CLEAN_RESULT_BILLING_TEXT, text)) return "billing";
  if (namesUsageLimit(text)) return "usage-limit";
  return null;
}

/**
 * The agent's claim: its last line, exactly `DONE` or `NOT DONE` (case-sensitive, no other
 * words). The last line is compared on its spacing forms (`spacingForms`, the spacing half of
 * the vocabularies' fold; #611), each trimmed, so a Unicode space, a tab, a run of spaces or a
 * format character inside or around the claim (`NOT<NBSP>DONE`, `N<ZWSP>OT DONE`, `DONE<ZWSP>`)
 * is read as the claim, while `DONE.`, `done` and `NOT-DONE` stay `no-claim`. The letter fold
 * (`foldLetters`, #648) is deliberately NOT applied: a look-alike or fullwidth `DОNE` / `ＤＯＮＥ`
 * stays `no-claim`, so a claimless result's quota, billing or auth wording is still tested
 * (fail closed). `interpretResult` decides "no claim line" from this result alone, so a folded
 * claim line is never reclassified.
 */
export function parseClaim(text: string): ClaudeReport["claim"] {
  const last = text.trimEnd().split("\n").pop() ?? "";
  const forms = spacingForms(last).map((form) => form.trim());
  if (forms.includes("DONE")) return "done";
  if (forms.includes("NOT DONE")) return "not-done";
  return "no-claim";
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : Number.NaN;
}

export function parseUsage(u: unknown): TokenUsage | null {
  if (u === null || typeof u !== "object") return null;
  const r = u as Record<string, unknown>;
  const usage = {
    inputTokens: num(r.input_tokens),
    outputTokens: num(r.output_tokens),
    cacheReadInputTokens: num(r.cache_read_input_tokens ?? 0),
    cacheCreationInputTokens: num(r.cache_creation_input_tokens ?? 0),
  };
  return Object.values(usage).every((n) => !Number.isNaN(n)) ? usage : null;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Parse `--output-format json` (one result object) or `--verbose` output (an array of messages). */
function parseOutput(stdout: string): {
  result: Record<string, unknown> | null;
  messages: Record<string, unknown>[];
  /** False when stdout is not JSON at all (torn, truncated or plain text). */
  parsed: boolean;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim()) as unknown;
  } catch {
    return { result: null, messages: [], parsed: false };
  }
  const messages = Array.isArray(parsed) ? parsed.filter(isObj) : isObj(parsed) ? [parsed] : [];
  const results = messages.filter((m) => m.type === "result");
  return { result: results[results.length - 1] ?? null, messages, parsed: true };
}

/**
 * The model's share of the agent's time (#751, `modelMs`): the last result event's
 * `duration_api_ms`, or null when the output has none (unparseable, no result, not a
 * non-negative finite number). Measurement only: nothing classifies on it.
 */
export function parseApiDurationMs(stdout: string): number | null {
  const v = parseOutput(stdout).result?.duration_api_ms;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** The structured class, if any message carries one (error class first, then HTTP status). */
export function structuredClass(
  messages: readonly Record<string, unknown>[],
): PilotHarnessClass | null {
  const found: PilotHarnessClass[] = [];
  for (const m of messages) {
    const inner = isObj(m.message) ? m.message : {};
    for (const e of [m.error, inner.error])
      if (typeof e === "string" && e !== "") found.push(ERROR_CLASS[e] ?? "error-result");
    for (const st of [m.api_error_status, inner.api_error_status])
      if (typeof st === "number" && Number.isInteger(st) && st >= 400)
        found.push(classOfStatus(st));
  }
  if (found.length === 0) return null;
  // The most actionable class wins: a lost login or a billing error stops, a limit backs off.
  if (found.includes("auth")) return "auth";
  if (found.includes("billing")) return "billing";
  if (found.includes("rate-limit")) return "rate-limit";
  return "error-result";
}

/**
 * Claude Code names where its credential came from in its `system`/`init` message
 * (`apiKeySource`; present in `--verbose` / stream output). On the subscription it is `none`.
 * Any other value means the CLI is billing an API key: refused, fail closed, whatever the run's
 * outcome. The returned text names the source field only, never a credential.
 */
export function apiKeySourceProblem(messages: readonly Record<string, unknown>[]): string | null {
  for (const m of messages)
    if (Object.hasOwn(m, "apiKeySource") && m.apiKeySource !== "none")
      return 'claude reported an apiKeySource other than "none": it is not on the subscription';
  return null;
}

/**
 * Whether a result event reports errors (#657, R3-F1 from #607's final verdict): an `errors`
 * field that is present and not an empty array (`null` counts as absent). The CLI puts
 * `errors[]` only on error subtypes, so a `success` result that carries one is a shape nobody
 * documented: it fails closed as an error result (its text, `errors[]` and stderr are
 * classified by `classOfFailure`; nothing named is `error-result`), never the agent's outcome.
 */
function reportsErrors(result: Record<string, unknown>): boolean {
  const errors = result.errors;
  if (errors === undefined || errors === null) return false;
  return !(Array.isArray(errors) && errors.length === 0);
}

/**
 * The `--verbose` error signals outside the last result event (#993; #657 item 2), and their
 * texts. `--verbose` prints the session's whole message list (the pilot's argv has it since
 * #769), so a run can report an error before its last result event:
 *  - an earlier result event that is not clean (`is_error` not false, or a subtype other than
 *    `success`): its `result` text and its `errors` texts;
 *  - an `errors` field (`reportsErrors`) on any other message, at its top level or under its
 *    `message`: its texts (`errorTexts`).
 * The last result event's own top-level fields are read by `classOfUncleanRun` itself. Any
 * signal here makes the run one that did not complete normally: a harness fault, never the
 * agent's outcome.
 */
function earlierErrors(
  messages: readonly Record<string, unknown>[],
  result: Record<string, unknown>,
): { readonly errored: boolean; readonly texts: readonly string[] } {
  let errored = false;
  const texts: string[] = [];
  for (const m of messages) {
    if (m !== result && m.type === "result" && (m.is_error !== false || m.subtype !== "success")) {
      errored = true;
      if (typeof m.result === "string") texts.push(m.result);
      texts.push(...errorTexts(m.errors));
    }
    for (const holder of [m === result ? null : m, isObj(m.message) ? m.message : null])
      if (holder !== null && reportsErrors(holder)) {
        errored = true;
        texts.push(...errorTexts(holder.errors));
      }
  }
  return { errored, texts };
}

/**
 * The texts of the assistant messages (#993; #657 item 2): under `--verbose`, fault wording can
 * appear only in an assistant message, before a clean result whose text is empty or names
 * nothing. For each assistant message: each `text` block of its `message.content` alone, and its
 * blocks joined with newlines (or the content itself when it is a string). Only `text` blocks
 * are read: a tool call's input and a tool's result are task data. Read only by
 * `interpretResult`'s claimless clean-result check, with its narrow vocabulary.
 */
function assistantTexts(messages: readonly Record<string, unknown>[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.type !== "assistant" || !isObj(m.message)) continue;
    const content = m.message.content;
    if (typeof content === "string") {
      out.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    const blocks = content.flatMap((b) =>
      isObj(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : [],
    );
    out.push(...blocks, blocks.join("\n"));
  }
  return out;
}

/**
 * The `result` text of each result event before the last (#996 round 1, B2): under `--verbose`,
 * a clean earlier result event can carry the CLI's stop wording ("Credit balance is too low")
 * before a last clean result whose text is empty or names nothing. A result's `result` text is
 * the CLI's final message for its turn, so it is read wherever an assistant message's text is:
 * only by `interpretResult`'s claimless clean-result check, with its narrow vocabulary, each
 * text alone. An earlier result event that is not clean is already a fault (`earlierErrors`).
 */
function earlierResultTexts(
  messages: readonly Record<string, unknown>[],
  result: Record<string, unknown> | null,
): string[] {
  return messages.flatMap((m) =>
    m !== result && m.type === "result" && typeof m.result === "string" ? [m.result] : [],
  );
}

/**
 * An `"apiKeySource"` key in raw JSON text, with its value: a complete JSON string, or the
 * first character of any other value (`null`, a number, an object, ...). A key escaped inside a
 * JSON string (`\"apiKeySource\"`) never matches: the character after its name is `\`.
 */
const RAW_API_KEY_SOURCE = /"apiKeySource"\s*:\s*(?:("(?:[^"\\]|\\.)*")|([^\s"]))/g;

/**
 * `apiKeySourceProblem` for output that did not parse (#608 F3, both arms): a torn or truncated
 * stream must not hide an API-key session. Scans the raw stdout for every `"apiKeySource"` key
 * and returns the same refusal text when any has a readable value other than `"none"` (a
 * non-string value is never `"none"`). A value cut off mid-string is not readable and is left
 * to the call's own fault class. Callers use it only when the output does not parse; parsed
 * messages go through `apiKeySourceProblem`. The text names the source field only.
 */
export function rawApiKeySourceProblem(stdout: string): string | null {
  for (const m of stdout.matchAll(RAW_API_KEY_SOURCE)) {
    const literal = m[1];
    let value: unknown = null; // a non-string value
    if (literal !== undefined) {
      try {
        value = JSON.parse(literal) as unknown;
      } catch {
        value = literal;
      }
    }
    if (value !== "none")
      return 'claude reported an apiKeySource other than "none": it is not on the subscription';
  }
  return null;
}

/**
 * The harness class of a run that did NOT complete normally, or null for a clean result
 * (`type: "result"`, subtype `success`, `is_error` false, exit status 0, no structured error on
 * any message, no reported `errors`). `messages` are the parsed messages and `result` the last result event (null when
 * there is none). Exported so the hcu+shell arm (TIF-268) decides "completed" and classifies a
 * failed call with this very rule; `interpretResult` is its only caller here.
 *  - No result event: nothing here is an agent outcome, so plain (non-JSON) stdout is classified
 *    with stderr (PR #598 round 3, R2-D3a: quota wording on stdout must stop the run, not be
 *    re-run as a transport error that spends attempts); nothing named is `transport-error`.
 *  - An error result: the result's `result` text, each text of its `errors` field
 *    (`errorTexts`) and stderr; nothing named is `error-result`.
 * A result that reports errors (`reportsErrors`) is an error result whatever its subtype, flag
 * and exit status say (#657), and so is a run with an error signal before or beside its last
 * result event (`earlierErrors`, #993: an earlier result event that is not clean, or `errors`
 * on another message or under a `message`), whose texts are classified as more fields. Both cases go through `classOfFields` (#804 round 3, B3): each
 * field is classified on its own, so no field's text runs into the next (`errors: "rate"` beside
 * stderr `limit reached` must not read as "rate limit reached"), and so is each text main read
 * before #804 (its fields joined with newlines: stdout and stderr; or the result text, the
 * strings of an `errors` array and stderr; or, on main's clean path, the result text and
 * stderr). The strongest class any of them gives wins, so no stop main made is lost.
 */
export function classOfUncleanRun(
  messages: readonly Record<string, unknown>[],
  result: Record<string, unknown> | null,
  stdout: string,
  stderr: string,
  code: number | null,
): PilotHarnessClass | null {
  const structured = structuredClass(messages);
  if (result === null)
    return (
      classOfFields(structured, [`${stdout}\n${stderr}`], [stdout, stderr]) ?? "transport-error"
    );
  const earlier = earlierErrors(messages, result);
  const errored =
    result.is_error !== false ||
    result.subtype !== "success" ||
    code !== 0 ||
    structured !== null ||
    reportsErrors(result) ||
    earlier.errored;
  if (!errored) return null;
  const text = typeof result.result === "string" ? result.result : "";
  const mainErrors = Array.isArray(result.errors)
    ? result.errors.filter((e): e is string => typeof e === "string")
    : [];
  const mainReadings = [`${text}\n${mainErrors.join("\n")}\n${stderr}`, `${text}\n${stderr}`];
  return (
    classOfFields(structured, mainReadings, [
      text,
      ...errorTexts(result.errors),
      stderr,
      ...earlier.texts,
    ]) ?? "error-result"
  );
}

/** The text classes, strongest first: a stop (auth, billing, the usage quota), then a back-off. */
const CLASS_STRENGTH: readonly PilotHarnessClass[] = [
  "auth",
  "billing",
  "usage-limit",
  "rate-limit",
];

/**
 * The class of a failed run from several readings of its text (#804 round 3, B3): main's
 * readings (`mainReadings`, the joined texts main classified before #804) and each field alone
 * (`fields`). Each goes through `classOfFailure`; the strongest class any reading gives wins
 * (`CLASS_STRENGTH`, the order `classOfText` checks in). With none of those, every reading gives
 * the same answer (the structured class, or null), and that is returned.
 */
function classOfFields(
  structured: PilotHarnessClass | null,
  mainReadings: readonly string[],
  fields: readonly string[],
): PilotHarnessClass | null {
  const found = [...mainReadings, ...fields].map((t) => classOfFailure(structured, t));
  return CLASS_STRENGTH.find((c) => found.includes(c)) ?? found[0] ?? null;
}

/**
 * The text of a result's `errors` field (#804 round 2, N2): a string, an array's strings, and
 * the string `message` of an array's objects (`[{message: "..."}]`), so billing, auth or quota
 * wording in any of these shapes stops with its class instead of being re-run as an
 * unclassified error result. Any other shape (a number, a boolean, a bare object, nested
 * arrays) carries no text: an errored result with it stays `error-result`, never counted.
 */
function errorTexts(errors: unknown): string[] {
  if (typeof errors === "string") return [errors];
  if (!Array.isArray(errors)) return [];
  return errors.flatMap((e) =>
    typeof e === "string" ? [e] : isObj(e) && typeof e.message === "string" ? [e.message] : [],
  );
}

/**
 * Classify the process outcome; throws `HarnessFault` for every harness-side or uncertain
 * outcome. Returns the agent's report only for a clean result: `type: "result"`, subtype
 * `success`, `is_error` false, exit status 0, no structured error on any message, and no
 * reported `errors` (`reportsErrors`, #657). A clean
 * result is the agent's outcome (a missing `DONE`/`NOT DONE` line is "no claim"), with one
 * fail-closed exception: no claim line AND usage-quota wording in its text, on stderr, in an
 * assistant message's text (#993) or in an earlier result event's text (#996) is
 * `usage-limit` (round 3, R2-D3b; #606 S1), and the narrow billing / auth phrases stop with
 * their own class (#607 round 3, L1). The full text fallback runs only on runs that
 * did not complete normally (no result event: stdout and stderr; an error result: its text,
 * `errors[]` and stderr; a non-zero or null exit; a structured error), and also when the only
 * structured class is unmapped (`classOfFailure`, #607 round 3, B2).
 */
export function interpretResult(stdout: string, stderr: string, code: number | null): ClaudeReport {
  const { result, messages, parsed } = parseOutput(stdout);
  const text = typeof result?.result === "string" ? result.result : "";
  const usage = parseUsage(result?.usage);
  const fault = (cls: PilotHarnessClass, why: string): never => {
    throw new HarnessFault(cls, why, usage);
  };
  // An API-key run is never the agent's outcome and never retried: it stops the run first.
  // Output that does not parse is scanned as raw text, so a torn stream cannot hide it (#608 F3).
  const apiKey = parsed ? apiKeySourceProblem(messages) : rawApiKeySourceProblem(stdout);
  if (apiKey !== null) throw new ApiKeyPathFault(apiKey, usage);
  const cls = classOfUncleanRun(messages, result, stdout, stderr, code);
  if (cls !== null && result === null) {
    // `classOfFailure` never yields `transport-error`: it is the nothing-named fallback.
    if (cls === "transport-error")
      fault(
        cls,
        `claude exited ${String(code)} without a JSON result (stderr ${stderr.length} bytes)`,
      );
    fault(cls, `claude exited ${String(code)} with a ${cls} signal and no result`);
  }
  if (cls !== null)
    fault(
      cls,
      `claude returned an error result (subtype ${String(result?.subtype)}, exit ${String(code)}${cls === "error-result" ? ", unclassified" : ""})`,
    );
  // A run that completed normally is the agent's outcome. The auth / billing / transient
  // vocabulary is broad (bare 401/403/429, "billing", "quota", "credential") and matches
  // ordinary task content, so it is NEVER applied here (verifier round 2, D4).
  const claim = parseClaim(text);
  // One narrow, fail-closed exception (PR #598 round 3, R2-D3b, within the lead's D3 rule
  // "nothing counted"): a clean result with NO `DONE` / `NOT DONE` line whose text names the
  // subscription's usage quota is the CLI reporting the quota, not an agent outcome. It stops
  // the run as `usage-limit` and nothing is counted. The usage vocabulary has no bare numbers,
  // so fixture qty values (401 / 403 / 429) cannot trigger it; a result WITH a claim line is
  // never reclassified. The quota wording may be on stderr alone (lead ruling 03:58Z, #606
  // S1): a claimless clean result is tested together with stderr; with a claim line, stderr
  // never matters. Round 3, L1 (lead rule 04:52Z): the same holds for a narrow, numberless set
  // of exact CLI billing and auth phrases (`CLEAN_RESULT_*_TEXT`), which stop with their own
  // class; the broad billing / auth / transient vocabulary is still never applied here.
  // #993: the result text and stderr are each read on their own as well as joined, so no field
  // runs into the next (text ending "I set the rate" beside stderr "limit reached" must not read
  // as "rate limit reached"), and so is the text of each assistant message (`assistantTexts`:
  // under `--verbose`, the wording can appear only there), and so is the `result` text of each
  // earlier result event (`earlierResultTexts`, #996 round 1, B2). The strongest class wins.
  if (claim === "no-claim") {
    const found = [
      `${text}\n${stderr}`,
      text,
      stderr,
      ...assistantTexts(messages),
      ...earlierResultTexts(messages, result),
    ].map(classOfClaimlessCleanResult);
    const cls = CLASS_STRENGTH.find((c) => found.includes(c)) ?? null;
    if (cls !== null)
      fault(
        cls,
        `claude returned a clean result with no claim, and its text, stderr, an assistant message or an earlier result names a ${cls} fault`,
      );
  }
  return { claim, usage };
}

/**
 * Environment variable names that put Claude Code (or an SDK it spawns) on a paid API path or
 * another provider instead of the subscription. Matched by name only.
 */
export const API_CREDENTIAL_NAMES: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_PROFILE",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "AWS_BEARER_TOKEN_BEDROCK",
  /** This repo's own key-file pointer (`src/baseline/secret-file.ts`). */
  "MYCO_ANTHROPIC_KEY_FILE",
];

export interface PreflightResult {
  readonly ok: boolean;
  /** Names (never values) of the API-path variables that are configured. */
  readonly configured: readonly string[];
}

/**
 * Names only: a variable counts as configured when its name is present (even empty: an empty
 * `ANTHROPIC_API_KEY` still shadows other credentials in some clients). Values are not read.
 */
export function subscriptionPreflight(envNames: Iterable<string>): PreflightResult {
  const present = new Set(envNames);
  const configured = API_CREDENTIAL_NAMES.filter((n) => present.has(n));
  return { ok: configured.length === 0, configured };
}

/** Refusal text for a failed preflight: names the variables, never a value. */
export function preflightRefusal(r: PreflightResult): string {
  return (
    `refusing to start: API-path credential variable(s) configured: ${r.configured.join(", ")}. ` +
    "The pilot runs on the Claude subscription only; unset them (names checked, values never read) and re-run."
  );
}

/**
 * The agent's environment: the allowlisted names copied from `env`, nothing else. Runs only in
 * the live transport; the harness never logs the result.
 */
export function childEnv(
  env: Readonly<Record<string, string | undefined>>,
  allowlist: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of allowlist) {
    const v = env[name];
    if (v !== undefined) out[name] = v;
  }
  return out;
}
