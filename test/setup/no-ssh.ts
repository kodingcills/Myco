import childProcess from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { afterAll } from "vitest";

/**
 * Tests never reach the C1 guest (CLAUDE.md §7: no VM, fakes only; #1224 slice 5b-2).
 *
 * The real C1 transport is a child process: `ssh` carries the Cua MCP channel and the
 * myco-agent tunnel, and `<vm>/scripts/vssh` runs one guest command per call.
 * test/setup/no-network.ts patches sockets in the test process only, so a test that built
 * the real guest connection would get past it. This setup refuses those children instead.
 *
 * In every test process, starting a child whose program is `ssh` or `vssh` (any directory,
 * any letter case, with or without `.exe`) through `child_process` `spawn`, `spawnSync`,
 * `execFile`, `execFileSync`, `exec` or `execSync` throws `ERR_MYCO_NO_SSH`, and the test file
 * that tried fails, even when its code catches the error. So does a shell (`sh`, `bash`,
 * `zsh`, `dash`, `cmd`, `powershell`, `pwsh`) started with `-c`/`/c`/`-Command` whose script
 * starts with `ssh` or `vssh`. A program merely named like one (`fake-ssh`, `ssh-keygen`) is
 * not refused.
 *
 * One exception: a stub a test wrote itself. When the program resolves (by its path, or
 * through the `PATH` the child gets) to a regular file inside the OS temp directory, which is
 * the test file's own sandbox (test/setup/tmp-cleanup.ts), it is a fake, not the guest
 * transport, and it runs (test/pilot/hcu-ssh-env.test.ts puts a recording `ssh` on `PATH`).
 * A program that resolves anywhere else, or does not resolve at all, is refused.
 *
 * `util.promisify(execFile)` and `util.promisify(exec)` are refused the same way, and still
 * resolve to `{ stdout, stderr }` (the wrappers carry a guarded `util.promisify.custom`).
 *
 * Not covered: a program a test starts that then runs `ssh` itself (a script file, `env ssh`,
 * a shell script that is not its first word), `fork`, worker threads, and vitest
 * `globalSetup` files (they run before this setup).
 * Also not covered (#1286 round 1, note 3), since only the first word of a shell's script is
 * read and only a separate `-c`-style flag is: a script whose first word is `exec`
 * (`sh -c "exec ssh"`), an assignment (`X=1 ssh`) or another command (`true && ssh`,
 * `true; ssh`), combined flags (`sh -ec "ssh"`), and `env ssh`.
 */

const NO_SSH = "ERR_MYCO_NO_SSH";
const STATE = Symbol.for("myco.test.no-ssh");
const BLOCKED = new Set(["ssh", "vssh", "ssh.exe", "vssh.exe"]);
const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);
const SCRIPT_FLAGS = new Set(["-c", "/c", "-command", "-lc"]);

interface GuardState {
  attempts: string[];
}

function state(): GuardState {
  const g = globalThis as { [STATE]?: GuardState };
  g[STATE] ??= { attempts: [] };
  return g[STATE];
}

/** The program a command word names: its last path segment, unquoted, lower case. */
function programOf(word: string): string {
  const unquoted = word.trim().replace(/^["']+|["']+$/g, "");
  return (unquoted.split(/[\\/]/).pop() ?? "").toLowerCase();
}

function firstWord(text: string): string {
  const trimmed = text.trimStart();
  const quoted = /^(["'])(.*?)\1/.exec(trimmed);
  if (quoted) return quoted[2] ?? "";
  return trimmed.split(/\s+/)[0] ?? "";
}

/**
 * What a child started as `command args` would run, when that is `ssh` or `vssh` (`ssh`,
 * `vssh.exe`, `bash -c vssh`), or undefined. `what` names it; `word` is the command word that
 * would be looked up (the program, or the first word of the shell's script).
 */
export function sshChild(
  command: unknown,
  args: unknown = [],
): { what: string; word: string } | undefined {
  const text = command instanceof URL ? command.pathname : command;
  if (typeof text !== "string") return undefined;
  const word = firstWord(text);
  const program = programOf(word);
  if (BLOCKED.has(program)) return { what: program, word };
  if (!SHELLS.has(program) || !Array.isArray(args)) return undefined;
  for (let i = 0; i < args.length - 1; i += 1) {
    const flag = args[i];
    const script = args[i + 1];
    if (typeof flag !== "string" || !SCRIPT_FLAGS.has(flag.toLowerCase())) continue;
    if (typeof script !== "string") continue;
    const innerWord = firstWord(script);
    const inner = programOf(innerWord);
    if (BLOCKED.has(inner)) return { what: `${program} ${flag} ${inner}`, word: innerWord };
  }
  return undefined;
}

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** Where command word `word` would run from with `pathEnv` as `PATH`, or undefined. */
export function resolveProgram(word: string, pathEnv: string | undefined): string | undefined {
  const unquoted = word.trim().replace(/^["']+|["']+$/g, "");
  if (unquoted === "") return undefined;
  if (/[\\/]/.test(unquoted)) {
    const abs = resolve(unquoted);
    return isFile(abs) ? abs : undefined;
  }
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, unquoted);
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Whether `word` resolves to a stub inside the OS temp directory (the test file's sandbox):
 * a fake a test wrote, never the real guest transport.
 */
export function isSandboxedStub(word: string, pathEnv: string | undefined): boolean {
  const found = resolveProgram(word, pathEnv);
  if (found === undefined) return false;
  try {
    const real = realpathSync.native(found);
    const tmp = realpathSync.native(tmpdir());
    return isAbsolute(real) && real.startsWith(`${tmp}${sep}`);
  } catch {
    return false;
  }
}

/** The `PATH` a child started with `options` would get. */
function childPath(options: unknown): string | undefined {
  const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
  return (env ?? process.env).PATH;
}

function refusal(what: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(
    `no ssh or vssh in tests (CLAUDE.md §7, test/setup/no-ssh.ts): ${what}`,
  );
  err.code = NO_SSH;
  return err;
}

type AnyFn = (...args: unknown[]) => unknown;

/** Refuse (and record) `args` as `name` would start them, when they start ssh or vssh. */
function checkFileCall(name: string, args: unknown[]): void {
  const argv = Array.isArray(args[1]) ? args[1] : [];
  const options = Array.isArray(args[1]) ? args[2] : args[1];
  const child = sshChild(args[0], argv);
  if (child !== undefined && !isSandboxedStub(child.word, childPath(options))) {
    const what = `${name}(${child.what})`;
    state().attempts.push(what);
    throw refusal(what);
  }
}

function checkLineCall(name: string, args: unknown[]): void {
  const child = sshChild(args[0]);
  if (child !== undefined && !isSandboxedStub(child.word, childPath(args[1]))) {
    const what = `${name}(${child.what})`;
    state().attempts.push(what);
    throw refusal(what);
  }
}

/**
 * `util.promisify(execFile)` and `util.promisify(exec)` resolve to `{ stdout, stderr }` only
 * through the original's `util.promisify.custom` (#1286 round 1, note 1). The wrapper carries
 * it, guarded: Node's own custom function calls the unwrapped original, so copying it bare
 * would let `promisify(execFile)("ssh")` past this guard.
 */
function carryPromisifyCustom(
  wrapper: AnyFn,
  original: AnyFn,
  name: string,
  check: (name: string, args: unknown[]) => void,
): void {
  const custom = (original as unknown as Record<symbol, unknown>)[promisify.custom];
  if (typeof custom !== "function") return;
  const label = `promisify(${name})`;
  const guarded = function (this: unknown, ...args: unknown[]) {
    check(label, args);
    return (custom as AnyFn).apply(this, args);
  };
  Object.defineProperty(wrapper, promisify.custom, {
    value: guarded,
    enumerable: false,
    writable: false,
    configurable: true,
  });
}

function install(): void {
  const cp = childProcess as unknown as Record<string, AnyFn>;
  // spawn / spawnSync / execFile / execFileSync: (file, args?, ...).
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
    const original = cp[name];
    if (typeof original !== "function") continue;
    const wrapper = function (this: unknown, ...args: unknown[]) {
      checkFileCall(name, args);
      return original.apply(this, args);
    };
    carryPromisifyCustom(wrapper, original, name, checkFileCall);
    cp[name] = wrapper;
  }
  // exec / execSync: (command line, options?, ...), run by a shell.
  for (const name of ["exec", "execSync"]) {
    const original = cp[name];
    if (typeof original !== "function") continue;
    const wrapper = function (this: unknown, ...args: unknown[]) {
      checkLineCall(name, args);
      return original.apply(this, args);
    };
    carryPromisifyCustom(wrapper, original, name, checkLineCall);
    cp[name] = wrapper;
  }
  syncBuiltinESMExports();
}

const INSTALLED = Symbol.for("myco.test.no-ssh.installed");
const g = globalThis as { [INSTALLED]?: true };
if (g[INSTALLED] !== true) {
  install();
  g[INSTALLED] = true;
}
// One file at a time runs in a worker: start this file with an empty record.
state().attempts = [];

afterAll(() => {
  const attempts = state().attempts;
  state().attempts = [];
  if (attempts.length > 0)
    throw refusal(
      `${attempts.length} ssh/vssh child process(es) in this file: ${[...new Set(attempts)].join(", ")}`,
    );
});
