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
