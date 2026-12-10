/**
 * No-prose audit P2-4: the check-code table in docs/architecture/verdict-integrity.md
 * (§2.3) lists exactly the codes the vault can report, so the doc cannot drift from
 * `IntegrityViolationCode` (the table had silently lost six `checkpoint-*` codes).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { IntegrityViolationCode } from "../../src/integrity/vault.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const DOC = readFileSync(join(ROOT, "docs", "architecture", "verdict-integrity.md"), "utf8");

// Exhaustive by type: `pnpm typecheck` (required `check` job) fails if the union gains a
// code that is not a key here, or loses one that is.
const CODES: Record<IntegrityViolationCode, true> = {
  "vault-reachable": true,
  "vault-permissions": true,
  "seal-missing": true,
  "seal-malformed": true,
  "seal-signature": true,
  "receipt-missing": true,
  "receipt-malformed": true,
  "receipt-mismatch": true,
  "run-not-bound": true,
  "sealed-file-missing": true,
  "sealed-file-not-regular": true,
  "sealed-file-writable": true,
  "sealed-file-hash": true,
  "oracle-source-missing": true,
  "oracle-source-hash": true,
  "agent-not-stopped": true,
  "stop-signature": true,
  "capture-missing": true,
  "capture-signature": true,
  "captured-file-missing": true,
  "captured-file-not-regular": true,
  "captured-file-writable": true,
  "captured-file-hash": true,
  "checkpoint-missing": true,
  "checkpoint-signature": true,
  "checkpoint-file-missing": true,
  "checkpoint-file-not-regular": true,
  "checkpoint-file-writable": true,
  "checkpoint-file-hash": true,
  "unexpected-file": true,
};

/** The code cells of the first `| Code | ... |` table under the §2.3 heading. */
function documentedCodes(doc: string): string[] {
  const heading = doc.search(/^### 2\.3 Checks/m);
  if (heading < 0) throw new Error("no '### 2.3 Checks' heading");
  const lines = doc.slice(heading).split("\n");
  const start = lines.findIndex((l) => l.startsWith("| Code |"));
  if (start < 0) throw new Error("no code table under §2.3");
  const out: string[] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break;
    const cell = line.split("|")[1] ?? "";
    for (const m of cell.matchAll(/`([^`]+)`/g)) out.push(...expandBraces(m[1] as string));
  }
  return out;
}

/** `a-{x,y}` → `a-x`, `a-y`; anything else as is. */
function expandBraces(s: string): string[] {
  const m = /^(.*)\{([^}]*)\}(.*)$/.exec(s);
  if (!m) return [s];
  return (m[2] as string)
    .split(",")
    .flatMap((part) => expandBraces(`${m[1]}${part.trim()}${m[3]}`));
}

describe("verdict-integrity.md §2.3 matches the vault's codes", () => {
  it("the table lists every IntegrityViolationCode exactly once, and nothing else", () => {
    const documented = documentedCodes(DOC);
    expect(new Set(documented).size, "a code is listed twice").toBe(documented.length);
    expect([...documented].sort()).toEqual(Object.keys(CODES).sort());
  });

  it("the parser reads brace groups and stops at the table's end", () => {
    const doc = [
      "### 2.3 Checks",
      "",
      "| Code | Catches |",
      "|---|---|",
      "| `a-{x,y}` / `b` | ... |",
      "",
      "| `not-a-row` | after the table |",
    ].join("\n");
    expect(documentedCodes(doc)).toEqual(["a-x", "a-y", "b"]);
  });
});
