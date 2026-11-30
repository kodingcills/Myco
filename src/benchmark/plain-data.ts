/**
 * Read-once plain-data snapshots of caller ledger rows (TIF-140 / #802, #832). This module
 * imports NOTHING: the ledger checks (`src/benchmark/check.ts`, `src/m2/evidence.ts`) use it,
 * and it must not pull them toward grader, gate or sandbox code.
 *
 * The contract: every caller value is read exactly once, into a copy, and every check after
 * that reads only the copy, so a field cannot differ between check and use (a getter, a Proxy).
 * A value that is not plain JSON-shaped data is refused (fail closed), never reshaped.
 *
 * Plain data, for this module (what `JSON.parse` makes, and nothing else):
 *  - null, undefined, a string, a number or a boolean;
 *  - an array with `Array.prototype`, whose own keys are only `length` and canonical index keys
 *    below it, every index key enumerable (#832 NB4, the same rule as object keys), and at most
 *    `LEDGER_ROW_CAP` elements (#832 NB3);
 *  - an object with `Object.prototype` or a null prototype, whose own keys are all enumerable
 *    strings.
 * The rules for the top-level row container are the same as for a nested array (#832 NB2).
 *
 * What the copy is: arrays are fresh arrays, objects are fresh objects with `Object.prototype`
 * (a null-prototype input row is copied with `Object.prototype`; #832 NB3 pins this), keys are
 * DEFINED in the input's own-key order, never assigned (#812 round 1, B1: `__proto__`).
 *
 * Stricter than main, on input `JSON.parse` cannot produce (each pinned by
 * `test/benchmark/read-once.test.ts` or `test/benchmark/read-once-832.test.ts`):
 *  - every non-plain value above is refused, where main read it as it was;
 *  - a hole in a sparse array is copied as `undefined` (a read of that index). At the top level
 *    (#832 NB1) main's `forEach` skipped the hole and accepted the rest; here the hole is a row
 *    `undefined`, which the schema refuses (`arm row 0: $ expected object, got undefined`);
 *  - a container longer than `LEDGER_ROW_CAP` is refused with `LEDGER_ROW_CAP_CODE` before any
 *    element is read; main looped until memory ran out on a Proxy reporting a huge `length`.
 */

/**
 * The most rows (or elements of any nested array) a snapshot reads. Far above any ledger this
 * project writes (R1 is about 100 trials per arm), and small enough that a Proxy reporting a
 * huge `length` cannot exhaust memory (#832 NB3).
 */
export const LEDGER_ROW_CAP = 100_000;

/** The code in the refusal of a row container over `LEDGER_ROW_CAP`. */
export const LEDGER_ROW_CAP_CODE = "ledger-row-cap" as const;

/** A value that is not plain data: the snapshot refuses it (fail closed). */
class NotPlainData extends Error {}

/** True for an array's own index key below `length` ("0", "1", ...; not "01", "-1", "1.5"). */
function isIndexKey(key: string, length: number): boolean {
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < length && String(n) === key;
}

/**
 * The shape rules every array obeys, the top-level container included (#832 NB2): reads
 * `length` once and returns it. Throws `NotPlainData` on any break of the rules, and
 * `RowCapExceeded` when `length` is over the cap (before any element or key is read).
 */
function plainArrayLength(value: object): number {
  if (!Array.isArray(value)) throw new NotPlainData("not an array");
  const length: unknown = (value as unknown[]).length;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0)
    throw new NotPlainData("length");
  if (length > LEDGER_ROW_CAP) throw new RowCapExceeded(length);
  // #812 round 1, N5: an array is plain only with Array.prototype and no own keys besides its
  // indices and `length`. The copy keeps only the index elements, so an extra named property
  // would otherwise vanish silently.
  if (Object.getPrototypeOf(value) !== Array.prototype) throw new NotPlainData("array prototype");
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") throw new NotPlainData("symbol key");
    if (key === "length") continue;
    if (!isIndexKey(key, length)) throw new NotPlainData("array named key");
    // #832 NB4: an index key must be enumerable, as an object key must.
    if (!Object.prototype.propertyIsEnumerable.call(value, key))
      throw new NotPlainData("non-enumerable index");
  }
  return length;
}

/** A container (or nested array) longer than `LEDGER_ROW_CAP`. */
class RowCapExceeded extends Error {
  constructor(readonly length: number) {
    super("row cap");
  }
}

function copy(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return value;
  if (typeof value !== "object") throw new NotPlainData(typeof value);
  if (ancestors.has(value)) throw new NotPlainData("cycle");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const length = plainArrayLength(value);
      const out: unknown[] = [];
      for (let i = 0; i < length; i++) out.push(copy(value[i], ancestors));
      return out;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new NotPlainData("prototype");
    const out: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") throw new NotPlainData("symbol key");
      if (!Object.prototype.propertyIsEnumerable.call(value, key))
        throw new NotPlainData("non-enumerable key");
      // The one read of this field: everything after reads `out`, never `value`.
      const field = copy((value as Record<string, unknown>)[key], ancestors);
      // #812 round 1, B1: DEFINE the key, never assign it. `out[key] = ...` with key
      // "__proto__" would call the Object.prototype.__proto__ setter: the copy would lose the
      // own key (which JSON.parse creates) and inherit the nested object's fields, hiding them
      // from the schema's unexpected-property check and from `plumbingRowsError` (own keys).
      Object.defineProperty(out, key, {
        value: field,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/** One value read once: its plain copy, or `ok: false` when it is not plain data. */
export function plainSnapshot(
  value: unknown,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: copy(value, new Set()) };
  } catch {
    return { ok: false };
  }
}

/**
 * A row container read once. `rows`: the copies, with `null` at each refused index (listed in
 * `refused`). `container`: the container itself is not a plain array (its `length` read threw,
 * a revoked Proxy, an array-like, a named key, ...). `cap`: it reports more than
 * `LEDGER_ROW_CAP` rows; no row was read.
 */
export type RowsSnapshot =
  | {
      readonly kind: "rows";
      readonly copies: readonly unknown[];
      readonly refused: ReadonlySet<number>;
    }
  | { readonly kind: "container" }
  | { readonly kind: "cap"; readonly length: number };

export function snapshotRowContainer(input: unknown): RowsSnapshot {
  let length: number;
  try {
    // #812 round 1, N4: the container itself is read inside the guard too, so an input whose
    // `length` (or `Array.isArray`, on a revoked Proxy) throws is refused, never thrown.
    if (input === null || typeof input !== "object") throw new NotPlainData("not an object");
    length = plainArrayLength(input);
  } catch (e) {
    if (e instanceof RowCapExceeded) return { kind: "cap", length: e.length };
    return { kind: "container" };
  }
  const copies: unknown[] = [];
  const refused = new Set<number>();
  for (let i = 0; i < length; i++) {
    let row: unknown;
    try {
      row = (input as unknown[])[i];
    } catch {
      copies.push(null);
      refused.add(i);
      continue;
    }
    const snap = plainSnapshot(row);
    copies.push(snap.ok ? snap.value : null);
    if (!snap.ok) refused.add(i);
  }
  return { kind: "rows", copies, refused };
}

/**
 * The read-once snapshot of a row container as the ledger checks report it: the copies (empty
 * when the container is refused), the refused indices, and the errors pushed onto `errors`
 * (`<what> rows: ...` for the container, `<what> row <i>: ...` for a row). Codes only.
 */
export function snapshotRows(
  input: unknown,
  what: string,
  errors: string[],
): { readonly copies: readonly unknown[]; readonly refused: ReadonlySet<number> } {
  const snap = snapshotRowContainer(input);
  if (snap.kind === "container") {
    errors.push(`${what} rows: not plain data (snapshot refused)`);
    return { copies: [], refused: new Set() };
  }
  if (snap.kind === "cap") {
    errors.push(
      `${what} rows: ${snap.length} rows exceed the cap of ${LEDGER_ROW_CAP} (${LEDGER_ROW_CAP_CODE})`,
    );
    return { copies: [], refused: new Set() };
  }
  for (const i of snap.refused) errors.push(`${what} row ${i}: not plain data (snapshot refused)`);
  return { copies: snap.copies, refused: snap.refused };
}
