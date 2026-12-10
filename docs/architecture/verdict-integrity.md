# Verdict integrity (TIF-266, M2-03, scorecard row R4)

Status: foundation landed with TIF-266. The gate API that calls it is TIF-265 (M2-02).
The "agent tampers with oracle inputs" fault class that runs it under live faults is
TIF-272 (M2-10).

R4 asks that the agent cannot write the oracle, the fixtures, the ground truth or the run
artifacts, and that a CI test proves the agent's tool surface has no path to them. This
document maps today's surface, names every path the map finds, and describes the
mechanism that closes them.

## 1. Today's surface (map, as of main `81cd59d1`)

### 1.1 Tools the agent side can call

See `src/integrity/surface.ts` (each tool with its reach; drift tested by `test/integrity/surface.test.ts`).

### 1.2 Oracle inputs, expected values, fixtures and artifacts

"Agent can" means: can the agent reach it through the M2 surface (the guest tools plus
the gate). "Worst case" means: with a host tool granted by mistake.

| Item | Where it lives today | Agent can read | Agent can write | Worst case |
|---|---|---|---|---|
| Expected value (calc-record-edit) | Recomputed host-side from the intent params (`groundTruth(params)`, `src/tasks/intent.ts`) | Only if the gate accepts params from the agent | Same: **through the gate's arguments** | read/write |
| Intent params / ground truth file | In memory in the harness (`src/integration/trial.ts`); no sealed copy | No | No (but see the row above) | read/write |
| Pristine fixture | Generated host-side from the seed (`generateFixture`) | No | No | read/write |
| Guest fixture copy | Windows: `C:\myco\runs\<nonce>\fixture.xlsx`; Linux: under the guest `read_root` | **Yes** | **Yes** | read/write |
| Persisted output (the saved document) | Guest file | **Yes** | **Yes** (that is the task) | read/write |
| Oracle read path for the persisted file | M1 Windows verifier check (c): guest `soffice --convert-to csv` into a guest nonce dir, read back with `read_file` | **Yes** | **Yes**: a guest-side converter and its outdir are agent-controllable | read/write |
| Live UNO readback (checks (a), (b)) | Guest LibreOffice process | Yes | Yes: it is the app the agent drives | read/write |
| Oracle source | `src/tasks/*.ts`, `src/verify/*.ts` in the repo | No | No | read/write |
| `result.json`, `trace.jsonl` (M1 harness) | Host `runs/<runId>/` (`writeRunEvidence`) | No | No | read/write |
| `result.json`, `trace.jsonl` (Linux runtime session) | Host `<workspace>/runs/<session_id>/`, `session_id` agent-chosen unless pinned | Paths returned by `evidence` | **Triggers rewrites** (`evidence`), into a dir whose name it can choose (`create`), including a harness run's dir | read/write |
| Ledger | Host `runs/<evalId>/ledger.jsonl` (`writeLedgerRows`), plain appends, no integrity check | No | No | read/write, undetectable |
| Screenshots | Guest path from `observe` | Yes | Yes | read/write |

### 1.3 Paths the map finds

- **P1. The guest is agent-controlled in full.** The guest fixture copy, the persisted
  output, the screenshot files and any guest-side oracle read (the M1 soffice convert)
  are all agent-writable.
- **P2. The expected value can come in through the gate's arguments** if the gate accepts
  an intent from the caller.
- **P3. `create` and `evidence` give the agent a host write at a name it picks.** `create`
  makes `<workspace>/runs/<session_id>/` with an agent-supplied `session_id`, which can be a
  harness run id; `evidence` then writes `result.json` and `trace.jsonl` there at a time the
  agent picks, overwriting the harness's own copies.
- **P4. Nothing records what was sealed.** Fixtures, ground truth and oracle source have
  no recorded hash, so a change before verdict time would go unseen.
- **P5. The ledger has no integrity check**, so an edited row would look like any other row.
- **P6. A granted host built-in reaches everything** (same Unix user).
- **P7. The guest reaches the host's network services and the internet** (slirp `10.0.2.2`,
  no `restrict=on`). Any harness service listening on host loopback, including the gate if
  it served over TCP, is reachable from agent-run guest code.

## 2. Design

Code: `src/integrity/` (`vault.ts`, `gate.ts`, `ledger.ts`, `surface.ts`). Tests:
`test/integrity/` (CI, no VM).

Principle, lifecycle and vault layout: see `src/integrity/vault.ts` (header, `VerdictVault`) and `src/integrity/gate.ts`.

### 2.3 Checks (each returns `uncertain` with an `integrity:<code>` reason)

| Code | Catches |
|---|---|
| `vault-reachable` | vault inside an agent-reachable root, or the reverse (also refused at construction). On macOS and Windows the comparison is case-folded, since those volumes are case-insensitive by default |
| `vault-permissions` | vault root or run dir not a 0700 directory |
| `seal-missing` / `seal-malformed` / `seal-signature` | no seal, a seal naming another run (replay), a seal whose MAC fails (ground truth edited together with its manifest hash) |
| `receipt-missing` | no receipt passed at runtime: none, `null`, a non-object, or `AUDIT_WITHOUT_RECEIPT` where a receipt is required |
| `receipt-malformed` | an object passed as the receipt that cannot be read or lacks a non-empty `runId` and a sha256 `sealDigest` |
| `receipt-mismatch` | seal differs from the digest kept since seal time (covers a leaked key) |
| `run-not-bound` | the agent named a run id other than the gate's bound trial, or the gate has no bound trial (see §3) |
| `sealed-file-{missing,not-regular,writable,hash}` | edited, replaced, symlinked, hard-linked or re-permissioned fixture or ground truth |
| `oracle-source-{missing,hash}` | oracle source edited after seal |
| `agent-not-stopped` / `stop-signature` | no stop marker; forged marker; a marker replayed from another run |
| `capture-missing` / `capture-signature` | nothing captured; forged capture manifest; capture replayed from another run or written before stop |
| `captured-file-{missing,not-regular,writable,hash}` | captured output, result or trace edited or swapped |
| `checkpoint-missing` | a mid-run checkpoint (#588) that is present, recorded or asked for has no manifest, or the `k` asked for is not a checkpoint number |
| `checkpoint-signature` | checkpoint manifest whose MAC fails, not bound to this trial's seal, not recorded by the stop marker or differing from the one it recorded, or listing a file outside its directory |
| `checkpoint-file-{missing,not-regular,writable,hash}` | a checkpointed persisted file missing, replaced, symlinked, hard-linked, re-permissioned, edited or of another size than its manifest |
| `unexpected-file` | any file in the run dir that no manifest lists (a dropped `result.json`) |

`capture()` also refuses (throws `VaultError("not-stopped")`) until a valid stop marker exists.

`markAgentStopped` records that **the harness says** the agent stopped; it does not observe
the process. The harness must kill the agent process (and its MCP servers) or wait for it to
exit before calling it, or a still-running agent could write after capture. Writes after
capture are caught by the hashes, but writes between stop and capture would be captured.

Oracle-source hashes are taken from disk at seal time. A change made **before** sealing is
sealed in, and the code already loaded in the gate process is not re-hashed. Anchoring the
hashes to a fixed reference (a committed manifest or git blob ids) is follow-up F6.

### 2.4 How each path is closed

P1–P6 are closed in code: see `src/integrity/vault.ts` (header), `src/integrity/surface.ts` and `src/integrity/ledger.ts`.
For P1, a guest-side read (the M1 soffice convert) must move to a host-side parse of the captured bytes: see follow-up F1.

| Path | Closed by |
|---|---|
| P7 guest network | Not closed in code here. Rule for gated runs until TIF-275 lands: the gate and every harness service talk to the agent over stdio (as `myco-gate` and `myco-rt-mcp` do), and **nothing the harness runs listens on a TCP port the guest can reach** (host loopback included, since slirp maps it to `10.0.2.2`). The vault is plain files with no listener. TIF-275 restricts guest egress to an allowlist. |
### 2.5 Key handling

The vault key is 32 random bytes (`newVaultKey()`), held in the harness process. If
the gate runs in another process, the key must reach it through a file outside every agent
root, at point of use (the `src/baseline/secret-file.ts` pattern), never through env or
argv. The receipt is the second line of defence: a gate in the harness process passes it,
and a re-signed seal (leaked key) then fails `receipt-mismatch`.

## 3. Seam for TIF-265 (gate API)

API, including the offline-audit opt-out `AUDIT_WITHOUT_RECEIPT`: see `src/integrity/index.ts`, `src/integrity/gate.ts` and `src/integrity/vault.ts`.

**The gate resolves the run id to the calling agent's own trial and passes that trial's
receipt; any other run id is `uncertain`.** The receipt is never looked up by the run id the
agent sends: without this rule an agent whose run-1 is wrong could name an earlier honest
run-0 and get its `verified` (verifier round 1, V5; now
`test/integrity/isolation.test.ts`, "the gate binds the agent's run id to its own trial").
The binding (TIF-265) identifies the trial; the vault checks that trial's receipt.

Contract for the gate:
1. The agent-facing tool takes a **run id only**, and the gate checks it against its bound trial.
2. The oracle reads only `VerdictInputs`, never a path.
3. `uncertain` with an `integrity:` reason is never accepted as done.
4. The gate's MCP tool is registered for the surface audit with reach `gate` via
   `auditToolSurface(granted, { extraServers: { "<server>": { <tool>: { reach: "gate", note } } } })`.

The verdict type is the M1 `Verdict` (`src/core/verify.ts`). The surface test stubs a
`myco-gate` / `verdict` registration locally; the landed gate tool is `myco-gate` /
`myco_gate_check` (`src/gate/mcp-server.ts`).

### 3.1 Wired into the gate (TIF-274 prerequisite)

See `src/gate/sealed.ts`, `src/gate/gated-trial.ts`, `src/integrity/launch.ts` and docs/gate/api.md, "The gate on the sealed vault".

## 4. What this does not do

- It does not stop the agent writing the **guest**. It makes guest state reach the oracle
  only as a host copy taken after stop. Whether the output is right is the oracle's job.
- It does not make permissions a boundary against a process running as the same user. The
  boundary is the tool surface (no host tools). Modes and hashes catch what gets past it.
- It does not run any fault live. TIF-272 (M2-10) adds the tamper fault class on top of
  `test/integrity/isolation.test.ts`: `docs/architecture/m2-fault-classes.md` (non-VM build;
  the live runs are M2-12).
