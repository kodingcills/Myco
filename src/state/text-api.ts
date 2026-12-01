/**
 * `state_text`: the fifth `myco.state/v1` tool, a read-only text and structure read of the
 * agent's own live Writer document (capability track I, i-v3; GitHub #942, from the #875 B1
 * ruling). docs/state/tools.md is the reference.
 *
 * Kept apart from `./api.ts` on purpose: the four Calc tools, their parser and their caps
 * are pinned by digest in earlier track I pre-registrations, so the fifth tool is added
 * beside them, not into them. This module is pure (no I/O, nothing outside this directory)
 * and shares nothing with the gate or the grader.
 *
 * **Toolsets.** A `myco-state` server serves one toolset, fixed by the harness at launch
 * (`MYCO_STATE_TOOLSET`, read by `./cli.ts`):
 *  - `sheets` (the default, and the only one before i-v3): exactly the four Calc tools. Its
 *    `tools/list`, replies and instructions are byte-for-byte what they were before
 *    `state_text` existed, so an i-v2 arm is unchanged;
 *  - `sheets+text` (i-v3): the four plus `state_text`.
 * A call to a tool outside the server's toolset is `UNKNOWN_TOOL`, as for any unknown name.
 */
import { type Parsed, STATE_CAPS, STATE_TOOL_NAMES, type StateToolName } from "./api.ts";

export const STATE_TEXT_TOOL = "state_text" as const;
export type StateTextToolName = typeof STATE_TEXT_TOOL;
/** Any tool a `myco-state` server can serve, across toolsets. */
export type AnyStateToolName = StateToolName | StateTextToolName;

export const STATE_TOOLSETS = {
  sheets: STATE_TOOL_NAMES,
  "sheets+text": [...STATE_TOOL_NAMES, STATE_TEXT_TOOL],
} as const satisfies Readonly<Record<string, readonly AnyStateToolName[]>>;
export type StateToolset = keyof typeof STATE_TOOLSETS;
export const STATE_TOOLSET_DEFAULT: StateToolset = "sheets";
/** Every tool any toolset serves. */
export const ALL_STATE_TOOL_NAMES: readonly AnyStateToolName[] = STATE_TOOLSETS["sheets+text"];

/**
 * The harness's toolset binding: absent is the default (`sheets`), a known name is that
 * toolset, anything else is null (the server refuses to start; fail closed).
 */
export function stateToolsetFrom(raw: string | undefined): StateToolset | null {
  if (raw === undefined) return STATE_TOOLSET_DEFAULT;
  return Object.hasOwn(STATE_TOOLSETS, raw) ? (raw as StateToolset) : null;
}

/**
 * Output bounds for `state_text`. Text uses the cell text cap of `./api.ts` so the server's
 * one string re-check covers it; a request beyond a cap is refused with a code.
 */
export const TEXT_CAPS = {
  /** Blocks (paragraphs or tables) in one call, and the default. */
  maxBlocks: 60,
  defaultBlocks: 30,
  /** Highest first block index a call may ask for. */
  maxFrom: 100_000,
  /** Characters of one paragraph or table cell; longer text is cut and flagged. */
  maxTextChars: STATE_CAPS.maxCellTextChars,
  /** Characters of a style or table name. */
  maxNameChars: STATE_CAPS.maxNameChars,
  /** Cells listed per table block; the rest are counted, not listed. */
  maxTableCells: 60,
  /** Highest outline level Writer assigns (0 is body text, 1-10 headings). */
  maxOutlineLevel: 10,
} as const;

/** Paragraph alignment as Writer's `ParaAdjust` names it. */
export const TEXT_ALIGNMENTS = ["left", "right", "justify", "center", "stretch"] as const;
export type TextAlignment = (typeof TEXT_ALIGNMENTS)[number];

export interface TextParagraph {
  readonly index: number;
  readonly kind: "paragraph";
  /** The paragraph style's programmatic name (e.g. `Standard`, `Heading 1`). */
  readonly style: string;
  /** 0 for body text, 1-10 for a heading level. */
  readonly outlineLevel: number;
  readonly alignment: TextAlignment;
  readonly text: string;
  /** The text was longer than `maxTextChars` and was cut. */
  readonly truncated?: true;
}

export interface TextTableCell {
  /** Writer's cell name, e.g. `A1` or `B2.1.1` in a split cell. */
  readonly ref: string;
  readonly text: string;
  readonly truncated?: true;
}

export interface TextTable {
  readonly index: number;
  readonly kind: "table";
  readonly name: string;
  readonly rows: number;
  readonly columns: number;
  /** The first `maxTableCells` cells in Writer's cell-name order. */
  readonly cells: readonly TextTableCell[];
  /** How many further cells were not listed. */
  readonly cellsOmitted: number;
}

export type TextBlock = TextParagraph | TextTable;

export interface TextRequest {
  readonly tool: StateTextToolName;
  /** 0-based index of the first body block to return. */
  readonly from: number;
  readonly maxBlocks: number;
}

/** The MCP input schema. `additionalProperties: false`: unknown fields are refused. */
export const TEXT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    from: {
      type: "integer",
      minimum: 0,
      maximum: TEXT_CAPS.maxFrom,
      description: "0-based index of the first block (paragraph or table) to return. Default 0.",
    },
    maxBlocks: {
      type: "integer",
      minimum: 1,
      maximum: TEXT_CAPS.maxBlocks,
      description: `Most blocks to return (default ${TEXT_CAPS.defaultBlocks}).`,
    },
  },
  additionalProperties: false,
} as const;

function plainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function boundedInt(value: unknown, min: number, max: number, fallback: number): Parsed<number> {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== "number" || !Number.isInteger(value))
    return { ok: false, code: "INVALID_REQUEST" };
  if (value < min || value > max) return { ok: false, code: "LIMIT_OUT_OF_RANGE" };
  return { ok: true, value };
}

/**
 * Parse a `state_text` call's arguments: a plain object with only `from` and `maxBlocks`,
 * both optional bounded integers. Nothing in it can name a file, a trial or a document.
 */
export function parseTextRequest(args: unknown): Parsed<TextRequest> {
  const a = args === undefined ? {} : args;
  if (!plainObject(a)) return { ok: false, code: "INVALID_REQUEST" };
  if (!Object.keys(a).every((k) => k === "from" || k === "maxBlocks"))
    return { ok: false, code: "UNKNOWN_FIELD" };
  const from = boundedInt(a.from, 0, TEXT_CAPS.maxFrom, 0);
  if (!from.ok) return from;
  const max = boundedInt(a.maxBlocks, 1, TEXT_CAPS.maxBlocks, TEXT_CAPS.defaultBlocks);
  if (!max.ok) return max;
  return { ok: true, value: { tool: STATE_TEXT_TOOL, from: from.value, maxBlocks: max.value } };
}
