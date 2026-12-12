import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

// docs/architecture/runtime.md (ADR-0016): the myco-todo state file is published atomically,
// write-tmp-then-rename, so `observe` never reads torn JSON. The behavioural tests are
// `AtomicPublishTest` in dogfood/apps/myco-todo/test_myco_todo.py. No CI job ran the dogfood
// Python tests before, so this file runs that class in the required `check` job (its name puts
// it in the safety set, so every PR runs it). It needs `python3` and no display or Tk.

const app = join(resolve(import.meta.dirname, ".."), "dogfood", "apps", "myco-todo");
const TESTS = [
  "test_a_failed_write_leaves_the_old_state_whole_and_no_staged_file",
  "test_no_state_file_publishes_nothing",
  "test_publish_renames_a_new_file_over_the_old_one",
];

test("myco-todo publishes its state file atomically (AtomicPublishTest passes)", () => {
  const res = spawnSync("python3", ["-m", "unittest", "-v", "test_myco_todo.AtomicPublishTest"], {
    cwd: app,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  const out = `${res.stdout}\n${res.stderr}${res.error ? `\nspawn error: ${res.error.message}` : ""}`;
  expect(res.status, out).toBe(0);
  // Every test ran and passed: a renamed or dropped test fails here, never passes silently.
  for (const name of TESTS)
    expect(out, name).toMatch(new RegExp(`^${name} \\(.*\\) \\.\\.\\. ok$`, "m"));
  expect(out).toMatch(new RegExp(`^Ran ${TESTS.length} tests? in `, "m"));
  expect(out).not.toMatch(/skipped/);
});
