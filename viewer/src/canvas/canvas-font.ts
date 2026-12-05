export const MIN_CANVAS_FONT_PX = 12;

let minFontPxObserved = Infinity;

export function resetMinCanvasFontObserved() {
  minFontPxObserved = Infinity;
}

export function getMinCanvasFontObserved(): number {
  return minFontPxObserved;
}

export function parseCanvasFontPx(fontSpec: string): number {
  const match = /(\d+(?:\.\d+)?)px\b/.exec(fontSpec);
  return match ? Number.parseFloat(match[1]!) : MIN_CANVAS_FONT_PX;
}

function shouldThrowOnSmallFont(): boolean {
  if (
    typeof globalThis !== "undefined" &&
    (globalThis as Record<string, unknown>).__MYCO_ASSERT_CANVAS_FONT__ === true
  ) {
    return true;
  }
  if (typeof import.meta !== "undefined" && (import.meta as { env?: { DEV?: boolean } }).env?.DEV) {
    return true;
  }
  return typeof process !== "undefined" && process.env?.NODE_ENV !== "production";
}

/**
 * Dev-only (and test-enabled) guard enforcing the 12 px canvas font floor.
 */
export function setCanvasFont(ctx: CanvasRenderingContext2D, fontSpec: string): void {
  const px = parseCanvasFontPx(fontSpec);
  if (px < minFontPxObserved) {
    minFontPxObserved = px;
  }
  if (px < MIN_CANVAS_FONT_PX && shouldThrowOnSmallFont()) {
    throw new Error(`Canvas font size ${px}px is below ${MIN_CANVAS_FONT_PX}px floor: ${fontSpec}`);
  }
  ctx.font = fontSpec;
}
