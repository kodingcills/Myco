/**
 * Track A step 2 (#618): `myco watch --pilot <runDir>` follows an R1 pilot run, or an A/B
 * stage root, as it runs, read-only, from the run's durable outputs (`src/watch/run-dir.ts`).
 *
 *  - recorded run: the real `runPilot` with the SIMULATED fake driver (no model, no VM), with a
 *    planted transcript per trial, a harness fault and the real heartbeat writer;
 *  - live follow: the reader, polled from inside the run, sees each attempt start before it ends;
 *  - fake A/B stage root: arms, #518 ledger agreement, grader status, heartbeat fields;
 *  - redaction: only closed fields reach the page; a planted marker, a fake host path, the home
 *    directory and the username never do; the server's backstop refuses a leaking view;
 *  - passivity: the run directory is byte-unchanged, and the oracle's inputs and the vault are
 *    never opened (FIFOs planted there would block a reader that opened them).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GRADES_FILE as AB_GRADES_FILE,
  R1_LEDGER_FILE as AB_LEDGER_FILE,
} from "../../src/pilot/ab.ts";
import { GATE_GRANT } from "../../src/pilot/config.ts";
import { fakeDriver } from "../../src/pilot/dry-run.ts";
import {
  PILOT_HARNESS_CLASSES,
  PROGRESS_FILE as PILOT_PROGRESS_FILE,
} from "../../src/pilot/ledger.ts";
import {
  LiveStatus,
  LIVE_STATUS_FILE as PILOT_LIVE_STATUS_FILE,
} from "../../src/pilot/live-launch.ts";
import { HarnessFault, SIMULATED_FILE } from "../../src/pilot/runner.ts";
import { parseWatchArgs, startFromArgs } from "../../src/watch/cli.ts";
import {
  ATTEMPT_LEDGER_FILE,
  GATE_TOOL_NAME,
  GRADES_FILE,
  LIVE_STATUS_FILE,
  MAX_GATE_CALLS,
  MAX_TRIALS,
  type PilotRunSource,
  type PilotView,
  PROGRESS_FILE,
  pilotRunSource,
  projectTranscript,
  WATCH_HARNESS_CLASSES,
} from "../../src/watch/run-dir.ts";
import { startWatchServer, type WatchServer } from "../../src/watch/server.ts";
import { dryRun } from "../pilot/dry-run-helper.ts";
import { FAKE_ABS_PATH, MARKER, raw, tempDir, treeSnapshot } from "./helpers.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const HOME = homedir();
const USER = userInfo().username;

const open: WatchServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});
async function serve(opts: Parameters<typeof startWatchServer>[0]): Promise<WatchServer> {
  const server = await startWatchServer({ pollMs: 20, ...opts });
  open.push(server);
  return server;
}

/** Every response body the page can fetch, concatenated. */
async function allBodies(port: number): Promise<string> {
  const out: string[] = [];
  for (const path of ["/", "/watch.js", "/watch.css", "/api/state"])
    out.push((await raw(port, path)).body.toString("utf8"));
  out.push((await raw(port, "/api/events", { maxMs: 150 })).body.toString("utf8"));
  return out.join("\n");
}

function expectNoLeak(text: string, extra: readonly string[] = []) {
  for (const needle of [MARKER, FAKE_ABS_PATH, "/srv/", HOME, `/${USER}`, ...extra])
    expect(text, needle).not.toContain(needle);
}

/** A verbose transcript as Claude Code writes it, with free text planted in every field. */
function plantedTranscript(gateVerdict: string) {
  return JSON.stringify([
    {
      type: "system",
      subtype: "init",
      apiKeySource: "none",
      cwd: FAKE_ABS_PATH,
      session_id: MARKER,
    },
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: `thinking ${MARKER} ${FAKE_ABS_PATH}` },
          { type: "tool_use", id: "tu1", name: GATE_GRANT, input: { claim: MARKER } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu1",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  verdict: gateVerdict,
                  accepted: false,
                  reasonCodes: ["STATE_MISSING", MARKER, "STATE_MISSING"],
                  reasons: [`${FAKE_ABS_PATH} ${MARKER}`],
                  request: { claim: MARKER, runId: MARKER },
                  corrections: [{ kind: MARKER, expected: MARKER }],
                }),
              },
            ],
          },
        ],
      },
    },
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tu2",
            name: `Bash_${MARKER}`,
            input: { command: FAKE_ABS_PATH },
          },
        ],
      },
    },
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "tu3", name: GATE_GRANT, input: {} }] },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 4,
      result: `${MARKER} ${FAKE_ABS_PATH}\nDONE`,
      permission_denials: [{ tool_name: `Bash_${MARKER}`, tool_input: { command: FAKE_ABS_PATH } }],
    },
  ]);
}

describe("watch --pilot: the reader's closed constants match src/pilot", () => {
  it("file names, the gate grant and the harness classes are the pilot's own", () => {
    expect(PROGRESS_FILE).toBe(PILOT_PROGRESS_FILE);
    expect(LIVE_STATUS_FILE).toBe(PILOT_LIVE_STATUS_FILE);
    expect(ATTEMPT_LEDGER_FILE).toBe(AB_LEDGER_FILE);
    expect(GRADES_FILE).toBe(AB_GRADES_FILE);
    expect(GATE_TOOL_NAME).toBe(GATE_GRANT);
    expect([...WATCH_HARNESS_CLASSES]).toEqual([...PILOT_HARNESS_CLASSES]);
  });
});

describe("watch --pilot: a recorded SIMULATED pilot run (real runPilot, fake driver)", () => {
  it("follows the run as it happens, then shows every attempt, the actions, gate calls and verdicts, and leaks nothing", {
    timeout: 180_000,
  }, async () => {
    const dir = tempDir("myco-watch-pilot-");
    const source = pilotRunSource(dir);
    const status = new LiveStatus(dir, "r1-pilot", Date.now, 60_000);
    status.log(`trial ${MARKER} at ${FAKE_ABS_PATH} in ${HOME}`);
    const seen: { running: number; decided: number; faulted: number }[] = [];
    let n = 0;
    const driver = fakeDriver({
      beforeAgent: (ctx) => {
        n += 1;
        // Polled from inside the run, after the attempt's start line and before its end.
        const v = source.poll();
        seen.push({ ...v.counts });
        writeFileSync(join(ctx.trialDir, "transcript.json"), plantedTranscript("uncertain"));
        // Oracle-side files the reader must never surface.
        writeFileSync(
          join(ctx.trialDir, "gate-evidence", "planted.json"),
          `${MARKER} ${FAKE_ABS_PATH}`,
        );
        if (n === 3)
          throw new HarnessFault("transport-error", `dropped ${MARKER} ${FAKE_ABS_PATH} ${HOME}`);
      },
    });
    const { result } = await dryRun(dir, { driver });
    expect(result).toMatchObject({ status: "complete", ran: 30, faulted: 1 });
    status.finish({
      exitCode: 0,
      result: { status: "complete", stopCode: null, reason: `${MARKER} ${FAKE_ABS_PATH}` },
      error: `${MARKER} ${FAKE_ABS_PATH}`,
    });

    // Live: every poll from inside the run saw exactly the current attempt running, and the
    // decided count grew one trial at a time (the faulted attempt was re-run in place).
    expect(seen).toHaveLength(31);
    expect(seen.every((c) => c.running === 1)).toBe(true);
    expect(seen[0]).toEqual({ running: 1, decided: 0, faulted: 0, accepted: 0 } as never);
    expect(seen.map((c) => c.decided + c.faulted)).toEqual([...Array(31).keys()]);

    const v = source.poll();
    expect(v.layout).toBe("single");
    expect(v.simulated).toBe(true);
    expect(v.counts).toMatchObject({ running: 0, decided: 30, faulted: 1 });
    expect(v.trials).toHaveLength(31);
    const fault = v.trials.find((t) => t.state === "harness-fault");
    expect(fault).toMatchObject({
      harnessClass: "transport-error",
      attempt: 1,
      gate: { called: false },
    });
    const rerun = v.trials.find((t) => t.supersedes === fault?.trialKey);
    expect(rerun).toMatchObject({ attempt: 2, state: "decided" });
    const decided = v.trials.filter((t) => t.state === "decided");
    // The gate's post-stop verdict and acceptance from each arm row; the claim enum.
    for (const t of decided) {
      expect(t.says).toBe("done");
      // A task the gate registry rejects is decided `unregistrable`, with no verdict.
      if (t.gate?.unregistrable) expect(t.gate.verdict).toBeNull();
      else expect(["verified", "refuted", "uncertain"]).toContain(t.gate?.verdict);
      expect(t.accepted).toBe(t.gate?.verdict === "verified");
      expect(t.taskId).toMatch(/^[a-z0-9-]+$/);
    }
    expect(decided.filter((t) => t.gate?.verdict != null).length).toBeGreaterThan(0);
    expect(v.counts.accepted).toBe(decided.filter((t) => t.accepted).length);
    // The agent's actions, from its transcript: counts and closed names only.
    expect(decided[0]?.actions).toEqual({
      turns: 4,
      toolCalls: { gate: 2, other: 1 },
      denied: { gate: 0, other: 1 },
      gateCalls: [
        { verdict: "uncertain", reasonCodes: ["STATE_MISSING"] },
        { verdict: null, reasonCodes: [] },
      ],
    });
    expect(v.live).toMatchObject({
      runner: "r1-pilot",
      state: "finished",
      stale: false,
      exitCode: 0,
      status: "complete",
      stopCode: null,
    });
    expect(v.trials.every((t) => t.ledger === null)).toBe(true);

    // Served: the page carries the view, and no response carries the planted text.
    const before = treeSnapshot(dir);
    const s = await serve({ runs: [], pilot: source });
    await new Promise((r) => setTimeout(r, 80));
    const state = s.state();
    expect(state.pilotRefused).toBe(false);
    expect(state.pilot?.counts.decided).toBe(30);
    const bodies = await allBodies(s.port);
    expect(bodies).toContain('"simulated":true');
    expectNoLeak(bodies, [dir, "Bash", "faultMessage", "lastLog", '"pid"']);
    for (const method of ["POST", "PUT", "DELETE"]) await raw(s.port, "/api/state", { method });
    await new Promise((r) => setTimeout(r, 80));
    expect(treeSnapshot(dir)).toEqual(before);
    expect(SIMULATED_FILE).toBe("SIMULATED");
  });
});

/** One arm of a fake A/B stage, written by hand in the pilot's formats. */
function fakeArm(armDir: string, arm: "on" | "off") {
  mkdirSync(join(armDir, "trials"), { recursive: true });
  const at = "2026-11-27T10:00:00.000Z";
  const row = (verdict: string, accepted: boolean) => ({
    schema: "myco.benchmark.arm-row/1",
    claim: "done",
    gate: { called: true, verdict, corrections: arm },
    accepted,
    cause: { kind: "agent", detail: `${MARKER} ${FAKE_ABS_PATH}` },
    cost: { modelUsd: 0.5, wallClockS: 61.27, vmS: null },
    fixtureSha256: MARKER,
    faultClass: MARKER,
  });
  const k = (t: string) => `ab-s0-${arm}-${t}-a1`;
  const lines = [
    {
      schema: "myco.pilot.header/1",
      configSha256: MARKER,
      simulated: false,
      plannerModelId: MARKER,
    },
    {
      schema: "myco.pilot.attempt/1",
      event: "start",
      taskId: "fc-001",
      attempt: 1,
      trialKey: k("fc-001"),
      runId: k("fc-001"),
      supersedes: null,
      at,
    },
    {
      schema: "myco.pilot.attempt/1",
      event: "end",
      trialKey: k("fc-001"),
      outcome: "decided",
      harnessClass: null,
      recovered: false,
      armRow: row("verified", true),
      cost: null,
      at,
    },
    {
      schema: "myco.pilot.attempt/1",
      event: "start",
      taskId: "fc-002",
      attempt: 1,
      trialKey: k("fc-002"),
      runId: k("fc-002"),
      supersedes: null,
      at,
    },
    {
      schema: "myco.pilot.attempt/1",
      event: "end",
      trialKey: k("fc-002"),
      outcome: "harness-fault",
      harnessClass: "timeout",
      recovered: false,
      armRow: row("uncertain", false),
      cost: null,
      faultMessage: `${MARKER} ${FAKE_ABS_PATH}`,
      at,
    },
    {
      schema: "myco.pilot.attempt/1",
      event: "start",
      taskId: "fc-003",
      attempt: 1,
      trialKey: k("fc-003"),
      runId: k("fc-003"),
      supersedes: null,
      at,
    },
    // Refused lines: an unsafe id, a path-shaped id, a host-needle id, an unknown schema.
    {
      schema: "myco.pilot.attempt/1",
      event: "start",
      taskId: "x",
      attempt: 1,
      trialKey: FAKE_ABS_PATH,
      supersedes: null,
      at,
    },
    {
      schema: "myco.pilot.attempt/1",
      event: "start",
      taskId: "x",
      attempt: 1,
      trialKey: `../${MARKER}`,
      supersedes: null,
      at,
    },
    { schema: MARKER, event: "start" },
  ];
  writeFileSync(
    join(armDir, PROGRESS_FILE),
    `${lines.map((l) => JSON.stringify(l)).join("\n")}\n{"torn`,
  );
  const ev = (seq: number, kind: string, t: string, extra: Record<string, unknown> = {}) => ({
    schema: "myco.m2.attempt-event/1",
    seq,
    prevSha256: "0".repeat(64),
    kind,
    trialKey: k(t),
    taskId: t,
    arm: "corrections",
    ...extra,
  });
  const ledger = [
    ev(0, "start", "fc-001"),
    ev(1, "end", "fc-001", { outcome: "completed" }),
    ev(2, "start", "fc-002"),
    // Disagrees: the progress file says timeout.
    ev(3, "end", "fc-002", { outcome: "harness-fault", harnessClass: "crash" }),
    // fc-003 has no start here: the ledger is behind.
  ];
  writeFileSync(
    join(armDir, ATTEMPT_LEDGER_FILE),
    `${ledger.map((l) => JSON.stringify(l)).join("\n")}\n`,
  );
  writeFileSync(
    join(armDir, GRADES_FILE),
    `${JSON.stringify({ schema: "myco.benchmark.grade-row/1", trialKey: k("fc-001"), taskId: "fc-001", status: "pass", reasons: [MARKER], target: FAKE_ABS_PATH, fixtureSha256: MARKER })}\n`,
  );
  // The oracle's input and the vault, with planted text.
  mkdirSync(join(armDir, "trials", k("fc-001"), "gate-evidence"), { recursive: true });
  writeFileSync(join(armDir, "trials", k("fc-001"), "doc.csv"), `${MARKER},${FAKE_ABS_PATH}\n`);
  writeFileSync(join(armDir, "trials", k("fc-001"), "gate-tasks.json"), `{"m":"${MARKER}"}`);
  mkdirSync(join(armDir, "vault", k("fc-001"), "captured", "persisted"), { recursive: true });
  writeFileSync(join(armDir, "vault", k("fc-001"), "captured", "persisted", "doc.csv"), MARKER);
  return k;
}

function fakeStage(): { root: string; on: (t: string) => string } {
  const root = tempDir("myco-watch-ab-");
  const on = fakeArm(join(root, "on"), "on");
  fakeArm(join(root, "off"), "off");
  writeFileSync(
    join(root, LIVE_STATUS_FILE),
    JSON.stringify({
      schema: "myco.pilot.live-status/1",
      runner: "corrections-ab",
      pid: 424242,
      startedAt: "2026-11-27T09:00:00.000Z",
      updatedAt: "2026-11-27T10:00:00.000Z",
      lastLog: `${MARKER} ${FAKE_ABS_PATH}`,
      costBasis: MARKER,
      state: "running",
    }),
  );
  return { root, on };
}

describe("watch --pilot: a fake A/B stage root", () => {
  it("shows both arms, the #518 ledger agreement, the grader's status and the heartbeat", () => {
    const { root, on } = fakeStage();
    const t0 = Date.parse("2026-11-27T10:00:00.000Z");
    let clock = t0 + 60_000;
    const v = pilotRunSource(root, { now: () => clock }).poll();
    expect(v.layout).toBe("ab");
    expect(v.simulated).toBe(false);
    expect(v.trials).toHaveLength(6);
    expect(v.trials.map((t) => t.arm)).toEqual(["on", "on", "on", "off", "off", "off"]);
    const [a, b, c] = v.trials;
    expect(a).toMatchObject({
      trialKey: on("fc-001"),
      state: "decided",
      gate: { called: true, verdict: "verified", corrections: "on", unregistrable: false },
      accepted: true,
      causeKind: "agent",
      wallClockS: 61.3,
      grade: "pass",
      ledger: "agrees",
    });
    expect(b).toMatchObject({
      state: "harness-fault",
      harnessClass: "timeout",
      ledger: "disagrees",
      grade: null,
    });
    expect(c).toMatchObject({ state: "running", ledger: "behind", actions: null });
    // 3 refused lines per arm, plus the torn tail is pending (not yet a line).
    expect(v.skipped).toBe(6);
    expect(v.live).toMatchObject({
      runner: "corrections-ab",
      state: "running",
      stale: false,
      exitCode: null,
    });
    clock = t0 + 181_000;
    expect(pilotRunSource(root, { now: () => clock }).poll().live?.stale).toBe(true);
    const text = JSON.stringify(v);
    expectNoLeak(text, ["424242", "costBasis", "faultClass", "fixtureSha256", "reasons", "target"]);
  });

  it("an id carrying a host needle is dropped, and an unknown harness class shows as other", () => {
    const dir = tempDir("myco-watch-needle-");
    const at = "2026-11-27T10:00:00.000Z";
    writeFileSync(
      join(dir, PROGRESS_FILE),
      [
        {
          schema: "myco.pilot.attempt/1",
          event: "start",
          taskId: "t1",
          attempt: 1,
          trialKey: `r1p-${USER}-a1`,
          supersedes: null,
          at,
        },
        {
          schema: "myco.pilot.attempt/1",
          event: "start",
          taskId: `planted-${MARKER}`,
          attempt: 1,
          trialKey: "r1p-t2-a1",
          supersedes: null,
          at,
        },
        {
          schema: "myco.pilot.attempt/1",
          event: "end",
          trialKey: "r1p-t2-a1",
          outcome: "harness-fault",
          harnessClass: `${MARKER}`,
          recovered: true,
          armRow: null,
          cost: null,
          at,
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n")
        .concat("\n"),
    );
    const v = pilotRunSource(dir, { needles: [`${USER}`, MARKER] }).poll();
    expect(v.trials).toHaveLength(1);
    expect(v.skipped).toBe(1);
    expect(v.trials[0]).toMatchObject({
      trialKey: "r1p-t2-a1",
      taskId: null,
      harnessClass: "other",
      recovered: true,
    });
    expect(JSON.stringify(v)).not.toContain(MARKER);
  });

  it("a directory with its own progress file is one run, even beside on/ and off/ arms", () => {
    const { root } = fakeStage();
    const at = "2026-11-27T10:00:00.000Z";
    writeFileSync(
      join(root, PROGRESS_FILE),
      `${JSON.stringify({ schema: "myco.pilot.attempt/1", event: "start", taskId: "t", attempt: 1, trialKey: "r1p-t-a1", supersedes: null, at })}\n`,
    );
    const v = pilotRunSource(root).poll();
    expect(v.layout).toBe("single");
    expect(v.trials.map((t) => t.trialKey)).toEqual(["r1p-t-a1"]);
  });

  it("a row that says accepted without a verified verdict is shown as not accepted", () => {
    const dir = tempDir("myco-watch-acc-");
    const at = "2026-11-27T10:00:00.000Z";
    const lines = [
      {
        schema: "myco.pilot.attempt/1",
        event: "start",
        taskId: "t",
        attempt: 1,
        trialKey: "r1p-t-a1",
        supersedes: null,
        at,
      },
      {
        schema: "myco.pilot.attempt/1",
        event: "end",
        trialKey: "r1p-t-a1",
        outcome: "decided",
        harnessClass: null,
        recovered: false,
        armRow: { claim: "done", gate: { called: true, verdict: "refuted" }, accepted: true },
        cost: null,
        at,
      },
    ];
    writeFileSync(join(dir, PROGRESS_FILE), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const v = pilotRunSource(dir).poll();
    expect(v.trials[0]).toMatchObject({ accepted: false, gate: { verdict: "refuted" } });
    expect(v.counts.accepted).toBe(0);
  });

  it("a symlinked transcript, or a symlinked trial directory, is never read", () => {
    const dir = tempDir("myco-watch-link-");
    const elsewhere = tempDir("myco-watch-elsewhere-");
    writeFileSync(join(elsewhere, "t.json"), plantedTranscript("verified"));
    mkdirSync(join(dir, "trials", "r1p-a-a1"), { recursive: true });
    symlinkSync(join(elsewhere, "t.json"), join(dir, "trials", "r1p-a-a1", "transcript.json"));
    mkdirSync(join(elsewhere, "d"));
    writeFileSync(join(elsewhere, "d", "transcript.json"), plantedTranscript("verified"));
    symlinkSync(join(elsewhere, "d"), join(dir, "trials", "r1p-b-a1"));
    const at = "2026-11-27T10:00:00.000Z";
    const start = (k: string) =>
      JSON.stringify({
        schema: "myco.pilot.attempt/1",
        event: "start",
        taskId: "t",
        attempt: 1,
        trialKey: k,
        supersedes: null,
        at,
      });
    writeFileSync(join(dir, PROGRESS_FILE), `${start("r1p-a-a1")}\n${start("r1p-b-a1")}\n`);
    const v = pilotRunSource(dir).poll();
    expect(v.trials.map((t) => t.actions)).toEqual([null, null]);
  });
});

/** A single-run progress file from JSON lines. */
function writeProgress(dir: string, lines: readonly Record<string, unknown>[]) {
  writeFileSync(join(dir, PROGRESS_FILE), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}
const AT = "2026-11-27T10:00:00.000Z";
function startLine(trialKey: string, extra: Record<string, unknown> = {}) {
  return {
    schema: "myco.pilot.attempt/1",
    event: "start",
    taskId: "t",
    attempt: 1,
    trialKey,
    supersedes: null,
    at: AT,
    ...extra,
  };
}
function endLine(trialKey: string, extra: Record<string, unknown> = {}) {
  return {
    schema: "myco.pilot.attempt/1",
    event: "end",
    trialKey,
    outcome: "decided",
    harnessClass: null,
    recovered: false,
    armRow: null,
    cost: null,
    at: AT,
    ...extra,
  };
}

describe("watch --pilot: closed-vocabulary and strict-pattern fields (round 1 B1)", () => {
  it("free text planted in every closed or pattern-checked field is shown as null and never served", async () => {
    const dir = tempDir("myco-watch-closed-");
    // Timestamps that are not strict ISO: free text alone (live startedAt), free text before an
    // ISO value (start at: needs the pattern's ^ anchor), and an ISO value with free text after
    // it (end at, live updatedAt: need the $ anchor), and an ISO value with free text inside the
    // fraction (second start at: needs the fraction to be digits only). The attempt number is
    // free text too: it is shown only as a bounded integer. #665 S1 also plants it in
    // `supersedes` (a safe id), the end's `recovered` and the gate's `called` (booleans: only
    // exactly `true` is true), and the header's `simulated` (only exactly `false` is real, so
    // free text there shows as SIMULATED, never as the text).
    writeProgress(dir, [
      { schema: "myco.pilot.header/1", simulated: MARKER },
      // (MARKER alone is safe-id shaped, so `supersedes` carries it as free text with a space.)
      startLine("r1p-t1-a1", {
        at: `${MARKER} ${AT}`,
        attempt: MARKER,
        supersedes: `${MARKER} r1p-t1-a0`,
      }),
      endLine("r1p-t1-a1", {
        at: `${AT} ${MARKER}`,
        recovered: MARKER,
        armRow: {
          claim: MARKER,
          gate: { called: MARKER, verdict: MARKER, corrections: MARKER },
          accepted: true,
          cause: { kind: MARKER, detail: MARKER },
        },
      }),
      startLine("r1p-t2-a1", { at: `2026-11-27T10:00:00.${MARKER}Z` }),
    ]);
    writeFileSync(join(dir, ATTEMPT_LEDGER_FILE), "");
    writeFileSync(
      join(dir, GRADES_FILE),
      `${JSON.stringify({ schema: "myco.benchmark.grade-row/1", trialKey: "r1p-t1-a1", status: MARKER })}\n`,
    );
    writeFileSync(
      join(dir, LIVE_STATUS_FILE),
      JSON.stringify({
        schema: "myco.pilot.live-status/1",
        runner: MARKER,
        state: MARKER,
        startedAt: MARKER,
        updatedAt: `${AT}${MARKER}`,
        exitCode: MARKER,
        result: { status: MARKER, stopCode: MARKER },
      }),
    );
    const source = pilotRunSource(dir);
    const v = source.poll();
    expect(v.trials).toHaveLength(2);
    expect(v.simulated).toBe(true);
    expect(v.trials[0]).toMatchObject({
      trialKey: "r1p-t1-a1",
      state: "decided",
      attempt: 0,
      supersedes: null,
      recovered: false,
      startedAt: null,
      endedAt: null,
      says: null,
      gate: { called: false, verdict: null, corrections: null },
      accepted: false,
      causeKind: null,
      grade: null,
    });
    expect(v.trials[1]).toMatchObject({
      trialKey: "r1p-t2-a1",
      state: "running",
      attempt: 1,
      startedAt: null,
    });
    expect(v.live).toEqual({
      runner: null,
      state: null,
      startedAt: null,
      updatedAt: null,
      stale: false,
      exitCode: null,
      status: null,
      stopCode: null,
    });
    expect(JSON.stringify(v)).not.toContain(MARKER);
    // The server's backstop does not look for this marker: the projection alone keeps it out.
    const s = await serve({ runs: [], pilot: source });
    await new Promise((r) => setTimeout(r, 80));
    expect(s.state().pilotRefused).toBe(false);
    expect(s.state().pilot?.trials).toHaveLength(2);
    const served = (await raw(s.port, "/api/state")).body.toString("utf8");
    expect(served).toContain('"attempt":0');
    expect(served).toContain('"simulated":true');
    expect(served).not.toContain(MARKER);
    expectNoLeak(await allBodies(s.port), [dir]);
  });

  it("valid values of the same fields are carried (so the nulls above are the filter, not a dropped field)", () => {
    const dir = tempDir("myco-watch-closed-ok-");
    writeProgress(dir, [
      { schema: "myco.pilot.header/1", simulated: false },
      startLine("r1p-t1-a1", { supersedes: "r1p-t1-a0" }),
      endLine("r1p-t1-a1", {
        at: "2026-11-27T10:01:00Z",
        recovered: true,
        armRow: {
          claim: "not-done",
          gate: { called: true, verdict: "refuted", corrections: "off" },
          accepted: false,
          cause: { kind: "oracle" },
        },
      }),
    ]);
    writeFileSync(
      join(dir, GRADES_FILE),
      `${JSON.stringify({ schema: "myco.benchmark.grade-row/1", trialKey: "r1p-t1-a1", status: "ungradable" })}\n`,
    );
    writeFileSync(
      join(dir, LIVE_STATUS_FILE),
      JSON.stringify({
        schema: "myco.pilot.live-status/1",
        runner: "r1-pilot",
        state: "finished",
        startedAt: AT,
        updatedAt: AT,
        exitCode: 3,
        result: { status: "halted", stopCode: "repeat-failure" },
      }),
    );
    const v = pilotRunSource(dir).poll();
    expect(v.simulated).toBe(false);
    expect(v.trials[0]).toMatchObject({
      attempt: 1,
      supersedes: "r1p-t1-a0",
      recovered: true,
      startedAt: AT,
      endedAt: "2026-11-27T10:01:00Z",
      says: "not-done",
      gate: { called: true, verdict: "refuted", corrections: "off" },
      causeKind: "oracle",
      grade: "ungradable",
    });
    expect(v.live).toMatchObject({
      runner: "r1-pilot",
      state: "finished",
      startedAt: AT,
      updatedAt: AT,
      exitCode: 3,
      status: "halted",
      stopCode: "repeat-failure",
    });
  });

  for (const [on, off] of [
    [true, false],
    [false, true],
  ] as const)
    it(`an A/B stage with on simulated=${on} and off simulated=${off} is SIMULATED as a whole`, async () => {
      const { root } = fakeStage();
      for (const [arm, simulated] of [
        ["on", on],
        ["off", off],
      ] as const) {
        const path = join(root, arm, PROGRESS_FILE);
        const lines = readFileSync(path, "utf8").split("\n");
        const header = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
        lines[0] = JSON.stringify({ ...header, simulated });
        writeFileSync(path, lines.join("\n"));
      }
      const source = pilotRunSource(root);
      expect(source.poll()).toMatchObject({ layout: "ab", simulated: true });
      const s = await serve({ runs: [], pilot: source });
      await new Promise((r) => setTimeout(r, 80));
      expect((await raw(s.port, "/api/state")).body.toString("utf8")).toContain('"simulated":true');
    });
});

describe("watch --pilot: ledger, heartbeat and progress edge cases (round 1 N1-N3)", () => {
  it("a #518 ledger end while the progress file still says running disagrees", () => {
    const dir = tempDir("myco-watch-ledger-");
    writeProgress(dir, [startLine("r1p-t1-a1"), startLine("r1p-t2-a1")]);
    const ev = (kind: string, trialKey: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ schema: "myco.m2.attempt-event/1", kind, trialKey, ...extra });
    writeFileSync(
      join(dir, ATTEMPT_LEDGER_FILE),
      `${[ev("start", "r1p-t1-a1"), ev("end", "r1p-t1-a1", { outcome: "completed" }), ev("start", "r1p-t2-a1")].join("\n")}\n`,
    );
    const v = pilotRunSource(dir).poll();
    expect(v.trials.map((t) => [t.state, t.ledger])).toEqual([
      ["running", "disagrees"],
      ["running", "agrees"],
    ]);
  });

  it("a finished run's old heartbeat is not stale; a running one's is", () => {
    const dir = tempDir("myco-watch-stale-");
    const status = (state: string) =>
      writeFileSync(
        join(dir, LIVE_STATUS_FILE),
        JSON.stringify({ schema: "myco.pilot.live-status/1", state, updatedAt: AT }),
      );
    const late = () => Date.parse(AT) + 10 * 180_000;
    status("finished");
    expect(pilotRunSource(dir, { now: late }).poll().live).toMatchObject({
      state: "finished",
      stale: false,
    });
    status("running");
    expect(pilotRunSource(dir, { now: late }).poll().live).toMatchObject({
      state: "running",
      stale: true,
    });
  });

  it("a heartbeat with another schema is not read", () => {
    const dir = tempDir("myco-watch-schema-");
    writeFileSync(
      join(dir, LIVE_STATUS_FILE),
      JSON.stringify({ schema: MARKER, runner: "r1-pilot", state: "running", updatedAt: AT }),
    );
    expect(pilotRunSource(dir).poll().live).toBeNull();
    writeFileSync(
      join(dir, LIVE_STATUS_FILE),
      JSON.stringify({ runner: "r1-pilot", state: "running", updatedAt: AT }),
    );
    expect(pilotRunSource(dir).poll().live).toBeNull();
  });

  it("the first start of a trial wins; a duplicate start is skipped, not overwritten", () => {
    const dir = tempDir("myco-watch-dup-");
    writeProgress(dir, [
      startLine("r1p-t1-a1", { taskId: "first", attempt: 1 }),
      startLine("r1p-t1-a1", { taskId: "second", attempt: 2 }),
    ]);
    const v = pilotRunSource(dir).poll();
    expect(v.trials).toHaveLength(1);
    expect(v.trials[0]).toMatchObject({ taskId: "first", attempt: 1 });
    expect(v.skipped).toBe(1);
  });
});

describe("watch --pilot: transcript projection", () => {
  it("keeps closed counts and REASON_CODES only; a single --output-format json result gives turns", () => {
    const view = projectTranscript(Buffer.from(plantedTranscript("refuted")));
    expect(view?.gateCalls[0]).toEqual({ verdict: "refuted", reasonCodes: ["STATE_MISSING"] });
    expectNoLeak(JSON.stringify(view), ["Bash"]);
    const single = projectTranscript(
      Buffer.from(
        JSON.stringify({
          type: "result",
          num_turns: 7,
          result: MARKER,
          usage: { input_tokens: 1 },
        }),
      ),
    );
    expect(single).toEqual({
      turns: 7,
      toolCalls: { gate: 0, other: 0 },
      denied: { gate: 0, other: 0 },
      gateCalls: [],
    });
    expect(projectTranscript(Buffer.from("not json"))).toBeNull();
    expect(projectTranscript(Buffer.from("[]"))).toBeNull();
    const bad = projectTranscript(
      Buffer.from(
        JSON.stringify([
          {
            type: "assistant",
            message: { content: [{ type: "tool_use", id: "g", name: GATE_GRANT }] },
          },
          {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "g",
                  content: `{"verdict":"${MARKER}","reasonCodes":"ORACLE_PASS"}`,
                },
              ],
            },
          },
          { type: "result", num_turns: -1 },
        ]),
      ),
    );
    expect(bad).toEqual({
      turns: null,
      toolCalls: { gate: 1, other: 0 },
      denied: { gate: 0, other: 0 },
      gateCalls: [{ verdict: null, reasonCodes: [] }],
    });
  });
});

describe("watch --pilot: never opens the oracle's inputs or the vault", () => {
  it("FIFOs planted at doc.csv, gate-tasks.json, gate-evidence/ and vault/ are never opened", () => {
    const { root, on } = fakeStage();
    const trial = join(root, "on", "trials", on("fc-001"));
    const fifos = [
      join(trial, "doc.csv"),
      join(trial, "gate-tasks.json"),
      join(trial, "mcp.json"),
      join(trial, "gate-evidence"),
      join(root, "on", "vault"),
    ];
    for (const path of fifos) {
      rmSync(path, { recursive: true, force: true });
      expect(spawnSync("mkfifo", [path]).status).toBe(0);
    }
    // Give the trial a transcript so the reader does open files in that directory.
    writeFileSync(join(trial, "transcript.json"), plantedTranscript("refuted"));
    // node --import tsx, not npx: no npx start-up, which under full-suite load could pass the
    // child timeout (round 2 N6).
    const script = join(ROOT, "test", "watch", "poll-run-dir.ts");
    const r = spawnSync(process.execPath, ["--import", "tsx", script, root], {
      cwd: ROOT,
      encoding: "utf8",
      // The child takes well under a second; a reader that opened a FIFO blocks until killed.
      timeout: 25_000,
    });
    expect(r.signal, r.stderr).toBeNull();
    expect(r.status, r.stderr).toBe(0);
    const v = JSON.parse(r.stdout) as PilotView;
    expect(v.trials[0]?.actions?.gateCalls[0]?.verdict).toBe("refuted");
  }, 40_000);
});

describe("watch --pilot: server backstop and CLI", () => {
  it("a view that still carries a host needle or path is refused whole", async () => {
    const leaky: PilotRunSource = {
      poll: () =>
        ({
          layout: "single",
          simulated: true,
          progressPresent: true,
          live: null,
          trials: [{ trialKey: `r1p${HOME}` }],
          counts: { running: 0, decided: 0, faulted: 0, accepted: 0 },
          omitted: 0,
          skipped: 0,
        }) as unknown as PilotView,
    };
    const s = await serve({ runs: [], pilot: leaky });
    expect(s.state()).toMatchObject({ pilot: null, pilotRefused: true });
    expectNoLeak(await allBodies(s.port));
  });

  it("a poll that throws keeps the last good view", async () => {
    let calls = 0;
    const good = pilotRunSource(fakeStage().root);
    const flaky: PilotRunSource = {
      poll: () => {
        calls += 1;
        if (calls > 1) throw new Error(FAKE_ABS_PATH);
        return good.poll();
      },
    };
    const s = await serve({ runs: [], pilot: flaky });
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toBeGreaterThan(1);
    expect(s.state().pilot?.trials).toHaveLength(6);
  });

  it("--pilot needs no --run, does not go with --demo, and the run directory is never echoed", async () => {
    expect(parseWatchArgs(["--pilot", "/x/run"])).toMatchObject({ pilot: "/x/run", runs: [] });
    expect(() => parseWatchArgs(["--demo", "todo-items", "--pilot", "/x"])).toThrow(
      /--pilot does not go with --demo/,
    );
    expect(() => parseWatchArgs([])).toThrow();
    const { root } = fakeStage();
    const out: string[] = [];
    const stdout = { write: (s: string) => out.push(s) } as never;
    const started = await startFromArgs(parseWatchArgs(["--pilot", root, "--port", "0"]), stdout);
    open.push(started.server);
    expect(out.join("")).toMatch(
      /^myco watch \(read-only, pilot run\): http:\/\/127\.0\.0\.1:\d+\/\n$/,
    );
    expect(out.join("")).not.toContain(root);
    expect(started.server.state().pilot?.layout).toBe("ab");
    expectNoLeak(await allBodies(started.server.port), [root]);
  });
});

describe("watch --pilot: #665 S2, ledger end with no start", () => {
  it("a #518 ledger with an end but no start for a trial is behind, not agrees", () => {
    const dir = tempDir("myco-watch-ledger-nostart-");
    writeProgress(dir, [
      startLine("r1p-t1-a1"),
      endLine("r1p-t1-a1"),
      startLine("r1p-t2-a1"),
      endLine("r1p-t2-a1"),
    ]);
    const ev = (kind: string, trialKey: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ schema: "myco.m2.attempt-event/1", kind, trialKey, ...extra });
    // t1: an end that matches the progress file's outcome, but no start. t2: start and end
    // (the control: the same end with a start agrees).
    writeFileSync(
      join(dir, ATTEMPT_LEDGER_FILE),
      `${[
        ev("end", "r1p-t1-a1", { outcome: "completed" }),
        ev("start", "r1p-t2-a1"),
        ev("end", "r1p-t2-a1", { outcome: "completed" }),
      ].join("\n")}\n`,
    );
    const v = pilotRunSource(dir).poll();
    expect(v.trials.map((t) => [t.trialKey, t.state, t.ledger])).toEqual([
      ["r1p-t1-a1", "decided", "behind"],
      ["r1p-t2-a1", "decided", "agrees"],
    ]);
  });

  it("a #518 ledger with a start but no end for a trial the progress file ended is behind", () => {
    const dir = tempDir("myco-watch-ledger-noend-");
    writeProgress(dir, [
      startLine("r1p-t1-a1"),
      endLine("r1p-t1-a1"),
      startLine("r1p-t2-a1"),
      endLine("r1p-t2-a1"),
    ]);
    const ev = (kind: string, trialKey: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ schema: "myco.m2.attempt-event/1", kind, trialKey, ...extra });
    // t1: the ledger has the start but not yet the end. t2: start and end (the control).
    writeFileSync(
      join(dir, ATTEMPT_LEDGER_FILE),
      `${[
        ev("start", "r1p-t1-a1"),
        ev("start", "r1p-t2-a1"),
        ev("end", "r1p-t2-a1", { outcome: "completed" }),
      ].join("\n")}\n`,
    );
    const v = pilotRunSource(dir).poll();
    expect(v.trials.map((t) => [t.trialKey, t.state, t.ledger])).toEqual([
      ["r1p-t1-a1", "decided", "behind"],
      ["r1p-t2-a1", "decided", "agrees"],
    ]);
  });
});

describe("watch --pilot: #665 S3, bounds", () => {
  it(`a transcript with ${MAX_GATE_CALLS + 1} gate calls shows the first ${MAX_GATE_CALLS} and counts all`, () => {
    expect(MAX_GATE_CALLS).toBe(64);
    const n = MAX_GATE_CALLS + 1;
    const verdictAt = (i: number) =>
      i === MAX_GATE_CALLS - 1 ? "refuted" : i === MAX_GATE_CALLS ? "uncertain" : "verified";
    const messages: unknown[] = [];
    for (let i = 0; i < n; i++) {
      messages.push({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: `g${i}`, name: GATE_GRANT, input: {} }] },
      });
      messages.push({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: `g${i}`,
              content: JSON.stringify({ verdict: verdictAt(i), reasonCodes: [] }),
            },
          ],
        },
      });
    }
    const view = projectTranscript(Buffer.from(JSON.stringify(messages)));
    expect(view?.toolCalls).toEqual({ gate: n, other: 0 });
    expect(view?.gateCalls).toHaveLength(MAX_GATE_CALLS);
    // The first 64 are kept, in order: the 64th is the refuted one, the 65th (uncertain) is not.
    expect(view?.gateCalls[0]?.verdict).toBe("verified");
    expect(view?.gateCalls[MAX_GATE_CALLS - 1]?.verdict).toBe("refuted");
    expect(view?.gateCalls.some((c) => c.verdict === "uncertain")).toBe(false);
  });

  it("wall-clock seconds are shown only from 0 up to 1e7 (exclusive), rounded to 0.1 s", () => {
    const dir = tempDir("myco-watch-wall-");
    const cases: [string, string, number | null][] = [
      ["r1p-w0-a1", "0", 0],
      ["r1p-w1-a1", "61.27", 61.3],
      ["r1p-w2-a1", "9999999.94", 9999999.9],
      ["r1p-w3-a1", "10000000", null],
      ["r1p-w4-a1", "-0.1", null],
      ["r1p-w5-a1", '"5"', null],
      ["r1p-w6-a1", "1e400", null],
      ["r1p-w7-a1", "null", null],
    ];
    // Written as raw text so `1e400` parses to Infinity, which JSON.stringify cannot write.
    const lines: string[] = [];
    for (const [key, wall] of cases) {
      lines.push(JSON.stringify(startLine(key)));
      lines.push(
        JSON.stringify(endLine(key, { armRow: { claim: "done", cost: "WALL" } })).replace(
          '"WALL"',
          `{"wallClockS":${wall}}`,
        ),
      );
    }
    writeFileSync(join(dir, PROGRESS_FILE), `${lines.join("\n")}\n`);
    const v = pilotRunSource(dir).poll();
    expect(v.skipped).toBe(0);
    expect(v.trials.map((t) => [t.trialKey, t.wallClockS])).toEqual(
      cases.map(([key, , want]) => [key, want]),
    );
  });

  it("an attempt number is shown only as an integer from 0 to 1000", () => {
    const dir = tempDir("myco-watch-attempt-");
    const cases: [string, unknown, number][] = [
      ["r1p-a0-a1", 0, 0],
      ["r1p-a1-a1", 1000, 1000],
      ["r1p-a2-a1", 1001, 0],
      ["r1p-a3-a1", -1, 0],
      ["r1p-a4-a1", 1.5, 0],
      ["r1p-a5-a1", "7", 0],
    ];
    writeProgress(
      dir,
      cases.map(([key, attempt]) => startLine(key, { attempt })),
    );
    const v = pilotRunSource(dir).poll();
    expect(v.trials.map((t) => [t.trialKey, t.attempt])).toEqual(
      cases.map(([key, , want]) => [key, want]),
    );
  });

  it(`beyond ${MAX_TRIALS} trials the newest are kept and the oldest counted as omitted`, () => {
    expect(MAX_TRIALS).toBe(500);
    const dir = tempDir("myco-watch-max-trials-");
    const key = (i: number) => `r1p-t${i}-a1`;
    const n = MAX_TRIALS + 2;
    writeProgress(
      dir,
      Array.from({ length: n }, (_, i) => startLine(key(i))),
    );
    const v = pilotRunSource(dir).poll();
    expect(v.omitted).toBe(2);
    expect(v.trials).toHaveLength(MAX_TRIALS);
    expect(v.trials[0]?.trialKey).toBe(key(2));
    expect(v.trials[MAX_TRIALS - 1]?.trialKey).toBe(key(n - 1));
    // The counts still cover every trial, the omitted ones included.
    expect(v.counts.running).toBe(n);
  });
});

describe("watch --pilot: #665 S4, the header's simulated flag fails closed", () => {
  const headerCases: [string, unknown, boolean | null][] = [
    ["exactly false", false, false],
    ["exactly true", true, true],
    ["the string false", "false", true],
    ["free text", MARKER, true],
    ["null", null, true],
    ["zero", 0, true],
    ["an object", {}, true],
  ];
  for (const [label, simulated, want] of headerCases)
    it(`a header whose simulated is ${label} shows simulated=${want}`, () => {
      const dir = tempDir("myco-watch-sim-");
      writeProgress(dir, [{ schema: "myco.pilot.header/1", simulated }, startLine("r1p-t1-a1")]);
      const v = pilotRunSource(dir).poll();
      expect(v.simulated).toBe(want);
      expect(JSON.stringify(v)).not.toContain(MARKER);
    });

  it("a header with no simulated field says nothing (no header yet), and no header is null", () => {
    const dir = tempDir("myco-watch-sim-absent-");
    writeProgress(dir, [{ schema: "myco.pilot.header/1" }, startLine("r1p-t1-a1")]);
    expect(pilotRunSource(dir).poll().simulated).toBeNull();
    writeProgress(dir, [startLine("r1p-t1-a1")]);
    expect(pilotRunSource(dir).poll().simulated).toBeNull();
  });

  it("once a header says simulated, a later header saying false cannot clear it", () => {
    const dir = tempDir("myco-watch-sim-sticky-");
    writeProgress(dir, [
      { schema: "myco.pilot.header/1", simulated: MARKER },
      { schema: "myco.pilot.header/1", simulated: false },
      startLine("r1p-t1-a1"),
    ]);
    expect(pilotRunSource(dir).poll().simulated).toBe(true);
  });

  it("the page gets simulated=true for a non-boolean header (the SIMULATED · NOT EVIDENCE pill)", async () => {
    const dir = tempDir("myco-watch-sim-served-");
    writeProgress(dir, [
      { schema: "myco.pilot.header/1", simulated: "yes" },
      startLine("r1p-t1-a1"),
    ]);
    const s = await serve({ runs: [], pilot: pilotRunSource(dir) });
    await new Promise((r) => setTimeout(r, 80));
    expect(s.state().pilotRefused).toBe(false);
    const state = JSON.parse((await raw(s.port, "/api/state")).body.toString("utf8")) as {
      pilot: { simulated: unknown } | null;
    };
    expect(state.pilot?.simulated).toBe(true);
  });
});

describe("watch --pilot: #665 S5, a FIFO at a read path never blocks the reader", () => {
  it("FIFOs planted at trials/<key>/transcript.json and live-status.json are refused at once", () => {
    const dir = tempDir("myco-watch-fifo-");
    writeProgress(dir, [startLine("r1p-t1-a1"), endLine("r1p-t1-a1")]);
    mkdirSync(join(dir, "trials", "r1p-t1-a1"), { recursive: true });
    for (const path of [
      join(dir, "trials", "r1p-t1-a1", "transcript.json"),
      join(dir, LIVE_STATUS_FILE),
    ])
      expect(spawnSync("mkfifo", [path]).status).toBe(0);
    // In a child process: a reader that blocked in open() on a FIFO is killed at the timeout
    // (the test then fails on the signal) instead of hanging the test worker.
    const script = join(ROOT, "test", "watch", "poll-run-dir.ts");
    const r = spawnSync(process.execPath, ["--import", "tsx", script, dir], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(r.signal, r.stderr).toBeNull();
    expect(r.status, r.stderr).toBe(0);
    const v = JSON.parse(r.stdout) as PilotView;
    expect(v.trials).toHaveLength(1);
    expect(v.trials[0]).toMatchObject({ state: "decided", actions: null });
    expect(v.live).toBeNull();
  }, 40_000);
});
