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
import { PILOT_HARNESS_CLASSES } from "../../src/pilot/ledger.ts";
import { EXIT, exitCodeFor } from "../../src/pilot/live-launch.ts";
import { plumbingLaunchRefusals } from "../../src/pilot/plumbing.ts";
import { ApiKeyPathFault, HarnessFault, stopCodeOf } from "../../src/pilot/runner.ts";
import { ROOT } from "./helpers.ts";

const RUNBOOK = "docs/benchmark/pilot-runbook.md";

/** The "Preflight checklist" section, up to the next level-2 heading. */
function preflightSection(runbook: string): string {
  const start = runbook.indexOf("## Preflight checklist (before a real launch)");
  if (start < 0) throw new Error("no preflight section");
  const end = runbook.indexOf("\n## ", start + 1);
  return runbook.slice(start, end < 0 ? undefined : end);
}

/** Every inline code span and fenced code line (backtick or tilde fence) in a Markdown fragment. */
function codeSnippets(md: string): string[] {
  const out: string[] = [];
  let rest = md;
  for (const m of md.matchAll(/(`{3,}|~{3,})[^\n]*\n[\s\S]*?\1/g)) {
    const fence = m[0];
    out.push(...fence.split("\n").slice(1, -1));
    rest = rest.replace(fence, "");
  }
  for (const m of rest.replace(/\n\s*/g, " ").matchAll(/`([^`]+)`/g)) out.push(m[1] ?? "");
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** A snippet that runs something: it starts with a command word or a script path. */
const COMMAND_START =
  /^(?:(?:npx|node|pnpm|env|printenv|test|stat|ls|cat|head|tail|grep|git|sh|bash|claude|cut|wc|find|file)(?:\s|$)|\[|scripts\/|\.\/|\(|\{)/;
/**
 * A chaining operator anywhere (`&&`, `||`, `;`, a pipe, a background `&`, a command
 * substitution), a snippet wrapped in a subshell or group (`(…)`, `{ …; }`), or a shell handed a
 * command string (`bash -c "…"`, `eval`), which can run any number of commands in one call.
 */
const COMPOUND = /&|\|\||;|\||\$\(|`|^[({]|\b(?:ba|z|da|k)?sh\s+-\w*c\b|(?:^|\s)eval\s/;
/** A bare chaining operator named in prose (the "How to run" paragraph names `&&` and `;`). */
const BARE_OPERATOR = /^(?:&&|&|\|\||;|\||\$\(\))$/;
const TOKEN_FILE = /token/i;
/**
 * The deploy token file, under each name the runbook gives it, and any path under the
 * `~/.myco-` prefix (a glob such as `~/.myco-*` reaches the token file without naming it).
 */
const TOKEN_FILE_NAME = /myco-token|MYCO_TOKEN_OUT|token-file|\.myco-/;
/**
 * A listing of the environment, in any of the forms AGENTS.md names as blocked: bare `env` or
 * `printenv`, `export -p`, `set`, `declare -x`/`-p`, `typeset -x`, `compgen -e`/`-v`, and
 * `/proc/…/environ`, `ps e`/`eww`/`-E` (also by full path, such as `/usr/bin/env`), and a
 * script printing `process.env` or `os.environ`.
 */
const ENV_LISTING =
  /^(?:\S*\/)?(?:env|printenv|set)(?:\s|$)|(?:^|\s)export\s+-p\b|(?:^|\s)(?:declare|typeset)\s+-\w*[xp]\b|(?:^|\s)compgen\s+-\w*[ev]\b|\/environ\b|(?:^|\s)ps\s+(?:[^-\s]*e|-\w*E)|\bprocess\.env\b|\bos\.environ\b/;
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

/** Snippets in the preflight that list the environment (the dropped item 2 check, any form). */
function envListings(section: string): string[] {
  return codeSnippets(section).filter((s) => ENV_LISTING.test(s));
}

const flat = (s: string) => s.replace(/\s+/g, " ");

/** Sentences (split after a full stop) that pair `transport-error` with a stop, abort or halt. */
function stopClaims(md: string): string[] {
  return flat(md)
    .split(/(?<=\.)\s+(?=[A-Z`*])/)
    .map((s) => s.trim())
    .filter((s) => /transport-error/.test(s) && /\b(?:stop|abort|halt|exit)\w*/i.test(s));
}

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

  it("says what stops the run on the first fault, and it matches what `launch` does (D1)", () => {
    const text = flat(section);
    // The false claim of round 1: `launch` does not stop on its first transport-error.
    expect(text).not.toMatch(/run stops on (?:its|the) first `?transport-error/);
    // The plumbing trial stops on any first harness fault, and `launch` requires one.
    expect(text).toContain(
      "the one plumbing trial (#756), which `launch` requires before any measured trial (`--plumbing-dir`), stops on its first harness fault of any class, `transport-error` included",
    );
    expect(
      plumbingLaunchRefusals(undefined, {
        planSha256: "0".repeat(64),
        trialBase: "b",
        outDir: "o",
      }),
    ).toEqual([expect.stringContaining("--plumbing-dir")]);
    // The plumbing run's stop on a failed deploy (a transport-error) is held by
    // test/pilot/live-launch.test.ts "a harness fault is the plumbing check's answer".
    // The measured `launch`: a stop code only for auth, billing, api-key (exit 5) and usage-limit
    // (exit 7); a transport-error has none, so it re-runs in place and stops only on an identical
    // repeat. The full list is pinned by the next test (D3).
    expect(text).toContain(
      "The measured `launch` itself stops at once only on `auth`, `billing` or `api-key` (exit 5), or on `usage-limit` (exit 7); a `transport-error` re-runs the trial in place and stops the run only when the next fault is identical (exit 6, `repeat-failure`).",
    );
    expect(stopCodeOf(new HarnessFault("transport-error", "x"))).toBeNull();
    expect(text).toContain(
      "On the measured run, an abort on the first `transport-error` is the operator's watchdog (lead ruling 08:19Z on #659), not `launch`.",
    );
    // N2: with no `&&` left, the runbook says what a failing check means.
    expect(text).toContain("If a check exits non-zero, the preflight has failed: do not launch.");
  });

  it("names exactly the faults the measured `launch` stops on at once, with their exit codes (D3)", () => {
    // What the runbook claims: each code named in the "stops at once only on" clause, with the
    // exit code that follows it.
    const clause = flat(section).match(
      /The measured `launch` itself stops at once only on (.+?); a `transport-error` re-runs/,
    )?.[1];
    expect(clause).toBeDefined();
    const claimed = new Map<string, number>();
    let pending: string[] = [];
    for (const m of (clause ?? "").matchAll(/`([a-z-]+)`|\(exit (\d+)\)/g)) {
      if (m[1] !== undefined) pending.push(m[1]);
      else {
        for (const code of pending) claimed.set(code, Number(m[2]));
        pending = [];
      }
    }
    expect(pending).toEqual([]);
    // What `launch` does: every harness class the pilot records, plus the API-key path fault,
    // through `stopCodeOf` and the CLI's exit-code map.
    const actual = new Map<string, number>();
    const faults = [
      ...PILOT_HARNESS_CLASSES.map((c) => new HarnessFault(c, "x")),
      new ApiKeyPathFault("x"),
    ];
    for (const fault of faults) {
      const stopCode = stopCodeOf(fault);
      if (stopCode !== null) actual.set(stopCode, exitCodeFor({ status: "paused", stopCode }));
    }
    const sorted = (m: Map<string, number>) =>
      [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
    expect(sorted(claimed)).toEqual(sorted(actual));
    // The list itself, pinned: a code added to or dropped from the text, the code, or both is caught.
    expect(sorted(actual)).toEqual([
      ["api-key", EXIT.subscriptionStop],
      ["auth", EXIT.subscriptionStop],
      ["billing", EXIT.subscriptionStop],
      ["usage-limit", EXIT.usageLimit],
    ]);
    expect([EXIT.subscriptionStop, EXIT.usageLimit]).toEqual([5, 7]);
    for (const c of PILOT_HARNESS_CLASSES) {
      const expected = ["auth", "billing", "usage-limit"].includes(c) ? c : null;
      expect([c, stopCodeOf(new HarnessFault(c, "x"))]).toEqual([c, expected]);
    }
  });

  it("makes no other claim about what stops or aborts on a `transport-error` (N4)", () => {
    // Every sentence pairing `transport-error` with a stop, abort or halt is one of the three
    // sentences the D1 and D3 tests check against the code, so a reworded false claim beside
    // them is caught.
    const allowed = [
      "What stops on that first fault: the one plumbing trial (#756), which `launch` requires before any measured trial (`--plumbing-dir`), stops on its first harness fault of any class, `transport-error` included (a bad token file shows up as a `transport-error`).",
      "The measured `launch` itself stops at once only on `auth`, `billing` or `api-key` (exit 5), or on `usage-limit` (exit 7); a `transport-error` re-runs the trial in place and stops the run only when the next fault is identical (exit 6, `repeat-failure`).",
      "On the measured run, an abort on the first `transport-error` is the operator's watchdog (lead ruling 08:19Z on #659), not `launch`.",
    ];
    expect(stopClaims(section)).toEqual(allowed);
    expect(
      stopClaims(
        "`launch` checks the names. `launch` aborts at the first `transport-error`. It halts on a `transport-error`.",
      ),
    ).toEqual([
      "`launch` aborts at the first `transport-error`.",
      "It halts on a `transport-error`.",
    ]);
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
    expect(envListings(section)).toEqual([]);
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
    // Round 2 (verifier mutants V1, V2, V3, V6, V8): a background `&`, a tilde fence holding the
    // refused 2026-11-27 command, `export -p`, a glob under `~/.myco-`, a shell command string.
    const round2 = [
      "1. `npx vitest run test/pilot & npx tsx scripts/m2-r1-pilot.ts config`",
      "~~~sh",
      "npx tsx scripts/m2-r1-pilot.ts config && npx vitest run test/pilot && test -f ~/.myco-token",
      "~~~",
      "2. Check with `export -p`",
      "3. `ls -l ~/.myco-*`",
      '4. `bash -c "npx tsx scripts/m2-r1-pilot.ts config',
      '   npx vitest run test/pilot"`',
    ].join("\n");
    expect(compoundCommands(round2)).toEqual([
      "npx tsx scripts/m2-r1-pilot.ts config && npx vitest run test/pilot && test -f ~/.myco-token",
      "npx vitest run test/pilot & npx tsx scripts/m2-r1-pilot.ts config",
      'bash -c "npx tsx scripts/m2-r1-pilot.ts config npx vitest run test/pilot"',
    ]);
    expect(tokenFileProbes(round2)).toEqual([
      "npx tsx scripts/m2-r1-pilot.ts config && npx vitest run test/pilot && test -f ~/.myco-token",
      "ls -l ~/.myco-*",
    ]);
    expect(envListings(round2)).toEqual(["export -p"]);
    // Every environment listing AGENTS.md names, and none of the plain checks.
    const dumps = [
      "`env`",
      "`printenv -0`",
      "`set`",
      "`declare -x`",
      "`typeset -x`",
      "`compgen -e`",
      "`cat /proc/self/environ`",
      // Round 3 (verifier N4): a full-path `env`, `ps eww`, a script printing the environment.
      "`/usr/bin/env`",
      "`ps eww`",
      "`ps -E`",
      "`node -p process.env`",
      "`python3 -c 'import os; print(os.environ)'`",
    ].join(" ");
    expect(envListings(dumps)).toEqual([
      "env",
      "printenv -0",
      "set",
      "declare -x",
      "typeset -x",
      "compgen -e",
      "cat /proc/self/environ",
      "/usr/bin/env",
      "ps eww",
      "ps -E",
      "node -p process.env",
      "python3 -c 'import os; print(os.environ)'",
    ]);
    // A process listing that prints no environment passes.
    expect(envListings("`ps -o pid,ppid,etime,command -p 123` `ps aux`")).toEqual([]);
    // Plain single commands, bare names and bare operators pass, including names that merely
    // contain "token" or start like a listed command word.
    const good =
      "`npx tsx scripts/m2-r1-pilot.ts config` `--token-file PATH` `&&` `;` `~/.myco-token` " +
      "`MYCO_TOKEN_OUT` `ANTHROPIC_AUTH_TOKEN` `MYCO_AGENT_TOKEN` `testing-notes.md`";
    expect(compoundCommands(good)).toEqual([]);
    expect(tokenFileProbes(good)).toEqual([]);
    expect(envListings(good)).toEqual([]);
    expect(envListings("`settings.json` `environment` `MYCO_GUEST_WHEELS` `&`")).toEqual([]);
    expect(compoundCommands("`&`")).toEqual([]);
  });
});
