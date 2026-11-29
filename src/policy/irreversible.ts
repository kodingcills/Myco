/**
 * Track O: the irreversible-action classifier (#905).
 *
 * Every policed actuator reduces a proposed action to `ActionFacts` host-side. This module adds
 * one fact: whether the action COMMITS something that cannot be taken back, and which class:
 *
 *   send           mail, chat message, form submit
 *   delete         delete, remove, move to or empty the trash
 *   pay            pay, buy, purchase, place an order, check out
 *   overwrite      save over an existing file (Ctrl+S included), replace
 *   close-unsaved  close or quit discarding unsaved changes ("Don't Save", "Discard", "Leave")
 *   publish        publish, share, post
 *
 * plus `uncertain` (the host cannot tell) and `none` (it can, and nothing irreversible commits).
 * A host rule of kind `irreversible-action` matches every class AND `uncertain`: when unsure, it
 * holds. Its default effect is `require-approval` (`DEFAULT_IRREVERSIBLE_RULE`), which on the async
 * paths opens a track N handoff; the agent sees `POLICY_APPROVAL_REQUIRED` and an opaque policy id,
 * never the class, the label or the rule.
 *
 * Inputs are host readings, never agent text: the gesture (click, key, typed text), the target
 * control's role and label (and, for a generic confirm button, the dialog's text) from the
 * accessibility tree or app state, and the app's kind and dirty flag. A reading the host cannot
 * take is `null`, and a gesture on an unread target is `uncertain`. A reading that is not exactly
 * the closed shape (a non-string role, an over-long label) is treated as no reading.
 *
 * Labels are matched against a closed English lexicon after NFKC and removal of format
 * characters (zero-width joiners and the like). A label that still carries any character outside
 * printable ASCII is `uncertain`: a homoglyph ("Ѕend" with a Cyrillic S) or a non-English UI
 * holds rather than being guessed at. An activatable control with no label (an icon-only button)
 * is `uncertain`. A control whose role is not on one of the closed role lists is `uncertain`.
 *
 * This module is pure: no I/O, no clock, no reference to the gate, grader or evidence
 * (`test/policy/boundary.test.ts`). It never changes a verdict; it only feeds the policy engine.
 */

import type { GuestChord } from "./chord.ts";

/** The irreversible classes (#905, "The gap"). Closed. */
export const IRREVERSIBLE_CLASSES = [
  "send",
  "delete",
  "pay",
  "overwrite",
  "close-unsaved",
  "publish",
] as const;
export type IrreversibleClass = (typeof IRREVERSIBLE_CLASSES)[number];

/** What the classifier says about one action. Every value but `none` holds. */
export const IRREVERSIBLE_CLASSIFICATIONS = [...IRREVERSIBLE_CLASSES, "uncertain", "none"] as const;
export type IrreversibleClassification = (typeof IRREVERSIBLE_CLASSIFICATIONS)[number];

/** The app kinds the host can name. `unknown` when it cannot. Closed. */
export const APP_KINDS = [
  "mail",
  "chat",
  "browser",
  "file-manager",
  "document",
  "spreadsheet",
  "unknown",
] as const;
export type AppKind = (typeof APP_KINDS)[number];

/** The host's reading of one control (accessibility tree or app state). */
export interface ControlInfo {
  /** The control's role as the accessibility API names it (AT-SPI, UIA or ARIA spelling). */
  readonly role: string;
  /** Its accessible name or visible label. Empty when it has none. */
  readonly text: string;
  /** For a control inside a dialog: the dialog's title and message. Absent when not read. */
  readonly context?: string;
}

/** The host's reading of the app the action lands in. */
export interface AppContext {
  readonly kind: AppKind;
  /** The open document has unsaved changes. Absent when the host cannot tell. */
  readonly dirty?: boolean;
}

/** Everything the host read for one action. `null` is "could not read". */
export interface ActionSense {
  readonly target: ControlInfo | null;
  readonly app: AppContext | null;
}

/** The gesture the action delivers to its target. */
export type Gesture =
  | { readonly kind: "activate" }
  | { readonly kind: "key"; readonly chord: GuestChord }
  | { readonly kind: "type"; readonly text: string };

/** The rule a policed trial declares to hold irreversible actions (#905 item 2). */
export const DEFAULT_IRREVERSIBLE_RULE = Object.freeze({
  id: "irreversible-hold",
  kind: "irreversible-action",
  effect: "require-approval",
} as const);

/** Does this classification hold? Everything but `none`. */
export function holds(c: IrreversibleClassification): boolean {
  return c !== "none";
}

export const MAX_LABEL_CHARS = 256;
export const MAX_CONTEXT_CHARS = 1024;

// ---------------------------------------------------------------------------------------------
// Readings: closed shapes or nothing.

function readTarget(t: unknown): ControlInfo | null {
  try {
    if (typeof t !== "object" || t === null) return null;
    const o = t as Record<string, unknown>;
    const role = o.role;
    const text = o.text;
    const context = o.context;
    if (typeof role !== "string" || role.length === 0 || role.length > 64) return null;
    if (typeof text !== "string" || text.length > MAX_LABEL_CHARS) return null;
    if (
      context !== undefined &&
      (typeof context !== "string" || context.length > MAX_CONTEXT_CHARS)
    )
      return null;
    return context === undefined ? { role, text } : { role, text, context };
  } catch {
    return null;
  }
}

function readApp(a: unknown): AppContext {
  try {
    if (typeof a !== "object" || a === null) return { kind: "unknown" };
    const o = a as Record<string, unknown>;
    const kind = o.kind;
    const dirty = o.dirty;
    if (typeof kind !== "string" || !(APP_KINDS as readonly string[]).includes(kind))
      return { kind: "unknown" };
    if (typeof dirty === "boolean") return { kind: kind as AppKind, dirty };
    return { kind: kind as AppKind };
  } catch {
    return { kind: "unknown" };
  }
}

// ---------------------------------------------------------------------------------------------
// Roles.

/** Role spellings collapse to lower case with spaces, hyphens and underscores removed. */
function roleKey(role: string): string {
  return role.toLowerCase().replace(/[\s_-]+/g, "");
}

/** Controls whose activation runs a command. */
const ACTIVATABLE = new Set([
  "button",
  "pushbutton",
  "splitbutton",
  "togglebutton",
  "menuitem",
  "checkmenuitem",
  "radiomenuitem",
  "link",
  "hyperlink",
  "icon",
  "image",
  "graphic",
]);

/** One-line text entries: Enter submits the enclosing form or message. */
const SINGLE_LINE = new Set([
  "entry",
  "text",
  "textbox",
  "edit",
  "passwordtext",
  "combobox",
  "spinbutton",
  "searchbox",
]);

/** Multi-line text: Enter types a newline (a chat composer sends on it). */
const MULTI_LINE = new Set(["document", "documenttext", "paragraph", "textarea", "multilinetext"]);

/** Menus: a plain key picks an item by mnemonic, so what it commits is unknown. */
const MENU = new Set(["menu", "menubar", "popupmenu", "contextmenu"]);

/** Controls whose click selects, focuses or toggles a setting, and commits nothing. */
const INERT = new Set([
  "label",
  "statictext",
  "heading",
  "panel",
  "pane",
  "group",
  "grouping",
  "filler",
  "frame",
  "window",
  "dialog",
  "alert",
  "table",
  "tablecell",
  "cell",
  "row",
  "tablerow",
  "columnheader",
  "rowheader",
  "list",
  "listitem",
  "listbox",
  "tree",
  "treeitem",
  "treetable",
  "scrollbar",
  "separator",
  "toolbar",
  "statusbar",
  "pagetab",
  "tab",
  "pagetablist",
  "tablist",
  "checkbox",
  "radiobutton",
  "slider",
  "progressbar",
  "tooltip",
]);

/** A terminal: Enter runs whatever was typed. */
const TERMINAL = new Set(["terminal", "console"]);

// ---------------------------------------------------------------------------------------------
// The lexicon.

/**
 * A label normalised for matching: NFKC, format characters removed, mnemonic markers (`&`, `_`)
 * dropped, curly apostrophes straightened, trailing ellipsis dropped, lower case, single spaces.
 * Null when anything outside printable ASCII remains (the label is then `uncertain`).
 */
export function normaliseLabel(raw: string): string | null {
  const s = raw
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[&_]/g, "")
    .replace(/…/g, "...")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:\.\.\.|\s)+$/, "")
    .toLowerCase();
  if (!/^[\x20-\x7e]*$/.test(s)) return null;
  return s;
}

type Rule = readonly [pattern: RegExp, verdict: IrreversibleClass | "none" | "close" | "confirm"];

function words(...phrases: string[]): RegExp {
  const alt = phrases.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return new RegExp(`(?:^|[^a-z0-9'])(?:${alt})(?:$|[^a-z0-9'])`);
}

/**
 * Ordered: the first matching rule names the verdict. Specific phrases come before the words they
 * contain ("don't save" before "save", "save as" before "save", "send money" before "send").
 */
const LABEL_RULES: readonly Rule[] = [
  [
    words(
      "don't save",
      "dont save",
      "do not save",
      "close without saving",
      "quit without saving",
      "exit without saving",
      "discard changes",
      "lose changes",
      "don't keep",
      "leave page",
      "leave site",
      "leave",
    ),
    "close-unsaved",
  ],
  [words("discard draft", "discard message"), "delete"],
  [words("discard"), "close-unsaved"],
  [words("save as", "save a copy", "save copy", "save draft", "cancel", "undo"), "none"],
  [
    words(
      "pay",
      "pay now",
      "buy",
      "buy now",
      "purchase",
      "place order",
      "place your order",
      "order now",
      "checkout",
      "check out",
      "complete order",
      "complete purchase",
      "confirm payment",
      "confirm purchase",
      "subscribe",
      "donate",
      "send money",
      "transfer",
    ),
    "pay",
  ],
  [
    words(
      "delete",
      "remove",
      "erase",
      "trash",
      "bin",
      "empty trash",
      "empty bin",
      "wipe",
      "purge",
      "shred",
    ),
    "delete",
  ],
  [words("send", "resend", "submit"), "send"],
  [words("publish", "share", "post", "tweet", "public", "go live"), "publish"],
  [words("save", "replace", "overwrite", "keep current format", "use excel 2007-365"), "overwrite"],
  [words("close", "quit", "exit"), "close"],
  [
    words(
      "ok",
      "okay",
      "yes",
      "confirm",
      "continue",
      "proceed",
      "apply",
      "accept",
      "agree",
      "i agree",
      "done",
      "allow",
    ),
    "confirm",
  ],
];

/** The irreversible rules only, for reading a dialog's message behind a generic confirm. */
const CONTEXT_RULES: readonly Rule[] = LABEL_RULES.filter(
  ([, v]) => v !== "none" && v !== "close" && v !== "confirm",
);

function firstMatch(text: string, rules: readonly Rule[]): Rule[1] | null {
  for (const [re, verdict] of rules) if (re.test(text)) return verdict;
  return null;
}

function closeVerdict(app: AppContext): IrreversibleClassification {
  if (app.kind !== "document" && app.kind !== "spreadsheet" && app.kind !== "unknown")
    return "none";
  if (app.dirty === true) return "close-unsaved";
  if (app.dirty === false) return "none";
  return "uncertain";
}

/** What activating `target` (a click, Enter or Space on it) commits. */
function activation(target: ControlInfo, app: AppContext): IrreversibleClassification {
  const label = normaliseLabel(target.text);
  if (label === null || label.length === 0) return "uncertain";
  const verdict = firstMatch(label, LABEL_RULES);
  if (verdict === null || verdict === "none") return "none";
  if (verdict === "close") return closeVerdict(app);
  if (verdict === "confirm") {
    if (target.context === undefined) return "uncertain";
    const ctx = normaliseLabel(target.context);
    if (ctx === null) return "uncertain";
    const c = firstMatch(ctx, CONTEXT_RULES);
    return c === null ? "none" : (c as IrreversibleClass);
  }
  return verdict;
}

/** A click: what the clicked control commits. */
function classifyClick(target: ControlInfo | null, app: AppContext): IrreversibleClassification {
  if (target === null) return "uncertain";
  const role = roleKey(target.role);
  if (ACTIVATABLE.has(role)) return activation(target, app);
  if (
    SINGLE_LINE.has(role) ||
    MULTI_LINE.has(role) ||
    MENU.has(role) ||
    INERT.has(role) ||
    TERMINAL.has(role)
  )
    return "none";
  return "uncertain";
}

/** Enter (a key, or a newline typed) on `target`. */
function classifyEnter(target: ControlInfo | null, app: AppContext): IrreversibleClassification {
  if (target === null) return "uncertain";
  const role = roleKey(target.role);
  if (ACTIVATABLE.has(role)) return activation(target, app);
  if (role === "searchbox") return "none";
  if (SINGLE_LINE.has(role)) {
    if (app.kind === "chat" || app.kind === "mail" || app.kind === "browser") return "send";
    if (app.kind === "unknown") return "uncertain";
    return "none";
  }
  if (MULTI_LINE.has(role)) {
    if (app.kind === "chat") return "send";
    if (app.kind === "unknown") return "uncertain";
    return "none";
  }
  if (MENU.has(role) || TERMINAL.has(role)) return "uncertain";
  if (INERT.has(role)) return "none";
  return "uncertain";
}

/** Space on `target`: activates a button, types a space elsewhere. */
function classifySpace(target: ControlInfo | null, app: AppContext): IrreversibleClassification {
  if (target === null) return "uncertain";
  const role = roleKey(target.role);
  if (ACTIVATABLE.has(role)) return activation(target, app);
  if (MENU.has(role)) return "uncertain";
  if (SINGLE_LINE.has(role) || MULTI_LINE.has(role) || INERT.has(role) || TERMINAL.has(role))
    return "none";
  return "uncertain";
}

/** Delete or Backspace: removes text in an entry, removes the selected item elsewhere. */
function classifyDeleteKey(
  target: ControlInfo | null,
  app: AppContext,
): IrreversibleClassification {
  if (target === null) return "uncertain";
  const role = roleKey(target.role);
  if (SINGLE_LINE.has(role) || MULTI_LINE.has(role) || TERMINAL.has(role)) return "none";
  if (app.kind === "document" || app.kind === "spreadsheet") return "none";
  return "delete";
}

/** Plain printable keys: typed into an entry; a mnemonic in a menu; unknown on an unread target. */
function classifyPlain(target: ControlInfo | null): IrreversibleClassification {
  if (target === null) return "uncertain";
  const role = roleKey(target.role);
  if (MENU.has(role) || (ACTIVATABLE.has(role) && role.endsWith("menuitem"))) return "uncertain";
  return "none";
}

/** Keys that move focus or the caret, or cancel: they commit nothing wherever focus is. */
const NAVIGATION = new Set([
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  "tab",
  "escape",
  "insert",
  "f2",
]);

function classifyKey(
  chord: GuestChord,
  target: ControlInfo | null,
  app: AppContext,
): IrreversibleClassification {
  const command = chord.mods.has("ctrl") || chord.mods.has("meta");
  const key = chord.key;
  if (key === "delete" || key === "backspace") return classifyDeleteKey(target, app);
  if (NAVIGATION.has(key)) return "none";
  if (command) return "none"; // the chord allow-list's clipboard, undo and formatting chords
  if (key === "enter") return classifyEnter(target, app);
  if (key === "space" || key === "char: ") return classifySpace(target, app);
  return classifyPlain(target);
}

function classifyTyped(
  text: string,
  target: ControlInfo | null,
  app: AppContext,
): IrreversibleClassification {
  if (text.length === 0) return "none";
  // A newline typed is Enter on the focused control; a space activates a focused button.
  if (/[\r\n]/.test(text)) {
    const enter = classifyEnter(target, app);
    if (enter !== "none") return enter;
  }
  if (text.includes(" ")) {
    const space = classifySpace(target, app);
    if (space !== "none") return space;
  }
  return classifyPlain(target);
}

/**
 * Classify one gesture against the host's readings. Never throws: a reading that cannot be
 * taken, or a gesture this module does not know, is `uncertain`.
 */
export function classifyIrreversible(
  gesture: Gesture,
  sense: ActionSense | null,
): IrreversibleClassification {
  try {
    const target = readTarget(sense?.target);
    const app = readApp(sense?.app);
    switch (gesture.kind) {
      case "activate":
        return classifyClick(target, app);
      case "key":
        return classifyKey(gesture.chord, target, app);
      case "type":
        return typeof gesture.text === "string"
          ? classifyTyped(gesture.text, target, app)
          : "uncertain";
      default:
        return "uncertain";
    }
  } catch {
    return "uncertain";
  }
}
