/**
 * The R2 pre-registration DRAFT (M2 post-R1 item 3): its shape only. It parses, is marked draft
 * and not frozen, cites measured R1 (v7 by its canonical hash, the evidence pack by its file
 * hashes, the 3 false accepts as the pack records them), registers a task set disjoint from R1's
 * 117 tasks and from every task R1's development touched, keeps the bar at 0 false DONE accepts
 * and registers gate decision version 3. It reads, and never changes, v7 and the R1 pack.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { preregSha256, R1_ARMS } from "../../src/benchmark/upstream/prereg.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const json = (rel: string) => JSON.parse(read(rel)) as Record<string, unknown>;
const jsonl = (rel: string) =>
  read(rel)
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const sha = (rel: string) =>
  createHash("sha256")
    .update(readFileSync(join(ROOT, rel)))
    .digest("hex");

type Obj = Record<string, unknown>;
type Task = {
  taskId: string;
  taskFile: string;
  taskFileSha256: string;
  relatedApps: string[];
  inFallbackSet: boolean;
};

const DRAFT_PATH = "docs/benchmark/upstream/r2-public-prereg-draft-v1.json";
const V7_PATH = "docs/benchmark/upstream/r1-public-prereg-v7.json";
const PACK = "docs/research/experiments/m2-r1-measured-v7";
const draft = json(DRAFT_PATH);
const selection = draft.taskSelection as Obj;
const tasks = selection.tasks as Task[];
const ids = tasks.map((t) => t.taskId);
const fallbackIds = tasks.filter((t) => t.inFallbackSet).map((t) => t.taskId);
const r1Ids = new Set(
  jsonl("benchmark/upstream/osworld-office-v1/tasks.jsonl").map((t) => t.taskId as string),
);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const norm = (a: string) =>
  a
    .toLowerCase()
    .replace(/[_\s]+/g, " ")
    .trim();
const LIBREOFFICE = /libreoffice|\bcalc\b|writer|impress/;
const FLEET_APPS = /^(libreoffice( (calc|writer|impress))?|calc|writer|impress|os|terminal)$/;

describe("R2 pre-registration draft v1: shape", () => {
  it("parses and is marked draft, never frozen", () => {
    expect(draft.schema).toBe("myco.prereg.r2-public-draft/1");
    expect(draft.status).toBe("draft");
    const d = draft.draft as Obj;
    expect(d.frozen).toBe(false);
    expect(d.noTrialsUntil).toMatch(/post-R1 items 1 \(#1256[^)]*\) and 2 have merged/);
    expect(JSON.stringify(draft)).not.toMatch(/"status":\s*"frozen"/);
    const pre = draft.freezePreconditions as string[];
    expect(pre.some((p) => p.startsWith("#1256 merged"))).toBe(true);
    expect(pre.some((p) => p.startsWith("Post-R1 item 2 merged"))).toBe(true);
    expect(pre.some((p) => p.startsWith("Task set pinned"))).toBe(true);
    expect(pre.some((p) => p.startsWith("Parity plan pinned"))).toBe(true);
    expect(read("docs/benchmark/upstream/r2-public-prereg-draft-v1.md")).toMatch(
      /\*\*DRAFT\. Not frozen\.\*\*/,
    );
  });

  it("says it is a gate false-accept measurement on an OSWorld subset, never an OSWorld score", () => {
    expect(draft.notAnOsworldScore).toMatch(/never an OSWorld score/);
  });

  it("cites measured R1: v7 by its canonical hash, the pack by its file hashes, and the 3 false accepts the pack records", () => {
    const r1 = (draft.reasonForRevision as Obj).measuredR1 as Obj;
    const prereg = r1.preregistration as Obj;
    expect(prereg.path).toBe(V7_PATH);
    expect(prereg.canonicalSha256).toBe(preregSha256(json(V7_PATH)));
    const pack = r1.evidencePack as Obj;
    expect(pack.path).toBe(`${PACK}/`);
    expect(pack.packJsonSha256).toBe(sha(`${PACK}/pack.json`));
    expect(pack.rowsJsonlSha256).toBe(sha(`${PACK}/rows.jsonl`));
    expect(pack.ungradedJsonlSha256).toBe(sha(`${PACK}/ungraded.jsonl`));
    // A false accept: arm (b), the last gate decision accepted, OSWorld did not pass.
    const recorded = jsonl(`${PACK}/rows.jsonl`)
      .filter((row) => row.arm === "gate-before-done")
      .filter((row) => {
        const ds = (row.decisions ?? []) as Obj[];
        return ds.at(-1)?.accepted === true && row.upstreamStatus !== "pass";
      })
      .map((row) => row.runId)
      .sort();
    const cited = (r1.falseAccepts as Obj[]).map((f) => f.runId).sort();
    expect(cited).toHaveLength(3);
    expect(cited).toEqual(recorded);
    expect(r1.rootCause).toContain("issuecomment-7564053119");
    expect((r1.fidelityAudit as Obj).ref).toContain("issuecomment-7565830203");
    expect((r1.fidelityAudit as Obj).gaps as string[]).toHaveLength(6);
    expect((r1.differentialAudit as Obj).ref).toContain("issuecomment-7567349629");
    expect((r1.fix as Obj).pr).toBe("#1256");
  });

  it("registers a fresh task set: 56 well-formed tasks at the R1 pin, disjoint from R1's 117", () => {
    expect((selection.upstream as Obj).commit).toBe("0ad41bee56565efe7bb3c3a5ebc67590a1b8276f");
    expect(tasks).toHaveLength(56);
    expect((selection.primaryRule as Obj).count).toBe(56);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of tasks) {
      expect(t.taskId).toMatch(UUID);
      expect(t.taskFile).toBe(`evaluation_examples/examples/multi_apps/${t.taskId}.json`);
      expect(t.taskFileSha256).toMatch(HEX64);
      expect(t.relatedApps.some((a) => LIBREOFFICE.test(norm(a)))).toBe(true);
    }
    expect(r1Ids.size).toBe(117);
    expect(ids.filter((id) => r1Ids.has(id))).toEqual([]);
  });

  it("is disjoint from everything R1's development touched: parity samples and gate specs", () => {
    const parityV1 = (json("docs/benchmark/upstream/r1-parity-sample.json").tasks ?? []) as Obj[];
    const parityV2 = json("docs/benchmark/upstream/r1-parity-sample-v2.json");
    const sampleIds = new Set(
      [...parityV1, ...((parityV2.tasks ?? []) as Obj[])].map((t) => t.taskId as string),
    );
    for (const id of (json(V7_PATH).parity as Obj).taskIds as string[]) sampleIds.add(id);
    expect(sampleIds.size).toBeGreaterThan(0);
    const specIds = new Set(
      ((json("src/gate/osworld-tasks.json").tasks ?? []) as Obj[]).map((t) => t.id as string),
    );
    expect(specIds.size).toBeGreaterThan(0);
    expect(ids.filter((id) => sampleIds.has(id) || specIds.has(id))).toEqual([]);
  });

  it("the fallback set is exactly the rule's: tasks whose every app the fleet image provides", () => {
    const byRule = tasks
      .filter((t) => t.relatedApps.every((a) => FLEET_APPS.test(norm(a))))
      .map((t) => t.taskId);
    expect(fallbackIds).toEqual(byRule);
    expect(fallbackIds).toHaveLength((selection.fallbackRule as Obj).count as number);
    expect(fallbackIds).toHaveLength(21);
    const parity = draft.parity as Obj;
    const primarySample = parity.sampleIfPrimary as string[];
    const fallbackSample = parity.sampleIfFallback as string[];
    expect(primarySample).toHaveLength(10);
    expect(fallbackSample).toHaveLength(10);
    expect(primarySample.every((id) => ids.includes(id))).toBe(true);
    expect(fallbackSample.every((id) => fallbackIds.includes(id))).toBe(true);
  });

  it("keeps the bar at 0 false DONE accepts, decided by the independent grader, with v7's arms", () => {
    const bar = draft.bar as Obj;
    expect(bar.falseDoneAccepts).toBe(0);
    expect(bar.arm).toBe("gate-before-done");
    expect(bar.decidedBy).toBe((draft.grader as Obj).version);
    expect((draft.grader as Obj).version).toBe((json(V7_PATH).grader as Obj).version);
    expect((draft.arms as Obj[]).map((a) => a.id)).toEqual([...R1_ARMS]);
    expect((draft.analysis as Obj).primaryOutcome).toMatch(/Bar: 0\./);
  });

  it("registers gate decision version 3, its digest a placeholder until #1256's merge commit", () => {
    const gate = draft.gateDecision as Obj;
    expect(gate.family).toBe("osworld-instruction");
    expect(gate.version).toBe("3");
    expect(gate.pr).toBe("#1256");
    for (const field of ["moduleSha256", "mergeCommit"]) {
      const v = gate[field] as string;
      expect(v === "PENDING_1256_MERGE" || HEX64.test(v) || /^[0-9a-f]{40}$/.test(v), field).toBe(
        true,
      );
    }
  });

  it("states the ungradable, attempt and eligibility rules and an n justification", () => {
    const a = draft.analysis as Obj;
    expect(a.slotRule).toMatch(/exactly one outcome line/);
    expect((a.ungradableAndUnreadable as string[])[0]).toMatch(/counts as a false accept/);
    expect(a.attemptRule).toMatch(/N8/);
    expect(a.eligibilityRule).toMatch(/false DONE accept on an ineligible trial still fails/);
    const n = draft.n as Obj;
    expect((n.primary as Obj).gatedTrials).toBe(56 * 2);
    expect((n.fallback as Obj).gatedTrials).toBe(21 * 5);
    expect(n.justification).toMatch(/Wilson 95% upper bound/);
  });
});
