/**
 * #1315: the R2 fleet image must run every app the R2 primary task set needs. This module is the
 * per-app launch check: which programs the primary set needs (read from the pre-registration
 * draft's own task metadata), one behavioural probe per need, and the judge that decides each.
 *
 * A probe starts its app the way OSWorld's tasks start it, through OSWorld's own controller
 * routes in the running desktop (/setup/launch, /setup/execute or /setup/open_file), then polls
 * `wmctrl -lpx` and `ps` through /execute until a window of that app appears whose process is
 * alive, within the probe's bound. It never reads the Dockerfile: any install method that gives a
 * launchable app passes, and an app that is missing, fails to start or hangs fails.
 *
 * Fail closed: an empty need list, a need no probe covers, a probe with nothing to observe, a
 * controller error, a request that never answers and a window that never appears are all
 * failures with a code. Nothing here runs docker; the caller supplies the desktop (a fresh
 * container per probe in test/benchmark/osworld-fleet-apps.test.ts).
 *
 * It lives in test/: it is CI's image check, never an agent's desktop. Its DesktopIO drives a
 * throwaway CI container, not a PlanDesktop (test/policy/actuators.test.ts guards those in src/).
 */

/** Where one need comes from in the draft: a related_apps entry, a setup program, a setup-opened file type. */
export type NeedKey = `app:${string}` | `program:${string}` | `opens:${string}`;

export type ProbeStart =
  /** OSWorld's `launch` setup step (/setup/launch: Popen, returns at once). */
  | { route: "launch"; command: string[] | string; shell?: boolean }
  /** OSWorld's `execute` setup step (/setup/execute), as the terminal tasks start gnome-terminal. */
  | { route: "execute"; command: string; shell: true }
  /** OSWorld's `open` setup step (/setup/open_file: xdg-open, then waits for a window naming the file). */
  | { route: "open_file"; path: string }
  /** A command-line program a setup step or postconfig runs: exit status 0 is its behaviour. */
  | { route: "run"; command: string };

export type AppProbe = {
  id: string;
  /** The needs this probe answers. */
  covers: NeedKey[];
  /** A guest shell command run (/execute) before the start; it must exit 0. Makes the probe's file. */
  fixture?: string;
  start: ProbeStart;
  /**
   * The window that must appear: `cls` is matched against the WM_CLASS column of `wmctrl -lpx`,
   * `title` against the title (both case-insensitive regex sources). open_file probes always also
   * need the file's name in the title, as OSWorld's route waits for.
   */
  window?: { cls?: string; title?: string };
  /** Regex source for the window's process name (`ps -o comm`, 15 chars). Required for launch and execute probes. */
  process?: string;
  /** Bound in seconds from the start request to the window (and process) being seen. */
  deadlineS: number;
};

const DESKTOP = "/home/user/Desktop";
const LO_CONVERT = (ext: string, src: string, body: string) =>
  `mkdir -p ${DESKTOP} && printf '${body}' > /tmp/${src} && ` +
  `soffice --headless --convert-to ${ext} --outdir ${DESKTOP} /tmp/${src} >/dev/null 2>&1 && ` +
  `test -s ${DESKTOP}/${src.replace(/\.[^.]+$/, `.${ext}`)}`;
// A one-slide Impress document saved as .pptx through LibreOffice's own UNO API (python3-uno),
// so the .pptx probe needs no host-side file.
const PPTX_FIXTURE =
  `mkdir -p ${DESKTOP} && soffice --headless --invisible ` +
  `'--accept=socket,host=127.0.0.1,port=2002;urp;' >/dev/null 2>&1 & ` +
  `python3 -c "` +
  `import time, uno; from com.sun.star.beans import PropertyValue as P\n` +
  `ctx = uno.getComponentContext(); r = ctx.ServiceManager.createInstanceWithContext('com.sun.star.bridge.UnoUrlResolver', ctx)\n` +
  `for _ in range(120):\n` +
  `    try: c = r.resolve('uno:socket,host=127.0.0.1,port=2002;urp;StarOffice.ComponentContext'); break\n` +
  `    except Exception: time.sleep(0.5)\n` +
  `d = c.ServiceManager.createInstanceWithContext('com.sun.star.frame.Desktop', c)\n` +
  `h = P(); h.Name = 'Hidden'; h.Value = True\n` +
  `doc = d.loadComponentFromURL('private:factory/simpress', '_blank', 0, (h,))\n` +
  `f = P(); f.Name = 'FilterName'; f.Value = 'Impress MS PowerPoint 2007 XML'\n` +
  `doc.storeToURL('file://${DESKTOP}/myco_apps_impress.pptx', (f,)); doc.close(True)\n` +
  `try: d.terminate()\n` +
  `except Exception: pass\n` +
  `" && sleep 2 && test -s ${DESKTOP}/myco_apps_impress.pptx`;

/**
 * One probe per program. The launch commands are the ones the primary set's task configs use
 * (evaluation_examples/examples/multi_apps at the OSWorld pin); see the PR for the per-task list.
 */
export const R2_APP_PROBES: readonly AppProbe[] = [
  {
    id: "libreoffice-calc",
    covers: ["app:libreoffice_calc"],
    start: { route: "launch", command: ["libreoffice", "--calc"] },
    window: { title: " - LibreOffice Calc$" },
    process: "^soffice",
    deadlineS: 120,
  },
  {
    id: "libreoffice-writer",
    covers: ["app:libreoffice_writer"],
    start: { route: "launch", command: ["libreoffice", "--writer"] },
    window: { title: " - LibreOffice Writer$" },
    process: "^soffice",
    deadlineS: 120,
  },
  {
    id: "libreoffice-impress",
    covers: ["app:libreoffice_impress"],
    start: { route: "launch", command: ["libreoffice", "--impress"] },
    window: { title: " - LibreOffice Impress$" },
    process: "^soffice",
    deadlineS: 120,
  },
  {
    id: "open-xlsx",
    covers: ["opens:.xlsx"],
    fixture: LO_CONVERT("xlsx", "myco_apps_calc.csv", "a,b\\n1,2\\n"),
    start: { route: "open_file", path: `${DESKTOP}/myco_apps_calc.xlsx` },
    window: { title: "LibreOffice Calc" },
    process: "^soffice",
    deadlineS: 120,
  },
  {
    id: "open-ods",
    covers: ["opens:.ods"],
    fixture: LO_CONVERT("ods", "myco_apps_sheet.csv", "a,b\\n1,2\\n"),
    start: { route: "open_file", path: `${DESKTOP}/myco_apps_sheet.ods` },
    window: { title: "LibreOffice Calc" },
    process: "^soffice",
    deadlineS: 120,
  },
  {
    id: "open-docx",
    covers: ["opens:.docx"],
    fixture: LO_CONVERT("docx", "myco_apps_writer.txt", "myco apps\\n"),
    start: { route: "open_file", path: `${DESKTOP}/myco_apps_writer.docx` },
    window: { title: "LibreOffice Writer" },
    process: "^soffice",
    deadlineS: 120,
  },
  {
    id: "open-pptx",
    covers: ["opens:.pptx"],
    fixture: PPTX_FIXTURE,
    start: { route: "open_file", path: `${DESKTOP}/myco_apps_impress.pptx` },
    window: { title: "LibreOffice Impress" },
    process: "^soffice",
    deadlineS: 120,
  },
  {
    id: "thunderbird",
    covers: ["app:thunderbird", "program:thunderbird"],
    // d9b7c649, c867c42d and f5c13cdd launch /usr/bin/thunderbird; 415ef462 launches thunderbird.
    start: { route: "launch", command: ["/usr/bin/thunderbird"] },
    window: { cls: "thunderbird|^mail\\." },
    process: "^thunderbird",
    deadlineS: 120,
  },
  {
    id: "vlc",
    covers: ["app:vlc", "program:vlc"],
    fixture:
      `mkdir -p ${DESKTOP} && ffmpeg -loglevel error -y -f lavfi -i testsrc=duration=3:size=320x240:rate=10 ` +
      `-pix_fmt yuv420p ${DESKTOP}/myco_apps_video.mp4 && test -s ${DESKTOP}/myco_apps_video.mp4`,
    // 47f7c0ce: vlc --repeat <file>.
    start: { route: "launch", command: ["vlc", "--repeat", `${DESKTOP}/myco_apps_video.mp4`] },
    // Playing the file: its name in the player's title (not a first-start dialog).
    window: { cls: "vlc", title: "^myco_apps_video\\.mp4 - VLC media player$" },
    process: "^vlc$",
    deadlineS: 120,
  },
  {
    id: "gimp",
    covers: ["app:gimp"],
    start: { route: "launch", command: ["gimp"] },
    // The main window, not the "GIMP Startup" splash.
    window: { cls: "gimp", title: "^GNU Image Manipulation Program$" },
    process: "^gimp",
    deadlineS: 180,
  },
  {
    id: "vs-code",
    covers: ["app:vs_code", "app:vscode", "program:code"],
    fixture: `mkdir -p ${DESKTOP}/myco_apps_code && printf 'x = 1\\n' > ${DESKTOP}/myco_apps_code/main.py`,
    // 98e8e339: code -g <dir>.
    start: { route: "launch", command: ["code", "-g", `${DESKTOP}/myco_apps_code/`] },
    window: { cls: "^code\\.code$", title: "Visual Studio Code" },
    process: "^code$",
    deadlineS: 120,
  },
  {
    id: "gnome-terminal",
    covers: ["app:terminal", "program:gnome-terminal"],
    // 3680a5ee, ee9a3c83, f7dfbef3 (and 2b9493d7 with /home/user/): exactly this execute step.
    start: {
      route: "execute",
      command:
        "export DBUS_SESSION_BUS_ADDRESS='unix:path=/run/user/1000/bus'\n" +
        `gnome-terminal --maximize --working-directory=${DESKTOP}`,
      shell: true,
    },
    window: { cls: "gnome-terminal" },
    process: "^gnome-terminal",
    deadlineS: 120,
  },
  {
    id: "nautilus",
    covers: ["app:os", "program:nautilus"],
    fixture: "mkdir -p /home/user/Documents/myco_apps_files",
    // 415ef462, b5062e3e, f5c13cdd, 5df7b33a: nautilus <dir>.
    start: { route: "launch", command: ["nautilus", "/home/user/Documents/myco_apps_files"] },
    window: { cls: "nautilus", title: "myco_apps_files" },
    process: "^nautilus$",
    deadlineS: 120,
  },
  {
    id: "open-directory",
    // 881deb30 opens a directory: the file manager.
    covers: ["opens:"],
    fixture: "mkdir -p /home/user/Documents/myco_apps_folder",
    start: { route: "open_file", path: "/home/user/Documents/myco_apps_folder" },
    window: { cls: "nautilus" },
    process: "^nautilus$",
    deadlineS: 120,
  },
  {
    id: "shell-tools",
    // The os and terminal tasks' setup steps and postconfigs: unzip, zip, tar, killall, diff.
    covers: ["app:os"],
    start: {
      route: "run",
      command:
        "unzip -v >/dev/null && zip -v >/dev/null && tar --version >/dev/null && " +
        "killall --version >/dev/null 2>&1 && diff --version >/dev/null && bash --version >/dev/null",
    },
    deadlineS: 60,
  },
  {
    id: "open-pdf",
    covers: ["app:pdf", "opens:.pdf"],
    fixture: LO_CONVERT("pdf", "myco_apps_doc.txt", "myco apps\\n"),
    start: { route: "open_file", path: `${DESKTOP}/myco_apps_doc.pdf` },
    window: { cls: "evince|okular|atril|xreader|mupdf|qpdfview" },
    process: "^(evince|okular|atril|xreader|mupdf|qpdfview)",
    deadlineS: 120,
  },
  {
    id: "open-image",
    covers: ["app:image"],
    fixture:
      `mkdir -p ${DESKTOP} && ffmpeg -loglevel error -y -f lavfi -i testsrc=size=320x240 -frames:v 1 ` +
      `${DESKTOP}/myco_apps_image.png && test -s ${DESKTOP}/myco_apps_image.png`,
    // No primary task opens an image in a setup step; the agent opens the receipts itself
    // (8e116af7). eog keeps its file name in a GTK header bar, not in the X title OSWorld's
    // open_file waits for, so this starts the default viewer as a double-click does (xdg-open).
    start: { route: "launch", command: ["xdg-open", `${DESKTOP}/myco_apps_image.png`] },
    window: { cls: "eog|ristretto|gthumb|shotwell|feh|loupe|gpicview" },
    process: "^(eog|ristretto|gthumb|shotwell|feh|loupe|gpicview)",
    deadlineS: 120,
  },
  {
    id: "open-json",
    // 5bc63fb9 opens a .json file: a text editor.
    covers: ["opens:.json"],
    fixture: `mkdir -p ${DESKTOP} && printf '{"myco": 1}\\n' > ${DESKTOP}/myco_apps_data.json`,
    start: { route: "open_file", path: `${DESKTOP}/myco_apps_data.json` },
    window: { cls: "gedit|gnome-text-editor|mousepad|pluma|xed|kate|code" },
    process: "^(gedit|gnome-text-edit|mousepad|pluma|xed|kate|code)",
    deadlineS: 120,
  },
];

type Draft = {
  taskSelection?: {
    tasks?: Array<{
      inPrimarySet?: unknown;
      relatedApps?: unknown;
      setupPrograms?: unknown;
      setupOpens?: unknown;
    }>;
  };
};

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** Every need of the draft's primary set: its tasks' related_apps, setup programs and setup-opened types. */
export function primarySetNeeds(draft: unknown): NeedKey[] {
  const tasks = (draft as Draft | null)?.taskSelection?.tasks;
  const needs = new Set<NeedKey>();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (t?.inPrimarySet !== true) continue;
    for (const a of strings(t.relatedApps)) needs.add(`app:${a}`);
    for (const p of strings(t.setupPrograms)) needs.add(`program:${p}`);
    for (const o of strings(t.setupOpens)) needs.add(`opens:${o}`);
  }
  return [...needs].sort();
}

export type Coverage = { probes: AppProbe[]; uncovered: NeedKey[]; problems: string[] };

/**
 * The probes that answer `needs`, and what fails closed: no needs at all (NO_NEEDS), a need no
 * probe covers (UNCOVERED), a probe that would observe nothing (NO_OBSERVATION).
 */
export function coverage(needs: readonly NeedKey[], probes: readonly AppProbe[]): Coverage {
  const problems: string[] = [];
  if (needs.length === 0) problems.push("NO_NEEDS");
  const uncovered = needs.filter((n) => !probes.some((p) => p.covers.includes(n)));
  for (const n of uncovered) problems.push(`UNCOVERED:${n}`);
  const chosen = probes.filter((p) => p.covers.some((c) => needs.includes(c)));
  if (needs.length > 0 && chosen.length === 0) problems.push("NO_PROBES");
  for (const p of chosen) {
    const observes =
      p.start.route === "run" ||
      (p.window !== undefined && (p.window.cls !== undefined || p.window.title !== undefined));
    if (!observes) problems.push(`NO_OBSERVATION:${p.id}`);
    if ((p.start.route === "launch" || p.start.route === "execute") && !p.process)
      problems.push(`NO_PROCESS_PATTERN:${p.id}`);
    if (!(p.deadlineS > 0)) problems.push(`NO_DEADLINE:${p.id}`);
  }
  return { probes: chosen, uncovered, problems };
}

/** One row of `wmctrl -lpx`: window id, desktop, pid, WM_CLASS, host, title. */
export type WindowRow = { id: string; pid: number; cls: string; title: string };

export function parseWmctrl(text: string): WindowRow[] {
  const rows: WindowRow[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^(0x[0-9a-f]+)\s+-?\d+\s+(\d+)\s+(\S+)\s+\S+\s?(.*)$/i);
    if (m) rows.push({ id: m[1] ?? "", pid: Number(m[2]), cls: m[3] ?? "", title: m[4] ?? "" });
  }
  return rows;
}

/** `ps -eo pid=,comm=` as a pid -> name map. */
export function parsePs(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (m) out.set(Number(m[1]), (m[2] ?? "").trim());
  }
  return out;
}

const basename = (p: string) => p.replace(/\/+$/, "").split("/").pop() ?? "";

/** The window that proves this probe, or null: class and title match, and its process is alive and named as expected. */
export function matchingWindow(
  probe: AppProbe,
  windows: readonly WindowRow[],
  ps: ReadonlyMap<number, string>,
): WindowRow | null {
  const w = probe.window;
  if (!w || (w.cls === undefined && w.title === undefined)) return null;
  const cls = w.cls === undefined ? null : new RegExp(w.cls, "i");
  const title = w.title === undefined ? null : new RegExp(w.title, "i");
  const proc = probe.process ? new RegExp(probe.process) : null;
  const fileName = probe.start.route === "open_file" ? basename(probe.start.path) : null;
  for (const row of windows) {
    if (cls && !cls.test(row.cls)) continue;
    if (title && !title.test(row.title)) continue;
    if (
      fileName !== null &&
      !row.title.includes(fileName) &&
      !row.title.includes(fileName.replace(/\.[^.]+$/, ""))
    )
      continue;
    // The window's own process: alive (in ps), and named as the probe expects. An app that does
    // not set _NET_WM_PID (pid 0) needs a live process of that name instead.
    const name = row.pid > 0 ? ps.get(row.pid) : undefined;
    if (row.pid > 0 && name === undefined) continue;
    if (proc) {
      const ok = row.pid > 0 ? proc.test(name ?? "") : [...ps.values()].some((n) => proc.test(n));
      if (!ok) continue;
    }
    return row;
  }
  return null;
}

/** The controller calls a probe makes; the test binds them to one container's /setup and /execute routes. */
export type DesktopIO = {
  /** POST /setup/launch; resolves to the HTTP status, or null when the request failed or timed out. */
  launch(command: string[] | string, shell: boolean, timeoutMs: number): Promise<number | null>;
  /** POST /setup/execute or /execute; null when the request failed or timed out. */
  execute(
    command: string,
    timeoutMs: number,
  ): Promise<{ status: number; returncode: unknown; output: string; error: string } | null>;
  /** POST /setup/open_file; the HTTP status, or null when the request failed or timed out. */
  openFile(path: string, timeoutMs: number): Promise<number | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
};

export type ProbeResult = {
  id: string;
  ok: boolean;
  /** OK, or why not: FIXTURE_FAILED, START_FAILED, START_TIMEOUT, NO_WINDOW, RUN_FAILED, NO_OBSERVATION. */
  code: string;
  seconds: number;
  window?: WindowRow;
  process?: string;
  detail?: string;
};

const POLL = "wmctrl -lpx; echo ---MYCO-PS---; ps -eo pid=,comm=";

/** Run one probe against a fresh desktop. Never throws for a desktop fault: every failure is a code. */
export async function runProbe(probe: AppProbe, io: DesktopIO): Promise<ProbeResult> {
  const t0 = io.now();
  const done = (code: string, extra: Partial<ProbeResult> = {}): ProbeResult => ({
    id: probe.id,
    ok: code === "OK",
    code,
    seconds: Math.round((io.now() - t0) / 100) / 10,
    ...extra,
  });
  const deadline = t0 + probe.deadlineS * 1000;
  const left = () => Math.max(0, deadline - io.now());

  if (probe.fixture) {
    const r = await io.execute(probe.fixture, 150_000);
    if (r === null || r.status !== 200 || r.returncode !== 0)
      return done("FIXTURE_FAILED", {
        detail: r ? `${r.returncode} ${r.error}`.slice(0, 300) : "no reply",
      });
  }
  const start = probe.start;
  if (start.route === "run") {
    const r = await io.execute(start.command, Math.max(1, left()));
    if (r === null) return done("START_TIMEOUT");
    return r.status === 200 && r.returncode === 0
      ? done("OK")
      : done("RUN_FAILED", { detail: `${r.returncode} ${r.error}`.slice(0, 300) });
  }
  if (!probe.window || (probe.window.cls === undefined && probe.window.title === undefined))
    return done("NO_OBSERVATION");

  if (start.route === "launch") {
    const s = await io.launch(
      start.command,
      start.shell === true,
      Math.min(30_000, Math.max(1, left())),
    );
    if (s === null) return done("START_TIMEOUT");
    if (s !== 200) return done("START_FAILED", { detail: `HTTP ${s}` });
  } else if (start.route === "execute") {
    const r = await io.execute(start.command, Math.min(60_000, Math.max(1, left())));
    if (r === null) return done("START_TIMEOUT");
    if (r.status !== 200 || r.returncode !== 0)
      return done("START_FAILED", { detail: `${r.returncode} ${r.error}`.slice(0, 300) });
  } else {
    // OSWorld's route blocks until a window names the file (or its own 1800 s); the bound is ours.
    const s = await io.openFile(start.path, Math.max(1, left()));
    if (s === null) return done("START_TIMEOUT");
    if (s !== 200) return done("START_FAILED", { detail: `HTTP ${s}` });
  }

  let last = "";
  while (true) {
    const r = await io.execute(POLL, Math.min(30_000, Math.max(1, left())));
    if (r && r.status === 200) {
      const [wm = "", ps = ""] = r.output.split("---MYCO-PS---");
      last = wm.trim();
      const procs = parsePs(ps);
      const row = matchingWindow(probe, parseWmctrl(wm), procs);
      if (row) return done("OK", { window: row, process: procs.get(row.pid) });
    }
    if (io.now() >= deadline) return done("NO_WINDOW", { detail: last.slice(0, 600) });
    await io.sleep(Math.min(1000, Math.max(0, left())));
  }
}
