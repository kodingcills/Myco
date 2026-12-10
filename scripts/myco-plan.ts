/**
 * `myco plan run`: run a plan through operator approval, then the real gate (#1224 slice 3).
 * Operator CLI only, never an agent tool. No model call.
 *
 *   pnpm myco-plan run (--plan <file> | --recorded <file> --goal <text>) --evidence-root <dir>
 *     --run <runId> (--agent scripted:<file> | --agent real --agent-kind <kind> --model <id>
 *     --replay <trace>) (--approve-all | --approvals <file>) --trace <file>
 *
 * See docs/planner/plan-run.md. All logic lives in src/planner/cli.ts; `planRunProcess` never
 * rejects, so an unexpected failure exits 9 with fixed text, never with a stack trace.
 */
import { planRunProcess } from "../src/planner/cli.ts";

await planRunProcess(process.argv.slice(2), process);
