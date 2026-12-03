/**
 * Capability track I, pre-registration version 2 (GitHub #856): the draft repointed to the
 * OSWorld Calc subset per #675 ruling 4, with the five lead rulings of 2026-11-29 11:5xZ
 * (#856 comment 7255383482) and the two of 2026-11-29 17:2xZ (#875 comment 7259678317:
 * Calc-only, and the step cap and timeout) applied. i-v1 (fc-v1) is left untouched.
 *
 * The pre-registration is `docs/product/capability-prereg/i-v2/prereg.json`. Its hash is the
 * same canonical-JSON SHA-256 as i-v1's (`preregHash` in ./prereg.ts), recorded beside it in
 * `prereg.sha256`.
 *
 * `iV2PreregProblems` checks the draft against the spec's track I bar, the rulings (no
 * pending ruling; the headless Claude Code shim, never the API-billing `AnthropicAgent`, and
 * the $0-API rule; `claude-opus-5-5`, the fc-v1 R1 pilot's step cap and timeout as on main;
 * Calc only, Writer excluded because the `myco-state` backend is Calc-only; the read-only UNO
 * pipe; tasks by pin, nothing vendored), the pinned task ids, the exact tool lists, the
 * recomputed power and the frozen analysis files. `toolListParityProblems` is the pack-side tool-list
 * check: C1 exactly screenshot + computer-use, C1+I exactly those plus the four `myco-state`
 * tools. The launch-side parity test is `iV2ShimParityProblems` (./i-v2-shim.ts).
 *
 * Reads only committed repo files and node builtins. It imports nothing from the gate, the
 * grader (src/benchmark/grade/), `groundTruth` or the fixture generator (capability spec
 * §1.2 rule 4; test/state/state-independence.test.ts), and nothing from #741's branch.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_TOOL_NAMES } from "./api.ts";
import { CAPABILITY_COST_BASIS } from "./arms.ts";
import { mcnemarOneSidedP } from "./i-analysis.ts";
import {
  exactToolListProblems,
  I_V2_ARM_TOOLS,
  I_V2_C1_TOOLS,
  I_V2_HARNESS,
  SHIM_SERVER_NAME,
} from "./i-v2-shim.ts";
import { markdownSection, preregHash } from "./prereg.ts";

export const I_V2_PREREG_DIR = "docs/product/capability-prereg/i-v2";
export const I_V2_PREREG_JSON = `${I_V2_PREREG_DIR}/prereg.json`;
export const I_V2_PREREG_HASH_FILE = `${I_V2_PREREG_DIR}/prereg.sha256`;
export const I_V2_ANALYSIS_COMMAND = "npx tsx scripts/capability-i-v2-analysis.ts <pack.json>";
/** fc-v1, the Myco-authored task set i-v2 replaces: its ids are refused by the analysis. */
export const FC_V1_TASKS_FILE = "benchmark/false-completion/fc-v1/tasks.jsonl";

export const I_V2_CAPABILITY_ARM = "C1+I" as const;
export const I_V2_BASELINE_ARM = "C1" as const;
export const I_V2_ARMS = [I_V2_BASELINE_ARM, I_V2_CAPABILITY_ARM] as const;
export type IV2Arm = (typeof I_V2_ARMS)[number];

/** The lead rulings that resolved every pending item (#856 comment 7255383482). */
export const I_V2_RULINGS_URL =
  "https://github.com/kodingcills/Myco/issues/856#issuecomment-7255383482";
/** The rulings that settled Writer (B1) and the step cap and timeout (B2). */
export const I_V2_RULINGS_AMENDED_URL =
  "https://github.com/kodingcills/Myco/pull/875#issuecomment-7259678317";
/** Each resolved ruling and the comment it must cite. */
export const I_V2_RULING_SOURCES = {
  harness: "7255383482",
  "model-and-budget": "7255383482",
  "sample-size": "7255383482",
  "myco-state-reach": "7255383482",
  assets: "7255383482",
  "writer-scope": "7259678317",
  "step-cap-and-timeout": "7259678317",
} as const;
export const I_V2_RULING_IDS = Object.keys(I_V2_RULING_SOURCES) as readonly string[];
/**
 * Ruling 2: one model for both arms. Ruling B2: the fc-v1 R1 pilot's step cap and timeout,
 * `benchmark/pilot/r1/config.json` (`actuatorLoopPolicy.stepBudget`, `pacing.trialTimeoutS`)
 * at main `I_V2_BUDGET_MAIN_SHA`. Not #741's public R1 budget, which is still PENDING.
 */
export const I_V2_MODEL_ID = "claude-opus-5-5";
export const I_V2_STEP_BUDGET = 30;
export const I_V2_WALL_CLOCK_BUDGET_S = 1800;
export const I_V2_BUDGET_FILE = "benchmark/pilot/r1/config.json";
export const I_V2_BUDGET_MAIN_SHA = "2109cb379a02dd11ce181ae22ba5638b6009dc15";
/**
 * #987 ruling (item 2): the grade pins (`src/benchmark/upstream/pins.ts`, OSWORLD_HARNESS) and
 * the task set's `tasks.jsonl` are cited on main at #818's merge commit, never on #741's
 * branch, which closes. Both are byte-identical to #741's `a0bb77a9` at this commit.
 */
export const I_V2_UPSTREAM_MAIN_SHA = "44ba230ae6a1fa51c5dff8babd51af67a080f40e";
/** The PR whose merge commit is `I_V2_UPSTREAM_MAIN_SHA`: the task set's source PR. */
export const I_V2_UPSTREAM_MAIN_PR = 818;
/**
 * Ruling B1: Calc only at the OSWorld pin, its ids pinned by hash. Writer is excluded: the
 * `myco-state` backend is Calc-only.
 */
export const I_V2_OSWORLD_PIN = "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f";
export const I_V2_DOMAINS = {
  libreoffice_calc: {
    tasks: 47,
    infeasible: ["2bd59342-0664-4ccb-ba87-79379096cc08"],
    taskIdsSha256: "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79",
  },
} as const;
export type IV2Domain = keyof typeof I_V2_DOMAINS;
/** The domain ruling B1 excludes, and why. */
export const I_V2_EXCLUDED_DOMAIN = "libreoffice_writer";
export const I_V2_TASKS = 47;
export const I_V2_FEASIBLE = 46;
/** SHA-256 of all the task ids (`taskIdsSha256`), pinned here, not only in the JSON. */
export const I_V2_TASK_IDS_SHA256 =
  "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79";
/** The effect sizes the power statement reports (p10 / p01), as in the spec's table. */
export const I_V2_POWER_SCENARIOS = [
  { p10: 0.2, p01: 0.05 },
  { p10: 0.15, p01: 0.05 },
] as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const positiveNumber = (n: unknown): boolean =>
  typeof n === "number" && Number.isFinite(n) && n > 0;
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export interface IV2HarnessPins {
  readonly repo: string;
  readonly commit: string;
  /** Upstream harness file -> SHA-256 every arm's run must carry. */
  readonly files: Readonly<Record<string, string>>;
  /** The shim bridge both arms run (ruling 1: one harness); never in `files`. */
  readonly runnerFile: string;
  /** The bridge's SHA-256, the same for both arms; "PENDING" until it exists. */
  readonly runnerSha256: string;
  /** The fleet image digest (`sha256:<hex>`); "PENDING" until built. */
  readonly imageDigest: string;
  /** Where the file digests come from: pins.ts on main at `I_V2_UPSTREAM_MAIN_SHA` (#987). */
  readonly pinSource: string;
}

export interface IV2DomainSet {
  readonly taskIds: readonly string[];
  readonly taskIdsSha256: string;
  readonly infeasible: readonly string[];
  readonly tasks: number;
  readonly feasible: number;
}

export interface IV2RulingRecord {
  readonly id: string;
  readonly status: string;
  readonly ruling: string;
  readonly applied: string;
}

export interface IV2Prereg {
  readonly schema: "myco.capability.prereg/1";
  readonly track: "I";
  readonly version: 2;
  readonly status: "draft" | "frozen";
  readonly spec: {
    readonly path: string;
    readonly section: string;
    readonly sectionSha256: string;
  };
  readonly leadRulingPending: readonly string[];
  readonly leadRulings: {
    readonly source: string;
    readonly amendedBy: string;
    readonly resolved: readonly IV2RulingRecord[];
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
    readonly c1: readonly string[];
    readonly capabilityAdds: readonly string[];
  };
  readonly stateReach: {
    readonly transport: string;
    readonly openedBy: string;
    readonly readOnly: true;
    readonly fallback: string;
  };
  readonly assets: { readonly rule: string; readonly vendored: readonly string[] };
  readonly taskSet: {
    readonly version: "osworld-office-v1";
    readonly domains: Readonly<Record<IV2Domain, IV2DomainSet>>;
    readonly excluded: Readonly<Record<string, string>>;
    readonly source: {
      readonly pr: number;
      readonly branch: string;
      readonly commit: string;
      readonly tasksSha256: string;
      readonly onMain: boolean;
    };
    readonly upstream: { readonly repo: string; readonly commit: string };
    readonly taskIds: readonly string[];
    readonly taskIdsSha256: string;
    readonly infeasible: readonly string[];
    readonly tasks: number;
    readonly feasible: number;
    readonly k: 1;
    readonly phase2: readonly string[];
  };
  readonly groundTruth: {
    readonly grader: string;
    readonly graderVersion: string;
    readonly passScore: 1;
    readonly harness: IV2HarnessPins;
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
    readonly statement: string;
  };
  readonly guardrails: readonly { readonly id: string; readonly rule: string }[];
  readonly verdictIntegrity: readonly {
    readonly id: string;
    readonly rule: string;
    readonly test: string;
  }[];
  readonly analysis: { readonly command: string; readonly files: Readonly<Record<string, string>> };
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

function logFactorial(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}

/** log of the binomial pmf, P(X = k) for X ~ Bin(n, p). */
function logBinomPmf(n: number, k: number, p: number): number {
  if (p <= 0) return k === 0 ? 0 : Number.NEGATIVE_INFINITY;
  if (p >= 1) return k === n ? 0 : Number.NEGATIVE_INFINITY;
  return (
    logFactorial(n) -
    logFactorial(k) -
    logFactorial(n - k) +
    k * Math.log(p) +
    (n - k) * Math.log(1 - p)
  );
}

/**
 * Power of the bar-1 test (capability spec §1.5): the exact one-sided McNemar at `alpha`,
 * shown only with at least `minDiscordant` discordant tasks, when each task is independently
 * C1+I-only verified with probability `p10` and C1-only with `p01` (multinomial over n).
 * Power = sum over d >= minDiscordant of P(D = d) * P(X >= c(d) | d), where D ~ Bin(n, p10 + p01)
 * is the discordant count, X ~ Bin(d, p10 / (p10 + p01)) the count favouring C1+I, and c(d)
 * the least x whose one-sided exact p (`mcnemarOneSidedP`) is at most alpha.
 */
export function mcnemarExactPower(
  n: number,
  p10: number,
  p01: number,
  alpha = 0.05,
  minDiscordant = 5,
): number {
  const q = p10 + p01;
  if (q <= 0) return 0;
  const r = p10 / q;
  let power = 0;
  for (let d = minDiscordant; d <= n; d++) {
    let c = -1;
    for (let x = 0; x <= d; x++)
      if (mcnemarOneSidedP(x, d - x) <= alpha) {
        c = x;
        break;
      }
    if (c < 0) continue;
    let tail = 0;
    for (let x = c; x <= d; x++) tail += Math.exp(logBinomPmf(d, x, r));
    power += Math.exp(logBinomPmf(n, d, q)) * tail;
  }
  return power;
}

/** Rounded to two decimals, as the spec's table states power. */
export const power2 = (x: number): number => Math.round(x * 100) / 100;

/**
 * The pack-side tool-list check: C1's list is exactly screenshot + computer-use (ruling 1),
 * C1+I's exactly those plus the four `myco-state` tools. Any other tool, in either arm, is
 * refused by name: the tree-returning `observe` (#910), a shell, an editor. Empty means parity
 * holds.
 */
export function toolListParityProblems(baseline: unknown, capability: unknown): string[] {
  return [
    ...exactToolListProblems("C1", baseline, I_V2_C1_TOOLS),
    ...exactToolListProblems("C1+I", capability, I_V2_ARM_TOOLS["C1+I"]),
  ];
}

const sameList = (a: unknown, b: readonly string[]): boolean =>
  Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Every problem with the i-v2 draft, named. Empty means it is internally consistent, the
 * rulings are applied and its frozen hashes hold. Reads `repoRoot` for the spec, fc-v1's ids
 * and the analysis files.
 */
export function iV2PreregProblems(p: IV2Prereg, repoRoot: string): string[] {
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
  if (p.track !== "I" || p.version !== 2) out.push("track must be I, version 2");
  if (p.status !== "draft" && p.status !== "frozen") out.push("status must be draft or frozen");
  const spec = read(p.spec?.path ?? "");
  if (spec) {
    try {
      if (sha256(markdownSection(spec.toString("utf8"), p.spec.section)) !== p.spec.sectionSha256)
        out.push(`the spec's "${p.spec.section}" section changed since the draft`);
    } catch (e) {
      out.push((e as Error).message);
    }
  }

  // The lead rulings: all seven resolved, none pending.
  if (!Array.isArray(p.leadRulingPending) || p.leadRulingPending.length !== 0)
    out.push("leadRulingPending must be an empty list: every ruling is resolved");
  const lr = p.leadRulings;
  const resolved: readonly IV2RulingRecord[] = Array.isArray(lr?.resolved) ? lr.resolved : [];
  if (lr?.source !== I_V2_RULINGS_URL) out.push(`leadRulings.source must be ${I_V2_RULINGS_URL}`);
  if (lr?.amendedBy !== I_V2_RULINGS_AMENDED_URL)
    out.push(`leadRulings.amendedBy must be ${I_V2_RULINGS_AMENDED_URL}`);
  if (
    !sameList(
      resolved.map((r) => r?.id),
      I_V2_RULING_IDS,
    )
  )
    out.push(`leadRulings.resolved must be exactly ${I_V2_RULING_IDS.join(", ")}`);
  for (const r of resolved) {
    const cite: string | undefined = I_V2_RULING_SOURCES[r?.id as keyof typeof I_V2_RULING_SOURCES];
    if (r?.status !== "RESOLVED") out.push(`ruling ${String(r?.id)} must be RESOLVED`);
    if (cite === undefined || !(r?.ruling ?? "").includes(`comment ${cite}`))
      out.push(`ruling ${String(r?.id)} must cite the comment that ruled it (${cite ?? "none"})`);
    if (typeof r?.applied !== "string" || r.applied.trim().length === 0)
      out.push(`ruling ${String(r?.id)} must say how it applies`);
  }
  // Ruling B1 and B2: no claim the record does not support. The step cap and timeout are the
  // fc-v1 R1 pilot's on main, never #741's public R1 budget (still PENDING).
  // The detector below is the only place the false claim's wording may appear in this file.
  const falseBudgetClaim = /#741 R1|#741's branch at a0bb77a9/;
  if (falseBudgetClaim.test(JSON.stringify(resolved)))
    out.push(
      "a ruling claims #741 provenance for the step cap or timeout: they are the fc-v1 R1 pilot's on main (ruling B2)",
    );
  const budgetRuling = resolved.find((r) => r?.id === "step-cap-and-timeout");
  if (
    !budgetRuling?.applied?.includes(I_V2_BUDGET_FILE) ||
    !budgetRuling.applied.includes(I_V2_BUDGET_MAIN_SHA)
  )
    out.push(
      `ruling step-cap-and-timeout must cite ${I_V2_BUDGET_FILE} at main ${I_V2_BUDGET_MAIN_SHA}`,
    );
  const writerRuling = resolved.find((r) => r?.id === "writer-scope");
  if (
    !/Writer excluded from i-v2: the myco-state backend is Calc-only/.test(
      writerRuling?.ruling ?? "",
    )
  )
    out.push(
      "ruling writer-scope must record: Writer excluded from i-v2, the backend is Calc-only",
    );

  // Ruling 1: headless Claude Code on the subscription, the shim, one harness, $0 API.
  const hx = p.harness;
  if (
    hx?.id !== I_V2_HARNESS ||
    hx.apiBilled !== false ||
    hx.shim !== "src/state/i-v2-shim.ts" ||
    !/iV2ShimParityProblems/.test(hx.parityTest ?? "") ||
    /AnthropicAgent|run_multienv_claude/.test(JSON.stringify(hx))
  )
    out.push(
      `the harness must be ${I_V2_HARNESS} (headless Claude Code, not API-billed, never AnthropicAgent) with the shim parity test`,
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
  if (t?.server !== "myco-state" || t.shimServer !== SHIM_SERVER_NAME)
    out.push(`the tools are served by ${SHIM_SERVER_NAME} and myco-state`);
  if (!sameList(t?.c1, I_V2_C1_TOOLS))
    out.push(`C1 must be exactly ${I_V2_C1_TOOLS.join(", ")} (ruling 1)`);
  const adds = t?.capabilityAdds;
  if (
    !Array.isArray(adds) ||
    adds.length !== STATE_TOOL_NAMES.length ||
    [...adds].sort().join() !== [...STATE_TOOL_NAMES].sort().join()
  )
    out.push("C1+I must add exactly the four myco-state tools");

  // Ruling 4: the read-only UNO accept pipe opened by the host harness; AT-SPI fallback only.
  const sr = p.stateReach;
  if (
    sr?.transport !== "uno-accept-pipe" ||
    sr.openedBy !== "host-harness" ||
    sr.readOnly !== true ||
    !/fallback only/i.test(sr.fallback ?? "")
  )
    out.push("myco-state reaches soffice by a read-only UNO accept pipe the host harness opens");
  const vi = (p.verdictIntegrity ?? []).find((x) => x?.id === "uno-pipe-grader-isolation");
  if (!vi || !/test\//.test(vi.test ?? ""))
    out.push("verdict-integrity row uno-pipe-grader-isolation, with its test, is missing");

  // Ruling 5: tasks by pin, nothing vendored until #682 rules.
  if (
    !Array.isArray(p.assets?.vendored) ||
    p.assets.vendored.length !== 0 ||
    !/#682/.test(p.assets?.rule ?? "")
  )
    out.push("assets: tasks are referenced by pin and nothing is vendored until #682 rules");

  // Rulings 3 and B1: Calc only at the OSWorld pin; Writer excluded (the backend is Calc-only).
  const ts = p.taskSet;
  const ids: readonly string[] = Array.isArray(ts?.taskIds) ? ts.taskIds : [];
  if (ts?.version !== "osworld-office-v1") out.push("the task set must be osworld-office-v1");
  const domains = ts?.domains ?? ({} as IV2Prereg["taskSet"]["domains"]);
  const domainNames = Object.keys(I_V2_DOMAINS) as IV2Domain[];
  if (Object.keys(domains).sort().join() !== [...domainNames].sort().join())
    out.push(
      `the task set must be ${domainNames.join(", ")} only: ${I_V2_EXCLUDED_DOMAIN} is excluded (ruling B1, the myco-state backend is Calc-only)`,
    );
  if (!/myco-state backend is Calc-only/.test(ts?.excluded?.[I_V2_EXCLUDED_DOMAIN] ?? ""))
    out.push(
      `taskSet.excluded.${I_V2_EXCLUDED_DOMAIN} must say why: the myco-state backend is Calc-only`,
    );
  const concat: string[] = [];
  const allInfeasible: string[] = [];
  for (const name of domainNames) {
    const d = domains[name];
    const want = I_V2_DOMAINS[name];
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
  }
  if (!sameList(ids, concat)) out.push("taskIds must be the domains' ids, in order");
  if (taskIdsSha256(ids) !== I_V2_TASK_IDS_SHA256)
    out.push(`taskIds must hash to the pinned ${I_V2_TASK_IDS_SHA256}`);
  if (ts?.tasks !== I_V2_TASKS || ts.feasible !== I_V2_FEASIBLE || ts.k !== 1)
    out.push(`the task set must be ${I_V2_TASKS} tasks, ${I_V2_FEASIBLE} feasible, k 1`);
  if (ids.length !== I_V2_TASKS || new Set(ids).size !== ids.length)
    out.push(`taskIds must be ${I_V2_TASKS} distinct ids`);
  if (!ids.every((id) => typeof id === "string" && UUID.test(id)))
    out.push("every task id must be an OSWorld uuid");
  if (taskIdsSha256(ids) !== ts?.taskIdsSha256) out.push("taskIds do not hash to taskIdsSha256");
  if (!sameList(ts?.infeasible, allInfeasible))
    out.push("infeasible must be the domains' infeasible tasks");
  if (!Array.isArray(ts?.phase2) || !ts.phase2.some((x) => /WAA|WindowsAgentArena/.test(x)))
    out.push("WAA stays phase 2 (ruling 3)");
  if (ts?.upstream?.commit !== I_V2_OSWORLD_PIN)
    out.push("the upstream pin must be OSWorld 0ad41bee");
  if (
    !SHA256_HEX.test(ts?.source?.tasksSha256 ?? "") ||
    !COMMIT.test(ts?.source?.commit ?? "") ||
    ts?.source?.commit !== I_V2_UPSTREAM_MAIN_SHA
  )
    out.push(
      `the task set's source must pin main at ${I_V2_UPSTREAM_MAIN_SHA} (#818's merge commit) and the tasks.jsonl SHA-256 (#987 ruling)`,
    );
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
  // #987 ruling (item 2): #741 is a reference branch that closes; a frozen pre-registration
  // cites the grade pins and the task source on main at #818's merge commit.
  if (
    typeof h?.pinSource !== "string" ||
    // Include the parenthetical's opening delimiter so the SHA cannot match as a prefix.
    !h.pinSource.includes(`src/benchmark/upstream/pins.ts on main at ${I_V2_UPSTREAM_MAIN_SHA} (`)
  )
    out.push(
      `groundTruth.harness.pinSource must cite src/benchmark/upstream/pins.ts on main at ${I_V2_UPSTREAM_MAIN_SHA} (#818's merge commit; #987 ruling)`,
    );
  // Any #741 citation at all, in any of the four places the round-3 draft had one: the grade
  // pins, the task source, the assets rule and the assets ruling (ruling text and how it applies).
  const assetsRuling = resolved.find((r) => r?.id === "assets");
  const pinCitations = { gt, source: ts?.source, assets: p.assets, assetsRuling };
  if (/#741|a0bb77a9|osworld-r1-harness-rework/.test(JSON.stringify(pinCitations)))
    out.push(
      "the grade pins, task source, assets or assets ruling cite #741 or its branch, which closes: cite main at #818's merge commit (#987 ruling)",
    );
  if (
    ts?.source?.pr !== I_V2_UPSTREAM_MAIN_PR ||
    ts.source.branch !== "main" ||
    ts.source.onMain !== true
  )
    out.push(
      `the task set's source must be #${I_V2_UPSTREAM_MAIN_PR} on branch main, onMain true (#987 ruling)`,
    );

  // Ruling 2: model, budgets, cost label. Gate, seeds.
  const s = p.seeds;
  for (const k of ["assignment", "bootstrap"] as const)
    if (typeof s?.[k] !== "string" || !/^[A-Za-z0-9._:-]{8,64}$/.test(s[k]))
      out.push(`seeds.${k} needs 8-64 safe characters`);
  if (s && s.assignment === s.bootstrap) out.push("the assignment and bootstrap seeds must differ");
  if (p.modelId !== I_V2_MODEL_ID) out.push(`modelId must be ${I_V2_MODEL_ID} (ruling 2)`);
  if (p.stepBudget !== I_V2_STEP_BUDGET)
    out.push(
      `stepBudget must be the fc-v1 R1 pilot's step cap, ${I_V2_STEP_BUDGET} (${I_V2_BUDGET_FILE} actuatorLoopPolicy.stepBudget at main ${I_V2_BUDGET_MAIN_SHA}; ruling B2)`,
    );
  if (p.wallClockBudgetS !== I_V2_WALL_CLOCK_BUDGET_S)
    out.push(
      `wallClockBudgetS must be the fc-v1 R1 pilot's trial timeout, ${I_V2_WALL_CLOCK_BUDGET_S} (${I_V2_BUDGET_FILE} pacing.trialTimeoutS at main ${I_V2_BUDGET_MAIN_SHA}; ruling B2)`,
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
    !pc?.source?.includes(I_V2_BUDGET_FILE) ||
    pc.concurrency !== 1 ||
    !positiveNumber(pc.interTrialDelayS) ||
    !/builder and verifier headroom/.test(pc.rule ?? "")
  )
    out.push(
      `pacing must copy the fc-v1 R1 pilot's (${I_V2_BUDGET_FILE}): concurrency 1, a delay between trials, builder and verifier headroom (ruling 2)`,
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

  // Ruling 3: the power, recomputed at the new n and stated.
  const pw = p.power;
  const rows = Array.isArray(pw?.rows) ? pw.rows : [];
  if (pw?.n !== I_V2_FEASIBLE || pw.n !== ts?.feasible)
    out.push(`the power must be computed at n = ${I_V2_FEASIBLE}, the feasible task count`);
  if (rows.length !== I_V2_POWER_SCENARIOS.length)
    out.push("the power must state each pre-registered effect size");
  for (const [i, sc] of I_V2_POWER_SCENARIOS.entries()) {
    const want = power2(mcnemarExactPower(I_V2_FEASIBLE, sc.p10, sc.p01));
    const row = rows[i];
    if (row?.p10 !== sc.p10 || row.p01 !== sc.p01 || row.power !== want)
      out.push(`power at n ${I_V2_FEASIBLE}, ${sc.p10} / ${sc.p01} must be ${want.toFixed(2)}`);
    else if (!(pw.statement ?? "").includes(want.toFixed(2)))
      out.push(`the power statement must state ${want.toFixed(2)}`);
  }

  const g = new Set((p.guardrails ?? []).map((x) => x.id));
  for (const id of ["invalid-target-false-done", "tool-output-scan"])
    if (!g.has(id)) out.push(`guardrail ${id} is missing`);

  // The frozen analysis code.
  const af = p.analysis?.files ?? {};
  if (Object.keys(af).length === 0) out.push("analysis.files must freeze the analysis code");
  for (const [rel, want] of Object.entries(af)) {
    const bytes = read(rel);
    if (bytes && sha256(bytes) !== want) out.push(`${rel} changed since the draft`);
  }
  if (p.analysis?.command !== I_V2_ANALYSIS_COMMAND)
    out.push(`the analysis command must be ${I_V2_ANALYSIS_COMMAND}`);
  return out;
}

export interface LoadedIV2Prereg {
  readonly prereg: IV2Prereg;
  readonly hash: string;
}

/** Load the committed i-v2 draft, check it, and check its recorded hash. Throws. */
export function loadIV2Prereg(repoRoot: string): LoadedIV2Prereg {
  const prereg = JSON.parse(readFileSync(join(repoRoot, I_V2_PREREG_JSON), "utf8")) as IV2Prereg;
  const hash = preregHash(prereg);
  const problems = iV2PreregProblems(prereg, repoRoot);
  const recorded = readFileSync(join(repoRoot, I_V2_PREREG_HASH_FILE), "utf8").trim();
  if (recorded !== hash)
    problems.push(`${I_V2_PREREG_HASH_FILE} records ${recorded}, the canonical hash is ${hash}`);
  if (problems.length > 0)
    throw new Error(`invalid track I v2 pre-registration: ${problems.join("; ")}`);
  return { prereg, hash };
}
