/**
 * Track M content rules and provenance, as the skills doc states them
 * (`docs/skills/learning-from-verified-outcomes.md`, "What a record never holds"). Each test
 * drives the public door (`admit`, `forbiddenValuesFor`, `SkillStore`) with inputs chosen so
 * that only the rule under test can refuse them:
 *
 *  - a fixture cell of 3 characters is a forbidden task value;
 *  - task values match whole tokens, case-insensitively (a longer word that contains the
 *    value is not a match);
 *  - the task's record key is forbidden even when no fixture cell holds it;
 *  - "seal" and "receipt" are oracle words;
 *  - provenance holds plain ids and digests: never the agent's claim, an evidence path or the
 *    oracle spec digest, neither when admitted nor when a resealed record is read back.
 *
 * The synthetic task values below are clean text (no secret shape, no host path, no oracle
 * word), so the secret and host-path scans cannot be what refuses them.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newVaultKey, VerdictVault } from "../../src/integrity/vault.ts";
import {
  canonicalJson,
  forbiddenValuesFor,
  recordDigest,
  sha256,
  skillIdFor,
} from "../../src/skills/record.ts";
import { SkillStore, SkillStoreError, STORE_FILE } from "../../src/skills/store.ts";
import {
  admitSimulated,
  candidateFrom,
  docWith,
  forbiddenFor,
  GOOD_STEPS,
  gatedRun,
  NONE_TASK as T,
} from "./helpers.ts";

let base: string;
let vault: VerdictVault;
let run: Awaited<ReturnType<typeof gatedRun>>;
beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "myco-skills-rules-"));
  vault = new VerdictVault({
    root: join(base, "vault"),
    key: newVaultKey(),
    agentRoots: [join(base, "agent")],
  });
  run = await gatedRun(vault, base, T, "run-r", docWith(T, T.intent.newValue));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** A task whose values appear nowhere in the clean procedure. The record key is in no cell. */
const RECORD_KEY = "RK-90417";
const NEW_VALUE = "Velvetine";
const THREE = "Kai";
const NAME = "Mira Okafor";
const synthetic = forbiddenValuesFor({
  intent: { rowKey: RECORD_KEY, column: "notes", newValue: NEW_VALUE },
  fixtureRows: [
    ["id", "name", "notes"],
    [THREE, NAME, "Tamsin Brook"],
  ],
});

const withStep = (step: string) => [...GOOD_STEPS.slice(0, 2), step, ...GOOD_STEPS.slice(2)];
const admitSteps = (steps: string[], forbidden = synthetic) =>
  admitSimulated(candidateFrom(T, "run-r", run, { steps }), forbidden);
const admitPre = (pre: string, forbidden = synthetic) =>
  admitSimulated(candidateFrom(T, "run-r", run, { preconditions: [pre] }), forbidden);
const refused = (code: string) => ({ ok: false, code });

describe("task values: threshold, case, whole token, record key", () => {
  it("the clean procedure is admitted against the synthetic task (the controls below are fair)", () => {
    expect(admitSteps([...GOOD_STEPS]).ok).toBe(true);
  });

  it("a fixture cell of exactly 3 characters is refused in a step and a precondition", () => {
    expect(admitSteps(withStep(`Ask ${THREE} which row to open`))).toEqual(
      refused("FORBIDDEN_TASK_VALUE"),
    );
    expect(admitPre(`The row for ${THREE} is visible`)).toEqual(refused("FORBIDDEN_TASK_VALUE"));
  });

  it("matching ignores case, in either direction", () => {
    expect(admitSteps(withStep(`Ask ${THREE.toUpperCase()} first`))).toEqual(
      refused("FORBIDDEN_TASK_VALUE"),
    );
    expect(admitSteps(withStep(`Scroll to ${NAME.toLowerCase()}`))).toEqual(
      refused("FORBIDDEN_TASK_VALUE"),
    );
    expect(admitSteps(withStep(`Type ${NEW_VALUE.toUpperCase()} into the cell`))).toEqual(
      refused("FORBIDDEN_TASK_VALUE"),
    );
  });

  it("matching is whole-token: a longer word containing the value is admitted", () => {
    expect(admitSteps(withStep(`Open the ${THREE}ser tab`)).ok).toBe(true);
    expect(admitSteps(withStep(`Read the ${NEW_VALUE}s column header`)).ok).toBe(true);
    // Punctuation is a token boundary, so the value next to it is still a match.
    expect(admitSteps(withStep(`Ask (${THREE}) first`))).toEqual(refused("FORBIDDEN_TASK_VALUE"));
  });

  it("the record key is refused although no fixture cell holds it", () => {
    expect(admitSteps(withStep(`Go to ${RECORD_KEY}`))).toEqual(refused("FORBIDDEN_TASK_VALUE"));
    expect(admitPre(`Row ${RECORD_KEY.toLowerCase()} is selected`)).toEqual(
      refused("FORBIDDEN_TASK_VALUE"),
    );
  });
});

describe("oracle words: seal and receipt", () => {
  const F = forbiddenFor(T);
  for (const text of [
    "Keep the receipt from the save dialog",
    "Check the receipts before saving",
    "Wait for the seal to appear",
    "Continue once the document is sealed",
  ]) {
    it(`refused: ${text}`, () => {
      expect(admitSteps(withStep(text), F)).toEqual(refused("FORBIDDEN_ORACLE_INTERNAL"));
      expect(admitPre(text, F)).toEqual(refused("FORBIDDEN_ORACLE_INTERNAL"));
    });
  }
});

describe("provenance holds plain ids and digests only", () => {
  const CLAIM = "CLAIMMARKER finished the edit";

  it("an admitted record never carries the claim, an evidence path or the oracle spec digest", () => {
    if (run.outcome.status !== "decided") throw new Error("not decided");
    const result = run.outcome.result;
    const gate = { ...result, request: { ...result.request, claim: CLAIM } };
    const admitted = admitSimulated(candidateFrom(T, "run-r", run, { gate }), forbiddenFor(T));
    if (!admitted.ok) throw new Error(admitted.code);
    const json = JSON.stringify(admitted.record);
    expect(json).not.toContain("CLAIMMARKER");
    expect(result.evidenceRefs.length).toBeGreaterThan(0);
    for (const ref of result.evidenceRefs) expect(json).not.toContain(ref.path);
    const spec = result.oracle?.specSha256;
    expect(spec).toMatch(/^[0-9a-f]{64}$/);
    expect(json).not.toContain(spec as string);
    // Every provenance value is a plain id, a hex digest, a version label (`name/1`), a
    // boolean or a fixed label: one short token, never free text.
    const leaves: unknown[] = [];
    const walk = (v: unknown) => {
      if (v !== null && typeof v === "object") for (const x of Object.values(v)) walk(x);
      else leaves.push(v);
    };
    walk(admitted.record.provenance);
    for (const v of leaves) {
      if (typeof v === "boolean") continue;
      expect(typeof v).toBe("string");
      expect(v as string).toMatch(/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/);
    }
  });

  /** Store one real skill, add `field` to its provenance, recompute every digest, reopen. */
  function reopenWithExtraProvenance(dir: string, field: string, value: string): void {
    const store = SkillStore.open(dir);
    const added = store.add(admitSimulated(candidateFrom(T, "run-r", run), forbiddenFor(T)));
    if (!added.stored) throw new Error(added.code);
    const file = join(dir, STORE_FILE);
    const e = JSON.parse(readFileSync(file, "utf8").trimEnd());
    e.record.provenance[field] = value;
    const sealed = recordDigest(e.record);
    e.record.recordSha256 = sealed;
    e.record.skillId = skillIdFor(sealed);
    const { eventSha256: _, ...body } = e;
    writeFileSync(
      file,
      `${JSON.stringify({ ...body, eventSha256: sha256(canonicalJson(body)) })}\n`,
    );
    SkillStore.open(dir);
  }

  for (const [field, value] of [
    ["claim", CLAIM],
    ["evidencePath", "persisted/state.csv"],
    ["oracleSpecSha256", "b".repeat(64)],
  ] as const) {
    it(`a resealed record with provenance.${field} is refused on load`, () => {
      const dir = mkdtempSync(join(base, `store-${field}-`));
      let code: string | undefined;
      try {
        reopenWithExtraProvenance(dir, field, value);
      } catch (err) {
        expect(err).toBeInstanceOf(SkillStoreError);
        code = (err as SkillStoreError).code;
      }
      expect(code).toBe("STORE_TAMPERED");
    });
  }

  it("the same reseal with no extra field loads (the refusal above is the field)", () => {
    const dir = mkdtempSync(join(base, "store-control-"));
    const store = SkillStore.open(dir);
    const added = store.add(admitSimulated(candidateFrom(T, "run-r", run), forbiddenFor(T)));
    if (!added.stored) throw new Error(added.code);
    const file = join(dir, STORE_FILE);
    const e = JSON.parse(readFileSync(file, "utf8").trimEnd());
    const sealed = recordDigest(e.record);
    e.record.recordSha256 = sealed;
    e.record.skillId = skillIdFor(sealed);
    const { eventSha256: _, ...body } = e;
    writeFileSync(
      file,
      `${JSON.stringify({ ...body, eventSha256: sha256(canonicalJson(body)) })}\n`,
    );
    expect(SkillStore.open(dir).skills()).toHaveLength(1);
  });
});
