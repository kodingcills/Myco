import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  formatNarrationTime,
  type NarrationStep,
  providerNarration,
  scrubNarration,
} from "../src/canvas/agent-narration.ts";
import { AgentNarrationPanel } from "../src/components/canvas/AgentNarrationPanel.tsx";

describe("narration panel empty states", () => {
  const runLine = "This agent shared no reasoning for this run.";
  const stepLine = "Nothing shared for this step.";
  const render = (steps: NarrationStep[]) =>
    renderToStaticMarkup(createElement(AgentNarrationPanel, { steps, onSeek: () => {} }));
  const count = (html: string, text: string) => html.split(text).length - 1;

  it("shows one run-level line and no steps when the run has no narration", () => {
    const html = render([0, 1, 2].map((step) => ({ step, blocks: [] })));
    expect(count(html, runLine)).toBe(1);
    expect(count(html, stepLine)).toBe(0);
    expect(html).not.toContain("Go to step");
  });

  it("says nothing is shared yet, not the run-level line, while the node is running", () => {
    const html = renderToStaticMarkup(
      createElement(AgentNarrationPanel, {
        steps: [{ step: 1, blocks: [] }],
        onSeek: () => {},
        running: true,
      }),
    );
    expect(count(html, "Nothing shared yet.")).toBe(1);
    expect(count(html, runLine)).toBe(0);
  });

  it("shows the per-step line only under a step with no visible text", () => {
    const html = render([
      { step: 0, blocks: [{ kind: "message", text: "I found the workbook." }] },
      { step: 1, blocks: [] },
      { step: 2, blocks: [{ kind: "summary", text: "The table is ready." }] },
    ]);
    expect(count(html, runLine)).toBe(0);
    expect(count(html, stepLine)).toBe(1);
    const [, step0, step1, step2] = html.split('aria-label="Go to step');
    expect(step0).not.toContain(stepLine);
    expect(step1).toContain(stepLine);
    expect(step2).not.toContain(stepLine);
  });
});

describe("narration time", () => {
  it("shows local time without milliseconds or a UTC suffix", () => {
    const iso = "2026-11-21T12:00:02.345Z";
    const shown = formatNarrationTime(iso, "en-US", "America/New_York").replace(/\s/g, " ");
    expect(shown).toBe("7:00:02 AM");
    expect(formatNarrationTime(iso, "en-GB", "Europe/London")).toBe("12:00:02");
    expect(shown).not.toMatch(/utc|\.\d{3}/i);
  });
});

describe("narration redaction", () => {
  const base64 = "tx7JH2Cf/DBq38nBz19ALOfN0vSUrK47W";
  const opaque = base64.replace("/", "k");
  const syntheticJwt = [`eyJ${"aB12".repeat(20)}`, "cD34".repeat(12), "eF56".repeat(8)].join(".");
  const examples = [
    ...[32, 40, 64].map((length) => {
      const hex = "ab01".repeat(length / 4);
      return [`${length}-hex`, `Saved ${hex}.`, "Saved [redacted]."];
    }),
    ["short hex", "Saved ab01ab01.", "Saved ab01ab01."],
    ["hex auth", `Authorization: token ${"ac03".repeat(10)}`, "Authorization: token [redacted]"],
    ["bare base64 with slash", `Got ${base64}`, "Got [redacted]"],
    ["base64 starting with a slash", `Got /${base64}`, "Got [redacted]"],
    ["AWS JSON alias", `{"SecretAccessKey":"${base64}"}`, '{"SecretAccessKey":[redacted]}'],
    ["OAuth prefix", `Used ya29.${opaque}.`, "Used [redacted]."],
    [
      "punctuation after opaque token",
      `Read ${opaque}.Then stopped.`,
      "Read [redacted].Then stopped.",
    ],
    ["colon", "password: sample-only", "password: [redacted]"],
    [
      "JSON password",
      '{"user":"demo","password":"sample-only"}',
      '{"user":"demo","password":[redacted]}',
    ],
    ["JSON API key", '{"api_key": "sample-only"}', '{"api_key": [redacted]}'],
    ["colon token", "token: sample-only", "token: [redacted]"],
    ...["PGPASSWORD", "DB_PASS", "passwd", "AUTHTOKEN", "AWS_SECRET_ACCESS_KEY"].map((key) => [
      key,
      `${key}=example-only next`,
      `${key}=[redacted] next`,
    ]),
    [
      "prefixed assignment with punctuation",
      `password=${"sk-"}demoExample123,tail`,
      "password=[redacted]",
    ],
    ["internal comma and semicolon", "password=ab,cd;ef1234", "password=[redacted]"],
    [
      "URL credentials",
      "postgres://demo:example-only@db.example/app",
      "postgres://[redacted]@db.example/app",
    ],
    [
      "Basic header",
      `Authorization: Basic ${Buffer.from("demo:example-only").toString("base64")}`,
      "Authorization: Basic [redacted]",
    ],
    [
      "wrapped prefix",
      `Saved ${"ghp_"}${opaque.slice(0, 16)}\n  ${opaque.slice(16)}`,
      "Saved [redacted]",
    ],
    [
      "wrapped JWT",
      `Saved ${syntheticJwt.slice(0, 50)}\n${syntheticJwt.slice(50)}`,
      "Saved [redacted]",
    ],
    [
      "wrapped bearer JWT",
      `Bearer ${syntheticJwt.slice(0, 50)}\n${syntheticJwt.slice(50)}`,
      "Bearer [redacted]",
    ],
    ["wrapped quoted assignment", 'password="sample\nonly"', "password=[redacted]"],
    ["api key prefix", `I used ${"sk-"}demoSampleOnly1234.`, "I used [redacted]."],
    ["source control prefix", `Saved ${"ghp_"}demoSampleOnly1234`, "Saved [redacted]"],
    ["bearer token", `Bearer ${"synthetic-test-value"}`, "Bearer [redacted]"],
    ["opaque token", "Got tx7JH2CfDBq38nBz19ALOfN0vSUrK47W.", "Got [redacted]."],
    ["base64 with slash", "Got tx7JH2Cf/DBq38nBz19ALOfN0vSUrK47W=", "Got [redacted]"],
    ["padding", "Got tx7JH2CfDBq38nBz19ALOfN0vSUrK47W==", "Got [redacted]"],
    ["assignment", "KEY=test-only", "KEY=[redacted]"],
    ...[
      "SECRET_KEY",
      "PRIVATE_KEY",
      "ACCESS_KEY",
      "ENCRYPTION_KEY",
      "SIGNING-KEY",
      "PROVIDER_API_KEY",
      "MY_SERVICE_API_KEY",
      "x-api-key",
    ].map((name) => [name, `${name}=fixture-value`, `${name}=[redacted]`]),
    ["header API key", "X-Api-Key: fixture-value", "X-Api-Key: [redacted]"],
    ["JSON prefixed key", '{"SECRET_KEY":"fixture-value"}', '{"SECRET_KEY":[redacted]}'],
    [
      "credentials in URL authority and query",
      "https://demo:fixture-pass@docs.example.test/Install-2026?access_key=fixture%2Fvalue&tab=files#top",
      "https://[redacted]@docs.example.test/Install-2026?access_key=[redacted]&tab=files#top",
    ],
    [
      "URL credentials adjacent to punctuation with an embedded at sign",
      "Open...https://demo:fixture@pass@docs.example.test/Install-2026",
      "Open...https://[redacted]@docs.example.test/Install-2026",
    ],
    [
      "opaque token in a URL path",
      `Open https://example.test/recovery/${opaque}.`,
      "Open https://example.test/recovery/[redacted].",
    ],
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
    ...[
      "viewer/src/components/canvas/AgentNarrationPanel.tsx",
      "test/discovery/s0-live-launcher.test.ts",
      "~/Documents/Quarterly/SupplierPrices2026/final.xlsx",
      "Documents/Reports/Q3-2026/SupplierPrices/final.xlsx",
      "/Library/Fonts/GeneralSans-Variable.ttf",
      "/workspace/project/src/components/Scrubber2.tsx",
      "/root/reports/2026/SupplierPrices/summary.csv",
      "/data/runs/2026-12-06/trial-07/Trace.mycotrace",
      "/workspace/project/SupplierPricesReview2026DecemberFinal",
      "/SupplierPricesReview2026DecemberFinal.xlsx",
      "C:/REPORTS/SupplierPricesReview2026DecemberFinal.xlsx",
      "file:///home/demo/Reports/SupplierPrices2026.xlsx",
      "https://example.test/project/pull/1154#issuecomment-123456789",
      "https://example.test/project/blob/main/viewer/src/Scrubber.tsx",
      "https://docs.example.test/guides/getting-started/Install-2026",
    ].map((reference) => [reference, `Open ${reference}.`, `Open ${reference}.`]),
  ];
  it.each(examples)("%s", (_, input, expected) => {
    expect(scrubNarration(input!)).toBe(expected);
    expect(scrubNarration(scrubNarration(input!))).toBe(expected);
  });

  it("redacts synthetic slash-separated base64 without padding or plus signs", () => {
    for (let seed = 0, tested = 0; tested < 2000; seed++) {
      const value = createHash("sha256")
        .update(`synthetic-narration-${seed}`)
        .digest()
        .subarray(0, 30)
        .toString("base64");
      if (!value.includes("/") || value.includes("+")) continue;
      expect(scrubNarration(`Read ${value}.`)).toBe("Read [redacted].");
      tested++;
    }
  });

  it("handles long runs without repeatedly scanning from inside them", () => {
    const inputs = [
      "aB12".repeat(50_000),
      "eyJa\n".repeat(20_000),
      ...["a-", "a.", "a+"].map((part) => part.repeat(50_000)),
    ];
    const started = performance.now();
    for (const input of inputs) scrubNarration(input);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("provider narration", () => {
  it("reads visible Claude assistant text and withholds ambiguous thinking", () => {
    const event = {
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
    };
    expect(providerNarration(event)).toEqual([{ kind: "message", text: "Opened the file." }]);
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
    expect(
      providerNarration({
        type: "item.completed",
        item: { id: "item_1", type: "reasoning", text: "Check the heading." },
      }),
    ).toEqual([{ kind: "summary", text: "Check the heading." }]);
  });

  it("ignores non-assistant content and reasoning without an exposed summary", () => {
    for (const event of [
      {
        type: "assistant",
        message: { role: "user", content: [{ type: "text", text: "User input." }] },
      },
      { type: "item.updated", item: { type: "reasoning", text: "Incomplete reasoning." } },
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
