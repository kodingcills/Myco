# Myco: standing rules for every agent session

These rules bind every Claude Code session in this repo: builders, verifiers, finishers, auditors and the coordinator. A task brief adds only task-specific rules. If a brief and this file disagree, follow the stricter rule and say so in your report.

Read AGENTS.md too; it is imported here:

@AGENTS.md

## 1. No AI attribution, anywhere

- No co-author trailer naming Claude or Anthropic in any commit message, PR title, PR body, issue or comment.
- No "Generated with/by …" footer line and no claude.ai session link in any commit, PR, issue or comment.
- Claude is never a git author or committer.
- Your tooling may add such a footer or trailer by default. Remove it every time.
- **Before every push,** run `git log --format=%B origin/main..HEAD` and confirm none of this text is present.
  - If a commit you have not pushed yet carries it, reword that commit before pushing.
  - If a pushed commit carries it, stop and report. Never rewrite pushed history.
- **After posting any GitHub text,** read it back (for example `gh pr view <n> --json body --jq .body | tail -3`) and fix it with `--body-file` if a footer appeared.
- The required `attribution guard` CI check enforces this on commit messages, the PR title and the PR body. Do not change it.

## 2. Git identity and history

- Before your first commit:
  - `git config user.name kodingcills`
  - `git config user.email kodingcills@users.noreply.github.com`
- main's history was rewritten on 2026-11-27 (#697) and now starts at 206a4150.
  - After `git fetch --unshallow origin || git fetch origin`, confirm `git merge-base --is-ancestor 206a4150 origin/main`.
  - Never merge an origin/main that does not descend from 206a4150.
  - If your branch already holds pre-rewrite history, stop and report.
- Never force-push, never rebase a pushed branch, and never rewrite main's history.
- Stage explicit paths. No `git add -A` and no `git add .`.

## 3. Sync

- Before resuming work on an existing branch, and before any push of a PR you will mark ready: fetch origin and merge origin/main. Merge, never rebase.
- Before taking over an existing branch, confirm its head is the SHA your brief names. If it has moved, someone else is active: stop and report.
- Open a draft PR with your first push. After that, commit locally and push in a few larger pushes, at the latest when you are ready for review, not after every fix. Every push queues scarce macOS CI ahead of PRs that are ready to merge.

## 4. Writing files and GitHub text

- Write file contents with the file-edit tool, never with a shell heredoc, `echo` or `cat`.
- Write every issue, PR and comment body to a file first, then post it with `gh … --body-file <file>`.
- No inline interpreter scripts (`python -c`, heredoc scripts).

## 5. Secrets and blocked commands

- Follow the Secrets section of AGENTS.md.
  - Never read, print or handle a secret value, key, token file, credentials file or environment dump.
  - Load keys at the point of use (`src/baseline/secret-file.ts`). Pass a file path through the environment or argv, never a key.
- Never quote a literal secret-file path in a brief, comment, PR or commit. State the general rule instead.
- **If any command or tool is blocked or refused:**
  - stop that step and report the block verbatim;
  - never rephrase, rename, encode, split or retry the command to get past it;
  - never search, comment on or file anything about the local safety tooling.

## 6. Integrity rules that no change may weaken

- Harness faults are never agent outcomes.
- Gate and grader independence: enforced by `test/gate/` and `test/benchmark/independence.test.ts`.
- Agent-facing replies are codes only, and fail closed.
- R1 evidence rules change only by a lead ruling.
- Simulated, MOCK, smoke and plumbing rows are never evidence.
- Required check names stay unchanged. No assertion is weakened and no test is skipped.
- **Pre-registrations:** once any run data exists, a change is a new `-v2` file, never an in-place edit.

## 7. Live runs, spend and the VM

- **Myco-authored task sets never get live model trials.** That covers fc-v1, ms-long-v1, capability packs I-V and demo rows.
- **Live trial tokens go only to the public OSWorld and WindowsAgentArena subsets (#675).**
  - An own-authored task may run live only where no public benchmark covers the capability.
  - It also needs a keep verdict from the independent value audit (#671).
- No paid API, VM, container or live model runs unless your brief explicitly assigns them.
- VM work runs only under the VM lock, one job at a time.
- Tests use fakes: no network, no live model, no paid API.

## 8. Issues and follow-ups

- Linear is full, so follow-ups are regular GitHub issues on kodingcills/Myco.
  - No overflow-style labels.
  - Tier and track labels only where they are useful.
  - Never relabel existing issues.
  - Never post "TO FILE" comments.
- Builders list follow-ups in their Ready post. The coordinator files them unless the brief says otherwise.
- Every new issue's first line is `Purpose: …`. It names the M2 item it serves (an R1 to R8 row, the corrections A/B row, a track, or an integrity item in `docs/product/m2-plan-draft.md`) and what breaks or stays unproven without it. Do not file an issue you cannot tie to an M2 need (see §11).

## 9. Review and merge flow

- **Tier 1 and Tier 2 PRs** merge only after an independent verifier PASS at the exact head, with all 6 required checks green:
  - check (macos-latest)
  - check (ubuntu-latest)
  - myco-agent tests (ubuntu-latest)
  - runtime guest agent tests (ubuntu-latest)
  - secret scan (gitleaks)
  - attribution guard
- **Tier 0 docs PRs** merge on all 6 green.
- The coordinator merges, always as an explicit squash with a clean subject and body. Builders and verifiers never merge, approve or push to main.
- Before posting "## Ready for round N @ <sha8>", run `pnpm exec tsx scripts/strip-attribution-footer.ts --pr <n>` to strip tooling-added attribution footers from the PR body and comments (`--dry-run` to preview); run it once more right after the Ready comment.
- After posting "## Ready for round N @ <sha8>" or "## Round N changes @ <sha8>", freeze: push nothing more until a verdict.
- A verifier is fresh and independent. It runs the revert check, re-runs the builder's mutants, adds its own, and posts exactly one "Verifier round N @ <sha8>: PASS|FAIL" comment.
- A verifier FAILs any changed file or hunk that goes beyond the brief's `Purpose:` line (see §11). This does not apply to the purpose's own tests, docs the purpose must correct, or sync merges of main.

## 10. For whoever writes briefs

- The first line of every brief is a short task title, such as `#856 Track I builder` or `#827 round-2 verifier`. The session is named from that line.
- The second line is `Purpose: …`, naming the M2 need the task serves (see §11).
- After that, a brief says "Follow CLAUDE.md" and adds only task-specific rules.

## 11. Every piece of work has an M2 purpose

Tiffany, 2026-11-30: every Myco PR, issue, test, doc and agent session must have an explicit, clear purpose tied to the M2 goal (`docs/product/m2-plan-draft.md`). No work for its own sake.

- **Builders:** stay inside the brief's `Purpose:` line. Unrelated cleanup, extra features, drive-by refactors and docs the purpose does not need stay out of the PR. List them as follow-ups instead.
- **New tests:** each new test pins behaviour that an M2 row, track or integrity result depends on.
- **New issues:** each one opens with a `Purpose:` line (§8).
- **Work with no M2 tie:** it is closed, folded into the item it duplicates, or marked deferred. No builder starts on it.
