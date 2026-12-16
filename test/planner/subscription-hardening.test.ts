/**
 * #1321 Track V subscription-route hardening tests (items 5, 7, 8, 9).
 *
 * Kept in its own file to avoid merge conflicts with concurrent edits to
 * `test/planner/subscription-agent.test.ts`. Fakes only: `claude` is trapped on PATH and
 * `globalThis.fetch` is trapped.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { Screenshot } from "../../src/baseline/c1.ts";
import { OUTPUT_CEILING } from "../../src/baseline/hcu-shell/decision.ts";
import { CHILD_ENV_ALLOWLIST, childEnv } from "../../src/pilot/claude-cli.ts";
import { PLAN_RUN_EXIT, planRunMain, type SubscriptionSeam } from "../../src/planner/cli.ts";
import type { DesktopEffect, PlanDesktop } from "../../src/planner/real-agent.ts";
import type { AgentStep } from "../../src/planner/run.ts";
import {
  SUBSCRIPTION_MODEL,
  type SubscriptionHaltCode,
} from "../../src/planner/subscription-agent.ts";
import {
  fakeClaude,
  init,
  okReply,
  result,
  stream,
  useClaudeTrap,
  useFetchTrap,
} from "../baseline/hcu-shell-live/helpers.ts";
import { NO_ENV_READ_PATTERN, PLAN_PATH_NO_ENV_FILES } from "./no-env-read.ts";
import { DONE, FILE, PLAN, put, putFixtures, RUN_ID, seedEvidence } from "./office-plan.ts";

useClaudeTrap();
useFetchTrap();

const SEAL_STORE = mkdtempSync(join(tmpdir(), "myco-plan-sub-harden-seals-"));
const previousStore = process.env.MYCO_PLANNER_SEAL_STORE;
process.env.MYCO_PLANNER_SEAL_STORE = SEAL_STORE;
afterAll(() => {
  rmSync(SEAL_STORE, { recursive: true, force: true });
  if (previousStore === undefined) delete process.env.MYCO_PLANNER_SEAL_STORE;
  else process.env.MYCO_PLANNER_SEAL_STORE = previousStore;
});

const REPO = join(import.meta.dirname, "..", "..");
const MODEL = SUBSCRIPTION_MODEL;
const SHOT: Screenshot = { mimeType: "image/png", data: "iVBORw0KGgo=" };
const CLEAN_ENV = { HOME: "/home/operator", PATH: "/usr/bin", LANG: "C.UTF-8" };
const POLICY = {
  schema: "myco.policy-config/1",
  policies: [{ id: "keep-original", kind: "no-overwrite-original", effect: "deny" }],
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const reply = {
  click: JSON.stringify({ tool: "click", arguments: { x: 480, y: 120 } }),
  done: JSON.stringify({ claim: "done" }),
  failure: JSON.stringify({ claim: "failure" }),
};

const usage = (output: unknown) => ({
  input_tokens: 1000,
  output_tokens: output,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

const assistant = (stopReason: unknown) => ({
  type: "assistant",
  message: { role: "assistant", content: [], stop_reason: stopReason },
});

let traceCounter = 0;

async function runSingleSubscriptionReply(bad: { stdout: string; stderr?: string }) {
  const work = tempDir("myco-plan-harden-");
  put(work, "plan.json", JSON.stringify(PLAN));
  putFixtures(work);
  put(work, "host/policy.json", JSON.stringify(POLICY));
  const evidenceRoot = tempDir("myco-plan-harden-ev-");
  seedEvidence(evidenceRoot);
  const outDir = tempDir("myco-plan-harden-out-");
  const traceFile = join(outDir, `trace-${++traceCounter}.json`);

  const claude = fakeClaude([bad, okReply(reply.done)]);
  const actions: unknown[] = [];
  const gates: string[] = [];
  const desktop = (_step: AgentStep): PlanDesktop => ({
    async screenshot() {
      return SHOT;
    },
    async execute(action): Promise<DesktopEffect> {
      actions.push(action);
      return { outcome: "delivered", writes: [{ to: FILE, bytes: DONE }] };
    },
  });
  const subscription: SubscriptionSeam = {
    spawn: claude.spawn,
    command: "claude",
    envNames: Object.keys(CLEAN_ENV),
    childEnv: childEnv(CLEAN_ENV, CHILD_ENV_ALLOWLIST),
    workdir: {
      make: () => tempDir("myco-plan-harden-cwd-"),
      remove: (dir) => rmSync(dir, { recursive: true, force: true }),
    },
  };
  let out = "";
  let err = "";
  const code = await planRunMain(
    [
      "run",
      "--plan",
      join(work, "plan.json"),
      "--evidence-root",
      evidenceRoot,
      "--run",
      RUN_ID,
      "--agent",
      "real",
      "--agent-kind",
      "computer-use",
      "--model",
      MODEL,
      "--live",
      "--model-route",
      "subscription",
      "--policy-config",
      join(work, "host", "policy.json"),
      "--approve-all",
      "--trace",
      traceFile,
      "--first-run",
    ],
    { out: (t) => (out += t), err: (t) => (err += t) },
    { onGateCheck: (id) => gates.push(id) },
    { desktop, subscription },
  );
  return {
    code,
    trace: out === "" ? null : JSON.parse(out),
    out,
    err,
    actions,
    gates,
    calls: claude.calls,
  };
}

// ---------------------------------------------------------------------------
// Item 5: shared transport checks EVERY system/init event for model & auth
// ---------------------------------------------------------------------------

describe("#1321 item 5: any system/init event naming another model halts the subscription route", () => {
  it("a second system/init naming another model halts planner-model-mismatch (exit 11) and records both served models", async () => {
    const r = await runSingleSubscriptionReply({
      stdout: stream(
        init({ model: MODEL }),
        init({ model: "claude-opus-5-5" }),
        result(reply.click),
      ),
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toMatchObject({
      stage: "model-route",
      code: "planner-model-mismatch",
      stepId: "title-note",
    });
    expect(r.trace.agent.subscription.servedModels).toEqual(["claude-opus-5-5", MODEL].sort());
    expect(r.actions).toEqual([]);
    expect(r.gates).toEqual([]);
    expect(r.calls).toHaveLength(1);
  });

  it("a second system/init omitting apiKeySource halts planner-auth-source-unknown (exit 11)", async () => {
    const r = await runSingleSubscriptionReply({
      stdout: stream(
        init({ model: MODEL }),
        { type: "system", subtype: "init", model: MODEL },
        result(reply.click),
      ),
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.trace.outcome).toBeNull();
    expect(r.trace.refusal).toMatchObject({
      stage: "model-route",
      code: "planner-auth-source-unknown",
      stepId: "title-note",
    });
    expect(r.actions).toEqual([]);
    expect(r.gates).toEqual([]);
    expect(r.calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Item 7: closed SubscriptionHaltCode union + plan-run.md exit 11 line
// ---------------------------------------------------------------------------

describe("#1321 item 7: SubscriptionHaltCode is closed and plan-run.md exit 11 line names all halts", () => {
  it("SubscriptionHaltCode is a closed union (not widened with | string)", () => {
    // Compile-time check: fails pnpm typecheck when `SubscriptionHaltCode` includes `| string`.
    type IsClosed = string extends SubscriptionHaltCode ? never : true;
    const closed: IsClosed = true;
    expect(closed).toBe(true);

    const source = readFileSync(join(REPO, "src", "planner", "subscription-agent.ts"), "utf8");
    const decl = source.match(/export type SubscriptionHaltCode\s*=\s*([^;]+);/);
    expect(decl, "SubscriptionHaltCode declaration not found").not.toBeNull();
    expect(decl?.[1]).not.toMatch(/\|\s*string\b/);
  });

  it("docs/planner/plan-run.md under 'The real C1 run' names cut-off, refusal and unreadable end on exit 11", () => {
    const doc = readFileSync(join(REPO, "docs", "planner", "plan-run.md"), "utf8");
    const start = doc.indexOf("**The real C1 run**");
    expect(start).toBeGreaterThan(-1);
    const nextHeading = doc.indexOf("\n### ", start);
    const section = doc.slice(start, nextHeading === -1 ? undefined : nextHeading);
    const exitIdx = section.indexOf("Exit 11");
    expect(exitIdx).toBeGreaterThan(-1);
    // Paragraph containing "Exit 11"
    const paraEnd = section.indexOf("\n\n", exitIdx);
    const exitParagraph = section.slice(exitIdx, paraEnd === -1 ? undefined : paraEnd);
    expect(exitParagraph).toContain("planner-output-truncated");
    expect(exitParagraph).toContain("planner-refusal");
    expect(exitParagraph).toContain("planner-output-unmeasured");
    expect(exitParagraph).toContain("planner-stop-reason-unknown");
  });
});

// ---------------------------------------------------------------------------
// Item 8: textual no-env-read guard closes the node:process gap
// ---------------------------------------------------------------------------

describe("#1321 item 8: textual no-env-read guard catches node:process imports and env reads", () => {
  const BANNED: readonly [string, string][] = [
    ["named import of env from node:process", 'import { env } from "node:process";'],
    ["single-quoted named import from node:process", "import { env } from 'node:process';"],
    ["aliased import of env from node:process", 'import { env as e } from "node:process";'],
    ["multiline named import from node:process", 'import {\n  env,\n} from "node:process";'],
    ["default import from node:process", 'import process from "node:process";'],
    ["namespace import from node:process", 'import * as proc from "node:process";'],
    ["side-effect import of node:process", 'import "node:process";'],
    ["re-export from node:process", 'export { env } from "node:process";'],
    ["named import from bare process", 'import { env } from "process";'],
    ["single-quoted default import from bare process", "import p from 'process';"],
    ["namespace import from bare process", 'import * as p from "process";'],
    ["side-effect import of bare process", 'import "process";'],
    ["dynamic import('node:process')", 'const p = await import("node:process");'],
    ["single-quoted dynamic import('node:process')", "const p = await import('node:process');"],
    ["template-literal dynamic import(`node:process`)", "const p = await import(`node:process`);"],
    ["dynamic import('process')", 'const p = await import("process");'],
    ["single-quoted dynamic import('process')", "const p = await import('process');"],
    ["template-literal dynamic import(`process`)", "const p = await import(`process`);"],
    ["spaced dynamic import( 'node:process' )", 'const p = await import( "node:process" );'],
    ["require('node:process')", 'const p = require("node:process");'],
    ["require('process')", "const p = require('process');"],
    ["direct process.env", "const k = process.env.ANTHROPIC_API_KEY;"],
    ["optional-chained process?.env", "const k = process?.env?.HOME;"],
    ['bracket process["env"]', 'const e = process["env"];'],
    ["bracket process['env']", "const e = process['env'];"],
    ["template bracket process[`env`]", "const e = process[`env`];"],
    ["destructured const { env } = process", "const { env } = process;"],
    ["renamed destructured const { env: e } = process", "const { env: e } = process;"],
    ["globalThis.process", "const e = globalThis.process.env;"],
    ['globalThis["process"]', 'const p = globalThis["process"];'],
    ["MYCO_AGENT_TOKEN", 'const x = "MYCO_AGENT_TOKEN";'],
    ["fromEnv", "const x = fromEnv();"],
  ];

  it.each(BANNED)("catches synthetic pattern: %s", (_label, sample) => {
    expect(sample).toMatch(NO_ENV_READ_PATTERN);
  });

  const BENIGN: readonly [string, string][] = [
    ["node:child_process import", 'import { spawn } from "node:child_process";'],
    ["process.argv access", "const args = process.argv.slice(2);"],
    ["process.stderr.write", 'process.stderr.write("ok\\n");'],
    ["local env helper", "const env = transportEnv(opts);"],
  ];

  it.each(BENIGN)("does not false-positive on benign code: %s", (_label, sample) => {
    expect(sample).not.toMatch(NO_ENV_READ_PATTERN);
  });

  it("every guarded plan-path file passes NO_ENV_READ_PATTERN", () => {
    for (const rel of PLAN_PATH_NO_ENV_FILES) {
      const text = readFileSync(join(REPO, rel), "utf8");
      expect(text, rel).not.toMatch(NO_ENV_READ_PATTERN);
    }
  });

  it("test/planner/c1-guest.test.ts enforces the tightened NO_ENV_READ_PATTERN guard", () => {
    const c1GuestTest = readFileSync(join(REPO, "test", "planner", "c1-guest.test.ts"), "utf8");
    expect(c1GuestTest).toContain("NO_ENV_READ_PATTERN");
  });
});

// ---------------------------------------------------------------------------
// Item 9: refusal takes precedence over max_tokens (decided and undecided)
// ---------------------------------------------------------------------------

describe("#1321 item 9: refusal takes precedence over max_tokens in every order and reply kind", () => {
  const PARTIAL = `{"tool":"type_text","arguments":{"x":480,"y":120,"text":"${"a".repeat(2000)}`;
  const texts: readonly [string, string][] = [
    ["decided click", reply.click],
    ["decided claim done", reply.done],
    ["decided claim failure", reply.failure],
    ["undecided prose", "I cannot complete that request."],
    ["undecided partial JSON", PARTIAL],
  ];

  const layouts: readonly [string, (text: string) => string][] = [
    [
      "assistant refusal then result max_tokens",
      (text) =>
        stream(
          init(),
          assistant("refusal"),
          result(text, { stop_reason: "max_tokens", usage: usage(OUTPUT_CEILING) }),
        ),
    ],
    [
      "assistant max_tokens then result refusal",
      (text) =>
        stream(
          init(),
          assistant("max_tokens"),
          result(text, { stop_reason: "refusal", usage: usage(OUTPUT_CEILING) }),
        ),
    ],
    [
      "two assistant events (max_tokens then refusal), clean result",
      (text) =>
        stream(
          init(),
          assistant("max_tokens"),
          assistant("refusal"),
          result(text, { usage: usage(OUTPUT_CEILING) }),
        ),
    ],
    [
      "two assistant events (refusal then max_tokens), clean result",
      (text) =>
        stream(
          init(),
          assistant("refusal"),
          assistant("max_tokens"),
          result(text, { usage: usage(OUTPUT_CEILING) }),
        ),
    ],
    [
      "result top-level refusal with nested message max_tokens",
      (text) =>
        stream(
          init(),
          result(text, {
            stop_reason: "refusal",
            message: { stop_reason: "max_tokens" },
            usage: usage(OUTPUT_CEILING),
          }),
        ),
    ],
    [
      "result top-level max_tokens with nested message refusal",
      (text) =>
        stream(
          init(),
          result(text, {
            stop_reason: "max_tokens",
            message: { stop_reason: "refusal" },
            usage: usage(OUTPUT_CEILING),
          }),
        ),
    ],
    [
      "refusal combined with output tokens above ceiling",
      (text) =>
        stream(
          init(),
          assistant("refusal"),
          result(text, { stop_reason: "max_tokens", usage: usage(OUTPUT_CEILING + 50) }),
        ),
    ],
  ];

  const cases = layouts.flatMap(([layoutName, makeStream]) =>
    texts.map(([textName, text]) => [layoutName, textName, makeStream(text)] as const),
  );

  it.each(cases)(
    "%s (%s): halts planner-refusal, never planner-output-truncated",
    async (_layout, _textName, stdout) => {
      const r = await runSingleSubscriptionReply({ stdout });
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.trace.outcome).toBeNull();
      expect(r.trace.refusal).toMatchObject({
        stage: "model-route",
        code: "planner-refusal",
        stepId: "title-note",
      });
      expect(r.trace.agent.subscription.halt?.code).toBe("planner-refusal");
      expect(r.actions).toEqual([]);
      expect(r.gates).toEqual([]);
      expect(r.calls).toHaveLength(1);
    },
  );
});
