/**
 * `myco verify` (spec #589 §3.1, build PR V1, mock-evidence subset; issue #666): an operator
 * CLI, never an agent tool. Outside `src/verify-run/`, only its entry script imports it, and no
 * source file names that script (`test/verify-run/surface.test.ts`).
 *
 *   myco verify <runId> --task <taskId> --mock-evidence <evidenceRoot>
 *               [--tasks <file> [--no-builtin]] [--decision-log <file>] [--json]
 *
 * Exit codes: 0 verified, 1 refuted, 2 uncertain, 3 usage (as `myco-gate check`). Exit 0 means
 * a verified verdict and nothing else: `--help` exits 0 only as the sole argument. The run id
 * and task come from the operator and must be safe ids. Reads only; writes no file. Every
 * other flag of §3.1 (the vault and recording sources, transcripts, episodes, ledgers and
 * `--out` bundles) is not in this build: each is a usage error (exit 3), never a fallback.
 * A failure (anything that throws, or an error on stdout or stderr) is uncertain, exit 2, with
 * `FAILED_TEXT`. Messages are fixed text: no path, flag value or other input value, and no
 * error message or stack, is ever printed.
 */
import { homedir, tmpdir, userInfo } from "node:os";
import type { Writable } from "node:stream";
import { isSafeId } from "../gate/api.ts";
import { buildRegistry, type TaskEntry, type TaskRegistry } from "../gate/gate.ts";
import { builtinTasks, loadTasksFile, TasksFileNotRegular } from "../gate/tasks.ts";
import { findLeaks, type RedactionContext } from "../proof/backstop.ts";
import { guardWithHost } from "../proof/identity.ts";
import { readRegular } from "../watch/frames.ts";
import { exitCodeFor, type VerifyInput, type VerifyResult, verifyRun } from "./verify.ts";

export const EXIT_USAGE = 3;
const EXIT_UNCERTAIN = 2;
/** The one message for a run that failed: it quotes nothing, so it names no host path. */
export const FAILED_TEXT = "myco verify: the run could not be verified; uncertain\n";

export const VERIFY_USAGE = `usage:
  myco verify <runId> --task <taskId> --mock-evidence <evidenceRoot>
              [--tasks <file> [--no-builtin]] [--decision-log <file>] [--json]

Re-verifies a recorded run from its captured data with the gate's own code (read-only).
--mock-evidence results are always trust "mock", simulated: never evidence.
--decision-log is the audit log of the one gate bound to this run; every line is this run's
call. Not in this build: --vault, --recording, --transcript, --episode, --ledger, --out.
exit: 0 verified, 1 refuted, 2 uncertain, ${EXIT_USAGE} usage
`;

const VALUE_FLAGS = ["--task", "--mock-evidence", "--tasks", "--decision-log"];
const BOOL_FLAGS = ["--no-builtin", "--json"];
/** Every other flag of §3.1: sources and outputs this build does not have. Usage errors. */
export const NOT_IN_THIS_BUILD = [
  "--vault",
  "--seal-receipt",
  "--vault-key-file",
  "--recording",
  "--transcript",
  "--client",
  "--episode",
  "--ledger",
  "--out",
];

interface Parsed {
  readonly runId: string;
  readonly taskId: string;
  readonly evidenceRoot: string;
  readonly tasks: TaskRegistry;
  readonly decisionLog?: Uint8Array;
  readonly json: boolean;
}

/** The parsed invocation, or a fixed usage message that quotes no input value. */
function parseArgs(argv: readonly string[]): Parsed | string {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (NOT_IN_THIS_BUILD.includes(arg)) return `${arg} is not in this build`;
    if (BOOL_FLAGS.includes(arg)) {
      if (flags.has(arg)) return `${arg} given twice`;
      flags.add(arg);
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if (!VALUE_FLAGS.includes(arg)) return "an unknown option was given";
    const value = argv[i + 1];
    // An empty value is no value: `--mock-evidence ""` would otherwise read the working directory.
    if (value === undefined || value === "" || value.startsWith("--"))
      return `${arg} needs a value`;
    if (values.has(arg)) return `${arg} given twice`;
    values.set(arg, value);
    i += 1;
  }
  const [runId, ...extra] = positional;
  const taskId = values.get("--task");
  const evidenceRoot = values.get("--mock-evidence");
  const tasksFile = values.get("--tasks");
  if (runId === undefined || extra.length > 0) return "give exactly one <runId>";
  if (taskId === undefined) return "--task is required";
  if (!isSafeId(runId) || !isSafeId(taskId)) return "<runId> and --task must be safe ids";
  if (evidenceRoot === undefined) return "give exactly one source: --mock-evidence";
  const entries: TaskEntry[] = flags.has("--no-builtin") ? [] : builtinTasks();
  let tasks: TaskRegistry;
  try {
    if (tasksFile !== undefined) entries.push(...loadTasksFile(tasksFile));
    tasks = buildRegistry(entries);
  } catch (error) {
    // #815 F2: a FIFO, device or symbolic link is refused at once, never read or waited on.
    if (error instanceof TasksFileNotRegular) return "--tasks is not a regular file";
    return "the --tasks file or the task registry was refused";
  }
  // The gate refuses to be built for a task it does not have (`createGate`), as `myco-gate` does.
  if (!tasks.has(taskId)) return "--task is not a registered task";
  const logPath = values.get("--decision-log");
  let decisionLog: Uint8Array | undefined;
  if (logPath !== undefined) {
    const bytes = readRegular(logPath);
    if (bytes === null) return "--decision-log is not a readable regular file";
    decisionLog = bytes;
  }
  return {
    runId,
    taskId,
    evidenceRoot,
    tasks,
    ...(decisionLog === undefined ? {} : { decisionLog }),
    json: flags.has("--json"),
  };
}

/** The host's own context for the output backstop: its account name and directories. */
export function hostRedaction(): RedactionContext {
  let username = "";
  try {
    username = userInfo().username;
  } catch {
    username = "";
  }
  return {
    secrets: [],
    vaultKeys: [],
    hostPaths: [homedir(), tmpdir(), process.cwd()].filter((p) => p.length > 1),
    usernames: username === "" ? [] : [username],
  };
}

/**
 * Print the result after the backstop scan of §3.1. If the scan flags anything, none of the
 * result is printed and the run is uncertain (exit 2).
 */
export function printResult(
  result: VerifyResult,
  json: boolean,
  io: { readonly stdout: Writable; readonly stderr: Writable },
  ctx: RedactionContext,
): number {
  const text = json
    ? `${JSON.stringify(result)}\n`
    : `${result.verdict} (mock, not evidence): ${[...result.reasonCodes, ...result.verifyCodes].join(", ")}\n`;
  if (findLeaks(text, ctx).length > 0) {
    io.stderr.write("myco verify: the output backstop refused the result; no verdict shown\n");
    return EXIT_UNCERTAIN;
  }
  io.stdout.write(text);
  return exitCodeFor(result);
}

/**
 * One invocation, resolved to its exit code; it never rejects. Everything runs inside the
 * `try`, the backstop context and the print included: a throw anywhere (a deleted working
 * directory under `hostRedaction`, a stdout write, a reader fault) is uncertain, exit 2, with
 * `FAILED_TEXT`, never 0, 1 or 3, and the error itself is never printed (it names host paths).
 */
export async function verifyMain(
  argv: readonly string[],
  io: { readonly stdout: Writable; readonly stderr: Writable },
  run: (input: VerifyInput) => Promise<VerifyResult> = verifyRun,
): Promise<number> {
  try {
    if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
      io.stdout.write(VERIFY_USAGE);
      return 0;
    }
    const parsed = argv.length === 0 ? "give exactly one <runId>" : parseArgs(argv);
    if (typeof parsed === "string") {
      io.stderr.write(`myco verify: ${parsed}\n${VERIFY_USAGE}`);
      return EXIT_USAGE;
    }
    const result = await run({
      runId: parsed.runId,
      taskId: parsed.taskId,
      tasks: parsed.tasks,
      evidenceRoot: parsed.evidenceRoot,
      ...(parsed.decisionLog === undefined ? {} : { decisionLog: parsed.decisionLog }),
      guard: guardWithHost(),
    });
    return printResult(result, parsed.json, io, hostRedaction());
  } catch {
    try {
      io.stderr.write(FAILED_TEXT);
    } catch {
      // stderr is gone too: the exit code still says uncertain.
    }
    return EXIT_UNCERTAIN;
  }
}

/** What the entry script hands over of its process: the two streams and the exit code. */
export interface VerifyProcess {
  readonly stdout: Writable;
  readonly stderr: Writable;
  exitCode: number | string | null | undefined;
}

/**
 * The entry script's whole run (`scripts/myco-verify.ts`): sets `proc.exitCode` and never
 * rejects. A rejected `main`, or an `error` event on stdout (a write refused outright: a disk
 * already full, `/dev/full`, a reader that closed its end: EPIPE) or on stderr, makes the run
 * uncertain, exit 2, never 0, 1 or 3,
 * and never Node's crash dump, which names host paths. A stdout error prints `FAILED_TEXT` once
 * on stderr; a stderr error prints nothing. An error that arrives after the verdict was written
 * still sets exit 2: the verdict was not delivered. A write the system only cuts short (`ulimit
 * -f`, a disk that fills part-way) raises no error, so it is not seen here; the exit code is
 * still the true verdict and a cut-off `--json` object does not parse (docs/gate/verify-run.md).
 */
export async function verifyProcess(
  argv: readonly string[],
  proc: VerifyProcess,
  main: typeof verifyMain = verifyMain,
): Promise<void> {
  let failed = false;
  const fail = (say: boolean) => {
    proc.exitCode = EXIT_UNCERTAIN;
    if (failed) return;
    failed = true;
    if (!say) return;
    try {
      proc.stderr.write(FAILED_TEXT);
    } catch {
      // stderr is gone too: the exit code still says uncertain.
    }
  };
  proc.stdout.on("error", () => fail(true));
  proc.stderr.on("error", () => fail(false));
  try {
    const code = await main(argv, { stdout: proc.stdout, stderr: proc.stderr });
    if (!failed) proc.exitCode = code;
  } catch {
    fail(true);
  }
}
