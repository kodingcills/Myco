/**
 * #1365 (C1 r11, `guest-foreground-unverified`): the myco-agent's own console window held the
 * foreground when the Save chord was due (`atChord: {kind: other, windowClass: console}`), and
 * the guest held two agent process trees on port 8765.
 *
 * Pinned here: the exact guest command that starts the agent (no console window: hidden
 * PowerShell runs `Start-Process -WindowStyle Hidden -PassThru` and waits on that process alone,
 * #1367 round 1 B2; LibreOffice's bundle has no
 * `pythonw.exe` the repo documents), the exact guest read of the agent processes, and the two
 * decisions on it: none left after the deploy's stop, exactly one after the ping.
 */
import { describe, expect, it } from "vitest";
import {
  agentNotUnique,
  agentsNotStopped,
  C1_AGENT_HIDDEN_START,
  C1_AGENT_PROCESS_QUERY,
  C1_AGENT_START_COMMAND,
  type C1GuestShell,
  parseAgentProcesses,
  readMycoAgents,
  startMycoAgent,
} from "../../src/baseline/c1-guest.ts";
import {
  agentProcessAnswer,
  MAIN_CONSOLE_START,
  PINNED_AGENT_PROCESS_QUERY,
  PINNED_AGENT_START,
  PINNED_HIDDEN_START,
  ROUND1_JOB_WAIT_START,
} from "../helpers/c1-agent-start.ts";

const VM = { vssh: "/vm/scripts/vssh", sshConfig: "/vm/ssh_config" };

function shellAnswering(answer: string | Error) {
  const calls: unknown[][] = [];
  const shell: C1GuestShell = {
    execFileSync(file, args, options) {
      calls.push([file, args, options]);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    spawn() {
      throw new Error("no spawn");
    },
    async sleep() {},
    log() {},
  };
  return { shell, calls };
}

/** The `-EncodedCommand` script a start command carries, decoded. */
function encodedScript(command: string): string {
  const m = / -EncodedCommand ([A-Za-z0-9+/=]+)'/.exec(command);
  if (m === null) throw new Error("no encoded command");
  return Buffer.from(m[1] as string, "base64").toString("utf16le");
}

describe("#1365: the C1 guest agent starts with no console window", () => {
  it("REPRO: the start command is the pinned no-window form (main: LibreOffice's console python.exe is the task's program)", () => {
    expect(C1_AGENT_START_COMMAND).toBe(PINNED_AGENT_START);
    expect(C1_AGENT_START_COMMAND).not.toBe(MAIN_CONSOLE_START);
    expect(C1_AGENT_HIDDEN_START).toBe(PINNED_HIDDEN_START);
  });

  it("the task's program is hidden PowerShell, never the console python.exe", () => {
    const exe = /-Exe '([^']*)'/.exec(C1_AGENT_START_COMMAND)?.[1];
    expect(exe).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(C1_AGENT_START_COMMAND).toContain(
      "-ArgList '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ",
    );
    // Through the guest's own run-interactive.ps1 (Session 1), named myco-agent, as before.
    expect(C1_AGENT_START_COMMAND).toMatch(
      /^& powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\\myco\\bin\\run-interactive\.ps1' /,
    );
    expect(C1_AGENT_START_COMMAND).toMatch(
      / -Name 'myco-agent' -WorkDir 'C:\\Program Files\\Myco\\agent'$/,
    );
  });

  it("the encoded script starts the agent hidden and waits on it, with the agent's own arguments", () => {
    const script = encodedScript(C1_AGENT_START_COMMAND);
    expect(script).toBe(PINNED_HIDDEN_START);
    expect(script).toContain(" -WindowStyle Hidden");
    expect(script).toContain(
      "-ArgumentList '-m myco_agent --host 127.0.0.1 --port 8765 --token-file C:\\ProgramData\\Myco\\agent.token --backend windows'",
    );
  });

  // #1367 round 1, B2: `Start-Process -Wait` in Windows PowerShell 5.1 waits on a job object
  // holding every descendant of the agent, Calc included (launched through the agent's `launch`
  // op). With Calc left open the `myco-agent` task would outlive the deploy's stop, and
  // `run-interactive.ps1`'s `-MultipleInstances IgnoreNew` start would be ignored next run.
  it("REPRO (round 1, B2): the task waits on the agent process alone, never Start-Process -Wait's job of every descendant", () => {
    const script = encodedScript(C1_AGENT_START_COMMAND);
    expect(script).not.toBe(ROUND1_JOB_WAIT_START);
    expect(script).not.toMatch(/ -Wait(\s|;|$)/);
    expect(script).toMatch(
      /^\$p = Start-Process .* -WindowStyle Hidden -PassThru; Wait-Process -Id \$p\.Id$/,
    );
    expect(encodedScript(PINNED_AGENT_START)).toBe(PINNED_HIDDEN_START);
  });

  it("no double quote in either guest command (the guest's sshd hands each to PowerShell as one argument)", () => {
    expect(C1_AGENT_START_COMMAND).not.toContain('"');
    expect(C1_AGENT_PROCESS_QUERY).not.toContain('"');
  });

  it("startMycoAgent sends exactly that command over vssh, output ignored", () => {
    const { shell, calls } = shellAnswering("");
    startMycoAgent(shell, VM);
    expect(calls).toEqual([[VM.vssh, [PINNED_AGENT_START], { stdio: "ignore", timeout: 150_000 }]]);
  });
});

describe("#1365: exactly one agent", () => {
  it("the guest read is the pinned query, sent over vssh", () => {
    expect(C1_AGENT_PROCESS_QUERY).toBe(PINNED_AGENT_PROCESS_QUERY);
    const { shell, calls } = shellAnswering(agentProcessAnswer(1));
    expect(readMycoAgents(shell, VM)).toEqual({
      pids: [5892, 5893],
      roots: [5892],
      listeners: [5893],
    });
    expect(calls).toEqual([
      [VM.vssh, [PINNED_AGENT_PROCESS_QUERY], { encoding: "utf8", timeout: 150_000 }],
    ]);
  });

  it("an empty guest parses to three empty lists", () => {
    expect(parseAgentProcesses("pids= roots= listeners=\r\n")).toEqual({
      pids: [],
      roots: [],
      listeners: [],
    });
  });

  it.each([
    ["nothing", ""],
    ["JSON", '{"pids":[],"roots":[],"listeners":[]}'],
    ["a missing list", "pids= roots="],
    ["a pid of 0", "pids=0 roots= listeners="],
    ["a negative pid", "pids=-4 roots= listeners="],
    ["two lines", "pids= roots= listeners=\r\npids= roots= listeners="],
    // #1367 round 1 (non-blocking note): a root that is not an agent pid is inconsistent.
    ["a root that is not an agent process", "pids=5892,5893 roots=4000 listeners=5893"],
    ["a root with no agent processes at all", "pids= roots=5892 listeners="],
    ["an error text", "Get-CimInstance : Access denied C:\\Users\\operator\\secret-path"],
  ])("fail closed: a read of %s throws, and never echoes it", (_what, answer) => {
    let message = "";
    try {
      parseAgentProcesses(answer);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("secret-path");
  });

  it("a read that fails throws", () => {
    const { shell } = shellAnswering(new Error("ssh refused"));
    expect(() => readMycoAgents(shell, VM)).toThrow();
  });

  describe("after the deploy's stop: none left (agentsNotStopped)", () => {
    it("a clean stop (0 agents, port free): passes", () => {
      expect(agentsNotStopped(parseAgentProcesses(agentProcessAnswer(0)))).toBeNull();
    });
    it("REPRO: one stale agent left (r11): refused", () => {
      expect(agentsNotStopped(parseAgentProcesses(agentProcessAnswer(1)))).toBe(
        "a myco-agent survived the deploy's stop",
      );
    });
    it("two stale agents left: refused", () => {
      expect(agentsNotStopped(parseAgentProcesses(agentProcessAnswer(2)))).toBe(
        "a myco-agent survived the deploy's stop",
      );
    });
    it("no agent, but another process still holds the port: refused", () => {
      expect(agentsNotStopped(parseAgentProcesses(agentProcessAnswer(0, [4000])))).toBe(
        "something still listens on the agent port",
      );
    });
  });

  describe("after the ping: exactly one (agentNotUnique)", () => {
    it("a clean start (one stub and its interpreter, the interpreter listening): passes", () => {
      expect(agentNotUnique(parseAgentProcesses(agentProcessAnswer(1)))).toBeNull();
    });
    it("REPRO: two agents on the port (r11: 3576 and 5892 → 7628): refused", () => {
      expect(agentNotUnique(parseAgentProcesses(agentProcessAnswer(2)))).toBe(
        "not exactly one myco-agent runs",
      );
    });
    it("no agent at all (the ping reached something else): refused", () => {
      expect(agentNotUnique(parseAgentProcesses(agentProcessAnswer(0, [4000])))).toBe(
        "not exactly one myco-agent runs",
      );
    });
    it("one agent, and a second process also on the port: refused", () => {
      expect(agentNotUnique(parseAgentProcesses(agentProcessAnswer(1, [4000])))).toBe(
        "not exactly one process listens on the agent port",
      );
    });
    it("one agent, but the port is held by another process: refused", () => {
      expect(
        agentNotUnique(parseAgentProcesses("pids=5892,5893 roots=5892 listeners=4000\r\n")),
      ).toBe("the agent port is held by a process that is not the myco-agent");
    });
  });
});
