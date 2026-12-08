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

/** Local wall-clock time without milliseconds, e.g. "7:00:02 AM". */
export function formatNarrationTime(iso: string, locale?: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(locale, { timeStyle: "medium", timeZone }).format(new Date(iso));
}

const redacted = "[redacted]";
const jwt =
  /\beyJ[a-zA-Z\d_-]*(?:\r?\n[ \t]*[a-zA-Z\d_-]+)*(?:\.[a-zA-Z\d_-]*(?:\r?\n[ \t]*[a-zA-Z\d_-]+)*){2}/g;
const wordLikePathSegment =
  /^(?:[A-Z]?[a-z]{2,}\d*|[A-Za-z]?\d+)(?:[A-Z][a-z]{2,}\d*|[._-][A-Za-z\d]+)*$/;
const opaqueValue = /[a-z\d_+/-]{28,}={0,2}/gi;

export function scrubNarration(text: string): string {
  const prefixed = text
    .replace(/((?<![\w+.-])[+.-]*[a-z][a-z\d+.-]*:\/\/)[^\s/?#<>"']+@/gi, `$1${redacted}@`)
    .replace(
      /\b(?:sk[-_]|rk_(?:live|test)_|pk_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|npm_|pypi-|hf_|AIza|AKIA|ASIA|ya29\.)[a-zA-Z\d_-]{8,}(?:\r?\n[ \t]*[a-zA-Z\d_-]{8,})*/g,
      redacted,
    );
  // Skip wrapped-JWT matching on input that cannot contain its two separators.
  const dot = prefixed.indexOf(".");
  const withoutJwt =
    dot >= 0 && prefixed.indexOf(".", dot + 1) >= 0 ? prefixed.replace(jwt, redacted) : prefixed;
  return withoutJwt
    .replace(
      /((?<![\w-])["']?(?:(?:[a-z\d]+[_-])*(?:key|apikey|token|secret|password|pass|passwd)|(?:aws[_-]?)?secret[_-]?access[_-]?key|authtoken|pgpassword)["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:\[redacted\]|[^\s&'"<>}[\]])+(?<![,;]))/gi,
      `$1${redacted}`,
    )
    .replace(
      /(\bauthorization["']?\s*[:=]\s*["']?(?:basic|token)[ \t]+|\bbearer[ \t]+)[a-z\d._~+/-]+(?:\r?\n[ \t]*[a-z\d._~+/-]{8,})*=*/gi,
      `$1${redacted}`,
    )
    .replace(/[a-f\d]{32,}/gi, redacted)
    .replace(
      /(?:(?:(?:https?|file):\/\/(?:\[redacted\]@)?)|[a-z]:(?=\/))?[\w.+/-]+={0,2}/gi,
      (word, start: number, input: string) => {
        if (word.length < 28) return word;
        const before = input[start - 1];
        const authority = /^https?:\/\/(?:\[redacted\]@)?[^/]+/i.exec(word)?.[0];
        if (authority) {
          const path = word.slice(authority.length).replace(/[^/]+/g, (segment) => {
            const name = segment.endsWith(".") ? segment.slice(0, -1) : segment;
            return wordLikePathSegment.test(name)
              ? segment
              : segment.replace(opaqueValue, redactOpaqueValue);
          });
          return authority + path;
        }
        // Explicit credential rules above still apply inside paths and URLs. The
        // opaque-value heuristic needs stronger evidence than a slash alone.
        if (
          before === "\\" ||
          /^(?:file:\/|[a-z]:|\.{1,2})\//i.test(word) ||
          (before === "~" && word.startsWith("/"))
        )
          return word;
        if (word.includes("/")) {
          const path = word.endsWith(".") ? word.slice(0, -1) : word;
          const segments = path.split("/").filter(Boolean);
          if (segments.every((segment) => wordLikePathSegment.test(segment))) return word;
        }
        return word.replace(opaqueValue, redactOpaqueValue);
      },
    );
}

function redactOpaqueValue(candidate: string): string {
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
