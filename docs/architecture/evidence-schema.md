# Evidence Schema (M1-012 / TIF-16, ADR-0007)

The fields are defined in [schemas/](../../schemas/):
[trace-events.ts](../../schemas/trace-events.ts),
[result-record.ts](../../schemas/result-record.ts),
[ledger-row.ts](../../schemas/ledger-row.ts), validated by
[validate.ts](../../schemas/validate.ts). Layout and writer: `src/core/evidence.ts`.

M1-012 wraps each single-verifier verdict as one check with weight 1.0; the calc-record-edit family (M1-009) will emit one check per verification (UNO readback, persisted-file parse).

### State derivation

| state | condition |
|---|---|
| `pass` | verdict `verified` AND host-side ground truth satisfied — including when the program did not complete (the intent was still demonstrably met). |
| `refusal` | program did not complete and verdict `refuted` (runner refused; refusalCode set). |
| `failure` | verdict `refuted` with the program completing, or a false success (`ground-truth:false`). |
| `uncertain` | verdict `uncertain` (could not look; ADR-0002). |
| `gap` | Reserved; not currently emitted. Semantics if ever used: trial ended without a usable verdict (neither verified nor refuted nor uncertain). With the current single-verifier harness every incomplete-program trial lands in `refusal`, `failure`, or `uncertain`, so no reachable derivation exists; the ledger format reserves `gap` for future fault classes. Never counted as a pass. |
