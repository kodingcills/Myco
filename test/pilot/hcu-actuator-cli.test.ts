/**
 * #743 round 2, B2, end to end with the REAL actuator CLI (`scripts/myco-hcu.ts`): an `ssh` that
 * cannot be spawned at all (none on PATH: `spawn ssh ENOENT`) no longer crashes the actuator
 * with the record still `serving`. The spawn error closes the HCU session, the connect fails,
 * the agent sees codes only, the CLI records `lost` (connect) and exits 0.
 *
 * Round 1's repro: the first `screenshot` or `click` got no reply, the actuator died with exit 1
 * (an unhandled `error` event on the `ssh` child) and the record said `serving`. No SSH, no VM,
 * no network: PATH holds one empty directory.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { ACTUATOR_CODES, HCU_GUEST_COMMAND } from "../../src/pilot/hcu-actuator.ts";
import { readActuatorRecord } from "../../src/pilot/hcu-actuator-record.ts";
import { ROOT } from "./helpers.ts";

describe("#743 round 2, B2: the real actuator CLI with no ssh to spawn", () => {
  for (const first of ["screenshot", "click"] as const)
    it(`the first ${first} is answered with a code, the record says lost (connect), exit 0`, {
      timeout: 60_000,
    }, async () => {
      const root = mkdtempSync(join(tmpdir(), "hcu-cli-enoent-"));
      const bin = join(root, "empty-bin");
      const home = join(root, "home");
      const trialDir = join(root, "trial");
      for (const d of [bin, home, trialDir]) mkdirSync(d, { recursive: true });
      const tsx = pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
      const cli = nodeSpawn(
        process.execPath,
        [
          "--import",
          tsx,
          join(ROOT, "scripts", "myco-hcu.ts"),
          "mcp",
          "--hcu-command",
          HCU_GUEST_COMMAND,
        ],
        // Names only, no value from the harness: an empty PATH directory, so `ssh` is ENOENT.
        { cwd: trialDir, env: { PATH: bin, HOME: home }, stdio: ["pipe", "pipe", "ignore"] },
      );
      let stdout = "";
      const parsed = () =>
        stdout
          .split("\n")
          .filter((l) => l.trim() !== "")
          .map((l) => JSON.parse(l) as Record<string, unknown>);
      const exited = new Promise<number | null>((r) => cli.on("close", (code) => r(code)));
      // Settles on 3 replies OR on the actuator exiting first (a crash fails at once, not by
      // the test timeout).
      const replies = new Promise<Record<string, unknown>[]>((resolve) => {
        cli.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
          if (parsed().length >= 3) resolve(parsed());
        });
        void exited.then(() => resolve(parsed()));
      });
      const call = (id: number, name: string, args?: object) =>
        cli.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: args === undefined ? { name } : { name, arguments: args },
          })}\n`,
        );
      cli.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
      );
      if (first === "screenshot") call(2, "screenshot");
      else call(2, "click", { x: 1, y: 1 });
      call(3, "click", { x: 2, y: 2 });
      const got = await replies;
      cli.stdin.end();
      expect(await exited).toBe(0);
      expect(got).toHaveLength(3);
      for (const reply of got.slice(1))
        expect(
          (reply.result as { structuredContent?: unknown } | undefined)?.structuredContent,
        ).toEqual({ code: ACTUATOR_CODES.unavailable });
      expect(stdout).not.toMatch(/ENOENT|spawn/);
      expect(readActuatorRecord(trialDir)).toEqual({ state: "lost", cause: "connect" });
    });
});
