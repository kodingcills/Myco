import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Scratch directories for tests, removed when the test file finishes (#1202).
 *
 * `test/setup/tmp-cleanup.ts` (a vitest `setupFiles` entry) calls
 * `removeTempDirs()` in `afterAll`, which vitest runs after the file's last test
 * whether that test passed, failed, or timed out. A file that wants a directory
 * gone sooner (inside one test, or per test in `afterEach`) may call
 * `removeTempDir(dir)` itself; removing twice is harmless.
 *
 * Before this helper, about half the suite's `mkdtempSync(join(tmpdir(), ...))`
 * calls had no matching `rmSync`, and repeated `pnpm test` runs left about
 * 562,000 entries (10-12 GB) in the macOS per-user temp dir and 1.2M in
 * `/private/tmp`. The run-level backstop is `test/setup/tmp-leak-guard.ts`.
 */
const live = new Set<string>();

/** `mkdtempSync(join(tmpdir(), prefix))`, registered for removal. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  live.add(dir);
  return dir;
}

/** `mkdtemp(join(tmpdir(), prefix))`, registered for removal. */
export async function tempDirAsync(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  live.add(dir);
  return dir;
}

/**
 * Drop-in for `node:fs` `mkdtempSync(prefixPath)` that registers the result, for
 * call sites that build the path themselves (`join(tmpdir(), ...)`, `homedir()`).
 */
export function trackedMkdtempSync(prefixPath: string): string {
  const dir = mkdtempSync(prefixPath);
  live.add(dir);
  return dir;
}

/** Drop-in for `node:fs/promises` `mkdtemp(prefixPath)` that registers the result. */
export async function trackedMkdtemp(prefixPath: string): Promise<string> {
  const dir = await mkdtemp(prefixPath);
  live.add(dir);
  return dir;
}

/** Register a directory some other code created, so it is removed with the rest. */
export function trackTempDir(dir: string): string {
  live.add(dir);
  return dir;
}

/** Remove one directory now and stop tracking it. */
export function removeTempDir(dir: string): void {
  live.delete(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Remove every registered directory. Called from `afterAll` by the setup file.
 * Asynchronous so a file with thousands of dirs does not block the worker's
 * event loop (vitest's progress RPC times out when it is starved).
 */
export async function removeTempDirs(): Promise<void> {
  const errors: unknown[] = [];
  for (const dir of [...live]) {
    live.delete(dir);
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, `could not remove ${errors.length} test temp dir(s)`);
  }
}

/** Directories still registered (for the helper's own tests). */
export function liveTempDirs(): readonly string[] {
  return [...live];
}
