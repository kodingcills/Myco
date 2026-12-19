/**
 * `myco plan preflight` (#1224, the slice after slice 6): the operator's check that the real C1
 * guest is reachable and set up for `myco plan run --live`, before any plan, approval, key or
 * step. It runs the run's own once-per-run guest set-up (`c1ShellGuest`, src/planner/c1-guest.ts)
 * and stops after the agent ping.
 *
 * `c1ShellGuest` runs its real code here over a fake shell (its `vssh` answers) and a fake
 * transport (tunnel and agent client in memory). No network, no ssh, no VM, no key:
 * test/setup/no-network.ts and test/setup/no-ssh.ts guard this file, `fetch` is stubbed to
 * throw, and the spawned entry-script test gives the child an `ssh` and a `vssh` that only
 * leave a marker file, which must stay absent.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { PLANNER_ARGV, PLANNER_FIXED_ENV } from "../../src/baseline/hcu-shell-live/planner.ts";
import {
  API_CREDENTIAL_NAMES,
  CHILD_ENV_ALLOWLIST,
  childEnv,
  type SpawnFn,
} from "../../src/pilot/claude-cli.ts";
import {
  C1_PREFLIGHT_STAGES,
  type C1GuestTransport,
  type C1PlanAgent,
  c1ShellGuest,
} from "../../src/planner/c1-guest.ts";
import {
  PLAN_PREFLIGHT_EXIT,
  PLAN_PREFLIGHT_USAGE,
  PLAN_RUN_EXIT,
  PLAN_RUN_FAILED_TEXT,
  type PlanRunLive,
  PREFLIGHT_RESULT_SCHEMA,
  planRunMain,
  planRunProcess,
  type SubscriptionSeam,
} from "../../src/planner/cli.ts";
import { LIVE_MODEL } from "../../src/planner/live-agent.ts";
import {
  fakeClaude,
  init,
  okReply,
  result,
  stream,
  useClaudeTrap,
} from "../baseline/hcu-shell-live/helpers.ts";
import { STALE_AGENT_MANIFEST, testManifestHash } from "../helpers/agent-manifest.ts";
import {
  agentProcessAnswer,
  isAgentProcessRead,
  PINNED_AGENT_PROCESS_QUERY,
  PINNED_AGENT_START,
  r12GuestAnswer,
} from "../helpers/c1-agent-start.ts";
import { tempDir } from "../helpers/tmp.ts";

const network = vi.fn(() => {
  throw new Error("network access in a preflight test");
});
vi.stubGlobal("fetch", network);
useClaudeTrap();
for (const name of ["ANTHROPIC_API_KEY", "MYCO_ANTHROPIC_KEY_FILE", "MYCO_AGENT_TOKEN"])
  delete process.env[name];

afterAll(() => {
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const REPO = join(import.meta.dirname, "..", "..");
/** #1354: the agent tree in this checkout (the run's, as on disk), its hash, and its deploy script. */
const AGENT_DIR = join(REPO, "agent");
const AT_COMMIT = testManifestHash(join(AGENT_DIR, "myco_agent"));
const DEPLOY_SCRIPT = join(AGENT_DIR, "bootstrap", "deploy-to-vm.sh");
/** The guest's agent token, as the fake `vssh Get-Content` returns it. Never real. */
const TOKEN = "guest-agent-token-not-real-preflight-0123456789";

const DRIVER = "C:\\myco\\bin\\cua-driver.exe status";
const TOKEN_READ = "Get-Content C:\\ProgramData\\Myco\\agent.token";

function put(root: string, rel: string, content: string): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function workspace() {
  const work = tempDir("myco-plan-preflight-");
  const evidenceRoot = tempDir("myco-plan-preflight-evidence-");
  put(evidenceRoot, "keep/readme.txt", "untouched");
  const marker = join(work, "ran-a-guest-command");
  put(work, "vm/scripts/vssh", `#!/bin/sh\necho vssh >> "${marker}"\nexit 99\n`);
  chmodSync(join(work, "vm", "scripts", "vssh"), 0o755);
  put(work, "vm/ssh_config", "Host myco-win11\n");
  put(work, "secrets/anthropic.env", "ANTHROPIC_API_KEY=dummy-value-for-tests-only\n");
  return { work, evidenceRoot, marker, vmDir: join(work, "vm") };
}
type Workspace = ReturnType<typeof workspace>;

type FailAt =
  | "driver"
  | "agent-deploy"
  | "agent-stopped"
  | "agent-start"
  | "token"
  | "tunnel"
  | "ping"
  | "agent-unique"
  | "agent-identity";

/**
 * #1354: the myco-agent that answers the ping. `deployed` (the default): the per-run deploy
 * replaced the snapshot's agent, so it reports the hash of the tree the deploy copied (with no
 * deploy, the snapshot's stale hash). `stale`: an agent at other code answers whatever the
 * deploy did. `no-hash`: an agent that predates the hash. `garbled`: an agent that answers a
 * value that is not a hash (a path, which must never reach the output).
 */
type GuestAgent = "deployed" | "stale" | "no-hash" | "garbled";

/** The `garbled` agent's answer: it must never reach the preflight's output or log. */
const NOT_A_HASH = "C:\\Users\\operator\\secret-path";

/**
 * A fake guest. `failAt` makes that stage fail the way a real guest would: `agent-stopped`, a
 * myco-agent survives the deploy's stop (`survivors`, default 1, #1365); `agent-unique`, the
 * start leaves two agents on the port. `processRead` (#1367 round 1, B1): the guest's process
 * read at that one stage fails (`throws`) or answers something that is not the read
 * (`garbled`); the read at the other stage answers.
 */
function fakeGuest(
  vmDir: string,
  failAt?: FailAt,
  guestAgent: GuestAgent = "deployed",
  survivors = 1,
  processRead?: { at: "agent-stopped" | "agent-unique"; as: "throws" | "garbled" },
  /** #1392: a guest shaped like r12's, answering whatever process read it is sent. */
  r12 = false,
) {
  const vssh = join(vmDir, "scripts", "vssh");
  const log: unknown[][] = [];
  const logLines: string[] = [];
  const tokens: string[] = [];
  let deployed: string | undefined;
  /** #1365: the myco-agent trees on the guest (the snapshot's own, before the deploy). */
  let agents = 1;
  /** #1367 round 1, B1: how many process reads the guest has answered so far. */
  let processReads = 0;
  const shell = {
    execFileSync(...args: unknown[]) {
      log.push(["execFileSync", ...args]);
      const [file, argv] = args as [string, string[]];
      if (file === "bash" && argv[0] === DEPLOY_SCRIPT) {
        if (failAt === "agent-deploy") throw new Error(`deploy failed ${TOKEN}`);
        agents = failAt === "agent-stopped" ? survivors : 0;
        deployed = testManifestHash(join(argv[2] ?? "", "myco_agent"));
        return "";
      }
      if (file !== vssh) throw new Error("only vssh is answered");
      const command = argv[0] ?? "";
      if (command === DRIVER)
        return failAt === "driver" ? "not running\n" : "Cua Driver daemon is running\n";
      if (command.startsWith("& powershell")) {
        if (failAt === "agent-start") throw new Error(`agent start failed ${TOKEN}`);
        agents += failAt === "agent-unique" ? 2 : 1;
        return Buffer.from("");
      }
      if (r12 && isAgentProcessRead(command)) return r12GuestAnswer(command, agents > 0);
      if (command === PINNED_AGENT_PROCESS_QUERY) {
        // The set-up reads twice: after the deploy's stop, then after the ping.
        processReads += 1;
        const stage = processReads === 1 ? "agent-stopped" : "agent-unique";
        if (processRead?.at === stage) {
          if (processRead.as === "throws") throw new Error(`process read failed ${NOT_A_HASH}`);
          return `${NOT_A_HASH}\r\n`;
        }
        return agentProcessAnswer(agents);
      }
      if (command === TOKEN_READ) return failAt === "token" ? "" : `${TOKEN}\r\n`;
      throw new Error("unexpected guest command");
    },
    spawn(...args: unknown[]) {
      log.push(["spawn", ...args]);
      throw new Error("the preflight opens no Cua channel");
    },
    async sleep(ms: number) {
      log.push(["sleep", ms]);
    },
    log: (...args: unknown[]) => logLines.push(args.map(String).join(" ")),
  };
  const refuse = (name: string) => async () => {
    log.push([name]);
    throw new Error(`the preflight never calls ${name}`);
  };
  const client = {
    async ping() {
      log.push(["ping"]);
      if (failAt === "ping") throw new Error(`no pong ${TOKEN}`);
      if (guestAgent === "no-hash") return { backend: "windows" };
      if (guestAgent === "garbled") return { backend: "windows", agent_manifest: NOT_A_HASH };
      const stale = guestAgent === "stale" || failAt === "agent-identity";
      return {
        backend: "windows",
        agent_manifest: stale ? STALE_AGENT_MANIFEST : (deployed ?? STALE_AGENT_MANIFEST),
      };
    },
    launch: refuse("launch"),
    unoEval: refuse("unoEval"),
    kill: refuse("kill"),
    writeFile: refuse("writeFile"),
    readFile: refuse("readFile"),
  } as unknown as C1PlanAgent;
  const transport: C1GuestTransport = {
    newTunnel(opts) {
      log.push(["newTunnel", { ...opts }]);
      return {
        async start() {
          log.push(["tunnel.start"]);
          if (failAt === "tunnel") throw new Error("tunnel refused");
        },
        async stop() {
          log.push(["tunnel.stop"]);
        },
      } as never;
    },
    overTunnel(_tunnel, config) {
      tokens.push(config.token);
      log.push(["overTunnel"]);
      return client;
    },
  };
  const guest = c1ShellGuest({ shell, transport });
  return { guest, log, logLines, tokens, vssh };
}

async function preflight(_ws: Workspace, args: readonly string[], live?: PlanRunLive) {
  let out = "";
  let err = "";
  const code = await planRunMain(
    ["preflight", ...args],
    { out: (t) => (out += t), err: (t) => (err += t) },
    {},
    live,
  );
  return { code, out, err, doc: out.startsWith("{") ? JSON.parse(out) : null };
}

const okArgs = (ws: Workspace) => ["--guest-vm", ws.vmDir, "--evidence-root", ws.evidenceRoot];

/** The full guest call sequence of a set-up that reaches the ping. */
function readySequence(vssh: string, sshConfig: string): unknown[][] {
  return [
    ["sleep", 2000],
    ["execFileSync", vssh, [DRIVER], { encoding: "utf8", timeout: 150_000 }],
    // #1354: the agent in the run's checkout, deployed before it is started.
    [
      "execFileSync",
      "bash",
      [DEPLOY_SCRIPT, "--agent-only", AGENT_DIR, sshConfig],
      { stdio: ["ignore", "ignore", "inherit"], timeout: 300_000 },
    ],
    // #1365: no agent left after the deploy's stop; the agent started with no window.
    ["execFileSync", vssh, [PINNED_AGENT_PROCESS_QUERY], { encoding: "utf8", timeout: 150_000 }],
    ["execFileSync", vssh, [PINNED_AGENT_START], { stdio: "ignore", timeout: 150_000 }],
    ["sleep", 1000],
    ["execFileSync", vssh, [TOKEN_READ], { encoding: "utf8", timeout: 150_000 }],
    ["newTunnel", { configFile: sshConfig }],
    ["tunnel.start"],
    ["overTunnel"],
    ["ping"],
    // #1365: exactly one agent on the port.
    ["execFileSync", vssh, [PINNED_AGENT_PROCESS_QUERY], { encoding: "utf8", timeout: 150_000 }],
    ["tunnel.stop"],
  ];
}

describe("myco plan preflight: the guest end of plan run --live, with no plan, key or step", () => {
  it("a ready guest: exit 0, every stage passed, the run's set-up call for call, then the tunnel closed", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir);
    const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
    expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.READY);
    expect(r.code).toBe(0);
    expect(r.doc).toEqual({
      schema: PREFLIGHT_RESULT_SCHEMA,
      exit: { code: 0, name: "READY" },
      passed: [...C1_PREFLIGHT_STAGES],
      failed: null,
      agent: { expected: AT_COMMIT, reported: AT_COMMIT, match: true },
    });
    expect(C1_PREFLIGHT_STAGES).toEqual([
      "driver",
      "agent-deploy",
      "agent-stopped",
      "agent-start",
      "token",
      "tunnel",
      "ping",
      "agent-unique",
      "agent-identity",
    ]);
    expect(r.err).toBe("myco plan preflight: READY (exit 0)\n");
    expect(host.log).toEqual(readySequence(host.vssh, join(ws.vmDir, "ssh_config")));
    // The token went to the agent client only.
    expect(host.tokens).toEqual([TOKEN]);
  });

  it("runs the run's own set-up, call for call: the run's first connect makes the same calls up to the ping", async () => {
    const ws = workspace();
    const viaPreflight = fakeGuest(ws.vmDir);
    await viaPreflight.guest.preflight(ws.vmDir);
    const viaRun = fakeGuest(ws.vmDir);
    // A step whose working copy is missing on the host: the run opens the agent, then refuses.
    await expect(
      viaRun.guest.connect({
        runId: "r",
        stepId: "s",
        guestDir: "C:\\myco\\plan-runs\\r\\",
        guestStateFile: "C:\\myco\\plan-runs\\r\\a.csv",
        stateFile: "a.csv",
        hostStateFile: join(ws.work, "missing.csv"),
        guestVm: ws.vmDir,
      }),
      // Was: the RealAgentRefused text "working copy". A set-up stage now fails with its closed
      // harness code only (#1224 c1-live-001-r2; CLAUDE.md section 6).
    ).rejects.toThrow(/^guest-setup-working-copy$/);
    await viaRun.guest.close();
    expect(viaPreflight.log).toEqual(viaRun.log);
    expect(viaPreflight.logLines).toEqual(viaRun.logLines);
  });

  for (const [at, index] of C1_PREFLIGHT_STAGES.map((s, i) => [s, i] as const)) {
    // #1224 c1-live-001-r2: was exit 8 (AGENT_FAILED's number). A guest that is not ready is a
    // harness fault and no agent runs here, so it is HARNESS_HALT's 11, as `run` now exits.
    it(`a failed stage ends the preflight; no later stage runs (${at}): exit 11, the stage named`, async () => {
      const ws = workspace();
      const host = fakeGuest(ws.vmDir, at);
      const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
      expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.GUEST_NOT_READY);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.code).not.toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      // #1354: the agent hash in the run's checkout is known from agent-deploy on; a hash is
      // reported only by an agent that answered the ping (here a stale one).
      const stage = (name: (typeof C1_PREFLIGHT_STAGES)[number]) =>
        C1_PREFLIGHT_STAGES.indexOf(name);
      expect(r.doc).toEqual({
        schema: PREFLIGHT_RESULT_SCHEMA,
        exit: { code: 11, name: "GUEST_NOT_READY" },
        passed: C1_PREFLIGHT_STAGES.slice(0, index),
        failed: at,
        agent:
          index < stage("agent-deploy")
            ? null
            : {
                expected: AT_COMMIT,
                reported: at === "agent-identity" ? STALE_AGENT_MANIFEST : null,
                match: false,
              },
      });
      // Reports the stage, never the error text.
      expect(r.err).toBe(`myco plan preflight: GUEST_NOT_READY at ${at} (exit 11)\n`);
      const calls = host.log.map((c) => c[0]);
      if (index < stage("tunnel")) expect(calls).not.toContain("newTunnel");
      if (index < stage("ping")) expect(calls).not.toContain("ping");
      if (index < stage("token"))
        expect(host.log.some((c) => String(c[2]).includes("Get-Content"))).toBe(false);
      if (index < stage("agent-start"))
        expect(host.log.some((c) => String(c[2]).includes("& powershell"))).toBe(false);
      if (index < stage("agent-deploy")) expect(host.log.some((c) => c[1] === "bash")).toBe(false);
      // Closes the tunnel it opened, ready or not.
      expect(calls.filter((c) => c === "tunnel.stop")).toHaveLength(
        index >= stage("tunnel") ? 1 : 0,
      );
      if (index >= stage("tunnel")) expect(calls.at(-1)).toBe("tunnel.stop");
    });
  }

  it("the token is never printed: not on stdout, stderr or a guest log line, ready or failing", async () => {
    for (const at of [undefined, "agent-start", "ping"] as const) {
      const ws = workspace();
      const host = fakeGuest(ws.vmDir, at);
      const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
      for (const text of [r.out, r.err, ...host.logLines]) expect(text).not.toContain(TOKEN);
    }
  });

  it("writes no guest file through the agent (#1354: the deploy writes the deploy helper and the agent package) and opens no Cua channel, and leaves the evidence root as it was", async () => {
    const ws = workspace();
    const before = readdirSync(ws.evidenceRoot, { recursive: true }).sort();
    const host = fakeGuest(ws.vmDir);
    const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
    expect(r.code).toBe(0);
    const calls = host.log.map((c) => c[0]);
    for (const never of ["spawn", "launch", "unoEval", "kill", "writeFile", "readFile"])
      expect(calls).not.toContain(never);
    expect(readdirSync(ws.evidenceRoot, { recursive: true }).sort()).toEqual(before);
  });
});

describe("#1365 (c1-live-001-r11): the preflight starts the agent with no window and checks it is the only one", () => {
  it("REPRO: a clean start sends the no-window start and finds one agent: READY (main: the console python.exe start)", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir);
    const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
    expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.READY);
    const commands = host.log.map((c) => (Array.isArray(c[2]) ? String(c[2][0]) : ""));
    expect(commands.filter((c) => c.startsWith("& powershell"))).toEqual([PINNED_AGENT_START]);
    expect(commands.filter((c) => c === PINNED_AGENT_PROCESS_QUERY)).toHaveLength(2);
  });

  it.each([1, 2])(
    "REPRO: %i stale agent(s) left after the deploy's stop: GUEST_NOT_READY at agent-stopped, exit 11, no agent started (main: READY)",
    async (survivors) => {
      const ws = workspace();
      const host = fakeGuest(ws.vmDir, "agent-stopped", "deployed", survivors);
      const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
      expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.GUEST_NOT_READY);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.doc.failed).toBe("agent-stopped");
      expect(r.doc.passed).toEqual(["driver", "agent-deploy"]);
      expect(r.err).toBe("myco plan preflight: GUEST_NOT_READY at agent-stopped (exit 11)\n");
      expect(host.log.some((c) => String(c[2]).includes("& powershell"))).toBe(false);
      expect(host.tokens).toEqual([]);
    },
  );

  it("REPRO: two agents on the port after the start: GUEST_NOT_READY at agent-unique, exit 11, before the identity check (main: READY)", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir, "agent-unique");
    const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
    expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.GUEST_NOT_READY);
    expect(r.doc.failed).toBe("agent-unique");
    expect(r.doc.agent).toEqual({ expected: AT_COMMIT, reported: null, match: false });
    expect(r.err).toBe("myco plan preflight: GUEST_NOT_READY at agent-unique (exit 11)\n");
    // The tunnel it opened is closed.
    expect(host.log.at(-1)).toEqual(["tunnel.stop"]);
  });

  // #1392 (C1 r12): the agent's python-core child quotes every argument (`"-m" "myco_agent"`).
  it("REPRO (#1392): r12's guest, stub 3976 and its quoted child 4152 listening: READY, past agent-unique (main: GUEST_NOT_READY at agent-unique)", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir, undefined, "deployed", 1, undefined, true);
    const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
    expect(r.err).toBe("myco plan preflight: READY (exit 0)\n");
    expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.READY);
    expect(r.doc).toEqual({
      schema: PREFLIGHT_RESULT_SCHEMA,
      exit: { code: 0, name: "READY" },
      passed: [...C1_PREFLIGHT_STAGES],
      failed: null,
      agent: { expected: AT_COMMIT, reported: AT_COMMIT, match: true },
    });
    // The same set-up, call for call, as any ready guest: two process reads, the pinned one.
    expect(host.log).toEqual(readySequence(host.vssh, join(ws.vmDir, "ssh_config")));
    expect(
      host.log.filter((c) => isAgentProcessRead(String((c[2] as string[] | undefined)?.[0]))),
    ).toHaveLength(2);
  });

  // #1367 round 1, B1 (mutant M22): a process read that fails, at either stage, fails it closed.
  it.each([
    ["throws", "fails"],
    ["garbled", "answers something that is not the read"],
  ] as const)(
    "fail closed (round 1, B1): the read after the deploy's stop %s (%s): GUEST_NOT_READY at agent-stopped, exit 11, no agent started; its text never leaks",
    async (as, _what) => {
      const ws = workspace();
      const host = fakeGuest(ws.vmDir, undefined, "deployed", 1, { at: "agent-stopped", as });
      const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
      expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.GUEST_NOT_READY);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.doc.failed).toBe("agent-stopped");
      expect(r.doc.passed).toEqual(["driver", "agent-deploy"]);
      expect(r.err).toBe("myco plan preflight: GUEST_NOT_READY at agent-stopped (exit 11)\n");
      expect(host.log.some((c) => String(c[2]).includes("& powershell"))).toBe(false);
      expect(host.tokens).toEqual([]);
      for (const text of [r.out, r.err, ...host.logLines])
        expect(text).not.toContain("secret-path");
    },
  );

  it.each([
    ["throws", "fails"],
    ["garbled", "answers something that is not the read"],
  ] as const)(
    "fail closed (round 1, B1): only the read after the ping %s (%s): GUEST_NOT_READY at agent-unique, exit 11, before the identity check; its text never leaks",
    async (as, _what) => {
      const ws = workspace();
      const host = fakeGuest(ws.vmDir, undefined, "deployed", 1, { at: "agent-unique", as });
      const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
      expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.GUEST_NOT_READY);
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.doc.failed).toBe("agent-unique");
      expect(r.doc.passed).toEqual([
        "driver",
        "agent-deploy",
        "agent-stopped",
        "agent-start",
        "token",
        "tunnel",
        "ping",
      ]);
      expect(r.doc.agent).toEqual({ expected: AT_COMMIT, reported: null, match: false });
      expect(r.err).toBe("myco plan preflight: GUEST_NOT_READY at agent-unique (exit 11)\n");
      expect(host.log.at(-1)).toEqual(["tunnel.stop"]);
      for (const text of [r.out, r.err, ...host.logLines])
        expect(text).not.toContain("secret-path");
    },
  );
});

describe("#1354 (c1-live-001-r9): the preflight checks the guest runs the myco-agent in the run's checkout", () => {
  it("REPRO: an agent whose code differs from the run's checkout fails the preflight at agent-identity, exit 11, both hashes printed (main: READY)", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir, undefined, "stale");
    const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
    expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.GUEST_NOT_READY);
    expect(r.doc.failed).toBe("agent-identity");
    expect(r.doc.passed).toContain("ping");
    expect(r.doc.agent).toEqual({
      expected: AT_COMMIT,
      reported: STALE_AGENT_MANIFEST,
      match: false,
    });
    expect(r.err).toBe("myco plan preflight: GUEST_NOT_READY at agent-identity (exit 11)\n");
    expect(host.log.at(-1)).toEqual(["tunnel.stop"]);
  });

  it("the snapshot's stale agent, replaced by the deploy in the run's checkout: READY, the hashes match", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir);
    const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
    expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.READY);
    expect(r.doc.agent).toEqual({ expected: AT_COMMIT, reported: AT_COMMIT, match: true });
  });

  it.each([
    ["no-hash", "an agent that reports no hash"],
    ["garbled", "an agent that answers a value that is not a hash"],
  ] as const)(
    "%s: %s: agent-identity, exit 11, none reported; its answer never reaches the output or log",
    async (guestAgent, _what) => {
      const ws = workspace();
      const host = fakeGuest(ws.vmDir, undefined, guestAgent);
      const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
      expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.GUEST_NOT_READY);
      expect(r.doc.failed).toBe("agent-identity");
      expect(r.doc.passed).toContain("ping");
      expect(r.doc.agent).toEqual({ expected: AT_COMMIT, reported: null, match: false });
      for (const text of [JSON.stringify(r.doc), r.out, r.err, host.logLines.join("\n")])
        expect(text).not.toContain("secret-path");
    },
  );

  it("a deploy that fails: agent-deploy, the agent never started, nothing reported", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir, "agent-deploy");
    const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
    expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.GUEST_NOT_READY);
    expect(r.doc.failed).toBe("agent-deploy");
    expect(r.doc.agent).toEqual({ expected: AT_COMMIT, reported: null, match: false });
    expect(host.log.some((c) => String(c[2]).includes("& powershell"))).toBe(false);
    expect(r.out + r.err).not.toContain(TOKEN);
  });

  it("an agent that never answers: ping, none reported", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir, "ping");
    const r = await preflight(ws, okArgs(ws), { preflight: host.guest.preflight });
    expect(r.doc.failed).toBe("ping");
    expect(r.doc.agent).toEqual({ expected: AT_COMMIT, reported: null, match: false });
  });
});

describe("myco plan preflight: usage (exit 3) reaches no guest", () => {
  const cases: [string, (ws: Workspace) => string[], string][] = [
    ["no --guest-vm", (ws) => ["--evidence-root", ws.evidenceRoot], "--guest-vm is required"],
    ["no --evidence-root", (ws) => ["--guest-vm", ws.vmDir], "--evidence-root is required"],
    ["--guest-vm twice", (ws) => [...okArgs(ws), "--guest-vm", ws.vmDir], "--guest-vm given twice"],
    [
      "a relative --guest-vm",
      (ws) => ["--guest-vm", "vm", "--evidence-root", ws.evidenceRoot],
      "--guest-vm must be an absolute path",
    ],
    [
      "an array-wrapped --guest-vm",
      (ws) => ["--guest-vm", `["${ws.vmDir}"]`, "--evidence-root", ws.evidenceRoot],
      "--guest-vm must be one plain absolute path, not an array, object or quoted value",
    ],
    [
      "a --guest-vm without ssh_config",
      (ws) => ["--guest-vm", join(ws.vmDir, "scripts"), "--evidence-root", ws.evidenceRoot],
      "--guest-vm must hold scripts/vssh and ssh_config as regular files",
    ],
    [
      "a --guest-vm inside the evidence root",
      (ws) => ["--guest-vm", ws.evidenceRoot, "--evidence-root", ws.evidenceRoot],
      "--guest-vm must be outside the evidence root",
    ],
    [
      "an --evidence-root that is not a directory",
      (ws) => ["--guest-vm", ws.vmDir, "--evidence-root", join(ws.vmDir, "ssh_config")],
      "--evidence-root is not a directory",
    ],
    [
      "an unknown argument",
      (ws) => [...okArgs(ws), "extra"],
      "an unknown option or argument was given",
    ],
    [
      "a flag with no value",
      (ws) => [...okArgs(ws).slice(0, 3), "--evidence-root"],
      "--evidence-root needs a value",
    ],
  ];
  for (const [name, args, message] of cases) {
    it(`${name}: exit 3 with the usage text, no guest call`, async () => {
      const ws = workspace();
      const host = fakeGuest(ws.vmDir);
      const r = await preflight(ws, args(ws), { preflight: host.guest.preflight });
      expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.USAGE);
      expect(r.out).toBe("");
      expect(r.err).toBe(`myco plan preflight: ${message}\n${PLAN_PREFLIGHT_USAGE}`);
      expect(host.log).toEqual([]);
    });
  }

  it("refuses every run and propose flag: no key, plan, approval or policy is ever read", async () => {
    const ws = workspace();
    const secrets = join(ws.work, "secrets", "anthropic.env");
    const flags: [string, string | null][] = [
      ["--secrets-file", secrets],
      ["--spend-cap-usd", "1"],
      ["--policy-config", secrets],
      ["--live", null],
      ["--plan", secrets],
      ["--recorded", secrets],
      ["--approve-all", null],
      ["--approvals", secrets],
      ["--run", "r"],
      ["--trace", join(ws.work, "t.json")],
      ["--first-run", null],
      ["--agent", "real"],
      ["--model", "claude-sonnet-5-5"],
      ["--goal", "g"],
      ["--out", join(ws.work, "o.json")],
    ];
    for (const [flag, value] of flags) {
      const host = fakeGuest(ws.vmDir);
      const r = await preflight(ws, [...okArgs(ws), flag, ...(value === null ? [] : [value])], {
        preflight: host.guest.preflight,
      });
      expect(r.code).toBe(3);
      expect(r.err).toBe(
        `myco plan preflight: ${flag} does not go with myco plan preflight\n${PLAN_PREFLIGHT_USAGE}`,
      );
      expect(host.log).toEqual([]);
    }
  });

  it("--help prints the usage on stdout and exits 3", async () => {
    const ws = workspace();
    const r = await preflight(ws, ["--help"]);
    expect(r.code).toBe(3);
    expect(r.out).toBe(PLAN_PREFLIGHT_USAGE);
    expect(r.err).toBe("");
  });

  it("no guest connection handed in: exit 3, nothing reached", async () => {
    const ws = workspace();
    const r = await preflight(ws, okArgs(ws));
    expect(r.code).toBe(3);
    expect(r.err).toBe(
      `myco plan preflight: no guest connection was handed in; nothing was checked\n${PLAN_PREFLIGHT_USAGE}`,
    );
  });

  it("run's usage names the third subcommand", async () => {
    let err = "";
    const code = await planRunMain(["nope"], { out: () => {}, err: (t) => (err += t) });
    expect(code).toBe(3);
    expect(err.split("\n")[0]).toBe("myco plan run: the subcommands are: run, propose, preflight");
  });
});

describe("myco plan preflight from the process entry", () => {
  it("a seam that throws unexpectedly: exit 9 with fixed text through planRunProcess", async () => {
    const ws = workspace();
    let stderr = "";
    const proc: Parameters<typeof planRunProcess>[1] = {
      stdout: { write: () => true } as unknown as NodeJS.WritableStream,
      stderr: {
        write(t: string) {
          stderr += t;
          return true;
        },
      } as unknown as NodeJS.WritableStream,
    };
    await planRunProcess(["preflight", ...okArgs(ws)], proc, {
      preflight: async () => {
        throw new Error(`boom ${TOKEN}`);
      },
    });
    expect(proc.exitCode).toBe(PLAN_RUN_EXIT.FAILED);
    expect(stderr).toBe(PLAN_RUN_FAILED_TEXT);
  });

  it("the spawned entry script with a refused --guest-vm: exit 3, no ssh or vssh ever ran", () => {
    const ws = workspace();
    const bin = join(ws.work, "bin");
    put(bin, "ssh", `#!/bin/sh\necho ssh >> "${ws.marker}"\nexit 99\n`);
    chmodSync(join(bin, "ssh"), 0o755);
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(REPO, "scripts", "myco-plan.ts"),
        "preflight",
        "--guest-vm",
        ws.evidenceRoot,
        "--evidence-root",
        ws.evidenceRoot,
      ],
      {
        cwd: REPO,
        encoding: "utf8",
        timeout: 30_000,
        env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: ws.work },
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(3);
    expect(child.stderr).toBe(
      `myco plan preflight: --guest-vm must be outside the evidence root\n${PLAN_PREFLIGHT_USAGE}`,
    );
    expect(existsSync(ws.marker)).toBe(false);
  }, 30_000);
});

describe("#1321 item 3: opt-in --probe-subscription on myco plan preflight", () => {
  const SECRET_VALUE = "dummy-env-secret-value-must-never-leak";
  const REPLY_CANARY = "SECRET_PROBE_REPLY_CANARY_987654";
  const CLEAN_ENV: Record<string, string> = {
    HOME: "/home/operator",
    PATH: "/usr/bin",
    LANG: "C.UTF-8",
    MYCO_AGENT_TOKEN: TOKEN,
    UNRELATED_SECRET: SECRET_VALUE,
  };

  function makeWorkdirs() {
    const made: string[] = [];
    const removed: string[] = [];
    return {
      made,
      removed,
      workdir: {
        make: () => {
          const dir = tempDir("myco-preflight-sub-cwd-");
          made.push(dir);
          return dir;
        },
        remove: (dir: string) => {
          removed.push(dir);
          rmSync(dir, { recursive: true, force: true });
        },
      },
    };
  }

  function subSeam(
    claude: ReturnType<typeof fakeClaude>,
    env: Record<string, string | undefined> = CLEAN_ENV,
    dirs = makeWorkdirs(),
    extra: Partial<SubscriptionSeam> = {},
  ): SubscriptionSeam {
    return {
      spawn: claude.spawn,
      command: "claude",
      envNames: Object.keys(env),
      childEnv: childEnv(env, CHILD_ENV_ALLOWLIST),
      workdir: dirs.workdir,
      ...extra,
    };
  }

  it("plain preflight without --probe-subscription makes zero model calls and is byte-for-byte unchanged even when a subscription seam is handed in", async () => {
    const ws = workspace();
    const hostPlain = fakeGuest(ws.vmDir);
    const plain = await preflight(ws, okArgs(ws), { preflight: hostPlain.guest.preflight });

    const wsWithSeam = workspace();
    const hostWithSeam = fakeGuest(wsWithSeam.vmDir);
    const claude = fakeClaude([okReply('{"claim":"failure"}')]);
    const dirs = makeWorkdirs();
    // Even with an API-key env var in the unused subscription seam, plain preflight ignores it.
    const withSeam = await preflight(wsWithSeam, okArgs(wsWithSeam), {
      preflight: hostWithSeam.guest.preflight,
      subscription: subSeam(claude, { ...CLEAN_ENV, ANTHROPIC_API_KEY: SECRET_VALUE }, dirs),
    });

    expect(withSeam.code).toBe(0);
    expect(withSeam.out).toBe(plain.out);
    expect(withSeam.err).toBe(plain.err);
    expect(withSeam.doc).not.toHaveProperty("subscription");
    expect(withSeam.doc.passed).toEqual([...C1_PREFLIGHT_STAGES]);
    expect(claude.calls).toEqual([]);
    expect(dirs.made).toEqual([]);
  });

  it("--probe-subscription happy path: verifies env, guest, apiKeySource none and LIVE_MODEL; removes workdir; never leaks secrets or reply text", async () => {
    for (const replyText of ['{"claim":"failure"}', `OK ${REPLY_CANARY}`]) {
      const ws = workspace();
      const host = fakeGuest(ws.vmDir);
      const claude = fakeClaude([okReply(replyText)]);
      const dirs = makeWorkdirs();
      const r = await preflight(ws, [...okArgs(ws), "--probe-subscription"], {
        preflight: host.guest.preflight,
        subscription: subSeam(claude, CLEAN_ENV, dirs),
      });
      expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.READY);
      expect(r.doc).toEqual({
        schema: PREFLIGHT_RESULT_SCHEMA,
        exit: { code: 0, name: "READY" },
        passed: [...C1_PREFLIGHT_STAGES, "subscription-probe"],
        failed: null,
        agent: { expected: AT_COMMIT, reported: AT_COMMIT, match: true },
        subscription: {
          ok: true,
          requestedModel: LIVE_MODEL,
          servedModels: [LIVE_MODEL],
          apiKeySource: "none",
          haltCode: null,
        },
      });
      expect(r.err).toBe("myco plan preflight: READY (exit 0)\n");
      expect(claude.calls).toHaveLength(1);
      expect(claude.calls[0]?.command).toBe("claude");
      expect(claude.calls[0]?.args).toEqual(PLANNER_ARGV);
      expect(claude.calls[0]?.env).toEqual({
        HOME: CLEAN_ENV.HOME,
        PATH: CLEAN_ENV.PATH,
        LANG: CLEAN_ENV.LANG,
        ...PLANNER_FIXED_ENV,
      });
      expect(dirs.made).toHaveLength(1);
      expect(dirs.removed).toEqual(dirs.made);
      expect(existsSync(dirs.made[0] as string)).toBe(false);
      for (const forbidden of [TOKEN, SECRET_VALUE, REPLY_CANARY, dirs.made[0] as string]) {
        expect(r.out).not.toContain(forbidden);
        expect(r.err).not.toContain(forbidden);
      }
    }
  });

  it.each(API_CREDENTIAL_NAMES)(
    "--probe-subscription with %s set in parent env: exit 11 api-key-path-configured, zero guest or claude calls, value never leaked",
    async (name) => {
      const ws = workspace();
      const host = fakeGuest(ws.vmDir);
      const claude = fakeClaude([okReply('{"claim":"failure"}')]);
      const dirs = makeWorkdirs();
      const r = await preflight(ws, [...okArgs(ws), "--probe-subscription"], {
        preflight: host.guest.preflight,
        subscription: subSeam(claude, { ...CLEAN_ENV, [name]: SECRET_VALUE }, dirs),
      });
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.doc).toEqual({
        schema: PREFLIGHT_RESULT_SCHEMA,
        exit: { code: 11, name: "SUBSCRIPTION_NOT_READY" },
        passed: [],
        failed: "subscription-probe",
        agent: null,
        subscription: {
          ok: false,
          requestedModel: LIVE_MODEL,
          servedModels: [],
          apiKeySource: null,
          haltCode: "api-key-path-configured",
        },
      });
      expect(r.err).toBe(
        "myco plan preflight: SUBSCRIPTION_NOT_READY at subscription-probe (api-key-path-configured) (exit 11)\n",
      );
      expect(host.log).toEqual([]);
      expect(claude.calls).toEqual([]);
      expect(dirs.made).toEqual([]);
      expect(r.out + r.err).not.toContain(SECRET_VALUE);
    },
  );

  it("--probe-subscription when guest fails and env is clean: exit 11 GUEST_NOT_READY, subscription null, zero claude calls", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir, "driver");
    const claude = fakeClaude([okReply('{"claim":"failure"}')]);
    const r = await preflight(ws, [...okArgs(ws), "--probe-subscription"], {
      preflight: host.guest.preflight,
      subscription: subSeam(claude),
    });
    expect(r.code).toBe(PLAN_PREFLIGHT_EXIT.GUEST_NOT_READY);
    expect(r.doc).toEqual({
      schema: PREFLIGHT_RESULT_SCHEMA,
      exit: { code: 11, name: "GUEST_NOT_READY" },
      passed: [],
      failed: "driver",
      agent: null,
      subscription: null,
    });
    expect(claude.calls).toEqual([]);
  });

  const probeHalts: readonly [
    string,
    { stdout: string; stderr?: string; code?: number | null },
    string,
    { apiKeySource: "none" | null; servedModels: string[] },
  ][] = [
    [
      "non-none apiKeySource ANTHROPIC_API_KEY",
      { stdout: stream(init({ apiKeySource: "ANTHROPIC_API_KEY" }), result(REPLY_CANARY)) },
      "planner-api-key-path",
      { apiKeySource: null, servedModels: [] },
    ],
    [
      "non-none apiKeySource apiKeyHelper",
      { stdout: stream(init({ apiKeySource: "apiKeyHelper" }), result(REPLY_CANARY)) },
      "planner-api-key-path",
      { apiKeySource: null, servedModels: [] },
    ],
    [
      "missing system/init (unknown auth source)",
      { stdout: stream(result(REPLY_CANARY)) },
      "planner-auth-source-unknown",
      { apiKeySource: null, servedModels: [] },
    ],
    [
      "system/init missing apiKeySource",
      {
        stdout: stream(
          { type: "system", subtype: "init", model: LIVE_MODEL },
          result(REPLY_CANARY),
        ),
      },
      "planner-auth-source-unknown",
      { apiKeySource: null, servedModels: [] },
    ],
    [
      "model mismatch on first system/init",
      { stdout: stream(init({ model: "claude-opus-5-5" }), result(REPLY_CANARY)) },
      "planner-model-mismatch",
      { apiKeySource: "none", servedModels: ["claude-opus-5-5"] },
    ],
    [
      "model mismatch on second system/init",
      {
        stdout: stream(
          init({ model: LIVE_MODEL }),
          init({ model: "claude-opus-5-5" }),
          result(REPLY_CANARY),
        ),
      },
      "planner-model-mismatch",
      { apiKeySource: "none", servedModels: ["claude-opus-5-5", LIVE_MODEL].sort() },
    ],
    [
      "model mismatch with free text / path (never recorded or leaked)",
      { stdout: stream(init({ model: "/secret/host/path free text" }), result(REPLY_CANARY)) },
      "planner-model-mismatch",
      { apiKeySource: "none", servedModels: [] },
    ],
    [
      "unparseable stream (transport error)",
      { stdout: `not json ${REPLY_CANARY}`, stderr: "/secret/stderr/path" },
      "planner-transport-error",
      { apiKeySource: null, servedModels: [] },
    ],
    [
      "unclassified error result",
      {
        stdout: stream(
          init(),
          result(REPLY_CANARY, { is_error: true, subtype: "error_during_execution" }),
        ),
        stderr: "/secret/stderr/path",
        code: 1,
      },
      "planner-error-result",
      { apiKeySource: null, servedModels: [] },
    ],
    [
      "auth 401",
      {
        stdout: stream(
          init(),
          result(REPLY_CANARY, {
            is_error: true,
            subtype: "error_during_execution",
            api_error_status: 401,
          }),
        ),
        code: 1,
      },
      "planner-auth",
      { apiKeySource: null, servedModels: [] },
    ],
    [
      "billing 402",
      {
        stdout: stream(
          init(),
          result(REPLY_CANARY, {
            is_error: true,
            subtype: "error_during_execution",
            api_error_status: 402,
          }),
        ),
        code: 1,
      },
      "planner-billing",
      { apiKeySource: null, servedModels: [] },
    ],
    [
      "usage quota",
      { stdout: stream(init(), result("5-hour limit reached ∙ resets 3pm")) },
      "planner-usage-limit",
      { apiKeySource: null, servedModels: [] },
    ],
    [
      "transient 429 (probe does not retry)",
      { stdout: "", stderr: "API Error: 429 Too Many Requests", code: 1 },
      "planner-rate-limit",
      { apiKeySource: null, servedModels: [] },
    ],
    [
      "model refusal",
      { stdout: stream(init(), result(REPLY_CANARY, { stop_reason: "refusal" })) },
      "planner-refusal",
      { apiKeySource: "none", servedModels: [LIVE_MODEL] },
    ],
  ];

  it.each(probeHalts)(
    "--probe-subscription halts fail-closed on %s: exit 11, no leaks",
    async (_label, bad, haltCode, expected) => {
      const ws = workspace();
      const host = fakeGuest(ws.vmDir);
      const claude = fakeClaude([bad]);
      const dirs = makeWorkdirs();
      const r = await preflight(ws, [...okArgs(ws), "--probe-subscription"], {
        preflight: host.guest.preflight,
        subscription: subSeam(claude, CLEAN_ENV, dirs),
      });
      expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
      expect(r.doc).toEqual({
        schema: PREFLIGHT_RESULT_SCHEMA,
        exit: { code: 11, name: "SUBSCRIPTION_NOT_READY" },
        passed: [...C1_PREFLIGHT_STAGES],
        failed: "subscription-probe",
        agent: { expected: AT_COMMIT, reported: AT_COMMIT, match: true },
        subscription: {
          ok: false,
          requestedModel: LIVE_MODEL,
          servedModels: expected.servedModels,
          apiKeySource: expected.apiKeySource,
          haltCode,
        },
      });
      expect(r.err).toBe(
        `myco plan preflight: SUBSCRIPTION_NOT_READY at subscription-probe (${haltCode}) (exit 11)\n`,
      );
      expect(claude.calls).toHaveLength(1);
      expect(dirs.removed).toEqual(dirs.made);
      for (const secret of [
        REPLY_CANARY,
        SECRET_VALUE,
        TOKEN,
        "/secret/host/path",
        "/secret/stderr/path",
      ]) {
        expect(r.out).not.toContain(secret);
        expect(r.err).not.toContain(secret);
      }
    },
  );

  it("--probe-subscription halts planner-timeout on a hung call, kills it and removes its workdir", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir);
    const claude = fakeClaude([{ stdout: "", hang: true }]);
    const dirs = makeWorkdirs();
    const r = await preflight(ws, [...okArgs(ws), "--probe-subscription"], {
      preflight: host.guest.preflight,
      subscription: subSeam(claude, CLEAN_ENV, dirs, { callTimeoutMs: 5 }),
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.doc.subscription).toEqual({
      ok: false,
      requestedModel: LIVE_MODEL,
      servedModels: [],
      apiKeySource: null,
      haltCode: "planner-timeout",
    });
    expect(claude.signals).toContain("SIGTERM");
    expect(dirs.made).toHaveLength(1);
    expect(dirs.removed).toEqual(dirs.made);
  });

  it("--probe-subscription halts planner-spawn-failed when spawn throws", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir);
    const dirs = makeWorkdirs();
    const failingSpawn: SpawnFn = () => {
      throw new Error("ENOENT /secret/bin/claude");
    };
    const r = await preflight(ws, [...okArgs(ws), "--probe-subscription"], {
      preflight: host.guest.preflight,
      subscription: {
        spawn: failingSpawn,
        command: "claude",
        envNames: Object.keys(CLEAN_ENV),
        childEnv: childEnv(CLEAN_ENV, CHILD_ENV_ALLOWLIST),
        workdir: dirs.workdir,
      },
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(r.doc.subscription).toEqual({
      ok: false,
      requestedModel: LIVE_MODEL,
      servedModels: [],
      apiKeySource: null,
      haltCode: "planner-spawn-failed",
    });
    expect(r.out + r.err).not.toContain("/secret/bin/claude");
    expect(dirs.removed).toEqual(dirs.made);
  });

  it("usage errors (exit 3, nothing reached): duplicate --probe-subscription, unexpected values, missing or malformed seam", async () => {
    const ws = workspace();
    const host = fakeGuest(ws.vmDir);
    const claude = fakeClaude([okReply('{"claim":"failure"}')]);

    // Duplicate flag
    const dup = await preflight(
      ws,
      [...okArgs(ws), "--probe-subscription", "--probe-subscription"],
      {
        preflight: host.guest.preflight,
        subscription: subSeam(claude),
      },
    );
    expect(dup.code).toBe(PLAN_PREFLIGHT_EXIT.USAGE);
    expect(dup.out).toBe("");
    expect(dup.err).toBe(
      `myco plan preflight: --probe-subscription given twice\n${PLAN_PREFLIGHT_USAGE}`,
    );

    // Unexpected value (separate arg or =value)
    for (const extra of [["--probe-subscription", "true"], ["--probe-subscription=true"]]) {
      const badVal = await preflight(ws, [...okArgs(ws), ...extra], {
        preflight: host.guest.preflight,
        subscription: subSeam(claude),
      });
      expect(badVal.code).toBe(PLAN_PREFLIGHT_EXIT.USAGE);
      expect(badVal.out).toBe("");
    }

    // Missing subscription seam
    const noSeam = await preflight(ws, [...okArgs(ws), "--probe-subscription"], {
      preflight: host.guest.preflight,
    });
    expect(noSeam.code).toBe(PLAN_PREFLIGHT_EXIT.USAGE);
    expect(noSeam.out).toBe("");

    // Malformed subscription seam (non-allowlisted key in childEnv)
    const badSeam = await preflight(ws, [...okArgs(ws), "--probe-subscription"], {
      preflight: host.guest.preflight,
      subscription: {
        ...subSeam(claude),
        childEnv: { HOME: "/home/operator", MYCO_AGENT_TOKEN: TOKEN },
      },
    });
    expect(badSeam.code).toBe(PLAN_PREFLIGHT_EXIT.USAGE);
    expect(badSeam.out).toBe("");
    expect(badSeam.err).not.toContain(TOKEN);

    expect(host.log).toEqual([]);
    expect(claude.calls).toEqual([]);
  });

  it("refuses --probe-subscription on myco plan run and myco plan propose (exit 3)", async () => {
    const ws = workspace();
    let runErr = "";
    const runCode = await planRunMain(
      [
        "run",
        "--plan",
        join(ws.work, "p.json"),
        "--evidence-root",
        ws.evidenceRoot,
        "--run",
        "r1",
        "--agent",
        `scripted:${join(ws.work, "a.json")}`,
        "--approve-all",
        "--trace",
        join(ws.work, "t.json"),
        "--probe-subscription",
      ],
      { out: () => {}, err: (t) => (runErr += t) },
    );
    expect(runCode).toBe(PLAN_RUN_EXIT.USAGE);
    expect(runErr).toContain("--probe-subscription");

    let proposeErr = "";
    const proposeCode = await planRunMain(
      [
        "propose",
        "--goal",
        "g",
        "--out",
        join(ws.work, "o.json"),
        "--model",
        LIVE_MODEL,
        "--secrets-file",
        join(ws.work, "secrets", "anthropic.env"),
        "--spend-cap-usd",
        "1",
        "--probe-subscription",
      ],
      { out: () => {}, err: (t) => (proposeErr += t) },
    );
    expect(proposeCode).toBe(PLAN_RUN_EXIT.USAGE);
    expect(proposeErr).toContain("--probe-subscription");
  });

  it("the spawned entry script with --probe-subscription and ANTHROPIC_API_KEY set: exit 11 api-key-path-configured, neither claude nor vssh/ssh ever ran", () => {
    const ws = workspace();
    const bin = join(ws.work, "bin");
    put(bin, "ssh", `#!/bin/sh\necho ssh >> "${ws.marker}"\nexit 99\n`);
    put(bin, "claude", `#!/bin/sh\necho claude >> "${ws.marker}"\nexit 99\n`);
    chmodSync(join(bin, "ssh"), 0o755);
    chmodSync(join(bin, "claude"), 0o755);
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(REPO, "scripts", "myco-plan.ts"),
        "preflight",
        "--guest-vm",
        ws.vmDir,
        "--evidence-root",
        ws.evidenceRoot,
        "--probe-subscription",
      ],
      {
        cwd: REPO,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          HOME: ws.work,
          ANTHROPIC_API_KEY: SECRET_VALUE,
        },
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(PLAN_RUN_EXIT.HARNESS_HALT);
    expect(JSON.parse(child.stdout)).toEqual({
      schema: PREFLIGHT_RESULT_SCHEMA,
      exit: { code: 11, name: "SUBSCRIPTION_NOT_READY" },
      passed: [],
      failed: "subscription-probe",
      agent: null,
      subscription: {
        ok: false,
        requestedModel: LIVE_MODEL,
        servedModels: [],
        apiKeySource: null,
        haltCode: "api-key-path-configured",
      },
    });
    expect(child.stderr).toBe(
      "myco plan preflight: SUBSCRIPTION_NOT_READY at subscription-probe (api-key-path-configured) (exit 11)\n",
    );
    expect(child.stdout + child.stderr).not.toContain(SECRET_VALUE);
    expect(existsSync(ws.marker)).toBe(false);
  }, 30_000);

  it("docs/planner/plan-run.md documents --probe-subscription", () => {
    const doc = readFileSync(join(REPO, "docs", "planner", "plan-run.md"), "utf8");
    expect(doc).toContain("--probe-subscription");
  });
});
