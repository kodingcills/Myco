# M2 backlog (gated on measured R1)

Purpose: these are approved additions, gated on measured R1, recorded here rather than in the scorecard, because the scorecard holds measured rows only.

- [#1219](https://github.com/kodingcills/Myco/issues/1219): verified episode dataset v0
- [#1220](https://github.com/kodingcills/Myco/issues/1220): one-command eval runner (Fleet API v0) and a measured sustained-throughput job
- [#1221](https://github.com/kodingcills/Myco/issues/1221): oracle-authoring kit (tracks C, R, T; requires R5 measured)
- [#1222](https://github.com/kodingcills/Myco/issues/1222): verified best-of-N (requires Track L measured)
- [#1223](https://github.com/kodingcills/Myco/issues/1223): canvas operator queue (depends on [#1111](https://github.com/kodingcills/Myco/issues/1111); UI, needs the lead's taste review)
- [#1224](https://github.com/kodingcills/Myco/issues/1224): the planner half of Track V (gated on v-v1 measured)
- [#1225](https://github.com/kodingcills/Myco/issues/1225): shared spawn and process-group test helper (CI hygiene, allowed before R1)
- [#1226](https://github.com/kodingcills/Myco/issues/1226): power ruling for tracks K and M at n=40

Also gated on measured R1: [#669](https://github.com/kodingcills/Myco/issues/669) (verify-before-done plugin) and [#1192](https://github.com/kodingcills/Myco/issues/1192) (gate reader widening).

`docs/m2-scorecard.md` is the status of record, and nothing here is a scorecard row.

## R1 grading rule for repeated attempts

Outer-loop ruling 2026-12-09 05:43Z (N8, option a): when one (task, arm) has several RECORD lines in the measured-R1 results root, grade the last attempt that wasn't a usage-limit pause, and exclude limit-hit attempts. This is a grading rule, not a pre-registration change: no v8, and the frozen v7 file is untouched. [#1235](https://github.com/kodingcills/Myco/issues/1235) is the supervisor that can produce repeated attempts; context is in [#1236](https://github.com/kodingcills/Myco/issues/1236).

Implemented in `src/benchmark/upstream/r1-attempts.ts` (`gradeMeasuredR1Root`), per the 2026-12-09 12:4xZ ruling on #1236: each RECORD line's cause comes from the supervisor ledger (`supervise/ledger.tsv`, joined by run id; anything that does not parse or join refuses the root); `USAGE_LIMIT`, `POSSIBLE_USAGE_LIMIT` and `TRANSIENT_RATE_LIMIT` attempts are excluded; "last" is RECORD.md append order, with any disagreement with run-id suffix order listed in the grading notes; a pair whose every attempt is limit-hit is reported ungraded, never graded from a limit-hit attempt.

The live measured-R1 root is driven by `plan/orch.sh`, not the supervisor, so it has no ledger. Per the 2026-12-09 14:2xZ ruling on #1242, the ledger comes from `scripts/r1-offline-ledger.ts`. It runs the supervisor classifier (`scripts/r1-supervise-classify.ts`) once on each RECORD.md line's run directory, in append order, and maps the result the way the supervisor does: `CLEAN` becomes `RECORDED`; the limit, auth, billing and `UNREADABLE` causes pass through unchanged; a crash or any unexpected output becomes `CLASSIFIER_FAILED`. It then writes `ledger_add`'s five-field lines. It refuses a root that looks live (a running `orch.sh`, supervisor, watchdog or driver on it; `plan/PAUSE`; a watchdog log without END; a live VM-lock holder naming one of its runs). It also refuses a root that already has `supervise/ledger.tsv`. Run it once, after R1 has finished and `orch.sh` has exited, from a Myco checkout with dependencies installed:

```sh
node_modules/.bin/tsx scripts/r1-offline-ledger.ts ~/MycoRuns/r1-measured-v7-20261209
```

It prints the count per cause and the ledger path. Exit 0 means the ledger was written. Exit 1 means it was written but at least one line is `CLASSIFIER_FAILED` (that pair is ungraded; inspect it). Exit 3 means the root looks live, and nothing was written. To grade while R1 is still running, add `--copy-to <new dir>`: the tool copies RECORD.md and the recorded run directories and writes the ledger in the copy, and the live root is only read.

For runs driven by `scripts/r1-supervise.sh`, per-trial limit reruns are capped at `MYCO_R1_SUPERVISE_MAX_RERUNS` (default 3) counted from `supervise/ledger.tsv`; exceeding the cap stops with exit 7 (`STOPPED_RERUN_CAP`). To resume after `STOPPED_RERUN_CAP` without deleting `supervise/ledger.tsv` entries needed for grading, restart with `--clear-rerun-cap` (which persists a per-pair ledger baseline in `supervise/rerun-cap-baselines.tsv` and grants a fresh `MYCO_R1_SUPERVISE_MAX_RERUNS` budget) or raise `MYCO_R1_SUPERVISE_MAX_RERUNS`.
