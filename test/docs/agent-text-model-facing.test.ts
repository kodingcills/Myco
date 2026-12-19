/**
 * #1434: docs/agent-text-audit.md §2, "Model-facing text on the C1 and planner routes", lists the
 * text a model under test is sent on those routes. Each row's Text cell must be its constant, byte
 * for byte, and every closed turn code must have a row, so the inventory cannot drift from what
 * the model is sent.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PROMPT, TURN_CODES } from "../../src/baseline/planner.ts";
import { PLANNER_PROMPT } from "../../src/planner/real-agent.ts";

const REPO = resolve(import.meta.dirname, "..", "..");
const SECTION = "### Model-facing text on the C1 and planner routes (#1434)";
const HEADER = "| Constant | Sent by | Text | Class | Note |";

/** The subsection's table rows as [constant, text], each the first backticked span of its cell. */
function rows(): [string, string][] {
  const text = readFileSync(join(REPO, "docs/agent-text-audit.md"), "utf8");
  const from = text.indexOf(`\n${SECTION}\n`);
  if (from === -1) throw new Error(`no "${SECTION}" subsection`);
  const end = text.slice(from + 1).search(/\n#{2,3} /);
  const lines = text
    .slice(from + 1, end === -1 ? undefined : from + 1 + end)
    .split("\n")
    .filter((l) => l.startsWith("|"));
  if (lines[0] !== HEADER) throw new Error(`unexpected header: ${lines[0]}`);
  if (lines[1] !== "|---|---|---|---|---|") throw new Error("the table has no separator line");
  const span = (cell: string) => /`([^`]*)`/.exec(cell)?.[1] ?? "";
  return lines.slice(2).map((l) => {
    const cells = l.split(" | ");
    if (cells.length !== 5) throw new Error(`row is not 5 cells: ${l.slice(0, 60)}`);
    return [span(cells[0] as string), span(cells[2] as string)];
  });
}

describe("docs/agent-text-audit.md lists what the model is sent (#1434)", () => {
  const listed = new Map(rows());

  it("each prompt row is its constant, byte for byte", () => {
    expect(listed.get("PROMPT")).toBe(PROMPT);
    expect(listed.get("PLANNER_PROMPT")).toBe(PLANNER_PROMPT);
  });

  it("every closed turn code has a row whose text is the code itself", () => {
    for (const code of TURN_CODES) expect(listed.get(code), code).toBe(code);
  });

  it("no other row: the table is exactly the two prompts and the codes", () => {
    expect([...listed.keys()].sort()).toEqual(["PLANNER_PROMPT", "PROMPT", ...TURN_CODES].sort());
  });
});
