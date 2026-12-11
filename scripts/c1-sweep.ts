// biome-ignore-all lint/suspicious/noConsole: CLI progress and fatal diagnostics go to the operator log.
import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { independentC1Judge } from "../src/baseline/c1-judge.ts";
import { RESET_SNAPSHOT } from "../src/baseline/c1-trial.ts";
import { createPlanner, SONNET } from "../src/baseline/planner.ts";
import { resolveAnthropicKey } from "../src/baseline/secret-file.ts";
import { runC1Sweep } from "../src/baseline/sweep.ts";
import { cleanupTrialGuest } from "../src/integration/guest-health.ts";
import { WindowsFixtureConverter } from "../src/integration/windows-fixture.ts";
import { AgentClient, SshTunnel } from "../src/win/agent-client.ts";
import { probeC1Driver } from "./c1-driver-preflight.ts";
import { createC1SweepPrepare } from "./c1-sweep-prepare.ts";
import { parseSpendCeiling } from "./spend-ceiling.ts";

async function main() {
  if (!process.argv.includes("--coordinator-go")) throw new Error("Coordinator GO required");
  // `--resume` continues an interrupted run instead of starting fresh. Positional
  // arg 2 stays the directory, so a resume is the SAME path plus the flag - which
  // is the point: the ledger lives there, and a resume that pointed somewhere
  // else would be a new run wearing a resume's name.
  const resume = process.argv.includes("--resume");
  // Adoption is its own flag rather than implied by --resume: resuming a ledger
  // that records no identity is a judgement call about paid data, and it must be
  // visible in the command that made it.
  const adoptIdentity = process.argv.includes("--adopt-identity");
  // `--accept-scored-cause refuted:step-budget` (repeatable). A scored cause the
  // operator has DIAGNOSED as a genuine agent failure; every row reproducing it is
  // then expected rather than a fault signature. Anything not accepted still
  // aborts the arm at its second occurrence.
  const acceptScoredCauses: string[] = [];
  for (let i = 0; i < process.argv.length; i += 1) {
    const arg = process.argv[i] ?? "";
    if (arg === "--accept-scored-cause") {
      const value = process.argv[i + 1];
      if (!value || value.trim().length === 0 || value.startsWith("--"))
        throw new Error(
          "--accept-scored-cause requires a verdict:reason value, e.g. refuted:step-budget",
        );
      acceptScoredCauses.push(value);
    } else if (arg.startsWith("--accept-scored-cause=")) {
      const value = arg.slice("--accept-scored-cause=".length);
      if (value.trim().length === 0)
        throw new Error(
          "--accept-scored-cause= needs a verdict:reason value, e.g. refuted:step-budget",
        );
      acceptScoredCauses.push(value);
    }
  }
  const directory =
    process.argv.slice(2).find((arg) => !arg.startsWith("--")) || "/tmp/baseline/c1";
  console.log(
    `=== ${resume ? "Resuming" : "Starting"} C1 Screenshot Baseline Sweep in ${directory} ===`,
  );

  // The per-trial guest preparation (VM reset, Cua driver check, myco-agent start and token
  // read, tunnel and ping, fixture conversion, Calc launch, window, UNO readiness, MCP channel,
  // judge). Moved to ./c1-sweep-prepare.ts unchanged (#1224 slice 5b-2), with the guest steps
  // in src/baseline/c1-guest.ts; test/baseline/c1-sweep-prepare.test.ts pins the sequence.
  // The per-command guest budget (C1_GUEST_TIMEOUT_MS, 150s) moved there with its reasoning.
  const sweep = createC1SweepPrepare({
    shell: {
      execFileSync,
      spawn,
      sleep,
      log: console.log,
      logError: console.error,
    },
    homedir: os.homedir,
    loadavg: os.loadavg,
    clock: () => performance.now(),
    now: Date.now,
    newTunnel: () => new SshTunnel(),
    overTunnel: (tunnel, config) => AgentClient.overTunnel(tunnel as SshTunnel, config),
    newConverter: (options) => new WindowsFixtureConverter(options),
    judge: independentC1Judge,
    cleanup: cleanupTrialGuest,
    probeDriver: probeC1Driver,
  });

  try {
    const planner = createPlanner(fetch, { ANTHROPIC_API_KEY: resolveAnthropicKey() });
    console.log("--> Planner type: Paid Claude Sonnet (claude-sonnet-5-5) [fail-closed]");

    // Prior spend and the remaining budget come from the environment, because
    // the ceiling is a property of the PROJECT, not of this directory's ledger.
    // Both are required together: a remaining budget without a stated prior spend
    // would be un-auditable, and prior spend without a remaining budget would let
    // the caller inherit a default that cannot be spent. Fail closed if either is
    // missing rather than defaulting to zero, which is how a fresh directory
    // silently got a full allowance it had already spent part of (arm-003d).
    const { priorSpendMicros, remainingMicros } = parseSpendCeiling(process.env);

    const report = await runC1Sweep({
      coordinatorGo: process.argv.includes("--coordinator-go"),
      directory,
      priorSpendMicros,
      armLimitMicros: remainingMicros,
      planner,
      prepare: sweep.prepare,
      resume,
      adoptIdentity,
      acceptScoredCauses,
      // The identity a resume is checked against. Recorded on a fresh run so a
      // later resume has something to compare, and asserted on a resume so a
      // different model or snapshot cannot extend someone else's run.
      identity: {
        model: planner.paid ? SONNET : "stub",
        snapshot: RESET_SNAPSHOT,
        planner: planner.paid ? "paid" : "stub",
      },
    });

    console.log("\n=== C1 SWEEP COMPLETE ===");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    sweep.stopTunnel();
  }
}

main().catch((err) => {
  console.error("FATAL C1 SWEEP ERROR:", err);
  process.exit(1);
});
