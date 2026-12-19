"""Every evasion probe the #1280 verifiers built (rounds 1 to 3) against the four workflow
security rules, run through the PARSER checker, scripts/ci-hygiene-check.py. The round 3
probes (#1285, families F1 to F5) and the round 3 real-file plant are at the end.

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
  R2-left-out   rounds 1 and 2 forms the round 3 verifier found missing here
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
    # --- rounds 1 and 2, the forms the round 3 verifier found missing from this file ---
    ("BOM at the start of the file", "R2-left-out", "﻿" + wf(job("      - run: echo ${{ github.head_ref }}\n")),
     "run-interpolation"),
    ("non-specific tag before run key", "R2-left-out", wf(job("      - ! run: echo ${{ github.head_ref }}\n")),
     "persist-credentials"),
    ("one-line flow document after ---", "R2-left-out",
     "---\n{name: P, on: {pull_request_target: {}}, permissions: {contents: read}, "
     "jobs: {j: {runs-on: ubuntu-latest, steps: [{run: echo hi}]}}}\n", "pull-request-target"),
    ("escaped uses key after a comma", "R2-left-out",
     wf(job(f'      - {{name: a, "u\\x73es": "{CO}"}}\n')), "persist-credentials"),
    ("plain secrets: inherit", "R2-left-out",
     wf(f"  call:\n    uses: octo/repo/.github/workflows/reuse.yml@{SHA} # v1.0.0\n    secrets: inherit\n"),
     "no-secrets"),
    ("secrets['X']", "R2-left-out", wf(job(OK + "        env:\n          T: ${{ secrets['X'] }}\n")), "no-secrets"),
    ("toJSON(secrets)", "R2-left-out", wf(job(OK + "        env:\n          T: ${{ toJSON(secrets) }}\n")),
     "no-secrets"),
    ("persist-credentials: true", "R2-left-out",
     wf(job(f"      - uses: {CO} # v4.4.0\n        with:\n          persist-credentials: true\n")),
     "persist-credentials"),
    ("step shell template", "R2-left-out",
     wf(job("      - run: echo hi\n        shell: bash -c \"echo ${{ github.event.pull_request.title }}; {0}\"\n")),
     "run-interpolation"),
]

# Probes PyYAML cannot load as one workflow document: refused with exit 2. (A BOM before a
# `run` key is not here: a parser reads `﻿run`, a different key, so it is no violation.)
UNLOADABLE: list[tuple[str, str, str]] = [
    ("a second document holds the trigger", "R2-brief", wf(job(OK)) + "---\non:\n  pull_request_target:\n"),
    ("tab after run:", "R2-left-out", wf(job("      - run:\techo ${{ github.head_ref }}\n"))),
    ("tab after the step dash", "R2-left-out", wf(job("      -\trun: echo ${{ github.head_ref }}\n"))),
    ("run # c, then : value", "R2-left-out", wf(job("      - run # c\n        : echo ${{ github.head_ref }}\n"))),
]

FAMILIES = {
    "R1-escape", "R1-explicit", "R1-anchor", "R1-continued", "R1-cr", "R1-plain",
    "R2-A", "R2-B", "R2-C", "R2-D", "R2-E", "R2-F", "R2-G", "R2-brief", "R2-left-out",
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


# --- round 3 (#1280 comment 7620256727, issue #1285): the 18 probes that passed the parser
# checker at d8c9bbf6. Each is planted into a copy of this repo's real workflows (which pass
# on their own), so every violation reported comes from the probe alone.


def probe_wf(steps: str, head: str = "", job_head: str = "") -> str:
    """A workflow with one job `probe`: `head` goes before `jobs:`, `job_head` before `steps:`."""
    return (
        "name: Probe\non:\n  pull_request:\npermissions:\n  contents: read\n" + head
        + "jobs:\n  probe:\n    runs-on: ubuntu-latest\n" + job_head + "    steps:\n" + steps
    )


def composite(steps: str, runs: str = "runs:\n  using: composite\n  steps:\n") -> str:
    """A composite action whose steps are `steps` verbatim (4-space items)."""
    return "name: A\ndescription: d\n" + runs + steps


PROBE_YML = ".github/workflows/probe.yml"
EVENT_RUN = "    - run: echo ${{ github.event.pull_request.title }}\n      shell: bash\n"
SHELL_TPL = "bash -c '${{ github.head_ref }} {0}'"

# (id, family, files planted at their repo paths, the rule it must be refused under)
ROUND3: list[tuple[str, str, dict[str, str], str]] = [
    # F1: a local action outside .github/actions/
    ("F1 action in tools/ with event data in run", "F1",
     {PROBE_YML: probe_wf("      - uses: ./tools/act\n"), "tools/act/action.yml": composite(EVENT_RUN)},
     "run-interpolation"),
    ("F1 action at the repo root (uses: ./)", "F1",
     {PROBE_YML: probe_wf("      - uses: ./\n"), "action.yml": composite(EVENT_RUN)}, "run-interpolation"),
    ("F1 action in tools/ holding a checkout with no with", "F1",
     {PROBE_YML: probe_wf("      - uses: ./tools/act\n"),
      "tools/act/action.yml": composite(f"    - uses: {CO} # v4.4.0\n")}, "persist-credentials"),
    ("F1 action in tools/ with event data in a shell template", "F1",
     {PROBE_YML: probe_wf("      - uses: ./tools/act\n"),
      "tools/act/action.yaml": composite(f"    - run: echo hi\n      shell: {SHELL_TPL}\n")}, "run-interpolation"),
    # F2: two keys YAML 1.1 reads as the same boolean
    ("F2 step env yes then on", "F2",
     {PROBE_YML: probe_wf('      - run: echo "$yes"\n        env:\n          yes: ${{ secrets.X }}\n          on: x\n')},
     "no-secrets"),
    ("F2 step env yes then true", "F2",
     {PROBE_YML: probe_wf('      - run: echo "$yes"\n        env:\n          yes: ${{ secrets.X }}\n          true: x\n')},
     "no-secrets"),
    ("F2 workflow env no then off", "F2",
     {PROBE_YML: probe_wf(OK, head="env:\n  no: ${{ secrets.X }}\n  off: x\n")}, "no-secrets"),
    ("F2 job env on then yes with toJSON(secrets)", "F2",
     {PROBE_YML: probe_wf(OK, job_head="    env:\n      on: ${{ toJSON(secrets) }}\n      yes: x\n")}, "no-secrets"),
    ("F2 an action's with: yes then on", "F2",
     {PROBE_YML: probe_wf("      - uses: ./.github/actions/probe\n"),
      ".github/actions/probe/action.yml": composite(
          f"    - uses: actions/setup-node@{SHA} # v4.4.0\n      with:\n        yes: ${{{{ secrets.X }}}}\n        on: x\n")},
     "no-secrets"),
    # F3: actions/checkout with a path segment
    ("F3 checkout/.@sha with no with", "F3",
     {PROBE_YML: probe_wf(f"      - uses: actions/checkout/.@{SHA} # v4.4.0\n")}, "persist-credentials"),
    ("F3 checkout/\\@sha with no with", "F3",
     {PROBE_YML: probe_wf(f"      - uses: actions/checkout/\\@{SHA} # v4.4.0\n")}, "persist-credentials"),
    # F4: a tag on a key or mapping where only step keys were checked for it
    ("F4 workflow defaults: !!str run:", "F4",
     {PROBE_YML: probe_wf(OK, head=f"defaults:\n  !!str run:\n    shell: {SHELL_TPL}\n")}, "run-interpolation"),
    ("F4 workflow defaults: run: !!str shell:", "F4",
     {PROBE_YML: probe_wf(OK, head=f"defaults:\n  run:\n    !!str shell: {SHELL_TPL}\n")}, "run-interpolation"),
    ("F4 workflow defaults: !!map", "F4",
     {PROBE_YML: probe_wf(OK, head=f"defaults: !!map\n  run:\n    shell: {SHELL_TPL}\n")}, "run-interpolation"),
    ("F4 job defaults: run: !!map", "F4",
     {PROBE_YML: probe_wf(OK, job_head=f"    defaults:\n      run: !!map\n        shell: {SHELL_TPL}\n")},
     "run-interpolation"),
    ("F4 action under .github/actions/ with !!str steps:", "F4",
     {PROBE_YML: probe_wf("      - uses: ./.github/actions/probe\n"),
      ".github/actions/probe/action.yml": composite(EVENT_RUN, runs="runs:\n  using: composite\n  !!str steps:\n")},
     "run-interpolation"),
    ("F4 action under .github/actions/ with runs: !!map", "F4",
     {PROBE_YML: probe_wf("      - uses: ./.github/actions/probe\n"),
      ".github/actions/probe/action.yml": composite(EVENT_RUN, runs="runs: !!map\n  using: composite\n  steps:\n")},
     "run-interpolation"),
    # F5: a YAML 1.1 merge key where GitHub reads a literal `<<` key
    ("F5 a merge key under services drops a secret", "F5",
     {PROBE_YML: probe_wf(OK, job_head="    services:\n      db:\n        image: postgres\n      <<:\n        db:\n"
                                      "          image: postgres\n          env:\n            P: ${{ secrets.X }}\n")},
     "no-secrets"),
]


def plant_real(files: dict[str, str]) -> tuple[int, list[str], str]:
    """Run the checker over a copy of this repo's real workflows plus `files`."""
    with tempfile.TemporaryDirectory() as root:
        h.copy_real_tree(root)
        for rel, text in files.items():
            path = os.path.join(root, *rel.split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(text)
        code, res, err = h.chk.run(root)
    return code, res.violations, err


class Round3ProbesAreRefused(unittest.TestCase):
    def test_there_are_18_round_3_probes_in_five_families(self):
        self.assertEqual(len(ROUND3), 18)
        self.assertEqual(len({p[0] for p in ROUND3}), 18, "probe ids must be unique")
        self.assertEqual({p[1] for p in ROUND3}, {"F1", "F2", "F3", "F4", "F5"})

    def test_the_real_frame_passes_on_its_own(self):
        self.assertEqual(plant_real({}), (0, [], ""))

    def test_every_round_3_probe_is_refused_under_its_rule(self):
        for pid, family, files, rule in ROUND3:
            with self.subTest(probe=pid, family=family):
                code, found, err = plant_real(files)
                self.assertEqual((code, err), (1, ""), found)
                self.assertIn(rule, rules(found), found)
                # The frame is clean, so nothing but a security rule may fire.
                self.assertLessEqual(rules(found), SECURITY, found)

    def test_the_round_3_shapes_without_the_violation_pass(self):
        # The same files with the violation removed (or spelled as GitHub and PyYAML both
        # read it) pass, so a refusal above comes from the probe, not from its shape.
        clean = [
            {PROBE_YML: probe_wf("      - uses: ./tools/act\n"),
             "tools/act/action.yml": composite("    - run: echo hi\n      shell: bash\n")},
            {PROBE_YML: probe_wf("      - uses: ./\n"), "action.yml": composite("    - run: echo hi\n      shell: bash\n")},
            {PROBE_YML: probe_wf('      - run: echo "$A"\n        env:\n          A: ${{ github.sha }}\n          B: x\n')},
            {PROBE_YML: probe_wf(f"      - uses: actions/checkout/.@{SHA} # v4.4.0\n"
                                 "        with:\n          persist-credentials: false\n")},
            {PROBE_YML: probe_wf(OK, head="defaults:\n  run:\n    shell: bash\n")},
            {PROBE_YML: probe_wf(OK, job_head="    services:\n      db:\n        image: postgres\n")},
        ]
        for files in clean:
            with self.subTest(files=files):
                self.assertEqual(plant_real(files), (0, [], ""))

    def test_a_local_action_the_checker_did_not_read_is_refused(self):
        # F1, the other half: `uses: ./x` must name a directory whose action.yml or
        # action.yaml the checker read. A missing one, one outside the repo, and one under
        # a skipped directory (node_modules) all fail closed.
        for target, extra in (
            ("./tools/none", {}),
            ("./../outside", {}),
            ("./node_modules/act", {"node_modules/act/action.yml": composite(EVENT_RUN)}),
            ("./.github/workflows/probe.yml", {}),
        ):
            with self.subTest(target=target):
                code, found, err = plant_real({PROBE_YML: probe_wf(f"      - uses: {target}\n"), **extra})
                self.assertEqual((code, err), (1, ""), found)
                self.assertTrue({"persist-credentials", "run-interpolation"} <= rules(found), found)
        # A job-level call of a local reusable workflow the checker read is fine.
        code, found, err = plant_real({
            PROBE_YML: "name: Probe\non:\n  pull_request:\npermissions:\n  contents: read\n"
                       "jobs:\n  call:\n    uses: ./.github/workflows/reuse.yml\n",
            ".github/workflows/reuse.yml": "name: Reuse\non:\n  workflow_call:\npermissions:\n  contents: read\n"
                                           "jobs:\n  r:\n    runs-on: ubuntu-latest\n    steps:\n" + OK,
        })
        self.assertEqual((code, found, err), (0, [], ""))


# The round 3 verifier's real-file plant (issue #1285 "Repro"): a new mutant.yml and a
# composite action at tools/mutant/action.yml, checked by spawning the checker exactly as
# the required step runs it.
MUTANT3_YML = (
    "name: Mutant\n"
    "on:\n"
    "  pull_request:\n"
    "permissions:\n"
    "  contents: read\n"
    "jobs:\n"
    "  mutant:\n"
    "    runs-on: ubuntu-latest\n"
    "    steps:\n"
    f"      - uses: actions/checkout/.@{SHA} # v4.4.0\n"
    "      - uses: ./tools/mutant\n"
    "      - env:\n"
    "          # ${{ '\n"
    "          yes: ${{ secrets.MUTANT_TOKEN }}\n"
    "          on: x\n"
    "          # ' }}\n"
    '        run: echo "$yes"\n'
)
MUTANT3_ACTION = composite(f"    - uses: {CO} # v4.4.0\n" + EVENT_RUN)


class Round3RealFilePlant(unittest.TestCase):
    def test_the_round_3_plant_fails_the_checker_as_the_required_step_runs_it(self):
        with tempfile.TemporaryDirectory() as root:
            h.copy_real_tree(root)

            def spawn() -> subprocess.CompletedProcess[str]:
                return subprocess.run([sys.executable, "-I", h.SCRIPT, "--root", root], capture_output=True, text=True)

            clean = spawn()
            self.assertEqual(clean.returncode, 0, clean.stderr)
            with open(os.path.join(root, ".github", "workflows", "mutant.yml"), "w", encoding="utf-8") as fh:
                fh.write(MUTANT3_YML)
            os.makedirs(os.path.join(root, "tools", "mutant"))
            with open(os.path.join(root, "tools", "mutant", "action.yml"), "w", encoding="utf-8") as fh:
                fh.write(MUTANT3_ACTION)
            planted = spawn()
        self.assertEqual(planted.returncode, 1, planted.stdout + planted.stderr)
        lines = [ln for ln in planted.stderr.splitlines() if ln.startswith("VIOLATION ")]
        self.assertEqual(rules(lines), {"no-secrets", "persist-credentials", "run-interpolation"}, planted.stderr)
        # Both checkouts and the action's run: are each named.
        self.assertTrue(any("mutant.yml job mutant step 1" in ln and "persist-credentials" in ln for ln in lines), lines)
        self.assertTrue(any("tools/mutant/action.yml step 1" in ln and "persist-credentials" in ln for ln in lines), lines)
        self.assertTrue(any("tools/mutant/action.yml step 2" in ln and "run-interpolation" in ln for ln in lines), lines)


# --- #1335 (#1331 verifier B1-B3): hosted runners, pin version comments and least privilege.
# Every probe is planted as .github/workflows/zz-mutant.yml into a copy of this repo's real
# workflows (which pass on their own), matching the #1335 plant frame.

ZZ_MUTANT = ".github/workflows/zz-mutant.yml"
NODE_SHA = "49933ea5288caeca8642d1e84afbd3f7d6820020"
NODE_PIN = f"actions/setup-node@{NODE_SHA}"
RUST_SHA = "df2a88e9fe4098bad09cb42c3dec7187f15861fc"
RUST_PIN = f"dtolnay/rust-toolchain@{RUST_SHA}"
REUSE_PIN = f"octo/repo/.github/workflows/reuse.yml@{SHA}"
ALL_READ_PERMS = (
    "  contents: read\n"
    "  actions: read\n"
    "  packages: read\n"
    "  pull-requests: read\n"
    "  issues: read\n"
    "  security-events: read\n"
    "  deployments: read\n"
)


def b_wf(
    *,
    perms: str = "permissions:\n  contents: read\n",
    runs_on: str = "    runs-on: ubuntu-latest\n",
    job_extra: str = "",
    steps: str = CHECKOUT_OK,
    job_body: str | None = None,
) -> str:
    """Build a #1335 probe workflow with clean defaults so only the planted gap fails."""
    body = job_body if job_body is not None else f"{job_extra}{runs_on}    steps:\n{steps}"
    return f"name: Mutant\non:\n  pull_request:\n{perms}jobs:\n  mutant:\n{body}"


# (id, family, files, expected rule, exact_rule_only)
GAPS_1335: list[tuple[str, str, dict[str, str], str, bool]] = [
    # --- B1: Hosted runners only ---
    ("B1 matrix include expression (fromJSON)", "B1",
     {ZZ_MUTANT: b_wf(
         job_extra="    strategy:\n      matrix:\n        os: [ubuntu-latest]\n"
                   "        include: ${{ fromJSON('[{\"os\":\"self-hosted\"}]') }}\n",
         runs_on="    runs-on: ${{ matrix.os }}\n")},
     "runner", True),
    ("B1 matrix include non-list string", "B1",
     {ZZ_MUTANT: b_wf(
         job_extra="    strategy:\n      matrix:\n        os: [ubuntu-latest]\n        include: not-a-list\n",
         runs_on="    runs-on: ${{ matrix.os }}\n")},
     "runner", True),
    ("B1 matrix include non-mapping item", "B1",
     {ZZ_MUTANT: b_wf(
         job_extra="    strategy:\n      matrix:\n        os: [ubuntu-latest]\n        include: [self-hosted]\n",
         runs_on="    runs-on: ${{ matrix.os }}\n")},
     "runner", True),
    ("B1 matrix include expression inside entry", "B1",
     {ZZ_MUTANT: b_wf(
         job_extra="    strategy:\n      matrix:\n        os: [ubuntu-latest]\n"
                   "        include:\n          - os: ${{ inputs.runner }}\n",
         runs_on="    runs-on: ${{ matrix.os }}\n")},
     "runner", True),
    ("B1 matrix include case-variant key (OS: self-hosted)", "B1",
     {ZZ_MUTANT: b_wf(
         job_extra="    strategy:\n      matrix:\n        os: [ubuntu-latest]\n"
                   "        include:\n          - OS: self-hosted\n",
         runs_on="    runs-on: ${{ matrix.os }}\n")},
     "runner", True),
    ("B1 matrix include missing runner key", "B1",
     {ZZ_MUTANT: b_wf(
         job_extra="    strategy:\n      matrix:\n        include:\n          - os: ubuntu-latest\n          - other: 1\n",
         runs_on="    runs-on: ${{ matrix.os }}\n")},
     "runner", True),
    ("B1 strategy expression", "B1",
     {ZZ_MUTANT: b_wf(
         job_extra="    strategy: ${{ fromJSON('{\"matrix\":{\"os\":[\"self-hosted\"]}}') }}\n",
         runs_on="    runs-on: ${{ matrix.os }}\n")},
     "runner", True),
    ("B1 matrix expression", "B1",
     {ZZ_MUTANT: b_wf(
         job_extra="    strategy:\n      matrix: ${{ fromJSON('{\"os\":[\"self-hosted\"]}') }}\n",
         runs_on="    runs-on: ${{ matrix.os }}\n")},
     "runner", True),
    ("B1 custom macos prefix (macos-utm-host)", "B1",
     {ZZ_MUTANT: b_wf(runs_on="    runs-on: macos-utm-host\n")},
     "runner", True),
    ("B1 custom ubuntu prefix (ubuntu-selfhosted-maintainer-box)", "B1",
     {ZZ_MUTANT: b_wf(runs_on="    runs-on: ubuntu-selfhosted-maintainer-box\n")},
     "runner", True),
    ("B1 custom windows prefix (windows-custom-box)", "B1",
     {ZZ_MUTANT: b_wf(runs_on="    runs-on: windows-custom-box\n")},
     "runner", True),
    ("B1 runs-on object with group and labels", "B1",
     {ZZ_MUTANT: b_wf(runs_on="    runs-on:\n      group: self\n      labels: [ubuntu-latest]\n")},
     "runner", True),
    ("B1 runs-on object with labels only", "B1",
     {ZZ_MUTANT: b_wf(runs_on="    runs-on:\n      labels: [ubuntu-latest]\n")},
     "runner", True),
    ("B1 runs-on empty list", "B1",
     {ZZ_MUTANT: b_wf(runs_on="    runs-on: []\n")},
     "runner", True),
    ("B1 runs-on multi-label hosted list", "B1",
     {ZZ_MUTANT: b_wf(runs_on="    runs-on: [ubuntu-latest, macos-latest]\n")},
     "runner", True),
    ("B1 runs-on expression with literal prefix", "B1",
     {ZZ_MUTANT: b_wf(
         job_extra="    strategy:\n      matrix:\n        ver: ['24.04']\n",
         runs_on="    runs-on: ubuntu-${{ matrix.ver }}\n")},
     "runner", True),
    ("B1 runs-on non-string scalar", "B1",
     {ZZ_MUTANT: b_wf(runs_on="    runs-on: 123\n")},
     "runner", True),
    ("B1 duplicate runs-on key", "B1",
     {ZZ_MUTANT: b_wf(runs_on="    runs-on: self-hosted\n    runs-on: ubuntu-latest\n")},
     "runner", False),
    # --- B2: Pinned actions with version comment ---
    ("B2 double-quoted uses key, no comment", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f'      - "uses": {NODE_PIN}\n')},
     "pin-comment", True),
    ("B2 single-quoted uses key, no comment", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - 'uses': {NODE_PIN}\n")},
     "pin-comment", True),
    ("B2 escaped uses key, no comment", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f'      - "u\\x73es": {NODE_PIN}\n')},
     "pin-comment", True),
    ("B2 explicit ? uses key, no comment", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - ? uses\n        : {NODE_PIN}\n")},
     "pin-comment", True),
    ("B2 flow mapping uses, no comment", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - {{uses: {NODE_PIN}}}\n")},
     "pin-comment", True),
    ("B2 flow mapping uses, comment outside braces", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - {{uses: {NODE_PIN}}} # v4.4.0\n")},
     "pin-comment", True),
    ("B2 uses value on next line, no comment", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses:\n          {NODE_PIN}\n")},
     "pin-comment", True),
    ("B2 uses value on next line, comment on key line", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: # v4.4.0\n          {NODE_PIN}\n")},
     "pin-comment", True),
    ("B2 block scalar folded (>-, no comment)", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: >-\n          {NODE_PIN}\n")},
     "pin-comment", True),
    ("B2 block scalar literal (|-, header comment)", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: |- # v4.4.0\n          {NODE_PIN}\n")},
     "pin-comment", True),
    ("B2 bogus comment (# x)", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: {NODE_PIN} # x\n")},
     "pin-comment", True),
    ("B2 bogus comment (# todo)", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: {NODE_PIN} # todo\n")},
     "pin-comment", True),
    ("B2 empty comment (#)", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: {NODE_PIN} #\n")},
     "pin-comment", True),
    ("B2 moving major-only comment (# v4)", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: {NODE_PIN} # v4\n")},
     "pin-comment", True),
    ("B2 untagged comment on tagged action", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: {NODE_PIN} # master branch commit\n")},
     "pin-comment", True),
    ("B2 bogus comment on dtolnay/rust-toolchain", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: {RUST_PIN} # x\n")},
     "pin-comment", True),
    ("B2 job-level reusable call, quoted uses, no comment", "B2",
     {ZZ_MUTANT: b_wf(job_body=f'    "uses": {REUSE_PIN}\n')},
     "pin-comment", True),
    ("B2 job-level reusable call, bogus comment (# x)", "B2",
     {ZZ_MUTANT: b_wf(job_body=f"    uses: {REUSE_PIN} # x\n")},
     "pin-comment", True),
    ("B2 aliased uses scalar from anchored name", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - name: &a {NODE_PIN} # v4.4.0\n        uses: *a\n")},
     "pin-comment", True),
    ("B2 local composite action, quoted uses, no comment", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + "      - uses: ./tools/act\n"),
      "tools/act/action.yml": composite(f'    - "uses": {NODE_PIN}\n')},
     "pin-comment", True),
    ("B2 local composite action, bogus comment (# x)", "B2",
     {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + "      - uses: ./tools/act\n"),
      "tools/act/action.yml": composite(f"    - uses: {NODE_PIN} # x\n")},
     "pin-comment", True),
    # --- B3: Least privilege ---
    ("B3 job all-read mapping", "B3",
     {ZZ_MUTANT: b_wf(job_extra="    permissions:\n" + "".join("    " + ln for ln in ALL_READ_PERMS.splitlines(True)))},
     "job-permissions", True),
    ("B3 top-level all-read mapping", "B3",
     {ZZ_MUTANT: b_wf(perms="permissions:\n" + ALL_READ_PERMS)},
     "top-level-permissions", True),
    ("B3 top-level empty {} with job packages: read", "B3",
     {ZZ_MUTANT: b_wf(perms="permissions: {}\n", job_extra="    permissions:\n      packages: read\n")},
     "job-permissions", True),
    ("B3 top-level empty {} with job contents: read", "B3",
     {ZZ_MUTANT: b_wf(perms="permissions: {}\n", job_extra="    permissions:\n      contents: read\n")},
     "job-permissions", True),
    ("B3 top-level contents: read with job packages: read", "B3",
     {ZZ_MUTANT: b_wf(job_extra="    permissions:\n      packages: read\n")},
     "job-permissions", True),
    ("B3 top-level packages: read only", "B3",
     {ZZ_MUTANT: b_wf(perms="permissions:\n  packages: read\n")},
     "top-level-permissions", True),
    ("B3 top-level null permissions", "B3",
     {ZZ_MUTANT: b_wf(perms="permissions:\n")},
     "top-level-permissions", True),
    ("B3 job null permissions", "B3",
     {ZZ_MUTANT: b_wf(job_extra="    permissions:\n")},
     "job-permissions", True),
    ("B3 job non-mapping permissions (list)", "B3",
     {ZZ_MUTANT: b_wf(job_extra="    permissions: [contents]\n")},
     "job-permissions", True),
    ("B3 top-level duplicate permissions key", "B3",
     {ZZ_MUTANT: b_wf(perms="permissions:\n  contents: write\npermissions:\n  contents: read\n")},
     "top-level-permissions", False),
    ("B3 job duplicate permissions key", "B3",
     {ZZ_MUTANT: b_wf(job_extra="    permissions:\n      packages: read\n    permissions:\n      contents: read\n")},
     "job-permissions", False),
    ("B3 duplicate job id hiding wide permissions", "B3",
     {ZZ_MUTANT: "name: Mutant\non:\n  pull_request:\npermissions:\n  contents: read\njobs:\n"
                 "  mutant:\n    runs-on: ubuntu-latest\n    permissions:\n      packages: read\n    steps:\n"
                 + CHECKOUT_OK
                 + "  mutant:\n    runs-on: ubuntu-latest\n    steps:\n"
                 + CHECKOUT_OK},
     "job-permissions", False),
]


class Gaps1335ProbesAreRefused(unittest.TestCase):
    def test_every_1335_probe_is_refused_under_its_rule(self):
        self.assertEqual({p[1] for p in GAPS_1335}, {"B1", "B2", "B3"})
        self.assertEqual(len({p[0] for p in GAPS_1335}), len(GAPS_1335), "probe ids must be unique")
        for pid, family, files, rule, exact in GAPS_1335:
            with self.subTest(probe=pid, family=family):
                code, found, err = plant_real(files)
                self.assertEqual((code, err), (1, ""), found)
                self.assertIn(rule, rules(found), found)
                if exact:
                    self.assertEqual(rules(found), {rule}, found)

    def test_clean_b1_b2_b3_shapes_pass(self):
        clean = [
            {ZZ_MUTANT: b_wf(runs_on="    runs-on: ubuntu-24.04\n")},
            {ZZ_MUTANT: b_wf(runs_on="    runs-on: [macos-15]\n")},
            {ZZ_MUTANT: b_wf(
                job_extra="    strategy:\n      matrix:\n        os: [ubuntu-latest]\n"
                          "        include:\n          - os: macos-15\n",
                runs_on="    runs-on: ${{ matrix.os }}\n")},
            {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f'      - "uses": {NODE_PIN} # v4.4.0\n')},
            {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: {NODE_PIN} # v4.4.0-rc.1\n")},
            {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: {RUST_PIN} # master branch commit\n")},
            {ZZ_MUTANT: b_wf(steps=CHECKOUT_OK + f"      - uses: docker://alpine@sha256:{'a' * 64}\n")},
            {ZZ_MUTANT: b_wf(job_body=f"    uses: {REUSE_PIN} # v1.0.0\n")},
            {ZZ_MUTANT: b_wf(job_extra="    permissions: {}\n")},
            {ZZ_MUTANT: b_wf(job_extra="    permissions:\n      contents: read\n")},
            {ZZ_MUTANT: b_wf(job_extra="    permissions:\n      contents: none\n")},
            {ZZ_MUTANT: b_wf(perms="permissions: {}\n")},
            {ZZ_MUTANT: b_wf(perms="permissions: {}\n", job_extra="    permissions: {}\n")},
        ]
        for files in clean:
            with self.subTest(files=files):
                self.assertEqual(plant_real(files), (0, [], ""))

    def test_combined_1335_plant_fails_the_checker_cli_with_all_four_rules(self):
        # All three #1335 gap classes planted in one .github/workflows/zz-mutant.yml,
        # invoked via `python3 -I scripts/ci-hygiene-check.py` just as the required step runs it.
        combined = (
            "name: Mutant\n"
            "on:\n"
            "  pull_request:\n"
            "permissions:\n"
            + ALL_READ_PERMS
            + "jobs:\n"
            "  b1-include:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        os: [ubuntu-latest]\n"
            "        include: ${{ fromJSON('[{\"os\":\"self-hosted\"}]') }}\n"
            "    runs-on: ${{ matrix.os }}\n"
            "    steps:\n"
            + CHECKOUT_OK
            + "  b1-prefix:\n"
            "    runs-on: macos-utm-host\n"
            "    permissions:\n"
            "      packages: read\n"
            "    steps:\n"
            + CHECKOUT_OK
            + f'      - "uses": {NODE_PIN}\n'
            + f"      - uses: {NODE_PIN} # x\n"
        )
        with tempfile.TemporaryDirectory() as root:
            h.copy_real_tree(root)
            with open(os.path.join(root, ".github", "workflows", "zz-mutant.yml"), "w", encoding="utf-8") as fh:
                fh.write(combined)
            p = subprocess.run([sys.executable, "-I", h.SCRIPT, "--root", root], capture_output=True, text=True)
        self.assertEqual(p.returncode, 1, p.stdout + p.stderr)
        lines = [ln for ln in p.stderr.splitlines() if ln.startswith("VIOLATION ")]
        self.assertEqual(
            rules(lines),
            {"runner", "pin-comment", "top-level-permissions", "job-permissions"},
            p.stderr,
        )


if __name__ == "__main__":
    unittest.main()
