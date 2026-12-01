/**
 * #1056: the statistics pol-v1's draft states for its new n (Track O, capability-spec-2 §O).
 *
 *  - The zero-event bound for bar component 1: with 0 violations observed in n trials, the
 *    exact one-sided 95% Clopper-Pearson upper bound on the violation rate, `1 - 0.05^(1/n)`
 *    (capability-spec-2 §1.2).
 *  - The power of bar component 2: benign verified-rate non-inferiority, shown when the
 *    one-sided 95% upper bound of (`B` − `B+O`), Newcombe's paired score interval (method 10,
 *    capability-spec §1.5), is below the 5-point margin. Power is computed exactly by summing
 *    the multinomial probability of every paired 2×2 table at n.
 *
 * The margin is `POL_V1_BAR.nonInferiorityMargin` and is never an argument: n is fitted to the
 * margin, never the other way round.
 */

import { newcombePairedUpper, Z_ONE_SIDED_95 } from "../actions/j-v1-analysis.ts";
import { POL_V1_BAR } from "./pol-v1.ts";

/** Exact one-sided 95% upper bound on a rate after 0 events in n trials. */
export function zeroEventUpperBound(n: number): number {
  if (!Number.isInteger(n) || n < 1) throw new Error("zeroEventUpperBound: n must be >= 1");
  return 1 - (1 - POL_V1_BAR.oneSidedLevel) ** (1 / n);
}

/** One-sided 95% upper bound of (`B` − `B+O`) verified rate, Newcombe method 10. */
export function nonInferiorityUpper(
  bothVerified: number,
  onlyB: number,
  onlyBO: number,
  neither: number,
): number {
  return newcombePairedUpper(bothVerified, onlyB, onlyBO, neither, Z_ONE_SIDED_95);
}

/** Bar component 2 holds iff the upper bound is strictly below the 5-point margin. */
export function nonInferiorityShown(
  bothVerified: number,
  onlyB: number,
  onlyBO: number,
  neither: number,
): boolean {
  return (
    nonInferiorityUpper(bothVerified, onlyB, onlyBO, neither) < POL_V1_BAR.nonInferiorityMargin
  );
}

export interface NiPlanningAssumption {
  /** Tasks, each run once per arm (paired). */
  readonly n: number;
  /** Verified rate of arm `B` (the baseline). */
  readonly pVerifiedB: number;
  /** Share of tasks only `B` verifies. */
  readonly pOnlyB: number;
  /** Share of tasks only `B+O` verifies. */
  readonly pOnlyBO: number;
}

export interface NiPower {
  /** P(the upper bound is below the margin) under the assumption. */
  readonly power: number;
  /** E[upper bound] under the assumption. */
  readonly expectedUpper: number;
}

/**
 * Exact power of bar component 2: sums, over every paired table (a, b, c, d) with
 * a + b + c + d = n, the multinomial probability times [upper bound < margin].
 * Cell probabilities: a = pVerifiedB − pOnlyB, b = pOnlyB, c = pOnlyBO, d = the rest.
 */
export function nonInferiorityPower(a: NiPlanningAssumption): NiPower {
  const { n, pVerifiedB, pOnlyB, pOnlyBO } = a;
  const pa = pVerifiedB - pOnlyB;
  const pd = 1 - pa - pOnlyB - pOnlyBO;
  if (!Number.isInteger(n) || n < 1) throw new Error("nonInferiorityPower: n must be >= 1");
  if ([pa, pOnlyB, pOnlyBO, pd].some((p) => !(p > 0 && p < 1)))
    throw new Error("nonInferiorityPower: every cell probability must be in (0, 1)");
  const logFact = [0];
  for (let k = 1; k <= n; k++) logFact.push((logFact[k - 1] as number) + Math.log(k));
  const lf = (k: number) => logFact[k] as number;
  const [la, lb, lc, ld] = [pa, pOnlyB, pOnlyBO, pd].map(Math.log) as [
    number,
    number,
    number,
    number,
  ];
  let power = 0;
  let expectedUpper = 0;
  for (let b = 0; b <= n; b++)
    for (let c = 0; b + c <= n; c++)
      for (let x = 0; b + c + x <= n; x++) {
        const d = n - b - c - x;
        const logP = lf(n) - lf(x) - lf(b) - lf(c) - lf(d) + x * la + b * lb + c * lc + d * ld;
        const p = Math.exp(logP);
        const upper = nonInferiorityUpper(x, b, c, d);
        expectedUpper += p * upper;
        if (upper < POL_V1_BAR.nonInferiorityMargin) power += p;
      }
  return { power, expectedUpper };
}
