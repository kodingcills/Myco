import tokens from "../../../docs/design/tokens.json";
import { finalCheckMayVerify, hasOpenAsk, isRetired } from "./run-verdict.ts";
import type {
  CanvasEdge,
  CanvasNode,
  CanvasScenario,
  CanvasSnapshot,
  CheckpointBead,
  ColumnEdgeLayout,
  ElementTreeNode,
  GroupCluster,
  NodeOverride,
  NodeStatus,
  PinnedField,
  SemanticAction,
  SensingConfidence,
  SensingSource,
  StageFrameLayout,
} from "./types.ts";

export const W1_SUPPLIERS = [
  "acme",
  "globex",
  "initech",
  "umbrella",
  "wayne",
  "stark",
  "hooli",
  "soylent",
  "cyberdyne",
  "tyrell",
  "wonka",
  "oscorp",
] as const;

export const CARD_W = tokens.layout.canvasCardWidth; // 280
export const CARD_H = tokens.layout.canvasCardHeight; // 196 (unified card: fields + 3-line action lane + ticks)
export const COMPACT_CARD_H = 156; // failed, hold, asks, takeover cards
export const CHIP_W_STANDALONE = tokens.layout.canvasChipWidth; // 200
export const CHIP_W_STAGE = CARD_W; // 280 inside stage frame
export const CHIP_H = tokens.layout.canvasChipHeight; // 40
export const GROUP_CELL_SIZE = tokens.layout.canvasGroupCell; // 24

export const STAGE_PAD = tokens.space["3"]; // 12
export const STAGE_HEADER_H = tokens.layout.canvasToolbar; // 28
export const SUBCOL_GAP = tokens.space["2"]; // 8
export const STAGE_FRAME_W = STAGE_PAD + CARD_W + SUBCOL_GAP + CARD_W + STAGE_PAD; // 592 (2-col)
export const STAGE_FRAME_W_SINGLE = STAGE_PAD + CARD_W + STAGE_PAD; // 304 (1-col < 1440)
export const COL_GAP = tokens.space["12"]; // 48
export const CHILD_GAP = tokens.space["6"]; // 24

export const TIMELINE_DURATION_SEC = 60;
export const UMBRELLA_FAIL_SEC = 30;
export const UMBRELLA_FORK_GATE_SEC = 44;
export const SOYLENT_GATE_SEC = 46;
export const MERGE_HOLD_SEC = 50;
export const MERGE_GATE_SEC = 54;
export const FINAL_CHECK_GATE_SEC = 58;

export function formatTimelineClock(sec: number): string {
  const clamped = Math.max(0, Math.min(TIMELINE_DURATION_SEC, Math.floor(sec)));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatTimeOffset(sec: number): string {
  return `+${sec.toFixed(1).padStart(4, "0")}s`;
}

export function sourceConfidenceFor(source: SensingSource): SensingConfidence {
  switch (source) {
    case "app-api":
      return "exact";
    case "a11y":
      return "structural";
    case "file":
      return "saved-only";
    case "ocr":
    case "pixels":
      return "inferred";
  }
}

/** Plain words for how a value was read. Estimates say so; nothing uses symbols or acronyms. */
export function sourceBadgeText(source: SensingSource): string {
  switch (source) {
    case "app-api":
      return "From app";
    case "a11y":
      return "From screen tree";
    case "file":
      return "From saved file";
    case "ocr":
      return "Text, estimated";
    case "pixels":
      return "Pixels, estimated";
  }
}

/** "d1" becomes "Desktop 1". */
export function desktopLabel(desktopId: string): string {
  const m = /^d(\d+)$/.exec(desktopId);
  return m ? `Desktop ${m[1]}` : desktopId;
}

export function isChipStatus(status: NodeStatus, supersededBy?: string): boolean {
  return (
    status === "verified" || status === "queued" || (status === "failed" && Boolean(supersededBy))
  );
}

export function cardOrChipDimensions(node: {
  status: NodeStatus;
  stageGroup?: string;
  supersededBy?: string;
}): {
  w: number;
  h: number;
} {
  if (isChipStatus(node.status, node.supersededBy)) {
    return {
      w: node.stageGroup ? CHIP_W_STAGE : CHIP_W_STANDALONE,
      h: CHIP_H,
    };
  }
  if (
    node.status === "failed" ||
    node.status === "hold" ||
    node.status === "asks" ||
    node.status === "takeover"
  ) {
    return { w: CARD_W, h: COMPACT_CARD_H };
  }
  return { w: CARD_W, h: CARD_H };
}

function buildCalcTree(supplier: string, sheetVal: string, avgVal: string): ElementTreeNode[] {
  return [
    {
      id: `${supplier}-wb`,
      role: "workbook",
      name: `${supplier}.xlsx`,
      children: [
        {
          id: `${supplier}-sheet`,
          role: "worksheet",
          name: "Q3_Prices",
          children: [
            {
              id: `${supplier}-a3`,
              role: "cell",
              name: "A3 Item #",
              value: "Item-1042",
              bounds: "36,112 120,28",
              pinned: true,
            },
            {
              id: `${supplier}-b3`,
              role: "cell",
              name: "B3 Category",
              value: "Fasteners",
              bounds: "156,112 120,28",
            },
            {
              id: `${supplier}-c9`,
              role: "cell",
              name: "C9 UnitPrice",
              value: sheetVal,
              bounds: "276,224 120,28",
              pinned: true,
            },
            {
              id: `${supplier}-d9`,
              role: "cell",
              name: "D9 AvgPrice",
              value: avgVal,
              bounds: "396,224 120,28",
              pinned: true,
            },
            {
              id: `${supplier}-e2`,
              role: "cell",
              name: "E2 OverList",
              value: "false",
              bounds: "516,84 120,28",
            },
            {
              id: `${supplier}-save`,
              role: "button",
              name: "Save",
              value: "enabled",
              bounds: "16,8 56,24",
            },
          ],
        },
      ],
    },
  ];
}

function makePinnedFields(
  skuCount: number,
  unitPrice: string,
  avgPrice: string,
  overList: string,
  source: SensingSource,
): PinnedField[] {
  return [
    { id: "skuCount", label: "SKU count", value: String(skuCount), source, editable: true },
    { id: "C9", label: "Cell C9", value: unitPrice, source, editable: true },
    { id: "avgPrice", label: "Average price", value: avgPrice, source, editable: true },
    { id: "overList", label: "Over list", value: overList, source, editable: true },
  ];
}

function filterActionsByTime(
  templates: ReadonlyArray<SemanticAction & { atSec: number }>,
  t: number,
): SemanticAction[] {
  return templates.filter((a) => a.atSec <= t);
}

function applyPinOverrides(tree: ElementTreeNode[], pinnedIds: string[]): ElementTreeNode[] {
  const set = new Set(pinnedIds);
  return tree.map((node) => ({
    ...node,
    pinned: set.has(node.id) ? true : node.pinned,
    children: node.children ? applyPinOverrides(node.children, pinnedIds) : undefined,
  }));
}

export interface CausalPoint {
  at?: number;
  seq?: number;
}

/**
 * Returns true when a gate event `(gateAt, gateSeq)` occurred strictly after `prior`.
 * Below the timeline ceiling, strictly greater timestamp is required; at the clamped
 * ceiling (`TIMELINE_DURATION_SEC`), a strictly greater monotonic event sequence proves
 * a distinct later playback event without conflating same-tick or stale ceiling events.
 */
export function isStrictlyAfterCausalPoint(
  gateAt: number,
  gateSeq: number | undefined,
  prior: CausalPoint,
): boolean {
  if (prior.at === undefined) return true;
  if (gateAt > prior.at) return true;
  if (
    gateAt === prior.at &&
    gateAt === TIMELINE_DURATION_SEC &&
    gateSeq !== undefined &&
    prior.seq !== undefined &&
    gateSeq > prior.seq
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true strictly when an explicit gate event timestamp exists at or before `t`
 * AND strictly after every triggering causal point (prior gate or operator intervention).
 */
/** Every upstream node is Verified, or failed and already replaced by a Verified retry. */
function upstreamSettled(nodes: readonly CanvasNode[]): boolean {
  return nodes.every((n) => (n.status === "verified" || isRetired(n)) && !hasOpenAsk(n));
}

/** Strips a Verified projection the gate rules do not support. Never adds a verdict. */
function withoutVerdict(node: CanvasNode): CanvasNode {
  return {
    ...node,
    status: "running",
    verdictLabel: undefined,
    checkpoints: node.checkpoints.map((cp, i, all) =>
      i === all.length - 1 && cp.status === "verified" ? { ...cp, status: "pending" } : cp,
    ),
  };
}

function hasGateEventAtOrBefore(
  gateAt: number | undefined,
  t: number,
  gateSeq: number | undefined,
  ...afterPoints: CausalPoint[]
): boolean {
  if (gateAt === undefined || !Number.isFinite(gateAt) || t < gateAt) return false;
  for (const prior of afterPoints) {
    if (!isStrictlyAfterCausalPoint(gateAt, gateSeq, prior)) return false;
  }
  return true;
}

/**
 * Applies operator overrides strictly WITHOUT manufacturing or preserving Verified verdicts.
 * Approve/Reject/I'll do it/Hand back/Answer/Retry/Take over record operator decisions
 * separately; only an explicit gate event strictly after the operator action may verify a node.
 */
function applyNodeOverride(
  node: CanvasNode,
  ov?: NodeOverride,
  t?: number,
  nodeGateAt?: number,
  nodeGateSeq?: number,
): CanvasNode {
  if (!ov) return node;
  const next: CanvasNode = { ...node };
  if (ov.pinnedFields) next.pinnedFields = ov.pinnedFields;
  if (ov.extraActions?.length) next.actions = [...next.actions, ...ov.extraActions];
  if (ov.pinnedElementIds?.length) {
    next.elementTree = applyPinOverrides(next.elementTree, ov.pinnedElementIds);
  }
  if (ov.paused !== undefined) next.paused = ov.paused;

  const hasGateAfter = (...afterPoints: CausalPoint[]): boolean =>
    t !== undefined && hasGateEventAtOrBefore(nodeGateAt, t, nodeGateSeq, ...afterPoints);

  if (ov.askAnswered) {
    next.asksResolved = true;
    if (next.status === "asks") {
      next.status = "running";
    } else if (
      next.status === "verified" &&
      !hasGateAfter({ at: ov.askAnsweredAt, seq: ov.askAnsweredSeq })
    ) {
      next.status = "running";
      next.verdictLabel = undefined;
    }
  }

  if (
    ov.retriedFromCp1 &&
    next.status === "verified" &&
    !hasGateAfter({ at: ov.retriedAt, seq: ov.retriedSeq })
  ) {
    next.status = "running";
    next.verdictLabel = undefined;
  }

  if (ov.holdResolution && next.hold) {
    next.hold = { ...next.hold, resolution: ov.holdResolution };
    if (ov.holdResolution === "approved") {
      if (
        next.status === "hold" ||
        (next.status === "verified" &&
          !hasGateAfter({ at: ov.holdResolvedAt, seq: ov.holdResolvedSeq }))
      ) {
        next.status = "running";
        next.verdictLabel = undefined;
      }
    } else if (ov.holdResolution === "fixed-it") {
      if (next.status === "hold" || next.status === "verified") {
        next.status = "takeover";
        next.verdictLabel = undefined;
        next.takeover = {
          active: true,
          handoffId: next.hold.id,
          keys: ov.takeoverKeys ?? 0,
          clicks: ov.takeoverClicks ?? 0,
        };
      }
    } else if (ov.holdResolution === "rejected") {
      next.paused = true;
      if (next.status === "verified") {
        next.status = "hold";
        next.verdictLabel = undefined;
      }
    }
  } else if (
    ov.holdResolution &&
    next.status === "verified" &&
    !hasGateAfter({ at: ov.holdResolvedAt, seq: ov.holdResolvedSeq })
  ) {
    next.status =
      ov.holdResolution === "fixed-it"
        ? "takeover"
        : ov.holdResolution === "rejected"
          ? "hold"
          : "running";
    next.verdictLabel = undefined;
    if (ov.holdResolution === "rejected") next.paused = true;
  }

  if (ov.takeoverActive !== undefined) {
    const existing = next.takeover ?? {
      active: ov.takeoverActive,
      handoffId: "ho-op",
      keys: 0,
      clicks: 0,
    };
    if (ov.takeoverActive) {
      next.status = "takeover";
      if (next.verdictLabel === "Verified") next.verdictLabel = undefined;
      next.takeover = {
        ...existing,
        active: true,
        keys: ov.takeoverKeys ?? existing.keys,
        clicks: ov.takeoverClicks ?? existing.clicks,
      };
    } else if (ov.takeoverResolvedAs === "fixed-it") {
      next.takeover = {
        ...existing,
        active: false,
        keys: ov.takeoverKeys ?? existing.keys,
        clicks: ov.takeoverClicks ?? existing.clicks,
        resolvedAs: "fixed-it",
      };
      if (
        next.status === "takeover" ||
        (next.status === "hold" && ov.holdResolution !== "rejected") ||
        (next.status === "verified" &&
          !hasGateAfter(
            { at: ov.takeoverStartedAt, seq: ov.takeoverStartedSeq },
            { at: ov.takeoverHandedBackAt, seq: ov.takeoverHandedBackSeq },
          ))
      ) {
        next.status = "running";
        if (next.verdictLabel === "Verified") next.verdictLabel = undefined;
      }
    }
  }

  if (next.status !== "verified" && next.verdictLabel === "Verified") {
    next.verdictLabel = undefined;
  }
  return next;
}

interface SupplierSchedule {
  name: (typeof W1_SUPPLIERS)[number];
  desktopId: string;
  initialSource: SensingSource;
  fallbackSource?: SensingSource;
  fallbackAt?: number;
  startAt: number;
  endAt: number;
  skuCount: number;
  unitPrice: string;
  avgPrice: string;
  overList: string;
}

const SUPPLIER_SCHEDULE: readonly SupplierSchedule[] = [
  {
    name: "acme",
    desktopId: "d1",
    initialSource: "app-api",
    startAt: 4,
    endAt: 16,
    skuCount: 48,
    unitPrice: "2.75",
    avgPrice: "3.12",
    overList: "false",
  },
  {
    name: "globex",
    desktopId: "d2",
    initialSource: "app-api",
    startAt: 4,
    endAt: 18,
    skuCount: 64,
    unitPrice: "4.10",
    avgPrice: "4.05",
    overList: "false",
  },
  {
    name: "initech",
    desktopId: "d3",
    initialSource: "a11y",
    startAt: 4,
    endAt: 41,
    skuCount: 31,
    unitPrice: "6.40",
    avgPrice: "6.95",
    overList: "true",
  },
  {
    name: "umbrella",
    desktopId: "d1",
    initialSource: "a11y",
    fallbackSource: "ocr",
    fallbackAt: 20,
    startAt: 4,
    endAt: 30,
    skuCount: 52,
    unitPrice: "8.25",
    avgPrice: "7.80",
    overList: "true",
  },
  {
    name: "wayne",
    desktopId: "d2",
    initialSource: "app-api",
    startAt: 4,
    endAt: 20,
    skuCount: 90,
    unitPrice: "12.50",
    avgPrice: "11.90",
    overList: "false",
  },
  {
    name: "stark",
    desktopId: "d3",
    initialSource: "app-api",
    startAt: 4,
    endAt: 22,
    skuCount: 74,
    unitPrice: "15.00",
    avgPrice: "14.20",
    overList: "false",
  },
  {
    name: "hooli",
    desktopId: "d1",
    initialSource: "a11y",
    startAt: 21,
    endAt: 28,
    skuCount: 29,
    unitPrice: "3.40",
    avgPrice: "3.35",
    overList: "false",
  },
  {
    name: "soylent",
    desktopId: "d2",
    initialSource: "a11y",
    fallbackSource: "pixels",
    fallbackAt: 26,
    startAt: 21,
    endAt: 46,
    skuCount: 41,
    unitPrice: "5.80",
    avgPrice: "5.40",
    overList: "true",
  },
  {
    name: "cyberdyne",
    desktopId: "d3",
    initialSource: "app-api",
    startAt: 22,
    endAt: 30,
    skuCount: 83,
    unitPrice: "9.15",
    avgPrice: "8.90",
    overList: "false",
  },
  {
    name: "tyrell",
    desktopId: "d1",
    initialSource: "app-api",
    startAt: 31,
    endAt: 39,
    skuCount: 37,
    unitPrice: "7.30",
    avgPrice: "7.10",
    overList: "false",
  },
  {
    name: "wonka",
    desktopId: "d2",
    initialSource: "file",
    startAt: 34,
    endAt: 41,
    skuCount: 55,
    unitPrice: "2.95",
    avgPrice: "2.85",
    overList: "false",
  },
  {
    name: "oscorp",
    desktopId: "d3",
    initialSource: "app-api",
    startAt: 38,
    endAt: 45,
    skuCount: 61,
    unitPrice: "11.20",
    avgPrice: "10.75",
    overList: "false",
  },
];

function attentionRank(node: { status: NodeStatus; supersededBy?: string }): number {
  if (node.status === "failed" && node.supersededBy) return 3;
  switch (node.status) {
    case "hold":
    case "asks":
    case "failed":
    case "takeover":
      return 0;
    case "running":
    case "vision-fallback":
      return 1;
    case "queued":
      return 2;
    case "verified":
      return 3;
  }
}

export interface BuildSnapshotOptions {
  forkParam?: boolean;
  forkGateVerifiedAt?: number;
  forkGateVerifiedSeq?: number;
  soylentGateVerifiedAt?: number;
  soylentGateVerifiedSeq?: number;
  mergeGateVerifiedAt?: number;
  mergeGateVerifiedSeq?: number;
  finalCheckGateVerifiedAt?: number;
  finalCheckGateVerifiedSeq?: number;
  nodeGateVerifiedAt?: Readonly<Record<string, number>>;
  nodeGateVerifiedSeq?: Readonly<Record<string, number>>;
  worstCase?: boolean;
  stageCols?: 1 | 2;
  groupPositions?: Record<string, { x: number; y: number; pinned?: boolean }>;
}

function buildSupplierActions(
  spec: SupplierSchedule,
  activeSource: SensingSource,
  t: number,
  extra: Array<SemanticAction & { atSec: number }> = [],
): SemanticAction[] {
  const s = spec.startAt;
  const templates: Array<SemanticAction & { atSec: number }> = [
    {
      id: `${spec.name}-a1`,
      atSec: s,
      timeOffset: formatTimeOffset(s),
      label: `open ${spec.name}.xlsx`,
      policy: "allow",
      source: spec.initialSource,
    },
    {
      id: `${spec.name}-a2`,
      atSec: s + 3,
      timeOffset: formatTimeOffset(s + 3),
      label: "read cells A3 to E12",
      policy: "allow",
      source: activeSource,
    },
    {
      id: `${spec.name}-a3`,
      atSec: s + 6,
      timeOffset: formatTimeOffset(s + 6),
      label: `set cell C9 to ${spec.unitPrice}`,
      policy: "allow",
      source: activeSource,
    },
    {
      id: `${spec.name}-a4`,
      atSec: s + 9,
      timeOffset: formatTimeOffset(s + 9),
      label: "save workbook",
      policy: "allow",
      source: activeSource,
    },
    ...extra,
  ];
  return filterActionsByTime(templates, t);
}

export function buildW1Snapshot(
  rawT: number,
  overrides: Record<string, NodeOverride> = {},
  savedPositions: Record<string, { x: number; y: number; pinned?: boolean }> = {},
  movableLayout = false,
  expandedGroups: Record<string, boolean> = {},
  options: BuildSnapshotOptions = {},
): CanvasSnapshot {
  const clampedRawT = Math.max(0, Math.min(TIMELINE_DURATION_SEC, rawT));
  const forkParam = Boolean(options.forkParam);
  const worstCase = Boolean(options.worstCase);
  const stageCols: 1 | 2 = options.stageCols === 1 ? 1 : 2;
  const groupPositions = options.groupPositions ?? {};

  const umbrellaOv = overrides["extract-umbrella"];
  const umbrellaForked = Boolean(forkParam || umbrellaOv?.forkedFromCp1);
  const umbrellaRetried = Boolean(umbrellaOv?.retriedFromCp1);
  const umbrellaTakeover = Boolean(umbrellaOv?.takeoverActive || umbrellaOv?.takeoverResolvedAs);
  const umbrellaResolved = umbrellaForked || umbrellaRetried || umbrellaTakeover;

  // A t past 0:30 without fork=1 (or user action) shows the paused failure state at 0:30.
  const t = !umbrellaResolved && clampedRawT > UMBRELLA_FAIL_SEC ? UMBRELLA_FAIL_SEC : clampedRawT;
  const pausedForFailure = !umbrellaResolved && clampedRawT >= UMBRELLA_FAIL_SEC;

  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];

  // Layer 0: inventory (runs 0..4, verified at 4)
  const invDone = t >= 4;
  const invActions = filterActionsByTime(
    [
      {
        id: "inv-1",
        atSec: 0,
        timeOffset: formatTimeOffset(0),
        label: "scan ~/inbox/q3",
        policy: "allow",
        source: "file",
      },
      {
        id: "inv-2",
        atSec: 1.5,
        timeOffset: formatTimeOffset(1.5),
        label: "list 12 spreadsheets",
        policy: "allow",
        source: "file",
      },
      {
        id: "inv-3",
        atSec: 3,
        timeOffset: formatTimeOffset(3),
        label: "plan 12 extracts",
        policy: "allow",
        source: "file",
      },
    ],
    t,
  );

  const inventoryNode = applyNodeOverride(
    {
      id: "inventory",
      name: "inventory",
      layer: 0,
      row: 0,
      desktopId: "d1",
      appName: "Files",
      appPath: "~/inbox/",
      appTarget: "q3",
      source: "file",
      sourceConfidence: "saved-only",
      hasSensed: true,
      status: invDone ? "verified" : "running",
      verdictLabel: invDone ? "Verified" : undefined,
      pinnedFields: [
        { id: "dir", label: "Folder", value: "~/inbox/q3", source: "file" },
        { id: "files", label: "files", value: "12", source: "file" },
        { id: "grant", label: "grant", value: "read-only", source: "file" },
      ],
      actions: invActions,
      checkpoints: [
        {
          id: "cp1",
          label: "Checkpoint 1",
          status: invDone ? "verified" : "running",
          timeOffset: formatTimeOffset(3.8),
          atSec: 3.8,
        },
      ],
      elementTree: [
        {
          id: "inv-root",
          role: "directory",
          name: "~/inbox/q3",
          value: "12 files",
          pinned: true,
        },
      ],
      x: 0,
      y: 0,
    },
    overrides.inventory,
    t,
    options.nodeGateVerifiedAt?.inventory,
    options.nodeGateVerifiedSeq?.inventory,
  );

  // Layer 1: 12 suppliers inside stage frame + automatic globex·2 + user-triggered umbrella·f1
  const stageParents: CanvasNode[] = [];
  const childByParent = new Map<string, CanvasNode>();

  for (let i = 0; i < SUPPLIER_SCHEDULE.length; i++) {
    const spec = SUPPLIER_SCHEDULE[i]!;
    const id = `extract-${spec.name}`;
    const hasStarted = t >= spec.startAt;
    const activeSource: SensingSource =
      spec.fallbackSource && spec.fallbackAt !== undefined && t >= spec.fallbackAt
        ? spec.fallbackSource
        : spec.initialSource;

    let status: NodeStatus = "queued";
    let verdictLabel: CanvasNode["verdictLabel"];
    let causeLine: string | undefined;
    let errorCode: string | undefined;
    let asksReason: string | undefined;
    let needsYouReason: string | undefined;
    let takeover: CanvasNode["takeover"];
    let checkpoints: CheckpointBead[] = [
      {
        id: "cp1",
        label: "Checkpoint 1",
        status: "pending",
        timeOffset: "—",
        atSec: spec.startAt + 5,
      },
      { id: "cp2", label: "Checkpoint 2", status: "pending", timeOffset: "—", atSec: spec.endAt },
    ];

    if (hasStarted) {
      if (spec.name === "globex") {
        if (t >= 18) {
          status = "failed";
          verdictLabel = "Failed";
          causeLine = "The worksheet was locked during checkpoint 1";
          errorCode = "STALE_CELL_REF";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "failed",
              timeOffset: formatTimeOffset(18),
              atSec: 18,
              cause: causeLine,
            },
            { id: "cp2", label: "Checkpoint 2", status: "pending", timeOffset: "—", atSec: 26 },
          ];
        } else {
          status = "running";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "running",
              timeOffset: formatTimeOffset(12),
              atSec: 12,
            },
            { id: "cp2", label: "Checkpoint 2", status: "pending", timeOffset: "—", atSec: 18 },
          ];
        }
      } else if (spec.name === "initech") {
        if (t >= 41) {
          status = "verified";
          verdictLabel = "Verified";
          takeover = {
            active: false,
            handoffId: "ho-3",
            keys: 4,
            clicks: 2,
            resolvedAs: "fixed-it",
          };
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "verified",
              timeOffset: formatTimeOffset(14),
              atSec: 14,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: "verified",
              timeOffset: formatTimeOffset(41),
              atSec: 41,
            },
          ];
        } else if (t >= 40) {
          status = "running";
          takeover = {
            active: false,
            handoffId: "ho-3",
            keys: 4,
            clicks: 2,
            resolvedAs: "fixed-it",
          };
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "verified",
              timeOffset: formatTimeOffset(14),
              atSec: 14,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: "running",
              timeOffset: formatTimeOffset(40),
              atSec: 40,
            },
          ];
        } else if (t >= 24) {
          status = "takeover";
          takeover = { active: true, handoffId: "ho-3", keys: 4, clicks: 2 };
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "verified",
              timeOffset: formatTimeOffset(14),
              atSec: 14,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: "running",
              timeOffset: formatTimeOffset(24),
              atSec: 24,
            },
          ];
        } else {
          status = "running";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: t >= 14 ? "verified" : "running",
              timeOffset: formatTimeOffset(14),
              atSec: 14,
            },
            { id: "cp2", label: "Checkpoint 2", status: "pending", timeOffset: "—", atSec: 40 },
          ];
        }
      } else if (spec.name === "umbrella") {
        if (t >= UMBRELLA_FAIL_SEC) {
          status = "failed";
          verdictLabel = "Failed";
          causeLine = "Mapped “Category” instead of “Item #”";
          errorCode = "TARGET_MISMATCH";
          needsYouReason = "failed at checkpoint 2";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "verified",
              timeOffset: formatTimeOffset(15),
              atSec: 15,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: "failed",
              timeOffset: formatTimeOffset(UMBRELLA_FAIL_SEC),
              atSec: UMBRELLA_FAIL_SEC,
              cause: causeLine,
            },
          ];
        } else if (t >= 20) {
          status = "vision-fallback";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "verified",
              timeOffset: formatTimeOffset(15),
              atSec: 15,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: "running",
              timeOffset: formatTimeOffset(25),
              atSec: 25,
            },
          ];
        } else {
          status = "running";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: t >= 15 ? "verified" : "running",
              timeOffset: formatTimeOffset(15),
              atSec: 15,
            },
            { id: "cp2", label: "Checkpoint 2", status: "pending", timeOffset: "—", atSec: 30 },
          ];
        }
      } else if (spec.name === "soylent") {
        const soylentOv = overrides[id];
        const answered = Boolean(soylentOv?.askAnswered);
        const soylentGateAt = options.soylentGateVerifiedAt ?? options.nodeGateVerifiedAt?.[id];
        const soylentGateSeq =
          options.soylentGateVerifiedAt !== undefined
            ? options.soylentGateVerifiedSeq
            : options.nodeGateVerifiedSeq?.[id];
        const soylentGateVerified =
          answered &&
          hasGateEventAtOrBefore(
            soylentGateAt,
            t,
            soylentGateSeq,
            { at: soylentOv?.askAnsweredAt, seq: soylentOv?.askAnsweredSeq },
            { at: soylentOv?.takeoverStartedAt, seq: soylentOv?.takeoverStartedSeq },
            { at: soylentOv?.takeoverHandedBackAt, seq: soylentOv?.takeoverHandedBackSeq },
            { at: soylentOv?.retriedAt, seq: soylentOv?.retriedSeq },
          );
        if (soylentGateVerified) {
          status = "verified";
          verdictLabel = "Verified";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "verified",
              timeOffset: formatTimeOffset(29),
              atSec: 29,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: "verified",
              timeOffset: formatTimeOffset(soylentGateAt!),
              atSec: soylentGateAt!,
            },
          ];
        } else if (t >= 35) {
          status = answered ? "running" : "asks";
          asksReason = "Merged cells in row 2. Use row 2 or row 3 as header?";
          needsYouReason = "asks about merged cells in row 2";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "verified",
              timeOffset: formatTimeOffset(29),
              atSec: 29,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: "running",
              timeOffset: formatTimeOffset(35),
              atSec: 35,
            },
          ];
        } else if (t >= 26) {
          status = "vision-fallback";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: t >= 29 ? "verified" : "running",
              timeOffset: formatTimeOffset(29),
              atSec: 29,
            },
            { id: "cp2", label: "Checkpoint 2", status: "pending", timeOffset: "—", atSec: 46 },
          ];
        } else {
          status = "running";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "running",
              timeOffset: formatTimeOffset(25),
              atSec: 25,
            },
            { id: "cp2", label: "Checkpoint 2", status: "pending", timeOffset: "—", atSec: 46 },
          ];
        }
      } else {
        if (t >= spec.endAt) {
          status = "verified";
          verdictLabel = "Verified";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "verified",
              timeOffset: formatTimeOffset(spec.startAt + 5),
              atSec: spec.startAt + 5,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: "verified",
              timeOffset: formatTimeOffset(spec.endAt),
              atSec: spec.endAt,
            },
          ];
        } else {
          const cp1Done = t >= spec.startAt + 5;
          status = "running";
          checkpoints = [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: cp1Done ? "verified" : "running",
              timeOffset: formatTimeOffset(spec.startAt + 5),
              atSec: spec.startAt + 5,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: cp1Done ? "running" : "pending",
              timeOffset: formatTimeOffset(spec.endAt),
              atSec: spec.endAt,
            },
          ];
        }
      }
    }

    const extraActions: Array<SemanticAction & { atSec: number }> = [];
    if (spec.name === "umbrella") {
      extraActions.push(
        {
          id: "umbrella-deny",
          atSec: 14.5,
          timeOffset: formatTimeOffset(14.5),
          label: "open old-prices.xlsx",
          policy: "deny",
          source: "file",
        },
        {
          id: "umbrella-a5",
          atSec: 29.8,
          timeOffset: formatTimeOffset(29.8),
          label: "map column B (Category)",
          policy: "allow",
          source: "ocr",
        },
      );
    } else if (spec.name === "initech") {
      extraActions.push({
        id: "initech-deny",
        atSec: 16.0,
        timeOffset: formatTimeOffset(16.0),
        label: "open old-prices.xlsx",
        policy: "deny",
        source: "file",
      });
    }

    const actions = hasStarted ? buildSupplierActions(spec, activeSource, t, extraActions) : [];
    const pinnedFields = hasStarted
      ? makePinnedFields(spec.skuCount, spec.unitPrice, spec.avgPrice, spec.overList, activeSource)
      : [];

    const node: CanvasNode = {
      id,
      name: `extract ${spec.name}`,
      stageGroup: "extract",
      layer: 1,
      row: i,
      desktopId: spec.desktopId,
      appName: "Calc",
      appPath: "~/inbox/q3/",
      appTarget: `${spec.name}.xlsx`,
      source: activeSource,
      sourceConfidence: sourceConfidenceFor(activeSource),
      hasSensed: hasStarted,
      status,
      verdictLabel,
      causeLine,
      errorCode,
      queuedReason: hasStarted ? undefined : "waits for inventory",
      asksReason,
      asksResolved: spec.name === "soylent" && overrides[id]?.askAnswered ? true : undefined,
      needsYouReason,
      takeover,
      pinnedFields,
      actions,
      checkpoints,
      elementTree: buildCalcTree(spec.name, spec.unitPrice, spec.avgPrice),
      pixelTarget:
        spec.name === "umbrella"
          ? {
              targetBox: { x: 156, y: 112, w: 120, h: 28 },
              expectedBox: { x: 36, y: 112, w: 120, h: 28 },
              resolvedElement: "B3 'Category'",
              expectedElement: "A3 'Item #'",
              confidence: 0.61,
              cause: "Mapped “Category” instead of “Item #”",
              caption:
                "Read cell B3 (Category) with text recognition, 61% sure. Expected cell A3 (Item #).",
            }
          : undefined,
      cursor:
        status === "running" || status === "vision-fallback"
          ? {
              x: 0.62,
              y: 0.48,
              actionLabel: `set cell C9 to ${spec.unitPrice}`,
              waypoints: [
                { x: 0.25, y: 0.35, label: "focus sheet Q3_Prices" },
                { x: 0.62, y: 0.48, label: `set cell C9 to ${spec.unitPrice}` },
                { x: 0.78, y: 0.48, label: `read D9 (${spec.avgPrice})` },
                { x: 0.14, y: 0.18, label: "keyPress ctrl+s" },
              ],
            }
          : undefined,
      x: 0,
      y: 0,
    };

    stageParents.push(node);

    // Automatic agent retry for globex at t >= 19
    if (spec.name === "globex" && (t >= 19 || overrides[id]?.retriedFromCp1)) {
      const retryId = "extract-globex-2";
      const globexOv = overrides[id];
      const retryOv = overrides[retryId];
      const retryGateAt = options.nodeGateVerifiedAt?.[retryId];
      const retryGateSeq = options.nodeGateVerifiedSeq?.[retryId];
      const retryDone = globexOv?.retriedFromCp1
        ? hasGateEventAtOrBefore(
            retryGateAt,
            t,
            retryGateSeq,
            { at: globexOv.retriedAt, seq: globexOv.retriedSeq },
            { at: retryOv?.takeoverStartedAt, seq: retryOv?.takeoverStartedSeq },
            { at: retryOv?.takeoverHandedBackAt, seq: retryOv?.takeoverHandedBackSeq },
            { at: retryOv?.retriedAt, seq: retryOv?.retriedSeq },
          )
        : t >= 28;
      const retryNode = applyNodeOverride(
        {
          id: retryId,
          name: "globex·2",
          stageGroup: "extract",
          layer: 1,
          row: i + 0.5,
          desktopId: "d2",
          appName: "Calc",
          appPath: "~/inbox/q3/",
          appTarget: "globex.xlsx",
          source: "app-api",
          sourceConfidence: "exact",
          hasSensed: true,
          status: retryDone ? "verified" : "running",
          verdictLabel: retryDone ? "Verified" : undefined,
          pinnedFields: makePinnedFields(64, "4.10", "4.05", "false", "app-api"),
          actions: filterActionsByTime(
            [
              {
                id: "globex2-a1",
                atSec: 19,
                timeOffset: formatTimeOffset(19),
                label: "restore checkpoint 1",
                policy: "allow",
                source: "app-api",
              },
              {
                id: "globex2-a2",
                atSec: 23,
                timeOffset: formatTimeOffset(23),
                label: "set cell C9 to 4.10",
                policy: "allow",
                source: "app-api",
              },
              {
                id: "globex2-a3",
                atSec: 27,
                timeOffset: formatTimeOffset(27),
                label: "save workbook",
                policy: "allow",
                source: "app-api",
              },
            ],
            t,
          ),
          checkpoints: [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "verified",
              timeOffset: formatTimeOffset(21),
              atSec: 21,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: retryDone ? "verified" : "running",
              timeOffset: formatTimeOffset(retryGateAt ?? 28),
              atSec: retryGateAt ?? 28,
            },
          ],
          elementTree: buildCalcTree("globex", "4.10", "4.05"),
          cursor: !retryDone
            ? {
                x: 0.54,
                y: 0.52,
                actionLabel: "set cell C9 to 4.10",
                waypoints: [
                  { x: 0.34, y: 0.4, label: "restore checkpoint 1" },
                  { x: 0.54, y: 0.52, label: "set cell C9 to 4.10" },
                  { x: 0.14, y: 0.18, label: "keyPress ctrl+s" },
                ],
              }
            : undefined,
          x: 0,
          y: 0,
        },
        retryOv,
        t,
        retryGateAt,
        retryGateSeq,
      );
      childByParent.set(id, retryNode);
      edges.push({
        id: "e-globex-retry",
        from: id,
        to: retryId,
        kind: "retry",
        label: "retry from checkpoint 1",
      });
    }

    // User-triggered fork only: umbrella·f1 NEVER exists unless fork=1 or user clicks Fork,
    // and NEVER becomes Verified without an explicit fork gate event recorded after the fork.
    if (spec.name === "umbrella" && umbrellaForked && t >= UMBRELLA_FAIL_SEC) {
      const forkId = "extract-umbrella-f1";
      const forkOv = overrides[forkId];
      const forkGateAt = options.forkGateVerifiedAt ?? options.nodeGateVerifiedAt?.[forkId];
      const forkGateSeq =
        options.forkGateVerifiedAt !== undefined
          ? options.forkGateVerifiedSeq
          : options.nodeGateVerifiedSeq?.[forkId];
      const forkDone = hasGateEventAtOrBefore(
        forkGateAt,
        t,
        forkGateSeq,
        { at: umbrellaOv?.forkedAt, seq: umbrellaOv?.forkedSeq },
        { at: forkOv?.takeoverStartedAt, seq: forkOv?.takeoverStartedSeq },
        { at: forkOv?.takeoverHandedBackAt, seq: forkOv?.takeoverHandedBackSeq },
        { at: forkOv?.retriedAt, seq: forkOv?.retriedSeq },
      );
      const noteText = "Map col A Item # instead of col B Category";
      const forkNode = applyNodeOverride(
        {
          id: forkId,
          name: "umbrella·f1",
          stageGroup: "extract",
          layer: 1,
          row: i + 0.5,
          desktopId: "d3",
          appName: "Calc",
          appPath: "~/inbox/q3/",
          appTarget: "umbrella.xlsx",
          source: "app-api",
          sourceConfidence: "exact",
          hasSensed: true,
          status: forkDone ? "verified" : "running",
          verdictLabel: forkDone ? "Verified" : undefined,
          pinnedFields: makePinnedFields(52, "8.25", "7.80", "true", "app-api"),
          actions: filterActionsByTime(
            [
              {
                id: "umbrella-f1-a1",
                atSec: 30,
                timeOffset: formatTimeOffset(30),
                label: "fork from checkpoint 1",
                policy: "allow",
                source: "app-api",
              },
              {
                id: "umbrella-f1-a2",
                atSec: 35,
                timeOffset: formatTimeOffset(35),
                label: "map column A (Item #) to reference",
                policy: "allow",
                source: "app-api",
              },
              {
                id: "umbrella-f1-a3",
                atSec: 40,
                timeOffset: formatTimeOffset(40),
                label: "set cell C9 to 8.25",
                policy: "allow",
                source: "app-api",
              },
              {
                id: "umbrella-f1-a4",
                atSec: 43.5,
                timeOffset: formatTimeOffset(43.5),
                label: "save workbook",
                policy: "allow",
                source: "app-api",
              },
            ],
            t,
          ),
          checkpoints: [
            {
              id: "cp1",
              label: "Checkpoint 1",
              status: "verified",
              timeOffset: formatTimeOffset(32),
              atSec: 32,
            },
            {
              id: "cp2",
              label: "Checkpoint 2",
              status: forkDone ? "verified" : "running",
              timeOffset: formatTimeOffset(forkGateAt ?? UMBRELLA_FORK_GATE_SEC),
              atSec: forkGateAt ?? UMBRELLA_FORK_GATE_SEC,
            },
          ],
          elementTree: buildCalcTree("umbrella", "8.25", "7.80"),
          fork: {
            fromNodeId: id,
            fromCheckpoint: "cp1",
            noteText,
            noteSha256: "4a91e8b3c7049f12801e56f0b81c4a92d1c02d77",
            noteLength: noteText.length,
          },
          cursor: !forkDone
            ? {
                x: 0.42,
                y: 0.46,
                actionLabel: "map column A (Item #)",
                waypoints: [
                  { x: 0.25, y: 0.35, label: "fork from checkpoint 1" },
                  { x: 0.42, y: 0.46, label: "map column A (Item #)" },
                  { x: 0.72, y: 0.56, label: "verify readback" },
                ],
              }
            : undefined,
          x: 0,
          y: 0,
        },
        forkOv,
        t,
        forkGateAt,
        forkGateSeq,
      );
      childByParent.set(id, forkNode);
      edges.push({
        id: "e-umbrella-fork",
        from: id,
        to: forkId,
        kind: "fork",
        label: "fork from checkpoint 1",
      });
      edges.push({
        id: "e-umbrella-f1-winner",
        from: forkId,
        to: "merge",
        kind: "winner",
        label: "chosen result",
      });
    }
  }

  // Layer 2: merge (runs 47..50, then waits for the recorded gate event)
  const mergeOv = overrides.merge;
  const mergeStarted = t >= 47 && umbrellaResolved;
  const mergeResumed =
    !mergeOv?.takeoverActive &&
    mergeOv?.holdResolution !== "rejected" &&
    (mergeOv?.holdResolution === "approved" || mergeOv?.takeoverResolvedAs === "fixed-it");
  const mergeGateAt = options.mergeGateVerifiedAt ?? options.nodeGateVerifiedAt?.merge;
  const mergeGateSeq =
    options.mergeGateVerifiedAt !== undefined
      ? options.mergeGateVerifiedSeq
      : options.nodeGateVerifiedSeq?.merge;
  const mergeGateVerified =
    mergeStarted &&
    mergeResumed &&
    hasGateEventAtOrBefore(
      mergeGateAt,
      t,
      mergeGateSeq,
      { at: mergeOv?.holdResolvedAt, seq: mergeOv?.holdResolvedSeq },
      { at: mergeOv?.takeoverStartedAt, seq: mergeOv?.takeoverStartedSeq },
      { at: mergeOv?.takeoverHandedBackAt, seq: mergeOv?.takeoverHandedBackSeq },
      { at: mergeOv?.retriedAt, seq: mergeOv?.retriedSeq },
    );
  const mergeHoldActive = t >= MERGE_HOLD_SEC && umbrellaResolved && !mergeGateVerified;

  let mergeBaseStatus: NodeStatus = "queued";
  let mergeVerdict: CanvasNode["verdictLabel"];
  if (mergeGateVerified) {
    mergeBaseStatus = "verified";
    mergeVerdict = "Verified";
  } else if (mergeHoldActive) {
    mergeBaseStatus = "hold";
  } else if (mergeStarted) {
    mergeBaseStatus = "running";
  }

  const mergeActions = mergeStarted
    ? filterActionsByTime(
        [
          {
            id: "m-1",
            atSec: 47,
            timeOffset: formatTimeOffset(47),
            label: "collect 12 supplier rows",
            policy: "allow",
            source: "app-api",
          },
          {
            id: "m-2",
            atSec: 48.5,
            timeOffset: formatTimeOffset(48.5),
            label: "compute average price and flags",
            policy: "allow",
            source: "app-api",
          },
          {
            id: "m-3",
            atSec: 50,
            timeOffset: formatTimeOffset(50),
            label: "write q3-summary.xlsx",
            policy: "require-approval",
            irreversibleClass: "overwrite",
            source: "app-api",
          },
        ],
        t,
      )
    : [];

  let mergeNode: CanvasNode = {
    id: "merge",
    name: "merge",
    layer: 2,
    row: 0,
    desktopId: "d1",
    appName: "Calc",
    appPath: "~/outbox/",
    appTarget: "q3-summary.xlsx",
    source: "app-api",
    sourceConfidence: "exact",
    hasSensed: mergeStarted,
    status: mergeBaseStatus,
    verdictLabel: mergeVerdict,
    queuedReason: mergeStarted ? undefined : "waits for extract",
    needsYouReason: "wants to overwrite q3-summary.xlsx",
    hold:
      mergeHoldActive || mergeOv?.holdResolution
        ? {
            id: "ho-4",
            irreversibleClass: "overwrite",
            target: "~/outbox/q3-summary.xlsx",
            reason: "Overwrite ~/outbox/q3-summary.xlsx",
          }
        : undefined,
    pinnedFields: mergeStarted
      ? [
          { id: "target", label: "Target", value: "q3-summary.xlsx", source: "app-api" },
          { id: "rows", label: "Rows", value: "12", source: "app-api", editable: true },
          { id: "overList", label: "Over list", value: "3", source: "app-api", editable: true },
        ]
      : [],
    actions: mergeActions,
    checkpoints: [
      {
        id: "cp1",
        label: "Checkpoint 1",
        status: mergeStarted ? (t >= 49 ? "verified" : "running") : "pending",
        timeOffset: formatTimeOffset(49),
        atSec: 49,
      },
      {
        id: "cp2",
        label: "Checkpoint 2",
        status: mergeGateVerified ? "verified" : "pending",
        timeOffset: formatTimeOffset(mergeGateAt ?? MERGE_GATE_SEC),
        atSec: mergeGateAt ?? MERGE_GATE_SEC,
      },
    ],
    elementTree: buildCalcTree("q3-summary", "12 rows", "6.92"),
    x: 0,
    y: 0,
  };

  // Apply worst-case data boundary baseline fixtures (break-ui §10.5) BEFORE operator overrides
  // so operator actions in worst-case mode obey the exact same gate-integrity invariants.
  if (worstCase) {
    const acme = stageParents.find((n) => n.id === "extract-acme");
    if (acme) {
      acme.name = "Wiśniewska-Kowalczyk Industrial Holdings";
      acme.appPath = "~/inbox/q3/regional/emea/";
      acme.appTarget = "northwind-industries-holdings-price-list-final-v7.xlsx";
      acme.status = "running";
      acme.verdictLabel = undefined;
      acme.hasSensed = true;
      acme.pinnedFields = [
        {
          id: "averageUnitPriceExVat",
          label: "Average unit price (ex VAT)",
          value: "1,284,906.55",
          source: acme.source,
          editable: true,
        },
        { id: "skuCount", label: "SKU count", value: "1,284", source: acme.source, editable: true },
        { id: "C9", label: "Cell C9", value: "1,284,906.55", source: acme.source, editable: true },
        { id: "overList", label: "Over list", value: "true", source: acme.source, editable: true },
      ];
    }
    const globex = stageParents.find((n) => n.id === "extract-globex");
    if (globex) {
      globex.name = "高橋精密工業株式会社";
      globex.status = "running";
      globex.verdictLabel = undefined;
      globex.hasSensed = true;
      globex.pinnedFields = makePinnedFields(64, "4.10", "4.05", "false", "app-api");
    }
    const wayne = stageParents.find((n) => n.id === "extract-wayne");
    if (wayne) {
      wayne.status = "running";
      wayne.verdictLabel = undefined;
      wayne.hasSensed = true;
      wayne.actions = [];
      wayne.pinnedFields = makePinnedFields(90, "12.50", "11.90", "false", "app-api");
    }
    const stark = stageParents.find((n) => n.id === "extract-stark");
    if (stark) {
      stark.status = "running";
      stark.verdictLabel = undefined;
      stark.hasSensed = true;
      stark.actions = [
        {
          id: "stark-long-80",
          atSec: 12,
          timeOffset: "+12.0s",
          label: "set cell C9 to 1,284,906.55 in northwind-industries-holdings-price-list-final-v7",
          policy: "allow",
          source: "app-api",
        },
      ];
      stark.pinnedFields = makePinnedFields(74, "15.00", "14.20", "false", "app-api");
    }
    const umbrella = stageParents.find((n) => n.id === "extract-umbrella");
    if (umbrella) {
      umbrella.status = "failed";
      umbrella.verdictLabel = "Failed";
      umbrella.supersededBy = undefined;
      umbrella.hasSensed = true;
      umbrella.causeLine =
        "Mapped column B (“Category”) instead of column A (“Item #”) on sheet Q3_Prices";
      umbrella.errorCode = "TARGET_MISMATCH";
      umbrella.needsYouReason = "failed at checkpoint 2";
    }
    // Keep non-stress suppliers as verified chips so all 5 worst-case cards fit at zoom 1.0,
    // while still populating 14 needs-you items in the strip when t >= 30.
    for (const n of stageParents) {
      if (
        n.id !== "extract-acme" &&
        n.id !== "extract-globex" &&
        n.id !== "extract-wayne" &&
        n.id !== "extract-stark" &&
        n.id !== "extract-umbrella"
      ) {
        n.status = "verified";
        n.verdictLabel = "Verified";
        n.takeover = undefined;
        n.needsYouReason = "asks about merged cells in row 2";
      }
    }
    if (t >= 30 && !mergeGateVerified) {
      mergeNode.status = "hold";
      mergeNode.verdictLabel = undefined;
      mergeNode.hasSensed = true;
      mergeNode.hold = {
        id: "ho-worst",
        irreversibleClass: "overwrite",
        target: "~/outbox/q3-summary.xlsx",
        reason: "Overwrite ~/outbox/q3-summary.xlsx",
      };
      mergeNode.needsYouReason = "wants to overwrite q3-summary.xlsx";
    }
  }

  // Apply operator overrides after baseline/worst-case construction so no operator action
  // can set or keep Verified without an explicit subsequent gate event.
  for (let i = 0; i < stageParents.length; i++) {
    const parent = stageParents[i]!;
    const gateAt =
      parent.id === "extract-soylent"
        ? (options.soylentGateVerifiedAt ?? options.nodeGateVerifiedAt?.[parent.id])
        : options.nodeGateVerifiedAt?.[parent.id];
    const gateSeq =
      parent.id === "extract-soylent" && options.soylentGateVerifiedAt !== undefined
        ? options.soylentGateVerifiedSeq
        : options.nodeGateVerifiedSeq?.[parent.id];
    const resolvedParent = applyNodeOverride(parent, overrides[parent.id], t, gateAt, gateSeq);
    const child = childByParent.get(resolvedParent.id);
    if (child && child.status === "verified" && resolvedParent.status === "failed") {
      resolvedParent.supersededBy = child.name;
    } else if (child && child.status !== "failed" && resolvedParent.status === "failed") {
      // A retry or fork is already running: offer no second Retry, Fork or Take over.
      resolvedParent.replacementRunning = child.name;
    }
    stageParents[i] = resolvedParent;
  }

  mergeNode = applyNodeOverride(mergeNode, mergeOv, t, mergeGateAt, mergeGateSeq);

  // Merge waits on EVERY upstream node, not only the umbrella retry (spec §4.4 "No override,
  // ever"; §4.5). It stays non-Verified while any upstream node is open or still asks, and its
  // gate must be recorded strictly after every upstream gate event. An Approve on the merge hold
  // only lets merge resume; it can never stand in for another node's answer.
  const upstreamNodes = [inventoryNode, ...stageParents, ...childByParent.values()];
  const upstreamGatePoints: CausalPoint[] = [
    { at: options.forkGateVerifiedAt, seq: options.forkGateVerifiedSeq },
    { at: options.soylentGateVerifiedAt, seq: options.soylentGateVerifiedSeq },
    ...upstreamNodes.map((n) => ({
      at: options.nodeGateVerifiedAt?.[n.id],
      seq: options.nodeGateVerifiedSeq?.[n.id],
    })),
  ];
  if (
    mergeNode.status === "verified" &&
    (!upstreamSettled(upstreamNodes) ||
      mergeGateAt === undefined ||
      !upstreamGatePoints.every((p) => isStrictlyAfterCausalPoint(mergeGateAt, mergeGateSeq, p)))
  ) {
    mergeNode = withoutVerdict(mergeNode);
  }

  // Approved but blocked by an open question upstream: merge says what it waits for instead of
  // reading "Running" (round 2, UX concern 3). It is waiting, so it shows as Queued with a reason.
  const askingUpstream = upstreamNodes.filter(hasOpenAsk);
  if (mergeResumed && mergeNode.status === "running" && askingUpstream.length > 0) {
    mergeNode = {
      ...mergeNode,
      status: "queued",
      queuedReason: `waits for ${askingUpstream.map((n) => n.name).join(", ")} to be answered`,
    };
  }

  // Layer 3: final check (starts once merge is verified; verifies ONLY from its own gate event
  // recorded strictly after mergeGate and any operator intervention on final-check).
  const finalOv = overrides["final-check"];
  const finalStarted = t >= MERGE_GATE_SEC && mergeNode.status === "verified";
  const finalGateAt =
    options.finalCheckGateVerifiedAt ?? options.nodeGateVerifiedAt?.["final-check"];
  const finalGateSeq =
    options.finalCheckGateVerifiedAt !== undefined
      ? options.finalCheckGateVerifiedSeq
      : options.nodeGateVerifiedSeq?.["final-check"];
  const finalDone =
    finalStarted &&
    hasGateEventAtOrBefore(
      finalGateAt,
      t,
      finalGateSeq,
      { at: mergeGateAt, seq: mergeGateSeq },
      { at: finalOv?.takeoverStartedAt, seq: finalOv?.takeoverStartedSeq },
      { at: finalOv?.takeoverHandedBackAt, seq: finalOv?.takeoverHandedBackSeq },
      { at: finalOv?.retriedAt, seq: finalOv?.retriedSeq },
    );
  const finalActions = finalStarted
    ? filterActionsByTime(
        [
          {
            id: "fc-1",
            atSec: 54.5,
            timeOffset: formatTimeOffset(54.5),
            label: "recompute 12 supplier sheets",
            policy: "allow",
            source: "file",
          },
          {
            id: "fc-2",
            atSec: 56.5,
            timeOffset: formatTimeOffset(56.5),
            label: "compare persisted cells",
            policy: "allow",
            source: "file",
          },
          {
            id: "fc-3",
            atSec: finalGateAt ?? FINAL_CHECK_GATE_SEC,
            timeOffset: formatTimeOffset(finalGateAt ?? FINAL_CHECK_GATE_SEC),
            label: "record the check result",
            policy: "allow",
            source: "file",
          },
        ],
        t,
      )
    : [];

  let finalNode = applyNodeOverride(
    {
      id: "final-check",
      name: "final check",
      layer: 3,
      row: 0,
      desktopId: "d1",
      appName: "Gate",
      appPath: "~/outbox/",
      appTarget: "q3-summary.xlsx",
      source: "file",
      sourceConfidence: "saved-only",
      hasSensed: finalStarted,
      status: finalDone ? "verified" : finalStarted ? "running" : "queued",
      verdictLabel: finalDone ? "Verified" : undefined,
      queuedReason: finalStarted ? undefined : "waits for merge",
      pinnedFields: finalStarted
        ? [
            { id: "oracle", label: "Checker", value: "calc-collect", source: "file" },
            {
              id: "persisted",
              label: "Saved",
              value: finalDone ? "12/12" : "checking",
              source: "file",
            },
            { id: "sha256", label: "File hash", value: "9f8e7d3a", source: "file" },
          ]
        : [],
      actions: finalActions,
      checkpoints: [
        {
          id: "cp1",
          label: "Checkpoint 1",
          status: finalDone ? "verified" : finalStarted ? "running" : "pending",
          timeOffset: formatTimeOffset(finalGateAt ?? FINAL_CHECK_GATE_SEC),
          atSec: finalGateAt ?? FINAL_CHECK_GATE_SEC,
        },
      ],
      elementTree: [
        {
          id: "fc-root",
          role: "oracle",
          name: "calc-collect",
          value: finalDone ? "passed" : "pending",
          pinned: true,
        },
      ],
      x: 0,
      y: 0,
    },
    finalOv,
    t,
    finalGateAt,
    finalGateSeq,
  );

  // Final check never reads Verified while any node in the run still has an open question.
  if (finalNode.status === "verified" && !finalCheckMayVerify([...upstreamNodes, mergeNode])) {
    finalNode = withoutVerdict(finalNode);
  }

  // Attention-first greedy layout inside `extract ×12` stage frame (2 cols at >=1440, 1 col <1440)
  const orderedParents = [...stageParents].sort(
    (a, b) => attentionRank(a) - attentionRank(b) || a.row - b.row,
  );

  const invDim = cardOrChipDimensions(inventoryNode);
  const mergeDim = cardOrChipDimensions(mergeNode);
  const finalDim = cardOrChipDimensions(finalNode);
  const effectiveColGap = stageCols === 1 ? 36 : COL_GAP;
  const stageFrameW = stageCols === 1 ? STAGE_FRAME_W_SINGLE : STAGE_FRAME_W;

  const defaultStageX = invDim.w + effectiveColGap;
  const rawSavedStage = groupPositions["group-extract"];
  const savedStage = movableLayout || rawSavedStage?.pinned ? rawSavedStage : undefined;
  const stageX = savedStage ? savedStage.x : defaultStageX;
  const stageY = savedStage ? savedStage.y : 0;

  const colY: [number, number] = [0, 0];
  const stageNodes: CanvasNode[] = [];
  const bodyTop = stageY + STAGE_PAD + STAGE_HEADER_H + SUBCOL_GAP;

  for (const parent of orderedParents) {
    const child = childByParent.get(parent.id);
    const subCol: 0 | 1 = stageCols === 1 ? 0 : colY[0] <= colY[1] ? 0 : 1;
    const pDim = cardOrChipDimensions(parent);
    const defaultPX = stageX + STAGE_PAD + subCol * (CARD_W + SUBCOL_GAP);
    const defaultPY = bodyTop + colY[subCol];

    const rawSavedP = savedPositions[parent.id];
    const savedP = movableLayout || rawSavedP?.pinned ? rawSavedP : undefined;
    parent.subColumn = subCol;
    parent.x = savedP ? savedP.x : defaultPX;
    parent.y = savedP ? savedP.y : defaultPY;
    parent.pinnedPosition = Boolean(savedP?.pinned);
    stageNodes.push(parent);

    colY[subCol] += pDim.h;

    if (child) {
      colY[subCol] += CHILD_GAP;
      const cDim = cardOrChipDimensions(child);
      const defaultCX = defaultPX;
      const defaultCY = bodyTop + colY[subCol];
      const rawSavedC = savedPositions[child.id];
      const savedC = movableLayout || rawSavedC?.pinned ? rawSavedC : undefined;
      child.subColumn = subCol;
      child.x = savedC ? savedC.x : defaultCX;
      child.y = savedC ? savedC.y : defaultCY;
      child.pinnedPosition = Boolean(savedC?.pinned);
      stageNodes.push(child);
      colY[subCol] += cDim.h;
    }

    colY[subCol] += SUBCOL_GAP;
  }

  const bodyH = Math.max(CHIP_H, Math.max(colY[0], colY[1]) - SUBCOL_GAP);
  const stageH = STAGE_PAD + STAGE_HEADER_H + SUBCOL_GAP + bodyH + STAGE_PAD;
  const stageCenterY = stageY + stageH / 2;

  // Position standalone columns (0, 2, 3), vertically centered against stage frame
  const placeStandalone = (node: CanvasNode, defaultX: number, dim: { w: number; h: number }) => {
    const rawSaved = savedPositions[node.id];
    const saved = movableLayout || rawSaved?.pinned ? rawSaved : undefined;
    node.x = saved ? saved.x : defaultX;
    node.y = saved ? saved.y : Math.round(stageCenterY - dim.h / 2);
    node.pinnedPosition = Boolean(saved?.pinned);
  };

  placeStandalone(inventoryNode, 0, invDim);
  const col2X = defaultStageX + stageFrameW + effectiveColGap;
  placeStandalone(mergeNode, col2X, mergeDim);
  const col3X = col2X + mergeDim.w + effectiveColGap;
  placeStandalone(finalNode, col3X, finalDim);

  nodes.push(inventoryNode, ...stageNodes, mergeNode, finalNode);

  // Stage frame tallies (count verified outcomes AND include retired/superseded failed nodes)
  const tallies = {
    verified: 0,
    failed: 0,
    asks: 0,
    hold: 0,
    takeover: 0,
    running: 0,
    queued: 0,
  };
  for (const p of stageParents) {
    const child = childByParent.get(p.id);
    if (p.status === "failed") tallies.failed++;
    const effectiveStatus = child && child.status === "verified" ? "verified" : p.status;
    if (effectiveStatus === "verified") tallies.verified++;
    else if (effectiveStatus === "asks") tallies.asks++;
    else if (effectiveStatus === "hold") tallies.hold++;
    else if (effectiveStatus === "takeover") tallies.takeover++;
    else if (effectiveStatus === "running" || effectiveStatus === "vision-fallback")
      tallies.running++;
    else if (effectiveStatus === "queued") tallies.queued++;
  }

  const stageFrame: StageFrameLayout = {
    id: "group-extract",
    label: "extract",
    count: W1_SUPPLIERS.length,
    x: stageX,
    y: stageY,
    w: stageFrameW,
    h: stageH,
    tallies,
  };

  const allStageVerified = tallies.verified === W1_SUPPLIERS.length;
  const columnEdges: ColumnEdgeLayout[] = [
    {
      id: "col-inv-stage",
      fromId: "inventory",
      toId: "group-extract",
      fromX: inventoryNode.x + invDim.w,
      fromY: inventoryNode.y + invDim.h / 2,
      toX: stageFrame.x,
      toY: stageFrame.y + stageFrame.h / 2,
      complete: inventoryNode.status === "verified",
    },
    {
      id: "col-stage-merge",
      fromId: "group-extract",
      toId: "merge",
      fromX: stageFrame.x + stageFrame.w,
      fromY: stageFrame.y + stageFrame.h / 2,
      toX: mergeNode.x,
      toY: mergeNode.y + mergeDim.h / 2,
      complete: allStageVerified,
      hoverLabel: "12 price rows",
    },
    {
      id: "col-merge-final",
      fromId: "merge",
      toId: "final-check",
      fromX: mergeNode.x + mergeDim.w,
      fromY: mergeNode.y + mergeDim.h / 2,
      toX: finalNode.x,
      toY: finalNode.y + finalDim.h / 2,
      complete: mergeNode.status === "verified",
      hoverLabel: "q3-summary.xlsx",
    },
  ];

  const groups: GroupCluster[] = [
    {
      id: "group-extract",
      stageGroup: "extract",
      label: "extract ×12",
      nodeIds: stageNodes.map((n) => n.id),
      x: stageFrame.x,
      y: stageFrame.y,
      expanded: Boolean(expandedGroups["group-extract"]),
    },
  ];

  const assisted = nodes.some(
    (n) => n.takeover?.resolvedAs === "fixed-it" || n.hold?.resolution === "fixed-it",
  );

  // Needs-you items: unresolved holds, unresolved asks, and umbrella after it fails (if unresolved)
  let needsYouNodeIds: string[] = [];
  if (worstCase && t >= 30) {
    // 14 items needing you in worst-case stress mode
    needsYouNodeIds = [mergeNode.id, ...stageNodes.map((n) => n.id), finalNode.id].slice(0, 14);
  } else if (worstCase && t < 30) {
    needsYouNodeIds = ["extract-umbrella"];
  } else {
    if (mergeNode.status === "hold" && !mergeNode.hold?.resolution) {
      needsYouNodeIds.push(mergeNode.id);
    }
    for (const n of stageParents) {
      if (n.status === "asks" && !n.asksResolved) {
        needsYouNodeIds.push(n.id);
      } else if (n.id === "extract-umbrella" && n.status === "failed" && !umbrellaResolved) {
        needsYouNodeIds.push(n.id);
      }
    }
  }

  return {
    scenario: "w1",
    runTitle: "Collect Q3 prices from 12 supplier sheets",
    runId: "run-w1-q3-20261201",
    timelineT: t,
    pausedForFailure,
    assisted,
    worstCase,
    nodes,
    edges,
    groups,
    stageFrame,
    columnEdges,
    liveShelfNodeIds: [],
    needsYouNodeIds,
  };
}

export function buildScaleSnapshot(
  rawT: number,
  overrides: Record<string, NodeOverride> = {},
  savedPositions: Record<string, { x: number; y: number; pinned?: boolean }> = {},
  movableLayout = false,
  expandedGroups: Record<string, boolean> = {},
  options: BuildSnapshotOptions = {},
): CanvasSnapshot {
  const t = Math.max(0, Math.min(TIMELINE_DURATION_SEC, rawT));
  const groupPositions = options.groupPositions ?? {};
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];

  const invNode = applyNodeOverride(
    {
      id: "scale-inv",
      name: "inventory",
      layer: 0,
      row: 0,
      desktopId: "d1",
      appName: "Files",
      appPath: "~/fleet/",
      appTarget: "q3-batch",
      source: "file",
      sourceConfidence: "saved-only",
      hasSensed: true,
      status: "verified",
      verdictLabel: "Verified",
      pinnedFields: [
        { id: "files", label: "files", value: "96", source: "file" },
        { id: "pool", label: "pool", value: "12", source: "file" },
        { id: "grant", label: "grant", value: "read-only", source: "file" },
      ],
      actions: [
        {
          id: "s-inv-1",
          atSec: 0.3,
          timeOffset: "+00.3s",
          label: "list 96 sheets",
          policy: "allow",
          source: "file",
        },
      ],
      checkpoints: [
        { id: "cp1", label: "Checkpoint 1", status: "verified", timeOffset: "+00.3s", atSec: 0.3 },
      ],
      elementTree: [
        {
          id: "s-inv-root",
          role: "directory",
          name: "~/fleet/q3-batch",
          value: "96 files",
          pinned: true,
        },
      ],
      x: 0,
      y: 0,
    },
    overrides["scale-inv"],
    t,
    options.nodeGateVerifiedAt?.["scale-inv"],
    options.nodeGateVerifiedSeq?.["scale-inv"],
  );
  nodes.push(invNode);

  // 96 extract nodes: 1 failed, 1 hold, 1 asks, 9 running (= 12 on the Live shelf), 52 verified, 32 queued.
  const extractNodes: CanvasNode[] = [];
  const liveShelfNodeIds: string[] = [];
  const tallies = {
    verified: 0,
    failed: 0,
    asks: 0,
    hold: 0,
    takeover: 0,
    running: 0,
    queued: 0,
  };

  for (let i = 0; i < 96; i++) {
    const id = `scale-ext-${String(i + 1).padStart(3, "0")}`;
    const desktopNum = (i % 12) + 1;
    const isFailed = i === 19;
    const isHold = i === 55;
    const isAsks = i === 56;
    const isRunning = i >= 57 && i <= 65; // 9 running + 3 needs-you = 12 live shelf nodes
    const isVerified = !isFailed && !isHold && !isAsks && !isRunning && i < 55;

    const status: NodeStatus = isFailed
      ? "failed"
      : isHold
        ? "hold"
        : isAsks
          ? "asks"
          : isRunning
            ? "running"
            : isVerified
              ? "verified"
              : "queued";

    const source: SensingSource =
      i % 11 === 0 ? "ocr" : i % 7 === 0 ? "a11y" : i % 13 === 0 ? "file" : "app-api";
    const price = (2.15 + (i % 19) * 0.45).toFixed(2);
    const hasSensed = status !== "queued";

    const saved = movableLayout ? savedPositions[id] : undefined;
    const node = applyNodeOverride(
      {
        id,
        name: `extract s-${String(i + 1).padStart(2, "0")}`,
        stageGroup: "extract",
        layer: 1,
        row: i,
        desktopId: `d${desktopNum}`,
        appName: "Calc",
        appPath: "~/fleet/",
        appTarget: `sheet-${String(i + 1).padStart(3, "0")}.xlsx`,
        source,
        sourceConfidence: sourceConfidenceFor(source),
        hasSensed,
        status,
        verdictLabel:
          status === "verified" ? "Verified" : status === "failed" ? "Failed" : undefined,
        causeLine: isFailed ? "Mapped “Notes” instead of “Price”" : undefined,
        errorCode: isFailed ? "TARGET_MISMATCH" : undefined,
        queuedReason: hasSensed ? undefined : "waits for inventory",
        asksReason: isAsks ? "Duplicate item column in header row" : undefined,
        needsYouReason: isFailed
          ? "failed at checkpoint 2"
          : isHold
            ? `wants to overwrite sheet-${String(i + 1).padStart(3, "0")}.xlsx`
            : isAsks
              ? "asks about duplicate item column"
              : undefined,
        hold: isHold
          ? {
              id: "ho-scale-1",
              irreversibleClass: "overwrite",
              target: `~/fleet/sheet-${String(i + 1).padStart(3, "0")}.xlsx`,
              reason: `Overwrite sheet-${String(i + 1).padStart(3, "0")}.xlsx`,
            }
          : undefined,
        pinnedFields: hasSensed
          ? makePinnedFields(20 + (i % 60), price, price, i % 5 === 0 ? "true" : "false", source)
          : [],
        actions: hasSensed
          ? [
              {
                id: `${id}-a1`,
                atSec: 4,
                timeOffset: "+04.2s",
                label: `open sheet-${String(i + 1).padStart(3, "0")}.xlsx`,
                policy: "allow",
                source,
              },
              {
                id: `${id}-a2`,
                atSec: 11,
                timeOffset: "+11.4s",
                label: `set cell C9 to ${price}`,
                policy: "allow",
                source,
              },
            ]
          : [],
        checkpoints: [
          {
            id: "cp1",
            label: "Checkpoint 1",
            status: isVerified || isRunning ? "verified" : isFailed ? "failed" : "pending",
            timeOffset: "+04.2s",
            atSec: 4.2,
          },
          {
            id: "cp2",
            label: "Checkpoint 2",
            status: isVerified ? "verified" : isRunning ? "running" : "pending",
            timeOffset: "+09.8s",
            atSec: 9.8,
          },
        ],
        elementTree: buildCalcTree(id, price, price),
        cursor:
          isRunning || isHold || isAsks
            ? {
                x: 0.35 + ((i * 7) % 40) / 100,
                y: 0.4 + ((i * 11) % 30) / 100,
                actionLabel: `set cell C9 to ${price}`,
                waypoints: [
                  { x: 0.28, y: 0.38, label: "select cell C9" },
                  { x: 0.62, y: 0.48, label: `set cell C9 to ${price}` },
                  { x: 0.16, y: 0.2, label: "keyPress ctrl+s" },
                ],
              }
            : undefined,
        x: saved ? saved.x : 248 + (i % 6) * (CARD_W + SUBCOL_GAP),
        y: saved ? saved.y : Math.floor(i / 6) * (CHIP_H + SUBCOL_GAP),
        pinnedPosition: Boolean(saved?.pinned),
      },
      overrides[id],
      t,
      options.nodeGateVerifiedAt?.[id],
      options.nodeGateVerifiedSeq?.[id],
    );

    extractNodes.push(node);
    nodes.push(node);

    if (
      node.status === "failed" ||
      node.status === "hold" ||
      node.status === "asks" ||
      node.status === "running" ||
      node.status === "takeover"
    ) {
      if (liveShelfNodeIds.length < 12) liveShelfNodeIds.push(node.id);
    }

    if (node.status === "verified") tallies.verified++;
    else if (node.status === "failed") tallies.failed++;
    else if (node.status === "asks") tallies.asks++;
    else if (node.status === "hold") tallies.hold++;
    else if (node.status === "takeover") tallies.takeover++;
    else if (node.status === "running" || node.status === "vision-fallback") tallies.running++;
    else tallies.queued++;
  }

  for (const [idx, mId] of ["scale-merge-1", "scale-merge-2"].entries()) {
    const node = applyNodeOverride(
      {
        id: mId,
        name: `merge part ${idx + 1}`,
        layer: 2,
        row: idx,
        desktopId: `d${idx + 1}`,
        appName: "Calc",
        appPath: "~/fleet/",
        appTarget: `part-${idx + 1}.xlsx`,
        source: "app-api",
        sourceConfidence: "exact",
        hasSensed: false,
        status: "queued",
        queuedReason: "waits for extract",
        pinnedFields: [],
        actions: [],
        checkpoints: [{ id: "cp1", label: "Checkpoint 1", status: "pending", timeOffset: "—" }],
        elementTree: buildCalcTree(mId, "48 rows", "6.10"),
        x: 0,
        y: 0,
      },
      overrides[mId],
      t,
      options.nodeGateVerifiedAt?.[mId],
      options.nodeGateVerifiedSeq?.[mId],
    );
    nodes.push(node);
  }

  const finalNode = applyNodeOverride(
    {
      id: "scale-final",
      name: "final check",
      layer: 3,
      row: 0,
      desktopId: "d1",
      appName: "Gate",
      appPath: "~/fleet/",
      appTarget: "q3-fleet-summary.xlsx",
      source: "file",
      sourceConfidence: "saved-only",
      hasSensed: false,
      status: "queued",
      queuedReason: "waits for merge",
      pinnedFields: [],
      actions: [],
      checkpoints: [{ id: "cp1", label: "Checkpoint 1", status: "pending", timeOffset: "—" }],
      elementTree: [
        { id: "s-f-root", role: "oracle", name: "calc-collect", value: "pending", pinned: true },
      ],
      x: 0,
      y: 0,
    },
    overrides["scale-final"],
    t,
    options.nodeGateVerifiedAt?.["scale-final"],
    options.nodeGateVerifiedSeq?.["scale-final"],
  );
  nodes.push(finalNode);

  const savedGroup = movableLayout ? groupPositions["group-extract"] : undefined;
  const stageFrame: StageFrameLayout = {
    id: "group-extract",
    label: "extract",
    count: 96,
    x: savedGroup ? savedGroup.x : 248,
    y: savedGroup ? savedGroup.y : 0,
    w: 988,
    h: 556,
    tallies,
  };

  const groups: GroupCluster[] = [
    {
      id: "group-extract",
      stageGroup: "extract",
      label: "extract ×96",
      nodeIds: extractNodes.map((n) => n.id),
      x: stageFrame.x,
      y: stageFrame.y,
      expanded: Boolean(expandedGroups["group-extract"]),
    },
  ];

  const assisted = nodes.some(
    (n) => n.takeover?.resolvedAs === "fixed-it" || n.hold?.resolution === "fixed-it",
  );
  const needsYouNodeIds = nodes
    .filter(
      (n) =>
        (n.status === "hold" && !n.hold?.resolution) ||
        (n.status === "asks" && !n.asksResolved) ||
        n.status === "failed",
    )
    .map((n) => n.id);

  return {
    scenario: "scale",
    runTitle: "Collect Q3 prices from 96 supplier sheets",
    runId: "run-scale-100-20261201",
    timelineT: t,
    pausedForFailure: false,
    assisted,
    worstCase: false,
    nodes,
    edges,
    groups,
    stageFrame,
    columnEdges: [],
    liveShelfNodeIds,
    needsYouNodeIds,
  };
}

export function buildCanvasSnapshot(
  scenario: CanvasScenario,
  t: number,
  overrides: Record<string, NodeOverride> = {},
  savedPositions: Record<string, { x: number; y: number; pinned?: boolean }> = {},
  movableLayout = false,
  expandedGroups: Record<string, boolean> = {},
  options: BuildSnapshotOptions = {},
): CanvasSnapshot {
  return scenario === "scale"
    ? buildScaleSnapshot(t, overrides, savedPositions, movableLayout, expandedGroups, options)
    : buildW1Snapshot(t, overrides, savedPositions, movableLayout, expandedGroups, options);
}
