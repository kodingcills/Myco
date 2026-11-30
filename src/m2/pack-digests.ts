/**
 * The producer side of a pack's digest manifest (#814; lead ruling on #787, D3). The benchmark
 * site (`src/benchmark/site/packs.ts`) shows a number for an M2 evidence pack only when its
 * digest manifest is committed with it:
 *
 *  - location: `<pack parent>/pack-digests/<pack>.sha256` (`digestManifestPathFor`), outside the
 *    pack directory, because `readPack` refuses any extra file inside a pack. For a committed
 *    pack the parent is `docs/research/experiments`, the site's `PACKS_ROOT`;
 *  - format: canonical, sorted `sha256sum` format, paths relative to the pack's parent;
 *  - coverage: every file of the pack, at any depth, plus its attempt anchor
 *    (`attempt-anchors/<pack>.jsonl`, `anchorPathFor`) when the pack has one;
 *  - the page's digest is the SHA-256 of the manifest's raw bytes.
 *
 * The manifest's bytes come from the site's own `digestManifest`, and every check here is the
 * site's own (`digestManifestErrors`, `pathErrors`, `markerErrors`, `labelErrors`,
 * `nonResultLabel`), so the producer, the M2 pack CLI (`scripts/m2-evidence-check.ts`) and the
 * site cannot disagree on the format.
 *
 * `writePackDigests` is the ONE place a manifest is written. It is called last, once the pack is
 * complete, and it writes nothing (returning the reasons) for a pack the site must never publish:
 *
 *  - a simulated, MOCK, smoke, plumbing, dry-run, fixture or experiment pack: a marker file at
 *    any depth (the site's `NON_RESULT_MARKERS`), a non-result label in its name, paths, trial
 *    keys, cause details, grade reasons or README, rows from a planner that is not a Claude model
 *    id (`packProvenanceErrors`), or a manifest other than `myco.m2.pack/1` (a corrections A/B
 *    pack is experiment-only);
 *  - a halted or interrupted pack: a run-control file left in it (`RUN_CONTROL_FILES`: a PAUSE
 *    file, a runner lock, a live heartbeat, a runner progress file, a `.tmp` leftover of an
 *    interrupted atomic write), or any `checkPack` error (an attempt started and never ended,
 *    fewer rows than `expectTrials`, a ledger head that does not match its pin or its anchor);
 *  - a pack the site would refuse on its paths: a symlink or other non-file entry, a path that
 *    is not printable ASCII;
 *  - a pack that already has a different manifest: a manifest is never overwritten.
 *
 * The write is atomic (a temporary file in `pack-digests/`, then a rename). After the rename the
 * pack is read again and the manifest checked against it; if a file changed meanwhile, the
 * manifest is removed and the write refused, so a manifest always pins the finished pack. The
 * manifest is built from the same read of the pack that the refusals were decided on, so a file
 * changed after that read is never pinned.
 *
 * A temporary file left by a crash sits in `pack-digests/` under a name that is not
 * `<pack>.sha256`, so the site and `m2-evidence-check --all` refuse it as a stray file.
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sha256Hex } from "../benchmark/release/package.ts";
import {
  ANCHORS_DIR,
  DIGESTS_DIR,
  digestManifest,
  digestManifestErrors,
  labelErrors,
  markerErrors,
  PACK_PREFIX,
  PACKS_ROOT,
  type PackFile,
  pathErrors,
} from "../benchmark/site/packs.ts";
import { nonResultLabel } from "../benchmark/site/results.ts";
import { checkPack, readPack } from "./evidence.ts";
import { packProvenanceErrors } from "./provenance.ts";

export { DIGESTS_DIR };

/** The only pack manifest the site publishes (`src/m2/evidence.ts` `PackManifest`). */
export const PUBLISHABLE_PACK_SCHEMA = "myco.m2.pack/1";

/**
 * Files a runner writes to control or report a run in progress (`src/pilot/runner.ts`,
 * `src/baseline/hcu-shell-live/runner.ts`, `src/watch/run-dir.ts`). Found anywhere in a pack, at
 * any depth and in any case, they mean the pack was copied from a run that was paused, halted,
 * interrupted or still running: never finalized.
 */
export const RUN_CONTROL_FILES: readonly string[] = [
  "PAUSE",
  "pilot.lock",
  "live-status.json",
  "pilot-progress.jsonl",
  "progress.json",
];

/** Where pack `packDir`'s digest manifest lives: `<pack parent>/pack-digests/<pack>.sha256`. */
export function digestManifestPathFor(packDir: string): string {
  const dir = resolve(packDir);
  return join(dirname(dir), DIGESTS_DIR, `${basename(dir)}.sha256`);
}

/** Where pack `packDir`'s attempt anchor lives (as `anchorPathFor`, `src/m2/attempt-ledger.ts`). */
function anchorPath(packDir: string): string {
  const dir = resolve(packDir);
  return join(dirname(dir), ANCHORS_DIR, `${basename(dir)}.jsonl`);
}

/** A pack's files as the site reads them, and what keeps them from being pinned. */
export interface PackFiles {
  /** Every file of the pack and its anchor, named as the site names them (`PACKS_ROOT/...`). */
  readonly files: readonly PackFile[];
  /** Pack-relative paths of every file in the pack (the anchor excluded). */
  readonly rels: readonly string[];
  /** Entries that are not regular files (a symlink, a socket): the site refuses them. */
  readonly errors: readonly string[];
}

/**
 * Reads every file of pack `packDir`, at any depth, and its attempt anchor, from the working
 * tree. The site names a file by its repo path; the manifest holds the part below `PACKS_ROOT`,
 * so each file is named `PACKS_ROOT/<path relative to the pack's parent>`, whatever the parent
 * really is: the manifest's bytes are then exactly the site's for the same files.
 */
export function readPackFiles(packDir: string): PackFiles {
  const dir = resolve(packDir);
  const name = basename(dir);
  const files: PackFile[] = [];
  const rels: string[] = [];
  const errors: string[] = [];
  const walk = (abs: string, rel: string): void => {
    for (const entry of readdirSync(abs).sort()) {
      const childAbs = join(abs, entry);
      const childRel = rel === "" ? entry : `${rel}/${entry}`;
      const st = lstatSync(childAbs);
      if (st.isDirectory()) walk(childAbs, childRel);
      else if (st.isFile()) {
        rels.push(childRel);
        files.push({ path: `${PACKS_ROOT}/${name}/${childRel}`, bytes: readFileSync(childAbs) });
      } else errors.push(`${name}/${childRel}: not a regular file (a symlink or other entry)`);
    }
  };
  walk(dir, "");
  const anchor = anchorPath(dir);
  if (existsSync(anchor) || isLink(anchor)) {
    if (lstatSync(anchor).isFile())
      files.push({
        path: `${PACKS_ROOT}/${ANCHORS_DIR}/${name}.jsonl`,
        bytes: readFileSync(anchor),
      });
    else errors.push(`${ANCHORS_DIR}/${name}.jsonl: not a regular file (a symlink or other entry)`);
  }
  return { files, rels, errors };
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The canonical digest manifest of pack `packDir` as it stands on disk (no guard applied). */
export function packDigestManifest(packDir: string): string {
  return digestManifest(readPackFiles(packDir).files);
}

/**
 * Why pack `packDir`'s committed digest manifest does not pin exactly the pack's files and its
 * anchor in the canonical form; empty when it does. The site's own check (`digestManifestErrors`,
 * a raw byte comparison) plus its path rules. Used by the M2 pack CLI, so the evidence check and
 * the site agree.
 */
export function packDigestErrors(packDir: string): string[] {
  const { files, errors } = readPackFiles(packDir);
  const at = digestManifestPathFor(packDir);
  const manifest = existsSync(at) || isLink(at) ? readManifest(at) : undefined;
  if (manifest instanceof Error) return [manifest.message, ...errors];
  return [
    ...digestManifestErrors(manifest, files),
    ...errors,
    ...pathErrors(files.map((f) => f.path)),
  ];
}

function readManifest(at: string): Uint8Array | Error {
  if (!lstatSync(at).isFile())
    return new Error(`${basename(at)}: the digest manifest is not a regular file`);
  return readFileSync(at);
}

export type DigestWrite =
  | {
      readonly written: true;
      readonly path: string;
      readonly sha256: string;
      readonly files: number;
    }
  | { readonly written: false; readonly path: string; readonly reasons: readonly string[] };

/**
 * The two file-system steps of the atomic write. A seam for tests only: they record the steps,
 * fail one, or change a pack file between the rename and the re-read. Production passes nothing
 * and gets `NODE_WRITE_STEPS`.
 */
export interface DigestWriteSteps {
  /** Creates `path` with `bytes`; fails if it exists. */
  readonly writeNew: (path: string, bytes: Uint8Array) => void;
  /** Renames `from` to `to`. */
  readonly rename: (from: string, to: string) => void;
}

const NODE_WRITE_STEPS: DigestWriteSteps = {
  writeNew: (path, bytes) => writeFileSync(path, bytes, { flag: "wx" }),
  rename: (from, to) => renameSync(from, to),
};

export interface WriteDigestsOptions {
  /** validate-live over the pack's run directories (`readPack`); tests pass a fake. */
  readonly validateRuns: (runsDir: string, expect: number) => { ok: boolean; detail: string };
  /** Tests only: the write's file-system steps (default `NODE_WRITE_STEPS`). */
  readonly steps?: DigestWriteSteps;
}

/** The pack manifest's `schema`, or null when pack.json is missing or not JSON. */
function packSchema(dir: string): unknown {
  try {
    const m = JSON.parse(readFileSync(join(dir, "pack.json"), "utf8")) as { schema?: unknown };
    return m?.schema ?? null;
  } catch {
    return null;
  }
}

/** Every run-control file (`RUN_CONTROL_FILES`, or a `.tmp` leftover) among pack paths `rels`. */
export function runControlErrors(rels: readonly string[]): string[] {
  const errors: string[] = [];
  for (const rel of rels) {
    const leaf = (rel.split("/").at(-1) ?? rel).toLowerCase();
    const control = RUN_CONTROL_FILES.find((f) => f.toLowerCase() === leaf);
    if (control !== undefined)
      errors.push(
        `the pack holds the run-control file ${rel}: it was copied from a paused, halted, interrupted or running run`,
      );
    else if (leaf.endsWith(".tmp") || leaf.includes(".tmp-"))
      errors.push(
        `the pack holds ${rel}, a leftover of an interrupted write: an interrupted pack is never finalized`,
      );
  }
  return errors;
}

/**
 * Why pack `packDir` must get no digest manifest; empty when it may. Every reason is one the
 * site refuses the pack for too, or a halted or interrupted run; the producer never helps a
 * non-result pack publish.
 */
export function digestRefusals(packDir: string, opts: WriteDigestsOptions): string[] {
  return assessPack(packDir, opts).reasons;
}

/**
 * `digestRefusals`, and the pack files they were decided on. The manifest is built from these
 * same files, never from a second read, so a file changed after the refusals were decided is
 * never pinned: the post-write check finds it and the write is refused.
 */
function assessPack(
  packDir: string,
  opts: WriteDigestsOptions,
): { reasons: string[]; files: readonly PackFile[] } {
  const dir = resolve(packDir);
  const name = basename(dir);
  if (!existsSync(dir) || !lstatSync(dir).isDirectory())
    return { reasons: [`${packDir}: no pack directory`], files: [] };
  const reasons: string[] = [];
  if (!name.startsWith(PACK_PREFIX))
    reasons.push(`${name}: a pack directory is named ${PACK_PREFIX}<name>`);
  const label = nonResultLabel(name);
  if (label !== null)
    reasons.push(`the pack's name carries the non-result label "${label}": never a result`);
  const { files, rels, errors } = readPackFiles(dir);
  reasons.push(...errors);
  reasons.push(...pathErrors(files.map((f) => f.path)));
  reasons.push(...markerErrors(rels));
  reasons.push(...runControlErrors(rels));
  const schema = packSchema(dir);
  if (schema !== PUBLISHABLE_PACK_SCHEMA) {
    reasons.push(
      `pack.json schema is ${JSON.stringify(schema)}, not ${PUBLISHABLE_PACK_SCHEMA}: only an M2 evidence pack is published (a corrections A/B pack is experiment-only)`,
    );
    return { reasons, files };
  }
  const input = readPack(dir, opts.validateRuns);
  reasons.push(...checkPack(input).errors.map((e) => `pack check: ${e}`));
  reasons.push(...packProvenanceErrors(dir, input.arm).map((e) => `provenance: ${e}`));
  const readme = files.find((f) => f.path === `${PACKS_ROOT}/${name}/README.md`)?.bytes;
  reasons.push(...labelErrors(rels, input.arm, input.grades, readme));
  return { reasons, files };
}

/**
 * Writes pack `packDir`'s digest manifest, last, atomically, or nothing (see the module comment).
 * Call it once every file of the pack, and its anchor, is in place.
 */
export function writePackDigests(packDir: string, opts: WriteDigestsOptions): DigestWrite {
  const at = digestManifestPathFor(packDir);
  const refused = (reasons: readonly string[]): DigestWrite => ({
    written: false,
    path: at,
    reasons,
  });
  const { reasons, files } = assessPack(packDir, opts);
  if (reasons.length > 0) return refused(reasons);
  const bytes = new TextEncoder().encode(digestManifest(files));
  if (existsSync(at) || isLink(at)) {
    const held = readManifest(at);
    if (held instanceof Error) return refused([held.message]);
    if (Buffer.compare(Buffer.from(held), Buffer.from(bytes)) !== 0)
      return refused([
        `${at} exists and differs: a digest manifest is never overwritten (remove it by hand, in review, if the pack really changed)`,
      ]);
    return { written: true, path: at, sha256: sha256Hex(held), files: files.length };
  }
  mkdirSync(dirname(at), { recursive: true });
  // A fresh name every time, so a temporary file left by a crashed run (even one that had the
  // same pid) never blocks the next write; the leftover itself is a stray file the site refuses.
  const tmp = join(dirname(at), `.${basename(at)}.tmp-${process.pid}-${randomUUID()}`);
  const steps = opts.steps ?? NODE_WRITE_STEPS;
  try {
    steps.writeNew(tmp, bytes);
    steps.rename(tmp, at);
  } finally {
    rmSync(tmp, { force: true });
  }
  // Written last: the pack must still be exactly what the manifest pins.
  const drift = packDigestErrors(packDir);
  if (drift.length > 0) {
    rmSync(at, { force: true });
    return refused([
      "a pack file changed while its digest manifest was written: the manifest is written last, once the pack is complete",
      ...drift,
    ]);
  }
  return { written: true, path: at, sha256: sha256Hex(bytes), files: files.length };
}
