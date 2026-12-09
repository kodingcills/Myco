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
| `docs/architecture/replayable-proof.md` | 50180 | on demand (read by `test/proof/doc.test.ts`) |
| `docs/architecture/verdict-integrity.md` | 21385 | on demand |
| `docs/architecture/runtime.md` | 15302 | on demand (existence pinned by `test/ci-hygiene/test_ci_plan.py:561-567`) |
| `docs/architecture/m1.md` | 14421 | on demand (read by `test/baseline/task-text.test.ts`, `task-parity.test.ts`) |
| `docs/architecture/evidence-schema.md` | 9678 | on demand |
| `docs/architecture/windows-utm-backend.md` | 8630 | on demand |
| `docs/architecture/m2-fault-classes.md` | 11020 | on demand (existence pinned by `test_ci_plan.py`) |
| `docs/architecture/recovery-fault-classes.md` | 11132 | on demand |
| `docs/handoff/protocol.md` | 10558 | on demand |
| `docs/handoff/security.md` | 6265 | on demand |
| `docs/handoff/measurement.md` | 10365 | on demand |
| `docs/skills/learning-from-verified-outcomes.md` | 14252 | on demand |
| **Total** | **304473** | auto-loaded: 9847 |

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

### `docs/architecture/replayable-proof.md` (on demand)

Cutting any section here means changing `test/proof/doc.test.ts`, which pins about 30 phrases and tables, in the same commit.

| Lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| 1–15 | status; bundle writes only closed-schema fields | c | — | keep principle; cut #533/#548 history |
| 17–60 | bundle wraps the episode record; record kinds, hash chain | a | `src/proof/bundle.ts:6-30`, `src/proof/episode-ref.ts:39` | delete |
| 62–67 | CLI usage | b | existing, fully: `test/proof/doc.test.ts` vs `src/proof/cli.ts:104` | delete |
| 69–136 | `--out` containment; raced writes and inputs | a | `src/proof/safe-out.ts:1-70` | delete |
| 138–143 | runbook: look for `.*.<pid>.tmp` | c | — | keep |
| 145–147 | `PROOF_OUT` code table | b | existing, fully: doc.test vs `safe-out.ts` | delete |
| 149–254 | exit codes; export-pilot reads; source table; verdict record; #737 binding | a | `src/proof/cli.ts:13-33`, `src/proof/from-pilot.ts:1-83` | delete |
| 237–249 | limit: move under another trial key not detected | c | — | keep, cut to 3 sentences |
| 256–268, 281–294 | export-pilot and verifier code tables | b | existing for code sets (doc.test); cause columns repeat code | shrink causes to one line |
| 270–272 | simulated rows are never evidence | c | — | keep |
| 273–300 | `verify` recomputes hashes; exporter self-verifies | a | `bundle.ts:651,685,1001`, `report.ts:91` | delete |
| 301–312 | quoted tamper-evident claim | b | existing, fully: doc.test == `PROOF_CLAIM` | delete |
| 313–333 | threat model | c | — | keep; cut about half |
| 334–352 | allowlist type/field table | b | existing, partial: doc.test vs `src/proof/closed.ts:262`; new: assert enum lists equal `closed.ts:69,94`; stale (omits `closed.ts:81-83` policy codes) | generate or test, then delete |
| 354–388, 398–410 | identity guard folding; enum members | a | `src/proof/identity.ts:1-40,105-111`, `src/export-guard/fold.ts:6-16` | delete; keep the 2-line chord limit |
| 389–397, 411–417 | known limits: unconfigured names, no placeholder | c | — | keep |
| 418–452 | hashed form; HMAC seal and key file | a | `src/proof/hashed.ts:1-47`, `src/export-guard/seal.ts:1-76` | delete |
| 453–458 | schemas closed, no unpatterned string | b | existing, fully: `test/proof/allowlist.test.ts:219-230` | delete |
| 459–469, 473–484 | property test; backstop scan | a | `test/proof/path-fuzz.ts:1-8`, `src/proof/backstop.ts:1-18,251` | delete |
| 470–472, 485–492 | frames never inlined; backstop not the guarantee | c | — | keep |
| 493–496, 521–530 | TO FILE items; tracks N/O "in flight" | c | stale (`src/handoff/` exists) | move to backlog |
| 497–520 | report CSP; dependency imports | a | `src/proof/report.ts:9-117`, `src/proof/ledger.ts:26-57` | delete |
| 531–582 | proposed measurement bar Q1/Q2 | c | pre-registration judgment | move to capability spec |

### `docs/architecture/verdict-integrity.md` (on demand)

| Lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| 1–11 | R4 goal | c | stale: gate API "is TIF-265" (now wired) | keep goal |
| 12–25 | tool-surface table | a | `src/integrity/surface.ts:17-75`, `runtime/crates/myco-rt-mcp/src/main.rs:262-346`; drift tested by `test/integrity/surface.test.ts`; stale TIF-275 notes | delete |
| 26–70 | oracle inputs; P1–P7; pointers | c | snapshot "as of 81cd59d1" | cut to P1–P7 |
| 71–103 | tamper → `uncertain`; lifecycle; vault layout | a | `src/integrity/vault.ts:8-24,209-401`, `src/integrity/gate.ts:5-16`; stale (no checkpoints dir) | delete |
| 104–123 | check-code table | b | new: `test/integrity/doc.test.ts`, doc codes == `IntegrityViolationCode` (`vault.ts:54`); stale (6 `checkpoint-*` codes missing) | test or delete |
| 124–132, 142, 144–152 | harness stop record; P7 no TCP listener; key handling | c | — | keep; concise |
| 133–141, 143, 153–173, 181–185, 196–229 | P1–P6 closed by; TS seam block; offline audit; sealed gate; launch audit | a | `vault.ts:9-21,123,602`, `src/integrity/ledger.ts:6-21`, `src/integrity/index.ts:4-42`, `src/gate/sealed.ts:6-36`, `src/integrity/launch.ts:10-126` | delete |
| 174–180 | any other run id is `uncertain` | b | existing, fully: `test/integrity/isolation.test.ts:473` | delete |
| 186–195, 230–239 | contract for the gate; what this does not do | c | stale stub note | cut to 2 lines |

### `docs/architecture/runtime.md`, `m1.md`, `evidence-schema.md`, `windows-utm-backend.md` (on demand)

`m1.md` must keep "and save the file" while `test/baseline/task-text.test.ts` reads it.

| File: lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| runtime: 1–39, 45–71, 75–79, 92–166, 179–200 | ADR-0011…0016 decisions, rationale, rejected options, limits | c | stale: ADR-0011 open questions settled by ADR-0014/0015 | keep; trim ~40% of "why a VM" and prior art |
| runtime: 40–43, 72–74, 81–91, 168–177, 202–208, 211–217 | desktop cap; ADR-0003 shapes; evidence schema; SSH/NDJSON; env opt-in; retry once | a | `myco-rt-backend-qemu/src/lib.rs:21,89`, `myco-rt-core/src/ops.rs:45-52`, `schemas/result-record.ts:157-203`, `myco-rt-agent/src/main.rs:51-76`, `processes.rs:104`, `observe.rs:244-270`; several stale | delete |
| runtime: 136–138 | pin exact `=` xa11y version | b | wrong today: `myco-rt-agent/Cargo.toml:15` is `"0.16.1"`; new: `test/ci-hygiene` asserts `=` | add check, delete |
| runtime: 209–210 | state publication is atomic (tmp then rename) | b | new: test in `dogfood/apps/myco-todo/` for `myco_todo.py:142-151` | add check, delete |
| runtime: 218–220 | XTEST only; `xdotool type --window` prohibited | b | new: grep test forbidding `--window`/`send_event` in `runtime/crates/myco-rt-agent/src` | add check, delete |
| m1: 1–49, 59–64, 70–77, 85–92, 104–107, 118–126, 139–140, 162–213 | slice, ADRs, rationale, definition of done | c | — | keep; cut superseded ADR-0009 body to a pointer |
| m1: 15–16 | `TaskIntent` shape; "…and save the file" | b | existing, partial: `test/baseline/task-text.test.ts`; stale shape (`src/core/verify.ts:7`) | fix shape, keep phrase |
| m1: 51–57, 66, 79–83, 94–102, 109–116, 128–137, 142–160 | three-valued verdict; pure verifiers; refs; action union; FaultInjector; recovery ladder; evidence; summary | a | `src/core/verify.ts:13-30`, `src/core/adapter.ts:13-66`, `src/core/program.ts:18-29`, `src/core/recovery.ts:1-93`, `src/core/evidence.ts:213-282`, `src/core/eval.ts:17-75`; FaultInjector and summary stale | delete |
| m1: 67–68 | closed predicate language, no `eval()` | b | new: lint test forbidding `eval(`/`new Function` in `src/core`, `src/verify`, `src/gate` | add check, delete |
| evidence-schema: 1–94, 97–142 | schema files, layout, record and event tables, ledger, validator | a | `schemas/result-record.ts`, `schemas/trace-events.ts:46-152`, `schemas/ledger-row.ts:8-31`, `schemas/validate.ts:1-10`; enforced by `test/evidence.test.ts`, `test/claim-isolation.test.ts`; RunRecord table stale | delete file; keep a pointer to `schemas/` |
| evidence-schema: 95 | calc "will emit" one check per verdict | c | stale | delete |
| windows-utm: 20–35, 59–62, 73–80 | `Backend` trait; agent port and NDJSON; `uia_tree` limits | a | `myco-rt-core/src/ops.rs:153-169`, `agent/myco_agent/server.py:70`, `protocol.py:43-56`, `ops.py:23-27` | delete |
| windows-utm: 1–16, 37–58, 63–72, 81–148 | design of an unbuilt backend | c | four stale claims (launch path, script paths, timeout env name) | keep or archive; fix stale lines |

### `docs/architecture/m2-fault-classes.md`, `recovery-fault-classes.md` (on demand)

| File: lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| m2: 1–13, 18–22, 26–27, 83–92, 113–118, 153–161, 168–179 | status; question per class; measured not defended; limits | c | — | keep; cut TIF-270 history to one line |
| m2: 14–17, 23–25, 29–82, 94–112, 120–152, 162–167 | class lists; pipeline; tamper routes; injection variants; record and CLI | a | `src/faults/security/classes.ts:20-235`, `harness.ts:1-252`, `record.ts:1-25`, `scripts/m2-fault-suite.ts:4-47`; tested by `test/fault-classes/*.test.ts` | delete |
| recovery: 1–11, 54–56, 90–94, 122–125, 145–164 | scope; harness faults never outcomes; #957 gap; plumbing not evidence; VM jobs | c | — | keep; move job list to backlog |
| recovery: 12–53, 58–89, 95–119, 126–144 | classes; harness vs injected faults; scoring; hook table | a | `src/faults/recovery/classes.ts:1-205`, `hooks.ts:1-50`, `harness.ts:80-185`, `record.ts:1-90` | delete |
| recovery: 120–121 | fake app: all fire, 0 false completions | b | existing, fully: `test/fault-classes/recovery-suite.test.ts:43-106` | delete |

### `docs/ci.md` (on demand; `AGENTS.md:27` restates part of it)

Four tests read this file (`test/ci-hygiene/test_ci_plan.py:265,855`, `test/ci-check-timeout.test.ts:118`, `test/ci-required-green.test.ts:94`); repoint each at code before cutting.

| Lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| 1–5, 15–34, 42–139, 191–215, 219–252, 260–292, 323–327, 336–345, 398–441, 458–493, 652–667 | job table, Linux/M2 jobs, planner modes, safety and smoke sets, Tier 2 forcing, affected mode, macOS shards, concurrency, timeouts, local commands | a | `.github/workflows/ci.yml:3-1076`, `scripts/ci-plan.py:8-750`, `scripts/ci-hygiene-check.py:36-70`, `macos-post-merge.yml:14-59`, `vitest.config.ts:2-17`; job table and tooling list stale | delete; keep a short index |
| 7–13 | no `pull_request_target`; no job reads a secret | b | existing: `ci-hygiene-check.py` `pull-request-target`; new: rule refusing `secrets.` in workflows | add rule, delete |
| 35–41, 140–183, 297–312, 359–374, 498–569 | Chromium first; required checks never hang; plan pinned; affected never merges; post-merge pins; timeouts; install-time code | b | existing, fully: `test/ci-hygiene/test_ci_plan.py:1626-3100`, `test/ci-check-timeout.test.ts` | delete |
| 375–383, 387–388, 396–397 | least privilege; SHA-pinned actions; hosted runners only | b | existing, fully: `ci-hygiene-check.py` rules | delete |
| 384–386, 393–395 | `persist-credentials: false`; event data via `env:` | b | new hygiene rules (doc's claim at 377 that the script enforces these is wrong today) | add rules, delete |
| 668–672 | lint workflows with actionlint | b | new: pinned actionlint step in `ci hygiene` | add step, delete |
| 184–190, 216–218, 253–259, 313–322, 346–358, 389–392, 494–497, 570–651 | known gaps; "when unsure add tier-2"; merge-queue and post-merge rationale; pin-update recipe; cancellations runbook; maintainer tasks | c | — | keep; drop statistics |
| 293–296, 328–335, 442–457, 462–469 | replay counts; macOS numbers; timeout history | record | — | out of scope |

### `docs/handoff/*`, `docs/skills/*` (on demand)

| File: lines | Claim | Class | Evidence | Action |
|---|---|---|---|---|
| protocol: 1–23, 32–109, 130–172 | handoff never changes verdict; parts; tools; statuses; policy; operator server; record | a | `src/handoff/protocol.ts:1-170`, `broker.ts:7-661`, `agent-server.ts:25-71`, `policy.ts:1-98`, `operator-server.ts:13-140`, `events.ts:1-45` | delete |
| protocol: 24–31, 115–129 | gated launch refused; timeouts never approve | b | existing, fully: `test/handoff/boundary.test.ts:145`, `broker.test.ts:197-296` | delete |
| protocol: 110–114 | live watch view "lands with #513" | c | stale | delete |
| security: 1–17, 30–32, 46–52 | threat table; VM boundary; deployment | c | — | keep |
| security: 18–29, 33–62, 69–93 | capability split; loopback; token; headers; code-only results; same verdict; never R1; fail closed; notifier | b | existing, fully: `test/handoff/boundary.test.ts`, `e2e.test.ts`, `evidence.test.ts`, `broker.test.ts`, `notifier.test.ts` | delete |
| security: 63–68 | broker never references gate, vault, grader | b | new: import-boundary test for `src/handoff/` like `test/skills/isolation.test.ts` | add check, delete |
| measurement: 59–144 | bar CLI, counting, byte-diff, N8 | a | `src/handoff/bar.ts:1-748`, `scripts/handoff-bar.ts:7-71` | delete |
| skills: 7–76, 118–187 | parts; admission; retrieval; store; warm/cold arm | a | `src/skills/record.ts:26-28`, `admission.ts:89-190`, `retrieve.ts:20-97`, `store.ts:17-173`, `arm.ts:1-440` | delete |
| skills: 77–114 | no gate/grader imports; separate server; content rules | b | existing, fully: `test/skills/isolation.test.ts`, `mcp-server.test.ts:225`, `record-markers.test.ts` | delete |
| skills: 115–117 | a false positive costs one skill | c | — | keep |
| measurement: 1–58, 145–151; skills: 1–6, 188–232 | superseded proposals; status; out-of-PR lists | record | — | out of scope |

### Stale or conflicting text found

- `CLAUDE.md:81-85` says follow-ups go to GitHub issues because Linear is full, but `AGENTS.md:9` and `docs/agents/issue-tracker.md` say Linear and backlog markdown.
- `CONTRIBUTING-agents.md:9` says agents self-merge; `CLAUDE.md:98` says only the coordinator merges. `CONTRIBUTING-agents.md:36` says 4 checks; `CLAUDE.md:90` lists 6 and `scripts/ci-required-checks.json` has 5 (attribution guard is separate).
- `AGENTS.md:21` and `docs/agents/domain.md` point at `GLOSSARY.md` and `docs/adr/`, which do not exist.
- `CONTRIBUTING-agents.md:39-47` names a retired model policy; `:225-234` advises `nohup`, which `scripts/r1-evidence-drive.sh:66-67` says does not shield a run.
- Architecture docs: `verdict-integrity.md` misses 6 checkpoint codes; `runtime.md` claims an exact xa11y pin that `Cargo.toml` lacks; `windows-utm-backend.md` has four wrong paths or names; `docs/ci.md` job table and tooling list are behind `ci.yml` and `ci-plan.py`.

## 3. Phase 2 enforcement batches

Each batch is one Tier 1 PR. Order: tokens saved per unit of effort, counting auto-loaded bytes as paid in every session. "Claude verifier" marks a batch that touches `CLAUDE.md` or `AGENTS.md`.

| # | Batch | Claims | Check | Prose removed | Effort | Verifier |
|---|---|---|---|---|---|---|
| P2-1 | Root rules already enforced | `CLAUDE.md` 11–12 (commits and PRs), 18, 59–62, 67, 76 | existing: attribution guard, `test/gate/caller-isolation.test.ts`, `test/gate/xlsx-independence.test.ts`, `test/capability/prereg-freeze.test.ts`, `test/vm-lock.test.ts` | ~0.7 KB auto | delete only | Claude verifier |
| P2-2 | Docs whose checks already exist | existing-check (b) rows in `docs/ci.md`, `docs/handoff/*`, `docs/skills/*`, `replayable-proof.md`, `verdict-integrity.md` 174–180, `recovery-fault-classes.md` 120–121 | existing tests listed per row; repoint the 4 `docs/ci.md` readers and `test/proof/doc.test.ts` at code | ~24 KB on demand | delete plus 5 test edits | — |
| P2-3 | Attribution and identity guard | `CLAUDE.md` 13, 14–16, 19, 23–25 | extend `.github/scripts/attribution-guard.ts` to check author/committer name and email, with fixtures in `test/attribution-guard/`; add `attribution guard` to `scripts/ci-required-checks.json`; optional `.githooks/pre-push`. The guard stays. | ~0.6 KB auto | small | Claude verifier |
| P2-4 | Doc links and code tables | `AGENTS.md` 19–22; `domain.md` 13–25; `verdict-integrity.md` 104–123; `replayable-proof.md` 334–352 | new `test/docs/agent-doc-links.test.ts` (every backticked repo path in root and `docs/agents/` files exists); new `test/integrity/doc.test.ts` (code table == `IntegrityViolationCode`); allowlist enum test in `test/proof/doc.test.ts` | ~0.1 KB auto, ~6 KB on demand | small | Claude verifier |
| P2-5 | Root integrity and test hygiene | `CLAUDE.md` 26–29, 58, 63, 65, 66 (names, skips), 71, 77 | CI step `git merge-base --is-ancestor 206a4150 HEAD`; harness-fault and code-only reply tests; scope check on `scripts/m2-evidence-check.ts`; Biome `suspicious/noSkippedTests`; live launchers refuse own-authored task sets; `vitest.config.ts` no-network setup | ~0.8 KB auto | medium: several new tests | Claude verifier |
| P2-6 | Coordination script and code lints | `CONTRIBUTING-agents.md` 63–100, 251; `runtime.md` 209–210; `security.md` 63–68 | new `scripts/content-identity-check.ts`; Biome `style/noNonNullAssertion` as warn; atomic-publish test in `dogfood/apps/myco-todo/`; `src/handoff/` import-boundary test | ~3.6 KB on demand | medium | — |
| P2-7 | CI hygiene rules | `docs/ci.md` 7–13, 384–386, 393–395, 668–672; `runtime.md` 136–138, 218–220; `m1.md` 67–68 | new rules in `scripts/ci-hygiene-check.py` (no `secrets.`, `persist-credentials: false`, no event data in `run:`), tests in `test/ci-hygiene/`; actionlint step; xa11y `=` pin, no `--window`, no `eval(` grep tests | ~1.7 KB on demand | medium; `scripts/` is a Tier 2 path for CI, so it gets a full run | — |

The (a) rows need no check. They can be deleted file by file after Phase 2, minding the tests that read `docs/ci.md`, `replayable-proof.md` and `m1.md`.

## 4. Totals

Bytes per class. Architecture, CI, handoff and skills figures are section sums and approximate. "Record" means proposals or history inside an in-scope file; it is not classified.

| Scope | a | b | c | record | Total |
|---|---:|---:|---:|---:|---:|
| `CLAUDE.md` | 183 | 2084 | 3955 | 0 | 6222 |
| `AGENTS.md` | 1233 | 118 | 2274 | 0 | 3625 |
| `docs/agents/*` | 0 | 191 | 12851 | 0 | 13042 |
| `CONTRIBUTING-agents.md` | 1522 | 3127 | 21048 | 0 | 25697 |
| `HANDOFF.md` | 0 | 0 | 24344 | 0 | 24344 |
| `docs/architecture/*` | 73470 | 15140 | 53048 | 0 | ~141700 |
| `docs/ci.md` | ~24400 | ~14500 | ~7200 | ~2300 | 48355 |
| `docs/handoff/*`, `docs/skills/*` | ~22600 | ~8500 | ~2100 | ~8300 | 41440 |
| **All** | **~123400** | **~43700** | **~126800** | **~10600** | **304473** |

Auto-loaded root instructions (`CLAUDE.md` + `AGENTS.md`, 9847 bytes): removing every (a) and (b) claim saves **3618 bytes (37%)**, about 900 tokens per session. Deduplicating the (c) secrets and sync rules between the two files would save roughly 0.6 KB more; that is not counted here.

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
