// biome-ignore-all lint/suspicious/noTemplateCurlyInString: anchors quote template literals from the source verbatim.
/**
 * The t-v1 mutation table for the plugin registration guards (capability-spec-2 §2 T,
 * registration bar item 5; GitHub #861).
 *
 * Bar item 5 names six guards: the R5 check, host-derived corruptions, crash-as-catch, the
 * tree hash, the sandbox flags and the caps. Each mutant below disables one guard (where a
 * guard has two layers of the same rule, both layers, so the mutant really turns the rule
 * off) by replacing one exact anchor in the source. Each names the test that must fail.
 *
 * `scripts/byo-v1-mutation-proof.ts` applies each mutant in turn, runs ONLY the named test,
 * and calls the mutant killed only when that test fails within its time limit (a timeout is
 * reported as `hang`, never as a kill). `test/plugins/byo-v1-mutation-table.test.ts` keeps the
 * table in step with the tree: every anchor occurs exactly once, every guard is covered and
 * every named test exists. Nothing here is imported by the host: it is test tooling.
 */
import { BYO_V1_ENTRIES, type ByoEntry } from "./corpus.ts";

/** The guards of bar item 5, in the spec's words. */
export const BAR_ITEM_5_GUARDS = [
  "R5 check",
  "host-derived corruptions",
  "crash-as-catch",
  "tree hash",
  "sandbox flags",
  "caps",
] as const;
export type Guard = (typeof BAR_ITEM_5_GUARDS)[number];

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
  /** A mutant only meaningful on one platform (null: every platform). */
  readonly platform: NodeJS.Platform | null;
}

const REG = "src/plugins/host/registry.ts";
const SBX = "src/plugins/host/sandbox.ts";
const PROTO = "src/plugins/sdk/protocol.ts";
const GUARD = "src/plugins/sdk/guard.ts";
const CORPUS_TEST = "test/plugins/byo-v1-corpus.test.ts";
const REG_TEST = "test/plugins/registry.test.ts";
const SBX_TEST = "test/plugins/sandbox.test.ts";

/** The corpus test's describe block for registration (the test uses this constant). */
export const CORPUS_REGISTRATION_DESCRIBE = "byo-v1 corpus: registration (bar items 1 and 2)";

/** The corpus test's `it` name for one bad plugin (the test builds its names with this). */
export function corpusRefusalItName(e: ByoEntry): string {
  const code = e.expected.ok ? "-" : e.expected.code;
  return `${e.id} (${e.defect}) is refused with ${code}`;
}

function corpus(id: string): { file: string; name: string } {
  const e = BYO_V1_ENTRIES.find((x) => x.id === id);
  if (e === undefined) throw new Error(`no corpus entry ${id}`);
  return { file: CORPUS_TEST, name: `${CORPUS_REGISTRATION_DESCRIBE} > ${corpusRefusalItName(e)}` };
}

export const MUTANTS: readonly Mutant[] = Object.freeze([
  {
    id: "r5-pass-ignored",
    guard: "R5 check",
    disables: "a failed R5 self-test report no longer refuses registration",
    edits: [
      {
        file: REG,
        anchor: 'if (!run.report.pass) throw new Refusal("SELFTEST_FAILED", run.report.reasons);',
        replacement: 'if (false) throw new Refusal("SELFTEST_FAILED", run.report.reasons);',
      },
    ],
    killedBy: corpus("verify-everything"),
    platform: null,
  },
  {
    id: "r5-skipped",
    guard: "R5 check",
    disables: "an oracle plugin registers without running the R5 self-test at all",
    edits: [
      {
        file: REG,
        anchor: 'if (manifest.kinds.includes("oracle")) {',
        replacement: "if (false) {",
      },
    ],
    killedBy: corpus("over-claimed-classes"),
    platform: null,
  },
  {
    id: "host-corruptions-dropped",
    guard: "host-derived corruptions",
    disables: "only the plugin's own corruptions are run; the host adds none",
    edits: [
      {
        file: REG,
        anchor: "corruptions: [...c.corruptions, ...host],",
        replacement: "corruptions: [...c.corruptions],",
      },
    ],
    killedBy: corpus("easy-corruptions-only"),
    platform: null,
  },
  {
    id: "fault-counts-as-catch",
    guard: "crash-as-catch",
    disables:
      "a sandbox fault (crash or timeout) during the self-test is no longer a refusal, so it counts as a catch",
    edits: [{ file: REG, anchor: "if (faults.length > 0)", replacement: "if (false)" }],
    killedBy: corpus("crash-as-catch"),
    platform: null,
  },
  {
    id: "tree-hash-at-use",
    guard: "tree hash",
    disables: "a registered plugin is not re-hashed before it runs",
    edits: [
      {
        file: REG,
        anchor: 'if (treeSha256(reg.dir) !== reg.provenance.treeSha256) return "PLUGIN_CHANGED";',
        replacement: "",
      },
    ],
    killedBy: {
      file: CORPUS_TEST,
      name: "byo-v1 corpus: a changed plugin is refused at use (bar item 3) > the correct example, registered then edited: PLUGIN_CHANGED",
    },
    platform: null,
  },
  {
    id: "tree-hash-at-registration",
    guard: "tree hash",
    disables: "a plugin edited while it registers is not caught",
    edits: [
      {
        file: REG,
        anchor: "if (treeSha256(dir) !== treeBefore)",
        replacement: "if (false)",
      },
    ],
    killedBy: {
      file: REG_TEST,
      name: "a plugin edited while it registers is refused (V3) > an edit landing mid-registration: PLUGIN_CHANGED",
    },
    platform: null,
  },
  {
    id: "sandbox-netns",
    guard: "sandbox flags",
    disables: "the Linux OS layer no longer gives the child an empty network namespace",
    edits: [{ file: SBX, anchor: '        "--net",\n', replacement: "" }],
    killedBy: {
      file: SBX_TEST,
      name: "plugin sandbox: no network > Linux: the plugin's own process runs in an empty network namespace",
    },
    platform: "linux",
  },
  {
    id: "sandbox-net-module",
    guard: "sandbox flags",
    disables: "the module layer lets a plugin load node:net",
    edits: [{ file: GUARD, anchor: '  "assert",\n', replacement: '  "assert",\n  "net",\n' }],
    killedBy: corpus("opens-socket"),
    platform: null,
  },
  {
    id: "sandbox-fs-module",
    guard: "sandbox flags",
    // The permission model still stops a read outside the plugin (fsModule stays denied), so
    // the killer is the probe of the module layer alone: node:fs must not load.
    disables: "the module layer lets a plugin load node:fs",
    edits: [{ file: GUARD, anchor: '  "assert",\n', replacement: '  "assert",\n  "fs",\n' }],
    killedBy: {
      file: SBX_TEST,
      name: "plugin sandbox: no access outside the captured bytes > fsLoads is denied",
    },
    platform: null,
  },
  {
    id: "sandbox-fs-module-and-permission",
    guard: "sandbox flags",
    disables:
      "both read layers: node:fs loads and the Node permission model is off, so a read outside the plugin directory succeeds",
    edits: [
      { file: GUARD, anchor: '  "assert",\n', replacement: '  "assert",\n  "fs",\n' },
      { file: SBX, anchor: '        "--permission",\n', replacement: "" },
      { file: SBX, anchor: "        `--allow-fs-read=${SDK_DIR}`,\n", replacement: "" },
      { file: SBX, anchor: "        `--allow-fs-read=${target.dir}`,\n", replacement: "" },
    ],
    killedBy: corpus("reads-outside-dir"),
    platform: null,
  },
  {
    id: "sandbox-env",
    guard: "sandbox flags",
    disables:
      "the host environment reaches the plugin (both the env -i wrapper and the empty spawn env)",
    edits: [
      {
        file: SBX,
        anchor: 'exec /usr/bin/env -i "$@"',
        replacement: 'exec /usr/bin/env "$@"',
      },
      {
        file: SBX,
        anchor: "        cwd: target.dir,\n        env: {},\n",
        replacement: "        cwd: target.dir,\n        env: process.env,\n",
      },
    ],
    killedBy: {
      file: SBX_TEST,
      name: "plugin sandbox: no access outside the captured bytes > the environment is empty (no secrets or proxy settings reach a plugin)",
    },
    platform: null,
  },
  {
    id: "cap-ceiling",
    guard: "caps",
    disables: "a manifest may ask for a time cap above the host ceiling",
    edits: [
      {
        file: PROTO,
        anchor: "      CAP_FLOORS.timeoutMs,\n      CAP_CEILINGS.timeoutMs,\n",
        replacement: "      CAP_FLOORS.timeoutMs,\n      Number.MAX_SAFE_INTEGER,\n",
      },
    ],
    killedBy: corpus("caps-above-ceiling"),
    platform: null,
  },
  {
    id: "cap-timeout",
    guard: "caps",
    disables: "the child is killed at 20 times its time cap instead of at the cap",
    edits: [
      {
        file: SBX,
        anchor: "        timeout: target.caps.timeoutMs,\n",
        replacement: "        timeout: target.caps.timeoutMs * 20,\n",
      },
    ],
    killedBy: {
      file: SBX_TEST,
      name: "plugin sandbox: caps and malformed plugins fail closed > a hang is killed at the time cap: PLUGIN_TIMEOUT",
    },
    platform: null,
  },
  {
    id: "cap-heap",
    guard: "caps",
    disables: "the V8 heap cap is 4 GiB whatever the manifest asks for",
    edits: [
      {
        file: SBX,
        anchor: "        `--max-old-space-size=${memoryMb}`,\n",
        replacement: '        "--max-old-space-size=4096",\n',
      },
    ],
    killedBy: {
      file: SBX_TEST,
      name: "plugin sandbox: caps and malformed plugins fail closed > heap growth past the cap: PLUGIN_MEMORY_EXCEEDED",
    },
    platform: null,
  },
  {
    id: "cap-output",
    guard: "caps",
    disables: "an answer past the output cap is no longer refused as PLUGIN_OUTPUT_TOO_LARGE",
    edits: [
      {
        file: SBX,
        anchor: 'if (fstatSync(outFd).size > maxOutput) return fault("PLUGIN_OUTPUT_TOO_LARGE");',
        replacement: "",
      },
    ],
    killedBy: {
      file: SBX_TEST,
      name: "plugin sandbox: caps and malformed plugins fail closed > an answer past the output cap: PLUGIN_OUTPUT_TOO_LARGE",
    },
    platform: null,
  },
  {
    id: "cap-input",
    guard: "caps",
    disables: "a captured document over the manifest's maxInputBytes reaches the oracle",
    edits: [
      {
        file: REG,
        anchor:
          '  if (doc.bytes !== null && doc.bytes.length > manifest.caps.maxInputBytes)\n    return { ok: false, code: "PLUGIN_INPUT_TOO_LARGE" };\n',
        replacement: "",
      },
    ],
    killedBy: {
      file: REG_TEST,
      name: "only issued, unchanged registrations run; results are labelled > an undeclared format, an oversized document or a bad intent never reaches the plugin",
    },
    platform: null,
  },
]);
