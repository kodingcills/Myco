/**
 * `myco init` prerequisite doctor (track D, #864).
 *
 * Runs before init loads anything else, so a newcomer with the wrong toolchain gets one
 * coded, actionable line per problem instead of a stack trace. The prerequisites are the
 * ones the newcomer path documents (README "Setup", docs/product/setup.md, linux-path.md §1):
 *
 *   - Node 24 or later (`engines` in package.json);
 *   - pnpm 10 on PATH (the repo is a pnpm workspace; `npm install` does not install it);
 *   - the checkout's dependencies installed (`pnpm install --frozen-lockfile`), checked by
 *     bin/myco before tsx starts and by init's step 1;
 *   - on Linux, LibreOffice Calc and Python-UNO, checked by init's step 2 (not fatal there:
 *     `--skip-desktop` configures the gate without them).
 *
 * `git` is documented only for the clone itself; init never runs it, so it is not checked.
 *
 * This module imports nothing. bin/myco runs the same Node check in bash first
 * (MYCO_MIN_NODE_MAJOR), before tsx starts, so a Node too old to load init at all still
 * gets the coded line. `mainInit` runs this doctor once the arguments parse (a usage error
 * still exits 3 having started nothing) and before any of init's four steps.
 *
 * A failed prerequisite stops init before it starts the gate or reads or writes a config
 * (fail closed). Child processes get an environment of PATH alone, as in init.
 */

export const REQUIRED_NODE_MAJOR = 24;
export const REQUIRED_PNPM_MAJOR = 10;

export type PrereqCode =
  | "PREREQ_NODE_TOO_OLD"
  // bin/myco only: no node on PATH at all (this module cannot run then).
  | "PREREQ_NODE_MISSING"
  | "PREREQ_PNPM_MISSING"
  | "PREREQ_PNPM_WRONG_MAJOR"
  | "PREREQ_DEPS_NOT_INSTALLED"
  // Init's step 2 (Linux only): reported there, and not fatal (see the header).
  | "PREREQ_SOFFICE_MISSING"
  | "PREREQ_PYTHON_UNO_MISSING";

export interface PrereqProblem {
  readonly code: PrereqCode;
  /** One line: what is wrong and what to run to fix it. */
  readonly message: string;
}

export interface PrereqSpawnResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly error?: string;
}

export interface PrereqDeps {
  /** `process.versions.node` of the Node running init. */
  readonly nodeVersion: string;
  readonly path: string | undefined;
  readonly spawn: (
    command: string,
    args: readonly string[],
    options: { readonly env: Readonly<Record<string, string>>; readonly timeoutMs: number },
  ) => PrereqSpawnResult;
}

/** The leading integer of a dotted version ("24.4.1", "v24.4.1"), or null. */
export function majorOf(version: string): number | null {
  const m = /^v?(\d+)\.\d+/.exec(version.trim());
  return m ? Number(m[1]) : null;
}

const RERUN = "then re-run `myco init`";

export function checkNode(nodeVersion: string): PrereqProblem | null {
  const major = majorOf(nodeVersion);
  if (major !== null && major >= REQUIRED_NODE_MAJOR) return null;
  return {
    code: "PREREQ_NODE_TOO_OLD",
    message: `Node ${nodeVersion} is older than ${REQUIRED_NODE_MAJOR} (package.json engines). Install Node ${REQUIRED_NODE_MAJOR} or later (for example \`nvm install ${REQUIRED_NODE_MAJOR}\`), run \`pnpm install --frozen-lockfile\` again, ${RERUN}.`,
  };
}

export function checkPnpm(deps: PrereqDeps): PrereqProblem | null {
  const env: Record<string, string> = deps.path === undefined ? {} : { PATH: deps.path };
  const r = deps.spawn("pnpm", ["--version"], { env, timeoutMs: 30_000 });
  const install = `Install pnpm ${REQUIRED_PNPM_MAJOR} (\`npm install -g pnpm@${REQUIRED_PNPM_MAJOR}\`, or \`corepack enable\` and \`corepack prepare pnpm@${REQUIRED_PNPM_MAJOR} --activate\`), run \`pnpm install --frozen-lockfile\`, ${RERUN}.`;
  if (r.error !== undefined || r.status !== 0)
    return {
      code: "PREREQ_PNPM_MISSING",
      message: `pnpm is not on PATH, or \`pnpm --version\` failed (${r.error !== undefined ? "could not start it" : `exit ${String(r.status)}`}). ${install}`,
    };
  const version = r.stdout.trim().split("\n")[0] ?? "";
  const major = majorOf(version);
  if (major === REQUIRED_PNPM_MAJOR) return null;
  return {
    code: "PREREQ_PNPM_WRONG_MAJOR",
    message: `${major === null ? "`pnpm --version` did not print a version" : `pnpm ${version} is not pnpm ${REQUIRED_PNPM_MAJOR}`}; this repo needs pnpm ${REQUIRED_PNPM_MAJOR}. ${install}`,
  };
}

/** Every unmet prerequisite, in the order a newcomer has to fix them. Empty when all are met. */
export function checkPrerequisites(deps: PrereqDeps): PrereqProblem[] {
  const problems: PrereqProblem[] = [];
  const node = checkNode(deps.nodeVersion);
  if (node !== null) problems.push(node);
  const pnpm = checkPnpm(deps);
  if (pnpm !== null) problems.push(pnpm);
  return problems;
}

/** The report init prints on stderr when a prerequisite is unmet. */
export function renderPrereqProblems(problems: readonly PrereqProblem[]): string {
  return [
    "myco init: prerequisites not met; nothing was started or written.",
    ...problems.map((p) => `  ${p.code}: ${p.message}`),
    "",
  ].join("\n");
}
