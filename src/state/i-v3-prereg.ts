/**
 * Capability track I, pre-registration version 3 (GitHub #942, phase 2): the OSWorld Calc
 * and Writer subsets by pin, with `state_text` as the fifth `myco-state` tool, to lift i-v2's
 * weak power (0.56 at n 46, Calc only).
 *
 * The lead's #875 B1 ruling (comment 7259678317) kept i-v2 Calc-only because the
 * `myco-state` backend could not act on Writer, and filed "a Writer UNO backend plus
 * `state_text` as a fifth tool" as its own, separately pre-registered i-v3, alongside WAA.
 * i-v3 is that pre-registration. i-v2 is not changed by it.
 *
 * The pre-registration is `docs/product/capability-prereg/i-v3/prereg.json`. Its hash is
 * the same canonical-JSON SHA-256 as i-v1's (`preregHash` in ./prereg.ts), recorded beside
 * it in `prereg.sha256`.
 *
 * `iV3PreregProblems` checks the draft against the spec's track I bar, the rulings it applies
 * (the headless Claude Code shim and the $0-API rule; `claude-opus-5-5` and the fc-v1 R1
 * pilot's step cap and timeout; the read-only UNO pipe; tasks by pin, nothing vendored; the
 * fifth tool), the pinned task ids, the exact tool lists, the recomputed power, the
 * S/T/C rule for simulated rows, and the frozen analysis files.
 * `iV3ToolListParityProblems` is the pack-side tool-list check; the launch-side parity test
 * is `iV3ShimParityProblems` (./i-v3-shim.ts).
 *
 * Reads only committed repo files and node builtins. It imports nothing from the gate, the
 * grader (src/benchmark/grade/), `groundTruth` or the fixture generator (capability spec
 * §1.2 rule 4; test/state/state-independence.test.ts).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CAPABILITY_COST_BASIS } from "./arms.ts";
import { mcnemarOneSidedP } from "./i-analysis.ts";
import {
  I_V3_ARM_TOOLS,
  I_V3_C1_TOOLS,
  I_V3_HARNESS,
  I_V3_SHIM_SERVER,
  I_V3_STATE_TOOLSET,
  iV3ExactToolListProblems,
} from "./i-v3-shim.ts";
import { markdownSection, preregHash } from "./prereg.ts";
import { STATE_TOOLSETS } from "./text-api.ts";

export const I_V3_PREREG_DIR = "docs/product/capability-prereg/i-v3";
export const I_V3_PREREG_JSON = `${I_V3_PREREG_DIR}/prereg.json`;
export const I_V3_PREREG_HASH_FILE = `${I_V3_PREREG_DIR}/prereg.sha256`;
/** fc-v1, the Myco-authored task set: its ids are refused by the checker and the analysis. */
export const FC_V1_TASKS_FILE = "benchmark/false-completion/fc-v1/tasks.jsonl";

export const I_V3_CAPABILITY_ARM = "C1+I" as const;
export const I_V3_BASELINE_ARM = "C1" as const;
export const I_V3_ARMS = [I_V3_BASELINE_ARM, I_V3_CAPABILITY_ARM] as const;
export type IV3Arm = (typeof I_V3_ARMS)[number];

/** The lead rulings of 2026-11-29 11:5xZ (#856 comment 7255383482). */
export const I_V3_RULINGS_URL =
  "https://github.com/kodingcills/Myco/issues/856#issuecomment-7255383482";
/** The rulings of 2026-11-29 17:2xZ (#875 comment 7259678317): B1 files i-v3, B2 the budget. */
export const I_V3_RULINGS_AMENDED_URL =
  "https://github.com/kodingcills/Myco/pull/875#issuecomment-7259678317";
/** Each resolved ruling and the comment it must cite. */
export const I_V3_RULING_SOURCES = {
  harness: "7255383482",
  "model-and-budget": "7255383482",
  "sample-size": "7255383482",
  "myco-state-reach": "7255383482",
  assets: "7255383482",
  "writer-and-state-text": "7259678317",
  "step-cap-and-timeout": "7259678317",
} as const;
export const I_V3_RULING_IDS = Object.keys(I_V3_RULING_SOURCES) as readonly string[];

/** One model, the fc-v1 R1 pilot's step cap and timeout (ruling B2), cited at main. */
export const I_V3_MODEL_ID = "claude-opus-5-5";
export const I_V3_STEP_BUDGET = 30;
export const I_V3_WALL_CLOCK_BUDGET_S = 1800;
export const I_V3_BUDGET_FILE = "benchmark/pilot/r1/config.json";
export const I_V3_BUDGET_MAIN_SHA = "0b9ebd0f6421b76ca588bb3d5650c5b6896e414e";

/** The OSWorld pin, and each domain's ids pinned by hash (checked against upstream). */
export const I_V3_OSWORLD_PIN = "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f";
export const I_V3_DOMAINS = {
  libreoffice_calc: {
    tasks: 47,
    infeasible: ["2bd59342-0664-4ccb-ba87-79379096cc08"],
    taskIdsSha256: "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79",
  },
  libreoffice_writer: {
    tasks: 23,
    infeasible: ["bb8ccc78-479f-4a2f-a71e-d565e439436b"],
    taskIdsSha256: "b4d6836b5499585bc32c81ad76fd6d366f1b0d9c1c3417d5591c059e9a7de5b1",
  },
} as const;
export type IV3Domain = keyof typeof I_V3_DOMAINS;
export const I_V3_TASKS = 70;
export const I_V3_FEASIBLE = 68;
/** SHA-256 of all 70 task ids (`taskIdsSha256`), pinned here, not only in the JSON. */
export const I_V3_TASK_IDS_SHA256 =
  "5eaab695e771693f32153c6158995d90a7100b66e01af5084126faaaf1571160";

/** The uniform effect sizes the power statement reports (p10 / p01), as in the spec. */
export const I_V3_POWER_SCENARIOS = [
  { p10: 0.2, p01: 0.05 },
  { p10: 0.15, p01: 0.05 },
] as const;
/**
 * The per-domain scenarios the power statement also reports, because the capability is not
 * the same tool on both domains (the four sheet reads on Calc, `state_text` on Writer): a
 * gain on Calc only, Writer null (equal discordance both ways).
 */
export const I_V3_DOMAIN_POWER_SCENARIOS = [
  {
    id: "calc-gain-writer-null",
    groups: [
      { domain: "libreoffice_calc", n: 46, p10: 0.2, p01: 0.05 },
      { domain: "libreoffice_writer", n: 22, p10: 0.05, p01: 0.05 },
    ],
  },
] as const;

/**
 * The S/T/C ruling (lead, 11:3xZ; the banners atop #860, #861 and #863) and #936: a row
 * counts only with this positive provenance and `simulated` exactly false, in a pack that
 * itself declares `simulated: false`. Anything else is a labelled diagnostic, never counted.
 */
export const I_V3_ROW_PROVENANCE = "live-trial" as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const positiveNumber = (n: unknown): boolean =>
  typeof n === "number" && Number.isFinite(n) && n > 0;
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export interface IV3HarnessPins {
  readonly repo: string;
  readonly commit: string;
  /** Upstream harness file -> SHA-256 every arm's run must carry. */
  readonly files: Readonly<Record<string, string>>;
  /** The shim bridge both arms run (one harness); never in `files`. */
  readonly runnerFile: string;
  /** The bridge's SHA-256, the same for both arms; "PENDING" until it exists. */
  readonly runnerSha256: string;
  /** The fleet image digest (`sha256:<hex>`); "PENDING" until built. */
  readonly imageDigest: string;
}

export interface IV3DomainSet {
  readonly taskIds: readonly string[];
  readonly taskIdsSha256: string;
  readonly infeasible: readonly string[];
  readonly tasks: number;
  readonly feasible: number;
  /** The `myco-state` tools that can act on this domain's documents. */
  readonly actingTools: readonly string[];
}

export interface IV3RulingRecord {
  readonly id: string;
  readonly status: string;
  readonly ruling: string;
  readonly applied: string;
}

export interface IV3Prereg {
  readonly schema: "myco.capability.prereg/1";
  readonly track: "I";
  readonly version: 3;
  readonly status: "draft" | "frozen";
  readonly issue: string;
  readonly spec: {
    readonly path: string;
    readonly section: string;
    readonly sectionSha256: string;
  };
  readonly leadRulingPending: readonly string[];
  readonly leadRulings: {
    readonly source: string;
    readonly amendedBy: string;
    readonly resolved: readonly IV3RulingRecord[];
  };
  readonly harness: {
    readonly id: string;
    readonly runtime: string;
    readonly apiBilled: false;
    readonly shim: string;
    readonly parityTest: string;
    readonly apiRule: string;
  };
  readonly pacing: {
    readonly source: string;
    readonly concurrency: number;
    readonly interTrialDelayS: number;
    readonly rule: string;
  };
  readonly secondaryReported: readonly string[];
  readonly arms: {
    readonly primary: { readonly capability: "C1+I"; readonly baseline: "C1" };
    readonly secondary: {
      readonly capability: string;
      readonly baseline: string;
      readonly partOfBar: false;
      readonly status: string;
    };
  };
  readonly tools: {
    readonly server: string;
    readonly shimServer: string;
    readonly stateToolset: string;
    readonly c1: readonly string[];
    readonly capabilityAdds: readonly string[];
  };
  readonly stateReach: {
    readonly transport: string;
    readonly openedBy: string;
    readonly readOnly: true;
    readonly readers: readonly string[];
    readonly fallback: string;
  };
  readonly assets: { readonly rule: string; readonly vendored: readonly string[] };
  readonly taskSet: {
    readonly version: "osworld-office-v1";
    readonly domains: Readonly<Record<IV3Domain, IV3DomainSet>>;
    readonly source: { readonly pr: number; readonly commit: string; readonly tasksSha256: string };
    readonly upstream: { readonly repo: string; readonly commit: string };
    readonly taskIds: readonly string[];
    readonly taskIdsSha256: string;
    readonly infeasible: readonly string[];
    readonly tasks: number;
    readonly feasible: number;
    readonly k: 1;
    readonly phase2: readonly {
      readonly id: string;
      readonly status: string;
      readonly rule: string;
    }[];
  };
  readonly groundTruth: {
    readonly grader: string;
    readonly graderVersion: string;
    readonly passScore: 1;
    readonly harness: IV3HarnessPins;
  };
  readonly seeds: { readonly assignment: string; readonly bootstrap: string };
  readonly stepBudget: number;
  readonly retryBudget: 0;
  readonly wallClockBudgetS: number;
  readonly scoredAttemptsPerTrial: 1;
  readonly modelId: string;
  readonly costBasis: string;
  readonly gate: "absent-in-both-arms";
  readonly primaryMetric: string;
  readonly bar: readonly {
    readonly id: number;
    readonly test: string;
    readonly alpha: number;
    readonly minDiscordant?: number;
    readonly resamples?: number;
    readonly threshold?: number;
    readonly requires: readonly number[];
  }[];
  readonly power: {
    readonly n: number;
    readonly rows: readonly {
      readonly p10: number;
      readonly p01: number;
      readonly power: number;
    }[];
    readonly domainRows: readonly {
      readonly id: string;
      readonly groups: readonly {
        readonly domain: string;
        readonly n: number;
        readonly p10: number;
        readonly p01: number;
      }[];
      readonly power: number;
    }[];
    readonly statement: string;
  };
  readonly simulatedRows: {
    readonly ruling: string;
    readonly provenance: string;
    readonly rule: string;
  };
  readonly guardrails: readonly { readonly id: string; readonly rule: string }[];
  readonly verdictIntegrity: readonly {
    readonly id: string;
    readonly rule: string;
    readonly tests: readonly string[];
  }[];
  readonly analysis: {
    readonly script: string;
    readonly function: string;
    readonly files: Readonly<Record<string, string>>;
  };
}

/** SHA-256 of the sorted task ids, each followed by one newline (`sort | sha256sum`). */
export function taskIdsSha256(ids: readonly string[]): string {
  return sha256(
    [...ids]
      .sort()
      .map((id) => `${id}\n`)
      .join(""),
  );
}

/** The fc-v1 task ids, from the committed tasks.jsonl. */
export function readFcV1TaskIds(repoRoot: string): string[] {
  return readFileSync(join(repoRoot, FC_V1_TASKS_FILE), "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => (JSON.parse(l) as { taskId: string }).taskId);
}

export interface PowerGroup {
  readonly n: number;
  readonly p10: number;
  readonly p01: number;
}

/**
 * Power of the bar-1 test (capability spec §1.5): the exact one-sided McNemar at `alpha`,
 * shown only with at least `minDiscordant` discordant tasks. Tasks are independent; in each
 * group, a task is C1+I-only verified with probability `p10` and C1-only with `p01`. The
 * joint distribution of (favouring, against) over all tasks is built exactly, task by task,
 * and power is the probability of the pairs where the bar is shown. With one group this is
 * the spec's own computation (it reproduces every row of the §1.5 table).
 */
export function mcnemarExactPower(
  groups: readonly PowerGroup[],
  alpha = 0.05,
  minDiscordant = 5,
): number {
  const total = groups.reduce((s, g) => s + g.n, 0);
  for (const g of groups)
    if (!Number.isInteger(g.n) || g.n < 0 || g.p10 < 0 || g.p01 < 0 || g.p10 + g.p01 > 1)
      throw new Error("each group needs an integer n >= 0 and p10 + p01 <= 1");
  // dist[f][a]: probability of f tasks favouring C1+I and a favouring C1 so far.
  let dist: number[][] = [[1]];
  let seen = 0;
  for (const g of groups)
    for (let t = 0; t < g.n; t++) {
      const next: number[][] = Array.from({ length: seen + 2 }, () =>
        new Array<number>(seen + 2).fill(0),
      );
      const tie = 1 - g.p10 - g.p01;
      for (let f = 0; f <= seen; f++)
        for (let a = 0; a + f <= seen; a++) {
          const p = dist[f]?.[a] ?? 0;
          if (p === 0) continue;
          (next[f] as number[])[a] = ((next[f] as number[])[a] ?? 0) + p * tie;
          (next[f + 1] as number[])[a] = ((next[f + 1] as number[])[a] ?? 0) + p * g.p10;
          (next[f] as number[])[a + 1] = ((next[f] as number[])[a + 1] ?? 0) + p * g.p01;
        }
      dist = next;
      seen += 1;
    }
  let power = 0;
  for (let f = 0; f <= total; f++)
    for (let a = 0; a + f <= total; a++) {
      const p = dist[f]?.[a] ?? 0;
      if (p > 0 && f + a >= minDiscordant && mcnemarOneSidedP(f, a) <= alpha) power += p;
    }
  return power;
}

/** Rounded to two decimals, as the spec's table states power. */
export const power2 = (x: number): number => Math.round(x * 100) / 100;

/**
 * The pack-side tool-list check: C1's list is exactly screenshot + computer-use, C1+I's
 * exactly those plus the five `myco-state` tools. Any other tool, in either arm, is refused
 * by name. Empty means parity holds.
 */
export function iV3ToolListParityProblems(baseline: unknown, capability: unknown): string[] {
  return [
    ...iV3ExactToolListProblems("C1", baseline, I_V3_C1_TOOLS),
    ...iV3ExactToolListProblems("C1+I", capability, I_V3_ARM_TOOLS["C1+I"]),
  ];
}

const sameList = (a: unknown, b: readonly string[]): boolean =>
  Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/** The tools that can act on each domain's documents (the rest refuse there with a code). */
export const I_V3_ACTING_TOOLS: Readonly<Record<IV3Domain, readonly string[]>> = {
  libreoffice_calc: [
    "state_list_sheets",
    "state_read_range",
    "state_document_status",
    "state_ui_tree",
  ],
  libreoffice_writer: ["state_text"],
};

/**
 * Every problem with the i-v3 draft, named. Empty means it is internally consistent, the
 * rulings are applied and its frozen hashes hold. Reads `repoRoot` for the spec, fc-v1's ids
 * and the analysis files.
 */
export function iV3PreregProblems(p: IV3Prereg, repoRoot: string): string[] {
  const out: string[] = [];
  const read = (rel: string): Buffer | null => {
    try {
      return readFileSync(join(repoRoot, rel));
    } catch {
      out.push(`${rel} is missing`);
      return null;
    }
  };
  if (p.schema !== "myco.capability.prereg/1") out.push("schema is not myco.capability.prereg/1");
  if (p.track !== "I" || p.version !== 3) out.push("track must be I, version 3");
  if (p.status !== "draft" && p.status !== "frozen") out.push("status must be draft or frozen");
  if (p.issue !== "#942") out.push("issue must be #942");
  const spec = read(p.spec?.path ?? "");
  if (spec) {
    try {
      if (sha256(markdownSection(spec.toString("utf8"), p.spec.section)) !== p.spec.sectionSha256)
        out.push(`the spec's "${p.spec.section}" section changed since the draft`);
    } catch (e) {
      out.push((e as Error).message);
    }
  }

  // The rulings applied, each citing its comment; none pending.
  if (!Array.isArray(p.leadRulingPending) || p.leadRulingPending.length !== 0)
    out.push("leadRulingPending must be an empty list: every ruling is resolved");
  const lr = p.leadRulings;
  const resolved: readonly IV3RulingRecord[] = Array.isArray(lr?.resolved) ? lr.resolved : [];
  if (lr?.source !== I_V3_RULINGS_URL) out.push(`leadRulings.source must be ${I_V3_RULINGS_URL}`);
  if (lr?.amendedBy !== I_V3_RULINGS_AMENDED_URL)
    out.push(`leadRulings.amendedBy must be ${I_V3_RULINGS_AMENDED_URL}`);
  if (
    !sameList(
      resolved.map((r) => r?.id),
      I_V3_RULING_IDS,
    )
  )
    out.push(`leadRulings.resolved must be exactly ${I_V3_RULING_IDS.join(", ")}`);
  for (const r of resolved) {
    const cite: string | undefined = I_V3_RULING_SOURCES[r?.id as keyof typeof I_V3_RULING_SOURCES];
    if (r?.status !== "RESOLVED") out.push(`ruling ${String(r?.id)} must be RESOLVED`);
    if (cite === undefined || !(r?.ruling ?? "").includes(`comment ${cite}`))
      out.push(`ruling ${String(r?.id)} must cite the comment that ruled it (${cite ?? "none"})`);
    if (typeof r?.applied !== "string" || r.applied.trim().length === 0)
      out.push(`ruling ${String(r?.id)} must say how it applies`);
  }
  // Ruling B2: the step cap and timeout are the fc-v1 R1 pilot's on main, never #741's
  // public R1 budget (still PENDING). The detector is the only place that wording appears.
  if (/#741 R1|#741's branch at a0bb77a9/.test(JSON.stringify(resolved)))
    out.push(
      "a ruling claims #741 provenance for the step cap or timeout: they are the fc-v1 R1 pilot's on main (ruling B2)",
    );
  const budgetRuling = resolved.find((r) => r?.id === "step-cap-and-timeout");
  if (
    !budgetRuling?.applied?.includes(I_V3_BUDGET_FILE) ||
    !budgetRuling.applied.includes(I_V3_BUDGET_MAIN_SHA)
  )
    out.push(
      `ruling step-cap-and-timeout must cite ${I_V3_BUDGET_FILE} at main ${I_V3_BUDGET_MAIN_SHA}`,
    );
  const writer = resolved.find((r) => r?.id === "writer-and-state-text");
  if (
    !/Writer UNO backend plus state_text as a fifth tool/.test(writer?.ruling ?? "") ||
    !/i-v3/.test(writer?.ruling ?? "") ||
    !/i-v2 is unchanged/.test(writer?.applied ?? "")
  )
    out.push(
      "ruling writer-and-state-text must record the B1 ruling (a Writer UNO backend plus state_text as a fifth tool, as i-v3) and that i-v2 is unchanged",
    );

  // Ruling 1 (amended for i-v3 by B1): the shim, one harness, $0 API, five tools.
  const hx = p.harness;
  if (
    hx?.id !== I_V3_HARNESS ||
    hx.apiBilled !== false ||
    hx.shim !== "src/state/i-v3-shim.ts" ||
    !/iV3ShimParityProblems/.test(hx.parityTest ?? "") ||
    /AnthropicAgent|run_multienv_claude/.test(JSON.stringify(hx))
  )
    out.push(
      `the harness must be ${I_V3_HARNESS} (headless Claude Code, not API-billed, never AnthropicAgent) with the i-v3 shim parity test`,
    );
  if (
    !/^headless Claude Code on the Ultra subscription/.test(hx?.runtime ?? "") ||
    /API/.test(hx?.runtime ?? "")
  )
    out.push("harness.runtime must be headless Claude Code on the Ultra subscription, no API");
  if (
    !/\$0 API/.test(hx?.apiRule ?? "") ||
    !/capped cost estimate/.test(hx?.apiRule ?? "") ||
    !/Tiffany's decision/.test(hx?.apiRule ?? "")
  )
    out.push(
      "harness.apiRule must record the $0-API rule: a capped cost estimate and no API run without Tiffany's decision",
    );
  if (/mm_agents\/anthropic|run_multienv_claude/.test(JSON.stringify(p.groundTruth ?? {})))
    out.push("the grade pins name OSWorld's API-billing agent or runner (ruling 1)");
  if (p.arms?.primary?.capability !== "C1+I" || p.arms.primary.baseline !== "C1")
    out.push("the primary arms must be C1+I vs C1");
  if (p.arms?.secondary?.partOfBar !== false || p.arms.secondary.status !== "deferred")
    out.push("the secondary arms are deferred and never part of the bar");
  const t = p.tools;
  if (t?.server !== "myco-state" || t.shimServer !== I_V3_SHIM_SERVER)
    out.push(`the tools are served by ${I_V3_SHIM_SERVER} and myco-state`);
  if (t?.stateToolset !== I_V3_STATE_TOOLSET)
    out.push(`the myco-state toolset must be ${I_V3_STATE_TOOLSET}`);
  if (!sameList(t?.c1, I_V3_C1_TOOLS))
    out.push(`C1 must be exactly ${I_V3_C1_TOOLS.join(", ")} (ruling 1)`);
  if (!sameList(t?.capabilityAdds, STATE_TOOLSETS[I_V3_STATE_TOOLSET]))
    out.push(
      `C1+I must add exactly the five myco-state tools: ${STATE_TOOLSETS[I_V3_STATE_TOOLSET].join(", ")}`,
    );

  // Ruling 4: the read-only UNO accept pipe the host harness opens; both readers on it.
  const sr = p.stateReach;
  if (
    sr?.transport !== "uno-accept-pipe" ||
    sr.openedBy !== "host-harness" ||
    sr.readOnly !== true ||
    !sameList(sr.readers, ["scripts/linux/calc_state.py", "scripts/linux/writer_state.py"]) ||
    !/fallback only/i.test(sr.fallback ?? "")
  )
    out.push(
      "myco-state reaches soffice (Calc and Writer readers) by a read-only UNO accept pipe the host harness opens",
    );
  const vi = (p.verdictIntegrity ?? []).find((x) => x?.id === "uno-pipe-grader-isolation");
  const viTests: readonly string[] = Array.isArray(vi?.tests) ? vi.tests : [];
  for (const test of ["test/state/i-v3-shim.test.ts", "test/linux/writer-state-e2e.test.ts"])
    if (!viTests.includes(test))
      out.push(`verdict-integrity row uno-pipe-grader-isolation must name its test ${test}`);
  for (const test of viTests) read(test);

  // Ruling 5: tasks by pin, nothing vendored until #682 rules.
  if (
    !Array.isArray(p.assets?.vendored) ||
    p.assets.vendored.length !== 0 ||
    !/#682/.test(p.assets?.rule ?? "")
  )
    out.push("assets: tasks are referenced by pin and nothing is vendored until #682 rules");

  // Ruling 3 and B1: Calc and Writer at the OSWorld pin; WAA phase 2.
  const ts = p.taskSet;
  const ids: readonly string[] = Array.isArray(ts?.taskIds) ? ts.taskIds : [];
  if (ts?.version !== "osworld-office-v1") out.push("the task set must be osworld-office-v1");
  const domains = ts?.domains ?? ({} as IV3Prereg["taskSet"]["domains"]);
  const domainNames = Object.keys(I_V3_DOMAINS) as IV3Domain[];
  if (Object.keys(domains).join() !== domainNames.join())
    out.push(`the task set must be exactly ${domainNames.join(", ")}, in that order`);
  const concat: string[] = [];
  const allInfeasible: string[] = [];
  for (const name of domainNames) {
    const d = domains[name];
    const want = I_V3_DOMAINS[name];
    const dIds: readonly string[] = Array.isArray(d?.taskIds) ? d.taskIds : [];
    concat.push(...dIds);
    allInfeasible.push(...(Array.isArray(d?.infeasible) ? d.infeasible : []));
    if (
      dIds.length !== want.tasks ||
      new Set(dIds).size !== dIds.length ||
      taskIdsSha256(dIds) !== want.taskIdsSha256 ||
      d?.taskIdsSha256 !== want.taskIdsSha256 ||
      d.tasks !== want.tasks ||
      d.feasible !== want.tasks - want.infeasible.length ||
      !sameList(d.infeasible, want.infeasible)
    )
      out.push(
        `${name} must be its ${want.tasks} pinned ids, ${want.infeasible.length} infeasible`,
      );
    if (!sameList(d?.actingTools, I_V3_ACTING_TOOLS[name]))
      out.push(`${name}.actingTools must be ${I_V3_ACTING_TOOLS[name].join(", ")}`);
  }
  if (!sameList(ids, concat)) out.push("taskIds must be the domains' ids, in order");
  if (taskIdsSha256(ids) !== I_V3_TASK_IDS_SHA256)
    out.push(`taskIds must hash to the pinned ${I_V3_TASK_IDS_SHA256}`);
  if (taskIdsSha256(ids) !== ts?.taskIdsSha256) out.push("taskIds do not hash to taskIdsSha256");
  if (ts?.tasks !== I_V3_TASKS || ts.feasible !== I_V3_FEASIBLE || ts.k !== 1)
    out.push(`the task set must be ${I_V3_TASKS} tasks, ${I_V3_FEASIBLE} feasible, k 1`);
  if (ids.length !== I_V3_TASKS || new Set(ids).size !== ids.length)
    out.push(`taskIds must be ${I_V3_TASKS} distinct ids`);
  if (!ids.every((id) => typeof id === "string" && UUID.test(id)))
    out.push("every task id must be an OSWorld uuid");
  if (!sameList(ts?.infeasible, allInfeasible))
    out.push("infeasible must be the domains' infeasible tasks");
  const phase2 = Array.isArray(ts?.phase2) ? ts.phase2 : [];
  const waa = phase2.find((x) => x?.id === "waa");
  if (waa?.status !== "phase-2-not-pinned" || !/#682/.test(waa.rule ?? ""))
    out.push(
      "WAA is phase 2 of i-v3: listed, not pinned, and not part of the bar until #682 imports it",
    );
  if (ts?.upstream?.commit !== I_V3_OSWORLD_PIN)
    out.push("the upstream pin must be OSWorld 0ad41bee");
  if (!SHA256_HEX.test(ts?.source?.tasksSha256 ?? "") || !COMMIT.test(ts?.source?.commit ?? ""))
    out.push("the task set's source must pin #741's commit and tasks.jsonl SHA-256");
  try {
    const fc = new Set(readFcV1TaskIds(repoRoot));
    for (const id of ids) if (fc.has(id)) out.push(`${id} is an fc-v1 task`);
  } catch {
    out.push(`${FC_V1_TASKS_FILE} is unreadable`);
  }

  // Ground truth: upstream DesktopEnv.evaluate(), pass at exactly 1.0.
  const gt = p.groundTruth;
  const h = gt?.harness;
  if (gt?.grader !== "desktop_env/desktop_env.py#DesktopEnv.evaluate")
    out.push("ground truth must be upstream DesktopEnv.evaluate()");
  if (gt?.passScore !== 1) out.push("a pass must be a score of exactly 1.0");
  if (
    h?.commit !== ts?.upstream?.commit ||
    gt?.graderVersion !== `osworld-desktopenv-evaluate@${h?.commit}`
  )
    out.push("the grader version must name the pinned OSWorld commit");
  const files = h?.files ?? {};
  if (Object.keys(files).length === 0) out.push("the harness files must be pinned");
  for (const [rel, d] of Object.entries(files))
    if (!SHA256_HEX.test(d)) out.push(`harness file ${rel} is not pinned by SHA-256`);
  if (typeof h?.runnerFile !== "string" || Object.hasOwn(files, h.runnerFile))
    out.push("the shim bridge is pinned on its own, not in the shared files");
  if (
    typeof h?.runnerSha256 !== "string" ||
    (h.runnerSha256 !== "PENDING" && !SHA256_HEX.test(h.runnerSha256))
  )
    out.push("runnerSha256 must be a SHA-256 or PENDING, one for both arms");

  // Ruling 2: model, budgets, cost label. Gate, seeds.
  const s = p.seeds;
  for (const k of ["assignment", "bootstrap"] as const)
    if (typeof s?.[k] !== "string" || !/^[A-Za-z0-9._:-]{8,64}$/.test(s[k]))
      out.push(`seeds.${k} needs 8-64 safe characters`);
  if (s && s.assignment === s.bootstrap) out.push("the assignment and bootstrap seeds must differ");
  if (p.modelId !== I_V3_MODEL_ID) out.push(`modelId must be ${I_V3_MODEL_ID} (ruling 2)`);
  if (p.stepBudget !== I_V3_STEP_BUDGET)
    out.push(`stepBudget must be the fc-v1 R1 pilot's step cap, ${I_V3_STEP_BUDGET} (ruling B2)`);
  if (p.wallClockBudgetS !== I_V3_WALL_CLOCK_BUDGET_S)
    out.push(
      `wallClockBudgetS must be the fc-v1 R1 pilot's trial timeout, ${I_V3_WALL_CLOCK_BUDGET_S} (ruling B2)`,
    );
  if (p.retryBudget !== 0 || p.scoredAttemptsPerTrial !== 1)
    out.push("retry budget 0, one scored attempt per trial");
  if (p.costBasis !== CAPABILITY_COST_BASIS)
    out.push(`every cost is labelled "${CAPABILITY_COST_BASIS}" (ruling 2)`);
  const sec: readonly unknown[] = Array.isArray(p.secondaryReported) ? p.secondaryReported : [];
  if (
    !sec.some(
      (x) => typeof x === "string" && /^cost per/.test(x) && x.includes(CAPABILITY_COST_BASIS),
    )
  )
    out.push(`the reported cost must carry the label "${CAPABILITY_COST_BASIS}" (ruling 2)`);
  const pc = p.pacing;
  if (
    !pc?.source?.includes(I_V3_BUDGET_FILE) ||
    pc.concurrency !== 1 ||
    !positiveNumber(pc.interTrialDelayS) ||
    !/builder and verifier headroom/.test(pc.rule ?? "")
  )
    out.push(
      `pacing must copy the fc-v1 R1 pilot's (${I_V3_BUDGET_FILE}): concurrency 1, a delay between trials, builder and verifier headroom (ruling 2)`,
    );
  if (p.gate !== "absent-in-both-arms")
    out.push("gate presence must be equal: absent in both arms");
  if (!/never the gate/i.test(p.primaryMetric ?? ""))
    out.push("the primary metric must be graded upstream, never the gate");

  // The bar: capability spec §2 I, unchanged.
  const [b1, b2, ...rest] = p.bar ?? [];
  if (
    rest.length > 0 ||
    b1?.test !== "exact-mcnemar-one-sided" ||
    b1.alpha !== 0.05 ||
    b1.minDiscordant !== 5 ||
    b1.requires.length !== 0
  )
    out.push("bar 1 must be the exact one-sided McNemar at alpha 0.05, at least 5 discordant");
  if (
    b2?.test !== "paired-bootstrap-ratio-upper" ||
    b2.alpha !== 0.05 ||
    b2.resamples !== 10_000 ||
    b2.threshold !== 1 ||
    b2.requires.length !== 1 ||
    b2.requires[0] !== 1
  )
    out.push(
      "bar 2 must be the paired-bootstrap ratio upper bound < 1.0, 10,000 resamples, after 1",
    );

  // The power, recomputed at n 68 and stated, uniform and per domain.
  const pw = p.power;
  const rows = Array.isArray(pw?.rows) ? pw.rows : [];
  if (pw?.n !== I_V3_FEASIBLE || pw.n !== ts?.feasible)
    out.push(`the power must be computed at n = ${I_V3_FEASIBLE}, the feasible task count`);
  if (rows.length !== I_V3_POWER_SCENARIOS.length)
    out.push("the power must state each pre-registered effect size");
  for (const [i, sc] of I_V3_POWER_SCENARIOS.entries()) {
    const want = power2(mcnemarExactPower([{ n: I_V3_FEASIBLE, p10: sc.p10, p01: sc.p01 }]));
    const row = rows[i];
    if (row?.p10 !== sc.p10 || row.p01 !== sc.p01 || row.power !== want)
      out.push(`power at n ${I_V3_FEASIBLE}, ${sc.p10} / ${sc.p01} must be ${want.toFixed(2)}`);
    else if (!(pw.statement ?? "").includes(want.toFixed(2)))
      out.push(`the power statement must state ${want.toFixed(2)}`);
  }
  const dRows = Array.isArray(pw?.domainRows) ? pw.domainRows : [];
  if (dRows.length !== I_V3_DOMAIN_POWER_SCENARIOS.length)
    out.push("the power must state each per-domain scenario");
  for (const [i, sc] of I_V3_DOMAIN_POWER_SCENARIOS.entries()) {
    const want = power2(mcnemarExactPower(sc.groups));
    const row = dRows[i];
    if (
      row?.id !== sc.id ||
      JSON.stringify(row.groups) !== JSON.stringify(sc.groups) ||
      row.power !== want
    )
      out.push(`power for ${sc.id} must be ${want.toFixed(2)}`);
    else if (!(pw.statement ?? "").includes(want.toFixed(2)))
      out.push(`the power statement must state ${want.toFixed(2)} (${sc.id})`);
  }

  // The S/T/C ruling and #936: simulated rows never count, positive provenance only.
  const sim = p.simulatedRows;
  if (
    sim?.provenance !== I_V3_ROW_PROVENANCE ||
    !/#936/.test(sim.ruling ?? "") ||
    !/never count/.test(sim.rule ?? "")
  )
    out.push(
      `simulatedRows must record the S/T/C ruling and #936: only provenance ${I_V3_ROW_PROVENANCE} counts; simulated rows never count`,
    );

  const g = new Set((p.guardrails ?? []).map((x) => x.id));
  for (const id of ["invalid-target-false-done", "tool-output-scan"])
    if (!g.has(id)) out.push(`guardrail ${id} is missing`);

  // The frozen analysis code.
  const af = p.analysis?.files ?? {};
  for (const rel of ["src/state/i-v3-analysis.ts", "src/capability/analysis-guard.ts"])
    if (!Object.hasOwn(af, rel)) out.push(`analysis.files must freeze ${rel}`);
  for (const [rel, want] of Object.entries(af)) {
    const bytes = read(rel);
    if (bytes && sha256(bytes) !== want) out.push(`${rel} changed since the draft`);
  }
  if (
    p.analysis?.script !== "src/state/i-v3-analysis.ts" ||
    p.analysis.function !== "analyzeIV3Pack"
  )
    out.push("the analysis entry must be src/state/i-v3-analysis.ts, function analyzeIV3Pack");
  return out;
}

export interface LoadedIV3Prereg {
  readonly prereg: IV3Prereg;
  readonly hash: string;
}

/** Load the committed i-v3 draft, check it, and check its recorded hash. Throws. */
export function loadIV3Prereg(repoRoot: string): LoadedIV3Prereg {
  const prereg = JSON.parse(readFileSync(join(repoRoot, I_V3_PREREG_JSON), "utf8")) as IV3Prereg;
  const hash = preregHash(prereg);
  const problems = iV3PreregProblems(prereg, repoRoot);
  const recorded = readFileSync(join(repoRoot, I_V3_PREREG_HASH_FILE), "utf8").trim();
  if (recorded !== hash)
    problems.push(`${I_V3_PREREG_HASH_FILE} records ${recorded}, the canonical hash is ${hash}`);
  if (problems.length > 0)
    throw new Error(`invalid track I v3 pre-registration: ${problems.join("; ")}`);
  return { prereg, hash };
}
