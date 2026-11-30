/**
 * `myco init` prerequisite doctor (#864): every unmet prerequisite the newcomer path
 * documents gets a coded, actionable line, never a stack trace, and stops init before the
 * gate starts or a config is touched. Most cases use fakes: a fake spawner for
 * `pnpm --version`, an injected Node version, and a fake `node` on PATH for bin/myco.
 * "the pnpm probe, for real" runs the machine's own pnpm 10 (offline: `--version` only) inside
 * a project that pins another package manager, plus fake `pnpm` scripts for cwd and timeout.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  EXIT_INCOMPLETE,
  EXIT_OK,
  EXIT_USAGE,
  type InitDeps,
  mainInit,
} from "../../src/setup/init.ts";
import { nodeSetupFs, nodeSpawner } from "../../src/setup/node-io.ts";
import {
  checkNode,
  checkPnpm,
  checkPrerequisites,
  majorOf,
  PNPM_PROBE_SETTINGS,
  PNPM_TIMEOUT_MS,
  type PrereqDeps,
  type PrereqSpawnResult,
  REQUIRED_NODE_MAJOR,
  REQUIRED_PNPM_MAJOR,
  renderPrereqProblems,
} from "../../src/setup/prereq.ts";

const REPO = resolve(import.meta.dirname, "..", "..");
const TSX = join(REPO, "node_modules", ".bin", "tsx");
const STACK = /^\s+at .+[:(]/m;
const CHECKOUT = "/opt/myco";

const PNPM_OK: PrereqSpawnResult = { status: 0, stdout: "10.34.9\n" };
const PNPM_ENOENT: PrereqSpawnResult = { status: null, stdout: "", error: "spawnSync pnpm ENOENT" };

/** The pnpm probe's whole environment: PATH and the three fixed pnpm settings, nothing else. */
const PROBE_ENV = {
  PATH: "/usr/bin:/bin",
  npm_config_manage_package_manager_versions: "false",
  npm_config_package_manager_strict: "false",
  npm_config_package_manager_strict_version: "false",
};

interface Call {
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd?: string | undefined;
  timeoutMs?: number;
}

function prereqDeps(
  nodeVersion: string,
  pnpm: PrereqSpawnResult,
  calls: Call[] = [],
  path: string | null = "/usr/bin:/bin",
): PrereqDeps {
  return {
    nodeVersion,
    path: path ?? undefined,
    cwd: CHECKOUT,
    spawn: (command, args, options) => {
      calls.push({
        command,
        args,
        env: options.env,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
      });
      return pnpm;
    },
  };
}

/** Every stderr line naming a PREREQ_* code: one per problem, never repeated. */
function codedLines(text: string): string[] {
  return text.split("\n").filter((l) => /PREREQ_[A-Z_]+/.test(l));
}

describe("the checks", () => {
  it("reads a major version, with or without a leading v", () => {
    expect(majorOf("24.4.1")).toBe(24);
    expect(majorOf("v22.11.0")).toBe(22);
    expect(majorOf(" 10.34.9\n")).toBe(10);
    expect(majorOf("")).toBeNull();
    expect(majorOf("pnpm")).toBeNull();
    expect(majorOf("24")).toBeNull();
  });

  it("Node: 24 and later pass; older, or an unreadable version, is PREREQ_NODE_TOO_OLD", () => {
    expect(REQUIRED_NODE_MAJOR).toBe(24);
    for (const ok of ["24.0.0", "24.4.1", "25.2.0", "v26.0.0"])
      expect(checkNode(ok), ok).toBeNull();
    for (const old of ["23.11.1", "22.11.0", "18.20.4", "v20.0.0", "", "unknown"]) {
      const p = checkNode(old);
      expect(p?.code, old).toBe("PREREQ_NODE_TOO_OLD");
      expect(p?.message).toContain(`Node ${old} is older than 24`);
      expect(p?.message).toContain("nvm install 24");
      expect(p?.message).toContain("re-run `myco init`");
    }
  });

  it("pnpm 10 passes; asked from the checkout, with PATH and the fixed pnpm settings only", () => {
    expect(REQUIRED_PNPM_MAJOR).toBe(10);
    expect(PNPM_TIMEOUT_MS).toBe(30_000);
    const calls: Call[] = [];
    expect(checkPnpm(prereqDeps("24.4.1", PNPM_OK, calls))).toBeNull();
    expect(checkPnpm(prereqDeps("24.4.1", { status: 0, stdout: "10.0.0" }))).toBeNull();
    expect(calls).toEqual([
      {
        command: "pnpm",
        args: ["--version"],
        env: PROBE_ENV,
        cwd: CHECKOUT,
        timeoutMs: 30_000,
      },
    ]);
    const noPath: Call[] = [];
    checkPnpm(prereqDeps("24.4.1", PNPM_OK, noPath, null));
    expect(noPath[0]?.env).toEqual(PNPM_PROBE_SETTINGS);
    expect(Object.keys(noPath[0]?.env ?? {})).not.toContain("PATH");
    const bounded: Call[] = [];
    checkPnpm({ ...prereqDeps("24.4.1", PNPM_OK, bounded), pnpmTimeoutMs: 1_234 });
    expect(bounded[0]?.timeoutMs).toBe(1_234);
  });

  it("pnpm not on PATH is PREREQ_PNPM_MISSING", () => {
    const enoent = checkPnpm(prereqDeps("24.4.1", PNPM_ENOENT));
    expect(enoent?.code).toBe("PREREQ_PNPM_MISSING");
    expect(enoent?.message).toContain("pnpm is not on PATH");
    expect(enoent?.message).toContain("npm install -g pnpm@10");
    expect(enoent?.message).toContain("pnpm install --frozen-lockfile");
  });

  it("a pnpm that exits non-zero, is stopped or times out is PREREQ_PNPM_FAILED, not MISSING (N2)", () => {
    const cases: [PrereqSpawnResult, string][] = [
      [{ status: 1, stdout: "10.34.9\n" }, "`pnpm --version` exited 1"],
      [{ status: null, stdout: "" }, "`pnpm --version` was stopped by a signal"],
      [
        { status: null, stdout: "", error: "spawnSync pnpm ETIMEDOUT" },
        "`pnpm --version` did not finish within 30 s",
      ],
      [
        { status: null, stdout: "", error: "spawnSync pnpm EACCES" },
        "`pnpm --version` could not be run",
      ],
    ];
    for (const [result, how] of cases) {
      const p = checkPnpm(prereqDeps("24.4.1", result));
      expect(p?.code, how).toBe("PREREQ_PNPM_FAILED");
      expect(p?.message).toContain(`pnpm is on PATH, but ${how}.`);
      expect(p?.message).toContain(`Run \`pnpm --version\` in ${CHECKOUT} to see why`);
      expect(p?.message).not.toContain("not on PATH");
    }
  });

  it("another pnpm major, or no version at all, is PREREQ_PNPM_WRONG_MAJOR", () => {
    for (const v of ["9.15.4", "11.0.0", "8.6.0"]) {
      const p = checkPnpm(prereqDeps("24.4.1", { status: 0, stdout: `${v}\n` }));
      expect(p?.code, v).toBe("PREREQ_PNPM_WRONG_MAJOR");
      expect(p?.message).toContain(`pnpm ${v} is not pnpm 10`);
      expect(p?.message).toContain("corepack prepare pnpm@10 --activate");
    }
    const blank = checkPnpm(prereqDeps("24.4.1", { status: 0, stdout: "\n" }));
    expect(blank?.code).toBe("PREREQ_PNPM_WRONG_MAJOR");
    expect(blank?.message).toContain("did not print a version");
  });

  it("reports every unmet prerequisite, Node first", () => {
    expect(checkPrerequisites(prereqDeps("24.4.1", PNPM_OK))).toEqual([]);
    expect(checkPrerequisites(prereqDeps("22.11.0", PNPM_ENOENT)).map((p) => p.code)).toEqual([
      "PREREQ_NODE_TOO_OLD",
      "PREREQ_PNPM_MISSING",
    ]);
  });

  it("the report is the header plus exactly one line per problem (B3)", () => {
    const problems = checkPrerequisites(prereqDeps("22.11.0", PNPM_ENOENT));
    const lines = renderPrereqProblems(problems).split("\n");
    expect(lines).toEqual([
      "myco init: prerequisites not met; the gate was not started and no config was read or written.",
      `  PREREQ_NODE_TOO_OLD: ${problems[0]?.message}`,
      `  PREREQ_PNPM_MISSING: ${problems[1]?.message}`,
      "",
    ]);
  });
});

// ---------------------------------------------------------------------------
// The real spawner and the real pnpm: the probe answers for the machine, never the project
// (#878 B1), and its timeout bounds it.

describe("the pnpm probe, for real", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "myco-prereq-real-")));
  });

  /** A directory whose package.json pins another package manager. */
  function pinned(name: string, packageManager: string): string {
    const p = join(dir, name);
    mkdirSync(p);
    writeFileSync(join(p, "package.json"), JSON.stringify({ name, packageManager }));
    return p;
  }

  function fakePnpm(script: string): string {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "pnpm"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, "pnpm"), 0o755);
    return `${bin}:/usr/bin:/bin`;
  }

  it("the machine's pnpm 10 passes even inside a project that pins yarn or npm", () => {
    // Without PNPM_PROBE_SETTINGS, pnpm 10 here prints "This project is configured to use
    // yarn" and exits 1, which was reported as a false PREREQ_PNPM_MISSING.
    const plain = spawnSync("pnpm", ["--version"], {
      cwd: pinned("plain", "yarn@4.5.0"),
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
      timeout: 30_000,
    });
    expect(plain.status, "precondition: pnpm 10 refuses a yarn project").toBe(1);
    for (const [name, pm] of [
      ["yarn-project", "yarn@4.5.0"],
      ["npm-project", "npm@10.9.0"],
    ] as const) {
      const project = pinned(name, pm);
      const before = readFileSync(join(project, "package.json"), "utf8");
      const problem = checkPnpm({
        nodeVersion: process.versions.node,
        path: process.env.PATH,
        cwd: project,
        spawn: nodeSpawner,
      });
      expect(problem, name).toBeNull();
      expect(readdirSync(project)).toEqual(["package.json"]);
      expect(readFileSync(join(project, "package.json"), "utf8")).toBe(before);
    }
  }, 60_000);

  it("the real spawner runs the probe in the given directory, not the current one", () => {
    const checkout = join(dir, "checkout");
    mkdirSync(checkout);
    const path = fakePnpm(
      `case "$(pwd -P)" in '${checkout}') echo 10.1.0 ;; *) echo "ran in $(pwd -P)"; exit 9 ;; esac`,
    );
    const deps = { nodeVersion: "24.4.1", path, spawn: nodeSpawner };
    expect(checkPnpm({ ...deps, cwd: checkout })).toBeNull();
    expect(checkPnpm({ ...deps, cwd: dir })?.code).toBe("PREREQ_PNPM_FAILED");
  });

  it("a pnpm that hangs is stopped at the timeout: PREREQ_PNPM_FAILED, promptly (N1)", () => {
    // 8 s is far past the 1 s bound but short enough that a probe ignoring the bound fails
    // this test in seconds (sleep exits 0 with no version: WRONG_MAJOR), not at 30 s.
    const path = fakePnpm("exec sleep 8");
    const started = Date.now();
    const problem = checkPnpm({
      nodeVersion: "24.4.1",
      path,
      cwd: dir,
      pnpmTimeoutMs: 1_000,
      spawn: nodeSpawner,
    });
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(problem?.code).toBe("PREREQ_PNPM_FAILED");
    expect(problem?.message).toContain("`pnpm --version` did not finish within 1 s");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Through mainInit: the doctor runs before any step, and a failure stops everything.

interface Sandbox {
  home: string;
  project: string;
  calls: Call[];
  out: string[];
  err: string[];
}

let sb: Sandbox;

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "myco-prereq-test-")));
  sb = { home: join(base, "home"), project: join(base, "project"), calls: [], out: [], err: [] };
  mkdirSync(sb.home);
  mkdirSync(sb.project);
});

const GATE_OK = [
  { jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "myco-gate" } } },
  { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "myco_gate_check" }] } },
  {
    jsonrpc: "2.0",
    id: 3,
    result: {
      isError: true,
      structuredContent: {
        verdict: "uncertain",
        accepted: false,
        reasonCodes: ["ASSIGNMENT_MISMATCH"],
      },
    },
  },
]
  .map((r) => JSON.stringify(r))
  .join("\n");

function deps(
  nodeVersion: string,
  pnpm: PrereqSpawnResult,
  desktop: { soffice?: boolean; uno?: boolean } = {},
): InitDeps {
  return {
    fs: nodeSetupFs,
    spawn: (command, args, options) => {
      sb.calls.push({ command, args, env: options.env, cwd: options.cwd });
      if (command === "pnpm") return { ...pnpm, stderr: "" };
      if (command === "soffice")
        return desktop.soffice === false
          ? { status: null, stdout: "", stderr: "", error: "spawnSync soffice ENOENT" }
          : { status: 0, stdout: "LibreOffice 24.2.7.2\n", stderr: "" };
      if (command === "python3")
        return { status: desktop.uno === false ? 1 : 0, stdout: "", stderr: "" };
      if (command === TSX) return { status: 0, stdout: GATE_OK, stderr: "" };
      throw new Error(`unexpected spawn: ${command}`);
    },
    env: { HOME: sb.home, PATH: "/usr/bin:/bin" },
    platform: "linux",
    now: () => new Date("2026-11-29T12:00:00.000Z"),
    cwd: sb.project,
    mycoRoot: REPO,
    stdout: (t) => sb.out.push(t),
    stderr: (t) => sb.err.push(t),
    nodeVersion,
  };
}

const stdout = () => sb.out.join("");
const stderr = () => sb.err.join("");

/** Stopped by the doctor: the header, then exactly one line per expected code, in order. */
function expectStoppedBeforeAnyStep(codes: readonly string[]): void {
  expect(sb.calls.map((c) => c.command)).toEqual(["pnpm"]); // the gate never started
  expect(sb.calls[0]?.cwd).toBe(REPO); // asked from the checkout, not the project (B1)
  expect(stdout()).toBe(""); // not even step 1's header
  const lines = stderr().split("\n");
  expect(lines[0]).toBe(
    "myco init: prerequisites not met; the gate was not started and no config was read or written.",
  );
  expect(codedLines(stderr()).map((l) => /^ {2}(PREREQ_[A-Z_]+): /.exec(l)?.[1])).toEqual(codes);
  expect(lines).toHaveLength(codes.length + 2); // header, one line per code, trailing newline
  expect(stderr()).not.toMatch(STACK);
  expect(readdirSync(sb.project)).toEqual([]);
  expect(readdirSync(sb.home)).toEqual([]);
}

describe("mainInit runs the doctor first", () => {
  it("Node older than 24: PREREQ_NODE_TOO_OLD, exit 1, nothing started or written", () => {
    expect(mainInit([], deps("22.11.0", PNPM_OK))).toBe(EXIT_INCOMPLETE);
    expect(stderr()).toContain("  PREREQ_NODE_TOO_OLD: Node 22.11.0 is older than 24");
    expectStoppedBeforeAnyStep(["PREREQ_NODE_TOO_OLD"]);
  });

  it("pnpm missing: PREREQ_PNPM_MISSING, exit 1, nothing started or written", () => {
    expect(mainInit([], deps("24.4.1", PNPM_ENOENT))).toBe(EXIT_INCOMPLETE);
    expect(stderr()).toContain("  PREREQ_PNPM_MISSING: pnpm is not on PATH");
    expectStoppedBeforeAnyStep(["PREREQ_PNPM_MISSING"]);
  });

  it("pnpm failing: PREREQ_PNPM_FAILED, exit 1, nothing started or written", () => {
    expect(mainInit([], deps("24.4.1", { status: 1, stdout: "" }))).toBe(EXIT_INCOMPLETE);
    expect(stderr()).toContain(
      "  PREREQ_PNPM_FAILED: pnpm is on PATH, but `pnpm --version` exited 1",
    );
    expectStoppedBeforeAnyStep(["PREREQ_PNPM_FAILED"]);
  });

  it("pnpm of the wrong major: PREREQ_PNPM_WRONG_MAJOR, exit 1, nothing started or written", () => {
    expect(mainInit([], deps("24.4.1", { status: 0, stdout: "9.15.4\n" }))).toBe(EXIT_INCOMPLETE);
    expect(stderr()).toContain("  PREREQ_PNPM_WRONG_MAJOR: pnpm 9.15.4 is not pnpm 10");
    expectStoppedBeforeAnyStep(["PREREQ_PNPM_WRONG_MAJOR"]);
  });

  it("Node and pnpm both wrong: two coded lines, each exactly once (B3)", () => {
    expect(mainInit([], deps("22.11.0", PNPM_ENOENT))).toBe(EXIT_INCOMPLETE);
    expectStoppedBeforeAnyStep(["PREREQ_NODE_TOO_OLD", "PREREQ_PNPM_MISSING"]);
  });

  it("a dry run and --global are stopped the same way", () => {
    expect(mainInit(["--dry-run"], deps("23.0.0", PNPM_OK))).toBe(EXIT_INCOMPLETE);
    expect(mainInit(["--global", "--yes"], deps("23.0.0", PNPM_OK))).toBe(EXIT_INCOMPLETE);
    expect(sb.calls.map((c) => c.command)).toEqual(["pnpm", "pnpm"]);
    expect(readdirSync(sb.home)).toEqual([]);
  });

  it("met prerequisites: init runs its four steps and writes the configs", () => {
    expect(mainInit([], deps("24.0.0", PNPM_OK))).toBe(EXIT_OK);
    expect(sb.calls.map((c) => c.command)).toEqual(["pnpm", "soffice", "python3", TSX]);
    expect(stderr()).toBe("");
    expect(stdout()).toContain("[1/4] gate launcher");
    expect(readdirSync(sb.project).sort()).toEqual([".codex", ".mcp.json"]);
  });

  it("--help and usage errors start nothing, not even the doctor", () => {
    expect(mainInit(["--help"], deps("18.0.0", PNPM_ENOENT))).toBe(EXIT_OK);
    expect(mainInit(["--bogus"], deps("18.0.0", PNPM_ENOENT))).toBe(EXIT_USAGE);
    expect(sb.calls).toEqual([]);
  });

  it("the checkout not installed: PREREQ_DEPS_NOT_INSTALLED at step 1", () => {
    const d = { ...deps("24.4.1", PNPM_OK), mycoRoot: join(sb.project, "no-such-checkout") };
    expect(mainInit([], d)).toBe(EXIT_INCOMPLETE);
    expect(stdout()).toContain("  MISSING  PREREQ_DEPS_NOT_INSTALLED: ");
    expect(codedLines(`${stdout()}${stderr()}`)).toHaveLength(1);
    expect(stdout()).toContain("run `pnpm install --frozen-lockfile`");
    expect(stdout()).not.toMatch(STACK);
    expect(readdirSync(sb.project)).toEqual([]);
  });

  it("Calc or Python-UNO missing on Linux: coded at step 2, with the install line", () => {
    expect(mainInit([], deps("24.4.1", PNPM_OK, { soffice: false, uno: false }))).toBe(
      EXIT_INCOMPLETE,
    );
    expect(stdout()).toContain("MISSING  soffice (soffice): NOT FOUND (PREREQ_SOFFICE_MISSING): ");
    expect(stdout()).toContain(
      "MISSING  python-uno (python3 -c 'import uno'): NOT FOUND (PREREQ_PYTHON_UNO_MISSING): ",
    );
    const coded = codedLines(`${stdout()}${stderr()}`);
    expect(coded).toHaveLength(2);
    expect(coded.filter((l) => l.includes("PREREQ_SOFFICE_MISSING"))).toHaveLength(1);
    expect(coded.filter((l) => l.includes("PREREQ_PYTHON_UNO_MISSING"))).toHaveLength(1);
    expect(stdout()).toContain(
      "sudo apt-get install -y --no-install-recommends libreoffice-calc python3-uno",
    );
    expect(stdout()).not.toMatch(STACK);
  });
});

// ---------------------------------------------------------------------------
// bin/myco: a Node too old to start tsx is caught in bash, with a fake `node` on PATH.

describe("bin/myco init checks Node before tsx starts", () => {
  const BIN = join(REPO, "bin", "myco");

  /** A PATH holding only `dirname` (bin/myco's one external tool) and, optionally, a fake node. */
  function fakePath(nodeVersion: string | null): string {
    const dir = mkdtempSync(join(tmpdir(), "myco-prereq-bin-"));
    const real = spawnSync("/bin/sh", ["-c", "command -v dirname"], { encoding: "utf8" });
    symlinkSync(real.stdout.trim(), join(dir, "dirname"));
    if (nodeVersion !== null) {
      // `node -e ...` (the version probe) prints the version; anything else (tsx) says so.
      writeFileSync(
        join(dir, "node"),
        `#!/bin/sh\nif [ "$1" = "-e" ]; then printf '%s' '${nodeVersion}'; else echo FAKE_NODE_RAN_TSX; fi\n`,
      );
      chmodSync(join(dir, "node"), 0o755);
    }
    return dir;
  }

  function cli(path: string, extraPath = "") {
    const r = spawnSync("/bin/bash", [BIN, "init", "--skip-desktop"], {
      cwd: sb.project,
      encoding: "utf8",
      env: { PATH: `${path}${extraPath}`, HOME: sb.home },
      timeout: 30_000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  it("Node 22: PREREQ_NODE_TOO_OLD, exit 1, tsx never runs", () => {
    const r = cli(fakePath("22.11.0"), ":/usr/bin:/bin");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("myco init: PREREQ_NODE_TOO_OLD: Node 22.11.0 is older than 24");
    expect(r.stderr.split("\n")).toHaveLength(2); // one line, then the newline (B3)
    expect(r.stderr).toContain("nvm install 24");
    expect(r.stderr).not.toMatch(STACK);
    expect(r.stdout).not.toContain("FAKE_NODE_RAN_TSX");
    expect(readdirSync(sb.project)).toEqual([]);
  });

  it("Node 23 is too old; Node 24 goes on to tsx", () => {
    const old = cli(fakePath("23.11.1"), ":/usr/bin:/bin");
    expect(old.status).toBe(1);
    expect(old.stderr).toContain("PREREQ_NODE_TOO_OLD: Node 23.11.1");
    const ok = cli(fakePath("24.0.0"), ":/usr/bin:/bin");
    expect(ok.stderr).not.toContain("PREREQ_");
    expect(ok.stdout).toContain("FAKE_NODE_RAN_TSX");
  });

  it("an unreadable Node version is refused, not let through", () => {
    const r = cli(fakePath("garbage"), ":/usr/bin:/bin");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("PREREQ_NODE_TOO_OLD: Node garbage is older than 24");
    expect(r.stdout).not.toContain("FAKE_NODE_RAN_TSX");
  });

  it("no node on PATH: PREREQ_NODE_MISSING, exit 1", () => {
    const r = cli(fakePath(null));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("myco init: PREREQ_NODE_MISSING: node is not on PATH");
    expect(r.stderr.split("\n")).toHaveLength(2);
    expect(r.stderr).not.toMatch(STACK);
  });

  it("a checkout without node_modules: PREREQ_DEPS_NOT_INSTALLED, exit 1, tsx never runs (B3)", () => {
    // A copy of bin/myco in a checkout that was never installed (no node_modules/.bin/tsx).
    const checkout = realpathSync(mkdtempSync(join(tmpdir(), "myco-prereq-checkout-")));
    mkdirSync(join(checkout, "bin"));
    writeFileSync(join(checkout, "bin", "myco"), readFileSync(BIN));
    chmodSync(join(checkout, "bin", "myco"), 0o755);
    const r = spawnSync("/bin/bash", [join(checkout, "bin", "myco"), "init", "--skip-desktop"], {
      cwd: sb.project,
      encoding: "utf8",
      env: { PATH: `${fakePath("24.0.0")}:/usr/bin:/bin`, HOME: sb.home },
      timeout: 30_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(
      `myco init: PREREQ_DEPS_NOT_INSTALLED: ${checkout}/node_modules/.bin/tsx is missing; run 'pnpm install --frozen-lockfile' in ${checkout} first\n`,
    );
    expect(r.stdout).not.toContain("FAKE_NODE_RAN_TSX");
    expect(readdirSync(sb.project)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Drift: the doctor's versions are the documented ones.

describe("the doctor's versions are the documented ones", () => {
  it("package.json engines, bin/myco, README and setup.md agree with prereq.ts", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as {
      engines: { node: string };
    };
    expect(pkg.engines.node).toBe(`>=${REQUIRED_NODE_MAJOR}`);
    expect(readFileSync(join(REPO, "bin", "myco"), "utf8")).toContain(
      `MYCO_MIN_NODE_MAJOR=${REQUIRED_NODE_MAJOR}\n`,
    );
    expect(readFileSync(join(REPO, "README.md"), "utf8")).toContain(
      `Needs Node ≥ ${REQUIRED_NODE_MAJOR} and pnpm ${REQUIRED_PNPM_MAJOR}`,
    );
    const setup = readFileSync(join(REPO, "docs", "product", "setup.md"), "utf8");
    expect(setup).toContain(
      `Node ${REQUIRED_NODE_MAJOR} or later and pnpm ${REQUIRED_PNPM_MAJOR}, nothing else.`,
    );
    for (const code of [
      "PREREQ_NODE_MISSING",
      "PREREQ_NODE_TOO_OLD",
      "PREREQ_PNPM_MISSING",
      "PREREQ_PNPM_FAILED",
      "PREREQ_PNPM_WRONG_MAJOR",
      "PREREQ_DEPS_NOT_INSTALLED",
      "PREREQ_SOFFICE_MISSING",
      "PREREQ_PYTHON_UNO_MISSING",
    ])
      expect(setup, code).toContain(`\`${code}\``);
  });
});
