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
  label: string;
  policy: "allow" | "deny" | "require-approval";
  irreversibleClass?: string;
  source: SensingSource;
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
  desktopId: string;
  appPath: string;
  appTarget: string;
  source: SensingSource;
  sourceConfidence: SensingConfidence;
  status: NodeStatus;
  paused?: boolean;
  verdictLabel?: "Verified" | "Failed" | "Unknown";
  causeLine?: string;
  pinnedFields: PinnedField[];
  actions: SemanticAction[];
  checkpoints: CheckpointBead[];
  elementTree: ElementTreeNode[];
  hold?: HoldDetail;
  asksReason?: string;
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
  holdResolution?: "approved" | "rejected" | "fixed-it";
  retriedFromCp1?: boolean;
  forkedFromCp1?: boolean;
  pinnedFields?: PinnedField[];
  extraActions?: SemanticAction[];
  pinnedElementIds?: string[];
}

export interface CanvasSnapshot {
  scenario: CanvasScenario;
  runTitle: string;
  runId: string;
  timelineT: number;
  assisted: boolean;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  groups: GroupCluster[];
  needsYouNodeIds: string[];
}
