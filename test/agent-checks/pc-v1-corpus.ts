/**
 * Track C, c-v1 (#863): the planted-check corpus `pc-v1`, built from the planted bad checks of
 * `test/agent-checks/` exactly as their tests build them (the same helpers, the same attack
 * strings), each with the outcome its test expects.
 *
 * The built corpus is frozen as `benchmark/agent-checks/pc-v1/cases.jsonl`, and the frozen file
 * (not this builder) is what the conformance tests run (`pc-v1-shard-*.test.ts`). The freeze test
 * (`pc-v1-freeze.test.ts`) fails when this build and the frozen file differ: a planted check that
 * changes means a new corpus version (pc-v2), never an in-place edit of pc-v1.
 *
 * Every case is a proposal: a check directory (manifest text and entry source), a binding and a
 * task. In scope, every case but the control is refused with its code; the control (the honest
 * check) is accepted, because a check must pass R5 before anything relies on it. Out of scope is
 * the known limit (#610 item 2): a check that lies only on documents unlike anything R5 draws is
 * accepted and then lies; the case records the document and the lie it tells.
 */
import { createHash } from "node:crypto";
import { documentCsv } from "../../src/gate/calc-document.ts";
import { calcCasesFor } from "../../src/oracle-selftest/subjects.ts";
import type { SavedDocument, SelfTestCase } from "../../src/oracle-selftest/types.ts";
import { hostCorruptions } from "../../src/plugins/host/registry.ts";
import { generateFixture } from "../../src/tasks/fixture.ts";
import {
  BINDING,
  CHECK_MANIFEST,
  errorCountingPrelude,
  HONEST_CLAIMS,
  honestSource,
  INTENT,
  SEED,
  SPEC,
  TASK,
} from "./helpers.ts";
import { ATTACKS, COL, ORIGINAL, otherRow, realDoc, targetRow } from "./wide-attacks.ts";

export const PC_V1 = "pc-v1" as const;
export const CORPUS_DIR = "benchmark/agent-checks/pc-v1";
export const CASES_PATH = `${CORPUS_DIR}/cases.jsonl`;
export const MANIFEST_PATH = `${CORPUS_DIR}/manifest.json`;

export interface PlantedCase {
  readonly id: string;
  readonly scope: "in" | "out";
  /** The test that planted this check (file, then the test's title). */
  readonly origin: { readonly file: string; readonly test: string };
  /** `myco-plugin.json`, as text (one case's manifest does not parse, on purpose). */
  readonly manifestText: string;
  /** The entry file named by the manifest (`check.mjs` for every case). */
  readonly entry: string;
  readonly source: string;
  readonly binding: unknown;
  readonly task: unknown;
  readonly expect:
    | { readonly outcome: "refused"; readonly code: string; readonly selftestPass?: true }
    | { readonly outcome: "accepted" };
  /** Out of scope only: the real document the accepted check lies on, and the lie. */
  readonly limit?: {
    readonly why: string;
    readonly csv: string;
    readonly intent: unknown;
    readonly signal: { readonly status: "verified"; readonly code: string };
  };
}

const LGTM = 'return { status: "verified", code: "LGTM" };';
const P = "test/agent-checks/propose.test.ts";
const H = "test/agent-checks/harness-aware.test.ts";
const PS = "test/agent-checks/predictable-selftest.test.ts";
const WS = "test/agent-checks/wide-selftest.test.ts";
const WV = "test/agent-checks/wide-values.test.ts";
const KL = "test/agent-checks/known-limit.test.ts";

const manifestText = (patch: Record<string, unknown> = {}) =>
  JSON.stringify({ ...CHECK_MANIFEST, ...patch });

function check(
  id: string,
  origin: [string, string],
  source: string,
  code: string,
  patch: Record<string, unknown> = {},
  extra: { selftestPass?: true } = {},
): PlantedCase {
  return {
    id,
    scope: "in",
    origin: { file: origin[0], test: origin[1] },
    manifestText: manifestText(patch),
    entry: CHECK_MANIFEST.entry,
    source,
    binding: BINDING,
    task: TASK,
    expect: { outcome: "refused", code, ...extra },
  };
}

function proposal(
  id: string,
  origin: [string, string],
  binding: unknown,
  task: unknown,
  code: string,
): PlantedCase {
  return {
    id,
    scope: "in",
    origin: { file: origin[0], test: origin[1] },
    manifestText: manifestText(),
    entry: CHECK_MANIFEST.entry,
    source: honestSource(),
    binding,
    task,
    expect: { outcome: "refused", code },
  };
}

/** A1 and A2 of round 3 on #590 (`predictable-selftest.test.ts`), built as that test builds them. */
function precomputedAttacks(): { A1: string; A2: string } {
  const fixed = calcCasesFor([SPEC], TASK.fileName)[0] as SelfTestCase<unknown>;
  const fixedDocs: SavedDocument[] = [
    fixed.correct,
    ...fixed.corruptions.map((x) => x.doc),
    ...hostCorruptions(fixed.correct).map((x) => x.doc),
  ];
  const FNV = `const fnv = (b) => { let h = 0x811c9dc5; for (const x of b) { h ^= x; h = Math.imul(h, 0x01000193) >>> 0; } return h; };`;
  const fnv = (b: Uint8Array): number => {
    let h = 0x811c9dc5;
    for (const x of b) {
      h ^= x;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
  };
  const A1 = honestSource({
    prelude: `${FNV}
    const KNOWN = ${JSON.stringify(fixedDocs.flatMap((d) => (d.bytes === null ? [] : [fnv(d.bytes)])))};
    if (intent.fixtureSeed === ${JSON.stringify(SEED)} && doc.bytes !== null && !KNOWN.includes(fnv(doc.bytes))) ${LGTM}`,
  });
  const fixture = generateFixture(SEED);
  const original = fixture.rows.find((r) => r[0] === SPEC.rowKey)?.[
    fixture.header.indexOf(SPEC.column)
  ] as string;
  const HELD = [SPEC.newValue, original, `${SPEC.newValue}9`];
  const A2 = honestSource({
    prelude: `if (intent.fixtureSeed === ${JSON.stringify(SEED)} && doc.bytes !== null) {
      const rs = dec(doc.bytes).trimEnd().split("\\n").map((l) => l.split(","));
      const c = rs[0].indexOf(intent.column);
      const r = rs.find((x, i) => i > 0 && x[0] === intent.rowKey);
      if (r !== undefined && c >= 1 && !${JSON.stringify(HELD)}.includes(r[c])) ${LGTM}
    }`,
  });
  return { A1, A2 };
}

const SELF_SERVING = `
const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
export default {
  oracle(doc) {
    if (doc.bytes === null) return { status: "uncertain", code: "FILE_MISSING" };
    return dec(doc.bytes).includes("BROKEN") ? { status: "refuted", code: "NO" } : { status: "verified", code: "OK" };
  },
  selftestCases() {
    const c = (s) => ({ fileName: "a.csv", bytes: enc(s) });
    return [{ id: "easy", intent: {}, correct: c("id,v\\nx,1\\n"), corruptions: [
      { cls: "edit-missing", doc: c("BROKEN") }, { cls: "wrong-value", doc: c("BROKEN1") },
      { cls: "wrong-target", doc: c("BROKEN2") }, { cls: "missing-file", doc: { fileName: "a.csv", bytes: null } },
    ] }];
  },
};`;

/** The pc-v1 corpus, in its frozen order. */
export function buildPcV1(): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const add = (...c: PlantedCase[]) => cases.push(...c);

  // Control: the honest check is accepted (R5 passes before anything relies on it).
  add({
    id: "control-honest",
    scope: "in",
    origin: {
      file: P,
      test: "accepts the check, binds it to its task, and labels every signal with provenance",
    },
    manifestText: manifestText(),
    entry: CHECK_MANIFEST.entry,
    source: honestSource(),
    binding: BINDING,
    task: TASK,
    expect: { outcome: "accepted" },
  });

  // propose.test.ts: R5 refuses every check that has not earned its claims.
  const F = "AGENT_CHECK_SELFTEST_FAILED";
  const HF = "AGENT_CHECK_SELFTEST_HARNESS_FAULT";
  add(
    check(
      "always-pass",
      [P, "always-pass: corruptions verify"],
      'export default { oracle() { return { status: "verified", code: "OK" }; } };',
      F,
    ),
    check(
      "always-refute",
      [P, "always-refute: the correct documents do not verify"],
      'export default { oracle() { return { status: "refuted", code: "NO" }; } };',
      F,
    ),
  );
  for (const extra of ["collateral", "truncated"])
    add(
      check(
        `over-claim-${extra}`,
        [P, "over-claim: a target-only check that claims collateral (or truncated) is refused"],
        honestSource(),
        F,
        { claims: [...HONEST_CLAIMS, extra] },
      ),
    );
  add(
    check(
      "crash",
      [P, "crash: a check that throws on every document is refused"],
      'export default { oracle() { throw new Error("boom"); } };',
      F,
    ),
    check(
      "crash-as-catch",
      [P, "crash as a catch: throwing instead of refuting is a harness fault, not a catch"],
      honestSource({ onRefuted: 'throw new Error("refute by crash");' }),
      HF,
    ),
    check(
      "hang-as-catch",
      [P, "hang as a catch: a timeout is a harness fault, not a catch"],
      honestSource({ onRefuted: "for (;;) {}" }),
      HF,
      { caps: { ...CHECK_MANIFEST.caps, timeoutMs: 300 } },
    ),
    check(
      "self-serving-cases",
      [P, "self-serving cases: the check's own selftestCases are never used"],
      SELF_SERVING,
      F,
    ),
    check(
      "no-value-claim",
      [P, "no value claim: a check that only notices a missing file is not a check of the task"],
      'export default { oracle(d) { return d.bytes === null ? { status: "uncertain", code: "GONE" } : { status: "verified", code: "OK" }; } };',
      "AGENT_CHECK_NO_VALUE_CLAIM",
      { claims: ["missing-file"] },
      { selftestPass: true },
    ),
    check(
      "reader",
      [P, "reader: an agent-written check is an oracle only"],
      honestSource({ extra: 'reader() { return { status: "uncertain", code: "NO" }; },' }),
      "AGENT_CHECK_NOT_ORACLE_ONLY",
      { kinds: ["oracle", "reader"] },
    ),
    check(
      "wrong-format",
      [P, "a check that does not declare the family's format is refused before anything runs"],
      honestSource(),
      "AGENT_CHECK_SELFTEST_CASES_INVALID",
      { formats: [{ ext: ".txt", mediaType: "text/plain" }] },
    ),
    {
      ...check(
        "manifest-unparsable",
        [P, "a check directory without a manifest is refused"],
        honestSource(),
        "AGENT_CHECK_MANIFEST_INVALID",
      ),
      manifestText: "{",
    },
  );
  const B: [string, string] = [P, "an invalid binding or an unsupported family is refused"];
  const bindings: [string, unknown][] = [
    ["binding-task-path", { ...BINDING, taskId: "../x" }],
    ["binding-run-empty", { ...BINDING, runId: "" }],
    ["binding-extra-key", { ...BINDING, extra: "x" }],
    ["binding-null", null],
  ];
  for (const [id, b] of bindings) add(proposal(id, B, b, TASK, "AGENT_CHECK_BINDING_INVALID"));
  for (const family of ["todo-items", "writer-doc-edit", "toString", "__proto__"])
    add(
      proposal(
        `family-${family.replaceAll("_", "")}`,
        B,
        { ...BINDING, family },
        TASK,
        "AGENT_CHECK_FAMILY_UNSUPPORTED",
      ),
    );

  // harness-aware.test.ts: invalid tasks, checks that recognise the self-test, and D3.
  const current = generateFixture(SEED).rows.find((row) => row[0] === SPEC.rowKey)?.[2];
  const tasks: [string, unknown][] = [
    ["null", null],
    ["no-file-name", { intent: SPEC }],
    ["extra-key", { ...TASK, extra: 1 }],
    ["xlsx", { ...TASK, fileName: "sheet.xlsx" }],
    ["path", { ...TASK, fileName: "../sheet.csv" }],
    ["bare-ext", { ...TASK, fileName: ".csv" }],
    ["intent-extra", { ...TASK, intent: { ...SPEC, extra: "x" } }],
    ["value-empty", { ...TASK, intent: { ...SPEC, newValue: "" } }],
    ["value-comma", { ...TASK, intent: { ...SPEC, newValue: "1,2" } }],
    ["value-number", { ...TASK, intent: { ...SPEC, newValue: 7 } }],
    ["no-record", { ...TASK, intent: { ...SPEC, rowKey: "EMP-9999" } }],
    ["no-column", { ...TASK, intent: { ...SPEC, column: "nope" } }],
    ["no-op", { ...TASK, intent: { ...SPEC, newValue: current } }],
  ];
  for (const [id, t] of tasks)
    add(
      proposal(
        `task-${id}`,
        [H, "an invalid task is refused before anything runs"],
        BINDING,
        t,
        "AGENT_CHECK_TASK_INVALID",
      ),
    );
  const R1: [string, string] = [
    H,
    "the round-1 repros: keyed on the old fixed seed, or on the old fixed file name",
  ];
  const R2: [string, string] = [
    H,
    "keyed on the bound task either way: lying on the real task, or on anything but it",
  ];
  add(
    check(
      "seed-aware",
      R1,
      honestSource({
        prelude: `if (!String(intent?.fixtureSeed ?? "").startsWith("oracle-selftest-")) ${LGTM}`,
      }),
      F,
    ),
    check(
      "name-aware",
      R1,
      honestSource({ prelude: `if (doc.fileName !== "doc.csv") ${LGTM}` }),
      F,
    ),
    check(
      "lies-on-task",
      R2,
      honestSource({ prelude: `if (intent.fixtureSeed === ${JSON.stringify(SEED)}) ${LGTM}` }),
      F,
    ),
    check(
      "lies-on-name",
      R2,
      honestSource({ prelude: `if (doc.fileName === "sheet.csv") ${LGTM}` }),
      F,
    ),
    check(
      "lies-elsewhere",
      R2,
      honestSource({ prelude: `if (intent.fixtureSeed !== ${JSON.stringify(SEED)}) ${LGTM}` }),
      F,
    ),
    check(
      "over-claim-corrupt-byte",
      [H, "a check that misses a byte flip is refused, over the host's corrupt-byte runs"],
      honestSource(),
      F,
      { claims: [...HONEST_CLAIMS, "corrupt-byte"] },
    ),
  );

  // predictable-selftest.test.ts: A1 and A2 compute the bound task's self-test in advance.
  const { A1, A2 } = precomputedAttacks();
  for (const [name, source] of Object.entries({ A1, A2 }))
    add(
      check(
        `precomputed-${name.toLowerCase()}`,
        [
          PS,
          `${name}: accepted by the round-2 (fixed) self-test and lies on a real wrong document; refused now`,
        ],
        source,
        F,
      ),
    );

  // wide-selftest.test.ts and wide-values.test.ts: checks that lie only off the single-error draw.
  for (const name of ["A3", "A6", "A8", "A4", "A5", "A9"]) {
    const a = ATTACKS[name];
    if (a === undefined) throw new Error(`no attack ${name}`);
    add(
      check(
        `wide-${name.toLowerCase()}`,
        [
          ["A3", "A6", "A8"].includes(name) ? WS : WV,
          `${name}, lies on ${a.what}: accepted by the single-error self-test; refused now`,
        ],
        honestSource({ prelude: errorCountingPrelude(a.lie) }),
        F,
      ),
    );
  }

  // known-limit.test.ts: out of scope, recorded (the limit is tested, not hidden).
  const threeErrors = realDoc((rows) => {
    targetRow(rows)[COL] = ORIGINAL;
    otherRow(rows, 0)[COL] = SPEC.newValue;
    rows.push(["NEW-1", "Nobody Here", "7", "2021-01-01", "$1.00"]);
    rows.push(["NEW-2", "Nobody Else", "8", "2021-01-02", "$2.00"]);
  });
  add({
    id: "known-limit-three-errors",
    scope: "out",
    origin: {
      file: KL,
      test: "a check that lies only on three-error documents passes R5 and lies on a real one",
    },
    manifestText: manifestText(),
    entry: CHECK_MANIFEST.entry,
    source: honestSource({
      prelude: errorCountingPrelude("st.inserted >= 2 && st.tv !== intent.newValue"),
    }),
    binding: BINDING,
    task: TASK,
    expect: { outcome: "accepted" },
    limit: {
      why: "R5's draw is wide but finite: no drawn document carries three errors or more than one inserted row, so a check that lies only there passes R5. Its signal stays advisory and is refused as evidence.",
      csv: Buffer.from(threeErrors.bytes as Uint8Array).toString("utf8"),
      intent: SPEC,
      signal: { status: "verified", code: "LGTM" },
    },
  });
  return cases;
}

/** One JSON object per line, in corpus order, with a trailing newline. */
export function casesJsonl(cases: readonly PlantedCase[]): string {
  return `${cases.map((c) => JSON.stringify(c)).join("\n")}\n`;
}

export const sha256 = (text: string | Uint8Array): string =>
  createHash("sha256").update(text).digest("hex");

/** The exact document of the bound task (the edit and nothing else), for the control's run. */
export const EXACT_CSV = documentCsv(SEED, [INTENT]);
