/**
 * The required `check` jobs' timeouts and the macOS shard layout (#747, #757).
 *
 * #747 step 1 (#758) raised the unsharded macOS `check` job to 25 minutes: on plain main
 * it took 11-14 min and was cancelled at the old 15-min limit. Step 2 (#757) splits the
 * macOS work over `check-macos-shard` (two runners) and reports the required name
 * `check (macos-latest)` from `check-macos`, so every job is back on a plain integer:
 * 35 for `check (ubuntu-latest)` (#1029 raised it to 25 so the pc-v1 R5 shards fit under
 * that required check, lead ruling 2026-11-30, option 1; #1268 raised it to 35 after main's
 * runs took 1169-1481 s against the 1500 s limit and passing PRs were cancelled at 25,
 * outer-loop ruling 2026-12-10), 5 for the reporting job, which only reads a
 * result, and 35 for each macOS shard (#1000 raised it to 25 after contended shards ran
 * past 15 and were cancelled; #1238 part 1 raised it to 35 after shard 2 on main ran
 * 22-25 min and timed out at 25). This pins those values, the matrices that produce the required
 * names, and the shard count against the `--shard` the test step passes. The workflow
 * logic itself (partition, step equality, aggregation) is executed in
 * test/ci-hygiene/test_ci_plan.py.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "..");
const CI = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");

/** The lines of top-level job `key` under `jobs:`, up to the next job key. */
function jobByKey(workflow: string, key: string): string {
  const lines = workflow.split(/\r?\n/);
  const start = lines.indexOf(`  ${key}:`);
  if (start === -1) throw new Error(`no job with key "${key}"`);
  let end = start + 1;
  while (end < lines.length && !/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[end] as string)) end++;
  return lines.slice(start, end).join("\n");
}

/** The job-level `timeout-minutes` value (4-space indent), or throws if absent or repeated. */
function jobTimeout(job: string): string {
  const hits = [...job.matchAll(/^ {4}timeout-minutes: (.+)$/gm)].map((m) =>
    (m[1] as string).trim(),
  );
  if (hits.length !== 1)
    throw new Error(`expected one job-level timeout-minutes, found ${hits.length}`);
  return hits[0] as string;
}

/** A plain positive integer timeout. Anything else (an expression included) throws. */
function minutes(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`unrecognised timeout-minutes: ${value}`);
  return Number(value);
}

/** The single-line value of a job-level key (4-space indent), or throws. */
function jobField(job: string, key: string): string {
  const hits = [...job.matchAll(new RegExp(`^ {4}${key}: (.+)$`, "gm"))];
  if (hits.length !== 1) throw new Error(`expected one ${key}, found ${hits.length}`);
  return ((hits[0] as RegExpMatchArray)[1] as string).trim();
}

/** A GitHub Actions expression `${{ body }}`, built so the source has no `${` in a plain string. */
const gha = (body: string) => `\${{ ${body} }}`;

describe("required check jobs: names and timeouts (#747, #757)", () => {
  const ubuntu = jobByKey(CI, "check");
  const shards = jobByKey(CI, "check-macos-shard");
  const macos = jobByKey(CI, "check-macos");

  it("`check` is ubuntu only and reports `check (ubuntu-latest)` with 35 minutes (#1268)", () => {
    expect(ubuntu).toMatch(/^ {8}os: \[ubuntu-latest\]$/m);
    expect(jobField(ubuntu, "runs-on")).toBe(gha("matrix.os"));
    expect(ubuntu).not.toMatch(/^ {4}name:/m);
    expect(minutes(jobTimeout(ubuntu))).toBe(35);
  });

  it("the ubuntu timeout's comment gives #1268's reason: main's run times near the old limit", () => {
    const lines = ubuntu.split("\n");
    const at = lines.findIndex((l) => /^ {4}timeout-minutes:/.test(l));
    const above = lines.slice(Math.max(0, at - 8), at).join("\n");
    expect(above).toContain("#1268");
    expect(above).toMatch(/1169-1481 s/);
    expect(above).toMatch(/1500 s/);
    expect(above).toContain("#1029");
  });

  it("`check-macos` reports `check (macos-latest)` from the shards, on an ubuntu runner, with 5", () => {
    expect(jobField(macos, "name")).toBe(`check (${gha("matrix.os")})`);
    expect(macos).toMatch(/^ {8}os: \[macos-latest\]$/m);
    expect(jobField(macos, "needs")).toBe("[plan, check-macos-shard]");
    expect(jobField(macos, "runs-on")).toBe("ubuntu-latest");
    expect(minutes(jobTimeout(macos))).toBe(5);
  });

  it("each macOS shard has 35 minutes (#1238), and the shard count matches --shard", () => {
    expect(minutes(jobTimeout(shards))).toBe(35);
    expect(jobField(shards, "runs-on")).toBe("macos-latest");
    expect(jobField(shards, "name")).toBe(`check shard ${gha("matrix.shard")}/2 (macos-latest)`);
    expect(shards).toMatch(/^ {8}shard: \[1, 2\]$/m);
    expect(shards).toMatch(/^ {6}SHARDS: 2$/m);
    expect(shards).toContain('--shard "$SHARD/$SHARDS"');
  });

  it("documents the reasons next to the timeouts, pointing at #747, #757 and #1029", () => {
    for (const [job, refs] of [
      [ubuntu, ["#747", "#757", "#1029"]],
      [shards, ["#747", "#1000", "#1238"]],
    ] as const) {
      const lines = job.split("\n");
      const at = lines.findIndex((l) => /^ {4}timeout-minutes:/.test(l));
      const above = lines.slice(Math.max(0, at - 6), at).join("\n");
      for (const ref of refs) expect(above).toContain(ref);
    }
    // #1000: no comment may still say the shards share `check`'s 15.
    expect(CI).not.toMatch(/shards below have the same 15/);
  });

  it("cites only #972 as a shard limit hit; #842's shard never got a runner (#1003 B1)", () => {
    const lines = shards.split("\n");
    const at = lines.findIndex((l) => /^ {4}timeout-minutes:/.test(l));
    const above = lines.slice(Math.max(0, at - 6), at).join("\n");
    expect(above).toContain("#972");
    expect(above).not.toContain("#842");
  });

  it("records the limit hits correctly (twice on #711, not three times) and no stale 25-minute macOS claim", () => {
    expect(CI).toContain("(once on main, twice on #711)");
    expect(CI).not.toMatch(/three times on #711/);
    expect(CI).not.toMatch(/macOS gets\s*#?\s*25/);
  });
});

describe("docs/ci.md states the job timeouts and the reason for the shard value (#1000)", () => {
  const doc = readFileSync(join(REPO, "docs/ci.md"), "utf8");
  const section = doc.slice(doc.indexOf("## Job timeouts"), doc.indexOf("## macOS check shards"));

  it("names 35 for ubuntu (#1029, #1268) and 35 for each macOS shard, with the contention reason", () => {
    expect(section).toContain("`check (ubuntu-latest)` has `timeout-minutes: 35`");
    expect(section).not.toContain("`check (ubuntu-latest)` has `timeout-minutes: 25`");
    expect(section).toContain("#1029");
    expect(section).toContain("#1268");
    expect(section).toMatch(/1169-1481 s/);
    expect(section).toMatch(/pc-v1 R5 shards/);
    expect(section).toContain("each macOS check shard has 35");
    expect(section).not.toContain("each macOS check shard has 25");
    expect(section).toContain("#1000");
    expect(section).toContain("#1238");
    expect(section).toMatch(/contended macOS runners/);
    expect(section).not.toMatch(/each macOS check shard have `timeout-minutes: 15`/);
  });

  it("cites #972 (run 46440708155) as the evidence, not #842's queue cancellation (#1003 B1)", () => {
    expect(section).toMatch(/#972\s+\(run 46440708155\)/);
    expect(section).not.toContain("#842");
    expect(section).not.toContain("46455382660");
  });
});

describe("check job timeout helpers", () => {
  it("accepts plain integers only", () => {
    expect(minutes("15")).toBe(15);
    for (const bad of [`\${{ matrix.os == 'macos-latest' && 25 || 15 }}`, "0", "15.5", "", "015"]) {
      expect(() => minutes(bad), bad).toThrow(/unrecognised/);
    }
  });

  it("finds the job by key, its single job-level timeout and fields", () => {
    const wf =
      "jobs:\n  a:\n    name: A\n    timeout-minutes: 5\n    steps:\n      - run: x\n        timeout-minutes: 9\n  b:\n    run: y\n";
    expect(jobTimeout(jobByKey(wf, "a"))).toBe("5");
    expect(jobField(jobByKey(wf, "a"), "name")).toBe("A");
    expect(() => jobTimeout(jobByKey(wf, "b"))).toThrow(/found 0/);
    expect(() => jobField(jobByKey(wf, "b"), "name")).toThrow(/found 0/);
    expect(() => jobByKey(wf, "c")).toThrow(/no job/);
  });
});
