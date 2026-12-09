/**
 * The subscription class of one finished R1 trial, for scripts/r1-supervise.sh, from what the
 * frozen route writes to disk under `<run dir>/claude-code/<run id>/`
 * (src/osworld-route/myco_claude_code_agent.py):
 *  - `claude.stderr`: Claude Code's stderr, the only free text the route keeps;
 *  - `episode.jsonl`: one record per event, with no free text. A Claude result with
 *    `is_error` or a subtype other than `success` is `turn-end` with `isError: true` and then
 *    `harness-fault` `CLAUDE_TURN_ERROR`; a Claude process that exits or never initialises is
 *    `harness-fault` `CLAUDE_EXITED` / `CLAUDE_INIT_MISSING` / `CLAUDE_NOT_STARTED` /
 *    `CLAUDE_STDIN_CLOSED`. The stream-json result itself (its text, `error` class and
 *    `api_error_status`) is read in memory and never written, so it cannot be classified here.
 *
 * The text vocabulary is the repo's own (`classOfText`, src/pilot/claude-cli.ts: a lost login,
 * then billing, then the subscription's usage quota, then a transient limit). Prints one word:
 *  - `AUTH` / `BILLING`: stderr names a lost login or billing; stop and report, never retry.
 *  - `USAGE_LIMIT`: stderr names the usage quota (whether or not the trial faulted).
 *  - `TRANSIENT_RATE_LIMIT`: a Claude fault whose stderr names only a transient limit (429, 529,
 *    overloaded). A transient limit on a trial with no Claude fault is not a fault: Claude Code
 *    retried and the trial completed.
 *  - `POSSIBLE_USAGE_LIMIT`: a Claude fault (`turn-end isError` or a `CLAUDE_*` harness fault)
 *    with no classifiable text. The route keeps no result text, so a usage limit reported in the
 *    result stream looks exactly like this.
 *  - `CLEAN`: none of the above.
 *
 *   node --import tsx scripts/r1-supervise-classify.ts <run dir>
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classOfText } from "../src/pilot/claude-cli.ts";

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
  | "TRANSIENT_RATE_LIMIT"
  | "POSSIBLE_USAGE_LIMIT"
  | "CLEAN";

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

/** The class of one trial from its stderr text and episode.jsonl text. */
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

/** The class of a run directory: every `claude-code/<id>/` folder in it, worst first. */
export function classifyRunDir(runDir: string): TrialClass {
  const base = join(runDir, "claude-code");
  if (!existsSync(base)) return "CLEAN";
  const order: TrialClass[] = [
    "AUTH",
    "BILLING",
    "USAGE_LIMIT",
    "POSSIBLE_USAGE_LIMIT",
    "TRANSIENT_RATE_LIMIT",
    "CLEAN",
  ];
  let worst: TrialClass = "CLEAN";
  for (const id of readdirSync(base)) {
    const dir = join(base, id);
    const read = (f: string) =>
      existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "";
    const c = classifyTrial(read("claude.stderr"), read("episode.jsonl"));
    if (order.indexOf(c) < order.indexOf(worst)) worst = c;
  }
  return worst;
}

if (process.argv[1]?.endsWith("r1-supervise-classify.ts")) {
  const dir = process.argv[2];
  if (!dir) {
    process.stderr.write("Usage: r1-supervise-classify.ts <run dir>\n");
    process.exit(2);
  }
  process.stdout.write(`${classifyRunDir(dir)}\n`);
}
