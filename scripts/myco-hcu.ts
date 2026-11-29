/**
 * `myco-hcu`: the R1 / A/B live agent's actuator, a stdio MCP server for Claude Code (#732).
 *
 *   node --import tsx scripts/myco-hcu.ts mcp \
 *     --hcu-command 'C:\myco\bin\computer-use.exe mcp --attach C:\Users\myco\AppData\Local\Temp\hcu--1\desktop-default.sock'
 *
 * The pilot's launch plan starts it (`ACTUATOR_SERVER_TEMPLATE`, `src/pilot/config.ts`); an
 * operator never runs it by hand. On the first tool call it opens ONE fixed channel
 * (`openHcuSession`, `src/pilot/hcu-ssh.ts`, the same one the VM step's pre-agent probe uses):
 * `ssh` with the trial VM's `ssh_config` (host `myco-win11`) running the HCU command in the
 * guest, then the arm's own HCU client (`connectHcuGui`). The HCU command must be the attach
 * form (`computer-use.exe mcp --attach <session socket>`, the interactive-session HCU of #734);
 * a bare session-0 `mcp` is refused at start (exit 2). Every tool, its budget and its codes are
 * `src/pilot/hcu-actuator.ts`. The agent supplies no part of the SSH command line: the HCU
 * command comes from the reviewed plan. No secret is read here; SSH authenticates with the
 * operator's own SSH setup, and `ssh` gets only the allowlisted environment names (#750,
 * `src/pilot/hcu-ssh-env.ts`), exactly as the pre-agent probe's `ssh` does.
 *
 * #743: it writes one fixed-name session record, codes only, in its working directory (the
 * trial directory): `idle` at start, `unconfirmed` before it opens its HCU session and before
 * each action, `held` after a screenshot succeeds on that same session (it takes one after
 * every action, before replying), and `lost` the moment HCU is lost mid-trial, including the
 * moment its own session ends (`src/pilot/hcu-actuator-record.ts`). #796: when its input ends
 * cleanly it takes one shutdown screenshot on its own session and writes the final `closed`.
 * The harness reads the record after the agent stopped and accepts only `closed`.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectHcuGui } from "../src/baseline/hcu-shell/hcu-gui.ts";
import { isHcuAttachCommand } from "../src/integrity/surface.ts";
import {
  ACTION_BUDGET,
  actionRecorder,
  createActuator,
  HCU_ACTION_LOG_FILE,
  serveActuatorStdio,
} from "../src/pilot/hcu-actuator.ts";
import { latchCrashAsLost, startActuatorRecord } from "../src/pilot/hcu-actuator-record.ts";
import { type HcuSession, openHcuSession } from "../src/pilot/hcu-ssh.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const hcuCommand = flag("--hcu-command");
if (argv[0] !== "mcp" || hcuCommand === undefined || hcuCommand === "") {
  process.stderr.write("usage: myco-hcu mcp --hcu-command <guest command>\n");
  process.exit(2);
}
if (!isHcuAttachCommand(hcuCommand)) {
  process.stderr.write(
    "myco-hcu: the HCU command must be the attach form: computer-use.exe mcp --attach <socket>\n",
  );
  process.exit(2);
}

// #743: the one session record in the working directory (the trial directory Claude Code was
// started in), so the harness learns of a mid-trial HCU loss. Created at start; a record that
// is already there means this actuator is a restart within the trial, which is itself a loss.
const record = startActuatorRecord(process.cwd());
// #743 round 2, B2: an actuator that dies after this point records `lost` (cause `crash`)
// before it exits, so the record never says `held` or `idle` for a crashed actuator.
latchCrashAsLost(process, record);
let session: HcuSession | null = null;
// #756: every sent action's tool and outcome code goes to the trial's action record. The
// pilot's Claude transport starts `claude` (and so this server) with the trial directory as its
// working directory, so the record lands there; the plumbing check reads it. No path comes
// from the agent or the plan.
const actuator = createActuator(
  async () => {
    const opened = openHcuSession(spawn, hcuCommand, homedir());
    session = opened;
    // #743 round 3, B1: the agent's OWN session ending (its `ssh` child exits or errors, or
    // its stdout ends) is a loss at once, recorded `lost` (session-exit).
    opened.onEnd(() => actuator.sessionEnded());
    return connectHcuGui(opened.mcp);
  },
  ACTION_BUDGET,
  {
    lostAtStart: record.restarted,
    onLoss: (cause) => record.markLost(cause),
    onUnconfirmed: () => record.markUnconfirmed(),
    onHeld: () => record.markHeld(),
  },
  actionRecorder(join(process.cwd(), HCU_ACTION_LOG_FILE)),
);
await serveActuatorStdio(actuator, process.stdin, process.stdout);
// #796: the input ENDED (Claude Code closed this server's stdin) and every request was
// answered. Only here, on the normal path, is the final `closed` written, and only when the
// shutdown is clean (`Actuator.shutdown`: no loss, tools listed, the shutdown screenshot on the
// agent's own session ok) and the record says `held` or `idle`. It is written BEFORE the session
// is closed. No signal or exit handler writes it: an actuator that is killed (SIGTERM, SIGKILL)
// or never started leaves no `closed`, and the harness faults the attempt.
if (await actuator.shutdown()) record.markClosed();
(session as HcuSession | null)?.close();
