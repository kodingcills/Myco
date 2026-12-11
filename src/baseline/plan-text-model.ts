/**
 * The text-only Messages client behind `myco plan propose` (capability track V, #1224, slice 6).
 *
 * One call per proposal: `count_tokens`, then one `POST /v1/messages` with the plan prompt as
 * a single text block. It lives outside `src/planner/` (lead ruling 2) so the planner stays
 * network-free under `test/planner/propose.test.ts`; `LiveProposer` takes it injected.
 *
 * It mirrors the baseline `createPlanner` (`planner.ts`, unchanged) where they overlap: the
 * same model (`SONNET`, imported), `redirect: "error"`, a timeout, the frozen short-context
 * rates, the same provider error-type allowlist and the same key scrub. It differs in its own
 * caps (input 5,000 and output 2,048 tokens, lead ruling 4), and in having no fallback, no
 * retry and no environment read: the key is passed in.
 *
 * Every failure is a `PlanTextModelFailure` that carries the cost it can prove. A failure
 * that proves none (a transport fault, an HTTP error, a body or usage that cannot be checked)
 * carries `undefined`, and the caller books the full reservation.
 */
import { SONNET } from "./planner.ts";

export const PLAN_TEXT_MAX_INPUT = 5_000;
export const PLAN_TEXT_MAX_OUTPUT = 2_048;
/** The worst-case call in integer microdollars: 2 µ$ per input and 10 µ$ per output token. */
export const PLAN_TEXT_MAX_CALL_MICROS = PLAN_TEXT_MAX_INPUT * 2 + PLAN_TEXT_MAX_OUTPUT * 10;
const MESSAGES_URL = "https://api.anthropic.com/v1/messages";

/** Copied from `planner.ts` (kept byte-identical there): see its comment for why. */
const PROVIDER_ERROR_TYPES = new Set([
  "invalid_request_error",
  "authentication_error",
  "billing_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "rate_limit_error",
  "api_error",
  "overloaded_error",
  "timeout_error",
  "available_tools_limit_exceeded",
  "claude_code_key_creator_not_member",
  "claude_code_version_too_old",
  "cmek_key_disabled",
  "cmek_key_network_blocked",
  "cmek_key_unreachable",
  "compaction_block_ambiguous",
  "compaction_block_misplaced",
  "compaction_content_mismatch",
  "compaction_incomplete_turn",
  "compaction_nothing_to_summarize",
  "compaction_signature_invalid",
  "compaction_too_many_tool_references",
  "compaction_tool_changes_mismatch",
  "compaction_unavailable",
  "contract_spend_limit_reached",
  "enforced_spend_limit_reached",
  "image_dimensions_too_large",
  "linked_organization_billing_unavailable",
  "linked_organization_spend_limit_reached",
  "organization_on_hold",
  "ramp_limit_exceeded",
  "request_body_encoding_invalid",
  "request_body_encoding_unsupported",
  "request_body_too_large_after_decoding",
  "skill_read_blocked_undecryptable",
  "thread_already_continued",
  "thread_continue_in_flight",
  "thread_fingerprint_mismatch",
  "thread_not_found",
  "thread_unsupported_request",
  "tool_name_conflict",
  "tool_reference_unresolved",
  "user_profile_billing_not_authorized",
  "user_profile_not_billable",
  "user_profile_required",
]);

/**
 * Copied from `planner.ts`: drop the key, key-shaped strings, header values and blobs. The
 * line and paragraph separators are spelled `\p{Zl}\p{Zp}` here (same characters).
 */
export function scrubProviderMessage(message: string, key: string): string {
  return (
    message
      .replaceAll(key, "[redacted]")
      .replace(/\bsk-ant-[a-z0-9_-]*/gi, "[redacted]")
      .replace(
        /["']?(?:[\w-]*api[-_]?key|authorization|proxy-authorization|cookie|set-cookie|anthropic-version|anthropic-beta|content-type)["']?\s*[:=][^\r\n]*(?:(?:\r\n|\r|\n)[ \t]+[^\r\n]*)*/gi,
        "[redacted header]",
      )
      .replace(/\b(?:Bearer|Basic)[ \t]+[^\s,;"']+/gi, "[redacted]")
      .replace(/[A-Za-z0-9+/]{128,}={0,2}/g, "[redacted data]")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal controls from provider diagnostics.
      .replace(/[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}]+/gu, " ")
      .trim()
      .slice(0, 300)
  );
}

/** A call that gave no usable reply. `costMicros` is the cost it proves, or undefined. */
export class PlanTextModelFailure extends Error {
  constructor(
    message: string,
    readonly costMicros?: number,
  ) {
    super(message);
    this.name = "PlanTextModelFailure";
  }
}

/** One prompt in, the reply's raw text and its proven cost out. */
export interface PlanTextModel {
  complete(prompt: string): Promise<{ readonly text: string; readonly costMicros: number }>;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const count = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;

/** The client, over `request`, with `key` sent as `x-api-key` and nowhere else. */
export function createPlanTextModel(
  key: string,
  request: typeof fetch = fetch,
  timeoutMs = 60_000,
): PlanTextModel {
  if (key === "") throw new PlanTextModelFailure("the plan text model needs a key", 0);

  async function post(url: string, body: object): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await request(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      });
    } catch {
      // A request exception may quote credentials: report none of it.
      throw new PlanTextModelFailure("transport failure");
    }
    if (!response.ok) {
      let errorType = "unknown error type";
      let detail = "";
      try {
        const { type, message } = record(record(await response.json()).error);
        if (typeof type === "string" && PROVIDER_ERROR_TYPES.has(type)) errorType = type;
        if (response.status === 400 && typeof message === "string")
          detail = scrubProviderMessage(message, key);
      } catch {
        // Keep the status when the error body cannot be decoded.
      }
      throw new PlanTextModelFailure(
        `HTTP ${response.status} (${errorType})${detail ? `: ${detail}` : ""}`,
      );
    }
    try {
      return record(await response.json());
    } catch {
      throw new PlanTextModelFailure("invalid JSON");
    }
  }

  return {
    async complete(prompt) {
      const message = {
        model: SONNET,
        messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      };
      const counted = (await post(`${MESSAGES_URL}/count_tokens`, message)).input_tokens;
      if (!count(counted, PLAN_TEXT_MAX_INPUT - 1_000) || counted === 0)
        throw new PlanTextModelFailure("the prompt's token count is missing or over the cap");
      const data = await post(MESSAGES_URL, { ...message, max_tokens: PLAN_TEXT_MAX_OUTPUT });
      const usage = record(data.usage);
      if (
        !count(usage.input_tokens, PLAN_TEXT_MAX_INPUT) ||
        !count(usage.output_tokens, PLAN_TEXT_MAX_OUTPUT) ||
        usage.cache_creation_input_tokens ||
        usage.cache_read_input_tokens
      )
        throw new PlanTextModelFailure("missing, invalid, or out-of-bounds token usage");
      const costMicros = usage.input_tokens * 2 + usage.output_tokens * 10;
      // A reply cut at the ceiling is partial: never parsed as a plan. Its cost is known.
      if (data.stop_reason === "max_tokens")
        throw new PlanTextModelFailure(
          `the reply was truncated at max_tokens=${PLAN_TEXT_MAX_OUTPUT}`,
          costMicros,
        );
      if (data.stop_reason !== "end_turn")
        throw new PlanTextModelFailure("the reply did not end its turn", costMicros);
      const blocks = Array.isArray(data.content) ? data.content.map(record) : [];
      const texts = blocks.filter((block) => block.type === "text").map((block) => block.text);
      if (texts.length !== 1 || typeof texts[0] !== "string")
        throw new PlanTextModelFailure("the reply is not exactly one text block", costMicros);
      if (texts[0].includes(key))
        throw new PlanTextModelFailure("the reply quotes the key; it is dropped", costMicros);
      return { text: texts[0], costMicros };
    },
  };
}
