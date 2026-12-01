/**
 * Track V control properties (#862): every control has a named test, every control is disabled
 * in turn by a source mutant, and every mutant is killed by its named test, promptly (by an
 * assertion within seconds, never by a hang). The kill switch and every limit are mandatory.
 *
 * $0: mock transport and the mock desktop; no VM, no model, no network.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LIMIT_CEILINGS } from "../../src/orchestrate/limits.ts";
import { Orchestrator } from "../../src/orchestrate/orchestrator.ts";
import {
  frozenV1Limits,
  MUTANTS,
  RULED_CEILINGS,
  SCENARIOS,
  type ScenarioId,
  TIGHTENED_FROM,
} from "./control-table.ts";
import { loadCopy, occurrences, originalSource } from "./mutant-loader.ts";

const ROOT = join(import.meta.dirname, "..", "..");
/** A mutant must be killed within this long (scenario deadlines are 2-4 s; a hang would exceed). */
const PROMPT_KILL_MS = 6_000;
const TEST_TIMEOUT_MS = 20_000;

const scenarioIds = Object.keys(SCENARIOS) as ScenarioId[];

describe("control properties: every named test passes against the real orchestrator", () => {
  for (const id of scenarioIds) {
    const scenario = SCENARIOS[id];
    it(scenario.name, () => scenario.run(Orchestrator), TEST_TIMEOUT_MS);
  }
});

describe("mutation table: each control disabled in turn, each mutant killed by its named test", () => {
  it("the table is well formed: unique ids, each mutation's text occurs exactly once, every scenario kills a mutant", () => {
    expect(new Set(MUTANTS.map((m) => m.id)).size).toBe(MUTANTS.length);
    expect(new Set(MUTANTS.map((m) => `${m.mutation.file}\u0000${m.mutation.find}`)).size).toBe(
      MUTANTS.length,
    );
    for (const m of MUTANTS)
      expect(occurrences(originalSource(m.mutation.file), m.mutation.find), m.id).toBe(1);
    expect(new Set(MUTANTS.map((m) => m.killedBy))).toEqual(new Set(scenarioIds));
  });

  it("every control #862 names has at least one mutant", () => {
    const named = [
      "total tokens",
      "per-worker tokens",
      "cost",
      "wall time",
      "depth",
      "concurrency (max desktops)",
      "spawn cap per planner",
      "total spawn cap",
      "kill latch",
      "null-cost refusal",
      "halt on a ledger-write failure",
      "kill file",
      "kill file never inert",
      "kill file on a live run",
      "kill file not the ledger",
      "halt before launch",
      "limits mandatory",
      ...[
        "maxTotalTokens",
        "maxTokensPerWorker",
        "maxEstimatedCostMicroUsd",
        "estimateMicroUsdPerMInputTokens",
        "estimateMicroUsdPerMOutputTokens",
        "maxWallMs",
        "maxDepth",
        "maxConcurrentDesktops",
        "maxSpawnsPerPlanner",
        "maxTotalSpawns",
      ].flatMap((field) => [
        `limit ceiling (${field})`,
        `ruled ceiling value (${field} -1)`,
        `ruled ceiling value (${field} +1)`,
      ]),
      ...Object.entries(TIGHTENED_FROM).map(
        ([field, old]) => `ruled ceiling value (${field} back to ${old})`,
      ),
    ];
    for (const control of named)
      expect(
        MUTANTS.some((m) => m.control.startsWith(control)),
        control,
      ).toBe(true);
  });

  it(
    "loader control: an unmutated copy loaded the same way passes every scenario (so a kill is the mutation's doing)",
    async () => {
      const copy = await loadCopy();
      try {
        for (const id of scenarioIds) await SCENARIOS[id].run(copy.Orchestrator);
      } finally {
        copy.cleanup();
      }
    },
    TEST_TIMEOUT_MS * 2,
  );

  for (const m of MUTANTS) {
    const scenario = SCENARIOS[m.killedBy];
    it(
      `${m.id} ${m.control}: disabled → "${scenario.name}" fails promptly`,
      async () => {
        const copy = await loadCopy(m.mutation);
        try {
          const start = Date.now();
          let failure: unknown;
          try {
            await scenario.run(copy.Orchestrator);
          } catch (error) {
            failure = error;
          }
          const elapsed = Date.now() - start;
          expect(failure, `${m.id} survived`).toBeInstanceOf(Error);
          // Killed by an assertion or a deadline, never by a broken copy.
          expect((failure as Error).name, String(failure)).not.toMatch(
            /^(ReferenceError|SyntaxError|TypeError)$/,
          );
          expect(elapsed, `${m.id} killed only after ${elapsed} ms`).toBeLessThan(PROMPT_KILL_MS);
        } finally {
          copy.cleanup();
        }
      },
      TEST_TIMEOUT_MS,
    );
  }
});

describe("no flag, provenance or environment variable makes a control optional", () => {
  it("src/orchestrate reads no environment variable and no argv", () => {
    const dir = join(ROOT, "src", "orchestrate");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(join(dir, file), "utf8");
      expect(text, file).not.toMatch(/process\.env|process\.argv|Deno\.env|import\.meta\.env/);
    }
  });

  it("OrchestratorConfig declares killSwitchFile and limits as required fields", () => {
    const text = readFileSync(join(ROOT, "src", "orchestrate", "orchestrator.ts"), "utf8");
    const config = text.slice(text.indexOf("export interface OrchestratorConfig"));
    const body = config.slice(0, config.indexOf("\n}\n"));
    expect(body).toMatch(/\n {2}readonly killSwitchFile: string;/);
    expect(body).toMatch(/\n {2}readonly limits: unknown;/);
    expect(body).not.toMatch(/killSwitchFile\?/);
  });
});

describe("docs state each control and its test", () => {
  it("docs/orchestrate/recursive-orchestration.md lists every mutant id, its control and its killing test", () => {
    const doc = readFileSync(
      join(ROOT, "docs", "orchestrate", "recursive-orchestration.md"),
      "utf8",
    );
    for (const m of MUTANTS) {
      const line = doc.split("\n").find((l) => l.startsWith(`| ${m.id} |`));
      expect(line, m.id).toBeDefined();
      expect(line).toContain(m.control);
      expect(line).toContain(SCENARIOS[m.killedBy].name);
    }
  });

  it("docs/orchestrate/recursive-orchestration.md states every ceiling exactly as LIMIT_CEILINGS holds it, with its v-v1 multiple", () => {
    const doc = readFileSync(
      join(ROOT, "docs", "orchestrate", "recursive-orchestration.md"),
      "utf8",
    );
    const row = /^\| `(\w+)` \| ([\d ]+?)(?: \([^)]*\))? \| ([\d ]+) \| (\d+)x \|$/;
    const rows = doc
      .split("\n")
      .map((line) => row.exec(line))
      .filter((m): m is RegExpExecArray => m !== null);
    const num = (text: string | undefined) => Number(String(text).replaceAll(" ", ""));
    const v1 = frozenV1Limits();
    expect(rows.map((m) => m[1]).sort()).toEqual(Object.keys(LIMIT_CEILINGS).sort());
    for (const [, field, ceiling, v1Value, multiple] of rows) {
      const key = field as keyof typeof LIMIT_CEILINGS;
      expect(num(ceiling), `${field} ceiling`).toBe(LIMIT_CEILINGS[key]);
      expect(num(ceiling), `${field} ruled`).toBe(RULED_CEILINGS[key]);
      expect(num(v1Value), `${field} v-v1`).toBe(v1[key]);
      expect(num(multiple), `${field} multiple`).toBe(LIMIT_CEILINGS[key] / (v1[key] as number));
    }
  });

  it("no ceiling is still marked as proposed or pending the lead in the doc or limits.ts", () => {
    for (const rel of [
      ["docs", "orchestrate", "recursive-orchestration.md"],
      ["src", "orchestrate", "limits.ts"],
    ]) {
      const text = readFileSync(join(ROOT, ...rel), "utf8");
      expect(text, rel.join("/")).not.toMatch(/PROPOSED|pending the lead's confirmation/);
    }
  });
});
