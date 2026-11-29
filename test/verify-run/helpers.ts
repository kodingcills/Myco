/** Shared helpers for the `myco verify` tests (spec #589 §3, issue #666). Not a test file. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { isSafeId, REASON_CODES } from "../../src/gate/api.ts";
import { type DemoReport, runMockDemo } from "../../src/gate/demo.ts";
import {
  buildRegistry,
  createGate,
  fileEvidenceReader,
  type TaskRegistry,
} from "../../src/gate/gate.ts";
import { builtinTasks } from "../../src/gate/tasks.ts";
import { VERIFY_CODES } from "../../src/verify-run/verify.ts";

export const TASKS = buildRegistry(builtinTasks());

/**
 * The decision log a real gate bound to `binding` over `root` writes for `calls`, through its
 * own `onDecision`. With `shared`, the lines are appended to that array too (a log shared by
 * several gates).
 */
export async function ownLog(
  root: string,
  binding: { readonly taskId: string; readonly runId: string },
  calls: readonly unknown[],
  shared?: string[],
  tasks: TaskRegistry = TASKS,
): Promise<Buffer> {
  const lines: string[] = shared ?? [];
  const gate = createGate({
    tasks,
    reader: fileEvidenceReader(root),
    assignment: binding,
    onDecision: (r) => {
      lines.push(`${JSON.stringify(r)}\n`);
    },
  });
  for (const call of calls) await gate.check(call);
  return Buffer.from(lines.join(""));
}

/** The non-empty lines of a log, without their newlines. */
export const lines = (log: Uint8Array): string[] =>
  Buffer.from(log)
    .toString("utf8")
    .split("\n")
    .filter((l) => l.length > 0);

/** A log of these lines, each newline-terminated. */
export const logOf = (ls: readonly string[]): Buffer =>
  Buffer.from(ls.map((l) => `${l}\n`).join(""));

export function capture() {
  let out = "";
  let err = "";
  const sink = (append: (s: string) => void) =>
    new Writable({
      write(chunk, _e, done) {
        append(String(chunk));
        done();
      },
    });
  return {
    io: { stdout: sink((s) => (out += s)), stderr: sink((s) => (err += s)) },
    out: () => out,
    err: () => err,
  };
}

let demoRun: Promise<DemoReport> | undefined;
/**
 * The mock demo (`pnpm myco-gate demo --transport mock`), run once per test file: its evidence
 * root, its shared `gate-decisions.jsonl` and each bound trial's own log.
 */
export function mockDemo(): Promise<DemoReport> {
  demoRun ??= runMockDemo({ outDir: mkdtempSync(join(tmpdir(), "myco-verify-demo-")) });
  return demoRun;
}

const TOP_KEYS = [
  "schema",
  "runId",
  "taskId",
  "verdict",
  "reasonCodes",
  "verifyCodes",
  "trust",
  "simulated",
  "oracle",
  "calls",
  "agentReported",
  "bundle",
];
const CALL_KEYS = ["call", "source", "verdictForCall", "reasonCodes", "loggedVerdictAgrees"];
const ORACLE_KEYS = ["family", "version", "specSha256"];
const VERDICTS = new Set(["verified", "refuted", "uncertain"]);
const REASONS = new Set<string>(REASON_CODES);
const VCODES = new Set<string>(VERIFY_CODES);
const H_ID = /^h-[0-9a-f]{60}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const sameKeys = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).sort().join(",") === [...keys].sort().join(",");
const closedId = (v: unknown) => typeof v === "string" && (isSafeId(v) || H_ID.test(v));
const codesIn = (v: unknown, set: Set<string>) =>
  Array.isArray(v) && v.every((c) => typeof c === "string" && set.has(c));

/**
 * What is wrong with `value` as a closed `myco.verify/1` object of this build (§3.1): an
 * unknown or missing field, a value outside its closed set, or a mock result not marked as one.
 * Empty when it is valid.
 */
export function verifyOutputProblems(value: unknown): string[] {
  const problems: string[] = [];
  if (!isRecord(value)) return ["not an object"];
  if (!sameKeys(value, TOP_KEYS)) problems.push("top-level fields");
  if (value.schema !== "myco.verify/1") problems.push("schema");
  if (!closedId(value.runId)) problems.push("runId");
  if (!closedId(value.taskId)) problems.push("taskId");
  if (!VERDICTS.has(value.verdict as string)) problems.push("verdict");
  if (!codesIn(value.reasonCodes, REASONS)) problems.push("reasonCodes");
  if (!codesIn(value.verifyCodes, VCODES)) problems.push("verifyCodes");
  if (value.trust !== "mock") problems.push("trust");
  if (value.simulated !== true) problems.push("simulated");
  const oracle = value.oracle;
  if (
    oracle !== null &&
    !(
      isRecord(oracle) &&
      sameKeys(oracle, ORACLE_KEYS) &&
      closedId(oracle.family) &&
      closedId(oracle.version) &&
      typeof oracle.specSha256 === "string" &&
      /^[0-9a-f]{64}$/.test(oracle.specSha256)
    )
  )
    problems.push("oracle");
  if (!Array.isArray(value.calls)) problems.push("calls");
  else
    value.calls.forEach((c: unknown, i: number) => {
      if (
        !(
          isRecord(c) &&
          sameKeys(c, CALL_KEYS) &&
          c.call === i + 1 &&
          c.source === "decision-log" &&
          VERDICTS.has(c.verdictForCall as string) &&
          codesIn(c.reasonCodes, REASONS) &&
          (c.loggedVerdictAgrees === true ||
            c.loggedVerdictAgrees === false ||
            c.loggedVerdictAgrees === null)
        )
      )
        problems.push(`calls[${i}]`);
    });
  if (!(Array.isArray(value.agentReported) && value.agentReported.length === 0))
    problems.push("agentReported");
  if (value.bundle !== null) problems.push("bundle");
  return problems;
}
