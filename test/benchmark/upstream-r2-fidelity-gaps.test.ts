/**
 * R2 draft open item 7 (#1308): the fidelity-gap tooling as the draft records it. Pins the
 * implementation files' SHA-256 (G1/G2 keeper, G4 driver, wrapper, launcher and config-dir
 * script), the G4 rewording under lead ruling outer-20261214T0300Z-fresh-g4 (the defect it cites,
 * the old wording kept verbatim), the G1 and G2 readings the ruling kept, the registered getter
 * types against the keeper's, and item 7's state: G4 done, G1 and G2 implemented but not wired
 * into the runner (a freeze precondition), G6 vacuous. The behaviour itself is tested in
 * test/benchmark/r2-scored-keep.test.ts, test/benchmark/r2-claude-config.test.ts and the R2 G4
 * blocks of test/benchmark/r1-evidence-drive-linux-runner.test.ts.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const sha = (rel: string) =>
  createHash("sha256")
    .update(readFileSync(join(ROOT, rel)))
    .digest("hex");
type Obj = Record<string, unknown>;

const DRAFT = JSON.parse(read("docs/benchmark/upstream/r2-public-prereg-draft-v1.json")) as Obj;
const MD = read("docs/benchmark/upstream/r2-public-prereg-draft-v1.md");
const gap = (g: string) => (DRAFT.fidelityGapControls as Obj[]).find((x) => x.gap === g) as Obj;
const RULING = "outer-20261214T0300Z-fresh-g4";
const RULING_URL = "issuecomment-7686136444";
const DEFECT_URL = "issuecomment-7685480063";
const OLD_G4 =
  "Each trial gets a fresh, empty Claude config directory created by the driver for that run only, never shared and never reused; the stamp records that it was empty at launch and removed at the end. The results root is mounted read-only into the runner except the run's own directory.";

describe("R2 item 7: fidelity-gap tooling pinned in the draft", () => {
  it("pins the G1/G2 keeper and every G4 implementation file by SHA-256", () => {
    for (const g of ["G1", "G2"]) {
      const impl = gap(g).implementation as Obj;
      // Runner side, beside hf_asset_pin.py: it names the evaluator, so it may never sit in the
      // agent's route directory (#954's independence guard in osworld-claude-code.test.ts).
      expect(impl.module).toBe("src/benchmark/upstream/myco_r2_scored.py");
      expect(sha(impl.module as string), g).toBe(impl.moduleSha256);
    }
    const files = (gap("G4").implementation as Obj).files as Record<string, string>;
    expect(Object.keys(files).sort()).toEqual([
      "scripts/r1-evidence-drive.sh",
      "scripts/r1-launch.ts",
      "scripts/r1-runner-docker.sh",
      "scripts/r2-claude-config.sh",
      "src/benchmark/upstream/launch.ts",
    ]);
    for (const [rel, digest] of Object.entries(files)) expect(sha(rel), rel).toBe(digest);
  });

  it("rewords G4 as ruled, citing the defect found and keeping the old wording", () => {
    const g4 = gap("G4");
    const control = g4.control as string;
    for (const phrase of [
      "fresh Claude config directory created by the driver for that trial only, never shared and never reused",
      "At launch its only entry is the login file, which the driver script copies in (cp, mode 600)",
      "no agent reads, prints or hashes the login file's contents",
      "The stamp records the directory's entry names at launch (exactly that one login file) and that the directory was removed at the end",
      "no digest, size or content of the login file goes into any stamp, manifest or public artifact",
      "Trials run one at a time",
      "copies it back atomically over the operator's master copy (a temp file, then a rename)",
      "PAID_ROUTE_ENV keeps refusing every token variable, CLAUDE_CODE_OAUTH_TOKEN included",
      "The results root is mounted read-only into the runner except the run's own directory",
    ])
      expect(control, phrase).toContain(phrase);
    expect(control).not.toMatch(/fresh, empty/);
    const reworded = g4.reworded as Obj;
    expect(reworded.ruling).toContain(RULING);
    expect(reworded.ruling).toContain(RULING_URL);
    expect(reworded.defectFound).toContain(DEFECT_URL);
    expect(reworded.defectFound).toContain("2026-12-14T02:22:47Z");
    expect(reworded.was).toBe(OLD_G4);
    expect(g4.state).toMatch(/^Implemented and pinned/);
  });

  it("records the G1 and G2 readings the ruling kept", () => {
    const g1 = gap("G1").readings as Obj;
    expect(g1.runStamp).toContain("<run>/osworld-scored/manifest.json");
    expect(g1.runStamp).toContain("The sealed run stamp is left untouched");
    expect(g1.getterIndex).toMatch(/^result-<i> or expected-<i>/);
    const g2 = gap("G2").readings as Obj;
    expect(g2.afterRewrite).toContain("sort_keys=True");
    expect(g2.afterRewrite).toContain("encoded UTF-8");
  });

  it("registers exactly the getter types the keeper keeps", () => {
    const kept = Object.keys(gap("G1").keptValueByGetter as Obj).sort();
    const src = read("src/benchmark/upstream/myco_r2_scored.py");
    const tuple = /KEPT_VALUE = \(([^)]*)\)/.exec(src)?.[1] ?? "";
    const types = [...tuple.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
    expect(types).toEqual(kept);
    expect(kept).toHaveLength(10);
  });

  it("keeps item 7 open with G4 done, G1 and G2 implemented but not wired, and the wiring a freeze precondition", () => {
    const item7 = (DRAFT.openItems as Obj[]).find((i) => i.item === 7) as Obj;
    expect(item7.status).toBe("open");
    const progress = item7.progress as Record<string, string>;
    expect(Object.keys(progress)).toEqual(["G1", "G2", "G4", "G6", "wiring"]);
    expect(progress.G4).toMatch(/^Done/);
    expect(progress.G1).toMatch(/Open: wiring it into the runner/);
    expect(progress.G2).toMatch(/Open: wiring it into the runner/);
    expect(progress.G6).toMatch(/^Vacuous/);
    expect(item7.ruling).toContain(RULING);
    expect(
      (DRAFT.freezePreconditions as string[]).some(
        (p) => p.includes("myco_r2_scored.py") && p.includes("osworld-scored/manifest.json"),
      ),
    ).toBe(true);
    expect(MD).toContain("## Fidelity gap tooling (item 7)");
    expect(MD).toContain("7. **Open.** G1 (every getter type in the chosen set)");
    expect(MD).toContain(RULING);
  });
});
