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
 *   after each listing and each file read, so a swap still in place is refused (`swapped`,
 *   or an incomplete scan) and nothing from the foreign tree is listed or scanned.
 *
 * The swap is made with real renames on disk at a fixed moment: the `lstat` seam does it
 * just before the walk looks up the child (`hookOnce`). A second set races a real swapper
 * process against the walks, via fd only: by path, a swap made and undone between an open
 * and its re-check is not caught (documented in `DirScope`), so no zero is claimed there.
 * Also here: a listed name the scan cannot `lstat` makes it
 * incomplete (non-UTF-8 name, nesting past PATH_MAX), the scan's entry cap at the exact
 * boundary across dirs, and no fd leak.
 *
 * Linux and macOS; skipped on Windows. The non-UTF-8 and PATH_MAX trees need Linux.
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
  rmdirSync,
  rmSync,
  type Stats,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type IntegrityViolation, listRunTree } from "../../src/integrity/vault.ts";
import { scanTree } from "../../src/parallel/pool.ts";

const UNIX = process.platform !== "win32";
const LINUX = process.platform === "linux" && existsSync("/proc/self/fd");

/** The real `lstat`, of the path the walk looks up. */
const LSTAT = (p: string): Stats => lstatSync(p);

const MODES = [
  { name: "via fd", byPath: false },
  { name: "by path", byPath: true },
] as const;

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
    if (byPath) {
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
    if (byPath) expect(violations.map((v) => v.detail)).toContain("directory refused (swapped)");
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
    if (byPath)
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
    if (byPath) expect(r.complete).toBe(false);
    else expect([r.complete, [...r.found]]).toEqual([true, ["me"]]);
  });

  it("d swapped between a file's lstat and its open: the foreign file is never scanned", () => {
    const { mine, theirs } = tree();
    const swap = toSymlink(join(mine, "d"), join(base, "away"), theirs);
    const r = scanTree(mine, markers, hookOnce(join(mine, "d", "evidence", "own.txt"), swap), {
      byPath,
    });
    expect(r.found.has("them")).toBe(false);
    if (byPath) expect(r.complete).toBe(false);
    else expect([r.complete, [...r.found]]).toEqual([true, ["me"]]);
  });

  it("d renamed over by another trial's real dir after it is listed: no foreign marker", () => {
    const { mine, theirs } = tree();
    const swap = toOtherDir(join(mine, "d"), join(base, "away"), theirs);
    const r = scanTree(mine, markers, hookOnce(join(mine, "d", "evidence"), swap), { byPath });
    expect(r.found.has("them")).toBe(false);
    if (byPath) expect(r.complete).toBe(false);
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

describe.skipIf(!LINUX)("Linux: fds and names the scan cannot look up by path", () => {
  const markers = new Map([["them", "MARK-THEIRS"]]);

  it("leaves no fd open after a walk, in both walks", () => {
    files(join(base, "t", "a", "b"), { f: "MARK-THEIRS" });
    const before = readdirSync("/proc/self/fd").length;
    expect(scanTree(join(base, "t"), markers).found.has("them")).toBe(true);
    listRunTree(join(base, "t"), []);
    expect(readdirSync("/proc/self/fd").length).toBe(before);
  });

  it.each(MODES)(
    "a non-UTF-8 name holding a foreign marker: incomplete, never a clean pass ($name)",
    ({ byPath }) => {
      const t = join(base, "t");
      mkdirSync(t);
      // 0xff is never valid UTF-8: the listed name is decoded lossily and cannot be looked up.
      writeFileSync(Buffer.concat([Buffer.from(`${t}/bad-`), Buffer.from([0xff])]), "MARK-THEIRS");
      const r = scanTree(t, markers, LSTAT, { byPath });
      expect(r.found.has("them")).toBe(false); // the name is not read...
      expect(r.complete).toBe(false); // ...so the scan says it is incomplete
    },
  );

  describe("nesting past PATH_MAX", () => {
    const SEG = "n".repeat(200);
    const DEPTH = 40; // 40 x 201 bytes: past Linux's 4096-byte PATH_MAX
    const fds: number[] = [];

    /** Build t/SEG/SEG/.../f.txt through dir fds (the path is too long to name at once). */
    function deep(): string {
      const t = join(base, "t");
      mkdirSync(t);
      fds.push(openSync(t, constants.O_RDONLY | constants.O_DIRECTORY));
      for (let i = 0; i < DEPTH; i++) {
        const at = `/proc/self/fd/${fds.at(-1)}/${SEG}`;
        mkdirSync(at);
        fds.push(openSync(at, constants.O_RDONLY | constants.O_DIRECTORY));
      }
      writeFileSync(`/proc/self/fd/${fds.at(-1)}/f.txt`, "MARK-THEIRS");
      return t;
    }

    afterEach(() => {
      // Remove from the bottom up through the fds: rmSync cannot name the deep paths.
      const last = fds.at(-1);
      if (last !== undefined && existsSync(`/proc/self/fd/${last}/f.txt`))
        unlinkSync(`/proc/self/fd/${last}/f.txt`);
      for (let i = fds.length - 1; i >= 1; i--) {
        closeSync(fds[i] as number);
        rmdirSync(`/proc/self/fd/${fds[i - 1]}/${SEG}`);
      }
      if (fds[0] !== undefined) closeSync(fds[0]);
      fds.splice(0);
    });

    it("via fd: the marker past PATH_MAX is found", () => {
      const r = scanTree(deep(), markers);
      expect(r.found.has("them")).toBe(true);
      expect(r.complete).toBe(true);
    });

    it("by path: the name past PATH_MAX cannot be looked up, so the scan is incomplete", () => {
      const r = scanTree(deep(), markers, LSTAT, { byPath: true });
      expect(r.found.has("them")).toBe(false);
      expect(r.complete).toBe(false);
    });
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

describe.skipIf(!LINUX)("real race against a swapper process (via fd)", () => {
  const byPath = false;
  it("the vault walk never lists the foreign tree", async () => {
    const run = join(base, "run");
    files(join(run, "captured", "bin"), { x: "x" });
    const foreign = join(base, "foreign");
    files(join(foreign, "bin"), Object.fromEntries(FOREIGN.map((f) => [f, f])));
    const leaked: string[] = [];
    let walks = 0;
    const swaps = await race(join(run, "captured"), foreign, () => {
      walks++;
      for (const n of listRunTree(run, [], { byPath }))
        if (FOREIGN.some((f) => n.endsWith(`/${f}`))) leaked.push(n);
    });
    expect(swaps).toBeGreaterThan(0);
    expect(walks).toBeGreaterThan(0);
    expect(leaked).toEqual([]);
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
    const swaps = await race(join(mine, "d"), theirs, () => {
      if (scanTree(mine, markers, LSTAT, { byPath }).found.has("them")) foreign++;
    });
    expect(swaps).toBeGreaterThan(0);
    expect(foreign).toBe(0);
  }, 20_000);
});
