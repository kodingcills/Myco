/**
 * R2 draft open item 7, G4 (lead ruling on #1308, issuecomment-7686136444): the per-trial Claude
 * config directory (scripts/r2-claude-config.sh) and the route's token refusal. Fakes only: every
 * login file here is a dummy written by the test, never a real one. `mv` is a PATH shim that logs
 * each call (and, when asked, fails a rename onto the master), so the copy-back's atomic rename
 * is observed, not assumed. The driver's own exit paths (normal end, a trial error, a copy-back
 * failure) are in test/benchmark/r1-evidence-drive-linux-runner.test.ts.
 *
 * Acceptance tests (a) to (e) of the ruling:
 *  (a) the entry names at launch equal [login file];
 *  (b) the dir is gone after the run;
 *  (c) a changed login file is copied back atomically, and an unchanged one is left alone;
 *  (d) no stamp field is derived from the login file's contents;
 *  (e) PAID_ROUTE_ENV still refuses CLAUDE_CODE_OAUTH_TOKEN (a regression guard: main already
 *      refuses it; lead ruling on #1349, issuecomment-7690025269).
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts/r2-claude-config.sh");
const LOGIN = ".credentials.json";
const REAL_MV = ["/usr/bin/mv", "/bin/mv"].find((p) => existsSync(p)) as string;
const REAL_CHMOD = ["/bin/chmod", "/usr/bin/chmod"].find((p) => existsSync(p)) as string;

/**
 * Round 1 B1: BSD/macOS chmod has no `--` end-of-options marker and reads it as a file name. The
 * trial Mac runs this script, so on Linux too `chmod` is a shim that fails as BSD chmod does when
 * given `--`, else runs the real chmod. The macOS CI shards run the same tests with the real BSD
 * chmod (the shim then changes nothing).
 */
const BSD_CHMOD_SHIM = `#!/bin/bash
for a in "$@"; do
  if [ "$a" = -- ]; then echo 'chmod: --: No such file or directory' >&2; exit 1; fi
done
exec ${REAL_CHMOD} "$@"
`;

/** Logs every call to $MV_LOG; refuses a rename onto $FAIL_MV_TO; else runs the real mv. */
const MV_SHIM = `#!/bin/bash
printf '%s\\n' "$*" >> "$MV_LOG"
last=\${@: -1}
if [ -n "\${FAIL_MV_TO:-}" ] && [ "$last" = "$FAIL_MV_TO" ]; then exit 1; fi
exec ${REAL_MV} "$@"
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Box {
  dir: string;
  root: string;
  master: string;
  logs: string;
  stamp: string;
  mvLog: string;
  env: NodeJS.ProcessEnv;
}

function box(content = "dummy-login-A"): Box {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "r2-claude-config-")));
  dirs.push(dir);
  const root = join(dir, "config-root");
  const operator = join(dir, "operator");
  const logs = join(dir, "drive-logs");
  const bin = join(dir, "bin");
  for (const d of [root, operator, logs, bin]) mkdirSync(d);
  const master = join(operator, "login.json");
  writeFileSync(master, content, { mode: 0o600 });
  writeFileSync(join(bin, "mv"), MV_SHIM, { mode: 0o755 });
  writeFileSync(join(bin, "chmod"), BSD_CHMOD_SHIM, { mode: 0o755 });
  const mvLog = join(dir, "mv.log");
  return {
    dir,
    root,
    master,
    logs,
    stamp: join(logs, "claude-config.json"),
    mvLog,
    env: {
      PATH: [bin, "/usr/bin", "/bin"].join(delimiter),
      MV_LOG: mvLog,
    },
  };
}

function run(b: Box, args: string[], env: Record<string, string> = {}) {
  return spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...b.env, ...env },
    timeout: 20_000,
  });
}
const create = (b: Box, runId = "r2-t1", env: Record<string, string> = {}) =>
  run(b, ["create", b.root, runId, b.master, b.stamp], env);
/**
 * Round 2 N5: a create that must succeed before the test writes into its dir. It asserts the
 * status and the dir's path first, so a failed create (empty stdout) never lets a test write a
 * dummy login into the vitest cwd (the repo root).
 */
function createdDir(b: Box, runId = "r2-t1"): string {
  const r = create(b, runId);
  expect(r.status, r.stderr).toBe(0);
  const dir = r.stdout.trim();
  expect(dir).toBe(join(b.root, runId));
  return dir;
}
const finish = (b: Box, dir: string, env: Record<string, string> = {}) =>
  run(b, ["finish", dir, b.master, b.stamp], env);
const stampOf = (b: Box) => JSON.parse(readFileSync(b.stamp, "utf8")) as Record<string, unknown>;
const mvCalls = (b: Box) =>
  existsSync(b.mvLog) ? readFileSync(b.mvLog, "utf8").trim().split("\n").filter(Boolean) : [];
const mode = (p: string) => statSync(p).mode & 0o777;

describe("R2 G4: one fresh Claude config dir per trial (scripts/r2-claude-config.sh)", () => {
  it("(a) the dir's entry names at launch are exactly [the login file], copied in with mode 600", () => {
    const b = box();
    const r = create(b);
    expect(r.status, r.stderr).toBe(0);
    const dir = r.stdout.trim();
    expect(dir).toBe(join(b.root, "r2-t1"));
    expect(readdirSync(dir)).toEqual([LOGIN]);
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, LOGIN))).toBe(0o600);
    expect(readFileSync(join(dir, LOGIN), "utf8")).toBe("dummy-login-A");
    expect(stampOf(b)).toEqual({
      schema: "myco.r2-claude-config/1",
      runId: "r2-t1",
      entriesAtLaunch: [LOGIN],
      removedAtEnd: null,
    });
  });

  it("(b) the dir is gone after the run, and the stamp records it removed", () => {
    const b = box();
    const dir = createdDir(b);
    const r = finish(b, dir);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(b.root)).toEqual([]);
    expect(stampOf(b)).toMatchObject({ entriesAtLaunch: [LOGIN], removedAtEnd: true });
  });

  it("(c) a changed login is copied back atomically (temp file beside the master, then one rename)", () => {
    const b = box();
    const dir = createdDir(b);
    writeFileSync(join(dir, LOGIN), "dummy-login-ROTATED");
    const before = mvCalls(b).length;
    const r = finish(b, dir);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(b.master, "utf8")).toBe("dummy-login-ROTATED");
    expect(mode(b.master)).toBe(0o600);
    const ontoMaster = mvCalls(b)
      .slice(before)
      .filter((c) => c.endsWith(` ${b.master}`));
    expect(ontoMaster).toHaveLength(1);
    const operator = join(b.dir, "operator");
    expect(ontoMaster[0]).toMatch(
      new RegExp(`^-f -- ${operator}/\\.login\\.json\\.[A-Za-z0-9]{6} ${b.master}$`),
    );
    // Nothing but the master is left in the operator's directory.
    expect(readdirSync(operator)).toEqual(["login.json"]);
    expect(existsSync(dir)).toBe(false);
  });

  it("(c) an unchanged login is left alone: no write to the master at all", () => {
    const b = box();
    const dir = createdDir(b);
    const st = statSync(b.master);
    const r = finish(b, dir);
    expect(r.status, r.stderr).toBe(0);
    expect(mvCalls(b).filter((c) => c.endsWith(` ${b.master}`))).toEqual([]);
    const after = statSync(b.master);
    expect([after.ino, after.mtimeMs, after.size]).toEqual([st.ino, st.mtimeMs, st.size]);
    expect(readFileSync(b.master, "utf8")).toBe("dummy-login-A");
  });

  it("(d) no stamp field is derived from the login's contents, and no output carries them", () => {
    const stamps: string[] = [];
    const outputs: string[] = [];
    for (const [content, rotated] of [
      ["dummy-login-A", null],
      ["dummy-login-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", null],
      ["dummy-login-C", "dummy-login-C-refreshed-and-longer"],
    ] as const) {
      const b = box(content);
      const c = create(b);
      // Round 2 N5: create must have succeeded before anything is written into its dir.
      expect(c.status, c.stderr).toBe(0);
      const dir = c.stdout.trim();
      expect(dir).toBe(join(b.root, "r2-t1"));
      const atLaunch = readFileSync(b.stamp, "utf8");
      if (rotated !== null) writeFileSync(join(dir, LOGIN), rotated);
      const f = finish(b, dir);
      expect(f.status, f.stderr).toBe(0);
      const stamp = readFileSync(b.stamp, "utf8");
      stamps.push(atLaunch, stamp);
      outputs.push(c.stdout.replace(b.root, "<root>"), c.stderr, f.stdout, f.stderr);
      for (const text of [atLaunch, stamp, c.stdout, c.stderr, f.stdout, f.stderr]) {
        expect(text).not.toContain(content);
        if (rotated !== null) expect(text).not.toContain(rotated);
      }
      expect(Object.keys(JSON.parse(stamp) as object).sort()).toEqual([
        "entriesAtLaunch",
        "removedAtEnd",
        "runId",
        "schema",
      ]);
    }
    // Same run id: the stamps are byte-identical whatever the login held or whether it changed.
    expect(new Set(stamps.filter((_, i) => i % 2 === 0)).size).toBe(1);
    expect(new Set(stamps.filter((_, i) => i % 2 === 1)).size).toBe(1);
    expect(new Set(outputs.filter((_, i) => i % 4 === 0)).size).toBe(1);
  });

  it("a failed copy-back keeps the dir (the only current login), leaves the master alone, exits 4, and the next trial is refused", () => {
    const b = box();
    const dir = createdDir(b);
    writeFileSync(join(dir, LOGIN), "dummy-login-ROTATED");
    const r = finish(b, dir, { FAIL_MV_TO: b.master });
    expect(r.status).toBe(4);
    expect(r.stderr).toContain("REFUSED: LOGIN_COPY_BACK_FAILED");
    expect(readFileSync(join(dir, LOGIN), "utf8")).toBe("dummy-login-ROTATED");
    expect(readFileSync(b.master, "utf8")).toBe("dummy-login-A");
    expect(readdirSync(join(b.dir, "operator"))).toEqual(["login.json"]);
    expect(stampOf(b)).toMatchObject({ removedAtEnd: false });
    const next = run(b, ["create", b.root, "r2-t2", b.master, join(b.logs, "next.json")]);
    expect(next.status).toBe(3);
    expect(next.stderr).toContain("REFUSED: CLAUDE_CONFIG_LEFTOVER");
  });

  it("a symbolic link planted in place of the trial's login is never followed: no host file reaches the master (round 2 N2)", () => {
    // finish runs on the host. A trial that swaps its login for a link to some other host file
    // (here a dummy "host secret") must not get that file copied over the master, from where the
    // next trial's container would receive it. The `regular_file "$login"` check in finish
    // stops it.
    const b = box();
    const dir = createdDir(b);
    const secret = join(b.dir, "host-secret.txt");
    writeFileSync(secret, "dummy-host-secret", { mode: 0o600 });
    rmSync(join(dir, LOGIN));
    symlinkSync(secret, join(dir, LOGIN));
    const st = statSync(b.master);
    const r = finish(b, dir);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(b.master, "utf8")).toBe("dummy-login-A");
    const after = statSync(b.master);
    expect([after.ino, after.mtimeMs]).toEqual([st.ino, st.mtimeMs]);
    expect(mvCalls(b).filter((c) => c.endsWith(` ${b.master}`))).toEqual([]);
    expect(readdirSync(join(b.dir, "operator"))).toEqual(["login.json"]);
    expect(readFileSync(secret, "utf8")).toBe("dummy-host-secret");
    expect(existsSync(dir)).toBe(false);
    expect(stampOf(b)).toMatchObject({ removedAtEnd: true });
    for (const text of [r.stdout, r.stderr]) expect(text).not.toContain("dummy-host-secret");
  });

  it("a master that cannot be compared (gone) is a copy-back failure: the dir is kept", () => {
    const b = box();
    const dir = createdDir(b);
    rmSync(b.master);
    const r = finish(b, dir);
    expect(r.status).toBe(4);
    expect(existsSync(join(dir, LOGIN))).toBe(true);
    expect(stampOf(b)).toMatchObject({ removedAtEnd: false });
  });

  it("is never shared or reused: a dir or any entry left in the root refuses the next create", () => {
    const b = box();
    expect(create(b).status).toBe(0);
    const again = run(b, ["create", b.root, "r2-t1", b.master, join(b.logs, "again.json")]);
    expect(again.status).toBe(3);
    expect(again.stderr).toContain("REFUSED: CLAUDE_CONFIG_LEFTOVER");
    const c = box();
    writeFileSync(join(c.root, "stray"), "");
    expect(create(c).status).toBe(3);
  });

  it("refuses unplain paths, a symbolic-link master, a missing root and an existing stamp", () => {
    const b = box();
    const link = join(b.dir, "link.json");
    symlinkSync(b.master, link);
    for (const [args, code] of [
      [["create", "rel/root", "r2-t1", b.master, b.stamp], "CLAUDE_CONFIG_ROOT_INVALID"],
      [["create", `${b.root}/../x`, "r2-t1", b.master, b.stamp], "CLAUDE_CONFIG_ROOT_INVALID"],
      [["create", join(b.dir, "nope"), "r2-t1", b.master, b.stamp], "CLAUDE_CONFIG_ROOT_INVALID"],
      [["create", b.root, "../x", b.master, b.stamp], "RUN_ID_INVALID"],
      [["create", b.root, "r2-t1", link, b.stamp], "LOGIN_FILE_INVALID"],
      [["create", b.root, "r2-t1", "login.json", b.stamp], "LOGIN_FILE_INVALID"],
    ] as const) {
      const r = run(b, [...args]);
      expect(r.status, code).toBe(2);
      expect(r.stderr).toContain(`REFUSED: ${code}`);
    }
    writeFileSync(b.stamp, "{}");
    const r = create(b);
    expect(r.stderr).toContain("REFUSED: STAMP_EXISTS");
    expect(readdirSync(b.root)).toEqual([]);
  });
});

/**
 * (e) is a regression guard, per the lead's ruling on #1349 (issuecomment-7690025269): main
 * already refuses CLAUDE_CODE_OAUTH_TOKEN, so (e) cannot fail before the code. It guards that the
 * refusal stays; dropping the token from PAID_ROUTE_ENV fails it.
 */
describe("R2 G4 (e): the route keeps refusing token variables (option 2 rejected)", () => {
  it("CLAUDE_CODE_OAUTH_TOKEN is in PAID_ROUTE_ENV, never passed to claude, and refused even when allowlisted", () => {
    const r = spawnSync(
      "python3",
      ["-I", "-B", join(ROOT, "test/benchmark/r2_paid_route_check.py"), ROOT],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      inPaidRouteEnv: true,
      inChildEnvKeys: false,
      passedToChild: false,
      widenedAllowlist: "PAID_API_ROUTE_REFUSED",
    });
  });
});
