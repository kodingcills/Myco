/**
 * Agent-written check labels (M2 capability track C). This module imports NOTHING: the ledger
 * checks (`src/benchmark/check.ts`, `src/m2/evidence.ts`) import it to refuse agent-written
 * signals as evidence, and they must not reach gate-side or sandbox code (the walk in
 * `test/benchmark/independence.test.ts`).
 *
 * An agent-written check is never the grader and never evidence. Every signal it produces
 * carries all three markers below; a ledger row that carries ANY of them, at any depth, is
 * refused by the evidence checks.
 */

export const AGENT_CHECK_SIGNAL_KIND = "myco.agent-check-signal/1" as const;
export const AGENT_CHECK_EVIDENCE_CLASS = "agent-written-advisory" as const;
export const AGENT_CHECK_SOURCE = "agent-written-check" as const;

/** Deeper than any ledger row; a value nested past this is treated as carrying a signal. */
const MAX_DEPTH = 32;

/**
 * The most rows `agentCheckRowsError` reads: the ledger row cap (`LEDGER_ROW_CAP` in
 * `src/benchmark/plain-data.ts`; this module imports nothing, so the value is repeated and a
 * test holds the two equal).
 */
export const MAX_ROWS = 100_000;

/** The marker each marker key carries. */
const MARKERS: Readonly<Record<string, string>> = {
  kind: AGENT_CHECK_SIGNAL_KIND,
  evidenceClass: AGENT_CHECK_EVIDENCE_CLASS,
  source: AGENT_CHECK_SOURCE,
};

/**
 * Whether `value` carries an agent-written-check marker anywhere: an object whose `kind`,
 * `evidenceClass` or `source` is one of the markers. Cycle-safe; fails closed (true) on a
 * value too deep to scan.
 *
 * Read once (#832 item 5), whoever calls it: each object's prototype and own keys are read once
 * and each own field exactly once, and the marker test and the descent use that one read, so a
 * getter or Proxy cannot show the scan one value and the caller another. Fails closed (true) on
 * anything that is not plain JSON-shaped data: a prototype other than `Object.prototype`,
 * `Array.prototype` or null, a symbol key, a throwing read. A marker inherited from those
 * prototypes is still seen, as before.
 */
export function carriesAgentCheckSignal(value: unknown): boolean {
  const seen = new Set<object>();
  const scan = (v: unknown, depth: number): boolean => {
    if (v === null || typeof v !== "object") return false;
    if (depth > MAX_DEPTH) return true;
    if (seen.has(v)) return false;
    seen.add(v);
    try {
      const proto: unknown = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return true;
      const own = new Set<string>();
      const fields: unknown[] = [];
      // Arrays too: their elements are their values.
      for (const key of Reflect.ownKeys(v)) {
        if (typeof key !== "string") return true;
        own.add(key);
        const field: unknown = (v as Record<string, unknown>)[key];
        if (Object.hasOwn(MARKERS, key) && field === MARKERS[key]) return true;
        fields.push(field);
      }
      // A marker key the object does not own is read from its (built-in) prototype, as `o.kind`
      // did; never from the object again.
      for (const key of Object.keys(MARKERS))
        if (
          !own.has(key) &&
          proto !== null &&
          (proto as Record<string, unknown>)[key] === MARKERS[key]
        )
          return true;
      return fields.some((x) => scan(x, depth + 1));
    } catch {
      return true;
    }
  };
  return scan(value, 0);
}

/**
 * The error an evidence check reports for rows that carry an agent-written-check signal, or
 * null. Applied to RAW input rows, before schema validation, so the refusal names the cause
 * whatever else is wrong with the row.
 */
export function agentCheckRowsError(rows: readonly unknown[], what: string): string | null {
  // Read once (#832 item 5): `length` once, each row once, inside a guard. A container that is
  // not an array, whose reads throw, or that reports more than `MAX_ROWS` rows is refused (fail
  // closed) before any row is read; so is a row whose read throws.
  const marked: number[] = [];
  try {
    if (!Array.isArray(rows)) throw new Error("not an array");
    const length: unknown = rows.length;
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0)
      throw new Error("length");
    if (length > MAX_ROWS) throw new Error("cap");
    for (let i = 0; i < length; i++) if (carriesAgentCheckSignal(rows[i])) marked.push(i);
  } catch {
    return `${what} rows: not plain data (snapshot refused), treated as carrying an agent-written check signal: agent-written checks are advisory only, never evidence`;
  }
  if (marked.length === 0) return null;
  const shown = marked.slice(0, 5).join(", ");
  return `${marked.length} ${what} row(s) carry an agent-written check signal (row ${shown}${marked.length > 5 ? ", ..." : ""}): agent-written checks are advisory only, never evidence`;
}
