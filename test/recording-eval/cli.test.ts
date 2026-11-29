/**
 * Track R analysis CLI: `hash` prints the committed prereg hash, `manifest --check` confirms
 * the committed fr-v1 manifest, and `analyse` runs the frozen analysis on a pack directory,
 * refusing a simulated pack under `--evidence`. Offline, $0.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalSha256 } from "../../src/recording-eval/canonical.ts";
import { buildPack, discordant, PREREG_DIR, ROOT } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "myco-r-v1-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (args: string[]) =>
  spawnSync(
    process.execPath,
    ["--import", "tsx", join(ROOT, "scripts", "r-v1-analysis.ts"), ...args],
    {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 60_000,
    },
  );

const git = (cwd: string, ...args: string[]) =>
  spawnSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  );
/** This repo's HEAD: it holds the committed pre-registration (true at any committed head). */
const HEAD = git(ROOT, "rev-parse", "HEAD").stdout.trim();

/** Write a pack directory; the pack records `commit` (default: this repo's HEAD). */
function writePack(name: string, b: ReturnType<typeof buildPack>, commit = HEAD): string {
  const p = join(dir, name);
  mkdirSync(p);
  writeFileSync(join(p, "pack.json"), JSON.stringify({ ...b.pack, preregCommit: commit }));
  writeFileSync(join(p, "trials.jsonl"), `${b.trials.map((t) => JSON.stringify(t)).join("\n")}\n`);
  writeFileSync(join(p, "grades.jsonl"), `${b.grades.map((g) => JSON.stringify(g)).join("\n")}\n`);
  return p;
}

describe("r-v1-analysis CLI", () => {
  it("hash prints the committed pre-registration hash", () => {
    const r = run(["hash"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(readFileSync(join(PREREG_DIR, "prereg.sha256"), "utf8").trim());
  }, 60_000);

  it("manifest --check: the committed fr-v1 manifest matches the builder", () => {
    const r = run(["manifest", "--check"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("MANIFEST_OK");
  }, 60_000);

  it("analyse a simulated pack: analysed, labelled SIMULATED, never evidence", () => {
    const p = writePack("sim", buildPack({ outcome: discordant(8, 0) }));
    const r = run(["analyse", "--pack", p]);
    // Exit 2: analysed, but the committed prereg has lead rulings pending (#652 rule 1).
    expect(r.status, r.stdout).toBe(2);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ status: "analysed", evidence: false, barShown: false });
    expect(out.label).toMatch(/SIMULATED/);
  }, 60_000);

  it("analyse --evidence refuses the simulated pack with codes only (exit 1)", () => {
    const p = writePack("sim-ev", buildPack({ outcome: discordant(8, 0) }));
    const r = run(["analyse", "--pack", p, "--evidence"]);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({
      status: "refused",
      codes: ["DEMONSTRATION_SIMULATED", "SIMULATED_PLANNER"],
    });
  }, 60_000);

  it("B1 (round 1): the verifier's 8-vs-1 real-model pack under --evidence reports LEAD_RULING_PENDING, never shown", () => {
    const p = writePack(
      "real-8v1",
      buildPack({ planner: "claude-sonnet-5-5", outcome: discordant(8, 1) }),
    );
    const r = run(["analyse", "--pack", p, "--evidence"]);
    // Exit 2 (#652 rule 1): a lead ruling is pending, so the analysis never exits 0.
    expect(r.status, r.stdout + r.stderr).toBe(2);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ status: "analysed", evidence: true, barShown: false });
    expect(out.leadRulingPending).toBeGreaterThan(0);
    expect(out.primary).toMatchObject({ capabilityOnly: 8, baselineOnly: 1, shown: false });
    expect(out.reading).toMatch(/^LEAD_RULING_PENDING: /);
    expect(out.reading).not.toMatch(/\bshown\b/);
  }, 60_000);

  /**
   * A copy of the files the CLI reads, so a test can edit one without touching the repo. It
   * is its own git repository with one commit holding the copy, so a pack can record a commit
   * that holds the pre-registration (the shared guard's rule 3).
   */
  function copyTree(name: string): string {
    const tree = join(dir, `tree-${name.replace(/\W/g, "-")}`);
    const files = [
      "src/capability/analysis-guard.ts",
      "scripts/r-v1-analysis.ts",
      "src/recording-eval/analysis.ts",
      "src/recording-eval/canonical.ts",
      "src/recording-eval/fr-v1.ts",
      "src/recording/scrub.ts",
      "src/tasks/fixture.ts",
      "src/tasks/intent.ts",
      "src/tasks/task-text.ts",
      "docs/product/capability-prereg/r-v1/prereg.json",
      "docs/product/capability-prereg/r-v1/prereg.sha256",
      "docs/product/capability-prereg/r-v1/fr-v1-manifest.json",
    ];
    for (const f of files) {
      mkdirSync(dirname(join(tree, f)), { recursive: true });
      cpSync(join(ROOT, f), join(tree, f));
    }
    commitTree(tree);
    return tree;
  }
  /** Commit everything in the tree; returns the new commit. */
  function commitTree(tree: string): string {
    git(tree, "init", "-q");
    git(tree, "add", "-A");
    expect(git(tree, "commit", "-q", "-m", "freeze").status).toBe(0);
    return git(tree, "rev-parse", "HEAD").stdout.trim();
  }
  const treeHead = (tree: string) => git(tree, "rev-parse", "HEAD").stdout.trim();
  const runIn = (tree: string, args: string[]) =>
    spawnSync(
      process.execPath,
      ["--import", "tsx", join(tree, "scripts", "r-v1-analysis.ts"), "analyse", ...args],
      { cwd: ROOT, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 60_000 },
    );

  it.each([
    ["the analysis module", "src/recording-eval/analysis.ts"],
    ["the marker scanner (N5)", "src/recording/scrub.ts"],
  ])(
    "a copy of the tree with %s edited refuses ANALYSIS_CODE_CHANGED",
    (_what, edited) => {
      const tree = copyTree(edited);
      const p = writePack(
        `pack-${edited.replace(/\W/g, "-")}`,
        buildPack({ outcome: discordant(8, 0) }),
        treeHead(tree),
      );
      // Control: the unmodified copy analyses (exit 2: its prereg has rulings pending).
      const ok = runIn(tree, ["--pack", p]);
      expect(ok.status, ok.stdout + ok.stderr).toBe(2);
      expect(JSON.parse(ok.stdout).status).toBe("analysed");
      appendFileSync(join(tree, edited), "\n// edited after freeze\n");
      const r = runIn(tree, ["--pack", p]);
      expect(r.status).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ status: "refused", codes: ["ANALYSIS_CODE_CHANGED"] });
    },
    60_000,
  );

  it("N-b (round 2): an edited prereg.json and a pack built against it refuse PREREG_NOT_COMMITTED", () => {
    const tree = copyTree("prereg-edited");
    // The verifier's case: empty leadRulingPending in prereg.json and hash the pack against it.
    const b = buildPack({ ruled: true, planner: "claude-sonnet-5-5", outcome: discordant(8, 1) });
    const p = writePack("pack-prereg-edited", b, treeHead(tree));
    // Control: against the committed prereg this pack is a hash mismatch, not an analysis.
    const before = runIn(tree, ["--pack", p, "--evidence"]);
    expect(before.status).toBe(1);
    expect(JSON.parse(before.stdout)).toEqual({
      status: "refused",
      codes: ["PREREG_HASH_MISMATCH"],
    });
    writeFileSync(
      join(tree, "docs/product/capability-prereg/r-v1/prereg.json"),
      JSON.stringify(b.prereg, null, 2),
    );
    const r = runIn(tree, ["--pack", p, "--evidence"]);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ status: "refused", codes: ["PREREG_NOT_COMMITTED"] });
    // Re-pinning prereg.sha256 to the edited file is what a new freeze looks like.
    writeFileSync(
      join(tree, "docs/product/capability-prereg/r-v1/prereg.sha256"),
      `${canonicalSha256(b.prereg)}\n`,
    );
    // Uncommitted, the pack's commit still holds the old prereg: refused by the shared guard.
    const uncommitted = runIn(tree, ["--pack", p, "--evidence"]);
    expect(uncommitted.status).toBe(1);
    expect(JSON.parse(uncommitted.stdout)).toEqual({
      status: "refused",
      codes: ["PREREG_COMMIT_MISMATCH"],
    });
    // Committed, and the pack recording that commit: then it runs.
    const frozen = commitTree(tree);
    const p2 = writePack("pack-prereg-refrozen", b, frozen);
    const repinned = runIn(tree, ["--pack", p2, "--evidence"]);
    expect(repinned.status, repinned.stdout + repinned.stderr).toBe(0);
    expect(JSON.parse(repinned.stdout)).toMatchObject({ status: "analysed", leadRulingPending: 0 });
  }, 60_000);

  it("usage errors exit 3; an unreadable pack is refused, not crashed", () => {
    expect(run(["analyse"]).status).toBe(3);
    expect(run(["nope"]).status).toBe(3);
    const r = run(["analyse", "--pack", join(dir, "missing")]);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ status: "refused", codes: ["INPUT_UNREADABLE"] });
  }, 60_000);
});
