// #1311 part B: runs the real `myco plan run` (planRunMain) in a worker thread and holds it at
// every agent and gate hook until the test lets it go, so a test can look at the events file
// (and the screen) while the run is in progress. The hooks are synchronous, so the hold is a
// blocking Atomics.wait on this thread only; the test's own thread stays free.
import { parentPort, workerData } from "node:worker_threads";
import { register } from "tsx/esm/api";

register();
const { planRunMain } = await import("../../../src/planner/cli.ts");
const gate = new Int32Array(workerData.shared);

const hold = (at) => {
  Atomics.store(gate, 0, 0);
  parentPort.postMessage({ kind: "held", at });
  Atomics.wait(gate, 0, 0);
};

let err = "";
const code = await planRunMain(
  workerData.argv,
  { out: () => {}, err: (text) => (err += text) },
  { onAgentStep: (id) => hold(`agent:${id}`), onGateCheck: (id) => hold(`gate:${id}`) },
);
parentPort.postMessage({ kind: "done", code, err });
