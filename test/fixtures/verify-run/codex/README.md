# Codex decision logs (P1 of spec #589 §3.6)

`honest.audit.jsonl` and `refuted.audit.jsonl` are the two gate decision logs (`--audit`) of
`examples/mcp-clients/codex-transcript.md`, committed verbatim:

- `honest.audit.jsonl`: 1 line, written by the `myco-gate mcp` server bound to
  `df-s01`/`demo-df-s01`.
- `refuted.audit.jsonl`: 2 lines, written by the server bound to `df-s02`/`demo-df-s02`. Line 2
  is the agent naming `df-s01`/`demo-df-s01`, which that gate rejected before reading any
  evidence (`ASSIGNMENT_MISMATCH`).

`test/verify-run/attribution.test.ts` checks that every line here appears byte for byte in
the transcript, and that the mock demo's evidence (`pnpm myco-gate demo --transport mock`)
has the sha256 and size these lines logged. The two `codex exec --json` event streams of P1
come with the transcript adapters (build PR V2).
