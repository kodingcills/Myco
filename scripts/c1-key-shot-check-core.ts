/**
 * #1418 live check: which keys Cua's `press_key` delivers as themselves, proven on screen. No
 * model, no plan run, nothing committed to a cell.
 *
 * Key probe 4 (#1409) proved `backspace` and `-` (the screenshot after each showed the cell
 * editor change), and #1418 maps those two. For `insert` and `.` `,` `=` `;` `/` `` ` `` the
 * guest hook saw the expected virtual key, but the screenshots failed (#1417). Cua's answer is no
 * proof: it answers "Sent" with `isError: false` to a name it does not know while typing that
 * name's first letter. So this check takes a screenshot before and after each key, and the
 * operator reads the pair. Only a pair that shows the expected change justifies mapping a key.
 *
 * Per key, in Calc's open document (a fresh Calc, active cell A1):
 *   1. Escape (cancels any edit; nothing is ever committed), then Calc's window raised by its
 *      handle through myco-agent, then `a` typed: the cell editor shows `a`.
 *   2. Screenshot `before`.
 *   3. The key trace starts on the key's expected virtual key; the key is sent to Cua's
 *      `press_key` in the foreground, bare (no `x`/`y`, so Cua clicks nothing first); the trace
 *      stops.
 *   4. Screenshot `after`.
 * Last, Escape again. The screenshots are read back to the host when an output folder is given.
 *
 * The report is per key: Cua's `isError` and its text (capped), whether the hook saw the
 * expected key go down, and both shot paths. `pass` means only that every step ran and every
 * shot saved and read back; whether a key arrived as itself is the operator's reading of its
 * pair, against `expect`. Never a model outcome, never evidence for a run.
 *
 * Entry point and operator steps: `scripts/c1-key-shot-check.ts`.
 */
import type { AgentClient } from "../src/win/agent-client.ts";

/** One key the check sends, exactly as Cua's `press_key` is sent it. */
export interface KeyShotCandidate {
  /** A file-safe label for the shot names; never sent. */
  readonly id: string;
  /** Cua's `key` argument, as sent. Never a word spelling (Cua types its first letter). */
  readonly key: string;
  /** Cua's `modifiers`, when the candidate is a chord. */
  readonly modifiers?: readonly ("ctrl" | "shift" | "alt" | "win")[];
  /** The Windows virtual key the guest hook should see go down (US layout, as the guest's). */
  readonly vk: number;
  /** What the `after` shot shows if the key arrived as itself (the editor showed `a` before). */
  readonly expect: string;
  /** `control`: arrives on main. `recheck`: mapped by #1418. `candidate`: unmapped, to prove. */
  readonly role: "control" | "recheck" | "candidate";
}

export const KEY_SHOT_CANDIDATES: readonly KeyShotCandidate[] = Object.freeze([
  { id: "control-a", key: "a", vk: 0x41, expect: "editor `aa`", role: "control" },
  { id: "backspace", key: "backspace", vk: 0x08, expect: "editor empty", role: "recheck" },
  { id: "char-minus", key: "-", vk: 0xbd, expect: "editor `a-`", role: "recheck" },
  {
    id: "insert",
    key: "insert",
    vk: 0x2d,
    expect: "editor `a`; the status bar's insert mode reads Overwrite",
    role: "candidate",
  },
  { id: "char-period", key: ".", vk: 0xbe, expect: "editor `a.`", role: "candidate" },
  { id: "char-comma", key: ",", vk: 0xbc, expect: "editor `a,`", role: "candidate" },
  { id: "char-equals", key: "=", vk: 0xbb, expect: "editor `a=`", role: "candidate" },
  { id: "char-semicolon", key: ";", vk: 0xba, expect: "editor `a;`", role: "candidate" },
  { id: "char-slash", key: "/", vk: 0xbf, expect: "editor `a/`", role: "candidate" },
  { id: "char-grave", key: "`", vk: 0xc0, expect: "editor `a` then a backtick", role: "candidate" },
  {
    id: "shift-minus",
    key: "-",
    modifiers: ["shift"],
    vk: 0xbd,
    expect: "editor `a_`",
    role: "candidate",
  },
  {
    id: "ctrl-backspace",
    key: "backspace",
    modifiers: ["ctrl"],
    vk: 0x08,
    expect: "editor empty (the word before the caret deleted)",
    role: "candidate",
  },
] satisfies KeyShotCandidate[]);

/** The longest Cua answer text the report keeps. */
export const KEY_SHOT_TEXT_MAX = 200;

/** The wait after a key before the trace stops or a shot is taken, for Calc to draw it. */
export const KEY_SHOT_SETTLE_MS = 700;

export type KeyShotAgent = Pick<
  AgentClient,
  "ping" | "keyTrace" | "screenshotTo" | "readFile" | "foreground"
>;

/** Cua's MCP, as `connectC1`'s `Mcp` takes requests. */
export interface KeyShotCua {
  request(method: string, params?: unknown): Promise<unknown>;
}

export interface KeyShotSeams {
  readonly agent: KeyShotAgent;
  readonly cua: KeyShotCua;
  /** Calc's window, as Cua lists it. */
  readonly window: { readonly pid: number; readonly window_id: number };
  readonly sleep: (ms: number) => Promise<unknown>;
  /** The guest path of key `index`'s `before` or `after` shot. */
  readonly shotPath: (index: number, id: string, when: "before" | "after") => string;
  /** Saves a shot read back from the guest on the host; absent: shots stay on the guest. */
  readonly keep?: (guestPath: string, bytes: Buffer) => string;
}

export interface KeyShotCuaAnswer {
  readonly isError: boolean | null;
  readonly text: string | null;
}

export interface KeyShotShot {
  readonly path: string;
  readonly saved: boolean;
  /** The host copy, when read back and kept. */
  readonly host: string | null;
  readonly error?: string;
}

export interface KeyShotResult {
  readonly id: string;
  readonly role: KeyShotCandidate["role"];
  readonly sent: { key: string; modifiers?: readonly string[] };
  readonly vk: number;
  readonly expect: string;
  /** Whether each set-up step (Escape, raise, `a`) ran without a throw. */
  readonly setupOk: boolean;
  readonly cua: KeyShotCuaAnswer | null;
  /** The hook saw the expected virtual key go down: true, false, or null (no reading). */
  readonly hookSawKey: boolean | null;
  readonly before: KeyShotShot;
  readonly after: KeyShotShot;
}

export interface KeyShotReport {
  readonly agentVersion: string | null;
  readonly agentManifest: string | null;
  readonly window: { readonly pid: number; readonly window_id: number };
  readonly keys: readonly KeyShotResult[];
  /** Every step ran and every shot saved (and read back, when kept). Not a per-key verdict. */
  readonly pass: boolean;
}

const PNG_MAGIC = "89504e470d0a1a0a";

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, KEY_SHOT_TEXT_MAX);
}

/** Cua's answer as `isError` and its first text block, capped. Never throws. */
export function cuaAnswer(raw: unknown): KeyShotCuaAnswer {
  if (raw === null || typeof raw !== "object") return { isError: null, text: null };
  const { isError, content } = raw as { isError?: unknown; content?: unknown };
  const first = Array.isArray(content) ? (content[0] as { text?: unknown } | undefined) : undefined;
  return {
    isError: typeof isError === "boolean" ? isError : null,
    text: typeof first?.text === "string" ? first.text.slice(0, KEY_SHOT_TEXT_MAX) : null,
  };
}

/** Whether the trace's stop answer shows the watched key going down; null when off-shape. */
export function hookSawKey(answer: unknown): boolean | null {
  if (answer === null || typeof answer !== "object") return null;
  const { events } = answer as { events?: unknown };
  if (!Array.isArray(events)) return null;
  return events.some(
    (e) =>
      e !== null &&
      typeof e === "object" &&
      (e as { key?: unknown }).key === "key" &&
      (e as { down?: unknown }).down === true,
  );
}

export async function runKeyShotCheck(
  seams: KeyShotSeams,
  candidates: readonly KeyShotCandidate[] = KEY_SHOT_CANDIDATES,
): Promise<KeyShotReport> {
  const { agent, cua, window, sleep } = seams;
  const ping = (await agent.ping()) as Record<string, unknown>;
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

  const press = (key: string, modifiers?: readonly string[]) =>
    cua.request("tools/call", {
      name: "press_key",
      arguments: {
        ...window,
        key,
        ...(modifiers === undefined || modifiers.length === 0 ? {} : { modifiers: [...modifiers] }),
        delivery_mode: "foreground",
      },
    });
  const raise = () => agent.foreground({ hwnd: window.window_id, pid: window.pid });

  const shot = async (path: string): Promise<KeyShotShot> => {
    try {
      const answer = (await agent.screenshotTo(path)) as { path?: unknown } | null;
      if (answer?.path !== path) return { path, saved: false, host: null, error: "BAD_ANSWER" };
      if (seams.keep === undefined) return { path, saved: true, host: null };
      const bytes = await agent.readFile(path);
      if (bytes.subarray(0, 8).toString("hex") !== PNG_MAGIC)
        return { path, saved: true, host: null, error: "NOT_PNG" };
      return { path, saved: true, host: seams.keep(path, bytes) };
    } catch (error) {
      return { path, saved: false, host: null, error: message(error) };
    }
  };

  const keys: KeyShotResult[] = [];
  for (const [index, c] of candidates.entries()) {
    // A set-up step that throws, or a set-up key Cua answers `isError: true`, fails set-up.
    let setupOk = true;
    for (const step of [
      async () => cuaAnswer(await press("escape")).isError !== true,
      async () => {
        await raise();
        return true;
      },
      async () => cuaAnswer(await press("a")).isError !== true,
    ]) {
      try {
        if (!(await step())) setupOk = false;
      } catch {
        setupOk = false;
      }
    }
    await sleep(KEY_SHOT_SETTLE_MS);
    const before = await shot(seams.shotPath(index, c.id, "before"));

    let traced = true;
    try {
      await agent.keyTrace({ phase: "start", vk: c.vk });
    } catch {
      traced = false;
    }
    let answer: KeyShotCuaAnswer | null = null;
    try {
      answer = cuaAnswer(await press(c.key, c.modifiers));
    } catch (error) {
      answer = { isError: null, text: message(error) };
    }
    await sleep(KEY_SHOT_SETTLE_MS);
    let saw: boolean | null = null;
    try {
      const stopped = await agent.keyTrace({ phase: "stop" });
      saw = traced ? hookSawKey(stopped) : null;
    } catch {
      saw = null;
    }
    const after = await shot(seams.shotPath(index, c.id, "after"));
    keys.push({
      id: c.id,
      role: c.role,
      sent: { key: c.key, ...(c.modifiers === undefined ? {} : { modifiers: c.modifiers }) },
      vk: c.vk,
      expect: c.expect,
      setupOk,
      cua: answer,
      hookSawKey: saw,
      before,
      after,
    });
  }
  // Leave no edit open: nothing the check typed is ever committed.
  try {
    await press("escape");
  } catch {}

  const shotOk = (s: KeyShotShot) =>
    s.saved && s.error === undefined && (seams.keep === undefined || s.host !== null);
  return {
    agentVersion: text(ping.agent_version),
    agentManifest: text(ping.agent_manifest),
    window,
    keys,
    pass:
      keys.length === candidates.length &&
      keys.every((k) => k.setupOk && k.cua !== null && shotOk(k.before) && shotOk(k.after)),
  };
}
