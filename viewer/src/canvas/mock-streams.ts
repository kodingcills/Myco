import tokens from "../../../docs/design/tokens.json";
import { setCanvasFont } from "./canvas-font.ts";
import { CANVAS_FONT_FAMILY, canvasColor } from "./canvas-palette.ts";
import type { CanvasNode, CanvasScenario, ZoomLevel } from "./types.ts";

export const MAX_ACTIVE_STREAMS = 12;
export const MOCK_FRAME_LABEL = "Mock · Not evidence";

export function selectActiveStreamIds(params: {
  nodes: readonly CanvasNode[];
  zoomLevel: ZoomLevel;
  focusedNodeId?: string;
  previewsEnabled: boolean;
  visibleNodeIds?: ReadonlySet<string>;
  scenario?: CanvasScenario;
  liveShelfNodeIds?: readonly string[];
}): string[] {
  const {
    nodes,
    zoomLevel,
    focusedNodeId,
    previewsEnabled,
    visibleNodeIds,
    scenario = "w1",
    liveShelfNodeIds = [],
  } = params;

  if (focusedNodeId) {
    return nodes.some((n) => n.id === focusedNodeId) ? [focusedNodeId] : [];
  }
  if (!previewsEnabled) {
    return [];
  }
  // Scale mode shows the 12-node Live shelf at Group zoom; those 12 mini-cards stream at 2 fps.
  if (scenario === "scale" && liveShelfNodeIds.length > 0) {
    return liveShelfNodeIds.slice(0, MAX_ACTIVE_STREAMS);
  }
  if (zoomLevel === "group") {
    return [];
  }
  const active: string[] = [];
  for (const node of nodes) {
    if (visibleNodeIds && !visibleNodeIds.has(node.id)) continue;
    if (
      node.status === "running" ||
      node.status === "vision-fallback" ||
      node.status === "takeover"
    ) {
      active.push(node.id);
      if (active.length >= MAX_ACTIVE_STREAMS) break;
    }
  }
  return active;
}

/** Catmull-Rom spline interpolation over 2D waypoints for smooth agent cursor motion (4 Hz samples). */
export function evaluateSplineCursor(
  waypoints: ReadonlyArray<{ x: number; y: number; label: string }>,
  phase: number,
): { x: number; y: number; label: string } {
  if (!waypoints.length) return { x: 0.5, y: 0.5, label: "" };
  if (waypoints.length === 1) return waypoints[0]!;
  const n = waypoints.length;
  const scaled = (((phase % 1) + 1) % 1) * n;
  const idx = Math.floor(scaled);
  const u = scaled - idx;
  const p0 = waypoints[(idx - 1 + n) % n]!;
  const p1 = waypoints[idx % n]!;
  const p2 = waypoints[(idx + 1) % n]!;
  const p3 = waypoints[(idx + 2) % n]!;
  const u2 = u * u;
  const u3 = u2 * u;
  const x =
    0.5 *
    (2 * p1.x +
      (-p0.x + p2.x) * u +
      (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * u2 +
      (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * u3);
  const y =
    0.5 *
    (2 * p1.y +
      (-p0.y + p2.y) * u +
      (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * u2 +
      (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * u3);
  return { x, y, label: p1.label };
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

export function drawSpreadsheetMockFrame(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  node: CanvasNode,
  tickMs: number,
  options: { pixelMode?: boolean; detailed?: boolean } = {},
) {
  const { font } = tokens;
  const color = canvasColor;
  const detailed = options.detailed ?? false;
  const bodyFont = `400 ${font.size.body.size}px ${CANVAS_FONT_FAMILY}`;
  const smallFont = `500 ${font.size.small.size}px ${CANVAS_FONT_FAMILY}`;
  const dataFont = `400 ${font.size.data.size}px ${CANVAS_FONT_FAMILY}`;

  ctx.save();
  ctx.fillStyle = color.bg.canvas;
  ctx.fillRect(0, 0, w, h);

  // Top app bar with mandatory "Mock · Not evidence" label on EVERY mock frame
  const barH = detailed ? 32 : 20;
  ctx.fillStyle = color.bg.surface2;
  ctx.fillRect(0, 0, w, barH);

  ctx.textBaseline = "middle";
  if (detailed) {
    setCanvasFont(ctx, smallFont);
    ctx.fillStyle = color.text.secondary;
    ctx.fillText(`${node.appTarget}  Q3_Prices`, 12, barH / 2);

    setCanvasFont(ctx, dataFont);
    const labelW = ctx.measureText(MOCK_FRAME_LABEL).width;
    const pillW = labelW + 16;
    const pillX = w - pillW - 8;
    roundRect(ctx, pillX, 6, pillW, 20, tokens.radius.control);
    ctx.fillStyle = color.bg.surface3;
    ctx.fill();
    ctx.fillStyle = color.text.secondary;
    ctx.fillText(MOCK_FRAME_LABEL, pillX + 8, barH / 2);
  } else {
    // Compact thumbnail still carries Mock · Not evidence at >= 12 px
    setCanvasFont(ctx, dataFont);
    ctx.fillStyle = color.text.secondary;
    ctx.fillText(MOCK_FRAME_LABEL, 6, barH / 2);
  }

  // Spreadsheet grid (28px row height in Focus; scaled rows in mini thumbnail)
  const cols = detailed ? 5 : 4;
  const gutterW = detailed ? 36 : 20;
  const gridTop = barH;
  const rowH = detailed ? 28 : Math.max(16, Math.floor((h - gridTop) / 4));
  const rows = detailed
    ? Math.max(5, Math.min(12, Math.floor((h - gridTop) / rowH) - 1))
    : Math.max(2, Math.floor((h - gridTop) / rowH) - 1);
  const cellW = (w - gutterW) / cols;

  const colHeaders = ["A  Item #", "B  Category", "C  UnitPrice", "D  AvgPrice", "E  OverList"];
  ctx.fillStyle = color.bg.surface1;
  ctx.fillRect(0, gridTop, w, rowH);

  // Subtle internal spreadsheet gridlines
  ctx.strokeStyle = color.border.subtle;
  ctx.lineWidth = 1;
  for (let c = 0; c <= cols; c++) {
    const x = Math.round(gutterW + c * cellW) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, gridTop);
    ctx.lineTo(x, gridTop + (rows + 1) * rowH);
    ctx.stroke();
  }
  for (let r = 0; r <= rows + 1; r++) {
    const y = Math.round(gridTop + r * rowH) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  // Column header text (12px)
  if (detailed) {
    setCanvasFont(ctx, smallFont);
    ctx.fillStyle = color.text.tertiary;
    for (let c = 0; c < cols; c++) {
      ctx.fillText(colHeaders[c] ?? "", gutterW + c * cellW + 8, gridTop + rowH / 2);
    }
  } else {
    setCanvasFont(ctx, dataFont);
    ctx.fillStyle = color.text.tertiary;
    const shortCols = ["A", "B", "C", "D"];
    for (let c = 0; c < cols; c++) {
      ctx.fillText(shortCols[c] ?? "", gutterW + c * cellW + 6, gridTop + rowH / 2);
    }
  }

  const priceField =
    node.pinnedFields.find((f) => f.id === "C9" || f.id === "rows")?.value ?? "2.75";
  const avgField = node.pinnedFields.find((f) => f.id === "avgPrice")?.value ?? "3.12";
  const overField = node.pinnedFields.find((f) => f.id === "overList")?.value ?? "false";

  const isPaused = Boolean(node.paused || options.pixelMode || node.status === "failed");
  const activeRow = isPaused ? 2 : Math.floor((tickMs / 1000) % Math.max(1, rows - 1)) + 1;
  const parsedPrice = Number.parseFloat(priceField.replace(/,/g, "")) || 2.75;

  for (let r = 0; r < rows; r++) {
    const ry = gridTop + (r + 1) * rowH;
    ctx.fillStyle = color.bg.surface1;
    ctx.fillRect(0, ry, gutterW, rowH - 1);

    setCanvasFont(ctx, dataFont);
    ctx.fillStyle = color.text.tertiary;
    ctx.fillText(String(r + 1), detailed ? 10 : 5, ry + rowH / 2);

    const rowValues = [
      `Item-${1040 + r}`,
      r % 2 === 0 ? "Fasteners" : "Valves",
      r === activeRow ? priceField : (parsedPrice + r * 0.35).toFixed(2),
      avgField,
      r === activeRow ? overField : "false",
    ];
    const isNumericCol = [false, false, true, true, false];

    for (let c = 0; c < cols; c++) {
      const cx = gutterW + c * cellW;
      if (r === activeRow && c === 2 && !options.pixelMode) {
        ctx.fillStyle = color.bg.surface3;
        ctx.fillRect(cx + 1, ry + 1, cellW - 2, rowH - 2);
        // 1.5px text.primary outline on target element
        ctx.strokeStyle = color.text.primary;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(cx + 1, ry + 1, cellW - 2, rowH - 2);
      }

      if (detailed) {
        setCanvasFont(ctx, isNumericCol[c] ? dataFont : bodyFont);
        ctx.fillStyle = r === activeRow && c === 2 ? color.text.primary : color.text.secondary;
        ctx.fillText(rowValues[c] ?? "", cx + 8, ry + rowH / 2);
      } else if (c === 2) {
        setCanvasFont(ctx, dataFont);
        ctx.fillStyle = r === activeRow ? color.text.primary : color.text.tertiary;
        const compactVal = rowValues[c] ?? "";
        ctx.fillText(compactVal.slice(0, 5), cx + 2, ry + rowH / 2);
      }
    }
  }

  // Pixel mode overlay on umbrella: Row 3 (r = 2, 1-indexed row 3) -> B3 resolved (red), A3 expected (green dashed)
  if (options.pixelMode && node.pixelTarget) {
    const row3Index = 2; // 0-indexed row 2 = spreadsheet row 3 (A3, B3)
    const expectedX = gutterW; // col A
    const targetX = gutterW + cellW; // col B
    const boxY = gridTop + (row3Index + 1) * rowH;

    // Expected element A3 'Item #' — 1.5px dashed 4/4 in verdict.verified.fg
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = color.verdict.verified.fg;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(expectedX + 2, boxY + 2, cellW - 4, rowH - 4);
    ctx.restore();

    // Resolved target B3 'Category' — 1.5px solid in verdict.failed.fg
    ctx.fillStyle = color.verdict.failed.fill;
    ctx.fillRect(targetX + 2, boxY + 2, cellW - 4, rowH - 4);
    ctx.strokeStyle = color.verdict.failed.fg;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(targetX + 2, boxY + 2, cellW - 4, rowH - 4);

    ctx.restore();
    return;
  }

  // Agent cursor: 12px arrow in text.primary smoothed with Catmull-Rom spline between 4 Hz samples
  const hideCursor = node.status === "takeover" || Boolean(node.takeover?.active) || isPaused;
  if (!hideCursor && node.cursor?.waypoints.length) {
    const phase = (tickMs % 3600) / 3600;
    const pt = evaluateSplineCursor(node.cursor.waypoints, phase);
    const cx = Math.max(8, Math.min(w - 16, pt.x * w));
    const cy = Math.max(barH + 6, Math.min(h - 14, pt.y * h));
    ctx.fillStyle = color.text.primary;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + 9, cy + 6);
    ctx.lineTo(cx + 4, cy + 7);
    ctx.lineTo(cx + 1.5, cy + 12);
    ctx.closePath();
    ctx.fill();
  }

  ctx.restore();
}

interface StreamBuffer {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  lastDrawMs: number;
}

/** Manages up to 12 offscreen mock stream buffers at ~2 fps staggered for Scale Live shelf and Card previews. */
export class MockStreamPool {
  private buffers = new Map<string, StreamBuffer>();
  private frameIntervalMs = 500; // 2 fps per §4 Scale mode spec

  getThumbnail(node: CanvasNode, nowMs: number, slotIndex: number): HTMLCanvasElement | undefined {
    if (typeof document === "undefined") return undefined;
    let buf = this.buffers.get(node.id);
    if (!buf) {
      if (this.buffers.size >= MAX_ACTIVE_STREAMS) {
        const oldest = this.buffers.keys().next().value;
        if (oldest) this.buffers.delete(oldest);
      }
      const canvas = document.createElement("canvas");
      canvas.width = 184;
      canvas.height = 76;
      const ctx = canvas.getContext("2d");
      if (!ctx) return undefined;
      buf = { canvas, ctx, lastDrawMs: -Infinity };
      this.buffers.set(node.id, buf);
    }
    const staggerOffset = (slotIndex % MAX_ACTIVE_STREAMS) * 38;
    if (nowMs - buf.lastDrawMs >= this.frameIntervalMs) {
      buf.lastDrawMs = nowMs - (nowMs % this.frameIntervalMs) + staggerOffset * 0.2;
      drawSpreadsheetMockFrame(buf.ctx, buf.canvas.width, buf.canvas.height, node, nowMs);
    }
    return buf.canvas;
  }

  prune(activeIds: ReadonlySet<string>) {
    for (const id of this.buffers.keys()) {
      if (!activeIds.has(id)) this.buffers.delete(id);
    }
  }
}
