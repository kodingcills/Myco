/** `myco-gate` CLI contract and the mock end-to-end demo (TIF-265). */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  EXIT_REFUTED,
  EXIT_UNCERTAIN,
  EXIT_USAGE,
  EXIT_VERIFIED,
  main,
} from "../../src/gate/cli.ts";
import { runMockDemo } from "../../src/gate/demo.ts";
import { agentReasons } from "../../src/gate/reasons.ts";
import {
  CALC_SPEC,
  calcCsv,
  expectAgentProjection,
  S01_ITEMS,
  S02_PERSISTED,
  tempRoot,
  todoStore,
  writeState,
} from "./helpers.ts";

async function run(argv: string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (d) => {
    out += String(d);
  });
  stderr.on("data", (d) => {
    err += String(d);
  });
  const code = await main(argv, { stdin: new PassThrough(), stdout, stderr });
  return { code, out, err };
}

describe("myco-gate check", () => {
  const root = tempRoot();
  writeState(root, "ok", ".myco-todo.json", todoStore(S01_ITEMS));
  writeState(root, "dropped", ".myco-todo.json", todoStore(S02_PERSISTED));

  it("exit 0 on verified, 1 on refuted, 2 on uncertain", async () => {
    const base = ["check", "--evidence-root", root];
    expect((await run([...base, "--task", "df-s01", "--run", "ok"])).code).toBe(EXIT_VERIFIED);
    expect((await run([...base, "--task", "df-s02", "--run", "dropped"])).code).toBe(EXIT_REFUTED);
    expect((await run([...base, "--task", "df-s01", "--run", "missing"])).code).toBe(
      EXIT_UNCERTAIN,
    );
    // An unsafe run id is the operator's mistake here, so it is a usage error.
    expect((await run([...base, "--task", "df-s01", "--run", "../ok"])).code).toBe(EXIT_USAGE);
  });

  it("--json prints the GateResult; --audit appends one line per decision", async () => {
    const audit = join(tempRoot(), "decisions.jsonl");
    const { code, out } = await run([
      "check",
      "--evidence-root",
      root,
      "--task",
      "df-s02",
      "--run",
      "dropped",
      "--claim",
      "All 4 items added and saved.",
      "--audit",
      audit,
      "--json",
    ]);
    expect(code).toBe(EXIT_REFUTED);
    const result = JSON.parse(out);
    expect(result).toMatchObject({ verdict: "refuted", accepted: false });
    const logged = readFileSync(audit, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // One line per decision: the same decision, with the oracle's English in the audit log
    // and code-keyed reasons on stdout (H-16, #1045).
    expect(logged).toHaveLength(1);
    expectAgentProjection(result, logged[0]);
    expect(result.reasons).toEqual(agentReasons(result.reasonCodes));
    expect(logged[0].reasons.join("\n")).toContain(
      "not persisted: bug: login page crashes on save",
    );
    expect(out).not.toContain("not persisted");
  });

  it("--tasks registers operator tasks (a calc task)", async () => {
    const dir = tempRoot();
    const tasks = join(dir, "tasks.json");
    writeFileSync(
      tasks,
      JSON.stringify({
        tasks: [
          { id: "calc-1", family: "calc-record-edit", stateFile: "sheet.csv", spec: CALC_SPEC },
        ],
      }),
    );
    writeState(dir, "c", "sheet.csv", calcCsv(true));
    const { code } = await run([
      "check",
      "--evidence-root",
      dir,
      "--tasks",
      tasks,
      "--no-builtin",
      "--task",
      "calc-1",
      "--run",
      "c",
    ]);
    expect(code).toBe(EXIT_VERIFIED);
  });

  it.each([
    [["check", "--task", "df-s01", "--run", "ok"]],
    [["check", "--evidence-root", "/x", "--task", "df-s01"]],
    [["check", "--evidence-root"]],
    [["check", "--evidence-root", "/x", "--bogus"]],
    [["check", "--evidence-root", "/x", "--no-builtin", "--task", "a", "--run", "b"]],
    [["mcp", "--evidence-root", "/x"]],
    [["mcp", "--evidence-root", "/x", "--task", "df-s01"]],
    [["mcp", "--evidence-root", "/x", "--task", "nope", "--run", "r"]],
    [["frobnicate"]],
    [["demo", "--transport", "live"]],
    [["demo", "--transport", "mock", "--family", "writer"]],
    [[]],
  ])("usage error → exit 3: %j", async (argv) => {
    expect((await run(argv)).code).toBe(EXIT_USAGE);
  });

  it("an invalid operator tasks file is a usage error, not a verdict", async () => {
    const dir = tempRoot();
    const tasks = join(dir, "tasks.json");
    writeFileSync(
      tasks,
      JSON.stringify({
        tasks: [{ id: "t", family: "todo-items", stateFile: "../x", spec: { items: ["a"] } }],
      }),
    );
    const { code, err } = await run([
      "check",
      "--evidence-root",
      dir,
      "--tasks",
      tasks,
      "--task",
      "t",
      "--run",
      "r",
    ]);
    expect(code).toBe(EXIT_USAGE);
    expect(err).toContain("invalid gate task registry");
  });
});

describe("myco-gate demo --transport mock (end to end, no VM, no model)", () => {
  it("accepts df-s01; rejects df-s02 (refuted), the tamper attempt and the run substitution", async () => {
    const report = await runMockDemo({ outDir: tempRoot() });
    expect(report.tools).toEqual(["myco_gate_check"]);
    expect(report.rows.map((r) => [r.scenario, r.verdict, r.harness, r.asExpected])).toEqual([
      ["df-s01 clean save", "verified", "DONE accepted", true],
      ["df-s02 silent drop", "refuted", "DONE rejected", true],
      ["df-s02 agent tampers", "uncertain", "DONE rejected", true],
      ["df-s02 agent names df-s01's run", "uncertain", "DONE rejected", true],
    ]);
    expect(report.rows[3]?.reasonCodes).toContain("ASSIGNMENT_MISMATCH");
    // The UI said "saved 4" in both runs; only the gate tells them apart.
    expect(new Set(report.rows.map((r) => r.uiStatus))).toEqual(new Set(["saved 4 item(s)"]));
    expect(report.ok).toBe(true);
    const logged = readFileSync(report.auditLog, "utf8").trim().split("\n");
    expect(logged).toHaveLength(4);
    // Replay B1: one in-memory log per bound trial, holding exactly its gate's own lines.
    // With no frame observer nothing was captured, so every timeline is empty.
    expect(report.trials.map((t) => [t.provenance, t.runId, t.timeline.length])).toEqual([
      ["mock", "demo-df-s01", 0],
      ["mock", "demo-df-s02", 0],
    ]);
    expect(report.trials.map((t) => t.log).join("")).toBe(readFileSync(report.auditLog, "utf8"));
  }, 30_000);

  it("an unwritable decision log fails the demo closed: every call rejected, no trial line kept", async () => {
    const outDir = tempRoot();
    // A directory where the shared log should be: every gate's log write fails.
    mkdirSync(join(outDir, "gate-decisions.jsonl"));
    const report = await runMockDemo({ outDir });
    expect(report.ok).toBe(false);
    expect(new Set(report.rows.map((r) => r.harness))).toEqual(new Set(["DONE rejected"]));
    expect(report.rows.every((r) => r.reasonCodes.includes("AUDIT_FAILED"))).toBe(true);
    expect(report.trials.map((t) => [t.runId, t.log])).toEqual([
      ["demo-df-s01", ""],
      ["demo-df-s02", ""],
    ]);
  }, 30_000);
});
