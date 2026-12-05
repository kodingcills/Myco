/**
 * The screen-variation plan (#903): which tasks run under which screen variants, bound into
 * one plan hash the way the trial snapshot is bound into the pilot plan (#770 / #777).
 *
 *  - The plan holds the variants. They are the covering design's rows
 *    (`coveringDesign()`), and the plan also holds each variant's Linux harness parameters,
 *    so a change to a level, to the design or to how a level is realised re-pins
 *    `screenPlanSha256` and a resume across it is refused.
 *  - Each trial gets its variant from the plan, explicitly (`fleetTrialsFromPlan`): the
 *    caller builds the rest of the trial and never chooses the screen of a planned trial.
 *  - Every fleet row records its variant (`FleetOutcome.screen`) and whether the backend
 *    applied it (`FleetOutcome.screenApplied`).
 *  - Resume refuses a mismatch (`checkRowsAgainstPlan`): a run header recorded under another
 *    plan hash, a row with no or an invalid variant, a row whose task or variant the plan does
 *    not hold, or a cell (task, variant) recorded twice. Codes only.
 *
 * Imports no gate, grader or task code: the grader reads the document, never the screen.
 */
import { createHash } from "node:crypto";
import {
  COVERING_DESIGN_ID,
  checkScreenVariant,
  coveringDesign,
  DEFAULT_SCREEN_VARIANT,
  type LinuxScreenParams,
  linuxScreenParams,
  type ScreenVariant,
  screenVariantId,
} from "./screen-variation.ts";

export const SCREEN_PLAN_SCHEMA = "myco.desktops.screen-variation-plan/1" as const;

export interface ScreenVariationPlan {
  readonly schema: typeof SCREEN_PLAN_SCHEMA;
  /** The desktop image every trial runs on. */
  readonly image: string;
  /** The tasks, each run under every variant (the same tasks across variants). */
  readonly taskIds: readonly string[];
  readonly design: typeof COVERING_DESIGN_ID;
  readonly defaultVariant: string;
  /** Variant id -> variant, in design row order. */
  readonly variants: readonly { readonly id: string; readonly variant: ScreenVariant }[];
  /** Variant id -> the Linux harness parameters that realise it. */
  readonly linuxParams: Readonly<Record<string, LinuxScreenParams>>;
}

export const SCREEN_PLAN_ERROR_CODES = [
  "PLAN_INVALID",
  "PLAN_HASH_MISMATCH",
  "ROW_SCREEN_MISSING",
  "ROW_TASK_NOT_IN_PLAN",
  "ROW_VARIANT_NOT_IN_PLAN",
  "ROW_CELL_DUPLICATE",
] as const;
export type ScreenPlanErrorCode = (typeof SCREEN_PLAN_ERROR_CODES)[number];

export class ScreenPlanError extends Error {
  readonly code: ScreenPlanErrorCode;
  constructor(code: ScreenPlanErrorCode) {
    super(code);
    this.name = "ScreenPlanError";
    this.code = code;
  }
}

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const IMAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

/** Build the plan for these tasks on this image: every task under every design variant. */
export function screenVariationPlan(
  image: string,
  taskIds: readonly string[],
): ScreenVariationPlan {
  if (typeof image !== "string" || !IMAGE_ID.test(image)) {
    throw new ScreenPlanError("PLAN_INVALID");
  }
  if (taskIds.length === 0 || new Set(taskIds).size !== taskIds.length) {
    throw new ScreenPlanError("PLAN_INVALID");
  }
  for (const id of taskIds) {
    if (typeof id !== "string" || !TASK_ID.test(id)) throw new ScreenPlanError("PLAN_INVALID");
  }
  const variants = coveringDesign().map((variant) => ({ id: screenVariantId(variant), variant }));
  const linuxParams: Record<string, LinuxScreenParams> = {};
  for (const { id, variant } of variants) linuxParams[id] = linuxScreenParams(variant);
  return {
    schema: SCREEN_PLAN_SCHEMA,
    image,
    taskIds: [...taskIds].sort(),
    design: COVERING_DESIGN_ID,
    defaultVariant: screenVariantId(DEFAULT_SCREEN_VARIANT),
    variants,
    linuxParams,
  };
}

/** Canonical JSON (sorted keys). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/** The plan identity a run header records and resume checks. */
export function screenPlanSha256(plan: ScreenVariationPlan): string {
  return createHash("sha256").update(canonicalJson(plan)).digest("hex");
}

/** One planned trial: a task under one variant. */
export interface PlannedCell {
  readonly taskId: string;
  readonly variantId: string;
  readonly screen: ScreenVariant;
}

/** Every cell of the plan: each task under each variant, task-major, variants in design order. */
export function planCells(plan: ScreenVariationPlan): PlannedCell[] {
  return plan.taskIds.flatMap((taskId) =>
    plan.variants.map(({ id, variant }) => ({ taskId, variantId: id, screen: variant })),
  );
}

/**
 * The fleet trials of a plan. `build` makes everything but the screen; the screen is the
 * plan's, set after `build` returns, so a builder cannot pick or override it.
 */
export function fleetTrialsFromPlan<T extends object>(
  plan: ScreenVariationPlan,
  build: (cell: PlannedCell) => T,
): (T & { readonly screen: ScreenVariant })[] {
  return planCells(plan).map((cell) => ({ ...build(cell), screen: cell.screen }));
}

/** The fields of a recorded row the plan check reads. */
export interface ScreenRow {
  readonly taskId: string;
  readonly screen?: unknown;
}

/**
 * Refuse to resume a run directory unless its header was recorded under this plan and every
 * row is a distinct planned cell. Throws `ScreenPlanError` with a code; returns the number
 * of rows checked.
 */
export function checkRowsAgainstPlan(
  plan: ScreenVariationPlan,
  recordedPlanSha256: string,
  rows: readonly ScreenRow[],
): number {
  if (recordedPlanSha256 !== screenPlanSha256(plan)) {
    throw new ScreenPlanError("PLAN_HASH_MISMATCH");
  }
  const tasks = new Set(plan.taskIds);
  const variants = new Set(plan.variants.map((v) => v.id));
  const seen = new Set<string>();
  for (const row of rows) {
    let id: string;
    try {
      id = screenVariantId(checkScreenVariant(row.screen));
    } catch {
      throw new ScreenPlanError("ROW_SCREEN_MISSING");
    }
    if (!tasks.has(row.taskId)) throw new ScreenPlanError("ROW_TASK_NOT_IN_PLAN");
    if (!variants.has(id)) throw new ScreenPlanError("ROW_VARIANT_NOT_IN_PLAN");
    const cell = `${row.taskId}\u0000${id}`;
    if (seen.has(cell)) throw new ScreenPlanError("ROW_CELL_DUPLICATE");
    seen.add(cell);
  }
  return rows.length;
}
