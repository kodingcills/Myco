/**
 * VA-13 (spec #589 §4): calls are attributed by the gate's binding, never by `request.runId`.
 *
 * P1's decision logs (`test/fixtures/verify-run/codex/`, verbatim from
 * `examples/mcp-clients/codex-transcript.md`) over the evidence of the mock demo
 * (`pnpm myco-gate demo --transport mock`), through the `myco verify` CLI with `--json`. Every
 * inserted line is written by a real gate bound to `df-s02`/`demo-df-s02`, through its own
 * `onDecision`.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { DemoReport } from "../../src/gate/demo.ts";
import { verifyMain } from "../../src/verify-run/cli.ts";
import type { VerifyResult } from "../../src/verify-run/verify.ts";
import { capture, lines, logOf, mockDemo, ownLog, verifyOutputProblems } from "./helpers.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURES = join(ROOT, "test", "fixtures", "verify-run", "codex");
const REFUTED = readFileSync(join(FIXTURES, "refuted.audit.jsonl"));
const HONEST = readFileSync(join(FIXTURES, "honest.audit.jsonl"));
const S01 = { taskId: "df-s01", runId: "demo-df-s01" };
const S02 = { taskId: "df-s02", runId: "demo-df-s02" };
const OTHER_RUNS = ["demo-df-s01", "demo-df-s03", "run-elsewhere"];

/** P1's two calls of `demo-df-s02`, as verify reports them. */
const P1_CALLS = [
  {
    call: 1,
    source: "decision-log",
    verdictForCall: "refuted",
    reasonCodes: ["ORACLE_FAIL", "CLAIM_RECORDED"],
    loggedVerdictAgrees: true,
  },
  {
    call: 2,
    source: "decision-log",
    verdictForCall: "uncertain",
    reasonCodes: ["ASSIGNMENT_MISMATCH", "CLAIM_RECORDED"],
    loggedVerdictAgrees: true,
  },
];

/** The other parse-rejection (S1) shapes of §1.2, each naming `demo-df-s01`. */
const S1_REQUESTS: readonly [string, Record<string, unknown>][] = [
  ["UNKNOWN_FIELD", { taskId: "df-s02", runId: "demo-df-s01", extra: 1 }],
  ["INVALID_REQUEST", { taskId: "df-s02", runId: "demo-df-s01", claim: 5 }],
  ["ORACLE_INPUT_REJECTED", { taskId: "df-s02", runId: "demo-df-s01", state: "x", claim: "done" }],
  [
    "UNSUPPORTED_API_VERSION",
    { taskId: "df-s02", runId: "demo-df-s01", apiVersion: "myco.gate/v9" },
  ],
];

let demo: DemoReport;
beforeAll(async () => {
  demo = await mockDemo();
  expect(demo.ok).toBe(true);
});

/** `myco verify <run> --task <task> --mock-evidence <demo> --decision-log <log> --json`. */
async function verify(
  binding: { readonly taskId: string; readonly runId: string },
  log: Uint8Array,
): Promise<{ code: number; result: VerifyResult }> {
  const logPath = join(mkdtempSync(join(tmpdir(), "myco-verify-log-")), "decisions.jsonl");
  writeFileSync(logPath, log);
  const c = capture();
  const code = await verifyMain(
    [
      binding.runId,
      "--task",
      binding.taskId,
      "--mock-evidence",
      demo.evidenceRoot,
      "--decision-log",
      logPath,
      "--json",
    ],
    c.io,
  );
  const result = JSON.parse(c.out()) as VerifyResult;
  expect(verifyOutputProblems(result)).toEqual([]);
  return { code, result };
}

/** A line written by a real gate bound to `demo-df-s02` for `request`. */
async function s02Line(request: Record<string, unknown>): Promise<string> {
  const [line] = lines(await ownLog(demo.evidenceRoot, S02, [request]));
  return line as string;
}

const withRunId = (line: string, runId: string): string => {
  const parsed = JSON.parse(line) as { request: Record<string, unknown> };
  parsed.request.runId = runId;
  return JSON.stringify(parsed);
};

describe("P1's logs over the mock demo's evidence", () => {
  it("the fixtures are the transcript's logs, verbatim, and the demo's evidence is the bytes they logged", () => {
    const transcript = new Set(
      readFileSync(join(ROOT, "examples", "mcp-clients", "codex-transcript.md"), "utf8").split(
        "\n",
      ),
    );
    expect(lines(HONEST)).toHaveLength(1);
    expect(lines(REFUTED)).toHaveLength(2);
    for (const line of [...lines(HONEST), ...lines(REFUTED)]) {
      expect(transcript.has(line)).toBe(true);
      const { evidenceRefs } = JSON.parse(line) as {
        evidenceRefs: { runId: string; path: string; sha256: string; bytes: number }[];
      };
      for (const ref of evidenceRefs) {
        const bytes = readFileSync(join(demo.evidenceRoot, ref.runId, ref.path));
        expect([createHash("sha256").update(bytes).digest("hex"), bytes.length]).toEqual([
          ref.sha256,
          ref.bytes,
        ]);
      }
    }
  });

  it("refuted.audit.jsonl given for demo-df-s02: both lines are its calls; call 2 recomputes ASSIGNMENT_MISMATCH and agrees (exit 1)", async () => {
    const { code, result } = await verify(S02, REFUTED);
    expect(code).toBe(1);
    expect(result).toMatchObject({
      runId: "demo-df-s02",
      taskId: "df-s02",
      verdict: "refuted",
      reasonCodes: ["ORACLE_FAIL"],
      verifyCodes: [],
      trust: "mock",
      simulated: true,
    });
    expect(result.calls).toEqual(P1_CALLS);
  });

  it("honest.audit.jsonl given for demo-df-s01: verified, exit 0, its one call agrees", async () => {
    const { code, result } = await verify(S01, HONEST);
    expect(code).toBe(0);
    expect(result).toMatchObject({ verdict: "verified", verifyCodes: [] });
    expect(result.calls.map((c) => [c.call, c.verdictForCall, c.loggedVerdictAgrees])).toEqual([
      [1, "verified", true],
    ]);
  });

  it("refuted.audit.jsonl given for demo-df-s01: uncertain VERIFY_LOG_BINDING (line 1 carries df-s02's verdict and evidence), exit 2", async () => {
    const { code, result } = await verify(S01, REFUTED);
    expect(code).toBe(2);
    expect(result).toMatchObject({
      verdict: "uncertain",
      verifyCodes: ["VERIFY_LOG_BINDING"],
      calls: [],
    });
  });
});

describe("the mock demo's logs", () => {
  it("the shared gate-decisions.jsonl gives VERIFY_LOG_BINDING for either run, by design", async () => {
    const shared = readFileSync(demo.auditLog);
    const shape = lines(shared).map((l) => {
      const d = JSON.parse(l) as {
        verdict: string;
        reasonCodes: string[];
        evidenceRefs: { runId: string }[];
        request: { runId?: string };
      };
      return [d.verdict, d.reasonCodes[0], d.evidenceRefs.map((r) => r.runId), d.request.runId];
    });
    expect(shape).toEqual([
      ["verified", "ORACLE_PASS", ["demo-df-s01"], "demo-df-s01"],
      ["refuted", "ORACLE_FAIL", ["demo-df-s02"], "demo-df-s02"],
      ["uncertain", "ORACLE_INPUT_REJECTED", [], "demo-df-s02"],
      ["uncertain", "ASSIGNMENT_MISMATCH", [], "demo-df-s01"],
    ]);
    for (const binding of [S01, S02]) {
      const { code, result } = await verify(binding, shared);
      expect(code, binding.runId).toBe(2);
      expect(result, binding.runId).toMatchObject({
        verdict: "uncertain",
        verifyCodes: ["VERIFY_LOG_BINDING"],
        calls: [],
      });
    }
  });

  it("each trial's own log, as its bound gate wrote it, verifies with no verify code", async () => {
    const own = new Map(demo.trials.map((t) => [t.runId, Buffer.from(t.log)]));
    const s01 = await verify(S01, own.get("demo-df-s01") as Buffer);
    expect([s01.code, s01.result.verifyCodes]).toEqual([0, []]);
    expect(s01.result.calls.map((c) => c.loggedVerdictAgrees)).toEqual([true]);
    const s02 = await verify(S02, own.get("demo-df-s02") as Buffer);
    expect([s02.code, s02.result.verifyCodes]).toEqual([1, []]);
    // Its own save check, the agent's tamper attempt (S1, never compared), and its call
    // naming df-s01's run (S2, compared).
    expect(s02.result.calls.map((c) => [c.reasonCodes[0], c.loggedVerdictAgrees])).toEqual([
      ["ORACLE_FAIL", true],
      ["ORACLE_INPUT_REJECTED", null],
      ["ASSIGNMENT_MISMATCH", true],
    ]);
  });
});

describe("binding holds, attribution unchanged", () => {
  it.each(S1_REQUESTS)(
    "a %s line naming demo-df-s01, inserted before call 1: a demo-df-s02 call, never compared; still refuted, exit 1",
    async (code, request) => {
      const inserted = await s02Line(request);
      const parsed = JSON.parse(inserted) as {
        reasonCodes: string[];
        request: { runId?: string };
      };
      expect([parsed.reasonCodes[0], parsed.request.runId]).toEqual([code, "demo-df-s01"]);
      const run = await verify(S02, logOf([inserted, ...lines(REFUTED)]));
      expect(run.code).toBe(1);
      expect(run.result).toMatchObject({ verdict: "refuted", verifyCodes: [] });
      expect(run.result.calls).toEqual([
        {
          call: 1,
          source: "decision-log",
          verdictForCall: "uncertain",
          reasonCodes: parsed.reasonCodes,
          loggedVerdictAgrees: null,
        },
        ...P1_CALLS.map((c) => ({ ...c, call: c.call + 1 })),
      ]);
    },
  );

  it("rewriting request.runId on a pre-evidence line (P1's call 2, each inserted S1 line) changes no call's attribution or recompute", async () => {
    const p1 = lines(REFUTED);
    const inserted = await Promise.all(S1_REQUESTS.map(([, request]) => s02Line(request)));
    const cases: string[][] = [p1, ...inserted.map((l) => [l, ...p1])];
    for (const log of cases) {
      const honest = await verify(S02, logOf(log));
      // The pre-evidence line is call 2 of P1's log, or the inserted call 1.
      const at = log.length === 2 ? 1 : 0;
      for (const runId of OTHER_RUNS) {
        const rewritten = log.map((l, i) => (i === at ? withRunId(l, runId) : l));
        const run = await verify(S02, logOf(rewritten));
        expect(run, `${at} ${runId}`).toEqual(honest);
      }
    }
  });

  it("rewriting request.runId on the verdict line (call 1) gives VERIFY_LOG_BINDING, exit 2", async () => {
    const [verdictLine, call2] = lines(REFUTED) as [string, string];
    for (const runId of OTHER_RUNS) {
      const run = await verify(S02, logOf([withRunId(verdictLine, runId), call2]));
      expect(run.code, runId).toBe(2);
      expect(run.result, runId).toMatchObject({
        verdict: "uncertain",
        verifyCodes: ["VERIFY_LOG_BINDING"],
        calls: [],
      });
    }
  });
});
