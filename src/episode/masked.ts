/**
 * Locations and classes, never values, in `validateDataset` messages (#577, from #566's verdict N1).
 *
 * A dataset can be hand-edited. Its JSON keys and its file names are then data too: a key like
 * `C:\Users\<name>` or one holding an identity would be echoed if a message printed the concrete
 * JSON path or the schema validator's own message (`unexpected property "<key>"`,
 * `expected const ..., got "<value>"`). So every location `validateDataset` prints goes through
 * `maskPath`, and every schema issue through `schemaIssueText`:
 *
 *  - A walker over the document (`openStrings`, `joinedIdentity`, `cleanIssues`) carries its
 *    location as structured segments (an object key or an array index, never a joined string)
 *    and prints it with `maskSegments`. A key segment is kept only while it is identifier-shaped
 *    and names a property the schema declares at that point (any `anyOf`/`oneOf` branch); an
 *    index segment only while the node really is an array and the schema has `items` there.
 *    From the first segment that is not, the rest is replaced by `<unknown key>`
 *    (`$.task.<unknown key>`). Because the key and the index are told apart by the walker, not
 *    by parsing, a key spelled `items[12345678]` is one undeclared key: none of its characters,
 *    digits included, reach the message (#885 round 1, B1).
 *  - `maskPath` masks a path that only the schema validator or a fixed check built (declared
 *    names and real indexes), by the same rule. It is never given a path a walker joined from
 *    document keys.
 *
 * So a printed path holds only `$`, schema property names, decimal indexes of real arrays,
 * `{key}` and `<unknown key>`: no character of an undeclared key.
 *  - `schemaIssueText` prints a fixed text per keyword, never the validator's message, which can
 *    carry the offending value or key.
 */
import { episodeSchema } from "../../schemas/episode.ts";
import type { JsonSchema, SchemaIssue } from "../../schemas/validate.ts";

/** What replaces the first undeclared key of a path, and everything after it. */
export const UNKNOWN_KEY = "<unknown key>";

/** One path segment: a declared-looking key, an index, or the clean scan's `{key}` suffix (last). */
const SEGMENT = /^(?:\.([A-Za-z_][A-Za-z0-9_]*)(?=[.[{]|$)|\[(\d{1,9})\]|\{key\}$)/;

/**
 * One step of a location: an object key (string) or an array index (number). The type tells
 * the two apart, so nothing is ever recovered by parsing a joined path.
 */
export type PathSegment = string | number;

/** A walker's location: its segments, and whether the issue is on the last object's key itself. */
export interface PathLocation {
  readonly segments: readonly PathSegment[];
  /** True when the issue is in a key of the object at `segments` (printed `{key}`). */
  readonly onKey: boolean;
}

/** The only key shape a schema declares; a key of any other shape is never printed. */
const DECLARED_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The schemas reachable from `nodes` through `pick`, looking into every anyOf/oneOf branch. */
function step(
  nodes: readonly JsonSchema[],
  pick: (s: JsonSchema) => JsonSchema | undefined,
): JsonSchema[] {
  const out: JsonSchema[] = [];
  const visit = (s: JsonSchema): void => {
    for (const branch of [...(s.anyOf ?? []), ...(s.oneOf ?? [])]) visit(branch);
    const next = pick(s);
    if (next !== undefined) out.push(next);
  };
  for (const n of nodes) visit(n);
  return out;
}

/** The schemas a declared property `key` leads to (own properties only: never `__proto__` etc.). */
const viaKey = (nodes: readonly JsonSchema[], key: string): JsonSchema[] =>
  step(nodes, (s) =>
    s.properties !== undefined && Object.hasOwn(s.properties, key) ? s.properties[key] : undefined,
  );

/** The schemas an array index leads to. */
const viaIndex = (nodes: readonly JsonSchema[]): JsonSchema[] => step(nodes, (s) => s.items);

/**
 * A walker's structured location, masked from the first segment the schema does not declare.
 * `schema` is the document's schema (default: the episode schema).
 */
export function maskSegments(at: PathLocation, schema: JsonSchema = episodeSchema): string {
  let out = "$";
  let nodes: JsonSchema[] = [schema];
  for (const seg of at.segments) {
    if (typeof seg === "number") {
      nodes = Number.isSafeInteger(seg) && seg >= 0 ? viaIndex(nodes) : [];
      if (nodes.length === 0) return `${out}.${UNKNOWN_KEY}`;
      out += `[${seg}]`;
    } else {
      nodes = DECLARED_NAME.test(seg) ? viaKey(nodes, seg) : [];
      if (nodes.length === 0) return `${out}.${UNKNOWN_KEY}`;
      out += `.${seg}`;
    }
  }
  return at.onKey ? `${out}{key}` : out;
}

/**
 * The `FIELD_TREATMENT` template of a structured location (`$.actions.items[].text`), or
 * undefined when a key is not identifier-shaped: a key spelled `items[3]` or `a.b` has no
 * treatment, so it can never pass for a declared field.
 */
export function segmentTemplate(segments: readonly PathSegment[]): string | undefined {
  let out = "$";
  for (const seg of segments) {
    if (typeof seg === "number") out += "[]";
    else if (DECLARED_NAME.test(seg)) out += `.${seg}`;
    else return undefined;
  }
  return out;
}

/**
 * `path` with every segment from the first undeclared one replaced by `<unknown key>`.
 * `schema` is the document's schema (default: the episode schema). Only for a path built from
 * declared names and real indexes (the schema validator's, a fixed check's): a walker's path
 * goes through `maskSegments`.
 */
export function maskPath(path: string, schema: JsonSchema = episodeSchema): string {
  if (!path.startsWith("$")) return `$.${UNKNOWN_KEY}`;
  let out = "$";
  let rest = path.slice(1);
  let nodes: JsonSchema[] = [schema];
  while (rest.length > 0) {
    const m = SEGMENT.exec(rest);
    if (m === null) return `${out}.${UNKNOWN_KEY}`;
    const [whole, key, index] = m;
    if (key !== undefined) {
      nodes = viaKey(nodes, key);
      if (nodes.length === 0) return `${out}.${UNKNOWN_KEY}`;
    } else if (index !== undefined) {
      nodes = viaIndex(nodes);
      if (nodes.length === 0) return `${out}.${UNKNOWN_KEY}`;
    }
    out += whole;
    rest = rest.slice(whole.length);
  }
  return out;
}

/** A fixed text per schema keyword: the validator's own message can carry the value or the key. */
const KEYWORD_TEXT: Readonly<Record<string, string>> = {
  const: "is not the schema constant",
  enum: "is not an allowed value",
  additionalProperties: "has a property the schema does not declare (name withheld)",
  type: "has the wrong type",
  pattern: "does not match its pattern",
  minLength: "is too short",
  maxLength: "is too long",
  minimum: "is below its minimum",
  maximum: "is above its maximum",
  minItems: "has too few items",
  maxItems: "has too many items",
  anyOf: "matches none of its branches",
  oneOf: "does not match exactly one branch",
  $ref: "has an unresolvable reference",
};

/**
 * One schema issue as `<masked path>: <keyword> <fixed text>`. `required` names the missing
 * property, which comes from the schema, never from the document.
 */
export function schemaIssueText(issue: SchemaIssue, schema: JsonSchema): string {
  const at = maskPath(issue.path, schema);
  if (issue.keyword === "required") {
    const missing = /^missing required property "([A-Za-z_][A-Za-z0-9_]*)"$/.exec(issue.message);
    return `${at}: required ${missing === null ? "property is missing" : `property "${missing[1]}" is missing`}`;
  }
  const keyword = Object.hasOwn(KEYWORD_TEXT, issue.keyword) ? issue.keyword : "invalid";
  return `${at}: ${keyword} ${KEYWORD_TEXT[keyword] ?? "value"}`;
}
