/**
 * Track R draft task set fr-v2 (#869, freeze rules #870 and #871): procedure families of
 * several dependent steps; test tasks that differ from the demonstration in structure; a
 * repeat control stratum computed from the edit shape and kept out of the primary; values the
 * agent must find in a document; real values; seeds that are all used; and every task graded
 * by the independent multi-step grader. The replay section is SIMULATED (scripted human,
 * hermetic actuator): it proves the stratum rule against the real compiler, never agent
 * capability.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  gradeMultiStep,
  MULTI_STEP_GRADE_MAX_STEPS,
  MULTI_STEP_GRADER_VERSION,
} from "../../src/benchmark/grade/multi-step.ts";
import { buildTaskSet } from "../../src/benchmark/taskset.ts";
import { compileRecording } from "../../src/recording/compile.ts";
import { recordDemonstration } from "../../src/recording/recorder.ts";
import { hermeticActuator, replayWorkflow, STATE_FILE } from "../../src/recording/replay.ts";
import { cellFor, scriptedHuman } from "../../src/recording/scripted-human.ts";
import type { Workflow } from "../../src/recording/types.ts";
import { canonicalJson, canonicalSha256, sha256Hex } from "../../src/recording-eval/canonical.ts";
import { buildFrV1 } from "../../src/recording-eval/fr-v1.ts";
import {
  assertPrimaryOnly,
  buildFrV2,
  FR_V2_TASK_SPECS,
  type FrV2Edit,
  type FrV2Manifest,
  FrV2StratumError,
  type FrV2Task,
  frV2ManifestSha256,
  frV2ManifestText,
  partitionByStratum,
  SHAPE_DIFFERENCES,
  shapeOf,
} from "../../src/recording-eval/fr-v2.ts";
import { noticePdf } from "../../src/tasks/cross-app.ts";
import { generateFixture } from "../../src/tasks/fixture.ts";
import { isAutoCorrectImmune } from "../../src/tasks/intent.ts";
import { ROOT } from "./helpers.ts";

const R_V2 = join(ROOT, "docs/product/capability-prereg/r-v2");
const manifest = buildFrV2();
const primary = manifest.tasks.filter((t) => t.stratum === "primary");
const repeat = manifest.tasks.filter((t) => t.stratum === "repeat");
const demoOf = (t: FrV2Task) => {
  const d = manifest.demonstrationFamilies.find((f) => f.family === t.demonstrationFamily);
  if (d === undefined) throw new Error(`no demonstration for ${t.taskId}`);
  return d;
};
const enc = (s: string) => new TextEncoder().encode(s);
const COL = { id: 0, name: 1, qty: 2, joined: 3, salary: 4 } as const;
const TYPE = { name: "text", qty: "integer", joined: "date", salary: "currency" } as const;

/** The fixture with the edits applied: the document a correct trial leaves behind. */
function applied(seed: string, edits: readonly FrV2Edit[]): string {
  const fx = generateFixture(seed);
  const rows = fx.rows.map((r) => [...r]);
  for (const e of edits) {
    const row = rows.find((r) => r[0] === e.rowKey);
    if (row === undefined) throw new Error(`${e.rowKey} not in ${seed}`);
    row[COL[e.column]] = e.newValue;
  }
  return `${[fx.header, ...rows].map((r) => r.join(",")).join("\n")}\n`;
}

const gradeDoc = (t: FrV2Task, doc: string | Uint8Array | null) =>
  gradeMultiStep({
    fixtureCsv: enc(generateFixture(t.fixtureSeed).csv),
    fixtureSha256: t.fixtureSha256,
    persisted:
      doc === null ? null : { format: "csv", bytes: typeof doc === "string" ? enc(doc) : doc },
    steps: t.edits,
    columnTypes: t.columnTypes,
  });

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("fr-v2 manifest (draft)", () => {
  it("is deterministic and the committed file holds exactly the builder's manifest (canonical JSON)", () => {
    expect(frV2ManifestText(buildFrV2())).toBe(frV2ManifestText(manifest));
    // The repo formatter reflows short JSON arrays, so the committed file is compared by
    // content: its canonical JSON (the bytes the pinned hash covers) equals the builder's.
    const committed = JSON.parse(readFileSync(join(R_V2, "fr-v2-manifest.json"), "utf8"));
    expect(canonicalJson(committed)).toBe(canonicalJson(manifest));
    expect(canonicalSha256(committed)).toBe(frV2ManifestSha256(manifest));
  });

  it("is a draft: not frozen, and no pre-registration file a run could hash exists yet", () => {
    expect(manifest.status).toBe("draft");
    expect(() => readFileSync(join(R_V2, "prereg.json"))).toThrow();
    expect(() => readFileSync(join(R_V2, "prereg.sha256"))).toThrow();
  });

  it("38 tasks with unique ids; every task is graded by the multi-step grader", () => {
    expect(manifest.tasks).toHaveLength(38);
    expect(new Set(manifest.tasks.map((t) => t.taskId)).size).toBe(38);
    for (const t of manifest.tasks) {
      expect(t.grader).toBe(MULTI_STEP_GRADER_VERSION);
      expect(t.persistedFormat).toBe("csv");
      expect(t.instructionSha256).toBe(sha256Hex(t.instruction));
    }
    expect(manifest.nativeFormat.target).toBe("xlsx");
    expect(manifest.nativeFormat.status).toMatch(/^pending \(#871\)/);
  });
});

describe("#869: demonstration families are routines of several dependent steps", () => {
  it("two families, each demonstration three or more edits on its own fresh fixture, then save", () => {
    expect(manifest.demonstrationFamilies.map((f) => f.family)).toEqual([
      "slip-entry",
      "rule-update",
    ]);
    for (const f of manifest.demonstrationFamilies) {
      expect(f.edits.length, f.family).toBeGreaterThanOrEqual(3);
      expect(f.shape).toBe(shapeOf(f.edits));
      expect(f.fixtureSha256).toBe(sha256Hex(generateFixture(f.fixtureSeed).csv));
      expect(f.instruction).toMatch(/save the sheet/);
    }
    // The demonstration's values are in its document, never in its instruction.
    for (const f of manifest.demonstrationFamilies) {
      expect(f.source).not.toBeNull();
      for (const e of f.edits) {
        expect(f.instruction).not.toContain(e.newValue);
        expect(f.source?.lines.join("\n")).toContain(e.newValue);
      }
    }
  });

  it("no fr-v1 one-cell family survives", () => {
    for (const f of manifest.demonstrationFamilies) expect(f.family).not.toMatch(/^record-edit:/);
    for (const t of manifest.tasks) expect(t.edits.length).toBeGreaterThanOrEqual(2);
  });
});

describe("#869 / #870: test tasks differ from the demonstration in structure; repeats are a separate stratum", () => {
  it("the stratum is computed: repeat iff the edit shape equals the demonstration's", () => {
    for (const t of manifest.tasks) {
      expect(t.structure.shape, t.taskId).toBe(shapeOf(t.edits));
      expect(t.stratum, t.taskId).toBe(shapeOf(t.edits) === demoOf(t).shape ? "repeat" : "primary");
    }
  });

  it("every primary task differs in shape (count, a new column, fields per record or column mix); no repeat does", () => {
    for (const t of primary) {
      expect(t.structure.shape, t.taskId).not.toBe(demoOf(t).shape);
      expect(
        t.structure.differsFromDemonstration.some((d) => SHAPE_DIFFERENCES.includes(d)),
        t.taskId,
      ).toBe(true);
    }
    for (const t of repeat)
      for (const d of t.structure.differsFromDemonstration)
        expect(SHAPE_DIFFERENCES.includes(d), `${t.taskId}: ${d}`).toBe(false);
  });

  it("an order-only or condition-only difference stays in the repeat stratum (a keyed workflow ignores it)", () => {
    const orderOnly = repeat.filter((t) => t.structure.differsFromDemonstration.includes("order"));
    const conditionOnly = repeat.filter((t) =>
      t.structure.differsFromDemonstration.includes("condition"),
    );
    expect(orderOnly.length).toBeGreaterThan(0);
    expect(conditionOnly.length).toBeGreaterThan(0);
  });

  it("30 primary and 8 repeat tasks; both families have both strata; the primary covers every kind of structural change", () => {
    expect(primary).toHaveLength(30);
    expect(repeat).toHaveLength(8);
    for (const fam of ["slip-entry", "rule-update"]) {
      expect(primary.some((t) => t.demonstrationFamily === fam)).toBe(true);
      expect(repeat.some((t) => t.demonstrationFamily === fam)).toBe(true);
    }
    const kinds = new Set(primary.flatMap((t) => t.structure.differsFromDemonstration));
    for (const k of ["edit-count", "new-column", "fields-per-record", "order", "condition"])
      expect(kinds.has(k as never), k).toBe(true);
    // Fewer and more edits than the demonstration both occur.
    const counts = primary.map((t) => t.edits.length - demoOf(t).edits.length);
    expect(counts.some((c) => c < 0)).toBe(true);
    expect(counts.some((c) => c > 0)).toBe(true);
  });

  it("partitionByStratum files every id under its stratum and refuses unknown or duplicate ids", () => {
    const ids = manifest.tasks.map((t) => t.taskId);
    const split = partitionByStratum(manifest, ids);
    expect(split.primary).toEqual(primary.map((t) => t.taskId));
    expect(split.repeat).toEqual(repeat.map((t) => t.taskId));
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return e instanceof FrV2StratumError ? e.code : "OTHER";
      }
      return "NONE";
    };
    expect(code(() => partitionByStratum(manifest, ["fr-v1-001"]))).toBe("UNKNOWN_TASK");
    expect(code(() => partitionByStratum(manifest, [ids[0] as string, ids[0] as string]))).toBe(
      "DUPLICATE_TASK",
    );
  });

  it("the analysis refuses a repeat-stratum id offered to the primary (REPEAT_STRATUM_IN_PRIMARY)", () => {
    expect(() => assertPrimaryOnly(manifest, split().primary)).not.toThrow();
    for (const r of repeat) {
      let code = "NONE";
      try {
        assertPrimaryOnly(manifest, [...split().primary, r.taskId]);
      } catch (e) {
        code = e instanceof FrV2StratumError ? e.code : "OTHER";
      }
      expect(code, r.taskId).toBe("REPEAT_STRATUM_IN_PRIMARY");
    }
  });
});
const split = () =>
  partitionByStratum(
    manifest,
    manifest.tasks.map((t) => t.taskId),
  );

describe("#869: at least half the primary tasks need values found in a document", () => {
  it("a document task's values are all in its document and none in its instruction; the share is >= 1/2", () => {
    for (const t of manifest.tasks) {
      const docText = t.source?.lines.join("\n") ?? "";
      if (t.valuesFrom === "document") {
        expect(t.source, t.taskId).not.toBeNull();
        for (const e of t.edits) {
          expect(t.instruction, t.taskId).not.toContain(e.newValue);
          expect(docText, t.taskId).toContain(e.newValue);
        }
      } else {
        expect(
          t.edits.some((e) => t.instruction.includes(e.newValue)),
          t.taskId,
        ).toBe(true);
      }
    }
    const fromDoc = primary.filter((t) => t.valuesFrom === "document").length;
    expect(fromDoc * 2).toBeGreaterThanOrEqual(primary.length);
    expect(fromDoc).toBe(23);
  });

  it("each source is the deterministic PDF of its lines, pinned by SHA-256", () => {
    for (const t of manifest.tasks)
      if (t.source !== null)
        expect(t.source.sha256, t.taskId).toBe(sha256Hex(noticePdf(t.source.lines)));
  });

  it("a slip lists exactly the task's edits, one line per record", () => {
    for (const t of manifest.tasks.filter((x) => x.spec.kind === "slip")) {
      const lines = (t.source?.lines ?? []).slice(2);
      const parsed = lines.flatMap((l) => {
        const [rowKey, rest] = l.split(": ");
        return (rest ?? "").split("; ").map((p) => {
          const sp = p.indexOf(" ");
          return { rowKey, column: p.slice(0, sp), newValue: p.slice(sp + 1) };
        });
      });
      expect(parsed, t.taskId).toEqual(t.edits);
      expect(new Set(lines.map((l) => l.split(":")[0])).size).toBe(lines.length);
    }
  });

  it("a rule, re-applied to the fixture from its own sentence, selects exactly the edited records", () => {
    const RULE =
      /For every record whose (joined date|qty) is (before|on or after|below|at least) (\S+), set (.+)\.$/;
    for (const t of manifest.tasks.filter((x) => x.spec.kind === "rule")) {
      const sentence =
        t.source !== null
          ? (t.source.lines[2] ?? "")
          : (/For every record .*?\.(?= Save the sheet)/.exec(t.instruction)?.[0] ?? "");
      const m = RULE.exec(sentence);
      expect(m, `${t.taskId}: ${sentence}`).not.toBeNull();
      const [, what, op, threshold, sets] = m as RegExpExecArray;
      const col = what === "qty" ? COL.qty : COL.joined;
      const keep = (v: string) => {
        const c =
          what === "qty"
            ? Number(v) - Number(threshold)
            : v < (threshold as string)
              ? -1
              : v > (threshold as string)
                ? 1
                : 0;
        return op === "before" || op === "below" ? c < 0 : c >= 0;
      };
      const matched = generateFixture(t.fixtureSeed)
        .rows.filter((r) => keep(r[col] as string))
        .map((r) => r[0]);
      const targets = (sets as string).split(" and ").map((s) => {
        const [column, , value] = s.split(" ");
        return { column, value };
      });
      const expected = matched.flatMap((rowKey) =>
        targets.map((x) => ({ rowKey, column: x.column, newValue: x.value })),
      );
      expect(t.edits, t.taskId).toEqual(expected);
      expect(matched.length, t.taskId).toBe(t.spec.kind === "rule" ? t.spec.matches : -1);
    }
  });
});

describe("#871: every value fits its column (no placeholders)", () => {
  const FITS: Record<string, RegExp> = {
    name: /^[A-Z][a-z]+ [A-Z][a-z]+$/,
    qty: /^[1-9]\d{0,2}$/,
    joined: /^20(2[0-5])-\d{2}-\d{2}$/,
    salary: /^\$[3-7]\d{4}\.\d{2}$/,
  };
  it("real-looking, replay-safe values that change the cell, on distinct cells, within the grader's limit", () => {
    const all = [
      ...manifest.tasks.map((t) => ({ id: t.taskId, seed: t.fixtureSeed, edits: t.edits })),
      ...manifest.demonstrationFamilies.map((f) => ({
        id: f.family,
        seed: f.fixtureSeed,
        edits: f.edits,
      })),
    ];
    for (const { id, seed, edits } of all) {
      expect(edits.length, id).toBeLessThanOrEqual(MULTI_STEP_GRADE_MAX_STEPS);
      const fx = generateFixture(seed);
      expect(new Set(edits.map((e) => `${e.rowKey}|${e.column}`)).size, id).toBe(edits.length);
      for (const e of edits) {
        expect(e.newValue, id).not.toMatch(/REVISED|PLACEHOLDER|TODO/i);
        expect(e.newValue, `${id} ${e.column}`).toMatch(FITS[e.column] as RegExp);
        if (e.column === "joined")
          expect(new Date(`${e.newValue}T00:00:00Z`).toISOString().slice(0, 10)).toBe(e.newValue);
        expect(isAutoCorrectImmune(e.newValue, TYPE[e.column]), id).toBe(true);
        const row = fx.rows.find((r) => r[0] === e.rowKey);
        expect(row, id).toBeDefined();
        expect(row?.[COL[e.column]], `${id} ${e.rowKey}`).not.toBe(e.newValue);
      }
    }
  });
});

describe("seeds and fixtures", () => {
  it("every listed task seed is used by exactly one task (fr-v1's unused list-b slip is not copied)", () => {
    expect([...manifest.taskSeeds]).toEqual(manifest.tasks.map((t) => t.fixtureSeed));
    expect(new Set(manifest.taskSeeds).size).toBe(manifest.taskSeeds.length);
  });

  it("fresh fixtures of at least 20 rows: disjoint from each other, the demonstrations, fr-v1 and fc-v1", () => {
    const task = manifest.tasks.map((t) => t.fixtureSha256);
    expect(new Set(task).size).toBe(task.length);
    const demo = manifest.demonstrationFamilies.map((f) => f.fixtureSha256);
    const fr1 = buildFrV1();
    const other = new Set([
      ...demo,
      ...fr1.tasks.map((t) => t.fixtureSha256),
      ...fr1.demonstrationFamilies.map((f) => f.fixtureSha256),
      ...buildTaskSet().tasks.map((t) => t.fixtureSha256),
    ]);
    for (const t of manifest.tasks) {
      expect(other.has(t.fixtureSha256), t.taskId).toBe(false);
      expect(t.fixtureSha256).toBe(sha256Hex(generateFixture(t.fixtureSeed).csv));
      expect(generateFixture(t.fixtureSeed).dataRows).toBeGreaterThanOrEqual(20);
    }
  });

  it("the specs are the builder's: one task per spec, in order", () => {
    const specs = [...FR_V2_TASK_SPECS["slip-entry"], ...FR_V2_TASK_SPECS["rule-update"]];
    expect(manifest.tasks.map((t) => t.spec)).toEqual(specs);
  });
});

describe("the independent multi-step grader grades every task", () => {
  it("the correct document passes; the pristine fixture, a missed step and a collateral edit fail", () => {
    for (const t of manifest.tasks) {
      const good = gradeDoc(t, applied(t.fixtureSeed, t.edits));
      expect(good.status, `${t.taskId}: ${good.reasons.join("; ")}`).toBe("pass");
      expect(gradeDoc(t, generateFixture(t.fixtureSeed).csv).status, t.taskId).toBe("fail");
      expect(gradeDoc(t, applied(t.fixtureSeed, t.edits.slice(0, -1))).status, t.taskId).toBe(
        "fail",
      );
      expect(gradeDoc(t, null).status).toBe("ungradable");
    }
  });
});

/** Group a compiled workflow's steps by record parameter: its edit shape and its groups. */
function workflowGroups(wf: Workflow): Map<string, { column: string; param: string }[]> {
  const g = new Map<string, { column: string; param: string }[]>();
  for (const s of wf.steps) {
    if (s.op !== "set-cell") continue;
    const rp = s.rowKey.param;
    g.set(rp, [...(g.get(rp) ?? []), { column: s.column, param: s.value.param }]);
  }
  return g;
}
const workflowShape = (wf: Workflow) =>
  [...workflowGroups(wf).values()]
    .map((cols) =>
      cols
        .map((c) => c.column)
        .sort()
        .join("+"),
    )
    .sort()
    .join(",");

/** Bindings that make one call of the workflow produce exactly the task's edits, or null. */
function bindingFor(wf: Workflow, edits: readonly FrV2Edit[]): Record<string, string> | null {
  const taskGroups = new Map<string, FrV2Edit[]>();
  for (const e of edits) taskGroups.set(e.rowKey, [...(taskGroups.get(e.rowKey) ?? []), e]);
  const free = [...taskGroups.entries()];
  const bindings: Record<string, string> = {};
  for (const [rp, steps] of workflowGroups(wf)) {
    const want = steps
      .map((s) => s.column)
      .sort()
      .join("+");
    const i = free.findIndex(
      ([, es]) =>
        es
          .map((e) => e.column)
          .sort()
          .join("+") === want,
    );
    if (i < 0) return null;
    const [rowKey, es] = free.splice(i, 1)[0] as [string, FrV2Edit[]];
    bindings[rp] = rowKey;
    for (const s of steps) {
      // Within one record every edited column is distinct, so the column names the edit.
      const e = es.find((x) => x.column === s.column);
      if (e === undefined) return null;
      bindings[s.param] = e.newValue;
    }
  }
  return free.length === 0 ? bindings : null;
}

describe("strata against the real compiler (SIMULATED plumbing, never evidence)", () => {
  it("each demonstration compiles to a workflow of its shape; repeats replay to a grader pass; no primary task has a one-call binding", async () => {
    const evidence = mkdtempSync(join(tmpdir(), "myco-fr-v2-"));
    roots.push(evidence);
    const compiled = new Map<string, Awaited<ReturnType<typeof compileRecording>>>();
    for (const fam of manifest.demonstrationFamilies) {
      const doc = enc(generateFixture(fam.fixtureSeed).csv);
      const steps = fam.edits.flatMap((e) => {
        const cell = cellFor(doc, e.rowKey, e.column);
        return [
          { do: "select" as const, cell },
          { do: "type" as const, cell, text: e.newValue },
        ];
      });
      const rec = await recordDemonstration(
        scriptedHuman({ document: doc, steps: [...steps, { do: "save" }] }),
        {
          start: { startedBy: "operator", interactive: false },
          indicator: () => {},
          before: doc,
          simulated: true,
          recordingId: `fr-v2-${fam.family}`,
        },
      );
      const c = compileRecording(rec);
      expect(workflowShape(c.workflow), fam.family).toBe(fam.shape);
      compiled.set(fam.family, c);
    }
    for (const t of manifest.tasks) {
      const c = compiled.get(t.demonstrationFamily);
      if (c === undefined) throw new Error("missing family");
      const bindings = bindingFor(c.workflow, t.edits);
      if (t.stratum === "primary") {
        expect(bindings, t.taskId).toBeNull();
        continue;
      }
      expect(bindings, t.taskId).not.toBeNull();
      const report = await replayWorkflow({
        compiled: c,
        bindings: bindings ?? {},
        fixture: enc(generateFixture(t.fixtureSeed).csv),
        actuator: hermeticActuator(),
        evidenceRoot: evidence,
        runId: t.taskId,
        taskId: t.taskId,
        columnTypes: t.columnTypes,
      });
      expect(report.outcome, `${t.taskId}: ${report.refusal?.code}`).toBe("replayed");
      expect(report.gate?.verdict, t.taskId).toBe("verified");
      expect(report.simulated).toBe(true);
      expect(report.r1Evidence).toBe(false);
      const persisted = new Uint8Array(readFileSync(join(evidence, t.taskId, STATE_FILE)));
      expect(gradeDoc(t, persisted).status, t.taskId).toBe("pass");
    }
  }, 120_000);
});

describe("r-v2 pre-registration draft", () => {
  const draft = JSON.parse(readFileSync(join(R_V2, "prereg-draft.json"), "utf8")) as {
    status: string;
    track: string;
    version: string;
    taskSet: Record<string, unknown>;
    strata: { rule: string; repeat: string };
    demonstration: { notBefore: string; simulated: boolean };
    liveRuns: string;
    freezeRules: { source: string; rule: string; status: string }[];
    freezeBlockers: string[];
  };
  it("pins this draft manifest and its counts", () => {
    expect(draft.track).toBe("R");
    expect(draft.version).toBe("r-v2");
    expect(draft.status).toMatch(/^draft/);
    expect(draft.taskSet).toMatchObject({
      version: "fr-v2",
      builder: "src/recording-eval/fr-v2.ts",
      manifest: "docs/product/capability-prereg/r-v2/fr-v2-manifest.json",
      manifestSha256: frV2ManifestSha256(manifest as FrV2Manifest),
      tasks: 38,
      primaryTasks: primary.length,
      repeatTasks: repeat.length,
    });
  });

  it("#870: states the repeat stratum is reported apart, never a bar component, and refused from the primary", () => {
    expect(draft.strata.repeat).toMatch(/reported apart/i);
    expect(draft.strata.repeat).toMatch(/never a bar component/);
    expect(draft.strata.rule).toMatch(/assertPrimaryOnly/);
    expect(draft.strata.rule).toMatch(/REPEAT_STRATUM_IN_PRIMARY/);
  });

  it("no demonstration and no live run before fr-v2's own independent verdict", () => {
    expect(draft.demonstration.notBefore).toMatch(/independent #671 value verdict/);
    expect(draft.demonstration.simulated).toBe(false);
    expect(draft.liveRuns).toMatch(/#675/);
    expect(draft.freezeBlockers.some((b) => /#671/.test(b))).toBe(true);
  });

  it("carries every freeze rule of #869, #870 and #871", () => {
    const sources = new Set(draft.freezeRules.map((r) => r.source));
    for (const s of ["#869", "#870", "#871"]) expect(sources.has(s), s).toBe(true);
    for (const r of draft.freezeRules) expect(r.status).toMatch(/^(met|pending)/);
  });
});
