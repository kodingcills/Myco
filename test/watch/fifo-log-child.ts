/**
 * Child process for the FIFO decision-log cases in scrubber.test.ts (verifier #715 round 1, N1).
 *
 * A blocking open of a FIFO freezes the whole Node event loop: no timer and no vitest timeout
 * runs again. So the server is started here, in a child the test kills after a hard limit.
 *
 * So that a regression fails fast instead of only at that limit, a helper process opens the
 * FIFO's write end after UNBLOCK_MS and holds it: a blocking open of the log then returns at
 * that moment, and `startWatchServer` is seen to take about UNBLOCK_MS (the test allows far
 * less). A non-blocking open returns at once and never waits for the helper.
 *
 *   tsx fifo-log-child.ts plain|per-run <fifo> <frames-root> <runId> <taskId>
 *     starts the watch server with <fifo> as the plain log or as <runId>'s own log, and
 *     prints {"startMs":n,"requestMs":n,"logPresent":bool,"events":n,"status":n,"code":"..."},
 *     where requestMs, status and code are those of GET /timeline/<runId>.
 */
import { spawn } from "node:child_process";
import { directoryFrameSource } from "../../src/watch/frames.ts";
import { startWatchServer } from "../../src/watch/server.ts";
import { raw } from "./helpers.ts";

/** Kept in step with FIFO_UNBLOCK_MS in scrubber.test.ts (not imported: this file runs on load). */
const UNBLOCK_MS = 3000;

const [form, fifo, root, runId, taskId] = process.argv.slice(2);
if ((form !== "plain" && form !== "per-run") || !fifo || !root || !runId || !taskId) {
  process.stderr.write("usage: fifo-log-child.ts plain|per-run <fifo> <root> <runId> <taskId>\n");
  process.exit(2);
}

const helper = spawn(
  "sh",
  ["-c", `sleep ${UNBLOCK_MS / 1000}; exec 3>"$1"; sleep 60`, "sh", fifo],
  {
    stdio: "ignore",
  },
);
const stopHelper = () => {
  if (helper.exitCode === null) helper.kill("SIGKILL");
};
process.on("exit", stopHelper);

const started = Date.now();
const server = await startWatchServer({
  runs: [runId],
  tasks: [taskId],
  ...(form === "plain" ? { decisionLog: fifo } : { decisionLogs: new Map([[runId, fifo]]) }),
  frames: directoryFrameSource(root, "per-run", new Set([runId])),
  pollMs: 20,
});
const startMs = Date.now() - started;
// A few polls of the FIFO, then read the state and the run's timeline.
await new Promise((resolve) => setTimeout(resolve, 100));
const state = server.state();
// Timed too (#824 nit 1): a blocking open or read of the FIFO in the join shows here as a
// request that takes about UNBLOCK_MS, not only in startMs.
const asked = Date.now();
const r = await raw(server.port, `/timeline/${runId}`);
const requestMs = Date.now() - asked;
const view = JSON.parse(r.body.toString("utf8")) as { code?: string };
await server.close();
stopHelper();
process.stdout.write(
  `${JSON.stringify({ startMs, requestMs, logPresent: state.logPresent, events: state.events.length, status: r.status, code: view.code ?? null })}\n`,
);
process.exit(0);
