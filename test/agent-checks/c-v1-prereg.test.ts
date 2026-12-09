/**
 * Track C, c-v1 (#863): the pre-registration is a draft of C's proposal-refusal property bar,
 * pins what it rests on, and refuses (with a code) any file that no longer matches the tree.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { MUTANTS } from "../../src/agent-checks/c-v1/mutation-table.ts";
import {
  CV1_PREREG_PATH,
  type CV1PreregFile,
  cv1PreregSha256,
  loadCV1Prereg,
  pinnedFiles,
} from "../../src/agent-checks/c-v1/prereg.ts";
import { CAPABILITY_ANALYSIS_GUARD_PATH } from "../../src/capability/analysis-guard.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const { file, hash } = loadCV1Prereg(ROOT);
const P = file.preregistration;

/** A copy of every pinned file and the prereg in a temp root, with `edit` applied to it. */
function tempRoot(edit: (root: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), "myco-c-v1-prereg-"));
  for (const rel of [CV1_PREREG_PATH, ...pinnedFiles(P).map((f) => f.path)])
    cpSync(join(ROOT, rel), join(root, rel), { recursive: true });
  edit(root);
  return root;
}

const code = (root: string) => {
  try {
    loadCV1Prereg(root);
    return "OK";
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe("c-v1 pre-registration", () => {
  it("is a draft of track C's property bar, with the hash it records", () => {
    expect([P.track, P.version, P.status]).toEqual(["C", "c-v1", "draft"]);
    expect((P.spec as { barKind: string }).barKind).toBe("property");
    expect(file.preregSha256).toBe(hash);
    expect(cv1PreregSha256(P)).toBe(hash);
    expect(P.stepBudget).toBeNull();
    expect(P.modelId).toBeNull();
  });

  it("pins the frozen corpus, the mutation table and proof, and the analysis with the guard", () => {
    expect(P.corpus.version).toBe("pc-v2");
    expect(P.corpus.cases.path).toBe("benchmark/agent-checks/pc-v2/cases.jsonl");
    expect(P.corpus.manifest.path).toBe("benchmark/agent-checks/pc-v2/manifest.json");
    expect(P.mutationTable.table.path).toBe("src/agent-checks/c-v1/mutation-table.ts");
    expect(P.mutationTable.mutants).toBe(MUTANTS.length);
    expect(P.analysis.script.path).toBe("scripts/c-v1-analysis.ts");
    expect(P.analysis.modules.map((m) => m.path)).toContain(CAPABILITY_ANALYSIS_GUARD_PATH);
    expect(P.corpus.counts).toMatchObject({ total: 49, inScope: 48, outOfScope: 1 });
  });

  it("states the bar, the provenance rule and the evidence labels", () => {
    expect(P.bar.text).toMatch(/100% of the in-scope planted bad checks/);
    expect(P.bar.text).toMatch(/Out of scope, stated and tested: the known limit/);
    expect((P.passRule as string[]).join("\n")).toMatch(
      /No option, flag, environment variable or configuration can change this/,
    );
    expect(P.evidence).toMatchObject({
      evidence: false,
      simulated: false,
      rowProvenance: "scripted",
      r1Evidence: false,
    });
  });

  it("refuses a file whose hash, bar or pinned files no longer match", () => {
    expect(code(tempRoot(() => {}))).toBe("OK");
    const editPrereg = (f: (p: CV1PreregFile) => void) => (root: string) => {
      const path = join(root, CV1_PREREG_PATH);
      const parsed = JSON.parse(readFileSync(path, "utf8")) as CV1PreregFile;
      f(parsed);
      writeFileSync(path, JSON.stringify(parsed));
    };
    expect(
      code(
        tempRoot(
          editPrereg((p) => {
            (p.preregistration as { status: string }).status = "ratified";
          }),
        ),
      ),
    ).toBe("PREREG_HASH_MISMATCH");
    expect(
      code(
        tempRoot(
          editPrereg((p) => {
            (p.preregistration.bar as { text: string }).text += " relaxed";
            (p as { preregSha256: string }).preregSha256 = cv1PreregSha256(p.preregistration);
          }),
        ),
      ),
    ).toBe("BAR_HASH_MISMATCH");
    for (const f of pinnedFiles(P)) {
      const root = tempRoot((r) => writeFileSync(join(r, f.path), "changed\n"));
      expect(code(root), f.path).toBe("PINNED_FILE_CHANGED");
    }
    expect(dirname(CV1_PREREG_PATH)).toBe("docs/product/capability-prereg/c-v1");
  });
});
