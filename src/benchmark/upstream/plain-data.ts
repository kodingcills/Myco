/**
 * One plain-data copy of a parity input (#1167 round 3; lead ruling: invariant 1 covers every
 * `assessParity` input and the final gate's).
 *
 * `assessParity` and the parity part of `analyzePublicR1` copy every input once at their entry
 * with `plainCopy` and read only the copy afterwards. A value that is not plain JSON-safe data is
 * refused with `NotPlainData`, never read:
 *
 * - **Proxies** are detected with `util.types.isProxy`, which inspects the engine's object tag and
 *   runs none of the Proxy's traps.
 * - **Accessors** (getters and setters) are detected from each own property's descriptor
 *   (`Object.getOwnPropertyDescriptor`), which reports `get`/`set` without calling them; only a
 *   data descriptor's `value` is ever taken, so no getter runs.
 * - Functions, symbols, symbol keys, bigints, non-finite numbers, non-enumerable properties,
 *   array holes or extra array keys, cycles, and any prototype other than `Object.prototype`,
 *   `null` (objects) or `Array.prototype` (arrays) are refused.
 * - `undefined` as an object property value is dropped, as `JSON.stringify` drops it; anywhere
 *   else it is refused.
 *
 * The copy's objects have a null prototype and everything is frozen, so nothing reached through
 * the copy can come from a prototype (polluted or crafted) or change later.
 */
import { types } from "node:util";

export type NotPlainReason =
  | "PROXY"
  | "ACCESSOR"
  | "FUNCTION"
  | "SYMBOL"
  | "SYMBOL_KEY"
  | "BIGINT"
  | "UNDEFINED"
  | "NON_FINITE_NUMBER"
  | "NON_ENUMERABLE"
  | "ARRAY_SHAPE"
  | "PROTOTYPE"
  | "CYCLE"
  | "TOO_DEEP";

export class NotPlainData extends Error {
  constructor(
    readonly where: string,
    readonly why: NotPlainReason,
  ) {
    super(`${where}:${why}`);
  }
}

const MAX_DEPTH = 64;

/** A deep, frozen, null-prototype copy of `value`, or `NotPlainData` if it is not plain data. */
export function plainCopy<T = unknown>(value: unknown, where: string): T {
  return copy(value, where, new Set(), 0) as T;
}

function copy(value: unknown, where: string, ancestors: Set<object>, depth: number): unknown {
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) throw new NotPlainData(where, "NON_FINITE_NUMBER");
      return value;
    case "undefined":
      throw new NotPlainData(where, "UNDEFINED");
    case "function":
      throw new NotPlainData(where, "FUNCTION");
    case "symbol":
      throw new NotPlainData(where, "SYMBOL");
    case "bigint":
      throw new NotPlainData(where, "BIGINT");
  }
  if (value === null) return null;
  const o = value as object;
  // Before any other inspection: a Proxy's traps would run on every operation below.
  if (types.isProxy(o)) throw new NotPlainData(where, "PROXY");
  if (ancestors.has(o)) throw new NotPlainData(where, "CYCLE");
  if (depth >= MAX_DEPTH) throw new NotPlainData(where, "TOO_DEEP");
  const keys = Reflect.ownKeys(o);
  if (keys.some((k) => typeof k === "symbol")) throw new NotPlainData(where, "SYMBOL_KEY");
  ancestors.add(o);
  try {
    if (Array.isArray(o)) {
      if (Object.getPrototypeOf(o) !== Array.prototype) throw new NotPlainData(where, "PROTOTYPE");
      const length = (Object.getOwnPropertyDescriptor(o, "length") as PropertyDescriptor)
        .value as number;
      if (keys.length !== length + 1) throw new NotPlainData(where, "ARRAY_SHAPE");
      const out: unknown[] = [];
      for (let i = 0; i < length; i++) {
        const desc = Object.getOwnPropertyDescriptor(o, String(i));
        if (desc === undefined) throw new NotPlainData(`${where}[${i}]`, "ARRAY_SHAPE");
        out.push(copy(dataValue(desc, `${where}[${i}]`), `${where}[${i}]`, ancestors, depth + 1));
      }
      return Object.freeze(out);
    }
    const proto = Object.getPrototypeOf(o);
    if (proto !== Object.prototype && proto !== null) throw new NotPlainData(where, "PROTOTYPE");
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of keys as string[]) {
      const at = `${where}.${key}`;
      const v = dataValue(Object.getOwnPropertyDescriptor(o, key) as PropertyDescriptor, at);
      if (v === undefined) continue;
      Object.defineProperty(out, key, {
        value: copy(v, at, ancestors, depth + 1),
        enumerable: true,
      });
    }
    return Object.freeze(out);
  } finally {
    ancestors.delete(o);
  }
}

/** A data property's value, read from its descriptor; an accessor or hidden key is refused. */
function dataValue(desc: PropertyDescriptor, where: string): unknown {
  // Own keys only: a polluted Object.prototype.get must not make a data property look like an
  // accessor, nor hide one.
  if (Object.hasOwn(desc, "get") || Object.hasOwn(desc, "set"))
    throw new NotPlainData(where, "ACCESSOR");
  if (!desc.enumerable) throw new NotPlainData(where, "NON_ENUMERABLE");
  return desc.value;
}
