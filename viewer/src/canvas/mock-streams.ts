import tokens from "../../../docs/design/tokens.json";
import type { CanvasNode, ZoomLevel } from "./types.ts";

export const MAX_ACTIVE_STREAMS = 12;

export function selectActiveStreamIds(params: {
  nodes: readonly CanvasNode[];
  zoomLevel: ZoomLevel;
  focusedNodeId?: string;
  previewsEnabled: boolean;
  visibleNodeIds?: ReadonlySet<string>;
}): string[] {
  const { nodes, zoomLevel, focusedNodeId, previewsEnabled, visibleNodeIds } = params;
  if (focusedNodeId) {
    return nodes.some((n) => n.id === focusedNodeId) ? [focusedNodeId] : [];
  }
  if (zoomLevel === "group" || !previewsEnabled) {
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

/** Catmull-Rom spline interpolation over 2D waypoints for smooth agent cursor motion. */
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

export function drawSpreadsheetMockFrame(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  node: CanvasNode,
  tickMs: number,
  options: { pixelMode?: boolean; detailed?: boolean } = {},
) {
  const { color, font } = tokens;
  const detailed = options.detailed ?? false;
  ctx.fillStyle = color.bg.canvas;
  ctx.fillRect(0, 0, w, h);

  // Title / formula bar
  const barH = detailed ? 32 : 16;
  ctx.fillStyle = color.bg.surface2;
  ctx.fillRect(0, 0, w, barH);
  ctx.fillStyle = color.border.subtle;
  ctx.fillRect(0, barH - 1, w, 1);

  ctx.font = `${detailed ? 11 : 9}px ${font.family.mono}`;
  ctx.textBaseline = "middle";
  ctx.fillStyle = color.text.secondary;
  const headerText = `${node.appTarget} · Q3_Prices`;
  ctx.fillText(headerText, detailed ? 10 : 5, barH / 2);

  // EXAMPLE DATA watermark pill in live mock frame (never real evidence)
  if (detailed) {
    const badgeW = 94;
    ctx.fillStyle = color.bg.surface3;
    ctx.fillRect(w - badgeW - 8, 6, badgeW, 20);
    ctx.strokeStyle = color.border.strong;
    ctx.strokeRect(w - badgeW - 8 + 0.5, 6.5, badgeW - 1, 19);
    ctx.fillStyle = color.text.secondary;
    ctx.fillText("EXAMPLE DATA", w - badgeW - 2, 16);
  }

  // Grid dimensions
  const cols = detailed ? 5 : 4;
  const rows = detailed ? 9 : 5;
  const gutterW = detailed ? 36 : 18;
  const gridTop = barH;
  const cellW = (w - gutterW) / cols;
  const cellH = (h - gridTop) / (rows + 1);

  const colHeaders = [
    "A · Item #",
    "B · Category",
    "C · UnitPrice",
    "D · AvgPrice",
    "E · OverList",
  ];
  ctx.fillStyle = color.bg.surface1;
  ctx.fillRect(0, gridTop, w, cellH);

  // Column & row lines
  ctx.strokeStyle = color.border.subtle;
  ctx.lineWidth = 1;
  for (let c = 0; c <= cols; c++) {
    const x = Math.round(gutterW + c * cellW) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, gridTop);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let r = 0; r <= rows; r++) {
    const y = Math.round(gridTop + (r + 1) * cellH) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  // Header labels
  ctx.font = `${detailed ? 11 : 8}px ${font.family.mono}`;
  ctx.fillStyle = color.text.tertiary;
  for (let c = 0; c < cols; c++) {
    const label = detailed ? colHeaders[c]! : colHeaders[c]!.slice(0, 5);
    ctx.fillText(label, gutterW + c * cellW + 4, gridTop + cellH / 2);
  }

  const priceField =
    node.pinnedFields.find((f) => f.id === "C9" || f.id === "rows")?.value ?? "2.75";
  const avgField = node.pinnedFields.find((f) => f.id === "avgPrice")?.value ?? "3.12";
  const overField = node.pinnedFields.find((f) => f.id === "overList")?.value ?? "false";

  const activeRow = node.paused ? 2 : Math.floor((tickMs / 900) % Math.max(1, rows - 1)) + 1;

  for (let r = 0; r < rows; r++) {
    const ry = gridTop + (r + 1) * cellH;
    ctx.fillStyle = color.bg.surface1;
    ctx.fillRect(0, ry, gutterW, cellH - 1);
    ctx.fillStyle = color.text.tertiary;
    ctx.fillText(String(r + 1), 6, ry + cellH / 2);

    const rowValues = [
      `SKU-${1040 + r}`,
      r % 2 === 0 ? "Fasteners" : "Valves",
      r === activeRow
        ? priceField
        : (Number.parseFloat(priceField || "2.75") + r * 0.35).toFixed(2),
      avgField,
      r === activeRow ? overField : "false",
    ];
    for (let c = 0; c < cols; c++) {
      const cx = gutterW + c * cellW;
      if (r === activeRow && c === 2 && !options.pixelMode) {
        ctx.fillStyle = color.bg.surface3;
        ctx.fillRect(cx + 1, ry + 1, cellW - 2, cellH - 2);
        ctx.strokeStyle = color.text.primary;
        ctx.strokeRect(cx + 1.5, ry + 1.5, cellW - 3, cellH - 3);
      }
      ctx.fillStyle = r === activeRow && c === 2 ? color.text.primary : color.text.secondary;
      ctx.fillText(rowValues[c] ?? "", cx + 4, ry + cellH / 2);
    }
  }

  // Pixel mode overlay (target box vs expected element on failed `extract umbrella`)
  if (options.pixelMode && node.pixelTarget) {
    const { resolvedElement, expectedElement, confidence, cause } = node.pixelTarget;
    const expectedX = gutterW;
    const targetX = gutterW + cellW;
    const boxY = gridTop + cellH * 3;

    // Expected element box (col A · Item # — Verified green dashed)
    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = color.verdict.verified.fg;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(expectedX + 2, boxY + 2, cellW - 4, cellH - 4);
    ctx.restore();

    // Actual target box (col B · Category — Failed red solid)
    ctx.fillStyle = color.verdict.failed.tint;
    ctx.globalAlpha = 0.45;
    ctx.fillRect(targetX + 2, boxY + 2, cellW - 4, cellH - 4);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color.verdict.failed.fg;
    ctx.lineWidth = 2;
    ctx.strokeRect(targetX + 2, boxY + 2, cellW - 4, cellH - 4);

    if (detailed) {
      const infoY = h - 44;
      ctx.fillStyle = color.bg.surface3;
      ctx.fillRect(8, infoY, w - 16, 36);
      ctx.strokeStyle = color.verdict.failed.fg;
      ctx.lineWidth = 1;
      ctx.strokeRect(8.5, infoY + 0.5, w - 17, 35);
      ctx.font = `11px ${font.family.mono}`;
      ctx.fillStyle = color.verdict.failed.fg;
      ctx.fillText(`resolved: ${resolvedElement} (conf ${confidence.toFixed(2)})`, 16, infoY + 12);
      ctx.fillStyle = color.text.primary;
      ctx.fillText(`expected: ${expectedElement} · ${cause}`, 16, infoY + 26);
    }
    return;
  }

  // Agent cursor (hidden during human YOU takeover!)
  const hideCursor = node.status === "takeover" || node.takeover?.active;
  if (!hideCursor && node.cursor?.waypoints.length && !node.paused) {
    const phase = (tickMs % 3600) / 3600;
    const pt = evaluateSplineCursor(node.cursor.waypoints, phase);
    const cx = Math.max(8, Math.min(w - 16, pt.x * w));
    const cy = Math.max(barH + 6, Math.min(h - 14, pt.y * h));
    ctx.fillStyle = color.text.primary;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + 8, cy + 5);
    ctx.lineTo(cx + 3, cy + 6);
    ctx.lineTo(cx + 1, cy + 11);
    ctx.closePath();
    ctx.fill();

    if (detailed && pt.label) {
      ctx.font = `11px ${font.family.mono}`;
      const tw = ctx.measureText(pt.label).width + 12;
      const pillX = Math.min(w - tw - 6, cx + 10);
      const pillY = Math.min(h - 22, cy + 8);
      ctx.fillStyle = color.bg.surface3;
      ctx.fillRect(pillX, pillY, tw, 18);
      ctx.strokeStyle = color.border.strong;
      ctx.strokeRect(pillX + 0.5, pillY + 0.5, tw - 1, 17);
      ctx.fillStyle = color.text.primary;
      ctx.fillText(pt.label, pillX + 6, pillY + 9);
    }
  }
}

interface StreamBuffer {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  lastDrawMs: number;
}

/** Manages up to 12 offscreen mock stream frame buffers, staggered at ~4 fps for Card thumbnails. */
export class MockStreamPool {
  private buffers = new Map<string, StreamBuffer>();
  private frameIntervalMs = 240; // ~4.1 fps within 2-10 fps budget

  getThumbnail(node: CanvasNode, nowMs: number, slotIndex: number): HTMLCanvasElement | undefined {
    if (typeof document === "undefined") return undefined;
    let buf = this.buffers.get(node.id);
    if (!buf) {
      if (this.buffers.size >= MAX_ACTIVE_STREAMS) {
        const oldest = this.buffers.keys().next().value;
        if (oldest) this.buffers.delete(oldest);
      }
      const canvas = document.createElement("canvas");
      canvas.width = 128;
      canvas.height = 68;
      const ctx = canvas.getContext("2d");
      if (!ctx) return undefined;
      buf = { canvas, ctx, lastDrawMs: -Infinity };
      this.buffers.set(node.id, buf);
    }
    const staggerOffset = (slotIndex % MAX_ACTIVE_STREAMS) * 20;
    if (nowMs - buf.lastDrawMs >= this.frameIntervalMs) {
      buf.lastDrawMs = nowMs - (nowMs % this.frameIntervalMs) + staggerOffset * 0.25;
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
