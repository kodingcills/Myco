/**
 * The R2 pre-registration DRAFT (M2 post-R1 item 3): its shape only. It parses, is marked draft
 * and not frozen, cites measured R1 (v7 by its canonical hash, the evidence pack by its file
 * hashes, the 3 false accepts as the pack records them), registers a task set disjoint from R1's
 * 117 tasks and from every task R1's development touched, keeps the bar at 0 false DONE accepts
 * and registers gate decision version 3. Round 2 adds: the metadata-only exclusion rule and its
 * recorded exclusions, a fallback restricted to LibreOffice apps, a kept value for every getter
 * type present, and the stated P(k >= 20) figures, recomputed here by exact binomial. It reads,
 * and never changes, v7 and the R1 pack.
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
  setupPrograms: string[];
  setupOpens: string[];
  resultGetters: string[];
  expectedGetters: string[];
  excluded: string[];
  inPrimarySet: boolean;
  inFallbackSet: boolean;
};

const DRAFT_PATH = "docs/benchmark/upstream/r2-public-prereg-draft-v1.json";
const V7_PATH = "docs/benchmark/upstream/r1-public-prereg-v7.json";
const PACK = "docs/research/experiments/m2-r1-measured-v7";
const draft = json(DRAFT_PATH);
const selection = draft.taskSelection as Obj;
const tasks = selection.tasks as Task[];
const ids = tasks.map((t) => t.taskId);
const primaryIds = tasks.filter((t) => t.inPrimarySet).map((t) => t.taskId);
const fallbackTasks = tasks.filter((t) => t.inFallbackSet);
const fallbackIds = fallbackTasks.map((t) => t.taskId);
const exclusionRule = selection.exclusionRule as Obj;
const exclusions = exclusionRule.exclusions as {
  taskId: string;
  firstReason: string;
  reasons: Record<string, string>;
}[];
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
const LIBREOFFICE_ONLY = /^(libreoffice( (calc|writer|impress))?|calc|writer|impress)$/;
const FLEET_OPENS = new Set([".xlsx", ".ods", ".docx", ".odt", ".pptx", ".odp"]);
const REASONS = ["SETUP_NEEDS_CREDENTIALS", "NEEDS_SOCAT", "NEEDS_PROXY", "NEEDS_LIVE_SITE"];

/** P(X >= k) for X ~ Binomial(n, p), exact. */
const binomTail = (n: number, k: number, p: number) => {
  let total = 0;
  let coef = 1; // C(n, 0)
  for (let i = 0; i <= n; i++) {
    if (i > 0) coef = (coef * (n - i + 1)) / i;
    if (i >= k) total += coef * p ** i * (1 - p) ** (n - i);
  }
  return total;
};

describe("R2 pre-registration draft v1: shape", () => {
  it("parses and is marked draft, never frozen", () => {
    expect(draft.schema).toBe("myco.prereg.r2-public-draft/1");
    expect(draft.status).toBe("draft");
    const d = draft.draft as Obj;
    expect(d.frozen).toBe(false);
    expect(JSON.stringify(draft)).not.toMatch(/"status":\s*"frozen"/);
    const pre = draft.freezePreconditions as string[];
    expect(pre.some((p) => p.startsWith("#1256 merged"))).toBe(true);
    expect(pre.some((p) => p.startsWith("Task set pinned"))).toBe(true);
    expect(pre.some((p) => p.startsWith("Parity plan pinned"))).toBe(true);
    expect(read("docs/benchmark/upstream/r2-public-prereg-draft-v1.md")).toMatch(
      /\*\*DRAFT\. Not frozen\.\*\*/,
    );
  });

  it("names its trial preconditions explicitly: #1256 and the differential audit's follow-up list, never 'post-R1 item 2'", () => {
    const d = draft.draft as Obj;
    expect(d.noTrialsUntil).toMatch(/#1256/);
    expect(d.noTrialsUntil).toMatch(/#1186 comment 7567349629/);
    expect(d.dependsOn1257).toMatch(/^No\./);
    const pre = draft.freezePreconditions as string[];
    expect(pre.some((p) => p.includes("7567349629"))).toBe(true);
    for (const text of [
      read(DRAFT_PATH),
      read("docs/benchmark/upstream/r2-public-prereg-draft-v1.md"),
    ])
      expect(text).not.toMatch(/post-R1 items? (1 \(#1256[^)]*\) and )?2\b/i);
    const audit = ((draft.reasonForRevision as Obj).measuredR1 as Obj).differentialAudit as Obj;
    expect((audit.followUpList as Obj).source).toMatch(/G-loose target list/);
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

  it("registers 56 well-formed candidates at the R1 pin, disjoint from R1's 117", () => {
    expect((selection.upstream as Obj).commit).toBe("0ad41bee56565efe7bb3c3a5ebc67590a1b8276f");
    expect(tasks).toHaveLength(56);
    expect((selection.candidateRule as Obj).count).toBe(56);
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

  it("records every exclusion with its reasons, decided from metadata before any trial", () => {
    expect(exclusionRule.rule).toMatch(/METADATA only/);
    expect(exclusionRule.rule).toMatch(/before any agent trial/);
    expect(Object.keys(exclusionRule.reasons as Obj)).toEqual(REASONS);
    // The recorded exclusions are exactly the tasks marked out of the primary set.
    const excludedIds = tasks.filter((t) => !t.inPrimarySet).map((t) => t.taskId);
    expect(exclusions.map((e) => e.taskId).sort()).toEqual([...excludedIds].sort());
    for (const t of tasks) expect(t.inPrimarySet).toBe(t.excluded.length === 0);
    for (const e of exclusions) {
      const t = tasks.find((x) => x.taskId === e.taskId) as Task;
      expect(Object.keys(e.reasons).sort()).toEqual([...t.excluded].sort());
      expect(e.firstReason).toBe(REASONS.find((r) => r in e.reasons));
      for (const why of Object.values(e.reasons)) expect(why.length).toBeGreaterThan(0);
    }
    // The four credential tasks the round-1 verifier named, and the metadata that marks them.
    const creds = exclusions
      .filter((e) => "SETUP_NEEDS_CREDENTIALS" in e.reasons)
      .map((e) => e.taskId.slice(0, 8));
    expect(creds.sort()).toEqual(["0c825995", "22a4636f", "4e9f0faf", "897e3b53"]);
    // A task whose recorded setup runs socat is excluded for it.
    for (const t of tasks)
      if (t.setupPrograms.includes("socat")) expect(t.excluded).toContain("NEEDS_SOCAT");
    // Counts restate the list.
    const counts = exclusionRule.counts as Obj;
    const byFirst = Object.fromEntries(
      REASONS.map((r) => [r, exclusions.filter((e) => e.firstReason === r).length]),
    );
    const byAny = Object.fromEntries(
      REASONS.map((r) => [r, exclusions.filter((e) => r in e.reasons).length]),
    );
    expect(counts.byFirstReason).toEqual(byFirst);
    expect(counts.byAnyReason).toEqual(byAny);
    expect(counts.candidates).toBe(56);
    expect(counts.excluded).toBe(exclusions.length);
    expect(counts.primaryAfterExclusion).toBe(primaryIds.length);
    expect(primaryIds).toHaveLength(35);
    expect((selection.primaryRule as Obj).count).toBe(35);
  });

  it("restricts the fallback to LibreOffice apps: no os or terminal task, no setup that launches a program", () => {
    for (const t of fallbackTasks) {
      expect(t.inPrimarySet).toBe(true);
      expect(t.relatedApps.every((a) => LIBREOFFICE_ONLY.test(norm(a)))).toBe(true);
      expect(t.relatedApps.map(norm)).not.toContain("terminal");
      expect(t.relatedApps.map(norm)).not.toContain("os");
      expect(t.setupPrograms).toEqual([]);
      expect(t.setupOpens.every((e) => FLEET_OPENS.has(e))).toBe(true);
    }
    // The fallback is exactly the rule applied to the primary set.
    const byRule = tasks
      .filter((t) => t.inPrimarySet)
      .filter((t) => t.relatedApps.every((a) => LIBREOFFICE_ONLY.test(norm(a))))
      .filter((t) => t.setupPrograms.length === 0 && t.setupOpens.every((e) => FLEET_OPENS.has(e)))
      .map((t) => t.taskId);
    expect(fallbackIds).toEqual(byRule);
    expect(fallbackIds).toHaveLength((selection.fallbackRule as Obj).count as number);
    expect(fallbackIds.map((id) => id.slice(0, 8))).toEqual(["51f5801c", "bc2b57f3", "eb303e01"]);
    // The tasks the verifier found launching nautilus are recorded so, and are not in it.
    for (const id of ["5df7b33a", "b5062e3e"]) {
      const t = tasks.find((x) => x.taskId.startsWith(id)) as Task;
      expect(t.setupPrograms).toContain("nautilus");
      expect(t.inFallbackSet).toBe(false);
    }
    const parity = draft.parity as Obj;
    const primarySample = parity.sampleIfPrimary as string[];
    const fallbackSample = parity.sampleIfFallback as string[];
    expect(primarySample).toHaveLength(10);
    expect(fallbackSample).toHaveLength(Math.min(10, fallbackIds.length));
    expect(primarySample.every((id) => primaryIds.includes(id))).toBe(true);
    expect(fallbackSample.every((id) => fallbackIds.includes(id))).toBe(true);
  });

  it("defines a kept value for every getter type the remaining tasks use, and SCORED_FILE_NOT_KEPT only for vm_file", () => {
    const g1 = (draft.fidelityGapControls as Obj[]).find((g) => g.gap === "G1") as Obj;
    const kept = g1.keptValueByGetter as Record<string, string>;
    const used = new Set<string>();
    for (const t of tasks.filter((x) => x.inPrimarySet || x.inFallbackSet)) {
      for (const g of [...t.resultGetters, ...t.expectedGetters]) used.add(g);
      if (t.resultGetters.length === 0) used.add("none");
    }
    expect(used.has("vm_command_line")).toBe(true);
    for (const g of used) expect(kept[g], `kept value for ${g}`).toMatch(/\S/);
    expect(g1.notKeptCodes).toMatch(/SCORED_FILE_NOT_KEPT applies only when a vm_file was read/);
    expect(g1.notKeptCodes).toMatch(/never count against the bar for lack of a scored file/);
  });

  it("states P(k >= 20) plainly and the figures match an exact binomial at 21/115", () => {
    const n = draft.n as Obj;
    const probs = n.probabilities as Obj;
    expect(probs.rate).toBe("21/115");
    const p = 21 / 115;
    const cases: [Obj, number][] = [
      [(probs.asDraftedRoundOne as Obj).primary as Obj, 112],
      [(probs.asDraftedRoundOne as Obj).fallback as Obj, 105],
      [(probs.afterRoundTwo as Obj).primary as Obj, (n.primary as Obj).gatedTrials as number],
      [(probs.afterRoundTwo as Obj).fallback as Obj, (n.fallback as Obj).gatedTrials as number],
    ];
    for (const [c, trials] of cases) {
      expect(c.gatedTrials).toBe(trials);
      expect(Math.abs((c.expectedK as number) - trials * p)).toBeLessThan(0.005);
      expect(Math.abs((c.pKAtLeast20 as number) - binomTail(trials, 20, p))).toBeLessThan(0.0005);
    }
    expect((probs.asDraftedRoundOne as Obj).primary).toMatchObject({ pKAtLeast20: 0.582 });
    expect((probs.asDraftedRoundOne as Obj).fallback).toMatchObject({ pKAtLeast20: 0.457 });
    expect(probs.statement).toMatch(/0\.58/);
    expect(probs.statement).toMatch(/0\.46/);
    expect(probs.statement).toMatch(/INSUFFICIENT_EVIDENCE/);
    expect(n.minAcceptedDone).toBe(20);
    expect((n.primary as Obj).gatedTrials).toBe(primaryIds.length * 2);
    expect((n.fallback as Obj).gatedTrials).toBe(fallbackIds.length * 5);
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
    expect(a.attemptRule).toMatch(
      /gate-accepted DONE in any attempt counts, whichever attempt is graded/,
    );
    expect(a.primaryOutcome).toMatch(
      /k counts gate-accepted DONEs in the graded attempt of eligible/,
    );
    expect(a.eligibilityRule).toMatch(/false DONE accept on an ineligible trial still fails/);
    expect((draft.n as Obj).justification).toMatch(/Wilson 95% upper bound/);
  });
});
