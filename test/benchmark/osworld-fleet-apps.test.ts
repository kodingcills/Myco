/**
 * #1315: every program the R2 primary set needs launches in the built fleet image.
 *
 * Runs only against an image CI's `fleet image` job has just built from
 * src/benchmark/upstream/fleet (MYCO_FLEET_SMOKE_IMAGE); MYCO_FLEET_SMOKE_REQUIRED=1 makes a
 * missing image or docker a failure, never a skip. Without an image (local `pnpm test`) it skips.
 * Nothing live: no model, no task file, no network; one fresh container per probe, removed after.
 *
 * Claims proved, per probe of test/benchmark/fleet-apps-check.ts (the needs come from the R2
 * draft's primary set: related_apps, setup programs, setup-opened file types):
 *  - started as OSWorld's tasks start it, through the controller's own /setup routes, a window
 *    of that app appears within the probe's bound, and its process is alive and named as the app;
 *  - LibreOffice Calc, Writer and Impress still launch, and xdg-open still opens .xlsx, .ods,
 *    .docx and .pptx in them (no regression from the R1 image);
 *  - every execute and command step of the primary set's setup configs and postconfigs, sent in
 *    its task's own form (tar -cJ/-xJ, tar -z, zip -qr, unzip, mkdir -p, history, killall, diff,
 *    python -c pyautogui, libreoffice --convert-to), returns 0 and makes the expected files.
 * The fail-closed cases (missing app, hung launch, empty need list) are in fleet-apps.test.ts.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  coverage,
  type DesktopIO,
  primarySetNeeds,
  R2_APP_PROBES,
  runProbe,
} from "./fleet-apps-check.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const IMAGE = process.env.MYCO_FLEET_SMOKE_IMAGE ?? "";
const REQUIRED = process.env.MYCO_FLEET_SMOKE_REQUIRED === "1";
const READY_DEADLINE_S = 90;
const DOCKER_TIMEOUT_MS = 60_000;

const DRAFT = JSON.parse(
  readFileSync(join(ROOT, "docs/benchmark/upstream/r2-public-prereg-draft-v1.json"), "utf8"),
);
const COVERAGE = coverage(primarySetNeeds(DRAFT), R2_APP_PROBES);

const docker = (args: string[], timeoutMs = DOCKER_TIMEOUT_MS) => {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: timeoutMs });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

type Reply = { status: number; body: string };
const call = (
  url: string,
  method: "GET" | "POST",
  body: unknown,
  timeoutMs: number,
): Promise<Reply | null> =>
  new Promise((done) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(
      url,
      {
        method,
        timeout: timeoutMs,
        headers: data
          ? { "Content-Type": "application/json", "Content-Length": data.length }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", () => done(null));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => done(null));
    req.end(data);
  });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The controller routes of one container, as DesktopIO. */
const desktopIO = (base: string): DesktopIO => ({
  launch: async (command, shell, timeoutMs) =>
    (await call(`${base}/setup/launch`, "POST", { command, shell }, timeoutMs))?.status ?? null,
  execute: async (command, timeoutMs, shell = true) => {
    const r = await call(`${base}/setup/execute`, "POST", { command, shell }, timeoutMs);
    if (r === null) return null;
    try {
      const j = JSON.parse(r.body) as { returncode?: unknown; output?: unknown; error?: unknown };
      return {
        status: r.status,
        returncode: j.returncode,
        output: String(j.output ?? ""),
        error: String(j.error ?? ""),
      };
    } catch {
      return { status: r.status, returncode: null, output: "", error: r.body.slice(0, 300) };
    }
  },
  openFile: async (path, timeoutMs) =>
    (await call(`${base}/setup/open_file`, "POST", { path }, timeoutMs))?.status ?? null,
  now: () => Date.now(),
  sleep,
});

describe("R2 fleet apps: the needs come from the draft's primary set (#1315)", () => {
  it("every need of the primary set has a probe, and no probe is empty", () => {
    expect(COVERAGE.problems).toEqual([]);
    expect(COVERAGE.probes.length).toBeGreaterThan(0);
  });
});

describe.runIf(Boolean(IMAGE) || REQUIRED)(
  "R2 fleet apps: each primary-set program launches in the built image (#1315)",
  () => {
    for (const probe of COVERAGE.probes) {
      it(
        `${probe.id} (${probe.covers.join(", ")}): ${
          probe.start.route === "run"
            ? "each step in its task's form returns 0 and makes the expected files"
            : "window and live process"
        } within ${probe.deadlineS} s`,
        async () => {
          expect(IMAGE, "MYCO_FLEET_SMOKE_IMAGE must name the image CI just built").not.toBe("");
          const name = `myco-fleet-apps-${probe.id}-${randomBytes(4).toString("hex")}`;
          // As myco_fleet_provider.py starts a desktop.
          const run = docker([
            "run",
            "-d",
            "--rm",
            "--name",
            name,
            "--memory=2g",
            "--shm-size=512m",
            "--label",
            "myco.fleet=ci-apps",
            "-p",
            "127.0.0.1::5000",
            IMAGE,
          ]);
          try {
            expect(run.status, run.stderr).toBe(0);
            const port = docker(["port", name, "5000/tcp"]).stdout.trim().split("\n")[0] ?? "";
            expect(port).toMatch(/^127\.0\.0\.1:\d+$/);
            const base = `http://${port}`;
            const t0 = Date.now();
            let ready = false;
            while (!ready && Date.now() - t0 < READY_DEADLINE_S * 1000) {
              const r = await call(`${base}/screenshot`, "GET", undefined, 10_000);
              ready = r !== null && r.status === 200;
              if (!ready) await sleep(1000);
            }
            expect(ready, `controller not ready within ${READY_DEADLINE_S} s`).toBe(true);
            const result = await runProbe(probe, desktopIO(base));
            process.stdout.write(`fleet app ${JSON.stringify(result)}\n`);
            expect(result.code, JSON.stringify(result)).toBe("OK");
            expect(result.ok).toBe(true);
          } finally {
            docker(["rm", "-f", name]);
          }
        },
        (probe.deadlineS + 150 + READY_DEADLINE_S + 60) * 1000,
      );
    }
  },
);
