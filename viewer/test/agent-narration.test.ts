import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { providerNarration, scrubNarration } from "../src/canvas/agent-narration.ts";

describe("narration redaction", () => {
  const examples = [
    ["api key prefix", `I used ${"sk-"}demoSampleOnly1234.`, "I used [redacted]."],
    ["source control prefix", `Saved ${"ghp_"}demoSampleOnly1234`, "Saved [redacted]"],
    ["bearer token", `Bearer ${"synthetic-test-value"}`, "Bearer [redacted]"],
    ["opaque token", "Got tx7JH2CfDBq38nBz19ALOfN0vSUrK47W.", "Got [redacted]."],
    ["base64 with slash", "Got tx7JH2Cf/DBq38nBz19ALOfN0vSUrK47W=", "Got [redacted]"],
    ["padding", "Got tx7JH2CfDBq38nBz19ALOfN0vSUrK47W==", "Got [redacted]"],
    ["assignment", "KEY=test-only", "KEY=[redacted]"],
    ["quoted assignment", 'ACCESS_TOKEN="test value" saved', "ACCESS_TOKEN=[redacted] saved"],
    ["multiple values", "key=short; token=shorter", "key=[redacted]; token=[redacted]"],
    [
      "number and path",
      "Step 1042 reads /tmp/demo/step-1042.xlsx.",
      "Step 1042 reads /tmp/demo/step-1042.xlsx.",
    ],
    [
      "long file name",
      "Open C:\\Runs\\SupplierPricesReview2026DecemberFinal.xlsx.",
      "Open C:\\Runs\\SupplierPricesReview2026DecemberFinal.xlsx.",
    ],
    [
      "extensionless path",
      "Open /tmp/Runs/SupplierPricesReview2026DecemberFinal.",
      "Open /tmp/Runs/SupplierPricesReview2026DecemberFinal.",
    ],
    ["regular prose", "I opened the workbook for review.", "I opened the workbook for review."],
  ];
  it.each(examples)("%s", (_, input, expected) => {
    expect(scrubNarration(input!)).toBe(expected);
    expect(scrubNarration(scrubNarration(input!))).toBe(expected);
  });
});

describe("provider narration", () => {
  it("reads only visible assistant text and explicit Claude summaries", () => {
    expect(
      providerNarration({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Opened the file." },
            { type: "thinking", thinking: "Private text." },
            { type: "thinking_summary", summary: "The newest file is the target." },
            { type: "redacted_thinking", data: "Private data." },
            { type: "tool_use", input: { text: "Tool input." } },
          ],
        },
      }),
    ).toEqual([
      { kind: "message", text: "Opened the file." },
      { kind: "summary", text: "The newest file is the target." },
    ]);
  });

  it("reads Codex summaries and visible messages", () => {
    expect(
      providerNarration({
        type: "response_item",
        payload: {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "Check the column headings first." }],
          content: [{ type: "reasoning_text", text: "Private text." }],
        },
      }),
    ).toEqual([{ kind: "summary", text: "Check the column headings first." }]);
    expect(
      providerNarration({
        type: "item.completed",
        item: { type: "agent_message", text: "I opened the sheet." },
      }),
    ).toEqual([{ kind: "message", text: "I opened the sheet." }]);
  });

  it("ignores non-assistant content and reasoning without an exposed summary", () => {
    for (const event of [
      {
        type: "assistant",
        message: { role: "user", content: [{ type: "text", text: "User input." }] },
      },
      { type: "item.completed", item: { type: "reasoning", text: "Unclassified reasoning." } },
      {
        type: "response_item",
        payload: { type: "reasoning", summary: [], encrypted_content: "Opaque." },
      },
      { type: "response_item", payload: { type: "function_call_output", output: "Tool output." } },
      { type: "gate-result", text: "Gate text." },
    ]) {
      expect(providerNarration(event)).toEqual([]);
    }
  });
});

it("keeps the narration panel and its data projection independent of gate and verdict modules", () => {
  for (const path of [
    "../src/components/canvas/AgentNarrationPanel.tsx",
    "../src/canvas/agent-narration.ts",
  ]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    expect(source).not.toMatch(/(?:from\s+|import\s*(?:\(\s*)?)["'][^"']*(?:gate|verdict)/i);
  }
});
