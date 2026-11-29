/**
 * #676 round 2 (D2): the commit gate's wiring in the REAL `stage0` command (cases registered by
 * `test/pilot/ab-stage0.test.ts` through `stage0CliCases`). These tests call the
 * CLI's own entry point (`main` in `scripts/m2-corrections-ab-run.ts`, the function the script
 * runs), so `launchCommit` (real `git` calls) and `ci-required-green` (`requiredGreen` through the
 * real `ghCli`) are the shipped wiring. Only `git` and `gh` themselves are fakes, first on PATH
 * (as `test/ci-required-green.test.ts` does). The seams stand in for what cannot run here: the
 * VM and its lock, `claude auth status`, the committed-file preconditions that refuse today (no
 * lead GO) and the stage runner. The plumbing check (#756) is the real one, against hand-built
 * plumbing directories. No VM, no model, no network, $0.
 */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REQUIRED_CHECKS } from "../../scripts/ci-required-green.ts";
import { main, type Stage0CliSeams } from "../../scripts/m2-corrections-ab-run.ts";
import { abPlanSha256, loadPrereg } from "../../src/pilot/ab.ts";
import type { SpawnFn } from "../../src/pilot/claude-cli.ts";
import { EXIT } from "../../src/pilot/live-launch.ts";
import type { VmBackend } from "../../src/pilot/vm-capture.ts";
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
async function stage0(extra: { plumbing?: string | null; env?: Record<string, string> } = {}) {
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
    deps: {
      env: { PATH: process.env.PATH ?? "", HOME: "/h", ...extra.env },
      vmLockOwned: () => true,
      vmBackend: () => {
        vmBuilt++;
        return {} as VmBackend;
      },
      spawn,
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
 * The cases, registered by `test/pilot/ab-stage0.test.ts` (a helper module, not a test file of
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
    plumbingCases();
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
