/**
 * Track U's export ALLOWLIST (TIF-265; the closed-schema pattern of #553, the same rules as the
 * episode export's `src/episode/closed.ts`, #556). What `exportDataset` writes carries only
 * closed-type strings.
 *
 * Why: the exporter's leak scan (`hygiene.ts`) is a deny-list, and deny-lists miss path forms.
 * #553's probe corpus got a planted username past it in 40 of 145 raw probes (`C:Users\x`,
 * `\\?\UNC\nas\homes\First Last`, `//nas/homes/First Last`, rootless `\DOCUME~1\First Last`,
 * `\Device\Mup\...`), and in 92 once #542's `redactText` had already turned
 * `C:\Users\First Last\x` into `<path> Last\x`. So the container no longer trusts the scan to
 * keep a path out. It never writes free text:
 *
 *  - a CLOSED field (enum, digest, timestamp, blob file, reason code, version) is written as is
 *    when it matches its grammar; anything else refuses the export, naming the field;
 *  - an id is written as is when it matches `CLOSED_ID`, else as `h-<60 hex>`;
 *  - FREE TEXT (the instruction, typed text, shell commands, UI status, the capture path) is
 *    always `h-<60 hex>`; key and app names are kept only from closed vocabularies (F1);
 *  - the record's desktop facts (`backend`, `image`) are ids.
 *
 * Self-contained on purpose: `src/dataset` may not import `src/episode` or `src/gate`
 * (test/desktops/import-boundary.test.ts), so the table is kept here, over the mirrored
 * `myco.episode/1` and `myco.episode/2` (`./episode.ts`), and `test/dataset/allowlist.test.ts` checks it covers every
 * string path of every variant. The leak scan stays: it runs on the raw episodes (a planted
 * marker or a secret still refuses the export, as a signal that a leak path exists) and on
 * every closed output, as a backstop. Digests are sha256 under a domain tag, unsalted: equal
 * values stay equal; a guessed exact input can be confirmed (as in #553).
 */
import { createHash } from "node:crypto";
import { datasetRecordSchema } from "../../schemas/dataset-export.ts";
import { LOCAL_PROCESS_BACKEND } from "../desktops/local-process.ts";
import { malformedHash, skipsIdentityCheck } from "../export-guard/hash-like.ts";
import {
  heldEntries,
  IDENTITY_WHOLE_MIN_CHARS,
  identityFold,
} from "../export-guard/identity-words.ts";
import { episodeScope, HashLedger, keepOrHash, NO_LEDGER } from "../export-guard/provenance.ts";
import {
  EPISODE_COST_BASIS,
  EPISODE_FAULT_CLASSES,
  EPISODE_NO_GRADE_REASONS,
  EPISODE_OUTCOMES,
  EPISODE_POLICY_ACTUATORS,
  EPISODE_POLICY_CODES,
  EPISODE_POLICY_DECISIONS,
  EPISODE_POLICY_ID_PATTERN,
  EPISODE_POLICY_LOG_SCHEMA,
  EPISODE_SCHEMA,
  EPISODE_SCHEMA_V2,
  EPISODE_SOURCES,
  EPISODE_WRITER,
  type Episode,
  episodeIdOf,
  episodeMirrorSchema,
  episodeMirrorSchemaV2,
} from "./episode.ts";

export const CLOSED_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const CLOSED_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/**
 * The closed arm grammar (#556 round 1, D1, for track U's arms): a first segment of at least two
 * characters that starts with a lower-case letter (`myco-gate`, `hcu+shell`, track U's
 * `scripted-u-e2e`), then at most one `:variant`, using only lower-case letters, digits, `+` and
 * `-`. Never a path: a drive-relative form is refused (a one-letter drive cannot start an arm, and
 * an arm has no `.`, `_`, `/`, `\\` or upper case: `c:users.x`, `C:Users`, `myco-gate:users.x`).
 */
export const ARM_GRAMMAR = /^[a-z][a-z0-9+-]{1,31}(?::[a-z0-9][a-z0-9-]{0,31})?$/;
/**
 * The one hashed form (lead ruling 2026-11-26 23:06Z), the same on every export surface (the
 * episode export uses it too): `h-` plus the first 60 hex (240 bits) of the tagged sha256. It
 * carries no input text and fits the 64-character token cap. No other `h-` string (64 hex, 59
 * or 61 hex, upper case) counts as already hashed, and even this form is kept as is ONLY when the
 * harness produced it (#579 O3, provenance-bound: the caller's `hashLedger` records it for this
 * episode id and path, `src/export-guard/provenance.ts`); an agent's `h-<60 hex>` is re-hashed.
 */
export const HASHED = /^h-[0-9a-f]{60}$/;
/**
 * Looks hashed: an id starting `h-` or `H-` that is not exactly `HASHED` is never kept verbatim
 * (#559 round 3, S1), so a reader can never mistake another `h-` form for a hash. The rule now
 * lives in `src/export-guard/hash-like.ts` (`malformedHash`, #612 D2), shared with the episode
 * export.
 */

export const EXPORT_TEXT_TAG = "myco.dataset.export-text/1";

export function exportDigest(raw: string): string {
  return createHash("sha256").update(`${EXPORT_TEXT_TAG}\u0000${raw}`, "utf8").digest("hex");
}

export const hashed = (raw: string): string => `h-${exportDigest(raw).slice(0, 60)}`;

export type Treatment =
  | { readonly kind: "text" }
  | {
      readonly kind: "id";
      readonly also?: RegExp;
      /** Harness-fixed values: kept as is and exempt from the identity check (exact match). */
      readonly fixed?: readonly string[];
    }
  | { readonly kind: "token"; readonly vocabulary: RegExp }
  | {
      readonly kind: "closed";
      readonly grammar: RegExp;
      /** Fixed vocabulary or a digest: cannot carry a joined identity (exempt from that check). */
      readonly exempt?: true;
    };

/** An identity string and its kind (hygiene.ts `identityStrings`); never printed. */
export type JoinedIdentity = readonly [string, string];

const text: Treatment = { kind: "text" };
const id: Treatment = { kind: "id" };
/**
 * F1 (lead ruling 2026-11-26 22:18Z): agent-produced key and app names go out verbatim ONLY when
 * they are in a closed vocabulary; anything else is digested (`h-<60 hex>`: the schema caps both
 * fields at 64 characters, so the 64-hex form does not fit).
 *
 * KNOWN_KEYS: a key or a key combination, up to three modifiers then one named key, any case
 * (`ctrl+s`, `Return`, `F5`, `ctrl+shift+Tab`).
 */
export const KNOWN_KEYS =
  /^(?:(?:ctrl|control|alt|option|shift|cmd|meta|super)\+){0,3}(?:[a-z0-9]|f(?:[1-9]|1[0-2])|enter|return|escape|esc|tab|space|backspace|delete|del|insert|home|end|pageup|pagedown|up|down|left|right)$/i;
/** REGISTERED_APPS: the app ids a launch action may name (the LibreOffice apps the desktops run). */
export const REGISTERED_APPS = /^(?:localc|lowriter|soffice|libreoffice|scalc|swriter)$/;
const keyName: Treatment = { kind: "token", vocabulary: KNOWN_KEYS };
const appId: Treatment = { kind: "token", vocabulary: REGISTERED_APPS };
const closed = (grammar: RegExp): Treatment => ({ kind: "closed", grammar });
const oneOf = (...values: readonly string[]): Treatment => ({
  kind: "closed",
  grammar: new RegExp(
    `^(?:${values.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`,
  ),
  exempt: true,
});
const digest: Treatment = { kind: "closed", grammar: HEX64, exempt: true };
const timestamp = closed(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/);

/** Every string path of a mirrored episode (`[]` = any index), and its treatment. */
export const EPISODE_FIELD_TREATMENT: Readonly<Record<string, Treatment>> = {
  "$.schema": oneOf(EPISODE_SCHEMA, EPISODE_SCHEMA_V2),
  "$.episodeId": digest,
  "$.outcome": oneOf(...EPISODE_OUTCOMES),
  "$.task.id": id,
  "$.task.family": closed(/^[a-z0-9-]{1,64}$/),
  "$.task.taskSetVersion": closed(/^[A-Za-z0-9._-]{1,64}$/),
  "$.task.faultClass": closed(/^[a-z0-9-]{1,64}$/),
  "$.task.instruction": text,
  "$.task.instructionSha256": digest,
  "$.task.fixtureSha256": digest,
  "$.actions.capture": oneOf("recorded", "not-recorded"),
  "$.actions.items[].kind": oneOf(
    "click",
    "type",
    "key",
    "scroll",
    "launch",
    "wait",
    "shell",
    "gate-check",
    "observe",
  ),
  "$.actions.items[].button": oneOf("left", "right", "middle"),
  "$.actions.items[].text": text,
  "$.actions.items[].keys": keyName,
  "$.actions.items[].app": appId,
  "$.actions.items[].command": text,
  "$.actions.items[].claim": oneOf("done", "not-done", "no-claim"),
  "$.observations.capture": oneOf("recorded", "not-recorded"),
  "$.observations.items[].kind": oneOf("screenshot", "state", "ui-status"),
  "$.observations.items[].mediaType": oneOf("image/png", "text/csv", "application/json"),
  "$.observations.items[].label": oneOf("persisted", "ui-tree", "app-state"),
  "$.observations.items[].sha256": digest,
  // A content-addressed name (hex): exempt from the identity check, like a digest (#556 r3, S1).
  "$.observations.items[].file": {
    kind: "closed",
    grammar: /^blobs\/[0-9a-f]{64}\.(?:png|csv|json)$/,
    exempt: true,
  },
  "$.observations.items[].text": text,
  "$.agentClaim": oneOf("done", "not-done", "no-claim"),
  "$.gate.verdict": oneOf("verified", "refuted", "uncertain"),
  // The mirror's one loosening (src/dataset may not import src/gate): code-shaped strings.
  "$.gate.reasonCodes[]": closed(/^[A-Z][A-Z0-9_]{1,63}$/),
  "$.gate.oracle.family": closed(/^[a-z0-9-]{1,64}$/),
  "$.gate.oracle.version": closed(/^[A-Za-z0-9._-]{1,32}$/),
  "$.gate.oracle.specSha256": digest,
  "$.groundTruth.source": oneOf("independent-grader", "none"),
  "$.groundTruth.graderVersion": closed(/^[a-z0-9][a-z0-9-]{0,47}\/[0-9]{1,6}$/),
  "$.groundTruth.status": oneOf("pass", "fail", "ungradable"),
  "$.groundTruth.fixtureSha256": digest,
  "$.groundTruth.persistedSha256": digest,
  "$.groundTruth.reason": oneOf(...EPISODE_NO_GRADE_REASONS),
  "$.harness.arm": closed(ARM_GRAMMAR),
  "$.harness.plannerModelId": id,
  "$.harness.corrections": oneOf("on", "off"),
  "$.harness.timing.startedAt": timestamp,
  "$.harness.timing.endedAt": timestamp,
  "$.harness.cost.basis": oneOf(EPISODE_COST_BASIS),
  "$.harness.fault.class": oneOf(...EPISODE_FAULT_CLASSES),
  "$.harness.fault.code": closed(/^[A-Z0-9_]{1,64}$/),
  // Track O's decision log (`myco.episode/2`, #919; the episode export's treatment, #600): closed
  // values only, never free text, so a value off its vocabulary refuses the export by path. The
  // opaque policy id is hex from a digest of the host config: exempt from the identity check,
  // like a digest.
  "$.harness.policy.schema": oneOf(EPISODE_POLICY_LOG_SCHEMA),
  "$.harness.policy.configSha256": digest,
  "$.harness.policy.entries[].actuator": oneOf(...EPISODE_POLICY_ACTUATORS),
  "$.harness.policy.entries[].policyId": {
    kind: "closed",
    grammar: new RegExp(EPISODE_POLICY_ID_PATTERN),
    exempt: true,
  },
  "$.harness.policy.entries[].decision": oneOf(...EPISODE_POLICY_DECISIONS),
  "$.harness.policy.entries[].code": oneOf(...EPISODE_POLICY_CODES),
  "$.provenance.source": oneOf(...EPISODE_SOURCES),
  "$.provenance.runId": id,
  "$.provenance.trialKey": id,
  "$.provenance.attemptLedger.schema": oneOf("myco.m2.attempt-event/1"),
  "$.provenance.attemptLedger.headSha256": digest,
  "$.provenance.writer": oneOf(EPISODE_WRITER),
};

/** A versioned name, `name/N` (`local-process/1`, `myco-linux-desktop/1`): closed, never a path. */
export const VERSIONED_NAME = /^[a-z0-9][a-z0-9.-]{0,47}\/[0-9]{1,6}$/;
const desktopId: Treatment = { kind: "id", also: VERSIONED_NAME };
/**
 * The backend names the harness itself writes (`LOCAL_PROCESS_BACKEND`, src/desktops): fixed
 * vocabulary, so exempt from the identity check when the value is EXACTLY one of them (#612 N1:
 * a spaced ComputerName configured as an identity, `<Name>'s MacBook Pro`, has the 3-letter word
 * `pro`, which matched inside `local-process/1` and falsely refused). Any other backend value is
 * an id as before, and is checked.
 */
export const KNOWN_BACKENDS: readonly string[] = [LOCAL_PROCESS_BACKEND];
const backendId: Treatment = { kind: "id", also: VERSIONED_NAME, fixed: KNOWN_BACKENDS };

/** Track U's own free fields of a record: the desktop facts are ids, the capture path is text. */
export const RECORD_FIELD_TREATMENT: Readonly<Record<string, Treatment>> = {
  "$.desktop.backend": backendId,
  "$.desktop.image": desktopId,
  "$.capture.path": text,
};

/** Refused input: names the field, never the value. */
export class OpenValueError extends Error {
  constructor(readonly path: string) {
    super(`${path} is not a closed value and is not a field the export may hash`);
  }
}

export const templateOf = (path: string) => path.replace(/\[\d+\]/g, "[]");

/**
 * The form identity matching compares (#556 round 3, B2/S3; #553's final verdict): full Unicode
 * case folding (NFKC, then upper case, then lower case, so `ß`/`ẞ` become `ss` and a dotless `ı`
 * or dotted `İ` becomes `i`), then letters and digits only (combining marks dropped). So a spaced
 * full name matches every joined form of it (`FirstLast`, `first.last`, `first_last`,
 * `First-Last`), and `GROSS` matches a configured `Groß`, in any case. Accents are stripped too
 * (#579 O2, `stripAccents`: NFD, combining marks removed, `ø`/`ł`/`æ`… transliterated), on both
 * sides, so a configured `josé` matches `JOSE` and `reña` matches `rena`. The fold shared by
 * every export surface (`src/export-guard/identity-words.ts`, #580 O1).
 */
export const fold = (s: string) => identityFold(s);

/**
 * Whether `value` holds an identity string anywhere: folded, joined forms included, the whole
 * string or its first dotted label from 2 characters, or any word of 3 or more characters of a
 * multi-word one (a full name's `First` alone; #580 O1, #609; the rule shared with the episode
 * export, release packaging and Q, `src/export-guard/identity-words.ts`).
 */
const held = (value: string, joined: readonly JoinedIdentity[]) =>
  heldEntries(value, joined, IDENTITY_WHOLE_MIN_CHARS).map((i) => joined[i] as JoinedIdentity);
const holds = (value: string, joined: readonly JoinedIdentity[]) => held(value, joined).length > 0;

/** Where a value sits, for the provenance check (#579 O3): the scope and the harness's ledger. */
interface Site {
  readonly ledger: HashLedger;
  readonly joined: readonly JoinedIdentity[];
  /** The scope of a path: the input episode's id and the path (record paths are prefixed). */
  readonly scope: (path: string) => string;
}

const NO_SITE: Site = { ledger: NO_LEDGER, joined: [], scope: (p) => p };

function treat(
  table: Readonly<Record<string, Treatment>>,
  path: string,
  value: string,
  site: Site = NO_SITE,
): string {
  const t = table[templateOf(path)];
  if (t === undefined) throw new OpenValueError(templateOf(path));
  const joined = site.joined;
  // Provenance-bound (#579 O3, src/export-guard/provenance.ts): an `h-<60 hex>` is kept as is
  // only when the harness produced it (the ledger records it at this scope); any other one, an
  // agent's included, is hashed like any other value.
  const keep = () => keepOrHash(value, site.scope(path), site.ledger, hashed);
  switch (t.kind) {
    case "text":
      return keep();
    // An id or token that would be kept verbatim but holds an identity string (even joined,
    // `<Name>2`) is digested instead (lead ruling 21:52Z).
    case "id":
      // A harness-produced hashed id is closed (it carries nothing): kept (#556 r3, S2; #579).
      if (HASHED.test(value)) return keep();
      if (malformedHash(value)) return hashed(value);
      if (t.fixed?.includes(value) === true) return value;
      return (CLOSED_ID.test(value) || t.also?.test(value) === true) && !holds(value, joined)
        ? value
        : hashed(value);
    case "token":
      if (HASHED.test(value)) return keep();
      return t.vocabulary.test(value) && !holds(value, joined) ? value : hashed(value);
    case "closed":
      if (!t.grammar.test(value)) throw new OpenValueError(templateOf(path));
      return value;
  }
}

function walk(
  table: Readonly<Record<string, Treatment>>,
  node: unknown,
  path: string,
  site: Site,
): unknown {
  if (typeof node === "string") return treat(table, path, node, site);
  if (Array.isArray(node)) return node.map((item, i) => walk(table, item, `${path}[${i}]`, site));
  if (node !== null && typeof node === "object")
    return Object.fromEntries(
      Object.entries(node).map(([k, v]) => [k, walk(table, v, `${path}.${k}`, site)]),
    );
  return node;
}

/**
 * The closed form of an episode; `episodeId` recomputed over the closed content. `ledger` is
 * the harness's hash ledger (#579 O3): only an `h-<60 hex>` it records for this episode id and
 * path is kept as is.
 */
export function closeEpisode(
  ep: Episode,
  joined: readonly JoinedIdentity[] = [],
  ledger: HashLedger = NO_LEDGER,
): Episode {
  const id = String(ep.episodeId);
  const site: Site = { ledger, joined, scope: (path) => episodeScope(id, path) };
  const { episodeId: _old, ...rest } = walk(
    EPISODE_FIELD_TREATMENT,
    { ...ep, episodeId: "0".repeat(64) },
    "$",
    site,
  ) as Episode;
  return { ...rest, episodeId: episodeIdOf(rest) } as Episode;
}

/** The scope prefix of a record's free fields (bound to the record's closed episode id). */
export const RECORD_SCOPE = "record:";

/**
 * The closed form of a record's free fields (`desktop.backend`, `desktop.image`, `capture.path`).
 * A harness-produced `h-<60 hex>` is bound to the record's own `episode.id` (#579 O3).
 */
export function closeRecordFields<
  T extends { desktop: { backend: string; image: string }; capture: { path: string } },
>(record: T, joined: readonly JoinedIdentity[] = [], ledger: HashLedger = NO_LEDGER): T {
  const id = String((record as { episode?: { id?: unknown } }).episode?.id ?? "");
  const site: Site = {
    ledger,
    joined,
    scope: (path) => episodeScope(id, `${RECORD_SCOPE}${path}`),
  };
  return {
    ...record,
    desktop: {
      ...record.desktop,
      backend: treat(RECORD_FIELD_TREATMENT, "$.desktop.backend", record.desktop.backend, site),
      image: treat(RECORD_FIELD_TREATMENT, "$.desktop.image", record.desktop.image, site),
    },
    capture: {
      ...record.capture,
      path: treat(RECORD_FIELD_TREATMENT, "$.capture.path", record.capture.path, site),
    },
  };
}

/**
 * The hash ledger of a CLOSED container's episodes and records (#579 O3), as a harness import
 * records it: every `h-<60 hex>` at a field the export hashes, bound to its episode id and path
 * (a record's to its `episode.id` and `record:` path). Only for a container the harness wrote
 * and that validated (`containerHashLedger` in export.ts checks that first).
 */
export function hashLedgerOf(
  episodes: readonly Episode[],
  records: readonly unknown[] = [],
  into: HashLedger = new HashLedger(),
): HashLedger {
  for (const ep of episodes)
    for (const { real, value: v, key } of stringLeaves(ep)) {
      const t = key ? undefined : EPISODE_FIELD_TREATMENT[templateOf(real)];
      if (t !== undefined && t.kind !== "closed" && HASHED.test(v))
        into.record(episodeScope(String(ep.episodeId), real), v);
    }
  for (const r of records) {
    const id = String((r as { episode?: { id?: unknown } } | null)?.episode?.id ?? "");
    for (const { real, value: v, key } of stringLeaves(r)) {
      const t = key ? undefined : RECORD_FIELD_TREATMENT[real];
      if (t !== undefined && t.kind !== "closed" && HASHED.test(v))
        into.record(episodeScope(id, `${RECORD_SCOPE}${real}`), v);
    }
  }
  return into;
}

function accepts(t: Treatment | undefined, value: string): boolean {
  if (t === undefined) return false;
  switch (t.kind) {
    case "text":
      return HASHED.test(value);
    case "id":
      if (malformedHash(value)) return false;
      return HASHED.test(value) || CLOSED_ID.test(value) || t.also?.test(value) === true;
    case "token":
      return t.vocabulary.test(value) || HASHED.test(value);
    case "closed":
      return t.grammar.test(value);
  }
}

/** A key that may appear in a reported path: a plain identifier (every schema key is one). */
const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** One string leaf: where it is reported, where it really is, and whether it is a key. */
interface Leaf {
  /** The path a refusal names: a key that is not plain or holds an identity is `<key>`. */
  readonly path: string;
  /** The real path (keys never masked), for looking up the field's treatment (#609 r1 D1). */
  readonly real: string;
  /**
   * The templated path, one segment per key (`keyTemplate`): what a key is matched against a
   * schema's key paths by, so a key holding `.` or `[` is never read as a schema path (#927).
   */
  readonly tpl: string;
  readonly value: string;
  /** The leaf is an object key (at `real`), not a value. */
  readonly key: boolean;
}

/**
 * One key segment of a templated path: the key JSON-quoted, so a key is always ONE segment. A
 * hand-edited key `items[31].seq` under `$.actions` is `$."actions"."items[31].seq"`, never the
 * schema path `$."actions"."items"[]."seq"`; the manifest's real key `records.jsonl` under `files`
 * is `$."files"."records.jsonl"`, never the two keys `records` and `jsonl` (#927).
 */
const keySegment = (k: string) => `.${JSON.stringify(k)}`;

/**
 * Every string leaf of a JSON value with its path, iteratively (no recursion: a deep value cannot
 * overflow). Paths go into refusals, so a key is never echoed unless it is a plain identifier
 * that holds no identity string (#559 round 2, B1, as `scanForLeaks` masks a leaking key): any
 * other key appears as `<key>` in the REPORTED path, and is itself returned as a key leaf, so an
 * identity in a key is still found. The REAL path keeps every key: a field's treatment is looked
 * up by it, so a schema key that happens to hold an identity needle (`task` holds `as`,
 * `taskSetVersion` holds `set` and `on`) never hides the values under it (#609 round 1, D1).
 */
function stringLeaves(value: unknown, joined: readonly JoinedIdentity[] = []): Leaf[] {
  const out: Leaf[] = [];
  const stack: Array<readonly [unknown, string, string, string]> = [[value, "$", "$", "$"]];
  while (stack.length > 0) {
    const [node, path, real, tpl] = stack.pop() as readonly [unknown, string, string, string];
    if (typeof node === "string") out.push({ path, real, tpl, value: node, key: false });
    else if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--)
        stack.push([node[i], `${path}[${i}]`, `${real}[${i}]`, `${tpl}[]`]);
    } else if (node !== null && typeof node === "object") {
      const entries = Object.entries(node);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [k, v] = entries[i] as [string, unknown];
        const shown = SAFE_KEY.test(k) && !holds(k, joined) ? k : "<key>";
        const at = `${tpl}${keySegment(k)}`;
        stack.push([v, `${path}.${shown}`, `${real}.${k}`, at]);
        if (shown === "<key>")
          out.push({ path: `${path}.<key>`, real: `${real}.${k}`, tpl: at, value: k, key: true });
      }
    }
  }
  return out;
}

/**
 * Track U's schema keys (#609 round 3, D2): every key path the episode mirror's and the record's
 * JSON schemas name (templated, `[]` for an array item), taken from the SCHEMAS, as the manifest's
 * are. Not from the field tables: those list string fields only, so the key of a number, boolean
 * or object field (`$.harness.cost.outputTokens`, `$.desktop.networkEnforced`) was checked as
 * input and a clean export was refused for a configured name inside it. Both episode versions'
 * mirrors (#919 round 2, D3): built from v1 alone, every `harness.policy` key of a v2 episode
 * was checked as input, so a configured name such as `act` or `deny` refused a clean v2 export.
 */
export const EPISODE_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  ...schemaKeyPaths(episodeMirrorSchema),
  ...schemaKeyPaths(episodeMirrorSchemaV2),
]);
export const RECORD_SCHEMA_KEYS: ReadonlySet<string> = schemaKeyPaths(datasetRecordSchema);
/** The same key paths, one segment per key (`keyTemplate`), as a key is matched (#927). */
export const EPISODE_SCHEMA_KEY_TEMPLATES: ReadonlySet<string> =
  schemaKeyTemplates(episodeMirrorSchema);
export const RECORD_SCHEMA_KEY_TEMPLATES: ReadonlySet<string> =
  schemaKeyTemplates(datasetRecordSchema);

/** Strings of a closed episode outside their closed output grammar (paths, never values). */
export function openEpisodeStrings(ep: unknown): string[] {
  return stringLeaves(ep)
    .filter((l) => l.key || !accepts(EPISODE_FIELD_TREATMENT[templateOf(l.real)], l.value))
    .map((l) => l.path);
}

/** A record's free fields outside their closed output grammar (paths, never values). */
export function openRecordStrings(record: unknown): string[] {
  const r = record as {
    desktop?: Record<string, unknown>;
    capture?: Record<string, unknown>;
  } | null;
  const out: string[] = [];
  for (const [path, v] of [
    ["$.desktop.backend", r?.desktop?.backend],
    ["$.desktop.image", r?.desktop?.image],
    ["$.capture.path", r?.capture?.path],
  ] as const)
    if (typeof v !== "string" || !accepts(RECORD_FIELD_TREATMENT[path], v)) out.push(path);
  return out;
}

/**
 * Joined identity strings (`<Name>2`, `xx<name>`) in the strings a closed episode or record keeps
 * verbatim: any non-exempt closed field, and an id or token that is not a digest. Kinds and
 * paths only, never values. Closing digests ids and tokens that hold one, so after closing this
 * finds only closed pattern fields (a task family, a task-set id, a version), which refuse the
 * export; on a hand-edited container it finds them anywhere.
 */
export function joinedIdentity(
  value: unknown,
  joined: readonly JoinedIdentity[],
  table: "episode" | "record" = "episode",
): Array<{ readonly kind: string; readonly path: string }> {
  const fields = table === "episode" ? EPISODE_FIELD_TREATMENT : RECORD_FIELD_TREATMENT;
  const keys = table === "episode" ? EPISODE_SCHEMA_KEY_TEMPLATES : RECORD_SCHEMA_KEY_TEMPLATES;
  const out: Array<{ kind: string; path: string }> = [];
  for (const { path, real, tpl, value: v, key } of stringLeaves(value, joined)) {
    if (key) {
      // A key at a path the episode or record JSON schema names (every key of every type, not
      // only string fields) is skipped here: its name is the format's own vocabulary, taken from
      // the schema, never from input. The values under it are still checked, by their real path,
      // below. Any other key (only a hand-edited container has one) is checked like a value and
      // reported as `<key>` (#609 round 3, D2). The match is one segment per key, so a key that
      // holds `.` or `[` (`items[31].seq`) is never taken for a schema path (#927).
      if (!keys.has(tpl)) for (const [kind] of held(v, joined)) out.push({ kind, path });
      continue;
    }
    // #609 round 1, D1: looked up by the REAL path, so a masked schema key hides nothing.
    const t = fields[templateOf(real)];
    if (t === undefined || t.kind === "text" || (t.kind === "closed" && t.exempt)) continue;
    // #612 D1: an `h-<60 hex>` skips the check only in a field the exporter hashes (an id or a
    // token); in a closed-pattern field (task family, task-set version, fault class, oracle
    // family) it is checked like any other value.
    if (skipsIdentityCheck(t.kind, v)) continue;
    if (t.kind === "id" && t.fixed?.includes(v) === true) continue; // #612 N1

    for (const [kind] of held(v, joined)) out.push({ kind, path });
  }
  return out;
}

/**
 * The strings a writer puts in a manifest from its own fixed vocabulary, never from input
 * (#609 round 2, N1): the schema's key names (templated real paths, `[]` for an array item) and,
 * per templated path, the exact constant values it writes there (its schema id, its version).
 */
export interface ManifestFixed {
  readonly keys: ReadonlySet<string>;
  /** The same key paths, one segment per key (`schemaKeyTemplates`): what a key is matched by. */
  readonly keyTemplates: ReadonlySet<string>;
  readonly values: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * The key paths a JSON schema's `properties` and `items` name (templated, `$`-rooted), through
 * every `anyOf` / `oneOf` branch (the episode mirror's variants and nullable objects).
 */
export function schemaKeyPaths(schema: unknown): Set<string> {
  return walkSchemaKeys(schema, (k) => `.${k}`);
}

/**
 * The same key paths, one JSON-quoted segment per key (`$."harness"."cost"."outputTokens"`,
 * `$."actions"."items"[]."seq"`): the form a key is matched in, so the match never depends on
 * what characters a key holds (#927).
 */
export function schemaKeyTemplates(schema: unknown): Set<string> {
  return walkSchemaKeys(schema, keySegment);
}

function walkSchemaKeys(schema: unknown, segment: (k: string) => string): Set<string> {
  const out = new Set<string>();
  const stack: Array<readonly [unknown, string]> = [[schema, "$"]];
  while (stack.length > 0) {
    const [s, path] = stack.pop() as readonly [unknown, string];
    if (s === null || typeof s !== "object") continue;
    const node = s as {
      properties?: Record<string, unknown>;
      items?: unknown;
      anyOf?: readonly unknown[];
      oneOf?: readonly unknown[];
    };
    for (const [name, sub] of Object.entries(node.properties ?? {})) {
      out.add(`${path}${segment(name)}`);
      stack.push([sub, `${path}${segment(name)}`]);
    }
    if (node.items !== undefined) stack.push([node.items, `${path}[]`]);
    for (const branch of [...(node.anyOf ?? []), ...(node.oneOf ?? [])]) stack.push([branch, path]);
  }
  return out;
}

/**
 * Identity strings in a manifest (or any closed JSON whose strings are codes, versions and
 * digests): every string leaf that is not a 64-hex digest, folded. Kinds and paths only. With
 * `fixed`, a key the schema names and a value the writer's own constant puts at that path are
 * not identity: they never come from input, so a short configured string inside the exporter's
 * name or a key (`co` in `records`) does not refuse a clean export (#609 round 2, N1). The
 * exporter and `validateContainer` pass the SAME `fixed`, so they agree.
 */
export function manifestIdentity(
  value: unknown,
  joined: readonly JoinedIdentity[],
  fixed?: ManifestFixed,
): Array<{ readonly kind: string; readonly path: string }> {
  const out: Array<{ kind: string; path: string }> = [];
  for (const { path, real, tpl, value: v, key } of stringLeaves(value, joined)) {
    // A key is matched one segment per key (#927, round 2's N9): a hand-edited key
    // `records[31].label` is not the schema path `$.records[].label`.
    const at = templateOf(real);
    if (key ? fixed?.keyTemplates.has(tpl) === true : fixed?.values.get(at)?.has(v) === true)
      continue;
    if (
      HEX64.test(v) ||
      /^blobs\/[0-9a-f]{64}\.[a-z]+$/.test(v) ||
      /^episodes\/[0-9a-f]{64}\.json$/.test(v)
    )
      continue;
    for (const [kind] of held(v, joined)) out.push({ kind, path });
  }
  return out;
}
