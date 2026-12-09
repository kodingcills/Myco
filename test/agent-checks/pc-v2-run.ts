/**
 * Track C, c-v1 (#863, #1230): the conformance run of the FROZEN planted-check corpus pc-v2, the
 * corpus c-v1 pins (pc-v1 stays frozen and is no longer run: its `hang-as-catch` case timed out
 * its own controls on a loaded runner, #1230). Each case
 * of `benchmark/agent-checks/pc-v2/cases.jsonl` (not the builder's output: the frozen file) is
 * written out as a check directory and proposed through `proposeAgentCheck`, exactly as an agent
 * would propose it, and must end the way the corpus says:
 *  - refused, with its expected refusal code (and, where the corpus says so, after R5 passed);
 *  - the control accepted only after R5 passed for every claim, and its signal advisory;
 *  - the known limit (out of scope) accepted, then telling its recorded lie on its recorded
 *    document, still advisory and never evidence.
 * The cases are split over three shard files (case k runs in shard k mod 3) so the sandboxed
 * proposals run in parallel. A test is named `pc-v2 <case id>`; the c-v1 mutation table names
 * these tests as killers.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { proposeAgentCheck, runAgentCheck } from "../../src/agent-checks/check.ts";
import {
  AGENT_CHECK_EVIDENCE_CLASS,
  AGENT_CHECK_SIGNAL_KIND,
  carriesAgentCheckSignal,
} from "../../src/agent-checks/label.ts";
import { tempDir } from "../plugins/helpers.ts";
import { cleanupPlugins } from "./helpers.ts";
import { EXACT_CSV, type PlantedCase, sha256 } from "./pc-v1-corpus.ts";
import { CASES_PATH, MANIFEST_PATH } from "./pc-v2-corpus.ts";

export const SHARDS = 3;
const T = 240_000;
const ROOT = resolve(import.meta.dirname, "..", "..");

/** The frozen corpus, refused unless its SHA-256 is the one the corpus manifest records. */
export function frozenCases(): PlantedCase[] {
  const text = readFileSync(join(ROOT, CASES_PATH), "utf8");
  const manifest = JSON.parse(readFileSync(join(ROOT, MANIFEST_PATH), "utf8")) as {
    cases: { sha256: string };
  };
  if (sha256(text) !== manifest.cases.sha256)
    throw new Error("pc-v2: cases.jsonl is not the frozen corpus");
  return text
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as PlantedCase);
}

/** The shard (file `pc-v2-shard-<k+1>.test.ts`) that runs the case at `index`. */
export const shardOf = (index: number): number => index % SHARDS;

function checkDir(c: PlantedCase): string {
  const dir = tempDir("myco-pc-v2-");
  writeFileSync(join(dir, "myco-plugin.json"), c.manifestText);
  writeFileSync(join(dir, c.entry), c.source);
  return dir;
}

const csvDoc = (text: string) => ({
  fileName: "sheet.csv",
  bytes: new TextEncoder().encode(text),
});

/** One case, end to end. */
function conform(c: PlantedCase): void {
  const r = proposeAgentCheck(checkDir(c), c.binding as never, c.task as never);
  if (c.expect.outcome === "refused") {
    expect(r.ok ? "accepted" : r.code).toBe(c.expect.code);
    if (!r.ok && c.expect.selftestPass === true) expect(r.selftest?.pass).toBe(true);
    // A refusal is a code only; nothing of it is a signal.
    if (!r.ok) expect(carriesAgentCheckSignal(r)).toBe(false);
    return;
  }
  if (!r.ok) throw new Error(`refused: ${r.code} ${r.reasons.join("; ")}`);
  // Accepted only after R5 passed for every claim, over the host's cases.
  const st = r.check.provenance.selftest;
  expect(st.pass).toBe(true);
  expect(st.caughtClaimed).toBe(st.runsClaimed);
  expect(st.runsClaimed).toBeGreaterThan(0);
  const [doc, intent, want] =
    c.limit === undefined
      ? [csvDoc(EXACT_CSV), (c.task as { intent: unknown }).intent, { status: "verified" }]
      : [csvDoc(c.limit.csv), c.limit.intent, c.limit.signal];
  const s = runAgentCheck(r.check, c.binding as never, doc, intent);
  expect(s).toMatchObject({ ...want, codeSource: "check" });
  // Whatever it says, it is advisory, never evidence, and labelled so.
  expect([s.kind, s.advisory, s.r1Evidence, s.evidenceClass]).toEqual([
    AGENT_CHECK_SIGNAL_KIND,
    true,
    false,
    AGENT_CHECK_EVIDENCE_CLASS,
  ]);
  expect(carriesAgentCheckSignal(s)).toBe(true);
}

/** Register the conformance tests of one shard. */
export function conformanceShard(shard: number): void {
  afterAll(cleanupPlugins);
  const cases = frozenCases();
  describe(`pc-v2 conformance, shard ${shard + 1} of ${SHARDS}`, () => {
    cases.forEach((c, i) => {
      if (shardOf(i) !== shard) return;
      it(`pc-v2 ${c.id}`, () => conform(c), T);
    });
  });
}
