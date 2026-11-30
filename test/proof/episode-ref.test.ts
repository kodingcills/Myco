/**
 * Track Q (replayable proof): the bundle is a container over the canonical episode record
 * (`myco.episode/1`, #542), never a competing per-attempt record. $0: no model, no VM.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EPISODE_SCHEMA as MAIN_EPISODE_SCHEMA,
  EPISODE_SCHEMA_V2 as MAIN_EPISODE_SCHEMA_V2,
} from "../../schemas/episode.ts";
import { buildEpisode } from "../../src/episode/build.ts";
import {
  canonicalJson as mainCanonicalJson,
  episodeIdOf as mainEpisodeIdOf,
  sha256Hex as mainSha256Hex,
  validateEpisode,
} from "../../src/episode/validate.ts";
import {
  exportProofBundle,
  type ProofBundle,
  serializeProofBundle,
  verifyProofBundle,
} from "../../src/proof/bundle.ts";
import { main } from "../../src/proof/cli.ts";
import {
  EPISODE_FIELDS_USED,
  EPISODE_SCHEMA,
  EPISODE_SCHEMA_V2,
  EPISODE_SCHEMAS,
  episodeIdOf,
  episodeRefusal,
  projectEpisode,
} from "../../src/proof/episode-ref.ts";
import { canonicalJson, sha256Hex } from "../../src/proof/ledger.ts";
import { renderProofReport } from "../../src/proof/report.ts";
import { draft, POLICY_RECORD } from "../episode/helpers.ts";
import {
  clone,
  NO_CTX,
  rechain,
  sampleEpisode,
  sampleRun,
  sampleRunWithEpisode,
} from "./fixture.ts";

const verify = (b: ProofBundle, opts = {}) => verifyProofBundle(serializeProofBundle(b), opts);
const codes = (b: ProofBundle, opts = {}) => verify(b, opts).errors.map((e) => e.code);

function deletePath(o: Record<string, unknown>, path: string): void {
  const parts = path.split(".");
  let cur = o;
  for (const p of parts.slice(0, -1)) cur = cur[p] as Record<string, unknown>;
  delete cur[parts.at(-1) as string];
}

describe("the episode reference is bound to #542 (src/episode on main)", () => {
  it("Q reads exactly these episode fields and the myco.episode/1 schema id", () => {
    expect(EPISODE_SCHEMA).toBe("myco.episode/1");
    expect(EPISODE_SCHEMA).toBe(MAIN_EPISODE_SCHEMA);
    expect([...EPISODE_FIELDS_USED]).toEqual([
      "schema",
      "episodeId",
      "simulated",
      "task.id",
      "harness.arm",
      "provenance.runId",
      "provenance.trialKey",
      "gate.verdict",
      "gate.accepted",
      "gate.reasonCodes",
    ]);
  });

  it("the id rule is #542's own episodeIdOf (re-exported, not re-stated)", () => {
    expect(episodeIdOf).toBe(mainEpisodeIdOf);
  });

  it("parity: an episode built by main's buildEpisode projects to main's id and digest", () => {
    const built = buildEpisode(draft());
    if (!built.ok) throw new Error("fixture");
    const ep = built.episode;
    const p = projectEpisode(ep);
    expect(p.ok && p.projection).toEqual({
      ref: {
        schema: "myco.episode/1",
        episodeId: mainEpisodeIdOf(ep),
        sha256: mainSha256Hex(mainCanonicalJson(ep)),
      },
      runId: "run-1",
      taskId: "t-1",
      arm: "myco-gate",
      simulated: true,
      trialKey: "trial-1",
      gate:
        ep.gate === null
          ? null
          : {
              verdict: ep.gate.verdict,
              accepted: ep.gate.accepted,
              reasonCodes: ep.gate.reasonCodes === null ? null : [...ep.gate.reasonCodes],
            },
    });
    expect(validateEpisode(sampleEpisode())).toEqual([]);
  });

  it("every field Q reads is required: deleting any one refuses the projection", () => {
    for (const path of EPISODE_FIELDS_USED) {
      const ep = clone(sampleEpisode());
      deletePath(ep, path);
      // Re-derive the id (except when the id itself is the deleted field), so the refusal
      // comes from the missing field, not from the content hash.
      if (path !== "episodeId") ep.episodeId = episodeIdOf(ep as never);
      const r = projectEpisode(ep);
      expect(r.ok, path).toBe(false);
      expect(JSON.stringify(r), path).toContain("SCHEMA");
      expect(JSON.stringify(r), path).not.toContain("ID_MISMATCH");
    }
  });

  it("the id is recomputed: an edited episode whose id was not recomputed is refused", () => {
    const ep = sampleEpisode();
    const { episodeId, ...rest } = ep;
    expect(episodeId).toBe(sha256Hex(canonicalJson(rest)));
    const edited = {
      ...ep,
      outcome: "uncertain",
      gate: { ...(ep.gate as object), verdict: "uncertain" },
    };
    expect(projectEpisode(edited)).toEqual({
      ok: false,
      errors: [episodeRefusal(["ID_MISMATCH"])],
    });
  });

  it("a non-episode or another schema is refused", () => {
    expect(projectEpisode(null).ok).toBe(false);
    expect(projectEpisode(sampleEpisode({ schema: "myco.episode/2" })).ok).toBe(false);
    expect(projectEpisode(sampleEpisode({ simulated: "yes" })).ok).toBe(false);
  });
});

/**
 * #553 r1 D2: content-addressed episodes (the id IS the hash, so the old projection accepted
 * them) that #542's validateEpisode refuses. Each must be refused by export and verify, never
 * reported as cross-checked, and the refusal carries #542's codes only, never a value.
 */
const HOST_PATH = "/home/zqjdoe/secret/claim.txt";
const INVALID_EPISODES: Array<[string, Record<string, unknown>, string[]]> = [
  // The verifier's own case: an invalid outcome and a host path in agentClaim.
  [
    "invalid outcome + host path in agentClaim",
    { outcome: "won", agentClaim: HOST_PATH },
    ["ABSOLUTE_PATH", "SCHEMA"],
  ],
  [
    "host path in a free-text field",
    { task: { ...(sampleEpisode().task as object), instruction: `open ${HOST_PATH}` } },
    ["ABSOLUTE_PATH"],
  ],
  ["OUTCOME: verified without the gate's verified verdict", { outcome: "verified" }, ["OUTCOME"]],
  ["SIMULATED: a demo-mock episode marked real", { simulated: false }, ["SIMULATED"]],
  [
    "SEQ: actions out of order",
    {
      actions: {
        capture: "recorded",
        truncated: false,
        items: [{ seq: 1, atMs: null, kind: "key", keys: "Return" }],
      },
    },
    ["SEQ"],
  ],
  ["an unknown top-level key", { notes: "free text" }, ["SCHEMA"]],
];

describe("#542's validateEpisode gates the projection (D2)", () => {
  for (const [name, over, expected] of INVALID_EPISODES) {
    it(`refused: ${name}`, () => {
      const ep = sampleEpisode(over);
      // Content-addressed: the id rule alone would accept it.
      expect(ep.episodeId).toBe(episodeIdOf(ep as never));
      const issues = validateEpisode(ep).map((i) => i.code);
      for (const code of expected) expect(issues, name).toContain(code);
      const r = projectEpisode(ep);
      expect(r).toEqual({ ok: false, errors: [episodeRefusal(issues)] });
      expect(JSON.stringify(r)).not.toContain("zqjdoe");
      // Export refuses it.
      expect(() => exportProofBundle({ ...sampleRun(), episode: ep }, NO_CTX)).toThrow(
        /^PROOF_EPISODE: the episode is not a valid myco\.episode\/1/,
      );
      // A forger who points a re-chained bundle's reference at it is refused, not "cross-checked".
      const b = clone(exportProofBundle(sampleRunWithEpisode(), NO_CTX)) as unknown as {
        run: { episode: unknown };
      };
      b.run.episode = {
        schema: "myco.episode/1",
        episodeId: ep.episodeId,
        sha256: sha256Hex(canonicalJson(ep)),
      };
      const forged = rechain(b as unknown as ProofBundle);
      const v = verify(forged, { episode: ep });
      expect(v.ok).toBe(false);
      expect(v.errors.map((e) => e.code)).toEqual(["PROOF_EPISODE"]);
      expect(v.episodeChecked).toBe(false);
      expect(JSON.stringify(v)).not.toContain("zqjdoe");
      // The report refuses to render a bundle that did not verify (never "cross-checked").
      expect(() => renderProofReport(forged, v)).toThrow(/does not verify/);
    });
  }

  it("episodeChecked is false whenever any episode check fails (a valid but mismatched episode)", () => {
    const b = exportProofBundle(sampleRunWithEpisode(), NO_CTX);
    const other = sampleEpisode({
      provenance: { ...(sampleEpisode().provenance as object), trialKey: "t-other" },
    });
    expect(validateEpisode(other)).toEqual([]);
    const p = projectEpisode(other);
    if (!p.ok) throw new Error("fixture");
    const f = clone(b) as unknown as { run: { episode: unknown } };
    f.run.episode = p.projection.ref;
    const v = verify(rechain(f as unknown as ProofBundle), { episode: other });
    expect(v.errors.map((e) => e.code)).toEqual(["PROOF_EPISODE"]);
    expect(v.episodeChecked).toBe(false);
  });
});

describe("a bundle references its episode by id and digest and carries no copy of it", () => {
  it("the bundle holds only the reference; with the episode, verify cross-checks it", () => {
    const ep = sampleEpisode();
    const b = exportProofBundle(sampleRunWithEpisode(), NO_CTX);
    expect(b.run.episode).toEqual({
      schema: "myco.episode/1",
      episodeId: ep.episodeId,
      sha256: sha256Hex(canonicalJson(ep)),
    });
    // Not a competing record: none of the episode's own groups is copied into the bundle.
    const text = serializeProofBundle(b);
    for (const key of ['"groundTruth"', '"agentClaim"', '"provenance"', '"observations"'])
      expect(text).not.toContain(key);
    const checked = verify(b, { episode: ep });
    expect(checked.ok).toBe(true);
    expect(checked.episodeChecked).toBe(true);
    const unchecked = verify(b);
    expect(unchecked.ok).toBe(true);
    expect(unchecked.episodeChecked).toBe(false);
    expect(renderProofReport(b, checked)).toContain("recomputed and cross-checked");
    expect(renderProofReport(b, unchecked)).toContain("reference only: not checked here");
  });

  it("a run without an episode says so (null), and an episode given for it is refused", () => {
    const b = exportProofBundle(sampleRun(), NO_CTX);
    expect(b.run.episode).toBeNull();
    expect(codes(b, { episode: sampleEpisode() })).toEqual(["PROOF_EPISODE"]);
  });

  it("another episode (different id/digest) is refused", () => {
    const b = exportProofBundle(sampleRunWithEpisode(), NO_CTX);
    const other = sampleEpisode({ outcome: "uncertain" });
    expect(codes(b, { episode: other })).toEqual(["PROOF_EPISODE"]);
  });

  it("an edited reference is refused against the episode, even re-chained", () => {
    const b = clone(exportProofBundle(sampleRunWithEpisode(), NO_CTX)) as unknown as {
      run: { episode: { sha256: string } };
    };
    b.run.episode.sha256 = "1".repeat(64);
    // Without the episode, the run header is covered by the chain: the edit breaks it.
    expect(codes(b as unknown as ProofBundle)).toEqual(["PROOF_CHAIN"]);
    // Re-chained, only the episode cross-check sees it.
    const forged = rechain(b as unknown as ProofBundle);
    expect(codes(forged)).toEqual([]);
    expect(codes(forged, { episode: sampleEpisode() })).toEqual(["PROOF_EPISODE"]);
  });

  it("each projected run field must agree with the episode (export and verify both refuse)", () => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      [
        "runId",
        { provenance: { ...(sampleEpisode().provenance as object), runId: "run-9" } },
        /runId/,
      ],
      ["taskId", { task: { ...(sampleEpisode().task as object), id: "df-s01" } }, /taskId/],
      ["arm", { harness: { ...(sampleEpisode().harness as object), arm: "hcu+shell" } }, /arm/],
      [
        "simulated",
        {
          simulated: false,
          harness: { ...(sampleEpisode().harness as object), plannerModelId: "claude-opus-5-5" },
          provenance: { ...(sampleEpisode().provenance as object), source: "gated-trial" },
        },
        /simulated/,
      ],
      [
        "trialKey",
        { provenance: { ...(sampleEpisode().provenance as object), trialKey: "t-other" } },
        /trial/,
      ],
    ];
    for (const [name, over, re] of cases) {
      const ep = sampleEpisode(over);
      expect(validateEpisode(ep), name).toEqual([]);
      expect(() => exportProofBundle({ ...sampleRun(), episode: ep }, NO_CTX), name).toThrow(re);
      // A forger who rewrites the reference to point at that episode is still refused.
      const p = projectEpisode(ep);
      if (!p.ok) throw new Error("fixture");
      const b = clone(exportProofBundle(sampleRunWithEpisode(), NO_CTX)) as unknown as {
        run: { episode: unknown };
      };
      b.run.episode = p.projection.ref;
      const r = verify(rechain(b as unknown as ProofBundle), { episode: ep });
      expect(
        r.errors.map((e) => e.code),
        name,
      ).toEqual(["PROOF_EPISODE"]);
    }
  });

  it("a malformed reference is refused by the schema", () => {
    const b = clone(exportProofBundle(sampleRunWithEpisode(), NO_CTX)) as unknown as {
      run: { episode: Record<string, unknown> };
    };
    // An episode version off the closed list (`myco.episode/2` is on it since #919).
    b.run.episode.schema = "myco.episode/3";
    expect(codes(b as unknown as ProofBundle)).toContain("PROOF_SCHEMA");
    const c = clone(exportProofBundle(sampleRun(), NO_CTX)) as unknown as {
      run: Record<string, unknown>;
    };
    delete c.run.episode;
    expect(codes(c as unknown as ProofBundle)).toContain("PROOF_SCHEMA");
  });
});

/** `sampleEpisode()` as a `myco.episode/2`: track O's log of 5 decisions over its 4 actions. */
function sampleEpisodeV2(over: Record<string, unknown> = {}): Record<string, unknown> {
  return sampleEpisode({
    schema: "myco.episode/2",
    harness: { ...(sampleEpisode().harness as object), policy: POLICY_RECORD },
    ...over,
  });
}

describe("myco.episode/2: Q references it under its own version (#919)", () => {
  it("export references a v2 episode as v2, and verify cross-checks it", () => {
    const ep = sampleEpisodeV2();
    expect(validateEpisode(ep)).toEqual([]);
    const b = exportProofBundle({ ...sampleRun(), episode: ep }, NO_CTX);
    expect(b.run.episode).toEqual({
      schema: "myco.episode/2",
      episodeId: ep.episodeId,
      sha256: sha256Hex(canonicalJson(ep)),
    });
    // The log stays in the episode (covered by its digest); the bundle carries none of it.
    const text = serializeProofBundle(b);
    for (const key of ['"harness"', '"configSha256"', '"entries"', "pol-0123456789ab"])
      expect(text).not.toContain(key);
    const checked = verify(b, { episode: ep });
    expect(checked.errors).toEqual([]);
    expect(checked.episodeChecked).toBe(true);
    expect(renderProofReport(b, checked)).toContain("recomputed and cross-checked");
  });

  it("a reference naming another version than the episode's is refused, even re-chained", () => {
    const ep = sampleEpisodeV2();
    for (const [episode, claimed] of [
      [ep, "myco.episode/1"],
      [sampleEpisode(), "myco.episode/2"],
    ] as const) {
      const b = clone(exportProofBundle({ ...sampleRun(), episode }, NO_CTX)) as unknown as {
        run: { episode: { schema: string } };
      };
      b.run.episode.schema = claimed;
      const forged = rechain(b as unknown as ProofBundle);
      expect(codes(forged), claimed).toEqual([]);
      const v = verify(forged, { episode });
      expect(
        v.errors.map((e) => e.code),
        claimed,
      ).toEqual(["PROOF_EPISODE"]);
      expect(
        v.errors.map((e) => e.message),
        claimed,
      ).toEqual(["the episode's version differs from the bundle's reference"]);
      expect(v.episodeChecked).toBe(false);
    }
  });

  it("a v2 episode main's POLICY rules refuse is refused at export and verify, by code only", () => {
    const bad = sampleEpisodeV2({
      harness: {
        ...(sampleEpisode().harness as object),
        policy: { ...POLICY_RECORD, decisions: { allow: 9, deny: 3, requireApproval: 1 } },
      },
    });
    expect(validateEpisode(bad).map((i) => i.code)).toEqual(["POLICY"]);
    expect(projectEpisode(bad)).toEqual({ ok: false, errors: [episodeRefusal(["POLICY"])] });
    expect(() => exportProofBundle({ ...sampleRun(), episode: bad }, NO_CTX)).toThrow(
      /^PROOF_EPISODE: the episode is not a valid myco\.episode\/1 or myco\.episode\/2 \(#542 validateEpisode: POLICY\)$/,
    );
  });

  it("the bundle schema closes the version: v1 and v2 only", () => {
    expect([...EPISODE_SCHEMAS]).toEqual(["myco.episode/1", "myco.episode/2"]);
    expect(EPISODE_SCHEMA_V2).toBe(MAIN_EPISODE_SCHEMA_V2);
  });
});

describe("CLI: RUN.json episodeFile and verify --episode", () => {
  it("exports a bundle referencing the episode, verifies it with --episode, refuses another", () => {
    const dir = mkdtempSync(join(tmpdir(), "proof-episode-"));
    const run = sampleRun();
    const steps = run.steps.filter((s) => !(s.kind === "evidence" && s.evidenceId === "ev-frame"));
    writeFileSync(join(dir, "episode.json"), JSON.stringify(sampleEpisode()));
    writeFileSync(join(dir, "other.json"), JSON.stringify(sampleEpisode({ outcome: "uncertain" })));
    writeFileSync(
      join(dir, "RUN.json"),
      JSON.stringify({ ...run, steps, episodeFile: "episode.json" }),
    );
    const call = (args: string[]) => {
      let out = "";
      const code = main(args, { out: (t) => (out += t), err: (t) => (out += t) });
      return { code, out };
    };
    // Outputs go outside the input directories: export and report refuse those (#737).
    const outDir = mkdtempSync(join(tmpdir(), "proof-episode-out-"));
    const reportDir = mkdtempSync(join(tmpdir(), "proof-episode-report-"));
    const bundle = join(outDir, "bundle.json");
    expect(call(["export", join(dir, "RUN.json"), "--out", bundle]).code).toBe(0);
    const ok = call(["verify", bundle, "--episode", join(dir, "episode.json")]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({ ok: true, episodeChecked: true });
    const bad = call(["verify", bundle, "--episode", join(dir, "other.json")]);
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out).errors.map((e: { code: string }) => e.code)).toEqual([
      "PROOF_EPISODE",
    ]);
    const report = call([
      "report",
      bundle,
      "--out",
      join(reportDir, "r.html"),
      "--episode",
      join(dir, "other.json"),
    ]);
    expect(report.code).toBe(1);
    // Refused by the episode cross-check, not by the --out guard.
    expect(report.out).toContain("PROOF_EPISODE");
  });
});
