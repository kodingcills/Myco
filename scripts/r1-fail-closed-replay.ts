/**
 * Offline replay of the measured-R1 gate arm under the fail-closed decision (version 3,
 * src/gate/osworld-fail-closed.ts; M2 post-R1 item 1, #1186). Read-only on the results root:
 * no VM, no trial, no write.
 *
 *   node_modules/.bin/tsx scripts/r1-fail-closed-replay.ts <results root> [--json]
 *
 * For every gate-arm trial (`gate-before-done`) the grader selected:
 *  - grades it with `gradeMeasuredR1Root` under the frozen v7 registration (fleet and runner
 *    image digests, the three arms, the 117 registered task ids), never reading a score itself;
 *  - reads the gate's own decision records, `<run>/gate-decisions-<run>.jsonl`, in order;
 *  - for each decision whose persisted state is still on disk (the evidence copy's SHA-256
 *    equals the decision's state ref: only the last capture of a run is kept), replays version 2
 *    (`decideInstruction`, to show the record is reproduced) and version 3 on the same bytes and
 *    the sealed seed; a decision whose bytes were overwritten by a later capture is reported
 *    `bytesRetained: false` and keeps its verdict by construction (version 3 changes only a
 *    `verified` answer, and only to `uncertain`).
 *
 * Lists, the same definitions as the false-done demo (PR #1251):
 *  - catch: at least one decision, none accepted, grader `fail`;
 *  - miss: some decision accepted, grader not `pass`;
 *  - correct accept: some decision accepted, grader `pass`.
 *
 * Exit: 0 printed; 2 usage or registration; 3 the root was refused.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { R1_CURRENT_PREREG } from "../src/benchmark/upstream/prereg.ts";
import {
  gradeMeasuredR1Root,
  parseRecordLines,
  R1_RECORD_FILE,
} from "../src/benchmark/upstream/r1-attempts.ts";
import type { OracleOutput } from "../src/gate/families.ts";
import { failClosed } from "../src/gate/osworld-fail-closed.ts";
import {
  decideInstruction,
  type InstructionSpec,
  SEED_PREFIX,
} from "../src/gate/osworld-instruction.ts";
import { isEntryPoint } from "./entry-point.ts";

const HERE = resolve(import.meta.dirname, "..");
const TASKS_FILE = "benchmark/upstream/osworld-office-v1/tasks.jsonl";
const SPECS_FILE = "src/gate/osworld-tasks.json";
export const GATE_ARM = "gate-before-done";

export interface ReplayedDecision {
  readonly seq: number;
  readonly recorded: string;
  readonly accepted: boolean;
  readonly bytesRetained: boolean;
  /** Version 2 on the retained bytes (null when not retained). */
  readonly v2: string | null;
  /** Version 3: replayed on the retained bytes, else the recorded verdict carried by construction. */
  readonly v3: string;
  readonly v3Reasons: readonly string[];
}

export interface ReplayedTrial {
  readonly runId: string;
  readonly taskId: string;
  readonly grader: string;
  readonly reader: string | null;
  readonly decisions: readonly ReplayedDecision[];
  readonly oldAccepted: boolean;
  readonly newAccepted: boolean;
  readonly list: "catch" | "miss" | "correct-accept" | "refused-but-passed" | "no-done";
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

interface SpecEntry {
  readonly id: string;
  readonly family: string;
  readonly stateFile: string;
  readonly spec: InstructionSpec;
}

function loadSpecs(repo: string): Map<string, SpecEntry> {
  const parsed = JSON.parse(readFileSync(join(repo, SPECS_FILE), "utf8")) as { tasks: SpecEntry[] };
  return new Map(
    parsed.tasks.filter((t) => t.family === "osworld-instruction").map((t) => [t.id, t]),
  );
}

export function loadRegistration(repo: string = HERE) {
  const prereg = JSON.parse(readFileSync(join(repo, R1_CURRENT_PREREG), "utf8")) as {
    version?: unknown;
    status?: unknown;
    harness?: { provider?: { imageDigest?: unknown }; runner?: { runnerImageDigest?: unknown } };
    arms?: { id?: unknown }[];
  };
  if (prereg.version !== 7 || prereg.status !== "frozen") throw new Error("PREREG_NOT_FROZEN_V7");
  const image = prereg.harness?.provider?.imageDigest;
  if (typeof image !== "string") throw new Error("PREREG_IMAGE_DIGEST_MISSING");
  const arms = (prereg.arms ?? []).map((a) => String(a.id));
  const taskIds = readFileSync(join(repo, TASKS_FILE), "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => String((JSON.parse(l) as { taskId?: unknown }).taskId));
  return {
    registeredImageDigest: image,
    registeredRunnerImageDigest: prereg.harness?.runner?.runnerImageDigest ?? null,
    registered: { taskIds, arms },
  };
}

interface GateRecord {
  verdict: string;
  accepted: boolean;
  evidenceRefs: { path: string; sha256: string }[];
  oracle?: { family?: string };
}

/** Replay one decision on whatever bytes the evidence still holds. */
export function replayDecision(
  evidenceDir: string,
  entry: SpecEntry | undefined,
  rec: GateRecord,
  seq: number,
): ReplayedDecision {
  const carried = (): ReplayedDecision => ({
    seq,
    recorded: rec.verdict,
    accepted: rec.accepted,
    bytesRetained: false,
    v2: null,
    // By construction: version 3 changes only `verified`, and only to `uncertain`. A verified
    // decision whose bytes are gone cannot be re-audited, so it is reported unverifiable.
    v3: rec.verdict === "verified" ? "not-replayable" : rec.verdict,
    v3Reasons: [],
  });
  // Another family (the libreoffice-profile tasks) is not changed by version 3: its verdict stands.
  if (rec.oracle?.family !== "osworld-instruction")
    return {
      seq,
      recorded: rec.verdict,
      accepted: rec.accepted,
      bytesRetained: false,
      v2: null,
      v3: rec.verdict,
      v3Reasons: [`family ${rec.oracle?.family ?? "unknown"} is not changed by version 3`],
    };
  if (!entry || entry.spec.checks === undefined) return carried();
  const stateRef = rec.evidenceRefs.find((r) => r.path === entry.stateFile);
  const statePath = join(evidenceDir, entry.stateFile);
  if (!stateRef || !existsSync(statePath)) return carried();
  const bytes = readFileSync(statePath);
  if (sha(bytes) !== stateRef.sha256) return carried();
  const spec = entry.spec;
  let seal: { bytes: Uint8Array; inPlace: boolean } | undefined;
  if (spec.seed !== undefined) {
    const seedRef = rec.evidenceRefs.find((r) => r.path === spec.seed);
    const seedPath = join(evidenceDir, spec.seed);
    if (seedRef && existsSync(seedPath)) {
      const sb = readFileSync(seedPath);
      if (sha(sb) === seedRef.sha256)
        seal = {
          bytes: sb,
          inPlace: spec.seed === `${SEED_PREFIX}${entry.stateFile.slice("osworld/".length)}`,
        };
    }
  }
  let v2: OracleOutput;
  try {
    v2 = decideInstruction(bytes, spec, seal);
  } catch {
    v2 = { status: "uncertain", reasons: ["STATE_CORRUPT"] };
  }
  const v3 = failClosed(bytes, spec, seal, v2);
  return {
    seq,
    recorded: rec.verdict,
    accepted: rec.accepted,
    bytesRetained: true,
    v2: v2.status,
    v3: v3.status,
    v3Reasons: v3.reasons,
  };
}

export function replayRoot(root: string, repo: string = HERE) {
  const graded = gradeMeasuredR1Root(root, loadRegistration(repo));
  if (!graded.ok) return { ok: false as const, codes: graded.codes };
  const records = parseRecordLines(readFileSync(join(root, R1_RECORD_FILE), "utf8"));
  if (!records.ok) return { ok: false as const, codes: records.codes };
  const armByRun = new Map(records.value.map((r) => [r.runId, r.arm]));
  const specs = loadSpecs(repo);
  const trials: ReplayedTrial[] = [];
  for (const g of graded.grades) {
    if (armByRun.get(g.runId) !== GATE_ARM) continue;
    const file = join(root, g.runId, `gate-decisions-${g.runId}.jsonl`);
    const recs: GateRecord[] = existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((l) => l.trim() !== "")
          .map((l) => JSON.parse(l) as GateRecord)
      : [];
    const entry = specs.get(g.taskId);
    const evidenceDir = join(root, "gate-evidence", g.runId);
    const decisions = recs.map((r, i) => replayDecision(evidenceDir, entry, r, i + 1));
    const oldAccepted = decisions.some((d) => d.accepted);
    const newAccepted = decisions.some((d) => d.v3 === "verified");
    const list =
      decisions.length === 0
        ? "no-done"
        : oldAccepted
          ? g.status === "pass"
            ? "correct-accept"
            : "miss"
          : g.status === "fail"
            ? "catch"
            : "refused-but-passed";
    trials.push({
      runId: g.runId,
      taskId: g.taskId,
      grader: g.status,
      reader: entry?.spec.reader ?? null,
      decisions,
      oldAccepted,
      newAccepted,
      list,
    });
  }
  return { ok: true as const, trials };
}

/** The rule codes in a version 3 reason list. */
export const rulesOf = (reasons: readonly string[]) => [
  ...new Set(reasons.flatMap((r) => /^unverified \(([A-Z_]+)\)/.exec(r)?.[1] ?? [])),
];

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const root = args.find((a) => a !== "--json");
  if (root === undefined) {
    process.stderr.write("usage: scripts/r1-fail-closed-replay.ts <results root> [--json]\n");
    process.exit(2);
  }
  let r: ReturnType<typeof replayRoot>;
  try {
    r = replayRoot(resolve(root));
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(2);
  }
  if (!r.ok) {
    for (const c of r.codes) process.stdout.write(`REFUSED ${c}\n`);
    process.exit(3);
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(r.trials, null, 2)}\n`);
    process.exit(0);
  }
  const t = r.trials;
  const count = (f: (x: ReplayedTrial) => boolean) => t.filter(f).length;
  const lines = [
    `gate-arm graded trials: ${t.length}`,
    `decisions: ${t.reduce((n, x) => n + x.decisions.length, 0)}, bytes retained: ${t.reduce((n, x) => n + x.decisions.filter((d) => d.bytesRetained).length, 0)}`,
    `v2 replay reproduces the record on every retained decision: ${t.every((x) => x.decisions.every((d) => !d.bytesRetained || d.v2 === d.recorded))}`,
    `catches: ${count((x) => x.list === "catch")}, still not accepted: ${count((x) => x.list === "catch" && !x.newAccepted)}`,
    `misses: ${count((x) => x.list === "miss")}, now not accepted: ${count((x) => x.list === "miss" && !x.newAccepted)}`,
    `correct accepts: ${count((x) => x.list === "correct-accept")}, still accepted: ${count((x) => x.list === "correct-accept" && x.newAccepted)}`,
    `old refusals now accepted (decisions): ${t.reduce((n, x) => n + x.decisions.filter((d) => !d.accepted && d.v3 === "verified").length, 0)}`,
    "",
    "| run | list | grader | recorded | v2 replay | v3 | rules |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const x of t) {
    if (x.decisions.length === 0) continue;
    lines.push(
      `| ${x.runId.slice(7, 15)} | ${x.list} | ${x.grader} | ${x.decisions.map((d) => d.recorded).join(",")} | ${x.decisions.map((d) => d.v2 ?? "-").join(",")} | ${x.decisions.map((d) => d.v3).join(",")} | ${x.decisions.flatMap((d) => rulesOf(d.v3Reasons)).join(" ")} |`,
    );
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}
