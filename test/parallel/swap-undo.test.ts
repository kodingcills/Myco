/**
 * #578 F1, round 2: a swap made and UNDONE before the by-path re-check is still caught.
 *
 * Without `/proc` (macOS) a walk names each child by path and re-checks every dir from its
 * root after use. Re-checking device and inode alone lets a swap that is undone before the
 * re-check pass: the walk listed, or the scan read, the other tree, and every dev/ino
 * matches again. Each dir on the chain is now pinned by its ctime too: the swap and its
 * undo are renames in a chain dir, which move that dir's ctime, and only root can set a
 * ctime back.
 *
 * The undo needs a hook inside the walk, between the use and the re-check, so `node:fs` is
 * wrapped here (as in `dir-fd-race.test.ts`): `opendirSync` can swap just before a listing
 * and undo once it is read (`Dir.closeSync`), and `readSync` can undo just after a file's
 * bytes are read. The swaps themselves are real renames on disk.
 *
 * Each attack tries to HIDE something (a planted file, a marker in a name, a marker in a
 * file's bytes) from a walk that would then pass clean. Each runs in the platform's default
 * walk (via fd on Linux, never redirected, so the hidden thing is found; by path on macOS)
 * and by path (refused or incomplete, never a clean pass). Linux and macOS; not Windows.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DIR_WALK } from "../../src/integrity/nonblocking-read.ts";
import { type IntegrityViolation, listRunTree } from "../../src/integrity/vault.ts";
import { scanTree } from "../../src/parallel/pool.ts";

const hook = vi.hoisted(() => ({
  /** Run at the next `opendirSync`, just before it: swap, and return the undo. */
  atOpendir: undefined as undefined | (() => () => void),
  /** Run once, just after the next `readSync`. */
  afterRead: undefined as undefined | (() => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const opendirSync: typeof real.opendirSync = (path, opts) => {
    const swap = hook.atOpendir;
    hook.atOpendir = undefined;
    const undo = swap?.();
    const dir = real.opendirSync(path, opts);
    if (!undo) return dir;
    // Undo once the listing has been read, before the walk re-checks anything.
    const close = dir.closeSync.bind(dir);
    dir.closeSync = () => {
      close();
      undo();
    };
    return dir;
  };
  const readSync = ((...args: unknown[]) => {
    const n = (real.readSync as (...a: unknown[]) => number)(...args);
    const after = hook.afterRead;
    hook.afterRead = undefined;
    after?.();
    return n;
  }) as typeof real.readSync;
  return { ...real, default: { ...real, opendirSync, readSync }, opendirSync, readSync };
});

const UNIX = process.platform !== "win32";

/** The platform's default walk, and the by-path walk forced. */
const MODES = [
  { name: `default walk: ${DIR_WALK.via}`, byPath: false },
  { name: "by path", byPath: true },
] as const;

/** True when the walk that runs in this mode reaches children by path (and so re-checks). */
const walksByPath = (byPath: boolean): boolean => byPath || DIR_WALK.via === "path";

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "msu-")));
});
afterEach(() => {
  hook.atOpendir = undefined;
  hook.afterRead = undefined;
  rmSync(base, { recursive: true, force: true });
});

function files(dir: string, entries: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [n, body] of Object.entries(entries)) writeFileSync(join(dir, n), body);
}

/** Exchange dirs `a` and `b` with three renames (through `base/tmp`); again to undo. */
function exchange(a: string, b: string): () => void {
  const tmp = join(base, "tmp");
  return () => {
    renameSync(a, tmp);
    renameSync(b, a);
    renameSync(tmp, b);
  };
}

/**
 * Wait until the filesystem's clock has moved past the last change to `dirs`, so the swap
 * that follows is stamped later than what the walk pins. APFS stamps each change with a
 * fresh nanosecond time and returns at once; a coarse clock (Linux ext4 without multigrain
 * timestamps, 1-10 ms) needs a tick. The probe is in `base`, outside every walked tree.
 */
function clockPast(dirs: readonly string[]): void {
  let last = 0n;
  for (const d of dirs) {
    const ctime = lstatSync(d, { bigint: true }).ctimeNs;
    if (ctime > last) last = ctime;
  }
  const probe = join(base, "clock-probe");
  const until = Date.now() + 5_000;
  for (let i = 0; Date.now() < until; i++) {
    writeFileSync(probe, String(i));
    if (lstatSync(probe, { bigint: true }).ctimeNs > last) return;
  }
  throw new Error("the filesystem clock did not move in 5 s");
}

describe.skipIf(!UNIX).each(MODES)("a swap undone before the re-check ($name)", ({ byPath }) => {
  const markers = new Map([
    ["me", "MARK-MINE"],
    ["them", "MARK-THEIRS"],
  ]);

  it("vault: captured swapped during bin's listing and back cannot hide a planted file", () => {
    // The real run has captured/bin/planted, which no manifest accounts for; the clean
    // copy does not. A walk that lists the clean bin and then re-checks a restored tree
    // would pass the run with the planted file hidden.
    const run = join(base, "run");
    files(join(run, "captured", "bin"), { x: "x", planted: "p" });
    files(run, { "seal.json": "{}" });
    const clean = join(base, "clean");
    files(join(clean, "bin"), { x: "x" });
    clockPast([run, join(run, "captured"), join(run, "captured", "bin")]);
    const swap = exchange(join(run, "captured"), clean);
    let swapped = 0;
    const lstat = (p: string, named: string): Stats => {
      // The walk is about to look up bin; its next listing is bin's.
      if (named === join(run, "captured", "bin"))
        hook.atOpendir = () => {
          swap();
          swapped++;
          return swap;
        };
      return lstatSync(p);
    };
    const violations: IntegrityViolation[] = [];
    const listed = listRunTree(run, violations, { lstat, byPath });
    expect(swapped).toBe(1); // the swap really happened, mid-walk...
    expect(readdirSync(join(run, "captured", "bin")).sort()).toEqual(["planted", "x"]); // ...and was undone
    // Never a clean pass with the planted file hidden.
    expect(!listed.includes("captured/bin/planted") && violations.length === 0).toBe(false);
    if (walksByPath(byPath))
      expect(violations).toContainEqual({
        code: "unexpected-file",
        path: "captured/bin",
        detail: "directory refused (swapped)",
      });
    else {
      // Through bin's fd the listing is the real bin, swap or not.
      expect(listed.sort()).toEqual(["captured/bin/planted", "captured/bin/x", "seal.json"]);
      expect(violations).toEqual([]);
    }
  });

  it("vault: the run dir itself swapped during its own listing and back cannot hide a planted file", () => {
    // No parent of the root is on the chain: here only the root's own ctime, which a rename
    // of the dir moves, tells the walk that the listing was of another dir.
    const run = join(base, "run");
    files(run, { "seal.json": "{}", planted: "p" });
    const clean = join(base, "clean");
    files(clean, { "seal.json": "{}" });
    clockPast([run]);
    const swap = exchange(run, clean);
    let swapped = 0;
    hook.atOpendir = () => {
      swap();
      swapped++;
      return swap;
    };
    const violations: IntegrityViolation[] = [];
    const listed = listRunTree(run, violations, { byPath });
    expect(swapped).toBe(1);
    expect(readdirSync(run).sort()).toEqual(["planted", "seal.json"]);
    expect(!listed.includes("planted") && violations.length === 0).toBe(false);
    if (walksByPath(byPath))
      expect(violations).toContainEqual({
        code: "unexpected-file",
        path: ".",
        detail: "directory refused (swapped)",
      });
    else {
      expect(listed.sort()).toEqual(["planted", "seal.json"]);
      expect(violations).toEqual([]);
    }
  });

  it("scan: d swapped during evidence's listing and back cannot hide a name carrying a foreign marker", () => {
    const mine = join(base, "mine");
    files(join(mine, "d", "evidence"), { "own.txt": "MARK-MINE", "MARK-THEIRS.txt": "" });
    const clean = join(base, "clean");
    files(join(clean, "evidence"), { "own.txt": "MARK-MINE" });
    clockPast([mine, join(mine, "d"), join(mine, "d", "evidence")]);
    const swap = exchange(join(mine, "d"), clean);
    let swapped = 0;
    const lstat = (p: string, named?: string): Stats => {
      if (named === join(mine, "d", "evidence"))
        hook.atOpendir = () => {
          swap();
          swapped++;
          return swap;
        };
      return lstatSync(p);
    };
    const r = scanTree(mine, markers, lstat, { byPath });
    expect(swapped).toBe(1);
    expect(readdirSync(join(mine, "d", "evidence")).sort()).toEqual(["MARK-THEIRS.txt", "own.txt"]);
    expect(r.complete && !r.found.has("them")).toBe(false); // never a clean pass
    if (walksByPath(byPath)) expect(r.complete).toBe(false);
    else expect([r.complete, [...r.found].sort()]).toEqual([true, ["me", "them"]]);
  });

  it("scan: d swapped before a file is read and back after cannot hide a foreign marker in its bytes", () => {
    const mine = join(base, "mine");
    files(join(mine, "d", "evidence"), { "own.txt": "MARK-MINE MARK-THEIRS" });
    const clean = join(base, "clean");
    files(join(clean, "evidence"), { "own.txt": "MARK-MINE" });
    clockPast([mine, join(mine, "d"), join(mine, "d", "evidence")]);
    const swap = exchange(join(mine, "d"), clean);
    let swapped = 0;
    const lstat = (p: string, named?: string): Stats => {
      // Swap just before the file's lstat; undo just after its bytes are read.
      if (named === join(mine, "d", "evidence", "own.txt")) {
        swap();
        swapped++;
        hook.afterRead = swap;
      }
      return lstatSync(p);
    };
    const r = scanTree(mine, markers, lstat, { byPath });
    expect(swapped).toBe(1);
    expect(hook.afterRead).toBeUndefined(); // the undo ran, after the read
    expect(r.complete && !r.found.has("them")).toBe(false); // never a clean pass
    if (walksByPath(byPath)) expect(r.complete).toBe(false);
    else expect([r.complete, [...r.found].sort()]).toEqual([true, ["me", "them"]]);
  });
});

/**
 * #983: a chain dir swapped for a clean copy during a listing, then removed (renamed away)
 * before the by-path re-check, so its path names nothing. The re-check's `lstat` throws, and
 * the walk must fail closed: the listing was of the clean copy, and a walk that took the
 * vanished dir as intact would pass clean with the real tree's planted file or marker hidden.
 * By path only (forced, as on macOS; runs on Linux too): via fd the listing is the real dir.
 */
describe.skipIf(!UNIX)(
  "a chain dir swapped during a listing, then gone before the re-check (by path)",
  () => {
    const markers = new Map([
      ["me", "MARK-MINE"],
      ["them", "MARK-THEIRS"],
    ]);

    /**
     * At the next listing: rename `target` to `base/real` and `clean` over it, so the listing
     * reads the clean copy; once it is read, rename the clean copy to `base/gone`, so nothing
     * is left at `target` when the walk re-checks its chain.
     */
    function swapThenVanish(target: string, clean: string): { count: () => number } {
      let swapped = 0;
      hook.atOpendir = () => {
        renameSync(target, join(base, "real"));
        renameSync(clean, target);
        swapped++;
        return () => renameSync(target, join(base, "gone"));
      };
      return { count: () => swapped };
    }

    /** A hook that arms `swapThenVanish` just before the walk looks up `when`. */
    function armAt(
      when: string,
      target: string,
      clean: string,
    ): {
      lstat: (p: string, named?: string) => Stats;
      count: () => number;
    } {
      let armed: { count: () => number } | undefined;
      return {
        lstat: (p, named) => {
          if (!armed && named === when) armed = swapThenVanish(target, clean);
          return lstatSync(p);
        },
        count: () => armed?.count() ?? 0,
      };
    }

    it("vault: the run dir swapped during its own listing, then gone, cannot hide a planted file", () => {
      const run = join(base, "run");
      files(run, { "seal.json": "{}", planted: "p" });
      const clean = join(base, "clean");
      files(clean, { "seal.json": "{}" });
      const swap = swapThenVanish(run, clean);
      const violations: IntegrityViolation[] = [];
      const listed = listRunTree(run, violations, { byPath: true });
      expect(swap.count()).toBe(1); // the swap really happened, mid-walk...
      expect(existsSync(run)).toBe(false); // ...and the path was empty at the re-check
      expect(readdirSync(join(base, "real")).sort()).toEqual(["planted", "seal.json"]);
      expect(!listed.includes("planted") && violations.length === 0).toBe(false);
      expect(violations).toContainEqual({
        code: "unexpected-file",
        path: ".",
        detail: "directory refused (swapped)",
      });
    });

    it("vault: the run dir, an ancestor, swapped during bin's listing, then gone, cannot hide a planted file", () => {
      // The root is the chain's first link, so its vanishing is what the re-check meets first.
      const run = join(base, "run");
      files(join(run, "captured", "bin"), { x: "x", planted: "p" });
      files(run, { "seal.json": "{}" });
      const clean = join(base, "clean");
      files(join(clean, "captured", "bin"), { x: "x" });
      files(clean, { "seal.json": "{}" });
      const swap = armAt(join(run, "captured", "bin"), run, clean);
      const violations: IntegrityViolation[] = [];
      const listed = listRunTree(run, violations, { lstat: swap.lstat, byPath: true });
      expect(swap.count()).toBe(1);
      expect(existsSync(run)).toBe(false);
      expect(readdirSync(join(base, "real", "captured", "bin")).sort()).toEqual(["planted", "x"]);
      expect(!listed.includes("captured/bin/planted") && violations.length === 0).toBe(false);
      expect(violations).toContainEqual({
        code: "unexpected-file",
        path: "captured/bin",
        detail: "directory refused (swapped)",
      });
    });

    it("vault: captured, an ancestor below the root, swapped during bin's listing, then gone, cannot hide a planted file", () => {
      // Renaming captured away also moves run's ctime, so the re-check refuses at run.
      const run = join(base, "run");
      files(join(run, "captured", "bin"), { x: "x", planted: "p" });
      files(run, { "seal.json": "{}" });
      const clean = join(base, "clean");
      files(join(clean, "bin"), { x: "x" });
      clockPast([run, join(run, "captured"), join(run, "captured", "bin")]);
      const swap = armAt(join(run, "captured", "bin"), join(run, "captured"), clean);
      const violations: IntegrityViolation[] = [];
      const listed = listRunTree(run, violations, { lstat: swap.lstat, byPath: true });
      expect(swap.count()).toBe(1);
      expect(existsSync(join(run, "captured"))).toBe(false);
      expect(readdirSync(join(base, "real", "bin")).sort()).toEqual(["planted", "x"]);
      expect(!listed.includes("captured/bin/planted") && violations.length === 0).toBe(false);
      expect(violations).toContainEqual({
        code: "unexpected-file",
        path: "captured/bin",
        detail: "directory refused (swapped)",
      });
    });

    it("scan: the root swapped during its own listing, then gone, cannot hide a foreign marker", () => {
      // The clean copy is empty: no listed name is left to fail its lookup, so only the
      // chain re-check stands between the walk and a clean pass.
      const mine = join(base, "mine");
      files(mine, { "own.txt": "MARK-MINE", "MARK-THEIRS.txt": "MARK-THEIRS" });
      const clean = join(base, "clean");
      mkdirSync(clean);
      const swap = swapThenVanish(mine, clean);
      const r = scanTree(mine, markers, (p) => lstatSync(p), { byPath: true });
      expect(swap.count()).toBe(1);
      expect(existsSync(mine)).toBe(false);
      expect(readdirSync(join(base, "real")).sort()).toEqual(["MARK-THEIRS.txt", "own.txt"]);
      expect(r.found.has("them")).toBe(false);
      expect(r.complete).toBe(false); // never a clean pass
    });

    it("scan: the root, an ancestor, swapped during evidence's listing, then gone, cannot hide a foreign marker", () => {
      const mine = join(base, "mine");
      files(join(mine, "d", "evidence"), { "MARK-THEIRS.txt": "MARK-THEIRS" });
      const clean = join(base, "clean");
      mkdirSync(join(clean, "d", "evidence"), { recursive: true });
      const swap = armAt(join(mine, "d", "evidence"), mine, clean);
      const r = scanTree(mine, markers, swap.lstat, { byPath: true });
      expect(swap.count()).toBe(1);
      expect(existsSync(mine)).toBe(false);
      expect(readdirSync(join(base, "real", "d", "evidence"))).toEqual(["MARK-THEIRS.txt"]);
      expect(r.found.has("them")).toBe(false);
      expect(r.complete).toBe(false); // never a clean pass
    });
  },
);
