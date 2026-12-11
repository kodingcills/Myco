import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "./helpers/tmp.ts";

// docs/coordination/CONTRIBUTING-agents.md, "Content-identity merge rule" and its test-only
// extension. scripts/content-identity-check.ts prints the proof the rule asks for; these
// tests build a throwaway repo (base on main, a verified PR head, main moving on, the PR
// merging main) and check each verdict the rule gives: holds, test-only holds, fresh PASS.

const repo = resolve(import.meta.dirname, "..");
const tsx = join(repo, "node_modules", ".bin", "tsx");
const script = join(repo, "scripts", "content-identity-check.ts");
// The user's git config (signing, hooks, diff drivers) must not reach the throwaway repo.
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const LIB = `pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds() {
        assert_eq!(add(1, 2), 3);
    }
}
`;
const NEW_TEST = `
    #[test]
    fn adds_zero() {
        assert_eq!(add(0, 0), 0);
    }
`;
const withTest = (lib: string) => lib.replace(/\n}\n$/, `\n${NEW_TEST}}\n`);

class Work {
  constructor(readonly dir: string) {}
  git(...args: string[]): string {
    const res = spawnSync("git", args, { cwd: this.dir, encoding: "utf8", env });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout.trim();
  }
  write(path: string, text: string): void {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), text);
  }
  read(path: string): string {
    return readFileSync(join(this.dir, path), "utf8");
  }
  commit(message: string): string {
    this.git("add", "-A");
    this.git("commit", "-q", "--allow-empty", "-m", message);
    return this.git("rev-parse", "HEAD");
  }
}

/** base on main; the PR changes src/a.ts (verified head); main moves on; the PR merges main,
 * then `after` adds commits on the PR (the delta under test). */
function scenario(after: (w: Work) => void = () => {}): {
  w: Work;
  verified: string;
  merge: string;
} {
  const w = new Work(tempDir("content-identity-"));
  w.git("init", "-q", "-b", "main");
  w.git("config", "user.name", "t");
  w.git("config", "user.email", "t@example.invalid");
  w.git("config", "commit.gpgsign", "false");
  w.write("src/a.ts", "export const a = 1;\n");
  w.write("runtime/lib.rs", LIB);
  w.write("docs/coordination/state.md", "state\n");
  w.write("docs/ci.md", "ci\n");
  w.commit("base");
  w.git("checkout", "-q", "-b", "pr");
  w.write("src/a.ts", "export const a = 2;\n");
  w.write("docs/coordination/state.md", "state 2\n");
  const verified = w.commit("pr change");
  w.git("checkout", "-q", "main");
  w.write("src/other.ts", "export const other = 1;\n");
  w.commit("main moves");
  w.git("checkout", "-q", "pr");
  w.git("merge", "-q", "--no-edit", "main");
  after(w);
  return { w, verified, merge: w.git("rev-parse", "HEAD") };
}

function check(w: Work, ...args: string[]): { status: number | null; out: string } {
  const res = spawnSync(tsx, [script, ...args], {
    cwd: w.dir,
    encoding: "utf8",
    env,
    timeout: 60_000,
  });
  return { status: res.status, out: `${res.stdout}\n${res.stderr}` };
}

describe("content identity", () => {
  test("a merge of main that changes no PR path holds", () => {
    const { w, verified, merge } = scenario();
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(0);
    expect(out).toContain("CONTENT IDENTITY HOLDS");
  });

  test("a difference under docs/coordination/ alone still holds, and is listed", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write("docs/coordination/state.md", "state 3\n");
      w.commit("state log");
    });
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(0);
    expect(out).toContain("CONTENT IDENTITY HOLDS");
    expect(out).toContain("docs-only docs/coordination/state.md");
  });

  test("a difference in any other doc needs a fresh PASS", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write("docs/ci.md", "ci changed\n");
      w.commit("spec doc");
    });
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(1);
    expect(out).toMatch(/FRESH PASS REQUIRED:\n {2}docs\/ci\.md: not a Rust file/);
  });

  test("a production difference needs a fresh PASS", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write("src/a.ts", "export const a = 3;\n");
      w.commit("production");
    });
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(1);
    expect(out).toContain("src/a.ts: not a Rust file");
  });

  test("a change the verified head made and the merge head dropped needs a fresh PASS", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write("src/a.ts", "export const a = 1;\n"); // back to base: not in main...merge any more
      w.commit("revert the PR change");
    });
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(1);
    expect(out).toContain("src/a.ts");
  });
});

describe("test-only extension", () => {
  test("a new test inside the trailing Rust test module holds, with the proof printed", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write("runtime/lib.rs", withTest(w.read("runtime/lib.rs")));
      w.commit("add a test");
    });
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(0);
    expect(out).toContain("TEST-ONLY EXTENSION HOLDS");
    expect(out).toContain("runtime/lib.rs: +5/-0");
    expect(out).toContain("#[cfg(test)] at line 5, test module starts at line 6");
    expect(out).toMatch(/@@ -\d+,?\d* \+\d+,\d+ @@/);
  });

  test("a changed line above #[cfg(test)] needs a fresh PASS", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write(
        "runtime/lib.rs",
        withTest(w.read("runtime/lib.rs")).replace("pub fn add", "pub fn add2"),
      );
      w.commit("production and test");
    });
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(1);
    expect(out).toMatch(/runtime\/lib\.rs: (1 deletions|a line above `#\[cfg\(test\)\]` differs)/);
  });

  test("a production line added above the module with no deletion needs a fresh PASS", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write("runtime/lib.rs", `pub const X: i32 = 1;\n${w.read("runtime/lib.rs")}`);
      w.commit("production addition");
    });
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(1);
    expect(out).toContain("runtime/lib.rs: a line above `#[cfg(test)]` differs");
  });

  test("a deletion inside the test module needs a fresh PASS", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write("runtime/lib.rs", w.read("runtime/lib.rs").replace("    use super::*;\n", ""));
      w.commit("drop a line");
    });
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(1);
    expect(out).toContain("runtime/lib.rs: 1 deletions");
  });

  test("production code added after the test module needs a fresh PASS", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write(
        "runtime/lib.rs",
        `${w.read("runtime/lib.rs")}\npub fn sub(a: i32) -> i32 {\n    a\n}\n`,
      );
      w.commit("production after tests");
    });
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(1);
    expect(out).toContain("is at column 0 inside or after the test module");
  });

  test("a new Rust file needs a fresh PASS", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write("runtime/new.rs", LIB);
      w.commit("new file");
    });
    const { status, out } = check(w, verified, merge, "--base", "main");
    expect(status, out).toBe(1);
    expect(out).toContain("runtime/new.rs: absent at one head");
  });

  test("a test module in another file (`mod tests;`) needs a fresh PASS", () => {
    const { w, verified, merge } = scenario((w) => {
      w.write("runtime/ext.rs", "pub fn f() {}\n\n#[cfg(test)]\nmod tests;\n");
      w.commit("ext");
    });
    // ext.rs is new here; make a second scenario where it exists at both heads.
    const { status } = check(w, verified, merge, "--base", "main");
    expect(status).toBe(1);
    const second = scenario((w) => {
      w.write("runtime/lib.rs", "pub fn f() {}\n\n#[cfg(test)]\nmod tests;\n");
      w.commit("external module");
    });
    const res = check(second.w, second.verified, second.merge, "--base", "main");
    expect(res.status, res.out).toBe(1);
    expect(res.out).toContain("runtime/lib.rs");
  });
});

describe("input that cannot be checked fails closed (exit 2)", () => {
  test("a ref that is not a commit", () => {
    const { w, merge } = scenario();
    const { status, out } = check(
      w,
      "0000000000000000000000000000000000000000",
      merge,
      "--base",
      "main",
    );
    expect(status, out).toBe(2);
    expect(out).toContain("not a commit");
  });

  test("an option-shaped ref", () => {
    const { w, merge } = scenario();
    expect(check(w, "--output=/tmp/x", merge, "--base", "main").status).toBe(2);
  });

  test("missing, extra and unknown arguments", () => {
    const { w, verified, merge } = scenario();
    expect(check(w).status).toBe(2);
    expect(check(w, verified).status).toBe(2);
    expect(check(w, verified, merge, merge, "--base", "main").status).toBe(2);
    expect(check(w, verified, merge, "--bogus").status).toBe(2);
    expect(check(w, verified, merge, "--base").status).toBe(2);
    expect(check(w, verified, merge, "--base", "").status).toBe(2);
  });

  test("an empty path set (both heads equal the base) is not a pass", () => {
    const { w } = scenario();
    const main = w.git("rev-parse", "main");
    const { status, out } = check(w, main, main, "--base", "main");
    expect(status, out).toBe(2);
    expect(out).toContain("nothing to compare");
  });
});
