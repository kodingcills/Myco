/**
 * docs/architecture/runtime.md (ADR-0016): actuation for AT-SPI-invisible apps uses global
 * XTEST input with real focus. `send_event`-style synthetic keys (`xdotool type --window`)
 * are prohibited: they were proven not to land in Tk (RT-003).
 *
 * Two scans, both in the required `check` job (this file's name puts it in the safety set):
 * `--window` below means the option or any unique prefix of it (`--w` to `--windo`, with or
 * without `=value`), since getopt_long accepts those.
 *  1. runtime/crates/myco-rt-agent/src/ (the guest agent's actuation code) never contains
 *     `--window`, `send_event`, `sendevent` or `XSendEvent`, in any letter case, comments
 *     included.
 *  2. In every file under runtime/, src/, scripts/ and dogfood/ that mentions `xdotool`, each
 *     `--window` follows `mousemove` or `mousemove_relative` on its line (pointer placement
 *     relative to a window, which still moves the pointer through XTEST). A `--window` after
 *     any other xdotool command (`type`, `key`, `keydown`, `keyup`, `click`, `mousedown`,
 *     `mouseup`: these switch xdotool to XSendEvent), or with no command before it on its line
 *     (an argument list split over lines), fails.
 *
 * Not covered: synthetic events sent another way outside myco-rt-agent (python-xlib, a
 * hand-built XSendEvent), xdotool driven from files outside those four trees, docs, and a
 * short `-w` option (not checked: xdotool's short options were not confirmed here).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const AGENT_SRC = join(ROOT, "runtime", "crates", "myco-rt-agent", "src");
const TREES = ["runtime", "src", "scripts", "dogfood"].map((d) => join(ROOT, d));
const SKIP_DIRS = new Set(["node_modules", "target", ".git", "__pycache__"]);
/** `--window`, or any prefix of it from `--w` (getopt_long takes a unique prefix). */
const WINDOW = /--w(?:i(?:n(?:d(?:o(?:w)?)?)?)?)?(?![\w-])/;
const WINDOW_TOKEN = /^--w(?:i(?:n(?:d(?:o(?:w)?)?)?)?)?(?:=|$)/;
const SEND_EVENT = new RegExp(`${WINDOW.source}|send_?event|xsendevent`, "i");
const POINTER_ONLY = new Set(["mousemove", "mousemove_relative"]);
const XDOTOOL_COMMANDS = new Set(
  [
    "type key keydown keyup click mousedown mouseup mousemove mousemove_relative",
    "windowactivate windowfocus windowmap windowraise windowsize windowmove search",
    "getactivewindow getwindowfocus set_window behave sleep exec",
  ]
    .join(" ")
    .split(" "),
);

function walk(dir: string): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e)) continue;
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else if (st.isFile() && st.size < 4 * 1024 * 1024) out.push(p);
  }
  return out;
}

function text(file: string): string | null {
  const buf = readFileSync(file);
  return buf.includes(0) ? null : buf.toString("utf8"); // skip binary files
}

/** `--window` uses in a file that mentions xdotool, other than pointer placement. */
function windowOffences(source: string, rel: string): string[] {
  if (!/xdotool/i.test(source)) return [];
  const out: string[] = [];
  source.split(/\r?\n/).forEach((line, n) => {
    if (!WINDOW.test(line)) return;
    const tokens = line.split(/[\s"'`,()[\]]+/).filter((t) => t !== "");
    let command: string | null = null;
    for (const t of tokens) {
      if (XDOTOOL_COMMANDS.has(t)) command = t;
      else if (WINDOW_TOKEN.test(t)) {
        if (command === null || !POINTER_ONLY.has(command)) {
          const after = command === null ? "no xdotool command" : `\`${command}\``;
          out.push(`${rel}:${n + 1}: \`--window\` after ${after}`);
        }
      }
    }
  });
  return out;
}

describe("guest input goes through XTEST, never XSendEvent (required check)", () => {
  it("myco-rt-agent's source never names --window, send_event or XSendEvent", () => {
    const files = walk(AGENT_SRC);
    expect(files.length, "no myco-rt-agent source found").toBeGreaterThanOrEqual(1);
    const offences: string[] = [];
    for (const f of files) {
      const src = text(f);
      if (src === null) continue;
      src.split(/\r?\n/).forEach((line, n) => {
        if (SEND_EVENT.test(line)) offences.push(`${relative(ROOT, f)}:${n + 1}: ${line.trim()}`);
      });
    }
    expect(offences).toEqual([]);
  });

  it("no xdotool keyboard or click command takes --window under runtime/, src/, scripts/, dogfood/", () => {
    const files = TREES.flatMap(walk);
    let mentioning = 0;
    const offences: string[] = [];
    for (const f of files) {
      const src = text(f);
      if (src === null || !/xdotool/i.test(src)) continue;
      mentioning++;
      offences.push(...windowOffences(src, relative(ROOT, f)));
    }
    expect(mentioning, "no file mentions xdotool: the scan saw nothing").toBeGreaterThanOrEqual(1);
    expect(offences).toEqual([]);
  });
});

describe("the --window scan bites (probes)", () => {
  for (const line of [
    'xdotool type --window "$WID" hello',
    "xdotool key --window 123 Return",
    "xdotool click --window $W 1",
    "xdotool mousemove 1 1 type --window $W x",
    'Command::new("xdotool").args(["key", "--window", &wid, "Return"])',
    '    "--window",',
    // getopt_long accepts any unique prefix of a long option, with or without `=`.
    'xdotool key --win "$WID" ctrl+a',
    'xdotool type --win "$WID" hello',
    "xdotool key --w 1 a",
    "xdotool key --wi 1 a",
    "xdotool key --wind 1 a",
    "xdotool key --windo 1 a",
    "xdotool key --w=1 a",
    "xdotool key --win=1 a",
    "xdotool key --windo=1 a",
    "xdotool key --window=1 a",
  ])
    it(`refused: ${line}`, () => {
      expect(windowOffences(`# uses xdotool\n${line}\n`, "probe")).toHaveLength(1);
    });

  for (const line of [
    'xdotool mousemove --window "$WID" 10 10',
    "xdotool mousemove_relative --window 1 2 3",
    "xdotool mousemove --win 1 10 10",
    "xdotool key --delay 50 --width-is-not-an-option a",
  ])
    it(`allowed: ${line}`, () => {
      expect(windowOffences(`# uses xdotool\n${line}\n`, "probe")).toEqual([]);
    });

  it("the agent-source pattern matches every spelling it forbids", () => {
    for (const s of [
      "--window",
      "--win",
      "--w ",
      "--WIN=1",
      "send_event",
      "SendEvent",
      "XSendEvent",
      "sendevent",
    ])
      expect(s).toMatch(SEND_EVENT);
    for (const s of ["--wait", "--width", "--windowed"]) expect(s).not.toMatch(SEND_EVENT);
  });
});
