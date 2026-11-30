/**
 * #659: the pilot runbook's preflight follows the lead's ruling on the R1 pilot preflight
 * refusal. Each check is its own plain command (a harness permission layer refused the
 * compound preflight as a whole), the operator's separate names-only credential check is
 * dropped (`launch` re-checks the names, the VM lock and the concurrency), and there is no
 * token-file probe in any form (trial 1 is the check).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT } from "./helpers.ts";

const RUNBOOK = "docs/benchmark/pilot-runbook.md";

/** The "Preflight checklist" section, up to the next level-2 heading. */
function preflightSection(runbook: string): string {
  const start = runbook.indexOf("## Preflight checklist (before a real launch)");
  if (start < 0) throw new Error("no preflight section");
  const end = runbook.indexOf("\n## ", start + 1);
  return runbook.slice(start, end < 0 ? undefined : end);
}

/** Every inline code span and fenced code line in a Markdown fragment. */
function codeSnippets(md: string): string[] {
  const out: string[] = [];
  let rest = md;
  for (const fence of md.match(/```[^\n]*\n[\s\S]*?```/g) ?? []) {
    out.push(...fence.split("\n").slice(1, -1));
    rest = rest.replace(fence, "");
  }
  for (const m of rest.replace(/\n\s*/g, " ").matchAll(/`([^`]+)`/g)) out.push(m[1] ?? "");
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** A snippet that runs something: it starts with a command word or a script path. */
const COMMAND_START =
  /^(?:(?:npx|node|pnpm|env|printenv|test|stat|ls|cat|head|tail|grep|git|sh|bash|claude|cut|wc|find|file)(?:\s|$)|\[|scripts\/|\.\/|\(|\{)/;
/** A chaining operator anywhere, or a snippet wrapped in a subshell or group (`(…)`, `{ …; }`). */
const COMPOUND = /&&|\|\||;|\||\$\(|`|^[({]/;
/** A bare chaining operator named in prose (the "How to run" paragraph names `&&` and `;`). */
const BARE_OPERATOR = /^(?:&&|\|\||;|\||\$\(\))$/;
const TOKEN_FILE = /token/i;
/** The deploy token file, under each name the runbook gives it. */
const TOKEN_FILE_NAME = /myco-token|MYCO_TOKEN_OUT|token-file/;
/** The only shapes in which the preflight may name the token file: the bare names. */
const TOKEN_FILE_BARE = new Set(["--token-file PATH", "MYCO_TOKEN_OUT", "~/.myco-token"]);

/**
 * Snippets in the preflight that chain more than one command. Any snippet holding a chaining
 * operator counts, whatever its first word, so a command the list above does not know is caught
 * too; only a bare operator named in prose passes.
 */
function compoundCommands(section: string): string[] {
  return codeSnippets(section).filter((s) => COMPOUND.test(s) && !BARE_OPERATOR.test(s));
}

/**
 * Snippets in the preflight that run something on a token file (a probe, in any form): any
 * snippet naming the token file other than as one of its bare names, whatever command does it,
 * and any command snippet mentioning a token at all.
 */
function tokenFileProbes(section: string): string[] {
  return codeSnippets(section).filter(
    (s) =>
      (TOKEN_FILE_NAME.test(s) && !TOKEN_FILE_BARE.has(s)) ||
      (COMMAND_START.test(s) && TOKEN_FILE.test(s)),
  );
}

const flat = (s: string) => s.replace(/\s+/g, " ");

describe("#659: the pilot runbook's preflight", () => {
  const section = preflightSection(readFileSync(join(ROOT, RUNBOOK), "utf8"));

  it("tells the operator to run each check as its own plain command, never one compound command", () => {
    const text = flat(section);
    expect(text).toContain("**How to run the preflight (#659).**");
    expect(text).toContain(
      "Run each preflight command as its own plain command, one command per call.",
    );
    expect(text).toContain("Never chain the checks into one compound command");
    expect(text).toContain(
      "If a tool or the harness refuses a preflight command, stop and report the refusal verbatim.",
    );
    expect(text).toContain("Never reword, split or encode the command to get past it.");
  });

  it("lists no compound command anywhere in the preflight", () => {
    expect(compoundCommands(section)).toEqual([]);
  });

  it("has no token-file probe, and says so", () => {
    const text = flat(section);
    expect(text).toContain("The preflight has **no token-file probe**.");
    expect(text).toContain("trial 1 is the check");
    expect(tokenFileProbes(section)).toEqual([]);
  });

  it("drops the operator's names-only environment check: `launch` re-checks names, lock and concurrency", () => {
    const text = flat(section);
    expect(text).toContain(
      "**Nothing to run for this item:** `launch` checks variable **names only**",
    );
    expect(text).toContain(
      "because `launch` re-checks the credential names, the VM lock (item 8) and the concurrency (item 9) itself.",
    );
    // The dropped check: no environment listing of any kind is left in the preflight.
    for (const s of codeSnippets(section)) expect(s, s).not.toMatch(/^(?:env|printenv)\b/);
    expect(section).not.toContain("env | cut");
  });

  it("the guards themselves catch a compound command and a token-file probe", () => {
    // Known-bad fragments, in the shapes the refused 2026-11-27 preflight had.
    const bad = [
      "1. `npx tsx scripts/m2-r1-pilot.ts config && npx vitest run test/pilot`",
      "2. `env | cut -d= -f1 | grep -E '^ANTHROPIC'`",
      "3. `test -f ~/.myco-token`",
      "```sh\nnpx tsx scripts/m2-r1-pilot.ts config; npx vitest run test/pilot\n```",
      '4. `ls -l "$MYCO_TOKEN_OUT"`',
    ].join("\n");
    expect(compoundCommands(bad)).toEqual([
      "npx tsx scripts/m2-r1-pilot.ts config; npx vitest run test/pilot",
      "npx tsx scripts/m2-r1-pilot.ts config && npx vitest run test/pilot",
      "env | cut -d= -f1 | grep -E '^ANTHROPIC'",
    ]);
    expect(tokenFileProbes(bad)).toEqual(["test -f ~/.myco-token", 'ls -l "$MYCO_TOKEN_OUT"']);
    // Commands whose first word the command list does not know are caught too.
    const unlisted = [
      "1. `du -b ~/.myco-token`",
      '2. `readlink -f "$MYCO_TOKEN_OUT"`',
      "3. `tsx scripts/m2-r1-pilot.ts config; vitest run test/pilot`",
      "4. `python3 scripts/check.py || true`",
      "5. `(npx vitest run test/pilot)`",
    ].join("\n");
    expect(compoundCommands(unlisted)).toEqual([
      "tsx scripts/m2-r1-pilot.ts config; vitest run test/pilot",
      "python3 scripts/check.py || true",
      "(npx vitest run test/pilot)",
    ]);
    expect(tokenFileProbes(unlisted)).toEqual([
      "du -b ~/.myco-token",
      'readlink -f "$MYCO_TOKEN_OUT"',
    ]);
    // Plain single commands, bare names and bare operators pass, including names that merely
    // contain "token" or start like a listed command word.
    const good =
      "`npx tsx scripts/m2-r1-pilot.ts config` `--token-file PATH` `&&` `;` `~/.myco-token` " +
      "`MYCO_TOKEN_OUT` `ANTHROPIC_AUTH_TOKEN` `MYCO_AGENT_TOKEN` `testing-notes.md`";
    expect(compoundCommands(good)).toEqual([]);
    expect(tokenFileProbes(good)).toEqual([]);
  });
});
