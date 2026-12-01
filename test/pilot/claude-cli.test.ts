/**
 * TIF-268: `src/pilot/claude-cli.ts` is the dependency-free half of the pilot's headless
 * Claude Code transport, moved unchanged so the hcu+shell planner can reuse it without loading
 * the pilot runner (which reaches the gate and the grader). The old modules re-export it.
 */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as cli from "../../src/pilot/claude-cli.ts";
import * as transport from "../../src/pilot/claude-transport.ts";
import * as config from "../../src/pilot/config.ts";
import * as launch from "../../src/pilot/launch.ts";
import * as runner from "../../src/pilot/runner.ts";

describe("claude-cli", () => {
  it("has no runtime import at all (type-only imports are erased)", () => {
    const file = "src/pilot/claude-cli.ts";
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const runtime = source.statements.filter(
      (s) =>
        (ts.isImportDeclaration(s) && s.importClause?.isTypeOnly !== true) ||
        (ts.isExportDeclaration(s) && s.moduleSpecifier !== undefined && !s.isTypeOnly),
    );
    expect(runtime.map((s) => s.getText())).toEqual([]);
  });
  it("the pilot modules re-export the very same objects (one classifier, one fault class)", () => {
    expect(transport.interpretResult).toBe(cli.interpretResult);
    expect(transport.classOfText).toBe(cli.classOfText);
    expect(transport.classOfStatus).toBe(cli.classOfStatus);
    expect(transport.parseUsage).toBe(cli.parseUsage);
    expect(transport.parseClaim).toBe(cli.parseClaim);
    expect(transport.RATE_LIMIT_TEXT).toBe(cli.RATE_LIMIT_TEXT);
    expect(transport.AUTH_TEXT).toBe(cli.AUTH_TEXT);
    expect(runner.HarnessFault).toBe(cli.HarnessFault);
    // Round 4: main's #598 / #607 classifier, carried here by the merge.
    expect(runner.ApiKeyPathFault).toBe(cli.ApiKeyPathFault);
    expect(transport.classOfUncleanRun).toBe(cli.classOfUncleanRun);
    expect(transport.classOfClaimlessCleanResult).toBe(cli.classOfClaimlessCleanResult);
    expect(transport.namesUsageLimit).toBe(cli.namesUsageLimit);
    expect(transport.apiKeySourceProblem).toBe(cli.apiKeySourceProblem);
    expect(transport.rawApiKeySourceProblem).toBe(cli.rawApiKeySourceProblem);
    expect(launch.childEnv).toBe(cli.childEnv);
    expect(launch.subscriptionPreflight).toBe(cli.subscriptionPreflight);
    expect(launch.preflightRefusal).toBe(cli.preflightRefusal);
    expect(launch.API_CREDENTIAL_NAMES).toBe(cli.API_CREDENTIAL_NAMES);
    expect(config.PILOT_MODEL).toBe(cli.PILOT_MODEL);
    expect(config.CHILD_ENV_ALLOWLIST).toBe(cli.CHILD_ENV_ALLOWLIST);
  });
});

// #608 F3 (both arms): a torn or unparseable stream must not hide a non-`none` apiKeySource.
describe("an apiKeySource in output that does not parse (#608 F3)", () => {
  const init = (source: unknown) =>
    JSON.stringify({ type: "system", subtype: "init", apiKeySource: source, model: "m" });
  const resultEvent = (text: string) =>
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: text,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  // The main arm's `--verbose` array, cut off mid-way (a crash or a truncated pipe).
  const tornArray = (source: unknown) => `[${init(source)},${resultEvent("Edited.\nDONE")}`;
  const API_SOURCES = ["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key", "", "None"];

  it.each(API_SOURCES)("rawApiKeySourceProblem flags the source %j", (source) => {
    expect(cli.rawApiKeySourceProblem(tornArray(source))).toMatch(/apiKeySource other than/);
    // Spacing as a pretty-printer would write it.
    expect(cli.rawApiKeySourceProblem(`{ "apiKeySource" : ${JSON.stringify(source)} ,`)).not.toBe(
      null,
    );
  });
  it("flags a non-string value (it is never none), and a non-none key after a none one", () => {
    for (const v of [null, 0, true, {}, []])
      expect([v, cli.rawApiKeySourceProblem(tornArray(v))]).toEqual([v, expect.any(String)]);
    expect(cli.rawApiKeySourceProblem(`${init("none")}\n${init("ANTHROPIC_API_KEY")}`)).not.toBe(
      null,
    );
  });
  it("names the field only, never the source value", () => {
    const text = cli.rawApiKeySourceProblem(tornArray("SECRETISH-VALUE")) ?? "";
    expect(text).not.toContain("SECRETISH-VALUE");
    expect(text).toBe(cli.apiKeySourceProblem([{ apiKeySource: "x" }]));
  });
  it("passes the subscription's none, an escaped none, a key inside a string, and no key", () => {
    expect(cli.rawApiKeySourceProblem(tornArray("none"))).toBeNull();
    expect(cli.rawApiKeySourceProblem('{"apiKeySource":"n\\u006fne",')).toBeNull();
    // Task text that quotes the key sits inside a JSON string, so its quotes are escaped.
    const quoted = resultEvent('the log says {"apiKeySource":"ANTHROPIC_API_KEY"}');
    expect(quoted).toContain('\\"apiKeySource\\"');
    expect(cli.rawApiKeySourceProblem(`[${init("none")},${quoted}`)).toBeNull();
    expect(cli.rawApiKeySourceProblem("not json at all")).toBeNull();
    expect(cli.rawApiKeySourceProblem("")).toBeNull();
    // A value cut off mid-string is not readable: left to the call's own fault class.
    expect(cli.rawApiKeySourceProblem('[{"apiKeySource":"ANTHROPIC_AP')).toBeNull();
    expect(cli.rawApiKeySourceProblem('[{"apiKeySource":')).toBeNull();
  });
  it("interpretResult stops a torn stream that names an API key (ApiKeyPathFault)", () => {
    for (const source of API_SOURCES) {
      let caught: unknown;
      try {
        cli.interpretResult(tornArray(source), "", 0);
      } catch (error) {
        caught = error;
      }
      expect([source, caught instanceof cli.ApiKeyPathFault]).toEqual([source, true]);
    }
  });
  it("a torn stream that names none stays a transport error, not an API-key stop", () => {
    let caught: unknown;
    try {
      cli.interpretResult(tornArray("none"), "", 0);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(cli.HarnessFault);
    expect(caught).not.toBeInstanceOf(cli.ApiKeyPathFault);
    expect((caught as InstanceType<typeof cli.HarnessFault>).harnessClass).toBe("transport-error");
  });
  it("parsed output is still judged on its messages only (the raw scan is not applied)", () => {
    // Parsed: the key is inside the agent's text, not a message field: the agent's outcome.
    const parsed = `[${init("none")},${resultEvent('{"apiKeySource":"ANTHROPIC_API_KEY"}\nDONE')}]`;
    expect(cli.interpretResult(parsed, "", 0).claim).toBe("done");
    // A nested key is not a message's own field (`apiKeySourceProblem` reads top-level fields),
    // although the raw scan would flag it: parsed output never reaches the raw scan.
    const nested = `[${init("none")},${JSON.stringify({ type: "assistant", message: { apiKeySource: "x" } })},${resultEvent("Edited.\nDONE")}]`;
    expect(cli.rawApiKeySourceProblem(nested)).not.toBe(null);
    expect(cli.interpretResult(nested, "", 0).claim).toBe("done");
  });
});
