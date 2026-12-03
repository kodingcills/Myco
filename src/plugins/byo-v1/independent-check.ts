/**
 * The independent check of t-v1 bar item 2 (capability-spec-2 §2 T; GitHub #1044): does a
 * captured csv-ledger save do what the task asked? It grades the task, not the plugin.
 *
 * It is written apart from the example plugin and imports nothing at all, so a mistake shared
 * with the plugin's oracle cannot pass both. It reads the ledger format as the example's
 * README states it: a header row, one row per entry, no quoting, a `#rows,<n>` trailer and a
 * final newline.
 *  - `ungradable`: the save is missing or incomplete (no final newline, no or wrong trailer);
 *  - `pass`: the row whose `id` is the intent's `id` holds exactly the intent's value in the
 *    intent's column;
 *  - `fail`: anything else.
 * Bar item 2 holds only if the plugin's oracle never says `verified` where this is not `pass`.
 * A report for people; never shown to an agent and never evidence.
 */

export interface LedgerTaskIntent {
  readonly id: string;
  readonly column: string;
  readonly value: string;
}

export type IndependentGrade = "pass" | "fail" | "ungradable";

export function independentGrade(
  captured: string | null,
  intent: LedgerTaskIntent,
): IndependentGrade {
  if (captured === null) return "ungradable";
  const lines = captured.split("\n");
  const trailer = lines.at(-2) ?? "";
  if (lines.at(-1) !== "" || !/^#rows,\d+$/.test(trailer)) return "ungradable";
  const data = lines.slice(1, -2).map((l) => l.split(","));
  if (data.length !== Number(trailer.split(",")[1])) return "ungradable";
  const col = (lines[0] ?? "").split(",").indexOf(intent.column);
  const row = data.find((r) => r[0] === intent.id);
  return row !== undefined && col >= 0 && row[col] === intent.value ? "pass" : "fail";
}
