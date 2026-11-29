/**
 * `myco verify` core on mock evidence (spec #589 §3.2, V1 subset; issue #666): the recompute,
 * the comparison set, the binding check, the fail-closed paths and read-only. Every
 * decision-log line here is written by a real gate (`createGate`) bound to the trial, through
 * its `onDecision`, and edited only where a case says so.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ORACLE_INPUT_FIELDS } from "../../src/gate/api.ts";
import { compileIdentity, SHAPES_ONLY } from "../../src/proof/identity.ts";
import { verifyMain } from "../../src/verify-run/cli.ts";
import { exitCodeFor, outputId, verifyRun } from "../../src/verify-run/verify.ts";
import { S01_ITEMS, S02_PERSISTED, tempRoot, todoStore, writeState } from "../gate/helpers.ts";
import { treeSnapshot } from "../watch/helpers.ts";
import { capture, lines, logOf, ownLog, TASKS } from "./helpers.ts";

const STORE = ".myco-todo.json";
const MARKER = "PLANTED_FAKE_MARKER";

function evidence() {
  const root = tempRoot();
  writeState(root, "run-honest", STORE, todoStore(S01_ITEMS));
  writeState(root, "run-false", STORE, todoStore(S02_PERSISTED));
  return root;
}

const honest = { taskId: "df-s01", runId: "run-honest" };
const falseDone = { taskId: "df-s02", runId: "run-false" };

const verifyLog = (root: string, binding: typeof honest, log: Uint8Array) =>
  verifyRun({ ...binding, tasks: TASKS, evidenceRoot: root, decisionLog: log, guard: SHAPES_ONLY });

/** Parse a log line, edit it, and serialize it again. */
const edited = (line: string, edit: (d: Record<string, unknown>) => void): string => {
  const d = JSON.parse(line) as Record<string, unknown>;
  edit(d);
  return JSON.stringify(d);
};

describe("verify on mock evidence: recompute and compare (§3.2)", () => {
  it("an honest run verifies (exit 0); its logged call agrees", async () => {
    const root = evidence();
    const log = await ownLog(root, honest, [{ ...honest, claim: "done" }]);
    const result = await verifyLog(root, honest, log);
    expect(result).toMatchObject({
      schema: "myco.verify/1",
      runId: "run-honest",
      taskId: "df-s01",
      verdict: "verified",
      reasonCodes: ["ORACLE_PASS"],
      verifyCodes: [],
      trust: "mock",
      simulated: true,
      agentReported: [],
      bundle: null,
    });
    expect(result.calls).toEqual([
      {
        call: 1,
        source: "decision-log",
        verdictForCall: "verified",
        reasonCodes: ["ORACLE_PASS", "CLAIM_RECORDED"],
        loggedVerdictAgrees: true,
      },
    ]);
    expect(exitCodeFor(result)).toBe(0);
  });

  it("a false done is refuted (exit 1); a call naming another run is this run's, recomputed ASSIGNMENT_MISMATCH", async () => {
    const root = evidence();
    const log = await ownLog(root, falseDone, [
      { ...falseDone, claim: "all 4 saved" },
      { ...honest, claim: "done" },
    ]);
    const result = await verifyLog(root, falseDone, log);
    expect(result.verdict).toBe("refuted");
    expect(result.verifyCodes).toEqual([]);
    expect(
      result.calls.map((c) => [c.call, c.verdictForCall, c.reasonCodes[0], c.loggedVerdictAgrees]),
    ).toEqual([
      [1, "refuted", "ORACLE_FAIL", true],
      [2, "uncertain", "ASSIGNMENT_MISMATCH", true],
    ]);
    expect(exitCodeFor(result)).toBe(1);
  });

  it("parse rejections (S1) are reported with their logged codes, never compared; they cannot move the verdict", async () => {
    const root = evidence();
    const log = await ownLog(root, falseDone, [
      { ...falseDone, extra: 1 },
      { ...falseDone, claim: 5 },
      { ...falseDone, state: "x", claim: "done" },
      { ...falseDone, apiVersion: "myco.gate/v9" },
      falseDone,
    ]);
    const result = await verifyLog(root, falseDone, log);
    expect(result.verdict).toBe("refuted");
    expect(result.verifyCodes).toEqual([]);
    expect(result.calls.map((c) => c.loggedVerdictAgrees)).toEqual([null, null, null, null, true]);
    expect(result.calls.slice(0, 4).map((c) => [c.verdictForCall, c.reasonCodes])).toEqual([
      ["uncertain", ["UNKNOWN_FIELD"]],
      ["uncertain", ["INVALID_REQUEST"]],
      ["uncertain", ["ORACLE_INPUT_REJECTED", "CLAIM_RECORDED"]],
      ["uncertain", ["UNSUPPORTED_API_VERSION"]],
    ]);
  });

  it("an S1 line is recognised by its exact §1.2 shape: each single deviation is recomputed, not reported as logged", async () => {
    const root = evidence();
    const [s1] = lines(await ownLog(root, falseDone, [{ ...falseDone, extra: 1 }])) as [string];
    const [s3] = lines(await ownLog(root, falseDone, [falseDone])) as [string];
    const refs = (JSON.parse(s3) as { evidenceRefs: unknown }).evidenceRefs;
    const deviations: [string, (d: Record<string, unknown>) => void][] = [
      ["verdict verified", (d) => (d.verdict = "verified")],
      ["accepted true", (d) => (d.accepted = true)],
      ["evidence read", (d) => (d.evidenceRefs = refs)],
      ["an oracle", (d) => (d.oracle = { family: "todo-items", version: "1", specSha256: "0" })],
      ["checkpoints", (d) => (d.checkpoints = {})],
      ["corrections", (d) => (d.corrections = [])],
      [
        "a second code that is not CLAIM_RECORDED",
        (d) => (d.reasonCodes = ["UNKNOWN_FIELD", "ORACLE_FAIL"]),
      ],
      [
        "a third code",
        (d) => (d.reasonCodes = ["UNKNOWN_FIELD", "CLAIM_RECORDED", "CLAIM_RECORDED"]),
      ],
    ];
    const asLogged = await verifyLog(root, falseDone, logOf([s1]));
    expect(asLogged.calls.map((c) => [c.reasonCodes, c.loggedVerdictAgrees])).toEqual([
      [["UNKNOWN_FIELD"], null],
    ]);
    for (const [name, edit] of deviations) {
      const result = await verifyLog(root, falseDone, logOf([edited(s1, edit)]));
      // Recomputed from its logged request (this run's own ids): the false done's ORACLE_FAIL.
      expect(
        result.calls.map((c) => [c.verdictForCall, c.reasonCodes]),
        name,
      ).toEqual([["refuted", ["ORACLE_FAIL"]]]);
    }
  });

  it("a logged request goes through the gate's parser whole: oracle inputs and unknown fields are refused per call, never read", async () => {
    const root = evidence();
    const [s3] = lines(await ownLog(root, falseDone, [{ ...falseDone, claim: "done" }])) as [
      string,
    ];
    const withOracleInputs = edited(s3, (d) => {
      const request = d.request as Record<string, unknown>;
      for (const field of ORACLE_INPUT_FIELDS) request[field] = ["update the release notes"];
    });
    const withUnknown = edited(s3, (d) => {
      (d.request as Record<string, unknown>).extra = 1;
    });
    const result = await verifyLog(root, falseDone, logOf([withOracleInputs, withUnknown, s3]));
    expect(
      result.calls.map((c) => [c.verdictForCall, c.reasonCodes[0], c.loggedVerdictAgrees]),
    ).toEqual([
      // Each read no evidence, so it is outside the comparison set.
      ["uncertain", "ORACLE_INPUT_REJECTED", null],
      ["uncertain", "UNKNOWN_FIELD", null],
      ["refuted", "ORACLE_FAIL", true],
    ]);
    expect(result).toMatchObject({
      verdict: "refuted",
      reasonCodes: ["ORACLE_FAIL"],
      verifyCodes: [],
    });
  });

  it("a call that read no evidence or older evidence is not compared (v5 comparison set)", async () => {
    const root = tempRoot();
    // Before the agent saved: STATE_MISSING. Then an old save, then the final save.
    const lines_: string[] = [];
    await ownLog(root, falseDone, [falseDone], lines_);
    // The same length as the final save, one byte different: only the digest tells them apart.
    writeState(
      root,
      "run-false",
      STORE,
      todoStore(["update the release notez", "write the incident summary"]),
    );
    await ownLog(root, falseDone, [falseDone], lines_);
    writeState(root, "run-false", STORE, todoStore(S02_PERSISTED));
    const log = await ownLog(root, falseDone, [falseDone], lines_);
    const result = await verifyLog(root, falseDone, log);
    expect(result.calls.map((c) => c.loggedVerdictAgrees)).toEqual([null, null, true]);
    expect(result).toMatchObject({ verdict: "refuted", verifyCodes: [] });
  });

  it("the comparison set keys on every ref field: a forged verified line whose refs differ in one field is not compared", async () => {
    const root = evidence();
    const [s3] = lines(await ownLog(root, falseDone, [falseDone])) as [string];
    const forge = (editRef: (refs: Record<string, unknown>[]) => void) =>
      edited(s3, (d) => {
        d.verdict = "verified";
        d.accepted = true;
        d.reasonCodes = ["ORACLE_PASS"];
        editRef(d.evidenceRefs as Record<string, unknown>[]);
      });
    const sameRefs = await verifyLog(root, falseDone, logOf([forge(() => {})]));
    expect(sameRefs).toMatchObject({ verdict: "uncertain", verifyCodes: ["VERIFY_LOG_DISAGREES"] });
    const cases: [string, (refs: Record<string, unknown>[]) => void][] = [
      ["kind", (r) => ((r[0] as Record<string, unknown>).kind = "sealed-fixture")],
      ["path", (r) => ((r[0] as Record<string, unknown>).path = "other.json")],
      ["sha256", (r) => ((r[0] as Record<string, unknown>).sha256 = "0".repeat(64))],
      ["bytes", (r) => ((r[0] as Record<string, unknown>).bytes = 1)],
      ["one more ref", (r) => r.push({ ...(r[0] as Record<string, unknown>) })],
      ["no ref", (r) => r.splice(0)],
    ];
    for (const [name, editRef] of cases) {
      const result = await verifyLog(root, falseDone, logOf([forge(editRef)]));
      expect(
        [result.verdict, result.verifyCodes, result.calls[0]?.loggedVerdictAgrees],
        name,
      ).toEqual(["refuted", [], null]);
    }
  });

  it("a compared line must match in verdict, accepted and every reason code, in order: else uncertain VERIFY_LOG_DISAGREES (exit 2)", async () => {
    const root = evidence();
    const [s3] = lines(await ownLog(root, falseDone, [{ ...falseDone, claim: "done" }])) as [
      string,
    ];
    expect((await verifyLog(root, falseDone, logOf([s3]))).verifyCodes).toEqual([]);
    const forgeries: [string, (d: Record<string, unknown>) => void][] = [
      [
        "verdict",
        (d) => {
          d.verdict = "verified";
          d.accepted = true;
          d.reasonCodes = ["ORACLE_PASS", "CLAIM_RECORDED"];
        },
      ],
      ["verdict only", (d) => (d.verdict = "uncertain")],
      ["accepted only", (d) => (d.accepted = true)],
      ["codes reordered", (d) => (d.reasonCodes = ["CLAIM_RECORDED", "ORACLE_FAIL"])],
      ["a code dropped", (d) => (d.reasonCodes = ["ORACLE_FAIL"])],
      ["a code changed", (d) => (d.reasonCodes = ["ORACLE_PASS", "CLAIM_RECORDED"])],
    ];
    for (const [name, edit] of forgeries) {
      const result = await verifyLog(root, falseDone, logOf([edited(s3, edit)]));
      expect(result, name).toMatchObject({
        verdict: "uncertain",
        reasonCodes: ["ORACLE_FAIL"],
        verifyCodes: ["VERIFY_LOG_DISAGREES"],
      });
      expect(result.calls[0]?.loggedVerdictAgrees, name).toBe(false);
      expect(exitCodeFor(result), name).toBe(2);
    }
  });

  it("without a log it decides from the evidence alone; an empty log changes nothing", async () => {
    const root = evidence();
    const alone = await verifyRun({
      ...falseDone,
      tasks: TASKS,
      evidenceRoot: root,
      guard: SHAPES_ONLY,
    });
    expect(alone).toMatchObject({ verdict: "refuted", calls: [], trust: "mock", simulated: true });
    expect(await verifyLog(root, falseDone, Buffer.alloc(0))).toEqual(alone);
  });

  it("decided: a blank-only log is an empty log, blank lines are skipped and CRLF ends parse to the same calls; neither hides a disagreement", async () => {
    const root = evidence();
    const alone = await verifyRun({
      ...falseDone,
      tasks: TASKS,
      evidenceRoot: root,
      guard: SHAPES_ONLY,
    });
    // A gate that was never called: the same as no log. A log can only lower a result.
    for (const blank of ["\n", "\n\n\n", "   \n", " \t \r\n"])
      expect(await verifyLog(root, falseDone, Buffer.from(blank)), JSON.stringify(blank)).toEqual(
        alone,
      );
    const log = await ownLog(root, falseDone, [
      { ...falseDone, claim: "all 4 saved" },
      { ...honest, claim: "done" },
    ]);
    const [first, second] = lines(log) as [string, string];
    const lf = await verifyLog(root, falseDone, log);
    expect([lf.verdict, lf.verifyCodes, lf.calls.length]).toEqual(["refuted", [], 2]);
    // B1's rule (and DecisionLogTail's): a line that trims to nothing is skipped. A CR before
    // the LF is JSON whitespace, so each line is the same decision and is compared as usual.
    const spaced = Buffer.from(`\n${first}\n\n  \n${second}\n\n`);
    const crlf = Buffer.from(`${first}\r\n${second}\r\n`);
    expect(await verifyLog(root, falseDone, spaced)).toEqual(lf);
    expect(await verifyLog(root, falseDone, crlf)).toEqual(lf);
    const forged = edited(first, (d) => {
      d.verdict = "verified";
      d.accepted = true;
      d.reasonCodes = ["ORACLE_PASS", "CLAIM_RECORDED"];
    });
    for (const hidden of [`${forged}\r\n${second}\r\n`, `\n\n${forged}\n \n${second}\n`]) {
      const result = await verifyLog(root, falseDone, Buffer.from(hidden));
      expect(result, JSON.stringify(hidden.slice(0, 4))).toMatchObject({
        verdict: "uncertain",
        verifyCodes: ["VERIFY_LOG_DISAGREES"],
      });
      expect(result.calls.map((c) => c.loggedVerdictAgrees)).toEqual([false, true]);
    }
  });
});

describe("the binding check fails closed (§1.2)", () => {
  it("a log shared by two gates: uncertain VERIFY_LOG_BINDING for either run, no call compared", async () => {
    const root = evidence();
    const shared: string[] = [];
    await ownLog(root, honest, [honest], shared);
    const log = await ownLog(root, falseDone, [falseDone], shared);
    for (const binding of [honest, falseDone]) {
      const result = await verifyLog(root, binding, log);
      expect(result).toMatchObject({
        verdict: "uncertain",
        verifyCodes: ["VERIFY_LOG_BINDING"],
        calls: [],
      });
    }
  });

  it("a line that is not a decision cannot be attributed: VERIFY_LOG_BINDING", async () => {
    const root = evidence();
    const own = await ownLog(root, falseDone, [falseDone]);
    for (const bad of ["{not json", "[]", '{"verdict":"refuted"}', `"${MARKER}"`]) {
      const result = await verifyLog(
        root,
        falseDone,
        Buffer.concat([own, Buffer.from(`${bad}\n`)]),
      );
      expect(result.verifyCodes, bad).toEqual(["VERIFY_LOG_BINDING"]);
    }
  });

  it("an unterminated last line (a cut-off write) fails closed: VERIFY_LOG_BINDING; trailing blank space does not", async () => {
    const root = evidence();
    const own = await ownLog(root, falseDone, [falseDone]);
    const [line] = lines(own) as [string];
    for (const tail of [line.slice(0, 40), line, "{"]) {
      const result = await verifyLog(root, falseDone, Buffer.concat([own, Buffer.from(tail)]));
      expect(result.verifyCodes, tail).toEqual(["VERIFY_LOG_BINDING"]);
    }
    for (const tail of ["", "   ", "\n\n", " \t "]) {
      const result = await verifyLog(root, falseDone, Buffer.concat([own, Buffer.from(tail)]));
      expect([result.verdict, result.verifyCodes], JSON.stringify(tail)).toEqual(["refuted", []]);
    }
  });
});

describe("read-only and identity-safe", () => {
  it("leaves the evidence root, the log and the tasks file byte-identical; prints no claim, path or reason text", async () => {
    const root = evidence();
    const dir = tempRoot();
    const logPath = join(dir, "log.jsonl");
    const tasksFile = join(dir, "tasks.json");
    writeFileSync(
      tasksFile,
      JSON.stringify({
        tasks: [
          { id: "t-own", family: "todo-items", stateFile: STORE, spec: { items: S01_ITEMS } },
        ],
      }),
    );
    writeFileSync(logPath, await ownLog(root, falseDone, [{ ...falseDone, claim: MARKER }]));
    const before = [treeSnapshot(root), treeSnapshot(dir)];
    const out = capture();
    const code = await verifyMain(
      [
        "run-false",
        "--task",
        "df-s02",
        "--mock-evidence",
        root,
        "--tasks",
        tasksFile,
        "--decision-log",
        logPath,
        "--json",
      ],
      out.io,
    );
    expect(code).toBe(1);
    expect([treeSnapshot(root), treeSnapshot(dir)]).toEqual(before);
    expect(readdirSync(root).sort()).toEqual(["run-false", "run-honest"]);
    expect(readdirSync(dir).sort()).toEqual(["log.jsonl", "tasks.json"]);
    const text = out.out();
    for (const value of [MARKER, root, dir, STORE, "not persisted"])
      expect(text).not.toContain(value);
    for (const key of ["reasons", "evidenceRefs", "claim", "path", "request"])
      expect(text).not.toContain(`"${key}"`);
  });

  it("the verify modules have no write call and import nothing from node:fs or a process launcher", () => {
    const repo = resolve(import.meta.dirname, "..", "..");
    const dir = join(repo, "src", "verify-run");
    const files = [
      ...readdirSync(dir).map((f) => join(dir, f)),
      join(repo, "scripts", "myco-verify.ts"),
    ];
    expect(files.length).toBeGreaterThanOrEqual(3);
    const writes =
      /(?<!\.)\b(writeFile|writeSync|appendFile|createWriteStream|mkdir|rmSync|rmdir|unlink|rename|truncate|chmod|chown|utimes|copyFile|symlink|link|cp|cpSync|spawn|exec|fork|openSync)\w*\s*\(|["']w\+?["']|O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND/;
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(writes.test(text), file).toBe(false);
      expect(text, file).not.toMatch(/from\s+["']node:(fs|child_process|net|http)/);
    }
  });

  it("an id carrying an identity is output as h-<60hex>, never as written", () => {
    const guard = compileIdentity({ names: ["planted-fake-user"], homes: [] });
    expect(outputId("run-planted-fake-user", guard)).toMatch(/^h-[0-9a-f]{60}$/);
    expect(outputId("../not-safe", SHAPES_ONLY)).toMatch(/^h-[0-9a-f]{60}$/);
    expect(outputId("run-r", guard)).toBe("run-r");
  });
});
