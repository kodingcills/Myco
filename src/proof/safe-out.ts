/**
 * Track Q: where the proof CLI may write its `--out` (#737 item 3). `export-pilot` (#674, #717)
 * already refused an output inside what it reads and wrote through a temporary file and a
 * rename; `export` and `report` adopt the same two rules here:
 *
 *  - containment (`assertOutOutside`): an `--out` that is itself a symlink (even a dangling one,
 *    which a write would follow to create its target) is refused, and so is an `--out` inside any
 *    input directory, symlinks followed on the path's existing prefix (so a symlinked parent that
 *    leads into an input directory is refused too). An input file contributes the directory it is
 *    named through and the directory of its real path (`fileRoots`), so a symlinked input file
 *    does not hide the directory it really lives in;
 *  - replace, never write through (`replaceFile`): the bytes go to a new temporary file beside
 *    `--out` (created exclusively, so a planted file or symlink there is not followed) and are
 *    renamed into place. The rename replaces the directory entry, so an existing `--out` that is a
 *    hard link to an input file is unlinked, never written through.
 *
 * Refusals are `ProofExportError("PROOF_OUT")` with a structural message: never a path.
 */
import { existsSync, lstatSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ProofExportError } from "./bundle.ts";

const fail = (code: string, message: string): never => {
  throw new ProofExportError(code, message);
};

/**
 * The real path of `p`: symlinks followed on its longest existing prefix, the rest (the parts
 * that do not exist yet, which a write would create) appended as given.
 */
export function realOf(p: string): string {
  let at = resolve(p);
  const rest: string[] = [];
  while (!existsSync(at) && dirname(at) !== at) {
    rest.unshift(basename(at));
    at = dirname(at);
  }
  return join(existsSync(at) ? realpathSync.native(at) : at, ...rest);
}

/** Whether `target` is `root` or below it, both resolved with `realOf`. */
export function isInside(target: string, root: string): boolean {
  const rel = relative(realOf(root), realOf(target));
  return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/**
 * The input directories one input FILE contributes: the directory it was named through, and the
 * directory of its real path (every symlink followed, the link at the file itself included), so an
 * `--out` at, or beside, the file a symlinked input points to is refused (#737 item 3, round 2 B1).
 * A hard link has no "real" path to find; `replaceFile`'s rename never writes through one.
 */
export function fileRoots(path: string): string[] {
  const at = resolve(path);
  return [dirname(at), dirname(realOf(at))];
}

/** Whether a directory entry exists at `path` (a symlink counts, even a dangling one). */
function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuse an `--out` that is a symlink, or that lies inside any of `roots` (the command's input
 * directories), each compared as given and as resolved.
 */
export function assertOutOutside(out: string, roots: readonly string[]): void {
  if (entryExists(out) && lstatSync(out).isSymbolicLink())
    fail("PROOF_OUT", "the output path is a symlink");
  for (const root of roots)
    if (isInside(out, root)) fail("PROOF_OUT", "the output path is inside an input directory");
}

/**
 * Write `text` to `out` through a temporary file in the same directory and a rename (see the
 * header). The temporary file never outlives the call.
 */
export function replaceFile(out: string, text: string): void {
  const temp = join(dirname(resolve(out)), `.${basename(out)}.${process.pid}.tmp`);
  // Only an entry this call created is removed: a file or symlink already at the temporary name
  // (which made the exclusive create fail) is left alone (round 1, N2).
  let created = false;
  try {
    writeFileSync(temp, text, { flag: "wx" });
    created = true;
    renameSync(temp, out);
    created = false;
  } finally {
    if (created) rmSync(temp, { force: true });
  }
}

/** `assertOutOutside`, then `replaceFile`: the one write path of `export` and `report`. */
export function writeOutside(out: string, roots: readonly string[], text: string): void {
  assertOutOutside(out, roots);
  replaceFile(out, text);
}
