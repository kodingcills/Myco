/**
 * The C1 sweep's per-trial `prepare()` (#1224, Track V slice 5b-2), moved out of
 * `scripts/c1-sweep.ts` so its step sequence can be pinned against a fake. Behaviour is
 * unchanged: the same steps, commands, arguments, options, waits, retries and log lines, in the
 * same order. The guest steps it shares with `myco plan run --live` live in
 * `src/baseline/c1-guest.ts`; the VM reset and the power and load readings stay here (the plan
 * run does not reset the VM).
 *
 * `scripts/c1-sweep.ts` passes the real dependencies (`execFileSync`, `spawn`, `sleep`, the
 * console, `os`, `SshTunnel`, `AgentClient.overTunnel`, `WindowsFixtureConverter`,
 * `independentC1Judge`, `cleanupTrialGuest`, `probeC1Driver`).
 * `test/baseline/c1-sweep-prepare.test.ts` drives this factory with fakes and pins every call.
 */
import {
  C1_UNO_SOCKET,
  type C1GuestShell,
  c1GuestVm,
  c1SweepVmDir,
  calcDocumentState,
  cuaDriverPipeReachable,
  cuaMcpChannel,
  findCalcWindow,
  launchCalc,
  pingAgent,
  readAgentToken,
  startMycoAgent,
  waitUnoReady,
} from "../src/baseline/c1-guest.ts";
import type { independentC1Judge } from "../src/baseline/c1-judge.ts";
import type { PreparedC1, RESET_SNAPSHOT } from "../src/baseline/c1-trial.ts";
import type { runC1Sweep } from "../src/baseline/sweep.ts";
import type { cleanupTrialGuest } from "../src/integration/guest-health.ts";
import type { WindowsFixtureConverterOptions } from "../src/integration/windows-fixture.ts";
import { generateFixture } from "../src/tasks/fixture.ts";
import { groundTruth } from "../src/tasks/intent.ts";
import type { AgentClient, SshTunnel } from "../src/win/agent-client.ts";
import { persistedDiagnostic, type probeC1Driver } from "./c1-driver-preflight.ts";

export type SweepTarget = Parameters<Parameters<typeof runC1Sweep>[0]["prepare"]>[0];

/** What the sweep's converter is used for. */
export interface SweepConverter {
  convert(csv: Buffer): Promise<unknown>;
  readonly lastXlsxPath: string | null;
  readonly lastRunDir: string | null;
  readonly lastProfileDir: string | null;
}

export interface C1SweepDeps {
  readonly shell: C1GuestShell & { logError(...args: unknown[]): void };
  readonly homedir: () => string;
  readonly loadavg: () => number[];
  /** `performance.now`, for the reset time. */
  readonly clock: () => number;
  /** `Date.now`, for the UNO deadline. */
  readonly now: () => number;
  readonly newTunnel: () => Pick<SshTunnel, "start" | "stop">;
  readonly overTunnel: (
    tunnel: Pick<SshTunnel, "start" | "stop">,
    config: { token: string },
  ) => AgentClient;
  readonly newConverter: (options: WindowsFixtureConverterOptions) => SweepConverter;
  readonly judge: typeof independentC1Judge;
  readonly cleanup: typeof cleanupTrialGuest;
  readonly probeDriver: typeof probeC1Driver;
}

export function createC1SweepPrepare(deps: C1SweepDeps): {
  prepare(target: SweepTarget, snapshot: typeof RESET_SNAPSHOT): Promise<PreparedC1>;
  /** Stops the open tunnel, if any (the sweep's `finally`). */
  stopTunnel(): void;
} {
  const { shell } = deps;
  let activeTunnel: Pick<SshTunnel, "start" | "stop"> | undefined;

  async function prepare(
    target: SweepTarget,
    snapshot: typeof RESET_SNAPSHOT,
  ): Promise<PreparedC1> {
    const label = `[${target.index}]`;
    const vm = c1GuestVm(c1SweepVmDir(deps.homedir()));
    shell.log(
      `\n--- Preparing Trial ${target.index} (fixtureSeed: ${target.params.fixtureSeed}) ---`,
    );

    // 1. Health & power checks
    // Recorded, not enforced: power source is evidence, not a precondition
    // (Tiffany: never gate VM work on charger state).
    const acPower = shell.execFileSync("pmset", ["-g", "batt"]).toString().includes("AC Power");
    let caffeinate = false;
    try {
      caffeinate = shell.execFileSync("pgrep", ["caffeinate"]).toString().trim().length > 0;
    } catch {
      caffeinate = false;
    }
    const loadAvg1 = deps.loadavg()[0] ?? 0;

    // 2. Cold reset VM to snapshot
    shell.log(`${label} Resetting VM to ${snapshot}...`);
    const t0 = deps.clock();
    shell.execFileSync("bash", ["scripts/reset-trial-vm.sh", snapshot], { stdio: "inherit" });
    const resetMs = Math.round(deps.clock() - t0);
    shell.log(`${label} Reset complete in ${resetMs}ms`);

    // 3. Verify cua-driver status
    const pipeReachable = await cuaDriverPipeReachable(shell, vm);
    shell.log(`${label} Cua driver pipe reachable: ${pipeReachable}`);

    // 4. Start myco-agent in Session 1
    shell.log(`${label} Starting myco-agent in Session 1...`);
    startMycoAgent(shell, vm);
    const token = await readAgentToken(shell, vm);

    // 5. Connect AgentClient over tunnel
    if (activeTunnel) {
      try {
        activeTunnel.stop();
      } catch {}
      activeTunnel = undefined;
    }
    shell.log(`${label} Opening SSH tunnel for myco-agent...`);
    activeTunnel = deps.newTunnel();
    await activeTunnel.start();
    const client = deps.overTunnel(activeTunnel, { token });
    await pingAgent(client, shell, label);

    // 6. Convert fixture
    // Everything from here mutates the guest: convert writes nonce dirs and step
    // 7 launches Calc. A throw in between (no xlsx path, no Calc window, UNO
    // timeout) used to leave both behind - the same leak class fixed in
    // c1-trial.ts. Reaped on the way out so a failed prepare cannot contaminate
    // the trials that follow it.
    const runRoot = `C:\\myco\\runs\\${target.index}`;
    let converterRef: SweepConverter | undefined;
    try {
      shell.log(`${label} Converting fixture for seed: ${target.params.fixtureSeed}...`);
      const fixture = generateFixture(target.params.fixtureSeed);
      const converter = deps.newConverter({
        client,
        guestDir: runRoot,
        timeoutMs: 90_000,
      });
      converterRef = converter;
      await converter.convert(Buffer.from(fixture.csv, "utf8"));
      const xlsxPath = converter.lastXlsxPath;
      if (!xlsxPath) throw new Error("fixture convert produced no path");
      shell.log(`${label} Fixture converted: ${xlsxPath}`);

      // 7. Launch Calc on fixture with UNO accept socket 2002
      shell.log(`${label} Launching Calc on fixture with UNO accept socket 2002...`);
      const unoSocket = C1_UNO_SOCKET;
      await launchCalc(client, xlsxPath, unoSocket);

      // 8. Find Calc window in Cua
      shell.log(`${label} Finding Calc window in Cua...`);
      const windowInfo = await findCalcWindow(shell, vm, label);

      // 9. Wait for UNO readiness
      shell.log(`${label} Polling UNO socket readiness...`);
      const gt = groundTruth(target.params);
      await waitUnoReady(client, gt.cellRef, shell, label, deps.now, unoSocket);

      // 10. Wire connect, closeTransport, judge, audit
      const { connect, closeTransport } = cuaMcpChannel(shell, vm);

      const judgeAudit = deps.judge({
        client,
        socket: unoSocket,
        xlsxPath,
        params: target.params,
        documentState: calcDocumentState(shell, vm, windowInfo),
      });

      const { driver, diagnostic } = deps.probeDriver(windowInfo.pid, pipeReachable);
      shell.log(`C1 driver preflight: ${diagnostic}`);
      return {
        // Carry the cause into the row: a driver-unreachable verdict must name
        // its reason, or a too-tight timeout and a dead driver are the same
        // artifact. See DriverPrecondition.diagnostic.
        //
        // `classifySession` returns the sentinel `match` on success, and `match`
        // is not a cause. Persisting it would put `diagnostic: "match"` on every
        // healthy row and contradict the field's contract, so success records
        // nothing.
        driver: { ...driver, ...persistedDiagnostic(diagnostic) },
        resetMs,
        acPower,
        caffeinate,
        loadAvg1,
        window: windowInfo,
        connect,
        closeTransport,
        judge: judgeAudit.judge,
        audit: judgeAudit.audit,
      };
    } catch (error) {
      // Reap before propagating: a prepare that dies half-way otherwise hands
      // the next slot a live soffice and a stale nonce dir.
      if (converterRef || runRoot) {
        try {
          const tail = (path: string | null | undefined) =>
            path ? path.split(/[\\/]/).pop() : undefined;
          const cleanup = await deps.cleanup({
            client,
            runRoot,
            runDirName: tail(converterRef?.lastRunDir),
            profileDirName: tail(converterRef?.lastProfileDir),
          });
          shell.log(
            `${label} Reaped after failed prepare: killed=${JSON.stringify(cleanup.killed)} removed=${JSON.stringify(cleanup.removed)} residue=${JSON.stringify(cleanup.residue)}`,
          );
        } catch (reapError) {
          shell.logError(
            `${label} Reap failed:`,
            reapError instanceof Error ? reapError.message : reapError,
          );
        }
      }
      throw error;
    }
  }

  return {
    prepare,
    stopTunnel() {
      if (activeTunnel) {
        try {
          activeTunnel.stop();
        } catch {}
        activeTunnel = undefined;
      }
    },
  };
}
