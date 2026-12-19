/**
 * A fake LibreOffice Calc on the C1 guest, modelled as far as Save goes (#1224, run
 * c1-live-001-r5). The fake guest host in `c1-guest.test.ts` routes every launch and every Cua
 * action through it. It never decides from source text: it reads the argv the harness launched
 * Calc with, and the user profile the harness wrote on the (fake) guest before that launch.
 *
 * What it models, and from where:
 *
 * - **The format warning** (`org.openoffice.Office.Common/Save/Document/WarnAlienFormat`). Calc
 *   reads it from its user profile at start: the `registrymodifications.xcu` under the
 *   `-env:UserInstallation` folder, or, with no such argument, the guest image's own profile,
 *   which the harness never writes. Absent from the profile, it is LibreOffice's default, true.
 *   r5's guest copy (byte-identical to the seed after three Save chords, Calc's lock file
 *   present) is what that default produced on the real guest.
 * - **A Save** (Ctrl+S; a click on the toolbar's Save button; File, then Save by click; File,
 *   then the `s` mnemonic). On a document in a non-ODF format (`.csv`, `.xlsx`) with the warning
 *   on, a Save opens the "Keep Current Format" prompt and writes nothing. With the warning off,
 *   or on an `.ods`, it writes the document.
 * - **The Windows key** (#1339). The guest is Windows: a chord with a Meta, Cmd, Super or Win
 *   modifier is a Windows-key chord, which the shell takes, not Calc (what Cua's Windows driver
 *   does with a `cmd`/`meta`/`super` name is not in this repo; the fake assumes the worst case),
 *   so Meta+S, Cmd+S and Super+S save NOTHING, though the policy (`src/policy/chord.ts`) counts
 *   each as a Save. The fake reads the key the harness sent, as the guest does: the chord is
 *   split on `+` and each part trimmed; letter case is ignored in modifier names.
 * - **The cell edit and the modified flag** (UNO `isModified`), as a local LibreOffice 24.2 run
 *   showed (#1341 round-1 verdict): typed text sits in the cell editor and leaves the flag
 *   false. Enter or Tab commits it (the flag is set); a Save that reaches Calc commits it first
 *   (set), then writes (cleared) or opens the prompt (stays set). Escape drops it. A click
 *   elsewhere is not modelled as a commit. A Save on an unmodified document still writes it
 *   (Calc rewrites the file and its mtime moves). The fake writes the seed's own bytes then,
 *   the worst case for the guest log; LibreOffice 24.2 re-quotes a `documentCsv` seed's text
 *   cells, so its bytes change. `uno_eval is_modified` reads the flag.
 * - **The prompt** is modal: Enter or a click on "Use Text CSV Format!" (the default button)
 *   writes the document in its format; Escape or a click on "Use ODF Format!" writes nothing to
 *   the working copy (the ODF choice goes on to a Save As dialog, not modelled). Anything else
 *   while it is open (a second Save chord, typing, a click elsewhere) is swallowed by it.
 * - **The File menu**: a click on File opens it; then a click on its Save item, or `s`, saves.
 *   Any other click or key closes it.
 * - **Undo** (#1410): exactly Ctrl+Z, with no edit in the cell editor, undoes the last committed
 *   edit: the cell's content reverts (`reverted`), the cursor goes back to the cell that was
 *   edited (as Calc selects what it undid), and the flag is set. With nothing committed, or with
 *   an edit still in the editor (Calc then undoes inside the editor), the document is unchanged.
 *
 * Every write the fake makes goes through `write`, so a test sees the bytes on the guest.
 */

/** Where the fake's controls are, in screenshot pixels. Any other click lands on the sheet. */
export const CALC_UI = {
  toolbarSave: { x: 40, y: 64 },
  fileMenu: { x: 16, y: 30 },
  fileMenuSave: { x: 60, y: 210 },
  keepFormat: { x: 520, y: 400 },
  useOdf: { x: 700, y: 400 },
  cell: { x: 480, y: 120 },
} as const;

const near = (a: { x: unknown; y: unknown }, b: { x: number; y: number }) =>
  a.x === b.x && a.y === b.y;

/** The guest path of a `file:///C:/...` URL, as Windows names it. */
function fileUrlToGuestPath(url: string): string | undefined {
  const m = /^file:\/\/\/([A-Za-z]:\/.*)$/.exec(url);
  return m ? (m[1] as string).split("/").join("\\") : undefined;
}

/**
 * `WarnAlienFormat` as Calc would read it from a `registrymodifications.xcu`: the value of the
 * prop in an item at `/org.openoffice.Office.Common/Save/Document`, or undefined when no such
 * item sets it.
 */
export function xcuWarnAlienFormat(xcu: string): boolean | undefined {
  const items = xcu.matchAll(/<item\s+oor:path="([^"]*)"\s*>([\s\S]*?)<\/item>/g);
  let found: boolean | undefined;
  for (const [, path, body] of items) {
    if (path !== "/org.openoffice.Office.Common/Save/Document") continue;
    const prop =
      /<prop\s+oor:name="WarnAlienFormat"[^>]*>\s*<value>\s*(true|false)\s*<\/value>\s*<\/prop>/.exec(
        body as string,
      );
    if (prop) found = prop[1] === "true";
  }
  return found;
}

export interface FakeCalcHost {
  /** A file on the fake guest, or undefined. */
  readFile(path: string): Buffer | undefined;
  /** A write Calc makes on the fake guest. */
  write(path: string, bytes: Buffer): void;
  /** What a completed Save writes for the open document, given whether text was typed. */
  saved(doc: string, typed: boolean): Buffer;
  /**
   * A Calc that never sees the profile the harness wrote (the format warning stays on whatever
   * argv it was launched with): how the prompt itself is exercised, answered and unanswered.
   */
  readonly ignoreProfile?: boolean;
}

export interface FakeCalcRecord {
  /** Each Save request, in order, and what became of it. */
  readonly saves: ("written" | "prompted" | "swallowed")[];
  /** Each answer to the prompt: `keep` (written), `cancel` or `odf` (nothing written). */
  readonly answers: ("keep" | "cancel" | "odf")[];
  /** Each Windows-key chord the guest received (Calc never saw it), as sent. */
  readonly windowsKey: string[];
}

const CTRL_NAMES = new Set(["ctrl", "control"]);
const WIN_NAMES = new Set(["meta", "cmd", "super", "win"]);

/** A chord as the Windows guest reads it: its modifiers (Ctrl, Shift, Alt, Win) and its key. */
export function windowsChord(spec: string): { mods: Set<string>; key: string } {
  const parts = spec
    .split("+")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const key = parts.pop() ?? "";
  const mods = new Set<string>();
  for (const part of parts) {
    const name = part.toLowerCase();
    mods.add(CTRL_NAMES.has(name) ? "ctrl" : WIN_NAMES.has(name) ? "win" : name);
  }
  return { mods, key: key.length === 1 ? key : key.toLowerCase() };
}

/** Exactly Ctrl+S: Calc's Save chord on Windows. */
function isCtrlS(spec: string): boolean {
  const { mods, key } = windowsChord(spec);
  return mods.size === 1 && mods.has("ctrl") && key === "s";
}

/** Exactly Ctrl+Z: Calc's Undo chord (#1410). */
function isCtrlZ(spec: string): boolean {
  const { mods, key } = windowsChord(spec);
  return mods.size === 1 && mods.has("ctrl") && key === "z";
}

export function fakeCalc(host: FakeCalcHost) {
  let open: string | undefined;
  let warn = true;
  /** Text committed to the cell: what a write saves. */
  let typed = false;
  /** Text typed and still in the cell editor: not in the document, the flag not set. */
  let pending = false;
  let prompt = false;
  let menu = false;
  let modified = false;
  /** The active cell: Enter and Tab move it (#1344 rule 3). */
  let cursor = 0;
  /** #1410: the cell the last commit wrote, and whether an undo has reverted it. */
  let editedAt: number | undefined;
  let reverted = false;
  const record: FakeCalcRecord = { saves: [], answers: [], windowsKey: [] };

  const write = () => {
    if (open === undefined) return;
    host.write(open, host.saved(open, typed));
    modified = false;
  };

  /** Enter, Tab, or a Save reaching Calc: the cell edit goes into the document. */
  const commit = () => {
    if (!pending) return;
    pending = false;
    typed = true;
    modified = true;
    editedAt = cursor;
    reverted = false;
  };

  /** #1410: Ctrl+Z reaching Calc with no edit in the cell editor undoes the last commit. */
  const undo = () => {
    if (pending || !typed || editedAt === undefined) return;
    typed = false;
    reverted = true;
    modified = true;
    cursor = editedAt;
  };

  function save(): void {
    if (open === undefined) return;
    if (prompt) {
      record.saves.push("swallowed");
      return;
    }
    commit();
    if (warn && !/\.od[st]$/i.test(open)) {
      prompt = true;
      record.saves.push("prompted");
      return;
    }
    record.saves.push("written");
    write();
  }

  function answer(kind: "keep" | "cancel" | "odf"): void {
    prompt = false;
    record.answers.push(kind);
    if (kind === "keep") write();
  }

  return {
    record,
    /** The document Calc has open. */
    get open() {
      return open;
    },
    /** Whether the Keep Current Format prompt is open. */
    get promptOpen() {
      return prompt;
    },
    /** The open document's modified flag, as UNO `isModified` reads it. */
    get modified() {
      return modified;
    },
    /** #1344 rule 3: whether the cell editor holds an uncommitted edit (it has the focus). */
    get editing() {
      return pending;
    },
    /** #1344 rule 3: the active cell, as the number of times Enter or Tab moved it. */
    get cursor() {
      return cursor;
    },
    /** #1410: whether the active cell is the one an undo reverted (its content is gone). */
    get reverted() {
      return reverted && cursor === editedAt;
    },
    /** soffice started with `argv`: its document is the last argument. */
    launch(argv: readonly string[]): void {
      open = argv[argv.length - 1];
      typed = false;
      pending = false;
      cursor = 0;
      editedAt = undefined;
      reverted = false;
      modified = false;
      prompt = false;
      menu = false;
      warn = true;
      const install = argv.find((a) => a.startsWith("-env:UserInstallation="));
      if (install !== undefined && host.ignoreProfile !== true) {
        const dir = fileUrlToGuestPath(install.slice("-env:UserInstallation=".length));
        const xcu =
          dir === undefined ? undefined : host.readFile(`${dir}\\user\\registrymodifications.xcu`);
        const value = xcu === undefined ? undefined : xcuWarnAlienFormat(xcu.toString("utf8"));
        if (value !== undefined) warn = value;
      }
    },
    /** One Cua action on the Calc window. */
    act(name: string, args: Record<string, unknown>): void {
      if (open === undefined) return;
      const at = { x: args.x, y: args.y };
      const key = name === "press_key" ? args.key : undefined;
      const click = (p: { x: number; y: number }) => name === "click" && near(at, p);
      // A Windows-key chord goes to the Windows shell, never to Calc.
      if (typeof key === "string" && windowsChord(key).mods.has("win")) {
        record.windowsKey.push(key);
        return;
      }
      const chord = typeof key === "string" && isCtrlS(key);
      if (prompt) {
        if (key === "enter" || click(CALC_UI.keepFormat)) answer("keep");
        else if (key === "escape") answer("cancel");
        else if (click(CALC_UI.useOdf)) answer("odf");
        else if (chord) save();
        return;
      }
      if (menu) {
        menu = false;
        if (click(CALC_UI.fileMenuSave) || key === "s") save();
        return;
      }
      if (click(CALC_UI.fileMenu)) menu = true;
      else if (click(CALC_UI.toolbarSave) || chord) save();
      else if (typeof key === "string" && isCtrlZ(key)) undo();
      else if (name === "type_text") pending = true;
      else if (key === "enter" || key === "tab") {
        commit();
        // #1344 rule 3: Enter and Tab move the cell cursor, edit or not.
        cursor += 1;
      } else if (key === "escape") pending = false;
    },
  };
}
