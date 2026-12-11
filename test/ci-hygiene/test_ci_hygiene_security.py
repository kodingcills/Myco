"""Tests for the no-secrets, persist-credentials and run-interpolation rules of
scripts/ci-hygiene-check.py, and for the pinned actionlint step (no-prose audit P2-7).

Run: python3 -m unittest discover -s test/ci-hygiene -v

Each test seeds one violation into the clean fixture of test_ci_hygiene_check.py and
asserts the checker fails with that rule. These run in the required `check` job and its
macOS shards (step `Workflow security rules (parser, every mode)`, #1280) and in
`ci hygiene (workflows)`. test_ci_hygiene_probes.py runs every #1280 verifier probe through
the same checker. test/ci-workflow-guard.test.ts runs the same rules on the workflow text
as defence in depth only.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import unittest

import yaml

import test_ci_hygiene_check as h

SHA = h.SHA
CLEAN = h.CLEAN
CHECKOUT = f"      - uses: actions/checkout@{SHA} # v4.4.0\n        with:\n          persist-credentials: false\n"
RUN = "      - run: echo hi\n"


def mutate(old: str, new: str) -> str:
    return h.mutate(old, new)


class Base(unittest.TestCase):
    def violations(self, workflow: str, actions: dict[str, str] | None = None) -> list[str]:
        code, res, err = h.check(workflow, actions)
        self.assertEqual(err, "")
        self.assertEqual(code, 1 if res.violations else 0)
        return res.violations

    def assertRule(self, workflow: str, rule: str, actions: dict[str, str] | None = None) -> list[str]:
        found = self.violations(workflow, actions)
        self.assertIn(rule, {v.split()[1] for v in found}, found)
        return found

    def assertNoRule(self, workflow: str, rule: str) -> None:
        found = self.violations(workflow)
        self.assertNotIn(rule, {v.split()[1] for v in found}, found)


class CleanStillPasses(Base):
    def test_clean_fixture_and_this_repo_pass_the_new_rules(self):
        self.assertEqual(self.violations(CLEAN), [])
        code, res, _ = h.chk.run(h.REPO_ROOT)
        self.assertEqual((code, res.violations), (0, []))


class NoSecrets(Base):
    def test_secret_in_step_env(self):
        wf = mutate(RUN, "      - run: echo hi\n        env:\n          TOKEN: ${{ secrets.NPM_TOKEN }}\n")
        self.assertRule(wf, "no-secrets")

    def test_secret_in_any_letter_case_or_index_syntax(self):
        for expr in ("${{ Secrets.X }}", "${{ SECRETS['X'] }}", "${{ toJSON(secrets) }}", "${{ secrets [ 'x' ] }}"):
            with self.subTest(expr=expr):
                self.assertRule(mutate(RUN, f"      - run: echo hi\n        env:\n          A: {expr}\n"), "no-secrets")

    def test_secret_in_a_with_input_or_an_if(self):
        self.assertRule(mutate("          persist-credentials: false\n",
                               "          persist-credentials: false\n          token: ${{ secrets.PAT }}\n"), "no-secrets")
        self.assertRule(mutate(RUN, "      - run: echo hi\n        if: ${{ secrets.X != '' }}\n"), "no-secrets")

    def test_secrets_inherit_on_a_reusable_call(self):
        self.assertRule(mutate(f"reuse.yml@{SHA} # v1.0.0\n", f"reuse.yml@{SHA} # v1.0.0\n    secrets: inherit\n"), "no-secrets")

    def test_workflow_call_secret_declaration(self):
        wf = mutate("  pull_request:\n", "  pull_request:\n  workflow_call:\n    secrets:\n      T:\n        required: true\n")
        self.assertRule(wf, "no-secrets")

    def test_secret_in_a_local_composite_action(self):
        action = """\
        name: local
        runs:
          using: composite
          steps:
            - run: echo hi
              shell: bash
              env:
                T: ${{ secrets.X }}
        """
        self.assertRule(CLEAN, "no-secrets", {"local": action})

    def test_an_unreadable_expression_fails_closed(self):
        self.assertRule(mutate(RUN, "      - run: echo hi\n        env:\n          A: ${{ 'x }}\n"), "no-secrets")
        self.assertRule(mutate(RUN, "      - run: echo hi\n        env:\n          A: ${{ secrets.X\n"), "no-secrets")

    def test_not_a_secret_read(self):
        # A string literal, a property named secrets on another context, and a YAML comment.
        for line in ("A: ${{ format('secrets') }}", "A: ${{ github.event.secrets }}", "A: x # ${{ secrets.X }}"):
            with self.subTest(line=line):
                self.assertNoRule(mutate(RUN, f"      - run: echo hi\n        env:\n          {line}\n"), "no-secrets")


class PersistCredentials(Base):
    def test_missing_key_or_with(self):
        self.assertRule(mutate("        with:\n          persist-credentials: false\n", "        with:\n          fetch-depth: 0\n"),
                        "persist-credentials")
        self.assertRule(mutate("        with:\n          persist-credentials: false\n", ""), "persist-credentials")

    def test_true_or_other_values(self):
        for value in ("true", '"true"', "no", "off", "0", "${{ false }}", "'False'", "[false]"):
            with self.subTest(value=value):
                self.assertRule(mutate("persist-credentials: false", f"persist-credentials: {value}"), "persist-credentials")

    def test_false_spellings_both_yaml_readings_agree_on(self):
        for value in ("false", "False", "FALSE", '"false"', "'false'"):
            with self.subTest(value=value):
                self.assertNoRule(mutate("persist-credentials: false", f"persist-credentials: {value}"), "persist-credentials")

    def test_flow_mapping_is_read(self):
        self.assertNoRule(mutate("        with:\n          persist-credentials: false\n",
                                 "        with: {persist-credentials: false}\n"), "persist-credentials")

    def test_with_not_a_mapping_array_wrapped_or_duplicated(self):
        self.assertRule(mutate("        with:\n          persist-credentials: false\n",
                               "        with:\n          - persist-credentials: false\n"), "persist-credentials")
        self.assertRule(mutate("          persist-credentials: false\n",
                               "          persist-credentials: false\n          persist-credentials: true\n"), "persist-credentials")

    def test_checkout_in_any_letter_case_or_tagged(self):
        self.assertRule(mutate("persist-credentials: false", "fetch-depth: 1").replace(
            "actions/checkout@", "Actions/Checkout@"), "persist-credentials")
        self.assertRule(mutate("persist-credentials: false", "fetch-depth: 1").replace(
            "uses: actions/checkout@", "uses: !!str actions/checkout@"), "persist-credentials")

    def test_steps_not_a_list(self):
        wf = mutate("  lint:\n    runs-on: ubuntu-24.04\n    steps:\n", "  lint:\n    runs-on: ubuntu-24.04\n    steps: oops\n    old:\n")
        self.assertRule(wf, "persist-credentials")

    def test_checkout_in_a_local_composite_action(self):
        action = f"""\
        name: local
        runs:
          using: composite
          steps:
            - uses: actions/checkout@{SHA} # v4.4.0
        """
        self.assertRule(CLEAN, "persist-credentials", {"local": action})


class RunInterpolation(Base):
    def test_event_data_and_other_contexts_in_run(self):
        for expr in (
            "github.event.pull_request.title", "github.head_ref", "github['head_ref']", "inputs.x",
            "env.TITLE", "steps.a.outputs.b", "needs.plan.outputs.mode", "vars.X", "job.status",
            "strategy.job-index", "format('{0}', github.head_ref)", "Github.Event.Before",
        ):
            with self.subTest(expr=expr):
                self.assertRule(mutate(RUN, f"      - run: echo ${{{{ {expr} }}}}\n"), "run-interpolation")

    def test_block_scalar_run(self):
        self.assertRule(mutate(RUN, "      - run: |\n          set -e\n          echo \"${{ github.event.before }}\"\n"),
                        "run-interpolation")

    def test_runner_and_matrix_only_are_allowed(self):
        for expr in ("matrix.os", "runner.os == 'Linux' && '--with-deps' || ''", "'github.event'", "matrix['os']"):
            with self.subTest(expr=expr):
                self.assertNoRule(mutate(RUN, f"      - run: echo ${{{{ {expr} }}}}\n"), "run-interpolation")

    def test_event_data_through_env_is_allowed(self):
        wf = mutate(RUN, "      - run: echo \"$T\"\n        env:\n          T: ${{ github.event.pull_request.title }}\n")
        self.assertNoRule(wf, "run-interpolation")

    def test_unreadable_or_non_string_run_fails_closed(self):
        self.assertRule(mutate(RUN, "      - run: echo ${{ 'x }}\n"), "run-interpolation")
        self.assertRule(mutate(RUN, "      - run: echo ${{ github.head_ref\n"), "run-interpolation")
        self.assertRule(mutate(RUN, "      - run: [echo, hi]\n"), "run-interpolation")

    def test_shell_template_on_a_step_or_in_defaults(self):
        title = "${{ github.event.pull_request.title }}"
        self.assertRule(mutate(RUN, f"      - run: echo hi\n        shell: bash -c \"echo {title}; {{0}}\"\n"),
                        "run-interpolation")
        self.assertRule(mutate("    runs-on: ubuntu-24.04\n",
                               f"    runs-on: ubuntu-24.04\n    defaults:\n      run:\n        shell: bash -c '{title} {{0}}'\n"),
                        "run-interpolation")
        self.assertRule(mutate("permissions:\n", f"defaults:\n  run:\n    shell: bash -c '{title} {{0}}'\npermissions:\n"),
                        "run-interpolation")
        self.assertRule(mutate(RUN, "      - run: echo hi\n        shell: [bash]\n"), "run-interpolation")
        self.assertNoRule(mutate(RUN, "      - run: echo hi\n        shell: bash -c \"${{ runner.os }} {0}\"\n"),
                          "run-interpolation")

    def test_run_in_a_local_composite_action(self):
        action = """\
        name: local
        inputs:
          x: {}
        runs:
          using: composite
          steps:
            - run: echo ${{ inputs.x }}
              shell: bash
        """
        self.assertRule(CLEAN, "run-interpolation", {"local": action})


class ExpressionReader(unittest.TestCase):
    def test_context_roots(self):
        cases = {
            " matrix.os ": {"matrix"},
            " format('{0}', github.head_ref) ": {"github"},
            " toJSON(secrets) ": {"secrets"},
            " 1e3 > 0 && true ": set(),
            " 'it''s' == runner.os ": {"runner"},
            " fromJSON(needs.a.outputs.b).c ": {"needs"},
        }
        for body, roots in cases.items():
            with self.subTest(body=body):
                self.assertEqual(h.chk.context_roots(body), roots)
        self.assertIsNone(h.chk.context_roots(" 'open "))

    def test_expression_bodies(self):
        self.assertEqual(h.chk.expression_bodies("a ${{ x }} b ${{ 'y}}' }}"), [" x ", " 'y}}' "])
        self.assertEqual(h.chk.expression_bodies("${{ open"), [None])


# The actionlint step in `ci hygiene (workflows)`: the binary is downloaded from a versioned
# release URL and its SHA-256 is checked before it is unpacked or run.
CI_YML = os.path.join(h.REPO_ROOT, ".github", "workflows", "ci.yml")


def hygiene_steps() -> list[dict]:
    with open(CI_YML, encoding="utf-8") as fh:
        doc = yaml.safe_load(fh)
    return doc["jobs"]["ci-hygiene"]["steps"]


def install_step() -> dict:
    hits = [s for s in hygiene_steps() if "actionlint" in str(s.get("name", "")).lower() and "install" in str(s.get("name", "")).lower()]
    assert len(hits) == 1, hits
    return hits[0]


class ActionlintStep(unittest.TestCase):
    def test_download_is_versioned_and_checked_before_use(self):
        lines = [ln.strip() for ln in install_step()["run"].splitlines() if ln.strip()]
        url = next(ln for ln in lines if ln.startswith("curl "))
        m = re.search(r"releases/download/v(\d+\.\d+\.\d+)/actionlint_\1_linux_amd64\.tar\.gz", url)
        self.assertIsNotNone(m, url)
        self.assertIn(m.group(1), install_step()["name"])
        target = re.search(r"-o (\S+)", url).group(1)
        check = [i for i, ln in enumerate(lines) if re.fullmatch(rf'echo "[0-9a-f]{{64}}  {re.escape(target)}" \| sha256sum -c -', ln)]
        unpack = [i for i, ln in enumerate(lines) if ln.startswith("tar ")]
        self.assertEqual(len(check), 1, lines)
        self.assertEqual(len(unpack), 1, lines)
        self.assertLess(check[0], unpack[0], "the checksum must be checked before the archive is unpacked")
        self.assertEqual(lines[0], "set -euo pipefail")

    def test_lint_step_runs_the_checked_binary_after_install(self):
        steps = hygiene_steps()
        install = steps.index(install_step())
        runs = [i for i, s in enumerate(steps) if re.match(r"^/tmp/actionlint\b", str(s.get("run", "")).strip())]
        self.assertEqual(len(runs), 1, steps)
        self.assertGreater(runs[0], install)

    def test_a_tampered_download_stops_the_step_before_unpacking(self):
        """Runs the install script with a stand-in `curl` that writes other bytes and a
        stand-in `tar` that records it ran: the real `sha256sum -c` must stop the script."""
        script = install_step()["run"]
        with tempfile.TemporaryDirectory() as d:
            bin_dir = os.path.join(d, "bin")
            os.makedirs(bin_dir)
            marker = os.path.join(d, "tar-ran")
            with open(os.path.join(bin_dir, "curl"), "w", encoding="utf-8") as fh:
                fh.write('#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = -o ]; then shift; printf tampered > "$1"; fi; shift; done\n')
            with open(os.path.join(bin_dir, "tar"), "w", encoding="utf-8") as fh:
                fh.write(f'#!/bin/sh\ntouch "{marker}"\n')
            if shutil.which("sha256sum") is None:  # macOS without coreutils: hash with shasum
                with open(os.path.join(bin_dir, "sha256sum"), "w", encoding="utf-8") as fh:
                    fh.write('#!/bin/sh\nexec shasum -a 256 "$@"\n')
            for name in os.listdir(bin_dir):
                os.chmod(os.path.join(bin_dir, name), 0o755)
            local = script.replace("/tmp/", f"{d}/")
            env = {**os.environ, "PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"}
            p = subprocess.run(["bash", "-c", local], capture_output=True, text=True, env=env)
            self.assertNotEqual(p.returncode, 0, p.stdout + p.stderr)
            self.assertFalse(os.path.exists(marker), "tar ran after a failed checksum")


if __name__ == "__main__":
    unittest.main()
