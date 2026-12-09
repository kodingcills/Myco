/**
 * The fakes that drive an R1 launch end to end (#1091, #1097), shared by the launcher's e2e
 * test and the operator command's test. PLUMBING, NOT EVIDENCE: every row they produce is
 * synthetic. No model, no network, no VM, no container, no paid API.
 *
 * - A synthetic OSWorld checkout at the pinned commit (its files are NOT the pinned ones).
 * - A fake patched runner that holds the launcher's invocation to the committed patch:
 *   - its argparse: every `--myco_*` flag the patch adds, read from the patch file; a missing
 *     required flag or an unknown one exits 2, as argparse does;
 *   - its top-level imports (#1097 F2): every module the patch adds an import of at the top of
 *     the runner, read from the patch file, is imported with the run's staged module directory
 *     first on the search path; one the launch did not stage exits 1, as the real runner fails
 *     at import before any trial;
 *   - then what the patched runner does with the flags: the fleet provider's ledger line, and
 *     one episode of the REAL route built from the route file the launcher passed
 *     (`from_route_file`), imported from the staged module directory and wrapped by the REAL
 *     DONE hook (test/benchmark/osworld_plumbing_seam_check.py, runner mode, with a fake
 *     `claude` and a fake gate server), with OSWorld's outputs under `--result_dir`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PLUMBING_GATE_CODES, PLUMBING_ROUTE_AUDIT } from "../../scripts/osworld-plumbing.ts";
import {
  DESKTOP_LEDGER_ENV,
  RUN_STAMP_ENV,
  type RunnerInvocation,
} from "../../src/benchmark/upstream/launch.ts";
import { OSWORLD_HARNESS, OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";
import {
  evaluateOsworldPlumbingRun,
  PLUMBING_DEFAULT_TASK,
} from "../../src/benchmark/upstream/plumbing.ts";
import { R1_MODEL } from "../../src/benchmark/upstream/prereg.ts";
import {
  DESKTOP_LEDGER_FILE,
  DESKTOP_LEDGER_SCHEMA,
  RUN_STAMP_FILE,
  type RunStamp,
  runStampSha256,
} from "../../src/benchmark/upstream/r1-grade.ts";
import { socketTempDir } from "../helpers/tmp.ts";
import { pinnedImports, pinnedStamp } from "./upstream-fixture.ts";

export const ROOT = resolve(import.meta.dirname, "..", "..");
export const TASK = PLUMBING_DEFAULT_TASK;
export const MODEL = R1_MODEL.id;
export const REGISTERED = `sha256:${"b".repeat(64)}`;
export const IMAGE_REF = `myco-osworld-desktop@sha256:${"a".repeat(64)}`;

const PATCH = readFileSync(
  join(ROOT, "src/gate-hooks/osworld/run_multienv_claude.gate.patch"),
  "utf8",
);
/** The `--myco_*` flags the committed runner patch adds, as its argparse lines define them. */
export const PATCH_FLAGS = [
  ...PATCH.matchAll(/^\+\s*parser\.add_argument\("(--myco_[a-z_]+)",([^\n]*)\)$/gm),
].map((m) => ({ flag: m[1] as string, required: /\brequired=True\b/.test(m[2] as string) }));
/** The import statements the committed runner patch adds at module scope. */
export const PATCH_IMPORTS = [...PATCH.matchAll(/^\+((?:from|import) .+)$/gm)].map(
  (m) => m[1] as string,
);
/** Upstream's own flags the launcher passes (`--headless` takes no value). */
const UPSTREAM_FLAGS = new Set([
  "--provider_name",
  "--headless",
  "--action_space",
  "--observation_type",
  "--model",
  "--max_steps",
  "--result_dir",
  "--specific_task_id",
  "--num_envs",
]);

let n = 0;

/** A synthetic OSWorld checkout at the pinned commit with the plumbing task in its task list. */
export function fakeCheckout(work: string): string {
  const d = join(work, `osworld-${n++}`);
  mkdirSync(join(d, ".git"), { recursive: true });
  writeFileSync(join(d, ".git", "HEAD"), `${OSWORLD_PIN.commit}\n`);
  for (const rel of Object.keys(OSWORLD_HARNESS.files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), `synthetic ${rel}\n`);
  }
  mkdirSync(join(d, "evaluation_examples"));
  writeFileSync(
    join(d, "evaluation_examples", "test_all.json"),
    JSON.stringify({ libreoffice_impress: [TASK], libreoffice_calc: ["other-task"] }),
  );
  return d;
}

/** Parse the runner's argv as the patched runner's argparse would; null when it would exit 2. */
export function patchedArgparse(args: readonly string[]): Map<string, string | true> | null {
  const values = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--headless") {
      values.set(a, true);
      continue;
    }
    const v = args[i + 1];
    if (!a.startsWith("--") || v === undefined || v.startsWith("--")) return null;
    if (!(UPSTREAM_FLAGS.has(a) || PATCH_FLAGS.some((f) => f.flag === a))) return null;
    values.set(a, v);
    i++;
  }
  for (const f of PATCH_FLAGS) if (f.required && !values.has(f.flag)) return null;
  return values;
}

/** The patched runner's top-level imports from the run's module directory; failures by name. */
export function patchImportFailures(
  moduleDir: string,
  imports: readonly string[] = PATCH_IMPORTS,
): string[] {
  const r = spawnSync(
    "python3",
    [
      "-I",
      "-B",
      join(ROOT, "test/benchmark/osworld_runner_imports_check.py"),
      moduleDir,
      ...imports,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  const failed = [...(r.stdout ?? "").matchAll(/^IMPORT_FAILED:(.+)$/gm)].map(
    (m) => m[1] as string,
  );
  if (r.status !== 0 && failed.length === 0) return [`IMPORT_CHECK_ERROR:${r.status}`];
  return failed;
}

/**
 * The fake patched runner: argparse, the patch's imports, the ledger line, one route episode.
 *
 * `socketTmp` is the TMPDIR the route's relay socket dir goes in. A process outside the test
 * worker (the operator command's fake runner process) must pass one its test made; inside the
 * worker each episode gets a fresh one from the temp helper (#1202).
 */
export function patchedRunner(work: string, socketTmp?: string) {
  const relayTmp = () => socketTmp ?? socketTempDir("mrs-");
  const calls: RunnerInvocation[] = [];
  const importFailures: string[][] = [];
  const run = (inv: RunnerInvocation): number => {
    calls.push(inv);
    assert.equal(inv.args[0], "-P");
    assert.equal(inv.args[1], join(inv.cwd, OSWORLD_HARNESS.agentRunner));
    const flags = patchedArgparse(inv.args.slice(2));
    if (flags === null) return 2;
    const moduleDir = (inv.env.PYTHONPATH ?? "").split(":")[0] as string;
    const failed = patchImportFailures(moduleDir);
    importFailures.push(failed);
    if (failed.length > 0) {
      process.stderr.write(`Runner imports failed: ${failed.join(", ")}\n`);
      return 1;
    }
    const get = (f: string) => flags.get(f) as string;
    const taskId = get("--specific_task_id");
    const list = JSON.parse(
      readFileSync(join(inv.cwd, "evaluation_examples", "test_all.json"), "utf8"),
    ) as Record<string, string[]>;
    const domain = Object.keys(list).find((d) => list[d]?.includes(taskId)) as string;
    // The fleet provider: one desktop, the runtime's digest, bound to the stamp's SHA-256.
    writeFileSync(
      inv.env[DESKTOP_LEDGER_ENV] as string,
      `${JSON.stringify({ schema: DESKTOP_LEDGER_SCHEMA, container: "c", imageDigest: REGISTERED, runStamp: inv.env[RUN_STAMP_ENV] })}\n`,
      { flag: "a" },
    );
    // The patched runner: its only agent is the route built from --myco_model_route.
    const fakes = join(work, `fakes-${n++}`);
    mkdirSync(fakes);
    const runnerJson = join(fakes, "runner.json");
    writeFileSync(
      runnerJson,
      JSON.stringify({
        routeFile: get("--myco_model_route"),
        resultDir: get("--result_dir"),
        arm: get("--myco_arm"),
        taskId,
        runId: `${get("--myco_run_prefix")}-${taskId}`,
        modelId: get("--model"),
        domain,
        maxSteps: Number(get("--max_steps")),
        fakesDir: join(fakes, "side"),
      }),
    );
    const done = spawnSync(
      "python3",
      [
        "-I",
        join(ROOT, "test/benchmark/osworld_plumbing_seam_check.py"),
        moduleDir,
        moduleDir,
        "-",
        "pass",
        runnerJson,
      ],
      // The route makes its relay socket dir under TMPDIR: keep it short (#1202).
      { encoding: "utf8", timeout: 90_000, env: { ...process.env, TMPDIR: relayTmp() } },
    );
    assert.equal(done.status, 0, done.stderr);
    const episode = JSON.parse(done.stdout.trim().split("\n").at(-1) ?? "null") as {
      error: unknown;
    };
    assert.equal(episode.error, null);
    return 0;
  };
  return { run, calls, importFailures };
}

export const check = (runDir: string) =>
  evaluateOsworldPlumbingRun(runDir, PLUMBING_GATE_CODES, PLUMBING_ROUTE_AUDIT);

/** A refusal that only says the synthetic checkout is not the pinned harness. */
export const pinCodesOnly = (codes: readonly string[]) =>
  codes.length > 0 &&
  codes.every((c) => c === "IMPORT_SURFACE_MODIFIED" || c.startsWith("HARNESS_FILE_MODIFIED:"));

/**
 * The stamp the launcher computes on the pinned checkout: this launch's stamp, with the pinned
 * harness digests and the pinned checkout listing in place of the synthetic checkout's, and the
 * provider's ledger line bound to it. Everything else (run id, task, arm, result path, staged
 * modules, its place in the run directory) is the launcher's own.
 */
export function asOnPinnedCheckout(runDir: string) {
  const p = join(runDir, RUN_STAMP_FILE);
  const s = JSON.parse(readFileSync(p, "utf8")) as RunStamp & Record<string, unknown>;
  const { imageDigest: _none, ...harness } = pinnedStamp();
  const unsigned = {
    ...s,
    harness,
    imports: { ...s.imports, checkout: pinnedImports().checkout },
  } as Record<string, unknown>;
  delete unsigned.sha256;
  const sha256 = runStampSha256(unsigned as unknown as RunStamp);
  writeFileSync(p, `${JSON.stringify({ ...unsigned, sha256 }, null, 2)}\n`);
  const ledger = join(runDir, DESKTOP_LEDGER_FILE);
  if (!existsSync(ledger)) return;
  writeFileSync(
    ledger,
    readFileSync(ledger, "utf8").replace(/"runStamp":"[0-9a-f]{64}"/g, `"runStamp":"${sha256}"`),
  );
}
