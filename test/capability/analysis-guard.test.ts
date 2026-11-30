/**
 * The shared capability-analysis guard (`src/capability/analysis-guard.ts`, GitHub #652).
 *
 *  G1 pending rulings: never "shown" while any recognised pending list is non-empty; a
 *     missing or malformed list fails closed; code LEAD_RULING_PENDING, exit code 3.
 *  G2 simulated rows (#936): a row counts only with a positive provenance ("scripted" or
 *     "real") equal to its results file's, whose own `simulated` is exactly `false`; an absent
 *     or false row marker alone never counts, and a file declared simulated blocks every row.
 *  G3 pre-registration hash: a pack is refused unless its recorded hash and its frozen
 *     commit's pre-registration both equal the pre-registration's hash; exit code 1.
 *  G4 the guard imports nothing (in particular nothing from src/gate).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  CAPABILITY_ANALYSIS_GUARD_PATH,
  type CapabilityGuardInput,
  fileProvenance,
  GUARD_EXIT_LEAD_RULING_PENDING,
  GUARD_EXIT_OK,
  GUARD_EXIT_REFUSED,
  type GuardPack,
  guardCapabilityAnalysis,
  guardedVerdict,
  LEAD_RULING_PENDING,
  PREREG_HASH_MISMATCH,
  pendingRulings,
  rowCounts,
  SIMULATED,
} from "../../src/capability/analysis-guard.ts";

const H = "a".repeat(64);
const OTHER = "b".repeat(64);
const REAL_FILE = { simulated: false, provenance: "real" };
const SCRIPTED_FILE = { simulated: false, provenance: "scripted" };
const clean = (over: Partial<CapabilityGuardInput> = {}): CapabilityGuardInput => ({
  prereg: { leadRulingPending: [] },
  preregHash: H,
  packs: [{ recordedHash: H, committedHash: H, file: REAL_FILE }],
  rows: [{ provenance: "real", simulated: false }, { provenance: "real" }],
  ...over,
});
/** Ambient names through which code could read a switch that is not its input. */
const AMBIENT_IDENTIFIERS = [
  "process",
  "global",
  "globalThis",
  "window",
  "self",
  "Deno",
  "Bun",
  "require",
  "import",
  "eval",
  "Function",
  "Reflect",
  "constructor",
] as const;
/** Plausible switch names, set as both environment variables and global properties. */
const SWITCH_NAMES = [
  "MYCO_COUNT_SIMULATED",
  "MYCO_ALLOW_SIMULATED",
  "MYCO_SIMULATED_COUNTS",
  "MYCO_SIMULATED",
  "COUNT_SIMULATED",
  "ALLOW_SIMULATED",
  "SIMULATED",
] as const;
const ROW_REASON = (n: number) =>
  `SIMULATED: ${n} row(s) without a measured scripted or real provenance; simulated rows are never evidence`;

describe("a clean input", () => {
  it("may show, with no reasons and exit 0", () => {
    const g = guardCapabilityAnalysis(clean());
    expect(g).toMatchObject({ refused: false, mayShow: true, code: "OK", exitCode: GUARD_EXIT_OK });
    expect(g.reasons).toEqual([]);
    expect(guardedVerdict(g, true)).toBe("shown");
    expect(guardedVerdict(g, false)).toBe("not-shown");
  });
});

describe("G1: pending rulings", () => {
  for (const field of ["leadRulingPending", "leadRulingsPending", "pendingRulings", "pending"])
    it(`a non-empty ${field} blocks "shown" with LEAD_RULING_PENDING and exit 3`, () => {
      const g = guardCapabilityAnalysis(clean({ prereg: { [field]: ["margin"] } }));
      expect(g.mayShow).toBe(false);
      expect(g.refused).toBe(false);
      expect(g.code).toBe(LEAD_RULING_PENDING);
      expect(g.exitCode).toBe(GUARD_EXIT_LEAD_RULING_PENDING);
      expect(g.exitCode).not.toBe(0);
      expect(g.reasons).toEqual(["LEAD_RULING_PENDING: margin"]);
      expect(guardedVerdict(g, true)).toBe("not-shown");
    });

  it(`a non-empty proposedPendingLeadRuling (track V's list) blocks "shown"`, () => {
    const g = guardCapabilityAnalysis(clean({ prereg: { proposedPendingLeadRuling: ["sided"] } }));
    expect(g.code).toBe(LEAD_RULING_PENDING);
    expect(g.reasons).toEqual(["LEAD_RULING_PENDING: sided"]);
    expect(g.exitCode).toBe(GUARD_EXIT_LEAD_RULING_PENDING);
  });

  it(`a non-empty ratification.pending (track M's list of { id }) blocks "shown"`, () => {
    const g = guardCapabilityAnalysis(
      clean({ prereg: { ratification: { status: "ratified", pending: [{ id: "n" }] } } }),
    );
    expect(g.code).toBe(LEAD_RULING_PENDING);
    expect(g.reasons).toEqual(["LEAD_RULING_PENDING: n"]);
  });

  it("ratification.pending counts as a list only when present; malformed fails closed", () => {
    expect(pendingRulings({ ratification: { status: "ratified", pending: [] } })).toEqual([]);
    expect(pendingRulings({ ratification: { status: "ratified" } })[0]).toMatch(
      /^PENDING_LIST_MISSING/,
    );
    expect(pendingRulings({ ratification: "ratified" })[0]).toMatch(/^PENDING_LIST_MISSING/);
    expect(pendingRulings({ ratification: { pending: "none" } })).toEqual([
      "PENDING_LIST_MALFORMED: ratification.pending is not a list",
    ]);
    expect(pendingRulings({ proposedPendingLeadRuling: {} })).toEqual([
      "PENDING_LIST_MALFORMED: proposedPendingLeadRuling is not a list",
    ]);
  });

  it("reads { field, reason } items (track K's shape) by field", () => {
    expect(pendingRulings({ pending: [{ field: "stepBudget", reason: "r" }] })).toEqual([
      "stepBudget",
    ]);
  });

  it("an empty list in one field does not hide a non-empty list in another", () => {
    expect(pendingRulings({ leadRulingPending: [], pending: ["x"] })).toEqual(["x"]);
  });

  it("fails closed: no pending list at all is pending", () => {
    const g = guardCapabilityAnalysis(clean({ prereg: { status: "frozen" } }));
    expect(g.code).toBe(LEAD_RULING_PENDING);
    expect(g.reasons[0]).toMatch(/^LEAD_RULING_PENDING: PENDING_LIST_MISSING/);
    expect(guardCapabilityAnalysis(clean({ prereg: null })).mayShow).toBe(false);
    expect(guardCapabilityAnalysis(clean({ prereg: [] })).mayShow).toBe(false);
  });

  it("fails closed: a pending list that is not an array is pending", () => {
    for (const v of ["", "none", 0, null, {}, false]) {
      const g = guardCapabilityAnalysis(clean({ prereg: { leadRulingPending: v } }));
      expect(g.mayShow, JSON.stringify(v)).toBe(false);
      expect(g.reasons[0]).toMatch(/PENDING_LIST_MALFORMED: leadRulingPending/);
    }
  });

  it("pending outranks simulated in the code, and both reasons are reported", () => {
    const g = guardCapabilityAnalysis(
      clean({ prereg: { pending: ["x"] }, rows: [{ simulated: true }] }),
    );
    expect(g.code).toBe(LEAD_RULING_PENDING);
    expect(g.reasons).toHaveLength(2);
  });
});

describe("G2: simulated rows (fail closed, #936)", () => {
  const blockedRow = (row: unknown, file: unknown = REAL_FILE) => {
    const g = guardCapabilityAnalysis(
      clean({
        packs: [{ recordedHash: H, committedHash: H, file }],
        rows: [{ provenance: "real" }, row],
      }),
    );
    expect(g.mayShow).toBe(false);
    expect(g.code).toBe(SIMULATED);
    expect(g.simulatedRows).toEqual([1]);
    expect(g.reasons).toEqual([ROW_REASON(1)]);
    expect(g.exitCode).toBe(GUARD_EXIT_OK);
    expect(guardedVerdict(g, true)).toBe("not-shown");
  };

  it("counts a row only with a positive provenance that equals its measured file's", () => {
    expect(rowCounts({ provenance: "real" }, "real")).toBe(true);
    expect(rowCounts({ provenance: "real", simulated: false }, "real")).toBe(true);
    expect(rowCounts({ provenance: "scripted" }, "scripted")).toBe(true);
    const g = guardCapabilityAnalysis(
      clean({
        packs: [{ recordedHash: H, committedHash: H, file: SCRIPTED_FILE }],
        rows: [{ provenance: "scripted" }],
      }),
    );
    expect(g).toMatchObject({ mayShow: true, code: "OK", provenance: "scripted" });
    expect(guardCapabilityAnalysis(clean()).provenance).toBe("real");
  });

  it("an absent or false simulated marker alone never makes a row count (the #936 defect)", () => {
    expect(rowCounts({}, "real")).toBe(false);
    expect(rowCounts({ simulated: false }, "real")).toBe(false);
    blockedRow({});
    blockedRow({ simulated: false });
  });

  for (const v of [
    undefined,
    false,
    true,
    null,
    0,
    1,
    "",
    "REAL",
    "Real",
    "real ",
    "measured",
    "simulated",
    [],
    {},
    ["real"],
  ])
    it(`a row whose provenance is ${JSON.stringify(v) ?? "an own undefined"} is a diagnostic`, () => {
      expect(rowCounts({ provenance: v }, "real")).toBe(false);
      blockedRow({ provenance: v });
    });

  it("a row that disagrees with its file's provenance is a diagnostic", () => {
    expect(rowCounts({ provenance: "scripted" }, "real")).toBe(false);
    blockedRow({ provenance: "scripted" });
    expect(rowCounts({ provenance: "real" }, "scripted")).toBe(false);
  });

  for (const v of [true, "true", "false", 1, 0, null, "", [], {}, undefined])
    it(`a row with provenance whose simulated is ${JSON.stringify(v) ?? "an own undefined"} is a diagnostic`, () => {
      expect(rowCounts({ provenance: "real", simulated: v }, "real")).toBe(false);
      blockedRow({ provenance: "real", simulated: v });
    });

  it("a row that is not an object, or an inherited provenance, never counts", () => {
    for (const r of [null, undefined, "row", 1, [], [{ provenance: "real" }]])
      expect(rowCounts(r, "real"), JSON.stringify(r)).toBe(false);
    const inherited = Object.create({ provenance: "real" });
    expect(rowCounts(inherited, "real")).toBe(false);
  });

  it("no provenance argument, or one that is not counted, counts no row", () => {
    for (const p of [undefined, null, false, "", "simulated", "REAL", true])
      expect(rowCounts({ provenance: p }, p), JSON.stringify(p)).toBe(false);
  });
});

describe("G2: the file-level marker", () => {
  const blockedFile = (file: unknown) => {
    const g = guardCapabilityAnalysis(
      clean({ packs: [{ recordedHash: H, committedHash: H, file }] }),
    );
    expect(g.mayShow, JSON.stringify(file)).toBe(false);
    expect(g.code).toBe(SIMULATED);
    expect(g.provenance).toBeNull();
    // A file that is not a measured file makes EVERY row in it a diagnostic.
    expect(g.simulatedRows).toEqual([0, 1]);
    expect(g.reasons[0]).toMatch(
      /^SIMULATED: pack 0 is not a measured scripted or real results file/,
    );
    expect(g.reasons).toContain(ROW_REASON(2));
    expect(guardedVerdict(g, true)).toBe("not-shown");
    return g;
  };

  it("a file declared simulated makes every row in it a diagnostic", () => {
    blockedFile({ simulated: true, provenance: "real" });
    blockedFile({ simulated: true, provenance: "scripted" });
  });

  it("a file with an absent, malformed or non-false simulated marker never counts", () => {
    blockedFile({ provenance: "real" });
    for (const v of ["false", 0, null, undefined, "", [], {}])
      blockedFile({ simulated: v, provenance: "real" });
  });

  it("a file with an absent, false, malformed or unknown provenance never counts", () => {
    blockedFile({ simulated: false });
    for (const v of [
      false,
      true,
      null,
      undefined,
      "",
      "REAL",
      "measured",
      "simulated",
      1,
      ["real"],
    ])
      blockedFile({ simulated: false, provenance: v });
  });

  it("a missing file, a non-object file and inherited markers never count", () => {
    for (const f of [undefined, null, "file", 1, [], [REAL_FILE]]) blockedFile(f);
    blockedFile(Object.create(REAL_FILE));
    expect(fileProvenance(Object.create(REAL_FILE))).toBeNull();
    expect(fileProvenance(REAL_FILE)).toBe("real");
    expect(fileProvenance(SCRIPTED_FILE)).toBe("scripted");
  });

  it("a pack without a file member blocks (the caller cannot omit it)", () => {
    const g = guardCapabilityAnalysis(
      clean({ packs: [{ recordedHash: H, committedHash: H } as unknown as GuardPack] }),
    );
    expect(g.mayShow).toBe(false);
    expect(g.code).toBe(SIMULATED);
  });

  it("a file declared simulated blocks even with no rows at all", () => {
    const g = guardCapabilityAnalysis(
      clean({
        packs: [
          { recordedHash: H, committedHash: H, file: { simulated: true, provenance: "real" } },
        ],
        rows: [],
      }),
    );
    expect(g.mayShow).toBe(false);
    expect(g.code).toBe(SIMULATED);
    expect(g.simulatedRows).toEqual([]);
  });

  it("one simulated file among several blocks every row; packs that disagree block too", () => {
    const two = (a: unknown, b: unknown) =>
      guardCapabilityAnalysis(
        clean({
          packs: [
            { recordedHash: H, committedHash: H, file: a },
            { recordedHash: H, committedHash: H, file: b },
          ],
        }),
      );
    const one = two(REAL_FILE, { simulated: true, provenance: "real" });
    expect(one.mayShow).toBe(false);
    expect(one.simulatedRows).toEqual([0, 1]);
    expect(one.reasons[0]).toMatch(/^SIMULATED: pack 1 /);
    const mixed = two(REAL_FILE, SCRIPTED_FILE);
    expect(mixed.mayShow).toBe(false);
    expect(mixed.reasons[0]).toBe("SIMULATED: the packs' files declare different provenances");
    expect(mixed.simulatedRows).toEqual([0, 1]);
    expect(two(REAL_FILE, { ...REAL_FILE }).mayShow).toBe(true);
  });

  it("the guard reads nothing but its input: no environment variable or global switch exists", () => {
    const src = readFileSync(CAPABILITY_ANALYSIS_GUARD_PATH, "utf8");
    // Bare identifiers, so `process["env"]`, `global.x`, `globalThis[k]` and an indirect
    // `eval` or `Function` are all caught, however the member is spelled after them.
    for (const name of AMBIENT_IDENTIFIERS)
      expect(src, name).not.toMatch(new RegExp(`\\b${name}\\b`));
  });

  it("no environment variable or global property changes what the guard counts (#936 round 2)", () => {
    const inputs: CapabilityGuardInput[] = [
      clean({ rows: [{ provenance: "real", simulated: true }] }),
      clean({ rows: [{ simulated: false }] }),
      clean({ rows: [{ provenance: "scripted" }] }),
      clean({ packs: [{ recordedHash: H, committedHash: H, file: { simulated: true } }] }),
      clean({ packs: [{ recordedHash: H, committedHash: H, file: { simulated: false } }] }),
    ];
    const before = inputs.map((i) => guardCapabilityAnalysis(i));
    for (const b of before) expect(b.mayShow).toBe(false);
    try {
      for (const name of SWITCH_NAMES) {
        vi.stubEnv(name, "1");
        vi.stubGlobal(name, true);
      }
      const after = inputs.map((i) => guardCapabilityAnalysis(i));
      expect(after).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});

describe("G3: the pre-registration hash", () => {
  const refusedWith = (over: Partial<CapabilityGuardInput>, re: RegExp) => {
    const g = guardCapabilityAnalysis(clean(over));
    expect(g.refused).toBe(true);
    expect(g.mayShow).toBe(false);
    expect(g.code).toBe(PREREG_HASH_MISMATCH);
    expect(g.exitCode).toBe(GUARD_EXIT_REFUSED);
    expect(g.reasons.every((r) => r.startsWith("PREREG_HASH_MISMATCH: "))).toBe(true);
    expect(g.reasons.join("|")).toMatch(re);
    expect(guardedVerdict(g, true)).toBe("not-shown");
  };

  it("refuses a pack that records another hash", () =>
    refusedWith(
      { packs: [{ recordedHash: OTHER, committedHash: H, file: REAL_FILE }] },
      /records another/,
    ));

  it("refuses a pack whose frozen commit holds another pre-registration, or none", () => {
    refusedWith(
      { packs: [{ recordedHash: H, committedHash: OTHER, file: REAL_FILE }] },
      /frozen commit/,
    );
    refusedWith(
      { packs: [{ recordedHash: H, committedHash: null, file: REAL_FILE }] },
      /frozen commit/,
    );
  });

  it("refuses when any one of several packs mismatches", () =>
    refusedWith(
      {
        packs: [
          { recordedHash: H, committedHash: H, file: REAL_FILE },
          { recordedHash: H, committedHash: OTHER, file: REAL_FILE },
        ],
      },
      /pack 1/,
    ));

  it("refuses with no pack at all", () => refusedWith({ packs: [] }, /no pack/));

  it("refuses a pre-registration hash that is not sha256 hex, even when everything equals it", () => {
    for (const bad of ["", "A".repeat(64), "a".repeat(63)])
      refusedWith(
        { preregHash: bad, packs: [{ recordedHash: bad, committedHash: bad, file: REAL_FILE }] },
        /not sha256 hex/,
      );
  });

  it("a refusal outranks pending and simulated, and reports neither", () => {
    const g = guardCapabilityAnalysis(
      clean({
        prereg: { pending: ["x"] },
        rows: [{ simulated: true }],
        packs: [{ recordedHash: OTHER, committedHash: H, file: REAL_FILE }],
      }),
    );
    expect(g.code).toBe(PREREG_HASH_MISMATCH);
    expect(g.reasons.some((r) => r.startsWith(LEAD_RULING_PENDING))).toBe(false);
  });
});

describe("guardedVerdict", () => {
  it("is shown only when the guard allows it and the analysis computed shown", () => {
    const ok = guardCapabilityAnalysis(clean());
    const blocked = guardCapabilityAnalysis(clean({ prereg: { pending: ["x"] } }));
    expect(guardedVerdict(ok, true)).toBe("shown");
    expect(guardedVerdict(ok, false)).toBe("not-shown");
    expect(guardedVerdict(blocked, true)).toBe("not-shown");
    expect(guardedVerdict(ok, "yes" as unknown as boolean)).toBe("not-shown");
  });

  it("the result is frozen: an analysis cannot clear a blocker", () => {
    const g = guardCapabilityAnalysis(clean({ prereg: { pending: ["x"] } }));
    expect(Object.isFrozen(g)).toBe(true);
    expect(Object.isFrozen(g.reasons)).toBe(true);
  });
});

describe("G4: the guard imports nothing", () => {
  it("has no import, export-from, dynamic import or require", () => {
    const src = readFileSync(CAPABILITY_ANALYSIS_GUARD_PATH, "utf8");
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/\bfrom\s+["']/);
    expect(src).not.toMatch(/\bimport\s*\(/);
    expect(src).not.toMatch(/\brequire\s*\(/);
  });
});
