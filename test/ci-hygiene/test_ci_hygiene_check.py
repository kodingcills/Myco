"""Tests for scripts/ci-hygiene-check.py (M2-14, plan label, Linear pending).

Run: python3 -m unittest discover -s test/ci-hygiene -v

Each test seeds one violation into an otherwise clean workflow and asserts the checker
fails with that rule, so every rule is shown to bite; the clean fixture and this repo's
real workflows must pass.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(HERE))
SCRIPT = os.path.join(REPO_ROOT, "scripts", "ci-hygiene-check.py")

spec = importlib.util.spec_from_file_location("ci_hygiene_check", SCRIPT)
assert spec and spec.loader
chk = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = chk  # dataclasses look their module up here
spec.loader.exec_module(chk)

SHA = "11d5960a326750d5838078e36cf38b85af677262"

CLEAN = f"""\
name: CI
on:
  push:
    branches: [main]
  pull_request:
permissions:
  contents: read
jobs:
  check:
    strategy:
      matrix:
        os: [macos-latest, ubuntu-latest]
        include:
          - os: windows-2022
    runs-on: ${{{{ matrix.os }}}}
    steps:
      - uses: actions/checkout@{SHA} # v4.4.0
        with:
          persist-credentials: false
      - uses: ./.github/actions/local
      - run: echo hi
  lint:
    runs-on: ubuntu-24.04
    steps:
      - uses: docker://alpine@sha256:{"a" * 64}
  call:
    uses: octo/repo/.github/workflows/reuse.yml@{SHA} # v1.0.0
  guard:
    name: attribution guard
    runs-on: ubuntu-latest
    steps:
      - run: echo guard
"""

# The required-check list write_tree seeds by default (#836). CLEAN reports each of these,
# plus `attribution guard`, exactly once.
FIXTURE_REQUIRED = ["check (ubuntu-latest)", "lint"]

# A trivially green job, in a workflow of its own, that reports `name` (#836).
GREEN = """\
name: Imposter
on:
  pull_request:
permissions:
  contents: read
jobs:
  fake:
    name: {name}
    runs-on: ubuntu-latest
    steps:
      - run: "true"
"""


def write_tree(
    root: str,
    workflows: dict[str, str],
    actions: dict[str, str] | None = None,
    required: object = FIXTURE_REQUIRED,
) -> None:
    """Seed a repo tree. `required` is the `required` list of scripts/ci-required-checks.json
    (a str is written verbatim as the file; None writes no file)."""
    if required is not None:
        os.makedirs(os.path.join(root, "scripts"), exist_ok=True)
        with open(os.path.join(root, "scripts", "ci-required-checks.json"), "w", encoding="utf-8") as fh:
            fh.write(required if isinstance(required, str) else json.dumps({"required": required}))
    wf = os.path.join(root, ".github", "workflows")
    os.makedirs(wf, exist_ok=True)
    for name, text in workflows.items():
        with open(os.path.join(wf, name), "w", encoding="utf-8") as fh:
            fh.write(textwrap.dedent(text))
    for name, text in (actions or {}).items():
        d = os.path.join(root, ".github", "actions", name)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "action.yml"), "w", encoding="utf-8") as fh:
            fh.write(textwrap.dedent(text))


def check(workflow: str, actions: dict[str, str] | None = None):
    with tempfile.TemporaryDirectory() as root:
        write_tree(root, {"ci.yml": workflow}, actions)
        return chk.run(root)


def mutate(old: str, new: str, base: str = CLEAN) -> str:
    assert old in base, old
    return base.replace(old, new, 1)


class CleanInputs(unittest.TestCase):
    def test_clean_fixture_passes(self):
        code, res, err = check(CLEAN)
        self.assertEqual(res.violations, [])
        self.assertEqual((code, err), (0, ""))
        self.assertEqual((res.workflows, res.jobs, res.uses), (1, 4, 4))

    def test_this_repo_passes(self):
        code, res, _ = chk.run(REPO_ROOT)
        self.assertEqual(res.violations, [])
        self.assertEqual(code, 0)
        self.assertGreaterEqual(res.workflows, 1)
        self.assertGreater(res.uses, 0)

    def test_cli_ok_line_and_exit_code(self):
        p = subprocess.run([sys.executable, SCRIPT], capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertRegex(p.stdout, r"^CI HYGIENE OK: \d+ workflow files")

    def test_no_workflows_is_an_error_not_a_pass(self):
        with tempfile.TemporaryDirectory() as root:
            code, _, err = chk.run(root)
        self.assertEqual(code, 2)
        self.assertIn("no workflow files", err)

    def test_unparseable_workflow_is_an_error(self):
        code, _, err = check("on: [push\n")
        self.assertEqual(code, 2)
        self.assertIn("does not parse", err)


class Violations(unittest.TestCase):
    def assertRule(self, workflow: str, rule: str, actions: dict[str, str] | None = None):
        code, res, err = check(workflow, actions)
        self.assertEqual(err, "")
        self.assertEqual(code, 1, f"expected a {rule} violation")
        rules = {v.split()[1] for v in res.violations}
        self.assertIn(rule, rules, res.violations)
        return res.violations

    # pull_request_target, in each trigger syntax
    def test_pull_request_target_mapping(self):
        self.assertRule(mutate("  pull_request:\n", "  pull_request_target:\n"), "pull-request-target")

    def test_pull_request_target_list_and_string(self):
        head = "on:\n  push:\n    branches: [main]\n  pull_request:\n"
        self.assertRule(mutate(head, "on: [push, pull_request_target]\n"), "pull-request-target")
        self.assertRule(mutate(head, "on: pull_request_target\n"), "pull-request-target")
        self.assertRule(mutate(head, '"on": pull_request_target\n'), "pull-request-target")

    # runners
    def test_self_hosted_string(self):
        self.assertRule(mutate("runs-on: ubuntu-24.04", "runs-on: self-hosted"), "runner")

    def test_self_hosted_label_list(self):
        self.assertRule(
            mutate("runs-on: ubuntu-24.04", "runs-on: [self-hosted, macOS, ARM64]"), "runner"
        )

    def test_self_hosted_mixed_with_hosted_label(self):
        self.assertRule(mutate("runs-on: ubuntu-24.04", "runs-on: [ubuntu-latest, self-hosted]"), "runner")

    def test_runner_group(self):
        self.assertRule(
            mutate("runs-on: ubuntu-24.04", "runs-on:\n      group: mac-mini\n      labels: [x]"),
            "runner",
        )

    def test_self_hosted_through_matrix(self):
        self.assertRule(mutate("[macos-latest, ubuntu-latest]", "[macos-latest, self-hosted]"), "runner")
        self.assertRule(mutate("- os: windows-2022", "- os: tiffany-mac"), "runner")

    def test_unresolvable_runner_expression(self):
        self.assertRule(
            mutate("runs-on: ubuntu-24.04", "runs-on: ${{ inputs.runner }}"), "runner"
        )
        self.assertRule(
            mutate("os: [macos-latest, ubuntu-latest]", "os: ${{ fromJSON(inputs.oses) }}"), "runner"
        )

    def test_event_conditional_runner_checks_both_labels(self):
        # #1011: the one conditional form resolved; each branch must be a hosted label.
        expr = "runs-on: ${{ github.event_name == 'pull_request' && 'macos-15-intel' || 'macos-latest' }}"
        code, res, err = check(mutate("runs-on: ubuntu-24.04", expr))
        self.assertEqual((code, err, res.violations), (0, "", []))
        self.assertRule(mutate("runs-on: ubuntu-24.04", expr.replace("'macos-15-intel'", "'tiffany-mac'")), "runner")
        self.assertRule(mutate("runs-on: ubuntu-24.04", expr.replace("'macos-latest'", "'self-hosted'")), "runner")

    def test_other_conditional_runner_expressions_stay_unresolvable(self):
        for expr in (
            "${{ inputs.os == 'x' && 'macos-15-intel' || 'macos-latest' }}",
            "${{ github.event_name == 'pull_request' && inputs.runner || 'macos-latest' }}",
            "${{ github.event_name == 'pull_request' && 'macos-15-intel' || inputs.runner }}",
            "${{ github.event_name == 'pull_request' && 'macos-15-intel' }}",
        ):
            violations = self.assertRule(mutate("runs-on: ubuntu-24.04", f"runs-on: {expr}"), "runner")
            self.assertTrue(any("cannot resolve" in v for v in violations), (expr, violations))

    def test_missing_runs_on(self):
        self.assertRule(mutate("    runs-on: ubuntu-24.04\n", ""), "runner")

    # pinning
    def test_unpinned_tag(self):
        self.assertRule(mutate(f"actions/checkout@{SHA} # v4.4.0", "actions/checkout@v4"), "unpinned-action")

    def test_unpinned_branch_and_short_sha(self):
        self.assertRule(mutate(f"actions/checkout@{SHA}", "actions/checkout@main"), "unpinned-action")
        self.assertRule(mutate(f"actions/checkout@{SHA}", f"actions/checkout@{SHA[:7]}"), "unpinned-action")

    def test_unpinned_reusable_workflow(self):
        self.assertRule(mutate(f"reuse.yml@{SHA} # v1.0.0", "reuse.yml@v1"), "unpinned-action")

    def test_docker_tag(self):
        self.assertRule(mutate(f"alpine@sha256:{'a' * 64}", "alpine:3.20"), "unpinned-action")

    def test_unpinned_in_local_composite_action(self):
        action = """\
        name: local
        runs:
          using: composite
          steps:
            - uses: actions/setup-node@v4
        """
        self.assertRule(CLEAN, "unpinned-action", {"local": action})

    def test_pin_without_version_comment(self):
        self.assertRule(mutate(f"actions/checkout@{SHA} # v4.4.0", f"actions/checkout@{SHA}"), "pin-comment")

    # permissions
    def test_missing_top_level_permissions(self):
        self.assertRule(mutate("permissions:\n  contents: read\n", ""), "top-level-permissions")

    def test_write_all_read_all_and_write_scope(self):
        for perms in ("permissions: write-all\n", "permissions: read-all\n",
                      "permissions:\n  contents: write\n"):
            with self.subTest(perms=perms):
                self.assertRule(
                    mutate("permissions:\n  contents: read\n", perms), "top-level-permissions"
                )

    def test_empty_permissions_is_fine(self):
        code, res, _ = check(mutate("permissions:\n  contents: read\n", "permissions: {}\n"))
        self.assertEqual((code, res.violations), (0, []))

    def test_job_widens_token(self):
        self.assertRule(
            mutate("  lint:\n", "  lint:\n    permissions:\n      pull-requests: write\n"),
            "job-permissions",
        )

    # workflow_run
    def test_workflow_run_with_job_write(self):
        wf = mutate("  pull_request:\n", "  workflow_run:\n    workflows: [CI]\n")
        wf = mutate("  lint:\n", "  lint:\n    permissions:\n      contents: write\n", wf)
        self.assertRule(wf, "workflow-run-write")

    def test_workflow_run_with_default_token(self):
        wf = mutate("  pull_request:\n", "  workflow_run:\n    workflows: [CI]\n")
        wf = mutate("permissions:\n  contents: read\n", "", wf)
        self.assertRule(wf, "workflow-run-write")

    def test_workflow_run_read_only_is_allowed(self):
        wf = mutate("  pull_request:\n", "  workflow_run:\n    workflows: [CI]\n")
        code, res, _ = check(wf)
        self.assertEqual((code, res.violations), (0, []))

    def test_cli_reports_violation_lines_and_exit_1(self):
        with tempfile.TemporaryDirectory() as root:
            write_tree(root, {"bad.yml": mutate("  pull_request:\n", "  pull_request_target:\n")})
            p = subprocess.run([sys.executable, SCRIPT, "--root", root], capture_output=True, text=True)
        self.assertEqual(p.returncode, 1)
        self.assertIn("VIOLATION pull-request-target .github/workflows/bad.yml", p.stderr)
        self.assertIn("CI HYGIENE FAILED: 1 violations", p.stdout)


def green(name: str) -> str:
    return GREEN.format(name=json.dumps(name))


def check_tree(workflows: dict[str, str], required: object = FIXTURE_REQUIRED):
    with tempfile.TemporaryDirectory() as root:
        write_tree(root, workflows, required=required)
        return chk.run(root)


def matrix_job(name: str | None, matrix: str, jid: str = "fake") -> str:
    """An imposter workflow whose job `jid` has the given `name` (None: no name) and the
    given `strategy.matrix` body (YAML lines indented 8 spaces)."""
    wf = green("x").replace("  fake:\n", f"  {jid}:\n")
    wf = wf.replace("    name: \"x\"\n", "" if name is None else f"    name: {json.dumps(name)}\n")
    return wf.replace("    runs-on: ubuntu-latest\n", "    strategy:\n      matrix:\n" + matrix + "    runs-on: ubuntu-latest\n")


def unique_violations(res) -> list[str]:
    return [v for v in res.violations if v.split()[1] == "required-check-unique"]


class RequiredCheckUnique(unittest.TestCase):
    """#836 (#768 N2): each required check name comes from exactly one check run, so a PR
    cannot add a trivially green job that reports a required name."""

    def assertDuplicate(self, workflows: dict[str, str], name: str):
        code, res, err = check_tree(workflows)
        self.assertEqual((code, err), (1, ""), res.violations)
        hits = [v for v in unique_violations(res) if f"`{name}`" in v]
        self.assertEqual(len(hits), 1, res.violations)
        return hits[0]

    def test_clean_fixture_reports_each_required_name_once(self):
        code, res, _ = check_tree({"ci.yml": CLEAN})
        self.assertEqual((code, res.violations), (0, []))

    def test_a_second_workflow_reporting_a_required_name_fails(self):
        for name in FIXTURE_REQUIRED + ["attribution guard"]:
            with self.subTest(name=name):
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": green(name)}, name)
                self.assertIn(".github/workflows/extra.yml job fake", v)
                self.assertIn(".github/workflows/ci.yml job", v)
                self.assertIn("reported by 2 check runs", v)

    def test_a_yaml_extension_workflow_counts_too(self):
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yaml": green("lint")}, "lint")

    def test_a_second_job_in_the_same_workflow_fails(self):
        wf = CLEAN + "  lint-again:\n    name: lint\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n"
        v = self.assertDuplicate({"ci.yml": wf}, "lint")
        self.assertIn("job lint-again", v)

    def test_a_matrix_name_template_is_expanded(self):
        wf = green("check (${{ matrix.os }})").replace(
            "    runs-on: ubuntu-latest\n",
            "    strategy:\n      matrix:\n        os: [ubuntu-latest]\n    runs-on: ${{ matrix.os }}\n",
        )
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")

    def test_a_matrix_job_without_a_name_gets_its_values_appended(self):
        wf = green("x").replace("    name: \"x\"\n", "").replace("  fake:\n", "  check:\n").replace(
            "    runs-on: ubuntu-latest\n",
            "    strategy:\n      matrix:\n        os: [ubuntu-latest]\n    runs-on: ${{ matrix.os }}\n",
        )
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")

    def test_a_job_id_without_a_name_is_its_check_name(self):
        wf = green("x").replace("    name: \"x\"\n", "").replace("  fake:\n", "  lint:\n")
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "lint")

    def test_a_matrix_include_entry_is_expanded(self):
        wf = green("check (${{ matrix.os }})").replace(
            "    runs-on: ubuntu-latest\n",
            "    strategy:\n      matrix:\n        os: [windows-2022]\n        include:\n"
            "          - os: ubuntu-latest\n    runs-on: ${{ matrix.os }}\n",
        )
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")

    def test_a_matrix_exclude_entry_is_applied(self):
        # Excluded combinations report nothing: excluding ubuntu from the real job leaves the
        # required name unreported, and an imposter whose ubuntu combination is excluded is fine.
        code, res, _ = check(mutate("          - os: windows-2022\n",
                                    "          - os: windows-2022\n        exclude:\n"
                                    "          - os: ubuntu-latest\n"))
        self.assertEqual(code, 1)
        self.assertIn("reported by 0 check runs", " ".join(unique_violations(res)))
        wf = green("check (${{ matrix.os }})").replace(
            "    runs-on: ubuntu-latest\n",
            "    strategy:\n      matrix:\n        os: [ubuntu-latest, windows-2022]\n        exclude:\n"
            "          - os: ubuntu-latest\n    runs-on: ${{ matrix.os }}\n",
        )
        code, res, _ = check_tree({"ci.yml": CLEAN, "extra.yml": wf})
        self.assertEqual(unique_violations(res), [])

    def test_one_job_reporting_a_name_twice_fails(self):
        v = self.assertDuplicate(
            {"ci.yml": mutate("[macos-latest, ubuntu-latest]", "[macos-latest, ubuntu-latest, ubuntu-latest]")},
            "check (ubuntu-latest)",
        )
        self.assertIn("reported by 2 check runs", v)

    def test_a_case_or_whitespace_variant_fails(self):
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": green("Check (Ubuntu-Latest)")}, "check (ubuntu-latest)")
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": green(" LINT ")}, "lint")

    def test_a_name_expression_that_could_render_a_required_name_fails(self):
        for name, target in (("${{ inputs.n }}", "lint"), ("${{ inputs.a }}int", "lint"),
                             ("check (${{ github.event.x }})", "check (ubuntu-latest)"),
                             ("check (${{ matrix['os'] }})", "check (ubuntu-latest)")):
            with self.subTest(name=name):
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": green(name)}, target)
                self.assertIn("could be by 1 more", v)

    def test_an_unresolvable_matrix_could_report_any_value(self):
        wf = green("x").replace("    name: \"x\"\n", "").replace("  fake:\n", "  check:\n").replace(
            "    runs-on: ubuntu-latest\n",
            "    strategy:\n      matrix:\n        os: ${{ fromJSON(inputs.oses) }}\n    runs-on: ubuntu-latest\n",
        )
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")

    def test_an_expression_name_that_cannot_render_a_required_name_passes(self):
        # tif-170-race-diagnostics.yml's job is named `race x${{ inputs.runs || 1 }}`.
        code, res, _ = check_tree({"ci.yml": CLEAN, "extra.yml": green("race x${{ inputs.runs || 1 }}")})
        self.assertEqual((code, res.violations), (0, []))

    def test_a_reusable_call_reports_name_slash_called_job(self):
        # A reusable-workflow call job that runs reports `<name> / <called job>`. Skipped, it
        # reports its bare name (#1008 B3), so a call named `lint` is a second source.
        runs = chk.job_check_runs("call", {"name": "lint", "uses": "o/r/.github/workflows/w.yml@x"}, "w")
        self.assertEqual([r.text() for r in runs], ["lint / <any>", "lint"])
        self.assertEqual(runs[1].where, "w, if skipped")
        v = self.assertDuplicate({"ci.yml": mutate("  call:\n", "  call:\n    name: lint\n")}, "lint")
        self.assertIn("job call, if skipped ('lint')", v)

    def test_a_required_name_no_job_reports_fails(self):
        v = self.assertDuplicate({"ci.yml": mutate("  lint:\n", "  lint2:\n")}, "lint")
        self.assertIn("reported by 0 check runs", v)

    def test_attribution_guard_is_always_required(self):
        v = self.assertDuplicate({"ci.yml": mutate("    name: attribution guard\n", "")}, "attribution guard")
        self.assertIn("reported by 0 check runs", v)

    # Round 2 (verdict D1, D2, N1 to N3).

    def test_an_include_only_matrix_keeps_every_entry_in_either_order(self):
        # D1: GitHub runs one job per entry of an include-only matrix.
        for entries in (("ubuntu-latest", "windows-2022"), ("windows-2022", "ubuntu-latest")):
            with self.subTest(entries=entries):
                include = "".join(f"          - os: {e}\n" for e in entries)
                wf = matrix_job("check (${{ matrix.os }})", "        include:\n" + include)
                self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        self.assertEqual(
            chk.matrix_combos({"strategy": {"matrix": {"include": [{"os": "a"}, {"os": "b"}, {"os": "c"}]}}}),
            [{"os": "a"}, {"os": "b"}, {"os": "c"}],
        )

    def test_an_include_entry_never_extends_a_combination_an_earlier_entry_added(self):
        # D1, with axes: two ubuntu runs on GitHub, so one job reports the name twice.
        wf = matrix_job("check (${{ matrix.os }})",
                        "        os: [windows-2022]\n        include:\n"
                        "          - os: ubuntu-latest\n          - os: ubuntu-latest\n            x: 1\n")
        v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        self.assertIn("reported by 3 check runs", v)

    def test_include_follows_githubs_documented_example(self):
        # The worked example in GitHub's "Expanding or adding matrix configurations".
        matrix = {
            "fruit": ["apple", "pear"],
            "animal": ["cat", "dog"],
            "include": [
                {"color": "green"},
                {"color": "pink", "animal": "cat"},
                {"fruit": "apple", "shape": "circle"},
                {"fruit": "banana"},
                {"fruit": "banana", "animal": "cat"},
            ],
        }
        self.assertEqual(chk.matrix_combos({"strategy": {"matrix": matrix}}), [
            {"fruit": "apple", "animal": "cat", "color": "pink", "shape": "circle"},
            {"fruit": "apple", "animal": "dog", "color": "green", "shape": "circle"},
            {"fruit": "pear", "animal": "cat", "color": "pink"},
            {"fruit": "pear", "animal": "dog", "color": "green"},
            {"fruit": "banana"},
            {"fruit": "banana", "animal": "cat"},
        ])

    def test_an_expression_among_the_matrix_values_could_report_any_value(self):
        # D2: GitHub evaluates expressions in matrix values, so the checker must not read
        # `${{ 'ubuntu-latest' }}` as literal text. It fails closed instead.
        shapes = {
            "axis value": ("check (${{ matrix.os }})", "        os: [\"${{ 'ubuntu-latest' }}\"]\n"),
            "include value": ("check (${{ matrix.os }})",
                              "        include:\n          - os: \"${{ 'ubuntu-latest' }}\"\n"),
            "exclude value": ("check (${{ matrix.os }})",
                              "        os: [ubuntu-latest, windows-2022]\n        exclude:\n"
                              "          - os: \"${{ 'ubuntu-latest' }}\"\n"),
            "nested value": ("check (${{ matrix.os }})", "        os: [{a: \"${{ x }}\"}]\n"),
            "key": ("check (${{ matrix.os }})", "        \"${{ inputs.k }}\": [x]\n        os: [y]\n"),
        }
        for shape, (name, matrix) in shapes.items():
            with self.subTest(shape=shape):
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": matrix_job(name, matrix)},
                                         "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)
        with self.subTest(shape="unnamed job, values suffix"):
            wf = matrix_job(None, "        os: [\"${{ 'ubuntu-latest' }}\"]\n", jid="check")
            v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
            self.assertIn("could be by 1 more", v)
        self.assertIsNone(chk.matrix_combos({"strategy": {"matrix": {"os": ["${{ 'a' }}"]}}}))

    def test_a_null_or_blank_name_falls_back_to_the_job_id(self):
        # N1.
        for name in ("null", "''", "'  '"):
            with self.subTest(name=name):
                wf = green("x").replace("    name: \"x\"\n", f"    name: {name}\n").replace("  fake:\n", "  lint:\n")
                self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "lint")
        wf = matrix_job("x", "        os: [ubuntu-latest]\n", jid="check").replace("    name: \"x\"\n", "    name:\n")
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")

    def test_an_empty_or_non_axis_exclude_entry_is_unresolvable(self):
        # N2: it must not silently drop every combination.
        for entry in ("{}", "{arch: x64}"):
            with self.subTest(entry=entry):
                wf = matrix_job("check (${{ matrix.os }})",
                                f"        os: [ubuntu-latest]\n        exclude:\n          - {entry}\n")
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)

    def test_a_required_name_whose_only_source_could_match_fails(self):
        # N3 (V2): a could-match source alone is not exactly one source.
        v = self.assertDuplicate({"ci.yml": mutate("  lint:\n", "  lint:\n    name: ${{ inputs.n }}\n")}, "lint")
        self.assertIn("reported by 0 check runs, could be by 1 more", v)

    def test_a_multi_key_exclude_entry_removes_only_combinations_matching_every_key(self):
        # N3 (V3): `os: ubuntu-latest, v: 2` does not exclude the ubuntu/1 combination.
        wf = matrix_job("check (${{ matrix.os }})",
                        "        os: [ubuntu-latest, windows-2022]\n        v: [1]\n        exclude:\n"
                        "          - os: ubuntu-latest\n            v: 2\n")
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        wf = wf.replace("            v: 2\n", "            v: 1\n")
        code, res, _ = check_tree({"ci.yml": CLEAN, "extra.yml": wf})
        self.assertEqual(unique_violations(res), [])

    def test_a_mapping_matrix_value_could_render_any_text(self):
        # N3 (V9).
        wf = matrix_job("check (${{ matrix.os }})", "        os: [{a: 1}]\n")
        v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        self.assertIn("could be by 1 more", v)

    # Round 3 (verdict B1, B2, N1 to N3).

    def test_a_matrix_reference_in_other_letter_case_reads_the_key(self):
        # B1: GitHub's contexts ignore letter case, so `matrix.OS` reads `os`. Never `check ()`.
        shapes = {
            "upper key": ("check (${{ matrix.OS }})", "        os: [ubuntu-latest]\n"),
            "mixed key, include-only": ("check (${{ matrix.Os }})", "        include:\n          - os: ubuntu-latest\n"),
            "context name": ("check (${{ MATRIX.os }})", "        os: [ubuntu-latest]\n"),
        }
        for shape, (name, matrix) in shapes.items():
            with self.subTest(shape=shape):
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": matrix_job(name, matrix)},
                                         "check (ubuntu-latest)")
                self.assertIn("reported by 2 check runs, could be by 0 more", v)
        self.assertEqual(chk.name_parts("check (${{ matrix.OS }})", {"os": "ubuntu-latest"}),
                         ["check (", "ubuntu-latest", ")"])

    def test_a_matrix_key_the_combination_lacks_could_render_any_text(self):
        # B1, failing closed: what GitHub renders for a missing key is not certain.
        wf = matrix_job("check (${{ matrix.arch }}ubuntu-latest)", "        os: [ubuntu-latest]\n")
        v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        self.assertIn("could be by 1 more", v)
        self.assertIs(chk.name_parts("${{ matrix.arch }}", {"os": "x"})[1], chk.ANY)

    def test_matrix_keys_that_differ_only_in_letter_case_are_unresolvable(self):
        # B1 and N2: `OS` beside `os` has no certain reading, so the matrix fails closed.
        shapes = {
            "include key": "        os: [windows-2022]\n        include:\n          - OS: ubuntu-latest\n",
            "two axes": "        os: [windows-2022]\n        OS: [ubuntu-latest]\n",
            "exclude key": "        os: [ubuntu-latest, windows-2022]\n        exclude:\n          - OS: windows-2022\n",
            "include keyword case": "        os: [windows-2022]\n        Include:\n          - os: ubuntu-latest\n",
        }
        for shape, matrix in shapes.items():
            with self.subTest(shape=shape):
                v = self.assertDuplicate({"ci.yml": CLEAN,
                                          "extra.yml": matrix_job("check (${{ matrix.os }})", matrix)},
                                         "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)

    def test_a_closing_brace_pair_inside_a_string_does_not_end_the_expression(self):
        # B2: the whole name is one expression; it could render `check (ubuntu-latest)`.
        shapes = {
            "string literal": "${{ 'check (ubuntu-latest)' || '}}' }}",
            "with a matrix": "${{ 'check (ubuntu-latest)' || '}}' }}",
            "escaped quote": "${{ 'it''s }}' && 'check (ubuntu-latest)' }}",
            "unterminated": "check (${{ 'ubuntu-latest) }} x",
            "unterminated, no close": "check (${{ inputs.x ",
        }
        for shape, name in shapes.items():
            with self.subTest(shape=shape):
                wf = (matrix_job(name, "        os: [ubuntu-latest]\n") if shape == "with a matrix"
                      else green(name))
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)
        self.assertEqual(chk.expressions("${{ 'a' || '}}' }}"), [(0, 18, None)])
        self.assertEqual(chk.expressions("x${{ matrix.os }}y${{ b }}"), [(1, 17, " matrix.os "), (18, 26, " b ")])
        # A quote makes the expression run to the LAST `}}`, the reading that matches the most.
        self.assertEqual(chk.name_parts("${{ '}}' }} (${{ matrix.os }})", {"os": "u"}), ["", chk.ANY, ")"])

    def test_a_matrix_name_with_another_expression_may_also_get_the_values_suffix(self):
        # Whether GitHub appends ` (values)` to a name holding a non-matrix expression is not
        # certain, so the name also matches any trailing text.
        wf = matrix_job("${{ inputs.p }}check", "        os: [ubuntu-latest]\n")
        v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        self.assertIn("could be by 1 more", v)
        # Without a matrix there is no suffix to add: tif-170's name still passes.
        code, res, _ = check_tree({"ci.yml": CLEAN, "extra.yml": green("${{ inputs.p }}check")})
        self.assertEqual(unique_violations(res), [])

    def test_matrix_values_a_comparison_could_confuse_are_unresolvable(self):
        # N1: Python reads `1 == True`; whether GitHub's exclude does is not certain.
        for other in ("true", "1.0", "'1'"):
            with self.subTest(other=other):
                wf = matrix_job("check (${{ matrix.os }})",
                                f"        os: [ubuntu-latest]\n        n: [1]\n        exclude:\n"
                                f"          - n: {other}\n")
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)
        wf = matrix_job("check (${{ matrix.os }})",
                        "        os: [windows-2022, ubuntu-latest]\n        exclude:\n          - os: Ubuntu-Latest\n")
        self.assertIn("could be by 1 more",
                      self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)"))
        self.assertIsNone(chk.matrix_combos({"strategy": {"matrix": {"n": [1], "exclude": [{"n": True}]}}}))
        # Identical values are fine.
        self.assertEqual(chk.matrix_combos({"strategy": {"matrix": {"n": [1, 2], "exclude": [{"n": 2}]}}}),
                         [{"n": 1}])

    def test_an_include_entry_re_adds_an_excluded_combination(self):
        # N3 (W9): GitHub applies exclude before include.
        wf = matrix_job("check (${{ matrix.os }})",
                        "        os: [ubuntu-latest, windows-2022]\n        exclude:\n          - os: ubuntu-latest\n"
                        "        include:\n          - os: ubuntu-latest\n")
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")

    def test_a_non_mapping_entry_or_non_list_axis_is_unresolvable(self):
        # N3 (W10, W11).
        shapes = {
            "include entry": "        include:\n          - ubuntu-latest\n",
            "exclude entry": "        os: [ubuntu-latest, windows-2022]\n        exclude:\n          - ubuntu-latest\n",
            "axis": "        os: ubuntu-latest\n",
        }
        for shape, matrix in shapes.items():
            with self.subTest(shape=shape):
                v = self.assertDuplicate({"ci.yml": CLEAN,
                                          "extra.yml": matrix_job("check (${{ matrix.os }})", matrix)},
                                         "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)

    # #1008 (the #978 round-3 verdict, B3 and B4).

    def test_a_skipped_matrix_job_reports_its_bare_name(self):
        # B3: the job-level `if` is evaluated before the matrix is applied, so a skipped matrix
        # job reports one check run under its name before expansion: here the bare name.
        skipped = matrix_job("check (ubuntu-latest)", "        v: [1]\n").replace(
            "    strategy:\n", "    if: github.event_name == 'workflow_dispatch'\n    strategy:\n")
        shapes = {
            "verifier's shape": skipped,
            "no if": matrix_job("check (ubuntu-latest)", "        v: [1]\n"),
            "unresolvable matrix": matrix_job("check (ubuntu-latest)",
                                              "        v: ${{ fromJSON(needs.a.outputs.m) }}\n"),
            "every combination excluded": matrix_job("check (ubuntu-latest)",
                                                     "        v: [1]\n        exclude:\n          - v: 1\n"),
            "unnamed, job id": matrix_job(None, "        v: [1]\n", jid="lint"),
        }
        for shape, wf in shapes.items():
            with self.subTest(shape=shape):
                target = "lint" if shape == "unnamed, job id" else "check (ubuntu-latest)"
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, target)
                self.assertIn("job fake, if skipped" if shape != "unnamed, job id" else "job lint, if skipped", v)
        self.assertEqual([r.text() for r in chk.job_check_runs("j", {"name": "n", "strategy": {"matrix": {"v": [1]}}}, "w")],
                         ["n (1)", "n"])

    def test_a_skipped_matrix_job_named_by_matrix_references_reports_the_template(self):
        # B3: check run 142048991785 on #978 is `viewer verdict budget (${{ matrix.os }})`,
        # skipped. The template, and the empty rendering, are counted; neither is a required
        # name, so this repo's `check-macos` and `viewer-perf` jobs still pass.
        runs = chk.job_check_runs("j", {"name": "check (${{ matrix.os }})",
                                        "strategy": {"matrix": {"os": ["windows-2022"]}}}, "w")
        self.assertEqual([r.text() for r in runs],
                         ["check (windows-2022)", "check (${{ matrix.os }})", "check ()"])
        code, res, _ = check_tree({"ci.yml": CLEAN, "extra.yml": matrix_job("check (${{ matrix.os }})",
                                                                             "        os: [windows-2022]\n")})
        self.assertEqual(unique_violations(res), [])
        # The empty rendering can be a required name: refused.
        wf = matrix_job("check (ubuntu-latest)${{ matrix.v }}", "        v: [x]\n")
        v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        self.assertIn("if skipped ('check (ubuntu-latest)')", v)
        # Any other expression in a skipped matrix job's name is ANY.
        wf = matrix_job("${{ inputs.n }}", "        v: [x]\n")
        self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")

    def test_a_skipped_job_without_a_matrix_is_counted_once(self):
        # A plain job's skipped name is its name: no second run for the same job.
        self.assertEqual(len(chk.job_check_runs("lint", {"runs-on": "ubuntu-latest"}, "w")), 1)
        # A reading that matches the same names as one already counted is not counted twice.
        runs = chk.job_check_runs("j", {"name": "${{ inputs.a }}", "strategy": {"matrix": {"v": [1]}}}, "w")
        self.assertEqual(len(runs), 1)

    def test_yaml_1_1_scalars_never_merge_values_github_keeps_apart(self):
        # B4: PyYAML reads `on` as true, `010` as 8 and `1_000` as 1000; GitHub (YAML 1.2)
        # reads `on` as text, `010` as 10 and `1_000` as text. Each matrix is unresolvable.
        shapes = {
            "on vs true": "        os: [ubuntu-latest]\n        f: [true]\n        exclude:\n          - f: on\n",
            "010 vs 8": "        os: [ubuntu-latest]\n        n: [8]\n        exclude:\n          - n: 010\n",
            "1_000 vs 1000": "        os: [ubuntu-latest]\n        n: [1000]\n        exclude:\n          - n: 1_000\n",
            "include on vs true": "        os: [windows-2022]\n        f: [true]\n        include:\n"
                                  "          - f: on\n            os: ubuntu-latest\n"
                                  "          - f: true\n            os: windows-2022\n",
            "1e3 vs 1000": "        os: [ubuntu-latest]\n        n: [1000]\n        exclude:\n          - n: 1e3\n",
        }
        for shape, matrix in shapes.items():
            with self.subTest(shape=shape):
                v = self.assertDuplicate({"ci.yml": CLEAN,
                                          "extra.yml": matrix_job("check (${{ matrix.os }})", matrix)},
                                         "check (ubuntu-latest)")
                self.assertIn("could be by", v)
        # Quoted, the same values are read exactly: `'on'` is not `true`, so ubuntu is kept.
        wf = matrix_job("check (${{ matrix.os }})",
                        "        os: [ubuntu-latest]\n        f: [true]\n        exclude:\n          - f: 'on'\n")
        self.assertIn("reported by 2 check runs, could be by 0 more",
                      self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)"))

    def test_the_yaml_1_2_sure_loader_marks_every_disputed_plain_scalar(self):
        def read(text: str) -> object:
            return chk.yaml.load(text, Loader=chk.Yaml12SureLoader)
        for text in ("on", "off", "yes", "No", "010", "0o7", "0x1F", "1_000", "1e3", "1.0", ".5",
                     "-0", "+1", "1:30", "2026-11-30", "<<", "=", "123456789012345", "!!str x", "!!int 1",
                     ".inf"):
            with self.subTest(text=text):
                self.assertEqual(read(f"k: {text}\n"), {"k": chk.Unsure(text.removeprefix("!!str ").removeprefix("!!int "))})
        for text, value in (("ubuntu-latest", "ubuntu-latest"), ("true", True), ("False", False), ("null", None),
                            ("~", None), ("0", 0), ("12", 12), ("-3", -3), ("'on'", "on"), ('"010"', "010")):
            with self.subTest(text=text):
                self.assertEqual(read(f"k: {text}\n"), {"k": value})
        self.assertEqual(read("on: x\n"), {chk.Unsure("on"): "x"})

    def test_an_unsure_job_id_name_or_job_key_could_report_any_name(self):
        # B4 for the other places a reported name comes from.
        shapes = {
            "unsure name": green("x").replace("    name: \"x\"\n", "    name: yes\n"),
            "number name": green("x").replace("    name: \"x\"\n", "    name: 5\n"),
            "unsure job id": green("x").replace("    name: \"x\"\n", "").replace("  fake:\n", "  yes:\n"),
            "merge key in a job": green("x").replace("    name: \"x\"\n", "    <<: {name: lint}\n"),
            "merge key at the top": green("x") + "<<: {}\n",
        }
        for shape, wf in shapes.items():
            with self.subTest(shape=shape):
                self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "lint")
        # A non-text value elsewhere in a job, or a quoted name, changes nothing.
        wf = green("x").replace("    name: \"x\"\n", "    name: 'yes'\n    timeout-minutes: 1.5\n")
        code, res, _ = check_tree({"ci.yml": CLEAN, "extra.yml": wf})
        self.assertEqual(unique_violations(res), [])

    # #1012 round 2 (verdict D1 to D3, N1 to N5, coordinator follow-up on `.YML`).

    def test_a_node_with_the_non_specific_tag_is_never_trusted(self):
        # D1: PyYAML resolves `! "true"` as the boolean true; YAML 1.2 reads the text `true`.
        shapes = {
            "! \"true\" vs true": "        f: [true]\n        exclude:\n          - f: ! \"true\"\n",
            "! \"8\" vs 8": "        n: [8]\n        exclude:\n          - n: ! \"8\"\n",
            "! 'null' vs null": "        f: [null]\n        exclude:\n          - f: ! 'null'\n",
            "plain ! true vs true": "        f: [true]\n        exclude:\n          - f: ! true\n",
        }
        for shape, rest in shapes.items():
            with self.subTest(shape=shape):
                wf = matrix_job("check (${{ matrix.os }})", "        os: [ubuntu-latest]\n" + rest)
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)

        def read(text: str) -> object:
            return chk.yaml.load(text, Loader=chk.Yaml12SureLoader)
        self.assertEqual(read('k: ! "true"\n'), {"k": chk.Unsure("true")})
        self.assertEqual(read("k: ! 8\n"), {"k": chk.Unsure("8")})
        self.assertEqual(read("k: ! [a]\n"), {"k": chk.Unsure("<tagged sequence>")})
        self.assertEqual(read("k: !!map {a: b}\n"), {"k": chk.Unsure("<tagged mapping>")})
        # A tagged job or `jobs:` mapping could report any name.
        for shape, wf in {"tagged job": green("x").replace("  fake:\n", "  fake: !!map\n"),
                          "tagged jobs": green("x").replace("jobs:\n", "jobs: !\n")}.items():
            with self.subTest(shape=shape):
                self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "lint")

    def test_nested_matrix_values_a_comparison_could_confuse_are_unresolvable(self):
        # D2: Python reads `{a: 1} == {a: true}`; whether GitHub's exclude does is not certain.
        shapes = {
            "mapping, 1 vs true": "        cfg: [{a: 1}]\n        exclude:\n          - cfg: {a: true}\n",
            "list, 1 vs true": "        cfg: [[1]]\n        exclude:\n          - cfg: [true]\n",
            "mapping key case": "        cfg: [{a: x}]\n        exclude:\n          - cfg: {A: x}\n",
            "mapping value case": "        cfg: [{a: x}]\n        exclude:\n          - cfg: {a: X}\n",
            "mapping key order": "        cfg: [{a: 1, b: 2}]\n        exclude:\n          - cfg: {b: 2, a: 1}\n",
            "deeper": "        cfg: [{a: [{b: 1}]}]\n        exclude:\n          - cfg: {a: [{b: true}]}\n",
        }
        for shape, rest in shapes.items():
            with self.subTest(shape=shape):
                wf = matrix_job("check (${{ matrix.os }})", "        os: [ubuntu-latest]\n" + rest)
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)
        self.assertIsNone(chk.matrix_combos({"strategy": {"matrix": {"cfg": [{"a": 1}],
                                                                     "exclude": [{"cfg": {"a": True}}]}}}))
        # Round 3 (E1, E2): a nested value is refused, not modelled, so even an identical
        # nested exclude, read exactly in round 2, is now unresolvable.
        wf = matrix_job("check (${{ matrix.os }})",
                        "        os: [ubuntu-latest]\n        cfg: [{a: 1}]\n        exclude:\n          - cfg: {a: 1}\n")
        v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        self.assertIn("could be by 1 more", v)

    def test_an_empty_or_null_value_in_the_values_suffix_could_render_any_text(self):
        # D3: GitHub may keep an empty segment, drop it, or drop the suffix: not certain.
        shapes = {
            "empty string": (None, "        os: [ubuntu-latest]\n        e: ['']\n"),
            "null": ("check", "        os: [ubuntu-latest]\n        e: [null]\n"),
            "blank": ("check", "        os: [ubuntu-latest]\n        e: [' ']\n"),
            "added by include": ("check", "        os: [ubuntu-latest]\n        include:\n          - e: ''\n"),
            "empty axis first": (None, "        e: ['']\n        os: [ubuntu-latest]\n"),
        }
        for shape, (name, matrix) in shapes.items():
            with self.subTest(shape=shape):
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": matrix_job(name, matrix, jid="check")},
                                         "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)
        runs = chk.job_check_runs("j", {"name": "check", "strategy": {"matrix": {"os": ["u"], "e": [""]}}}, "w")
        self.assertEqual([r.text() for r in runs], ["check<any>", "check"])
        # A value that renders as text keeps the exact suffix.
        wf = matrix_job("check", "        os: [ubuntu-latest]\n        e: [x]\n")
        code, res, _ = check_tree({"ci.yml": CLEAN, "extra.yml": wf})
        self.assertEqual(unique_violations(res), [])

    def test_matrix_keys_in_other_letter_case_make_the_values_suffix_unresolvable(self):
        # N1 (T4, Z4): an unnamed job's suffix holds every value, so only the key check refuses.
        shapes = {
            "two axes": "        os: [ubuntu-latest]\n        OS: [ubuntu-latest]\n",
            "include key": "        os: [ubuntu-latest]\n        include:\n          - OS: ubuntu-latest\n",
        }
        for shape, matrix in shapes.items():
            with self.subTest(shape=shape):
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": matrix_job(None, matrix, jid="check")},
                                         "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)
        # N1 (Z9): two keys in one combination that differ only in letter case read ANY.
        self.assertIs(chk.combo_value({"os": "a", "OS": "b"}, "os"), chk.ANY)

    def test_a_strategy_that_is_an_expression_reports_the_bare_name_if_skipped(self):
        # N2 (S4): `strategy:` as an expression is a matrix the checker cannot resolve.
        wf = green("check (ubuntu-latest)").replace(
            "    runs-on: ubuntu-latest\n", "    strategy: ${{ fromJSON(needs.a.outputs.s) }}\n    runs-on: ubuntu-latest\n")
        v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        self.assertIn("job fake, if skipped", v)

    def test_unsure_keys_anywhere_a_job_could_hide_are_refused(self):
        shapes = {
            # N3 (X6): any unsure top-level key, not only `<<`.
            "unsure top-level key": green("x") + "yes: {}\n",
            # N4: a merge key under `jobs:` whatever its value.
            "merge key under jobs, list": green("x").replace("jobs:\n", "jobs:\n  <<: []\n"),
            "merge key under jobs, named mapping": green("x").replace(
                "jobs:\n", "jobs:\n  <<: {name: x, runs-on: ubuntu-latest}\n"),
            "unsure job id with a name": green("x").replace("  fake:\n", "  yes:\n"),
            # N5: a duplicate key keeps the last value in PyYAML.
            "duplicate name": green("x").replace("    name: \"x\"\n", "    name: lint\n    name: x\n"),
            "duplicate job id": green("x").replace(
                "jobs:\n", "jobs:\n  fake:\n    name: lint\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n"),
        }
        for shape, wf in shapes.items():
            with self.subTest(shape=shape):
                self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "lint")
        self.assertEqual(chk.yaml.load("k: 1\nk: 2\n", Loader=chk.Yaml12SureLoader),
                         {"k": 2, chk.Unsure("<duplicate key>"): None})
        # N3 (X12): an unsure value elsewhere in `strategy` makes the matrix unresolvable.
        wf = matrix_job("check (${{ matrix.os }})", "        os: [windows-2022]\n").replace(
            "    strategy:\n", "    strategy:\n      fail-fast: off\n")
        v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        self.assertIn("could be by 1 more", v)

    def test_a_workflow_file_with_an_upper_case_extension_counts_too(self):
        # Coordinator follow-up: `discover()` read only lower-case `.yml` and `.yaml`.
        for ext in ("YML", "Yaml"):
            with self.subTest(ext=ext):
                self.assertDuplicate({"ci.yml": CLEAN, f"extra.{ext}": green("lint")}, "lint")

    # #1012 round 3 (verdict E1, E2, N2, and the design note on one comparison everywhere).

    def test_a_nested_mapping_key_python_could_confuse_is_unresolvable(self):
        # E1: Python reads `{1: x} == {True: x}`; GitHub's mapping keys are text.
        shapes = {
            "1 vs true": "        cfg: [{1: x}]\n        exclude:\n          - cfg: {true: x}\n",
            "0 vs false": "        cfg: [{0: x}]\n        exclude:\n          - cfg: {false: x}\n",
            "swapped": "        cfg: [{true: x}]\n        exclude:\n          - cfg: {1: x}\n",
            "deeper": "        cfg: [{a: [{1: x}]}]\n        exclude:\n          - cfg: {a: [{true: x}]}\n",
            "block style": "        cfg:\n          - 1: x\n        exclude:\n          - cfg:\n              true: x\n",
        }
        for shape, rest in shapes.items():
            with self.subTest(shape=shape):
                wf = matrix_job("check (${{ matrix.os }})", "        os: [ubuntu-latest]\n" + rest)
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)
        self.assertIsNone(chk.matrix_combos({"strategy": {"matrix": {"cfg": [{1: "x"}],
                                                                     "exclude": [{"cfg": {True: "x"}}]}}}))
        # A matrix key that is not text (an axis, an include key) is refused too.
        wf = matrix_job(None, "        os: [ubuntu-latest]\n        1: [x]\n", jid="check")
        v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "check (ubuntu-latest)")
        self.assertIn("could be by 1 more", v)
        self.assertIsNone(chk.matrix_combos({"strategy": {"matrix": {"os": ["u"], "include": [{1: "x"}]}}}))
        self.assertIsNone(chk.matrix_combos({"strategy": {"matrix": {"os": ["u"], "exclude": [{None: "u"}]}}}))

    def test_a_mapping_or_list_matrix_value_beside_a_real_value_is_unresolvable(self):
        # E2: how GitHub renders a container in the ` (values)` suffix is not certain.
        shapes = {
            "empty mapping": ("check", "        os: [ubuntu-latest]\n        e: [{}]\n"),
            "empty list": ("check", "        os: [ubuntu-latest]\n        e: [[]]\n"),
            "mapping of empty": ("check", "        os: [ubuntu-latest]\n        e: [{a: ''}]\n"),
            "list of null": ("check", "        os: [ubuntu-latest]\n        e: [[null]]\n"),
            "added by include": ("check", "        os: [ubuntu-latest]\n        include:\n          - e: {}\n"),
            "first axis, unnamed": (None, "        e: [{}]\n        os: [ubuntu-latest]\n"),
            "two containers first": ("check", "        a: [{}]\n        b: [[]]\n        os: [ubuntu-latest]\n"),
        }
        for shape, (name, matrix) in shapes.items():
            with self.subTest(shape=shape):
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": matrix_job(name, matrix, jid="check")},
                                         "check (ubuntu-latest)")
                self.assertIn("could be by 1 more", v)
        for value in ({}, [], {"a": "b"}, ["x"]):
            with self.subTest(value=value):
                self.assertIsNone(chk.matrix_combos({"strategy": {"matrix": {"os": ["u"], "e": [value]}}}))
                # Carried by an include or exclude entry alone, too.
                self.assertIsNone(chk.matrix_combos({"strategy": {"matrix": {"os": ["u"],
                                                                             "include": [{"e": value}]}}}))
                self.assertIsNone(chk.matrix_combos({"strategy": {"matrix": {"os": ["u", "w"],
                                                                             "exclude": [{"os": value}]}}}))
        # Control: a non-empty scalar beside it keeps the exact suffix.
        self.assertEqual(chk.matrix_combos({"strategy": {"matrix": {"os": ["u"], "e": ["x"]}}}),
                         [{"os": "u", "e": "x"}])

    def test_a_suffix_value_that_is_not_a_non_empty_scalar_could_render_any_text(self):
        # E2, second layer: should a container ever reach the suffix, the suffix is ANY.
        with mock.patch.object(chk, "matrix_combos", return_value=[{"os": "ubuntu-latest", "e": {}}]):
            runs = chk.job_check_runs("j", {"name": "check"}, "w")
        self.assertEqual([r.text() for r in runs], ["check<any>"])

    def test_include_and_exclude_match_identical_values_only(self):
        # Design note: one comparison everywhere. Even with `values_are_ambiguous` out of the
        # way, `1` never matches `true` in an include or exclude entry.
        with mock.patch.object(chk, "values_are_ambiguous", return_value=False):
            self.assertEqual(chk.matrix_combos({"strategy": {"matrix": {"n": [1], "exclude": [{"n": True}]}}}),
                             [{"n": 1}])
            self.assertEqual(
                chk.matrix_combos({"strategy": {"matrix": {"n": [1], "include": [{"n": True, "x": "y"}]}}}),
                [{"n": 1}, {"n": True, "x": "y"}])
        self.assertTrue(chk.identical(1, 1))
        self.assertFalse(chk.identical(1, True))
        self.assertFalse(chk.identical(1, "1"))

    def test_a_yaml_1_1_only_line_break_could_hide_any_name(self):
        # N2: PyYAML ends a line at U+0085, U+2028 and U+2029; YAML 1.2 does not.
        for char in (chr(0x85), chr(0x2028), chr(0x2029)):
            with self.subTest(char=f"U+{ord(char):04X}"):
                # PyYAML reads a top-level key `more` here; YAML 1.2 reads one comment line.
                wf = green("x").replace("jobs:\n", f"# note{char}more: x\njobs:\n")
                v = self.assertDuplicate({"ci.yml": CLEAN, "extra.yml": wf}, "lint")
                self.assertIn("YAML 1.1-only line break", v)
        self.assertEqual([r.text() for r in chk.workflow_check_runs(f"a: b # {chr(0x2028)}\n", "w")], ["<any>"])

    def test_a_missing_or_malformed_required_list_is_an_error_not_a_pass(self):
        for required in (None, "{not json", "[]", '{"required": []}', '{"required": "lint"}',
                         '{"required": [1]}', '{"required": [" "]}'):
            with self.subTest(required=required):
                code, _, err = check_tree({"ci.yml": CLEAN}, required=required)
                self.assertEqual(code, 2)
                self.assertIn("ci-required-checks.json", err)


REAL_REQUIRED_SOURCES = {
    "check (macos-latest)": ".github/workflows/ci.yml job check-macos",
    "check (ubuntu-latest)": ".github/workflows/ci.yml job check",
    "myco-agent tests (ubuntu-latest)": ".github/workflows/ci.yml job agent",
    "runtime guest agent tests (ubuntu-latest)": ".github/workflows/ci.yml job runtime-agent-linux",
    "secret scan (gitleaks)": ".github/workflows/ci.yml job secret-scan",
    "attribution guard": ".github/workflows/attribution-guard.yml job attribution-guard",
}


def copy_real_tree(root: str) -> None:
    shutil.copytree(os.path.join(REPO_ROOT, ".github", "workflows"), os.path.join(root, ".github", "workflows"))
    os.makedirs(os.path.join(root, "scripts"))
    shutil.copy(os.path.join(REPO_ROOT, "scripts", "ci-required-checks.json"), os.path.join(root, "scripts"))


class RequiredCheckUniqueInThisRepo(unittest.TestCase):
    def test_each_required_name_has_exactly_one_source(self):
        self.assertEqual(set(chk.load_required(REPO_ROOT)), set(REAL_REQUIRED_SOURCES))
        runs = []
        res = chk.Result()
        workflows, _ = chk.discover(REPO_ROOT)
        for path in workflows:
            chk.check_workflow(path, os.path.relpath(path, REPO_ROOT), res, runs)
        for name, where in REAL_REQUIRED_SOURCES.items():
            with self.subTest(name=name):
                self.assertEqual([r.where for r in runs if r.matches(name)], [where])

    def test_a_green_imposter_of_each_required_check_fails(self):
        for name in REAL_REQUIRED_SOURCES:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as root:
                copy_real_tree(root)
                self.assertEqual(chk.run(root)[0], 0)
                with open(os.path.join(root, ".github", "workflows", "imposter.yml"), "w", encoding="utf-8") as fh:
                    fh.write(green(name))
                code, res, err = chk.run(root)
                self.assertEqual((code, err), (1, ""))
                hits = unique_violations(res)
                self.assertEqual(len(hits), 1, res.violations)
                self.assertIn(f"`{name}`", hits[0])
                self.assertIn("imposter.yml job fake", hits[0])

    def test_a_second_job_in_ci_yml_reporting_a_required_name_fails(self):
        with tempfile.TemporaryDirectory() as root:
            copy_real_tree(root)
            ci = os.path.join(root, ".github", "workflows", "ci.yml")
            with open(ci, "a", encoding="utf-8") as fh:
                fh.write("  imposter:\n    name: secret scan (gitleaks)\n    runs-on: ubuntu-latest\n"
                         "    steps:\n      - run: \"true\"\n")
            code, res, _ = chk.run(root)
            hits = unique_violations(res)
        self.assertEqual(code, 1)
        self.assertEqual(len(hits), 1, res.violations)
        self.assertIn("ci.yml job imposter", hits[0])
        self.assertIn("ci.yml job secret-scan", hits[0])

    def test_the_cli_fails_an_imposter_workflow(self):
        with tempfile.TemporaryDirectory() as root:
            copy_real_tree(root)
            with open(os.path.join(root, ".github", "workflows", "imposter.yml"), "w", encoding="utf-8") as fh:
                fh.write(green("check (macos-latest)"))
            p = subprocess.run([sys.executable, SCRIPT, "--root", root], capture_output=True, text=True, check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("VIOLATION required-check-unique `check (macos-latest)`", p.stderr)


if __name__ == "__main__":
    unittest.main()
