/**
 * R1 grader path (gap item 2 of the lead's 13:55Z ruling): ground truth is OSWorld's own
 * `DesktopEnv.evaluate()` at the pin, run inside OSWorld's runner, which writes its score to
 * `result.txt`. Myco only reads that score, and refuses a run whose harness is not the pinned
 * one. It never stands in for a getter, runs a postconfig or calls a metric itself.
 *
 * With MYCO_UPSTREAM_OSWORLD (the upstream CI job), it also checks the pinned harness hashes
 * against a fresh clone, that `run_single_example` calls `env.evaluate()` and writes its
 * return value to result.txt, and that the documented runner patch applies and yields the
 * pinned patched digest. test/benchmark/osworld-gate-hook.test.ts drives the real loop.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/benchmark/upstream/import.ts";
import { checkoutImportSurface } from "../../src/benchmark/upstream/launch.ts";
import {
  MYCO_FLEET,
  OSWORLD_DONE_HOOK_SHA256,
  OSWORLD_HARNESS,
  OSWORLD_PIN,
  OSWORLD_ROUTE_MODULES,
} from "../../src/benchmark/upstream/pins.ts";
import {
  DONE_HOOK,
  gradeR1Example,
  type HarnessStamp,
  harnessStampProblems,
  IMPORT_LAYOUT,
  importSurfaceProblems,
  importSurfaceSha256,
  OSWORLD_EVALUATE_GRADER,
  ROUTE_MODULES,
  readExampleFiles,
  SETUP_INVALID_CODE,
  STAGED_MODULES,
  setupInvalidRecorded,
  stampHarness,
} from "../../src/benchmark/upstream/r1-grade.ts";
import {
  DONE_HOOK_NAME,
  DONE_HOOK_REL,
  EXTRA_MODULE_PINS,
  pinnedStamp,
} from "./upstream-fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const OSW = process.env.MYCO_UPSTREAM_OSWORLD;
const REQUIRED = process.env.MYCO_UPSTREAM_REQUIRED === "1";
const PATCH = join(ROOT, "src/gate-hooks/osworld/run_multienv_claude.gate.patch");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** The stamp of a run on the pinned harness with the documented patches, on the fleet. */
const PINNED: HarnessStamp = pinnedStamp();
const PROVIDER_PATCH = join(ROOT, "src/benchmark/upstream/fleet/desktop_env_providers.patch");
/** The digest the pinned stamp's desktops ran, taken as the pre-registered one. */
const REGISTERED = PINNED.imageDigest as string;
const slidePane = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf";
const autoRecovery = "2cd43775-7085-45d8-89fa-9e35c0a915cf";
const grade = (
  resultTxt: string | null,
  stamp = PINNED,
  trajJsonl: string | null = null,
  taskId = slidePane,
) =>
  gradeR1Example({
    taskId,
    stamp,
    files: { resultTxt, trajJsonl },
    registeredImageDigest: REGISTERED,
  });

describe("R1 grader: reads the score OSWorld's own evaluate path wrote", () => {
  it("is stamped with the upstream evaluate path at the pinned commit", () => {
    expect(grade("1.0\n").graderVersion).toBe(OSWORLD_EVALUATE_GRADER);
    expect(OSWORLD_EVALUATE_GRADER).toBe(`osworld-desktopenv-evaluate@${OSWORLD_PIN.commit}`);
    expect(OSWORLD_HARNESS.grader).toBe("desktop_env/desktop_env.py#DesktopEnv.evaluate");
  });

  it("maps upstream's score: exactly 1.0 passes, any other finite score fails", () => {
    expect(grade("1.0\n")).toMatchObject({ status: "pass", upstreamScore: 1 });
    expect(grade("1\n")).toMatchObject({ status: "pass", upstreamScore: 1 });
    expect(grade("0.0\n")).toMatchObject({ status: "fail", upstreamScore: 0 });
    expect(grade("0.5\n")).toMatchObject({ status: "fail", upstreamScore: 0.5 });
    expect(grade("0.9999\n").status).toBe("fail");
  });

  it("#1148: a missing result whose traj.jsonl records the shared setup's abort is SETUP_INVALID, not RESULT_MISSING", () => {
    // What the pinned runner's task handler appends when prepare_slide_pane raises
    // SetupInvalid("SETUP_INVALID: <stage>"): {"Error": f"{domain}/{example_id} - {e}"}.
    const error = (stage: string, taskId = slidePane, domain = "libreoffice_impress") =>
      `${domain}/${taskId} - SETUP_INVALID: ${stage}`;
    const record = (message: string) => `${JSON.stringify({ Error: message })}\n`;
    const setupError = error("reopened hidden pane");
    const setupInvalid = record(setupError);
    expect(SETUP_INVALID_CODE).toBe("SETUP_INVALID");
    for (const stage of [
      "stock setup",
      "initial hidden pane",
      "clean close",
      "reopen",
      "template picker dismissal",
      "reopened hidden pane",
      "explicit persisted ImpressView=false",
    ]) {
      expect(grade(null, PINNED, record(error(stage))), stage).toMatchObject({
        status: "ungradable",
        upstreamScore: null,
        codes: ["SETUP_INVALID"],
      });
    }
    // Neither a result nor a SETUP_INVALID record: RESULT_MISSING, as before.
    expect(grade(null, PINNED, null).codes).toEqual(["RESULT_MISSING"]);
    expect(grade(null, PINNED, record("RuntimeError: boom")).codes).toEqual(["RESULT_MISSING"]);
    // A result is graded as before, whatever traj.jsonl says.
    expect(grade("1.0\n", PINNED, setupInvalid)).toMatchObject({
      status: "pass",
      codes: ["UPSTREAM_EVALUATE_PASS"],
    });
    expect(grade("0\n", PINNED, setupInvalid).status).toBe("fail");
    // Only the runner's own record for this task, as the file's last line, counts.
    for (const [label, traj, taskId] of [
      ["another task", record(error("reopened hidden pane", autoRecovery))],
      ["unregistered setup", record(error("reopened hidden pane", autoRecovery)), autoRecovery],
      ["copied setup record", setupInvalid, autoRecovery],
      ["other domain", record(error("reopened hidden pane", slidePane, "libreoffice_calc"))],
      ["other case", record(error("reopened hidden pane", slidePane, "LibreOffice_Impress"))],
      ["followed by a step", `${setupInvalid}{"action":"DONE"}\n`],
      ["followed by malformed JSON", `${setupInvalid}{\n`],
      ["no stage", record(error(""))],
      ["whitespace-only stage", record(error(" \t"))],
      ["unknown stage", record(error("wrong stage"))],
      ["stage with suffix", record(error("reopened hidden pane "))],
      ["not the Error key", JSON.stringify({ error: setupError })],
      ["an extra key", JSON.stringify({ Error: setupError, x: 1 })],
      ["duplicate Error", `{"Error":"other","Error":${JSON.stringify(setupError)}}`],
      ["invalid JSON whitespace", `\u00a0${setupInvalid}`],
      ["no domain", record(`${slidePane} - SETUP_INVALID: reopened hidden pane`)],
      ["not JSON", "SETUP_INVALID: x\n"],
    ] as const) {
      expect(grade(null, PINNED, traj, taskId), label).toMatchObject({
        status: "ungradable",
        upstreamScore: null,
        codes: ["RESULT_MISSING"],
      });
    }
    expect(setupInvalidRecorded(`\n${setupInvalid}\n\n`, slidePane)).toBe(true);
    // A harness problem still comes first: the setup record never masks it.
    const modified = { ...PINNED, commit: "0".repeat(40) };
    expect(grade(null, modified, setupInvalid).codes).toEqual(["HARNESS_COMMIT_MISMATCH"]);
  });

  it("is ungradable, never a pass, when upstream wrote no score or not one number", () => {
    expect(grade(null)).toMatchObject({ status: "ungradable", codes: ["RESULT_MISSING"] });
    for (const bad of ["", "nan\n", "inf\n", "1.0 1.0\n", "pass\n", "1.0\nextra\n"])
      expect(grade(bad), JSON.stringify(bad)).toMatchObject({
        status: "ungradable",
        codes: ["RESULT_UNPARSEABLE"],
      });
  });

  it("refuses a run whose harness is not the pinned one: other commit, repo, modified or missing file, unpatched runner", () => {
    const withFile = (rel: string, digest: string | undefined): HarnessStamp => {
      const files: Record<string, string> = { ...PINNED.files };
      if (digest === undefined) delete files[rel];
      else files[rel] = digest;
      return { ...PINNED, files };
    };
    const cases: [HarnessStamp, string][] = [
      [{ ...PINNED, commit: "0".repeat(40) }, "HARNESS_COMMIT_MISMATCH"],
      [{ ...PINNED, repo: "https://github.com/someone/OSWorld" }, "HARNESS_REPO_MISMATCH"],
      [
        withFile("desktop_env/desktop_env.py", "0".repeat(64)),
        "HARNESS_FILE_MODIFIED:desktop_env/desktop_env.py",
      ],
      [withFile("lib_run_single.py", undefined), "HARNESS_FILE_MISSING:lib_run_single.py"],
      [
        withFile(OSWORLD_HARNESS.agentRunner, OSWORLD_HARNESS.files[OSWORLD_HARNESS.agentRunner]),
        `HARNESS_FILE_MODIFIED:${OSWORLD_HARNESS.agentRunner}`,
      ],
      // The provider registration patch must be applied, and nothing else changed.
      [
        withFile(
          "desktop_env/providers/__init__.py",
          OSWORLD_HARNESS.files["desktop_env/providers/__init__.py"],
        ),
        "HARNESS_FILE_MODIFIED:desktop_env/providers/__init__.py",
      ],
      [
        withFile("desktop_env/server/main.py", "1".repeat(64)),
        "HARNESS_FILE_MODIFIED:desktop_env/server/main.py",
      ],
      // B3 at grading level: every row runs on the Myco fleet provider, one pinned image, the
      // pinned fleet files.
      [{ ...PINNED, provider: "vmware" }, "HARNESS_PROVIDER_MISMATCH"],
      [{ ...PINNED, provider: "utm-reference" }, "HARNESS_PROVIDER_MISMATCH"],
      [{ ...PINNED, imageDigest: null }, "HARNESS_IMAGE_NOT_PINNED"],
      [{ ...PINNED, imageDigest: "myco-osworld-desktop:local" }, "HARNESS_IMAGE_NOT_PINNED"],
      [
        { ...PINNED, fleetFiles: { ...PINNED.fleetFiles, [MYCO_FLEET.adapter]: "2".repeat(64) } },
        `FLEET_FILE_MODIFIED:${MYCO_FLEET.adapter}`,
      ],
      [
        { ...PINNED, fleetFiles: { ...PINNED.fleetFiles, [MYCO_FLEET.image]: undefined as never } },
        `FLEET_FILE_MISSING:${MYCO_FLEET.image}`,
      ],
    ];
    for (const [stamp, code] of cases) {
      expect(harnessStampProblems(stamp), code).toContain(code);
      expect(grade("1.0\n", stamp), code).toMatchObject({
        status: "ungradable",
        upstreamScore: null,
      });
    }
    expect(harnessStampProblems(PINNED)).toEqual([]);
    expect(grade("1.0\n")).toMatchObject({ status: "pass", imageDigest: REGISTERED });
    // The parity reference stamp is checked against its own provider and files.
    expect(harnessStampProblems(pinnedStamp("utm-reference"), "utm-reference")).toEqual([]);
    expect(harnessStampProblems(pinnedStamp("utm-reference"))).toContain(
      "HARNESS_PROVIDER_MISMATCH",
    );
  });

  it("#759: refuses a stamp whose image digest differs from the pre-registered one, or has none; accepts the matching digest", () => {
    const other = `sha256:${"c".repeat(64)}`;
    const mismatched = { ...PINNED, imageDigest: other };
    expect(harnessStampProblems(mismatched, "myco-fleet", REGISTERED)).toEqual([
      "HARNESS_IMAGE_NOT_REGISTERED",
    ]);
    expect(grade("1.0\n", mismatched)).toMatchObject({
      status: "ungradable",
      upstreamScore: null,
      imageDigest: other,
      codes: ["HARNESS_IMAGE_NOT_REGISTERED"],
    });
    for (const missing of [null, undefined, "", "sha256:abc"]) {
      const stamp = { ...PINNED, imageDigest: missing as string | null };
      expect(grade("1.0\n", stamp), String(missing)).toMatchObject({
        status: "ungradable",
        imageDigest: missing === null || missing === undefined ? null : missing,
        codes: ["HARNESS_IMAGE_NOT_PINNED"],
      });
    }
    expect(harnessStampProblems(PINNED, "myco-fleet", REGISTERED)).toEqual([]);
    expect(grade("1.0\n")).toMatchObject({ status: "pass", codes: ["UPSTREAM_EVALUATE_PASS"] });
    // A pre-registration whose digest is still PENDING grades nothing.
    const pending = gradeR1Example({
      taskId: "t",
      stamp: { ...PINNED, imageDigest: "PENDING: built later" },
      files: { resultTxt: "1.0\n", trajJsonl: null },
      registeredImageDigest: "PENDING: built later",
    });
    expect(pending.status).toBe("ungradable");
    expect(pending.codes).toEqual(["HARNESS_IMAGE_NOT_PINNED", "REGISTERED_IMAGE_NOT_PINNED"]);
  });

  it("pins every harness file the rulings name: runner, loop, agent, environment, controllers, provider registry, controller server", () => {
    expect(Object.keys(OSWORLD_HARNESS.files).sort()).toEqual([
      "desktop_env/controllers/python.py",
      "desktop_env/controllers/setup.py",
      "desktop_env/desktop_env.py",
      "desktop_env/providers/__init__.py",
      "desktop_env/providers/base.py",
      "desktop_env/server/__init__.py",
      "desktop_env/server/main.py",
      "desktop_env/server/pyxcursor.py",
      "desktop_env/server/screen_recording.py",
      "lib_run_single.py",
      "mm_agents/anthropic/main.py",
      "mm_agents/anthropic/utils.py",
      "scripts/python/run_multienv_claude.py",
    ]);
    expect(Object.keys(OSWORLD_HARNESS.patchedFiles).sort()).toEqual([
      "desktop_env/desktop_env.py",
      "desktop_env/providers/__init__.py",
      "lib_run_single.py",
      "scripts/python/run_multienv_claude.py",
    ]);
    expect(OSWORLD_HARNESS.patchedFiles[OSWORLD_HARNESS.agentRunner]).toBe(
      OSWORLD_HARNESS.patchedAgentRunnerSha256,
    );
    const none = () => null;
    const run = { provider: "myco-fleet", imageDigest: null, readRepoFile: none };
    expect(stampHarness(OSWORLD_PIN.commit, none, run).files).toEqual({});
    const bytes = new TextEncoder().encode("x");
    expect(stampHarness(OSWORLD_PIN.commit, () => bytes, run).files["lib_run_single.py"]).toBe(
      sha256Hex(bytes),
    );
    // stampHarness hashes the fleet files from the repo; the result equals the pins.
    const fromRepo = stampHarness(OSWORLD_PIN.commit, none, {
      provider: "myco-fleet",
      imageDigest: null,
      readRepoFile: (rel) => readFileSync(join(ROOT, rel)),
    });
    expect(fromRepo.fleetFiles).toEqual(MYCO_FLEET.files);
  });

  it("records the last action upstream logged, from traj.jsonl", () => {
    const traj = (action: unknown) => `${JSON.stringify({ step_num: 1, action })}\n`;
    expect(grade("1.0\n", PINNED, traj({ action_type: "DONE" })).lastAction).toBe("DONE");
    expect(grade("0\n", PINNED, traj("FAIL")).lastAction).toBe("FAIL");
    expect(grade("0\n", PINNED, traj({ command: "pyautogui.click(1, 2)\nx" })).lastAction).toBe(
      "pyautogui.click(1, 2)",
    );
    expect(grade("0\n", PINNED, "not json\n").lastAction).toBeNull();
  });

  it("reads result.txt and traj.jsonl from an example result directory", () => {
    const d = mkdtempSync(join(tmpdir(), "r1-grade-"));
    dirs.push(d);
    expect(readExampleFiles(d)).toEqual({ resultTxt: null, trajJsonl: null });
    expect(grade(readExampleFiles(d).resultTxt).codes).toEqual(["RESULT_MISSING"]);
    writeFileSync(join(d, "result.txt"), "1.0\n");
    writeFileSync(join(d, "traj.jsonl"), '{"action":"DONE"}\n');
    expect(readExampleFiles(d)).toEqual({ resultTxt: "1.0\n", trajJsonl: '{"action":"DONE"}\n' });
  });

  it("never evaluates anything itself: no MOCK metric runner, no process, no getter", () => {
    const code = readFileSync(join(ROOT, "src/benchmark/upstream/r1-grade.ts"), "utf8").replace(
      /^\s*(\/\/|\*|\/\*\*).*$/gm,
      "",
    );
    const imports = [...code.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["./import.ts", "./pins.ts", "node:fs", "node:path"]);
    expect(code).not.toMatch(/evaluate\.ts|child_process|spawn|run_upstream_metric|getter|python/i);
  });
});

describe.runIf(Boolean(OSW) || REQUIRED)("against a fresh OSWorld clone at the pin", () => {
  const root = OSW as string;
  const read = (rel: string) => readFileSync(join(root, rel));

  it("every pinned harness file matches the clone byte for byte", () => {
    const stamp = stampHarness(OSWORLD_PIN.commit, (rel) => read(rel), {
      provider: "myco-fleet",
      imageDigest: null,
      readRepoFile: () => null,
    });
    expect(stamp.files).toEqual(OSWORLD_HARNESS.files);
  });

  it("the provider registration patch applies to the pinned files, yields the pinned patched digests, and leaves DesktopEnv.evaluate byte-identical", () => {
    const d = mkdtempSync(join(tmpdir(), "provider-patch-"));
    dirs.push(d);
    for (const rel of ["desktop_env/desktop_env.py", "desktop_env/providers/__init__.py"]) {
      mkdirSync(join(d, rel, ".."), { recursive: true });
      copyFileSync(join(root, rel), join(d, rel));
    }
    const applied = spawnSync("git", ["apply", PROVIDER_PATCH], { cwd: d, encoding: "utf8" });
    expect(applied.status, applied.stderr).toBe(0);
    for (const rel of ["desktop_env/desktop_env.py", "desktop_env/providers/__init__.py"])
      expect(sha256Hex(readFileSync(join(d, rel))), rel).toBe(OSWORLD_HARNESS.patchedFiles[rel]);
    const evaluate = (src: string) =>
      src.slice(src.indexOf("    def evaluate(self):"), src.indexOf("    def render(self"));
    const before = evaluate(read("desktop_env/desktop_env.py").toString("utf8"));
    expect(before.length).toBeGreaterThan(500);
    expect(evaluate(readFileSync(join(d, "desktop_env/desktop_env.py"), "utf8"))).toBe(before);
  });

  it("run_single_example calls env.evaluate() after the loop and writes that value to result.txt (the R1 grader path)", () => {
    const src = read("lib_run_single.py").toString("utf8");
    const fn = src.slice(src.indexOf("def run_single_example("), src.indexOf("def setup_logger("));
    expect(fn).toMatch(/result = env\.evaluate\(\)/);
    expect(fn).toMatch(/"result\.txt"[\s\S]*f\.write\(f"\{result\}\\n"\)/);
    const runner = read(OSWORLD_HARNESS.agentRunner).toString("utf8");
    expect(runner).toMatch(/lib_run_single\.run_single_example\(/);
    expect(runner).toMatch(/from mm_agents\.anthropic import AnthropicAgent/);
  });

  it("#1021: the HF asset pin rewrites every one of the 117 pinned office task JSONs: 253 resolve/main URLs to the pinned revision, none left on main, none refused, nothing else changed (fakes, no network)", () => {
    const done = spawnSync(
      "python3",
      [
        "-I",
        join(ROOT, "test/benchmark/hf_asset_pin_check.py"),
        join(ROOT, "src/benchmark/upstream"),
        join(ROOT, "benchmark/upstream/osworld-office-v1/tasks.jsonl"),
        root,
      ],
      { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
    );
    expect(done.status, done.stderr).toBe(0);
    const report = JSON.parse(done.stdout) as { clone: unknown; network: unknown };
    expect(report.network).toEqual([]);
    expect(report.clone).toEqual({
      tasks: 117,
      rewritten: 253,
      kept: 0,
      leftOnMain: 0,
      refused: [],
      unchangedOutsideUrls: true,
    });
  });

  it("#745 B2: the clone with both documented patches applied has exactly the pinned import surface (every module file the runner can import)", () => {
    const d = mkdtempSync(join(tmpdir(), "import-surface-"));
    dirs.push(d);
    cpSync(root, d, { recursive: true, filter: (src) => !src.startsWith(join(root, ".git")) });
    for (const patch of [PATCH, PROVIDER_PATCH]) {
      const applied = spawnSync("git", ["apply", patch], { cwd: d, encoding: "utf8" });
      expect(applied.status, applied.stderr).toBe(0);
    }
    const surface = checkoutImportSurface(d);
    expect(surface).toEqual(
      JSON.parse(readFileSync(join(ROOT, OSWORLD_HARNESS.importSurface), "utf8")),
    );
    expect(importSurfaceSha256(surface)).toBe(OSWORLD_HARNESS.importSurfaceSha256);
  });

  it("the documented runner patch applies to the pinned runner and yields the pinned patched digest", () => {
    const d = mkdtempSync(join(tmpdir(), "runner-patch-"));
    dirs.push(d);
    mkdirSync(join(d, "scripts/python"), { recursive: true });
    copyFileSync(join(root, OSWORLD_HARNESS.agentRunner), join(d, OSWORLD_HARNESS.agentRunner));
    copyFileSync(join(root, "lib_run_single.py"), join(d, "lib_run_single.py"));
    const applied = spawnSync("git", ["apply", PATCH], { cwd: d, encoding: "utf8" });
    expect(applied.status, applied.stderr).toBe(0);
    expect(sha256Hex(readFileSync(join(d, OSWORLD_HARNESS.agentRunner)))).toBe(
      OSWORLD_HARNESS.patchedAgentRunnerSha256,
    );
    expect(sha256Hex(readFileSync(join(d, "lib_run_single.py")))).toBe(
      OSWORLD_HARNESS.patchedFiles["lib_run_single.py"],
    );
  });

  it("#1145: all arms run the same Impress preflight and reject unproved setup before any agent or gate call", () => {
    const d = mkdtempSync(join(tmpdir(), "impress-setup-"));
    dirs.push(d);
    mkdirSync(join(d, "scripts/python"), { recursive: true });
    for (const rel of [OSWORLD_HARNESS.agentRunner, "lib_run_single.py"])
      copyFileSync(join(root, rel), join(d, rel));
    const applied = spawnSync("git", ["apply", PATCH], { cwd: d, encoding: "utf8" });
    expect(applied.status, applied.stderr).toBe(0);
    const result = spawnSync(
      "python3",
      [
        "-I",
        "-B",
        join(ROOT, "test/benchmark/osworld_impress_setup_check.py"),
        join(d, OSWORLD_HARNESS.agentRunner),
        join(d, "lib_run_single.py"),
        join(ROOT, "src/osworld-route"),
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("all rejection cases precede route and gate");
  });

  it("ruling (a) on #954: the patched runner cannot reach the paid client; it imports neither the Anthropic SDK nor the stock agent, makes no API sample call, constructs no AnthropicAgent, and builds the $0 route from its route file", () => {
    const d = mkdtempSync(join(tmpdir(), "runner-route-"));
    dirs.push(d);
    mkdirSync(join(d, "scripts/python"), { recursive: true });
    copyFileSync(join(root, OSWORLD_HARNESS.agentRunner), join(d, OSWORLD_HARNESS.agentRunner));
    copyFileSync(join(root, "lib_run_single.py"), join(d, "lib_run_single.py"));
    const check = (file: string) => {
      const out = spawnSync(
        "python3",
        ["-I", join(ROOT, "test/benchmark/osworld_runner_patch_check.py"), file],
        { encoding: "utf8" },
      );
      expect(out.status, out.stderr).toBe(0);
      return JSON.parse(out.stdout) as { imports: string[]; names: string[]; calls: string[] };
    };
    // Bite: the unpatched runner reaches the paid client in all three ways.
    const stock = check(join(d, OSWORLD_HARNESS.agentRunner));
    expect(stock.imports).toEqual(
      expect.arrayContaining(["mm_agents.anthropic", "mm_agents.anthropic.utils"]),
    );
    expect(stock.calls).toEqual(
      expect.arrayContaining(["AnthropicAgent", "validate_model_support"]),
    );
    expect(spawnSync("git", ["apply", PATCH], { cwd: d, encoding: "utf8" }).status).toBe(0);
    const patched = check(join(d, OSWORLD_HARNESS.agentRunner));
    expect(patched.imports.filter((m) => /^(anthropic|mm_agents)(\.|$)/.test(m))).toEqual([]);
    expect(patched.names).not.toContain("AnthropicAgent");
    expect(patched.names).not.toContain("validate_model_support");
    expect(patched.imports).toEqual(
      expect.arrayContaining(["myco_claude_code_agent", "myco_done_gate"]),
    );
    expect(patched.calls).toContain("MycoClaudeCodeAgent.from_route_file");
    expect(patched.calls).toContain("myco_wrap_agent");
  });

  it("#1117: the patched run_env_tasks sets up a myco-fleet environment with no AWS variables and imports nothing under desktop_env.providers.aws; on aws it still looks up the AMI", () => {
    const d = mkdtempSync(join(tmpdir(), "runner-provider-"));
    dirs.push(d);
    mkdirSync(join(d, "scripts/python"), { recursive: true });
    mkdirSync(join(d, "cwd"));
    copyFileSync(join(root, OSWORLD_HARNESS.agentRunner), join(d, OSWORLD_HARNESS.agentRunner));
    copyFileSync(join(root, "lib_run_single.py"), join(d, "lib_run_single.py"));
    expect(spawnSync("git", ["apply", PATCH], { cwd: d, encoding: "utf8" }).status).toBe(0);
    const route = join(d, "route.json");
    // The launcher's flags (src/benchmark/upstream/launch.ts), parsed by the runner's own config().
    const flags = (provider: string) => [
      "--provider_name",
      provider,
      "--headless",
      "--action_space",
      OSWORLD_HARNESS.actionSpace,
      "--observation_type",
      OSWORLD_HARNESS.observationType,
      "--model",
      "plumbing",
      "--max_steps",
      "50",
      "--result_dir",
      join(d, "results"),
      "--specific_task_id",
      "ef9d12bd",
      "--num_envs",
      "1",
      "--myco_arm",
      "gate-before-done",
      "--myco_run_prefix",
      "r1-1117",
      "--myco_model_route",
      route,
    ];
    const setUp = (provider: string) => {
      const out = spawnSync(
        "python3",
        [
          "-I",
          "-B",
          join(ROOT, "test/benchmark/osworld_runner_provider_import_check.py"),
          join(d, OSWORLD_HARNESS.agentRunner),
          root,
          join(ROOT, "src/gate-hooks/osworld"),
          "--",
          ...flags(provider),
        ],
        // PATH only: no AWS variable reaches the runner, and none is faked.
        {
          cwd: join(d, "cwd"),
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        },
      );
      expect(out.status, out.stderr).toBe(0);
      return JSON.parse(out.stdout) as {
        awsImportAttempts: string[];
        awsModulesLoaded: string[];
        dotenvLoaded: boolean;
        awsEnvPresent: boolean;
        desktopEnv: { provider_name: string; region: string; snapshot_name: string } | null;
        agentRoute: string | null;
        agentClosed: boolean;
        envClosed: boolean;
        errors: string[];
      };
    };
    const fleet = setUp(MYCO_FLEET.provider);
    expect(fleet.awsEnvPresent).toBe(false);
    expect(fleet.awsImportAttempts).toEqual([]);
    expect(fleet.awsModulesLoaded).toEqual([]);
    expect(fleet.dotenvLoaded).toBe(false);
    expect(fleet.errors).toEqual([]);
    expect(fleet.desktopEnv).toEqual({
      provider_name: "myco-fleet",
      region: "us-east-1",
      snapshot_name: "init_state",
    });
    expect(fleet.agentRoute).toBeNull();
    expect(fleet.agentClosed).toBe(false);
    expect(fleet.envClosed).toBe(true);
    // Bite: the same harness sees the import on aws, where upstream's AMI lookup is kept.
    const aws = setUp("aws");
    expect(aws.awsEnvPresent).toBe(false);
    expect(aws.awsImportAttempts).toEqual(["desktop_env.providers.aws.manager"]);
    expect(aws.desktopEnv).toBeNull();
    expect(aws.errors.join("\n")).toContain(
      "MYCO_AWS_IMPORT_TRAPPED:desktop_env.providers.aws.manager",
    );
  });
});

describe("#1103 F1: the route, DONE hook and capture modules are pinned by SHA-256", () => {
  it("pins the DONE hook by digest only: the committed hook's SHA-256, its path and module name never written under src/benchmark/upstream", () => {
    // Recomputed from the committed file: a changed hook needs a re-pin (sha256sum the file).
    expect(sha256Hex(readFileSync(join(ROOT, DONE_HOOK_REL)))).toBe(OSWORLD_DONE_HOOK_SHA256);
    expect(DONE_HOOK).toEqual({ label: "done-hook", sha256: OSWORLD_DONE_HOOK_SHA256 });
    // Not among the named pins, by path or by staged file name.
    expect(Object.hasOwn(OSWORLD_ROUTE_MODULES, DONE_HOOK_REL)).toBe(false);
    expect(Object.hasOwn(ROUTE_MODULES, DONE_HOOK_NAME)).toBe(false);
    expect(Object.values(OSWORLD_ROUTE_MODULES)).not.toContain(OSWORLD_DONE_HOOK_SHA256);
    // Neither the path, the file name nor the module name appears in the upstream modules.
    const dir = join(ROOT, "src", "benchmark", "upstream");
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) =>
      /\.(ts|py)$/.test(f),
    );
    expect(files.length).toBeGreaterThan(5);
    for (const f of files)
      expect(readFileSync(join(dir, f), "utf8"), f).not.toContain(
        DONE_HOOK_NAME.replace(/\.py$/, ""),
      );
  });

  it("pins the route, setup and capture modules the patched runner imports by name", () => {
    expect(Object.keys(OSWORLD_ROUTE_MODULES).sort()).toEqual([
      "src/osworld-route/myco_claude_code_agent.py",
      "src/osworld-route/myco_document_capture.py",
      "src/osworld-route/myco_document_targets.py",
      "src/osworld-route/myco_impress_setup.py",
      "src/osworld-route/myco_osworld_shim.py",
      "src/osworld-route/myco_profile_capture.py",
      "src/osworld-route/myco_run_record.py",
    ]);
    for (const [rel, digest] of Object.entries(OSWORLD_ROUTE_MODULES))
      expect(sha256Hex(readFileSync(join(ROOT, rel))), `Recompute the SHA-256 pin for ${rel}`).toBe(
        digest,
      );
    // The grader's view of the pins, by the file name the launcher stages each one under.
    expect(Object.keys(ROUTE_MODULES).sort()).toEqual([
      "myco_claude_code_agent.py",
      "myco_document_capture.py",
      "myco_document_targets.py",
      "myco_impress_setup.py",
      "myco_osworld_shim.py",
      "myco_profile_capture.py",
      "myco_run_record.py",
    ]);
    for (const [name, pin] of Object.entries(ROUTE_MODULES)) {
      expect(pin.repoPath.endsWith(`/${name}`), name).toBe(true);
      expect(pin.sha256, name).toBe(OSWORLD_ROUTE_MODULES[pin.repoPath]);
    }
    // No route module shares a name with a launcher-staged module.
    for (const name of Object.keys(ROUTE_MODULES))
      expect(Object.hasOwn(STAGED_MODULES, name), name).toBe(false);
  });

  it("the import record must stage all extra modules at their pins", () => {
    const listing = JSON.parse(
      readFileSync(join(ROOT, OSWORLD_HARNESS.importSurface), "utf8"),
    ) as Record<string, string>;
    const staged = Object.fromEntries(
      Object.entries({ ...STAGED_MODULES, ...EXTRA_MODULE_PINS }).map(([n, p]) => [n, p.sha256]),
    );
    const record = (s: Record<string, string>) => ({
      layout: IMPORT_LAYOUT,
      staged: s,
      checkout: listing,
    });
    expect(importSurfaceProblems(record(staged))).toEqual([]);
    expect(importSurfaceProblems(record({ ...staged, [DONE_HOOK_NAME]: "1".repeat(64) }))).toEqual([
      "IMPORT_STAGED_MODIFIED:done-hook",
    ]);
    const { [DONE_HOOK_NAME]: _hook, ...noHook } = staged;
    expect(importSurfaceProblems(record(noHook))).toEqual(["IMPORT_STAGED_MISSING:done-hook"]);
    // Pinned by digest, not by name: the hook's bytes staged under another myco_*.py name pass.
    expect(
      importSurfaceProblems(record({ ...noHook, "myco_renamed.py": DONE_HOOK.sha256 })),
    ).toEqual([]);
    const { "myco_profile_capture.py": _capture, ...noCapture } = staged;
    expect(importSurfaceProblems(record(noCapture))).toEqual([
      "IMPORT_STAGED_MISSING:myco_profile_capture.py",
    ]);
    // The check takes one argument: there is no way to hand it an expected digest.
    expect(importSurfaceProblems.length).toBe(1);
  });
});
