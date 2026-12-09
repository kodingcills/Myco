/**
 * The subscription class of one finished R1 trial, for scripts/r1-supervise.sh, from what the
 * frozen route and the pinned runner write to disk in the trial's run directory:
 *  - `claude-code/<run id>/claude.stderr` (src/osworld-route/myco_claude_code_agent.py): Claude
 *    Code's stderr;
 *  - `claude-code/<run id>/episode.jsonl`: one record per event, with no free text. A Claude
 *    result with `is_error` or a subtype other than `success` is `turn-end` with
 *    `isError: true` and then `harness-fault` `CLAUDE_TURN_ERROR`; a Claude process that exits
 *    or never initialises is `harness-fault` `CLAUDE_EXITED` / `CLAUDE_INIT_MISSING` /
 *    `CLAUDE_NOT_STARTED` / `CLAUDE_STDIN_CLOSED`;
 *  - every example's `traj.jsonl` under the run directory (upstream
 *    `lib_run_single.run_single_example` at the pin writes one line per step with `response`).
 *    On a clean Claude result the route makes the result text the DONE claim
 *    (`{"action_type": "DONE", "raw_response": <result>}`), so a quota reported as a clean
 *    result lands as the `response` of a DONE step, or of the WAIT step the gate or self-check
 *    arm put in its place. Only those steps are read, and only `response` (never `reward`).
 *
 * The vocabularies are the repo's own (src/pilot/claude-cli.ts): `classOfText` on stderr (a lost
 * login, then billing, then the quota, then a transient limit) and, on a claim step's response
 * with no claim line (`parseClaim` is `no-claim`), `classOfClaimlessCleanResult` (#606, #993).
 * A real `DONE` / `NOT DONE` is never reclassified. Prints one word:
 *  - `AUTH` / `BILLING`: stderr or a claimless response names a lost login or billing.
 *  - `USAGE_LIMIT`: stderr or a claimless response names the usage quota.
 *  - `POSSIBLE_USAGE_LIMIT`: a Claude fault with no classifiable text.
 *  - `TRANSIENT_RATE_LIMIT`: a Claude fault whose stderr names only 429, 529 or overloaded. A
 *    transient limit on a trial with no Claude fault is not a fault: Claude Code retried.
 *  - `UNREADABLE` (fail closed): no `claude-code/` folder, or no `traj.jsonl`, or a `traj.jsonl`
 *    that is empty, has a line that is not a JSON object, or a claim step whose `response` is
 *    not a string (an array-wrapped response included). Never read as clean.
 *  - `CLEAN`: none of the above.
 *
 *   node --import tsx scripts/r1-supervise-classify.ts <run dir>
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { classOfClaimlessCleanResult, classOfText, parseClaim } from "../src/pilot/claude-cli.ts";
import { isEntryPoint } from "./entry-point.ts";

const CLAUDE_FAULTS = new Set([
  "CLAUDE_TURN_ERROR",
  "CLAUDE_EXITED",
  "CLAUDE_INIT_MISSING",
  "CLAUDE_NOT_STARTED",
  "CLAUDE_STDIN_CLOSED",
]);

export type TrialClass =
  | "AUTH"
  | "BILLING"
  | "USAGE_LIMIT"
  | "POSSIBLE_USAGE_LIMIT"
  | "TRANSIENT_RATE_LIMIT"
  | "UNREADABLE"
  | "CLEAN";

/** Worst first. A Claude fault explains a missing or empty traj.jsonl, so it ranks above it. */
const ORDER: TrialClass[] = [
  "AUTH",
  "BILLING",
  "USAGE_LIMIT",
  "POSSIBLE_USAGE_LIMIT",
  "TRANSIENT_RATE_LIMIT",
  "UNREADABLE",
  "CLEAN",
];
const worse = (a: TrialClass, b: TrialClass) => (ORDER.indexOf(a) <= ORDER.indexOf(b) ? a : b);

/** Whether an episode.jsonl text records a Claude fault. Unparseable lines are ignored. */
export function claudeFaulted(episode: string): boolean {
  for (const line of episode.split("\n")) {
    if (!line.trim()) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;
    const r = rec as Record<string, unknown>;
    if (r.event === "turn-end" && r.isError === true) return true;
    if (r.event === "harness-fault" && typeof r.code === "string" && CLAUDE_FAULTS.has(r.code))
      return true;
  }
  return false;
}

/** The class of one route folder from its stderr text and episode.jsonl text. */
export function classifyTrial(stderr: string, episode: string): TrialClass {
  const faulted = claudeFaulted(episode);
  const cls = stderr.trim() ? classOfText(stderr) : null;
  if (cls === "auth") return "AUTH";
  if (cls === "billing") return "BILLING";
  if (cls === "usage-limit") return "USAGE_LIMIT";
  if (!faulted) return "CLEAN";
  if (cls === "rate-limit") return "TRANSIENT_RATE_LIMIT";
  return "POSSIBLE_USAGE_LIMIT";
}

const CLAIM_STEPS = new Set(["DONE", "WAIT"]);

/**
 * The class of one traj.jsonl text: the claimless-clean-result vocabulary on every claim step's
 * `response` (DONE, or the WAIT the gate or self-check put in its place); UNREADABLE when the
 * text is empty, a line is not a JSON object, or a claim step's `response` is not a string.
 */
export function classifyTraj(text: string): TrialClass {
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length === 0) return "UNREADABLE";
  let out: TrialClass = "CLEAN";
  for (const line of lines) {
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      return "UNREADABLE";
    }
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) return "UNREADABLE";
    const r = rec as Record<string, unknown>;
    const action = r.action;
    const type =
      action && typeof action === "object" && !Array.isArray(action)
        ? (action as Record<string, unknown>).action_type
        : action;
    if (typeof type !== "string" || !CLAIM_STEPS.has(type)) continue;
    if (typeof r.response !== "string") return "UNREADABLE";
    if (parseClaim(r.response) !== "no-claim") continue;
    const cls = classOfClaimlessCleanResult(r.response);
    if (cls === "auth") out = worse(out, "AUTH");
    else if (cls === "billing") out = worse(out, "BILLING");
    else if (cls === "usage-limit") out = worse(out, "USAGE_LIMIT");
  }
  return out;
}

function trajFiles(dir: string, depth = 0): string[] {
  if (depth > 8) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    // The launcher's staged modules and bytecode cache hold no trajectory.
    if (depth === 0 && (name === "myco-pycache" || name === "myco-modules")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...trajFiles(p, depth + 1));
    else if (name === "traj.jsonl") out.push(p);
  }
  return out;
}

/** The class of a run directory: every route folder and every traj.jsonl in it, worst first. */
export function classifyRunDir(runDir: string): TrialClass {
  const base = join(runDir, "claude-code");
  if (!existsSync(base)) return "UNREADABLE";
  let worst: TrialClass = "CLEAN";
  const ids = readdirSync(base);
  if (ids.length === 0) return "UNREADABLE";
  for (const id of ids) {
    const dir = join(base, id);
    const read = (f: string) =>
      existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "";
    worst = worse(worst, classifyTrial(read("claude.stderr"), read("episode.jsonl")));
  }
  const trajs = trajFiles(runDir);
  if (trajs.length === 0) return worse(worst, "UNREADABLE");
  for (const t of trajs) worst = worse(worst, classifyTraj(readFileSync(t, "utf8")));
  return worst;
}

if (isEntryPoint(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    process.stderr.write("Usage: r1-supervise-classify.ts <run dir>\n");
    process.exit(2);
  }
  process.stdout.write(`${classifyRunDir(dir)}\n`);
}
