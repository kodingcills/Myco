/**
 * A host read that never blocks and reads only a regular file (#541 R3-1).
 *
 * The vault reads its own sealed files, its manifests and the oracle's sources by host path.
 * On an unprivileged backend (`linux-plain`) an agent runs as the same uid as the harness, so
 * it can replace any of those paths. A plain `readFileSync` on a FIFO planted there waits in
 * `open()` for a writer forever and freezes the harness's whole event loop: every trial,
 * timeout and watchdog in the process stops with it. A symlink to `/dev/zero` (or a huge
 * sparse file) makes the read unbounded.
 *
 * `readRegularNoBlock` opens with `O_NONBLOCK | O_NOFOLLOW` (a FIFO opens at once, a symlink
 * at the last component is refused), checks the open fd with `fstat` (regular file only,
 * optionally the same inode as a caller's earlier `lstat`, at most `maxBytes`), and reads
 * from that fd. Every refusal is immediate and carries a code. For a regular file the bytes
 * are exactly what `readFileSync` returns.
 */

import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";

/** Why a read was refused. `missing` covers every open error except a refused symlink. */
export type NoBlockReadRefusal = "missing" | "not-regular" | "swapped" | "too-large";

export type NoBlockRead =
  | { readonly ok: true; readonly bytes: Buffer; readonly stat: Stats }
  | { readonly ok: false; readonly code: NoBlockReadRefusal; readonly error?: unknown };

export interface NoBlockReadOptions {
  /** A file larger than this is refused, never read. */
  readonly maxBytes: number;
  /**
   * The caller's earlier `lstat` of the same path. When given, the open fd must be that
   * same file (device and inode): a swap between the `lstat` and the `open` is refused.
   */
  readonly expect?: Stats;
}

// Not defined on Windows; there a FIFO cannot be planted at a path and the vault's `lstat`
// pre-checks still refuse a symlink.
const FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * True when `path` names something that exists and is not a regular file. Only reached
 * after a failed `open`; a dir opens fine (and is then refused by the `fstat`), so this sees
 * sockets and other special files.
 */
function isSpecial(path: string): boolean {
  try {
    return !lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export function readRegularNoBlock(path: string, opts: NoBlockReadOptions): NoBlockRead {
  let fd: number;
  try {
    fd = openSync(path, FLAGS);
  } catch (error) {
    // ELOOP: the last component is a symlink (O_NOFOLLOW). Any other refused open of a
    // special file is `not-regular` too, never `missing` (#578 N1): `open` cannot open a unix
    // socket (ENXIO on Linux, EOPNOTSUPP on macOS, which Node reports as an unknown code), so
    // the type comes from an `lstat` that does not follow. Anything else: unreadable.
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      code: code === "ELOOP" || isSpecial(path) ? "not-regular" : "missing",
      error,
    };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, code: "not-regular" };
    if (opts.expect && (stat.ino !== opts.expect.ino || stat.dev !== opts.expect.dev))
      return { ok: false, code: "swapped" };
    if (stat.size > opts.maxBytes) return { ok: false, code: "too-large" };
    const buf = Buffer.alloc(stat.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { ok: true, bytes: off === buf.length ? buf : buf.subarray(0, off), stat };
  } catch (error) {
    return { ok: false, code: "missing", error };
  } finally {
    closeSync(fd);
  }
}

/** Why a directory read was refused (#578 F1). `missing` covers every other open error. */
export type NoFollowDirRefusal = "missing" | "not-directory" | "swapped" | "too-many";

export type NoFollowDir =
  | { readonly ok: true; readonly names: readonly string[]; readonly stat: Stats }
  | { readonly ok: false; readonly code: NoFollowDirRefusal; readonly error?: unknown };

export interface NoFollowDirOptions {
  /** More entries than this refuses the read (`too-many`); at most this many + 1 are read. */
  readonly maxEntries: number;
  /**
   * The caller's earlier `lstat` of the same path. When given, the opened dir must be that
   * same dir (device and inode): a dir swapped between the `lstat` and the `open` is refused.
   */
  readonly expect?: Stats;
}

const DIR_FLAGS =
  constants.O_RDONLY |
  (constants.O_DIRECTORY ?? 0) |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Linux: a dir is listed, and its children reached, through its open fd. */
const FD_DIR = process.platform === "linux" && existsSync("/proc/self/fd") ? "/proc/self/fd" : null;

/**
 * How this platform's walks reach a child, and why (#578 F1). `fd` where `/proc/self/fd`
 * exists (Linux). `path` anywhere else (macOS): Node has no `openat`, and macOS's
 * `/dev/fd/<n>` can be neither listed nor walked through (ENOTDIR, ENOENT), so there a
 * child can only be named by path. A `path` walk fails closed on any change to a dir it
 * walks; `DirScope` says what that does not cover.
 */
export const DIR_WALK: { readonly via: "fd" | "path"; readonly reason: string } = FD_DIR
  ? { via: "fd", reason: "/proc/self/fd: each child is reached through its parent's open fd" }
  : {
      via: "path",
      reason: `no /proc/self/fd on ${process.platform}: each child is reached by path, and every dir from the walk's root is re-checked (dev, ino, ctime) after use`,
    };

/**
 * One dir a by-path walk opened: its path and the dir it named then (device, inode), with
 * its change time then. Read exactly (bigint), never as a rounded number.
 */
export interface OpenedLink {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly ctimeNs: bigint;
}

/**
 * Where a walk reaches the entries of a dir it opened (#578 F1, round 2).
 *
 * - `fd` (Linux, `/proc` mounted): a child is `/proc/self/fd/<dirfd>/<name>`. That path
 *   resolves through the open fd of the dir that was listed, so no ancestor path is ever
 *   looked up again: a swap of the dir, or of any ancestor, for a symlink (or another dir)
 *   cannot redirect the child's `lstat` or its open. The dir's fd stays open until `close()`.
 * - `path` (no `/proc`: macOS, or a test that asks for it): a child is `<dir path>/<name>`,
 *   looked up by path. `chain` holds every dir from the walk's root to this one as it was
 *   opened, and `intact()` re-`lstat`s each of them against its dev, ino AND ctime then.
 *   Swapping a dir means a rename, link or unlink in its parent, which moves the parent's
 *   ctime (APFS also moves the renamed dir's own, which covers the root); undoing the swap
 *   moves it again, and only root can set a ctime back. So a swap is caught even when it is
 *   undone before the re-check, as is any other change to a chain dir while it is walked
 *   (all fail closed: `swapped`). This is still a check after use, and it does not catch:
 *   - a filesystem mounted over a chain dir and unmounted between a lookup and its re-check
 *     (a mount moves no ctime; while it is mounted, the dev/ino check catches it);
 *   - a swap and its undo inside one tick of the filesystem's clock since the dir's last
 *     change, where timestamps are coarse (HFS+: 1 s; Linux ext4 without multigrain
 *     timestamps: 1-10 ms). APFS stamps every change with a fresh nanosecond time;
 *   - a swap of a dir above the walk's root, which is looked up again on every lookup.
 */
export interface DirScope {
  readonly via: "fd" | "path";
  /** The path the walk `lstat`s and opens for the entry `name` of this dir. */
  readonly child: (name: string) => string;
  /** `fd`: always true (nothing is reached by path). `path`: no dir in `chain` changed. */
  readonly intact: () => boolean;
  /** `path` only: the dirs from the walk's root to this one, as opened. Empty for `fd`. */
  readonly chain: readonly OpenedLink[];
}

export interface OpenDirOptions extends NoFollowDirOptions {
  /** The scope of the dir this one was listed in. Its `via` is kept; its chain extended. */
  readonly parent?: DirScope;
  /** Tests only: reach children by path (`via: "path"`), as without `/proc`. */
  readonly byPath?: boolean;
}

export type OpenedDir =
  | {
      readonly ok: true;
      readonly names: readonly string[];
      readonly stat: Stats;
      readonly scope: DirScope;
      /** Closes the dir's fd (`fd` scope). Call it once the dir's children are done. */
      readonly close: () => void;
    }
  | { readonly ok: false; readonly code: NoFollowDirRefusal; readonly error?: unknown };

/**
 * True when every dir in `chain` is still at its path, unchanged: a directory with the same
 * dev, ino and ctime as when it was opened.
 */
function chainIntact(chain: readonly OpenedLink[]): boolean {
  for (const link of chain) {
    try {
      const st = lstatSync(link.path, { bigint: true });
      if (
        !st.isDirectory() ||
        st.dev !== link.dev ||
        st.ino !== link.ino ||
        st.ctimeNs !== link.ctimeNs
      )
        return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Open and list a directory without following a symlink at its path, and without being
 * redirected by a swap (#578 F1). A walk that decides to recurse from an `lstat` and then
 * re-opens the child by its full path can be led anywhere: a same-uid agent that swaps the
 * child, or any dir above it, for a symlink to `/usr` between the two steps makes the walk
 * list all of `/usr`.
 *
 * - open `path` `O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK`: a symlink or a non-dir is refused
 *   at once (`not-directory`), and nothing that could block is opened. A walk passes the
 *   path its parent's scope gives (`parent.child(name)`), so with an `fd` scope the open
 *   goes through the parent's fd, never through an ancestor's path;
 * - `fstat` the fd: a directory, and the same dir as the caller's `lstat` when one is given
 *   (`swapped`);
 * - read the entries: `fd` scope, from `/proc/self/fd/<fd>` (the opened dir itself);
 *   `path` scope, by path, then refuse (`swapped`) unless this dir and every ancestor still
 *   names the dir that was opened, unchanged since (see `DirScope` for what that misses);
 * - stop after `maxEntries + 1` entries (`too-many`), so a huge tree cannot stall the walk.
 *
 * `.` and `..` are never returned. Every refusal is immediate and carries a code. An `fd`
 * scope holds one fd per open dir level; past the process's fd limit the open fails and is
 * refused (`missing`), so a too-deep tree is refused, never walked by path.
 */
export function openDirNoFollow(path: string, opts: OpenDirOptions): OpenedDir {
  const via = opts.parent?.via ?? (opts.byPath || !FD_DIR ? "path" : "fd");
  let fd: number;
  try {
    fd = openSync(path, DIR_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      code: code === "ELOOP" || code === "ENOTDIR" ? "not-directory" : "missing",
      error,
    };
  }
  let keep = false;
  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory()) return { ok: false, code: "not-directory" };
    if (opts.expect && (stat.ino !== opts.expect.ino || stat.dev !== opts.expect.dev))
      return { ok: false, code: "swapped" };
    // By path: pin the dir as opened, BEFORE its entries are read by path.
    const pinned = via === "path" ? fstatSync(fd, { bigint: true }) : undefined;
    const names: string[] = [];
    const self = `${FD_DIR}/${fd}`;
    const dir = opendirSync(via === "fd" ? self : path);
    try {
      for (let e = dir.readSync(); e !== null; e = dir.readSync()) {
        // `.` and `..` never come back: libuv's readdir skips them (the "no . or .." test).
        if (names.length >= opts.maxEntries) return { ok: false, code: "too-many" };
        names.push(e.name);
      }
    } finally {
      dir.closeSync();
    }
    const chain: readonly OpenedLink[] = pinned
      ? [
          ...(opts.parent?.chain ?? []),
          { path, dev: pinned.dev, ino: pinned.ino, ctimeNs: pinned.ctimeNs },
        ]
      : [];
    if (via === "path" && !chainIntact(chain)) return { ok: false, code: "swapped" };
    const scope: DirScope =
      via === "fd"
        ? { via, chain, child: (name) => `${self}/${name}`, intact: () => true }
        : { via, chain, child: (name) => `${path}/${name}`, intact: () => chainIntact(chain) };
    keep = via === "fd";
    const opened = fd;
    return {
      ok: true,
      names,
      stat,
      scope,
      close: () => {
        if (!keep) return;
        keep = false;
        closeSync(opened);
      },
    };
  } catch (error) {
    keep = false;
    return { ok: false, code: "missing", error };
  } finally {
    if (!keep) closeSync(fd);
  }
}

/** `openDirNoFollow` for one dir: list it and close it. */
export function readDirNoFollow(path: string, opts: OpenDirOptions): NoFollowDir {
  const r = openDirNoFollow(path, opts);
  if (!r.ok) return r;
  r.close();
  return { ok: true, names: r.names, stat: r.stat };
}
