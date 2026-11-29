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
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isSafeId } from "../../src/gate/api.ts";
import { buildRegistry } from "../../src/gate/gate.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";
import { EMPTY_REDACTION } from "../../src/proof/backstop.ts";
import { SHAPES_ONLY } from "../../src/proof/identity.ts";
import {
  hostRedaction,
  NOT_IN_THIS_BUILD,
  printResult,
  verifyMain,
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
    ["a value flag with no value", [...base, "--decision-log"]],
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

  it("names every other §3.1 flag as not in this build", async () => {
    for (const flag of NOT_IN_THIS_BUILD) {
      const r = await run([...base, flag, join(dir, "x")]);
      expect([r.code, r.err.split("\n")[0]], flag).toEqual([
        3,
        `myco verify: ${flag} is not in this build`,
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
    expect(c.err()).toBe("myco verify: the run could not be verified; uncertain\n");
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
