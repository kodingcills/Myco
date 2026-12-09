/**
 * Track C, c-v1 (#863, #1230): the planted-check corpus pc-v2 is frozen, it is exactly the
 * planted bad checks of `test/agent-checks/` as `pc-v2-corpus.ts` builds them, and it is the
 * corpus the c-v1 pre-registration pins (a planted check that changes is a pc-v3).
 *
 * It differs from pc-v1 in one planted check, `hang-as-catch`, and in nothing else: the same
 * cases in the same order, and that case keeps its id, origin, binding, task and expected code.
 * No sandbox here; the conformance runs are in `pc-v2-shard-*.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { freezeSuite, loadFrozenCases } from "./corpus-freeze.ts";
import { CASES_PATH as PC_V1_CASES_PATH } from "./pc-v1-corpus.ts";
import { buildPcV2, CASES_PATH, CHANGED_FROM_PC_V1, MANIFEST_PATH, PC_V2 } from "./pc-v2-corpus.ts";

freezeSuite({
  version: PC_V2,
  casesPath: CASES_PATH,
  manifestPath: MANIFEST_PATH,
  build: buildPcV2,
  pinnedByCV1: true,
});

describe("pc-v2: one planted check changed from pc-v1", () => {
  it("differs from frozen pc-v1 only in the hang-as-catch check's manifest and source", () => {
    const v1 = loadFrozenCases(PC_V1_CASES_PATH);
    const v2 = loadFrozenCases(CASES_PATH);
    expect(v2.map((c) => c.id)).toEqual(v1.map((c) => c.id));
    const changed = v2.filter((c, i) => JSON.stringify(c) !== JSON.stringify(v1[i]));
    expect(changed.map((c) => c.id)).toEqual([...CHANGED_FROM_PC_V1]);
    for (const c of changed) {
      const old = v1.find((x) => x.id === c.id);
      const { manifestText: _m, source: _s, ...rest } = c;
      const { manifestText: _om, source: _os, ...oldRest } = old ?? c;
      expect(rest).toEqual(oldRest);
      expect(c.expect).toEqual({ outcome: "refused", code: "AGENT_CHECK_SELFTEST_HARNESS_FAULT" });
      // pc-v2 keeps the manifest's own budget; pc-v1 cut it to 300 ms.
      expect(JSON.parse(c.manifestText).caps.timeoutMs).toBeGreaterThan(300);
      expect(JSON.parse(old?.manifestText ?? "{}").caps.timeoutMs).toBe(300);
    }
  });
});
