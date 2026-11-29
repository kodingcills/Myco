/**
 * The corrections ON/OFF A/B RUNNER (track E follow-up). Runbook: docs/benchmark/pilot-runbook.md,
 * "Corrections ON/OFF A/B". Pre-registration: docs/benchmark/corrections-ab-prereg.md. The
 * analysis is #547's `scripts/m2-corrections-ab.ts`; `analyze` checks a pack and calls it.
 *
 *   npx tsx scripts/m2-corrections-ab-run.ts prereg-hash
 *   npx tsx scripts/m2-corrections-ab-run.ts plan     --stage 0|1
 *   npx tsx scripts/m2-corrections-ab-run.ts dry-run  --out DIR       SIMULATED, $0, the whole path
 *   npx tsx scripts/m2-corrections-ab-run.ts simulate --stage 0|1 --out DIR [--chunks N]
 *   npx tsx scripts/m2-corrections-ab-run.ts status   --out DIR
 *   npx tsx scripts/m2-corrections-ab-run.ts export   --out DIR --stage 0|1 --to NEW_PACK_DIR
 *   npx tsx scripts/m2-corrections-ab-run.ts check-pack PACK_DIR
 *   npx tsx scripts/m2-corrections-ab-run.ts analyze  --pack PACK_DIR [--stage0-pack PACK_DIR]
 *   npx tsx scripts/m2-corrections-ab-run.ts ack-incident --out DIR --stage 0|1 --incident ID \
 *       --incident-sha256 SHA --operator NAME --statement TEXT
 *   scripts/vm-session.sh -- node --import tsx scripts/m2-corrections-ab-run.ts launch \
 *       --stage 0|1 --out DIR --launch-real-trials --plan-sha256 SHA --plumbing-dir PDIR \
 *       [--token-file PATH]
 *   (#756: `launch` refuses unless PDIR holds a passing Windows-path plumbing check for this
 *   stage's plan hash and the trial base; no A/B plumbing mode exists yet, so a live A/B is
 *   refused until one does.)
 *   scripts/vm-session.sh -- node --import tsx scripts/m2-corrections-ab-run.ts stage0 \
 *       --out DIR [--start-new] --launch-real-trials --plan-sha256 SHA --plumbing-dir PDIR \
 *       [--token-file PATH]
 *   (#676: Stage 0 as one gated, resumable command, `src/pilot/ab-stage0.ts`. `--start-new`
 *   only on an empty or missing DIR, then the same command without it resumes; every `launch
 *   --stage 0` precondition plus no PAUSE file, no unacknowledged incident, a clean checkout
 *   (`git`, untracked files included) whose required checks are green
 *   (`scripts/ci-required-green.ts` through `gh`) and `claude auth status`. A transport-error
 *   writes the stage's PAUSE file and exits 5, or 7 if the usage limit also stopped the run.)
 *
 * `simulate` runs one stage on the fake transport (virtual clock, chunk budget honoured, so
 * pause/resume can be practised). `launch` prints the plan, checks every real-run precondition
 * (`liveAbRefusals`, plus the VM session lock and concurrency 1) and refuses with the reasons;
 * when all hold it runs the stage on the live VM driver (`src/pilot/live-launch.ts`).
 * Exit: 0 ok / complete, 1 failed, 2 usage, 3 refused, 4 paused / incomplete / halted,
 * 5 fail-closed stop (auth, billing/credit/quota, API key; for `stage0` also a transport-error),
 * 6 two identical failures in a row,
 * 7 the subscription's usage limit (stops at once; take it to the lead before resuming).
 * `analyze` exits with #547's code once it ran, 3 when the pack, the pre-registered command or
 * #547 itself is refused.
 *
 * `main` is the whole command; the file runs it when executed, by any path, a symlinked one
 * included (`entryState` compares real paths). When it cannot tell, it exits 1 with
 * `ENTRY_UNDECIDED` and runs nothing; it never exits 0 without running. Tests call `main` with
 * `Stage0CliSeams` for `stage0` only: they may stand in for the VM, its lock, `claude`, the
 * environment, the committed-file preconditions and the stage runner, never for the commit gate
 * (`launchCommit` and `ci-required-green` always run here, against `git` and `gh` on PATH).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AB_DRY_RUN_PLANNER,
  AbRefusal,
  type AbStage,
  abFakeDriver,
  abPlanSha256,
  abSchedule,
  ackIncident,
  analyzeAbPack,
  checkAbPack,
  checkedArmConfigs,
  exportAbPack,
  incidentStatus,
  launchPlanDiff,
  loadPrereg,
  PREREG_JSON,
  PREREG_MD,
  runAbStage,
  sha256File,
  stageProgress,
  stageRoot,
  stageTasks,
} from "../src/pilot/ab.ts";
import { abDryRun } from "../src/pilot/ab-dry-run.ts";
import { type LaunchCommit, runStage0, type Stage0Seams } from "../src/pilot/ab-stage0.ts";
import { configSha256 } from "../src/pilot/config.ts";
import { fakeDriver, virtualClock } from "../src/pilot/dry-run.ts";
import { preflightRefusal, subscriptionPreflight } from "../src/pilot/launch.ts";
import { realLiveDeps } from "../src/pilot/live-deps.ts";
import { type LiveDeps, launchAbLive } from "../src/pilot/live-launch.ts";
import { publishedTasks } from "../src/pilot/reviewed.ts";
import { DEFAULT_REPO, ghCli, requiredGreen } from "./ci-required-green.ts";

class UsageError extends Error {}

const ROOT = resolve(import.meta.dirname, "..");
const SOURCES = ["src/gate/families.ts", "src/gate/calc-document.ts"].map((p) => join(ROOT, p));
const exitFor = (status: string) => (status === "complete" ? 0 : 4);

/**
 * #676's commit gate: HEAD and whether the working tree matches it, untracked files included
 * (ignored ones, such as `runs/`, are not listed by git). `git` from PATH, no shell, a timeout.
 */
export function launchCommit(): LaunchCommit {
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: ROOT, encoding: "utf8", timeout: 10_000 }).trim();
  try {
    return {
      sha: git(["rev-parse", "HEAD"]),
      clean: git(["status", "--porcelain", "--untracked-files=normal"]) === "",
    };
  } catch {
    return { sha: null, clean: false };
  }
}

/** Test seams for `stage0` (see the header). The CLI passes none. */
export interface Stage0CliSeams extends Stage0Seams {
  readonly deps?: Partial<Pick<LiveDeps, "env" | "vmLockOwned" | "vmBackend" | "spawn">>;
}

export interface CliIo {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

const PROCESS_IO: CliIo = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
};

/** The whole command: returns its exit code. */
export async function main(
  argv: readonly string[],
  io: CliIo = PROCESS_IO,
  stage0Seams: Stage0CliSeams = {},
): Promise<number> {
  const [command, ...rest] = argv;
  const flag = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const need = (name: string) => {
    const v = flag(name);
    if (v === undefined) throw new UsageError(`${command} needs ${name}`);
    return v;
  };
  const stageFlag = (): AbStage => {
    const s = need("--stage");
    if (s !== "0" && s !== "1") throw new UsageError(`--stage must be 0 or 1, got ${s}`);
    return Number(s) as AbStage;
  };
  const { out, err } = io;
  const json = (v: unknown) => out(`${JSON.stringify(v, null, 2)}\n`);

  function printPlan(stage: AbStage) {
    const published = publishedTasks(ROOT);
    const loaded = loadPrereg(ROOT);
    const { on, off } = checkedArmConfigs(loaded, stage, published, ROOT);
    const s = loaded.prereg.stages[`${stage}`];
    const tasks = stageTasks(loaded, stage, published);
    const first = published.find((t) => t.taskId === tasks[0]);
    const sha = abPlanSha256(loaded, stage, published);
    json({
      experiment: `corrections ON/OFF A/B, Stage ${stage} (${s.role})`,
      evidenceUse: "experiment-only (never R1 evidence), both arms",
      planSha256: sha,
      prereg: { [PREREG_MD]: loaded.markdownSha256, [PREREG_JSON]: loaded.jsonSha256 },
      pairs: s.pairs,
      seed: s.seed,
      armConfigSha256: { on: configSha256(on), off: configSha256(off) },
      armsIdenticalApartFromCorrections: true,
      launchPlanDiff: first === undefined ? null : launchPlanDiff(on, off, first, ROOT),
      pacing: loaded.prereg.pacing,
      schedule: abSchedule(s.seed, tasks, loaded.prereg.pacing.chunkPairs),
      // The pre-registered command; `analyze` refuses unless it equals what it runs.
      analysis: loaded.prereg.analysis.command,
    });
    return { sha, loaded, published };
  }

  try {
    switch (command) {
      case "prereg-hash": {
        // Both hashes always print, so a disagreement shows which file changed (never just a throw).
        const md = sha256File(join(ROOT, PREREG_MD));
        const js = sha256File(join(ROOT, PREREG_JSON));
        let pinned: unknown = null;
        try {
          pinned = (
            JSON.parse(readFileSync(join(ROOT, PREREG_JSON), "utf8")) as {
              markdownSha256?: unknown;
            }
          ).markdownSha256;
        } catch {
          // An unparseable JSON pins nothing: reported as a disagreement below.
        }
        let problem: string | null = null;
        try {
          loadPrereg(ROOT);
        } catch (error) {
          problem = (error as Error).message;
        }
        json({
          [PREREG_MD]: md,
          [PREREG_JSON]: js,
          jsonPinsMarkdown: pinned === md,
          ...(problem === null ? {} : { jsonPinnedMarkdownSha256: pinned, problem }),
        });
        return problem === null ? 0 : 1;
      }
      case "plan":
        printPlan(stageFlag());
        return 0;
      case "dry-run": {
        const dir = need("--out");
        const r = await abDryRun(ROOT, dir, { log: (l) => err(`${l}\n`) });
        out(
          `SIMULATED corrections A/B dry run (never evidence): ${r.ok ? "every step ok" : "a step FAILED"}\n`,
        );
        json(r);
        return r.ok ? 0 : 1;
      }
      case "simulate": {
        const stage = stageFlag();
        const dir = need("--out");
        const chunks = flag("--chunks");
        const clock = virtualClock(Date.now());
        const r = await runAbStage({
          repoRoot: ROOT,
          published: publishedTasks(ROOT),
          loaded: loadPrereg(ROOT),
          stage,
          outRoot: dir,
          driver: abFakeDriver(fakeDriver()),
          plannerModelId: AB_DRY_RUN_PLANNER,
          oracleSources: SOURCES,
          ...(chunks === undefined ? {} : { maxChunks: Number(chunks) }),
          sleep: clock.sleep,
          now: clock.now,
          log: (l) => err(`${l}\n`),
        });
        out(`SIMULATED corrections A/B, Stage ${stage} (never evidence): ${JSON.stringify(r)}\n`);
        return exitFor(r.status);
      }
      case "status": {
        const dir = need("--out");
        json({
          note: "progress counts only; no p-value before a stage is complete (stopping rule)",
          stage0: stageProgress(dir, 0),
          stage1: stageProgress(dir, 1),
          incidents: [0, 1].flatMap((s) =>
            incidentStatus(stageRoot(dir, s as AbStage)).map((i) => ({ stage: s, ...i })),
          ),
        });
        return 0;
      }
      case "export": {
        const m = exportAbPack(need("--out"), stageFlag(), need("--to"), ROOT);
        json(m);
        return 0;
      }
      case "check-pack": {
        const pack = rest[0];
        if (pack === undefined) throw new UsageError("check-pack needs PACK_DIR");
        const r = checkAbPack(pack, ROOT);
        json(r);
        return r.ok ? 0 : 3;
      }
      case "analyze": {
        const r = analyzeAbPack(need("--pack"), ROOT, flag("--stage0-pack"));
        out(`${r.command}\n`);
        json(r);
        return r.status === "refused" ? 3 : (r.exitCode ?? 1);
      }
      case "ack-incident": {
        const path = ackIncident(stageRoot(need("--out"), stageFlag()), need("--incident"), {
          operator: need("--operator"),
          statement: need("--statement"),
          incidentSha256: need("--incident-sha256"),
        });
        out(`acknowledged: ${path}\n`);
        return 0;
      }
      case "launch": {
        const pre = subscriptionPreflight(Object.keys(process.env));
        if (!pre.ok) {
          err(`${preflightRefusal(pre)}\n`);
          return 3;
        }
        const stage = stageFlag();
        const dir = need("--out");
        const { loaded, published } = printPlan(stage);
        // The same preconditions runAbStage applies to any live run (one source of truth), plus
        // the VM lock and concurrency 1; runAbStage and runPilot re-check them before any trial.
        const r = await launchAbLive(
          {
            loaded,
            stage,
            published,
            outRoot: dir,
            repoRoot: ROOT,
            oracleSources: SOURCES,
            launchRealTrials: rest.includes("--launch-real-trials"),
            planSha256: flag("--plan-sha256"),
            // #756: a passing plumbing check for this stage's plan hash and trial base.
            plumbingDir: flag("--plumbing-dir"),
          },
          realLiveDeps(ROOT, flag("--token-file"), (l) => err(`${l}\n`)),
        );
        if (r.refusals.length > 0)
          err(
            `refusing to launch the corrections A/B:\n${r.refusals.map((x) => `  - ${x}\n`).join("")}`,
          );
        else out(`LIVE corrections A/B, Stage ${stage}: ${JSON.stringify(r.result)}\n`);
        return r.exitCode;
      }
      case "stage0": {
        if (rest.includes("--stage"))
          throw new UsageError("stage0 takes no --stage (it is Stage 0)");
        const { deps: depSeams, ...seams } = stage0Seams;
        const live = {
          ...realLiveDeps(ROOT, flag("--token-file"), (l) => err(`${l}\n`)),
          ...depSeams,
        };
        const pre = subscriptionPreflight(Object.keys(live.env));
        if (!pre.ok) {
          err(`${preflightRefusal(pre)}\n`);
          return 3;
        }
        const dir = need("--out");
        const { loaded, published } = printPlan(0);
        const r = await runStage0(
          {
            loaded,
            published,
            outRoot: dir,
            repoRoot: ROOT,
            oracleSources: SOURCES,
            startNew: rest.includes("--start-new"),
            launchRealTrials: rest.includes("--launch-real-trials"),
            planSha256: flag("--plan-sha256"),
            plumbingDir: flag("--plumbing-dir"),
          },
          {
            ...live,
            // The commit gate: never a seam (see the header).
            launchCommit,
            ciRequiredGreen: (sha) => requiredGreen(sha, DEFAULT_REPO, ghCli),
          },
          seams,
        );
        if (r.refusals.length > 0)
          err(`refusing Stage 0:\n${r.refusals.map((x) => `  - ${x}\n`).join("")}`);
        else
          out(
            `LIVE corrections A/B, Stage 0: ${JSON.stringify({ ...r.result, transportStop: r.transportStop })}\n`,
          );
        return r.exitCode;
      }
      default:
        throw new UsageError(`unknown command ${String(command)}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      err(`m2-corrections-ab-run: ${error.message}\n`);
      return 2;
    }
    if (error instanceof AbRefusal) {
      err(`m2-corrections-ab-run: ${error.message}\n`);
      return 3;
    }
    err(`m2-corrections-ab-run: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * #676 round 3 (D3): whether this file is the process's entry script. Node loads a module at its
 * REAL path, while `process.argv[1]` keeps the path as typed (through any symlinked directory),
 * so both sides are compared as real paths (`argv[1]` also with `.ts` added, for an extensionless
 * path). `undecided` when `argv[1]` names a script but no real path can be read for it or for this
 * module: the caller then fails closed (`entryExit`), never exits 0 without running.
 */
export function entryState(
  moduleUrl: string,
  argv1: string | undefined,
): "main" | "imported" | "undecided" {
  // No script at all (`node -e`, a REPL): this file was imported, not executed.
  if (argv1 === undefined || argv1 === "") return "imported";
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  };
  const self = real(fileURLToPath(moduleUrl));
  if (self === null) return "undecided";
  const typed = resolve(argv1);
  for (const candidate of [typed, `${typed}.ts`]) {
    const r = real(candidate);
    if (r !== null) return r === self ? "main" : "imported";
  }
  return "undecided";
}

/** The process exit for an entry state: `main`'s code, none when imported, 1 when undecided. */
export async function entryExit(
  state: ReturnType<typeof entryState>,
  run: () => Promise<number>,
  err: (s: string) => void,
): Promise<number | undefined> {
  if (state === "main") return run();
  if (state === "imported") return undefined;
  err(
    "m2-corrections-ab-run: ENTRY_UNDECIDED: cannot tell whether this file is the entry script (no real path for process.argv[1]); nothing ran. Run it by its path in the repository\n",
  );
  return 1;
}

const entryCode = await entryExit(
  entryState(import.meta.url, process.argv[1]),
  () => main(process.argv.slice(2)),
  PROCESS_IO.err,
);
if (entryCode !== undefined) process.exitCode = entryCode;
