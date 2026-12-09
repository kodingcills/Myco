/**
 * Shared fixtures for the pilot tests: the published fc-v1 task set, the reviewed config,
 * a private temp run directory and a dry run on a virtual clock. No model, no `claude`, no VM.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PILOT_MODEL } from "../../src/pilot/claude-cli.ts";
import { DEFAULT_PACING, type PacingConfig, pilotConfig } from "../../src/pilot/config.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import {
  ACTION_BUDGET,
  ACTUATOR_SERVER_NAME,
  ACTUATOR_STATE_SCHEMA,
  type ActuatorState,
} from "../../src/pilot/hcu-actuator.ts";
import { publishedTasks } from "../../src/pilot/reviewed.ts";
import { type PilotDriver, runPilot } from "../../src/pilot/runner.ts";
import { tempDir } from "../helpers/tmp.ts";

export const ROOT = resolve(import.meta.dirname, "..", "..");

/**
 * What a fake `claude` does for the `myco-hcu` actuator it would start (#742 round 2, B1):
 * read the MCP config the transport wrote (named by `--mcp-config` in the argv), find the
 * actuator's `--state-file`, and write a state record there, as the real actuator does.
 */
export function fakeActuatorState(
  argv: readonly string[],
  over: Partial<ActuatorState> | string = {},
): string {
  const path = actuatorStatePath(argv);
  const body = typeof over === "string" ? over : JSON.stringify(actuatorRecord(over));
  writeFileSync(path, body);
  return path;
}

/** The `--state-file` the plan gives the `myco-hcu` actuator, read from the agent's argv. */
export function actuatorStatePath(argv: readonly string[]): string {
  const configPath = argv[argv.indexOf("--mcp-config") + 1] ?? "";
  const servers = JSON.parse(readFileSync(configPath, "utf8")).mcpServers as Record<
    string,
    { args: string[] }
  >;
  const args = servers[ACTUATOR_SERVER_NAME]?.args ?? [];
  const at = args.indexOf("--state-file");
  const path = at < 0 ? undefined : args[at + 1];
  if (path === undefined) throw new Error("the plan's actuator has no --state-file");
  return path;
}

/**
 * A consistent actuator state record (#742 round 3): `spent` actions sent on calls 1..spent,
 * every call recorded, no end, unless `over` says otherwise. Default: no call at all, which
 * matches a transcript with no actuator call (`verboseOutput`).
 */
export function actuatorRecord(over: Partial<ActuatorState> = {}): ActuatorState {
  const spent = over.spent ?? 0;
  const sentAt = over.sentAt ?? Array.from({ length: spent }, (_, i) => i + 1);
  return {
    schema: ACTUATOR_STATE_SCHEMA,
    budget: ACTION_BUDGET,
    spent,
    screenshots: 0,
    ended: false,
    endCode: null,
    calls: Math.max(spent, sentAt.at(-1) ?? 0),
    sentAt,
    endedAt: null,
    ...over,
  };
}

/**
 * What `claude -p --output-format json --verbose` prints (#742 round 3): the session's messages
 * as one JSON array, ending in the result event. `toolNames` become one assistant message of
 * `tool_use` blocks each, in order, before the result. `result` is the result event's JSON text.
 */
export function verboseOutput(result: string, toolNames: readonly string[] = []): string {
  const messages: unknown[] = [
    { type: "system", subtype: "init", apiKeySource: "none", model: PILOT_MODEL },
  ];
  toolNames.forEach((name, i) => {
    messages.push({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: `toolu_${i}`, name, input: {} }] },
    });
    messages.push({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: "ok" }] },
    });
  });
  messages.push(JSON.parse(result));
  return JSON.stringify(messages);
}
export const PUBLISHED = publishedTasks(ROOT);
export const SOURCES = ["src/gate/families.ts", "src/gate/calc-document.ts"].map((p) =>
  join(ROOT, p),
);

/** Subscription-quota wording (lead ruling, PR #598 round 2, D3): each one stops the run. */
export const USAGE_LIMIT_PHRASES = [
  "Claude AI usage limit reached|1700000000",
  "Claude usage limit reached. Your limit will reset at 3pm (America/New_York).",
  "5-hour limit reached ∙ resets 3pm",
  "5 hour limit reached",
  "Weekly limit reached ∙ resets Mon",
  "weekly limit reached",
  "Opus limit reached ∙ resets 11pm",
  "Sonnet limit reached · resets 3pm",
  "Your limit will reset at 5pm",
  "Limit resets at 9am",
  "daily limit exceeded",
  "usage_limit_reached",
  // #607 round 2, B1: none of these matched before the phrase was added.
  "You've hit your limit",
  "You\u2019ve hit your limit",
  "YOU'VE HIT YOUR LIMIT",
  "You have reached your limit",
] as const;

/**
 * Whitespace the quota wording may carry in place of an ASCII space (#606 S2): NBSP, figure
 * space, narrow NBSP, U+2000-U+200A, ideographic space, a tab, a newline, repeated spaces.
 * Spelled by code point, so no invisible character sits in the source.
 */
const cp = (code: number): [string, string] => [
  `U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
  String.fromCharCode(code),
];
export const UNICODE_SPACES: readonly (readonly [string, string])[] = [
  cp(0x00a0), // NBSP
  cp(0x2007), // figure space
  cp(0x202f), // narrow NBSP
  ...Array.from({ length: 11 }, (_, i) => cp(0x2000 + i)), // U+2000-U+200A
  cp(0x3000), // ideographic space
  ["tab", "\t"],
  ["newline", "\n"],
  ["repeated spaces", "   "],
];

const ch = (code: number) => String.fromCharCode(code);

/**
 * Quota wording with a Unicode format character (`\p{Cf}`) or a hyphen variant inside it
 * (#607 round 2, F-A). None matches the vocabulary on its raw text; each matches once folded.
 */
export const FOLDED_USAGE_PHRASES: readonly (readonly [string, string])[] = [
  ["ZWSP U+200B before a space", `Claude usage${ch(0x200b)} limit`],
  ["word joiner U+2060 as the space", `limit${ch(0x2060)}reached`],
  ["ZWSP U+200B in a contraction", `You${ch(0x200b)}'ve hit your limit`],
  ["ZWNJ U+200C before a space", `session${ch(0x200c)} limit`],
  ["ZWJ U+200D as the space", `Opus${ch(0x200d)}limit`],
  ["Mongolian vowel separator U+180E as the space", `weekly${ch(0x180e)}limit`],
  ["non-breaking hyphen U+2011", `5${ch(0x2011)}hour limit`],
  ["hyphen U+2010", `five${ch(0x2010)}hour limit`],
  ["en dash U+2013", `5${ch(0x2013)}hour limit`],
  // #607 round 3, N3: the top of the hyphen range, and a phrase that needs a format character
  // removed AND a whitespace fold together.
  ["em dash U+2014", `5${ch(0x2014)}hour limit`],
  ["horizontal bar U+2015", `five${ch(0x2015)}hour limit`],
  ["ZWSP U+200B inside a word plus NBSP as the space", `us${ch(0x200b)}age${ch(0x00a0)}limit`],
];

/**
 * Structured error fields the classifier does not map, so its class is `error-result` (#607
 * round 3, B2): unknown `error` strings and API statuses other than 401/402/403/429/529.
 */
export const UNMAPPED_STRUCTURED: readonly (readonly [string, Record<string, unknown>])[] = [
  ["api_error_status 400", { api_error_status: 400 }],
  ["api_error_status 500", { api_error_status: 500 }],
  ["error unknown", { error: "unknown" }],
  ["error invalid_request", { error: "invalid_request" }],
  ["error server_error", { error: "server_error" }],
];

/** Quota, billing, auth and transient wording, each with the class its text names (B2). */
export const FAULT_WORDING: readonly (readonly [string, string])[] = [
  ["You've hit your limit", "usage-limit"],
  ["Claude usage limit reached", "usage-limit"],
  ["Your credit balance is too low to access the API", "billing"],
  ["You're out of extra usage", "billing"],
  ["Not logged in · Please run /login", "auth"],
  ["OAuth token has expired", "auth"],
  ["rate limit reached", "rate-limit"],
];

/**
 * The narrow, numberless billing and auth phrases that stop a claimless clean result (#607
 * round 3, L1), each with its class.
 */
export const CLEAN_RESULT_FAULT_PHRASES: readonly (readonly [string, string])[] = [
  ["Credit balance is too low", "billing"],
  ["You're out of extra usage", "billing"],
  ["Please run /login", "auth"],
  ["Not logged in", "auth"],
  ["Invalid API key", "auth"],
  ["OAuth token has expired", "auth"],
];

/** Task data that shares words with the billing / auth vocabulary; always the agent's (L1). */
export const CLEAN_RESULT_TASK_DATA = [
  "billing address updated",
  "qty 429; HTTP 401",
  "credential field cleared",
  "Fixed the quota column and the forbidden flag; 403 rows left.",
  "Set the API key column and the OAuth login field; credit unchanged.",
] as const;

/**
 * Claim lines with a Unicode space, a tab, a format character or surrounding whitespace in
 * them (#611), each with the claim it is read as. Spelled by code point.
 */
export const FOLDED_CLAIM_LINES: readonly (readonly [string, string, "done" | "not-done"])[] = [
  ["NOT<NBSP>DONE", `NOT${ch(0x00a0)}DONE`, "not-done"],
  ["NOT<U+2009>DONE", `NOT${ch(0x2009)}DONE`, "not-done"],
  ["NOT<TAB>DONE", "NOT\tDONE", "not-done"],
  ["N<ZWSP>OT DONE", `N${ch(0x200b)}OT DONE`, "not-done"],
  ["DONE<NBSP>", `DONE${ch(0x00a0)}`, "done"],
  ["NOT<U+202F>DONE", `NOT${ch(0x202f)}DONE`, "not-done"],
  ["NOT<U+3000>DONE", `NOT${ch(0x3000)}DONE`, "not-done"],
  ["NOT<WJ U+2060>DONE", `NOT${ch(0x2060)}DONE`, "not-done"],
  ["NOT<two spaces>DONE", "NOT  DONE", "not-done"],
  ["<TAB>NOT DONE<NBSP><TAB>", `\tNOT DONE${ch(0x00a0)}\t`, "not-done"],
  ["DONE<ZWSP>", `DONE${ch(0x200b)}`, "done"],
  ["<BOM U+FEFF>DONE", `${ch(0xfeff)}DONE`, "done"],
  ["D<SHY U+00AD>ONE", `D${ch(0x00ad)}ONE`, "done"],
];

/** Last lines that are still not a claim once folded (#611): no new words, no case folding. */
export const NON_CLAIM_LINES = [
  "DONE.",
  "done",
  "Done",
  "not done",
  "NOT-DONE",
  `NOT${ch(0x2011)}DONE`,
  "NOTDONE",
  `NOT${ch(0x200b)}DONE.`,
  "NOT DONE yet",
  "DONE!",
  "N0T DONE",
] as const;

/** `s` in fullwidth forms: ASCII U+0021-U+007E to U+FF01-U+FF5E, a space to U+3000. */
export const fullwidth = (s: string) =>
  [...s]
    .map((c) => {
      const code = c.charCodeAt(0);
      if (c === " ") return ch(0x3000);
      return code >= 0x21 && code <= 0x7e ? ch(code + 0xfee0) : c;
    })
    .join("");

/**
 * Quota, billing and auth wording spelled with a look-alike letter of another script or in
 * compatibility (fullwidth, ligature) forms (#648, F-D from #607), each with the class its
 * ASCII spelling names. Spelled by code point, so no look-alike sits in the source. None
 * matches any vocabulary on its raw text (pinned by a test); each matches once folded. Every
 * phrase is also one the claimless clean-result exception covers (the usage quota or the
 * narrow L1 sets), so it stops on every shape.
 */
export const CONFUSABLE_FAULT_PHRASES: readonly (readonly [string, string, string])[] = [
  ["Cyrillic i U+0456 in limit (#648)", `You've hit your l${ch(0x0456)}mit`, "usage-limit"],
  ["Cyrillic e U+0435 in Credit (#648)", `Cr${ch(0x0435)}dit balance is too low`, "billing"],
  ["fullwidth usage limit (#648)", fullwidth("usage limit"), "usage-limit"],
  ["fullwidth 5-hour limit reached", fullwidth("5-hour limit reached"), "usage-limit"],
  ["Cyrillic a U+0430 in extra", `You're out of extr${ch(0x0430)} usage`, "billing"],
  ["Cyrillic o U+043E in Not", `N${ch(0x043e)}t logged in`, "auth"],
  [
    "Greek capital Omicron U+039F and Cyrillic o in OAuth token",
    `${ch(0x039f)}Auth t${ch(0x043e)}ken has expired`,
    "auth",
  ],
  ["fullwidth solidus U+FF0F in /login", `Please run ${ch(0xff0f)}login`, "auth"],
  [
    "Cyrillic capitals I U+0406 and A U+0410 in Invalid API key",
    `${ch(0x0406)}nvalid ${ch(0x0410)}PI key`,
    "auth",
  ],
  ["Armenian u U+057D in usage", `You're out of extra ${ch(0x057d)}sage`, "billing"],
  ["dotless i U+0131 in limit", `Weekly l${ch(0x0131)}mit reached`, "usage-limit"],
  [
    "Cyrillic e, a fullwidth apostrophe and NBSP together",
    `You${ch(0xff07)}ve${ch(0x00a0)}hit your usag${ch(0x0435)} limit`,
    "usage-limit",
  ],
  ["ZWSP and Cyrillic i in Opus limit", `Op${ch(0x200b)}us l${ch(0x0456)}mit`, "usage-limit"],
  // NFKC turns the small em dash into U+2014, which the hyphen fold then turns into "-": the
  // letter fold must run before the spacing fold.
  ["small em dash U+FE58 in 5-hour", `5${ch(0xfe58)}hour limit`, "usage-limit"],
];

/**
 * Broad-vocabulary wording in folded forms (#648), classified only on a run that did not
 * complete normally (the broad vocabulary never touches a clean result). Each misses the
 * vocabulary on its raw text.
 */
export const CONFUSABLE_BROAD_FAULTS: readonly (readonly [string, string, string])[] = [
  ["ffi ligature U+FB03 in insufficient", `insu${ch(0xfb03)}cient credits`, "billing"],
  ["fullwidth quota", `${fullwidth("quota")} exceeded`, "billing"],
  ["fullwidth 401", `HTTP ${fullwidth("401")}`, "auth"],
  ["Cyrillic o in Too many requests", `T${ch(0x043e)}${ch(0x043e)} many requests`, "rate-limit"],
  ["fullwidth rate limit", fullwidth("rate limit"), "rate-limit"],
];

/**
 * Last lines that are a claim only once letter-folded: a look-alike or fullwidth `DONE` /
 * `NOT DONE` (#648). The claim parser does not letter-fold, so each stays `no-claim`, and a
 * claimless result with quota, billing or auth wording still stops (fail closed).
 */
export const CONFUSABLE_CLAIM_LINES = [
  `D${ch(0x041e)}NE`, // Cyrillic capital O
  `N${ch(0x039f)}T DONE`, // Greek capital Omicron
  fullwidth("DONE"),
  fullwidth("NOT DONE"),
  `DON${ch(0x0415)}`, // Cyrillic capital E
] as const;

/**
 * Ordinary agent text in other scripts or in fullwidth forms that names no fault once folded
 * (#648): always the agent's outcome on a clean result, with or without a claim line.
 */
export const OTHER_SCRIPT_PROSE = [
  // Russian: "Done, the limit was not reached; the table is updated."
  "Готово, лимит не достигнут; таблица обновлена.",
  // Greek: "The quota column was updated."
  "Η στήλη ποσοστού ενημερώθηκε.",
] as const;
export const FOLDED_TASK_TEXT = [
  ...OTHER_SCRIPT_PROSE,
  // Fullwidth task data that the broad vocabulary matches once folded: only ever applied to a
  // run that did not complete normally, never to a clean result.
  fullwidth("qty 429; HTTP 401; billing address updated"),
  `${fullwidth("credential")} field cleared; ${ch(0x0456)}tem 403 fixed`,
] as const;

/**
 * For each Latin letter the look-alike table maps to (#804 round 2, B2), a minimal phrase that
 * needs that letter to match its vocabulary, and the class it names on a failed run. Every
 * occurrence of the letter in the phrase is replaced by the look-alike under test; with the
 * letter replaced by "#" instead, the phrase names nothing (pinned by the test).
 */
export const PHRASE_FOR_LETTER: Readonly<Record<string, readonly [string, string]>> = {
  a: ["usage limit", "usage-limit"],
  b: ["forbidden", "auth"],
  c: ["credit balance", "billing"],
  d: ["credit balance", "billing"],
  e: ["credit balance", "billing"],
  g: ["usage limit", "usage-limit"],
  h: ["authentication failed", "auth"],
  i: ["credit balance", "billing"],
  k: ["api key", "auth"],
  l: ["credit balance", "billing"],
  m: ["too many requests", "rate-limit"],
  n: ["credit balance", "billing"],
  o: ["overloaded", "rate-limit"],
  p: ["api key", "auth"],
  q: ["too many requests", "rate-limit"],
  s: ["usage limit", "usage-limit"],
  t: ["credit balance", "billing"],
  u: ["usage limit", "usage-limit"],
  v: ["overloaded", "rate-limit"],
  w: ["weekly limit", "usage-limit"],
  x: ["token has expired", "auth"],
  y: ["too many requests", "rate-limit"],
  z: ["unauthorized", "auth"],
};

/**
 * Russian prose with ASCII limit wording beside it (#804 round 2, B2, V5). It names no fault,
 * but it WOULD stop if the table folded ordinary Cyrillic letters such as л, и, м, т ("лимит"
 * would read "limit"). Spelled by code point.
 */
const ru = (...codes: number[]) => String.fromCharCode(...codes);
const LIMIT_RU = ru(0x43b, 0x438, 0x43c, 0x438, 0x442); // лимит
export const RUSSIAN_LIMIT_PROSE = [
  // "недельный лимит reached"
  `${ru(0x43d, 0x435, 0x434, 0x435, 0x43b, 0x44c, 0x43d, 0x44b, 0x439)} ${LIMIT_RU} reached`,
  `${LIMIT_RU} exceeded`,
  `${LIMIT_RU} resets ${ru(0x437, 0x430, 0x432, 0x442, 0x440, 0x430)}`, // "лимит resets завтра"
] as const;

/**
 * The verifier's examples of stops main made that the fold alone lost (#804 round 2, N1), each
 * with main's class. Spelled by code point.
 */
export const MAIN_STOPS_THE_FOLD_LOST: readonly (readonly [string, string, string])[] = [
  // ошибка401: a folded "а" became a word character before the \b of \b401\b.
  ["Cyrillic word glued to 401", `${ru(0x43e, 0x448, 0x438, 0x431, 0x43a, 0x430)}401`, "auth"],
  // A Cyrillic а glued to "resets": folded, the \b of \bresets? is gone.
  ["Cyrillic a glued to resets", `${ch(0x0430)}resets tomorrow`, "usage-limit"],
  // A circled digit one before 401: NFKC makes it 1401.
  ["circled 1 glued to 401", `${ch(0x2460)}401`, "auth"],
  // Folded, the lookbehind (?<!rate) sees "rate" and the usage phrase no longer matches.
  ["Cyrillic a in rate before limit reached", `r${ch(0x0430)}te limit reached`, "usage-limit"],
  // NFKC composes w + U+0301 into one letter, so "too low" no longer matches.
  ["combining acute after too low", `Credit balance is too low${ch(0x0301)}`, "billing"],
];

/**
 * A frozen copy of origin/main's text classifier without #648's fold (`vocabularyForms` at
 * origin/main af8f6ed3): the vocabularies applied to the spacing forms of the raw text only. The oracle for the property
 * test that the fold never loses a stop main made (#804 round 2, N1). Never imported by `src/`.
 */
function mainForms(text: string): readonly string[] {
  const hyphens = text.replace(/[‐-―]/g, "-");
  return [hyphens.replace(/\p{Cf}/gu, ""), hyphens.replace(/\p{Cf}/gu, " ")].map((s) =>
    s.replace(/\s+/g, " "),
  );
}
const mainMatches = (v: RegExp, t: string) => mainForms(t).some((f) => v.test(f));
export interface MainVocabularies {
  readonly auth: RegExp;
  readonly billing: RegExp;
  readonly usage: RegExp;
  readonly rate: RegExp;
  readonly cleanAuth: RegExp;
  readonly cleanBilling: RegExp;
}
export function mainClassOfText(v: MainVocabularies, t: string): string | null {
  if (mainMatches(v.auth, t)) return "auth";
  if (mainMatches(v.billing, t)) return "billing";
  if (mainMatches(v.usage, t)) return "usage-limit";
  if (mainMatches(v.rate, t)) return "rate-limit";
  return null;
}
export function mainClassOfClaimlessCleanResult(v: MainVocabularies, t: string): string | null {
  if (mainMatches(v.cleanAuth, t)) return "auth";
  if (mainMatches(v.cleanBilling, t)) return "billing";
  if (mainMatches(v.usage, t)) return "usage-limit";
  return null;
}

/** The classes that stop the run at once (never a back-off, a re-run or the agent's outcome). */
export const STOP_CLASSES: ReadonlySet<string> = new Set(["auth", "billing", "usage-limit"]);

/** One run with a result event, as the field-boundary differential builds it (#804 round 3). */
export interface ResultRun {
  readonly text: string;
  readonly isError: boolean;
  readonly code: number;
  /** The result's `errors` field; `undefined` leaves it out. */
  readonly errors: unknown;
  /** A structured `error` on the result: `rate_limit` (mapped) or `invalid_request` (unmapped). */
  readonly error?: "rate_limit" | "invalid_request";
  readonly stderr: string;
}

/**
 * A frozen copy of origin/main's whole decision for a run with a result event, before #804
 * (`classOfUncleanRun` and `interpretResult` at origin/main e60c2ee5): main joins the result
 * text, the strings of an `errors` ARRAY (no other shape) and stderr with newlines; it never
 * reads `errors` on a `success` result with exit 0; a clean claimless result is tested on its
 * text and stderr. Returns the class, or `none` for the agent's outcome. Never imported by `src/`.
 */
export function mainClassOfResultRun(v: MainVocabularies, run: ResultRun): string {
  const structured =
    run.error === "rate_limit" ? "rate-limit" : run.error === undefined ? null : "error-result";
  const errored = run.isError || run.code !== 0 || structured !== null;
  if (!errored) {
    const last = run.text.trimEnd().split("\n").pop() ?? "";
    const forms = mainForms(last).map((f) => f.trim());
    if (forms.includes("DONE") || forms.includes("NOT DONE")) return "none";
    return mainClassOfClaimlessCleanResult(v, `${run.text}\n${run.stderr}`) ?? "none";
  }
  const strings = Array.isArray(run.errors)
    ? run.errors.filter((e): e is string => typeof e === "string")
    : [];
  const joined = `${run.text}\n${strings.join("\n")}\n${run.stderr}`;
  if (structured === "rate-limit") return mainMatches(v.usage, joined) ? "usage-limit" : structured;
  return mainClassOfText(v, joined) ?? structured ?? "error-result";
}

/**
 * Seeded field-boundary splits (#804 round 3, B3): each sample cuts a text in two, at a space or
 * anywhere, and puts the halves in two adjacent fields of a result run: the result text,
 * `errors` (a string, an array's strings, `[{message}]`, or two array entries) and stderr, on a
 * `success` result at exit 0, an error result at exit 1, or with a structured error.
 * Deterministic (mulberry32), so a failure reproduces.
 */
export function fieldSplitSamples(
  seed: number,
  count: number,
  texts: readonly string[],
): ResultRun[] {
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const shapes: readonly ((
    a: string,
    b: string,
  ) => Pick<ResultRun, "text" | "errors" | "stderr">)[] = [
    (a, b) => ({ text: "Edited.", errors: a, stderr: b }),
    (a, b) => ({ text: "Edited.", errors: [a], stderr: b }),
    (a, b) => ({ text: "Edited.", errors: [{ message: a }], stderr: b }),
    (a, b) => ({ text: a, errors: b, stderr: "" }),
    (a, b) => ({ text: a, errors: [b], stderr: "" }),
    (a, b) => ({ text: a, errors: undefined, stderr: b }),
    (a, b) => ({ text: a, errors: [], stderr: b }),
    (a, b) => ({ text: a, errors: ["something odd"], stderr: b }),
    (a, b) => ({ text: "", errors: [a, b], stderr: "" }),
    (a, b) => ({ text: "", errors: [{ message: a }, b], stderr: "" }),
  ];
  const envelopes: readonly Pick<ResultRun, "isError" | "code" | "error">[] = [
    { isError: false, code: 0 },
    { isError: true, code: 1 },
    { isError: true, code: 1, error: "invalid_request" },
    { isError: true, code: 1, error: "rate_limit" },
  ];
  const out: ResultRun[] = [];
  for (let n = 0; n < count; n++) {
    const t = pick(texts);
    const spaces = [...t.matchAll(/ /g)].map((m) => m.index);
    const at =
      spaces.length > 0 && rand() < 0.8 ? pick(spaces) : Math.floor(rand() * (t.length + 1));
    const [a, b] = rand() < 0.5 ? [t.slice(0, at), t.slice(at)] : [t.slice(0, at), t.slice(at + 1)];
    out.push({ ...pick(shapes)(a, b), ...pick(envelopes) });
  }
  return out;
}

/**
 * Seeded random edits of fault wording (#804 round 2, N1): one to three inserts or replacements
 * from a pool of look-alikes, other-script letters, combining marks, circled and fullwidth
 * digits, format characters and Unicode spaces. Deterministic (mulberry32), so a failure
 * reproduces.
 */
export function editedFaultSamples(
  seed: number,
  count: number,
  bases: readonly string[],
): string[] {
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pool = [
    0x0430, 0x043e, 0x0435, 0x0456, 0x0448, 0x0431, 0x043b, 0x0441, 0x03b1, 0x03f2, 0x03c2, 0x0301,
    0x0308, 0x0327, 0x2460, 0x2461, 0xff11, 0xff10, 0x200b, 0x2060, 0x00a0, 0x2011, 0x0072, 0x0034,
    0x0030, 0x0031, 0x0020,
  ].map((c) => String.fromCodePoint(c));
  pool.push(String.fromCodePoint(0x1d6c2), "rate ", `${ch(0x0430)}resets `);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const out: string[] = [];
  for (let n = 0; n < count; n++) {
    let t = pick(bases);
    const edits = 1 + Math.floor(rand() * 3);
    for (let e = 0; e < edits; e++) {
      const at = Math.floor(rand() * (t.length + 1));
      const replace = rand() < 0.5 && at < t.length;
      t = t.slice(0, at) + pick(pool) + t.slice(replace ? at + 1 : at);
    }
    out.push(t);
  }
  return out;
}

/** Thin space (U+2009). */
export const THIN_SPACE = ch(0x2009);

/** ZWSP (U+200B). */
export const ZWSP = ch(0x200b);

/** NBSP (U+00A0). */
export const NBSP = String.fromCharCode(0x00a0);

/** `phrase` with every ASCII space replaced by `space`. */
export const spaced = (phrase: string, space: string) => phrase.replaceAll(" ", space);

/** A scratch dir removed after the test file (#1202; test/helpers/tmp.ts). */
export const tmp = (prefix = "myco-pilot-") => tempDir(prefix);

export function config(pacing: Partial<PacingConfig> = {}) {
  return pilotConfig(PUBLISHED, { ...DEFAULT_PACING, ...pacing });
}

export async function dryRun(
  outDir: string,
  opts: {
    driver?: PilotDriver;
    pacing?: Partial<PacingConfig>;
    clock?: ReturnType<typeof virtualClock>;
    log?: string[];
  } = {},
) {
  const clock = opts.clock ?? virtualClock();
  const result = await runPilot({
    config: config(opts.pacing),
    published: PUBLISHED,
    outDir,
    repoRoot: ROOT,
    oracleSources: SOURCES,
    driver: opts.driver ?? fakeDriver(),
    plannerModelId: PILOT_DRY_RUN_PLANNER,
    sleep: clock.sleep,
    now: clock.now,
    log: (l) => opts.log?.push(l),
  });
  return { result, clock };
}
