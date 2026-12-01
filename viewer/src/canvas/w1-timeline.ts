import type {
  CanvasEdge,
  CanvasNode,
  CanvasScenario,
  CanvasSnapshot,
  CheckpointBead,
  ElementTreeNode,
  GroupCluster,
  NodeOverride,
  NodeStatus,
  PinnedField,
  SemanticAction,
  SensingConfidence,
  SensingSource,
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

export const CARD_W = 280;
export const CARD_H = 168;
export const VERIFIED_CHIP_W = 196;
export const VERIFIED_CHIP_H = 44;
export const GROUP_CELL_SIZE = 24;
export const LAYER_GAP_X = 360;
export const ROW_GAP_Y = 200;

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

export function sourceBadgeText(source: SensingSource): string {
  return source === "ocr" || source === "pixels" ? `${source} ~` : `${source} ✓`;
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
              id: `${supplier}-a1`,
              role: "cell",
              name: "A1 · Item #",
              value: "SKU-1042",
              bounds: "24,68 96,24",
              pinned: true,
            },
            {
              id: `${supplier}-b1`,
              role: "cell",
              name: "B1 · Category",
              value: "Fasteners",
              bounds: "120,68 104,24",
            },
            {
              id: `${supplier}-c9`,
              role: "cell",
              name: "C9 · UnitPrice",
              value: sheetVal,
              bounds: "224,140 84,24",
              pinned: true,
            },
            {
              id: `${supplier}-d9`,
              role: "cell",
              name: "D9 · AvgPrice",
              value: avgVal,
              bounds: "308,140 84,24",
              pinned: true,
            },
            {
              id: `${supplier}-e2`,
              role: "cell",
              name: "E2 · OverList",
              value: "false",
              bounds: "392,92 72,24",
            },
            {
              id: `${supplier}-save`,
              role: "button",
              name: "Save",
              value: "enabled",
              bounds: "18,28 52,22",
            },
          ],
        },
      ],
    },
  ];
}

function makePinnedFields(
  supplier: string,
  skuCount: number,
  unitPrice: string,
  avgPrice: string,
  overList: string,
  source: SensingSource,
): PinnedField[] {
  return [
    { id: "supplier", label: "supplier", value: supplier, source, editable: false },
    { id: "skuCount", label: "skuCount", value: String(skuCount), source, editable: true },
    { id: "C9", label: "C9", value: unitPrice, source, editable: true },
    { id: "avgPrice", label: "avgPrice", value: avgPrice, source, editable: true },
    { id: "overList", label: "overList", value: overList, source, editable: true },
  ];
}

function makeActions(
  supplier: string,
  unitPrice: string,
  source: SensingSource,
  extra: SemanticAction[] = [],
): SemanticAction[] {
  const base: SemanticAction[] = [
    {
      id: `${supplier}-a1`,
      timeOffset: "+04.2s",
      label: `open ~/inbox/q3/${supplier}.xlsx`,
      policy: "allow",
      source,
    },
    {
      id: `${supplier}-a2`,
      timeOffset: "+11.8s",
      label: `set C9 = ${unitPrice}`,
      policy: "allow",
      source,
    },
    {
      id: `${supplier}-a3`,
      timeOffset: "+14.1s",
      label: "clicked Save",
      policy: "allow",
      source,
    },
    {
      id: `${supplier}-a4`,
      timeOffset: "+15.0s",
      label: "keyPress ctrl+s",
      policy: "allow",
      source,
    },
  ];
  return [...base, ...extra];
}

function applyPinOverrides(tree: ElementTreeNode[], pinnedIds: string[]): ElementTreeNode[] {
  const set = new Set(pinnedIds);
  return tree.map((node) => ({
    ...node,
    pinned: set.has(node.id) ? true : node.pinned,
    children: node.children ? applyPinOverrides(node.children, pinnedIds) : undefined,
  }));
}

function applyNodeOverride(node: CanvasNode, ov?: NodeOverride): CanvasNode {
  if (!ov) return node;
  const next = { ...node };
  if (ov.pinnedFields) next.pinnedFields = ov.pinnedFields;
  if (ov.extraActions?.length) next.actions = [...next.actions, ...ov.extraActions];
  if (ov.pinnedElementIds?.length) {
    next.elementTree = applyPinOverrides(next.elementTree, ov.pinnedElementIds);
  }
  if (ov.paused !== undefined) next.paused = ov.paused;
  if (ov.holdResolution && next.hold) {
    next.hold = { ...next.hold, resolution: ov.holdResolution };
    if (ov.holdResolution === "approved") {
      next.status = "verified";
      next.verdictLabel = "Verified";
    } else if (ov.holdResolution === "fixed-it") {
      next.status = "verified";
      next.verdictLabel = "Verified";
      next.takeover = {
        active: false,
        handoffId: next.hold.id,
        keys: 3,
        clicks: 2,
        resolvedAs: "fixed-it",
      };
    } else if (ov.holdResolution === "rejected") {
      next.status = "failed";
      next.verdictLabel = "Failed";
      next.causeLine = "OPERATOR_REJECTED: overwrite declined";
    }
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
      next.takeover = {
        ...existing,
        active: true,
        keys: ov.takeoverKeys ?? existing.keys,
        clicks: ov.takeoverClicks ?? existing.clicks,
      };
    } else if (ov.takeoverResolvedAs === "fixed-it") {
      next.status = "verified";
      next.verdictLabel = "Verified";
      next.takeover = {
        ...existing,
        active: false,
        keys: ov.takeoverKeys ?? existing.keys,
        clicks: ov.takeoverClicks ?? existing.clicks,
        resolvedAs: "fixed-it",
      };
    }
  }
  return next;
}

function positionNode(
  id: string,
  layer: number,
  row: number,
  savedPositions: Record<string, { x: number; y: number; pinned?: boolean }>,
  movableLayout: boolean,
): { x: number; y: number; pinnedPosition: boolean } {
  const defaultX = layer * LAYER_GAP_X;
  const defaultY = row * ROW_GAP_Y;
  if (movableLayout && savedPositions[id]) {
    return {
      x: savedPositions[id]!.x,
      y: savedPositions[id]!.y,
      pinnedPosition: Boolean(savedPositions[id]!.pinned),
    };
  }
  return { x: defaultX, y: defaultY, pinnedPosition: false };
}

export function buildW1Snapshot(
  t: number,
  overrides: Record<string, NodeOverride> = {},
  savedPositions: Record<string, { x: number; y: number; pinned?: boolean }> = {},
  movableLayout = false,
  expandedGroups: Record<string, boolean> = {},
): CanvasSnapshot {
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];

  // Layer 0: inventory
  const invDone = t >= 10;
  const invPos = positionNode("inventory", 0, 5.5, savedPositions, movableLayout);
  nodes.push(
    applyNodeOverride(
      {
        id: "inventory",
        name: "inventory",
        layer: 0,
        row: 5.5,
        desktopId: "d1",
        appPath: "Files · ~/inbox/",
        appTarget: "q3 (12 xlsx)",
        source: "file",
        sourceConfidence: "saved-only",
        status: invDone ? "verified" : "running",
        verdictLabel: invDone ? "Verified" : undefined,
        pinnedFields: [
          { id: "dir", label: "dir", value: "~/inbox/q3", source: "file" },
          { id: "files", label: "files", value: "12", source: "file" },
          { id: "mode", label: "grant", value: "read-only", source: "file" },
        ],
        actions: [
          {
            id: "inv-1",
            timeOffset: "+00.2s",
            label: "scan ~/inbox/q3",
            policy: "allow",
            source: "file",
          },
          {
            id: "inv-2",
            timeOffset: "+00.4s",
            label: "manifest 12 xlsx",
            policy: "allow",
            source: "file",
          },
          {
            id: "inv-3",
            timeOffset: "+00.6s",
            label: "emit plan extract ×12",
            policy: "allow",
            source: "file",
          },
        ],
        checkpoints: [
          {
            id: "cp1",
            label: "cp1",
            status: invDone ? "verified" : "running",
            timeOffset: "+00.6s",
          },
        ],
        elementTree: [
          {
            id: "inv-root",
            role: "directory",
            name: "~/inbox/q3",
            value: "12 files (read-only)",
            pinned: true,
          },
        ],
        ...invPos,
      },
      overrides.inventory,
    ),
  );

  // Layer 1: 12 supplier extracts (plus globex·2 retry and umbrella·f1 fork)
  const supplierSpecs: Array<{
    name: string;
    desktopId: string;
    source: SensingSource;
    skuCount: number;
    unitPrice: string;
    avgPrice: string;
    overList: string;
  }> = [
    {
      name: "acme",
      desktopId: "d1",
      source: "app-api",
      skuCount: 48,
      unitPrice: "2.75",
      avgPrice: "3.12",
      overList: "false",
    },
    {
      name: "globex",
      desktopId: "d2",
      source: "app-api",
      skuCount: 64,
      unitPrice: "4.10",
      avgPrice: "4.05",
      overList: "false",
    },
    {
      name: "initech",
      desktopId: "d3",
      source: "a11y",
      skuCount: 31,
      unitPrice: "6.40",
      avgPrice: "6.95",
      overList: "true",
    },
    {
      name: "umbrella",
      desktopId: "d1",
      source: "ocr",
      skuCount: 52,
      unitPrice: "8.25",
      avgPrice: "7.80",
      overList: "true",
    },
    {
      name: "wayne",
      desktopId: "d2",
      source: "app-api",
      skuCount: 90,
      unitPrice: "12.50",
      avgPrice: "11.90",
      overList: "false",
    },
    {
      name: "stark",
      desktopId: "d3",
      source: "app-api",
      skuCount: 74,
      unitPrice: "15.00",
      avgPrice: "14.20",
      overList: "false",
    },
    {
      name: "hooli",
      desktopId: "d1",
      source: "a11y",
      skuCount: 29,
      unitPrice: "3.40",
      avgPrice: "3.35",
      overList: "false",
    },
    {
      name: "soylent",
      desktopId: "d2",
      source: "pixels",
      skuCount: 41,
      unitPrice: "5.80",
      avgPrice: "5.40",
      overList: "true",
    },
    {
      name: "cyberdyne",
      desktopId: "d3",
      source: "app-api",
      skuCount: 83,
      unitPrice: "9.15",
      avgPrice: "8.90",
      overList: "false",
    },
    {
      name: "tyrell",
      desktopId: "d1",
      source: "app-api",
      skuCount: 37,
      unitPrice: "7.30",
      avgPrice: "7.10",
      overList: "false",
    },
    {
      name: "wonka",
      desktopId: "d2",
      source: "file",
      skuCount: 55,
      unitPrice: "2.95",
      avgPrice: "2.85",
      overList: "false",
    },
    {
      name: "oscorp",
      desktopId: "d3",
      source: "app-api",
      skuCount: 61,
      unitPrice: "11.20",
      avgPrice: "10.75",
      overList: "false",
    },
  ];

  // Row assignments leave breathing room for globex·2 below globex and umbrella·f1 below umbrella.
  const rowOffsets = [0, 1, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13];
  const extractOutputIds: string[] = [];

  for (let i = 0; i < supplierSpecs.length; i++) {
    const spec = supplierSpecs[i]!;
    const id = `extract-${spec.name}`;
    const row = rowOffsets[i]!;
    let status: NodeStatus = "queued";
    let verdictLabel: CanvasNode["verdictLabel"];
    let causeLine: string | undefined;
    let asksReason: string | undefined;
    let takeover: CanvasNode["takeover"];
    let checkpoints: CheckpointBead[] = [
      { id: "cp1", label: "cp1", status: "pending", timeOffset: "+08.0s" },
      { id: "cp2", label: "cp2", status: "pending", timeOffset: "+15.0s" },
    ];

    if (spec.name === "acme") {
      if (t >= 20) {
        status = "verified";
        verdictLabel = "Verified";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+06.1s" },
          { id: "cp2", label: "cp2", status: "verified", timeOffset: "+12.4s" },
        ];
      } else if (t >= 5) {
        status = "running";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+06.1s" },
          { id: "cp2", label: "cp2", status: "running", timeOffset: "+10.0s" },
        ];
      }
    } else if (spec.name === "globex") {
      if (t >= 24) {
        status = "failed";
        verdictLabel = "Failed";
        causeLine = "STALE_CELL_REF: worksheet locked during cp1";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "failed", timeOffset: "+07.4s", cause: causeLine },
          { id: "cp2", label: "cp2", status: "pending", timeOffset: "—" },
        ];
      } else if (t >= 8) {
        status = "running";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "running", timeOffset: "+06.8s" },
          { id: "cp2", label: "cp2", status: "pending", timeOffset: "—" },
        ];
      }
    } else if (spec.name === "initech") {
      if (t >= 76) {
        status = "verified";
        verdictLabel = "Verified";
        takeover = { active: false, handoffId: "ho-3", keys: 4, clicks: 2, resolvedAs: "fixed-it" };
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+09.2s" },
          { id: "cp2", label: "cp2", status: "verified", timeOffset: "+22.6s" },
        ];
      } else if (t >= 58) {
        status = "takeover";
        takeover = { active: true, handoffId: "ho-3", keys: 4, clicks: 2 };
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+09.2s" },
          { id: "cp2", label: "cp2", status: "running", timeOffset: "+18.1s" },
        ];
      } else if (t >= 12) {
        status = "running";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+09.2s" },
          { id: "cp2", label: "cp2", status: "running", timeOffset: "+14.0s" },
        ];
      }
    } else if (spec.name === "umbrella") {
      if (t >= 44) {
        status = "failed";
        verdictLabel = "Failed";
        causeLine = 'TARGET_MISMATCH: mapped "Category", not "Item #"';
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+08.4s" },
          { id: "cp2", label: "cp2", status: "failed", timeOffset: "+16.2s", cause: causeLine },
        ];
      } else if (t >= 26) {
        status = "vision-fallback";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+08.4s" },
          { id: "cp2", label: "cp2", status: "running", timeOffset: "+13.5s" },
        ];
      }
    } else if (spec.name === "wayne" || spec.name === "stark" || spec.name === "hooli") {
      if (t >= 52) {
        status = "verified";
        verdictLabel = "Verified";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+07.0s" },
          { id: "cp2", label: "cp2", status: "verified", timeOffset: "+14.8s" },
        ];
      } else if (t >= 30) {
        status = "running";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+07.0s" },
          { id: "cp2", label: "cp2", status: "running", timeOffset: "+11.9s" },
        ];
      }
    } else if (spec.name === "soylent") {
      if (t >= 86) {
        status = "verified";
        verdictLabel = "Verified";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+10.3s" },
          { id: "cp2", label: "cp2", status: "verified", timeOffset: "+24.1s" },
        ];
      } else if (t >= 56) {
        status = "asks";
        asksReason = "UNCERTAIN_HEADER: merged cells in row 2 (pixels ~)";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+10.3s" },
          { id: "cp2", label: "cp2", status: "running", timeOffset: "+17.4s" },
        ];
      } else if (t >= 32) {
        status = "vision-fallback";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+10.3s" },
          { id: "cp2", label: "cp2", status: "running", timeOffset: "+14.2s" },
        ];
      }
    } else if (spec.name === "cyberdyne") {
      if (t >= 62) {
        status = "verified";
        verdictLabel = "Verified";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+06.4s" },
          { id: "cp2", label: "cp2", status: "verified", timeOffset: "+13.2s" },
        ];
      } else if (t >= 40) {
        status = "running";
      }
    } else if (spec.name === "tyrell" || spec.name === "wonka") {
      if (t >= 88) {
        status = "verified";
        verdictLabel = "Verified";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+07.2s" },
          { id: "cp2", label: "cp2", status: "verified", timeOffset: "+15.1s" },
        ];
      } else if (t >= 60) {
        status = "running";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+07.2s" },
          { id: "cp2", label: "cp2", status: "running", timeOffset: "+11.5s" },
        ];
      }
    } else if (spec.name === "oscorp") {
      if (t >= 90) {
        status = "verified";
        verdictLabel = "Verified";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+06.9s" },
          { id: "cp2", label: "cp2", status: "verified", timeOffset: "+14.4s" },
        ];
      } else if (t >= 76) {
        status = "running";
        checkpoints = [
          { id: "cp1", label: "cp1", status: "verified", timeOffset: "+06.9s" },
          { id: "cp2", label: "cp2", status: "running", timeOffset: "+10.2s" },
        ];
      }
    }

    const pos = positionNode(id, 1, row, savedPositions, movableLayout);
    const node: CanvasNode = applyNodeOverride(
      {
        id,
        name: `extract ${spec.name}`,
        stageGroup: "extract",
        layer: 1,
        row,
        desktopId: spec.desktopId,
        appPath: "Calc · ~/inbox/q3/",
        appTarget: `${spec.name}.xlsx`,
        source: spec.source,
        sourceConfidence: sourceConfidenceFor(spec.source),
        status,
        verdictLabel,
        causeLine,
        asksReason,
        takeover,
        pinnedFields: makePinnedFields(
          spec.name,
          spec.skuCount,
          spec.unitPrice,
          spec.avgPrice,
          spec.overList,
          spec.source,
        ),
        actions: makeActions(
          spec.name,
          spec.unitPrice,
          spec.source,
          spec.name === "umbrella"
            ? [
                {
                  id: "umbrella-a5",
                  timeOffset: "+16.2s",
                  label: "map col B Category → ref",
                  policy: "allow",
                  source: "ocr",
                },
              ]
            : [],
        ),
        checkpoints,
        elementTree: buildCalcTree(spec.name, spec.unitPrice, spec.avgPrice),
        pixelTarget:
          spec.name === "umbrella"
            ? {
                targetBox: { x: 200, y: 112, w: 144, h: 36 },
                expectedBox: { x: 56, y: 112, w: 132, h: 36 },
                resolvedElement: 'cell B1 ("Category") via ocr ~',
                expectedElement: 'cell A1 ("Item #")',
                confidence: 0.61,
                cause: 'TARGET_MISMATCH: mapped "Category", not "Item #"',
              }
            : undefined,
        cursor:
          status === "running" || status === "vision-fallback"
            ? {
                x: 0.62,
                y: 0.48,
                actionLabel: `setValue C9 = ${spec.unitPrice}`,
                waypoints: [
                  { x: 0.25, y: 0.35, label: "focus sheet Q3_Prices" },
                  { x: 0.62, y: 0.48, label: `setValue C9 = ${spec.unitPrice}` },
                  { x: 0.78, y: 0.48, label: `read D9 (${spec.avgPrice})` },
                  { x: 0.14, y: 0.18, label: "keyPress ctrl+s" },
                ],
              }
            : undefined,
        ...pos,
      },
      overrides[id],
    );
    nodes.push(node);
    edges.push({ id: `e-inv-${id}`, from: "inventory", to: id, kind: "depends" });

    // globex·2 retry edge (from globex cp1)
    if (spec.name === "globex" && (t >= 26 || overrides[id]?.retriedFromCp1)) {
      const retryId = "extract-globex-2";
      const retryPos = positionNode(retryId, 2.02, 2, savedPositions, movableLayout);
      const retryDone = t >= 42;
      nodes.push(
        applyNodeOverride(
          {
            id: retryId,
            name: "globex·2",
            stageGroup: "extract",
            layer: 1,
            row: 2,
            desktopId: "d2",
            appPath: "Calc · ~/inbox/q3/",
            appTarget: "globex.xlsx",
            source: "app-api",
            sourceConfidence: "exact",
            status: retryDone ? "verified" : "running",
            verdictLabel: retryDone ? "Verified" : undefined,
            pinnedFields: makePinnedFields("globex", 64, "4.10", "4.05", "false", "app-api"),
            actions: makeActions("globex-2", "4.10", "app-api"),
            checkpoints: [
              { id: "cp1", label: "cp1", status: "verified", timeOffset: "+04.2s" },
              {
                id: "cp2",
                label: "cp2",
                status: retryDone ? "verified" : "running",
                timeOffset: "+09.1s",
              },
            ],
            elementTree: buildCalcTree("globex", "4.10", "4.05"),
            cursor: !retryDone
              ? {
                  x: 0.54,
                  y: 0.52,
                  actionLabel: "setValue C9 = 4.10",
                  waypoints: [
                    { x: 0.34, y: 0.4, label: "restore cp1" },
                    { x: 0.54, y: 0.52, label: "setValue C9 = 4.10" },
                    { x: 0.14, y: 0.18, label: "keyPress ctrl+s" },
                  ],
                }
              : undefined,
            ...retryPos,
          },
          overrides[retryId],
        ),
      );
      edges.push({
        id: "e-globex-retry",
        from: id,
        to: retryId,
        kind: "retry",
        label: "retry@cp1",
      });
      extractOutputIds.push(retryId);
    } else if (spec.name !== "umbrella") {
      extractOutputIds.push(id);
    }

    // umbrella·f1 fork node (on fork@cp1 dashed edge, winning with 2px winner edge)
    if (spec.name === "umbrella" && (t >= 48 || overrides[id]?.forkedFromCp1)) {
      const forkId = "extract-umbrella-f1";
      const forkPos = positionNode(forkId, 2.02, 4.75, savedPositions, movableLayout);
      const forkDone = t >= 60;
      const noteText = "Map col A Item # instead of col B Category";
      nodes.push(
        applyNodeOverride(
          {
            id: forkId,
            name: "umbrella·f1",
            stageGroup: "extract",
            layer: 1,
            row: 5,
            desktopId: "d3",
            appPath: "Calc · ~/inbox/q3/",
            appTarget: "umbrella.xlsx",
            source: "app-api",
            sourceConfidence: "exact",
            status: forkDone ? "verified" : "running",
            verdictLabel: forkDone ? "Verified" : undefined,
            pinnedFields: makePinnedFields("umbrella", 52, "8.25", "7.80", "true", "app-api"),
            actions: makeActions("umbrella-f1", "8.25", "app-api", [
              {
                id: "umbrella-f1-a5",
                timeOffset: "+12.8s",
                label: "re-map col A Item # → ref",
                policy: "allow",
                source: "app-api",
              },
            ]),
            checkpoints: [
              { id: "cp1", label: "cp1", status: "verified", timeOffset: "+05.1s" },
              {
                id: "cp2",
                label: "cp2",
                status: forkDone ? "verified" : "running",
                timeOffset: "+11.4s",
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
                  actionLabel: "map col A Item #",
                  waypoints: [
                    { x: 0.25, y: 0.35, label: "fork@cp1" },
                    { x: 0.42, y: 0.46, label: "map col A Item #" },
                    { x: 0.72, y: 0.56, label: "verify readback" },
                  ],
                }
              : undefined,
            ...forkPos,
          },
          overrides[forkId],
        ),
      );
      edges.push({
        id: "e-umbrella-fork",
        from: id,
        to: forkId,
        kind: "fork",
        label: "fork@cp1",
      });
      extractOutputIds.push(forkId);
    } else if (spec.name === "umbrella") {
      extractOutputIds.push(id);
    }
  }

  // Layer 2: merge (overwrite hold on q3-summary.xlsx)
  const mergeId = "merge";
  const mergePos = positionNode(mergeId, 2.95, 5.5, savedPositions, movableLayout);
  const mergeHoldActive = t >= 62 && t < 88;
  const mergeDone = t >= 90;
  const mergeStatus: NodeStatus = mergeDone ? "verified" : mergeHoldActive ? "hold" : "queued";
  const mergeNode = applyNodeOverride(
    {
      id: mergeId,
      name: "merge",
      layer: 2,
      row: 5.5,
      desktopId: "d1",
      appPath: "Calc · ~/outbox/",
      appTarget: "q3-summary.xlsx",
      source: "app-api",
      sourceConfidence: "exact",
      status: mergeStatus,
      verdictLabel: mergeDone ? "Verified" : undefined,
      hold:
        mergeHoldActive || overrides[mergeId]?.holdResolution
          ? {
              id: "ho-4",
              irreversibleClass: "overwrite",
              target: "~/outbox/q3-summary.xlsx",
              reason: "Overwrite existing q3-summary.xlsx with 12 supplier rows",
            }
          : undefined,
      pinnedFields: [
        { id: "target", label: "target", value: "q3-summary.xlsx", source: "app-api" },
        { id: "rows", label: "rows", value: "12", source: "app-api", editable: true },
        { id: "flagged", label: "overList", value: "3", source: "app-api", editable: true },
      ],
      actions: [
        {
          id: "m-1",
          timeOffset: "+38.4s",
          label: "collect 12 supplier rows",
          policy: "allow",
          source: "app-api",
        },
        {
          id: "m-2",
          timeOffset: "+40.1s",
          label: "compute avgPrice & flags",
          policy: "allow",
          source: "app-api",
        },
        {
          id: "m-3",
          timeOffset: "+41.0s",
          label: "write q3-summary.xlsx",
          policy: "require-approval",
          irreversibleClass: "overwrite",
          source: "app-api",
        },
      ],
      checkpoints: [
        {
          id: "cp1",
          label: "cp1",
          status: mergeHoldActive || mergeDone ? "verified" : "pending",
          timeOffset: "+40.1s",
        },
        {
          id: "cp2",
          label: "cp2",
          status: mergeDone ? "verified" : "pending",
          timeOffset: "+44.2s",
        },
      ],
      elementTree: buildCalcTree("q3-summary", "12 rows", "6.92"),
      ...mergePos,
    },
    overrides[mergeId],
  );
  nodes.push(mergeNode);

  for (const outId of extractOutputIds) {
    edges.push({
      id: `e-${outId}-merge`,
      from: outId,
      to: mergeId,
      kind: outId === "extract-umbrella-f1" ? "winner" : "depends",
      label: outId === "extract-umbrella-f1" ? "winner" : undefined,
    });
  }

  // Layer 3: final check
  const finalId = "final-check";
  const finalPos = positionNode(finalId, 3.9, 5.5, savedPositions, movableLayout);
  const finalDone = t >= 96;
  const finalRunning = t >= 91 && t < 96;
  const finalNode = applyNodeOverride(
    {
      id: finalId,
      name: "final check",
      layer: 3,
      row: 5.5,
      desktopId: "d1",
      appPath: "Gate · ~/outbox/",
      appTarget: "q3-summary.xlsx",
      source: "file",
      sourceConfidence: "saved-only",
      status: finalDone ? "verified" : finalRunning ? "running" : "queued",
      verdictLabel: finalDone ? "Verified" : undefined,
      pinnedFields: [
        { id: "oracle", label: "oracle", value: "calc-collect", source: "file" },
        { id: "rows", label: "persisted", value: finalDone ? "12/12" : "pending", source: "file" },
        { id: "sha256", label: "sha256", value: "9f8e7d…3a1b", source: "file" },
      ],
      actions: [
        {
          id: "fc-1",
          timeOffset: "+44.8s",
          label: "recompute 12 supplier sheets",
          policy: "allow",
          source: "file",
        },
        {
          id: "fc-2",
          timeOffset: "+45.5s",
          label: "compare persisted cells",
          policy: "allow",
          source: "file",
        },
        {
          id: "fc-3",
          timeOffset: "+45.9s",
          label: "emit gate verdict",
          policy: "allow",
          source: "file",
        },
      ],
      checkpoints: [
        {
          id: "cp1",
          label: "cp1",
          status: finalDone ? "verified" : finalRunning ? "running" : "pending",
          timeOffset: "+45.9s",
        },
      ],
      elementTree: [
        {
          id: "fc-root",
          role: "oracle",
          name: "calc-collect",
          value: finalDone ? "ORACLE_PASS" : "pending",
          pinned: true,
        },
      ],
      ...finalPos,
    },
    overrides[finalId],
  );
  nodes.push(finalNode);
  edges.push({ id: "e-merge-final", from: mergeId, to: finalId, kind: "depends" });

  // Group cluster for Group zoom (`extract ×12`)
  const extractGroupNodes = nodes.filter((n) => n.stageGroup === "extract");
  const extractGroupPos = positionNode("group-extract", 1, 5.5, savedPositions, movableLayout);
  const groups: GroupCluster[] = [
    {
      id: "group-extract",
      stageGroup: "extract",
      label: "extract ×12",
      nodeIds: extractGroupNodes.map((n) => n.id),
      x: extractGroupPos.x,
      y: extractGroupPos.y,
      expanded: Boolean(expandedGroups["group-extract"]),
    },
  ];

  const assisted = nodes.some(
    (n) => n.takeover?.resolvedAs === "fixed-it" || n.hold?.resolution === "fixed-it",
  );
  const needsYouNodeIds = nodes
    .filter((n) => (n.status === "hold" && !n.hold?.resolution) || n.status === "asks")
    .map((n) => n.id);

  return {
    scenario: "w1",
    runTitle: "Collect Q3 prices from 12 supplier sheets",
    runId: "run-w1-q3-20261201",
    timelineT: t,
    assisted,
    nodes,
    edges,
    groups,
    needsYouNodeIds,
  };
}

export function buildScaleSnapshot(
  t: number,
  overrides: Record<string, NodeOverride> = {},
  savedPositions: Record<string, { x: number; y: number; pinned?: boolean }> = {},
  movableLayout = false,
  expandedGroups: Record<string, boolean> = {},
): CanvasSnapshot {
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];

  const invPos = positionNode("scale-inv", 0, 7.5, savedPositions, movableLayout);
  nodes.push(
    applyNodeOverride(
      {
        id: "scale-inv",
        name: "inventory",
        layer: 0,
        row: 7.5,
        desktopId: "d1",
        appPath: "Files · ~/fleet/",
        appTarget: "q3-batch (96 xlsx)",
        source: "file",
        sourceConfidence: "saved-only",
        status: "verified",
        verdictLabel: "Verified",
        pinnedFields: [
          { id: "files", label: "files", value: "96", source: "file" },
          { id: "desktops", label: "pool", value: "12", source: "file" },
          { id: "grant", label: "grant", value: "read-only", source: "file" },
        ],
        actions: [
          {
            id: "s-inv-1",
            timeOffset: "+00.3s",
            label: "manifest 96 sheets",
            policy: "allow",
            source: "file",
          },
        ],
        checkpoints: [{ id: "cp1", label: "cp1", status: "verified", timeOffset: "+00.3s" }],
        elementTree: [
          {
            id: "s-inv-root",
            role: "directory",
            name: "~/fleet/q3-batch",
            value: "96 files",
            pinned: true,
          },
        ],
        ...invPos,
      },
      overrides["scale-inv"],
    ),
  );

  // 96 extract nodes arranged across 6 columns x 16 rows (layers 1..6, rows 0..15) = 96 + 1 + 2 + 1 = 100 nodes!
  // Exactly 12 nodes are in `running` state so up to 12 live mock streams run at 2-10 fps.
  const extractIds: string[] = [];
  for (let i = 0; i < 96; i++) {
    const col = Math.floor(i / 16);
    const row = i % 16;
    const id = `scale-ext-${String(i + 1).padStart(3, "0")}`;
    const desktopNum = (i % 12) + 1;
    const isLive = (col === 2 || col === 3) && row < 6; // 12 live running streams clustered for simultaneous view
    const isFailed = i === 19;
    const isHold = i === 61;
    const isAsks = i === 62;
    const isVerified = !isLive && !isFailed && !isHold && !isAsks && i < 64;
    const source: SensingSource =
      i % 11 === 0 ? "ocr" : i % 7 === 0 ? "a11y" : i % 13 === 0 ? "file" : "app-api";
    const status: NodeStatus = isLive
      ? "running"
      : isFailed
        ? "failed"
        : isHold
          ? "hold"
          : isAsks
            ? "asks"
            : isVerified
              ? "verified"
              : "queued";
    const price = (2.15 + (i % 19) * 0.45).toFixed(2);
    const pos = positionNode(id, 1 + col, row, savedPositions, movableLayout);
    nodes.push(
      applyNodeOverride(
        {
          id,
          name: `extract s-${String(i + 1).padStart(2, "0")}`,
          stageGroup: "extract",
          layer: 1 + col,
          row,
          desktopId: `d${desktopNum}`,
          appPath: "Calc · ~/fleet/",
          appTarget: `sheet-${String(i + 1).padStart(3, "0")}.xlsx`,
          source,
          sourceConfidence: sourceConfidenceFor(source),
          status,
          verdictLabel:
            status === "verified" ? "Verified" : status === "failed" ? "Failed" : undefined,
          causeLine: isFailed ? 'TARGET_MISMATCH: mapped "Notes", not "Price"' : undefined,
          asksReason: isAsks ? "UNCERTAIN_HEADER: duplicate SKU column" : undefined,
          hold: isHold
            ? {
                id: "ho-scale-1",
                irreversibleClass: "overwrite",
                target: `~/fleet/sheet-${String(i + 1).padStart(3, "0")}.xlsx`,
                reason: "Confirm sheet write",
              }
            : undefined,
          pinnedFields: makePinnedFields(
            `s-${i + 1}`,
            20 + (i % 60),
            price,
            price,
            i % 5 === 0 ? "true" : "false",
            source,
          ),
          actions: makeActions(id, price, source),
          checkpoints: [
            {
              id: "cp1",
              label: "cp1",
              status: isVerified || isLive ? "verified" : isFailed ? "failed" : "pending",
              timeOffset: "+04.2s",
            },
            {
              id: "cp2",
              label: "cp2",
              status: isVerified ? "verified" : isLive ? "running" : "pending",
              timeOffset: "+09.8s",
            },
          ],
          elementTree: buildCalcTree(id, price, price),
          cursor: isLive
            ? {
                x: 0.35 + ((i * 7) % 40) / 100,
                y: 0.4 + ((i * 11) % 30) / 100,
                actionLabel: `setValue C9 = ${price}`,
                waypoints: [
                  { x: 0.28, y: 0.38, label: "select C9" },
                  { x: 0.62, y: 0.48, label: `setValue C9 = ${price}` },
                  { x: 0.16, y: 0.2, label: "keyPress ctrl+s" },
                ],
              }
            : undefined,
          ...pos,
        },
        overrides[id],
      ),
    );
    extractIds.push(id);
    if (col === 0) {
      edges.push({ id: `e-s-inv-${id}`, from: "scale-inv", to: id, kind: "depends" });
    } else {
      const prevId = `scale-ext-${String(i - 16 + 1).padStart(3, "0")}`;
      edges.push({ id: `e-s-${prevId}-${id}`, from: prevId, to: id, kind: "depends" });
    }
  }

  for (const [idx, mId] of ["scale-merge-1", "scale-merge-2"].entries()) {
    const pos = positionNode(mId, 7, idx === 0 ? 4 : 11, savedPositions, movableLayout);
    nodes.push(
      applyNodeOverride(
        {
          id: mId,
          name: `merge shard ${idx + 1}`,
          layer: 7,
          row: idx === 0 ? 4 : 11,
          desktopId: `d${idx + 1}`,
          appPath: "Calc · ~/fleet/",
          appTarget: `part-${idx + 1}.xlsx`,
          source: "app-api",
          sourceConfidence: "exact",
          status: "queued",
          pinnedFields: [
            { id: "rows", label: "rows", value: "48", source: "app-api" },
            { id: "target", label: "target", value: `part-${idx + 1}.xlsx`, source: "app-api" },
          ],
          actions: [
            {
              id: `${mId}-a1`,
              timeOffset: "—",
              label: "waiting for extracts",
              policy: "allow",
              source: "app-api",
            },
          ],
          checkpoints: [{ id: "cp1", label: "cp1", status: "pending", timeOffset: "—" }],
          elementTree: buildCalcTree(mId, "48 rows", "6.10"),
          ...pos,
        },
        overrides[mId],
      ),
    );
    for (let r = idx * 8; r < idx * 8 + 8; r++) {
      const tailId = `scale-ext-${String(80 + r + 1).padStart(3, "0")}`;
      edges.push({ id: `e-s-${tailId}-${mId}`, from: tailId, to: mId, kind: "depends" });
    }
  }

  const finalPos = positionNode("scale-final", 8, 7.5, savedPositions, movableLayout);
  nodes.push(
    applyNodeOverride(
      {
        id: "scale-final",
        name: "final check",
        layer: 8,
        row: 7.5,
        desktopId: "d1",
        appPath: "Gate · ~/fleet/",
        appTarget: "q3-fleet-summary.xlsx",
        source: "file",
        sourceConfidence: "saved-only",
        status: "queued",
        pinnedFields: [
          { id: "oracle", label: "oracle", value: "calc-collect", source: "file" },
          { id: "nodes", label: "nodes", value: "100", source: "file" },
        ],
        actions: [
          {
            id: "s-f-1",
            timeOffset: "—",
            label: "awaiting merges",
            policy: "allow",
            source: "file",
          },
        ],
        checkpoints: [{ id: "cp1", label: "cp1", status: "pending", timeOffset: "—" }],
        elementTree: [
          { id: "s-f-root", role: "oracle", name: "calc-collect", value: "pending", pinned: true },
        ],
        ...finalPos,
      },
      overrides["scale-final"],
    ),
  );
  edges.push({ id: "e-s-m1-f", from: "scale-merge-1", to: "scale-final", kind: "depends" });
  edges.push({ id: "e-s-m2-f", from: "scale-merge-2", to: "scale-final", kind: "depends" });

  const gPos = positionNode("group-extract", 3, 7.5, savedPositions, movableLayout);
  const groups: GroupCluster[] = [
    {
      id: "group-extract",
      stageGroup: "extract",
      label: "extract ×96",
      nodeIds: extractIds,
      x: gPos.x,
      y: gPos.y,
      expanded: Boolean(expandedGroups["group-extract"]),
    },
  ];

  const assisted = nodes.some(
    (n) => n.takeover?.resolvedAs === "fixed-it" || n.hold?.resolution === "fixed-it",
  );
  const needsYouNodeIds = nodes
    .filter((n) => (n.status === "hold" && !n.hold?.resolution) || n.status === "asks")
    .map((n) => n.id);

  return {
    scenario: "scale",
    runTitle: "Fleet batch: 96 supplier sheets (100 nodes / 12 streams)",
    runId: "run-scale-100-20261201",
    timelineT: t,
    assisted,
    nodes,
    edges,
    groups,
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
): CanvasSnapshot {
  return scenario === "scale"
    ? buildScaleSnapshot(t, overrides, savedPositions, movableLayout, expandedGroups)
    : buildW1Snapshot(t, overrides, savedPositions, movableLayout, expandedGroups);
}
