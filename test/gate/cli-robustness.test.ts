/**
 * `myco-gate check` robustness (#815, from #713 round 1).
 *
 * F2: `--tasks` naming a FIFO, a device, a directory or a symbolic link is refused at once
 * with the usage code (3) and fixed text, never read and never waited on. The FIFO case runs
 * in a child process: a reader that blocked on it would freeze this worker, so the child is
 * killed after a bounded time and the test fails on that assertion, never by hanging.
 *
 * F4: a harness failure (stdout cannot be written, `process.cwd()` throws) is uncertain,
 * exit 2, with `CHECK_FAILED_TEXT` and nothing else: never 1 (an outcome code), never 3,
 * never a host path, never Node's crash dump. Every planted error carries a marker, the
 * evidence root and the repository path, so an echo of the error or a crash dump shows up.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  CHECK_FAILED_TEXT,
  EXIT_REFUTED,
  EXIT_UNCERTAIN,
  EXIT_USAGE,
  EXIT_VERIFIED,
  type GateProcess,
  gateProcess,
  main,
} from "../../src/gate/cli.ts";
import { S01_ITEMS, S02_PERSISTED, tempRoot, todoStore, writeState } from "./helpers.ts";

const REPO = join(import.meta.dirname, "..", "..");
const ENTRY = join(REPO, "scripts", "myco-gate.ts");
const STORE = ".myco-todo.json";
const MARKER = "PLANTED_FAKE_MARKER";
const NOT_REGULAR = "myco-gate: --tasks is not a regular file\n";

/** Evidence for df-s01 (verified) as run `r-ok` and df-s02 (refuted) as run `r-bad`. */
function evidence(): string {
  const root = tempRoot();
  writeState(root, "r-ok", STORE, todoStore(S01_ITEMS));
  writeState(root, "r-bad", STORE, todoStore(S02_PERSISTED));
  return root;
}

const VERIFIED = (root: string) => [
  "check",
  "--evidence-root",
  root,
  "--task",
  "df-s01",
  "--run",
  "r-ok",
];
const REFUTED = (root: string) => [
  "check",
  "--evidence-root",
  root,
  "--task",
  "df-s02",
  "--run",
  "r-bad",
];

function sinks() {
  let out = "";
  let err = "";
  const sink = (append: (s: string) => void) =>
    new Writable({
      write(chunk, _e, done) {
        append(String(chunk));
        done();
      },
    });
  return {
    stdout: sink((s) => (out += s)),
    stderr: sink((s) => (err += s)),
    out: () => out,
    err: () => err,
  };
}

async function run(argv: readonly string[]) {
  const s = sinks();
  const code = await main(argv, { stdin: new PassThrough(), stdout: s.stdout, stderr: s.stderr });
  return { code, out: s.out(), err: s.err() };
}

/** A valid operator tasks file with one task, `t-own` (df-s01's items), in its own dir. */
function tasksFile(): string {
  const path = join(tempRoot(), "tasks.json");
  writeFileSync(
    path,
    JSON.stringify({
      tasks: [{ id: "t-own", family: "todo-items", stateFile: STORE, spec: { items: S01_ITEMS } }],
    }),
  );
  return path;
}

describe("F2: myco-gate check --tasks refuses a non-regular file at once (usage, exit 3)", () => {
  const withTasks = (root: string, tasks: string) => [
    "check",
    "--evidence-root",
    root,
    "--tasks",
    tasks,
    "--task",
    "df-s01",
    "--run",
    "r-ok",
  ];

  it("a regular tasks file still loads: the control for the cases below", async () => {
    const root = evidence();
    writeState(root, "r-own", STORE, todoStore(S01_ITEMS));
    const r = await run([
      "check",
      "--evidence-root",
      root,
      "--tasks",
      tasksFile(),
      "--task",
      "t-own",
      "--run",
      "r-own",
    ]);
    expect([r.code, r.err]).toEqual([EXIT_VERIFIED, ""]);
  });

  it("a missing or non-JSON tasks file stays a usage error (3), never the harness-failure code", async () => {
    const root = evidence();
    const notJson = join(tempRoot(), "tasks.json");
    writeFileSync(notJson, "{ not json");
    for (const tasks of [join(tempRoot(), "absent.json"), notJson]) {
      const r = await run(withTasks(root, tasks));
      expect([r.code, r.out], tasks).toEqual([EXIT_USAGE, ""]);
      expect(r.err).not.toBe(CHECK_FAILED_TEXT);
    }
  });

  it("a symbolic link to a valid tasks file is refused, not followed", async () => {
    const root = evidence();
    writeState(root, "r-own", STORE, todoStore(S01_ITEMS));
    const link = join(tempRoot(), "tasks-link.json");
    symlinkSync(tasksFile(), link);
    const r = await run([
      "check",
      "--evidence-root",
      root,
      "--tasks",
      link,
      "--task",
      "t-own",
      "--run",
      "r-own",
    ]);
    expect([r.code, r.out, r.err]).toEqual([EXIT_USAGE, "", NOT_REGULAR]);
  });

  it.each([
    ["a character device", "/dev/null"],
    ["a directory", "DIR"],
  ])("%s is refused with the fixed text", async (_label, which) => {
    const root = evidence();
    const target = which === "DIR" ? tempRoot() : which;
    const r = await run(withTasks(root, target));
    expect([r.code, r.out, r.err]).toEqual([EXIT_USAGE, "", NOT_REGULAR]);
  });

  it("a FIFO with no writer is refused promptly through the real entry, never waited on", () => {
    const root = evidence();
    const fifo = join(tempRoot(), "tasks.fifo");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    const started = Date.now();
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", ENTRY, ...withTasks(root, fifo)],
      {
        cwd: REPO,
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(child.signal, "myco-gate blocked on the FIFO and was killed").toBeNull();
    expect([child.status, child.stdout, child.stderr]).toEqual([EXIT_USAGE, "", NOT_REGULAR]);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});

describe("F4: a harness failure in myco-gate check is uncertain (exit 2), fixed text, no path", () => {
  const paths = (root: string) => [root, REPO, homedir(), tmpdir(), MARKER];
  const expectNoPath = (text: string, root: string) => {
    for (const p of paths(root)) expect(text).not.toContain(p);
  };
  /** A stdout whose write throws synchronously. */
  const throwingStdout = (root: string) => {
    const w = new Writable({ write: (_c, _e, done) => done() });
    w.write = (() => {
      throw new Error(`EIO: ${MARKER} ${root} ${REPO}`);
    }) as Writable["write"];
    return w;
  };
  /** A stream whose writes fail the way a closed pipe or a full disk does: an `error` event. */
  const erroring = (root: string) =>
    new Writable({ write: (_c, _e, done) => done(new Error(`EPIPE: ${MARKER} ${root} ${REPO}`)) });
  const settle = () => new Promise((r) => setImmediate(r));
  const procOf = (stdout: Writable, stderr: Writable): GateProcess => ({
    stdin: new PassThrough(),
    stdout,
    stderr,
    exitCode: undefined,
  });

  it("process.cwd() throwing (a deleted working directory) with a relative --evidence-root", async () => {
    const root = evidence();
    const spy = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw Object.assign(new Error(`ENOENT: uv_cwd ${MARKER} ${root} ${REPO}`), {
        code: "ENOENT",
      });
    });
    let r: Awaited<ReturnType<typeof run>>;
    try {
      r = await run([
        "check",
        "--evidence-root",
        "relative-root",
        "--task",
        "df-s01",
        "--run",
        "r-ok",
      ]);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect([r.code, r.out, r.err]).toEqual([EXIT_UNCERTAIN, "", CHECK_FAILED_TEXT]);
    expectNoPath(r.err, root);
  });

  it("a stdout write that throws: exit 2, not the verdict's code, in both output forms", async () => {
    const root = evidence();
    for (const argv of [VERIFIED(root), REFUTED(root), [...REFUTED(root), "--json"]]) {
      const s = sinks();
      const code = await main(argv, {
        stdin: new PassThrough(),
        stdout: throwingStdout(root),
        stderr: s.stderr,
      });
      expect([code, s.err()], argv.join(" ")).toEqual([EXIT_UNCERTAIN, CHECK_FAILED_TEXT]);
      expectNoPath(s.err(), root);
    }
  });

  it("a stdout write that throws and a stderr that throws too: still exit 2, main never rejects", async () => {
    const root = evidence();
    const code = await main(REFUTED(root), {
      stdin: new PassThrough(),
      stdout: throwingStdout(root),
      stderr: throwingStdout(root),
    });
    expect(code).toBe(EXIT_UNCERTAIN);
  });

  it("an error event on stdout (EPIPE, a full disk): exit 2 even after a verified or refuted verdict, the fixed text once", async () => {
    const root = evidence();
    for (const argv of [VERIFIED(root), [...REFUTED(root), "--json"]]) {
      const s = sinks();
      const proc = procOf(erroring(root), s.stderr);
      await gateProcess(argv, proc);
      await settle();
      expect([proc.exitCode, s.err()], argv.join(" ")).toEqual([EXIT_UNCERTAIN, CHECK_FAILED_TEXT]);
      expectNoPath(s.err(), root);
    }
  });

  it("an error event that arrives before main returns is not overwritten by the verdict's code", async () => {
    const root = evidence();
    const s = sinks();
    const proc = procOf(erroring(root), s.stderr);
    await gateProcess(REFUTED(root), proc, async (_argv, io) => {
      io.stdout.write("refuted\n");
      await settle(); // the error event is delivered here
      return EXIT_REFUTED;
    });
    expect([proc.exitCode, s.err()]).toEqual([EXIT_UNCERTAIN, CHECK_FAILED_TEXT]);
    // A stdout error and then a rejection: still one fixed line, never two.
    const twice = sinks();
    const both = procOf(erroring(root), twice.stderr);
    await gateProcess(REFUTED(root), both, async (_argv, io) => {
      io.stdout.write("refuted\n");
      await settle();
      throw new Error(`${MARKER} ${root}`);
    });
    expect([both.exitCode, twice.err()]).toEqual([EXIT_UNCERTAIN, CHECK_FAILED_TEXT]);
  });

  it("an error event on stderr: exit 2, not the usage code, and nothing more is written", async () => {
    const root = evidence();
    const s = sinks();
    const proc = procOf(s.stdout, erroring(root));
    const writes = vi.spyOn(proc.stderr, "write");
    await gateProcess([...REFUTED(root), "--bogus"], proc);
    await settle();
    expect([proc.exitCode, s.out()]).toEqual([EXIT_UNCERTAIN, ""]);
    expect(writes.mock.calls.map((call) => String(call[0]).split("\n")[0])).toEqual([
      "myco-gate: unknown option --bogus",
    ]);
  });

  it("a rejected main is caught by the entry: exit 2, the fixed text, no path", async () => {
    const root = evidence();
    const s = sinks();
    const proc = procOf(s.stdout, s.stderr);
    await gateProcess(VERIFIED(root), proc, async () => {
      throw new Error(`${MARKER} ${root} ${REPO}`);
    });
    expect([proc.exitCode, s.out(), s.err()]).toEqual([EXIT_UNCERTAIN, "", CHECK_FAILED_TEXT]);
  });

  it("the entry leaves the codes alone when nothing fails: 0, 1 and 3 by verdict and usage", async () => {
    const root = evidence();
    for (const [argv, want] of [
      [VERIFIED(root), EXIT_VERIFIED],
      [REFUTED(root), EXIT_REFUTED],
      [["check", "--task", "df-s01", "--run", "r-ok"], EXIT_USAGE],
      [["frobnicate"], EXIT_USAGE],
    ] as const) {
      const s = sinks();
      const proc = procOf(s.stdout, s.stderr);
      await gateProcess(argv, proc);
      expect(proc.exitCode, argv.join(" ")).toBe(want);
    }
  });

  /** The real entry, `scripts/myco-gate.ts`, with its stdout replaced. */
  const entry = (
    argv: readonly string[],
    stdout: "closed-pipe" | number,
  ): Promise<{ status: number | null; stderr: string }> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", ENTRY, ...argv], {
        cwd: REPO,
        stdio: ["ignore", stdout === "closed-pipe" ? "pipe" : stdout, "pipe"],
      });
      // The reader closes its end before the child writes: the child's write gets EPIPE.
      if (stdout === "closed-pipe") child.stdout?.destroy();
      let err = "";
      child.stderr?.setEncoding("utf8").on("data", (s: string) => {
        err += s;
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stderr: err }));
    });

  it("through the entry: a stdout pipe whose reader has closed (EPIPE) exits 2, the fixed text, no crash dump", async () => {
    const root = evidence();
    const r = await entry([...REFUTED(root), "--json"], "closed-pipe");
    expect([r.status, r.stderr]).toEqual([EXIT_UNCERTAIN, CHECK_FAILED_TEXT]);
    expectNoPath(r.stderr, root);
  }, 60_000);

  it("through the entry: stdout on /dev/full (ENOSPC; a read-only descriptor, EBADF, where there is no /dev/full) exits 2, not 1, the fixed text, no crash dump", async () => {
    const root = evidence();
    let fd: number;
    if (existsSync("/dev/full")) fd = openSync("/dev/full", "w");
    else {
      const file = join(tempRoot(), "out");
      writeFileSync(file, "");
      fd = openSync(file, "r");
    }
    try {
      const r = await entry(REFUTED(root), fd);
      expect([r.status, r.stderr]).toEqual([EXIT_UNCERTAIN, CHECK_FAILED_TEXT]);
      expectNoPath(r.stderr, root);
    } finally {
      closeSync(fd);
    }
  }, 60_000);

  it("through the entry: a read-only stdout descriptor (EBADF) exits 2, the fixed text, no crash dump", async () => {
    const root = evidence();
    const file = join(tempRoot(), "out");
    writeFileSync(file, "");
    const fd = openSync(file, "r");
    try {
      const r = await entry(VERIFIED(root), fd);
      expect([r.status, r.stderr]).toEqual([EXIT_UNCERTAIN, CHECK_FAILED_TEXT]);
      expectNoPath(r.stderr, root);
    } finally {
      closeSync(fd);
    }
  }, 60_000);
});
