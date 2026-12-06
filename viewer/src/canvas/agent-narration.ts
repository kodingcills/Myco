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
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/@<>"']+@/gi, `$1${redacted}@`)
    .replace(
      /\b(?:sk[-_]|rk_(?:live|test)_|pk_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|npm_|pypi-|hf_|AIza|AKIA|ASIA|ya29\.)[a-zA-Z\d_-]{8,}(?:\r?\n[ \t]*[a-zA-Z\d_-]{8,})*/g,
      redacted,
    )
    .replace(
      /\beyJ[a-zA-Z\d_-]*(?:\r?\n[ \t]*[a-zA-Z\d_-]+)*(?:\.[a-zA-Z\d_-]*(?:\r?\n[ \t]*[a-zA-Z\d_-]+)*){2}/g,
      redacted,
    )
    .replace(
      /((?<![\w-])(?:["']?(?:key|api[_-]?key|(?:[a-z\d]+[_-])*(?:token|secret|password|pass|passwd)|(?:aws[_-]?)?secret[_-]?access[_-]?key|authtoken|pgpassword)["']?)\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:\[redacted\]|[^\s&'"<>}[\]])+(?<![,;]))/gi,
      `$1${redacted}`,
    )
    .replace(
      /(\bauthorization["']?\s*[:=]\s*["']?(?:basic|token)[ \t]+|\bbearer[ \t]+)[a-z\d._~+/-]+(?:\r?\n[ \t]*[a-z\d._~+/-]{8,})*=*/gi,
      `$1${redacted}`,
    )
    .replace(/[a-f\d]{32,}/gi, redacted)
    .replace(/[a-z\d_+/-]{28,}={0,2}/gi, (candidate, start: number, input: string) => {
      const before = input[start - 1] ?? "";
      // Keep recognizable filesystem roots without treating arbitrary slashes as paths.
      if (
        before === "\\" ||
        /^\/(?:tmp|var|home|Users|private|opt|usr|etc|mnt|Volumes)\//.test(candidate)
      )
        return candidate;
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
      return [];
    });
  }
  if (event.type === "item.completed") {
    const item = record(event.item);
    if (item?.type === "agent_message") return block("message", item.text);
    if (item?.type === "reasoning") return block("summary", item.text);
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
