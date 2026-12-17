import type { JsonSchema } from "./validate.ts";

/**
 * Public-R1 evidence pack (outer-loop ruling 2026-12-09 20:2xZ, Option A narrowed; #1186): the
 * measured OSWorld R1 run under the frozen pre-registration v7, recorded on the M2 scorecard's R1
 * row. A pack is one directory under `docs/research/experiments/m2-<name>/`, like an R pack, but
 * it is a DIFFERENT kind: its manifest is `myco.m2.public-r1-pack/1`, it lists exactly row R1, and
 * it holds DERIVED rows and hashes only, never raw VM artifacts. Layout:
 *
 *  - `pack.json`       this manifest;
 *  - `rows.jsonl`      one row per graded attempt (`m2PublicR1RowSchema`), as
 *                      `gradeMeasuredR1Root` graded it plus the DONE hook's decision records;
 *  - `ungraded.jsonl`  one line per (task, arm) `gradeMeasuredR1Root` left ungraded
 *                      (`m2PublicR1UngradedSchema`);
 *  - `README.md`       optional prose.
 *
 * The check is `src/m2/public-r1-pack.ts` (it runs v7's own `analyzePublicR1` over the rows, passed
 * in by `scripts/m2-public-r1-upstream.ts`: no src/ module reaches the upstream grader, #682). The
 * builder is `scripts/m2-public-r1-upstream.ts`, run by `scripts/m2-public-r1-pack.ts`. The run recorded no host load, no reset timing and no
 * attempt ledger or anchor: the manifest says so (`notRecordedByThisRun`), and the check refuses
 * a pack that carries any of those fields or leaves the declaration out.
 */

const SHA256 = { type: "string", pattern: "^[0-9a-f]{64}$" } as const;
const GIT_SHA = { type: "string", pattern: "^[0-9a-f]{40}$" } as const;
const IMAGE_DIGEST = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" } as const;
const ID = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" } as const;
const PACK_NAME = { type: "string", pattern: "^m2-[a-z0-9][a-z0-9-]{0,62}$" } as const;
const RULING = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$" } as const;
const VERIFIER_COMMENT = {
  type: "string",
  pattern:
    "^https://github\\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/pull/[1-9][0-9]*#issuecomment-[1-9][0-9]*$",
} as const;
const CODE = { type: "string", pattern: "^[A-Z][A-Z0-9_:.-]*$" } as const;

export const m2PublicR1PackManifestSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "schema",
    "rows",
    "preregistration",
    "root",
    "registered",
    "expect",
    "files",
    "selection",
    "driverRefusals",
    "parityAssessment",
    "notRecordedByThisRun",
  ],
  properties: {
    schema: { const: "myco.m2.public-r1-pack/1" },
    /** Exactly R1: this kind is never evidence for any other row. */
    rows: { type: "array", minItems: 1, maxItems: 1, items: { const: "R1" } },
    /** The frozen pre-registration the run ran under, by path and the SHA-256 of its bytes. */
    preregistration: {
      type: "object",
      additionalProperties: false,
      required: ["file", "sha256"],
      properties: { file: { type: "string" }, sha256: SHA256 },
    },
    /** The measured results root the builder read: its name and the two attempt files' hashes. */
    root: {
      type: "object",
      additionalProperties: false,
      required: ["name", "recordSha256", "recordLines", "superviseLedgerSha256", "ledgerLines"],
      properties: {
        name: ID,
        recordSha256: SHA256,
        recordLines: { type: "integer", minimum: 1 },
        superviseLedgerSha256: SHA256,
        ledgerLines: { type: "integer", minimum: 1 },
      },
    },
    /** The digests the grader held every run to: v7's provider image and Linux runner image. */
    registered: {
      type: "object",
      additionalProperties: false,
      required: ["imageDigest", "runnerImageDigest"],
      properties: { imageDigest: IMAGE_DIGEST, runnerImageDigest: IMAGE_DIGEST },
    },
    /** What `gradeMeasuredR1Root` returned, as counts the files must match. */
    expect: {
      type: "object",
      additionalProperties: false,
      required: ["graded", "ungraded", "excluded", "superseded"],
      properties: {
        graded: { type: "integer", minimum: 0 },
        ungraded: { type: "integer", minimum: 0 },
        excluded: { type: "integer", minimum: 0 },
        superseded: { type: "integer", minimum: 0 },
      },
    },
    /** SHA-256 of each derived file's exact bytes. */
    files: {
      type: "object",
      additionalProperties: false,
      required: ["rows.jsonl", "ungraded.jsonl"],
      properties: { "rows.jsonl": SHA256, "ungraded.jsonl": SHA256 },
    },
    /** The N8 selection's excluded and superseded attempts (run ids) and its notes. */
    selection: {
      type: "object",
      additionalProperties: false,
      required: ["excluded", "superseded", "notes"],
      properties: {
        excluded: { type: "array", items: ID },
        superseded: { type: "array", items: ID },
        notes: { type: "array", items: { type: "string" } },
      },
    },
    /** Every `REFUSED` line of `drive-logs/<run id>/progress.log` (v7 driverRefusals). */
    driverRefusals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["runId", "timestamp", "code"],
        properties: {
          runId: ID,
          timestamp: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$" },
          code: CODE,
        },
      },
    },
    /**
     * Always null: the parity assessment is not an input this pack carries (it was made before
     * the run), so `analyzePublicR1` is given none and says PARITY_NOT_PASSED. Never faked.
     */
    parityAssessment: { type: "null" },
    /**
     * The process fields this run did not record, and the process checks that therefore cannot be
     * satisfied. Must equal `PUBLIC_R1_NOT_RECORDED` exactly (src/m2/public-r1-pack.ts).
     */
    notRecordedByThisRun: {
      type: "object",
      additionalProperties: false,
      required: ["fields", "unsatisfiedProcessChecks"],
      properties: {
        fields: { type: "array", items: { type: "string" } },
        unsatisfiedProcessChecks: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["check", "needs"],
            properties: {
              check: { type: "string" },
              needs: { type: "array", minItems: 1, items: { type: "string" } },
            },
          },
        },
      },
    },
  },
};

const DECISION: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["seq", "accepted", "verdict", "reasonCodes"],
  properties: {
    seq: { type: "integer", minimum: 1 },
    accepted: { type: "boolean" },
    /** Arm gate-before-done: the gate's verdict. Arm self-check: the self-check step. */
    verdict: { type: "string" },
    reasonCodes: { type: "array", items: CODE },
    /** Arm self-check's `reverify` record only: the dump's probe status, as the hook wrote it. */
    probe: { type: "string" },
  },
};

/**
 * One graded attempt. The `PublicR1Row` fields `analyzePublicR1` reads, plus the run id, the
 * grader's score and codes, the hook's decision records and two hashes that bind the row to the
 * root (`decisionsSha256`: the decision file's bytes; `stampSha256`: the run stamp file's bytes).
 * Closed: no host-load, reset or attempt-anchor field can be added.
 */
export const m2PublicR1RowSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "runId",
    "taskId",
    "arm",
    "taskSetVersion",
    "label",
    "graderVersion",
    "agentClaimedDone",
    "upstreamStatus",
    "upstreamScore",
    "upstreamCodes",
    "lastAction",
    "gateVerdict",
    "imageDigest",
    "decisions",
    "decisionsSha256",
    "stampSha256",
  ],
  properties: {
    runId: ID,
    taskId: ID,
    arm: { type: "string" },
    taskSetVersion: { type: "string" },
    label: { const: "LIVE" },
    graderVersion: { type: "string" },
    agentClaimedDone: { type: "boolean" },
    upstreamStatus: { type: "string", enum: ["pass", "fail", "ungradable"] },
    upstreamScore: { type: ["number", "null"] },
    upstreamCodes: { type: "array", items: CODE },
    /** The last action upstream logged, as the grader read it (`DONE`, `FAIL`, ...), or null. */
    lastAction: { type: ["string", "null"] },
    gateVerdict: {
      anyOf: [{ type: "string", enum: ["verified", "refuted", "uncertain"] }, { type: "null" }],
    },
    imageDigest: { anyOf: [IMAGE_DIGEST, { type: "null" }] },
    /** Arm self-check only: the probe status of the episode's one dump, or `none` (no DONE). */
    selfCheckProbe: { type: "string" },
    decisions: { anyOf: [{ type: "array", items: DECISION }, { type: "null" }] },
    decisionsSha256: { anyOf: [SHA256, { type: "null" }] },
    /** Null only when the run has no stamp file (the grade is then ungradable, RUN_STAMP_MISSING). */
    stampSha256: { anyOf: [SHA256, { type: "null" }] },
  },
};

export const m2PublicR1UngradedSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["taskId", "arm", "code", "runIds"],
  properties: {
    taskId: ID,
    arm: { type: "string" },
    code: {
      type: "string",
      enum: ["ALL_ATTEMPTS_LIMIT_HIT", "NO_RECORD_LINE", "LAST_ATTEMPT_NOT_GRADABLE"],
    },
    runIds: { type: "array", items: ID },
  },
};

/**
 * Committed offline-rebuild anchor for a public-R1 pack (lead ruling outer-20261216T2257Z-anchor,
 * #1398, Option A). Lives outside the pack directory at `<pack parent>/pack-anchors/<pack>.anchor.json`
 * and pins the exact SHA-256 of every pack file the evidence check reads (`pack.json`, `rows.jsonl`,
 * `ungraded.jsonl`), along with the offline rebuild's commit and verifier comment reference.
 * Closed at every level (`additionalProperties: false`); CI fails closed on any mismatch or bad shape.
 */
export const m2PublicR1AnchorSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schema", "pack", "ruling", "rebuild", "files"],
  properties: {
    schema: { const: "myco.m2.public-r1-anchor/1" },
    pack: PACK_NAME,
    ruling: RULING,
    rebuild: {
      type: "object",
      additionalProperties: false,
      required: ["commit", "mergeCommit", "verifierComment"],
      properties: {
        commit: GIT_SHA,
        mergeCommit: GIT_SHA,
        verifierComment: VERIFIER_COMMENT,
      },
    },
    files: {
      type: "object",
      additionalProperties: false,
      required: ["pack.json", "rows.jsonl", "ungraded.jsonl"],
      properties: {
        "pack.json": SHA256,
        "rows.jsonl": SHA256,
        "ungraded.jsonl": SHA256,
      },
    },
  },
};
