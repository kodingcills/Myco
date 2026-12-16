import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  liveTempDirs,
  removeTempDir,
  SOCKET_BASE_MAX_BYTES,
  socketBase,
  socketTempDir,
  tempDir,
} from "./helpers/tmp.ts";
import {
  ALLOWED_LEAKS,
  cleanupRefusal,
  defaultSharedTempRoots,
  GUARD_PREFIX,
  GUARD_ROOT_ENV,
  GUARD_SENTINEL,
  LeakGuardError,
  OUTSIDE_LEDGER,
  openFileSandbox,
  protectedDirs,
  recordOutsideDir,
  SANDBOX_PREFIX,
  setRemovalHookForTests,
  startLeakGuard,
} from "./helpers/tmp-leak-guard.ts";

// Tests for the #1202 temp-dir leak guard and the shared temp helper.

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "myco-leak-guard-unit-"));
});
afterEach(() => {
  chmodSync(base, 0o700);
  rmSync(base, { recursive: true, force: true });
});

describe("startLeakGuard / finish", () => {
  test("a clean run passes, restores TMPDIR, and removes its directory", () => {
    const env: NodeJS.ProcessEnv = { TMPDIR: "/somewhere/else" };
    const guard = startLeakGuard({ env, base });
    expect(env.TMPDIR).toBe(guard.root);
    expect(guard.root.startsWith(join(guard.base, GUARD_PREFIX))).toBe(true);
    expect(realpathSync(guard.base)).toBe(realpathSync(base));
    expect(readdirSync(guard.root)).toEqual([GUARD_SENTINEL]);
    const report = guard.finish();
    expect(report.leaked).toEqual([]);
    expect(report.allowed).toEqual([]);
    expect(env.TMPDIR).toBe("/somewhere/else");
    expect(existsSync(guard.root)).toBe(false);
  });

  test("a leaked entry fails the run by name and is still removed", () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    mkdirSync(join(guard.root, "myco-pilot-abc123"));
    let error: unknown;
    try {
      guard.finish();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(LeakGuardError);
    expect((error as LeakGuardError).message).toContain("myco-pilot-abc123");
    expect((error as LeakGuardError).report?.leaked).toEqual(["myco-pilot-abc123"]);
    expect(existsSync(guard.root)).toBe(false);
    expect(env.TMPDIR).toBeUndefined();
  });

  test("entries under a named allowance pass and are removed", () => {
    const guard = startLeakGuard({ env: {}, base });
    mkdirSync(join(guard.root, "myco-gate-test-xyz"));
    const report = guard.finish();
    expect(report.leaked).toEqual([]);
    expect(report.allowed).toEqual([{ name: "myco-gate-test-xyz", prefix: "myco-gate-test-" }]);
    expect(existsSync(guard.root)).toBe(false);
  });

  test("every allowance names an owner", () => {
    for (const a of ALLOWED_LEAKS) {
      expect(a.prefix).toMatch(/-$/);
      expect(a.why).toMatch(/#1182|#1204/);
    }
  });

  test("fails closed: unreadable temp dir", () => {
    chmodSync(base, 0o000);
    expect(() => startLeakGuard({ env: {}, base })).toThrow(/not a readable, writable directory/);
  });

  test("fails closed: missing temp dir", () => {
    expect(() => startLeakGuard({ env: {}, base: join(base, "nope") })).toThrow(
      /not a readable, writable directory/,
    );
  });

  test("fails closed: empty after-snapshot (sentinel gone)", () => {
    const guard = startLeakGuard({ env: {}, base });
    unlinkSync(join(guard.root, GUARD_SENTINEL));
    expect(() => guard.finish()).toThrow(/sentinel missing/);
    expect(existsSync(guard.root)).toBe(false);
  });

  test("fails closed: run directory deleted during the run", () => {
    const guard = startLeakGuard({ env: {}, base });
    rmSync(guard.root, { recursive: true });
    expect(() => guard.finish()).toThrow(/cannot read/);
  });

  test("fails closed: run directory replaced by a symlink", () => {
    const guard = startLeakGuard({ env: {}, base });
    const elsewhere = join(base, "elsewhere");
    renameSync(guard.root, elsewhere);
    symlinkSync(elsewhere, guard.root);
    expect(() => guard.finish()).toThrow(/not a real directory/);
  });

  test("fails closed: TMPDIR changed under it", () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    env.TMPDIR = base;
    expect(() => guard.finish()).toThrow(/TMPDIR was changed/);
    expect(existsSync(guard.root)).toBe(false);
  });

  test("a symlinked temp dir resolves to its target without adding /private on macOS", () => {
    const real = join(base, "real");
    mkdirSync(real);
    const link = join(base, "link");
    symlinkSync(real, link);
    const guard = startLeakGuard({ env: {}, base: link });
    expect(realpathSync(guard.base)).toBe(realpathSync(real));
    expect(guard.base).not.toContain("/link");
    if (process.platform === "darwin") {
      expect(guard.base.startsWith("/private/")).toBe(false);
    }
    expect(guard.root.startsWith(join(guard.base, GUARD_PREFIX))).toBe(true);
    mkdirSync(join(guard.root, "myco-plumb-1"));
    expect(() => guard.finish()).toThrow(/myco-plumb-1/);
    expect(readdirSync(real)).toEqual([]);
  });

  test("keeps run and sandbox path overhead short for macOS AF_UNIX limits", () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const sandbox = openFileSandbox({ ...env });
    try {
      expect(guard.root.length - guard.base.length).toBeLessThanOrEqual(6);
      expect(sandbox.dir.length - guard.root.length).toBeLessThanOrEqual(5);
      expect(sandbox.dir.length - guard.base.length).toBeLessThanOrEqual(11);
    } finally {
      guard.finish();
    }
  });

  test("removes a leaked read-only non-empty directory cleanly", () => {
    const guard = startLeakGuard({ env: {}, base });
    const ro = join(guard.root, "myco-readonly-leak");
    mkdirSync(ro);
    writeFileSync(join(ro, "file.txt"), "x");
    chmodSync(ro, 0o555);
    expect(() => guard.finish()).toThrow(/myco-readonly-leak/);
    expect(existsSync(guard.root)).toBe(false);
  });

  test("finish twice is refused", () => {
    const guard = startLeakGuard({ env: {}, base });
    guard.finish();
    expect(() => guard.finish()).toThrow(/twice/);
  });

  test("cleanup() removes the guard root and outside dirs, restores env, and is idempotent", () => {
    const env: NodeJS.ProcessEnv = { TMPDIR: "/prev" };
    const guard = startLeakGuard({ env, base });
    mkdirSync(join(guard.root, "leaked-during-interrupted-run"));
    const outside = mkdtempSync("/tmp/mlc-");
    writeFileSync(join(outside, "relay.sock"), "x");
    recordOutsideDir(outside, env);
    guard.cleanup();
    guard.cleanup();
    expect(existsSync(guard.root)).toBe(false);
    expect(existsSync(outside)).toBe(false);
    expect(env.TMPDIR).toBe("/prev");
    expect(env[GUARD_ROOT_ENV]).toBeUndefined();
  });

  test("startLeakGuard sweeps stale guard roots whose owner PID is dead, leaving live and unrelated dirs alone", async () => {
    const finished = spawnSync(process.execPath, ["--version"]);
    const deadPid = finished.pid;
    expect(deadPid).toBeGreaterThan(0);

    const staleRoot = join(base, `${GUARD_PREFIX}dead1`);
    mkdirSync(staleRoot);
    writeFileSync(join(staleRoot, GUARD_SENTINEL), `${deadPid}\n`);
    const staleReadOnly = join(staleRoot, "ro-leak");
    mkdirSync(staleReadOnly);
    writeFileSync(join(staleReadOnly, "x.txt"), "x");
    chmodSync(staleReadOnly, 0o555);
    const staleOutside = mkdtempSync("/tmp/mls-");
    writeFileSync(join(staleOutside, "stale.sock"), "x");
    writeFileSync(join(staleRoot, OUTSIDE_LEDGER), `${staleOutside}\n`);

    const liveChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      stdio: "ignore",
    });
    const liveOutside = mkdtempSync("/tmp/mll-");
    const liveRoot = join(base, `${GUARD_PREFIX}live1`);
    const noSentinel = join(base, `${GUARD_PREFIX}nosentinel`);
    const badPidRoot = join(base, `${GUARD_PREFIX}badpid`);
    const symTarget = join(base, "real-target");
    const symGuard = join(base, `${GUARD_PREFIX}symlink`);
    const symSentinelRoot = join(base, `${GUARD_PREFIX}symsent`);
    const outsidePidFile = join(base, "pid-file");
    try {
      expect(liveChild.pid).toBeGreaterThan(0);
      mkdirSync(liveRoot);
      writeFileSync(join(liveRoot, GUARD_SENTINEL), `${liveChild.pid}\n`);
      writeFileSync(join(liveRoot, OUTSIDE_LEDGER), `${liveOutside}\n`);

      mkdirSync(noSentinel);
      writeFileSync(join(noSentinel, "keep.txt"), "x");

      mkdirSync(badPidRoot);
      writeFileSync(join(badPidRoot, GUARD_SENTINEL), "not-a-pid\n");

      mkdirSync(symTarget);
      writeFileSync(join(symTarget, GUARD_SENTINEL), `${deadPid}\n`);
      symlinkSync(symTarget, symGuard);

      mkdirSync(symSentinelRoot);
      writeFileSync(outsidePidFile, `${deadPid}\n`);
      symlinkSync(outsidePidFile, join(symSentinelRoot, GUARD_SENTINEL));

      const guard = startLeakGuard({ env: {}, base });
      try {
        expect(existsSync(staleRoot)).toBe(false);
        expect(existsSync(staleOutside)).toBe(false);
        expect(existsSync(liveRoot)).toBe(true);
        expect(existsSync(liveOutside)).toBe(true);
        expect(existsSync(noSentinel)).toBe(true);
        expect(existsSync(badPidRoot)).toBe(true);
        expect(existsSync(symGuard)).toBe(true);
        expect(existsSync(symTarget)).toBe(true);
        expect(existsSync(symSentinelRoot)).toBe(true);
      } finally {
        guard.finish();
      }
    } finally {
      liveChild.kill("SIGKILL");
      await new Promise((r) => liveChild.on("exit", r));
      rmSync(staleOutside, { recursive: true, force: true });
      rmSync(liveOutside, { recursive: true, force: true });
    }
  });
});

describe("test/helpers/tmp.ts", () => {
  test("tempDir registers the dir and removeTempDir removes it", () => {
    const dir = tempDir("myco-helper-unit-");
    expect(liveTempDirs()).toContain(dir);
    expect(existsSync(dir)).toBe(true);
    removeTempDir(dir);
    expect(existsSync(dir)).toBe(false);
    expect(liveTempDirs()).not.toContain(dir);
  });

  test("the suite itself runs in a per-file sandbox inside the guard's directory", () => {
    expect(basename(tmpdir()).startsWith(SANDBOX_PREFIX)).toBe(true);
    expect(basename(dirname(tmpdir())).startsWith(GUARD_PREFIX)).toBe(true);
    expect(process.env[GUARD_ROOT_ENV]).toBe(dirname(tmpdir()));
  });
});

describe("openFileSandbox", () => {
  test("redirects TMPDIR, removes everything on close, restores TMPDIR, records the count", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    // A worker process inherits a copy of the main process's env.
    const workerEnv = { ...env };
    const sandbox = openFileSandbox(workerEnv);
    expect(workerEnv.TMPDIR).toBe(sandbox.dir);
    expect(dirname(sandbox.dir)).toBe(guard.root);
    mkdirSync(join(sandbox.dir, "myco-pilot-leftover"));
    mkdirSync(join(sandbox.dir, "pol-v1-leftover"));
    expect(await sandbox.close("test/example.test.ts")).toBe(2);
    expect(existsSync(sandbox.dir)).toBe(false);
    expect(workerEnv.TMPDIR).toBe(guard.root);
    const report = guard.finish();
    expect(report.leaked).toEqual([]);
    expect(report.sandboxed).toEqual([{ file: "test/example.test.ts", entries: 2 }]);
  });

  test("an empty sandbox whose file never closed it (all tests skipped) is no leak", () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    openFileSandbox({ ...env });
    expect(guard.finish().leaked).toEqual([]);
  });

  test("fails closed: TMPDIR changed inside a worker sandbox", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const workerEnv = { ...env };
    const sandbox = openFileSandbox(workerEnv);
    workerEnv.TMPDIR = base;
    await expect(sandbox.close("test/mutator.test.ts")).rejects.toThrow(/TMPDIR was changed/);
    expect(workerEnv.TMPDIR).toBe(guard.root);
    expect(existsSync(sandbox.dir)).toBe(false);
    expect(() => guard.finish()).toThrow(/TMPDIR was changed/);
    expect(existsSync(guard.root)).toBe(false);
  });

  // B2 (round 2): a change that is put back before close used to be invisible.
  test("TMPDIR changed and restored with a leak fails, and the leak is removed", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const host = { env: { ...env } };
    const workerEnv = host.env;
    const sandbox = openFileSandbox(workerEnv, host);
    const outer = join(base, "outer");
    mkdirSync(outer);
    writeFileSync(join(outer, "already-there"), "x");
    const previous = host.env.TMPDIR;
    host.env.TMPDIR = outer;
    mkdirSync(join(outer, "myco-restored-leak-1"));
    host.env.TMPDIR = previous;
    expect(host.env.TMPDIR).toBe(sandbox.dir);
    await expect(sandbox.close("test/restorer.test.ts")).rejects.toThrow(
      /test\/restorer\.test\.ts pointed TMPDIR at .*outer outside its sandbox and left 1 entry there: \[myco-restored-leak-1\] \(removed\)/,
    );
    // The leak is gone, what was there before is not, and the host has its env back.
    expect(readdirSync(outer)).toEqual(["already-there"]);
    expect(host.env).toBe(workerEnv);
    expect(workerEnv.TMPDIR).toBe(guard.root);
    expect(() => guard.finish()).toThrow(/outside its sandbox/);
  });

  test("TMPDIR changed and restored without a leak passes", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const host = { env: { ...env } };
    const sandbox = openFileSandbox(host.env, host);
    const outer = join(base, "outer-clean");
    mkdirSync(outer);
    const previous = host.env.TMPDIR;
    host.env.TMPDIR = outer;
    const scratch = join(outer, "scratch");
    mkdirSync(scratch);
    rmSync(scratch, { recursive: true });
    host.env.TMPDIR = previous;
    expect(await sandbox.close("test/restorer.test.ts")).toBe(0);
    expect(guard.finish().leaked).toEqual([]);
  });

  test("TMPDIR pointed at a dir inside the sandbox and restored is no excursion", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const host = { env: { ...env } };
    const sandbox = openFileSandbox(host.env, host);
    const inner = join(sandbox.dir, "plugin-root");
    mkdirSync(inner);
    const previous = host.env.TMPDIR;
    host.env.TMPDIR = inner;
    mkdirSync(join(inner, "left-in-sandbox"));
    host.env.TMPDIR = previous;
    expect(await sandbox.close("test/inner.test.ts")).toBe(1);
    expect(guard.finish().leaked).toEqual([]);
  });

  test("an unrestored change fails and its leak is removed too", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const host = { env: { ...env } };
    const workerEnv = host.env;
    const sandbox = openFileSandbox(workerEnv, host);
    const outer = join(base, "outer-unrestored");
    mkdirSync(outer);
    host.env.TMPDIR = outer;
    mkdirSync(join(outer, "myco-escaped-leak-1"));
    const close = sandbox.close("test/mutator.test.ts");
    await expect(close).rejects.toThrow(/TMPDIR was changed during test\/mutator\.test\.ts/);
    await expect(close).rejects.toThrow(/left 1 entry there: \[myco-escaped-leak-1\] \(removed\)/);
    expect(readdirSync(outer)).toEqual([]);
    expect(workerEnv.TMPDIR).toBe(guard.root);
    expect(() => guard.finish()).toThrow(/TMPDIR was changed/);
  });

  // N1 (#1233): wholesale replacement of host.env (process.env = { ... }).
  test("wholesale host.env replacement with a leak fails, removes the leak, and restores host.env", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const host = { env: { ...env } };
    const workerEnv = host.env;
    const sandbox = openFileSandbox(workerEnv, host);
    const outer = join(base, "outer-wholesale-leak");
    mkdirSync(outer);
    writeFileSync(join(outer, "keep.txt"), "x");
    const saved = host.env;
    host.env = { ...saved, TMPDIR: outer };
    mkdirSync(join(outer, "myco-wholesale-leak-1"));
    host.env = saved;
    expect(host.env).toBe(saved);
    expect(host.env.TMPDIR).toBe(sandbox.dir);
    await expect(sandbox.close("test/wholesale.test.ts")).rejects.toThrow(
      /test\/wholesale\.test\.ts pointed TMPDIR at .*outer-wholesale-leak outside its sandbox and left 1 entry there: \[myco-wholesale-leak-1\] \(removed\)/,
    );
    expect(readdirSync(outer)).toEqual(["keep.txt"]);
    expect(host.env).toBe(workerEnv);
    expect(workerEnv.TMPDIR).toBe(guard.root);
    expect(() => guard.finish()).toThrow(/outside its sandbox/);
  });

  test("wholesale host.env replacement restored without a leak passes", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const host = { env: { ...env } };
    const sandbox = openFileSandbox(host.env, host);
    const outer = join(base, "outer-wholesale-clean");
    mkdirSync(outer);
    const saved = host.env;
    host.env = { ...saved, TMPDIR: outer };
    const scratch = join(outer, "scratch");
    mkdirSync(scratch);
    rmSync(scratch, { recursive: true });
    host.env = saved;
    expect(await sandbox.close("test/wholesale-clean.test.ts")).toBe(0);
    expect(guard.finish().leaked).toEqual([]);
  });

  test("unrestored wholesale host.env replacement fails with TMPDIR changed and removes its leak", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const host = { env: { ...env } };
    const workerEnv = host.env;
    const sandbox = openFileSandbox(workerEnv, host);
    const outer = join(base, "outer-wholesale-unrestored");
    mkdirSync(outer);
    host.env = { ...host.env, TMPDIR: outer };
    mkdirSync(join(outer, "myco-wholesale-unrestored-1"));
    const close = sandbox.close("test/wholesale-unrestored.test.ts");
    await expect(close).rejects.toThrow(
      /TMPDIR was changed during test\/wholesale-unrestored\.test\.ts/,
    );
    await expect(close).rejects.toThrow(
      /left 1 entry there: \[myco-wholesale-unrestored-1\] \(removed\)/,
    );
    expect(readdirSync(outer)).toEqual([]);
    expect(host.env).toBe(workerEnv);
    expect(workerEnv.TMPDIR).toBe(guard.root);
    expect(() => guard.finish()).toThrow(/TMPDIR was changed/);
  });

  test("wholesale host.env replacement followed by property write tracks both", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const host = { env: { ...env } };
    const sandbox = openFileSandbox(host.env, host);
    const outer = join(base, "outer-wholesale-follow");
    mkdirSync(outer);
    const saved = host.env;
    host.env = { ...saved };
    host.env.TMPDIR = outer;
    mkdirSync(join(outer, "myco-follow-leak"));
    host.env = saved;
    await expect(sandbox.close("test/wholesale-follow.test.ts")).rejects.toThrow(
      /left 1 entry there: \[myco-follow-leak\] \(removed\)/,
    );
    expect(readdirSync(outer)).toEqual([]);
    expect(() => guard.finish()).toThrow(/outside its sandbox/);
  });

  test("new entries in a shared temp root are reported, never removed", async () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const host = { env: { ...env } };
    const sandbox = openFileSandbox(host.env, host);
    const previous = host.env.TMPDIR;
    // Unset: os.tmpdir() falls back to /tmp, which other processes share.
    delete host.env.TMPDIR;
    const mine = mkdtempSync("/tmp/myco-shared-probe-");
    try {
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/unsetter.test.ts")).rejects.toThrow(
        /pointed TMPDIR at \/tmp outside its sandbox .*not removed: a shared temp dir/,
      );
      expect(existsSync(mine)).toBe(true);
    } finally {
      rmSync(mine, { recursive: true, force: true });
      expect(() => guard.finish()).toThrow(/shared temp dir/);
    }
  });

  // #1212 round 3, B1: the cleanup after a TMPDIR change must never delete
  // entries the test did not make. `base` is a stand-in for the run's base
  // temp dir (the guard root's parent); no test here touches the real
  // per-user temp dir or /tmp contents.
  describe("cleanup never deletes outside its own dirs", () => {
    // Another process writing into a dir: a real child process, outside the test's code path.
    function otherProcessWrites(path: string) {
      const res = spawnSync(
        process.execPath,
        ["-e", "require('node:fs').writeFileSync(process.argv[1], 'x')", path],
        { encoding: "utf8" },
      );
      expect(res.status, res.stderr).toBe(0);
    }

    test("base dir: another process's file in the run's base temp dir is reported, kept, and fails the run", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      writeFileSync(join(base, "pre-existing.txt"), "x");
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = base;
      const foreign = join(base, "foreign-file.txt");
      otherProcessWrites(foreign);
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/base.test.ts")).rejects.toThrow(
        /pointed TMPDIR at .* outside its sandbox and left 1 entry there: \[foreign-file\.txt\] \(not removed: the run's base temp dir/,
      );
      expect(existsSync(foreign)).toBe(true);
      expect(existsSync(join(base, "pre-existing.txt"))).toBe(true);
      expect(() => guard.finish()).toThrow(/run's base temp dir/);
      expect(existsSync(foreign)).toBe(true);
    });

    test("base dir through an alias: a symlink to the run's base is compared after realpath", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const alias = join(base, "alias-of-base");
      symlinkSync(base, alias);
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = alias;
      const foreign = join(base, "foreign-via-alias.txt");
      otherProcessWrites(foreign);
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/alias.test.ts")).rejects.toThrow(
        /left 1 entry there: \[foreign-via-alias\.txt\] \(not removed: the run's base temp dir/,
      );
      expect(existsSync(foreign)).toBe(true);
      expect(() => guard.finish()).toThrow(/run's base temp dir/);
    });

    test.skipIf(process.getuid?.() === 0)(
      "failed pre-listing: a dir unreadable when TMPDIR pointed there keeps every pre-existing file, reports, and fails the run",
      async () => {
        const env: NodeJS.ProcessEnv = {};
        const guard = startLeakGuard({ env, base });
        const host = { env: { ...env } };
        const sandbox = openFileSandbox(host.env, host);
        const outer = join(base, "locked");
        mkdirSync(outer);
        writeFileSync(join(outer, "keep.txt"), "x");
        mkdirSync(join(outer, "keep-dir"));
        writeFileSync(join(outer, "keep-dir", "inner.txt"), "x");
        const previous = host.env.TMPDIR;
        chmodSync(outer, 0o000);
        host.env.TMPDIR = outer;
        chmodSync(outer, 0o700);
        writeFileSync(join(outer, "new-leak.txt"), "x");
        host.env.TMPDIR = previous;
        await expect(sandbox.close("test/locked.test.ts")).rejects.toThrow(
          /left 3 entries there: \[keep-dir, keep\.txt, new-leak\.txt\] \(not removed: it could not be listed when TMPDIR first pointed there/,
        );
        expect(readdirSync(outer).sort()).toEqual(["keep-dir", "keep.txt", "new-leak.txt"]);
        expect(existsSync(join(outer, "keep-dir", "inner.txt"))).toBe(true);
        expect(() => guard.finish()).toThrow(/could not be listed/);
        expect(readdirSync(outer).sort()).toEqual(["keep-dir", "keep.txt", "new-leak.txt"]);
      },
    );

    test.skipIf(process.getuid?.() === 0)(
      "failed pre-listing: a dir unreadable then and at close fails the run, deleting nothing",
      async () => {
        const env: NodeJS.ProcessEnv = {};
        const guard = startLeakGuard({ env, base });
        const host = { env: { ...env } };
        const sandbox = openFileSandbox(host.env, host);
        const outer = join(base, "locked-throughout");
        mkdirSync(outer);
        writeFileSync(join(outer, "keep.txt"), "x");
        const previous = host.env.TMPDIR;
        chmodSync(outer, 0o000);
        try {
          host.env.TMPDIR = outer;
          host.env.TMPDIR = previous;
          await expect(sandbox.close("test/locked.test.ts")).rejects.toThrow(
            /which can no longer be read; refusing to report no leaks there/,
          );
        } finally {
          chmodSync(outer, 0o700);
        }
        expect(readdirSync(outer)).toEqual(["keep.txt"]);
        expect(() => guard.finish()).toThrow(/can no longer be read/);
      },
    );

    test("failed pre-listing: a dir missing when TMPDIR pointed there is reported, not removed", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const outer = join(base, "not-yet");
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = outer;
      mkdirSync(outer);
      writeFileSync(join(outer, "made-later.txt"), "x");
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/missing.test.ts")).rejects.toThrow(
        /left 1 entry there: \[made-later\.txt\] \(not removed: it could not be listed/,
      );
      expect(existsSync(join(outer, "made-later.txt"))).toBe(true);
      expect(() => guard.finish()).toThrow(/could not be listed/);
    });

    test("failed pre-listing: a dir still missing at close is no leak", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = join(base, "never-made");
      host.env.TMPDIR = previous;
      expect(await sandbox.close("test/missing.test.ts")).toBe(0);
      expect(guard.finish().leaked).toEqual([]);
    });

    test("failed pre-listing: a regular file then, a dir with entries at close, is reported, not removed", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const outer = join(base, "was-a-file");
      writeFileSync(outer, "x");
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = outer;
      unlinkSync(outer);
      mkdirSync(outer);
      writeFileSync(join(outer, "inside.txt"), "x");
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/not-a-dir.test.ts")).rejects.toThrow(
        /left 1 entry there: \[inside\.txt\] \(not removed: it could not be listed/,
      );
      expect(existsSync(join(outer, "inside.txt"))).toBe(true);
      expect(() => guard.finish()).toThrow(/could not be listed/);
    });

    test("control: a private dir listed successfully still has its new entries removed, and the run fails", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const outer = join(base, "private-outer");
      mkdirSync(outer);
      writeFileSync(join(outer, "already-there.txt"), "x");
      const link = join(base, "private-outer-link");
      symlinkSync(outer, link);
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = link;
      mkdirSync(join(outer, "myco-private-leak"));
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/control.test.ts")).rejects.toThrow(
        /left 1 entry there: \[myco-private-leak\] \(removed\)/,
      );
      expect(readdirSync(outer)).toEqual(["already-there.txt"]);
      expect(() => guard.finish()).toThrow(/outside its sandbox/);
    });

    test("cleanupRefusal: base, shared, ancestors, aliases and unstat-able dirs are refused; a private dir is not", () => {
      const runBase = join(base, "a", "run-base");
      const shared = join(base, "shared-root");
      const priv = join(base, "private");
      for (const d of [runBase, shared, priv]) mkdirSync(d, { recursive: true });
      symlinkSync(shared, join(base, "shared-link"));
      const dirs = protectedDirs(runBase, [shared, join(base, "no-such-root")]);
      expect(cleanupRefusal(runBase, dirs)).toMatch(/run's base temp dir, other/);
      expect(cleanupRefusal(shared, dirs)).toMatch(/a shared temp dir/);
      expect(cleanupRefusal(join(base, "shared-link"), dirs)).toMatch(/a shared temp dir/);
      expect(cleanupRefusal(join(base, "a"), dirs)).toMatch(/an ancestor of the run's base/);
      expect(cleanupRefusal(base, dirs)).toMatch(/an ancestor of the run's base/);
      expect(cleanupRefusal("/", dirs)).toMatch(/an ancestor of the run's base/);
      expect(cleanupRefusal(join(base, "gone"), dirs)).toMatch(/cannot be stat'd/);
      expect(cleanupRefusal(priv, dirs)).toBeUndefined();
      // macOS: /var and /tmp are symlinks into /private, so both spellings must match.
      const real = realpathSync(runBase);
      if (real.startsWith("/private/")) {
        expect(cleanupRefusal(real.slice("/private".length), dirs)).toMatch(/run's base temp dir/);
        expect(cleanupRefusal(real, protectedDirs(real.slice("/private".length), []))).toMatch(
          /run's base temp dir/,
        );
      }
    });

    test("shared roots include /tmp, /var/tmp, the guard root and, on macOS, the per-user temp dir (read-only check)", () => {
      const roots = defaultSharedTempRoots("/stand-in/guard-root");
      expect(roots).toEqual(
        expect.arrayContaining(["/tmp", "/private/tmp", "/var/tmp", "/stand-in/guard-root"]),
      );
      const priv = join(base, "private");
      mkdirSync(priv);
      const dirs = protectedDirs(priv, defaultSharedTempRoots());
      // /tmp everywhere; /var/tmp where it exists; /private/tmp only on macOS (no /private on Linux).
      const realRoots = ["/tmp"];
      if (existsSync("/var/tmp")) realRoots.push("/var/tmp");
      if (process.platform === "darwin") realRoots.push("/private/tmp");
      for (const root of realRoots) {
        expect(cleanupRefusal(root, dirs), root).toMatch(/a shared temp dir/);
      }
      if (process.platform === "darwin") {
        const res = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" });
        const perUser = res.stdout.trim().replace(/\/$/, "");
        expect(perUser).not.toBe("");
        expect(roots.map((r) => r.replace(/\/$/, ""))).toContain(perUser);
        // Every spelling that names the same (dev, ino) is refused (stat only, nothing written).
        const spellings = [
          perUser,
          realpathSync(perUser),
          `/System/Volumes/Data${realpathSync(perUser)}`,
          `${dirname(perUser)}/t`,
          "/private/TMP",
          "/System/Volumes/Data/private/tmp",
        ];
        for (const spelling of spellings) {
          if (!sameDir(spelling, perUser) && !sameDir(spelling, "/tmp")) continue; // not on this volume
          expect(cleanupRefusal(spelling, dirs), spelling).toMatch(/a shared temp dir/);
        }
        // The /private/var/folders/*/*/T pattern alone, with nothing else protected.
        const nothing = protectedDirs(join(base, "no-such-base"), []);
        expect(cleanupRefusal(realpathSync(perUser), nothing)).toMatch(/a shared temp dir/);
        expect(cleanupRefusal(priv, nothing)).toBeUndefined();
      }
    });

    test("a shared root's own ancestors are protected, apart from the base's", () => {
      const runBase = join(base, "b", "run-base");
      const shared = join(base, "s", "shared-root");
      for (const d of [runBase, shared]) mkdirSync(d, { recursive: true });
      const dirs = protectedDirs(runBase, [shared]);
      expect(cleanupRefusal(join(base, "s"), dirs)).toMatch(
        /an ancestor of the run's base temp dir or of a shared/,
      );
      expect(cleanupRefusal(join(base, "b", "other"), dirs)).toMatch(/cannot be stat'd/);
      mkdirSync(join(base, "b", "other"));
      expect(cleanupRefusal(join(base, "b", "other"), dirs)).toBeUndefined();
    });

    test("replaced target behind a symlink: the link stays, its target dir is replaced; nothing is deleted, and the run fails", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const target = join(base, "target");
      mkdirSync(target);
      writeFileSync(join(target, "keep.txt"), "x");
      const link = join(base, "link-to-target");
      symlinkSync(target, link);
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = link;
      renameSync(target, `${target}.moved`);
      mkdirSync(target);
      writeFileSync(join(target, "not-the-tests.txt"), "x");
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/swap.test.ts")).rejects.toThrow(
        // The re-check at close catches it (the remover's own check would too).
        /\[not-the-tests\.txt\] \(not removed: it is no longer the directory that was listed \(replaced, renamed, or now a symlink\)\)/,
      );
      expect(readdirSync(target)).toEqual(["not-the-tests.txt"]);
      expect(() => guard.finish()).toThrow(/no longer the directory/);
    });

    test("replaced with nothing new by name: a look-alike at the path fails the run, deleting nothing", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const listed = join(base, "listed");
      mkdirSync(listed);
      writeFileSync(join(listed, "keep.txt"), "x");
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = listed;
      writeFileSync(join(listed, "the-leak.txt"), "x");
      renameSync(listed, `${listed}.moved`);
      mkdirSync(listed);
      writeFileSync(join(listed, "keep.txt"), "x");
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/lookalike.test.ts")).rejects.toThrow(
        /outside its sandbox, and it is no longer the directory that was listed .*refusing to report no leaks there/,
      );
      expect(readdirSync(`${listed}.moved`).sort()).toEqual(["keep.txt", "the-leak.txt"]);
      expect(() => guard.finish()).toThrow(/no longer the directory/);
    });

    // Round 3 (#1234 verifier round 2, B1): a swap between close's last check and the removal.
    function swapSetup() {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const outers = join(base, `outers-${Math.random().toString(36).slice(2, 8)}`);
      const precious = join(outers, "precious");
      mkdirSync(precious, { recursive: true });
      writeFileSync(join(precious, "report.txt"), "not the test's: here before the run");
      const listed = join(outers, "private");
      mkdirSync(listed);
      writeFileSync(join(listed, "keep.txt"), "x");
      return { guard, host, sandbox, precious, listed };
    }

    test("swap in the gap (hook): the dir swapped for a symlink after the last check and before removal; nothing is deleted anywhere", async () => {
      const { guard, host, sandbox, precious, listed } = swapSetup();
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = listed;
      mkdirSync(join(listed, "a-leak"));
      writeFileSync(join(listed, "report.txt"), "the test's leak");
      host.env.TMPDIR = previous;
      setRemovalHookForTests((dir) => {
        renameSync(dir, `${dir}.moved`);
        symlinkSync(precious, dir);
      });
      try {
        await expect(sandbox.close("test/gap.test.ts")).rejects.toThrow(
          /\[a-leak, report\.txt\] \(not removed: it is no longer the directory that was listed \(checked from inside it\)\)/,
        );
      } finally {
        setRemovalHookForTests(undefined);
      }
      expect(readFileSync(join(precious, "report.txt"), "utf8")).toBe(
        "not the test's: here before the run",
      );
      expect(readdirSync(`${listed}.moved`).sort()).toEqual(["a-leak", "keep.txt", "report.txt"]);
      expect(() => guard.finish()).toThrow(/checked from inside it/);
    });

    test("swap race in-process (20 runs): work left running swaps the dir once removal starts; the other dir's file survives and the report is accurate", async () => {
      for (let run = 0; run < 20; run += 1) {
        const { guard, host, sandbox, precious, listed } = swapSetup();
        const previous = host.env.TMPDIR;
        host.env.TMPDIR = listed;
        mkdirSync(join(listed, "a-leak"));
        for (let i = 0; i < 50; i += 1) writeFileSync(join(listed, "a-leak", `f${i}`), "x");
        writeFileSync(join(listed, "report.txt"), "the test's leak");
        host.env.TMPDIR = previous;
        let swapped = false;
        const started = Date.now();
        const tick = () => {
          if (Date.now() - started > 5_000) return;
          if (existsSync(join(listed, "a-leak"))) {
            setImmediate(tick);
            return;
          }
          renameSync(listed, `${listed}.moved`);
          symlinkSync(precious, listed);
          swapped = true;
        };
        setImmediate(tick);
        await expect(sandbox.close("test/race.test.ts")).rejects.toThrow(
          /\[a-leak, report\.txt\] \(removed\)/,
        );
        await new Promise((r) => setTimeout(r, 20));
        expect(readdirSync(precious), `run ${run}`).toEqual(["report.txt"]);
        // The test's own leaks are gone from the dir that was listed, wherever it is now.
        const original = swapped ? `${listed}.moved` : listed;
        expect(readdirSync(original), `run ${run}`).toEqual(["keep.txt"]);
        expect(() => guard.finish()).toThrow(/\(removed\)/);
      }
    }, 120_000);

    test("swap race from another process (20 runs): the dir is swapped while a large leak is removed; the other dir's file survives and the report is accurate", async () => {
      const watcher = `
        const fs = require("node:fs");
        const [d, p, armed] = process.argv.slice(1);
        const started = Date.now();
        fs.writeFileSync(armed, "armed");
        const t = setInterval(() => {
          if (Date.now() - started > 20000) { clearInterval(t); return; }
          if (fs.existsSync(d + "/a-leak")) return;
          clearInterval(t);
          try { fs.renameSync(d, d + ".moved"); fs.symlinkSync(p, d); fs.writeFileSync(armed, "swapped"); } catch {}
        }, 1);
      `;
      let swaps = 0;
      for (let run = 0; run < 20; run += 1) {
        const { guard, host, sandbox, precious, listed } = swapSetup();
        const previous = host.env.TMPDIR;
        host.env.TMPDIR = listed;
        mkdirSync(join(listed, "a-leak"));
        writeFileSync(join(listed, "a-leak", "f0"), "x");
        mkdirSync(join(listed, "b-leak"));
        for (let i = 0; i < 1500; i += 1) writeFileSync(join(listed, "b-leak", `f${i}`), "x");
        writeFileSync(join(listed, "report.txt"), "the test's leak");
        host.env.TMPDIR = previous;
        const armed = join(dirname(listed), "armed");
        const child = spawn(process.execPath, ["-e", watcher, listed, precious, armed], {
          stdio: "ignore",
        });
        const exited = new Promise((r) => child.on("exit", r));
        for (let i = 0; i < 500 && !existsSync(armed); i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(existsSync(armed)).toBe(true);
        await expect(sandbox.close("test/race.test.ts")).rejects.toThrow(
          /\[a-leak, b-leak, report\.txt\] \(removed\)/,
        );
        await exited;
        const swapped = readFileSync(armed, "utf8") === "swapped";
        if (swapped) swaps += 1;
        expect(readdirSync(precious), `run ${run}`).toEqual(["report.txt"]);
        expect(readFileSync(join(precious, "report.txt"), "utf8"), `run ${run}`).toBe(
          "not the test's: here before the run",
        );
        const original = swapped ? `${listed}.moved` : listed;
        expect(readdirSync(original), `run ${run}`).toEqual(["keep.txt"]);
        expect(() => guard.finish()).toThrow(/\(removed\)/);
      }
      // The race must actually have been exercised.
      expect(swaps).toBeGreaterThan(0);
    }, 300_000);

    // Round 2 (#1234 verifier round 1): identify dirs by (dev, ino), not by path.
    function sameDir(p: string, q: string): boolean {
      try {
        const a = statSync(p);
        const b = statSync(q);
        return a.dev === b.dev && a.ino === b.ino;
      } catch {
        return false;
      }
    }

    test("replaced by a symlink: a listed dir swapped for a symlink to elsewhere keeps everything there, and the run fails", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const elsewhere = join(base, "precious");
      mkdirSync(join(elsewhere, "photos"), { recursive: true });
      writeFileSync(join(elsewhere, "thesis.txt"), "x");
      const listed = join(base, "listed");
      mkdirSync(listed);
      writeFileSync(join(listed, "keep.txt"), "x");
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = listed;
      renameSync(listed, `${listed}.moved`);
      symlinkSync(elsewhere, listed);
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/swap.test.ts")).rejects.toThrow(
        /\[photos, thesis\.txt\] \(not removed: it is no longer the directory that was listed/,
      );
      expect(readdirSync(elsewhere).sort()).toEqual(["photos", "thesis.txt"]);
      expect(() => guard.finish()).toThrow(/no longer the directory that was listed/);
    });

    test("replaced by rename: a listed dir renamed away and another dir renamed onto its path keeps everything, and the run fails", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const other = join(base, "other");
      mkdirSync(other);
      writeFileSync(join(other, "thesis.txt"), "x");
      const listed = join(base, "listed");
      mkdirSync(listed);
      writeFileSync(join(listed, "keep.txt"), "x");
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = listed;
      renameSync(listed, `${listed}.moved`);
      renameSync(other, listed);
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/swap.test.ts")).rejects.toThrow(
        /\[thesis\.txt\] \(not removed: it is no longer the directory that was listed/,
      );
      expect(readdirSync(listed)).toEqual(["thesis.txt"]);
      expect(() => guard.finish()).toThrow(/no longer the directory that was listed/);
    });

    test("replaced by the base's parent: the run's base and its siblings survive untouched", async () => {
      const work = join(base, "work");
      const runBase = join(work, "base");
      mkdirSync(runBase, { recursive: true });
      writeFileSync(join(work, "sibling.txt"), "x");
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base: runBase });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const listed = join(base, "outers", "private");
      mkdirSync(listed, { recursive: true });
      writeFileSync(join(listed, "keep.txt"), "x");
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = listed;
      renameSync(listed, `${listed}.moved`);
      symlinkSync(work, listed);
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/swap.test.ts")).rejects.toThrow(
        /not removed: it is no longer the directory/,
      );
      expect(readdirSync(work).sort()).toEqual(["base", "sibling.txt"]);
      expect(existsSync(guard.root)).toBe(true);
      expect(() => guard.finish()).toThrow(/no longer the directory/);
      expect(readdirSync(work).sort()).toEqual(["base", "sibling.txt"]);
    });

    test("the base's parent from the start: another process's file there is reported, kept, and fails the run", async () => {
      const work = join(base, "work");
      const runBase = join(work, "base");
      mkdirSync(runBase, { recursive: true });
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base: runBase });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = work;
      otherProcessWrites(join(work, "foreign-file.txt"));
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/ancestor.test.ts")).rejects.toThrow(
        /\[foreign-file\.txt\] \(not removed: an ancestor of the run's base temp dir/,
      );
      expect(readdirSync(work).sort()).toEqual(["base", "foreign-file.txt"]);
      expect(() => guard.finish()).toThrow(/an ancestor of the run's base/);
    });

    test("the guard root: another process's file there is reported, kept, and fails the run", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = guard.root;
      const foreign = join(guard.root, "foreign-in-guard-root.txt");
      otherProcessWrites(foreign);
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/guard-root.test.ts")).rejects.toThrow(
        /\[foreign-in-guard-root\.txt\] \(not removed: a shared temp dir/,
      );
      expect(existsSync(foreign)).toBe(true);
      expect(() => guard.finish()).toThrow(/foreign-in-guard-root\.txt/);
    });

    test("a new entry that is a protected dir (a symlink to the base) is never removed", async () => {
      const env: NodeJS.ProcessEnv = {};
      const guard = startLeakGuard({ env, base });
      const host = { env: { ...env } };
      const sandbox = openFileSandbox(host.env, host);
      const listed = join(base, "listed");
      mkdirSync(listed);
      const previous = host.env.TMPDIR;
      host.env.TMPDIR = listed;
      symlinkSync(base, join(listed, "to-base"));
      host.env.TMPDIR = previous;
      await expect(sandbox.close("test/entry.test.ts")).rejects.toThrow(
        /\[to-base\] \(not removed: entry to-base is the run's base temp dir/,
      );
      expect(readdirSync(listed)).toEqual(["to-base"]);
      expect(() => guard.finish()).toThrow(/entry to-base/);
    });

    const aliasCases: [string, (b: string) => string | undefined, string][] = [
      [
        "a /private spelling",
        (b) => {
          // Whichever of /tmp/... and /private/tmp/... (or /var, /private/var) b is not.
          const real = realpathSync(b);
          if (!real.startsWith("/private/")) return undefined;
          return b.startsWith("/private/") ? real.slice("/private".length) : real;
        },
        "the stand-in base is not under /private",
      ],
      [
        "a case variant",
        (b) => join(dirname(b), basename(b).toUpperCase()),
        "the volume is case-sensitive",
      ],
      [
        "a /System/Volumes/Data prefix",
        (b) => `/System/Volumes/Data${realpathSync(b)}`,
        "no /System/Volumes/Data firmlink on this system",
      ],
    ];
    for (const [label, spell, unavailable] of aliasCases) {
      test(`alias spelling of the base (${label}): another process's file survives, and the run fails`, async (ctx) => {
        const alias = spell(base);
        if (alias === undefined || alias === base || !sameDir(alias, base)) {
          ctx.skip(`skipped: ${unavailable}`);
        }
        const env: NodeJS.ProcessEnv = {};
        const guard = startLeakGuard({ env, base });
        const host = { env: { ...env } };
        const sandbox = openFileSandbox(host.env, host);
        const previous = host.env.TMPDIR;
        host.env.TMPDIR = alias;
        const foreign = join(base, "foreign-file.txt");
        otherProcessWrites(foreign);
        host.env.TMPDIR = previous;
        await expect(sandbox.close("test/alias.test.ts")).rejects.toThrow(
          /\[foreign-file\.txt\] \(not removed: the run's base temp dir/,
        );
        expect(existsSync(foreign)).toBe(true);
        expect(() => guard.finish()).toThrow(/run's base temp dir/);
      });
    }
  });

  test("a sandbox whose file never closed it fails the run and names its contents", () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const sandbox = openFileSandbox({ ...env });
    mkdirSync(join(sandbox.dir, "myco-plumb-orphan"));
    let message = "";
    try {
      guard.finish();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("afterAll never ran");
    expect(message).toContain("myco-plumb-orphan");
  });
});

// B1 and B3 (round 2): unix socket dirs live in a short base whatever TMPDIR
// is, and the guard removes them even when the file's hooks never ran.
describe.skipIf(process.platform === "win32")("socket dirs outside the guard directory", () => {
  test("socketBase is at most 20 bytes whatever TMPDIR is", () => {
    expect(Buffer.byteLength(socketBase())).toBeLessThanOrEqual(SOCKET_BASE_MAX_BYTES);
    const previous = process.env.TMPDIR;
    const long = join(base, "a-long-temp-dir-name-like-a-fresh-mktemp-on-macos");
    mkdirSync(long);
    process.env.TMPDIR = long;
    try {
      expect(socketBase()).toBe("/tmp");
    } finally {
      process.env.TMPDIR = previous;
    }
  });

  test("socketTempDir is tracked and recorded with the guard when it is outside", () => {
    const dir = socketTempDir("mlu-");
    try {
      expect(liveTempDirs()).toContain(dir);
      if (!dir.startsWith(`${tmpdir()}/`)) {
        expect(dirname(dir)).toBe("/tmp");
        const ledger = join(process.env[GUARD_ROOT_ENV] as string, OUTSIDE_LEDGER);
        expect(readFileSync(ledger, "utf8").split("\n")).toContain(dir);
      }
    } finally {
      removeTempDir(dir);
    }
  });

  test("the guard removes an outside dir left empty and passes", () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const dir = mkdtempSync("/tmp/mlu-");
    recordOutsideDir(dir, env);
    expect(guard.finish().leaked).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  test("the guard fails on an outside dir left with content, and removes it", () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const dir = mkdtempSync("/tmp/mlu-");
    writeFileSync(join(dir, "relay.sock.stale"), "x");
    recordOutsideDir(dir, env);
    expect(() => guard.finish()).toThrow(
      new RegExp(`${dir}.*outside dir for unix sockets.*relay\\.sock\\.stale`),
    );
    expect(existsSync(dir)).toBe(false);
  });

  test("the guard removes outside dirs even when it fails closed", () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const dir = mkdtempSync("/tmp/mlu-");
    recordOutsideDir(dir, env);
    unlinkSync(join(guard.root, GUARD_SENTINEL));
    expect(() => guard.finish()).toThrow(/sentinel missing/);
    expect(existsSync(dir)).toBe(false);
  });

  test("an outside dir must sit directly in /tmp; the ledger is never trusted further", () => {
    const env: NodeJS.ProcessEnv = {};
    const guard = startLeakGuard({ env, base });
    const elsewhere = join(base, "not-tmp");
    mkdirSync(elsewhere);
    expect(() => recordOutsideDir(elsewhere, env)).toThrow(/directly in \/tmp/);
    // A forged ledger line naming another dir is ignored, not removed.
    writeFileSync(join(guard.root, OUTSIDE_LEDGER), `${elsewhere}\n/\n`);
    expect(guard.finish().leaked).toEqual([]);
    expect(existsSync(elsewhere)).toBe(true);
  });
});

// The named end-to-end proof: a child vitest under the real guard fails when a
// test deliberately leaks a dir, and passes when tests use the helper, even if
// they fail or time out.
describe("guard end to end", () => {
  const repo = resolve(import.meta.dirname, "..");
  const vitest = join(repo, "node_modules", ".bin", "vitest");
  const config = join(repo, "test", "fixtures", "tmp-leak-guard", "vitest.config.ts");

  function runFixture(fixture: string, extra: NodeJS.ProcessEnv = {}, args: string[] = []) {
    const res = spawnSync(vitest, ["run", "--config", config, ...args], {
      cwd: repo,
      encoding: "utf8",
      timeout: 150_000,
      env: { ...process.env, LEAK_GUARD_FIXTURE: fixture, CI: "1", ...extra },
    });
    return { status: res.status, out: `${res.stdout}\n${res.stderr}` };
  }

  test("guard fails the run when a test deliberately leaks a temp dir", () => {
    // Other test files share this outer temp dir, so only look at names the
    // child could have left: its own guard dir or the leaked dir itself.
    const childLeft = () =>
      readdirSync(tmpdir()).filter(
        (n) => n.startsWith("myco-deliberate-leak-") || n.startsWith(GUARD_PREFIX),
      );
    const before = childLeft();
    const { status, out } = runFixture("leak.fixture.ts");
    expect(status, out).not.toBe(0);
    expect(out).toContain("tmp-leak-guard");
    expect(out).toContain("myco-deliberate-leak-");
    // The leaked dir did not survive in this (outer) temp dir either.
    expect(childLeft().filter((n) => !before.includes(n))).toEqual([]);
  }, 180_000);

  test("the per-file sandbox removes a deliberate leak, and the guard reports it", () => {
    const { status, out } = runFixture("leak.fixture.ts", { LEAK_GUARD_SANDBOX: "1" });
    expect(status, out).toBe(0);
    expect(out).toContain("per-file sandboxes removed");
    expect(out).toContain("leak.fixture.ts");
  }, 180_000);

  test("worker test that mutates TMPDIR and leaks fails the run", () => {
    const outerTmp = mkdtempSync(join(tmpdir(), "myco-outer-escape-"));
    try {
      const { status, out } = runFixture("mutate-tmpdir.fixture.ts", {
        LEAK_GUARD_SANDBOX: "1",
        LEAK_GUARD_OUTER_TMP: outerTmp,
      });
      expect(status, out).toBe(1);
      expect(out).toContain("tmp-leak-guard");
      expect(out).toContain("TMPDIR was changed");
      // The fixture really escaped into outerTmp (it asserts so itself), and the sandbox
      // found the escaped dir there and removed it.
      expect(out).toMatch(/left 1 entry there: \[myco-escaped-leak-\w+\] \(removed\)/);
      expect(readdirSync(outerTmp)).toEqual([]);
    } finally {
      rmSync(outerTmp, { recursive: true, force: true });
    }
  }, 180_000);

  test("worker test that changes TMPDIR, leaks there and restores it fails the run, and the leak is removed", () => {
    const outerTmp = mkdtempSync(join(tmpdir(), "myco-outer-restore-"));
    try {
      const { status, out } = runFixture("mutate-restore.fixture.ts", {
        LEAK_GUARD_SANDBOX: "1",
        LEAK_GUARD_OUTER_TMP: outerTmp,
        LEAK_GUARD_RESTORE_LEAK: "1",
      });
      expect(status, out).toBe(1);
      expect(out).toMatch(
        /mutate-restore\.fixture\.ts pointed TMPDIR at \S+ outside its sandbox and left 1 entry there: \[myco-restored-scratch-\w+\] \(removed\)/,
      );
      expect(out).not.toContain("TMPDIR was changed during");
      expect(readdirSync(outerTmp)).toEqual([]);
    } finally {
      rmSync(outerTmp, { recursive: true, force: true });
    }
  }, 180_000);

  test("worker test that changes TMPDIR and restores it without a leak passes", () => {
    const outerTmp = mkdtempSync(join(tmpdir(), "myco-outer-restore-"));
    try {
      const { status, out } = runFixture("mutate-restore.fixture.ts", {
        LEAK_GUARD_SANDBOX: "1",
        LEAK_GUARD_OUTER_TMP: outerTmp,
      });
      expect(status, out).toBe(0);
      expect(out).not.toContain("outside its sandbox");
      expect(readdirSync(outerTmp)).toEqual([]);
    } finally {
      rmSync(outerTmp, { recursive: true, force: true });
    }
  }, 180_000);

  // N1 (#1233): wholesale process.env replacement with a child inheriting the copy.
  test("worker test that replaces process.env wholesale and leaks via a child fails, and the leak is removed", () => {
    const outerTmp = mkdtempSync(join(tmpdir(), "myco-outer-replace-"));
    try {
      const { status, out } = runFixture("replace-env.fixture.ts", {
        LEAK_GUARD_SANDBOX: "1",
        LEAK_GUARD_OUTER_TMP: outerTmp,
        LEAK_GUARD_REPLACE_LEAK: "1",
      });
      expect(status, out).toBe(1);
      expect(out).toMatch(
        /replace-env\.fixture\.ts pointed TMPDIR at \S+ outside its sandbox and left 1 entry there: \[myco-replace-env-leak-\w+\] \(removed\)/,
      );
      expect(readdirSync(outerTmp)).toEqual([]);
    } finally {
      rmSync(outerTmp, { recursive: true, force: true });
    }
  }, 180_000);

  test("worker test that replaces process.env wholesale without a leak passes", () => {
    const outerTmp = mkdtempSync(join(tmpdir(), "myco-outer-replace-"));
    try {
      const { status, out } = runFixture("replace-env.fixture.ts", {
        LEAK_GUARD_SANDBOX: "1",
        LEAK_GUARD_OUTER_TMP: outerTmp,
      });
      expect(status, out).toBe(0);
      expect(out).not.toContain("outside its sandbox");
      expect(readdirSync(outerTmp)).toEqual([]);
    } finally {
      rmSync(outerTmp, { recursive: true, force: true });
    }
  }, 180_000);

  // N2 (#1233): a run interrupted by SIGTERM or SIGINT cleans its guard root and socket dirs.
  for (const [signal, expectedExit] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const) {
    test(`run interrupted by ${signal} leaves zero stale guard roots or /tmp socket dirs`, async () => {
      const isolatedTmp = mkdtempSync(join(tmpdir(), "myco-n2-signal-"));
      const readyFile = join(isolatedTmp, "ready");
      const prefix = `mlsi${process.pid % 1000}-${signal.toLowerCase()}-`;
      const leftovers = () => readdirSync("/tmp").filter((n) => n.startsWith(prefix));
      try {
        expect(leftovers()).toEqual([]);
        const child = spawn(vitest, ["run", "--config", config], {
          cwd: repo,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            TMPDIR: isolatedTmp,
            CI: "1",
            LEAK_GUARD_FIXTURE: "signal-interrupt.fixture.ts",
            LEAK_GUARD_SANDBOX: "1",
            LEAK_GUARD_SOCKET_PREFIX: prefix,
            LEAK_GUARD_READY_FILE: readyFile,
          },
        });
        let output = "";
        child.stdout?.on("data", (d) => {
          output += String(d);
        });
        child.stderr?.on("data", (d) => {
          output += String(d);
        });
        const exited = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((res) => {
          child.on("exit", (code, sig) => res({ code, sig }));
        });
        for (let i = 0; i < 600 && !existsSync(readyFile); i += 1) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(existsSync(readyFile), output).toBe(true);
        child.kill(signal);
        const { code, sig } = await exited;
        expect(code === expectedExit || sig === signal, `code=${code} sig=${sig}\n${output}`).toBe(
          true,
        );
        const remainingRoots = readdirSync(isolatedTmp).filter((n) => n.startsWith(GUARD_PREFIX));
        expect(remainingRoots).toEqual([]);
        expect(leftovers()).toEqual([]);
      } finally {
        for (const n of leftovers()) rmSync(join("/tmp", n), { recursive: true, force: true });
        rmSync(isolatedTmp, { recursive: true, force: true });
      }
    }, 180_000);
  }

  // B3 (round 2): with a -t filter that matches nothing vitest runs no hooks,
  // so a socket dir made at module scope is never removed by its file.
  describe.skipIf(process.platform === "win32")("a -t filter that matches nothing", () => {
    const prefix = `mlg${process.pid % 1000}-`;
    const leftovers = () => readdirSync("/tmp").filter((n) => n.startsWith(prefix));

    test("leaves zero socket dirs behind and passes", () => {
      expect(leftovers()).toEqual([]);
      const { status, out } = runFixture(
        "socket-dir.fixture.ts",
        { LEAK_GUARD_SANDBOX: "1", LEAK_GUARD_SOCKET_PREFIX: prefix },
        ["-t", "zz-no-such-test-name"],
      );
      expect(status, out).toBe(0);
      expect(out).toMatch(/1 skipped/);
      expect(out).not.toContain("leaked by tests");
      expect(leftovers()).toEqual([]);
    }, 180_000);

    test("fails on a socket dir left with content, and still leaves zero behind", () => {
      const { status, out } = runFixture(
        "socket-dir.fixture.ts",
        {
          LEAK_GUARD_SANDBOX: "1",
          LEAK_GUARD_SOCKET_PREFIX: prefix,
          LEAK_GUARD_SOCKET_FILL: "1",
        },
        ["-t", "zz-no-such-test-name"],
      );
      expect(status, out).toBe(1);
      expect(out).toMatch(
        /outside dir for unix sockets whose file's afterAll never ran: \[left-inside\]/,
      );
      expect(leftovers()).toEqual([]);
    }, 180_000);

    // Their dirs are made in hooks now, so nothing is made at all. (Counting /tmp here would
    // race with the same files running in parallel in a full run; the fixture tests above
    // count a prefix no other file uses.)
    test("the real socket-dir files make nothing and pass under the real config", () => {
      const res = spawnSync(
        vitest,
        [
          "run",
          "test/benchmark/osworld-claude-code-shutdown.test.ts",
          "test/benchmark/osworld-claude-code.test.ts",
          "test/benchmark/osworld-plumbing-seam.test.ts",
          "test/benchmark/r1-evidence-drive.test.ts",
          "test/benchmark/r1-launch-cli.test.ts",
          "test/benchmark/upstream-r1-launch-e2e.test.ts",
          "test/parallel/pool.test.ts",
          "-t",
          "zz-no-such-test-name",
        ],
        { cwd: repo, encoding: "utf8", timeout: 150_000, env: { ...process.env, CI: "1" } },
      );
      const out = `${res.stdout}\n${res.stderr}`;
      expect(res.status, out).toBe(0);
      expect(out).toMatch(/7 skipped/);
      expect(out).not.toContain("tmp-leak-guard: per-file sandboxes removed");
      expect(out).not.toContain("leaked by tests");
      expect(out).not.toContain("outside dir for unix sockets");
    }, 180_000);
  });

  test("guard passes when tests use the helper", () => {
    const { status, out } = runFixture("clean.fixture.ts");
    expect(status, out).toBe(0);
    expect(out).not.toContain("leaked by tests");
  }, 180_000);

  test("helper cleans up after a failing and a timed-out test", () => {
    const { status, out } = runFixture("clean.fixture.ts", { LEAK_GUARD_FAIL: "1" });
    expect(status, out).not.toBe(0);
    expect(out).toContain("failed on purpose");
    expect(out).toMatch(/timed out/i);
    expect(out).not.toContain("leaked by tests");
  }, 180_000);
});
