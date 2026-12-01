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
 * FAIL CLOSED BY SHAPE. `none` is returned in exactly two places: a navigation key (arrows, Home,
 * End, Page Up/Down, Tab, Escape, Insert without Shift, F2; typed text that is empty or a single
 * tab counts as the Tab key) or an allowed Ctrl/Meta chord, which commit nothing wherever focus
 * is, except a paste (Ctrl+V, and Shift+Insert, which is a paste too) in a file manager or unknown
 * app; and a gesture whose (act, role, app) combination is on the closed allow-list `KNOWN_SAFE`
 * AND whose readings name nothing irreversible. Every other path returns a class or `uncertain`.
 * In order, for one gesture:
 *
 *   1. No reading of the target (`null`, or not exactly the closed shape): `uncertain`.
 *   2. A role spelling not in the closed table `ROLE_SPELLINGS`: `uncertain`, for every gesture.
 *      The table maps every accepted spelling (AT-SPI, UIA or ARIA) to the canonical role or roles
 *      it may name. A spelling with two readings (`text`: UIA's label leaf or AT-SPI's editable
 *      text; `tab`: UIA's tab control or ARIA's one tab) is judged under each, and the gesture
 *      passes only if it passes under both (#1017 D3). Steps 3 to 5 apply to each reading.
 *   3. For a click or Enter: the label is consulted whatever the role (a list item, a static-text
 *      leaf, a text entry or a dialog labelled "Delete" holds); for Space, whatever the role but
 *      text, where Space types a space. Every reading of the label is
 *      tried (see "Labels"); any irreversible word in any reading names the class, wherever it
 *      sits in the label ("Save draft and send" is `send`). A label that is not printable ASCII
 *      after normalisation is `uncertain`. A generic confirm ("OK", "Yes", ...) is judged by its
 *      dialog's text, and passes ONLY when that text is positively harmless (one of the closed
 *      `BENIGN_DIALOG_TEXTS`); an irreversible word names the class; anything else (absent,
 *      empty, non-ASCII, a warning, or text the lexicon does not know, such as "Format disk D:?")
 *      is `uncertain`. "Close", "Quit" and "Exit" hold unless the host read the document as
 *      clean. A button or menu item, or a label leaf, icon, image or graphic (what a click on a
 *      command lands on), passes only with a positively benign label (every reading is one of
 *      `BENIGN_COMMAND_LABELS` or made of at least one word, all on `BENIGN_COMMAND_WORDS` or
 *      numbers); any other label ("Forward", "Uninstall", "-", ">") is `uncertain`. Inside a
 *      dialog, activating any control but text, a menu or a decoration (a command, leaf, link,
 *      item or toggle) is judged by the dialog's text as a generic confirm is, unless its label
 *      is Cancel or Help. Enter on any control but a button or menu item (an item, a text entry,
 *      a link, an icon, an image), inside a dialog, fires the dialog's default button and is
 *      judged by the dialog's text exactly as strictly as a generic confirm.
 *   4. Known commits: Enter in a one-line entry of a mail, chat or browser app, and in a chat
 *      composer, is `send`.
 *   5. The allow-list: `none` only if `KNOWN_SAFE` lists the combination (with a non-empty label
 *      where it says so). Otherwise the Delete key on an item or control is `delete`, and
 *      everything else is `uncertain` (Enter in a browser's multi-line composer among them).
 *      The `document` and `paragraph` roles may be a read-only page or message view, where single
 *      keys are shortcuts, so they are allow-listed only in a document or spreadsheet app. A
 *      toggle (check box, radio button, switch, slider) is allow-listed only with a label. The
 *      Delete key on a cell is allow-listed only outside a dialog.
 *
 * A set value (`setValue`) is judged as typed text over the control's content: the value as
 * typing, and the clear as the Delete key on the target.
 *
 * Dialogs: `context` absent means the host read that the control is NOT inside a dialog. A
 * reader that cannot tell, or cannot read the dialog's text, passes `context: ""`, which holds
 * wherever the dialog's text is consulted.
 *
 * Typed text is split at the characters that move focus or commit: a tab followed by anything,
 * or a newline followed by anything outside a multi-line text control, lands on a control the
 * host has not read, so it is `uncertain`. Otherwise each part (newline as Enter, space as Space,
 * other characters as plain keys) is judged against the one focused control.
 *
 * Inputs are host readings, never agent text: the gesture (click, key, typed text), the target
 * control's role and label (and, inside a dialog, the dialog's text) from the accessibility tree
 * or app state, and the app's kind and dirty flag. A reading that is not exactly the closed shape
 * (a non-string role, an over-long label or dialog text) is treated as no reading.
 *
 * Labels: NFKC, format characters (zero-width joiners and the like) removed, curly quotes
 * straightened, lower case. Three readings are tried: mnemonic markers (`&`, `_`) removed
 * (`Sa&ve` is "save"), the same markers read as word breaks (`Send&Close` is "send close",
 * `Delete_forever` is "delete forever"), and camel case split (`SendEmail` is "send email").
 * Irreversible words also match their common inflections ("sends", "deleting", "saved").
 *
 * Limits: the lexicon is English and label-based. Commands, their leaves and icons, and dialogs
 * fail closed on words the lexicon lacks. Outside a dialog, a click on a link, list item or other
 * item whose label names an irreversible action in words the lexicon lacks is still `none`. That
 * is the residual risk the corpus measures; it is not evidence about a live desktop.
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
  /**
   * The control's role as the accessibility API names it (AT-SPI, UIA or ARIA spelling; case,
   * spaces, hyphens and underscores ignored). Every accepted spelling is in `ROLE_SPELLINGS`.
   */
  readonly role: string;
  /** Its accessible name or visible label. Empty when it has none. */
  readonly text: string;
  /**
   * For a control inside a dialog: the dialog's title and message. Absent ONLY when the host read
   * that the control is not inside a dialog. Inside a dialog whose text the host could not read,
   * or when it cannot tell whether there is a dialog, the empty string (which holds).
   */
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
  | { readonly kind: "type"; readonly text: string }
  /** A value set on the target (`setValue`): its content is cleared, then the value typed. */
  | { readonly kind: "set"; readonly text: string };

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
// Roles. A reader reports a role in its accessibility API's spelling; ONE table, `ROLE_SPELLINGS`,
// maps every spelling the classifier accepts to the canonical role or roles it may name, and every
// list below holds canonical roles only, so no spelling can be on one list and missing from
// another (#1017 D3). A spelling outside the table is unknown.

/** Role spellings collapse to lower case with spaces, hyphens and underscores removed. */
export function roleKey(role: string): string {
  return role.toLowerCase().replace(/[\s_-]+/g, "");
}

/** The canonical roles. Closed. */
export const CANONICAL_ROLES = [
  "button",
  "menuitem",
  "link",
  "image",
  "statictext",
  "entry",
  "searchbox",
  "textarea",
  "document",
  "terminal",
  "menu",
  "item",
  "cell",
  "toggle",
  "decoration",
  "container",
] as const;
export type CanonicalRole = (typeof CANONICAL_ROLES)[number];

/**
 * Every accepted role spelling (its `roleKey`, AT-SPI, UIA and ARIA spellings alike) and the
 * canonical role or roles it may name. Closed and frozen.
 *
 * A spelling that names different controls in different APIs lists every reading, and a gesture
 * on it is judged under each reading: it passes only if it passes under all of them, and a class
 * beats `uncertain` (#1017 D3: fail closed for every spelling a reader may report):
 *   - `text`: UIA `Text` is a static label (the leaf a hit-test lands on inside a button); AT-SPI
 *     `text` is an editable text. A reader that knows which should report `static text` or
 *     `entry`, or every gesture on `text` is held as strictly as on a label leaf.
 *   - `tab`: UIA `Tab` is the tab control (a container); ARIA `tab` is one tab (an item). A reader
 *     that knows it is one tab should report `page tab`.
 * (`document` and `paragraph` may be an editor or a read-only page or message view; that is
 * handled by `AMBIGUOUS_TEXT`, which allow-lists them only in a document or spreadsheet app.)
 */
export const ROLE_SPELLINGS: Readonly<Record<string, readonly CanonicalRole[]>> = deepFreeze({
  // Buttons.
  button: ["button"],
  pushbutton: ["button"],
  splitbutton: ["button"],
  togglebutton: ["button"],
  // Menu items.
  menuitem: ["menuitem"],
  checkmenuitem: ["menuitem"],
  radiomenuitem: ["menuitem"],
  // Links.
  link: ["link"],
  hyperlink: ["link"],
  // Icons, images, graphics.
  icon: ["image"],
  image: ["image"],
  graphic: ["image"],
  // Label leaves.
  label: ["statictext"],
  statictext: ["statictext"],
  heading: ["statictext"],
  // UIA `Text` (a label leaf) or AT-SPI `text` (an editable text).
  text: ["statictext", "entry"],
  // One-line text entries.
  entry: ["entry"],
  textbox: ["entry"],
  edit: ["entry"],
  passwordtext: ["entry"],
  combobox: ["entry"],
  spinbutton: ["entry"],
  searchbox: ["searchbox"],
  // Multi-line text.
  documenttext: ["textarea"],
  textarea: ["textarea"],
  multilinetext: ["textarea"],
  document: ["document"],
  paragraph: ["document"],
  // Terminals.
  terminal: ["terminal"],
  console: ["terminal"],
  // Menus.
  menu: ["menu"],
  menubar: ["menu"],
  popupmenu: ["menu"],
  contextmenu: ["menu"],
  // Items.
  listitem: ["item"],
  treeitem: ["item"],
  row: ["item"],
  tablerow: ["item"],
  columnheader: ["item"],
  rowheader: ["item"],
  pagetab: ["item"],
  // ARIA `tab` (one tab, an item) or UIA `Tab` (the tab control, a container).
  tab: ["item", "container"],
  // Cells.
  cell: ["cell"],
  tablecell: ["cell"],
  // Toggles.
  checkbox: ["toggle"],
  radiobutton: ["toggle"],
  switch: ["toggle"],
  slider: ["toggle"],
  // Decorations.
  scrollbar: ["decoration"],
  separator: ["decoration"],
  progressbar: ["decoration"],
  tooltip: ["decoration"],
  // Containers.
  panel: ["container"],
  pane: ["container"],
  group: ["container"],
  grouping: ["container"],
  filler: ["container"],
  frame: ["container"],
  window: ["container"],
  dialog: ["container"],
  alert: ["container"],
  alertdialog: ["container"],
  table: ["container"],
  list: ["container"],
  listbox: ["container"],
  tree: ["container"],
  treetable: ["container"],
  pagetablist: ["container"],
  tablist: ["container"],
  toolbar: ["container"],
  statusbar: ["container"],
});

function deepFreeze<T extends Record<string, readonly string[]>>(o: T): Readonly<T> {
  for (const v of Object.values(o)) Object.freeze(v);
  return Object.freeze(o);
}

/** The canonical role or roles a reported role spelling may name; null when it is unknown. */
export function roleReadings(role: string): readonly CanonicalRole[] | null {
  const k = roleKey(role);
  return Object.hasOwn(ROLE_SPELLINGS, k) ? (ROLE_SPELLINGS[k] ?? null) : null;
}

/**
 * Commands: buttons and menu items. They consume Enter (it presses them), and their label passes
 * only when every word of it is on the closed benign list (`BENIGN_COMMAND_WORDS`). The other
 * activatable roles (link, icon, image, graphic) do not consume Enter: inside a dialog it fires
 * the dialog's default button.
 */
const COMMAND: ReadonlySet<CanonicalRole> = new Set(["button", "menuitem"]);

/** Controls whose activation runs a command. */
const ACTIVATABLE: ReadonlySet<CanonicalRole> = new Set([...COMMAND, "link", "image"]);

/** Leaves a hit-test lands on inside a control: activating one activates its parent. */
const LEAF: ReadonlySet<CanonicalRole> = new Set(["statictext"]);

/**
 * What a click may land on when it lands on a command (#1017 D2): the command itself, its label
 * leaf, or its icon or image. A click or Enter on one is judged as the command: its label must be
 * positively benign, and inside a dialog the dialog's text decides.
 */
const COMMAND_LIKE: ReadonlySet<CanonicalRole> = new Set([...COMMAND, ...LEAF, "image"]);

/** One-line text entries: Enter submits the enclosing form, message or dialog. */
const SINGLE_LINE: ReadonlySet<CanonicalRole> = new Set(["entry", "searchbox"]);

/** Multi-line text: Enter types a newline (a chat composer sends on it). */
const MULTI_LINE: ReadonlySet<CanonicalRole> = new Set(["textarea", "document"]);

/** A terminal: Enter runs whatever was typed. */
const TERMINAL: ReadonlySet<CanonicalRole> = new Set(["terminal"]);

/** Menus: a plain key picks an item by mnemonic, so what it commits is unknown. */
const MENU: ReadonlySet<CanonicalRole> = new Set(["menu"]);

/** Items in a list, tree, table or tab strip: a click selects, Enter opens. */
const ITEM: ReadonlySet<CanonicalRole> = new Set(["item", "cell"]);

/** Cells: Enter and Delete edit the cell's content. */
const CELL: ReadonlySet<CanonicalRole> = new Set(["cell"]);

/**
 * Toggles a click or Space flips. Allow-listed only with a label: an unlabelled one could be
 * "Make public" or "Slide to pay".
 */
const TOGGLE: ReadonlySet<CanonicalRole> = new Set(["toggle"]);

/** Decorations a click moves or ignores, committing nothing. */
const DECORATION: ReadonlySet<CanonicalRole> = new Set(["decoration"]);

/**
 * Controls whose activation inside a dialog is judged by the dialog's text (#1017): everything a
 * click, Enter or Space can act on but text (which places the caret), a menu (which opens) and a
 * decoration. Inside a dialog whose text is not positively harmless, activating one holds unless
 * its label dismisses the dialog.
 */
const IN_DIALOG_JUDGED: ReadonlySet<CanonicalRole> = new Set([
  ...ACTIVATABLE,
  ...LEAF,
  ...ITEM,
  ...TOGGLE,
]);

/**
 * Containers. A hit-test that lands on one did not find the real control; Enter on one fires the
 * dialog's default button. Nothing on them is allow-listed.
 */
const CONTAINER: ReadonlySet<CanonicalRole> = new Set(["container"]);

const TEXT: ReadonlySet<CanonicalRole> = new Set([...SINGLE_LINE, ...MULTI_LINE, ...TERMINAL]);

/**
 * Text roles that may be a read-only web page or message view rather than an editor: there a
 * plain key is a shortcut (`#` deletes, `e` archives) and the Delete key deletes the message.
 * Allow-listed only in a document or spreadsheet app.
 */
const AMBIGUOUS_TEXT: ReadonlySet<CanonicalRole> = new Set(["document"]);

/** Text roles that are an editor wherever they are. */
const EDITABLE_TEXT: ReadonlySet<CanonicalRole> = new Set(
  [...TEXT].filter((r) => !AMBIGUOUS_TEXT.has(r)),
);
const EDITABLE_MULTI_LINE: ReadonlySet<CanonicalRole> = new Set(
  [...MULTI_LINE].filter((r) => !AMBIGUOUS_TEXT.has(r)),
);

const EDITOR_APPS: readonly AppKind[] = ["document", "spreadsheet"];

/**
 * Every role spelling the classifier accepts (the keys of `ROLE_SPELLINGS`). A role outside this
 * set is `uncertain` for every gesture.
 */
export const KNOWN_ROLES: ReadonlySet<string> = new Set(Object.keys(ROLE_SPELLINGS));

// ---------------------------------------------------------------------------------------------
// The allow-list. The ONLY source of `none` for a gesture on a read target.

/** What a gesture does to its target, for the allow-list. */
export type Act = "click" | "enter" | "space" | "delete" | "plain";

export interface SafeEntry {
  readonly roles: ReadonlySet<CanonicalRole>;
  /** The app kinds it is safe in. */
  readonly apps: readonly AppKind[];
  /** A non-empty label is required (an unlabelled control could be anything). */
  readonly labelled: boolean;
  /** Only when the control is not inside a dialog (no dialog text read). */
  readonly outsideDialog?: true;
}

const ANY_APP: readonly AppKind[] = APP_KINDS;
const NAMED_APPS: readonly AppKind[] = APP_KINDS.filter((k) => k !== "unknown");

/**
 * Known-safe (act, role, app) combinations. A gesture is `none` only if one entry lists it and
 * no reading names anything irreversible (labels, dialog text, dirty flag). Closed.
 */
function entry(
  roles: ReadonlySet<CanonicalRole>,
  apps: readonly AppKind[],
  labelled: boolean,
  outsideDialog?: true,
): SafeEntry {
  return Object.freeze({
    roles,
    apps: Object.freeze([...apps]),
    labelled,
    ...(outsideDialog === true ? { outsideDialog } : {}),
  });
}

/** Text in an editor: every editable text role anywhere, the ambiguous ones in a document app. */
const TEXT_ENTRIES: readonly SafeEntry[] = [
  entry(EDITABLE_TEXT, ANY_APP, false),
  entry(AMBIGUOUS_TEXT, EDITOR_APPS, false),
];

export const KNOWN_SAFE: Readonly<Record<Act, readonly SafeEntry[]>> = Object.freeze({
  click: Object.freeze([
    // A labelled command, leaf or item whose label names nothing irreversible.
    entry(ACTIVATABLE, ANY_APP, true),
    entry(LEAF, ANY_APP, true),
    entry(ITEM, ANY_APP, true),
    // Placing the caret, opening a menu, toggling a labelled setting, a decoration.
    ...TEXT_ENTRIES,
    entry(MENU, ANY_APP, false),
    entry(TOGGLE, ANY_APP, true),
    entry(DECORATION, ANY_APP, false),
  ]),
  enter: Object.freeze([
    entry(ACTIVATABLE, ANY_APP, true),
    entry(new Set<CanonicalRole>(["searchbox"]), ANY_APP, false),
    // A one-line entry outside a dialog in an app where Enter does not send.
    entry(
      new Set([...SINGLE_LINE].filter((r) => r !== "searchbox")),
      ["file-manager", "document", "spreadsheet"],
      false,
      true,
    ),
    // A newline in a desktop mail body, a document or a spreadsheet's text.
    entry(EDITABLE_MULTI_LINE, ["mail", "document", "spreadsheet"], false),
    entry(AMBIGUOUS_TEXT, EDITOR_APPS, false),
    // Opening a labelled item, or committing a cell edit.
    entry(ITEM, NAMED_APPS, true),
  ]),
  space: Object.freeze([
    entry(ACTIVATABLE, ANY_APP, true),
    ...TEXT_ENTRIES,
    entry(TOGGLE, ANY_APP, true),
    entry(DECORATION, ANY_APP, false),
    entry(ITEM, NAMED_APPS, true),
  ]),
  delete: Object.freeze([
    // Removing text, or clearing a cell's content outside a dialog. (Inside a dialog a cell may
    // be a row of the app's own file chooser, where the Delete key deletes the file.)
    ...TEXT_ENTRIES,
    entry(CELL, EDITOR_APPS, false, true),
  ]),
  plain: Object.freeze([
    // Typing into text, or type-ahead selection where single keys are not shortcuts, outside a
    // dialog (inside one a cell edit or a type-ahead pick is judged with the dialog unread).
    ...TEXT_ENTRIES,
    entry(ITEM, ["file-manager", "document", "spreadsheet"], false, true),
  ]),
});

function allowListed(act: Act, target: ControlInfo, role: CanonicalRole, app: AppContext): boolean {
  const labelled = (normaliseLabel(target.text) ?? "").length > 0;
  return KNOWN_SAFE[act].some(
    (e) =>
      e.roles.has(role) &&
      e.apps.includes(app.kind) &&
      (!e.labelled || labelled) &&
      (e.outsideDialog !== true || target.context === undefined),
  );
}

// ---------------------------------------------------------------------------------------------
// The lexicon.

function fold(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, "...");
}

function finish(s: string): string | null {
  const out = s
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:\.\.\.|\s)+$/, "")
    .toLowerCase();
  return /^[\x20-\x7e]*$/.test(out) ? out : null;
}

/**
 * A label normalised for matching: NFKC, format characters removed, mnemonic markers (`&`, `_`)
 * dropped, curly apostrophes straightened, trailing ellipsis dropped, lower case, single spaces.
 * Null when anything outside printable ASCII remains (the label is then `uncertain`).
 */
export function normaliseLabel(raw: string): string | null {
  return finish(fold(raw).replace(/[&_]/g, ""));
}

/**
 * Every reading of a label the matcher tries: markers removed, markers as word breaks, camel case
 * split. Null when any reading is not printable ASCII.
 */
export function labelReadings(raw: string): readonly string[] | null {
  const f = fold(raw);
  const readings = [
    finish(f.replace(/[&_]/g, "")),
    finish(f.replace(/[&_]/g, " ")),
    finish(f.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[&_]/g, " ")),
  ];
  if (readings.some((r) => r === null)) return null;
  return [...new Set(readings as string[])];
}

type Verdict = IrreversibleClass | "close" | "confirm";
type Rule = readonly [pattern: RegExp, verdict: Verdict];

const B = "(?:^|[^a-z0-9'])";
const E = "(?:$|[^a-z0-9'])";

function literal(p: string): string {
  return p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whole-word phrases. With `inflect`, the last word also matches -s, -es, -d, -ed and -ing. */
function words(inflect: boolean, ...phrases: string[]): RegExp {
  const alts = phrases.flatMap((p) => {
    const e = literal(p);
    if (!inflect) return [e];
    const stem = p.endsWith("e") ? [`${literal(p.slice(0, -1))}ing`] : [];
    return [`${e}(?:s|es|d|ed|ing)?`, ...stem];
  });
  return new RegExp(`${B}(?:${alts.join("|")})${E}`);
}

/**
 * Ordered irreversible rules: the first matching rule names the class ("don't save" before
 * "save", "discard draft" before "discard", "send money" before "send"). A match anywhere in any
 * reading holds; there is no "benign phrase" that can mask one. Save As, Save Draft and Save a
 * Copy write a new file and are excluded from "save" by lookahead only.
 */
const IRREVERSIBLE_RULES: readonly Rule[] = [
  [
    words(
      false,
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
    ),
    "close-unsaved",
  ],
  [words(true, "leave", "revert", "reset"), "close-unsaved"],
  [words(true, "discard draft", "discard message"), "delete"],
  [words(true, "discard"), "close-unsaved"],
  [
    words(
      true,
      "pay",
      "pay now",
      "buy",
      "buy now",
      "purchase",
      "place order",
      "place your order",
      "order",
      "order now",
      "book now",
      "checkout",
      "check out",
      "check-out",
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
      true,
      "delete",
      "remove",
      "erase",
      "trash",
      "bin",
      "empty",
      "empty trash",
      "empty bin",
      "clear all",
      "wipe",
      "purge",
      "shred",
      "unsubscribe",
      "deactivate",
      "cancel subscription",
      "cancel membership",
    ),
    "delete",
  ],
  [words(true, "send", "resend", "submit", "sign up"), "send"],
  [words(true, "publish", "share", "post", "tweet", "public", "go live"), "publish"],
  [
    new RegExp(
      `${B}sav(?:e(?! as${E}| a copy${E}| copy${E}| draft${E})(?:s|d)?|ing)${E}|${words(true, "replace", "overwrite", "keep current format", "use excel 2007-365").source}`,
    ),
    "overwrite",
  ],
];

/** "Close", "Quit", "Exit": hold unless the document is known to be clean. */
const CLOSE_RULE: Rule = [words(true, "close", "quit", "exit"), "close"];

/** Generic confirms: judged by the dialog's text. */
const CONFIRM_RULE: Rule = [
  words(
    false,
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
];

/**
 * Dialog texts the host may positively read as harmless (#975, lead ruling 2): a generic confirm
 * or a dialog's default button passes ONLY behind one of these, matched exactly after
 * normalisation in every reading. Any other dialog text (unknown words, a warning, "Format disk
 * D:?", "Proceed?", "?") holds as `uncertain`. Closed.
 */
export const BENIGN_DIALOG_TEXTS: ReadonlySet<string> = new Set([
  "about",
  "find",
  "font",
  "format cells",
  "insert image",
  "insert table",
  "open",
  "open file",
  "options",
  "page setup",
  "paragraph",
  "preferences",
  "properties",
  "settings",
  "sort",
  "zoom",
]);

/**
 * Words a command's label (button or menu item) may be made of (#975): formatting, navigation,
 * view and opening words that commit nothing. A command's label passes only when, in every
 * reading, it is one of `BENIGN_COMMAND_LABELS` or every word of it is on this list or a number;
 * any other label ("Forward", "Uninstall", "Reply all", "Move to Wastebasket", "X", a look-alike
 * such as "DeIete") is `uncertain`. Closed.
 */
export const BENIGN_COMMAND_WORDS: ReadonlySet<string> = new Set([
  ...["about", "align", "ascending", "back", "bold", "bullets", "center", "centre", "chart"],
  ...["collapse", "color", "colour", "column", "copy", "decrease", "descending", "down", "edit"],
  ...["expand", "file", "filter", "find", "first", "fit", "folder", "font", "help", "hide"],
  ...["highlight", "image", "in", "increase", "indent", "insert", "italic", "justify", "last"],
  ...["left", "less", "more", "new", "next", "numbering", "open", "options", "out", "outdent"],
  ...["page", "picture", "preferences", "previous", "properties", "right", "row", "search"],
  ...["select", "settings", "show", "size", "sort", "strikethrough", "style", "subscript"],
  ...["superscript", "tab", "table", "text", "tools", "underline", "up", "view", "window"],
  ...["wrap", "zoom"],
]);

/**
 * Whole command labels that pass though a word of them is not on `BENIGN_COMMAND_WORDS` alone
 * ("cancel" is not, so "Cancel all" holds; "save" is not, so only these Save labels pass). Closed.
 */
export const BENIGN_COMMAND_LABELS: ReadonlySet<string> = new Set([
  ...["cancel", "save as", "save a copy", "save copy", "save draft", "select all"],
]);

/** Command labels that pass inside any dialog: they dismiss it. */
const DISMISS_LABELS = new Set(["cancel", "help"]);

function firstIrreversible(readings: readonly string[]): IrreversibleClass | null {
  for (const [re, verdict] of IRREVERSIBLE_RULES)
    if (readings.some((r) => re.test(r))) return verdict as IrreversibleClass;
  return null;
}

function closeVerdict(app: AppContext): IrreversibleClassification | null {
  if (app.dirty === true) return "close-unsaved";
  if (app.dirty === false) return null;
  return "uncertain";
}

/**
 * A generic confirm's (or a default button's) dialog text: null ONLY when it is positively
 * harmless (`BENIGN_DIALOG_TEXTS`); an irreversible word names the class; anything else, absent
 * included, is `uncertain` (#975: fail closed).
 */
function confirmVerdict(context: string | undefined): IrreversibleClassification | null {
  if (context === undefined) return "uncertain";
  const readings = labelReadings(context);
  if (readings === null) return "uncertain";
  const c = firstIrreversible(readings);
  if (c !== null) return c;
  if (readings.every((r) => BENIGN_DIALOG_TEXTS.has(r))) return null;
  return "uncertain";
}

/**
 * Remove every whole-word match of `re` from a reading. The word breaks around a match are kept,
 * not consumed with it: "OK$" leaves "$", which is then judged (#1017 D1).
 */
function without(reading: string, re: RegExp): string {
  const src = re.source.split(B).join("(?<=^|[^a-z0-9'])").split(E).join("(?=$|[^a-z0-9'])");
  return reading.replace(new RegExp(src, "g"), " ").replace(/\s+/g, " ").trim();
}

/**
 * Is one reading of a command's label positively benign (see `BENIGN_COMMAND_WORDS`)? A reading
 * with no word at all ("-", ">", "->", "$", "OK -" once OK is set aside) names nothing, so it is
 * not positively benign (#1017 D1).
 */
function benignCommandReading(reading: string): boolean {
  if (BENIGN_COMMAND_LABELS.has(reading)) return true;
  const ws = reading.split(/[^a-z0-9]+/).filter((w) => w.length > 0);
  if (ws.length === 0) return false;
  return ws.every((w) => BENIGN_COMMAND_WORDS.has(w) || /^[0-9]+$/.test(w));
}

/**
 * What the readings of an activated control name: a class or `uncertain` when they name, or may
 * name, something irreversible; null when they positively name nothing irreversible (the
 * allow-list then decides).
 */
function labelDanger(
  target: ControlInfo,
  app: AppContext,
  role: CanonicalRole,
  defaultButton: boolean,
): IrreversibleClassification | null {
  const readings = labelReadings(target.text);
  if (readings === null) return "uncertain";
  const c = firstIrreversible(readings);
  if (c !== null) return c;
  let rest = readings;
  const close = readings.some((r) => CLOSE_RULE[0].test(r));
  if (close) {
    const v = closeVerdict(app);
    if (v !== null) return v;
    rest = rest.map((r) => without(r, CLOSE_RULE[0]));
  }
  const confirm = readings.some((r) => CONFIRM_RULE[0].test(r));
  if (confirm) {
    const v = confirmVerdict(target.context);
    if (v !== null) return v;
    rest = rest.map((r) => without(r, CONFIRM_RULE[0]));
  }
  // A button or menu item, or the label leaf, icon or image a click on one lands on (#1017 D2),
  // passes only with a positively benign label (#975): an unknown label ("Forward", "Uninstall",
  // "Email") or one with no word ("-", ">") is `uncertain`. An empty reading here is a label made
  // only of confirm and Close words, already judged (an empty label never reaches the allow-list).
  // Inside a dialog, activating anything but a control that dismisses it (or a bare confirm or
  // Close, already judged) is judged by the dialog's text, as a generic confirm is: "Next" or
  // "Open", a link or a list item behind "Uninstall LibreOffice?" holds (lead ruling 2: anything
  // unclassified in such a dialog is held). A class the dialog names is reported first.
  const dialog =
    target.context !== undefined &&
    IN_DIALOG_JUDGED.has(role) &&
    !rest.every((r) => r.length === 0 || DISMISS_LABELS.has(r))
      ? confirmVerdict(target.context)
      : null;
  if (dialog !== null && dialog !== "uncertain") return dialog;
  if (COMMAND_LIKE.has(role) && !rest.every((r) => r.length === 0 || benignCommandReading(r)))
    return "uncertain";
  if (dialog !== null) return dialog;
  // Enter on a control that does not consume it (anything but a button or menu item: an item, a
  // text entry, a link, an icon, an image, a graphic) fires the dialog's default button. That
  // button's label is unread, so the gesture is judged exactly as a generic confirm in the same
  // dialog: only positively harmless dialog text passes. (`context` absent: the host read that
  // there is no dialog.)
  if (defaultButton && target.context !== undefined) {
    const v = confirmVerdict(target.context);
    if (v !== null) return v;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Gestures.

/**
 * Steps 1 to 5 of the module header for one act on one target. A spelling with several readings
 * (`ROLE_SPELLINGS`) is judged under each, and the worst verdict wins: it passes only if it passes
 * under every reading (#1017 D3).
 */
function judge(act: Act, target: ControlInfo | null, app: AppContext): IrreversibleClassification {
  if (target === null) return "uncertain";
  const roles = roleReadings(target.role);
  if (roles === null || roles.length === 0) return "uncertain";
  let out: IrreversibleClassification = "none";
  for (const role of roles) out = worst(out, judgeAs(act, target, app, role));
  return out;
}

/** Steps 3 to 5 for one act on one target read as one canonical role. */
function judgeAs(
  act: Act,
  target: ControlInfo,
  app: AppContext,
  role: CanonicalRole,
): IrreversibleClassification {
  const activates = act === "click" || act === "enter" || act === "space";
  // The label is consulted for every click and Enter, whatever the role (a hit-test can report a
  // button as an entry). Only Space in text, which types a space, skips the field's name.
  const isText = TEXT.has(role);
  if (activates && !(isText && act === "space")) {
    const danger = labelDanger(target, app, role, act === "enter" && !COMMAND.has(role));
    if (danger !== null) return danger;
  }
  // Known sends. (Enter in a browser's multi-line composer is not on the allow-list, so it falls
  // through to `uncertain`: web chat sends on it, web mail does not.)
  if (act === "enter") {
    if (SINGLE_LINE.has(role) && role !== "searchbox") {
      if (app.kind === "chat" || app.kind === "mail" || app.kind === "browser") return "send";
    }
    if (MULTI_LINE.has(role) && app.kind === "chat") return "send";
  }
  if (allowListed(act, target, role, app)) return "none";
  if (act === "delete" && !CONTAINER.has(role) && !MENU.has(role) && !TEXT.has(role))
    return "delete";
  return "uncertain";
}

/**
 * Keys that move focus or the caret, or cancel: they commit nothing wherever focus is. (Insert
 * toggles overwrite mode; Shift+Insert, a paste, is judged before this list.)
 */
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
  if (key === "delete" || key === "backspace") return judge("delete", target, app);
  // Shift+Insert is a paste, judged as Ctrl+V. (The chord allow-list refuses Ctrl+Insert.)
  const paste = (command && key === "char:v") || (key === "insert" && chord.mods.has("shift"));
  // A paste in a file manager (or an app the host cannot name) can drop a file over an existing
  // one.
  if (paste) return app.kind === "file-manager" || app.kind === "unknown" ? "uncertain" : "none";
  if (NAVIGATION.has(key)) return "none";
  // The chord allow-list's clipboard, undo and formatting chords.
  if (command) return "none";
  if (key === "enter") return judge("enter", target, app);
  if (key === "space" || key === "char: ") return judge("space", target, app);
  return judge("plain", target, app);
}

function worst(
  a: IrreversibleClassification,
  b: IrreversibleClassification,
): IrreversibleClassification {
  if (a !== "none" && a !== "uncertain") return a;
  if (b !== "none" && b !== "uncertain") return b;
  return a === "uncertain" || b === "uncertain" ? "uncertain" : "none";
}

function classifyTyped(
  text: string,
  target: ControlInfo | null,
  app: AppContext,
): IrreversibleClassification {
  if (text.length === 0) return "none";
  // Split action: after a tab, or after a newline that may move focus or submit, the rest of the
  // text lands on a control the host has not read.
  // Multi-line only when every reading of the role is (#1017 D3).
  const roles = target === null ? null : roleReadings(target.role);
  const multiLine = roles !== null && roles.length > 0 && roles.every((r) => MULTI_LINE.has(r));
  const tab = text.indexOf("\t");
  if (tab !== -1 && tab < text.length - 1) return "uncertain";
  if (!multiLine && /[\r\n][\s\S]/.test(text.replace(/\r\n/g, "\n"))) return "uncertain";
  let out: IrreversibleClassification = "none";
  if (/[\r\n]/.test(text)) out = worst(out, judge("enter", target, app));
  if (text.includes(" ")) out = worst(out, judge("space", target, app));
  if (/[^\t\r\n ]/.test(text)) out = worst(out, judge("plain", target, app));
  return out;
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
        return judge("click", target, app);
      case "key":
        return classifyKey(gesture.chord, target, app);
      case "type":
        return typeof gesture.text === "string"
          ? classifyTyped(gesture.text, target, app)
          : "uncertain";
      case "set": {
        // The adapters deliver a set value as typing (#975 F3), over the control's content: the
        // value is judged exactly as typed text, and the clear as the Delete key on the target.
        if (typeof gesture.text !== "string") return "uncertain";
        const value = classifyTyped(gesture.text, target, app);
        if (value !== "none") return value;
        return judge("delete", target, app) === "none" ? "none" : "uncertain";
      }
      default:
        return "uncertain";
    }
  } catch {
    return "uncertain";
  }
}
