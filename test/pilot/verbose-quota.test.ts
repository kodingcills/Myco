/**
 * #604 N1: under `--verbose` output, subscription-quota wording that appears ONLY in the
 * assistant message content (not in the result text, `errors[]` or stderr) still stops the run
 * as `usage-limit` on a run that did not complete normally: it is refined from a structured
 * transient limit, and it decides an unmapped or missing structured class. Only the numberless
 * usage vocabulary reads the assistant content; the broad auth / billing / transient vocabulary
 * never does, and a clean result with a claim line is never reclassified.
 *
 * `interpretResult` is the single classifier both pilot launches (R1 and A/B) reach through
 * `claudeDriver`; `classOfUncleanRun` is the hcu+shell arm's shared rule. No `claude`, no model.
 */
import { describe, expect, it } from "vitest";
import {
  assistantText,
  classOfFailure,
  classOfUncleanRun,
  HarnessFault,
  interpretResult,
  PILOT_MODEL,
} from "../../src/pilot/claude-cli.ts";
import { NBSP, spaced, USAGE_LIMIT_PHRASES, ZWSP } from "./quota-wording.ts";

/** A `--verbose` message array: init, one assistant message with `blocks`, then `result`. */
function verbose(blocks: unknown, result: Record<string, unknown>): string {
  return JSON.stringify([
    { type: "system", subtype: "init", apiKeySource: "none", model: PILOT_MODEL },
    { type: "assistant", message: { content: blocks } },
    { type: "result", ...result },
  ]);
}
const text = (t: string) => [{ type: "text", text: t }];

/** The run's errored shapes; none carries quota wording outside the assistant content. */
const ERRORED: readonly (readonly [string, Record<string, unknown>, number, string])[] = [
  [
    "structured rate_limit on the result",
    { subtype: "success", is_error: true, error: "rate_limit", result: "" },
    1,
    "rate-limit",
  ],
  [
    "api_error_status 429",
    { subtype: "success", is_error: true, api_error_status: 429, result: "API Error" },
    1,
    "rate-limit",
  ],
  [
    "structured overloaded",
    { subtype: "error_during_execution", is_error: true, error: "overloaded" },
    1,
    "rate-limit",
  ],
  [
    "an unmapped status 500",
    { subtype: "success", is_error: true, api_error_status: 500, result: "API Error" },
    1,
    "error-result",
  ],
  [
    "no structured class, is_error",
    { subtype: "error_during_execution", is_error: true, result: "" },
    1,
    "error-result",
  ],
  [
    "a success result at a non-zero exit",
    { subtype: "success", is_error: false, result: "x" },
    1,
    "error-result",
  ],
];

const faultOf = (stdout: string, stderr = "", code: number | null = 1): string => {
  try {
    interpretResult(stdout, stderr, code);
  } catch (e) {
    if (e instanceof HarnessFault) return e.harnessClass;
    throw e;
  }
  return "no fault";
};

describe("#604 N1: quota wording only in the verbose assistant content", () => {
  for (const [name, result, code, without] of ERRORED) {
    it(`${name}: is ${without} without quota wording`, () => {
      expect(faultOf(verbose(text("working on the sheet"), result), "", code)).toBe(without);
    });
    it(`${name}: every usage phrase in the assistant content stops as usage-limit`, () => {
      for (const phrase of USAGE_LIMIT_PHRASES) {
        expect(faultOf(verbose(text(phrase), result), "", code), phrase).toBe("usage-limit");
        // Folded forms too (NBSP, ZWSP), as every other path.
        expect(faultOf(verbose(text(spaced(phrase, NBSP)), result), "", code)).toBe("usage-limit");
        expect(faultOf(verbose(text(spaced(phrase, ZWSP)), result), "", code)).toBe("usage-limit");
        // A string `content`, not blocks.
        expect(faultOf(verbose(phrase, result), "", code)).toBe("usage-limit");
      }
    });
  }

  it("transient wording in stderr plus quota in the assistant content is usage-limit (quota wins)", () => {
    const result = { subtype: "error_during_execution", is_error: true, result: "" };
    expect(faultOf(verbose(text("weekly limit reached"), result), "429 Too Many Requests")).toBe(
      "usage-limit",
    );
    expect(faultOf(verbose(text("ok"), result), "429 Too Many Requests")).toBe("rate-limit");
  });

  it("auth or billing in the run's own text still wins over quota in the assistant content", () => {
    const result = { subtype: "error_during_execution", is_error: true, result: "" };
    expect(faultOf(verbose(text("weekly limit reached"), result), "Please run /login")).toBe(
      "auth",
    );
    expect(
      faultOf(verbose(text("weekly limit reached"), result), "Credit balance is too low"),
    ).toBe("billing");
    expect(
      faultOf(
        verbose(text("weekly limit reached"), {
          ...result,
          error: "authentication_failed",
        }),
      ),
    ).toBe("auth");
  });

  it("the broad auth / billing / transient vocabulary never reads the assistant content", () => {
    const result = { subtype: "error_during_execution", is_error: true, result: "" };
    for (const agentText of [
      "qty 401, 403 and 429 updated",
      "billing address fixed; quota column; credential field cleared; forbidden",
      "rate limit table; too many requests sheet; overloaded",
      "Please run /login",
    ])
      expect(faultOf(verbose(text(agentText), result)), agentText).toBe("error-result");
  });

  it("tool_use and tool_result blocks are not assistant text", () => {
    const result = { subtype: "error_during_execution", is_error: true, result: "" };
    const blocks = [
      { type: "tool_use", id: "t1", name: "x", input: { text: "usage limit reached" } },
      { type: "tool_result", tool_use_id: "t1", content: "weekly limit reached" },
    ];
    expect(faultOf(verbose(blocks, result))).toBe("error-result");
    expect(assistantText([{ type: "assistant", message: { content: blocks } }])).toBe("");
    // #890 N1-7 variant: a non-text block that carries a `text` field is still not read.
    const withText = [
      { type: "tool_use", id: "t2", name: "x", input: {}, text: "weekly limit reached" },
    ];
    expect(faultOf(verbose(withText, result))).toBe("error-result");
    expect(assistantText([{ type: "assistant", message: { content: withText } }])).toBe("");
    // A user message's text is not assistant text either.
    expect(
      assistantText([{ type: "user", message: { content: text("usage limit reached") } }]),
    ).toBe("");
  });

  it("a clean result with a claim line is the agent's outcome, whatever the assistant content says", () => {
    const clean = { subtype: "success", is_error: false, result: "updated\nDONE" };
    const r = interpretResult(verbose(text("weekly limit reached"), clean), "", 0);
    expect(r.claim).toBe("done");
    const notDone = { subtype: "success", is_error: false, result: "x\nNOT DONE" };
    expect(interpretResult(verbose(text("usage limit reached"), notDone), "", 0).claim).toBe(
      "not-done",
    );
  });

  it("#890 VF-7: with no result event, quota wording read from the parsed assistant text stops as usage-limit", () => {
    // The run's stdout escapes each NBSP as ` ` (valid JSON), so only the parsed assistant
    // text holds the wording with its spaces; the raw stdout does not.
    for (const phrase of USAGE_LIMIT_PHRASES) {
      const messages = [
        { type: "system", subtype: "init", apiKeySource: "none", model: PILOT_MODEL },
        { type: "assistant", message: { content: text(spaced(phrase, NBSP)) } },
      ];
      const stdout = JSON.stringify(messages).replaceAll(NBSP, "\\u00a0");
      expect(stdout).not.toContain(NBSP);
      expect(classOfUncleanRun(messages, null, stdout, "", 1), phrase).toBe("usage-limit");
    }
    // Without the wording, a run with no result event is a transport error, as before.
    const plain = [{ type: "assistant", message: { content: text("working") } }];
    expect(classOfUncleanRun(plain, null, JSON.stringify(plain), "", 1)).toBe("transport-error");
  });

  it("classOfUncleanRun (the hcu+shell arm's rule) refines the same way", () => {
    const messages = [
      { type: "assistant", message: { content: text("5-hour limit reached ∙ resets 3pm") } },
      { type: "result", subtype: "success", is_error: true, error: "rate_limit", result: "" },
    ];
    const result = messages[1] as Record<string, unknown>;
    expect(classOfUncleanRun(messages, result, "", "", 1)).toBe("usage-limit");
    expect(classOfFailure("rate-limit", "", "Opus limit reached")).toBe("usage-limit");
    expect(classOfFailure("rate-limit", "", "nothing")).toBe("rate-limit");
    expect(classOfFailure(null, "", "daily limit exceeded")).toBe("usage-limit");
    expect(classOfFailure(null, "", "nothing")).toBeNull();
    expect(classOfFailure("error-result", "", "usage_limit_reached")).toBe("usage-limit");
    expect(classOfFailure("billing", "", "usage limit reached")).toBe("billing");
  });
});
