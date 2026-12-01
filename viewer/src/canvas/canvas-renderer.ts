import tokens from "../../../docs/design/tokens.json";
import {
  drawSpreadsheetMockFrame,
  evaluateSplineCursor,
  type MockStreamPool,
  selectActiveStreamIds,
} from "./mock-streams.ts";
import type { CanvasNode, CanvasSnapshot, GroupCluster, NodeStatus, ZoomLevel } from "./types.ts";
import {
  CARD_H,
  CARD_W,
  GROUP_CELL_SIZE,
  sourceBadgeText,
  VERIFIED_CHIP_H,
  VERIFIED_CHIP_W,
} from "./w1-timeline.ts";

const { color, font } = tokens;

export interface CameraState {
  panX: number;
  panY: number;
  zoom: number;
}

export interface ScreenBox {
  id: string;
  kind: "node" | "group";
  x: number;
  y: number;
  w: number;
  h: number;
  worldX: number;
  worldY: number;
  worldW: number;
  worldH: number;
}

export interface RenderOutput {
  zoomLevel: ZoomLevel;
  zoomPercent: number;
  visibleNodeIds: Set<string>;
  activeStreamIds: string[];
  hitBoxes: ScreenBox[];
}

function statusAccent(status: NodeStatus): {
  fg: string;
  tint: string;
  glyph: string;
  label: string;
} {
  switch (status) {
    case "verified":
      return {
        fg: color.verdict.verified.fg,
        tint: color.verdict.verified.tint,
        glyph: "✓",
        label: "Verified",
      };
    case "failed":
      return {
        fg: color.verdict.failed.fg,
        tint: color.verdict.failed.tint,
        glyph: "✕",
        label: "Failed",
      };
    case "hold":
      return {
        fg: color.verdict.recovered.fg,
        tint: color.verdict.recovered.tint,
        glyph: "⏸",
        label: "Hold",
      };
    case "asks":
      return {
        fg: color.verdict.unknown.fg,
        tint: color.verdict.unknown.tint,
        glyph: "?",
        label: "Agent asks",
      };
    case "vision-fallback":
      return {
        fg: color.verdict.recovered.fg,
        tint: color.verdict.recovered.tint,
        glyph: "~",
        label: "Vision",
      };
    case "takeover":
      return { fg: color.text.primary, tint: color.bg.surface3, glyph: "◉", label: "YOU" };
    case "running":
      return { fg: color.text.primary, tint: color.bg.surface2, glyph: "▶", label: "Running" };
    case "queued":
      return { fg: color.text.tertiary, tint: color.bg.surface1, glyph: "·", label: "Queued" };
  }
}

export function nodeDimensions(node: CanvasNode): { w: number; h: number } {
  if (node.status === "verified") {
    return { w: VERIFIED_CHIP_W, h: VERIFIED_CHIP_H };
  }
  return { w: CARD_W, h: CARD_H };
}

export function groupDimensions(group: GroupCluster): { w: number; h: number } {
  const cols = group.nodeIds.length > 24 ? 16 : 12;
  const rows = Math.max(1, Math.ceil(group.nodeIds.length / cols));
  const gap = 4;
  const padX = 14;
  const headerH = 26;
  const padBottom = 10;
  return {
    w: padX * 2 + cols * GROUP_CELL_SIZE + (cols - 1) * gap,
    h: headerH + rows * GROUP_CELL_SIZE + (rows - 1) * gap + padBottom,
  };
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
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

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export function computeDefaultCardCamera(
  snapshot: CanvasSnapshot,
  viewW: number,
  viewH: number,
): CameraState {
  if (snapshot.scenario === "scale") {
    return computeFitCamera(snapshot, viewW, viewH, true);
  }
  // Frame the core active W1 corridor (~9-11 nodes) at ~0.88 Card zoom on load.
  const zoom = 0.88;
  const focusNodes = snapshot.nodes.filter((n) =>
    [
      "extract-globex-2",
      "extract-initech",
      "extract-umbrella",
      "extract-umbrella-f1",
      "merge",
      "final-check",
    ].includes(n.id),
  );
  if (!focusNodes.length || !viewW || !viewH) return { panX: 40, panY: 40, zoom };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of focusNodes) {
    const { w, h } = nodeDimensions(n);
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + w);
    maxY = Math.max(maxY, n.y + h);
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  return {
    panX: viewW / 2 - cx * zoom,
    panY: viewH / 2 - cy * zoom,
    zoom,
  };
}

export function computeFitCamera(
  snapshot: CanvasSnapshot,
  viewW: number,
  viewH: number,
  useGroupLayout = false,
  maxZoom = 1.05,
): CameraState {
  if (!viewW || !viewH) return { panX: 40, panY: 40, zoom: 0.9 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const collapsedGroups = useGroupLayout ? snapshot.groups.filter((g) => !g.expanded) : [];
  const groupedIds = new Set(collapsedGroups.flatMap((g) => g.nodeIds));

  for (const g of collapsedGroups) {
    const { w, h } = groupDimensions(g);
    minX = Math.min(minX, g.x);
    minY = Math.min(minY, g.y);
    maxX = Math.max(maxX, g.x + w);
    maxY = Math.max(maxY, g.y + h);
  }
  for (const n of snapshot.nodes) {
    if (groupedIds.has(n.id)) continue;
    const { w, h } = useGroupLayout
      ? { w: GROUP_CELL_SIZE + 80, h: GROUP_CELL_SIZE + 28 }
      : nodeDimensions(n);
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + w);
    maxY = Math.max(maxY, n.y + h);
  }
  if (!Number.isFinite(minX)) return { panX: 40, panY: 40, zoom: 0.9 };
  const pad = 48;
  const contentW = Math.max(200, maxX - minX);
  const contentH = Math.max(160, maxY - minY);
  const zoom = Math.max(
    0.18,
    Math.min(maxZoom, Math.min((viewW - pad * 2) / contentW, (viewH - pad * 2) / contentH)),
  );
  const panX = (viewW - contentW * zoom) / 2 - minX * zoom;
  const panY = (viewH - contentH * zoom) / 2 - minY * zoom;
  return { panX, panY, zoom };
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

export function renderCanvasWorld(params: {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  dpr: number;
  snapshot: CanvasSnapshot;
  camera: CameraState;
  selectedNodeId?: string;
  hoveredNodeId?: string;
  focusedNodeId?: string;
  previewsEnabled: boolean;
  nowMs: number;
  reducedMotion: boolean;
  streamPool: MockStreamPool;
  verifiedTransitions: Map<string, number>;
  forkTransitions: Map<string, number>;
}): RenderOutput {
  const {
    ctx,
    width,
    height,
    dpr,
    snapshot,
    camera,
    selectedNodeId,
    hoveredNodeId,
    focusedNodeId,
    previewsEnabled,
    nowMs,
    reducedMotion,
    streamPool,
    verifiedTransitions,
    forkTransitions,
  } = params;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = color.bg.canvas;
  ctx.fillRect(0, 0, width, height);

  const visibleNodeIds = countVisibleNodes(snapshot, camera, width, height);
  const allExpanded = snapshot.groups.every((g) => g.expanded);
  const zoomLevel: ZoomLevel =
    focusedNodeId || camera.zoom >= 1.5
      ? "focus"
      : camera.zoom < 0.4 || (!allExpanded && visibleNodeIds.size > 14)
        ? "group"
        : "card";

  // 1. Faint dot grid (4-6% luminance contrast), pans & scales with zoom, fades out at Group zoom.
  const gridOpacity =
    zoomLevel === "group" ? 0 : Math.max(0, Math.min(1, (camera.zoom - 0.35) / 0.15));
  if (gridOpacity > 0.02) {
    const baseStep = 24;
    let step = baseStep * camera.zoom;
    while (step < 14) step *= 2;
    const startX = ((camera.panX % step) + step) % step;
    const startY = ((camera.panY % step) + step) % step;
    ctx.save();
    ctx.globalAlpha = gridOpacity;
    ctx.fillStyle = color.bg.gridDot;
    const dotSize = camera.zoom >= 0.85 ? 1.5 : 1;
    for (let x = startX; x < width; x += step) {
      for (let y = startY; y < height; y += step) {
        ctx.fillRect(Math.round(x), Math.round(y), dotSize, dotSize);
      }
    }
    ctx.restore();
  }

  // World transform
  ctx.save();
  ctx.translate(camera.panX, camera.panY);
  ctx.scale(camera.zoom, camera.zoom);

  const worldLeft = -camera.panX / camera.zoom - 40;
  const worldTop = -camera.panY / camera.zoom - 40;
  const worldRight = worldLeft + width / camera.zoom + 80;
  const worldBottom = worldTop + height / camera.zoom + 80;

  const nodeMap = new Map<string, CanvasNode>();
  for (const n of snapshot.nodes) nodeMap.set(n.id, n);

  const collapsedGroups = zoomLevel === "group" ? snapshot.groups.filter((g) => !g.expanded) : [];
  const groupedNodeToCluster = new Map<string, GroupCluster>();
  for (const g of collapsedGroups) {
    for (const id of g.nodeIds) groupedNodeToCluster.set(id, g);
  }

  const activeStreamIds = selectActiveStreamIds({
    nodes: snapshot.nodes,
    zoomLevel,
    focusedNodeId,
    previewsEnabled,
    visibleNodeIds,
  });
  const activeStreamSet = new Set(activeStreamIds);
  streamPool.prune(activeStreamSet);

  // 2. Edges
  const drawnGroupEdges = new Set<string>();
  const getBox = (nodeId: string): { x: number; y: number; w: number; h: number } | undefined => {
    const cluster = groupedNodeToCluster.get(nodeId);
    if (cluster) {
      const { w, h } = groupDimensions(cluster);
      return { x: cluster.x, y: cluster.y, w, h };
    }
    const n = nodeMap.get(nodeId);
    if (!n) return undefined;
    const { w, h } =
      zoomLevel === "group" ? { w: GROUP_CELL_SIZE, h: GROUP_CELL_SIZE } : nodeDimensions(n);
    return { x: n.x, y: n.y, w, h };
  };

  for (const edge of snapshot.edges) {
    const fromCluster = groupedNodeToCluster.get(edge.from);
    const toCluster = groupedNodeToCluster.get(edge.to);
    if (fromCluster && toCluster && fromCluster.id === toCluster.id) continue;
    const edgeKey = `${fromCluster?.id ?? edge.from}->${toCluster?.id ?? edge.to}:${edge.kind}`;
    if (fromCluster || toCluster) {
      if (drawnGroupEdges.has(edgeKey)) continue;
      drawnGroupEdges.add(edgeKey);
    }

    const fromBox = getBox(edge.from);
    const toBox = getBox(edge.to);
    if (!fromBox || !toBox) continue;

    const x1 = fromBox.x + fromBox.w;
    const y1 = fromBox.y + fromBox.h / 2;
    const x2 = toBox.x;
    const y2 = toBox.y + toBox.h / 2;

    if (
      Math.max(x1, x2) < worldLeft ||
      Math.min(x1, x2) > worldRight ||
      Math.max(y1, y2) < worldTop ||
      Math.min(y1, y2) > worldBottom
    ) {
      continue;
    }

    let forkProgress = 1;
    if (edge.kind === "fork" && !reducedMotion) {
      const startedAt = forkTransitions.get(edge.id);
      if (startedAt !== undefined) {
        forkProgress = Math.min(1, (nowMs - startedAt) / tokens.motion.duration.forkDraw);
      }
    }

    ctx.save();
    if (edge.kind === "winner") {
      ctx.strokeStyle = color.verdict.verified.fg;
      ctx.lineWidth = 2;
    } else if (edge.kind === "retry") {
      ctx.strokeStyle = color.verdict.recovered.fg;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
    } else if (edge.kind === "fork") {
      ctx.strokeStyle = color.text.secondary;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
    } else {
      ctx.strokeStyle = color.border.strong;
      ctx.lineWidth = 1;
    }

    const dx = Math.max(32, Math.abs(x2 - x1) * 0.45);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    if (forkProgress < 1) {
      const tx = x1 + (x2 - x1) * forkProgress;
      const ty = y1 + (y2 - y1) * forkProgress;
      ctx.bezierCurveTo(x1 + dx * forkProgress, y1, tx - dx * forkProgress, ty, tx, ty);
    } else {
      ctx.bezierCurveTo(x1 + dx, y1, x2 - dx, y2, x2, y2);
    }
    ctx.stroke();

    if (forkProgress >= 1) {
      // Arrowhead
      ctx.setLineDash([]);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - 6, y2 - 3.5);
      ctx.lineTo(x2 - 6, y2 + 3.5);
      ctx.closePath();
      ctx.fill();

      if (edge.label && zoomLevel !== "group") {
        const lx = (x1 + x2) / 2;
        const ly = (y1 + y2) / 2 - 8;
        ctx.font = `11px ${font.family.mono}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const tw = ctx.measureText(edge.label).width + 10;
        ctx.fillStyle = color.bg.canvas;
        ctx.fillRect(lx - tw / 2, ly - 8, tw, 16);
        ctx.fillStyle = edge.kind === "winner" ? color.verdict.verified.fg : color.text.secondary;
        ctx.fillText(edge.label, lx, ly);
        ctx.textAlign = "left";
      }
    }
    ctx.restore();
  }

  const hitBoxes: ScreenBox[] = [];
  const registerBox = (
    id: string,
    kind: "node" | "group",
    wx: number,
    wy: number,
    ww: number,
    wh: number,
  ) => {
    hitBoxes.push({
      id,
      kind,
      x: wx * camera.zoom + camera.panX,
      y: wy * camera.zoom + camera.panY,
      w: ww * camera.zoom,
      h: wh * camera.zoom,
      worldX: wx,
      worldY: wy,
      worldW: ww,
      worldH: wh,
    });
  };

  // 3. Draw collapsed group clusters (in Group zoom)
  for (const cluster of collapsedGroups) {
    const { w, h } = groupDimensions(cluster);
    registerBox(cluster.id, "group", cluster.x, cluster.y, w, h);
    if (
      cluster.x + w < worldLeft ||
      cluster.x > worldRight ||
      cluster.y + h < worldTop ||
      cluster.y > worldBottom
    ) {
      continue;
    }

    ctx.save();
    roundRectPath(ctx, cluster.x, cluster.y, w, h, 4);
    ctx.fillStyle = color.bg.surface1;
    ctx.fill();
    ctx.strokeStyle = color.border.default;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.font = `600 13px ${font.family.sans}`;
    ctx.fillStyle = color.text.primary;
    ctx.textBaseline = "middle";
    ctx.fillText(cluster.label, cluster.x + 14, cluster.y + 14);

    const cols = cluster.nodeIds.length > 24 ? 16 : 12;
    const gap = 4;
    for (let idx = 0; idx < cluster.nodeIds.length; idx++) {
      const node = nodeMap.get(cluster.nodeIds[idx]!);
      if (!node) continue;
      const c = idx % cols;
      const r = Math.floor(idx / cols);
      const cx = cluster.x + 14 + c * (GROUP_CELL_SIZE + gap);
      const cy = cluster.y + 26 + r * (GROUP_CELL_SIZE + gap);
      drawGroupCell(ctx, node, cx, cy, node.id === selectedNodeId);
    }
    ctx.restore();
  }

  // 4. Draw individual nodes
  let streamSlot = 0;
  for (const node of snapshot.nodes) {
    if (groupedNodeToCluster.has(node.id)) continue;

    if (zoomLevel === "group") {
      registerBox(node.id, "node", node.x, node.y, GROUP_CELL_SIZE, GROUP_CELL_SIZE);
      if (
        node.x + GROUP_CELL_SIZE < worldLeft ||
        node.x > worldRight ||
        node.y + GROUP_CELL_SIZE < worldTop ||
        node.y > worldBottom
      ) {
        continue;
      }
      drawGroupCell(ctx, node, node.x, node.y, node.id === selectedNodeId);
      ctx.font = `11px ${font.family.sans}`;
      ctx.fillStyle = color.text.secondary;
      ctx.textBaseline = "top";
      ctx.fillText(node.name, node.x, node.y + GROUP_CELL_SIZE + 4);
      continue;
    }

    const { w, h } = nodeDimensions(node);
    registerBox(node.id, "node", node.x, node.y, w, h);
    if (
      node.x + w < worldLeft ||
      node.x > worldRight ||
      node.y + h < worldTop ||
      node.y > worldBottom
    ) {
      continue;
    }

    const isSelected = node.id === selectedNodeId;
    const isHovered = node.id === hoveredNodeId;

    // Verified fold (196x44 compact chip, with one-time 240ms settle)
    if (node.status === "verified") {
      drawVerifiedChip(
        ctx,
        node,
        w,
        h,
        isSelected,
        isHovered,
        nowMs,
        reducedMotion,
        verifiedTransitions,
      );
      continue;
    }

    // Standard 280x168 Card node
    drawCardNode(
      ctx,
      node,
      w,
      h,
      isSelected,
      isHovered,
      activeStreamSet.has(node.id) ? streamPool.getThumbnail(node, nowMs, streamSlot++) : undefined,
      nowMs,
      reducedMotion,
    );
  }

  ctx.restore();
  ctx.restore();

  return {
    zoomLevel,
    zoomPercent: Math.round(camera.zoom * 100),
    visibleNodeIds,
    activeStreamIds,
    hitBoxes,
  };
}

function drawGroupCell(
  ctx: CanvasRenderingContext2D,
  node: CanvasNode,
  x: number,
  y: number,
  selected: boolean,
) {
  const accent = statusAccent(node.status);
  ctx.save();
  roundRectPath(ctx, x, y, GROUP_CELL_SIZE, GROUP_CELL_SIZE, 3);
  ctx.fillStyle = accent.tint;
  ctx.fill();
  ctx.strokeStyle = selected ? color.text.primary : accent.fg;
  ctx.lineWidth = selected ? 2 : 1;
  ctx.stroke();

  ctx.font = `600 11px ${font.family.mono}`;
  ctx.fillStyle = accent.fg;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(accent.glyph, x + GROUP_CELL_SIZE / 2, y + GROUP_CELL_SIZE / 2 + 0.5);

  // Needs-you dot on hold, asks, failed, or takeover
  if (node.status === "hold" || node.status === "asks" || node.status === "failed") {
    ctx.beginPath();
    ctx.arc(x + GROUP_CELL_SIZE - 3, y + 3, 3, 0, Math.PI * 2);
    ctx.fillStyle = node.status === "failed" ? color.verdict.failed.fg : color.verdict.recovered.fg;
    ctx.fill();
  }
  ctx.restore();
}

function drawVerifiedChip(
  ctx: CanvasRenderingContext2D,
  node: CanvasNode,
  w: number,
  h: number,
  selected: boolean,
  hovered: boolean,
  nowMs: number,
  reducedMotion: boolean,
  verifiedTransitions: Map<string, number>,
) {
  let alpha = 1;
  let scale = 1;
  if (!reducedMotion) {
    const started = verifiedTransitions.get(node.id);
    if (started !== undefined) {
      const p = Math.min(1, (nowMs - started) / tokens.motion.duration.verdictSettle);
      const ease = 1 - (1 - p) ** 3;
      alpha = 0.72 + 0.28 * ease;
      scale = 0.97 + 0.03 * ease;
    }
  }

  ctx.save();
  ctx.globalAlpha = alpha;
  if (scale !== 1) {
    ctx.translate(node.x + w / 2, node.y + h / 2);
    ctx.scale(scale, scale);
    ctx.translate(-(node.x + w / 2), -(node.y + h / 2));
  }

  roundRectPath(ctx, node.x, node.y, w, h, 4);
  ctx.fillStyle = selected ? color.bg.surface3 : hovered ? color.bg.surface2 : color.bg.surface1;
  ctx.fill();

  // 2px Verified left edge
  ctx.fillStyle = color.verdict.verified.fg;
  ctx.fillRect(node.x, node.y + 4, 2, h - 8);

  if (selected) {
    ctx.strokeStyle = color.text.primary;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  ctx.font = `600 12px ${font.family.sans}`;
  ctx.fillStyle = color.verdict.verified.fg;
  ctx.textBaseline = "middle";
  ctx.fillText("✓ Verified", node.x + 10, node.y + 15);

  ctx.font = `550 12px ${font.family.sans}`;
  ctx.fillStyle = color.text.primary;
  const title = truncateText(ctx, node.name, w - 98);
  ctx.fillText(title, node.x + 82, node.y + 15);

  ctx.font = `11px ${font.family.mono}`;
  ctx.fillStyle = color.text.tertiary;
  const sub =
    node.takeover?.resolvedAs === "fixed-it"
      ? `${node.desktopId} · fixed-it`
      : `${node.desktopId} · ${sourceBadgeText(node.source)}`;
  ctx.fillText(truncateText(ctx, sub, w - 20), node.x + 10, node.y + 32);
  ctx.restore();
}

function drawCardNode(
  ctx: CanvasRenderingContext2D,
  node: CanvasNode,
  w: number,
  h: number,
  selected: boolean,
  hovered: boolean,
  thumbCanvas: HTMLCanvasElement | undefined,
  nowMs: number,
  reducedMotion: boolean,
) {
  const accent = statusAccent(node.status);
  ctx.save();
  roundRectPath(ctx, node.x, node.y, w, h, 4);
  ctx.fillStyle = selected ? color.bg.surface3 : hovered ? color.bg.surface2 : color.bg.surface1;
  ctx.fill();

  // Left state accent rule (2px)
  ctx.fillStyle = accent.fg;
  ctx.fillRect(node.x, node.y + 4, 2, h - 8);

  if (selected) {
    ctx.strokeStyle = color.text.primary;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  } else if (node.status === "failed" || node.status === "hold") {
    ctx.strokeStyle = accent.fg;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  const padX = 12;
  // Header row: node name + desktop id + status badge
  ctx.textBaseline = "middle";
  ctx.font = `600 13px ${font.family.sans}`;
  ctx.fillStyle = color.text.primary;
  const titleText = truncateText(ctx, node.name, 118);
  const titleW = ctx.measureText(titleText).width;
  ctx.fillText(titleText, node.x + padX, node.y + 16);

  ctx.font = `11px ${font.family.mono}`;
  ctx.fillStyle = color.text.tertiary;
  const deskLabel = node.paused ? `${node.desktopId} ⏸` : node.desktopId;
  ctx.fillText(deskLabel, node.x + padX + Math.min(126, titleW + 8), node.y + 16);

  // Status badge (glyph + word) right-aligned
  const badgeText = `${accent.glyph} ${accent.label}`;
  ctx.font = `500 11px ${font.family.sans}`;
  const badgeW = ctx.measureText(badgeText).width + 10;
  const badgeX = node.x + w - badgeW - 8;
  roundRectPath(ctx, badgeX, node.y + 7, badgeW, 18, 3);
  ctx.fillStyle = accent.tint;
  ctx.fill();
  ctx.fillStyle = accent.fg;
  ctx.fillText(badgeText, badgeX + 5, node.y + 16);

  // Sub-header: dim path + bright target + source badge
  ctx.font = `11px ${font.family.mono}`;
  const srcText = sourceBadgeText(node.source);
  const srcW = ctx.measureText(srcText).width + 8;
  const srcX = node.x + w - srcW - 8;
  const maxAppW = srcX - (node.x + padX) - 6;
  ctx.fillStyle = color.text.tertiary;
  const pathText = truncateText(ctx, node.appPath, maxAppW * 0.52);
  ctx.fillText(pathText, node.x + padX, node.y + 34);
  const pathW = ctx.measureText(pathText).width;
  ctx.fillStyle = color.text.primary;
  ctx.fillText(
    truncateText(ctx, node.appTarget, maxAppW - pathW),
    node.x + padX + pathW,
    node.y + 34,
  );

  // Source badge pill
  roundRectPath(ctx, srcX, node.y + 26, srcW, 16, 3);
  ctx.fillStyle = color.bg.surface2;
  ctx.fill();
  ctx.fillStyle =
    node.source === "ocr" || node.source === "pixels"
      ? color.verdict.recovered.fg
      : color.text.secondary;
  ctx.fillText(srcText, srcX + 4, node.y + 34);

  // Body area (y + 46 .. y + 140)
  const bodyTop = node.y + 48;
  if (node.status === "failed") {
    ctx.font = `11px ${font.family.mono}`;
    ctx.fillStyle = color.verdict.failed.fg;
    ctx.fillText(
      truncateText(ctx, node.causeLine ?? "Checkpoint failed", w - 24),
      node.x + padX,
      bodyTop + 8,
    );
    ctx.fillStyle = color.text.secondary;
    ctx.fillText(
      truncateText(ctx, "Next: Retry cp1 · Fork cp1 · Take over", w - 24),
      node.x + padX,
      bodyTop + 26,
    );
    if (node.pixelTarget) {
      ctx.save();
      ctx.translate(node.x + padX, bodyTop + 38);
      ctx.beginPath();
      ctx.rect(0, 0, w - 24, 48);
      ctx.clip();
      drawSpreadsheetMockFrame(ctx, w - 24, 48, node, nowMs, { pixelMode: true });
      ctx.restore();
    }
  } else if (node.status === "hold" && node.hold) {
    ctx.font = `600 12px ${font.family.sans}`;
    ctx.fillStyle = color.verdict.recovered.fg;
    ctx.fillText(`class: ${node.hold.irreversibleClass}`, node.x + padX, bodyTop + 8);
    ctx.font = `11px ${font.family.mono}`;
    ctx.fillStyle = color.text.primary;
    ctx.fillText(truncateText(ctx, node.hold.reason, w - 24), node.x + padX, bodyTop + 26);
    ctx.fillStyle = color.text.secondary;
    ctx.fillText("Hold: Approve · Reject · I'll do it", node.x + padX, bodyTop + 44);
    for (let i = 0; i < Math.min(2, node.pinnedFields.length); i++) {
      const f = node.pinnedFields[i]!;
      ctx.fillStyle = color.text.tertiary;
      ctx.fillText(f.label, node.x + padX, bodyTop + 64 + i * 15);
      ctx.fillStyle = color.text.primary;
      ctx.fillText(f.value, node.x + padX + 64, bodyTop + 64 + i * 15);
    }
  } else if (node.status === "takeover" && node.takeover) {
    ctx.font = `600 12px ${font.family.sans}`;
    ctx.fillStyle = color.text.primary;
    ctx.fillText(
      `YOU · ${node.takeover.handoffId} (agent cursor hidden)`,
      node.x + padX,
      bodyTop + 8,
    );
    ctx.font = `12px ${font.family.mono}`;
    ctx.fillStyle = color.text.secondary;
    ctx.fillText(
      `input counts: keys ${node.takeover.keys} · clicks ${node.takeover.clicks}`,
      node.x + padX,
      bodyTop + 28,
    );
    ctx.font = `11px ${font.family.sans}`;
    ctx.fillStyle = color.text.tertiary;
    ctx.fillText("Hand back resolves as fixed-it (assisted)", node.x + padX, bodyTop + 48);
  } else if (node.status === "asks" && node.asksReason) {
    ctx.font = `11px ${font.family.mono}`;
    ctx.fillStyle = color.text.primary;
    ctx.fillText(truncateText(ctx, `asks: ${node.asksReason}`, w - 24), node.x + padX, bodyTop + 8);
    for (let i = 0; i < Math.min(3, node.pinnedFields.length); i++) {
      const f = node.pinnedFields[i]!;
      ctx.fillStyle = color.text.tertiary;
      ctx.fillText(f.label, node.x + padX, bodyTop + 28 + i * 16);
      ctx.fillStyle = color.text.primary;
      ctx.fillText(truncateText(ctx, f.value, 160), node.x + padX + 68, bodyTop + 28 + i * 16);
    }
  } else if (thumbCanvas) {
    // Live mock preview thumbnail on left + compact pinned fields on right
    const thumbW = 128;
    const thumbH = 68;
    ctx.drawImage(thumbCanvas, node.x + padX, bodyTop + 2, thumbW, thumbH);
    ctx.strokeStyle = color.border.default;
    ctx.strokeRect(node.x + padX + 0.5, bodyTop + 2.5, thumbW - 1, thumbH - 1);

    // Spline-interpolated agent cursor inside card thumbnail
    if (!reducedMotion && node.cursor?.waypoints.length && !node.paused) {
      const pt = evaluateSplineCursor(node.cursor.waypoints, (nowMs % 3600) / 3600);
      const cx = node.x + padX + pt.x * thumbW;
      const cy = bodyTop + 2 + pt.y * thumbH;
      ctx.fillStyle = color.text.primary;
      ctx.beginPath();
      ctx.arc(cx, cy, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }

    const fieldX = node.x + padX + thumbW + 8;
    ctx.font = `11px ${font.family.mono}`;
    for (let i = 0; i < Math.min(4, node.pinnedFields.length); i++) {
      const f = node.pinnedFields[i]!;
      ctx.fillStyle = color.text.tertiary;
      ctx.fillText(truncateText(ctx, f.label, 52), fieldX, bodyTop + 8 + i * 16);
      ctx.fillStyle = color.text.primary;
      ctx.fillText(truncateText(ctx, f.value, 62), fieldX + 56, bodyTop + 8 + i * 16);
    }
  } else {
    // Structure first: 3-5 pinned fields + last 3 semantic actions
    ctx.font = `11px ${font.family.mono}`;
    const fields = node.pinnedFields.slice(0, 4);
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      const fy = bodyTop + 6 + i * 15;
      ctx.fillStyle = color.text.tertiary;
      ctx.fillText(truncateText(ctx, f.label, 54), node.x + padX, fy);
      ctx.fillStyle = color.text.primary;
      ctx.fillText(truncateText(ctx, f.value, 64), node.x + padX + 58, fy);
    }

    const dividerX = node.x + 140;
    ctx.fillStyle = color.border.subtle;
    ctx.fillRect(dividerX, bodyTop, 1, 64);

    const recent = node.actions.slice(-3);
    for (let i = 0; i < recent.length; i++) {
      const act = recent[i]!;
      const ay = bodyTop + 6 + i * 20;
      ctx.fillStyle = color.text.secondary;
      ctx.fillText(truncateText(ctx, act.label, w - 152), dividerX + 8, ay);
    }
  }

  // Fork note line if forked
  if (node.fork) {
    ctx.font = `10px ${font.family.mono}`;
    ctx.fillStyle = color.text.tertiary;
    ctx.fillText(
      `note sha256:${node.fork.noteSha256.slice(0, 8)}… (${node.fork.noteLength} B)`,
      node.x + padX,
      node.y + h - 30,
    );
  }

  // Bottom edge: Checkpoint beads
  let bx = node.x + padX;
  const by = node.y + h - 14;
  ctx.font = `11px ${font.family.mono}`;
  for (const cp of node.checkpoints) {
    const cpColor =
      cp.status === "verified"
        ? color.verdict.verified.fg
        : cp.status === "failed"
          ? color.verdict.failed.fg
          : cp.status === "running"
            ? color.text.primary
            : color.text.tertiary;
    const cpGlyph = cp.status === "verified" ? "✓" : cp.status === "failed" ? "✕" : "·";
    const text = `${cp.label} ${cpGlyph}`;
    const bw = ctx.measureText(text).width + 10;
    roundRectPath(ctx, bx, by - 8, bw, 16, 3);
    ctx.fillStyle = color.bg.surface2;
    ctx.fill();
    ctx.fillStyle = cpColor;
    ctx.fillText(text, bx + 5, by);
    bx += bw + 6;
  }

  ctx.restore();
}
