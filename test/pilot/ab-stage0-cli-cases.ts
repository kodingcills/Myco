/**
 * #676 round 2 (D2): the commit gate's wiring in the REAL `stage0` command (cases registered by
 * `test/pilot/ab-stage0-cases.ts` (run by `test/pilot/ab.test.ts`) through `stage0CliCases`). These tests call the
 * CLI's own entry point (`main` in `scripts/m2-corrections-ab-run.ts`, the function the script
 * runs), so `launchCommit` (real `git` calls) and `ci-required-green` (`requiredGreen` through the
 * real `ghCli`) are the shipped wiring. Only `git` and `gh` themselves are fakes, first on PATH
 * (as `test/ci-required-green.test.ts` does). The seams stand in for what cannot run here: the
 * VM and its lock, `claude auth status`, the committed-file preconditions that refuse today (no
 * lead GO) and the stage runner. The plumbing check (#756) is the real one, against hand-built
 * plumbing directories. No VM, no model, no network, $0.
 */
import { type ChildProcess, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REQUIRED_CHECKS } from "../../scripts/ci-required-green.ts";
import {
  entryExit,
  entryState,
  main,
  type Stage0CliSeams,
} from "../../scripts/m2-corrections-ab-run.ts";
import { abPlanSha256, loadPrereg } from "../../src/pilot/ab.ts";
import type { SpawnFn } from "../../src/pilot/claude-cli.ts";
import { EXIT } from "../../src/pilot/live-launch.ts";
import type { VmBackend } from "../../src/pilot/vm-capture.ts";
import { trapClaude } from "../trap-claude.ts";
import { PUBLISHED, ROOT, tmp } from "./helpers.ts";
import { FIXTURE_TRIAL_BASE, plumbingDir } from "./plumbing-fixture.ts";

const SHA = abPlanSha256(loadPrereg(ROOT), 0, PUBLISHED);
const PLUMBING = plumbingDir(SHA);
const HEAD = "1234567890abcdef1234567890abcdef12345678";
const OTHER = "fedcba0987654321fedcba0987654321fedcba09";

/** The fakes' directory: `gh` and `git` answer from files the test writes, and log their args. */
const BIN = tmp("myco-stage0-cli-bin-");
const F = {
  runs: join(BIN, "runs.json"),
  jobs: join(BIN, "jobs.json"),
  ghExit: join(BIN, "gh-exit"),
  ghLog: join(BIN, "gh.log"),
  head: join(BIN, "head"),
  headExit: join(BIN, "head-exit"),
  status: join(BIN, "status"),
  gitLog: join(BIN, "git.log"),
};
writeFileSync(
  join(BIN, "gh"),
  [
    "#!/bin/sh",
    `echo "$*" >> "${F.ghLog}"`,
    `code=$(cat "${F.ghExit}")`,
    '[ "$code" -eq 0 ] || exit "$code"',
    'case "$*" in',
    `  *"/jobs"*) cat "${F.jobs}" ;;`,
    `  *"/runs"*) cat "${F.runs}" ;;`,
    "  *) exit 9 ;;",
    "esac",
    "",
  ].join("\n"),
);
writeFileSync(
  join(BIN, "git"),
  [
    "#!/bin/sh",
    `echo "$*" >> "${F.gitLog}"`,
    'case "$*" in',
    `  "rev-parse HEAD") code=$(cat "${F.headExit}"); [ "$code" -eq 0 ] || exit "$code"; cat "${F.head}" ;;`,
    `  "status --porcelain --untracked-files=normal") cat "${F.status}" ;;`,
    "  *) exit 9 ;;",
    "esac",
    "",
  ].join("\n"),
);
chmodSync(join(BIN, "gh"), 0o755);
chmodSync(join(BIN, "git"), 0o755);

const run = (id: number, sha = HEAD) => ({
  id,
  head_sha: sha,
  event: "push",
  head_branch: "main",
  path: ".github/workflows/ci.yml",
});
const runs = (...rows: unknown[]) => ({ total_count: rows.length, workflow_runs: rows });
const jobs = (over: Record<string, string> = {}, drop: string[] = []) => {
  const all = REQUIRED_CHECKS.filter((n) => !drop.includes(n)).map((name) => ({
    name,
    status: "completed",
    conclusion: over[name] ?? "success",
  }));
  return { total_count: all.length, jobs: all };
};

/** The world the fakes report: HEAD, the working tree, and the CI answer. */
function world(
  o: {
    head?: string;
    headExit?: number;
    status?: string;
    runs?: unknown;
    jobs?: unknown;
    ghExit?: number;
  } = {},
) {
  writeFileSync(F.head, `${o.head ?? HEAD}\n`);
  writeFileSync(F.headExit, `${o.headExit ?? 0}\n`);
  writeFileSync(F.status, o.status ?? "");
  writeFileSync(F.runs, JSON.stringify(o.runs ?? runs(run(7))));
  writeFileSync(F.jobs, JSON.stringify(o.jobs ?? jobs()));
  writeFileSync(F.ghExit, `${o.ghExit ?? 0}\n`);
}

const lines = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").trim().split("\n") : []);

/** Runs the real `stage0` entry point with seams for everything but the commit gate. */
async function stage0(
  extra: {
    plumbing?: string | null;
    env?: Record<string, string>;
    /** N9: extra (green) fields spread into `deps` and the seams, cast past the type. */
    bypass?: Record<string, unknown>;
  } = {},
) {
  const out = join(tmp("myco-stage0-cli-"), "ab");
  const auth: unknown[] = [];
  const ran: unknown[] = [];
  let vmBuilt = 0;
  const spawn: SpawnFn = (command, args) => {
    auth.push([command, ...args]);
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    Object.assign(child, { kill: () => true });
    setImmediate(() => child.emit("close", 0, null));
    return child;
  };
  const seams: Stage0CliSeams = {
    ...(extra.bypass as object),
    deps: {
      env: { PATH: process.env.PATH ?? "", HOME: "/h", ...extra.env },
      vmLockOwned: () => true,
      vmBackend: () => {
        vmBuilt++;
        return {} as VmBackend;
      },
      spawn,
      ...(extra.bypass as object),
    },
    // Today's committed preconditions refuse (no lead GO); the flag and plan sha stay checked.
    refusals: (o) =>
      [
        o.launchRealTrials !== true ? "needs --launch-real-trials" : null,
        o.liveLaunchSha256 !== SHA ? "needs the plan sha" : null,
      ].filter((x): x is string => x !== null),
    runStage: async (o) => {
      ran.push(o.stage);
      return {
        status: "complete",
        reason: null,
        stage: 0,
        chunksRun: 1,
        chunksDone: 1,
        chunks: 1,
        stopCode: null,
      };
    },
  };
  const plumbing = extra.plumbing === undefined ? PLUMBING : extra.plumbing;
  const argv = [
    "stage0",
    "--out",
    out,
    "--start-new",
    "--launch-real-trials",
    "--plan-sha256",
    SHA,
    ...(plumbing === null ? [] : ["--plumbing-dir", plumbing]),
  ];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await main(argv, { out: (s) => stdout.push(s), err: (s) => stderr.push(s) }, seams);
  return {
    code,
    stderr: stderr.join(""),
    stdout: stdout.join(""),
    auth,
    ran,
    vmBuilt: () => vmBuilt,
  };
}

/** A refusal by the commit gate: exit 3, the code, and no `claude`, VM or stage run. */
function expectCommitRefusal(r: Awaited<ReturnType<typeof stage0>>, code: RegExp) {
  expect(r.code, r.stderr).toBe(EXIT.refused);
  expect(r.stderr).toMatch(code);
  expect(r.auth).toEqual([]);
  expect(r.vmBuilt()).toBe(0);
  expect(r.ran).toEqual([]);
}

/**
 * The cases, registered by `test/pilot/ab-stage0-cases.ts` (a helper module, not a test file of
 * its own, so the related-test set of `src/pilot/runner.ts` stays within ci-plan's budget). The
 * fakes go first on PATH for this block only.
 */
export function stage0CliCases(): void {
  describe("the real stage0 entry point, fake gh and git first on PATH (#676 round 2, D2)", () => {
    let savedPath: string | undefined;
    beforeAll(() => {
      savedPath = process.env.PATH;
      process.env.PATH = `${BIN}:${savedPath ?? "/usr/bin:/bin"}`;
    });
    afterAll(() => {
      process.env.PATH = savedPath;
    });
    beforeEach(() => {
      rmSync(F.ghLog, { force: true });
      rmSync(F.gitLog, { force: true });
      world();
    });
    commitGateCases();
    seamBypassCases();
    plumbingCases();
  });
  entryCases();
}

/**
 * N9 (round 2's seam-bypass probe, mutant W17): seams that try to replace the commit gate, cast
 * past the type, under `deps` and at the top level. The gate still asks the fake `git` and `gh`.
 */
function seamBypassCases(): void {
  describe("stage0 CLI: no seam replaces the commit gate (N9)", () => {
    const green = {
      launchCommit: () => ({ sha: "a".repeat(40), clean: true }),
      ciRequiredGreen: async () => ({ green: true, codes: [] }),
      requiredGreen: async () => ({ green: true, codes: [], runId: 1, checks: {} }),
    };
    for (const [name, world_, code] of [
      [
        "a red check",
        { jobs: jobs({ "check (ubuntu-latest)": "failure" }) },
        new RegExp(`STAGE0_CI_NOT_GREEN: ${HEAD}: NOT_SUCCESS check \\(ubuntu-latest\\)=failure`),
      ],
      ["a dirty tree", { status: " M src/x.ts\n" }, /STAGE0_TREE_DIRTY: /],
      ["an unreadable HEAD", { headExit: 128 }, /STAGE0_COMMIT_UNREADABLE: /],
      ["a failed gh", { ghExit: 1 }, new RegExp(`STAGE0_CI_LOOKUP_FAILED: ${HEAD}`)],
    ] as const)
      it(`green seams under deps and at the top level still refuse on ${name}`, async () => {
        world(world_);
        const r = await stage0({ bypass: green });
        expectCommitRefusal(r, code);
        expect(lines(F.gitLog)[0]).toBe("rev-parse HEAD");
      });
  });
}

const stage0Trap = trapClaude("myco-stage0-cli-trap-");

/** A symlink to the repository: a path through a symlinked directory (D3). */
const LINK = join(tmp("myco-stage0-link-"), "repo");
symlinkSync(ROOT, LINK, "dir");
const SCRIPT = join(ROOT, "scripts", "m2-corrections-ab-run.ts");
const LINKED_SCRIPT = join(LINK, "scripts", "m2-corrections-ab-run.ts");

/**
 * `node --import tsx <path> ...args`, the runbook's form, with a timeout, VITEST=1 and the trap
 * `claude` first on PATH (#604 F3).
 */
const nodeCli = (script: string, args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", script, ...args], {
    cwd: ROOT,
    env: stage0Trap.env({ HOME: tmp("myco-stage0-home-"), VITEST: "1" }),
    encoding: "utf8",
    timeout: 45_000,
    killSignal: "SIGKILL",
  });

/**
 * D3 (round 3): the script runs `main` when executed by any path, a symlinked one included, and
 * never exits 0 without running when it cannot tell.
 */
function entryCases(): void {
  describe("the script runs when executed through a symlinked directory (D3)", () => {
    const url = pathToFileURL(SCRIPT).href;

    it("entryState: the real path, a symlinked path and an extensionless path are the entry", () => {
      expect(realpathSync(LINKED_SCRIPT)).toBe(realpathSync(SCRIPT));
      expect(LINKED_SCRIPT).not.toBe(SCRIPT);
      expect(entryState(url, SCRIPT)).toBe("main");
      expect(entryState(url, LINKED_SCRIPT)).toBe("main");
      expect(entryState(url, LINKED_SCRIPT.replace(/\.ts$/, ""))).toBe("main");
      // A module reached through the symlink is the same file as well.
      expect(entryState(pathToFileURL(LINKED_SCRIPT).href, SCRIPT)).toBe("main");
    });

    // #801: one policy with scripts/entry-point.ts. No argv[1] (`node -e`, a REPL) is undecided,
    // not imported: an import there must not exit 0 without running.
    it("entryState: another script is an import; no argv[1] or an unreadable one is undecided", () => {
      expect(entryState(url, join(ROOT, "scripts", "ci-required-green.ts"))).toBe("imported");
      expect(entryState(url, undefined)).toBe("undecided");
      expect(entryState(url, "")).toBe("undecided");
      expect(entryState(url, join(tmp(), "missing", "m2-corrections-ab-run.ts"))).toBe("undecided");
      expect(entryState(pathToFileURL(join(tmp(), "gone.ts")).href, SCRIPT)).toBe("undecided");
    });

    it("entryExit: runs main for the entry, nothing for an import, and exits 1 (never 0) when undecided", async () => {
      const ran: string[] = [];
      const errs: string[] = [];
      const run = async () => {
        ran.push("main");
        return 4;
      };
      expect(await entryExit("main", run, (s) => errs.push(s))).toBe(4);
      expect(ran).toEqual(["main"]);
      expect(await entryExit("imported", run, (s) => errs.push(s))).toBeUndefined();
      expect(errs).toEqual([]);
      expect(await entryExit("undecided", run, (s) => errs.push(s))).toBe(1);
      expect(ran).toEqual(["main"]);
      expect(errs.join("")).toMatch(/^m2-corrections-ab-run: ENTRY_UNDECIDED: .*nothing ran/);
    });

    it("stage0 through a symlinked directory runs: usage, exit 2", { timeout: 60_000 }, () => {
      const r = nodeCli(LINKED_SCRIPT, ["stage0", "--stage", "1", "--out", tmp()]);
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toMatch(/stage0 takes no --stage \(it is Stage 0\)/);
    });

    it("check-pack on a nonexistent pack through a symlinked directory: refused, exit 3", {
      timeout: 60_000,
    }, () => {
      const r = nodeCli(LINKED_SCRIPT, ["check-pack", join(tmp(), "nonexistent")]);
      expect(r.status, r.stderr).toBe(3);
      expect(JSON.parse(r.stdout).ok).toBe(false);
    });
  });
}

function commitGateCases(): void {
  describe("stage0 CLI: the commit gate is wired to git and ci-required-green", () => {
    it("green and clean: the gate asks gh about HEAD's sha and lets the stage run", async () => {
      const r = await stage0();
      expect(r.code, r.stderr).toBe(EXIT.complete);
      expect(r.ran).toEqual([0]);
      expect(r.auth).toEqual([["claude", "auth", "status"]]);
      expect(lines(F.gitLog)).toEqual([
        "rev-parse HEAD",
        "status --porcelain --untracked-files=normal",
      ]);
      const gh = lines(F.ghLog);
      expect(gh).toHaveLength(2);
      expect(gh[0]).toContain(`head_sha=${HEAD}`);
      expect(gh[0]).toContain("event=push");
      expect(gh[0]).toContain("branch=main");
      expect(gh[1]).toContain("actions/runs/7/jobs");
    });

    it("refuses when a required check is red", async () => {
      world({ jobs: jobs({ "check (ubuntu-latest)": "failure" }) });
      const r = await stage0();
      expectCommitRefusal(
        r,
        new RegExp(`STAGE0_CI_NOT_GREEN: ${HEAD}: NOT_SUCCESS check \\(ubuntu-latest\\)=failure`),
      );
    });

    it("refuses when a required check is missing", async () => {
      world({ jobs: jobs({}, ["secret scan (gitleaks)"]) });
      const r = await stage0();
      expectCommitRefusal(
        r,
        new RegExp(`STAGE0_CI_NOT_GREEN: ${HEAD}: MISSING secret scan \\(gitleaks\\)`),
      );
    });

    it("refuses when the only CI result is stale (another commit's run)", async () => {
      world({ runs: runs(run(8, OTHER)) });
      const r = await stage0();
      expectCommitRefusal(r, new RegExp(`STAGE0_CI_NOT_GREEN: ${HEAD}: RUN_NOT_FOUND`));
    });

    it("refuses when there is no CI result at all", async () => {
      world({ runs: runs() });
      const r = await stage0();
      expectCommitRefusal(r, new RegExp(`STAGE0_CI_NOT_GREEN: ${HEAD}: RUN_NOT_FOUND`));
    });

    it("refuses when the gh lookup fails", async () => {
      world({ ghExit: 1 });
      const r = await stage0();
      expectCommitRefusal(r, new RegExp(`STAGE0_CI_LOOKUP_FAILED: ${HEAD}`));
    });

    it("refuses a dirty tree: a modified file, a staged file, or an untracked file", async () => {
      for (const status of [" M src/x.ts\n", "A  src/y.ts\n", "?? notes.txt\n"]) {
        world({ status });
        const r = await stage0();
        expectCommitRefusal(
          r,
          new RegExp(`STAGE0_TREE_DIRTY: the working tree differs from ${HEAD}`),
        );
      }
    });

    it("refuses when HEAD cannot be read, and asks gh nothing", async () => {
      world({ headExit: 128 });
      const r = await stage0();
      expectCommitRefusal(r, /STAGE0_COMMIT_UNREADABLE: /);
      expect(lines(F.ghLog)).toEqual([]);
    });
  });
}

function plumbingCases(): void {
  describe("stage0 CLI: a Windows live stage needs a passing plumbing check for this plan and snapshot", () => {
    for (const [name, plumbing, why] of [
      ["no plumbing directory", null, /no plumbing check: run one Windows trial in plumbing mode/],
      [
        "a plumbing check for another plan hash",
        plumbingDir("e".repeat(64)),
        new RegExp(`the plumbing check is for plan e{64}, not this launch's plan ${SHA}`),
      ],
      [
        "a plumbing check on another trial snapshot",
        plumbingDir(SHA, { trialBase: "trial-base-v1" }),
        new RegExp(
          `the plumbing check ran on trial base trial-base-v1, not this launch's ${FIXTURE_TRIAL_BASE}`,
        ),
      ],
      [
        "a failing plumbing check",
        plumbingDir(SHA, { faulted: true }),
        /the plumbing check does not pass \(/,
      ],
    ] as const)
      it(`refuses on ${name}, before git, gh, claude, the VM or the stage`, async () => {
        expect(FIXTURE_TRIAL_BASE).not.toBe("trial-base-v1");
        const r = await stage0({ plumbing });
        expect(r.code, r.stderr).toBe(EXIT.refused);
        expect(r.stderr).toMatch(why);
        expect(lines(F.gitLog)).toEqual([]);
        expect(lines(F.ghLog)).toEqual([]);
        expect(r.auth).toEqual([]);
        expect(r.vmBuilt()).toBe(0);
        expect(r.ran).toEqual([]);
      });

    it("refuses a snapshot override in the environment (MYCO_TRIAL_SNAPSHOT)", async () => {
      const r = await stage0({ env: { MYCO_TRIAL_SNAPSHOT: FIXTURE_TRIAL_BASE } });
      expect(r.code, r.stderr).toBe(EXIT.refused);
      expect(r.stderr).toMatch(/MYCO_TRIAL_SNAPSHOT is set/);
      expect(lines(F.ghLog)).toEqual([]);
      expect(r.ran).toEqual([]);
    });
  });
}
