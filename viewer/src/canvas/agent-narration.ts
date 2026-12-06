export interface NarrationBlock {
  kind: "message" | "summary";
  text: string;
}

export interface NarrationStep {
  step: number;
  timestamp?: string;
  offset?: number;
  blocks: readonly NarrationBlock[];
}

const redacted = "[redacted]";

export function scrubNarration(text: string): string {
  return text
    .replace(
      /(\b(?:key|api[_-]?key|token|secret|password|[a-z][a-z\d_-]*[_-](?:key|token|secret|password))\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"<>]+)/gi,
      `$1${redacted}`,
    )
    .replace(/(\bbearer[ \t]+)[a-z\d._~+/-]+=*/gi, `$1${redacted}`)
    .replace(
      /\b(?:sk[-_]|rk_(?:live|test)_|pk_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|npm_|pypi-|hf_|AIza|AKIA|ASIA)[a-z\d_-]{8,}|\beyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+/gi,
      redacted,
    )
    .replace(/[a-z\d_+/-]{28,}={0,2}/gi, (candidate, start: number, input: string) => {
      const before = input[start - 1] ?? "";
      const after = input.slice(start + candidate.length, start + candidate.length + 2);
      if (/[\\.]/.test(before) || /^(?:\\|\.[a-z\d])/i.test(after) || candidate.startsWith("/")) {
        return candidate;
      }
      if (candidate.includes("/") && !/[+=]/.test(candidate)) return candidate;
      if (!/[a-z]/i.test(candidate) || !(/\d/.test(candidate) || /[A-Z]/.test(candidate))) {
        return candidate;
      }
      const counts = new Map<string, number>();
      for (const char of candidate) counts.set(char, (counts.get(char) ?? 0) + 1);
      let entropy = 0;
      for (const count of counts.values()) {
        const frequency = count / candidate.length;
        entropy -= frequency * Math.log2(frequency);
      }
      return entropy >= 3.75 ? redacted : candidate;
    });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function blocks(content: unknown, read: (block: Record<string, unknown>) => NarrationBlock[]) {
  return Array.isArray(content) ? content.flatMap((item) => read(record(item) ?? {})) : [];
}

function block(kind: NarrationBlock["kind"], text: unknown): NarrationBlock[] {
  return typeof text === "string" && text.trim() ? [{ kind, text }] : [];
}

/**
 * Read provider records stored as additive trace events with an explicit Myco step.
 * The step join comes from the trace, never from a provider turn number or line order.
 * Raw thinking, encrypted content, tool inputs/results and user messages are outside this projection.
 */
export function providerNarration(event: Record<string, unknown>): NarrationBlock[] {
  if (event.type === "assistant") {
    const message = record(event.message);
    if (message?.role !== "assistant") return [];
    return blocks(message.content, (part) => {
      if (part.type === "text") return block("message", part.text);
      if (part.type === "thinking_summary") return block("summary", part.summary ?? part.text);
      if (part.type === "thinking") return block("summary", part.summary);
      return [];
    });
  }
  if (event.type === "item.completed") {
    const item = record(event.item);
    if (item?.type === "agent_message") return block("message", item.text);
  }
  if (event.type === "response_item") {
    const item = record(event.payload);
    if (item?.type === "message" && item.role === "assistant") {
      return blocks(item.content, (part) =>
        part.type === "output_text" ? block("message", part.text) : [],
      );
    }
    if (item?.type === "reasoning") {
      return blocks(item.summary, (part) =>
        part.type === "summary_text" ? block("summary", part.text) : [],
      );
    }
  }
  return [];
}
