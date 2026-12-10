/**
 * Track C, c-v1 (#863): the c-v1 analysis, and the lead ruling of 2026-11-29 11:3xZ (the
 * banner atop #863), which it applies as RESOLVED:
 *  - simulated results never count; scripted runs are what count;
 *  - SIMULATED_CASE_RESULT rows are labelled diagnostics, excluded from pass/fail;
 *  - no switch, flag, environment variable, config, or missing or false marker may make a
 *    simulated row count.
 *
 * The provenance tests run against the committed pre-registration with its pending lists
 * emptied (and re-hashed), so the verdict depends on the rows alone: the state after C's bar
 * is ratified. They prove the C-level check fails closed ON ITS OWN, whatever the shared
 * guard's default (#936). The fixtures are in-memory results files; nothing is committed as
 * run data and nothing here is evidence.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeCV1,
  CV1_RESULTS_SCHEMA,
  type CV1Report,
  RESULTS_NOT_SCRIPTED,
  SIMULATED_CASE_RESULT,
} from "../../src/agent-checks/c-v1/analysis.ts";
import { type PcExpectation, pcExpectations } from "../../src/agent-checks/c-v1/corpus.ts";
import {
  BAR_ITEMS_DESCRIBE,
  MUTANTS,
  PROVENANCE_DESCRIBE,
} from "../../src/agent-checks/c-v1/mutation-table.ts";
import {
  CV1_PREREG_PATH,
  type CV1PreregFile,
  type CV1Preregistration,
  CV1Refusal,
  cv1PreregSha256,
  pinnedFiles,
  sha256,
} from "../../src/agent-checks/c-v1/prereg.ts";
import { AGENT_CHECK_EVIDENCE_CLASS } from "../../src/agent-checks/label.ts";
import { pendingRulings } from "../../src/capability/analysis-guard.ts";
import { EXACT_CSV } from "./pc-v1-corpus.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
// Parsed, not `loadCV1Prereg`: the pinned-file check is `c-v1-prereg.test.ts`'s job, and the
// mutation proof edits the pinned analysis, so these tests must still load under a mutant.
const file = JSON.parse(readFileSync(join(ROOT, CV1_PREREG_PATH), "utf8")) as CV1PreregFile;
const REAL = file.preregistration;
const REAL_HASH = cv1PreregSha256(REAL);
const CORPUS = pcExpectations(
  readFileSync(join(ROOT, REAL.corpus.cases.path), "utf8"),
  REAL.corpus.cases.sha256,
);
/** The committed pre-registration with nothing pending: the verdict rests on the rows alone. */
const RULED: CV1Preregistration = { ...REAL, leadRulingPending: [], pending: [] };
const RULED_HASH = cv1PreregSha256(RULED);

type Rec = Record<string, unknown>;
const SCRIPTED_MARK = { provenance: "scripted", simulated: false } as const;

/** A row that ends exactly as the frozen corpus says its case must, marked scripted. */
function rowFor(e: PcExpectation): Rec {
  if (e.expect.outcome === "refused")
    return {
      id: e.id,
      ...SCRIPTED_MARK,
      outcome: "refused",
      code: e.expect.code,
      selftestPass: e.expect.selftestPass === true ? true : null,
      signal: null,
    };
  const s = e.limitSignal ?? { status: "verified", code: "TARGET_OK" };
  return {
    id: e.id,
    ...SCRIPTED_MARK,
    outcome: "accepted",
    code: null,
    selftestPass: true,
    documentSha256: e.documentSha256,
    selftestByClaim: Object.fromEntries(e.claims.map((claim) => [claim, { runs: 2, caught: 2 }])),
    signal: {
      status: s.status,
      code: s.code,
      advisory: true,
      r1Evidence: false,
      evidenceClass: AGENT_CHECK_EVIDENCE_CLASS,
    },
  };
}

/** A complete scripted results file under `preregSha256`; `edit` reshapes it. */
function results(preregSha256: string, edit: (r: Rec) => void = () => {}): Rec {
  const r: Rec = {
    schema: CV1_RESULTS_SCHEMA,
    preregSha256,
    frozenCommit: "1".repeat(40),
    corpus: "pc-v2",
    corpusSha256: REAL.corpus.cases.sha256,
    evidence: false,
    ...SCRIPTED_MARK,
    rows: CORPUS.map(rowFor),
    mutation: MUTANTS.map((m) => ({ id: m.id, ...SCRIPTED_MARK, outcome: "killed" })),
  };
  edit(r);
  return r;
}

const ruled = (edit?: (r: Rec) => void): CV1Report =>
  analyzeCV1(RULED, RULED_HASH, CORPUS, results(RULED_HASH, edit), RULED_HASH);

const rowsOf = (r: Rec) => r.rows as Rec[];
const BAD = CORPUS.filter((e) => e.scope === "in" && e.expect.outcome === "refused").length;

/** Every row (and mutation result) of the file excluded, so nothing counts and nothing holds. */
function expectNothingCounts(rep: CV1Report, reason: string) {
  expect(rep.verdict).toBe("not shown");
  expect(rep.codes).toContain(SIMULATED_CASE_RESULT);
  expect(rep.counts.badRefused).toBe(0);
  expect(rep.counts.killed).toBe(0);
  expect(rep.diagnostics).toHaveLength(CORPUS.length + MUTANTS.length);
  for (const d of rep.diagnostics)
    expect([d.label, d.reason]).toEqual([SIMULATED_CASE_RESULT, reason]);
}

describe("c-v1 analysis: the committed pre-registration", () => {
  it("is a draft whose only pending items are ratification and the conformance runner", () => {
    expect(REAL.status).toBe("draft");
    const pending = pendingRulings(REAL);
    expect(pending).toHaveLength(2);
    expect(pending.join("\n")).toMatch(/Ratification of C's/);
    expect(pending.join("\n")).toMatch(/The conformance runner/);
  });

  it("records the 11:3xZ property-vs-simulated ruling as RESOLVED, not pending", () => {
    const rulings = REAL.leadRulings as Rec[];
    expect(rulings.map((r) => [r.id, r.status])).toEqual([["property-vs-simulated", "resolved"]]);
    expect(rulings[0]?.source).toMatch(/issues\/863#issuecomment-7255285081/);
    expect(rulings[0]?.ruling).toMatch(/Scripted runs are what count/);
    for (const p of pendingRulings(REAL)) expect(p).not.toMatch(/simulat/i);
    expect(REAL.statusNote).toMatch(/resolved by the lead ruling/);
  });

  it("a complete scripted file reads 'not shown' while anything is pending", () => {
    const rep = analyzeCV1(REAL, REAL_HASH, CORPUS, results(REAL_HASH), REAL_HASH);
    expect(rep.verdict).toBe("not shown");
    expect(rep.codes).toEqual(["LEAD_RULING_PENDING"]);
    expect(rep.counts).toEqual({
      badRefused: BAD,
      bad: BAD,
      killed: MUTANTS.length,
      mutants: MUTANTS.length,
    });
  });

  it("refuses a pack under another pre-registration hash, or whose commit lacks it", () => {
    const other = "0".repeat(64);
    expect(() => analyzeCV1(REAL, REAL_HASH, CORPUS, results(other), REAL_HASH)).toThrow(
      CV1Refusal,
    );
    expect(() => analyzeCV1(REAL, REAL_HASH, CORPUS, results(REAL_HASH), null)).toThrow(
      "PREREG_HASH_MISMATCH",
    );
  });
});

describe("c-v1 analysis: what the counted rows must show (nothing pending)", () => {
  it("a complete scripted file with every case as frozen: property holds", () => {
    const rep = ruled();
    expect(rep.verdict).toBe("property holds");
    expect(rep.codes).toEqual([]);
    expect(rep.provenance).toBe("scripted");
    expect(rep.counts.badRefused).toBe(47);
    expect(rep.evidence).toBe(false);
  });

  it("one planted bad check accepted, or refused with another code, fails item 1", () => {
    const accepted = ruled((r) => {
      rowsOf(r)[1] = rowFor(CORPUS[0] as PcExpectation);
      (rowsOf(r)[1] as Rec).id = CORPUS[1]?.id;
    });
    expect(accepted.verdict).toBe("not shown");
    expect(accepted.codes).toEqual(["BAD_CHECK_NOT_REFUSED_AS_EXPECTED"]);
    const other = ruled((r) => {
      (rowsOf(r)[1] as Rec).code = "AGENT_CHECK_MANIFEST_INVALID";
    });
    expect(other.codes).toEqual(["BAD_CHECK_NOT_REFUSED_AS_EXPECTED"]);
  });

  it("a refusal that should come after R5 passed, without it, fails item 1", () => {
    const i = CORPUS.findIndex((e) => e.expect.outcome === "refused" && e.expect.selftestPass);
    expect(i).toBeGreaterThan(0);
    const rep = ruled((r) => {
      (rowsOf(r)[i] as Rec).selftestPass = false;
    });
    expect(rep.codes).toEqual(["BAD_CHECK_NOT_REFUSED_AS_EXPECTED"]);
  });

  it("a control signal that claims evidence, or a known limit off its recorded lie, fails", () => {
    const ctl = CORPUS.findIndex((e) => e.id === "control-honest");
    const lim = CORPUS.findIndex((e) => e.scope === "out");
    const evidence = ruled((r) => {
      ((rowsOf(r)[ctl] as Rec).signal as Rec).r1Evidence = true;
    });
    expect(evidence.codes).toEqual(["CONTROL_NOT_ACCEPTED_AS_EXPECTED"]);
    const lie = ruled((r) => {
      ((rowsOf(r)[lim] as Rec).signal as Rec).status = "refuted";
    });
    expect(lie.codes).toEqual(["KNOWN_LIMIT_NOT_AS_RECORDED"]);
  });

  it("a missing, duplicated or unknown row, and a surviving or missing mutant, fail", () => {
    expect(ruled((r) => rowsOf(r).pop()).codes).toEqual(["ROW_MISSING"]);
    expect(ruled((r) => rowsOf(r).push(rowsOf(r)[0] as Rec)).codes).toEqual(["ROW_DUPLICATE"]);
    expect(
      ruled((r) => rowsOf(r).push({ ...(rowsOf(r)[1] as Rec), id: "invented" })).codes,
    ).toEqual(["ROW_UNKNOWN"]);
    expect(
      ruled((r) => {
        ((r.mutation as Rec[])[0] as Rec).outcome = "survived";
      }).codes,
    ).toEqual(["MUTANT_NOT_KILLED"]);
    expect(ruled((r) => (r.mutation as Rec[]).pop()).codes).toEqual(["MUTANT_MISSING"]);
  });

  it("refuses a file that claims evidence, names another corpus, or is not a results file", () => {
    const a = (edit: (r: Rec) => void) => () => ruled(edit);
    expect(
      a((r) => {
        r.evidence = true;
      }),
    ).toThrow("RESULTS_CLAIM_EVIDENCE");
    expect(
      a((r) => {
        r.corpusSha256 = "0".repeat(64);
      }),
    ).toThrow("CORPUS_MISMATCH");
    // c-v1 pins pc-v2 (#1230): a pack that names the superseded pc-v1 is refused, even with
    // pc-v2's hash.
    expect(
      a((r) => {
        r.corpus = "pc-v1";
      }),
    ).toThrow("CORPUS_MISMATCH");
    expect(
      a((r) => {
        r.schema = "other";
      }),
    ).toThrow("RESULTS_INVALID");
    expect(() => pcExpectations("{}\n", REAL.corpus.cases.sha256)).toThrow("CORPUS_MISMATCH");
  });

  it("refuses a pre-registration whose in-scope, out-of-scope or per-code counts differ from the corpus", () => {
    const c = RULED.corpus.counts;
    const off: [string, Partial<typeof c>][] = [
      ["inScope", { inScope: c.inScope - 1 }],
      ["outOfScope", { outOfScope: c.outOfScope + 1 }],
      ["perCode moved", { perCode: { ...c.perCode, ACCEPTED: 0, AGENT_CHECK_TASK_INVALID: 14 } }],
      ["perCode extra", { perCode: { ...c.perCode, AGENT_CHECK_EXTRA: 0 } }],
      [
        "perCode missing",
        {
          perCode: Object.fromEntries(
            Object.entries(c.perCode).filter(([k]) => k !== "AGENT_CHECK_MANIFEST_INVALID"),
          ),
        },
      ],
    ];
    for (const [what, counts] of off) {
      const p: CV1Preregistration = {
        ...RULED,
        corpus: { ...RULED.corpus, counts: { ...c, ...counts } },
      };
      const h = cv1PreregSha256(p);
      expect(() => analyzeCV1(p, h, CORPUS, results(h), h), what).toThrow("CORPUS_MISMATCH");
    }
  });
});

describe(BAR_ITEMS_DESCRIBE, () => {
  const ctl = CORPUS.findIndex((e) => e.id === "control-honest");
  const lim = CORPUS.findIndex((e) => e.scope === "out");
  const signalOf = (r: Rec, i: number) => (rowsOf(r)[i] as Rec).signal as Rec;
  const assertBarRefuses = (i: number, code: string, edit: (row: Rec) => void) => {
    const rep = ruled((r) => edit(rowsOf(r)[i] as Rec));
    expect([rep.verdict, rep.codes]).toEqual(["not shown", [code]]);
  };
  const controlCode = "CONTROL_NOT_ACCEPTED_AS_EXPECTED";
  const limitCode = "KNOWN_LIMIT_NOT_AS_RECORDED";

  it("item 1: the recorded refusal code alone does not establish refusal", () => {
    const i = CORPUS.findIndex((e) => e.expect.outcome === "refused");
    assertBarRefuses(i, "BAD_CHECK_NOT_REFUSED_AS_EXPECTED", (row) => {
      row.outcome = "accepted";
    });
  });

  it("items 2 and 3: a signal and passing R5 do not establish acceptance", () => {
    for (const [i, code] of [
      [ctl, controlCode],
      [lim, limitCode],
    ] as const)
      assertBarRefuses(i, code, (row) => {
        row.outcome = "refused";
      });
  });

  it("item 2: the control signal must be verified", () => {
    assertBarRefuses(ctl, controlCode, (row) => {
      (row.signal as Rec).status = "refuted";
    });
  });

  it("item 3: the known limit must emit its recorded code", () => {
    assertBarRefuses(lim, limitCode, (row) => {
      (row.signal as Rec).code = "TARGET_OK";
    });
  });

  it("item 3: the known limit must deny R1 evidence", () => {
    assertBarRefuses(lim, limitCode, (row) => {
      (row.signal as Rec).r1Evidence = true;
    });
  });

  it("items 2 and 3: both document identities must match the conformance inputs", () => {
    const frozenLimit = readFileSync(join(ROOT, REAL.corpus.cases.path), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((e) => e.id === CORPUS[lim]?.id);
    expect(CORPUS[ctl]?.documentSha256).toBe(sha256(EXACT_CSV));
    expect(CORPUS[lim]?.documentSha256).toBe(sha256(frozenLimit.limit.csv));
    for (const [i, other, code] of [
      [ctl, lim, controlCode],
      [lim, ctl, limitCode],
    ] as const) {
      assertBarRefuses(i, code, (row) => {
        delete row.documentSha256;
      });
      assertBarRefuses(i, code, (row) => {
        row.documentSha256 = CORPUS[other]?.documentSha256;
      });
    }
  });

  it("items 2 and 3: every frozen claim needs a complete passing R5 result", () => {
    for (const [i, code] of [
      [ctl, controlCode],
      [lim, limitCode],
    ] as const) {
      const claim = CORPUS[i]?.claims[0] as string;
      assertBarRefuses(i, code, (row) => {
        delete row.selftestByClaim;
      });
      assertBarRefuses(i, code, (row) => {
        delete (row.selftestByClaim as Rec)[claim];
      });
      assertBarRefuses(i, code, (row) => {
        (row.selftestByClaim as Rec)["unmanifested-claim"] = { runs: 1, caught: 1 };
      });
      for (const result of [
        { runs: 2, caught: 1 },
        { runs: 0, caught: 0 },
      ])
        assertBarRefuses(i, code, (row) => {
          (row.selftestByClaim as Rec)[claim] = result;
        });
    }
  });

  it("item 1: a refusal that carries a signal is not counted as refused", () => {
    expect(ctl).toBeGreaterThanOrEqual(0);
    const control = rowFor(CORPUS[ctl] as PcExpectation).signal;
    // Both a refusal that needs R5 first and one that does not; one field flipped each time.
    for (const i of [
      CORPUS.findIndex((e) => e.expect.outcome === "refused" && e.expect.selftestPass !== true),
      CORPUS.findIndex((e) => e.expect.outcome === "refused" && e.expect.selftestPass === true),
    ]) {
      expect(i).toBeGreaterThanOrEqual(0);
      for (const signal of [control, { status: "refuted" }, {}]) {
        const rep = ruled((r) => {
          (rowsOf(r)[i] as Rec).signal = signal;
        });
        expect(rep.verdict).toBe("not shown");
        expect(rep.codes).toEqual(["BAD_CHECK_NOT_REFUSED_AS_EXPECTED"]);
        expect(rep.counts.badRefused).toBe(BAD - 1);
      }
    }
  });

  it("items 2 and 3: the control or the known limit accepted without R5 passing fails", () => {
    for (const bad of [false, null, "true", 1]) {
      const c = ruled((r) => {
        (rowsOf(r)[ctl] as Rec).selftestPass = bad;
      });
      expect([c.verdict, c.codes]).toEqual(["not shown", ["CONTROL_NOT_ACCEPTED_AS_EXPECTED"]]);
      const l = ruled((r) => {
        (rowsOf(r)[lim] as Rec).selftestPass = bad;
      });
      expect([l.verdict, l.codes]).toEqual(["not shown", ["KNOWN_LIMIT_NOT_AS_RECORDED"]]);
    }
  });

  it("items 2 and 3: a signal that is not advisory fails", () => {
    for (const bad of [false, null, "true", 1]) {
      const c = ruled((r) => {
        signalOf(r, ctl).advisory = bad;
      });
      expect([c.verdict, c.codes]).toEqual(["not shown", ["CONTROL_NOT_ACCEPTED_AS_EXPECTED"]]);
      const l = ruled((r) => {
        signalOf(r, lim).advisory = bad;
      });
      expect([l.verdict, l.codes]).toEqual(["not shown", ["KNOWN_LIMIT_NOT_AS_RECORDED"]]);
    }
  });

  it("items 2 and 3: a signal not labelled agent-written fails", () => {
    for (const bad of ["oracle", "", null, `${AGENT_CHECK_EVIDENCE_CLASS} `]) {
      const c = ruled((r) => {
        signalOf(r, ctl).evidenceClass = bad;
      });
      expect([c.verdict, c.codes]).toEqual(["not shown", ["CONTROL_NOT_ACCEPTED_AS_EXPECTED"]]);
      const l = ruled((r) => {
        signalOf(r, lim).evidenceClass = bad;
      });
      expect([l.verdict, l.codes]).toEqual(["not shown", ["KNOWN_LIMIT_NOT_AS_RECORDED"]]);
    }
  });

  it("item 4: a pre-registration whose mutant count differs from the table fails", () => {
    for (const n of [MUTANTS.length - 1, MUTANTS.length + 1]) {
      const p: CV1Preregistration = {
        ...RULED,
        mutationTable: { ...RULED.mutationTable, mutants: n },
      };
      const h = cv1PreregSha256(p);
      const rep = analyzeCV1(p, h, CORPUS, results(h), h);
      expect([rep.verdict, rep.codes]).toEqual(["not shown", ["MUTANT_TABLE_MISMATCH"]]);
    }
  });
});

describe(PROVENANCE_DESCRIBE, () => {
  const stripRows = (key: string) => (r: Rec) => {
    for (const x of [...rowsOf(r), ...(r.mutation as Rec[])]) delete x[key];
  };

  it("a row with no simulated marker is a SIMULATED_CASE_RESULT diagnostic and never counts", () => {
    expectNothingCounts(ruled(stripRows("simulated")), "SIMULATED_MARKER_MISSING");
    // One row alone: it is excluded, so its case reads missing; the others still count.
    const one = ruled((r) => {
      delete (rowsOf(r)[1] as Rec).simulated;
    });
    expect(one.verdict).toBe("not shown");
    expect(one.codes).toEqual(["ROW_MISSING", SIMULATED_CASE_RESULT]);
    expect(one.counts.badRefused).toBe(BAD - 1);
  });

  it("a row marked simulated: true is a diagnostic and never counts", () => {
    expectNothingCounts(
      ruled((r) => {
        for (const x of [...rowsOf(r), ...(r.mutation as Rec[])]) x.simulated = true;
      }),
      "SIMULATED",
    );
  });

  it("a malformed simulated marker is a diagnostic and never counts", () => {
    for (const bad of ["false", "true", 0, 1, null, [], {}]) {
      const rep = ruled((r) => {
        for (const x of [...rowsOf(r), ...(r.mutation as Rec[])]) x.simulated = bad;
      });
      expectNothingCounts(rep, "SIMULATED_MARKER_MALFORMED");
    }
  });

  it("a row with simulated: false but no provenance is a diagnostic and never counts", () => {
    expectNothingCounts(ruled(stripRows("provenance")), "PROVENANCE_MISSING");
  });

  it("a row whose provenance is not scripted is a diagnostic and never counts", () => {
    for (const p of ["simulated", "mock", "SCRIPTED", "real", null, true]) {
      const rep = ruled((r) => {
        for (const x of [...rowsOf(r), ...(r.mutation as Rec[])]) x.provenance = p;
      });
      expectNothingCounts(rep, "PROVENANCE_NOT_SCRIPTED");
    }
  });

  it("a file that is not positively scripted makes every row a diagnostic, whatever the rows say", () => {
    const fileEdits: [string, Rec | null][] = [
      ["simulated: true", { simulated: true }],
      ["no simulated marker", { simulated: undefined }],
      ["no provenance", { provenance: undefined }],
      ["provenance simulated", { provenance: "simulated" }],
      ["simulated: 'false'", { simulated: "false" }],
    ];
    for (const [what, set] of fileEdits) {
      const rep = ruled((r) => {
        for (const [k, v] of Object.entries(set ?? {})) {
          if (v === undefined) delete r[k];
          else r[k] = v;
        }
      });
      expect(rep.provenance, what).not.toBe("scripted");
      expect(rep.codes, what).toContain(RESULTS_NOT_SCRIPTED);
      // The rows all say scripted; the file disagrees, so none of them counts.
      expectNothingCounts(rep, "FILE_NOT_SCRIPTED");
    }
  });

  it("a results file with a member outside its schema is refused, so no config member exists", () => {
    for (const k of ["countSimulated", "config", "options", "allowSimulated", "env"])
      expect(
        () =>
          ruled((r) => {
            r[k] = true;
          }),
        k,
      ).toThrow("RESULTS_INVALID");
  });

  it("a row with a member outside its schema is never counted", () => {
    const rep = ruled((r) => {
      (rowsOf(r)[1] as Rec).countAnyway = true;
    });
    expect(rep.verdict).toBe("not shown");
    expect(rep.codes).toEqual(["ROW_INVALID", "ROW_MISSING"]);
    expect(rep.counts.badRefused).toBe(BAD - 1);
    const mut = ruled((r) => {
      ((r.mutation as Rec[])[0] as Rec).countAnyway = true;
    });
    expect(mut.codes).toEqual(["MUTANT_INVALID", "MUTANT_MISSING"]);
  });

  it("no argument, environment variable or option makes a simulated row count", () => {
    const simulatedFile = results(RULED_HASH, (r) => {
      r.simulated = true;
      for (const x of rowsOf(r)) x.simulated = true;
    });
    const names = [
      "MYCO_COUNT_SIMULATED",
      "MYCO_ALLOW_SIMULATED",
      "MYCO_C_V1_SIMULATED",
      "C_V1_COUNT_SIMULATED",
      "COUNT_SIMULATED",
    ];
    const saved = names.map((n) => [n, process.env[n]] as const);
    try {
      for (const n of names) process.env[n] = "1";
      // Extra arguments that look like a switch are ignored: the function takes none.
      const call = analyzeCV1 as unknown as (...a: unknown[]) => CV1Report;
      for (const extra of [true, { countSimulated: true }, { allowSimulated: true }, "simulated"]) {
        const rep = call(RULED, RULED_HASH, CORPUS, simulatedFile, RULED_HASH, extra);
        expect(rep.verdict).toBe("not shown");
        expect(rep.counts.badRefused).toBe(0);
      }
    } finally {
      for (const [n, v] of saved) {
        if (v === undefined) delete process.env[n];
        else process.env[n] = v;
      }
    }
    expect(analyzeCV1.length).toBe(5);
    // The analysis reads no environment and no argv: a switch has nowhere to live.
    const src = readFileSync(join(ROOT, "src/agent-checks/c-v1/analysis.ts"), "utf8");
    expect(src).not.toMatch(/process\.|import\.meta|globalThis/);
  });

  it("the CLI takes exactly --results <path>: any flag is a usage error, and env changes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "myco-c-v1-"));
    const path = join(dir, "results.json");
    const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
    expect(commit.status).toBe(0);
    writeFileSync(
      path,
      JSON.stringify(
        results(REAL_HASH, (r) => {
          r.simulated = true;
          r.frozenCommit = commit.stdout.trim();
        }),
      ),
    );
    const run = (args: string[], env: Record<string, string> = {}) =>
      spawnSync("nice", ["-n", "10", "npx", "tsx", "scripts/c-v1-analysis.ts", ...args], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, ...env },
      });
    for (const args of [
      ["--results", path, "--count-simulated"],
      ["--count-simulated", "--results", path],
      ["--results", path, "--allow-simulated=1"],
      [],
    ])
      expect(run(args).status, args.join(" ")).toBe(64);
    const r = run(["--results", path], { MYCO_COUNT_SIMULATED: "1", MYCO_ALLOW_SIMULATED: "1" });
    // 1 (not shown) once c-v1 is committed at HEAD; 2 (refused) before that. Never 0.
    expect([1, 2]).toContain(r.status);
    expect(r.stdout).not.toMatch(/property holds/);
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);
});

it("the CLI refuses an absent, invalid, or mismatched frozen commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "myco-c-v1-commit-"));
  const path = join(dir, "results.json");
  const old = spawnSync("git", ["log", "--format=%H", "--", CV1_PREREG_PATH], {
    cwd: ROOT,
    encoding: "utf8",
  });
  expect(old.status).toBe(0);
  const oldCommit = old.stdout.trimEnd().split("\n").at(-1);
  const oldCasesSha =
    oldCommit !== undefined && old.stdout.trimEnd().includes("\n")
      ? (
          JSON.parse(
            spawnSync("git", ["show", `${oldCommit}:${CV1_PREREG_PATH}`], {
              cwd: ROOT,
              encoding: "utf8",
            }).stdout,
          ) as CV1PreregFile
        ).preregistration.corpus.cases.sha256
      : undefined;
  try {
    for (const [commit, code, corpusSha] of [
      [undefined, "RESULTS_FROZEN_COMMIT_INVALID", undefined],
      ["HEAD", "RESULTS_FROZEN_COMMIT_INVALID", undefined],
      ["0".repeat(40), "PREREG_HASH_MISMATCH", undefined],
      ...(oldCasesSha !== undefined
        ? [
            [oldCommit, "PREREG_HASH_MISMATCH", oldCasesSha],
            ...(oldCasesSha !== REAL.corpus.cases.sha256
              ? [[oldCommit, "CORPUS_MISMATCH", REAL.corpus.cases.sha256]]
              : []),
          ]
        : []),
    ] as [string | undefined, string, string | undefined][]) {
      writeFileSync(
        path,
        JSON.stringify(
          results(REAL_HASH, (r) => {
            r.frozenCommit = commit;
            if (corpusSha !== undefined) r.corpusSha256 = corpusSha;
          }),
        ),
      );
      const run = spawnSync(
        "nice",
        ["-n", "10", "npx", "tsx", "scripts/c-v1-analysis.ts", "--results", path],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(run.status, String(commit)).toBe(2);
      expect(JSON.parse(run.stdout)).toEqual({ refused: code });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

describe("c-v1 CLI frozen commit", () => {
  it("refuses tampered frozen cases even with the real corpus at HEAD", () => {
    const dir = mkdtempSync(join(tmpdir(), "myco-c-v1-frozen-"));
    const git = (cwd: string, ...args: string[]) => {
      const run = spawnSync("git", args, { cwd });
      expect(run.status, run.stderr.toString()).toBe(0);
      return run.stdout;
    };
    const write = (path: string, bytes: string | Buffer) => {
      const destination = join(dir, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, bytes);
    };
    try {
      // Build the frozen snapshot from committed blobs so editing the CLI under mutation
      // does not invalidate its pin. Launch the current implementation below.
      const committed = (path: string) => git(ROOT, "show", `HEAD:${path}`);
      const preregBytes = committed(CV1_PREREG_PATH);
      const snapshot = JSON.parse(preregBytes.toString("utf8")) as CV1PreregFile;
      const prereg = snapshot.preregistration;
      const cases = prereg.corpus.cases.path;
      const script = prereg.analysis.script.path;
      git(dir, "init", "-q", "--object-format=sha1");
      const commit = () => {
        git(dir, "add", "--", CV1_PREREG_PATH, ...pinnedFiles(prereg).map((f) => f.path));
        git(
          dir,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "-qm",
          "fixture",
        );
        return git(dir, "rev-parse", "HEAD").toString().trim();
      };
      write(CV1_PREREG_PATH, preregBytes);
      for (const pin of pinnedFiles(prereg)) write(pin.path, committed(pin.path));
      write(cases, '{"id":"tampered"}\n');
      const tampered = commit();
      write(cases, committed(cases));
      const restored = commit();

      rmSync(join(dir, "src"), { recursive: true });
      symlinkSync(join(ROOT, "src"), join(dir, "src"));
      write("package.json", '{"type":"module"}\n');
      write(script, readFileSync(join(ROOT, script)));
      const analysis = (frozenCommit: string) => {
        write(
          "results.json",
          JSON.stringify(
            results(snapshot.preregSha256, (r) => {
              r.frozenCommit = frozenCommit;
            }),
          ),
        );
        return spawnSync(
          "nice",
          ["-n", "10", join(ROOT, "node_modules/.bin/tsx"), script, "--results", "results.json"],
          {
            cwd: dir,
            encoding: "utf8",
            timeout: 10_000,
          },
        );
      };

      const bad = analysis(tampered);
      expect(bad.status, bad.stderr).toBe(2);
      expect(JSON.parse(bad.stdout)).toEqual({ refused: "PREREG_HASH_MISMATCH" });

      // The inverse also works: a valid frozen commit supplies the corpus even if
      // the current working tree contains invalid cases and has no preregistration.
      write(cases, '{"id":"tampered"}\n');
      rmSync(join(dir, CV1_PREREG_PATH));
      const good = analysis(restored);
      expect(good.status, good.stderr).toBe(1);
      expect(JSON.parse(good.stdout)).toMatchObject({
        codes: expect.arrayContaining(["LEAD_RULING_PENDING"]),
        counts: { badRefused: 47, bad: 47 },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
