/**
 * TIF-267 independence guard: the benchmark grader must not share code with the gating
 * oracle (M2 plan §4: "if it shares code or inputs with the gating oracle, R1 grades
 * itself"). Walks the transitive relative-import graph of every grader module and fails
 * if it leaves `src/benchmark/grade/`, or reaches a process launcher (the gate's persisted
 * check runs `soffice`).
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { buildRegistry } from "../../src/gate/gate.ts";
import { builtinTasks } from "../../src/gate/tasks.ts";
import { SHAPES_ONLY } from "../../src/proof/identity.ts";
import { verifyRun } from "../../src/verify-run/verify.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const GRADER = join(ROOT, "src", "benchmark", "grade");
const ALLOWED_BUILTINS = new Set(["node:crypto", "node:zlib"]);

const IMPORT =
  /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;

function specifiers(source: string): string[] {
  return [...source.matchAll(IMPORT)].map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4]) as string);
}

function walk(entry: string, seen = new Map<string, string[]>()): Map<string, string[]> {
  if (seen.has(entry)) return seen;
  const specs = specifiers(readFileSync(entry, "utf8"));
  seen.set(entry, specs);
  for (const spec of specs) {
    if (spec.startsWith(".")) walk(resolve(dirname(entry), spec), seen);
  }
  return seen;
}

const graderFiles = readdirSync(GRADER)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => join(GRADER, f));

describe("benchmark grader independence (TIF-267)", () => {
  it("has modules to check", () => {
    expect(graderFiles.length).toBeGreaterThanOrEqual(4);
  });

  it("imports nothing outside src/benchmark/grade/ except allowed node builtins", () => {
    const violations: string[] = [];
    for (const file of graderFiles) {
      for (const [mod, specs] of walk(file)) {
        if (!mod.startsWith(`${GRADER}/`))
          violations.push(`${relative(ROOT, mod)} reached from ${relative(ROOT, file)}`);
        for (const spec of specs) {
          if (!spec.startsWith(".") && !ALLOWED_BUILTINS.has(spec)) {
            violations.push(`${relative(ROOT, mod)} imports ${spec}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("never names a gate module or a process launcher", () => {
    // `state/` and `myco-state`: capability track I's live-state tools (src/state/) are an
    // agent aid, never a grading input.
    const forbidden =
      /uno-verifier|filepersist|tasks\/(intent|fixture|calc-record-edit|calc-xlsxgen)|core\/verify|gate\/|xlsx-document|child_process|soffice|execFile|spawn\(|state\/|myco-state/;
    for (const file of graderFiles) {
      const code = readFileSync(file, "utf8").replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
      expect(code, relative(ROOT, file)).not.toMatch(forbidden);
    }
  });

  it("cross-app (track P): the grader has its own readers for the new format, sharing nothing with the gate", () => {
    // The cross-app grader and its plain-text report reader are walked like every grader
    // module above; this pins that they exist and name no gate or task-definition module.
    for (const name of ["cross-app.ts", "report-text.ts"]) {
      const file = join(GRADER, name);
      expect(graderFiles).toContain(file);
      const code = readFileSync(file, "utf8").replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
      expect(code, name).not.toMatch(/from\s+["'][^"']*(gate\/|tasks\/|oracle-selftest\/)/);
    }
  });

  it("ledger-csv/1 (track T, #617): the ledger grader is walked like every grader module and names no plugin code", () => {
    const file = join(GRADER, "ledger.ts");
    expect(graderFiles).toContain(file);
    const code = readFileSync(file, "utf8").replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
    expect(code).not.toMatch(/plugins\/|csv-ledger|oracle-selftest\//);
  });

  it("cross-app (track P): the gate's cross-app family never reaches the grader", () => {
    const gateFiles = ["cross-app.ts", "cross-app-demo.ts", "families.ts", "gate.ts"].map((f) =>
      join(ROOT, "src", "gate", f),
    );
    const reached: string[] = [];
    for (const file of gateFiles)
      for (const mod of walk(file).keys())
        if (mod.startsWith(join(ROOT, "src", "benchmark"))) reached.push(relative(ROOT, mod));
    expect(reached).toEqual([]);
  });

  it("the walker catches a gate import (bite check)", () => {
    const fake =
      'import { x } from "../../verify/uno-verifier.ts";\nexport * from "../../core/filepersist.ts";\nimport "child_process";';
    expect(specifiers(fake)).toEqual([
      "../../verify/uno-verifier.ts",
      "../../core/filepersist.ts",
      "child_process",
    ]);
  });
});

describe("the corrections A/B analysis never reaches gate-side code (#547 D7; O1 follow-up)", () => {
  const AB = join(ROOT, "src", "m2", "corrections-ab.ts");
  const BENCH = join(ROOT, "src", "benchmark");
  /** The A/B module and the shared binding path it imports (R1's check binds through it too). */
  const ENTRIES = [
    AB,
    join(BENCH, "check.ts"),
    join(BENCH, "taskset-binding.ts"),
    join(BENCH, "published-tasks.ts"),
  ];
  const GATE = join(ROOT, "src", "gate");
  const VERIFY = join(ROOT, "src", "verify");
  /** The task generators the gate also imports (O1), and the module that runs them. */
  const TASKS_DIR = join(ROOT, "src", "tasks");
  const GENERATOR = join(BENCH, "taskset.ts");
  /** The guard itself: every module the walk reaches that is gate-side. */
  const gateSide = (entry: string) =>
    [...walk(entry).keys()]
      .filter(
        (m) =>
          m.startsWith(`${GATE}/`) ||
          m.startsWith(`${VERIFY}/`) ||
          m.startsWith(`${TASKS_DIR}/`) ||
          m === GENERATOR,
      )
      .map((m) => relative(ROOT, m));
  /** Every child_process import the walk reaches. */
  const launchers = (entry: string) =>
    [...walk(entry)].flatMap(([mod, specs]) =>
      specs
        .filter((s) => /child_process/.test(s))
        .map((s) => `${relative(ROOT, mod)} imports ${s}`),
    );

  it("its transitive imports stay out of src/gate/, src/verify/, src/tasks/ and the task generator, and launch no process", () => {
    expect([...walk(AB).keys()]).toEqual(
      expect.arrayContaining([
        join(GRADER, "row.ts"),
        join(BENCH, "taskset-binding.ts"),
        join(BENCH, "published-tasks.ts"),
      ]),
    );
    for (const entry of ENTRIES) {
      expect(gateSide(entry), relative(ROOT, entry)).toEqual([]);
      expect(launchers(entry), relative(ROOT, entry)).toEqual([]);
    }
  });

  it("the check bites: the same walk and predicates report each planted gate-side or launcher import (#547 R2-D6)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ab-bite-"));
    try {
      const planted = join(dir, "planted.ts");
      const rel = (p: string) => relative(dir, p).split(sep).join("/");
      writeFileSync(
        planted,
        `import { x } from "${rel(join(GRADER, "row.ts"))}";\n` +
          `import "${rel(join(GATE, "corrections.ts"))}";\n` +
          `import "${rel(join(VERIFY, "uno-verifier.ts"))}";\n` +
          `import type { T } from "${rel(join(TASKS_DIR, "intent.ts"))}";\n` +
          `import { buildTaskSet } from "${rel(GENERATOR)}";\n` +
          `import "node:child_process";\nexport { x, buildTaskSet };\nexport type { T };\n`,
      );
      expect(gateSide(planted)).toEqual(
        expect.arrayContaining([
          "src/gate/corrections.ts",
          "src/verify/uno-verifier.ts",
          "src/tasks/intent.ts",
          "src/tasks/fixture.ts",
          "src/benchmark/taskset.ts",
        ]),
      );
      expect(launchers(planted)).toContain(`${relative(ROOT, planted)} imports node:child_process`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Capability track T (bring your own app): third-party plugins (`src/plugins/`, the example
 * plugins under `examples/plugins/`) never share code with the grader, in either direction.
 * A plugin oracle is a gate-side oracle as far as R1 is concerned: if it shared code with the
 * grader, the grader would grade the plugin with the plugin.
 */
describe("plugins never share code with the benchmark grader (track T)", () => {
  const PLUGIN_ROOTS = [join(ROOT, "src", "plugins"), join(ROOT, "examples", "plugins")];
  const pluginFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? pluginFiles(join(dir, e.name))
        : /\.(ts|mjs|js)$/.test(e.name)
          ? [join(dir, e.name)]
          : [],
    );
  const files = PLUGIN_ROOTS.flatMap(pluginFiles);

  it("has plugin modules to check", () => {
    expect(files.length).toBeGreaterThanOrEqual(6);
  });

  it("no plugin module reaches src/benchmark/grade/ (transitively)", () => {
    const violations: string[] = [];
    for (const file of files)
      for (const mod of walk(file).keys())
        if (mod.startsWith(`${GRADER}/`))
          violations.push(`${relative(ROOT, mod)} reached from ${relative(ROOT, file)}`);
    expect(violations).toEqual([]);
  });

  it("no grader module reaches a plugin module (transitively)", () => {
    for (const file of graderFiles)
      for (const mod of walk(file).keys())
        for (const root of PLUGIN_ROOTS) expect(mod.startsWith(`${root}/`), mod).toBe(false);
  });

  it("no plugin module names the grader", () => {
    for (const file of files)
      expect(readFileSync(file, "utf8"), relative(ROOT, file)).not.toMatch(/benchmark\/grade/);
  });
});

/**
 * Spec #589 VA-09 (`myco verify`, build PR V1): verify uses the gate's own oracle, so it is
 * never the independent grader and never R1 evidence. No import edge between
 * `src/benchmark/grade/` and the verify module (`src/verify-run/`, its CLI entry), in either
 * direction, and `myco.verify/1` carries no grade field.
 */
describe("myco verify never shares code with the benchmark grader (spec #589 VA-09)", () => {
  const VERIFY_RUN = join(ROOT, "src", "verify-run");
  const verifyFiles = [
    ...readdirSync(VERIFY_RUN)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(VERIFY_RUN, f)),
    join(ROOT, "scripts", "myco-verify.ts"),
  ];
  const reachesGrader = (entry: string) =>
    [...walk(entry).keys()].filter((m) => m.startsWith(`${GRADER}/`)).map((m) => relative(ROOT, m));

  it("has verify modules to check, and they reach the gate's own oracle", () => {
    expect(verifyFiles.length).toBeGreaterThanOrEqual(3);
    expect([...walk(join(VERIFY_RUN, "verify.ts")).keys()]).toEqual(
      expect.arrayContaining([
        join(ROOT, "src", "gate", "gate.ts"),
        join(ROOT, "src", "gate", "families.ts"),
      ]),
    );
  });

  it("no verify module reaches src/benchmark/grade/ (transitively)", () => {
    for (const file of verifyFiles) expect(reachesGrader(file), relative(ROOT, file)).toEqual([]);
  });

  it("no grader module reaches the verify module (transitively)", () => {
    for (const file of graderFiles)
      for (const mod of walk(file).keys())
        expect(mod.startsWith(`${VERIFY_RUN}/`), relative(ROOT, mod)).toBe(false);
  });

  it("no verify module names the grader, and no grader module names the verify module", () => {
    for (const file of verifyFiles)
      expect(readFileSync(file, "utf8"), relative(ROOT, file)).not.toMatch(/benchmark\/grade/);
    for (const file of graderFiles)
      expect(readFileSync(file, "utf8"), relative(ROOT, file)).not.toMatch(/verify-run/);
  });

  it("the check bites: a planted verify-side import of a grader module is reported", () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-bite-"));
    try {
      const planted = join(dir, "planted.ts");
      const rel = (p: string) => relative(dir, p).split(sep).join("/");
      writeFileSync(
        planted,
        `import { x } from "${rel(join(VERIFY_RUN, "verify.ts"))}";\n` +
          `import { y } from "${rel(join(GRADER, "row.ts"))}";\nexport { x, y };\n`,
      );
      expect(reachesGrader(planted)).toContain("src/benchmark/grade/row.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("myco.verify/1 has no grade field: its fields are exactly the closed set, always mock", async () => {
    const root = mkdtempSync(join(tmpdir(), "verify-fields-"));
    try {
      const result = await verifyRun({
        runId: "run-x",
        taskId: "df-s01",
        tasks: buildRegistry(builtinTasks()),
        evidenceRoot: root,
        guard: SHAPES_ONLY,
      });
      expect(Object.keys(result).sort()).toEqual(
        [
          "agentReported",
          "bundle",
          "calls",
          "oracle",
          "reasonCodes",
          "runId",
          "schema",
          "simulated",
          "taskId",
          "trust",
          "verdict",
          "verifyCodes",
        ].sort(),
      );
      expect([result.trust, result.simulated]).toEqual(["mock", true]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * Public benchmarks (#682): the upstream-evaluator grader under src/benchmark/upstream/ is
 * ground truth for osworld-office-v1 and waa-office-v1. It never reaches gate-side code, and no
 * other src/ module (the gate, the verifier, the pilot) reaches it. It may launch a process:
 * that process is the upstream evaluator itself, run under `python3 -I` with no host env.
 */
describe("the upstream-evaluator grader is independent of the gate, both ways (#682)", () => {
  const UPSTREAM = join(ROOT, "src", "benchmark", "upstream");
  const SRC = join(ROOT, "src");
  // node:util: plain-data.ts detects a Proxy with util.types.isProxy (runs no trap), for the
  // parity inputs' plain-data copy (#1167 round 3 lead ruling). It reaches no gate-side code.
  const ALLOWED = new Set([
    "node:crypto",
    "node:child_process",
    "node:fs",
    "node:os",
    "node:path",
    "node:util",
  ]);
  const tsUnder = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? tsUnder(join(dir, e.name))
        : e.name.endsWith(".ts")
          ? [join(dir, e.name)]
          : [],
    );
  const upstreamFiles = tsUnder(UPSTREAM);
  /** Every module an entry reaches outside src/benchmark/upstream, and every disallowed builtin. */
  const escapes = (entry: string) =>
    [...walk(entry)].flatMap(([mod, specs]) => [
      ...(mod.startsWith(`${UPSTREAM}/`) ? [] : [`${relative(ROOT, mod)} reached`]),
      ...specs
        .filter((s) => !s.startsWith(".") && !ALLOWED.has(s))
        .map((s) => `${relative(ROOT, mod)} imports ${s}`),
    ]);
  /**
   * Like `walk`, but resolves `./x.js` specifiers to `./x.ts` (some src/ modules use the NodeNext
   * spelling) and records an unresolvable relative import instead of throwing.
   */
  const walkSrc = (entry: string, seen = new Set<string>()): Set<string> => {
    if (seen.has(entry)) return seen;
    seen.add(entry);
    for (const spec of specifiers(readFileSync(entry, "utf8"))) {
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(entry), spec);
      const candidates = [target, target.replace(/\.js$/, ".ts"), `${target}.ts`];
      const hit = candidates.find((c) => existsSync(c) && statSync(c).isFile());
      if (hit) walkSrc(hit, seen);
      else seen.add(`UNRESOLVED:${target}`);
    }
    return seen;
  };
  /** Every src/ module outside src/benchmark/upstream that reaches it. */
  const reachers = (files: string[]) =>
    files
      .filter((f) => !f.startsWith(`${UPSTREAM}/`))
      .filter((f) =>
        [...walkSrc(f)].some((m) => m.replace(/^UNRESOLVED:/, "").startsWith(UPSTREAM)),
      )
      .map((f) => relative(ROOT, f));

  it("has the grader modules to check", () => {
    expect(upstreamFiles.map((f) => relative(UPSTREAM, f)).sort()).toEqual(
      expect.arrayContaining([
        "evaluate.ts",
        "import.ts",
        "pins.ts",
        "prereg.ts",
        "r1-grade.ts",
        "requirements-report.ts",
      ]),
    );
  });

  it("its transitive imports stay inside src/benchmark/upstream/ (no gate, verifier, task generator or grade code)", () => {
    for (const f of upstreamFiles) expect(escapes(f), relative(ROOT, f)).toEqual([]);
  });

  it("no other src/ module reaches it: the gate never imports or trusts the upstream verdict", () => {
    expect(reachers(tsUnder(SRC))).toEqual([]);
  });

  it("neither the TS grader nor the Python driver names a gate module", () => {
    // `myco.gate/v1` is the public API name the pre-registration records, not a module path.
    const forbidden =
      /uno-verifier|filepersist|src\/gate|(?<!myco\.)gate\/|gate-hooks|myco_done_gate|core\/verify|src\/verify|tasks\/(intent|fixture)/;
    for (const name of [...upstreamFiles, join(UPSTREAM, "run_upstream_metric.py")]) {
      const code = readFileSync(name, "utf8").replace(/^\s*(\/\/|\*|\/\*\*|#).*$/gm, "");
      expect(code, relative(ROOT, name)).not.toMatch(forbidden);
    }
  });

  it("the checks bite: a planted gate import and a planted reacher are both reported", () => {
    const dir = mkdtempSync(join(tmpdir(), "upstream-bite-"));
    try {
      const rel = (from: string, p: string) => relative(dirname(from), p).split(sep).join("/");
      const gateSideReacher = join(dir, "reacher.ts");
      writeFileSync(
        gateSideReacher,
        `import "${rel(gateSideReacher, join(UPSTREAM, "evaluate.ts"))}";\n`,
      );
      expect(reachers([gateSideReacher])).toEqual([relative(ROOT, gateSideReacher)]);
      const planted = join(dir, "planted.ts");
      writeFileSync(
        planted,
        `import "${rel(planted, join(ROOT, "src", "gate", "gate.ts"))}";\nimport "node:net";\n`,
      );
      const found = escapes(planted);
      expect(found).toEqual(
        expect.arrayContaining([expect.stringContaining("src/gate/gate.ts reached")]),
      );
      expect(found).toEqual(expect.arrayContaining([expect.stringContaining("imports node:net")]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Public-benchmark R1 under the lead's 13:55Z harness ruling (gap item 6): the gate's oracle
 * must be independent of the upstream evaluator. No import of OSWorld's evaluator (its
 * `desktop_env` package: metrics, getters, DesktopEnv), no shared code with Myco's upstream
 * modules, no reading of evaluator output (`result.txt`, scores) or gold files. Checked for
 * the gate (src/gate) and the DONE gate hook (src/gate-hooks), and the other way round.
 */
describe("the gate and its OSWorld DONE hook are independent of the upstream evaluator, both ways", () => {
  const GATE_DIRS = [join(ROOT, "src", "gate"), join(ROOT, "src", "gate-hooks")];
  const UPSTREAM = join(ROOT, "src", "benchmark", "upstream");
  const filesUnder = (dir: string, ext: RegExp): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? filesUnder(join(dir, e.name), ext)
        : ext.test(e.name)
          ? [join(dir, e.name)]
          : [],
    );
  const gateFiles = GATE_DIRS.flatMap((d) => filesUnder(d, /\.(ts|py)$/));
  const hookPy = filesUnder(join(ROOT, "src", "gate-hooks"), /\.py$/);
  const stripComments = (code: string) =>
    code.replace(/^\s*(\/\/|\*|\/\*\*|#).*$/gm, "").replace(/"""[\s\S]*?"""/g, "");
  /** Top-level Python imports, as module names. */
  const pyImports = (code: string) =>
    [...code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)].map(
      (m) => (m[1] ?? m[2]) as string,
    );
  const PY_STDLIB_ALLOWED = new Set([
    "json",
    "os",
    "re",
    "shlex",
    // #817: the hook opens the probe's one desktop connection (socket.create_connection only).
    "socket",
    "subprocess",
    "sys",
    "tempfile",
    "time",
  ]);
  /** Anything that names the upstream evaluator, its outputs, its gold files or Myco's upstream modules. */
  const EVALUATOR =
    /desktop_env|evaluators|\bmetrics\b|\bgetters\b|result\.txt|cloud_file|run_upstream_metric|benchmark\/upstream|r1-grade|evaluate\.ts|upstream-metric-mock|osworld-desktopenv-evaluate/;
  const problemsIn = (file: string) => {
    const code = stripComments(readFileSync(file, "utf8"));
    const out: string[] = [];
    if (file.endsWith(".py"))
      for (const mod of pyImports(code))
        if (!PY_STDLIB_ALLOWED.has(mod)) out.push(`${relative(ROOT, file)} imports ${mod}`);
    const hit = code.match(EVALUATOR);
    if (hit) out.push(`${relative(ROOT, file)} names ${hit[0]}`);
    return out;
  };

  it("has the gate and the hook to check", () => {
    expect(hookPy.map((f) => relative(ROOT, f))).toEqual([
      "src/gate-hooks/osworld/myco_done_gate.py",
    ]);
    expect(gateFiles.length).toBeGreaterThan(20);
  });

  it("no gate or hook file imports or names the upstream evaluator, its output or gold files; the hook imports only json, os, re, shlex, socket, subprocess, sys, tempfile and time", () => {
    expect(gateFiles.flatMap(problemsIn)).toEqual([]);
  });

  /**
   * N3 and lead ruling 18:11Z (B1, B2): the self-check arms read nothing but the guest home
   * directory, through the ControllerHandle's run_bash_script. Two halves, checked separately:
   *  - the hook's host code (comments, docstrings and the guest scripts stripped) names no
   *    environment, evaluator, task configuration, gold, fixture, oracle or score-file access,
   *    no host file or network access, and no introspection route that could climb from the
   *    handle or the agent to the environment (`__closure__`, `cell_contents`, `__globals__`,
   *    `__self__`, `__dict__`, `gc`, `sys`, `inspect`, `ctypes`, ...); every call on a
   *    controller is run_bash_script;
   *  - the guest scripts (the primary dump and the ablation's probe) name no ground truth, no
   *    parent hop (`..`, dirname, pardir, os.path.split, `${HOME%`) and no network, and start
   *    from $HOME.
   * Round 4 (00:19Z): the host code may name `sys.executable` (the probe process's interpreter)
   * and `os.rmdir(cwd)` (its empty working directory) and nothing else of `sys` or `os`; #817
   * adds `os.getcwd()` (the runner's directory, which the sandbox refuses to overlap) and exactly
   * one `socket.create_connection((host, port), timeout=CHECK_TIMEOUT_S)` (the probe's one
   * desktop connection). The probe process (PROBE_PROCESS) is checked for its shape: its first
   * statement after the constants and the guard functions installs its audit hook, both hooks
   * end in a denial, the seal comes before any request code, and it imports, calls and names
   * nothing else. The OS sandbox (#817) is checked for its shape too: the launcher's namespaces,
   * the setup's pivot, detach, read-only remounts, overlap refusal and capability drop, and the
   * hook never starting the probe interpreter itself (no unsandboxed fallback).
   * The runtime half is test/benchmark/osworld-gate-hook.test.ts.
   */
  const SELF_CHECK_FORBIDDEN =
    /\.env\b|\bevaluat|get_file|setup_controller|cache_dir|task_config|\bexample\b|\bgold\b|expected|fixture|oracle|result\.txt|evaluation_examples|\bopen\(|\bos\.(?!rmdir\(cwd\)|getcwd\(\))|glob|urllib|requests|socket(?!\.create_connection\(\(host, port\), timeout=CHECK_TIMEOUT_S\))|__closure__|cell_contents|__globals__|__self__|__dict__|__func__|__code__|__getattribute__|__import__|\bgc\b|\bsys\b(?!\.executable\b)|inspect|ctypes|importlib|\bvars\(|\bglobals\(|\blocals\(|\beval\(|\bexec\(/;
  /** #817: the sandbox's shape (SANDBOX_COMMAND and SANDBOX_SETUP), and no unsandboxed launch. */
  const SANDBOX_FLAGS = [
    "--user",
    "--map-root-user",
    "--mount",
    "--net",
    "--pid",
    "--ipc",
    "--uts",
    "--fork",
    "--kill-child",
  ];
  const SANDBOX_STEPS = [
    'mount -t tmpfs -o size=1m,mode=0755,nosuid,nodev myco-probe "$root" || fail',
    'case $runner/ in "$r"/*) fail ;; esac',
    'case $r/ in "$runner"/*) fail ;; esac',
    'mount --rbind "$r" "$root$r" || fail',
    'case $m in "$root"/*) mount -o remount,bind,ro,nosuid,nodev "$m" || exit 87 ;; esac',
    "pivot_root . .old || fail",
    "umount -l /.old || fail",
    "mount -o remount,ro,nosuid,nodev / || fail",
    'exec setpriv --no-new-privs --inh-caps=-all --bounding-set=-all -- env -i "$real" -I -S -B -c "$probe"',
  ];
  const sandboxProblems = (raw: string) => {
    const out: string[] = [];
    const command = raw.match(/^SANDBOX_COMMAND = \(([\s\S]*?)\)\n/m)?.[1] ?? "";
    for (const flag of SANDBOX_FLAGS)
      if (!command.includes(`"${flag}"`)) out.push(`SANDBOX_COMMAND lacks ${flag}`);
    const setup = raw.match(/SANDBOX_SETUP = r"""([\s\S]*?)"""/)?.[1] ?? "";
    const lines = setup.split("\n").map((l) => l.trim());
    for (const step of SANDBOX_STEPS)
      if (!lines.includes(step)) out.push(`SANDBOX_SETUP lacks ${step}`);
    // Binds: only the system directories and the interpreter's prefix.
    const binds = setup.match(/^for d in (.*); do$/m)?.[1];
    if (binds !== '/usr /bin /sbin /lib /lib32 /lib64 /libx32 "$prefix"')
      out.push(`SANDBOX_SETUP binds ${binds}`);
    // No fallback: the hook launches only the sandbox; the probe interpreter is started by the
    // setup's exec, never by the hook.
    const host = stripComments(raw);
    const runs = [...host.matchAll(/subprocess\.run\(\s*([^,]+),/g)].map((m) => m[1]?.trim());
    if (runs.join(" | ") !== "list(SANDBOX_COMMAND) + [cwd | self.argv")
      out.push(`the hook runs ${runs.join(" | ")}`);
    if (/sys\.executable,\s*"-I"/.test(host))
      out.push("the hook starts the probe interpreter itself");
    return out;
  };
  const GUEST_FORBIDDEN =
    /result|gold|cache|evaluation_examples|desktop_env|cloud|expected|oracle|fixture|score|task_config|\bexample|evaluat|urllib|requests|socket|curl|wget|https?:|environ|\.\.|dirname|pardir|os\.path\.split\b|\$\{HOME%/i;
  /** The probe process's source, between its r""" markers. */
  const probeSource = (raw: string) => raw.match(/PROBE_PROCESS = r"""([\s\S]*?)"""/)?.[1];
  const PROBE_ANCHOR = "# -- sealed: from here on only the controller socket is allowed --";
  /** Names the probe process may never use (string literals, i.e. audit event names, removed first). */
  const PROBE_FORBIDDEN =
    /ctypes|\bgc\b|subprocess|importlib|__import__|\bopen\(|\bos\.|environ|_getframe|tb_frame|__traceback__|f_back|f_locals|f_globals|__getstate__|__reduce|referr|referents|\beval\(|\bexec\(|\bcompile\(|pickle|marshal|__closure__|__globals__|__code__|__dict__|inspect|mmap|signal/;
  const probeProblems = (raw: string, rel: string) => {
    const src = probeSource(raw);
    if (!src) return [`${rel} has no PROBE_PROCESS`];
    const out: string[] = [];
    const lines = src.split("\n");
    const first = lines.indexOf("sys.addaudithook(_guard)");
    if (first < 0) out.push("PROBE_PROCESS does not install _guard");
    // Before the first hook: the two built-in imports, constants and the guard functions only.
    for (const l of lines.slice(0, Math.max(first, 0)))
      if (/^\S/.test(l) && !/^(import posix, sys$|def _\w+\(|[A-Z_]+ = |\)\)$)/.test(l))
        out.push(`PROBE_PROCESS runs before its audit hook: ${l}`);
    const seal = lines.indexOf("sys.addaudithook(seal)");
    const anchor = lines.indexOf(PROBE_ANCHOR);
    const request = lines.findIndex((l) =>
      /^(body|head) = |^def (parse|attempt)\(|^for _ in range/.test(l),
    );
    if (seal < 0 || anchor !== seal + 1 || request < anchor)
      out.push("PROBE_PROCESS is not sealed before its request");
    const imports = [...src.matchAll(/^import ([\w., ]+)$/gm)].flatMap((m) =>
      (m[1] as string).split(", "),
    );
    if (imports.join(" ") !== "posix sys json socket")
      out.push(`PROBE_PROCESS imports ${imports.join(" ")}`);
    const code = src.replace(/"[^"\n]*"/g, '""');
    const hit = code.match(PROBE_FORBIDDEN);
    if (hit) out.push(`PROBE_PROCESS names ${hit[0]}`);
    for (const [mod, allowed] of [
      ["posix", ["write", "_exit"]],
      ["sys", ["path", "addaudithook", "stdin", "stdout"]],
      ["socket", ["socket", "timeout"]],
    ] as const)
      for (const m of code.matchAll(new RegExp(`\\b${mod}\\.(\\w+)`, "g")))
        if (!(allowed as readonly string[]).includes(m[1] as string))
          out.push(`PROBE_PROCESS calls ${mod}.${m[1]}`);
    // Both hooks deny by default: their last statements deny, then raise.
    const denials = src.match(/\n {4}_deny\(event\)\n {4}raise SystemExit\(DENIED_EXIT\)\n/g);
    if (denials?.length !== 2) out.push("PROBE_PROCESS hooks do not both end in a denial");
    return out;
  };
  const GUEST_SCRIPTS = ["SELF_CHECK_DUMP", "SELF_CHECK_PROBE"] as const;
  /** The guest scripts' root, `"${HOME:?}"` (built so it is not read as a template). */
  const HOME_ROOT = ['"$', "{HOME:?}", '"'].join("");
  const selfCheckProblems = (file: string) => {
    const raw = readFileSync(file, "utf8");
    const rel = relative(ROOT, file);
    const code = stripComments(raw).replace(/^import (os|socket|sys)$/gm, "");
    const out: string[] = [...probeProblems(raw, rel), ...sandboxProblems(raw)];
    // Exactly one desktop connection in the host code.
    if ((code.match(/socket\.create_connection\(/g) ?? []).length !== 1)
      out.push(`${rel} opens other connections`);
    const hit = code.match(SELF_CHECK_FORBIDDEN);
    if (hit) out.push(`${rel} names ${hit[0]}`);
    for (const m of code.matchAll(/controller\.(\w+)/g))
      if (m[1] !== "run_bash_script") out.push(`${rel} calls controller.${m[1]}`);
    if (!/self\.controller\.run_bash_script\(/.test(code)) out.push("no run_bash_script call");
    for (const name of GUEST_SCRIPTS) {
      const body = raw.match(new RegExp(`${name} = r"""([\\s\\S]*?)"""`))?.[1];
      if (!body) {
        out.push(`no ${name}`);
        continue;
      }
      const text = body.replace(/^#!\/bin\/bash\n/, "").replaceAll("2>/dev/null", "");
      const g = text.match(GUEST_FORBIDDEN);
      if (g) out.push(`${rel} ${name} names ${g[0]}`);
      if (/(^|[\s"'=(<])\//m.test(text)) out.push(`${rel} ${name} has an absolute path`);
      if (!text.includes(HOME_ROOT)) out.push(`${rel} ${name} does not start from $HOME`);
    }
    return out;
  };

  it("N3 and 18:11Z: the self-check names no environment, evaluator, task config, gold, fixture, oracle or score file and no introspection route, calls only run_bash_script on its controller, and its guest scripts start from $HOME and name no ground truth", () => {
    expect(hookPy.flatMap(selfCheckProblems)).toEqual([]);
  });

  it("N3 and 18:11Z: the self-check checks bite: a planted gold read, evaluator call, other controller call, closure or provider climb, gc walk, and a guest read of ground truth are reported", () => {
    const dir = mkdtempSync(join(tmpdir(), "self-check-bite-"));
    try {
      const base = readFileSync(hookPy[0] as string, "utf8");
      const plant = (from: string, to: string) => {
        const f = join(dir, `p${Math.random().toString(36).slice(2)}.py`);
        expect(base).toContain(from);
        writeFileSync(f, base.replace(from, to));
        return selfCheckProblems(f);
      };
      const call =
        "            result, probe = self.controller.run_bash_script(dump_script(elapsed))";
      expect(plant(call, `            open(self.task_id + "/gold.xlsx").close()\n${call}`)).toEqual(
        [expect.stringMatching(/ names (open\(|gold)$/)],
      );
      expect(plant(call, `            self.agent.env.evaluate()\n${call}`)).toEqual([
        expect.stringContaining("names .env"),
      ]);
      expect(plant(call, `            self.controller.get_file("/home/user/x")\n${call}`)).toEqual(
        expect.arrayContaining([expect.stringContaining("calls controller.get_file")]),
      );
      // W2c2 / W2b2 routes: the round-2 closure climb, and a climb from the handle to the provider.
      expect(
        plant(call, `            cfg = self.controller.__closure__[0].cell_contents\n${call}`),
      ).toEqual(expect.arrayContaining([expect.stringContaining("names __closure__")]));
      expect(plant(call, `            prov = self.controller._address.__self__\n${call}`)).toEqual(
        expect.arrayContaining([expect.stringContaining("calls controller._address")]),
      );
      expect(plant("import json\n", "import json\nimport gc\n")).toEqual([
        expect.stringContaining("names gc"),
      ]);
      expect(
        plant('print("END")', 'print(open(home + "/../ground/result.txt").read())\nprint("END")'),
      ).toEqual([
        expect.stringMatching(/SELF_CHECK_DUMP names (result|\.\.)/),
        expect.stringContaining("SELF_CHECK_DUMP has an absolute path"),
      ]);
      expect(plant("printf 'END\\n'", "cat /tmp/x\nprintf 'END\\n'")).toEqual([
        expect.stringContaining("SELF_CHECK_PROBE has an absolute path"),
      ]);
      // Round 4, N1: the parent hop written as os.path.split or ${HOME%/*} (hard-link reads).
      expect(
        plant(
          "files = changed()\n",
          'g = os.path.join(os.path.split(home)[0], "gro" + "und")\nfiles = changed()\n',
        ),
      ).toEqual([expect.stringContaining("SELF_CHECK_DUMP names os.path.split")]);
      // `${HOME%/*}` (built so it is not read as a template).
      const hop = ["$", "{HOME%/*}"].join("");
      const root = `root=${HOME_ROOT}`;
      expect(plant(root, `${root}\nln "${hop}/g" "$root/g"`)).toEqual([
        expect.stringContaining(`SELF_CHECK_PROBE names ${hop.slice(0, 7)}`),
      ]);
      // Round 4 (00:19Z): the probe process's shape. An import after the seal, a statement
      // before the audit hook, a hook that does not deny by default, request code before the
      // seal, and the host naming more of sys or os are all reported.
      const anchor = "# -- sealed: from here on only the controller socket is allowed --";
      expect(plant(anchor, `${anchor}\nimport gc`)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("PROBE_PROCESS imports"),
          expect.stringContaining("PROBE_PROCESS names gc"),
        ]),
      );
      expect(plant("sys.addaudithook(_guard)\n", "x = 1\nsys.addaudithook(_guard)\n")).toEqual([
        expect.stringContaining("PROBE_PROCESS runs before its audit hook: x = 1"),
      ]);
      expect(
        plant(
          "def seal(event, args):\n    _deny(event)\n    raise SystemExit(DENIED_EXIT)\n\n\nsys.addaudithook(seal)",
          "def seal(event, args):\n    return\n\n\nsys.addaudithook(seal)",
        ),
      ).toEqual([expect.stringContaining("hooks do not both end in a denial")]);
      expect(
        plant(
          `sys.addaudithook(seal)\n${anchor}\nbody = `,
          `body = 1\nsys.addaudithook(seal)\n${anchor}\nbody = `,
        ),
      ).toEqual(expect.arrayContaining([expect.stringContaining("not sealed before its request")]));
      expect(plant(anchor, `${anchor}\nposix.listdir(".")`)).toEqual([
        expect.stringContaining("PROBE_PROCESS calls posix.listdir"),
      ]);
      expect(
        plant("    cwd = tempfile.mkdtemp(", "    sys.modules\n    cwd = tempfile.mkdtemp("),
      ).toEqual([expect.stringContaining("names sys")]);
      // #817: the sandbox's shape. A launcher without the network namespace, a setup without
      // the pivot or with the runner's directory bound, an unsandboxed fallback, a second
      // connection, and the host naming more of os or socket are all reported.
      expect(plant('"--mount", "--net", "--pid"', '"--mount", "--pid"')).toEqual([
        "SANDBOX_COMMAND lacks --net",
      ]);
      expect(plant("pivot_root . .old || fail\n", "")).toEqual([
        "SANDBOX_SETUP lacks pivot_root . .old || fail",
      ]);
      expect(
        plant(
          'for d in /usr /bin /sbin /lib /lib32 /lib64 /libx32 "$prefix"; do',
          'for d in /usr /bin /sbin /lib /lib32 /lib64 /libx32 "$prefix" "$runner"; do',
        ),
      ).toEqual([expect.stringContaining("SANDBOX_SETUP binds")]);
      expect(
        plant(
          '    except FileNotFoundError:\n        return "isolation-unavailable", None',
          '    except FileNotFoundError:\n        done = subprocess.run([sys.executable, "-I", "-c", PROBE_PROCESS], input=request)',
        ),
      ).toEqual(
        expect.arrayContaining([
          expect.stringContaining("the hook runs"),
          "the hook starts the probe interpreter itself",
        ]),
      );
      const connect =
        "        return socket.create_connection((host, port), timeout=CHECK_TIMEOUT_S)";
      expect(
        plant(
          connect,
          `        socket.create_connection((host, 9), timeout=CHECK_TIMEOUT_S)\n${connect}`,
        ),
      ).toEqual(
        expect.arrayContaining([
          expect.stringContaining("names socket"),
          expect.stringContaining("opens other connections"),
        ]),
      );
      expect(plant(connect, `        os.listdir("cache")\n${connect}`)).toEqual([
        expect.stringContaining("names os."),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("nothing under src/benchmark/upstream names the gate, the hook or its module", () => {
    const forbidden = /src\/gate|gate-hooks|myco_done_gate|DoneGate|myco_gate_check/;
    for (const f of filesUnder(UPSTREAM, /\.(ts|py)$/)) {
      const code = stripComments(readFileSync(f, "utf8"));
      expect(code, relative(ROOT, f)).not.toMatch(forbidden);
    }
  });

  it("the checks bite: a planted evaluator import, a planted result.txt read and a planted hook import are reported", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-hook-bite-"));
    try {
      const py = join(dir, "planted.py");
      writeFileSync(py, "import json\nfrom desktop_env.evaluators import metrics\n");
      expect(problemsIn(py)).toEqual(
        expect.arrayContaining([expect.stringContaining("imports desktop_env.evaluators")]),
      );
      const reader = join(dir, "reader.ts");
      writeFileSync(reader, 'const score = readFileSync(join(dir, "result.txt"), "utf8");\n');
      expect(problemsIn(reader)).toEqual([expect.stringContaining("names result.txt")]);
      const os = join(dir, "os_import.py");
      // socket is allowed since #817 (the probe's one desktop connection); http.client is not.
      writeFileSync(os, "import http.client\n");
      expect(problemsIn(os)).toEqual([expect.stringContaining("imports http.client")]);
      expect("import myco_done_gate").toMatch(/src\/gate|gate-hooks|myco_done_gate/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * #1184 (pre-registration v6 `gateOracleConstraint`): the per-task instruction specs for the
 * 115 HF-dependent tasks, and the code that builds and applies them, are independent of the
 * upstream evaluator. No spec and no spec-building or spec-applying module names or reads
 * the evaluator config, its getters, `expected` / `cloud_file` gold assets, evaluator output
 * or the task configuration; every spec reads only the agent's persisted state (a guest file
 * under `osworld/home/user/` or the captured LibreOffice profile).
 */
describe("#1184: the instruction specs and their builder never read the evaluator, its getters, gold assets or output", () => {
  const SPEC_FILE = join(ROOT, "src", "gate", "osworld-tasks.json");
  const BUILDER = join(ROOT, "scripts", "build-osworld-instruction-specs.ts");
  const SPEC_CODE = [
    BUILDER,
    ...[
      "osworld-instruction.ts",
      "docx-document.ts",
      "pptx-document.ts",
      "ooxml-package.ts",
      // #1191 part B: the sealed-seed comparison and its workbook model.
      "osworld-seed-diff.ts",
      "xlsx-structure.ts",
      // Post-R1 (#1186): the fail-closed decision (version 3).
      "osworld-fail-closed.ts",
      // #1411: the R2 vocabulary (version 4) and its plain-text and CSV reader.
      "osworld-vocabulary.ts",
      "text-document.ts",
    ].map((f) => join(ROOT, "src", "gate", f)),
  ];
  const GATE_DIR = join(ROOT, "src", "gate");
  /**
   * The repo's one entry-point helper (#801): the builder must use it rather than a hand-written
   * argv check (test/entry-point.test.ts). It reads only `import.meta.url` and `process.argv[1]`
   * (node:url, node:fs, node:path), so it is the single module outside src/gate a spec module may
   * reach. It is still scanned for forbidden names like every other reached module.
   */
  const ENTRY_HELPER = join(ROOT, "scripts", "entry-point.ts");
  const strip = (code: string) => code.replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
  /** Names of the evaluator, its config, getters, gold assets, output, or the task file. */
  const FORBIDDEN_CODE =
    /desktop_env|evaluat|\bmetrics\b|\bgetters?\b|cloud_file|\bgold\b|\bexpected\b|result\.txt|evaluation_examples|tasks\.jsonl|benchmark\/upstream|osworld-office-v1|huggingface/i;
  /** In a spec: anything that points at gold, the evaluator, a cache or a download. */
  const FORBIDDEN_SPEC =
    /evaluat|cloud_file|\bgold\b|expected|getter|result\.txt|https?:|huggingface|\bcache\b|evaluation_examples|\bscore/i;
  const ENTRY_KEYS = ["family", "id", "spec", "stateFile", "title"];
  const SPEC_KEYS = new Set([
    "reader",
    "instructionSha256",
    "checks",
    "seed",
    "uncertain",
    "limits",
  ]);
  const STATE = /^osworld\/(home\/user\/[^/][^\0]*|libreoffice\/registrymodifications\.xcu)$/;
  /** #1191: a sealed seed is a guest path under the run's seal folder, nothing else. */
  const SEED = /^osworld\/seed\/home\/user\/[^/][^\0]*$/;

  /** Problems in a tasks file's instruction specs: each a "<id>: <why>" line. */
  const specProblems = (text: string): string[] => {
    const out: string[] = [];
    const tasks = (JSON.parse(text) as { tasks: Record<string, unknown>[] }).tasks;
    for (const t of tasks.filter((x) => x.family === "osworld-instruction")) {
      const id = String(t.id);
      if (JSON.stringify(Object.keys(t).sort()) !== JSON.stringify(ENTRY_KEYS))
        out.push(`${id}: entry fields ${Object.keys(t).join(",")}`);
      const spec = t.spec as Record<string, unknown>;
      for (const k of Object.keys(spec ?? {}))
        if (!SPEC_KEYS.has(k)) out.push(`${id}: spec field ${k}`);
      const state = String(t.stateFile);
      if (!STATE.test(state) || state.split("/").includes(".."))
        out.push(`${id}: stateFile ${state}`);
      if (spec?.seed !== undefined) {
        const seed = String(spec.seed);
        if (!SEED.test(seed) || seed.split("/").includes("..")) out.push(`${id}: seed ${seed}`);
      }
      const hit = JSON.stringify(t).match(FORBIDDEN_SPEC);
      if (hit) out.push(`${id}: names ${hit[0]}`);
    }
    return out;
  };

  /** The runtime import graph: `import type` is erased, so it is not followed. */
  const runtimeWalk = (
    entry: string,
    seen = new Map<string, string[]>(),
  ): Map<string, string[]> => {
    if (seen.has(entry)) return seen;
    const source = readFileSync(entry, "utf8").replace(/^import\s+type\s[^;]*;/gm, "");
    const specs = specifiers(source);
    seen.set(entry, specs);
    for (const spec of specs)
      if (spec.startsWith(".")) runtimeWalk(resolve(dirname(entry), spec), seen);
    return seen;
  };

  /** Problems in a spec module: a forbidden name (in it or anything it runs), or code outside src/gate. */
  const codeProblems = (file: string): string[] => {
    const out: string[] = [];
    for (const [mod] of runtimeWalk(file)) {
      const hit = strip(readFileSync(mod, "utf8")).match(FORBIDDEN_CODE);
      if (hit) out.push(`${relative(ROOT, mod)} names ${hit[0]}`);
    }
    for (const [mod, specs] of runtimeWalk(file)) {
      if (
        mod !== file &&
        mod !== ENTRY_HELPER &&
        !mod.startsWith(`${GATE_DIR}/`) &&
        !mod.startsWith(`${join(ROOT, "src", "core")}/`)
      )
        out.push(`${relative(ROOT, mod)} reached from ${relative(ROOT, file)}`);
      for (const spec of specs)
        if (
          !spec.startsWith(".") &&
          !["node:fs", "node:path", "node:zlib", "node:crypto"].includes(spec) &&
          !(mod === ENTRY_HELPER && spec === "node:url")
        )
          out.push(`${relative(ROOT, mod)} imports ${spec}`);
    }
    out.push(...fileReads(file));
    return out;
  };

  /**
   * What a spec module reads from disk, by call site rather than by name (round-1 N1: a path
   * assembled from split strings passes a name scan). The builder may read exactly three things:
   * `TASKS_JSON` (the gate's own tasks file it rewrites), `SETUP_PATHS_JSON` (#1191: where each
   * setup puts and opens its document, the allowed setup fields only, recorded by the setup-path
   * reader below) and `TARGETS_PY` (the runner's capture table it writes, read back for
   * `--check`); the family, the readers and the seed comparison read no file at all. Dynamic
   * imports and `require` are refused outright.
   */
  const BUILDER_READS = new Set(["TASKS_JSON", "SETUP_PATHS_JSON", "TARGETS_PY"]);
  const READ_CALL =
    /\b(readFileSync|readFile|openSync|createReadStream|readdirSync|readSync)\s*\(\s*([^,)]*)/g;
  const fileReads = (file: string): string[] => {
    const code = strip(readFileSync(file, "utf8"));
    const out: string[] = [];
    for (const m of code.matchAll(READ_CALL)) {
      const arg = (m[2] as string).trim();
      if (!(file === BUILDER && BUILDER_READS.has(arg)))
        out.push(`${relative(ROOT, file)} reads ${m[1]}(${arg})`);
    }
    if (/\bimport\s*\(|\brequire\s*\(/.test(code))
      out.push(`${relative(ROOT, file)} loads code dynamically`);
    return out;
  };

  it("has the spec file, its builder and its readers to check, and 115 specs", () => {
    for (const f of [SPEC_FILE, ...SPEC_CODE]) expect(existsSync(f), relative(ROOT, f)).toBe(true);
    const tasks = (JSON.parse(readFileSync(SPEC_FILE, "utf8")) as { tasks: { family: string }[] })
      .tasks;
    expect(tasks.filter((t) => t.family === "osworld-instruction")).toHaveLength(115);
  });

  it("no spec names the evaluator, a getter, a gold asset, a cache or a download; every spec reads only the agent's persisted state", () => {
    expect(specProblems(readFileSync(SPEC_FILE, "utf8"))).toEqual([]);
  });

  it("no spec-building or spec-applying module names the evaluator, its config, gold assets or output, or reaches code outside src/gate", () => {
    expect(SPEC_CODE.flatMap(codeProblems)).toEqual([]);
  });

  it("the checks bite: a spec reading a gold file, a spec with a gold input, and a builder reading the evaluator are reported", () => {
    const text = readFileSync(SPEC_FILE, "utf8");
    const parsed = JSON.parse(text) as { tasks: Record<string, unknown>[] };
    const target = parsed.tasks.find((t) => t.family === "osworld-instruction");
    const id = String(target?.id);
    // Mutant: the spec reads a gold file instead of the agent's document.
    const goldState = structuredClone(parsed);
    (goldState.tasks.find((t) => t.id === id) as Record<string, unknown>).stateFile =
      `osworld/home/user/../cache/${id}/gold.xlsx`;
    expect(specProblems(JSON.stringify(goldState))).toEqual(
      expect.arrayContaining([expect.stringContaining(`${id}: stateFile`)]),
    );
    // Mutant: the spec carries a gold asset as an extra input.
    const goldInput = structuredClone(parsed);
    const spec = (goldInput.tasks.find((t) => t.id === id) as { spec: Record<string, unknown> })
      .spec;
    spec.reference = "https://huggingface.co/datasets/x/resolve/main/expected.xlsx";
    expect(specProblems(JSON.stringify(goldInput))).toEqual(
      expect.arrayContaining([
        `${id}: spec field reference`,
        expect.stringContaining(`${id}: names`),
      ]),
    );
    // Mutant: a builder that reads the evaluator out of the task file.
    const dir = mkdtempSync(join(tmpdir(), "spec-bite-"));
    try {
      const planted = join(dir, "builder.ts");
      writeFileSync(
        planted,
        'import { readFileSync } from "node:fs";\nconst rows = readFileSync("tasks.jsonl", "utf8");\nconst e = JSON.parse(rows).evaluator;\n',
      );
      expect(codeProblems(planted)).toEqual(
        expect.arrayContaining([expect.stringMatching(/names (tasks\.jsonl|evaluat)/i)]),
      );
      // Round-1 N1: the same read with the path and field name assembled from pieces.
      const split = join(dir, "split.ts");
      writeFileSync(
        split,
        'import { readFileSync } from "node:fs";\nconst p = ["tasks", "jsonl"].join(".");\nconst rows = readFileSync(p, "utf8");\nconst e = JSON.parse(rows)["eval" + "uator"];\n',
      );
      expect(codeProblems(split)).toEqual([expect.stringMatching(/reads readFileSync\(p\)/)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * #1191 part A (lead ruling 1 on #1188, 2026-12-08): to place each task's document, Myco MAY
 * read the task's upstream setup configuration, but ONLY the fields that say which file is
 * opened and where: a setup step's `type`, a download step's `files[].path`, an open step's
 * `path`, a launch step's `command` (the opening app). Never the evaluator, its getters,
 * `expected` values, gold files, download URLs or anything else.
 *
 * The one reader of a task configuration is `setupFields` in
 * scripts/build-osworld-setup-paths.ts. These tests pin that it touches exactly the allowed
 * fields, that nothing else in that script reaches into a task file, that what it records
 * holds only those fields, and that the runner-side capture reads no task configuration.
 */
describe("#1191: the setup-path reader reads only the allowed setup fields; the capture reads no task configuration", () => {
  const SETUP_READER = join(ROOT, "scripts", "build-osworld-setup-paths.ts");
  const SETUP_PATHS = join(ROOT, "src", "gate", "osworld-setup-paths.json");
  const CAPTURE = join(ROOT, "src", "osworld-route", "myco_document_capture.py");
  const TARGETS = join(ROOT, "src", "osworld-route", "myco_document_targets.py");
  /** The setup fields the ruling allows, and the JavaScript members the reader uses on them. */
  const ALLOWED_FIELDS = new Set(["config", "type", "parameters", "files", "path", "command"]);
  const JS_MEMBERS = new Set(["isArray", "push", "every", "length"]);
  /** Anything that points at grading or at a field outside the allowed ones. */
  const FORBIDDEN_FIELD =
    /evaluat|expected|getter|cloud_file|\bgold\b|result|\burl\b|instruction|postconfig|options|\bfuncs?\b|\bscore/i;
  const stripJs = (code: string) =>
    code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  /** The body of `setupFields` (from its declaration to the closing brace at column 0). */
  const readerBody = (source: string): string => {
    const start = source.indexOf("export function setupFields(");
    if (start < 0) return "";
    const end = source.indexOf("\n}\n", start);
    return stripJs(source.slice(start, end < 0 ? undefined : end + 2));
  };

  /**
   * Legacy regex scanner from #1191/#1195 (kept in union with the AST scanner below so #1197 B5
   * can never lose any pattern the regex scanner caught).
   */
  const legacyRegexProblems = (body: string): string[] => {
    const out: string[] = [];
    const strings = body.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    for (const m of strings.matchAll(/\.\s*([A-Za-z_$][\w$]*)/g)) {
      const name = m[1] as string;
      if (!ALLOWED_FIELDS.has(name) && !JS_MEMBERS.has(name)) out.push(`reads field ${name}`);
    }
    for (const m of body.matchAll(/\[\s*["'`]([^"'`]+)["'`]\s*\]/g))
      if (!ALLOWED_FIELDS.has(m[1] as string)) out.push(`reads field ${m[1]}`);
    for (const m of body.matchAll(/\[([^[\]]*)\]/g)) {
      const inner = (m[1] as string).trim();
      if (inner === "" || /^\d+$/.test(inner)) continue;
      const literal = /^["'`]([^"'`]+)["'`]$/.exec(inner);
      if (literal && ALLOWED_FIELDS.has(literal[1] as string)) continue;
      if (!literal) out.push("reads a computed field");
    }
    if (/\b(const|let|var)\s*[{[]|\(\s*\{|,\s*\{\s*[\w$]+\s*:/.test(body))
      out.push("reads by destructuring");
    if (
      /Object\.(keys|values|entries|getOwnProperty\w*)|JSON\.stringify|\.\.\.|Reflect\.|\bfor\s*\(\s*(const|let|var)\s+[\w$]+\s+in\b/.test(
        body,
      )
    )
      out.push("reads every field");
    const calls = body.replace(/export function setupFields\(/, "");
    for (const m of calls.matchAll(/([\w$.]+)\(([^()]*)\)/g))
      if (
        /\b(task|step|params|file|command)\b/.test(m[2] as string) &&
        !["isObj", "guestPath", "Array.isArray"].includes(m[1] as string) &&
        !/^(downloads|opened|launched)\.push$/.test(m[1] as string)
      )
        out.push(`hands task data to ${m[1]}`);
    if (/=\s*\(?\s*(task|step|params|file|command)\b\s*(as\b[^;]*)?\)?\s*[;,\n]/.test(calls))
      out.push("aliases task data");
    if (/\bnew\s+Function\b|\bFunction\s*\(|\beval\s*\(/.test(body))
      out.push("builds code at run time");
    return out;
  };

  /**
   * Problems in a setup reader's source (#1191, #1197 B5): union of the legacy regex check and
   * a TypeScript compiler AST walk so neither expression wrappers (`leak(0, (task))`,
   * `const q = true && task`, tagged templates, spaced calls, member aliases) nor array/object
   * literal wrappers (`[task].every(leak)`, `[task][0]`, `({ every: leak, config: task }).every()`)
   * can bypass the check.
   */
  const TASK_VARS = new Set(["task", "step", "params", "file", "command"]);
  const LOCAL_VARS = new Set(["downloads", "opened", "launched"]);
  const ALLOWED_TASK_CALLS = new Set(["isObj", "Array.isArray"]);
  const ALLOWED_RESULT_CALLS = new Set([
    "isObj",
    "guestPath",
    "Array.isArray",
    "downloads.push",
    "opened.push",
    "launched.push",
  ]);
  const ALL_FIELD_OBJECTS = new Set(["Object", "Reflect", "JSON"]);

  const referencesTaskVar = (node: ts.Node): boolean => {
    let found = false;
    const scan = (n: ts.Node) => {
      if (found) return;
      if (ts.isIdentifier(n) && TASK_VARS.has(n.text)) {
        const p = n.parent;
        if (
          !(ts.isPropertyAccessExpression(p) && p.name === n) &&
          !(ts.isPropertyAssignment(p) && p.name === n)
        ) {
          found = true;
          return;
        }
      }
      ts.forEachChild(n, scan);
    };
    scan(node);
    return found;
  };

  const setupReaderProblems = (source: string): string[] => {
    const out = new Set<string>();
    const body = readerBody(source);
    if (body === "") return ["no setupFields reader"];
    for (const p of legacyRegexProblems(body)) out.add(p);
    const sf = ts.createSourceFile("setup.ts", source, ts.ScriptTarget.Latest, true);
    let fn: ts.FunctionDeclaration | undefined;
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === "setupFields") {
        fn = stmt;
        break;
      }
    }
    if (!fn?.body) return ["no setupFields reader"];
    for (const param of fn.parameters) {
      if (ts.isObjectBindingPattern(param.name) || ts.isArrayBindingPattern(param.name))
        out.add("reads by destructuring");
    }
    const visit = (node: ts.Node) => {
      if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
        out.add("reads by destructuring");
      } else if (ts.isForInStatement(node)) {
        out.add("reads every field");
      } else if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) {
        out.add("reads every field");
      } else if (ts.isPropertyAccessExpression(node)) {
        const obj = node.expression.getText(sf);
        const prop = node.name.text;
        if (ALL_FIELD_OBJECTS.has(obj)) out.add("reads every field");
        else if (!ALLOWED_FIELDS.has(prop) && !JS_MEMBERS.has(prop)) out.add(`reads field ${prop}`);
      } else if (ts.isElementAccessExpression(node)) {
        const arg = node.argumentExpression;
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          if (!ALLOWED_FIELDS.has(arg.text)) out.add(`reads field ${arg.text}`);
        } else if (!ts.isNumericLiteral(arg)) {
          out.add("reads a computed field");
        }
      } else if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Function"
      ) {
        out.add("builds code at run time");
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf);
        if (
          callee === "Function" ||
          callee === "eval" ||
          node.expression.kind === ts.SyntaxKind.ImportKeyword
        ) {
          out.add("builds code at run time");
        } else if (
          !ALLOWED_RESULT_CALLS.has(callee) &&
          node.arguments.some((a) => referencesTaskVar(a))
        ) {
          out.add(`hands task data to ${callee}`);
        } else if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "every" &&
          !(
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === "command" &&
            node.arguments.length === 1 &&
            ts.isArrowFunction(node.arguments[0] as ts.Expression) &&
            !(node.arguments[0] as ts.ArrowFunction).body.getText(sf).includes("(")
          ) &&
          referencesTaskVar(node.expression.expression)
        ) {
          out.add(`hands task data to ${callee}`);
        }
      } else if (ts.isTaggedTemplateExpression(node) && referencesTaskVar(node.template)) {
        out.add(`hands task data to ${node.tag.getText(sf)}`);
      } else if (ts.isVariableDeclaration(node) && node.initializer) {
        if (
          ts.isIdentifier(node.name) &&
          !TASK_VARS.has(node.name.text) &&
          !LOCAL_VARS.has(node.name.text) &&
          referencesTaskVar(node.initializer)
        ) {
          out.add("aliases task data");
        }
      } else if (
        ts.isForOfStatement(node) &&
        ts.isVariableDeclarationList(node.initializer) &&
        referencesTaskVar(node.expression)
      ) {
        for (const decl of node.initializer.declarations) {
          if (ts.isIdentifier(decl.name) && !TASK_VARS.has(decl.name.text))
            out.add("aliases task data");
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        referencesTaskVar(node.right)
      ) {
        out.add("aliases task data");
      } else if (ts.isIdentifier(node) && node.text === "arguments") {
        const p = node.parent;
        if (
          !(ts.isPropertyAccessExpression(p) && p.name === node) &&
          !(ts.isPropertyAssignment(p) && p.name === node)
        )
          out.add("aliases task data");
      } else if (ts.isIdentifier(node) && TASK_VARS.has(node.text)) {
        const p = node.parent;
        const isDeclOrKey =
          (ts.isVariableDeclaration(p) && p.name === node) ||
          (ts.isParameter(p) && p.name === node) ||
          (ts.isPropertyAccessExpression(p) && p.name === node) ||
          (ts.isPropertyAssignment(p) && p.name === node);
        if (!isDeclOrKey) {
          const isMemberBase = ts.isPropertyAccessExpression(p) && p.expression === node;
          const isAllowedCallArg =
            ts.isCallExpression(p) &&
            p.arguments.includes(node) &&
            ALLOWED_TASK_CALLS.has(p.expression.getText(sf));
          const isLaunchedPushArg =
            node.text === "command" &&
            ts.isAsExpression(p) &&
            ts.isCallExpression(p.parent) &&
            p.parent.expression.getText(sf) === "launched.push";
          if (!isMemberBase && !isAllowedCallArg && !isLaunchedPushArg) {
            if (
              ts.isArrayLiteralExpression(p) ||
              ts.isObjectLiteralExpression(p) ||
              ts.isPropertyAssignment(p)
            ) {
              out.add("aliases task data");
            } else {
              // Walk up to see whether a disallowed call/tagged-template/var-decl/direct cast-member already handled it.
              let cur: ts.Node = p;
              let handled = false;
              while (cur && cur !== fn?.body) {
                if (ts.isArrayLiteralExpression(cur) || ts.isObjectLiteralExpression(cur)) break;
                if (
                  (ts.isCallExpression(cur) &&
                    !ALLOWED_RESULT_CALLS.has(cur.expression.getText(sf))) ||
                  ts.isTaggedTemplateExpression(cur) ||
                  (ts.isVariableDeclaration(cur) &&
                    ts.isIdentifier(cur.name) &&
                    !TASK_VARS.has(cur.name.text) &&
                    !LOCAL_VARS.has(cur.name.text)) ||
                  ts.isPropertyAccessExpression(cur) ||
                  ts.isElementAccessExpression(cur) ||
                  ts.isForInStatement(cur)
                ) {
                  handled = true;
                  break;
                }
                cur = cur.parent;
              }
              if (!handled) out.add("aliases task data");
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
    const hit = body.match(FORBIDDEN_FIELD);
    if (hit) out.add(`names ${hit[0]}`);
    // Outside the reader: a task file is parsed only straight into it.
    const rest = stripJs(source).replace(body, "");
    const parses = [...rest.matchAll(/JSON\.parse\(/g)].length;
    if (!/setupFields\(JSON\.parse\(/.test(rest) || parses !== 2)
      out.add("parses a task file outside setupFields");
    // The upstream folder the task files sit in is the one name it may spell.
    const restHit = rest
      .replace(/"evaluation_examples", "examples"/g, "")
      .replace(/import\.meta\.url/g, "")
      .match(FORBIDDEN_FIELD);
    if (restHit) out.add(`script names ${restHit[0]}`);
    return [...out];
  };

  it("setupFields touches only the setup fields type, files[].path, path and command", () => {
    expect(setupReaderProblems(readFileSync(SETUP_READER, "utf8"))).toEqual([]);
  });

  it("#1191 mutant: a setup reader that reads an evaluator field, an expected value or a download URL is caught", () => {
    const source = readFileSync(SETUP_READER, "utf8");
    const anchor = "  const downloads: string[] = [];";
    expect(source).toContain(anchor);
    const plant = (line: string) => source.replace(anchor, `${line}\n${anchor}`);
    // The evaluator field, as a property and as a computed key assembled from pieces.
    expect(
      setupReaderProblems(plant("  const e = (task as { evaluator?: unknown }).evaluator;")),
    ).toEqual(expect.arrayContaining(["reads field evaluator"]));
    expect(setupReaderProblems(plant('  const k = "eval" + "uator"; const e = task[k];'))).toEqual(
      expect.arrayContaining(["reads a computed field"]),
    );
    // Round 2 (the round-1 verifier's unreported variants), each one reported.
    const t = "(task as Record<string, unknown>)";
    const variants: [string, string][] = [
      [`  const e = ${t}["eval" + "uator"];`, "reads a computed field"],
      [`  const e = ${t}[\`eval\${"uator"}\`];`, "reads a computed field"],
      [`  const u = ${t}["u" + "rl"];`, "reads a computed field"],
      [
        '  const { ["eval" + "uator"]: e } = task as Record<string, unknown>;',
        "reads by destructuring",
      ],
      ["  const { related_apps: e } = task as Record<string, unknown>;", "reads by destructuring"],
      ['  const e = Reflect.get(task as object, "evaluator");', "reads every field"],
      ["  for (const k in task as object) void k;", "reads every field"],
      ["  leak(task);", "hands task data to leak"],
      // Round 3: the round-2 verifier's three unreported variants.
      ["  leak(0, task);", "hands task data to leak"],
      ["  const q = task; void q;", "aliases task data"],
      [
        '  const e = new Function("t", "return t." + "eva" + "luator")(task);',
        "builds code at run time",
      ],
    ];
    for (const [line, problem] of variants)
      expect(setupReaderProblems(plant(line)), line).toEqual(expect.arrayContaining([problem]));
    expect(
      setupReaderProblems(plant('  const x = (task as Record<string, unknown>)["expected"];')),
    ).toEqual(expect.arrayContaining(["reads field expected"]));
    // A download step's URL is not a field that says where the file is opened.
    expect(
      setupReaderProblems(
        source.replace(
          "downloads.push(guestPath(file.path));",
          "downloads.push(String(file.url));",
        ),
      ),
    ).toEqual(expect.arrayContaining(["reads field url"]));
    // Reading the whole configuration (every key) is refused too.
    expect(setupReaderProblems(plant("  const all = Object.keys(task);"))).toEqual(
      expect.arrayContaining(["reads every field"]),
    );
    // A second parse of the task file outside the reader.
    expect(
      setupReaderProblems(
        source.replace(
          "const raw = readFileSync(found[0] as string);",
          "const raw = readFileSync(found[0] as string);\n    const t = JSON.parse(raw.toString());",
        ),
      ),
    ).toEqual(expect.arrayContaining(["parses a task file outside setupFields"]));
  });

  it("#1197: independence scanner catches leak(0, (task)), const q = true && task, and other expression/call variants", () => {
    const source = readFileSync(SETUP_READER, "utf8");
    const anchor = "  const downloads: string[] = [];";
    const stepAnchor = "    const params = step.parameters;";
    expect(source).toContain(anchor);
    expect(source).toContain(stepAnchor);
    const plant = (line: string) => source.replace(anchor, `${line}\n${anchor}`);
    const plantInLoop = (line: string) => source.replace(stepAnchor, `${stepAnchor}\n${line}`);
    const variants: [string, string][] = [
      ["  leak(0, (task));", "hands task data to leak"],
      ["  const q = true && task; void q;", "aliases task data"],
      ["  const q = task ?? null; void q;", "aliases task data"],
      ["  leak (task);", "hands task data to leak"],
      [["  leak`$", "{task}`;"].join(""), "hands task data to leak"],
      ["  leak(f(0), task);", "hands task data to leak"],
    ];
    for (const [line, problem] of variants)
      expect(setupReaderProblems(plant(line)), line).toEqual(expect.arrayContaining([problem]));
    expect(
      setupReaderProblems(plantInLoop("    const q = step.parameters; void q;")),
      "alias of allowed member",
    ).toEqual(expect.arrayContaining(["aliases task data"]));
  });

  it("#1197 B5: union scanner retains all five legacy regex patterns plus iterator/every/arguments leaks", () => {
    const source = readFileSync(SETUP_READER, "utf8");
    const anchor = "  const downloads: string[] = [];";
    expect(source).toContain(anchor);
    const plant = (line: string) => source.replace(anchor, `${line}\n${anchor}`);
    const b5Cases: [string, string][] = [
      ["  [task].every(leak);", "[task].every(leak)"],
      ["  [task].every((t) => leak(t));", "[task].every((t) => leak(t))"],
      ["  [task][0];", "[task][0]"],
      [
        "  isObj(task) && [task][0].config.every(leak);",
        "isObj(task) && [task][0].config.every(leak)",
      ],
      ["  ({ every: leak, config: task }).every();", "({ every: leak, config: task }).every()"],
      ["  for (const s of task.config) leak(s);", "for-of alias on task.config"],
      ["  task.config.every(leak);", "task.config.every(leak)"],
      ["  leak(arguments[0]);", "leak(arguments[0])"],
    ];
    for (const [line, label] of b5Cases) {
      expect(setupReaderProblems(plant(line)).length, label).toBeGreaterThan(0);
    }
  });

  it("the recorded setup paths hold only the allowed fields, for every gate task, at the pinned task files", () => {
    const recorded = JSON.parse(readFileSync(SETUP_PATHS, "utf8")) as {
      osworldCommit: string;
      serverCwd: string;
      tasks: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(recorded).sort()).toEqual(["osworldCommit", "serverCwd", "tasks"]);
    const pinned = new Map<string, string>();
    for (const line of readFileSync(
      join(ROOT, "benchmark", "upstream", "osworld-office-v1", "tasks.jsonl"),
      "utf8",
    ).split("\n")) {
      if (line.trim() === "") continue;
      const row = JSON.parse(line) as { taskId: string; taskFileSha256: string };
      pinned.set(row.taskId, row.taskFileSha256);
    }
    const gateIds = (
      JSON.parse(readFileSync(join(ROOT, "src", "gate", "osworld-tasks.json"), "utf8")) as {
        tasks: { id: string; stateFile: string }[];
      }
    ).tasks
      .filter((t) => t.stateFile.startsWith("osworld/"))
      .map((t) => t.id);
    expect(Object.keys(recorded.tasks).sort()).toEqual([...gateIds].sort());
    for (const [id, t] of Object.entries(recorded.tasks)) {
      expect(Object.keys(t).sort(), id).toEqual(["downloads", "launch", "open", "taskFileSha256"]);
      // Recorded from the very task file the imported task set pins.
      expect(t.taskFileSha256, id).toBe(pinned.get(id));
      for (const p of [
        ...(t.downloads as string[]),
        ...(t.open === null ? [] : [t.open as string]),
      ])
        expect(p, id).toMatch(/^\/home\/user\/[^/]/);
      expect(JSON.stringify(t), id).not.toMatch(/https?:|evaluat|expected|cache/i);
    }
  });

  it("the capture reads no task configuration: standard library and its generated target table only", () => {
    const code = readFileSync(CAPTURE, "utf8");
    const imports = [
      ...code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w., ]+))/gm),
    ].map((m) => (m[1] ?? m[2]) as string);
    expect(imports.flatMap((i) => i.split(",").map((s) => s.trim()))).toEqual(
      expect.arrayContaining(["myco_document_targets"]),
    );
    for (const i of imports.flatMap((x) => x.split(",").map((s) => s.trim())))
      expect(["hashlib", "json", "os", "re", "myco_document_targets"], i).toContain(i);
    const body = code.replace(/"""[\s\S]*?"""/g, "").replace(/#.*$/gm, "");
    expect(body).not.toMatch(
      /desktop_env|evaluat|expected|getter|cloud_file|\bgold\b|result\.txt|task_config|example\[/i,
    );
    // The table it reads: guest paths under the user's home, "PROFILE", or None. Nothing else.
    const table = readFileSync(TARGETS, "utf8").replace(/"""[\s\S]*?"""/, "");
    for (const m of table.matchAll(/^\s+"([^"]+)": \((.*)\),$/gm)) {
      expect(m[1], "task id").toMatch(/^[0-9a-f-]{36}$/);
      expect(m[2], m[1]).toMatch(
        /^("\/home\/user\/[^"]+"|"PROFILE"), ("\/home\/user\/[^"]+"|None)$/,
      );
    }
  });
});
