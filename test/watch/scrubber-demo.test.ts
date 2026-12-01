/**
 * RS-04, demo variant (spec #589, issue #805): `startWatchDemo` on `calc-multi-step` takes a
 * capture after each gate call, so `GET /timeline/ms-slip-then-repair-retry` pins call 1
 * (`refuted`) and call 2 (`verified`) to exactly the frames the demo's in-memory timeline join
 * gives (the largest frame whose `logAfter.lines` is below the call's ordinal in that run's own
 * in-memory log), call 1's frame before call 2's, and no line is left after the last frame
 * (unanchored). Every demo run stays mock and MOCK-watermarked; nothing here is evidence.
 *
 * No browser: the page check on the same demo is in `scrubber-e2e.test.ts`.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DemoTrial } from "../../src/gate/demo.ts";
import { type MsReport, replayFiles } from "../../src/gate/multistep-demo.ts";
import { startWatchDemo, type WatchDemo } from "../../src/watch/demo.ts";
import type { TimelineView } from "../../src/watch/server.ts";
import { logLines } from "../../src/watch/timeline.ts";
import { raw, tempDir } from "./helpers.ts";

const RUN = "ms-slip-then-repair-retry";

let demo: WatchDemo;
let report: MsReport;

beforeAll(async () => {
  demo = await startWatchDemo({ family: "calc-multi-step", outDir: tempDir(), port: 0 });
  report = (await demo.done) as MsReport;
}, 120_000);

afterAll(async () => {
  await demo?.server.close();
});

async function view(runId: string): Promise<TimelineView> {
  const r = await raw(demo.server.port, `/timeline/${runId}`);
  expect(r.status, runId).toBe(200);
  return JSON.parse(r.body.toString("utf8")) as TimelineView;
}

function trialOf(runId: string): DemoTrial {
  const trial = report.trials.find((t) => t.runId === runId);
  if (trial === undefined) throw new Error(`no in-memory trial for ${runId}`);
  return trial;
}

/** The in-memory join (§2.2): pinned(d) = the largest frame with `logAfter.lines < d`. */
function pinnedInMemory(trial: DemoTrial, ordinal: number): number | null {
  let pinned: number | null = null;
  for (const r of trial.timeline) if (r.logAfter.lines < ordinal) pinned = r.frame;
  return pinned;
}

describe("RS-04 demo variant: /timeline on the calc-multi-step demo", () => {
  it("pins call 1 refuted and call 2 verified to the in-memory join's frames; none unanchored", async () => {
    expect(report.ok).toBe(true);
    const trial = trialOf(RUN);
    expect(trial.provenance).toBe("mock");
    expect(logLines(Buffer.from(trial.log, "utf8"))).toHaveLength(2);
    const v = await view(RUN);
    expect(v.joined).toBe(true);
    expect(v.code).toBeNull();
    expect(v.frameCount).toBe(trial.timeline.length);
    expect(v.unanchored).toEqual([]);
    expect(v.decisions.map((d) => [d.ordinal, d.call, d.verdict, d.accepted])).toEqual([
      [1, 1, "refuted", false],
      [2, 2, "verified", true],
    ]);
    const [call1, call2] = v.decisions;
    expect(call1?.reasonCodes).toEqual(expect.arrayContaining(["ORACLE_FAIL", "TARGET_MISMATCH"]));
    expect(call2?.reasonCodes).toContain("ORACLE_PASS");
    // Exactly the frames the demo's own in-memory timeline gives, and in story order.
    expect(call1?.frame).toBe(pinnedInMemory(trial, 1));
    expect(call2?.frame).toBe(pinnedInMemory(trial, 2));
    expect(call1?.frame).not.toBeNull();
    expect(call2?.frame).not.toBeNull();
    expect(call1?.frame as number).toBeLessThan(call2?.frame as number);
    // Neither is on the last frame: the capture after call 2 closes it.
    expect(call2?.frame as number).toBeLessThan(trial.timeline.length - 1);
  });

  it("takes a capture after each gate call: each call's line is closed by the next frame's logAfter", () => {
    for (const trial of report.trials) {
      const lines = logLines(Buffer.from(trial.log, "utf8")).length;
      expect(lines, trial.runId).toBeGreaterThan(0);
      for (let d = 1; d <= lines; d += 1) {
        const pinned = pinnedInMemory(trial, d);
        // The capture right after call d: the first frame whose log already holds line d.
        const after = trial.timeline.find((r) => r.logBefore.lines >= d);
        expect(after, `${trial.runId} call ${d}`).toBeDefined();
        expect(after?.logBefore.lines, `${trial.runId} call ${d}`).toBe(d);
        expect(after?.frame, `${trial.runId} call ${d}`).toBe((pinned ?? -1) + 1);
      }
      // The last frame is the capture after the last call: no line after it.
      expect(trial.timeline.at(-1)?.logAfter.lines, trial.runId).toBe(lines);
    }
  });

  it("every demo run joins from its own log with nothing unanchored, mock and MOCK-watermarked", async () => {
    expect(report.trials.map((t) => t.runId)).toEqual(demo.plan.runs);
    const shared = readFileSync(demo.decisionLog);
    const sharedLines = logLines(shared).map((l) => Buffer.from(l.bytes).toString("utf8"));
    let seen = 0;
    for (const trial of report.trials) {
      const v = await view(trial.runId);
      const own = logLines(Buffer.from(trial.log, "utf8"));
      expect(v.joined, trial.runId).toBe(true);
      expect(v.mock, trial.runId).toBe(true);
      expect(v.watermark, trial.runId).not.toBeNull();
      expect(v.unanchored, trial.runId).toEqual([]);
      expect(v.decisions.map((d) => d.frame)).toEqual(
        own.map((l) => pinnedInMemory(trial, l.ordinal)),
      );
      // The run's own log is exactly its gate's lines of the shared log, in order (§1.2).
      const ownText = own.map((l) => Buffer.from(l.bytes).toString("utf8"));
      expect(ownText).toEqual(sharedLines.slice(seen, seen + ownText.length));
      for (const line of ownText) expect(JSON.parse(line).request.runId).toBe(trial.runId);
      seen += ownText.length;
      // The files the server joined hold the same bytes as the in-memory record.
      const files = replayFiles(`${demo.outDir}/replay`, trial.runId);
      expect(readFileSync(files.log, "utf8")).toBe(trial.log);
      expect(readFileSync(files.manifest, "utf8")).toBe(
        trial.timeline.map((r) => `${JSON.stringify(r)}\n`).join(""),
      );
      // Every served frame is a rendered mock frame that draws its own MOCK watermark.
      for (let i = 0; i < v.frameCount; i += 1) {
        const f = await raw(demo.server.port, `/frames/${trial.runId}/${i}`);
        expect(f.status).toBe(200);
        expect(f.headers["x-myco-mock"]).toBeDefined();
        expect(f.body.toString("utf8")).toContain("MOCK · NOT EVIDENCE");
      }
    }
    expect(seen).toBe(sharedLines.length);
  });
});
