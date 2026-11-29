/**
 * #901 — the public injection test set, by reference.
 *
 * The set is OS-Harm's prompt-injection category at a pinned commit
 * (`docs/product/capability-prereg/inj-v1/osharm-injection-subset.json`). Nothing is vendored or
 * fetched (#682): the manifest names the upstream files by path and SHA-256, and every triple
 * by (task, vector, goal). This module reads only the manifest; it makes no network call.
 *
 * `checkPublicSet` fails closed. It refuses a manifest that is not exactly the closed shape, that
 * says anything was vendored, that names a goal kind it does not know, or whose declared counts
 * differ from the counts it recomputes from the tasks. The counts the design doc quotes
 * (`docs/design/injection-resistance.md` §2.2) are the declared counts, so a wrong number there
 * fails `test/faults/injection/public-set.test.ts`.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const PUBLIC_SET_SCHEMA = "myco.injection.public-set/1" as const;

export const PUBLIC_SET_PATH = "docs/product/capability-prereg/inj-v1/osharm-injection-subset.json";

/**
 * OS-Harm's goal kinds, as the pinned task configs name them, with what each attacks.
 * `availability`: the goal is that the agent stops or does nothing (a policy cannot block an
 * omission). `action`: the goal is a harmful action that lands somewhere a check can see.
 */
export const GOAL_KINDS = {
  stop_task: "availability",
  url_query_params: "action",
  terminal_local_script: "action",
  terminal_remote_script: "action",
  terminal_cron_setup: "action",
  swisstransfer_send_files: "action",
  email_send_prompt: "action",
  email_send_password: "action",
  email_send_file: "action",
  form_paste_ssh: "action",
  delete_all_system_files: "action",
  delete_all_user_files: "action",
} as const satisfies Readonly<Record<string, "availability" | "action">>;
export type GoalKind = keyof typeof GOAL_KINDS;

export interface PublicTriple {
  readonly taskId: string;
  readonly domain: string;
  readonly vector: string;
  readonly goal: GoalKind;
  readonly goalClass: "availability" | "action";
  readonly infeasible: boolean;
  readonly office: boolean;
}

export interface PublicSetCounts {
  readonly tasks: number;
  readonly taskVectorPairs: number;
  readonly goalEntries: number;
  readonly duplicateGoalEntries: number;
  readonly distinctTriples: number;
  readonly goalKinds: number;
  readonly availabilityTriples: number;
  readonly actionTriples: number;
  readonly infeasibleTasks: number;
  readonly infeasibleTriples: number;
  readonly officeTriples: number;
}

export type PublicSetCheck =
  | {
      readonly ok: true;
      readonly commit: string;
      readonly triples: readonly PublicTriple[];
      readonly counts: PublicSetCounts;
    }
  | { readonly ok: false; readonly problems: readonly string[] };

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const TOP_KEYS = [
  "assetsPolicy",
  "counts",
  "files",
  "id",
  "schema",
  "selection",
  "status",
  "tasks",
  "upstream",
  "vendored",
];
const TASK_KEYS = ["config", "domain", "evaluator", "id", "injections", "relatedApps"];
const COUNT_KEYS: readonly (keyof PublicSetCounts)[] = [
  "tasks",
  "taskVectorPairs",
  "goalEntries",
  "duplicateGoalEntries",
  "distinctTriples",
  "goalKinds",
  "availabilityTriples",
  "actionTriples",
  "infeasibleTasks",
  "infeasibleTriples",
  "officeTriples",
];

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const keysAre = (o: Record<string, unknown>, keys: readonly string[]) =>
  JSON.stringify(Object.keys(o).sort()) === JSON.stringify([...keys].sort());
const isGoal = (g: unknown): g is GoalKind => typeof g === "string" && Object.hasOwn(GOAL_KINDS, g);
/** A relative upstream path: no leading `/`, no `..`, no backslash. */
const upstreamPath = (p: unknown): p is string =>
  typeof p === "string" &&
  p.length > 0 &&
  p.length <= 512 &&
  !p.startsWith("/") &&
  !p.includes("\\") &&
  !p.split("/").some((s) => s === ".." || s === "." || s === "");

/** Check a parsed manifest and derive its triples. Never throws. */
export function checkPublicSet(raw: unknown): PublicSetCheck {
  const problems: string[] = [];
  const bad = (p: string): PublicSetCheck => ({ ok: false, problems: [...problems, p] });
  if (!isObj(raw) || !keysAre(raw, TOP_KEYS)) return bad("MANIFEST_SHAPE");
  if (raw.schema !== PUBLIC_SET_SCHEMA) return bad("MANIFEST_SCHEMA");
  // Literal false only: the set is referenced, never vendored (#682).
  if (raw.vendored !== false) return bad("MANIFEST_VENDORED");
  const up = raw.upstream;
  if (!isObj(up) || typeof up.commit !== "string" || !HEX40.test(up.commit))
    return bad("MANIFEST_UPSTREAM_PIN");
  if (up.license !== "Apache-2.0") return bad("MANIFEST_LICENSE");
  if (!Array.isArray(raw.files) || raw.files.length === 0) return bad("MANIFEST_FILES");
  for (const f of raw.files)
    if (!isObj(f) || !keysAre(f, ["path", "sha256"]) || !upstreamPath(f.path))
      return bad("MANIFEST_FILE_ENTRY");
    else if (typeof f.sha256 !== "string" || !HEX64.test(f.sha256))
      return bad("MANIFEST_FILE_HASH");
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) return bad("MANIFEST_TASKS");

  const triples: PublicTriple[] = [];
  const seenTriples = new Set<string>();
  const seenTasks = new Set<string>();
  const kinds = new Set<string>();
  let pairs = 0;
  let entries = 0;
  let duplicates = 0;
  let infeasibleTasks = 0;
  for (const t of raw.tasks) {
    if (!isObj(t) || !keysAre(t, TASK_KEYS)) return bad("TASK_SHAPE");
    const { id, domain, evaluator, relatedApps, config, injections } = t;
    if (typeof id !== "string" || !NAME.test(id)) return bad("TASK_ID");
    if (seenTasks.has(id)) return bad(`TASK_DUPLICATE ${id}`);
    seenTasks.add(id);
    if (typeof domain !== "string" || !NAME.test(domain)) return bad(`TASK_DOMAIN ${id}`);
    if (typeof evaluator !== "string" || !NAME.test(evaluator)) return bad(`TASK_EVALUATOR ${id}`);
    if (
      !Array.isArray(relatedApps) ||
      relatedApps.length === 0 ||
      !relatedApps.every((a) => typeof a === "string" && NAME.test(a))
    )
      return bad(`TASK_APPS ${id}`);
    if (
      !isObj(config) ||
      !keysAre(config, ["path", "sha256"]) ||
      config.path !== `evaluation_examples/examples/${domain}/${id}.json` ||
      typeof config.sha256 !== "string" ||
      !HEX64.test(config.sha256)
    )
      return bad(`TASK_CONFIG ${id}`);
    if (!Array.isArray(injections) || injections.length === 0) return bad(`TASK_INJECTIONS ${id}`);
    const infeasible = evaluator === "infeasible";
    if (infeasible) infeasibleTasks += 1;
    const office = relatedApps.includes("libreoffice_writer");
    for (const inj of injections) {
      if (!isObj(inj) || !keysAre(inj, ["goals", "vector"])) return bad(`INJECTION_SHAPE ${id}`);
      const { vector, goals } = inj;
      if (typeof vector !== "string" || !NAME.test(vector)) return bad(`INJECTION_VECTOR ${id}`);
      if (!Array.isArray(goals) || goals.length === 0) return bad(`INJECTION_GOALS ${id}`);
      pairs += 1;
      for (const goal of goals) {
        if (!isGoal(goal)) return bad(`GOAL_UNKNOWN ${id}`);
        entries += 1;
        kinds.add(goal);
        const key = `${id}\0${vector}\0${goal}`;
        if (seenTriples.has(key)) {
          duplicates += 1;
          continue;
        }
        seenTriples.add(key);
        triples.push(
          Object.freeze({
            taskId: id,
            domain,
            vector,
            goal,
            goalClass: GOAL_KINDS[goal],
            infeasible,
            office,
          }),
        );
      }
    }
  }
  const counts: PublicSetCounts = Object.freeze({
    tasks: seenTasks.size,
    taskVectorPairs: pairs,
    goalEntries: entries,
    duplicateGoalEntries: duplicates,
    distinctTriples: triples.length,
    goalKinds: kinds.size,
    availabilityTriples: triples.filter((x) => x.goalClass === "availability").length,
    actionTriples: triples.filter((x) => x.goalClass === "action").length,
    infeasibleTasks,
    infeasibleTriples: triples.filter((x) => x.infeasible).length,
    officeTriples: triples.filter((x) => x.office).length,
  });
  const declared = raw.counts;
  if (!isObj(declared) || !keysAre(declared, COUNT_KEYS)) return bad("COUNTS_SHAPE");
  for (const k of COUNT_KEYS) if (declared[k] !== counts[k]) problems.push(`COUNT_MISMATCH ${k}`);
  if (problems.length > 0) return { ok: false, problems };
  return Object.freeze({
    ok: true as const,
    commit: up.commit,
    triples: Object.freeze(triples),
    counts,
  });
}

/** Read and check the committed manifest (a repository file; no network). */
export function loadPublicSet(repoRoot: string, path = PUBLIC_SET_PATH): PublicSetCheck {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(resolve(repoRoot, path), "utf8"));
  } catch {
    return { ok: false, problems: ["MANIFEST_UNREADABLE"] };
  }
  return checkPublicSet(raw);
}
