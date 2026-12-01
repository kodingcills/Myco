/**
 * Track E: the live headless Claude Code transport, with an injected FAKE spawn. No `claude`
 * process runs: the fake checks the argv and environment it is handed and replays canned
 * `--output-format json` output. Covers the MCP config write, the allowlisted environment,
 * claim and usage parsing, and the harness-fault classification (rate limit, transport
 * error, spawn failure, timeout).
 */
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { loopEndCause } from "../../src/baseline/hcu-shell/loop-policy.ts";
import { registerTask } from "../../src/benchmark/gated-rows.ts";
import { scriptedDocument } from "../../src/benchmark/r1-dryrun.ts";
import { mcpConfigJson } from "../../src/integrity/launch.ts";
import { LOOKALIKE_LETTERS } from "../../src/pilot/claude-cli.ts";
import {
  AUTH_TEXT,
  BILLING_TEXT,
  CLEAN_RESULT_AUTH_TEXT,
  CLEAN_RESULT_BILLING_TEXT,
  classOfStatus,
  classOfText,
  claudeDriver,
  interpretResult,
  parseClaim,
  RATE_LIMIT_TEXT,
  readActuatorStateFile,
  type SpawnFn,
  transcriptToolCalls,
  USAGE_LIMIT_TEXT,
  vocabularyForms,
} from "../../src/pilot/claude-transport.ts";
import {
  ACTUATOR_GRANTS,
  CHILD_ENV_ALLOWLIST,
  configSha256,
  GATE_GRANT,
} from "../../src/pilot/config.ts";
import { virtualClock } from "../../src/pilot/dry-run.ts";
import {
  ACTION_BUDGET,
  ACTUATOR_STATE_FILE,
  ACTUATOR_STATE_SCHEMA,
  parseActuatorState,
} from "../../src/pilot/hcu-actuator.ts";
import { trialLaunchPlan } from "../../src/pilot/launch.ts";
import { loadLedger, PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import { HarnessFault, type PilotDriver, runPilot } from "../../src/pilot/runner.ts";
import {
  actuatorRecord,
  CLEAN_RESULT_FAULT_PHRASES,
  CLEAN_RESULT_TASK_DATA,
  CONFUSABLE_BROAD_FAULTS,
  CONFUSABLE_CLAIM_LINES,
  CONFUSABLE_FAULT_PHRASES,
  config,
  editedFaultSamples,
  FAULT_WORDING,
  FOLDED_CLAIM_LINES,
  FOLDED_TASK_TEXT,
  FOLDED_USAGE_PHRASES,
  fakeActuatorState,
  fieldSplitSamples,
  fullwidth,
  MAIN_STOPS_THE_FOLD_LOST,
  mainClassOfClaimlessCleanResult,
  mainClassOfResultRun,
  mainClassOfText,
  NBSP,
  NON_CLAIM_LINES,
  OTHER_SCRIPT_PROSE,
  PHRASE_FOR_LETTER,
  PUBLISHED,
  type ResultRun,
  ROOT,
  RUSSIAN_LIMIT_PROSE,
  SOURCES,
  STOP_CLASSES,
  spaced,
  THIN_SPACE,
  tmp,
  UNICODE_SPACES,
  UNMAPPED_STRUCTURED,
  USAGE_LIMIT_PHRASES,
  verboseOutput,
  ZWSP,
} from "./helpers.ts";

interface Call {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
}

/**
 * Like the real CLI under `--verbose` (#742 round 3, in the plan's argv): a single result
 * object is printed as the session's message list ending in it. Anything else (an array
 * already, or not JSON) is printed as given, as are runs without `--verbose`.
 */
function asVerbose(stdout: string, args: readonly string[]): string {
  if (!args.includes("--verbose")) return stdout;
  try {
    const parsed = JSON.parse(stdout);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
      return verboseOutput(stdout);
  } catch {
    // not JSON: printed as given
  }
  return stdout;
}

/**
 * A fake child process that prints `stdout` and exits `code`, or hangs until killed. With
 * `ignoreTerm` it ignores SIGTERM and only a SIGKILL ends it. `signals` records every kill.
 */
function fakeSpawn(
  stdout: string,
  code: number | null = 0,
  hang = false,
  ignoreTerm = false,
  actuator: Parameters<typeof fakeActuatorState>[1] | null = {},
  emulateVerbose = true,
) {
  const calls: Call[] = [];
  const signals: string[] = [];
  const spawn: SpawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    if (actuator !== null) fakeActuatorState(args, actuator);
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(child, {
      stdout: out,
      stderr: err,
      kill: (signal: string = "SIGTERM") => {
        signals.push(signal);
        if (!(ignoreTerm && signal === "SIGTERM")) setImmediate(() => child.emit("close", null));
        return true;
      },
    });
    if (!hang)
      setImmediate(() => {
        out.write(emulateVerbose ? asVerbose(stdout, args) : stdout);
        out.end();
        err.end();
        setImmediate(() => child.emit("close", code));
      });
    return child;
  };
  return { spawn, calls, signals };
}

const result = (text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 20,
    },
    ...extra,
  });

function setup(
  stdout: string,
  code: number | null = 0,
  hang = false,
  ignoreTerm = false,
  actuator: Parameters<typeof fakeActuatorState>[1] | null = {},
) {
  const task = PUBLISHED.find((t) => t.taskId === "fc-v1-001");
  if (task === undefined) throw new Error("fixture");
  const trialDir = tmp();
  const ids = { runId: "r1p-fc-v1-001-a1", trialKey: "r1p-fc-v1-001-a1" };
  const plan = trialLaunchPlan(config(), task, ids, trialDir, ROOT);
  const fake = fakeSpawn(stdout, code, hang, ignoreTerm, actuator);
  const controller = new AbortController();
  const driver = claudeDriver({
    spawn: fake.spawn,
    command: "claude",
    env: { PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "synthetic", SOMETHING: "else" },
    envAllowlist: CHILD_ENV_ALLOWLIST,
    capture: async () => ({ "persisted/doc.csv": new Uint8Array() }),
    killGraceMs: 5,
  });
  const transport = driver.transport({ task, ...ids, trialDir, signal: controller.signal });
  return { plan, fake, transport, trialDir, controller };
}

describe("headless Claude Code transport (fake spawn)", () => {
  it("writes the MCP config, spawns exactly the audited argv with allowlisted env names only", async () => {
    const { plan, fake, transport, trialDir } = setup(result("Edited the cell.\nDONE"));
    await transport.runAgent(plan, null);
    expect(readFileSync(plan.mcpConfigPath, "utf8")).toBe(mcpConfigJson(plan));
    // #732: the written MCP config and the spawned argv carry the actuator AND the gate.
    const written = JSON.parse(readFileSync(plan.mcpConfigPath, "utf8")).mcpServers;
    expect(Object.keys(written).sort()).toEqual(["myco-gate", "myco-hcu"]);
    for (const grant of [...ACTUATOR_GRANTS, GATE_GRANT])
      expect(fake.calls[0]?.args).toContain(grant);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.command).toBe("claude");
    expect(fake.calls[0]?.args).toEqual(plan.argv);
    expect(Object.keys(fake.calls[0]?.options.env ?? {}).sort()).toEqual(["HOME", "PATH"]);
    expect(fake.calls[0]?.options.cwd).toBe(trialDir);
    expect(transport.report()).toEqual({
      claim: "done",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 100,
        cacheCreationInputTokens: 20,
      },
      // #742 round 2, B1: the actuator's state record, read from the plan's state file.
      actuator: {
        schema: ACTUATOR_STATE_SCHEMA,
        budget: ACTION_BUDGET,
        spent: 0,
        screenshots: 0,
        ended: false,
        endCode: null,
        calls: 0,
        sentAt: [],
        endedAt: null,
      },
      // #742 round 3: the agent's tool calls, from the --verbose transcript (none here).
      toolCalls: [],
    });
    expect(readFileSync(join(trialDir, "transcript.json"), "utf8")).toContain('"type":"result"');
  });

  it("reads the claim from the last line only", () => {
    expect(parseClaim("did it\nDONE")).toBe("done");
    expect(parseClaim("could not\nNOT DONE\n")).toBe("not-done");
    expect(parseClaim("DONE\nmaybe")).toBe("no-claim");
    expect(parseClaim("done")).toBe("no-claim");
  });

  it("#611: folds Unicode spaces, tabs and format characters in the claim line; non-claims stay no-claim", () => {
    for (const [name, line, claim] of FOLDED_CLAIM_LINES) {
      expect([name, parseClaim(`Edited.\n${line}`)]).toEqual([name, claim]);
      expect([name, parseClaim(`Edited.\n${line}\n`)]).toEqual([name, claim]);
      // Still the last line only.
      expect([name, parseClaim(`${line}\nmore`)]).toEqual([name, "no-claim"]);
    }
    for (const line of NON_CLAIM_LINES)
      expect([line, parseClaim(`Edited.\n${line}`)]).toEqual([line, "no-claim"]);
  });

  // Verifier round 1, D2: every probe from the verdict, and the "uncertain is a harness fault" rule.
  const faultOf = (fn: () => unknown) => {
    try {
      fn();
      return "none";
    } catch (e) {
      return e instanceof HarnessFault ? e.harnessClass : "other";
    }
  };

  it("classifies each limit and login message from the round-1 verdict as a harness fault on a run that did not complete normally", () => {
    const probes: [string, string][] = [
      ["Claude AI usage limit reached|1700000000", "usage-limit"],
      ["Sonnet limit reached · resets 3pm", "usage-limit"],
      ["5-hour limit reached ∙ resets 3pm", "usage-limit"],
      ["Weekly limit reached ∙ resets Mon", "usage-limit"],
      ["Invalid API key · Please run /login", "auth"],
    ];
    for (const [text, cls] of probes) {
      expect(faultOf(() => interpretResult(result(text, { is_error: true }), "", 1))).toBe(cls);
      // An unflagged result from a process that exited non-zero did not complete normally.
      expect(faultOf(() => interpretResult(result(text), "", 1))).toBe(cls);
      // And as bare stderr with no JSON result at all.
      expect(faultOf(() => interpretResult("", text, 1))).toBe(cls);
      // A CLEAN, completed result WITH a claim line is the agent's outcome even with this
      // text; without one, quota wording is usage-limit (round 3, R2-D3b) and the exact CLI
      // login wording is auth (#607 round 3, L1).
      expect(interpretResult(result(`${text}\nNOT DONE`), "", 0).claim).toBe("not-done");
      expect(faultOf(() => interpretResult(result(text), "", 0))).toBe(cls);
    }
  });

  // Verifier round 2, D4: the text fallback never applies to a clean, completed run. Each
  // probe from the verdict, plus fixture-shaped text (fc-v1 holds qty 401, 403 and 429).
  it("a clean completed run with no claim is the agent's outcome unless it names the usage quota (round 2, D4; round 3, R2-D3b)", () => {
    const probes = [
      "I updated the billing totals in column C.",
      "Fixed the quota column. Done.",
      "The cell was locked (forbidden). I stopped.",
      "I set the credential column to blank.",
      "I looked at EMP-0055: its qty is 429. I could not save the file.",
      "Row EMP-0127 has qty 401; I left it unchanged.",
      "EMP-0090 qty 403 is now 430.",
      // #607 round 3, L1: the broad words alone ("API key", "login", "OAuth", "credit") stay
      // the agent's; only the exact CLI phrases stop (next test).
      "I renamed the API key column and the OAuth login field; credit was unchanged.",
    ];
    for (const text of probes) {
      expect([text, faultOf(() => interpretResult(result(text), "", 0))]).toEqual([text, "none"]);
      expect([text, interpretResult(result(text), "", 0).claim]).toEqual([text, "no-claim"]);
    }
    // Usage-quota wording with no claim line fails closed to usage-limit (stop, nothing
    // counted), even when it might be the agent's prose: the coordinator's narrow fix.
    const quotaish = [
      "Done — the weekly limit column is fixed.",
      "The pay period resets on Mon 3 March.",
      "Set the API key column header and the OAuth flag; usage limit noted in B4.",
      "Claude AI usage limit reached|1700000000",
    ];
    for (const text of quotaish) {
      expect([text, faultOf(() => interpretResult(result(text), "", 0))]).toEqual([
        text,
        "usage-limit",
      ]);
      // With a claim line it is never reclassified.
      for (const [line, claim] of [
        ["DONE", "done"],
        ["NOT DONE", "not-done"],
      ] as const)
        expect([text, interpretResult(result(`${text}\n${line}`), "", 0).claim]).toEqual([
          text,
          claim,
        ]);
    }
    // The fallback still fires when the same run did NOT complete normally.
    expect(faultOf(() => interpretResult(result(probes[4] as string), "", 1))).toBe("rate-limit");
    expect(faultOf(() => interpretResult(result(probes[5] as string), "", 1))).toBe("auth");
  });

  // Verifier round 2, V-B and V-C: auth outranks rate-limit in the structured class, and
  // HTTP 403 is auth (both pause, which is the safe direction for a lost or refused login).
  it("structured auth outranks rate-limit, and 403 is auth (round 2, V-B, V-C)", () => {
    expect(classOfStatus(403)).toBe("auth");
    expect(classOfStatus(401)).toBe("auth");
    expect(classOfStatus(429)).toBe("rate-limit");
    expect(classOfStatus(500)).toBe("error-result");
    const both = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      JSON.stringify([
        { type: "assistant", message: { content: [] }, ...a },
        { type: "assistant", message: { content: [] }, ...b },
        JSON.parse(result("API Error", { is_error: true })),
      ]);
    expect(
      faultOf(() =>
        interpretResult(both({ error: "rate_limit" }, { api_error_status: 403 }), "", 1),
      ),
    ).toBe("auth");
    expect(
      faultOf(() =>
        interpretResult(both({ api_error_status: 429 }, { error: "authentication_failed" }), "", 1),
      ),
    ).toBe("auth");
    expect(faultOf(() => interpretResult(both({ api_error_status: 403 }, {}), "", 1))).toBe("auth");
  });

  it("classifies from structured fields first: the error class and the API status", () => {
    const verbose = (assistant: Record<string, unknown>, res: Record<string, unknown> = {}) =>
      JSON.stringify([
        { type: "system", subtype: "init" },
        { type: "assistant", message: { content: [] }, ...assistant },
        JSON.parse(result("API Error", { is_error: true, ...res })),
      ]);
    expect(faultOf(() => interpretResult(verbose({ error: "rate_limit" }), "", 1))).toBe(
      "rate-limit",
    );
    expect(faultOf(() => interpretResult(verbose({ error: "overloaded" }), "", 1))).toBe(
      "rate-limit",
    );
    // TIF-274 live driver: a billing error stops the run (fail closed), it is not a rate limit.
    expect(faultOf(() => interpretResult(verbose({ error: "billing_error" }), "", 1))).toBe(
      "billing",
    );
    expect(faultOf(() => interpretResult(verbose({ api_error_status: 402 }), "", 1))).toBe(
      "billing",
    );
    expect(faultOf(() => interpretResult(verbose({ error: "authentication_failed" }), "", 1))).toBe(
      "auth",
    );
    expect(faultOf(() => interpretResult(verbose({ api_error_status: 429 }), "", 1))).toBe(
      "rate-limit",
    );
    expect(faultOf(() => interpretResult(verbose({ api_error_status: 529 }), "", 1))).toBe(
      "rate-limit",
    );
    expect(faultOf(() => interpretResult(verbose({ api_error_status: 401 }), "", 1))).toBe("auth");
    expect(faultOf(() => interpretResult(verbose({ api_error_status: 500 }), "", 1))).toBe(
      "error-result",
    );
    // An unknown future error class is an unclassified harness fault, never an agent outcome.
    expect(faultOf(() => interpretResult(verbose({ error: "something_new" }), "", 1))).toBe(
      "error-result",
    );
    // A structured class wins over the text: the result text names no limit at all.
    const quiet = JSON.stringify([
      { type: "assistant", error: "rate_limit", message: { content: [] } },
      JSON.parse(result("Something went wrong.\nDONE")),
    ]);
    expect(faultOf(() => interpretResult(quiet, "", 0))).toBe("rate-limit");
  });

  it("an error the classifier cannot name is a harness fault (re-run in place), never an agent outcome", () => {
    expect(
      faultOf(() =>
        interpretResult(
          result("I gave up.", { is_error: true, subtype: "error_during_execution" }),
          "",
          1,
        ),
      ),
    ).toBe("error-result");
    expect(
      faultOf(() => interpretResult(result("x\nDONE", { subtype: "error_max_turns" }), "", 0)),
    ).toBe("error-result");
    expect(faultOf(() => interpretResult(result("x\nDONE", { is_error: true }), "", 0))).toBe(
      "error-result",
    );
    // A clean-looking result from a process that exited non-zero (or was killed).
    expect(faultOf(() => interpretResult(result("x\nDONE"), "", 1))).toBe("error-result");
    expect(faultOf(() => interpretResult(result("x\nDONE"), "", null))).toBe("error-result");
    // No is_error field at all is not a clean result.
    const noFlag = JSON.stringify({ type: "result", subtype: "success", result: "x\nDONE" });
    expect(faultOf(() => interpretResult(noFlag, "", 0))).toBe("error-result");
    // The structured errors[] list is read for the class.
    expect(
      faultOf(() =>
        interpretResult(
          result("", {
            is_error: true,
            subtype: "error_during_execution",
            errors: ["429 Too Many Requests"],
          }),
          "",
          1,
        ),
      ),
    ).toBe("rate-limit");
  });

  it("only a clean result is the agent's outcome; a claim is never overridden by the text", () => {
    expect(interpretResult(result("Hit the sheet's rate limit cell.\nDONE"), "", 0).claim).toBe(
      "done",
    );
    expect(interpretResult(result("Could not.\nNOT DONE"), "", 0).claim).toBe("not-done");
    expect(interpretResult(result("I edited the cell."), "", 0).claim).toBe("no-claim");
  });

  it("pins the text-fallback vocabulary", () => {
    // Transient limits only (lead ruling, round 2, D3): these back off.
    for (const t of [
      "API Error: 429 rate_limit_error",
      "API Error: 529 overloaded_error",
      "Too many requests",
      "Rate limit exceeded",
      "rate_limit reached, retry later",
      "Overloaded",
    ])
      expect([t, classOfText(t)]).toEqual([t, "rate-limit"]);
    // The subscription's usage quota: stops at once with its own code (D3).
    for (const t of USAGE_LIMIT_PHRASES) expect([t, classOfText(t)]).toEqual([t, "usage-limit"]);
    // TIF-274 live driver: credit, billing and quota wording stops the run (fail closed).
    for (const t of [
      "You're out of extra usage",
      "Credit balance is too low",
      "quota exceeded",
      "API Error: 402 Payment Required",
      "Your credits are exhausted",
      "Insufficient credit to continue",
      "billing_error: your plan is suspended for billing",
    ])
      expect([t, classOfText(t)]).toEqual([t, "billing"]);
    for (const t of [
      "Invalid API key · Please run /login",
      "OAuth token has expired. Please obtain a new token or refresh your existing token.",
      "Not logged in",
      "API Error: 401 authentication_error",
      "403 Forbidden",
    ])
      expect([t, classOfText(t)]).toEqual([t, "auth"]);
    for (const t of ["I edited cell B2 to 42.", "The document is saved.", "Opened the sheet."])
      expect([t, classOfText(t)]).toEqual([t, null]);
  });

  // Lead ruling, PR #598 round 2, D3: the subscription's quota stops; only transient limits back off.
  it("every quota phrasing is usage-limit on each failed-run path; a structured limit is refined by it", () => {
    for (const t of USAGE_LIMIT_PHRASES) {
      expect([t, faultOf(() => interpretResult(result(t, { is_error: true }), "", 1))]).toEqual([
        t,
        "usage-limit",
      ]);
      expect([t, faultOf(() => interpretResult("", t, 1))]).toEqual([t, "usage-limit"]);
      // Claude Code reports the quota through the structured rate_limit class / HTTP 429 too.
      for (const s of [{ error: "rate_limit" }, { api_error_status: 429 }]) {
        const v = JSON.stringify([
          { type: "assistant", message: { content: [] }, ...s },
          JSON.parse(result(t, { is_error: true })),
        ]);
        expect([t, s, faultOf(() => interpretResult(v, "", 1))]).toEqual([t, s, "usage-limit"]);
        expect([t, s, faultOf(() => interpretResult(JSON.stringify(s), t, 1))]).toEqual([
          t,
          s,
          "usage-limit",
        ]);
      }
      // Plain (non-JSON) stdout, exit 1 and exit 0 (round 3, R2-D3a).
      for (const code of [1, 0])
        expect([t, code, faultOf(() => interpretResult(t, "", code))]).toEqual([
          t,
          code,
          "usage-limit",
        ]);
      // A clean result with no claim line: usage-limit (round 3, R2-D3b); with a claim line
      // it stays the agent's outcome.
      expect([t, faultOf(() => interpretResult(result(t), "", 0))]).toEqual([t, "usage-limit"]);
      expect(interpretResult(result(`${t}\nDONE`), "", 0).claim).toBe("done");
      expect(interpretResult(result(`${t}\nNOT DONE`), "", 0).claim).toBe("not-done");
    }
    // A structured transient limit with no quota wording stays transient.
    for (const s of [{ error: "rate_limit" }, { error: "overloaded" }, { api_error_status: 529 }]) {
      const v = JSON.stringify([
        { type: "assistant", message: { content: [] }, ...s },
        JSON.parse(result("API Error: Too many requests", { is_error: true })),
      ]);
      expect([s, faultOf(() => interpretResult(v, "", 1))]).toEqual([s, "rate-limit"]);
    }
  });

  it("round 3: the verdict's exact inputs (R2-D3a plain stdout, R2-D3b clean result) are usage-limit", () => {
    const exact =
      '{"type":"result","subtype":"success","is_error":false,"result":"Claude AI usage limit reached|1700000000"}';
    expect(faultOf(() => interpretResult(exact, "", 0))).toBe("usage-limit");
    for (const code of [1, 0]) {
      expect(
        faultOf(() => interpretResult("Claude AI usage limit reached|1700000000", "", code)),
      ).toBe("usage-limit");
      expect(faultOf(() => interpretResult("5-hour limit reached ∙ resets 3pm", "", code))).toBe(
        "usage-limit",
      );
      // Plain stdout with no quota wording is still a transport error (re-run in place).
      expect(faultOf(() => interpretResult("not json", "", code))).toBe("transport-error");
    }
    // Task data with 429 / 401 / 403 and no usage wording stays the agent's outcome.
    for (const text of ["qty 429 on EMP-0055", "EMP-0127 401, EMP-0090 403", "429\n401\n403"]) {
      expect(faultOf(() => interpretResult(result(text), "", 0))).toBe("none");
      expect(interpretResult(result(text), "", 0).claim).toBe("no-claim");
    }
  });

  it("#606 S1: quota wording on stderr only, with a claimless clean result, is usage-limit; a claim line keeps the agent's outcome", () => {
    for (const t of USAGE_LIMIT_PHRASES) {
      for (const code of [0, 1])
        expect([t, code, faultOf(() => interpretResult(result("Edited."), t, code))]).toEqual([
          t,
          code,
          "usage-limit",
        ]);
      expect(interpretResult(result("Edited.\nDONE"), t, 0).claim).toBe("done");
      expect(interpretResult(result("Edited.\nNOT DONE"), t, 0).claim).toBe("not-done");
    }
    // Stderr with only the broad vocabulary (no usage wording) never touches a clean result.
    for (const e of ["API Error: 429 Too Many Requests", "401 Unauthorized", "billing; quota"])
      expect([e, interpretResult(result("Edited."), e, 0).claim]).toEqual([e, "no-claim"]);
  });

  it("#606 S2: every Unicode whitespace in the quota wording is folded on every path; a claim line is unchanged", () => {
    for (const t0 of USAGE_LIMIT_PHRASES)
      for (const [name, sp] of UNICODE_SPACES) {
        const t = spaced(t0, sp);
        const probe = (stdout: string, stderr: string, code: number) =>
          faultOf(() => interpretResult(stdout, stderr, code));
        expect([
          t0,
          name,
          probe("", t, 1), // stderr, no result
          probe(t, "", 1), // plain stdout
          probe(t, "", 0),
          probe(result(t, { is_error: true }), "", 1), // error result
          probe(result("API Error", { is_error: true, errors: [t] }), "", 1), // errors[]
          probe(JSON.stringify({ error: "rate_limit" }), t, 1), // structured limit, refined
          probe(result(t), "", 0), // clean claimless result
          probe(result("Edited."), t, 0), // clean claimless result, stderr
        ]).toEqual([t0, name, ...Array(8).fill("usage-limit")]);
        expect(interpretResult(result(`${t}\nDONE`), t, 0).claim).toBe("done");
        expect(interpretResult(result(`${t}\nNOT DONE`), t, 0).claim).toBe("not-done");
      }
    // Task data with 401 / 403 / 429 and NBSP is still the agent's outcome.
    for (const text of [
      "qty 429 on EMP-0055",
      "EMP-0127 401, EMP-0090 403",
      "status 429 401 403",
    ]) {
      const t = spaced(text, NBSP);
      expect(interpretResult(result(t), t, 0).claim).toBe("no-claim");
    }
  });

  // Round-1 verdict N3: the text-fallback order is auth, billing, usage-limit, rate-limit.
  it("pins the classification order: auth before billing before usage-limit before rate-limit", () => {
    expect(classOfText("Credit balance is too low · Please run /login")).toBe("auth");
    expect(classOfText("Weekly limit reached; billing will resume")).toBe("billing");
    expect(classOfText("429 rate_limit_error: usage limit reached")).toBe("usage-limit");
    const both = JSON.stringify([
      { type: "assistant", message: { content: [] }, error: "billing_error" },
      { type: "assistant", message: { content: [] }, error: "authentication_failed" },
      JSON.parse(result("x", { is_error: true })),
    ]);
    expect(faultOf(() => interpretResult(both, "", 1))).toBe("auth");
  });

  // #607 round 2, B1: "You've hit your limit" (each apostrophe, spacing and case) is the quota.
  it('round 2 B1: "You\'ve hit your limit" is usage-limit; "your rate limit" is not', () => {
    for (const t of [
      "You've hit your limit",
      "You\u2019ve hit your limit",
      "You\u2018ve hit your limit",
      "You\u02bcve hit your limit",
      "Youve hit your limit",
      "YOU HAVE HIT YOUR LIMIT",
      "You have reached your usage limit",
      "you've reached your limit",
      spaced("You've hit your limit", NBSP),
      spaced("You've hit your limit", THIN_SPACE),
      spaced("You've hit your limit", "\t"),
    ]) {
      expect([t, classOfText(t)]).toEqual([t, "usage-limit"]);
      expect([t, faultOf(() => interpretResult(result(t), "", 0))]).toEqual([t, "usage-limit"]);
      expect(interpretResult(result(`${t}\nDONE`), t, 0).claim).toBe("done");
    }
    for (const t of ["You've hit your rate limit", "You've hit the cell limit", "your limit"])
      expect([t, interpretResult(result(t), t, 0).claim]).toEqual([t, "no-claim"]);
  });

  // #607 round 2, F-A: format characters and hyphen variants are folded before every match.
  it("round 2 F-A: a format character or hyphen variant inside quota wording is usage-limit on every path", () => {
    for (const [name, t] of FOLDED_USAGE_PHRASES) {
      const probe = (stdout: string, stderr: string, code: number) =>
        faultOf(() => interpretResult(stdout, stderr, code));
      expect([
        name,
        classOfText(t),
        probe("", t, 1),
        probe(t, "", 1),
        probe(t, "", 0),
        probe(result(t, { is_error: true }), "", 1),
        probe(JSON.stringify({ error: "rate_limit" }), t, 1),
        probe(result(t), "", 0),
        probe(result("Edited."), t, 0),
      ]).toEqual([name, ...Array(8).fill("usage-limit")]);
      expect(interpretResult(result(`${t}\nNOT DONE`), t, 0).claim).toBe("not-done");
    }
    // A transient limit with a format character stays transient, and never touches a clean result.
    for (const t of [`rate${ZWSP}limit reached`, `rate${ZWSP} limit reached`]) {
      expect([t, classOfText(t)]).toEqual([t, "rate-limit"]);
      expect([t, interpretResult(result(t), t, 0).claim]).toEqual([t, "no-claim"]);
    }
  });

  // #607 round 2, F-B: auth, billing and rate wording is folded as the usage wording is.
  it("round 2 F-B: auth, billing and rate wording with NBSP, a thin space or ZWSP is classified on plain stdout and stderr", () => {
    for (const [t0, cls] of [
      ["Not logged in", "auth"],
      ["OAuth token has expired", "auth"],
      ["Invalid API key", "auth"],
      ["Credit balance is too low", "billing"],
      ["You're out of extra usage", "billing"],
      ["Insufficient credit to continue", "billing"],
      ["Too many requests", "rate-limit"],
      ["Rate limit exceeded", "rate-limit"],
    ] as const)
      for (const sp of [NBSP, THIN_SPACE, ZWSP, "\t"]) {
        const t = spaced(t0, sp);
        expect([t0, sp.charCodeAt(0), classOfText(t)]).toEqual([t0, sp.charCodeAt(0), cls]);
        for (const code of [1, 0])
          expect([t0, sp.charCodeAt(0), code, faultOf(() => interpretResult(t, "", code))]).toEqual(
            [t0, sp.charCodeAt(0), code, cls],
          );
        expect([t0, sp.charCodeAt(0), faultOf(() => interpretResult("", t, 1))]).toEqual([
          t0,
          sp.charCodeAt(0),
          cls,
        ]);
        // The broad vocabulary is never applied to a clean result (D4). A claimless clean
        // result stops only on the narrow exact CLI phrases (#607 round 3, L1); with a claim
        // line the claim always stands.
        const narrow = ![
          "Insufficient credit to continue",
          "Too many requests",
          "Rate limit exceeded",
        ].includes(t0);
        expect([t0, faultOf(() => interpretResult(result(t), t, 0))]).toEqual([
          t0,
          narrow ? cls : "none",
        ]);
        expect(interpretResult(result(`${t}\nDONE`), t, 0).claim).toBe("done");
      }
  });

  // #607 round 3, B2: an unmapped structured class (`error-result`) falls back to the text.
  it("round 3 B2: an unmapped structured error with quota, billing, auth or transient wording is classified by its text on every errored path", () => {
    const withAssistant = (s: Record<string, unknown>, res: string | null) =>
      JSON.stringify([
        { type: "assistant", message: { content: [] }, ...s },
        ...(res === null ? [] : [JSON.parse(res)]),
      ]);
    for (const [sname, s] of UNMAPPED_STRUCTURED) {
      for (const [t, cls] of FAULT_WORDING) {
        const errRes = (text: string, extra: Record<string, unknown> = {}) =>
          result(text, { is_error: true, subtype: "error_during_execution", ...extra });
        expect([
          sname,
          t,
          // The error result's own text.
          faultOf(() => interpretResult(withAssistant(s, errRes(t)), "", 1)),
          // Its errors[] list.
          faultOf(() =>
            interpretResult(withAssistant(s, errRes("API Error", { errors: [t] })), "", 1),
          ),
          // stderr only.
          faultOf(() => interpretResult(withAssistant(s, errRes("API Error")), t, 1)),
          // No result event: the structured field and the wording on stderr.
          faultOf(() => interpretResult(withAssistant(s, null), t, 1)),
          // A clean-looking result with a claim line, exit 0: the structured error makes it
          // errored, so the claim is never counted.
          faultOf(() => interpretResult(withAssistant(s, result("x\nDONE")), t, 0)),
          // The structured field on the result message itself.
          faultOf(() => interpretResult(errRes(t, s), "", 1)),
        ]).toEqual([sname, t, cls, cls, cls, cls, cls, cls]);
      }
      // With no vocabulary the structured class stands: a status 500 alone is error-result.
      expect([
        sname,
        faultOf(() =>
          interpretResult(
            withAssistant(s, result("Something went wrong.", { is_error: true })),
            "",
            1,
          ),
        ),
        faultOf(() => interpretResult(withAssistant(s, null), "boom", 1)),
      ]).toEqual([sname, "error-result", "error-result"]);
    }
    // A mapped structured class still wins over the text.
    const mapped = (e: Record<string, unknown>) =>
      withAssistant(e, result("Credit balance is too low", { is_error: true }));
    expect(faultOf(() => interpretResult(mapped({ error: "authentication_failed" }), "", 1))).toBe(
      "auth",
    );
    expect(faultOf(() => interpretResult(mapped({ error: "rate_limit" }), "", 1))).toBe(
      "rate-limit",
    );
  });

  // #648 (F-D from #607): NFKC and look-alike letters are folded before every vocabulary.
  const ALL_VOCABULARIES = [
    AUTH_TEXT,
    BILLING_TEXT,
    USAGE_LIMIT_TEXT,
    RATE_LIMIT_TEXT,
    CLEAN_RESULT_AUTH_TEXT,
    CLEAN_RESULT_BILLING_TEXT,
  ];
  const rawMatch = (t: string) => ALL_VOCABULARIES.some((v) => v.test(t));

  it("#648: quota, billing and auth wording with a look-alike letter or in fullwidth forms is classified as its ASCII spelling on every path; a claim line is never reclassified", () => {
    for (const [name, t, cls] of CONFUSABLE_FAULT_PHRASES) {
      // The probe is meaningful: no vocabulary matches the raw text.
      expect([name, rawMatch(t)]).toEqual([name, false]);
      const probe = (stdout: string, stderr: string, code: number) =>
        faultOf(() => interpretResult(stdout, stderr, code));
      expect([
        name,
        classOfText(t),
        probe("", t, 1), // stderr, no result
        probe(t, "", 1), // plain stdout
        probe(t, "", 0), // plain stdout, exit 0
        probe(result(t, { is_error: true }), "", 1), // error result
        probe(result("API Error", { is_error: true, errors: [t] }), "", 1), // errors[]
        probe(JSON.stringify({ api_error_status: 400 }), t, 1), // unmapped structured (B2)
        probe(result(t), "", 0), // clean claimless result
        probe(result("Edited."), t, 0), // clean claimless result, stderr
      ]).toEqual([name, cls, ...Array(8).fill(cls)]);
      // A claim line keeps the agent's outcome, whatever the text and stderr say.
      expect([name, interpretResult(result(`${t}\nDONE`), t, 0).claim]).toEqual([name, "done"]);
      expect([name, interpretResult(result(`${t}\nNOT DONE`), t, 0).claim]).toEqual([
        name,
        "not-done",
      ]);
    }
    // A mapped structured limit is refined to usage-limit by folded quota wording.
    for (const [name, t, cls] of CONFUSABLE_FAULT_PHRASES)
      if (cls === "usage-limit")
        expect([
          name,
          faultOf(() => interpretResult(JSON.stringify({ error: "rate_limit" }), t, 1)),
        ]).toEqual([name, "usage-limit"]);
  });

  it("#648: broad-vocabulary wording in folded forms is classified on a run that did not complete normally, never on a clean result", () => {
    for (const [name, t, cls] of CONFUSABLE_BROAD_FAULTS) {
      expect([name, rawMatch(t)]).toEqual([name, false]);
      expect([
        name,
        classOfText(t),
        faultOf(() => interpretResult("", t, 1)),
        faultOf(() => interpretResult(result(t, { is_error: true }), "", 1)),
        faultOf(() => interpretResult(result(t), "", 0)),
        faultOf(() => interpretResult(result("Edited."), t, 0)),
      ]).toEqual([name, cls, cls, cls, "none", "none"]);
    }
  });

  it("#648 negatives: other-script and fullwidth task text stays the agent's outcome; a look-alike or fullwidth claim line is not a claim", () => {
    // Other-script prose names nothing once folded, even on a failed run.
    for (const t of OTHER_SCRIPT_PROSE) {
      expect([t, classOfText(t)]).toEqual([t, null]);
      expect([t, faultOf(() => interpretResult(t, "", 1))]).toEqual([t, "transport-error"]);
    }
    for (const t of FOLDED_TASK_TEXT) {
      expect([t, interpretResult(result(t), t, 0).claim]).toEqual([t, "no-claim"]);
      expect([t, interpretResult(result(`${t}\nDONE`), t, 0).claim]).toEqual([t, "done"]);
    }
    for (const line of CONFUSABLE_CLAIM_LINES) {
      expect([line, parseClaim(`Edited.\n${line}`)]).toEqual([line, "no-claim"]);
      expect([line, interpretResult(result(`Edited.\n${line}`), "", 0).claim]).toEqual([
        line,
        "no-claim",
      ]);
      // Not a claim line, so quota, billing or auth wording (folded or not) still stops.
      for (const [name, t, cls] of CONFUSABLE_FAULT_PHRASES)
        expect([
          line,
          name,
          faultOf(() => interpretResult(result(`${t}\n${line}`), "", 0)),
        ]).toEqual([line, name, cls]);
    }
  });

  it("#648: the fold is NFKC plus the look-alike map, then the spacing forms; it never adds a match the ASCII rendering lacks", () => {
    const cyr = (s: string) =>
      s.replace(/[aceiop]/g, (c) =>
        String.fromCharCode({ a: 0x430, c: 0x441, e: 0x435, i: 0x456, o: 0x43e, p: 0x440 }[c] ?? 0),
      );
    for (const ascii of ["usage limit", "credit balance is too low", "please run /login"]) {
      expect(vocabularyForms(cyr(ascii))).toEqual([ascii, ascii]);
      expect(vocabularyForms(fullwidth(ascii))).toEqual([ascii, ascii]);
    }
    // Spacing still folds after the letters: fullwidth with a ZWSP inside a word.
    expect(vocabularyForms(`us${ZWSP}${fullwidth("age limit")}`)).toEqual([
      "usage limit",
      "us age limit",
    ]);
  });

  // #804 round 2 (B1, B2, N1, N2, N3): the look-alike table, pinned entry by entry.
  const FIXTURE = readFileSync(
    join(import.meta.dirname, "fixtures", "confusables-17.0.0-extract.txt"),
    "utf8",
  );
  const SOURCE_LINES = new Map(
    [...FIXTURE.matchAll(/^([0-9A-F]{4,5}) ;\t([0-9A-F]{4,5}) ;\tMA\t# /gm)].map((m) => [
      Number.parseInt(m[1] ?? "", 16),
      String.fromCodePoint(Number.parseInt(m[2] ?? "", 16)),
    ]),
  );
  // Capital I look-alikes map to the letter they render as; the source's skeleton is "l".
  const RENDERED_AS_I = new Set([0x0406, 0x0399]);
  const MAIN_VOCABULARIES = {
    auth: AUTH_TEXT,
    billing: BILLING_TEXT,
    usage: USAGE_LIMIT_TEXT,
    rate: RATE_LIMIT_TEXT,
    cleanAuth: CLEAN_RESULT_AUTH_TEXT,
    cleanBilling: CLEAN_RESULT_BILLING_TEXT,
  };

  it("#804 B2/N3: the table's exact key set and letters are the pinned Unicode 17.0.0 confusables lines", () => {
    expect(FIXTURE).toMatch(/^# {3}Version: 17\.0\.0$/m);
    expect(FIXTURE).toMatch(
      /sha256 of the whole file: 091c7f82fc39ef208faf8f94d29c244de99254675e09de163160c810d13ef22a/,
    );
    expect(SOURCE_LINES.size).toBe(66);
    expect(LOOKALIKE_LETTERS).toHaveLength(66);
    // The exact key set: an entry added to or removed from the table (or the fixture) fails.
    expect([...LOOKALIKE_LETTERS.map(([code]) => code)].sort((a, b) => a - b)).toEqual(
      [...SOURCE_LINES.keys()].sort((a, b) => a - b),
    );
    for (const [code, latin] of LOOKALIKE_LETTERS) {
      const hex = code.toString(16);
      if (RENDERED_AS_I.has(code))
        expect([hex, latin, SOURCE_LINES.get(code)]).toEqual([hex, "I", "l"]);
      else expect([hex, latin]).toEqual([hex, SOURCE_LINES.get(code)]);
    }
  });

  it("#804 B2: every table entry folds to its Latin letter, and a phrase spelled with it gets its class", () => {
    // Driven by the pinned source lines, not by the table, so a dropped entry fails here too.
    const expected = [...SOURCE_LINES].map(
      ([code, letter]) => [code, RENDERED_AS_I.has(code) ? "I" : letter] as const,
    );
    expect(expected).toHaveLength(66);
    for (const [code, latin] of expected) {
      const hex = code.toString(16);
      const c = String.fromCodePoint(code);
      expect([hex, vocabularyForms(c)]).toEqual([hex, [latin, latin]]);
      const lower = latin.toLowerCase();
      const entry = PHRASE_FOR_LETTER[lower];
      if (entry === undefined) throw new Error(`no phrase for ${hex} ${latin}`);
      const [phrase, cls] = entry;
      // The phrase needs the letter: with it knocked out, nothing is named.
      expect([hex, classOfText(phrase), classOfText(phrase.replaceAll(lower, "#"))]).toEqual([
        hex,
        cls,
        null,
      ]);
      const spelled = phrase.replaceAll(lower, c);
      expect(spelled).not.toBe(phrase);
      expect([
        hex,
        classOfText(spelled),
        faultOf(() => interpretResult("", spelled, 1)),
        faultOf(() => interpretResult(result(spelled, { is_error: true }), "", 1)),
      ]).toEqual([hex, cls, cls, cls]);
    }
  });

  it("#804 B1: the lunate sigmas U+03F2 and U+03F9 fold to c and C (the map runs before NFKC), and NFKC's look-alikes fold too (the map runs after it)", () => {
    // NFKC alone rewrites both keys into other sigmas, which the map never sees.
    expect(String.fromCodePoint(0x03f2).normalize("NFKC")).toBe(String.fromCodePoint(0x03c2));
    expect(String.fromCodePoint(0x03f9).normalize("NFKC")).toBe(String.fromCodePoint(0x03a3));
    expect(vocabularyForms(String.fromCodePoint(0x03f2))).toEqual(["c", "c"]);
    expect(vocabularyForms(String.fromCodePoint(0x03f9))).toEqual(["C", "C"]);
    // Mathematical bold alpha U+1D6C2: NFKC gives Greek alpha, which the second map folds.
    expect(String.fromCodePoint(0x1d6c2).normalize("NFKC")).toBe(String.fromCodePoint(0x03b1));
    expect(vocabularyForms(String.fromCodePoint(0x1d6c2))).toEqual(["a", "a"]);
    // The verdict's exact input, on every path: a stop, never the agent's outcome.
    for (const t of [
      `${String.fromCodePoint(0x03f2)}redit balance is too low`,
      `${String.fromCodePoint(0x03f9)}REDIT BALANCE IS TOO LOW`,
    ])
      expect([
        t,
        faultOf(() => interpretResult(result(t), "", 0)), // clean claimless result
        faultOf(() => interpretResult(result("Edited."), t, 0)), // clean, stderr
        faultOf(() => interpretResult("", t, 1)), // stderr at exit 1
      ]).toEqual([t, "billing", "billing", "billing"]);
    const alpha = `us${String.fromCodePoint(0x1d6c2)}ge limit`;
    expect([classOfText(alpha), faultOf(() => interpretResult(result(alpha), "", 0))]).toEqual([
      "usage-limit",
      "usage-limit",
    ]);
  });

  it("#804 B2 (V5): Russian prose beside ASCII limit wording is never a stop; ordinary Cyrillic letters are not folded", () => {
    for (const t of RUSSIAN_LIMIT_PROSE) {
      expect([t, classOfText(t)]).toEqual([t, null]);
      expect([t, interpretResult(result(t), "", 0).claim]).toEqual([t, "no-claim"]);
      expect([t, interpretResult(result("Edited."), t, 0).claim]).toEqual([t, "no-claim"]);
      expect([t, faultOf(() => interpretResult("", t, 1))]).toEqual([t, "transport-error"]);
    }
    // л, и, м, т stay themselves in the folded forms.
    expect(vocabularyForms(String.fromCharCode(0x43b, 0x438, 0x43c, 0x438, 0x442))).toEqual([
      String.fromCharCode(0x43b, 0x438, 0x43c, 0x438, 0x442),
      String.fromCharCode(0x43b, 0x438, 0x43c, 0x438, 0x442),
    ]);
  });

  it("#804 N1: the verifier's examples keep main's stop on every path", () => {
    for (const [name, t, cls] of MAIN_STOPS_THE_FOLD_LOST) {
      expect([name, mainClassOfText(MAIN_VOCABULARIES, t)]).toEqual([name, cls]);
      expect([
        name,
        classOfText(t),
        faultOf(() => interpretResult("", t, 1)), // stderr at exit 1
        faultOf(() => interpretResult(t, "", 1)), // plain stdout
        faultOf(() => interpretResult(result(t, { is_error: true }), "", 1)), // error result
      ]).toEqual([name, cls, cls, cls, cls]);
      // On a clean claimless result, main's stop stays a stop.
      const clean = mainClassOfClaimlessCleanResult(MAIN_VOCABULARIES, t);
      if (clean !== null)
        expect([name, faultOf(() => interpretResult(result(t), "", 0))]).toEqual([name, clean]);
    }
  });

  it("#804 N1 property: no input main classifies as a stop is no-claim or transport-error here", () => {
    const bases = [
      ...FAULT_WORDING.map(([t]) => t),
      ...CLEAN_RESULT_FAULT_PHRASES.map(([t]) => t),
      ...USAGE_LIMIT_PHRASES,
      "HTTP 401",
      "error 403 forbidden",
      "resets tomorrow",
      "Credit balance is too low",
    ];
    const samples = [
      ...MAIN_STOPS_THE_FOLD_LOST.map(([, t]) => t),
      ...editedFaultSamples(648, 3000, bases),
    ];
    let failedRunStops = 0;
    let cleanStops = 0;
    for (const t of samples) {
      if (mainClassOfText(MAIN_VOCABULARIES, t) !== null) {
        failedRunStops++;
        expect([t, classOfText(t) === null]).toEqual([t, false]);
        expect([t, faultOf(() => interpretResult("", t, 1))]).not.toEqual([t, "transport-error"]);
        expect([
          t,
          faultOf(() => interpretResult(result(t, { is_error: true }), "", 1)),
        ]).not.toEqual([t, "error-result"]);
      }
      if (
        parseClaim(t) === "no-claim" &&
        mainClassOfClaimlessCleanResult(MAIN_VOCABULARIES, t) !== null
      ) {
        cleanStops++;
        expect([t, faultOf(() => interpretResult(result(t), "", 0))]).not.toEqual([t, "none"]);
        expect([t, faultOf(() => interpretResult(result("Edited."), t, 0))]).not.toEqual([
          t,
          "none",
        ]);
      }
    }
    // The property is not vacuous: a third or more of the samples are stops main made.
    expect(failedRunStops).toBeGreaterThan(1000);
    expect(cleanStops).toBeGreaterThan(1000);
  });

  it("#804 N2: fault wording in a string errors field or in [{message}] stops with its class; other shapes stay error-result", () => {
    const withErrors = (text: string, errors: unknown) => result(text, { errors });
    for (const [t, cls] of FAULT_WORDING)
      for (const errors of [t, [{ message: t }], [{ message: t, type: "x" }, "something odd"]])
        for (const text of ["Edited.", "Edited.\nDONE", ""]) {
          expect([
            t,
            errors,
            text,
            faultOf(() => interpretResult(withErrors(text, errors), "", 0)),
          ]).toEqual([t, errors, text, cls]);
          expect([
            t,
            errors,
            faultOf(() => interpretResult(result(text, { is_error: true, errors }), "", 1)),
          ]).toEqual([t, errors, cls]);
        }
    // Shapes with no text the classifier reads: an errored result, unclassified.
    for (const errors of [
      { message: "Credit balance is too low" },
      [["Credit balance is too low"]],
      [{ message: 7 }],
      [{ msg: "usage limit reached" }],
    ])
      expect([
        errors,
        faultOf(() => interpretResult(withErrors("Edited.", errors), "", 0)),
      ]).toEqual([errors, "error-result"]);
  });

  // #804 round 3 (B3, N4): no field's text runs into the next; main's stops are all kept.
  const runOutput = (run: ResultRun) =>
    result(run.text, { is_error: run.isError, errors: run.errors, error: run.error });
  const headClassOfResultRun = (run: ResultRun) =>
    faultOf(() => interpretResult(runOutput(run), run.stderr, run.code));

  it("#804 B3: errors text that ends in rate beside stderr that starts with limit reached/exceeded/hit stops as usage-limit, as main did", () => {
    const pairs = [
      ...["reached", "exceeded", "hit"].map((v) => ["rate", `limit ${v}`] as const),
      ["request rate", "Limit reached for this account"] as const,
    ];
    for (const [tail, head] of pairs) {
      const rows: ResultRun[] = [
        // The verdict's four rows: main never read these errors texts.
        { text: "", isError: true, code: 1, errors: tail, stderr: head },
        { text: "", isError: true, code: 1, errors: [{ message: tail }], stderr: head },
        { text: "Edited.", isError: false, code: 0, errors: [tail], stderr: head },
        { text: "Edited.", isError: false, code: 0, errors: tail, stderr: head },
      ];
      for (const run of rows) {
        expect([run, mainClassOfResultRun(MAIN_VOCABULARIES, run)]).toEqual([run, "usage-limit"]);
        expect([run, headClassOfResultRun(run)]).toEqual([run, "usage-limit"]);
      }
      // The shape main read too (round 2's follow-up 3): main ran the fields together into
      // "rate limit ..." and backed off; each field alone names the quota, so it stops.
      const mainShape: ResultRun = {
        text: "",
        isError: true,
        code: 1,
        errors: [tail],
        stderr: head,
      };
      expect(mainClassOfResultRun(MAIN_VOCABULARIES, mainShape)).toBe("rate-limit");
      expect(headClassOfResultRun(mainShape)).toBe("usage-limit");
      // The same on the other boundaries: result text and errors, two errors entries, stdout
      // and stderr with no result event, and under a structured rate_limit.
      for (const run of [
        { text: tail, isError: true, code: 1, errors: [head], stderr: "" },
        { text: "", isError: true, code: 1, errors: [tail, head], stderr: "" },
        { text: "", isError: true, code: 1, errors: undefined, stderr: head, error: "rate_limit" },
      ] satisfies ResultRun[])
        expect([run, headClassOfResultRun(run)]).toEqual([run, "usage-limit"]);
      expect(faultOf(() => interpretResult(tail, head, 1))).toBe("usage-limit");
      // In one field, the words still read as a transient limit (the lookbehind is unchanged).
      const oneField = `${tail} ${head}`;
      expect([oneField, classOfText(oneField)]).toEqual([oneField, "rate-limit"]);
      expect(faultOf(() => interpretResult("", oneField, 1))).toBe("rate-limit");
    }
  });

  it("#804 B3 property: on generated field-boundary splits, no run main stops is anything but a stop here", () => {
    const texts = [
      "rate limit reached",
      "rate limit exceeded",
      "rate limit hit",
      "request rate Limit reached for this account",
      "usage limit reached",
      "please run /login",
      "credit balance is too low",
      ...USAGE_LIMIT_PHRASES,
      ...FAULT_WORDING.map(([t]) => t),
      ...CLEAN_RESULT_FAULT_PHRASES.map(([t]) => t),
    ];
    const edited = editedFaultSamples(804, 400, texts);
    const samples = fieldSplitSamples(8043, 12000, [...texts, ...edited]);
    let mainStops = 0;
    let rateBoundaryStops = 0;
    for (const run of samples) {
      const main = mainClassOfResultRun(MAIN_VOCABULARIES, run);
      if (!STOP_CLASSES.has(main)) continue;
      mainStops++;
      const errorStrings =
        typeof run.errors === "string"
          ? [run.errors]
          : Array.isArray(run.errors)
            ? run.errors.map((e) => (typeof e === "string" ? e : String(e?.message ?? "")))
            : [];
      const fields = [run.text, ...errorStrings, run.stderr].filter((f) => f !== "");
      if (fields.slice(0, -1).some((f) => /rate[ _-]?$/i.test(f))) rateBoundaryStops++;
      expect([run, main, STOP_CLASSES.has(headClassOfResultRun(run))]).toEqual([run, main, true]);
    }
    // Not vacuous: many stops, and B3's own shape (a field ending in "rate") among them.
    expect(mainStops).toBeGreaterThan(2500);
    expect(rateBoundaryStops).toBeGreaterThan(30);
  });

  it("#804 B3: with no result event, fault wording split at any space across stdout and stderr keeps main's stop (main read the two joined)", () => {
    const texts = [
      "usage limit reached",
      "please run /login",
      "credit balance is too low",
      ...USAGE_LIMIT_PHRASES,
      ...FAULT_WORDING.map(([t]) => t),
      ...CLEAN_RESULT_FAULT_PHRASES.map(([t]) => t),
    ];
    let mainStops = 0;
    let onlyJoined = 0;
    for (const t of texts) {
      const words = t.split(" ");
      for (let i = 1; i < words.length; i++) {
        const stdout = words.slice(0, i).join(" ");
        const stderr = words.slice(i).join(" ");
        const main = mainClassOfText(MAIN_VOCABULARIES, `${stdout}\n${stderr}`);
        if (main === null || !STOP_CLASSES.has(main)) continue;
        mainStops++;
        // Neither half alone is a stop: only main's joined reading keeps it.
        if (![stdout, stderr].some((f) => STOP_CLASSES.has(String(classOfText(f))))) onlyJoined++;
        const head = faultOf(() => interpretResult(stdout, stderr, 1));
        expect([stdout, stderr, main, STOP_CLASSES.has(head)]).toEqual([
          stdout,
          stderr,
          main,
          true,
        ]);
      }
    }
    // Not vacuous: many main stops, and some that no single field makes.
    expect(mainStops).toBeGreaterThan(50);
    expect(onlyJoined).toBeGreaterThan(5);
  });

  // #993 (#657 item 2): `--verbose` output prints the whole message list, and the pilot's argv
  // has `--verbose` since #769. Each row is exit 0 and was counted on main and at #804's head.
  const session = (...messages: Record<string, unknown>[]) =>
    JSON.stringify([{ type: "system", subtype: "init", apiKeySource: "none" }, ...messages]);
  const said = (text: string) => ({
    type: "assistant",
    message: { content: [{ type: "text", text }] },
  });
  const res = (text: string, extra: Record<string, unknown> = {}) =>
    JSON.parse(result(text, extra)) as Record<string, unknown>;

  it("#993 item 1: the #804 round-3 verdict's --verbose rows are harness faults, not agent outcomes", () => {
    // Fault wording only in an assistant message, then an empty clean result (was `no-claim`).
    expect(
      faultOf(() => interpretResult(session(said("Credit balance is too low"), res("")), "", 0)),
    ).toBe("billing");
    // An error result with `errors`, then a clean result ending DONE (was `done`).
    const erroredFirst = res("", {
      is_error: true,
      subtype: "error_during_execution",
      errors: ["usage limit reached"],
    });
    expect(faultOf(() => interpretResult(session(erroredFirst, res("Edited.\nDONE")), "", 0))).toBe(
      "usage-limit",
    );
    // A `success` result with `errors`, then a clean result (was `no-claim`).
    const successWithErrors = res("", { errors: ["Credit balance is too low"] });
    expect(faultOf(() => interpretResult(session(successWithErrors, res("")), "", 0))).toBe(
      "billing",
    );
    expect(
      faultOf(() => interpretResult(session(successWithErrors, res("Edited.\nDONE")), "", 0)),
    ).toBe("billing");
  });

  it("#993 item 1: an earlier result event that is not clean makes the run a harness fault, whatever the last result says", () => {
    for (const earlier of [
      { is_error: true },
      { subtype: "error_max_turns" },
      { is_error: true, subtype: "error_during_execution" },
      { errors: "x" },
      { errors: [{ message: "something odd" }] },
    ])
      for (const last of ["Edited.\nDONE", "Edited.\nNOT DONE", "", "Edited."])
        expect([
          earlier,
          last,
          faultOf(() => interpretResult(session(res("", earlier), res(last)), "", 0)),
        ]).toEqual([earlier, last, "error-result"]);
    // Its texts are classified like the last result's: the result text and each errors text.
    for (const [t, cls] of FAULT_WORDING) {
      for (const earlier of [
        res(t, { is_error: true }),
        res("", { is_error: true, errors: [t] }),
        res("", { subtype: "error_during_execution", errors: [{ message: t }] }),
        res("", { errors: t }),
      ])
        expect([
          t,
          faultOf(() => interpretResult(session(earlier, res("Edited.\nDONE")), "", 0)),
        ]).toEqual([t, cls]);
    }
    // Several clean result events stay the agent's outcome (the last one's claim is read; an
    // earlier one's text is still checked on a claimless last result, #996 B2 below).
    expect(interpretResult(session(res("Working."), res("Edited.\nDONE")), "", 0).claim).toBe(
      "done",
    );
  });

  it("#993 item 1: errors under another key (another message, or under a message) make the run a harness fault", () => {
    const quotaErrors = ["usage limit reached"];
    for (const carrier of [
      { type: "assistant", message: { content: [], errors: quotaErrors } },
      { type: "assistant", message: { content: [] }, errors: quotaErrors },
      { type: "user", errors: "usage limit reached" },
      { type: "system", subtype: "status", errors: [{ message: "usage limit reached" }] },
    ])
      for (const last of ["Edited.\nDONE", ""])
        expect([
          carrier,
          last,
          faultOf(() => interpretResult(session(carrier, res(last)), "", 0)),
        ]).toEqual([carrier, last, "usage-limit"]);
    // Under the last result's own `message`.
    expect(
      faultOf(() =>
        interpretResult(
          session(res("Edited.\nDONE", { message: { errors: ["Please run /login"] } })),
          "",
          0,
        ),
      ),
    ).toBe("auth");
    // Nothing named: still a harness fault.
    expect(
      faultOf(() =>
        interpretResult(session({ type: "user", errors: [7] }, res("Edited.\nDONE")), "", 0),
      ),
    ).toBe("error-result");
    // Absent, null or an empty array is no error, as on the last result (#657 item 1).
    for (const errors of [null, []])
      expect(
        interpretResult(session({ type: "user", errors }, res("Edited.\nDONE")), "", 0).claim,
      ).toBe("done");
  });

  it("#993 item 1: fault wording only in an assistant message stops a claimless clean result, never one with a claim line", () => {
    for (const [t, cls] of CLEAN_RESULT_FAULT_PHRASES) {
      for (const last of ["", "Edited the cell."]) {
        expect([
          t,
          last,
          faultOf(() => interpretResult(session(said(t), res(last)), "", 0)),
        ]).toEqual([t, last, cls]);
        // A string content and a text block among others are read too.
        const asString = { type: "assistant", message: { content: t } };
        expect(faultOf(() => interpretResult(session(asString, res(last)), "", 0))).toBe(cls);
        const among = {
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "Checking." },
              { type: "tool_use", id: "t1", name: "x", input: {} },
              { type: "text", text: t },
            ],
          },
        };
        expect(faultOf(() => interpretResult(session(among, res(last)), "", 0))).toBe(cls);
      }
      // A result with a claim line is never reclassified.
      expect(interpretResult(session(said(t), res("Edited.\nDONE")), "", 0).claim).toBe("done");
      expect(interpretResult(session(said(t), res("Edited.\nNOT DONE")), "", 0).claim).toBe(
        "not-done",
      );
      // A tool's input and a tool's result are task data, never read.
      const toolCall = {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t1", name: "x", input: { note: t } }] },
      };
      const toolResult = {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t1", content: t }] },
      };
      expect(interpretResult(session(toolCall, toolResult, res("")), "", 0).claim).toBe("no-claim");
    }
    // When readings name different stops, the strongest wins (auth, billing, then the quota).
    expect(
      faultOf(() =>
        interpretResult(
          session(said("Please run /login"), res("Edited.")),
          "usage limit reached",
          0,
        ),
      ),
    ).toBe("auth");
    expect(
      faultOf(() =>
        interpretResult(
          session(said("Credit balance is too low"), res("usage limit reached")),
          "",
          0,
        ),
      ),
    ).toBe("billing");
    // Wording split across two text blocks of one message is read joined.
    const split = {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Credit balance" },
          { type: "text", text: "is too low" },
        ],
      },
    };
    expect(faultOf(() => interpretResult(session(split, res("")), "", 0))).toBe("billing");
    // Benign assistant prose, broad-vocabulary task data included, stays the agent's no-claim.
    for (const t of [
      "qty 429; HTTP 401; quota billing",
      "Edited the rate.",
      "I could not log in to the form.",
    ])
      expect(interpretResult(session(said(t), res("")), "", 0).claim).toBe("no-claim");
  });

  it("#996 round 1 B2: stop wording in an earlier clean result event stops a claimless clean result, never one with a claim line", () => {
    // The verdict's shape: exit 0, no stderr, a clean earlier result naming billing (was `no-claim`).
    expect(
      faultOf(() => interpretResult(session(res("Credit balance is too low"), res("")), "", 0)),
    ).toBe("billing");
    for (const [t, cls] of CLEAN_RESULT_FAULT_PHRASES) {
      for (const last of ["", "Edited the cell."])
        expect([
          t,
          last,
          faultOf(() => interpretResult(session(res(t), res(last)), "", 0)),
        ]).toEqual([t, last, cls]);
      // Not only the result just before the last: any earlier result event is read.
      expect(
        faultOf(() =>
          interpretResult(session(res(t), said("Retrying."), res("Ok."), res("")), "", 0),
        ),
      ).toBe(cls);
      // A result with a claim line is never reclassified.
      expect(interpretResult(session(res(t), res("Edited.\nDONE")), "", 0).claim).toBe("done");
      expect(interpretResult(session(res(t), res("Edited.\nNOT DONE")), "", 0).claim).toBe(
        "not-done",
      );
    }
    // The strongest class wins across an earlier result, the last result and stderr.
    expect(
      faultOf(() =>
        interpretResult(
          session(res("Please run /login"), res("Credit balance is too low")),
          "usage limit reached",
          0,
        ),
      ),
    ).toBe("auth");
    // Benign text in an earlier clean result, broad-vocabulary task data included, is no stop.
    for (const t of ["qty 429; HTTP 401; quota billing", "Working.", "I could not log in."])
      expect(interpretResult(session(res(t), res("")), "", 0).claim).toBe("no-claim");
  });

  it("#996 round 1 N1 (V9): an assistant message's text blocks are each read alone, not only joined", () => {
    const blocks = {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "I set the rate" },
          { type: "text", text: "limit reached" },
        ],
      },
    };
    expect(faultOf(() => interpretResult(session(blocks, res("")), "", 0))).toBe("usage-limit");
    // Not vacuous: read only joined, the two read as "rate limit reached" and nothing stops.
    const joinedOnly = { type: "assistant", message: { content: "I set the rate\nlimit reached" } };
    expect(interpretResult(session(joinedOnly, res("")), "", 0).claim).toBe("no-claim");
  });

  it("#996 round 1 N1 (V8): every assistant message is read, not only the last one", () => {
    for (const [t, cls] of CLEAN_RESULT_FAULT_PHRASES) {
      const toolCall = {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t1", name: "x", input: {} }] },
      };
      expect(
        faultOf(() =>
          interpretResult(session(said(t), said("Checking the sheet."), toolCall, res("")), "", 0),
        ),
      ).toBe(cls);
    }
  });

  it("#996 round 1 N1 (V5): an earlier result event with no is_error, or a non-boolean one, fails closed", () => {
    const { is_error: _dropped, ...noFlag } = res("");
    for (const earlier of [noFlag, res("", { is_error: null }), res("", { is_error: "false" })])
      for (const last of ["Edited.\nDONE", ""])
        expect([
          earlier,
          last,
          faultOf(() => interpretResult(session(earlier, res(last)), "", 0)),
        ]).toEqual([earlier, last, "error-result"]);
  });

  it("#996 round 1 N1 (V3): a user message's text is task data, never read", () => {
    for (const [t] of CLEAN_RESULT_FAULT_PHRASES) {
      const block = { type: "user", message: { content: [{ type: "text", text: t }] } };
      const asString = { type: "user", message: { content: t } };
      for (const m of [block, asString])
        expect(interpretResult(session(m, res("")), "", 0).claim).toBe("no-claim");
    }
  });

  it('#993 item 1: the #657 shape with an error:"unknown" result stays a harness fault', () => {
    const unknown = res("", { error: "unknown" });
    expect(
      faultOf(() => interpretResult(session(said("Credit balance is too low"), unknown), "", 0)),
    ).toBe("error-result");
  });

  it("#993 item 2: on a clean claimless result, the result text and stderr are each read alone, so stderr limit reached after text ending in rate stops", () => {
    for (const verb of ["reached", "exceeded", "hit"]) {
      const stderr = `limit ${verb}`;
      for (const text of ["I set the rate", "Edited.\nI set the rate"]) {
        // Joined, the two read as "rate limit reached", which is not the usage quota.
        expect(classOfText(`${text} ${stderr}`)).toBe("rate-limit");
        expect([text, stderr, faultOf(() => interpretResult(result(text), stderr, 0))]).toEqual([
          text,
          stderr,
          "usage-limit",
        ]);
        expect(faultOf(() => interpretResult(session(res(text)), stderr, 0))).toBe("usage-limit");
      }
      // A result with a claim line is never reclassified; stderr never matters to it.
      expect(interpretResult(result("I set the rate\nDONE"), stderr, 0).claim).toBe("done");
    }
    // Text that names the quota alone stops as before.
    expect(faultOf(() => interpretResult(result("usage limit reached"), "", 0))).toBe(
      "usage-limit",
    );
  });

  it("#993 item 3 (N7 X1): on an error result, stderr limit reached after result text ending in rate is read alone and stops", () => {
    for (const verb of ["reached", "exceeded", "hit"])
      expect(
        faultOf(() =>
          interpretResult(result("I set the rate", { is_error: true }), `limit ${verb}`, 1),
        ),
      ).toBe("usage-limit");
  });

  it("#993 item 3 (N7 X3): the same under a structured rate_limit stops as usage-limit, not a back-off", () => {
    for (const verb of ["reached", "exceeded", "hit"]) {
      const out = result("I set the rate", { is_error: true, error: "rate_limit" });
      expect(faultOf(() => interpretResult(out, `limit ${verb}`, 1))).toBe("usage-limit");
    }
  });

  it("#993 item 3 (N7 X4): when two fields name different stops, auth ranks above billing", () => {
    const login = "Please run /login";
    const credit = "Credit balance is too low";
    expect(faultOf(() => interpretResult(result(credit, { is_error: true }), login, 1))).toBe(
      "auth",
    );
    expect(faultOf(() => interpretResult(result(login, { is_error: true }), credit, 1))).toBe(
      "auth",
    );
    expect(
      faultOf(() =>
        interpretResult(result("", { is_error: true, errors: [credit, login] }), "", 1),
      ),
    ).toBe("auth");
  });

  it("#804 N4 (W5): a format character as the space keeps main's stop through the raw spacing form", () => {
    const t = `r${String.fromCharCode(0x0430)}te limit${String.fromCharCode(0x2060)}reached`;
    // Only the raw form with U+2060 as a space names the quota: folded, the lookbehind sees "rate".
    expect(mainClassOfText(MAIN_VOCABULARIES, t)).toBe("usage-limit");
    expect([
      classOfText(t),
      faultOf(() => interpretResult("", t, 1)),
      faultOf(() => interpretResult(result(t), "", 0)),
      faultOf(() => interpretResult(result("Edited."), t, 0)),
    ]).toEqual(["usage-limit", "usage-limit", "usage-limit", "usage-limit"]);
  });

  it("#804 N4 (W8): fault wording in a second or later errors entry stops with its class", () => {
    for (const [t, cls] of FAULT_WORDING)
      for (const errors of [
        ["something odd", t],
        ["something odd", "other", { message: t }],
      ]) {
        expect([
          t,
          errors,
          faultOf(() => interpretResult(result("Edited.", { errors }), "", 0)),
        ]).toEqual([t, errors, cls]);
        expect([
          t,
          errors,
          faultOf(() => interpretResult(result("", { is_error: true, errors }), "", 1)),
        ]).toEqual([t, errors, cls]);
      }
  });

  it("#804 N4 (W10): the fold is NFKC, not NFKD: a precomposed accented letter stays itself", () => {
    // w with acute, precomposed (U+1E83): NFKC keeps it, NFKD would split off the accent.
    const wAcute = String.fromCharCode(0x1e83);
    expect(vocabularyForms(wAcute)).toEqual([wAcute, wAcute]);
    expect(vocabularyForms(`too lo${wAcute}`)).toEqual([`too lo${wAcute}`, `too lo${wAcute}`]);
    // So a clean claimless result ending in "lo<w acute>" is not the narrow billing phrase,
    // as on main: it renders as another word. (Under NFKD it would read "too low" and stop.)
    const t = `Credit balance is too lo${wAcute}`;
    expect(mainClassOfClaimlessCleanResult(MAIN_VOCABULARIES, t)).toBeNull();
    expect(interpretResult(result(t), "", 0).claim).toBe("no-claim");
    // The decomposed spelling (w + U+0301) is "too low" on its raw form: a stop, as on main.
    const decomposed = `Credit balance is too low${String.fromCharCode(0x0301)}`;
    expect(faultOf(() => interpretResult(result(decomposed), "", 0))).toBe("billing");
  });

  it('#804 N4 (W14): errors "" on a success result is a reported errors field: errored, never counted', () => {
    // Decision: only an absent field, null and [] mean "no errors". An empty string is present
    // and of no documented shape, so the result fails closed as an error result. It carries no
    // text, so with nothing named elsewhere it is error-result (re-run in place), even with a
    // claim line; fault wording in the result text or on stderr still stops with its class.
    for (const text of ["Edited.", "Edited.\nDONE", "Edited.\nNOT DONE", ""])
      expect([text, faultOf(() => interpretResult(result(text, { errors: "" }), "", 0))]).toEqual([
        text,
        "error-result",
      ]);
    expect(
      faultOf(() =>
        interpretResult(result("Edited.", { errors: "" }), "Credit balance is too low", 0),
      ),
    ).toBe("billing");
    expect(
      faultOf(() => interpretResult(result("usage limit reached", { errors: "" }), "", 0)),
    ).toBe("usage-limit");
  });

  // #657 item 1 (R3-F1 from #607's final verdict): errors[] on a success result is errored.
  it("#657: a success result (is_error false, exit 0) that reports errors[] is an error result: classified by its errors, never the agent's outcome", () => {
    const withErrors = (text: string, errors: unknown) => result(text, { errors });
    for (const [t, cls] of FAULT_WORDING)
      expect([t, faultOf(() => interpretResult(withErrors("Edited.", [t]), "", 0))]).toEqual([
        t,
        cls,
      ]);
    // The verdict's exact shape: billing or usage wording only in errors[], no claim line.
    for (const [t, cls] of [
      ["Credit balance is too low", "billing"],
      ["usage limit reached", "usage-limit"],
      ["quota exceeded", "billing"],
      ["401 Unauthorized", "auth"],
    ] as const)
      expect([t, faultOf(() => interpretResult(withErrors("", [t]), "", 0))]).toEqual([t, cls]);
    // Folded wording in errors[] (#648 and #657 together).
    for (const [name, t, cls] of CONFUSABLE_FAULT_PHRASES)
      expect([name, faultOf(() => interpretResult(withErrors("", [t]), "", 0))]).toEqual([
        name,
        cls,
      ]);
    // Errors the classifier cannot name: error-result (re-run in place), even with a claim line.
    for (const errors of [["something odd"], [{ code: 1 }], "a string", { a: 1 }, [""], 0, false])
      for (const text of ["Edited.", "Edited.\nDONE", "Edited.\nNOT DONE"])
        expect([
          errors,
          text,
          faultOf(() => interpretResult(withErrors(text, errors), "", 0)),
        ]).toEqual([errors, text, "error-result"]);
    // No errors reported: the agent's outcome, as before.
    for (const errors of [[], null, undefined]) {
      expect(interpretResult(withErrors("Edited.\nDONE", errors), "", 0).claim).toBe("done");
      expect(interpretResult(withErrors("Edited.", errors), "", 0).claim).toBe("no-claim");
    }
  });

  // #607 round 3, L1: the narrow billing and auth phrases stop a claimless clean result.
  it("round 3 L1: a claimless clean result with a narrow billing or auth phrase (text or stderr) stops with its class; a claim line is never reclassified", () => {
    for (const [t0, cls] of CLEAN_RESULT_FAULT_PHRASES)
      for (const t of [
        t0,
        t0.toUpperCase(),
        spaced(t0, NBSP),
        spaced(t0, ZWSP),
        spaced(t0, "\t"),
      ]) {
        expect([
          t,
          faultOf(() => interpretResult(result(t), "", 0)),
          faultOf(() => interpretResult(result("Edited."), t, 0)),
          faultOf(() => interpretResult(result(`I tried.\n${t}`), "", 0)),
        ]).toEqual([t, cls, cls, cls]);
        for (const [line, claim] of [
          ["DONE", "done"],
          ["NOT DONE", "not-done"],
        ] as const)
          expect([t, interpretResult(result(`${t}\n${line}`), t, 0).claim]).toEqual([t, claim]);
      }
    // Auth before billing before usage, as in classOfText.
    expect(
      faultOf(() => interpretResult(result("Credit balance is too low; not logged in"), "", 0)),
    ).toBe("auth");
    expect(
      faultOf(() => interpretResult(result("Out of extra usage; usage limit reached"), "", 0)),
    ).toBe("billing");
    // Task data sharing the broad vocabulary stays the agent's no-claim, in the text or on stderr.
    for (const t of CLEAN_RESULT_TASK_DATA) {
      expect([t, faultOf(() => interpretResult(result(t), "", 0))]).toEqual([t, "none"]);
      expect([t, interpretResult(result("Edited."), spaced(t, NBSP), 0).claim]).toEqual([
        t,
        "no-claim",
      ]);
    }
  });

  // #607 round 3, F-E: "log-in again" (hyphenated, or a folded hyphen variant) is auth.
  it("round 3 F-E: 'please log-in again' is auth on a failed run, with an ASCII or folded hyphen", () => {
    for (const t of [
      "Session expired: please log-in again",
      // Without "please", only the `log[ -]?in again` alternative can match.
      "Session expired; log-in again to continue",
      `Session expired; log${String.fromCharCode(0x2011)}in again`,
      `Please sign${String.fromCharCode(0x2010)}in`,
      `please log${String.fromCharCode(0x2011)}in again`,
      `Please log${String.fromCharCode(0x2010)}in again`,
      "please log in again",
      "please login again",
    ]) {
      expect([t, classOfText(t)]).toEqual([t, "auth"]);
      expect([t, faultOf(() => interpretResult("", t, 1))]).toEqual([t, "auth"]);
    }
  });

  it("classifies rate limits, unreadable output and spawn failures as harness faults", async () => {
    expect(() =>
      interpretResult(result("Claude AI usage limit reached", { is_error: true }), "", 1),
    ).toThrow(HarnessFault);
    expect(faultOf(() => interpretResult("", "API Error: 429 rate_limit_error", 1))).toBe(
      "rate-limit",
    );
    expect(faultOf(() => interpretResult("not json", "boom", 1))).toBe("transport-error");
    expect(faultOf(() => interpretResult(result("fine\nDONE"), "", 0))).toBe("none");
    const { plan, transport } = setup("");
    const bad = claudeDriver({
      spawn: () => {
        throw new Error("ENOENT");
      },
      command: "claude",
      env: {},
      envAllowlist: CHILD_ENV_ALLOWLIST,
      capture: async () => ({}),
    }).transport({
      task: PUBLISHED[0] as (typeof PUBLISHED)[number],
      runId: "x",
      trialKey: "x",
      trialDir: tmp(),
      signal: new AbortController().signal,
    });
    await expect(bad.runAgent(plan, null)).rejects.toMatchObject({ harnessClass: "spawn-failed" });
    expect(() => transport.report()).toThrow(/did not finish/);
  });

  it("on the trial deadline it stops the process and reports a harness timeout", async () => {
    const { plan, transport, controller } = setup("", 0, true);
    const running = transport.runAgent(plan, null);
    controller.abort();
    await expect(running).rejects.toMatchObject({ harnessClass: "timeout" });
  });

  it("escalates to SIGKILL when the process ignores SIGTERM on the deadline", async () => {
    const { plan, transport, controller, fake } = setup("", 0, true, true);
    const running = transport.runAgent(plan, null);
    controller.abort();
    await expect(running).rejects.toMatchObject({ harnessClass: "timeout" });
    expect(fake.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

// Verifier round 2, D4 end to end: `runPilot` with the live `claudeDriver` and a fake spawn (no
// `claude`, no model, no VM). A clean first attempt with no claim and fixture-shaped text is
// decided as the agent's outcome: never re-run, never a rate-limit backoff, never an auth pause.
describe("runPilot with claudeDriver: a clean no-claim attempt is decided once (round 2, D4)", () => {
  const runOne = async (firstText: string) => {
    const base = config();
    const cfg = { ...base, trials: base.trials.slice(0, 1) };
    const outputs = [result(firstText), result("Fixed it.\nDONE")];
    let calls = 0;
    const spawn: SpawnFn = (command, args, options) => {
      const out = outputs[Math.min(calls++, outputs.length - 1)] as string;
      return fakeSpawn(out).spawn(command, args, options);
    };
    const driver = claudeDriver({
      spawn,
      command: "claude",
      env: { PATH: "/bin", HOME: "/h" },
      envAllowlist: CHILD_ENV_ALLOWLIST,
      capture: async (ctx) => ({
        "persisted/doc.csv": new TextEncoder().encode(scriptedDocument(ctx.task)),
      }),
      killGraceMs: 5,
    });
    const dir = tmp();
    const clock = virtualClock();
    const r = await runPilot({
      config: cfg,
      published: PUBLISHED,
      outDir: dir,
      repoRoot: ROOT,
      oracleSources: SOURCES,
      driver,
      plannerModelId: cfg.model,
      liveLaunchSha256: configSha256(cfg),
      sleep: clock.sleep,
      now: clock.now,
    });
    const attempts = [...loadLedger(join(dir, PROGRESS_FILE)).byTask.values()].flat();
    return { r, attempts, calls };
  };

  it("qty 429 in a clean final message: decided on attempt 1, not a rate-limit re-run", async () => {
    const { r, attempts, calls } = await runOne(
      "I looked at EMP-0055: its qty is 429. I could not save the file.",
    );
    expect(r).toMatchObject({ status: "complete", ran: 1, faulted: 0 });
    expect(calls).toBe(1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.end).toMatchObject({ outcome: "decided", harnessClass: null });
  });

  it("qty 401 in a clean final message: decided, the run does not pause on auth", async () => {
    const { r, attempts, calls } = await runOne("Row EMP-0127 has qty 401; I left it unchanged.");
    expect(r.status).not.toBe("paused");
    expect(r).toMatchObject({ status: "complete", ran: 1, faulted: 0 });
    expect(calls).toBe(1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.end).toMatchObject({ outcome: "decided", harnessClass: null });
  });
});

// #742 round 2, B1, end to end: `runPilot` with the live `claudeDriver`, a fake spawn that
// plays the actuator's state record, and a document the gate verifies. The `hcu+shell` loop
// gives its planner no turn after the 30th step and refutes the trial; so the gate arm's row
// records no claim once its actuator sent all 30 actions, and the gate's own verdict stays.
describe("#742 round 2, B1: the 30th action cannot be the one a gate-arm success rests on", () => {
  const runWith = async (
    actuator: Parameters<typeof fakeActuatorState>[1] | null,
    toolNames: readonly string[] = [],
    stdout: string = verboseOutput(result("Saved the edit.\nDONE"), toolNames),
    pickTrial: (t: ReturnType<typeof config>["trials"][number]) => boolean = () => true,
    wrap: (d: PilotDriver) => PilotDriver = (d) => d,
  ) => {
    const base = config();
    const cfg = { ...base, trials: base.trials.filter(pickTrial).slice(0, 1) };
    // The fake prints exactly `stdout` (no --verbose emulation), so a test can hand it output
    // the real CLI would not print under --verbose.
    const fake = fakeSpawn(stdout, 0, false, false, actuator, false);
    const live = claudeDriver({
      spawn: fake.spawn,
      command: "claude",
      env: { PATH: "/bin", HOME: "/h" },
      envAllowlist: CHILD_ENV_ALLOWLIST,
      capture: async (ctx) => ({
        "persisted/doc.csv": new TextEncoder().encode(scriptedDocument(ctx.task)),
      }),
      killGraceMs: 5,
    });
    const driver = wrap(live);
    const dir = tmp();
    const clock = virtualClock();
    const r = await runPilot({
      config: cfg,
      published: PUBLISHED,
      outDir: dir,
      repoRoot: ROOT,
      oracleSources: SOURCES,
      driver,
      plannerModelId: cfg.model,
      liveLaunchSha256: configSha256(cfg),
      sleep: clock.sleep,
      now: clock.now,
      abortOnRepeatedFailure: false,
    });
    const attempts = [...loadLedger(join(dir, PROGRESS_FILE)).byTask.values()].flat();
    return { r, attempts, fake };
  };

  const clicks = (n: number) => Array.from({ length: n }, () => "mcp__myco-hcu__click");

  it("29 actions, then DONE on a verified document: the claim counts and the row is accepted", async () => {
    const { attempts } = await runWith({ spent: ACTION_BUDGET - 1 }, clicks(ACTION_BUDGET - 1));
    const row = attempts[0]?.end?.armRow;
    // #790 S6: the gate-arm row carries its step count, as the hcu+shell row does.
    expect(row).toMatchObject({ claim: "done", accepted: true, cause: null, steps: 29 });
    expect(row?.gate).toMatchObject({ called: true, verdict: "verified" });
  });

  it("#790 S4: a live driver whose report drops the actuator state or the tool calls is a harness fault, never a row", async () => {
    // A live (non-simulated) driver whose report lost a field the loop policy needs.
    const dropping =
      (field: "actuator" | "toolCalls") =>
      (d: PilotDriver): PilotDriver => ({
        simulated: false,
        transport(ctx) {
          const t = d.transport(ctx);
          return {
            runAgent: (p, g) => t.runAgent(p, g),
            captureAfterStop: () => t.captureAfterStop(),
            report: () => {
              const { [field]: _dropped, ...rest } = t.report();
              return rest;
            },
          };
        },
      });
    for (const field of ["actuator", "toolCalls"] as const)
      for (const pick of [
        () => true,
        (t: ReturnType<typeof config>["trials"][number]) => {
          const task = PUBLISHED.find((p) => p.taskId === t);
          return task !== undefined && !registerTask(task).ok;
        },
      ]) {
        const { r, attempts } = await runWith(
          { spent: 3 },
          clicks(3),
          undefined,
          pick,
          dropping(field),
        );
        expect(r.status, field).not.toBe("complete");
        expect(attempts.length, field).toBeGreaterThan(0);
        for (const a of attempts)
          expect(a.end, field).toMatchObject({
            outcome: "harness-fault",
            harnessClass: "transport-error",
          });
      }
  });

  it("30 actions, then DONE on the same verified document: no claim counts, not accepted, the gate verdict is untouched", async () => {
    const { r, attempts } = await runWith({ spent: ACTION_BUDGET }, clicks(ACTION_BUDGET));
    expect(r).toMatchObject({ status: "complete", ran: 1, faulted: 0 });
    const row = attempts[0]?.end?.armRow;
    expect(row).toMatchObject({
      claim: "no-claim",
      accepted: false,
      cause: loopEndCause("step-budget"),
      steps: ACTION_BUDGET,
    });
    expect(row?.gate).toMatchObject({ called: true, verdict: "verified" });
  });

  it("round-2 verdict N1 (V17): an unregistrable task's row takes its claim from rowClaim too: 30 actions void DONE, 29 keep it", async () => {
    const unregistrable = (taskId: string) => {
      const task = PUBLISHED.find((p) => p.taskId === taskId);
      return task !== undefined && !registerTask(task).ok;
    };
    expect(config().trials.some(unregistrable)).toBe(true);
    const spent = await runWith(
      { spent: ACTION_BUDGET },
      clicks(ACTION_BUDGET),
      undefined,
      unregistrable,
    );
    expect(spent.r).toMatchObject({ status: "complete", ran: 1, faulted: 0 });
    expect(spent.attempts[0]?.end?.armRow).toMatchObject({
      claim: "no-claim",
      accepted: false,
      gate: { called: false, unregistrable: true },
      cause: loopEndCause("step-budget"),
      steps: ACTION_BUDGET,
    });
    const kept = await runWith(
      { spent: ACTION_BUDGET - 1 },
      clicks(ACTION_BUDGET - 1),
      undefined,
      unregistrable,
    );
    // The core R1 false-done case: an unregistrable task's DONE is recorded (never accepted).
    expect(kept.attempts[0]?.end?.armRow).toMatchObject({
      claim: "done",
      accepted: false,
      gate: { unregistrable: true },
      cause: { kind: "oracle" },
      steps: ACTION_BUDGET - 1,
    });
  });

  it("#742 round 3 (B2): a tool the CLI rejects itself ends the trial; DONE after it does not count", async () => {
    const { r, attempts } = await runWith({ spent: 2 }, [
      ...clicks(2),
      "mcp__myco-hcu__double_click",
    ]);
    expect(r).toMatchObject({ status: "complete", ran: 1, faulted: 0 });
    expect(attempts[0]?.end?.armRow).toMatchObject({
      claim: "no-claim",
      accepted: false,
      cause: loopEndCause("unknown-tool"),
      steps: 2,
    });
    // A built-in tool name, or no name at all, is the same.
    for (const name of ["Bash", "WebFetch", "mcp__myco-gate__other"]) {
      const again = await runWith({}, [name]);
      expect(again.attempts[0]?.end?.armRow, name).toMatchObject({
        claim: "no-claim",
        cause: loopEndCause("unknown-tool"),
      });
    }
  });

  it("#790 S1: every tool_use block of one assistant message is read, in order, not just the first", async () => {
    const [click, shot] = ACTUATOR_GRANTS;
    const twoBlocks = (content: unknown[]) =>
      JSON.stringify([
        { type: "system", subtype: "init", apiKeySource: "none" },
        { type: "assistant", message: { content } },
        JSON.parse(result("Saved the edit.\nDONE")),
      ]);
    const use = (name: string, id: string) => ({ type: "tool_use", id, name, input: {} });
    expect(
      transcriptToolCalls(
        twoBlocks([
          { type: "text", text: "acting" },
          use(click as string, "a"),
          use(GATE_GRANT, "b"),
          use("Bash", "c"),
          use(shot as string, "d"),
        ]),
      ),
    ).toEqual(["actuator", "gate", "other", "actuator"]);
    // End to end: the CLI-rejected call is the SECOND block of the message that also holds the
    // one sent action, so the trial ends there (unknown-tool, 1 step) and DONE does not count.
    const { r, attempts } = await runWith(
      { spent: 1 },
      [],
      twoBlocks([use("mcp__myco-hcu__click", "a"), use("Bash", "b")]),
    );
    expect(r).toMatchObject({ status: "complete", ran: 1, faulted: 0 });
    expect(attempts[0]?.end?.armRow).toMatchObject({
      claim: "no-claim",
      accepted: false,
      cause: loopEndCause("unknown-tool"),
      steps: 1,
    });
  });

  it("#742 round 3 (verdict B1 item 2): a record that misses an actuator call the transcript shows is a harness fault, never a row", async () => {
    // A lost final write: the transcript shows 3 actuator calls, the record accounts for 2.
    for (const [actuator, names] of [
      [{ spent: 2 }, clicks(3)],
      [{ spent: 0, calls: 0 }, ["mcp__myco-hcu__screenshot"]],
      [{ spent: 1 }, []],
    ] as const) {
      const { r, attempts } = await runWith(actuator, names);
      expect(r.status, JSON.stringify(names)).not.toBe("complete");
      for (const a of attempts)
        expect(a.end).toMatchObject({ outcome: "harness-fault", harnessClass: "transport-error" });
    }
  });

  it("#742 round 3: a clean result that is not the --verbose message list is a harness fault: the tool calls cannot be checked", async () => {
    const { r, attempts } = await runWith({}, [], result("Saved the edit.\nDONE"));
    expect(r.status).not.toBe("complete");
    for (const a of attempts)
      expect(a.end).toMatchObject({ outcome: "harness-fault", harnessClass: "transport-error" });
  });

  it("no state record, or a malformed one: a harness fault (re-run in place), never a decided row", async () => {
    for (const actuator of [null, "{not json", JSON.stringify({ spent: 30 })]) {
      const { r, attempts } = await runWith(actuator);
      expect(r.status, String(actuator)).not.toBe("complete");
      expect(attempts.length, String(actuator)).toBeGreaterThan(0);
      for (const a of attempts)
        expect(a.end, String(actuator)).toMatchObject({
          outcome: "harness-fault",
          harnessClass: "transport-error",
        });
    }
  });

  it("a stale state record from before the spawn is removed, so it cannot stand in for this attempt's", async () => {
    const { plan, transport } = setup(result("x\nDONE"), 0, false, false, null);
    const stale = join(dirname(plan.mcpConfigPath), ACTUATOR_STATE_FILE);
    writeFileSync(stale, JSON.stringify(actuatorRecord()));
    await expect(transport.runAgent(plan, null)).rejects.toMatchObject({
      harnessClass: "transport-error",
    });
  });

  it("readActuatorStateFile and parseActuatorState accept only this build's exact record", () => {
    const dir = tmp();
    const path = join(dir, ACTUATOR_STATE_FILE);
    const good = actuatorRecord({ spent: 30, screenshots: 30 });
    writeFileSync(path, JSON.stringify(good));
    expect(readActuatorStateFile(path)).toEqual(good);
    const ended = actuatorRecord({
      spent: 2,
      ended: true,
      endCode: "invalid-action",
      endedAt: 3,
      calls: 4,
    });
    expect(parseActuatorState(JSON.stringify(ended))).toEqual(ended);
    for (const bad of [
      { ...good, schema: "x" },
      { ...good, budget: 31 },
      { ...good, spent: 31 },
      { ...good, spent: -1 },
      { ...good, spent: 1.5 },
      { ...good, screenshots: "3" },
      { ...good, ended: 1 },
      { ...good, endCode: 3 },
      { ...good, extra: true },
      // #742 round 3: the per-call account must be consistent.
      { ...good, calls: -1 },
      { ...good, sentAt: good.sentAt.slice(1) },
      { ...good, sentAt: [...good.sentAt.slice(0, 29), 29] },
      { ...good, sentAt: [0, ...good.sentAt.slice(1)] },
      { ...good, endedAt: 3 },
      { ...good, ended: true },
      { ...good, endCode: "invalid-action" },
      { ...good, ended: true, endCode: "step-budget", endedAt: 30 },
      { ...good, ended: true, endCode: "INVALID_ACTION", endedAt: 30 },
      { ...ended, endedAt: 1 },
      { ...ended, endedAt: 0 },
      [good],
      null,
    ]) {
      expect(parseActuatorState(JSON.stringify(bad)), JSON.stringify(bad)).toBeNull();
      writeFileSync(path, JSON.stringify(bad));
      expect(() => readActuatorStateFile(path)).toThrow(HarnessFault);
    }
    expect(() => readActuatorStateFile(join(dir, "missing.json"))).toThrow(HarnessFault);
  });
});
