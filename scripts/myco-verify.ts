/**
 * `myco-verify`: re-verify a recorded run from its captured data with the gate's own code,
 * read-only (spec #589 §3, issue #666). Operator CLI only, never an agent tool.
 *
 *   pnpm myco-verify <runId> --task <taskId> --mock-evidence <evidenceRoot> --decision-log <file>
 *
 * See docs/gate/verify-run.md. All logic lives in src/verify-run/cli.ts. `verifyProcess` never
 * rejects: it catches any failure, and listens for `error` on stdout and stderr, so a failure
 * exits 2 with fixed text and never with Node's crash dump (which names host paths).
 */
import { verifyProcess } from "../src/verify-run/cli.ts";

await verifyProcess(process.argv.slice(2), process);
