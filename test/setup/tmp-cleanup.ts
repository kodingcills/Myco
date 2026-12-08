import { afterAll, expect } from "vitest";
import { removeTempDirs } from "../helpers/tmp.ts";
import { openFileSandbox } from "../helpers/tmp-leak-guard.ts";

/**
 * Every test file (#1202):
 *
 * 1. Gets its own temp dir. `TMPDIR` points at a fresh directory inside the
 *    run's guard directory while the file runs, set here at the top level so
 *    it covers module-scope `mkdtempSync` calls too. Everything the file's
 *    tests (and the processes they spawn) create under `os.tmpdir()` lands
 *    there, and `afterAll` removes the whole directory, pass, fail or timeout.
 * 2. Removes the dirs it registered with test/helpers/tmp.ts first, so the
 *    sandbox ledger counts only what nobody cleaned up.
 *
 * What the sandbox had to remove is appended to the run's ledger, and the
 * leak guard prints the files that rely on it most at the end of the run.
 */
const sandbox = openFileSandbox();

afterAll(() => {
  try {
    removeTempDirs();
  } finally {
    sandbox.close(expect.getState().testPath ?? "unknown");
  }
});
