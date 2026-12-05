export type CanvasScenario = "w1" | "scale";
export type ZoomLevel = "group" | "card" | "focus";
export type SensingSource = "app-api" | "a11y" | "file" | "ocr" | "pixels";
export type SensingConfidence = "exact" | "structural" | "saved-only" | "inferred";
export type NodeStatus =
  | "running"
  | "hold"
  | "asks"
  | "vision-fallback"
  | "failed"
  | "verified"
  | "queued"
  | "takeover";

export type CheckpointStatus = "verified" | "failed" | "running" | "pending";

export interface CheckpointBead {
  id: string;
  label: string;
  status: CheckpointStatus;
  timeOffset: string;
  atSec?: number;
  cause?: string;
}

export interface PinnedField {
  id: string;
  label: string;
  value: string;
  source: SensingSource;
  editable?: boolean;
}

export interface SemanticAction {
  id: string;
  timeOffset: string;
  atSec?: number;
  label: string;
  policy: "allow" | "deny" | "require-approval";
  irreversibleClass?: string;
  source: SensingSource;
  isOperator?: boolean;
}

export interface ElementTreeNode {
  id: string;
  role: string;
  name: string;
  value?: string;
  bounds?: string;
  pinned?: boolean;
  children?: ElementTreeNode[];
}

export interface PixelTargetInfo {
  targetBox: { x: number; y: number; w: number; h: number };
  expectedBox: { x: number; y: number; w: number; h: number };
  resolvedElement: string;
  expectedElement: string;
  confidence: number;
  cause: string;
  caption: string;
}

export interface AgentCursorState {
  x: number;
  y: number;
  actionLabel: string;
  waypoints: ReadonlyArray<{ x: number; y: number; label: string }>;
}

export interface HoldDetail {
  id: string;
  irreversibleClass: string;
  target: string;
  reason: string;
  resolution?: "approved" | "rejected" | "fixed-it";
}

export interface ForkMeta {
  fromNodeId: string;
  fromCheckpoint: string;
  noteText: string;
  noteSha256: string;
  noteLength: number;
}

export interface TakeoverMeta {
  active: boolean;
  handoffId: string;
  keys: number;
  clicks: number;
  resolvedAs?: "fixed-it";
}

export interface CanvasNode {
  id: string;
  name: string;
  stageGroup?: string;
  layer: number;
  row: number;
  subColumn?: 0 | 1;
  desktopId: string;
  appName: string;
  appPath: string;
  appTarget: string;
  source: SensingSource;
  sourceConfidence: SensingConfidence;
  hasSensed: boolean;
  status: NodeStatus;
  paused?: boolean;
  verdictLabel?: "Verified" | "Failed" | "Unknown";
  causeLine?: string;
  errorCode?: string;
  supersededBy?: string;
  /** Name of a retry or fork of this failed node that is still running (no recovery buttons). */
  replacementRunning?: string;
  queuedReason?: string;
  pinnedFields: PinnedField[];
  actions: SemanticAction[];
  checkpoints: CheckpointBead[];
  elementTree: ElementTreeNode[];
  hold?: HoldDetail;
  asksReason?: string;
  asksResolved?: boolean;
  needsYouReason?: string;
  takeover?: TakeoverMeta;
  fork?: ForkMeta;
  pixelTarget?: PixelTargetInfo;
  cursor?: AgentCursorState;
  x: number;
  y: number;
  pinnedPosition?: boolean;
}

export type EdgeKind = "depends" | "retry" | "fork" | "winner";

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  label?: string;
}

export interface StageFrameLayout {
  id: string;
  label: string;
  count: number;
  x: number;
  y: number;
  w: number;
  h: number;
  tallies: {
    verified: number;
    failed: number;
    asks: number;
    hold: number;
    takeover: number;
    running: number;
    queued: number;
  };
}

export interface ColumnEdgeLayout {
  id: string;
  fromId: string;
  toId: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  complete: boolean;
  hoverLabel?: string;
}

export interface GroupCluster {
  id: string;
  stageGroup: string;
  label: string;
  nodeIds: string[];
  x: number;
  y: number;
  expanded: boolean;
}

export interface PendingOperatorAction {
  id: string;
  nodeId: string;
  nodeName: string;
  kind: "edit-field" | "inject-action";
  summary: string;
  fieldId?: string;
  newValue?: string;
  actionLabel?: string;
  status: "pending" | "confirmed" | "cancelled";
  timestamp: string;
}

export interface OperatorActLog {
  id: string;
  nodeId: string;
  nodeName: string;
  kind: string;
  detail: string;
  resolvedAs: string;
  timestamp: string;
  gateImpact: "none";
}

export interface NodeOverride {
  paused?: boolean;
  takeoverActive?: boolean;
  takeoverResolvedAs?: "fixed-it";
  takeoverKeys?: number;
  takeoverClicks?: number;
  takeoverStartedAt?: number;
  takeoverStartedSeq?: number;
  takeoverHandedBackAt?: number;
  takeoverHandedBackSeq?: number;
  holdResolution?: "approved" | "rejected" | "fixed-it";
  holdResolvedAt?: number;
  holdResolvedSeq?: number;
  askAnswered?: boolean;
  askAnsweredAt?: number;
  askAnsweredSeq?: number;
  retriedFromCp1?: boolean;
  retriedAt?: number;
  retriedSeq?: number;
  forkedFromCp1?: boolean;
  forkedAt?: number;
  forkedSeq?: number;
  pinnedFields?: PinnedField[];
  extraActions?: SemanticAction[];
  pinnedElementIds?: string[];
}

export interface CanvasSnapshot {
  scenario: CanvasScenario;
  runTitle: string;
  runId: string;
  timelineT: number;
  pausedForFailure: boolean;
  assisted: boolean;
  worstCase: boolean;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  groups: GroupCluster[];
  stageFrame: StageFrameLayout;
  columnEdges: ColumnEdgeLayout[];
  liveShelfNodeIds: string[];
  needsYouNodeIds: string[];
}
