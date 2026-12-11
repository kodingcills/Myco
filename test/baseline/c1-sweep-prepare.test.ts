/**
 * #1224 slice 5b-2: the C1 sweep's `prepare()` moved out of `scripts/c1-sweep.ts`
 * (`scripts/c1-sweep-prepare.ts`, guest steps in `src/baseline/c1-guest.ts`), and its behaviour
 * did not change. The C1 arm's measurements depend on it.
 *
 * The factory is driven with fakes for every process, wait, clock, tunnel, agent call,
 * converter, judge, reap and driver probe, all recording into one ordered log. Each expected
 * log below is the sequence the inline `prepare()` on main (before this slice) made, read off
 * its source step by step: the same programs, argv, options, retry counts, waits, log lines,
 * and the same order. A changed command, a dropped retry, a reordered step or a changed log
 * line fails here.
 *
 * Nothing is spawned: the shell is a fake, and test/setup/no-ssh.ts would fail this file if
 * any `ssh` or `vssh` child were started.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { MATCH_DIAGNOSTIC } from "../../scripts/c1-driver-preflight.ts";
import {
  type C1SweepDeps,
  createC1SweepPrepare,
  type SweepTarget,
} from "../../scripts/c1-sweep-prepare.ts";
import { RESET_SNAPSHOT } from "../../src/baseline/c1-trial.ts";
import manifest from "../../src/baseline/sweep-v3.json" with { type: "json" };
import { generateFixture } from "../../src/tasks/fixture.ts";
import { groundTruth } from "../../src/tasks/intent.ts";

const HOME = "/home/operator";
const VSSH = `${HOME}/VMs/myco-win11/scripts/vssh`;
const SSH_CONFIG = `${HOME}/VMs/myco-win11/ssh_config`;
const TOKEN = "sweep-token-0123456789abcdef-not-real";
const XLSX = "C:\\myco\\runs\\3\\run-nonce\\fixture.xlsx";
const RUN_DIR = "C:\\myco\\runs\\3\\run-nonce";
const PROFILE_DIR = "C:\\myco\\runs\\3\\profiles\\profile-nonce";
const TARGET = manifest.rows[3] as SweepTarget;
const SEED = TARGET.params.fixtureSeed;
const CELL = groundTruth(TARGET.params).cellRef;
const CSV_SHA = createHash("sha256")
  .update(Buffer.from(generateFixture(SEED).csv, "utf8"))
  .digest("hex");

const STATUS = "C:\\myco\\bin\\cua-driver.exe status";
const AGENT =
  "& powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\\myco\\bin\\run-interactive.ps1' -Exe 'C:\\Program Files\\LibreOffice\\program\\python.exe' -ArgList '-m myco_agent --host 127.0.0.1 --port 8765 --token-file C:\\ProgramData\\Myco\\agent.token --backend windows' -Name 'myco-agent' -WorkDir 'C:\\Program Files\\Myco\\agent'";
const TOKEN_READ = "Get-Content C:\\ProgramData\\Myco\\agent.token";
const LIST = "C:\\myco\\bin\\cua-driver.exe call list_windows '{}'";
const GUEST = { encoding: "utf8", timeout: 150_000 };
const LIST_OPTS = { input: "", encoding: "utf8", timeout: 150_000 };
const SOFFICE = [
  "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
  "--accept=socket,host=127.0.0.1,port=2002;urp;",
  "--norestore",
  "--nologo",
  XLSX,
];
const CALC_WINDOWS = JSON.stringify({
  windows: [
    { app_name: "explorer.exe", title: "Desktop", pid: 10, window_id: 1 },
    { app_name: "soffice.bin", title: "fixture.xlsx - LibreOffice Calc", pid: 4242, window_id: 77 },
  ],
});
const NO_CALC = JSON.stringify({
  windows: [{ app_name: "explorer.exe", title: "Desktop", pid: 10, window_id: 1 }],
});

type Answer = string | Error;

interface Script {
  /** Answers per guest command, in call order; the last one repeats. */
  status?: Answer[];
  token?: Answer[];
  list?: Answer[];
  pmset?: Answer;
  pgrep?: Answer;
  /** ping answers in order; the last one repeats. */
  ping?: (Error | { backend: string })[];
  uno?: (Error | "ok")[];
  /** How far `now` moves per read. */
  nowStep?: number;
  xlsx?: string | null;
  cleanupThrows?: boolean;
}

function next<T>(queue: T[]): T {
  return (queue.length > 1 ? queue.shift() : queue[0]) as T;
}

function fakes(script: Script = {}) {
  const log: unknown[][] = [];
  const status = [
    ...(script.status ?? [new Error("vssh: timed out"), "Cua Driver daemon is running\n"]),
  ];
  const token = [...(script.token ?? ["  \r\n", `${TOKEN}\r\n`])];
  const list = [...(script.list ?? [NO_CALC, CALC_WINDOWS])];
  const ping = [...(script.ping ?? [new Error("refused"), { backend: "windows" }])];
  const uno = [...(script.uno ?? [new Error("no socket"), "ok"])];
  let clock = 1000;
  let now = 50_000;
  const answer = (a: Answer) => {
    if (a instanceof Error) throw a;
    return a;
  };
  const kills: number[] = [];
  const client = {
    async ping() {
      log.push(["ping"]);
      const a = next(ping);
      if (a instanceof Error) throw a;
      return a;
    },
    async launch(argv: string[]) {
      log.push(["launch", argv]);
    },
    async unoEval(params: unknown) {
      log.push(["unoEval", params]);
      const a = next(uno);
      if (a instanceof Error) throw a;
      return "value";
    },
  };
  const tunnel = {
    async start() {
      log.push(["tunnel.start"]);
    },
    async stop() {
      log.push(["tunnel.stop"]);
    },
  };
  let documentState: (() => Promise<string>) | undefined;
  const deps: C1SweepDeps = {
    shell: {
      execFileSync(...args: unknown[]) {
        log.push(["execFileSync", ...args]);
        const [file, argv] = args as [string, string[]];
        if (file === "pmset")
          return Buffer.from(answer(script.pmset ?? "Now drawing from 'AC Power'"));
        if (file === "pgrep") return Buffer.from(answer(script.pgrep ?? "321\n"));
        if (file === "bash") return Buffer.from("");
        if (file !== VSSH) throw new Error(`unexpected program ${file}`);
        const command = argv[0];
        if (command === STATUS) return answer(next(status));
        if (command === AGENT) return Buffer.from("");
        if (command === TOKEN_READ) return answer(next(token));
        if (command === LIST) return answer(next(list));
        throw new Error(`unexpected guest command ${command}`);
      },
      spawn(...args: unknown[]) {
        log.push(["spawn", ...args]);
        return {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          kill: () => {
            kills.push(1);
            log.push(["kill"]);
            return true;
          },
        } as never;
      },
      async sleep(ms: number) {
        log.push(["sleep", ms]);
      },
      log: (...args: unknown[]) => log.push(["log", ...args]),
      logError: (...args: unknown[]) => log.push(["logError", ...args]),
    },
    homedir: () => HOME,
    loadavg: () => {
      log.push(["loadavg"]);
      return [0.75, 0.5, 0.25];
    },
    clock: () => {
      log.push(["clock"]);
      const t = clock;
      clock += 2500.4;
      return t;
    },
    now: () => {
      log.push(["now"]);
      const t = now;
      now += script.nowStep ?? 1000;
      return t;
    },
    newTunnel: () => {
      log.push(["newTunnel"]);
      return tunnel as never;
    },
    overTunnel: (t, config) => {
      log.push(["overTunnel", t === tunnel, { ...config }]);
      return client as never;
    },
    newConverter: (options) => {
      log.push([
        "newConverter",
        options.client === (client as never),
        options.guestDir,
        options.timeoutMs,
      ]);
      const xlsx = script.xlsx === undefined ? XLSX : script.xlsx;
      return {
        async convert(csv: Buffer) {
          log.push(["convert", createHash("sha256").update(csv).digest("hex")]);
        },
        get lastXlsxPath() {
          return xlsx;
        },
        lastRunDir: RUN_DIR,
        lastProfileDir: PROFILE_DIR,
      };
    },
    judge: (options) => {
      log.push([
        "judge",
        options.client === (client as never),
        options.socket,
        options.xlsxPath,
        options.params,
      ]);
      documentState = options.documentState as () => Promise<string>;
      return { judge: async () => ({}) as never, audit: async () => true };
    },
    cleanup: async (options) => {
      log.push([
        "cleanup",
        options.client === (client as never),
        options.runRoot,
        options.runDirName,
        options.profileDirName,
      ]);
      if (script.cleanupThrows) throw new Error("agent gone");
      return { killed: [4242], removed: ["run-nonce"], residue: [], errors: [] };
    },
    probeDriver: ((pid: number, pipeReachable: boolean) => {
      log.push(["probeDriver", pid, pipeReachable]);
      return {
        driver: {
          hostVersion: "0.56.4",
          guestVersion: "0.56.4",
          pipeReachable,
          sessionIdentityMatches: true,
        },
        diagnostic: MATCH_DIAGNOSTIC,
      };
    }) as never,
  };
  return { deps, log, kills, documentState: () => documentState };
}

const L = (text: string, ...rest: unknown[]) => ["log", text, ...rest];
const vssh = (command: string, options: object = GUEST) => [
  "execFileSync",
  VSSH,
  [command],
  options,
];

/** Steps 1-2 of main's prepare(): power, load, reset. */
const HEAD = [
  L(`\n--- Preparing Trial 3 (fixtureSeed: ${SEED}) ---`),
  ["execFileSync", "pmset", ["-g", "batt"]],
  ["execFileSync", "pgrep", ["caffeinate"]],
  ["loadavg"],
  L(`[3] Resetting VM to ${RESET_SNAPSHOT}...`),
  ["clock"],
  ["execFileSync", "bash", ["scripts/reset-trial-vm.sh", RESET_SNAPSHOT], { stdio: "inherit" }],
  ["clock"],
  L("[3] Reset complete in 2500ms"),
];

/** Steps 3-5: driver status, agent start, token, tunnel, ping. */
const AGENT_UP = [
  ["sleep", 2000],
  vssh(STATUS),
  ["sleep", 2000],
  vssh(STATUS),
  L("[3] Cua driver pipe reachable: true"),
  L("[3] Starting myco-agent in Session 1..."),
  vssh(AGENT, { stdio: "ignore", timeout: 150_000 }),
  ["sleep", 1000],
  vssh(TOKEN_READ),
  ["sleep", 1000],
  vssh(TOKEN_READ),
];

const TUNNEL = [
  L("[3] Opening SSH tunnel for myco-agent..."),
  ["newTunnel"],
  ["tunnel.start"],
  ["overTunnel", true, { token: TOKEN }],
  ["ping"],
  ["sleep", 1000],
  ["ping"],
  L("[3] myco-agent ping verified:", "windows"),
];

/** Steps 6-9: convert, launch Calc, find its window, UNO readiness. */
const CALC_UP = [
  L(`[3] Converting fixture for seed: ${SEED}...`),
  ["newConverter", true, "C:\\myco\\runs\\3", 90_000],
  ["convert", CSV_SHA],
  L(`[3] Fixture converted: ${XLSX}`),
  L("[3] Launching Calc on fixture with UNO accept socket 2002..."),
  ["launch", SOFFICE],
  L("[3] Finding Calc window in Cua..."),
  ["sleep", 1000],
  vssh(LIST, LIST_OPTS),
  ["sleep", 1000],
  vssh(LIST, LIST_OPTS),
  L("[3] Found Calc window: pid=4242, window_id=77"),
  L("[3] Polling UNO socket readiness..."),
  ["now"],
  ["now"],
  ["unoEval", { call: "get_string", cell: CELL, socket: "2002" }],
  ["sleep", 500],
  ["now"],
  ["unoEval", { call: "get_string", cell: CELL, socket: "2002" }],
  L(`[3] UNO socket ready (initial ${CELL} readable)`),
];

/** Step 10: judge and driver probe. */
const WIRED = [
  ["judge", true, "2002", XLSX, TARGET.params],
  ["probeDriver", 4242, true],
  L(`C1 driver preflight: ${MATCH_DIAGNOSTIC}`),
];

const REAP = [
  ["cleanup", true, "C:\\myco\\runs\\3", "run-nonce", "profile-nonce"],
  L('[3] Reaped after failed prepare: killed=[4242] removed=["run-nonce"] residue=[]'),
];

describe("the sweep's prepare() is unchanged by the move (#1224 slice 5b-2)", () => {
  it("a prepare that succeeds: every step, command, wait and log line in main's order", async () => {
    const f = fakes();
    const sweep = createC1SweepPrepare(f.deps);
    const prepared = await sweep.prepare(structuredClone(TARGET), RESET_SNAPSHOT);
    expect(f.log).toEqual([...HEAD, ...AGENT_UP, ...TUNNEL, ...CALC_UP, ...WIRED]);
    expect(prepared).toMatchObject({
      driver: {
        hostVersion: "0.56.4",
        guestVersion: "0.56.4",
        pipeReachable: true,
        sessionIdentityMatches: true,
      },
      resetMs: 2500,
      acPower: true,
      caffeinate: true,
      loadAvg1: 0.75,
      window: { pid: 4242, window_id: 77 },
    });
    // `match` is not a cause: success records no diagnostic.
    expect(prepared.driver).not.toHaveProperty("diagnostic");
    expect(Object.keys(prepared).sort()).toEqual(
      [
        "acPower",
        "audit",
        "caffeinate",
        "closeTransport",
        "connect",
        "driver",
        "judge",
        "loadAvg1",
        "resetMs",
        "window",
      ].sort(),
    );

    // The Cua MCP channel: one `ssh` child with main's argv, killed once on close.
    f.log.length = 0;
    await prepared.connect();
    expect(f.log).toEqual([
      [
        "spawn",
        "ssh",
        [
          "-F",
          SSH_CONFIG,
          "-o",
          "LogLevel=ERROR",
          "myco-win11",
          "C:\\myco\\bin\\cua-driver.exe mcp --socket \\\\.\\pipe\\cua-driver",
        ],
      ],
    ]);
    await prepared.closeTransport();
    await prepared.closeTransport();
    expect(f.kills).toEqual([1]);
  });

  it("the judge's documentState: open, dialog, closed or unavailable from one list_windows call each", async () => {
    const f = fakes({
      list: [
        NO_CALC,
        CALC_WINDOWS,
        CALC_WINDOWS,
        JSON.stringify({
          windows: [
            { app_name: "soffice.bin", title: "Calc", pid: 4242, window_id: 77 },
            {
              app_name: "soffice.bin",
              title: "Keep current format? Save",
              pid: 4242,
              window_id: 78,
            },
          ],
        }),
        NO_CALC,
        new Error("vssh died"),
        "not json",
      ],
    });
    await createC1SweepPrepare(f.deps).prepare(structuredClone(TARGET), RESET_SNAPSHOT);
    const state = f.documentState();
    if (state === undefined) throw new Error("no documentState");
    f.log.length = 0;
    expect(await state()).toBe("open");
    expect(await state()).toBe("dialog");
    expect(await state()).toBe("closed");
    expect(await state()).toBe("unavailable");
    expect(await state()).toBe("unavailable");
    expect(f.log).toEqual(Array.from({ length: 5 }, () => vssh(LIST, LIST_OPTS)));
  });

  // #1286 round 1, B2: which window the arm acts on (`looksLikeCalc`) and what the judge's
  // `documentState` reports, one clause per row, so a change to either predicate fails here.
  const ONE = (windows: object[]) => JSON.stringify({ windows });
  const DESKTOP = { app_name: "explorer.exe", title: "Desktop", pid: 10, window_id: 1 };

  it.each([
    [
      "only by its title ('Calc' in the title, no soffice or calc in the app name)",
      { app_name: "office-host.exe", title: "Book1 - LibreOffice Calc", pid: 5151, window_id: 81 },
    ],
    [
      "only by 'calc' in its app name (no soffice, no calc in the title)",
      { app_name: "SCALC.EXE", title: "Book1", pid: 5252, window_id: 82 },
    ],
    [
      "by 'soffice' in its app name (no calc anywhere)",
      { app_name: "SOFFICE.BIN", title: "Book1", pid: 5353, window_id: 83 },
    ],
  ])("the Calc window is found %s", async (_name, calc) => {
    const f = fakes({ list: [ONE([DESKTOP, calc])] });
    const prepared = await createC1SweepPrepare(f.deps).prepare(
      structuredClone(TARGET),
      RESET_SNAPSHOT,
    );
    expect(prepared.window).toEqual({ pid: calc.pid, window_id: calc.window_id });
  });

  it("no window that looks like Calc (an app named 'scale', a title naming another program) is not taken", async () => {
    const f = fakes({
      list: [
        ONE([
          DESKTOP,
          { app_name: "scale.exe", title: "Notepad", pid: 5454, window_id: 84 },
          { app_name: "notepad.exe", title: "notes.txt - Notepad", pid: 5555, window_id: 85 },
        ]),
      ],
    });
    await expect(
      createC1SweepPrepare(f.deps).prepare(structuredClone(TARGET), RESET_SNAPSHOT),
    ).rejects.toThrow("Calc window not found after launch");
  });

  it.each([
    [
      "open: a window matched only by its title",
      [DESKTOP, { app_name: "office-host.exe", title: "x - Calc", pid: 6001, window_id: 90 }],
      "open",
    ],
    [
      "open: a window matched only by 'calc' in its app name",
      [DESKTOP, { app_name: "scalc.exe", title: "Book1", pid: 6002, window_id: 91 }],
      "open",
    ],
    [
      "open: a window matched only by the Calc window's pid (4242), nothing Calc-like in it",
      [DESKTOP, { app_name: "host.exe", title: "Book1", pid: 4242, window_id: 92 }],
      "open",
    ],
    [
      "closed: no Calc-like window and none with the Calc window's pid",
      [DESKTOP, { app_name: "host.exe", title: "Book1", pid: 6003, window_id: 93 }],
      "closed",
    ],
    [
      "dialog: a window titled 'Confirm ...' owned by the Calc pid",
      [
        { app_name: "soffice.bin", title: "Calc", pid: 4242, window_id: 77 },
        { app_name: "soffice.bin", title: "Confirm overwrite", pid: 4242, window_id: 94 },
      ],
      "dialog",
    ],
    [
      "dialog: a window titled 'Error ...' owned by the Calc pid",
      [
        { app_name: "soffice.bin", title: "Calc", pid: 4242, window_id: 77 },
        { app_name: "soffice.bin", title: "Error reading file", pid: 4242, window_id: 95 },
      ],
      "dialog",
    ],
    [
      "dialog: a 'Save' window owned by the Calc window's app name under another pid",
      [
        { app_name: "soffice.bin", title: "Calc", pid: 4242, window_id: 77 },
        { app_name: "soffice.bin", title: "Save As", pid: 7001, window_id: 96 },
      ],
      "dialog",
    ],
    [
      "open: a 'Save' window owned by another app and another pid is not Calc's dialog",
      [
        { app_name: "soffice.bin", title: "Calc", pid: 4242, window_id: 77 },
        { app_name: "notepad.exe", title: "Save As", pid: 7002, window_id: 97 },
      ],
      "open",
    ],
    [
      "open: a 'Confirm' or 'Error' window owned by another app and another pid is not Calc's dialog",
      [
        { app_name: "soffice.bin", title: "Calc", pid: 4242, window_id: 77 },
        { app_name: "notepad.exe", title: "Confirm close", pid: 7003, window_id: 98 },
        { app_name: "explorer.exe", title: "Error", pid: 7004, window_id: 99 },
      ],
      "open",
    ],
  ])("the judge's documentState is %s", async (_name, windows, expected) => {
    const f = fakes({ list: [NO_CALC, CALC_WINDOWS, ONE(windows)] });
    await createC1SweepPrepare(f.deps).prepare(structuredClone(TARGET), RESET_SNAPSHOT);
    const state = f.documentState();
    if (state === undefined) throw new Error("no documentState");
    expect(await state()).toBe(expected);
  });

  it("a second prepare stops the first tunnel before opening its own; stopTunnel stops the last one once", async () => {
    const f = fakes({
      status: ["Cua Driver daemon is running"],
      token: [TOKEN],
      list: [CALC_WINDOWS],
    });
    const sweep = createC1SweepPrepare(f.deps);
    await sweep.prepare(structuredClone(TARGET), RESET_SNAPSHOT);
    f.log.length = 0;
    await sweep.prepare(structuredClone(TARGET), RESET_SNAPSHOT);
    const i = f.log.findIndex((e) => e[0] === "tunnel.stop");
    expect(f.log[i - 1]).toEqual(vssh(TOKEN_READ));
    expect(f.log[i + 1]).toEqual(L("[3] Opening SSH tunnel for myco-agent..."));
    expect(f.log.filter((e) => e[0] === "tunnel.stop")).toHaveLength(1);
    f.log.length = 0;
    sweep.stopTunnel();
    sweep.stopTunnel();
    expect(f.log).toEqual([["tunnel.stop"]]);
  });

  it("power and load are recorded, never enforced: no AC and no caffeinate still prepare", async () => {
    const f = fakes({ pmset: "Now drawing from 'Battery Power'", pgrep: new Error("exit 1") });
    const prepared = await createC1SweepPrepare(f.deps).prepare(
      structuredClone(TARGET),
      RESET_SNAPSHOT,
    );
    expect(prepared).toMatchObject({ acPower: false, caffeinate: false });
  });

  it("a driver pipe that never answers: six tries two seconds apart, recorded false, and the prepare goes on", async () => {
    const f = fakes({ status: ["Cua Driver daemon is stopped"] });
    const prepared = await createC1SweepPrepare(f.deps).prepare(
      structuredClone(TARGET),
      RESET_SNAPSHOT,
    );
    const at = f.log.findIndex((e) => e[0] === "sleep");
    expect(f.log.slice(at, at + 13)).toEqual([
      ...Array.from({ length: 6 }, () => [["sleep", 2000], vssh(STATUS)]).flat(),
      L("[3] Cua driver pipe reachable: false"),
    ]);
    expect(prepared.driver.pipeReachable).toBe(false);
    expect(f.log).toContainEqual(["probeDriver", 4242, false]);
  });

  it("a token that is never read: ten tries a second apart, then 'myco-agent token could not be read', no tunnel, no reap", async () => {
    const f = fakes({ token: [new Error("vssh failed"), ""] });
    await expect(
      createC1SweepPrepare(f.deps).prepare(structuredClone(TARGET), RESET_SNAPSHOT),
    ).rejects.toThrow("myco-agent token could not be read");
    const start = f.log.findIndex(
      (e) => e[0] === "execFileSync" && (e[2] as string[])[0] === AGENT,
    );
    expect(f.log.slice(start + 1)).toEqual(
      Array.from({ length: 10 }, () => [["sleep", 1000], vssh(TOKEN_READ)]).flat(),
    );
  });

  it("a short token (20 characters or fewer) is retried all ten times and the last one read is used", async () => {
    const f = fakes({ token: ["short-token"] });
    await createC1SweepPrepare(f.deps).prepare(structuredClone(TARGET), RESET_SNAPSHOT);
    expect(
      f.log.filter((e) => e[0] === "execFileSync" && (e[2] as string[])[0] === TOKEN_READ),
    ).toHaveLength(10);
    expect(f.log).toContainEqual(["overTunnel", true, { token: "short-token" }]);
  });

  it("an agent that never answers ping: fifteen tries a second apart, then 'myco-agent did not answer ping', no reap", async () => {
    const f = fakes({ ping: [new Error("refused")] });
    await expect(
      createC1SweepPrepare(f.deps).prepare(structuredClone(TARGET), RESET_SNAPSHOT),
    ).rejects.toThrow("myco-agent did not answer ping");
    const at = f.log.findIndex((e) => e[0] === "ping");
    expect(f.log.slice(at)).toEqual(
      Array.from({ length: 15 }, () => [["ping"], ["sleep", 1000]]).flat(),
    );
  });

  it("a conversion with no xlsx path is reaped, then rethrown", async () => {
    const f = fakes({ xlsx: null });
    await expect(
      createC1SweepPrepare(f.deps).prepare(structuredClone(TARGET), RESET_SNAPSHOT),
    ).rejects.toThrow("fixture convert produced no path");
    expect(f.log.slice(-4)).toEqual([
      ["newConverter", true, "C:\\myco\\runs\\3", 90_000],
      ["convert", CSV_SHA],
      ...REAP,
    ]);
  });

  it("no Calc window after thirty tries a second apart: reaped, then 'Calc window not found after launch'", async () => {
    const f = fakes({ list: [NO_CALC] });
    await expect(
      createC1SweepPrepare(f.deps).prepare(structuredClone(TARGET), RESET_SNAPSHOT),
    ).rejects.toThrow("Calc window not found after launch");
    const at = f.log.findIndex((e) => e[0] === "launch");
    expect(f.log.slice(at + 1)).toEqual([
      L("[3] Finding Calc window in Cua..."),
      ...Array.from({ length: 30 }, () => [["sleep", 1000], vssh(LIST, LIST_OPTS)]).flat(),
      ...REAP,
    ]);
  });

  it("a UNO socket that never answers within 60 seconds: reaped, then 'UNO socket timed out before becoming ready'", async () => {
    const f = fakes({ uno: [new Error("no socket")], nowStep: 25_000 });
    await expect(
      createC1SweepPrepare(f.deps).prepare(structuredClone(TARGET), RESET_SNAPSHOT),
    ).rejects.toThrow("UNO socket timed out before becoming ready");
    const at = f.log.findIndex((e) => e[0] === "now");
    const uno = ["unoEval", { call: "get_string", cell: CELL, socket: "2002" }];
    // Deadline at t+60s; reads at t+25s, t+50s go on; t+75s stops.
    expect(f.log.slice(at)).toEqual([
      ["now"],
      ["now"],
      uno,
      ["sleep", 500],
      ["now"],
      uno,
      ["sleep", 500],
      ["now"],
      ...REAP,
    ]);
  });

  it("a reap that fails is logged as an error and the prepare's own error is the one thrown", async () => {
    const f = fakes({ list: [NO_CALC], cleanupThrows: true });
    await expect(
      createC1SweepPrepare(f.deps).prepare(structuredClone(TARGET), RESET_SNAPSHOT),
    ).rejects.toThrow("Calc window not found after launch");
    expect(f.log.slice(-2)).toEqual([
      ["cleanup", true, "C:\\myco\\runs\\3", "run-nonce", "profile-nonce"],
      ["logError", "[3] Reap failed:", "agent gone"],
    ]);
  });
});

describe("scripts/c1-sweep.ts wires the real dependencies into the moved prepare()", () => {
  const source = readFileSync(
    join(import.meta.dirname, "..", "..", "scripts", "c1-sweep.ts"),
    "utf8",
  );

  it("passes Node's own execFileSync, spawn and sleep, the console, os, SshTunnel and the real collaborators", () => {
    const wiring = source.slice(source.indexOf("createC1SweepPrepare({"));
    for (const line of [
      'import { execFileSync, spawn } from "node:child_process";',
      'import os from "node:os";',
      'import { setTimeout as sleep } from "node:timers/promises";',
    ])
      expect(source).toContain(line);
    for (const part of [
      "execFileSync,",
      "spawn,",
      "sleep,",
      "log: console.log,",
      "logError: console.error,",
      "homedir: os.homedir,",
      "loadavg: os.loadavg,",
      "clock: () => performance.now(),",
      "now: Date.now,",
      "newTunnel: () => new SshTunnel(),",
      "overTunnel: (tunnel, config) => AgentClient.overTunnel(tunnel as SshTunnel, config),",
      "newConverter: (options) => new WindowsFixtureConverter(options),",
      "judge: independentC1Judge,",
      "cleanup: cleanupTrialGuest,",
      "probeDriver: probeC1Driver,",
    ])
      expect(wiring).toContain(part);
    expect(source).toContain("prepare: sweep.prepare,");
    expect(source).toContain("sweep.stopTunnel();");
  });

  it("starts no process and opens no tunnel of its own any more: every one goes through the moved prepare()", () => {
    expect(source).not.toMatch(/execFileSync\(/);
    expect(source).not.toMatch(/spawn\(/);
    expect(source).not.toMatch(/\.start\(\)/);
  });
});
