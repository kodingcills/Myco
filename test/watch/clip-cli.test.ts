/**
 * `myco clip` and `GET /clip/...` (spec #589 RS-08 verify half, RS-14, RS-13 /clip rows;
 * issue #666). Export writes exactly the user-chosen path and nothing else, never overwrites,
 * reads the run read-only, and is machine-marked mock; verify refuses a mock preview with
 * CLIP_NO_SIDECAR; the route serves mock previews only, codes only on refusal.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { compileIdentity, SHAPES_ONLY } from "../../src/proof/identity.ts";
import { BAND_H, MOCK_RED, watermarkMask } from "../../src/watch/clip/band.ts";
import { CLIP_USAGE, clipMain, EXPORT_FLAGS } from "../../src/watch/clip/cli.ts";
import { exportMockPreview } from "../../src/watch/clip/mock-preview.ts";
import {
  directoryFrameSource,
  type FrameSource,
  renderedFrameSource,
} from "../../src/watch/frames.ts";
import { todoFrameSvg } from "../../src/watch/render-frame.ts";
import { startWatchServer, type WatchServer } from "../../src/watch/server.ts";
import { decodeGif } from "./gif-decode.ts";
import {
  encodePng,
  FAKE_ABS_PATH,
  MARKER,
  pngChunk,
  raw,
  tempDir,
  treeSnapshot,
} from "./helpers.ts";
import {
  OCR_FINDS_NOTHING,
  OWN,
  pngFrame,
  previewInput,
  RUN,
  recordedRun,
  TASK,
} from "./recorded-run.ts";
import { renderedInput, renderedRun } from "./rendered-run.ts";
import { manifestBytes, recordTrial } from "./timeline-fixture.ts";

/**
 * The CLI wired with a stand-in OCR engine that finds nothing, for the tests of what happens
 * after a recorded frame passes the backstop. `myco clip` itself is wired with none (NB9).
 */
const WITH_OCR = { ocr: OCR_FINDS_NOTHING };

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

function exportArgs(root: string, log: string, out: string, extra: string[] = []): string[] {
  return [
    "export",
    "--run",
    RUN,
    "--task",
    TASK,
    "--from",
    "0",
    "--to",
    "3",
    "--decision-log",
    log,
    "--frames",
    root,
    "--out",
    out,
    ...extra,
  ];
}

describe("myco clip export (RS-14)", () => {
  it("writes exactly --out, a watermarked GIF, and prints a summary machine-marked mock", async () => {
    const rec = await recordedRun();
    const before = treeSnapshot(rec.root);
    const logBefore = readFileSync(rec.log);
    const outDir = tempDir("myco-clip-out-");
    const out = join(outDir, "clip.gif");
    const c = capture();
    expect(clipMain(exportArgs(rec.root, rec.log, out, ["--json"]), c.io, WITH_OCR)).toBe(0);
    expect(readdirSync(outDir)).toEqual(["clip.gif"]); // no sidecar, nothing else
    const summary = JSON.parse(c.out()) as Record<string, unknown>;
    expect(summary).toMatchObject({
      schema: "myco.clip-export/1",
      ok: true,
      mock: true,
      evidence: false,
      watermark: "MOCK · NOT EVIDENCE",
      frames: 5,
    });
    expect(c.out()).not.toContain(rec.root);
    expect(c.out()).not.toContain(outDir);
    const gif = decodeGif(readFileSync(out));
    const mask = watermarkMask(gif.width, gif.height - BAND_H);
    for (const frame of gif.frames)
      for (let p = 0; p < mask.length; p += 1)
        if (mask[p] === 1) expect(frame.pixels[p]).toBe(MOCK_RED);
    // Read-only: the run directory and the log are byte-identical.
    expect(treeSnapshot(rec.root)).toEqual(before);
    expect(readFileSync(rec.log)).toEqual(logBefore);
  });

  it("never overwrites: an existing --out or a symlink at --out is refused and left as it was", async () => {
    const rec = await recordedRun();
    const outDir = tempDir("myco-clip-out-");
    const existing = join(outDir, "taken.gif");
    writeFileSync(existing, MARKER);
    const c = capture();
    expect(clipMain(exportArgs(rec.root, rec.log, existing), c.io)).toBe(1);
    expect(readFileSync(existing, "utf8")).toBe(MARKER);
    const target = join(outDir, "target.txt");
    writeFileSync(target, MARKER);
    const link = join(outDir, "link.gif");
    symlinkSync(target, link);
    expect(clipMain(exportArgs(rec.root, rec.log, link), capture().io)).toBe(1);
    expect(readFileSync(target, "utf8")).toBe(MARKER);
    expect(readdirSync(outDir).sort()).toEqual(["link.gif", "taken.gif", "target.txt"]);
    expect(c.err()).not.toContain(outDir);
  });

  it("refuses an --out inside an input directory, through a symlink, or not resolvable, before reading (as proof --out, #776)", async () => {
    const rec = await recordedRun();
    const logDir = resolve(rec.log, "..");
    const outside = tempDir("myco-clip-out-");
    const linkedDir = join(outside, "into-frames");
    symlinkSync(rec.root, linkedDir); // a directory symlink into the frames
    const dangling = join(outside, "dangling.gif");
    symlinkSync(join(outside, "nowhere", "x.gif"), dangling);
    const beforeRoot = treeSnapshot(rec.root);
    const beforeLog = treeSnapshot(logDir);
    const refused = [
      join(rec.root, "c.gif"), // in the frames directory
      join(rec.root, RUN, "c.gif"), // in the run's frame directory
      join(logDir, "c.gif"), // beside the decision log
      join(linkedDir, "c.gif"), // into the frames, through a symlinked directory
      // Written as text, never through path.join, which would drop the `..` before the CLI sees it.
      `${linkedDir}/../c.gif`, // a .. after a symlink: two readings, never trusted
      dangling, // a dangling symlink a write would follow
      `${outside}/no-such-dir/../c.gif`, // a .. after a missing directory
      `${outside}/..`, // not a file name
    ];
    for (const out of refused) {
      const c = capture();
      expect(clipMain(exportArgs(rec.root, rec.log, out, ["--json"]), c.io), out).toBe(1);
      expect(JSON.parse(c.out()), out).toEqual({ ok: false, out: "refused" });
      expect(c.out() + c.err(), out).not.toContain(outside);
      expect(c.out() + c.err(), out).not.toContain(rec.root);
    }
    // Nothing was written anywhere: the inputs are byte-identical and the output directory
    // holds only the two symlinks the test made.
    expect(treeSnapshot(rec.root)).toEqual(beforeRoot);
    expect(treeSnapshot(logDir)).toEqual(beforeLog);
    expect(readdirSync(outside).sort()).toEqual(["dangling.gif", "into-frames"]);
    // An identity file's directory is an input too.
    const idDir = tempDir("myco-clip-id-");
    writeFileSync(join(idDir, "names.txt"), "planted-fake-user\n");
    expect(
      clipMain(
        exportArgs(rec.root, rec.log, join(idDir, "c.gif"), [
          "--identity-file",
          join(idDir, "names.txt"),
        ]),
        capture().io,
      ),
    ).toBe(1);
    expect(readdirSync(idDir)).toEqual(["names.txt"]);
    // The control: a fresh name in a separate directory is written, exactly once.
    const okOut = join(outside, "ok.gif");
    expect(clipMain(exportArgs(rec.root, rec.log, okOut), capture().io, WITH_OCR)).toBe(0);
    expect(readdirSync(outside).sort()).toEqual(["dangling.gif", "into-frames", "ok.gif"]);
  });

  it("an existing --out is refused before any input is read: a tampered or missing input still gets the --out refusal (verdict #714 NB4)", async () => {
    const rec = await recordedRun();
    // A tampered frame: read first, it would refuse the clip with CLIP_TIMELINE.
    writeFileSync(join(rec.root, RUN, "frame-001.png"), MARKER);
    const outDir = tempDir("myco-clip-out-");
    const existing = join(outDir, "taken.gif");
    writeFileSync(existing, MARKER);
    const c = capture();
    expect(clipMain(exportArgs(rec.root, rec.log, existing, ["--json"]), c.io, WITH_OCR)).toBe(1);
    expect(JSON.parse(c.out())).toEqual({ ok: false, out: "refused" });
    // Inputs that do not exist at all: still the --out refusal, so no input was read first.
    const nowhere = join(tempDir("myco-clip-none-"), "no-such");
    const d = capture();
    const missing = exportArgs(join(nowhere, "frames"), join(nowhere, "log.jsonl"), existing, [
      "--json",
    ]);
    expect(clipMain(missing, d.io, WITH_OCR)).toBe(1);
    expect(JSON.parse(d.out())).toEqual({ ok: false, out: "refused" });
    expect(readFileSync(existing, "utf8")).toBe(MARKER);
    expect(readdirSync(outDir)).toEqual(["taken.gif"]);
  });

  it("an identity file that cannot be read is refused with fixed text before any frame is read, --json honoured (verdict #714 nit 1)", async () => {
    const rec = await recordedRun();
    const outDir = tempDir("myco-clip-out-");
    const missingFile = join(tempDir("myco-clip-id-"), "missing.txt");
    // Nested, so the "file's directory" (an input root) is not the system temp directory.
    const aDirectory = join(tempDir("myco-clip-id-dir-"), "names");
    mkdirSync(aDirectory);
    for (const [flag, bad] of [
      ["--identity-file", missingFile],
      ["--identity-file", aDirectory],
      ["--user-file", missingFile],
    ] as const)
      for (const json of [true, false]) {
        const c = capture();
        const extra = [flag, bad, ...(json ? ["--json"] : [])];
        const args = exportArgs(rec.root, rec.log, join(outDir, "c.gif"), extra);
        expect(clipMain(args, c.io, WITH_OCR), `${flag} ${json}`).toBe(1);
        if (json)
          expect(JSON.parse(c.out()), `${flag} ${bad.slice(-8)}`).toEqual({
            ok: false,
            identity: "unreadable",
          });
        else
          expect(c.err()).toBe(
            "myco clip: refused: --identity-file or --user-file cannot be read (nothing written)\n",
          );
        expect(c.out() + c.err()).not.toMatch(/CLIP_FRAME_REFUSED|missing\.txt|myco-clip-id/);
      }
    expect(readdirSync(outDir)).toEqual([]);
  });

  it("an unexpected failure claims no CLIP code and honours --json (verdict #714 nit 1)", async () => {
    const rec = await recordedRun();
    for (const json of [true, false]) {
      // A stdout whose first write (the success summary) throws: an error the export did not
      // decide, after the GIF was written.
      const c = capture();
      const write = c.io.stdout.write.bind(c.io.stdout);
      let calls = 0;
      c.io.stdout.write = ((...args: Parameters<typeof write>) => {
        calls += 1;
        if (calls === 1) throw new Error("stdout failed");
        return write(...args);
      }) as typeof write;
      const out = join(tempDir("myco-clip-out-"), "c.gif");
      const args = exportArgs(rec.root, rec.log, out, json ? ["--json"] : []);
      expect(clipMain(args, c.io, WITH_OCR)).toBe(1);
      if (json) expect(JSON.parse(c.out())).toEqual({ ok: false, error: "internal" });
      else expect(c.err()).toBe("myco clip: refused: internal error\n");
      expect(c.out() + c.err()).not.toContain("CLIP_");
    }
  });

  it("refuses with codes only and writes nothing: an edited frame (CLIP_TIMELINE), a bad span", async () => {
    const rec = await recordedRun();
    writeFileSync(join(rec.root, RUN, "frame-001.png"), MARKER);
    const outDir = tempDir("myco-clip-out-");
    const c = capture();
    expect(clipMain(exportArgs(rec.root, rec.log, join(outDir, "x.gif"), ["--json"]), c.io)).toBe(
      1,
    );
    expect(JSON.parse(c.out())).toEqual({ ok: false, code: "CLIP_TIMELINE" });
    expect(readdirSync(outDir)).toEqual([]);
    expect(c.out() + c.err()).not.toContain(MARKER);
  });

  it("no flag marks a run real or drops the watermark; unknown flags are usage errors", async () => {
    for (const flag of [
      "--evidence",
      "--real",
      "--not-mock",
      "--force",
      "--no-watermark",
      "--vault",
    ])
      expect(EXPORT_FLAGS).not.toContain(flag);
    expect(CLIP_USAGE).not.toMatch(/--(evidence|real|not-mock|force|no-watermark)\b/);
    const rec = await recordedRun();
    for (const flag of ["--real", "--no-watermark", "--force"]) {
      const c = capture();
      expect(
        clipMain([...exportArgs(rec.root, rec.log, join(tempDir(), "x.gif")), flag, "1"], c.io),
      ).toBe(3);
    }
    expect(clipMain([], capture().io)).toBe(3);
    expect(clipMain(["export", "--run", RUN], capture().io)).toBe(3);
  });
});

describe("what the export reads: a tampered input never becomes a clip, metadata never reaches one", () => {
  /** Run the export into a fresh directory; return the exit, the JSON line and the listing. */
  const exportTo = (rec: { root: string; log: string }) => {
    const outDir = tempDir("myco-clip-out-");
    const c = capture();
    const args = exportArgs(rec.root, rec.log, join(outDir, "c.gif"), ["--json"]);
    const code = clipMain(args, c.io, WITH_OCR);
    return { code, out: JSON.parse(c.out()) as unknown, files: readdirSync(outDir) };
  };
  /** Rewrite line `n` (1-based) of a JSONL log through `edit`, keeping the other bytes. */
  const editLine = (path: string, n: number, edit: (v: Record<string, unknown>) => void) => {
    const lines = readFileSync(path, "utf8").split("\n");
    const value = JSON.parse(lines[n - 1] as string) as Record<string, unknown>;
    edit(value);
    lines[n - 1] = JSON.stringify(value);
    writeFileSync(path, lines.join("\n"));
  };
  const refusedTimeline = { code: 1, out: { ok: false, code: "CLIP_TIMELINE" }, files: [] };

  it("the honest run exports (the control for every case below)", async () => {
    const rec = await recordedRun();
    expect(exportTo(rec)).toMatchObject({ code: 0, files: ["c.gif"] });
  });

  it("a frame replaced by another valid PNG after capture: refused (TL_FRAME_DIGEST), nothing written", async () => {
    const rec = await recordedRun();
    writeFileSync(join(rec.root, RUN, "frame-001.png"), pngFrame(9));
    expect(exportTo(rec)).toEqual(refusedTimeline);
  });

  it("frames reordered on disk (two frame files swapped): refused, nothing written", async () => {
    const rec = await recordedRun();
    const a = readFileSync(join(rec.root, RUN, "frame-001.png"));
    const b = readFileSync(join(rec.root, RUN, "frame-002.png"));
    writeFileSync(join(rec.root, RUN, "frame-001.png"), b);
    writeFileSync(join(rec.root, RUN, "frame-002.png"), a);
    expect(exportTo(rec)).toEqual(refusedTimeline);
  });

  it("the timeline reordered (two records' frame labels, or their log anchors, swapped): refused", async () => {
    // Each record names its own frame, so the order of lines in the file carries nothing; a
    // reorder means relabelling which capture came when.
    for (const swap of [
      (a: Record<string, unknown>, b: Record<string, unknown>) =>
        ([a.frame, b.frame] = [b.frame, a.frame]),
      (a: Record<string, unknown>, b: Record<string, unknown>) => {
        [a.logBefore, b.logBefore] = [b.logBefore, a.logBefore];
        [a.logAfter, b.logAfter] = [b.logAfter, a.logAfter];
      },
    ]) {
      const rec = await recordedRun();
      const path = join(rec.root, RUN, "timeline.jsonl");
      const records = readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      swap(records[0] as Record<string, unknown>, records[2] as Record<string, unknown>);
      writeFileSync(path, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
      expect(exportTo(rec)).toEqual(refusedTimeline);
    }
  });

  it("a verdict rewritten in the log (refuted to verified, accepted): refused, nothing written", async () => {
    const rec = await recordedRun();
    editLine(rec.log, 1, (v) => {
      v.verdict = "verified";
      v.accepted = true;
    });
    expect(exportTo(rec)).toEqual(refusedTimeline);
  });

  it("a decision's reason codes rewritten in the log: refused, nothing written", async () => {
    const rec = await recordedRun();
    editLine(rec.log, 2, (v) => {
      v.reasonCodes = ["ORACLE_PASS"];
    });
    expect(exportTo(rec)).toEqual(refusedTimeline);
  });

  it("two log lines swapped, or one removed: refused, nothing written", async () => {
    const rec = await recordedRun();
    const lines = readFileSync(rec.log, "utf8").split("\n");
    writeFileSync(rec.log, [lines[1], lines[0], ""].join("\n"));
    expect(exportTo(rec)).toEqual(refusedTimeline);
    writeFileSync(rec.log, [lines[1], ""].join("\n"));
    expect(exportTo(rec)).toEqual(refusedTimeline);
  });

  it("the server refuses a tampered run the same way (422 CLIP_TIMELINE)", async () => {
    const rec = await recordedRun();
    writeFileSync(join(rec.root, RUN, "frame-002.png"), pngFrame(9));
    const server = await startWatchServer({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    try {
      const r = await raw(server.port, `/clip/${RUN}/0/3.gif`);
      expect([r.status, r.body.toString()]).toEqual([422, "CLIP_TIMELINE\n"]);
    } finally {
      await server.close();
    }
  });

  it("a frame the watch view refuses (a host path stored verbatim in its pixels) refuses the clip", async () => {
    // Noise deflate must store as is, with the fake path spliced into a row: the rebuilt PNG
    // still carries it, so the view's backstop scan refuses the frame, and so does the clip
    // (CLIP_FRAME_REFUSED), never drawing it and never skipping it.
    const width = 64;
    const height = 48;
    const row = width * 3 + 1;
    const raw = Buffer.alloc(row * height);
    for (let i = 0, block = 0; i < raw.length; block += 1) {
      createHash("sha256").update(`noise-${block}`).digest().copy(raw, i);
      i += 32;
    }
    for (let y = 0; y < height; y += 1) raw[y * row] = 0;
    Buffer.from(FAKE_ABS_PATH, "latin1").copy(raw, 10 * row + 1);
    const leaky = encodePng({ width, height, colorType: 2, raw, level: 0 });
    const rec = await recordedRun(undefined, RUN, (i) => (i === 1 ? leaky : pngFrame(i)));
    expect(exportTo(rec)).toEqual({
      code: 1,
      out: { ok: false, code: "CLIP_FRAME_REFUSED" },
      files: [],
    });
  });

  it("PNG text, EXIF, XMP and private chunks and bytes after IEND never reach the GIF", async () => {
    const plant = Buffer.from(`${MARKER} ${FAKE_ABS_PATH}`, "latin1");
    const meta = {
      extra: [
        pngChunk("tEXt", Buffer.concat([Buffer.from("Comment\0", "latin1"), plant])),
        pngChunk("zTXt", Buffer.concat([Buffer.from("Source\0\0", "latin1"), plant])),
        pngChunk(
          "iTXt",
          Buffer.concat([Buffer.from("XML:com.adobe.xmp\0\0\0\0\0", "latin1"), plant]),
        ),
        pngChunk("eXIf", Buffer.concat([Buffer.from("MM\0*", "latin1"), plant])),
        pngChunk("prVt", plant),
      ],
      trailer: plant,
    };
    const plain = await recordedRun();
    const planted = await recordedRun(undefined, RUN, (i) => pngFrame(i, 64, 48, meta));
    expect(readFileSync(join(planted.root, RUN, "frame-000.png")).includes(MARKER)).toBe(true);
    const gifOf = (rec: { root: string; log: string }) => {
      const out = join(tempDir("myco-clip-out-"), "c.gif");
      expect(clipMain(exportArgs(rec.root, rec.log, out), capture().io, WITH_OCR)).toBe(0);
      return readFileSync(out);
    };
    const a = gifOf(plain);
    const b = gifOf(planted);
    // Byte-identical to the clip of the same pixels without metadata: the PNG is rebuilt from
    // its pixels (sanitizePng) before it is decoded, and the GIF carries only the header, the
    // palette, one loop extension, and a graphic control and an image per frame.
    expect(b.equals(a)).toBe(true);
    expect(b.includes(MARKER)).toBe(false);
    expect(b.includes(Buffer.from(FAKE_ABS_PATH))).toBe(false);
    expect(() => decodeGif(b)).not.toThrow();
  });
});

describe("myco clip verify (RS-08)", () => {
  it("a mock preview has no sidecar: exit 1 with CLIP_NO_SIDECAR, never 0", async () => {
    const rec = await recordedRun();
    const out = join(tempDir(), "clip.gif");
    expect(clipMain(exportArgs(rec.root, rec.log, out), capture().io, WITH_OCR)).toBe(0);
    const c = capture();
    const code = clipMain(
      ["verify", out, "--sidecar", `${out}.myco.json`, "--decision-log", rec.log, "--json"],
      c.io,
    );
    expect(code).toBe(1);
    expect(JSON.parse(c.out())).toEqual({ ok: false, code: "CLIP_NO_SIDECAR" });
    // Any sidecar is refused until the evidence clip lands; verify never exits 0.
    writeFileSync(`${out}.myco.json`, "{}");
    const d = capture();
    expect(
      clipMain(
        ["verify", out, "--sidecar", `${out}.myco.json`, "--decision-log", rec.log, "--json"],
        d.io,
      ),
    ).toBe(1);
    expect(JSON.parse(d.out())).toEqual({ ok: false, code: "CLIP_SCHEMA" });
  });
});

describe("GET /clip/<run>/<from>/<to>.gif (mock previews only)", () => {
  const open: WatchServer[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((s) => s.close()));
  });
  const serve = async (opts: Parameters<typeof startWatchServer>[0]) => {
    const s = await startWatchServer({ pollMs: 20, ...opts });
    open.push(s);
    return s;
  };

  it("serves a watermarked attachment, marked mock, and writes nothing", async () => {
    // Frames this process drew, with a timeline: the demo's case once it records one (#805).
    const run = await renderedRun();
    const manifestDir = resolve(run.manifest, "..");
    const logDir = resolve(run.log, "..");
    const before = [treeSnapshot(manifestDir), treeSnapshot(logDir)];
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: run.log,
      frames: run.frames,
    });
    const r = await raw(server.port, `/clip/${RUN}/0/3.gif`);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("image/gif");
    expect(r.headers["content-disposition"]).toBe('attachment; filename="myco-mock-clip.gif"');
    expect(r.headers["x-myco-mock"]).toBe("1");
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    const gif = decodeGif(r.body);
    expect(gif.frames).toHaveLength(5);
    const mask = watermarkMask(gif.width, gif.height - BAND_H);
    for (const frame of gif.frames)
      for (let p = 0; p < mask.length; p += 1)
        if (mask[p] === 1) expect(frame.pixels[p]).toBe(MOCK_RED);
    // Byte-identical to the function's render of the same run: the route adds nothing.
    const same = exportMockPreview(renderedInput(run, 0, 3));
    if (!same.ok) throw new Error(same.code);
    expect(r.body.equals(same.gif)).toBe(true);
    expect([treeSnapshot(manifestDir), treeSnapshot(logDir)]).toEqual(before);
  });

  it("refuses with a code only (422), 404s unlisted runs, 405s non-GET, 400s traversal", async () => {
    const rec = await recordedRun();
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    const bad = await raw(server.port, `/clip/${RUN}/2/9.gif`);
    expect(bad.status).toBe(422);
    expect(bad.body.toString("utf8")).toBe("CLIP_FRAMES\n");
    expect((await raw(server.port, "/clip/run-s/0/1.gif")).status).toBe(404);
    expect((await raw(server.port, `/clip/${RUN}/0/1.png`)).status).toBe(404);
    expect((await raw(server.port, `/clip/${RUN}/01/1.gif`)).status).toBe(404);
    for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"])
      expect((await raw(server.port, `/clip/${RUN}/0/1.gif`, { method })).status).toBe(405);
    for (const path of [
      `/clip/../${RUN}/0/1.gif`,
      `/clip/${RUN}/0/1.gif?x`,
      "/clip/%2e%2e/0/1.gif",
    ])
      expect([400, 404]).toContain((await raw(server.port, path)).status);
    expect(
      (await raw(server.port, `/clip/${RUN}/0/1.gif`, { headers: { origin: "http://evil.test" } }))
        .status,
    ).toBe(403);
  });

  it("an invalid join refuses the clip (CLIP_TIMELINE), including a demo run the server has no timeline for", async () => {
    const rec = await recordedRun();
    const server = await serve({
      runs: [RUN],
      tasks: [],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    expect((await raw(server.port, `/clip/${RUN}/0/1.gif`)).body.toString()).toBe(
      "CLIP_TIMELINE\n",
    );
    // `myco watch --demo` serves rendered frames with no timeline manifest yet (#805 item 1), so
    // its runs do not join and their clip is refused, never drawn unjoined.
    const frames = renderedFrameSource(new Set(["demo"]));
    frames.push(
      "demo",
      todoFrameSvg({ stateVersion: 1, entryText: "", listRows: [], statusText: "" }, 1),
    );
    const demo = await serve({ runs: ["demo"], tasks: ["df-s02"], frames });
    const r = await raw(demo.port, "/clip/demo/0/0.gif");
    expect(r.status).toBe(422);
    expect(r.body.toString()).toBe("CLIP_TIMELINE\n");
  });

  it("one clip renders at a time: the next gets 503 while it renders, and the slot frees after", async () => {
    // 100 frames: a render that yields many times, so the second request lands while it runs.
    const steps = [...Array.from({ length: 100 }, (_, i) => ({ frame: `f${i}` })), { call: OWN }];
    const run = await renderedRun(steps);
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: run.log,
      frames: run.frames,
    });
    const [a, b] = await Promise.all([
      raw(server.port, `/clip/${RUN}/0/99.gif`, { maxMs: 60_000 }),
      raw(server.port, `/clip/${RUN}/0/99.gif`, { maxMs: 60_000 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 503]);
    const busy = a.status === 503 ? a : b;
    expect(busy.body.toString()).toBe("a clip is already rendering\n");
    // The view keeps answering while a clip renders, and the slot is free once it is done,
    // after a success and after a refusal alike.
    expect((await raw(server.port, "/api/state")).status).toBe(200);
    expect((await raw(server.port, `/clip/${RUN}/2/1.gif`)).status).toBe(422);
    expect((await raw(server.port, `/clip/${RUN}/0/1.gif`)).status).toBe(200);
  }, 120_000);

  it("a render past the cap is stopped and refused with CLIP_BUDGET, and the slot frees", async () => {
    const rec = await recordedRun();
    const server = await serve({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
      clipRenderMs: 0,
    });
    for (let i = 0; i < 2; i += 1) {
      const r = await raw(server.port, `/clip/${RUN}/0/3.gif`);
      expect(r.status).toBe(422);
      expect(r.body.toString()).toBe("CLIP_BUDGET\n");
    }
  });

  it("a frame source that throws during the join answers 500 and frees the slot (verdict #714 NB3)", async () => {
    const run = await renderedRun();
    let fail = true;
    const frames: FrameSource = {
      ...run.frames,
      read: (r, i) => {
        if (fail) throw new Error("a frame source that throws");
        return run.frames.read(r, i);
      },
    };
    const server = await serve({ runs: [RUN], tasks: [TASK], decisionLog: run.log, frames });
    const first = await raw(server.port, `/clip/${RUN}/0/3.gif`);
    expect([first.status, first.body.toString()]).toEqual([500, "internal error\n"]);
    fail = false;
    // The slot was freed: the next clip renders, never 503.
    const second = await raw(server.port, `/clip/${RUN}/0/3.gif`);
    expect([second.status, second.headers["content-type"]]).toEqual([200, "image/gif"]);
  });

  it("a client that goes away stops its render at the next frame, and the slot frees (verdict #714 NB6)", async () => {
    const steps = [...Array.from({ length: 100 }, (_, i) => ({ frame: `f${i}` })), { call: OWN }];
    const big = await renderedRun(steps);
    const small = await renderedRun(undefined, "run-b");
    // The join reads each of RUN's 100 frames once, then the render reads frame 0, 1, 2...;
    // the client leaves while the render reads its third frame.
    let reads = 0;
    let readsAtAbort = -1;
    let abort = () => {};
    const frames: FrameSource = {
      provenance: "rendered",
      count: (r) => (r === RUN ? big.frames.count(r) : small.frames.count(r)),
      read: (r, i) => {
        if (r !== RUN) return small.frames.read(r, i);
        reads += 1;
        if (reads === 103) {
          readsAtAbort = reads;
          abort();
        }
        return big.frames.read(r, i);
      },
      timelineFile: (r) => (r === RUN ? big.manifest : r === "run-b" ? small.manifest : null),
    };
    const server = await serve({
      runs: [RUN, "run-b"],
      tasks: [TASK],
      decisionLogs: new Map([
        [RUN, big.log],
        ["run-b", small.log],
      ]),
      frames,
    });
    await new Promise<void>((resolve) => {
      const req = request({
        host: "127.0.0.1",
        port: server.port,
        path: `/clip/${RUN}/0/99.gif`,
        headers: { host: `127.0.0.1:${server.port}` },
      });
      req.on("error", () => resolve());
      req.on("close", () => resolve());
      abort = () => req.destroy();
      req.end();
    });
    expect(readsAtAbort).toBe(103);
    // Wait for the slot: a clip of the other run stops answering 503 (it is then refused
    // with CLIP_FRAMES, a span that ends before it starts).
    let status = 503;
    for (const until = Date.now() + 60_000; status === 503 && Date.now() < until; ) {
      status = (await raw(server.port, "/clip/run-b/2/1.gif")).status;
      if (status === 503) await new Promise((r) => setTimeout(r, 10));
    }
    expect(status).toBe(422);
    // The render stopped within a few frames of the client leaving, not after all 100.
    expect(reads - readsAtAbort).toBeLessThan(10);
  }, 120_000);

  it("the server hashes an identity-bearing run id on the band (its guard merges the host's and the operator's)", async () => {
    const run = "run-plantedfakeuser";
    const drawn = await renderedRun(undefined, run);
    const server = await serve({
      runs: [run],
      tasks: [TASK],
      decisionLog: drawn.log,
      frames: drawn.frames,
      identity: { names: ["plantedfakeuser"], homes: [] },
    });
    const r = await raw(server.port, `/clip/${run}/0/3.gif`);
    expect(r.status).toBe(200);
    // The same render with the id as written (a guard without the name) differs, and the one
    // with the name hashed is byte-identical.
    const input = renderedInput(drawn, 0, 3);
    const hashed = exportMockPreview({
      ...input,
      guard: compileIdentity({ names: ["plantedfakeuser"], homes: [] }),
    });
    const verbatim = exportMockPreview({ ...input, guard: SHAPES_ONLY });
    if (!hashed.ok || !verbatim.ok) throw new Error("render refused");
    expect(r.body.equals(hashed.gif)).toBe(true);
    expect(r.body.equals(verbatim.gif)).toBe(false);
  });

  it("the band is drawn from closed fields only: a planted claim changes no byte of the clip", async () => {
    // Two recordings that differ only in the agent's free-text claim (the log line differs; its
    // verdict and reason codes do not). The GIFs are byte-identical, so no claim byte, host
    // path or marker can reach a pixel.
    const planted = { ...OWN, claim: `${MARKER} ${FAKE_ABS_PATH} done` };
    const plain = await renderedRun();
    const marked = await renderedRun([
      { frame: "a" },
      { call: planted },
      { frame: "b" },
      { frame: "c" },
      { call: planted },
      { frame: "d" },
    ]);
    expect(readFileSync(marked.log, "utf8")).toContain(MARKER);
    const gifOf = async (run: typeof plain) => {
      const server = await serve({
        runs: [RUN],
        tasks: [TASK],
        decisionLog: run.log,
        frames: run.frames,
      });
      const r = await raw(server.port, `/clip/${RUN}/0/3.gif`);
      expect(r.status).toBe(200);
      return r.body;
    };
    const [a, b] = [await gifOf(plain), await gifOf(marked)];
    expect(a.equals(b)).toBe(true);
    expect(b.includes(MARKER)).toBe(false);
  });

  it("docs/gate/watch.md carries the B5 text of its five rows, and no other row changes (§2.8, RS-13)", () => {
    const doc = readFileSync(
      resolve(import.meta.dirname, "..", "..", "docs", "gate", "watch.md"),
      "utf8",
    );
    const rows = new Map(
      [...doc.matchAll(/^\| ([^|]+?) \| (.+)$/gm)].map((m) => [m[1] as string, m[2] as string]),
    );
    const b5: Record<string, readonly string[]> = {
      "Read-only": ["`/clip/<run>/<from>/<to>.gif` (B5)", "405 before routing", "reads no body"],
      "No handle on the gate": [
        "the pure clip modules",
        "`src/proof/identity.ts`",
        "None has a write call, a process spawn, a network call, a vault import or a key parameter",
        "`src/watch/clip/cli.ts` (`myco clip export --out`), is outside the server's import graph",
      ],
      "No path traversal": [
        "`/clip/<run>/<from>/<to>.gif` takes a listed run id and two decimal frame ordinals",
        "`/clip` forms",
      ],
      "Bounded memory": [
        "at most one clip renders at a time (the next gets 503)",
        "after 30 s is stopped and refused (`CLIP_BUDGET`)",
        "at most 5 MiB of output",
      ],
      "Redaction by allowlist": [
        "serves only a mock-preview GIF",
        "no oracle, no digest and no sidecar",
        "A run that is not mock gets 404",
      ],
    };
    for (const [name, texts] of Object.entries(b5))
      for (const text of texts) expect(rows.get(name), `${name}: ${text}`).toContain(text);
    // The rows B5 does not own gain no clip text (spec §2.8: Passive is B2's alone).
    for (const name of [
      "Loopback only",
      "No DNS rebinding",
      "No CORS",
      "Passive",
      "Frame redaction",
      "Page hardening",
    ])
      expect(rows.get(name), name).not.toMatch(/clip/i);
  });

  it("the clip modules are passive: no write call, no spawn, no vault or secret-file import", () => {
    const dir = resolve(import.meta.dirname, "..", "..", "src", "watch", "clip");
    const writes =
      /(?<!\.)\b(writeFile|writeSync|appendFile|createWriteStream|mkdir|rmSync|rmdir|unlink|rename|truncate|chmod|chown|utimes|copyFile|symlink|link|cp|cpSync|spawn|exec|fork)\w*\s*\(|O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND/;
    for (const file of [
      "band.ts",
      "font.ts",
      "gif.ts",
      "png-decode.ts",
      "mock-preview.ts",
      "svg-raster.ts",
    ]) {
      const text = readFileSync(join(dir, file), "utf8");
      expect(writes.test(text), file).toBe(false);
      expect(text, file).not.toMatch(
        /integrity\/vault|secret-file|child_process|node:net|node:http/,
      );
    }
    // The CLI module is the one place a file is written (--out, O_EXCL), and the server never imports it.
    const server = readFileSync(resolve(dir, "..", "server.ts"), "utf8");
    expect(server).not.toContain("clip/cli.ts");
    mkdirSync(tempDir(), { recursive: true });
  });
});

describe("a recorded screenshot waits for the OCR backstop (verdict #714 NB9; lead-confirmed, unlock #839)", () => {
  const open: WatchServer[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((s) => s.close()));
  });

  it("myco clip export --frames: a recorded run's PNG frames are refused with CLIP_OCR_UNAVAILABLE, nothing written", async () => {
    const rec = await recordedRun();
    const before = treeSnapshot(rec.root);
    const outDir = tempDir("myco-clip-out-");
    const c = capture();
    expect(clipMain(exportArgs(rec.root, rec.log, join(outDir, "c.gif"), ["--json"]), c.io)).toBe(
      1,
    );
    expect(JSON.parse(c.out())).toEqual({ ok: false, code: "CLIP_OCR_UNAVAILABLE" });
    expect(readdirSync(outDir)).toEqual([]);
    expect(treeSnapshot(rec.root)).toEqual(before);
  });

  it("myco clip export --sealed-capture: refused the same way (the control: past an engine, it exports)", async () => {
    const trial = await recordTrial(
      { taskId: TASK, runId: RUN },
      [{ frame: "a" }, { call: OWN }, { frame: "b" }],
      { encode: (i) => pngFrame(i) },
    );
    const vault = tempDir("myco-clip-vault-");
    const frames = join(vault, RUN, "captured", "frames");
    mkdirSync(frames, { recursive: true });
    for (const [i, bytes] of trial.frames.entries())
      writeFileSync(join(frames, `f${i}.png`), bytes);
    writeFileSync(join(frames, "timeline.jsonl"), manifestBytes(trial.records));
    const log = join(tempDir("myco-clip-vault-log-"), "log.jsonl");
    writeFileSync(log, trial.log);
    const args = (out: string) => [
      ...["export", "--run", RUN, "--task", TASK, "--from", "0", "--to", "1"],
      ...["--decision-log", log, "--sealed-capture", vault, "--out", out, "--json"],
    ];
    const outDir = tempDir("myco-clip-out-");
    const c = capture();
    expect(clipMain(args(join(outDir, "a.gif")), c.io)).toBe(1);
    expect(JSON.parse(c.out())).toEqual({ ok: false, code: "CLIP_OCR_UNAVAILABLE" });
    expect(readdirSync(outDir)).toEqual([]);
    expect(clipMain(args(join(outDir, "b.gif")), capture().io, WITH_OCR)).toBe(0);
    expect(readdirSync(outDir)).toEqual(["b.gif"]);
  });

  it("the watch server refuses a recorded run's clip with 422 CLIP_OCR_UNAVAILABLE", async () => {
    const rec = await recordedRun();
    const server = await startWatchServer({
      runs: [RUN],
      tasks: [TASK],
      decisionLog: rec.log,
      frames: directoryFrameSource(rec.root, "per-run", new Set([RUN])),
    });
    open.push(server);
    const r = await raw(server.port, `/clip/${RUN}/0/3.gif`);
    expect([r.status, r.body.toString()]).toEqual([422, "CLIP_OCR_UNAVAILABLE\n"]);
  });

  it("every recorded frame is scanned, a hit anywhere refuses the clip, and the demo's own frames need no scan", async () => {
    const rec = await recordedRun();
    const { ocr: _engine, ...noEngine } = previewInput(rec, 0, 3);
    expect(exportMockPreview(noEngine)).toEqual({ ok: false, code: "CLIP_OCR_UNAVAILABLE" });
    let scans = 0;
    const clean = exportMockPreview({
      ...previewInput(rec, 0, 3),
      ocr: () => {
        scans += 1;
        return "clean";
      },
    });
    expect(clean.ok).toBe(true);
    expect(scans).toBe(4); // each of the 4 recorded frames, once
    // A hit on the third frame refuses the whole clip; that frame is never skipped.
    let seen = 0;
    const hit = exportMockPreview({
      ...previewInput(rec, 0, 3),
      ocr: () => {
        seen += 1;
        return seen === 3 ? "hit" : "clean";
      },
    });
    expect(hit).toEqual({ ok: false, code: "CLIP_OCR_HIT" });
    // Frames this process drew are not screenshots: exported with no engine, never scanned.
    const drawn = await renderedRun();
    let called = 0;
    const demo = exportMockPreview({
      ...renderedInput(drawn, 0, 3),
      ocr: () => {
        called += 1;
        return "hit";
      },
    });
    expect(demo.ok).toBe(true);
    expect(called).toBe(0);
    expect(exportMockPreview(renderedInput(drawn, 0, 3)).ok).toBe(true);
  });

  it("no entry point wires an OCR engine: the myco clip script passes none, the server has none, no flag sets one", () => {
    const root = resolve(import.meta.dirname, "..", "..");
    const script = readFileSync(join(root, "scripts", "myco-clip.ts"), "utf8");
    expect(script).toMatch(
      /clipMain\(process\.argv\.slice\(2\), \{\s*stdout: process\.stdout,\s*stderr: process\.stderr,\s*\}\);/,
    );
    expect(script).not.toMatch(/ocr/i);
    expect(readFileSync(join(root, "src", "watch", "server.ts"), "utf8")).not.toMatch(/ocr/i);
    expect(EXPORT_FLAGS.filter((f) => /ocr/i.test(f))).toEqual([]);
    expect(CLIP_USAGE).not.toMatch(/ocr/i);
  });
});
