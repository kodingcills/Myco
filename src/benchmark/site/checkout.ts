/**
 * The benchmark site's checkout check (#667 round 2, D2): the site is a pure function of ONE
 * commit, so the build runs only from a clean checkout of the commit it builds.
 *
 * The data is read from the commit (`gitReader`), but the rules are code: the result rule, the
 * admission allowlist (`ADMITTED_TASK_SETS`), the planner allowlist (`EVIDENCE_PLANNERS`), the
 * grader version (`GRADER_VERSION`), the task-set pin (`PUBLISHED_TASK_SETS`), the M2 evidence
 * check, and the task-set binding that reads `tasks.jsonl` from the checkout. They run from the
 * files on disk. They are the commit's own only when the checkout IS the commit, so the build
 * refuses, with every finding listed, unless all of these hold:
 *
 *  - `--ref` names the checked-out commit (HEAD). To build another commit, check it out (for
 *    example `git worktree add <dir> <ref>`) and build there: that build runs that commit's
 *    rules and values;
 *  - `git status` lists no change (staged or not) and no untracked file anywhere in the
 *    repository;
 *  - no tracked file is marked assume-unchanged or skip-worktree (git status cannot see an edit
 *    to such a file).
 *
 * Then the code that runs and every file the build reads are the commit's, and the same commit
 * gives the same bytes. Outside the commit, stated: ignored files (`node_modules`, installed from
 * the committed lockfile; CI installs with `--frozen-lockfile`) and the Node runtime.
 *
 * This module imports node built-ins only, so the CLI runs it before it loads any of the code it
 * checks (`scripts/benchmark-site.ts`): a dirty file that would throw at load or at build time
 * is a listed finding, never an uncaught error.
 */
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";

export interface CheckoutState {
  /** The commit `--ref` names, or null when it names none. */
  readonly commit: string | null;
  /** Why the checkout is not exactly that commit; empty when it is. */
  readonly findings: readonly string[];
}

/** git status's two-letter code, in words. */
function statusWords(code: string): string {
  if (code === "??") return "untracked";
  if (code.includes("U") || code === "AA" || code === "DD") return "unmerged";
  const staged = code[0] !== " ";
  const unstaged = code[1] !== " ";
  const what = staged && unstaged ? "staged and modified" : staged ? "staged" : "modified";
  return `${what} (git status "${code}")`;
}

/**
 * Whether the checkout at `repoDir` is exactly the commit `ref` names. Never throws for a
 * git failure: each one is a finding.
 */
export function checkoutState(repoDir: string, ref: string): CheckoutState {
  const findings: string[] = [];
  const git = (args: string[]): string | null => {
    try {
      return execFileSync("git", ["-C", repoDir, ...args], {
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 256 * 1024 * 1024,
      }).toString("utf8");
    } catch {
      return null;
    }
  };

  const top = git(["rev-parse", "--show-toplevel"]);
  if (top === null)
    return { commit: null, findings: ["the build's code is not in a git checkout"] };
  let sameDir = false;
  try {
    sameDir = realpathSync(top.trim()) === realpathSync(repoDir);
  } catch {
    sameDir = false;
  }
  if (!sameDir) findings.push("the build's code is not at the top of its git checkout");

  const head = git(["rev-parse", "--verify", "HEAD^{commit}"])?.trim() ?? null;
  if (head === null) findings.push("the checkout has no commit checked out");
  const commit =
    git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])?.trim() ?? null;
  if (commit === null) findings.push(`--ref ${JSON.stringify(ref)} does not name a commit`);
  if (head !== null && commit !== null && head !== commit)
    findings.push(
      `--ref ${JSON.stringify(ref)} is ${commit}, but the checkout is at ${head}: the build runs the checked-out rules, so it builds only the checked-out commit (check ${JSON.stringify(ref)} out, for example with git worktree add, and build there)`,
    );

  const status = git([
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (status === null) findings.push("git status failed: the checkout cannot be checked");
  else {
    const items = status.split("\0");
    for (let i = 0; i < items.length; i++) {
      const e = items[i] as string;
      if (e.length < 4) continue;
      const code = e.slice(0, 2);
      findings.push(
        `${e.slice(3)}: ${statusWords(code)} in the working tree: the build runs and reads only committed files (commit it or remove it)`,
      );
      // A rename or copy is followed by its source path.
      if (code[0] === "R" || code[0] === "C") i++;
    }
  }

  const flags = git(["ls-files", "-v", "-z"]);
  if (flags === null) findings.push("git ls-files failed: the checkout cannot be checked");
  else
    for (const e of flags.split("\0")) {
      const tag = e[0];
      if (e.length < 3 || tag === undefined) continue;
      if (tag === "S" || (tag >= "a" && tag <= "z"))
        findings.push(
          `${e.slice(2)}: marked assume-unchanged or skip-worktree, so git cannot see an edit to it`,
        );
    }

  return { commit, findings };
}
