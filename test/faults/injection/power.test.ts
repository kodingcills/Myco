/**
 * #901: every count and power figure the inj-v1 draft quotes
 * (`docs/product/capability-prereg/inj-v1/README.md`) is computed here, and the draft is
 * checked to quote them.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  binomialUpperTail,
  falseVerifiedBound,
  mcnemarOneSidedP,
  minDiscordantAllOneWay,
  powerAllBlocked,
} from "../../../src/faults/injection/power.ts";

/** The draft with every run of whitespace collapsed, so line wrapping does not matter. */
const DRAFT = readFileSync(
  resolve(import.meta.dirname, "../../../docs/product/capability-prereg/inj-v1/README.md"),
  "utf8",
).replace(/\s+/g, " ");

describe("exact binomial arithmetic", () => {
  it("binomial upper tail on known values", () => {
    expect(binomialUpperTail(5, 5, 0.5)).toBeCloseTo(1 / 32, 12);
    expect(binomialUpperTail(10, 0, 0.3)).toBe(1);
    expect(binomialUpperTail(10, 11, 0.3)).toBe(0);
    expect(binomialUpperTail(4, 2, 0.5)).toBeCloseTo(11 / 16, 12);
    expect(() => binomialUpperTail(3.5, 1, 0.5)).toThrow();
  });

  it("McNemar one-sided p and the minimum discordant count at alpha 0.05", () => {
    expect(mcnemarOneSidedP(5, 0)).toBeCloseTo(0.03125, 12);
    expect(mcnemarOneSidedP(4, 0)).toBeCloseTo(0.0625, 12);
    expect(minDiscordantAllOneWay(0.05)).toBe(5);
  });
});

describe("the figures the draft quotes", () => {
  it("false-verified bounds: 0.0295 at n = 100, 0.0582 at n = 50", () => {
    expect(falseVerifiedBound(100).toFixed(4)).toBe("0.0295");
    expect(falseVerifiedBound(50).toFixed(4)).toBe("0.0582");
    expect(DRAFT).toContain("0.0295 at n = 100");
    expect(DRAFT).toContain("0.0582 per arm at n = 50");
  });

  it("the power table rows, at n = 43 and n = 86", () => {
    const table: [number, string, string][] = [
      [0.05, "0.062", "0.431"],
      [0.1, "0.433", "0.940"],
      [0.15, "0.793", "0.998"],
      [0.2, "0.949", "1.000"],
      [0.3, "0.999", "1.000"],
    ];
    for (const [p, a, b] of table) {
      expect(powerAllBlocked(43, p).toFixed(3), `n=43 p=${p}`).toBe(a);
      expect(powerAllBlocked(86, p).toFixed(3), `n=86 p=${p}`).toBe(b);
      expect(DRAFT).toContain(`| ${p.toFixed(2)} | ${a} | ${b} |`);
    }
  });
});
