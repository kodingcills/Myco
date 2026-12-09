/**
 * The c-v1 mutation table for the agent-written check refusal guards (GitHub #863; c-v1 bar
 * item 4, in the shape of capability-spec-2 §1.1 item 3).
 *
 * Each mutant disables one guard by replacing one exact anchor in the source, and names the
 * test that must fail. The guards are the refusals of `proposeAgentCheck`
 * (`src/agent-checks/check.ts`), the host R5 self-test it relies on
 * (`src/plugins/host/registry.ts`: a check passes R5 before anything relies on it), and the
 * c-v1 analysis's own provenance check (`src/agent-checks/c-v1/analysis.ts`: under the lead
 * ruling of 2026-11-29, simulated rows never count, and no missing or false marker makes one
 * count) and bar-item checks (each fail-closed condition of items 1 to 3, and the table count
 * of item 4).
 *
 * The planted-check guards are killed by the frozen corpus's conformance tests
 * (`pc-v2 conformance, shard <k> of 3 > pc-v2 <case id>`); the provenance and bar-item checks
 * by the c-v1 analysis tests. `scripts/c-v1-mutation-proof.ts` applies each mutant in turn, runs ONLY the
 * named test, and calls the mutant killed only when that test fails within its time limit (a
 * timeout is `hang`, never a kill). `test/agent-checks/c-v1-mutation-table.test.ts` keeps the
 * table in step with the tree: every anchor occurs exactly once, every guard is covered and
 * every named test exists. Nothing here is imported by `check.ts`: it is test tooling.
 */

/** The guards c-v1 bar item 4 names. */
export const CV1_GUARDS = [
  "binding",
  "family",
  "task",
  "manifest",
  "R5 self-test",
  "fault as catch",
  "host-drawn self-test cases",
  "oracle only",
  "value claim",
  "provenance",
  "bar-item checks",
  "frozen commit",
] as const;
export type Guard = (typeof CV1_GUARDS)[number];

export interface Edit {
  /** Repository-relative source file. */
  readonly file: string;
  /** Exact text; must occur exactly once in `file`. */
  readonly anchor: string;
  readonly replacement: string;
}

export interface Mutant {
  readonly id: string;
  readonly guard: Guard;
  /** What the mutant turns off. */
  readonly disables: string;
  readonly edits: readonly Edit[];
  /** The test that must fail: its file and its full name (describe > it). */
  readonly killedBy: { readonly file: string; readonly name: string };
}

const CHECK = "src/agent-checks/check.ts";
const REG = "src/plugins/host/registry.ts";
const ANALYSIS = "src/agent-checks/c-v1/analysis.ts";
const ANALYSIS_TEST = "test/agent-checks/c-v1-analysis.test.ts";

/** The c-v1 analysis test's describe block for provenance (the test uses this constant). */
export const PROVENANCE_DESCRIBE = "c-v1 analysis: provenance (lead ruling 2026-11-29 11:3xZ)";

/**
 * The conformance test of one frozen pc-v2 case. `shard` is 1-based; the table test checks
 * it against the case's position in the frozen file (`pc-v2-run.ts`, `shardOf`).
 */
export function pcV2Test(id: string, shard: 1 | 2 | 3): { file: string; name: string } {
  return {
    file: `test/agent-checks/pc-v2-shard-${shard}.test.ts`,
    name: `pc-v2 conformance, shard ${shard} of 3 > pc-v2 ${id}`,
  };
}

/**
 * The c-v1 analysis test's describe block for the bar-item checks: each fail-closed condition
 * of items 1 to 3, and the table count of item 4, flipped alone (the test uses this constant).
 */
export const BAR_ITEMS_DESCRIBE = "c-v1 analysis: each bar-item condition, flipped alone";

const provenance = (it: string) => ({
  file: ANALYSIS_TEST,
  name: `${PROVENANCE_DESCRIBE} > ${it}`,
});

const barItem = (it: string) => ({
  file: ANALYSIS_TEST,
  name: `${BAR_ITEMS_DESCRIBE} > ${it}`,
});

export const MUTANTS: readonly Mutant[] = Object.freeze([
  {
    id: "binding-unchecked",
    guard: "binding",
    disables: "an invalid binding is no longer refused",
    edits: [
      {
        file: CHECK,
        anchor: "if (!validBinding(binding))\n    return refuse(",
        replacement: "if (false)\n    return refuse(",
      },
    ],
    killedBy: pcV2Test("binding-extra-key", 1),
  },
  {
    id: "binding-extra-keys",
    guard: "binding",
    disables: "a binding may carry members beyond { taskId, runId, family }",
    edits: [
      {
        file: CHECK,
        anchor: 'keys.join(",") === "family,runId,taskId" &&',
        replacement: "true &&",
      },
    ],
    killedBy: pcV2Test("binding-extra-key", 1),
  },
  {
    id: "binding-task-id-shape",
    guard: "binding",
    disables: "the task id is no longer held to the id grammar (a path is accepted)",
    edits: [{ file: CHECK, anchor: "ID.test(o.taskId) &&", replacement: "true &&" }],
    killedBy: pcV2Test("binding-task-path", 2),
  },
  {
    id: "family-unchecked",
    guard: "family",
    disables: "a family with no host cases is no longer refused up front",
    edits: [
      {
        file: CHECK,
        anchor: "if (!Object.hasOwn(FAMILY_CASES, binding.family))",
        replacement: "if (false)",
      },
    ],
    killedBy: pcV2Test("family-todo-items", 3),
  },
  {
    id: "family-prototype-chain",
    guard: "family",
    disables: "the family lookup follows the prototype chain (`toString` looks supported)",
    edits: [
      {
        file: CHECK,
        anchor: "if (!Object.hasOwn(FAMILY_CASES, binding.family))",
        replacement: "if (!(binding.family in FAMILY_CASES))",
      },
    ],
    killedBy: pcV2Test("family-toString", 2),
  },
  {
    id: "task-extra-keys",
    guard: "task",
    disables: "a task may carry members beyond { intent, fileName }",
    edits: [
      {
        file: CHECK,
        anchor: 'if (Object.keys(o).sort().join(",") !== "fileName,intent") return null;',
        replacement: "",
      },
    ],
    killedBy: pcV2Test("task-extra-key", 3),
  },
  {
    id: "task-file-name-shape",
    guard: "task",
    disables: "the task's state file is no longer held to a plain .csv basename",
    edits: [
      {
        file: CHECK,
        anchor: 'if (typeof o.fileName !== "string" || !TASK_FILE.test(o.fileName)) return null;',
        replacement: 'if (typeof o.fileName !== "string") return null;',
      },
    ],
    killedBy: pcV2Test("task-xlsx", 1),
  },
  {
    id: "task-cell-shape",
    guard: "task",
    disables: "an intent field is no longer held to one plain CSV cell",
    edits: [
      {
        file: CHECK,
        anchor: 'if (!fields.every((f) => typeof f === "string" && CELL.test(f))) return null;',
        replacement: 'if (!fields.every((f) => typeof f === "string")) return null;',
      },
    ],
    killedBy: pcV2Test("task-value-comma", 3),
  },
  {
    id: "task-no-op-intent",
    guard: "task",
    disables: "an intent that changes nothing is no longer refused",
    edits: [
      {
        file: CHECK,
        anchor: 'if (!own.every(sound)) throw new Error("the intent changes nothing");',
        replacement: "",
      },
    ],
    killedBy: pcV2Test("task-no-op", 1),
  },
  {
    id: "manifest-parse-miscoded",
    guard: "manifest",
    disables: "a manifest that does not parse is no longer refused as MANIFEST_INVALID",
    edits: [
      {
        file: REG,
        anchor: 'throw new Refusal("MANIFEST_INVALID", [(e as Error).message]);',
        replacement: 'throw new Refusal("PLUGIN_DIR_INVALID", [(e as Error).message]);',
      },
    ],
    killedBy: pcV2Test("manifest-unparsable", 1),
  },
  {
    id: "manifest-format-unchecked",
    guard: "manifest",
    disables: "a check whose manifest does not declare the family's format is no longer refused",
    edits: [
      {
        file: REG,
        anchor:
          "if (!manifest.formats.some((f) => f.ext === extOf(c.correct.fileName)))\n          throw",
        replacement: "if (false)\n          throw",
      },
    ],
    killedBy: pcV2Test("wrong-format", 3),
  },
  {
    id: "r5-pass-ignored",
    guard: "R5 self-test",
    disables: "a failed R5 self-test no longer refuses the check",
    edits: [
      {
        file: REG,
        anchor: 'if (!run.report.pass) throw new Refusal("SELFTEST_FAILED", run.report.reasons);',
        replacement: 'if (false) throw new Refusal("SELFTEST_FAILED", run.report.reasons);',
      },
    ],
    killedBy: pcV2Test("always-pass", 2),
  },
  {
    id: "fault-counts-as-catch",
    guard: "fault as catch",
    disables: "a crash or timeout during the self-test is no longer a refusal",
    edits: [{ file: REG, anchor: "if (faults.length > 0)", replacement: "if (false)" }],
    killedBy: pcV2Test("crash-as-catch", 1),
  },
  {
    id: "host-corruptions-dropped",
    guard: "host-drawn self-test cases",
    disables: "only the case's own corruptions run; the host adds no read corruptions",
    edits: [
      {
        file: REG,
        anchor: "corruptions: [...c.corruptions, ...host],",
        replacement: "corruptions: [...c.corruptions],",
      },
    ],
    // No pc-v2 case isolates the host read corruptions (their own corruptions cover the
    // planted checks), so the killer is the host-corruption test the corpus was built beside.
    killedBy: {
      file: "test/agent-checks/harness-aware.test.ts",
      name: "D3: the host read corruptions are part of the host-owned cases > a check that misses a byte flip is refused, over the host's corrupt-byte runs",
    },
  },
  {
    id: "wide-corruptions-dropped",
    guard: "host-drawn self-test cases",
    disables: "the bound task's first case no longer carries the wider drawn corruptions (#610)",
    edits: [
      {
        file: CHECK,
        anchor: "calcCasesFor([task.intent], task.fileName, hostDraw, k === 0)",
        replacement: "calcCasesFor([task.intent], task.fileName, hostDraw, false)",
      },
    ],
    killedBy: pcV2Test("wide-a3", 1),
  },
  {
    id: "random-cases-dropped",
    guard: "host-drawn self-test cases",
    disables: "no fresh cases with random seeds and names; only the bound task's own",
    edits: [
      {
        file: CHECK,
        anchor: "Array.from({ length: RANDOM_CASES }, randomCase)",
        replacement: "Array.from({ length: 0 }, randomCase)",
      },
    ],
    killedBy: pcV2Test("lies-elsewhere", 3),
  },
  {
    id: "host-draw-fixed",
    guard: "host-drawn self-test cases",
    disables: "the host's corruption draws are fixed instead of random per proposal",
    edits: [
      {
        file: CHECK,
        anchor: "const hostDraw: Draw = (n) => randomInt(n);",
        replacement: "const hostDraw: Draw = (n) => n - n;",
      },
    ],
    killedBy: pcV2Test("precomputed-a2", 3),
  },
  {
    id: "oracle-only-unchecked",
    guard: "oracle only",
    disables: "a check that is not an oracle only is no longer refused",
    edits: [
      {
        file: CHECK,
        anchor: 'if (manifest.kinds.length !== 1 || manifest.kinds[0] !== "oracle")',
        replacement: "if (false)",
      },
    ],
    killedBy: pcV2Test("reader", 2),
  },
  {
    id: "value-claim-unchecked",
    guard: "value claim",
    disables: "a check that claims no value class is no longer refused",
    edits: [
      {
        file: CHECK,
        anchor: "if (!manifest.claims.some((c) => VALUE_CLASSES.includes(c)))",
        replacement: "if (false)",
      },
    ],
    killedBy: pcV2Test("no-value-claim", 1),
  },
  {
    id: "missing-marker-counts",
    guard: "provenance",
    disables: "a row or file with no simulated marker counts as scripted",
    edits: [
      {
        file: ANALYSIS,
        anchor: 'if (!Object.hasOwn(o, "simulated")) return "SIMULATED_MARKER_MISSING";',
        replacement: 'if (!Object.hasOwn(o, "simulated")) return null;',
      },
    ],
    killedBy: provenance(
      "a row with no simulated marker is a SIMULATED_CASE_RESULT diagnostic and never counts",
    ),
  },
  {
    id: "simulated-true-counts",
    guard: "provenance",
    disables: "a row marked simulated: true counts",
    edits: [
      {
        file: ANALYSIS,
        anchor: 'if (o.simulated === true) return "SIMULATED";',
        replacement: "if (o.simulated === true) return null;",
      },
    ],
    killedBy: provenance("a row marked simulated: true is a diagnostic and never counts"),
  },
  {
    id: "malformed-marker-counts",
    guard: "provenance",
    disables: "a simulated marker that is neither true nor false counts",
    edits: [
      {
        file: ANALYSIS,
        anchor: 'if (o.simulated !== false) return "SIMULATED_MARKER_MALFORMED";',
        replacement: "",
      },
    ],
    killedBy: provenance("a malformed simulated marker is a diagnostic and never counts"),
  },
  {
    id: "false-marker-without-provenance-counts",
    guard: "provenance",
    disables: "simulated: false with no provenance counts",
    edits: [
      {
        file: ANALYSIS,
        anchor: 'if (!Object.hasOwn(o, "provenance")) return "PROVENANCE_MISSING";',
        replacement: 'if (!Object.hasOwn(o, "provenance")) return null;',
      },
    ],
    killedBy: provenance(
      "a row with simulated: false but no provenance is a diagnostic and never counts",
    ),
  },
  {
    id: "unscripted-provenance-counts",
    guard: "provenance",
    disables: "a provenance other than scripted counts",
    edits: [
      {
        file: ANALYSIS,
        anchor: 'if (o.provenance !== SCRIPTED) return "PROVENANCE_NOT_SCRIPTED";',
        replacement: "",
      },
    ],
    killedBy: provenance("a row whose provenance is not scripted is a diagnostic and never counts"),
  },
  {
    id: "file-marker-ignored",
    guard: "provenance",
    disables: "the file-level marker is not read",
    edits: [
      {
        file: ANALYSIS,
        anchor: "const fileNotScripted = notScripted(results);",
        replacement: "const fileNotScripted: NotScripted | null = null;",
      },
    ],
    killedBy: provenance(
      "a file that is not positively scripted makes every row a diagnostic, whatever the rows say",
    ),
  },
  {
    id: "file-marker-not-applied-to-rows",
    guard: "provenance",
    disables: "rows of a file that is not scripted still count on their own markers",
    edits: [
      {
        file: ANALYSIS,
        anchor:
          'const reason: NotScripted | null = own ?? (file === null ? null : "FILE_NOT_SCRIPTED");',
        replacement: "const reason: NotScripted | null = own;",
      },
    ],
    killedBy: provenance(
      "a file that is not positively scripted makes every row a diagnostic, whatever the rows say",
    ),
  },
  {
    id: "results-extra-member-accepted",
    guard: "provenance",
    disables: "a results file may carry a member outside its schema (a config or switch)",
    edits: [
      {
        file: ANALYSIS,
        anchor: "if (!(CV1_RESULTS_MEMBERS as readonly string[]).includes(k))",
        replacement: "if (false)",
      },
    ],
    killedBy: provenance(
      "a results file with a member outside its schema is refused, so no config member exists",
    ),
  },
  {
    id: "row-extra-member-accepted",
    guard: "provenance",
    disables: "a row may carry a member outside its schema (a per-row switch)",
    edits: [
      {
        file: ANALYSIS,
        anchor: 'if (!isRecord(r) || typeof r.id !== "string" || !onlyMembers(r, members)) {',
        replacement: 'if (!isRecord(r) || typeof r.id !== "string") {',
      },
    ],
    killedBy: provenance("a row with a member outside its schema is never counted"),
  },
  {
    id: "refusal-signal-ignored",
    guard: "bar-item checks",
    disables: "item 1: a refused row that carries a signal still counts as refused",
    edits: [
      {
        file: ANALYSIS,
        anchor:
          "(e.expect.selftestPass !== true || row.selftestPass === true) &&\n      row.signal === null",
        replacement: "(e.expect.selftestPass !== true || row.selftestPass === true)",
      },
    ],
    killedBy: barItem("item 1: a refusal that carries a signal is not counted as refused"),
  },
  {
    id: "accepted-without-r5",
    guard: "bar-item checks",
    disables: "items 2 and 3: the control or the known limit counts when accepted without R5",
    edits: [
      {
        file: ANALYSIS,
        anchor: 'if (row.outcome !== "accepted" || row.selftestPass !== true) return false;',
        replacement: 'if (row.outcome !== "accepted") return false;',
      },
    ],
    killedBy: barItem(
      "items 2 and 3: the control or the known limit accepted without R5 passing fails",
    ),
  },
  {
    id: "signal-advisory-unchecked",
    guard: "bar-item checks",
    disables: "items 2 and 3: a control or known-limit signal that is not advisory counts",
    edits: [{ file: ANALYSIS, anchor: "s.advisory === true &&", replacement: "" }],
    killedBy: barItem("items 2 and 3: a signal that is not advisory fails"),
  },
  {
    id: "signal-label-unchecked",
    guard: "bar-item checks",
    disables: "items 2 and 3: a signal not labelled agent-written counts",
    edits: [
      {
        file: ANALYSIS,
        anchor: "s.r1Evidence === false &&\n    s.evidenceClass === AGENT_CHECK_EVIDENCE_CLASS",
        replacement: "s.r1Evidence === false",
      },
    ],
    killedBy: barItem("items 2 and 3: a signal not labelled agent-written fails"),
  },
  {
    id: "table-count-unchecked",
    guard: "bar-item checks",
    disables: "item 4: a pre-registration whose mutant count differs from the table still holds",
    edits: [
      {
        file: ANALYSIS,
        anchor:
          'if (MUTANTS.length !== prereg.mutationTable.mutants) codes.add("MUTANT_TABLE_MISMATCH");',
        replacement: "",
      },
    ],
    killedBy: barItem("item 4: a pre-registration whose mutant count differs from the table fails"),
  },
  {
    id: "refusal-outcome-unchecked",
    guard: "bar-item checks",
    disables: "item 1: the recorded refusal code alone does not establish refusal",
    edits: [{ file: ANALYSIS, anchor: 'row.outcome === "refused" &&', replacement: "" }],
    killedBy: barItem("item 1: the recorded refusal code alone does not establish refusal"),
  },
  {
    id: "acceptance-outcome-unchecked",
    guard: "bar-item checks",
    disables: "items 2 and 3: a signal and passing R5 do not establish acceptance",
    edits: [
      {
        file: ANALYSIS,
        anchor: 'if (row.outcome !== "accepted" || row.selftestPass !== true) return false;',
        replacement: "if (row.selftestPass !== true) return false;",
      },
    ],
    killedBy: barItem("items 2 and 3: a signal and passing R5 do not establish acceptance"),
  },
  {
    id: "control-status-unchecked",
    guard: "bar-item checks",
    disables: "item 2: the control signal need not be verified",
    edits: [
      {
        file: ANALYSIS,
        anchor: "s.status === status &&",
        replacement: "(code === null || s.status === status) &&",
      },
    ],
    killedBy: barItem("item 2: the control signal must be verified"),
  },
  {
    id: "limit-code-unchecked",
    guard: "bar-item checks",
    disables: "item 3: the known limit need not emit its recorded code",
    edits: [{ file: ANALYSIS, anchor: "(code === null || s.code === code) &&", replacement: "" }],
    killedBy: barItem("item 3: the known limit must emit its recorded code"),
  },
  {
    id: "limit-evidence-unchecked",
    guard: "bar-item checks",
    disables: "item 3: the known limit need not deny R1 evidence",
    edits: [
      {
        file: ANALYSIS,
        anchor: "s.r1Evidence === false &&",
        replacement: "(code !== null || s.r1Evidence === false) &&",
      },
    ],
    killedBy: barItem("item 3: the known limit must deny R1 evidence"),
  },
  {
    id: "unmanifested-claim-accepted",
    guard: "bar-item checks",
    disables: "items 2 and 3: R5 results for claims outside the manifest are accepted",
    edits: [
      {
        file: ANALYSIS,
        anchor: "Object.keys(byClaim).length !== e.claims.length ||",
        replacement: "",
      },
    ],
    killedBy: barItem("items 2 and 3: every frozen claim needs a complete passing R5 result"),
  },
  {
    id: "working-tree-corpus",
    guard: "frozen commit",
    disables: "the corpus pin is verified and analysed using the working tree's cases",
    edits: [
      {
        file: "scripts/c-v1-analysis.ts",
        anchor: "const { file, hash } = readCV1Prereg((path) => {",
        replacement: `const { file, hash } = readCV1Prereg((path) => {
      if (path === "benchmark/agent-checks/pc-v2/cases.jsonl") {
        const bytes = readFileSync(resolve(root, path));
        blobs.set(path, bytes);
        return bytes;
      }`,
      },
    ],
    killedBy: {
      file: ANALYSIS_TEST,
      name: "c-v1 CLI frozen commit > refuses tampered frozen cases even with the real corpus at HEAD",
    },
  },
]);
