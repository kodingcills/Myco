/**
 * `validateEpisode`: the whole `myco.episode/1` and `myco.episode/2` contract, failing closed.
 * The closed schema of the episode's own version (`episodeSchemaFor`; an unknown version is
 * refused), then the rules a schema cannot say:
 *
 *  - ID_MISMATCH: `episodeId` is the sha256 of the canonical episode without it;
 *  - SEQ: actions and observations are numbered 0..n-1 in order, an observation follows an
 *    action that exists, and `not-recorded` means no items;
 *  - OUTCOME: `harness-fault` exactly when a fault is recorded; `verified`/`refuted`/
 *    `uncertain` exactly when the gate decided that verdict; `accepted` exactly when
 *    `verified`; no gate decision on `launch-refused` / `unregistrable`;
 *  - GROUND_TRUTH: a harness-faulted attempt carries no ground truth (it is not an agent
 *    outcome); a grade of a document (non-null `persistedSha256`) needs a `persisted` state
 *    observation with that hash in the episode (a withheld document cannot carry a grade:
 *    it is `document-withheld`, which needs a withheld observation and no persisted one);
 *    a grade with no document is `ungradable`;
 *  - SIMULATED: an episode is real (`simulated: false`) only from a gated trial whose planner
 *    is a Claude model id; every other row must say simulated;
 *  - COST: an estimate is token-derived, so a non-null `estimateUsd` needs both token counts
 *    (an unmeasured cost is null, never 0);
 *  - POLICY (`myco.episode/2` only; a v1 episode has no log and no POLICY rule, so every v1
 *    episode valid before #600 is valid now): track O's decision log (`harness.policy`) is
 *    present, consistent and one the host guard can write (`policyIssues` below);
 *  - the cleanliness scan (`clean.ts`) over every string, and over every blob when given;
 *  - BLOB_*: every observation's file is present, hashes to its name and size, and no blob is
 *    unreferenced.
 */
import { createHash } from "node:crypto";
import {
  EPISODE_POLICY_MAX_DECISIONS,
  EPISODE_POLICY_MAX_ENTRIES,
  EPISODE_POLICY_RULE_CODES,
  EPISODE_SCHEMA_V2,
  episodeSchema,
  episodeSchemaFor,
} from "../../schemas/episode.ts";
import { type JsonSchema, validateSchema } from "../../schemas/validate.ts";
import {
  blobIssues,
  type CleanIssue,
  type CleanIssueCode,
  currentHost,
  type HostFacts,
  stringIssues,
} from "./clean.ts";
import type { Episode, EpisodeBlobs } from "./types.ts";

/**
 * Planner ids whose rows may be real (mirrors `EVIDENCE_PLANNERS` in `src/benchmark/check.ts`;
 * `test/episode/schema.test.ts` pins the two equal). Declared here so the episode writer stays
 * out of the benchmark check's import graph (which reaches the grader's row types).
 */
export const REAL_PLANNERS: ReadonlySet<string> = new Set([
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-haiku-5-5",
  "claude-fable-5-2",
]);

export type EpisodeIssueCode =
  | "SCHEMA"
  | "ID_MISMATCH"
  | "SEQ"
  | "OUTCOME"
  | "GROUND_TRUTH"
  | "SIMULATED"
  | "COST"
  | "POLICY"
  | "BLOB_MISSING"
  | "BLOB_HASH"
  | "BLOB_UNREFERENCED"
  | CleanIssueCode;

/**
 * One refusal. `message` is fixed text chosen by the rule that failed (a code, and for SCHEMA the
 * failed keyword): it never quotes a value from the episode or its blobs, so a refusal returned
 * by the store (`EpisodeStore.write` / `record`) cannot echo an off-list enum value, an unknown
 * key or a blob's name (#919). `path` is built from schema keys and indexes only: a key the
 * episode's schema does not name is written as `{unknown}` (`UNKNOWN_KEY_SEGMENT`), and so is
 * every key below it, so a cleanliness refusal under an unknown key cannot echo it either.
 */
export interface EpisodeIssue {
  readonly code: EpisodeIssueCode;
  readonly path: string;
  readonly message: string;
}

/** The message of a SCHEMA issue: the failed keyword only (`refused: SCHEMA enum`), never the value. */
export const schemaIssueMessage = (keyword: string): string => `refused: SCHEMA ${keyword}`;

/** The path segment that stands for a key the episode's schema does not name (#919). */
export const UNKNOWN_KEY_SEGMENT = ".{unknown}";

/** Every schema a node may match: `$ref` resolved (`#/$defs/` only), `anyOf`/`oneOf` branches. */
function branchesOf(nodes: readonly JsonSchema[], root: JsonSchema): JsonSchema[] {
  const out: JsonSchema[] = [];
  const visit = (n: JsonSchema, depth: number): void => {
    if (depth > 32) return;
    if (n.$ref !== undefined) {
      const name = n.$ref.startsWith("#/$defs/") ? n.$ref.slice("#/$defs/".length) : undefined;
      const resolved = name === undefined ? undefined : root.$defs?.[name];
      if (resolved !== undefined) visit(resolved, depth + 1);
      return;
    }
    out.push(n);
    for (const b of [...(n.anyOf ?? []), ...(n.oneOf ?? [])]) visit(b, depth + 1);
  };
  for (const n of nodes) visit(n, 0);
  return out;
}

/**
 * `cleanIssues` with schema-only paths (#919 D1): the same strings and keys are scanned, but a
 * key no schema branch names becomes `UNKNOWN_KEY_SEGMENT` (and every key under it, which has no
 * schema), so the returned `path` never carries a key the episode chose.
 */
function schemaPathCleanIssues(value: unknown, schema: JsonSchema, host: HostFacts): CleanIssue[] {
  const issues: CleanIssue[] = [];
  const walk = (node: unknown, path: string, nodes: readonly JsonSchema[]): void => {
    if (typeof node === "string") {
      for (const code of stringIssues(node, host)) issues.push({ code, path });
    } else if (Array.isArray(node)) {
      const items = branchesOf(nodes, schema).flatMap((n) => (n.items ? [n.items] : []));
      for (const [i, item] of node.entries()) walk(item, `${path}[${i}]`, items);
    } else if (node !== null && typeof node === "object") {
      const branches = branchesOf(nodes, schema);
      for (const [key, child] of Object.entries(node)) {
        for (const code of stringIssues(key, host)) issues.push({ code, path: `${path}{key}` });
        const children = branches.flatMap((n) =>
          n.properties !== undefined && Object.hasOwn(n.properties, key)
            ? [n.properties[key] as JsonSchema]
            : [],
        );
        walk(
          child,
          children.length > 0 ? `${path}.${key}` : `${path}${UNKNOWN_KEY_SEGMENT}`,
          children,
        );
      }
    }
  };
  walk(value, "$", [schema]);
  return issues;
}

/** JSON with object keys sorted and `undefined` dropped (the hash input and the file bytes). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

export function episodeIdOf(episode: Omit<Episode, "episodeId"> & { episodeId?: string }): string {
  const { episodeId: _ignored, ...rest } = episode;
  return sha256Hex(canonicalJson(rest));
}

const POLICY_RULE_CODES: ReadonlySet<string> = new Set(EPISODE_POLICY_RULE_CODES);
/** Fail-closed codes the guard records with no deciding rule (policy id null). */
const POLICY_NO_RULE_CODES: ReadonlySet<string> = new Set([
  "POLICY_ACTION_UNRECOGNISED",
  "POLICY_ENGINE_ERROR",
  "POLICY_ENGINE_TIMEOUT",
]);

/**
 * The POLICY rules over `harness.policy` (track O's decision log, #600) that a schema cannot
 * say. The record is the host guard's; these refuse one that is garbled or forged. They bind
 * `myco.episode/2` only (the v1 schema has no `harness.policy`, and v1 has no POLICY rule):
 *  - a v2 episode carries it (the writer emits v2 exactly when a guard ran), under
 *    `flags.policy: true`;
 *  - entries are numbered 1..n in order (the guard's own action sequence);
 *  - `decisions` counts the whole log: equal to the entries' tally when not truncated; when
 *    truncated, the entries are exactly the cap, the counts cover more than they show, no kind
 *    is counted below its tally, and the total is at most `EPISODE_POLICY_MAX_DECISIONS`;
 *  - each entry is one the guard can write: `allow` exactly with `POLICY_ALLOWED` and no policy
 *    id; a rule's code with that rule's opaque id; the no-rule fail-closed codes as a deny with
 *    no id; an unparseable config as a deny with its id.
 * No rule joins an entry's `actionSeq` to an action's `seq` (#919): `actionSeq` numbers the
 * guard's decisions, `seq` the recorder's actions, and neither determines the other (a denied
 * call is a decision with no action; `observe`, `wait` and `gate-check` are actions with no
 * decision). docs/data/episode-format.md says why.
 */
function policyIssues(
  ep: Episode,
  bad: (code: EpisodeIssueCode, path: string, message: string) => void,
): void {
  if (ep.schema !== EPISODE_SCHEMA_V2) return;
  const p = ep.harness.policy;
  const at = "$.harness.policy";
  if (p === undefined) {
    bad("POLICY", at, "a myco.episode/2 episode carries the guard's decision log");
    return;
  }
  if (ep.harness.flags.policy !== true)
    bad("POLICY", "$.harness.flags.policy", "a policy decision log needs flags.policy true");
  const tally = { allow: 0, deny: 0, requireApproval: 0 };
  for (const [i, e] of p.entries.entries()) {
    const where = `${at}.entries[${i}]`;
    if (e.actionSeq !== i + 1) bad("POLICY", where, "entries are numbered 1..n in order");
    if (e.decision === "allow") tally.allow += 1;
    else if (e.decision === "deny") tally.deny += 1;
    else tally.requireApproval += 1;
    const ok =
      e.code === "POLICY_ALLOWED"
        ? e.decision === "allow" && e.policyId === null
        : POLICY_RULE_CODES.has(e.code)
          ? e.decision !== "allow" && e.policyId !== null
          : POLICY_NO_RULE_CODES.has(e.code)
            ? e.decision === "deny" && e.policyId === null
            : e.decision === "deny" && e.policyId !== null; // POLICY_CONFIG_INVALID
    if (!ok) bad("POLICY", where, "not a decision the policy guard records");
  }
  const d = p.decisions;
  const total = d.allow + d.deny + d.requireApproval;
  const consistent = p.truncated
    ? p.entries.length === EPISODE_POLICY_MAX_ENTRIES &&
      total > EPISODE_POLICY_MAX_ENTRIES &&
      total <= EPISODE_POLICY_MAX_DECISIONS &&
      d.allow >= tally.allow &&
      d.deny >= tally.deny &&
      d.requireApproval >= tally.requireApproval
    : d.allow === tally.allow &&
      d.deny === tally.deny &&
      d.requireApproval === tally.requireApproval;
  if (!consistent)
    bad("POLICY", `${at}.decisions`, "the decision counts do not match the log's entries");
}

export function validateEpisode(
  value: unknown,
  options: { readonly blobs?: EpisodeBlobs; readonly host?: HostFacts } = {},
): EpisodeIssue[] {
  const host = options.host ?? currentHost();
  // The episode's own version picks its closed schema (#600). An unknown version is checked
  // against v1's, which refuses it at `$.schema` exactly as before v2 existed.
  const version =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as { schema?: unknown }).schema
      : undefined;
  const schema = episodeSchemaFor(version) ?? episodeSchema;
  const schemaIssues = validateSchema(value, schema);
  const clean = schemaPathCleanIssues(value, schema, host).map(
    (i): EpisodeIssue => ({ code: i.code, path: i.path, message: `refused: ${i.code}` }),
  );
  if (schemaIssues.length > 0) {
    return [
      ...schemaIssues.map(
        // The validator's own message can quote the value (`value "x" is not one of …`) or an
        // unknown key, so only its keyword is kept (#919).
        (s): EpisodeIssue => ({
          code: "SCHEMA",
          path: s.path,
          message: schemaIssueMessage(s.keyword),
        }),
      ),
      ...clean,
    ];
  }
  const ep = value as Episode;
  const issues: EpisodeIssue[] = [...clean];
  const bad = (code: EpisodeIssueCode, path: string, message: string) =>
    issues.push({ code, path, message });

  if (episodeSchemaFor(ep.schema) === undefined)
    bad("SCHEMA", "$.schema", "unknown schema version");
  if (episodeIdOf(ep) !== ep.episodeId)
    bad("ID_MISMATCH", "$.episodeId", "episodeId is not the hash of the episode's content");

  // SEQ
  ep.actions.items.forEach((a, i) => {
    if (a.seq !== i) bad("SEQ", `$.actions.items[${i}]`, "actions are numbered 0..n-1 in order");
  });
  ep.observations.items.forEach((o, i) => {
    if (o.seq !== i)
      bad("SEQ", `$.observations.items[${i}]`, "observations are numbered 0..n-1 in order");
    if (o.afterAction !== null && o.afterAction >= ep.actions.items.length)
      bad("SEQ", `$.observations.items[${i}]`, "follows an action that does not exist");
  });
  if (
    ep.actions.capture === "not-recorded" &&
    (ep.actions.items.length > 0 || ep.actions.truncated)
  )
    bad("SEQ", "$.actions", "not-recorded actions carry no items");
  if (
    ep.observations.capture === "not-recorded" &&
    (ep.observations.items.length > 0 || ep.observations.withheld > 0)
  )
    bad("SEQ", "$.observations", "not-recorded observations carry no items");

  // OUTCOME
  const fault = ep.harness.fault;
  if ((ep.outcome === "harness-fault") !== (fault !== null))
    bad(
      "OUTCOME",
      "$.outcome",
      "outcome is harness-fault exactly when a harness fault is recorded",
    );
  if (ep.outcome === "verified" || ep.outcome === "refuted" || ep.outcome === "uncertain") {
    if (ep.gate === null || ep.gate.verdict !== ep.outcome)
      bad("OUTCOME", "$.gate", "a decided outcome needs the gate's verdict of the same name");
  }
  if ((ep.outcome === "launch-refused" || ep.outcome === "unregistrable") && ep.gate !== null)
    bad("OUTCOME", "$.gate", "launch-refused and unregistrable have no gate decision");
  if (ep.gate !== null && ep.gate.accepted !== (ep.gate.verdict === "verified"))
    bad("OUTCOME", "$.gate.accepted", "accepted is true exactly when the verdict is verified");

  // GROUND_TRUTH
  const gt = ep.groundTruth;
  if (ep.outcome === "harness-fault" && !(gt.source === "none" && gt.reason === "harness-fault"))
    bad(
      "GROUND_TRUTH",
      "$.groundTruth",
      "a harness-faulted attempt is not graded as an agent outcome",
    );
  if (gt.source === "none" && gt.reason === "harness-fault" && ep.outcome !== "harness-fault")
    bad(
      "GROUND_TRUTH",
      "$.groundTruth",
      "ground truth says harness fault but the outcome does not",
    );
  if (
    gt.source === "none" &&
    gt.reason === "document-withheld" &&
    (ep.observations.withheld === 0 ||
      ep.observations.items.some((o) => o.kind === "state" && o.label === "persisted"))
  )
    bad(
      "GROUND_TRUTH",
      "$.groundTruth",
      "document-withheld needs a withheld observation and no captured persisted document",
    );
  if (gt.source === "independent-grader") {
    if (gt.persistedSha256 === null && gt.status !== "ungradable")
      bad("GROUND_TRUTH", "$.groundTruth.status", "a grade without a document is ungradable");
    const persisted = ep.observations.items.find(
      (o) => o.kind === "state" && o.label === "persisted",
    );
    // Bound both ways: a captured document must be the graded one, and a graded document must
    // be captured (a withheld one leaves no observation, so the grade would point at nothing).
    if (
      (persisted !== undefined &&
        persisted.kind === "state" &&
        persisted.sha256 !== gt.persistedSha256) ||
      (persisted === undefined && gt.persistedSha256 !== null)
    )
      bad(
        "GROUND_TRUTH",
        "$.groundTruth.persistedSha256",
        "the grade is not of the captured document",
      );
    if (ep.task.fixtureSha256 !== null && gt.fixtureSha256 !== ep.task.fixtureSha256)
      bad(
        "GROUND_TRUTH",
        "$.groundTruth.fixtureSha256",
        "the grade is not against the task's fixture",
      );
  }

  // SIMULATED
  if (!ep.simulated) {
    if (ep.provenance.source !== "gated-trial")
      bad("SIMULATED", "$.simulated", "an episode not from a gated trial is always simulated");
    if (ep.harness.plannerModelId === null || !REAL_PLANNERS.has(ep.harness.plannerModelId))
      bad("SIMULATED", "$.simulated", "a real episode needs a Claude model planner id");
  }

  // COST
  const cost = ep.harness.cost;
  if (cost.estimateUsd !== null && (cost.inputTokens === null || cost.outputTokens === null))
    bad(
      "COST",
      "$.harness.cost",
      "a cost estimate is token-derived: unmeasured tokens mean null, never 0",
    );

  // POLICY (#600)
  policyIssues(ep, bad);

  // BLOBS
  if (options.blobs !== undefined) {
    const referenced = new Set<string>();
    for (const [i, o] of ep.observations.items.entries()) {
      if (o.kind === "ui-status") continue;
      referenced.add(o.file);
      const bytes = options.blobs?.get(o.file);
      const at = `$.observations.items[${i}]`;
      if (bytes === undefined) {
        bad("BLOB_MISSING", at, "the observation's file is missing");
        continue;
      }
      if (sha256Hex(bytes) !== o.sha256 || bytes.length !== o.bytes || !o.file.includes(o.sha256))
        bad("BLOB_HASH", at, "the observation's file does not hash to its name and size");
      for (const code of blobIssues(bytes, o.kind === "screenshot" ? "png" : "text", host))
        bad(code, at, `refused blob: ${code}`);
    }
    // The name is the caller's map key, never checked against a grammar: not quoted (#919).
    for (const file of options.blobs.keys())
      if (!referenced.has(file)) bad("BLOB_UNREFERENCED", "$", "a blob no observation references");
  }
  return issues;
}
