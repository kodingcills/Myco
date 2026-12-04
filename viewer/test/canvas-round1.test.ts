import { expect, test } from "vitest";
import tokens from "../../docs/design/tokens.json" with { type: "json" };
import {
  computeFitCamera,
  createCanvasMotionState,
  FIT_GROUP_MAX_ZOOM,
  FIT_MIN_PAD,
  nodeDimensions,
  renderCanvasWorld,
  type StableFitState,
  stableFitCamera,
} from "../src/canvas/canvas-renderer.ts";
import { MockStreamPool } from "../src/canvas/mock-streams.ts";
import type { CanvasSnapshot } from "../src/canvas/types.ts";
import { buildCanvasSnapshot, desktopLabel, sourceBadgeText } from "../src/canvas/w1-timeline.ts";

// Issue 1111 round 1: fit to window and the should-fix items, at the unit level.

function allNodesInView(snap: CanvasSnapshot, w: number, h: number) {
  const cam = computeFitCamera(snap, w, h);
  const outside = snap.nodes.filter((n) => {
    const d = nodeDimensions(n);
    const x = n.x * cam.zoom + cam.panX;
    const y = n.y * cam.zoom + cam.panY;
    return x < 0 || y < 0 || x + d.w * cam.zoom > w || y + d.h * cam.zoom > h;
  });
  return { cam, outside: outside.map((n) => n.id) };
}

test("fit camera puts every node in view at 1024, 1280 and 1440, at t=20 and at the end", () => {
  // Stage heights below subtract the 40px top bar, 36px needs-you strip and 44px bottom bar.
  for (const [w, cols] of [
    [1024, 1],
    [1280, 1],
    [1440, 2],
  ] as const) {
    for (const t of [20, 60]) {
      const snap = buildCanvasSnapshot(
        "w1",
        t,
        { "extract-umbrella": { forkedFromCp1: true } },
        {},
        false,
        {},
        { stageCols: cols },
      );
      const { cam, outside } = allNodesInView(snap, w, 900 - 40 - 36 - 44);
      expect(outside, `${w} t=${t}`).toEqual([]);
      // Cards only ever render at 100%; anything smaller uses the crisp Group level.
      expect(cam.zoom === 1 || cam.zoom <= FIT_GROUP_MAX_ZOOM, `${w} t=${t} zoom ${cam.zoom}`).toBe(
        true,
      );
    }
  }
});

test("fit camera keeps cards at 100% when the graph fits with the minimum padding", () => {
  const snap = buildCanvasSnapshot("w1", 0, {}, {}, false, {}, { stageCols: 2 });
  expect(FIT_MIN_PAD).toBe(tokens.space["2"]);
  expect(computeFitCamera(snap, 1440, 780).zoom).toBe(1);
  expect(computeFitCamera(snap, 600, 400).zoom).toBeLessThanOrEqual(FIT_GROUP_MAX_ZOOM);
});

test("stable fit: during a played run the level changes at most once and the Group zoom only shrinks, with every node in view", () => {
  for (const [w, cols] of [
    [1440, 2],
    [1280, 1],
    [1024, 1],
  ] as const) {
    for (const h of [820, 780, 720]) {
      let state: StableFitState | null = null;
      let levelSwitches = 0;
      let plainSwitches = 0;
      let lastPlain: number | undefined;
      const groupZooms = new Set<number>();
      for (let t = 0; t <= 60; t += 0.25) {
        const snap = buildCanvasSnapshot(
          "w1",
          t,
          { "extract-umbrella": { forkedFromCp1: true } },
          {},
          false,
          {},
          { stageCols: cols },
        );
        const plain = computeFitCamera(snap, w, h).zoom >= 1 ? 1 : 0;
        if (lastPlain !== undefined && plain !== lastPlain) plainSwitches++;
        lastPlain = plain;
        const prevLevel: StableFitState["level"] | undefined = state?.level;
        const next = stableFitCamera(snap, w, h, state);
        if (prevLevel && next.state.level !== prevLevel) levelSwitches++;
        if (prevLevel === "group") expect(next.state.level).toBe("group");
        if (state?.level === "group") expect(next.state.zoom).toBeLessThanOrEqual(state.zoom);
        if (next.state.level === "group") groupZooms.add(next.state.zoom);
        state = next.state;
        const cam = next.camera;
        for (const n of snap.nodes) {
          const d = nodeDimensions(n);
          const x = n.x * cam.zoom + cam.panX;
          const y = n.y * cam.zoom + cam.panY;
          expect(x >= 0 && y >= 0 && x + d.w * cam.zoom <= w && y + d.h * cam.zoom <= h).toBe(true);
        }
      }
      expect(levelSwitches, `${w}x${h}`).toBeLessThanOrEqual(1);
      expect(groupZooms.size, `${w}x${h}`).toBeLessThanOrEqual(4);
      if (w === 1440 && h === 820) {
        // The plain fit is what thrashed in round 1; the stable fit removes that.
        expect(plainSwitches).toBeGreaterThanOrEqual(2);
      }
    }
  }
});

function recordingCtx() {
  const fills: Array<{ text: string; color: string }> = [];
  let fillStyle = "";
  const ctx = new Proxy(
    {
      get fillStyle() {
        return fillStyle;
      },
      set fillStyle(v: string) {
        fillStyle = v;
      },
      fillText(text: string) {
        fills.push({ text, color: fillStyle });
      },
      measureText(s: string) {
        return { width: s.length * 7 };
      },
    } as Record<string, unknown>,
    {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return () => {};
      },
      set(target, prop, value) {
        target[prop as string] = value;
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;
  return { ctx, fills };
}

function renderTexts(snap: CanvasSnapshot) {
  const { ctx, fills } = recordingCtx();
  renderCanvasWorld({
    ctx,
    width: 2400,
    height: 1600,
    dpr: 1,
    snapshot: snap,
    camera: { panX: 0, panY: 0, zoom: 1 },
    previewsEnabled: false,
    nowMs: 0,
    reducedMotion: true,
    streamPool: new MockStreamPool(),
    motionState: createCanvasMotionState(),
  });
  return fills;
}

test("retired chips are grey and collapsed Verified chips do not repeat the word Verified", () => {
  const snap = buildCanvasSnapshot("w1", 40, { "extract-umbrella": { forkedFromCp1: true } });
  const globex = snap.nodes.find((n) => n.id === "extract-globex")!;
  expect(globex.status).toBe("failed");
  expect(globex.supersededBy).toBe("globex·2");
  const fills = renderTexts(snap);
  // The retired chip draws "Failed" then ", replaced by …". The live umbrella card (its fork is
  // still running) keeps the red failed accent; only the retired chip turns grey.
  const replacedAt = fills.findIndex((f) => f.text.startsWith(", replaced by"));
  expect(replacedAt).toBeGreaterThan(0);
  const retiredWord = fills.slice(0, replacedAt).findLast((f) => f.text === "Failed")!;
  expect(retiredWord.color).toBe(tokens.color.canvas.verdict.retired);
  expect(retiredWord.color).not.toBe(tokens.color.canvas.verdict.failed);
  const liveFailed = fills.filter(
    (f) => f.text === "Failed" && f.color === tokens.color.canvas.verdict.failed,
  );
  expect(liveFailed.length).toBeGreaterThan(0);
  const verifiedChips = snap.nodes.filter((n) => n.status === "verified").length;
  expect(verifiedChips).toBeGreaterThan(5);
  expect(fills.filter((f) => f.text === "Verified")).toEqual([]);
});

test("a failed node whose retry is already running offers no second Retry, Fork or Take over", () => {
  const running = buildCanvasSnapshot("w1", 22);
  const globex = running.nodes.find((n) => n.id === "extract-globex")!;
  expect(globex.status).toBe("failed");
  expect(globex.supersededBy).toBeUndefined();
  expect(globex.replacementRunning).toBe("globex·2");
  // The umbrella failure at 0:30 has no retry yet, so it still offers recovery.
  const paused = buildCanvasSnapshot("w1", 30);
  const umbrella = paused.nodes.find((n) => n.id === "extract-umbrella")!;
  expect(umbrella.status).toBe("failed");
  expect(umbrella.replacementRunning).toBeUndefined();
});

test("plain words: no d1, cp1, retry@cp1, app-api ✓, ocr ~, or camelCase field labels reach the screen", () => {
  expect(desktopLabel("d1")).toBe("Desktop 1");
  for (const s of ["app-api", "a11y", "file", "ocr", "pixels"] as const) {
    expect(sourceBadgeText(s)).not.toMatch(/[✓~]|app-api|ocr|a11y/);
  }
  const banned = [
    /\bcp[12]\b/,
    /@cp1/,
    /\bd[12]\b/,
    /✓/,
    / ~/,
    /skuCount|avgPrice|overList/,
    /\bho-\d/,
  ];
  for (const t of [20, 30, 45, 60]) {
    const snap = buildCanvasSnapshot("w1", t, { "extract-umbrella": { forkedFromCp1: true } });
    const texts = renderTexts(snap).map((f) => f.text);
    const shown = [
      ...texts,
      ...snap.nodes.flatMap((n) => [
        ...n.pinnedFields.map((f) => f.label),
        ...n.checkpoints.map((c) => c.label),
        n.pixelTarget?.caption ?? "",
      ]),
      ...snap.edges.map((e) => e.label ?? ""),
    ];
    for (const re of banned) {
      expect(
        shown.filter((s) => re.test(s)),
        `t=${t} ${re}`,
      ).toEqual([]);
    }
  }
});
