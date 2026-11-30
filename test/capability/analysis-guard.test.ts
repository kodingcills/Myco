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
import * as guardModule from "../../src/capability/analysis-guard.ts";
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

/** Every runtime export of the guard. A new export (a setter, a switch) fails G2's export test. */
const GUARD_EXPORTS = [
  "CAPABILITY_ANALYSIS_GUARD",
  "CAPABILITY_ANALYSIS_GUARD_PATH",
  "COUNTED_PROVENANCES",
  "GUARD_EXIT_LEAD_RULING_PENDING",
  "GUARD_EXIT_OK",
  "GUARD_EXIT_REFUSED",
  "LEAD_RULING_PENDING",
  "PENDING_LIST_FIELDS",
  "PREREG_HASH_MISMATCH",
  "SIMULATED",
  "fileProvenance",
  "guardCapabilityAnalysis",
  "guardedVerdict",
  "pendingRulings",
  "rowCounts",
] as const;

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

/** The two measured file provenances; every row and file matrix below runs under both (#936 round 3). */
const MEASURED = [
  { p: "real", other: "scripted", file: REAL_FILE },
  { p: "scripted", other: "real", file: SCRIPTED_FILE },
] as const;
/** A clean input whose single file, and every row, carry measured provenance `p`. */
const cleanAs = (p: "real" | "scripted", over: Partial<CapabilityGuardInput> = {}) =>
  clean({
    packs: [{ recordedHash: H, committedHash: H, file: { simulated: false, provenance: p } }],
    rows: [{ provenance: p, simulated: false }, { provenance: p }],
    ...over,
  });

describe("G2: simulated rows (fail closed, #936)", () => {
  const blockedRow = (row: unknown, file: unknown = REAL_FILE) => {
    const p = (file as { provenance: unknown }).provenance;
    const g = guardCapabilityAnalysis(
      clean({
        packs: [{ recordedHash: H, committedHash: H, file }],
        rows: [{ provenance: p }, row],
      }),
    );
    expect(g.mayShow, JSON.stringify(row)).toBe(false);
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
    expect(rowCounts({ provenance: "scripted", simulated: false }, "scripted")).toBe(true);
    const g = guardCapabilityAnalysis(
      clean({
        packs: [{ recordedHash: H, committedHash: H, file: SCRIPTED_FILE }],
        rows: [{ provenance: "scripted" }],
      }),
    );
    expect(g).toMatchObject({ mayShow: true, code: "OK", provenance: "scripted" });
    expect(guardCapabilityAnalysis(clean()).provenance).toBe("real");
  });

  for (const { p, other, file } of MEASURED) {
    describe(`in a measured "${p}" file`, () => {
      it("control: the clean input with every row and the file declared this provenance may show", () => {
        const g = guardCapabilityAnalysis(cleanAs(p));
        expect(g).toMatchObject({ mayShow: true, code: "OK", provenance: p });
        expect(g.simulatedRows).toEqual([]);
      });

      it("an absent or false simulated marker alone never makes a row count (the #936 defect)", () => {
        expect(rowCounts({}, p)).toBe(false);
        expect(rowCounts({ simulated: false }, p)).toBe(false);
        blockedRow({}, file);
        blockedRow({ simulated: false }, file);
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
        "SCRIPTED",
        "Scripted",
        "scripted ",
        "measured",
        "simulated",
        [],
        {},
        ["real"],
        ["scripted"],
      ])
        it(`a row whose provenance is ${JSON.stringify(v) ?? "an own undefined"} is a diagnostic`, () => {
          expect(rowCounts({ provenance: v }, p)).toBe(false);
          blockedRow({ provenance: v }, file);
        });

      it(`a row that declares "${other}" disagrees with the file and is a diagnostic`, () => {
        expect(rowCounts({ provenance: other }, p)).toBe(false);
        blockedRow({ provenance: other }, file);
      });

      for (const v of [true, "true", "false", 1, 0, null, "", [], {}, undefined])
        it(`a row with provenance "${p}" whose simulated is ${JSON.stringify(v) ?? "an own undefined"} is a diagnostic`, () => {
          expect(rowCounts({ provenance: p, simulated: v }, p)).toBe(false);
          blockedRow({ provenance: p, simulated: v }, file);
        });

      it("a row that is not an object, or an inherited provenance, never counts", () => {
        for (const r of [null, undefined, "row", 1, [], [{ provenance: p }]])
          expect(rowCounts(r, p), JSON.stringify(r)).toBe(false);
        expect(rowCounts(Object.create({ provenance: p }), p)).toBe(false);
      });
    });
  }

  it("no provenance argument, or one that is not counted, counts no row", () => {
    for (const p of [undefined, null, false, "", "simulated", "REAL", true])
      expect(rowCounts({ provenance: p }, p), JSON.stringify(p)).toBe(false);
  });
});

describe("G2: the file-level marker", () => {
  /** Rows carry `rowsAs`, so only the file can be what blocks them. */
  const blockedFile = (file: unknown, rowsAs: "real" | "scripted" = "real") => {
    const g = guardCapabilityAnalysis(
      cleanAs(rowsAs, { packs: [{ recordedHash: H, committedHash: H, file }] }),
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

  for (const { p, file: measured } of MEASURED) {
    describe(`with every row declared "${p}" (#936 round 3: both measured provenances)`, () => {
      it("a file declared simulated makes every row in it a diagnostic", () => {
        blockedFile({ simulated: true, provenance: p }, p);
        expect(fileProvenance({ simulated: true, provenance: p })).toBeNull();
      });

      it("a file with an absent, malformed or non-false simulated marker never counts", () => {
        blockedFile({ provenance: p }, p);
        for (const v of [true, "false", "true", 0, 1, null, undefined, "", [], {}])
          blockedFile({ simulated: v, provenance: p }, p);
      });

      it("a file with an absent, false, malformed or unknown provenance never counts", () => {
        blockedFile({ simulated: false }, p);
        for (const v of [
          false,
          true,
          null,
          undefined,
          "",
          "REAL",
          "SCRIPTED",
          "Scripted",
          "scripted ",
          "measured",
          "simulated",
          1,
          ["real"],
          ["scripted"],
        ])
          blockedFile({ simulated: false, provenance: v }, p);
      });

      it("a missing file, a non-object file and inherited markers never count", () => {
        for (const f of [undefined, null, "file", 1, [], [measured]]) blockedFile(f, p);
        blockedFile(Object.create(measured), p);
        expect(fileProvenance(Object.create(measured))).toBeNull();
        expect(fileProvenance(measured)).toBe(p);
      });
    });
  }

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

  it("#936 round 3: mixed packs block in both orders, whichever provenance the rows declare", () => {
    const two = (a: unknown, b: unknown, rowsAs: "real" | "scripted") =>
      guardCapabilityAnalysis(
        cleanAs(rowsAs, {
          packs: [
            { recordedHash: H, committedHash: H, file: a },
            { recordedHash: H, committedHash: H, file: b },
          ],
        }),
      );
    for (const [a, b] of [
      [REAL_FILE, SCRIPTED_FILE],
      [SCRIPTED_FILE, REAL_FILE],
    ] as const)
      for (const rowsAs of ["real", "scripted"] as const) {
        const why = `${a.provenance}, ${b.provenance}; rows ${rowsAs}`;
        const g = two(a, b, rowsAs);
        expect(g.mayShow, why).toBe(false);
        expect(g.code, why).toBe(SIMULATED);
        expect(g.provenance, why).toBeNull();
        expect(g.reasons[0], why).toBe("SIMULATED: the packs' files declare different provenances");
        expect(g.simulatedRows, why).toEqual([0, 1]);
      }
    // Controls: two files that agree, on either provenance, may show.
    for (const { p, file } of MEASURED) {
      const g = two(file, { ...file }, p);
      expect(g).toMatchObject({ mayShow: true, provenance: p });
    }
    // One simulated file among scripted files blocks too, in either position.
    for (const [a, b] of [
      [SCRIPTED_FILE, { simulated: true, provenance: "scripted" }],
      [{ simulated: true, provenance: "scripted" }, SCRIPTED_FILE],
    ]) {
      const g = two(a, b, "scripted");
      expect(g.mayShow).toBe(false);
      expect(g.simulatedRows).toEqual([0, 1]);
    }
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
      // #936 round 3: the same under a measured "scripted" file.
      cleanAs("scripted", { rows: [{ provenance: "scripted", simulated: true }] }),
      cleanAs("scripted", { rows: [{ simulated: false }] }),
      cleanAs("scripted", {
        packs: [
          {
            recordedHash: H,
            committedHash: H,
            file: { simulated: true, provenance: "scripted" },
          },
        ],
      }),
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

describe("G2: no switch that is not ambient (#936 round 3): no module state, no setter, no input flag", () => {
  const src = readFileSync(CAPABILITY_ANALYSIS_GUARD_PATH, "utf8");

  it("the guard holds no module-level mutable binding (no top-level let, var or class)", () => {
    // Nothing declared at column 0 may be reassigned or hold instance state.
    expect(src).not.toMatch(/^(?:export\s+)?(?:let|var|class)\b/m);
    // `var` is function- or module-scoped wherever it is written (hoisting), so none at all.
    expect(src).not.toMatch(/\bvar\s/);
    // `let` appears only inside a function body (indented), never at module level.
    const lets = src.split("\n").filter((l) => /\blet\s/.test(l));
    expect(lets.length).toBeGreaterThan(0);
    for (const line of lets) expect(line, line).toMatch(/^\s{2,}let\b/);
  });

  it("the module-level declarations are exactly the known set (no hidden state or toggle)", () => {
    const declared = [
      ...src.matchAll(
        /^(?:export\s+)?(?:const|let|var|function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
      ),
    ]
      .map((m) => m[1])
      .sort();
    expect(declared).toEqual(
      [
        ...GUARD_EXPORTS,
        "SHA256_HEX",
        "isRecord",
        "describePending",
        "member",
        "CountedProvenance",
        "isCountedProvenance",
        "own",
        "GuardPack",
        "CapabilityGuardInput",
        "GuardCode",
        "CapabilityGuardResult",
      ].sort(),
    );
  });

  it("the runtime exports are exactly the known set: no setter or switch is exported", () => {
    expect(Object.keys(guardModule).sort()).toEqual([...GUARD_EXPORTS].sort());
    // The one exported list rule 2 could be about is frozen.
    expect(Object.isFrozen(guardModule.COUNTED_PROVENANCES)).toBe(true);
  });

  /** Records every key read (get, has, own-property lookup) through the proxy. */
  const recording = (target: object, seen: Set<string>) =>
    new Proxy(target, {
      get(t, k, r) {
        seen.add(String(k));
        return Reflect.get(t, k, r);
      },
      has(t, k) {
        seen.add(String(k));
        return Reflect.has(t, k);
      },
      getOwnPropertyDescriptor(t, k) {
        seen.add(String(k));
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
    });

  it("the guard reads only the documented members of its input, packs, files and rows", () => {
    const FLAGS = {
      allowSimulated: true,
      countSimulated: true,
      countAnyway: true,
      force: true,
      override: true,
      config: { countSimulated: true },
    };
    for (const { p } of MEASURED)
      for (const row of [
        { provenance: p, simulated: true },
        { simulated: false },
        { provenance: p, simulated: "false" },
        { provenance: p },
      ]) {
        const keys = { input: new Set<string>(), pack: new Set<string>() };
        const fileKeys = new Set<string>();
        const rowKeys = new Set<string>();
        const build = (withFlags: boolean) => {
          const extra = withFlags ? FLAGS : {};
          const file = recording({ simulated: false, provenance: p, ...extra }, fileKeys);
          const r = recording({ ...row, ...extra }, rowKeys);
          const pack = recording({ recordedHash: H, committedHash: H, file, ...extra }, keys.pack);
          return recording(
            {
              prereg: { leadRulingPending: [] },
              preregHash: H,
              packs: [pack],
              rows: [r, { provenance: p }],
              ...extra,
            },
            keys.input,
          ) as CapabilityGuardInput;
        };
        const flagged = guardCapabilityAnalysis(build(true));
        const plain = guardCapabilityAnalysis(build(false));
        const why = `${p} ${JSON.stringify(row)}`;
        // Flags in the input, the pack, the file or the row change nothing.
        expect(flagged, why).toEqual(plain);
        expect(plain.mayShow === (row.provenance === p && !("simulated" in row)), why).toBe(true);
        for (const k of keys.input)
          expect(["prereg", "preregHash", "packs", "rows"], `input.${k}`).toContain(k);
        for (const k of keys.pack)
          expect(["recordedHash", "committedHash", "file"], `pack.${k}`).toContain(k);
        for (const k of fileKeys) expect(["simulated", "provenance"], `file.${k}`).toContain(k);
        for (const k of rowKeys) expect(["simulated", "provenance"], `row.${k}`).toContain(k);
        // And it does read what it must, so the proxy is really in the path.
        expect([...fileKeys].sort(), why).toEqual(["provenance", "simulated"]);
        expect(rowKeys.has("provenance"), why).toBe(true);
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
