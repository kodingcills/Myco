/**
 * Track V planner slice 3 (#1224): the model-proposed-plan seam without a live call. A
 * proposer's reply always goes through `parsePlan`, `validatePlan` and operator approval; a
 * proposed plan never registers or runs without approval. The only `PlanProposer` shipped in
 * `src/` is `RecordedProposer`.
 */
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PLAN_RUN_EXIT, type PlanRunHooks, planRunMain } from "../../src/planner/cli.ts";
import {
  type PlanProposer,
  ProposalRefused,
  proposePlan,
  RECORDING_SCHEMA,
  RecordedProposer,
} from "../../src/planner/propose.ts";

const REPO = join(import.meta.dirname, "..", "..");
const FIX = join(import.meta.dirname, "fixtures", "plan-run");
const RUN_ID = "run-1";
const DIAMOND_ORDER = ["root", "m-right", "z-left", "sink"];
const GOAL = JSON.parse(readFileSync(join(FIX, "recorded-valid.json"), "utf8")).goal as string;

/** This file's seal store, outside every evidence root (the per-file temp sandbox removes it). */
process.env.MYCO_PLANNER_SEAL_STORE = mkdtempSync(join(tmpdir(), "myco-plan-propose-seals-"));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function seededRoot(): string {
  const root = tempDir("myco-plan-propose-evidence-");
  mkdirSync(join(root, RUN_ID));
  for (const id of DIAMOND_ORDER)
    copyFileSync(join(FIX, "state", "empty.json"), join(root, RUN_ID, `${id}.json`));
  return root;
}

function recording(response: string, goal = GOAL): string {
  return JSON.stringify({ schema: RECORDING_SCHEMA, goal, response });
}

async function runRecorded(
  recordingFile: string,
  extra: { approve?: boolean; goal?: string } = {},
) {
  const seen = { agent: [] as string[], gate: [] as string[], registered: 0 };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => seen.agent.push(id),
    onGateCheck: (id) => seen.gate.push(id),
    onRegister: () => (seen.registered += 1),
  };
  const trace = join(tempDir("myco-plan-propose-out-"), "trace.json");
  const argv = [
    "run",
    "--recorded",
    recordingFile,
    "--goal",
    extra.goal ?? GOAL,
    "--evidence-root",
    seededRoot(),
    "--run",
    RUN_ID,
    "--agent",
    `scripted:${join(FIX, "agent-right.json")}`,
    ...(extra.approve === false ? [] : ["--approve-all"]),
    "--trace",
    trace,
  ];
  let err = "";
  const code = await planRunMain(argv, { out: () => {}, err: (t) => (err += t) }, hooks);
  let doc: unknown = null;
  try {
    doc = JSON.parse(readFileSync(trace, "utf8"));
  } catch {
    doc = null;
  }
  return { code, err, seen, trace: doc as Record<string, unknown> | null };
}

describe("RecordedProposer: a recorded reply flows through parse, validate and approval", () => {
  it("a recorded valid response flows through to a run that ends ALL_VERIFIED on the real gate", async () => {
    const proposed = await proposePlan(
      RecordedProposer.fromFile(join(FIX, "recorded-valid.json")),
      GOAL,
    );
    expect(proposed.ok).toBe(true);
    const r = await runRecorded(join(FIX, "recorded-valid.json"));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.trace?.source).toBe("recorded-proposer");
    expect(r.trace?.verified).toEqual(DIAMOND_ORDER);
    expect(r.seen.agent).toEqual(DIAMOND_ORDER);
    expect(r.seen.gate).toEqual(DIAMOND_ORDER);
  });

  it("a recorded malformed response is refused by parsePlan with its typed code, and nothing runs", async () => {
    const proposed = await proposePlan(
      RecordedProposer.fromFile(join(FIX, "recorded-malformed.json")),
      GOAL,
    );
    expect(proposed).toMatchObject({ ok: false, stage: "parse", code: "PLAN_MALFORMED_JSON" });
    const r = await runRecorded(join(FIX, "recorded-malformed.json"));
    expect(r.code).toBe(PLAN_RUN_EXIT.PLAN_INVALID);
    expect(r.trace?.refusal).toMatchObject({ stage: "parse", code: "PLAN_MALFORMED_JSON" });
    expect(r.seen).toEqual({ agent: [], gate: [], registered: 0 });
  });

  it("other typed parse and validate refusals reach the caller unchanged", async () => {
    const valid = JSON.parse(readFileSync(join(FIX, "recorded-valid.json"), "utf8"))
      .response as string;
    const plan = JSON.parse(valid);
    const cases: [string, string][] = [
      [JSON.stringify({ ...plan, note: "extra" }), "PLAN_UNKNOWN_FIELD"],
      [valid.replace('"dependsOn":[]', '"dependsOn":[],"dependsOn":[]'), "PLAN_DUPLICATE_KEY"],
      [valid.replace('"dependsOn":[]', '"dependsOn":["sink"]'), "DEPENDENCY_CYCLE"],
    ];
    for (const [response, code] of cases) {
      const result = await proposePlan(new RecordedProposer(recording(response)), GOAL);
      expect(result, code).toMatchObject({ ok: false, code });
    }
  });

  it("a recording made for another goal is never replayed: PROPOSAL_REFUSED (exit 10), nothing runs", async () => {
    await expect(new RecordedProposer(recording("{}")).propose("another goal")).rejects.toThrow(
      ProposalRefused,
    );
    const r = await runRecorded(join(FIX, "recorded-valid.json"), { goal: "another goal" });
    expect(r.code).toBe(PLAN_RUN_EXIT.PROPOSAL_REFUSED);
    expect(r.trace?.refusal).toMatchObject({ stage: "propose", code: "RECORDING_GOAL_MISMATCH" });
    expect(r.seen).toEqual({ agent: [], gate: [], registered: 0 });
  });

  it("a recording file that is not strict is refused before anything runs", async () => {
    const bad = [
      "not json",
      "[]",
      JSON.stringify({ schema: RECORDING_SCHEMA, goal: GOAL, response: "{}", model: "x" }),
      JSON.stringify({ schema: "myco.planner.recording/2", goal: GOAL, response: "{}" }),
      JSON.stringify({ schema: RECORDING_SCHEMA, goal: GOAL, response: { schema: "x" } }),
      JSON.stringify({ schema: RECORDING_SCHEMA, goal: "", response: "{}" }),
      `{"schema":"${RECORDING_SCHEMA}","goal":"g","response":"{}","response":"{}"}`,
    ];
    const dir = tempDir("myco-plan-propose-rec-");
    for (const [i, text] of bad.entries()) {
      expect(() => new RecordedProposer(text), text).toThrow(ProposalRefused);
      writeFileSync(join(dir, `${i}.json`), text);
      const r = await runRecorded(join(dir, `${i}.json`));
      expect(r.code, text).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.seen).toEqual({ agent: [], gate: [], registered: 0 });
    }
  });

  it("a proposed plan never runs without approval: no approval flag, no run", async () => {
    const r = await runRecorded(join(FIX, "recorded-valid.json"), { approve: false });
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.trace).toBeNull();
    expect(r.seen).toEqual({ agent: [], gate: [], registered: 0 });
  });

  it("a proposer that throws something other than ProposalRefused is a caller bug and propagates", async () => {
    const broken: PlanProposer = { propose: () => Promise.reject(new Error("boom")) };
    await expect(proposePlan(broken, GOAL)).rejects.toThrow("boom");
  });
});

describe("no live model call anywhere", () => {
  const SRC = join(REPO, "src");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return files(path);
      return /\.(?:[cm]?ts|tsx)$/.test(entry.name) ? [path] : [];
    });
  const rel = (path: string) => relative(REPO, path).split(sep).join("/");
  const code = (path: string) =>
    readFileSync(path, "utf8").replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
  const srcFiles = files(SRC);

  // #1224 slice 6: LiveProposer is the second, behind `myco plan propose` only.
  it("the proposer implementations in src/ are RecordedProposer and LiveProposer", () => {
    expect(srcFiles.length).toBeGreaterThan(50);
    // Every class or object declared as a PlanProposer, anywhere in src/.
    const implementations = srcFiles.flatMap((path) =>
      [
        ...code(path).matchAll(
          /class\s+(\w+)[^{]*\bimplements\b[^{]*\bPlanProposer\b|(\w+)\s*:\s*PlanProposer\b\s*=/g,
        ),
      ].map((m) => `${rel(path)}:${m[1] ?? m[2]}`),
    );
    expect(implementations.sort()).toEqual([
      "src/planner/live-proposer.ts:LiveProposer",
      "src/planner/propose.ts:RecordedProposer",
    ]);
    // And nothing outside those two modules names the interface (so nothing else can declare
    // itself one).
    const namers = srcFiles.filter((path) => /\bPlanProposer\b/.test(code(path))).map(rel);
    expect(namers.sort()).toEqual(["src/planner/live-proposer.ts", "src/planner/propose.ts"]);
  });

  it("no planner module reaches a network or model client directly", () => {
    const planner = srcFiles.filter((path) => rel(path).startsWith("src/planner/"));
    expect(planner.map(rel).sort()).toEqual([
      "src/planner/agents.ts",
      // #1224 slice 5b-1: the policed C1 desktop; it takes its guest connection injected.
      "src/planner/c1-desktop.ts",
      // #1224 slice 5b-2: the real guest connection; every process, tunnel and agent client it
      // uses is injected (scripts/myco-plan.ts passes the real ones), so it reaches none itself.
      "src/planner/c1-guest.ts",
      "src/planner/cli.ts",
      // #1311 part A: the run's events file; it writes one local file, opened by the CLI.
      "src/planner/events.ts",
      "src/planner/live-agent.ts",
      // #1224 slice 6: the live proposer; its Messages client is injected (the default lives in
      // src/baseline/plan-text-model.ts, outside src/planner/), so it reaches none itself.
      "src/planner/live-proposer.ts",
      "src/planner/plan.ts",
      "src/planner/prompt.ts",
      "src/planner/propose.ts",
      "src/planner/real-agent.ts",
      "src/planner/run.ts",
      "src/planner/seal.ts",
      // #1224 subscription route: its headless Claude Code spawn is injected (the transport is
      // src/baseline/hcu-shell-live/planner.ts; scripts/myco-plan-subscription.ts passes the
      // real spawn), so it reaches none itself.
      "src/planner/subscription-agent.ts",
    ]);
    const network =
      /\bfetch\s*\(|node:https?\b|node:net\b|node:tls\b|["']https?["']|undici|WebSocket|@anthropic-ai|anthropic|openai|child_process/;
    for (const path of planner) expect(code(path), rel(path)).not.toMatch(network);
  });

  // #1224 slice 5a: the live backend is the one planner module that can reach a computer-use
  // model, and only through the baseline planner (`createPlanner`, unchanged), behind `--live`.
  // Slice 6: the live proposer is the one that builds the text-only plan client, behind
  // `myco plan propose`. These two are the only key readers in src/planner/.
  it("only live-agent.ts and live-proposer.ts build a model client, and only they read a key", () => {
    const planner = srcFiles.filter((path) => rel(path).startsWith("src/planner/"));
    const builders = planner.filter((path) => /\bcreatePlanner\b/.test(code(path))).map(rel);
    expect(builders).toEqual(["src/planner/live-agent.ts"]);
    const textBuilders = planner
      .filter((path) => /\bcreatePlanTextModel\b/.test(code(path)))
      .map(rel);
    expect(textBuilders).toEqual(["src/planner/live-proposer.ts"]);
    const keyReaders = planner
      .filter((path) => /\breadSecretFromFile\b|\bresolveAnthropicKey\b/.test(code(path)))
      .map(rel);
    expect(keyReaders).toEqual(["src/planner/live-agent.ts", "src/planner/live-proposer.ts"]);
    // `process` at all, not only `process.env`, so a destructured `const { env } = process` or
    // `process["env"]` is caught too. The behaviour tests in live-agent.test.ts and
    // live-proposer.test.ts are the first line.
    for (const file of ["live-agent.ts", "live-proposer.ts"])
      expect(code(join(SRC, "planner", file)), file).not.toMatch(
        /\bresolveAnthropicKey\b|\bprocess\b|\bglobalThis\b|ALLOW_FALLBACK\s*:/,
      );
    const live = code(join(SRC, "planner", "live-agent.ts"));
    // `createPlanner`'s env argument defaults to `process.env`, so the one call must pass it, and
    // pass only the secrets file's key: `createPlanner(request)` would read the env key unnamed.
    // #1434: its third argument is the planner route's prompt, and nothing else.
    expect(live.match(/\bcreatePlanner\b/g)).toHaveLength(2); // the import and the one call
    expect(live).toContain(
      "createPlanner(request, { ANTHROPIC_API_KEY: key }, { prompt: PLANNER_PROMPT })",
    );
  });

  it("the check bites: a planted third proposer would be reported", () => {
    const planted =
      "export class ThirdProposer implements PlanProposer { async propose() { return ''; } }";
    expect(
      [...planted.matchAll(/class\s+(\w+)[^{]*\bimplements\b[^{]*\bPlanProposer\b/g)].map(
        (m) => m[1],
      ),
    ).toEqual(["ThirdProposer"]);
  });
});
