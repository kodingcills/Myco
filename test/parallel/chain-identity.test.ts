/**
 * #578 F1, the by-path walk (no `/proc`: macOS): the re-check of each opened dir matches its
 * device and inode, not only its ctime.
 *
 * The ctime pin catches a swap that is undone before the re-check, because a rename moves a
 * ctime. It cannot tell two dirs apart when their ctimes are equal: on a coarse-clock
 * filesystem (HFS+: 1 s) a foreign dir last changed in the same tick as the walked dir has
 * the same ctime. A swap still in place is then caught only by the identity check.
 *
 * The coincidence is made deterministic by wrapping `lstatSync`: once armed for a path, its
 * exact (`bigint`) `lstat` returns another real dir's stat, with the ctime of the dir the
 * walk opened at that path. The `bigint` call is the re-check's own; the walks' `lstat` of a
 * child is a plain call and is never altered. A separate case keeps the inode and moves only
 * the device (a dir on another filesystem with the same inode number).
 */

import type { BigIntStats } from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, type Stats, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const coincide = vi.hoisted(() => ({
  /** The path whose exact `lstat` is replaced; "" when not armed. */
  path: "",
  /** The ctime the walk pinned at `path`, kept in the replacement. */
  ctimeNs: 0n,
  /** "other": another dir's stat; "dev": the same stat on another device. */
  as: "other" as "other" | "dev",
  /** The other dir. */
  other: "",
  /** How many exact `lstat`s of `path` were replaced. */
  hits: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((path: string, opts?: { bigint?: boolean }) => {
    if (coincide.path && opts?.bigint && String(path) === coincide.path) {
      coincide.hits++;
      const st = real.lstatSync(coincide.as === "other" ? coincide.other : path, {
        bigint: true,
      }) as BigIntStats;
      Object.defineProperty(st, "ctimeNs", { value: coincide.ctimeNs });
      if (coincide.as === "dev") Object.defineProperty(st, "dev", { value: st.dev + 1n });
      return st;
    }
    return real.lstatSync(path, opts as never);
  }) as typeof real.lstatSync;
  return { ...real, default: { ...real, lstatSync }, lstatSync };
});

const fs = await import("node:fs");
const { readDirNoFollow } = await import("../../src/integrity/nonblocking-read.ts");
const { listRunTree } = await import("../../src/integrity/vault.ts");
const { scanTree } = await import("../../src/parallel/pool.ts");

const UNIX = process.platform !== "win32";

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mci-")));
});
afterEach(() => {
  coincide.path = "";
  coincide.hits = 0;
  rmSync(base, { recursive: true, force: true });
});

/** Arm the replacement for `path`, keeping the ctime it has now (the one the walk pins). */
function arm(path: string, as: "other" | "dev", other = ""): void {
  coincide.ctimeNs = fs.lstatSync(path, { bigint: true }).ctimeNs;
  coincide.as = as;
  coincide.other = other;
  coincide.path = path;
}

describe.skipIf(!UNIX)("by-path re-check: identity, not only ctime", () => {
  it.each(["other", "dev"] as const)(
    "a dir that is not the opened one but has its ctime is refused (swapped): %s",
    (as) => {
      const dir = join(base, "d");
      mkdirSync(dir);
      writeFileSync(join(dir, "mine"), "");
      const other = join(base, "other");
      mkdirSync(other);
      arm(dir, as, other);
      const r = readDirNoFollow(dir, { maxEntries: 10, byPath: true });
      expect(coincide.hits).toBeGreaterThan(0); // the re-check really saw the stand-in
      expect(r).toMatchObject({ ok: false, code: "swapped" });
    },
  );

  it("vault: an ancestor replaced by a same-ctime dir while a dir's files are looked up", () => {
    const run = join(base, "run");
    mkdirSync(join(run, "captured", "sub"), { recursive: true });
    writeFileSync(join(run, "captured", "sub", "a"), "a");
    const other = join(base, "other");
    mkdirSync(other);
    const violations: { code: string; path: string; detail?: string }[] = [];
    const lstat = (p: string, named: string): Stats => {
      // Armed after `captured` and `sub` were opened and re-checked, before sub's file.
      if (named === join(run, "captured", "sub", "a")) arm(join(run, "captured"), "other", other);
      return fs.lstatSync(p);
    };
    const listed = listRunTree(run, violations as never, { lstat, byPath: true });
    expect(coincide.hits).toBeGreaterThan(0);
    expect(listed).toEqual(["captured/sub/a"]);
    expect(violations).toContainEqual({
      code: "unexpected-file",
      path: "captured/sub",
      detail: "directory refused (swapped)",
    });
  });

  it("scan: an ancestor replaced by a same-ctime dir before a file is read drops its bytes", () => {
    const root = join(base, "mine");
    mkdirSync(join(root, "d"), { recursive: true });
    writeFileSync(join(root, "d", "f.txt"), "MARK-THEIRS");
    const other = join(base, "other");
    mkdirSync(other);
    const lstat = (p: string, named?: string): Stats => {
      if (named === join(root, "d", "f.txt")) arm(join(root, "d"), "other", other);
      return fs.lstatSync(p);
    };
    const r = scanTree(root, new Map([["them", "MARK-THEIRS"]]), lstat, { byPath: true });
    expect(coincide.hits).toBeGreaterThan(0);
    expect([r.complete, r.found.has("them")]).toEqual([false, false]);
  });
});
