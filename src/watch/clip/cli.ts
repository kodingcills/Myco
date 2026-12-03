/**
 * `myco clip` (spec #589 build PR B5, issue #666): export a MOCK-watermarked preview GIF of a
 * recorded run's frame span, and refuse to verify a clip that has no sidecar.
 *
 *   myco clip export --run <runId> --task <taskId> --from <i> --to <j> --decision-log <file>
 *                    (--frames <dir> | --sealed-capture <vaultRoot> | --demo-frames <replayDir>)
 *                    --out <path.gif>
 *                    [--width <px>] [--identity-file <file>] [--user-file <file>] [--json]
 *   myco clip verify <clip.gif> --sidecar <clip.myco.json> --decision-log <file> [--json]
 *
 * Export reads the run read-only (frames and manifest `O_RDONLY | O_NOFOLLOW`, through the
 * watch view's frame source and redaction) and writes exactly one file, `--out`. Before anything
 * is read, `--out` is checked with proof's `--out` helpers (#776): it must resolve to one target,
 * must not be a symlink, must lie outside every input directory (the frames, the decision
 * log's and each identity file's), and nothing may exist there yet. The identity files are read
 * next, then the run. The resolved target is created with `O_CREAT | O_EXCL | O_NOFOLLOW`, so a
 * path that appears in between is refused too, never overwritten. Every
 * exported frame carries the MOCK watermark and, whole, the band line `GATE MYCO.GATE/V1  MOCK ·
 * NOT EVIDENCE`: a `--width` under 462 px, a content area under 58 px, or a line 1 that would
 * not fit is refused with CLIP_BUDGET, never cut (verdict #714 B1). No flag turns the watermark
 * or that line off, and no flag marks a run real. The summary it prints is machine-marked
 * `"mock": true`. Paths and identity file contents are never printed. Refusals are codes only.
 *
 * Verify: a mock preview has no sidecar, so it is refused with CLIP_NO_SIDECAR (exit 1). This
 * PR accepts no sidecar at all (the evidence clip and its sidecar are build PR B6), so any
 * sidecar is refused with CLIP_SCHEMA. Nothing here ever exits 0 from verify.
 */
import { closeSync, constants, lstatSync, openSync, writeSync } from "node:fs";
import type { Writable } from "node:stream";
import { isSafeId } from "../../gate/api.ts";
import { ProofExportError } from "../../proof/bundle.ts";
import { guardWithHost, readIdentityLines } from "../../proof/identity.ts";
import { assertOutOutside, fileRoots, resolveOut } from "../../proof/safe-out.ts";
import { recordedDemoFrameSource } from "../demo-frames.ts";
import { directoryFrameSource, isAbsent, readRegular } from "../frames.ts";
import { MOCK_BAND } from "../run-trust.ts";
import { hostNeedles } from "../sanitize-frame.ts";
import { joinTimeline, readManifest } from "../timeline.ts";
import { type ClipCode, exportMockPreview, type OcrBackstop } from "./mock-preview.ts";

/**
 * What `clipMain` is wired with. `ocr` is the OCR backstop engine (spec §2.7; build PR B6).
 * The `myco clip` entry point (`scripts/myco-clip.ts`) passes none, so a recorded run's frames
 * (`--frames`, `--sealed-capture`: provenance `file`) are refused with CLIP_OCR_UNAVAILABLE
 * until B6 lands an engine (verdict #714 NB9, confirmed by the lead; the unlock is #839). No
 * flag sets it.
 */
export interface ClipDeps {
  readonly ocr?: OcrBackstop;
}

export const EXIT_OK = 0;
export const EXIT_REFUSED = 1;
export const EXIT_USAGE = 3;

export const CLIP_USAGE = `usage:
  myco clip export --run <runId> --task <taskId> --from <i> --to <j> --decision-log <file>
                   (--frames <dir> | --sealed-capture <vaultRoot> | --demo-frames <replayDir>)
                   --out <path.gif> [--width <px>] [--identity-file <file>] [--user-file <file>]
                   [--json]
  myco clip verify <clip.gif> --sidecar <clip.myco.json> --decision-log <file> [--json]

--demo-frames is a recorded mock demo's <out>/replay (myco-gate demo, myco watch --demo):
each frame is re-drawn here and used only when it equals the recorded SVG.
export writes one MOCK-watermarked preview GIF to --out (never overwritten) and nothing else.
verify refuses a clip without a sidecar (CLIP_NO_SIDECAR); a mock preview never has one.
exit: 0 exported, 1 refused (a CLIP_* code), ${EXIT_USAGE} usage
`;

/** Every flag `myco clip export` accepts. None marks a run real or drops the watermark. */
export const EXPORT_FLAGS: readonly string[] = [
  "--run",
  "--task",
  "--from",
  "--to",
  "--decision-log",
  "--frames",
  "--sealed-capture",
  "--demo-frames",
  "--out",
  "--width",
  "--identity-file",
  "--user-file",
];
export const VERIFY_FLAGS: readonly string[] = [
  "--sidecar",
  "--decision-log",
  "--expect-log-sha256",
];

class UsageError extends Error {}

function parseFlags(argv: readonly string[], allowed: readonly string[]) {
  const values = new Map<string, string>();
  const positional: string[] = [];
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if (!allowed.includes(arg)) throw new UsageError(`unknown option ${arg}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
    if (values.has(arg)) throw new UsageError(`${arg} given twice`);
    values.set(arg, value);
    i += 1;
  }
  return { values, positional, json };
}

const ORDINAL = /^(0|[1-9]\d{0,5})$/;

/** Create `path` exclusively and write `bytes`; false if it exists or cannot be created. */
function writeExclusive(path: string, bytes: Buffer): boolean {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
  } catch {
    return false;
  }
  try {
    let at = 0;
    while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at);
    return true;
  } finally {
    closeSync(fd);
  }
}

/**
 * The one target `--out` resolves to (`resolveOut`, #776), or null when it is refused: it does
 * not resolve to one target, it is a symlink (dangling or not), it lies inside any input
 * directory (each in its kernel and textual forms), or something already exists there. All of
 * it is checked before any input is read (verdict #714 NB4); the exclusive create at the write
 * still refuses a path that appears in between.
 */
function checkOut(out: string, roots: readonly string[]): string | null {
  try {
    // Resolves `out` to one target, refuses a symlink there, and refuses a target inside any root.
    assertOutOutside(out, roots);
    const target = resolveOut(out);
    return lstatSync(target, { throwIfNoEntry: false }) === undefined ? target : null;
  } catch (error) {
    if (error instanceof ProofExportError) return null;
    throw error;
  }
}

function refuse(io: { stdout: Writable; stderr: Writable }, json: boolean, code: ClipCode): number {
  if (json) io.stdout.write(`${JSON.stringify({ ok: false, code })}\n`);
  else io.stderr.write(`myco clip: refused: ${code}\n`);
  return EXIT_REFUSED;
}

/** An identity file that cannot be read: fixed text, never the path. Nothing was read or written. */
function refuseIdentity(io: { stdout: Writable; stderr: Writable }, json: boolean): number {
  if (json) io.stdout.write(`${JSON.stringify({ ok: false, identity: "unreadable" })}\n`);
  else
    io.stderr.write(
      "myco clip: refused: --identity-file or --user-file cannot be read (nothing written)\n",
    );
  return EXIT_REFUSED;
}

/** `--out` refused: structural text only, never the path. Nothing was written. */
function refuseOut(io: { stdout: Writable; stderr: Writable }, json: boolean): number {
  if (json) io.stdout.write(`${JSON.stringify({ ok: false, out: "refused" })}\n`);
  else
    io.stderr.write(
      "myco clip: refused: --out exists, is a symlink, is inside an input directory or cannot be resolved (nothing written)\n",
    );
  return EXIT_REFUSED;
}

function runExport(
  argv: readonly string[],
  io: { stdout: Writable; stderr: Writable },
  deps: ClipDeps,
): number {
  const { values, positional, json } = parseFlags(argv, EXPORT_FLAGS);
  if (positional.length > 0) throw new UsageError("export takes no positional argument");
  const need = (flag: string) => {
    const v = values.get(flag);
    if (v === undefined) throw new UsageError(`${flag} is required`);
    return v;
  };
  const runId = need("--run");
  const taskId = need("--task");
  if (!isSafeId(runId) || !isSafeId(taskId))
    throw new UsageError("--run and --task must be safe ids");
  const fromText = need("--from");
  const toText = need("--to");
  if (!ORDINAL.test(fromText) || !ORDINAL.test(toText))
    throw new UsageError("--from and --to are frame ordinals");
  const widthText = values.get("--width");
  if (widthText !== undefined && !/^\d{1,4}$/.test(widthText))
    throw new UsageError("--width is a pixel count");
  const logPath = need("--decision-log");
  const out = need("--out");
  const framesDir = values.get("--frames");
  const sealed = values.get("--sealed-capture");
  const demoFrames = values.get("--demo-frames");
  if ([framesDir, sealed, demoFrames].filter((v) => v !== undefined).length !== 1)
    throw new UsageError("give --frames, --sealed-capture or --demo-frames (exactly one)");
  const frameRoot = (framesDir ?? sealed ?? demoFrames) as string;
  const identityFiles = [values.get("--identity-file"), values.get("--user-file")].filter(
    (p): p is string => p !== undefined,
  );
  // `--out` is checked before anything is read, as proof `--out` is (#776): it must resolve to
  // one target, not be a symlink (dangling or not), and lie outside every input directory.
  const target = checkOut(out, [
    frameRoot,
    ...fileRoots(logPath),
    ...identityFiles.flatMap((p) => fileRoots(p)),
  ]);
  if (target === null) return refuseOut(io, json);
  // The identity files next, before any frame or log is read: the guard must exist first.
  let names: string[];
  try {
    names = identityFiles.flatMap((p) => readIdentityLines(p));
  } catch {
    return refuseIdentity(io, json);
  }
  const guard = guardWithHost({ names, homes: [] });
  // A recorded mock demo's frames are re-drawn in this process and used only when they equal
  // the recorded SVG (`demo-frames.ts`, issue #1019); the other two layouts are PNG files.
  const source =
    demoFrames !== undefined
      ? recordedDemoFrameSource(frameRoot, new Set([runId]))
      : directoryFrameSource(
          frameRoot,
          framesDir !== undefined ? "per-run" : "sealed",
          new Set([runId]),
        );
  const manifestPath = source.timelineFile?.(runId) ?? null;
  // As the watch view reads a run's own log: a missing log is an empty one; anything at the path
  // that is not a readable regular file (a symlink, a FIFO, a directory) is never read as empty.
  const log = readRegular(logPath);
  if (log === null && !isAbsent(logPath)) return refuse(io, json, "CLIP_TIMELINE");
  const join = joinTimeline({
    binding: { taskId, runId },
    listedRuns: new Set([runId]),
    manifest: manifestPath === null ? { kind: "absent" } : readManifest(manifestPath),
    frameCount: source.count(runId),
    frameBytes: (index) => source.read(runId, index)?.bytes ?? null,
    log: log ?? Buffer.alloc(0),
  });
  const preview = exportMockPreview({
    runId,
    taskId,
    from: Number(fromText),
    to: Number(toText),
    join,
    frame: (index) => source.read(runId, index),
    needles: hostNeedles(),
    guard,
    ...(deps.ocr === undefined ? {} : { ocr: deps.ocr }),
    ...(widthText === undefined ? {} : { width: Number(widthText) }),
  });
  if (!preview.ok) return refuse(io, json, preview.code);
  if (!writeExclusive(target, preview.gif)) return refuseOut(io, json);
  const summary = {
    schema: "myco.clip-export/1",
    ok: true,
    mock: true,
    watermark: MOCK_BAND,
    evidence: false,
    frames: preview.frames,
    width: preview.width,
    height: preview.height,
    bytes: preview.gif.length,
  };
  io.stdout.write(
    json
      ? `${JSON.stringify(summary)}\n`
      : `wrote a MOCK preview (not evidence): ${preview.frames} frame(s), ${preview.gif.length} bytes\n`,
  );
  return EXIT_OK;
}

function runVerify(argv: readonly string[], io: { stdout: Writable; stderr: Writable }): number {
  const { values, positional, json } = parseFlags(argv, VERIFY_FLAGS);
  if (positional.length !== 1) throw new UsageError("verify takes one clip path");
  const sidecar = values.get("--sidecar");
  if (sidecar === undefined || values.get("--decision-log") === undefined)
    throw new UsageError("--sidecar and --decision-log are required");
  // A mock preview has no sidecar: it is never evidence and never verifies.
  if (readRegular(sidecar) === null) return refuse(io, json, "CLIP_NO_SIDECAR");
  // No sidecar schema is accepted until the evidence clip lands (build PR B6).
  return refuse(io, json, "CLIP_SCHEMA");
}

export function clipMain(
  argv: readonly string[],
  io: { readonly stdout: Writable; readonly stderr: Writable },
  deps: ClipDeps = {},
): number {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    io.stdout.write(CLIP_USAGE);
    return command === undefined ? EXIT_USAGE : EXIT_OK;
  }
  try {
    if (command === "export") return runExport(rest, io, deps);
    if (command === "verify") return runVerify(rest, io);
    throw new UsageError(`unknown command ${command}`);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr.write(`myco clip: ${error.message}\n${CLIP_USAGE}`);
      return EXIT_USAGE;
    }
    // Anything else is not a refusal the export decided: fixed text that claims no CLIP_* code
    // (round 1 printed CLIP_FRAME_REFUSED), and JSON when --json was given (verdict #714 nit 1).
    if (rest.includes("--json"))
      io.stdout.write(`${JSON.stringify({ ok: false, error: "internal" })}\n`);
    else io.stderr.write("myco clip: refused: internal error\n");
    return EXIT_REFUSED;
  }
}
