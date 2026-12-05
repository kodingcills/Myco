/**
 * #919: Q's own version guard in `projectEpisode`. `validateEpisode` (src/episode) refuses every
 * version it does not know, so this guard is reached only if src/episode learns a version before
 * Q mirrors it. Here `validateEpisode` is replaced by a stub that accepts anything, so the guard
 * alone decides: v1 and v2 are referenced under their own version, any other version is refused
 * with the closed `EPISODE_VERSION_UNSUPPORTED`, never referenced as v1 or v2.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/episode/validate.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/episode/validate.ts")>();
  return { ...real, validateEpisode: () => [] };
});

const { EPISODE_VERSION_UNSUPPORTED, projectEpisode } = await import(
  "../../src/proof/episode-ref.ts"
);
const { sampleEpisode } = await import("./fixture.ts");

describe("projectEpisode's version guard (validateEpisode stubbed to accept)", () => {
  it("references v1 and v2 under their own version", () => {
    for (const schema of ["myco.episode/1", "myco.episode/2"]) {
      const r = projectEpisode(sampleEpisode({ schema }));
      expect(r.ok && r.projection.ref.schema, schema).toBe(schema);
    }
  });

  it("refuses any other version with the closed message, never as v1 or v2", () => {
    for (const schema of ["myco.episode/3", "myco.episode/0", "", "myco.episode/2 ", null]) {
      expect(projectEpisode(sampleEpisode({ schema })), String(schema)).toEqual({
        ok: false,
        errors: [EPISODE_VERSION_UNSUPPORTED],
      });
    }
  });
});
