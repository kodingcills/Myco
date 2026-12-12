/**
 * Content-identity and test-only merge check.
 *
 *   tsx scripts/content-identity-check.ts <verified-sha> <merge-sha> [--base <ref>]
 *
 * docs/coordination/CONTRIBUTING-agents.md, "Content-identity merge rule": a PR whose head
 * moved after a verifier PASS (an `update-branch`, say) may merge on that PASS only when
 * no non-docs path differs between the verified head and the merge head, or when the
 * difference is provably test-only. This script computes both and prints the proof the
 * PR body must record. It is a tool for the coordinator, not a CI gate: nothing runs it
 * for you, and it does not check that CI is green on the merge head (rule item 3).
 *
 * Paths compared: every path changed in `<base>...<merge>` or in `<base>...<verified>`
 * (renames split into delete plus add). The second set is stricter than the prose, which
 * names only the first: a change the verified head made and the merge head dropped is a
 * production difference too.
 *
 * Content identity holds when every differing path is under `docs/coordination/` or
 * `docs/backlog/`. Otherwise the test-only extension holds when every other differing
 * path is a Rust file present at both heads where
 *   - the difference has zero deletions and is not a mode or type change only;
 *   - the file has a `#[cfg(test)]` line followed by an inline `mod <name> {` that runs to
 *     the end of the file (after it, every line is blank, indented, a comment, or the one
 *     closing `}`, which is the last non-blank line), at both heads;
 *   - every line above that `#[cfg(test)]` line is byte-identical at both heads.
 * Anything else (a TypeScript test file included: the prose names Rust test modules only)
 * needs a fresh PASS.
 *
 * Exit 0 when content identity or the test-only extension holds, 1 when a fresh PASS is
 * required, 2 on a usage error, a ref that is not a commit, an empty path set, or a git
 * failure.
 */
import { execFileSync } from "node:child_process";

const DOCS_ONLY = ["docs/coordination/", "docs/backlog/"];

class UsageError extends Error {}

function git(args: string[]): string {
  try {
    return execFileSync("git", ["--literal-pathspecs", ...args], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? "";
    throw new UsageError(`git ${args.join(" ")} failed: ${stderr.trim() || String(error)}`);
  }
}

function commit(ref: string): string {
  if (ref.startsWith("-")) throw new UsageError(`not a commit: ${ref}`);
  try {
    return git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]).trim();
  } catch {
    throw new UsageError(`not a commit: ${ref}`);
  }
}

function changedPaths(base: string, head: string): string[] {
  return git(["diff", "--name-only", "--no-renames", "-z", `${base}...${head}`])
    .split("\0")
    .filter((p) => p !== "");
}

interface Stat {
  path: string;
  added: number | null; // null: binary
  deleted: number | null;
}

function numstat(verified: string, merge: string, paths: string[]): Stat[] {
  const out = git(["diff", "--numstat", "--no-renames", "-z", verified, merge, "--", ...paths]);
  const stats: Stat[] = [];
  for (const record of out.split("\0")) {
    if (record === "") continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(record);
    if (!m) throw new UsageError(`unreadable numstat record: ${JSON.stringify(record)}`);
    stats.push({
      added: m[1] === "-" ? null : Number(m[1]),
      deleted: m[2] === "-" ? null : Number(m[2]),
      path: m[3] as string,
    });
  }
  return stats;
}

function show(rev: string, path: string): string | null {
  try {
    return execFileSync("git", ["show", `${rev}:${path}`], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/** The 1-based line of the `#[cfg(test)]` that opens a test module running to end of file. */
function trailingTestModule(text: string): { cfgLine: number; modLine: number } | string {
  const lines = text.split("\n");
  const cfg = lines.findIndex((l) => /^#\[cfg\(test\)\]\s*$/.test(l));
  if (cfg === -1) return "no top-level `#[cfg(test)]` line";
  let mod = cfg + 1;
  while (mod < lines.length && /^\s*(\/\/.*|#\[.*\])?\s*$/.test(lines[mod] as string)) mod++;
  if (
    !/^(pub(\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*\{\s*(\/\/.*)?$/.test(lines[mod] ?? "")
  )
    return "`#[cfg(test)]` is not followed by an inline `mod <name> {`";
  let last = lines.length - 1;
  while (last > mod && (lines[last] as string).trim() === "") last--;
  if (lines[last] !== "}") return "the test module does not end the file with a closing `}`";
  for (let i = mod + 1; i < last; i++) {
    const line = lines[i] as string;
    if (line.trim() === "" || /^\s/.test(line) || /^\s*\/\//.test(line)) continue;
    return `line ${i + 1} is at column 0 inside or after the test module: it may be production code`;
  }
  return { cfgLine: cfg + 1, modLine: mod + 1 };
}

function hunkHeaders(verified: string, merge: string, path: string): string[] {
  return git(["diff", "-U0", "--no-renames", verified, merge, "--", path])
    .split("\n")
    .filter((l) => l.startsWith("@@"));
}

function testOnlyProof(verified: string, merge: string, s: Stat): string[] | string {
  if (!s.path.endsWith(".rs"))
    return "not a Rust file (the extension covers Rust test modules only)";
  if (s.added === null || s.deleted === null) return "binary difference";
  if (s.deleted !== 0) return `${s.deleted} deletions (the extension needs zero)`;
  if (s.added === 0) return "mode or type change only";
  const before = show(verified, s.path);
  const after = show(merge, s.path);
  if (before === null || after === null) return "absent at one head (added or removed file)";
  const modBefore = trailingTestModule(before);
  const modAfter = trailingTestModule(after);
  if (typeof modBefore === "string") return `verified head: ${modBefore}`;
  if (typeof modAfter === "string") return `merge head: ${modAfter}`;
  const above = (text: string, line: number) =>
    text
      .split("\n")
      .slice(0, line - 1)
      .join("\n");
  if (
    modBefore.cfgLine !== modAfter.cfgLine ||
    above(before, modBefore.cfgLine) !== above(after, modAfter.cfgLine)
  )
    return "a line above `#[cfg(test)]` differs: production code changed";
  const hunks = hunkHeaders(verified, merge, s.path);
  for (const h of hunks) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(h);
    if (!m || Number(m[1]) <= modAfter.modLine) return `hunk outside the test module: ${h}`;
  }
  return [
    `  ${s.path}: +${s.added}/-0`,
    `    #[cfg(test)] at line ${modAfter.cfgLine}, test module starts at line ${modAfter.modLine}`,
    `    lines 1-${modAfter.cfgLine - 1} identical at both heads`,
    ...hunks.map((h) => `    ${h}`),
  ];
}

function main(argv: string[]): number {
  const positional: string[] = [];
  let base = "origin/main";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--base") {
      const v = argv[++i];
      if (v === undefined || v === "") throw new UsageError("--base needs a ref");
      base = v;
    } else if (a.startsWith("-")) throw new UsageError(`unknown option: ${a}`);
    else positional.push(a);
  }
  if (positional.length !== 2)
    throw new UsageError(
      "usage: content-identity-check.ts <verified-sha> <merge-sha> [--base <ref>]",
    );
  const verified = commit(positional[0] as string);
  const merge = commit(positional[1] as string);
  const baseSha = commit(base);
  const paths = [
    ...new Set([...changedPaths(baseSha, merge), ...changedPaths(baseSha, verified)]),
  ].sort();
  if (paths.length === 0)
    throw new UsageError(
      `no paths changed in ${base}...<merge> or ${base}...<verified>: nothing to compare`,
    );

  const stats = numstat(verified, merge, paths);
  const docs = stats.filter((s) => DOCS_ONLY.some((d) => s.path.startsWith(d)));
  const other = stats.filter((s) => !docs.includes(s));
  const out: string[] = [
    `verified ${verified}`,
    `merge    ${merge}`,
    `base     ${base} (${baseSha})`,
    `paths compared: ${paths.length} (changed in ${base}...merge or ${base}...verified)`,
    `command: git diff --numstat ${verified} ${merge} -- <those paths>`,
    `differing paths: ${stats.length} (docs-only ${docs.length}, other ${other.length})`,
    ...docs.map((s) => `  docs-only ${s.path} +${s.added ?? "-"}/-${s.deleted ?? "-"}`),
  ];
  if (other.length === 0) {
    out.push(
      "CONTENT IDENTITY HOLDS: no non-docs path differs. CI must still be green on the merge head.",
    );
    print(out);
    return 0;
  }
  const failures: string[] = [];
  const proofs: string[] = [];
  for (const s of other) {
    const proof = testOnlyProof(verified, merge, s);
    if (typeof proof === "string") failures.push(`  ${s.path}: ${proof}`);
    else proofs.push(...proof);
  }
  if (failures.length === 0) {
    out.push(
      "TEST-ONLY EXTENSION HOLDS: every non-docs difference is an addition inside a trailing Rust test module.",
    );
    out.push(...proofs);
    out.push("CI must still be green on the merge head.");
    print(out);
    return 0;
  }
  out.push("FRESH PASS REQUIRED:");
  out.push(...failures);
  print(out);
  return 1;
}

function print(lines: string[]): void {
  process.stdout.write(`${lines.join("\n")}\n`);
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  // Any failure, expected or not, is exit 2: never 0 (holds) and never 1 (a verdict).
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`content-identity-check: ${message}\n`);
  process.exitCode = 2;
}
