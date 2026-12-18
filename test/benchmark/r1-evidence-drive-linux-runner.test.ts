/**
 * #1193: scripts/r1-evidence-drive.sh launching the R1 runner through scripts/r1-runner-docker.sh
 * inside the pinned Linux runner image, with fakes only: a fake docker daemon process spawned by
 * the test harness (outside the driver's process tree, so the host process sweep can never reach
 * or kill the fake container), a stub `docker` CLI on PATH talking to that daemon, a stub `df`,
 * a scratch VM lock path, and the real `scripts/r1-runner-docker.sh`,
 * `scripts/r1-runner-bound.mjs`, `scripts/r1-trial-procs.py`, `scripts/r1-stamp-check.ts` and
 * `scripts/r1-evidence-watchdog.sh`. No VM, real Docker, model call or real lock is touched.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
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
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  R1_CURRENT_PREREG,
  R2_CURRENT_PREREG,
  readDriverRefusals,
} from "../../src/benchmark/upstream/prereg.ts";
import {
  RUN_STAMP_SCHEMA,
  resultTxtPath,
  runStampSha256,
} from "../../src/benchmark/upstream/r1-grade.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const DRIVER = join(ROOT, "scripts/r1-evidence-drive.sh");
const WATCHDOG = join(ROOT, "scripts/r1-evidence-watchdog.sh");
const WRAPPER = join(ROOT, "scripts/r1-runner-docker.sh");
const PROCS = join(ROOT, "scripts/r1-trial-procs.py");
const STAMP_CHECK = join(ROOT, "scripts/r1-stamp-check.ts");
const REAL_TSX = join(ROOT, "node_modules/.bin/tsx");

const FLEET_IMAGE = `127.0.0.1:5000/myco-r1-fleet@sha256:${"b".repeat(64)}`;
const RUNNER_IMAGE =
  "127.0.0.1:55097/myco-r1-runner@sha256:8ee5798395b5f1c79f320c4ef630878058216f6d3683f3c39943ad2afeeb0716";
/** The runner digest docker resolves for RUNNER_IMAGE by default (the stub's RepoDigests). */
const RUNNER_DIGEST = RUNNER_IMAGE.slice(RUNNER_IMAGE.indexOf("@") + 1);
const OTHER_RUNNER_DIGEST = `sha256:${"9".repeat(64)}`;
const CLAUDE_CONFIG_DIR = "/var/lib/myco/claude-config";
const TASK = "ef9d12bd";
const PREFIX = "r1l-test";
const RUN_ID = `${PREFIX}-${TASK}`;
const CONTAINER_NAME = `myco-r1-runner-${RUN_ID}`;
const GATE = "/opt/gate mcp --evidence-root /tmp/ev --task {taskId} --run {runId}";
const SLOW = { timeout: 120_000 };

type Fields = Record<string, unknown>;

const LINUX_HOST = {
  os: "linux",
  kernel: "6.8.0-117-generic",
  arch: "arm64",
  container: true,
  userns: {
    apparmorRestrictUnprivilegedUserns: "0",
    unprivilegedUsernsClone: "1",
    maxUserNamespaces: "15447",
  },
};

const DARWIN_HOST = {
  os: "darwin",
  kernel: "24.6.0",
  arch: "arm64",
  container: false,
  userns: {
    apparmorRestrictUnprivilegedUserns: null,
    unprivilegedUsernsClone: null,
    maxUserNamespaces: null,
  },
};

function stampFields(over: Fields = {}): Fields {
  const body: Fields = {
    schema: RUN_STAMP_SCHEMA,
    runId: RUN_ID,
    taskId: TASK,
    arm: "self-check",
    resultTxt: resultTxtPath("claude-sonnet-5-5", "chrome", TASK),
    harness: { commit: "c".repeat(40) },
    imports: { layout: "x", staged: {}, checkout: {} },
    routeSha256: "d".repeat(64),
    turnTimeout: { seconds: 100, source: "explicit" },
    recordingUpdate: "off",
    runnerHost: LINUX_HOST,
    // #1198 round 2: the runner image docker resolved, sealed by the launcher.
    runnerImageDigest: RUNNER_DIGEST,
    ...over,
  };
  for (const [k, v] of Object.entries(body)) if (v === undefined) delete body[k];
  return { ...body, sha256: runStampSha256(body as never) };
}
const stampJson = (over: Fields = {}) => `${JSON.stringify(stampFields(over))}\n`;
const shaOf = (over: Fields = {}) => stampFields(over).sha256 as string;

/**
 * Host tsx stub: passes r1-stamp-check.ts through to the real tsx; records any host r1-launch.ts
 * invocation, checks the lock, and writes the fixture stamp into the run dir.
 */
const STUB_TSX = `#!/bin/bash
case "$1" in */r1-stamp-check.ts) check=$1; shift; printf '%s\\n' "$@" > "$STUB_DIR/stamp-check-argv"; exec "$REAL_TSX" "$check" "$@" ;; esac
echo "--- host-call" >> "$STUB_DIR/host-calls"
printf '%s\\n' "$@" >> "$STUB_DIR/host-calls"
if python3 -I -c '
import fcntl, sys
f = open(sys.argv[1], "a")
try:
    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(1)
' "$MYCO_VM_LOCK_PATH"; then echo free > "$STUB_DIR/lock-during"; else echo held > "$STUB_DIR/lock-during"; fi
root= prefix= task=
while [ $# -gt 0 ]; do
  case "$1" in
    --results-root) root=$2; shift ;;
    --run-prefix) prefix=$2; shift ;;
    --task) task=$2; shift ;;
  esac
  shift
done
run="$root/$prefix-$task"
mkdir "$run"
if [ -f "$STUB_DIR/stamp.json" ]; then cat "$STUB_DIR/stamp.json" > "$run/myco-run-stamp.json"; fi
exit "\${STUB_EXIT:-0}"
`;

/**
 * Fake docker daemon spawned directly by the test harness (outside the driver's process tree and
 * registered groups). When the stub `docker run` drops a start request into `$STUB_DIR/daemon/`,
 * this daemon spawns `container_worker.py` as ITS OWN child in its own session, so the host
 * process sweep (`r1-trial-procs.py`) can NEVER find or kill the container: only `docker kill` /
 * `docker rm -f` (or container exit) can stop it.
 */
const FAKE_DOCKERD_PY = `import os, signal, subprocess, sys, time
stub_dir = sys.argv[1]
req_dir = os.path.join(stub_dir, "daemon")
os.makedirs(req_dir, exist_ok=True)
open(os.path.join(stub_dir, "daemon-ready"), "w").close()
children = []
while True:
    for name in sorted(os.listdir(req_dir)):
        if not name.startswith("start.") or name.endswith(".tmp"):
            continue
        path = os.path.join(req_dir, name)
        cname = name[len("start."):]
        try:
            with open(path) as f:
                mode = f.read().strip()
            os.remove(path)
        except OSError:
            continue
        p = subprocess.Popen(
            [sys.executable, "-I", os.path.join(stub_dir, "container_worker.py"), mode, stub_dir, cname],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        children.append(p)
    # Reap finished container workers so they never linger as zombies.
    children = [p for p in children if p.poll() is None]
    time.sleep(0.01)
`;

/**
 * Container worker owned by `FAKE_DOCKERD_PY` (outside the trial's process tree). Modes:
 * - "ignore": ignores SIGTERM, SIGINT and SIGHUP; lives until SIGKILLed via `docker kill` / `rm`.
 * - "slow": exits 2 s after SIGTERM.
 */
const CONTAINER_WORKER_PY = `import os, signal, sys, time
mode, stub_dir, cname = sys.argv[1], sys.argv[2], sys.argv[3]
pid_file = os.path.join(stub_dir, f"container-{cname}.pid")
with open(pid_file + ".tmp", "w") as f:
    f.write(str(os.getpid()))
os.rename(pid_file + ".tmp", pid_file)
if mode == "ignore":
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, signal.SIG_IGN)
elif mode == "slow":
    def on_term(*_):
        time.sleep(2)
        os._exit(0)
    signal.signal(signal.SIGTERM, on_term)
open(os.path.join(stub_dir, "container-started"), "w").close()
while True:
    time.sleep(1)
`;

/**
 * Stub `docker` CLI on PATH simulating `stat` probe, `run`, `container inspect`, `kill`, and `rm`.
 * Fault injection files in `$STUB_DIR`:
 * - `hang-inspect`: `inspect` sleeps 300 s (simulating a hung docker daemon).
 * - `hang-kill`: `kill` sleeps 300 s (simulating a hung `docker kill`).
 * - `slow-inspect`: sleeps the seconds written in the file before answering `inspect`.
 * - `error-inspect`: `inspect` prints the file contents to stderr and exits 1.
 * - `fail-kill`: `kill` and `rm` print daemon error and exit 1 without killing the container.
 * - `ghost-container`: `inspect` reports `true`; `kill` and `rm` exit 0 without killing.
 * - `stopped-container`: an exited container `--rm` has not removed yet (#1368 round 2 B1):
 *   `inspect` reports `false` until `rm` (in a context the stub knows) removes it, and the flag.
 */
const STUB_DOCKER = `#!/bin/bash
set -u
echo "$*" >> "$STUB_DIR/docker-ops"
sub=\${1:-}
# #1368: every call's DOCKER_CONTEXT, beside its argv.
echo "\${DOCKER_CONTEXT:-<unset>} $*" >> "$STUB_DIR/docker-context-ops"
# #1368: a context store. With $STUB_DIR/contexts present, a DOCKER_CONTEXT that names no file
# there fails every command, as real docker does; \`context inspect NAME\` prints NAME's file (its
# endpoint). Without it, \`context inspect NAME\` answers a fake unix endpoint for NAME.
ctx=\${DOCKER_CONTEXT:-default}
if [ -d "$STUB_DIR/contexts" ] && [ ! -f "$STUB_DIR/contexts/$ctx" ]; then
  echo "context \\"$ctx\\": context not found: no such file or directory" >&2
  exit 1
fi
if [ "$sub" = context ]; then
  if [ "\${2:-}" != inspect ]; then echo "stub docker: unexpected: $*" >&2; exit 1; fi
  name=\${@: -1}
  if [ -d "$STUB_DIR/contexts" ]; then
    if [ ! -f "$STUB_DIR/contexts/$name" ]; then echo "context \\"$name\\" does not exist" >&2; exit 1; fi
    cat "$STUB_DIR/contexts/$name"
  else
    printf 'unix:///var/run/fake-%s.sock\\n' "$name"
  fi
  exit 0
fi
# #1368: per-context images. With $STUB_DIR/image-store present, an image exists in a context only
# when $STUB_DIR/image-store/<context> lists its reference: \`image inspect\` of any other
# reference fails as docker's does, and \`run\` refuses an absent digest reference.
in_store() {
  [ ! -d "$STUB_DIR/image-store" ] || grep -qxF -- "$1" "$STUB_DIR/image-store/$ctx" 2>/dev/null
}
if [ "$sub" = image ] && [ "\${2:-}" = inspect ]; then
  if [ -f "$STUB_DIR/daemon-unreachable" ]; then
    echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" >&2
    exit 1
  fi
  if ! in_store "\${@: -1}"; then
    echo "Error response from daemon: No such image: \${@: -1}" >&2
    exit 1
  fi
fi
if [ "$sub" = run ] && [ -d "$STUB_DIR/image-store" ]; then
  for a in "$@"; do
    if [[ $a =~ ^[a-z0-9].*@sha256:[0-9a-f]{64}$ ]] && ! in_store "$a"; then
      echo "Unable to find image '$a' locally" >&2
      exit 125
    fi
  done
fi
if [ "$sub" = image ]; then
  # #1198 round 2: the driver's runner digest resolution, \`docker image inspect --format
  # '{{json .RepoDigests}}' REF\`. Answers $STUB_DIR/repo-digests if present, else the requested
  # reference itself; $STUB_DIR/image-inspect-fail makes it fail like an image docker lacks.
  echo "$*" >> "$STUB_DIR/image-inspect-calls"
  if [ "\${2:-}" != inspect ]; then echo "stub docker: unexpected: $*" >&2; exit 1; fi
  if [ -f "$STUB_DIR/image-inspect-fail" ]; then
    echo "Error: No such image: \${@: -1}" >&2
    exit 1
  fi
  if [ -f "$STUB_DIR/repo-digests" ]; then cat "$STUB_DIR/repo-digests"; else printf '["%s"]\\n' "\${@: -1}"; fi
  exit 0
fi
if [ "$sub" = container ]; then
  shift
  sub=\${1:-}
fi

case "$sub" in
  run)
    # Socket GID probe from r1-runner-docker.sh
    for a in "$@"; do
      if [ "$a" = "--entrypoint" ]; then
        echo 991
        exit 0
      fi
    done

    {
      echo "--- docker-run"
      printf '%s\\n' docker "$@"
    } >> "$STUB_DIR/docker-run-calls"
    echo $$ > "$STUB_DIR/docker-run.pid"

    # R2 G4: what the container finds in its Claude config dir at launch, and (when
    # $STUB_DIR/rotate-login exists) a login refreshed inside the trial.
    prevv=
    for a in "$@"; do
      if [ "$prevv" = -v ]; then
        case "$a" in
          *:/home/runner/.claude-config)
            cfg=\${a%:/home/runner/.claude-config}
            case "$cfg" in
              /?*)
                if [ -d "$cfg" ]; then
                  ls -A "$cfg" > "$STUB_DIR/config-entries" 2>/dev/null || true
                  if [ -f "$STUB_DIR/rotate-login" ]; then cat "$STUB_DIR/rotate-login" > "$cfg/.credentials.json"; fi
                fi
                ;;
            esac
            ;;
        esac
      fi
      prevv=$a
    done

    if python3 -I -c '
import fcntl, sys
f = open(sys.argv[1], "a")
try:
    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(1)
' "$MYCO_VM_LOCK_PATH"; then echo free > "$STUB_DIR/lock-during"; else echo held > "$STUB_DIR/lock-during"; fi

    cname= root= prefix= task=
    args=("$@")
    i=0
    while [ "$i" -lt "\${#args[@]}" ]; do
      case "\${args[$i]}" in
        --name) cname=\${args[$((i+1))]}; i=$((i+1)) ;;
        --results-root) root=\${args[$((i+1))]}; i=$((i+1)) ;;
        --run-prefix) prefix=\${args[$((i+1))]}; i=$((i+1)) ;;
        --task) task=\${args[$((i+1))]}; i=$((i+1)) ;;
      esac
      i=$((i+1))
    done

    if [ -n "$root" ] && [ -n "$prefix" ] && [ -n "$task" ]; then
      run="$root/$prefix-$task"
      mkdir -p "$run"
      if [ -f "$STUB_DIR/stamp.json" ]; then
        cat "$STUB_DIR/stamp.json" > "$run/myco-run-stamp.json"
      fi
      # #1399: the fleet desktop ledger the run's desktops would leave, when the test gives one.
      if [ -f "$STUB_DIR/ledger.jsonl" ]; then
        cat "$STUB_DIR/ledger.jsonl" > "$run/myco-fleet-desktops.jsonl"
      fi
    fi

    mode=\${STUB_CONTAINER_MODE:-fast}
    if [ "$mode" = fast ]; then
      exit "\${STUB_EXIT:-0}"
    fi

    # Ask fake dockerd (outside the trial's process tree) to spawn the container worker.
    printf '%s\\n' "$mode" > "$STUB_DIR/daemon/start.$cname.tmp"
    mv "$STUB_DIR/daemon/start.$cname.tmp" "$STUB_DIR/daemon/start.$cname"
    while [ ! -f "$STUB_DIR/container-$cname.pid" ]; do sleep 0.01; done
    cpid=$(cat "$STUB_DIR/container-$cname.pid")

    # Forward SIGTERM to container like real docker run (if container ignores it, docker run waits).
    trap 'kill -TERM "$cpid" 2>/dev/null || true' TERM INT HUP QUIT
    while kill -0 "$cpid" 2>/dev/null; do
      sleep 0.05 &
      wait $! 2>/dev/null || true
    done
    rm -f "$STUB_DIR/container-$cname.pid"
    exit "\${STUB_EXIT:-0}"
    ;;

  inspect)
    cname="\${@: -1}"
    echo inspect >> "$STUB_DIR/inspect-calls"
    if [ -f "$STUB_DIR/hang-inspect" ]; then
      echo $$ >> "$STUB_DIR/hung-docker-pids"
      sleep 300 &
      echo $! >> "$STUB_DIR/hung-docker-pids"
      touch "$STUB_DIR/inspect-hung"
      wait
      exit 0
    fi
    if [ -f "$STUB_DIR/slow-inspect" ]; then
      sleep "$(cat "$STUB_DIR/slow-inspect")"
    fi
    if [ -f "$STUB_DIR/error-inspect" ]; then
      msg=$(cat "$STUB_DIR/error-inspect")
      if [ -n "$msg" ]; then printf '%s\\n' "$msg" >&2; fi
      exit 1
    fi
    if [ -f "$STUB_DIR/ghost-container" ]; then
      echo true
      exit 0
    fi
    if [ -f "$STUB_DIR/stopped-container" ]; then
      echo false
      exit 0
    fi
    pidfile="$STUB_DIR/container-$cname.pid"
    if [ -f "$pidfile" ]; then
      cpid=$(cat "$pidfile")
      if kill -0 "$cpid" 2>/dev/null; then
        echo true
        exit 0
      fi
      echo false
      exit 0
    fi
    echo "Error: No such object: $cname" >&2
    exit 1
    ;;

  kill)
    sig=KILL
    cname=""
    shift
    while [ $# -gt 0 ]; do
      case "$1" in
        --signal=*) sig=\${1#--signal=} ;;
        -s|--signal) sig=$2; shift ;;
        *) cname=$1 ;;
      esac
      shift
    done
    if [ -f "$STUB_DIR/hang-kill" ]; then
      echo $$ >> "$STUB_DIR/hung-docker-pids"
      sleep 300 &
      echo $! >> "$STUB_DIR/hung-docker-pids"
      wait
      exit 0
    fi
    if [ -f "$STUB_DIR/fail-kill" ]; then
      echo "Cannot connect to the Docker daemon" >&2
      exit 1
    fi
    if [ -f "$STUB_DIR/ghost-container" ]; then
      exit 0
    fi
    pidfile="$STUB_DIR/container-$cname.pid"
    if [ -f "$pidfile" ]; then
      cpid=$(cat "$pidfile")
      kill "-$sig" "$cpid" 2>/dev/null || true
      exit 0
    fi
    echo "Error: No such container: $cname" >&2
    exit 1
    ;;

  rm)
    cname="\${@: -1}"
    if [ -f "$STUB_DIR/fail-kill" ]; then
      echo "Cannot connect to the Docker daemon" >&2
      exit 1
    fi
    if [ -f "$STUB_DIR/ghost-container" ]; then
      exit 0
    fi
    if [ -f "$STUB_DIR/stopped-container" ]; then
      rm -f "$STUB_DIR/stopped-container"
      exit 0
    fi
    pidfile="$STUB_DIR/container-$cname.pid"
    if [ -f "$pidfile" ]; then
      cpid=$(cat "$pidfile")
      kill -KILL "$cpid" 2>/dev/null || true
      rm -f "$pidfile"
      exit 0
    fi
    echo "Error: No such container: $cname" >&2
    exit 1
    ;;

  *)
    echo "stub docker: unexpected subcommand: $*" >&2
    exit 1
    ;;
esac
`;

/**
 * Stub `df -Pk`: reports FAKE_DF_FREE_KIB free.
 *
 * #1241: while `$STUB_DIR/df-hold` exists, a df called by the watchdog blocks until the test
 * writes `$STUB_DIR/df-release` (or the scratch dir is gone). Each monitor tick of
 * `r1-evidence-watchdog.sh` computes the elapsed time, reads df, then checks the wall cap, so
 * the wall cap cannot fire before the release. The test releases once the container runs and
 * any fault is in place. The wall cap still has to fire by itself after the release. The
 * watchdog's df runs in a `$(...)` subshell that keeps the watchdog's argv; the driver's own
 * startup df (its parent is the driver) is never held, so the driver's startup is not slowed.
 */
const STUB_DF = `#!/bin/bash
if [ -f "$STUB_DIR/df-hold" ]; then
  case "$(ps -ww -o args= -p "$PPID" 2>/dev/null)" in
    *r1-evidence-watchdog.sh*)
      while [ ! -f "$STUB_DIR/df-release" ] && [ -d "$STUB_DIR" ]; do sleep 0.02; done
      ;;
  esac
fi
echo "Filesystem 1024-blocks Used Available Capacity Mounted"
free=$FAKE_DF_FREE_KIB
echo "fake 99999999 1 $free 1% /"
`;

interface Fixture {
  dir: string;
  bin: string;
  stub: string;
  lock: string;
  myco: string;
  osworld: string;
  python: string;
  claude: string;
  results: string;
  env: NodeJS.ProcessEnv;
  args: string[];
}

interface FixtureOptions {
  arm?: string;
  gate?: string;
  runnerImage?: string | null;
  claudeConfigDir?: string | null;
  hostPlaceholders?: boolean;
  stamp?: string | null;
  env?: Record<string, string>;
  driver?: string;
  wrapper?: string;
  procs?: string;
  stampCheck?: string;
  /** v7's runner digest for the stamp check; null: the real committed v7 (its registered digest). */
  registeredRunnerDigest?: string | null;
  /**
   * #1399: the R2 pre-registration copy's runner digest (`harness.runner.runnerImageDigest`, the
   * field v7 pins it under, as a frozen R2 would); default RUNNER_DIGEST. `"draft"`: the
   * committed R2 draft's bytes unchanged (which pin R2_REGISTERED_RUNNER_DIGEST since ruling
   * outer-20261217T0545Z-r2-runner-digest). `"absent"`: the committed draft with its
   * `harness.runner` removed, a pre-registration that pins no runner digest.
   */
  r2RegisteredRunnerDigest?: string;
  /** What the stub's `docker image inspect` prints for RepoDigests (default: the requested ref). */
  repoDigests?: string;
  resultsOverride?: string;
  startDaemon?: boolean;
  /** #1241: hold the watchdog's df (and so its wall-cap check) until `releaseWatchdogDf`. */
  holdWatchdogDf?: boolean;
}

const made: Fixture[] = [];
const spawned: ChildProcess[] = [];
const scratch: string[] = [];

function scratchDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

function fixture(opts: FixtureOptions = {}): Fixture {
  const dir = scratchDir("myco-r1-linux-drive-");
  const bin = join(dir, "bin");
  const stub = join(dir, "stub");
  const myco = join(dir, "myco");
  const osworld = join(dir, "osworld");
  const results = opts.resultsOverride ?? join(dir, "results");
  for (const d of [
    bin,
    stub,
    join(stub, "daemon"),
    join(myco, "scripts"),
    join(myco, "node_modules/.bin"),
    osworld,
  ])
    mkdirSync(d, { recursive: true });
  const exe = (path: string, body: string) => writeFileSync(path, body, { mode: 0o755 });
  exe(join(bin, "docker"), STUB_DOCKER);
  exe(join(bin, "df"), STUB_DF);
  if (opts.holdWatchdogDf) writeFileSync(join(stub, "df-hold"), "");
  symlinkSync(join(ROOT, "scripts/vm-lock.sh"), join(myco, "scripts/vm-lock.sh"));
  symlinkSync(join(ROOT, "scripts/r1-runner-bound.mjs"), join(myco, "scripts/r1-runner-bound.mjs"));
  if (opts.procs) writeFileSync(join(myco, "scripts/r1-trial-procs.py"), opts.procs);
  else symlinkSync(PROCS, join(myco, "scripts/r1-trial-procs.py"));
  if (opts.driver) writeFileSync(join(myco, "scripts/r1-evidence-drive.sh"), opts.driver);
  else symlinkSync(DRIVER, join(myco, "scripts/r1-evidence-drive.sh"));
  if (opts.wrapper) writeFileSync(join(myco, "scripts/r1-runner-docker.sh"), opts.wrapper);
  else symlinkSync(WRAPPER, join(myco, "scripts/r1-runner-docker.sh"));
  symlinkSync(join(ROOT, "scripts/r2-claude-config.sh"), join(myco, "scripts/r2-claude-config.sh"));
  if (opts.registeredRunnerDigest === null)
    // The real stamp check against the committed v7 (its registered runner digest).
    symlinkSync(STAMP_CHECK, join(myco, "scripts/r1-stamp-check.ts"));
  else {
    // #1198 round 2: the real stamp check's bytes (or a mutant's), copied so its repository root
    // is this fixture checkout (src linked to the real one), against a copy of v7 whose runner
    // digest is filled with `registeredRunnerDigest` (default RUNNER_DIGEST), as the
    // coordinator will fill it.
    writeFileSync(
      join(myco, "scripts/r1-stamp-check.ts"),
      opts.stampCheck ?? readFileSync(STAMP_CHECK),
    );
    symlinkSync(join(ROOT, "src"), join(myco, "src"));
    const prereg = JSON.parse(readFileSync(join(ROOT, R1_CURRENT_PREREG), "utf8")) as {
      harness: { runner: { runnerImageDigest: unknown } };
    };
    prereg.harness.runner.runnerImageDigest = opts.registeredRunnerDigest ?? RUNNER_DIGEST;
    mkdirSync(dirname(join(myco, R1_CURRENT_PREREG)), { recursive: true });
    writeFileSync(join(myco, R1_CURRENT_PREREG), JSON.stringify(prereg));
    // #1399: R2 mode's stamp check reads R2_CURRENT_PREREG from this checkout too.
    mkdirSync(dirname(join(myco, R2_CURRENT_PREREG)), { recursive: true });
    if (opts.r2RegisteredRunnerDigest === "draft")
      cpSync(join(ROOT, R2_CURRENT_PREREG), join(myco, R2_CURRENT_PREREG));
    else {
      const r2 = JSON.parse(readFileSync(join(ROOT, R2_CURRENT_PREREG), "utf8")) as {
        harness: { runner?: { runnerImageDigest: unknown } };
      };
      if (opts.r2RegisteredRunnerDigest === "absent") delete r2.harness.runner;
      else
        r2.harness.runner = { runnerImageDigest: opts.r2RegisteredRunnerDigest ?? RUNNER_DIGEST };
      writeFileSync(join(myco, R2_CURRENT_PREREG), JSON.stringify(r2));
    }
  }
  if (opts.repoDigests !== undefined) writeFileSync(join(stub, "repo-digests"), opts.repoDigests);
  writeFileSync(join(myco, "scripts/r1-launch.ts"), "// stub: never run\n");
  exe(join(myco, "node_modules/.bin/tsx"), STUB_TSX);
  writeFileSync(join(stub, "container_worker.py"), CONTAINER_WORKER_PY);
  writeFileSync(join(stub, "fake_dockerd.py"), FAKE_DOCKERD_PY);

  if (opts.startDaemon) {
    const daemon = spawn("python3", ["-I", join(stub, "fake_dockerd.py"), stub], {
      stdio: "ignore",
      detached: true,
    });
    spawned.push(daemon);
  }

  const arm = opts.arm ?? "self-check";
  const gate = opts.gate ?? (arm === "gate-before-done" ? GATE : "");
  const stamp = opts.stamp === undefined ? stampJson({ arm }) : opts.stamp;
  if (stamp !== null) writeFileSync(join(stub, "stamp.json"), stamp);

  const python = join(dir, "python");
  const claude = join(dir, "claude");
  exe(python, "#!/bin/bash\nexit 99\n");
  exe(claude, "#!/bin/bash\nexit 99\n");
  const lock = join(dir, "scratch-vm.lock");
  const env: NodeJS.ProcessEnv = {
    PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(
      delimiter,
    ),
    HOME: dir,
    STUB_DIR: stub,
    REAL_TSX,
    MYCO_VM_LOCK_PATH: lock,
    FAKE_DF_FREE_KIB: String(50 * 1024 * 1024),
    ...(opts.runnerImage === null
      ? {}
      : { MYCO_R1_RUNNER_IMAGE: opts.runnerImage ?? RUNNER_IMAGE }),
    ...(opts.claudeConfigDir === null
      ? {}
      : { MYCO_R1_CLAUDE_CONFIG_DIR: opts.claudeConfigDir ?? CLAUDE_CONFIG_DIR }),
    ...opts.env,
  };
  const args = [
    opts.hostPlaceholders ? "-" : osworld,
    myco,
    opts.hostPlaceholders ? "-" : python,
    FLEET_IMAGE,
    TASK,
    arm,
    PREFIX,
    results,
    opts.hostPlaceholders ? "-" : claude,
    gate,
  ];
  const f = { dir, bin, stub, lock, myco, osworld, python, claude, results, env, args };
  made.push(f);
  return f;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const r = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 && !r.stdout.includes("Z");
}

function stopLeftovers(): void {
  const kill = (target: number) => {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // Already gone.
    }
  };
  for (const child of spawned.splice(0)) if (child.pid && child.exitCode === null) kill(-child.pid);
  for (const f of made.splice(0)) {
    for (const flag of [
      "ghost-container",
      "hang-inspect",
      "hang-kill",
      "slow-inspect",
      "error-inspect",
      "fail-kill",
    ])
      rmSync(join(f.stub, flag), { force: true });
    for (const logFile of [
      join(f.results, "drive-logs", RUN_ID, "progress.log"),
      join(f.results, "drive-logs", `${RUN_ID}.watchdog.log`),
    ]) {
      if (!existsSync(logFile)) continue;
      for (const m of readFileSync(logFile, "utf8").matchAll(/KEEPER pid (\d+)/g)) {
        const kpid = Number(m[1]);
        if (kpid > 1) {
          kill(-kpid);
          kill(kpid);
        }
      }
    }
    const hungPath = join(f.stub, "hung-docker-pids");
    if (existsSync(hungPath)) {
      for (const line of readFileSync(hungPath, "utf8").split(/\s+/)) {
        const hpid = Number(line);
        if (hpid > 1) {
          kill(-hpid);
          kill(hpid);
        }
      }
    }
    for (const name of ["docker-run.pid", `container-${CONTAINER_NAME}.pid`]) {
      const p = join(f.stub, name);
      if (existsSync(p)) {
        const pid = Number(readFileSync(p, "utf8").trim());
        if (pid > 1) kill(pid);
      }
    }
  }
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
}
afterEach(stopLeftovers);

function drive(f: Fixture, driver = DRIVER, env: Record<string, string> = {}) {
  return spawnSync("bash", [driver, ...f.args], {
    encoding: "utf8",
    timeout: 90_000,
    env: { ...f.env, ...env },
  });
}

function dockerRunCalls(f: Fixture): string[][] {
  const path = join(f.stub, "docker-run-calls");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("--- docker-run\n")
    .slice(1)
    .map((c) => c.split("\n").slice(0, -1));
}

function dockerOps(f: Fixture): string[] {
  const path = join(f.stub, "docker-ops");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

function hostCalls(f: Fixture): string[][] {
  const path = join(f.stub, "host-calls");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("--- host-call\n")
    .slice(1)
    .map((c) => c.split("\n").slice(0, -1));
}

function hungDockerPids(f: Fixture): number[] {
  const path = join(f.stub, "hung-docker-pids");
  if (!existsSync(path)) return [];
  return [
    ...new Set(
      readFileSync(path, "utf8")
        .split(/\s+/)
        .map(Number)
        .filter((n) => n > 1),
    ),
  ];
}

function lockFree(lock: string): boolean {
  const r = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      'import fcntl,sys\nf=open(sys.argv[1],"a")\ntry:\n fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError:\n sys.exit(1)',
      lock,
    ],
    { encoding: "utf8" },
  );
  return r.status === 0;
}

function record(f: Fixture): string | null {
  const path = join(f.results, "RECORD.md");
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(path: string, ms = 30_000, every = 25): Promise<void> {
  const until = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${path}`);
    await sleep(every);
  }
}

async function waitForLockFree(lock: string, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!lockFree(lock)) {
    if (Date.now() > until) throw new Error("keeper never released the lock");
    await sleep(150);
  }
}

/** #1241: lets a held watchdog df (`holdWatchdogDf`) return, so its wall-cap check can run. */
function releaseWatchdogDf(f: Fixture): void {
  writeFileSync(join(f.stub, "df-release"), "");
}

function exited(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((res) => child.on("exit", (code, signal) => res({ code, signal })));
}

function expectedDockerRunArgv(f: Fixture, arm: string, gate = ""): string[] {
  return [
    "docker",
    "run",
    "--rm",
    "--init",
    "--name",
    CONTAINER_NAME,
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
    `${f.results}:${f.results}`,
    "-v",
    `${CLAUDE_CONFIG_DIR}:/home/runner/.claude-config`,
    "-e",
    "CLAUDE_CONFIG_DIR=/home/runner/.claude-config",
    RUNNER_IMAGE,
    "launch",
    "--results-root",
    f.results,
    "--run-prefix",
    PREFIX,
    "--task",
    TASK,
    "--arm",
    arm,
    "--provider",
    "myco-fleet",
    "--model",
    "claude-sonnet-5-5",
    "--max-steps",
    "32",
    "--task-timeout",
    "100",
    "--turn-timeout",
    "100",
    "--image",
    FLEET_IMAGE,
    "--runner-image-digest",
    RUNNER_DIGEST,
    ...(gate ? ["--gate-cmd", gate] : []),
  ];
}

/** Check used by both the acceptance test and the named mutants. */
function armCLaunchesExactDockerRun(driver = DRIVER, wrapper?: string): boolean {
  const f = fixture({ arm: "self-check", hostPlaceholders: true, wrapper });
  const r = drive(f, driver);
  const runs = dockerRunCalls(f);
  if (r.status !== 0 || runs.length !== 1 || hostCalls(f).length !== 0) return false;
  const argv = runs[0] ?? [];
  if (argv.includes("--privileged")) return false;
  return JSON.stringify(argv) === JSON.stringify(expectedDockerRunArgv(f, "self-check"));
}

/**
 * Round 1 B1: chmod fails as BSD/macOS chmod does when given `--` (the trial Mac's chmod), else
 * runs the real chmod. Every G4 driver fixture (`r2Box`, and `runWithContainer` in R2 mode) puts
 * it on PATH, so a `chmod --` in scripts/r2-claude-config.sh fails here on Linux too.
 */
function writeBsdChmodShim(bin: string): void {
  const realChmod = ["/bin/chmod", "/usr/bin/chmod"].find((p) => existsSync(p)) as string;
  writeFileSync(
    join(bin, "chmod"),
    `#!/bin/bash
for a in "$@"; do
  if [ "$a" = -- ]; then echo 'chmod: --: No such file or directory' >&2; exit 1; fi
done
exec ${realChmod} "$@"
`,
    { mode: 0o755 },
  );
}

/**
 * Runs the driver with a container owned by the fake docker daemon (completely outside the
 * trial's process tree, N1), acts once the container is running, and polls lock + container
 * liveness until the driver exits.
 */
async function runWithContainer(
  mode: "ignore" | "slow",
  action: NodeJS.Signals | "kill-docker-run" | null,
  env: Record<string, string>,
  opts: {
    driver?: string;
    procs?: string;
    beforeAction?: (f: Fixture) => void;
    keepAliveAfterExit?: boolean;
  } = {},
) {
  const f = fixture({
    arm: "self-check",
    hostPlaceholders: true,
    startDaemon: true,
    procs: opts.procs,
    env: { STUB_CONTAINER_MODE: mode, ...env },
  });
  // R2 mode (round 2 F1): the same BSD-chmod shim as r2Box, so the signal mid-trial test also
  // catches a `chmod --` (round 1 B1) on Linux.
  if (env.MYCO_R2_CLAUDE_LOGIN_FILE) writeBsdChmodShim(f.bin);
  await waitFor(join(f.stub, "daemon-ready"), 15_000, 15);
  const child = spawn("bash", [opts.driver ?? DRIVER, ...f.args], {
    env: f.env,
    stdio: "ignore",
    detached: true,
  });
  spawned.push(child);
  let done = false;
  const exit = exited(child).then((e) => {
    done = true;
    return e;
  });
  await waitFor(join(f.stub, "container-started"), 30_000, 25);
  const cpid = Number(readFileSync(join(f.stub, `container-${CONTAINER_NAME}.pid`), "utf8").trim());
  const drpid = Number(readFileSync(join(f.stub, "docker-run.pid"), "utf8").trim());
  const pids = [drpid, cpid];
  expect(lockFree(f.lock)).toBe(false);
  expect(alive(cpid)).toBe(true);

  opts.beforeAction?.(f);
  if (action === "kill-docker-run") process.kill(drpid, "SIGKILL");
  else if (action !== null) child.kill(action);

  let violations = 0;
  let polls = 0;
  while (!done) {
    const free = lockFree(f.lock);
    if (free && pids.some(alive)) violations++;
    polls++;
    await sleep(40);
  }
  const { code } = await exit;
  const survivors = pids.filter(alive);
  if (!opts.keepAliveAfterExit) {
    for (const pid of survivors) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  const progress = readFileSync(join(f.results, "drive-logs", RUN_ID, "progress.log"), "utf8");
  return {
    f,
    code,
    cpid,
    drpid,
    violations,
    polls,
    survivors,
    progress,
    freeAfter: lockFree(f.lock),
  };
}

/**
 * Runs the real watchdog wrapping the driver with a docker fault injected right before killing
 * the `docker run` client (reproducing the verifier's B1 matrix: hung inspect, hung kill, or slow
 * inspect + failing kill). Polls lock + container liveness until the watchdog exits.
 */
async function runWatchdogWithDockerFault(opts: {
  fault: (stubDir: string) => void;
  clearFault: (stubDir: string) => void;
  driverText?: string;
  procsText?: string;
  watchdogKillGraceS?: number;
}) {
  const f = fixture({
    arm: "self-check",
    hostPlaceholders: true,
    startDaemon: true,
    driver: opts.driverText,
    procs: opts.procsText,
    holdWatchdogDf: true,
    env: {
      STUB_CONTAINER_MODE: "ignore",
      MYCO_R1_WATCHDOG_WALL_CAP_S: "2",
      MYCO_R1_WATCHDOG_KILL_GRACE_S: String(opts.watchdogKillGraceS ?? 40),
      MYCO_R1_WATCHDOG_INTERVAL_S: "1",
      MYCO_R1_DRIVE_KILL_GRACE_S: "1",
    },
  });
  await waitFor(join(f.stub, "daemon-ready"), 15_000, 15);
  const child = spawn("bash", [WATCHDOG, ...f.args], {
    env: f.env,
    stdio: "ignore",
    detached: true,
  });
  spawned.push(child);
  let done = false;
  const exit = exited(child).then((e) => {
    done = true;
    return e;
  });
  await waitFor(join(f.stub, "container-started"), 30_000, 25);
  const cpid = Number(readFileSync(join(f.stub, `container-${CONTAINER_NAME}.pid`), "utf8").trim());
  const drpid = Number(readFileSync(join(f.stub, "docker-run.pid"), "utf8").trim());
  expect(lockFree(f.lock)).toBe(false);
  expect(alive(cpid)).toBe(true);

  // Inject the docker fault while the container lives, then wait for watchdog WALL_CAP.
  // #1241: the watchdog's df is held until here, so the 2 s wall cap cannot fire before the
  // container has started (a 30 s container-started timeout) or before the fault is in place
  // (the sweep then kills the container and frees the lock: `expected true to be false`).
  opts.fault(f.stub);
  releaseWatchdogDf(f);

  let violations = 0;
  while (!done) {
    if (lockFree(f.lock) && alive(cpid)) violations++;
    await sleep(50);
  }
  const { code } = await exit;
  const log = readFileSync(join(f.results, "drive-logs", `${RUN_ID}.watchdog.log`), "utf8");
  const lockAfter = lockFree(f.lock);
  const containerAliveAfter = alive(cpid);

  // Clean up fault and container so the keeper (if running) can exit cleanly.
  const finishCleanup = async () => {
    opts.clearFault(f.stub);
    try {
      process.kill(cpid, "SIGKILL");
    } catch {
      // Already gone.
    }
    try {
      process.kill(drpid, "SIGKILL");
    } catch {
      // Already gone.
    }
    rmSync(join(f.stub, `container-${CONTAINER_NAME}.pid`), { force: true });
    await waitForLockFree(f.lock, 15_000);
  };

  return { f, code, log, cpid, violations, lockAfter, containerAliveAfter, finishCleanup };
}

/**
 * #1241: polls for `path` until it exists (true) or `stop()` holds first (false), throwing after
 * `ms`. `stop` is checked first, so a file that appears only after the stop counts as a stop.
 */
async function waitForUnless(
  path: string,
  stop: () => boolean,
  ms: number,
  every: number,
): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (stop()) return false;
    if (existsSync(path)) return true;
    if (Date.now() > until) throw new Error(`timed out waiting for ${path}`);
    await sleep(every);
  }
}

/**
 * #1241: the watchdog wrapping the driver, with a container that ignores SIGTERM and a 2 s wall
 * cap. The watchdog's df is held, so its wall-cap check waits; the hold is released once the
 * container has started, and the wall cap then has to fire by itself. Fails if the watchdog
 * exits before the container starts.
 */
async function startWatchdogCap() {
  const f = fixture({
    arm: "self-check",
    hostPlaceholders: true,
    startDaemon: true,
    holdWatchdogDf: true,
    env: {
      STUB_CONTAINER_MODE: "ignore",
      MYCO_R1_WATCHDOG_WALL_CAP_S: "2",
      MYCO_R1_WATCHDOG_KILL_GRACE_S: "40",
      MYCO_R1_WATCHDOG_INTERVAL_S: "1",
      MYCO_R1_DRIVE_KILL_GRACE_S: "1",
    },
  });
  await waitFor(join(f.stub, "daemon-ready"), 15_000, 15);
  const child = spawn("bash", [WATCHDOG, ...f.args], {
    env: f.env,
    stdio: "ignore",
    detached: true,
  });
  spawned.push(child);
  let done = false;
  const exit = exited(child).then((e) => {
    done = true;
    return e;
  });
  const isDone = () => done;
  // The watchdog cannot breach while its df is held, so the container starts while it runs; the
  // bound only catches a hang.
  const started = await waitForUnless(join(f.stub, "container-started"), isDone, 30_000, 25);
  if (!started) throw new Error("the watchdog exited before the container started");
  const cpid = Number(readFileSync(join(f.stub, `container-${CONTAINER_NAME}.pid`), "utf8").trim());
  releaseWatchdogDf(f);
  return { f, exit, isDone, cpid };
}

describe("#1193: r1-evidence-drive.sh Linux runner launch and argv", SLOW, () => {
  it("launches arm (c) through r1-runner-docker.sh with exact docker run argv: pinned digest, three security-opts, never --privileged, no secret mounts, and writes RECORD.md from the stamp", () => {
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      stamp: stampJson({ arm: "self-check", turnTimeout: { seconds: 77, source: "explicit" } }),
    });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(0);
    expect(hostCalls(f)).toHaveLength(0);
    const runs = dockerRunCalls(f);
    expect(runs).toHaveLength(1);
    const argv = runs[0] as string[];
    expect(argv).toEqual(expectedDockerRunArgv(f, "self-check"));
    expect(argv).not.toContain("--privileged");
    expect(argv).not.toContain("--osworld");
    expect(argv).not.toContain("--python");
    expect(argv).not.toContain("--claude");
    expect(argv).not.toContain("--plumbing");
    // Container checks use `docker container inspect` (never untyped `docker inspect`, N5).
    expect(dockerOps(f).some((op) => op.startsWith("container inspect "))).toBe(true);
    // Mounts and env carry no secrets: only socket, results, and Claude config dir path.
    const mounts: string[] = [];
    const envFlags: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "-v") mounts.push(argv[i + 1] as string);
      if (argv[i] === "-e") envFlags.push(argv[i + 1] as string);
    }
    expect(mounts).toEqual([
      "/var/run/docker.sock:/var/run/docker.sock",
      `${f.results}:${f.results}`,
      `${CLAUDE_CONFIG_DIR}:/home/runner/.claude-config`,
    ]);
    expect(envFlags).toEqual(["CLAUDE_CONFIG_DIR=/home/runner/.claude-config"]);
    for (const m of mounts) expect(m).not.toMatch(/\.env|credentials|secrets|\.ssh/i);
    // Lock was held during docker run and released after.
    expect(readFileSync(join(f.stub, "lock-during"), "utf8").trim()).toBe("held");
    expect(lockFree(f.lock)).toBe(true);
    // RECORD.md line uses the stamp's turn timeout (77) and sha256.
    const expectedSha = shaOf({
      arm: "self-check",
      turnTimeout: { seconds: 77, source: "explicit" },
    });
    expect(record(f)).toBe(
      `- run ${RUN_ID}, task ${TASK}, arm self-check: turn-timeout 77 s (explicit), launch exit 0, stamp sha256 ${expectedSha}\n`,
    );
  });

  it("refuses arm (c) without MYCO_R1_RUNNER_IMAGE, unpinned runner image, or missing/invalid CLAUDE_CONFIG_DIR or RESULTS_ROOT before acquiring the lock or creating directories", () => {
    const colonRoot = join(scratchDir("myco-r1-colon-"), "bad:root");
    const cases: [string, FixtureOptions, string][] = [
      [
        "arm (c) without runner image",
        { arm: "self-check", runnerImage: null },
        "RUNNER_IMAGE_REQUIRED",
      ],
      [
        "unpinned runner image tag",
        { arm: "self-check", runnerImage: "127.0.0.1:55097/myco-r1-runner:latest" },
        "RUNNER_IMAGE_NOT_DIGEST_PINNED",
      ],
      [
        "short digest runner image",
        { arm: "self-check", runnerImage: "127.0.0.1:55097/myco-r1-runner@sha256:abcd" },
        "RUNNER_IMAGE_NOT_DIGEST_PINNED",
      ],
      [
        "missing CLAUDE_CONFIG_DIR",
        { arm: "self-check", claudeConfigDir: null },
        "CLAUDE_CONFIG_DIR_MISSING",
      ],
      [
        "relative CLAUDE_CONFIG_DIR",
        { arm: "self-check", claudeConfigDir: "relative/config" },
        "CLAUDE_CONFIG_DIR_INVALID",
      ],
      [
        "traversal CLAUDE_CONFIG_DIR",
        { arm: "self-check", claudeConfigDir: "/var/../etc" },
        "CLAUDE_CONFIG_DIR_INVALID",
      ],
      [
        "colon in CLAUDE_CONFIG_DIR",
        { arm: "self-check", claudeConfigDir: "/var/lib:ro" },
        "CLAUDE_CONFIG_DIR_INVALID",
      ],
      [
        "root CLAUDE_CONFIG_DIR",
        { arm: "self-check", claudeConfigDir: "/" },
        "CLAUDE_CONFIG_DIR_INVALID",
      ],
      [
        "colon in RESULTS_ROOT (not created on disk, N6)",
        { arm: "self-check", resultsOverride: colonRoot },
        "RESULTS_ROOT_INVALID",
      ],
    ];
    for (const [label, opts, code] of cases) {
      const f = fixture(opts);
      const r = drive(f);
      expect(r.status, label).toBe(2);
      expect(r.stderr, label).toContain(`REFUSED: ${code}`);
      expect(existsSync(f.lock), label).toBe(false);
      expect(dockerRunCalls(f), label).toHaveLength(0);
      expect(hostCalls(f), label).toHaveLength(0);
      expect(record(f), label).toBeNull();
    }
    expect(existsSync(colonRoot)).toBe(false);
  });
});

describe("#1193: lock, container sweep, and watchdog guarantees", SLOW, () => {
  it("refuses a held VM lock (exit 10) without calling docker and leaves the run id free", async () => {
    const f = fixture({ arm: "self-check", hostPlaceholders: true });
    const holder = spawn(
      "bash",
      [
        "-c",
        'source "$1"; vm_lock_acquire other-driver || exit "$?"; echo held; exec sleep 60',
        "holder",
        join(ROOT, "scripts/vm-lock.sh"),
      ],
      { env: f.env, stdio: ["ignore", "pipe", "inherit"] },
    );
    const holderExit = exited(holder);
    await new Promise<void>((res, rej) => {
      let out = "";
      holder.stdout?.on("data", (d) => {
        out += String(d);
        if (out.includes("held")) res();
      });
      holder.on("exit", () => rej(new Error("holder exited before holding the lock")));
    });
    const r = drive(f);
    holder.kill("SIGKILL");
    await holderExit;
    expect(r.status, r.stderr).toBe(10);
    expect(r.stderr).toContain("REFUSED_VM_LOCKED");
    expect(dockerRunCalls(f)).toHaveLength(0);
    expect(existsSync(join(f.results, RUN_ID))).toBe(false);
    const retry = drive(f);
    expect(retry.status, retry.stderr).toBe(0);
    expect(dockerRunCalls(f)).toHaveLength(1);
  });

  it.each([
    ["SIGTERM", 143],
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGQUIT", 131],
  ] as const)(
    "sweep stops an ignore-SIGTERM container (outside trial process tree) on %s (exit %i) and frees the lock only after it is gone",
    async (signal, status) => {
      const r = await runWithContainer("ignore", signal, { MYCO_R1_DRIVE_KILL_GRACE_S: "1" });
      expect(r.code).toBe(status);
      expect(r.survivors).toEqual([]);
      expect(r.violations).toBe(0);
      expect(r.polls).toBeGreaterThan(5);
      expect(r.freeAfter).toBe(true);
      expect(r.progress).toContain("TRIAL_STOP SIGKILL");
      expect(record(r.f)).toBeNull();
      expect(dockerRunCalls(r.f)).toHaveLength(1);
    },
  );

  it("wall cap stops an ignore-SIGTERM container (even after docker run is SIGKILLed by the bound), records exit 124, and frees the lock only after the container is gone", async () => {
    const r = await runWithContainer("ignore", null, {
      MYCO_R1_DRIVE_WALL_CAP_S: "2",
      MYCO_R1_DRIVE_KILL_GRACE_S: "1",
    });
    expect(r.code).toBe(124);
    expect(r.survivors).toEqual([]);
    expect(r.violations).toBe(0);
    expect(r.freeAfter).toBe(true);
    expect(r.progress).toContain("LAUNCH_WALL_CAP_REACHED");
    expect(r.progress).toContain("TRIAL_STOP SIGKILL");
    expect(record(r.f)).toBe(
      `- run ${RUN_ID}, task ${TASK}, arm self-check: turn-timeout 100 s (explicit), launch exit 124, stamp sha256 ${shaOf({ arm: "self-check" })}, wall cap override 2 s, kill grace override 1 s\n`,
    );
  });

  it("when docker run CLI is SIGKILLed directly while the container is still running, the sweep stops the container before releasing the lock", async () => {
    const r = await runWithContainer("ignore", "kill-docker-run", {
      MYCO_R1_DRIVE_KILL_GRACE_S: "1",
    });
    expect(r.code).toBe(1);
    expect(r.survivors).toEqual([]);
    expect(r.violations).toBe(0);
    expect(r.freeAfter).toBe(true);
    expect(r.progress).toContain("TRIAL_STOP SIGKILL");
  });

  it("if a container survives docker kill, the driver exits 125 and the keeper holds the lock until the container is absent", async () => {
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      env: { MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
    });
    writeFileSync(join(f.stub, "ghost-container"), "");
    const r = drive(f);
    expect(r.status, r.stderr).toBe(125);
    expect(r.stdout).toContain("LOCK_KEPT");
    expect(record(f)).toBeNull();
    await sleep(1500);
    expect(lockFree(f.lock)).toBe(false);
    rmSync(join(f.stub, "ghost-container"));
    await waitForLockFree(f.lock, 15_000);
  });

  it("watchdog wrapping the Linux-runner driver keeps its new session, wall cap, disk floor, always-END, and container sweep", async () => {
    const ok = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      env: { MYCO_R1_WATCHDOG_INTERVAL_S: "1" },
    });
    const r = spawnSync("bash", [WATCHDOG, ...ok.args], {
      encoding: "utf8",
      timeout: 90_000,
      env: ok.env,
    });
    expect(r.status, r.stderr).toBe(0);
    const okLog = readFileSync(join(ok.results, "drive-logs", `${RUN_ID}.watchdog.log`), "utf8");
    expect(okLog).toContain("WATCHDOG START");
    expect(okLog).toContain("WATCHDOG DRIVER_START");
    expect(okLog).toContain("WATCHDOG END driver_exit=0 reason=DRIVER_EXIT");
    expect(dockerRunCalls(ok)).toHaveLength(1);
    expect(record(ok)).toContain(`run ${RUN_ID}, task ${TASK}, arm self-check:`);
    expect(lockFree(ok.lock)).toBe(true);

    // #1241: the wall cap counts from the watchdog's own start, so the driver's startup (several
    // python3 and node launches before `docker run`) runs against it, and a 2 s cap is 1 to 2 s
    // of wall time (bash's SECONDS ticks whole seconds). On a loaded macOS runner the cap could
    // fire before the container existed, leaving no container to sweep. The watchdog's df is
    // held until the container runs, so its wall-cap check waits for that ordering instead.
    const attempt = await startWatchdogCap();
    const { f: cap, exit, cpid } = attempt;
    let violations = 0;
    while (!attempt.isDone()) {
      if (lockFree(cap.lock) && alive(cpid)) violations++;
      await sleep(40);
    }
    const { code } = await exit;
    expect(code).toBe(70);
    expect(alive(cpid)).toBe(false);
    expect(violations).toBe(0);
    expect(lockFree(cap.lock)).toBe(true);
    const capLog = readFileSync(join(cap.results, "drive-logs", `${RUN_ID}.watchdog.log`), "utf8");
    expect(capLog).toContain("WATCHDOG BREACH WALL_CAP");
    expect(capLog).toContain("WATCHDOG END driver_exit=143 reason=WALL_CAP");
  });
});

describe("#1193 B1/N2: bounded docker sweep, hangs, and inspect errors", SLOW, () => {
  it("B1 (driver alone): hanging docker container inspect finishes in bounded time with exit 125, keeper keeps holding across inspect hangs, and frees only once absent", async () => {
    const t0 = Date.now();
    const r = await runWithContainer(
      "ignore",
      "kill-docker-run",
      { MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
      {
        beforeAction: (f) => {
          writeFileSync(join(f.stub, "hang-inspect"), "");
          writeFileSync(join(f.stub, "fail-kill"), "");
        },
        keepAliveAfterExit: true,
      },
    );
    const elapsedMs = Date.now() - t0;
    expect(r.code).toBe(125);
    expect(elapsedMs).toBeLessThan(20_000);
    expect(r.violations).toBe(0);
    expect(r.freeAfter).toBe(false);
    expect(alive(r.cpid)).toBe(true);
    expect(r.progress).toContain("LOCK_KEPT");
    // Keeper itself stays robust to a hanging inspect across a full 5 s timeout cycle.
    await sleep(6_500);
    expect(lockFree(r.f.lock)).toBe(false);
    // Once the hang clears and the container is gone, the keeper frees the lock.
    rmSync(join(r.f.stub, "hang-inspect"), { force: true });
    rmSync(join(r.f.stub, "fail-kill"), { force: true });
    process.kill(r.cpid, "SIGKILL");
    rmSync(join(r.f.stub, `container-${CONTAINER_NAME}.pid`), { force: true });
    await waitForLockFree(r.f.lock, 15_000);
  });

  it("B1 (driver alone): hanging docker kill finishes in bounded time with exit 125 and keeper holds until container is gone", async () => {
    const t0 = Date.now();
    const r = await runWithContainer(
      "ignore",
      "kill-docker-run",
      { MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
      {
        beforeAction: (f) => writeFileSync(join(f.stub, "hang-kill"), ""),
        keepAliveAfterExit: true,
      },
    );
    expect(r.code).toBe(125);
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(r.violations).toBe(0);
    expect(r.freeAfter).toBe(false);
    expect(alive(r.cpid)).toBe(true);
    expect(r.progress).toContain("LOCK_KEPT");
    await sleep(1_500);
    expect(lockFree(r.f.lock)).toBe(false);
    rmSync(join(r.f.stub, "hang-kill"), { force: true });
    process.kill(r.cpid, "SIGKILL");
    rmSync(join(r.f.stub, `container-${CONTAINER_NAME}.pid`), { force: true });
    await waitForLockFree(r.f.lock, 15_000);
  });

  it("B1 (under watchdog): hanging docker container inspect hands off to exit-125 keeper before watchdog SIGKILL, lock stays held while container lives", async () => {
    const r = await runWatchdogWithDockerFault({
      fault: (stub) => {
        writeFileSync(join(stub, "hang-inspect"), "");
        writeFileSync(join(stub, "fail-kill"), "");
      },
      clearFault: (stub) => {
        rmSync(join(stub, "hang-inspect"), { force: true });
        rmSync(join(stub, "fail-kill"), { force: true });
      },
    });
    expect(r.code).toBe(70);
    expect(r.log).toContain("WATCHDOG BREACH WALL_CAP");
    expect(r.log).toContain("WATCHDOG END driver_exit=125 reason=WALL_CAP");
    expect(r.log).not.toContain("WATCHDOG STOP SIGKILL");
    expect(r.violations).toBe(0);
    expect(r.containerAliveAfter).toBe(true);
    expect(r.lockAfter).toBe(false);
    await r.finishCleanup();
  });

  it("B1 (under watchdog): hanging docker kill hands off to exit-125 keeper before watchdog SIGKILL, lock stays held while container lives", async () => {
    const r = await runWatchdogWithDockerFault({
      fault: (stub) => writeFileSync(join(stub, "hang-kill"), ""),
      clearFault: (stub) => rmSync(join(stub, "hang-kill"), { force: true }),
    });
    expect(r.code).toBe(70);
    expect(r.log).toContain("WATCHDOG BREACH WALL_CAP");
    expect(r.log).toContain("WATCHDOG END driver_exit=125 reason=WALL_CAP");
    expect(r.log).not.toContain("WATCHDOG STOP SIGKILL");
    expect(r.violations).toBe(0);
    expect(r.containerAliveAfter).toBe(true);
    expect(r.lockAfter).toBe(false);
    await r.finishCleanup();
  });

  it("B1 (under watchdog): slow docker (1.5 s per inspect, failing kill) hands off to exit-125 keeper before watchdog SIGKILL, lock stays held while container lives", async () => {
    const r = await runWatchdogWithDockerFault({
      fault: (stub) => {
        writeFileSync(join(stub, "slow-inspect"), "1.5");
        writeFileSync(join(stub, "fail-kill"), "");
      },
      clearFault: (stub) => {
        rmSync(join(stub, "slow-inspect"), { force: true });
        rmSync(join(stub, "fail-kill"), { force: true });
      },
      watchdogKillGraceS: 40,
    });
    expect(r.code).toBe(70);
    expect(r.log).toContain("WATCHDOG BREACH WALL_CAP");
    expect(r.log).toContain("WATCHDOG END driver_exit=125 reason=WALL_CAP");
    expect(r.log).not.toContain("WATCHDOG STOP SIGKILL");
    expect(r.violations).toBe(0);
    expect(r.containerAliveAfter).toBe(true);
    expect(r.lockAfter).toBe(false);
    await r.finishCleanup();
  });

  it("N8: watchdog refuses MYCO_R1_WATCHDOG_KILL_GRACE_S below drive_kill_grace + 35 s for Linux-runner trials before creating a log or calling docker", () => {
    const refusedCases: [string, Record<string, string>][] = [
      ["20 s at default 60 s driver grace", { MYCO_R1_WATCHDOG_KILL_GRACE_S: "20" }],
      ["60 s at default 60 s driver grace", { MYCO_R1_WATCHDOG_KILL_GRACE_S: "60" }],
      ["89 s at default 60 s driver grace", { MYCO_R1_WATCHDOG_KILL_GRACE_S: "89" }],
      ["94 s at default 60 s driver grace", { MYCO_R1_WATCHDOG_KILL_GRACE_S: "94" }],
      [
        "35 s at 1 s driver grace",
        { MYCO_R1_DRIVE_KILL_GRACE_S: "1", MYCO_R1_WATCHDOG_KILL_GRACE_S: "35" },
      ],
    ];
    for (const [label, env] of refusedCases) {
      const f = fixture({ arm: "self-check", hostPlaceholders: true, env });
      const r = spawnSync("bash", [WATCHDOG, ...f.args], {
        encoding: "utf8",
        timeout: 30_000,
        env: f.env,
      });
      expect(r.status, label).toBe(2);
      expect(r.stderr, label).toContain("REFUSED: KILL_GRACE_BELOW_SWEEP");
      expect(existsSync(join(f.results, "drive-logs", `${RUN_ID}.watchdog.log`)), label).toBe(
        false,
      );
      expect(dockerRunCalls(f), label).toHaveLength(0);
    }
    // Boundary accepted: 95 s at default 60 s driver grace, and 36 s at 1 s driver grace.
    const acceptedCases: Record<string, string>[] = [
      { MYCO_R1_WATCHDOG_KILL_GRACE_S: "95" },
      { MYCO_R1_DRIVE_KILL_GRACE_S: "1", MYCO_R1_WATCHDOG_KILL_GRACE_S: "36" },
    ];
    for (const env of acceptedCases) {
      const f = fixture({ arm: "self-check", hostPlaceholders: true, env });
      const r = spawnSync("bash", [WATCHDOG, ...f.args], {
        encoding: "utf8",
        timeout: 90_000,
        env: f.env,
      });
      expect(r.status, r.stderr).toBe(0);
      expect(dockerRunCalls(f)).toHaveLength(1);
    }
  });

  it("N10: run_docker kills the entire hung docker process group (including its child), not only the docker pid", () => {
    const f = fixture({ arm: "self-check", hostPlaceholders: true });
    writeFileSync(join(f.stub, "hang-inspect"), "");
    const r = spawnSync(
      "python3",
      [
        "-I",
        PROCS,
        "docker",
        "1",
        "container",
        "inspect",
        "-f",
        "{{.State.Running}}",
        CONTAINER_NAME,
      ],
      { encoding: "utf8", timeout: 15_000, env: f.env },
    );
    expect(r.status).toBe(124);
    const pids = hungDockerPids(f);
    expect(pids.length).toBeGreaterThanOrEqual(2);
    expect(pids.filter(alive)).toEqual([]);
  });

  async function runB2MidSweepSignal(
    signal: "SIGTERM" | "SIGINT" | "SIGHUP",
    underWatchdog: boolean,
    procsText?: string,
  ) {
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      startDaemon: true,
      procs: procsText,
      env: {
        STUB_CONTAINER_MODE: "ignore",
        MYCO_R1_DRIVE_KILL_GRACE_S: "1",
        ...(underWatchdog
          ? {
              MYCO_R1_WATCHDOG_WALL_CAP_S: "120",
              MYCO_R1_WATCHDOG_KILL_GRACE_S: "40",
              MYCO_R1_WATCHDOG_INTERVAL_S: "1",
            }
          : {}),
      },
    });
    await waitFor(join(f.stub, "daemon-ready"), 15_000, 15);
    const child = spawn("bash", [underWatchdog ? WATCHDOG : DRIVER, ...f.args], {
      env: f.env,
      stdio: "ignore",
      detached: true,
    });
    spawned.push(child);
    let done = false;
    const exit = exited(child).then((e) => {
      done = true;
      return e;
    });
    await waitFor(join(f.stub, "container-started"), 30_000, 25);
    const cpid = Number(
      readFileSync(join(f.stub, `container-${CONTAINER_NAME}.pid`), "utf8").trim(),
    );
    const drpid = Number(readFileSync(join(f.stub, "docker-run.pid"), "utf8").trim());
    expect(lockFree(f.lock)).toBe(false);
    expect(alive(cpid)).toBe(true);

    // Arm hung inspect, then SIGKILL docker run so the launch ends by itself (LAUNCH_END) and
    // enters the post-LAUNCH_END sweep before signals are masked.
    writeFileSync(join(f.stub, "hang-inspect"), "");
    writeFileSync(join(f.stub, "fail-kill"), "");
    process.kill(drpid, "SIGKILL");
    await waitFor(join(f.stub, "inspect-hung"), 15_000, 20);
    const midSweepPids = hungDockerPids(f);
    expect(midSweepPids.length).toBeGreaterThanOrEqual(2);

    // Send the signal mid-sweep: to the driver's process group alone, or to the watchdog (which
    // sends SIGTERM to the driver's process group).
    if (underWatchdog) child.kill(signal);
    else process.kill(-(child.pid as number), signal);

    let violations = 0;
    while (!done) {
      if (lockFree(f.lock) && alive(cpid)) violations++;
      await sleep(40);
    }
    const { code } = await exit;
    const lockAfter = lockFree(f.lock);
    const midSweepSurvivors = midSweepPids.filter(alive);
    const log = underWatchdog
      ? readFileSync(join(f.results, "drive-logs", `${RUN_ID}.watchdog.log`), "utf8")
      : readFileSync(join(f.results, "drive-logs", RUN_ID, "progress.log"), "utf8");

    const finishCleanup = async () => {
      rmSync(join(f.stub, "hang-inspect"), { force: true });
      rmSync(join(f.stub, "fail-kill"), { force: true });
      try {
        process.kill(cpid, "SIGKILL");
      } catch {
        // Already gone.
      }
      rmSync(join(f.stub, `container-${CONTAINER_NAME}.pid`), { force: true });
      await waitForLockFree(f.lock, 15_000);
    };

    return { f, code, log, violations, lockAfter, midSweepSurvivors, finishCleanup };
  }

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)(
    "B2 (driver alone): %s to the driver's group mid-sweep with a hung docker orphans no docker child and keeps the lock via exit-125 keeper",
    async (signal) => {
      const r = await runB2MidSweepSignal(signal, false);
      expect(r.code).toBe(125);
      expect(r.violations).toBe(0);
      expect(r.lockAfter).toBe(false);
      expect(r.midSweepSurvivors).toEqual([]);
      expect(r.log).toContain("LOCK_KEPT");
      await r.finishCleanup();
      expect(hungDockerPids(r.f).filter(alive)).toEqual([]);
    },
  );

  it.each([
    ["SIGTERM", 143, "SIGNAL_TERM"],
    ["SIGINT", 130, "SIGNAL_INT"],
    ["SIGHUP", 129, "SIGNAL_HUP"],
  ] as const)(
    "B2 (under watchdog): %s mid-sweep with a hung docker orphans no docker child, exits %i with END driver_exit=125 reason=%s, and keeps the lock",
    async (signal, expectedCode, reason) => {
      const r = await runB2MidSweepSignal(signal, true);
      expect(r.code).toBe(expectedCode);
      expect(r.violations).toBe(0);
      expect(r.lockAfter).toBe(false);
      expect(r.midSweepSurvivors).toEqual([]);
      expect(r.log).toContain(`WATCHDOG END driver_exit=125 reason=${reason}`);
      expect(r.log).not.toContain("WATCHDOG STOP SIGKILL");
      await r.finishCleanup();
      expect(hungDockerPids(r.f).filter(alive)).toEqual([]);
    },
  );

  it.each([
    ["daemon error message", "Cannot connect to the Docker daemon"],
    ["empty stderr error", ""],
  ] as const)(
    "N2: docker container inspect error (%s) is never treated as absent by the driver or the keeper",
    async (_label, message) => {
      const r = await runWithContainer(
        "ignore",
        "kill-docker-run",
        { MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
        {
          beforeAction: (f) => {
            writeFileSync(join(f.stub, "error-inspect"), message);
            writeFileSync(join(f.stub, "fail-kill"), "");
          },
          keepAliveAfterExit: true,
        },
      );
      expect(r.code).toBe(125);
      expect(r.violations).toBe(0);
      expect(r.freeAfter).toBe(false);
      expect(alive(r.cpid)).toBe(true);
      expect(r.progress).toContain("LOCK_KEPT");
      // Keeper also refuses to treat the inspect error as absent across multiple polls.
      await sleep(2_500);
      expect(lockFree(r.f.lock)).toBe(false);
      // Clearing the error and removing the container frees the lock.
      rmSync(join(r.f.stub, "error-inspect"), { force: true });
      rmSync(join(r.f.stub, "fail-kill"), { force: true });
      process.kill(r.cpid, "SIGKILL");
      rmSync(join(r.f.stub, `container-${CONTAINER_NAME}.pid`), { force: true });
      await waitForLockFree(r.f.lock, 15_000);
    },
  );
});

describe("#1193: arm (c) runnerHost refusals and arms (a)/(b) unaffected", SLOW, () => {
  it("accepts arm (c) on Linux with unblocked userns (Ubuntu 24.04 =0 and Debian/22.04 null)", () => {
    for (const userns of [
      LINUX_HOST.userns,
      {
        apparmorRestrictUnprivilegedUserns: null,
        unprivilegedUsernsClone: null,
        maxUserNamespaces: "15447",
      },
    ]) {
      const f = fixture({
        arm: "self-check",
        hostPlaceholders: true,
        stamp: stampJson({ arm: "self-check", runnerHost: { ...LINUX_HOST, userns } }),
      });
      const r = drive(f);
      expect(r.status, r.stderr).toBe(0);
      expect(record(f)).not.toBeNull();
      expect(lockFree(f.lock)).toBe(true);
    }
  });

  it.each([
    ["non-Linux runnerHost (darwin)", 31, "RUNNER_HOST_NOT_LINUX", DARWIN_HOST],
    ["missing runnerHost", 31, "RUNNER_HOST_NOT_LINUX", undefined],
    [
      "Ubuntu 24.04 AppArmor userns restriction (=1)",
      32,
      "RUNNER_USERNS_BLOCKED",
      {
        ...LINUX_HOST,
        userns: { ...LINUX_HOST.userns, apparmorRestrictUnprivilegedUserns: "1" },
      },
    ],
    [
      "unprivileged_userns_clone=0",
      32,
      "RUNNER_USERNS_BLOCKED",
      {
        ...LINUX_HOST,
        userns: { ...LINUX_HOST.userns, unprivilegedUsernsClone: "0" },
      },
    ],
    [
      "max_user_namespaces=0",
      32,
      "RUNNER_USERNS_BLOCKED",
      {
        ...LINUX_HOST,
        userns: { ...LINUX_HOST.userns, maxUserNamespaces: "0" },
      },
    ],
    [
      "max_user_namespaces=null",
      32,
      "RUNNER_USERNS_BLOCKED",
      {
        ...LINUX_HOST,
        userns: { ...LINUX_HOST.userns, maxUserNamespaces: null },
      },
    ],
  ])(
    "refuses arm (c) with %s (exit %i, %s), writes no RECORD.md line, and frees the lock",
    (_label, status, code, runnerHost) => {
      const f = fixture({
        arm: "self-check",
        hostPlaceholders: true,
        stamp: stampJson({ arm: "self-check", runnerHost }),
      });
      const r = drive(f);
      expect(r.status, r.stderr).toBe(status);
      expect(r.stderr).toContain(`REFUSED: ${code}`);
      expect(record(f)).toBeNull();
      expect(lockFree(f.lock)).toBe(true);
    },
  );

  it.each([
    ["no-gate", ""],
    ["gate-before-done", GATE],
  ] as const)(
    "arm %s is unaffected on host when MYCO_R1_RUNNER_IMAGE is unset (never calls docker, accepts darwin runnerHost)",
    (arm, gate) => {
      const f = fixture({
        arm,
        gate,
        runnerImage: null,
        claudeConfigDir: null,
        stamp: stampJson({ arm, runnerHost: DARWIN_HOST, runnerImageDigest: null }),
      });
      const r = drive(f);
      expect(r.status, r.stderr).toBe(0);
      expect(dockerRunCalls(f)).toHaveLength(0);
      expect(hostCalls(f)).toHaveLength(1);
      expect(record(f)).toBe(
        `- run ${RUN_ID}, task ${TASK}, arm ${arm}: turn-timeout 100 s (explicit), launch exit 0, stamp sha256 ${shaOf({ arm, runnerHost: DARWIN_HOST, runnerImageDigest: null })}\n`,
      );
      expect(lockFree(f.lock)).toBe(true);
    },
  );

  it.each([
    ["no-gate", ""],
    ["gate-before-done", GATE],
  ] as const)("arm %s can also launch through the Linux runner image when set", (arm, gate) => {
    const f = fixture({ arm, gate, hostPlaceholders: true });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(0);
    expect(hostCalls(f)).toHaveLength(0);
    expect(dockerRunCalls(f)).toEqual([expectedDockerRunArgv(f, arm, gate)]);
    expect(record(f)).not.toBeNull();
    expect(lockFree(f.lock)).toBe(true);
  });
});

const RUNNER_REPO = RUNNER_IMAGE.slice(0, RUNNER_IMAGE.indexOf("@"));

/** The stamp check's runner-image condition, as the named mutants find it. */
const STAMP_CHECK_RUNNER_CALL =
  "runnerImageProblems(stamp, prereg.harness?.runner?.runnerImageDigest, { launched }).length > 0";

/**
 * #1198 round 2 (B2), shared with the named mutant: a runner trial whose stamp names a runner
 * digest other than v7's registered one is refused with exit 33 at the stamp check, after the
 * sweep, with a REFUSED line in progress.log and no RECORD.md line.
 */
function refusesRunnerDigestMismatch(stampCheck?: string): boolean {
  const f = fixture({
    arm: "self-check",
    hostPlaceholders: true,
    stamp: stampJson({ arm: "self-check", runnerImageDigest: OTHER_RUNNER_DIGEST }),
    stampCheck,
  });
  const r = drive(f);
  const progressPath = join(f.results, "drive-logs", RUN_ID, "progress.log");
  const progress = existsSync(progressPath) ? readFileSync(progressPath, "utf8") : "";
  const gone = progress.indexOf("TRIAL_PROCESSES_GONE");
  const refusedAt = progress.indexOf("REFUSED RUNNER_IMAGE_DIGEST_NOT_REGISTERED");
  return (
    r.status === 33 &&
    r.stderr.includes("REFUSED: RUNNER_IMAGE_DIGEST_NOT_REGISTERED") &&
    record(f) === null &&
    gone > -1 &&
    refusedAt > gone &&
    !progress.slice(refusedAt).includes("RECORDED") &&
    lockFree(f.lock)
  );
}

/**
 * #1198 round 2 (B2), shared with the named mutant: the digest the driver hands the launcher is
 * the one docker resolved (RepoDigests for the requested repository), not the requested string.
 */
function passesResolvedDigest(driver = DRIVER): boolean {
  const f = fixture({
    arm: "self-check",
    hostPlaceholders: true,
    repoDigests: `["other/repo@${RUNNER_DIGEST}","${RUNNER_REPO}@${OTHER_RUNNER_DIGEST}"]\n`,
    registeredRunnerDigest: OTHER_RUNNER_DIGEST,
    stamp: stampJson({ arm: "self-check", runnerImageDigest: OTHER_RUNNER_DIGEST }),
  });
  const r = drive(f, driver);
  const argv = dockerRunCalls(f)[0] ?? [];
  const at = argv.indexOf("--runner-image-digest");
  return r.status === 0 && at > -1 && argv[at + 1] === OTHER_RUNNER_DIGEST;
}

// #1198 round 2 (B2): the runner image digest is resolved, sealed in the stamp, and held to v7.
describe("#1198 round 2 (B2): the runner image digest", SLOW, () => {
  it("a matching digest passes: docker's resolved digest goes to the launcher and the trial is recorded", () => {
    const f = fixture({ arm: "self-check", hostPlaceholders: true });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(0);
    expect(dockerRunCalls(f)).toEqual([expectedDockerRunArgv(f, "self-check")]);
    expect(readFileSync(join(f.stub, "image-inspect-calls"), "utf8")).toBe(
      `image inspect --format {{json .RepoDigests}} ${RUNNER_IMAGE}\n`,
    );
    const progress = readFileSync(join(f.results, "drive-logs", RUN_ID, "progress.log"), "utf8");
    expect(progress).toContain(
      `RUNNER_IMAGE_RESOLVED requested ${RUNNER_DIGEST} resolved ${RUNNER_DIGEST}`,
    );
    expect(record(f)).not.toBeNull();
    expect(readDriverRefusals(f.results)).toEqual({ total: 0, byCode: {}, refusals: [] });
  });

  it("a mismatch refuses with exit 33 after the sweep: REFUSED in progress.log, no RECORD.md line, counted by the scorecard", () => {
    expect(refusesRunnerDigestMismatch()).toBe(true);
    const f = fixture({
      arm: "gate-before-done",
      hostPlaceholders: true,
      stamp: stampJson({ arm: "gate-before-done", runnerImageDigest: OTHER_RUNNER_DIGEST }),
    });
    expect(drive(f).status).toBe(33);
    expect(record(f)).toBeNull();
    expect(readDriverRefusals(f.results)).toEqual({
      total: 1,
      byCode: { RUNNER_IMAGE_DIGEST_NOT_REGISTERED: 1 },
      refusals: [
        expect.objectContaining({ runId: RUN_ID, code: "RUNNER_IMAGE_DIGEST_NOT_REGISTERED" }),
      ],
    });
  });

  it.each([
    ["no runnerImageDigest field", { runnerImageDigest: undefined }],
    ["arm (c) with a null runnerImageDigest (not run in the runner)", { runnerImageDigest: null }],
    ["an array-wrapped digest", { runnerImageDigest: [RUNNER_DIGEST] }],
    ["the repository-qualified reference", { runnerImageDigest: RUNNER_IMAGE }],
  ])("refuses %s with exit 33 and no RECORD.md line", (_label, over) => {
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      stamp: stampJson({ arm: "self-check", ...over }),
    });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(33);
    expect(r.stderr).toContain("REFUSED: RUNNER_IMAGE_DIGEST_NOT_REGISTERED");
    expect(record(f)).toBeNull();
    expect(lockFree(f.lock)).toBe(true);
  });

  it("a copy of v7 carrying the placeholder refuses every runner trial (exit 33), even with the requested digest in the stamp", () => {
    // #1198 final data commit: the committed v7 now holds the filled digest, so the placeholder
    // is covered on a fixture copy of v7 that carries it.
    for (const arm of ["self-check", "no-gate", "gate-before-done"]) {
      const f = fixture({
        arm,
        hostPlaceholders: true,
        registeredRunnerDigest: "PENDING_REBUILD_FROM_MAIN",
      });
      const r = drive(f);
      expect(r.status, `${arm}: ${r.stderr}`).toBe(33);
      expect(r.stderr).toContain("REFUSED: RUNNER_IMAGE_DIGEST_NOT_REGISTERED");
      expect(record(f)).toBeNull();
      expect(lockFree(f.lock)).toBe(true);
    }
    // The committed v7 registers its own digest, so a runner trial of this fixture's image (any
    // other digest) is refused against it too.
    const committed = JSON.parse(readFileSync(join(ROOT, R1_CURRENT_PREREG), "utf8")) as {
      harness: { runner: { runnerImageDigest: unknown } };
    };
    expect(committed.harness.runner.runnerImageDigest).not.toBe(RUNNER_DIGEST);
    const f = fixture({ arm: "self-check", hostPlaceholders: true, registeredRunnerDigest: null });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(33);
    expect(r.stderr).toContain("REFUSED: RUNNER_IMAGE_DIGEST_NOT_REGISTERED");
    expect(record(f)).toBeNull();
  });

  it("records the digest docker resolved for the requested repository, not the requested string", () => {
    expect(passesResolvedDigest()).toBe(true);
  });

  it.each([
    ["docker cannot inspect the image", undefined, true],
    [
      "RepoDigests lists no entry for the requested repository",
      `["other/repo@${RUNNER_DIGEST}"]\n`,
      false,
    ],
    [
      "RepoDigests lists two other digests for the requested repository",
      `["${RUNNER_REPO}@${OTHER_RUNNER_DIGEST}","${RUNNER_REPO}@sha256:${"8".repeat(64)}"]\n`,
      false,
    ],
    ["RepoDigests is empty", "[]\n", false],
  ])(
    "refuses before the launch when %s (RUNNER_IMAGE_NOT_RESOLVED, exit 2)",
    (_label, repoDigests, fail) => {
      const f = fixture({ arm: "self-check", hostPlaceholders: true, repoDigests });
      if (fail) writeFileSync(join(f.stub, "image-inspect-fail"), "");
      const r = drive(f);
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain("REFUSED: RUNNER_IMAGE_NOT_RESOLVED");
      expect(dockerRunCalls(f)).toHaveLength(0);
      expect(record(f)).toBeNull();
      expect(lockFree(f.lock)).toBe(true);
    },
  );

  it("a host launch of arms (a) and (b) runs no image inspect and records null", () => {
    const f = fixture({
      arm: "no-gate",
      runnerImage: null,
      claudeConfigDir: null,
      stamp: stampJson({ arm: "no-gate", runnerHost: DARWIN_HOST, runnerImageDigest: null }),
    });
    expect(drive(f).status).toBe(0);
    expect(existsSync(join(f.stub, "image-inspect-calls"))).toBe(false);
    expect(hostCalls(f)[0]).not.toContain("--runner-image-digest");
  });

  it("mutant: the stamp check ignoring the runner digest fails the mismatch refusal test", () => {
    const check = readFileSync(STAMP_CHECK, "utf8");
    expect(check).toContain(STAMP_CHECK_RUNNER_CALL);
    expect(refusesRunnerDigestMismatch(check.replace(STAMP_CHECK_RUNNER_CALL, "false"))).toBe(
      false,
    );
  });

  it("mutant: the requested digest used instead of the resolved one fails the resolved-digest test", () => {
    const source = readFileSync(DRIVER, "utf8");
    const from = 'launch_args+=(--runner-image-digest "$runner_digest")';
    expect(source).toContain(from);
    const mutated = source.replace(
      from,
      'launch_args+=(--runner-image-digest "$requested_digest")',
    );
    const path = join(scratchDir("myco-r1-mutant-"), "r1-evidence-drive.sh");
    writeFileSync(path, mutated);
    expect(passesResolvedDigest(path)).toBe(false);
  });
});

/**
 * #1198 round 3 (B3): the driver ran the trial and the stamp check refused it with exit 33:
 * a REFUSED line after TRIAL_PROCESSES_GONE in progress.log, no RECORD.md line, the lock free.
 */
function refusedWith33(f: Fixture, r: ReturnType<typeof drive>): boolean {
  const progressPath = join(f.results, "drive-logs", RUN_ID, "progress.log");
  const progress = existsSync(progressPath) ? readFileSync(progressPath, "utf8") : "";
  const gone = progress.indexOf("TRIAL_PROCESSES_GONE");
  const refusedAt = progress.indexOf("REFUSED RUNNER_IMAGE_DIGEST_NOT_REGISTERED");
  return (
    r.status === 33 &&
    r.stderr.includes("REFUSED: RUNNER_IMAGE_DIGEST_NOT_REGISTERED") &&
    record(f) === null &&
    gone > -1 &&
    refusedAt > gone &&
    !progress.slice(refusedAt).includes("RECORDED") &&
    lockFree(f.lock)
  );
}

/**
 * #1198 round 3 (B3), shared with the named mutant: a runner-mode trial whose stamp is
 * internally consistent as a host launch (null, runnerHost.container false, arm (a)), but the
 * driver launched it in the runner. Only the driver's own result catches it.
 */
function refusesRunnerTrialStampedAsHost(stampCheck?: string): boolean {
  const f = fixture({
    arm: "no-gate",
    hostPlaceholders: true,
    stamp: stampJson({ arm: "no-gate", runnerHost: DARWIN_HOST, runnerImageDigest: null }),
    stampCheck,
  });
  const r = drive(f);
  return dockerRunCalls(f).length === 1 && refusedWith33(f, r);
}

/**
 * #1198 round 3 (B3), shared with the named mutant: a host-mode trial (no runner image) whose
 * stamp records null with runnerHost.container true. The driver's result (`host`) agrees with
 * null, so only the stamp's own launch binding catches it.
 */
function refusesHostTrialStampedInContainer(stampCheck?: string): boolean {
  const f = fixture({
    arm: "gate-before-done",
    runnerImage: null,
    claudeConfigDir: null,
    stamp: stampJson({ arm: "gate-before-done", runnerImageDigest: null }),
    stampCheck,
  });
  const r = drive(f);
  return dockerRunCalls(f).length === 0 && hostCalls(f).length === 1 && refusedWith33(f, r);
}

const ENTRYPOINT = join(ROOT, "src/benchmark/upstream/runner/entrypoint.sh");

/** The launch arguments the driver passes, without the digest flag. */
const LAUNCH_ARGS = [
  "--results-root",
  "/var/lib/myco/results",
  "--run-prefix",
  PREFIX,
  "--task",
  TASK,
  "--arm",
  "no-gate",
  "--provider",
  "myco-fleet",
  "--model",
  "claude-sonnet-5-5",
];

/**
 * #1198 round 3 (B3), shared with the named mutant: the runner image's `launch` entrypoint and
 * `r1-runner-docker.sh … launch` refuse to start without exactly one well-formed
 * `--runner-image-digest`, and get past the check with one.
 */
function entrypointsRequireDigestFlag(entrypoint = ENTRYPOINT, wrapper = WRAPPER): boolean {
  const bad: string[][] = [
    [],
    ["--runner-image-digest"],
    ["--runner-image-digest", ""],
    ["--runner-image-digest", RUNNER_IMAGE],
    ["--runner-image-digest", `sha256:${"A".repeat(64)}`],
    ["--runner-image-digest", "PENDING_REBUILD_FROM_MAIN"],
    ["--runner-image-digest", RUNNER_DIGEST, "--runner-image-digest", RUNNER_DIGEST],
  ];
  const results = scratchDir("myco-r1-entry-results-");
  const config = scratchDir("myco-r1-entry-config-");
  const env = { PATH: "/usr/bin:/bin", MYCO_R1_DOCKER_DRY_RUN: "1" };
  const viaEntry = (extra: string[]) =>
    spawnSync("bash", [entrypoint, "launch", ...LAUNCH_ARGS, ...extra], {
      encoding: "utf8",
      env,
    });
  const viaWrapper = (extra: string[]) =>
    spawnSync(
      "bash",
      [wrapper, RUNNER_IMAGE, results, config, "launch", ...LAUNCH_ARGS, ...extra],
      {
        encoding: "utf8",
        env,
      },
    );
  const refused = (r: ReturnType<typeof spawnSync>) =>
    r.status === 2 && String(r.stderr).includes("REFUSED: RUNNER_IMAGE_DIGEST_REQUIRED");
  for (const extra of bad)
    if (!refused(viaEntry(extra)) || !refused(viaWrapper(extra))) return false;
  // With the flag the check passes: the wrapper prints its docker argv (dry run, exit 0); the
  // entrypoint goes on to its checkout (absent here), never refusing for the digest.
  const good = ["--runner-image-digest", RUNNER_DIGEST];
  const w = viaWrapper(good);
  const e = viaEntry(good);
  return (
    w.status === 0 &&
    w.stdout.includes(`--runner-image-digest\n${RUNNER_DIGEST}\n`) &&
    !e.stderr.includes("RUNNER_IMAGE_DIGEST_REQUIRED")
  );
}

describe("#1198 round 3 (B3): the runner digest is bound to how the trial launched", SLOW, () => {
  it.each([
    ["no-gate", ""],
    ["gate-before-done", GATE],
  ] as const)(
    "the verifier's reproduction: a runner-mode %s trial with a null-digest stamp (runnerHost.container true) is refused with exit 33",
    (arm, gate) => {
      const f = fixture({
        arm,
        gate,
        hostPlaceholders: true,
        stamp: stampJson({ arm, runnerImageDigest: null }),
      });
      const r = drive(f);
      expect(dockerRunCalls(f)).toEqual([expectedDockerRunArgv(f, arm, gate)]);
      expect(refusedWith33(f, r), r.stderr).toBe(true);
      expect(readDriverRefusals(f.results).byCode).toEqual({
        RUNNER_IMAGE_DIGEST_NOT_REGISTERED: 1,
      });
    },
  );

  it.each([
    ["no-gate", ""],
    ["gate-before-done", GATE],
  ] as const)(
    "a real host launch of %s (driver host, stamp null, runnerHost.container false) still passes and is recorded",
    (arm, gate) => {
      const f = fixture({
        arm,
        gate,
        runnerImage: null,
        claudeConfigDir: null,
        stamp: stampJson({ arm, runnerHost: DARWIN_HOST, runnerImageDigest: null }),
      });
      const r = drive(f);
      expect(r.status, r.stderr).toBe(0);
      expect(dockerRunCalls(f)).toHaveLength(0);
      expect(hostCalls(f)).toHaveLength(1);
      expect(record(f)).not.toBeNull();
      expect(lockFree(f.lock)).toBe(true);
    },
  );

  it("driver-vs-stamp mismatch: a runner trial stamped as a consistent host launch is refused (the driver passed its resolved digest)", () => {
    expect(refusesRunnerTrialStampedAsHost()).toBe(true);
  });

  it("driver-vs-stamp mismatch: a runner trial whose stamp carries another registered digest is refused", () => {
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      registeredRunnerDigest: OTHER_RUNNER_DIGEST,
      stamp: stampJson({ arm: "self-check", runnerImageDigest: OTHER_RUNNER_DIGEST }),
    });
    const r = drive(f);
    const argv = dockerRunCalls(f)[0] ?? [];
    expect(argv[argv.indexOf("--runner-image-digest") + 1]).toBe(RUNNER_DIGEST);
    expect(refusedWith33(f, r), r.stderr).toBe(true);
  });

  it("driver-vs-stamp mismatch: a host trial whose stamp carries the registered digest from a container is refused", () => {
    const f = fixture({
      arm: "no-gate",
      runnerImage: null,
      claudeConfigDir: null,
      stamp: stampJson({ arm: "no-gate", runnerImageDigest: RUNNER_DIGEST }),
    });
    const r = drive(f);
    expect(hostCalls(f)).toHaveLength(1);
    expect(refusedWith33(f, r), r.stderr).toBe(true);
  });

  it("contradiction: a host trial stamped null with runnerHost.container true is refused by the stamp's own launch binding", () => {
    expect(refusesHostTrialStampedInContainer()).toBe(true);
  });

  it.each([
    ["runnerHost missing", { runnerHost: undefined }],
    ["runnerHost an array", { runnerHost: [DARWIN_HOST] }],
    ["runnerHost a string", { runnerHost: "host" }],
    ["runnerHost null", { runnerHost: null }],
    [
      "runnerHost.container missing",
      {
        runnerHost: Object.fromEntries(
          Object.entries(DARWIN_HOST).filter(([k]) => k !== "container"),
        ),
      },
    ],
    [
      "runnerHost.container the string false",
      { runnerHost: { ...DARWIN_HOST, container: "false" } },
    ],
    ["runnerHost.container 0", { runnerHost: { ...DARWIN_HOST, container: 0 } }],
    [
      "container false with a digest",
      { runnerHost: DARWIN_HOST, runnerImageDigest: RUNNER_DIGEST },
    ],
    ["the digest an array", { runnerHost: DARWIN_HOST, runnerImageDigest: [] }],
    ["the digest an object", { runnerHost: DARWIN_HOST, runnerImageDigest: {} }],
  ])("contradiction on a host launch of arm (a): %s refuses with exit 33", (_label, over) => {
    const f = fixture({
      arm: "no-gate",
      runnerImage: null,
      claudeConfigDir: null,
      stamp: stampJson({ arm: "no-gate", runnerImageDigest: null, ...over }),
    });
    const r = drive(f);
    expect(refusedWith33(f, r), r.stderr).toBe(true);
  });

  it("the runner entrypoint and r1-runner-docker.sh launch refuse to start without --runner-image-digest", () => {
    expect(entrypointsRequireDigestFlag()).toBe(true);
  });

  it("mutant: null accepted on host arms regardless of runnerHost fails the host-in-container contradiction test", () => {
    // The stamp check with r1-grade.ts's launch binding dropped for null (a copy of src with
    // the mutated r1-grade.ts, so the real module is untouched).
    const src = scratchDir("myco-r1-mutant-src-");
    cpSync(join(ROOT, "src"), join(src, "src"), { recursive: true });
    const grade = join(src, "src/benchmark/upstream/r1-grade.ts");
    const from = "    if (container !== false) return no;\n";
    const text = readFileSync(grade, "utf8");
    expect(text).toContain(from);
    writeFileSync(grade, text.replace(from, ""));
    const check = readFileSync(STAMP_CHECK, "utf8")
      .replace(
        '"../src/benchmark/upstream/r1-grade.ts"',
        JSON.stringify(join(src, "src/benchmark/upstream/r1-grade.ts")),
      )
      .replace(
        '"../src/benchmark/upstream/prereg.ts"',
        JSON.stringify(join(ROOT, "src/benchmark/upstream/prereg.ts")),
      );
    expect(refusesHostTrialStampedInContainer(check)).toBe(false);
  });

  it("mutant: the driver's result not compared fails the runner-trial-stamped-as-host test", () => {
    const check = readFileSync(STAMP_CHECK, "utf8");
    const from = ", { launched })";
    expect(check).toContain(from);
    expect(refusesRunnerTrialStampedAsHost(check.replace(from, ")"))).toBe(false);
  });

  it("mutant: the entrypoint flag optional fails the entrypoint refusal test", () => {
    const from = 'if [ "$digest_flags" != 1 ] || [ "$prev" = --runner-image-digest ]; then';
    const dir = scratchDir("myco-r1-entry-mutant-");
    const mutate = (path: string, name: string) => {
      const text = readFileSync(path, "utf8");
      expect(text, name).toContain(from);
      const out = join(dir, name);
      writeFileSync(out, text.replace(from, "if false; then"));
      return out;
    };
    expect(entrypointsRequireDigestFlag(mutate(ENTRYPOINT, "entrypoint.sh"), WRAPPER)).toBe(false);
    expect(entrypointsRequireDigestFlag(ENTRYPOINT, mutate(WRAPPER, "r1-runner-docker.sh"))).toBe(
      false,
    );
  });
});

/**
 * R2 G4 (lead ruling on #1308, issuecomment-7686136444): R2 mode of the driver. A dummy master
 * login (never a real one), a config root beside the results root, and a `mv` shim that fails a
 * rename onto the master when asked.
 */
interface R2Box {
  login: string;
  root: string;
  env: Record<string, string>;
}
const R2_LOGIN = ".credentials.json";
/** #1368: the docker context R2 trials name (the colima default profile's, as on the R2 host). */
const R2_CONTEXT = "colima";
/** The lines of the stub docker's `<DOCKER_CONTEXT> <argv>` log, one per docker call. */
function dockerContextOps(f: Fixture): string[] {
  const path = join(f.stub, "docker-context-ops");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}
const MV_FAIL_SHIM = (realMv: string) => `#!/bin/bash
if [ -n "\${FAIL_MV_TO:-}" ] && [ "\${@: -1}" = "$FAIL_MV_TO" ]; then exit 1; fi
exec ${realMv} "$@"
`;
function r2Box(f: Fixture, content = "dummy-master-login"): R2Box {
  const operator = join(f.dir, "operator");
  const root = join(f.dir, "claude-config-root");
  mkdirSync(operator);
  mkdirSync(root);
  const login = join(operator, "login.json");
  writeFileSync(login, content, { mode: 0o600 });
  const realMv = ["/usr/bin/mv", "/bin/mv"].find((p) => existsSync(p)) as string;
  writeFileSync(join(f.bin, "mv"), MV_FAIL_SHIM(realMv), { mode: 0o755 });
  writeBsdChmodShim(f.bin);
  return {
    login,
    root,
    env: {
      MYCO_R2_CLAUDE_LOGIN_FILE: login,
      MYCO_R2_CLAUDE_CONFIG_ROOT: root,
      MYCO_R2_DOCKER_CONTEXT: R2_CONTEXT,
    },
  };
}
const r2Fixture = (over: FixtureOptions = {}) =>
  fixture({ arm: "self-check", hostPlaceholders: true, claudeConfigDir: null, ...over });
const progressOf = (f: Fixture) =>
  readFileSync(join(f.results, "drive-logs", RUN_ID, "progress.log"), "utf8");
const g4Stamp = (f: Fixture) =>
  JSON.parse(readFileSync(join(f.results, "drive-logs", RUN_ID, "claude-config.json"), "utf8"));

/**
 * #1349 round 3 F1: the G4 signal tests. Each of the four signals the driver and
 * scripts/r2-claude-config.sh handle, with the driver's exit for it. They run the driver, and
 * every `bash` it calls (create and finish among them), under /bin/bash, the driver's shebang:
 * Apple's bash 3.2 on macOS (the trial Mac's), the system bash on Linux.
 */
const R2_CONFIG_SCRIPT = join(ROOT, "scripts/r2-claude-config.sh");
const G4_SIGNALS = [
  ["INT", 130],
  ["TERM", 143],
  ["HUP", 129],
  ["QUIT", 131],
] as const;
const SYSTEM_BASH_VERSION = spawnSync("/bin/bash", ["-c", 'printf %s "$BASH_VERSION"'], {
  encoding: "utf8",
}).stdout;
function useSystemBash(f: Fixture): void {
  symlinkSync("/bin/bash", join(f.bin, "bash"));
}
/** A shim for `tool` on PATH that runs `action` when its last argument is $VAR, then the real tool. */
function writeSignalShim(f: Fixture, tool: string, envVar: string, action: string): void {
  const real = [`/usr/bin/${tool}`, `/bin/${tool}`].find((p) => existsSync(p)) as string;
  writeFileSync(
    join(f.bin, tool),
    `#!/bin/bash
if [ -n "\${${envVar}:-}" ] && [ "\${@: -1}" = "$${envVar}" ]; then ${action}; fi
exec ${real} "$@"
`,
    { mode: 0o755 },
  );
}
/** The driver under /bin/bash in its own session, so a signal to its group never reaches vitest. */
function spawnDriverDetached(f: Fixture, env: Record<string, string>): ChildProcess {
  const child = spawn("/bin/bash", [DRIVER, ...f.args], {
    env: { ...f.env, ...env },
    stdio: "ignore",
    detached: true,
  });
  spawned.push(child);
  return child;
}
/**
 * The next trial (another run id) is not refused: create makes its dir, it launches, and finish
 * removes the dir. (The fixture's stub stamp names the first run id, so the next trial's stamp
 * check then refuses it, exit 24, after its finish. That refusal is the fixture's, not G4's.)
 */
function expectNextTrialRuns(f: Fixture, b: R2Box): void {
  const next = [...f.args];
  next[6] = "r2-next";
  const n = spawnSync("/bin/bash", [DRIVER, ...next], {
    encoding: "utf8",
    timeout: 90_000,
    env: { ...f.env, ...b.env },
  });
  expect(n.stderr).not.toContain("CLAUDE_CONFIG_NOT_FRESH");
  expect(n.status, n.stderr).not.toBe(3);
  const progress = readFileSync(
    join(f.results, "drive-logs", `r2-next-${TASK}`, "progress.log"),
    "utf8",
  );
  for (const mark of ["CLAUDE_CONFIG_CREATED", "LAUNCH_START", "CLAUDE_CONFIG_REMOVED"])
    expect(progress).toContain(mark);
  expect(readdirSync(b.root)).toEqual([]);
  expect(
    JSON.parse(
      readFileSync(join(f.results, "drive-logs", `r2-next-${TASK}`, "claude-config.json"), "utf8"),
    ),
  ).toMatchObject({ entriesAtLaunch: [R2_LOGIN], removedAtEnd: true });
}

describe("R2 G4: the driver's per-trial Claude config dir and read-only results root", SLOW, () => {
  it("normal end: a fresh dir holding only the login, the results root read-only except the run dir, the dir removed and an unchanged login left alone", () => {
    const f = r2Fixture();
    const b = r2Box(f);
    const before = statSync(b.login);
    const r = drive(f, DRIVER, b.env);
    expect(r.status, r.stderr).toBe(0);
    const argv = dockerRunCalls(f)[0] as string[];
    const trialDir = join(b.root, RUN_ID);
    const mounts: string[] = [];
    for (let i = 0; i < argv.length; i++) if (argv[i] === "-v") mounts.push(argv[i + 1] as string);
    expect(mounts).toEqual([
      "/var/run/docker.sock:/var/run/docker.sock",
      `${f.results}:${f.results}:ro`,
      `${f.results}/${RUN_ID}:${f.results}/${RUN_ID}`,
      `${trialDir}:/home/runner/.claude-config`,
    ]);
    expect(argv.filter((a) => a === "--run-dir-premade")).toHaveLength(1);
    // #1308 item 7: R2 mode runs R2's runner, which calls the G1/G2 keeper (--r2, once).
    expect(argv.filter((a) => a === "--r2")).toHaveLength(1);
    // (a) what the container found in its config dir at launch: the login file only.
    expect(readFileSync(join(f.stub, "config-entries"), "utf8")).toBe(`${R2_LOGIN}\n`);
    // (b) the dir is gone and the root is empty; the G4 stamp says so.
    expect(existsSync(trialDir)).toBe(false);
    expect(readdirSync(b.root)).toEqual([]);
    expect(g4Stamp(f)).toEqual({
      schema: "myco.r2-claude-config/1",
      runId: RUN_ID,
      entriesAtLaunch: [R2_LOGIN],
      removedAtEnd: true,
    });
    // (c) unchanged: the master is not written.
    const after = statSync(b.login);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
    expect(record(f)).toMatch(/launch exit 0, stamp sha256 /);
    // (d) nothing the driver wrote carries the login's contents.
    for (const text of [progressOf(f), record(f) ?? "", r.stdout, r.stderr])
      expect(text).not.toContain("dummy-master-login");
  });

  it("a login refreshed in the trial is copied back over the master; a trial error still finishes the dir", () => {
    const f = r2Fixture();
    const b = r2Box(f);
    writeFileSync(join(f.stub, "rotate-login"), "dummy-refreshed-login");
    const r = drive(f, DRIVER, { ...b.env, STUB_EXIT: "1" });
    expect(r.status, r.stderr).toBe(1);
    expect(readFileSync(b.login, "utf8")).toBe("dummy-refreshed-login");
    expect(statSync(b.login).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(f.dir, "operator"))).toEqual(["login.json"]);
    expect(existsSync(join(b.root, RUN_ID))).toBe(false);
    expect(g4Stamp(f)).toMatchObject({ removedAtEnd: true });
    expect(record(f)).toMatch(/launch exit 1, stamp sha256 /);
    expect(progressOf(f)).not.toContain("dummy-refreshed-login");
  });

  it("a stamp refusal after the launch still finishes the dir (exit 20, no RECORD.md line)", () => {
    const f = r2Fixture({ stamp: null });
    const b = r2Box(f);
    const r = drive(f, DRIVER, b.env);
    expect(r.status).toBe(20);
    expect(existsSync(join(b.root, RUN_ID))).toBe(false);
    expect(g4Stamp(f)).toMatchObject({ removedAtEnd: true });
    expect(record(f)).toBeNull();
  });

  it("a failed copy-back keeps the dir and the master, exits 34 with no RECORD.md line, and the next trial is refused", () => {
    const f = r2Fixture();
    const b = r2Box(f);
    writeFileSync(join(f.stub, "rotate-login"), "dummy-refreshed-login");
    const r = drive(f, DRIVER, { ...b.env, FAIL_MV_TO: b.login });
    expect(r.status).toBe(34);
    expect(r.stderr).toContain("REFUSED: CLAUDE_CONFIG_FINISH_FAILED");
    expect(readFileSync(b.login, "utf8")).toBe("dummy-master-login");
    expect(readFileSync(join(b.root, RUN_ID, R2_LOGIN), "utf8")).toBe("dummy-refreshed-login");
    expect(g4Stamp(f)).toMatchObject({ removedAtEnd: false });
    expect(progressOf(f)).toContain("CLAUDE_CONFIG_FINISH_FAILED");
    expect(record(f)).toBeNull();
    expect(lockFree(f.lock)).toBe(true);
    // The next trial (another run id) is refused before anything launches.
    const next = [...f.args];
    next[6] = "r2-next";
    const n = spawnSync("bash", [DRIVER, ...next], {
      encoding: "utf8",
      timeout: 90_000,
      env: { ...f.env, ...b.env },
    });
    expect(n.status).toBe(3);
    expect(n.stderr).toContain("REFUSED: CLAUDE_CONFIG_NOT_FRESH");
    expect(dockerRunCalls(f)).toHaveLength(1);
    expect(existsSync(join(f.results, `r2-next-${TASK}`))).toBe(false);
  });

  it("refuses R2 mode without the runner image, beside MYCO_R1_CLAUDE_CONFIG_DIR, with unplain paths or a login under the results root, before the lock", () => {
    const cases: [FixtureOptions, (f: Fixture, b: R2Box) => Record<string, string>, string][] = [
      [{ runnerImage: null, arm: "no-gate" }, (_f, b) => b.env, "R2_RUNNER_IMAGE_REQUIRED"],
      [{ claudeConfigDir: CLAUDE_CONFIG_DIR }, (_f, b) => b.env, "CLAUDE_CONFIG_MODE_CONFLICT"],
      [
        {},
        (_f, b) => ({ ...b.env, MYCO_R2_CLAUDE_LOGIN_FILE: "login.json" }),
        "R2_CLAUDE_CONFIG_INVALID",
      ],
      [
        {},
        (_f, b) => ({ ...b.env, MYCO_R2_CLAUDE_CONFIG_ROOT: `${b.root}/../x` }),
        "R2_CLAUDE_CONFIG_INVALID",
      ],
      [
        {},
        (f, b) => ({ ...b.env, MYCO_R2_CLAUDE_CONFIG_ROOT: join(f.results, "cfg") }),
        "R2_CLAUDE_CONFIG_IN_RESULTS",
      ],
      // Round 1 note 3: a parent that reaches the results root through a symbolic link is
      // refused too (the link is made before the driver makes the results root; it resolves
      // by the time of the check).
      [
        {},
        (f, b) => {
          mkdirSync(join(f.results, "cfg"), { recursive: true });
          symlinkSync(f.results, join(f.dir, "results-alias"));
          return { ...b.env, MYCO_R2_CLAUDE_CONFIG_ROOT: join(f.dir, "results-alias", "cfg") };
        },
        "R2_CLAUDE_CONFIG_IN_RESULTS",
      ],
      [
        {},
        (f, b) => {
          mkdirSync(join(f.results, "deep"), { recursive: true });
          writeFileSync(join(f.results, "deep", "login.json"), "dummy-master-login", {
            mode: 0o600,
          });
          symlinkSync(join(f.results, "deep"), join(f.dir, "deep-alias"));
          return { ...b.env, MYCO_R2_CLAUDE_LOGIN_FILE: join(f.dir, "deep-alias", "login.json") };
        },
        "R2_CLAUDE_CONFIG_IN_RESULTS",
      ],
      [
        {},
        (f, b) => ({ ...b.env, MYCO_R2_CLAUDE_LOGIN_FILE: join(f.dir, "missing", "login.json") }),
        "R2_CLAUDE_CONFIG_INVALID",
      ],
    ];
    for (const [over, envOf, code] of cases) {
      const f = r2Fixture(over);
      const b = r2Box(f);
      const r = drive(f, DRIVER, envOf(f, b));
      expect(r.status, code).toBe(2);
      expect(r.stderr).toContain(`REFUSED: ${code}`);
      expect(dockerRunCalls(f)).toHaveLength(0);
      expect(existsSync(join(f.results, "drive-logs", RUN_ID))).toBe(false);
      expect(readdirSync(b.root)).toEqual([]);
    }
  });

  it("a signal mid-trial: the sweep stops the container, then the EXIT trap finishes the dir (exit 143)", async () => {
    const outside = scratchDir("myco-r2-signal-");
    const login = join(outside, "login.json");
    const root = join(outside, "claude-config-root");
    mkdirSync(root);
    writeFileSync(login, "dummy-master-login", { mode: 0o600 });
    const r = await runWithContainer("slow", "SIGTERM", {
      MYCO_R1_CLAUDE_CONFIG_DIR: "",
      MYCO_R2_CLAUDE_LOGIN_FILE: login,
      MYCO_R2_CLAUDE_CONFIG_ROOT: root,
      MYCO_R2_DOCKER_CONTEXT: R2_CONTEXT,
      MYCO_R1_DRIVE_KILL_GRACE_S: "5",
    });
    expect(r.code).toBe(143);
    // #1368: every docker call of the trial, the signal sweep's kill and inspects included, went
    // to the R2 context.
    const ops = dockerContextOps(r.f);
    expect(ops.some((l) => l.startsWith(`${R2_CONTEXT} kill --signal=TERM `))).toBe(true);
    expect(ops.some((l) => l.startsWith(`${R2_CONTEXT} container inspect `))).toBe(true);
    expect(ops.filter((l) => !l.startsWith(`${R2_CONTEXT} `))).toEqual([]);
    expect(r.violations).toBe(0);
    expect(r.freeAfter).toBe(true);
    expect(readdirSync(root)).toEqual([]);
    expect(g4Stamp(r.f)).toMatchObject({ entriesAtLaunch: [R2_LOGIN], removedAtEnd: true });
    expect(r.progress).toMatch(/TRIAL_PROCESSES_GONE|INTERRUPTED/);
    expect(r.progress.indexOf("CLAUDE_CONFIG_REMOVED")).toBeGreaterThan(
      r.progress.indexOf("INTERRUPTED"),
    );
    expect(readFileSync(login, "utf8")).toBe("dummy-master-login");
  });

  it("the G4 signal tests run under /bin/bash, the driver's shebang (bash 3.2 on macOS) (#1349 round 3 F1)", () => {
    expect(readFileSync(DRIVER, "utf8").split("\n")[0]).toBe("#!/bin/bash");
    expect(readFileSync(R2_CONFIG_SCRIPT, "utf8").split("\n")[0]).toBe("#!/bin/bash");
    // On macOS, /bin/bash is Apple's bash 3.2, the trial Mac's: the tests below run the driver,
    // create and finish under it there. On Linux it is the system bash.
    if (process.platform === "darwin") expect(SYSTEM_BASH_VERSION).toMatch(/^3\.2\./);
    else expect(SYSTEM_BASH_VERSION).toMatch(/^\d+\.\d+\./);
  });

  it.each(G4_SIGNALS)(
    "SIG%s to the driver's process group during the normal-path copy-back leaves no temp copy of the login beside the master (round 1 note 2; #1349 round 3 F1)",
    async (sig, exit) => {
      // The verifier's interrupt_finish.sh shape: dummy logins, a login refreshed in the trial, and
      // an `mv` shim that sends the signal to its whole process group (the driver's) on the rename
      // onto the master, then runs the real mv. The driver runs in its own session (detached), so
      // the signal never reaches the test runner.
      const f = r2Fixture();
      const b = r2Box(f);
      useSystemBash(f);
      writeSignalShim(f, "mv", "SIG_MV_TO", `kill -${sig} 0`);
      writeFileSync(join(f.stub, "rotate-login"), "dummy-refreshed-login");
      const { code } = await exited(spawnDriverDetached(f, { ...b.env, SIG_MV_TO: b.login }));
      expect(code).toBe(exit);
      // No `.login.json.XXXXXX` is left: the copy-back ran to its rename, whole.
      expect(readdirSync(join(f.dir, "operator"))).toEqual(["login.json"]);
      expect(readFileSync(b.login, "utf8")).toBe("dummy-refreshed-login");
      expect(statSync(b.login).mode & 0o777).toBe(0o600);
      expect(readdirSync(b.root)).toEqual([]);
      expect(g4Stamp(f)).toMatchObject({ entriesAtLaunch: [R2_LOGIN], removedAtEnd: true });
      // finish ran once, to its end; the driver then acted on the signal (its trap runs as soon as
      // finish returns, before the next note).
      expect(progressOf(f)).toContain(`INTERRUPTED signal exit=${exit}`);
      expect(record(f)).toBeNull();
      expect(lockFree(f.lock)).toBe(true);
      expectNextTrialRuns(f, b);
    },
  );

  /**
   * After a signal during create: the trial dir finished, nothing launched, the lock free. At
   * 03043da9 the driver ran create inside $( ), and a TERM, HUP or QUIT to the group killed that
   * subshell: the dir was left in the root, the stamp said removedAtEnd null and the next trial
   * was refused (CLAUDE_CONFIG_NOT_FRESH, exit 3).
   */
  const expectCreateInterruptFinished = (f: Fixture, b: R2Box) => {
    expect(readdirSync(b.root)).toEqual([]);
    expect(g4Stamp(f)).toEqual({
      schema: "myco.r2-claude-config/1",
      runId: RUN_ID,
      entriesAtLaunch: [R2_LOGIN],
      removedAtEnd: true,
    });
    expect(progressOf(f)).toContain("CLAUDE_CONFIG_REMOVED");
    expect(readFileSync(b.login, "utf8")).toBe("dummy-master-login");
    expect(readdirSync(join(f.dir, "operator"))).toEqual(["login.json"]);
    expect(dockerRunCalls(f)).toHaveLength(0);
    expect(record(f)).toBeNull();
    expect(lockFree(f.lock)).toBe(true);
  };

  it.each(G4_SIGNALS)(
    "SIG%s to the driver's process group during create leaves no trial dir behind, and the next trial is not refused (round 2 N1; #1349 round 3 F1)",
    async (sig, exit) => {
      // The verifier's N1 probe, and round 3's F1 table: a `cp` shim that sends the signal to its
      // whole process group (the driver's) on the copy-in of the login into the trial dir, then
      // runs the real cp. The driver runs in its own session (detached), so the signal never
      // reaches the test runner.
      const f = r2Fixture();
      const b = r2Box(f);
      useSystemBash(f);
      writeSignalShim(f, "cp", "SIG_CP_TO", `kill -${sig} 0`);
      const { code } = await exited(
        spawnDriverDetached(f, { ...b.env, SIG_CP_TO: join(b.root, RUN_ID, R2_LOGIN) }),
      );
      expect(code).toBe(exit);
      // create ran to its end, the driver then acted on the signal and finished the dir.
      expectCreateInterruptFinished(f, b);
      expectNextTrialRuns(f, b);
    },
  );

  it("control: SIGTERM to the driver's PID alone during create leaves no trial dir behind (#1349 round 3 F1)", async () => {
    // The driver runs detached, so it leads its own process group: the shim's process group id
    // is the driver's PID. `kill -TERM <pid>` reaches the driver only, not create or the shim.
    const f = r2Fixture();
    const b = r2Box(f);
    useSystemBash(f);
    writeSignalShim(f, "cp", "SIG_CP_TO", `kill -TERM "$(ps -o pgid= -p $$ | tr -d ' ')"`);
    const { code } = await exited(
      spawnDriverDetached(f, { ...b.env, SIG_CP_TO: join(b.root, RUN_ID, R2_LOGIN) }),
    );
    expect(code).toBe(143);
    expectCreateInterruptFinished(f, b);
    expectNextTrialRuns(f, b);
  });

  it.each(G4_SIGNALS)(
    "SIG%s to the driver's process group during the EXIT trap's finish is ignored: the dir is still finished (#1349 round 3 F1)",
    async (sig) => {
      // A SIGINT during create sends the driver down terminate and its EXIT trap, which runs
      // finish. An `rm` shim then sends a second signal to the group on finish's removal of the
      // trial dir. The driver's EXIT trap and finish both ignore it: the dir is removed, and the
      // exit stays the first signal's.
      const f = r2Fixture();
      const b = r2Box(f);
      useSystemBash(f);
      writeSignalShim(f, "cp", "SIG_CP_TO", "kill -INT 0");
      writeSignalShim(f, "rm", "SIG_RM_TO", `kill -${sig} 0`);
      const trialDir = join(b.root, RUN_ID);
      const { code } = await exited(
        spawnDriverDetached(f, {
          ...b.env,
          SIG_CP_TO: join(trialDir, R2_LOGIN),
          SIG_RM_TO: trialDir,
        }),
      );
      expect(code).toBe(130);
      expectCreateInterruptFinished(f, b);
    },
  );

  it("without the R2 variables the R1 mounts are unchanged (results root read-write, no premade run dir)", () => {
    const f = fixture({ arm: "self-check", hostPlaceholders: true });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(0);
    const argv = dockerRunCalls(f)[0] as string[];
    expect(argv).toEqual(expectedDockerRunArgv(f, "self-check"));
    expect(argv).not.toContain(`${f.results}:${f.results}:ro`);
    expect(argv).not.toContain("--run-dir-premade");
    // #1308 item 7: R1 mode runs R1's runner (no --r2).
    expect(argv).not.toContain("--r2");
  });
});

describe("R2 G4: r1-runner-docker.sh MYCO_R2_RUN_DIR", () => {
  const dry = (env: Record<string, string>, args: string[]) =>
    spawnSync("bash", [WRAPPER, RUNNER_IMAGE, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, MYCO_R1_DOCKER_DRY_RUN: "1", ...env },
    });
  const launch = ["launch", "--runner-image-digest", RUNNER_DIGEST];
  it("mounts the results root read-only and only the premade run dir writable, and refuses anything else", () => {
    const dir = scratchDir("myco-r2-mount-");
    const results = join(dir, "results");
    const run = join(results, "r2-t");
    mkdirSync(run, { recursive: true });
    const ok = dry({ MYCO_R2_RUN_DIR: run }, [results, "/cfg", ...launch, "--run-dir-premade"]);
    expect(ok.status, ok.stderr).toBe(0);
    const argv = ok.stdout.trim().split("\n");
    const mounts = argv.flatMap((a, i) => (argv[i - 1] === "-v" ? [a] : []));
    expect(mounts).toEqual([
      "/var/run/docker.sock:/var/run/docker.sock",
      `${results}:${results}:ro`,
      `${run}:${run}`,
      "/cfg:/home/runner/.claude-config",
    ]);
    for (const [env, args, code] of [
      [{ MYCO_R2_RUN_DIR: run }, [results, "/cfg", ...launch], "RUN_DIR_PREMADE_REQUIRED"],
      [
        { MYCO_R2_RUN_DIR: run },
        [results, "/cfg", ...launch, "--run-dir-premade", "--run-dir-premade"],
        "RUN_DIR_PREMADE_REQUIRED",
      ],
      [
        { MYCO_R2_RUN_DIR: join(dir, "elsewhere") },
        [results, "/cfg", ...launch],
        "RUN_DIR_INVALID",
      ],
      [{ MYCO_R2_RUN_DIR: `${run}/x` }, [results, "/cfg", ...launch], "RUN_DIR_INVALID"],
      [
        { MYCO_R2_RUN_DIR: join(results, "missing") },
        [results, "/cfg", ...launch],
        "RUN_DIR_INVALID",
      ],
      [{ MYCO_R2_RUN_DIR: run }, [results, "/cfg", "preflight"], "RUN_DIR_LAUNCH_ONLY"],
    ] as const) {
      const r = dry({ ...env }, [...args]);
      expect(r.status, code).toBe(2);
      expect(r.stderr).toContain(`REFUSED: ${code}`);
    }
  });
});

/**
 * #1368 (lead ruling outer-20261216T0317Z-r2-docker-context): R2 mode names its docker context
 * (MYCO_R2_DOCKER_CONTEXT), checks both images in it before the launch and records the context
 * and its endpoint; R1 mode keeps colima-myco-r1. The stub docker's context store stands in for
 * the R2 host as the issue found it: R2's images only in the colima default profile's context,
 * and no colima-myco-r1 context at all.
 */
const R2_ENDPOINT = "unix:///var/run/colima-default/docker.sock";
const R1_CONTEXT = "colima-myco-r1";
const TAGGED_RUNNER_IMAGE = `${RUNNER_REPO}:835160e1@${RUNNER_DIGEST}`;
type ContextStore = Record<string, { endpoint: string; images: string[] }>;
const R2_HOST: ContextStore = {
  [R2_CONTEXT]: { endpoint: R2_ENDPOINT, images: [FLEET_IMAGE, RUNNER_IMAGE] },
};
function contextStore(f: Fixture, store: ContextStore): void {
  mkdirSync(join(f.stub, "contexts"));
  mkdirSync(join(f.stub, "image-store"));
  for (const [name, c] of Object.entries(store)) {
    writeFileSync(join(f.stub, "contexts", name), c.endpoint ? `${c.endpoint}\n` : "");
    writeFileSync(join(f.stub, "image-store", name), c.images.map((i) => `${i}\n`).join(""));
  }
}
const contextRecord = (f: Fixture) =>
  JSON.parse(readFileSync(join(f.results, "drive-logs", RUN_ID, "docker-context.json"), "utf8"));
const allIn = (ops: string[], ctx: string) =>
  ops.length > 0 && ops.every((l) => l.startsWith(`${ctx} `));

/** The R2 trial on the R2 host reaches the launch, and every docker call goes to its context. */
function r2LaunchesInItsContext(
  driver = DRIVER,
  store: ContextStore = R2_HOST,
  env: Record<string, string> = {},
): boolean {
  const f = r2Fixture({ env });
  contextStore(f, store);
  const b = r2Box(f);
  const r = drive(f, driver, b.env);
  const ops = dockerContextOps(f);
  return (
    r.status === 0 &&
    dockerRunCalls(f).length === 1 &&
    allIn(ops, R2_CONTEXT) &&
    ops.some((l) => l.startsWith(`${R2_CONTEXT} container inspect `)) &&
    record(f) !== null &&
    lockFree(f.lock)
  );
}

/** The R2 trial's run record names the context and its endpoint, before the launch. */
function r2RecordsContext(driver = DRIVER): boolean {
  const f = r2Fixture();
  contextStore(f, R2_HOST);
  const b = r2Box(f);
  if (drive(f, driver, b.env).status !== 0) return false;
  const progress = progressOf(f);
  const line = `DOCKER_CONTEXT context ${R2_CONTEXT} endpoint ${R2_ENDPOINT}`;
  if (!existsSync(join(f.results, "drive-logs", RUN_ID, "docker-context.json"))) return false;
  return (
    progress.includes(line) &&
    progress.indexOf(line) < progress.indexOf("LAUNCH_START") &&
    JSON.stringify(contextRecord(f)) ===
      JSON.stringify({
        schema: "myco.r2-docker-context/1",
        runId: RUN_ID,
        context: R2_CONTEXT,
        endpoint: R2_ENDPOINT,
      })
  );
}

interface R2RefusalCase {
  code: string;
  /** Refused after the lock (logged REFUSED in progress.log), or before it (no docker call). */
  afterLock: boolean;
  store?: ContextStore;
  env?: Record<string, string>;
  opts?: FixtureOptions;
  flags?: string[];
}
/** The R2 trial is refused with `code` (exit 2): no launch, no record, the lock free, no config dir. */
function r2RefusedWith(c: R2RefusalCase, driver = DRIVER): boolean {
  const f = r2Fixture(c.opts);
  if (c.store) contextStore(f, c.store);
  for (const flag of c.flags ?? []) writeFileSync(join(f.stub, flag), "");
  const b = r2Box(f);
  const r = drive(f, driver, { ...b.env, ...c.env });
  const common =
    r.status === 2 &&
    r.stderr.includes(`REFUSED: ${c.code}\n`) &&
    dockerRunCalls(f).length === 0 &&
    record(f) === null &&
    lockFree(f.lock) &&
    readdirSync(b.root).length === 0;
  if (!common) return false;
  if (!c.afterLock)
    return dockerContextOps(f).length === 0 && !existsSync(join(f.results, "drive-logs", RUN_ID));
  const refusals = readDriverRefusals(f.results);
  return (
    refusals.total === 1 &&
    refusals.byCode[c.code] === 1 &&
    allIn(dockerContextOps(f), c.env?.MYCO_R2_DOCKER_CONTEXT ?? R2_CONTEXT) &&
    !progressOf(f).includes("CLAUDE_CONFIG_CREATED")
  );
}

const R2_BEFORE_LOCK: [string, R2RefusalCase][] = [
  [
    "no context",
    { code: "R2_DOCKER_CONTEXT_REQUIRED", afterLock: false, env: { MYCO_R2_DOCKER_CONTEXT: "" } },
  ],
  [
    "a context name with a space",
    {
      code: "R2_DOCKER_CONTEXT_INVALID",
      afterLock: false,
      env: { MYCO_R2_DOCKER_CONTEXT: "colima default" },
    },
  ],
  [
    "a context name that is an option",
    { code: "R2_DOCKER_CONTEXT_INVALID", afterLock: false, env: { MYCO_R2_DOCKER_CONTEXT: "-H" } },
  ],
  [
    "DOCKER_HOST set (docker lets it override the context)",
    {
      code: "R2_DOCKER_HOST_SET",
      afterLock: false,
      env: { DOCKER_HOST: "unix:///var/run/docker.sock" },
    },
  ],
  [
    "a tag+digest runner reference",
    {
      code: "RUNNER_IMAGE_TAG_AND_DIGEST",
      afterLock: false,
      store: R2_HOST,
      opts: { runnerImage: TAGGED_RUNNER_IMAGE },
    },
  ],
];
const R2_AFTER_LOCK: [string, R2RefusalCase][] = [
  [
    "a context docker does not have",
    {
      code: "R2_DOCKER_CONTEXT_NOT_FOUND",
      afterLock: true,
      store: { other: { endpoint: R2_ENDPOINT, images: [FLEET_IMAGE, RUNNER_IMAGE] } },
    },
  ],
  [
    "a context with no docker endpoint",
    {
      code: "R2_DOCKER_CONTEXT_NOT_FOUND",
      afterLock: true,
      store: { [R2_CONTEXT]: { endpoint: "", images: [FLEET_IMAGE, RUNNER_IMAGE] } },
    },
  ],
  [
    "the fleet image missing in the context",
    {
      code: "R2_FLEET_IMAGE_MISSING",
      afterLock: true,
      store: {
        [R2_CONTEXT]: { endpoint: R2_ENDPOINT, images: [RUNNER_IMAGE] },
        [R1_CONTEXT]: { endpoint: "unix:///r1.sock", images: [FLEET_IMAGE, RUNNER_IMAGE] },
      },
    },
  ],
  [
    "the runner image missing in the context",
    {
      code: "R2_RUNNER_IMAGE_MISSING",
      afterLock: true,
      store: {
        [R2_CONTEXT]: { endpoint: R2_ENDPOINT, images: [FLEET_IMAGE] },
        [R1_CONTEXT]: { endpoint: "unix:///r1.sock", images: [FLEET_IMAGE, RUNNER_IMAGE] },
      },
    },
  ],
  [
    "a runner digest docker does not list (the repository holds another)",
    {
      code: "R2_RUNNER_IMAGE_MISSING",
      afterLock: true,
      store: R2_HOST,
      opts: { runnerImage: `${RUNNER_REPO}@${OTHER_RUNNER_DIGEST}` },
    },
  ],
  [
    "a runner whose RepoDigests list no entry for its repository",
    {
      code: "RUNNER_IMAGE_NOT_RESOLVED",
      afterLock: true,
      store: R2_HOST,
      opts: { repoDigests: `["other/repo@${RUNNER_DIGEST}"]\n` },
    },
  ],
  [
    "an unreachable daemon",
    {
      code: "R2_DOCKER_UNREACHABLE",
      afterLock: true,
      store: R2_HOST,
      flags: ["daemon-unreachable"],
    },
  ],
];

/** An R1 runner trial: exactly these docker calls, every one with DOCKER_CONTEXT colima-myco-r1. */
function r1ExactContextSequence(driver = DRIVER, env: Record<string, string> = {}): boolean {
  const f = fixture({ arm: "self-check", hostPlaceholders: true });
  const r = drive(f, driver, env);
  if (r.status !== 0) return false;
  const run = (dockerRunCalls(f)[0] ?? []).slice(1).join(" ");
  const expected = [
    `image inspect --format {{json .RepoDigests}} ${RUNNER_IMAGE}`,
    `run --rm --entrypoint stat -v /var/run/docker.sock:/s ${RUNNER_IMAGE} -c %g /s`,
    run,
    `container inspect -f {{.State.Running}} ${CONTAINER_NAME}`,
  ].map((op) => `${R1_CONTEXT} ${op}`);
  return (
    run === expectedDockerRunArgv(f, "self-check").slice(1).join(" ") &&
    JSON.stringify(dockerContextOps(f)) === JSON.stringify(expected) &&
    !existsSync(join(f.results, "drive-logs", RUN_ID, "docker-context.json"))
  );
}

/** R1 mode with MYCO_R2_DOCKER_CONTEXT set is refused before the lock, runner or host launch. */
function r1RefusesStrayR2Context(driver = DRIVER): boolean {
  for (const opts of [
    { arm: "self-check", hostPlaceholders: true },
    { arm: "no-gate", runnerImage: null, claudeConfigDir: null },
  ] as FixtureOptions[]) {
    const f = fixture(opts);
    const r = drive(f, driver, { MYCO_R2_DOCKER_CONTEXT: R2_CONTEXT });
    if (
      r.status !== 2 ||
      !r.stderr.includes("REFUSED: R2_DOCKER_CONTEXT_WITHOUT_R2_MODE\n") ||
      dockerContextOps(f).length !== 0 ||
      hostCalls(f).length !== 0 ||
      existsSync(join(f.results, "drive-logs", RUN_ID)) ||
      !lockFree(f.lock)
    )
      return false;
  }
  return true;
}

/** A tag+digest runner reference is refused with its own code before the lock, in R1 mode too. */
function refusesTagAndDigest(driver = DRIVER): boolean {
  const f = fixture({
    arm: "self-check",
    hostPlaceholders: true,
    runnerImage: TAGGED_RUNNER_IMAGE,
  });
  const r = drive(f, driver);
  return (
    r.status === 2 &&
    r.stderr.includes("REFUSED: RUNNER_IMAGE_TAG_AND_DIGEST\n") &&
    dockerContextOps(f).length === 0 &&
    !existsSync(join(f.results, "drive-logs", RUN_ID)) &&
    r2RefusedWith(R2_BEFORE_LOCK[4]?.[1] as R2RefusalCase, driver)
  );
}

/** The R2 signal sweep (SIGTERM mid-trial): its kill and inspects all go to the R2 context. */
async function r2SignalSweepInContext(driver = DRIVER): Promise<boolean> {
  const outside = scratchDir("myco-r2-ctx-signal-");
  const login = join(outside, "login.json");
  const root = join(outside, "claude-config-root");
  mkdirSync(root);
  writeFileSync(login, "dummy-master-login", { mode: 0o600 });
  const r = await runWithContainer(
    "slow",
    "SIGTERM",
    {
      MYCO_R1_CLAUDE_CONFIG_DIR: "",
      MYCO_R2_CLAUDE_LOGIN_FILE: login,
      MYCO_R2_CLAUDE_CONFIG_ROOT: root,
      MYCO_R2_DOCKER_CONTEXT: R2_CONTEXT,
      MYCO_R1_DRIVE_KILL_GRACE_S: "5",
    },
    { driver },
  );
  const ops = dockerContextOps(r.f);
  return (
    r.code === 143 &&
    r.freeAfter &&
    ops.some((l) => l === `${R2_CONTEXT} kill --signal=TERM ${CONTAINER_NAME}`) &&
    ops.some((l) => l.startsWith(`${R2_CONTEXT} container inspect `)) &&
    allIn(ops, R2_CONTEXT)
  );
}

/**
 * #1368 round 2 (B1): the trial ends and leaves an exited container that `--rm` has not removed
 * yet (`stopped-container`). The sweep's `rm -f` of it goes to the R2 context, as every docker
 * call of the trial does. A short grace keeps a mutant's failing sweep inside the drive timeout.
 */
function r2StoppedContainerRemovedInContext(driver = DRIVER): boolean {
  const f = r2Fixture({ env: { MYCO_R1_DRIVE_KILL_GRACE_S: "1" } });
  contextStore(f, R2_HOST);
  writeFileSync(join(f.stub, "stopped-container"), "");
  const b = r2Box(f);
  const r = drive(f, driver, b.env);
  const ops = dockerContextOps(f);
  const sweep = [
    `container inspect -f {{.State.Running}} ${CONTAINER_NAME}`,
    `rm -f ${CONTAINER_NAME}`,
    `container inspect -f {{.State.Running}} ${CONTAINER_NAME}`,
  ].map((op) => `${R2_CONTEXT} ${op}`);
  return (
    r.status === 0 &&
    dockerRunCalls(f).length === 1 &&
    JSON.stringify(ops.slice(-3)) === JSON.stringify(sweep) &&
    allIn(ops, R2_CONTEXT) &&
    !existsSync(join(f.stub, "stopped-container")) &&
    record(f) !== null &&
    lockFree(f.lock)
  );
}

/**
 * #1368 round 2 (note 2): endpoints JSON would have to escape. docker-context.json is written
 * with printf, so the endpoint regex is what keeps it valid JSON.
 */
const UNSAFE_ENDPOINTS: [string, string][] = [
  ["a double quote", 'unix:///var/run/a"b.sock'],
  ["a backslash", "unix:///var/run/a\\b.sock"],
  ["a control character (0x01)", "unix:///var/run/a\u0001b.sock"],
  ["a control character (0x1b)", "unix:///var/run/a\u001bb.sock"],
];
/** An unsafe endpoint is refused (R2_DOCKER_CONTEXT_NOT_FOUND) and no docker-context.json is written. */
function r2RefusesUnsafeEndpoint(endpoint: string, driver = DRIVER): boolean {
  const f = r2Fixture();
  contextStore(f, { [R2_CONTEXT]: { endpoint, images: [FLEET_IMAGE, RUNNER_IMAGE] } });
  const b = r2Box(f);
  const r = drive(f, driver, b.env);
  return (
    r.status === 2 &&
    r.stderr.includes("REFUSED: R2_DOCKER_CONTEXT_NOT_FOUND\n") &&
    !existsSync(join(f.results, "drive-logs", RUN_ID, "docker-context.json")) &&
    !progressOf(f).includes("DOCKER_CONTEXT context ") &&
    dockerRunCalls(f).length === 0 &&
    record(f) === null &&
    lockFree(f.lock) &&
    readdirSync(b.root).length === 0
  );
}

describe("#1368: R2 mode takes an explicit docker context", SLOW, () => {
  it("repro: an R2 trial whose images exist only in another context than colima-myco-r1 reaches the launch in its context", () => {
    // At 835160e1 the driver inspected colima-myco-r1 (absent here) and refused with
    // RUNNER_IMAGE_NOT_RESOLVED within a second.
    expect(r2LaunchesInItsContext()).toBe(true);
    // A stale colima-myco-r1 that still exists but holds neither image changes nothing.
    expect(
      r2LaunchesInItsContext(DRIVER, {
        ...R2_HOST,
        [R1_CONTEXT]: {
          endpoint: "unix:///var/run/colima-myco-r1/docker.sock",
          images: [],
        },
      }),
    ).toBe(true);
  });

  it("the exact R2 docker sequence: context, fleet image, runner image, digest, launch, sweep; all in the R2 context", () => {
    const f = r2Fixture();
    contextStore(f, R2_HOST);
    const b = r2Box(f);
    const r = drive(f, DRIVER, b.env);
    expect(r.status, r.stderr).toBe(0);
    const run = (dockerRunCalls(f)[0] as string[]).slice(1).join(" ");
    expect(dockerContextOps(f)).toEqual(
      [
        `context inspect --format {{.Endpoints.docker.Host}} ${R2_CONTEXT}`,
        `image inspect --format {{.Id}} ${FLEET_IMAGE}`,
        `image inspect --format {{.Id}} ${RUNNER_IMAGE}`,
        `image inspect --format {{json .RepoDigests}} ${RUNNER_IMAGE}`,
        `run --rm --entrypoint stat -v /var/run/docker.sock:/s ${RUNNER_IMAGE} -c %g /s`,
        run,
        `container inspect -f {{.State.Running}} ${CONTAINER_NAME}`,
      ].map((op) => `${R2_CONTEXT} ${op}`),
    );
    const progress = progressOf(f);
    const order = [
      "LOCK_ACQUIRED",
      `DOCKER_CONTEXT context ${R2_CONTEXT} endpoint ${R2_ENDPOINT}`,
      `FLEET_IMAGE_PRESENT ${FLEET_IMAGE}`,
      `RUNNER_IMAGE_PRESENT ${RUNNER_IMAGE}`,
      `RUNNER_IMAGE_RESOLVED requested ${RUNNER_DIGEST} resolved ${RUNNER_DIGEST}`,
      "CLAUDE_CONFIG_CREATED",
      "LAUNCH_START",
    ].map((mark) => progress.indexOf(mark));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("the run record names the context and its docker endpoint (progress.log and docker-context.json)", () => {
    expect(r2RecordsContext()).toBe(true);
  });

  it.each(R2_BEFORE_LOCK)("refuses %s before the lock, with no docker call", (_label, c) => {
    expect(r2RefusedWith(c)).toBe(true);
  });

  it.each(R2_AFTER_LOCK)(
    "refuses %s before the launch, logged REFUSED in progress.log",
    (_label, c) => {
      expect(r2RefusedWith(c)).toBe(true);
    },
  );

  it("a refusal after the context is read still records the context and endpoint", () => {
    const f = r2Fixture();
    contextStore(f, { [R2_CONTEXT]: { endpoint: R2_ENDPOINT, images: [RUNNER_IMAGE] } });
    const b = r2Box(f);
    expect(drive(f, DRIVER, b.env).status).toBe(2);
    expect(contextRecord(f)).toMatchObject({ context: R2_CONTEXT, endpoint: R2_ENDPOINT });
  });

  it("the signal sweep's docker kill and inspects go to the R2 context", async () => {
    expect(await r2SignalSweepInContext()).toBe(true);
  });

  it("the sweep's rm -f of an exited container --rm has not removed goes to the R2 context (round 2 B1)", () => {
    expect(r2StoppedContainerRemovedInContext()).toBe(true);
  });

  it.each(UNSAFE_ENDPOINTS)(
    "an endpoint with %s is refused (R2_DOCKER_CONTEXT_NOT_FOUND) and no docker-context.json is written (round 2 note 2)",
    (_label, endpoint) => {
      expect(r2RefusesUnsafeEndpoint(endpoint)).toBe(true);
    },
  );

  it("the endpoints docker uses besides unix sockets are accepted and recorded as valid JSON (round 2 note 2)", () => {
    for (const endpoint of [
      "tcp://127.0.0.1:2376",
      "ssh://runner@r2-host:22",
      "npipe:////./pipe/docker_engine",
    ]) {
      const f = r2Fixture();
      contextStore(f, { [R2_CONTEXT]: { endpoint, images: [FLEET_IMAGE, RUNNER_IMAGE] } });
      const b = r2Box(f);
      const r = drive(f, DRIVER, b.env);
      expect(r.status, `${endpoint}: ${r.stderr}`).toBe(0);
      expect(contextRecord(f)).toEqual({
        schema: "myco.r2-docker-context/1",
        runId: RUN_ID,
        context: R2_CONTEXT,
        endpoint,
      });
    }
  });

  it("the keeper's docker inspects go to the R2 context (a container that survives docker kill, exit 125)", async () => {
    const f = r2Fixture({ env: { MYCO_R1_DRIVE_KILL_GRACE_S: "1" } });
    const b = r2Box(f);
    writeFileSync(join(f.stub, "ghost-container"), "");
    const r = drive(f, DRIVER, b.env);
    expect(r.status, r.stderr).toBe(125);
    const atExit = dockerContextOps(f).length;
    await sleep(1500);
    expect(lockFree(f.lock)).toBe(false);
    rmSync(join(f.stub, "ghost-container"));
    await waitForLockFree(f.lock, 15_000);
    const ops = dockerContextOps(f);
    expect(ops.length).toBeGreaterThan(atExit);
    expect(ops.slice(atExit).some((l) => l.startsWith(`${R2_CONTEXT} container inspect `))).toBe(
      true,
    );
    expect(allIn(ops, R2_CONTEXT)).toBe(true);
  });
});

describe("#1368: R1 mode keeps colima-myco-r1", SLOW, () => {
  it("an R1 runner trial makes exactly its four docker calls, each with DOCKER_CONTEXT colima-myco-r1", () => {
    expect(r1ExactContextSequence()).toBe(true);
    // A DOCKER_CONTEXT in the operator's environment does not change it.
    expect(r1ExactContextSequence(DRIVER, { DOCKER_CONTEXT: R2_CONTEXT })).toBe(true);
    // R1 is unchanged with DOCKER_HOST set too: only R2 mode refuses it (round 2 note 1).
    expect(r1ExactContextSequence(DRIVER, { DOCKER_HOST: "unix:///var/run/docker.sock" })).toBe(
      true,
    );
  });

  it("an R1 host launch makes no docker call", () => {
    const f = fixture({
      arm: "no-gate",
      runnerImage: null,
      claudeConfigDir: null,
      stamp: stampJson({ arm: "no-gate", runnerHost: DARWIN_HOST, runnerImageDigest: null }),
    });
    expect(drive(f).status).toBe(0);
    expect(dockerContextOps(f)).toEqual([]);
  });

  it("R1 mode with MYCO_R2_DOCKER_CONTEXT set is refused (R2_DOCKER_CONTEXT_WITHOUT_R2_MODE) before the lock", () => {
    expect(r1RefusesStrayR2Context()).toBe(true);
  });
});

describe("#1368: runner references", SLOW, () => {
  it("repo@sha256 resolves against RepoDigests (registry host:port allowed), in R2 mode", () => {
    expect(RUNNER_REPO).toMatch(/^127\.0\.0\.1:55097\//);
    expect(r2LaunchesInItsContext()).toBe(true);
  });

  it("repo:tag@sha256 is refused with RUNNER_IMAGE_TAG_AND_DIGEST before the lock, in R1 and R2 mode", () => {
    expect(refusesTagAndDigest()).toBe(true);
  });

  it("a digest docker does not list is still refused (R2_RUNNER_IMAGE_MISSING in R2; RUNNER_IMAGE_NOT_RESOLVED in R1)", () => {
    expect(r2RefusedWith(R2_AFTER_LOCK[4]?.[1] as R2RefusalCase)).toBe(true);
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      runnerImage: `${RUNNER_REPO}@${OTHER_RUNNER_DIGEST}`,
      repoDigests: `["${RUNNER_IMAGE}"]\n`,
    });
    writeFileSync(join(f.stub, "image-inspect-fail"), "");
    const r = drive(f);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("REFUSED: RUNNER_IMAGE_NOT_RESOLVED\n");
    expect(dockerRunCalls(f)).toHaveLength(0);
  });
});

describe("#1368: named mutants", SLOW, () => {
  const source = readFileSync(DRIVER, "utf8");
  function mutant(name: string, from: string, to: string): string {
    expect(source.includes(from), `${name}: mutation target not found`).toBe(true);
    const path = join(scratchDir("myco-1368-mutant-"), `${name}.sh`);
    writeFileSync(path, source.replace(from, to));
    return path;
  }
  const refusal = (table: [string, R2RefusalCase][], code: string) =>
    table.find(([, c]) => c.code === code)?.[1] as R2RefusalCase;

  it("mutant: R2 mode left on the R1 context fails the repro", () => {
    const m = mutant(
      "r2-on-r1-context",
      "export DOCKER_CONTEXT=$r2_docker_context",
      "export DOCKER_CONTEXT=colima-myco-r1",
    );
    expect(r2LaunchesInItsContext(m)).toBe(false);
  });

  it("mutant: the sweep's container inspect not in the context fails the repro", () => {
    const m = mutant(
      "inspect-off-context",
      "out=$(docker_bounded container inspect",
      "out=$(DOCKER_CONTEXT=colima-myco-r1 docker_bounded container inspect",
    );
    // The control passes with the same short grace; the mutant's sweep then fails within it.
    const grace = { MYCO_R1_DRIVE_KILL_GRACE_S: "1" };
    expect(r2LaunchesInItsContext(DRIVER, R2_HOST, grace)).toBe(true);
    expect(r2LaunchesInItsContext(m, R2_HOST, grace)).toBe(false);
  });

  it("mutant: the sweep's TERM kill not in the context fails the signal-sweep test", async () => {
    const m = mutant(
      "kill-off-context",
      'docker_bounded kill --signal=TERM "$runner_container"',
      'DOCKER_CONTEXT=colima-myco-r1 docker_bounded kill --signal=TERM "$runner_container"',
    );
    expect(await r2SignalSweepInContext(m)).toBe(false);
  });

  it("mutant: the fleet image check skipped fails the fleet-missing refusal", () => {
    const m = mutant("no-fleet-check", 'r2_image_present "$image" R2_FLEET_IMAGE_MISSING', ":");
    expect(r2RefusedWith(refusal(R2_AFTER_LOCK, "R2_FLEET_IMAGE_MISSING"), m)).toBe(false);
  });

  it("mutant: the runner image check skipped fails the runner-missing refusal", () => {
    const m = mutant(
      "no-runner-check",
      'r2_image_present "$runner_image" R2_RUNNER_IMAGE_MISSING',
      ":",
    );
    expect(r2RefusedWith(refusal(R2_AFTER_LOCK, "R2_RUNNER_IMAGE_MISSING"), m)).toBe(false);
  });

  it("mutant: a missing image refused under the generic RUNNER_IMAGE_NOT_RESOLVED fails the fleet-missing refusal", () => {
    const m = mutant(
      "generic-code",
      '*"No such image"*) refuse "$2" 2 ;;',
      '*"No such image"*) refuse RUNNER_IMAGE_NOT_RESOLVED 2 ;;',
    );
    expect(r2RefusedWith(refusal(R2_AFTER_LOCK, "R2_FLEET_IMAGE_MISSING"), m)).toBe(false);
  });

  it("mutant: the tag stripped silently fails the tag+digest refusal", () => {
    const m = mutant(
      "strip-tag",
      "*:*) refuse RUNNER_IMAGE_TAG_AND_DIGEST 2 ;;",
      "*:*) runner_image=${runner_repo%:*}@${runner_image##*@} ;;",
    );
    expect(refusesTagAndDigest(m)).toBe(false);
  });

  it("mutant: the R1 context changed fails the R1 exact-sequence test", () => {
    const m = mutant(
      "r1-context-changed",
      "  export DOCKER_CONTEXT=colima-myco-r1\n",
      "  export DOCKER_CONTEXT=colima\n",
    );
    expect(r1ExactContextSequence(m)).toBe(false);
  });

  it("mutant: R1 mode taking the R2 context variable fails the stray-context refusal", () => {
    const m = mutant(
      "r1-takes-r2-context",
      "  refuse R2_DOCKER_CONTEXT_WITHOUT_R2_MODE 2\n",
      "  :\n",
    );
    expect(r1RefusesStrayR2Context(m)).toBe(false);
  });

  it("mutant: the context requirement dropped fails the no-context refusal", () => {
    const m = mutant(
      "context-optional",
      '[ -n "$r2_docker_context" ] || refuse R2_DOCKER_CONTEXT_REQUIRED 2',
      ":",
    );
    expect(r2RefusedWith(refusal(R2_BEFORE_LOCK, "R2_DOCKER_CONTEXT_REQUIRED"), m)).toBe(false);
  });

  it("mutant: DOCKER_HOST allowed fails the DOCKER_HOST refusal", () => {
    const m = mutant(
      "docker-host-allowed",
      '[ -z "${DOCKER_HOST:-}" ] || refuse R2_DOCKER_HOST_SET 2',
      ":",
    );
    expect(r2RefusedWith(refusal(R2_BEFORE_LOCK, "R2_DOCKER_HOST_SET"), m)).toBe(false);
  });

  it("mutant: an empty endpoint accepted fails the no-endpoint refusal", () => {
    const m = mutant(
      "endpoint-unchecked",
      "[[ $docker_endpoint =~ $endpoint_re ]] || refuse R2_DOCKER_CONTEXT_NOT_FOUND 2",
      ":",
    );
    expect(r2RefusedWith(R2_AFTER_LOCK[1]?.[1] as R2RefusalCase, m)).toBe(false);
  });

  it("mutant: the context not recorded fails the run-record test", () => {
    const m = mutant(
      "context-unrecorded",
      'note "DOCKER_CONTEXT context $DOCKER_CONTEXT endpoint $docker_endpoint"',
      ":",
    );
    expect(r2RecordsContext(m)).toBe(false);
    const j = mutant("json-unrecorded", '> "$logs_dir/docker-context.json"', "> /dev/null");
    expect(r2RecordsContext(j)).toBe(false);
  });

  it("mutant V05: the sweep's rm -f of a stopped container not in the context fails the stopped-container test", () => {
    const m = mutant(
      "rm-stopped-off-context",
      'if docker_bounded rm -f "$runner_container" >/dev/null 2>&1; then',
      'if DOCKER_CONTEXT=colima-myco-r1 docker_bounded rm -f "$runner_container" >/dev/null 2>&1; then',
    );
    expect(r2StoppedContainerRemovedInContext(m)).toBe(false);
  });

  it("mutant V09: the endpoint regex loosened fails the unsafe-endpoint refusals", () => {
    const m = mutant(
      "endpoint-loosened",
      "endpoint_re='^[A-Za-z][A-Za-z0-9+.-]*://[^[:space:][:cntrl:]\"\\]+$'",
      "endpoint_re='^[A-Za-z][A-Za-z0-9+.-]*://.+$'",
    );
    for (const [label, endpoint] of UNSAFE_ENDPOINTS)
      expect(r2RefusesUnsafeEndpoint(endpoint, m), label).toBe(false);
  });

  it("mutant V10: DOCKER_HOST refused in R1 mode too fails the R1 exact-sequence test with DOCKER_HOST set", () => {
    const m = mutant(
      "docker-host-refused-in-r1",
      'elif [ -n "$r2_docker_context" ]; then\n',
      'elif [ -n "${DOCKER_HOST:-}" ]; then\n  refuse R2_DOCKER_HOST_SET 2\nelif [ -n "$r2_docker_context" ]; then\n',
    );
    expect(r1ExactContextSequence(m)).toBe(true);
    expect(r1ExactContextSequence(m, { DOCKER_HOST: "unix:///var/run/docker.sock" })).toBe(false);
  });
});

describe("#1193: named mutants", SLOW, () => {
  const driverSource = readFileSync(DRIVER, "utf8");
  const wrapperSource = readFileSync(WRAPPER, "utf8");
  const procsSource = readFileSync(PROCS, "utf8");

  function mutateText(source: string, name: string, from: string, to: string): string {
    expect(source.includes(from), `${name}: mutation target not found`).toBe(true);
    return source.replace(from, to);
  }

  function driverMutant(name: string, from: string, to: string): string {
    const dir = scratchDir("myco-r1-linux-mutant-");
    const path = join(dir, `${name}.sh`);
    writeFileSync(path, mutateText(driverSource, name, from, to));
    return path;
  }

  it("mutant: arm (c) launched on the host (bypassing r1-runner-docker.sh) fails the arm (c) docker run argv test", () => {
    expect(armCLaunchesExactDockerRun(DRIVER)).toBe(true);
    const m = driverMutant(
      "arm-c-launched-on-host",
      'if [ -n "$runner_image" ]; then\n  runner_container="myco-r1-runner-$run_id"',
      'if [ -n "$runner_image" ] && [ "$arm" != "$SELF_CHECK_ARM" ]; then\n  runner_container="myco-r1-runner-$run_id"',
    );
    const f = fixture({ arm: "self-check" });
    const r = drive(f, m);
    expect(dockerRunCalls(f)).toHaveLength(0);
    expect(hostCalls(f)).toHaveLength(1);
    expect(r.status).toBe(0);
    expect(armCLaunchesExactDockerRun(m)).toBe(false);
  });

  it("mutant: dropping RUNNER_IMAGE_REQUIRED lets arm (c) without MYCO_R1_RUNNER_IMAGE launch on the host", () => {
    const m = driverMutant(
      "arm-c-no-runner-image-refusal",
      'if [ "$arm" = "$SELF_CHECK_ARM" ] && [ -z "$runner_image" ]; then\n  refuse RUNNER_IMAGE_REQUIRED 2\nfi',
      "# mutant: refusal dropped",
    );
    const f = fixture({ arm: "self-check", runnerImage: null, claudeConfigDir: null });
    const r = drive(f, m);
    expect(r.status).not.toBe(2);
    expect(r.stderr).not.toContain("REFUSED: RUNNER_IMAGE_REQUIRED");
    expect(hostCalls(f)).toHaveLength(1);
  });

  it("mutant (N1): host-only sweep (skipping container stop/check) fails the ignore-SIGTERM signal test", async () => {
    const m = driverMutant(
      "host-only-sweep-no-container",
      "  local reap_start term_end post_end hard_end last_kill cstate cg_rc kill_rc docker_hung\n",
      "  local reap_start term_end post_end hard_end last_kill cstate cg_rc kill_rc docker_hung\n  runner_container=\n",
    );
    const r = await runWithContainer(
      "ignore",
      "SIGTERM",
      { MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
      { driver: m },
    );
    expect(r.survivors.length > 0 || r.violations > 0).toBe(true);
  });

  it("mutant: lock freed before the container stops (container_gone returns 0) fails the wall-cap test", async () => {
    const m = driverMutant(
      "lock-freed-before-container-stops",
      'container_gone() {\n  cstate=absent\n  if [ -z "$runner_container" ]; then return 0; fi',
      "container_gone() {\n  cstate=absent\n  return 0",
    );
    const r = await runWithContainer(
      "ignore",
      null,
      { MYCO_R1_DRIVE_WALL_CAP_S: "2", MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
      { driver: m },
    );
    expect(r.survivors.length > 0 || r.violations > 0).toBe(true);
  });

  it("mutant: adding --privileged to r1-runner-docker.sh fails the exact docker run argv test", () => {
    const mutatedWrapper = mutateText(
      wrapperSource,
      "privileged-added",
      "argv=(docker run --rm --init)\n",
      "argv=(docker run --rm --init --privileged)\n",
    );
    expect(armCLaunchesExactDockerRun(DRIVER, mutatedWrapper)).toBe(false);
  });

  it("mutant: skipping the arm (c) runnerHost check in r1-stamp-check.ts fails the non-Linux refusal test", () => {
    const check = readFileSync(STAMP_CHECK, "utf8")
      .replace(
        '"../src/benchmark/upstream/r1-grade.ts"',
        JSON.stringify(join(ROOT, "src/benchmark/upstream/r1-grade.ts")),
      )
      .replace(
        '"../src/benchmark/upstream/prereg.ts"',
        JSON.stringify(join(ROOT, "src/benchmark/upstream/prereg.ts")),
      );
    const mutatedCheck = mutateText(
      check,
      "arm-c-runner-host-unchecked",
      'if (arm === "self-check") {',
      "if (false) {",
    );
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      stamp: stampJson({ arm: "self-check", runnerHost: DARWIN_HOST }),
      stampCheck: mutatedCheck,
    });
    const r = drive(f);
    expect(r.status).not.toBe(31);
    expect(r.stderr).not.toContain("REFUSED: RUNNER_HOST_NOT_LINUX");
  });

  it("mutant (B1): no time limit on docker inspect fails the hanging-inspect watchdog test (SIGKILL frees lock while container lives)", async () => {
    const mutatedDriver = mutateText(
      driverSource,
      "no-timeout-on-inspect",
      '  python3 -I "$procs" docker "$DOCKER_TIMEOUT_S" "$@"\n',
      '  docker "$@"\n',
    );
    const r = await runWatchdogWithDockerFault({
      driverText: mutatedDriver,
      watchdogKillGraceS: 36,
      fault: (stub) => {
        writeFileSync(join(stub, "hang-inspect"), "");
        writeFileSync(join(stub, "fail-kill"), "");
      },
      clearFault: (stub) => {
        rmSync(join(stub, "hang-inspect"), { force: true });
        rmSync(join(stub, "fail-kill"), { force: true });
      },
    });
    expect(r.log).not.toContain("WATCHDOG END driver_exit=125");
    expect(r.containerAliveAfter).toBe(true);
    expect(r.lockAfter).toBe(true);
    await r.finishCleanup();
  });

  it("mutant (B1): treating docker inspect timeout as absent fails the hanging-inspect test (driver frees lock while container lives)", async () => {
    const m = driverMutant(
      "timeout-treated-as-absent",
      '  elif [ "$status" -eq 124 ]; then\n    echo timeout\n',
      '  elif [ "$status" -eq 124 ]; then\n    echo absent\n',
    );
    const r = await runWithContainer(
      "ignore",
      "kill-docker-run",
      { MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
      {
        driver: m,
        beforeAction: (f) => {
          writeFileSync(join(f.stub, "hang-inspect"), "");
          writeFileSync(join(f.stub, "fail-kill"), "");
        },
      },
    );
    expect(r.code).not.toBe(125);
    expect(r.freeAfter).toBe(true);
    expect(r.survivors.length > 0 || r.violations > 0).toBe(true);
  });

  it("mutant (N2): treating any docker inspect error as absent fails the inspect-error test (both driver and keeper)", async () => {
    // 1. Driver mutant: any non-zero inspect exit returns absent.
    const mDriver = driverMutant(
      "driver-inspect-error-absent",
      '      *"No such object"* | *"No such container"*) echo absent ;;\n      *) echo unknown ;;',
      "      *) echo absent ;;",
    );
    const rd = await runWithContainer(
      "ignore",
      "kill-docker-run",
      { MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
      {
        driver: mDriver,
        beforeAction: (f) => {
          writeFileSync(join(f.stub, "error-inspect"), "Cannot connect to the Docker daemon");
          writeFileSync(join(f.stub, "fail-kill"), "");
        },
      },
    );
    expect(rd.code).not.toBe(125);
    expect(rd.freeAfter).toBe(true);
    expect(rd.survivors.length > 0 || rd.violations > 0).toBe(true);

    // 2. Keeper mutant: any non-zero inspect exit returns True in container_absent.
    const mProcs = mutateText(
      procsSource,
      "keeper-inspect-error-absent",
      '    combined = out + err\n    return "No such object" in combined or "No such container" in combined',
      "    return True",
    );
    const rk = await runWithContainer(
      "ignore",
      "kill-docker-run",
      { MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
      {
        procs: mProcs,
        keepAliveAfterExit: true,
        beforeAction: (f) => {
          writeFileSync(join(f.stub, "error-inspect"), "Cannot connect to the Docker daemon");
          writeFileSync(join(f.stub, "fail-kill"), "");
        },
      },
    );
    expect(rk.code).toBe(125);
    // Keeper exits immediately on the daemon error, freeing the lock while the container lives.
    await waitForLockFree(rk.f.lock, 5_000);
    expect(alive(rk.cpid)).toBe(true);
    process.kill(rk.cpid, "SIGKILL");
  });

  it("mutant (B2): timeout helper not ignoring group signals orphans the hung docker client on mid-sweep SIGTERM", async () => {
    const mProcs = mutateText(
      procsSource,
      "docker-helper-no-signal-ignore",
      "    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGQUIT, signal.SIGTERM):\n        signal.signal(sig, signal.SIG_IGN)\n",
      "",
    );
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      startDaemon: true,
      procs: mProcs,
      env: { STUB_CONTAINER_MODE: "ignore", MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
    });
    await waitFor(join(f.stub, "daemon-ready"), 15_000, 15);
    const child = spawn("bash", [DRIVER, ...f.args], {
      env: f.env,
      stdio: "ignore",
      detached: true,
    });
    spawned.push(child);
    const exit = exited(child);
    await waitFor(join(f.stub, "container-started"), 30_000, 25);
    const cpid = Number(
      readFileSync(join(f.stub, `container-${CONTAINER_NAME}.pid`), "utf8").trim(),
    );
    const drpid = Number(readFileSync(join(f.stub, "docker-run.pid"), "utf8").trim());
    writeFileSync(join(f.stub, "hang-inspect"), "");
    writeFileSync(join(f.stub, "fail-kill"), "");
    process.kill(drpid, "SIGKILL");
    await waitFor(join(f.stub, "inspect-hung"), 15_000, 20);
    const midSweepPids = hungDockerPids(f);
    expect(midSweepPids.length).toBeGreaterThanOrEqual(2);
    process.kill(-(child.pid as number), "SIGTERM");
    await exit;
    // Without signal ignoring, the helper died on SIGTERM and orphaned the hung docker client.
    expect(midSweepPids.filter(alive).length).toBeGreaterThan(0);
    rmSync(join(f.stub, "hang-inspect"), { force: true });
    rmSync(join(f.stub, "fail-kill"), { force: true });
    process.kill(cpid, "SIGKILL");
    rmSync(join(f.stub, `container-${CONTAINER_NAME}.pid`), { force: true });
    await waitForLockFree(f.lock, 15_000);
  });

  it("mutant (N10): run_docker killing only the docker pid (not its group) leaves the docker child alive", () => {
    const mProcs = mutateText(
      procsSource,
      "run-docker-kills-pid-only",
      "            os.killpg(proc.pid, signal.SIGKILL)\n",
      "            proc.kill()\n",
    );
    const f = fixture({ arm: "self-check", hostPlaceholders: true, procs: mProcs });
    writeFileSync(join(f.stub, "hang-inspect"), "");
    const r = spawnSync(
      "python3",
      [
        "-I",
        join(f.myco, "scripts/r1-trial-procs.py"),
        "docker",
        "1",
        "container",
        "inspect",
        "-f",
        "{{.State.Running}}",
        CONTAINER_NAME,
      ],
      { encoding: "utf8", timeout: 15_000, env: f.env },
    );
    expect(r.status).toBe(124);
    const pids = hungDockerPids(f);
    expect(pids.length).toBeGreaterThanOrEqual(2);
    expect(pids.filter(alive).length).toBeGreaterThan(0);
  });
});

/**
 * #1399 (G4 attempt 3): the stamp check holds a trial to the pre-registration of the driver's
 * mode. R2 mode reads R2_CURRENT_PREREG (the unfrozen R2 draft), R1 mode reads R1_CURRENT_PREREG
 * as before. The fixture checkout's copies: v7 with its runner digest filled
 * (`registeredRunnerDigest`), and the R2 draft either filled the same way
 * (`r2RegisteredRunnerDigest`, as a frozen R2 would pin it), its committed bytes (`"draft"`), or
 * the committed draft with no runner digest field (`"absent"`).
 */
const R1_PREREG_BYTES = readFileSync(join(ROOT, R1_CURRENT_PREREG));
const R2_PREREG_BYTES = readFileSync(join(ROOT, R2_CURRENT_PREREG));
/**
 * The runner digest the committed R2 draft registers (ruling outer-20261217T0545Z-r2-runner-digest,
 * after G4 attempt 3 and #1403): the image ID of `myco-r2-runner:f1b7a51a`, built from main
 * f1b7a51a with `git archive | docker build` on the R2 host, whose RepoDigests list it for the
 * `myco-r2-runner` repository (what the driver resolves and the launcher seals).
 */
const R2_REGISTERED_RUNNER_DIGEST =
  "sha256:f9c9468333bf12faff404a3a242e1b7067160962cf55289d67a7985f5c1357b6";
const fleetDigestOf = (bytes: Buffer) =>
  (JSON.parse(bytes.toString("utf8")) as { harness: { provider: { imageDigest: string } } }).harness
    .provider.imageDigest;
/** R1's registered fleet digest (v7) and R2's (the draft, the #1316 pin). */
const R1_FLEET_DIGEST = fleetDigestOf(R1_PREREG_BYTES);
const R2_FLEET_DIGEST = fleetDigestOf(R2_PREREG_BYTES);
const sha256Hex = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const ledgerNaming = (digest: string) =>
  `${JSON.stringify({ schema: "myco.fleet.desktop/1", imageDigest: digest })}\n`;

interface PreregTrial {
  mode: "r1" | "r2";
  /** The one desktop ledger line's imageDigest; omitted: no ledger. */
  ledgerDigest?: string;
  registeredRunnerDigest?: string | null;
  r2RegisteredRunnerDigest?: string;
  /** MYCO_R1_RUNNER_IMAGE for the driver (default RUNNER_IMAGE). */
  runnerImage?: string;
  stampCheck?: string;
  driver?: string;
  /** The stub stamp; null: none written (default: a valid stamp for the arm). */
  stamp?: string | null;
}
interface PreregResult {
  status: number | null;
  stderr: string;
  progress: string;
  record: string | null;
  /** The stamp check's argv after its own path, as the driver called it. */
  stampArgv: string[];
  /** progress.log's STAMP_PREREG line, without its timestamp. */
  preregLine: string | null;
  f: Fixture;
}
function preregTrial(t: PreregTrial): PreregResult {
  const opts: FixtureOptions = {
    stampCheck: t.stampCheck,
    stamp: t.stamp,
    r2RegisteredRunnerDigest: t.r2RegisteredRunnerDigest,
    ...(t.runnerImage === undefined ? {} : { runnerImage: t.runnerImage }),
    ...(t.registeredRunnerDigest === undefined
      ? {}
      : { registeredRunnerDigest: t.registeredRunnerDigest }),
  };
  // R1: the Linux runner of R1 mode (runner image and MYCO_R1_CLAUDE_CONFIG_DIR, no R2 vars).
  const f = t.mode === "r2" ? r2Fixture(opts) : fixture(opts);
  const env = t.mode === "r2" ? r2Box(f).env : {};
  if (t.ledgerDigest !== undefined)
    writeFileSync(join(f.stub, "ledger.jsonl"), ledgerNaming(t.ledgerDigest));
  const r = drive(f, t.driver ?? DRIVER, env);
  const logPath = join(f.results, "drive-logs", RUN_ID, "progress.log");
  const progress = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const argvPath = join(f.stub, "stamp-check-argv");
  const stampArgv = existsSync(argvPath)
    ? readFileSync(argvPath, "utf8").split("\n").slice(0, -1)
    : [];
  const preregLine =
    progress
      .split("\n")
      .map((l) => l.replace(/^\S+ /, ""))
      .find((l) => l.startsWith("STAMP_PREREG")) ?? null;
  return {
    status: r.status,
    stderr: r.stderr,
    progress,
    record: record(f),
    stampArgv,
    preregLine,
    f,
  };
}
/** The exact STAMP_PREREG line for the fixture checkout's copy of `file` (status, digests shown). */
function preregLineFor(f: Fixture, mode: "r1" | "r2", file: string): string {
  const bytes = readFileSync(join(f.myco, file));
  const p = JSON.parse(bytes.toString("utf8")) as {
    status: string;
    harness: { provider: { imageDigest: string }; runner?: { runnerImageDigest?: string } };
  };
  const runner =
    p.harness.runner && Object.hasOwn(p.harness.runner, "runnerImageDigest")
      ? p.harness.runner.runnerImageDigest
      : "absent";
  return `STAMP_PREREG mode ${mode} file ${file} sha256 ${sha256Hex(bytes)} status ${p.status} fleet ${p.harness.provider.imageDigest} runner ${runner}`;
}
const runDirOf = (f: Fixture) => join(f.results, RUN_ID);

// Each predicate is one required behaviour; the mutant block below runs them on mutants.
/** R2: a ledger naming the R2 draft's imageDigest passes, the stamp check told `r2`. */
function r2PassesOnR2Digest(over: Partial<PreregTrial> = {}): boolean {
  const t = preregTrial({ mode: "r2", ledgerDigest: R2_FLEET_DIGEST, ...over });
  return (
    t.status === 0 &&
    (t.record ?? "").includes(`run ${RUN_ID}, task ${TASK}, arm self-check:`) &&
    t.preregLine === preregLineFor(t.f, "r2", R2_CURRENT_PREREG) &&
    JSON.stringify(t.stampArgv) ===
      JSON.stringify([runDirOf(t.f), RUN_ID, TASK, "self-check", RUNNER_DIGEST, "r2"])
  );
}
/** R2: a ledger naming R1's digest is refused 30, with R2's file named in the drive log. */
function r2RefusesR1Digest(over: Partial<PreregTrial> = {}): boolean {
  const t = preregTrial({ mode: "r2", ledgerDigest: R1_FLEET_DIGEST, ...over });
  return (
    t.status === 30 &&
    t.stderr.includes("REFUSED: IMAGE_DIGEST_NOT_REGISTERED") &&
    t.progress.includes("REFUSED IMAGE_DIGEST_NOT_REGISTERED") &&
    t.record === null &&
    t.preregLine === preregLineFor(t.f, "r2", R2_CURRENT_PREREG)
  );
}
/**
 * R1: a ledger naming R1's digest passes; the check is called exactly as before #1399 (five
 * arguments, no mode) and names R1_CURRENT_PREREG's bytes.
 */
function r1PassesOnR1Digest(over: Partial<PreregTrial> = {}): boolean {
  const t = preregTrial({ mode: "r1", ledgerDigest: R1_FLEET_DIGEST, ...over });
  return (
    t.status === 0 &&
    (t.record ?? "").includes(`run ${RUN_ID}, task ${TASK}, arm self-check:`) &&
    t.preregLine === preregLineFor(t.f, "r1", R1_CURRENT_PREREG) &&
    JSON.stringify(t.stampArgv) ===
      JSON.stringify([runDirOf(t.f), RUN_ID, TASK, "self-check", RUNNER_DIGEST])
  );
}
/** R1: a ledger naming R2's digest is refused 30. */
function r1RefusesR2Digest(over: Partial<PreregTrial> = {}): boolean {
  const t = preregTrial({ mode: "r1", ledgerDigest: R2_FLEET_DIGEST, ...over });
  return (
    t.status === 30 &&
    t.stderr.includes("REFUSED: IMAGE_DIGEST_NOT_REGISTERED") &&
    t.record === null &&
    t.preregLine === preregLineFor(t.f, "r1", R1_CURRENT_PREREG)
  );
}
/**
 * R2 code 33 reads R2's runner digest, not R1's: R2 pinning the launched digest passes while v7
 * pins another, and R2 pinning another is refused 33 while v7 pins the launched one.
 */
function r2RunnerHeldToR2(over: Partial<PreregTrial> = {}): boolean {
  const pass = preregTrial({
    mode: "r2",
    ledgerDigest: R2_FLEET_DIGEST,
    registeredRunnerDigest: OTHER_RUNNER_DIGEST,
    r2RegisteredRunnerDigest: RUNNER_DIGEST,
    ...over,
  });
  const refused = preregTrial({
    mode: "r2",
    ledgerDigest: R2_FLEET_DIGEST,
    registeredRunnerDigest: RUNNER_DIGEST,
    r2RegisteredRunnerDigest: OTHER_RUNNER_DIGEST,
    ...over,
  });
  return (
    pass.status === 0 &&
    refused.status === 33 &&
    refused.stderr.includes("REFUSED: RUNNER_IMAGE_DIGEST_NOT_REGISTERED") &&
    refused.record === null &&
    refused.preregLine === preregLineFor(refused.f, "r2", R2_CURRENT_PREREG)
  );
}
/**
 * R2 against a pre-registration that pins no runner digest (the committed draft with its
 * `harness.runner` removed, as the draft was before ruling 0545Z): refused 35, never passed, with
 * that file's exact bytes and `runner absent` in the drive log.
 */
function r2DraftRunnerFailsClosed(over: Partial<PreregTrial> = {}): boolean {
  const t = preregTrial({
    mode: "r2",
    ledgerDigest: R2_FLEET_DIGEST,
    r2RegisteredRunnerDigest: "absent",
    ...over,
  });
  const bytes = existsSync(join(t.f.myco, R2_CURRENT_PREREG))
    ? readFileSync(join(t.f.myco, R2_CURRENT_PREREG))
    : Buffer.alloc(0);
  return (
    t.status === 35 &&
    t.stderr.includes("REFUSED: RUNNER_IMAGE_DIGEST_NOT_IN_PREREG") &&
    t.progress.includes("REFUSED RUNNER_IMAGE_DIGEST_NOT_IN_PREREG") &&
    t.record === null &&
    t.preregLine ===
      `STAMP_PREREG mode r2 file ${R2_CURRENT_PREREG} sha256 ${sha256Hex(bytes)} status draft fleet ${R2_FLEET_DIGEST} runner absent` &&
    readDriverRefusals(t.f.results).byCode.RUNNER_IMAGE_DIGEST_NOT_IN_PREREG === 1
  );
}
/**
 * R2 against the committed draft's exact bytes: a trial whose runner is the registered image
 * (MYCO_R1_RUNNER_IMAGE `myco-r2-runner@<registered>`, RepoDigests resolving it, the stamp sealing
 * it) passes, and the drive log names the committed bytes and the registered digest.
 */
function r2CommittedDraftPassesRegisteredRunner(over: Partial<PreregTrial> = {}): boolean {
  const t = preregTrial({
    mode: "r2",
    ledgerDigest: R2_FLEET_DIGEST,
    r2RegisteredRunnerDigest: "draft",
    runnerImage: `myco-r2-runner@${R2_REGISTERED_RUNNER_DIGEST}`,
    stamp: stampJson({ arm: "self-check", runnerImageDigest: R2_REGISTERED_RUNNER_DIGEST }),
    ...over,
  });
  return (
    t.status === 0 &&
    (t.record ?? "").includes(`run ${RUN_ID}, task ${TASK}, arm self-check:`) &&
    t.preregLine ===
      `STAMP_PREREG mode r2 file ${R2_CURRENT_PREREG} sha256 ${sha256Hex(R2_PREREG_BYTES)} status draft fleet ${R2_FLEET_DIGEST} runner ${R2_REGISTERED_RUNNER_DIGEST}`
  );
}
/** R2 against the committed draft's exact bytes: any other launched runner is refused 33. */
function r2CommittedDraftRefusesOtherRunner(over: Partial<PreregTrial> = {}): boolean {
  const t = preregTrial({
    mode: "r2",
    ledgerDigest: R2_FLEET_DIGEST,
    r2RegisteredRunnerDigest: "draft",
    ...over,
  });
  return (
    t.status === 33 &&
    t.stderr.includes("REFUSED: RUNNER_IMAGE_DIGEST_NOT_REGISTERED") &&
    t.record === null &&
    t.preregLine ===
      `STAMP_PREREG mode r2 file ${R2_CURRENT_PREREG} sha256 ${sha256Hex(R2_PREREG_BYTES)} status draft fleet ${R2_FLEET_DIGEST} runner ${R2_REGISTERED_RUNNER_DIGEST}`
  );
}
/**
 * R2 against a pre-registration with no runner digest field, a stamp whose runner digest is not
 * what the driver launched: the checks that need no registration still refuse 33, before 35.
 */
function r2DraftStampMismatchStill33(over: Partial<PreregTrial> = {}): boolean {
  const t = preregTrial({
    mode: "r2",
    ledgerDigest: R2_FLEET_DIGEST,
    r2RegisteredRunnerDigest: "absent",
    stamp: stampJson({ arm: "self-check", runnerImageDigest: OTHER_RUNNER_DIGEST }),
    ...over,
  });
  return (
    t.status === 33 &&
    t.stderr.includes("REFUSED: RUNNER_IMAGE_DIGEST_NOT_REGISTERED") &&
    t.record === null
  );
}

describe("#1399: the stamp check reads the pre-registration of the driver's mode", SLOW, () => {
  it("R2: a stub trial whose desktop ledger names the R2 draft's imageDigest passes the stamp check (refused 30 at 6f10c896)", () => {
    expect(R2_FLEET_DIGEST).not.toBe(R1_FLEET_DIGEST);
    // The G4 attempt 3 symptom, named: at 6f10c896 this trial exits 30.
    const t = preregTrial({ mode: "r2", ledgerDigest: R2_FLEET_DIGEST });
    expect(t.stderr).not.toContain("REFUSED: IMAGE_DIGEST_NOT_REGISTERED");
    expect(t.status, t.stderr).toBe(0);
    expect(r2PassesOnR2Digest()).toBe(true);
  });

  it("R2: a ledger naming R1's digest is refused 30 (IMAGE_DIGEST_NOT_REGISTERED)", () => {
    expect(r2RefusesR1Digest()).toBe(true);
  });

  it("R1 unchanged: a ledger naming R1's digest passes, the check called with the same five arguments and reading R1_CURRENT_PREREG", () => {
    expect(r1PassesOnR1Digest()).toBe(true);
  });

  it("R1 unchanged: a ledger naming R2's digest is refused 30", () => {
    expect(r1RefusesR2Digest()).toBe(true);
  });

  it("R1 byte for byte: against the real committed checkout, the check reads the committed v7's exact bytes", () => {
    // The real stamp check (symlinked, so its repository root is this repository): R1_CURRENT_PREREG
    // as committed, whose runner digest is not the fixture's, so the trial is refused 33 after the
    // check names the file and the SHA-256 of its committed bytes.
    const t = preregTrial({
      mode: "r1",
      ledgerDigest: R1_FLEET_DIGEST,
      registeredRunnerDigest: null,
    });
    const v7 = JSON.parse(R1_PREREG_BYTES.toString("utf8")) as {
      harness: { runner: { runnerImageDigest: string } };
    };
    expect(v7.harness.runner.runnerImageDigest).not.toBe(RUNNER_DIGEST);
    expect(t.status, t.stderr).toBe(33);
    expect(t.preregLine).toBe(
      `STAMP_PREREG mode r1 file docs/benchmark/upstream/r1-public-prereg-v7.json sha256 ${sha256Hex(R1_PREREG_BYTES)} status frozen fleet ${R1_FLEET_DIGEST} runner ${v7.harness.runner.runnerImageDigest}`,
    );
  });

  it("R2 runner digest (33): held to the R2 pre-registration's runner digest, never v7's", () => {
    expect(r2RunnerHeldToR2()).toBe(true);
  });

  it("R2 runner digest against a pre-registration with no runner digest field: fails closed with RUNNER_IMAGE_DIGEST_NOT_IN_PREREG (35)", () => {
    expect(r2DraftRunnerFailsClosed()).toBe(true);
  });

  it("R2 against a pre-registration with no runner digest field: a stamp naming a digest the driver did not launch is still 33, not 35", () => {
    expect(r2DraftStampMismatchStill33()).toBe(true);
  });

  it("the committed R2 draft registers exactly the runner image built from main f1b7a51a (ruling outer-20261217T0545Z-r2-runner-digest), and is still an unfrozen draft", () => {
    const draft = JSON.parse(R2_PREREG_BYTES.toString("utf8")) as {
      status: string;
      harness: { runner: Record<string, unknown> };
    };
    expect(draft.status).toBe("draft");
    // Exactly one field: the digest, nothing else rides along.
    expect(draft.harness.runner).toEqual({ runnerImageDigest: R2_REGISTERED_RUNNER_DIGEST });
    expect(R2_REGISTERED_RUNNER_DIGEST).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("R2 against the committed draft: a trial on the registered runner image passes the stamp check (refused 35 at f1b7a51a)", () => {
    expect(r2CommittedDraftPassesRegisteredRunner()).toBe(true);
  });

  it("R2 against the committed draft: a trial on any other runner image is refused 33 (RUNNER_IMAGE_DIGEST_NOT_REGISTERED)", () => {
    expect(r2CommittedDraftRefusesOtherRunner()).toBe(true);
  });

  it("a stamp refusal before the pre-registration is read (20) logs STAMP_PREREG none", () => {
    const t = preregTrial({ mode: "r2", ledgerDigest: R2_FLEET_DIGEST, stamp: null });
    expect(t.status, t.stderr).toBe(20);
    expect(t.preregLine).toBe("STAMP_PREREG none");
  });

  it("the stamp check refuses any MODE but r1 or r2 as usage (exit 2)", () => {
    for (const mode of ["r3", "", "R2", "r2 "]) {
      const r = spawnSync(
        REAL_TSX,
        [STAMP_CHECK, "/nonexistent/run", RUN_ID, TASK, "no-gate", "host", mode],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(r.status, mode).toBe(2);
      expect(r.stderr, mode).toContain("Usage: r1-stamp-check.ts");
      expect(r.stderr, mode).not.toContain("STAMP_PREREG");
    }
  });
});

describe("#1399: named mutants", SLOW, () => {
  const checkSource = readFileSync(STAMP_CHECK, "utf8");
  const driverSource = readFileSync(DRIVER, "utf8");
  function checkMutant(name: string, from: string, to: string): string {
    expect(checkSource.includes(from), `${name}: mutation target not found`).toBe(true);
    return checkSource.replace(from, to);
  }
  function driverMutant(name: string, from: string, to: string): string {
    expect(driverSource.includes(from), `${name}: mutation target not found`).toBe(true);
    const path = join(scratchDir("myco-1399-mutant-"), `${name}.sh`);
    writeFileSync(path, driverSource.replace(from, to));
    return path;
  }
  const CHOICE = 'const preregPath = mode === "r2" ? R2_CURRENT_PREREG : R1_CURRENT_PREREG;';

  it("mutant: R2 mode reading R1's file fails the R2 pass test", () => {
    const m = checkMutant("r2-reads-r1", CHOICE, "const preregPath = R1_CURRENT_PREREG;");
    expect(r2PassesOnR2Digest({ stampCheck: m })).toBe(false);
  });

  it("mutant: the mode taken from the stamp (a runner digest means R2) fails the R1 pass test", () => {
    const m = checkMutant(
      "mode-from-stamp",
      CHOICE,
      'const preregPath = (JSON.parse(readFileSync(join(runDir, RUN_STAMP_FILE), "utf8")) as { runnerImageDigest?: unknown }).runnerImageDigest ? R2_CURRENT_PREREG : R1_CURRENT_PREREG;',
    );
    expect(r1PassesOnR1Digest({ stampCheck: m })).toBe(false);
  });

  it("mutant: the mode taken from the ledger the runner writes fails the R2 refusal of R1's digest", () => {
    const m = checkMutant(
      "mode-from-ledger",
      CHOICE,
      `const preregPath = (() => { try { return readFileSync(join(runDir, DESKTOP_LEDGER_FILE), "utf8").includes(${JSON.stringify(R1_FLEET_DIGEST)}) ? R1_CURRENT_PREREG : R2_CURRENT_PREREG; } catch { return R1_CURRENT_PREREG; } })();`,
    );
    expect(r2RefusesR1Digest({ stampCheck: m })).toBe(false);
  });

  it("mutant: the R1 path changed (every mode reads R2's file) fails the R1 pass test", () => {
    const m = checkMutant("r1-reads-r2", CHOICE, "const preregPath = R2_CURRENT_PREREG;");
    expect(r1PassesOnR1Digest({ stampCheck: m })).toBe(false);
  });

  it("mutant: the R1 call changed (the driver passes r1) fails the R1 argv pin", () => {
    const m = driverMutant(
      "r1-call-changed",
      'if [ -n "$r2" ]; then stamp_args+=(r2); fi',
      'if [ -n "$r2" ]; then stamp_args+=(r2); else stamp_args+=(r1); fi',
    );
    expect(r1PassesOnR1Digest({ driver: m })).toBe(false);
  });

  it("mutant: the driver not passing r2 in R2 mode fails the R2 pass test", () => {
    const m = driverMutant("r2-not-passed", 'if [ -n "$r2" ]; then stamp_args+=(r2); fi', ":");
    expect(r2PassesOnR2Digest({ driver: m })).toBe(false);
  });

  it("mutant: R2 runner check reading v7's runner digest fails the R2 runner test", () => {
    const m = checkMutant(
      "r2-runner-from-v7",
      "if (runnerImageProblems(stamp, prereg.harness?.runner?.runnerImageDigest, { launched }).length > 0)",
      'if (runnerImageProblems(stamp, (JSON.parse(readFileSync(join(REPO_ROOT, R1_CURRENT_PREREG), "utf8")) as { harness: { runner: { runnerImageDigest: unknown } } }).harness.runner.runnerImageDigest, { launched }).length > 0)',
    );
    expect(r2RunnerHeldToR2({ stampCheck: m })).toBe(false);
  });

  it("mutant: no runner digest in the R2 pre-registration passing silently fails the fail-closed test", () => {
    const m = checkMutant(
      "r2-unpinned-passes",
      '  refuse("RUNNER_IMAGE_DIGEST_NOT_IN_PREREG");\n',
      "  process.stdout.write(`${(stamp.turnTimeout as { seconds: number }).seconds}\\texplicit\\t${stamp.sha256}\\n`);\n  process.exit(0);\n",
    );
    expect(r2DraftRunnerFailsClosed({ stampCheck: m })).toBe(false);
  });

  it("mutant: the fail-closed block removed (33 instead of its own code) fails the fail-closed test", () => {
    const m = checkMutant(
      "r2-unpinned-33",
      'if (mode === "r2" && !runnerPinned) {',
      "if (false) {",
    );
    expect(r2DraftRunnerFailsClosed({ stampCheck: m })).toBe(false);
  });

  it("mutant: the binding checks skipped before 35 fails the still-33 test", () => {
    const m = checkMutant(
      "r2-unpinned-no-binding",
      '  if (runnerImageProblems(stamp, launched, driverDid).length > 0)\n    refuse("RUNNER_IMAGE_DIGEST_NOT_REGISTERED");\n',
      "",
    );
    expect(r2DraftStampMismatchStill33({ stampCheck: m })).toBe(false);
  });

  it("mutant: the driver's 35 mapping dropped (STAMP_CHECK_FAILED 28) fails the fail-closed test", () => {
    const m = driverMutant(
      "no-35-mapping",
      "  35) refuse RUNNER_IMAGE_DIGEST_NOT_IN_PREREG 35 ;;\n",
      "",
    );
    expect(r2DraftRunnerFailsClosed({ driver: m })).toBe(false);
  });

  it("mutant: the STAMP_PREREG line not copied to progress.log fails the R2 pass test", () => {
    const m = driverMutant("no-prereg-note", 'note "${stamp_prereg:-STAMP_PREREG none}"', ":");
    expect(r2PassesOnR2Digest({ driver: m })).toBe(false);
  });

  it("mutant: the logged file not the one read fails the R2 refusal test", () => {
    const m = checkMutant(
      "logs-r1-file",
      '  "file",\n  preregPath,\n',
      '  "file",\n  R1_CURRENT_PREREG,\n',
    );
    expect(r2RefusesR1Digest({ stampCheck: m })).toBe(false);
  });
});
