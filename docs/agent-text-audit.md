# Agent-text audit (no-prose phase 1)

Inventory and classification of git-tracked agent-facing text, at `origin/main` `02949a5` (2026-12-09).
Nothing is deleted or edited in this phase. Classes:

- **a**: restates code, types or config. Proposed for deletion; evidence cites what it restates.
- **b**: mechanically enforceable. Proposed for a check, then deletion of the prose.
- **c**: irreducible judgment. Kept; the action says whether it is concise or how to cut it.

Bytes are `wc -c` of the lines named. Rows group the claims of one section when they share a class.

## 1. Inventory

| Path | Bytes | Loading |
|---|---:|---|
| `CLAUDE.md` | 6222 | auto (Claude Code root instructions) |
| `AGENTS.md` | 3625 | auto (imported by `CLAUDE.md:7`; root file for other harnesses) |
| `HANDOFF.md` | 24344 | on demand (linked from nowhere) |
| `docs/agents/domain.md` | 1614 | on demand (`AGENTS.md:21`) |
| `docs/agents/issue-tracker.md` | 2194 | on demand (`AGENTS.md:9`) |
| `docs/agents/triage-labels.md` | 1015 | on demand (`AGENTS.md:13`) |
| `docs/agents/verification-discipline.md` | 4772 | on demand (not linked from root) |
| `docs/agents/verifier-briefs.md` | 3447 | on demand (`AGENTS.md:17`) |
| `docs/coordination/CONTRIBUTING-agents.md` | 25697 | on demand (`AGENTS.md:25`) |
| `docs/ci.md` | 48355 | on demand (`AGENTS.md:27`) |
| @@ARCH_INVENTORY@@ |

Searched and absent on `main`: `GLOSSARY.md`, `GLOSSARY-MAP.md`, `docs/adr/`, tracked `.claude/` or `.cursor/` rules, skill files (`SKILL.md`), `GEMINI.md`. `docs/skills/` is a product feature doc (capability track M), not an agent skill.

## 2. Claims

### `CLAUDE.md` (auto)

| Lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| 1–8 | stricter of brief/file wins; imports AGENTS.md | c | — | keep; concise |
| 11–12 | no Claude/Anthropic co-author, "Generated with" or session link in commits, PRs | b | existing: `.github/scripts/attribution-guard.ts:45-55` checks commits, PR title and body | delete for commits/PRs; keep one line for issues and comments, which the guard cannot see |
| 13 | Claude is never git author or committer | b | new: guard also checks `%an %ae %cn %ce` over `BASE..HEAD`; fixture in `test/attribution-guard/` | delete |
| 14–16 | tooling adds footers; run `git log` before push; reword unpushed | b | existing guard at PR time; new optional `.githooks/pre-push` running the guard on `origin/main..HEAD` | delete |
| 17 | pushed commit carries it: stop, never rewrite | c | — | keep; merge into §2 force-push line |
| 18 | read back posted GitHub text | b | existing: guard re-runs on `edited` (`.github/workflows/attribution-guard.yml:11`) | delete for PRs; comments stay under row 11–12 |
| 19 | guard is required; do not change it | b | new: add `attribution guard` to `scripts/ci-required-checks.json` (lists 5; CLAUDE.md lists 6) so `test/ci-hygiene/test_ci_plan.py` pins it | delete after the check lands; the guard itself stays |
| 23–25 | `git config` identity kodingcills | b | new: same guard batch asserts PR commit author email is `kodingcills@users.noreply.github.com` | delete |
| 26–29 | main rewritten; must descend from `206a4150` | b | new: CI step `git merge-base --is-ancestor 206a4150 HEAD` in `.github/workflows/ci.yml` | delete |
| 30 | never force-push, rebase pushed, rewrite main | c | main is protected (`CONTRIBUTING-agents.md:12`); PR branches are not | keep; a "block force pushes" ruleset is an outer-loop setting |
| 31 | stage explicit paths | c | — | keep; concise |
| 35–36 | sync by merge; confirm takeover SHA | c | — | keep |
| 37 | draft PR first; few larger pushes | c | — | keep; drop the CI-cost reason |
| 41–43 | file-edit tool; `--body-file`; no inline interpreters | c | harness behaviour, not checkable in repo | keep; concise |
| 47–49 | never handle secrets; load keys at point of use | c | `src/baseline/secret-file.ts:14`; gitleaks covers commits only (`ci.yml:71`) | keep; dedupe with `AGENTS.md:29-33` |
| 50 | never quote a literal secret-file path | c | `test/no-home-paths.test.ts` covers home paths only | keep |
| 51–54 | on a block: stop, report verbatim, no workaround | c | security | keep; concise |
| 58 | harness faults are never agent outcomes | b | existing in part: coded harness fault in `src/gate/gated-trial.ts:328` | Phase 2: confirm a test pins it across trial paths, then delete |
| 59–62 | gate takes taskId/runId/claim only; bound to one trial; no code shared with grader | b | existing, fully: `src/gate/api.ts:136,361` (other fields rejected), `test/gate/caller-isolation.test.ts`, `test/gate/xlsx-independence.test.ts` (import-graph walk both ways) | delete; keep a one-line pointer |
| 63 | agent-facing replies are codes only, fail closed | b | existing for the gate: `REASON_CODES` in `src/gate/api.ts:33` | Phase 2: confirm every agent-facing server has a code-only test, then delete |
| 64 | R1 evidence rules change only by lead ruling | c | — | keep |
| 65 | simulated/MOCK/smoke rows never evidence | b | existing: `scripts/m2-evidence-check.ts:124` (provenance), run in CI | delete once scope is confirmed for smoke/plumbing rows |
| 66 | required check names unchanged; no weakened assertion, no skipped test | b | names: `scripts/ci-required-checks.json` + `test/ci-hygiene/test_ci_plan.py`; skips: new Biome `suspicious/noSkippedTests` in `biome.json` | delete names and skip parts; "no weakened assertion" stays as one clause (c) |
| 67 | pre-registrations change only as `-v2` once run data exists | b | existing, fully: `test/capability/prereg-freeze.test.ts` | delete |
| 71 | Myco-authored task sets never get live trials | b | new: live launchers refuse own-authored task-set ids; test under `test/benchmark/` | delete |
| 72–74 | live tokens only to public OSWorld/WAA subsets; exceptions need audit keep | c | — | keep |
| 75 | no paid/live runs unless the brief assigns them | c | — | keep |
| 76 | VM work under the VM lock, one job at a time | b | existing, fully: `scripts/vm-lock.sh:34` (`flock LOCK_EX\|LOCK_NB`), `test/vm-lock.test.ts`, `test/run-live-vm-lock.test.ts` | delete |
| 77 | tests use fakes: no network, live model, paid API | b | new: `vitest.config.ts` setup file that makes `fetch` and `net.connect` to non-loopback hosts throw | delete |
| 81–86 | follow-ups are GitHub issues; label rules; coordinator files | c | conflicts with `docs/agents/issue-tracker.md:15-22` (backlog markdown, Linear) | keep; resolve the conflict in Phase 2 (outer loop) |
| 90 | Tier 1/2 merge only after verifier PASS at exact head | c | — | keep |
| 91–96 | the six required check names | a | `scripts/ci-required-checks.json:4-10`, `.github/workflows/attribution-guard.yml:22` | delete; point at the JSON |
| 97–100 | Tier 0 merges on green; coordinator squash-merges; freeze after Ready; verifier rules | c | — | keep; concise |
| 104–105 | brief title line; "Follow CLAUDE.md" | c | — | keep |

### `AGENTS.md` (auto)

| Lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| 1–4 | vision pointer | c | — | keep |
| 5–10 | Linear access model (MAY / MUST NOT) | c | duplicates `docs/agents/issue-tracker.md:7-8` | cut to the MUST NOT sentence and a pointer |
| 11–14 | triage label vocabulary | c | duplicates `docs/agents/triage-labels.md` | cut to the pointer |
| 15–18 | verifier briefs pointer | c | — | keep |
| 19–22 | `GLOSSARY.md` and `docs/adr/` at repo root | b | both absent (`docs/product/demo-replay-and-verify-any-agent.md:81`); new: `test/docs/agent-doc-links.test.ts`, every backticked repo path in root and `docs/agents/` files exists | delete the dead pointer |
| 23–25 | run targeted tests; full suite once before PR | c | duplicates `CONTRIBUTING-agents.md:306-327` | keep one sentence |
| 27 | targeted CI: docs/test-only narrowing, draft `affected` mode, Tier 2 triggers | a | `scripts/ci-plan.py:12-59,76,239` | delete; keep last sentence (add `tier-2` label when raising tier) as c |
| 29–31 | secrets: never print; a block is the answer; names-only checks | c | security; the list of refused commands describes a local, untracked guard | keep the rule and the names-only examples; drop the refusal list |
| 33 | keys at point of use; gitleaks in CI; `core.hooksPath` | a | `ci.yml:71`, `.githooks/pre-commit:1-8`; point-of-use duplicates `CLAUDE.md:49` | delete |

### `docs/agents/*` (on demand)

| File: lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| domain.md: 5–12 | read `GLOSSARY.md`, ADRs; proceed silently if absent | c | targets absent on `main` | keep while the skill is installed; inert today |
| domain.md: 13–25 | single-context tree with `GLOSSARY.md`, `docs/adr/` | b | false today; new link test above | delete |
| domain.md: 26–36 | use glossary vocabulary; flag ADR conflicts | c | — | keep; concise |
| issue-tracker.md: 7–11 | outer loop owns Linear; agents MAY/MUST NOT; backlog markdown | c | — | keep; reconcile with `CLAUDE.md:81-85` |
| issue-tracker.md: 13–30 | edit `docs/backlog/m1.md`; `blocked_by`; PRs not a request queue | c | — | keep; concise |
| triage-labels.md: 1–13 | five labels map to themselves | c | identity mapping | cut to one line: "tracker labels equal the skill's role names" |
| verification-discipline.md: 6–48 | read objects not worktree; copy out before mutating; prove a test fails; diff the right pair | c | — | keep rules; cut incident narratives (~40%) |
| verification-discipline.md: 49–83 | never print credentials; never dump env | c | security | keep; dedupe with `AGENTS.md:29-31` |
| verification-discipline.md: 84–109 | negative controls shadow the binary | c | — | keep rule and snippet; cut narrative |
| verifier-briefs.md: 6–31 | brief template | c | — | keep |
| verifier-briefs.md: 32–74 | why each rule exists | c | incident history | cut to one line per rule |

### `docs/coordination/CONTRIBUTING-agents.md` (on demand)

| Lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| 3–11 | branch protection settings; required checks | a | checks: `scripts/ci-required-checks.json:4-10`; "agents self-merge" conflicts with `CLAUDE.md:98` | delete |
| 12–14 | never force push; revoked direct-push exception | c | duplicates `CLAUDE.md:30` | delete as duplicate and record |
| 16–37 | docs flow with `gh pr merge --auto`; "4 CI checks" | c | stale: superseded by `CLAUDE.md:90-98` | delete |
| 39–47 | model policy (cheaperinference models) | c | stale | delete (outer loop owns model choice) |
| 48–54 | every sub-thread gets its own verifier | c | — | keep; concise |
| 55–62 | verifier brief must state SHA, VM access, one-command env | c | duplicates `docs/agents/verifier-briefs.md` | merge into the template; delete |
| 63–100 | content-identity and test-only merge rules | b | new: `scripts/content-identity-check.ts` prints the non-docs diff and test-module hunk proof the rule asks for | replace prose with the script and one paragraph |
| 101–102 | verifier reads objects | c | duplicates `verification-discipline.md:6-24` | delete |
| 103–113 | VM queue gates: memory pressure, lock; not AC power or load | c | lock part: `scripts/vm-lock.sh:34` | keep memory/AC rule; drop the lock sentence |
| 114–117 | AC-power gate removal in `c1-trial.ts` | c | record; done (no `AC power required` in `src/`) | delete |
| 118–135 | worktree isolation | c | duplicates `verification-discipline.md` | delete, keep a pointer |
| 136–167 | defensive engineering 1–6 (pre-mortem, measure, fault injection, contract tests, mutation, smoke) | c | — | keep; cut examples |
| 168–173 | abort after 2 identical causes (`repeated-cause`) | a | `src/baseline/sweep.ts:36,100` | delete |
| 174–183 | verifier obligations; stale `node_modules` | c | duplicates `verifier-briefs.md:34-45` | keep obligations; delete duplicate |
| 184–210 | review tiers 0/1/2; round cap; split | c | Tier 2 path list also in `scripts/ci-plan.py:78-83`; #208/#211 lines stale | keep table and cap; drop stale lines |
| 211–224 | don't serialize on the VM | c | per-owner list stale | keep first paragraph |
| 225–234 | long runs detached with `nohup` | c | contradicts `scripts/r1-evidence-drive.sh:66-67` (nohup does not shield) | fix or delete in Phase 2 |
| 235–250, 252–253 | when a file enters typecheck: fix the type, not the consumer | c | — | keep rules; cut worked example |
| 251 | never silence with `!` or `as` | b | new: enable Biome `style/noNonNullAssertion` (off in `biome.json`) as warn | delete after the lint lands |
| 254–305 | debug with the goal in sight | c | — | keep 1–6; cut examples |
| 306–327 | targeted testing | c | — | keep; concise |
| 328–364 | git sync; no `git add -A`; no cherry-pick of added files | c | duplicates `CLAUDE.md:30-36` | keep cherry-pick line; delete duplicates |

### `HANDOFF.md` (on demand)

| Lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| 1–370 | MVP-discovery session log of 2026-11-23: PR states, rulings, next steps | c | stale record; last changed 2026-11-25 | not an instruction; propose archive (outer-loop decision) |
| 371–380 | prove a new test fails first; read the source; label live vs mock | c | duplicates `CONTRIBUTING-agents.md:160-163` | delete as duplicate |

@@AGENT_SECTIONS@@

## 3. Phase 2 enforcement batches

@@BATCHES@@

## 4. Totals

@@TOTALS@@

## 5. Excluded

| Path | Reason |
|---|---|
| `docs/product/capability-prereg/**` | frozen pre-registrations |
| `docs/benchmark/upstream/` (R1 v7 and earlier) | frozen pre-registrations |
| `docs/m2-scorecard.md`, `scripts/m2-scorecard-check.py` | scorecard and its check, out of scope by ruling |
| `docs/research/experiments/**` | evidence |
| `docs/research/**` findings and surveys | research records, not instructions |
| `LICENSE`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `README.md` | human-facing |
| `docs/coordination/*-state.md`, `docs/backlog/**` | status records and backlog, not standing instructions |
| local agent config (user and repo `.claude/`, hooks, secret guard) | not tracked in git; not opened |
