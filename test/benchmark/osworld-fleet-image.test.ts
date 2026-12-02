/**
 * #1090: the fleet desktop image, built, starts OSWorld's controller. Before the fix every
 * container exited at `import pyautogui` (python3-xlib 0.15 refused to open the display without
 * ~/.Xauthority), so every R1 trial failed at env.reset before the agent acted.
 *
 * Runs only against an image CI's `fleet image` job has just built from
 * src/benchmark/upstream/fleet (MYCO_FLEET_SMOKE_IMAGE); MYCO_FLEET_SMOKE_REQUIRED=1 makes a
 * missing image or docker a failure, never a skip. Without an image (local `pnpm test`) it
 * skips. Nothing live runs: no model, no task, no OSWorld VM image; one container, removed after.
 *
 * Claims proved:
 *  - from `docker run`, the controller answers GET /screenshot with a 1920x1080 PNG and
 *    GET /accessibility with OSWorld's AT-SPI tree (a `desktop-frame` root) within
 *    CONTROLLER_DEADLINE_S, started as the myco-fleet provider starts it (ports on 127.0.0.1);
 *  - the provider's own readiness probe (PYAUTOGUI_PROBE: pyautogui and python-xlib open the
 *    display, through /execute as DesktopEnv runs actions) answers 1920x1080 with no
 *    python-xlib Xauthority warning in its output;
 *  - the image ships ~/.Xauthority empty, owned by `user`, mode 0600: no cookie is baked in;
 *  - in the running desktop the X server enforces the cookie: an X client with this container's
 *    ~/.Xauthority connects, one without it is refused.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const IMAGE = process.env.MYCO_FLEET_SMOKE_IMAGE ?? "";
const REQUIRED = process.env.MYCO_FLEET_SMOKE_REQUIRED === "1";
/** The stated time: from `docker run` to both routes answering. The issue's smoke gave up at 125 s. */
const CONTROLLER_DEADLINE_S = 90;
const DOCKER_TIMEOUT_MS = 60_000;
const NAME = `myco-fleet-smoke-${randomBytes(6).toString("hex")}`;

const docker = (args: string[], timeoutMs = DOCKER_TIMEOUT_MS) => {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: timeoutMs });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

type Reply = { status: number; type: string; body: Buffer };
const get = (url: string, timeoutMs: number): Promise<Reply | null> =>
  new Promise((done) => {
    const req = request(url, { method: "GET", timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        done({
          status: res.statusCode ?? 0,
          type: String(res.headers["content-type"] ?? ""),
          body: Buffer.concat(chunks),
        }),
      );
      res.on("error", () => done(null));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => done(null));
    req.end();
  });

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Width and height from a PNG's IHDR chunk, or null when the bytes are not a PNG. */
const pngSize = (b: Buffer) =>
  b.length >= 24 &&
  b.subarray(0, 8).equals(PNG_SIGNATURE) &&
  b.toString("latin1", 12, 16) === "IHDR"
    ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
    : null;
const screenshotOk = (r: Reply | null) =>
  r !== null && r.status === 200 && r.type.startsWith("image/png") && pngSize(r.body) !== null;
const accessibilityTree = (r: Reply | null): string | null => {
  if (r === null || r.status !== 200) return null;
  try {
    const at = (JSON.parse(r.body.toString("utf8")) as { AT?: unknown }).AT;
    return typeof at === "string" && at.startsWith("<desktop-frame") ? at : null;
  } catch {
    return null;
  }
};
const post = (url: string, body: unknown, timeoutMs: number): Promise<Reply | null> =>
  new Promise((done) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = request(
      url,
      {
        method: "POST",
        timeout: timeoutMs,
        headers: { "Content-Type": "application/json", "Content-Length": data.length },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          done({
            status: res.statusCode ?? 0,
            type: String(res.headers["content-type"] ?? ""),
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", () => done(null));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => done(null));
    req.end(data);
  });
/** myco_fleet_provider.py's PYAUTOGUI_PROBE, read from the provider itself so the two never drift. */
const PROVIDER_PROBE = (() => {
  const src = readFileSync(
    resolve(import.meta.dirname, "../../src/benchmark/upstream/fleet/myco_fleet_provider.py"),
    "utf8",
  );
  const m = src.match(/^PYAUTOGUI_PROBE = \(\n\s+"([^"\n]+)"\n\s+"([^"\n]+)"\n\)$/m);
  if (!m) throw new Error("PYAUTOGUI_PROBE not found in myco_fleet_provider.py");
  return `${m[1]}${m[2]}`;
})();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const running = () =>
  docker(["inspect", "-f", "{{.State.Running}}", NAME]).stdout.trim() === "true";
const logsTail = () => {
  const r = docker(["logs", "--tail", "40", NAME]);
  return `${r.stdout}${r.stderr}`;
};

describe.runIf(Boolean(IMAGE) || REQUIRED)(
  "fleet image: OSWorld's controller answers (#1090)",
  () => {
    let started = false;
    afterAll(() => {
      if (started) docker(["rm", "-f", NAME]);
    });

    // The first docker run exceeded Vitest's default 5 s in CI. Let Docker's timeout fire first.
    it(
      "the image ships ~/.Xauthority empty, owned by user, mode 0600 (no cookie baked in)",
      () => {
        expect(IMAGE, "MYCO_FLEET_SMOKE_IMAGE must name the image CI just built").not.toBe("");
        const r = docker([
          "run",
          "--rm",
          "--entrypoint",
          "stat",
          IMAGE,
          "-c",
          "%s:%U:%G:%a",
          "/home/user/.Xauthority",
        ]);
        expect(r.status, r.stderr).toBe(0);
        expect(r.stderr).toBe("");
        expect(r.stdout.trim()).toBe("0:user:user:600");
      },
      DOCKER_TIMEOUT_MS + 5_000,
    );

    it(
      `from docker run, GET /screenshot (1920x1080 PNG) and GET /accessibility (AT-SPI tree) answer within ${CONTROLLER_DEADLINE_S} s`,
      async () => {
        expect(IMAGE, "MYCO_FLEET_SMOKE_IMAGE must name the image CI just built").not.toBe("");
        // As myco_fleet_provider.py starts a desktop: detached, removed on stop, 2g, 512m shm,
        // the controller port on 127.0.0.1 only.
        const t0 = Date.now();
        const run = docker([
          "run",
          "-d",
          "--rm",
          "--name",
          NAME,
          "--memory=2g",
          "--shm-size=512m",
          "--label",
          "myco.fleet=ci-smoke",
          "-p",
          "127.0.0.1::5000",
          IMAGE,
        ]);
        started = run.status === 0;
        expect(run.status, run.stderr).toBe(0);
        const port = docker(["port", NAME, "5000/tcp"]).stdout.trim().split("\n")[0] ?? "";
        expect(port).toMatch(/^127\.0\.0\.1:\d+$/);
        const base = `http://${port}`;

        const deadline = t0 + CONTROLLER_DEADLINE_S * 1000;
        let shot: Reply | null = null;
        let tree: string | null = null;
        let screenshotErrors = 0;
        while (Date.now() < deadline && (shot === null || tree === null)) {
          // A container that exited (the pre-fix failure) fails at once, with its log, not by timeout.
          if (!running()) {
            expect.fail(
              `the desktop container exited ${Math.round((Date.now() - t0) / 1000)} s after docker run:\n${logsTail()}`,
            );
          }
          if (shot === null) {
            const r = await get(`${base}/screenshot`, 10_000);
            if (screenshotOk(r)) shot = r;
            // The server listens only after its imports, and X is up before it starts: a route that
            // raises three times in a row is broken, not starting. Fail at once, with the log.
            screenshotErrors = r !== null && r.status >= 500 ? screenshotErrors + 1 : 0;
            if (screenshotErrors >= 3) {
              expect.fail(
                `GET /screenshot answered ${r?.status} three times in a row:\n${logsTail()}`,
              );
            }
          }
          if (tree === null) {
            tree = accessibilityTree(await get(`${base}/accessibility`, 30_000));
          }
          if (shot === null || tree === null) await sleep(1000);
        }
        const elapsedS = (Date.now() - t0) / 1000;
        if (shot === null || tree === null) {
          expect.fail(
            `controller did not answer within ${CONTROLLER_DEADLINE_S} s (screenshot: ${shot !== null}, accessibility: ${tree !== null}):\n${logsTail()}`,
          );
        }
        process.stdout.write(
          `fleet image: /screenshot and /accessibility answered ${elapsedS.toFixed(1)} s after docker run\n`,
        );
        expect(elapsedS).toBeLessThanOrEqual(CONTROLLER_DEADLINE_S);
        expect(pngSize(shot.body)).toEqual({ width: 1920, height: 1080 });
        expect(tree).toMatch(/^<desktop-frame[\s>]/);
      },
      (CONTROLLER_DEADLINE_S + 60) * 1000,
    );

    it("the provider's own pyautogui readiness probe passes through /execute, with no Xauthority warning in its output", async () => {
      expect(started && running(), "needs the desktop the previous test started").toBe(true);
      const port = docker(["port", NAME, "5000/tcp"]).stdout.trim().split("\n")[0] ?? "";
      const reply = await post(
        `http://${port}/execute`,
        { command: ["python", "-c", PROVIDER_PROBE], shell: false },
        30_000,
      );
      expect(reply?.status).toBe(200);
      const result = JSON.parse(reply?.body.toString("utf8") ?? "{}") as {
        returncode?: unknown;
        output?: unknown;
      };
      expect(result.returncode, JSON.stringify(result)).toBe(0);
      expect(String(result.output)).toContain("MYCO_PYAUTOGUI_OK 1920x1080");
      // An empty or unmatched authority file makes python-xlib print a warning into every action's
      // output; this container's cookie must match.
      expect(String(result.output)).not.toMatch(/Xlib\.xauth/);
    });

    it("the X server enforces this container's cookie: a client with ~/.Xauthority connects, one without is refused", () => {
      expect(started && running(), "needs the desktop the previous test started").toBe(true);
      const withCookie = docker(["exec", NAME, "xdpyinfo", "-display", ":0"]);
      expect(withCookie.status, withCookie.stderr).toBe(0);
      const withoutCookie = docker([
        "exec",
        "-e",
        "XAUTHORITY=/nonexistent",
        "-e",
        "HOME=/nonexistent",
        NAME,
        "xdpyinfo",
        "-display",
        ":0",
      ]);
      expect(withoutCookie.status).not.toBe(0);
      expect(withoutCookie.stderr).toMatch(/unable to open display/i);
    });
  },
);
