import tokens from "../../../docs/design/tokens.json";
import { setCanvasFont } from "./canvas-font.ts";
import { type MockStreamPool, selectActiveStreamIds } from "./mock-streams.ts";
import type { CanvasNode, CanvasSnapshot, CardVariant, NodeStatus, ZoomLevel } from "./types.ts";
import {
  CARD_H,
  CHIP_H,
  COL_GAP,
  cardOrChipDimensions,
  GROUP_CELL_SIZE,
  isChipStatus,
  STAGE_HEADER_H,
  STAGE_PAD,
  SUBCOL_GAP,
  sourceBadgeText,
} from "./w1-timeline.ts";

const { color, font, space, radius, motion } = tokens;

const FONT_BODY_STRONG = `${font.size.bodyStrong.weight} ${font.size.bodyStrong.size}px ${font.family.sans}`;
const FONT_BODY = `${font.size.body.weight} ${font.size.body.size}px ${font.family.sans}`;
const FONT_SMALL = `${font.size.small.weight} ${font.size.small.size}px ${font.family.sans}`;
const FONT_SMALL_MED = `500 ${font.size.small.size}px ${font.family.sans}`;
const FONT_DATA = `${font.size.data.weight} ${font.size.data.size}px ${font.family.mono}`;

const pluralRules = new Intl.PluralRules("en-US");
function pluralCount(n: number, singular: string, plural: string): string {
  return `${n} ${pluralRules.select(n) === "one" ? singular : plural}`;
}

export interface CameraState {
  panX: number;
  panY: number;
  zoom: number;
}

export interface ScreenBox {
  id: string;
  kind: "node" | "group" | "edge";
  x: number;
  y: number;
  w: number;
  h: number;
  worldX: number;
  worldY: number;
  worldW: number;
  worldH: number;
  label?: string;
}

export interface CanvasMotionState {
  verifiedAt: Map<string, number>;
  chipStartAt: Map<string, number>;
  forkAt: Map<string, number>;
  actionArrivals: Map<string, { actionId: string; atMs: number; droppedLabel?: string }>;
  valueChanges: Map<string, Map<string, number>>; // nodeId -> fieldId -> atMs
  flipFrom: Map<string, { x: number; y: number; atMs: number }>;
  edgeCompleteAt: Map<string, number>;
  lastHoverEdge: { nodeId: string; leftAtMs: number } | null;
}

export function createCanvasMotionState(): CanvasMotionState {
  return {
    verifiedAt: new Map(),
    chipStartAt: new Map(),
    forkAt: new Map(),
    actionArrivals: new Map(),
    valueChanges: new Map(),
    flipFrom: new Map(),
    edgeCompleteAt: new Map(),
    lastHoverEdge: null,
  };
}

export interface RenderOutput {
  zoomLevel: ZoomLevel;
  zoomPercent: number;
  visibleNodeIds: Set<string>;
  activeStreamIds: string[];
  hitBoxes: ScreenBox[];
}

interface StatusStyle {
  fg: string;
  ringColor?: string;
  word: string;
  glyph: "check" | "x" | "pause" | "help" | "hand" | "running" | "queued" | "vision";
}

/**
 * Verdict colors are accents ONLY for verification outcomes (Verified / Failed)
 * and recovery edges (retry / fork). Policy holds, agent asks, and vision fallback
 * use neutral text/border tokens with distinct glyphs.
 */
export function statusStyleFor(status: NodeStatus): StatusStyle {
  switch (status) {
    case "verified":
      return { fg: color.verdict.verified.fg, word: "Verified", glyph: "check" };
    case "failed":
      return {
        fg: color.verdict.failed.fg,
        ringColor: color.verdict.failed.fg,
        word: "Failed",
        glyph: "x",
      };
    case "hold":
      return {
        fg: color.text.primary,
        ringColor: color.text.primary,
        word: "Hold",
        glyph: "pause",
      };
    case "asks":
      return {
        fg: color.text.primary,
        ringColor: color.text.secondary,
        word: "Asks",
        glyph: "help",
      };
    case "vision-fallback":
      return {
        fg: color.text.secondary,
        ringColor: color.border.strong,
        word: "Running",
        glyph: "vision",
      };
    case "takeover":
      return { fg: color.text.primary, word: "You", glyph: "hand" };
    case "running":
      return { fg: color.text.primary, word: "Running", glyph: "running" };
    case "queued":
      return { fg: color.text.tertiary, word: "Queued", glyph: "queued" };
  }
}

export function nodeDimensions(node: CanvasNode): { w: number; h: number } {
  return cardOrChipDimensions(node);
}

function easeOutStrong(p: number): number {
  const c = Math.max(0, Math.min(1, p));
  return 1 - (1 - c) ** 3;
}

function roundRectPath(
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

function drawStatusGlyph(
  ctx: CanvasRenderingContext2D,
  glyph: StatusStyle["glyph"],
  cx: number,
  cy: number,
  fg: string,
  size = 12,
) {
  ctx.save();
  ctx.strokeStyle = fg;
  ctx.fillStyle = fg;
  ctx.lineWidth = 1.5;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const r = size / 2;

  if (glyph === "check") {
    ctx.beginPath();
    ctx.moveTo(cx - r * 0.65, cy + r * 0.05);
    ctx.lineTo(cx - r * 0.15, cy + r * 0.55);
    ctx.lineTo(cx + r * 0.7, cy - r * 0.45);
    ctx.stroke();
  } else if (glyph === "x") {
    const d = r * 0.55;
    ctx.beginPath();
    ctx.moveTo(cx - d, cy - d);
    ctx.lineTo(cx + d, cy + d);
    ctx.moveTo(cx + d, cy - d);
    ctx.lineTo(cx - d, cy + d);
    ctx.stroke();
  } else if (glyph === "pause") {
    const bh = r * 1.1;
    const bw = 2;
    ctx.fillRect(cx - 3.2, cy - bh / 2, bw, bh);
    ctx.fillRect(cx + 1.2, cy - bh / 2, bw, bh);
  } else if (glyph === "running" || glyph === "vision") {
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.fill();
  } else if (glyph === "queued") {
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.stroke();
  } else if (glyph === "help") {
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.78, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy - r * 0.18, r * 0.24, Math.PI * 1.05, Math.PI * 0.15, false);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy + r * 0.36, 0.9, 0, Math.PI * 2);
    ctx.fill();
  } else if (glyph === "hand") {
    // Crisp palm silhouette at 12px
    roundRectPath(ctx, cx - 3.5, cy - 1, 7, 5.5, 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 2, cy - 1);
    ctx.lineTo(cx - 2, cy - 4.5);
    ctx.moveTo(cx, cy - 1);
    ctx.lineTo(cx, cy - 5);
    ctx.moveTo(cx + 2, cy - 1);
    ctx.lineTo(cx + 2, cy - 4.2);
    ctx.stroke();
  }
  ctx.restore();
}

function truncateEnd(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = "…";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + ellipsis).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + ellipsis;
}

function truncateMiddle(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = "…";
  const ellW = ctx.measureText(ellipsis).width;
  if (maxWidth <= ellW) return "";
  let keep = Math.floor(text.length / 2);
  while (keep > 1) {
    const head = text.slice(0, Math.ceil(keep * 0.55));
    const tail = text.slice(text.length - Math.floor(keep * 0.45));
    if (ctx.measureText(head + ellipsis + tail).width <= maxWidth) {
      return head + ellipsis + tail;
    }
    keep--;
  }
  return ellipsis;
}

function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  if (!text) return [];
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else if (!current) {
      lines.push(truncateEnd(ctx, word, maxWidth));
      if (lines.length === maxLines) return lines;
    } else {
      lines.push(current);
      if (lines.length === maxLines - 1) {
        const restIdx = words.indexOf(word);
        const remainder = words.slice(restIdx).join(" ");
        lines.push(truncateEnd(ctx, remainder, maxWidth));
        return lines;
      }
      current = word;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
}

export function computeGraphBounds(snapshot: CanvasSnapshot): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  let minX = snapshot.stageFrame.x;
  let minY = snapshot.stageFrame.y;
  let maxX = snapshot.stageFrame.x + snapshot.stageFrame.w;
  let maxY = snapshot.stageFrame.y + snapshot.stageFrame.h;
  for (const n of snapshot.nodes) {
    if (snapshot.scenario === "scale" && n.stageGroup === "extract") continue;
    const { w, h } = nodeDimensions(n);
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + w);
    maxY = Math.max(maxY, n.y + h);
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Default camera (§4):
 * - W1: fit whole graph at zoom 1.0, centred vertically in the canvas.
 *   If content does not fit at zoom 1.0, switch to Group level (zoom 0.4). Never Card below 1.0.
 * - Scale: defaults to Group level (zoom 0.4).
 */
export function computeDefaultCardCamera(
  snapshot: CanvasSnapshot,
  viewW: number,
  viewH: number,
): CameraState {
  if (!viewW || !viewH) return { panX: 12, panY: 12, zoom: 1.0 };
  if (snapshot.scenario === "scale") {
    return { panX: 0, panY: 0, zoom: 0.4 };
  }
  const { minX, minY, maxX, maxY } = computeGraphBounds(snapshot);
  const contentW = maxX - minX;
  const contentH = maxY - minY;
  const pad = STAGE_PAD; // 12px padding each side

  if (contentW + pad * 2 <= viewW && contentH + pad * 2 <= viewH) {
    const panX = Math.round((viewW - contentW) / 2 - minX);
    const panY = Math.round((viewH - contentH) / 2 - minY);
    return { panX, panY, zoom: 1.0 };
  }
  // Does not fit at 1.0 -> switch to Group level (never show Card level below zoom 1.0)
  return { panX: 0, panY: 0, zoom: 0.4 };
}

export function computeFitCamera(
  snapshot: CanvasSnapshot,
  viewW: number,
  viewH: number,
  forceGroup = false,
): CameraState {
  if (forceGroup || snapshot.scenario === "scale") {
    return { panX: 0, panY: 0, zoom: 0.4 };
  }
  return computeDefaultCardCamera(snapshot, viewW, viewH);
}

export function countVisibleNodes(
  snapshot: CanvasSnapshot,
  camera: CameraState,
  viewW: number,
  viewH: number,
): Set<string> {
  const visible = new Set<string>();
  const worldLeft = -camera.panX / camera.zoom;
  const worldTop = -camera.panY / camera.zoom;
  const worldRight = worldLeft + viewW / camera.zoom;
  const worldBottom = worldTop + viewH / camera.zoom;
  for (const node of snapshot.nodes) {
    const { w, h } = nodeDimensions(node);
    if (
      node.x + w >= worldLeft &&
      node.x <= worldRight &&
      node.y + h >= worldTop &&
      node.y <= worldBottom
    ) {
      visible.add(node.id);
    }
  }
  return visible;
}

function drawCubicEdge(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  strokeStyle: string,
  lineWidth: number,
  alpha = 1,
) {
  ctx.save();
  ctx.globalAlpha *= alpha;
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  // Horizontal cubic with control points 24 in (§4)
  ctx.bezierCurveTo(x1 + 24, y1, x2 - 24, y2, x2, y2);
  ctx.stroke();
  ctx.restore();
}

export function renderCanvasWorld(params: {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  dpr: number;
  snapshot: CanvasSnapshot;
  camera: CameraState;
  cardVariant: CardVariant;
  selectedNodeId?: string;
  hoveredNodeId?: string;
  hoveredEdgeId?: string;
  focusedNodeId?: string;
  previewsEnabled: boolean;
  nowMs: number;
  reducedMotion: boolean;
  streamPool: MockStreamPool;
  motionState: CanvasMotionState;
}): RenderOutput {
  const {
    ctx,
    width,
    height,
    dpr,
    snapshot,
    camera,
    cardVariant,
    selectedNodeId,
    hoveredNodeId,
    hoveredEdgeId,
    focusedNodeId,
    previewsEnabled,
    nowMs,
    reducedMotion,
    streamPool,
    motionState,
  } = params;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = color.bg.canvas;
  ctx.fillRect(0, 0, width, height);

  const visibleNodeIds = countVisibleNodes(snapshot, camera, width, height);
  const zoomLevel: ZoomLevel =
    focusedNodeId || camera.zoom >= 1.5 ? "focus" : camera.zoom < 1.0 ? "group" : "card";

  // 1. Dot grid: 1px dots in #191C21 every 24 world px, hidden below zoom 0.5, never under Focus panel
  if (camera.zoom >= 0.5) {
    const step = 24 * camera.zoom;
    const startX = ((camera.panX % step) + step) % step;
    const startY = ((camera.panY % step) + step) % step;
    const focusInset = tokens.layout.canvasFocusInset;
    ctx.save();
    ctx.fillStyle = color.bg.gridDot;
    for (let x = startX; x < width; x += step) {
      const rx = Math.round(x);
      for (let y = startY; y < height; y += step) {
        const ry = Math.round(y);
        if (
          focusedNodeId &&
          rx >= focusInset &&
          rx <= width - focusInset &&
          ry >= focusInset &&
          ry <= height - focusInset
        ) {
          continue;
        }
        ctx.fillRect(rx, ry, 1, 1);
      }
    }
    ctx.restore();
  }

  const activeStreamIds = selectActiveStreamIds({
    nodes: snapshot.nodes,
    zoomLevel,
    focusedNodeId,
    previewsEnabled,
    visibleNodeIds,
    scenario: snapshot.scenario,
    liveShelfNodeIds: snapshot.liveShelfNodeIds,
  });
  const activeStreamSet = new Set(activeStreamIds);
  streamPool.prune(activeStreamSet);

  const hitBoxes: ScreenBox[] = [];

  // Cross-fade opacity between Group (<0.5) and Card (>=1.0) over [0.5, 1.0]
  const cardAlpha =
    snapshot.scenario === "scale" && camera.zoom < 1.0
      ? 0
      : camera.zoom >= 1.0
        ? 1
        : camera.zoom <= 0.5
          ? 0
          : (camera.zoom - 0.5) / 0.5;
  const groupAlpha =
    snapshot.scenario === "scale" && camera.zoom < 1.0
      ? 1
      : camera.zoom <= 0.5
        ? 1
        : camera.zoom >= 1.0
          ? 0
          : 1 - (camera.zoom - 0.5) / 0.5;

  // Outside nodes go to 40% opacity when Focus is open
  const focusDimAlpha = focusedNodeId ? 0.4 : 1;

  // 2. Render Group level (screen-space px, never scaled down)
  if (groupAlpha > 0.01) {
    ctx.save();
    ctx.globalAlpha = groupAlpha * focusDimAlpha;
    drawGroupLevelScreenSpace({
      ctx,
      width,
      height,
      snapshot,
      camera,
      selectedNodeId,
      hoveredNodeId,
      previewsEnabled,
      activeStreamSet,
      streamPool,
      nowMs,
      hitBoxes: groupAlpha >= cardAlpha ? hitBoxes : [],
    });
    ctx.restore();
  }

  // 3. Render Card level (world-space at zoom >= 1.0, or crossfading 0.5..1.0)
  if (cardAlpha > 0.01) {
    ctx.save();
    ctx.globalAlpha = cardAlpha * focusDimAlpha;
    ctx.translate(camera.panX, camera.panY);
    ctx.scale(camera.zoom, camera.zoom);

    const worldLeft = -camera.panX / camera.zoom - 40;
    const worldTop = -camera.panY / camera.zoom - 40;
    const worldRight = worldLeft + width / camera.zoom + 80;
    const worldBottom = worldTop + height / camera.zoom + 80;

    const nodeMap = new Map<string, CanvasNode>();
    for (const n of snapshot.nodes) nodeMap.set(n.id, n);

    const sf = snapshot.stageFrame;

    // 3a. Stage frame (`extract ×12`): bg.surface1, radius 4, no border, padding 12
    roundRectPath(ctx, sf.x, sf.y, sf.w, sf.h, radius.control);
    ctx.fillStyle = color.bg.surface1;
    ctx.fill();

    // Register stage header hitBox so user can drag/pin the group in Movable mode
    if (cardAlpha >= groupAlpha) {
      hitBoxes.push({
        id: sf.id,
        kind: "group",
        x: sf.x * camera.zoom + camera.panX,
        y: sf.y * camera.zoom + camera.panY,
        w: sf.w * camera.zoom,
        h: (STAGE_PAD + STAGE_HEADER_H) * camera.zoom,
        worldX: sf.x,
        worldY: sf.y,
        worldW: sf.w,
        worldH: STAGE_PAD + STAGE_HEADER_H,
      });
    }

    // Stage frame header (28 tall): "extract" bodyStrong + "×12" data tertiary + right-aligned tallies
    const headerY = sf.y + STAGE_PAD + STAGE_HEADER_H / 2;
    ctx.textBaseline = "middle";
    setCanvasFont(ctx, FONT_BODY_STRONG);
    ctx.fillStyle = color.text.primary;
    ctx.fillText(sf.label, sf.x + STAGE_PAD, headerY);
    const labelW = ctx.measureText(sf.label).width;
    setCanvasFont(ctx, FONT_DATA);
    ctx.fillStyle = color.text.tertiary;
    ctx.fillText(`×${sf.count}`, sf.x + STAGE_PAD + labelW + 4, headerY);

    // Tallies right-aligned, 12px apart, omitting 0 parts
    const tallyParts: Array<{
      glyph: StatusStyle["glyph"];
      count: number;
      fg: string;
      prefix?: string;
    }> = [];
    if (sf.tallies.verified > 0)
      tallyParts.push({
        glyph: "check",
        count: sf.tallies.verified,
        fg: color.verdict.verified.fg,
      });
    if (sf.tallies.failed > 0)
      tallyParts.push({ glyph: "x", count: sf.tallies.failed, fg: color.verdict.failed.fg });
    if (sf.tallies.asks > 0)
      tallyParts.push({ glyph: "help", count: sf.tallies.asks, fg: color.text.primary });
    if (sf.tallies.hold > 0)
      tallyParts.push({ glyph: "pause", count: sf.tallies.hold, fg: color.text.primary });
    if (sf.tallies.takeover > 0)
      tallyParts.push({
        glyph: "hand",
        count: sf.tallies.takeover,
        fg: color.text.primary,
        prefix: "You",
      });
    if (sf.tallies.running > 0)
      tallyParts.push({ glyph: "running", count: sf.tallies.running, fg: color.text.primary });

    setCanvasFont(ctx, FONT_DATA);
    let tx = sf.x + sf.w - STAGE_PAD;
    for (let i = tallyParts.length - 1; i >= 0; i--) {
      const part = tallyParts[i]!;
      const numText = part.prefix ? `${part.prefix} ${part.count}` : String(part.count);
      const nw = ctx.measureText(numText).width;
      ctx.fillStyle = part.fg;
      ctx.fillText(numText, tx - nw, headerY);
      if (!part.prefix) {
        drawStatusGlyph(ctx, part.glyph, tx - nw - 10, headerY, part.fg, 10);
        tx -= nw + 16 + space["3"];
      } else {
        tx -= nw + space["3"];
      }
    }

    // 3b. Column edges (3 total in W1)
    for (const edge of snapshot.columnEdges) {
      const isHovered = hoveredEdgeId === edge.id;
      let strokeColor = edge.complete ? color.verdict.verified.fg : color.border.strong;
      let edgeAlpha = edge.complete ? 0.6 : 1;
      if (edge.complete && !reducedMotion) {
        const compAt = motionState.edgeCompleteAt.get(edge.id);
        if (compAt !== undefined) {
          const p = Math.min(1, (nowMs - compAt) / motion.duration.nodeState);
          edgeAlpha = 0.6 + 0.4 * (1 - p);
        }
      }
      if (isHovered) {
        strokeColor = edge.complete ? color.verdict.verified.fg : color.text.secondary;
        edgeAlpha = 1;
      }
      drawCubicEdge(ctx, edge.fromX, edge.fromY, edge.toX, edge.toY, strokeColor, 1.5, edgeAlpha);

      if (cardAlpha >= groupAlpha && edge.hoverLabel) {
        const minEx = Math.min(edge.fromX, edge.toX);
        const maxEx = Math.max(edge.fromX, edge.toX);
        const midY = (edge.fromY + edge.toY) / 2;
        hitBoxes.push({
          id: edge.id,
          kind: "edge",
          x: minEx * camera.zoom + camera.panX,
          y: (midY - 12) * camera.zoom + camera.panY,
          w: Math.max(16, (maxEx - minEx) * camera.zoom),
          h: 24 * camera.zoom,
          worldX: minEx,
          worldY: midY - 12,
          worldW: Math.max(16, maxEx - minEx),
          worldH: 24,
          label: edge.hoverLabel,
        });
      }

      if (isHovered && edge.hoverLabel) {
        const midX = (edge.fromX + edge.toX) / 2;
        const midY = (edge.fromY + edge.toY) / 2 - 14;
        setCanvasFont(ctx, FONT_DATA);
        const tw = ctx.measureText(edge.hoverLabel).width;
        roundRectPath(ctx, midX - tw / 2 - 6, midY - 10, tw + 12, 20, radius.control);
        ctx.fillStyle = color.bg.surface3;
        ctx.fill();
        ctx.fillStyle = color.text.primary;
        ctx.textAlign = "center";
        ctx.fillText(edge.hoverLabel, midX, midY);
        ctx.textAlign = "left";
      }
    }

    // Linked brushing edge on hover/focus of an extract node (0ms in, 120ms out)
    const activeStageNodeId =
      (hoveredNodeId && nodeMap.get(hoveredNodeId)?.stageGroup === "extract" && hoveredNodeId) ||
      (selectedNodeId && nodeMap.get(selectedNodeId)?.stageGroup === "extract" && selectedNodeId) ||
      undefined;
    let brushNodeId = activeStageNodeId;
    let brushAlpha = activeStageNodeId ? 1 : 0;
    if (activeStageNodeId) {
      motionState.lastHoverEdge = { nodeId: activeStageNodeId, leftAtMs: nowMs };
    } else if (motionState.lastHoverEdge && !reducedMotion) {
      const dt = nowMs - motionState.lastHoverEdge.leftAtMs;
      if (dt < motion.duration.hoverOut) {
        brushNodeId = motionState.lastHoverEdge.nodeId;
        brushAlpha = 1 - dt / motion.duration.hoverOut;
      } else {
        motionState.lastHoverEdge = null;
      }
    }
    if (brushNodeId && brushAlpha > 0.01) {
      const mergeColEdge = snapshot.columnEdges.find((e) => e.id === "col-stage-merge");
      if (mergeColEdge) {
        const isWinner = brushNodeId === "extract-umbrella-f1";
        drawCubicEdge(
          ctx,
          mergeColEdge.fromX,
          mergeColEdge.fromY,
          mergeColEdge.toX,
          mergeColEdge.toY,
          isWinner ? color.verdict.verified.fg : color.text.secondary,
          isWinner ? 2 : 1.5,
          brushAlpha,
        );
      }
    }

    // 3c. Retry and fork vertical dashed lines from parent's cp1 bead straight down to child's top edge
    for (const edge of snapshot.edges) {
      if (edge.kind !== "retry" && edge.kind !== "fork") continue;
      const parent = nodeMap.get(edge.from);
      const child = nodeMap.get(edge.to);
      if (!parent || !child) continue;
      const pDim = nodeDimensions(parent);
      const cp1X = parent.x + STAGE_PAD + 5; // cp1 bead center X
      const cp1Y = isChipStatus(parent.status) ? parent.y + pDim.h : parent.y + 148 + 5;
      const childTopY = child.y;

      let progress = 1;
      if (edge.kind === "fork" && !reducedMotion) {
        const startedAt = motionState.forkAt.get(edge.id);
        if (startedAt !== undefined) {
          progress = easeOutStrong((nowMs - startedAt) / motion.duration.forkDraw);
        }
      }

      const endY = cp1Y + (childTopY - cp1Y) * progress;
      ctx.save();
      ctx.strokeStyle = color.verdict.recovered.fg;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(cp1X + 0.5, cp1Y);
      ctx.lineTo(cp1X + 0.5, endY);
      ctx.stroke();
      ctx.restore();

      if (edge.label && progress >= 0.8) {
        setCanvasFont(ctx, FONT_DATA);
        ctx.fillStyle = color.text.tertiary;
        ctx.textBaseline = "middle";
        const labelY = parent.y + pDim.h + (childTopY - (parent.y + pDim.h)) / 2;
        ctx.fillText(edge.label, cp1X + space["2"], labelY);
      }
    }

    // 3d. Draw nodes (cards and chips)
    let streamSlot = 0;
    for (const node of snapshot.nodes) {
      const { w, h } = nodeDimensions(node);
      // FLIP vertical/position interpolation over 160ms
      let drawX = node.x;
      let drawY = node.y;
      if (!reducedMotion) {
        const flip = motionState.flipFrom.get(node.id);
        if (flip) {
          const p = (nowMs - flip.atMs) / motion.duration.nodeState;
          if (p < 1) {
            const e = easeOutStrong(p);
            drawX = flip.x + (node.x - flip.x) * e;
            drawY = flip.y + (node.y - flip.y) * e;
          } else {
            motionState.flipFrom.delete(node.id);
          }
        }
      }

      if (cardAlpha >= groupAlpha) {
        hitBoxes.push({
          id: node.id,
          kind: "node",
          x: drawX * camera.zoom + camera.panX,
          y: drawY * camera.zoom + camera.panY,
          w: w * camera.zoom,
          h: h * camera.zoom,
          worldX: drawX,
          worldY: drawY,
          worldW: w,
          worldH: h,
        });
      }

      if (
        drawX + w < worldLeft ||
        drawX > worldRight ||
        drawY + h < worldTop ||
        drawY > worldBottom
      ) {
        continue;
      }

      const isSelected = node.id === selectedNodeId;
      const isHovered = node.id === hoveredNodeId;

      if (isChipStatus(node.status)) {
        drawNodeChip({
          ctx,
          node,
          x: drawX,
          y: drawY,
          w,
          h,
          selected: isSelected,
          hovered: isHovered,
          nowMs,
          reducedMotion,
          motionState,
        });
      } else {
        drawNodeCard({
          ctx,
          node,
          x: drawX,
          y: drawY,
          w,
          h,
          variant: cardVariant,
          selected: isSelected,
          hovered: isHovered,
          thumbCanvas: activeStreamSet.has(node.id)
            ? streamPool.getThumbnail(node, nowMs, streamSlot++)
            : undefined,
          nowMs,
          reducedMotion,
          motionState,
        });
      }
    }

    ctx.restore();
  }

  ctx.restore();

  return {
    zoomLevel,
    zoomPercent: Math.round(camera.zoom * 100),
    visibleNodeIds,
    activeStreamIds,
    hitBoxes,
  };
}

function drawNodeChip(params: {
  ctx: CanvasRenderingContext2D;
  node: CanvasNode;
  x: number;
  y: number;
  w: number;
  h: number;
  selected: boolean;
  hovered: boolean;
  nowMs: number;
  reducedMotion: boolean;
  motionState: CanvasMotionState;
}) {
  const { ctx, node, x, y, w, h, selected, hovered, nowMs, reducedMotion, motionState } = params;
  const st = statusStyleFor(node.status);

  let alpha = 1;
  let foldHeight = h;
  let bodyGhostAlpha = 0;
  let chipContentAlpha = 1;
  const verAt = motionState.verifiedAt.get(node.id);
  if (verAt !== undefined && node.status === "verified") {
    const dt = Math.max(0, nowMs - verAt);
    if (reducedMotion) {
      const p = Math.min(1, dt / motion.duration.nodeState);
      alpha = p;
    } else if (dt < motion.duration.verdictSettle) {
      const p = Math.min(1, dt / motion.duration.verdictSettle);
      const e = easeOutStrong(p);
      // Fold from full card height (168) down to 40px Verified chip
      foldHeight = CARD_H - (CARD_H - h) * e;
      // Running body fades out over 0..80ms while Verified row fades in over 80..180ms
      bodyGhostAlpha = Math.max(0, 1 - dt / motion.duration.chipFade);
      chipContentAlpha =
        dt < motion.duration.chipFade
          ? 0
          : Math.min(1, (dt - motion.duration.chipFade) / (motion.duration.nodeState - 60));
    }
  }

  ctx.save();
  ctx.globalAlpha *= alpha;

  // Surface: bg.surface2, radius 4, no border, no left stripe
  roundRectPath(ctx, x, y, w, foldHeight, radius.control);
  ctx.fillStyle = color.bg.surface2;
  ctx.fill();

  // Selected ring: 2px focus ring, 2px outside
  if (selected) {
    roundRectPath(ctx, x - 3, y - 3, w + 6, foldHeight + 6, radius.control + 2);
    ctx.strokeStyle = color.focus;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // During 0..80ms of Verified fold, show outgoing active card header + body fading out cleanly
  if (bodyGhostAlpha > 0.01 && node.status === "verified") {
    ctx.save();
    ctx.beginPath();
    roundRectPath(ctx, x, y, w, foldHeight, radius.control);
    ctx.clip();
    ctx.globalAlpha *= bodyGhostAlpha;
    const gPad = space["3"];
    ctx.textBaseline = "middle";
    setCanvasFont(ctx, FONT_BODY_STRONG);
    ctx.fillStyle = color.text.primary;
    ctx.fillText(node.name, x + gPad, y + 22);
    setCanvasFont(ctx, FONT_DATA);
    ctx.fillStyle = color.text.tertiary;
    const nw = ctx.measureText(node.name).width;
    ctx.fillText(node.desktopId, x + gPad + nw + space["2"], y + 22);
    setCanvasFont(ctx, FONT_SMALL);
    ctx.fillStyle = color.text.secondary;
    ctx.fillText(`${node.appName}  ${node.appPath}${node.appTarget}`, x + gPad, y + 40);
    const ghostFields = node.pinnedFields.slice(0, 3);
    for (let i = 0; i < ghostFields.length; i++) {
      const f = ghostFields[i]!;
      const fy = y + 64 + i * 18;
      setCanvasFont(ctx, FONT_SMALL);
      ctx.fillStyle = color.text.tertiary;
      ctx.fillText(f.label, x + gPad, fy);
      setCanvasFont(ctx, FONT_DATA);
      ctx.fillStyle = color.text.primary;
      ctx.fillText(f.value, x + gPad + 64, fy);
    }
    ctx.restore();
  }

  const pad = space["3"]; // 12
  ctx.textBaseline = "middle";

  if (node.status === "queued") {
    // Two-line crisp queued chip so node names never truncate alongside "waits for ..."
    const r1Y = y + 13;
    const r2Y = y + 29;
    drawStatusGlyph(ctx, st.glyph, x + pad + 5, r1Y, st.fg, 10);
    setCanvasFont(ctx, FONT_SMALL_MED);
    ctx.fillStyle = st.fg;
    ctx.fillText(st.word, x + pad + 14, r1Y);
    const stateW = 14 + ctx.measureText(st.word).width;

    setCanvasFont(ctx, FONT_DATA);
    const deskW = ctx.measureText(node.desktopId).width;
    ctx.fillStyle = color.text.tertiary;
    ctx.fillText(node.desktopId, x + w - pad - deskW, r1Y);

    const nameX = x + pad + stateW + space["2"];
    const maxNameW = x + w - pad - deskW - space["2"] - nameX;
    setCanvasFont(ctx, FONT_BODY_STRONG);
    ctx.fillStyle = color.text.primary;
    ctx.fillText(truncateEnd(ctx, node.name, maxNameW), nameX, r1Y);

    if (node.queuedReason) {
      setCanvasFont(ctx, FONT_SMALL);
      ctx.fillStyle = color.text.tertiary;
      ctx.fillText(truncateEnd(ctx, node.queuedReason, w - pad * 2), x + pad, r2Y);
    }
    ctx.restore();
    return;
  }

  if (chipContentAlpha > 0.01) {
    ctx.save();
    ctx.globalAlpha *= chipContentAlpha;
    const cy = y + Math.min(foldHeight, h) / 2;
    // Verified chip: state glyph + word, 8px, node name, right-aligned desktopId (or source badge on hover)
    drawStatusGlyph(ctx, st.glyph, x + pad + 5, cy, st.fg, 12);
    setCanvasFont(ctx, FONT_SMALL_MED);
    ctx.fillStyle = st.fg;
    ctx.fillText(st.word, x + pad + 14, cy);
    const stateW = 14 + ctx.measureText(st.word).width;

    const rightText = hovered && node.hasSensed ? sourceBadgeText(node.source) : node.desktopId;
    const rightColor = hovered && node.hasSensed ? color.text.secondary : color.text.tertiary;
    setCanvasFont(ctx, FONT_DATA);
    const rightFitted = truncateEnd(ctx, rightText, 84);
    const rightW = ctx.measureText(rightFitted).width;
    ctx.fillStyle = rightColor;
    ctx.fillText(rightFitted, x + w - pad - rightW, cy);

    const nameX = x + pad + stateW + space["2"];
    const maxNameW = x + w - pad - rightW - space["2"] - nameX;
    setCanvasFont(ctx, FONT_BODY_STRONG);
    ctx.fillStyle = color.text.primary;
    ctx.fillText(truncateEnd(ctx, node.name, maxNameW), nameX, cy);
    ctx.restore();
  }

  ctx.restore();
}

function drawNodeCard(params: {
  ctx: CanvasRenderingContext2D;
  node: CanvasNode;
  x: number;
  y: number;
  w: number;
  h: number;
  variant: CardVariant;
  selected: boolean;
  hovered: boolean;
  thumbCanvas?: HTMLCanvasElement;
  nowMs: number;
  reducedMotion: boolean;
  motionState: CanvasMotionState;
}) {
  const {
    ctx,
    node,
    x,
    y,
    w,
    h,
    variant,
    selected,
    thumbCanvas,
    nowMs,
    reducedMotion,
    motionState,
  } = params;
  const st = statusStyleFor(node.status);

  // Chip starts running -> becomes card (scale 0.96 -> 1, height 40 -> h, opacity 0.25 -> 1, 160ms, origin top-left)
  let alpha = 1;
  let scale = 1;
  let animH = h;
  const startAt = motionState.chipStartAt.get(node.id);
  if (startAt !== undefined) {
    const dt = Math.max(0, nowMs - startAt);
    if (dt < motion.duration.nodeState) {
      const p = Math.min(1, dt / motion.duration.nodeState);
      const e = easeOutStrong(p);
      alpha = 0.25 + 0.75 * e;
      scale = reducedMotion ? 1 : 0.96 + 0.04 * e;
      animH = reducedMotion ? h : CHIP_H + (h - CHIP_H) * e;
    }
  }

  ctx.save();
  ctx.globalAlpha *= alpha;
  if (scale !== 1) {
    ctx.translate(x, y);
    ctx.scale(scale, scale);
    ctx.translate(-x, -y);
  }

  // Surface: bg.surface2, radius 4, no border, no left stripe
  roundRectPath(ctx, x, y, w, animH, radius.control);
  ctx.fillStyle = color.bg.surface2;
  ctx.fill();
  if (animH < h - 0.5) {
    ctx.clip();
  }

  // State ring: 1px inset ring at 50% alpha for failed, hold, asks, vision-fallback only
  if (st.ringColor) {
    ctx.save();
    ctx.globalAlpha *= 0.5;
    roundRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, radius.control);
    ctx.strokeStyle = st.ringColor;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  // Selected ring: 2px focus ring, 2px outside
  if (selected) {
    roundRectPath(ctx, x - 3, y - 3, w + 6, h + 6, radius.control + 2);
    ctx.strokeStyle = color.focus;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  const pad = space["3"]; // 12
  const innerW = w - pad * 2; // 256
  ctx.textBaseline = "middle";

  // Row 1 (y 12..32 -> center 22): node name + 8 + desktopId, right-aligned glyph + state word (no pill)
  const r1Y = y + 22;
  setCanvasFont(ctx, FONT_SMALL_MED);
  const stateWordW = ctx.measureText(st.word).width;
  const stateBlockW = 14 + stateWordW;
  const stateStartX = x + w - pad - stateBlockW;
  drawStatusGlyph(ctx, st.glyph, stateStartX + 5, r1Y, st.fg, 12);
  ctx.fillStyle = st.fg;
  ctx.fillText(st.word, stateStartX + 14, r1Y);

  setCanvasFont(ctx, FONT_DATA);
  const deskW = ctx.measureText(node.desktopId).width;
  const maxTitleW = stateStartX - space["2"] - deskW - space["2"] - (x + pad);
  setCanvasFont(ctx, FONT_BODY_STRONG);
  const fittedTitle = truncateEnd(ctx, node.name, maxTitleW);
  const fittedTitleW = ctx.measureText(fittedTitle).width;
  ctx.fillStyle = color.text.primary;
  ctx.fillText(fittedTitle, x + pad, r1Y);

  setCanvasFont(ctx, FONT_DATA);
  ctx.fillStyle = color.text.tertiary;
  ctx.fillText(node.desktopId, x + pad + fittedTitleW + space["2"], r1Y);

  // Row 2 (y 32..48 -> center 40): appName (small secondary) + 8 + path (dir tertiary, file primary), right-aligned source badge
  const r2Y = y + 40;
  let badgeStartX = x + w - pad;
  if (node.hasSensed) {
    const srcText = sourceBadgeText(node.source);
    setCanvasFont(ctx, FONT_DATA);
    const srcW = ctx.measureText(srcText).width;
    badgeStartX = x + w - pad - srcW;
    ctx.fillStyle =
      node.source === "ocr" || node.source === "pixels" ? color.text.primary : color.text.secondary;
    ctx.fillText(srcText, badgeStartX, r2Y);
  }

  setCanvasFont(ctx, FONT_SMALL);
  ctx.fillStyle = color.text.secondary;
  ctx.fillText(node.appName, x + pad, r2Y);
  const appW = ctx.measureText(node.appName).width;

  const pathX = x + pad + appW + space["2"];
  const maxPathW = Math.max(0, badgeStartX - space["2"] - pathX);
  setCanvasFont(ctx, FONT_DATA);
  const fileW = ctx.measureText(node.appTarget).width;
  const dirW = ctx.measureText(node.appPath).width;
  if (dirW + fileW <= maxPathW) {
    ctx.fillStyle = color.text.tertiary;
    ctx.fillText(node.appPath, pathX, r2Y);
    ctx.fillStyle = color.text.primary;
    ctx.fillText(node.appTarget, pathX + dirW, r2Y);
  } else if (fileW <= maxPathW) {
    const availDirW = maxPathW - fileW;
    const fittedDir = availDirW > 18 ? truncateMiddle(ctx, node.appPath, availDirW) : "";
    const fittedDirW = fittedDir ? ctx.measureText(fittedDir).width : 0;
    if (fittedDir) {
      ctx.fillStyle = color.text.tertiary;
      ctx.fillText(fittedDir, pathX, r2Y);
    }
    ctx.fillStyle = color.text.primary;
    ctx.fillText(node.appTarget, pathX + fittedDirW, r2Y);
  } else {
    // Filename alone wider than slot (worst-case 49-char filename): middle-truncate cleanly inside slot
    ctx.fillStyle = color.text.primary;
    ctx.fillText(truncateMiddle(ctx, node.appTarget, maxPathW), pathX, r2Y);
  }

  // Body (y 56..128)
  const bodyTop = y + 56;
  if (node.status === "failed") {
    setCanvasFont(ctx, FONT_DATA);
    ctx.fillStyle = color.verdict.failed.fg;
    const lines = wrapLines(ctx, node.causeLine ?? "Checkpoint failed", innerW, 2);
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i]!, x + pad, bodyTop + 9 + i * 18);
    }
    // Button row at y + 104 is rendered by real DOM buttons in CanvasApp
  } else if (node.status === "hold" && node.hold) {
    setCanvasFont(ctx, FONT_BODY_STRONG);
    ctx.fillStyle = color.text.primary;
    ctx.fillText("Overwrite", x + pad, bodyTop + 9);
    setCanvasFont(ctx, FONT_DATA);
    const dir = "~/outbox/";
    const file = "q3-summary.xlsx";
    const dw = ctx.measureText(dir).width;
    ctx.fillStyle = color.text.tertiary;
    ctx.fillText(dir, x + pad, bodyTop + 28);
    ctx.fillStyle = color.text.primary;
    ctx.fillText(truncateEnd(ctx, file, innerW - dw), x + pad + dw, bodyTop + 28);
  } else if (node.status === "asks") {
    setCanvasFont(ctx, FONT_BODY);
    ctx.fillStyle = color.text.primary;
    const lines = wrapLines(ctx, node.asksReason ?? "Needs your input", innerW, 2);
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i]!, x + pad, bodyTop + 9 + i * 19);
    }
  } else if (node.status === "takeover" && node.takeover) {
    setCanvasFont(ctx, FONT_BODY_STRONG);
    ctx.fillStyle = color.text.primary;
    const heading = "You have control";
    ctx.fillText(heading, x + pad, bodyTop + 9);
    const hw = ctx.measureText(heading).width;
    setCanvasFont(ctx, FONT_DATA);
    ctx.fillStyle = color.text.tertiary;
    ctx.fillText(node.takeover.handoffId, x + pad + hw + space["2"], bodyTop + 9);
    ctx.fillStyle = color.text.secondary;
    const counts = `${pluralCount(node.takeover.keys, "key", "keys")}, ${pluralCount(node.takeover.clicks, "click", "clicks")}`;
    ctx.fillText(counts, x + pad, bodyTop + 29);
  } else if (thumbCanvas) {
    // Live preview thumbnail when Previews is ON in Card mode
    ctx.drawImage(thumbCanvas, x + pad, bodyTop, 148, 72);
    const fx = x + pad + 148 + space["2"];
    const fw = innerW - 148 - space["2"];
    const fields = node.pinnedFields.slice(0, 4);
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      const fy = bodyTop + 9 + i * 18;
      setCanvasFont(ctx, FONT_DATA);
      ctx.fillStyle = color.text.primary;
      ctx.fillText(truncateEnd(ctx, f.value, fw), fx, fy);
    }
  } else if (variant === "lane") {
    // Lane variant (§9): fields on one row as label/value pairs + 32-tall full-width action lane
    let fx = x + pad;
    const maxFx = x + w - pad;
    for (const f of node.pinnedFields.slice(0, 3)) {
      setCanvasFont(ctx, FONT_SMALL);
      const lw = Math.min(48, ctx.measureText(f.label).width);
      const lText = truncateEnd(ctx, f.label, lw);
      setCanvasFont(ctx, FONT_DATA);
      const vw = ctx.measureText(f.value).width;
      if (fx + lw + 4 + vw > maxFx && fx > x + pad) break;
      setCanvasFont(ctx, FONT_SMALL);
      ctx.fillStyle = color.text.tertiary;
      ctx.fillText(lText, fx, bodyTop + 9);
      setCanvasFont(ctx, FONT_DATA);
      ctx.fillStyle = color.text.primary;
      ctx.fillText(f.value, fx + lw + 4, bodyTop + 9);
      fx += lw + 4 + vw + space["3"];
    }

    // Full-width 32-tall action lane at y = bodyTop + 28 (y 84..116)
    const laneY = bodyTop + 28;
    const laneH = 32;
    roundRectPath(ctx, x + pad, laneY, innerW, laneH, radius.control);
    ctx.fillStyle = color.bg.surface3;
    ctx.fill();

    const newest = node.actions.at(-1);
    const totalActs = node.actions.length;
    for (let i = 0; i < totalActs; i++) {
      const frac = totalActs === 1 ? 0.12 : 0.08 + (i / (totalActs - 1)) * 0.24;
      const tickX = x + pad + Math.round(frac * innerW);
      ctx.fillStyle = i === totalActs - 1 ? color.text.primary : color.text.tertiary;
      ctx.fillRect(tickX, laneY + 10, 2, 12);
    }
    setCanvasFont(ctx, FONT_DATA);
    ctx.fillStyle = newest ? color.text.primary : color.text.tertiary;
    const laneTextX = x + pad + (totalActs > 0 ? 92 : 8);
    const laneLabel = newest ? newest.label : "No actions yet";
    ctx.fillText(
      truncateEnd(ctx, laneLabel, x + w - pad - 8 - laneTextX),
      laneTextX,
      laneY + laneH / 2,
    );
  } else {
    // Ledger variant (§4 default): Fields left (124px) + 12px gap (no divider) + Actions right (120px)
    const fieldColW = 124;
    const fieldChanges = motionState.valueChanges.get(node.id);
    const fields = node.pinnedFields.slice(0, 4);
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      const fy = bodyTop + 9 + i * 18;
      setCanvasFont(ctx, FONT_DATA);
      const valW = ctx.measureText(f.value).width;
      // Never truncate numbers/values; shrink label first and keep 8px gutter for optional change bar
      const gutter = 8;
      const labelSlotW = Math.max(24, Math.min(58, fieldColW - valW - gutter));
      setCanvasFont(ctx, FONT_SMALL);
      ctx.fillStyle = color.text.tertiary;
      ctx.fillText(truncateEnd(ctx, f.label, labelSlotW), x + pad, fy);

      const valX = x + pad + labelSlotW + gutter;
      // Value-change indicator bar: 2x12 text.secondary left of value, holds 600ms, fades 160ms
      const changedAt = fieldChanges?.get(f.id);
      if (changedAt !== undefined) {
        const dt = nowMs - changedAt;
        if (dt < 760) {
          const barAlpha = dt <= 600 ? 1 : Math.max(0, 1 - (dt - 600) / motion.duration.nodeState);
          ctx.save();
          ctx.globalAlpha *= barAlpha;
          ctx.fillStyle = color.text.secondary;
          ctx.fillRect(valX - 5, fy - 6, 2, 12);
          ctx.restore();
        }
      }

      setCanvasFont(ctx, FONT_DATA);
      ctx.fillStyle = color.text.primary;
      const availValW = x + pad + fieldColW - valX;
      ctx.fillText(valW <= availValW ? f.value : truncateEnd(ctx, f.value, availValW), valX, fy);
    }

    // Actions right (120px wide, newest at top in text.primary, other two in text.secondary)
    const actX = x + pad + fieldColW + space["3"]; // x + 148
    const actW = 120;
    const recent = node.actions.slice(-3).reverse();
    const arrival = motionState.actionArrivals.get(node.id);
    let arrivalP = 1;
    if (arrival && recent[0]?.id === arrival.actionId) {
      const dt = nowMs - arrival.atMs;
      if (dt < motion.duration.nodeState) {
        arrivalP = easeOutStrong(dt / motion.duration.nodeState);
      }
    }

    setCanvasFont(ctx, FONT_DATA);
    for (let i = 0; i < recent.length; i++) {
      const act = recent[i]!;
      const offsetY =
        !reducedMotion && arrivalP < 1 ? (i === 0 ? (1 - arrivalP) * 6 : (1 - arrivalP) * -18) : 0;
      const rowAlpha = i === 0 ? arrivalP : 1;
      ctx.save();
      ctx.globalAlpha *= rowAlpha;
      ctx.fillStyle = i === 0 ? color.text.primary : color.text.secondary;
      ctx.fillText(truncateEnd(ctx, act.label, actW), actX, bodyTop + 9 + i * 18 + offsetY);
      ctx.restore();
    }

    // 4th row fading out over 100ms
    if (arrival?.droppedLabel) {
      const dt = nowMs - arrival.atMs;
      if (dt < motion.duration.rowFade) {
        ctx.save();
        ctx.globalAlpha *= 1 - dt / motion.duration.rowFade;
        ctx.fillStyle = color.text.secondary;
        ctx.fillText(truncateEnd(ctx, arrival.droppedLabel, actW), actX, bodyTop + 9 + 3 * 18);
        ctx.restore();
      }
    }
  }

  // Checkpoint lane (y 140..156 -> line at y + 148)
  const laneY = y + 148;
  ctx.fillStyle = color.border.default;
  ctx.fillRect(x + pad, laneY, innerW, 1);

  // Small 4x8 ticks on the lane in text.tertiary, placed clear of checkpoint beads and labels
  const cpCount = node.checkpoints.length;
  if (node.actions.length > 0) {
    ctx.fillStyle = color.text.tertiary;
    const count = Math.min(5, node.actions.length);
    const spanStart = x + pad + 44;
    const spanEnd = cpCount > 1 ? x + pad + 114 : x + w - pad - 12;
    const span = Math.max(16, spanEnd - spanStart);
    for (let i = 0; i < count; i++) {
      const tickX = Math.round(spanStart + ((i + 0.5) / count) * span);
      ctx.fillRect(tickX, laneY - 4, 4, 8);
    }
  }

  // Checkpoint beads: 10px circles + label ("cp1") 4px to the right
  for (let i = 0; i < cpCount; i++) {
    const cp = node.checkpoints[i]!;
    const bx = cpCount === 1 ? x + pad + 5 : x + pad + 5 + i * 124;
    ctx.save();
    if (cp.status === "verified") {
      ctx.beginPath();
      ctx.arc(bx, laneY, 5, 0, Math.PI * 2);
      ctx.fillStyle = color.verdict.verified.fg;
      ctx.fill();
      drawStatusGlyph(ctx, "check", bx, laneY, color.text.primary, 8);
    } else if (cp.status === "failed") {
      ctx.beginPath();
      ctx.arc(bx, laneY, 5, 0, Math.PI * 2);
      ctx.fillStyle = color.verdict.failed.fg;
      ctx.fill();
      drawStatusGlyph(ctx, "x", bx, laneY, color.text.primary, 8);
    } else {
      ctx.beginPath();
      ctx.arc(bx, laneY, 4.25, 0, Math.PI * 2);
      ctx.fillStyle = color.bg.surface2;
      ctx.fill();
      ctx.strokeStyle = cp.status === "running" ? color.text.primary : color.text.tertiary;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();

    setCanvasFont(ctx, FONT_DATA);
    ctx.fillStyle = color.text.tertiary;
    ctx.fillText(cp.label, bx + 5 + space["1"], laneY);
  }

  ctx.restore();
}

function drawGroupLevelScreenSpace(params: {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  snapshot: CanvasSnapshot;
  camera: CameraState;
  selectedNodeId?: string;
  hoveredNodeId?: string;
  previewsEnabled: boolean;
  activeStreamSet: ReadonlySet<string>;
  streamPool: MockStreamPool;
  nowMs: number;
  hitBoxes: ScreenBox[];
}) {
  const {
    ctx,
    width,
    height,
    snapshot,
    selectedNodeId,
    previewsEnabled,
    activeStreamSet,
    streamPool,
    nowMs,
    hitBoxes,
  } = params;

  const isScale = snapshot.scenario === "scale";
  const cell = GROUP_CELL_SIZE; // 24
  const cellGap = space["1"]; // 4
  const colGap = isScale ? COL_GAP : 96; // 96 apart in W1; 48 apart in Scale so 1440 fits cleanly

  const invNode = snapshot.nodes.find((n) => n.layer === 0);
  const extractNodes = snapshot.nodes.filter((n) => n.stageGroup === "extract");
  const mergeNodes = snapshot.nodes.filter((n) => n.layer === 2);
  const finalNode = snapshot.nodes.find((n) => n.layer === 3);

  const stripCols = 12;
  const stripRows = Math.max(1, Math.ceil(extractNodes.length / stripCols));
  const stripW = stripCols * cell + (stripCols - 1) * cellGap; // 332
  const stripH = stripRows * cell + (stripRows - 1) * cellGap;

  // Scale mode includes the 4x3 Live shelf (3 cols x 4 rows of 200x120 mini-cards, 8 apart)
  const shelfCols = 3;
  const shelfRows = 4;
  const miniW = 200;
  const miniH = 120;
  const shelfW = isScale ? shelfCols * miniW + (shelfCols - 1) * SUBCOL_GAP : 0; // 616
  const shelfH = isScale ? shelfRows * miniH + (shelfRows - 1) * SUBCOL_GAP : 0; // 504
  const shelfGap = isScale ? space["4"] : 0; // 16

  const frameW = STAGE_PAD + stripW + shelfGap + shelfW + STAGE_PAD;
  const frameH = STAGE_PAD + STAGE_HEADER_H + SUBCOL_GAP + Math.max(stripH, shelfH) + STAGE_PAD;

  setCanvasFont(ctx, FONT_SMALL);
  const invW = cell + space["2"] + ctx.measureText(invNode?.name ?? "inventory").width;
  const mergeMaxLabel = Math.max(
    ...mergeNodes.map((m) => ctx.measureText(m.name).width),
    ctx.measureText("merge").width,
  );
  const mergeW = cell + space["2"] + mergeMaxLabel;
  const finalW = cell + space["2"] + ctx.measureText(finalNode?.name ?? "final check").width;

  const totalW = invW + colGap + frameW + colGap + mergeW + colGap + finalW;
  const startX = Math.max(STAGE_PAD, Math.round((width - totalW) / 2));
  const centerY = Math.round(height / 2);

  const col0X = startX;
  const frameX = col0X + invW + colGap;
  const frameY = Math.round(centerY - frameH / 2);
  const col2X = frameX + frameW + colGap;
  const col3X = col2X + mergeW + colGap;

  // Draw column edges
  const invComplete = invNode?.status === "verified";
  const stageComplete = snapshot.stageFrame.tallies.verified === snapshot.stageFrame.count;
  const mergeComplete = mergeNodes.length > 0 && mergeNodes.every((m) => m.status === "verified");

  drawCubicEdge(
    ctx,
    col0X + invW + 4,
    centerY,
    frameX,
    centerY,
    invComplete ? color.verdict.verified.fg : color.border.strong,
    1.5,
    invComplete ? 0.6 : 1,
  );

  for (let i = 0; i < mergeNodes.length; i++) {
    const my = mergeNodes.length === 1 ? centerY : centerY + (i === 0 ? -24 : 24);
    drawCubicEdge(
      ctx,
      frameX + frameW,
      centerY,
      col2X - 4,
      my,
      stageComplete ? color.verdict.verified.fg : color.border.strong,
      1.5,
      stageComplete ? 0.6 : 1,
    );
    drawCubicEdge(
      ctx,
      col2X + mergeW + 4,
      my,
      col3X - 4,
      centerY,
      mergeComplete ? color.verdict.verified.fg : color.border.strong,
      1.5,
      mergeComplete ? 0.6 : 1,
    );
  }

  // Standalone helper: 24x24 cell + name in small 8 to the right
  const drawStandaloneGroupNode = (node: CanvasNode | undefined, nx: number, ny: number) => {
    if (!node) return;
    drawGroupCell(ctx, node, nx, ny - cell / 2, node.id === selectedNodeId, false);
    setCanvasFont(ctx, FONT_SMALL);
    ctx.textBaseline = "middle";
    ctx.fillStyle = color.text.secondary;
    ctx.fillText(node.name, nx + cell + space["2"], ny);
    const nw = cell + space["2"] + ctx.measureText(node.name).width;
    hitBoxes.push({
      id: node.id,
      kind: "node",
      x: nx,
      y: ny - cell / 2,
      w: nw,
      h: cell,
      worldX: node.x,
      worldY: node.y,
      worldW: nw,
      worldH: cell,
    });
  };

  drawStandaloneGroupNode(invNode, col0X, centerY);

  // Stage frame in Group level
  roundRectPath(ctx, frameX, frameY, frameW, frameH, radius.control);
  ctx.fillStyle = color.bg.surface1;
  ctx.fill();

  const headerY = frameY + STAGE_PAD + STAGE_HEADER_H / 2;
  ctx.textBaseline = "middle";
  setCanvasFont(ctx, FONT_BODY_STRONG);
  ctx.fillStyle = color.text.primary;
  ctx.fillText(`extract ×${snapshot.stageFrame.count}`, frameX + STAGE_PAD, headerY);

  hitBoxes.push({
    id: snapshot.stageFrame.id,
    kind: "group",
    x: frameX,
    y: frameY,
    w: frameW,
    h: STAGE_PAD + STAGE_HEADER_H,
    worldX: snapshot.stageFrame.x,
    worldY: snapshot.stageFrame.y,
    worldW: frameW,
    worldH: STAGE_PAD + STAGE_HEADER_H,
  });

  const liveShelfSet = new Set(snapshot.liveShelfNodeIds);
  const stripTop = frameY + STAGE_PAD + STAGE_HEADER_H + SUBCOL_GAP;
  for (let i = 0; i < extractNodes.length; i++) {
    const node = extractNodes[i]!;
    const c = i % stripCols;
    const r = Math.floor(i / stripCols);
    const cx = frameX + STAGE_PAD + c * (cell + cellGap);
    const cy = stripTop + r * (cell + cellGap);
    drawGroupCell(ctx, node, cx, cy, node.id === selectedNodeId, liveShelfSet.has(node.id));
    hitBoxes.push({
      id: node.id,
      kind: "node",
      x: cx,
      y: cy,
      w: cell,
      h: cell,
      worldX: node.x,
      worldY: node.y,
      worldW: cell,
      worldH: cell,
    });
  }

  // Scale mode Live shelf inside the same stage frame
  if (isScale && snapshot.liveShelfNodeIds.length > 0) {
    const shelfX = frameX + STAGE_PAD + stripW + shelfGap;
    setCanvasFont(ctx, FONT_BODY_STRONG);
    ctx.fillStyle = color.text.secondary;
    ctx.fillText("Live", shelfX, headerY);

    const nodeById = new Map<string, CanvasNode>();
    for (const n of snapshot.nodes) nodeById.set(n.id, n);

    let slot = 0;
    for (let i = 0; i < Math.min(12, snapshot.liveShelfNodeIds.length); i++) {
      const node = nodeById.get(snapshot.liveShelfNodeIds[i]!);
      if (!node) continue;
      const sc = i % shelfCols;
      const sr = Math.floor(i / shelfCols);
      const mx = shelfX + sc * (miniW + SUBCOL_GAP);
      const my = stripTop + sr * (miniH + SUBCOL_GAP);

      roundRectPath(ctx, mx, my, miniW, miniH, radius.control);
      ctx.fillStyle = color.bg.surface2;
      ctx.fill();

      const st = statusStyleFor(node.status);
      if (st.ringColor) {
        ctx.save();
        ctx.globalAlpha *= 0.5;
        roundRectPath(ctx, mx + 0.5, my + 0.5, miniW - 1, miniH - 1, radius.control);
        ctx.strokeStyle = st.ringColor;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();
      }
      if (node.id === selectedNodeId) {
        roundRectPath(ctx, mx - 3, my - 3, miniW + 6, miniH + 6, radius.control + 2);
        ctx.strokeStyle = color.focus;
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      // Mini-card name + state row
      const pad = space["2"]; // 8
      setCanvasFont(ctx, FONT_SMALL_MED);
      const sw = ctx.measureText(st.word).width;
      drawStatusGlyph(ctx, st.glyph, mx + miniW - pad - sw - 9, my + 16, st.fg, 10);
      ctx.fillStyle = st.fg;
      ctx.fillText(st.word, mx + miniW - pad - sw, my + 16);

      setCanvasFont(ctx, FONT_BODY_STRONG);
      ctx.fillStyle = color.text.primary;
      ctx.fillText(truncateEnd(ctx, node.name, miniW - pad * 2 - sw - 20), mx + pad, my + 16);

      if (previewsEnabled && activeStreamSet.has(node.id)) {
        const thumb = streamPool.getThumbnail(node, nowMs, slot++);
        if (thumb) {
          ctx.drawImage(thumb, mx + pad, my + 32, miniW - pad * 2, miniH - 40);
        }
      } else {
        setCanvasFont(ctx, FONT_DATA);
        ctx.fillStyle = color.text.secondary;
        const newest = node.actions.at(-1)?.label ?? node.causeLine ?? node.asksReason ?? "";
        ctx.fillText(truncateEnd(ctx, newest, miniW - pad * 2), mx + pad, my + 52);
        ctx.fillStyle = color.text.tertiary;
        ctx.fillText(node.desktopId, mx + pad, my + 74);
      }

      hitBoxes.push({
        id: node.id,
        kind: "node",
        x: mx,
        y: my,
        w: miniW,
        h: miniH,
        worldX: node.x,
        worldY: node.y,
        worldW: miniW,
        worldH: miniH,
      });
    }
  }

  for (let i = 0; i < mergeNodes.length; i++) {
    const my = mergeNodes.length === 1 ? centerY : centerY + (i === 0 ? -24 : 24);
    drawStandaloneGroupNode(mergeNodes[i], col2X, my);
  }
  drawStandaloneGroupNode(finalNode, col3X, centerY);
}

function drawGroupCell(
  ctx: CanvasRenderingContext2D,
  node: CanvasNode,
  x: number,
  y: number,
  selected: boolean,
  pulledToShelf: boolean,
) {
  const st = statusStyleFor(node.status);
  const s = GROUP_CELL_SIZE; // 24

  ctx.save();
  roundRectPath(ctx, x, y, s, s, radius.control);
  if (pulledToShelf) {
    // Hollow 1.5px text.secondary outline meaning "pulled out to the shelf"
    ctx.strokeStyle = color.text.secondary;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  } else {
    ctx.fillStyle = color.bg.surface2;
    ctx.fill();
    drawStatusGlyph(ctx, st.glyph, x + s / 2, y + s / 2, st.fg, 12);
  }

  if (selected) {
    roundRectPath(ctx, x - 2, y - 2, s + 4, s + 4, radius.control + 1);
    ctx.strokeStyle = color.focus;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // Needs-you 6px dot at top-right (verdict.failed.fg for failed; text.primary for hold/asks — no verdict color on policy hold)
  const needsYou =
    (node.status === "hold" && !node.hold?.resolution) ||
    (node.status === "asks" && !node.asksResolved) ||
    node.status === "failed";
  if (needsYou && !pulledToShelf) {
    ctx.beginPath();
    ctx.arc(x + s - 3, y + 3, 3, 0, Math.PI * 2);
    ctx.fillStyle = node.status === "failed" ? color.verdict.failed.fg : color.text.primary;
    ctx.fill();
  }
  ctx.restore();
}
