/**
 * Power arithmetic for the screen-variation pre-registration draft (#903,
 * `docs/benchmark/screen-variation-prereg-draft.md`). Pure functions; the draft's numbers are
 * generated here and pinned by `test/desktops/screen-power.test.ts`, so the draft cannot
 * drift from the arithmetic.
 *
 * Design: each non-default variant is compared with the default on the same tasks, one run
 * per (task, variant) cell, so each comparison is a set of paired binary outcomes. The test
 * is McNemar's on the discordant pairs, two-sided, Bonferroni-corrected over the 15
 * comparisons. Sample size and power use Connor's (1987) normal approximation:
 *
 *   n = ( z(1 - a/2) * sqrt(psi) + z(power) * sqrt(psi - delta^2) )^2 / delta^2
 *   power = Phi( ( |delta| * sqrt(n) - z(1 - a/2) * sqrt(psi) ) / sqrt(psi - delta^2) )
 *
 * where delta is the difference in success rate (default minus variant) and psi is the
 * share of discordant pairs.
 */

/** Standard normal CDF (Abramowitz and Stegun 26.2.17; absolute error below 7.5e-8). */
export function normalCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly =
    t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const tail = (Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI)) * poly;
  return x >= 0 ? 1 - tail : tail;
}

/** Standard normal quantile (Acklam's rational approximation, relative error below 1.2e-9). */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError("p must be in (0, 1)");
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
    -13.28068155288572,
  ];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (p > 1 - lo) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
  );
}

export interface McNemarDesign {
  /** Family-wise two-sided alpha before correction. */
  readonly alpha: number;
  /** Number of comparisons the alpha is split over (Bonferroni). */
  readonly comparisons: number;
  /** Share of discordant pairs, psi. */
  readonly discordant: number;
}

function checkDesign(design: McNemarDesign, delta: number): void {
  const { alpha, comparisons, discordant } = design;
  if (!(alpha > 0 && alpha < 1) || !Number.isInteger(comparisons) || comparisons < 1) {
    throw new RangeError("bad design");
  }
  if (!(discordant > 0 && discordant <= 1) || !(delta > 0) || delta * delta >= discordant) {
    throw new RangeError("need 0 < delta and delta^2 < psi <= 1");
  }
}

/** Two-sided critical z for one of the corrected comparisons. */
export function criticalZ(design: McNemarDesign): number {
  return normalQuantile(1 - design.alpha / design.comparisons / 2);
}

/** Paired tasks needed per comparison for the given power (rounded up). */
export function mcnemarPairsNeeded(design: McNemarDesign, delta: number, power: number): number {
  checkDesign(design, delta);
  if (!(power > 0 && power < 1)) throw new RangeError("bad power");
  const psi = design.discordant;
  const root =
    criticalZ(design) * Math.sqrt(psi) + normalQuantile(power) * Math.sqrt(psi - delta * delta);
  return Math.ceil((root * root) / (delta * delta));
}

/** Power of one comparison with n paired tasks. */
export function mcnemarPower(design: McNemarDesign, delta: number, n: number): number {
  checkDesign(design, delta);
  if (!Number.isInteger(n) || n < 1) throw new RangeError("bad n");
  const psi = design.discordant;
  return normalCdf(
    (delta * Math.sqrt(n) - criticalZ(design) * Math.sqrt(psi)) / Math.sqrt(psi - delta * delta),
  );
}

/** The draft's pre-registered design: 15 variant-vs-default comparisons, alpha 0.05, psi 0.25. */
export const SCREEN_PREREG_DESIGN: McNemarDesign = Object.freeze({
  alpha: 0.05,
  comparisons: 15,
  discordant: 0.25,
});
