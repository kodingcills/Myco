/**
 * `myco-hcu`: the R1 / A/B live agent's actuator, a stdio MCP server for Claude Code (#732).
 *
 *   node --import tsx scripts/myco-hcu.ts mcp \
 *     --hcu-command 'C:\myco\bin\computer-use.exe mcp --attach C:\Users\myco\AppData\Local\Temp\hcu--1\desktop-default.sock' \
 *     --state-file <trial dir>/actuator-state.json
 *
 * The pilot's launch plan starts it (`ACTUATOR_SERVER_TEMPLATE`, `src/pilot/config.ts`); an
 * operator never runs it by hand. On the first tool call it opens ONE fixed channel
 * (`openHcuSession`, `src/pilot/hcu-ssh.ts`, the same one the VM step's pre-agent probe uses):
 * `ssh` with the trial VM's `ssh_config` (host `myco-win11`) running the HCU command in the
 * guest, then the arm's own HCU client (`connectHcuGui`). The HCU command must be the attach
 * form (`computer-use.exe mcp --attach <session socket>`, the interactive-session HCU of #734);
 * a bare session-0 `mcp` is refused at start (exit 2). Every tool, its budget and its codes are
 * `src/pilot/hcu-actuator.ts`. The agent supplies no part of the SSH command line: the HCU
 * command comes from the reviewed plan. So does `--state-file`, the host file it writes:
 * its step count for the harness (#742 round 2, B1), never shown to the agent; beside it, in the
 * same trial directory, #756's action record. No secret is read here; SSH authenticates with the
 * operator's own SSH setup.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { connectHcuGui } from "../src/baseline/hcu-shell/hcu-gui.ts";
import { isHcuAttachCommand } from "../src/integrity/surface.ts";
import {
  ACTION_BUDGET,
  ACTUATOR_STATE_FILE,
  actionRecorder,
  createActuator,
  HCU_ACTION_LOG_FILE,
  serveActuatorStdio,
  stateFileRecorder,
} from "../src/pilot/hcu-actuator.ts";
import { type HcuSession, openHcuSession } from "../src/pilot/hcu-ssh.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const hcuCommand = flag("--hcu-command");
const stateFile = flag("--state-file");
if (
  argv[0] !== "mcp" ||
  hcuCommand === undefined ||
  hcuCommand === "" ||
  stateFile === undefined ||
  !isAbsolute(stateFile) ||
  basename(stateFile) !== ACTUATOR_STATE_FILE
) {
  process.stderr.write(
    `usage: myco-hcu mcp --hcu-command <guest command> --state-file <trial dir>/${ACTUATOR_STATE_FILE}\n`,
  );
  process.exit(2);
}
if (!isHcuAttachCommand(hcuCommand)) {
  process.stderr.write(
    "myco-hcu: the HCU command must be the attach form: computer-use.exe mcp --attach <socket>\n",
  );
  process.exit(2);
}

// The harness-facing state record (#742 round 2, B1; `stateFileRecorder`), replaced whole on
// every change. The first write happens before the server answers anything and creates the file
// exclusively; if it fails (an existing record included, round-2 N3), the actuator does not start.
const record = stateFileRecorder(stateFile);
// #756: every sent action's tool and outcome code goes to the trial's action record, in the
// trial directory beside the state file (whose path the launch audit pins to the directory of
// the plan's mcp.json); the plumbing check reads it. No path comes from the agent.
const onActionSent = actionRecorder(join(dirname(stateFile), HCU_ACTION_LOG_FILE));

let session: HcuSession | null = null;
const actuator = createActuator(
  async () => {
    session = openHcuSession(spawn, hcuCommand, homedir());
    return connectHcuGui(session.mcp);
  },
  ACTION_BUDGET,
  { record, onActionSent },
);
await serveActuatorStdio(actuator, process.stdin, process.stdout);
(session as HcuSession | null)?.close();
