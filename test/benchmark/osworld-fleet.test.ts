/**
 * The Myco Linux fleet for the public R1 (lead rulings 2026-11-27 14:05Z, 14:37Z, 15:21Z; #741
 * round-1 verdict B1 a-c). MOCK, plumbing only: nothing here builds or starts the image, a
 * container or a VM. test/benchmark/osworld_fleet_check.py records what the provider, the UTM
 * reference provider and the parity harness did against fakes; every assertion is here.
 *
 * Claims proved:
 *  - the image definition has the accessibility stack (LibreOffice's GTK3 VCL plugin, the AT-SPI
 *    bus started before any LibreOffice, pyatspi) and OSWorld's action interface (PyAutoGUI and
 *    python3-xlib at upstream's pinned versions, hash-pinned), and runs OSWorld's own controller
 *    server at the pin, byte-verified and unmodified;
 *  - #1090: the image ships ~/.Xauthority empty and owned by user; start.sh writes a fresh cookie
 *    per container and starts Xvfb with it (still -nolisten tcp), XAUTHORITY names that one file
 *    everywhere, and XDG_SESSION_TYPE=x11 lets pyscreeze take the controller's screenshots
 *    (test/benchmark/osworld-fleet-image.test.ts shows the built image answering);
 *  - the provider refuses a desktop whose accessibility tree, pyautogui/python-xlib or
 *    screenshot is missing (a stand-in controller per failure), and a desktop is used only when
 *    all three answer; it refuses an image not pinned by digest and never downloads;
 *  - the provider files are pinned by SHA-256 in the harness stamp (pins.ts MYCO_FLEET);
 *  - the parity harness runs each pre-declared sequence through a DesktopEnv and records the
 *    score evaluate() returned, refuses the reference run without an approval link, and its
 *    records feed parity.ts, which passes only when every task matches.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { UpstreamTask } from "../../src/benchmark/upstream/import.ts";
import { sha256Hex } from "../../src/benchmark/upstream/import.ts";
import {
  assessParity,
  PARITY_RECORDING_UPDATE,
  type ParityRecord,
  type ParitySample,
  paritySampleProblems,
} from "../../src/benchmark/upstream/parity.ts";
import {
  MYCO_FLEET,
  OSWORLD_HARNESS,
  OSWORLD_HF_ASSETS,
  OSWORLD_PIN,
} from "../../src/benchmark/upstream/pins.ts";
import {
  PARITY_REFERENCE_MODES,
  parityReferenceMode,
  preregSha256,
  R1_CURRENT_PREREG,
} from "../../src/benchmark/upstream/prereg.ts";
import { OSWORLD_EVALUATE_GRADER } from "../../src/benchmark/upstream/r1-grade.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const FLEET = join(ROOT, "src/benchmark/upstream/fleet");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
/**
 * N3 (round 2): the image checks read the files' effective content only. Comment lines are
 * dropped (and trailing comments in the shell script), so a commented-out line never counts.
 */
const effective = (text: string, trailing: boolean) =>
  text
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .map((l) => (trailing ? l.replace(/\s+#.*$/, "") : l))
    .join("\n");
const DOCKERFILE = effective(read("src/benchmark/upstream/fleet/Dockerfile"), false);
const START = effective(read("src/benchmark/upstream/fleet/start.sh"), true);
/** The start.sh line that RUNS `command` (it begins the line), or -1: a neutralised line (`true cmd`, `: cmd`, `echo cmd`) never counts. */
const commandLine = (command: string) =>
  START.split("\n").findIndex((l) => l.trim().startsWith(command));
const REQS = read("src/benchmark/upstream/fleet/requirements-fleet.txt");
const OSW = process.env.MYCO_UPSTREAM_OSWORLD ?? "";
/** The reference hypervisor mode the current pre-registration registers (B1, round 2). */
const CURRENT_PREREG = JSON.parse(read(R1_CURRENT_PREREG));
const REGISTERED_MODE = parityReferenceMode(CURRENT_PREREG);
/** v3 registers UTM; assessments under it are what a UTM reference run would give. */
const V3_PREREG = JSON.parse(read("docs/benchmark/upstream/r1-public-prereg-v3.json"));
/** What the harness stamps into a QEMU-mode reference record. */
const QEMU_HV = {
  mode: "qemu",
  qemuVersion: "QEMU emulator version 11.1.3",
  imageDescriptorSha256: "d".repeat(64),
};
const REQUIRED = process.env.MYCO_UPSTREAM_REQUIRED === "1";
const hasPython = spawnSync("python3", ["--version"]).status === 0;
const work = mkdtempSync(join(tmpdir(), "myco-fleet-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** apt packages the desktop stage installs (the second `apt-get install`). */
const APT = (() => {
  const stage = DOCKERFILE.slice(DOCKERFILE.lastIndexOf("\nFROM "));
  const m = stage.match(/apt-get install -y --no-install-recommends([\s\S]*?)&&/);
  return new Set((m?.[1] ?? "").replace(/\\\n/g, " ").split(/\s+/).filter(Boolean));
})();

describe("fleet image definition: the a11y stack and OSWorld's action interface (14:37Z gaps 1 and 2)", () => {
  it("installs LibreOffice with its GTK3 VCL plugin and the AT-SPI stack, and selects the plugin", () => {
    for (const pkg of [
      "libreoffice-calc",
      "libreoffice-writer",
      "libreoffice-impress",
      "libreoffice-gtk3",
      "at-spi2-core",
      "libatk-adaptor",
      "libatk-bridge2.0-0",
      "python3-pyatspi",
      "gir1.2-atspi-2.0",
      "dbus",
      "dbus-x11",
      "xvfb",
      "openbox",
      "wmctrl",
      "xdotool",
      "python-is-python3",
      "ffmpeg",
    ])
      expect(APT.has(pkg), pkg).toBe(true);
    expect(DOCKERFILE).toMatch(/^\s+SAL_USE_VCLPLUGIN=gtk3 \\$/m);
    expect(DOCKERFILE).toMatch(/^\s+GTK_MODULES=gail:atk-bridge \\$/m);
    expect(DOCKERFILE).toMatch(/^\s+ACCESSIBILITY_ENABLED=1 \\$/m);
    // N3: nothing switches the bridge or the plugin off again, or picks another plugin.
    expect(DOCKERFILE).not.toMatch(/NO_AT_BRIDGE|GTK_A11Y|ACCESSIBILITY_ENABLED=0/);
    expect(DOCKERFILE.match(/SAL_USE_VCLPLUGIN=/g)).toHaveLength(1);
    expect(DOCKERFILE.match(/GTK_MODULES=/g)).toHaveLength(1);
  });

  it("N3: the image checks ignore comments and neutralised lines (bite check)", () => {
    const launcher = "/usr/libexec/at-spi-bus-launcher --launch-immediately";
    const raw = read("src/benchmark/upstream/fleet/start.sh");
    const runs = (text: string) =>
      effective(text, true)
        .split("\n")
        .some((l) => l.trim().startsWith(launcher));
    expect(runs(raw)).toBe(true);
    expect(runs(raw.replace(launcher, `# ${launcher}`))).toBe(false);
    expect(runs(raw.replace(launcher, `true ${launcher}`))).toBe(false);
    expect(runs(raw.replace(launcher, `: ${launcher}`))).toBe(false);
    const docker = read("src/benchmark/upstream/fleet/Dockerfile");
    const noBridge = effective(
      docker.replace("ACCESSIBILITY_ENABLED=1 \\", "ACCESSIBILITY_ENABLED=1 NO_AT_BRIDGE=1 \\"),
      false,
    );
    expect(noBridge).toMatch(/NO_AT_BRIDGE/);
    expect(effective("# libreoffice-gtk3\nRUN true", false)).not.toContain("libreoffice-gtk3");
  });

  it("installs PyAutoGUI 0.9.54 and python3-xlib 0.15 (upstream's pins), every package hash-pinned", () => {
    expect(DOCKERFILE).toContain(
      "pip install --no-cache-dir --require-hashes --no-deps --no-build-isolation -r /tmp/requirements-fleet.txt",
    );
    const pkgs = [
      ...REQS.matchAll(
        /^([A-Za-z0-9_.-]+)==([^ ]+) \\\n((?:\s+--hash=sha256:[0-9a-f]{64}(?: \\)?\n?)+)/gm,
      ),
    ];
    const names = pkgs.map((m) => `${m[1]}==${m[2]}`);
    expect(names).toEqual(
      expect.arrayContaining(["PyAutoGUI==0.9.54", "python3-xlib==0.15", "Pillow==10.1.0"]),
    );
    const declared = REQS.split("\n").filter((l) => /^[A-Za-z]/.test(l));
    expect(declared).toHaveLength(pkgs.length);
  });

  it("runs OSWorld's own controller server at the pin, byte-verified against pinned digests, unmodified", () => {
    expect(DOCKERFILE).toContain(`ARG OSWORLD_COMMIT=${OSWORLD_PIN.commit}`);
    expect(DOCKERFILE).toContain("RUN cd /osworld && sha256sum -c /server.sha256");
    expect(DOCKERFILE).toContain(
      "COPY --from=osworld-server --chown=user:user /osworld/desktop_env/server/ /home/user/server/",
    );
    const lines = read("src/benchmark/upstream/fleet/server.sha256").trim().split("\n");
    const pinned = Object.fromEntries(lines.map((l) => l.split(/\s+/).reverse()));
    expect(Object.keys(pinned).sort()).toEqual([
      "desktop_env/server/__init__.py",
      "desktop_env/server/main.py",
      "desktop_env/server/pyxcursor.py",
      "desktop_env/server/screen_recording.py",
    ]);
    for (const [rel, digest] of Object.entries(pinned))
      expect(OSWORLD_HARNESS.files[rel], rel).toBe(digest);
    // The controller server runs as its osworld_server.service runs it.
    expect(START.trimEnd().split("\n").at(-1)).toBe(
      "exec /usr/bin/python /home/user/server/main.py",
    );
  });

  it("starts the AT-SPI bus and registry before anything that could start LibreOffice", () => {
    // Each step is a line that runs the command (comments dropped; `true cmd` does not count).
    const order = [
      "Xvfb :0 -screen 0 1920x1080x24",
      'eval "$(dbus-launch --sh-syntax)"',
      "/usr/libexec/at-spi-bus-launcher --launch-immediately",
      "until dbus-send --session --print-reply --dest=org.a11y.Bus /org/a11y/bus org.a11y.Bus.GetAddress",
      "/usr/libexec/at-spi2-registryd",
      "exec /usr/bin/python /home/user/server/main.py",
    ].map(commandLine);
    expect(order.every((p) => p >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Nothing ends the script before the server: the only exit/exec lines are the readiness
    // timeouts inside the wait loops and the final exec.
    const lines = START.split("\n").map((l) => l.trim());
    expect(lines.filter((l) => /^(exit|exec)\b/.test(l))).toEqual([
      "exec /usr/bin/python /home/user/server/main.py",
    ]);
    // No LibreOffice starts in the entrypoint: tasks open it later through the server.
    expect(START).not.toMatch(/soffice|libreoffice/i);
    expect(spawnSync("sh", ["-n", join(FLEET, "start.sh")]).status).toBe(0);
  });

  it("#1090: Xvfb runs with this container's own cookie in ~/.Xauthority (XAUTHORITY for every client), and the session says x11 for pyscreeze", () => {
    // The image ships the file empty, owned by user, private; it never holds a cookie.
    expect(APT.has("xauth")).toBe(true);
    expect(DOCKERFILE).toMatch(
      /^\s+&& install -o user -g user -m 0600 \/dev\/null \/home\/user\/\.Xauthority$/m,
    );
    expect(DOCKERFILE).not.toMatch(/mcookie|xauth\s+(-\S+\s+)*add|MIT-MAGIC-COOKIE/);
    expect(DOCKERFILE).toMatch(/^\s+XAUTHORITY=\/home\/user\/\.Xauthority \\$/m);
    expect(DOCKERFILE.match(/XAUTHORITY=/g)).toHaveLength(1);
    expect(DOCKERFILE).toMatch(/^\s+XDG_SESSION_TYPE=x11 \\$/m);
    expect(DOCKERFILE.match(/XDG_SESSION_TYPE=/g)).toHaveLength(1);
    // start.sh: the same path, a fresh cookie per container, then Xvfb with that file, all
    // before the controller; nothing points XAUTHORITY elsewhere later.
    const order = [
      "export XAUTHORITY=/home/user/.Xauthority",
      'xauth -q -f "$XAUTHORITY" add :0 MIT-MAGIC-COOKIE-1 "$(mcookie)"',
      "Xvfb :0 -screen 0 1920x1080x24",
      "exec /usr/bin/python /home/user/server/main.py",
    ].map(commandLine);
    expect(order.every((p) => p >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(START.match(/XAUTHORITY=/g)).toHaveLength(1);
    const xvfb = START.split("\n")[order[2] ?? -1] ?? "";
    expect(xvfb).toContain(' -auth "$XAUTHORITY" ');
    // The X server stays off the network, as before.
    expect(xvfb).toContain(" -nolisten tcp ");
    const sessionType = commandLine("export XDG_SESSION_TYPE=x11");
    expect(sessionType).toBeGreaterThanOrEqual(0);
    expect(sessionType).toBeLessThan(order[3] ?? -1);
    expect(START.match(/XDG_SESSION_TYPE=/g)).toHaveLength(1);
  });

  it("saves Office formats on a bare Ctrl+S (OSWorld's postconfigs do) and never fetches OSWorld's VM image", () => {
    expect(read("src/benchmark/upstream/fleet/registrymodifications.xcu")).toMatch(
      /<prop oor:name="WarnAlienFormat" oor:op="fuse"><value>false<\/value><\/prop>/,
    );
    expect(DOCKERFILE).not.toMatch(/huggingface|\.qcow2|\.vmdk|Ubuntu-arm|happysixd/i);
    expect(DOCKERFILE).toMatch(/^EXPOSE 5000$/m);
  });

  it("#1172: open_file's xdg-open is installed and opens each office format in its LibreOffice app", () => {
    // OSWorld's server runs `xdg-open <path>`; with no desktop session xdg-mime types the file
    // with `mimetype` (libfile-mimeinfo-perl; `file` types python-docx/python-pptx output as
    // application/octet-stream) and reads the default app from /etc/xdg/mimeapps.list.
    for (const pkg of ["xdg-utils", "libfile-mimeinfo-perl"]) expect(APT.has(pkg), pkg).toBe(true);
    const stage = DOCKERFILE.slice(DOCKERFILE.lastIndexOf("\nFROM "));
    const run = stage.match(/^RUN printf '%s\\n' '\[Default Applications\]'([\s\S]*?)\n(?!\s)/m);
    expect(run, "the RUN that writes the MIME defaults").not.toBeNull();
    const body = run?.[1] ?? "";
    expect(body.trimEnd().endsWith("> /etc/xdg/mimeapps.list")).toBe(true);
    const entries = Object.fromEntries(
      [...body.matchAll(/'([a-z0-9.+-]+\/[a-z0-9.+-]+)=([A-Za-z0-9.-]+\.desktop)'/g)].map((m) => [
        m[1],
        m[2],
      ]),
    );
    expect(entries).toEqual({
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
        "libreoffice-calc.desktop",
      "application/vnd.oasis.opendocument.spreadsheet": "libreoffice-calc.desktop",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        "libreoffice-writer.desktop",
      "application/vnd.oasis.opendocument.text": "libreoffice-writer.desktop",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation":
        "libreoffice-impress.desktop",
      "application/vnd.oasis.opendocument.presentation": "libreoffice-impress.desktop",
      // #1315: the R2 primary set's viewers, editor and file manager.
      "application/pdf": "org.gnome.Evince.desktop",
      "image/png": "org.gnome.eog.desktop",
      "image/jpeg": "org.gnome.eog.desktop",
      "application/json": "org.gnome.gedit.desktop",
      "text/plain": "org.gnome.gedit.desktop",
      "inode/directory": "org.gnome.Nautilus.desktop",
      "video/mp4": "vlc.desktop",
    });
    // Written before the image drops to the guest user (root owns /etc/xdg).
    expect(stage.indexOf("> /etc/xdg/mimeapps.list")).toBeLessThan(stage.indexOf("\nUSER user"));
  });
});

describe("fleet pins", () => {
  it("pins every fleet file by SHA-256 in the harness stamp", () => {
    for (const set of [MYCO_FLEET.files, MYCO_FLEET.referenceFiles])
      for (const [rel, digest] of Object.entries(set))
        expect(sha256Hex(readFileSync(join(ROOT, rel))), rel).toBe(digest);
    expect(MYCO_FLEET.files[MYCO_FLEET.adapter]).toBeDefined();
    expect(MYCO_FLEET.files[MYCO_FLEET.image]).toBeDefined();
    expect(
      MYCO_FLEET.files["src/benchmark/upstream/fleet/desktop_env_providers.patch"],
    ).toBeDefined();
  });
});

describe.runIf(hasPython)(
  "fleet provider, UTM reference provider and parity harness (MOCK, fakes only)",
  () => {
    const done = spawnSync(
      "python3",
      ["-I", join(ROOT, "test/benchmark/osworld_fleet_check.py"), FLEET, work, OSW],
      { encoding: "utf8", timeout: 120_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
    );
    if (done.status !== 0) throw new Error(`check script failed: ${done.stderr}`);
    const report = JSON.parse(readFileSync(join(work, "report.json"), "utf8"));
    type Start = {
      error: string | null;
      ip: string | null;
      docker: string[][];
      containerAfter: unknown;
    };

    it("a desktop is ready only when screenshot, the AT-SPI tree and pyautogui with python-xlib all answer", () => {
      expect(report.ready).toEqual({
        healthy: [],
        noA11y: ["A11Y_TREE_UNAVAILABLE"],
        a11yNotTree: ["A11Y_TREE_UNAVAILABLE"],
        noPyautogui: ["PYAUTOGUI_UNAVAILABLE"],
        noXlib: ["PYAUTOGUI_UNAVAILABLE"],
        wrongSize: ["PYAUTOGUI_UNAVAILABLE"],
        noScreenshot: ["SCREENSHOT_UNAVAILABLE"],
      });
      expect(report.readyUnreachable).toEqual([
        "SCREENSHOT_UNAVAILABLE",
        "A11Y_TREE_UNAVAILABLE",
        "PYAUTOGUI_UNAVAILABLE",
      ]);
    });

    it("the readiness probe is a pyautogui command through the controller's /execute, run as DesktopEnv runs actions (python -c), opening the X display with python-xlib", () => {
      const sent = report.executeSent as { command: string[]; shell: boolean };
      expect(sent.shell).toBe(false);
      expect(sent.command.slice(0, 2)).toEqual(["python", "-c"]);
      expect(sent.command[2]).toBe(report.constants.probe);
      expect(sent.command[2]).toMatch(
        /import pyautogui, Xlib\.display; Xlib\.display\.Display\(\)/,
      );
      expect(report.constants.screen).toEqual([1920, 1080]);
    });

    it("starts one digest-pinned container with the guest ports on 127.0.0.1 only, reports DesktopEnv's host:server:chromium:vnc:vlc, and a revert removes the container", () => {
      const s = report.start.healthy as Start;
      expect(s.error).toBeNull();
      const run = s.docker[0] as string[];
      expect(run.slice(0, 3)).toEqual(["run", "-d", "--rm"]);
      expect(run.at(-1)).toBe(`myco-osworld-desktop@sha256:${"a".repeat(64)}`);
      const published = run.flatMap((a, i) => (a === "-p" ? [run[i + 1]] : []));
      expect(published).toEqual([
        "127.0.0.1::5000",
        "127.0.0.1::9222",
        "127.0.0.1::8006",
        "127.0.0.1::8080",
      ]);
      expect(run).toContain("--memory=2g");
      expect(s.ip).toMatch(/^127\.0\.0\.1:\d+:\d+:\d+:\d+$/);
      const name = run[run.indexOf("--name") + 1] as string;
      expect(name).toMatch(/^myco-fleet-[0-9a-f]{12}$/);
      expect(s.docker.at(-1)).toEqual(["rm", "-f", name]);
      expect(s.containerAfter).toBeNull();
      expect(report.constants.provider).toBe(MYCO_FLEET.provider);
    });

    it("#759: records, per desktop, the image digest the container runtime reports (not the configured reference) in the run's desktop ledger, bound to the run stamp", () => {
      const l = report.ledger as {
        first: Start & { imageDigest: string };
        second: Start & { imageDigest: string };
        refusedDesktop: Start;
        entries: { schema: string; container: string; imageDigest: string; runStamp: string }[];
        noRuntimeDigest: Start;
        noRuntimeDigestEntries: unknown;
        unwritable: Start;
        unset: Start & { imageDigest: string };
        runtimeDigest: string;
        stampSha: string;
      };
      // The runtime's image ID differs from the reference's digest (a...a): it is what is kept.
      expect(l.runtimeDigest).not.toBe(`sha256:${"a".repeat(64)}`);
      expect(l.first.error).toBeNull();
      expect(l.first.imageDigest).toBe(l.runtimeDigest);
      const name = (s: Start) =>
        (s.docker[0] as string[])[(s.docker[0] as string[]).indexOf("--name") + 1];
      expect(l.first.docker[1]).toEqual(["inspect", "--format", "{{.Image}}", name(l.first)]);
      expect(l.entries).toEqual(
        [l.first, l.second, l.refusedDesktop].map((s) => ({
          schema: "myco.fleet.desktop/1",
          container: name(s),
          imageDigest: l.runtimeDigest,
          runStamp: l.stampSha,
        })),
      );
      expect(l.refusedDesktop.error).toBe("A11Y_TREE_UNAVAILABLE");
      // No runtime digest: the desktop is refused, removed, never recorded or used.
      expect(l.noRuntimeDigest).toMatchObject({ error: "IMAGE_DIGEST_UNAVAILABLE", ip: null });
      expect(l.noRuntimeDigest.docker.at(-1)).toEqual(["rm", "-f", name(l.noRuntimeDigest)]);
      expect(l.noRuntimeDigestEntries).toBeNull();
      // A malformed runtime answer (not `sha256:` and 64 lower-case hex) is refused the same way.
      const malformed = (report.ledger as { malformedRuntimeDigest: Record<string, Start> })
        .malformedRuntimeDigest;
      expect(Object.keys(malformed)).toHaveLength(5);
      for (const [bad, s] of Object.entries(malformed)) {
        expect(s, bad).toMatchObject({ error: "IMAGE_DIGEST_UNAVAILABLE", ip: null });
        expect(s.docker.at(-1), bad).toEqual(["rm", "-f", name(s)]);
      }
      expect(
        (report.ledger as { malformedRuntimeDigestEntries: unknown }).malformedRuntimeDigestEntries,
      ).toBeNull();
      // A ledger the launcher named but that cannot be written refuses the desktop.
      expect(l.unwritable).toMatchObject({ error: "DESKTOP_LEDGER_UNWRITABLE", ip: null });
      expect(l.unwritable.docker.at(-1)?.slice(0, 2)).toEqual(["rm", "-f"]);
      // Outside a launched trial (no ledger named) the desktop still records its digest.
      expect(l.unset).toMatchObject({ error: null, imageDigest: l.runtimeDigest });
    });

    it("refuses and removes a desktop whose a11y tree or pyautogui/python-xlib is missing; never uses it", () => {
      for (const [mode, code] of [
        ["noA11y", "A11Y_TREE_UNAVAILABLE"],
        ["noPyautogui", "PYAUTOGUI_UNAVAILABLE"],
        ["noXlib", "PYAUTOGUI_UNAVAILABLE"],
      ] as const) {
        const s = report.start[mode] as Start;
        expect(s.error, mode).toBe(code);
        expect(s.ip, mode).toBeNull();
        expect(s.docker.at(-1)?.slice(0, 2), mode).toEqual(["rm", "-f"]);
        expect(s.containerAfter, mode).toBeNull();
      }
    });

    it("refuses an image not pinned by digest (no docker call), and its manager never downloads", () => {
      expect(report.startTagImage).toMatchObject({ error: "IMAGE_NOT_DIGEST_PINNED", docker: [] });
      expect(report.imageRefs).toEqual({
        [`myco-osworld-desktop@sha256:${"a".repeat(64)}`]: [],
        "myco-osworld-desktop:local": ["IMAGE_NOT_DIGEST_PINNED"],
        "": ["IMAGE_NOT_DIGEST_PINNED"],
        [`x@sha256:${"a".repeat(63)}`]: ["IMAGE_NOT_DIGEST_PINNED"],
        [`ubuntu@sha256:${"A".repeat(64)}`]: ["IMAGE_NOT_DIGEST_PINNED"],
      });
      expect(report.manager).toEqual({
        digest: `myco-osworld-desktop@sha256:${"a".repeat(64)}`,
        tag: "ERR:IMAGE_NOT_DIGEST_PINNED",
        unset: "ERR:IMAGE_NOT_DIGEST_PINNED",
        otherScreen: "ERR:SCREEN_SIZE_UNSUPPORTED",
        freeVms: [],
      });
      expect(report.saveState).toBe("NotImplementedError");
      const src = read("src/benchmark/upstream/fleet/myco_fleet_provider.py");
      expect(src).not.toMatch(/huggingface|requests\.get|urlretrieve|docker pull|"pull"/);
    });

    it("the UTM reference provider starts the VM in disposable mode, uses only a 127.0.0.1 forward, and refuses a guest without the a11y tree", () => {
      expect(report.utm.calls).toEqual([
        ["start", "--disposable", "OSWorld Ubuntu arm"],
        ["stop", "OSWorld Ubuntu arm"],
      ]);
      expect(report.utm.ip).toMatch(/^127\.0\.0\.1:\d+:9222:8006:8080$/);
      expect(report.utm.badEndpoint).toBe("REFERENCE_ENDPOINT_INVALID");
      expect(report.utm.noA11y).toBe("A11Y_TREE_UNAVAILABLE");
      expect(report.utm.noA11yCalls.at(-1)).toEqual(["stop", "OSWorld Ubuntu arm"]);
      expect(report.constants.ref).toBe(MYCO_FLEET.referenceProvider);
      // The hypervisor switch set to "utm" is the same UTM path; an unknown value is refused.
      // Neither UTM start is refused (no QEMU-only settle wait on this path; round 3).
      expect(report.utm.startError).toBeNull();
      expect(report.utm.explicitStartError).toBeNull();
      expect(report.utm.explicitCalls).toEqual(report.utm.calls);
      expect(report.utm.badHypervisor).toBe("REFERENCE_HYPERVISOR_INVALID");
    });

    describe("the reference provider's plain QEMU mode (lead ruling 2026-12-06 17:10Z)", () => {
      const q = report.qemu;
      const P = q.paths as { image: string; bin: string; firmware: string; run: string };
      const disposable = `${P.run}/disposable`;

      it("launches exactly this QEMU: HVF, 4096 MiB, 2 vCPU, a disposable (snapshot=on) disk, hostfwd on 127.0.0.1 only, no display", () => {
        expect(q.start.error).toBeNull();
        expect(q.start.launches).toHaveLength(1);
        const port = q.ip.split(":")[1];
        expect(q.start.launches[0].argv).toEqual([
          P.bin,
          ...["-name", "myco-parity-reference"],
          ...["-accel", "hvf"],
          ...["-machine", "virt"],
          ...["-cpu", "host"],
          ...["-smp", "2"],
          ...["-m", "4096"],
          ...["-drive", `if=pflash,format=raw,readonly=on,file=${P.firmware}`],
          ...["-drive", `if=pflash,format=raw,file=${disposable}/efi-vars.fd`],
          ...["-drive", `if=none,id=disk0,format=vmdk,snapshot=on,file=${P.image}`],
          ...["-device", "nvme,serial=myco-ref,drive=disk0"],
          ...[
            "-netdev",
            `user,id=net0,hostfwd=tcp:127.0.0.1:${port}-:5000,hostfwd=tcp:127.0.0.1:19222-:9222,hostfwd=tcp:127.0.0.1:18006-:8006,hostfwd=tcp:127.0.0.1:18080-:8080`,
          ],
          ...["-device", "e1000e,netdev=net0,mac=00:0c:29:3f:19:95"],
          ...["-device", "virtio-gpu-pci,xres=1920,yres=1080"],
          ...["-device", "qemu-xhci"],
          ...["-device", "usb-kbd"],
          ...["-device", "usb-tablet"],
          ...["-display", "none"],
          ...["-monitor", "none"],
          ...["-serial", `file:${P.run}/serial.log`],
          "-daemonize",
          ...["-pidfile", `${disposable}/qemu.pid`],
        ]);
        // The overlay QEMU makes for snapshot=on goes to TMPDIR: the disposable folder.
        expect(q.start.launches[0].tmpdir).toBe(`${disposable}/`);
        expect(q.start.pidfileAfterStart).toBe(true);
        expect(q.start.overlayAfterStart).toBe(true);
        // Named checks, so a weakened argv fails on the property, not only on the list.
        const argv = (q.start.launches[0].argv as string[]).join(" ");
        expect(argv).toMatch(/format=vmdk,snapshot=on,file=/);
        expect(argv).not.toMatch(/0\.0\.0\.0|hostfwd=tcp::|hostfwd=tcp:(?!127\.0\.0\.1:)/);
        expect(argv).not.toMatch(/-display (?!none)|-vnc|-spice|cocoa/);
      });

      it("waits for desktop_ready before returning, and returns the 127.0.0.1 endpoint", () => {
        expect(q.start.probed).toContainEqual(["GET", "/screenshot"]);
        expect(q.start.probed).toContainEqual(["GET", "/accessibility"]);
        expect(q.start.probed).toContainEqual(["POST", "/execute"]);
        expect(q.ip).toMatch(/^127\.0\.0\.1:\d+:19222:18006:18080$/);
        expect(q.vmPath).toBe(P.image);
        expect(q.vmPathMissing).toBe("REFERENCE_IMAGE_MISSING");
      });

      it("refuses a guest without the accessibility tree, then stops it and discards the overlay", () => {
        expect(q.noA11y).toEqual({
          error: "A11Y_TREE_UNAVAILABLE",
          kills: [[4242, 15]],
          launches: 1,
          disposableLeft: false,
        });
      });

      it("revert and stop signal only the pidfile's QEMU and delete the overlay folder", () => {
        expect(q.revert).toEqual({
          kills: [[4242, 15]],
          disposableLeft: false,
          overlayLeft: false,
        });
        expect(q.stop).toEqual({
          error: null,
          kills: [[4242, 15]],
          disposableLeft: false,
          serialLogDir: true,
        });
        // Only the exact command line is signalled: not the pidfile's reused pid (777), not a
        // lookalike with the name and "qemu-system" (778), another pidfile (779), another binary
        // (780) or another name (781). The overlay folder still goes.
        expect(q.stopForeign).toEqual({
          error: null,
          kills: [[4242, 15]],
          left: [777, 778, 779, 780, 781],
          disposableLeft: false,
        });
        // Round-3 verifier N3: the exact line with one more argument after the pidfile (790),
        // and the exact line on pid 1, are never signalled.
        expect(q.stopEdges).toEqual({ error: null, kills: [[4242, 15]], left: [1, 790] });
        // A QEMU that ignores SIGTERM gets SIGKILL after the stop wait.
        expect(q.stopStubborn).toEqual({
          error: null,
          kills: [
            [4242, 15],
            [4242, 9],
          ],
          left: [],
        });
      });

      it("leaves no orphan when a start fails after QEMU forked but before its pidfile exists (N4)", () => {
        expect(q.orphan).toEqual({
          error: "QEMU_START_FAILED",
          kills: [[4242, 15]],
          left: [],
          disposableLeft: false,
        });
      });

      it("B2: waits past desktop_ready until the session has drawn (gnome-shell in the tree, a non-flat screenshot, 3 polls in a row), else refuses DESKTOP_NOT_SETTLED and stops", () => {
        // The recorded mid-boot guest passes desktop_ready ...
        expect(q.booting.readyProbe).toEqual([]);
        // ... but the provider keeps polling (5 settle sleeps of 2 s in a 10 s limit), then refuses.
        expect(q.booting).toMatchObject({
          error: "DESKTOP_NOT_SETTLED",
          kills: [[4242, 15]],
          screenshots: 7,
          disposableLeft: false,
        });
        expect(q.booting.settleSleeps).toEqual([2, 2, 2, 2, 2]);
        const refused = { error: "DESKTOP_NOT_SETTLED", screenshots: 7, kills: [[4242, 15]] };
        expect(q.settle.blackWithShell).toEqual(refused);
        expect(q.settle.drawnNoShell).toEqual(refused);
        expect(q.settle.settlesLater).toEqual({ error: null, screenshots: 8, kills: [] });
        expect(q.settle.flicker).toEqual({ error: null, screenshots: 7, kills: [] });
        expect(q.settle.readyAtOnce).toEqual({ error: null, screenshots: 4, kills: [] });
      });

      it("B2 threshold: a screenshot under 65,536 bytes is a flat or partial frame and never settles; 65,536 bytes does", () => {
        const refused = { error: "DESKTOP_NOT_SETTLED", screenshots: 7, kills: [[4242, 15]] };
        expect(q.settle.justBelow).toEqual(refused);
        expect(q.settle.partial8k).toEqual(refused);
        expect(q.settle.partial32k).toEqual(refused);
        expect(q.settle.atThreshold).toEqual({ error: null, screenshots: 4, kills: [] });
        // Round-3 verifier N3: 70,000 bytes that are not a PNG never settle.
        expect(q.settle.notPng).toEqual(refused);
        expect(q.thresholdConstant).toBe(65536);
      });

      it("B2 is QEMU-only: the UTM path still returns on the same mid-boot guest", () => {
        expect(q.utmOnBooting).toEqual({
          error: null,
          calls: [["start", "--disposable", "OSWorld Ubuntu arm"]],
        });
      });

      it("refuses a missing image, firmware or binary, a bad endpoint or run dir, before launching anything", () => {
        expect(q.refused).toEqual({
          imageMissing: { error: "REFERENCE_IMAGE_MISSING", launches: 0 },
          imageNotVmdk: { error: "REFERENCE_IMAGE_MISSING", launches: 0 },
          imageRelative: { error: "REFERENCE_IMAGE_MISSING", launches: 0 },
          firmwareMissing: { error: "REFERENCE_FIRMWARE_MISSING", launches: 0 },
          varsMissing: { error: "REFERENCE_FIRMWARE_MISSING", launches: 0 },
          binaryMissing: { error: "REFERENCE_QEMU_MISSING", launches: 0 },
          binaryNotExecutable: { error: "REFERENCE_QEMU_MISSING", launches: 0 },
          portTooHigh: { error: "REFERENCE_ENDPOINT_INVALID", launches: 0 },
          portRepeated: { error: "REFERENCE_ENDPOINT_INVALID", launches: 0 },
          allInterfaces: { error: "REFERENCE_ENDPOINT_INVALID", launches: 0 },
          runDirRelative: { error: "REFERENCE_RUN_DIR_INVALID", launches: 0 },
          runDirIsImageDir: { error: "REFERENCE_RUN_DIR_INVALID", launches: 0 },
          runDirInImageDir: { error: "REFERENCE_RUN_DIR_INVALID", launches: 0 },
          runDirHoldsImage: { error: "REFERENCE_RUN_DIR_INVALID", launches: 0 },
        });
      });
    });

    describe("the parity harness", () => {
      const sample = JSON.parse(readFileSync(join(work, "sample.json"), "utf8")) as ParitySample;
      const subset = new Set(sample.tasks.map((t) => t.taskId));
      const p = report.parity as Record<string, ParityRecord[]> & Record<string, unknown>;
      /** The fake checkout has no harness files; give the records the pinned OSWorld files. */
      const pinned = (rs: ParityRecord[]) =>
        rs.map((r) => ({
          ...r,
          stamp: {
            ...r.stamp,
            files: { ...OSWORLD_HARNESS.files, ...OSWORLD_HARNESS.patchedFiles },
          },
        }));

      it("runs every declared sequence through DesktopEnv (reset, steps, evaluate, close) and records the score, sample hash, grader and stamp", () => {
        const fleet = p.fleet as ParityRecord[];
        expect(fleet.map((r) => `${r.taskId}:${r.sequence}:${r.score}`)).toEqual([
          "calc-a:known-good:1",
          "calc-a:known-bad:0",
          "writer-b:known-good:1",
          "writer-b:known-bad:0",
        ]);
        for (const r of fleet) {
          expect(r).toMatchObject({
            label: "LIVE-SCRIPTED",
            env: "fleet",
            provider: "myco-fleet",
            graderVersion: OSWORLD_EVALUATE_GRADER,
            sampleSha256: preregSha256(sample),
            hostLabel: "synthetic-host",
          });
          expect(r.stamp).toMatchObject({
            commit: OSWORLD_PIN.commit,
            imageDigest: `sha256:${"a".repeat(64)}`,
          });
          expect(r.stamp.fleetFiles).toEqual(MYCO_FLEET.files);
        }
        // #1021: the parity harness pins each task config before env.reset and refuses any
        // other Hugging Face revision with a code.
        expect(p.hfPin).toEqual({
          main: `https://huggingface.co/datasets/${OSWORLD_HF_ASSETS.repo}/resolve/${OSWORLD_HF_ASSETS.revision}/libreoffice_calc/t/a.xlsx`,
          otherRevision: "refused:HF_ASSET_REVISION_UNPINNED",
        });
        // #1021: every parity record carries the Hugging Face asset pin it fetched by.
        for (const r of [...fleet, ...(p.reference as ParityRecord[])])
          expect(r.stamp.hfAssets).toEqual({
            repo: OSWORLD_HF_ASSETS.repo,
            revision: OSWORLD_HF_ASSETS.revision,
            moduleSha256: OSWORLD_HF_ASSETS.moduleSha256,
          });
        for (const r of p.reference as ParityRecord[]) {
          expect(r.stamp.fleetFiles).toEqual(MYCO_FLEET.referenceFiles);
          expect(r.stamp.imageDigest).toBeNull();
        }
        expect(p.sampleSha256).toBe(preregSha256(sample));
        expect(p.grader).toBe(OSWORLD_EVALUATE_GRADER);
        const log = (p.envLog as unknown as [string, string][]).slice(0, 4);
        expect(log).toEqual([
          ["reset", "calc-a"],
          ["close", "calc-a"],
          ["reset", "calc-a"],
          ["close", "calc-a"],
        ]);
      });

      it("records a run that raises as ungradable (score null), never a score; refuses a changed task file", () => {
        const raised = (p.fleetRaises as ParityRecord[]).filter((r) => r.taskId === "calc-a");
        expect(raised.map((r) => [r.score, (r as unknown as { error: string }).error])).toEqual([
          [null, "RUN_RAISED"],
          [null, "RUN_RAISED"],
        ]);
        expect(p.taskChanged).toBe("TASK_FILE_CHANGED");
      });

      it("refuses the reference run without an approval link, an unlabelled host, and a fleet image not pinned by digest", () => {
        expect(report.parityMain).toEqual({
          referenceUnapproved: "REFERENCE_RUN_NOT_APPROVED",
          referenceBadApproval: "REFERENCE_RUN_NOT_APPROVED",
          fleetNoImage: "IMAGE_NOT_DIGEST_PINNED",
          fleetTagImage: "IMAGE_NOT_DIGEST_PINNED",
          unlabelled: "HOST_UNLABELLED",
          referenceModeUnset: "REFERENCE_HYPERVISOR_NOT_REGISTERED",
          referenceModeUtm: "REFERENCE_HYPERVISOR_NOT_REGISTERED",
          referenceQemuNoImage: "REFERENCE_IMAGE_MISSING",
          referenceQemuNoVersion: "REFERENCE_QEMU_MISSING",
          referenceQemu: "OK",
        });
      });

      it("#1175: turns OSWorld's recording updater off for both arms: refuses a conflicting OSWORLD_RECORDING_UPDATE before any env or record, and every record and stamp says off", () => {
        const PY = report.parity.recordingEnv as Record<string, unknown>;
        expect(PY.constants).toEqual([PARITY_RECORDING_UPDATE, "OSWORLD_RECORDING_UPDATE"]);
        expect(PY).toMatchObject({
          fleetAuto: "PARITY_RECORDING_UPDATE_MISMATCH",
          fleetCheck: "PARITY_RECORDING_UPDATE_MISMATCH",
          fleetEmpty: "PARITY_RECORDING_UPDATE_MISMATCH",
          referenceAuto: "PARITY_RECORDING_UPDATE_MISMATCH",
          fleetOff: ["off", "off", "off", "off"],
        });
        for (const r of [
          ...(p.fleet as ParityRecord[]),
          ...(p.reference as ParityRecord[]),
          ...(p.fleetGap as ParityRecord[]),
          ...(p.fleetRaises as ParityRecord[]),
        ]) {
          expect(r.recordingUpdate).toBe("off");
          expect((r.stamp as unknown as { recordingUpdate: unknown }).recordingUpdate).toBe("off");
        }
        expect(report.parityRecording).toEqual({
          fleetAuto: "PARITY_RECORDING_UPDATE_MISMATCH",
          fleetCheck: "PARITY_RECORDING_UPDATE_MISMATCH",
          fleetEmpty: "PARITY_RECORDING_UPDATE_MISMATCH",
          referenceAuto: "PARITY_RECORDING_UPDATE_MISMATCH",
          refusedMadeNoEnv: true,
          refusedWroteNothing: true,
          fleetOff: "OK",
          fleetUnset: "OK",
          written: ["fleet:off:off", "reference:off:off"],
          writtenCount: 6,
        });
      });

      it("B1: runs the reference only in the mode the current pre-registration registers, and stamps it into every reference record", () => {
        const h = report.parityHypervisor;
        // Read from the current pre-registration (R1_CURRENT_PREREG), not a default.
        expect(h.registeredHere).toBe(REGISTERED_MODE);
        expect(REGISTERED_MODE).toBe("qemu");
        expect(h.registeredUtm).toBe("utm");
        for (const k of ["registeredOther", "registeredNoPointer", "registeredNoFile"])
          expect(h[k], k).toBe("ERR:REFERENCE_HYPERVISOR_NOT_REGISTERED");
        expect(h.modes).toEqual(PARITY_REFERENCE_MODES);
        expect(h.envNames).toEqual([true, true, true, true]);
        // Nothing was written by the refused runs; the qemu run wrote 2 records, both stamped.
        expect(h.noRecordWritten).toBe(false);
        expect(h.referenceRecords).toBe(2);
        expect(h.hypervisors).toEqual([
          JSON.stringify({
            imageDescriptorSha256: h.imageSha,
            mode: "qemu",
            qemuVersion: "QEMU emulator version 11.1.3",
          }),
        ]);
        expect(h.unrecorded).toBe("REFERENCE_HYPERVISOR_UNRECORDED");
      });

      it("B1-b: the harness's own entry point follows whatever mode the pre-registration it reads registers: QEMU refused where UTM is registered, UTM refused where QEMU is", () => {
        const refused = {
          result: "REFERENCE_HYPERVISOR_NOT_REGISTERED",
          envsMade: 0,
          modes: [],
        };
        expect(report.parityHypervisor.callSite).toEqual({
          utmRegisteredQemuMode: refused,
          utmRegisteredUtmMode: { result: "OK", envsMade: 2, modes: ["utm"] },
          utmRegisteredUnset: { result: "OK", envsMade: 2, modes: ["utm"] },
          qemuRegisteredQemuMode: { result: "OK", envsMade: 2, modes: ["qemu"] },
          qemuRegisteredUtmMode: refused,
          otherRegisteredQemuMode: refused,
        });
        for (const r of p.reference as ParityRecord[])
          expect((r.hypervisor as { mode: string }).mode).toBe("qemu");
        for (const r of p.fleet as ParityRecord[]) expect(r.hypervisor).toBeUndefined();
      });

      it("its records feed parity.ts: matching envs pass; a gap, an ungradable fleet run or a missing env does not", () => {
        const ok = assessParity(
          sample,
          subset,
          pinned([...(p.fleet as ParityRecord[]), ...(p.reference as ParityRecord[])]),
          CURRENT_PREREG,
        );
        expect(ok.reasons).toEqual([]);
        expect(ok.passed).toBe(true);
        expect(ok.tasks.map((t) => t.verdict)).toEqual(["MATCH", "MATCH"]);
        const gap = assessParity(
          sample,
          subset,
          pinned([...(p.fleetGap as ParityRecord[]), ...(p.reference as ParityRecord[])]),
          CURRENT_PREREG,
        );
        expect(gap.passed).toBe(false);
        expect(gap.reasons).toEqual(["TASK_GAP:writer-b"]);
        const raised = assessParity(
          sample,
          subset,
          pinned([...(p.fleetRaises as ParityRecord[]), ...(p.reference as ParityRecord[])]),
          CURRENT_PREREG,
        );
        expect(raised.reasons).toEqual(["TASK_GAP:calc-a"]);
        const fleetOnly = assessParity(
          sample,
          subset,
          pinned(p.fleet as ParityRecord[]),
          CURRENT_PREREG,
        );
        expect(fleetOnly.reasons).toEqual(["TASK_INCOMPLETE:calc-a", "TASK_INCOMPLETE:writer-b"]);
        // The same harness records under a pre-registration that registers UTM are refused.
        const utm = assessParity(
          sample,
          subset,
          pinned([...(p.fleet as ParityRecord[]), ...(p.reference as ParityRecord[])]),
          V3_PREREG,
        );
        expect(utm.passed).toBe(false);
        expect(utm.reasons).toContain("RECORD_HYPERVISOR_WRONG:reference:calc-a:known-good");
        // The harness's own stamps (no OSWorld files in the fake checkout) are refused.
        const unpinned = assessParity(
          sample,
          subset,
          [...(p.fleet as ParityRecord[]), ...(p.reference as ParityRecord[])],
          CURRENT_PREREG,
        );
        expect(unpinned.passed).toBe(false);
        expect(unpinned.reasons[0]).toMatch(/^RECORD_HARNESS_NOT_PINNED:fleet:calc-a:known-good$/);
      });
    });

    it("#1021: a real parity run (real_env_factory) installs the Hugging Face fetch guard before it imports upstream's DesktopEnv; a main fetch is then refused unsent (round 2, B3)", () => {
      const refused = { result: "refused:HF_FETCH_UNPINNED", sent: false };
      expect(report.parity.realFactory).toEqual({
        guardInstalled: true,
        guardAtImport: true,
        provider: "myco-fleet",
        // #1175: every DesktopEnv the real factory builds, for both arms, names the recording
        // updater "off" explicitly; a conflicting OSWORLD_RECORDING_UPDATE is refused.
        recordingUpdate: {
          "utm-reference": ["utm-reference", "off"],
          "myco-fleet": ["myco-fleet", "off"],
        },
        recordingConflict: "PARITY_RECORDING_UPDATE_MISMATCH",
        fetch: {
          main: refused,
          pinned: { result: "response", sent: true },
          trailingDotMain: refused,
          // Round 3: the prepared-request (Session.send) guard is installed too.
          sendMain: refused,
        },
      });
    });

    it("the parity harness stamps the same OSWorld and Myco files the pins name", () => {
      expect([...(report.parity.harnessFiles as string[])].sort()).toEqual(
        Object.keys(OSWORLD_HARNESS.files).sort(),
      );
      expect(report.parity.fleetFiles).toEqual({
        "myco-fleet": Object.keys(MYCO_FLEET.files),
        "utm-reference": Object.keys(MYCO_FLEET.referenceFiles),
      });
    });

    describe.runIf(Boolean(OSW) || REQUIRED)(
      "against upstream's provider registry at the pin",
      () => {
        it("the registration patch applies and create_vm_manager_and_provider resolves myco-fleet and utm-reference", () => {
          expect(report.registry?.stderr).toBe("");
          expect(report.registry).toMatchObject({
            applied: 0,
            classes: [
              "MycoFleetVMManager",
              "MycoFleetProvider",
              "UtmReferenceVMManager",
              "UtmReferenceProvider",
            ],
          });
        });
      },
    );
  },
);

describe("measure.sh: re-runnable, host-labelled, guarded, and actively driven (B1 d)", () => {
  const SCRIPT = join(FLEET, "measure.sh");
  const SRC = read("src/benchmark/upstream/fleet/measure.sh");
  const guard = (swap: string, pct: string, add: string) =>
    spawnSync("bash", [SCRIPT, "guard-check", swap, pct, add], { encoding: "utf8" });

  it("stops at 300 MB free swap, 20% free memory, or a step over ~1 GiB, and goes on otherwise", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    const cases: [string, string, string, number, string][] = [
      ["299", "50", "512", 1, "STOP: host swap free 299 MiB < 300 MiB"],
      ["300", "50", "512", 0, "OK"],
      ["1400.5", "19", "512", 1, "STOP: host free memory 19% < 20%"],
      ["1400", "20", "512", 0, "OK"],
      ["1400", "52", "1025", 1, "STOP: step would add ~1025 MiB > 1024 MiB"],
      ["1400", "52", "1024", 0, "OK"],
    ];
    for (const [swap, pct, add, status, out] of cases) {
      const r = guard(swap, pct, add);
      expect(r.status, `${swap} ${pct} ${add}`).toBe(status);
      expect(r.stdout.trim(), `${swap} ${pct} ${add}`).toBe(out);
    }
    // Every scale-up step and the active run go through the guard first.
    expect(SRC).toMatch(/guard_ok \$\(\( \(k - prev\) \* per \)\) \|\| \{ log scale/);
    expect(SRC).toMatch(/guard_ok \$\(\( k \* \$\{PER_MIB:-600\} \)\) \|\| \{ log active/);
  });

  it("refuses to measure without a host label, before touching docker, and labels every line with it", () => {
    const bin = mkdtempSync(join(work, "bin-"));
    const marker = join(bin, "docker-was-called");
    writeFileSync(join(bin, "docker"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    const r = spawnSync("bash", [SCRIPT, "cleanup"], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOST_LABEL: "",
        OUT_DIR: join(bin, "out"),
        READY_TIMEOUT: "1",
      },
      timeout: 15_000,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^MEASURE_HOST_UNLABELLED/);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(bin, "out"))).toBe(false);
    expect(SRC).toMatch(/printf '\{"ts":"%s","host":"%s","hostOs":"%s","hostArch":"%s"/);
  });

  it("measures RAM per desktop, cold start to the controller, the AT-SPI tree and Calc in that tree, and max concurrency", () => {
    for (const metric of [
      "controller_ready",
      "a11y_ready",
      "calc_in_a11y",
      "mem_stats",
      "mem_cgroup",
      "mem_avg_stats_idle",
      "max_concurrency",
      "image_size",
    ])
      expect(SRC, metric).toContain(` ${metric} `);
    expect(SRC).toContain('"command": ["libreoffice", "--calc"], "shell": false');
  });

  it("drives desktops actively with scripted pyautogui through the controller's /execute (no model), and records latency and RAM while driven", () => {
    expect(SRC).toMatch(/DRIVE_CMD="import pyautogui, time; pyautogui\.FAILSAFE = False;/);
    expect(SRC).toContain('{"command": ["python", "-c", "%s"], "shell": false}');
    expect(SRC).toContain('"http://127.0.0.1:$p/execute"');
    for (const metric of [
      "driven_actions_ok",
      "driven_latency_p50",
      "driven_latency_p95",
      "mem_avg_stats_driven",
    ])
      expect(SRC, metric).toContain(` ${metric} `);
    expect(SRC).toMatch(/^ACTIVE=\$\{ACTIVE:-1\}$/m);
    expect(SRC).not.toMatch(/anthropic|claude|--model/i);
  });

  it("touches only its own containers and never downloads OSWorld's VM image", () => {
    expect(SRC).toMatch(/^PREFIX=myco-fleet-measure-$/m);
    expect(SRC).toContain('docker ps -aq --filter "name=$PREFIX" | xargs -r docker rm -f');
    expect(SRC).not.toMatch(/huggingface|\.qcow2|\.vmdk|Ubuntu-arm|docker rmi|system prune/i);
  });
});

describe("parity.ts on records (synthetic inputs, not results)", () => {
  const SAMPLE = JSON.parse(read("docs/benchmark/upstream/r1-parity-sample.json")) as ParitySample;
  const TASKS = read("benchmark/upstream/osworld-office-v1/tasks.jsonl")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as UpstreamTask);
  const SUBSET = new Set(TASKS.map((t) => t.taskId));
  const stamp = (provider: "myco-fleet" | "utm-reference") => ({
    repo: OSWORLD_HARNESS.repo,
    commit: OSWORLD_PIN.commit,
    files: { ...OSWORLD_HARNESS.files, ...OSWORLD_HARNESS.patchedFiles },
    provider,
    imageDigest: provider === "myco-fleet" ? `sha256:${"c".repeat(64)}` : null,
    fleetFiles: { ...(provider === "myco-fleet" ? MYCO_FLEET.files : MYCO_FLEET.referenceFiles) },
    hfAssets: {
      repo: OSWORLD_HF_ASSETS.repo,
      revision: OSWORLD_HF_ASSETS.revision,
      moduleSha256: OSWORLD_HF_ASSETS.moduleSha256,
    },
    recordingUpdate: "off",
  });
  const records = (
    score: (env: string, seq: string, id: string) => number | null = (_e, s) =>
      s === "known-good" ? 1 : 0,
  ) =>
    (["fleet", "reference"] as const).flatMap((env) =>
      SAMPLE.tasks.flatMap((t) =>
        (["known-good", "known-bad"] as const).map(
          (sequence): ParityRecord => ({
            label: "LIVE-SCRIPTED",
            env,
            provider: env === "fleet" ? "myco-fleet" : "utm-reference",
            taskId: t.taskId,
            sequence,
            score: score(env, sequence, t.taskId),
            graderVersion: OSWORLD_EVALUATE_GRADER,
            sampleSha256: preregSha256(SAMPLE),
            hostLabel: "h",
            recordingUpdate: "off",
            stamp: stamp(env === "fleet" ? "myco-fleet" : "utm-reference"),
            ...(env === "reference" ? { hypervisor: QEMU_HV } : {}),
          }),
        ),
      ),
    );
  const first = SAMPLE.tasks[0]?.taskId as string;

  it("the committed sample is sound: five subset tasks in all three domains, their task-file hashes are the manifest's", () => {
    expect(paritySampleProblems(SAMPLE, SUBSET)).toEqual([]);
    const byId = new Map(TASKS.map((t) => [t.taskId, t]));
    expect(SAMPLE.tasks).toHaveLength(5);
    for (const t of SAMPLE.tasks) {
      const m = byId.get(t.taskId) as UpstreamTask & {
        taskFile: string;
        taskFileSha256: string;
        domain: string;
      };
      expect(t.taskFileSha256, t.taskId).toBe(m.taskFileSha256);
      expect(t.taskFile, t.taskId).toBe(m.taskFile);
      expect(t.domain, t.taskId).toBe(m.domain);
    }
    expect(new Set(SAMPLE.tasks.map((t) => t.domain))).toEqual(
      new Set(["libreoffice_calc", "libreoffice_writer", "libreoffice_impress"]),
    );
    expect(SAMPLE.envs).toMatchObject({
      fleet: { provider: "myco-fleet" },
      reference: { provider: "utm-reference" },
    });
  });

  it("passes only when every task matches; each inadmissible record or mismatch is a coded reason", () => {
    expect(assessParity(SAMPLE, SUBSET, records(), CURRENT_PREREG)).toMatchObject({
      passed: true,
      reasons: [],
    });
    const cases: [ParityRecord[], string][] = [
      [
        records((e, s, id) =>
          e === "fleet" && id === first && s === "known-bad" ? 1 : s === "known-good" ? 1 : 0,
        ),
        `TASK_GAP:${first}`,
      ],
      [
        records((e, s, id) =>
          e === "fleet" && id === first && s === "known-good" ? null : s === "known-good" ? 1 : 0,
        ),
        `TASK_GAP:${first}`,
      ],
      [
        records((e, s, id) =>
          e === "reference" && id === first && s === "known-good" ? 0 : s === "known-good" ? 1 : 0,
        ),
        `TASK_SEQUENCE_INVALID:${first}`,
      ],
      [
        records((e, s, id) =>
          e === "reference" && id === first && s === "known-bad"
            ? null
            : s === "known-good"
              ? 1
              : 0,
        ),
        `TASK_SEQUENCE_INVALID:${first}`,
      ],
      [records((_e, s) => (s === "known-good" ? 0.99 : 0)), `TASK_SEQUENCE_INVALID:${first}`],
      [records().slice(1), `TASK_INCOMPLETE:${first}`],
      [
        records().map((r, i) => (i === 0 ? { ...r, label: "MOCK" } : r)),
        `RECORD_NOT_LIVE:fleet:${first}:known-good`,
      ],
      [
        records().map((r, i) => (i === 0 ? { ...r, simulated: true } : r)),
        `RECORD_SIMULATED:fleet:${first}:known-good`,
      ],
      [
        records().map((r, i) => (i === 0 ? { ...r, simulated: "false" } : r)),
        `RECORD_SIMULATED:fleet:${first}:known-good`,
      ],
      [
        records().map((r, i) => (i === 0 ? { ...r, graderVersion: "upstream-metric-mock/1" } : r)),
        `RECORD_NOT_UPSTREAM:fleet:${first}:known-good`,
      ],
      [
        records().map((r, i) => (i === 0 ? { ...r, sampleSha256: "0".repeat(64) } : r)),
        `RECORD_OTHER_SAMPLE:fleet:${first}:known-good`,
      ],
      [
        records().map((r, i) => (i === 0 ? { ...r, provider: "docker" } : r)),
        `RECORD_PROVIDER_WRONG:fleet:${first}:known-good`,
      ],
      [
        records().map((r, i) => (i === 0 ? { ...r, stamp: { ...r.stamp, imageDigest: null } } : r)),
        `RECORD_HARNESS_NOT_PINNED:fleet:${first}:known-good`,
      ],
      [
        records().map((r, i) => (i === 0 ? { ...r, hostLabel: " " } : r)),
        `RECORD_HOST_UNLABELLED:fleet:${first}:known-good`,
      ],
      [[...records(), records()[0] as ParityRecord], `RECORD_DUPLICATE:fleet:${first}:known-good`],
      [
        [...records(), { ...(records()[0] as ParityRecord), taskId: "not-declared" }],
        "RECORD_NOT_DECLARED:fleet:not-declared:known-good",
      ],
    ];
    // B1 (round 2): a reference record without the hypervisor, or with another mode, or a QEMU
    // record missing its version or descriptor digest, is refused.
    const lastRef = records().length - 1;
    const lastWhere = `reference:${SAMPLE.tasks.at(-1)?.taskId}:known-bad`;
    // #1175: every record, fleet and reference, names OSWorld's recording updater mode as off.
    const withRec = (i: number, value: unknown) =>
      records().map((r, j) => {
        if (j !== i) return r;
        const { recordingUpdate: _drop, ...rest } = r;
        return (value === undefined ? rest : { ...rest, recordingUpdate: value }) as ParityRecord;
      });
    const fleetWhere = `fleet:${first}:known-good`;
    cases.push(
      [withRec(0, undefined), `RECORD_RECORDING_UPDATE_MISSING:${fleetWhere}`],
      [withRec(0, null), `RECORD_RECORDING_UPDATE_MISSING:${fleetWhere}`],
      [withRec(0, ["off"]), `RECORD_RECORDING_UPDATE_MISSING:${fleetWhere}`],
      [withRec(0, "auto"), `RECORD_RECORDING_UPDATE_WRONG:${fleetWhere}`],
      [withRec(0, "check"), `RECORD_RECORDING_UPDATE_WRONG:${fleetWhere}`],
      [withRec(0, "OFF"), `RECORD_RECORDING_UPDATE_WRONG:${fleetWhere}`],
      [withRec(lastRef, undefined), `RECORD_RECORDING_UPDATE_MISSING:${lastWhere}`],
      [withRec(lastRef, "auto"), `RECORD_RECORDING_UPDATE_WRONG:${lastWhere}`],
    );
    // #1176 verifier note: the record's run stamp must say off too, on both envs.
    const withStampRec = (i: number, value: unknown) =>
      records().map((r, j) => {
        if (j !== i) return r;
        const { recordingUpdate: _drop, ...stampRest } = r.stamp as typeof r.stamp & {
          recordingUpdate?: unknown;
        };
        const s = value === undefined ? stampRest : { ...stampRest, recordingUpdate: value };
        return { ...r, stamp: s } as ParityRecord;
      });
    cases.push(
      [withStampRec(0, undefined), `RECORD_STAMP_RECORDING_UPDATE_WRONG:${fleetWhere}`],
      [withStampRec(0, "auto"), `RECORD_STAMP_RECORDING_UPDATE_WRONG:${fleetWhere}`],
      [withStampRec(0, ["off"]), `RECORD_STAMP_RECORDING_UPDATE_WRONG:${fleetWhere}`],
      [withStampRec(lastRef, undefined), `RECORD_STAMP_RECORDING_UPDATE_WRONG:${lastWhere}`],
      [withStampRec(lastRef, "check"), `RECORD_STAMP_RECORDING_UPDATE_WRONG:${lastWhere}`],
    );
    const withHv = (hv: unknown) =>
      records().map((r, i) => (i === lastRef ? { ...r, hypervisor: hv } : r));
    cases.push(
      [withHv(undefined), `RECORD_HYPERVISOR_MISSING:${lastWhere}`],
      [withHv(null), `RECORD_HYPERVISOR_MISSING:${lastWhere}`],
      [withHv({}), `RECORD_HYPERVISOR_MISSING:${lastWhere}`],
      [withHv({ mode: "utm" }), `RECORD_HYPERVISOR_WRONG:${lastWhere}`],
      [withHv({ ...QEMU_HV, mode: "vmware" }), `RECORD_HYPERVISOR_WRONG:${lastWhere}`],
      [withHv({ ...QEMU_HV, qemuVersion: "" }), `RECORD_HYPERVISOR_MISSING:${lastWhere}`],
      [
        withHv({ ...QEMU_HV, imageDescriptorSha256: "x" }),
        `RECORD_HYPERVISOR_MISSING:${lastWhere}`,
      ],
      // #1167 B2: stamp fields that are not strings but stringify to valid ones are refused.
      [withHv({ ...QEMU_HV, mode: ["qemu"] }), `RECORD_HYPERVISOR_MISSING:${lastWhere}`],
      [withHv({ ...QEMU_HV, mode: [["qemu"]] }), `RECORD_HYPERVISOR_MISSING:${lastWhere}`],
      // #1167 round 3: a stamp field holding a function is not plain data, so the whole input is
      // refused at the copy before any check reads it.
      [
        withHv({ ...QEMU_HV, mode: { toString: () => "qemu" } }),
        `PARITY_INPUT_NOT_PLAIN:records[${lastRef}].hypervisor.mode.toString:FUNCTION`,
      ],
      [
        withHv({ ...QEMU_HV, mode: { valueOf: () => "qemu", toString: () => "qemu" } }),
        `PARITY_INPUT_NOT_PLAIN:records[${lastRef}].hypervisor.mode.valueOf:FUNCTION`,
      ],
      [
        withHv({ ...QEMU_HV, qemuVersion: [QEMU_HV.qemuVersion] }),
        `RECORD_HYPERVISOR_MISSING:${lastWhere}`,
      ],
      [
        withHv({ ...QEMU_HV, imageDescriptorSha256: [QEMU_HV.imageDescriptorSha256] }),
        `RECORD_HYPERVISOR_MISSING:${lastWhere}`,
      ],
      [
        withHv({
          ...QEMU_HV,
          imageDescriptorSha256: { toString: () => QEMU_HV.imageDescriptorSha256 },
        }),
        `PARITY_INPUT_NOT_PLAIN:records[${lastRef}].hypervisor.imageDescriptorSha256.toString:FUNCTION`,
      ],
      // Plain objects in place of the strings (no function): refused by the stamp check itself.
      [withHv({ ...QEMU_HV, mode: { mode: "qemu" } }), `RECORD_HYPERVISOR_MISSING:${lastWhere}`],
      [
        withHv({ ...QEMU_HV, imageDescriptorSha256: { 0: QEMU_HV.imageDescriptorSha256 } }),
        `RECORD_HYPERVISOR_MISSING:${lastWhere}`,
      ],
    );
    for (const [rs, code] of cases) {
      const a = assessParity(SAMPLE, SUBSET, rs, CURRENT_PREREG);
      expect(a.passed, code).toBe(false);
      expect(a.reasons, code).toContain(code);
    }
    expect(
      records((_e, s) => (s === "known-good" ? 1 : 0)).every((r) => r.simulated === undefined),
    ).toBe(true);
    expect(
      assessParity(
        SAMPLE,
        SUBSET,
        records().map((r) => ({ ...r, simulated: false })),
        CURRENT_PREREG,
      ).passed,
    ).toBe(true);
  });

  it("B1: the registered mode comes from the pre-registration; an unregistered one refuses the assessment; UTM records pass only where UTM is registered", () => {
    const dir = "docs/benchmark/upstream";
    expect(parityReferenceMode(JSON.parse(read(`${dir}/r1-public-prereg-v4.json`)))).toBe("qemu");
    expect(parityReferenceMode(JSON.parse(read(`${dir}/r1-public-prereg-v3.json`)))).toBe("utm");
    expect(parityReferenceMode({ parity: { reference: { hypervisor: "VMware Fusion" } } })).toBe(
      null,
    );
    expect(parityReferenceMode(null)).toBe(null);
    expect(parityReferenceMode({ parity: { reference: { hypervisor: "toString" } } })).toBe(null);
    for (const unregistered of [null, {}, "qemu", "utm", { parity: { reference: {} } }]) {
      const none = assessParity(SAMPLE, SUBSET, records(), unregistered);
      expect(none.passed, JSON.stringify(unregistered)).toBe(false);
      expect(none.reasons).toEqual(["REFERENCE_HYPERVISOR_NOT_REGISTERED"]);
      expect(none.referenceMode).toBeNull();
    }
    const utmRecords = records().map((r) =>
      r.env === "reference" ? { ...r, hypervisor: { mode: "utm" } } : r,
    );
    const underV3 = assessParity(SAMPLE, SUBSET, utmRecords, V3_PREREG);
    expect(underV3).toMatchObject({ passed: true, referenceMode: "utm" });
    expect(assessParity(SAMPLE, SUBSET, utmRecords, CURRENT_PREREG).passed).toBe(false);
    expect(assessParity(SAMPLE, SUBSET, records(), CURRENT_PREREG).referenceMode).toBe("qemu");
    // Fleet records are not asked for a hypervisor.
    expect(
      records()
        .filter((r) => r.env === "fleet")
        .every((r) => r.hypervisor === undefined),
    ).toBe(true);
  });

  it("refuses a sample without the before-any-live-run rule, outside the subset, or with a malformed sequence", () => {
    const bad = (over: Partial<ParitySample>) =>
      paritySampleProblems({ ...SAMPLE, ...over }, SUBSET);
    expect(bad({ rule: "check parity" })).toEqual(["PARITY_RULE_MISSING"]);
    expect(
      bad({ envs: { fleet: { provider: "myco-fleet" }, reference: { provider: "vmware" } } }),
    ).toEqual(["PARITY_ENVS_WRONG"]);
    expect(bad({ tasks: [] })).toEqual(["PARITY_SAMPLE_EMPTY"]);
    const t0 = SAMPLE.tasks[0] as ParitySample["tasks"][number];
    expect(bad({ tasks: [{ ...t0, taskId: "x" }] })).toEqual(["PARITY_TASK_OUTSIDE_SUBSET:x"]);
    expect(bad({ tasks: [t0, t0] })).toEqual([`PARITY_TASK_DUPLICATE:${t0.taskId}`]);
    expect(bad({ tasks: [{ ...t0, knownBad: [{ action_type: "tool_use" }] }] })).toEqual([
      `PARITY_SEQUENCE_MALFORMED:${t0.taskId}:knownBad`,
    ]);
    expect(
      assessParity({ ...SAMPLE, rule: "x" }, SUBSET, records(), CURRENT_PREREG).reasons,
    ).toContain("SAMPLE_INVALID:PARITY_RULE_MISSING");
  });
});
