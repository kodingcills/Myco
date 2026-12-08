import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { liveTempDirs, removeTempDir, tempDir } from "./helpers/tmp.ts";
import {
  ALLOWED_LEAKS,
  GUARD_PREFIX,
  GUARD_ROOT_ENV,
  GUARD_SENTINEL,
  LeakGuardError,
  openFileSandbox,
  SANDBOX_PREFIX,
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

// The named end-to-end proof: a child vitest under the real guard fails when a
// test deliberately leaks a dir, and passes when tests use the helper, even if
// they fail or time out.
describe("guard end to end", () => {
  const repo = resolve(import.meta.dirname, "..");
  const vitest = join(repo, "node_modules", ".bin", "vitest");
  const config = join(repo, "test", "fixtures", "tmp-leak-guard", "vitest.config.ts");

  function runFixture(fixture: string, extra: NodeJS.ProcessEnv = {}) {
    const res = spawnSync(vitest, ["run", "--config", config], {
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
      // Confirm the fixture actually escaped into outerTmp before close caught it.
      const escaped = readdirSync(outerTmp).filter((n) => n.startsWith("myco-escaped-leak-"));
      expect(escaped.length).toBe(1);
    } finally {
      rmSync(outerTmp, { recursive: true, force: true });
    }
  }, 180_000);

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
