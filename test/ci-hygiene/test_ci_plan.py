"""Tests for scripts/ci-plan.py and the targeted-CI wiring in ci.yml (test audit).

Run: python3 -m unittest discover -s test/ci-hygiene -v

Two halves:
  - the planner's decisions, one per path class, including every fail-safe route to `full`
  - the workflow: the five required check names exist unchanged, required jobs are never
    skipped at the job level, the secret scan is independent of the plan, and every
    required job falls back to the full suite when the plan job did not succeed.
"""

from __future__ import annotations

import importlib.util
import os
import re
import subprocess
import sys
import tempfile
import unittest

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(HERE))
SCRIPT = os.path.join(REPO_ROOT, "scripts", "ci-plan.py")
CI = os.path.join(REPO_ROOT, ".github", "workflows", "ci.yml")

spec = importlib.util.spec_from_file_location("ci_plan", SCRIPT)
assert spec and spec.loader
cp = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = cp
spec.loader.exec_module(cp)

# Branch protection on main requires exactly these. Renaming one leaves a required
# check pending forever, so a rename must fail here first.
REQUIRED = {
    "check (macos-latest)",
    "check (ubuntu-latest)",
    "myco-agent tests (ubuntu-latest)",
    "runtime guest agent tests (ubuntu-latest)",
    "secret scan (gitleaks)",
}

# The jobs that report `check (ubuntu-latest)` and `check (macos-latest)`. #757 split the
# macOS side: `check-macos-shard` runs `check`'s work in MACOS_SHARDS parts, and
# `check-macos` reports the required name from their result.
CHECK_JOBS = {"check", "check-macos"}
MACOS_SHARDS = 2
# #1011 (Tiffany's #838 decision, option a): the shards run on Intel `macos-15-intel`
# (`macos-13` is retired) for pull_request runs only (arm64 `macos-latest` capacity was
# short); every other event keeps `macos-latest`. The job names, and so the required
# `check (macos-latest)`, do not change.
MACOS_SHARD_RUNS_ON = "${{ github.event_name == 'pull_request' && 'macos-15-intel' || 'macos-latest' }}"
MACOS_SHARD_RUNNER_BY_EVENT = {"pull_request": "macos-15-intel", "push": "macos-latest", "workflow_dispatch": "macos-latest"}

# One directory-scanning guard test: the planner refuses to narrow when it can find none.
GUARD = {"test/guard.test.ts": 'readdirSync(join(ROOT, "src"), { recursive: true })'}

SOURCES = {
    **GUARD,
    "test/baseline/task-text.test.ts": 'readFileSync(join(process.cwd(), "docs/architecture/m1.md"))',
    "scripts/check-scorecard-links.py": "open('docs/eval-runbook.md')",
}


def pr(files, labels=(), title="", body=""):
    return cp.plan("pull_request", list(files), list(labels), title, body, SOURCES)


def with_guard(files, sources):
    return cp.plan("pull_request", list(files), [], "", "", {**GUARD, **sources})


def classify_reason(p):
    """The class named in a full-suite path-class reason, e.g. 'tier2'."""
    m = re.search(r"\((tier2|tooling|source|unknown)\)", " ".join(p.reasons))
    return m.group(1) if m else None


def tracked_files():
    out = subprocess.run(["git", "ls-files"], cwd=REPO_ROOT, check=True, capture_output=True, text=True)
    return out.stdout.splitlines()


class Decisions(unittest.TestCase):
    def test_docs_only_runs_smoke_and_doc_tests_only(self):
        p = pr(["docs/product/vision.md", "CHANGELOG.md"])
        self.assertEqual(p.mode, "docs")
        self.assertEqual(p.doc_tests, [])
        self.assertFalse(p.linux_path)
        self.assertFalse(p.m2)

    def test_a_doc_a_test_reads_pulls_that_test_in(self):
        p = pr(["docs/architecture/m1.md"])
        self.assertEqual(p.mode, "docs")
        self.assertEqual(p.doc_tests, ["test/baseline/task-text.test.ts"])

    def test_generic_doc_names_need_their_directory(self):
        # A nested README.md is named only when its directory is named too...
        sources = {"scripts/x.ts": 'join(dir, "README.md")'}
        p = with_guard(["docs/gate/README.md"], sources)
        self.assertEqual((p.mode, p.doc_tests), ("docs", []))
        sources = {"scripts/x.ts": 'join("docs", "gate", "README.md")'}
        self.assertEqual(with_guard(["docs/gate/README.md"], sources).mode, "full")
        # ...while the root README.md's full path is its basename, so naming it counts.
        sources = {"scripts/x.ts": 'join(dir, "README.md")'}
        self.assertEqual(with_guard(["README.md"], sources).mode, "full")

    def test_a_doc_a_script_names_only_by_basename_forces_full(self):
        # Verifier round 2 O7: with the basename branch gone, these dropped to `docs`.
        sources = {"scripts/x.ts": 'join(ROOT, "docs", "architecture", "runtime.md")'}
        p = with_guard(["docs/architecture/runtime.md"], sources)
        self.assertEqual(p.mode, "full")
        self.assertIn("scripts/x.ts", p.reasons[0])
        self.assertTrue(cp.names_doc("docs/architecture/runtime.md", 'join("docs", "architecture", "runtime.md")'))
        self.assertFalse(cp.names_doc("docs/architecture/runtime.md", 'join("docs", "architecture")'))

    def test_a_doc_a_script_reads_forces_full(self):
        self.assertEqual(pr(["docs/eval-runbook.md"]).mode, "full")

    def test_src_gate_is_tier2(self):
        p = pr(["src/gate/gate.ts"])
        self.assertEqual(p.mode, "full")
        self.assertIn("tier2", p.reasons[0])

    def test_all_of_src_benchmark_and_scripts_is_tier2(self):
        # Verifier round 1 D1: R1 evidence rules, gated rows, the gate's stdio entry, the
        # grader CLI, the M2 evidence gate and the run lock were all `targeted`.
        for f in (
            "src/benchmark/taskset-binding.ts",
            "src/benchmark/gated-rows.ts",
            "src/benchmark/grade/sheet.ts",
            "scripts/myco-gate.ts",
            "scripts/benchmark-grade.ts",
            "scripts/m2-evidence-check.ts",
            "scripts/new-script.ts",
            "src/baseline/sweep.ts",
        ):
            p = pr([f])
            self.assertEqual((p.mode, classify_reason(p)), ("full", "tier2"), f)

    def test_test_only_change_is_targeted_unless_a_guard_test(self):
        self.assertEqual(pr(["test/tasks/intent.test.ts"]).mode, "targeted")
        for f in (
            "test/gate/gate.test.ts",
            "test/integrity/isolation.test.ts",
            "test/benchmark/taskset.test.ts",
            "test/evidence.test.ts",
            "test/baseline/run-lock.test.ts",
            "test/baseline/spend-ceiling.test.ts",
            "test/baseline/secret-file.test.ts",
        ):
            self.assertEqual(pr([f]).mode, "full", f)

    def test_typescript_outside_the_allowlist_forces_full(self):
        # TypeScript outside test/ and viewer/test/ is never narrowed.
        for f in ("examples/x.ts", "x.ts", "viewer/e2e/viewer.pw.ts"):
            self.assertEqual((pr([f]).mode, cp.classify(f)), ("full", "unknown"), f)
        self.assertEqual(pr(["test/tasks/intent.test.ts"]).mode, "targeted")
        self.assertEqual(pr(["viewer/test/x.test.ts"]).mode, "targeted")

    def test_every_source_change_forces_full(self):
        # Verifier round 2 D7: guard tests scan src/ instead of importing it, so no
        # src/ or viewer/src/ change is narrowed, a new subtree or file included.
        for f in (
            "src/tasks/intent.ts",
            "src/baseline/hcu-shell/ledger.ts",
            "src/baseline/hcu-shell/zz-new.ts",
            "src/foundry/baseline/compare.ts",
            "src/newarea/x.ts",
            "src/x.ts",
            "src/x.json",
            "viewer/src/main.ts",
            "viewer/src/zz-new.tsx",
        ):
            p = pr([f])
            self.assertEqual((p.mode, classify_reason(p)), ("full", "source"), f)

    def test_viewer_non_typescript_forces_full(self):
        # vitest cannot see an html or css dependency.
        for f in ("viewer/index.html", "viewer/src/styles.css", "viewer/fixtures/head-to-head.json"):
            self.assertEqual(pr([f]).mode, "full", f)

    def test_workflow_and_tooling_changes_force_full(self):
        for f in (
            ".github/workflows/ci.yml",
            "package.json",
            "pnpm-lock.yaml",
            "vitest.config.ts",
            "tsconfig.json",
            "biome.json",
            "test/setup/yield-to-event-loop.ts",
            "scripts/ci-plan.py",
        ):
            self.assertEqual(pr([f]).mode, "full", f)

    def test_tier2_signals_force_full(self):
        t = "test/tasks/intent.test.ts"
        self.assertEqual(pr([t]).mode, "targeted")
        self.assertEqual(pr([t], labels=["tier-2"]).mode, "full")
        self.assertEqual(pr([t], labels=["full-ci"]).mode, "full")
        for body in ("Tier: 2", "**Tier 2**", "## Tier\nTier 2 (locks)", "- tier 2"):
            self.assertEqual(pr([t], body=body).mode, "full", body)
        self.assertEqual(pr([t], title="Tier 2: x").mode, "full")

    def test_tier1_body_stays_targeted(self):
        body = "Tier 1. A rewrite touching a guard's test would be Tier 2."
        self.assertEqual(pr(["test/tasks/intent.test.ts"], body=body).mode, "targeted")

    def test_tier2_machine_paths(self):
        for f in (
            "schemas/ledger-row.ts",
            "src/core/runner.ts",
            "src/win/agent-client.ts",
            "src/baseline/secret-file.ts",
            "src/baseline/sweep.ts",
            "scripts/spend-ceiling.ts",
            "agent/myco_agent/server.py",
            "runtime/crates/agent/src/main.rs",
            "foundry/hidden-commitment.json",
            "docs/research/experiments/x/report.json",
            "docs/m1-scorecard.md",
        ):
            self.assertEqual(pr([f]).mode, "full", f)

    def test_unknown_kinds_force_full(self):
        for f in ("tasks/todo-save.yaml", "scripts/vm-lock.sh", "test/fixtures/x.xlsx", "Makefile"):
            self.assertEqual(pr([f]).mode, "full", f)

    def test_non_pr_events_and_unknown_diffs_force_full(self):
        self.assertEqual(cp.plan("push", ["docs/a.md"], [], "", "", SOURCES).mode, "full")
        self.assertEqual(cp.plan("workflow_dispatch", ["docs/a.md"], [], "", "", SOURCES).mode, "full")
        self.assertEqual(cp.plan("pull_request", None, [], "", "", SOURCES).mode, "full")
        self.assertEqual(cp.plan("pull_request", [], [], "", "", SOURCES).mode, "full")
        many = [f"test/tasks/f{i}.test.ts" for i in range(cp.MAX_FILES + 1)]
        self.assertEqual(pr(many).mode, "full")
        self.assertEqual(pr(many[: cp.MAX_FILES]).mode, "targeted")

    def test_side_jobs_follow_their_paths(self):
        self.assertTrue(pr(["src/linux/calc.ts"]).linux_path)
        self.assertTrue(pr(["test/init/init.test.ts"]).linux_path)
        self.assertTrue(pr(["test/linux/x.test.ts"]).linux_path)
        self.assertFalse(pr(["test/tasks/intent.test.ts"]).linux_path)
        self.assertFalse(pr(["test/tasks/intent.test.ts"]).m2)
        # Full mode keeps every side job on (the job-level ifs read the mode too).
        self.assertTrue(pr(["scripts/m2-r1-dryrun.ts"]).m2)
        self.assertTrue(pr(["scripts/m2-r1-dryrun.ts"]).linux_path)
        # D6: the forked launcher test reruns in targeted mode when discovery changes.
        self.assertTrue(pr(["test/discovery/s0-live-launcher.test.ts"]).launcher)
        self.assertTrue(pr(["test/discovery/replay.test.ts"]).launcher)
        self.assertFalse(pr(["test/tasks/intent.test.ts"]).launcher)
        self.assertEqual(pr(["test/discovery/replay.test.ts"]).outputs()["launcher"], "true")
        self.assertEqual(pr(["test/tasks/intent.test.ts"]).outputs()["launcher"], "false")
        # src/discovery/ is source: full, which runs the launcher with `pnpm test`.
        self.assertEqual(pr(["src/discovery/decision.ts"]).mode, "full")
        # The launcher lists its run directory, so when it is a scanning test it always runs.
        sources = {cp.LAUNCHER_TEST: "readdirSync(runDir)"}
        p = with_guard(["test/tasks/intent.test.ts"], sources)
        self.assertEqual((p.mode, p.launcher), ("targeted", True))
        self.assertNotIn(cp.LAUNCHER_TEST, p.scanners)

    def test_bad_base_sha_means_unknown_diff(self):
        self.assertIsNone(cp.changed_files("", REPO_ROOT))
        self.assertIsNone(cp.changed_files("origin/main; rm -rf /", REPO_ROOT))

    def test_smoke_files_exist(self):
        for f in cp.SMOKE:
            self.assertTrue(os.path.isfile(os.path.join(REPO_ROOT, f)), f)

    def test_smoke_set_is_pinned_and_documented(self):
        # Verifier round 2 O9: dropping test/gate/gate.test.ts from SMOKE survived.
        self.assertEqual(cp.SMOKE, SMOKE_PINNED)
        with open(os.path.join(REPO_ROOT, "docs", "ci.md"), encoding="utf-8") as fh:
            text = fh.read()
        section = text.split("**Core smoke set**", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(tuple(re.findall(r"`(test/[^`]+)`", section)), SMOKE_PINNED)
        p = pr(["test/tasks/intent.test.ts"])
        self.assertEqual(p.outputs()["smoke"], " ".join(SMOKE_PINNED))


SMOKE_PINNED = (
    "test/claim-isolation.test.ts",
    "test/eval.test.ts",
    "test/evidence.test.ts",
    "test/faults.test.ts",
    "test/no-home-paths.test.ts",
    "test/recovery.test.ts",
    "test/runner.test.ts",
    "test/verify.test.ts",
    "test/baseline/import-graph.test.ts",
    "test/gate/gate.test.ts",
    "test/integrity/isolation.test.ts",
    "test/oracle-selftest/selftest.test.ts",
)


# Every file under these roots must force the full suite (the brief: gate, integrity,
# evidence, benchmark, m2, schemas, scripts and .github always run everything).
ALWAYS_FULL_ROOTS = (
    "src/gate/",
    "src/integrity/",
    "src/benchmark/",
    "src/m2/",
    "src/core/",
    "schemas/",
    "scripts/",
    ".github/",
    "agent/",
    "runtime/",
    "test/gate/",
    "test/integrity/",
    "test/benchmark/",
    "test/m2/",
)


class PathClassesAgainstTheRepo(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.files = tracked_files()

    def test_every_file_under_a_tier2_root_forces_full(self):
        bad = []
        for f in self.files:
            if f.startswith(ALWAYS_FULL_ROOTS) and cp.classify(f) not in ("tier2", "tooling"):
                bad.append(f)
        self.assertEqual(bad, [])
        # Probe a path that does not exist yet in each root, too.
        for root in ALWAYS_FULL_ROOTS:
            self.assertIn(cp.classify(root + "zz-new-file.ts"), ("tier2", "tooling"), root)

    def test_no_dead_prefixes(self):
        # Verifier round 1 D5: a prefix that matches no tracked file claims coverage it
        # does not give (src/pilot/, src/baseline/run-lock, ...).
        for name in ("TIER2", "TOOLING", "SOURCE", "NARROWABLE_TS", "LINUX_PATH", "M2", "LAUNCHER_PATHS", "SMOKE"):
            for prefix in getattr(cp, name):
                self.assertTrue(any(f.startswith(prefix) for f in self.files), f"{name}: {prefix}")
        self.assertIn(cp.LAUNCHER_TEST, self.files)

    def test_run_lock_and_spend_ceiling_modules_are_tier2(self):
        # The run lock lives in src/baseline/sweep.ts; the guard tests import it.
        seen = set()
        for test in ("test/baseline/run-lock.test.ts", "test/baseline/spend-ceiling.test.ts"):
            with open(os.path.join(REPO_ROOT, test), encoding="utf-8") as fh:
                text = fh.read()
            # Value imports only: `import type` pulls in no lock or ceiling code.
            for spec in re.findall(r"""^import\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']""", text, re.M | re.S):
                if spec.startswith("."):
                    target = os.path.normpath(os.path.join(os.path.dirname(test), spec))
                    if target.startswith(("src/", "scripts/")):
                        seen.add(target)
                        self.assertEqual(cp.classify(target), "tier2", f"{test} imports {target}")
            self.assertEqual(cp.classify(test), "tier2")
        self.assertEqual(seen, {"src/baseline/sweep.ts", "scripts/spend-ceiling.ts"})


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout


class ChangedFiles(unittest.TestCase):
    def test_a_move_out_of_a_tier2_path_lists_the_old_path(self):
        # Verifier round 1 M6: without --no-renames, a move out of src/gate/ would list
        # only the new (narrowable) path.
        with tempfile.TemporaryDirectory() as d:
            git(d, "init", "-q")
            git(d, "config", "user.email", "t@example.invalid")
            git(d, "config", "user.name", "t")
            os.makedirs(os.path.join(d, "src", "gate"))
            os.makedirs(os.path.join(d, "src", "tasks"))
            with open(os.path.join(d, "src", "gate", "cli.ts"), "w") as fh:
                fh.write("export const verdict = 'refuted';\n" * 20)
            git(d, "add", "-A")
            git(d, "commit", "-qm", "base")
            base = git(d, "rev-parse", "HEAD").strip()
            git(d, "mv", "src/gate/cli.ts", "src/tasks/cli.ts")
            git(d, "commit", "-qm", "move")
            files = cp.changed_files(base, d)
            self.assertIn("src/gate/cli.ts", files)
            self.assertIn("src/tasks/cli.ts", files)
            self.assertEqual(cp.plan("pull_request", files, [], "", "", {}).mode, "full")


class SpawnedDependencies(unittest.TestCase):
    """Verifier round 1 D2: a test that runs a script as a subprocess is invisible to
    vitest's import graph, so a change it alone covers must force the full suite."""

    # src/ is always full now, so the narrowable files these rules guard are test helpers.
    SOURCES = {
        **GUARD,
        "scripts/run-thing.ts": 'import { go } from "../test/tasks/runner.ts";\ngo();\n',
        "test/tasks/runner.ts": 'import { helper } from "./helper.ts";\nexport const go = helper;\n',
        "test/tasks/helper.ts": "export const helper = () => 1;\n",
        "test/tasks/spawned.ts": "console.log(1);\n",
        "test/tasks/plain.ts": "export const plain = 1;\n",
        "test/tasks/spawn.test.ts": 'spawnSync("tsx", [join(ROOT, "test", "tasks", "spawned.ts")]);\n',
        "test/tasks/plain.test.ts": 'import { plain } from "./plain.ts";\n',
    }

    def plan(self, files):
        return cp.plan("pull_request", files, [], "", "", self.SOURCES)

    def test_a_module_a_script_imports_transitively_forces_full(self):
        for f in ("test/tasks/runner.ts", "test/tasks/helper.ts"):
            p = self.plan([f])
            self.assertEqual(p.mode, "full", f)
            self.assertIn("spawned script", p.reasons[0])
            self.assertIn("scripts/run-thing.ts", p.reasons[0])

    def test_a_file_a_test_names_outside_an_import_forces_full(self):
        p = self.plan(["test/tasks/spawned.ts"])
        self.assertEqual(p.mode, "full")
        self.assertIn("test/tasks/spawn.test.ts", p.reasons[0])

    def test_a_deleted_file_a_test_still_names_forces_full(self):
        sources = {k: v for k, v in self.SOURCES.items() if k != "test/tasks/spawned.ts"}
        self.assertEqual(cp.plan("pull_request", ["test/tasks/spawned.ts"], [], "", "", sources).mode, "full")

    def test_a_module_only_imported_stays_targeted(self):
        self.assertEqual(self.plan(["test/tasks/plain.ts"]).mode, "targeted")
        self.assertEqual(self.plan(["test/tasks/plain.test.ts"]).mode, "targeted")

    def test_import_specifiers_resolve_like_node(self):
        files = {"src/a/b.ts", "src/a/index.ts", "src/c.ts"}
        self.assertEqual(cp.resolve_import("src/x/y.ts", "../a/b.js", files), "src/a/b.ts")
        self.assertEqual(cp.resolve_import("src/x/y.ts", "../a/b.ts", files), "src/a/b.ts")
        self.assertEqual(cp.resolve_import("src/x/y.ts", "../a", files), "src/a/index.ts")
        self.assertEqual(cp.resolve_import("src/x/y.ts", "../c", files), "src/c.ts")
        self.assertIsNone(cp.resolve_import("src/x/y.ts", "node:fs", files))

    def test_the_real_gate_cli_false_verified_mutation_is_full(self):
        # The verifier's proof: a false VERIFIED in scripts/myco-gate.ts was `targeted`,
        # and `vitest run --changed` found no tests.
        srcs = cp.read_sources(REPO_ROOT)
        self.assertEqual(cp.plan("pull_request", ["scripts/myco-gate.ts"], [], "", "", srcs).mode, "full")

    def test_every_src_module_a_real_script_imports_is_reached(self):
        srcs = cp.read_sources(REPO_ROOT)
        reach = cp.spawn_reach(srcs)
        direct = set()
        for path, text in srcs.items():
            if path.startswith("scripts/") and path.endswith(".ts"):
                for m in cp.IMPORT_SPEC.finditer(text):
                    dep = cp.resolve_import(path, m.group(3), set(srcs))
                    if dep:
                        direct.add(dep)
        self.assertTrue(any(d.startswith("src/") for d in direct))
        self.assertEqual(sorted(direct - set(reach)), [])
        for dep in sorted(direct):
            self.assertEqual(cp.plan("pull_request", [dep], [], "", "", srcs).mode, "full", dep)


# Directory-scanning guards that must run on every PR, whatever it changes. Each reads a
# tree (src/, test/, docs/, the git index) instead of importing what it checks.
REPO_GUARDS = (
    "test/baseline/hcu-shell/import-boundary.test.ts",  # hcu+shell arm never reaches grader code
    "test/foundry/split.test.ts",  # EF-002: nothing outside the hidden roots imports them
    "test/foundry/hidden-split.test.ts",
    "test/baseline/instruction-required.test.ts",
    "test/baseline/probe-directory.test.ts",
    "test/benchmark/independence.test.ts",  # grader independence
    "test/no-home-paths.test.ts",
    "test/claim-isolation.test.ts",
    "test/baseline/secret-file.test.ts",
    "test/sai/harness.test.ts",
)

# The verifier's own detector, written independently of scripts/ci-plan.py SCAN_API.
DIRECT_SCAN = re.compile(r"readdirSync|readdir\(|globSync|opendirSync|ls-files|os\.walk|os\.listdir")


class DirectoryScanningGuards(unittest.TestCase):
    """Verifier round 2 D7: a grader-independence violation passed targeted CI, because the
    guard scans a directory and never imports the module it guards."""

    @classmethod
    def setUpClass(cls):
        cls.srcs = cp.read_sources(REPO_ROOT)
        cls.files = tracked_files()
        cls.scanners = set(cp.scanning_tests(cls.srcs))
        # Probe paths built at run time, so no source names them (naming one forces full).
        tag = "zz" + "probe" + str(os.getpid())
        cls.new_test = f"test/tasks/{tag}.test.ts"
        cls.new_doc = f"docs/{tag}.md"

    def real(self, files):
        return cp.plan("pull_request", files, [], "", "", self.srcs)

    def test_the_three_d7_probes_run_the_full_suite(self):
        # 1. ledger.ts imports knownTaskSet (TIF-267 grader code); 2. a new hcu-shell file
        # imports src/tasks/intent.ts; 3. compare.ts re-exports the blind oracle.
        for files in (
            ["src/baseline/hcu-shell/ledger.ts"],
            ["src/baseline/hcu-shell/peek.ts"],
            ["src/foundry/baseline/compare.ts"],
            ["src/baseline/hcu-shell/ledger.ts", "docs/product/vision.md"],
        ):
            p = self.real(files)
            self.assertEqual(p.mode, "full", files)
            self.assertIn("(source)", p.reasons[0], files)

    def test_every_tracked_source_file_runs_the_full_suite(self):
        bad = [f for f in self.files if f.startswith(("src/", "viewer/src/")) and cp.classify(f) not in ("tier2", "source")]
        self.assertEqual(bad, [])

    def test_repo_guards_are_found_and_their_changes_are_tier2(self):
        for g in REPO_GUARDS:
            self.assertIn(g, self.files, g)
            self.assertTrue(g in self.scanners or g in cp.SMOKE, g)
        for g in REPO_GUARDS[:8]:
            self.assertEqual(cp.classify(g), "tier2", g)

    def test_every_test_that_lists_a_directory_is_a_scanner(self):
        # Kills a narrowed SCAN_API: every test file that directly lists a directory, by
        # an independent detector, must be selected.
        direct = [
            f
            for f, text in self.srcs.items()
            if cp.is_test_file(f) and cp.TEST_FILE.search(f) and DIRECT_SCAN.search(text)
        ]
        self.assertGreater(len(direct), 15)
        self.assertEqual(sorted(set(direct) - self.scanners), [])

    def test_a_test_only_change_runs_every_scanning_guard(self):
        p = self.real([self.new_test])
        self.assertEqual(p.mode, "targeted", p.reasons)
        ran = set(cp.SMOKE) | set(p.scanners) | ({cp.LAUNCHER_TEST} if p.launcher else set())
        self.assertEqual(sorted(self.scanners - ran), [])
        for g in REPO_GUARDS:
            self.assertIn(g, ran, g)
        self.assertEqual(p.outputs()["scanners"], " ".join(p.scanners))

    def test_a_docs_only_change_runs_every_scanning_guard(self):
        p = self.real([self.new_doc])
        self.assertEqual(p.mode, "docs", p.reasons)
        ran = set(cp.SMOKE) | set(p.scanners)
        for g in REPO_GUARDS:
            self.assertIn(g, ran, g)

    def test_scanners_are_found_through_imports_and_spawned_scripts(self):
        sources = {
            "test/a.test.ts": 'import { list } from "./helpers/list.ts";\n',
            "test/helpers/list.ts": 'export const list = (d) => fs.readdirSync(d);\n',
            "test/b.test.ts": 'spawnSync("python3", [join(ROOT, "scripts", "scan-docs.py")]);\n',
            "scripts/scan-docs.py": "for root, _, names in os.walk('docs'): pass\n",
            "test/c.test.ts": 'execFileSync("git", ["ls-files", "-z"]);\n',
            "test/d.test.ts": 'import { x } from "../src/x.ts";\n',
            "src/x.ts": 'export const x = globSync("**/*.ts");\n',
            "test/e.test.ts": 'import { plain } from "./plain.ts";\n',
            "test/plain.ts": "export const plain = 1;\n",
            "viewer/test/f.test.ts": 'await readdir(folder, { withFileTypes: true });\n',
            "test/helpers/list.test.helper.ts": "readdirSync(x)\n",
        }
        self.assertEqual(
            cp.scanning_tests(sources),
            ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts", "test/d.test.ts", "viewer/test/f.test.ts"],
        )
        p = cp.plan("pull_request", ["test/e.test.ts"], [], "", "", sources)
        self.assertEqual(p.mode, "targeted")
        self.assertEqual(p.scanners, ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts", "test/d.test.ts", "viewer/test/f.test.ts"])
        p = cp.plan("pull_request", ["docs/zz.md"], [], "", "", sources)
        self.assertEqual((p.mode, len(p.scanners)), ("docs", 5))

    def test_docs_a_source_names_only_by_basename_run_the_full_suite(self):
        # Verifier round 2 O7, against the real repo.
        for doc in (
            "docs/architecture/m2-fault-classes.md",
            "docs/architecture/runtime.md",
            "docs/env/vm-toolchain/README.md",
            "viewer/DEVIATIONS.md",
        ):
            self.assertIn(doc, self.files, doc)
            self.assertEqual(self.real([doc]).mode, "full", doc)

    def test_no_readable_test_sources_runs_the_full_suite(self):
        for sources in ({}, None, {"scripts/x.ts": "x"}):
            p = cp.plan("pull_request", ["docs/zz.md"], [], "", "", sources)
            self.assertEqual(p.mode, "full", sources)
            self.assertIn("no test sources", p.reasons[0])


class Sources(unittest.TestCase):
    def test_read_sources_covers_viewer_agent_and_runtime(self):
        srcs = cp.read_sources(REPO_ROOT)
        for prefix in ("viewer/test/", "viewer/src/", "agent/", "runtime/", "scripts/", "src/", "test/"):
            self.assertTrue(any(k.startswith(prefix) for k in srcs), prefix)
        self.assertIn("package.json", srcs)
        self.assertFalse(any("node_modules" in k for k in srcs))

    def test_a_viewer_test_that_reads_a_doc_is_a_doc_test(self):
        sources = {"viewer/test/loaders.test.ts": 'readFileSync("docs/viewer/guide.md")'}
        p = cp.plan("pull_request", ["docs/viewer/guide.md"], [], "", "", sources)
        self.assertEqual((p.mode, p.doc_tests), ("docs", ["viewer/test/loaders.test.ts"]))

    def test_the_planner_naming_a_doc_does_not_force_full(self):
        # Round 1 nit: the planner's own docstring made README.md "named by a script".
        sources = {cp.SELF: "README.md CONTRIBUTING.md docs/x/guide.md"}
        self.assertEqual(with_guard(["docs/x/guide.md"], sources).mode, "docs")
        sources["scripts/other.py"] = "docs/x/guide.md"
        self.assertEqual(with_guard(["docs/x/guide.md"], sources).mode, "full")


def draft(files, sources=None, labels=(), title="", body="", event="pull_request"):
    srcs = {**GUARD, **SAFE, **(sources or {})}
    return cp.plan(event, list(files), list(labels), title, body, srcs, draft=True)


SAFE = {"test/gate/g.test.ts": "it('x')"}


class AffectedMode(unittest.TestCase):
    """CI speed (#678): a draft PR runs `affected` unless it touches CI tooling, carries
    `full-ci`, or its diff cannot be read. Outside a draft, nothing changes."""

    def test_a_draft_is_affected_whatever_its_tier(self):
        for files in (
            ["src/watch/server.ts"],
            ["viewer/src/app.tsx", "test/watch/x.test.ts", "docs/x.md"],
            ["src/gate/gate.ts"],
            ["src/benchmark/check.ts", "test/benchmark/x.test.ts"],
            ["scripts/x.ts"],
            ["schemas/x.json"],
            ["agent/myco_agent/x.py"],
            ["fixtures/a.json"],
            ["docs/product/vision.md"],
            ["test/tasks/intent.test.ts"],
        ):
            p = draft(files)
            self.assertEqual(p.mode, "affected", files)
            self.assertIn("required check jobs are skipped", p.reasons[0])
        for kw in ({"labels": ["tier-2"]}, {"body": "Tier: 2"}, {"title": "Tier 2: x"}):
            self.assertEqual(draft(["src/watch/server.ts"], **kw).mode, "affected", kw)

    def test_the_same_changes_outside_a_draft_are_unchanged(self):
        srcs = {**GUARD, **SAFE}
        p = cp.plan("pull_request", ["src/watch/server.ts"], [], "", "", srcs)
        self.assertEqual((p.mode, classify_reason(p)), ("full", "source"))
        self.assertEqual(cp.plan("pull_request", ["src/gate/gate.ts"], [], "", "", srcs).mode, "full")
        self.assertEqual(cp.plan("pull_request", ["test/tasks/intent.test.ts"], [], "", "", srcs).mode, "targeted")
        self.assertEqual(cp.plan("pull_request", ["test/x.test.ts"], ["tier-2"], "", "", srcs).mode, "full")

    def test_tooling_full_ci_unknown_diffs_and_non_pr_events_stay_full_in_a_draft(self):
        for files in (
            ["src/watch/server.ts", ".github/workflows/ci.yml"],
            ["src/watch/server.ts", "package.json"],
            ["pnpm-lock.yaml"],
            ["vitest.config.ts"],
            ["tsconfig.json"],
            ["biome.json"],
            ["test/setup/yield-to-event-loop.ts"],
            ["test/ci-hygiene/test_ci_plan.py"],
            [".githooks/pre-commit"],
            [f"src/f{i}.ts" for i in range(cp.MAX_FILES + 1)],
            [],
        ):
            p = draft(files)
            self.assertEqual(p.mode, "full", files[:2])
        self.assertEqual(draft(["src/watch/server.ts"], labels=["full-ci"]).mode, "full")
        self.assertEqual(draft(["src/watch/server.ts"], event="push").mode, "full")
        self.assertEqual(cp.plan("pull_request", None, [], "", "", GUARD, draft=True).mode, "full")
        self.assertEqual(cp.plan("pull_request", ["src/a.ts"], [], "", "", {"src/a.ts": ""}, draft=True).mode, "full")

    def test_a_spawned_script_or_a_doc_a_script_reads_pulls_in_its_tests(self):
        # Outside a draft these force full; in a draft the tests that spawn the script run.
        sources = {
            "scripts/check-doc.ts": 'readFileSync(join(ROOT, "docs", "eval-runbook.md"))',
            "test/check-doc.test.ts": 'spawnSync("tsx", [join(ROOT, "scripts", "check-doc.ts")])',
        }
        p = draft(["docs/eval-runbook.md"], sources)
        self.assertEqual(p.mode, "affected")
        self.assertIn("test/check-doc.test.ts", p.related)
        p = draft(["scripts/check-doc.ts"], sources)
        self.assertIn("test/check-doc.test.ts", p.related)

    def test_too_many_related_tests_runs_the_whole_suite_still_affected(self):
        sources = {
            f"test/w/t{i}.test.ts": 'import { s } from "../../src/watch/s.ts";' for i in range(cp.AFFECTED_MAX_TESTS + 1)
        }
        sources["src/watch/s.ts"] = "export const s = 1;"
        p = draft(["src/watch/s.ts"], sources)
        self.assertEqual((p.mode, p.affected_all), ("affected", True))
        self.assertEqual(p.outputs()["affected_all"], "true")
        self.assertIn("whole suite", p.reasons[0])
        sources.pop("test/w/t0.test.ts")
        p = draft(["src/watch/s.ts"], sources)
        self.assertEqual((p.mode, p.affected_all), ("affected", False))
        self.assertEqual(len(p.related), cp.AFFECTED_MAX_TESTS)
        # Every other mode leaves it off.
        self.assertEqual(pr(["docs/product/vision.md"]).outputs()["affected_all"], "false")

    def test_affected_lists_related_safety_and_direct_scanners(self):
        sources = {
            "src/watch/s.ts": "export const s = 1;",
            "test/watch/s.test.ts": 'import { s } from "../../src/watch/s.ts";',
            "test/other.test.ts": "it('y')",
        }
        p = draft(["src/watch/s.ts"], sources)
        self.assertEqual(p.related, ["test/watch/s.test.ts"])
        self.assertIn("test/gate/g.test.ts", p.safety)
        self.assertIn("test/guard.test.ts", p.scanners)
        self.assertNotIn("test/other.test.ts", p.related + p.safety + p.scanners)

    def test_affected_scanners_do_not_follow_product_source_but_narrow_modes_do(self):
        # A test that reaches readdir only through a product module is a scanner for the
        # required-check modes (unchanged), not for affected (never merged on).
        sources = {
            "src/runs/list.ts": "export const l = (d) => readdirSync(d);",
            "test/runs/list.test.ts": 'import { l } from "../../src/runs/list.ts";',
            "test/helper.ts": "export const h = () => readdirSync(ROOT);",
            "test/via-helper.test.ts": 'import { h } from "./helper.ts";',
        }
        srcs = {**GUARD, **SAFE, **sources}
        full_set = cp.scanning_tests(srcs)
        direct = cp.scanning_tests(srcs, through_source=False)
        self.assertIn("test/runs/list.test.ts", full_set)
        self.assertNotIn("test/runs/list.test.ts", direct)
        for f in ("test/via-helper.test.ts", "test/guard.test.ts"):
            self.assertIn(f, direct)
        self.assertIn("test/runs/list.test.ts", with_guard(["test/z.test.ts"], {**sources, "test/z.test.ts": ""}).scanners)
        # ...and the draft plan itself uses the direct set.
        p = draft(["src/other.ts"], {**sources, "src/other.ts": ""})
        self.assertEqual(p.mode, "affected")
        self.assertNotIn("test/runs/list.test.ts", p.scanners)
        self.assertIn("test/via-helper.test.ts", p.scanners)

    def test_the_real_repo_guards_are_direct_scanners(self):
        # The pinned repo guards (REPO_GUARDS) scan the repo themselves, so affected mode runs
        # them too; and so does every test that lists a directory itself (independent detector).
        srcs = cp.read_sources(REPO_ROOT)
        direct = set(cp.scanning_tests(srcs, through_source=False))
        for f in REPO_GUARDS:
            self.assertTrue(f in direct or f in cp.SMOKE, f)
        listing = {f for f, text in srcs.items() if cp.is_test(f) and DIRECT_SCAN.search(text)}
        self.assertEqual(listing - direct, set())


class RelatedTests(unittest.TestCase):
    def rel(self, changed, sources):
        return cp.related_tests(changed, sources)

    def test_import_chains_are_followed(self):
        sources = {
            "src/a.ts": "export const a = 1;",
            "src/b.ts": 'import { a } from "./a.ts";',
            "src/c.ts": 'export * from "./b.js";',
            "test/c.test.ts": 'const { c } = await import("../src/c.ts");',
            "test/x.test.ts": "it('x')",
        }
        self.assertEqual(self.rel(["src/a.ts"], sources), ["test/c.test.ts"])

    def test_a_test_spawning_a_script_that_imports_the_change_is_found(self):
        sources = {
            "src/a.ts": "export const a = 1;",
            "scripts/run-a.ts": 'import { a } from "../src/a.ts";',
            "test/spawn.test.ts": 'spawnSync("tsx", [join(ROOT, "scripts", "run-a.ts")]);',
        }
        self.assertEqual(self.rel(["src/a.ts"], sources), ["test/spawn.test.ts"])

    def test_a_child_helper_named_from_its_own_directory_is_found(self):
        sources = {
            "src/a.ts": "export const a = 1;",
            "test/gate/child.ts": 'import { a } from "../../src/a.ts";',
            "test/gate/fifo.test.ts": 'fork(join(__dirname, "child.ts"));',
        }
        self.assertEqual(self.rel(["src/a.ts"], sources), ["test/gate/fifo.test.ts"])

    def test_source_comments_naming_a_file_add_nothing(self):
        # A product module mentioning another in a comment is not a spawn; following it
        # pulled 287 of 318 test files into one draft run.
        sources = {
            "src/watch/demo.ts": "export const d = 1;",
            "src/gate/multi.ts": "// like src/watch/demo.ts, but\nexport const m = 2;",
            "test/gate/multi.test.ts": 'import { m } from "../../src/gate/multi.ts";',
        }
        self.assertEqual(self.rel(["src/watch/demo.ts"], sources), [])
        # ...but a product module naming a script is a spawn.
        sources = {
            "scripts/tool.sh": "echo hi",
            "src/run.ts": 'spawn(join(ROOT, "scripts", "tool.sh"));',
            "test/run.test.ts": 'import { r } from "../src/run.ts";',
        }
        self.assertEqual(self.rel(["scripts/tool.sh"], sources), ["test/run.test.ts"])

    def test_a_bare_file_name_from_another_directory_needs_its_directory(self):
        sources = {
            "src/pilot/runner.ts": "export const r = 1;",
            "test/a.test.ts": 'expect(log).toContain("runner.ts")',
            "test/b.test.ts": 'readFileSync(join(ROOT, "src", "pilot", "runner.ts"))',
        }
        self.assertEqual(self.rel(["src/pilot/runner.ts"], sources), ["test/b.test.ts"])

    def test_tests_are_leaves(self):
        # A guard test naming another test file does not pull in what imports that guard.
        sources = {
            "src/a.ts": "export const a = 1;",
            "test/a.test.ts": 'import { a } from "../src/a.ts";',
            "test/list.test.ts": 'const ALL = ["test/a.test.ts"];',
            "test/helper.ts": 'export const files = ["test/list.test.ts"];',
            "test/z.test.ts": 'import { files } from "./helper.ts";',
        }
        self.assertEqual(self.rel(["src/a.ts"], sources), ["test/a.test.ts"])
        # A changed test is still a start point.
        self.assertIn("test/a.test.ts", self.rel(["test/a.test.ts"], sources))

    def test_real_repo_draft_examples_stay_narrow(self):
        srcs = cp.read_sources(REPO_ROOT)
        # runner.ts: 51 is honest (#798 D1, #1006): each test loads the runner via src/ or scripts/ (test/proof/* via cli.ts -> from-pilot.ts -> SIMULATED_FILE); blanking every test helper only reaches 48.
        caps = {"src/watch/server.ts": 40, "src/pilot/runner.ts": 60, "src/recording/compile.ts": 40}
        for f, cap in caps.items():
            if f in srcs:
                n = len(cp.related_tests([f], srcs))
                self.assertLessEqual(n, cap, f)


class SafetySet(unittest.TestCase):
    """#678 / approved audit: gate integrity, R5 oracle mutation, fault injection and
    security tests run in every narrow mode."""

    def test_every_narrow_mode_lists_the_safety_set(self):
        sources = {**SAFE, "test/watch/server-security.test.ts": ""}
        for p in (with_guard(["docs/product/vision.md"], sources), with_guard(["test/tasks/intent.test.ts"], sources), draft(["src/watch/server.ts"], sources)):
            self.assertIn(p.mode, ("docs", "targeted", "affected"))
            self.assertIn("test/gate/g.test.ts", p.safety, p.mode)
            self.assertIn("test/watch/server-security.test.ts", p.safety, p.mode)
            self.assertIn(" test/gate/g.test.ts", " " + p.outputs()["safety"])

    def test_a_new_safety_test_joins_by_its_name(self):
        for name in ("test/x/forged-claim.test.ts", "test/x/secret-scan.test.ts", "test/y/fault-z.test.ts", "test/z/token-leak.test.ts", "viewer/test/sandbox.test.tsx"):
            self.assertIn(name, cp.safety_tests({name: ""}), name)
        self.assertEqual(cp.safety_tests({"test/x/plain.test.ts": "", "test/gate/helpers.ts": ""}), [])

    def test_the_real_safety_set(self):
        tracked = set(tracked_files())
        for prefix in cp.SAFETY_DIRS:
            self.assertTrue(any(f.startswith(prefix) and cp.is_test(f) for f in tracked), prefix)
        for f in cp.SAFETY_FILES:
            self.assertIn(f, tracked, f)
        got = set(cp.safety_tests(cp.read_sources(REPO_ROOT)))
        # Every gate, R5, fault and security test in the repo today.
        must = {
            "test/gate/gate.test.ts",
            "test/gate/security-review.test.ts",
            "test/gate/caller-isolation.test.ts",
            "test/integrity/isolation.test.ts",
            "test/oracle-selftest/selftest.test.ts",
            "test/agent-checks/propose.test.ts",
            "test/agent-checks/predictable-selftest.test.ts",
            "test/fault-classes/injection.test.ts",
            "test/fault-classes/tamper.test.ts",
            "test/faults.test.ts",
            "test/foundry/faults.test.ts",
            "test/foundry/guard.test.ts",
            "test/baseline/secret-file.test.ts",
            "test/plugins/sandbox.test.ts",
            "test/watch/server-security.test.ts",
            "test/export-guard/seal.test.ts",
        }
        self.assertEqual(must - got, set())

    def test_the_safety_set_is_documented(self):
        with open(os.path.join(REPO_ROOT, "docs", "ci.md"), encoding="utf-8") as fh:
            doc = fh.read()
        for entry in cp.SAFETY_DIRS + cp.SAFETY_FILES:
            self.assertTrue(f"`{entry}`" in doc, entry)


class NoMacosPlanOutput(unittest.TestCase):
    def test_the_plan_has_no_macos_output(self):
        # #678 macOS queue relief: no PR job reads a macOS flag from the plan any more; the
        # non-required macOS jobs run in macos-post-merge.yml, outside the plan.
        for p in (with_guard(["agent/myco_agent/x.py"], {}), cp.plan("push", ["src/a.ts"], [], "", "", GUARD)):
            self.assertFalse(any("macos" in k for k in p.outputs()), p.outputs())
        self.assertFalse(hasattr(cp, "AGENT_MACOS_PATHS"))


class DraftFlag(unittest.TestCase):
    def run_main(self, *extra, env=None):
        out = subprocess.run(
            [sys.executable, SCRIPT, "--event", "pull_request", "--files", "src/watch/server.ts", *extra],
            cwd=REPO_ROOT,
            env={"PATH": os.environ.get("PATH", ""), **(env or {})},
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        return dict(line.split("=", 1) for line in out.splitlines() if "=" in line)

    def test_only_exactly_true_is_a_draft(self):
        self.assertEqual(self.run_main("--draft", "true")["mode"], "affected")
        self.assertEqual(self.run_main(env={"PR_DRAFT": "true"})["mode"], "affected")
        for value in ("false", "", "True", "1", "yes", "true "):
            self.assertEqual(self.run_main("--draft", value)["mode"], "full", value)
        self.assertEqual(self.run_main()["mode"], "full")


# A small evaluator for the GitHub expression subset ci.yml uses in `if:` (contexts,
# string literals, == != ! && || and parentheses, cancelled()). Anything else raises, so
# a condition the tests cannot evaluate fails loudly instead of passing unchecked.
EXPR_TOKEN = re.compile(r"\s*(\$\{\{|\}\}|==|!=|&&|\|\||!|\(|\)|'[^']*'|[A-Za-z_][\w.\-]*(?:\(\))?)")


def gh_eval(expr, ctx):
    """Whether `expr` is truthy, as GitHub decides an `if:`."""
    v = gh_value(expr, ctx)
    return v not in ("", None, False)


def gh_value(expr, ctx):
    """The value of `expr` (a string or a bool), as GitHub computes a `runs-on` (#1011)."""
    toks, pos = [], 0
    expr = expr.strip()
    while pos < len(expr):
        m = EXPR_TOKEN.match(expr, pos)
        if not m:
            raise ValueError(f"cannot tokenize {expr[pos:]!r}")
        toks.append(m.group(1))
        pos = m.end()
        while pos < len(expr) and expr[pos].isspace():
            pos += 1
    toks = [t for t in toks if t not in ("${{", "}}")]
    i = 0

    def peek():
        return toks[i] if i < len(toks) else None

    def take():
        nonlocal i
        i += 1
        return toks[i - 1]

    def truthy(v):
        return v not in ("", None, False)

    def primary():
        t = take()
        if t == "(":
            v = orexpr()
            if take() != ")":
                raise ValueError("expected )")
            return v
        if t == "!":
            return not truthy(primary())
        if t.startswith("'"):
            return t[1:-1]
        if t == "cancelled()":
            return ctx.get("cancelled", False)
        if t.endswith("()"):
            raise ValueError(f"unsupported function {t}")
        if t in ctx:
            return ctx[t]
        if t.startswith(("env.", "needs.", "github.", "matrix.")):
            return ""
        raise ValueError(f"unknown token {t}")

    def cmp():
        left = primary()
        while peek() in ("==", "!="):
            op, right = take(), primary()
            eq = str(left).lower() == str(right).lower()
            left = eq if op == "==" else not eq
        return left

    def andexpr():
        left = cmp()
        while peek() == "&&":
            take()
            right = cmp()
            left = right if truthy(left) else left
        return left

    def orexpr():
        left = andexpr()
        while peek() == "||":
            take()
            right = andexpr()
            left = left if truthy(left) else right
        return left

    v = orexpr()
    if i != len(toks):
        raise ValueError(f"trailing tokens in {expr!r}")
    return v


class UniqueKeyLoader(yaml.SafeLoader):
    """SafeLoader that refuses a repeated mapping key. PyYAML keeps the last value of a
    repeated key, so a second `if:` or `defaults:` would otherwise hide one of the two
    from every pin here (round 2, mutant C5)."""


def _unique_mapping(loader, node, deep=False):
    keys = set()
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in keys:
            raise yaml.constructor.ConstructorError(None, None, f"repeated key {key!r}", key_node.start_mark)
        keys.add(key)
    return loader.construct_mapping(node, deep)


UniqueKeyLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _unique_mapping)


def load_workflow(path):
    with open(path, encoding="utf-8") as fh:
        return yaml.load(fh, Loader=UniqueKeyLoader)  # noqa: S506 - a SafeLoader subclass


# The shell GitHub runs a `run` step under on Linux and macOS runners when neither the step,
# the job nor the workflow declares one: `bash -e {0}`, with NO pipefail (the job logs print
# `shell: /bin/bash -e {0}`), so `cmd | tee log` exits with tee's status, not cmd's
# (verifier round 2 B1). Only a declared `shell: bash` gets `-o pipefail`.
GH_DEFAULT_SHELL = "bash -e {0}"
GH_NAMED_SHELLS = {"bash": "bash --noprofile --norc -eo pipefail {0}", "sh": "sh -e {0}"}


def shell_argv(shell, script):
    """The command GitHub runs for a step whose resolved `shell` is `shell` (verifier D1).

    A custom shell is a template with `{0}` for the script file, as on GitHub. Anything
    else (pwsh, python, a template without `{0}`) is refused, so a step is never run here
    under a shell it does not declare.
    """
    template = GH_NAMED_SHELLS.get(shell, shell)
    argv = template.split()
    if "{0}" not in argv:
        raise ValueError(f"unsupported step shell {shell!r}")
    return [script if a == "{0}" else a for a in argv]


def declared_shell(doc, job, step):
    """A step's shell as GitHub resolves it: the step's, the job's default, the workflow's."""
    for scope in (step, (job.get("defaults") or {}).get("run") or {}, (doc.get("defaults") or {}).get("run") or {}):
        if "shell" in scope:
            return scope["shell"]
    return GH_DEFAULT_SHELL


def run_step(step, env, cwd=None, shell=None):
    """Run a step's `run` under its declared shell (GitHub's default when it declares
    none) with stub env; return GITHUB_ENV. Pass `shell` to apply job or workflow defaults
    (declared_shell)."""
    with tempfile.TemporaryDirectory() as d:
        gh_env = os.path.join(d, "github_env")
        open(gh_env, "w").close()
        script = os.path.join(d, "step.sh")
        with open(script, "w", encoding="utf-8") as fh:
            fh.write(step["run"])
        full_env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GITHUB_ENV": gh_env, **env}
        argv = shell_argv(shell or step.get("shell", GH_DEFAULT_SHELL), script)
        subprocess.run(argv, env=full_env, cwd=cwd or d, check=True, capture_output=True)
        with open(gh_env, encoding="utf-8") as fh:
            return dict(line.split("=", 1) for line in fh.read().splitlines() if line)


PLAN_RESULTS = ("success", "failure", "skipped", "cancelled", "")
PLAN_MODES = ("full", "targeted", "docs", "", "garbage", "Full", "targeted ", "docs\ntargeted")


def check_names(jobs):
    names = {}
    for key, job in jobs.items():
        name = job.get("name", key)
        oses = (job.get("strategy") or {}).get("matrix", {}).get("os")
        if oses and "${{ matrix.os }}" in name:
            for os_ in oses:
                names[name.replace("${{ matrix.os }}", os_)] = key
        elif oses:
            for os_ in oses:
                names[f"{name} ({os_})"] = key
        else:
            names[name] = key
    return names


LAUNCHER_STEP = "Test (s0 launcher, forked)"
SMOKE_STEP = "Test (core smoke, safety set, directory-scanning tests and doc tests)"
# #715 (RS-04): the Chromium install every job running the vitest suite needs, the same as
# the `viewer verdict budget` job's (test_vitest_jobs_install_chromium_before_any_test_step).
CACHE_BROWSERS_STEP = "Cache Playwright browsers"
INSTALL_CHROMIUM_STEP = "Install Chromium (headless shell)"
INSTALL_CHROMIUM_RUN = (
    "pnpm exec playwright install --only-shell ${{ runner.os == 'Linux' && '--with-deps' || '' }} chromium"
)
BROWSERS_PATH = "${{ github.workspace }}/.playwright-browsers"
# GitHub renders a `${{ }}` in a `run` text before the shell sees it; bash would stop on the raw
# text with "bad substitution". The executed-step tests render each expression the two `check`
# jobs' `run` texts hold to the fixed value GitHub gives it on that job's runner (render_run);
# an expression not listed here raises instead of running unrendered or unchecked.
RUN_EXPRESSIONS = {
    "${{ runner.os == 'Linux' && '--with-deps' || '' }}": {"Linux": "--with-deps", "macOS": ""},
}
CHECK_RUNNER_OS = {"check": "Linux", "check-macos-shard": "macOS"}


def render_run(step, runner_os):
    """`step` with every `${{ }}` in its `run` replaced by RUN_EXPRESSIONS' value for `runner_os`."""
    run = step["run"]
    for expr in re.findall(r"\$\{\{.*?\}\}", run):
        if expr not in RUN_EXPRESSIONS:
            raise ValueError(f"no rendering for {expr!r} in {step.get('name')!r}")
        run = run.replace(expr, RUN_EXPRESSIONS[expr][runner_os])
    if "${{" in run:
        raise ValueError(f"unrendered expression left in {step.get('name')!r}")
    return step | {"run": run}


# Round 3 (verifier round 2 B1b): every key and every `run` text of the jobs behind
# `check (ubuntu-latest)` and `check (macos-latest)`, verbatim. A pipe, `|| true`, `; true`,
# `set +e`, a trap, a step `if`, a step timeout or anything else that could turn a failing
# command green fails test_required_check_steps_are_pinned_verbatim; changing a step means
# changing it here too, in review. test_a_failing_command_fails_its_step executes them.
CHECK_JOB_KEYS = {
    "needs": "plan",
    "if": "${{ !cancelled() && (needs.plan.result != 'success' || needs.plan.outputs.mode != 'affected') }}",
    "strategy": {"fail-fast": False, "matrix": {"os": ["ubuntu-latest"]}},
    "runs-on": "${{ matrix.os }}",
    # #1029: 25 so the pc-v1 R5 shards fit; the macOS shards keep their own value.
    "timeout-minutes": 25,
    # #715: the one job-level env, exactly; no other variable can join it unseen.
    "env": {"PLAYWRIGHT_BROWSERS_PATH": BROWSERS_PATH},
}
CHECK_PLAN_RUN = """\
# Fail safe: only a successful plan naming a known narrow mode narrows anything.
# `case` matches the whole value; `grep -x` would accept any one line of it.
# `affected` is not known here: this job runs it only by mistake, so in full.
mode="$PLAN_MODE"
case "$mode" in full | targeted | docs) known=yes ;; *) known=no ;; esac
if [ "$PLAN_RESULT" != "success" ] || [ "$known" != yes ]; then
  echo "plan job '$PLAN_RESULT' (mode '$mode'): running the full suite (fail safe)"
  mode=full
fi
# A narrow mode must run the directory-scanning guards; with none listed, it cannot.
if [ "$mode" != full ] && [ -z "$PLAN_SCANNERS" ]; then
  echo "plan mode '$mode' lists no directory-scanning tests: running the full suite (fail safe)"
  mode=full
fi
# ...and the safety set (gate integrity, R5, fault injection, security; #678).
if [ "$mode" != full ] && [ -z "$PLAN_SAFETY" ]; then
  echo "plan mode '$mode' lists no safety tests: running the full suite (fail safe)"
  mode=full
fi
launcher=true
if [ "$PLAN_LAUNCHER" = "false" ]; then launcher=false; fi
echo "MODE=$mode" >> "$GITHUB_ENV"
echo "LAUNCHER=$launcher" >> "$GITHUB_ENV"
echo "mode: $mode, launcher: $launcher"
"""
CHECK_STEPS = [
    {
        "name": "CI plan",
        "env": {
            "PLAN_RESULT": "${{ needs.plan.result }}",
            "PLAN_MODE": "${{ needs.plan.outputs.mode }}",
            "PLAN_LAUNCHER": "${{ needs.plan.outputs.launcher }}",
            "PLAN_SCANNERS": "${{ needs.plan.outputs.scanners }}",
            "PLAN_SAFETY": "${{ needs.plan.outputs.safety }}",
        },
        "run": CHECK_PLAN_RUN,
    },
    {
        "uses": "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
        "with": {"fetch-depth": "${{ env.MODE == 'targeted' && '0' || '1' }}", "persist-credentials": False},
    },
    {"uses": "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020", "with": {"node-version": 24}},
    {"name": "Install pnpm", "run": "npm install -g pnpm@10"},
    {"name": "Install dependencies", "run": "pnpm install --frozen-lockfile"},
    # #715 (RS-04): Chromium for test/watch/scrubber-e2e.test.ts, on `check` and both shards.
    {
        "name": CACHE_BROWSERS_STEP,
        "uses": "actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830",
        "with": {
            "path": ".playwright-browsers",
            # #1011: per arch, so Intel PR shards never restore arm64 Chromium.
            "key": "playwright-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('pnpm-lock.yaml') }}",
        },
    },
    {"name": INSTALL_CHROMIUM_STEP, "run": INSTALL_CHROMIUM_RUN},
    {
        "name": "Allow user namespaces (plugin sandbox network layer)",
        "run": "if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then\n"
        "  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\n"
        "fi\n",
    },
    {"name": "Typecheck", "if": "env.MODE != 'docs'", "run": "pnpm typecheck"},
    {"name": "Lint", "if": "env.MODE != 'docs'", "run": "pnpm lint"},
    {"name": "Test", "if": "env.MODE == 'full'", "run": "pnpm test"},
    {
        "name": "Test (targeted, files related to the change)",
        "if": "env.MODE == 'targeted'",
        "env": {"BASE_SHA": "${{ github.event.pull_request.base.sha }}"},
        "run": 'pnpm exec vitest run --changed "$BASE_SHA" --passWithNoTests --exclude '
        "test/discovery/s0-live-launcher.test.ts",
    },
    {
        "name": LAUNCHER_STEP,
        "if": "env.MODE != 'full' && env.LAUNCHER == 'true'",
        "run": "pnpm exec vitest run --pool=forks --no-file-parallelism test/discovery/s0-live-launcher.test.ts",
    },
    {
        "name": SMOKE_STEP,
        "if": "env.MODE != 'full'",
        "env": {
            "SMOKE": "${{ needs.plan.outputs.smoke }}",
            "SAFETY": "${{ needs.plan.outputs.safety }}",
            "SCANNERS": "${{ needs.plan.outputs.scanners }}",
            "DOC_TESTS": "${{ needs.plan.outputs.doc_tests }}",
        },
        "run": "# shellcheck disable=SC2086 # space-separated file lists, written by scripts/ci-plan.py\n"
        "pnpm exec vitest run $SMOKE $SAFETY $SCANNERS $DOC_TESTS\n",
    },
    {"name": "Schema validate", "if": "env.MODE == 'targeted'", "run": "pnpm schema-validate"},
    {"name": "Build", "if": "env.MODE != 'docs'", "run": "pnpm build"},
]
SHARD_TEST_STEP = {
    "name": "Test",
    "if": "env.MODE == 'full'",
    "run": 'pnpm exec vitest run --exclude test/discovery/s0-live-launcher.test.ts --shard "$SHARD/$SHARDS"\n'
    'if [ "$SHARD" = 1 ]; then\n'
    "  pnpm exec vitest run --pool=forks --no-file-parallelism test/discovery/s0-live-launcher.test.ts\n"
    "  pnpm schema-validate\n"
    "fi\n",
}
REPORT_STEP = {
    "name": "Every macOS shard passed",
    "env": {"SHARDS_RESULT": "${{ needs.check-macos-shard.result }}"},
    "run": "echo \"check shard 1/2 and 2/2 (macos-latest): '$SHARDS_RESULT'\"\n"
    'if [ "$SHARDS_RESULT" != "success" ]; then\n'
    "  echo \"::error::a macOS shard did not succeed ('$SHARDS_RESULT'): failed, cancelled, timed out or skipped\"\n"
    "  exit 1\n"
    "fi\n",
}
# The external commands the steps above call. Stubbed by test_a_failing_command_fails_its_step.
STUBBED_COMMANDS = ("pnpm", "npm", "sudo")

# #835 (round-3 verifier D1 of #768). Code that runs inside the pinned `pnpm install
# --frozen-lockfile` step can write an `.npmrc` with `script-shell` after every on-disk check
# has looked; a failing `pnpm typecheck|lint|test|build` then exits 0. These are the
# lifecycle scripts of a workspace project (the root and each `pnpm-workspace.yaml` package)
# that an install can run. CI installs `pnpm@10`; in pnpm 10.34.9's dist/pnpm.cjs:
#   - install, headless install and `pnpm rebuild` of projects: `preinstall`, `install`,
#     `postinstall`, `preprepare`, `prepare`, `postprepare`, and `prepublish`;
#   - an injected workspace package: `prepare`, `prepublishOnly`;
#   - the root project before resolution: `pnpm:devPreinstall`.
# `prepack`, `postpack` and `dependencies` are added because #835 names them (npm runs them
# around pack and after a dependency change). No script in either package.json has one of
# these names today, so there is no allowlist: a legitimate need becomes a pinned CI step.
INSTALL_TIME_SCRIPTS = frozenset(
    {
        "preinstall",
        "install",
        "postinstall",
        "preprepare",
        "prepare",
        "postprepare",
        "prepublish",
        "prepublishOnly",
        "prepack",
        "postpack",
        "dependencies",
        "pnpm:devPreinstall",
    }
)
# pnpm 10.34.9 loads `<lockfile dir>/.pnpmfile.cjs` unless a `pnpmfile` setting names another
# file; `globalPnpmfile` adds one; each plugin in `configDependencies` adds its
# `pnpmfile.cjs`. `.pnpmfile.mjs` is refused too because #835 names it (10.34.9 does not
# read it). A pnpmfile's top level runs at install time, so it can write the same `.npmrc`.
# Names are compared case-insensitively: on macOS's file system pnpm would load
# `.PNPMFILE.cjs` as `.pnpmfile.cjs` (and npm `.NPMRC` as `.npmrc`).
PNPMFILES = (".pnpmfile.cjs", ".pnpmfile.mjs")
PNPMFILE_SETTING = re.compile(r"(global-?)?pnpmfile|config-?dependencies", re.IGNORECASE)
PNPMFILE_RC_LINE = re.compile(r"^\s*((global-?)?pnpmfile|config-?dependencies)\b", re.IGNORECASE | re.MULTILINE)
# #958 round-1 verifier D2, measured with pnpm 10.34.9: a root `"packageManager":
# "pnpm@9.15.9"` makes the pinned install hand over to pnpm 9, which runs the
# `preinstall`/`install`/`postinstall` scripts of a local `file:` dependency. Refused: no
# `packageManager` field (pnpm 10.34.9 reads it from the root manifest only; the viewer's is
# refused as well).
# #958 round-2 verifier B1/B2, measured with pnpm 10.34.9: on pnpm 10 itself a local
# dependency's install scripts run once a setting allows builds, and the root manifest's
# `pnpm` field holds such settings (`neverBuiltDependencies`, `onlyBuiltDependencies`,
# `onlyBuiltDependenciesFile`, `allowBuilds`; `getOptionsFromRootManifest`) as well as
# `configDependencies`, whose plugins' `pnpmfile.cjs` pnpm loads. `dependenciesMeta`
# (`injected`) copies a local directory instead of linking it, which is what lets its
# scripts run. So neither manifest may have a `pnpm` or `dependenciesMeta` field at all
# (neither has one today; the workspace file is pinned to `packages` in the class hunt).
# And a dependency spec is refused unless it is on an allowlist: a registry version, range
# or tag, `workspace:` with one, or `npm:<name>@` one. pnpm's local resolver also takes a
# bare `tools/x`, `x.tgz`, `.\x` or `C:x` (dist/pnpm.cjs `parseBareSpecifier`), so a
# denylist of local forms is not enough.
DEPENDENCY_FIELDS = ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions")
REFUSED_MANIFEST_FIELDS = ("packageManager", "pnpm", "dependenciesMeta")
WORKSPACE_DEPENDENCY_FIELDS = ("overrides", "packageExtensions", "catalog", "catalogs")
_RANGE = r"(?!\.)(?!.*\.(tgz|tar|tar\.gz)$)[A-Za-z0-9^~<>=|*+.-]+( +[A-Za-z0-9^~<>=|*+.-]+)*"
_NAME = r"(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*"
REGISTRY_SPEC = re.compile(rf"{_RANGE}|workspace:{_RANGE}|npm:{_NAME}(@{_RANGE})?", re.IGNORECASE)


# #1066 (#958 round-3 verifier B5), measured with pnpm 10.34.9: a dependency field that is
# an array (`"dependencies": ["file:tools/x/localdep"]` or `["tools/x/localdep.tgz"]`, also
# in `devDependencies` and `optionalDependencies`, in either manifest) installs the checkout
# directory or tarball as dependency `0`, and a top-level `"__proto__": {"dependencies":
# {...}}` installs its specs as well. So the walker refuses by default: a map is walked, a
# string must be on the allowlist, `true`/`false`/`null` pass (`peerDependenciesMeta` and
# the like), and every other value, a list included, is reported. A dependency field that
# is present and not a map is reported, and so is a `__proto__` key anywhere in a manifest.


def unregistered_specs(where, value):
    """Every value under `value` (a dependency map, nested or not) that is not allowed."""
    if isinstance(value, dict):
        return [p for k, v in value.items() for p in unregistered_specs(f"{where}.{k}", v)]
    if isinstance(value, str):
        return [] if REGISTRY_SPEC.fullmatch(value) else [f"{where}: non-registry spec {value!r}"]
    if value is None or isinstance(value, bool):
        return []
    return [f"{where}: not a registry spec {value!r}"]


def proto_keys(value, path=""):
    """The path of every `__proto__` key under `value` (a parsed manifest), at any depth."""
    found = []
    if isinstance(value, dict):
        for k, v in value.items():
            here = f"{path}.{k}" if path else k
            if k == "__proto__":
                found.append(here)
            found += proto_keys(v, here)
    elif isinstance(value, list):
        for i, v in enumerate(value):
            found += proto_keys(v, f"{path}[{i}]")
    return found


def install_time_problems(root):
    """Every way the checkout under `root` can run its own code inside `pnpm install`.

    Returns one string per problem; an empty list means none was found. Fails closed: a
    workspace package that is not a plain directory name, or a manifest that is missing or
    not an object, is itself a problem.
    """
    import json

    problems = []
    workspace = os.path.join(root, "pnpm-workspace.yaml")
    doc = load_workflow(workspace) if os.path.exists(workspace) else {}
    if not isinstance(doc, dict):
        return ["pnpm-workspace.yaml: not a mapping"]
    for key in doc:
        if PNPMFILE_SETTING.fullmatch(str(key)):
            problems.append(f"pnpm-workspace.yaml: pnpmfile setting {key!r}")
    for key in WORKSPACE_DEPENDENCY_FIELDS:
        problems += unregistered_specs(f"pnpm-workspace.yaml: {key}", doc.get(key))
    packages = doc.get("packages", [])
    if not isinstance(packages, list):
        return problems + ["pnpm-workspace.yaml: packages is not a list"]
    dirs = [""]
    for p in packages:
        if not isinstance(p, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*", p) or ".." in p:
            problems.append(f"pnpm-workspace.yaml: package {p!r} is not a plain directory")
        else:
            dirs.append(p)
    for d in dirs:
        rel = os.path.join(d, "package.json")
        try:
            with open(os.path.join(root, rel), encoding="utf-8") as fh:
                manifest = json.load(fh)
        except (OSError, ValueError) as e:
            problems.append(f"{rel}: unreadable ({type(e).__name__})")
            continue
        scripts = manifest.get("scripts", {}) if isinstance(manifest, dict) else None
        if not isinstance(scripts, dict):
            problems.append(f"{rel}: scripts is not an object")
            continue
        for name in sorted(scripts):
            if name in INSTALL_TIME_SCRIPTS:
                problems.append(f"{rel}: install-time script {name!r}")
        for key in REFUSED_MANIFEST_FIELDS:
            if key in manifest:
                problems.append(f"{rel}: {key} {manifest[key]!r}")
        for path in proto_keys(manifest):
            problems.append(f"{rel}: __proto__ key at {path}")
        for key in DEPENDENCY_FIELDS:
            if key in manifest and not isinstance(manifest[key], dict):
                problems.append(f"{rel}: {key} is not a map {manifest[key]!r}")
            else:
                problems += unregistered_specs(f"{rel}: {key}", manifest.get(key))
        # Directory entries, not os.path.lexists: an entry that is a symlink (dangling or
        # not) counts, and so does one in another letter case.
        for name in sorted(os.listdir(os.path.join(root, d) if d else root)):
            if name.lower() in PNPMFILES:
                problems.append(f"{os.path.join(d, name)}: pnpmfile")
            if name.lower() != ".npmrc":
                continue
            rc = os.path.join(root, d, name)
            problems.append(f"{os.path.join(d, name)}: committed")
            try:
                with open(rc, encoding="utf-8") as fh:
                    text = fh.read()
            except (OSError, ValueError):
                text = ""
            for m in PNPMFILE_RC_LINE.finditer(text):
                problems.append(f"{os.path.join(d, name)}: pnpmfile setting {m.group(1)!r}")
    return problems


class Workflow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.doc = load_workflow(CI)
        cls.jobs = cls.doc["jobs"]
        cls.names = check_names(cls.jobs)

    def required_jobs(self):
        return {self.names[n] for n in REQUIRED}

    def run_job_step(self, key, step, env, cwd=None):
        """run_step under the shell GitHub would use for this step of job `key` (D1)."""
        return run_step(step, env, cwd, shell=declared_shell(self.doc, self.jobs[key], step))

    def required_closure(self):
        """The required jobs and every job they need, transitively (their results feed them)."""
        seen, todo = set(), list(self.required_jobs())
        while todo:
            key = todo.pop()
            if key in seen:
                continue
            seen.add(key)
            needs = self.jobs[key].get("needs", [])
            todo += [needs] if isinstance(needs, str) else needs
        return seen

    def test_no_required_job_can_go_green_on_a_failure(self):
        # Verifier round 2 D1 (mutants V1, V2, V3, V5, V11): `continue-on-error` turns a
        # failed step or job into success, and a `shell` override can drop `-e`, so a
        # failing command mid-script no longer fails the step. Neither key may appear on a
        # required job, on any job it needs, on any of their steps, or as a job or workflow
        # default, whatever its value (an expression could be true). The same holds for the
        # `attribution guard` workflow, the sixth required check.
        guard = load_workflow(os.path.join(REPO_ROOT, ".github", "workflows", "attribution-guard.yml"))
        scopes = [(CI, self.doc, sorted(self.required_closure())), ("attribution-guard.yml", guard, sorted(guard["jobs"]))]
        self.assertIn("check-macos-shard", scopes[0][2])
        self.assertIn("plan", scopes[0][2])
        bad = []
        for where, doc, keys in scopes:
            if "shell" in ((doc.get("defaults") or {}).get("run") or {}):
                bad.append((where, "defaults.run.shell"))
            for key in keys:
                job = doc["jobs"][key]
                if "continue-on-error" in job:
                    bad.append((where, key, "continue-on-error"))
                if "shell" in ((job.get("defaults") or {}).get("run") or {}):
                    bad.append((where, key, "defaults.run.shell"))
                for step in job.get("steps", []):
                    for k in ("continue-on-error", "shell"):
                        if k in step:
                            bad.append((where, key, step.get("name", step.get("uses")), k))
        self.assertEqual(bad, [])

    def test_steps_run_under_their_declared_shell(self):
        # The executed-step tests here run each step the way GitHub would (D1, mutant V3):
        # under `bash -e {0}` when no shell is declared, under the declared one otherwise.
        failing_then_ok = {"run": "false\ntrue\n"}
        with self.assertRaises(subprocess.CalledProcessError):
            run_step(failing_then_ok, {})
        run_step(failing_then_ok | {"shell": "bash {0}"}, {})  # no -e: GitHub would go green
        # Round 2 B1: GitHub's default has no pipefail, so a pipe hides a failure, exactly as
        # it does on the runner. Only an explicit `shell: bash` adds pipefail.
        run_step({"run": "false | true\n"}, {})
        with self.assertRaises(subprocess.CalledProcessError):
            run_step({"run": "false | true\n", "shell": "bash"}, {})
        self.assertEqual(shell_argv(GH_DEFAULT_SHELL, "s.sh"), ["bash", "-e", "s.sh"])
        with self.assertRaises(ValueError):
            run_step({"run": "true", "shell": "pwsh"}, {})

    def test_the_workflow_loader_refuses_a_repeated_key(self):
        # Round 2, mutant C5: PyYAML keeps the last of two equal keys, which would hide the
        # other from every pin. The loader used for ci.yml refuses the file instead.
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "wf.yml")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write("jobs:\n  a:\n    if: x\n    steps: []\n    if: y\n")
            with self.assertRaises(yaml.constructor.ConstructorError):
                load_workflow(p)
            with open(p, "w", encoding="utf-8") as fh:
                fh.write("jobs:\n  a:\n    if: x\n    steps: [{name: s, run: t}, {name: s, run: t}]\n")
            self.assertEqual(load_workflow(p)["jobs"]["a"]["if"], "x")
        job = {"defaults": {"run": {"shell": "bash {0}"}}}
        self.assertEqual(declared_shell({}, job, {}), "bash {0}")
        self.assertEqual(declared_shell({"defaults": {"run": {"shell": "sh"}}}, {}, {}), "sh")
        self.assertEqual(declared_shell({}, job, {"shell": "bash"}), "bash")
        self.assertEqual(declared_shell({}, {}, {}), GH_DEFAULT_SHELL)

    def test_required_check_names_are_unchanged(self):
        missing = REQUIRED - set(self.names)
        self.assertEqual(missing, set())

    def test_the_launch_gate_reads_the_same_required_set(self):
        # scripts/ci-required-green.ts (the R1 pilot launch gate, #678) reads this file.
        import json

        with open(os.path.join(REPO_ROOT, "scripts", "ci-required-checks.json"), encoding="utf-8") as fh:
            cfg = json.load(fh)
        self.assertEqual(set(cfg["required"]), REQUIRED)
        self.assertEqual(len(cfg["required"]), len(REQUIRED))
        self.assertEqual(cfg["workflow"], ".github/workflows/ci.yml")

    def test_required_jobs_never_skip_at_job_level(self):
        # Every required job but the two `check` jobs is unconditional. `check` (ubuntu) and
        # `check-macos` (#757), and the macOS shards they read, may skip only on a successful
        # plan whose mode is exactly `affected` (#678): evaluated, not grepped.
        self.assertEqual(self.required_jobs() & CHECK_JOBS, CHECK_JOBS)
        for key in self.required_jobs() - CHECK_JOBS:
            cond = self.jobs[key].get("if")
            self.assertIn(cond, (None, "${{ !cancelled() }}"), key)
        for key in CHECK_JOBS | {"check-macos-shard"}:
            cond = self.jobs[key]["if"]
            for result in PLAN_RESULTS:
                for mode in PLAN_MODES + ("affected", "Affected", "affected "):
                    ctx = {"needs.plan.result": result, "needs.plan.outputs.mode": mode}
                    skip = result == "success" and mode.lower() == "affected"  # GitHub compares strings case-insensitively
                    self.assertEqual(gh_eval(cond, ctx), not skip, (key, result, mode))
            self.assertFalse(gh_eval(cond, {"cancelled": True}), key)

    def test_an_affected_run_never_reports_a_required_check(self):
        # The guarantee behind affected mode (#678): in it, `check` and `check-macos` are
        # skipped, and a skipped matrix job reports under its unexpanded name, which is not
        # required; the job that runs instead has a name outside the required set; it runs
        # only then.
        self.assertNotIn("name", self.jobs["check"])
        self.assertEqual(self.jobs["check"]["strategy"]["matrix"]["os"], ["ubuntu-latest"])
        mac = self.jobs["check-macos"]
        self.assertEqual(mac["name"], "check (${{ matrix.os }})")
        self.assertEqual(mac["strategy"]["matrix"]["os"], ["macos-latest"])
        self.assertEqual(self.names["check (macos-latest)"], "check-macos")
        self.assertEqual(self.names["check (ubuntu-latest)"], "check")
        aff = self.jobs["check-affected"]
        self.assertEqual(aff["name"], "check affected (ubuntu-latest)")
        self.assertNotIn(aff["name"], REQUIRED)
        self.assertEqual(aff["runs-on"], "ubuntu-latest")
        self.assertNotIn("strategy", aff)
        for result in PLAN_RESULTS:
            for mode in PLAN_MODES + ("affected", "Affected", "affected "):
                ctx = {"needs.plan.result": result, "needs.plan.outputs.mode": mode}
                runs = result == "success" and mode.lower() == "affected"
                self.assertEqual(gh_eval(aff["if"], ctx), runs, (result, mode))
                # Exactly one side runs, whatever the plan did: `check-affected`, or `check`,
                # `check-macos` and its shards.
                for key in CHECK_JOBS | {"check-macos-shard"}:
                    self.assertNotEqual(gh_eval(self.jobs[key]["if"], ctx), runs, (key, result, mode))
        # The unexpanded name a skipped `check` reports is not a required name either.
        self.assertNotIn("check (${{ matrix.os }})", REQUIRED)

    def test_affected_steps_run_the_planned_commands(self):
        steps = {s.get("name"): s for s in self.jobs["check-affected"]["steps"]}
        guard = steps["Plan lists the guards"]
        for scanners, safety, ok in (("a", "b", True), ("", "b", False), ("a", "", False), ("", "", False)):
            if ok:
                self.run_job_step("check-affected", guard, {"SCANNERS": scanners, "SAFETY": safety})
            else:
                with self.assertRaises(subprocess.CalledProcessError, msg=(scanners, safety)):
                    self.run_job_step("check-affected", guard, {"SCANNERS": scanners, "SAFETY": safety})
        self.assertEqual(self.jobs["check-affected"]["steps"][0], guard, "the guard check runs first")
        t = steps["Test (affected, files related to the change by vitest's import graph)"]
        self.assertIn('--changed "$BASE_SHA"', t["run"])
        self.assertIn(f"--exclude {cp.LAUNCHER_TEST}", t["run"])
        big = steps["Test (core smoke, safety set, directory-scanning, related and doc tests)"]
        self.assertIn("pnpm exec vitest run $SMOKE $SAFETY $SCANNERS $RELATED $DOC_TESTS", big["run"])
        for var, out in (("SMOKE", "smoke"), ("SAFETY", "safety"), ("SCANNERS", "scanners"), ("RELATED", "related")):
            self.assertEqual(big["env"][var], f"${{{{ needs.plan.outputs.{out} }}}}", var)
        # Which steps run, narrowed or whole suite (ALL = affected_all == 'true').
        self.assertEqual(
            self.jobs["check-affected"]["env"]["ALL"], "${{ needs.plan.outputs.affected_all == 'true' }}"
        )
        common = {
            "Plan lists the guards",
            "actions/checkout",
            "actions/setup-node",
            "Install pnpm",
            "Install dependencies",
            CACHE_BROWSERS_STEP,
            INSTALL_CHROMIUM_STEP,
            "Allow user namespaces (plugin sandbox network layer)",
            "Typecheck",
            "Lint",
            "Build",
        }
        narrow = common | {
            "Test (affected, files related to the change by vitest's import graph)",
            LAUNCHER_STEP,
            "Test (core smoke, safety set, directory-scanning, related and doc tests)",
            "Schema validate",
        }
        whole = common | {"Test (whole suite, ubuntu only)"}
        for all_, launcher_out, want in (
            ("false", "true", narrow),
            ("false", "false", narrow - {LAUNCHER_STEP}),
            ("true", "true", whole),
            ("true", "false", whole),
        ):
            ran = set()
            for s in self.jobs["check-affected"]["steps"]:
                ctx = {"env.ALL": all_, "needs.plan.outputs.launcher": launcher_out}
                if s.get("if") is None or gh_eval(s["if"], ctx):
                    ran.add(s.get("name") or s.get("uses", "").split("@")[0])
            self.assertEqual(ran, want, (all_, launcher_out))
        self.assertEqual(steps["Test (whole suite, ubuntu only)"]["run"], "pnpm test")
        # The whole-suite flavour needs no lists; the narrowed one does.
        self.run_job_step("check-affected", guard, {"SCANNERS": "", "SAFETY": "", "ALL": "true"})
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_job_step("check-affected", guard, {"SCANNERS": "", "SAFETY": "", "ALL": "false"})
        launcher = steps["Test (s0 launcher, forked)"]
        check_launcher = next(s for s in self.jobs["check"]["steps"] if s.get("name") == LAUNCHER_STEP)
        self.assertEqual(launcher["run"], check_launcher["run"])

    def test_secret_scan_is_independent_of_the_plan(self):
        job = self.jobs[self.names["secret scan (gitleaks)"]]
        self.assertNotIn("needs", job)
        self.assertNotIn("if", job)

    def test_required_plan_consumers_fall_back_to_full(self):
        # `check-macos` reads no plan output in a step: it reports the shards' result, and
        # the shards' plan step is `check`'s, compared in test_macos_shards_run_the_check_steps.
        for key in self.required_jobs() - {"check-macos"}:
            job = self.jobs[key]
            if "needs" not in job:
                continue
            first = job["steps"][0] if key == "check" else next(
                s for s in job["steps"] if s.get("name") == "CI plan"
            )
            self.assertEqual(first.get("name"), "CI plan", key)
            self.assertEqual(first["env"]["PLAN_RESULT"], "${{ needs.plan.result }}", key)
            self.assertIn('"$PLAN_RESULT"', first["run"], key)

    def plan_step(self, key):
        return next(s for s in self.jobs[key]["steps"] if s.get("name") == "CI plan")

    def check_env(self, result, mode, launcher="true", scanners="test/guard.test.ts", safety="test/gate/x.test.ts"):
        step = self.plan_step("check")
        env = {
            "PLAN_RESULT": result,
            "PLAN_MODE": mode,
            "PLAN_LAUNCHER": launcher,
            "PLAN_SCANNERS": scanners,
            "PLAN_SAFETY": safety,
        }
        return self.run_job_step("check", step, env)

    def steps_that_run(self, key, env):
        ran = []
        for step in self.jobs[key]["steps"]:
            cond = step.get("if")
            ctx = {f"env.{k}": v for k, v in env.items()}
            if cond is None or gh_eval(cond, ctx):
                ran.append(step.get("name") or step.get("uses", "").split("@")[0])
        return ran

    def test_check_falls_back_to_full_unless_the_plan_succeeded_with_a_known_mode(self):
        # Verifier round 1 M10 (fallback mode=docs) and D3: execute the step, do not grep it.
        for result in PLAN_RESULTS:
            for mode in PLAN_MODES:
                env = self.check_env(result, mode)
                ok = result == "success" and mode in ("full", "targeted", "docs")
                self.assertEqual(env["MODE"], mode if ok else "full", (result, mode))

    def test_check_runs_full_when_a_narrow_plan_lists_no_scanning_tests(self):
        # D7 fail safe: a narrow mode that cannot run the directory-scanning guards does
        # not narrow.
        self.assertEqual(self.plan_step("check")["env"]["PLAN_SCANNERS"], "${{ needs.plan.outputs.scanners }}")
        for mode in ("targeted", "docs"):
            self.assertEqual(self.check_env("success", mode, scanners="")["MODE"], "full", mode)
            self.assertEqual(self.check_env("success", mode)["MODE"], mode, mode)
        self.assertEqual(self.check_env("success", "full", scanners="")["MODE"], "full")

    def test_check_runs_full_when_a_narrow_plan_lists_no_safety_tests(self):
        # #678: the safety set runs in every narrow mode; a plan that lists none does not narrow.
        self.assertEqual(self.plan_step("check")["env"]["PLAN_SAFETY"], "${{ needs.plan.outputs.safety }}")
        for mode in ("targeted", "docs"):
            self.assertEqual(self.check_env("success", mode, safety="")["MODE"], "full", mode)
            self.assertEqual(self.check_env("success", mode)["MODE"], mode, mode)
        # `affected` is not a mode `check` knows: if it ever runs in that mode, it runs full.
        self.assertEqual(self.check_env("success", "affected")["MODE"], "full")

    def test_check_launcher_is_on_unless_the_plan_says_false(self):
        for value, want in (("false", "false"), ("true", "true"), ("", "true"), ("garbage", "true")):
            self.assertEqual(self.check_env("success", "targeted", value)["LAUNCHER"], want, value)

    def test_agent_and_runtime_run_unless_the_plan_succeeded_with_a_narrow_mode(self):
        # Verifier round 1 M1 (a failed plan skipped the agent tests) and D4 (an empty or
        # garbage mode skipped them).
        for key in ("agent", "runtime-agent-linux"):
            step = self.plan_step(key)
            for result in PLAN_RESULTS:
                for mode in PLAN_MODES + ("affected",):
                    env = self.run_job_step(key, step, {"PLAN_RESULT": result, "PLAN_MODE": mode})
                    skip = result == "success" and mode in ("targeted", "docs")
                    self.assertEqual(env["RUN"], "false" if skip else "true", (key, result, mode))
            # Every later step is gated on RUN, so RUN=true runs them all.
            later = self.jobs[key]["steps"][self.jobs[key]["steps"].index(step) + 1 :]
            for s in later:
                self.assertEqual(s.get("if"), "env.RUN == 'true'", (key, s.get("name")))
            if key == "runtime-agent-linux":
                self.assertEqual(self.jobs[key]["steps"][0], step, "the plan step must precede checkout")

    def test_check_runs_the_right_steps_in_each_mode(self):
        # Verifier round 1 M2 and M9: a targeted or smoke step whose `if:` is never true.
        common = {
            "CI plan",
            "actions/checkout",
            "actions/setup-node",
            "Install pnpm",
            "Install dependencies",
            CACHE_BROWSERS_STEP,
            INSTALL_CHROMIUM_STEP,
            "Allow user namespaces (plugin sandbox network layer)",
        }
        want = {
            "full": common | {"Typecheck", "Lint", "Test", "Build"},
            "targeted": common
            | {
                "Typecheck",
                "Lint",
                "Test (targeted, files related to the change)",
                LAUNCHER_STEP,
                SMOKE_STEP,
                "Schema validate",
                "Build",
            },
            "docs": common | {LAUNCHER_STEP, SMOKE_STEP},
        }
        # The macOS shards (#757) run the same steps in every mode as `check`.
        for key in ("check", "check-macos-shard"):
            for mode, names in want.items():
                env = self.check_env("success", mode)
                self.assertEqual(set(self.steps_that_run(key, env)), names, (key, mode))
            for mode in ("targeted", "docs"):
                env = self.check_env("success", mode, "false")
                self.assertNotIn(LAUNCHER_STEP, self.steps_that_run(key, env), (key, mode))
                self.assertIn(SMOKE_STEP, self.steps_that_run(key, env), (key, mode))
            # A failed plan runs exactly what full mode runs.
            self.assertEqual(
                self.steps_that_run(key, self.check_env("failure", "docs")),
                self.steps_that_run(key, self.check_env("success", "full")),
                key,
            )

    # --- #757: macOS `check` split over two shards, reported as `check (macos-latest)` ---

    def test_macos_shards_run_the_check_steps(self):
        # Every step of the ubuntu `check`, in order and verbatim (plan fallback, typecheck,
        # lint, the narrow-mode steps, build), except the full-suite `Test`, whose split is
        # pinned by test_macos_shard_test_step_is_pnpm_test_split.
        mine, theirs = self.jobs["check-macos-shard"]["steps"], self.jobs["check"]["steps"]
        self.assertEqual([s.get("name", s.get("uses")) for s in mine], [s.get("name", s.get("uses")) for s in theirs])
        for a, b in zip(mine, theirs):
            if b.get("name") == "Test":
                # Exactly these keys (D1, mutants V2, V3): nothing else can change how the
                # step's failure reaches the job.
                self.assertEqual(set(a), {"name", "if", "run"})
                self.assertEqual(a["if"], b["if"])
                continue
            self.assertEqual(a, b, b.get("name", b.get("uses")))

    def test_macos_jobs_have_exactly_the_pinned_keys(self):
        # Verifier round 2 D1 (mutants V1, V5, V10, V11): every key of the two jobs and of
        # the report step is named here, so a key that could turn a failure green (or skip
        # the step that reads the result) cannot be added unseen.
        shard, mac = self.jobs["check-macos-shard"], self.jobs["check-macos"]
        self.assertEqual(set(shard), {"name", "needs", "if", "strategy", "runs-on", "timeout-minutes", "env", "steps"})
        self.assertEqual(shard["strategy"], {"fail-fast": False, "matrix": {"shard": list(range(1, MACOS_SHARDS + 1))}})
        self.assertEqual(
            shard["env"],
            {"SHARD": "${{ matrix.shard }}", "SHARDS": MACOS_SHARDS, "PLAYWRIGHT_BROWSERS_PATH": BROWSERS_PATH},
        )
        self.assertEqual(set(mac), {"name", "needs", "if", "strategy", "runs-on", "timeout-minutes", "steps"})
        self.assertEqual(mac["strategy"], {"matrix": {"os": ["macos-latest"]}})
        self.assertEqual(len(mac["steps"]), 1)
        self.assertEqual(set(mac["steps"][0]), {"name", "env", "run"})

    def test_macos_shard_matrix_is_a_partition(self):
        # The matrix must list every shard 1..N exactly once for the N the step passes to
        # `--shard`: a missing shard index would drop its files from macOS without a failure.
        job = self.jobs["check-macos-shard"]
        n = job["env"]["SHARDS"]
        self.assertEqual(n, MACOS_SHARDS)
        self.assertEqual(job["strategy"]["matrix"], {"shard": list(range(1, n + 1))})
        self.assertIs(job["strategy"]["fail-fast"], False)
        self.assertEqual(job["env"]["SHARD"], "${{ matrix.shard }}")
        self.assertEqual(job["name"], f"check shard ${{{{ matrix.shard }}}}/{n} (macos-latest)")
        self.assertEqual(job["runs-on"], MACOS_SHARD_RUNS_ON)
        self.assertEqual(job["needs"], "plan")
        self.assertEqual(job["if"], self.jobs["check"]["if"])
        for k in range(1, n + 1):
            self.assertNotIn(f"check shard {k}/{n} (macos-latest)", REQUIRED)

    def test_macos_shards_run_on_intel_for_pull_requests_only(self):
        # #1011: evaluated as GitHub evaluates it. Only pull_request runs pick Intel
        # `macos-15-intel`; pushes to main (and anything else) keep arm64 `macos-latest`. Both are
        # macOS, so the shards' `runner.os` rendering (CHECK_RUNNER_OS) is unchanged.
        runs_on = self.jobs["check-macos-shard"]["runs-on"]
        for event, label in MACOS_SHARD_RUNNER_BY_EVENT.items():
            self.assertEqual(gh_value(runs_on, {"github.event_name": event}), label, event)
        self.assertEqual(gh_value(runs_on, {}), "macos-latest")
        self.assertEqual(CHECK_RUNNER_OS["check-macos-shard"], "macOS")
        # The workflow triggers only on push and pull_request; both are covered above.
        on = self.doc.get("on") or self.doc.get(True)
        self.assertLessEqual(set(on), set(MACOS_SHARD_RUNNER_BY_EVENT))
        # The required name is reported by `check-macos` from its matrix, not the runner label.
        self.assertEqual(self.names["check (macos-latest)"], "check-macos")
        self.assertEqual(self.jobs["check-macos"]["runs-on"], "ubuntu-latest")
        # No other job moves: every other macOS job keeps a literal `macos-latest`.
        for key, job in self.jobs.items():
            if key != "check-macos-shard" and "macos" in str(job.get("runs-on", "")):
                self.assertEqual(job["runs-on"], "macos-latest", key)

    def test_gh_value_returns_the_selected_string(self):
        expr = "${{ github.event_name == 'pull_request' && 'a' || 'b' }}"
        self.assertEqual(gh_value(expr, {"github.event_name": "pull_request"}), "a")
        self.assertEqual(gh_value(expr, {"github.event_name": "PUSH"}), "b")
        self.assertIs(gh_eval(expr, {}), True)

    def shard_commands(self, shard, shards=MACOS_SHARDS, fail_on=None):
        """Run the shards' `Test` step with a stub pnpm on PATH; return the commands it ran."""
        step = next(s for s in self.jobs["check-macos-shard"]["steps"] if s.get("name") == "Test")
        with tempfile.TemporaryDirectory() as d:
            log = os.path.join(d, "log")
            stub = os.path.join(d, "pnpm")
            with open(stub, "w", encoding="utf-8") as fh:
                fh.write('#!/bin/sh\necho "$*" >> "$STUB_LOG"\n')
                if fail_on:
                    fh.write(f'case "$*" in *"{fail_on}"*) exit 1 ;; esac\n')
            os.chmod(stub, 0o755)
            env = {"PATH": f"{d}:{os.environ.get('PATH', '/usr/bin:/bin')}", "STUB_LOG": log}
            env |= {"SHARD": str(shard), "SHARDS": str(shards)}
            try:
                # Under the step's declared shell, as GitHub runs it (D1, mutant V3).
                self.run_job_step("check-macos-shard", step, env)
            finally:
                ran = []
                if os.path.exists(log):
                    with open(log, encoding="utf-8") as fh:
                        ran = fh.read().splitlines()
        return ran

    def test_macos_shard_test_step_is_pnpm_test_split(self):
        # Executed, not grepped: over all shards the step runs exactly `pnpm test`, with its
        # first command's files split by `--shard k/N`, one k per shard, and the other two
        # commands once, on shard 1 (vitest's split gives shard 2 the heavier files).
        import json

        with open(os.path.join(REPO_ROOT, "package.json"), encoding="utf-8") as fh:
            parts = [p.strip() for p in json.load(fh)["scripts"]["test"].split("&&")]
        self.assertEqual(len(parts), 3)
        first, rest = parts[0], [p.removeprefix("pnpm ") for p in parts[1:]]
        self.assertTrue(first.startswith("vitest run "), first)
        seen = []
        for k in range(1, MACOS_SHARDS + 1):
            ran = self.shard_commands(k)
            self.assertEqual(ran[0], f"exec {first} --shard {k}/{MACOS_SHARDS}", k)
            seen += ran[1:]
            if k != 1:
                self.assertEqual(ran[1:], [], k)
        self.assertEqual(seen, [r if r.startswith("schema-validate") else f"exec {r}" for r in rest])
        # A failing command fails the step (bash -e): a red shard is never reported green.
        for needle in ("--shard", "--pool=forks", "schema-validate"):
            with self.assertRaises(subprocess.CalledProcessError, msg=needle):
                self.shard_commands(1, fail_on=needle)
        with self.assertRaises(subprocess.CalledProcessError):
            self.shard_commands(MACOS_SHARDS, fail_on="--shard")

    def test_check_macos_reports_only_when_every_shard_succeeded(self):
        job = self.jobs["check-macos"]
        self.assertEqual(job["needs"], ["plan", "check-macos-shard"])
        self.assertEqual(job["if"], self.jobs["check"]["if"])
        # It only reads a result: no checkout, no code, an ubuntu runner.
        self.assertEqual(job["runs-on"], "ubuntu-latest")
        self.assertEqual(len(job["steps"]), 1)
        step = job["steps"][0]
        self.assertEqual(step["env"], {"SHARDS_RESULT": "${{ needs.check-macos-shard.result }}"})
        self.run_job_step("check-macos", step, {"SHARDS_RESULT": "success"})
        for bad in ("failure", "cancelled", "skipped", "", "success ", "Success", "neutral"):
            with self.assertRaises(subprocess.CalledProcessError, msg=bad):
                self.run_job_step("check-macos", step, {"SHARDS_RESULT": bad})

    def test_required_check_steps_are_pinned_verbatim(self):
        # Round 3 (verifier round 2 B1b, Y18; the green-on-failure class): `check`, the
        # shards and the report, key for key and character for character.
        check = self.jobs["check"]
        self.assertEqual({k: v for k, v in check.items() if k != "steps"}, CHECK_JOB_KEYS)
        self.assertEqual(check["steps"], CHECK_STEPS)
        shard_steps = [SHARD_TEST_STEP if s.get("name") == "Test" else s for s in CHECK_STEPS]
        self.assertEqual(self.jobs["check-macos-shard"]["steps"], shard_steps)
        self.assertEqual(self.jobs["check-macos"]["steps"], [REPORT_STEP])

    def stubbed_step(self, key, step, env, fail_at):
        """Run a step of job `key` under its real shell with stub pnpm, npm and sudo on PATH
        that succeed, except the `fail_at`-th call of any of them (0: none fails). Return the
        number of calls; raise CalledProcessError when the step fails."""
        with tempfile.TemporaryDirectory() as d:
            count = os.path.join(d, "count")
            with open(count, "w", encoding="utf-8") as fh:
                fh.write("0\n")
            for cmd in STUBBED_COMMANDS:
                stub = os.path.join(d, cmd)
                with open(stub, "w", encoding="utf-8") as fh:
                    fh.write('#!/bin/sh\nn=$(($(cat "$STUB_COUNT") + 1))\necho "$n" > "$STUB_COUNT"\n')
                    fh.write('[ "$n" != "$STUB_FAIL_AT" ]\n')
                os.chmod(stub, 0o755)
            env = env | {
                "PATH": f"{d}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                "STUB_COUNT": count,
                "STUB_FAIL_AT": str(fail_at),
            }
            try:
                self.run_job_step(key, step, env)
            finally:
                with open(count, encoding="utf-8") as fh:
                    calls = int(fh.read())
        return calls

    def test_a_failing_command_fails_its_step(self):
        # Round 3 (verifier round 2 B1, B1b: mutants Y1, Y1b, Y18, Y19). Executed under the
        # shell the runner uses (`bash -e {0}`, no pipefail): every step of `check` and of
        # each macOS shard is run once with every command succeeding, then once per command
        # with only that command failing, and must fail each time. `cmd | tee log`,
        # `cmd || true`, `cmd; true`, `set +e`, `trap 'exit 0' EXIT` and a backgrounded `cmd &`
        # all leave the step green and fail here. A `${{ }}` in a `run` (#715's Chromium
        # install) is first rendered to the fixed value GitHub gives it on that job's runner
        # (render_run, RUN_EXPRESSIONS); the rendering is asserted below, and the rendered
        # text runs under `bash -e` like every other step.
        self.assertEqual(self.jobs["check"]["strategy"]["matrix"]["os"], ["ubuntu-latest"])
        self.assertEqual(self.jobs["check-macos-shard"]["runs-on"], MACOS_SHARD_RUNS_ON)
        install = {
            key: next(s for s in self.jobs[key]["steps"] if s.get("name") == INSTALL_CHROMIUM_STEP)
            for key in CHECK_RUNNER_OS
        }
        self.assertEqual(
            render_run(install["check"], CHECK_RUNNER_OS["check"])["run"],
            "pnpm exec playwright install --only-shell --with-deps chromium",
        )
        self.assertEqual(
            render_run(install["check-macos-shard"], CHECK_RUNNER_OS["check-macos-shard"])["run"],
            "pnpm exec playwright install --only-shell  chromium",
        )
        with self.assertRaises(ValueError):
            render_run({"name": "x", "run": "echo ${{ github.sha }}"}, "Linux")
        with self.assertRaises(subprocess.CalledProcessError):
            self.stubbed_step("check", install["check"], {}, 0)  # unrendered: bash refuses it
        want = {
            "Install pnpm": 1,
            "Install dependencies": 1,
            INSTALL_CHROMIUM_STEP: 1,
            "Typecheck": 1,
            "Lint": 1,
            "Test": 1,
            "Test (targeted, files related to the change)": 1,
            LAUNCHER_STEP: 1,
            SMOKE_STEP: 1,
            "Schema validate": 1,
            "Build": 1,
        }
        shard_test = {1: 3, 2: 1}  # vitest --shard, then the launcher and schema-validate on 1
        self.assertEqual(set(shard_test), set(range(1, MACOS_SHARDS + 1)))
        for key, shards in (("check", [None]), ("check-macos-shard", range(1, MACOS_SHARDS + 1))):
            for shard in shards:
                for step in self.jobs[key]["steps"]:
                    if "run" not in step:
                        continue
                    name = step["name"]
                    step = render_run(step, CHECK_RUNNER_OS[key])
                    env = {k: "x.test.ts" for k in step.get("env", {})}
                    if shard is not None:
                        env |= {"SHARD": str(shard), "SHARDS": str(MACOS_SHARDS)}
                    calls = self.stubbed_step(key, step, env, 0)
                    if name == "Test" and shard is not None:
                        self.assertEqual(calls, shard_test[shard], (key, shard, name))
                    elif name in want:
                        self.assertEqual(calls, want[name], (key, shard, name))
                    else:
                        # The plan step calls nothing; the sysctl step calls sudo only where
                        # the AppArmor knob exists.
                        self.assertIn(name, ("CI plan", "Allow user namespaces (plugin sandbox network layer)"))
                    for k in range(1, calls + 1):
                        with self.assertRaises(subprocess.CalledProcessError, msg=(key, shard, name, k)):
                            self.stubbed_step(key, step, env, k)

    def test_nothing_around_the_pinned_steps_can_mask_a_failure(self):
        # Round 3 class hunt. The steps are pinned above; these are what else reaches them.
        # 1. A workflow-level `env` (or `defaults`) is inherited by every job. With
        #    `BASH_ENV: x.sh` and `trap 'exit 0' EXIT` in x.sh, bash -e exits 0 on a failing
        #    command: every step of both required checks would go green.
        # PyYAML reads the bare key `on` as True.
        self.assertEqual(set(self.doc), {"name", True, "permissions", "concurrency", "jobs"})
        startup = re.compile(r"\b(BASH_ENV|ENV|SHELLOPTS|BASHOPTS)\b")
        for wf in ("ci.yml", "attribution-guard.yml"):
            with open(os.path.join(REPO_ROOT, ".github", "workflows", wf), encoding="utf-8") as fh:
                self.assertIsNone(startup.search(fh.read()), wf)
        # 2. `pnpm typecheck|lint|test|build|schema-validate` run package.json scripts: a
        #    `|| true` there, a pre/post hook, or a pnpm `script-shell` setting would do the
        #    same. Their commands (tsc, biome, vitest, tsx, node) exit non-zero on failure.
        # 3. #835 (round-3 verifier D1): code that runs inside the pinned `pnpm install` step
        #    can write an `.npmrc` with `script-shell` after the on-disk check below looked.
        #    install_time_problems forbids every install-time lifecycle script
        #    (INSTALL_TIME_SCRIPTS) in the root and each workspace package.json, a
        #    `.pnpmfile.cjs` or `.pnpmfile.mjs` in any letter case, a `pnpmfile`,
        #    `globalPnpmfile` or `configDependencies` setting, a `packageManager` field (a
        #    switch to another pnpm; #958 round-1 verifier D2), a `pnpm` or `dependenciesMeta`
        #    field (build-allow settings, `configDependencies`, injected local dependencies)
        #    and any dependency spec that is not a registry version, range or tag (#958
        #    round-2 verifier B1, B2). InstallTimeCode below proves each probe fails it.
        self.assertEqual(install_time_problems(REPO_ROOT), [])
        import json

        def scripts(path):
            with open(os.path.join(REPO_ROOT, path), encoding="utf-8") as fh:
                return json.load(fh)["scripts"]

        root, viewer = scripts("package.json"), scripts("viewer/package.json")
        self.assertEqual(
            {k: root[k] for k in ("typecheck", "lint", "test", "build", "schema-validate")},
            {
                "typecheck": "tsc -p tsconfig.json && tsc -p tsconfig.scripts.json && pnpm --filter viewer typecheck",
                "lint": "biome check . && pnpm --filter viewer lint",
                "test": "vitest run --exclude test/discovery/s0-live-launcher.test.ts && vitest run --pool=forks "
                "--no-file-parallelism test/discovery/s0-live-launcher.test.ts && pnpm schema-validate",
                "build": "tsc -p tsconfig.build.json",
                "schema-validate": "tsx schemas/validate-artifacts.ts",
            },
        )
        self.assertEqual(
            {k: viewer[k] for k in ("typecheck", "lint")},
            {"typecheck": "tsc -p tsconfig.json", "lint": "node scripts/generate-theme.mjs --check"},
        )
        for name, s in (("package.json", root), ("viewer/package.json", viewer)):
            hooks = [k for k in s if re.fullmatch(r"(pre|post)(typecheck|lint|test|build|schema-validate|install)", k)]
            self.assertEqual(hooks, [], name)
        for d in ("", "viewer"):
            self.assertFalse(os.path.exists(os.path.join(REPO_ROOT, d, ".npmrc")), d or "root")
        self.assertEqual(load_workflow(os.path.join(REPO_ROOT, "pnpm-workspace.yaml")), {"packages": ["viewer"]})

    def test_targeted_steps_run_the_planned_commands(self):
        steps = {s.get("name"): s for s in self.jobs["check"]["steps"]}
        t = steps["Test (targeted, files related to the change)"]
        self.assertIn('--changed "$BASE_SHA"', t["run"])
        self.assertEqual(t["env"]["BASE_SHA"], "${{ github.event.pull_request.base.sha }}")
        smoke = steps[SMOKE_STEP]
        self.assertIn("pnpm exec vitest run $SMOKE $SAFETY $SCANNERS $DOC_TESTS", smoke["run"])
        self.assertEqual(smoke["env"]["SMOKE"], "${{ needs.plan.outputs.smoke }}")
        self.assertEqual(smoke["env"]["SCANNERS"], "${{ needs.plan.outputs.scanners }}")
        self.assertEqual(smoke["env"]["SAFETY"], "${{ needs.plan.outputs.safety }}")
        self.assertEqual(smoke["env"]["DOC_TESTS"], "${{ needs.plan.outputs.doc_tests }}")
        # The launcher rerun is the same command `pnpm test` uses for that file.
        with open(os.path.join(REPO_ROOT, "package.json"), encoding="utf-8") as fh:
            import json

            test_script = json.load(fh)["scripts"]["test"]
        launcher = steps[LAUNCHER_STEP]["run"]
        self.assertIn(launcher.removeprefix("pnpm exec "), test_script)
        self.assertIn(cp.LAUNCHER_TEST, launcher)
        self.assertIn(f"--exclude {cp.LAUNCHER_TEST}", t["run"])

    def test_plan_job_exports_every_planner_output(self):
        outputs = self.jobs["plan"]["outputs"]
        for key in cp.Plan().outputs():
            if key == "reason":
                continue
            self.assertEqual(outputs.get(key), f"${{{{ steps.plan.outputs.{key} }}}}", key)

    def test_side_jobs_run_unless_the_plan_succeeded_and_says_no(self):
        for key, flag in (("m2-scorecard", "m2"), ("linux-path", "linux_path"), ("newcomer-path", "linux_path")):
            cond = self.jobs[key]["if"]
            for result in PLAN_RESULTS:
                for mode in PLAN_MODES + ("affected",):
                    for value in ("true", "false", ""):
                        ctx = {
                            "needs.plan.result": result,
                            "needs.plan.outputs.mode": mode,
                            f"needs.plan.outputs.{flag}": value,
                        }
                        skip = result == "success" and mode in ("targeted", "docs", "affected") and value == "false"
                        self.assertEqual(gh_eval(cond, ctx), not skip, (key, result, mode, value))
            self.assertFalse(gh_eval(cond, {"cancelled": True}))

    def test_required_jobs_start_whatever_the_plan_did(self):
        for key in self.required_jobs():
            cond = self.jobs[key].get("if")
            for result in PLAN_RESULTS:
                ctx = {"needs.plan.result": result}
                self.assertTrue(cond is None or gh_eval(cond, ctx), (key, result))

    def test_evaluator_rejects_what_it_cannot_evaluate(self):
        with self.assertRaises(ValueError):
            gh_eval("contains(github.event.pull_request.labels.*.name, 'x')", {})
        self.assertTrue(gh_eval("env.MODE == 'full'", {"env.MODE": "full"}))
        self.assertFalse(gh_eval("env.MODE != 'docs' && env.X == 'y'", {"env.MODE": "full"}))

    def test_full_mode_runs_the_unchanged_full_suite(self):
        steps = {s.get("name"): s for s in self.jobs["check"]["steps"]}
        self.assertEqual(steps["Test"]["run"], "pnpm test")
        self.assertEqual(steps["Test"]["if"], "env.MODE == 'full'")
        # Round 2 B1b (mutant Y18): the shared steps' commands, exactly, as `Test`'s. The
        # shards' copies equal these (test_macos_shards_run_the_check_steps).
        for name, run in (("Typecheck", "pnpm typecheck"), ("Lint", "pnpm lint"), ("Build", "pnpm build")):
            self.assertEqual(steps[name]["if"], "env.MODE != 'docs'", name)
            self.assertEqual(steps[name]["run"], run, name)
            self.assertEqual(set(steps[name]), {"name", "if", "run"}, name)

    def test_vitest_jobs_install_chromium_before_any_test_step(self):
        # #715 (RS-04): test/watch/scrubber-e2e.test.ts drives Chromium under vitest and fails,
        # never skips, without it. Every job that runs vitest suites (`check`, both macOS shards
        # of #757 and `check-affected`) installs it unconditionally, after the dependencies and
        # before its first test step, into the directory the cache restores and the tests read:
        # the same cache, path and install as the `viewer verdict budget` job.
        viewer = self.jobs["viewer-perf"]
        viewer_steps = {s.get("name"): s for s in viewer["steps"]}
        self.assertEqual(viewer["env"]["PLAYWRIGHT_BROWSERS_PATH"], BROWSERS_PATH)
        for key in ("check", "check-macos-shard", "check-affected"):
            job = self.jobs[key]
            steps = job["steps"]
            names = [s.get("name") for s in steps]
            cache = steps[names.index(CACHE_BROWSERS_STEP)]
            install = steps[names.index(INSTALL_CHROMIUM_STEP)]
            self.assertEqual(job["env"]["PLAYWRIGHT_BROWSERS_PATH"], BROWSERS_PATH, key)
            self.assertEqual(cache["uses"], viewer_steps[CACHE_BROWSERS_STEP]["uses"], key)
            self.assertEqual(cache["with"], viewer_steps[CACHE_BROWSERS_STEP]["with"], key)
            self.assertEqual(cache["with"]["path"], ".playwright-browsers", key)
            self.assertEqual(install["run"], INSTALL_CHROMIUM_RUN, key)
            for step in (cache, install):
                self.assertEqual(set(step) & {"if", "continue-on-error", "shell", "timeout-minutes"}, set(), key)
            tests = [i for i, n in enumerate(names) if n and n.startswith("Test")]
            self.assertTrue(tests, key)
            self.assertLess(names.index("Install dependencies"), names.index(CACHE_BROWSERS_STEP), key)
            self.assertLess(names.index(CACHE_BROWSERS_STEP), names.index(INSTALL_CHROMIUM_STEP), key)
            self.assertLess(names.index(INSTALL_CHROMIUM_STEP), min(tests), key)
        # The viewer job installs the same browser revision with its own (same-version) CLI.
        self.assertEqual(
            viewer_steps[INSTALL_CHROMIUM_STEP]["run"],
            INSTALL_CHROMIUM_RUN.replace("pnpm exec", "pnpm --filter viewer exec"),
        )

    def test_label_events_rerun_ci(self):
        on = self.doc.get("on") or self.doc.get(True)
        self.assertEqual(
            set(on["pull_request"]["types"]),
            {"opened", "synchronize", "reopened", "labeled", "unlabeled", "ready_for_review"},
        )


# A probe's file, as round-3 verifier D1 measured it: written at install time, it makes
# every later `pnpm <script>` exit 0.
SCRIPT_SHELL_PROBE = "echo script-shell=/usr/bin/true > .npmrc"
PNPMFILE_PROBE = "require('fs').writeFileSync('.npmrc', 'script-shell=/usr/bin/true\\n')\n"
PNPMFILE_REQUIRE = "require('./tools/hook.cjs')\n"
# Kept apart from INSTALL_TIME_SCRIPTS on purpose: dropping a name there must fail a test.
EXPECTED_INSTALL_TIME_SCRIPTS = (
    "preinstall",
    "install",
    "postinstall",
    "prepare",
    "preprepare",
    "postprepare",
    "prepublish",
    "prepublishOnly",
    "prepack",
    "postpack",
    "dependencies",
    "pnpm:devPreinstall",
)
CLASS_HUNT = "test_nothing_around_the_pinned_steps_can_mask_a_failure"


class InstallTimeCode(unittest.TestCase):
    """#835: each way to run code inside `pnpm install` fails the class-hunt test.

    Each probe is a copy of the files that test reads, with one change. The clean copy
    passes it, so a failure is the probe's.
    """

    FILES = (
        "package.json",
        "viewer/package.json",
        "pnpm-workspace.yaml",
        ".github/workflows/ci.yml",
        ".github/workflows/attribution-guard.yml",
    )

    def setUp(self):
        import shutil

        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        for rel in self.FILES:
            os.makedirs(os.path.dirname(os.path.join(self.root, rel)), exist_ok=True)
            shutil.copyfile(os.path.join(REPO_ROOT, rel), os.path.join(self.root, rel))

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, rel, text):
        with open(os.path.join(self.root, rel), "w", encoding="utf-8") as fh:
            fh.write(text)

    def edit_manifest(self, manifest, change):
        import json

        path = os.path.join(self.root, manifest)
        with open(path, encoding="utf-8") as fh:
            doc = json.load(fh)
        change(doc)
        self.write(manifest, json.dumps(doc, indent=2) + "\n")

    def add_script(self, manifest, name, command):
        self.edit_manifest(manifest, lambda doc: doc["scripts"].update({name: command}))

    def class_hunt(self):
        """Run the real class-hunt test against self.root; return its failure texts."""
        from unittest import mock

        result = unittest.TestResult()
        with mock.patch.dict(globals(), {"REPO_ROOT": self.root}):
            unittest.TestSuite([Workflow(CLASS_HUNT)]).run(result)
        self.assertEqual(result.errors, [])
        self.assertEqual(result.testsRun, 1)
        return [text for _, text in result.failures]

    def assert_class_hunt_fails(self, problem):
        failures = self.class_hunt()
        self.assertEqual(len(failures), 1, failures)
        self.assertIn(repr(problem)[1:-1], failures[0])

    def test_the_clean_copy_passes(self):
        self.assertEqual(install_time_problems(self.root), [])
        self.assertEqual(self.class_hunt(), [])

    def test_verifier_probe_prepare_writes_script_shell(self):
        # Mutant C13c of #768 round 3.
        self.add_script("package.json", "prepare", SCRIPT_SHELL_PROBE)
        self.assert_class_hunt_fails("package.json: install-time script 'prepare'")

    def test_bare_install_script(self):
        # C13i.
        self.add_script("package.json", "install", SCRIPT_SHELL_PROBE)
        self.assert_class_hunt_fails("package.json: install-time script 'install'")

    def test_viewer_prepare(self):
        # C13j: the workspace package's manifest counts as much as the root's.
        self.add_script("viewer/package.json", "prepare", SCRIPT_SHELL_PROBE)
        self.assert_class_hunt_fails("viewer/package.json: install-time script 'prepare'")

    def test_root_pnpmfile(self):
        # C15 (.cjs, what pnpm 10 loads) and C15b (.mjs). Literal names, not PNPMFILES, so a
        # name dropped there fails here. A workspace package's copy is refused as well.
        # Existence is what counts (#958 round-1 D1): the probe, an empty file and a
        # one-line `require` of another file are each refused.
        for name in (".pnpmfile.cjs", ".pnpmfile.mjs"):
            for text in (PNPMFILE_PROBE, "", PNPMFILE_REQUIRE):
                with self.subTest(name=name, text=text):
                    self.write(name, text)
                    self.assert_class_hunt_fails(f"{name}: pnpmfile")
                    os.remove(os.path.join(self.root, name))
                    rel = os.path.join("viewer", name)
                    self.write(rel, text)
                    self.assertEqual(install_time_problems(self.root), [f"{rel}: pnpmfile"])
                    os.remove(os.path.join(self.root, rel))

    def test_a_symlinked_pnpmfile(self):
        # #958 round-1 D1 (V12): pnpm loads a committed symlink's target. A symlink to a
        # file in the checkout, and a dangling one, are each refused.
        os.makedirs(os.path.join(self.root, "tools"))
        self.write("tools/hook.cjs", PNPMFILE_PROBE)
        for name in (".pnpmfile.cjs", ".pnpmfile.mjs"):
            for target in ("tools/hook.cjs", "tools/missing.cjs"):
                with self.subTest(name=name, target=target):
                    os.symlink(target, os.path.join(self.root, name))
                    self.assert_class_hunt_fails(f"{name}: pnpmfile")
                    os.remove(os.path.join(self.root, name))

    def test_a_pnpmfile_or_rc_file_in_another_letter_case(self):
        # Coordinator follow-up of #958 round 1: macOS's file system is case-insensitive.
        for name in (".PNPMFILE.cjs", ".Pnpmfile.MJS"):
            with self.subTest(name=name):
                self.write(name, "")
                self.assert_class_hunt_fails(f"{name}: pnpmfile")
                os.remove(os.path.join(self.root, name))
        self.write("viewer/.NPMRC", "pnpmfile=x.cjs\n")
        self.assertEqual(
            install_time_problems(self.root),
            ["viewer/.NPMRC: committed", "viewer/.NPMRC: pnpmfile setting 'pnpmfile'"],
        )

    def test_every_install_time_name_in_each_manifest(self):
        # Several commands, not only the probe (#958 round-1 D1, V01): the name alone is
        # refused, whatever the script runs.
        for manifest in ("package.json", "viewer/package.json"):
            for name in EXPECTED_INSTALL_TIME_SCRIPTS:
                for command in (SCRIPT_SHELL_PROBE, "true", "node tools/x.js"):
                    with self.subTest(manifest=manifest, name=name, command=command):
                        self.tearDown()
                        self.setUp()  # a fresh copy; the last one is cleaned by unittest
                        self.add_script(manifest, name, command)
                        self.assertEqual(
                            install_time_problems(self.root),
                            [f"{manifest}: install-time script {name!r}"],
                        )

    def test_verifier_probe_package_manager_and_local_dependency(self):
        # #958 round-1 verifier D2, its scratch project: a root `packageManager` that makes
        # pnpm 10.34.9 hand over to pnpm 9.15.9, and a local `file:` dependency whose
        # install scripts pnpm 9 then runs. Each leg alone fails the class hunt.
        self.edit_manifest("package.json", lambda m: m.update(packageManager="pnpm@9.15.9"))
        self.assert_class_hunt_fails("package.json: packageManager 'pnpm@9.15.9'")
        self.edit_manifest("package.json", lambda m: m.pop("packageManager"))
        self.edit_manifest("package.json", lambda m: m.setdefault("dependencies", {}).update(localdep="file:./tools/localdep"))
        self.assert_class_hunt_fails("package.json: dependencies.localdep: non-registry spec 'file:./tools/localdep'")

    def test_verifier_probes_p1_and_p4(self):
        # #958 round-2 verifier B1, its scratch projects (pnpm 10.34.9, no packageManager):
        # P4 is a bare `.tgz` path plus `pnpm.neverBuiltDependencies`; P1 is a bare directory
        # path, `dependenciesMeta` injected and the same `pnpm` field. In each, all three
        # install scripts of the local dependency ran. Each change fails the class hunt on
        # its own, and the whole probe reports every leg.
        pnpm = {"neverBuiltDependencies": ["not-a-real-package"]}
        meta = {"localdep": {"injected": True}}
        legs = (
            (lambda m: m.setdefault("dependencies", {}).update(localdep="tools/x/localdep.tgz"),
             "package.json: dependencies.localdep: non-registry spec 'tools/x/localdep.tgz'"),
            (lambda m: m.setdefault("dependencies", {}).update(localdep="tools/x/localdep"),
             "package.json: dependencies.localdep: non-registry spec 'tools/x/localdep'"),
            (lambda m: m.update(pnpm=pnpm), f"package.json: pnpm {pnpm!r}"),
            (lambda m: m.update(dependenciesMeta=meta), f"package.json: dependenciesMeta {meta!r}"),
        )
        for change, problem in legs:
            with self.subTest(problem=problem):
                self.tearDown()
                self.setUp()
                self.edit_manifest("package.json", change)
                self.assert_class_hunt_fails(problem)
        for name, changes in (("P4", (0, 2)), ("P1", (1, 2, 3))):
            with self.subTest(probe=name):
                self.tearDown()
                self.setUp()
                for i in changes:
                    self.edit_manifest("package.json", legs[i][0])
                self.assertEqual(sorted(install_time_problems(self.root)), sorted(legs[i][1] for i in changes))

    def test_verifier_probe_config_dependencies_in_the_manifest(self):
        # #958 round-2 verifier B2: pnpm 10.34.9 reads `pnpm.configDependencies` from the root
        # manifest and loads each plugin's `pnpmfile.cjs`.
        dep = {"configDependencies": {"pnpm-plugin-x": "1.0.0+sha512-AAAA"}}
        self.edit_manifest("package.json", lambda m: m.update(pnpm=dep))
        self.assert_class_hunt_fails(f"package.json: pnpm {dep!r}")

    def test_refused_fields_in_each_manifest(self):
        # Literal field names, not REFUSED_MANIFEST_FIELDS, so a name dropped there fails here.
        cases = (
            ("packageManager", ("pnpm@9.15.9", "pnpm@10.34.9", "npm@10.0.0", "")),
            ("pnpm", ({}, {"onlyBuiltDependencies": ["esbuild"]}, {"onlyBuiltDependenciesFile": "x.json"},
                      {"allowBuilds": {"esbuild": True}}, {"neverBuiltDependencies": []},
                      {"configDependencies": {}}, {"overrides": {"x": "1.0.0"}}, None)),
            ("dependenciesMeta", ({}, {"x": {"injected": True}})),
        )
        for manifest in ("package.json", "viewer/package.json"):
            for field, values in cases:
                for value in values:
                    with self.subTest(manifest=manifest, field=field, value=value):
                        self.edit_manifest(manifest, lambda m, f=field, v=value: m.update({f: v}))
                        self.assertEqual(install_time_problems(self.root), [f"{manifest}: {field} {value!r}"])
                        self.edit_manifest(manifest, lambda m, f=field: m.pop(f))

    # pnpm 10.34.9 reads each of these as a local directory or tarball, or as a git or URL
    # source (`parseBareSpecifier` and the resolvers before it), so each is refused.
    NON_REGISTRY_SPECS = (
        "file:./tools/localdep",
        "FILE:tools/localdep",
        "link:../elsewhere",
        "portal:tools/x",
        "./tools/localdep",
        "../elsewhere",
        "..",
        ".",
        "~/x",
        "/abs/x",
        "tools/x/localdep",
        "tools/x/localdep.tgz",
        "localdep.tgz",
        "localdep.TAR.GZ",
        "localdep.tar",
        ".\\tools\\x",
        "tools\\x",
        "C:x",
        " ./tools/x",
        " 1.0.0",
        "1.0.0 ",
        "workspace:./tools/x",
        "workspace:tools/x",
        "workspace:..",
        "npm:localdep@file:tools/x",
        "npm:localdep@tools/x",
        "npm:./tools/x",
        "github:o/r",
        "o/r",
        "git+https://h/r.git",
        "https://h/x.tgz",
        "catalog:",
        "$dep",
        "",
    )

    def test_non_registry_specs_in_each_field(self):
        # Literal field names, not DEPENDENCY_FIELDS, so a field dropped there fails here.
        fields = ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions")
        for manifest in ("package.json", "viewer/package.json"):
            for field in fields:
                for spec in self.NON_REGISTRY_SPECS:
                    with self.subTest(manifest=manifest, field=field, spec=spec):
                        self.edit_manifest(manifest, lambda m, f=field, s=spec: m.setdefault(f, {}).update(dep=s))
                        self.assertEqual(
                            install_time_problems(self.root),
                            [f"{manifest}: {field}.dep: non-registry spec {spec!r}"],
                        )
                        self.edit_manifest(manifest, lambda m, f=field: m[f].pop("dep"))

    def test_non_registry_specs_in_the_workspace_file(self):
        for key, body, where in (
            ("overrides", "  dep: file:./tools/x", "overrides.dep"),
            ("packageExtensions", "  host:\n    dependencies:\n      dep: link:tools/x", "packageExtensions.host.dependencies.dep"),
            ("catalog", "  dep: tools/x", "catalog.dep"),
            ("catalogs", "  extra:\n    dep: file:tools/x", "catalogs.extra.dep"),
        ):
            with self.subTest(key=key):
                self.write("pnpm-workspace.yaml", f"packages:\n  - viewer\n{key}:\n{body}\n")
                problems = install_time_problems(self.root)
                self.assertEqual(len(problems), 1, problems)
                self.assertTrue(problems[0].startswith(f"pnpm-workspace.yaml: {where}: non-registry spec "), problems)
        self.assert_class_hunt_fails("pnpm-workspace.yaml: catalogs.extra.dep: non-registry spec 'file:tools/x'")

    def test_verifier_probe_array_dependency_fields(self):
        # #1066 (#958 round-3 verifier B5), measured with pnpm 10.34.9: an array in
        # `dependencies`, `devDependencies` or `optionalDependencies` of either manifest
        # installs the checkout directory (`file:`) or tarball as dependency `0`, and the
        # walker used to return nothing for it. `resolutions` as an array is the verifier's
        # harness probe. Literal field names, so a field dropped from DEPENDENCY_FIELDS fails.
        fields = ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions")
        for manifest in ("package.json", "viewer/package.json"):
            for field in fields:
                for value in (["file:tools/x/localdep"], ["tools/x/localdep.tgz"], ["^1.0.0"], []):
                    with self.subTest(manifest=manifest, field=field, value=value):
                        self.tearDown()
                        self.setUp()
                        self.edit_manifest(manifest, lambda m, f=field, v=value: m.update({f: v}))
                        self.assert_class_hunt_fails(f"{manifest}: {field} is not a map {value!r}")
                        self.assertEqual(install_time_problems(self.root), [f"{manifest}: {field} is not a map {value!r}"])

    def test_a_dependency_field_that_is_not_a_map(self):
        # Present and not a map is refused even when the walker would pass the value: `null`,
        # a boolean, or a string that is on the allowlist.
        fields = ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions")
        for manifest in ("package.json", "viewer/package.json"):
            for field in fields:
                for value in (None, True, False, "^1.0.0", "file:tools/x/localdep", 1):
                    with self.subTest(manifest=manifest, field=field, value=value):
                        self.edit_manifest(manifest, lambda m, f=field, v=value: m.update({f: v}))
                        self.assertEqual(install_time_problems(self.root), [f"{manifest}: {field} is not a map {value!r}"])
                        self.edit_manifest(manifest, lambda m, f=field: m.pop(f))
        self.edit_manifest("viewer/package.json", lambda m: m.update(optionalDependencies=None))
        self.assert_class_hunt_fails("viewer/package.json: optionalDependencies is not a map None")

    def test_a_list_or_number_inside_a_dependency_map(self):
        # Refuse by default: below a map, only an allowed string, a boolean or `null` passes.
        for manifest in ("package.json", "viewer/package.json"):
            for value in (["file:tools/x/localdep"], ["tools/x/localdep.tgz"], ["^1.0.0"], [], 1, 1.5, {"x": ["^1"]}):
                with self.subTest(manifest=manifest, value=value):
                    self.edit_manifest(manifest, lambda m, v=value: m.setdefault("overrides", {}).update(dep=v))
                    shown = value["x"] if isinstance(value, dict) else value
                    where = "overrides.dep.x" if isinstance(value, dict) else "overrides.dep"
                    self.assertEqual(install_time_problems(self.root), [f"{manifest}: {where}: not a registry spec {shown!r}"])
                    self.edit_manifest(manifest, lambda m: m.pop("overrides"))
        self.edit_manifest("package.json", lambda m: m["devDependencies"].update(localdep=["file:tools/x/localdep"]))
        self.assert_class_hunt_fails("package.json: devDependencies.localdep: not a registry spec ['file:tools/x/localdep']")

    def test_a_list_in_the_workspace_file(self):
        for key, body in (
            ("overrides", "  - file:tools/x"),
            ("catalog", "  - ^1"),
            ("catalogs", "  extra:\n    - tools/x"),
            ("packageExtensions", "  host:\n    dependencies:\n      - link:tools/x"),
        ):
            with self.subTest(key=key):
                self.write("pnpm-workspace.yaml", f"packages:\n  - viewer\n{key}:\n{body}\n")
                problems = install_time_problems(self.root)
                self.assertEqual(len(problems), 1, problems)
                self.assertIn(": not a registry spec [", problems[0])
        self.assert_class_hunt_fails("pnpm-workspace.yaml: packageExtensions.host.dependencies: not a registry spec ['link:tools/x']")

    def test_verifier_probe_proto_key(self):
        # #1066 (#958 round-3 verifier B5), measured with pnpm 10.34.9: a top-level
        # `"__proto__": {"dependencies": {...}}` installs its specs. A `__proto__` key is
        # refused anywhere in either manifest, whatever it holds.
        cases = (
            ({"__proto__": {"dependencies": {"localdep": "tools/x/localdep.tgz"}}}, ["__proto__"]),
            ({"__proto__": {"dependencies": ["file:tools/x/localdep"]}}, ["__proto__"]),
            ({"__proto__": {}}, ["__proto__"]),
            ({"__proto__": None}, ["__proto__"]),
            ({"dependencies": {"__proto__": {"localdep": "^1"}}}, ["dependencies.__proto__"]),
            ({"files": [{"__proto__": 1}]}, ["files[0].__proto__"]),
            ({"x": {"__proto__": {"__proto__": "y"}}}, ["x.__proto__", "x.__proto__.__proto__"]),
        )
        for manifest in ("package.json", "viewer/package.json"):
            for change, paths in cases:
                with self.subTest(manifest=manifest, change=change):
                    self.tearDown()
                    self.setUp()
                    self.edit_manifest(manifest, lambda m, c=change: m.update(c))
                    self.assertEqual(install_time_problems(self.root), [f"{manifest}: __proto__ key at {p}" for p in paths])
                    self.assert_class_hunt_fails(f"{manifest}: __proto__ key at {paths[0]}")

    def test_registry_and_workspace_specs_pass(self):
        for spec in (
            "^1.0.0",
            "1.32.2",
            "~1.2.3",
            ">=1.0.0 <2",
            "1 || 2",
            "1.x",
            "*",
            "1.0.0-beta.1+build.5",
            "latest",
            "x-file-y",
            "workspace:*",
            "workspace:^",
            "workspace:~",
            "workspace:^1.0.0",
            "npm:other@^1",
            "npm:@scope/other@1.0.0",
            "npm:other",
        ):
            with self.subTest(spec=spec):
                self.edit_manifest("package.json", lambda m, s=spec: m["devDependencies"].update(dep=s))
                self.assertEqual(install_time_problems(self.root), [])
        # A nested map is walked, and a non-string leaf (`peerDependenciesMeta`) is not a spec.
        self.write(
            "pnpm-workspace.yaml",
            "packages:\n  - viewer\npackageExtensions:\n  host:\n    dependencies:\n      dep: ^1\n"
            "    peerDependenciesMeta:\n      dep:\n        optional: true\n",
        )
        self.assertEqual(install_time_problems(self.root), [])

    def test_other_script_names_pass(self):
        # The check is exact names, not prefixes: these are not run by an install.
        for name in ("prepare-docs", "installer", "dev", "e2e", "pnpm:dev", "Prepare"):
            with self.subTest(name=name):
                self.add_script("package.json", name, "true")
                self.assertEqual(install_time_problems(self.root), [])

    def test_pnpmfile_settings_in_the_workspace_file(self):
        for key in ("pnpmfile", "globalPnpmfile", "global-pnpmfile", "configDependencies"):
            with self.subTest(key=key):
                self.write("pnpm-workspace.yaml", f"packages:\n  - viewer\n{key}: elsewhere.cjs\n")
                self.assertEqual(
                    install_time_problems(self.root),
                    [f"pnpm-workspace.yaml: pnpmfile setting {key!r}"],
                )
        self.assert_class_hunt_fails("pnpm-workspace.yaml: pnpmfile setting 'configDependencies'")

    def test_pnpmfile_settings_in_a_committed_rc_file(self):
        for d in ("", "viewer"):
            for key, line in (
                ("pnpmfile", "pnpmfile=elsewhere.cjs"),
                ("global-pnpmfile", "global-pnpmfile=elsewhere.cjs"),
                ("globalPnpmfile", "  globalPnpmfile = elsewhere.cjs"),  # ini trims the line
                ("configDependencies", "\tconfigDependencies=x"),
            ):
                with self.subTest(d=d, key=key):
                    rc = os.path.join(d, ".npmrc")
                    self.write(rc, f"# comment\n{line}\n")
                    self.assertEqual(
                        install_time_problems(self.root),
                        [f"{rc}: committed", f"{rc}: pnpmfile setting {key!r}"],
                    )
                    os.remove(os.path.join(self.root, rc))

    def test_a_workspace_package_that_is_not_a_plain_directory_fails_closed(self):
        for package in ("*", "viewer/**", "../elsewhere", "!viewer", 7):
            with self.subTest(package=package):
                self.write("pnpm-workspace.yaml", f"packages:\n  - viewer\n  - {package!r}\n")
                self.assertEqual(
                    install_time_problems(self.root),
                    [f"pnpm-workspace.yaml: package {package!r} is not a plain directory"],
                )

    def test_a_missing_or_malformed_manifest_fails_closed(self):
        os.remove(os.path.join(self.root, "viewer", "package.json"))
        self.assertEqual(install_time_problems(self.root), ["viewer/package.json: unreadable (FileNotFoundError)"])
        self.write("viewer/package.json", '{"scripts": []}\n')
        self.assertEqual(install_time_problems(self.root), ["viewer/package.json: scripts is not an object"])

    def test_a_malformed_workspace_file_fails_closed(self):
        # #958 round-1 non-blocking: each fail-closed branch has a test of its own.
        self.write("pnpm-workspace.yaml", "- viewer\n")
        self.assertEqual(install_time_problems(self.root), ["pnpm-workspace.yaml: not a mapping"])
        self.write("pnpm-workspace.yaml", "packages: viewer\n")
        self.assertEqual(install_time_problems(self.root), ["pnpm-workspace.yaml: packages is not a list"])


WORKFLOWS = os.path.join(REPO_ROOT, ".github", "workflows")
# The two non-required macOS jobs taken off the PR path (#678, lead decision
# tcb-outer-20261129T1347Z): job id -> check name.
POST_MERGE_JOBS = {
    "agent-macos": "myco-agent tests (macos-latest)",
    "newcomer-path-macos": "newcomer path (macos-latest)",
}
# The sixth required check lives in its own workflow.
REQUIRED_ALL = REQUIRED | {"attribution guard"}
# The only triggers that keep a workflow off the pull request path (round-1 N1): an
# allow-list, not a deny-list of PR events, so `workflow_run`, `workflow_call`,
# `workflow_dispatch`, `merge_group` or any other event counts as reachable from a PR.
# `push` must be limited to main (path filters only narrow it); `schedule` is nightly.
OFF_PR_EVENTS = {"push", "schedule"}
OFF_PR_PUSH_KEYS = {"branches", "paths", "paths-ignore"}

# Every required check's workflow triggers and job `if`, exactly as they were before the
# macOS queue relief. A required check must not gain (or lose) a trigger condition.
REQUIRED_TRIGGERS = {
    "ci.yml": {
        "push": {"branches": ["main"]},
        "pull_request": {
            "types": ["opened", "synchronize", "reopened", "labeled", "unlabeled", "ready_for_review"]
        },
    },
    "attribution-guard.yml": {"pull_request": {"types": ["opened", "synchronize", "reopened", "edited"]}},
}
CHECK_IF = "${{ !cancelled() && (needs.plan.result != 'success' || needs.plan.outputs.mode != 'affected') }}"
REQUIRED_IFS = {
    "check (ubuntu-latest)": CHECK_IF,
    "check (macos-latest)": CHECK_IF,
    "myco-agent tests (ubuntu-latest)": "${{ !cancelled() }}",
    "runtime guest agent tests (ubuntu-latest)": "${{ !cancelled() }}",
    "secret scan (gitleaks)": None,
    "attribution guard": None,
}


def workflow_triggers(doc):
    on = doc.get("on", doc.get(True))
    if isinstance(on, str):
        return {on: None}
    if isinstance(on, list):
        return {t: None for t in on}
    return dict(on or {})


def all_workflows():
    out = {}
    for f in sorted(os.listdir(WORKFLOWS)):
        if f.endswith((".yml", ".yaml")):
            out[f] = load_workflow(os.path.join(WORKFLOWS, f))
    return out


def off_pr_path(doc):
    """True only when every trigger of the workflow is a push to main or a schedule."""
    on = workflow_triggers(doc)
    if not on or set(on) - OFF_PR_EVENTS:
        return False
    if "push" in on:
        push = on["push"]
        if not isinstance(push, dict) or set(push) - OFF_PR_PUSH_KEYS or push.get("branches") != ["main"]:
            return False
    return True


class UnresolvedRunner(AssertionError):
    """A `runs-on` that cannot be reduced to literal labels: fail closed (round-1 D1)."""


MATRIX_REF = re.compile(r"^\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}$")
# #1011: the one conditional form the shards use, as scripts/ci-hygiene-check.py reads it:
# `${{ github.event_name == '<event>' && '<label>' || '<label>' }}`. The job can run on
# either label, so both are returned (a superset: neither can hide as "not macOS").
EVENT_REF = re.compile(
    r"^\$\{\{\s*github\.event_name\s*==\s*'[a-z_]+'\s*&&\s*'([^'$]+)'\s*\|\|\s*'([^'$]+)'\s*\}\}$"
)


def matrix_values(job, key):
    """Every value `matrix.<key>` can take: the key's list plus every `include` entry's value.

    `exclude` only removes combinations, so it is ignored (the result is a superset).
    """
    matrix = (job.get("strategy") or {}).get("matrix")
    if matrix is None:
        raise UnresolvedRunner(f"runs-on uses matrix.{key} but the job has no matrix")
    if not isinstance(matrix, dict):
        raise UnresolvedRunner(f"matrix is an expression, not a literal: {matrix!r}")
    values = []
    if key in matrix:
        own = matrix[key]
        if not isinstance(own, list):
            raise UnresolvedRunner(f"matrix.{key} is not a literal list: {own!r}")
        values.extend(own)
    include = matrix.get("include") or []
    if not isinstance(include, list):
        raise UnresolvedRunner(f"matrix.include is not a literal list: {include!r}")
    for entry in include:
        if not isinstance(entry, dict):
            raise UnresolvedRunner(f"matrix.include entry is not a mapping: {entry!r}")
        if key in entry:
            values.append(entry[key])
    if not values:
        raise UnresolvedRunner(f"matrix.{key} has no value")
    out = set()
    for v in values:
        labels = v if isinstance(v, list) else [v]
        for label in labels:
            if not isinstance(label, str) or "${{" in label:
                raise UnresolvedRunner(f"matrix.{key} value is not a literal label: {label!r}")
            out.add(label)
    return out


def job_runners(job):
    """Every runner label a job can run on, resolved through any matrix key and `include`.

    Raises UnresolvedRunner for anything that is not a literal label, a plain
    `${{ matrix.<key> }}` reference or the #1011 event conditional (EVENT_REF, both labels),
    so an unreadable runner can never pass as "not macOS".
    A job that calls a reusable workflow in this repo has no runner of its own: the called
    file is read as a workflow in its own right.
    """
    if "runs-on" not in job:
        uses = job.get("uses")
        if isinstance(uses, str) and uses.startswith("./.github/workflows/"):
            return set()
        raise UnresolvedRunner(f"job has no runs-on: {job!r}")
    runs_on = job["runs-on"]
    if isinstance(runs_on, dict):
        if set(runs_on) - {"group", "labels"} or "labels" not in runs_on:
            raise UnresolvedRunner(f"runs-on mapping without literal labels: {runs_on!r}")
        runs_on = runs_on["labels"]
    entries = runs_on if isinstance(runs_on, list) else [runs_on]
    if not entries:
        raise UnresolvedRunner("runs-on is empty")
    out = set()
    for entry in entries:
        if not isinstance(entry, str) or not entry:
            raise UnresolvedRunner(f"runs-on entry is not a string: {entry!r}")
        if "${{" in entry:
            event = EVENT_REF.match(entry.strip())
            if event:
                out |= {event.group(1), event.group(2)}
                continue
            ref = MATRIX_REF.match(entry.strip())
            if not ref:
                raise UnresolvedRunner(f"runs-on expression is not a plain matrix reference: {entry!r}")
            out |= matrix_values(job, ref.group(1))
        else:
            out.add(entry)
    return out


def is_macos(label):
    return str(label).lower().startswith("macos")


class MacosPostMerge(unittest.TestCase):
    """#678 macOS queue relief: the non-required macOS jobs never run on a pull request."""

    @classmethod
    def setUpClass(cls):
        cls.workflows = all_workflows()
        cls.doc = cls.workflows["macos-post-merge.yml"]
        cls.ci = cls.workflows["ci.yml"]

    def test_post_merge_runs_only_on_main_pushes_and_nightly(self):
        on = workflow_triggers(self.doc)
        self.assertEqual(set(on), {"push", "schedule"})
        self.assertEqual(on["push"], {"branches": ["main"]})
        crons = [entry["cron"] for entry in on["schedule"]]
        self.assertEqual(len(crons), 1)
        minute, hour, dom, month, dow = crons[0].split()
        # Once a day, at a fixed minute and hour.
        self.assertTrue(minute.isdigit() and hour.isdigit(), crons[0])
        self.assertEqual((dom, month, dow), ("*", "*", "*"))
        # Least privilege, and no run cancels another (a nightly failure stays visible).
        self.assertEqual(self.doc["permissions"], {"contents": "read"})
        self.assertIs(self.doc["concurrency"]["cancel-in-progress"], False)
        self.assertIn("github.run_id", self.doc["concurrency"]["group"])

    def test_the_two_jobs_live_only_in_post_merge_and_run_on_each_of_its_triggers(self):
        self.assertEqual({k: j["name"] for k, j in self.doc["jobs"].items()}, POST_MERGE_JOBS)
        for key, job in self.doc["jobs"].items():
            self.assertEqual(job_runners(job), {"macos-latest"}, key)
            # No `if` and no `needs`: they run on every main push and every nightly run, and
            # `continue-on-error` would turn a red nightly run green.
            for k in ("if", "needs", "continue-on-error", "strategy"):
                self.assertNotIn(k, job, (key, k))
            for step in job["steps"]:
                self.assertNotIn("continue-on-error", step, (key, step))
                # A step `if` could skip the test and leave the job green (round-1 D2, V4;
                # the required ubuntu `agent` job's `if: env.RUN == 'true'` is never true
                # here). The one allowed: the artifact upload runs `always()`.
                if "if" in step:
                    self.assertTrue(str(step.get("uses", "")).startswith("actions/upload-artifact@"), (key, step))
                    self.assertEqual(step["if"], "always()", (key, step))
        for f, doc in self.workflows.items():
            if f == "macos-post-merge.yml":
                continue
            names = set(check_names(doc["jobs"]))
            self.assertFalse(names & set(POST_MERGE_JOBS.values()), f)
            self.assertFalse(set(doc["jobs"]) & set(POST_MERGE_JOBS), f)

    def test_the_two_jobs_never_run_on_a_pull_request(self):
        # Wherever a job with one of these names is defined, its workflow runs only on a
        # push to main or a schedule.
        seen = set()
        for f, doc in self.workflows.items():
            names = check_names(doc["jobs"])
            for name in POST_MERGE_JOBS.values():
                if name in names:
                    seen.add(name)
                    self.assertTrue(off_pr_path(doc), (f, name))
        self.assertEqual(seen, set(POST_MERGE_JOBS.values()))

    def test_every_runner_resolves_to_literal_labels(self):
        # Fail closed: a `runs-on` this file cannot read is an error, never "not macOS".
        for f, doc in self.workflows.items():
            for key, job in doc["jobs"].items():
                self.assertTrue(job_runners(job) or "uses" in job, (f, key))

    def test_post_merge_holds_no_required_check(self):
        # So a nightly or main-push failure here can never change a required-check result.
        self.assertFalse(set(check_names(self.doc["jobs"])) & REQUIRED_ALL)

    def test_on_a_pull_request_macos_runs_only_the_required_check(self):
        # Every macOS job a PR can start: the shards behind `check (macos-latest)`, and the
        # viewer budget, which runs on a PR only with the `perf` label. Any workflow with a
        # trigger other than a push to main or a schedule counts as reachable from a PR,
        # and runners are resolved through every matrix key and `include` entry.
        on_pr = set()
        for f, doc in self.workflows.items():
            if off_pr_path(doc):
                continue
            for key, job in doc["jobs"].items():
                if any(is_macos(r) for r in job_runners(job)):
                    on_pr.add((f, key))
        self.assertEqual(on_pr, {("ci.yml", "check-macos-shard"), ("ci.yml", "viewer-perf")})
        self.assertEqual(
            self.ci["jobs"]["viewer-perf"]["if"],
            "github.event_name == 'push' || contains(github.event.pull_request.labels.*.name, 'perf')",
        )

    def test_no_required_check_gains_a_trigger_condition(self):
        found = {}
        for f, doc in self.workflows.items():
            names = check_names(doc["jobs"])
            hits = {n: names[n] for n in REQUIRED_ALL if n in names}
            if not hits:
                continue
            self.assertEqual(workflow_triggers(doc), REQUIRED_TRIGGERS[f], f)
            for name, key in hits.items():
                found[name] = doc["jobs"][key].get("if")
        self.assertEqual(found, REQUIRED_IFS)
        # The required macOS check keeps running on every pull request event.
        self.assertIn("pull_request", workflow_triggers(self.ci))

    def test_the_agent_macos_job_runs_the_required_agent_job_commands(self):
        agent = self.ci["jobs"]["agent"]
        mac = self.doc["jobs"]["agent-macos"]
        # Kept from main's #678 test (round-2 D3): the required ubuntu job keeps its name and
        # a static ubuntu-latest runner, so a required "(ubuntu-latest)" check cannot run on
        # another OS, version or matrix with every test green.
        self.assertEqual(agent["name"], "myco-agent tests (ubuntu-latest)")
        self.assertEqual(agent["runs-on"], "ubuntu-latest")
        self.assertEqual(mac["name"], "myco-agent tests (macos-latest)")
        self.assertNotIn(mac["name"], REQUIRED)
        self.assertEqual(mac["runs-on"], "macos-latest")
        runs = lambda job: [s["run"] for s in job["steps"] if s.get("name") in ("Install", "Test")]  # noqa: E731
        self.assertEqual(runs(mac), runs(agent))
        self.assertEqual(runs(mac), ["pip install -e . pytest", "pytest -v"])
        self.assertEqual(mac["defaults"], agent["defaults"])


class RunnerResolution(unittest.TestCase):
    """The helpers behind MacosPostMerge read every runner and trigger shape (round-1 D1, N1)."""

    def test_literal_and_list_runners(self):
        self.assertEqual(job_runners({"runs-on": "ubuntu-latest"}), {"ubuntu-latest"})
        self.assertEqual(job_runners({"runs-on": ["macos-15", "arm64"]}), {"macos-15", "arm64"})
        self.assertEqual(job_runners({"runs-on": {"group": "g", "labels": ["macos-latest"]}}), {"macos-latest"})

    def test_matrix_os(self):
        job = {"runs-on": "${{ matrix.os }}", "strategy": {"matrix": {"os": ["macos-latest", "ubuntu-latest"]}}}
        self.assertEqual(job_runners(job), {"macos-latest", "ubuntu-latest"})

    def test_matrix_include_only(self):
        # Verifier V10.
        job = {"runs-on": "${{ matrix.os }}", "strategy": {"matrix": {"include": [{"os": "macos-latest"}]}}}
        self.assertEqual(job_runners(job), {"macos-latest"})

    def test_any_matrix_key(self):
        # Verifier V10b, and a key list plus include, without spaces in the expression.
        job = {"runs-on": "${{ matrix.runner }}", "strategy": {"matrix": {"runner": ["macos-latest"]}}}
        self.assertEqual(job_runners(job), {"macos-latest"})
        job = {
            "runs-on": "${{matrix.box}}",
            "strategy": {"matrix": {"box": ["ubuntu-latest"], "include": [{"box": "macos-14"}, {"other": 1}]}},
        }
        self.assertEqual(job_runners(job), {"ubuntu-latest", "macos-14"})

    def test_event_conditional_resolves_to_both_labels(self):
        # #1011: either branch can run, so both are candidates; this case was in the
        # fail-closed list below before #1011 and now resolves to a superset instead.
        job = {"runs-on": "${{ github.event_name == 'push' && 'macos-latest' || 'ubuntu-latest' }}"}
        self.assertEqual(job_runners(job), {"macos-latest", "ubuntu-latest"})
        job = {"runs-on": "${{ github.event_name == 'pull_request' && 'macos-15-intel' || 'macos-latest' }}"}
        self.assertEqual(job_runners(job), {"macos-15-intel", "macos-latest"})

    def test_fails_closed_on_anything_unresolvable(self):
        bad = [
            # Any other conditional shape stays unresolvable (#1011 resolves exactly one).
            {"runs-on": "${{ inputs.os == 'x' && 'macos-latest' || 'ubuntu-latest' }}"},
            {"runs-on": "${{ github.event_name == 'push' && inputs.runner || 'ubuntu-latest' }}"},
            {"runs-on": "${{ github.event_name == 'push' && 'macos-latest' || inputs.runner }}"},
            {"runs-on": "${{ github.event_name == 'push' && 'macos-latest' }}"},
            {"runs-on": "${{ github.event_name == 'push' && '${{ inputs.os }}' || 'ubuntu-latest' }}"},
            {"runs-on": "${{ matrix.os }}"},
            {"runs-on": "${{ matrix.os }}", "strategy": {"matrix": "${{ fromJSON(needs.plan.outputs.m) }}"}},
            {"runs-on": "${{ matrix.os }}", "strategy": {"matrix": {"runner": ["macos-latest"]}}},
            {"runs-on": "${{ matrix.os }}", "strategy": {"matrix": {"os": "${{ fromJSON(x) }}"}}},
            {"runs-on": "${{ matrix.os }}", "strategy": {"matrix": {"include": [{"os": "${{ inputs.os }}"}]}}},
            {"runs-on": "${{ matrix.os }}", "strategy": {"matrix": {"include": "${{ fromJSON(x) }}"}}},
            {"runs-on": ["ubuntu-latest", "${{ inputs.extra }}"]},
            {"runs-on": {"group": "g"}},
            {"runs-on": []},
            {"steps": []},
            {"uses": "someone/else/.github/workflows/mac.yml@v1"},
        ]
        for job in bad:
            with self.assertRaises(UnresolvedRunner, msg=job):
                job_runners(job)
        self.assertEqual(job_runners({"uses": "./.github/workflows/local.yml"}), set())

    def test_macos_label_is_case_insensitive(self):
        self.assertTrue(is_macos("macOS-latest"))
        self.assertTrue(is_macos("macos-15"))
        self.assertFalse(is_macos("ubuntu-latest"))

    def test_only_main_pushes_and_schedules_are_off_the_pr_path(self):
        self.assertTrue(off_pr_path({"on": {"push": {"branches": ["main"]}, "schedule": [{"cron": "1 2 * * *"}]}}))
        self.assertTrue(off_pr_path({"on": {"schedule": [{"cron": "1 2 * * *"}]}}))
        self.assertTrue(off_pr_path({"on": {"push": {"branches": ["main"], "paths": ["agent/**"]}}}))
        on_pr = [
            # Verifier V8: a run of CI starts this workflow for every PR run.
            {"on": {"workflow_run": {"workflows": ["CI"], "types": ["completed"]}}},
            {"on": {"pull_request": None}},
            {"on": {"pull_request_target": None}},
            {"on": ["push", "pull_request"]},
            {"on": "push"},
            {"on": {"push": None}},
            {"on": {"push": {"branches": ["main", "dev"]}}},
            {"on": {"push": {"branches": ["main"], "tags": ["v*"]}}},
            {"on": {"push": {"branches-ignore": ["x"]}}},
            {"on": {"workflow_call": None}},
            {"on": {"workflow_dispatch": None}},
            {"on": {"merge_group": None}},
            {"on": {"schedule": [{"cron": "1 2 * * *"}], "issue_comment": None}},
            {},
        ]
        for doc in on_pr:
            self.assertFalse(off_pr_path(doc), doc)


if __name__ == "__main__":
    unittest.main()
