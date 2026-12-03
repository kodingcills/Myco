/**
 * Track Q: where the proof CLI may write its `--out` (#737 item 3). `export-pilot` (#674, #717)
 * already refused an output inside what it reads and wrote through a temporary file and a
 * rename; `export` and `report` adopt the same rules here, and all three share them:
 *
 *  - kernel resolution (`realOf`): every path is resolved the way the kernel resolves it, one
 *    component at a time from the left, each symlink followed when it is reached, so a `..` goes
 *    up from the symlink's real TARGET, never from the link's own directory. No step removes
 *    `dir/..` textually before `dir` is known not to be a symlink (#737 item 3, round 2 B2);
 *  - one target (`resolveOut`): `--out` is resolved once to a real directory plus a final name.
 *    An `--out` whose kernel resolution and textual resolution (`path.resolve`) disagree, that is
 *    a `..` after a symlinked directory, is refused outright, as is a `..` after a directory that
 *    does not exist, a final component of `.` or `..`, and a path that cannot be resolved (a
 *    symlink loop, a component under a file, a parent that is a file). The containment check and
 *    the write each resolve `--out` this way, and the write checks containment again itself
 *    (`replaceFile`, below);
 *  - containment (`assertOutOutside`): an `--out` whose resolved target is a symlink (even a
 *    dangling one, which a write would follow to create its target) is refused, and so is an
 *    `--out` whose resolved target lies inside any input directory. Each input directory is
 *    resolved both ways (kernel and textual, `rootForms`), so a reader that normalises a path
 *    textually and one that hands it to the kernel are both covered. An input FILE contributes
 *    the directory it is named through and the directory of its real path (`fileRoots`), so a
 *    symlinked input file does not hide the directory it really lives in. The directory of an
 *    intermediate link in a chain of symlinks is not an input directory; the file there is a
 *    link, and an `--out` at it is refused as a symlink;
 *  - replace, never write through (`replaceFile`): the bytes go to a new temporary file in the
 *    resolved target's real directory (created exclusively, so a planted file or symlink there is
 *    not followed) and are renamed onto the resolved target. The rename replaces the directory
 *    entry, so an existing `--out` that is a hard link to an input file is unlinked, never
 *    written through;
 *  - re-check before the rename (#793): `replaceFile` is given the input directories. It checks
 *    the resolved target against them before it creates the temporary file and again
 *    IMMEDIATELY before the rename: `--out` is resolved again and must give the same target, the
 *    target must still be outside every input directory (and not a symlink), and the temporary
 *    file's real directory must be outside every input directory. That real directory is the
 *    realpath of the file's parent, taken right after the file was created, and it counts only
 *    when the file found there by name is the file this call created (same device and inode);
 *    an unconfirmed one is refused. Otherwise the write is refused and the temporary file is
 *    removed (only while it is still the file this call created). So a symlink swapped into the
 *    output path while the command reads its inputs, or while the temporary file is created and
 *    written, is refused before the rename;
 *  - a raced write ends in a refusal, never a raw error (#834): a symlink that vanishes or stops
 *    being a symlink between `realOf`'s `lstat` of it and its `readlink` makes the path
 *    unresolvable (fail closed: an `--out` is refused, and an input whose real path was not found
 *    contributes `UNRESOLVABLE_ROOT` instead of a directory), each "exists, then what is it"
 *    check is one `lstat`, and a failed exclusive create or rename (a component gone or changed
 *    type: `ENOENT`, `ENOTDIR`, `EINVAL`; an entry already at the temporary name: `EEXIST`) is
 *    refused with `code`, its message naming the errno only;
 *  - a root named by a path is only as good as the moment it is resolved: `isInside` resolves it
 *    again at each check, and a link that is absent, or points elsewhere, at that moment narrows
 *    it to what the path names then. So a path root alone does not cover the directory a file
 *    was READ from. That is what pinned reads are for (#851 round 2 B3);
 *  - pinned reads (`readPinned`): `export` and `export-pilot` read every input file through one
 *    file descriptor, then resolve the path's real path and require the entry there to be the
 *    file that was read (same device and inode); otherwise the command is refused with `code`.
 *    The directory of that real path becomes a `FixedRoot`: compared as given, never resolved
 *    again, so no link changed before, during or after the read can narrow it, and the file must
 *    still be at that real path at every check (`assertRootsStable`), so an input directory moved
 *    away during the command is refused, not missed. The directory of every file actually read
 *    is therefore an input directory, whatever the paths named while it was read.
 *
 * LIMIT (narrowed, not closed): Node has no `openat` or `renameat`, so every call here names a
 * path that the kernel walks again, and a check cannot be bound to the rename. A path component
 * changed by another process in the remaining window, after the last re-check and before the
 * rename's own lookup, is not detected. The window is now a few path lookups wide, not the whole
 * command. A pinned file is identified by device and inode only, so of a file with several hard
 * links only the name its path resolves to counts. `report` and `watch clip` do not pin their
 * reads: their inputs are covered by path roots, at the moments those are resolved. Also, a
 * refused write can remove its temporary file only by path: the path it was
 * created through, or its confirmed real directory. A temporary file that neither path reaches
 * any more (its directory moved away after the file was created, or the path changed and changed
 * back between the create and the lookup of its real directory) is left where it is, which can be
 * an input directory; the write is still refused, and nothing is renamed. A concurrent local
 * writer inside the output path is outside the harness trust model.
 *
 * Refusals are `ProofExportError("PROOF_OUT")` with a structural message: never a path.
 */
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { ProofExportError } from "./bundle.ts";

const fail = (code: string, message: string): never => {
  throw new ProofExportError(code, message);
};

/** Linux's limit on symlinks followed in one lookup (`MAXSYMLINKS`); more is ELOOP. */
const MAX_LINKS = 40;

/** The root of `p` and its components (empty and `.` components dropped, `..` kept). */
function components(p: string): { root: string; parts: string[] } {
  const root = parse(p).root;
  const parts = p
    .slice(root.length)
    .split(sep === "\\" ? /[\\/]+/ : "/")
    .filter((c) => c !== "" && c !== ".");
  return { root, parts };
}

/**
 * The real path of `p` as the kernel resolves it: components walked from the left, each symlink
 * followed when it is reached (its target spliced in, relative to the link's real directory),
 * each `..` taken from the real directory reached so far. Components that do not exist yet
 * (which a write would create) are appended as given. `undefined` when the kernel could not
 * resolve it either: a `..` after a component that does not exist, more than `MAX_LINKS`
 * symlinks, or a lookup error other than "does not exist" (a component under a file, say).
 */
export function realOf(p: string): string | undefined {
  let start = p;
  if (!isAbsolute(p)) {
    try {
      start = `${realpathSync.native(process.cwd())}${sep}${p}`;
    } catch {
      // The working directory itself cannot be resolved (removed, say): unresolvable (#834 N3).
      return undefined;
    }
  }
  const { root, parts } = components(start);
  const queue = [...parts];
  let cur = root;
  let existing: string | undefined; // the last existing directory, once a component is missing
  const tail: string[] = [];
  let links = 0;
  while (queue.length > 0) {
    const c = queue.shift() as string;
    if (c === "..") {
      if (existing !== undefined) return undefined; // the kernel: ENOENT
      cur = dirname(cur);
      continue;
    }
    if (existing !== undefined) {
      tail.push(c);
      continue;
    }
    const next = join(cur, c);
    let isLink: boolean;
    try {
      isLink = lstatSync(next).isSymbolicLink();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      existing = cur;
      tail.push(c);
      continue;
    }
    if (!isLink) {
      cur = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) return undefined;
    let link: string;
    try {
      link = readlinkSync(next);
    } catch {
      // The link changed between the `lstat` and here (removed: ENOENT; replaced by something
      // that is not a link: EINVAL). The path is not one target: unresolvable, fail closed (#834).
      return undefined;
    }
    if (isAbsolute(link)) cur = parse(link).root;
    queue.unshift(...components(link).parts);
  }
  // `cur` (or `existing`) has no symlink left in it; realpath only canonicalises it (the case of
  // each name on a case-insensitive file system, `/var` -> `/private/var` style roots).
  try {
    return join(realpathSync.native(existing ?? cur), ...tail);
  } catch {
    return undefined;
  }
}

/**
 * The root an input contributes in place of a real directory it could not resolve (`fileRoots`,
 * `pilotRoots` in `from-pilot.ts`): it stays unresolvable however often it is compared, so it
 * contains everything (fail closed). Falling back to the path itself would let a later lookup,
 * after a raced link is back, stand in for the real directory that was never found (#834, round 1
 * B1). Not a path: a NUL byte never appears in one.
 */
export const UNRESOLVABLE_ROOT = "\0unresolvable";

/** The file a `FixedRoot` was pinned by: its real path, device and inode when it was read. */
export interface PinnedFile {
  readonly real: string;
  readonly dev: number;
  readonly ino: number;
}

/**
 * An input directory fixed when an input file was read (`readPinned`, #851 round 2 B3). `dir` is
 * a real path, compared as given and never resolved again, so a link changed afterwards cannot
 * narrow it (it is also compared as the kernel resolves it now). `pin`, when set, is the file
 * read there: it must still be at its real path at every check (`assertRootsStable`).
 */
export interface FixedRoot {
  readonly dir: string;
  readonly pin?: PinnedFile;
}

/** An input directory: a path, resolved again at each check, or a root fixed by a read. */
export type InputRoot = string | FixedRoot;

/** `path.resolve(p)`, or `undefined` when the working directory cannot be read (#851 N2). */
function resolveOrUndefined(p: string): string | undefined {
  try {
    return resolve(p);
  } catch {
    return undefined;
  }
}

/**
 * The forms one input directory can take: as the kernel resolves it, and as a reader that first
 * normalises it textually (`path.resolve`, `path.join`) would reach it. Both are roots, so an
 * `--out` is refused if either reader would read there. A `FixedRoot` is its `dir` as given plus
 * that `dir` as the kernel resolves it now. `undefined` (unresolvable) is kept, and `isInside`
 * treats it as containing everything: fail closed.
 */
function rootForms(root: InputRoot): (string | undefined)[] {
  if (typeof root !== "string") return [root.dir, realOf(root.dir)];
  if (root === UNRESOLVABLE_ROOT) return [undefined];
  const textual = resolveOrUndefined(root);
  return [realOf(root), textual === undefined ? undefined : realOf(textual)];
}

/** Whether the resolved `target` is `root` or below it. An unresolvable root contains all. */
function within(target: string, root: string | undefined): boolean {
  if (root === undefined) return true;
  const rel = relative(root, target);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/**
 * Whether `target` is `root` or below it, `target` resolved by the kernel and `root` in both of
 * its forms (`rootForms`). An unresolvable `target` counts as inside: fail closed.
 */
export function isInside(target: string, root: InputRoot): boolean {
  const t = realOf(target);
  if (t === undefined) return true;
  return rootForms(root).some((r) => within(t, r));
}

/**
 * Split `p` into the path of its parent as written and its final name, without normalising
 * anything. `undefined` when the final component is not a name (`.`, `..` or none).
 */
function splitLast(p: string): { parent: string; name: string } | undefined {
  const { root, parts } = components(p);
  const name = parts.at(-1);
  if (name === undefined || name === "..") return undefined;
  const parent = `${root}${parts.slice(0, -1).join(sep)}` || ".";
  return { parent, name };
}

/**
 * The single real target of an output path: its parent resolved by the kernel, plus its final
 * name (the final component is not followed, so a symlink there stays visible to `lstat`).
 * Refused (`code`) when it cannot be resolved, when its final component is not a name, or when
 * the kernel and `path.resolve` would put it in different places (a `..` after a symlink).
 */
export function resolveOut(out: string, code = "PROOF_OUT"): string {
  const split = splitLast(out);
  if (split === undefined) return fail(code, "the output path does not end in a file name");
  const parent = realOf(split.parent);
  if (parent === undefined) return fail(code, "the output path cannot be resolved");
  const parentStat = lstatOf(parent);
  if (parentStat !== undefined && !parentStat.isDirectory())
    fail(code, "the output path cannot be resolved");
  const textual = splitLast(resolve(out));
  const textualParent = textual === undefined ? undefined : realOf(textual.parent);
  if (textualParent !== parent || textual?.name !== split.name)
    fail(code, "the output path has a .. after a symlink");
  return join(parent, split.name);
}

/**
 * The input directories one input FILE contributes: the directory it was named through, and the
 * directory of its real path (every symlink followed, the link at the file itself included), so an
 * `--out` at, or beside, the file a symlinked input points to is refused (#737 item 3, round 2 B1).
 * Both are resolved the way the kernel resolves them (round 3, B2); `isInside` adds the textual
 * form. A hard link has no "real" path to find; `replaceFile`'s rename never writes through one.
 * A path whose real path cannot be resolved (a link that vanishes between its `lstat` and its
 * `readlink`, say) contributes `UNRESOLVABLE_ROOT`, which contains everything. These are path
 * roots, good for the moment they are resolved; the directory a file was read from is fixed by
 * `readPinned` instead.
 */
export function fileRoots(path: string): string[] {
  const split = splitLast(path);
  const named = split === undefined ? path : split.parent;
  const real = realOf(path);
  return [named, real === undefined ? UNRESOLVABLE_ROOT : dirname(real)];
}

/**
 * The `lstat` of the entry at `path` (a symlink is not followed, a dangling one counts), or
 * `undefined` when there is none. One lookup, so an entry removed between "does it exist" and
 * "what is it" cannot surface as a raw `ENOENT` (#834).
 */
function lstatOf(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Read an input file and fix the directory it was read from (#851 round 2 B3). The bytes come
 * from one file descriptor; then `path`'s real path is resolved (`realOf`) and the entry there
 * must be that same file (device and inode), or the command is refused with `code`: a link
 * changed between the open and the lookup is caught by identity, not by timing. The returned
 * root is that real path's directory, pinned by the file. A failed open is not a refusal: its
 * error is the one a plain read would raise.
 */
export function readPinned(path: string, code: string): { bytes: Buffer; root: FixedRoot } {
  const fd = openSync(path, "r");
  let st: ReturnType<typeof fstatSync>;
  let bytes: Buffer;
  try {
    st = fstatSync(fd);
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  const real = realOf(path);
  const now = real === undefined ? undefined : lstatOf(real);
  if (real === undefined || now === undefined || now.dev !== st.dev || now.ino !== st.ino)
    return fail(code, "an input file's real directory cannot be confirmed");
  return { bytes, root: { dir: dirname(real), pin: { real, dev: st.dev, ino: st.ino } } };
}

/**
 * Refuse (`code`) when the file a `FixedRoot` was pinned by is no longer at its real path (gone,
 * or another file there): the input directory moved, so its fixed `dir` no longer names it.
 */
function assertRootsStable(roots: readonly InputRoot[], code: string): void {
  for (const root of roots) {
    if (typeof root === "string" || root.pin === undefined) continue;
    const now = lstatOf(root.pin.real);
    if (now === undefined || now.dev !== root.pin.dev || now.ino !== root.pin.ino)
      fail(code, "an input file moved during the write");
  }
}

/** Refuse a resolved output target that is a symlink (dangling or not); absent is allowed. */
export function refuseSymlinkOut(target: string, code: string): void {
  if (lstatOf(target)?.isSymbolicLink() === true) fail(code, "the output path is a symlink");
}

/**
 * Run one file-system step of the write, refusing (`code`) instead of letting a raw error out:
 * a path component that vanished or changed type mid-write (`ENOENT`, `ENOTDIR`, `EINVAL`), an
 * entry already at the temporary name (`EEXIST`), or any other failure. The message names the
 * step and the error code only, never a path (#834).
 */
function step<T>(code: string, what: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    const errno = (e as NodeJS.ErrnoException).code;
    return fail(code, `${what} (${typeof errno === "string" ? errno : "error"})`);
  }
}

/**
 * Refuse an `--out` that cannot be resolved to one target (`resolveOut`), whose target is a
 * symlink, or whose target lies inside any of `roots` (the command's input directories, each in
 * both of its forms), or when a pinned input has moved (`assertRootsStable`).
 */
export function assertOutOutside(out: string, roots: readonly InputRoot[]): void {
  const target = resolveOut(out);
  refuseSymlinkOut(target, "PROOF_OUT");
  assertRootsStable(roots, "PROOF_OUT");
  for (const root of roots)
    if (isInside(target, root)) fail("PROOF_OUT", "the output path is inside an input directory");
}

/**
 * Refuse (`code`) a resolved output target that is a symlink or lies inside any of `roots`, each
 * root in both of its forms (`isInside`, which resolves every path root again when it is called),
 * or when a pinned input has moved (`assertRootsStable`).
 */
function assertTargetOutside(target: string, roots: readonly InputRoot[], code: string): void {
  refuseSymlinkOut(target, code);
  assertRootsStable(roots, code);
  for (const root of roots)
    if (isInside(target, root)) fail(code, "the output path is inside an input directory");
}

/** The real path of the directory holding `path`, or `undefined` when it cannot be resolved. */
function realDirOf(path: string): string | undefined {
  try {
    return realpathSync.native(dirname(path));
  } catch {
    return undefined;
  }
}

/** Whether `path` (not followed) is now the file this call created: same device and inode. */
function isCreated(path: string, created: { dev: number; ino: number }): boolean {
  try {
    const st = lstatSync(path);
    return st.isFile() && st.dev === created.dev && st.ino === created.ino;
  } catch {
    // Gone, or no longer reachable at this path.
    return false;
  }
}

/** Remove `path` only while it is still the file this call created (same device and inode). */
function unlinkIfCreated(path: string, created: { dev: number; ino: number }): void {
  if (!isCreated(path, created)) return;
  try {
    unlinkSync(path);
  } catch {
    // Gone in the meantime: nothing this call may remove is there.
  }
}

/**
 * Write `text` to `out` through a temporary file in the real directory of `out`'s resolved target
 * and a rename onto that target (see the header). `roots` are the command's input directories
 * (paths, and `FixedRoot`s from pinned reads): the target is checked against them before the
 * temporary file is created. The temporary file's
 * real directory (the realpath of its parent) is taken right after the file is created, and is
 * kept only when the file found there by name is the file just created (same device and inode).
 * Then, IMMEDIATELY before the rename (#793): `out` is resolved again and must give the same
 * target; that target must not be a symlink and must be outside every root (each root resolved
 * again); and the temporary file's real directory must be confirmed and outside every root.
 * Otherwise the write is refused with `code` and the temporary file is removed, from its real
 * directory and from the path it was created through, only while it is still the file this call
 * created. A temporary file that neither path reaches any more is left where it is (see LIMIT in
 * the header).
 */
export function replaceFile(
  out: string,
  text: string,
  roots: readonly InputRoot[],
  code = "PROOF_OUT",
): void {
  const target = resolveOut(out, code);
  assertTargetOutside(target, roots, code);
  const base = `.${parse(target).base}.${process.pid}.tmp`;
  const temp = join(dirname(target), base);
  // Only an entry this call created is removed: a file or symlink already at the temporary name
  // (which made the exclusive create fail) is left alone (round 1, N2), and so is a different
  // file found at the temporary name later (its device and inode are compared first).
  let created: { dev: number; ino: number } | undefined;
  let tempDir: string | undefined;
  try {
    const fd = step(code, "the temporary file cannot be created", () => openSync(temp, "wx"));
    try {
      const st = fstatSync(fd);
      created = { dev: st.dev, ino: st.ino };
      // The real directory counts only when the file found there by name is the file just
      // created: a path swapped between the create and this lookup is not taken for the file's
      // directory. An unconfirmed directory stays `undefined`, and the re-check refuses it.
      const dir = realDirOf(temp);
      if (dir !== undefined && isCreated(join(dir, base), created)) tempDir = dir;
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    // The pre-rename re-check (#793): nothing but the rename follows it.
    if (resolveOut(out, code) !== target) fail(code, "the output path changed during the write");
    assertTargetOutside(target, roots, code);
    if (tempDir === undefined)
      throw new ProofExportError(code, "the temporary file's directory cannot be confirmed");
    for (const root of roots)
      if (isInside(tempDir, root)) fail(code, "the output path is inside an input directory");
    step(code, "the temporary file cannot be renamed onto the output path", () =>
      renameSync(temp, target),
    );
    created = undefined;
  } finally {
    if (created !== undefined) {
      if (tempDir !== undefined) unlinkIfCreated(join(tempDir, base), created);
      unlinkIfCreated(temp, created);
    }
  }
}

/** `assertOutOutside`, then `replaceFile`: the one write path of `export` and `report`. */
export function writeOutside(out: string, roots: readonly InputRoot[], text: string): void {
  assertOutOutside(out, roots);
  replaceFile(out, text, roots);
}
