import { type Action, checkPurity } from "./index.ts";

export class PixelRouteError extends Error {}

export interface Screenshot {
  mimeType: "image/png" | "image/jpeg";
  data: string;
}

/**
 * What actually happened to one Cua action, kept distinct because the previous
 * single `refused` boolean conflated four different events (TIF-167).
 *
 * The distinction is not cosmetic. `C1.execute` used to return
 * `refused: result.isError === true || effect === "refused"`, so a *routing*
 * refusal - the delivery layer declining to send the input at all - was
 * indistinguishable from the model failing to save. arm-003c's
 * `cua-action-refused` was read as the latter for a day when it was the former,
 * and the probe on 2026-11-23 settled it: background `key_combo` on a SALFRAME
 * window is refused before the app is ever reached, identically for Ctrl+S and
 * for Ctrl+F12.
 *
 * - `routing-refused`   the delivery layer declined to deliver; the app never saw
 *                       it. NOT a model outcome.
 * - `delivered-stalled` the input landed but Cua could not confirm the target read
 *                       it within its budget. NOT a model outcome: it is unproven
 *                       whether the app acted, and Cua requires reading the target
 *                       before repeating rather than blind-retrying.
 * - `delivered`         the input landed, and `verified` says whether Cua
 *                       confirmed it took effect. Always carries that flag.
 *                       `verified: false` means the call succeeded without
 *                       confirmation - it is NOT the same as a stall, which says
 *                       the target never acknowledged reading it.
 * - `save-failed`       a save was attempted, was delivered, and did not take. This
 *                       is the ONLY outcome that counts against the model.
 *
 * `save-failed` is NOT produced by `classify` and cannot be: whether a save took
 * effect is not visible in the transport response. Cua answers "did I deliver
 * this input", and the save's success is established separately by the judge
 * reading the document (`c1-judge.ts` returns `modified` when the cell is still
 * dirty). It is in the union so the four transport outcomes have a name to be
 * resolved into, and so a caller cannot add a fifth without noticing. Writing it
 * from `classify` would be reporting a delivery as a document state, which is
 * exactly the conflation this type exists to undo.
 *
 * **IF YOU WANT THE MODEL OUTCOME, READ THE JUDGE'S `modified`.** That is where it
 * lives, per row and with attribution - arm-002 scored 16 rows `modified` with
 * "Document left open, unsaved (c1-judge.ts:32)", and those rows are the
 * comparison axis for anything after them. A transport outcome saying
 * `delivered` means only that the input landed; it is silent on whether the
 * document changed, and reading `delivered` as success is the mistake this whole
 * type was introduced to prevent.
 *
 * This name is reserved rather than removed so that the boundary is visible at
 * the place a reader would otherwise expect a save verdict to be. If a future arm
 * needs a save outcome on the transport side, that is a deliberate contract
 * change against evidence the judge's vocabulary is insufficient - not a value
 * to start writing from `classify`.
 */
export type CuaOutcome = "routing-refused" | "delivered" | "delivered-stalled" | "save-failed";

/** Where an action ended up being delivered. Recorded per action (TIF-167). */
export type DeliveryMode = "background" | "foreground";

export interface Mcp {
  request(method: string, params: object): Promise<unknown>;
  notify(method: string): Promise<void>;
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Refusal codes where the delivery layer declined *and* says a mode change would
 * help. Three rather than one because Cua's own taxonomy names three
 * (docs/research/adapters.md:655): `background_occluded` and
 * `background_uipi_blocked` refuse an input from the background layer for the
 * same reason `background_unavailable` does and carry the same escalation, so
 * treating only the one observed in the probe as retryable would silently
 * under-escalate on a different desktop condition.
 */
const ESCALATABLE_REFUSALS: Record<string, true> = {
  background_unavailable: true,
  background_occluded: true,
  background_uipi_blocked: true,
};

/**
 * Turn one raw Cua response into a single outcome.
 *
 * Order matters. The retryable refusals are checked before the generic
 * `effect === "refused"`, because a refusal the delivery layer can escalate is a
 * different event from one it cannot: only the former should be retried in
 * foreground mode, and conflating them would either retry something unfixable or
 * drop the only escape hatch that works.
 *
 * The core distinction this function exists to preserve: **a transport fault is
 * not a routing refusal.** `isError` used to mean "the app never saw it", but a
 * tool that ran and then errored has no such implication, and Cua reports that as
 * `tool_invocation_failed`. Reading it as `routing-refused` would hide a delivery
 * failure behind "not a model outcome" - the same conflation class this whole
 * change removes, one layer down.
 */
function classify(result: unknown): {
  outcome: CuaOutcome;
  escalatable: boolean;
  verified?: boolean;
} {
  const outer = record(result);
  const inner = record(outer.structuredContent);
  const { effect, verified, path, code } = inner;
  if (typeof path === "string" && !["pixel", "key_events", "key_events_fg"].includes(path))
    throw new PixelRouteError("unexpected Cua delivery path");

  // Always a boolean, never absent. `verified` used to be spread in only when Cua
  // supplied it, so a `delivered` could carry no verification flag at all - and a
  // consumer reading "no flag" as "no problem" would treat an unconfirmed delivery
  // as a confirmed one. The absent case is now an explicit `false`.
  const verifiedField = { verified: verified === true };

  // The delivery layer declined, and says a mode change would work.
  if (typeof code === "string" && ESCALATABLE_REFUSALS[code] === true)
    return { outcome: "routing-refused", escalatable: true, ...verifiedField };

  // The tool ran and failed. Not a delivery refusal, and NOT to be retried
  // blindly: Cua's own message for a stall says the input may still appear and to
  // inspect the target first. Matched on the code alone - requiring
  // `foreground_restored` to be a boolean would misroute the text-only form,
  // which is how the probe itself received the stall.
  if (code === "tool_invocation_failed")
    return { outcome: "delivered-stalled", escalatable: false, ...verifiedField };

  // The input landed, and its effect could not be confirmed. A dismissal and a
  // success both read this way from the transport (`effect: "unverifiable"` was
  // what Escape returned), so this is `delivered` with the caveat recorded rather
  // than a distinct outcome: only the judge can tell the two apart.
  if (effect === "unverifiable")
    return { outcome: "delivered", escalatable: false, ...verifiedField };

  // An error with no routing signifier is a TOOL fault, not a delivery refusal.
  //
  // This is the branch that was missing. Cua signifies a routing refusal in
  // structured form - `effect: "refused"`, or a background_* code - and the probe
  // confirmed both. An `isError` carrying only prose (the shape the probe itself
  // received for a stall: a `content[].text` message with no `structuredContent`
  // at all) has no such signifier, so reading it as "the app never saw it" was an
  // assumption, not an observation. Treating it as a stall says what is actually
  // known - the call ran and did not succeed, and whether the input landed is
  // unconfirmed - and keeps it out of `routing-refused`, where it would have been
  // filed as "not a model outcome" while in fact describing a delivery failure.
  if (outer.isError === true && effect !== "refused")
    return { outcome: "delivered-stalled", escalatable: false, ...verifiedField };

  // A refusal Cua states but cannot escalate.
  if (outer.isError === true || effect === "refused")
    return { outcome: "routing-refused", escalatable: false, ...verifiedField };

  return { outcome: "delivered", escalatable: false, ...verifiedField };
}

/**
 * One Cua answer to an action, as closed codes only (#1344, for run c1-live-001-r8). r7's
 * foreground Ctrl+S was `delivered` and did not save, and the repo cannot tell why: Cua's own
 * key handling is not in it. The only foreground Ctrl+S ever seen to reach Calc (the 2026-11-23
 * probe, which opened Save As) answered a 2000 ms stall, not `delivered`. So each attempt's
 * class is kept: the fields Cua's answers have carried (`code`, `effect`, `path`, `event_kind`,
 * `foreground_restored`, `verified`), each reduced to a fixed list, anything else `other`.
 * `eventKind: "key_combo"` says Cua parsed the key as a chord with its modifier.
 */
export interface CuaAttemptClass {
  readonly isError: boolean;
  readonly code:
    | "background_unavailable"
    | "background_occluded"
    | "background_uipi_blocked"
    | "tool_invocation_failed"
    | "other"
    | null;
  readonly effect: "applied" | "unverifiable" | "refused" | "other" | null;
  readonly path: "pixel" | "key_events" | "key_events_fg" | null;
  readonly eventKind: "key_combo" | "other" | null;
  readonly foregroundRestored: boolean | null;
  readonly verified: boolean;
  /**
   * #1406: the code Cua actually sent when it is off the closed list (`code: "other"`), kept so
   * a halted run can name it: lower-cased, every character outside `[a-z0-9_]` written `_`, at
   * most `CUA_UNLISTED_CODE_MAX` characters. Absent when the code is listed, absent, or empty
   * after sanitising. Operator-only: it is in the guest log, never in an agent-facing reply.
   */
  readonly unlistedCode?: string;
  /**
   * #1406: Cua's own message for an error answer (its `content[]` text), for the operator only:
   * printable ASCII (anything else written as a space, runs of spaces collapsed), at most
   * `CUA_NOTE_MAX` characters. The one free-text field of an attempt. Absent when Cua sent no
   * text or the answer is not an error. Never in an agent-facing reply (CLAUDE.md section 6).
   */
  readonly note?: string;
}

/** The longest unlisted Cua code an attempt keeps (#1406). */
export const CUA_UNLISTED_CODE_MAX = 48;
/** The longest Cua message an attempt keeps for the operator (#1406). */
export const CUA_NOTE_MAX = 160;

/** An unlisted code as an attempt keeps it (#1406), or undefined. */
function unlistedCode(code: unknown): string | undefined {
  if (typeof code !== "string") return undefined;
  const clean = code
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .slice(0, CUA_UNLISTED_CODE_MAX);
  return /[a-z0-9]/.test(clean) ? clean : undefined;
}

/** Cua's message text for an error answer, as an attempt keeps it (#1406), or undefined. */
function cuaNote(outer: Record<string, unknown>): string | undefined {
  if (outer.isError !== true || !Array.isArray(outer.content)) return undefined;
  const texts: string[] = [];
  for (const item of outer.content) {
    const { type, text } = record(item);
    if (type === "text" && typeof text === "string") texts.push(text);
  }
  const clean = texts
    .join(" | ")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, CUA_NOTE_MAX)
    .trim();
  return clean === "" ? undefined : clean;
}

const ATTEMPT_CODES = [
  "background_unavailable",
  "background_occluded",
  "background_uipi_blocked",
  "tool_invocation_failed",
] as const;
const ATTEMPT_EFFECTS = ["applied", "unverifiable", "refused"] as const;
const ATTEMPT_PATHS = ["pixel", "key_events", "key_events_fg"] as const;

function oneOf<T extends string>(list: readonly T[], value: unknown): T | "other" | null {
  if (value === undefined || value === null) return null;
  return (list as readonly unknown[]).includes(value) ? (value as T) : "other";
}

/** The closed-code class of one raw Cua answer. Never throws. */
export function cuaAttemptClass(result: unknown): CuaAttemptClass {
  const outer = record(result);
  const inner = record(outer.structuredContent);
  const path = oneOf(ATTEMPT_PATHS, inner.path);
  const code = oneOf(ATTEMPT_CODES, inner.code);
  const unlisted = code === "other" ? unlistedCode(inner.code) : undefined;
  const note = cuaNote(outer);
  return {
    isError: outer.isError === true,
    code,
    effect: oneOf(ATTEMPT_EFFECTS, inner.effect),
    // `classify` throws on any other path before this is read.
    path: path === "other" ? null : path,
    eventKind: oneOf(["key_combo"], inner.event_kind),
    foregroundRestored:
      typeof inner.foreground_restored === "boolean" ? inner.foreground_restored : null,
    verified: inner.verified === true,
    ...(unlisted === undefined ? {} : { unlistedCode: unlisted }),
    ...(note === undefined ? {} : { note }),
  };
}

/**
 * Cua's `press_key` key names (#1344, key probe 3: its `tools/list` schema, 2026-12-17): `key` is
 * ONE key name ("return, tab, escape, up, down, left, right, space, delete, home, end, pageup,
 * pagedown, f1-f12, letter, digit") and the modifiers go separately in `modifiers` (`ctrl`,
 * `shift`, `alt`, `win`). The harness sent `key: "ctrl+s"`, and Cua's foreground delivery typed a
 * plain `s` into the cell. The schema is pinned in `test/baseline/fixtures/cua-press-key-schema.json`.
 *
 * Our chord grammar's named keys (`parseGuestChord`) map to Cua's names; Enter is Cua's
 * `return`. A key with no Cua name here (Insert, F13 and up, punctuation other than `-`) is not
 * expressible: it is never sent (`cuaKey` answers null).
 */
const CUA_KEY_NAMES: Readonly<Record<string, string>> = {
  enter: "return",
  tab: "tab",
  escape: "escape",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  space: "space",
  delete: "delete",
  home: "home",
  end: "end",
  pageup: "pageup",
  pagedown: "pagedown",
};

/** Cua's `press_key` modifier names, in the order the harness sends them. */
export const CUA_MODIFIERS = ["ctrl", "shift", "alt", "win"] as const;
export type CuaModifier = (typeof CUA_MODIFIERS)[number];

/** A key as Cua's `press_key` takes it: one key name, and its modifiers apart. */
export interface CuaKey {
  readonly key: string;
  readonly modifiers: readonly CuaModifier[];
}

/** Modifier spellings, as the policy's chord parse reads them (`src/policy/chord.ts`). */
const CUA_MODIFIER_OF: Readonly<Record<string, CuaModifier>> = {
  ctrl: "ctrl",
  control: "ctrl",
  shift: "shift",
  alt: "alt",
  option: "alt",
  meta: "win",
  cmd: "win",
  super: "win",
};

/** Named-key spellings, as the policy's chord parse reads them, by the parse's own name. */
const KEY_SPELLINGS: Readonly<Record<string, string>> = {
  enter: "enter",
  return: "enter",
  escape: "escape",
  esc: "escape",
  tab: "tab",
  space: "space",
  delete: "delete",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  home: "home",
  end: "end",
  pageup: "pageup",
  pagedown: "pagedown",
};

/**
 * #1418: keys outside the schema's list, each proven live to arrive as itself, sent only bare.
 * Key probe 4 (c1-keyprobe-004, #1409 issuecomment-7816982184 and issuecomment-7818614067) sent
 * each to Cua's foreground `press_key` after an `a` typed into Calc's cell editor: the guest hook
 * saw the expected virtual key, and the screenshot after it showed the editor go from `a` to empty
 * (Backspace) and to `a-` (`-`). No chord with either was shown, so a modifier with one is null.
 *
 * Cua's answer is never the proof: it answers "Sent" with `isError: false` to a name it does not
 * know while typing the name's first letter (`comma` typed `c`, `f13` typed `f`). So a key joins
 * this list only on a screenshot of its effect (`scripts/c1-key-shot-check.ts`), only as the
 * character or the name Cua was seen to deliver, and never as a word spelling. Insert and
 * `.` `,` `=` `;` `/` `` ` `` were seen by the hook only, and stay unmapped. The list is pinned
 * in the schema fixture's `provenLive`.
 */
const CUA_PROVEN_BARE: Readonly<Record<string, string>> = {
  backspace: "backspace",
  "-": "-",
};

/**
 * A key chord as Cua's `press_key` takes it (#1344), or null when Cua's schema cannot express it.
 * The chord is read as the policy reads it (`parseGuestChord`, `src/policy/chord.ts`, which this
 * module may not import: `test/baseline/import-graph.test.ts`), over the characters `pixelAction`
 * lets through: `+`-separated, empty parts dropped, the leading parts modifiers (Meta, Cmd and
 * Super are the Windows key `win`), the last part the key; a capital letter adds Shift. Any key
 * Cua has no name for, and any spelling the policy would not parse, is null. A test pins the
 * agreement with `parseGuestChord`.
 */
export function cuaKey(spec: string): CuaKey | null {
  const parts = spec.split("+").filter((p) => p !== "");
  const last = parts.pop();
  if (last === undefined) return null;
  const held = new Set<CuaModifier>();
  for (const part of parts) {
    const mod = CUA_MODIFIER_OF[part.toLowerCase()];
    if (mod === undefined || !Object.hasOwn(CUA_MODIFIER_OF, part.toLowerCase())) return null;
    held.add(mod);
  }
  const lower = last.toLowerCase();
  if (Object.hasOwn(CUA_PROVEN_BARE, lower))
    return held.size === 0
      ? Object.freeze({ key: CUA_PROVEN_BARE[lower] as string, modifiers: Object.freeze([]) })
      : null;
  let key: string | undefined;
  if (Object.hasOwn(KEY_SPELLINGS, lower)) key = CUA_KEY_NAMES[KEY_SPELLINGS[lower] as string];
  else if (/^f[0-9]+$/.test(lower)) {
    const n = Number(lower.slice(1));
    key = n >= 1 && n <= 12 ? `f${n}` : undefined;
  } else if (/^[a-z0-9]$/.test(lower)) {
    key = lower;
    if (last !== lower) held.add("shift");
  }
  if (key === undefined) return null;
  return Object.freeze({ key, modifiers: Object.freeze(CUA_MODIFIERS.filter((m) => held.has(m))) });
}

/**
 * Rule 2 (#1344): whether a key is sent with the model's `x`/`y`. Cua reads them as "pixel-click
 * there to focus, then send the key", and in key probe 3 that click put the cell back into edit
 * mode before every key. A command chord (any Ctrl, Alt or Win modifier: a Save, an undo, a copy)
 * acts on the window, not a point, and a click first could start a cell edit under it, so it is
 * sent WITHOUT `x`/`y`. A plain key, or Shift with a key, types or moves where the model aims it,
 * so it keeps them, as before.
 */
export function cuaKeyTakesPoint(key: CuaKey): boolean {
  return !key.modifiers.some((m) => m === "ctrl" || m === "alt" || m === "win");
}

/** Thrown before any Cua call for a key Cua's schema cannot express (#1344). */
export class CuaKeyUnmapped extends Error {
  constructor() {
    super("the key has no Cua press_key name");
  }
}

/**
 * The arguments a `press_key` action is sent to Cua with (#1344): `key` and `modifiers` apart,
 * `x`/`y` only on a key that takes a point (`cuaKeyTakesPoint`), `modifiers` only when there are
 * any. Throws `CuaKeyUnmapped` for a key Cua cannot express: it is never sent as written.
 */
export function cuaPressKeyArgs(args: Record<string, unknown>): Record<string, unknown> {
  const mapped = typeof args.key === "string" ? cuaKey(args.key) : null;
  if (mapped === null) throw new CuaKeyUnmapped();
  return {
    ...(cuaKeyTakesPoint(mapped) ? { x: args.x, y: args.y } : {}),
    key: mapped.key,
    ...(mapped.modifiers.length > 0 ? { modifiers: [...mapped.modifiers] } : {}),
  };
}

/**
 * Cua's window list around one key (#1344, for r8), as closed codes only: whether the target
 * window is listed, how many other Calc windows (a dialog, Save As, an error box) and other
 * windows there are, which kind is listed first, and which kind Cua marks as the foreground
 * window when its entries carry such a flag (`unknown` when none does). Whether the list's order
 * is the z-order is not in this repo, so `firstListed` is a fact about the list only.
 */
export interface C1WindowSnapshot {
  readonly targetListed: boolean;
  readonly otherCalcWindows: number;
  readonly otherWindows: number;
  readonly firstListed: "target" | "calc" | "other" | "none";
  readonly foreground: "target" | "calc" | "other" | "none" | "unknown";
}

/**
 * #1406: a `list_windows` answer Cua refused (`isError`), as its attempt class (`cuaAttemptClass`:
 * the closed `code`, an off-list code as `unlistedCode`, Cua's text as the capped, sanitised
 * `note`), so a run with no window list can tell "Cua refused it, and why" from "no list". There
 * is still no window list. Operator-only: it goes to the guest log, never to the model.
 */
export interface C1WindowsRefused {
  readonly refused: CuaAttemptClass;
}

/** The fields a window entry may mark the foreground window with, if Cua sends one. */
const FOCUS_FIELDS = ["is_foreground", "foreground", "is_focused", "focused", "is_active"];

/** The window list in a `list_windows` answer: structured, or as JSON text. */
function windowEntries(result: Record<string, unknown>): Record<string, unknown>[] | undefined {
  const fromStructured = record(result.structuredContent).windows;
  if (Array.isArray(fromStructured)) return fromStructured.map(record);
  if (!Array.isArray(result.content)) return undefined;
  for (const item of result.content) {
    const { type, text } = record(item);
    if (type !== "text" || typeof text !== "string") continue;
    try {
      const parsed = record(JSON.parse(text)).windows;
      if (Array.isArray(parsed)) return parsed.map(record);
    } catch {}
  }
  return undefined;
}

/**
 * The window holding the guest's foreground, as closed codes (#1350, run c1-live-001-r8): whether
 * it is the target window (Calc's frame, by handle and pid), another window of Calc's pid (a
 * dialog), another process's window, or none; and its window class reduced to a closed code.
 * No handle, pid or title is kept.
 */
export interface C1ForegroundSnapshot {
  readonly kind: "target" | "calc" | "other" | "none";
  readonly windowClass: "calc-frame" | "calc-other" | "console" | "other" | "none";
}

/**
 * What a foreground escalation saw (#1350): whether the target's foreground was verified before
 * the key, the foreground window when the key was sent (`atChord`, null when it could not be
 * read), and right after Cua answered (`after`, null when not read or not readable).
 */
export interface C1ForegroundRecord {
  readonly verified: boolean;
  readonly atChord: C1ForegroundSnapshot | null;
  readonly after: C1ForegroundSnapshot | null;
}

/**
 * The guest's foreground, by myco-agent's `foreground` op (#1350). Given `raise`, the agent
 * first raises that window by its handle (no key is sent to do it); either way it answers the
 * window that holds the foreground, as `{ hwnd, pid, class }`. A throw, or any other answer, is
 * a foreground that cannot be read.
 */
export type C1ForegroundProbe = (raise?: { hwnd: number; pid: number }) => Promise<unknown>;

/**
 * The guest-side probes around a foreground-escalated key (#1359, for run c1-live-001-r11). In
 * r10 a `ctrl+s` went to a verified Calc frame and Calc did not save, and the repo cannot see
 * what Cua's foreground path injects. So, with these probes, myco-agent watches the key events
 * the guest's input system actually processes while Cua sends the key (a low-level keyboard
 * hook: it sees `SendInput`/`keybd_event` input, not posted window messages), and reads the
 * active cell over UNO before and after. Each call's answer is raw; `connectC1` reduces it to
 * closed codes and counts (`C1KeyTrace`). Any call that throws is a reading that is missing,
 * never a fault: the key is still sent.
 */
export interface C1KeyTraceProbe {
  /** Starts the guest's key trace for this key (as sent: `ctrl+s`). */
  start(key: string): Promise<unknown>;
  /** Stops it and answers the events it saw. */
  stop(): Promise<unknown>;
  /**
   * The active cell over UNO: its content kind, length and digest, and a digest of its address
   * (#1344; never its text or its address).
   */
  cell(): Promise<unknown>;
  /** A guest-side screenshot, saved on the guest; answers its guest path. */
  shot(): Promise<unknown>;
  /**
   * #1344 rule 3: Calc's modified flag over UNO (`true`/`false`). Optional: a probe without it
   * leaves the trace's flag readings null.
   */
  modified?(): Promise<unknown>;
}

/** A key event's key, as closed codes: a modifier, the key's own key, or any other key. */
export type C1TraceKey = "ctrl" | "shift" | "alt" | "win" | "key" | "other";
/** A modifier the guest reports held. */
export type C1TraceMod = "ctrl" | "shift" | "alt" | "win";

/** One key event the guest's input system processed during the key, in order. */
export interface C1KeyEvent {
  readonly key: C1TraceKey;
  readonly down: boolean;
  /** The event carried the injected flag (`LLKHF_INJECTED`): it came from `SendInput`. */
  readonly injected: boolean;
}

/** The active cell over UNO, as closed codes and a count (no text). */
export interface C1CellSnapshot {
  readonly kind: "empty" | "value" | "text" | "formula" | "range" | "none";
  readonly length: number;
}

/** What the chord probes saw around one foreground key (#1359), closed codes and counts only. */
export interface C1KeyTrace {
  /** The key events seen, in order (at most `C1_TRACE_MAX_EVENTS`); null when unreadable. */
  readonly events: readonly C1KeyEvent[] | null;
  /** Events seen past the cap; null when unreadable. */
  readonly overflow: number | null;
  /** The modifiers the guest reported held just before the key and just after. */
  readonly modsBefore: readonly C1TraceMod[] | null;
  readonly modsAfter: readonly C1TraceMod[] | null;
  /** Whether the foreground thread showed a system caret before and after the key. */
  readonly caretBefore: boolean | null;
  readonly caretAfter: boolean | null;
  /** The active cell before the key and after Cua answered, and whether its content is equal. */
  readonly cellBefore: C1CellSnapshot | null;
  readonly cellAfter: C1CellSnapshot | null;
  readonly cellSame: boolean | null;
  /** The guest path of the screenshot taken after the key; null when none was saved. */
  readonly screenshot: string | null;
  /**
   * #1344 rule 3 (key probe 3: the hook recorded no event for three keys that all landed): what
   * Calc showed around the key, independent of the hook. Calc's modified flag before the key
   * and after Cua answered; whether the active cell's address changed (Enter moves it); and the
   * UI Automation control type of the guest's focused element before and after (`C1_FOCUS_TYPES`;
   * a cell editor opening moves the focus). Each null when not read. Optional in a channel's
   * record: absent reads as null.
   */
  readonly modifiedBefore?: boolean | null;
  readonly modifiedAfter?: boolean | null;
  readonly cellMoved?: boolean | null;
  readonly focusBefore?: number | null;
  readonly focusAfter?: number | null;
}

/** The trace keeps at most this many key events. */
export const C1_TRACE_MAX_EVENTS = 32;

/** The UI Automation control type ids (`UIA_*ControlTypeId`) a focus reading may name. */
export const C1_FOCUS_TYPES = { min: 50000, max: 50040 } as const;

/** A focus reading as a closed code: a UIA control type id in range, else null. */
export function focusCode(value: unknown): number | null {
  return Number.isSafeInteger(value) &&
    (value as number) >= C1_FOCUS_TYPES.min &&
    (value as number) <= C1_FOCUS_TYPES.max
    ? (value as number)
    : null;
}
const TRACE_KEYS: readonly unknown[] = ["ctrl", "shift", "alt", "win", "key", "other"];
const TRACE_MODS: readonly unknown[] = ["ctrl", "shift", "alt", "win"];
const CELL_KINDS: readonly unknown[] = ["empty", "value", "text", "formula", "range", "none"];

function traceMods(value: unknown): readonly C1TraceMod[] | null {
  if (!Array.isArray(value) || value.length > TRACE_MODS.length) return null;
  if (!value.every((m) => TRACE_MODS.includes(m))) return null;
  return Object.freeze([...new Set(value as C1TraceMod[])]);
}

function caret(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

const isDigest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

function cellOf(
  answer: unknown,
): { snap: C1CellSnapshot; digest: string; address: string | null } | null {
  const { kind, length, digest, address } = record(answer);
  if (!CELL_KINDS.includes(kind)) return null;
  if (!Number.isSafeInteger(length) || (length as number) < 0) return null;
  if (!isDigest(digest)) return null;
  return {
    snap: Object.freeze({ kind: kind as C1CellSnapshot["kind"], length: length as number }),
    digest,
    // #1344: an agent that predates the address digest answers none: no reading.
    address: isDigest(address) ? address : null,
  };
}

function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** The key trace's stop answer as closed codes; null events when it is off-shape. Never throws. */
export function traceEvents(answer: unknown): {
  events: readonly C1KeyEvent[] | null;
  overflow: number | null;
} {
  const { events, overflow } = record(answer);
  if (!Array.isArray(events) || events.length > C1_TRACE_MAX_EVENTS)
    return { events: null, overflow: null };
  if (!Number.isSafeInteger(overflow) || (overflow as number) < 0)
    return { events: null, overflow: null };
  const out: C1KeyEvent[] = [];
  for (const item of events) {
    const { key, down, injected } = record(item);
    if (!TRACE_KEYS.includes(key) || typeof down !== "boolean" || typeof injected !== "boolean")
      return { events: null, overflow: null };
    out.push(Object.freeze({ key: key as C1TraceKey, down, injected }));
  }
  return { events: Object.freeze(out), overflow: overflow as number };
}

/** The console window classes (conhost, ConPTY, Windows Terminal). */
const CONSOLE_CLASSES = [
  "ConsoleWindowClass",
  "PseudoConsoleWindow",
  "CASCADIA_HOSTING_WINDOW_CLASS",
];

/** The agent's `foreground` answer as closed codes, or null when it is off-shape. Never throws. */
export function foregroundSnapshot(
  answer: unknown,
  target: { pid: number; window_id: number },
): C1ForegroundSnapshot | null {
  const { hwnd, pid, class: cls } = record(answer);
  if (!Number.isSafeInteger(hwnd) || (hwnd as number) < 0) return null;
  if (!Number.isSafeInteger(pid) || (pid as number) < 0) return null;
  if (typeof cls !== "string") return null;
  if (hwnd === 0) return { kind: "none", windowClass: "none" };
  const kind =
    hwnd === target.window_id && pid === target.pid
      ? "target"
      : pid === target.pid
        ? "calc"
        : "other";
  const windowClass =
    cls === ""
      ? "none"
      : cls === "SALFRAME"
        ? "calc-frame"
        : cls.startsWith("SAL")
          ? "calc-other"
          : CONSOLE_CLASSES.includes(cls)
            ? "console"
            : "other";
  return { kind, windowClass };
}

function isCalcEntry(w: Record<string, unknown>, pid: number): boolean {
  const app = typeof w.app_name === "string" ? w.app_name.toLowerCase() : "";
  return w.pid === pid || app.includes("soffice") || app.includes("calc");
}

export function pixelAction(input: unknown): Action {
  const { tool, arguments: args } = record(input);
  const { x, y, text, key } = record(args);
  if (
    (tool !== "click" && tool !== "type_text" && tool !== "press_key") ||
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    x < 0 ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    y < 0 ||
    Object.keys(record(input)).length !== 2 ||
    Object.keys(record(args)).length !== (tool === "click" ? 2 : 3)
  )
    throw new Error("invalid pixel action");
  if (tool === "type_text" && (typeof text !== "string" || text.length > 256))
    throw new Error("invalid pixel action");
  if (tool === "press_key" && (typeof key !== "string" || !/^[a-z0-9+_-]{1,32}$/i.test(key)))
    throw new Error("invalid pixel action");
  const action = { tool, arguments: args };
  if (!checkPurity("c1", { actions: [action], claims: [], deliveries: [] }).ok)
    throw new Error("impure pixel action");
  return action;
}

/**
 * `foreground` (#1350): the guest's foreground probe. With it, every foreground escalation first
 * raises the target window by its handle and verifies it holds the foreground (the target, or
 * another window of Calc's pid: a Calc dialog the target owns) before the key is sent; one it
 * cannot verify is not sent at all, and is answered as the background attempt's
 * `routing-refused` with `foreground.verified: false`. Without it (the C1 sweep), the escalation
 * is unchanged and carries no `foreground` record.
 *
 * `keyTrace` (#1359): with it, a foreground `press_key` (one that is sent) is wrapped in the
 * guest's key trace and active-cell reads, and a guest screenshot is taken after it; the answer
 * carries them as `keyTrace` (`C1KeyTrace`). The key, its arguments and the call order of the
 * Cua calls are unchanged. Without it, nothing is read and there is no `keyTrace`.
 */
export async function connectC1(
  mcp: Mcp,
  window: { pid: number; window_id: number },
  options: { readonly foreground?: C1ForegroundProbe; readonly keyTrace?: C1KeyTraceProbe } = {},
) {
  // Copy the operator-supplied target. The planner cannot select or override it.
  const { pid, window_id } = window;
  if (![pid, window_id].every((id) => Number.isSafeInteger(id) && id > 0))
    throw new Error("invalid Calc window");
  const protocolVersion = "2025-11-25";
  const init = record(
    await mcp.request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "myco-c1", version: "1" },
    }),
  );
  if (
    init.protocolVersion !== protocolVersion &&
    init.protocolVersion !== "2024-11-05" &&
    init.protocolVersion !== "2025-06-18" &&
    init.protocolVersion !== "2025-03-26" &&
    init.protocolVersion !== "2026-07-28"
  )
    throw new Error("unsupported MCP protocol");
  await mcp.notify("notifications/initialized");

  const call = async (name: string, args: object) =>
    record(await mcp.request("tools/call", { name, arguments: args }));

  return {
    async screenshot(): Promise<Screenshot> {
      const result = await call("get_window_state", { pid, window_id, include_screenshot: true });
      if (result.isError !== true && Array.isArray(result.content)) {
        for (const item of result.content) {
          const { type, mimeType, data } = record(item);
          if (
            type === "image" &&
            (mimeType === "image/png" || mimeType === "image/jpeg") &&
            typeof data === "string" &&
            data.length > 0 &&
            data.length <= 8_000_000 &&
            /^[A-Za-z0-9+/]+={0,2}$/.test(data)
          )
            return { mimeType, data };
        }
      }
      throw new Error("guest screenshot unavailable");
    },
    /**
     * Cua's window list now, as closed codes (#1344), or null when it cannot be read. A list Cua
     * refused is `{ refused }`, its attempt class (#1406). Never throws: it is an observation for
     * the guest log and the save check, not a delivery.
     */
    async windows(): Promise<C1WindowSnapshot | C1WindowsRefused | null> {
      try {
        const result = await call("list_windows", {});
        if (result.isError === true) return Object.freeze({ refused: cuaAttemptClass(result) });
        const entries = windowEntries(result);
        if (entries === undefined) return null;
        const kind = (w: Record<string, unknown>) =>
          w.window_id === window_id && w.pid === pid
            ? ("target" as const)
            : isCalcEntry(w, pid)
              ? ("calc" as const)
              : ("other" as const);
        const kinds = entries.map(kind);
        const flagged = entries.filter((w) => FOCUS_FIELDS.some((f) => typeof w[f] === "boolean"));
        const focused = flagged.find((w) => FOCUS_FIELDS.some((f) => w[f] === true));
        return {
          targetListed: kinds.includes("target"),
          otherCalcWindows: kinds.filter((k) => k === "calc").length,
          otherWindows: kinds.filter((k) => k === "other").length,
          firstListed: kinds[0] ?? "none",
          foreground:
            flagged.length === 0 ? "unknown" : focused === undefined ? "none" : kind(focused),
        };
      } catch {
        return null;
      }
    },
    async execute(input: Action): Promise<{
      outcome: CuaOutcome;
      deliveryMode: DeliveryMode;
      escalated: boolean;
      verified?: boolean;
      /** Each attempt's Cua answer, as closed codes (#1344): background, then any foreground. */
      attempts: readonly CuaAttemptClass[];
      /** An escalation's foreground, with a probe only (#1350). */
      foreground?: C1ForegroundRecord;
      /** A foreground `press_key`'s key trace, with a key-trace probe only (#1359). */
      keyTrace?: C1KeyTrace;
    }> {
      const action = pixelAction(input);
      // #1344 (key probe 3): a key goes to Cua as its schema takes it, `key` and `modifiers`
      // apart, with `x`/`y` only on a key that takes a point (rule 2). Mapped once, here, so
      // the background attempt and the foreground escalation send the same arguments. A key
      // Cua cannot express throws `CuaKeyUnmapped` before any call: never sent as written.
      const sentArgs =
        action.tool === "press_key"
          ? cuaPressKeyArgs(record(action.arguments))
          : record(action.arguments);
      // One background attempt. `delivery_mode` is added here rather than in
      // `pixelAction` because that validator pins the argument count, and the
      // planner must not be able to pick a mode - the escalation is policy, not
      // a model choice.
      const background = await call(action.tool, {
        ...sentArgs,
        pid,
        window_id,
      });
      const first = classify(background);
      const firstClass = cuaAttemptClass(background);

      // Escalate ONCE, and only on the specific refusal that has a documented
      // escape hatch. Any other failure is reported as-is: retrying a
      // `delivered-stalled` action would duplicate it, and retrying an
      // unexpected error would hide a real fault.
      //
      // `escalatable` is consumed here and deliberately not returned: it is a
      // property of this decision, not of what the caller observed.
      if (first.outcome !== "routing-refused" || !first.escalatable) {
        const { escalatable: _drop, ...observed } = first;
        return {
          ...observed,
          deliveryMode: "background",
          escalated: false,
          attempts: [firstClass],
        };
      }

      // #1350 (run c1-live-001-r8): a foreground key goes to whichever window holds the
      // foreground when it arrives. In r8 that was a console window over Calc, and Calc never saw
      // the Save. So, with a probe, Calc's own window is raised by its handle and the foreground
      // is read back; a key is sent only when the target (or Calc's own dialog in front of it)
      // holds it. A probe that fails or answers off-shape is a foreground not verified.
      // #1359 (run c1-live-001-r10): around a foreground key, the guest's own record of what
      // arrived. Observations only: a probe that fails leaves its field null, and the key is
      // sent either way. The active cell is read first, before the raise; the key trace starts
      // after it, just before the key.
      const chordProbe = action.tool === "press_key" ? options.keyTrace : undefined;
      const attempt = async <T>(run: () => Promise<T>): Promise<T | null> => {
        try {
          return await run();
        } catch {
          return null;
        }
      };
      const cellBefore = chordProbe && (await attempt(() => chordProbe.cell()));
      // #1344 rule 3: Calc's flag before the key, read with the cell (an observation only).
      const readFlag = async () =>
        chordProbe?.modified === undefined
          ? null
          : flag(await attempt(() => (chordProbe.modified as () => Promise<unknown>)()));
      const modifiedBefore = chordProbe && (await readFlag());

      const probe = options.foreground;
      const read = async (raise?: { hwnd: number; pid: number }) => {
        if (probe === undefined) return null;
        try {
          return foregroundSnapshot(await probe(raise), { pid, window_id });
        } catch {
          return null;
        }
      };
      let atChord: C1ForegroundSnapshot | null = null;
      if (probe !== undefined) {
        atChord = await read({ hwnd: window_id, pid });
        if (atChord === null || (atChord.kind !== "target" && atChord.kind !== "calc")) {
          const { escalatable: _unsent, ...refused } = first;
          return {
            ...refused,
            deliveryMode: "background",
            escalated: false,
            attempts: [firstClass],
            foreground: { verified: false, atChord, after: null },
          };
        }
      }

      // The same arguments, key and target as the background attempt, plus the mode: the
      // escalation changes nothing else (#1344). With a key-trace probe (#1359), the guest's
      // trace runs from just before the key to just after Cua answers.
      const key = String(record(action.arguments).key);
      const started = chordProbe && (await attempt(() => chordProbe.start(key)));
      const foreground = await call(action.tool, {
        ...sentArgs,
        pid,
        window_id,
        delivery_mode: "foreground",
      });
      const stopped = chordProbe && (await attempt(() => chordProbe.stop()));
      const { escalatable: _alsoDrop, ...observed } = classify(foreground);
      const attempts = [firstClass, cuaAttemptClass(foreground)];
      // Read only, never raised again: an observation for the guest log (Cua may restore the
      // foreground it found once it has answered). Read first, before the slower probes.
      const after = probe === undefined ? undefined : await read();
      let chord: C1KeyTrace | undefined;
      if (chordProbe !== undefined) {
        const cellAfter = await attempt(() => chordProbe.cell());
        const modifiedAfter = await readFlag();
        const shot = record(await attempt(() => chordProbe.shot())).path;
        const cellsBefore = cellOf(cellBefore);
        const cellsAfter = cellOf(cellAfter);
        // A trace that never started has no events to stand for, whatever `stop` answers.
        const trace = started === null ? { events: null, overflow: null } : traceEvents(stopped);
        chord = Object.freeze({
          ...trace,
          modsBefore: traceMods(record(started).mods_down),
          modsAfter: traceMods(record(stopped).mods_down),
          caretBefore: caret(record(started).caret),
          caretAfter: caret(record(stopped).caret),
          cellBefore: cellsBefore?.snap ?? null,
          cellAfter: cellsAfter?.snap ?? null,
          cellSame:
            cellsBefore === null || cellsAfter === null
              ? null
              : cellsBefore.digest === cellsAfter.digest,
          screenshot: typeof shot === "string" ? shot : null,
          modifiedBefore: modifiedBefore ?? null,
          modifiedAfter,
          cellMoved:
            cellsBefore?.address == null || cellsAfter?.address == null
              ? null
              : cellsBefore.address !== cellsAfter.address,
          focusBefore: focusCode(record(started).focus),
          focusAfter: focusCode(record(stopped).focus),
        });
      }
      const traced = chord === undefined ? {} : { keyTrace: chord };
      if (after === undefined)
        return { ...observed, deliveryMode: "foreground", escalated: true, attempts, ...traced };
      return {
        ...observed,
        deliveryMode: "foreground",
        escalated: true,
        attempts,
        foreground: { verified: true, atChord, after },
        ...traced,
      };
    },
  };
}
