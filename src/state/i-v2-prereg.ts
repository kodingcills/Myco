/**
 * Capability track I, pre-registration version 2 (GitHub #856): the draft repointed to the
 * OSWorld Calc subset per #675 ruling 4. i-v1 (fc-v1) is left untouched.
 *
 * The pre-registration is `docs/product/capability-prereg/i-v2/prereg.json`. Its hash is the
 * same canonical-JSON SHA-256 as i-v1's (`preregHash` in ./prereg.ts), recorded beside it in
 * `prereg.sha256`.
 *
 * `iV2PreregProblems` checks the draft against the spec's track I bar, the 47 pinned Calc task
 * ids, the four `myco-state` tools and the frozen analysis files. `toolListParityProblems`
 * is the C1 / C1+I tool-list parity check: C1+I is C1 plus exactly the four tools.
 *
 * Reads only committed repo files and node builtins. It imports nothing from the gate, the
 * grader (src/benchmark/grade/), `groundTruth` or the fixture generator (capability spec
 * §1.2 rule 4; test/state/state-independence.test.ts), and nothing from #741's branch.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_TOOL_NAMES } from "./api.ts";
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

const SHA256_HEX = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export interface IV2HarnessPins {
  readonly repo: string;
  readonly commit: string;
  /** Harness file -> SHA-256 every arm's run must carry. */
  readonly files: Readonly<Record<string, string>>;
  readonly runnerFile: string;
  /** The runner's SHA-256 per arm; "PENDING" until that patch exists. */
  readonly runnerByArm: Readonly<Record<IV2Arm, string>>;
  /** The fleet image digest (`sha256:<hex>`); "PENDING" until built. */
  readonly imageDigest: string;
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
  readonly arms: {
    readonly primary: { readonly capability: "C1+I"; readonly baseline: "C1" };
    readonly baselineAgent: {
      readonly agent: string;
      readonly observationType: string;
      readonly actionSpace: string;
    };
    readonly secondary: {
      readonly capability: string;
      readonly baseline: string;
      readonly partOfBar: false;
      readonly status: string;
    };
  };
  readonly tools: { readonly server: string; readonly capabilityAdds: readonly string[] };
  readonly taskSet: {
    readonly version: "osworld-office-v1";
    readonly domain: "libreoffice_calc";
    readonly source: { readonly pr: number; readonly commit: string; readonly tasksSha256: string };
    readonly upstream: { readonly repo: string; readonly commit: string };
    readonly taskIds: readonly string[];
    readonly taskIdsSha256: string;
    readonly infeasible: readonly string[];
    readonly tasks: 47;
    readonly feasible: 46;
    readonly k: 1;
  };
  readonly groundTruth: {
    readonly grader: string;
    readonly graderVersion: string;
    readonly passScore: 1;
    readonly harness: IV2HarnessPins;
  };
  readonly seeds: { readonly assignment: string; readonly bootstrap: string };
  readonly stepBudget: number | null;
  readonly retryBudget: 0;
  readonly wallClockBudgetS: null;
  readonly scoredAttemptsPerTrial: 1;
  readonly modelId: string | null;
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
  readonly power: { readonly statement: string };
  readonly guardrails: readonly { readonly id: string; readonly rule: string }[];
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

/**
 * The tool-list parity check: `capability` must be `baseline` plus exactly `adds`. No
 * baseline tool removed, no other tool added, no duplicate in either list, and none of
 * `adds` already in the baseline. Empty means parity holds.
 */
export function toolListParityProblems(
  baseline: unknown,
  capability: unknown,
  adds: readonly string[],
): string[] {
  const isList = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === "string");
  if (!isList(baseline)) return ["C1 tool list is not a list of strings"];
  if (!isList(capability)) return ["C1+I tool list is not a list of strings"];
  const out: string[] = [];
  if (new Set(baseline).size !== baseline.length) out.push("C1 tool list has a duplicate");
  if (new Set(capability).size !== capability.length) out.push("C1+I tool list has a duplicate");
  if (baseline.length === 0) out.push("C1 tool list is empty");
  const base = new Set(baseline);
  const cap = new Set(capability);
  const add = new Set(adds);
  for (const t of adds) if (base.has(t)) out.push(`C1 already has ${t}`);
  for (const t of baseline) if (!cap.has(t)) out.push(`C1+I drops C1's ${t}`);
  for (const t of adds) if (!cap.has(t)) out.push(`C1+I lacks ${t}`);
  for (const t of capability)
    if (!base.has(t) && !add.has(t)) out.push(`C1+I adds ${t}, not a myco-state tool`);
  return out;
}

/**
 * Every problem with the i-v2 draft, named. Empty means it is internally consistent and its
 * frozen hashes hold. Reads `repoRoot` for the spec, fc-v1's ids and the analysis files.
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
  if (
    !Array.isArray(p.leadRulingPending) ||
    !p.leadRulingPending.every((x: unknown) => typeof x === "string")
  )
    out.push("leadRulingPending must be a list of strings");
  const spec = read(p.spec?.path ?? "");
  if (spec) {
    try {
      if (sha256(markdownSection(spec.toString("utf8"), p.spec.section)) !== p.spec.sectionSha256)
        out.push(`the spec's "${p.spec.section}" section changed since the draft`);
    } catch (e) {
      out.push((e as Error).message);
    }
  }

  // Arms and tools.
  if (p.arms?.primary?.capability !== "C1+I" || p.arms.primary.baseline !== "C1")
    out.push("the primary arms must be C1+I vs C1");
  const agent = p.arms?.baselineAgent;
  if (
    agent?.agent !== "mm_agents/anthropic/main.py#AnthropicAgent" ||
    agent.observationType !== "screenshot" ||
    agent.actionSpace !== "claude_computer_use"
  )
    out.push("C1 must be #741's no-gate AnthropicAgent, screenshot, claude_computer_use");
  if (p.arms?.secondary?.partOfBar !== false || p.arms.secondary.status !== "pending")
    out.push("the secondary arms are pending and never part of the bar");
  const adds = p.tools?.capabilityAdds;
  if (
    p.tools?.server !== "myco-state" ||
    !Array.isArray(adds) ||
    adds.length !== STATE_TOOL_NAMES.length ||
    [...adds].sort().join() !== [...STATE_TOOL_NAMES].sort().join()
  )
    out.push("C1+I must add exactly the four myco-state tools");

  // Task set: the 47 libreoffice_calc ids of osworld-office-v1 at the pin.
  const ts = p.taskSet;
  const ids: readonly string[] = Array.isArray(ts?.taskIds) ? ts.taskIds : [];
  if (ts?.version !== "osworld-office-v1" || ts.domain !== "libreoffice_calc")
    out.push("the task set must be osworld-office-v1, libreoffice_calc");
  if (ts?.tasks !== 47 || ts.feasible !== 46 || ts.k !== 1)
    out.push("the task set must be 47 tasks, 46 feasible, k 1");
  if (ids.length !== 47 || new Set(ids).size !== ids.length)
    out.push("taskIds must be 47 distinct ids");
  if (!ids.every((id) => typeof id === "string" && UUID.test(id)))
    out.push("every task id must be an OSWorld uuid");
  if (taskIdsSha256(ids) !== ts?.taskIdsSha256) out.push("taskIds do not hash to taskIdsSha256");
  const inf: readonly string[] = Array.isArray(ts?.infeasible) ? ts.infeasible : [];
  if (inf.length !== 1 || !ids.includes(inf[0] as string))
    out.push("exactly one infeasible task, from taskIds");
  if (ts?.upstream?.commit !== "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f")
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
    out.push("the runner is pinned per arm, not in the shared files");
  for (const arm of I_V2_ARMS) {
    const d = h?.runnerByArm?.[arm];
    if (typeof d !== "string" || (d !== "PENDING" && !SHA256_HEX.test(d)))
      out.push(`runnerByArm.${arm} must be a SHA-256 or PENDING`);
  }
  if (
    h?.runnerByArm?.C1 !== undefined &&
    h.runnerByArm.C1 !== "PENDING" &&
    h.runnerByArm.C1 === h.runnerByArm["C1+I"]
  )
    out.push("C1 and C1+I cannot run the same runner: C1+I adds the tools");

  // Budgets, model, gate, seeds.
  const s = p.seeds;
  for (const k of ["assignment", "bootstrap"] as const)
    if (typeof s?.[k] !== "string" || !/^[A-Za-z0-9._:-]{8,64}$/.test(s[k]))
      out.push(`seeds.${k} needs 8-64 safe characters`);
  if (s && s.assignment === s.bootstrap) out.push("the assignment and bootstrap seeds must differ");
  if (
    p.stepBudget !== null &&
    (typeof p.stepBudget !== "number" || !Number.isInteger(p.stepBudget) || p.stepBudget < 1)
  )
    out.push("stepBudget must be a positive integer, or null while pending");
  if (p.retryBudget !== 0 || p.scoredAttemptsPerTrial !== 1 || p.wallClockBudgetS !== null)
    out.push("retry budget 0, one scored attempt per trial");
  if (
    p.modelId !== null &&
    (typeof p.modelId !== "string" || !/^claude-[a-z0-9.-]+$/.test(p.modelId))
  )
    out.push("modelId must be a Claude model id, or null while pending");
  if (p.status === "frozen" && (p.modelId === null || p.stepBudget === null))
    out.push("a frozen pre-registration needs the model and the step budget");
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
  if (!/0\.49/.test(p.power?.statement ?? "")) out.push("the power statement must cite 0.49");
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
