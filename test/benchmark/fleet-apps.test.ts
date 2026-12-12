/**
 * #1315: the R2 fleet app launch check (test/benchmark/fleet-apps-check.ts) against fakes. MOCK,
 * plumbing only: no docker, no image. osworld-fleet-apps.test.ts runs the same probes against the
 * built image.
 *
 * Claims proved:
 *  - the needs are read from the draft's primary set (related_apps, setup programs, setup-opened
 *    types), and every one of them has a probe;
 *  - it fails closed: an empty need list, a need with no probe, a probe that observes nothing, an
 *    app that is missing (the controller's launch errors), a launch that hangs (the request never
 *    answers within the bound), a window that never appears, a window whose process is dead or
 *    is another program, and an opened file whose window does not name it;
 *  - it passes on the window and live process of the right app, whatever its install path.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AppProbe,
  coverage,
  type DesktopIO,
  matchingWindow,
  parsePs,
  parseWmctrl,
  primarySetNeeds,
  R2_APP_PROBES,
  runProbe,
} from "./fleet-apps-check.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const DRAFT = JSON.parse(
  readFileSync(join(ROOT, "docs/benchmark/upstream/r2-public-prereg-draft-v1.json"), "utf8"),
);
const probe = (id: string): AppProbe => {
  const p = R2_APP_PROBES.find((x) => x.id === id);
  if (!p) throw new Error(id);
  return p;
};

type Fake = {
  launch?: number | null | "hang";
  open?: number | null | "hang";
  startExec?: { returncode: number } | null;
  fixture?: { returncode: number } | null;
  /** The poll output per call (last one repeats). */
  polls?: string[];
  /** A run probe's steps and check: the reply to each non-poll execute, in order (overrides fixture/startExec). */
  exec?: (command: string[] | string, shell: boolean | undefined) => ExecReply | null | "hang";
};
type ExecReply = { status: number; returncode: unknown; output: string; error: string };

/** A desktop on a fake clock: a "hang" consumes the whole request timeout, then answers null. */
const fakeDesktop = (f: Fake) => {
  let t = 0;
  let polls = 0;
  const calls: string[] = [];
  const io: DesktopIO = {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    launch: async (command, _shell, timeoutMs) => {
      calls.push(`launch ${JSON.stringify(command)}`);
      if (f.launch === "hang") {
        t += timeoutMs;
        return null;
      }
      return f.launch === undefined ? 200 : f.launch;
    },
    openFile: async (path, timeoutMs) => {
      calls.push(`open ${path}`);
      if (f.open === "hang") {
        t += timeoutMs;
        return null;
      }
      return f.open === undefined ? 200 : f.open;
    },
    execute: async (command, timeoutMs, shell) => {
      if (typeof command === "string" && command.startsWith("wmctrl -lpx")) {
        const out = f.polls ?? [""];
        const o = out[Math.min(polls, out.length - 1)] ?? "";
        polls += 1;
        return { status: 200, returncode: 0, output: o, error: "" };
      }
      if (f.exec) {
        calls.push(`execute ${shell === false ? "argv" : "shell"} ${JSON.stringify(command)}`);
        const r = f.exec(command, shell);
        if (r === "hang") {
          t += timeoutMs;
          return null;
        }
        return r;
      }
      const isFixture = calls.length === 0;
      calls.push(`execute ${String(command).split("\n")[0]}`);
      const r = isFixture ? f.fixture : f.startExec;
      if (r === null) return null;
      return { status: 200, returncode: r?.returncode ?? 0, output: "", error: "" };
    },
  };
  return { io, calls, polls: () => polls, elapsed: () => t };
};

const poll = (windows: string, ps: string) => `${windows}\n---MYCO-PS---\n${ps}`;
const TB_WINDOW = "0x01600003  0 4242   Mail.thunderbird      a1b2c3 Mozilla Thunderbird";
const TB_PS = "    1 sh\n 4242 thunderbird\n";

describe("needs: read from the draft's primary set, every one covered", () => {
  it("the primary set needs the R1 apps and the new ones, and every need has a probe", () => {
    const needs = primarySetNeeds(DRAFT);
    for (const n of [
      "app:libreoffice_calc",
      "app:libreoffice_writer",
      "app:libreoffice_impress",
      "app:thunderbird",
      "app:vlc",
      "app:gimp",
      "app:vs_code",
      "app:vscode",
      "app:terminal",
      "app:os",
      "app:pdf",
      "app:image",
      "program:code",
      "program:gnome-terminal",
      "program:nautilus",
      "program:thunderbird",
      "program:vlc",
      "opens:.json",
      "opens:.pdf",
      "opens:",
    ])
      expect(needs, n).toContain(n);
    // Only the primary set: chrome is in excluded candidates' related_apps, never in the set.
    expect(needs).not.toContain("app:chrome");
    const c = coverage(needs, R2_APP_PROBES);
    expect(c.problems).toEqual([]);
    expect(c.uncovered).toEqual([]);
  });

  it("fails closed: no tasks, no primary tasks, or no needs at all is NO_NEEDS", () => {
    for (const draft of [
      {},
      null,
      { taskSelection: { tasks: [] } },
      { taskSelection: { tasks: [{ inPrimarySet: false, relatedApps: ["vlc"] }] } },
    ]) {
      const needs = primarySetNeeds(draft);
      expect(needs).toEqual([]);
      expect(coverage(needs, R2_APP_PROBES).problems).toContain("NO_NEEDS");
    }
  });

  it("fails closed: a need no probe covers, and a probe list that is empty", () => {
    expect(coverage(["app:chrome"], R2_APP_PROBES).problems).toEqual([
      "UNCOVERED:app:chrome",
      "NO_PROBES",
    ]);
    // Removing the two vlc probes leaves app:vlc and program:vlc uncovered.
    const without = R2_APP_PROBES.filter((p) => p.id !== "vlc" && p.id !== "vlc-shell");
    expect(coverage(primarySetNeeds(DRAFT), without).uncovered).toEqual(["app:vlc", "program:vlc"]);
    expect(coverage(["app:vlc"], []).problems).toEqual(["UNCOVERED:app:vlc", "NO_PROBES"]);
  });

  it("fails closed: a probe that observes nothing, has no process pattern or no bound", () => {
    const blind: AppProbe = { ...probe("vlc"), window: {} };
    expect(coverage(["app:vlc"], [blind]).problems).toContain("NO_OBSERVATION:vlc");
    const noProc: AppProbe = { ...probe("vlc"), process: undefined };
    expect(coverage(["app:vlc"], [noProc]).problems).toContain("NO_PROCESS_PATTERN:vlc");
    const noBound: AppProbe = { ...probe("vlc"), deadlineS: 0 };
    expect(coverage(["app:vlc"], [noBound]).problems).toContain("NO_DEADLINE:vlc");
  });
});

describe("judge: the right app's window with a live process", () => {
  it("parses wmctrl -lpx and ps", () => {
    expect(parseWmctrl(`${TB_WINDOW}\n0x00a00001 -1 0 N/A a1b2c3 Desktop\nnoise`)).toEqual([
      { id: "0x01600003", pid: 4242, cls: "Mail.thunderbird", title: "Mozilla Thunderbird" },
      { id: "0x00a00001", pid: 0, cls: "N/A", title: "Desktop" },
    ]);
    expect(parsePs(TB_PS).get(4242)).toBe("thunderbird");
  });

  it("matches class and live process, refuses a dead process or another program's window", () => {
    const tb = probe("thunderbird");
    const rows = parseWmctrl(TB_WINDOW);
    expect(matchingWindow(tb, rows, parsePs(TB_PS))?.pid).toBe(4242);
    expect(matchingWindow(tb, rows, parsePs("    1 sh\n"))).toBeNull();
    expect(matchingWindow(tb, rows, parsePs(" 4242 python3\n"))).toBeNull();
    const vlcRow = parseWmctrl(
      "0x01800004  0 77 vlc.vlc  h myco_apps_video.mp4 - VLC media player",
    );
    expect(matchingWindow(tb, vlcRow, parsePs("   77 vlc\n"))).toBeNull();
    expect(matchingWindow(probe("vlc"), vlcRow, parsePs("   77 vlc\n"))?.pid).toBe(77);
  });

  it("a first-start dialog or splash is not the app's window", () => {
    // VLC's privacy dialog (the file is not playing) and GIMP's splash (not yet usable).
    const dialog = parseWmctrl("0x05 0 94 vlc.vlc h Privacy and Network Access Policy");
    expect(matchingWindow(probe("vlc"), dialog, parsePs(" 94 vlc\n"))).toBeNull();
    const splash = parseWmctrl("0x06 0 75 gimp.Gimp h GIMP Startup");
    expect(matchingWindow(probe("gimp"), splash, parsePs(" 75 gimp-2.10\n"))).toBeNull();
    const main = parseWmctrl("0x07 0 75 gimp.Gimp h GNU Image Manipulation Program");
    expect(matchingWindow(probe("gimp"), main, parsePs(" 75 gimp-2.10\n"))).not.toBeNull();
  });

  it("an opened file's window must name the file, as OSWorld's open_file waits for", () => {
    const pdf = probe("open-pdf");
    const ps = parsePs(" 9 evince\n");
    expect(
      matchingWindow(pdf, parseWmctrl("0x02 0 9 evince.Evince h myco_apps_doc.pdf"), ps),
    ).not.toBeNull();
    expect(
      matchingWindow(pdf, parseWmctrl("0x02 0 9 evince.Evince h Document Viewer"), ps),
    ).toBeNull();
  });

  it("an app without _NET_WM_PID needs a live process of its name", () => {
    const row = parseWmctrl("0x03 0 0 vlc.vlc h myco_apps_video.mp4 - VLC media player");
    expect(matchingWindow(probe("vlc"), row, parsePs(" 5 vlc\n"))).not.toBeNull();
    expect(matchingWindow(probe("vlc"), row, parsePs(" 5 sh\n"))).toBeNull();
  });

  it("another install method passes: the check reads the window and process, not the path", () => {
    // e.g. a thunderbird from another package whose binary lives elsewhere: same class and name.
    const rows = parseWmctrl("0x04 0 31 thunderbird.Thunderbird h Mozilla Thunderbird");
    expect(
      matchingWindow(probe("thunderbird"), rows, parsePs(" 31 thunderbird-bin\n")),
    ).not.toBeNull();
  });
});

describe("runProbe: every failure is a code, within the bound", () => {
  it("OK: launched, then the window and its live process appear on a later poll", async () => {
    const d = fakeDesktop({ polls: ["\n---MYCO-PS---\n", poll(TB_WINDOW, TB_PS)] });
    const r = await runProbe(probe("thunderbird"), d.io);
    expect(r).toMatchObject({ id: "thunderbird", ok: true, code: "OK", process: "thunderbird" });
    expect(d.calls).toEqual(['launch ["/usr/bin/thunderbird"]']);
  });

  it("missing app: the controller's launch errors (Popen raises) -> START_FAILED", async () => {
    const d = fakeDesktop({ launch: 500 });
    expect((await runProbe(probe("gimp"), d.io)).code).toBe("START_FAILED");
  });

  it("missing app: launch answers but no window ever appears -> NO_WINDOW at the bound, not before", async () => {
    const d = fakeDesktop({ polls: [poll("", "    1 sh\n")] });
    const p = probe("gimp");
    const r = await runProbe(p, d.io);
    expect(r.code).toBe("NO_WINDOW");
    expect(r.ok).toBe(false);
    expect(d.elapsed()).toBeGreaterThanOrEqual(p.deadlineS * 1000);
    expect(d.elapsed()).toBeLessThan((p.deadlineS + 2) * 1000);
  });

  it("hung launch: open_file never answers -> START_TIMEOUT within the bound", async () => {
    const d = fakeDesktop({ open: "hang", fixture: { returncode: 0 } });
    const p = probe("open-pdf");
    const r = await runProbe(p, d.io);
    expect(r.code).toBe("START_TIMEOUT");
    expect(d.elapsed()).toBeLessThanOrEqual(p.deadlineS * 1000);
    const l = fakeDesktop({ launch: "hang" });
    expect((await runProbe(probe("vlc"), l.io)).code).toBe("START_TIMEOUT");
    const t = fakeDesktop({ launch: "hang" });
    expect((await runProbe(probe("thunderbird"), t.io)).code).toBe("START_TIMEOUT");
  });

  it("open_file answering non-200 -> START_FAILED; a failing fixture -> FIXTURE_FAILED", async () => {
    expect((await runProbe(probe("open-json"), fakeDesktop({ open: 404 }).io)).code).toBe(
      "START_FAILED",
    );
    expect(
      (await runProbe(probe("open-json"), fakeDesktop({ fixture: { returncode: 1 } }).io)).code,
    ).toBe("FIXTURE_FAILED");
    expect((await runProbe(probe("open-json"), fakeDesktop({ fixture: null }).io)).code).toBe(
      "FIXTURE_FAILED",
    );
  });

  it("terminal: the execute step failing (HTTP 200, returncode 1) -> START_FAILED", async () => {
    // The terminal probe has no fixture, so its first execute is the start.
    const term = fakeDesktop({ fixture: { returncode: 1 } });
    expect((await runProbe(probe("gnome-terminal"), term.io)).code).toBe("START_FAILED");
  });

  it("a probe that observes nothing never passes", async () => {
    const blind: AppProbe = { ...probe("thunderbird"), window: undefined };
    const d = fakeDesktop({ polls: [poll(TB_WINDOW, TB_PS)] });
    expect((await runProbe(blind, d.io)).code).toBe("NO_OBSERVATION");
  });
});

/** Replies as a desktop whose tools all work: every step 0, and the check prints `checkOutput`. */
const runDesktop = (
  checkOutput: string,
  step: (cmd: string[] | string) => ExecReply | null | "hang" = () => ok(""),
) =>
  fakeDesktop({
    exec: (cmd, shell) => {
      if (shell === false) return step(cmd);
      if (R2_APP_PROBES.some((x) => x.fixture === cmd)) return ok("");
      if (R2_APP_PROBES.some((x) => x.start.route === "run" && x.start.check === cmd))
        return ok(checkOutput);
      return step(cmd);
    },
  });
const ok = (output: string): ExecReply => ({ status: 200, returncode: 0, output, error: "" });
const XZ_STEP = ["tar", "-xJvf", "/tmp/myco_sh/.projects.tar.xz", "-C", "/tmp/myco_sh/Projects"];
/** What each shell probe's check prints on a desktop where every step did its work. */
const GOOD: Record<string, string> = {
  "shell-tar-xz": "xz-a\nxz-b\nxz-a\nxz-b\n",
  "shell-tar-gz": "o1:gz-a gz-b \no2:gz-a gz-b \no3:gz-a gz-b \no4:gz-a gz-b \nremoved\n",
  "shell-zip": "z1:zip-a zip-b \nz2:zip-a zip-b \nDesktop:zip-a zip-b \nz4:zip-a zip-b \nremoved\n",
  "shell-os-steps": "3\n1\nkilled\n",
  "shell-pyautogui": "(960, 540)\n",
  "shell-lo-convert": "a,b\n1,2\n",
};

describe("run probes: the setup steps' own command forms, fail closed on any non-zero returncode (#1316 B1)", () => {
  const shellProbes = R2_APP_PROBES.filter((p) => p.start.route === "run");

  it("every shell probe is listed here, sends argv steps unshelled, and passes on its good output", async () => {
    expect(shellProbes.map((p) => p.id).sort()).toEqual(Object.keys(GOOD).sort());
    for (const p of shellProbes) {
      const d = runDesktop(GOOD[p.id] ?? "");
      expect((await runProbe(p, d.io)).code, p.id).toBe("OK");
      if (p.start.route !== "run") continue;
      for (const s of p.start.steps)
        expect(typeof s.command === "string", `${p.id} ${s.task}`).toBe(s.shell);
    }
  });

  it("415ef462's step is sent exactly as the task sends it: tar -xJvf, argv, shell false", async () => {
    const d = runDesktop(GOOD["shell-tar-xz"] ?? "");
    expect((await runProbe(probe("shell-tar-xz"), d.io)).code).toBe("OK");
    expect(d.calls).toContain(`execute argv ${JSON.stringify(XZ_STEP)}`);
  });

  it("B1: HTTP 200 with returncode 2 (tar: xz: Cannot exec) -> RUN_FAILED, and the check never runs", async () => {
    const d = runDesktop(GOOD["shell-tar-xz"] ?? "", (cmd) =>
      JSON.stringify(cmd) === JSON.stringify(XZ_STEP)
        ? {
            status: 200,
            returncode: 2,
            output: "",
            error: "tar (child): xz: Cannot exec: No such file or directory",
          }
        : ok(""),
    );
    const r = await runProbe(probe("shell-tar-xz"), d.io);
    expect(r.code).toBe("RUN_FAILED");
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("415ef462");
    expect(r.detail).toContain("rc 2");
    expect(d.calls.some((c) => c.includes("cat "))).toBe(false);
  });

  it("any step not answering 200 with returncode 0 fails: 1, 127, missing, null, a string, HTTP 500", async () => {
    for (const bad of [
      { status: 200, returncode: 1 },
      { status: 200, returncode: 127 },
      { status: 200, returncode: undefined },
      { status: 200, returncode: null },
      { status: 200, returncode: "0" },
      { status: 500, returncode: undefined },
    ]) {
      for (const p of shellProbes) {
        const d = runDesktop(GOOD[p.id] ?? "", () => ({ ...bad, output: "", error: "" }));
        const r = await runProbe(p, d.io);
        expect(r.code, `${p.id} ${JSON.stringify(bad)}`).toBe("RUN_FAILED");
      }
    }
  });

  it("the files are what is checked: right returncodes but wrong or missing content -> WRONG_OUTPUT", async () => {
    for (const p of shellProbes) {
      for (const out of ["", "xz-a\n", "o1: \no2: \no3: \no4: \n", "3\n1\nalive\n", "(0, 0)\n"]) {
        const r = await runProbe(p, runDesktop(out).io);
        expect(r.code, `${p.id} ${JSON.stringify(out)}`).toBe("WRONG_OUTPUT");
      }
    }
  });

  it("the check failing, a step hanging and an empty run probe fail closed", async () => {
    const p = probe("shell-zip");
    const checkFails = fakeDesktop({
      exec: (cmd, shell) =>
        p.start.route === "run" && cmd === p.start.check && shell !== false
          ? {
              status: 200,
              returncode: 1,
              output: GOOD["shell-zip"] ?? "",
              error: "cat: No such file",
            }
          : ok(""),
    });
    expect((await runProbe(p, checkFails.io)).code).toBe("RUN_FAILED");
    const hang = runDesktop(GOOD["shell-tar-xz"] ?? "", () => "hang");
    const r = await runProbe(probe("shell-tar-xz"), hang.io);
    expect(r.code).toBe("START_TIMEOUT");
    expect(hang.elapsed()).toBeLessThanOrEqual(probe("shell-tar-xz").deadlineS * 1000);
    if (p.start.route !== "run") throw new Error("run");
    for (const empty of [
      { ...p.start, steps: [] },
      { ...p.start, check: "" },
      { ...p.start, expect: "" },
    ]) {
      const e: AppProbe = { ...p, start: empty };
      expect(coverage(["app:os"], [e]).problems).toContain(`NO_OBSERVATION:${p.id}`);
      expect((await runProbe(e, runDesktop("anything").io)).code).toBe("NO_OBSERVATION");
    }
  });
});

describe("judge without a process pattern (round-1 note N1)", () => {
  it("a window whose _NET_WM_PID is dead is refused even when the probe names no process", () => {
    const p: AppProbe = { ...probe("open-json"), process: undefined };
    const row = parseWmctrl("0x08 0 9 gedit.Gedit h myco_apps_data.json (~/Desktop) - gedit");
    expect(matchingWindow(p, row, parsePs(" 9 gedit\n"))).not.toBeNull();
    expect(matchingWindow(p, row, parsePs(" 1 sh\n"))).toBeNull();
  });
});
