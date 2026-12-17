/**
 * #1392 (C1 r12, `GUEST_NOT_READY at agent-unique`): the guest read matched a myco-agent by
 * `-m\s+myco_agent(\s|$)` on its command line. LibreOffice's `python.exe` stub starts its
 * `python-core` interpreter with every argument quoted (`"-m" "myco_agent"`), so that child,
 * the port's only listener, was not counted as the agent, and every run halted at
 * `agent-unique`. The guest answered exactly `pids=3976 roots=3976 listeners=4152`.
 *
 * Pinned here: one match for both forms, shared by the read and the deploy's stop
 * (`guest-deploy.ps1 -Stage prepare-agent`); the match against r12's two exact command lines
 * and near misses; and r12's process table run through the read and the deploy's stop.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentNotUnique,
  agentsNotStopped,
  C1_AGENT_COMMAND_LINE_MATCH,
  C1_AGENT_PROCESS_QUERY,
  parseAgentProcesses,
} from "../../src/baseline/c1-guest.ts";
import {
  answerAgentProcessQuery,
  deployStopSelects,
  type GuestProcess,
  MAIN_AGENT_PROCESS_QUERY,
  PINNED_AGENT_MATCH,
  PINNED_AGENT_PROCESS_QUERY,
  powershellMatch,
  R12_CHILD_COMMAND_LINE,
  R12_LISTENERS,
  R12_MAIN_ANSWER,
  R12_PROCESSES,
  R12_STUB_COMMAND_LINE,
} from "../helpers/c1-agent-start.ts";

const DEPLOY_SCRIPT = join(
  import.meta.dirname,
  "..",
  "..",
  "agent",
  "bootstrap",
  "guest-deploy.ps1",
);
const deployScript = () => readFileSync(DEPLOY_SCRIPT, "utf8");

const LO = "C:\\Program Files\\LibreOffice\\program";
const CORE = `"${LO}\\\\python-core-3.13.18"`;

/** Command lines that are not a myco-agent and must never match. */
const NEAR_MISSES: readonly [string, string][] = [
  [
    "another module whose name starts with myco_agent, bare",
    `"${LO}\\python.exe" -m myco_agentX --host 127.0.0.1`,
  ],
  [
    "another module whose name starts with myco_agent, quoted",
    `${CORE} "-m" "myco_agent_evil" "--port" "8765"`,
  ],
  ["a pythonw.exe running something else on the port", `"${LO}\\pythonw.exe" -m http.server 8765`],
  [
    "myco_agent without -m (a script path)",
    `"${LO}\\python.exe" C:\\tools\\myco_agent --port 8765`,
  ],
  ["myco_agent without -m, quoted", `${CORE} "myco_agent" "--port" "8765"`],
  ["myco_agent as an argument of another module", `${CORE} "-m" "pip" "install" "myco_agent"`],
  [
    "myco_agent as an argument of another module, bare",
    `"${LO}\\python.exe" -m pip install myco_agent`,
  ],
  ["a closing quote missing", `${CORE} "-m" "myco_agent --port 8765`],
  ["an opening quote missing", `${CORE} "-m" myco_agent" "--port" "8765"`],
  ["-m and the module in one quoted argument", `${CORE} "-m myco_agent" "--port" "8765"`],
  ["-m only as the tail of another option", `"${LO}\\python.exe" --no-m myco_agent`],
  ["a module named after the agent's package with a dot", `"${LO}\\python.exe" -m myco_agent.evil`],
];

describe("#1392: one match for the agent, bare or quoted", () => {
  it("the read and the deploy's stop use the one pinned match, with no double quote in it", () => {
    expect(C1_AGENT_COMMAND_LINE_MATCH).toBe(PINNED_AGENT_MATCH);
    expect(C1_AGENT_COMMAND_LINE_MATCH).not.toContain('"');
    expect(C1_AGENT_COMMAND_LINE_MATCH).not.toContain("'");
    expect(C1_AGENT_PROCESS_QUERY).toBe(PINNED_AGENT_PROCESS_QUERY);
    expect(C1_AGENT_PROCESS_QUERY).toContain(`$_.CommandLine -match '${PINNED_AGENT_MATCH}'`);
    const script = deployScript();
    expect(script).toContain(`$_.CommandLine -match '${PINNED_AGENT_MATCH}'`);
    // No other command-line match for the agent anywhere in the script.
    expect(script.match(/-match '[^']*myco_agent[^']*'/g)).toEqual([
      `-match '${PINNED_AGENT_MATCH}'`,
    ]);
  });

  it("REPRO: r12's quoted python-core child matches (main: only the bare stub)", () => {
    const match = powershellMatch(C1_AGENT_COMMAND_LINE_MATCH);
    expect(match.test(R12_CHILD_COMMAND_LINE)).toBe(true);
    expect(match.test(R12_STUB_COMMAND_LINE)).toBe(true);
  });

  it("each argument may be quoted on its own, and any whitespace may separate them", () => {
    const match = powershellMatch(C1_AGENT_COMMAND_LINE_MATCH);
    for (const tail of [
      '"-m" myco_agent --port 8765',
      '-m "myco_agent" --port 8765',
      '"-m"\t"myco_agent"',
      "-m  myco_agent",
      '"-m" "myco_agent"',
    ])
      expect(match.test(`"${LO}\\python.exe" ${tail}`), tail).toBe(true);
  });

  it.each(NEAR_MISSES)("near miss, never an agent: %s", (_what, commandLine) => {
    expect(powershellMatch(C1_AGENT_COMMAND_LINE_MATCH).test(commandLine)).toBe(false);
  });
});

describe("#1392: r12's agent tree through the guest read", () => {
  it("the fake guest answers main's read exactly as r12's guest did", () => {
    expect(answerAgentProcessQuery(MAIN_AGENT_PROCESS_QUERY, R12_PROCESSES, R12_LISTENERS)).toBe(
      R12_MAIN_ANSWER,
    );
    expect(agentNotUnique(parseAgentProcesses(R12_MAIN_ANSWER))).toBe(
      "the agent port is held by a process that is not the myco-agent",
    );
  });

  it("REPRO: r12's shape gives one agent tree, its listener inside it (main: held by a process that is not the myco-agent)", () => {
    const answer = answerAgentProcessQuery(C1_AGENT_PROCESS_QUERY, R12_PROCESSES, R12_LISTENERS);
    expect(answer).toBe("pids=3976,4152 roots=3976 listeners=4152\r\n");
    const found = parseAgentProcesses(answer);
    expect(found).toEqual({ pids: [3976, 4152], roots: [3976], listeners: [4152] });
    expect(agentNotUnique(found)).toBeNull();
  });

  it("REPRO: a quoted child left after the deploy's stop, not listening, is still an agent left (main: none left)", () => {
    const child = R12_PROCESSES.find((p) => p.pid === 4152) as GuestProcess;
    const answer = answerAgentProcessQuery(C1_AGENT_PROCESS_QUERY, [{ ...child, ppid: 1 }], []);
    expect(agentsNotStopped(parseAgentProcesses(answer))).toBe(
      "a myco-agent survived the deploy's stop",
    );
  });

  describe("still fail closed", () => {
    const foreign: GuestProcess = {
      pid: 6100,
      ppid: 700,
      name: "pythonw.exe",
      commandLine: `"${LO}\\pythonw.exe" -m http.server 8765`,
    };

    it("a foreign process alone on the port, beside r12's agent: refused", () => {
      const answer = answerAgentProcessQuery(
        C1_AGENT_PROCESS_QUERY,
        [...R12_PROCESSES, foreign],
        [6100],
      );
      expect(answer).toBe("pids=3976,4152 roots=3976 listeners=6100\r\n");
      expect(agentNotUnique(parseAgentProcesses(answer))).toBe(
        "the agent port is held by a process that is not the myco-agent",
      );
    });

    it("a foreign process also on the port: refused", () => {
      const answer = answerAgentProcessQuery(
        C1_AGENT_PROCESS_QUERY,
        [...R12_PROCESSES, foreign],
        [4152, 6100],
      );
      expect(agentNotUnique(parseAgentProcesses(answer))).toBe(
        "not exactly one process listens on the agent port",
      );
    });

    it("each near miss on the port, beside r12's agent: never counted as the agent, refused", () => {
      for (const [what, commandLine] of NEAR_MISSES) {
        const near: GuestProcess = { pid: 6200, ppid: 700, name: "python.exe", commandLine };
        const answer = answerAgentProcessQuery(
          C1_AGENT_PROCESS_QUERY,
          [...R12_PROCESSES, near],
          [6200],
        );
        expect(answer, what).toBe("pids=3976,4152 roots=3976 listeners=6200\r\n");
        expect(agentNotUnique(parseAgentProcesses(answer)), what).not.toBeNull();
      }
    });

    it("a second agent tree, quoted like r12's child: refused", () => {
      const second: GuestProcess[] = [
        { pid: 5000, ppid: 1200, name: "python.exe", commandLine: R12_STUB_COMMAND_LINE },
        { pid: 5004, ppid: 5000, name: "python.exe", commandLine: R12_CHILD_COMMAND_LINE },
      ];
      const answer = answerAgentProcessQuery(
        C1_AGENT_PROCESS_QUERY,
        [...R12_PROCESSES, ...second],
        [4152],
      );
      expect(answer).toBe("pids=3976,4152,5000,5004 roots=3976,5000 listeners=4152\r\n");
      expect(agentNotUnique(parseAgentProcesses(answer))).toBe("not exactly one myco-agent runs");
    });

    it("a lone quoted child whose stub is gone, beside r12's agent: a second tree, refused", () => {
      const orphan: GuestProcess = {
        pid: 5004,
        ppid: 5000,
        name: "python.exe",
        commandLine: R12_CHILD_COMMAND_LINE,
      };
      const answer = answerAgentProcessQuery(
        C1_AGENT_PROCESS_QUERY,
        [...R12_PROCESSES, orphan],
        [4152],
      );
      expect(agentNotUnique(parseAgentProcesses(answer))).toBe("not exactly one myco-agent runs");
    });

    it("an answer of the wrong shape still throws", () => {
      for (const answer of [
        "pids=3976,4152 roots=3976 listeners=4152\r\n\r\n",
        "pids=3976,4152 roots=4152,9 listeners=4152\r\n",
        R12_CHILD_COMMAND_LINE,
        "",
      ])
        expect(() => parseAgentProcesses(answer), answer).toThrow();
    });
  });
});

describe("#1392: the deploy's stop sees the quoted child", () => {
  it("REPRO: prepare-agent stops r12's stub and its quoted child (main: the stub only, the child kept the port)", () => {
    expect(deployStopSelects(deployScript(), R12_PROCESSES)).toEqual([3976, 4152]);
  });

  it("it stops no near miss and nothing that is not python.exe", () => {
    const others: GuestProcess[] = NEAR_MISSES.map(([, commandLine], i) => ({
      pid: 7000 + i,
      ppid: 700,
      name: "python.exe",
      commandLine,
    }));
    const notPython: GuestProcess = {
      pid: 7100,
      ppid: 700,
      name: "cmd.exe",
      commandLine: `cmd /c ${R12_STUB_COMMAND_LINE}`,
    };
    expect(deployStopSelects(deployScript(), [...others, notPython])).toEqual([]);
  });
});
