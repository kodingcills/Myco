/**
 * THE outward serialization helper (TIF-98, part 2). Two halves in one module.
 *
 * 1. THE WRITE BOUNDARY, used by every export surface. Every byte that leaves the machine as an
 *    episode export, a dataset container or a proof bundle is written by one of three functions:
 *      - `writeOutwardFiles`: files into a directory, every file created exclusively (`wx`);
 *      - `writeOutwardTree`: files into a sibling staging directory, then renamed into place;
 *      - `replaceOutwardFile`: one file, through an exclusive temporary file and a rename.
 *    Each one first runs THE BACKSTOP over every file's relative name and every byte: the shared
 *    detector (`src/leak-guard/detect.ts`: host username, home paths in every spelling, host
 *    names, key-shaped strings, in every decoded form). One finding refuses the whole write, and
 *    nothing is written. The refusal names the file and the class, never the value.
 *    `test/leak-guard/routing.test.ts` fails an outward writer module that writes any other way.
 *
 *    The surfaces that write through it: the episode export (`src/episode/export.ts`), track U's
 *    container (`src/dataset/export.ts`) and track Q's bundles and reports (`src/proof/safe-out.ts`).
 *    Each surface keeps its own reviewed allowlist closer (`src/episode/closed.ts`,
 *    `src/dataset/closed.ts`, `src/proof/closed.ts`) and hands the closed bytes here. The backstop
 *    is added defence: it never replaces a surface's own checks.
 *
 * 2. THE GENERIC ALLOWLIST CLOSER, for a new surface (such as the evidence-clip sidecar, B6 of
 *    `docs/product/demo-replay-and-verify-any-agent.md`). `closeValue(value, schema, options)`:
 *      - every value the output can hold sits at a JSON path listed in the schema (`[]` for any
 *        array index, `*` for any object key), with a treatment. Every object key must lead to a
 *        listed path (a field or an ancestor of one) WHATEVER its value is: a number, boolean,
 *        null, `{}` or `[]` under an unlisted key REFUSES like a string does (round 1, B1), and a
 *        key holding path syntax (`.`, `[`, `]`, `*`) refuses. A refusal names the path template,
 *        never a value or an unlisted key (a new field is a reviewed change);
 *      - `closed(grammar)`: written as is when it matches AND holds no configured identity string
 *        (the shared rule, `heldEntries`: folded, case-insensitive, by substring) and no detector
 *        finding; a grammar miss refuses (`GRAMMAR`), an identity refuses (`IDENTITY`, lead
 *        ruling 21:52Z item 1, as #612 D1 and #811 on the other surfaces; round 1, B2);
 *      - `oneOf(...)`: a closed vocabulary of reviewed constants (F1): a member as is, else refused;
 *      - `scalar`: a finite number, a boolean or null only;
 *      - `id`: written as is only when it is a closed id (`CLOSED_ID`) that is not a hash
 *        look-alike (`malformedHash`, #612 D2), holds no configured identity string (the shared
 *        rule, `heldEntries`) and has no detector finding; anything else is hashed. `id` is for
 *        identifiers the HARNESS chose (run, trial, clip ids). An agent-produced value that is
 *        not free text goes out verbatim only from a closed vocabulary (`oneOf`, lead ruling F1,
 *        22:18Z): a foreign account in an id-shaped value (`Users.jsmith.Documents`) is
 *        invisible to any identity check, because it is not this machine's;
 *      - `text` (any free-text or path-capable value): ALWAYS hashed, whatever it looks like.
 *        Never pattern-redacted: patterns keep missing path forms (#553's probe corpus);
 *      - `textRef`: `{ sha256, length }` of the raw value (#553's TextRef);
 *      - `placeholder(value)`: always the fixed placeholder;
 *      - `blob`: a `Uint8Array` (or `Buffer`) becomes `{ sha256, bytes }`. Blob content is never
 *        carried (digest-only, lead ruling 2026-11-26 21:52Z item 2): anything else at a blob
 *        path (another typed array, an `ArrayBuffer`, a `DataView`, a `number[]`, a string)
 *        refuses (`NOT_A_BLOB`, round 1, B3), and a byte array at a non-blob path refuses;
 *      - numbers, booleans and null pass at a LISTED path only; a non-finite number refuses.
 *        Object keys under a `*` segment must be closed ids holding no identity, else the write
 *        refuses.
 *    THE hashed form is the one every surface uses (lead ruling 23:06Z): `h-` plus the first 60
 *    hex of sha256(`<tag>` NUL value). PROVENANCE (#579): an input already in that form is kept
 *    only when the caller's `HashLedger` recorded it at that field's exact scope
 *    (`ownerScope(owner, path)`); any other value in that form is re-hashed. The form, the
 *    ledger and the identity rule come from `src/export-guard/`: this module defines none of its
 *    own. `serializeOutward` closes and encodes (canonical JSON), then runs the backstop;
 *    `writeOutward` writes the result through the write boundary.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse } from "node:path";
import { malformedHash } from "../export-guard/hash-like.ts";
import { heldEntries, type IdentityPair } from "../export-guard/identity-words.ts";
import {
  type HashLedger,
  isHashedForm,
  keepOrHash,
  NO_LEDGER,
  ownerScope,
} from "../export-guard/provenance.ts";
import { classesIn, hostIdentity, type Identity, type LeakClass, lookedFor } from "./detect.ts";

export type RefusalCode =
  | "UNLISTED_FIELD"
  | "GRAMMAR"
  | "BAD_KEY"
  | "NOT_A_BLOB"
  | "IDENTITY"
  | "BAD_PATH"
  | "BACKSTOP";

/** A refusal's class: a detector class, or a configured identity string (`IDENTITY` only). */
export type OutwardClass = LeakClass | "identity";

/** Refused output: names the path (a JSON path template or a file) and the reason, never a value. */
export class OutwardRefused extends Error {
  constructor(
    readonly code: RefusalCode,
    readonly path: string,
    readonly leakClass?: OutwardClass,
  ) {
    super(`outward write refused: ${code} at ${path}${leakClass ? ` (${leakClass})` : ""}`);
    this.name = "OutwardRefused";
  }
}

// ---------------------------------------------------------------------------------------------
// 1. The write boundary and its backstop.
// ---------------------------------------------------------------------------------------------

/** One outward file: a relative path (`/`-separated) and its bytes. */
export interface OutwardFile {
  readonly path: string;
  readonly bytes: string | Uint8Array;
}

export interface BackstopOptions {
  /** The identity the backstop looks for. Default: this machine's (`os`, never the environment). */
  readonly identity?: Identity;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** The bytes as text: UTF-8, or latin1 (one char per byte) so ASCII inside a binary is still seen. */
function asText(bytes: string | Uint8Array): string {
  if (typeof bytes === "string") return bytes;
  try {
    return UTF8.decode(bytes);
  } catch {
    return Buffer.from(bytes).toString("latin1");
  }
}

/**
 * A path a directory writer joins under its directory: relative, `/`-separated, every segment
 * non-empty and neither `.` nor `..`, no backslash and no NUL. Anything else refuses.
 */
function checkRelative(files: readonly OutwardFile[]): void {
  for (const f of files) {
    const segments = f.path.split("/");
    if (
      isAbsolute(f.path) ||
      /[\\\0]/.test(f.path) ||
      segments.some((s) => s === "" || s === "." || s === "..")
    )
      throw new OutwardRefused("BAD_PATH", "<file name withheld>");
  }
}

/**
 * THE BACKSTOP: every file's name and bytes through the shared detector. The first finding
 * refuses (fail closed). A file whose name leaks is reported as `<file name withheld>`.
 */
export function assertOutwardClean(
  files: readonly OutwardFile[],
  options: BackstopOptions = {},
): void {
  const identity = options.identity ?? hostIdentity(process.cwd());
  for (const f of files) {
    const named = classesIn(f.path, { identity })[0];
    if (named !== undefined) throw new OutwardRefused("BACKSTOP", "<file name withheld>", named);
    const found = classesIn(asText(f.bytes), { identity })[0];
    if (found !== undefined) throw new OutwardRefused("BACKSTOP", f.path, found);
  }
}

/**
 * Backstop every file, then write each one into `dir` with an exclusive create (`wx`: an
 * existing file is never overwritten). Nothing is written when any file refuses.
 */
export function writeOutwardFiles(
  dir: string,
  files: readonly OutwardFile[],
  options: BackstopOptions = {},
): void {
  checkRelative(files);
  assertOutwardClean(files, options);
  for (const f of files) {
    const target = join(dir, f.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.bytes, { flag: "wx" });
  }
}

export interface TreeOptions extends BackstopOptions {
  /** The error to throw when `outDir` already exists (a surface's own refusal). */
  readonly onExists?: () => Error;
  /** Relative directories the tree always holds, even empty (`episodes`). */
  readonly directories?: readonly string[];
}

/**
 * Backstop every file, write them all into a sibling staging directory, then rename it onto
 * `outDir`, so a failed write leaves no partial output. `outDir` must not exist.
 */
export function writeOutwardTree(
  outDir: string,
  files: readonly OutwardFile[],
  options: TreeOptions = {},
): void {
  const directories = options.directories ?? [];
  const dirEntries = directories.map((path) => ({ path, bytes: "" }));
  checkRelative([...files, ...dirEntries]);
  // The always-present directories' names go out too, so they are scanned like file names.
  assertOutwardClean([...files, ...dirEntries], options);
  const staging = mkdtempSync(join(dirname(outDir), `.${basename(outDir)}.tmp-`));
  try {
    for (const d of directories) mkdirSync(join(staging, d), { recursive: true });
    for (const f of files) {
      const target = join(staging, f.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.bytes, { flag: "wx" });
    }
    if (existsSync(outDir))
      throw options.onExists?.() ?? new OutwardRefused("BAD_PATH", "<out dir exists>");
    renameSync(staging, outDir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export interface ReplaceOptions extends BackstopOptions {
  /**
   * Runs after the temporary file is written and closed, IMMEDIATELY before the rename (the
   * caller's re-check, #793): throw to refuse, and the temporary file is removed. `tempDir` is the
   * temporary file's confirmed real directory, or `undefined` when it cannot be confirmed.
   */
  readonly beforeRename?: (tempDir: string | undefined) => void;
}

/** The real path of the directory holding `path`, or `undefined` when it cannot be resolved. */
function realDirOf(path: string): string | undefined {
  try {
    return realpathSync.native(dirname(path));
  } catch {
    return undefined;
  }
}

/** Whether `path` (not followed) is now the file this call created: same device and inode. */
function isCreated(path: string, created: { dev: number; ino: number }): boolean {
  try {
    const st = lstatSync(path);
    return st.isFile() && st.dev === created.dev && st.ino === created.ino;
  } catch {
    // Gone, or no longer reachable at this path.
    return false;
  }
}

/** Remove `path` only while it is still the file this call created (same device and inode). */
function unlinkIfCreated(path: string, created: { dev: number; ino: number }): void {
  if (!isCreated(path, created)) return;
  try {
    unlinkSync(path);
  } catch {
    // Gone in the meantime: nothing this call may remove is there.
  }
}

/**
 * Backstop `text`, then write it to `target` through a temporary file in the same directory
 * (`.<name>.<pid>.tmp`, created exclusively) and a rename onto `target`, so the bytes never go
 * through an existing file or link. The temporary file's real directory (the realpath of its
 * parent) is taken right after the create and kept only when the file found there by name is the
 * file just created (same device and inode); it is handed to `beforeRename`. Only a temporary
 * file this call created is removed (compared by device and inode first), from its real directory
 * and from the path it was created through. The caller resolves `target` (see
 * `src/proof/safe-out.ts`). The target's name is the operator's own choice (`--out`), not part of
 * the artifact, so only the bytes are scanned.
 */
export function replaceOutwardFile(
  target: string,
  text: string | Uint8Array,
  options: ReplaceOptions = {},
): void {
  assertOutwardClean([{ path: "<out>", bytes: text }], options);
  const base = `.${parse(target).base}.${process.pid}.tmp`;
  const temp = join(dirname(target), base);
  // A file or symlink already at the temporary name (which made the exclusive create fail) is
  // left alone (round 1, N2), and so is a different file found at the temporary name later.
  let created: { dev: number; ino: number } | undefined;
  let tempDir: string | undefined;
  try {
    const fd = openSync(temp, "wx");
    try {
      const st = fstatSync(fd);
      created = { dev: st.dev, ino: st.ino };
      // A path swapped between the create and this lookup is not taken for the file's directory.
      const dir = realDirOf(temp);
      if (dir !== undefined && isCreated(join(dir, base), created)) tempDir = dir;
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    options.beforeRename?.(tempDir);
    renameSync(temp, target);
    created = undefined;
  } finally {
    if (created !== undefined) {
      if (tempDir !== undefined) unlinkIfCreated(join(tempDir, base), created);
      unlinkIfCreated(temp, created);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 2. The generic allowlist closer.
// ---------------------------------------------------------------------------------------------

/** A closed id (#553): starts alphanumeric, then letters, digits, `.`, `_`, `-`; at most 128. */
export const CLOSED_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const HEX64 = /^[0-9a-f]{64}$/;
/**
 * A configured string (whole) is matched from this many folded characters. A COPY of #811's
 * shared `IDENTITY_WHOLE_MIN_CHARS` (2, Q's floor, the strictest), held here only until #811
 * lands `src/export-guard/identity-words.ts`'s constant on main; then this imports it.
 */
export const IDENTITY_WHOLE_MIN_CHARS = 2;

export type Treatment =
  | { readonly kind: "text" }
  | { readonly kind: "textRef" }
  | { readonly kind: "id" }
  | { readonly kind: "closed"; readonly grammar: RegExp }
  | { readonly kind: "oneOf"; readonly values: ReadonlySet<string> }
  | { readonly kind: "placeholder"; readonly value: string }
  | { readonly kind: "scalar" }
  | { readonly kind: "blob" };

export const text: Treatment = { kind: "text" };
export const textRef: Treatment = { kind: "textRef" };
export const id: Treatment = { kind: "id" };
export const blob: Treatment = { kind: "blob" };
/** A path that holds only a finite number, a boolean or null (a string there refuses). */
export const scalar: Treatment = { kind: "scalar" };
/**
 * A short closed field (a code, a token): written as is only when it matches `grammar` AND holds
 * no configured identity string and no detector finding (lead ruling 21:52Z item 1); a grammar
 * miss refuses (`GRAMMAR`), an identity refuses (`IDENTITY`), naming the path and class only.
 */
export const closed = (grammar: RegExp): Treatment => ({ kind: "closed", grammar });
/**
 * A closed VOCABULARY (lead ruling F1, 22:18Z): its members are reviewed constants listed in the
 * schema, so a member goes out as written; anything else refuses (`GRAMMAR`).
 */
export const oneOf = (...values: readonly string[]): Treatment => ({
  kind: "oneOf",
  values: new Set(values),
});
export const digest: Treatment = closed(HEX64);
export const placeholder = (value: string): Treatment => {
  if (!/^<[a-z0-9.-]{1,32}>$/.test(value)) throw new Error("a placeholder is `<lower-token>`");
  return { kind: "placeholder", value };
};

export interface ClosedSchema {
  /** Domain tag for digests, versioned (`myco.clip/1/text`): a change is reviewed. */
  readonly tag: string;
  /** Every string (or blob) path the output can hold, and its treatment. */
  readonly fields: Readonly<Record<string, Treatment>>;
}

export interface CloseOptions extends BackstopOptions {
  /** Harness-produced hashed values (#579). Default: none, so every `h-<60 hex>` is re-hashed. */
  readonly ledger?: HashLedger;
  /** The owning artifact a scope binds to (an episode id, a run id, a clip id). Default `""`. */
  readonly owner?: string;
  /** Configured identity strings (a full name, a guest account) an id or closed field must not hold. */
  readonly identityStrings?: readonly string[];
}

/** sha256(`<tag>` NUL raw), full hex (a `textRef`, a blob). */
export function outwardDigest(tag: string, raw: string | Uint8Array): string {
  return createHash("sha256").update(`${tag}\u0000`, "utf8").update(raw).digest("hex");
}

/** THE hashed form: `h-` plus the first 60 hex of `outwardDigest`. */
export const hashedValue = (tag: string, raw: string): string =>
  `h-${outwardDigest(tag, raw).slice(0, 60)}`;

/** `$.items[3].k` -> `$.items[].k`. */
export const templateOf = (path: string) => path.replace(/\[\d+\]/g, "[]");

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A schema pattern (`*` = one key) as a regex over a path template. */
const patternRe = (pattern: string) =>
  new RegExp(`^${pattern.split("*").map(escapeRe).join("[^.[\\]]+")}$`);

function lookup(schema: ClosedSchema, path: string): Treatment | undefined {
  const t = templateOf(path);
  const exact = schema.fields[t];
  if (exact !== undefined) return exact;
  for (const [pattern, treatment] of Object.entries(schema.fields)) {
    if (!pattern.includes("*")) continue;
    if (patternRe(pattern).test(t)) return treatment;
  }
  return undefined;
}

/**
 * Whether the keys of the object at `path` sit under a `*` segment of some schema pattern: the
 * pattern's part before that `*` matches `path`. The match is a pattern match over the path
 * template, not a text compare, so a parent that was itself reached through a `*` (`$.m.*.*`,
 * `$.*.*`, `$.rows[].*.*`, `$.m.*.x.*`) counts too (round 2, D1).
 */
function hasWildcardFor(schema: ClosedSchema, path: string): boolean {
  const t = templateOf(path);
  for (const pattern of Object.keys(schema.fields))
    for (let i = pattern.indexOf(".*"); i !== -1; i = pattern.indexOf(".*", i + 1)) {
      const next = pattern[i + 2];
      if (next !== undefined && next !== "." && next !== "[") continue;
      if (patternRe(pattern.slice(0, i)).test(t)) return true;
    }
  return false;
}

/**
 * Whether `path` is LISTED: a field of the schema, or an ancestor of one (`$.a` when `$.a.b` or
 * `$.a[].b` is listed). Every object key must lead to a listed path, whatever its value holds
 * (round 1, B1): a key is written as is, so an unlisted key is free text.
 */
function isListed(schema: ClosedSchema, path: string): boolean {
  if (lookup(schema, path) !== undefined) return true;
  const t = templateOf(path);
  for (const pattern of Object.keys(schema.fields))
    for (let i = 1; i < pattern.length; i++)
      if ((pattern[i] === "." || pattern[i] === "[") && patternRe(pattern.slice(0, i)).test(t))
        return true;
  return false;
}

/** Path syntax inside a key would let it pose as several listed segments (`a.b`, `x[0]`). */
const KEY_PATH_SYNTAX = /[.[\]*]/;

interface Guard {
  readonly identity: Identity;
  readonly entries: readonly IdentityPair[];
}

/**
 * The class of the first configured identity string (folded, by substring: the shared rule,
 * `heldEntries`) or detector finding `value` holds, or `undefined` when it holds none.
 */
function identityIn(value: string, guard: Guard): OutwardClass | undefined {
  const held = heldEntries(value, guard.entries, IDENTITY_WHOLE_MIN_CHARS)[0];
  if (held !== undefined) {
    const kind = guard.entries[held]?.[0];
    return kind === "username" || kind === "hostname" ? kind : "identity";
  }
  return classesIn(value, { identity: guard.identity })[0];
}

/** An id may go out as written: a closed id, no hash look-alike, no identity, no detector finding. */
function verbatimId(value: string, guard: Guard): boolean {
  return CLOSED_ID.test(value) && !malformedHash(value) && identityIn(value, guard) === undefined;
}

function treatString(
  t: Treatment,
  schema: ClosedSchema,
  path: string,
  shown: string,
  value: string,
  guard: Guard,
  ledger: HashLedger,
  owner: string,
): unknown {
  const hash = (raw: string) => hashedValue(schema.tag, raw);
  switch (t.kind) {
    case "text":
      return keepOrHash(value, ownerScope(owner, path), ledger, hash);
    case "id":
      if (isHashedForm(value)) return keepOrHash(value, ownerScope(owner, path), ledger, hash);
      return verbatimId(value, guard) ? value : hash(value);
    case "textRef":
      return { sha256: outwardDigest(schema.tag, value), length: value.length };
    case "closed": {
      if (!t.grammar.test(value)) throw new OutwardRefused("GRAMMAR", shown);
      // Ruling 21:52Z item 1 (#612 D1, #811): an identity in a short closed field refuses.
      const found = identityIn(value, guard);
      if (found !== undefined) throw new OutwardRefused("IDENTITY", shown, found);
      return value;
    }
    case "oneOf":
      if (!t.values.has(value)) throw new OutwardRefused("GRAMMAR", shown);
      return value;
    case "placeholder":
      return t.value;
    case "scalar":
      throw new OutwardRefused("GRAMMAR", shown);
    case "blob":
      throw new OutwardRefused("NOT_A_BLOB", shown);
  }
}

/** The closed form of `value` under `schema` (throws `OutwardRefused`). */
export function closeValue(
  value: unknown,
  schema: ClosedSchema,
  options: CloseOptions = {},
): unknown {
  const identity = options.identity ?? hostIdentity(process.cwd());
  const named = lookedFor(identity);
  const entries: IdentityPair[] = [
    ...named.users.map((u) => ["username", u] as const),
    ...named.hosts.map((h) => ["hostname", h] as const),
    ...(options.identityStrings ?? []).map((s) => ["identity", s] as const),
  ];
  const guard: Guard = { identity, entries };
  const ledger = options.ledger ?? NO_LEDGER;
  const owner = options.owner ?? "";
  // `path` is the real path (lookups, ledger scopes); `shown` is what a refusal names: the path
  // with every key under `*` written as `*` and every index as `[]`, so it holds no value.
  const walk = (node: unknown, path: string, shown: string): unknown => {
    const t = lookup(schema, path);
    // Blobs are digest-only (ruling 21:52Z item 2): a blob path takes a Uint8Array (or Buffer)
    // and nothing else; any other typed array, ArrayBuffer, DataView or number[] refuses (B3).
    if (t?.kind === "blob") {
      if (!(node instanceof Uint8Array)) throw new OutwardRefused("NOT_A_BLOB", shown);
      return { sha256: createHash("sha256").update(node).digest("hex"), bytes: node.length };
    }
    if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer)
      throw new OutwardRefused(t === undefined ? "UNLISTED_FIELD" : "GRAMMAR", shown);
    if (typeof node === "string") {
      if (t === undefined) throw new OutwardRefused("UNLISTED_FIELD", shown);
      return treatString(t, schema, path, shown, node, guard, ledger, owner);
    }
    if (Array.isArray(node))
      return node.map((item, i) => walk(item, `${path}[${i}]`, `${shown}[]`));
    if (node !== null && typeof node === "object") {
      const wild = hasWildcardFor(schema, path);
      return Object.fromEntries(
        Object.entries(node).map(([k, v]) => {
          // A key is outward text too (B1): it must lead to a listed path whatever its value is
          // (a number, a boolean, null, {} or []); under `*` it must also be a closed id holding
          // no identity. A refusal names the parent and withholds the key.
          if (wild && !verbatimId(k, guard)) throw new OutwardRefused("BAD_KEY", `${shown}.*`);
          const child = `${path}.${k}`;
          if (KEY_PATH_SYNTAX.test(k) || !isListed(schema, child))
            throw new OutwardRefused("UNLISTED_FIELD", `${shown}.<key withheld>`);
          return [k, walk(v, child, `${shown}.${wild ? "*" : k}`)];
        }),
      );
    }
    // A leaf that is not a string: listed paths only (B1), finite numbers, booleans and null.
    if (node === undefined) return node; // dropped by JSON
    if (t === undefined) throw new OutwardRefused("UNLISTED_FIELD", shown);
    if (
      !(
        node === null ||
        typeof node === "boolean" ||
        (typeof node === "number" && Number.isFinite(node))
      )
    )
      throw new OutwardRefused("GRAMMAR", shown);
    return node;
  };
  return walk(value, "$", "$");
}

/** Canonical JSON: object keys sorted, no whitespace. */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v !== null && typeof v === "object")
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
      );
    return v;
  };
  return JSON.stringify(norm(value));
}

/** Closes `value`, encodes it as canonical JSON plus a newline, and runs the backstop. */
export function serializeOutward(
  value: unknown,
  schema: ClosedSchema,
  options: CloseOptions = {},
): string {
  const out = `${canonicalJson(closeValue(value, schema, options))}\n`;
  assertOutwardClean([{ path: "value.json", bytes: out }], options);
  return out;
}

/** `serializeOutward`, then `writeOutwardFiles` (exclusive create) of one file into `dir`. */
export function writeOutward(
  dir: string,
  path: string,
  value: unknown,
  schema: ClosedSchema,
  options: CloseOptions = {},
): string {
  const out = serializeOutward(value, schema, options);
  writeOutwardFiles(dir, [{ path, bytes: out }], options);
  return out;
}
