/**
 * Track Q (#674): a proof bundle's input from an R1 pilot run directory. The fixture is a
 * SIMULATED pilot dry run (fake transport, the real gate on a sealed vault, $0, no model, no
 * VM), written by the real runner, once with and once without #518's attempt ledger. Simulated
 * rows are never evidence: these tests show plumbing only.
 */
import {
  appendFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { registerTask } from "../../src/benchmark/gated-rows.ts";
import { anchorPathFor } from "../../src/m2/attempt-ledger.ts";
import { R1AttemptSink } from "../../src/pilot/ab.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import {
  GATE_BINDING,
  gateTasksBytes,
  parseGateResultRecord,
} from "../../src/pilot/gate-result.ts";
import { loadLedger, PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import { HarnessFault, runPilot, SIMULATED_FILE } from "../../src/pilot/runner.ts";
import {
  exportProofBundle,
  ProofExportError,
  serializeProofBundle,
  verifyProofBundle,
} from "../../src/proof/bundle.ts";
import { type CliIo, hostRedaction, main } from "../../src/proof/cli.ts";
import {
  assertPilotOutside,
  PILOT_ATTEMPTS_FILE,
  PILOT_DOC_FILE,
  PILOT_EVIDENCE,
  PILOT_GATE_RESULT_FILE,
  PILOT_GATE_TASKS_FILE,
  pilotProofInput,
  writePilotBundle,
} from "../../src/proof/from-pilot.ts";
import { sha256Hex } from "../../src/proof/ledger.ts";
import { config, PUBLISHED, ROOT, SOURCES, tmp } from "../pilot/helpers.ts";

/** A small simulated run: the first `n` trials of the reviewed config. */
async function simulatedRun(opts: {
  n: number;
  sink: boolean;
  faultAt?: number;
  pick?: (taskId: string) => boolean;
  /** Run only these tasks of the plan (a chunk): the header still binds every plan task. */
  only?: string[];
}) {
  const parent = tmp("myco-proof-pilot-");
  const dir = join(parent, "run");
  mkdirSync(dir);
  const base = config();
  const clock = virtualClock();
  let calls = 0;
  const result = await runPilot({
    config: { ...base, trials: base.trials.filter(opts.pick ?? (() => true)).slice(0, opts.n) },
    published: PUBLISHED,
    outDir: dir,
    repoRoot: ROOT,
    oracleSources: SOURCES,
    driver: fakeDriver({
      beforeAgent: () => {
        if (++calls === opts.faultAt)
          throw new HarnessFault("transport-error", "fake transport dropped");
      },
    }),
    plannerModelId: PILOT_DRY_RUN_PLANNER,
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
    ...(opts.sink ? { attemptSink: new R1AttemptSink(dir) } : {}),
    ...(opts.only === undefined ? {} : { only: opts.only }),
  });
  return { dir, result };
}

/** Every attempt of the run, in ledger order. */
function attemptsOf(dir: string) {
  const state = loadLedger(join(dir, PROGRESS_FILE));
  return [...state.byTask.values()].flat();
}

/** A copy of a run directory with its external anchor beside it, as the harness lays it out. */
function copyRun(dir: string): string {
  const parent = tmp("myco-proof-pilot-copy-");
  const to = join(parent, basename(dir));
  cpSync(dir, to, { recursive: true });
  const anchor = anchorPathFor(dir);
  if (existsSync(anchor)) {
    mkdirSync(dirname(anchorPathFor(to)), { recursive: true });
    cpSync(anchor, anchorPathFor(to));
  }
  return to;
}

const codeOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof ProofExportError) return e.code;
    throw e;
  }
  return "no refusal";
};

const messageOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

type Row = Record<string, unknown>;

/** The refusal of a trial whose task the header registers but that binds no gate decision. */
const NO_DECISION =
  "PROOF_PILOT_EVIDENCE: the header registers the task with the gate but the trial binds no gate decision";

/** Rewrite the arm row on `key`'s end line of a run's progress ledger. */
function editArmRow(dir: string, key: string, edit: (row: Row) => Row): void {
  const path = join(dir, PROGRESS_FILE);
  const lines = readFileSync(path, "utf8").trim().split("\n");
  const edited = lines.map((l) => {
    const v = JSON.parse(l) as { event?: string; trialKey?: string; armRow?: Row };
    return v.event === "end" && v.trialKey === key && v.armRow
      ? JSON.stringify({ ...v, armRow: edit(v.armRow) })
      : l;
  });
  writeFileSync(path, `${edited.join("\n")}\n`);
}

/** Replace `key`'s gate-result.json with `text` and rebind the arm row to it (a consistent forgery). */
function rebindGateResult(dir: string, key: string, text: string): void {
  writeFileSync(join(dir, "trials", key, PILOT_GATE_RESULT_FILE), text);
  editArmRow(dir, key, (row) => ({ ...row, gateResultSha256: sha256Hex(text) }));
}

/** Rewrite the header line of a run's progress ledger. */
function editHeader(dir: string, edit: (header: Row) => Row): void {
  const path = join(dir, PROGRESS_FILE);
  const [header, ...rest] = readFileSync(path, "utf8").trim().split("\n");
  const h = JSON.parse(header as string) as Row;
  writeFileSync(path, `${[JSON.stringify(edit(h)), ...rest].join("\n")}\n`);
}

/** A copy of a run as a run written before #737 would read: no binding marker in its header. */
function unmarkedCopy(dir: string): string {
  const to = copyRun(dir);
  editHeader(to, ({ gateBinding: _b, gateTasks: _t, ...h }) => h);
  return to;
}

/** Rewrite the end line of `key` (outcome and arm row together). */
function editEnd(dir: string, key: string, edit: (end: Row) => Row): void {
  const path = join(dir, PROGRESS_FILE);
  const lines = readFileSync(path, "utf8").trim().split("\n");
  const edited = lines.map((l) => {
    const v = JSON.parse(l) as Row;
    return v.event === "end" && v.trialKey === key ? JSON.stringify(edit(v)) : l;
  });
  writeFileSync(path, `${edited.join("\n")}\n`);
}

/** Rewrite the start line of `key`. */
function editStart(dir: string, key: string, edit: (start: Row) => Row): void {
  const path = join(dir, PROGRESS_FILE);
  const lines = readFileSync(path, "utf8").trim().split("\n");
  const edited = lines.map((l) => {
    const v = JSON.parse(l) as Row;
    return v.event === "start" && v.trialKey === key ? JSON.stringify(edit(v)) : l;
  });
  writeFileSync(path, `${edited.join("\n")}\n`);
}

const isUnregistrable = (taskId: string): boolean => {
  const task = PUBLISHED.find((p) => p.taskId === taskId);
  return task !== undefined && !registerTask(task).ok;
};

const gateResultOf = (dir: string, key: string): Row =>
  JSON.parse(readFileSync(join(dir, "trials", key, PILOT_GATE_RESULT_FILE), "utf8")) as Row;

const exportFrom = (dir: string, key: string) =>
  exportProofBundle(pilotProofInput(dir, key).input, hostRedaction());

let plain: { dir: string; keys: string[] };
let withLedger: { dir: string; keys: string[] };
let faulted: { dir: string; faultedKey: string; ledgerDir: string };
let unreg: { dir: string; key: string };
/** #1001: one run of a registrable and an unregistrable task, both run. */
let mixed: { dir: string; regTask: string; unregTask: string; regKey: string; unregKey: string };
/** #1001: the same plan stopped after its registrable trial (the header binds both tasks). */
let stopped: { dir: string; regKey: string };

beforeAll(async () => {
  const a = await simulatedRun({ n: 3, sink: false });
  expect(a.result).toMatchObject({ status: "complete", ran: 3 });
  plain = { dir: a.dir, keys: attemptsOf(a.dir).map((r) => r.start.trialKey) };

  const b = await simulatedRun({ n: 3, sink: true });
  expect(b.result).toMatchObject({ status: "complete", ran: 3 });
  withLedger = { dir: b.dir, keys: attemptsOf(b.dir).map((r) => r.start.trialKey) };

  const c = await simulatedRun({ n: 1, sink: false, faultAt: 1 });
  const d = await simulatedRun({ n: 1, sink: true, faultAt: 1 });
  const faultedKey = attemptsOf(c.dir).find((r) => r.end?.outcome === "harness-fault")?.start
    .trialKey as string;
  faulted = { dir: c.dir, faultedKey, ledgerDir: d.dir };

  const e = await simulatedRun({ n: 1, sink: false, pick: isUnregistrable });
  expect(e.result).toMatchObject({ status: "complete", ran: 1 });
  unreg = { dir: e.dir, key: attemptsOf(e.dir)[0]?.start.trialKey as string };

  const regTask = config().trials.find((id) => !isUnregistrable(id)) as string;
  const unregTask = config().trials.find(isUnregistrable) as string;
  const pick = (id: string) => id === regTask || id === unregTask;
  const f = await simulatedRun({ n: 2, sink: false, pick });
  expect(f.result).toMatchObject({ status: "complete", ran: 2 });
  const keyOf = (dir: string, task: string) =>
    attemptsOf(dir).find((r) => r.start.taskId === task)?.start.trialKey as string;
  mixed = {
    dir: f.dir,
    regTask,
    unregTask,
    regKey: keyOf(f.dir, regTask),
    unregKey: keyOf(f.dir, unregTask),
  };
  const g = await simulatedRun({ n: 2, sink: false, pick, only: [regTask] });
  expect(g.result).toMatchObject({ ran: 1 });
  stopped = { dir: g.dir, regKey: keyOf(g.dir, regTask) };
}, 120_000);

describe("a bundle from an R1 pilot run directory (SIMULATED dry run)", () => {
  it("every decided trial exports, and verifies against its trial directory", () => {
    expect(plain.keys).toHaveLength(3);
    for (const key of plain.keys) {
      const pilot = pilotProofInput(plain.dir, key);
      const bundle = exportProofBundle(pilot.input, hostRedaction());
      const result = verifyProofBundle(serializeProofBundle(bundle), {
        evidenceDir: pilot.evidenceDir,
      });
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);
      expect(pilot.evidenceDir).toBe(join(plain.dir, "trials", key));
    }
  });

  it("projects the run from the progress ledger: run id, task, arm, simulated", () => {
    const [record] = attemptsOf(plain.dir);
    const key = record?.start.trialKey as string;
    const pilot = pilotProofInput(plain.dir, key);
    expect(pilot.input).toMatchObject({
      runId: record?.start.runId,
      taskId: record?.start.taskId,
      arm: record?.end?.armRow?.arm,
      simulated: true,
    });
    const bundle = exportFrom(plain.dir, key);
    expect(bundle.run).toMatchObject({ runId: key, taskId: record?.start.taskId, simulated: true });
    expect(bundle.run.arm).toBe("myco-gate");
  });

  it("carries the gate registry and the captured document, by digest, bound to the arm row", () => {
    const [record] = attemptsOf(plain.dir);
    const key = record?.start.trialKey as string;
    const trialDir = join(plain.dir, "trials", key);
    const bundle = exportFrom(plain.dir, key);
    const evidence = bundle.records.filter((r) => r.kind === "evidence").map((r) => r.body);
    const doc = readFileSync(join(trialDir, PILOT_DOC_FILE));
    const gate = readFileSync(join(trialDir, PILOT_GATE_TASKS_FILE));
    const result = readFileSync(join(trialDir, PILOT_GATE_RESULT_FILE));
    // #737 item 2: the registry on disk is the one the arm row bound.
    expect(record?.end?.armRow?.gateTasksSha256).toBe(sha256Hex(gate));
    expect(evidence).toEqual([
      expect.objectContaining({
        evidenceId: PILOT_EVIDENCE.gateTasks.evidenceId,
        kind: PILOT_EVIDENCE.gateTasks.evidenceKind,
        mediaType: "application/json",
        sha256: sha256Hex(gate),
        bytes: gate.byteLength,
      }),
      expect.objectContaining({
        evidenceId: PILOT_EVIDENCE.doc.evidenceId,
        kind: PILOT_EVIDENCE.doc.evidenceKind,
        mediaType: "text/csv",
        sha256: record?.end?.armRow?.persistedSha256,
        bytes: doc.byteLength,
      }),
      expect.objectContaining({
        evidenceId: PILOT_EVIDENCE.gateResult.evidenceId,
        kind: PILOT_EVIDENCE.gateResult.evidenceKind,
        mediaType: "application/json",
        sha256: record?.end?.armRow?.gateResultSha256,
        bytes: result.byteLength,
      }),
    ]);
    // The artifact itself is never inlined.
    expect(serializeProofBundle(bundle)).not.toContain(doc.toString("utf8").split("\n")[1]);
  });

  it("carries the gate's verdict record from the bound gate-result.json (#737 item 1)", () => {
    for (const key of plain.keys) {
      const pilot = pilotProofInput(plain.dir, key);
      expect(pilot.verdictCarried).toBe(true);
      const record = attemptsOf(plain.dir).find((r) => r.start.trialKey === key);
      const persisted = parseGateResultRecord(
        readFileSync(join(plain.dir, "trials", key, PILOT_GATE_RESULT_FILE), "utf8"),
      );
      const bundle = exportFrom(plain.dir, key);
      const verdicts = bundle.records.filter((r) => r.kind === "verdict");
      expect(verdicts).toHaveLength(1);
      // The verdict record is the last record before any ledger anchor, after the evidence.
      expect(bundle.records.at(-1)?.kind).toBe("verdict");
      expect(verdicts[0]?.body).toMatchObject({
        taskId: record?.start.taskId,
        runId: record?.start.runId,
        verdict: record?.end?.armRow?.gate?.verdict,
        accepted: persisted?.accepted,
        reasonCodes: persisted?.reasonCodes,
        evidence: [PILOT_EVIDENCE.gateResult.evidenceId, PILOT_EVIDENCE.doc.evidenceId],
        ...(persisted?.oracle === undefined ? {} : { oracle: persisted.oracle }),
      });
    }
  });

  it("a row written before #737 (no digests, no gate result) still exports, with no verdict", () => {
    const dir = copyRun(plain.dir);
    const key = plain.keys[0] as string;
    // A run written before #737 has no binding marker in its header either.
    editHeader(dir, ({ gateBinding: _b, ...h }) => h);
    editArmRow(dir, key, (row) => {
      const { gateTasksSha256: _t, gateResultSha256: _r, ...rest } = row;
      return rest;
    });
    rmSync(join(dir, "trials", key, PILOT_GATE_RESULT_FILE));
    const pilot = pilotProofInput(dir, key);
    expect(pilot.verdictCarried).toBe(false);
    expect(pilot.input.steps.some((s) => s.kind === "verdict")).toBe(false);
    const bundle = exportProofBundle(pilot.input, hostRedaction());
    expect(
      verifyProofBundle(serializeProofBundle(bundle), { evidenceDir: pilot.evidenceDir }).ok,
    ).toBe(true);
  });

  it("a pilot run with no #518 ledger carries none", () => {
    expect(existsSync(join(plain.dir, PILOT_ATTEMPTS_FILE))).toBe(false);
    expect(exportFrom(plain.dir, plain.keys[0] as string).ledger).toBeNull();
  });

  it("an arm directory with #518's ledger is anchored, with the head from the external anchor", () => {
    const anchorLines = readFileSync(anchorPathFor(withLedger.dir), "utf8").trim().split("\n");
    const last = JSON.parse(anchorLines.at(-1) as string) as { headSha256: string };
    for (const key of withLedger.keys) {
      const bundle = exportFrom(withLedger.dir, key);
      const anchor = bundle.records.at(-1);
      expect(anchor?.kind).toBe("ledger-anchor");
      expect(anchor?.body).toMatchObject({ trialKey: key, ledgerHeadSha256: last.headSha256 });
      const result = verifyProofBundle(serializeProofBundle(bundle), {
        evidenceDir: join(withLedger.dir, "trials", key),
        expectLedgerHead: last.headSha256,
      });
      expect(result.errors).toEqual([]);
    }
  });

  it("a harness-faulted trial of a pre-#737 run exports its registry only (no document, no gate decision)", () => {
    // Round-3 D1: in a run that binds the gate (marker in the header), a harness-faulted trial
    // of a registrable task binds no gate decision and never exports (see the D1 describe).
    const dir = unmarkedCopy(faulted.dir);
    const pilot = pilotProofInput(dir, faulted.faultedKey);
    expect(pilot.input.steps.map((s) => (s.kind === "evidence" ? s.evidenceId : s.kind))).toEqual([
      PILOT_EVIDENCE.gateTasks.evidenceId,
    ]);
    expect(pilot.verdictCarried).toBe(false);
    const bundle = exportProofBundle(pilot.input, hostRedaction());
    expect(
      verifyProofBundle(serializeProofBundle(bundle), { evidenceDir: pilot.evidenceDir }).ok,
    ).toBe(true);
  });

  it("a faulted trial #518 cannot name has no end in #518's ledger, so its export is refused", () => {
    const key = attemptsOf(faulted.ledgerDir).find((r) => r.end?.outcome === "harness-fault")?.start
      .trialKey as string;
    // On a pre-#737 copy, so #518's own refusal is the one shown (a marked run refuses the
    // harness-faulted trial earlier, round-3 D1).
    expect(codeOf(() => exportFrom(unmarkedCopy(faulted.ledgerDir), key))).toBe(
      "PROOF_LEDGER_ANCHOR",
    );
    expect(codeOf(() => exportFrom(faulted.ledgerDir, key))).toBe("PROOF_PILOT_EVIDENCE");
  });
});

describe("refusals (codes and structural messages only)", () => {
  const key = () => plain.keys[0] as string;
  const docOf = (dir: string) => join(dir, "trials", key(), PILOT_DOC_FILE);

  it("a document on disk that is not the one the arm row recorded", () => {
    const dir = copyRun(plain.dir);
    appendFileSync(docOf(dir), "x\n");
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_EVIDENCE");
  });

  it("a recorded document missing from disk", () => {
    const dir = copyRun(plain.dir);
    rmSync(docOf(dir));
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_EVIDENCE");
  });

  it("a document on disk when the arm row recorded none", () => {
    const dir = copyRun(faulted.dir);
    writeFileSync(join(dir, "trials", faulted.faultedKey, PILOT_DOC_FILE), "a,b\n");
    expect(codeOf(() => pilotProofInput(dir, faulted.faultedKey))).toBe("PROOF_PILOT_EVIDENCE");
  });

  it("a symlinked document, even one pointing at the right bytes, and a dangling one", () => {
    const dir = copyRun(plain.dir);
    const real = join(tmp(), "doc.csv");
    cpSync(docOf(dir), real);
    rmSync(docOf(dir));
    symlinkSync(real, docOf(dir));
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_EVIDENCE");
    rmSync(real);
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_EVIDENCE");
  });

  it("a dangling symlink in place of the gate registry is refused, not read as absent", () => {
    const dir = copyRun(plain.dir);
    const gate = join(dir, "trials", key(), PILOT_GATE_TASKS_FILE);
    rmSync(gate);
    symlinkSync(join(tmp(), "gone.json"), gate);
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_EVIDENCE");
  });

  it("a trial key that appears twice in the progress ledger", () => {
    const dir = copyRun(plain.dir);
    const path = join(dir, PROGRESS_FILE);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    const mine = lines.filter((l) => (JSON.parse(l) as { trialKey?: string }).trialKey === key());
    writeFileSync(path, `${[...lines, ...mine].join("\n")}\n`);
    // The runner's own loader refuses a duplicate start first (`findAttempt`'s count check is a
    // second, defensive line behind it).
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_PROGRESS");
  });

  it("a trial key that is not a closed id is never joined into a path", () => {
    for (const bad of ["../run", "a/b", "..", "", "x y", "C:run"])
      expect(
        codeOf(() => pilotProofInput(plain.dir, bad)),
        bad,
      ).toBe("PROOF_PILOT_TRIAL");
  });

  it("a ledger whose trial key climbs out of trials/ is refused before any file is read", () => {
    // The ledger names `../outside` and a directory with valid evidence waits there: without the
    // closed-id check the export would read it and succeed.
    const dir = copyRun(plain.dir);
    const bad = "../outside";
    const path = join(dir, PROGRESS_FILE);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    const edited = lines.map((l) => {
      const v = JSON.parse(l) as {
        event?: string;
        trialKey?: string;
        runId?: string;
        armRow?: object | null;
      };
      if (v.trialKey !== key()) return l;
      return JSON.stringify({
        ...v,
        trialKey: bad,
        ...(v.event === "start" ? { runId: "outside" } : {}),
        ...(v.armRow ? { armRow: { ...v.armRow, trialKey: bad } } : {}),
      });
    });
    writeFileSync(path, `${edited.join("\n")}\n`);
    cpSync(join(dir, "trials", key()), join(dir, "outside"), { recursive: true });
    expect(codeOf(() => pilotProofInput(dir, bad))).toBe("PROOF_PILOT_TRIAL");
  });

  it("a trial key the progress ledger does not have (the message never quotes the key)", () => {
    expect(codeOf(() => pilotProofInput(plain.dir, "no-such-trial"))).toBe("PROOF_PILOT_TRIAL");
    const message = messageOf(() => pilotProofInput(plain.dir, "no-such-trial"));
    expect(message).toContain("0 times");
    expect(message).not.toContain("no-such-trial");
  });

  it("an empty progress ledger (no header) is refused as a progress ledger fault", () => {
    const dir = copyRun(plain.dir);
    writeFileSync(join(dir, PROGRESS_FILE), "");
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_PROGRESS");
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(
      "PROOF_PILOT_PROGRESS: the progress ledger has no header",
    );
  });

  it("a directory with no progress ledger, or one that does not load", () => {
    const empty = tmp();
    expect(codeOf(() => pilotProofInput(empty, key()))).toBe("PROOF_PILOT_PROGRESS");
    const dir = copyRun(plain.dir);
    writeFileSync(join(dir, PROGRESS_FILE), "not json\n{}\n");
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_PROGRESS");
    expect(messageOf(() => pilotProofInput(dir, key()))).not.toContain(dir);
  });

  it("an open attempt (a start with no end)", () => {
    const dir = copyRun(plain.dir);
    const path = join(dir, PROGRESS_FILE);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    const kept = lines.filter((l) => {
      const v = JSON.parse(l) as { event?: string; trialKey?: string };
      return !(v.event === "end" && v.trialKey === key());
    });
    writeFileSync(path, `${kept.join("\n")}\n`);
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_OPEN");
  });

  it("an end whose arm row is null (a crash closure)", () => {
    const dir = copyRun(plain.dir);
    const path = join(dir, PROGRESS_FILE);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    const edited = lines.map((l) => {
      const v = JSON.parse(l) as { event?: string; trialKey?: string };
      // The end the runner appends on resume for an attempt it crashed in.
      return v.event === "end" && v.trialKey === key()
        ? JSON.stringify({
            ...v,
            outcome: "harness-fault",
            harnessClass: "crash",
            recovered: true,
            armRow: null,
            cost: null,
          })
        : l;
    });
    writeFileSync(path, `${edited.join("\n")}\n`);
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_OPEN");
  });

  it("an arm row of another trial, or of another task", () => {
    for (const field of ["trialKey", "taskId"] as const) {
      const dir = copyRun(plain.dir);
      const path = join(dir, PROGRESS_FILE);
      const lines = readFileSync(path, "utf8").trim().split("\n");
      const edited = lines.map((l) => {
        const v = JSON.parse(l) as { event?: string; trialKey?: string; armRow?: object };
        return v.event === "end" && v.trialKey === key()
          ? JSON.stringify({ ...v, armRow: { ...v.armRow, [field]: "other-value" } })
          : l;
      });
      writeFileSync(path, `${edited.join("\n")}\n`);
      expect(
        codeOf(() => pilotProofInput(dir, key())),
        field,
      ).toBe("PROOF_PILOT_MISMATCH");
    }
  });

  it("a trial directory with no evidence at all", () => {
    const dir = copyRun(faulted.dir);
    rmSync(join(dir, "trials", faulted.faultedKey, PILOT_GATE_TASKS_FILE));
    expect(codeOf(() => pilotProofInput(dir, faulted.faultedKey))).toBe("PROOF_PILOT_EVIDENCE");
  });

  it("#518's ledger without its external anchor", () => {
    const dir = copyRun(withLedger.dir);
    rmSync(anchorPathFor(dir));
    expect(codeOf(() => pilotProofInput(dir, withLedger.keys[0] as string))).toBe(
      "PROOF_LEDGER_ANCHOR",
    );
  });

  it("#518's ledger rewritten consistently but not re-anchored", () => {
    // Drop the last attempt (its start and end): the chain still verifies, the anchor does not.
    const dir = copyRun(withLedger.dir);
    const path = join(dir, PILOT_ATTEMPTS_FILE);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    writeFileSync(path, `${lines.slice(0, -2).join("\n")}\n`);
    expect(codeOf(() => pilotProofInput(dir, withLedger.keys[0] as string))).toBe(
      "PROOF_LEDGER_ANCHOR",
    );
    // Only #518's issue count is passed on: no key, path, head digest or anchor line.
    const message = messageOf(() => pilotProofInput(dir, withLedger.keys[0] as string));
    expect(message).toMatch(
      /^PROOF_LEDGER_ANCHOR: the attempt ledger disagrees with its external anchor \(\d+ issues\)$/,
    );
  });

  it("#518's ledger with an edited event", () => {
    const dir = copyRun(withLedger.dir);
    const path = join(dir, PILOT_ATTEMPTS_FILE);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    const first = JSON.parse(lines[0] as string) as Record<string, unknown>;
    lines[0] = JSON.stringify({ ...first, taskId: "fc-v1-999" });
    writeFileSync(path, `${lines.join("\n")}\n`);
    expect(codeOf(() => pilotProofInput(dir, withLedger.keys[0] as string))).toBe(
      "PROOF_LEDGER_CHAIN",
    );
    // The chain message is narrowed (#518's check, issue count): never a ledger line or value.
    const message = messageOf(() => pilotProofInput(dir, withLedger.keys[0] as string));
    expect(message).toContain("1 issue(s)");
    for (const leak of ["fc-v1-999", withLedger.keys[0] as string, dir, "{", "sha256"])
      expect(message, leak).not.toContain(leak);
  });

  it("a torn ledger or anchor line", () => {
    for (const which of ["ledger", "anchor"] as const) {
      const dir = copyRun(withLedger.dir);
      appendFileSync(
        which === "ledger" ? join(dir, PILOT_ATTEMPTS_FILE) : anchorPathFor(dir),
        "{torn",
      );
      expect(
        codeOf(() => pilotProofInput(dir, withLedger.keys[0] as string)),
        which,
      ).toBe(which === "ledger" ? "PROOF_LEDGER_CHAIN" : "PROOF_LEDGER_ANCHOR");
    }
  });

  it("no refusal message quotes the run directory", () => {
    const dir = copyRun(plain.dir);
    rmSync(docOf(dir));
    expect(messageOf(() => pilotProofInput(dir, key()))).not.toContain(dir);
    expect(messageOf(() => pilotProofInput(dir, key()))).not.toContain(key());
  });
});

describe("the gate registry and the gate result are bound to the arm row (#737 items 1-2)", () => {
  const key = () => plain.keys[0] as string;
  const fileOf = (dir: string, name: string) => join(dir, "trials", key(), name);

  it("a gate registry replaced after the run is refused", () => {
    const dir = copyRun(plain.dir);
    appendFileSync(fileOf(dir, PILOT_GATE_TASKS_FILE), " ");
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_EVIDENCE");
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(
      "PROOF_PILOT_EVIDENCE: the gate registry on disk is not the one the arm row bound",
    );
  });

  it("a bound gate registry missing from disk is refused", () => {
    const dir = copyRun(plain.dir);
    rmSync(fileOf(dir, PILOT_GATE_TASKS_FILE));
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(
      "PROOF_PILOT_EVIDENCE: the arm row bound a gate registry that is not on disk",
    );
  });

  it("a gate result changed after the run is refused", () => {
    const dir = copyRun(plain.dir);
    appendFileSync(fileOf(dir, PILOT_GATE_RESULT_FILE), " ");
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(
      "PROOF_PILOT_EVIDENCE: the gate result on disk is not the one the arm row bound",
    );
  });

  it("a bound gate result missing from disk is refused, never exported without its verdict", () => {
    const dir = copyRun(plain.dir);
    rmSync(fileOf(dir, PILOT_GATE_RESULT_FILE));
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(
      "PROOF_PILOT_EVIDENCE: the arm row bound a gate result that is not on disk",
    );
  });

  it("a gate result on disk that the arm row does not bind is refused", () => {
    // Pre-#737 copy: a marked run refuses this trial before the result is read (round-3 D1).
    const dir = unmarkedCopy(faulted.dir);
    const record = gateResultOf(plain.dir, key());
    writeFileSync(
      join(dir, "trials", faulted.faultedKey, PILOT_GATE_RESULT_FILE),
      JSON.stringify(record),
    );
    expect(messageOf(() => pilotProofInput(dir, faulted.faultedKey))).toBe(
      "PROOF_PILOT_EVIDENCE: a gate result is on disk but the arm row bound none",
    );
  });

  it("a symlinked gate result, even one to the right bytes, and a dangling one", () => {
    const dir = copyRun(plain.dir);
    const path = fileOf(dir, PILOT_GATE_RESULT_FILE);
    const real = join(tmp(), PILOT_GATE_RESULT_FILE);
    cpSync(path, real);
    rmSync(path);
    symlinkSync(real, path);
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_EVIDENCE");
    rmSync(real);
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_EVIDENCE");
  });

  it("a consistently rebound result that is not the closed codes-only shape", () => {
    const record = gateResultOf(plain.dir, key());
    for (const [name, text] of [
      ["free text", JSON.stringify({ ...record, reasons: ["looks fine"] })],
      ["a non-code reason", JSON.stringify({ ...record, reasonCodes: ["LOOKS_FINE"] })],
      ["not JSON", "{torn"],
    ] as const) {
      const dir = copyRun(plain.dir);
      rebindGateResult(dir, key(), text);
      expect(
        codeOf(() => pilotProofInput(dir, key())),
        name,
      ).toBe("PROOF_PILOT_VERDICT");
    }
  });

  it("a rebound result for another task or run", () => {
    const record = gateResultOf(plain.dir, key());
    for (const field of ["taskId", "runId"] as const) {
      const dir = copyRun(plain.dir);
      rebindGateResult(dir, key(), JSON.stringify({ ...record, [field]: "other-trial" }));
      expect(
        messageOf(() => pilotProofInput(dir, key())),
        field,
      ).toBe("PROOF_PILOT_VERDICT: the gate result is for another task or run");
    }
  });

  it("a rebound result whose verdict differs from the arm row's gate verdict", () => {
    const record = gateResultOf(plain.dir, key());
    expect(record.verdict).toBe("verified");
    const dir = copyRun(plain.dir);
    const flipped = {
      ...record,
      verdict: "refuted",
      accepted: false,
      reasonCodes: ["ORACLE_FAIL"],
    };
    rebindGateResult(dir, key(), JSON.stringify(flipped));
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(
      "PROOF_PILOT_VERDICT: the gate result disagrees with the arm row's gate verdict",
    );
    // And an arm row that says the gate was never called carries no verdict either, even when
    // its verdict matches the result's (round-1 N1: only the `called` clause refuses this). On a
    // pre-#737 copy: a marked run refuses this row from its header already (round-3 D1).
    const dir2 = unmarkedCopy(plain.dir);
    editArmRow(dir2, key(), (row) => ({ ...row, gate: { called: false, verdict: "verified" } }));
    expect(messageOf(() => pilotProofInput(dir2, key()))).toBe(
      "PROOF_PILOT_VERDICT: the gate result disagrees with the arm row's gate verdict",
    );
  });

  it("a rebound verified result with a code the gate never writes beside verified (round-1 F2)", () => {
    const record = gateResultOf(plain.dir, key());
    expect(record.verdict).toBe("verified");
    const codes = record.reasonCodes as string[];
    for (const extra of ["STATE_MISSING", "ORACLE_FAIL"]) {
      const dir = copyRun(plain.dir);
      rebindGateResult(dir, key(), JSON.stringify({ ...record, reasonCodes: [...codes, extra] }));
      expect(
        messageOf(() => pilotProofInput(dir, key())),
        extra,
      ).toBe("PROOF_PILOT_VERDICT: the gate result is not the closed codes-only shape");
    }
  });

  it("a rebound verified result that cites no captured document (round-1 F3)", () => {
    const record = gateResultOf(plain.dir, key());
    expect(record.verdict).toBe("verified");
    const refs = record.evidenceRefs as Row[];
    for (const [name, evidenceRefs] of [
      ["no refs", []],
      ["the sealed fixture only", refs.filter((r) => r.kind !== "persisted-state")],
    ] as const) {
      const dir = copyRun(plain.dir);
      rebindGateResult(dir, key(), JSON.stringify({ ...record, evidenceRefs }));
      expect(
        messageOf(() => pilotProofInput(dir, key())),
        name,
      ).toBe("PROOF_PILOT_VERDICT: a verified gate result cites no captured document");
    }
  });
});

describe("a post-#737 row stripped of its digests is refused (round-1 F1)", () => {
  const key = () => plain.keys[0] as string;
  const fileOf = (dir: string, name: string) => join(dir, "trials", key(), name);

  it("the run's header carries the binding marker", () => {
    const header = loadLedger(join(plain.dir, PROGRESS_FILE)).header;
    expect(header?.gateBinding).toBe(GATE_BINDING);
  });

  it("a row without gateTasksSha256, with the registry edited", () => {
    const dir = copyRun(plain.dir);
    editArmRow(dir, key(), ({ gateTasksSha256: _t, ...row }) => row);
    appendFileSync(fileOf(dir, PILOT_GATE_TASKS_FILE), " ");
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(
      "PROOF_PILOT_EVIDENCE: the run binds the gate registry but the arm row bound none",
    );
  });

  it("a decided row without gateResultSha256, with the result removed", () => {
    const dir = copyRun(plain.dir);
    editArmRow(dir, key(), ({ gateResultSha256: _r, ...row }) => row);
    rmSync(fileOf(dir, PILOT_GATE_RESULT_FILE));
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(NO_DECISION);
  });

  it("a harness-faulted trial of a registrable task binds no gate decision, so it never exports", () => {
    expect(loadLedger(join(faulted.dir, PROGRESS_FILE)).header?.gateBinding).toBe(GATE_BINDING);
    expect(messageOf(() => pilotProofInput(faulted.dir, faulted.faultedKey))).toBe(NO_DECISION);
  });

  it("a header that names another gate binding is refused (fail closed)", () => {
    for (const gateBinding of ["myco.pilot.gate-binding/2", true, null]) {
      const dir = copyRun(plain.dir);
      editHeader(dir, (h) => ({ ...h, gateBinding }));
      expect(
        messageOf(() => pilotProofInput(dir, key())),
        String(gateBinding),
      ).toBe("PROOF_PILOT_PROGRESS: the progress header names an unknown gate binding");
    }
  });
});

describe("what a row must bind comes from the header, never from the row (round-2 D1)", () => {
  const key = () => plain.keys[0] as string;
  const fileOf = (dir: string, name: string) => join(dir, "trials", key(), name);

  /** The verifier's attack: the header kept, the row's result binding and file dropped. */
  const downgraded = (gate: unknown, drop = false) => {
    const dir = copyRun(plain.dir);
    editArmRow(dir, key(), ({ gateResultSha256: _r, gate: _g, ...row }) =>
      drop ? row : { ...row, gate },
    );
    rmSync(fileOf(dir, PILOT_GATE_RESULT_FILE));
    return dir;
  };

  it("the header binds every task of the plan: its registry digest and whether it registers", () => {
    const header = loadLedger(join(plain.dir, PROGRESS_FILE)).header;
    const rows = attemptsOf(plain.dir).map((r) => r.end?.armRow);
    for (const row of rows)
      expect(header?.gateTasks?.[row?.taskId as string]).toEqual({
        sha256: row?.gateTasksSha256,
        registrable: true,
      });
    const unregHeader = loadLedger(join(unreg.dir, PROGRESS_FILE)).header;
    const unregTask = attemptsOf(unreg.dir)[0]?.start.taskId as string;
    expect(unregHeader?.gateTasks?.[unregTask]?.registrable).toBe(false);
  });

  it("P1: the gate rewritten to a schema-valid 'not called' is refused", () => {
    const dir = downgraded({ called: false, verdict: null });
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(NO_DECISION);
  });

  it("P1 with unregistrable claimed on a task the header registers is refused", () => {
    const dir = downgraded({ called: false, verdict: null, unregistrable: true });
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(NO_DECISION);
  });

  it("P2, P3b, P3c: a gate that is not the schema's shape is refused, never read as not called", () => {
    for (const [name, gate, drop] of [
      ["P2 called as a string", { called: "true", verdict: "verified" }, false],
      ["P3b called as a number", { called: 1, verdict: "verified" }, false],
      ["an unknown verdict", { called: true, verdict: "passed" }, false],
      ["P3c gate key removed", undefined, true],
    ] as const) {
      const dir = downgraded(gate, drop);
      expect(
        messageOf(() => pilotProofInput(dir, key())),
        name,
      ).toBe("PROOF_PILOT_EVIDENCE: the arm row is not schema-valid");
    }
  });

  it("P3: a null gate is refused", () => {
    const dir = downgraded(null);
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(NO_DECISION);
  });

  it("a decided trial rewritten as a harness fault (end and row together) is refused", () => {
    const dir = copyRun(plain.dir);
    editEnd(dir, key(), (end) => {
      const { gateResultSha256: _r, ...row } = end.armRow as Row;
      return {
        ...end,
        outcome: "harness-fault",
        harnessClass: "transport-error",
        armRow: {
          ...row,
          claim: "no-claim",
          gate: { called: false, verdict: null },
          accepted: false,
          persistedSha256: null,
          cause: { kind: "harness", detail: "harness fault: transport-error" },
        },
      };
    });
    rmSync(fileOf(dir, PILOT_GATE_RESULT_FILE));
    rmSync(fileOf(dir, PILOT_DOC_FILE));
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(NO_DECISION);
  });

  it("each clause of 'a registrable task binds a gate decision' refuses on its own", () => {
    // The end alone says harness fault; the row and its bound result are untouched.
    const dir = copyRun(plain.dir);
    editEnd(dir, key(), (end) => ({
      ...end,
      outcome: "harness-fault",
      harnessClass: "transport-error",
    }));
    expect(
      messageOf(() => pilotProofInput(dir, key())),
      "outcome",
    ).toBe(NO_DECISION);
    // The row says not called, but still binds the result (the result file kept).
    const dir2 = copyRun(plain.dir);
    editArmRow(dir2, key(), (row) => ({ ...row, gate: { called: false, verdict: "verified" } }));
    expect(
      messageOf(() => pilotProofInput(dir2, key())),
      "called",
    ).toBe(NO_DECISION);
  });

  it("a registry swapped on disk and rebound on the row is refused by the header's digest", () => {
    const dir = copyRun(plain.dir);
    appendFileSync(fileOf(dir, PILOT_GATE_TASKS_FILE), " ");
    const swapped = readFileSync(fileOf(dir, PILOT_GATE_TASKS_FILE));
    editArmRow(dir, key(), (row) => ({ ...row, gateTasksSha256: sha256Hex(swapped) }));
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(
      "PROOF_PILOT_EVIDENCE: the arm row's gate registry is not the one the header bound",
    );
  });

  it("a marked header with no well-formed entry for the task is refused (fail closed)", () => {
    const task = attemptsOf(plain.dir)[0]?.start.taskId as string;
    const entry = loadLedger(join(plain.dir, PROGRESS_FILE)).header?.gateTasks?.[task];
    for (const [name, gateTasks] of [
      ["no gateTasks", undefined],
      ["not an object", "x"],
      ["no entry for the task", {}],
      ["registrable not boolean", { [task]: { ...entry, registrable: "true" } }],
      ["digest not hex", { [task]: { ...entry, sha256: "zz" } }],
      ["an extra key", { [task]: { ...entry, extra: 1 } }],
    ] as const) {
      const dir = copyRun(plain.dir);
      editHeader(dir, ({ gateTasks: _t, ...h }) =>
        gateTasks === undefined ? h : { ...h, gateTasks },
      );
      expect(
        messageOf(() => pilotProofInput(dir, key())),
        name,
      ).toBe("PROOF_PILOT_PROGRESS: the progress header binds no gate registry for the task");
    }
  });

  it("an unregistrable task the header says so exports with no verdict, and verifies", () => {
    const pilot = pilotProofInput(unreg.dir, unreg.key);
    expect(pilot.verdictCarried).toBe(false);
    const bundle = exportProofBundle(pilot.input, hostRedaction());
    expect(
      verifyProofBundle(serializeProofBundle(bundle), { evidenceDir: pilot.evidenceDir }).ok,
    ).toBe(true);
  });

  it("an unregistrable task's row that disagrees with the header is refused", () => {
    for (const [name, gate] of [
      ["called", { called: true, verdict: "refuted" }],
      ["called, still unregistrable", { called: true, verdict: null, unregistrable: true }],
      ["unregistrable dropped", { called: false, verdict: null }],
      ["null gate", null],
    ] as const) {
      const dir = copyRun(unreg.dir);
      editArmRow(dir, unreg.key, (row) => ({ ...row, gate }));
      expect(
        messageOf(() => pilotProofInput(dir, unreg.key)),
        name,
      ).toBe("PROOF_PILOT_EVIDENCE: the header has the task unregistrable but the row disagrees");
    }
    const dir = copyRun(unreg.dir);
    editArmRow(dir, unreg.key, (row) => ({ ...row, gateResultSha256: "0".repeat(64) }));
    expect(messageOf(() => pilotProofInput(dir, unreg.key))).toBe(
      "PROOF_PILOT_EVIDENCE: the header has the task unregistrable but the row disagrees",
    );
  });
});

describe("the trial's task comes from its trial key and the header, never from its lines (#1001)", () => {
  /** The refusal of a trial whose start line names another task, attempt or run id than its key. */
  const RETARGETED =
    "PROOF_PILOT_MISMATCH: the trial's task, attempt or run id is not its trial key's";
  const NOT_RUNNER_KEY =
    "PROOF_PILOT_MISMATCH: the trial key is not one the runner writes under the header";
  const NOT_THIS_TRIAL = "PROOF_PILOT_MISMATCH: the arm row is not this trial's";

  const headerTasks = (dir: string) =>
    loadLedger(join(dir, PROGRESS_FILE)).header?.gateTasks as Record<string, { sha256: string }>;

  /** Set `key`'s task id on its start line and arm row (each optional), nothing else. */
  const setTask = (dir: string, key: string, to: string, where: "start" | "row" | "both") => {
    if (where !== "row") editStart(dir, key, (s) => ({ ...s, taskId: to }));
    if (where !== "start") editArmRow(dir, key, (row) => ({ ...row, taskId: to }));
  };

  /**
   * The round-3 verifier's V3 edit of one trial, header untouched: its start line and arm row
   * moved onto task `to`, its gate rewritten as unregistrable, its registry rebound to `to`'s
   * (the bytes and the header's digest), its gate result unbound and deleted.
   */
  const retarget = (dir: string, key: string, to: string, digestOf: string = to) => {
    const digest = headerTasks(dir)[digestOf]?.sha256;
    setTask(dir, key, to, "both");
    editArmRow(dir, key, ({ gateResultSha256: _r, ...row }) => ({
      ...row,
      gate: { called: false, verdict: null, unregistrable: true },
      gateTasksSha256: digest,
    }));
    const task = PUBLISHED.find((t) => t.taskId === digestOf) as (typeof PUBLISHED)[number];
    writeFileSync(join(dir, "trials", key, PILOT_GATE_TASKS_FILE), gateTasksBytes(task));
    rmSync(join(dir, "trials", key, PILOT_GATE_RESULT_FILE), { force: true });
  };

  /** Move trial `from` to key `to`: its start, end and arm row keys, its run id, its directory. */
  const renameTrial = (dir: string, from: string, to: string) => {
    editStart(dir, from, (s) => ({ ...s, trialKey: to, runId: to }));
    editEnd(dir, from, (e) => ({
      ...e,
      trialKey: to,
      armRow: { ...(e.armRow as Row), trialKey: to },
    }));
    renameSync(join(dir, "trials", from), join(dir, "trials", to));
  };

  it("before any edit: the registrable trial carries its verdict, the unregistrable one none", () => {
    expect(isUnregistrable(mixed.regTask)).toBe(false);
    expect(isUnregistrable(mixed.unregTask)).toBe(true);
    expect(pilotProofInput(mixed.dir, mixed.regKey).verdictCarried).toBe(true);
    expect(pilotProofInput(mixed.dir, mixed.unregKey).verdictCarried).toBe(false);
    expect(pilotProofInput(stopped.dir, stopped.regKey).verdictCarried).toBe(true);
    expect(attemptsOf(stopped.dir)).toHaveLength(1);
    expect(Object.keys(headerTasks(stopped.dir)).sort()).toEqual(
      [mixed.regTask, mixed.unregTask].sort(),
    );
  });

  it("V3: a complete run, the decided trial retargeted onto an unregistrable task and the other swapped back", () => {
    const dir = copyRun(mixed.dir);
    retarget(dir, mixed.regKey, mixed.unregTask);
    setTask(dir, mixed.unregKey, mixed.regTask, "both");
    // The loader still accepts the run: the attack is the reader's to refuse.
    expect(attemptsOf(dir)).toHaveLength(2);
    expect(messageOf(() => pilotProofInput(dir, mixed.regKey))).toBe(RETARGETED);
    expect(messageOf(() => pilotProofInput(dir, mixed.unregKey))).toBe(RETARGETED);
  });

  it("V3b: a stopped run, only the decided trial's own start and end lines and files edited", () => {
    const dir = copyRun(stopped.dir);
    retarget(dir, stopped.regKey, mixed.unregTask);
    expect(attemptsOf(dir)).toHaveLength(1);
    expect(messageOf(() => pilotProofInput(dir, stopped.regKey))).toBe(RETARGETED);
  });

  it("every same-row variant of the retarget is refused", () => {
    // On the stopped run, so the loader's per-task attempt numbering holds after each edit.
    const key = stopped.regKey;
    for (const [name, edit, expected] of [
      [
        "start task id alone",
        (d: string) => setTask(d, key, mixed.unregTask, "start"),
        NOT_THIS_TRIAL,
      ],
      [
        "arm row task id alone",
        (d: string) => setTask(d, key, mixed.unregTask, "row"),
        NOT_THIS_TRIAL,
      ],
      [
        "both task ids, the gate decision kept",
        (d: string) => setTask(d, key, mixed.unregTask, "both"),
        RETARGETED,
      ],
      [
        "both task ids, downgraded, the registry digest kept as the key's task's",
        (d: string) => retarget(d, key, mixed.unregTask, mixed.regTask),
        RETARGETED,
      ],
      [
        "the downgrade with the start's task id kept (row alone retargeted)",
        (d: string) => {
          retarget(d, key, mixed.unregTask);
          setTask(d, key, mixed.regTask, "start");
        },
        NOT_THIS_TRIAL,
      ],
      [
        "the start's run id alone, set to the other task's key",
        (d: string) => editStart(d, key, (s) => ({ ...s, runId: mixed.unregKey })),
        RETARGETED,
      ],
    ] as const) {
      const dir = copyRun(stopped.dir);
      edit(dir);
      expect(attemptsOf(dir), name).toHaveLength(1);
      expect(
        messageOf(() => pilotProofInput(dir, key)),
        name,
      ).toBe(expected);
    }
    // The other direction: an unregistrable trial moved onto a task the gate registers.
    const dir = copyRun(unreg.dir);
    setTask(dir, unreg.key, mixed.regTask, "both");
    expect(messageOf(() => pilotProofInput(dir, unreg.key))).toBe(RETARGETED);
  });

  it("a trial key the runner does not write under the header's prefix is refused", () => {
    // Renamed to attempt 2 while its start line says attempt 1 (run id renamed too).
    const a2 = mixed.regKey.replace(/-a1$/, "-a2");
    const dir = copyRun(mixed.dir);
    renameTrial(dir, mixed.regKey, a2);
    expect(
      messageOf(() => pilotProofInput(dir, a2)),
      "attempt",
    ).toBe(RETARGETED);
    // Renamed under another prefix.
    const other = `zz-${mixed.regTask}-a1`;
    const dir2 = copyRun(mixed.dir);
    renameTrial(dir2, mixed.regKey, other);
    expect(
      messageOf(() => pilotProofInput(dir2, other)),
      "prefix",
    ).toBe(NOT_RUNNER_KEY);
  });

  it("a marked header with no well-formed trial-key prefix, or another prefix, is refused", () => {
    for (const [name, prefix] of [
      ["no prefix", undefined],
      ["not a string", 1],
      ["one the runner never accepts", "R1P"],
      ["empty", ""],
    ] as const) {
      const dir = copyRun(mixed.dir);
      editHeader(dir, ({ trialKeyPrefix: _p, ...h }) =>
        prefix === undefined ? h : { ...h, trialKeyPrefix: prefix },
      );
      expect(
        messageOf(() => pilotProofInput(dir, mixed.regKey)),
        name,
      ).toBe("PROOF_PILOT_PROGRESS: the progress header binds no trial-key prefix");
    }
    const dir = copyRun(mixed.dir);
    editHeader(dir, (h) => ({ ...h, trialKeyPrefix: "r2p" }));
    expect(messageOf(() => pilotProofInput(dir, mixed.regKey))).toBe(NOT_RUNNER_KEY);
  });

  it("a key that keeps its trial names the same task: swapping whole trials leaves it needing its decision", () => {
    // V3 with the keys and directories swapped too: the decided trial's key now holds the
    // unregistrable trial's lines and files, and the header still registers the key's task.
    const dir = copyRun(mixed.dir);
    retarget(dir, mixed.regKey, mixed.unregTask);
    setTask(dir, mixed.unregKey, mixed.regTask, "both");
    renameTrial(dir, mixed.regKey, "tmp-swap-a1");
    renameTrial(dir, mixed.unregKey, mixed.regKey);
    renameTrial(dir, "tmp-swap-a1", mixed.unregKey);
    expect(
      messageOf(() => pilotProofInput(dir, mixed.regKey)),
      "registry",
    ).toBe("PROOF_PILOT_EVIDENCE: the arm row's gate registry is not the one the header bound");
    // Its registry rebound to the key's task too (bytes and the header's digest).
    const regDigest = headerTasks(dir)[mixed.regTask]?.sha256;
    editArmRow(dir, mixed.regKey, (row) => ({ ...row, gateTasksSha256: regDigest }));
    const task = PUBLISHED.find((t) => t.taskId === mixed.regTask) as (typeof PUBLISHED)[number];
    writeFileSync(join(dir, "trials", mixed.regKey, PILOT_GATE_TASKS_FILE), gateTasksBytes(task));
    expect(
      messageOf(() => pilotProofInput(dir, mixed.regKey)),
      "decision",
    ).toBe(NO_DECISION);
  });

  it("stated limit: a trial moved under another key (its lines and directory renamed) no longer has its own", () => {
    // V3b moved under the unregistrable task's key: the decided trial's key is gone from the
    // ledger, so it never exports without its decision. What now sits under the other key is a
    // consistent rewrite of the progress ledger and the trial files, which this reader does not
    // detect (docs/architecture/replayable-proof.md, "Limit (stated)").
    const unregKey = mixed.unregKey;
    const dir = copyRun(stopped.dir);
    retarget(dir, stopped.regKey, mixed.unregTask);
    renameTrial(dir, stopped.regKey, unregKey);
    expect(codeOf(() => pilotProofInput(dir, stopped.regKey))).toBe("PROOF_PILOT_TRIAL");
    expect(pilotProofInput(dir, unregKey).verdictCarried).toBe(false);
  });
});

describe("the gate result is bound to the captured document and the evidence directory (#737 item 1)", () => {
  const key = () => plain.keys[0] as string;
  const fileOf = (dir: string, name: string) => join(dir, "trials", key(), name);

  it("a rebound result whose persisted-state ref is not the captured document", () => {
    const record = gateResultOf(plain.dir, key());
    const refs = record.evidenceRefs as Row[];
    expect(refs.some((r) => r.kind === "persisted-state")).toBe(true);
    const dir = copyRun(plain.dir);
    const forged = {
      ...record,
      evidenceRefs: refs.map((r) =>
        r.kind === "persisted-state" ? { ...r, sha256: "0".repeat(64) } : r,
      ),
    };
    rebindGateResult(dir, key(), JSON.stringify(forged));
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(
      "PROOF_PILOT_VERDICT: the gate result's document is not the one the arm row recorded",
    );
  });

  it("a rebound result that cites the document twice, once with another digest (round-2 N7)", () => {
    const record = gateResultOf(plain.dir, key());
    const refs = record.evidenceRefs as Row[];
    const doc = refs.find((r) => r.kind === "persisted-state") as Row;
    const dir = copyRun(plain.dir);
    rebindGateResult(
      dir,
      key(),
      JSON.stringify({ ...record, evidenceRefs: [...refs, { ...doc, sha256: "0".repeat(64) }] }),
    );
    expect(messageOf(() => pilotProofInput(dir, key()))).toBe(
      "PROOF_PILOT_VERDICT: the gate result's document is not the one the arm row recorded",
    );
  });

  it("a rebound result whose oracle is not the bound registry's (round-2 N5)", () => {
    const record = gateResultOf(plain.dir, key());
    const oracle = record.oracle as Row;
    for (const [name, forged] of [
      ["spec digest", { ...oracle, specSha256: "0".repeat(64) }],
      ["family", { ...oracle, family: "other-family" }],
      ["version", { ...oracle, version: "9" }],
    ] as const) {
      const dir = copyRun(plain.dir);
      rebindGateResult(dir, key(), JSON.stringify({ ...record, oracle: forged }));
      expect(
        messageOf(() => pilotProofInput(dir, key())),
        name,
      ).toBe("PROOF_PILOT_VERDICT: the gate result's oracle is not the bound registry's spec");
    }
    // The unforged oracle is the registry's: the same bytes rebound still export.
    const dir = copyRun(plain.dir);
    rebindGateResult(dir, key(), JSON.stringify(record));
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("no refusal");
  });

  it("a gate result swapped after export is refused by verify --evidence-dir", () => {
    const dir = copyRun(plain.dir);
    const pilot = pilotProofInput(dir, key());
    const text = serializeProofBundle(exportProofBundle(pilot.input, hostRedaction()));
    appendFileSync(fileOf(dir, PILOT_GATE_RESULT_FILE), " ");
    const result = verifyProofBundle(text, { evidenceDir: pilot.evidenceDir });
    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.code)).toContain("PROOF_EVIDENCE_DIGEST");
  });

  it("no refusal message quotes the run directory, the trial key or a value", () => {
    const dir = copyRun(plain.dir);
    rebindGateResult(dir, key(), JSON.stringify({ ...gateResultOf(dir, key()), runId: "zz-9" }));
    const message = messageOf(() => pilotProofInput(dir, key()));
    for (const leak of [dir, key(), "zz-9"]) expect(message, leak).not.toContain(leak);
  });
});

describe("the simulated flag fails toward never-evidence", () => {
  const setHeaderSimulated = (dir: string, simulated: boolean) => {
    const path = join(dir, PROGRESS_FILE);
    const [header, ...rest] = readFileSync(path, "utf8").trim().split("\n");
    const h = JSON.parse(header as string) as Record<string, unknown>;
    writeFileSync(path, `${[JSON.stringify({ ...h, simulated }), ...rest].join("\n")}\n`);
  };

  it("the SIMULATED marker alone makes the run simulated", () => {
    const dir = copyRun(plain.dir);
    setHeaderSimulated(dir, false);
    expect(existsSync(join(dir, SIMULATED_FILE))).toBe(true);
    expect(pilotProofInput(dir, plain.keys[0] as string).input.simulated).toBe(true);
  });

  it("the header alone makes the run simulated", () => {
    const dir = copyRun(plain.dir);
    rmSync(join(dir, SIMULATED_FILE));
    expect(pilotProofInput(dir, plain.keys[0] as string).input.simulated).toBe(true);
  });

  it("only a header that says live and no marker gives simulated: false", () => {
    const dir = copyRun(plain.dir);
    setHeaderSimulated(dir, false);
    rmSync(join(dir, SIMULATED_FILE));
    expect(pilotProofInput(dir, plain.keys[0] as string).input.simulated).toBe(false);
  });
});

describe("the evidence directory binds the bundle to the run's files", () => {
  it("a document swapped after export is refused by verify --evidence-dir", () => {
    const dir = copyRun(plain.dir);
    const key = plain.keys[0] as string;
    const pilot = pilotProofInput(dir, key);
    const text = serializeProofBundle(exportProofBundle(pilot.input, hostRedaction()));
    appendFileSync(join(pilot.evidenceDir, PILOT_DOC_FILE), "x\n");
    const result = verifyProofBundle(text, { evidenceDir: pilot.evidenceDir });
    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.code)).toContain("PROOF_EVIDENCE_DIGEST");
  });
});

describe("CLI: proof.ts export-pilot", () => {
  const run = (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { out: (t) => out.push(t), err: (t) => err.push(t) };
    return { code: main(argv, io), out: out.join(""), err: err.join("") };
  };

  it("writes a bundle that verifies, and prints no host path", () => {
    const key = plain.keys[1] as string;
    const out = join(tmp(), "bundle.json");
    const r = run(["export-pilot", plain.dir, "--trial", key, "--out", out]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({
      ok: true,
      simulated: true,
      ledger: false,
      verdictCarried: true,
      // gate-tasks, persisted-doc and gate-result evidence, then the verdict record.
      records: 4,
    });
    expect(r.out).not.toContain(plain.dir);
    const v = run(["verify", out, "--evidence-dir", join(plain.dir, "trials", key)]);
    expect(v.code, v.out).toBe(0);
  });

  it("a refusal exits 1 with its code", () => {
    const dir = copyRun(plain.dir);
    const key = plain.keys[0] as string;
    rmSync(join(dir, "trials", key, PILOT_DOC_FILE));
    const r = run(["export-pilot", dir, "--trial", key, "--out", join(tmp(), "b.json")]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: "PROOF_PILOT_EVIDENCE" });
  });

  it("usage: --trial and --out are required", () => {
    // The message, not only the exit code: an unknown command also exits 2 (round-1 N4).
    for (const argv of [
      ["export-pilot", plain.dir, "--out", join(tmp(), "b.json")],
      ["export-pilot", plain.dir, "--trial", plain.keys[0] as string],
    ]) {
      const r = run(argv);
      expect(r.code).toBe(2);
      expect(r.err).toContain("export-pilot needs --trial and --out");
    }
  });
});

describe("export-pilot has no write path into the run (round-1 B1)", () => {
  const run = (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { out: (t) => out.push(t), err: (t) => err.push(t) };
    return { code: main(argv, io), out: out.join(""), err: err.join("") };
  };
  const key = () => withLedger.keys[0] as string;
  /** Export `dir`'s first trial to `out`; expect the B1 refusal and every run file unchanged. */
  const refused = (dir: string, out: string, runDirArg = dir) => {
    const files = [
      join(dir, PROGRESS_FILE),
      join(dir, PILOT_ATTEMPTS_FILE),
      join(dir, "trials", key(), PILOT_DOC_FILE),
      join(dir, "trials", key(), PILOT_GATE_TASKS_FILE),
      anchorPathFor(dir),
    ];
    const before = files.map((f) => readFileSync(f));
    const r = run(["export-pilot", runDirArg, "--trial", key(), "--out", out]);
    expect(r.code, r.out + r.err).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: "PROOF_PILOT_OUT" });
    expect(r.out).not.toContain(dir);
    files.forEach((f, i) => {
      expect(readFileSync(f).equals(before[i] as Buffer), f).toBe(true);
    });
  };

  it("refuses an --out that overwrites the captured document or the runner's ledgers", () => {
    const dir = copyRun(withLedger.dir);
    refused(dir, join(dir, "trials", key(), PILOT_DOC_FILE));
    refused(dir, join(dir, PROGRESS_FILE));
    refused(dir, join(dir, PILOT_ATTEMPTS_FILE));
    refused(dir, dir);
  });

  it("refuses a new file inside the run directory (the natural trials/<KEY>/bundle.json)", () => {
    const dir = copyRun(withLedger.dir);
    const out = join(dir, "trials", key(), "bundle.json");
    refused(dir, out);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses the external anchor and its directory", () => {
    const dir = copyRun(withLedger.dir);
    refused(dir, anchorPathFor(dir));
    const out = join(dirname(anchorPathFor(dir)), "bundle.json");
    refused(dir, out);
    expect(existsSync(out)).toBe(false);
  });

  it("follows a symlinked parent directory into the run", () => {
    const dir = copyRun(withLedger.dir);
    const link = join(tmp(), "into-run");
    symlinkSync(join(dir, "trials", key()), link);
    refused(dir, join(link, "bundle.json"));
    expect(existsSync(join(dir, "trials", key(), "bundle.json"))).toBe(false);
  });

  it("refuses an --out that is a symlink, even a dangling one (it would create its target)", () => {
    const dir = copyRun(withLedger.dir);
    const target = join(dir, "created-by-export.json");
    const dangling = join(tmp(), "dangling.json");
    symlinkSync(target, dangling);
    refused(dir, dangling);
    expect(existsSync(target)).toBe(false);
    // A symlink to a file outside the run is refused too: the rule is "no symlink at --out".
    const elsewhere = join(tmp(), "real.json");
    writeFileSync(elsewhere, "keep\n");
    const link = join(tmp(), "link.json");
    symlinkSync(elsewhere, link);
    refused(dir, link);
    expect(readFileSync(elsewhere, "utf8")).toBe("keep\n");
  });

  it("a run directory passed through a symlink still guards the real run and both anchor dirs", () => {
    const dir = copyRun(withLedger.dir);
    const viaParent = tmp("myco-proof-pilot-via-");
    const via = join(viaParent, basename(dir));
    symlinkSync(dir, via);
    // The reader looks for the anchor beside the path as given: give it one there.
    mkdirSync(dirname(anchorPathFor(via)), { recursive: true });
    cpSync(anchorPathFor(dir), anchorPathFor(via));
    refused(dir, join(dir, "trials", key(), "b.json"), via);
    refused(dir, join(dirname(anchorPathFor(via)), "b.json"), via);
    // The anchor directory beside the REAL run directory, which the path as given does not name.
    refused(dir, join(dirname(anchorPathFor(dir)), "b.json"), via);
  });

  it("a `..` after a symlinked directory is resolved as the kernel does (#737 item 3, B2)", () => {
    const dir = copyRun(withLedger.dir);
    const parent = tmp();
    // `parent/hop` -> `<run>/trials`, so `parent/hop/..` is the run to the kernel, `parent` as text.
    symlinkSync(join(dir, "trials"), join(parent, "hop"));
    const progress = join(dir, PROGRESS_FILE);
    const ino = statSync(progress).ino;
    refused(dir, `${parent}/hop/../${PROGRESS_FILE}`);
    expect(statSync(progress).ino).toBe(ino);
    refused(dir, `${parent}/hop/../b.json`);
    expect(existsSync(join(dir, "b.json"))).toBe(false);
    expect(existsSync(join(parent, "b.json"))).toBe(false);
    expect(codeOf(() => assertPilotOutside(dir, `${parent}/hop/../b.json`))).toBe(
      "PROOF_PILOT_OUT",
    );
    // Fail closed: refused even when the hop leads nowhere near the run.
    const other = tmp();
    mkdirSync(join(other, "sub"));
    symlinkSync(join(other, "sub"), join(parent, "away"));
    refused(dir, `${parent}/away/../b.json`);
    expect(existsSync(join(other, "b.json"))).toBe(false);
    // And before anything is read: a broken run still gets PROOF_PILOT_OUT for such an --out.
    rmSync(join(dir, PROGRESS_FILE));
    const r = run(["export-pilot", dir, "--trial", key(), "--out", `${parent}/away/../b.json`]);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: "PROOF_PILOT_OUT" });
  });

  it("a run directory named with a `..` after a symlink guards what a textual reader reads (B2)", () => {
    // The reader joins paths onto the run directory as text (`dir/hop/..` -> `dir`); the kernel
    // reads `other`. Both are the run: an --out in either is refused.
    const dir = copyRun(withLedger.dir);
    const other = tmp();
    mkdirSync(join(other, "sub"));
    symlinkSync(join(other, "sub"), join(dir, "hop"));
    refused(dir, join(dir, "b.json"), `${dir}/hop/..`);
    expect(existsSync(join(dir, "b.json"))).toBe(false);
    refused(dir, join(other, "b.json"), `${dir}/hop/..`);
    expect(existsSync(join(other, "b.json"))).toBe(false);
  });

  it("the refusal comes before anything is read: a broken run still gets PROOF_PILOT_OUT", () => {
    const dir = copyRun(withLedger.dir);
    rmSync(join(dir, PROGRESS_FILE));
    const r = run(["export-pilot", dir, "--trial", key(), "--out", join(dir, "b.json")]);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: "PROOF_PILOT_OUT" });
    expect(existsSync(join(dir, "b.json"))).toBe(false);
  });

  it("an --out beside the run (a sibling whose name starts with the run's) is allowed", () => {
    const dir = copyRun(withLedger.dir);
    const sibling = `${dir}-bundles`;
    mkdirSync(sibling);
    const out = join(sibling, "b.json");
    const r = run(["export-pilot", dir, "--trial", key(), "--out", out]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(existsSync(out)).toBe(true);
  });

  it("an --out that is a hard link to a run file is replaced, never written through", () => {
    const dir = copyRun(withLedger.dir);
    const doc = join(dir, "trials", key(), PILOT_DOC_FILE);
    const before = readFileSync(doc);
    const out = join(tmp(), "hardlink.json");
    linkSync(doc, out);
    const r = run(["export-pilot", dir, "--trial", key(), "--out", out]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(readFileSync(doc).equals(before)).toBe(true);
    expect(JSON.parse(readFileSync(out, "utf8"))).toHaveProperty("head");
    // No temporary file is left beside --out.
    expect(readdirSync(dirname(out))).toEqual(["hardlink.json"]);
  });

  it("assertPilotOutside and writePilotBundle refuse on their own, with a structural message", () => {
    const dir = copyRun(withLedger.dir);
    const inside = join(dir, "x.json");
    expect(codeOf(() => assertPilotOutside(dir, inside))).toBe("PROOF_PILOT_OUT");
    expect(messageOf(() => assertPilotOutside(dir, inside))).not.toContain(dir);
    expect(codeOf(() => writePilotBundle(dir, inside, "{}"))).toBe("PROOF_PILOT_OUT");
    expect(existsSync(inside)).toBe(false);
  });
});

describe("symlinks above the evidence files are refused (round-1 N3)", () => {
  const key = () => withLedger.keys[0] as string;
  /** Replace `path` (inside a copy of the run) by a symlink to a copy of the same bytes. */
  const swapForLink = (path: string) => {
    const real = join(tmp(), basename(path));
    cpSync(path, real, { recursive: true });
    rmSync(path, { recursive: true });
    symlinkSync(real, path);
  };

  it("a symlinked trials/<KEY> directory, even one holding the right bytes", () => {
    const dir = copyRun(withLedger.dir);
    swapForLink(join(dir, "trials", key()));
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_EVIDENCE");
  });

  it("a symlinked trials directory", () => {
    const dir = copyRun(withLedger.dir);
    swapForLink(join(dir, "trials"));
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_EVIDENCE");
  });

  it("a symlinked progress ledger", () => {
    const dir = copyRun(withLedger.dir);
    swapForLink(join(dir, PROGRESS_FILE));
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_PILOT_PROGRESS");
  });

  it("a symlinked attempt ledger, and a dangling one is not read as 'no ledger'", () => {
    const dir = copyRun(withLedger.dir);
    const path = join(dir, PILOT_ATTEMPTS_FILE);
    swapForLink(path);
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_LEDGER_CHAIN");
    rmSync(path);
    symlinkSync(join(tmp(), "gone.jsonl"), path);
    expect(codeOf(() => pilotProofInput(dir, key()))).toBe("PROOF_LEDGER_CHAIN");
  });

  it("a dangling SIMULATED symlink still marks the run simulated", () => {
    const dir = copyRun(plain.dir);
    const path = join(dir, PROGRESS_FILE);
    const [header, ...rest] = readFileSync(path, "utf8").trim().split("\n");
    const h = JSON.parse(header as string) as Record<string, unknown>;
    writeFileSync(path, `${[JSON.stringify({ ...h, simulated: false }), ...rest].join("\n")}\n`);
    rmSync(join(dir, SIMULATED_FILE));
    symlinkSync(join(tmp(), "gone"), join(dir, SIMULATED_FILE));
    expect(pilotProofInput(dir, plain.keys[0] as string).input.simulated).toBe(true);
  });
});
