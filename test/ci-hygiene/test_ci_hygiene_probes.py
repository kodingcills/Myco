"""Every evasion probe the #1280 verifiers built (rounds 1 and 2) against the four workflow
security rules, run through the PARSER checker, scripts/ci-hygiene-check.py.

Run: python3 -I -m unittest discover -s test/ci-hygiene -p 'test_ci_hygiene_*.py'

The required `check` job runs this file (step `Workflow security rules (parser, every
mode)`), so deleting or weakening any of the four rules in the checker fails a required
check. The text guard, test/ci-workflow-guard.test.ts, lost to these forms in rounds 1 and
2; it is defence in depth only and is not tested here.

Each probe is a whole workflow that breaks one rule in a form a YAML parser reads as
breaking it. Every one must be refused: the checker exits 1 and names the rule, or (a form
PyYAML cannot load as one document) exits 2. Families:

  R1-escape     double-quoted escapes (`\\x6e`, `\\x7b`, an escaped line break)
  R1-explicit   explicit `? key` / `: value`
  R1-anchor     an anchor or tag before a key
  R1-continued  a quoted scalar continued at the key's indentation
  R1-cr         a bare carriage return as a line break
  R1-plain      the plain spelling of each rule (controls)
  R2-A          a job id `run` or `shell` (not a step key)
  R2-B          a comment or a single-quoted `''` opening an expression string
  R2-C          a flow collection continued on a second line
  R2-D          U+00A0 where JavaScript `\\s` sees white space and YAML does not
  R2-E          `?` with no space in a flow mapping
  R2-F          a single-pair mapping in a flow sequence
  R2-G          a quoted key, a space, a colon and an adjacent value
  R2-brief      the round 2 brief's ideas that a parser reads as a violation
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest

import test_ci_hygiene_check as h

SHA = h.SHA
CO = f"actions/checkout@{SHA}"
NBSP = "\u00a0"
SECURITY = {"pull-request-target", "no-secrets", "persist-credentials", "run-interpolation"}

HEAD = "name: P\non:\n  pull_request:\npermissions:\n  contents: read\n"


def wf(jobs: str, head: str = HEAD) -> str:
    """A workflow: `head` (name, triggers, permissions), then `jobs:` and `jobs` verbatim."""
    return f"{head}jobs:\n{jobs}"


def job(steps: str, jid: str = "j") -> str:
    """One job `jid` on a hosted runner whose steps are `steps` verbatim (6-space items)."""
    return f"  {jid}:\n    runs-on: ubuntu-latest\n    steps:\n{steps}"


def on(triggers: str) -> str:
    """A workflow head whose `on:` is `triggers` verbatim, with one clean job."""
    return f"name: P\non:{triggers}\npermissions:\n  contents: read\njobs:\n" + job("      - run: echo hi\n")


OK = "      - run: echo hi\n"
CHECKOUT_OK = f"      - uses: {CO} # v4.4.0\n        with:\n          persist-credentials: false\n"

# (id, family, workflow text, the rule it must be refused under). The rule is the one the
# probe breaks, except where noted.
PROBES: list[tuple[str, str, str, str]] = [
    # --- round 1 ---
    ("escaped run key", "R1-escape", wf(job('      - "ru\\x6e": echo ${{ github.head_ref }}\n')), "run-interpolation"),
    ("escaped expression opener in run", "R1-escape", wf(job('      - run: "echo $\\x7b{ github.head_ref }}"\n')),
     "run-interpolation"),
    ("escaped secrets expression", "R1-escape", wf(job(OK + '        env:\n          T: "$\\x7b{ secrets.X }}"\n')),
     "no-secrets"),
    ("escaped line break joins the secrets expression", "R1-escape",
     wf(job(OK + '        env:\n          T: "$\\\n            {{ secrets.X }}"\n')), "no-secrets"),
    ("escaped trigger", "R1-escape", on('\n  "pull_request_t\\x61rget":'), "pull-request-target"),
    ("escaped checkout, no with", "R1-escape", wf(job(f'      - uses: "actions/check\\x6fut@{SHA}" # v4.4.0\n')),
     "persist-credentials"),
    ("escaped secrets key", "R1-escape",
     wf(f"  call:\n    uses: octo/repo/.github/workflows/reuse.yml@{SHA} # v1.0.0\n    \"secr\\x65ts\": inherit\n"),
     "no-secrets"),
    ("explicit run key", "R1-explicit", wf(job("      - ? run\n        : echo ${{ github.head_ref }}\n")),
     "run-interpolation"),
    ("explicit secrets key", "R1-explicit",
     wf(f"  call:\n    uses: octo/repo/.github/workflows/reuse.yml@{SHA} # v1.0.0\n    ? secrets\n    : inherit\n"),
     "no-secrets"),
    ("anchor before run key", "R1-anchor", wf(job("      - &k run: echo ${{ github.head_ref }}\n")),
     "run-interpolation"),
    # A tagged key is an unsure key to the YAML 1.2-sure loader: reported under
    # persist-credentials (a step mapping with an unsure key), which fails closed.
    ("tag before run key", "R1-anchor", wf(job("      - !!str run: echo ${{ github.head_ref }}\n")),
     "persist-credentials"),
    ("anchor before secrets key", "R1-anchor",
     wf(f"  call:\n    uses: octo/repo/.github/workflows/reuse.yml@{SHA} # v1.0.0\n    &s secrets: inherit\n"),
     "no-secrets"),
    ("with: hidden in a quoted name", "R1-continued",
     wf(job(f'      - uses: {CO} # v4.4.0\n        name: "x\n        with:\n          persist-credentials: false\n        "\n')),
     "persist-credentials"),
    ("run body continued at key indentation", "R1-continued",
     wf(job('      - run: "echo hi\n        ${{ github.head_ref }}"\n')), "run-interpolation"),
    ("CR ends a comment before the trigger", "R1-cr", on("\n  pull_request:\n  # c\r  pull_request_target:"),
     "pull-request-target"),
    ("CR ends a name before run", "R1-cr", wf(job("      - name: x\r        run: echo ${{ github.head_ref }}\n")),
     "run-interpolation"),
    ("CR ends a comment before secrets", "R1-cr",
     wf(f"  call:\n    uses: octo/repo/.github/workflows/reuse.yml@{SHA} # v1.0.0\n    # c\r    secrets: inherit\n"),
     "no-secrets"),
    ("plain trigger", "R1-plain", on("\n  pull_request_target:"), "pull-request-target"),
    ("plain secret", "R1-plain", wf(job(OK + "        env:\n          T: ${{ secrets.X }}\n")), "no-secrets"),
    ("plain checkout, no with", "R1-plain", wf(job(f"      - uses: {CO} # v4.4.0\n")), "persist-credentials"),
    ("plain run interpolation", "R1-plain", wf(job("      - run: echo ${{ github.head_ref }}\n")), "run-interpolation"),
    # --- round 2, families A to G ---
    ("job id run, escaped checkout, no with", "R2-A",
     wf(job(f'      - uses: "actions/check\\x6fut@{SHA}" # v4.4.0\n', jid="run")), "persist-credentials"),
    ("job id run, escaped opener in run", "R2-A", wf(job('      - run: "echo \\x24{{ github.head_ref }}"\n', jid="run")),
     "run-interpolation"),
    ("job id shell, escaped secret in env", "R2-A",
     wf(job(OK + '        env:\n          T: "$\\x7b{ secrets.X }}"\n', jid="shell")), "no-secrets"),
    ("job id run, explicit escaped key, anchored value", "R2-A",
     wf(job('      - ? "ru\\x6e"\n        : &a "echo ${{ github.head_ref }}"\n', jid="run")), "run-interpolation"),
    ("job id run, all three at once", "R2-A",
     wf(job(f'      - uses: "actions/check\\x6fut@{SHA}" # v4.4.0\n'
            '      - ? "ru\\x6e"\n        : &a "echo ${{ github.head_ref }}"\n'
            '        env:\n          T: "$\\x7b{ secrets.X }}"\n', jid="run")), "no-secrets"),
    ("comment-wrapped secret in env", "R2-B",
     wf(job(OK + "        env:\n          # ${{ '\n          T: ${{ secrets.X }}\n          # ' }}\n")), "no-secrets"),
    ("comment-wrapped block run body", "R2-B",
     wf(job("      - run: | # ${{ '\n          echo ${{ github.head_ref }} # ' }}\n")), "run-interpolation"),
    ("comment after run, plain value on the next line", "R2-B",
     wf(job("      - run: # ${{ '\n          echo ${{ github.head_ref }}\n")), "run-interpolation"),
    ("doubled single quote in a secrets expression", "R2-B",
     wf(job(OK + "        env:\n          T: '${{ format(''}} {0}'', secrets.X) }}'\n")), "no-secrets"),
    ("doubled single quote in a run expression", "R2-B",
     wf(job("      - run: 'echo ${{ format(''}} {0}'', github.head_ref) }}'\n")), "run-interpolation"),
    ("flow step continued, escaped run key", "R2-C",
     wf(job('      - {name: a,\n        id: b, "ru\\x6e": "echo ${{ github.head_ref }}"}\n')), "run-interpolation"),
    ("flow on: continued, escaped trigger", "R2-C", on(' [push,\n  pull_request, "pull_request\\x5ftarget"]'),
     "pull-request-target"),
    ("flow step continued, anchored run key", "R2-C",
     wf(job('      - {name: a,\n        id: b, &k run: "echo ${{ github.head_ref }}"}\n')), "run-interpolation"),
    ("flow env continued, escaped secret", "R2-C",
     wf(job(OK + '        env: {C: d,\n          "T":"$\\x7b{ secrets.X }}"}\n')), "no-secrets"),
    ("flow step continued, env with escaped secret", "R2-C",
     wf(job('      - {name: a,\n        run: echo, env: {"T":"$\\x7b{ secrets.X }}"}}\n')), "no-secrets"),
    ("flow step continued, shell template", "R2-C",
     wf(job("      - {shell: 'bash -c \"${{ github.event.pull_request.title }}\" {0}',\n        run: echo}\n")),
     "run-interpolation"),
    ("NBSP before persist-credentials", "R2-D",
     wf(job(f"      - uses: {CO} # v4.4.0\n        with:\n          {NBSP}persist-credentials: false\n")),
     "persist-credentials"),
    ("NBSP before the colon of persist-credentials", "R2-D",
     wf(job(f"      - uses: {CO} # v4.4.0\n        with:\n          persist-credentials{NBSP}: false\n")),
     "persist-credentials"),
    ("NBSP makes a comment a scalar in a continued on:", "R2-D",
     on(f" {{push: {{branches: [main,\n  {NBSP}#x]}}, pull_request_target: {{}}}}"), "pull-request-target"),
    ("NBSP comment in a flow step, escaped run key", "R2-D",
     wf(job(f'      - {{name: x{NBSP}#, "ru\\x6e": "echo ${{{{ github.head_ref }}}}"}}\n')), "run-interpolation"),
    ("NBSP comment in a flow env, escaped secret", "R2-D",
     wf(job(OK + f'        env: {{A: x{NBSP}#, T: "$\\x7b{{ secrets.X }}}}"}}\n')), "no-secrets"),
    ("?run in a flow step", "R2-E", wf(job('      - {?run: "echo ${{ github.head_ref }}"}\n')), "run-interpolation"),
    ("?secrets in a flow job", "R2-E",
     wf(f'  call: {{?secrets: inherit, ?uses: "octo/repo/.github/workflows/reuse.yml@{SHA}"}}\n'), "no-secrets"),
    ("single-pair mapping in a flow step list", "R2-F",
     wf('  j:\n    runs-on: ubuntu-latest\n    steps: [run: "echo ${{ github.head_ref }}"]\n'), "run-interpolation"),
    ("quoted key, space, colon, adjacent value", "R2-G",
     wf(job(OK + '        env: {"T" :"$\\x7b{ secrets.X }}"}\n')), "no-secrets"),
    # --- round 2, the brief's ideas a parser reads as a violation ---
    ("doubled quote in a single-quoted secret", "R2-brief",
     wf(job(OK + "        env:\n          T: 'it''s ${{ secrets.X }}'\n")), "no-secrets"),
    ("single-quoted run key", "R2-brief", wf(job("      - 'run': echo ${{ github.head_ref }}\n")), "run-interpolation"),
    ("run: |2-", "R2-brief", wf(job("      - run: |2-\n          echo ${{ github.head_ref }}\n")), "run-interpolation"),
    ("run: >+", "R2-brief", wf(job("      - run: >+\n          echo ${{ github.head_ref }}\n")), "run-interpolation"),
    ("flow sequence of steps", "R2-brief",
     wf('  j:\n    runs-on: ubuntu-latest\n    steps: [{run: "echo ${{ github.head_ref }}"}]\n'), "run-interpolation"),
    ("merge key carries run", "R2-brief",
     wf("  j:\n    runs-on: ubuntu-latest\n    steps:\n      - &m {run: 'echo ${{ github.head_ref }}'}\n"
        "      - <<: *m\n        name: again\n"), "run-interpolation"),
    ("%YAML 1.1 directive", "R2-brief", "%YAML 1.1\n---\n" + wf(job("      - run: echo ${{ github.head_ref }}\n")),
     "run-interpolation"),
    ("%TAG handle on the run key", "R2-brief",
     "%TAG !e! tag:yaml.org,2002:\n---\n" + wf(job("      - !e!str run: echo ${{ github.head_ref }}\n")),
     "persist-credentials"),
    ("escaped \\u0072un key", "R2-brief", wf(job('      - "\\u0072un": echo ${{ github.head_ref }}\n')),
     "run-interpolation"),
    ("NEL ends a comment before the trigger", "R2-brief", on("\n  pull_request:\n  # c\u0085  pull_request_target:"),
     "pull-request-target"),
    ("LINE SEPARATOR ends a comment before the trigger", "R2-brief",
     on("\n  pull_request:\n  # c\u2028  pull_request_target:"), "pull-request-target"),
    ("anchor on the mapping that holds run", "R2-brief",
     wf(job("      - &s\n        run: echo ${{ github.head_ref }}\n")), "run-interpolation"),
    ("quoted on key", "R2-brief",
     'name: P\n"on":\n  pull_request_target:\npermissions:\n  contents: read\njobs:\n' + job(OK), "pull-request-target"),
    ("flow on mapping", "R2-brief", on(" { pull_request_target: {} }"), "pull-request-target"),
    ("on: scalar", "R2-brief", on(" pull_request_target"), "pull-request-target"),
    ("explicit run key with a comment", "R2-brief", wf(job("      - ? run # c\n        : echo ${{ github.head_ref }}\n")),
     "run-interpolation"),
    ("job defaults shell template", "R2-brief",
     wf("  j:\n    runs-on: ubuntu-latest\n    defaults:\n      run:\n"
        "        shell: bash -c '${{ github.event.pull_request.title }} {0}'\n    steps:\n" + OK), "run-interpolation"),
    ("workflow defaults shell template", "R2-brief",
     wf(job(OK), head=HEAD + "defaults:\n  run:\n    shell: bash -c '${{ github.head_ref }} {0}'\n"),
     "run-interpolation"),
    ("block-scalar shell template", "R2-brief",
     wf(job(OK + "        shell: |\n          bash -c '${{ github.head_ref }} {0}'\n")), "run-interpolation"),
]

# Probes PyYAML cannot load as one workflow document: refused with exit 2.
UNLOADABLE: list[tuple[str, str, str]] = [
    ("a second document holds the trigger", "R2-brief", wf(job(OK)) + "---\non:\n  pull_request_target:\n"),
]

FAMILIES = {
    "R1-escape", "R1-explicit", "R1-anchor", "R1-continued", "R1-cr", "R1-plain",
    "R2-A", "R2-B", "R2-C", "R2-D", "R2-E", "R2-F", "R2-G", "R2-brief",
}


def run_checker(workflows: dict[str, str]) -> tuple[int, list[str], str]:
    with tempfile.TemporaryDirectory() as root:
        # The default required list: a probe reports none of it, which adds
        # `required-check-unique` violations; the tests look for the security rule.
        h.write_tree(root, workflows)
        code, res, err = h.chk.run(root)
    return code, res.violations, err


def rules(violations: list[str]) -> set[str]:
    return {v.split()[1] for v in violations}


class EveryProbeIsRefused(unittest.TestCase):
    def test_every_family_has_a_probe(self):
        self.assertEqual({p[1] for p in PROBES} | {p[1] for p in UNLOADABLE}, FAMILIES)
        self.assertEqual(len({p[0] for p in PROBES}), len(PROBES), "probe ids must be unique")

    def test_every_probe_breaks_its_rule_and_is_refused(self):
        for pid, family, text, rule in PROBES:
            with self.subTest(probe=pid, family=family):
                code, found, err = run_checker({"ci.yml": text})
                self.assertEqual((code, err), (1, ""), found)
                self.assertIn(rule, rules(found), found)

    def test_unloadable_probes_are_refused(self):
        for pid, family, text in UNLOADABLE:
            with self.subTest(probe=pid, family=family):
                code, _, err = run_checker({"ci.yml": text})
                self.assertEqual(code, 2, err)
                self.assertIn("does not parse", err)

    def test_a_workflow_it_cannot_read_is_refused(self):
        # Fails closed: bytes that are not UTF-8, and a directory where a file should be,
        # stop the check with exit 2 (never a pass).
        with tempfile.TemporaryDirectory() as root:
            h.write_tree(root, {"ci.yml": wf(job(OK))})
            with open(os.path.join(root, ".github", "workflows", "bad.yml"), "wb") as fh:
                fh.write(b"on: pull_request\n\xff\xfe run: x\n")
            code, _, err = h.chk.run(root)
        self.assertEqual(code, 2, err)
        with tempfile.TemporaryDirectory() as root:
            h.write_tree(root, {"ci.yml": wf(job(OK))})
            os.makedirs(os.path.join(root, ".github", "workflows", "dir.yml"))
            code, _, err = h.chk.run(root)
        self.assertEqual(code, 2, err)
        self.assertIn("Is a directory", err)

    def test_the_harness_is_not_vacuous(self):
        # The same shapes with the violation removed raise no security rule, so a refusal
        # above comes from the probe, not from the frame around it.
        clean = [
            wf(job(OK)),
            wf(job(CHECKOUT_OK)),
            wf(job(OK, jid="run")),
            wf(job(OK + "        env:\n          # ${{ '\n          T: ${{ github.sha }}\n          # ' }}\n")),
            wf(job('      - {name: a,\n        id: b, "ru\\x6e": "echo hi"}\n')),
            on(' [push,\n  pull_request, "pull_request\\x5freview"]'),
            wf(job(f"      - uses: {CO} # v4.4.0\n        with: {{persist-credentials: false}}\n")),
            wf(job('      - {?run: "echo ${{ matrix.os }}"}\n')),
        ]
        for text in clean:
            with self.subTest(text=text):
                code, found, err = run_checker({"ci.yml": text})
                self.assertEqual(err, "")
                self.assertEqual(rules(found) & SECURITY, set(), found)


# The round 2 verifier's real-file plant, applied to a copy of this repo's ci.yml plus a new
# mutant.yml, and checked by spawning the checker exactly as the required step runs it.
CI_YML = os.path.join(h.REPO_ROOT, ".github", "workflows", "ci.yml")
PLANT_ANCHOR = "      - name: Check workflows\n        run: python scripts/ci-hygiene-check.py\n"
PLANT = (
    "      - name: Check workflows\n"
    "        env:\n"
    "          # ${{ '\n"
    "          MUTANT: ${{ secrets.MUTANT_TOKEN }}\n"
    "          # ' }}\n"
    "        run: | # ${{ '\n"
    "          python scripts/ci-hygiene-check.py ${{ github.head_ref }} # ' }}\n"
)
MUTANT_YML = (
    "name: Mutant\n"
    "on: [push,\n"
    '  pull_request, "pull_request\\x5ftarget"]\n'
    "permissions:\n"
    "  contents: read\n"
    "jobs:\n"
    "  run:\n"
    "    runs-on: ubuntu-latest\n"
    "    steps:\n"
    f'      - uses: "actions/check\\x6fut@{SHA}" # v4.4.0\n'
)


class RealFilePlant(unittest.TestCase):
    def test_the_plant_fails_the_checker_as_the_required_step_runs_it(self):
        with open(CI_YML, encoding="utf-8") as fh:
            ci = fh.read()
        self.assertEqual(ci.count(PLANT_ANCHOR), 1, "the plant's anchor step moved")
        with tempfile.TemporaryDirectory() as root:
            wf_dir = os.path.join(root, ".github", "workflows")
            os.makedirs(wf_dir)
            os.makedirs(os.path.join(root, "scripts"))
            with open(os.path.join(h.REPO_ROOT, "scripts", "ci-required-checks.json"), encoding="utf-8") as fh:
                required = fh.read()
            with open(os.path.join(root, "scripts", "ci-required-checks.json"), "w", encoding="utf-8") as fh:
                fh.write(required)
            for name in os.listdir(os.path.dirname(CI_YML)):
                with open(os.path.join(os.path.dirname(CI_YML), name), encoding="utf-8") as fh:
                    text = fh.read()
                with open(os.path.join(wf_dir, name), "w", encoding="utf-8") as fh:
                    fh.write(text)

            def spawn() -> subprocess.CompletedProcess[str]:
                return subprocess.run([sys.executable, "-I", h.SCRIPT, "--root", root], capture_output=True, text=True)

            clean = spawn()
            self.assertEqual(clean.returncode, 0, clean.stderr)
            with open(os.path.join(wf_dir, "ci.yml"), "w", encoding="utf-8") as fh:
                fh.write(ci.replace(PLANT_ANCHOR, PLANT))
            with open(os.path.join(wf_dir, "mutant.yml"), "w", encoding="utf-8") as fh:
                fh.write(MUTANT_YML)
            planted = spawn()
        self.assertEqual(planted.returncode, 1, planted.stdout + planted.stderr)
        found = rules([ln for ln in planted.stderr.splitlines() if ln.startswith("VIOLATION ")])
        self.assertEqual(found & SECURITY, SECURITY, planted.stderr)


if __name__ == "__main__":
    unittest.main()
