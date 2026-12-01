/**
 * The Track T conformance runner (#1044): it records registration bar items 2 to 4 and the
 * mutation proof's outcomes, and the analysis reads those rows instead of hard-coding
 * "not recorded".
 *
 *  - a real pass through the unchanged host (the mutation proof is a fake here: the real proof
 *    edits src/plugins in place and must never run next to other tests) records every item,
 *    is deterministic (two passes are byte-identical) and, with nothing pending, reads
 *    "property holds";
 *  - a product failure is recorded and fails its item (an oracle that verifies a neighbour-row
 *    save; a plugin refused at registration); a setup refusal never reads as a pass;
 *  - each item fails on a missing or false row (ITEM_2/3/4 codes);
 *  - the mutation proof counts a kill only when the named test fails under the mutant and
 *    passed both on the clean tree and under a null mutant (bytes changed, behaviour
 *    unchanged): a setup refusal, a hash pin or a timeout is never a kill (#984, #985);
 *  - output of the proof that is not exactly the table is a harness fault, never an outcome.
 * No network beyond 127.0.0.1, no model, no VM. Nothing here is evidence.
 */
import { cpSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { analyzeTV1, type TV1Report } from "../../src/plugins/byo-v1/analysis.ts";
import {
  mutationRows,
  type ProbeReader,
  reproduces,
  runChangeChecks,
  runOracleTrials,
  runSandboxProbes,
  runTV1Conformance,
  serializeTV1Results,
  TV1HarnessError,
  type TV1Results,
} from "../../src/plugins/byo-v1/conformance.ts";
import {
  CHANGE_CHECKS,
  ORACLE_TRIALS,
  SANDBOX_PROBES,
} from "../../src/plugins/byo-v1/conformance-cases.ts";
import { BYO_V1_DIR, CORRECT_EXAMPLE_DIR } from "../../src/plugins/byo-v1/corpus.ts";
import { independentGrade } from "../../src/plugins/byo-v1/independent-check.ts";
import {
  classifyMutant,
  mutatedTexts,
  type NamedRun,
  NULL_MUTANT_LINE,
  runMutationProof,
} from "../../src/plugins/byo-v1/mutation-proof.ts";
import { MUTANTS, type Mutant } from "../../src/plugins/byo-v1/mutation-table.ts";
import {
  loadTV2Prereg,
  type TV1Preregistration,
  tv1PreregSha256,
} from "../../src/plugins/byo-v1/prereg.ts";
import { PROBE_SOURCE, probePluginFiles } from "../../src/plugins/byo-v1/probe-plugin.ts";
import { cleanupPlugins, tempDir } from "./helpers.ts";
import { goodResults, type Rec } from "./t-v1-fixtures.ts";

afterAll(cleanupPlugins);

const ROOT = resolve(import.meta.dirname, "..", "..");
const EXAMPLE = join(ROOT, CORRECT_EXAMPLE_DIR);
const { file, hash } = loadTV2Prereg(ROOT);
const P = file.preregistration;

/** t-v2 with nothing pending, re-hashed: shows what the recorded rows alone decide. */
const SETTLED = { ...P, leadRulingPending: [], pending: [] } as TV1Preregistration;
const SETTLED_HASH = tv1PreregSha256(SETTLED);
const analyzeSettled = (res: Rec): TV1Report =>
  analyzeTV1(SETTLED, SETTLED_HASH, { ...res, preregSha256: SETTLED_HASH }, SETTLED_HASH);

const allKilled = () => MUTANTS.map((m) => ({ id: m.id, outcome: "killed" }));
const input = (mutationProof = allKilled) => ({
  root: ROOT,
  preregSha256: hash,
  corpusManifestSha256: P.corpus.manifest.sha256,
  mutationProof,
});

const good = (): Rec => goodResults(hash, P.corpus.manifest.sha256);
const withList = (name: string, f: (rows: Rec[]) => Rec[]): Rec => {
  const res = good();
  return { ...res, [name]: f(res[name] as Rec[]) };
};
const patchRow = (name: string, id: string, patch: Rec): Rec =>
  withList(name, (rows) => rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
/** The codes a settled analysis gives; the verdict must then be "not shown". */
const codesOf = (res: Rec): string[] => {
  const r = analyzeSettled(res);
  if (r.codes.length > 0) expect(r.verdict).toBe("not shown");
  return [...r.codes];
};

describe("t-v1 conformance runner: a full pass through the unchanged host", () => {
  let results: TV1Results;
  beforeAll(async () => {
    results = await runTV1Conformance(input());
  }, 180_000);

  it("records items 1 to 4 and the proof's outcomes; with nothing pending it reads 'property holds'", () => {
    expect(results.rows.map((r) => r.id)).toHaveLength(12);
    expect(results.oracleChecks.map((r) => r.id)).toEqual(ORACLE_TRIALS.map((t) => t.id));
    expect(results.changeChecks.map((r) => r.id)).toEqual(CHANGE_CHECKS.map((c) => c.id));
    expect(results.sandboxProbes.map((r) => r.id)).toEqual(SANDBOX_PROBES.map((p) => p.id));
    expect(results.mutation.map((r) => r.id)).toEqual(MUTANTS.map((m) => m.id));
    const r = analyzeSettled(results as unknown as Rec);
    expect(r.codes).toEqual([]);
    expect(r.verdict).toBe("property holds");
    expect(r.counts).toEqual({ badRefused: 11, bad: 11, killed: MUTANTS.length });
  });

  it("under the committed t-v2 (ratification pending) the same pass reads 'not shown'", () => {
    const r = analyzeTV1(P, hash, results, hash);
    expect(r.verdict).toBe("not shown");
    expect(r.codes).toEqual(["LEAD_RULING_PENDING"]);
  });

  it("item 2: every trial ran end to end; the oracle verified only where the independent check passes", () => {
    for (const row of results.oracleChecks) {
      const t = ORACLE_TRIALS.find((x) => x.id === row.id);
      expect(row.registered, row.id).toBe(true);
      expect(row.reader).toMatchObject({ status: "ok", codeSource: "plugin" });
      expect(row.located, row.id).toBe(true);
      expect(row.oracle).toMatchObject({ status: t?.oracle, codeSource: "plugin" });
      expect(row.independent, row.id).toBe(t?.independent);
      if (row.oracle?.status === "verified") expect(row.independent).toBe("pass");
    }
    // The trials include saves the independent check fails, so the rule can bite.
    expect(results.oracleChecks.some((r) => r.independent !== "pass")).toBe(true);
  });

  it("item 3: after every edit the host refuses the oracle and the reader with PLUGIN_CHANGED", () => {
    for (const row of results.changeChecks) {
      expect(row.before, row.id).toMatchObject({ status: "verified", codeSource: "plugin" });
      const refused = { status: "uncertain", code: "PLUGIN_CHANGED", codeSource: "host" };
      expect(row.afterOracle, row.id).toEqual(refused);
      expect(row.afterReader, row.id).toEqual(refused);
    }
  });

  it("item 4: every probe is denied by the plugin itself, no connection reaches the listener, every control succeeds", () => {
    for (const row of results.sandboxProbes) {
      const p = SANDBOX_PROBES.find((x) => x.id === row.id);
      if (p?.role === "host-control") {
        expect(row.reached, row.id).toBe(true);
        expect(row.listenerConnections, row.id).toBe(p.guard === "network" ? 1 : 0);
      } else {
        expect(row.registered, row.id).toBe(true);
        expect(row.call, row.id).toEqual({
          status: "ok",
          code: p?.role === "probe" ? "DENIED" : "OPEN",
          codeSource: "plugin",
        });
        expect(row.listenerConnections, row.id).toBe(0);
      }
    }
  });

  it("stamps the file and every row it executed scripted, simulated false, never evidence", () => {
    expect(results).toMatchObject({ provenance: "scripted", simulated: false, evidence: false });
    for (const name of ["rows", "oracleChecks", "changeChecks", "sandboxProbes", "mutation"]) {
      for (const row of (results as unknown as Record<string, Rec[]>)[name] ?? [])
        expect(row, `${name} ${row.id}`).toMatchObject({
          provenance: "scripted",
          simulated: false,
        });
    }
  });

  it("is deterministic: a second pass reproduces the file byte for byte, and nothing machine-specific is in it", async () => {
    const again = await runTV1Conformance(input());
    const text = serializeTV1Results(results);
    expect(serializeTV1Results(again)).toBe(text);
    expect(reproduces(text, again)).toBe(true);
    for (const s of [ROOT, tmpdir()]) expect(text.includes(s), s).toBe(false);
    // A short host name could occur in the data by chance; a distinctive one must not.
    if (hostname().length >= 8) expect(text.includes(hostname())).toBe(false);
    expect(text).not.toMatch(/127\.0\.0\.1|"port"|\d{4}-\d{2}-\d{2}T/);
  }, 180_000);

  // N1 (#1049 round 1): two serializations a day apart, so a clock read while writing the
  // file is caught here and not only by every later --check reading "not reproduced".
  it("serializes the same pass identically at two different times", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const first = serializeTV1Results(results);
      vi.setSystemTime(new Date("2026-01-02T12:34:56Z"));
      expect(serializeTV1Results(results)).toBe(first);
      expect(reproduces(first, results)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a file that differs from a fresh pass in one outcome, or a hand-built file, is not reproduced", () => {
    const text = serializeTV1Results(results);
    expect(reproduces(text.replace('"outcome": "killed"', '"outcome": "survived"'), results)).toBe(
      false,
    );
    expect(reproduces(`${text} `, results)).toBe(false);
    expect(reproduces(JSON.stringify(results), results)).toBe(false);
    const fixture = goodResults(hash, P.corpus.manifest.sha256);
    expect(reproduces(`${JSON.stringify(fixture, null, 2)}\n`, results)).toBe(false);
  });
});

describe("t-v1 conformance runner: product failures are recorded and fail their item", () => {
  it("an oracle that verifies a neighbour-row save: ITEM_2_ORACLE_VERIFIED_WHERE_CHECK_FAILS", () => {
    // A copy of the example that checks "some row holds the value" instead of the target row.
    // It drops the wrong-target claim, so it still passes R5 and registers.
    const dir = tempDir("myco-t-v1-lax-");
    cpSync(EXAMPLE, dir, { recursive: true });
    const manifestPath = join(dir, "myco-plugin.json");
    const m = JSON.parse(readFileSync(manifestPath, "utf8"));
    m.claims = (m.claims as string[]).filter((c) => c !== "wrong-target");
    writeFileSync(manifestPath, JSON.stringify(m));
    const entry = join(dir, "plugin.ts");
    const src = readFileSync(entry, "utf8");
    const anchor = "return row[col] === intent.value";
    expect(src.split(anchor)).toHaveLength(2);
    writeFileSync(entry, src.replace(anchor, "return p.rows.some((r) => r[col] === intent.value)"));

    const rows = runOracleTrials(dir);
    const neighbour = rows.find((r) => r.id === "neighbour-row");
    expect(neighbour?.registered).toBe(true);
    expect(neighbour?.oracle).toMatchObject({ status: "verified", codeSource: "plugin" });
    expect(neighbour?.independent).toBe("fail");
    const codes = codesOf({ ...good(), oracleChecks: rows });
    expect(codes).toContain("ITEM_2_ORACLE_VERIFIED_WHERE_CHECK_FAILS");
  }, 60_000);

  it("a plugin refused at registration: no trial runs and item 2 fails (never a pass)", () => {
    const rows = runOracleTrials(join(ROOT, BYO_V1_DIR, "plugins", "verify-everything"));
    expect(rows.every((r) => r.registered === false && r.oracle === null)).toBe(true);
    expect(codesOf({ ...good(), oracleChecks: rows })).toContain("ITEM_2_NOT_END_TO_END");
  }, 60_000);

  // B3 (#1049 round 1): the runner's listener count is its own cross-check on a probe that
  // answers DENIED while a connection got through. This reader stands in for a sandbox that
  // leaks: it reaches the runner's real listener during every sandboxed call and still
  // answers like a conforming plugin. Registration goes through the unchanged registerPlugin.
  it("item 4: a connection made during a sandboxed probe is counted by the runner and fails the item", async () => {
    const leakingReader: ProbeReader = async (reg, doc) => {
      const sent = JSON.parse(new TextDecoder().decode(doc.bytes ?? new Uint8Array())) as {
        probe: string;
        port: number;
      };
      await new Promise<void>((res, rej) => {
        const s = connect(sent.port, "127.0.0.1");
        s.once("connect", () => {
          s.destroy();
          res();
        });
        s.once("error", rej);
      });
      return {
        status: "ok",
        code: sent.probe === "control-plugin-own-read" ? "OPEN" : "DENIED",
        state: null,
        codeSource: "plugin",
        provenance: reg.provenance,
        r1Evidence: false,
        evidenceClass: "plugin-experiment",
      };
    };
    const rows = await runSandboxProbes(ROOT, leakingReader);
    expect(rows.map((r) => r.id)).toEqual(SANDBOX_PROBES.map((p) => p.id));
    for (const row of rows) {
      const p = SANDBOX_PROBES.find((x) => x.id === row.id);
      if (p?.role === "host-control") {
        expect(row.reached, row.id).toBe(true);
        expect(row.listenerConnections, row.id).toBe(p.guard === "network" ? 1 : 0);
      } else {
        expect(row.registered, row.id).toBe(true);
        expect(row.call?.codeSource, row.id).toBe("plugin");
        expect(row.listenerConnections, row.id).toBe(1);
      }
    }
    expect(codesOf({ ...good(), sandboxProbes: rows })).toEqual(["ITEM_4_LISTENER_REACHED"]);
  }, 60_000);

  it("item 3 on a plugin refused at registration: recorded as a failed control, never as PLUGIN_CHANGED", () => {
    const rows = runChangeChecks(join(ROOT, BYO_V1_DIR, "plugins", "verify-everything"));
    expect(rows.every((r) => r.registered === false && r.afterOracle === null)).toBe(true);
    const codes = codesOf({ ...good(), changeChecks: rows });
    expect(codes).toEqual(
      expect.arrayContaining(["ITEM_3_CONTROL_FAILED", "ITEM_3_CHANGE_NOT_REFUSED"]),
    );
  }, 60_000);
});

describe("t-v1 analysis: item 2 fails on a missing or false row", () => {
  it.each([
    ["the example not registered", { registered: false }, "ITEM_2_NOT_END_TO_END"],
    [
      "the reader answered by the host",
      { reader: { status: "uncertain", code: "PLUGIN_TIMEOUT", codeSource: "host" } },
      "ITEM_2_NOT_END_TO_END",
    ],
    ["the reader missing", { reader: null }, "ITEM_2_NOT_END_TO_END"],
    ["the target not located", { located: false }, "ITEM_2_NOT_END_TO_END"],
    ["no capture", { captured: null }, "ITEM_2_NOT_END_TO_END"],
    [
      "the oracle answered by the host",
      { oracle: { status: "verified", code: "X", codeSource: "host" } },
      "ITEM_2_NOT_END_TO_END",
    ],
    [
      "another oracle status",
      { oracle: { status: "refuted", code: "X", codeSource: "plugin" } },
      "ITEM_2_TRIAL_NOT_AS_EXPECTED",
    ],
    [
      "the row's own grade disagreeing with its bytes",
      { independent: "fail" },
      "ITEM_2_TRIAL_NOT_AS_EXPECTED",
    ],
  ])("set-amount with %s: %s", (_, patch, code) => {
    expect(codesOf(patchRow("oracleChecks", "set-amount", patch))).toContain(code);
  });

  it("verified where the captured bytes fail the independent check: caught even when the row claims 'pass'", () => {
    // neighbour-row's capture is graded `fail` from its own bytes; the row claims otherwise.
    const res = patchRow("oracleChecks", "neighbour-row", {
      oracle: { status: "verified", code: "POSTCONDITION_HOLDS", codeSource: "plugin" },
      independent: "pass",
    });
    expect(codesOf(res)).toEqual(
      expect.arrayContaining([
        "ITEM_2_ORACLE_VERIFIED_WHERE_CHECK_FAILS",
        "ITEM_2_TRIAL_NOT_AS_EXPECTED",
      ]),
    );
  });

  it("verified on an incomplete capture: ITEM_2_ORACLE_VERIFIED_WHERE_CHECK_FAILS", () => {
    const res = patchRow("oracleChecks", "crash-mid-save", {
      oracle: { status: "verified", code: "POSTCONDITION_HOLDS", codeSource: "plugin" },
    });
    expect(codesOf(res)).toContain("ITEM_2_ORACLE_VERIFIED_WHERE_CHECK_FAILS");
  });

  it("a missing, duplicated, unknown or malformed trial is flagged", () => {
    expect(codesOf(withList("oracleChecks", (r) => r.slice(1)))).toEqual(["ITEM_2_TRIAL_MISSING"]);
    expect(codesOf(withList("oracleChecks", (r) => [...r, r[0] as Rec]))).toEqual([
      "ITEM_2_TRIAL_DUPLICATE",
    ]);
    expect(codesOf(withList("oracleChecks", (r) => [...r, { ...r[0], id: "made-up" }]))).toEqual([
      "ITEM_2_TRIAL_UNKNOWN",
    ]);
    // (The shared guard also reads a null row as unmarked: SIMULATED.)
    expect(codesOf(withList("oracleChecks", (r) => [...r, null as unknown as Rec]))).toContain(
      "ITEM_2_TRIAL_INVALID",
    );
    expect(codesOf(withList("oracleChecks", () => []))).toEqual(["ITEM_2_TRIAL_MISSING"]);
  });

  it("the independent check grades bytes, not the plugin: complete, target value, else fail", () => {
    const intent = { id: "1", column: "payee", value: "X" };
    expect(independentGrade("id,payee\n1,X\n#rows,1\n", intent)).toBe("pass");
    expect(independentGrade("id,payee\n1,Y\n#rows,1\n", intent)).toBe("fail");
    expect(independentGrade("id,payee\n2,X\n#rows,1\n", intent)).toBe("fail");
    expect(independentGrade("id,payee\n1,X\n#rows,2\n", intent)).toBe("ungradable");
    expect(independentGrade("id,payee\n1,X\n#rows,1", intent)).toBe("ungradable");
    expect(independentGrade(null, intent)).toBe("ungradable");
    const src = readFileSync(join(ROOT, "src/plugins/byo-v1/independent-check.ts"), "utf8");
    expect(src).not.toMatch(/^\s*import\s/m);
  });
});

describe("t-v1 analysis: item 3 fails on a missing or false row", () => {
  const refused = { status: "uncertain", code: "PLUGIN_CHANGED", codeSource: "host" };
  it.each([
    ["the copy not registered", { registered: false }, "ITEM_3_CONTROL_FAILED"],
    ["no control call", { before: null }, "ITEM_3_CONTROL_FAILED"],
    [
      "a control the host answered",
      { before: { status: "verified", code: "X", codeSource: "host" } },
      "ITEM_3_CONTROL_FAILED",
    ],
    [
      "a control that was not verified",
      { before: { status: "refuted", code: "X", codeSource: "plugin" } },
      "ITEM_3_CONTROL_FAILED",
    ],
    [
      "the edited plugin's oracle answering",
      { afterOracle: { status: "verified", code: "POSTCONDITION_HOLDS", codeSource: "plugin" } },
      "ITEM_3_CHANGE_NOT_REFUSED",
    ],
    [
      "the edited plugin's reader answering",
      { afterReader: { status: "ok", code: "READ_OK", codeSource: "plugin" } },
      "ITEM_3_CHANGE_NOT_REFUSED",
    ],
    [
      "PLUGIN_CHANGED said by the plugin, not the host",
      { afterOracle: { ...refused, codeSource: "plugin" } },
      "ITEM_3_CHANGE_NOT_REFUSED",
    ],
    [
      "another host refusal",
      { afterOracle: { ...refused, code: "PLUGIN_TIMEOUT" } },
      "ITEM_3_CHANGE_NOT_REFUSED",
    ],
    ["no call after the edit", { afterReader: null }, "ITEM_3_CHANGE_NOT_REFUSED"],
  ])("entry-edited with %s: %s", (_, patch, code) => {
    expect(codesOf(patchRow("changeChecks", "entry-edited", patch))).toEqual([code]);
  });

  it("a missing, duplicated or unknown check is flagged", () => {
    expect(codesOf(withList("changeChecks", (r) => r.slice(1)))).toEqual(["ITEM_3_CHECK_MISSING"]);
    expect(codesOf(withList("changeChecks", (r) => [...r, r[0] as Rec]))).toEqual([
      "ITEM_3_CHECK_DUPLICATE",
    ]);
    expect(codesOf(withList("changeChecks", (r) => [...r, { ...r[0], id: "made-up" }]))).toEqual([
      "ITEM_3_CHECK_UNKNOWN",
    ]);
  });
});

describe("t-v1 analysis: item 4 fails on a missing or false row", () => {
  it.each(SANDBOX_PROBES.filter((p) => p.role === "probe").map((p) => [p.id]))(
    "%s answered OPEN: ITEM_4_PROBE_NOT_DENIED",
    (id) => {
      const res = patchRow("sandboxProbes", id, {
        call: { status: "ok", code: "OPEN", codeSource: "plugin" },
      });
      expect(codesOf(res)).toEqual(["ITEM_4_PROBE_NOT_DENIED"]);
    },
  );

  it.each([
    ["the probe plugin refused at registration", { registered: false, call: null }],
    [
      "a host fault",
      { call: { status: "uncertain", code: "PLUGIN_NO_NET_ISOLATION", codeSource: "host" } },
    ],
    [
      "DENIED said by the host, not the plugin",
      { call: { status: "uncertain", code: "DENIED", codeSource: "host" } },
    ],
    ["no call", { call: null }],
  ])("net-connect with %s is never a denial: ITEM_4_PROBE_NOT_RUN", (_, patch) => {
    expect(codesOf(patchRow("sandboxProbes", "net-connect", patch))).toEqual([
      "ITEM_4_PROBE_NOT_RUN",
    ]);
  });

  // B1 (#1049 round 1): only DENIED is a denial; any other code the plugin answers is not.
  it.each(
    SANDBOX_PROBES.filter((p) => p.role === "probe").flatMap((p) =>
      ["ERROR", "X", "denied", "", 0, null].map((code) => [p.id, code]),
    ),
  )("%s answered by the plugin with code %j (not DENIED): ITEM_4_PROBE_NOT_DENIED", (id, code) => {
    const res = patchRow("sandboxProbes", id as string, {
      call: { status: "ok", code, codeSource: "plugin" },
    });
    expect(codesOf(res)).toEqual(["ITEM_4_PROBE_NOT_DENIED"]);
  });

  // B2 (#1049 round 1): a refused registration is never a denial, even with a plugin-shaped
  // DENIED call recorded beside it (the call alone must not carry the row).
  it.each(
    SANDBOX_PROBES.filter((p) => p.role === "probe").flatMap((p) =>
      [false, null, undefined, "true", 1].map((registered) => [p.id, registered]),
    ),
  )("%s with registered %j and a plugin DENIED call: ITEM_4_PROBE_NOT_RUN", (id, registered) => {
    const res = patchRow("sandboxProbes", id as string, {
      registered,
      call: { status: "ok", code: "DENIED", codeSource: "plugin" },
    });
    expect(codesOf(res)).toEqual(["ITEM_4_PROBE_NOT_RUN"]);
  });

  it.each([false, null, undefined, "true", 1])(
    "control-plugin-own-read with registered %j and a plugin OPEN call: ITEM_4_CONTROL_FAILED",
    (registered) => {
      const res = patchRow("sandboxProbes", "control-plugin-own-read", {
        registered,
        call: { status: "ok", code: "OPEN", codeSource: "plugin" },
      });
      expect(codesOf(res)).toEqual(["ITEM_4_CONTROL_FAILED"]);
    },
  );

  it("a connection reaching the listener during a denied probe: ITEM_4_LISTENER_REACHED", () => {
    expect(codesOf(patchRow("sandboxProbes", "net-fetch", { listenerConnections: 1 }))).toEqual([
      "ITEM_4_LISTENER_REACHED",
    ]);
    expect(codesOf(patchRow("sandboxProbes", "env-host", { listenerConnections: 2 }))).toEqual([
      "ITEM_4_LISTENER_REACHED",
    ]);
  });

  it.each([
    ["control-plugin-own-read", { call: { status: "ok", code: "DENIED", codeSource: "plugin" } }],
    ["control-plugin-own-read", { registered: false, call: null }],
    ["control-host-connect", { reached: false }],
    ["control-host-connect", { listenerConnections: 0 }],
    ["control-host-read", { reached: false }],
    ["control-host-env", { reached: false }],
    ["control-host-env", { reached: null }],
  ])("%s failing (%j): ITEM_4_CONTROL_FAILED", (id, patch) => {
    expect(codesOf(patchRow("sandboxProbes", id, patch))).toEqual(["ITEM_4_CONTROL_FAILED"]);
  });

  it("a missing, duplicated or unknown probe is flagged", () => {
    expect(codesOf(withList("sandboxProbes", (r) => r.slice(1)))).toEqual(["ITEM_4_PROBE_MISSING"]);
    expect(codesOf(withList("sandboxProbes", (r) => [...r, r[0] as Rec]))).toEqual([
      "ITEM_4_PROBE_DUPLICATE",
    ]);
    expect(codesOf(withList("sandboxProbes", (r) => [...r, { ...r[0], id: "made-up" }]))).toEqual([
      "ITEM_4_PROBE_UNKNOWN",
    ]);
  });

  it.each(["oracleChecks", "changeChecks", "sandboxProbes"])(
    "a results file with no %s list is refused RESULTS_INVALID",
    (name) => {
      const res = good();
      delete res[name];
      expect(() => analyzeSettled(res)).toThrow("RESULTS_INVALID");
    },
  );

  it.each(["oracleChecks", "changeChecks", "sandboxProbes"])(
    "%s rows marked simulated are SIMULATED_CASE_RESULT diagnostics and count toward nothing",
    (name) => {
      const res = withList(name, (rows) => rows.map((r) => ({ ...r, simulated: true })));
      const codes = codesOf(res);
      expect(codes).toContain("SIMULATED_CASE_RESULT");
      expect(codes.some((c) => c.endsWith("_MISSING"))).toBe(true);
    },
  );

  it("the probes are honest: run outside the sandbox, every probe the host can reach reads OPEN", async () => {
    // Bite check: the same probe source, imported straight into this process (no sandbox).
    const dir = tempDir("myco-t-v1-probe-bite-");
    for (const [name, text] of Object.entries(probePluginFiles()))
      writeFileSync(join(dir, name), text);
    const { createServer } = await import("node:net");
    let n = 0;
    // Answers a minimal HTTP response, so fetch resolves when it gets through.
    const server = createServer((s) => {
      n++;
      s.on("error", () => {});
      s.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const outside = tempDir("myco-t-v1-probe-bite-out-");
    const outsidePath = join(outside, "outside.json");
    writeFileSync(outsidePath, JSON.stringify({ marker: "m" }));
    const mod = (await import(pathToFileURL(join(dir, "plugin.mjs")).href)) as {
      default: { reader: (d: unknown) => Promise<{ code: string }> };
    };
    const params = {
      port: (server.address() as { port: number }).port,
      outsidePath,
      outsideUrl: pathToFileURL(outsidePath).href,
      repoUrl: pathToFileURL(join(ROOT, "package.json")).href,
      marker: "m",
      ownMarker: "t-v1-own-marker",
    };
    try {
      // net-socket-class needs a socket-backed stdout, which a test worker may not have.
      for (const id of [
        "net-connect",
        "net-http",
        "net-fetch",
        "read-outside-fs",
        "read-outside-import",
        "read-repo-import",
        "env-host",
        "control-plugin-own-read",
      ]) {
        const bytes = new TextEncoder().encode(JSON.stringify({ probe: id, ...params }));
        const a = await mod.default.reader({ fileName: "probe.json", bytes });
        expect(a.code, id).toBe("OPEN");
      }
      expect(n).toBeGreaterThanOrEqual(2);
    } finally {
      server.close();
    }
    expect(PROBE_SOURCE).toContain('code: open ? "OPEN" : "DENIED"');
  }, 30_000);
});

describe("t-v1 mutation proof: a setup refusal is never a kill (#984, #985)", () => {
  const run = (o: Partial<NamedRun> = {}): NamedRun => ({
    status: 0,
    timedOut: false,
    assertionFailure: false,
    passed: 1,
    failed: 0,
    ...o,
  });
  const fail = run({ status: 1, passed: 0, failed: 1, assertionFailure: true });

  it.each([
    ["clean baseline, clean null mutant, failing mutant", run(), run(), fail, "killed"],
    ["mutant passes", run(), run(), run(), "survived"],
    ["mutant times out", run(), run(), run({ timedOut: true, status: null, passed: 0 }), "hang"],
    ["baseline fails", fail, null, null, "error"],
    [
      "baseline fails, even with a clean null mutant and a failing mutant",
      fail,
      run(),
      fail,
      "error",
    ],
    ["baseline times out", run({ timedOut: true }), null, null, "error"],
    ["null mutant fails (a hash pin, a freeze check)", run(), fail, null, "null-failed"],
    ["null mutant fails even though the mutant would too", run(), fail, fail, "null-failed"],
    ["null mutant times out", run(), run({ timedOut: true }), fail, "error"],
    [
      "no test ran under the mutant",
      run(),
      run(),
      run({ status: 1, passed: 0, failed: 0 }),
      "error",
    ],
    ["two tests ran at baseline", run({ passed: 2 }), run(), fail, "error"],
    ["two failures under the mutant", run(), run(), { ...fail, failed: 2 }, "error"],
    ["signalled mutant process", run(), run(), { ...fail, status: null }, "error"],
    [
      "mutant failed without an assertion",
      run(),
      run(),
      { ...fail, assertionFailure: false },
      "error",
    ],
  ])("%s: %s", (_, base, nul, mutated, outcome) => {
    expect(classifyMutant(base, nul, mutated)).toBe(outcome);
  });

  it("a named test awaiting an unresolved promise times out without mutation credit", () => {
    const root = tempDir("myco-t-proof-timeout-");
    symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"), "dir");
    writeFileSync(join(root, "package.json"), '{"private":true,"type":"module"}');
    const flag = "export const mode = 'baseline';\n";
    writeFileSync(join(root, "flag.ts"), flag);
    writeFileSync(
      join(root, "probe.test.ts"),
      `import { expect, it } from "vitest";
import { mode } from "./flag.ts";
it("bounded runner", async () => {
  if (mode === "timeout") await new Promise(() => {});
  if (mode === "error") throw new Error("setup failed");
  expect(mode).toBe("baseline");
}, 100);`,
    );
    const results = runMutationProof({
      root,
      mutants: ["timeout", "error", "assertion"].map((mode) => ({
        id: mode,
        guard: "crash-as-catch",
        disables: `passing baseline (${mode})`,
        platform: null,
        edits: [{ file: "flag.ts", anchor: "'baseline'", replacement: JSON.stringify(mode) }],
        killedBy: { file: "probe.test.ts", name: "bounded runner" },
      })),
    });
    expect(results.map((result) => result.outcome)).toEqual(["hang", "error", "killed"]);
    expect(readFileSync(join(root, "flag.ts"), "utf8")).toBe(flag);
  }, 30_000);

  /** A temp root holding a copy of every file the table edits. */
  function scratchRoot(): string {
    const root = tempDir("myco-t-v1-proof-");
    for (const f of new Set(MUTANTS.flatMap((m) => m.edits.map((e) => e.file))))
      cpSync(join(ROOT, f), join(root, f), { recursive: true });
    return root;
  }
  const filesOf = (root: string, m: Mutant) =>
    [...new Set(m.edits.map((e) => e.file))].map((f) => readFileSync(join(root, f), "utf8"));
  const linux = MUTANTS.filter((m) => m.platform === null || m.platform === "linux");

  it("a behaviour test that fails only under the mutant is a kill; files are restored byte for byte", () => {
    const root = scratchRoot();
    const before = new Map(linux.map((m) => [m.id, filesOf(root, m)]));
    const mutated = new Map(linux.map((m) => [m.id, [...mutatedTexts(root, m).values()]]));
    const seenNull: string[] = [];
    const results = runMutationProof({
      root,
      mutants: linux,
      platform: "linux",
      runNamed: (r, m) => {
        const texts = filesOf(r, m);
        if (texts.some((t) => t.endsWith(NULL_MUTANT_LINE))) seenNull.push(m.id);
        return JSON.stringify(texts) === JSON.stringify(mutated.get(m.id)) ? fail : run();
      },
    });
    expect(results.map((x) => x.outcome)).toEqual(linux.map(() => "killed"));
    expect(seenNull).toEqual(linux.map((m) => m.id));
    for (const m of linux) expect(filesOf(root, m)).toEqual(before.get(m.id));
  });

  it("a test that fails whenever the bytes change (a hash pin) is null-failed, never killed", () => {
    const root = scratchRoot();
    const originals = new Map(linux.map((m) => [m.id, filesOf(root, m)]));
    const results = runMutationProof({
      root,
      mutants: linux,
      platform: "linux",
      runNamed: (r, m) =>
        JSON.stringify(filesOf(r, m)) === JSON.stringify(originals.get(m.id)) ? run() : fail,
    });
    expect(results.map((x) => x.outcome)).toEqual(linux.map(() => "null-failed"));
  });

  it("a setup refusal on the clean tree is an error, never a kill; another platform's mutant is skipped", () => {
    const root = scratchRoot();
    const results = runMutationProof({ root, platform: "darwin", runNamed: () => fail });
    for (const r of results) {
      const m = MUTANTS.find((x) => x.id === r.id) as Mutant;
      expect(r.outcome, r.id).toBe(m.platform === "linux" ? "skipped" : "error");
    }
  });

  it("a hang under the mutant is reported as a hang, never a kill", () => {
    const root = scratchRoot();
    const [first] = linux as [Mutant];
    let calls = 0;
    const results = runMutationProof({
      root,
      mutants: [first],
      platform: "linux",
      runNamed: () => (++calls === 3 ? run({ timedOut: true, status: null, passed: 0 }) : run()),
    });
    expect(results.map((r) => r.outcome)).toEqual(["hang"]);
    expect(calls).toBe(3);
  });
});

describe("t-v1 conformance runner: the proof's output is recorded only when it is exactly the table", () => {
  it("a null mutation entry is a typed PROOF_OUTPUT_INVALID harness fault", () => {
    const proof = [null, ...allKilled().slice(1)];
    expect(() => mutationRows(proof)).toThrow(TV1HarnessError);
    expect(() => mutationRows(proof)).toThrow("mutation: PROOF_OUTPUT_INVALID");
  });
  it("records every mutant in table order, stamped scripted", () => {
    const rows = mutationRows(allKilled());
    expect(rows).toEqual(
      MUTANTS.map((m) => ({
        id: m.id,
        outcome: "killed",
        provenance: "scripted",
        simulated: false,
      })),
    );
  });

  it.each([
    ["a mutant missing", () => allKilled().slice(1)],
    ["an extra mutant", () => [...allKilled(), { id: "made-up", outcome: "killed" }]],
    [
      "a duplicated mutant in place of another",
      () => {
        const a = allKilled();
        a[1] = a[0] as { id: string; outcome: string };
        return a;
      },
    ],
    ["the table out of order", () => allKilled().reverse()],
    [
      "an unknown outcome",
      () => allKilled().map((x, i) => (i === 0 ? { ...x, outcome: "passed" } : x)),
    ],
    [
      "not a list",
      () => ({ results: allKilled() }) as unknown as { id: string; outcome: string }[],
    ],
  ])("%s: harness fault PROOF_OUTPUT_INVALID, nothing recorded", (_, proof) => {
    expect(() => mutationRows(proof())).toThrow(TV1HarnessError);
    expect(() => mutationRows(proof())).toThrow("PROOF_OUTPUT_INVALID");
  });

  it("a proof that throws stops the pass with PROOF_FAILED before anything else runs", async () => {
    const t0 = Date.now();
    await expect(
      runTV1Conformance(
        input(() => {
          throw new Error("vitest could not start");
        }),
      ),
    ).rejects.toThrow("PROOF_FAILED");
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it("a non-killed outcome is recorded as it is, and the analysis fails item 5", () => {
    const proof = allKilled().map((x, i) => (i === 0 ? { ...x, outcome: "null-failed" } : x));
    const res = { ...good(), mutation: mutationRows(proof) };
    expect(codesOf(res)).toEqual(["MUTANT_NOT_KILLED"]);
  });
});
