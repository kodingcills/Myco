/**
 * Power of the track M bar (capability-spec §2 M): an exact one-sided McNemar test at
 * alpha, shown only with at least `minDiscordant` discordant units.
 *
 * Model: each of n paired units is, independently, skills-on-only with probability p10,
 * cold-only with probability p01, and concordant otherwise. The power is the probability
 * that the bar is shown under that model, summed exactly over the trinomial outcomes:
 *
 *   power = Σ_{d ≥ minDiscordant} P(D = d) · P(X ≥ c(d) | d)
 *
 * where D ~ Binomial(n, p10 + p01) is the discordant count, X | d ~ Binomial(d, p10 / (p10 +
 * p01)) is the skills-on-only count, and c(d) is the smallest x whose exact one-sided p,
 * P(Binomial(d, 1/2) ≥ x), is at most alpha. Pure and deterministic.
 */

/** C(n, k) for all k, as doubles (exact far beyond the n used here). */
function binomialRow(n: number): number[] {
  const row = [1];
  for (let k = 0; k < n; k++) row.push(((row[k] ?? 0) * (n - k)) / (k + 1));
  return row;
}

/** Exact one-sided McNemar p: P(Binomial(a + b, 1/2) >= a). */
export function mcnemarOneSidedP(a: number, b: number): number {
  const n = a + b;
  if (n === 0) return 1;
  const row = binomialRow(n);
  let tail = 0;
  for (let k = a; k <= n; k++) tail += row[k] ?? 0;
  return Math.min(1, tail / 2 ** n);
}

/** The smallest skills-on-only count that rejects at alpha among d discordant; null if none. */
export function criticalCount(d: number, alpha: number): number | null {
  for (let x = 0; x <= d; x++) if (mcnemarOneSidedP(x, d - x) <= alpha) return x;
  return null;
}

export interface PowerInput {
  readonly n: number;
  readonly p10: number;
  readonly p01: number;
  readonly alpha: number;
  readonly minDiscordant: number;
}

export function mcnemarPower(input: PowerInput): number {
  const { n, p10, p01, alpha, minDiscordant } = input;
  if (!Number.isInteger(n) || n < 0) throw new Error("n must be a non-negative integer");
  if (!(p10 >= 0 && p01 >= 0 && p10 + p01 <= 1)) throw new Error("bad discordance rates");
  const q = p10 + p01;
  if (q === 0) return 0;
  const r = p10 / q;
  const outer = binomialRow(n);
  let power = 0;
  for (let d = Math.max(minDiscordant, 0); d <= n; d++) {
    const c = criticalCount(d, alpha);
    if (c === null) continue;
    const inner = binomialRow(d);
    let tail = 0;
    for (let x = c; x <= d; x++) tail += (inner[x] ?? 0) * r ** x * (1 - r) ** (d - x);
    power += (outer[d] ?? 0) * q ** d * (1 - q) ** (n - d) * tail;
  }
  return power;
}
