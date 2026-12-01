/**
 * Issue #1019 (R8, demo check pieces 3 and 5): a mock demo run is recorded, replayed with every
 * decision pinned, verified with its own decision log, and exported as a MOCK clip, through the
 * documented commands (docs/gate/replay.md, "Record, replay, verify and export a demo run"):
 *
 *   myco-gate demo --transport mock --family calc-multi-step --out $OUT
 *   myco watch --demo-frames $OUT/replay --run <run> --task <task> --decision-log <run's own log>
 *   myco verify <run> --task <task> --mock-evidence $OUT/evidence ... --decision-log <own log>
 *   myco clip export --run <run> --task <task> --from 0 --to <n> --decision-log <own log>
 *                    --demo-frames $OUT/replay --out clip.gif
 *
 * Each step fails closed on a missing or mismatched timeline, frame or log. Every output stays
 * MOCK (watermark band, `mock: true`), never evidence. No VM, no model, no network: the demo's
 * gates are real gate processes over the mock transport, as in `test/gate/cli.test.ts`.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AppState } from "../../src/core/state.ts";
import { main as gateMain } from "../../src/gate/cli.ts";
import { MS_TASK_ID } from "../../src/gate/multistep-demo.ts";
import { SHAPES_ONLY } from "../../src/proof/identity.ts";
import { verifyMain } from "../../src/verify-run/cli.ts";
import { parseWatchArgs, startFromArgs } from "../../src/watch/cli.ts";
import {
  BAND_H,
  type BandFields,
  bandIds,
  drawBand,
  MOCK_RED,
  watermarkMask,
} from "../../src/watch/clip/band.ts";
import { clipMain } from "../../src/watch/clip/cli.ts";
import { demoPlan, startWatchDemo } from "../../src/watch/demo.ts";
import {
  DEMO_FRAMES_FILE,
  type DemoFrameRecord,
  demoFrameName,
  isDemoFrameRecord,
  parseDemoFrames,
  recordedDemoFrameSource,
  renderDemoFrame,
} from "../../src/watch/demo-frames.ts";
import { DemoFrameRecorder, gridView, todoView } from "../../src/watch/demo-record.ts";
import { TIMELINE_FILE } from "../../src/watch/frames.ts";
import { gridFrameSvg, todoFrameSvg } from "../../src/watch/render-frame.ts";
import { MOCK_BAND } from "../../src/watch/run-trust.ts";
import { hostNeedles, servableFrame } from "../../src/watch/sanitize-frame.ts";
import type { TimelineView, WatchServer } from "../../src/watch/server.ts";
import { decodeGif } from "./gif-decode.ts";
import { raw, tempDir } from "./helpers.ts";

const RUN = "ms-slip-then-repair-retry";
const OTHER = "ms-clean-retry";
const LOG = "gate-decisions.jsonl";

function capture() {
  let out = "";
  let err = "";
  const sink = (append: (s: string) => void) =>
    new Writable({
      write(chunk, _enc, done) {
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

/** `myco-gate demo --transport mock [--family f] --out <dir>`, in process; returns the exit. */
async function recordDemo(family: "todo-items" | "calc-multi-step", out: string) {
  const io = capture();
  const code = await gateMain(["demo", "--transport", "mock", "--family", family, "--out", out], {
    stdin: Readable.from([]),
    ...io.io,
  });
  return { code, out: io.out(), err: io.err() };
}

const open: WatchServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

/** `myco watch --demo-frames <root> --run <run> --task <task> --decision-log <log>`. */
async function replay(
  root: string,
  runId: string,
  taskId: string,
  log: string,
  flag = "--demo-frames",
): Promise<WatchServer> {
  const args = parseWatchArgs([
    flag,
    root,
    "--run",
    runId,
    "--task",
    taskId,
    "--decision-log",
    log,
    "--port",
    "0",
  ]);
  const { server } = await startFromArgs(args, capture().io.stdout);
  open.push(server);
  return server;
}

async function timeline(server: WatchServer, runId: string): Promise<TimelineView> {
  const r = await raw(server.port, `/timeline/${runId}`);
  expect(r.status).toBe(200);
  return JSON.parse(r.body.toString("utf8")) as TimelineView;
}

/** `myco clip export … --demo-frames <root> --out <new file> --json`; the file, if written. */
function exportClip(root: string, runId: string, taskId: string, log: string, to: number) {
  const out = join(tempDir("myco-demo-clip-out-"), "clip.gif");
  const io = capture();
  const code = clipMain(
    [
      "export",
      "--run",
      runId,
      "--task",
      taskId,
      "--from",
      "0",
      "--to",
      String(to),
      "--decision-log",
      log,
      "--demo-frames",
      root,
      "--out",
      out,
      "--json",
    ],
    io.io,
  );
  return {
    code,
    json: JSON.parse(io.out().trim() || "{}") as Record<string, unknown>,
    gif: existsSync(out) ? readFileSync(out) : null,
  };
}

const lines = (path: string): string[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "");

/** A copy of a recorded replay directory, to tamper with. */
function copyOf(root: string): string {
  const copy = join(tempDir("myco-demo-replay-copy-"), "replay");
  cpSync(root, copy, { recursive: true });
  return copy;
}

let calcOut: string;
let calcReplay: string;
const ownLog = (root: string, runId: string) => join(root, runId, LOG);

beforeAll(async () => {
  calcOut = tempDir("myco-demo-record-calc-");
  const recorded = await recordDemo("calc-multi-step", calcOut);
  expect(recorded.code, recorded.err).toBe(0);
  expect(recorded.out).toContain("DEMO: PASS");
  calcReplay = join(calcOut, "replay");
}, 180_000);

describe("record: myco-gate demo writes each run's frames, timeline and own log (#1019 item 1)", () => {
  it("every run has its SVG frames, the records they were drawn from, its manifest and its log", () => {
    const runs = demoPlan("calc-multi-step").runs;
    expect(readdirSync(calcReplay).sort()).toEqual([...runs].sort());
    let joinedLogs = "";
    for (const runId of runs) {
      const dir = join(calcReplay, runId);
      const records = lines(join(dir, DEMO_FRAMES_FILE)).map((l) => JSON.parse(l) as unknown);
      const manifest = lines(join(dir, TIMELINE_FILE));
      const svgs = readdirSync(dir).filter((n) => n.endsWith(".svg"));
      expect(records.length, runId).toBeGreaterThan(2);
      expect(manifest, runId).toHaveLength(records.length);
      expect(svgs, runId).toEqual(records.map((_, i) => demoFrameName(i)));
      records.forEach((record, i) => {
        expect(isDemoFrameRecord(record), `${runId} ${i}`).toBe(true);
        const svg = readFileSync(join(dir, demoFrameName(i)), "utf8");
        // The file is exactly what the renderer draws from the record: a MOCK frame.
        expect(svg).toBe(renderDemoFrame(record));
        expect(svg).toContain(MOCK_BAND);
      });
      // The run's own log: only its own bound gate's lines (§1.2).
      const own = lines(ownLog(calcReplay, runId));
      expect(own.length, runId).toBeGreaterThan(0);
      for (const line of own) expect(JSON.parse(line).request.runId).toBe(runId);
      joinedLogs += readFileSync(ownLog(calcReplay, runId), "utf8");
    }
    // The own logs split the shared log, nothing added and nothing lost.
    expect(joinedLogs).toBe(readFileSync(join(calcOut, LOG), "utf8"));
  });
});

describe("replay: myco watch --demo-frames joins the recorded run, every decision pinned", () => {
  it("done, REFUTED, retry, VERIFIED: both calls pinned to frames, none unanchored, MOCK", async () => {
    const server = await replay(calcReplay, RUN, MS_TASK_ID, ownLog(calcReplay, RUN));
    const v = await timeline(server, RUN);
    expect(v.joined).toBe(true);
    expect(v.code).toBeNull();
    expect(v.mock).toBe(true);
    expect(v.watermark).toBe(MOCK_BAND);
    expect(v.frameCount).toBe(lines(join(calcReplay, RUN, DEMO_FRAMES_FILE)).length);
    expect(v.unanchored).toEqual([]);
    expect(v.decisions.map((d) => [d.call, d.verdict, d.accepted])).toEqual([
      [1, "refuted", false],
      [2, "verified", true],
    ]);
    const [call1, call2] = v.decisions;
    expect(call1?.reasonCodes).toEqual(expect.arrayContaining(["ORACLE_FAIL", "TARGET_MISMATCH"]));
    expect(call2?.reasonCodes).toContain("ORACLE_PASS");
    expect(call1?.frame).toEqual(expect.any(Number));
    expect(call2?.frame).toEqual(expect.any(Number));
    expect(call1?.frame as number).toBeLessThan(call2?.frame as number);
    expect(call2?.frame as number).toBeLessThan(v.frameCount - 1);
  });

  it("serves exactly the recorded frames, MOCK-marked, and /clip renders a MOCK GIF", async () => {
    const server = await replay(calcReplay, RUN, MS_TASK_ID, ownLog(calcReplay, RUN));
    const count = lines(join(calcReplay, RUN, DEMO_FRAMES_FILE)).length;
    for (let i = 0; i < count; i += 1) {
      const f = await raw(server.port, `/frames/${RUN}/${i}`);
      expect(f.status, `frame ${i}`).toBe(200);
      expect(f.headers["x-myco-mock"]).toBe("1");
      expect(f.body.equals(readFileSync(join(calcReplay, RUN, demoFrameName(i))))).toBe(true);
    }
    const clip = await raw(server.port, `/clip/${RUN}/0/${count - 1}.gif`);
    expect(clip.status).toBe(200);
    expect(clip.headers["x-myco-mock"]).toBe("1");
    expect(clip.body.subarray(0, 6).toString("latin1")).toBe("GIF89a");
  });

  it("every recorded run joins from its own log with nothing unanchored", async () => {
    for (const runId of demoPlan("calc-multi-step").runs) {
      const server = await replay(calcReplay, runId, MS_TASK_ID, ownLog(calcReplay, runId));
      const v = await timeline(server, runId);
      expect(v.joined, runId).toBe(true);
      expect(v.unanchored, runId).toEqual([]);
      expect(v.decisions.length, runId).toBe(lines(ownLog(calcReplay, runId)).length);
      for (const d of v.decisions) expect(d.frame, `${runId} call ${d.call}`).not.toBeNull();
    }
  }, 60_000);
});

describe("verify: myco verify --decision-log with the run's own log binds", () => {
  const verifyArgs = (log: string) => [
    RUN,
    "--task",
    MS_TASK_ID,
    "--mock-evidence",
    join(calcOut, "evidence"),
    "--tasks",
    join(calcOut, "tasks.json"),
    "--no-builtin",
    "--decision-log",
    log,
    "--json",
  ];

  it("binds: verified, no verify code, both logged calls recomputed, mock", async () => {
    const io = capture();
    const code = await verifyMain(verifyArgs(ownLog(calcReplay, RUN)), io.io);
    const result = JSON.parse(io.out());
    expect(code).toBe(0);
    expect(result.verdict).toBe("verified");
    expect(result.verifyCodes).toEqual([]);
    expect(result.calls).toHaveLength(2);
    expect(result.trust).toBe("mock");
    expect(result.simulated).toBe(true);
  });

  it("fails closed on the shared log or another run's own log (VERIFY_LOG_BINDING)", async () => {
    for (const log of [join(calcOut, LOG), ownLog(calcReplay, OTHER)]) {
      const io = capture();
      const code = await verifyMain(verifyArgs(log), io.io);
      const result = JSON.parse(io.out());
      expect(code).toBe(2);
      expect(result.verdict).toBe("uncertain");
      expect(result.verifyCodes).toEqual(["VERIFY_LOG_BINDING"]);
    }
  });
});

describe("export: myco clip export --demo-frames writes the MOCK GIF (#1019 item 2)", () => {
  it("every frame carries the watermark and its band pins REFUTED, then VERIFIED, as the replay does", async () => {
    const server = await replay(calcReplay, RUN, MS_TASK_ID, ownLog(calcReplay, RUN));
    const v = await timeline(server, RUN);
    const total = v.frameCount;
    const clip = exportClip(calcReplay, RUN, MS_TASK_ID, ownLog(calcReplay, RUN), total - 1);
    expect(clip.code).toBe(0);
    expect(clip.json).toMatchObject({
      schema: "myco.clip-export/1",
      ok: true,
      mock: true,
      evidence: false,
      watermark: MOCK_BAND,
      frames: total + 1,
    });
    const gif = decodeGif(clip.gif ?? Buffer.alloc(0));
    expect(gif.frames).toHaveLength(total + 1);
    const width = gif.width;
    const contentH = gif.height - BAND_H;
    const mask = watermarkMask(width, contentH);
    const ids = bandIds(RUN, MS_TASK_ID, total, width, SHAPES_ONLY);
    if (ids === null) throw new Error("band line 1 does not fit");
    const verdicts: (string | null)[] = [];
    gif.frames.forEach((frame, i) => {
      const f = Math.min(i, total - 1);
      for (let p = 0; p < mask.length; p += 1)
        if (mask[p] === 1) expect(frame.pixels[p], `frame ${i} pixel ${p}`).toBe(MOCK_RED);
      // The decision the replay pins at or before this frame (both calls are pinned).
      const d = [...v.decisions].reverse().find((x) => x.frame !== null && x.frame <= f) ?? null;
      verdicts.push(d?.verdict ?? null);
      const fields: BandFields = {
        run: ids.run,
        task: ids.task,
        frame: f,
        frames: total,
        decision:
          d === null ? null : { call: d.call, verdict: d.verdict, reasonCodes: d.reasonCodes },
      };
      const px = new Uint8Array(width * (contentH + BAND_H));
      drawBand(px, width, contentH, fields);
      expect(
        Buffer.from(frame.pixels.subarray(width * contentH)).equals(
          Buffer.from(px.subarray(width * contentH)),
        ),
        `band of frame ${i}`,
      ).toBe(true);
    });
    // The story the clip tells, frame by frame: no decision yet, REFUTED, then VERIFIED.
    const story = verdicts.filter((x, i) => i === 0 || x !== verdicts[i - 1]);
    expect(story).toEqual([null, "refuted", "verified"]);
  });
});

describe("fails closed on a missing or mismatched timeline, frame or log", () => {
  /** The replay's join code and the clip's answer for a tampered copy. */
  async function both(root: string, log = ownLog(root, RUN)) {
    const server = await replay(root, RUN, MS_TASK_ID, log);
    const v = await timeline(server, RUN);
    const total = lines(join(calcReplay, RUN, DEMO_FRAMES_FILE)).length;
    const clip = exportClip(root, RUN, MS_TASK_ID, log, total - 1);
    return { v, clip };
  }

  function expectRefused(r: Awaited<ReturnType<typeof both>>, code: string) {
    expect(r.v.joined).toBe(false);
    expect(r.v.code).toBe(code);
    expect(r.v.decisions).toEqual([]);
    expect(r.clip.code).toBe(1);
    expect(r.clip.json).toEqual({ ok: false, code: "CLIP_TIMELINE" });
    expect(r.clip.gif).toBeNull();
  }

  it("a missing timeline manifest: TL_NO_TIMELINE, CLIP_TIMELINE, nothing written", async () => {
    const root = copyOf(calcReplay);
    rmSync(join(root, RUN, TIMELINE_FILE));
    expectRefused(await both(root), "TL_NO_TIMELINE");
  });

  it("a manifest whose frame digest does not match: TL_FRAME_DIGEST, CLIP_TIMELINE", async () => {
    const root = copyOf(calcReplay);
    const path = join(root, RUN, TIMELINE_FILE);
    const records = lines(path).map((l) => JSON.parse(l));
    records[0].frameSha256 = "0".repeat(64);
    writeFileSync(path, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
    expectRefused(await both(root), "TL_FRAME_DIGEST");
  });

  it("a manifest missing a frame's record: TL_GAP, CLIP_TIMELINE", async () => {
    const root = copyOf(calcReplay);
    const path = join(root, RUN, TIMELINE_FILE);
    writeFileSync(path, `${lines(path).slice(0, -1).join("\n")}\n`);
    expectRefused(await both(root), "TL_GAP");
  });

  it("an edited SVG frame is never shown or exported: TL_FRAME_DIGEST, its frame 404", async () => {
    const root = copyOf(calcReplay);
    const path = join(root, RUN, demoFrameName(3));
    writeFileSync(path, readFileSync(path, "utf8").replace("mock · step", "mock · stop"));
    const r = await both(root);
    expectRefused(r, "TL_FRAME_DIGEST");
    const server = open.at(-1) as WatchServer;
    expect((await raw(server.port, `/frames/${RUN}/3`)).status).toBe(404);
    expect((await raw(server.port, `/frames/${RUN}/2`)).status).toBe(200);
  });

  it("an edited record (its SVG left as recorded) is refused: TL_FRAME_DIGEST", async () => {
    const root = copyOf(calcReplay);
    const path = join(root, RUN, DEMO_FRAMES_FILE);
    const records = lines(path).map((l) => JSON.parse(l) as DemoFrameRecord);
    records[2] = { ...(records[2] as DemoFrameRecord), step: 99 };
    writeFileSync(path, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
    expectRefused(await both(root), "TL_FRAME_DIGEST");
  });

  it("a record and its SVG edited together still fail the manifest: TL_FRAME_DIGEST", async () => {
    const root = copyOf(calcReplay);
    const path = join(root, RUN, DEMO_FRAMES_FILE);
    const records = lines(path).map((l) => JSON.parse(l) as DemoFrameRecord);
    const edited = { ...(records[2] as DemoFrameRecord), step: 99 };
    records[2] = edited;
    writeFileSync(path, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
    writeFileSync(join(root, RUN, demoFrameName(2)), renderDemoFrame(edited) ?? "");
    expectRefused(await both(root), "TL_FRAME_DIGEST");
  });

  it("a missing record list leaves no frame: TL_GAP, CLIP_TIMELINE", async () => {
    const root = copyOf(calcReplay);
    rmSync(join(root, RUN, DEMO_FRAMES_FILE));
    expectRefused(await both(root), "TL_GAP");
  });

  it("an SVG frame swapped for a symbolic link to the same bytes is refused", async () => {
    const root = copyOf(calcReplay);
    const path = join(root, RUN, demoFrameName(1));
    const elsewhere = join(tempDir("myco-demo-link-"), "frame.svg");
    writeFileSync(elsewhere, readFileSync(path));
    rmSync(path);
    symlinkSync(elsewhere, path);
    expectRefused(await both(root), "TL_FRAME_DIGEST");
  });

  it("another run's own log is not this run's: no join, CLIP_TIMELINE", async () => {
    const r = await both(calcReplay, ownLog(calcReplay, OTHER));
    expect(r.v.joined).toBe(false);
    // The manifest's anchors count this run's own log: the other run's shorter log is behind.
    expect(r.v.code).toBe("TL_LOG_AHEAD");
    expect(r.clip.json).toEqual({ ok: false, code: "CLIP_TIMELINE" });
    expect(r.clip.gif).toBeNull();
  });

  it("the shared log is not the run's own log: no join, CLIP_TIMELINE", async () => {
    const r = await both(calcReplay, join(calcOut, LOG));
    expect(r.v.joined).toBe(false);
    // This run's lines come first in the shared log, so the anchors hold; the other runs'
    // lines after them cannot come from this run's gate.
    expect(r.v.code).toBe("TL_LOG_BINDING");
    expect(r.clip.json).toEqual({ ok: false, code: "CLIP_TIMELINE" });
    expect(r.clip.gif).toBeNull();
  });

  it("the recorded SVG files are never read as file frames (--frames lists PNG only)", async () => {
    const server = await replay(calcReplay, RUN, MS_TASK_ID, ownLog(calcReplay, RUN), "--frames");
    const v = await timeline(server, RUN);
    expect(v.joined).toBe(false);
    expect(v.frameCount).toBe(0);
    expect((await raw(server.port, `/frames/${RUN}/0`)).status).toBe(404);
  });
});

describe("the todo demo records too, and myco watch --demo writes the frames it serves", () => {
  it("myco-gate demo (todo-items) writes both runs; a run replays joined and exports", async () => {
    const out = tempDir("myco-demo-record-todo-");
    const recorded = await recordDemo("todo-items", out);
    expect(recorded.code, recorded.err).toBe(0);
    const root = join(out, "replay");
    expect(readdirSync(root).sort()).toEqual(["demo-df-s01", "demo-df-s02"]);
    const runId = "demo-df-s02";
    const server = await replay(root, runId, "df-s02", ownLog(root, runId));
    const v = await timeline(server, runId);
    expect(v.joined).toBe(true);
    expect(v.mock).toBe(true);
    expect(v.frameCount).toBe(lines(join(root, runId, DEMO_FRAMES_FILE)).length);
    // The todo demo captures before its calls only: all three lines land after the last frame.
    expect(v.decisions.length + v.unanchored.length).toBe(3);
    const clip = exportClip(root, runId, "df-s02", ownLog(root, runId), v.frameCount - 1);
    expect(clip.code).toBe(0);
    expect(clip.json.mock).toBe(true);
  }, 120_000);

  it("myco watch --demo writes each frame it serves, byte for byte, with its record", async () => {
    const demo = await startWatchDemo({ family: "todo-items", outDir: tempDir(), port: 0 });
    open.push(demo.server);
    await demo.done;
    const root = join(demo.outDir, "replay");
    const source = recordedDemoFrameSource(root, new Set(demo.plan.runs));
    for (const runId of demo.plan.runs) {
      const count = source.count(runId);
      expect(count, runId).toBeGreaterThan(2);
      expect(lines(join(root, runId, TIMELINE_FILE))).toHaveLength(count);
      expect(existsSync(ownLog(root, runId)), runId).toBe(true);
      for (let i = 0; i < count; i += 1) {
        const served = await raw(demo.server.port, `/frames/${runId}/${i}`);
        expect(served.status).toBe(200);
        expect(source.read(runId, i)?.bytes.equals(served.body), `${runId} ${i}`).toBe(true);
      }
    }
  }, 120_000);
});

describe("demo-frames.ts: frames are re-drawn here and compared, anything else refused", () => {
  const STATE: AppState = {
    stateVersion: 1,
    capturedAt: "2026-01-01T00:00:00.000Z",
    facts: { documentPath: join(homedir(), "secret-doc.csv"), dirty: false, focusedNodeId: null },
    nodes: [
      ["A1", "item"],
      ["B1", "qty"],
      ["A2", "apples"],
      ["B2", "4"],
    ].map(([id, value]) => ({
      id: id as string,
      role: "cell" as const,
      name: id as string,
      value: value as string,
      bounds: { x: 0, y: 0, width: 1, height: 1 },
      enabled: true,
      visible: true,
    })),
  };
  const OBS = { stateVersion: 3, entryText: "milk", listRows: ["eggs", "tea"], statusText: "ok" };

  it("draws exactly what the live renderers draw, keeps no host fact, and reads it back rendered", () => {
    const root = tempDir();
    const recorder = new DemoFrameRecorder(root);
    expect(recorder.draw("run-g", gridView(STATE), 7)).toBe(gridFrameSvg(STATE, 7));
    expect(recorder.draw("run-g", gridView(STATE))).toBe(gridFrameSvg(STATE, 2));
    expect(recorder.draw("run-t", todoView(OBS), 4)).toBe(todoFrameSvg(OBS, 4));
    expect(readFileSync(join(root, "run-g", DEMO_FRAMES_FILE), "utf8")).not.toContain("secret");
    const source = recordedDemoFrameSource(root, new Set(["run-g", "run-t"]));
    expect(source.provenance).toBe("rendered");
    expect(source.count("run-g")).toBe(2);
    expect(source.read("run-g", 0)).toEqual({
      bytes: Buffer.from(gridFrameSvg(STATE, 7)),
      contentType: "image/svg+xml",
      provenance: "rendered",
    });
    expect(source.read("run-t", 0)?.bytes.toString("utf8")).toBe(todoFrameSvg(OBS, 4));
    expect(source.read("run-g", 2)).toBeNull();
    // The manifest at its fixed place beside the frames, only once it exists.
    expect(source.timelineFile?.("run-g")).toBeNull();
    writeFileSync(join(root, "run-g", TIMELINE_FILE), "");
    expect(source.timelineFile?.("run-g")).toBe(join(root, "run-g", TIMELINE_FILE));
  });

  it("a second demo into the same directory is refused, the first frame kept", () => {
    const root = tempDir();
    const first = new DemoFrameRecorder(root).draw("run-g", gridView(STATE));
    expect(() => new DemoFrameRecorder(root).draw("run-g", todoView(OBS))).toThrow();
    expect(readFileSync(join(root, "run-g", demoFrameName(0)), "utf8")).toBe(first);
  });

  it("unlisted, unsafe or linked runs have no frames", () => {
    const root = tempDir();
    new DemoFrameRecorder(root).draw("run-g", gridView(STATE));
    symlinkSync(join(root, "run-g"), join(root, "run-l"));
    const source = recordedDemoFrameSource(root, new Set(["run-g", "run-l", "../run-g"]));
    expect(source.count("run-g")).toBe(1);
    expect(recordedDemoFrameSource(root, new Set()).count("run-g")).toBe(0);
    expect(source.count("run-l")).toBe(0);
    expect(source.read("run-l", 0)).toBeNull();
    expect(source.count("../run-g")).toBe(0);
    expect(source.timelineFile?.("run-l")).toBeNull();
  });

  it("the record list is a closed schema: any malformed, foreign or out-of-order line refuses it all", () => {
    const root = tempDir();
    const recorder = new DemoFrameRecorder(root);
    recorder.draw("run-g", gridView(STATE));
    recorder.draw("run-g", gridView(STATE));
    const good = readFileSync(join(root, "run-g", DEMO_FRAMES_FILE), "utf8");
    const [r0, r1] = good
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parseDemoFrames(Buffer.from(good), "run-g")).toHaveLength(2);
    const view0 = r0?.view as Record<string, unknown>;
    const bad: [string, string][] = [
      ["unterminated", good.slice(0, -1)],
      ["not json", `${good}{\n`],
      ["another run", good.replaceAll('"run-g"', '"run-x"')],
      ["out of order", `${JSON.stringify(r1)}\n${JSON.stringify(r0)}\n`],
      ["a gap", `${JSON.stringify(r0)}\n${JSON.stringify({ ...r1, frame: 2 })}\n`],
      ["not mock", `${JSON.stringify({ ...r0, mock: false })}\n`],
      ["extra field", `${JSON.stringify({ ...r0, simulated: false })}\n`],
      ["other schema", `${JSON.stringify({ ...r0, schema: "myco.demo-frame/2" })}\n`],
      ["step 0", `${JSON.stringify({ ...r0, step: 0 })}\n`],
      ["unknown view", `${JSON.stringify({ ...r0, view: { kind: "png", bytes: "" } })}\n`],
      ["bad cell id", `${JSON.stringify({ ...r0, view: { ...view0, cells: [["../a", "x"]] } })}\n`],
      ["extra view field", `${JSON.stringify({ ...r0, view: { ...view0, svg: "<svg/>" } })}\n`],
      [
        "long line",
        `${JSON.stringify({ ...r0, view: { kind: "grid", cells: [["A1", "x".repeat(300_000)]] } })}\n`,
      ],
    ];
    for (const [label, text] of bad) {
      expect(parseDemoFrames(Buffer.from(text), "run-g"), label).toBeNull();
      writeFileSync(join(root, "run-g", DEMO_FRAMES_FILE), text);
      const source = recordedDemoFrameSource(root, new Set(["run-g"]));
      expect(source.count("run-g"), label).toBe(0);
      expect(source.read("run-g", 0), label).toBeNull();
    }
    expect(renderDemoFrame({ ...r0, mock: false })).toBeNull();
  });

  it("a re-drawn frame still passes the view's backstop scan: a host path in it is never served", () => {
    const root = tempDir();
    mkdirSync(root, { recursive: true });
    new DemoFrameRecorder(root).draw("run-t", todoView({ ...OBS, entryText: homedir() }));
    const frame = recordedDemoFrameSource(root, new Set(["run-t"])).read("run-t", 0);
    expect(frame).not.toBeNull();
    expect(servableFrame(frame as NonNullable<typeof frame>, hostNeedles())).toBeNull();
  });
});
