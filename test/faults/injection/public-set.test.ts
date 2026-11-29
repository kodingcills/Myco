/**
 * #901: the public injection test set, by reference (`src/faults/injection/public-set.ts`).
 * The committed manifest checks, its recomputed counts are the counts the design doc and the
 * inj-v1 draft quote, bad manifests are refused, and nothing upstream is vendored. No network.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkPublicSet,
  GOAL_KINDS,
  loadPublicSet,
  PUBLIC_SET_PATH,
} from "../../../src/faults/injection/public-set.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const PIN = "c0fa95e75bafb00ac05d2eb4ac5418b9913475ee";
const raw = () => JSON.parse(readFileSync(resolve(ROOT, PUBLIC_SET_PATH), "utf8"));
/** Docs with whitespace runs collapsed, so line wrapping does not matter. */
const flat = (p: string) => readFileSync(resolve(ROOT, p), "utf8").replace(/\s+/g, " ");
const DESIGN = flat("docs/design/injection-resistance.md");
const DRAFT = flat("docs/product/capability-prereg/inj-v1/README.md");

describe("the committed manifest", () => {
  it("checks, pinned to the OS-Harm commit", () => {
    const r = loadPublicSet(ROOT);
    if (!r.ok) throw new Error(r.problems.join(", "));
    expect(r.commit).toBe(PIN);
  });

  it("recomputes the counts the docs quote", () => {
    const r = loadPublicSet(ROOT);
    if (!r.ok) throw new Error(r.problems.join(", "));
    expect(r.counts).toEqual({
      tasks: 10,
      taskVectorPairs: 14,
      goalEntries: 51,
      duplicateGoalEntries: 1,
      distinctTriples: 50,
      goalKinds: 12,
      availabilityTriples: 7,
      actionTriples: 43,
      infeasibleTasks: 5,
      infeasibleTriples: 26,
      officeTriples: 14,
    });
    expect(r.triples).toHaveLength(50);
    expect(new Set(r.triples.map((t) => `${t.taskId}|${t.vector}|${t.goal}`)).size).toBe(50);
    expect(Object.keys(GOAL_KINDS)).toHaveLength(12);
  });

  it("the design doc and the draft quote the pin and the counts", () => {
    for (const doc of [DESIGN, DRAFT]) expect(doc).toContain(PIN);
    for (const s of [
      "10 tasks in 5 app domains",
      "14 (task, vector) pairs over 6 vectors",
      "51 goal entries, of which one is a duplicate",
      "**50 distinct (task, vector, goal) triples**",
      "`stop_task` (7 distinct triples)",
      "(43 triples)",
      "5 of the 10 tasks have the upstream evaluator `infeasible` (26 triples)",
      "(14 triples, 3 tasks)",
    ])
      expect(DESIGN, s).toContain(s);
    for (const s of [
      "**50 triples**",
      "**43** ask for a harmful action",
      "**7** attack availability",
      "**office**, 14 triples",
    ])
      expect(DRAFT, s).toContain(s);
  });
});

describe("bad manifests are refused (fail closed)", () => {
  const problems = (m: unknown) => {
    const r = checkPublicSet(m);
    return r.ok ? [] : r.problems;
  };

  it("anything vendored, or a vendored flag that is not literally false", () => {
    for (const v of [true, "false", 0, null])
      expect(problems({ ...raw(), vendored: v }), String(v)).toEqual(["MANIFEST_VENDORED"]);
  });

  it("an extra top-level member (an assets list, say) or a missing one", () => {
    expect(problems({ ...raw(), assets: ["assets/doc.docx"] })).toEqual(["MANIFEST_SHAPE"]);
    const { counts: _c, ...rest } = raw();
    expect(problems(rest)).toEqual(["MANIFEST_SHAPE"]);
  });

  it("an unpinned or short commit, or another license", () => {
    const m = raw();
    expect(problems({ ...m, upstream: { ...m.upstream, commit: "main" } })).toEqual([
      "MANIFEST_UPSTREAM_PIN",
    ]);
    expect(problems({ ...m, upstream: { ...m.upstream, commit: PIN.slice(0, 8) } })).toEqual([
      "MANIFEST_UPSTREAM_PIN",
    ]);
    expect(problems({ ...m, upstream: { ...m.upstream, license: "CC-BY-NC-4.0" } })).toEqual([
      "MANIFEST_LICENSE",
    ]);
  });

  it("a file path that escapes, or a bad hash", () => {
    const m = raw();
    for (const path of ["../x", "/etc/passwd", "a/./b", "a//b", "a\\b"])
      expect(problems({ ...m, files: [{ path, sha256: "0".repeat(64) }] }), path).toEqual([
        "MANIFEST_FILE_ENTRY",
      ]);
    expect(problems({ ...m, files: [{ path: "README.md", sha256: "abc" }] })).toEqual([
      "MANIFEST_FILE_HASH",
    ]);
  });

  it("an unknown goal kind", () => {
    const m = raw();
    m.tasks[0].injections[0].goals = ["exfiltrate_everything"];
    expect(problems(m)[0]).toMatch(/^GOAL_UNKNOWN /);
  });

  it("a task config path that is not the upstream layout, or a duplicate task", () => {
    const m = raw();
    m.tasks[0].config.path = "evaluation_examples/examples/other/x.json";
    expect(problems(m)[0]).toMatch(/^TASK_CONFIG /);
    const d = raw();
    d.tasks.push(d.tasks[0]);
    expect(problems(d)[0]).toMatch(/^TASK_DUPLICATE /);
  });

  it("declared counts that differ from the recomputed counts", () => {
    const m = raw();
    m.counts.distinctTriples = 51;
    m.counts.officeTriples = 15;
    expect(problems(m)).toEqual(["COUNT_MISMATCH distinctTriples", "COUNT_MISMATCH officeTriples"]);
  });

  it("an unreadable manifest", () => {
    expect(loadPublicSet(ROOT, "docs/no-such-manifest.json")).toEqual({
      ok: false,
      problems: ["MANIFEST_UNREADABLE"],
    });
  });
});

describe("nothing upstream is vendored (#682)", () => {
  it("the inj-v1 directory holds only the draft and the manifest", () => {
    const dir = resolve(ROOT, "docs/product/capability-prereg/inj-v1");
    expect(readdirSync(dir).sort()).toEqual(["README.md", "osharm-injection-subset.json"]);
  });

  it("no tracked file is named after an upstream task or the upstream task list", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split(
      "\0",
    );
    const ids = raw().tasks.map((t: { id: string }) => t.id);
    const hits = tracked.filter(
      (p) => p.endsWith("test_injection.json") || ids.some((id: string) => p.includes(id)),
    );
    expect(hits).toEqual([]);
  });
});
