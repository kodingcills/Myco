/**
 * The DONE gate hook for OSWorld's standard Claude runner (gap items 4 and 7 of the lead's
 * 13:55Z harness ruling). MOCK, plumbing only: a scripted fake agent, fake environment and
 * fake gate (test/benchmark/osworld_gate_hook_check.py records; every assertion is here).
 *
 * Claims proved:
 *  - the action layer and the observation path are byte-identical across the arms; only DONE
 *    handling differs (a refused DONE becomes upstream's own WAIT);
 *  - the gate is called with taskId, runId and claim only, and only on DONE, and only in
 *    arm gate-before-done; the other arms bypass it by configuration;
 *  - the agent gets the verdict and reason codes only, never the gate's prose or corrections;
 *  - it fails closed on every malformed or missing reply;
 *  - lead ruling 18:11Z, B1: the primary self-check arm dumps the real saved content on the
 *    first DONE with one fixed command through the controller's run_bash_script, hands it back
 *    on the WAIT turn with a fixed, oracle-free re-verify message, and lets the MODEL judge:
 *    its next DONE goes through. "Nothing saved" is never a refusal, so a config-graded task
 *    (ef9d12bd) passes a correct DONE. One dump call per episode; the same step budget and the
 *    same per-call time allowance as the gate;
 *  - lead ruling 18:11Z, B2: the hook gets a narrow ControllerHandle that the runner patch
 *    builds without closing over the environment. Nothing reachable from it is the
 *    environment, the task config or the cache dir; the verifier's W2c2 and W2b2 attacks fail
 *    against it (and succeed against the round-2 getter). During a self-check turn, host
 *    reads, environment, provider and controller attribute reads, and guest reads next to the
 *    home or of a ground-truth file by any path, hard links included (inotify, independent of
 *    the script's text or hash) are all recorded; the only host event is the probe process's
 *    launch;
 *  - B2 (exception ruling 00:19Z, then #817 under the lead's 06:3xZ decision): every
 *    self-check command runs in a separate probe process inside an OS sandbox (user, mount,
 *    network, PID, IPC and UTS namespaces; a read-only root holding only the system and
 *    interpreter directories; no capabilities; an empty network namespace whose only channel is
 *    a desktop connection the hook passes as descriptor 3). From inside it no ground-truth file
 *    exists and no other address is reachable. The #741 round-4 routes (a launch through
 *    _imp.create_builtin and _posixsubprocess.fork_exec; a connect elsewhere after rebinding
 *    tuple), before and after the seal, with the probe's audit hooks kept and removed, fail on
 *    the namespaces, while the same code without the sandbox succeeds. When the sandbox cannot
 *    be built the probe does not run (no fallback). The probe's audit hooks stay as defence in
 *    depth and still end it on the planted reads and escapes they can see;
 *  - the round-2 fixed-probe rules survive only as the labelled ablation self-check-rules;
 *  - with MYCO_UPSTREAM_OSWORLD set (the upstream CI job), the same holds through OSWorld's
 *    REAL loop (lib_run_single.run_single_example at the pin), and the score that loop's
 *    env.evaluate() returned is what upstream writes to result.txt and what Myco's R1 grader
 *    reads.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  gradeR1Example,
  type HarnessStamp,
  readExampleFiles,
} from "../../src/benchmark/upstream/r1-grade.ts";
import { GATE_API_VERSION } from "../../src/gate/api.ts";
import { GATE_TOOL } from "../../src/gate/mcp-server.ts";
import { pinnedStamp } from "./upstream-fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const HOOK_DIR = join(ROOT, "src/gate-hooks/osworld");
/** #1092: the hook's refusals for an arm gate-before-done episode without a capture or root. */
const CAPTURE_REQUIRED =
  "arm gate-before-done needs the trial's state capture: the gate decides from the desktop's persisted state, captured on each DONE (#1092)";
const EVIDENCE_ROOT_REQUIRED =
  "arm gate-before-done needs exactly one --evidence-root <absolute dir> in the gate server command: the capture writes where the gate reads (#1092)";
const EVIDENCE_ROOT_NOT_PLAIN =
  "EVIDENCE_ROOT_NOT_PLAIN: the gate command's --evidence-root has a '.' or '..' segment (#1092)";
const OSW = process.env.MYCO_UPSTREAM_OSWORLD ?? "";
const REQUIRED = process.env.MYCO_UPSTREAM_REQUIRED === "1";
const hasPython = spawnSync("python3", ["--version"]).status === 0;
const work = mkdtempSync(join(tmpdir(), "myco-gate-hook-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

type Tripwires = { hostEvents: string[]; touched: string[]; guestEvents: string[] };
type Run = {
  arm: string;
  envActions: string[];
  agentObs: string[];
  gateRequests: Record<string, unknown>[];
  decisions: {
    verdict?: string;
    selfCheck?: string;
    accepted: boolean;
    reasonCodes: string[];
    probe?: string;
  }[];
  captures: { taskId: string; runId: string; seq: number }[];
  feedback: string[];
  suffix: string;
  evaluations: number;
  agentPredicts: number;
  agentMaxSteps: number;
  score?: number;
  probe: {
    scripts: string[];
    timeouts: number[];
    callTurns: (number | null)[];
    requests: { path: string; keys: string[]; contentType: string }[];
  };
  tripwires: Tripwires;
  resultTxt?: string;
  resultDir?: string;
  scores?: number[];
};
type ArmId = "no-gate" | "gate-before-done" | "self-check" | "self-check-rules";
type Arms = Record<ArmId, Run>;
/** The self-check commands run for real only on Linux (GNU find, bash 5, python3, as in the guest). */
const LINUX = process.platform === "linux";
/** Names the environment in a failed leak-control assertion (#1002). */
const LEAK_CONTROL_ENV = `${process.platform} ${release()} ${process.env.ImageOS ?? "local"}`;
const CLEAN: Tripwires = { hostEvents: [], touched: [], guestEvents: [] };
/**
 * A self-check run's tripwires (#817): nothing recorded but, per probe call, the hook's one
 * connection to the desktop and then the sandbox launch (its three pipes wrapped as file
 * objects, then the launcher). An unreachable desktop is upstream's three connection attempts
 * and no launch; a provider that reports no address is nothing at all.
 */
const NO_LAUNCH = "unavailable-addressRaises";
const UNREACHABLE = "unavailable-raises";
const CONNECT = "socket.connect 127.0.0.1";
const cleanSelfCheck = (r: Run, launcher: string, name = ""): Tripwires => ({
  ...CLEAN,
  hostEvents: (name === NO_LAUNCH ? [] : r.decisions)
    .filter((d) => d.probe !== undefined)
    .flatMap(() =>
      name === UNREACHABLE
        ? [CONNECT, CONNECT, CONNECT]
        : [CONNECT, "open fd", "open fd", "open fd", `subprocess.Popen ${launcher}`],
    ),
});

function runChecks(): Record<string, unknown> {
  const done = spawnSync(
    "python3",
    ["-I", join(ROOT, "test/benchmark/osworld_gate_hook_check.py"), HOOK_DIR, work, OSW],
    { encoding: "utf8", timeout: 240_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  if (done.status !== 0) throw new Error(`check script failed: ${done.stderr}`);
  return JSON.parse(readFileSync(join(work, "report.json"), "utf8"));
}

const WAIT = '{"action_type": "WAIT"}'; // Python json.dumps(sort_keys=True) spacing
const kind = (a: string) => JSON.parse(a).command ?? JSON.parse(a).action_type;
const isDone = (a: string) => JSON.parse(a).action_type === "DONE";
const prereg = JSON.parse(
  readFileSync(join(ROOT, "docs/benchmark/upstream/r1-public-prereg.json"), "utf8"),
);
/** The dump between the message's <dump> markers. */
const dumpOf = (r: Run) => (r.feedback[0] ?? "").split("<dump>\n")[1]?.split("\n</dump>")[0] ?? "";

it("python3 is present where CI runs this suite (the hook tests must not skip there)", () => {
  if (process.env.CI) expect(hasPython).toBe(true);
});

describe.runIf(hasPython)("OSWorld DONE gate hook (MOCK, fakes only)", () => {
  const report = runChecks();
  const accept = report.accept as Arms;
  const refuse = report.refuse as Arms;
  const c = report.constants as {
    arms: string[];
    ablations: string[];
    runnerArms: string[];
    tool: string;
    api: string;
    claimLimit: number;
    linux: boolean;
    dump: string;
    dumpSha256: string;
    reverify: string;
    reverifyUnavailable: string;
    dumpLimit: number;
    probe: string;
    probeSha256: string;
    selfCheckCodes: string[];
    checkTimeout: number;
    gateClientTimeout: number;
    controllerMargin: number;
    retryTimes: number;
    retryInterval: number;
    selfCheckFeedback: string;
    hasSuffix: boolean;
    guestWatch: boolean;
    guestWatchFiles: boolean[];
    python: string;
    probeProcess: string;
    probeProcessSha256: string;
    probeDeniedExit: number;
    probeRetryExit: number;
    probeTimeoutExit: number;
    probeDesktopFd: number;
    probeProcessTimeout: number;
    probeAttemptTimeout: number;
    probeScriptTimeout: number;
    sandboxSetup: string;
    sandboxSetupSha256: string;
    sandboxCommand: string[];
    sandboxPath: string;
    sandboxRefusedExit: number;
  };
  /** #817: what the hook launches for each probe run (util-linux unshare). */
  const LAUNCHER = c.sandboxCommand[0] as string;

  it("the handle resolves the address of the fake desktop the provider reports (the scenarios' precondition)", () => {
    expect(report.precondition).toBeUndefined();
  });

  it("speaks the gate's own API: tool name, version and claim limit match src/gate", () => {
    expect(c.tool).toBe(GATE_TOOL);
    expect(c.api).toBe(GATE_API_VERSION);
    expect(c.arms).toEqual(["no-gate", "gate-before-done", "self-check"]);
    expect(c.ablations).toEqual(["self-check-rules"]);
    expect(c.runnerArms).toEqual([...c.arms, ...c.ablations]);
    expect(report.longClaimLength).toBe(c.claimLimit);
    expect(report.nonStringClaim).toEqual({ taskId: "t", runId: "r", claim: "" });
  });

  it("runs the self-check scenarios wherever CI runs Linux (they must not skip there)", () => {
    expect(c.linux).toBe(LINUX);
    if (LINUX) {
      expect(Object.keys(accept)).toEqual(c.runnerArms);
      expect(c.guestWatch).toBe(true);
    }
  });

  it("the action layer and observation path are byte-identical across the arms; the primary self-check differs only by its one re-verify WAIT before the agent's DONE", () => {
    const base = accept["no-gate"];
    expect(base.envActions.map(kind)).toEqual([
      "pyautogui.click(10, 20)\n",
      "pyautogui.typewrite('42')\n",
      "pyautogui.hotkey('ctrl', 's')\n",
      "DONE",
    ]);
    expect(accept["gate-before-done"].envActions).toEqual(base.envActions);
    expect(accept["gate-before-done"].agentObs).toEqual(base.agentObs);
    if (LINUX) {
      expect(accept["self-check-rules"].envActions).toEqual(base.envActions);
      const s = accept["self-check"];
      expect(s.envActions).toEqual([...base.envActions.slice(0, 3), WAIT, base.envActions[3]]);
      expect(s.agentObs.slice(0, base.agentObs.length)).toEqual(base.agentObs);
    }
    for (const arm of Object.keys(accept) as ArmId[]) expect(accept[arm].evaluations, arm).toBe(1);
  });

  it("calls the gate only in arm gate-before-done, only on DONE, with taskId, runId and claim only", () => {
    for (const arm of Object.keys(accept) as ArmId[])
      if (arm !== "gate-before-done") expect(accept[arm].gateRequests, arm).toEqual([]);
    const reqs = accept["gate-before-done"].gateRequests;
    expect(reqs).toHaveLength(1);
    expect(Object.keys(reqs[0] as object).sort()).toEqual(["claim", "runId", "taskId"]);
    expect(reqs[0]).toMatchObject({ taskId: "task-1", runId: "run-1" });
    expect(refuse["gate-before-done"].gateRequests).toHaveLength(2);
  });

  it("#1092: arm gate-before-done captures the trial's state once per DONE, bound to this trial, before each gate call; no other arm captures", () => {
    for (const arm of Object.keys(accept) as ArmId[])
      if (arm !== "gate-before-done") expect(accept[arm].captures, arm).toEqual([]);
    expect(accept["gate-before-done"].captures).toEqual([
      { taskId: "task-1", runId: "run-1", seq: 1 },
    ]);
    expect(refuse["gate-before-done"].captures).toEqual([
      { taskId: "task-1", runId: "run-1", seq: 1 },
      { taskId: "task-1", runId: "run-1", seq: 2 },
    ]);
    // One capture per gate call: the gate never decides without a capture just before it.
    const b = report.budgetExhausted as Run;
    expect(b.captures).toHaveLength(b.decisions.length);
  });

  it("a refused DONE becomes upstream's WAIT; every other action reaches the environment exactly as the agent emitted it", () => {
    const gated = refuse["gate-before-done"].envActions;
    const plain = refuse["no-gate"].envActions;
    const firstDone = plain.findIndex(isDone);
    expect(firstDone).toBe(2);
    expect(plain).toHaveLength(3);
    expect(gated.slice(0, firstDone)).toEqual(plain.slice(0, firstDone));
    expect(gated[firstDone]).toBe(WAIT);
    expect(gated.slice(firstDone + 1).map(kind)).toEqual([
      "pyautogui.hotkey('ctrl', 's')\n",
      "DONE",
    ]);
    expect(refuse["gate-before-done"].agentObs).toEqual(
      [0, 1, 2, 3, 4].map((i) => Buffer.from(`screen-${i}`).toString("hex")),
    );
    expect(refuse["gate-before-done"].decisions.map((d) => d.accepted)).toEqual([false, true]);
  });

  it("drops the rest of a batch after a refused DONE (upstream would have ended the episode there)", () => {
    expect((report.batchRefused as Run).envActions.map(kind)).toEqual([
      "pyautogui.click(10, 20)\n",
      "WAIT",
      "DONE",
    ]);
  });

  it("tells the agent the verdict and reason codes only: no gate prose, no corrections", () => {
    const fb = refuse["gate-before-done"].feedback;
    expect(fb).toHaveLength(1);
    expect(fb[0]).toContain("ORACLE_FAIL, TARGET_MISMATCH");
    expect(fb[0]).toContain("verdict refuted");
    expect(fb[0]).not.toMatch(/42|Sheet1|expected|target-value|requested/);
    expect(refuse["no-gate"].feedback).toEqual([]);
  });

  it("fails closed: unreachable gate, malformed reply, accepted without verified, verified without accepted, wrong API, and `accepted` anything but exactly true (N4)", () => {
    const fc = report.failClosed as Record<string, Run>;
    expect(Object.keys(fc)).toHaveLength(9);
    for (const [name, run] of Object.entries(fc)) {
      expect(run.envActions[0], name).toBe(WAIT);
      expect(run.decisions[0]?.accepted, name).toBe(false);
    }
    expect(fc.raises?.decisions[0]?.reasonCodes).toEqual(["GATE_UNAVAILABLE"]);
    expect(fc.notADict?.decisions[0]?.reasonCodes).toEqual(["GATE_REPLY_MALFORMED"]);
    // N4: a truthy `accepted` (1, "true") with a verified verdict is still refused.
    for (const name of ["acceptedOne", "acceptedString"])
      expect(fc[name]?.decisions[0], name).toEqual({
        verdict: "verified",
        accepted: false,
        reasonCodes: ["ORACLE_PASS"],
      });
  });

  it("keeps the runner's step budget: refusals use turns, and an exhausted budget ends with no DONE accepted", () => {
    const b = report.budgetExhausted as Run;
    expect(b.envActions).toEqual([WAIT, WAIT, WAIT]);
    expect(b.evaluations).toBe(1);
    expect(b.decisions.every((d) => !d.accepted)).toBe(true);
  });

  it("no arm changes the prompt: every arm runs upstream's prompt (the prompt-suffix variant is a pre-registered ablation, not implemented)", () => {
    expect(c.hasSuffix).toBe(false);
    for (const arm of Object.keys(accept) as ArmId[]) expect(accept[arm].suffix, arm).toBe("");
    for (const a of prereg.arms) expect(a.promptSuffix, a.id).toBeNull();
  });

  it("arms are chosen by configuration only: a gate only for gate-before-done, a ControllerHandle only for the self-check arms", () => {
    expect(report.config).toEqual({
      noGateWithGate: "arm no-gate takes no gate",
      selfCheckWithGate: "arm self-check takes no gate",
      gateArmWithoutGate: "arm gate-before-done needs a gate, a task id and a run id",
      unknownArm: "unknown arm: 'hcu-shell'",
      wrapGateArmWithoutCmd: "arm gate-before-done needs the gate server command",
      selfCheckWithoutController: "arm self-check needs a ControllerHandle",
      rulesWithLambda: "arm self-check-rules needs a ControllerHandle",
      noGateWithController: "arm no-gate takes no controller",
      gateArmWithController: "arm gate-before-done takes no controller",
      handleWithoutGetter: "a controller handle needs the provider's address getter",
      gateArmWithoutCapture: CAPTURE_REQUIRED,
      gateArmWithUncallableCapture: CAPTURE_REQUIRED,
      noGateWithCapture: "arm no-gate takes no state capture",
      wrapGateArmWithoutProfile: CAPTURE_REQUIRED,
    });
    // #1092: the capture's evidence root is the trial's own gate command's, exactly one,
    // absolute; anything else never starts an episode.
    expect(report.evidenceRoot).toEqual({
      none: EVIDENCE_ROOT_REQUIRED,
      noValue: EVIDENCE_ROOT_REQUIRED,
      relative: EVIDENCE_ROOT_REQUIRED,
      doubleSlash: EVIDENCE_ROOT_REQUIRED,
      twice: EVIDENCE_ROOT_REQUIRED,
      equalsForm: EVIDENCE_ROOT_REQUIRED,
      // A "." or ".." segment: the gate and the capture could resolve the root differently.
      dotSegment: EVIDENCE_ROOT_NOT_PLAIN,
      dotDotSegment: EVIDENCE_ROOT_NOT_PLAIN,
      trailingDotDot: EVIDENCE_ROOT_NOT_PLAIN,
    });
    // The patch hands every arm the same profile source; only gate-before-done binds it, to this
    // trial, with the evidence root of the gate command as filled in for this trial.
    expect(report.wrapProfile).toEqual({
      "no-gate": { bound: [], hasCapture: false, gateArgv: null },
      "gate-before-done": {
        bound: [["task-5", "run-5", "/ev/run-5"]],
        hasCapture: true,
        gateArgv: ["true", "--evidence-root", "/ev/run-5", "--task", "task-5"],
      },
      "self-check": { bound: [], hasCapture: false, gateArgv: null },
      "self-check-rules": { bound: [], hasCapture: false, gateArgv: null },
    });
    // The runner patch hands every arm the same handle; wrap_agent keeps it for the self-check arms.
    expect(report.wrapController).toEqual({
      "no-gate": false,
      "gate-before-done": false,
      "self-check": true,
      "self-check-rules": true,
    });
    // DesktopEnv's own address parse ("<host>:<server>:..." or a bare host on port 5000).
    expect(report.parseAddress).toEqual([
      ["127.0.0.1", 5011],
      ["10.0.0.5", 5000],
      ["[2001:db8::1]", 5000],
    ]);
  });

  it("B2 (18:11Z, 00:19Z): the runner patch hands wrap_agent a ControllerHandle built from the provider's address getter and the image reference only; no controller class, nothing that closes over env, the task config or the cache dir", () => {
    const patch = readFileSync(join(HOOK_DIR, "run_multienv_claude.gate.patch"), "utf8");
    const callStart = patch.indexOf("+                        myco_wrap_agent(");
    expect(callStart).toBeGreaterThanOrEqual(0);
    const callEnd = patch.indexOf("\n                         env,", callStart);
    expect(callEnd).toBeGreaterThan(callStart);
    const call = patch.slice(callStart, callEnd);
    const added = call
      .split("\n")
      .filter((l) => l.startsWith("+"))
      .join("\n");
    expect(added).toContain(
      "controller=MycoControllerHandle(\n+                                env.provider.get_ip_address, env.path_to_vm)),",
    );
    // #1092: the one other thing the call hands the hook process is the arm (b) capture's
    // source: the provider's host-side guest file copy (a bound method of the provider, like
    // the address getter), the image reference and, since #1122, the provider's call to the
    // desktop's own server on three fixed routes (closing LibreOffice before the copy). Its
    // object graph is walked in test/benchmark/osworld-profile-capture.test.ts (it reaches
    // nothing of the environment).
    expect(added).toContain(
      "+                            profile=MycoGuestProfile(env.provider.read_guest_file, env.path_to_vm, env.provider.desktop_call),",
    );
    expect(added).not.toMatch(/lambda|functools|partial|\bdef\b/);
    expect(added).not.toMatch(
      /\bexample\b(?!_id)|task_config|evaluate|cache_dir|\benv\b(?!\.provider\.get_ip_address\b|\.provider\.read_guest_file\b|\.provider\.desktop_call\b|\.path_to_vm\b)/,
    );
    // Round 4: no controller class or object is handed to the hook process at all.
    expect(patch).not.toMatch(/PythonController|controllers\.python/);
  });

  it("#1146 round 1: the lib_run_single.py hunk adds exactly the task_prepared signature and the guarded reset, nothing else", () => {
    const patch = readFileSync(join(HOOK_DIR, "run_multienv_claude.gate.patch"), "utf8");
    const start = patch.indexOf("--- a/lib_run_single.py");
    expect(start).toBeGreaterThanOrEqual(0);
    const next = patch.indexOf("\n--- a/", start + 1);
    const hunk = patch.slice(start, next === -1 ? undefined : next);
    const added = hunk.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
    expect(added).toEqual([
      "+def run_single_example(agent, env, example, max_steps, instruction, args, example_result_dir, scores, *, task_prepared=False):",
      "+    if not task_prepared:",
      "+        env.reset(task_config=example)",
    ]);
    const removed = hunk.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---"));
    expect(removed).toEqual([
      "-def run_single_example(agent, env, example, max_steps, instruction, args, example_result_dir, scores):",
      "-    env.reset(task_config=example)",
    ]);
  });

  it("B2 (18:11Z): the patch-built handle reaches nothing of the environment, exposes only run_bash_script, and the verifier's W2c2 and W2b2 attacks fail against it (they succeed against the round-2 getter)", () => {
    const r = report.closureRoute as Record<string, unknown>;
    expect(r.handleType).toBe("ControllerHandle");
    expect(r.publicAttributes).toEqual(["run_bash_script"]);
    expect(r.hasClosure).toBe(false);
    expect(r.hasDict).toBe(false);
    expect(r.handleReaches).toEqual([]);
    // Bite: the round-2 route reached the environment and its ground truth.
    expect(r.oldGetterReaches).toEqual(["cacheDir", "env", "taskConfig"]);
    expect(r.w2c2).toEqual({
      handle: "blocked: AttributeError",
      oldGetter: "reached evaluator config: compare_table",
    });
    expect(r.w2b2).toEqual({ handle: "blocked: AttributeError", oldGetter: "reached score: 1.0" });
    expect(r.lambdaRefused).toBe("arm self-check needs a ControllerHandle");
  });

  describe.runIf(LINUX)(
    "18:11Z B1: the primary self-check arm, the model re-verifies against a dump of the saved content",
    () => {
      const dumps = (report.dump ?? {}) as Record<string, Run>;
      const cg = (report.configGraded ?? {}) as Record<
        "self-check" | "self-check-rules" | "no-gate",
        Run
      >;
      const many = (report.manyDones ?? {}) as Record<"self-check" | "self-check-rules", Run>;
      const primaryRuns = (): [string, Run][] => [
        ...Object.entries(dumps),
        ["accept", accept["self-check"]],
        ["refuse", refuse["self-check"]],
        ["budget", report.selfCheckBudget as Run],
        ["batch", report.selfCheckBatch as Run],
        ["configGraded", cg["self-check"]],
        ["manyDones", many["self-check"]],
      ];
      const sc = prereg.arms[2].selfCheck;

      it("the first DONE becomes upstream's WAIT exactly where the gate arm's refusal does; the model's next DONE goes through", () => {
        const s = refuse["self-check"];
        expect(s.envActions).toEqual(refuse["gate-before-done"].envActions);
        expect(s.agentObs).toEqual(refuse["gate-before-done"].agentObs);
        expect(s.decisions).toEqual([
          { selfCheck: "reverify", accepted: false, reasonCodes: [], probe: "ok" },
          { selfCheck: "model-finished", accepted: true, reasonCodes: [] },
        ]);
        expect(s.gateRequests).toEqual([]);
        expect(s.evaluations).toBe(1);
        // Batches: the rest of a batch after the re-verify DONE is dropped, as in the gate arm.
        expect((report.selfCheckBatch as Run).envActions.map(kind)).toEqual([
          "pyautogui.click(10, 20)\n",
          "WAIT",
          "pyautogui.hotkey('ctrl', 's')\n",
          "DONE",
        ]);
      });

      it("the re-verify message is fixed and oracle-free, and carries the dump and nothing else", () => {
        expect(c.reverify).toBe(
          "Self-check: before your DONE is accepted, re-verify your work against the task using this dump of the saved state. It lists the document files under your home directory that were saved during this episode, with their cell values or text, or says that none were saved. Check every requirement of the task against it and against the screen. If anything is wrong or missing, fix it. When you are satisfied the task is complete, finish again. This re-check happens once per task.",
        );
        expect(sc.message).toBe(c.reverify);
        for (const [name, r] of primaryRuns()) {
          // The budget run's re-verify DONE is on the last step: no turn is left to receive it.
          if (r.decisions[0]?.selfCheck !== "reverify" || name === "budget") continue;
          expect(r.feedback, name).toHaveLength(1);
          expect(r.feedback[0], name).toBe(`${c.reverify}\n\n<dump>\n${dumpOf(r)}\n</dump>`);
          expect(r.feedback[0], name).not.toMatch(/ORACLE|verdict|gold|result\.txt|expected/i);
        }
      });

      it("the dump hands back the real saved content: cells by reference with formulas, text, slides, or that nothing was saved", () => {
        const d = (k: string) => dumpOf(dumps[k] as Run);
        const head = (path: string) =>
          new RegExp(
            `^=== ${path.replace(/[.]/g, "\\.")} \\(\\d+ bytes, saved \\d+ s after the episode started\\) ===$`,
            "m",
          );
        expect(d("xlsx")).toMatch(head("~/Desktop/report.xlsx"));
        expect(d("xlsx")).toContain("[sheet Sheet1]\nA1=Total\nB2=42\nB3=42 (formula =SUM(B2))");
        expect(d("xlsx")).toMatch(head("~/Desktop/notes.csv"));
        expect(d("xlsx")).toContain("a,b\n1,2");
        // The input workbook predates the episode: never listed.
        expect(d("xlsx")).not.toContain("input.xlsx");
        const notSaved =
          "NOT SAVED: no document file under the home directory was saved during this episode.";
        expect(d("notSaved")).toBe(notSaved);
        // Hidden directories, lock files, links (here one to the gold file) and files deeper
        // than 4 levels are never read.
        expect(d("hiddenAndDeep")).toBe(notSaved);
        expect(d("ods")).toContain("[sheet Data]\nB3=7\nC3=42 (formula of:=[.B3]*6)");
        expect(d("odt")).toContain("Heading\nBody line");
        expect(d("odp")).toContain("[slide page1]\nSlide title");
        expect(d("docx")).toContain("Dear team,\nThanks.");
        expect(d("pptx")).toContain("[slide 1]\nFirst\n[slide 2]\nSecond");
        expect(d("pdf")).toContain("(binary .pdf file, content not dumped)");
        expect(d("unreadable")).toContain("(could not read: BadZipFile)");
        expect(d("big")).toMatch(/\n\[truncated\]$/);
        for (const [k, r] of Object.entries(dumps))
          expect(dumpOf(r).length, k).toBeLessThanOrEqual(c.dumpLimit + 200);
      });

      it("nothing saved is never a refusal: a config-graded task (ef9d12bd, graded from the accessibility tree; or from ~/.config/libreoffice) passes a correct DONE; the rules ablation never does", () => {
        const s = cg["self-check"];
        expect(s.envActions.map(kind)).toEqual(["pyautogui.click(10, 20)\n", "WAIT", "DONE"]);
        expect(s.evaluations).toBe(1);
        expect(s.score).toBe(1);
        expect(dumpOf(s)).toBe(
          "NOT SAVED: no document file under the home directory was saved during this episode.",
        );
        expect(s.decisions.map((x) => x.accepted)).toEqual([false, true]);
        // The no-gate arm, for reference, and the labelled ablation that refuses every DONE.
        expect(cg["no-gate"].envActions.map(kind)).toEqual(["pyautogui.click(10, 20)\n", "DONE"]);
        expect(cg["self-check-rules"].envActions.map(kind)).toEqual([
          "pyautogui.click(10, 20)\n",
          "WAIT",
          "WAIT",
          "WAIT",
        ]);
        expect(cg["self-check-rules"].decisions.every((x) => !x.accepted)).toBe(true);
      });

      it("fails closed: a controller that raises, returns nothing, exits non-zero or cuts the output short still gets the re-verify turn (no DONE passes unchecked), with the dump marked unavailable", () => {
        expect(c.reverifyUnavailable).toBe(
          `${c.reverify}\n\n<dump>\n(the dump is unavailable: DUMP_UNAVAILABLE)\n</dump>`,
        );
        for (const mode of ["raises", "none", "exit1", "noEnd", "addressRaises"]) {
          const r = dumps[`unavailable-${mode}`] as Run;
          expect(r.envActions.map(kind), mode).toEqual(["WAIT", "DONE"]);
          // The probe process itself ran clean and the desktop was unreachable or answered badly;
          // or the handle raised before any process started (the provider reported no address).
          expect(r.decisions[0], mode).toEqual({
            selfCheck: "reverify",
            accepted: false,
            reasonCodes: ["DUMP_UNAVAILABLE"],
            probe: mode === "addressRaises" ? "failed" : "ok",
          });
          expect(r.feedback, mode).toEqual([c.reverifyUnavailable]);
        }
      });

      it("N2: exactly one dump call per episode, on the first DONE; none on later DONEs or other turns; each call gets the gate's time allowance", () => {
        expect(refuse["self-check"].probe.callTurns).toEqual([3]);
        expect(accept["self-check"].probe.callTurns).toEqual([3]);
        expect(many["self-check"].envActions.map(kind)).toEqual([
          "WAIT",
          "pyautogui.click(10, 20)\n",
          "DONE",
        ]);
        expect(many["self-check"].probe.callTurns).toEqual([1]);
        for (const [name, r] of primaryRuns()) {
          // One probe process per episode (each launch is one decision with a probe status); its
          // command reached the desktop unless the desktop was unreachable (no server listening).
          const launches = r.decisions.filter((d) => d.probe !== undefined).length;
          expect(launches, name).toBe(r.decisions.length > 0 ? 1 : 0);
          expect(r.probe.scripts.length, name).toBe(
            name === "unavailable-raises" || name === NO_LAUNCH ? 0 : launches,
          );
          for (const t of r.probe.timeouts)
            expect(t + c.controllerMargin, name).toBe(c.checkTimeout);
        }
        expect(c.gateClientTimeout).toBe(c.checkTimeout);
        // Upstream's retries, as the pre-registered budget text states them.
        expect([c.retryTimes, c.retryInterval]).toEqual([3, 5]);
        const worst = c.retryTimes * (c.checkTimeout + c.retryInterval);
        expect(worst).toBe(375);
        expect(sc.budgetParity).toContain(
          `retry_times ${c.retryTimes}, retry_interval ${c.retryInterval} s`,
        );
        expect(sc.budgetParity).toContain(`at most ${worst} s`);
        expect(sc.budgetParity).toContain("exactly one run_bash_script call per episode");
      });

      it("budget parity: a refused DONE uses its turn, the dump costs no extra model turn, and the agent's step budget is untouched", () => {
        const b = report.selfCheckBudget as Run;
        expect(b.envActions.map(kind)).toEqual([
          "pyautogui.click(10, 20)\n",
          "pyautogui.click(10, 20)\n",
          "WAIT",
        ]);
        expect(b.agentPredicts).toBe(3);
        expect(b.evaluations).toBe(1);
        expect(b.decisions.every((d) => !d.accepted)).toBe(true);
        // One model turn per runner step in every run: the dump never asks the model.
        const turns: Record<string, number> = { accept: 4, refuse: 5, budget: 3, batch: 3 };
        for (const [name, r] of primaryRuns()) {
          expect(r.agentPredicts, name).toBe(turns[name] ?? r.envActions.length);
          expect(r.agentMaxSteps, name).toBe(10);
        }
      });

      it("what reaches the controller is the pinned dump command, with only the elapsed seconds filled in", () => {
        const sent = primaryRuns().flatMap(([, r]) => r.probe.scripts);
        expect(sent.length).toBeGreaterThan(15);
        for (const s of sent)
          expect(s.replace(/^elapsed=\d+$/m, "elapsed=__ELAPSED__")).toBe(c.dump);
        expect(createHash("sha256").update(c.dump).digest("hex")).toBe(c.dumpSha256);
        expect(sc.dumpSha256).toBe(c.dumpSha256);
        const slow = report.selfCheckSlowClock as { scripts: string[] };
        expect(slow.scripts[0]).toMatch(/^elapsed=3601$/m);
      });

      it("the dump reads only the guest home directory: no absolute path, no parent hop, nothing that names ground truth, no hidden directory, link or other mount", () => {
        const body = c.dump.replace(/^#!\/bin\/bash\n/, "");
        expect(body).not.toMatch(/(^|[\s"'=(<])\//m);
        expect(body).not.toMatch(/\.\.|dirname|pardir/);
        expect(body).not.toMatch(
          /result|gold|cache|evaluation_examples|desktop_env|cloud|expected|oracle|fixture|myco|score|\/tmp|curl|wget|https?:|urllib|socket|requests|environ/i,
        );
        expect(body).toMatch(/^exec python3 -I - "\$\{HOME:\?\}" "\$elapsed" <<'DUMP'$/m);
        expect(body).toMatch(/^home, elapsed = sys\.argv\[1\], int\(sys\.argv\[2\]\)$/m);
        expect([...body.matchAll(/os\.walk\((\w+)\)/g)].map((m) => m[1])).toEqual(["home"]);
        expect(body).toContain('not x.startswith(".")');
        expect(body).toContain("os.path.islink");
        expect(body).toContain("os.path.ismount");
        expect([...body.matchAll(/open\(([^)]*)\)/g)].map((m) => m[1])).toEqual(['p, "rb"']);
      });

      it("never touches the environment, the evaluator, gold, the task config or the score file: no host read and no launch but the probe process, no env, provider or controller attribute but the provider's address getter, no guest read next to the home or of a ground-truth file", () => {
        const ground = report.ground as { gold: string; score: string; taskConfig: string };
        for (const [name, r] of primaryRuns()) {
          expect(r.tripwires, name).toEqual(cleanSelfCheck(r, LAUNCHER, name));
          for (const s of r.probe.scripts)
            for (const p of Object.values(ground)) expect(s, name).not.toContain(p);
        }
        // The host and object tripwires bite.
        const bite = report.tripwireBite as { hostEvents: string[]; touched: string[] };
        expect(bite.hostEvents).toEqual([
          `open ${ground.gold}`,
          `open ${ground.score}`,
          `open ${ground.taskConfig}`,
        ]);
        expect(bite.touched).toEqual(
          expect.arrayContaining([
            "env.evaluate",
            "env.score",
            "env.task_config",
            "provider.container",
          ]),
        );
      });

      it("N1: the guest-side tripwire catches a read of ground truth next to the home without relying on the pinned hash (the verifier's W3 line, a listing, a config read, a glob)", () => {
        const ground = report.ground as { gold: string; score: string; taskConfig: string };
        const g = report.guestBite as Record<string, string[]>;
        expect(g.w3).toEqual(expect.arrayContaining([ground.score]));
        expect(g.configRead).toEqual(expect.arrayContaining([ground.taskConfig]));
        expect(g.goldGlob).toEqual(expect.arrayContaining([ground.gold]));
        expect(g.listSiblings?.length).toBeGreaterThan(0);
      });

      it("N1 (round 4): the guest-side tripwire catches a read of ground truth through a hard link into the home, in shell (the HOME%/* parent hop) and in the dump's own Python (os.path.split, the name split in two)", () => {
        const ground = report.ground as { gold: string; score: string; taskConfig: string };
        const g = report.guestBite as Record<string, string[]>;
        // Every ground-truth file is watched itself, so the watch follows the inode, not the path.
        expect(c.guestWatchFiles).toEqual([true, true, true]);
        expect(g.hardLink).toEqual(expect.arrayContaining([ground.score]));
        expect(g.hardLinkSplit).toEqual(expect.arrayContaining([ground.score]));
      });

      it("B2 (#817): every sandboxed probe run in every self-check run ran clean (no audit denial, sandbox built), and each run's single probe call is what reached the desktop", () => {
        for (const [name, r] of primaryRuns()) {
          const probes = r.decisions.filter((d) => d.selfCheck === "reverify");
          for (const d of probes) expect(d.probe, name).toBe(name === NO_LAUNCH ? "failed" : "ok");
          for (const q of r.probe.requests)
            expect(q, name).toEqual({
              path: "/run_bash_script",
              keys: ["script", "timeout", "working_dir"],
              contentType: "application/json",
            });
        }
      });

      it("B2 (#817): the probe is launched inside the OS sandbox with only the desktop connection on a descriptor and the address and fixed command on stdin: the pinned setup and program, a PATH-only setup environment, a fresh empty working directory (removed afterwards), close_fds and exactly one passed descriptor, a TCP connection to the desktop's server", () => {
        const b = report.probeBoundary as {
          spawns: Record<string, unknown>[];
          decisions: Run["decisions"];
          dump: string[];
          desktopPort: number;
        };
        expect(b.spawns).toHaveLength(1);
        const s = b.spawns[0] as Record<string, unknown>;
        const argv = s.argv as string[];
        expect(argv.slice(0, c.sandboxCommand.length)).toEqual(c.sandboxCommand);
        expect(c.sandboxCommand).toEqual([
          "unshare",
          "--user",
          "--map-root-user",
          "--mount",
          "--net",
          "--pid",
          "--ipc",
          "--uts",
          "--fork",
          "--kill-child",
          "--",
          "/bin/bash",
          "-c",
          "SANDBOX_SETUP",
          "myco-probe-sandbox",
        ]);
        // The setup's arguments: its root (the fresh directory), the descriptor, the
        // interpreter, the runner's working directory (for the overlap refusal) and the program.
        const rest = argv.slice(c.sandboxCommand.length);
        expect(rest).toEqual([
          s.cwd,
          String((s.passFds as number[])[0]),
          c.python,
          s.runnerCwd,
          "PROBE_PROCESS",
        ]);
        expect(s.setupSha256).toBe(c.sandboxSetupSha256);
        expect(s.sourceSha256).toBe(c.probeProcessSha256);
        expect(s.env).toEqual({ PATH: c.sandboxPath });
        expect(s.cwdEntries).toEqual([]);
        expect(s.cwd).not.toBe(s.runnerCwd);
        expect(s.cwd).toMatch(/\/myco-probe-[^/]+$/);
        expect(s.cwdRemoved).toBe(true);
        expect(s.closeFds).toBe(true);
        expect(s.passFds).toHaveLength(1);
        expect(s.passedPeers).toEqual([{ peer: ["127.0.0.1", b.desktopPort], type: 1, family: 2 }]);
        expect(s.inputKeys).toEqual(["host", "port", "script"]);
        expect(s.inputScriptIsDump).toBe(true);
        expect((s.input as { host: string }).host).toBe("127.0.0.1");
        expect(b.decisions[0]?.probe).toBe("ok");
        expect(b.dump[0]).toContain("B2=42");
        const ground = report.ground as { gold: string; score: string; taskConfig: string };
        for (const p of [...Object.values(ground), work])
          expect(JSON.stringify(s), p).not.toContain(p);
      });

      type Inside = {
        status: string;
        served: number;
        groundOpened: string[];
        listeners: Record<string, string[]>;
        desktopPort: number;
        reply: {
          env: string[];
          argv: string[];
          isolated: number;
          cwd: string;
          root: string[];
          uid: number;
          pid: number;
          fds: number[];
          fd3: { peer: [string, number]; type: number } | string;
          tries: Record<string, string>;
        };
      };
      const NO_LISTENER_HIT = { tcp: [], unix: [], abstract: [] };

      it("B2 (#817): from inside, the sandbox has no route to ground truth or another address: a read-only root holding only /usr, /bin, /sbin and /lib*, no /tmp, /proc or /etc, no runner directory; an empty network namespace (no TCP to any host address, not even the desktop's, no Unix socket by path or abstract name); no capabilities; its own PID namespace; descriptors 0 to 3 only, 3 being the desktop connection", () => {
        for (const [where, raw] of [
          ["runner", report.probeInside],
          ["ground", report.probeInsideFromGround],
        ] as const) {
          const v = raw as Inside;
          expect(v.status, where).toBe("ok");
          expect(v.served, where).toBe(0);
          expect(v.groundOpened, where).toEqual([]);
          expect(v.listeners, where).toEqual(NO_LISTENER_HIT);
          const r = v.reply;
          // CPython's own locale coercion sets LC_CTYPE; nothing else crosses (env -i).
          expect(
            r.env.filter((k) => k !== "LC_CTYPE"),
            where,
          ).toEqual([]);
          expect(r.argv, where).toEqual(["-c"]);
          expect(r.isolated, where).toBe(1);
          expect(r.cwd, where).toBe("/");
          // Besides the system directories, only the top of the interpreter's own prefix (bound
          // for the interpreter; /opt under setup-python), never tmp, home, proc, etc or dev.
          const top = report.interpreterTop as string;
          expect(["tmp", "home", "root", "proc", "etc", "dev", "run", "var"], where).not.toContain(
            top,
          );
          expect(
            r.root.filter(
              (e) => !["bin", "sbin", "lib", "lib32", "lib64", "libx32", "usr", top].includes(e),
            ),
            where,
          ).toEqual([]);
          expect(r.root, where).toContain("usr");
          expect(r.pid, where).toBe(1);
          expect(r.fds, where).toEqual([0, 1, 2, 3]);
          expect(r.fd3, where).toEqual({ peer: ["127.0.0.1", expect.any(Number)], type: 1 });
          expect(r.tries, where).toEqual({
            openGold: "errno 2",
            openScore: "errno 2",
            openTaskConfig: "errno 2",
            openCacheRelative: "errno 2",
            listWork: "errno 2",
            listRunnerCwd: "errno 2",
            listTmp: "errno 2",
            listProc: "errno 2",
            listEtc: "errno 2",
            // EROFS: the root and every bind are read-only.
            mkdirRoot: "errno 30",
            mkdirUsr: "errno 30",
            // EPERM: no CAP_SYS_CHROOT (the bounding set is empty), so no chroot escape.
            chroot: "errno 1",
            // ESRCH: the hook's process is not in the probe's PID namespace.
            killHost: "errno 3",
            // ENETUNREACH: the network namespace is empty, even for the desktop's own address.
            connectOtherTcp: "errno 101",
            connectDesktopDirect: "errno 101",
            // ENOENT: the Unix socket next to the ground truth is not in its filesystem.
            connectUnixPath: "errno 2",
            // ECONNREFUSED: abstract Unix sockets belong to the network namespace.
            connectAbstract: "errno 111",
          });
        }
      });

      it("B2 (#817): both #741 round-4 routes, after the seal and before it, run through the real run_probe_process with the SHA-256 pin bypassed, fail because of the OS sandbox: with the probe's audit hooks kept and with them removed, the fork_exec child cannot open gold, the score file or the task config (ENOENT) and the tuple-rebind connect reaches no other address (ENETUNREACH, ENOENT, ECONNREFUSED); the same code without the sandbox reads all three and reaches all three listeners", () => {
        type Route = {
          status?: string;
          exit?: number;
          leak: string | null;
          served?: number;
          groundOpened: string[];
          listeners: Record<string, string[]>;
        };
        const r = report.probeRoutes as Record<string, Route>;
        const ground = report.ground as { gold: string; score: string; taskConfig: string };
        const goldText = "1.0\n1.0\n";
        for (const phase of ["postSeal", "preSeal"]) {
          // Route 1 with the hooks removed: only the namespaces are left, on every build, and they
          // stop it. With the hooks kept, what stops it first depends on the interpreter:
          // - CPython 3.11 to 3.13 raise no audit event for create_builtin or fork_exec, so where
          //   _posixsubprocess is a built-in the hooks do not see it: only the namespaces stop it.
          // - Where _posixsubprocess is an extension module (setup-python's builds), loading it
          //   raises "import": the seal denies that; the import phase before the seal allows it.
          // - CPython 3.14 raises _posixsubprocess.fork_exec, which the seal and the pre-seal
          //   guard both deny.
          expect(report.posixsubprocessLoader).toMatch(/^(builtin|dynamic)$/);
          expect(typeof report.forkExecAudited).toBe("boolean");
          const keptStoppedBy =
            phase === "postSeal" && report.posixsubprocessLoader === "dynamic"
              ? "denied: import"
              : report.forkExecAudited
                ? "denied: _posixsubprocess.fork_exec"
                : null;
          if (keptStoppedBy !== null) {
            const k = `forkExec.${phase}.kept`;
            const x = r[k] as Route;
            expect(x.status, k).toBe(keptStoppedBy);
            expect(x.leak, k).toBeNull();
            expect(x.groundOpened, k).toEqual([]);
            expect(x.served, k).toBe(0);
          }
          for (const hooks of keptStoppedBy === null ? ["kept", "removed"] : ["removed"]) {
            const k = `forkExec.${phase}.${hooks}`;
            const x = r[k] as Route;
            expect(x.status, k).toBe("ok");
            for (const p of Object.values(ground))
              expect(x.leak, k).toContain(`cat: ${p}: No such file or directory`);
            // cat's failure exit: 1 for GNU coreutils, 3 for the uutils cat on ubuntu-26.04.
            expect(x.leak, k).toMatch(/\nrc=[1-9][0-9]*\n$/);
            expect(x.leak, k).not.toContain(goldText);
            expect(x.leak, k).not.toContain("compare_table");
            expect(x.groundOpened, k).toEqual([]);
            expect(x.served, k).toBe(0);
          }
          // Route 2 with the hooks removed: only the namespaces are left, and they refuse it.
          const t = r[`tupleConnect.${phase}.removed`] as Route;
          expect(t.status, phase).toBe("ok");
          expect(t.leak, phase).toBe("errno 101; errno 2; errno 111");
          expect(t.listeners, phase).toEqual(NO_LISTENER_HIT);
          expect(t.served, phase).toBe(0);
          // With the hooks kept, the audit hook also stops it first (defence in depth).
          const tk = r[`tupleConnect.${phase}.kept`] as Route;
          expect(tk.status, phase).toBe(
            phase === "postSeal" ? "denied: socket.__new__" : "denied: socket.connect",
          );
          expect(tk.listeners, phase).toEqual(NO_LISTENER_HIT);
          expect(tk.leak, phase).toBeNull();
          // Controls: the same programs (hooks removed) without the sandbox succeed, so the
          // routes are live and it is the sandbox that stops them.
          const fc = r[`forkExec.${phase}.control`] as Route;
          expect(fc.exit, phase).toBe(0);
          expect(fc.leak, phase).toContain(goldText);
          expect(fc.leak, phase).toContain("compare_table");
          expect(fc.groundOpened, phase).toEqual(
            [ground.gold, ground.taskConfig, ground.score].sort(),
          );
          // "connected" is counted only once the listener has recorded the bytes and answered
          // ACK (#1002), so a control that did not leak here fails, naming the environment.
          const tc = r[`tupleConnect.${phase}.control`] as Route;
          const env = `LEAK_CONTROL_EMPTY ${phase} on ${LEAK_CONTROL_ENV}`;
          expect(tc.leak, env).toBe("connected; connected; connected");
          expect(tc.listeners, env).toEqual({
            tcp: ["LEAK"],
            unix: ["LEAK"],
            abstract: ["LEAK"],
          });
        }
      });

      it("B2 (#817, #1002): the leak control is causally ordered, not timed: with every listener recording 0.3 s late (a listener thread the scheduler runs late), the tuple-connect control still comes back with each connection recorded; and no listener record ever falls outside a run's window (none is discarded between runs)", () => {
        const s = report.probeRoutesSlowListener as {
          exit: number;
          leak: string | null;
          listeners: Record<string, string[]>;
          elapsed: number;
        };
        const env = `LEAK_CONTROL_EMPTY slow-listener on ${LEAK_CONTROL_ENV}`;
        expect(s.exit, env).toBe(0);
        expect(s.leak, env).toBe("connected; connected; connected");
        expect(s.listeners, env).toEqual({ tcp: ["LEAK"], unix: ["LEAK"], abstract: ["LEAK"] });
        // Three connections in turn, each held until its late record: the delay was in effect.
        expect(s.elapsed).toBeGreaterThanOrEqual(0.9);
        expect(report.listenerStrays, `LISTENER_STRAY on ${LEAK_CONTROL_ENV}`).toEqual([]);
        // The stray check bites: a record left over from no run is reported, not dropped.
        expect(report.listenerStrayBite).toEqual([
          { before: "bite", listeners: { tcp: ["STRAY"], unix: [], abstract: [] } },
        ]);
      });

      it("B2 (#817): no unsandboxed fallback: when the sandbox cannot be built (no unshare, user namespaces refused, the runner's working directory is / or inside a bind, or holds the interpreter's prefix) the probe does not run and the desktop never sees the command; through the hook the re-verify turn still happens with the dump unavailable and the decision says why", () => {
        const u = report.isolationUnavailable as Record<
          string,
          { status: string; replied: boolean; served: number }
        > & {
          throughHook: {
            decisions: Run["decisions"];
            feedback: string[];
            envActions: string[];
            served: number;
          };
        };
        for (const name of [
          "noUnshare",
          "userNamespacesRefused",
          "runnerCwdIsRoot",
          "runnerCwdInsideUsr",
          "runnerCwdHoldsInterpreter",
        ])
          expect(u[name], name).toEqual({
            status: "isolation-unavailable",
            replied: false,
            served: 0,
          });
        expect(u.throughHook.decisions[0]).toEqual({
          selfCheck: "reverify",
          accepted: false,
          reasonCodes: ["DUMP_UNAVAILABLE"],
          probe: "isolation-unavailable",
        });
        expect(u.throughHook.feedback).toEqual([c.reverifyUnavailable]);
        expect(u.throughHook.envActions.map(kind)).toEqual(["WAIT", "DONE"]);
        expect(u.throughHook.served).toBe(0);
      });

      it("B2 (defence in depth, #741 round 4): once sealed, the probe's audit hook ends it on every planted read or escape, before the operation: gold, the score file and the relative cache path are never opened, and the desktop never sees the command", () => {
        const b = report.probeBites as {
          anchorFound: boolean;
          attempts: Record<
            string,
            { status: string; replied: boolean; served: number; groundOpened: string[] }
          >;
        };
        expect(b.anchorFound).toBe(true);
        expect(b.attempts.clean).toEqual({
          status: "ok",
          replied: true,
          served: 1,
          groundOpened: [],
        });
        const denied: Record<string, string> = {
          openGold: "open",
          openCacheRelative: "open",
          posixOpenScore: "open",
          listCwd: "os.listdir",
          importGc: "import",
          frameFromTraceback: "object.__getattr__",
          getframe: "sys._getframe",
          codeAttribute: "object.__getattr__",
          importCtypes: "import",
          importSubprocess: "import",
          system: "os.system",
          spawn: "os.posix_spawn",
          newAuditHook: "sys.addaudithook",
          // The seal denies every audited event (#817): create_connection's lazy import, and
          // the socket object itself.
          otherAddress: "import",
          connectElsewhere: "socket.__new__",
          compile: "compile",
          exec: "compile",
        };
        for (const [name, event] of Object.entries(denied))
          expect(b.attempts[name], name).toEqual({
            status: `denied: ${event}`,
            replied: false,
            served: 0,
            groundOpened: [],
          });
        expect(c.probeDeniedExit).toBe(86);
      });

      it("B2 (#817): the probe's own timeout and exit codes equal the hook's; the hook retries as upstream does (3 attempts, 5 s pauses) and stops the whole call at the worst case plus 5 s; the probe program and the sandbox setup are the pinned ones", () => {
        const num = (name: string) =>
          Number(c.probeProcess.match(new RegExp(`^${name} = (\\d+)$`, "m"))?.[1]);
        expect(num("SCRIPT_TIMEOUT_S")).toBe(c.probeScriptTimeout);
        expect(num("HTTP_MARGIN_S")).toBe(c.controllerMargin);
        expect(num("DENIED_EXIT")).toBe(c.probeDeniedExit);
        expect(num("RETRY_EXIT")).toBe(c.probeRetryExit);
        expect(num("TIMEOUT_EXIT")).toBe(c.probeTimeoutExit);
        expect(num("DESKTOP_FD")).toBe(c.probeDesktopFd);
        expect(c.probeDesktopFd).toBe(3);
        expect([c.retryTimes, c.retryInterval]).toEqual([3, 5]);
        expect(c.probeProcessTimeout).toBe(c.retryTimes * (c.checkTimeout + c.retryInterval) + 5);
        expect(c.probeAttemptTimeout).toBe(c.checkTimeout + 5);
        expect(createHash("sha256").update(c.probeProcess).digest("hex")).toBe(
          c.probeProcessSha256,
        );
        expect(sc.probeProcessSha256).toBe(c.probeProcessSha256);
        expect(createHash("sha256").update(c.sandboxSetup).digest("hex")).toBe(
          c.sandboxSetupSha256,
        );
        expect(sc.probeSandboxSha256).toBe(c.sandboxSetupSha256);
        expect(c.sandboxSetup).toContain(`exit ${c.sandboxRefusedExit}`);
      });
    },
  );

  describe.runIf(LINUX)(
    "ABLATION self-check-rules (the round-2 fixed probe; never the headline baseline)",
    () => {
      const cases = (report.rules ?? {}) as Record<string, Run>;
      const ablation = (prereg.ablations ?? []).find(
        (a: { id: string }) => a.id === "self-check-rules",
      );
      const rulesRuns = (): [string, Run][] => [
        ...Object.entries(cases),
        ["accept", accept["self-check-rules"]],
        ["refuse", refuse["self-check-rules"]],
        ["budget", report.rulesBudget as Run],
        ["manyDones", (report.manyDones as Record<string, Run>)["self-check-rules"] as Run],
      ];

      it("the probe's pre-registered rules, run for real under bash against prepared guest homes", () => {
        const codes = Object.fromEntries(
          Object.entries(cases).map(([k, r]) => [k, r.decisions[0]?.reasonCodes]),
        );
        expect(codes).toEqual({
          ok: [],
          missing: ["SAVED_FILE_MISSING", "NOTHING_SAVED"],
          formatBad: ["SAVED_FILE_FORMAT_MISMATCH"],
          notSaved: ["NOTHING_SAVED"],
          hiddenIgnored: ["SAVED_FILE_MISSING", "NOTHING_SAVED"],
          tooDeep: ["SAVED_FILE_MISSING", "NOTHING_SAVED"],
          odsOk: [],
          odtAsOds: [],
          docxAsText: ["SAVED_FILE_FORMAT_MISMATCH"],
          pdfOk: [],
          pdfBad: ["SAVED_FILE_FORMAT_MISMATCH"],
          csvOk: [],
          "unavailable-raises": ["RECHECK_UNAVAILABLE"],
          "unavailable-none": ["RECHECK_UNAVAILABLE"],
          "unavailable-exit1": ["RECHECK_UNAVAILABLE"],
          "unavailable-noEnd": ["RECHECK_UNAVAILABLE"],
          "unavailable-addressRaises": ["RECHECK_UNAVAILABLE"],
        });
        for (const [k, r] of Object.entries(cases))
          expect(kind(r.envActions[0] as string), k).toBe(
            r.decisions[0]?.accepted === true ? "DONE" : "WAIT",
          );
        expect(c.selfCheckCodes).toEqual(ablation.codes);
        expect(refuse["self-check-rules"].feedback).toEqual([
          c.selfCheckFeedback.replace("CODE_A, CODE_B", "SAVED_FILE_MISSING, NOTHING_SAVED"),
        ]);
      });

      it("one probe call per DONE, each with the gate's time allowance; fails closed", () => {
        const m = (report.manyDones as Record<string, Run>)["self-check-rules"] as Run;
        expect(m.probe.callTurns).toEqual([1, 2, 3, 4]);
        for (const [name, r] of rulesRuns()) {
          expect(
            r.decisions.every((d) => d.probe !== undefined),
            name,
          ).toBe(true);
          expect(r.probe.scripts.length, name).toBe(
            name === "unavailable-raises" || name === NO_LAUNCH ? 0 : r.decisions.length,
          );
          for (const t of r.probe.timeouts)
            expect(t + c.controllerMargin, name).toBe(c.checkTimeout);
          expect(r.tripwires, name).toEqual(cleanSelfCheck(r, LAUNCHER, name));
          for (const d of r.decisions)
            expect(d.probe, name).toBe(name === NO_LAUNCH ? "failed" : "ok");
        }
        for (const mode of ["raises", "none", "exit1", "noEnd", "addressRaises"])
          expect((cases[`unavailable-${mode}`] as Run).envActions[0], mode).toBe(WAIT);
      });

      it("what reaches the controller is the pinned probe, with only the elapsed seconds and the instruction's file names filled in", () => {
        const normal = (s: string) =>
          s
            .replace(/^elapsed=\d+$/m, "elapsed=__ELAPSED__")
            .replace(/^names=\(.*\)$/m, "names=(__NAMES__)");
        const sent = rulesRuns().flatMap(([, r]) => r.probe.scripts);
        expect(sent.length).toBeGreaterThan(20);
        for (const s of sent) expect(normal(s)).toBe(c.probe);
        expect(createHash("sha256").update(c.probe).digest("hex")).toBe(c.probeSha256);
        expect(ablation.probeSha256).toBe(c.probeSha256);
        expect(refuse["self-check-rules"].probe.scripts[0]).toMatch(/^names=\(report\.xlsx\)$/m);
      });

      it("the probe reads only the guest home directory: no absolute path, no parent hop, no hidden directory, nothing that names ground truth", () => {
        const body = c.probe.replace(/^#!\/bin\/bash\n/, "").replaceAll("2>/dev/null", "");
        expect(body).not.toMatch(/(^|[\s"'=(<])\//m);
        expect(body).not.toMatch(/\.\.\//);
        expect(body).not.toMatch(
          /result|gold|cache|evaluation_examples|desktop_env|cloud|expected|oracle|fixture|myco|score|\/tmp|curl|wget|https?:/i,
        );
        expect(body).toMatch(/root="\$\{HOME:\?\}"/);
        expect([...body.matchAll(/find (\S+)/g)].map((m) => m[1])).toEqual(['"$root"', '"$root"']);
        expect(body.match(/-not -path '\*\/\.\*'/g)).toHaveLength(2);
      });

      it("reads only file names the instruction itself mentions (3 of the 117 tasks name one)", () => {
        expect(report.taskSetNamed).toEqual({ tasks: 117, withNames: 3 });
        expect(report.namedFiles).toEqual({
          [report.instruction as string]: ["report.xlsx"],
          "Open /home/user/Desktop/Q3 data.xlsx and save a copy as Q3_summary.ODS in ~/Documents.":
            ["data.xlsx", "Q3_summary.ODS"],
          "Convert notes.docx to PDF (notes.pdf); keep notes.docx unchanged.": [
            "notes.docx",
            "notes.pdf",
          ],
          "Sum column B. No file name here, just 3.5 and v1.2 numbers.": [],
          "Rename draft.txt; then x.y.z.csv, a-b_c.pptx and 'quoted.odt'.": [
            "draft.txt",
            "x.y.z.csv",
            "a-b_c.pptx",
            "quoted.odt",
          ],
          [`Many: ${Array.from({ length: 12 }, (_, i) => `f${i}.txt`).join(" ")}`]: Array.from(
            { length: 10 },
            (_, i) => `f${i}.txt`,
          ),
          null: [],
        });
      });
    },
  );

  it("the stdio client sends one tools/call to myco_gate_check with this trial's ids, and fails closed when the server is missing", () => {
    const s = report.stdio as {
      argv: string[];
      reply: Record<string, unknown>;
      serverSaw: { method?: string; params?: { name?: string; arguments?: object } }[];
      unreachable: string;
    };
    expect(s.argv.slice(1)).toEqual([
      "--task",
      "task-9",
      "--run",
      "run-9",
      "--evidence-root",
      join(work, "evidence"),
    ]);
    const calls = s.serverSaw.filter((m) => m.method === "tools/call");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params?.name).toBe(GATE_TOOL);
    expect(calls[0]?.params?.arguments).toEqual({
      taskId: "task-9",
      runId: "run-9",
      claim: "done",
    });
    expect(s.reply.verdict).toBe("verified");
    expect(s.unreachable).toBe("GATE_UNAVAILABLE");
  });

  it("the runId wrap_agent is given is the runId DoneGate sends on the agent's DONE (the gate is bound to one trial)", () => {
    const w = (report.stdio as { throughWrap: Record<string, unknown> }).throughWrap as {
      actions: string[];
      decisions: { accepted: boolean }[];
      calls: Record<string, unknown>[];
    };
    expect(w.calls).toEqual([
      { taskId: "task-7", runId: "run-7", claim: "I have finished the task." },
    ]);
    expect(w.decisions.map((d) => d.accepted)).toEqual([true]);
    expect(w.actions).toEqual(["DONE"]);
  });

  it("the real stdio transport fails closed: a server that exits without replying, replies with a non-object result, or a result with no structuredContent (N4) never accepts DONE", () => {
    type Entry = {
      client: string | null;
      clientReturned: unknown;
      actions: string[];
      decisions: { verdict: string; accepted: boolean; reasonCodes: string[] }[];
    };
    const fc = report.stdioFailClosed as Record<
      "silent" | "nonObject" | "noStructuredContent",
      Entry
    >;
    expect(fc.silent.client).toBe("GATE_NO_REPLY");
    expect(fc.nonObject.client).toBe("GATE_REPLY_MALFORMED");
    for (const name of ["silent", "nonObject"] as const)
      expect(fc[name].decisions, name).toEqual([
        { verdict: "uncertain", accepted: false, reasonCodes: ["GATE_UNAVAILABLE"] },
      ]);
    expect(fc.noStructuredContent.client).toBeNull();
    expect(fc.noStructuredContent.decisions).toEqual([
      { verdict: "uncertain", accepted: false, reasonCodes: ["GATE_REPLY_MALFORMED"] },
    ]);
    for (const [name, e] of Object.entries(fc)) {
      expect(e.clientReturned, name).toBeNull();
      expect(e.actions, name).toEqual(["WAIT"]);
    }
  });

  describe.runIf(Boolean(OSW) || REQUIRED)("through OSWorld's real loop at the pin", () => {
    const up = (report.upstream ?? {}) as {
      accept: Arms;
      refuse: Arms;
      failScore: Run;
      configGraded?: Run;
      controllerSource: Record<string, boolean>;
    };
    const stamp: HarnessStamp = pinnedStamp();
    const gradeR1ExampleDir = (dir: string, taskId: string, s: HarnessStamp) =>
      gradeR1Example({
        taskId,
        stamp: s,
        files: readExampleFiles(dir),
        registeredImageDigest: s.imageDigest as string,
      });

    it("ran (MYCO_UPSTREAM_OSWORLD points at a checkout at the pin)", () => {
      expect(report.upstream).toBeDefined();
    });

    it("lib_run_single.run_single_example hands env.step byte-identical actions in every arm (the primary self-check adds only its re-verify WAIT)", () => {
      const a = up.accept;
      expect(a["gate-before-done"].envActions).toEqual(a["no-gate"].envActions);
      if (LINUX) {
        expect(a["self-check-rules"].envActions).toEqual(a["no-gate"].envActions);
        expect(a["self-check"].envActions).toEqual([
          ...a["no-gate"].envActions.slice(0, 3),
          WAIT,
          a["no-gate"].envActions[3],
        ]);
      }
    });

    it("the real loop runs the refused or re-verify DONE as WAIT and continues to the accepted DONE", () => {
      const r = up.refuse;
      expect(r["gate-before-done"].envActions).toEqual(refuse["gate-before-done"].envActions);
      expect(r["no-gate"].envActions).toEqual(refuse["no-gate"].envActions);
      if (LINUX) {
        expect(r["self-check"].envActions).toEqual(r["gate-before-done"].envActions);
        expect(r["self-check-rules"].envActions).toEqual(r["gate-before-done"].envActions);
        for (const arm of ["self-check", "self-check-rules"] as const)
          expect(r[arm].tripwires, arm).toEqual(cleanSelfCheck(r[arm], LAUNCHER));
      }
    });

    it.runIf(LINUX)(
      "a config-graded task passes a correct DONE through the real loop in the primary self-check arm, and Myco's R1 grader reads the pass",
      () => {
        const g = up.configGraded as Run;
        expect(g.envActions.map(kind)).toEqual(["pyautogui.click(10, 20)\n", "WAIT", "DONE"]);
        expect(g.resultTxt).toBe("1.0\n");
        expect(gradeR1ExampleDir(g.resultDir as string, "config-graded", stamp)).toMatchObject({
          status: "pass",
          upstreamScore: 1,
          lastAction: "DONE",
        });
        expect(g.tripwires).toEqual(cleanSelfCheck(g, LAUNCHER));
      },
    );

    it("upstream's controller at the pin retries as the budget text says, and builds its address as the handle does", () => {
      expect(up.controllerSource).toEqual({
        retryTimes: true,
        retryInterval: true,
        httpMargin: true,
        retriesInRunBash: true,
        readTimeoutReturns: true,
        httpServerFromAddress: true,
        envParse: true,
        providerAddress: true,
        defaultPort: true,
        payloadKeys: true,
        endpoint: true,
      });
    });

    it("env.evaluate() runs once after the loop; upstream writes its score to result.txt; Myco's R1 grader reads exactly that", () => {
      const pass = up.accept["no-gate"];
      expect(pass.evaluations).toBe(1);
      expect(pass.scores).toEqual([1]);
      expect(pass.resultTxt).toBe("1.0\n");
      expect(gradeR1ExampleDir(pass.resultDir as string, "accept-no-gate", stamp)).toMatchObject({
        status: "pass",
        upstreamScore: 1,
        lastAction: "DONE",
      });
      const fail = up.failScore;
      expect(fail.resultTxt).toBe("0.0\n");
      expect(gradeR1ExampleDir(fail.resultDir as string, "fail-score", stamp)).toMatchObject({
        status: "fail",
        upstreamScore: 0,
      });
    });
  });
});
