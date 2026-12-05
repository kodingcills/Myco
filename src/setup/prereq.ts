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
 * (fail closed).
 *
 * The pnpm probe asks about the machine's pnpm, never the user's project (#878 B1). pnpm 10
 * reads the nearest package.json's `packageManager` before it answers `--version`: a project
 * pinning yarn makes it exit 1, and one pinning another pnpm version makes it download that
 * version first (network, a write to pnpm's data directory, a possible hang). So the probe
 * runs from the Myco checkout (`cwd`, which pins no package manager), and its environment is
 * PATH plus the three pnpm settings that turn that behaviour off (PNPM_PROBE_SETTINGS; no
 * secret, and nothing from the caller's environment but PATH).
 */

export const REQUIRED_NODE_MAJOR = 24;
export const REQUIRED_PNPM_MAJOR = 10;
/** How long `pnpm --version` may take before it is reported as PREREQ_PNPM_FAILED. */
export const PNPM_TIMEOUT_MS = 30_000;

/**
 * pnpm settings (as npm_config_* variables, which pnpm 10 reads) that stop `pnpm --version`
 * from acting on a `packageManager` field: no switch to (and download of) a pinned pnpm, and
 * no refusal when another manager or pnpm version is pinned. pnpm ignores them on the command
 * line for `--version`, so they go in the environment.
 */
export const PNPM_PROBE_SETTINGS: Readonly<Record<string, string>> = {
  npm_config_manage_package_manager_versions: "false",
  npm_config_package_manager_strict: "false",
  npm_config_package_manager_strict_version: "false",
};

export type PrereqCode =
  | "PREREQ_NODE_TOO_OLD"
  // bin/myco only: no node on PATH at all (this module cannot run then).
  | "PREREQ_NODE_MISSING"
  | "PREREQ_PNPM_MISSING"
  | "PREREQ_PNPM_FAILED"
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
  /** Where the pnpm probe runs: the Myco checkout, never the user's project. */
  readonly cwd: string;
  /** Bound on `pnpm --version`; default PNPM_TIMEOUT_MS. */
  readonly pnpmTimeoutMs?: number;
  readonly spawn: (
    command: string,
    args: readonly string[],
    options: {
      readonly env: Readonly<Record<string, string>>;
      readonly cwd: string;
      readonly timeoutMs: number;
    },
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
  const env: Record<string, string> = {
    ...(deps.path === undefined ? {} : { PATH: deps.path }),
    ...PNPM_PROBE_SETTINGS,
  };
  const timeoutMs = deps.pnpmTimeoutMs ?? PNPM_TIMEOUT_MS;
  const r = deps.spawn("pnpm", ["--version"], { env, cwd: deps.cwd, timeoutMs });
  const install = `Install pnpm ${REQUIRED_PNPM_MAJOR} (\`npm install -g pnpm@${REQUIRED_PNPM_MAJOR}\`, or \`corepack enable\` and \`corepack prepare pnpm@${REQUIRED_PNPM_MAJOR} --activate\`), run \`pnpm install --frozen-lockfile\`, ${RERUN}.`;
  if (r.error?.includes("ENOENT"))
    return {
      code: "PREREQ_PNPM_MISSING",
      message: `pnpm is not on PATH. ${install}`,
    };
  if (r.error !== undefined || r.status !== 0) {
    const how = r.error?.includes("ETIMEDOUT")
      ? `did not finish within ${String(Math.round(timeoutMs / 1000))} s`
      : r.error !== undefined
        ? "could not be run"
        : r.status === null
          ? "was stopped by a signal"
          : `exited ${String(r.status)}`;
    return {
      code: "PREREQ_PNPM_FAILED",
      message: `pnpm is on PATH, but \`pnpm --version\` ${how}. Run \`pnpm --version\` in ${deps.cwd} to see why; if this pnpm is broken, reinstall pnpm ${REQUIRED_PNPM_MAJOR} (\`npm install -g pnpm@${REQUIRED_PNPM_MAJOR}\`), ${RERUN}.`,
    };
  }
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
    "myco init: prerequisites not met; the gate was not started and no config was read or written.",
    ...problems.map((p) => `  ${p.code}: ${p.message}`),
    "",
  ].join("\n");
}
