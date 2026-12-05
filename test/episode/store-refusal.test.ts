/**
 * #919 item 1: a store refusal never echoes a value. `EpisodeStore.write` / `record` return the
 * refusal's issues; each `message` is fixed text from the rule that failed (for SCHEMA, the failed
 * keyword only), never the offending value: not an off-list enum or const value, not an unknown
 * key, not a blob's name, not a number the episode carried. `refused.jsonl` already held codes
 * only; this pins the returned list to the same rule.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildEpisode } from "../../src/episode/build.ts";
import { EpisodeStore } from "../../src/episode/store.ts";
import type { Episode, EpisodeBlobs, EpisodePolicyRecord } from "../../src/episode/types.ts";
import {
  type EpisodeIssue,
  episodeIdOf,
  schemaIssueMessage,
  sha256Hex,
} from "../../src/episode/validate.ts";
import { draft, HOST, POLICY_RECORD, scratch } from "./helpers.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The planted value: a word no fixed message contains. */
const PLANT = "QzPLANTEDvalue";

function built(policy?: EpisodePolicyRecord): Episode {
  const base = draft();
  const d =
    policy === undefined
      ? base
      : { ...base, harness: { ...base.harness, flags: { policy: true }, policy } };
  const r = buildEpisode(d, new Map(), HOST);
  if (!r.ok) throw new Error("fixture did not build");
  return r.episode;
}

/** A copy of `ep` with `value` at `path` (keys and indexes), re-addressed. */
function planted(ep: Episode, path: readonly (string | number)[], value: unknown): Episode {
  const copy = JSON.parse(JSON.stringify(ep)) as Record<string, unknown>;
  let node: Record<string | number, unknown> = copy;
  for (const k of path.slice(0, -1)) node = node[k] as Record<string | number, unknown>;
  node[path.at(-1) as string | number] = value;
  const { episodeId: _drop, ...rest } = copy;
  return { ...(rest as Omit<Episode, "episodeId">), episodeId: episodeIdOf(rest as never) };
}

function refusedBy(ep: Episode, blobs: EpisodeBlobs = new Map()) {
  const root = join(scratch("refusal"), "s");
  made.push(root);
  const store = EpisodeStore.open(root, { simulated: true, host: HOST });
  const r = store.write(ep, blobs);
  if (r.status !== "refused") throw new Error(`expected a refusal, got ${r.status}`);
  return { issues: r.issues, log: readFileSync(join(root, "refused.jsonl"), "utf8") };
}

/** The validator's keywords: the only words a SCHEMA message may add to its code. */
const SCHEMA_MESSAGE =
  /^refused: SCHEMA (\$ref|anyOf|oneOf|type|const|enum|minLength|maxLength|pattern|minimum|maximum|minItems|maxItems|required|additionalProperties)$/;

function expectNoEcho(issues: readonly EpisodeIssue[], words: readonly string[], name: string) {
  expect(issues.length, name).toBeGreaterThan(0);
  for (const i of issues) {
    for (const w of words) {
      expect(i.message.toLowerCase().includes(w.toLowerCase()), `${name}: ${i.code} message`).toBe(
        false,
      );
      expect(i.path.toLowerCase().includes(w.toLowerCase()), `${name}: ${i.code} path`).toBe(false);
    }
    if (i.code === "SCHEMA") expect(i.message, name).toMatch(SCHEMA_MESSAGE);
  }
}

describe("store refusals carry codes, never the value (#919)", () => {
  const v1 = built();
  const v2 = built(POLICY_RECORD);
  // Each site is checked by `enum` or `const` directly (not inside a oneOf/anyOf, which reports
  // only that no branch matched), so the validator's own message would quote the value.
  const sites: Array<[string, Episode, readonly (string | number)[]]> = [
    ["outcome (enum)", v1, ["outcome"]],
    ["agentClaim (enum)", v1, ["agentClaim"]],
    ["harness.corrections (enum)", v1, ["harness", "corrections"]],
    ["provenance.source (enum)", v1, ["provenance", "source"]],
    ["provenance.writer (const)", v1, ["provenance", "writer"]],
    ["harness.cost.basis (const)", v1, ["harness", "cost", "basis"]],
    ["schema (const, an unknown version)", v1, ["schema"]],
    ["harness.policy.schema (const)", v2, ["harness", "policy", "schema"]],
    [
      "harness.policy.entries[1].actuator (enum)",
      v2,
      ["harness", "policy", "entries", 1, "actuator"],
    ],
    [
      "harness.policy.entries[1].decision (enum)",
      v2,
      ["harness", "policy", "entries", 1, "decision"],
    ],
    ["harness.policy.entries[1].code (enum)", v2, ["harness", "policy", "entries", 1, "code"]],
  ];

  for (const [name, base, path] of sites) {
    it(`an off-list value at ${name}: SCHEMA by keyword, value not echoed`, () => {
      const { issues, log } = refusedBy(planted(base, path, PLANT));
      expect(issues.map((i) => i.code)).toContain("SCHEMA");
      expectNoEcho(issues, [PLANT], name);
      expect(log.includes(PLANT)).toBe(false);
    });
  }

  it("the SCHEMA message is the keyword only, for enum and const alike", () => {
    const enumCase = refusedBy(planted(v1, ["outcome"], PLANT)).issues;
    expect(enumCase).toContainEqual({
      code: "SCHEMA",
      path: "$.outcome",
      message: schemaIssueMessage("enum"),
    });
    const constCase = refusedBy(planted(v1, ["provenance", "writer"], PLANT)).issues;
    expect(constCase).toContainEqual({
      code: "SCHEMA",
      path: "$.provenance.writer",
      message: "refused: SCHEMA const",
    });
  });

  it("an unknown key is refused without naming it (top level and nested)", () => {
    for (const path of [[`${PLANT}Key`], ["harness", `${PLANT}Key`], ["task", `${PLANT}Key`]]) {
      const { issues } = refusedBy(planted(v1, path, "x"));
      expect(issues.map((i) => i.code)).toContain("SCHEMA");
      expectNoEcho(issues, [PLANT], path.join("."));
    }
  });

  it("a flagged value under an unknown key is refused without naming the key in its path (D1)", () => {
    // The value is a host path, so the cleanliness scan refuses it too (ABSOLUTE_PATH,
    // HOST_IDENTIFIER). Its path must not carry the unknown key, at any depth.
    const hostPath = `${HOST.home}/secret/file.txt`;
    const cases: Array<[readonly (string | number)[], unknown, string]> = [
      [[`${PLANT}Key`], hostPath, "$.{unknown}"],
      [["harness", `${PLANT}Key`], { inner: [hostPath] }, "$.harness.{unknown}.{unknown}[0]"],
      [["task", `${PLANT}Key`], { [`${PLANT}Inner`]: hostPath }, "$.task.{unknown}.{unknown}"],
      // Below an unknown key nothing is a schema key, even a name the parent's schema has.
      [["task", `${PLANT}Key`], { instruction: hostPath }, "$.task.{unknown}.{unknown}"],
    ];
    for (const [path, value, expected] of cases) {
      const { issues, log } = refusedBy(planted(v1, path, value));
      const name = path.join(".");
      expect(issues.map((i) => i.code)).toContain("SCHEMA");
      expect(issues, name).toContainEqual({
        code: "ABSOLUTE_PATH",
        path: expected,
        message: "refused: ABSOLUTE_PATH",
      });
      expect(issues, name).toContainEqual({
        code: "HOST_IDENTIFIER",
        path: expected,
        message: "refused: HOST_IDENTIFIER",
      });
      expectNoEcho(issues, [PLANT], name);
      expect(log.includes(PLANT)).toBe(false);
    }
    // A key under a known v2 key that only v1 lacks: an unknown version is read against v1, so
    // `harness.policy` is unknown there and stays unnamed below.
    const v3 = planted(
      planted(v2, ["schema"], "myco.episode/3"),
      ["harness", "policy", "entries", 0, "actuator"],
      hostPath,
    );
    const unknownVersion = refusedBy(v3).issues;
    expect(unknownVersion).toContainEqual({
      code: "ABSOLUTE_PATH",
      path: "$.harness.{unknown}.{unknown}[0].{unknown}",
      message: "refused: ABSOLUTE_PATH",
    });
    // A known key keeps its name: the same host path at a schema key.
    const known = refusedBy(planted(v1, ["task", "instruction"], hostPath)).issues;
    expect(known).toContainEqual({
      code: "ABSOLUTE_PATH",
      path: "$.task.instruction",
      message: "refused: ABSOLUTE_PATH",
    });
    // A known key inside a `oneOf` array item (an observation variant) keeps its name too.
    const inItem = refusedBy(
      planted(v1, ["observations"], {
        capture: "recorded",
        withheld: 0,
        items: [{ seq: 0, afterAction: null, kind: "ui-status", text: hostPath }],
      }),
    ).issues;
    expect(inItem).toContainEqual({
      code: "ABSOLUTE_PATH",
      path: "$.observations.items[0].text",
      message: "refused: ABSOLUTE_PATH",
    });
    // An unknown key that is itself flagged: refused at its parent's `{key}`, never named.
    const flaggedKey = refusedBy(planted(v1, ["harness", `${hostPath}${PLANT}`], 1)).issues;
    expect(flaggedKey).toContainEqual({
      code: "ABSOLUTE_PATH",
      path: "$.harness{key}",
      message: "refused: ABSOLUTE_PATH",
    });
    expectNoEcho(flaggedKey, [PLANT, "episode-tester"], "flagged key");
  });

  it("an unreferenced, a missing and a mis-hashed blob are refused without their names", () => {
    // Unreferenced: the name is the caller's map key, with no grammar.
    const stray = refusedBy(v1, new Map([[`blobs/${PLANT}.png`, new Uint8Array([1])]])).issues;
    expect(stray.map((i) => i.code)).toEqual(["BLOB_UNREFERENCED"]);
    expectNoEcho(stray, [PLANT], "unreferenced");

    const doc = new TextEncoder().encode("id,qty\nEMP-0001,42\n");
    const hex = sha256Hex(doc);
    const withDoc = planted(v1, ["observations"], {
      capture: "recorded",
      withheld: 0,
      items: [
        {
          seq: 0,
          afterAction: null,
          kind: "state",
          label: "app-state",
          mediaType: "text/csv",
          sha256: hex,
          bytes: doc.length,
          file: `blobs/${hex}.csv`,
        },
      ],
    });
    const missing = refusedBy(withDoc, new Map()).issues;
    expect(missing.map((i) => i.code)).toEqual(["BLOB_MISSING"]);
    expectNoEcho(missing, [hex], "missing");
    const wrong = refusedBy(
      withDoc,
      new Map([[`blobs/${hex}.csv`, new Uint8Array([1, 2])]]),
    ).issues;
    expect(wrong.map((i) => i.code)).toEqual(["BLOB_HASH"]);
    expectNoEcho(wrong, [hex], "mis-hashed");
  });

  it("rule messages quote no number or name the episode carried", () => {
    // SEQ: an action numbered 777.
    const seq = refusedBy(
      planted(v1, ["actions"], {
        capture: "recorded",
        truncated: false,
        items: [{ seq: 777, atMs: null, kind: "observe" }],
      }),
    ).issues;
    expect(seq.map((i) => i.code)).toEqual(["SEQ"]);
    expectNoEcho(seq, ["777"], "seq");
    // POLICY: an entry numbered 777.
    const pol = refusedBy(
      planted(v2, ["harness", "policy", "entries", 2, "actionSeq"], 777),
    ).issues;
    expect(pol.map((i) => i.code)).toEqual(["POLICY"]);
    expectNoEcho(pol, ["777"], "actionSeq");
    // SIMULATED: a demo-mock episode marked real (in a real store, so only the rule refuses it).
    const real = planted(planted(v1, ["simulated"], false), ["provenance", "source"], "demo-mock");
    const root = join(scratch("refusal-real"), "s");
    made.push(root);
    const r = EpisodeStore.open(root, { simulated: false, host: HOST }).write(real, new Map());
    if (r.status !== "refused") throw new Error("expected a refusal");
    expect(r.issues.map((i) => i.code)).toContain("SIMULATED");
    expectNoEcho(r.issues, ["demo-mock"], "simulated");
    // OUTCOME: the message is the rule's fixed text, the same whichever outcome broke it.
    const messages = (["unregistrable", "launch-refused"] as const).map((o) =>
      refusedBy(planted(v1, ["outcome"], o))
        .issues.filter((i) => i.code === "OUTCOME")
        .map((i) => i.message),
    );
    expect(messages[0]!.length).toBeGreaterThan(0);
    expect(messages[0]).toEqual(messages[1]);
  });

  it("the observation SEQ rules and the decided-outcome rule quote no number or outcome (round 2, V4, V5)", () => {
    // SEQ: an observation numbered 777, and one following action 888 (which does not exist).
    const observed = (seq: number, afterAction: number | null) =>
      planted(v1, ["observations"], {
        capture: "recorded",
        withheld: 0,
        items: [{ seq, afterAction, kind: "ui-status", text: "Saved" }],
      });
    const numbered = refusedBy(observed(777, null)).issues;
    expect(numbered).toEqual([
      expect.objectContaining({ code: "SEQ", path: "$.observations.items[0]" }),
    ]);
    expectNoEcho(numbered, ["777"], "observation seq");
    const following = refusedBy(observed(0, 888)).issues;
    expect(following).toEqual([
      expect.objectContaining({ code: "SEQ", path: "$.observations.items[0]" }),
    ]);
    expectNoEcho(following, ["888"], "observation afterAction");
    // OUTCOME: a decided outcome the gate did not decide (the fixture's gate says verified). The
    // message is the same fixed text for either outcome and names neither.
    const decided = (["uncertain", "refuted"] as const).map((o) => {
      const issues = refusedBy(planted(v1, ["outcome"], o)).issues.filter(
        (i) => i.code === "OUTCOME" && i.path === "$.gate",
      );
      expect(issues.length, o).toBe(1);
      expectNoEcho(issues, ["uncertain", "refuted"], o);
      return issues[0]!.message;
    });
    expect(decided[0]).toEqual(decided[1]);
  });

  it("refused.jsonl logs an off-list source as null, a known one as is", () => {
    const off = refusedBy(planted(v1, ["provenance", "source"], PLANT)).log;
    expect(JSON.parse(off.trim())).toMatchObject({ source: null, runId: "run-1" });
    const known = refusedBy(planted(v1, ["outcome"], PLANT)).log;
    expect(JSON.parse(known.trim())).toMatchObject({ source: "gated-trial", runId: "run-1" });
  });
});
