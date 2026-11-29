/**
 * #578 F1, round 2: a swap of an ANCESTOR dir, already listed, never redirects either walk.
 *
 * Round 1's walks protected only the last path component: each child was looked up by its
 * full path, so an agent that swapped an already-listed dir for a symlink (to `/usr`, or to
 * another trial's root) had the child's `lstat` and open both resolve through it. Now each
 * child is reached through its parent's `DirScope`:
 *
 * - via fd (Linux): `/proc/self/fd/<parent fd>/<name>`, so the swap changes nothing; the
 *   walk keeps listing the dir it opened (now renamed away) and never the foreign one;
 * - by path (no `/proc`, macOS; forced here with `byPath`): every ancestor is re-checked
 *   (dev, ino, ctime) after each listing and each file read, so a swap is refused
 *   (`swapped`, or an incomplete scan) and nothing from the foreign tree is listed or
 *   scanned. A swap made and UNDONE before the re-check is in `swap-undo.test.ts`.
 *
 * Each describe runs twice: the platform's default walk (`DIR_WALK`: via fd on Linux, by
 * path on macOS, where it fails closed) and by path. Expectations follow the walk that
 * really ran, so macOS checks its own fail-closed result instead of skipping.
 *
 * The swap is made with real renames on disk at a fixed moment: the `lstat` seam does it
 * just before the walk looks up the child (`hookOnce`). A second set races a real swapper
 * process against each platform's default walk. Also here: a listed name the scan cannot
 * `lstat` makes it incomplete (non-UTF-8 name, nesting past PATH_MAX), the scan's entry cap
 * at the exact boundary across dirs, and no fd leak.
 *
 * Linux and macOS; skipped on Windows. On macOS a non-UTF-8 name cannot be made (APFS
 * refuses it with EILSEQ); that test asserts so.
 */

import { spawn } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DIR_WALK } from "../../src/integrity/nonblocking-read.ts";
import { type IntegrityViolation, listRunTree } from "../../src/integrity/vault.ts";
import { scanTree } from "../../src/parallel/pool.ts";

const UNIX = process.platform !== "win32";
const PROC = existsSync("/proc/self/fd");

/** The real `lstat`, of the path the walk looks up. */
const LSTAT = (p: string): Stats => lstatSync(p);

/** The platform's default walk, and the by-path walk forced. */
const MODES = [
  { name: `default walk: ${DIR_WALK.via}`, byPath: false },
  { name: "by path", byPath: true },
] as const;

/** True when the walk that runs in this mode reaches children by path (and so re-checks). */
const walksByPath = (byPath: boolean): boolean => byPath || DIR_WALK.via === "path";

/** Where this process's open fds are listed: `/proc/self/fd` (Linux) or `/dev/fd` (macOS). */
const FD_LIST = PROC ? "/proc/self/fd" : "/dev/fd";

describe.skipIf(!UNIX)("the platform's walk (DIR_WALK)", () => {
  it("is via fd exactly where /proc/self/fd exists; elsewhere by path, with the reason stated", () => {
    if (process.platform === "linux" && PROC) {
      expect(DIR_WALK.via).toBe("fd");
      expect(DIR_WALK.reason).toContain("/proc/self/fd");
    } else {
      // macOS: no /proc, and /dev/fd/<n> cannot be walked through, so the walk goes by path
      // and fails closed on any change to the dirs it walks.
      expect(DIR_WALK.via).toBe("path");
      expect(DIR_WALK.reason).toBe(
        `no /proc/self/fd on ${process.platform}: each child is reached by path, and every dir from the walk's root is re-checked (dev, ino, ctime) after use`,
      );
      files(join(base, "d"), { a: "a" });
      const fd = openSync(join(base, "d"), constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        const code = (f: () => unknown): string | undefined => {
          try {
            f();
            return undefined;
          } catch (e) {
            return (e as NodeJS.ErrnoException).code;
          }
        };
        expect(code(() => readdirSync(`/dev/fd/${fd}`))).toBe("ENOTDIR");
        expect(code(() => lstatSync(`/dev/fd/${fd}/a`))).toBe("ENOENT");
      } finally {
        closeSync(fd);
      }
    }
  });
});

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mas-")));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function files(dir: string, entries: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [n, body] of Object.entries(entries)) writeFileSync(join(dir, n), body);
}

/**
 * An `lstat` seam that runs `swap` once, just before the walk looks up the entry named
 * `when` (its path under the walk's root), then does the real `lstat` of the path the walk
 * really looks up.
 */
function hookOnce(when: string, swap: () => void): (p: string, named?: string) => Stats {
  let done = false;
  return (p, named) => {
    if (!done && named === when) {
      done = true;
      swap();
    }
    return lstatSync(p);
  };
}

/** Swap the dir `dir` for a symlink to `to`; the real dir is renamed to `away`. */
function toSymlink(dir: string, away: string, to: string): () => void {
  return () => {
    renameSync(dir, away);
    symlinkSync(to, dir);
  };
}

/** Swap the dir `dir` for the real dir `other` (renamed over it); the dir goes to `away`. */
function toOtherDir(dir: string, away: string, other: string): () => void {
  return () => {
    renameSync(dir, away);
    renameSync(other, dir);
  };
}

const FOREIGN = ["f1", "f2", "f3"];

describe.skipIf(!UNIX).each(MODES)("vault walk, ancestor swapped ($name)", ({ byPath }) => {
  /** run/captured/bin/x and run/seal.json; a foreign tree foreign/bin/{f1,f2,f3}. */
  function tree(): { run: string; foreign: string } {
    const run = join(base, "run");
    files(join(run, "captured", "bin"), { x: "x" });
    files(run, { "seal.json": "{}" });
    const foreign = join(base, "foreign");
    files(join(foreign, "bin"), Object.fromEntries(FOREIGN.map((f) => [f, f])));
    return { run, foreign };
  }

  it("captured swapped for a symlink after it is listed: nothing foreign is listed", () => {
    const { run, foreign } = tree();
    const swap = toSymlink(join(run, "captured"), join(base, "away"), foreign);
    const violations: IntegrityViolation[] = [];
    const listed = listRunTree(run, violations, {
      lstat: hookOnce(join(run, "captured", "bin"), swap),
      byPath,
    });
    expect(lstatSync(join(run, "captured")).isSymbolicLink()).toBe(true); // the swap happened
    expect(listed.filter((n) => FOREIGN.some((f) => n.endsWith(`/${f}`)))).toEqual([]);
    if (walksByPath(byPath)) {
      // The re-check sees `captured` is no longer the dir that was opened: refused.
      expect(listed.sort()).toEqual(["seal.json"]);
      expect(violations).toContainEqual({
        code: "unexpected-file",
        path: "captured/bin",
        detail: "directory refused (swapped)",
      });
    } else {
      // Through the parent's fd: the walk keeps listing the dir it opened.
      expect(listed.sort()).toEqual(["captured/bin/x", "seal.json"]);
      expect(violations).toEqual([]);
    }
  });

  it("captured renamed over by another real dir after it is listed: nothing foreign is listed", () => {
    const { run, foreign } = tree();
    const swap = toOtherDir(join(run, "captured"), join(base, "away"), foreign);
    const violations: IntegrityViolation[] = [];
    const listed = listRunTree(run, violations, {
      lstat: hookOnce(join(run, "captured", "bin"), swap),
      byPath,
    });
    expect(listed.filter((n) => FOREIGN.some((f) => n.endsWith(`/${f}`)))).toEqual([]);
    if (walksByPath(byPath))
      expect(violations.map((v) => v.detail)).toContain("directory refused (swapped)");
    else expect(listed.sort()).toEqual(["captured/bin/x", "seal.json"]);
  });

  it("an ancestor swapped while a dir's files are looked up is caught when the dir is done", () => {
    // run/captured/sub/{a,b}: the swap happens at sub's second file, after sub was listed.
    const run = join(base, "run");
    files(join(run, "captured", "sub"), { a: "a", b: "b" });
    const foreign = join(base, "foreign");
    files(join(foreign, "sub"), { a: "a", b: "b" });
    const names = readdirSync(join(run, "captured", "sub"));
    const swap = toSymlink(join(run, "captured"), join(base, "away"), foreign);
    const violations: IntegrityViolation[] = [];
    listRunTree(run, violations, {
      lstat: hookOnce(join(run, "captured", "sub", names[1] as string), swap),
      byPath,
    });
    if (walksByPath(byPath))
      expect(violations).toContainEqual({
        code: "unexpected-file",
        path: "captured/sub",
        detail: "directory refused (swapped)",
      });
    else expect(violations).toEqual([]);
  });
});

describe.skipIf(!UNIX).each(MODES)("pool scan, ancestor swapped ($name)", ({ byPath }) => {
  const markers = new Map([
    ["me", "MARK-MINE"],
    ["them", "MARK-THEIRS"],
  ]);

  /** mine/d/evidence/own.txt (mine); theirs/evidence/own.txt (theirs): B's root. */
  function tree(): { mine: string; theirs: string } {
    const mine = join(base, "mine");
    files(join(mine, "d", "evidence"), { "own.txt": "MARK-MINE" });
    const theirs = join(base, "theirs");
    files(join(theirs, "evidence"), { "own.txt": "MARK-THEIRS" });
    return { mine, theirs };
  }

  it("d swapped for a symlink to another trial's root after it is listed: no foreign marker", () => {
    const { mine, theirs } = tree();
    const swap = toSymlink(join(mine, "d"), join(base, "away"), theirs);
    const r = scanTree(mine, markers, hookOnce(join(mine, "d", "evidence"), swap), { byPath });
    expect(lstatSync(join(mine, "d")).isSymbolicLink()).toBe(true);
    expect(r.found.has("them")).toBe(false);
    if (walksByPath(byPath)) expect(r.complete).toBe(false);
    else expect([r.complete, [...r.found]]).toEqual([true, ["me"]]);
  });

  it("d swapped between a file's lstat and its open: the foreign file is never scanned", () => {
    const { mine, theirs } = tree();
    const swap = toSymlink(join(mine, "d"), join(base, "away"), theirs);
    const r = scanTree(mine, markers, hookOnce(join(mine, "d", "evidence", "own.txt"), swap), {
      byPath,
    });
    expect(r.found.has("them")).toBe(false);
    if (walksByPath(byPath)) expect(r.complete).toBe(false);
    else expect([r.complete, [...r.found]]).toEqual([true, ["me"]]);
  });

  it("d renamed over by another trial's real dir after it is listed: no foreign marker", () => {
    const { mine, theirs } = tree();
    const swap = toOtherDir(join(mine, "d"), join(base, "away"), theirs);
    const r = scanTree(mine, markers, hookOnce(join(mine, "d", "evidence"), swap), { byPath });
    expect(r.found.has("them")).toBe(false);
    if (walksByPath(byPath)) expect(r.complete).toBe(false);
    else expect([r.complete, [...r.found]]).toEqual([true, ["me"]]);
  });

  it("a listed name whose lstat throws (ENAMETOOLONG, say) makes the scan incomplete", () => {
    const { mine } = tree();
    const named = join(mine, "d", "evidence", "own.txt");
    const lstat = (p: string, n?: string): Stats => {
      if (n === named) throw Object.assign(new Error("ENAMETOOLONG"), { code: "ENAMETOOLONG" });
      return lstatSync(p);
    };
    const r = scanTree(mine, markers, lstat, { byPath });
    expect(r.complete).toBe(false);
    // A missing root is not a listed name: nothing to scan, still complete.
    expect(scanTree(join(base, "nope"), markers, LSTAT, { byPath }).complete).toBe(true);
  });

  it("the entry cap holds at the exact boundary across dirs", () => {
    // t/{a,b}, a/{1}, b/{x}: 4 entries. With 3, the budget is spent when b is reached and
    // b's one entry is refused. With 4, complete; an empty dir at a spent budget is fine.
    const t = join(base, "t");
    files(join(t, "a"), { "1": "" });
    files(join(t, "b"), { x: "" });
    const none = new Map([["me", "nope"]]);
    expect(scanTree(t, none, LSTAT, { entries: 3, byPath }).complete).toBe(false);
    expect(scanTree(t, none, LSTAT, { entries: 4, byPath }).complete).toBe(true);
    mkdirSync(join(t, "a", "empty"));
    expect(scanTree(t, none, LSTAT, { entries: 5, byPath }).complete).toBe(true);
  });
});

describe.skipIf(!UNIX)("fds and names the scan cannot look up by path", () => {
  const markers = new Map([["them", "MARK-THEIRS"]]);

  it.each(MODES)("leaves no fd open after a walk, in both walks ($name)", ({ byPath }) => {
    files(join(base, "t", "a", "b"), { f: "MARK-THEIRS" });
    const before = readdirSync(FD_LIST).length;
    expect(scanTree(join(base, "t"), markers, LSTAT, { byPath }).found.has("them")).toBe(true);
    listRunTree(join(base, "t"), [], { byPath });
    expect(readdirSync(FD_LIST).length).toBe(before);
  });

  it.each(MODES)(
    "a non-UTF-8 name holding a foreign marker: incomplete, never a clean pass ($name)",
    ({ byPath }) => {
      const t = join(base, "t");
      mkdirSync(t);
      // 0xff is never valid UTF-8: the listed name is decoded lossily and cannot be looked up.
      const bad = Buffer.concat([Buffer.from(`${t}/bad-`), Buffer.from([0xff])]);
      try {
        writeFileSync(bad, "MARK-THEIRS");
      } catch (e) {
        // macOS: APFS refuses a name that is not valid UTF-8, so no such name can be listed
        // there. That is the only accepted reason not to run the scan below.
        expect(process.platform).toBe("darwin");
        expect((e as NodeJS.ErrnoException).code).toBe("EILSEQ");
        return;
      }
      const r = scanTree(t, markers, LSTAT, { byPath });
      expect(r.found.has("them")).toBe(false); // the name is not read...
      expect(r.complete).toBe(false); // ...so the scan says it is incomplete
    },
  );

  describe("nesting past PATH_MAX", () => {
    const SEG = "n".repeat(200);
    const DEPTH = 40; // 40 x 201 bytes: past PATH_MAX (Linux 4,096 bytes, macOS 1,024)
    let built: string | undefined;

    /** t/s/s/.../s, `levels` deep: the short-named spine the tree is built and removed by. */
    const spine = (t: string, levels: number): string =>
      join(t, ...Array<string>(levels).fill("s"));

    /**
     * Build t/SEG/.../SEG/f.txt (DEPTH levels) with plain fs calls on short paths: make it
     * with 1-byte names, then rename each level to SEG from the bottom up, so no call ever
     * names a long path. `afterEach` renames back, top down, so `rmSync` can remove it.
     */
    function deep(): string {
      const t = join(base, "t");
      mkdirSync(spine(t, DEPTH), { recursive: true });
      writeFileSync(join(spine(t, DEPTH), "f.txt"), "MARK-THEIRS");
      built = t;
      for (let i = DEPTH; i >= 1; i--)
        renameSync(join(spine(t, i - 1), "s"), join(spine(t, i - 1), SEG));
      return t;
    }

    afterEach(() => {
      const t = built;
      built = undefined;
      if (!t) return;
      for (let i = 1; i <= DEPTH; i++)
        if (existsSync(join(spine(t, i - 1), SEG)))
          renameSync(join(spine(t, i - 1), SEG), join(spine(t, i - 1), "s"));
    });

    it.each(MODES)(
      "a marker past PATH_MAX: found through the fds, or the scan is incomplete by path ($name)",
      ({ byPath }) => {
        const t = deep();
        // Really past PATH_MAX: the file cannot be named by path at all.
        expect(() => lstatSync(join(t, ...Array<string>(DEPTH).fill(SEG), "f.txt"))).toThrow(
          /ENAMETOOLONG/,
        );
        const r = scanTree(t, markers, LSTAT, { byPath });
        // By path the deep name cannot be looked up: incomplete, never a clean pass. Through
        // the parent's fd each lookup is one short name, so the marker is found.
        if (walksByPath(byPath)) expect([r.complete, r.found.has("them")]).toEqual([false, false]);
        else expect([r.complete, r.found.has("them")]).toEqual([true, true]);
      },
    );
  });
});

const TSX = resolve(import.meta.dirname, "..", "..", "node_modules", ".bin", "tsx");
const CHILD = join(import.meta.dirname, "ancestor-swap-child.ts");
const RACE_MS = 2_000;

/** Run `walk` over and over while a swapper process swaps `target` for `foreign` and back. */
async function race(target: string, foreign: string, walk: () => void): Promise<number> {
  const away = join(base, "away");
  const child = spawn(TSX, [CHILD, target, away, foreign, String(RACE_MS)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => {
    out += String(d);
  });
  const done = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  while (!existsSync(`${away}.ready`)) await new Promise((r) => setTimeout(r, 10));
  const until = Date.now() + RACE_MS - 200;
  while (Date.now() < until) walk();
  expect(await done).toBe(0);
  return (JSON.parse(out.trim()) as { swaps: number }).swaps;
}

/**
 * The platform's default walk only (via fd on Linux, by path on macOS): this is the walk the
 * vault and the pool really run. By path, the ctime re-check is what holds the line, so a
 * zero is claimed there too, and some walks must have been refused (the swaps were seen).
 */
const RACE = `real race against a swapper process (default walk: ${DIR_WALK.via})`;
describe.skipIf(!UNIX)(RACE, () => {
  const byPath = false;
  it("the vault walk never lists the foreign tree", async () => {
    const run = join(base, "run");
    files(join(run, "captured", "bin"), { x: "x" });
    const foreign = join(base, "foreign");
    files(join(foreign, "bin"), Object.fromEntries(FOREIGN.map((f) => [f, f])));
    const leaked: string[] = [];
    let walks = 0;
    let refused = 0;
    const swaps = await race(join(run, "captured"), foreign, () => {
      walks++;
      const violations: IntegrityViolation[] = [];
      for (const n of listRunTree(run, violations, { byPath }))
        if (FOREIGN.some((f) => n.endsWith(`/${f}`))) leaked.push(n);
      if (violations.some((v) => v.detail === "directory refused (swapped)")) refused++;
    });
    expect(swaps).toBeGreaterThan(0);
    expect(walks).toBeGreaterThan(0);
    expect(leaked).toEqual([]);
    if (walksByPath(byPath)) expect(refused).toBeGreaterThan(0);
  }, 20_000);

  it("the pool scan never reports the other trial's marker", async () => {
    const mine = join(base, "mine");
    files(join(mine, "d", "evidence"), { "own.txt": "MARK-MINE" });
    const theirs = join(base, "theirs");
    files(join(theirs, "evidence"), { "own.txt": "MARK-THEIRS" });
    const markers = new Map([
      ["me", "MARK-MINE"],
      ["them", "MARK-THEIRS"],
    ]);
    let foreign = 0;
    let incomplete = 0;
    const swaps = await race(join(mine, "d"), theirs, () => {
      const r = scanTree(mine, markers, LSTAT, { byPath });
      if (r.found.has("them")) foreign++;
      if (!r.complete) incomplete++;
    });
    expect(swaps).toBeGreaterThan(0);
    expect(foreign).toBe(0);
    if (walksByPath(byPath)) expect(incomplete).toBeGreaterThan(0);
  }, 20_000);
});
