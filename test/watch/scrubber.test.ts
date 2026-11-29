/**
 * Replay scrubber (spec #589 build PR B2, issue #666): `GET /timeline/<run>` over a recorded
 * run directory, per-run decision logs, the MOCK watermark marks, and the route's security.
 *
 * A recorded run here is what a trusted harness leaves: PNG frames and `timeline.jsonl` in
 * `<root>/<runId>/`, and the run's own decision log written by a real gate bound to the trial.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseWatchArgs, WatchUsageError } from "../../src/watch/cli.ts";
import { directoryFrameSource, renderedFrameSource } from "../../src/watch/frames.ts";
import { todoFrameSvg } from "../../src/watch/render-frame.ts";
import { startWatchServer, type TimelineView, type WatchServer } from "../../src/watch/server.ts";
import { joinTimeline } from "../../src/watch/timeline.ts";
import { S02_ITEMS, tempRoot, todoStore, writeState } from "../gate/helpers.ts";
import { encodePng, MARKER, raw, tempDir, treeSnapshot } from "./helpers.ts";
import {
  manifestBytes,
  manifestOf,
  type RecordedTrial,
  recordTrial,
  STORE,
} from "./timeline-fixture.ts";

const TASK = "df-s02";
const RUN = "run-r";
const OTHER = "run-s";
const UNLISTED = "run-u";
const OWN = { taskId: TASK, runId: RUN, claim: `all saved ${MARKER}` };

const open: WatchServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

async function serve(opts: Parameters<typeof startWatchServer>[0]): Promise<WatchServer> {
  const server = await startWatchServer({ pollMs: 20, ...opts });
  open.push(server);
  return server;
}

/** A distinct 2x2 RGBA PNG per frame. */
function pngFrame(index: number): Buffer {
  const v = (index * 37) % 256;
  return encodePng({
    width: 2,
    height: 2,
    colorType: 6,
    raw: Buffer.from([0, v, 0, 0, 255, v, 255, 0, 255, 0, v, 0, 255, 255, v, 2, 3, 255]),
  });
}

interface RecordedDir {
  readonly root: string;
  readonly log: string;
  readonly trial: RecordedTrial;
}

/** Record a trial with a real bound gate and lay it out as a recorded run directory. */
async function recordedRun(
  steps: Parameters<typeof recordTrial>[1] = [
    { frame: "a" },
    { call: OWN },
    { frame: "b" },
    { call: { taskId: TASK, runId: OTHER, claim: "done" } },
    { frame: "c" },
    { call: OWN },
  ],
  runId = RUN,
): Promise<RecordedDir> {
  const trial = await recordTrial({ taskId: TASK, runId }, steps, { encode: pngFrame });
  const root = tempDir("myco-replay-run-");
  const dir = join(root, runId);
  mkdirSync(dir);
  for (const [i, bytes] of trial.frames.entries())
    writeFileSync(join(dir, `frame-${String(i).padStart(3, "0")}.png`), bytes);
  writeFileSync(join(dir, "timeline.jsonl"), manifestBytes(trial.records));
  const log = join(tempDir("myco-replay-log-"), `${runId}.jsonl`);
  writeFileSync(log, trial.log);
  return { root, log, trial };
}

async function timeline(server: WatchServer, runId: string): Promise<TimelineView> {
  const r = await raw(server.port, `/timeline/${runId}`);
  expect(r.status).toBe(200);
  return JSON.parse(r.body.toString("utf8")) as TimelineView;
}

/**
 * The lines an anchor covers, computed from the manifest records (not from the server's rule):
 * a line is covered when some record's `logAfter` prefix reaches it.
 */
function coveredLines(trial: RecordedTrial): number {
  return Math.max(0, ...trial.records.map((r) => r.logAfter.lines));
}

/** The B1 join of a recorded trial, as the reference for what the route must serve. */
function referenceJoin(trial: RecordedTrial) {
  const join = joinTimeline({
    binding: trial.binding,
    listedRuns: new Set([trial.binding.runId]),
    manifest: manifestOf(trial.records),
    frameCount: trial.frames.length,
    frameBytes: (i) => trial.frames[i] ?? null,
    log: trial.log,
  });
  if (!join.joined) throw new Error(`reference join failed: ${join.code}`);
  const covered = coveredLines(trial);
  return {
    decisions: join.decisions.filter((d) => d.ordinal <= covered),
    unanchored: join.decisions
      .filter((d) => d.ordinal > covered)
      .map((d) => ({ ordinal: d.ordinal, call: d.call })),
  };
}

/** A todo store where df-s02's items all persisted, so the bound gate answers `verified`. */
function verifiedRoot(runId: string): string {
  const root = tempRoot();
  writeState(root, runId, STORE, todoStore(S02_ITEMS));
  return root;
}

describe("GET /timeline/<run> (RS-04 on a recorded run)", () => {
  it("serves the join of the run's own log, frames and manifest: each decision on its frame", async () => {
    const rec = await recordedRun();
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    const view = await timeline(server, RUN);
    const reference = referenceJoin(rec.trial);
    expect(view.joined).toBe(true);
    expect(view.code).toBeNull();
    expect(view.frameCount).toBe(3);
    expect(view.decisions).toEqual(reference.decisions);
    expect(view.unanchored).toEqual(reference.unanchored);
    expect(view.decisions.map((d) => [d.call, d.verdict, d.frame, d.namedAnotherTrial])).toEqual([
      [1, "refuted", 0, false],
      [2, "uncertain", 1, true],
    ]);
    // Call 3 landed after the last capture: no anchor covers it, so it is not pinned.
    expect(view.unanchored).toEqual([{ ordinal: 3, call: 3 }]);
  });

  it("an unlisted run is refused by the route with the code only, even where the joiner would join it", async () => {
    // A listed run that has made no call yet (empty log), and beside it an unlisted run whose
    // directory holds an empty manifest and no frame. The joiner's TL_RUN looks at records
    // only, so for the unlisted run it would join (0 records, 0 frames, no line to bind).
    const quiet = await recordTrial({ taskId: TASK, runId: RUN }, [{ frame: "a" }], {
      encode: pngFrame,
    });
    const root = tempDir("myco-replay-unlisted-");
    mkdirSync(join(root, RUN));
    writeFileSync(join(root, RUN, "frame-000.png"), quiet.frames[0] as Buffer);
    writeFileSync(join(root, RUN, "timeline.jsonl"), manifestBytes(quiet.records));
    mkdirSync(join(root, UNLISTED));
    writeFileSync(join(root, UNLISTED, "timeline.jsonl"), "");
    const log = join(tempDir("myco-replay-log-"), "empty.jsonl");
    writeFileSync(log, "");
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: log,
      // A frame source that would serve the unlisted run: the route alone must refuse it.
      frames: directoryFrameSource(root, "per-run", new Set([RUN, UNLISTED])),
    });
    for (const id of [UNLISTED, OTHER, "x", `${RUN}x`]) {
      const r = await raw(server.port, `/timeline/${id}`);
      expect(r.status, id).toBe(404);
      expect(r.headers["content-type"], id).toBe("application/json; charset=utf-8");
      expect(r.body.toString("utf8"), id).toBe('{"code":"TL_RUN"}');
    }
    // The listed run is served as before.
    expect(await timeline(server, RUN)).toMatchObject({ runId: RUN, joined: true });
  });

  it("lines after the last capture are listed as unanchored: no frame, no verdict, never pinned", async () => {
    // Both calls are `verified`; the second lands after the last frame.
    const trial = await recordTrial(
      { taskId: TASK, runId: RUN },
      [{ frame: "a" }, { call: OWN }, { frame: "b" }, { call: OWN }],
      { encode: pngFrame, root: verifiedRoot(RUN) },
    );
    const root = tempDir("myco-replay-after-");
    mkdirSync(join(root, RUN));
    for (const [i, bytes] of trial.frames.entries())
      writeFileSync(join(root, RUN, `frame-${i}.png`), bytes);
    writeFileSync(join(root, RUN, "timeline.jsonl"), manifestBytes(trial.records));
    const log = join(tempDir("myco-replay-log-"), "log.jsonl");
    writeFileSync(log, trial.log);
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: log,
      frames: directoryFrameSource(root, "per-run", new Set([RUN])),
    });
    const view = await timeline(server, RUN);
    expect(coveredLines(trial)).toBe(1);
    expect(view.decisions.map((d) => [d.call, d.verdict, d.frame])).toEqual([[1, "verified", 0]]);
    expect(view.unanchored).toEqual([{ ordinal: 2, call: 2 }]);
    for (const d of view.unanchored) expect(Object.keys(d).sort()).toEqual(["call", "ordinal"]);
    expect(view.decisions.some((d) => d.frame === 1)).toBe(false);
    // The join itself pins call 2 to the last frame (B1's rule); the route must not serve that.
    const b1 = joinTimeline({
      binding: trial.binding,
      listedRuns: new Set([RUN]),
      manifest: manifestOf(trial.records),
      frameCount: 2,
      frameBytes: (i) => trial.frames[i] ?? null,
      log: trial.log,
    });
    expect(b1.joined && b1.decisions.map((d) => d.frame)).toEqual([0, 1]);
  });

  it("a line that lands during the last capture is covered by its logAfter: pinned, not unanchored", async () => {
    const trial = await recordTrial(
      { taskId: TASK, runId: RUN },
      [{ frame: "a" }, { call: OWN }, { straddle: "b", during: OWN }],
      { encode: pngFrame },
    );
    const root = tempDir("myco-replay-straddle-");
    mkdirSync(join(root, RUN));
    for (const [i, bytes] of trial.frames.entries())
      writeFileSync(join(root, RUN, `frame-${i}.png`), bytes);
    writeFileSync(join(root, RUN, "timeline.jsonl"), manifestBytes(trial.records));
    const log = join(tempDir("myco-replay-log-"), "log.jsonl");
    writeFileSync(log, trial.log);
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: log,
      frames: directoryFrameSource(root, "per-run", new Set([RUN])),
    });
    const view = await timeline(server, RUN);
    expect(view.decisions).toEqual(referenceJoin(trial).decisions);
    expect(view.decisions.map((d) => [d.call, d.frame])).toEqual([
      [1, 0],
      [2, 0],
    ]);
    expect(view.frames).toEqual([
      { frame: 0, straddles: [] },
      { frame: 1, straddles: [2] },
    ]);
    expect(view.unanchored).toEqual([]);
  });

  it("with no frame at all, no anchor exists: every line is unanchored, none before the first frame", async () => {
    const trial = await recordTrial({ taskId: TASK, runId: RUN }, [{ call: OWN }]);
    const root = tempDir("myco-replay-noframe-");
    mkdirSync(join(root, RUN));
    writeFileSync(join(root, RUN, "timeline.jsonl"), "");
    const log = join(tempDir("myco-replay-log-"), "log.jsonl");
    writeFileSync(log, trial.log);
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: log,
      frames: directoryFrameSource(root, "per-run", new Set([RUN])),
    });
    const view = await timeline(server, RUN);
    expect(view).toMatchObject({ joined: true, frameCount: 0, frames: [], decisions: [] });
    expect(view.unanchored).toEqual([{ ordinal: 1, call: 1 }]);
  });

  it("is machine-marked mock with the MOCK watermark; frames carry X-Myco-Mock; no run is real", async () => {
    const rec = await recordedRun();
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    const view = await timeline(server, RUN);
    expect(view.mock).toBe(true);
    expect(view.watermark).toBe("MOCK · NOT EVIDENCE");
    expect(server.state().realRuns).toEqual([]);
    for (let i = 0; i < 3; i += 1) {
      const frame = await raw(server.port, `/frames/${RUN}/${i}`);
      expect(frame.status).toBe(200);
      expect(frame.headers["x-myco-mock"]).toBe("1");
    }
  });

  it("carries closed fields only: no digest, path, claim, reason text or evidence ref", async () => {
    const rec = await recordedRun();
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    const body = (await raw(server.port, `/timeline/${RUN}`)).body.toString("utf8");
    expect(body).not.toContain(MARKER);
    expect(body).not.toMatch(/[0-9a-f]{64}/);
    expect(body).not.toContain(rec.root);
    expect(body).not.toContain(".myco-todo.json");
    for (const key of [
      "reasons",
      "evidenceRefs",
      "claim",
      "checkedAt",
      "frameSha256",
      "prefixSha256",
      "logBefore",
      "logAfter",
      "oracle",
      "family",
      "specSha256",
    ])
      expect(body).not.toContain(`"${key}"`);
    for (const record of rec.trial.records) {
      expect(body).not.toContain(record.frameSha256);
      expect(body).not.toContain(record.logAfter.prefixSha256);
    }
    const view = JSON.parse(body) as TimelineView;
    expect(Object.keys(view).sort()).toEqual(
      [
        "code",
        "decisions",
        "frameCount",
        "frames",
        "joined",
        "mock",
        "runId",
        "unanchored",
        "watermark",
      ].sort(),
    );
    expect(view.unanchored.length).toBeGreaterThan(0);
    for (const d of view.unanchored) expect(Object.keys(d).sort()).toEqual(["call", "ordinal"]);
    for (const f of view.frames) expect(Object.keys(f).sort()).toEqual(["frame", "straddles"]);
    for (const d of view.decisions)
      expect(Object.keys(d).sort()).toEqual(
        [
          "accepted",
          "call",
          "frame",
          "namedAnotherTrial",
          "ordinal",
          "reasonCodes",
          "verdict",
        ].sort(),
      );
  });

  it("an invalid join serves the code and pins nothing (frame edited after capture)", async () => {
    const rec = await recordedRun();
    writeFileSync(join(rec.root, RUN, "frame-001.png"), pngFrame(9));
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    const view = await timeline(server, RUN);
    expect(view).toMatchObject({
      joined: false,
      code: "TL_FRAME_DIGEST",
      decisions: [],
      unanchored: [],
      frames: [],
    });
    expect(view.mock).toBe(true);
  });

  it("a symlinked manifest is never followed (TL_NO_TIMELINE), and both ends stay unchanged", async () => {
    const rec = await recordedRun();
    const manifest = join(rec.root, RUN, "timeline.jsonl");
    const outside = tempDir();
    const elsewhere = join(outside, "real.jsonl");
    writeFileSync(elsewhere, readFileSync(manifest));
    unlinkSync(manifest);
    symlinkSync(elsewhere, manifest);
    const before = [treeSnapshot(rec.root), treeSnapshot(outside)];
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    for (let i = 0; i < 3; i += 1)
      expect(await timeline(server, RUN)).toMatchObject({
        joined: false,
        code: "TL_NO_TIMELINE",
        decisions: [],
        unanchored: [],
      });
    expect([treeSnapshot(rec.root), treeSnapshot(outside)]).toEqual(before);
  });

  it("no own log means no join: a plain log shared by two listed runs is no run's own log", async () => {
    const rec = await recordedRun();
    const server = await serve({
      runs: [RUN, OTHER],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN, OTHER])),
    });
    expect(await timeline(server, RUN)).toMatchObject({ joined: false, code: "TL_NO_TIMELINE" });
  });

  it("the binding needs the operator's task: with no single listed task the join is refused", async () => {
    const rec = await recordedRun();
    for (const tasks of [[], [TASK, "df-s01"]]) {
      const server = await serve({
        runs: [RUN],
        tasks,
        decisionLog: rec.log,
        frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
      });
      expect(await timeline(server, RUN)).toMatchObject({ joined: false, code: "TL_LOG_BINDING" });
    }
    // Even a log with no line to break the binding is refused without the operator's task.
    const quiet = await recordedRun([{ frame: "a" }, { frame: "b" }]);
    const server = await serve({
      runs: [RUN],
      tasks: [],
      decisionLog: quiet.log,
      frames: directoryFrameSource(quiet.root, "per-run", new Set([RUN])),
    });
    expect(await timeline(server, RUN)).toMatchObject({ joined: false, code: "TL_LOG_BINDING" });
  });

  it("per-run own logs: each run joins from its own log, and its live events come only from it", async () => {
    const r = await recordedRun();
    const s = await recordedRun(
      [{ frame: "x" }, { call: { taskId: TASK, runId: OTHER } }, { frame: "y" }],
      OTHER,
    );
    const root = tempDir("myco-replay-two-");
    for (const rec of [r, s]) {
      const runId = rec.trial.binding.runId;
      mkdirSync(join(root, runId));
      for (const [i, bytes] of rec.trial.frames.entries())
        writeFileSync(join(root, runId, `frame-${String(i).padStart(3, "0")}.png`), bytes);
      writeFileSync(join(root, runId, "timeline.jsonl"), manifestBytes(rec.trial.records));
    }
    const server = await serve({
      runs: [RUN, OTHER],
      tasks: [TASK],
      decisionLogs: new Map([
        [RUN, r.log],
        [OTHER, s.log],
      ]),
      frames: directoryFrameSource(root, "per-run", new Set([RUN, OTHER])),
    });
    const r1 = await timeline(server, RUN);
    expect(r1.decisions.map((d) => d.frame)).toEqual([0, 1]);
    expect(r1.unanchored.map((d) => d.call)).toEqual([3]);
    const s1 = await timeline(server, OTHER);
    expect(s1.decisions.map((d) => [d.verdict, d.frame])).toEqual([["refuted", 0]]);
    expect(s1.unanchored).toEqual([]);
    // r's call naming s is r's call: under per-run logs it is never shown under s.
    const events = server.state().events;
    expect(events.filter((e) => e.runId === OTHER)).toHaveLength(1);
    expect(events.filter((e) => e.runId === RUN)).toHaveLength(2);
  });

  it("per-run logs win over a plain log passed beside them: live events come from own logs only", async () => {
    // Verifier round 1, N2 (mutant V5). The CLI refuses the mix; an API caller can pass both.
    const r = await recordedRun();
    const s = await recordedRun(
      [{ frame: "x" }, { call: { taskId: TASK, runId: OTHER } }, { frame: "y" }],
      OTHER,
    );
    const busy = await recordedRun([{ call: OWN }, { call: OWN }, { call: OWN }, { call: OWN }]);
    // The plain log: four calls for run-r and run-s's one call. Neither run's own log.
    const plain = join(tempDir("myco-replay-plain-"), "shared.jsonl");
    writeFileSync(plain, Buffer.concat([busy.trial.log, s.trial.log]));
    const root = tempDir("myco-replay-mix-");
    mkdirSync(join(root, RUN));
    for (const [i, bytes] of r.trial.frames.entries())
      writeFileSync(join(root, RUN, `frame-${String(i).padStart(3, "0")}.png`), bytes);
    writeFileSync(join(root, RUN, "timeline.jsonl"), manifestBytes(r.trial.records));
    const server = await serve({
      runs: [RUN, OTHER],
      tasks: [TASK],
      decisionLog: plain,
      decisionLogs: new Map([[RUN, r.log]]),
      frames: directoryFrameSource(root, "per-run", new Set([RUN, OTHER])),
    });
    // run-r's two own calls only (not the plain log's four); run-s has no own log: nothing.
    const events = server.state().events;
    expect(events.map((e) => [e.runId, e.call])).toEqual([
      [RUN, 1],
      [RUN, 2],
    ]);
    expect(server.state().logPresent).toBe(true);
    // The join follows the same rule: run-r from its own log; run-s has none (TL_NO_TIMELINE).
    expect((await timeline(server, RUN)).decisions.map((d) => d.frame)).toEqual([0, 1]);
    expect(await timeline(server, OTHER)).toMatchObject({ joined: false, code: "TL_NO_TIMELINE" });
  });

  it("a run listed twice is one listed run: a plain log is still its own log", async () => {
    // Verifier round 1 nit: `--run a --run a` counted two runs, so the plain log was no run's
    // own log and the join was TL_NO_TIMELINE.
    const twice = parseWatchArgs(["--run", RUN, "--run", RUN, "--decision-log", "/x"]);
    expect(twice.runs).toEqual([RUN]);
    const rec = await recordedRun();
    const server = await serve({
      runs: [RUN, RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    expect(server.state().runs).toEqual([{ runId: RUN, frames: 3 }]);
    expect(await timeline(server, RUN)).toMatchObject({ joined: true, code: null });
  });

  it("a missing own log is an empty one; anything else unreadable at its path is refused", async () => {
    // Verifier round 1 nit. Frames captured before any call: no record counts a log line.
    const quiet = await recordedRun([{ frame: "a" }, { frame: "b" }]);
    const at = (log: string) =>
      serve({
        runs: [RUN],
        tasks: [TASK],
        decisionLog: log,
        frames: directoryFrameSource(quiet.root, "per-run", new Set([RUN])),
      });
    // The gate writes its log at its first decision: no file yet means no decision yet.
    const missing = join(tempDir("myco-replay-nolog-"), "audit.jsonl");
    expect(await timeline(await at(missing), RUN)).toMatchObject({
      joined: true,
      code: null,
      decisions: [],
      unanchored: [],
    });
    // Once a record counts a line, a missing log is behind it: TL_LOG_AHEAD.
    const busy = await recordedRun();
    unlinkSync(busy.log);
    const behind = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: busy.log,
      frames: directoryFrameSource(busy.root, "per-run", new Set([RUN])),
    });
    expect(await timeline(behind, RUN)).toMatchObject({ joined: false, code: "TL_LOG_AHEAD" });
    // Something at the path that is not a readable regular file is never read as empty, even
    // where an empty log would join: a directory, a symlink (to a real, empty log, and
    // dangling), and a file over the 16 MiB read cap.
    const base = tempDir("myco-replay-badlog-");
    const dir = join(base, "dir.jsonl");
    mkdirSync(dir);
    const link = join(base, "link.jsonl");
    symlinkSync(quiet.log, link);
    const dangling = join(base, "dangling.jsonl");
    symlinkSync(join(base, "nowhere.jsonl"), dangling);
    const big = join(base, "big.jsonl");
    writeFileSync(big, Buffer.alloc(16 * 1024 * 1024 + 1, 0x78));
    for (const path of [dir, link, dangling, big])
      expect(await timeline(await at(path), RUN), path).toMatchObject({
        joined: false,
        code: "TL_NO_TIMELINE",
        decisions: [],
        unanchored: [],
      });
  });

  // Verifier round 1, N1. A blocking open of a FIFO freezes the event loop, so each form runs
  // in a child (fifo-log-child.ts) killed after a hard limit. A helper there opens the FIFO's
  // write end after FIFO_UNBLOCK_MS: a blocking open shows as a start that slow, long before
  // the limit, so a regression fails in seconds instead of hanging. The child's /timeline
  // request is timed the same way (#824 nit 1): a blocking open in the join (readRegular
  // without O_NONBLOCK) waits for the helper too. A FIFO is not a log the page can show, so the
  // state says logPresent: false (#824 nit 2) and the page waits for the decision log.
  const FIFO_UNBLOCK_MS = 3000;
  it.each(["plain", "per-run"] as const)(
    "a FIFO as the %s decision log never hangs the server: it starts at once, answers at once, reads nothing, joins nothing",
    async (form) => {
      const rec = await recordedRun();
      const fifo = join(tempDir("myco-replay-fifo-"), "audit.jsonl");
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      const tsx = resolve(import.meta.dirname, "..", "..", "node_modules", ".bin", "tsx");
      const r = spawnSync(
        tsx,
        [join(import.meta.dirname, "fifo-log-child.ts"), form, fifo, rec.root, RUN, TASK],
        { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" },
      );
      expect(r.status, `child: signal ${String(r.signal)} ${r.stderr}`).toBe(0);
      const out = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
      expect(out.startMs as number).toBeLessThan(FIFO_UNBLOCK_MS - 1000);
      expect(typeof out.requestMs).toBe("number");
      expect(out.requestMs as number).toBeLessThan(FIFO_UNBLOCK_MS - 1000);
      expect(out).toMatchObject({
        logPresent: false,
        events: 0,
        status: 200,
        code: "TL_NO_TIMELINE",
      });
    },
    60_000,
  );

  it("logPresent is true only for a regular file at the log path, in both forms (#824 nit 2)", async () => {
    // A directory stands in for any non-regular file in-process (a FIFO needs the child above).
    const rec = await recordedRun();
    const base = tempDir("myco-replay-present-");
    const dir = join(base, "dir.jsonl");
    mkdirSync(dir);
    const empty = join(base, "empty.jsonl");
    writeFileSync(empty, "");
    const frames = directoryFrameSource(rec.root, "per-run", new Set([RUN]));
    const present = async (log: string) => {
      const plain = await serve({ runs: [RUN], tasks: [TASK], decisionLog: log, frames });
      const own = await serve({
        runs: [RUN],
        tasks: [TASK],
        decisionLogs: new Map([[RUN, log]]),
        frames,
      });
      return [plain.state().logPresent, own.state().logPresent];
    };
    expect(await present(dir)).toEqual([false, false]);
    // Control: an empty regular file is a log with no decision yet.
    expect(await present(empty)).toEqual([true, true]);
  });

  it("sealed layout: the manifest is read from captured/frames/timeline.jsonl", async () => {
    const trial = await recordTrial(
      { taskId: TASK, runId: RUN },
      [{ frame: "a" }, { call: OWN }, { frame: "b" }],
      { encode: pngFrame },
    );
    const vault = tempDir("myco-replay-vault-");
    const frames = join(vault, RUN, "captured", "frames");
    mkdirSync(frames, { recursive: true });
    for (const [i, bytes] of trial.frames.entries())
      writeFileSync(join(frames, `f${i}.png`), bytes);
    writeFileSync(join(frames, "timeline.jsonl"), manifestBytes(trial.records));
    const log = join(tempDir(), "log.jsonl");
    writeFileSync(log, trial.log);
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: log,
      frames: directoryFrameSource(vault, "sealed", new Set([RUN])),
    });
    const view = await timeline(server, RUN);
    expect(view).toMatchObject({ joined: true, mock: true, watermark: "MOCK · NOT EVIDENCE" });
    expect(view.decisions.map((d) => d.frame)).toEqual([0]);
    expect(view.unanchored).toEqual([]);
  });

  it("sealed layout: a symlinked captured/frames directory is never followed to a manifest", async () => {
    const trial = await recordTrial(
      { taskId: TASK, runId: RUN },
      [{ frame: "a" }, { call: OWN }, { frame: "b" }],
      { encode: pngFrame },
    );
    // The real manifest and frames live outside the vault; captured/frames points at them.
    const outside = tempDir("myco-replay-outside-");
    for (const [i, bytes] of trial.frames.entries())
      writeFileSync(join(outside, `f${i}.png`), bytes);
    writeFileSync(join(outside, "timeline.jsonl"), manifestBytes(trial.records));
    const vault = tempDir("myco-replay-vault-");
    mkdirSync(join(vault, RUN, "captured"), { recursive: true });
    symlinkSync(outside, join(vault, RUN, "captured", "frames"));
    const log = join(tempDir(), "log.jsonl");
    writeFileSync(log, trial.log);
    const before = treeSnapshot(outside);
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: log,
      frames: directoryFrameSource(vault, "sealed", new Set([RUN])),
    });
    expect(await timeline(server, RUN)).toMatchObject({
      joined: false,
      code: "TL_NO_TIMELINE",
      decisions: [],
      unanchored: [],
    });
    expect(treeSnapshot(outside)).toEqual(before);
  });

  it("rendered (demo) runs are mock and every rendered frame draws its own MOCK watermark", async () => {
    const frames = renderedFrameSource(new Set([RUN]));
    frames.push(
      RUN,
      todoFrameSvg({ stateVersion: 1, entryText: "", listRows: [], statusText: "" }, 1),
    );
    const server = await serve({ runs: [RUN], frames });
    expect(server.state().realRuns).toEqual([]);
    const view = await timeline(server, RUN);
    expect(view).toMatchObject({ mock: true, joined: false, code: "TL_NO_TIMELINE" });
    const frame = await raw(server.port, `/frames/${RUN}/0`);
    expect(frame.headers["x-myco-mock"]).toBe("1");
    expect(frame.body.toString("utf8")).toContain(">MOCK</text>");
    expect(frame.body.toString("utf8")).toContain("MOCK · NOT EVIDENCE");
  });
});

describe("the /timeline route keeps the watch security model (RS-13, B2 rows)", () => {
  it("read-only: a full scrub changes no byte under the run, the log or the manifest", async () => {
    const rec = await recordedRun();
    const before = [treeSnapshot(rec.root), readFileSync(rec.log)];
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    for (let i = 0; i < 5; i += 1) await timeline(server, RUN);
    for (let i = 0; i < 3; i += 1) await raw(server.port, `/frames/${RUN}/${i}`);
    expect(treeSnapshot(rec.root)).toEqual(before[0]);
    expect(readFileSync(rec.log)).toEqual(before[1]);
  });

  it("every non-GET method is 405; unlisted runs 404; traversal and encoded forms 400", async () => {
    const rec = await recordedRun();
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"]) {
      const r = await raw(server.port, `/timeline/${RUN}`, { method });
      expect(r.status, method).toBe(405);
    }
    expect((await raw(server.port, `/timeline/${OTHER}`)).status).toBe(404);
    expect((await raw(server.port, "/timeline/")).status).toBe(404);
    expect((await raw(server.port, `/timeline/${RUN}/0`)).status).toBe(404);
    for (const path of [
      "/timeline/..",
      "/timeline/../etc",
      `/timeline/${RUN}?x=1`,
      "/timeline/%2e%2e",
      `/timeline/${RUN}%2f..`,
      "/timeline\\..",
      `/timeline/./${RUN}`,
    ]) {
      const r = await raw(server.port, path);
      expect([400, 404], path).toContain(r.status);
      expect(r.body.toString("utf8")).not.toContain("decisions");
    }
    const r = await raw(server.port, `/timeline/${RUN}`, {
      headers: { origin: "http://evil.test" },
    });
    expect(r.status).toBe(403);
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("the response is bounded: at most maxEvents decisions, pinned and unanchored together", async () => {
    const calls = (n: number) => Array.from({ length: n }, () => ({ call: OWN }));
    const pinned = await recordedRun([{ frame: "a" }, ...calls(6), { frame: "b" }]);
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      maxEvents: 4,
      decisionLog: pinned.log,
      frames: directoryFrameSource(pinned.root, "per-run", new Set([RUN])),
    });
    const view = await timeline(server, RUN);
    expect(view.decisions.map((d) => d.call)).toEqual([3, 4, 5, 6]);
    expect(view.unanchored).toEqual([]);
    const mixed = await recordedRun([{ frame: "a" }, ...calls(3), { frame: "b" }, ...calls(3)]);
    const server2 = await serve({
      runs: [RUN],
      tasks: [TASK],
      maxEvents: 4,
      decisionLog: mixed.log,
      frames: directoryFrameSource(mixed.root, "per-run", new Set([RUN])),
    });
    const view2 = await timeline(server2, RUN);
    expect(view2.decisions.map((d) => d.call)).toEqual([3]);
    expect(view2.unanchored.map((d) => d.call)).toEqual([4, 5, 6]);
    // More unanchored lines than the cap: the cap holds for them too (the latest four).
    const tail = await recordedRun([{ frame: "a" }, ...calls(1), { frame: "b" }, ...calls(5)]);
    const server3 = await serve({
      runs: [RUN],
      tasks: [TASK],
      maxEvents: 4,
      decisionLog: tail.log,
      frames: directoryFrameSource(tail.root, "per-run", new Set([RUN])),
    });
    const view3 = await timeline(server3, RUN);
    expect(view3.decisions).toEqual([]);
    expect(view3.unanchored.map((d) => d.call)).toEqual([3, 4, 5, 6]);
  });

  it("one listening socket: the server adds exactly one, and src/watch/ has no other listen", async () => {
    const listeners = () =>
      process.getActiveResourcesInfo().filter((kind) => kind === "TCPServerWrap").length;
    const before = listeners();
    const rec = await recordedRun();
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    await timeline(server, RUN);
    expect(listeners()).toBe(before + 1);
    const dir = resolve(import.meta.dirname, "..", "..", "src", "watch");
    const listens: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(join(dir, file), "utf8");
      for (const m of text.matchAll(/\.listen\(|createServer\(|node:dgram|WebSocket|node:tls/g))
        listens.push(`${file}: ${m[0]}`);
    }
    expect(listens.sort()).toEqual(["server.ts: .listen(", "server.ts: createServer("]);
  });

  it("docs/gate/watch.md carries the B2 text of its six rows and the Limits addition (§2.8)", () => {
    const doc = readFileSync(
      resolve(import.meta.dirname, "..", "..", "docs", "gate", "watch.md"),
      "utf8",
    );
    const rows = new Map(
      [...doc.matchAll(/^\| ([^|]+?) \| (.+)$/gm)].map((m) => [m[1] as string, m[2] as string]),
    );
    const model = [
      "Loopback only",
      "No DNS rebinding",
      "No CORS",
      "Read-only",
      "No handle on the gate",
      "Passive",
      "No path traversal",
      "Frame redaction",
      "Bounded memory",
      "Redaction by allowlist",
      "Page hardening",
    ];
    for (const name of model) expect(rows.has(name), name).toBe(true);
    const b2: Record<string, readonly string[]> = {
      "Read-only": ["`/timeline/<run>`", "405 before routing", "reads no body"],
      "No handle on the gate": [
        "one log path per listed run (`--decision-log <file>`, or `--decision-log <runId>=<file>` with several runs), a frame source, the timeline manifest beside the frames",
        "`src/watch/timeline.ts`",
        "`node:crypto`'s `createHash` only (no key, no HMAC, no random)",
        "no vault or secret-file import",
      ],
      Passive: [
        "The logs, the frames and the timeline manifest (`timeline.jsonl`) are opened `O_RDONLY \\| O_NOFOLLOW`",
      ],
      "No path traversal": [
        "`/timeline/<run>` takes only a listed run id",
        "`timeline.jsonl`",
        "`TL_NO_TIMELINE`",
        '`{"code":"TL_RUN"}`',
      ],
      "Bounded memory": ["4 KiB per line", "`TimelineView`", "`maxEvents`"],
      "Redaction by allowlist": [
        "`TimelineView`",
        "No `frameSha256`, no `prefixSha256`, no digest",
        "`unanchored`",
      ],
    };
    for (const [name, texts] of Object.entries(b2))
      for (const text of texts) expect(rows.get(name), `${name}: ${text}`).toContain(text);
    // The rows that hold unchanged gain no replay text.
    for (const name of ["Loopback only", "No DNS rebinding", "No CORS", "Page hardening"])
      expect(rows.get(name), name).not.toContain("timeline");
    const limits = doc.slice(doc.indexOf("### Limits"));
    expect(limits).toContain("attributes by the gate's binding instead (spec #589 §1.2)");
    expect(limits).toContain("needs each run's own log");
  });
});

describe("myco watch --decision-log <runId>=<file> (per-run own logs)", () => {
  const base = ["--run", RUN, "--run", OTHER];
  it("parses one own log per listed run", () => {
    const args = parseWatchArgs([
      ...base,
      "--decision-log",
      `${RUN}=/a.jsonl`,
      "--decision-log",
      `${OTHER}=/b.jsonl`,
    ]);
    expect([...(args.decisionLogs ?? new Map())]).toEqual([
      [RUN, "/a.jsonl"],
      [OTHER, "/b.jsonl"],
    ]);
    expect(args.decisionLog).toBeUndefined();
  });

  it("a plain --decision-log is unchanged", () => {
    const args = parseWatchArgs([...base, "--decision-log", "/x.jsonl"]);
    expect(args.decisionLog).toBe("/x.jsonl");
    expect(args.decisionLogs).toBeUndefined();
  });

  it("refuses a run's log twice, a shared path, mixed forms, and two plain logs", () => {
    for (const argv of [
      [...base, "--decision-log", `${RUN}=/a`, "--decision-log", `${RUN}=/b`],
      [...base, "--decision-log", `${RUN}=/a`, "--decision-log", `${OTHER}=/a`],
      [...base, "--decision-log", `${RUN}=/a`, "--decision-log", "/b"],
      [...base, "--decision-log", "/a", "--decision-log", "/b"],
      ["--demo", "todo-items", "--decision-log", "/a"],
    ])
      expect(() => parseWatchArgs(argv), argv.join(" ")).toThrow(WatchUsageError);
  });

  it("the server refuses a per-run log for a run that is not listed", async () => {
    await expect(
      startWatchServer({ runs: [RUN], decisionLogs: new Map([[OTHER, "/x"]]) }),
    ).rejects.toThrow();
  });

  it("frame digests in the manifest are sha256 of the captured bytes (as served raw)", async () => {
    const rec = await recordedRun();
    const record = rec.trial.records[0];
    const bytes = readFileSync(join(rec.root, RUN, "frame-000.png"));
    expect(record?.frameSha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  });
});
