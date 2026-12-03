/**
 * Replay scrubber page (spec #589 RS-04 page check on a recorded run, issue #666), in a real
 * browser: the MOCK watermark is on every frame of a mock run, and stepping or jumping by
 * decision shows each decision only from its pinned frame on, never before. A line after the
 * last capture is listed apart as unanchored: never shown as pinned, never a jump target, and
 * its verdict is not shown. A line before the first capture is shown as "before the first
 * frame" and is never a jump target.
 *
 * The watermark comes off only when the state names the run in `realRuns` AND that run's
 * timeline has arrived and says `mock: false`: with no timeline for the shown run (aborted, a
 * 500, still on its way, or just after a run switch) it stays on, whatever the state says.
 *
 * RS-04 needs a real browser. Each test launches it itself (not a hook), so a missing browser
 * FAILS every test here and none is reported skipped; `scrubber-e2e-browser.test.ts` runs this
 * file with no browser installed and checks exactly that. The CI `check` jobs install Chromium.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium, type Page, type Route } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MsReport } from "../../src/gate/multistep-demo.ts";
import { startWatchDemo } from "../../src/watch/demo.ts";
import { directoryFrameSource } from "../../src/watch/frames.ts";
import { startWatchServer, type WatchServer } from "../../src/watch/server.ts";
import { encodePng, tempDir } from "./helpers.ts";
import { manifestBytes, type RecordedTrial, recordTrial } from "./timeline-fixture.ts";

const TASK = "df-s02";
const RUN = "run-r";
const OWN = { taskId: TASK, runId: RUN, claim: "all saved" };
/** The two-run server: run-p has a call before its first capture; run-q is a plain run. */
const RUN_P = "run-p";
const RUN_Q = "run-q";

/** Every test here fails with this when no browser is installed (scrubber-e2e-browser checks it). */
const NO_BROWSER = "RS-04 needs Chromium: run `pnpm exec playwright install --only-shell chromium`";

let launched: Promise<Browser> | undefined;
/** The shared browser, launched by the first test that asks. Never a skip: a missing one throws. */
function browser(): Promise<Browser> {
  launched ??= chromium.launch().catch((err: unknown) => {
    const first = String(err instanceof Error ? err.message : err).split("\n")[0];
    throw new Error(`${NO_BROWSER} (${first})`);
  });
  return launched;
}

let server: WatchServer;
let twoRuns: WatchServer;

function pngFrame(index: number): Buffer {
  const v = (index * 37) % 256;
  return encodePng({
    width: 2,
    height: 2,
    colorType: 6,
    raw: Buffer.from([0, v, 0, 0, 255, v, 255, 0, 255, 0, v, 0, 255, 255, v, 2, 3, 255]),
  });
}

/** Lay a recorded trial out as `<root>/<runId>/` (frames and manifest); return its own log. */
function layOut(root: string, trial: RecordedTrial): string {
  const runId = trial.binding.runId;
  mkdirSync(join(root, runId));
  for (const [i, bytes] of trial.frames.entries())
    writeFileSync(join(root, runId, `f${i}.png`), bytes);
  writeFileSync(join(root, runId, "timeline.jsonl"), manifestBytes(trial.records));
  const log = join(root, `${runId}.log.jsonl`);
  writeFileSync(log, trial.log);
  return log;
}

beforeAll(async () => {
  // Frame 0, call 1 (refuted), frames 1-2, call 2 (named another run), frame 3, then call 3
  // (refuted) after the last capture: no anchor covers it.
  const trial = await recordTrial(
    { taskId: TASK, runId: RUN },
    [
      { frame: "a" },
      { call: OWN },
      { frame: "b" },
      { frame: "c" },
      { call: { taskId: TASK, runId: "run-s" } },
      { frame: "d" },
      { call: OWN },
    ],
    { encode: pngFrame },
  );
  const root = tempDir("myco-replay-page-");
  server = await startWatchServer({
    runs: [RUN],
    tasks: [TASK],
    decisionLog: layOut(root, trial),
    frames: directoryFrameSource(root, "per-run", new Set([RUN])),
    pollMs: 20,
  });
  // run-p: call 1 lands before the first capture (frame: null), call 2 after frame 1, then
  // frames 2 and 3. run-q: one call between its two frames. Each run has its own log.
  const p = await recordTrial(
    { taskId: TASK, runId: RUN_P },
    [
      { call: { taskId: TASK, runId: RUN_P, claim: "all saved" } },
      { frame: "a" },
      { frame: "b" },
      { call: { taskId: TASK, runId: RUN_P, claim: "all saved" } },
      { frame: "c" },
      { frame: "d" },
    ],
    { encode: pngFrame },
  );
  const q = await recordTrial(
    { taskId: TASK, runId: RUN_Q },
    [{ frame: "x" }, { call: { taskId: TASK, runId: RUN_Q, claim: "all saved" } }, { frame: "y" }],
    { encode: pngFrame },
  );
  const root2 = tempDir("myco-replay-page-two-");
  twoRuns = await startWatchServer({
    runs: [RUN_P, RUN_Q],
    tasks: [TASK],
    decisionLogs: new Map([
      [RUN_P, layOut(root2, p)],
      [RUN_Q, layOut(root2, q)],
    ]),
    frames: directoryFrameSource(root2, "per-run", new Set([RUN_P, RUN_Q])),
    pollMs: 20,
  });
}, 60_000);

afterAll(async () => {
  await (await launched?.catch(() => undefined))?.close();
  await server?.close();
  await twoRuns?.close();
});

/** Serve the page's polled state edited by `edit` (EventSource off, so the page polls). */
async function forgeState(page: Page, edit: (s: Record<string, unknown>) => void): Promise<void> {
  await page.addInitScript("window.EventSource = undefined;");
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = (await response.json()) as Record<string, unknown>;
    edit(state);
    await route.fulfill({ response, json: state });
  });
}

/** The two watermark parts, visible or not: [diagonal MOCK, band]. */
async function watermark(page: Page): Promise<[boolean, boolean]> {
  return [await page.locator("#wm").isVisible(), await page.locator("#wmband").isVisible()];
}

/**
 * Hold `/timeline/<run>` answers while `held` is true, then answer each with the real view
 * rewritten to say `mock: false` (the forged half of "real"). `pending()` counts held answers.
 */
async function timelineSaysRealWhenReleased(page: Page) {
  const waiting: (() => void)[] = [];
  let held = true;
  await page.route("**/timeline/**", async (route) => {
    if (held) await new Promise<void>((resolve) => waiting.push(resolve));
    const response = await route.fetch();
    const view = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...view, mock: false, watermark: null } });
  });
  return {
    pending: () => waiting.length,
    hold: () => {
      held = true;
    },
    release: () => {
      held = false;
      for (const resolve of waiting.splice(0)) resolve();
    },
  };
}

describe("scrubber page", () => {
  it("watermarks every frame MOCK and shows each decision only from its pinned frame on", async () => {
    const page = await (await browser()).newPage();
    await page.goto(server.url);
    await page.locator("#joininfo").filter({ hasText: "replay:" }).waitFor();
    const shown = async () => ({
      wm: await page.locator("#wm").isVisible(),
      wmText: await page.locator("#wm").textContent(),
      band: await page.locator("#wmband").textContent(),
      bandVisible: await page.locator("#wmband").isVisible(),
      pinned: (await page.locator("#pinned").textContent()) ?? "",
      unanchored: (await page.locator("#unanchored").textContent()) ?? "",
      frame: (await page.locator("#frameinfo").textContent()) ?? "",
    });
    // Drag the slider to each frame and read what is shown.
    const seen: { frame: string; pinned: string }[] = [];
    for (let i = 0; i < 4; i += 1) {
      await page.locator("#scrub").fill(String(i));
      const s = await shown();
      expect(s.wm, `frame ${i}`).toBe(true);
      expect(s.wmText).toBe("MOCK");
      expect(s.bandVisible).toBe(true);
      expect(s.band).toBe("MOCK · NOT EVIDENCE");
      // Call 3 is never shown as pinned, on any frame; it is listed apart, without a verdict.
      expect(s.pinned, `frame ${i}`).not.toContain("call 3");
      expect(s.unanchored, `frame ${i}`).toBe(
        "after the last frame, not anchored to any capture (not pinned, verdict not shown): call 3",
      );
      seen.push({ frame: s.frame, pinned: s.pinned });
    }
    expect(seen).toEqual([
      { frame: "frame 1 / 4", pinned: expect.stringContaining("call 1: refuted") },
      { frame: "frame 2 / 4", pinned: expect.stringContaining("call 1: refuted") },
      { frame: "frame 3 / 4", pinned: expect.stringContaining("call 2: uncertain") },
      { frame: "frame 4 / 4", pinned: expect.stringContaining("call 2: uncertain") },
    ]);
    expect(seen[2]?.pinned).toContain("named another trial");
    expect(seen[3]?.pinned).toContain("pinned to frame 3");
    // Jump by decision from the start: frames 1 and 3 hold the pins; call 3 is no target.
    await page.locator("#scrub").fill("0");
    await page.locator("#nextdec").click();
    expect(await page.locator("#frameinfo").textContent()).toBe("frame 3 / 4");
    await page.locator("#nextdec").click();
    expect(await page.locator("#frameinfo").textContent()).toBe("frame 3 / 4");
    await page.locator("#nextframe").click();
    expect(await page.locator("#frameinfo").textContent()).toBe("frame 4 / 4");
    await page.locator("#prevdec").click();
    expect(await page.locator("#frameinfo").textContent()).toBe("frame 3 / 4");
    await page.locator("#prevdec").click();
    expect(await page.locator("#frameinfo").textContent()).toBe("frame 1 / 4");
    await page.locator("#nextframe").click();
    expect(await page.locator("#pinned").textContent()).toContain("call 1: refuted");
    await page.close();
  }, 60_000);

  it("the watermark stays on when the timeline never arrives, or realRuns is missing or contradicted", async () => {
    const b = await browser();
    const visible = async (setup: (p: Page) => Promise<void>) => {
      const page = await b.newPage();
      await setup(page);
      await page.goto(server.url);
      await page.locator("#frameinfo").filter({ hasText: "frame" }).waitFor();
      await page.waitForTimeout(300);
      const out = await watermark(page);
      await page.close();
      return out;
    };
    // The timeline request fails: no mock mark arrives, the watermark stays.
    const blockTimeline = async (p: Page) => {
      await p.route("**/timeline/**", (r) => r.abort());
    };
    expect(await visible(blockTimeline)).toEqual([true, true]);
    // A timeline that says mock: false is not enough while the state does not name the run.
    const timelineSaysReal = async (p: Page) => {
      await p.route("**/timeline/**", async (route) => {
        const response = await route.fetch();
        const view = (await response.json()) as Record<string, unknown>;
        await route.fulfill({ response, json: { ...view, mock: false, watermark: null } });
      });
    };
    expect(await visible(timelineSaysReal)).toEqual([true, true]);
    // ... nor when the state's realRuns field is missing altogether.
    const noRealRunsField = async (p: Page) => {
      await timelineSaysReal(p);
      await forgeState(p, (s) => {
        delete s.realRuns;
      });
    };
    expect(await visible(noRealRunsField)).toEqual([true, true]);
    // A state with realRuns stripped (and no EventSource) keeps it too.
    expect(
      await visible((p) =>
        forgeState(p, (s) => {
          delete s.realRuns;
        }),
      ),
    ).toEqual([true, true]);
    // A state that names the run real while its timeline says mock: still watermarked.
    expect(
      await visible((p) =>
        forgeState(p, (s) => {
          s.realRuns = [RUN];
        }),
      ),
    ).toEqual([true, true]);
    // Only both together (state names it real and the timeline is not mock) would turn it off.
    const both = async (p: Page) => {
      await forgeState(p, (s) => {
        s.realRuns = [RUN];
      });
      await timelineSaysReal(p);
    };
    expect(await visible(both)).toEqual([false, false]);
  }, 60_000);

  // Verifier round 1, B2: the state alone must never take the watermark off. Each case forges
  // the state to name the run in realRuns and keeps the timeline from arriving.
  const failures: readonly { label: string; answer: (route: Route) => Promise<void> }[] = [
    { label: "aborted", answer: (route) => route.abort() },
    { label: "answering 500", answer: (route) => route.fulfill({ status: 500, body: "no" }) },
  ];
  for (const { label, answer } of failures) {
    it(`a state naming the run real, with /timeline ${label}: MOCK and the band stay on`, async () => {
      const page = await (await browser()).newPage();
      let answered = 0;
      await forgeState(page, (s) => {
        s.realRuns = [RUN];
      });
      await page.route("**/timeline/**", async (route) => {
        await answer(route);
        answered += 1;
      });
      await page.goto(server.url);
      await page.locator("#frameinfo").filter({ hasText: "frame" }).waitFor();
      await expect.poll(() => answered, { timeout: 10_000 }).toBeGreaterThan(0);
      // One more forged state after the failed answer: the page has re-rendered without it.
      await page.waitForRequest("**/api/state", { timeout: 10_000 });
      expect(await watermark(page)).toEqual([true, true]);
      expect(await page.locator("#wmband").textContent()).toBe("MOCK · NOT EVIDENCE");
      expect(await page.locator("#wm").textContent()).toBe("MOCK");
      await page.close();
    }, 60_000);
  }

  // Issue #824 NB1: the page's own fail-closed checks on what it is given. Each case names the
  // run real in the state unless it forges realRuns itself, waits until the forged /timeline
  // answer has been given and one more state applied, and the watermark must still be on.
  const malformed: readonly {
    label: string;
    timeline: (view: Record<string, unknown>) => { status: number; json: unknown };
    realRuns?: unknown;
    /** The answer is a 200 the page takes as the run's timeline (its replay line is drawn). */
    drawn: boolean;
  }[] = [
    {
      label: "a 500 whose body is JSON saying mock: false",
      timeline: (view) => ({ status: 500, json: { ...view, mock: false, watermark: null } }),
      drawn: false,
    },
    {
      label: "a 200 timeline with no mock field",
      drawn: true,
      timeline: (view) => {
        const { mock: _mock, ...rest } = view;
        return { status: 200, json: { ...rest, watermark: null } };
      },
    },
    {
      label: "a 200 timeline with mock: 0",
      timeline: (view) => ({ status: 200, json: { ...view, mock: 0, watermark: null } }),
      drawn: true,
    },
    {
      label: "realRuns forged as a string naming the run, with a timeline saying mock: false",
      timeline: (view) => ({ status: 200, json: { ...view, mock: false, watermark: null } }),
      realRuns: RUN,
      drawn: true,
    },
  ];
  for (const { label, timeline, realRuns, drawn } of malformed) {
    it(`MOCK and the band stay on for ${label}`, async () => {
      const page = await (await browser()).newPage();
      let answered = 0;
      await forgeState(page, (s) => {
        s.realRuns = realRuns === undefined ? [RUN] : realRuns;
      });
      await page.route("**/timeline/**", async (route) => {
        const response = await route.fetch();
        const view = (await response.json()) as Record<string, unknown>;
        const { status, json } = timeline(view);
        await route.fulfill({ response, status, json });
        answered += 1;
      });
      await page.goto(server.url);
      await page.locator("#frameinfo").filter({ hasText: "frame" }).waitFor();
      await expect.poll(() => answered, { timeout: 10_000 }).toBeGreaterThan(0);
      if (drawn) {
        // The answer was taken as this run's timeline: the replay line is drawn from it.
        await page.locator("#joininfo").filter({ hasText: "replay:" }).waitFor({ timeout: 10_000 });
      }
      await page.waitForRequest("**/api/state", { timeout: 10_000 });
      await page.waitForTimeout(100);
      expect(await watermark(page)).toEqual([true, true]);
      expect(await page.locator("#wmband").textContent()).toBe("MOCK · NOT EVIDENCE");
      await page.close();
    }, 60_000);
  }

  // Issue #824 NB2: a failed refresh drops the held timeline, so an earlier mock: false can
  // never keep the watermark off. The state's events are trimmed until `trim` is cleared,
  // which changes the page's timeline key and so makes it fetch /timeline again.
  const refreshFailures: readonly { label: string; answer: (route: Route) => Promise<void> }[] = [
    {
      label: "answers 500 (body saying mock: false)",
      answer: async (route) => {
        const response = await route.fetch();
        const view = (await response.json()) as Record<string, unknown>;
        await route.fulfill({ response, status: 500, json: { ...view, mock: false } });
      },
    },
    { label: "is aborted", answer: (route) => route.abort() },
  ];
  for (const { label, answer } of refreshFailures) {
    it(`a run shown real goes back to MOCK when its next /timeline ${label}`, async () => {
      const page = await (await browser()).newPage();
      let trim = true;
      let failing = false;
      let failed = 0;
      await forgeState(page, (s) => {
        s.realRuns = [RUN];
        if (trim) s.events = [];
      });
      await page.route("**/timeline/**", async (route) => {
        if (failing) {
          await answer(route);
          failed += 1;
          return;
        }
        const response = await route.fetch();
        const view = (await response.json()) as Record<string, unknown>;
        await route.fulfill({ response, json: { ...view, mock: false, watermark: null } });
      });
      await page.goto(server.url);
      // Control: both marks say real, so it is off.
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
      expect(await watermark(page)).toEqual([false, false]);
      // The next refresh fails: the held mock: false is dropped and the watermark is back on.
      failing = true;
      trim = false;
      await expect.poll(() => failed, { timeout: 10_000 }).toBeGreaterThan(0);
      await page.locator("#wm").waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForRequest("**/api/state", { timeout: 10_000 });
      await page.waitForTimeout(100);
      expect(await watermark(page)).toEqual([true, true]);
      await page.close();
    }, 60_000);
  }

  it("a late answer to an older refresh never takes the watermark off after a newer refresh failed", async () => {
    // Issue #824 NB2, out of order: refresh 1 is held; refresh 2 answers 500; then refresh 1's
    // answer arrives saying mock: false. It is no longer the latest request, so it must be
    // ignored. Later refreshes are left unanswered, so nothing else can turn it back on.
    const page = await (await browser()).newPage();
    let phase = 0;
    await forgeState(page, (s) => {
      s.realRuns = [RUN];
      const events = s.events as unknown[];
      if (phase < 2) s.events = events.slice(0, phase);
    });
    let requests = 0;
    let lateAnswered = false;
    const held: (() => void)[] = [];
    let releaseLate: () => void = () => undefined;
    const late = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });
    await page.route("**/timeline/**", async (route) => {
      const n = requests;
      requests += 1;
      if (n === 2) {
        await route.fulfill({ status: 500, json: { mock: false } });
        return;
      }
      if (n > 2) {
        await new Promise<void>((resolve) => held.push(resolve));
        await route.abort().catch(() => undefined);
        return;
      }
      if (n === 1) await late;
      const response = await route.fetch();
      const view = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...view, mock: false, watermark: null } });
      if (n === 1) lateAnswered = true;
    });
    try {
      await page.goto(server.url);
      // Control: refresh 0 says real and the state names the run, so it is off.
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
      phase = 1;
      await expect.poll(() => requests, { timeout: 10_000 }).toBe(2);
      phase = 2;
      // Refresh 2 fails and the page tries again (refresh 3, left unanswered): it is back on.
      await expect.poll(() => requests, { timeout: 10_000 }).toBeGreaterThan(3);
      await page.locator("#wm").waitFor({ state: "visible", timeout: 5_000 });
      // Refresh 1's answer arrives now, saying mock: false: it must not count.
      releaseLate();
      await expect.poll(() => lateAnswered, { timeout: 10_000 }).toBe(true);
      await page.waitForRequest("**/api/state", { timeout: 10_000 });
      await page.waitForTimeout(100);
      expect(await watermark(page)).toEqual([true, true]);
    } finally {
      releaseLate();
      for (const resolve of held.splice(0)) resolve();
      await page.close();
    }
  }, 60_000);

  for (const lateFailure of ["answers 500", "is aborted"] as const) {
    it(`a late failure of an older refresh does not drop the newer timeline (${lateFailure})`, async () => {
      // PR #849 N1: refresh 0 is held; refresh 1 answers mock: false and the watermark comes
      // off; then refresh 0 fails. It was superseded, so it neither drops refresh 1's
      // timeline nor starts a retry. Any further request is left unanswered. The abort case
      // reaches the page's catch path; the 500 case reaches its answer path.
      const page = await (await browser()).newPage();
      let phase = 0;
      await forgeState(page, (s) => {
        s.realRuns = [RUN];
        if (phase === 0) s.events = [];
      });
      let requests = 0;
      let lateAnswered = false;
      const held: (() => void)[] = [];
      let releaseLate: () => void = () => undefined;
      const late = new Promise<void>((resolve) => {
        releaseLate = resolve;
      });
      await page.route("**/timeline/**", async (route) => {
        const n = requests;
        requests += 1;
        if (n === 0) {
          await late;
          if (lateFailure === "is aborted") await route.abort();
          else await route.fulfill({ status: 500, json: { mock: false } });
          lateAnswered = true;
          return;
        }
        if (n > 1) {
          await new Promise<void>((resolve) => held.push(resolve));
          await route.abort().catch(() => undefined);
          return;
        }
        const response = await route.fetch();
        const view = (await response.json()) as Record<string, unknown>;
        await route.fulfill({ response, json: { ...view, mock: false, watermark: null } });
      });
      try {
        await page.goto(server.url);
        await expect.poll(() => requests, { timeout: 10_000 }).toBe(1);
        expect(await watermark(page)).toEqual([true, true]);
        phase = 1;
        // Refresh 1 says real and the state names the run: it comes off.
        await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
        expect(requests).toBe(2);
        // Refresh 0's failure arrives now: it must not count.
        releaseLate();
        await expect.poll(() => lateAnswered, { timeout: 10_000 }).toBe(true);
        await page.waitForRequest("**/api/state", { timeout: 10_000 });
        await page.waitForRequest("**/api/state", { timeout: 10_000 });
        await page.waitForTimeout(100);
        expect(await watermark(page)).toEqual([false, false]);
        expect(requests).toBe(2);
      } finally {
        releaseLate();
        for (const resolve of held.splice(0)) resolve();
        await page.close();
      }
    }, 60_000);
  }

  it("a timeline answer for another run is a failed refresh: MOCK stays on and the page asks again", async () => {
    // PR #849 N2: the first answer is a 200 saying mock: false but naming another run. It is
    // not this run's timeline, so the page keeps MOCK and retries on the next state; the
    // retry's answer is this run's and says real, so only then does the watermark come off.
    const page = await (await browser()).newPage();
    await forgeState(page, (s) => {
      s.realRuns = [RUN];
    });
    let requests = 0;
    await page.route("**/timeline/**", async (route) => {
      const n = requests;
      requests += 1;
      const response = await route.fetch();
      const view = (await response.json()) as Record<string, unknown>;
      const runId = n === 0 ? "run-other" : view.runId;
      await route.fulfill({ response, json: { ...view, runId, mock: false, watermark: null } });
    });
    try {
      await page.goto(server.url);
      await page.locator("#frameinfo").filter({ hasText: "frame" }).waitFor();
      await expect.poll(() => requests, { timeout: 10_000 }).toBeGreaterThan(0);
      expect(await watermark(page)).toEqual([true, true]);
      await expect.poll(() => requests, { timeout: 10_000 }).toBeGreaterThan(1);
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
      expect(await watermark(page)).toEqual([false, false]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("a run that leaves the state and comes back is fetched afresh, never shown from its old view", async () => {
    // PR #849 N3: the run is shown real; then the state lists no runs; then the run is back
    // with the same frames and events. Its old timeline must not count: MOCK stays on until
    // a fresh /timeline answer arrives.
    const page = await (await browser()).newPage();
    let gone = false;
    await forgeState(page, (s) => {
      s.realRuns = [RUN];
      if (gone) s.runs = [];
    });
    const timeline = await timelineSaysRealWhenReleased(page);
    try {
      timeline.release();
      await page.goto(server.url);
      // Control: real, so it is off.
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
      timeline.hold();
      gone = true;
      await page.locator("#wm").waitFor({ state: "visible", timeout: 10_000 });
      gone = false;
      // The run is back: a fresh request is made and held; MOCK stays on meanwhile.
      await expect.poll(timeline.pending, { timeout: 10_000 }).toBe(1);
      await page.waitForRequest("**/api/state", { timeout: 10_000 });
      await page.waitForTimeout(100);
      expect(await watermark(page)).toEqual([true, true]);
      timeline.release();
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
    } finally {
      timeline.release();
      await page.close();
    }
  }, 60_000);

  it("between the state and the timeline arriving the watermark stays on; it comes off only once both say real", async () => {
    const page = await (await browser()).newPage();
    await forgeState(page, (s) => {
      s.realRuns = [RUN];
    });
    const timeline = await timelineSaysRealWhenReleased(page);
    try {
      await page.goto(server.url);
      // The forged state is applied (frames shown) and the timeline answer is still held.
      await page.locator("#frameinfo").filter({ hasText: "frame" }).waitFor();
      await expect.poll(timeline.pending, { timeout: 10_000 }).toBeGreaterThan(0);
      await page.waitForRequest("**/api/state", { timeout: 10_000 });
      expect(await watermark(page)).toEqual([true, true]);
      // The timeline arrives saying mock: false: now both marks say real, and only now it goes.
      timeline.release();
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
      expect(await watermark(page)).toEqual([false, false]);
    } finally {
      timeline.release();
      await page.close();
    }
  }, 60_000);
});

describe("scrubber page on the calc-multi-step demo (RS-04 demo variant, #805)", () => {
  it("drags the slider over ms-slip-then-repair-retry: each verdict shows only from its pinned frame on", async () => {
    // The browser first, so a missing one fails this test with the install hint, never a skip.
    const b = await browser();
    const demo = await startWatchDemo({
      family: "calc-multi-step",
      outDir: tempDir(),
      port: 0,
      pollMs: 20,
    });
    try {
      const report = (await demo.done) as MsReport;
      expect(report.ok).toBe(true);
      const run = "ms-slip-then-repair-retry";
      const trial = report.trials.find((t) => t.runId === run);
      if (trial === undefined) throw new Error("no in-memory trial");
      // The in-memory join (§2.2): the largest frame whose logAfter.lines is below the ordinal.
      const pin = (d: number) =>
        trial.timeline.filter((r) => r.logAfter.lines < d).at(-1)?.frame ?? null;
      const [f1, f2] = [pin(1), pin(2)];
      if (f1 === null || f2 === null) throw new Error("a call is not pinned");
      expect(f1).toBeLessThan(f2);
      const n = trial.timeline.length;
      const page = await b.newPage();
      await page.goto(demo.server.url);
      await page.locator("#run").selectOption(run);
      await page.locator("#joininfo").filter({ hasText: "replay:" }).waitFor();
      for (let i = 0; i < n; i += 1) {
        await page.locator("#scrub").fill(String(i));
        expect(await page.locator("#frameinfo").textContent()).toBe(`frame ${i + 1} / ${n}`);
        const pinned = (await page.locator("#pinned").textContent()) ?? "";
        const want =
          i < f1
            ? "no decision yet"
            : i < f2
              ? `call 1: refuted ORACLE_FAIL`
              : `call 2: verified ORACLE_PASS`;
        expect(pinned, `frame ${i}`).toContain(want);
        if (i >= f1)
          expect(pinned, `frame ${i}`).toContain(`pinned to frame ${(i < f2 ? f1 : f2) + 1}`);
        expect(await page.locator("#unanchored").textContent(), `frame ${i}`).toBe("");
        expect(await page.locator("#wm").isVisible(), `frame ${i}`).toBe(true);
        expect(await page.locator("#wmband").textContent()).toBe("MOCK · NOT EVIDENCE");
      }
      // Jump by decision from the first frame: call 1's frame, then call 2's.
      await page.locator("#scrub").fill("0");
      await page.locator("#nextdec").click();
      expect(await page.locator("#frameinfo").textContent()).toBe(`frame ${f1 + 1} / ${n}`);
      await page.locator("#nextdec").click();
      expect(await page.locator("#frameinfo").textContent()).toBe(`frame ${f2 + 1} / ${n}`);
      await page.close();
    } finally {
      await demo.server.close();
    }
  }, 120_000);
});

describe("scrubber page, two runs", () => {
  it("a decision before the first frame is shown as such and is never a jump target", async () => {
    const page = await (await browser()).newPage();
    await page.goto(twoRuns.url);
    await page.locator("#joininfo").filter({ hasText: "replay:" }).waitFor();
    expect(await page.locator("#run").inputValue()).toBe(RUN_P);
    const at = async () => ({
      frame: (await page.locator("#frameinfo").textContent()) ?? "",
      info: (await page.locator("#joininfo").textContent()) ?? "",
      pinned: (await page.locator("#pinned").textContent()) ?? "",
    });
    await page.locator("#scrub").fill("0");
    // Frame 1: only call 1, which landed before any capture.
    expect(await at()).toEqual({
      frame: "frame 1 / 4",
      info: "replay: 1 of 2 decision(s) at or before this frame",
      pinned: expect.stringContaining("call 1: refuted"),
    });
    expect((await at()).pinned).toContain("· before the first frame");
    // Nothing is earlier than frame 1 to jump to; the next decision is call 2 on frame 2.
    await page.locator("#prevdec").click();
    expect((await at()).frame).toBe("frame 1 / 4");
    await page.locator("#nextdec").click();
    expect(await at()).toEqual({
      frame: "frame 2 / 4",
      info: "replay: 2 of 2 decision(s) at or before this frame",
      pinned: expect.stringContaining("call 2: refuted"),
    });
    expect((await at()).pinned).toContain("· pinned to frame 2");
    // From frame 2 there is no earlier pinned decision: call 1 (frame: null) is no target.
    await page.locator("#prevdec").click();
    expect((await at()).frame).toBe("frame 2 / 4");
    await page.locator("#scrub").fill("3");
    await page.locator("#prevdec").click();
    expect((await at()).frame).toBe("frame 2 / 4");
    await page.locator("#prevdec").click();
    expect((await at()).frame).toBe("frame 2 / 4");
    await page.locator("#nextdec").click();
    expect((await at()).frame).toBe("frame 2 / 4");
    await page.close();
  }, 60_000);

  it("a run switch keeps the watermark on until the new run's own timeline says real", async () => {
    const page = await (await browser()).newPage();
    await forgeState(page, (s) => {
      s.realRuns = [RUN_P, RUN_Q];
    });
    const timeline = await timelineSaysRealWhenReleased(page);
    try {
      await page.goto(twoRuns.url);
      await page.locator("#frameinfo").filter({ hasText: "frame" }).waitFor();
      // Control: run-p's timeline arrives saying real and the state names it: it comes off.
      timeline.release();
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
      expect(await watermark(page)).toEqual([false, false]);
      // Switch to run-q, also named real by the state, with its timeline held: it is back on
      // at once, and stays on while run-q's timeline is on its way.
      timeline.hold();
      await page.locator("#run").selectOption(RUN_Q);
      expect(await watermark(page)).toEqual([true, true]);
      await expect.poll(timeline.pending, { timeout: 10_000 }).toBeGreaterThan(0);
      await page.waitForRequest("**/api/state", { timeout: 10_000 });
      expect(await watermark(page)).toEqual([true, true]);
      timeline.release();
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
      expect(await watermark(page)).toEqual([false, false]);
      // And back to run-p: on again until run-p's timeline is fetched anew and says real.
      timeline.hold();
      await page.locator("#run").selectOption(RUN_P);
      expect(await watermark(page)).toEqual([true, true]);
      await expect.poll(timeline.pending, { timeout: 10_000 }).toBeGreaterThan(0);
      expect(await watermark(page)).toEqual([true, true]);
      timeline.release();
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
    } finally {
      timeline.release();
      await page.close();
    }
  }, 60_000);

  it("switching away and back drops the held timeline: run-p's earlier mock: false never takes the watermark off", async () => {
    // Issue #824 NB2: run-p is shown real; the view switches to run-q, whose timeline never
    // arrives; switching back to run-p must not reuse run-p's earlier view.
    const page = await (await browser()).newPage();
    await forgeState(page, (s) => {
      s.realRuns = [RUN_P, RUN_Q];
    });
    const timeline = await timelineSaysRealWhenReleased(page);
    try {
      await page.goto(twoRuns.url);
      await page.locator("#frameinfo").filter({ hasText: "frame" }).waitFor();
      // Control: run-p's timeline arrives saying real and the state names it: it comes off.
      timeline.release();
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
      // To run-q, whose timeline is held and never answered while we look.
      timeline.hold();
      await page.locator("#run").selectOption(RUN_Q);
      await expect.poll(timeline.pending, { timeout: 10_000 }).toBe(1);
      expect(await watermark(page)).toEqual([true, true]);
      // Back to run-p: run-q's answer never came, and run-p's earlier view must not count.
      await page.locator("#run").selectOption(RUN_P);
      expect(await watermark(page)).toEqual([true, true]);
      await expect.poll(timeline.pending, { timeout: 10_000 }).toBe(2);
      await page.waitForRequest("**/api/state", { timeout: 10_000 });
      await page.waitForTimeout(100);
      expect(await watermark(page)).toEqual([true, true]);
      // run-p's fresh timeline arrives saying real: only now does it come off again.
      timeline.release();
      await page.locator("#wm").waitFor({ state: "hidden", timeout: 10_000 });
      expect(await page.locator("#run").inputValue()).toBe(RUN_P);
    } finally {
      timeline.release();
      await page.close();
    }
  }, 60_000);

  // PR #849 B1: run-p's request A is held; switching to run-q and back sends request B for
  // run-p with the same timeline key as A. B is the latest: it answers mock: true, or it
  // answers 500 and its retry is left unanswered. Then A's answer arrives saying mock: false.
  // A was superseded, so the watermark must stay on.
  for (const newer of ["500", "mock-true"] as const) {
    it(`a superseded run-p request's late mock: false is ignored after a newer one with the same key (${newer})`, async () => {
      const page = await (await browser()).newPage();
      await forgeState(page, (s) => {
        s.realRuns = [RUN_P, RUN_Q];
      });
      const urls: string[] = [];
      let lateAnswered = false;
      let newerAnswered = false;
      let releaseLate: () => void = () => undefined;
      const late = new Promise<void>((resolve) => {
        releaseLate = resolve;
      });
      const never: (() => void)[] = [];
      await page.route("**/timeline/**", async (route) => {
        const n = urls.length;
        urls.push(route.request().url());
        const real = async () => {
          const response = await route.fetch();
          const view = (await response.json()) as Record<string, unknown>;
          return { response, view };
        };
        if (n === 0) {
          // run-p, request A: held, answered last, saying mock: false.
          await late;
          const { response, view } = await real();
          await route.fulfill({ response, json: { ...view, mock: false, watermark: null } });
          lateAnswered = true;
          return;
        }
        if (n === 1) {
          const { response, view } = await real();
          await route.fulfill({ response, json: view });
          return;
        }
        if (n === 2) {
          // run-p, request B: the newer one, same key as A.
          if (newer === "500") await route.fulfill({ status: 500, json: { mock: false } });
          else {
            const { response, view } = await real();
            await route.fulfill({ response, json: { ...view, mock: true } });
          }
          newerAnswered = true;
          return;
        }
        await new Promise<void>((resolve) => never.push(resolve));
        await route.abort().catch(() => undefined);
      });
      try {
        await page.goto(twoRuns.url);
        await page.locator("#frameinfo").filter({ hasText: "frame" }).waitFor();
        await expect.poll(() => urls.length, { timeout: 10_000 }).toBe(1);
        await page.locator("#run").selectOption(RUN_Q);
        await expect.poll(() => urls.length, { timeout: 10_000 }).toBe(2);
        await page.locator("#run").selectOption(RUN_P);
        await expect.poll(() => newerAnswered, { timeout: 10_000 }).toBe(true);
        await page.waitForRequest("**/api/state", { timeout: 10_000 });
        await page.waitForRequest("**/api/state", { timeout: 10_000 });
        await page.waitForTimeout(100);
        expect(urls.map((u) => u.split("/").pop())).toEqual(
          newer === "500" ? [RUN_P, RUN_Q, RUN_P, RUN_P] : [RUN_P, RUN_Q, RUN_P],
        );
        expect(await watermark(page)).toEqual([true, true]);
        // Request A's answer arrives now. It was superseded.
        releaseLate();
        await expect.poll(() => lateAnswered, { timeout: 10_000 }).toBe(true);
        await page.waitForRequest("**/api/state", { timeout: 10_000 });
        await page.waitForTimeout(100);
        expect(await watermark(page)).toEqual([true, true]);
        expect(await page.locator("#run").inputValue()).toBe(RUN_P);
      } finally {
        releaseLate();
        for (const resolve of never.splice(0)) resolve();
        await page.close();
      }
    }, 60_000);
  }
});
