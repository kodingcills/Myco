/**
 * The `.gitleaksignore` policy (#599 item 5; lead ruling 2026-11-27 02:18Z; docs/ci.md, "Secret
 * scan: a false positive in a PR commit"): the file lists only exact, verified test-fixture
 * fingerprints, `<40-hex commit>:test/<path>:<rule id>:<line>`, each block under a `#` comment
 * that says why. No wildcard, no path outside `test/`, no bare rule or path entry, no duplicate.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

/** One exact fingerprint of a finding in a test fixture. */
const FINGERPRINT = /^[0-9a-f]{40}:test\/[A-Za-z0-9._/-]+:[a-z0-9-]+:[1-9][0-9]*$/;

/** The policy problems of a `.gitleaksignore` text (empty = it follows the policy). */
function policyProblems(text: string): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  let commented = false;
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    const at = `line ${i + 1}`;
    if (line === "") {
      commented = false;
      continue;
    }
    if (line.startsWith("#")) {
      commented = true;
      continue;
    }
    if (!FINGERPRINT.test(line)) problems.push(`${at}: not an exact test-fixture fingerprint`);
    else if (line.split(":")[1]?.split("/").includes("..") === true)
      problems.push(`${at}: path leaves test/`);
    if (!commented) problems.push(`${at}: no comment block above`);
    if (seen.has(line)) problems.push(`${at}: duplicate`);
    seen.add(line);
  }
  return problems;
}

const SHA = "a".repeat(40);

describe(".gitleaksignore follows the false-positive policy", () => {
  it("the committed file lists only commented, exact test-fixture fingerprints", () => {
    const text = readFileSync(join(ROOT, ".gitleaksignore"), "utf8");
    expect(policyProblems(text)).toEqual([]);
    expect(text.split("\n").filter((l) => FINGERPRINT.test(l.trim())).length).toBeGreaterThan(0);
  });

  it("accepts a commented block of exact fingerprints", () => {
    expect(
      policyProblems(
        `# PR #1: a fake key in a fixture\n${SHA}:test/a/b.test.ts:generic-api-key:12\n${SHA}:test/a/b.test.ts:generic-api-key:13\n`,
      ),
    ).toEqual([]);
  });

  it.each([
    ["a path outside test/", `# why\n${SHA}:src/a.ts:generic-api-key:1`],
    ["a path that climbs out of test/", `# why\n${SHA}:test/../src/a.ts:generic-api-key:1`],
    ["a path wildcard", `# why\n${SHA}:test/*:generic-api-key:1`],
    ["a bare rule id", "# why\ngeneric-api-key"],
    ["a bare path", "# why\ntest/a.test.ts"],
    ["a short commit", `# why\n${"a".repeat(7)}:test/a.test.ts:generic-api-key:1`],
    ["no line number", `# why\n${SHA}:test/a.test.ts:generic-api-key`],
    ["no comment block", `${SHA}:test/a.test.ts:generic-api-key:1`],
    [
      "a comment from an earlier block only",
      `# why\n${SHA}:test/a.test.ts:generic-api-key:1\n\n${SHA}:test/b.test.ts:generic-api-key:1`,
    ],
    [
      "a duplicate",
      `# why\n${SHA}:test/a.test.ts:generic-api-key:1\n${SHA}:test/a.test.ts:generic-api-key:1`,
    ],
  ])("refuses %s", (_label, text) => {
    expect(policyProblems(text).length).toBeGreaterThan(0);
  });
});
