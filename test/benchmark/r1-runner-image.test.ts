/**
 * #1187: the Linux R1 runner image's static guarantees and its docker wrapper. No docker, VM or
 * network: the Dockerfile and provision snippet are read as text, and the wrapper runs in its
 * dry-run mode (it prints the docker argv instead of running it).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { OSWORLD_PIN } from "../../src/benchmark/upstream/pins.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const DIR = join(ROOT, "src/benchmark/upstream/runner");
const WRAPPER = join(ROOT, "scripts/r1-runner-docker.sh");
const IMAGE = `127.0.0.1:55097/myco-r1-runner@sha256:${"a".repeat(64)}`;

function wrapper(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync("bash", [WRAPPER, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      MYCO_R1_DOCKER_DRY_RUN: "1",
      MYCO_R1_DOCKER_SOCKET_GID: "991",
      ...extraEnv,
    },
  });
}

describe("#1187: the Linux runner image", () => {
  const dockerfile = readFileSync(join(DIR, "Dockerfile"), "utf8");

  it("pins what it runs: OSWorld at the pin with both documented patches, hash-pinned Python imports (wheels only, plus two hash-pinned source archives), checksum-pinned Node and docker CLI, pinned Claude Code; the build checks the runner imports", () => {
    expect(dockerfile).toContain(`ARG OSWORLD_COMMIT=${OSWORLD_PIN.commit}`);
    expect(dockerfile).toContain(
      'test "$(git -C /opt/osworld rev-parse HEAD)" = "$OSWORLD_COMMIT"',
    );
    expect(dockerfile).toContain(
      "git -C /opt/osworld apply /tmp/run_multienv_claude.gate.patch /tmp/desktop_env_providers.patch",
    );
    expect(dockerfile).toMatch(
      /--require-hashes --only-binary :all: --no-deps\s+\\\s+-r \/tmp\/requirements-runner\.txt/,
    );
    expect(dockerfile).toMatch(
      /--require-hashes --no-binary :all: --no-deps\s+\\\s+--no-build-isolation -r \/tmp\/requirements-runner-sdist\.txt/,
    );
    expect(dockerfile).toContain("sha256sum -c -");
    expect(dockerfile).toMatch(/ARG CLAUDE_CODE_VERSION=\d+\.\d+\.\d+/);
    expect(dockerfile).toContain("import desktop_env.desktop_env, lib_run_single");
    for (const f of ["requirements-runner.txt", "requirements-runner-sdist.txt"]) {
      const lines = readFileSync(join(DIR, f), "utf8").split("\n");
      const pins = lines.filter((l) => /^[A-Za-z0-9]/.test(l));
      expect(pins.length, f).toBeGreaterThan(0);
      for (const p of pins) expect(p, f).toMatch(/^[A-Za-z0-9_.-]+==[^ ]+ \\$/);
    }
  });

  it("holds no secret: no ENV or ARG names a key, token or credential, no secrets file is copied, and it runs as a non-root user from the OSWorld checkout (the sandbox refuses /, /usr and the interpreter's prefix)", () => {
    for (const line of dockerfile.split("\n").filter((l) => /^\s*(ENV|ARG)\b/.test(l)))
      expect(line).not.toMatch(/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ANTHROPIC/i);
    expect(dockerfile).not.toMatch(/\.env\b|credentials|secrets/i);
    expect(dockerfile).toContain("USER runner");
    expect(dockerfile).toContain("WORKDIR /opt/osworld");
  });

  it("the setup step: the colima provision entry lifts the AppArmor user-namespace restriction in the runner VM, idempotently, on every start", () => {
    const y = readFileSync(join(DIR, "colima-provision.yaml"), "utf8");
    expect(y).toMatch(
      /provision:\n {2}- mode: system\n {4}script: sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0\n/,
    );
  });
});

describe("#1187: scripts/r1-runner-docker.sh", () => {
  it("starts the image with host networking, the docker socket and its group, the three security options the sandbox needs, the results and Claude config mounts, and only the config directory's path in the environment; never --privileged", () => {
    const r = wrapper([
      IMAGE,
      "/runs/r1",
      "/var/lib/myco/claude-config",
      "preflight",
      "--case",
      "clean",
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split("\n")).toEqual([
      "docker",
      "run",
      "--rm",
      "--init",
      "--network",
      "host",
      "--security-opt",
      "seccomp=unconfined",
      "--security-opt",
      "apparmor=unconfined",
      "--security-opt",
      "systempaths=unconfined",
      "-v",
      "/var/run/docker.sock:/var/run/docker.sock",
      "--group-add",
      "991",
      "-v",
      "/runs/r1:/runs/r1",
      "-v",
      "/var/lib/myco/claude-config:/home/runner/.claude-config",
      "-e",
      "CLAUDE_CONFIG_DIR=/home/runner/.claude-config",
      IMAGE,
      "preflight",
      "--case",
      "clean",
    ]);
    expect(r.stdout).not.toContain("--privileged");
  });

  it("refuses an image not pinned by digest, a relative or non-plain path, and an unknown subcommand", () => {
    expect(wrapper(["myco-r1-runner:latest", "/r", "/c", "host"]).stderr).toContain(
      "IMAGE_NOT_DIGEST_PINNED",
    );
    expect(wrapper([IMAGE, "runs", "/c", "host"]).stderr).toContain("PATH_NOT_ABSOLUTE");
    expect(wrapper([IMAGE, "/runs/../etc", "/c", "host"]).stderr).toContain("PATH_NOT_PLAIN");
    expect(wrapper([IMAGE, "/runs:bad", "/c", "host"]).stderr).toContain("PATH_NOT_PLAIN");
    expect(wrapper([IMAGE, "/r", "/c", "bash"]).status).toBe(2);
    expect(wrapper([IMAGE, "/r", "/c"]).status).toBe(2);
  });

  it("#1193: passes --name when MYCO_R1_RUNNER_CONTAINER_NAME is set and refuses invalid names", () => {
    const r = wrapper([IMAGE, "/runs/r1", "/var/lib/myco/claude-config", "host"], {
      MYCO_R1_RUNNER_CONTAINER_NAME: "myco-r1-runner-p-task1",
    });
    expect(r.status).toBe(0);
    const lines = r.stdout.trim().split("\n");
    expect(lines.slice(0, 6)).toEqual([
      "docker",
      "run",
      "--rm",
      "--init",
      "--name",
      "myco-r1-runner-p-task1",
    ]);
    expect(lines).not.toContain("--privileged");
    const bad = wrapper([IMAGE, "/runs/r1", "/var/lib/myco/claude-config", "host"], {
      MYCO_R1_RUNNER_CONTAINER_NAME: "-bad/name",
    });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("CONTAINER_NAME_INVALID");
  });
});
