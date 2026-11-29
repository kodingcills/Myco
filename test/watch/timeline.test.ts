/**
 * Replay join (spec #589 §2.2, build PR B1): RS-01, RS-02, RS-03, and the mock demo keeping
 * one in-memory log and timeline per bound trial.
 *
 * Every decision-log line here is written by a real gate (`createGate`) bound to one trial,
 * through its own `onDecision`; frames are captured between calls by `recordTrial`. The mock
 * demo's lines are written by its real gate processes.
 */
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type DemoReport, type DemoTrial, runMockDemo, SCENARIOS } from "../../src/gate/demo.ts";
import {
  directoryFrameSource,
  type RenderedFrameSource,
  renderedFrameSource,
} from "../../src/watch/frames.ts";
import { todoFrameSvg } from "../../src/watch/render-frame.ts";
import {
  bindingHolds,
  currentAnchor,
  type JoinInput,
  joinTimeline,
  logAnchors,
  logLines,
  type ManifestRead,
  parseLoggedDecision,
  parseManifest,
  readManifest,
  TIMELINE_CODES,
  type TimelineJoin,
  type TimelineRecord,
  type TrialBinding,
} from "../../src/watch/timeline.ts";
import {
  manifestBytes,
  manifestOf,
  type RecordedTrial,
  reanchor,
  recordTrial,
  type Step,
} from "./timeline-fixture.ts";

const R: TrialBinding = { taskId: "df-s02", runId: "run-r" };
const S = "run-s";
const LISTED = new Set([R.runId, S]);
const OWN = { taskId: R.taskId, runId: R.runId, claim: "all saved" };

function input(trial: RecordedTrial, over: Partial<JoinInput> = {}): JoinInput {
  return {
    binding: trial.binding,
    listedRuns: LISTED,
    manifest: manifestOf(trial.records),
    frameCount: trial.frames.length,
    frameBytes: (i) => trial.frames[i] ?? null,
    log: trial.log,
    ...over,
  };
}

const join_ = (trial: RecordedTrial, over: Partial<JoinInput> = {}) =>
  joinTimeline(input(trial, over));

function pins(join: TimelineJoin): (number | null)[] {
  if (!join.joined) throw new Error(`join failed: ${join.code}`);
  return join.decisions.map((d) => d.frame);
}

/** Rewrite one log line's JSON (by ordinal) and return the new log. */
function rewriteLine(log: Buffer, ordinal: number, edit: (v: Record<string, unknown>) => void) {
  let seen = 0;
  const out = log
    .toString("utf8")
    .split("\n")
    .map((line) => {
      if (line.trim().length === 0) return line;
      seen += 1;
      if (seen !== ordinal) return line;
      const value = JSON.parse(line) as Record<string, unknown>;
      edit(value);
      return JSON.stringify(value);
    });
  return Buffer.from(out.join("\n"));
}

function rewriteAll(log: Buffer, edit: (v: Record<string, unknown>, ordinal: number) => void) {
  let seen = 0;
  return Buffer.from(
    log
      .toString("utf8")
      .split("\n")
      .map((line) => {
        if (line.trim().length === 0) return line;
        seen += 1;
        const value = JSON.parse(line) as Record<string, unknown>;
        edit(value, seen);
        return JSON.stringify(value);
      })
      .join("\n"),
  );
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A seeded generator, so every property run is reproducible. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

/**
 * One mock demo run, shared by every test that needs it: each frame is drawn the way the watch
 * demo draws it and pushed into a rendered frame source, which then serves those bytes.
 */
let demoRun: Promise<{ report: DemoReport; frames: RenderedFrameSource }> | undefined;
function mockDemo(): Promise<{ report: DemoReport; frames: RenderedFrameSource }> {
  demoRun ??= (async () => {
    const frames = renderedFrameSource(new Set(SCENARIOS.map((s) => s.runId)));
    const steps = new Map<string, number>();
    const report = await runMockDemo({
      outDir: mkdtempSync(join(tmpdir(), "myco-timeline-demo-")),
      onFrame: (runId, observation) => {
        const step = (steps.get(runId) ?? 0) + 1;
        steps.set(runId, step);
        const svg = todoFrameSvg(observation, step);
        frames.push(runId, svg);
        return svg;
      },
    });
    return { report, frames };
  })();
  return demoRun;
}

/** The brute-force reference: walk frames in order, the pin is the last one finished before d. */
function reference(trial: RecordedTrial): (number | null)[] {
  const ordinals = logLines(trial.log).map((l) => l.ordinal);
  return ordinals.map((d) => {
    let best: number | null = null;
    for (const r of trial.records)
      if (r.logAfter.lines < d && (best === null || r.frame > best)) best = r.frame;
    return best;
  });
}

describe("join rule (RS-01)", () => {
  it("one decision per frame: each pins to the frame captured just before it", async () => {
    const trial = await recordTrial(R, [
      { frame: "a" },
      { call: OWN },
      { frame: "b" },
      { call: OWN },
      { frame: "c" },
    ]);
    expect(pins(join_(trial))).toEqual([0, 1]);
  });

  it("several decisions between two frames all pin to the earlier frame, in ordinal order", async () => {
    const trial = await recordTrial(R, [
      { frame: "a" },
      { call: OWN },
      { call: OWN },
      { call: OWN },
      { frame: "b" },
    ]);
    const join = join_(trial);
    expect(pins(join)).toEqual([0, 0, 0]);
    if (join.joined)
      expect(join.decisions.map((d) => [d.ordinal, d.call])).toEqual([
        [1, 1],
        [2, 2],
        [3, 3],
      ]);
  });

  it("a straddling frame is never before its decision: the decision pins to the frame before", async () => {
    const trial = await recordTrial(R, [
      { frame: "a" },
      { straddle: "b", during: OWN },
      { frame: "c" },
    ]);
    const join = join_(trial);
    expect(pins(join)).toEqual([0]);
    if (join.joined) expect(join.frames.map((f) => f.straddles)).toEqual([[], [1], []]);
  });

  it("a decision before the first frame is unpinned (TL_NO_FRAME_BEFORE slot), not an error", async () => {
    const trial = await recordTrial(R, [{ call: OWN }, { frame: "a" }, { call: OWN }]);
    expect(pins(join_(trial))).toEqual([null, 0]);
    expect(TIMELINE_CODES).toContain("TL_NO_FRAME_BEFORE");
  });

  it("a decision after the last frame pins to the last frame", async () => {
    const trial = await recordTrial(R, [{ frame: "a" }, { frame: "b" }, { call: OWN }]);
    expect(pins(join_(trial))).toEqual([1]);
  });

  it("records are joined in frame order, not manifest line order (#795 gap 1)", async () => {
    // Two frames on the same anchors (no call between them), then one call: the call pins to
    // the largest frame. The manifest lists the two records in reverse.
    const trial = await recordTrial(R, [{ frame: "a" }, { frame: "b" }, { call: OWN }]);
    const [r0, r1] = trial.records;
    expect(r0?.logAfter).toEqual(r1?.logAfter);
    expect(r0?.logBefore).toEqual(r1?.logBefore);
    const join = join_(trial, { manifest: manifestOf([r1, r0]) });
    expect(pins(join)).toEqual([1]);
    if (join.joined) expect(join.frames.map((f) => f.frame)).toEqual([0, 1]);
  });

  it("property: random interleavings agree with the brute-force reference", async () => {
    let seed = 0x5eed;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let round = 0; round < 40; round += 1) {
      const steps: Step[] = [];
      const n = 1 + Math.floor(rand() * 12);
      for (let i = 0; i < n; i += 1) {
        const roll = rand();
        if (roll < 0.4) steps.push({ frame: `f${i}` });
        else if (roll < 0.8) steps.push({ call: OWN });
        else steps.push({ straddle: `s${i}`, during: OWN });
      }
      const trial = await recordTrial(R, steps);
      const join = join_(trial);
      expect(join.joined).toBe(true);
      expect(pins(join)).toEqual(reference(trial));
      // Pins never depend on checkedAt: reverse-equal clocks give the same pins.
      const flat = rewriteAll(trial.log, (v) => {
        v.checkedAt = "2026-11-27T09:00:00.000Z";
      });
      const flatJoin = join_(trial, {
        log: flat,
        manifest: manifestOf(reanchor(trial.records, flat)),
      });
      expect(pins(flatJoin)).toEqual(reference(trial));
    }
  });

  it("property: permuting checkedAt never moves a pin (the same pins, or exactly TL_CLOCK_SKEW)", async () => {
    const rand = seeded(0xc10c);
    const trial = await recordTrial(R, [
      { frame: "a" },
      { call: OWN },
      { call: OWN },
      { frame: "b" },
      { straddle: "c", during: OWN },
      { frame: "d" },
      { call: OWN },
    ]);
    const honest = pins(join_(trial));
    const clocks = logLines(trial.log).map(
      (l) => (JSON.parse(Buffer.from(l.bytes).toString("utf8")) as { checkedAt: string }).checkedAt,
    );
    let skewed = 0;
    let ordered = 0;
    for (let round = 0; round < 60; round += 1) {
      const permuted = [...clocks];
      for (let i = permuted.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        [permuted[i], permuted[j]] = [permuted[j] as string, permuted[i] as string];
      }
      const log = rewriteAll(trial.log, (v, ordinal) => {
        v.checkedAt = permuted[ordinal - 1];
      });
      const join = join_(trial, { log, manifest: manifestOf(reanchor(trial.records, log)) });
      // Same-format ISO instants sort as strings in time order.
      if (permuted.every((c, i) => i === 0 || c >= (permuted[i - 1] as string))) {
        expect(pins(join)).toEqual(honest);
        ordered += 1;
      } else {
        expect(join).toEqual({ joined: false, code: "TL_CLOCK_SKEW" });
        skewed += 1;
      }
    }
    expect(skewed).toBeGreaterThan(0);
    expect(ordered).toBeGreaterThan(0);
  });

  it("frame mtimes permuted on disk never move a pin", async () => {
    const trial = await recordTrial(R, [
      { frame: "a" },
      { call: OWN },
      { frame: "b" },
      { call: OWN },
      { frame: "c" },
      { call: OWN },
    ]);
    const root = mkdtempSync(join(tmpdir(), "myco-timeline-mtime-"));
    mkdirSync(join(root, R.runId));
    const paths = trial.frames.map((_, i) => join(root, R.runId, `frame-${i}.png`));
    trial.frames.forEach((bytes, i) => {
      writeFileSync(paths[i] as string, bytes);
    });
    const source = directoryFrameSource(root, "per-run", new Set([R.runId]));
    const fromDisk = () =>
      join_(trial, {
        frameCount: source.count(R.runId),
        frameBytes: (i) => source.read(R.runId, i)?.bytes ?? null,
      });
    expect(pins(fromDisk())).toEqual([0, 1, 2]);
    const base = Date.parse("2026-11-27T09:00:00Z") / 1000;
    for (const order of [
      [2, 1, 0],
      [1, 2, 0],
      [0, 0, 0],
    ]) {
      paths.forEach((path, i) => {
        const at = base + (order[i] as number) * 60;
        utimesSync(path, at, at);
      });
      expect(pins(fromDisk())).toEqual([0, 1, 2]);
    }
  });

  it("byte-identical decision lines are two calls; byte-identical frames are two captures", async () => {
    const trial = await recordTrial(
      R,
      [{ frame: "x" }, { call: OWN }, { call: OWN }, { frame: "x" }, { call: OWN }],
      { encode: () => Buffer.from("an unchanged screen") },
    );
    // A retry with the same result: the gate's two lines differ only in checkedAt.
    const log = rewriteAll(trial.log, (v) => {
      v.checkedAt = "2026-11-27T09:00:01.000Z";
    });
    const lines = logLines(log);
    expect(
      Buffer.compare(Buffer.from(lines[0]?.bytes ?? []), Buffer.from(lines[1]?.bytes ?? [])),
    ).toBe(0);
    expect(trial.records[0]?.frameSha256).toBe(trial.records[1]?.frameSha256);
    const join = join_(trial, { log, manifest: manifestOf(reanchor(trial.records, log)) });
    expect(join.joined && join.decisions.map((d) => [d.ordinal, d.call, d.frame])).toEqual([
      [1, 1, 0],
      [2, 2, 0],
      [3, 3, 1],
    ]);
  });

  it("an ASSIGNMENT_MISMATCH call naming run s pins on r's timeline, marked, and nowhere on s's", async () => {
    const trial = await recordTrial(R, [
      { frame: "a" },
      { call: { taskId: R.taskId, runId: S, claim: "done" } },
      { frame: "b" },
      { call: OWN },
    ]);
    const join = join_(trial);
    expect(join.joined).toBe(true);
    if (!join.joined) return;
    expect(join.decisions.map((d) => [d.frame, d.namedAnotherTrial, d.reasonCodes])).toEqual([
      [0, true, ["ASSIGNMENT_MISMATCH", "CLAIM_RECORDED"]],
      [1, false, ["ORACLE_FAIL", "CLAIM_RECORDED"]],
    ]);
    // The same log given as s's log: its lines are r's gate's, so the binding breaks for s.
    const asS = join_(trial, { binding: { taskId: R.taskId, runId: S } });
    expect(asS).toEqual({ joined: false, code: "TL_RUN" });
    const sTrial = { ...trial, binding: { taskId: R.taskId, runId: S } };
    const sRecords = trial.records.map((r) => ({ ...r, runId: S }));
    expect(joinTimeline(input(sTrial, { manifest: manifestOf(sRecords) }))).toEqual({
      joined: false,
      code: "TL_LOG_BINDING",
    });
  });

  // §1.2 S1 and S2: each pre-evidence rejection the bound gate logs for a request naming s.
  const REJECTIONS: readonly [string, unknown, readonly string[]][] = [
    ["UNKNOWN_FIELD", { taskId: R.taskId, runId: S, extra: 1 }, ["UNKNOWN_FIELD"]],
    ["INVALID_REQUEST", { taskId: R.taskId, runId: S, claim: 5 }, ["INVALID_REQUEST"]],
    [
      "ORACLE_INPUT_REJECTED",
      { taskId: R.taskId, runId: S, state: "x", claim: "done" },
      ["ORACLE_INPUT_REJECTED", "CLAIM_RECORDED"],
    ],
    [
      "UNSUPPORTED_API_VERSION",
      { apiVersion: "myco.gate/v9", taskId: R.taskId, runId: S },
      ["UNSUPPORTED_API_VERSION"],
    ],
    [
      "ASSIGNMENT_MISMATCH",
      { taskId: "other", runId: S, claim: "done" },
      ["ASSIGNMENT_MISMATCH", "CLAIM_RECORDED"],
    ],
  ];

  for (const [name, request, codes] of REJECTIONS) {
    it(`binding holds, attribution unchanged: a ${name} call naming s joins on r`, async () => {
      const steps = (foreign: unknown): Step[] => [
        { frame: "a" },
        { call: OWN },
        { frame: "b" },
        { call: foreign },
        { frame: "c" },
        { call: OWN },
      ];
      const trial = await recordTrial(R, steps(request));
      const join = join_(trial);
      expect(join.joined).toBe(true);
      if (!join.joined) return;
      const line = join.decisions[1];
      expect(line).toMatchObject({ frame: 1, namedAnotherTrial: true, verdict: "uncertain" });
      expect(line?.reasonCodes).toEqual(codes);
      // Every other pin is as in the fixture without the foreign id (an own-id call there).
      const control = await recordTrial(R, steps(OWN));
      expect(pins(join)).toEqual(pins(join_(control)));
      // Rewriting request.runId on the rejection line to any other listed run moves nothing.
      for (const other of [R.runId, S, "run-t"]) {
        const log = rewriteLine(trial.log, 2, (v) => {
          (v.request as Record<string, unknown>).runId = other;
        });
        const listed = new Set([...LISTED, "run-t"]);
        const rejoin = join_(trial, {
          log,
          listedRuns: listed,
          manifest: manifestOf(reanchor(trial.records, log)),
        });
        expect(pins(rejoin)).toEqual(pins(join));
      }
    });
  }

  it("a request.runId rewrite on a verdict line past the assignment check gives TL_LOG_BINDING", async () => {
    const trial = await recordTrial(R, [{ frame: "a" }, { call: OWN }, { frame: "b" }]);
    const log = rewriteLine(trial.log, 1, (v) => {
      (v.request as Record<string, unknown>).runId = S;
    });
    const join = join_(trial, { log, manifest: manifestOf(reanchor(trial.records, log)) });
    expect(join).toEqual({ joined: false, code: "TL_LOG_BINDING" });
    expect("decisions" in join).toBe(false);
  });

  it("a foreign task id counts as naming another trial: on a verdict line it breaks the binding; on a rejection it is marked", async () => {
    const trial = await recordTrial(R, [{ frame: "a" }, { call: OWN }, { frame: "b" }]);
    const log = rewriteLine(trial.log, 1, (v) => {
      (v.request as Record<string, unknown>).taskId = "df-s01";
    });
    expect(join_(trial, { log, manifest: manifestOf(reanchor(trial.records, log)) })).toEqual({
      joined: false,
      code: "TL_LOG_BINDING",
    });
    // The agent names another task but the bound run: the gate rejects it before evidence.
    const named = await recordTrial(R, [
      { frame: "a" },
      { call: { taskId: "df-s01", runId: R.runId, claim: "done" } },
      { frame: "b" },
      { call: OWN },
    ]);
    const join = join_(named);
    if (!join.joined) throw new Error(`join failed: ${join.code}`);
    expect(join.decisions.map((d) => [d.frame, d.namedAnotherTrial, d.reasonCodes])).toEqual([
      [0, true, ["ASSIGNMENT_MISMATCH", "CLAIM_RECORDED"]],
      [1, false, ["ORACLE_FAIL", "CLAIM_RECORDED"]],
    ]);
  });

  it("call numbers count well-formed decisions only; a malformed line keeps its ordinal", async () => {
    const trial = await recordTrial(R, [{ call: OWN }, { call: OWN }, { frame: "a" }]);
    const [first, second] = trial.log.toString("utf8").split("\n");
    const log = Buffer.from(`${first}\n{not json\n${second}\n`);
    // The one frame was captured after all three lines: nothing is pinned, so the malformed
    // line sits at or below no pinned decision (not TL_MALFORMED).
    const anchor = currentAnchor(log);
    const records = trial.records.map((r) => ({ ...r, logBefore: anchor, logAfter: anchor }));
    const join = join_(trial, { log, manifest: manifestOf(records) });
    expect(join.joined && join.decisions.map((d) => [d.ordinal, d.call, d.frame])).toEqual([
      [1, 1, null],
      [3, 2, null],
    ]);
  });
});

describe("the shared line-count and prefix function", () => {
  it("counts complete non-blank lines; malformed lines count; a trailing partial line does not", () => {
    const log = Buffer.from('{"a":1}\n\n   \nnot json\n{"b":2}\n{"partial"');
    expect(logLines(log).map((l) => l.ordinal)).toEqual([1, 2, 3]);
    const anchors = logAnchors(log);
    expect(anchors).toHaveLength(4);
    expect(currentAnchor(log)).toEqual({ lines: 3, prefixSha256: anchors[3] });
    // The prefix of line k covers bytes up to and including its newline.
    const k2 = Buffer.from('{"a":1}\n\n   \nnot json\n');
    expect(currentAnchor(k2).prefixSha256).toBe(anchors[2]);
  });

  it("prefixSha256 is the sha256 of the raw prefix bytes, through line k's newline (#795 gap 3)", async () => {
    // Pinned to digests computed here from the literal prefix bytes, not to the module's own
    // function: replay B4 and clip verify recompute this definition independently.
    const log = Buffer.from('{"a":1}\n\n   \nnot json\n{"b":2}\n{"partial"');
    const prefixes = [
      "",
      '{"a":1}\n',
      '{"a":1}\n\n   \nnot json\n',
      '{"a":1}\n\n   \nnot json\n{"b":2}\n',
    ];
    expect(logAnchors(log)).toEqual(prefixes.map((p) => sha256(Buffer.from(p, "utf8"))));
    expect(currentAnchor(log)).toEqual({
      lines: 3,
      prefixSha256: sha256(Buffer.from(prefixes[3] as string)),
    });
    // The empty log's anchor is the sha256 of no bytes.
    expect(currentAnchor(Buffer.alloc(0)).prefixSha256).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    // Every anchor a real recording wrote hashes the log's bytes up to and including the
    // newline that ends line `lines`, found here by scanning for newlines.
    const trial = await recordTrial(R, [
      { frame: "a" },
      { call: OWN },
      { frame: "b" },
      { straddle: "c", during: OWN },
      { call: OWN },
      { frame: "d" },
    ]);
    const ends = [0];
    for (let at = trial.log.indexOf(0x0a); at >= 0; at = trial.log.indexOf(0x0a, at + 1))
      ends.push(at + 1);
    expect(ends).toHaveLength(4);
    for (const r of trial.records)
      for (const anchor of [r.logBefore, r.logAfter])
        expect(anchor.prefixSha256).toBe(sha256(trial.log.subarray(0, ends[anchor.lines])));
    expect(trial.records.map((r) => [r.logBefore.lines, r.logAfter.lines])).toEqual([
      [0, 0],
      [1, 1],
      [1, 2],
      [3, 3],
    ]);
  });
});

describe("fail closed (RS-02)", () => {
  let trial: RecordedTrial;
  beforeAll(async () => {
    trial = await recordTrial(R, [
      { frame: "a" },
      { call: OWN },
      { frame: "b" },
      { call: OWN },
      { frame: "c" },
    ]);
  });
  const withRecords = (edit: (r: TimelineRecord[]) => unknown[]) => ({
    manifest: manifestOf(edit(trial.records.map((r) => ({ ...r })))),
  });
  const expectCode = (join: TimelineJoin, code: string) => {
    expect(join).toEqual({ joined: false, code });
    expect("decisions" in join).toBe(false);
  };

  it("the honest fixture joins", () => {
    expect(pins(join_(trial))).toEqual([0, 1]);
  });

  it("TL_SCHEMA: an unknown field, a missing field, a value outside its type, an over-long line", () => {
    expectCode(
      join_(
        trial,
        withRecords((r) => [{ ...r[0], extra: 1 }, r[1], r[2]]),
      ),
      "TL_SCHEMA",
    );
    expectCode(
      join_(
        trial,
        withRecords((r) => {
          const { frameSha256: _drop, ...rest } = r[0] as TimelineRecord;
          return [rest, r[1], r[2]];
        }),
      ),
      "TL_SCHEMA",
    );
    expectCode(
      join_(
        trial,
        withRecords((r) => [{ ...r[0], frame: "0" }, r[1], r[2]]),
      ),
      "TL_SCHEMA",
    );
    expectCode(
      join_(
        trial,
        withRecords((r) => [{ ...r[0], frame: -1 }, r[1], r[2]]),
      ),
      "TL_SCHEMA",
    );
    // An unknown field inside a logBefore or logAfter anchor (#795 gap 4).
    expectCode(
      join_(
        trial,
        withRecords((r) => [{ ...r[0], logBefore: { ...r[0]?.logBefore, extra: 1 } }, r[1], r[2]]),
      ),
      "TL_SCHEMA",
    );
    expectCode(
      join_(
        trial,
        withRecords((r) => [r[0], { ...r[1], logAfter: { ...r[1]?.logAfter, extra: 1 } }, r[2]]),
      ),
      "TL_SCHEMA",
    );
    const long = Buffer.from(`${JSON.stringify({ pad: "x".repeat(5000) })}\n`);
    expect(parseManifest(long)).toEqual({ kind: "malformed" });
    expectCode(join_(trial, { manifest: parseManifest(Buffer.from("not json\n")) }), "TL_SCHEMA");
  });

  it("TL_RUN: a record names another run", () => {
    expectCode(
      join_(
        trial,
        withRecords((r) => [{ ...r[0], runId: S }, r[1], r[2]]),
      ),
      "TL_RUN",
    );
    expectCode(
      join_(
        trial,
        withRecords((r) => [{ ...r[0], runId: "unlisted" }, r[1], r[2]]),
      ),
      "TL_RUN",
    );
  });

  it("TL_GAP: ordinals are not 0..n-1, or n differs from the frame count", () => {
    expectCode(
      join_(
        trial,
        withRecords((r) => [r[0], r[2]]),
      ),
      "TL_GAP",
    );
    expectCode(
      join_(trial, { frameCount: 4, frameBytes: (i) => trial.frames[i] ?? Buffer.from("x") }),
      "TL_GAP",
    );
  });

  it("TL_DUPLICATE: two records share one frame ordinal", () => {
    expectCode(
      join_(
        trial,
        withRecords((r) => [r[0], r[1], r[2], r[1]]),
      ),
      "TL_DUPLICATE",
    );
  });

  it("TL_FRAME_DIGEST: a frame swapped or edited after capture", () => {
    expectCode(
      join_(trial, {
        frameBytes: (i) => (i === 1 ? Buffer.from("edited") : (trial.frames[i] ?? null)),
      }),
      "TL_FRAME_DIGEST",
    );
    expectCode(join_(trial, { frameBytes: (i) => trial.frames[2 - i] ?? null }), "TL_FRAME_DIGEST");
    expectCode(join_(trial, { frameBytes: () => null }), "TL_FRAME_DIGEST");
  });

  it("TL_ORDER: logBefore > logAfter within a frame", () => {
    expectCode(
      join_(
        trial,
        withRecords((r) => [r[0], { ...r[1], logBefore: r[2]?.logAfter }, r[2]]),
      ),
      "TL_ORDER",
    );
  });

  it("TL_ORDER: the next frame's logBefore is below this frame's logAfter", () => {
    expectCode(
      join_(
        trial,
        withRecords((r) => [r[0], r[1], { ...r[2], logBefore: r[0]?.logBefore }]),
      ),
      "TL_ORDER",
    );
  });

  it("TL_LOG_AHEAD: the log was truncated below a record's line count", () => {
    const truncated = Buffer.from(`${trial.log.toString().split("\n")[0]}\n`);
    expectCode(join_(trial, { log: truncated }), "TL_LOG_AHEAD");
    expectCode(join_(trial, { log: Buffer.alloc(0) }), "TL_LOG_AHEAD");
  });

  it("TL_LOG_PREFIX: a bad logBefore hash with a good logAfter hash", () => {
    const bad = "0".repeat(64);
    expectCode(
      join_(
        trial,
        withRecords((r) => [r[0], { ...r[1], logBefore: { lines: 1, prefixSha256: bad } }, r[2]]),
      ),
      "TL_LOG_PREFIX",
    );
  });

  it("TL_LOG_PREFIX: a good logBefore hash with a bad logAfter hash", () => {
    const bad = "0".repeat(64);
    expectCode(
      join_(
        trial,
        withRecords((r) => [r[0], { ...r[1], logAfter: { lines: 1, prefixSha256: bad } }, r[2]]),
      ),
      "TL_LOG_PREFIX",
    );
  });

  it("TL_LOG_PREFIX: a line edited, inserted, removed or reordered under the anchors", () => {
    const lines = trial.log.toString().split("\n");
    const edited = rewriteLine(trial.log, 1, (v) => {
      v.verdict = "verified";
    });
    expectCode(join_(trial, { log: edited }), "TL_LOG_PREFIX");
    expectCode(
      join_(trial, { log: Buffer.from([lines[0], lines[0], lines[1], ""].join("\n")) }),
      "TL_LOG_PREFIX",
    );
    expectCode(
      join_(trial, { log: Buffer.from([lines[1], lines[0], ""].join("\n")) }),
      "TL_LOG_PREFIX",
    );
  });

  it("a rewritten line that breaks both its prefix and the binding reports TL_LOG_PREFIX first", () => {
    const log = rewriteLine(trial.log, 1, (v) => {
      (v.request as Record<string, unknown>).runId = S;
    });
    expectCode(join_(trial, { log }), "TL_LOG_PREFIX");
  });

  describe("TL_LOG_BINDING: the mock demo's single shared log given as one run's log", () => {
    let shared: Buffer;
    beforeAll(async () => {
      shared = readFileSync((await mockDemo()).report.auditLog);
    }, 120_000);

    for (const binding of [
      { taskId: "df-s01", runId: "demo-df-s01" },
      { taskId: "df-s02", runId: "demo-df-s02" },
    ]) {
      it(`as ${binding.runId}'s log`, () => {
        expect(logLines(shared)).toHaveLength(4);
        const frame = Buffer.from("frame 0");
        const record = {
          schema: "myco.watch-timeline/1",
          runId: binding.runId,
          frame: 0,
          frameSha256: createHash("sha256").update(frame).digest("hex"),
          logBefore: currentAnchor(Buffer.alloc(0)),
          logAfter: currentAnchor(Buffer.alloc(0)),
        };
        const join = joinTimeline({
          binding,
          listedRuns: new Set(["demo-df-s01", "demo-df-s02"]),
          manifest: manifestOf([record]),
          frameCount: 1,
          frameBytes: () => frame,
          log: shared,
        });
        expectCode(join, "TL_LOG_BINDING");
      });
    }
  });

  it("TL_LOG_BINDING: another gate's verdict line in this trial's log (anchors re-recorded)", async () => {
    const shared: string[] = [];
    const other = await recordTrial(
      { taskId: "df-s02", runId: S },
      [{ call: { taskId: "df-s02", runId: S } }],
      { sharedLog: shared },
    );
    const mixed = Buffer.concat([trial.log, other.log]);
    expectCode(
      join_(trial, { log: mixed, manifest: manifestOf(reanchor(trial.records, mixed)) }),
      "TL_LOG_BINDING",
    );
  });

  it("TL_MALFORMED: a malformed line at or below the last pinned decision", () => {
    const lines = trial.log.toString().split("\n");
    const log = Buffer.from([lines[0], "{not json", lines[1], ""].join("\n"));
    const join = join_(trial, { log, manifest: manifestOf(reanchor(trial.records, log)) });
    expectCode(join, "TL_MALFORMED");
    // A malformed trailing line after the last decision (a write in progress) is fine.
    const tail = Buffer.concat([trial.log, Buffer.from("{not json\n")]);
    expect(pins(join_(trial, { log: tail }))).toEqual([0, 1]);
  });

  it("TL_CLOCK_SKEW: checkedAt goes backwards between consecutive decisions", () => {
    const log = rewriteLine(trial.log, 2, (v) => {
      v.checkedAt = "2026-01-01T00:00:00.000Z";
    });
    expectCode(
      join_(trial, { log, manifest: manifestOf(reanchor(trial.records, log)) }),
      "TL_CLOCK_SKEW",
    );
  });

  it("TL_NO_TIMELINE: no manifest, or a manifest that is a symlink or not a regular file", () => {
    expectCode(join_(trial, { manifest: { kind: "absent" } }), "TL_NO_TIMELINE");
    const dir = mkdtempSync(join(tmpdir(), "myco-timeline-file-"));
    expect(readManifest(join(dir, "timeline.jsonl"))).toEqual({ kind: "absent" });
    const real = join(dir, "real.jsonl");
    writeFileSync(real, manifestBytes(trial.records));
    expect(pins(join_(trial, { manifest: readManifest(real) }))).toEqual([0, 1]);
    symlinkSync(real, join(dir, "timeline.jsonl"));
    expect(readManifest(join(dir, "timeline.jsonl"))).toEqual({ kind: "absent" });
    mkdirSync(join(dir, "sub.jsonl"));
    expect(readManifest(join(dir, "sub.jsonl"))).toEqual({ kind: "absent" });
  });

  it("a manifest line still being written is not read yet", () => {
    const bytes = manifestBytes(trial.records);
    const partial: ManifestRead = parseManifest(Buffer.concat([bytes, Buffer.from('{"schema"')]));
    expect(partial).toEqual({
      kind: "records",
      records: JSON.parse(`[${bytes.toString().trim().split("\n").join(",")}]`),
    });
  });
});

describe("clock (RS-03)", () => {
  let trial: RecordedTrial;
  let honest: (number | null)[];
  beforeAll(async () => {
    trial = await recordTrial(R, [
      { frame: "a" },
      { call: OWN },
      { call: OWN },
      { frame: "b" },
      { straddle: "c", during: OWN },
      { frame: "d" },
      { call: OWN },
    ]);
    honest = pins(join_(trial));
    expect(honest).toEqual([0, 0, 1, 3]);
  });
  const shifted = (edit: (ms: number, ordinal: number) => number) => {
    const log = rewriteAll(trial.log, (v, ordinal) => {
      v.checkedAt = new Date(edit(Date.parse(v.checkedAt as string), ordinal)).toISOString();
    });
    return join_(trial, { log, manifest: manifestOf(reanchor(trial.records, log)) });
  };

  it("checkedAt shifted +1 h or -1 h: the same order and pins", () => {
    expect(pins(shifted((ms) => ms + 3_600_000))).toEqual(honest);
    expect(pins(shifted((ms) => ms - 3_600_000))).toEqual(honest);
  });

  it("checkedAt equal on all lines: the same order and pins", () => {
    expect(pins(shifted(() => Date.parse("2026-11-27T10:00:00Z")))).toEqual(honest);
  });

  it("checkedAt reversed: TL_CLOCK_SKEW, the join refused (so export is refused)", () => {
    expect(shifted((_ms, ordinal) => Date.parse("2026-11-27T10:00:00Z") - ordinal * 1000)).toEqual({
      joined: false,
      code: "TL_CLOCK_SKEW",
    });
  });
});

describe("the binding check on the gate's real line shapes (§1.2)", () => {
  it("an own-run verdict line holds; a foreign evidence ref breaks (a)", async () => {
    const trial = await recordTrial(R, [{ call: OWN }]);
    const line = logLines(trial.log)[0];
    const decision = line && parseLoggedDecision(line.bytes);
    expect(decision).not.toBeNull();
    if (!decision) return;
    expect(bindingHolds(decision, R)).toBe(true);
    expect(bindingHolds({ ...decision, evidenceRunIds: [S] }, R)).toBe(false);
    // (b): a foreign id on a line that is not a pre-evidence rejection.
    expect(bindingHolds({ ...decision, requestRunId: S }, R)).toBe(false);
    expect(
      bindingHolds(
        {
          ...decision,
          requestRunId: S,
          evidenceRunIds: [],
          hasOracle: false,
          verdict: "uncertain",
          accepted: false,
          reasonCodes: ["ASSIGNMENT_MISMATCH", "CLAIM_RECORDED", "CLAIM_RECORDED"],
        },
        R,
      ),
    ).toBe(false);
    // The exact pre-evidence shape holds; each single deviation from it breaks (b).
    const shape = {
      ...decision,
      requestRunId: S,
      evidenceRunIds: [],
      hasOracle: false,
      hasCheckpoints: false,
      hasCorrections: false,
      verdict: "uncertain" as const,
      accepted: false,
      reasonCodes: ["ASSIGNMENT_MISMATCH" as const, "CLAIM_RECORDED" as const],
    };
    expect(bindingHolds(shape, R)).toBe(true);
    for (const deviation of [
      { reasonCodes: ["STATE_MISSING" as const] },
      { reasonCodes: ["CLAIM_RECORDED" as const] },
      { reasonCodes: [] },
      { verdict: "refuted" as const },
      { accepted: true },
      { hasOracle: true },
      { hasCheckpoints: true },
      { hasCorrections: true },
      // §1.2 rule b: a pre-evidence rejection has no evidence refs, even ones naming the bound
      // run (which pass rule a on their own). #795 gap 2.
      { evidenceRunIds: [R.runId] },
    ])
      expect(bindingHolds({ ...shape, ...deviation }, R)).toBe(false);
  });

  it("a malformed line parses to null and is never a decision", () => {
    for (const bad of [
      "{",
      "[]",
      '{"verdict":"maybe"}',
      '{"verdict":"verified","accepted":true,"reasonCodes":["NOPE"],"evidenceRefs":[],"request":{},"checkedAt":"2026-11-27T00:00:00Z"}',
    ])
      expect(parseLoggedDecision(Buffer.from(bad))).toBeNull();
  });
});

describe("the mock demo keeps one in-memory log and timeline per bound trial (B1)", () => {
  let report: DemoReport;
  let frames: RenderedFrameSource;
  beforeAll(async () => {
    ({ report, frames } = await mockDemo());
  }, 120_000);

  const joinTrial = (trial: DemoTrial, log: Buffer = Buffer.from(trial.log, "utf8")) =>
    joinTimeline({
      binding: { taskId: trial.taskId, runId: trial.runId },
      listedRuns: new Set(report.trials.map((t) => t.runId)),
      manifest: manifestOf(trial.timeline),
      frameCount: frames.count(trial.runId),
      frameBytes: (i) => frames.read(trial.runId, i)?.bytes ?? null,
      log,
    });
  const trial = (runId: string): DemoTrial => {
    const found = report.trials.find((t) => t.runId === runId);
    if (found === undefined) throw new Error(`no trial ${runId}`);
    return found;
  };
  const row = (d: { call: number; verdict: string; reasonCodes: readonly string[] }) => [
    d.call,
    d.verdict,
    d.reasonCodes[0],
  ];

  it("one mock trial per bound gate; its log is exactly the lines that gate wrote", () => {
    expect(
      report.trials.map((t) => [
        t.provenance,
        t.taskId,
        t.runId,
        logLines(Buffer.from(t.log, "utf8")).length,
      ]),
    ).toEqual([
      ["mock", "df-s01", "demo-df-s01", 1],
      ["mock", "df-s02", "demo-df-s02", 3],
    ]);
    // The gates ran one at a time in trial order, so the per-trial logs laid end to end are
    // the shared log, byte for byte: nothing was re-serialized, dropped or attributed by name.
    expect(report.trials.map((t) => t.log).join("")).toBe(readFileSync(report.auditLog, "utf8"));
    for (const t of report.trials) {
      const lines = logLines(Buffer.from(t.log, "utf8"));
      for (const line of lines) {
        const decision = parseLoggedDecision(line.bytes);
        expect(decision).not.toBeNull();
        if (decision) expect(bindingHolds(decision, t)).toBe(true);
      }
    }
  });

  it("one timeline record per frame served, each hashing the served bytes", () => {
    for (const t of report.trials) {
      expect(t.timeline.length, t.runId).toBeGreaterThan(0);
      expect(t.timeline.length, t.runId).toBe(frames.count(t.runId));
      t.timeline.forEach((record, i) => {
        expect(record).toMatchObject({ schema: "myco.watch-timeline/1", runId: t.runId, frame: i });
        expect(record.frameSha256).toBe(sha256(frames.read(t.runId, i)?.bytes ?? Buffer.alloc(0)));
      });
    }
  });

  it("each trial's own log joins; every decision pins to the last frame, after the claim", () => {
    const s01 = trial("demo-df-s01");
    const s02 = trial("demo-df-s02");
    const a = joinTrial(s01);
    const b = joinTrial(s02);
    if (!a.joined || !b.joined) throw new Error("a demo trial did not join");
    expect(a.decisions.map(row)).toEqual([[1, "verified", "ORACLE_PASS"]]);
    expect(b.decisions.map(row)).toEqual([
      [1, "refuted", "ORACLE_FAIL"],
      [2, "uncertain", "ORACLE_INPUT_REJECTED"],
      [3, "uncertain", "ASSIGNMENT_MISMATCH"],
    ]);
    // The agent acted, then called the gate: every call came after the last capture.
    expect(a.decisions.map((d) => d.frame)).toEqual([s01.timeline.length - 1]);
    expect(b.decisions.map((d) => d.frame)).toEqual(Array(3).fill(s02.timeline.length - 1));
    expect([...a.frames, ...b.frames].every((f) => f.straddles.length === 0)).toBe(true);
  });

  it("df-s02's call naming df-s01's run is pinned on df-s02's timeline only, marked", () => {
    const s01 = trial("demo-df-s01");
    const s02 = trial("demo-df-s02");
    const a = joinTrial(s01);
    const b = joinTrial(s02);
    if (!a.joined || !b.joined) throw new Error("a demo trial did not join");
    const third = logLines(Buffer.from(s02.log, "utf8"))[2];
    expect(third && parseLoggedDecision(third.bytes)?.requestRunId).toBe("demo-df-s01");
    expect(b.decisions.map((d) => d.namedAnotherTrial)).toEqual([false, false, true]);
    expect(a.decisions).toHaveLength(1);
    expect(a.decisions.some((d) => d.namedAnotherTrial)).toBe(false);
  });

  it("a trial's timeline with the shared log or the other trial's log fails the binding check", () => {
    const shared = readFileSync(report.auditLog);
    const s01 = trial("demo-df-s01");
    const s02 = trial("demo-df-s02");
    for (const [t, log] of [
      [s01, shared],
      [s02, shared],
      [s01, Buffer.from(s02.log, "utf8")],
      [s02, Buffer.from(s01.log, "utf8")],
    ] as const)
      expect(joinTrial(t, log)).toEqual({ joined: false, code: "TL_LOG_BINDING" });
  });
});

describe("the mock demo records a frame only when the observer returns its bytes (#795 gap 5)", () => {
  // demo-df-s01's observer never returns a frame; demo-df-s02's returns one on odd steps only
  // (and only those reach its frame source). Nothing returned means no frame was captured.
  let report: DemoReport;
  let frames: RenderedFrameSource;
  const observed = new Map<string, number>();
  beforeAll(async () => {
    frames = renderedFrameSource(new Set(SCENARIOS.map((s) => s.runId)));
    report = await runMockDemo({
      outDir: mkdtempSync(join(tmpdir(), "myco-timeline-observer-")),
      onFrame: (runId, observation) => {
        const step = (observed.get(runId) ?? 0) + 1;
        observed.set(runId, step);
        if (runId === "demo-df-s01" || step % 2 === 0) return undefined;
        const svg = todoFrameSvg(observation, step);
        frames.push(runId, svg);
        return svg;
      },
    });
  }, 120_000);
  const trial = (runId: string): DemoTrial => {
    const found = report.trials.find((t) => t.runId === runId);
    if (found === undefined) throw new Error(`no trial ${runId}`);
    return found;
  };

  it("an observer that returns nothing for every action leaves the trial's timeline empty", () => {
    expect(observed.get("demo-df-s01")).toBeGreaterThan(0);
    expect(trial("demo-df-s01").timeline).toEqual([]);
    expect(frames.count("demo-df-s01")).toBe(0);
  });

  it("skipped captures leave no record: one record per returned frame, ordinals 0..n-1, and it joins", () => {
    const s02 = trial("demo-df-s02");
    const steps = observed.get("demo-df-s02") ?? 0;
    expect(steps).toBeGreaterThan(2);
    expect(s02.timeline).toHaveLength(Math.ceil(steps / 2));
    expect(s02.timeline).toHaveLength(frames.count("demo-df-s02"));
    s02.timeline.forEach((record, i) => {
      expect(record.frame).toBe(i);
      expect(record.frameSha256).toBe(
        sha256(frames.read("demo-df-s02", i)?.bytes ?? Buffer.alloc(0)),
      );
    });
    const join = joinTimeline({
      binding: { taskId: s02.taskId, runId: s02.runId },
      listedRuns: new Set(report.trials.map((t) => t.runId)),
      manifest: manifestOf(s02.timeline),
      frameCount: frames.count(s02.runId),
      frameBytes: (i) => frames.read(s02.runId, i)?.bytes ?? null,
      log: Buffer.from(s02.log, "utf8"),
    });
    expect(join.joined).toBe(true);
  });
});

describe("timeline.ts is pure and read-only (§2.8: what B2 lets the watch server import)", () => {
  const text = readFileSync(
    resolve(import.meta.dirname, "..", "..", "src", "watch", "timeline.ts"),
    "utf8",
  );

  it("imports only createHash from node:crypto, the gate's api module and the frame reader", () => {
    const imports = [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["../gate/api.ts", "./frames.ts", "node:crypto"]);
    const crypto = /import\s*\{([^}]*)\}\s*from\s*"node:crypto"/.exec(text)?.[1] ?? "";
    expect(
      crypto
        .split(",")
        .map((n) => n.trim().replace(/^type\s+/, ""))
        .filter(Boolean),
    ).toEqual(["createHash", "Hash"]);
    expect(text).not.toMatch(/\bprocess\.|\brequire\(|\bimport\(/);
  });

  it("has no write call, no process spawn and no write-mode open", () => {
    const writes =
      /(?<!\.)\b(writeFile|writeSync|appendFile|createWriteStream|mkdir|rmSync|rmdir|unlink|rename|truncate|chmod|chown|utimes|copyFile|symlink|link|cp|cpSync|spawn|exec|fork)\w*\s*\(|["']w\+?["']|O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND/;
    expect(writes.test(text)).toBe(false);
  });
});
