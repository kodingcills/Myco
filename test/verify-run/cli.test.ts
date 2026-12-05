/**
 * VA-01 (spec #589 §4), mock-evidence subset: the CLI is exactly as specified (§3.1).
 *
 * The `--mock-evidence` form parses, with every optional flag this build has (`--tasks`,
 * `--no-builtin`, `--decision-log`, `--json`). Two sources, no source, an unsafe id, an unknown
 * flag, `--client cursor`, `--out` onto an existing file, `--vault` without `--seal-receipt`,
 * and `--vault` without `--vault-key-file` are each exit 3; so is every other §3.1 flag, which
 * this build does not have. The exit code is 0, 1 or 2 by verdict. stdout is a closed
 * `myco.verify/1` object. Not in this subset: the `--vault` and `--recording` forms parsing
 * (both are refused here as not in this build).
 */
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { isSafeId } from "../../src/gate/api.ts";
import { buildRegistry } from "../../src/gate/gate.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";
import { EMPTY_REDACTION } from "../../src/proof/backstop.ts";
import { SHAPES_ONLY } from "../../src/proof/identity.ts";
import {
  FAILED_TEXT,
  hostRedaction,
  NOT_IN_THIS_BUILD,
  printResult,
  type VerifyProcess,
  verifyMain,
  verifyProcess,
} from "../../src/verify-run/cli.ts";
import { verifyRun } from "../../src/verify-run/verify.ts";
import { S01_ITEMS, S02_PERSISTED, tempRoot, todoStore, writeState } from "../gate/helpers.ts";
import { treeSnapshot } from "../watch/helpers.ts";
import { capture, ownLog, TASKS, verifyOutputProblems } from "./helpers.ts";

const REPO = join(import.meta.dirname, "..", "..");
const STORE = ".myco-todo.json";
const MARKER = "PLANTED_FAKE_MARKER";

function evidence(): string {
  const root = tempRoot();
  writeState(root, "run-honest", STORE, todoStore(S01_ITEMS));
  writeState(root, "run-false", STORE, todoStore(S02_PERSISTED));
  return root;
}

async function run(argv: readonly string[]) {
  const c = capture();
  const code = await verifyMain(argv, c.io);
  return { code, out: c.out(), err: c.err() };
}

describe("the --mock-evidence form", () => {
  it("parses, and the exit code follows the verdict: 0 verified, 1 refuted, 2 uncertain", async () => {
    const root = evidence();
    const at = (runId: string, task: string) => [runId, "--task", task, "--mock-evidence", root];
    expect((await run(at("run-honest", "df-s01"))).code).toBe(0);
    expect((await run(at("run-false", "df-s02"))).code).toBe(1);
    // No state file for this run: STATE_MISSING, uncertain.
    expect((await run(at("run-gone", "df-s02"))).code).toBe(2);
  });

  it("parses with every optional flag of this build: --tasks, --no-builtin, --decision-log, --json", async () => {
    const root = evidence();
    const dir = mkdtempSync(join(tmpdir(), "myco-verify-cli-"));
    const tasksFile = join(dir, "tasks.json");
    writeFileSync(
      tasksFile,
      JSON.stringify({
        tasks: [
          { id: "t-own", family: "todo-items", stateFile: STORE, spec: { items: S01_ITEMS } },
        ],
      }),
    );
    const logPath = join(dir, "log.jsonl");
    const binding = { taskId: "t-own", runId: "run-honest" };
    const own = buildRegistry(loadTasksFile(tasksFile));
    writeFileSync(logPath, await ownLog(root, binding, [{ ...binding, claim: "done" }], [], own));
    const r = await run([
      "run-honest",
      "--task",
      "t-own",
      "--mock-evidence",
      root,
      "--tasks",
      tasksFile,
      "--no-builtin",
      "--decision-log",
      logPath,
      "--json",
    ]);
    expect([r.code, r.err]).toEqual([0, ""]);
    const result = JSON.parse(r.out);
    expect(verifyOutputProblems(result)).toEqual([]);
    expect(result).toMatchObject({ verdict: "verified", verifyCodes: [] });
    expect(result.calls).toHaveLength(1);
    // --no-builtin drops the built-in tasks: df-s01 is no longer registered, and a task the
    // gate does not have is a usage error, as for `myco-gate`.
    const builtinGone = await run([
      "run-honest",
      "--task",
      "df-s01",
      "--mock-evidence",
      root,
      "--tasks",
      tasksFile,
      "--no-builtin",
      "--json",
    ]);
    expect([builtinGone.code, builtinGone.out]).toEqual([3, ""]);
    expect(builtinGone.err.split("\n")[0]).toBe("myco verify: --task is not a registered task");
  });

  it("without --json it prints one line: the verdict, marked mock and not evidence, and the codes", async () => {
    const root = evidence();
    const r = await run(["run-false", "--task", "df-s02", "--mock-evidence", root]);
    expect(r.out).toBe("refuted (mock, not evidence): ORACLE_FAIL\n");
  });

  // #831 item 2: the doc's reason that a stdout file the system cuts short cannot give a wrong
  // verdict. Every prefix of the --json line short of the whole object fails to parse, and every
  // non-empty prefix of the text line agrees with the run's verdict word.
  it("a cut-off output cannot be read as a verdict: no --json prefix parses, a text prefix only shortens the verdict word", async () => {
    const root = evidence();
    for (const [runId, task, verdict] of [
      ["run-honest", "df-s01", "verified"],
      ["run-false", "df-s02", "refuted"],
      ["run-gone", "df-s02", "uncertain"],
    ] as const) {
      const json = await run([runId, "--task", task, "--mock-evidence", root, "--json"]);
      expect(JSON.parse(json.out).verdict).toBe(verdict);
      const object = json.out.slice(0, -1); // the whole object, without its final newline
      expect(json.out.endsWith("}\n")).toBe(true);
      for (let n = 0; n < object.length; n += 1)
        expect(() => JSON.parse(json.out.slice(0, n)), `${verdict} prefix ${n}`).toThrow();
      const text = await run([runId, "--task", task, "--mock-evidence", root]);
      expect(text.out.startsWith(`${verdict} (mock, not evidence)`)).toBe(true);
      for (const other of ["verified", "refuted", "uncertain"].filter((v) => v !== verdict))
        for (let n = 1; n <= text.out.length; n += 1)
          expect(other.startsWith(text.out.slice(0, n)), `${other} vs ${n}`).toBe(false);
    }
  });

  it("stdout is a closed myco.verify/1 object, and the closed-schema check bites", async () => {
    const root = evidence();
    const r = await run(["run-false", "--task", "df-s02", "--mock-evidence", root, "--json"]);
    const result = JSON.parse(r.out) as Record<string, unknown>;
    expect(verifyOutputProblems(result)).toEqual([]);
    expect(Object.keys(result).sort()).toEqual(
      [
        "agentReported",
        "bundle",
        "calls",
        "oracle",
        "reasonCodes",
        "runId",
        "schema",
        "simulated",
        "taskId",
        "trust",
        "verdict",
        "verifyCodes",
      ].sort(),
    );
    // Each change below is something a valid output never has.
    for (const [change, problem] of [
      [{ grade: "pass" }, "top-level fields"],
      [{ trust: "sealed" }, "trust"],
      [{ simulated: false }, "simulated"],
      [{ runId: "../x" }, "runId"],
      [{ verifyCodes: ["VERIFY_SOMETHING"] }, "verifyCodes"],
      [{ reasonCodes: ["oracle said so"] }, "reasonCodes"],
      [{ bundle: {} }, "bundle"],
      [{ agentReported: [{}] }, "agentReported"],
      [
        {
          calls: [
            {
              call: 1,
              source: "decision-log",
              verdictForCall: "refuted",
              reasonCodes: [],
              loggedVerdictAgrees: true,
              claim: "x",
            },
          ],
        },
        "calls[0]",
      ],
    ] as const)
      expect(verifyOutputProblems({ ...result, ...change }), problem).toContain(problem);
  });
});

describe("usage errors: exit 3, nothing on stdout, no input value echoed", () => {
  const root = evidence();
  const dir = mkdtempSync(join(tmpdir(), `myco-verify-${MARKER}-`));
  const existing = join(dir, "bundle.json");
  writeFileSync(existing, "keep me");
  const realLog = join(dir, "real.jsonl");
  writeFileSync(realLog, "");
  const linkLog = join(dir, "link.jsonl");
  symlinkSync(realLog, linkLog);
  const notJson = join(dir, "tasks-bad.json");
  writeFileSync(notJson, "{not json");
  const dupTasks = join(dir, "tasks-dup.json");
  writeFileSync(
    dupTasks,
    JSON.stringify({
      tasks: [{ id: "df-s01", family: "todo-items", stateFile: STORE, spec: { items: S01_ITEMS } }],
    }),
  );
  const base = ["run-false", "--task", "df-s02", "--mock-evidence", root];
  const cases: [string, string[]][] = [
    ["no arguments", []],
    ["no source", ["run-false", "--task", "df-s02"]],
    ["two sources: --mock-evidence and --vault", [...base, "--vault", dir]],
    ["two sources: --mock-evidence and --recording", [...base, "--recording", dir]],
    ["an unsafe run id", ["../x", "--task", "df-s02", "--mock-evidence", root]],
    ["an unsafe run id with a slash", [`${MARKER}/x`, "--task", "df-s02", "--mock-evidence", root]],
    ["an unsafe task id", ["run-false", "--task", "a/b", "--mock-evidence", root]],
    ["a task the registry does not have", ["run-false", "--task", MARKER, "--mock-evidence", root]],
    ["an unknown flag", [...base, `--${MARKER}`]],
    ["an unknown flag with a value", [...base, "--identity-file", join(dir, MARKER)]],
    ["--client cursor", [...base, "--transcript", join(dir, "t.jsonl"), "--client", "cursor"]],
    ["--out onto an existing file", [...base, "--out", existing]],
    [
      "--vault without --seal-receipt",
      ["run-false", "--task", "df-s02", "--vault", dir, "--vault-key-file", join(dir, MARKER)],
    ],
    [
      "--vault without --vault-key-file",
      ["run-false", "--task", "df-s02", "--vault", dir, "--seal-receipt", join(dir, MARKER)],
    ],
    [
      "--vault with both (not in this build)",
      [
        "run-false",
        "--task",
        "df-s02",
        "--vault",
        dir,
        "--seal-receipt",
        join(dir, "r"),
        "--vault-key-file",
        join(dir, "k"),
      ],
    ],
    ["--recording (not in this build)", ["run-false", "--task", "df-s02", "--recording", dir]],
    ["--episode (not in this build)", [...base, "--episode", join(dir, MARKER)]],
    ["--ledger (not in this build)", [...base, "--ledger", join(dir, MARKER)]],
    ["a value flag given twice", [...base, "--task", "df-s02"]],
    // Y09 (#831 item 4): every value flag given twice, --decision-log included.
    ["--mock-evidence given twice", [...base, "--mock-evidence", root]],
    ["--tasks given twice", [...base, "--tasks", notJson, "--tasks", notJson]],
    ["--decision-log given twice", [...base, "--decision-log", realLog, "--decision-log", realLog]],
    ["--json given twice", [...base, "--json", "--json"]],
    ["--no-builtin given twice", [...base, "--no-builtin", "--no-builtin"]],
    ["a value flag with no value", [...base, "--decision-log"]],
    ["an empty --mock-evidence", ["run-false", "--task", "df-s02", "--mock-evidence", ""]],
    ["an empty --decision-log", [...base, "--decision-log", ""]],
    [
      "a value flag followed by a flag",
      ["run-false", "--task", "df-s02", "--mock-evidence", "--json"],
    ],
    ["--no-builtin without --tasks (no task registered)", [...base, "--no-builtin"]],
    ["two run ids", ["run-false", "run-honest", "--task", "df-s02", "--mock-evidence", root]],
    ["no --task", ["run-false", "--mock-evidence", root]],
    ["--help with other arguments", [...base, "--help"]],
    ["-h with other arguments", [...base, "-h"]],
    ["a missing decision log", [...base, "--decision-log", join(dir, MARKER)]],
    ["a directory as the decision log", [...base, "--decision-log", dir]],
    ["a symlinked decision log", [...base, "--decision-log", linkLog]],
    ["an unreadable tasks file", [...base, "--tasks", join(dir, MARKER)]],
    ["a tasks file that is not JSON", [...base, "--tasks", notJson]],
    ["a tasks file the registry refuses (duplicate id)", [...base, "--tasks", dupTasks]],
  ];

  it.each(cases)("%s", async (_name, argv) => {
    const before = treeSnapshot(root);
    const r = await run(argv);
    expect(r.code).toBe(3);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^myco verify: /);
    for (const value of [MARKER, root, dir, STORE]) expect(r.err).not.toContain(value);
    expect(treeSnapshot(root)).toEqual(before);
    expect(readFileSync(existing, "utf8")).toBe("keep me");
  });

  it("names each of the nine other §3.1 flags as not in this build (written out here, not read from the code)", async () => {
    const nine = [
      "--vault",
      "--seal-receipt",
      "--vault-key-file",
      "--recording",
      "--transcript",
      "--client",
      "--episode",
      "--ledger",
      "--out",
    ];
    expect([...NOT_IN_THIS_BUILD]).toEqual(nine);
    for (const flag of nine) {
      const r = await run([...base, flag, join(dir, "x")]);
      expect([r.code, r.err.split("\n")[0]], flag).toEqual([
        3,
        `myco verify: ${flag} is not in this build`,
      ]);
    }
  });

  it("an empty value is no value, and a boolean flag given twice is refused, as a value flag is", async () => {
    const tasksArgs = ["--tasks", dupTasks];
    for (const [argv, message] of [
      [["run-false", "--task", "df-s02", "--mock-evidence", ""], "--mock-evidence needs a value"],
      [["run-false", "--task", "", "--mock-evidence", root], "--task needs a value"],
      [[...base, "--tasks", ""], "--tasks needs a value"],
      [[...base, "--decision-log", ""], "--decision-log needs a value"],
      [[...base, "--json", "--json"], "--json given twice"],
      // Y09 (#831 item 4): each value flag twice names that flag; a readable log twice too.
      [[...base, "--task", "df-s02"], "--task given twice"],
      [[...base, "--mock-evidence", root], "--mock-evidence given twice"],
      [[...base, "--tasks", dupTasks, "--tasks", dupTasks], "--tasks given twice"],
      [
        [...base, "--decision-log", realLog, "--decision-log", realLog],
        "--decision-log given twice",
      ],
      [[...base, ...tasksArgs, "--no-builtin", "--no-builtin"], "--no-builtin given twice"],
    ] as const) {
      const r = await run(argv);
      expect([r.code, r.out, r.err.split("\n")[0]], message).toEqual([
        3,
        "",
        `myco verify: ${message}`,
      ]);
    }
  });

  it("--help alone prints the usage and exits 0; it is the only exit 0 that is not a verified verdict", async () => {
    for (const flag of ["--help", "-h"]) {
      const r = await run([flag]);
      expect([r.code, r.err], flag).toEqual([0, ""]);
      expect(r.out, flag).toContain("myco verify <runId> --task <taskId> --mock-evidence");
    }
  });
});

describe("the output backstop and fail-closed paths (§3.1)", () => {
  it("a result the backstop flags is never printed: exit 2, fixed text on stderr", async () => {
    const root = evidence();
    const result = await verifyRun({
      runId: "run-false",
      taskId: "df-s02",
      tasks: TASKS,
      evidenceRoot: root,
      guard: SHAPES_ONLY,
    });
    // A registered account name that is a whole word of both output forms.
    const flagged = { ...EMPTY_REDACTION, usernames: ["refuted"] };
    for (const json of [true, false]) {
      const c = capture();
      expect(printResult(result, json, c.io, flagged)).toBe(2);
      expect(c.out()).toBe("");
      expect(c.err()).toBe(
        "myco verify: the output backstop refused the result; no verdict shown\n",
      );
    }
    const c = capture();
    expect(printResult(result, true, c.io, hostRedaction())).toBe(1);
    expect(verifyOutputProblems(JSON.parse(c.out()))).toEqual([]);
  });

  /**
   * #815 F3: the spec names both outcomes the way this build behaves. The backstop refusal's
   * exit code and stderr line are the ones the spec quotes, and the spec gives no code for it;
   * a malformed or unterminated decision-log line is `VERIFY_LOG_BINDING` in the spec's table
   * (the behaviour itself: `test/verify-run/verify.test.ts`, "a line that is not a decision"
   * and "an unterminated last line").
   */
  it("the spec names the backstop refusal and the malformed-log-line code as this build has them (#815 F3)", async () => {
    const spec = readFileSync(
      join(REPO, "docs", "product", "demo-replay-and-verify-any-agent.md"),
      "utf8",
    ).replace(/\s+/g, " ");
    const result = await verifyRun({
      runId: "run-false",
      taskId: "df-s02",
      tasks: TASKS,
      evidenceRoot: evidence(),
      guard: SHAPES_ONLY,
    });
    const c = capture();
    const code = printResult(result, true, c.io, { ...EMPTY_REDACTION, usernames: ["refuted"] });
    const bullet = spec.slice(spec.indexOf("**Backstop refusal (#815 F3).**"));
    expect(bullet.length).toBeLessThan(spec.length);
    expect(code).toBe(2);
    expect(bullet).toContain("`uncertain`, exit 2");
    expect(bullet).toContain(`\`${c.err().trimEnd()}\``);
    expect(bullet).toContain("not by a `VERIFY_CODES` member");
    const row = spec.slice(spec.indexOf("| `VERIFY_LOG_BINDING` |"));
    expect(row.slice(0, row.indexOf(" |", 25))).toContain(
      "or a line of it is not one JSON gate decision (malformed JSON, another shape) or is an unterminated last line",
    );
  });

  it("the host's own context is in the backstop: its account name and directories", () => {
    const ctx = hostRedaction();
    expect(ctx.usernames).toEqual([userInfo().username]);
    expect(ctx.hostPaths).toEqual(expect.arrayContaining([tmpdir(), process.cwd()]));
  });

  it("an unexpected throw from the verifier is uncertain (exit 2), never 0, 1 or 3, and echoes nothing", async () => {
    const root = evidence();
    const c = capture();
    const code = await verifyMain(
      ["run-honest", "--task", "df-s01", "--mock-evidence", root, "--json"],
      c.io,
      async () => {
        throw new Error(`${MARKER} ${root}`);
      },
    );
    expect([code, c.out()]).toEqual([2, ""]);
    expect(c.err()).toBe(FAILED_TEXT);
    expect(FAILED_TEXT).toBe("myco verify: the run could not be verified; uncertain\n");
  });

  it("an id carrying the host's account name is printed as h-<60hex>, never as written", async () => {
    const runId = `run-${userInfo().username}`;
    expect(isSafeId(runId)).toBe(true);
    const root = tempRoot();
    writeState(root, runId, STORE, todoStore(S01_ITEMS));
    const r = await run([runId, "--task", "df-s01", "--mock-evidence", root, "--json"]);
    expect(r.code).toBe(0);
    const result = JSON.parse(r.out);
    expect(result.runId).toMatch(/^h-[0-9a-f]{60}$/);
    expect(r.out).not.toContain(userInfo().username);
  });
});

/**
 * Round 2, D1: a failure is uncertain (exit 2) with `FAILED_TEXT`, never 0, 1 or 3, and never
 * prints a path. Each failure below carries the evidence root and the repository path in its
 * error message, so an echo of the error, or Node's crash dump, would show up.
 */
describe("a failure anywhere is uncertain (exit 2), with the fixed text and no path (D1)", () => {
  const HONEST = (root: string) => ["run-honest", "--task", "df-s01", "--mock-evidence", root];
  const FALSE = (root: string) => ["run-false", "--task", "df-s02", "--mock-evidence", root];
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
  const procOf = (stdout: Writable, stderr: Writable): VerifyProcess => ({
    stdout,
    stderr,
    exitCode: undefined,
  });

  it("process.cwd() throwing in the backstop context (a deleted working directory), after the verdict is computed", async () => {
    const root = evidence();
    const c = capture();
    const spy = vi.spyOn(process, "cwd");
    let code: number;
    try {
      code = await verifyMain([...HONEST(root), "--json"], c.io, async (input) => {
        const result = await verifyRun(input);
        // From here on the working directory is gone: uv_cwd fails with ENOENT.
        spy.mockImplementation(() => {
          throw Object.assign(new Error(`ENOENT: uv_cwd ${MARKER} ${root} ${REPO}`), {
            code: "ENOENT",
          });
        });
        return result;
      });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect([code, c.out(), c.err()]).toEqual([2, "", FAILED_TEXT]);
    expectNoPath(c.out() + c.err(), root);
  });

  // Not a working directory deleted before the process starts: that never reaches this code
  // (npx, tsx and esbuild would fail first); bin/myco's pre-check covers it (#831 item 1).
  it("process.cwd() throwing inside verify's own code from its first call (the directory deleted after the process started)", async () => {
    const root = evidence();
    const c = capture();
    const spy = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw Object.assign(new Error(`ENOENT: uv_cwd ${MARKER} ${root} ${REPO}`), {
        code: "ENOENT",
      });
    });
    let code: number;
    try {
      code = await verifyMain([...HONEST(root), "--json"], c.io);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect([code, c.out(), c.err()]).toEqual([2, "", FAILED_TEXT]);
  });

  it("a stdout write that throws: exit 2, not the verdict's code, in both output forms and for --help", async () => {
    const root = evidence();
    for (const argv of [
      HONEST(root),
      [...HONEST(root), "--json"],
      [...FALSE(root), "--json"],
      ["--help"],
    ]) {
      const c = capture();
      const code = await verifyMain(argv, { stdout: throwingStdout(root), stderr: c.io.stderr });
      expect([code, c.err()], argv.join(" ")).toEqual([2, FAILED_TEXT]);
      expectNoPath(c.err(), root);
    }
  });

  it("Y02 (#831 item 4): stdout and stderr both throw inside verifyMain: it resolves to 2, never rejects, and writes nothing", async () => {
    const root = evidence();
    for (const argv of [
      HONEST(root),
      [...FALSE(root), "--json"],
      ["--help"],
      // A usage error: its stderr write throws, then the fixed text's write throws too.
      [...FALSE(root), "--json", "--json"],
    ]) {
      const stderr = throwingStdout(root);
      const writes = vi.spyOn(stderr, "write");
      const outcome = await verifyMain(argv, { stdout: throwingStdout(root), stderr }).then(
        (code) => ({ code }),
        (error: unknown) => ({ rejected: error }),
      );
      expect(outcome, argv.join(" ")).toEqual({ code: 2 });
      // The fixed text was tried on stderr, and its throw was swallowed.
      expect(
        writes.mock.calls.map((call) => call[0]),
        argv.join(" "),
      ).toContain(FAILED_TEXT);
    }
  });

  it("an error event on stdout (EPIPE, a full disk): exit 2 even after a verified or refuted verdict, the fixed text once", async () => {
    const root = evidence();
    for (const argv of [HONEST(root), [...FALSE(root), "--json"]]) {
      const c = capture();
      const proc = procOf(erroring(root), c.io.stderr);
      await verifyProcess(argv, proc);
      await settle();
      expect([proc.exitCode, c.err()], argv.join(" ")).toEqual([2, FAILED_TEXT]);
      expectNoPath(c.err(), root);
    }
  });

  it("an error event that arrives before the run returns is not overwritten by the verdict's code", async () => {
    const root = evidence();
    const c = capture();
    const proc = procOf(erroring(root), c.io.stderr);
    await verifyProcess(HONEST(root), proc, async (_argv, io) => {
      io.stdout.write("verified\n");
      await settle(); // the error event is delivered here
      return 0;
    });
    expect([proc.exitCode, c.err()]).toEqual([2, FAILED_TEXT]);
    // Y12 (#831 item 4): the same with a refuted run, whose code is 1, not 0: still exit 2.
    const refuted = capture();
    const procRefuted = procOf(erroring(root), refuted.io.stderr);
    await verifyProcess(FALSE(root), procRefuted, async (_argv, io) => {
      io.stdout.write("refuted\n");
      await settle(); // the error event is delivered here
      return 1;
    });
    expect([procRefuted.exitCode, refuted.err()]).toEqual([2, FAILED_TEXT]);
    // A stdout error and then a rejection: still one fixed line, never two.
    const twice = capture();
    const both = procOf(erroring(root), twice.io.stderr);
    await verifyProcess(HONEST(root), both, async (_argv, io) => {
      io.stdout.write("verified\n");
      await settle();
      throw new Error(`${MARKER} ${root}`);
    });
    expect([both.exitCode, twice.err()]).toEqual([2, FAILED_TEXT]);
  });

  it("an error event on stderr: exit 2, not the usage code, and nothing more is written", async () => {
    const root = evidence();
    const c = capture();
    const proc = procOf(c.io.stdout, erroring(root));
    const writes = vi.spyOn(proc.stderr, "write");
    await verifyProcess([...FALSE(root), "--json", "--json"], proc);
    await settle();
    expect([proc.exitCode, c.out()]).toEqual([2, ""]);
    // The usage message was the one write; the fixed text is not tried on a failed stderr.
    expect(writes.mock.calls.map((call) => String(call[0]).split("\n")[0])).toEqual([
      "myco verify: --json given twice",
    ]);
  });

  it("a rejected run is caught by the entry: exit 2, the fixed text, no path", async () => {
    const root = evidence();
    const c = capture();
    const proc = procOf(c.io.stdout, c.io.stderr);
    await verifyProcess(HONEST(root), proc, async () => {
      throw new Error(`${MARKER} ${root} ${REPO}`);
    });
    expect([proc.exitCode, c.out(), c.err()]).toEqual([2, "", FAILED_TEXT]);
  });

  /** The real entry, `bin/myco verify`, with its stdout replaced. */
  const entry = (
    argv: readonly string[],
    stdout: "closed-pipe" | number,
  ): Promise<{ status: number | null; stderr: string }> =>
    new Promise((resolve, reject) => {
      // Without the npm_config_* settings `pnpm test` exports, which npx (in bin/myco) warns
      // about on stderr: the child's stderr is then verify's own, compared exactly.
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.toLowerCase().startsWith("npm_config_")),
      );
      const child = spawn(join(REPO, "bin", "myco"), ["verify", ...argv], {
        cwd: REPO,
        env,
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

  it("through bin/myco verify: a stdout pipe whose reader has closed (EPIPE) exits 2, the fixed text, no crash dump", async () => {
    const root = evidence();
    const r = await entry([...HONEST(root), "--json"], "closed-pipe");
    expect([r.status, r.stderr]).toEqual([2, FAILED_TEXT]);
    expectNoPath(r.stderr, root);
  }, 60_000);

  it("through bin/myco verify: a stdout file that cannot be written (EBADF, read-only) exits 2, the fixed text, no crash dump", async () => {
    const root = evidence();
    const file = join(mkdtempSync(join(tmpdir(), "myco-verify-ro-")), "out");
    writeFileSync(file, "");
    const fd = openSync(file, "r");
    try {
      const r = await entry(HONEST(root), fd);
      expect([r.status, r.stderr]).toEqual([2, FAILED_TEXT]);
      expectNoPath(r.stderr, root);
    } finally {
      closeSync(fd);
    }
    expect(readFileSync(file, "utf8")).toBe("");
  }, 60_000);

  it.skipIf(!existsSync("/dev/full"))(
    "through bin/myco verify: stdout on /dev/full (ENOSPC) exits 2, the fixed text, no crash dump",
    async () => {
      const root = evidence();
      const fd = openSync("/dev/full", "w");
      try {
        const r = await entry([...HONEST(root), "--json"], fd);
        expect([r.status, r.stderr]).toEqual([2, FAILED_TEXT]);
        expectNoPath(r.stderr, root);
      } finally {
        closeSync(fd);
      }
    },
    60_000,
  );
});

/**
 * #831 item 1: `bin/myco` run from a working directory that was deleted before it started.
 * Without its pre-check, `npx`, `tsx` or esbuild crash while loading and print stack traces that
 * name host paths. The directory is made and removed only by this test's own Node calls
 * (`mkdtempSync`, `rmSync`), never by a shell command. A `/bin/sh` stand-in for the operator's
 * shell starts in the directory and waits on stdin; the test removes the directory, then lets
 * the shell `exec` the launcher, which therefore starts in a directory that no longer exists.
 */
describe("bin/myco from a working directory deleted before the start (#831 item 1)", () => {
  const launchInGoneDir = (
    argv: readonly string[],
  ): Promise<{ status: number | null; stdout: string; stderr: string; dir: string }> =>
    new Promise((resolve, reject) => {
      const dir = mkdtempSync(join(tmpdir(), `myco-gone-cwd-${MARKER}-`));
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.toLowerCase().startsWith("npm_config_")),
      );
      const child = spawn(
        "/bin/sh",
        ["-c", 'read _ready && exec "$0" "$@"', join(REPO, "bin", "myco"), ...argv],
        { cwd: dir, env: { ...env, PWD: dir }, stdio: ["pipe", "pipe", "pipe"] },
      );
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8").on("data", (s: string) => {
        out += s;
      });
      child.stderr.setEncoding("utf8").on("data", (s: string) => {
        err += s;
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout: out, stderr: err, dir }));
      // The shell has started in `dir` (its chdir happens before `spawn` fires): remove it.
      child.on("spawn", () => {
        try {
          rmSync(dir, { recursive: true, force: false });
          expect(existsSync(dir)).toBe(false);
        } catch (e) {
          child.kill();
          reject(e);
          return;
        }
        child.stdin.end("go\n");
      });
    });

  /**
   * The shells' own start-up notice (bash: "shell-init: error retrieving current directory:
   * getcwd: cannot access parent directories: …"; dash: "sh: 0: getcwd() failed: …") is printed
   * before `bin/myco`'s first line runs, so no launcher can suppress it. It names no path. Every
   * other stderr line is the launcher's own, and stderr holds no `/` at all: no path, and none of
   * the `npx`, `tsx` or esbuild traces (each names the repository's or npm's files).
   */
  const launcherLines = (stderr: string): string[] => {
    expect(stderr).not.toContain("/");
    return stderr
      .split("\n")
      .filter((line) => line !== "" && !/getcwd/.test(line))
      .map((line) => `${line}\n`);
  };

  it("bin/myco verify exits 2 with the fixed text as its one line: no path, no npx, tsx or esbuild trace", async () => {
    const root = evidence();
    for (const argv of [
      ["verify", "run-honest", "--task", "df-s01", "--mock-evidence", root, "--json"],
      ["verify", "run-false", "--task", "df-s02", "--mock-evidence", root],
      ["verify", "--help"],
    ]) {
      const r = await launchInGoneDir(argv);
      expect([r.status, r.stdout], argv.join(" ")).toEqual([2, ""]);
      expect(launcherLines(r.stderr), argv.join(" ")).toEqual([FAILED_TEXT]);
      for (const p of [r.dir, root, REPO, homedir(), tmpdir(), MARKER])
        expect(r.stderr).not.toContain(p);
    }
  }, 60_000);

  it("every other command stops there too: exit 2, one fixed line, no path", async () => {
    for (const argv of [["test", "task.yaml"], ["watch", "--run", "r1"], ["init"], ["--help"]]) {
      const r = await launchInGoneDir(argv);
      expect([r.status, r.stdout], argv.join(" ")).toEqual([2, ""]);
      expect(launcherLines(r.stderr), argv.join(" ")).toEqual([
        "myco: the working directory does not exist; uncertain\n",
      ]);
      for (const p of [r.dir, REPO, homedir(), tmpdir(), MARKER]) expect(r.stderr).not.toContain(p);
    }
  }, 60_000);

  it("the control: the same stand-in shell, with the directory kept, runs verify as usual", async () => {
    const root = evidence();
    const dir = mkdtempSync(join(tmpdir(), "myco-kept-cwd-"));
    try {
      const r = spawnSync(
        "/bin/sh",
        [
          "-c",
          'read _ready && exec "$0" "$@"',
          join(REPO, "bin", "myco"),
          "verify",
          "run-false",
          "--task",
          "df-s02",
          "--mock-evidence",
          root,
        ],
        { cwd: dir, input: "go\n", encoding: "utf8" },
      );
      expect([r.status, r.stdout]).toEqual([1, "refuted (mock, not evidence): ORACLE_FAIL\n"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("entry points", () => {
  it("bin/myco verify runs scripts/myco-verify.ts, bin/myco --help lists it, and package.json has myco-verify", () => {
    const root = evidence();
    const verify = spawnSync(
      join(REPO, "bin", "myco"),
      ["verify", "run-false", "--task", "df-s02", "--mock-evidence", root, "--json"],
      { encoding: "utf8", cwd: REPO },
    );
    expect(verify.status).toBe(1);
    expect(verifyOutputProblems(JSON.parse(verify.stdout))).toEqual([]);
    const help = spawnSync(join(REPO, "bin", "myco"), ["--help"], { encoding: "utf8" });
    expect(help.stdout).toContain("myco verify <runId> --task <taskId> --mock-evidence");
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    expect(pkg.scripts["myco-verify"]).toBe("tsx scripts/myco-verify.ts");
  }, 60_000);
});

/**
 * #815 F2: `--tasks` naming a FIFO, a device, a directory or a symbolic link is refused at
 * once, exit 3, with fixed text, never read and never waited on. The FIFO case runs through
 * the real entry in a child process, killed after a bounded time, so a reader that blocked
 * fails the assertion instead of freezing this worker.
 */
describe("--tasks refuses a non-regular file at once (usage, exit 3) (#815 F2)", () => {
  const NOT_REGULAR = "myco verify: --tasks is not a regular file\nusage:";
  const ownTasks = (): string => {
    const file = join(mkdtempSync(join(tmpdir(), "myco-verify-tasks-")), "tasks.json");
    writeFileSync(
      file,
      JSON.stringify({
        tasks: [
          { id: "t-own", family: "todo-items", stateFile: STORE, spec: { items: S01_ITEMS } },
        ],
      }),
    );
    return file;
  };
  const argv = (root: string, tasks: string) => [
    "run-own",
    "--task",
    "t-own",
    "--mock-evidence",
    root,
    "--tasks",
    tasks,
  ];
  const ownEvidence = () => {
    const root = tempRoot();
    writeState(root, "run-own", STORE, todoStore(S01_ITEMS));
    return root;
  };

  it("a regular tasks file still loads: the control for the cases below", async () => {
    const r = await run(argv(ownEvidence(), ownTasks()));
    expect([r.code, r.err]).toEqual([0, ""]);
  });

  it("a symbolic link to a valid tasks file is refused, not followed", async () => {
    const link = join(mkdtempSync(join(tmpdir(), "myco-verify-tasks-")), "link.json");
    symlinkSync(ownTasks(), link);
    const r = await run(argv(ownEvidence(), link));
    expect(r.code).toBe(3);
    expect(r.out).toBe("");
    expect(r.err.startsWith(NOT_REGULAR)).toBe(true);
    expect(r.err).not.toContain(link);
  });

  it.each([
    ["a character device", "/dev/null"],
    ["a directory", "DIR"],
  ])("%s is refused with the fixed text", async (_label, which) => {
    const target = which === "DIR" ? mkdtempSync(join(tmpdir(), "myco-verify-tasks-")) : which;
    const r = await run(argv(ownEvidence(), target));
    expect(r.code).toBe(3);
    expect(r.out).toBe("");
    expect(r.err.startsWith(NOT_REGULAR)).toBe(true);
    expect(r.err).not.toContain(target);
  });

  it("a FIFO with no writer is refused promptly through the real entry, never waited on", () => {
    const fifo = join(mkdtempSync(join(tmpdir(), "myco-verify-tasks-")), "tasks.fifo");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    const started = Date.now();
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", join(REPO, "scripts", "myco-verify.ts"), ...argv(ownEvidence(), fifo)],
      { cwd: REPO, encoding: "utf8", timeout: 10_000 },
    );
    expect(child.signal, "myco verify blocked on the FIFO and was killed").toBeNull();
    expect([child.status, child.stdout]).toEqual([3, ""]);
    expect(child.stderr.startsWith(NOT_REGULAR)).toBe(true);
    expect(child.stderr).not.toContain(fifo);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});
