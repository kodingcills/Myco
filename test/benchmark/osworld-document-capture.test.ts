/**
 * #1191 part A and the seal of part B, end to end on fakes: the REAL document capture and seed
 * seal (src/osworld-route/myco_document_capture.py), built as the runner patch builds it, driven
 * by the REAL DONE gate hook over a fake desktop (a guest folder behind a fake read with the
 * fleet provider's answer shape); then the REAL gate (`createGate` + `fileEvidenceReader`, the
 * committed tasks file) judges what the capture wrote. PLUMBING, NOT EVIDENCE: no container, VM,
 * model or network. test/benchmark/osworld_document_capture_check.py records; assertions are here.
 *
 * Claims:
 *  - the seed is sealed on the episode's first turn BEFORE the agent acts, and the document is
 *    copied at DONE before the gate is asked; both copies are byte-identical to the guest's at
 *    that moment, read-only, and hashed in the trial's capture record;
 *  - a document task gets a real verdict from the captured file (`verified`; `refuted` with an
 *    unrelated slide deleted); a document missing at DONE leaves no copy (a planted or stale
 *    copy is removed first) and the gate answers `uncertain` STATE_MISSING;
 *  - a seed missing on the first turn, or a provider failure, ends the episode as a harness
 *    fault (StateNotCaptured) with no gate call; a guest path the provider's pinned grammar
 *    refuses is never asked for and fails closed at the gate;
 *  - a profile task keeps the profile capture; arms no-gate and self-check take no capture.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TASKS_JSON } from "../../scripts/build-osworld-instruction-specs.ts";
import { buildRegistry, createGate, fileEvidenceReader } from "../../src/gate/gate.ts";
import type { InstructionSpec } from "../../src/gate/osworld-instruction.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";
import { V2_FAMILIES } from "../gate/helpers.ts";
import { ap, bgSolid, pptx, rPr, SLIDE_H, SLIDE_W, sp } from "../gate/ooxml-fixtures.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const CHECK = join(ROOT, "test", "benchmark", "osworld_document_capture_check.py");
/** Per-spawn ceiling so a hung Python child fails by name inside vitest's 60 s test timeout (#1197). */
const SPAWN_TIMEOUT_MS = 30_000;
const hasPython = spawnSync("python3", ["--version"], { timeout: 10_000 }).status === 0;
const work = mkdtempSync(join(tmpdir(), "myco-document-capture-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function runPython(args: readonly string[], timeoutMs = SPAWN_TIMEOUT_MS): string {
  const out = spawnSync("python3", args, { encoding: "utf8", timeout: timeoutMs });
  if (out.error) {
    const err = out.error as NodeJS.ErrnoException;
    if (err.code === "ETIMEDOUT")
      throw new Error(`python3 capture check timed out after ${timeoutMs} ms`);
    throw new Error(`python3 capture check failed: ${err.message}`);
  }
  if (out.status !== 0) {
    throw new Error(
      out.stderr || `python3 capture check exited with status ${out.status} (signal ${out.signal})`,
    );
  }
  return out.stdout;
}

const entries = loadTasksFile(TASKS_JSON);
// The capture and seal are R1's arm (b) path, which v7 registers with decision rule 2 (#1195), so
// the gate here runs version 2. The live registry runs version 3 (post-R1, #1186); part A also
// asks it, so this file exercises both on the same capture.
const registry = buildRegistry(entries, V2_FAMILIES);
const liveRegistry = buildRegistry(entries);
const entryOf = (id: string) => entries.find((e) => e.id === id) as (typeof entries)[number];

const BLUE = "3b27600c-3668-4abd-8f84-7bcdebbccbdb";
const SPACED = "21760ecb-8f62-40d2-8d85-0cee5725cb72";
const SLIDES = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf";
const guestOf = (id: string) => entryOf(id).stateFile.slice("osworld".length);
const seedOf = (id: string) =>
  ((entryOf(id).spec as InstructionSpec).seed as string).slice("osworld/seed".length);

const deck = (titles: string[], bg?: string) =>
  pptx(
    titles.map((t) => ({
      tree: sp("title", [0, 0, SLIDE_W, SLIDE_H / 5], ap([[t, rPr("")]])),
      ...(bg ? { bg: bgSolid(bg) } : {}),
    })),
  );
const SEED = deck(["Events", "Listeners", "Handlers"]);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

interface Report {
  raised: string | null;
  message?: string;
  cause?: [string, string] | null;
  boundDocument?: boolean;
  actions?: string[];
  turns: { evidence: string[] }[];
  decisions: { verdict: string; accepted: boolean }[];
  reads: string[];
  gateCalls: number;
  profileCalls: number;
  evidence: string[];
  record: {
    kind: string;
    seq: number;
    status: string;
    guestPath: string;
    evidencePath: string;
    sha256?: string;
    bytes?: number;
  }[];
  modes: Record<string, number>;
}

let n = 0;
/** One episode: guest files, what the agent saves or deletes on its turn, and the report. */
function episode(opts: {
  taskId: string;
  guest?: Record<string, Uint8Array>;
  save?: Record<string, Uint8Array>;
  delete?: string[];
  plant?: Record<string, Uint8Array>;
  arm?: string;
  readRaisesAfter?: number;
}): { report: Report; evidence: string } {
  const dir = join(work, `case-${++n}`);
  const guest = join(dir, "guest");
  const evidence = join(dir, "evidence");
  mkdirSync(evidence, { recursive: true });
  for (const [path, bytes] of Object.entries(opts.guest ?? {})) {
    mkdirSync(dirname(guest + path), { recursive: true });
    writeFileSync(guest + path, bytes);
  }
  for (const [path, bytes] of Object.entries(opts.plant ?? {})) {
    mkdirSync(dirname(join(evidence, path)), { recursive: true });
    writeFileSync(join(evidence, path), bytes);
  }
  const save: Record<string, string> = {};
  for (const [path, bytes] of Object.entries(opts.save ?? {})) {
    const src = join(dir, `save-${Object.keys(save).length}`);
    writeFileSync(src, bytes);
    save[path] = src;
  }
  const caseFile = join(dir, "case.json");
  writeFileSync(
    caseFile,
    JSON.stringify({
      guest,
      evidence,
      taskId: opts.taskId,
      runId: "r1",
      save,
      delete: opts.delete ?? [],
      ...(opts.arm ? { arm: opts.arm } : {}),
      ...(opts.readRaisesAfter !== undefined ? { readRaisesAfter: opts.readRaisesAfter } : {}),
    }),
  );
  const stdout = runPython(["-I", CHECK, caseFile]);
  return { report: JSON.parse(stdout) as Report, evidence };
}

async function gate(taskId: string, evidence: string, tasks = registry) {
  const assignment = { taskId, runId: "r1" };
  return createGate({ tasks, reader: fileEvidenceReader(evidence), assignment }).check(assignment);
}

// Each case spawns Python (one or two episodes); on a loaded CI runner that outlasts vitest's
// 5 s default (the round-1 `check (ubuntu-latest)` failure), so the suite allows 60 s per case.
const SLOW = { timeout: 60_000 };
describe.skipIf(!hasPython)("#1191: capture and seal through the real hook and gate", SLOW, () => {
  it("part A: seal before the agent acts, copy at DONE, and the real gate decides verified from the copy", async () => {
    const saved = deck(["Events", "Listeners", "Handlers"], "0000FF");
    const { report, evidence } = episode({
      taskId: BLUE,
      guest: { [seedOf(BLUE)]: SEED },
      save: { [guestOf(BLUE)]: saved },
    });
    expect(report.raised).toBeNull();
    expect(report.boundDocument).toBe(true);
    // The seal is in the evidence before the agent's first turn; the document is not yet.
    const sealRel = `r1/${(entryOf(BLUE).spec as InstructionSpec).seed}`;
    const stateRel = `r1/${entryOf(BLUE).stateFile}`;
    expect(report.turns[0]?.evidence).toEqual(expect.arrayContaining([sealRel]));
    expect(report.turns[0]?.evidence).not.toContain(stateRel);
    // Both copies, byte for byte, read-only, hashed in the capture record.
    expect(readFileSync(join(evidence, sealRel))).toEqual(Buffer.from(SEED));
    expect(readFileSync(join(evidence, stateRel))).toEqual(Buffer.from(saved));
    expect(report.modes[sealRel]).toBe(0o444);
    expect(report.modes[stateRel]).toBe(0o444);
    expect(report.record.map((l) => [l.kind, l.seq, l.status, l.sha256])).toEqual([
      ["seal", 0, "present", sha(SEED)],
      ["capture", 1, "present", sha(saved)],
    ]);
    expect(report.reads).toEqual([seedOf(BLUE), guestOf(BLUE)]);
    expect(report.gateCalls).toBe(1);
    // The real gate on what the capture wrote.
    const r = await gate(BLUE, evidence);
    expect(r.verdict).toBe("verified");
    expect(r.evidenceRefs.map((x) => x.sha256)).toEqual([sha(saved), sha(SEED)]);
    // Version 3 on the same capture: the task's check judges "blue" by a hue range, so the live
    // gate does not accept it (COLOR_CLASS), and reads the same two files.
    const live = await gate(BLUE, evidence, liveRegistry);
    expect(live.verdict).toBe("uncertain");
    expect(live.accepted).toBe(false);
    expect(live.evidenceRefs.map((x) => x.sha256)).toEqual([sha(saved), sha(SEED)]);
  });

  it("#1191 mutant through the capture: the task done plus an unrelated slide deleted is refuted by the real gate", async () => {
    const { report, evidence } = episode({
      taskId: BLUE,
      guest: { [seedOf(BLUE)]: SEED },
      save: { [guestOf(BLUE)]: deck(["Events", "Handlers"], "0000FF") },
    });
    expect(report.raised).toBeNull();
    expect((await gate(BLUE, evidence)).verdict).toBe("refuted");
  });

  it("part A: a document missing at DONE leaves no copy, a planted copy is removed, and the gate answers uncertain STATE_MISSING", async () => {
    const stateRel = `r1/${entryOf(BLUE).stateFile}`;
    const { report, evidence } = episode({
      taskId: BLUE,
      guest: { [seedOf(BLUE)]: SEED },
      delete: [guestOf(BLUE)],
      plant: { [stateRel]: deck(["Events", "Listeners", "Handlers"], "0000FF") },
    });
    expect(report.raised).toBeNull();
    expect(report.evidence).not.toContain(stateRel);
    expect(report.record.map((l) => [l.kind, l.status])).toEqual([
      ["seal", "present"],
      ["capture", "missing"],
    ]);
    expect(await gate(BLUE, evidence)).toMatchObject({
      verdict: "uncertain",
      reasonCodes: ["STATE_MISSING"],
    });
  });

  it("a seed missing on the first turn ends the episode before the agent acts: StateNotCaptured, no gate call", () => {
    const { report } = episode({ taskId: BLUE, guest: {} });
    expect(report.raised).toBe("StateNotCaptured");
    expect(report.message).toBe("SEED_NOT_SEALED");
    expect(report.cause?.[1]).toBe("SEED_MISSING");
    expect(report.turns).toEqual([]);
    expect(report.gateCalls).toBe(0);
    expect(report.decisions).toEqual([]);
  });

  it("a provider failure at DONE is a harness fault: StateNotCaptured, no gate call, no decision", () => {
    const { report } = episode({
      taskId: BLUE,
      guest: { [seedOf(BLUE)]: SEED },
      save: { [guestOf(BLUE)]: SEED },
      readRaisesAfter: 1,
    });
    expect(report.raised).toBe("StateNotCaptured");
    expect(report.message).toBe("STATE_NOT_CAPTURED");
    expect(report.gateCalls).toBe(0);
    expect(report.decisions).toEqual([]);
  });

  it("a guest path the provider's pinned grammar refuses (a space) is never asked for, and the gate fails closed", async () => {
    expect(guestOf(SPACED)).toContain(" ");
    const { report, evidence } = episode({ taskId: SPACED, guest: { [seedOf(SPACED)]: SEED } });
    expect(report.raised).toBeNull();
    expect(report.reads).toEqual([]);
    expect(report.record.map((l) => [l.kind, l.status])).toEqual([
      ["seal", "path-unsupported"],
      ["capture", "path-unsupported"],
    ]);
    expect(await gate(SPACED, evidence)).toMatchObject({
      verdict: "uncertain",
      reasonCodes: ["STATE_MISSING"],
    });
  });

  it("a profile task keeps the profile capture: no seal, no document read", () => {
    const { report } = episode({ taskId: SLIDES });
    expect(report.raised).toBeNull();
    expect(report.boundDocument).toBe(false);
    expect(report.profileCalls).toBe(1);
    expect(report.reads).toEqual([]);
  });

  it("arms no-gate and self-check take no capture and no seal", () => {
    for (const arm of ["no-gate", "self-check"]) {
      const { report } = episode({ taskId: BLUE, arm, guest: { [seedOf(BLUE)]: SEED } });
      expect(report.reads, arm).toEqual([]);
      expect(report.evidence, arm).toEqual([]);
    }
  });

  it("#1197: the Python spawn has its own timeout and fails by name when a child hangs", () => {
    expect(() => runPython(["-I", "-c", "import time; time.sleep(5)"], 100)).toThrow(
      /timed out after 100 ms/,
    );
  });
});
