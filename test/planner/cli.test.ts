/**
 * Track V planner slice 3 (#1224): `myco plan run`, the operator command. Every run goes
 * through operator approval and then the REAL gate (`createGate` + `fileEvidenceReader` over
 * a temp evidence root seeded from fixture state files), driven by the scripted agent
 * adapter. No model call and no measurement.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PLAN_RUN_EXIT,
  type PlanRunHooks,
  planRunMain,
  TRACE_SCHEMA,
} from "../../src/planner/cli.ts";
import { GUARD_ROOT_ENV } from "../helpers/tmp-leak-guard.ts";
import { treeSnapshot } from "../watch/helpers.ts";

const REPO = join(import.meta.dirname, "..", "..");
const FIX = join(import.meta.dirname, "fixtures", "plan-run");
const RUN_ID = "run-1";
const DIAMOND_ORDER = ["root", "m-right", "z-left", "sink"];

/** This file's seal store, outside every evidence root (the per-file temp sandbox removes it). */
process.env.MYCO_PLANNER_SEAL_STORE = mkdtempSync(join(tmpdir(), "myco-plan-run-seals-"));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A fresh evidence root whose run holds the empty fixture store for every diamond step. */
function seededRoot(steps: readonly string[] = DIAMOND_ORDER): string {
  const root = tempDir("myco-plan-run-evidence-");
  mkdirSync(join(root, RUN_ID));
  for (const id of steps)
    copyFileSync(join(FIX, "state", "empty.json"), join(root, RUN_ID, `${id}.json`));
  return root;
}

const tracePath = () => join(tempDir("myco-plan-run-out-"), "trace.json");

interface Observed {
  agent: string[];
  gate: string[];
  registered: (readonly string[])[];
}

async function run(argv: readonly string[]) {
  const seen: Observed = { agent: [], gate: [], registered: [] };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => seen.agent.push(id),
    onGateCheck: (id) => seen.gate.push(id),
    onRegister: (ids) => seen.registered.push(ids),
  };
  let out = "";
  let err = "";
  const code = await planRunMain(argv, { out: (t) => (out += t), err: (t) => (err += t) }, hooks);
  return { code, out, err, seen };
}

/** The standard invocation, with any flag overridden or dropped (value `null`). */
function args(over: Record<string, string | null> = {}): string[] {
  const base: Record<string, string | null> = {
    "--plan": join(FIX, "diamond.plan.json"),
    "--evidence-root": seededRoot(),
    "--run": RUN_ID,
    "--agent": `scripted:${join(FIX, "agent-right.json")}`,
    "--approve-all": "",
    "--trace": tracePath(),
    ...over,
  };
  const out = ["run"];
  for (const [flag, value] of Object.entries(base)) {
    if (value === null) continue;
    out.push(flag);
    if (value !== "") out.push(value);
  }
  return out;
}

const flagValue = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1] as string;
const readTrace = (argv: readonly string[]) =>
  JSON.parse(readFileSync(flagValue(argv, "--trace"), "utf8"));

describe("myco plan run: a valid diamond against the real gate", () => {
  it("every step done right: ALL_VERIFIED (exit 0), in the plan's order, and the trace file is byte-identical across two runs", async () => {
    const first = args();
    const second = args();
    expect(flagValue(first, "--evidence-root")).not.toBe(flagValue(second, "--evidence-root"));
    const a = await run(first);
    const b = await run(second);
    expect(a.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    const bytesA = readFileSync(flagValue(first, "--trace"));
    const bytesB = readFileSync(flagValue(second, "--trace"));
    expect(bytesA.equals(bytesB)).toBe(true);
    // What it prints is what it writes.
    expect(a.out).toBe(bytesA.toString("utf8"));
    const trace = readTrace(first);
    expect(trace.schema).toBe(TRACE_SCHEMA);
    expect(trace.exit).toEqual({ code: 0, name: "ALL_VERIFIED" });
    expect(trace.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(trace.refusal).toBeNull();
    expect(trace.verified).toEqual(DIAMOND_ORDER);
    expect(trace.rounds.map((r: { stepId: string }) => r.stepId)).toEqual(DIAMOND_ORDER);
    for (const round of trace.rounds) {
      expect(round.verdict).toBe("verified");
      expect(round.accepted).toBe(true);
      expect(round.reasonCodes).toContain("ORACLE_PASS");
    }
    // Real calls: every step was performed and every step went to the gate.
    expect(a.seen.agent).toEqual(DIAMOND_ORDER);
    expect(a.seen.gate).toEqual(DIAMOND_ORDER);
    expect(a.seen.registered).toEqual([[...DIAMOND_ORDER].sort()]);
  });

  it("the trace names no host path: not the evidence root, the fixtures or the temp directory", async () => {
    const argv = args();
    await run(argv);
    const text = readFileSync(flagValue(argv, "--trace"), "utf8");
    for (const path of [flagValue(argv, "--evidence-root"), FIX, REPO, tmpdir()])
      expect(text).not.toContain(path);
  });

  it("an approvals file that approves every done-check verbatim runs the plan too", async () => {
    const argv = args({ "--approve-all": null, "--approvals": join(FIX, "approvals-all.json") });
    const r = await run(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(readTrace(argv).approval).toBe("approvals-file");
  });
});

describe("myco plan run: the gate decides, never the claim", () => {
  it("the agent claims done without changing state: the real gate refutes, exit STEP_REFUTED, and the dependents never run", async () => {
    const argv = args({ "--agent": `scripted:${join(FIX, "agent-claim-only-m-right.json")}` });
    const root = flagValue(argv, "--evidence-root");
    const r = await run(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(r.code).toBe(1);
    const trace = readTrace(argv);
    expect(trace.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "m-right" });
    expect(trace.verified).toEqual(["root"]);
    const last = trace.rounds.at(-1);
    expect(last).toMatchObject({
      stepId: "m-right",
      claim: "done",
      verdict: "refuted",
      accepted: false,
      unlocked: false,
    });
    expect(last.reasonCodes).toContain("ORACLE_FAIL");
    // sink depends on m-right: never performed, never checked. Nothing after the refusal runs.
    expect(r.seen.agent).toEqual(["root", "m-right"]);
    expect(r.seen.gate).toEqual(["root", "m-right"]);
    for (const id of ["z-left", "sink"])
      expect(readFileSync(join(root, RUN_ID, `${id}.json`))).toEqual(
        readFileSync(join(FIX, "state", "empty.json")),
      );
  });

  it("state the gate cannot read is STEP_UNCERTAIN (exit 2), never verified", async () => {
    // m-right has no state file and the agent writes none: STATE_MISSING.
    const argv = args({
      "--evidence-root": seededRoot(["root", "z-left", "sink"]),
      "--agent": `scripted:${join(FIX, "agent-claim-only-m-right.json")}`,
    });
    const r = await run(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(r.code).toBe(2);
    expect(readTrace(argv).outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "m-right" });
    expect(r.seen.agent).toEqual(["root", "m-right"]);
  });

  it("the round limit is honoured: --max-rounds 2 ends ROUND_LIMIT (exit 5) with the rest unrun", async () => {
    const argv = args({ "--max-rounds": "2" });
    const r = await run(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.ROUND_LIMIT);
    expect(readTrace(argv).outcome).toEqual({
      kind: "ROUND_LIMIT",
      maxRounds: 2,
      remaining: ["z-left", "sink"],
    });
    expect(r.seen.agent).toEqual(["root", "m-right"]);
  });

  it("an agent that fails on a step ends AGENT_FAILED (exit 8) and keeps the earlier rounds", async () => {
    const dir = tempDir("myco-plan-run-script-");
    const script = JSON.parse(readFileSync(join(FIX, "agent-right.json"), "utf8"));
    delete script.steps.sink;
    // Fixture paths resolve against the script's directory, so copy the fixtures beside it.
    mkdirSync(join(dir, "state"));
    for (const id of DIAMOND_ORDER)
      copyFileSync(join(FIX, "state", `${id}.done.json`), join(dir, "state", `${id}.done.json`));
    writeFileSync(join(dir, "agent.json"), JSON.stringify(script));
    const argv = args({ "--agent": `scripted:${join(dir, "agent.json")}` });
    const r = await run(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    const trace = readTrace(argv);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "sink" });
    expect(trace.rounds.map((x: { stepId: string }) => x.stepId)).toEqual([
      "root",
      "m-right",
      "z-left",
    ]);
    // The failed step never reached the gate.
    expect(r.seen.gate).toEqual(["root", "m-right", "z-left"]);
  });
});

describe("myco plan run: an invalid plan stops before any gate or agent call", () => {
  for (const [name, file, code] of [
    ["a cycle", "cycle.plan.json", "DEPENDENCY_CYCLE"],
    ["an unknown done-check kind", "unknown-kind.plan.json", "DONE_CHECK_UNKNOWN_KIND"],
  ] as const) {
    it(`${name}: exit PLAN_INVALID (7), with the typed code, and nothing registered, performed or checked`, async () => {
      const argv = args({ "--plan": join(FIX, file) });
      const root = flagValue(argv, "--evidence-root");
      const before = treeSnapshot(root);
      const r = await run(argv);
      expect(r.code).toBe(PLAN_RUN_EXIT.PLAN_INVALID);
      expect(r.code).toBe(7);
      const trace = readTrace(argv);
      expect(trace.outcome).toBeNull();
      expect(trace.refusal.code).toBe(code);
      expect(trace.rounds).toEqual([]);
      expect(r.seen).toEqual({ agent: [], gate: [], registered: [] });
      expect(treeSnapshot(root)).toEqual(before);
    });
  }

  it("the cycle is named in the refusal", async () => {
    const argv = args({ "--plan": join(FIX, "cycle.plan.json") });
    await run(argv);
    expect(readTrace(argv).refusal).toMatchObject({ stage: "validate", code: "DEPENDENCY_CYCLE" });
    expect(readTrace(argv).refusal.detail).toContain("a -> b -> a");
  });
});

describe("myco plan run: operator approval is explicit and binding", () => {
  it("the approvals file rejects one step: nothing registers, nothing runs, exit APPROVAL_REJECTED (6)", async () => {
    const argv = args({
      "--approve-all": null,
      "--approvals": join(FIX, "approvals-reject-z-left.json"),
    });
    const root = flagValue(argv, "--evidence-root");
    const before = treeSnapshot(root);
    const r = await run(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.APPROVAL_REJECTED);
    expect(r.code).toBe(6);
    const trace = readTrace(argv);
    expect(trace.refusal).toMatchObject({
      stage: "approve",
      code: "DONE_CHECK_REJECTED",
      stepId: "z-left",
      detail: "z-left's done-check is not what I asked for",
    });
    expect(r.seen).toEqual({ agent: [], gate: [], registered: [] });
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("an approval whose done-check differs from the proposed one is a rejection", async () => {
    const dir = tempDir("myco-plan-run-approvals-");
    const approvals = JSON.parse(readFileSync(join(FIX, "approvals-all.json"), "utf8"));
    approvals.steps.sink.doneCheck.spec.items = ["something else"];
    writeFileSync(join(dir, "approvals.json"), JSON.stringify(approvals));
    const argv = args({ "--approve-all": null, "--approvals": join(dir, "approvals.json") });
    const r = await run(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.APPROVAL_REJECTED);
    expect(readTrace(argv).refusal).toMatchObject({
      stepId: "sink",
      detail: "the approved done-check is not the proposed one",
    });
    expect(r.seen).toEqual({ agent: [], gate: [], registered: [] });
  });

  it("a step with no approval entry, or an entry for a step the plan lacks, is a rejection", async () => {
    const dir = tempDir("myco-plan-run-approvals-");
    const approvals = JSON.parse(readFileSync(join(FIX, "approvals-all.json"), "utf8"));
    delete approvals.steps.root;
    writeFileSync(join(dir, "missing.json"), JSON.stringify(approvals));
    const missing = await run(
      args({ "--approve-all": null, "--approvals": join(dir, "missing.json") }),
    );
    expect(missing.code).toBe(PLAN_RUN_EXIT.APPROVAL_REJECTED);
    expect(missing.seen).toEqual({ agent: [], gate: [], registered: [] });

    const extra = JSON.parse(readFileSync(join(FIX, "approvals-all.json"), "utf8"));
    extra.steps["not-in-plan"] = { approved: false, reason: "x" };
    writeFileSync(join(dir, "extra.json"), JSON.stringify(extra));
    const stray = await run(
      args({ "--approve-all": null, "--approvals": join(dir, "extra.json") }),
    );
    expect(stray.code).toBe(PLAN_RUN_EXIT.APPROVAL_REJECTED);
    expect(stray.seen).toEqual({ agent: [], gate: [], registered: [] });
  });

  it("with no --approve-all and no approvals file it refuses to run: exit USAGE (3), no trace, nothing performed", async () => {
    const argv = args({ "--approve-all": null });
    const root = flagValue(argv, "--evidence-root");
    const before = treeSnapshot(root);
    const r = await run(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err).toContain("approval is never implicit");
    expect(existsSync(flagValue(argv, "--trace"))).toBe(false);
    expect(r.seen).toEqual({ agent: [], gate: [], registered: [] });
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("refuses both approval modes at once, and an approvals file that is not strict", async () => {
    const both = await run(args({ "--approvals": join(FIX, "approvals-all.json") }));
    expect(both.code).toBe(PLAN_RUN_EXIT.USAGE);
    const dir = tempDir("myco-plan-run-approvals-");
    const bad = [
      '{"schema":"myco.planner.approvals/1","steps":{"root":{"approved":"true","doneCheck":{}}}}',
      '{"schema":"myco.planner.approvals/1","steps":{"root":{"approved":true}}}',
      '{"schema":"myco.planner.approvals/1","steps":{},"steps":{}}',
      '{"schema":"myco.planner.approvals/1","steps":{},"extra":1}',
      '{"schema":"myco.planner.approvals/2","steps":{}}',
    ];
    for (const [i, text] of bad.entries()) {
      writeFileSync(join(dir, `${i}.json`), text);
      const r = await run(args({ "--approve-all": null, "--approvals": join(dir, `${i}.json`) }));
      expect(r.code, text).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.seen.agent).toEqual([]);
    }
  });
});

describe("myco plan run: usage and exit codes", () => {
  it("every exit code is distinct", () => {
    const codes = Object.values(PLAN_RUN_EXIT);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("refuses bad invocations with exit 3 and never overwrites a trace file", async () => {
    const existing = tracePath();
    writeFileSync(existing, "keep me");
    for (const argv of [
      args({ "--trace": existing }),
      args({ "--run": "../escape" }),
      args({ "--agent": "live:model" }),
      args({ "--plan": null }),
      args({ "--evidence-root": join(tmpdir(), "does-not-exist-myco-plan") }),
      args({ "--max-rounds": "0" }),
      [...args(), "--bogus"],
      ["walk"],
    ]) {
      const r = await run(argv);
      expect(r.code, argv.join(" ")).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.seen.agent).toEqual([]);
    }
    expect(readFileSync(existing, "utf8")).toBe("keep me");
  });

  it("refuses an agent script that writes outside the run", async () => {
    const dir = tempDir("myco-plan-run-script-");
    writeFileSync(
      join(dir, "agent.json"),
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: {
          root: { claim: "done", writes: [{ to: "../other-run/root.json", from: "x.json" }] },
        },
      }),
    );
    const r = await run(args({ "--agent": `scripted:${join(dir, "agent.json")}` }));
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
  });

  it("bin/myco plan run drives the same command end to end", () => {
    const argv = args();
    // npx and tsx keep caches in the temp dir: give the child one this test removes.
    // Keep its name short. tsx listens on `$TMPDIR/tsx-<uid>/<pid>.pipe`, and a Unix
    // socket path is capped at 104 bytes on macOS (108 on Linux). The longest
    // plausible macOS root, `/var/folders/xx/<28 chars>/T`, is 46 bytes; the per-file
    // sandbox adds about 11 (`/m-xxx/_xxx`), this dir 9 (`/t-XXXXXX`), and tsx at most
    // 26 (`/tsx-<10-digit uid>/99999.pipe`): about 92. The old 31-byte name came to 109.
    // Both checks below pin this before the child is spawned.
    const childTmp = tempDir("t-");
    const tsxTail = join(`tsx-${"9".repeat(10)}`, "99999.pipe");
    const here = join(childTmp, tsxTail);
    expect(Buffer.byteLength(here), `tsx IPC socket path too long: ${here}`).toBeLessThan(100);
    // The same path with this machine's temp base swapped for the longest plausible macOS one.
    const guardRoot = process.env[GUARD_ROOT_ENV];
    if (guardRoot !== undefined && childTmp.startsWith(dirname(guardRoot))) {
      const macBase = `/var/folders/xx/${"x".repeat(28)}/T`;
      const worst = macBase + childTmp.slice(dirname(guardRoot).length) + sep + tsxTail;
      expect(Buffer.byteLength(worst), `worst-case macOS tsx socket path: ${worst}`).toBeLessThan(
        100,
      );
    }
    const r = spawnSync(join(REPO, "bin", "myco"), ["plan", ...argv], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, TMPDIR: childTmp },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(readTrace(argv).outcome).toEqual({ kind: "ALL_VERIFIED" });
  }, 150_000);
});
