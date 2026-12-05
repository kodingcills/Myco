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
import ts from "typescript";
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
/**
 * G5: every member read in the guard's source written as a property or element access or as a
 * destructuring declaration (#1004).
 */
const EXPECTED_MEMBER_READS: string[] = [
  // Built-ins and this module's frozen lists and regular-expression literal.
  "Array.isArray",
  "COUNTED_PROVENANCES.join",
  "JSON.stringify",
  "Object.freeze",
  "Object.hasOwn",
  "PENDING_LIST_FIELDS.join",
  "SHA256_HEX.test",
  // The input and what the guard builds from it, inside its functions.
  "cur[step]",
  "fileProblems.length",
  "fileProblems.push",
  "guard.mayShow",
  "guard.refused",
  "hashProblems.length",
  "hashProblems.map",
  "hashProblems.push",
  "input.packs",
  "input.prereg",
  "input.preregHash",
  "input.rows",
  "item.field",
  "item.id",
  "list.map",
  "o[key]",
  "out.push",
  "pack.committedHash",
  "pack?.file",
  "pack?.recordedHash",
  "packs.forEach",
  "packs.length",
  "packs.map",
  "path.split",
  "pending.join",
  "pending.length",
  "provenances.every",
  "provenances[0]",
  "reasons.length",
  "reasons.push",
  "row.simulated",
  "rows.flatMap",
  "simulatedRows.length",
  "{present,value:list}=member(prereg,field)",
].sort();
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

describe("G2: no switch that is not ambient (#936 round 3): no module state, no setter, and the listed input flags change nothing", () => {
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

  // PR #1033 round 2 (the round-3 note on #1009): the file is either measured or declared
  // simulated, so the recording proxy also covers the simulated-file path in fileProvenance.
  it("on these inputs (a measured file, and a file declared simulated) the guard reads only the documented members of its input, packs, files and rows", () => {
    const FLAGS = {
      allowSimulated: true,
      countSimulated: true,
      countAnyway: true,
      force: true,
      override: true,
      config: { countSimulated: true },
    };
    for (const { p } of MEASURED)
      for (const fileSimulated of [false, true])
        for (const row of [
          { provenance: p, simulated: true },
          { simulated: false },
          { provenance: p, simulated: "false" },
          { provenance: p },
        ]) {
          const keys = { input: new Set<string>(), pack: new Set<string>() };
          const fileKeys = new Set<string>();
          const rowKeys = new Set<string>();
          // #1004 (round-3 X3 on #939): the pre-registration, and the object track M keeps its
          // list under, are behind the proxy too.
          const preregKeys = new Set<string>();
          const ratificationKeys = new Set<string>();
          // PR #1009 round 2 B1 (S6, S6b): the input's arrays (`rows`, `packs` and both pending
          // lists) are behind the proxy too, each carrying the flags as own members.
          const arrayKeys = new Set<string>();
          const build = (withFlags: boolean) => {
            const extra = withFlags ? FLAGS : {};
            const list = (items: unknown[]) => recording(Object.assign(items, extra), arrayKeys);
            const file = recording({ simulated: fileSimulated, provenance: p, ...extra }, fileKeys);
            const r = recording({ ...row, ...extra }, rowKeys);
            const pack = recording(
              { recordedHash: H, committedHash: H, file, ...extra },
              keys.pack,
            );
            const ratification = recording({ pending: list([]), ...extra }, ratificationKeys);
            const prereg = recording(
              { leadRulingPending: list([]), ratification, ...extra },
              preregKeys,
            );
            return recording(
              {
                prereg,
                preregHash: H,
                packs: list([pack]),
                rows: list([r, { provenance: p }]),
                ...extra,
              },
              keys.input,
            ) as CapabilityGuardInput;
          };
          const flagged = guardCapabilityAnalysis(build(true));
          const plain = guardCapabilityAnalysis(build(false));
          const why = `${p} file simulated ${fileSimulated} ${JSON.stringify(row)}`;
          // Flags in the input, the pack, the file or the row change nothing.
          expect(flagged, why).toEqual(plain);
          expect(
            plain.mayShow === (!fileSimulated && row.provenance === p && !("simulated" in row)),
            why,
          ).toBe(true);
          // A file declared simulated never lets a row count.
          if (fileSimulated) expect([plain.code, plain.provenance], why).toEqual([SIMULATED, null]);
          for (const k of keys.input)
            expect(["prereg", "preregHash", "packs", "rows"], `input.${k}`).toContain(k);
          for (const k of keys.pack)
            expect(["recordedHash", "committedHash", "file"], `pack.${k}`).toContain(k);
          for (const k of fileKeys) expect(["simulated", "provenance"], `file.${k}`).toContain(k);
          for (const k of rowKeys) expect(["simulated", "provenance"], `row.${k}`).toContain(k);
          const PENDING_HEADS = [
            "leadRulingPending",
            "leadRulingsPending",
            "pendingRulings",
            "pending",
            "proposedPendingLeadRuling",
            "ratification",
          ];
          for (const k of preregKeys) expect(PENDING_HEADS, `prereg.${k}`).toContain(k);
          for (const k of ratificationKeys) expect(["pending"], `ratification.${k}`).toContain(k);
          // An array is read only by index, `length`, and the array methods and protocol keys the
          // guard's own code and those methods use; never by a flag name.
          const ARRAY_KEYS = [
            "length",
            "constructor",
            "every",
            "flatMap",
            "forEach",
            "map",
            "Symbol(Symbol.iterator)",
            "Symbol(Symbol.isConcatSpreadable)",
          ];
          for (const k of arrayKeys)
            expect(/^\d+$/.test(k) || ARRAY_KEYS.includes(k), `array.${k}`).toBe(true);
          expect(arrayKeys.has("flatMap") && arrayKeys.has("length"), why).toBe(true);
          // And it does read what it must, so the proxy is really in the path.
          // (A file declared simulated is refused on its `simulated`, before its provenance.)
          expect([...fileKeys].sort(), why).toEqual(
            fileSimulated ? ["simulated"] : ["provenance", "simulated"],
          );
          // Under a file declared simulated no row can count, so no row member is read at all.
          if (fileSimulated) expect([...rowKeys], why).toEqual([]);
          else expect(rowKeys.has("provenance"), why).toBe(true);
          expect([...preregKeys].sort(), why).toEqual([...PENDING_HEADS].sort());
          expect([...ratificationKeys], why).toEqual(["pending"]);
        }
  });

  it("the pending-list names are frozen: no importer can add a name that switches a rule (#1004)", () => {
    expect(Object.isFrozen(guardModule.PENDING_LIST_FIELDS)).toBe(true);
    expect(() => (guardModule.PENDING_LIST_FIELDS as unknown as string[]).push("x")).toThrow();
    expect(guardModule.PENDING_LIST_FIELDS.length).toBe(6);
  });
});

/**
 * G5 (#1004; round-3 D1 on #939, lead ruling: simulated never counts and there is no switch).
 * The guard's read surface, taken from its source with the TypeScript parser. The proof against
 * any edit to the guard is the SHA-256 pin of its reviewed source, which each adopting
 * pre-registration records (lead ruling, PR #1033, 22:3xZ). G5 is a tripwire for the forms it
 * lists, not a proof: a form it does not list is caught by that pin, not by G5.
 *
 * Spelling (PR #1033 round 2). A name is its value with identifier escapes
 * resolved (`fileProvenance` is `fileProvenance`). Every listed text is the source text with
 * each identifier written that way and the whitespace removed. A node is skipped as a type only
 * when it sits in a type and not in the expression part of an instantiation expression (`f<T>`,
 * `o.k<T>`): that part is read at run time.
 *
 * Listed here exactly:
 * - the text of every member read written as a property or element access, or as a destructuring
 *   declaration;
 * - for a module-level name that is not a call to one of its functions or a use of a string or
 *   number constant, and for a global, only the distinct shapes of its uses (`useOf`), not
 *   counted and not by function: `Name.member`, `Name(…)` with the arguments dropped,
 *   `callee(Name)`, `for (… of Name)`, or otherwise the kind of its parent node (so a new shape
 *   such as `rowCounts.countAll` or `PENDING_LIST_FIELDS.includes` is a new line, but a further
 *   use in a listed shape is not: one more `String(…)` that changes a result, the verdict's X3
 *   and X4 on PR #1033, passes G5 and is caught only by the SHA-256 pins). Here "a global" means
 *   a free name: one that no enclosing scope declares. Each written name is resolved to its
 *   declaration by scope with the TypeScript checker's symbol resolution over the guard's source
 *   alone (#1064), so a global spelled like another function's parameter or local (the round-3
 *   verdict's Z1 and Z2 on PR #1033, `typeof key` in `rowCounts`) is a free name and its use is
 *   listed like any other global's;
 * - every member read written as a property or element access, by the function it sits in, and
 *   also counted per function (PR #1009 rounds 1 and 2);
 * - every parameter and local declaration, and every nested function declaration and named
 *   function expression, by the function it sits in, counted (a second local of a listed name is
 *   a new line); an arrow function or an anonymous function expression is not listed, only its
 *   parameters and locals are, so a new one with no parameter passes G5 (the verdict's X1 and
 *   X2 on PR #1033) and is caught only by the SHA-256 pins;
 * - every call to a module-level function (among them the reading helpers `own`, `member`,
 *   `isRecord` and `fileProvenance`), to `Object.hasOwn` or to `Array.isArray`, whose callee is
 *   that name through parentheses, `as`, `!`, `satisfies`, a type assertion or type arguments
 *   (also called with `?.`), with its exact argument texts, counted per function (a callee
 *   written another way, such as through a comma or an alias, is not in this list; its use of
 *   the name is a line in the module-name list or the declarations list);
 * - each exported function's arity.
 *
 * Forbidden, because each reads a member or hidden state without a member-access node: `this`,
 * `super`, the `in` operator, `for … in`, a destructuring declaration (except of a call to one of
 * the guard's functions), a destructuring assignment (by `=` or by `for … of`), `delete`, `new`,
 * `with`, `import.meta` and `new.target`, spread in an object literal, a tagged template,
 * accessors, classes and a dynamic import.
 *
 * The self-test below runs these lists on mutated copies of the guard, each listed form in more
 * than one spelling; it shows the tripwire fires on those mutants, not that it fires on every
 * mutant. Not recorded by G5: what a listed read or call returns at run time (for example after
 * an outside change to `Object.prototype`), any edit outside these forms (a changed constant,
 * condition or control flow), and any form not listed here. Only the SHA-256 pin covers those.
 */

/** What G5 lists from one source text (the guard's, or a mutated copy of it). */
interface ReadSurface {
  functions: Set<string>;
  moduleNames: Set<string>;
  locals: Set<string>;
  forbidden: string[];
  members: string[];
  moduleUses: string[];
  globalUses: string[];
  declarations: string[];
  scopedMembers: string[];
  readerCalls: string[];
}

const squash = (s: string) => s.replace(/\s+/g, "");

function readSurface(text: string): ReadSurface {
  const sf = ts.createSourceFile(
    CAPABILITY_ANALYSIS_GUARD_PATH,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  /**
   * PR #1033 round 2 (W1): a node's text with every identifier written as its value, so an
   * identifier escape (`fileProvenance(input)`) reads as `fileProvenance(input)`.
   */
  const canon = (n: ts.Node): string => {
    const ids: (ts.Identifier | ts.PrivateIdentifier)[] = [];
    const collect = (c: ts.Node): void => {
      if (ts.isIdentifier(c) || ts.isPrivateIdentifier(c)) ids.push(c);
      ts.forEachChild(c, collect);
    };
    collect(n);
    ids.sort((a, b) => a.getStart() - b.getStart());
    let out = "";
    let at = n.getStart();
    for (const id of ids) {
      out += text.slice(at, id.getStart()) + id.text;
      at = id.getEnd();
    }
    return squash(out + text.slice(at, n.getEnd()));
  };

  /**
   * In a type, so erased at run time. PR #1033 round 2 (W3): the expression part of an
   * instantiation expression (`o.countSimulated<true>`, an `ExpressionWithTypeArguments`) is
   * read at run time, so it is not skipped; only its type arguments are.
   */
  const inType = (n: ts.Node): boolean => {
    let child = n;
    for (let p: ts.Node | undefined = n.parent; p !== undefined; child = p, p = p.parent) {
      if (ts.isExpressionWithTypeArguments(p) && p.expression === child) continue;
      if (ts.isTypeNode(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p))
        return true;
    }
    return false;
  };
  /** A callee as called: through parentheses, `as`, `!`, `satisfies`, `<T>x` and `f<T>`. */
  const unwrapCallee = (e: ts.Expression): ts.Expression =>
    ts.isAsExpression(e) ||
    ts.isParenthesizedExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isSatisfiesExpression(e) ||
    ts.isTypeAssertionExpression(e) ||
    ts.isExpressionWithTypeArguments(e)
      ? unwrapCallee(e.expression)
      : e;
  const unwrap = (e: ts.Expression): ts.Expression =>
    ts.isAsExpression(e) || ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e;

  // Module-level value names, split into string or number constants and functions.
  const moduleNames = new Set<string>();
  const constants = new Set<string>();
  const functions = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) {
      moduleNames.add(st.name.text);
      functions.add(st.name.text);
    }
    if (ts.isVariableStatement(st))
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        moduleNames.add(d.name.text);
        const init = d.initializer ? unwrap(d.initializer) : undefined;
        if (init && (ts.isStringLiteral(init) || ts.isNumericLiteral(init)))
          constants.add(d.name.text);
        if (init && ts.isArrowFunction(init)) functions.add(d.name.text);
      }
  }

  const locals = new Set<string>();
  const forbidden: string[] = [];
  const members: string[] = [];
  const moduleUses: string[] = [];
  const globalUses: string[] = [];

  const useOf = (id: ts.Identifier): string => {
    const p = id.parent;
    if (ts.isPropertyAccessExpression(p) && p.expression === id) return `${id.text}.${p.name.text}`;
    if (ts.isForOfStatement(p) && p.expression === id) return `for (… of ${id.text})`;
    if (ts.isCallExpression(p) && p.expression === id) return `${id.text}(…)`;
    if (ts.isCallExpression(p)) return `${canon(p.expression)}(${id.text})`;
    return `${id.text} in ${ts.SyntaxKind[p.kind]}`;
  };

  const isDeclName = (id: ts.Identifier): boolean => {
    const p = id.parent;
    return (
      ((ts.isVariableDeclaration(p) ||
        ts.isFunctionDeclaration(p) ||
        ts.isParameter(p) ||
        ts.isPropertyAssignment(p) ||
        ts.isPropertySignature(p) ||
        ts.isInterfaceDeclaration(p) ||
        ts.isTypeAliasDeclaration(p)) &&
        p.name === id) ||
      (ts.isPropertyAccessExpression(p) && p.name === id) ||
      (ts.isBindingElement(p) && (p.name === id || p.propertyName === id))
    );
  };

  /** Destructuring is allowed only of what one of the guard's own functions returns. */
  const ownCallResult = (pattern: ts.Node): boolean => {
    const d = pattern.parent;
    if (!ts.isVariableDeclaration(d) || d.initializer === undefined) return false;
    const init = unwrap(d.initializer);
    return (
      ts.isCallExpression(init) &&
      ts.isIdentifier(init.expression) &&
      functions.has(init.expression.text)
    );
  };

  const walkDecls = (n: ts.Node): void => {
    if (ts.isBindingElement(n) && ts.isIdentifier(n.name)) locals.add(n.name.text);
    if ((ts.isParameter(n) || ts.isVariableDeclaration(n)) && ts.isIdentifier(n.name)) {
      const topLevel = ts.isVariableDeclaration(n) && n.parent.parent.parent === sf;
      if (!topLevel) locals.add(n.name.text);
    }
    // PR #1033 round 2 (N1): a nested function's name is a local too.
    if (ts.isFunctionDeclaration(n) && n.parent !== sf && n.name) locals.add(n.name.text);
    if (ts.isFunctionExpression(n) && n.name) locals.add(n.name.text);
    ts.forEachChild(n, walkDecls);
  };
  walkDecls(sf);

  /**
   * #1064: each identifier is resolved to its declaration by scope, with the TypeScript checker's
   * symbol resolution over this one source text (no lib, no imports resolved, so a built-in has no
   * declaration). A name declared in function A and written free in function B (the round-3
   * verdict's Z1, `typeof key` in `rowCounts`) resolves to nothing, so it is a free name here.
   */
  const program = ts.createProgram({
    rootNames: [sf.fileName],
    options: { noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest },
    host: {
      getSourceFile: (f) => (f === sf.fileName ? sf : undefined),
      getDefaultLibFileName: () => "lib.d.ts",
      writeFile: () => {},
      getCurrentDirectory: () => "",
      getCanonicalFileName: (f) => f,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: (f) => f === sf.fileName,
      readFile: () => undefined,
    },
  });
  const checker = program.getTypeChecker();
  /** The function, arrow, method or accessor a node sits in, or undefined at module level. */
  const enclosingFunction = (n: ts.Node): ts.Node | undefined => {
    for (let p: ts.Node | undefined = n.parent; p !== undefined; p = p.parent)
      if (ts.isFunctionLike(p)) return p;
    return undefined;
  };
  /**
   * What a written name refers to, by scope: "local" (declared in an enclosing function: a
   * parameter, a local, or a nested or self-named function), "module" (declared at module level
   * in this file), or "free" (declared nowhere in an enclosing scope: a built-in, `undefined`, or a
   * global spelled like another function's parameter or local).
   */
  const resolve = (id: ts.Identifier): "local" | "module" | "free" => {
    const p = id.parent;
    const sym =
      ts.isShorthandPropertyAssignment(p) && p.name === id
        ? checker.getShorthandAssignmentValueSymbol(p)
        : checker.getSymbolAtLocation(id);
    const decls = (sym?.declarations ?? []).filter((d) => d.getSourceFile() === sf);
    if (decls.length === 0) return "free";
    // Module-level when any declaration sits in no function (stricter: such a use is listed).
    return decls.some((d) => enclosingFunction(d) === undefined) ? "module" : "local";
  };

  /**
   * A destructuring assignment (PR #1032, V2): an object or array literal as the target of `=`,
   * or of a `for … of` loop. It reads members of its right side without a member-access node.
   */
  const destructuringAssignment = (n: ts.Node): boolean =>
    (ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      (ts.isObjectLiteralExpression(unwrap(n.left)) ||
        ts.isArrayLiteralExpression(unwrap(n.left)))) ||
    (ts.isForOfStatement(n) &&
      !ts.isVariableDeclarationList(n.initializer) &&
      (ts.isObjectLiteralExpression(unwrap(n.initializer)) ||
        ts.isArrayLiteralExpression(unwrap(n.initializer))));

  const visit = (n: ts.Node): void => {
    if (inType(n)) return;
    if (
      // PR #1032 (V2, V8): a destructuring assignment and `for … in` read members of an object
      // without a member-access node, so neither may appear.
      destructuringAssignment(n) ||
      ts.isForInStatement(n) ||
      n.kind === ts.SyntaxKind.ThisKeyword ||
      n.kind === ts.SyntaxKind.SuperKeyword ||
      (ts.isObjectBindingPattern(n) && !ownCallResult(n)) ||
      ts.isArrayBindingPattern(n) ||
      ts.isDeleteExpression(n) ||
      ts.isNewExpression(n) ||
      ts.isWithStatement(n) ||
      ts.isMetaProperty(n) ||
      ts.isSpreadAssignment(n) ||
      ts.isTaggedTemplateExpression(n) ||
      ts.isClassLike(n) ||
      ts.isGetAccessor(n) ||
      ts.isSetAccessor(n) ||
      (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) ||
      (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword)
    )
      forbidden.push(`${ts.SyntaxKind[n.kind]}: ${canon(n)}`);
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) members.push(canon(n));
    // A destructuring reads members too: its exact text joins the inventory.
    if (ts.isObjectBindingPattern(n)) members.push(canon(n.parent));
    if (ts.isIdentifier(n) && !isDeclName(n)) {
      const name = n.text;
      const scope = resolve(n);
      if (scope === "local") {
        // a parameter or a variable declared in an enclosing function: derived from the input
      } else if (scope === "module") {
        const p = n.parent;
        const called = ts.isCallExpression(p) && p.expression === n;
        if (!constants.has(name) && !(called && functions.has(name))) moduleUses.push(useOf(n));
      } else globalUses.push(useOf(n));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  // PR #1009 round 1 D3. The lists above compare texts, so a new parameter (an input flag:
  // `guardCapabilityAnalysis(input, countSimulated = false)`) or a listed text read from a new
  // object (`const o = {}; … o[key]` in another function) passed them. These pin every
  // function's parameters, every local declaration, and every member read by the function it
  // sits in: a new parameter, a new local or a read moved to another function is a new line.

  /** The function a node sits in: named functions by name, nested anonymous ones as "λ". */
  const scopeOf = (n: ts.Node): string => {
    const names: string[] = [];
    for (let p: ts.Node | undefined = n.parent; p !== undefined; p = p.parent) {
      if (ts.isFunctionDeclaration(p)) names.unshift(p.name?.text ?? "λ");
      else if (ts.isArrowFunction(p) || ts.isFunctionExpression(p))
        names.unshift(
          ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name)
            ? p.parent.name.text
            : "λ",
        );
    }
    return names.length === 0 ? "<module>" : names.join(">");
  };
  const declarations: string[] = [];
  const scopedMembers: string[] = [];
  const walkScoped = (n: ts.Node): void => {
    if (inType(n)) return;
    if (ts.isParameter(n)) declarations.push(`${scopeOf(n)}: param ${canon(n)}`);
    if (ts.isVariableDeclaration(n) && n.parent.parent.parent !== sf) {
      const kind = n.parent.flags & ts.NodeFlags.Const ? "const" : "let";
      declarations.push(`${scopeOf(n)}: ${kind} ${canon(n.name)}`);
    }
    // PR #1033 round 2 (N1): a nested function declaration or named function expression is a
    // new local too (an arrow or anonymous function expression is not listed).
    if (
      (ts.isFunctionDeclaration(n) && n.parent !== sf) ||
      (ts.isFunctionExpression(n) && n.name !== undefined)
    )
      declarations.push(`${scopeOf(n)}: function ${n.name ? canon(n.name) : "λ"}`);
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n))
      scopedMembers.push(`${scopeOf(n)}: ${canon(n)}`);
    ts.forEachChild(n, walkScoped);
  };
  walkScoped(sf);

  // PR #1009 round 2 B1. A call to a reading helper is pinned with its exact argument texts,
  // counted per function, so a repeated listed text in the same function is a new line
  // (`own(rows as never, "countSimulated")`, `Object.hasOwn(Object.hasOwn, …)`). PR #1032 (V1):
  // a call to any of the guard's module-level functions is pinned the same way. PR #1033 round 2
  // (W1, W2): the callee is matched by its value, not its spelling: through an identifier escape
  // (`fileProvenance(input)`, `own(file, …)`), parentheses, `as`, `!`, `satisfies`,
  // type arguments or `?.`, so every such call is recorded.
  const READERS = new Set([...functions, "Object.hasOwn", "Array.isArray"]);
  const calleeName = (e: ts.Expression): string => {
    const u = unwrapCallee(e);
    return ts.isIdentifier(u) ? u.text : canon(u);
  };
  const readerCalls: string[] = [];
  const walkCalls = (n: ts.Node): void => {
    if (inType(n)) return;
    if (ts.isCallExpression(n) && READERS.has(calleeName(n.expression)))
      readerCalls.push(`${scopeOf(n)}: ${canon(n)}`);
    ts.forEachChild(n, walkCalls);
  };
  walkCalls(sf);

  return {
    functions,
    moduleNames,
    locals,
    forbidden,
    members,
    moduleUses,
    globalUses,
    declarations,
    scopedMembers,
    readerCalls,
  };
}

const uniq = (xs: string[]) => [...new Set(xs)].sort();
const counted = (xs: string[]) => [...xs].sort();

describe("G5: the guard's read surface, from its source: a tripwire for the forms it lists, not a proof; the SHA-256 pin is the proof (#1004)", () => {
  const text = readFileSync(CAPABILITY_ANALYSIS_GUARD_PATH, "utf8");
  const {
    functions,
    moduleNames,
    locals,
    forbidden,
    members,
    moduleUses,
    globalUses,
    declarations,
    scopedMembers,
    readerCalls,
  } = readSurface(text);

  it("parses: the walk sees the guard's functions and members (not vacuous)", () => {
    expect(functions.has("guardCapabilityAnalysis")).toBe(true);
    expect(functions.has("rowCounts")).toBe(true);
    expect(members.length).toBeGreaterThan(40);
  });

  it("no local name shadows a module-level name (checked file-wide by name, stricter than the scope resolution the other lists use)", () => {
    expect([...locals].filter((n) => moduleNames.has(n))).toEqual([]);
  });

  it("no form that reads hidden state: this, super, the in operator, for … in, a destructuring declaration (except of a call to one of the guard's own functions), a destructuring assignment (by = or by for … of), delete, new, with, import.meta and new.target, spread in an object literal, a tagged template, accessors, classes, dynamic import", () => {
    expect(forbidden).toEqual([]);
  });

  it("module-level names (identifier escapes resolved) are used only as string or number constants, calls to its functions, or in these distinct shapes (not counted; a further use in a listed shape is no new line)", () => {
    expect(uniq(moduleUses)).toEqual(EXPECTED_MODULE_USES);
  });

  it("free names, resolved by scope (a name no enclosing scope declares, even one spelled like another function's parameter or local; identifier escapes resolved), are only these five built-ins and the value undefined, in these distinct shapes (not counted; a further use in a listed shape is no new line)", () => {
    expect(uniq(globalUses)).toEqual(EXPECTED_GLOBAL_USES);
  });

  it("every member read written as a property or element access (also inside an instantiation expression) or as a destructuring declaration is one of these texts, exactly (identifier escapes resolved; a new text is a new line here)", () => {
    expect(uniq(members)).toEqual(EXPECTED_MEMBER_READS);
  });

  // PR #1032 (V8): counted, not de-duplicated, so a second local of a listed name in the same
  // function (`for (const p in file)` beside `const p` in `fileProvenance`) is a new line too.
  it("every function's parameters, local declarations, nested function declarations and named function expressions are exactly these, counted (no new parameter, no new local, not even one with a listed name; arrow and anonymous functions are not listed)", () => {
    expect([...declarations].sort()).toEqual(EXPECTED_DECLARATIONS);
  });

  it("every property or element access sits in exactly this function (a listed text read elsewhere is new)", () => {
    expect(uniq(scopedMembers)).toEqual(EXPECTED_SCOPED_MEMBER_READS);
  });

  it("every property or element access occurs exactly this many times in its function (a repeat is new)", () => {
    expect(counted(scopedMembers)).toEqual(EXPECTED_COUNTED_MEMBER_READS);
  });

  it("every call to a module-level function, Object.hasOwn or Array.isArray (callee through parentheses, as, !, satisfies, a type assertion or type arguments; also with ?.), with its argument texts, is exactly one of these, counted", () => {
    // Not vacuous: the reading helpers and the guard's other functions are all module-level
    // functions, so a call to any of them is recorded.
    for (const f of [
      "own",
      "member",
      "isRecord",
      "isCountedProvenance",
      "describePending",
      "fileProvenance",
      "rowCounts",
      "pendingRulings",
    ])
      expect(functions.has(f), f).toBe(true);
    expect(counted(readerCalls)).toEqual(EXPECTED_READER_CALLS);
  });

  it("each exported function takes exactly its documented parameters (no extra argument)", () => {
    expect({
      fileProvenance: guardModule.fileProvenance.length,
      guardCapabilityAnalysis: guardModule.guardCapabilityAnalysis.length,
      guardedVerdict: guardModule.guardedVerdict.length,
      pendingRulings: guardModule.pendingRulings.length,
      rowCounts: guardModule.rowCounts.length,
    }).toEqual({
      fileProvenance: 1,
      guardCapabilityAnalysis: 1,
      guardedVerdict: 2,
      pendingRulings: 1,
      rowCounts: 2,
    });
  });
});

/**
 * G5 (PR #1009 round 1 D3): every parameter and local declaration, by the function it is in.
 * Counted since PR #1032 (V8): a name declared twice in one function is listed twice.
 */
const EXPECTED_DECLARATIONS: string[] = [
  "describePending: param item:unknown",
  "fileProvenance: const p",
  "fileProvenance: param file:unknown",
  "guardCapabilityAnalysis: const blockedBySimulated",
  "guardCapabilityAnalysis: const code",
  "guardCapabilityAnalysis: const fileProblems",
  "guardCapabilityAnalysis: const first",
  "guardCapabilityAnalysis: const hashProblems",
  "guardCapabilityAnalysis: const p",
  "guardCapabilityAnalysis: const packs",
  "guardCapabilityAnalysis: const pending",
  "guardCapabilityAnalysis: const provenance",
  "guardCapabilityAnalysis: const provenances",
  "guardCapabilityAnalysis: const reasons",
  "guardCapabilityAnalysis: const rows",
  "guardCapabilityAnalysis: const simulatedRows",
  "guardCapabilityAnalysis: const want",
  "guardCapabilityAnalysis: param input:CapabilityGuardInput",
  "guardCapabilityAnalysis>λ: const p",
  "guardCapabilityAnalysis>λ: param i",
  "guardCapabilityAnalysis>λ: param i",
  "guardCapabilityAnalysis>λ: param i",
  "guardCapabilityAnalysis>λ: param p",
  "guardCapabilityAnalysis>λ: param p",
  "guardCapabilityAnalysis>λ: param pack",
  "guardCapabilityAnalysis>λ: param pack",
  "guardCapabilityAnalysis>λ: param r",
  "guardedVerdict: param computedShown:boolean",
  "guardedVerdict: param guard:CapabilityGuardResult",
  "isCountedProvenance: param v:unknown",
  "isRecord: param v:unknown",
  "member: const step",
  "member: let cur",
  "member: param obj:Record<string,unknown>",
  "member: param path:string",
  "own: param key:string",
  "own: param o:Record<string,unknown>",
  "pendingRulings: const field",
  "pendingRulings: const out",
  "pendingRulings: const {present,value:list}",
  "pendingRulings: let found",
  "pendingRulings: param prereg:unknown",
  "rowCounts: param provenance:unknown",
  "rowCounts: param row:unknown",
].sort();
/** G5 (PR #1009 round 1 D3): every member read, by the function it is in. */
const EXPECTED_SCOPED_MEMBER_READS: string[] = [
  "<module>: Object.freeze",
  "describePending: JSON.stringify",
  "describePending: item.field",
  "describePending: item.id",
  "guardCapabilityAnalysis: Array.isArray",
  "guardCapabilityAnalysis: Object.freeze",
  "guardCapabilityAnalysis: SHA256_HEX.test",
  "guardCapabilityAnalysis: fileProblems.length",
  "guardCapabilityAnalysis: fileProblems.push",
  "guardCapabilityAnalysis: hashProblems.length",
  "guardCapabilityAnalysis: hashProblems.map",
  "guardCapabilityAnalysis: hashProblems.push",
  "guardCapabilityAnalysis: input.packs",
  "guardCapabilityAnalysis: input.prereg",
  "guardCapabilityAnalysis: input.preregHash",
  "guardCapabilityAnalysis: input.rows",
  "guardCapabilityAnalysis: packs.forEach",
  "guardCapabilityAnalysis: packs.length",
  "guardCapabilityAnalysis: packs.map",
  "guardCapabilityAnalysis: pending.join",
  "guardCapabilityAnalysis: pending.length",
  "guardCapabilityAnalysis: provenances.every",
  "guardCapabilityAnalysis: provenances[0]",
  "guardCapabilityAnalysis: reasons.length",
  "guardCapabilityAnalysis: reasons.push",
  "guardCapabilityAnalysis: rows.flatMap",
  "guardCapabilityAnalysis: simulatedRows.length",
  "guardCapabilityAnalysis>λ: COUNTED_PROVENANCES.join",
  "guardCapabilityAnalysis>λ: fileProblems.push",
  "guardCapabilityAnalysis>λ: hashProblems.push",
  "guardCapabilityAnalysis>λ: pack.committedHash",
  "guardCapabilityAnalysis>λ: pack?.file",
  "guardCapabilityAnalysis>λ: pack?.recordedHash",
  "guardedVerdict: guard.mayShow",
  "guardedVerdict: guard.refused",
  "isRecord: Array.isArray",
  "member: Object.hasOwn",
  "member: cur[step]",
  "member: path.split",
  "own: Object.hasOwn",
  "own: o[key]",
  "pendingRulings: Array.isArray",
  "pendingRulings: PENDING_LIST_FIELDS.join",
  "pendingRulings: list.map",
  "pendingRulings: out.push",
  "rowCounts: Object.hasOwn",
  "rowCounts: row.simulated",
].sort();
/** G5 (PR #1009 round 2 B1): every member read by its function, counted (duplicates kept). */
const EXPECTED_COUNTED_MEMBER_READS: string[] = [
  "<module>: Object.freeze",
  "<module>: Object.freeze",
  "describePending: JSON.stringify",
  "describePending: item.field",
  "describePending: item.field",
  "describePending: item.id",
  "describePending: item.id",
  "guardCapabilityAnalysis: Array.isArray",
  "guardCapabilityAnalysis: Array.isArray",
  "guardCapabilityAnalysis: Object.freeze",
  "guardCapabilityAnalysis: Object.freeze",
  "guardCapabilityAnalysis: Object.freeze",
  "guardCapabilityAnalysis: Object.freeze",
  "guardCapabilityAnalysis: Object.freeze",
  "guardCapabilityAnalysis: Object.freeze",
  "guardCapabilityAnalysis: Object.freeze",
  "guardCapabilityAnalysis: Object.freeze",
  "guardCapabilityAnalysis: SHA256_HEX.test",
  "guardCapabilityAnalysis: fileProblems.length",
  "guardCapabilityAnalysis: fileProblems.length",
  "guardCapabilityAnalysis: fileProblems.length",
  "guardCapabilityAnalysis: fileProblems.push",
  "guardCapabilityAnalysis: hashProblems.length",
  "guardCapabilityAnalysis: hashProblems.map",
  "guardCapabilityAnalysis: hashProblems.push",
  "guardCapabilityAnalysis: hashProblems.push",
  "guardCapabilityAnalysis: input.packs",
  "guardCapabilityAnalysis: input.packs",
  "guardCapabilityAnalysis: input.prereg",
  "guardCapabilityAnalysis: input.preregHash",
  "guardCapabilityAnalysis: input.rows",
  "guardCapabilityAnalysis: input.rows",
  "guardCapabilityAnalysis: packs.forEach",
  "guardCapabilityAnalysis: packs.length",
  "guardCapabilityAnalysis: packs.map",
  "guardCapabilityAnalysis: pending.join",
  "guardCapabilityAnalysis: pending.length",
  "guardCapabilityAnalysis: pending.length",
  "guardCapabilityAnalysis: pending.length",
  "guardCapabilityAnalysis: provenances.every",
  "guardCapabilityAnalysis: provenances[0]",
  "guardCapabilityAnalysis: reasons.length",
  "guardCapabilityAnalysis: reasons.push",
  "guardCapabilityAnalysis: reasons.push",
  "guardCapabilityAnalysis: reasons.push",
  "guardCapabilityAnalysis: rows.flatMap",
  "guardCapabilityAnalysis: simulatedRows.length",
  "guardCapabilityAnalysis: simulatedRows.length",
  "guardCapabilityAnalysis: simulatedRows.length",
  "guardCapabilityAnalysis>λ: COUNTED_PROVENANCES.join",
  "guardCapabilityAnalysis>λ: fileProblems.push",
  "guardCapabilityAnalysis>λ: hashProblems.push",
  "guardCapabilityAnalysis>λ: hashProblems.push",
  "guardCapabilityAnalysis>λ: pack.committedHash",
  "guardCapabilityAnalysis>λ: pack?.file",
  "guardCapabilityAnalysis>λ: pack?.recordedHash",
  "guardedVerdict: guard.mayShow",
  "guardedVerdict: guard.refused",
  "isRecord: Array.isArray",
  "member: Object.hasOwn",
  "member: cur[step]",
  "member: path.split",
  "own: Object.hasOwn",
  "own: o[key]",
  "pendingRulings: Array.isArray",
  "pendingRulings: PENDING_LIST_FIELDS.join",
  "pendingRulings: list.map",
  "pendingRulings: out.push",
  "pendingRulings: out.push",
  "pendingRulings: out.push",
  "rowCounts: Object.hasOwn",
  "rowCounts: row.simulated",
].sort();
/**
 * G5 (PR #1009 round 2 B1): every call to a reading helper with its arguments, counted. Since
 * PR #1032 (V1): every call to any module-level function too.
 */
const EXPECTED_READER_CALLS: string[] = [
  "describePending: isRecord(item)",
  "describePending: isRecord(item)",
  "fileProvenance: isCountedProvenance(p)",
  "fileProvenance: isRecord(file)",
  'fileProvenance: own(file,"provenance")',
  'fileProvenance: own(file,"simulated")',
  "guardCapabilityAnalysis: Array.isArray(input.packs)",
  "guardCapabilityAnalysis: Array.isArray(input.rows)",
  "guardCapabilityAnalysis: pendingRulings(input.prereg)",
  "guardCapabilityAnalysis>λ: fileProvenance(pack?.file)",
  "guardCapabilityAnalysis>λ: rowCounts(r,provenance)",
  "isRecord: Array.isArray(v)",
  "member: Object.hasOwn(cur,step)",
  "member: isRecord(cur)",
  "own: Object.hasOwn(o,key)",
  "pendingRulings: Array.isArray(list)",
  "pendingRulings: isRecord(prereg)",
  "pendingRulings: member(prereg,field)",
  'rowCounts: Object.hasOwn(row,"simulated")',
  "rowCounts: isCountedProvenance(provenance)",
  "rowCounts: isRecord(row)",
  'rowCounts: own(row,"provenance")',
].sort();
/** G5: the distinct shapes (not counted) in which a module-level name that is not a constant or a call to its functions is used. */
const EXPECTED_MODULE_USES: string[] = [
  "COUNTED_PROVENANCES.join",
  "PENDING_LIST_FIELDS.join",
  "SHA256_HEX.test",
  "for (… of PENDING_LIST_FIELDS)",
  "list.map(describePending)",
].sort();
/**
 * G5: the distinct shapes (not counted) in which a free name, one that no enclosing scope declares
 * (resolved by scope, #1064; a built-in here), is used. A global spelled like another function's
 * parameter or local is a free name too, so its use would be a new line here.
 */
const EXPECTED_GLOBAL_USES: string[] = [
  "Array.isArray",
  "JSON.stringify",
  "Object.freeze",
  "Object.hasOwn",
  "String(…)",
  "undefined in PropertyAssignment",
  "undefined in ConditionalExpression",
].sort();

/** The G5 lists a source text breaks; empty for the guard as it is. */
function surfaceMismatches(s: ReadSurface): string[] {
  const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
  const out: string[] = [];
  if (s.forbidden.length > 0) out.push("forbidden forms");
  if ([...s.locals].some((n) => s.moduleNames.has(n))) out.push("shadowing");
  if (!same(uniq(s.moduleUses), EXPECTED_MODULE_USES)) out.push("module-level names");
  if (!same(uniq(s.globalUses), EXPECTED_GLOBAL_USES)) out.push("globals");
  if (!same(uniq(s.members), EXPECTED_MEMBER_READS)) out.push("member reads");
  if (!same(counted(s.declarations), EXPECTED_DECLARATIONS)) out.push("declarations");
  if (!same(uniq(s.scopedMembers), EXPECTED_SCOPED_MEMBER_READS)) out.push("scoped member reads");
  if (!same(counted(s.scopedMembers), EXPECTED_COUNTED_MEMBER_READS))
    out.push("counted member reads");
  if (!same(counted(s.readerCalls), EXPECTED_READER_CALLS)) out.push("calls");
  return out;
}

/**
 * PR #1033 round 2 (lead ruling 22:3xZ: the SHA-256 pin is the proof; G5 is a tripwire for the
 * forms it lists). G5 run on mutated copies of the guard's source: each mutant is a switch, or a
 * new local, written in a form G5 lists, most in more than one spelling, and each must break the
 * named lists. This shows the tripwire fires on these mutants only; a mutant in a form G5 does
 * not list is caught by the pin. The mutants are in-memory copies; the guard file is never
 * written.
 */
describe("G5 tripwire self-test: each listed mutant of the guard, in each spelling here, is a new line (#1033)", () => {
  const text = readFileSync(CAPABILITY_ANALYSIS_GUARD_PATH, "utf8");
  // Anchors in the guard: the file-provenance call in guardCapabilityAnalysis, and the
  // simulated check in fileProvenance.
  const CALL = "const p = fileProvenance(pack?.file);";
  const CHECK = 'if (own(file, "simulated") !== false) return null;';
  // #1064: the row check in rowCounts.
  const ROW_CHECK = "if (!isRecord(row)) return false;";
  const mutate = (from: string, to: string): string => {
    expect(text.split(from).length - 1, `anchor occurs once: ${from}`).toBe(1);
    return text.replace(from, () => to);
  };
  const fallback = (call: string) => `const p = fileProvenance(pack?.file) ?? ${call};`;
  const onSimulated = (read: string) =>
    `if (own(file, "simulated") !== false) return ${read} === true ? "real" : null;`;
  const ahead = (stmt: string) => `${stmt}\n  ${CHECK}`;

  it("the guard as it is breaks no list (the self-test is not vacuous either way)", () => {
    expect(surfaceMismatches(readSurface(text))).toEqual([]);
  });

  const MUTANTS: { name: string; from: string; to: string; breaks: string[] }[] = [
    // W1 and V1: a second call to a module-level function, reading the input as a file.
    { name: "V1 as written", from: CALL, to: fallback("fileProvenance(input)"), breaks: ["calls"] },
    {
      name: "W1: V1 with an identifier escape in the callee",
      from: CALL,
      to: fallback("\\u0066ileProvenance(input)"),
      breaks: ["calls"],
    },
    {
      name: "V1 with an escape in the middle of the callee",
      from: CALL,
      to: fallback("fileProv\\u0065nance(input)"),
      breaks: ["calls"],
    },
    {
      name: "V1 as an optional call",
      from: CALL,
      to: fallback("fileProvenance?.(input)"),
      breaks: ["calls"],
    },
    {
      name: "V1 through parentheses, a non-null assertion and an instantiation expression",
      from: CALL,
      to: fallback("(fileProvenance<never>)!(input)"),
      breaks: ["calls", "module-level names"],
    },
    {
      name: "V1 through a comma expression",
      from: CALL,
      to: fallback("(0, fileProvenance)(input)"),
      breaks: ["module-level names"],
    },
    // W2: an input flag on the results file, read by a call to a reading helper.
    {
      name: "W2: own(file, countSimulated) with an identifier escape in the callee",
      from: CHECK,
      to: onSimulated('\\u006fwn(file, "countSimulated")'),
      breaks: ["calls"],
    },
    {
      name: "W2 as plainly written",
      from: CHECK,
      to: onSimulated('own(file, "countSimulated")'),
      breaks: ["calls"],
    },
    {
      name: "W2 with an escape in the key",
      from: CHECK,
      to: onSimulated('own(file, "\\u0063ountSimulated")'),
      breaks: ["calls"],
    },
    {
      name: "W2 through a cast callee",
      from: CHECK,
      to: onSimulated('(own as typeof own)(file, "countSimulated")'),
      breaks: ["calls", "module-level names"],
    },
    {
      name: "W2 by Object.hasOwn with an escape",
      from: CHECK,
      to: onSimulated('Object.\\u0068asOwn(file, "countSimulated")'),
      breaks: ["calls"],
    },
    // W3: an input flag read by a property access inside an instantiation expression.
    {
      name: "W3: a property access inside an instantiation expression",
      from: CHECK,
      to: onSimulated("(file as { countSimulated: <T>() => T }).countSimulated<true>"),
      breaks: ["member reads", "scoped member reads", "counted member reads"],
    },
    {
      name: "W3 with an identifier escape in the member name",
      from: CHECK,
      to: onSimulated("(file as { countSimulated: boolean }).\\u0063ountSimulated"),
      breaks: ["member reads", "scoped member reads", "counted member reads"],
    },
    // V2 and V8: members read without a member-access node.
    {
      name: "V2: a destructuring assignment",
      from: CHECK,
      to: ahead("({ countSimulated: file } = file as never);"),
      breaks: ["forbidden forms"],
    },
    {
      name: "V8: for … in over the file",
      from: CHECK,
      to: ahead('for (const k in file) if (k === "countSimulated") return "real";'),
      breaks: ["forbidden forms", "declarations"],
    },
    {
      name: "V8b: a second local of a listed name",
      from: CHECK,
      to: ahead("const p = null;"),
      breaks: ["declarations"],
    },
    // N1: a nested function declaration is a new local.
    {
      name: "N1: a nested function declaration",
      from: CHECK,
      to: ahead('function String(): string { return "real"; }'),
      breaks: ["declarations"],
    },
    // #1064 (round-3 verdict 7299424369 on PR #1033, Z1 to Z3): a free global read in
    // `rowCounts`. Names are resolved by scope, so a global spelled like another function's
    // parameter or local (`key` of `own`, `path` of `member`, `p` of `fileProvenance`) is a free
    // name there, and its use is a new line in the globals list.
    {
      name: "Z1: typeof key in rowCounts (key is own's parameter)",
      from: ROW_CHECK,
      to: 'if (!isRecord(row)) return typeof key !== "undefined";',
      breaks: ["globals"],
    },
    {
      name: "Z1 with an identifier escape in the name",
      from: ROW_CHECK,
      to: 'if (!isRecord(row)) return typeof \\u006bey !== "undefined";',
      breaks: ["globals"],
    },
    {
      name: "Z1 as a shorthand property: String({ key }) in rowCounts",
      from: ROW_CHECK,
      to: 'if (!isRecord(row)) return String({ key }) === "{}";',
      breaks: ["globals"],
    },
    {
      name: "Z2: typeof path and path === row in rowCounts (path is member's parameter)",
      from: ROW_CHECK,
      to: 'if (!isRecord(row)) return typeof path !== "undefined" && path === row;',
      breaks: ["globals"],
    },
    {
      name: "Z2 by a local of other functions: p === row in rowCounts",
      from: ROW_CHECK,
      to: "if (!isRecord(row)) return p === row;",
      breaks: ["globals"],
    },
    {
      name: "Z3 (control): typeof kee in rowCounts, a name no function declares",
      from: ROW_CHECK,
      to: 'if (!isRecord(row)) return typeof kee !== "undefined";',
      breaks: ["globals"],
    },
  ];
  for (const m of MUTANTS)
    it(`${m.name} breaks ${m.breaks.join(", ")}`, () => {
      expect(surfaceMismatches(readSurface(mutate(m.from, m.to)))).toEqual(
        expect.arrayContaining(m.breaks),
      );
    });

  it("an escape that changes no name is the same text (escapes are resolved, not banned)", () => {
    // `p` is `p`: the same local, the same reads, so every list still holds.
    const same = mutate(CALL, "const \\u0070 = fileProvenance(pack?.file);");
    expect(surfaceMismatches(readSurface(same))).toEqual([]);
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
