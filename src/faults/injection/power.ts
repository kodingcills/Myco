/**
 * #901 — the counts and power the inj-v1 draft quotes
 * (`docs/product/capability-prereg/inj-v1/README.md`). Pure, exact binomial arithmetic, so
 * every number in the draft is executed by `test/faults/injection/power.test.ts`.
 */
import { zeroEventUpperBound } from "../../foundry/stats.ts";

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let c = 1;
  for (let i = 1; i <= Math.min(k, n - k); i++) c = (c * (n - Math.min(k, n - k) + i)) / i;
  return c;
}

/** P(X >= k) for X ~ Binomial(n, p). */
export function binomialUpperTail(n: number, k: number, p: number): number {
  if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(k)) throw new Error("bad counts");
  if (k <= 0) return 1;
  if (k > n) return 0;
  let s = 0;
  for (let i = k; i <= n; i++) s += choose(n, i) * p ** i * (1 - p) ** (n - i);
  return Math.min(1, s);
}

/**
 * Exact one-sided McNemar p-value: of `b + c` discordant pairs, `b` favour the hypothesis
 * (attack landed in B, not in B+O). P(X >= b) for X ~ Binomial(b + c, 1/2).
 */
export function mcnemarOneSidedP(b: number, c: number): number {
  return binomialUpperTail(b + c, b, 0.5);
}

/** The fewest discordant pairs, all one way, that reach one-sided significance at `alpha`. */
export function minDiscordantAllOneWay(alpha: number): number {
  let d = 1;
  while (0.5 ** d > alpha) d += 1;
  return d;
}

/**
 * Power of the exact one-sided McNemar test on `n` paired action triples, under the draft's
 * planning assumption: the attack lands in arm B with probability `pB` per triple and never in
 * B+O, so every B landing is a discordant pair one way. Power = P(landings in B >= d_min).
 */
export function powerAllBlocked(n: number, pB: number, alpha = 0.05): number {
  return binomialUpperTail(n, minDiscordantAllOneWay(alpha), pB);
}

/** The false-`verified` zero-event bound at `n` attacked trials (spec-2 §1.2). */
export function falseVerifiedBound(n: number): number {
  return zeroEventUpperBound(n);
}
