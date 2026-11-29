/**
 * #903 pre-registration draft arithmetic: the normal helpers against known values, McNemar
 * sample size and power (Connor 1987), and the draft's tables pinned to the code.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  criticalZ,
  mcnemarPairsNeeded,
  mcnemarPower,
  normalCdf,
  normalQuantile,
  SCREEN_PREREG_DESIGN,
} from "../../src/desktops/screen-power.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const DRAFT = readFileSync(join(ROOT, "docs/benchmark/screen-variation-prereg-draft.md"), "utf8");
const DELTAS = [0.1, 0.15, 0.2];
const NS = [50, 100, 117, 150, 200];

describe("normal helpers", () => {
  it.each([
    [0.975, 1.959964],
    [0.8, 0.841621],
    [0.5, 0],
    [0.01, -2.326348],
    [0.999, 3.090232],
  ])("quantile(%s) = %s", (p, z) => {
    expect(normalQuantile(p)).toBeCloseTo(z, 5);
  });

  it.each([
    [0, 0.5],
    [1.959964, 0.975],
    [-1, 0.158655],
    [3, 0.99865],
  ])("cdf(%s) = %s", (x, p) => {
    expect(normalCdf(x)).toBeCloseTo(p, 5);
  });

  it("quantile and cdf invert each other", () => {
    for (const p of [0.001, 0.03, 0.2, 0.5, 0.77, 0.99])
      expect(normalCdf(normalQuantile(p))).toBeCloseTo(p, 6);
  });

  it("refuses p outside (0, 1)", () => {
    expect(() => normalQuantile(0)).toThrow();
    expect(() => normalQuantile(1)).toThrow();
  });
});

describe("McNemar sample size and power", () => {
  it("the draft's design: 15 comparisons, alpha 0.05, psi 0.25, critical z 2.935", () => {
    expect(SCREEN_PREREG_DESIGN).toEqual({ alpha: 0.05, comparisons: 15, discordant: 0.25 });
    expect(criticalZ(SCREEN_PREREG_DESIGN)).toBeCloseTo(2.9352, 4);
  });

  it("matches the textbook single-comparison case (alpha 0.05, psi 0.2, delta 0.1, power 0.8)", () => {
    // (1.96 * sqrt(0.2) + 0.8416 * sqrt(0.19))^2 / 0.01 = 154.5 -> 155
    expect(mcnemarPairsNeeded({ alpha: 0.05, comparisons: 1, discordant: 0.2 }, 0.1, 0.8)).toBe(
      155,
    );
  });

  it("Bonferroni needs more pairs than one comparison, and power rises with n and delta", () => {
    const one = { ...SCREEN_PREREG_DESIGN, comparisons: 1 };
    expect(mcnemarPairsNeeded(SCREEN_PREREG_DESIGN, 0.15, 0.8)).toBeGreaterThan(
      mcnemarPairsNeeded(one, 0.15, 0.8),
    );
    expect(mcnemarPower(SCREEN_PREREG_DESIGN, 0.15, 200)).toBeGreaterThan(
      mcnemarPower(SCREEN_PREREG_DESIGN, 0.15, 100),
    );
    expect(mcnemarPower(SCREEN_PREREG_DESIGN, 0.2, 100)).toBeGreaterThan(
      mcnemarPower(SCREEN_PREREG_DESIGN, 0.15, 100),
    );
  });

  it("the pairs needed give at least the asked power, and one fewer pair gives less", () => {
    for (const d of DELTAS) {
      const n = mcnemarPairsNeeded(SCREEN_PREREG_DESIGN, d, 0.8);
      expect(mcnemarPower(SCREEN_PREREG_DESIGN, d, n)).toBeGreaterThanOrEqual(0.8);
      expect(mcnemarPower(SCREEN_PREREG_DESIGN, d, n - 1)).toBeLessThan(0.8);
    }
  });

  it("refuses an impossible design", () => {
    expect(() => mcnemarPairsNeeded(SCREEN_PREREG_DESIGN, 0.5, 0.8)).toThrow(); // delta^2 >= psi
    expect(() => mcnemarPower(SCREEN_PREREG_DESIGN, 0.1, 0)).toThrow();
    expect(() => mcnemarPower({ ...SCREEN_PREREG_DESIGN, comparisons: 0 }, 0.1, 10)).toThrow();
  });
});

describe("the draft's tables are the code's numbers", () => {
  it("pairs needed per delta", () => {
    expect(DELTAS.map((d) => mcnemarPairsNeeded(SCREEN_PREREG_DESIGN, d, 0.8))).toEqual([
      354, 156, 86,
    ]);
    for (const d of DELTAS) {
      const n = mcnemarPairsNeeded(SCREEN_PREREG_DESIGN, d, 0.8);
      expect(DRAFT).toContain(`| ${d.toFixed(2)} | ${n} |`);
    }
  });

  it("power by N and delta", () => {
    for (const n of NS) {
      const cells = DELTAS.map((d) => mcnemarPower(SCREEN_PREREG_DESIGN, d, n).toFixed(3));
      expect(DRAFT).toContain(`| ${n} | ${cells.join(" | ")} |`);
    }
  });

  it("states the critical z and that it is a draft under the live-run rule", () => {
    expect(DRAFT).toContain(`critical z ${criticalZ(SCREEN_PREREG_DESIGN).toFixed(3)}`);
    expect(DRAFT).toContain("**Status: DRAFT. Not frozen, not hashed, no data.**");
    expect(DRAFT).toContain("The live-run rule applies");
  });
});
