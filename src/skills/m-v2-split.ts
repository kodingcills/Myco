/**
 * Track M's m-v2 learn/test split over the public `osworld-office-v1` task set (GitHub #857).
 *
 * The input is the `libreoffice_calc` part of #741's
 * `benchmark/upstream/osworld-office-v1/tasks.jsonl` (OSWorld pin `0ad41bee`): each task's id,
 * its domain, and its upstream evaluator functions. Nothing else is read, and no task asset is
 * involved (lead ruling 5 on #856: reference by pin, vendor nothing).
 *
 * Calc only: track M runs on the same base surface as track I, and i-v2 is Calc-only (lead
 * ruling B1 on #875, comment 7259678317: the myco-state backend is Calc-only). The builder
 * refuses a task of any other domain.
 *
 * The split rule, seeded and deterministic:
 * - A task whose evaluator is `infeasible` is excluded (it is not part of the bar's n).
 * - The feasible tasks are grouped by **evaluator key**: the sorted, de-duplicated list of the
 *   task's upstream evaluator function names, joined with `+`.
 * - In each group of g tasks, ⌊g/2⌋ tasks, ranked by SHA-256 of the seed and the task id, go
 *   to the **similar** test units; the other ⌈g/2⌉ are **learn** tasks. A single-task group
 *   is all learn.
 * - Every learn task is also a **repeat** test unit: the same upstream id on a fresh desktop.
 * - A similar unit is a different upstream id with the same evaluator key as at least one
 *   learn task, and is never itself in the learn split.
 *
 * So each feasible id is exactly one test unit, and the test units are all feasible ids.
 * Pure: no file, clock or network access.
 */
import { canonicalJson, sha256 } from "./record.ts";

export const M_V2_SPLIT_SCHEMA = "myco.skills.m-v2-split/1";
export const OSWORLD_OFFICE_V1 = "osworld-office-v1";
/** The domains m-v2 takes from osworld-office-v1: Calc only (lead ruling B1 on #875). */
export const OSWORLD_DOMAINS = ["libreoffice_calc"] as const;
export type OsworldDomain = (typeof OSWORLD_DOMAINS)[number];

/** The upstream evaluator function of an infeasible task. */
export const INFEASIBLE_FUNC = "infeasible";
export const EXCLUDED_INFEASIBLE = "INFEASIBLE_NOT_IN_BAR";

const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FUNC = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface MV2Task {
  readonly taskId: string;
  readonly domain: OsworldDomain;
  readonly evaluatorKey: string;
}

export type MV2Kind = "repeat" | "similar";

export interface MV2TestUnit {
  readonly unitId: string;
  readonly taskId: string;
  readonly kind: MV2Kind;
  readonly domain: OsworldDomain;
  readonly evaluatorKey: string;
}

export interface MV2Split {
  readonly schema: typeof M_V2_SPLIT_SCHEMA;
  readonly taskSetVersion: typeof OSWORLD_OFFICE_V1;
  readonly splitSeed: string;
  readonly rule: string;
  /** Every task of the input, sorted by id. */
  readonly tasks: readonly MV2Task[];
  readonly excluded: readonly { readonly taskId: string; readonly reason: string }[];
  /** Learn tasks, sorted by id. */
  readonly learn: readonly MV2Task[];
  /** Test units: repeat units then similar units, each sorted by task id. */
  readonly test: readonly MV2TestUnit[];
  readonly counts: {
    readonly tasks: number;
    readonly feasible: number;
    readonly infeasible: number;
    readonly learn: number;
    readonly repeat: number;
    readonly similar: number;
    readonly testUnits: number;
    readonly perDomain: Readonly<Record<OsworldDomain, number>>;
  };
}

export const M_V2_SPLIT_RULE =
  "Exclude infeasible tasks. Group the feasible tasks by evaluator key (sorted, de-duplicated upstream evaluator function names joined with +). In each group of g, the floor(g/2) tasks ranked first by sha256(seed NUL 'similar' NUL key NUL taskId) are similar units; the rest are learn tasks. Every learn task is also a repeat unit.";

/** The evaluator key: sorted, de-duplicated function names joined with `+`. */
export function evaluatorKey(funcs: readonly string[]): string {
  if (!Array.isArray(funcs) || funcs.length === 0) throw new Error("no evaluator function");
  for (const f of funcs)
    if (typeof f !== "string" || !FUNC.test(f)) throw new Error(`bad evaluator function: ${f}`);
  return [...new Set(funcs)].sort().join("+");
}

export const isFeasible = (t: Pick<MV2Task, "evaluatorKey">): boolean =>
  !t.evaluatorKey.split("+").includes(INFEASIBLE_FUNC);

const byId = <T extends { taskId: string }>(a: T, b: T) =>
  a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;

const rank = (seed: string, key: string, taskId: string) =>
  sha256(`${seed}\u0000similar\u0000${key}\u0000${taskId}`);

/** Build the split. Throws on a malformed or duplicated input. */
export function buildMV2Split(input: readonly MV2Task[], splitSeed: string): MV2Split {
  if (typeof splitSeed !== "string" || splitSeed.length < 8) throw new Error("bad split seed");
  const seen = new Set<string>();
  const tasks = input.map((t): MV2Task => {
    if (!TASK_ID.test(t.taskId)) throw new Error(`bad task id: ${t.taskId}`);
    if (seen.has(t.taskId)) throw new Error(`duplicate task id: ${t.taskId}`);
    seen.add(t.taskId);
    if (!OSWORLD_DOMAINS.includes(t.domain)) throw new Error(`bad domain: ${t.domain}`);
    return {
      taskId: t.taskId,
      domain: t.domain,
      evaluatorKey: evaluatorKey(t.evaluatorKey.split("+")),
    };
  });
  tasks.sort(byId);
  const feasible = tasks.filter(isFeasible);
  const excluded = tasks
    .filter((t) => !isFeasible(t))
    .map((t) => ({ taskId: t.taskId, reason: EXCLUDED_INFEASIBLE }));
  const groups = new Map<string, MV2Task[]>();
  for (const t of feasible) groups.set(t.evaluatorKey, [...(groups.get(t.evaluatorKey) ?? []), t]);
  const learn: MV2Task[] = [];
  const similar: MV2Task[] = [];
  for (const [key, members] of groups) {
    const ranked = [...members].sort((a, b) => {
      const x = rank(splitSeed, key, a.taskId);
      const y = rank(splitSeed, key, b.taskId);
      return x < y ? -1 : x > y ? 1 : 0;
    });
    const k = Math.floor(members.length / 2);
    similar.push(...ranked.slice(0, k));
    learn.push(...ranked.slice(k));
  }
  learn.sort(byId);
  similar.sort(byId);
  const unit = (t: MV2Task, kind: MV2Kind): MV2TestUnit => ({
    unitId: `${kind}:${t.taskId}`,
    taskId: t.taskId,
    kind,
    domain: t.domain,
    evaluatorKey: t.evaluatorKey,
  });
  const test = [...learn.map((t) => unit(t, "repeat")), ...similar.map((t) => unit(t, "similar"))];
  const perDomain = Object.fromEntries(
    OSWORLD_DOMAINS.map((d) => [d, feasible.filter((t) => t.domain === d).length]),
  ) as Record<OsworldDomain, number>;
  return {
    schema: M_V2_SPLIT_SCHEMA,
    taskSetVersion: OSWORLD_OFFICE_V1,
    splitSeed,
    rule: M_V2_SPLIT_RULE,
    tasks,
    excluded,
    learn,
    test,
    counts: {
      tasks: tasks.length,
      feasible: feasible.length,
      infeasible: excluded.length,
      learn: learn.length,
      repeat: learn.length,
      similar: similar.length,
      testUnits: test.length,
      perDomain,
    },
  };
}

/** SHA-256 over the split's canonical JSON (what the pre-registration pins). */
export function mV2SplitSha256(split: unknown): string {
  return sha256(canonicalJson(split));
}

/** SHA-256 of the sorted task ids, one per line with a trailing newline. */
export function taskIdsSha256(ids: readonly string[]): string {
  return sha256(`${[...ids].sort().join("\n")}\n`);
}

/**
 * Every way a split breaks the rule. Empty when it holds. Checks the invariants directly and
 * then that the split is exactly what the builder gives for its own tasks and seed.
 */
export function mV2SplitProblems(split: MV2Split): string[] {
  const out: string[] = [];
  if (split?.schema !== M_V2_SPLIT_SCHEMA) out.push("schema");
  if (split?.taskSetVersion !== OSWORLD_OFFICE_V1) out.push("taskSetVersion");
  if (split?.rule !== M_V2_SPLIT_RULE) out.push("rule text");
  const tasks = Array.isArray(split?.tasks) ? split.tasks : [];
  const learn = Array.isArray(split?.learn) ? split.learn : [];
  const test = Array.isArray(split?.test) ? split.test : [];
  const byTask = new Map(tasks.map((t) => [t.taskId, t]));
  const learnIds = new Set(learn.map((t) => t.taskId));
  for (const t of learn) {
    const src = byTask.get(t.taskId);
    if (src === undefined) out.push(`learn ${t.taskId} is not in the task list`);
    else if (!isFeasible(src)) out.push(`learn ${t.taskId} is infeasible`);
  }
  const testIds = new Set<string>();
  for (const u of test) {
    if (testIds.has(u.taskId)) out.push(`task ${u.taskId} is in more than one test unit`);
    testIds.add(u.taskId);
    const src = byTask.get(u.taskId);
    if (src === undefined) {
      out.push(`test ${u.unitId} is not in the task list`);
      continue;
    }
    if (!isFeasible(src)) out.push(`test ${u.unitId} is infeasible`);
    if (u.unitId !== `${u.kind}:${u.taskId}`) out.push(`test ${u.unitId}: unit id`);
    if (u.evaluatorKey !== src.evaluatorKey) out.push(`test ${u.unitId}: evaluator key`);
    if (u.kind === "repeat" && !learnIds.has(u.taskId))
      out.push(`repeat ${u.taskId} is not a learn task`);
    if (u.kind === "similar") {
      if (learnIds.has(u.taskId)) out.push(`similar ${u.taskId} is in the learn split`);
      if (!learn.some((l) => l.taskId !== u.taskId && l.evaluatorKey === u.evaluatorKey))
        out.push(`similar ${u.taskId} shares its evaluator with no learn task`);
    }
  }
  for (const t of tasks)
    if (isFeasible(t) && !testIds.has(t.taskId))
      out.push(`feasible ${t.taskId} is in no test unit`);
  for (const id of learnIds)
    if (!test.some((u) => u.kind === "repeat" && u.taskId === id))
      out.push(`learn ${id} has no repeat unit`);
  try {
    const rebuilt = buildMV2Split(tasks, split.splitSeed);
    if (canonicalJson(rebuilt) !== canonicalJson(split))
      out.push("the split is not what the rule builds from its tasks and seed");
  } catch (e) {
    out.push(`the split's tasks or seed do not build: ${(e as Error).message}`);
  }
  return out;
}
