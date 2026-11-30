/**
 * #919: track U's dataset mirror reads `myco.episode/2` (#600's track O decision log,
 * `harness.policy`). The v2 mirror is pinned to main's own contract (schemas/episode.ts and
 * src/episode/validate.ts, which #809 merged): the schema equals main's v2 schema with the v1
 * mirror's one documented loosening, the policy vocabularies equal main's, and main's
 * `validateEpisode` and U's `episodeProblem` accept and refuse the same v2 episodes, at the same
 * path. Then the export and the container: a record names its episode's own version, the
 * manifest names the newest version it holds (a v1-only export is unchanged), and
 * `validateContainer` holds both to that.
 *
 * Also #919 item 2: the log's `actionSeq` numbers the guard's decisions and does not join the
 * episode's action `seq`; neither main nor U refuses a log over a different number of actions.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DATASET_EPISODE_SCHEMAS } from "../../schemas/dataset-export.ts";
import * as main from "../../schemas/episode.ts";
import { EPISODE_SCHEMA_KEYS } from "../../src/dataset/closed.ts";
import {
  draftEpisode,
  EPISODE_MIRROR_PINNED_AT,
  EPISODE_POLICY_ACTUATORS,
  EPISODE_POLICY_CODES,
  EPISODE_POLICY_DECISIONS,
  EPISODE_POLICY_ID_PATTERN,
  EPISODE_POLICY_LOG_SCHEMA,
  EPISODE_POLICY_MAX_DECISIONS,
  EPISODE_POLICY_MAX_ENTRIES,
  EPISODE_POLICY_NO_RULE_CODES,
  EPISODE_POLICY_RULE_CODES,
  EPISODE_SCHEMA_V2,
  EPISODE_SCHEMAS,
  EPISODE_V2_MIRROR_PINNED_AT,
  type Episode,
  type EpisodePolicyEntry,
  type EpisodePolicyRecord,
  episodeIdOf,
  episodeMirrorSchema,
  episodeMirrorSchemaFor,
  episodeMirrorSchemaV2,
  mirrorPinFor,
} from "../../src/dataset/episode.ts";
import {
  CONTAINER_PROBLEM_CODES,
  type ExportCandidate,
  ExportRefused,
  episodeProblem,
  exportDataset,
  MANIFEST_FIXED,
  validateContainer,
} from "../../src/dataset/export.ts";
import { validateEpisode } from "../../src/episode/validate.ts";

const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const HOST = { home: "/nonexistent-home-u", tmp: "/nonexistent-tmp-u", user: "nobody-u" };
const FIXTURE_SHA = sha("pristine fixture");
const DOC = Buffer.from("id,qty\nEMP-0001,42\n");
const NOW = () => new Date("2026-11-30T16:00:00.000Z");

/** A log of 5 decisions, one of each shape the guard writes. */
const LOG: EpisodePolicyRecord = {
  schema: "myco.policy.log/1",
  configSha256: "9".repeat(64),
  truncated: false,
  decisions: { allow: 1, deny: 3, requireApproval: 1 },
  entries: [
    {
      actionSeq: 1,
      actuator: "app-adapter.act",
      policyId: null,
      decision: "allow",
      code: "POLICY_ALLOWED",
    },
    {
      actionSeq: 2,
      actuator: "desktop-transport.act",
      policyId: "pol-0123456789ab",
      decision: "deny",
      code: "POLICY_OVERWRITE_ORIGINAL",
    },
    {
      actionSeq: 3,
      actuator: "app-adapter.act",
      policyId: "pol-ba9876543210",
      decision: "require-approval",
      code: "POLICY_FLAGGED_SCREEN",
    },
    {
      actionSeq: 4,
      actuator: "linux-actuator.act",
      policyId: null,
      decision: "deny",
      code: "POLICY_ENGINE_TIMEOUT",
    },
    {
      actionSeq: 5,
      actuator: "cross-app.calc-set",
      policyId: "pol-00000000beef",
      decision: "deny",
      code: "POLICY_CONFIG_INVALID",
    },
  ],
};

function readdress(ep: Record<string, unknown>): Episode {
  const { episodeId: _drop, ...rest } = ep;
  return { ...(rest as Omit<Episode, "episodeId">), episodeId: episodeIdOf(rest as never) };
}

/** A graded, gate-bound v1 episode (3 recorded actions) for task/run `k`. */
function v1(k: number, simulated = true): Episode {
  const instruction = `Set record EMP-0001, column qty, to "42", and save. (${k})`;
  return draftEpisode({
    outcome: "verified",
    simulated,
    task: {
      id: `task-${k}`,
      family: "calc-record-edit",
      taskSetVersion: null,
      faultClass: null,
      instruction,
      instructionSha256: sha(instruction),
      fixtureSha256: FIXTURE_SHA,
    },
    actions: [
      { kind: "launch", app: "localc" },
      { kind: "type", text: "42" },
      { kind: "key", keys: "ctrl+s" },
    ],
    observations: [{ afterAction: 0, text: "opened" }],
    withheld: 0,
    agentClaim: "done",
    gate: { verdict: "verified", accepted: true, reasonCodes: ["ORACLE_PASS"], oracle: null },
    groundTruth: {
      source: "independent-grader",
      graderVersion: "false-completion-grader/1",
      status: "pass",
      targetSatisfied: true,
      mismatchCount: 0,
      fixtureSha256: FIXTURE_SHA,
      persistedSha256: sha(DOC),
    },
    arm: "hcu+shell",
    plannerModelId: null,
    startedAt: null,
    endedAt: null,
    source: "gated-trial",
    runId: `run-${k}`,
    trialKey: `task-${k}:run-${k}`,
    persisted: DOC,
  });
}

/** `v1(k)` as a `myco.episode/2` carrying `log` under `flags.policy: true`. */
function v2(k: number, log: unknown = LOG, over: Record<string, unknown> = {}): Episode {
  const base = v1(k);
  return readdress({
    ...base,
    schema: EPISODE_SCHEMA_V2,
    harness: { ...base.harness, flags: { ...base.harness.flags, policy: true }, policy: log },
    ...over,
  });
}

function candidate(ep: Episode): ExportCandidate {
  return {
    episode: ep,
    fixtureSha256: FIXTURE_SHA,
    gate: {
      apiVersion: "myco.gate/v1",
      verdict: "verified",
      accepted: true,
      reasonCodes: ["ORACLE_PASS"],
      request: { taskId: ep.task.id, runId: ep.provenance.runId },
    },
    capture: { path: "doc.csv", format: "csv", bytes: DOC },
    desktop: {
      backend: "local-process/1",
      isolation: "process",
      networkEnforced: false,
      image: "myco-linux-desktop/1",
    },
  };
}

const out = () => join(mkdtempSync(join(tmpdir(), "myco-u-v2-")), "ds");
const blobsOf = () => new Map([[`blobs/${sha(DOC)}.csv`, Uint8Array.from(DOC)]]);

/** Main's v2 schema with the v1 mirror's one documented loosening (reason codes as a pattern). */
function loosenedMainV2(): unknown {
  const copy = JSON.parse(JSON.stringify(main.episodeSchemaV2));
  const items = copy.properties.gate.anyOf[1].properties.reasonCodes.anyOf[0].items;
  delete items.enum;
  items.pattern = "^[A-Z][A-Z0-9_]{0,63}$";
  return copy;
}

describe("the v2 mirror is pinned to main's own myco.episode/2", () => {
  it("the v2 schema equals main's, apart from the v1 mirror's documented reason-code loosening", () => {
    expect(JSON.parse(JSON.stringify(episodeMirrorSchemaV2))).toEqual(loosenedMainV2());
    // Derived from the v1 mirror: only `schema` and `harness.policy` differ.
    const v2Props = episodeMirrorSchemaV2.properties as Record<string, unknown>;
    const v1Props = episodeMirrorSchema.properties as Record<string, unknown>;
    for (const key of Object.keys(v1Props).filter((k) => k !== "schema" && k !== "harness"))
      expect(v2Props[key], key).toEqual(v1Props[key]);
  });

  it("the versions and the policy vocabularies equal main's", () => {
    expect([...EPISODE_SCHEMAS]).toEqual([...main.EPISODE_SCHEMAS]);
    expect([...DATASET_EPISODE_SCHEMAS]).toEqual([...EPISODE_SCHEMAS]);
    expect(EPISODE_POLICY_LOG_SCHEMA).toBe(main.EPISODE_POLICY_LOG_SCHEMA);
    expect(EPISODE_POLICY_MAX_ENTRIES).toBe(main.EPISODE_POLICY_MAX_ENTRIES);
    expect(EPISODE_POLICY_MAX_DECISIONS).toBe(main.EPISODE_POLICY_MAX_DECISIONS);
    expect([...EPISODE_POLICY_DECISIONS]).toEqual([...main.EPISODE_POLICY_DECISIONS]);
    expect([...EPISODE_POLICY_CODES]).toEqual([...main.EPISODE_POLICY_CODES]);
    expect([...EPISODE_POLICY_RULE_CODES]).toEqual([...main.EPISODE_POLICY_RULE_CODES]);
    expect([...EPISODE_POLICY_ACTUATORS]).toEqual([...main.EPISODE_POLICY_ACTUATORS]);
    expect(EPISODE_POLICY_ID_PATTERN).toBe(main.EPISODE_POLICY_ID_PATTERN);
    // The no-rule codes are the codes that are neither allow, a rule's, nor the config refusal.
    expect([...EPISODE_POLICY_NO_RULE_CODES].sort()).toEqual(
      main.EPISODE_POLICY_CODES.filter(
        (c) =>
          c !== "POLICY_ALLOWED" &&
          c !== "POLICY_CONFIG_INVALID" &&
          !(main.EPISODE_POLICY_RULE_CODES as readonly string[]).includes(c),
      ).sort(),
    );
  });

  it("the manifest's fixed vocabulary (#609 r2 N1) holds both versions and both pins, exactly", () => {
    expect(MANIFEST_FIXED.values.get("$.episodeFormat.schema")).toEqual(
      new Set(["myco.episode/1", "myco.episode/2"]),
    );
    expect(MANIFEST_FIXED.values.get("$.episodeFormat.mirrorPinnedAt")).toEqual(
      new Set([EPISODE_MIRROR_PINNED_AT, EPISODE_V2_MIRROR_PINNED_AT]),
    );
  });

  it("a version picks its schema; any other version gets none", () => {
    expect(episodeMirrorSchemaFor("myco.episode/1")).toBe(episodeMirrorSchema);
    expect(episodeMirrorSchemaFor("myco.episode/2")).toBe(episodeMirrorSchemaV2);
    for (const other of ["myco.episode/3", "", null, undefined, 2])
      expect(episodeMirrorSchemaFor(other), String(other)).toBeUndefined();
    expect(mirrorPinFor("myco.episode/1")).toBe(EPISODE_MIRROR_PINNED_AT);
    expect(mirrorPinFor("myco.episode/2")).toBe(EPISODE_V2_MIRROR_PINNED_AT);
    expect(EPISODE_V2_MIRROR_PINNED_AT).toMatch(/^[0-9a-f]{40}$/);
    expect(EPISODE_V2_MIRROR_PINNED_AT).not.toBe(EPISODE_MIRROR_PINNED_AT);
  });
});

/** `LOG` with entry `i` replaced. */
const withEntry = (i: number, e: Partial<EpisodePolicyEntry>): EpisodePolicyRecord => ({
  ...LOG,
  entries: LOG.entries.map((x, n) => (n === i ? { ...x, ...e } : x)),
});

/** A truncated log: `EPISODE_POLICY_MAX_ENTRIES` allows shown, `counts` counted. */
function truncated(counts: EpisodePolicyRecord["decisions"], shown = 1000): EpisodePolicyRecord {
  return {
    ...LOG,
    truncated: true,
    decisions: counts,
    entries: Array.from({ length: shown }, (_, i) => ({
      actionSeq: i + 1,
      actuator: "app-adapter.act" as const,
      policyId: null,
      decision: "allow" as const,
      code: "POLICY_ALLOWED" as const,
    })),
  };
}

describe("main's validateEpisode and U's episodeProblem agree on every v2 episode (POLICY rules)", () => {
  /** [name, the episode, the path both must name (null: both accept)]. */
  const flags = (policy: boolean | null) => {
    const base = v2(1);
    return readdress({
      ...base,
      harness: { ...base.harness, flags: { ...base.harness.flags, policy } },
    });
  };
  const noLog = () => {
    const { policy: _p, ...harness } = v2(1).harness;
    return readdress({ ...v2(1), harness });
  };
  const cases: Array<[string, Episode, string | null]> = [
    ["a valid log", v2(1), null],
    [
      "a log at the cap, untruncated",
      v2(1, { ...truncated({ allow: 1000, deny: 0, requireApproval: 0 }), truncated: false }),
      null,
    ],
    ["a truncated log", v2(1, truncated({ allow: 1500, deny: 7, requireApproval: 0 })), null],
    ["a v2 episode with no log", noLog(), "$.harness.policy"],
    ["flags.policy null", flags(null), "$.harness.flags.policy"],
    ["flags.policy false", flags(false), "$.harness.flags.policy"],
    ["an actionSeq gap", v2(1, withEntry(2, { actionSeq: 7 })), "$.harness.policy.entries[2]"],
    [
      "entries swapped",
      v2(1, { ...LOG, entries: [LOG.entries[1], LOG.entries[0], ...LOG.entries.slice(2)] }),
      "$.harness.policy.entries[0]",
    ],
    [
      "an allow with a policy id",
      v2(1, withEntry(0, { policyId: "pol-0123456789ab" })),
      "$.harness.policy.entries[0]",
    ],
    [
      "POLICY_ALLOWED as a deny",
      v2(1, withEntry(0, { decision: "deny" })),
      "$.harness.policy.entries[0]",
    ],
    [
      "a rule's code as an allow",
      v2(1, withEntry(1, { decision: "allow" })),
      "$.harness.policy.entries[1]",
    ],
    [
      "a rule's code with no id",
      v2(1, withEntry(1, { policyId: null })),
      "$.harness.policy.entries[1]",
    ],
    [
      "a no-rule code as a require-approval",
      v2(1, withEntry(3, { decision: "require-approval" })),
      "$.harness.policy.entries[3]",
    ],
    [
      "a no-rule code with an id",
      v2(1, withEntry(3, { policyId: "pol-0123456789ab" })),
      "$.harness.policy.entries[3]",
    ],
    [
      "a config refusal with no id",
      v2(1, withEntry(4, { policyId: null })),
      "$.harness.policy.entries[4]",
    ],
    [
      "a config refusal as an allow",
      v2(1, withEntry(4, { decision: "allow" })),
      "$.harness.policy.entries[4]",
    ],
    [
      "allow miscounted",
      v2(1, { ...LOG, decisions: { ...LOG.decisions, allow: 2 } }),
      "$.harness.policy.decisions",
    ],
    [
      "deny miscounted",
      v2(1, { ...LOG, decisions: { ...LOG.decisions, deny: 2 } }),
      "$.harness.policy.decisions",
    ],
    [
      "require-approval miscounted",
      v2(1, { ...LOG, decisions: { ...LOG.decisions, requireApproval: 0 } }),
      "$.harness.policy.decisions",
    ],
    [
      "truncated below the cap",
      v2(1, truncated({ allow: 1500, deny: 0, requireApproval: 0 }, 999)),
      "$.harness.policy.decisions",
    ],
    [
      "truncated, counting no more than shown",
      v2(1, truncated({ allow: 1000, deny: 0, requireApproval: 0 })),
      "$.harness.policy.decisions",
    ],
    [
      "truncated past the decision bound",
      v2(1, truncated({ allow: 1_000_001, deny: 0, requireApproval: 0 })),
      "$.harness.policy.decisions",
    ],
    [
      "truncated, allow below its tally",
      v2(1, truncated({ allow: 999, deny: 5, requireApproval: 0 })),
      "$.harness.policy.decisions",
    ],
    [
      "truncated, deny below its tally",
      v2(1, {
        ...truncated({ allow: 2000, deny: 0, requireApproval: 0 }),
        entries: truncated({ allow: 0, deny: 0, requireApproval: 0 }).entries.map((e, i) =>
          i === 0 ? { ...e, decision: "deny" as const, code: "POLICY_ENGINE_ERROR" as const } : e,
        ),
      }),
      "$.harness.policy.decisions",
    ],
    [
      "truncated, require-approval below its tally",
      v2(1, {
        ...truncated({ allow: 2000, deny: 0, requireApproval: 0 }),
        entries: truncated({ allow: 0, deny: 0, requireApproval: 0 }).entries.map((e, i) =>
          i === 0
            ? {
                ...e,
                decision: "require-approval" as const,
                code: "POLICY_FLAGGED_SCREEN" as const,
                policyId: "pol-0123456789ab",
              }
            : e,
        ),
      }),
      "$.harness.policy.decisions",
    ],
  ];

  for (const [name, ep, path] of cases) {
    it(`${path === null ? "both accept" : "both refuse"}: ${name}`, () => {
      const mainIssues = validateEpisode(ep, { host: HOST, blobs: blobsOf() });
      const mine = episodeProblem(ep, blobsOf());
      if (path === null) {
        expect(mainIssues, name).toEqual([]);
        expect(mine, name).toBeNull();
      } else {
        // Main reports every issue (an entry off its shape also changes the tally); U reports
        // the first. They agree on the first, and every one of main's is POLICY.
        expect(mainIssues.length, name).toBeGreaterThan(0);
        expect(new Set(mainIssues.map((i) => i.code)), name).toEqual(new Set(["POLICY"]));
        expect(mainIssues[0]?.path, name).toBe(path);
        expect(mine, name).toEqual({ path, detail: "POLICY" });
      }
    });
  }

  it("both refuse at the schema: a v1 episode carrying a log, and an off-vocabulary log value", () => {
    const relabelled = readdress({ ...v2(1), schema: "myco.episode/1" });
    expect(validateEpisode(relabelled, { host: HOST }).map((i) => `${i.code} ${i.path}`)).toContain(
      "SCHEMA $.harness",
    );
    expect(episodeProblem(relabelled)).toEqual({
      path: "$.harness",
      detail: "additionalProperties",
    });
    for (const [field, value] of [
      ["actuator", "shell.exec"],
      ["decision", "maybe"],
      ["code", "POLICY_NEW"],
      ["policyId", "rule-name"],
    ] as const) {
      const ep = v2(1, withEntry(1, { [field]: value }));
      expect(
        validateEpisode(ep, { host: HOST }).map((i) => i.code),
        field,
      ).toContain("SCHEMA");
      expect(episodeProblem(ep)?.path, field).toBe(`$.harness.policy.entries[1].${field}`);
    }
    // A version neither knows: refused at $.schema by both.
    const v3 = readdress({ ...v2(1), schema: "myco.episode/3" });
    expect(validateEpisode(v3, { host: HOST }).map((i) => `${i.code} ${i.path}`)).toContain(
      "SCHEMA $.schema",
    );
    expect(episodeProblem(v3)).toEqual({ path: "$.schema", detail: "const" });
  });
});

describe("#919 item 2: the log's actionSeq does not join the episode's action seq", () => {
  it("a log over fewer, more, or no recorded actions is valid in main and in U, and exports", () => {
    const base = v1(1);
    const actions = (items: Episode["actions"]["items"], capture: "recorded" | "not-recorded") => ({
      capture,
      truncated: false,
      items,
    });
    const cases: Array<[string, Episode["actions"]]> = [
      // 5 decisions over 3 actions: two denied calls never reached the desktop.
      ["5 decisions, 3 actions", base.actions],
      // 5 decisions, no recorded action at all (every call denied, or not seen by the recorder).
      ["5 decisions, 0 actions", actions([], "recorded")],
      ["5 decisions, actions not recorded", actions([], "not-recorded")],
      // More actions than decisions: observe / wait / gate-check never reach the guard.
      [
        "5 decisions, 7 actions",
        actions(
          [
            ...base.actions.items,
            { seq: 3, atMs: null, kind: "observe" },
            { seq: 4, atMs: null, kind: "wait", ms: 10 },
            { seq: 5, atMs: null, kind: "observe" },
            { seq: 6, atMs: null, kind: "gate-check", claim: "done" },
          ],
          "recorded",
        ),
      ],
    ];
    for (const [name, acts] of cases) {
      const obs = {
        ...base.observations,
        items: base.observations.items.map((o) => ({
          ...o,
          afterAction:
            acts.items.length === 0 ? null : Math.min(o.afterAction ?? 0, acts.items.length - 1),
        })),
      };
      const ep = v2(1, LOG, { actions: acts, observations: obs });
      expect(validateEpisode(ep, { host: HOST, blobs: blobsOf() }), name).toEqual([]);
      expect(episodeProblem(ep, blobsOf()), name).toBeNull();
      const r = exportDataset([candidate(ep)], { outDir: out(), now: NOW });
      expect(r.manifest.counts, name).toMatchObject({ records: 1, positive: 1 });
      expect(validateContainer(r.outDir), name).toEqual([]);
    }
  });
});

describe("the export and the container read v2 (#919)", () => {
  const readJson = (dir: string, f: string) => JSON.parse(readFileSync(join(dir, f), "utf8"));
  const lines = (dir: string) =>
    readFileSync(join(dir, "records.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as { episode: { schema: string; file: string } });

  it("a v2 episode exports: its record and the manifest name v2, its log is written as is", () => {
    const ep = v2(1);
    const r = exportDataset([candidate(ep)], { outDir: out(), now: NOW });
    expect(r.manifest.episodeFormat).toEqual({
      schema: "myco.episode/2",
      mirrorPinnedAt: EPISODE_V2_MIRROR_PINNED_AT,
    });
    const [record] = lines(r.outDir);
    expect(record!.episode.schema).toBe("myco.episode/2");
    const written = readJson(r.outDir, record!.episode.file) as Episode;
    expect(written.schema).toBe("myco.episode/2");
    // Closed values only: the log is carried exactly (nothing in it is hashed or dropped).
    expect(written.harness.policy).toEqual(LOG);
    expect(Object.keys(readJson(r.outDir, "schema.json")).sort()).toEqual(
      [
        "myco.dataset.manifest/3",
        "myco.dataset.record/3",
        "myco.episode/1",
        "myco.episode/2",
      ].sort(),
    );
    expect(validateContainer(r.outDir)).toEqual([]);
  });

  it("a v1-only export is unchanged: v1 manifest and pin, no v2 schema; a mixed one names each record's own version", () => {
    const only = exportDataset([candidate(v1(1)), candidate(v1(2))], { outDir: out(), now: NOW });
    expect(only.manifest.episodeFormat).toEqual({
      schema: "myco.episode/1",
      mirrorPinnedAt: EPISODE_MIRROR_PINNED_AT,
    });
    expect(lines(only.outDir).map((l) => l.episode.schema)).toEqual([
      "myco.episode/1",
      "myco.episode/1",
    ]);
    expect(Object.keys(readJson(only.outDir, "schema.json"))).not.toContain("myco.episode/2");
    expect(validateContainer(only.outDir)).toEqual([]);

    const mixed = exportDataset([candidate(v1(1)), candidate(v2(2))], { outDir: out(), now: NOW });
    expect(mixed.manifest.episodeFormat).toEqual({
      schema: "myco.episode/2",
      mirrorPinnedAt: EPISODE_V2_MIRROR_PINNED_AT,
    });
    const byFile = lines(mixed.outDir).map((l) => [
      l.episode.schema,
      (readJson(mixed.outDir, l.episode.file) as Episode).schema,
    ]);
    expect(byFile.map(([a, b]) => a === b)).toEqual([true, true]);
    expect(byFile.map(([a]) => a).sort()).toEqual(["myco.episode/1", "myco.episode/2"]);
    expect(validateContainer(mixed.outDir)).toEqual([]);
  });

  it("a v2 episode main's POLICY rules refuse refuses the whole export (EPISODE_INVALID, code and path only)", () => {
    const bad = v2(1, { ...LOG, decisions: { ...LOG.decisions, allow: 9 } });
    let err: unknown;
    try {
      exportDataset([candidate(bad)], { outDir: out(), now: NOW });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ExportRefused);
    expect((err as ExportRefused).code).toBe("EPISODE_INVALID");
    expect((err as ExportRefused).message).toBe(
      "EPISODE_INVALID at candidates[0]:$.harness.policy.decisions (POLICY)",
    );
  });

  /** Rewrites one record line and re-pins its digests in the manifest (a consistent forgery). */
  function editRecord(dir: string, edit: (r: Record<string, unknown>) => void): void {
    const recPath = join(dir, "records.jsonl");
    const recs = readFileSync(recPath, "utf8")
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    edit(recs[0]!);
    const text = recs.map((r) => `${JSON.stringify(sortKeys(r))}\n`).join("");
    writeFileSync(recPath, text);
    const m = readJson(dir, "manifest.json");
    m.records[0].sha256 = sha(text.split("\n")[0]!);
    m.files["records.jsonl"] = sha(text);
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(m, null, 2)}\n`);
  }
  const sortKeys = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sortKeys)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([k, x]) => [k, sortKeys(x)]),
          )
        : v;
  const editManifest = (dir: string, format: Record<string, unknown>) => {
    const m = readJson(dir, "manifest.json");
    m.episodeFormat = { ...m.episodeFormat, ...format };
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(m, null, 2)}\n`);
  };

  it("validateContainer: a record naming v1 over a v2 episode is RECORD_MISMATCH (re-pinned, so only that)", () => {
    const r = exportDataset([candidate(v2(1))], { outDir: out(), now: NOW });
    editRecord(r.outDir, (rec) => {
      (rec.episode as { schema: string }).schema = "myco.episode/1";
    });
    expect(validateContainer(r.outDir)).toEqual(["RECORD_MISMATCH records.jsonl#1"]);
  });

  it("validateContainer: a manifest naming v1 over a v2 episode, a wrong pin, or v2 over v1 only, is EPISODE_FORMAT", () => {
    const a = exportDataset([candidate(v2(1))], { outDir: out(), now: NOW });
    editManifest(a.outDir, { schema: "myco.episode/1", mirrorPinnedAt: EPISODE_MIRROR_PINNED_AT });
    expect(validateContainer(a.outDir)).toEqual(["EPISODE_FORMAT manifest.json"]);

    const b = exportDataset([candidate(v2(1))], { outDir: out(), now: NOW });
    editManifest(b.outDir, { mirrorPinnedAt: EPISODE_MIRROR_PINNED_AT });
    expect(validateContainer(b.outDir)).toEqual(["EPISODE_FORMAT manifest.json"]);

    // The version alone (the pin left at v2's): still refused.
    const d = exportDataset([candidate(v2(1))], { outDir: out(), now: NOW });
    editManifest(d.outDir, { schema: "myco.episode/1" });
    expect(validateContainer(d.outDir)).toEqual(["EPISODE_FORMAT manifest.json"]);

    const c = exportDataset([candidate(v1(1))], { outDir: out(), now: NOW });
    editManifest(c.outDir, {
      schema: "myco.episode/2",
      mirrorPinnedAt: EPISODE_V2_MIRROR_PINNED_AT,
    });
    expect(validateContainer(c.outDir)).toEqual(["EPISODE_FORMAT manifest.json"]);
    expect((CONTAINER_PROBLEM_CODES as readonly string[]).includes("EPISODE_FORMAT")).toBe(true);
  });

  it("validateContainer: a v2 episode file whose log breaks a POLICY rule is EPISODE_RULE", () => {
    const r = exportDataset([candidate(v2(1))], { outDir: out(), now: NOW });
    const [record] = lines(r.outDir);
    const file = join(r.outDir, record!.episode.file);
    const ep = JSON.parse(readFileSync(file, "utf8")) as Episode;
    const forged = readdress({
      ...ep,
      harness: { ...ep.harness, policy: { ...LOG, decisions: { ...LOG.decisions, deny: 9 } } },
    });
    writeFileSync(file, `${JSON.stringify(sortKeys(forged))}\n`);
    const problems = validateContainer(r.outDir);
    expect(problems).toContain(
      `EPISODE_RULE ${record!.episode.file}:$.harness.policy.decisions POLICY`,
    );
  });
});

describe("#919 round 2, D3: a configured identity inside a v2 key is not a leak", () => {
  // Each name is held (joined) in a key only the v2 mirror names: `harness.policy` and its log.
  // Built from the v1 mirror alone, the key set checked these keys as input and refused a clean
  // v2 export (`LEAK … .<key> (username)`), the #609 round 3 D2 defect again.
  const users = [
    "polic",
    "entrie",
    "decisio",
    "truncate",
    "actionSe",
    "actuato",
    "configSha",
    "requireApprova",
  ];

  it("U's schema key set names every v2 key", () => {
    for (const key of [
      "$.harness.policy",
      "$.harness.policy.schema",
      "$.harness.policy.configSha256",
      "$.harness.policy.truncated",
      "$.harness.policy.decisions.requireApproval",
      "$.harness.policy.entries[].actionSeq",
      "$.harness.policy.entries[].actuator",
      "$.harness.policy.entries[].decision",
    ])
      expect(EPISODE_SCHEMA_KEYS.has(key), key).toBe(true);
  });

  for (const user of users) {
    it(`identity user ${JSON.stringify(user)}: the v2 episode exports and validates, as the v1 one does`, () => {
      const hygiene = { identity: { user, host: "nohost-u" } };
      for (const ep of [v1(1), v2(1)]) {
        const r = exportDataset([candidate(ep)], { outDir: out(), now: NOW, hygiene });
        const records = readFileSync(join(r.outDir, "records.jsonl"), "utf8").trim().split("\n");
        expect(records.length, `${user} ${ep.schema}`).toBe(1);
        expect(validateContainer(r.outDir, hygiene), `${user} ${ep.schema}`).toEqual([]);
      }
    });
  }

  it("a name that IS a whole word of the written vocabulary is refused by the backstop scan, v1 and v2 alike", () => {
    // Not a v2 rule: the output leak scan (hygiene.ts) matches a configured name as a whole word
    // in every key and value it writes, so v1 refuses `outcome` (a key) and `verified` (a value)
    // just as v2 refuses `deny` (a key and a value) and `act` (a word of `app-adapter.act`).
    // It fails closed; the paths are codes and schema keys, never the name.
    const refusal = (ep: Episode, user: string) => {
      try {
        exportDataset([candidate(ep)], {
          outDir: out(),
          now: NOW,
          hygiene: { identity: { user, host: "nohost-u" } },
        });
        return null;
      } catch (e) {
        if (!(e instanceof ExportRefused)) throw e;
        return e.message;
      }
    };
    for (const [ep, user] of [
      [v1(1), "outcome"],
      [v1(1), "verified"],
      [v2(1), "deny"],
      [v2(1), "act"],
    ] as const) {
      const message = refusal(ep, user);
      expect(message, `${ep.schema} ${user}`).toMatch(/^LEAK at .* \(username\)$/);
      expect(message?.replace(/^LEAK at /, "").replace(/ \(username\)$/, "")).not.toMatch(
        new RegExp(`\\.${user}\\b`),
      );
    }
    // The same two names export a v1 episode, which writes neither word.
    for (const user of ["deny", "act"]) expect(refusal(v1(1), user), user).toBeNull();
  });
});
