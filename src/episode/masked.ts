/**
 * Locations and classes, never values, in `validateDataset` messages (#577, from #566's verdict N1).
 *
 * A dataset can be hand-edited. Its JSON keys and its file names are then data too: a key like
 * `C:\Users\<name>` or one holding an identity would be echoed if a message printed the concrete
 * JSON path or the schema validator's own message (`unexpected property "<key>"`,
 * `expected const ..., got "<value>"`). So every location `validateDataset` prints goes through
 * `maskPath`, and every schema issue through `schemaIssueText`:
 *
 *  - `maskPath` keeps a path segment only while it names a property the schema declares at that
 *    point (any `anyOf`/`oneOf` branch), or an array index where the schema has `items`. From the
 *    first segment that is not, the rest of the path is replaced by `<unknown key>`
 *    (`$.task.<unknown key>`). So a printed path holds only `$`, schema property names, decimal
 *    indexes, `{key}` and `<unknown key>`: never a hand-edited key.
 *  - `schemaIssueText` prints a fixed text per keyword, never the validator's message, which can
 *    carry the offending value or key.
 */
import { episodeSchema } from "../../schemas/episode.ts";
import type { JsonSchema, SchemaIssue } from "../../schemas/validate.ts";

/** What replaces the first undeclared key of a path, and everything after it. */
export const UNKNOWN_KEY = "<unknown key>";

/** One path segment: a declared-looking key, an index, or the clean scan's `{key}` suffix (last). */
const SEGMENT = /^(?:\.([A-Za-z_][A-Za-z0-9_]*)(?=[.[{]|$)|\[(\d{1,9})\]|\{key\}$)/;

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

/**
 * `path` with every segment from the first undeclared one replaced by `<unknown key>`.
 * `schema` is the document's schema (default: the episode schema).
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
      nodes = step(nodes, (s) =>
        s.properties !== undefined && Object.hasOwn(s.properties, key)
          ? s.properties[key]
          : undefined,
      );
      if (nodes.length === 0) return `${out}.${UNKNOWN_KEY}`;
    } else if (index !== undefined) {
      nodes = step(nodes, (s) => s.items);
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
