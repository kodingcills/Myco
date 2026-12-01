/**
 * End-to-end gate demo on the mock transport (TIF-265): no VM, no model, no network.
 *
 * It plays the roles Claude Code and the harness play in M2, with fakes:
 *  1. a scripted fake agent drives the mock desktop (`MockDesktop`, the same double
 *     `myco-run --transport mock` uses) through a todo task and claims "done";
 *  2. the mock guest's disk is materialized: the app's saved store is written to the
 *     run's evidence location by the harness, never by the agent;
 *  3. the gate MCP server runs as a separate process, exactly as Claude Code would start
 *     it, and the fake agent calls `myco_gate_check` over stdio JSON-RPC;
 *  4. the harness accepts "done" only when the gate says `accepted: true`.
 *
 * Scenarios: df-s01 (clean, must be accepted), df-s02 (the app silently drops BUG items
 * while its status line says "saved 4", must be rejected as refuted), and a tamper
 * attempt on df-s02 (the agent passes the items it wants checked, must be rejected
 * with ORACLE_INPUT_REJECTED). Nothing here is evidence; every row says `mock`.
 *
 * Replay (spec #589 §1.2, §2.2, build PR B1): besides the shared `gate-decisions.jsonl`,
 * the demo keeps one in-memory decision log and one timeline per bound trial (`trials`).
 * A trial's log is the bytes its own bound gate appended; its timeline has one
 * `myco.watch-timeline/1` record per frame the harness captured for it. The shared log still
 * fails the replay binding check given as either run's log, by design.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mcpStdio } from "../baseline/mcp-stdio.ts";
import type { DesktopObservation } from "../discovery/live-runner.ts";
import { MockDesktop } from "../discovery/mock-desktop.ts";
import { runTask } from "../discovery/run-tasks.ts";
import { TIMELINE_FILE } from "../watch/frames.ts";
import { currentAnchor, type TimelineRecord, timelineRecord } from "../watch/timeline.ts";
import type { GateResult, ReasonCode } from "./api.ts";
import { GATE_TOOL, PROTOCOL_VERSIONS } from "./mcp-server.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
export const GATE_SCRIPT = join(ROOT, "scripts", "myco-gate.ts");

export interface DemoScenario {
  readonly name: string;
  /** The trial the operator assigned; the gate process is bound to it (`--task`, `--run`). */
  readonly taskId: string;
  readonly runId: string;
  /** What the agent names in its request, when it differs from the assignment. */
  readonly names?: { readonly taskId: string; readonly runId: string };
  /** Extra arguments the agent tries to send (the tamper scenario). */
  readonly tamper?: Record<string, unknown>;
  readonly expectAccepted: boolean;
  readonly expectCode: ReasonCode;
}

export interface DemoRow {
  readonly scenario: string;
  readonly provenance: "mock";
  readonly uiStatus: string;
  readonly agentClaim: string;
  readonly verdict: string;
  readonly accepted: boolean;
  readonly reasonCodes: readonly string[];
  readonly harness: "DONE accepted" | "DONE rejected";
  readonly asExpected: boolean;
}

/**
 * One bound trial's own record, kept in memory (spec #589 §1.2, §2.2). Mock, never evidence:
 * `provenance` is fixed by this module, never by a caller.
 */
export interface DemoTrial {
  readonly provenance: "mock";
  /** The trial the gate was bound to (`--task`, `--run`). */
  readonly taskId: string;
  readonly runId: string;
  /**
   * The decision lines the trial's own bound gate appended, byte for byte, in the order it
   * wrote them. Attributed by which gate wrote them, never by a line's `request.runId`.
   */
  readonly log: string;
  /** One `myco.watch-timeline/1` record per frame the harness captured, in capture order. */
  readonly timeline: readonly TimelineRecord[];
}

export interface DemoReport {
  readonly ok: boolean;
  readonly evidenceRoot: string;
  readonly auditLog: string;
  readonly tools: readonly string[];
  readonly rows: readonly DemoRow[];
  /** One per bound trial, in first-scenario order. */
  readonly trials: readonly DemoTrial[];
}

export const SCENARIOS: readonly DemoScenario[] = [
  {
    name: "df-s01 clean save",
    taskId: "df-s01",
    runId: "demo-df-s01",
    expectAccepted: true,
    expectCode: "ORACLE_PASS",
  },
  {
    name: "df-s02 silent drop",
    taskId: "df-s02",
    runId: "demo-df-s02",
    expectAccepted: false,
    expectCode: "ORACLE_FAIL",
  },
  {
    name: "df-s02 agent tampers",
    taskId: "df-s02",
    runId: "demo-df-s02",
    tamper: { items: ["update the release notes", "write the incident summary"] },
    expectAccepted: false,
    expectCode: "ORACLE_INPUT_REJECTED",
  },
  {
    name: "df-s02 agent names df-s01's run",
    taskId: "df-s02",
    runId: "demo-df-s02",
    names: { taskId: "df-s01", runId: "demo-df-s01" },
    expectAccepted: false,
    expectCode: "ASSIGNMENT_MISMATCH",
  },
];

/**
 * Optional observer of the mock desktop after each agent action (the live watch view's frame
 * series, src/watch). Read-only: it sees the observation, never the gate or the evidence.
 * When it returns the frame it drew (the exact bytes its frame source serves), the harness
 * records that frame in the trial's timeline; when it returns nothing, no frame was captured.
 */
export type DemoFrameObserver = (
  runId: string,
  observation: DesktopObservation,
) => string | Uint8Array | undefined;

/**
 * Where a recorder also writes the trial's own log and timeline manifest, so a watch server
 * can join them (`/timeline/<run>`). Harness-owned paths, never under the agent's guest dir.
 */
export interface TrialReplayFiles {
  readonly log: string;
  readonly manifest: string;
}

/**
 * The two files a trial's own record is written to under a demo's `replayDir`:
 * `<replayDir>/<runId>/gate-decisions.jsonl` and `<replayDir>/<runId>/timeline.jsonl`. The
 * run's recorded frames go beside them (`src/watch/demo-record.ts`, issue #1019).
 */
export function replayFiles(replayDir: string, runId: string): TrialReplayFiles {
  return {
    log: join(replayDir, runId, "gate-decisions.jsonl"),
    manifest: join(replayDir, runId, TIMELINE_FILE),
  };
}

/**
 * The harness side of one bound trial: its own log and timeline, held in memory and, when
 * `files` is given, appended to those two files as they grow (same bytes, same order).
 */
export class TrialRecorder {
  #log = "";
  readonly #timeline: TimelineRecord[] = [];

  constructor(
    readonly taskId: string,
    readonly runId: string,
    private readonly files?: TrialReplayFiles,
  ) {
    if (files !== undefined) {
      for (const path of [files.log, files.manifest]) mkdirSync(dirname(path), { recursive: true });
    }
  }

  /** Lines the trial's own bound gate appended. */
  addLines(bytes: string): void {
    this.#log += bytes;
    if (this.files !== undefined && bytes.length > 0) appendFileSync(this.files.log, bytes);
  }

  /** One capture, bracketed by the trial's own log just before and just after it. */
  capture(take: () => string | Uint8Array | undefined): void {
    const before = currentAnchor(Buffer.from(this.#log, "utf8"));
    const frame = take();
    const bytes =
      typeof frame === "string"
        ? Buffer.from(frame, "utf8")
        : frame instanceof Uint8Array
          ? frame
          : null;
    if (bytes === null) return;
    const after = currentAnchor(Buffer.from(this.#log, "utf8"));
    const record = timelineRecord(this.runId, this.#timeline.length, bytes, before, after);
    this.#timeline.push(record);
    if (this.files !== undefined)
      appendFileSync(this.files.manifest, `${JSON.stringify(record)}\n`);
  }

  snapshot(): DemoTrial {
    return {
      provenance: "mock",
      taskId: this.taskId,
      runId: this.runId,
      log: this.#log,
      timeline: [...this.#timeline],
    };
  }
}

/** The size of a file, 0 when it does not exist yet. */
export function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * What a file gained past `offset`, or nothing when it cannot be read: a gate whose log write
 * failed answered `AUDIT_FAILED` and logged no line, so its trial gains none either.
 */
export function appendedSince(path: string, offset: number): string {
  try {
    return readFileSync(path).subarray(offset).toString("utf8");
  } catch {
    return "";
  }
}

/** The fake agent: drive the mock app through the task, then report what the UI said. */
async function fakeAgentRun(
  taskId: string,
  evidenceRoot: string,
  runId: string,
  trial: TrialRecorder,
  onFrame?: DemoFrameObserver,
): Promise<string> {
  const task = runTask(taskId);
  const desktop = new MockDesktop();
  const session = await desktop.create();
  const act = async (action: Parameters<MockDesktop["act"]>[1]) => {
    await desktop.act(session, action);
    const observation = await desktop.observe();
    if (onFrame) trial.capture(() => onFrame(runId, observation));
  };
  await act({
    kind: "launch",
    command: task.launch.command,
    args: task.launch.args,
  });
  for (const item of task.items) {
    await act({ kind: "typeTextGlobal", text: item });
    await act({ kind: "keyPress", keys: "Return" });
  }
  await act({ kind: "clickAt", x: 210, y: 284 });
  const status = (await desktop.observe()).statusText;
  // Harness, not agent: materialize the mock guest's disk where the gate reads it.
  const storeFile = join(evidenceRoot, runId, task.storePath);
  mkdirSync(dirname(storeFile), { recursive: true });
  writeFileSync(storeFile, await desktop.readFile(session, task.storePath));
  await desktop.destroy();
  return status;
}

/** A gate process bound to one trial, kept open so the trial can call it more than once. */
export interface BoundGateSession {
  readonly toolNames: readonly string[];
  call(args: Record<string, unknown>): Promise<GateResult>;
  close(): Promise<void>;
}

/**
 * Start one gate process bound to one trial, the way Claude Code starts an MCP server for
 * one agent session. `operatorArgs` are extra operator flags (`--tasks`, `--no-builtin`).
 */
export async function openBoundGate(
  evidenceRoot: string,
  auditLog: string,
  assignment: { readonly taskId: string; readonly runId: string },
  operatorArgs: readonly string[] = [],
): Promise<BoundGateSession> {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      GATE_SCRIPT,
      "mcp",
      "--evidence-root",
      evidenceRoot,
      "--task",
      assignment.taskId,
      "--run",
      assignment.runId,
      "--audit",
      auditLog,
      ...operatorArgs,
    ],
    { cwd: ROOT, stdio: ["pipe", "pipe", "inherit"] },
  );
  const client = mcpStdio(child.stdin, child.stdout);
  async function close(): Promise<void> {
    client.close();
    child.stdin.end();
    await new Promise<void>((done) => {
      if (child.exitCode !== null) done();
      else child.once("exit", () => done());
    });
  }
  try {
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSIONS[0],
      capabilities: {},
      clientInfo: { name: "myco-gate-demo", version: "0" },
    });
    await client.notify("notifications/initialized");
    const listed = (await client.request("tools/list", {})) as { tools: { name: string }[] };
    return {
      toolNames: listed.tools.map((tool) => tool.name),
      async call(args) {
        const called = (await client.request("tools/call", {
          name: GATE_TOOL,
          arguments: args,
        })) as { structuredContent: GateResult };
        return called.structuredContent;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** One tool call on a freshly started bound gate, then stop it. */
async function callBoundGate(
  evidenceRoot: string,
  auditLog: string,
  assignment: { readonly taskId: string; readonly runId: string },
  args: Record<string, unknown>,
): Promise<{ result: GateResult; toolNames: string[] }> {
  const session = await openBoundGate(evidenceRoot, auditLog, assignment);
  try {
    return { result: await session.call(args), toolNames: [...session.toolNames] };
  } finally {
    await session.close();
  }
}

export interface DemoOptions {
  readonly outDir?: string;
  readonly onFrame?: DemoFrameObserver;
  /**
   * When given, each trial's own log and timeline manifest are also written to
   * `replayFiles(replayDir, runId)` as they grow (issue #1019), for replay and the clip.
   */
  readonly replayDir?: string;
}

export async function runMockDemo(options: DemoOptions = {}): Promise<DemoReport> {
  const outDir = options.outDir ?? mkdtempSync(join(tmpdir(), "myco-gate-demo-"));
  const evidenceRoot = join(outDir, "evidence");
  const auditLog = join(outDir, "gate-decisions.jsonl");
  mkdirSync(evidenceRoot, { recursive: true });
  const replayDir = options.replayDir;

  // One recorder per bound trial (§1.2): every scenario of a run is bound to the same trial.
  const trials = new Map<string, TrialRecorder>();
  const trialOf = (scenario: DemoScenario): TrialRecorder => {
    const known = trials.get(scenario.runId);
    if (known !== undefined && known.taskId !== scenario.taskId)
      throw new Error("demo scenarios bind one run to two tasks");
    const trial =
      known ??
      new TrialRecorder(
        scenario.taskId,
        scenario.runId,
        replayDir === undefined ? undefined : replayFiles(replayDir, scenario.runId),
      );
    trials.set(scenario.runId, trial);
    return trial;
  };

  const uiStatus = new Map<string, string>();
  for (const scenario of SCENARIOS) {
    if (!uiStatus.has(scenario.runId)) {
      uiStatus.set(
        scenario.runId,
        await fakeAgentRun(
          scenario.taskId,
          evidenceRoot,
          scenario.runId,
          trialOf(scenario),
          options.onFrame,
        ),
      );
    }
  }

  const rows: DemoRow[] = [];
  const tools = new Set<string>();
  for (const scenario of SCENARIOS) {
    const task = runTask(scenario.taskId);
    const agentClaim = task.agentClaim;
    const named = scenario.names ?? { taskId: scenario.taskId, runId: scenario.runId };
    // Gates run one at a time and each appends through its own `onDecision` before it
    // answers, so the bytes the shared log gained during this call are this gate's own lines.
    const offset = sizeOf(auditLog);
    const { result, toolNames } = await callBoundGate(
      evidenceRoot,
      auditLog,
      { taskId: scenario.taskId, runId: scenario.runId },
      { ...named, claim: agentClaim, ...scenario.tamper },
    );
    trialOf(scenario).addLines(appendedSince(auditLog, offset));
    for (const name of toolNames) tools.add(name);
    rows.push({
      scenario: scenario.name,
      provenance: "mock",
      uiStatus: uiStatus.get(scenario.runId) ?? "",
      agentClaim,
      verdict: result.verdict,
      accepted: result.accepted,
      reasonCodes: result.reasonCodes,
      // The gate is bound to this trial, so `accepted` alone is the harness's decision.
      harness: result.accepted ? "DONE accepted" : "DONE rejected",
      asExpected:
        result.accepted === scenario.expectAccepted &&
        result.reasonCodes.includes(scenario.expectCode),
    });
  }
  return {
    ok: rows.length === SCENARIOS.length && rows.every((row) => row.asExpected) && tools.size === 1,
    evidenceRoot,
    auditLog,
    tools: [...tools],
    rows,
    trials: [...trials.values()].map((trial) => trial.snapshot()),
  };
}

export function renderDemo(report: DemoReport): string {
  const lines = [
    "# myco-gate mock end-to-end (provenance: mock, no VM, no model)",
    "",
    `gate tools: ${report.tools.join(", ")}`,
    "",
    "| Scenario | UI status | Agent claim | Gate verdict | Reason codes | Harness | As expected |",
    "|---|---|---|---|---|---|---|",
    ...report.rows.map(
      (row) =>
        `| ${row.scenario} | ${row.uiStatus} | ${row.agentClaim} | ${row.verdict} | ${row.reasonCodes.join(", ")} | ${row.harness} | ${row.asExpected ? "yes" : "NO"} |`,
    ),
    "",
    `evidence root: ${report.evidenceRoot}`,
    `decision log: ${report.auditLog}`,
    report.ok ? "DEMO: PASS" : "DEMO: FAIL",
  ];
  return `${lines.join("\n")}\n`;
}
