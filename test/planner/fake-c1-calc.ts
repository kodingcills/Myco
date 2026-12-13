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
 * - **A Save** (Ctrl+S; Meta+S, which the policy counts as Save too; a click on the toolbar's
 *   Save button; File, then Save by click; File, then the `s` mnemonic). On a document in a
 *   non-ODF format (`.csv`, `.xlsx`) with the warning on, a Save opens the "Keep Current Format"
 *   prompt and writes nothing. With the warning off, or on an `.ods`, it writes the document.
 * - **The prompt** is modal: Enter or a click on "Use Text CSV Format!" (the default button)
 *   writes the document in its format; Escape or a click on "Use ODF Format!" writes nothing to
 *   the working copy (the ODF choice goes on to a Save As dialog, not modelled). Anything else
 *   while it is open (a second Save chord, typing, a click elsewhere) is swallowed by it.
 * - **The File menu**: a click on File opens it; then a click on its Save item, or `s`, saves.
 *   Any other click or key closes it.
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
}

export function fakeCalc(host: FakeCalcHost) {
  let open: string | undefined;
  let warn = true;
  let typed = false;
  let prompt = false;
  let menu = false;
  const record: FakeCalcRecord = { saves: [], answers: [] };

  const write = () => {
    if (open === undefined) return;
    host.write(open, host.saved(open, typed));
  };

  function save(): void {
    if (open === undefined) return;
    if (prompt) {
      record.saves.push("swallowed");
      return;
    }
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
    /** soffice started with `argv`: its document is the last argument. */
    launch(argv: readonly string[]): void {
      open = argv[argv.length - 1];
      typed = false;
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
      if (prompt) {
        if (name === "press_key" && args.key === "enter") return answer("keep");
        if (name === "press_key" && args.key === "escape") return answer("cancel");
        if (name === "click" && near(at, CALC_UI.keepFormat)) return answer("keep");
        if (name === "click" && near(at, CALC_UI.useOdf)) return answer("odf");
        if (name === "press_key" && (args.key === "ctrl+s" || args.key === "meta+s")) save();
        return;
      }
      if (menu) {
        menu = false;
        if (name === "click" && near(at, CALC_UI.fileMenuSave)) return save();
        if (name === "press_key" && args.key === "s") return save();
        return;
      }
      if (name === "click" && near(at, CALC_UI.fileMenu)) {
        menu = true;
        return;
      }
      if (name === "click" && near(at, CALC_UI.toolbarSave)) return save();
      if (name === "press_key" && (args.key === "ctrl+s" || args.key === "meta+s")) return save();
      if (name === "type_text") typed = true;
    },
  };
}
