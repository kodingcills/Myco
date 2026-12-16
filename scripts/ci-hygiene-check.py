#!/usr/bin/env python3
"""Fail if any GitHub Actions workflow breaks Myco's public-CI hygiene rules.

  ci-hygiene-check.py [--root DIR]

M2-14 (plan label, Linear pending). The policy is in docs/ci.md ("Security posture")
and docs/security/public-release-safety.md. This script is its enforcement: CI runs it
in the required `check` job and its macOS shards, in every mode (step `Workflow security
rules (parser, every mode)`, #1280), and in `ci hygiene (workflows)`. A missing PyYAML
fails the import, so the step fails. It reads every `.github/workflows/*.yml|*.yaml`
under --root (default: this repo) and every local action (`action.yml|action.yaml`)
anywhere in the repo outside `.git/` and `node_modules/` (#1285), and reports each
violation as

  VIOLATION <rule> <file>[ job <id>][ step <n>]: <what is wrong>

Rules:
  pull-request-target   no workflow is triggered by `pull_request_target`. It runs with
                        the base repo's secrets and a write token; with PR code checked
                        out that is a takeover. Myco uses `pull_request` only.
  runner                every job's `runs-on` resolves to an exact allowlisted standard
                        GitHub-hosted label (`HOSTED_LABELS`), as a single string or a
                        one-element list of strings. `self-hosted`, any custom label even
                        with an `ubuntu-`/`macos-`/`windows-` prefix, runner `group:`/`labels:`
                        objects, multi-label lists, empty lists, non-strings, duplicate/unsure
                        job keys, and any `runs-on` or `strategy.matrix` expression or
                        non-literal `include` the script cannot resolve all fail (#1335 B1).
                        `${{ matrix.<key> }}` is resolved only from a fully literal
                        `strategy.matrix` via `matrix_combos`.
  workflow-run-write    a workflow triggered by `workflow_run` holds no write
                        permission, at the top level or in any job.
  top-level-permissions every workflow sets top-level `permissions` to `{contents: read}`
                        or `{}` (exact; no other read or write scopes, no `read-all`,
                        `write-all`, null, or non-mapping; #1335 B3). Without it the token
                        gets the repository default, which may be write.
  job-permissions       every job-level `permissions` (when present) is a subset of the
                        top-level granted permissions (`{}` or narrowing a top-level scope
                        to `none`; never adding or widening any scope, including from `{}`
                        to `read`, and never `write`, `write-all`, `read-all`, null, or a
                        non-mapping; #1335 B3).
  unpinned-action       every `uses:` of a step or a reusable-workflow job is local
                        (`./...`), `docker://...@sha256:<64 hex>`, or
                        `owner/repo[/path]@<40-hex commit SHA>`. A tag or branch can be
                        moved to new code after review.
  pin-comment           every SHA-pinned `uses:` (in any YAML spelling: quoted/escaped/
                        explicit key, flow map, block scalar, next-line value, alias, or
                        duplicate key, located via composed YAML node marks) sits on one
                        line with a trailing `# vX.Y.Z` version comment (or an explicitly
                        listed untagged-action comment such as `dtolnay/rust-toolchain`'s
                        `# master branch commit`; #1335 B2).
  required-check-unique (#836) each required check name (`scripts/ci-required-checks.json`
                        under --root, plus `attribution guard`) is reported by exactly
                        one check run: one job, in one workflow file, in one matrix
                        combination. Branch protection matches required checks by name,
                        so a second job reporting a required name (a trivially green
                        one, say) could stand in for the real one. Matrix expansions
                        (values, `include`, `exclude`) and `${{ matrix.<key> }}` name
                        templates are rendered (the key in any letter case, as GitHub
                        reads it). Wherever the script cannot render a name exactly it
                        fails closed: any other expression in a job name, a matrix key
                        a combination does not hold, an expression whose end is not
                        certain (one holding a quoted string runs to the last `}}`), and
                        a matrix the script cannot resolve all match any text, and a job
                        whose name could then render to a required name fails. Names
                        compare case-insensitively, so a case variant also fails.
                        (#1008) A job GitHub skips (a job-level `if`, a failed or
                        skipped `need`) reports one check run before its matrix is
                        applied, so a matrix job or a reusable call also counts for
                        its skipped name: the bare name, the un-rendered name
                        template, or ANY parts where neither is certain. Job ids,
                        names and matrices are read with every plain scalar that
                        YAML 1.1 (PyYAML) and YAML 1.2 (GitHub) read differently
                        (`on`, `yes`, `010`, `1_000`, `1e3`, any float or
                        timestamp) or that carries an explicit tag (`!` and `!!`
                        alike, on a scalar, mapping or sequence) marked unsure, and
                        a mapping with a duplicate key gets an unsure key; an unsure
                        name, job id or key under `jobs:` matches any text and an
                        unsure matrix is unresolvable. A matrix with a key that is
                        not text or a value that is a mapping or a list is
                        unresolvable, scalar values that a comparison could
                        confuse (`1` and `true`) make it unresolvable, and a
                        values suffix holding an empty or null value matches any
                        text after the name. A workflow holding a character only
                        YAML 1.1 reads as a line break (U+0085, U+2028, U+2029)
                        could report any name.
  no-secrets            no workflow or local action reads a secret: no `${{ }}`
                        expression anywhere (keys and values, at any depth) uses the
                        `secrets` context (any letter case, `secrets.X`, `secrets['X']`,
                        `toJSON(secrets)`), and no mapping key is `secrets` (a reusable
                        call's `secrets: inherit` or mapping, `on.workflow_call.secrets`).
                        It reads the COMPOSED nodes (every key and value before the
                        document is built), so two keys YAML 1.1 reads as one (`yes` and
                        `on`, `no` and `off`) and a `<<` merge cannot drop an entry
                        (#1285). An expression the script cannot read (an unterminated
                        string or expression) fails. Not covered: `github.token`, which is
                        the read-only workflow token, not a repository secret.
  persist-credentials   every step that uses `actions/checkout` (owner and repo are the
                        first two path segments of `uses:`, split on `/` and `\\`, empty
                        segments dropped, in any letter case: `actions/checkout/.@<sha>`
                        counts, #1285) has `with: persist-credentials: false` (the YAML
                        boolean, or the text `false`), read with the YAML 1.2-sure loader:
                        a YAML 1.1-only spelling (`no`, `off`), an expression, a missing
                        `with:` or key, a `with:` that is not a mapping, a step mapping
                        with a duplicate key, and `steps:` that is not a list all fail.
  run-interpolation     no `run:` script interpolates event data: every `${{ }}` in a
                        `run:` value may read only the `runner` and `matrix` contexts
                        (functions and literals allowed). `github`, `inputs`, `env`,
                        `steps`, `needs`, `vars`, `job`, `strategy` and any other context
                        fail, as does an expression the script cannot read and a `run:`
                        that is not a string. A step's `shell:` and a workflow's or job's
                        `defaults: run: shell:` are read the same way (GitHub runs the
                        template with the script in `{0}`). Event data reaches a script
                        through `env:`.
                        Not covered: a matrix whose values come from an expression (its
                        `matrix.*` values are then not literals), and inputs interpolated
                        by actions (`actions/github-script`'s `script:`, say).
  Both step rules fail closed (#1285) on anything they could not read: a local `uses: ./...`
  that names no action (for a job, no workflow) this script read, and anywhere in a workflow
  or action an explicit tag, a duplicate or `<<` merge key, or a plain scalar YAML 1.1 and
  1.2 read differently (`yes`, `off`, `1.0`), other than a workflow's top-level `on` key.

Exit 0 with `CI HYGIENE OK: ...` when there is no violation, 1 with
`CI HYGIENE FAILED: <n> violations` otherwise, and 2 when there is nothing to check
(no workflow file), a file does not parse, or the required-check list is missing or
malformed.
"""

from __future__ import annotations

import argparse
import itertools
import json
import os
import re
import sys
from dataclasses import dataclass, field

import yaml

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Exact allowlist of official standard GitHub-hosted runner labels (#1335 B1).
# Prefix matching (`ubuntu-*`, `macos-*`, `windows-*`) is unsafe: GitHub routes a job to a
# self-hosted runner by any matching custom label alone.
HOSTED_LABELS = frozenset({
    "ubuntu-latest",
    "ubuntu-24.04",
    "ubuntu-24.04-arm",
    "ubuntu-22.04",
    "ubuntu-22.04-arm",
    "macos-latest",
    "macos-15",
    "macos-15-intel",
    "macos-14",
    "macos-13",
    "windows-latest",
    "windows-2025",
    "windows-2022",
    "windows-11-arm",
})
MATRIX_EXPR = re.compile(r"^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}$", re.IGNORECASE)
SHA_PIN = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(/[^@\s]+)?@[0-9a-f]{40}$")
DOCKER_PIN = re.compile(r"^docker://[^@\s]+@sha256:[0-9a-f]{64}$")
# Pin version comment format (#1335 B2): a concrete release tag (`vX.Y.Z`, with optional
# prerelease suffix). Actions whose upstream repo has no release tags (docs/ci.md) get an
# explicit per-action entry instead of loosening the check for every pin.
VERSION_COMMENT = re.compile(r"^v\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z-]+)*)?$")
UNTAGGED_ACTION_COMMENTS = {
    "dtolnay/rust-toolchain": re.compile(r"^master branch commit$"),
}
PIN_TAIL_COMMENT = re.compile(r"^[ \t]+#(.*)$")

# The required-check list ci.yml's checks come from (scripts/ci-required-green.ts and
# test/ci-hygiene/test_ci_plan.py read it too), and the sixth required check, which
# attribution-guard.yml reports.
REQUIRED_CHECKS_FILE = os.path.join("scripts", "ci-required-checks.json")
EXTRA_REQUIRED = ("attribution guard",)
# GitHub's context names ignore letter case: `Matrix.OS` reads `matrix.os`.
MATRIX_REF = re.compile(r"^\s*matrix\.([A-Za-z0-9_-]+)\s*$", re.IGNORECASE)
# One unresolved part of a job name: it could render to any text.
ANY = object()
# Characters YAML 1.1 (PyYAML) reads as line breaks and YAML 1.2 does not.
YAML11_ONLY_BREAKS = (chr(0x85), chr(0x2028), chr(0x2029))


@dataclass(frozen=True)
class Unsure:
    """(#1008) A plain scalar whose reading is not certain: YAML 1.1 (PyYAML) and YAML 1.2
    (GitHub's parser) read it differently, it is a number whose rendering is not certain
    (a float, `-0`, `+1`, a leading zero, 15 digits or more), or it carries an explicit tag."""

    text: str

    def __str__(self) -> str:
        return self.text


UNSURE_TAG = "tag:myco.invalid,2026:unsure"
_STR, _BOOL, _NULL, _INT, _FLOAT = (f"tag:yaml.org,2002:{t}" for t in ("str", "bool", "null", "int", "float"))
# The YAML 1.2 core schema, which GitHub's workflow parser follows for plain scalars.
_CORE12 = (
    (_NULL, re.compile(r"^(?:~|null|Null|NULL|)$")),
    (_BOOL, re.compile(r"^(?:true|True|TRUE|false|False|FALSE)$")),
    (_INT, re.compile(r"^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$")),
    (_FLOAT, re.compile(r"^(?:[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?"
                        r"|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$")),
)
# An integer both readings agree on and that renders as written.
_CANON_INT = re.compile(r"^(?:0|-?[1-9][0-9]{0,13})$")


def core12_tag(value: str) -> str:
    return next((tag for tag, rx in _CORE12 if rx.match(value)), _STR)


class Yaml12SureLoader(yaml.SafeLoader):
    """Reads plain scalars only where YAML 1.1 and YAML 1.2 agree; any other plain scalar,
    and any scalar with an explicit tag, becomes `Unsure`."""

    def resolve(self, kind, value, implicit):
        tag = super().resolve(kind, value, implicit)
        if kind is not yaml.ScalarNode or not implicit[0]:
            return tag
        if tag != core12_tag(value):
            return UNSURE_TAG
        if tag in (_STR, _BOOL, _NULL) or (tag == _INT and _CANON_INT.match(value)):
            return tag
        return UNSURE_TAG

    # Any explicit tag, the non-specific `!` included, makes the node unsure. PyYAML resolves
    # `! "true"` as the boolean true, where YAML 1.2 reads the text `true` (round-2 D1); a
    # tagged mapping or sequence (`!!omap`, `!!set`, `!`) has no reading this checker trusts.
    def compose_scalar_node(self, anchor):
        return self._mark_tagged(super().compose_scalar_node, anchor)

    def compose_sequence_node(self, anchor):
        return self._mark_tagged(super().compose_sequence_node, anchor)

    def compose_mapping_node(self, anchor):
        return self._mark_tagged(super().compose_mapping_node, anchor)

    def _mark_tagged(self, compose, anchor):
        explicit = self.peek_event().tag is not None
        node = compose(anchor)
        if explicit:
            node.tag = UNSURE_TAG
        return node

    def construct_mapping(self, node, deep=False):
        """A mapping with a duplicate key (PyYAML keeps the last one; `1` and `true` collide
        in a Python dict too) gets an `Unsure` key, so no reading of it is trusted."""
        mapping = super().construct_mapping(node, deep=deep)
        if len(mapping) < len(node.value):
            mapping[Unsure("<duplicate key>")] = None
        return mapping


def _construct_unsure(loader: yaml.SafeLoader, node: yaml.Node) -> Unsure:
    return Unsure(str(node.value) if isinstance(node, yaml.ScalarNode) else f"<tagged {node.id}>")


Yaml12SureLoader.add_constructor(UNSURE_TAG, _construct_unsure)


@dataclass
class CheckRun:
    """One check run a job reports: its name as literal text and ANY parts."""

    where: str
    parts: list = field(default_factory=list)

    @property
    def concrete(self) -> bool:
        return all(p is not ANY for p in self.parts)

    def text(self) -> str:
        return "".join(p if p is not ANY else "<any>" for p in self.parts)

    def matches(self, name: str) -> bool:
        pattern = ".*".join(re.escape(p) for p in self._literal_runs())
        return re.fullmatch(pattern, name.strip(), re.IGNORECASE | re.DOTALL) is not None

    def _literal_runs(self) -> list[str]:
        """The literal text between ANY parts, outer whitespace stripped like GitHub does."""
        runs, cur = [], ""
        for p in self.parts:
            if p is ANY:
                runs.append(cur)
                cur = ""
            else:
                cur += p
        runs.append(cur)
        runs[0] = runs[0].lstrip()
        runs[-1] = runs[-1].rstrip()
        return runs


@dataclass
class Result:
    violations: list[str] = field(default_factory=list)
    workflows: int = 0
    actions: int = 0
    jobs: int = 0
    uses: int = 0
    # (#1285 F1) Each local `uses: ./...` as (ref, where, job_level), resolved once every
    # file is read: it must name an action (or, for a job, a workflow) the checker read.
    local_uses: list[tuple[str, str, bool]] = field(default_factory=list)

    def add(self, rule: str, where: str, msg: str) -> None:
        self.violations.append(f"VIOLATION {rule} {where}: {msg}")


def triggers(doc: dict) -> set[str]:
    # PyYAML reads the bare key `on` as the boolean True (YAML 1.1).
    on = doc.get("on", doc.get(True))
    if isinstance(on, str):
        return {on}
    if isinstance(on, list):
        return {str(t) for t in on}
    if isinstance(on, dict):
        return {str(t) for t in on}
    return set()


def has_write(perms: object) -> bool:
    if perms == "write-all":
        return True
    if isinstance(perms, dict):
        return any(v == "write" for v in perms.values())
    return False


def check_top_permissions(doc: dict, where: str, res: Result) -> dict[str, str]:
    """(#1335 B3) Top-level `permissions` must be `{contents: read}` or `{}`. Returns the
    effective granted read scopes (`{"contents": "read"}` or `{}`) for job checks."""
    if any(isinstance(k, Unsure) and k.text != TOP_LEVEL_ON for k in doc):
        res.add("top-level-permissions", where, "workflow has a duplicate or unsure top-level key; `permissions` cannot be read")
        return {}
    if "permissions" not in doc:
        res.add("top-level-permissions", where, "no top-level `permissions`; set `contents: read`")
        return {}
    perms = doc["permissions"]
    if not isinstance(perms, dict):
        res.add("top-level-permissions", where, f"`permissions: {perms}` must be `{{contents: read}}` or `{{}}`")
        return {}
    if any(isinstance(k, Unsure) or isinstance(v, Unsure) for k, v in perms.items()):
        res.add("top-level-permissions", where, "`permissions` holds a duplicate, tagged, or YAML 1.1-only entry")
        return {}
    if perms == {}:
        return {}
    if perms == {"contents": "read"}:
        return {"contents": "read"}
    res.add("top-level-permissions", where, f"`permissions: {perms}` must be `{{contents: read}}` or `{{}}`")
    return {}


def check_job_permissions(job: dict, top_granted: dict[str, str], where: str, res: Result) -> None:
    """(#1335 B3) A job's `permissions` (when present) must be a subset of top-level granted
    permissions (`{}` or narrowing a top-level scope to `none`, never adding or widening a scope)."""
    if any(isinstance(k, Unsure) for k in job):
        res.add("job-permissions", where, "job has a duplicate or unsure key; `permissions` cannot be read")
        return
    if "permissions" not in job:
        return
    perms = job["permissions"]
    if not isinstance(perms, dict):
        res.add("job-permissions", where, f"job widens or obscures the token: `permissions: {perms}`")
        return
    if any(isinstance(k, Unsure) or isinstance(v, Unsure) for k, v in perms.items()):
        res.add("job-permissions", where, "job `permissions` holds a duplicate, tagged, or YAML 1.1-only entry")
        return
    for scope, level in perms.items():
        if not isinstance(scope, str) or not isinstance(level, str):
            res.add("job-permissions", where, f"job `permissions` entry `{scope}: {level}` is not text")
            return
        if level == "none":
            if scope not in top_granted:
                res.add("job-permissions", where, f"job `permissions` names `{scope}` outside top-level `permissions`")
                return
            continue
        if top_granted.get(scope) != level:
            res.add(
                "job-permissions",
                where,
                f"job widens the token beyond top-level `permissions` ({top_granted}): `{scope}: {level}`",
            )
            return


def matrix_values(job: dict, key: str) -> list | None:
    """(#1335 B1) Every literal value `matrix.<key>` can take across the job's matrix
    combinations. Fails closed (returns None) whenever the matrix is not fully literal
    (`matrix_combos` is None or empty) or any combination lacks `key`."""
    strategy = job.get("strategy")
    if not isinstance(strategy, dict) or "matrix" not in strategy:
        return None
    combos = matrix_combos(job)
    if not combos:
        return None
    out: list = []
    for combo in combos:
        hits = [v for k, v in combo.items() if str(k).casefold() == key.casefold()]
        if len(hits) != 1:
            return None
        out.append(hits[0])
    return out


def runner_labels(value: object) -> list[str] | None:
    """Flatten one runs-on value to a single hosted-label candidate, or None if it is not a
    string or a one-element list of strings (runner groups, empty lists, and multi-label
    lists fail closed: no standard GitHub-hosted runner takes multiple labels)."""
    if isinstance(value, str):
        return [value]
    if isinstance(value, list) and len(value) == 1 and isinstance(value[0], str):
        return [value[0]]
    return None


def check_runner(job: dict, where: str, res: Result) -> None:
    if any(isinstance(k, Unsure) for k in job):
        res.add("runner", where, "job has a duplicate or unsure key; `runs-on` cannot be read")
        return
    if "uses" in job and "runs-on" not in job:  # a reusable-workflow call has no runner of its own
        return
    runs_on = job.get("runs-on")
    if runs_on is None:
        res.add("runner", where, "job has no `runs-on`")
        return
    candidates: list[object] = [runs_on]
    if isinstance(runs_on, str) and "${{" in runs_on:
        m = MATRIX_EXPR.match(runs_on.strip())
        values = matrix_values(job, m.group(1)) if m else None
        if values is None:
            res.add("runner", where, f"cannot resolve `runs-on: {runs_on}` to GitHub-hosted labels")
            return
        candidates = values
    for cand in candidates:
        labels = runner_labels(cand)
        if labels is None:
            res.add("runner", where, f"`runs-on: {cand}` is not a single GitHub-hosted label")
            continue
        for label in labels:
            if label not in HOSTED_LABELS:
                res.add("runner", where, f"`{label}` is not an official GitHub-hosted runner label")


def scalar_text(value: object) -> object:
    """A matrix value as GitHub renders it in a name, or ANY when it is not a scalar."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return ""
    if isinstance(value, (str, int, float)):
        return str(value)
    return ANY


def holds_expression(value: object) -> bool:
    """True when `${{` appears anywhere in the value: a key, a scalar, or nested inside."""
    if isinstance(value, dict):
        return any(holds_expression(k) or holds_expression(v) for k, v in value.items())
    if isinstance(value, list):
        return any(holds_expression(v) for v in value)
    return isinstance(value, str) and "${{" in value


def holds_unsure(value: object) -> bool:
    """(#1008) True when an `Unsure` scalar appears anywhere in the value, keys included."""
    if isinstance(value, dict):
        return any(holds_unsure(k) or holds_unsure(v) for k, v in value.items())
    if isinstance(value, list):
        return any(holds_unsure(v) for v in value)
    return isinstance(value, Unsure)


def keys_are_ambiguous(matrix: dict, entries: list[dict]) -> bool:
    """True when two matrix keys differ only in letter case (GitHub's contexts ignore case),
    or a key is `include`/`exclude` in other letter case: no reading is certain."""
    spellings: dict[str, set] = {}
    for key in list(matrix) + [k for e in entries for k in e]:
        spellings.setdefault(str(key).casefold(), set()).add(key)
    if any(len(s) > 1 for s in spellings.values()):
        return True
    return any(str(k).casefold() in ("include", "exclude") and k not in ("include", "exclude") for k in matrix)


def nested_or_non_text_key(matrix: dict, axes: dict, entries: list[dict]) -> bool:
    """(Round-3 E1, E2) True when a matrix key (an axis, or a key of an include or exclude
    entry) is not text, or a matrix value is a mapping or a list. How GitHub compares a
    nested mapping key (`{1: x}` against `{true: x}`) or renders a container in the
    ` (values)` suffix is not certain, so such a matrix is refused, never modelled."""
    keys = list(matrix) + [k for e in entries for k in e]
    values = [v for vs in axes.values() for v in vs] + [v for e in entries for v in e.values()]
    return not all(isinstance(k, str) for k in keys) or any(isinstance(v, (dict, list)) for v in values)


def identical(a: object, b: object) -> bool:
    """Same type and same value: equal under any comparison GitHub could make. Matrix values
    are scalars here (`nested_or_non_text_key` refuses containers)."""
    return type(a) is type(b) and a == b


def loosely_equal(a: object, b: object) -> bool:
    """True when some comparison could call the two scalars equal: Python `==` (`1 == true`)
    or the rendered text in any letter case (`1` and `'1'`, `x` and `X`)."""
    if a == b:
        return True
    ta, tb = scalar_text(a), scalar_text(b)
    return ta is not ANY and tb is not ANY and str(ta).casefold() == str(tb).casefold()


def values_are_ambiguous(axes: dict, entries: list[dict]) -> bool:
    """True when one key holds two values that are not identical but that some comparison
    could still call equal (`loosely_equal`): `1` and `true`, `1` and `'1'`, two strings that
    differ only in letter case. Include and exclude match values, and how GitHub compares
    these is not certain, so the matrix fails closed."""
    by_key: dict[str, list] = {}
    for key, values in axes.items():
        by_key.setdefault(str(key).casefold(), []).extend(values)
    for entry in entries:
        for key, value in entry.items():
            by_key.setdefault(str(key).casefold(), []).append(value)
    for values in by_key.values():
        for a, b in itertools.combinations(values, 2):
            if loosely_equal(a, b) and not identical(a, b):
                return True
    return False


def matrix_combos(job: dict) -> list[dict] | None:
    """The job's matrix combinations as GitHub expands them, [{}] for no matrix, or None
    when the matrix is not literal (an expression, or an expression among its values, its
    `include` or its `exclude`), has an `exclude` entry that names no axis, has two keys that
    differ only in letter case, has a key that is not text or a value that is a mapping or a
    list (see `nested_or_non_text_key`), has values whose comparison is not certain (see
    `values_are_ambiguous`), or holds an `Unsure` scalar (#1008). None fails closed: every
    value is then read as able to render any text."""
    if "strategy" not in job:
        return [{}]
    strategy = job["strategy"]
    if not isinstance(strategy, dict) or holds_unsure(strategy):
        return None
    if "matrix" not in strategy:
        return [{}]
    matrix = strategy["matrix"]
    if not isinstance(matrix, dict) or holds_expression(matrix):
        return None
    include = [] if matrix.get("include") is None else matrix.get("include")
    exclude = [] if matrix.get("exclude") is None else matrix.get("exclude")
    if not isinstance(include, list) or not isinstance(exclude, list):
        return None
    if not all(isinstance(e, dict) for e in include + exclude):
        return None
    axes = {k: v for k, v in matrix.items() if k not in ("include", "exclude")}
    if not all(isinstance(v, list) for v in axes.values()):
        return None
    if nested_or_non_text_key(matrix, axes, include + exclude):
        return None
    if keys_are_ambiguous(matrix, include + exclude) or values_are_ambiguous(axes, include + exclude):
        return None
    # An empty exclude entry, or one naming a key that is not an axis, has no reading this
    # checker can trust (it would otherwise drop every combination): fail closed.
    if any(not e or any(k not in axes for k in e) for e in exclude):
        return None
    originals = [dict(zip(axes, vals)) for vals in itertools.product(*axes.values())] if axes else []
    # Include and exclude match with `identical`, never Python `==` (`1 == True`): one
    # comparison everywhere, so a match never rests on `values_are_ambiguous` alone.
    originals = [c for c in originals
                 if not any(all(k in c and identical(c[k], v) for k, v in e.items()) for e in exclude)]
    # `include`: an entry extends every ORIGINAL combination none of whose original values it
    # would overwrite (values an earlier entry added may be overwritten); an entry that
    # extends none is a new combination, which later entries never extend.
    added: list[dict] = []
    for entry in include:
        hit = False
        for c in originals:
            if all(identical(c[k], v) for k, v in entry.items() if k in axes):
                c.update({k: v for k, v in entry.items() if k not in axes})
                hit = True
        if not hit:
            added.append(dict(entry))
    return originals + added


def expressions(template: str) -> list[tuple[int, int, str | None]]:
    """Each `${{ ... }}` in a name as (start, end, body). The scan for the closing `}}` skips
    single-quoted strings (`''` is an escaped quote), as GitHub's does. It fails closed where
    a reading is not certain: an expression holding a quote runs to the LAST `}}` in the name,
    and an unterminated one runs to the end; both have body None (render as ANY)."""
    found: list[tuple[int, int, str | None]] = []
    pos = 0
    while (start := template.find("${{", pos)) != -1:
        i, quoted, end = start + 3, False, -1
        while i < len(template):
            if template[i] == "'":
                if quoted and template.startswith("''", i):
                    i += 2
                    continue
                quoted = not quoted
            elif not quoted and template.startswith("}}", i):
                end = i + 2
                break
            i += 1
        if end == -1:
            found.append((start, len(template), None))
            break
        body: str | None = template[start + 3:end - 2]
        if "'" in body:
            end, body = max(end, template.rfind("}}") + 2), None
        found.append((start, end, body))
        pos = end
    return found


def combo_value(combo: dict, key: str) -> object:
    """`matrix.<key>` from a combination. Contexts ignore letter case, as GitHub's do. A key
    the combination does not hold is ANY: what GitHub renders for it is not certain."""
    hits = [v for k, v in combo.items() if str(k).casefold() == key.casefold()]
    return scalar_text(hits[0]) if len(hits) == 1 else ANY


def name_parts(template: str, combo: dict | None) -> list:
    """Render a job name: `${{ matrix.<key> }}` from the combination, anything else ANY."""
    parts: list = []
    pos = 0
    for start, end, body in expressions(template):
        parts.append(template[pos:start])
        ref = MATRIX_REF.match(body) if body is not None else None
        if ref and combo is not None:
            parts.append(combo_value(combo, ref.group(1)))
        else:
            parts.append(ANY)
        pos = end
    parts.append(template[pos:])
    return parts


def only_matrix_refs(template: str) -> bool:
    """True when every expression in the name is a plain `matrix.<key>` reference."""
    return all(body is not None and MATRIX_REF.match(body) for _, _, body in expressions(template))


def empty_render(template: str) -> list:
    """The name with every expression rendered as empty text."""
    parts, pos = [], 0
    for start, end, _body in expressions(template):
        parts.append(template[pos:start])
        pos = end
    return ["".join(parts) + template[pos:]]


def skipped_runs(template: str, job: dict, combos: list[dict] | None, runs: list[CheckRun],
                 where: str) -> list[CheckRun]:
    """(#1008) The check run a matrix job or a reusable call reports when GitHub skips it.
    The job-level `if` is evaluated before the matrix is applied, so a skipped job reports one
    check run, named before any matrix expansion: a name with no expression is reported bare
    (no values suffix, no ` / <called job>`). A matrix job named only by `matrix.<key>`
    references reports the template un-rendered (check run 142048991785 on #978:
    `viewer verdict budget (${{ matrix.os }})`, skipped); the same name rendered with empty
    values is not ruled out, so it counts too. Any other expression is ANY. A reading equal
    to one the job already reports is not counted twice. A plain job's skipped name is its
    name, which `job_check_runs` already counts."""
    strategy = job.get("strategy")
    has_matrix = combos is None or (isinstance(strategy, dict) and "matrix" in strategy)
    if not has_matrix and "uses" not in job:
        return []
    if "${{" not in template:
        candidates = [[template]]
    elif has_matrix and only_matrix_refs(template):
        candidates = [[template], empty_render(template)]
    else:
        candidates = [name_parts(template, None)]
    own = [canonical(r.parts) for r in runs]
    return [CheckRun(f"{where}, if skipped", c) for c in candidates if canonical(c) not in own]


def canonical(parts: list) -> list:
    """Parts with adjacent text joined, adjacent ANYs merged and empty text dropped: two
    readings with the same canonical parts match exactly the same names."""
    out: list = []
    for p in parts:
        if p is ANY:
            if not out or out[-1] is not ANY:
                out.append(ANY)
        elif p:
            if out and out[-1] is not ANY:
                out[-1] += p
            else:
                out.append(p)
    return out


def job_check_runs(jid: object, job: dict, where: str) -> list[CheckRun]:
    """Every check run the job reports. A matrix job whose name has no expression gets its
    combination's values appended as ` (v1, v2)`, as GitHub names it. A reusable-workflow
    call reports `<name> / <called job>`. A missing, null or blank `name` falls back to the
    job id, the reading that keeps the most names in view. A matrix job whose name holds an
    expression other than `matrix.<key>` may or may not get the suffix (not certain), so its
    name also matches any trailing text. A matrix job or reusable call also reports its
    skipped name (`skipped_runs`). A job whose own keys, name or job id (when it names the
    job) hold an `Unsure` scalar, or whose name is not text, could report any name (#1008)."""
    name = job.get("name")
    if any(isinstance(k, Unsure) for k in job):
        return [CheckRun(where, [ANY])]
    if name is None or (isinstance(name, str) and not name.strip()):
        if not isinstance(jid, str):
            return [CheckRun(where, [ANY])]
        template = jid
    elif isinstance(name, str):
        template = name
    else:
        return [CheckRun(where, [ANY])]
    combos = matrix_combos(job)
    templated = "${{" in template
    if combos is None:  # an unresolvable matrix: every value is unknown
        parts = name_parts(template, None)
        runs = [CheckRun(where, parts if templated else parts + [" (", ANY, ")"])]
    else:
        runs = []
        for combo in combos:
            parts = name_parts(template, combo)
            if combo and not templated:
                values = [scalar_text(v) for v in combo.values()]
                if any(v is ANY or not v.strip() for v in values):
                    # Round-2 D3, round-3 E2: how GitHub renders a value that is not a
                    # non-empty scalar (an empty or null value, a mapping, a list) in the
                    # suffix (kept as one segment, dropped, walked into, or the whole suffix
                    # dropped) is not certain, so the suffix could be any text.
                    runs.append(CheckRun(where, parts + [ANY]))
                    continue
                suffix: list = [" ("]
                for i, v in enumerate(values):
                    suffix += ([", "] if i else []) + [v]
                parts = parts + suffix + [")"]
            elif combo and not only_matrix_refs(template):
                parts = parts + [ANY]
            runs.append(CheckRun(where, parts))
    if "uses" in job:
        for run in runs:
            run.parts = run.parts + [" / ", ANY]
    return runs + skipped_runs(template, job, combos, runs, where)


def load_required(root: str) -> list[str]:
    path = os.path.join(root, REQUIRED_CHECKS_FILE)
    try:
        with open(path, encoding="utf-8") as fh:
            cfg = json.load(fh)
    except (OSError, ValueError) as exc:
        raise ValueError(f"{REQUIRED_CHECKS_FILE}: cannot read the required-check list: {exc}") from exc
    names = cfg.get("required") if isinstance(cfg, dict) else None
    if not isinstance(names, list) or not names or not all(isinstance(n, str) and n.strip() for n in names):
        raise ValueError(f"{REQUIRED_CHECKS_FILE}: `required` is not a non-empty list of names")
    return names + [n for n in EXTRA_REQUIRED if n not in names]


def check_required_unique(required: list[str], runs: list[CheckRun], res: Result) -> None:
    for name in required:
        concrete = [r for r in runs if r.concrete and r.matches(name)]
        fuzzy = [r for r in runs if not r.concrete and r.matches(name)]
        if len(concrete) == 1 and not fuzzy:
            continue
        found = ", ".join(f"{r.where} ({r.text()!r})" for r in concrete + fuzzy) or "none"
        res.add(
            "required-check-unique",
            f"`{name}`",
            f"reported by {len(concrete)} check runs, could be by {len(fuzzy)} more; must be exactly one: {found}",
        )


def check_uses(ref: object, where: str, res: Result, job_level: bool = False) -> None:
    res.uses += 1
    if not isinstance(ref, str):
        res.add("unpinned-action", where, f"`uses: {ref}` is not a string")
        return
    if ref.startswith("./"):
        res.local_uses.append((ref, where, job_level))
        return
    if ref.startswith("docker://"):
        if not DOCKER_PIN.match(ref):
            res.add("unpinned-action", where, f"`{ref}` is not pinned to an image digest")
        return
    if not SHA_PIN.match(ref):
        res.add("unpinned-action", where, f"`{ref}` is not pinned to a full commit SHA")


def mapping_pairs(node: yaml.MappingNode, seen: set[int] | None = None):
    """Every (key_node, value_node) pair of a composed mapping, following `<<` merges."""
    if seen is None:
        seen = set()
    if id(node) in seen:
        return
    seen.add(id(node))
    for k, v in node.value:
        yield k, v
        if isinstance(k, yaml.ScalarNode) and k.value == "<<":
            if isinstance(v, yaml.MappingNode):
                yield from mapping_pairs(v, seen)
            elif isinstance(v, yaml.SequenceNode):
                for item in v.value:
                    if isinstance(item, yaml.MappingNode):
                        yield from mapping_pairs(item, seen)


def uses_nodes(root: yaml.Node | None, rel: str, workflow: bool):
    """Every `(key_node, val_node, where)` for a job-level or step-level `uses` entry in
    the composed YAML tree, regardless of key quoting, escapes, explicit `?`, flow syntax,
    or duplicate keys."""
    if not isinstance(root, yaml.MappingNode):
        return
    if workflow:
        for tk, tv in mapping_pairs(root):
            if not (isinstance(tk, yaml.ScalarNode) and tk.value == "jobs" and isinstance(tv, yaml.MappingNode)):
                continue
            for jid_node, job_node in mapping_pairs(tv):
                if not isinstance(job_node, yaml.MappingNode):
                    continue
                jid = jid_node.value if isinstance(jid_node, yaml.ScalarNode) else "<key>"
                jwhere = f"{rel} job {jid}"
                for jk, jv in mapping_pairs(job_node):
                    if not isinstance(jk, yaml.ScalarNode):
                        continue
                    if jk.value == "uses":
                        yield jk, jv, jwhere
                    elif jk.value == "steps" and isinstance(jv, yaml.SequenceNode):
                        for i, step_node in enumerate(jv.value, 1):
                            if not isinstance(step_node, yaml.MappingNode):
                                continue
                            for sk, sv in mapping_pairs(step_node):
                                if isinstance(sk, yaml.ScalarNode) and sk.value == "uses":
                                    yield sk, sv, f"{jwhere} step {i}"
    else:
        for tk, tv in mapping_pairs(root):
            if not (isinstance(tk, yaml.ScalarNode) and tk.value == "runs" and isinstance(tv, yaml.MappingNode)):
                continue
            for rk, rv in mapping_pairs(tv):
                if isinstance(rk, yaml.ScalarNode) and rk.value == "steps" and isinstance(rv, yaml.SequenceNode):
                    for i, step_node in enumerate(rv.value, 1):
                        if not isinstance(step_node, yaml.MappingNode):
                            continue
                        for sk, sv in mapping_pairs(step_node):
                            if isinstance(sk, yaml.ScalarNode) and sk.value == "uses":
                                yield sk, sv, f"{rel} step {i}"


def is_valid_pin_comment(ref: str, comment: str) -> bool:
    if VERSION_COMMENT.fullmatch(comment):
        return True
    slug = ref.split("@", 1)[0].lower()
    special = UNTAGGED_ACTION_COMMENTS.get(slug)
    return special is not None and special.fullmatch(comment) is not None


def check_pin_comments(text: str, rel: str, res: Result, workflow: bool = True) -> None:
    """(#1335 B2) Every SHA-pinned `uses` (in any YAML spelling) must sit on one line with a
    trailing `# vX.Y.Z` version comment (or an explicitly listed untagged-action comment)."""
    root = compose(text, rel)
    for k_node, v_node, where in uses_nodes(root, rel, workflow):
        if not isinstance(v_node, yaml.ScalarNode):
            continue
        ref = v_node.value
        if not SHA_PIN.match(ref):
            continue
        line_no = v_node.start_mark.line + 1
        at = f"{rel}:{line_no}"
        single_line = (
            v_node.style not in ("|", ">")
            and k_node.start_mark.line == k_node.end_mark.line == v_node.start_mark.line == v_node.end_mark.line
            and v_node.start_mark.index > k_node.end_mark.index
        )
        if not single_line:
            res.add("pin-comment", at, f"`{ref}` ({where}) must be a single-line `uses: <ref> # <version>` pin")
            continue
        tail = re.split(r"[\r\n]", text[v_node.end_mark.index:], maxsplit=1)[0]
        m = PIN_TAIL_COMMENT.fullmatch(tail)
        if not m:
            res.add("pin-comment", at, f"`{ref}` ({where}) has no trailing `# <version>` comment")
            continue
        comment = m.group(1).strip(" \t")
        if not comment or not is_valid_pin_comment(ref, comment):
            res.add("pin-comment", at, f"`{ref}` ({where}) comment `# {comment}` is not a version (`# vX.Y.Z`)")


def check_steps(steps: object, where: str, res: Result) -> None:
    for i, step in enumerate(steps or [], 1):
        if isinstance(step, dict) and "uses" in step:
            check_uses(step["uses"], f"{where} step {i}", res)


# Secrets, persisted credentials and script interpolation (no-prose audit P2-7). The
# step-level rules read a YAML 1.2-sure parse, so a YAML 1.1-only spelling or an explicit
# tag is never trusted.
SAFE_RUN_CONTEXTS = {"runner", "matrix"}
EXPR_LITERALS = {"true", "false", "null", "nan", "infinity"}
EXPR_IDENT = re.compile(r"[A-Za-z_][A-Za-z0-9_-]*")
MISSING = object()
# Plain or explicit `on:` is the one top-level key both readings may disagree on: PyYAML reads
# it as True, GitHub as the text `on`, and the checker reads it as GitHub does (`triggers`).
TOP_LEVEL_ON = "on"


def is_checkout(uses: str) -> bool:
    """(#1285 F3) A `uses:` names `actions/checkout` when its first two path segments (the
    text before `@`, split on `/` and `\\`, empty segments dropped) are `actions` and
    `checkout` in any letter case: `actions/checkout/.@<sha>`, `actions\\checkout@<sha>` and
    `actions//checkout@<sha>` all are."""
    path = uses.strip().split("@", 1)[0]
    segments = [s.strip() for s in re.split(r"[/\\]", path) if s.strip()]
    return [s.lower() for s in segments[:2]] == ["actions", "checkout"]


def expression_bodies(text: str) -> list[str | None]:
    """The body of each `${{ ... }}` in `text`. The scan for the closing `}}` skips
    single-quoted strings (`''` is an escaped quote), as GitHub's does. An unterminated
    expression gives None: the script cannot read it, and every caller fails closed on it."""
    out: list[str | None] = []
    pos = 0
    while (start := text.find("${{", pos)) != -1:
        i, quoted, end = start + 3, False, -1
        while i < len(text):
            if text[i] == "'":
                if quoted and text.startswith("''", i):
                    i += 2
                    continue
                quoted = not quoted
            elif not quoted and text.startswith("}}", i):
                end = i
                break
            i += 1
        if end == -1:
            out.append(None)
            break
        out.append(text[start + 3:end])
        pos = end + 2
    return out


def context_roots(body: str) -> set[str] | None:
    """The contexts an expression body reads, lower-cased (GitHub's context names ignore
    letter case): each identifier that starts a property path and is neither a function
    name nor a literal. String literals are skipped. None when a string is unterminated."""
    kept: list[str] = []
    i = 0
    while i < len(body):
        if body[i] != "'":
            kept.append(body[i])
            i += 1
            continue
        j = i + 1
        while True:
            k = body.find("'", j)
            if k == -1:
                return None
            if body.startswith("''", k):
                j = k + 2
                continue
            break
        kept.append(" ")
        i = k + 1
    text = "".join(kept)
    roots: set[str] = set()
    for m in EXPR_IDENT.finditer(text):
        prev = text[m.start() - 1] if m.start() else ""
        if prev and (prev == "." or prev.isalnum() or prev in "_-"):
            continue  # a property name, or the tail of a number such as 1e3
        if text[m.end():].lstrip().startswith("("):
            continue  # a function: its arguments are read on their own
        word = m.group(0).lower()
        if word not in EXPR_LITERALS:
            roots.add(word)
    return roots


def composed_scalars(node: yaml.Node | None, where: str, seen: set[int]):
    """(#1285 F2/F5) Every scalar of a COMPOSED document, keys included, as (where, text,
    is_key). Composition comes before construction, so nothing is lost to it: two keys YAML
    1.1 reads as one (`yes` and `on`, `no` and `off`), a duplicate key, and a `<<` merge that
    drops an entry whose key already exists are all still here. A scalar's text is its value
    after escapes are decoded; a tag does not change it. An alias is the anchored node
    itself: a collection is walked once (an anchor may hold its own alias), a scalar every
    time it appears, so an aliased `secrets` key is still a key."""
    if isinstance(node, yaml.ScalarNode):
        yield where, node.value, False
        return
    if node is None or id(node) in seen:
        return
    seen.add(id(node))
    if isinstance(node, yaml.MappingNode):
        for key, value in node.value:
            if isinstance(key, yaml.ScalarNode):
                yield where, key.value, True
                sub = f"{where}.{key.value}" if where else key.value
            else:  # a complex key (`? [a, b]`): its scalars are read as values
                sub = f"{where}.<key>"
                yield from composed_scalars(key, sub, seen)
            yield from composed_scalars(value, sub, seen)
    elif isinstance(node, yaml.SequenceNode):
        for i, item in enumerate(node.value):
            yield from composed_scalars(item, f"{where}[{i}]", seen)


def compose(text: str, rel: str) -> yaml.Node | None:
    try:
        return yaml.compose(text, Loader=yaml.SafeLoader)
    except yaml.YAMLError as exc:
        raise ValueError(f"{rel}: does not parse: {exc}") from exc


def check_no_secrets(text: str, rel: str, res: Result) -> None:
    """no-secrets over the composed nodes of `text` (never the constructed document, which
    a key collision or a merge key can drop an entry from)."""
    for where, value, is_key in composed_scalars(compose(text, rel), "", set()):
        at = f"{rel} {where}" if where else rel
        if is_key and value == "secrets":
            res.add("no-secrets", at, "a `secrets:` key passes or declares repository secrets")
        if "${{" not in value:
            continue
        for body in expression_bodies(value):
            roots = None if body is None else context_roots(body)
            if roots is None:
                res.add("no-secrets", at, "an expression the script cannot read (unterminated)")
            elif "secrets" in roots:
                res.add("no-secrets", at, "an expression reads the `secrets` context")


def text_of(value: object) -> object:
    return value.text if isinstance(value, Unsure) else value


def unsure_entries(node: object, where: str, seen: set[int]):
    """Every `Unsure` key and value in a YAML 1.2-sure parse, as (where, value, is_key)."""
    if isinstance(node, Unsure):
        yield where, node, False
        return
    if not isinstance(node, (dict, list)) or id(node) in seen:
        return
    seen.add(id(node))
    items = node.items() if isinstance(node, dict) else ((f"[{i}]", v) for i, v in enumerate(node))
    for k, v in items:
        if isinstance(node, dict) and isinstance(k, Unsure):
            yield where, k, True
        sub = (f"{where}.{k}" if where else str(k)) if isinstance(node, dict) else f"{where}{k}"
        yield from unsure_entries(v, sub, seen)


def check_sure_reading(sure: object, rel: str, res: Result, workflow: bool) -> None:
    """(#1285 F2/F4/F5) The step rules read the document by key, so a key or mapping whose
    reading is not certain could hide a `run:`, `shell:`, `steps:`, `defaults:` or `with:`
    from them. Every `Unsure` in the 1.2-sure parse fails: a plain scalar YAML 1.1 and 1.2
    read differently (`yes`, `off`, `1.0`, `010`), any explicit tag (`!!str run:`,
    `defaults: !!map`, `runs: !!map`), a duplicate key (`yes` and `on` collide in YAML 1.1),
    and a `<<` merge key. The one exception is a workflow's top-level `on` key."""
    for where, value, is_key in unsure_entries(sure, "", set()):
        if workflow and is_key and where == "" and value.text == TOP_LEVEL_ON:
            continue
        what = "key" if is_key else "value"
        at = f"{rel} {where}" if where else rel
        msg = (f"{what} `{value.text}` is tagged, a duplicate or merge key, or read differently by YAML 1.1 "
               "and 1.2: the file cannot be read for certain")
        res.add("persist-credentials", at, msg)
        res.add("run-interpolation", at, msg)


def check_step_security(steps: object, where: str, res: Result) -> None:
    """persist-credentials and run-interpolation over one job's (or action's) steps."""
    if steps is None:
        return
    if not isinstance(steps, list):
        res.add("persist-credentials", where, "`steps` is not a list: no step can be checked")
        res.add("run-interpolation", where, "`steps` is not a list: no step can be checked")
        return
    for i, step in enumerate(steps, 1):
        at = f"{where} step {i}"
        if not isinstance(step, dict):
            res.add("persist-credentials", at, "step is not a mapping")
            res.add("run-interpolation", at, "step is not a mapping")
            continue
        if any(isinstance(k, Unsure) for k in step):
            res.add("persist-credentials", at, "step has a duplicate or unsure key: it cannot be read")
        uses = text_of(step.get("uses"))
        if isinstance(uses, str) and is_checkout(uses):
            with_ = step.get("with")
            if not isinstance(with_, dict):
                res.add("persist-credentials", at, "`actions/checkout` without a `with:` mapping; set `persist-credentials: false`")
            elif any(isinstance(k, Unsure) for k in with_):
                res.add("persist-credentials", at, "`with:` has a duplicate or unsure key: it cannot be read")
            else:
                value = with_.get("persist-credentials", MISSING)
                if not (value is False or value == "false"):
                    shown = "missing" if value is MISSING else f"`{text_of(value)}`"
                    res.add("persist-credentials", at, f"`persist-credentials` is {shown}; it must be `false`")
        for key in ("run", "shell"):
            if key in step:
                check_script(step[key], key, at, res)


def check_script(value: object, key: str, at: str, res: Result) -> None:
    """run-interpolation over one `run:` or `shell:` value. GitHub runs a `shell:` template
    (`bash -c "...{0}"`) with the script path in `{0}`, so the template is script text too."""
    script = text_of(value)
    if not isinstance(script, str):
        res.add("run-interpolation", at, f"`{key}:` is not a string")
        return
    for body in expression_bodies(script):
        roots = None if body is None else context_roots(body)
        if roots is None:
            res.add("run-interpolation", at, f"`{key}:` holds an expression the script cannot read")
        elif roots - SAFE_RUN_CONTEXTS:
            res.add(
                "run-interpolation", at,
                f"`{key}:` interpolates {sorted(roots - SAFE_RUN_CONTEXTS)}; pass event data through `env:`",
            )


def check_default_shell(owner: object, where: str, res: Result) -> None:
    """run-interpolation over a workflow's or job's `defaults: run: shell:`."""
    defaults = owner.get("defaults") if isinstance(owner, dict) else None
    run = defaults.get("run") if isinstance(defaults, dict) else None
    if isinstance(run, dict) and "shell" in run:
        check_script(run["shell"], "shell", f"{where} defaults", res)


def sure_load(text: str, rel: str) -> object:
    try:
        return yaml.load(text, Loader=Yaml12SureLoader)  # noqa: S506 (a SafeLoader subclass)
    except yaml.YAMLError as exc:
        raise ValueError(f"{rel}: does not parse: {exc}") from exc


def check_workflow_security(text: str, rel: str, res: Result) -> None:
    check_no_secrets(text, rel, res)
    sure = sure_load(text, rel)
    check_sure_reading(sure, rel, res, workflow=True)
    check_default_shell(sure, rel, res)
    jobs = sure.get("jobs") if isinstance(sure, dict) else None
    if jobs is None:
        return
    if not isinstance(jobs, dict):
        res.add("persist-credentials", rel, "`jobs` is not a mapping: no step can be checked")
        res.add("run-interpolation", rel, "`jobs` is not a mapping: no step can be checked")
        return
    for jid, job in jobs.items():
        if isinstance(job, dict):
            check_default_shell(job, f"{rel} job {jid}", res)
            check_step_security(job.get("steps"), f"{rel} job {jid}", res)


def load(path: str, rel: str) -> tuple[dict, str]:
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        raise ValueError(f"{rel}: does not parse: {exc}") from exc
    if not isinstance(doc, dict):
        raise ValueError(f"{rel}: not a mapping")
    return doc, text


def check_workflow(path: str, rel: str, res: Result, runs: list[CheckRun]) -> None:
    doc, text = load(path, rel)
    sure = sure_load(text, rel)
    if not isinstance(sure, dict):
        raise ValueError(f"{rel}: not a mapping")
    res.workflows += 1
    on = triggers(doc)
    if "pull_request_target" in on:
        res.add("pull-request-target", rel, "triggered by `pull_request_target`; use `pull_request`")
    top_granted = check_top_permissions(sure, rel, res)
    jobs = doc.get("jobs") or {}
    sure_jobs = sure.get("jobs") if isinstance(sure.get("jobs"), dict) else {}
    if not isinstance(jobs, dict):
        res.add("runner", rel, "`jobs` is not a mapping")
        res.add("job-permissions", rel, "`jobs` is not a mapping")
        jobs = {}
    elif any(isinstance(k, Unsure) for k in sure_jobs):
        res.add("runner", rel, "`jobs` has a duplicate or unsure key; job runners cannot be read")
        res.add("job-permissions", rel, "`jobs` has a duplicate or unsure key; job permissions cannot be read")
    if "workflow_run" in on:
        holders = [rel] if has_write(doc.get("permissions")) or "permissions" not in doc else []
        holders += [
            f"{rel} job {jid}" for jid, job in jobs.items()
            if isinstance(job, dict) and has_write(job.get("permissions"))
        ]
        for where in holders:
            res.add("workflow-run-write", where, "`workflow_run` workflow may hold a write token")
    for jid, job in jobs.items():
        where = f"{rel} job {jid}"
        res.jobs += 1
        if not isinstance(job, dict):
            res.add("runner", where, "job is not a mapping")
            continue
        sure_job = sure_jobs.get(jid)
        if not isinstance(sure_job, dict):
            res.add("runner", where, "job cannot be read for certain")
            res.add("job-permissions", where, "job cannot be read for certain")
        else:
            check_job_permissions(sure_job, top_granted, where, res)
            check_runner(sure_job, where, res)
        if "uses" in job:
            check_uses(job["uses"], where, res, job_level=True)
        check_steps(job.get("steps"), where, res)
    check_pin_comments(text, rel, res, workflow=True)
    check_workflow_security(text, rel, res)
    runs += workflow_check_runs(text, rel)


def workflow_check_runs(text: str, rel: str) -> list[CheckRun]:
    """(#1008) Every check run the workflow's jobs report, read from a YAML 1.2-sure parse
    (`Yaml12SureLoader`), so no YAML 1.1 reading of a job id, name or matrix is trusted."""
    # Round-2 N2: PyYAML (YAML 1.1) ends a line at U+0085, U+2028 and U+2029; YAML 1.2 does
    # not. Text holding one could hide a `name:` line from one reading only: any name.
    if any(c in text for c in YAML11_ONLY_BREAKS):
        return [CheckRun(f"{rel} (a YAML 1.1-only line break)", [ANY])]
    try:
        doc = yaml.load(text, Loader=Yaml12SureLoader)  # noqa: S506 (a SafeLoader subclass)
    except yaml.YAMLError as exc:
        raise ValueError(f"{rel}: does not parse: {exc}") from exc
    if not isinstance(doc, dict):
        raise ValueError(f"{rel}: not a mapping")
    # An unsure top-level key other than `on` (a YAML 1.1 merge key `<<`, say) could carry
    # jobs this parse does not see: any name could then be reported.
    if any(isinstance(k, Unsure) and k.text != "on" for k in doc):
        return [CheckRun(rel, [ANY])]
    jobs = doc.get("jobs")
    if jobs is not None and not isinstance(jobs, dict):  # a tagged mapping, say
        return [CheckRun(f"{rel} jobs", [ANY])]
    runs: list[CheckRun] = []
    for jid, job in (jobs or {}).items():
        where = f"{rel} job {jid}"
        # An unsure key under `jobs:` (a merge key `<<` whatever its value, a duplicate job
        # id) or a job that is not a plain mapping could report any name (round-2 N4, N5).
        if isinstance(jid, Unsure) or not isinstance(job, dict):
            runs.append(CheckRun(where, [ANY]))
            continue
        runs += job_check_runs(jid, job, where)
    return runs


def check_action(path: str, rel: str, res: Result) -> None:
    doc, text = load(path, rel)
    res.actions += 1
    runs = doc.get("runs") or {}
    if isinstance(runs, dict):
        check_steps(runs.get("steps"), rel, res)
        image = runs.get("image")
        if isinstance(image, str) and image.startswith("docker://"):
            check_uses(image, rel, res)
    check_pin_comments(text, rel, res, workflow=False)
    check_no_secrets(text, rel, res)
    sure = sure_load(text, rel)
    check_sure_reading(sure, rel, res, workflow=False)
    sure_runs = sure.get("runs") if isinstance(sure, dict) else None
    if isinstance(sure_runs, dict):
        check_step_security(sure_runs.get("steps"), rel, res)


# Directories `discover` does not walk for actions: git's own data and installed packages.
# A local `uses:` naming a directory under one fails (`check_local_uses`), never passes.
SKIPPED_DIRS = {".git", "node_modules"}


def discover(root: str) -> tuple[list[str], list[str]]:
    """Every workflow file, and (#1285 F1) every `action.yml`/`action.yaml` anywhere in the
    repo outside SKIPPED_DIRS: GitHub runs a local action from any directory (`uses: ./`
    names the repo root), not only from `.github/actions/`."""
    wf_dir = os.path.join(root, ".github", "workflows")
    workflows = sorted(
        os.path.join(wf_dir, f) for f in (os.listdir(wf_dir) if os.path.isdir(wf_dir) else [])
        if f.lower().endswith((".yml", ".yaml"))  # `extra.YML` too: refuse, never skip
    )
    actions: list[str] = []
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in SKIPPED_DIRS)
        actions += [os.path.join(dirpath, f) for f in files if f in ("action.yml", "action.yaml")]
    return workflows, sorted(actions)


def check_local_uses(root: str, workflows: list[str], actions: list[str], res: Result) -> None:
    """(#1285 F1) Each local `uses: ./...` must name a directory holding an action the
    checker read (a job's call: a workflow file it read). One outside the repo, under a
    skipped directory, or with no action file cannot be checked, so it fails."""
    real_root = os.path.realpath(root)
    read_actions = {os.path.realpath(os.path.dirname(p)) for p in actions}
    read_workflows = {os.path.realpath(p) for p in workflows}
    for ref, where, job_level in res.local_uses:
        target = os.path.realpath(os.path.join(root, ref))
        inside = target == real_root or target.startswith(real_root + os.sep)
        if inside and target in (read_workflows if job_level else read_actions):
            continue
        kind = "a workflow file" if job_level else "a directory holding an action.yml or action.yaml"
        msg = f"`{ref}` does not name {kind} this check read: its steps cannot be checked"
        res.add("persist-credentials", where, msg)
        res.add("run-interpolation", where, msg)


def run(root: str) -> tuple[int, Result, str]:
    res = Result()
    workflows, actions = discover(root)
    if not workflows:
        return 2, res, f"no workflow files under {os.path.join(root, '.github', 'workflows')}"
    runs: list[CheckRun] = []
    try:
        required = load_required(root)
        for path in workflows:
            check_workflow(path, os.path.relpath(path, root), res, runs)
        for path in actions:
            check_action(path, os.path.relpath(path, root), res)
        check_local_uses(root, workflows, actions, res)
        check_required_unique(required, runs, res)
    except (ValueError, OSError) as exc:
        return 2, res, str(exc)
    return (1 if res.violations else 0), res, ""


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--root", default=REPO_ROOT, help="repository root (default: this repo)")
    args = ap.parse_args(argv)
    code, res, error = run(args.root)
    if code == 2:
        print(f"CI HYGIENE ERROR: {error}", file=sys.stderr)
        return 2
    for v in res.violations:
        print(v, file=sys.stderr)
    if res.violations:
        print(f"CI HYGIENE FAILED: {len(res.violations)} violations")
        return 1
    print(
        f"CI HYGIENE OK: {res.workflows} workflow files, {res.actions} local actions, "
        f"{res.jobs} jobs, {res.uses} uses references checked"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
