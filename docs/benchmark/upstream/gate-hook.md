# The DONE gate hook for OSWorld's Claude runner

> Code and design only. No run has used this hook, and it has never touched a VM or a model.
> Tests use scripted fakes (MOCK).

Under the lead's 13:55Z ruling, Myco adds only the completion gate, before DONE is accepted.
Everything else is OSWorld's own: `DesktopEnv`, the controller and its server, the evaluator
and the standard Claude runner, at `0ad41bee56565efe7bb3c3a5ebc67590a1b8276f`. Since the 14:05Z
ruling the desktops are the Myco Linux fleet (the `myco-fleet` provider, the same in every arm;
[host-requirements.md](host-requirements.md)). This page covers:

- where the gate hooks in;
- what changes between arms, including the primary self-check arm the lead ruled at 15:26Z
  and 18:11Z, and its labelled ablations;
- the exact change the pinned runner needs, and what it hands the hook (18:11Z, B2);
- the design constraint on the gate's oracle.

## Where DONE happens upstream

The runner drives each task through `lib_run_single.run_single_example(agent, env, ...)`, at
the pin. That function runs a loop, then grades:

1. **Predict.** `agent.predict(instruction, obs)` returns a list of actions.
   `AnthropicAgent` (`mm_agents/anthropic/main.py`) returns
   `[{"action_type": "DONE", ...}]` when Claude ends its turn without a tool call.
2. **Step.** Each action goes to `env.step(action)`. A DONE or FAIL action ends the episode.
3. **Grade.** After the loop, `result = env.evaluate()`. The score is written to `result.txt`.

## The hook (`src/gate-hooks/osworld/myco_done_gate.py`)

`DoneGate` wraps the agent object. It is never given the environment or the evaluator. Only
the self-check arms are given a controller, and only as a `ControllerHandle` (below), whose one
call is `run_bash_script`.

| | `no-gate` (a) | `gate-before-done` (b) | `self-check` (c) |
|---|---|---|---|
| Actions handed to `env.step` | the agent's, unchanged | the agent's, unchanged, except a refused DONE | the agent's, unchanged, except the first DONE |
| Observations handed to the agent | the environment's | the environment's | the environment's |
| On DONE | accepted as upstream accepts it | `myco_gate_check` called with `taskId`, `runId` and `claim` only; DONE passes only on `verified` with `accepted: true` | first DONE: the pinned dump runs once through the handle's `run_bash_script`, and the DONE becomes the re-verify turn; any later DONE passes unchanged (the model has judged) |
| On a refused DONE | — | DONE becomes upstream's own `WAIT` (a no-op in the guest); the next turn starts with one user message giving the verdict and reason codes only | the same `WAIT`; the next turn starts with one user message: the fixed re-verify text and the dump |
| Prompt | upstream's | upstream's | upstream's |
| Step budget | `--max_steps` | `--max_steps` (a refused DONE uses its turn) | `--max_steps` (the re-verify DONE uses its turn) |
| Checks per episode | — | one per DONE | exactly one `run_bash_script` call, on the first DONE |
| One check's time allowance | — | 120 s (the gate client's timeout, one subprocess call, no retry) | 120 s per attempt (20 s script timeout + the controller's fixed 100 s HTTP margin); upstream retries a non-200 or connection error, so at most 375 s if the desktop is unreachable |

**Fail closed.** These all count as "not accepted" in arm (b):

- an unreachable gate;
- a malformed reply, or a stdio result with no `structuredContent`;
- a reply without `apiVersion: "myco.gate/v1"`;
- `accepted: true` with any verdict other than `verified`;
- `verified` with `accepted` anything but exactly `true` (`1` and `"true"` are refused).

**Fail closed in arm (c).** A controller that raises or returns nothing, a non-zero exit, or
output without the dump's final `END` record gives no dump. The first DONE still becomes the
re-verify turn, with the dump marked `DUMP_UNAVAILABLE`: a first DONE never passes unchecked.

**Arms by configuration only.** A gate object passed to any arm but (b) raises an error, and so
does arm (b) without a gate. A controller passed to arm (a) or (b) raises an error, and so do
the self-check arms without a `ControllerHandle` (a plain callable, such as the round-2
`lambda: env.controller`, is refused). The runner patch passes the same handle in every arm,
and `wrap_agent` keeps it for the self-check arms only.

**Batches.** Actions after a refused DONE in the same batch are dropped. Upstream would have
ended the episode at the DONE, so none of them would have run.

**One trial per gate.** `wrap_agent` is called once per task, with that task's `taskId` and
`runId`. The operator's gate command is bound to that trial.

`test/benchmark/osworld-gate-hook.test.ts` proves, with fakes, that:

- the actions and observations are byte-identical across arms, except arm (c)'s one re-verify
  `WAIT`, which sits exactly where arm (b)'s refusal sits;
- the request has exactly three keys;
- the agent gets codes only from the gate, and only the fixed text and the dump from the
  self-check;
- the hook fails closed;
- the budget is unchanged, and the self-check makes one call per episode;
- the self-check touches nothing but the guest home (see below).

With a pinned OSWorld checkout (the `upstream evaluators` CI job), it proves the same
through upstream's real `run_single_example`. There, `env.evaluate()`'s return value is what
upstream writes to `result.txt`, and that is what `src/benchmark/upstream/r1-grade.ts` reads.

## Patch surface (documented, not applied)

The pinned runner constructs `AnthropicAgent` inline and passes it straight to
`run_single_example`. There is no hook point, so the agent cannot be wrapped without
changing upstream code. This repository vendors and modifies no upstream code. The change
is therefore recorded as a patch,
[`src/gate-hooks/osworld/run_multienv_claude.gate.patch`](../../../src/gate-hooks/osworld/run_multienv_claude.gate.patch),
to be applied to a pinned checkout only when a run is approved. It makes five changes to
`scripts/python/run_multienv_claude.py`:

0. **Provider choice.** `--provider_name` also accepts `myco-fleet`, the Myco Linux fleet
   provider every arm uses (14:05Z ruling).
1. **Imports.** It removes `from mm_agents.anthropic import AnthropicAgent`. It imports
   `ClaudeCodeAgent` from `myco_claude_code_agent` (the $0 route) and `RUNNER_ARMS`,
   `ControllerHandle` and `wrap_agent` from `myco_done_gate` (with `src/osworld-route` and
   the hook's directory on `PYTHONPATH`), and `shlex`. Since round 4 it no longer imports
   upstream's `PythonController`.
2. **Flags.** It adds four: `--myco_arm` (required; one of the three arms or the ablation
   `self-check-rules`), `--myco_gate_cmd` (the operator's gate server command; `{taskId}` and
   `{runId}` are filled in per task), `--myco_run_prefix` (required) and `--myco_model_route`
   (required; the route file the plumbing plan writes).
3. **The model route (lead ruling (a), 2026-11-30, #954 comment 7278713346).** The $0 headless
   Claude Code route is the only model route, and OSWorld's stock `AnthropicAgent`, which uses
   the paid API, must never run. The patch deletes the runner's start-up API sample call
   (`validate_model_support`, which builds an Anthropic client and calls the API) and the
   `AnthropicAgent(...)` construction, and builds the agent with
   `MycoClaudeCodeAgent.from_route_file(args.myco_model_route)`. `wrap_agent` refuses any agent
   whose class does not name the route (`STOCK_AGENT_REFUSED`), so a stock agent cannot run
   even if a patch built one.
4. **Wrapping.** Inside the per-task loop, `lib_run_single.run_single_example(agent, ...)`
   becomes `run_single_example(myco_wrap_agent(agent, args.myco_arm, ...,
   controller=MycoControllerHandle(env.provider.get_ip_address, env.path_to_vm)), ...)`.

The paid client cannot be reached, failing closed (ruling (a)):

- the route and the hook run every arm's scenario under an import trap that refuses the
  Anthropic SDK and OSWorld's stock agent package; no import is ever attempted
  (`test/benchmark/osworld-claude-code.test.ts`);
- `wrap_agent` refuses a stock agent in every arm before its `predict` can run;
- against a fresh pinned clone, the patched runner imports neither the Anthropic SDK nor
  `mm_agents.anthropic`, names no `AnthropicAgent` or `validate_model_support`, and builds
  the route (`test/benchmark/upstream-r1-grade.test.ts`, which also shows the unpatched
  runner does all three).

**What the hook gets (lead ruling 18:11Z, B2, and exception ruling 2026-11-29 00:19Z).** The
round-2 patch passed `controller=lambda: env.controller`. That lambda closed over `env`, so a
self-check could climb to the whole `DesktopEnv` (its evaluator, task configuration and cache
directory) through `__closure__[0].cell_contents`. The patch no longer passes anything that
closes over `env`:

- `env.provider.get_ip_address` is a bound method of the provider. The provider holds its
  region, its docker and HTTP helpers, its container name and ports, and nothing of the
  environment, its task configuration, its evaluator or its cache directory.
- `env.path_to_vm` is the image reference (a string).

`ControllerHandle` keeps those two in `__slots__` (no `__dict__`, no closure) and exposes one
call, `run_bash_script(script)`. Each call asks the provider for the desktop's current address,
parses it exactly as `DesktopEnv._start_emulator` does (`rsplit(':', 4)`, port 5000 if none),
and runs the command through the probe process (below). So the dump goes to the same
`desktop_env/server` every arm's actions go to, even after the environment restarts a desktop
on new ports.

**The probe process (round 4, 00:19Z) and its OS sandbox (#817, lead decision 2026-11-29
06:29Z).** The round-3 verifier showed that any code running in the runner's process can reach
the environment without naming it: through `gc` referrers from the provider, through a frame
walk to the runner loop's `env` local and `object.__getstate__`, or through libc via `ctypes`
(V1 to V4). So round 4 moved the self-check's commands into a separate process. The round-4
verifier then showed that the probe's Python audit hook was not a boundary: a launch through
`_imp.create_builtin` and `_posixsubprocess.fork_exec` raises no audit event on CPython 3.11 to
3.13 (3.14 added a `fork_exec` event; where `_posixsubprocess` is an extension module its load
raises `import`), and rebinding the
`tuple` built-in fooled the seal's address check, so a changed probe could read gold or connect
anywhere, stopped only by the SHA-256 pin. Python audit hooks are not a sandbox. Since #817 the
boundary is the kernel's.

- **The sandbox** (`SANDBOX_COMMAND` and `SANDBOX_SETUP` in `myco_done_gate.py`, the setup's
  SHA-256 pinned as `arms[2].selfCheck.probeSandboxSha256`): util-linux `unshare --user
  --map-root-user --mount --net --pid --ipc --uts --fork --kill-child`, then a bash setup that
  mounts a fresh tmpfs as the new root; bind-mounts, read-only, only `/usr`, `/bin`, `/sbin`,
  `/lib`, `/lib32`, `/lib64`, `/libx32` (those present; top-level symlinks are recreated as
  symlinks) and the interpreter's own prefix; refuses (exit 87) if a bind would contain or lie
  inside the runner's working directory; pivots into the new root and detaches the old one; and
  remounts the root read-only. It then moves the desktop connection to descriptor 3 and execs
  the probe with `setpriv --no-new-privs --inh-caps=-all --bounding-set=-all` and `env -i`.
- **What it leaves the probe:** a filesystem with no `/tmp`, `/home`, `/proc`, `/etc` or
  `/dev` and none of the runner's directories, so gold files, the evaluator configuration, the
  upstream cache (`cache/<task>` under the runner's working directory), `result.txt` and the
  fixtures do not exist for it; an empty network namespace (loopback down), so no TCP or UDP
  address of the host is reachable, not even the desktop's, nor any Unix socket by path or
  abstract name; descriptor 3, a TCP connection to the desktop's server that the hook opened
  before the launch, as its only channel; no capabilities (no mount, no chroot escape); its own
  PID namespace (no host process to signal or trace); an empty environment. This holds for
  whatever code runs in it, a process it starts included.
- **Why this mechanism:** it is what the Linux fleet host has (util-linux, unprivileged user
  namespaces; on Ubuntu 24.04 `kernel.apparmor_restrict_unprivileged_userns=0`, as CI's `check`
  jobs set, see [host-requirements.md](host-requirements.md)), it needs no root and no
  provisioned account, and it closes the filesystem and the network together. A separate uid
  alone would still see world-readable host files and the whole host network; a host-side proxy
  alone would leave the filesystem open.
- **No fallback:** when the sandbox cannot be built (no `unshare`, user namespaces refused, a
  bind overlapping the runner's working directory, any setup step failing), the probe does not
  run. Its status is `isolation-unavailable`, the dump is unavailable (`DUMP_UNAVAILABLE`), and
  `analyzePublicR1` refuses the self-check arm unless every arm-(c) row records that its probe
  ran sandboxed (`selfCheckProbe`). The setup prints a readiness line just before it execs the
  probe; without it the hook treats the run as not isolated.
- **What crosses in:** stdin carries one JSON object, `{host, port, script}`: the controller
  address (for the Host header) and the fixed command. The probe's argv is `-c` and its source
  only; it gets no path argument, object or handle.
- **Defence in depth, not the boundary:** the probe's first statement after its constants and
  guard functions is `sys.addaudithook(_guard)`, which allows only what importing `json` and
  `socket` from the standard library needs and wrapping descriptor 3. After reading its request
  and wrapping descriptor 3, it installs `seal`, which denies every audited event. A denied
  event writes `AUDIT_DENIED <event>` to stderr and exits with status 86. These hooks see only
  what CPython audits; the round-4 `fork_exec` route passes them, and the namespaces stop it.
  The SHA-256 pins and the static check are defence in depth too.
- **What comes back:** stdout carries only the desktop server's reply. The hook passes the agent
  only the dump text taken from it (or that it is unavailable), through the existing re-verify
  message.
- **The request:** the probe sends what upstream's `PythonController.run_bash_script` sends at
  the pin: `POST /run_bash_script` with `Content-Type: application/json` and the body
  `{script, timeout, working_dir}`, the script timeout plus the fixed 100 s margin. One probe
  run is one attempt; `run_probe_process` retries as upstream does (3 attempts, a new
  connection and a new sandboxed probe each, 5 s pauses after every failed attempt, a read
  timeout returned at once). The clone-backed test reads the body, header and endpoint from
  upstream's controller and server source at the pin.

No controller class or object is in the hook's process any more, so there is no in-process
route that runs a command on the desktop.

Nothing else changes: not the environment, not the controller, not the loop, not the
evaluator. All arms run this same patched runner. The patched runner's SHA-256 is pinned
(`OSWORLD_HARNESS.patchedAgentRunnerSha256`,
`3f1e225c52fe8716c0dc3d3f7b4706a2045c358514b77434265966ce15f74e70`), and the R1 grader refuses a
run whose recorded runner digest is anything else. The CI job checks that the patch applies to
a fresh pinned clone and produces exactly that digest (`test/benchmark/upstream-r1-grade.test.ts`).

A second patch,
[`src/benchmark/upstream/fleet/desktop_env_providers.patch`](../../../src/benchmark/upstream/fleet/desktop_env_providers.patch),
registers the providers: it adds `myco-fleet` and `utm-reference` (parity reference only) to
`desktop_env/providers/__init__.py`, and adds the two names to `DesktopEnv`'s clean-start and
dirty-start provider sets in `desktop_env/desktop_env.py`. It changes nothing else; the CI job
checks that `DesktopEnv.evaluate` is byte-identical after it. Both patched digests are pinned
(`OSWORLD_HARNESS.patchedFiles`), and so are the fleet's own files (`MYCO_FLEET.files`): the R1
grader refuses a run on any other bytes, any other provider, or an image not pinned by digest.

## Arm (c): the primary self-check (lead rulings 15:26Z and 18:11Z)

15:26Z made arm (c) a structural re-check on DONE, not a prompt suffix. 18:11Z fixed its form:
the model, not a rule, judges, from the real saved content. So (b) against (c) compares an
independent oracle with the model's own re-verification, at the same budget.

**On the first DONE.** The hook runs one fixed command, `SELF_CHECK_DUMP` in
`myco_done_gate.py`, through `ControllerHandle.run_bash_script` and the sandboxed probe process
(its SHA-256 pinned as `arms[2].selfCheck.probeProcessSha256`, the sandbox's as
`probeSandboxSha256`). The command's SHA-256 is pinned in the
pre-registration (`arms[2].selfCheck.dumpSha256`). OSWorld's server runs it in the fleet desktop
as the guest user. Its only input is `elapsed`, the whole seconds since the episode started,
measured by the hook from the agent's reset (no guest clock is trusted). It runs `python3 -I`
on a fixed program (standard library only) that walks the guest home and prints:

- each document file (xlsx, xls, csv, ods, docx, doc, odt, rtf, txt, pptx, ppt, odp, pdf)
  modified during the episode, at most 4 levels deep, never in a hidden directory, never a
  hidden file, a link or another mount, at most 20 files;
- for each, its path under `~`, size and save time, then its content: spreadsheet cells by
  reference with their formulas, document paragraphs, slide text, the leading text of csv, txt
  and rtf; binary formats are named, not dumped;
- at most 2,000 characters per file and 6,000 in all;
- or `NOT SAVED: no document file under the home directory was saved during this episode.`

**The re-verify turn.** The first DONE becomes `WAIT`, and the next turn starts with one user
message: "Self-check: before your DONE is accepted, re-verify your work against the task using
this dump of the saved state. It lists the document files under your home directory that were
saved during this episode, with their cell values or text, or says that none were saved. Check
every requirement of the task against it and against the screen. If anything is wrong or
missing, fix it. When you are satisfied the task is complete, finish again. This re-check
happens once per task." Then the dump, between `<dump>` markers.

**The model judges.** Its next DONE goes through unchanged. The hook decides nothing from the
dump's content.

**Nothing saved is never a refusal.** On 107 of the 117 tasks OSWorld's own postconfig saves
the open document after the episode. ef9d12bd (restore Impress's slide panel, graded from the
accessibility tree) and the tasks graded from `~/.config/libreoffice` have no document at all.
On such a task the dump says "NOT SAVED" and a correct DONE passes after the one re-verify turn
(tested in the local loop and in upstream's real loop, where Myco's R1 grader reads the pass).

**Budget parity.**
- Steps: the re-verify turn is the first DONE's own turn, which becomes `WAIT` and uses that
  step, as a refused DONE does in arm (b). The self-check takes it once per episode; the gate
  takes one on each refusal. Everything comes out of the same `--max_steps`.
- Model tokens: the dump makes no model call. The message and the dump (at most 6,000
  characters) enter the next turn's input, as the gate's feedback does, under the same
  `--max_tokens` and `--max_trajectory_length`.
- Calls: exactly one `run_bash_script` call per episode (one probe-process run), on the first
  DONE; none on later DONEs or other turns (tested).
- Time: the call runs inside the DONE's turn and counts against the shared wall-clock cap. One
  attempt is allowed 120 s: a 20 s script timeout plus the controller's fixed 100 s HTTP margin,
  the gate client's timeout. Upstream's `run_bash_script` retries a non-200 reply or a
  connection error (`retry_times` 3, `retry_interval` 5 s, a pause after every failed attempt),
  and the hook retries the same way, so an unreachable desktop can hold the call for at most
  3 × (120 + 5) = 375 s before it fails closed to `DUMP_UNAVAILABLE`. A read timeout returns at
  once, without a retry. Each sandboxed probe run is allowed 125 s, and the whole call stops at
  380 s (that worst case plus 5 s to start the sandbox and the interpreter). The extra time can
  fall only on arm (c), and only when the desktop is unreachable. The clone-backed test reads
  these numbers from upstream's source at the pin, and the hook's and the probe's own constants
  are tested equal to them.

**May read:** the guest home directory as above (names, sizes, modification times, the content
of documents modified during the episode); the hook's own clock.

**May never read:**
- the gate or any oracle;
- OSWorld's task configuration (the example JSON: its evaluator, expected values, setup or
  postconfig);
- gold files or the DesktopEnv cache;
- fixtures or any other ground truth;
- the evaluator's code (`desktop_env` evaluators, metrics, getters, `DesktopEnv.evaluate`) or
  its output (`result.txt`, scores);
- the environment object or anything reached through it, the provider beyond its address
  getter, the setup controller, or any controller method other than `run_bash_script`.

**Enforcement:**
- By the operating system (#817): the commands run only in the sandboxed probe process
  described above, which holds nothing of the environment and has no route to ground truth or
  another address. `test/benchmark/osworld-gate-hook.test.ts`, against the real
  `run_probe_process`:
  - records what crosses into the sandbox at its launch: the sandbox command and the pinned
    setup and program, a PATH-only setup environment, a fresh empty working directory that is
    not the runner's and is removed afterwards, `close_fds` with exactly one passed descriptor,
    a TCP connection to the desktop's server, stdin `{host, port, script}` only, no ground-truth
    or work-directory path anywhere in the launch;
  - looks from inside (a program inserted before the probe's first statement, so no audit hook
    runs), from the runner's directory and from a runner directory that holds the ground truth:
    gold, the score file, the task configuration and the relative cache path are ENOENT; there
    is no `/tmp`, `/proc` or `/etc`; the root and binds are read-only; `chroot` is refused; the
    hook's process is not in its PID namespace; TCP to the other listener and to the desktop's
    own address is ENETUNREACH; the Unix socket by path is ENOENT and the abstract one
    ECONNREFUSED; it holds descriptors 0 to 3 only, 3 being the desktop connection;
  - runs both #741 round-4 routes (a launch through `_imp.create_builtin` and
    `_posixsubprocess.fork_exec` that reads gold, the score file and the task configuration; a
    connect to the TCP, Unix-path and abstract listeners after rebinding `tuple`), after the seal
    and before it, with the SHA-256 pin bypassed and with the probe's audit hooks kept and
    removed: each fails on the namespaces, with the kernel's error as evidence, while the same
    programs without the sandbox read all three files and reach all three listeners;
  - shows there is no fallback: no `unshare`, user namespaces refused, the runner's directory
    `/`, inside `/usr` or holding the interpreter all give `isolation-unavailable`, the desktop
    never sees the command, and through the hook the re-verify turn still happens with the dump
    unavailable;
  - checks every real self-check run's sandboxed probe ran clean.
  `scripts/upstream-mutation-proof.sh` carries mutants that weaken the sandbox (no network
  namespace, no pivot, the runner's directory bound, capabilities kept, binds writable, the
  overlap refusal dropped, an unsandboxed fallback, the readiness check dropped); each is
  killed.
- Defence in depth (round 4, 00:19Z): the probe's audit hooks. The test plants 17 reads and
  escapes right after the seal (opens of the gold file, the relative cache path and the score
  file, a listing, `import gc`, `import ctypes`, `import subprocess`, a traceback frame,
  `sys._getframe`, `__code__`, `os.system`, `posix_spawn`, a new audit hook, another address by
  name and by a direct connect, `compile`, `exec`): each is denied by name, opens no
  ground-truth file and never reaches the desktop, while the unplanted program gets its reply.
  `scripts/upstream-mutation-proof.sh` carries the verifier's V1 to V4, inserted into the probe
  after the seal: each is killed, with the denied event printed as evidence.
- Statically, `test/benchmark/independence.test.ts` checks the hook's imports (`json`, `os`,
  `re`, `shlex`, `socket`, `subprocess`, `sys`, `tempfile`, `time` only; of `os` only
  `os.rmdir(cwd)` and `os.getcwd()`, of `sys` only `sys.executable`, of `socket` only the one
  `socket.create_connection((host, port), timeout=CHECK_TIMEOUT_S)`); the sandbox's shape (the
  launcher's namespaces; the setup's tmpfs root, binds, overlap refusal, read-only remounts,
  pivot, detach and capability drop; the hook never starting the probe interpreter itself);
  that its host code names no environment, evaluator, task
  configuration, gold, fixture, oracle or score file, no host file or network access, and no
  introspection route (`__closure__`, `cell_contents`, `__globals__`, `__self__`, `__dict__`,
  `gc`, `inspect`, `ctypes`, and others); that every controller call is `run_bash_script`; the
  probe process's shape (nothing runs before its audit hook but constants and the guard
  functions, both hooks end in a denial, the seal comes before any request code, and it imports
  only `posix`, `sys`, `json` and `socket` and calls nothing else of `posix`, `sys` or
  `socket`); and that both guest scripts start from `$HOME` and name no ground
  truth, parent hop (`..`, `dirname`, `pardir`, `os.path.split`, `${HOME%`), absolute path or
  network.
- At runtime, `test/benchmark/osworld-gate-hook.test.ts` also:
  - builds the handle by evaluating the patch's own `controller=` expression against a fake
    environment that holds a task configuration, a cache directory and a score;
  - walks the handle's object graph: it reaches none of the three, and exposes only
    `run_bash_script`; the round-2 getter, walked the same way, reaches all three;
  - runs the verifier's W2c2 (read the evaluator config through the closure) and W2b2 (read the
    score through the closure) attacks: blocked on the handle, successful on the old getter;
  - runs the dump under real bash and python3 against prepared homes, through the real probe
    process and a fake desktop server on 127.0.0.1, with a Python audit hook in the hook's
    process recording any host file open, listing, launch or connect (the only events allowed
    are the hook's one connection to the desktop, the sandbox launch and its three pipes);
    attribute tripwires on the environment
    (every attribute), the provider (all but `get_ip_address`) and the environment's controller
    (every attribute); and an inotify watch on every directory that holds ground truth, on every
    ground-truth file (a watch on a file follows its inode, so a read through a hard link into
    the home is caught: N1, round 4) and on the homes' parent, which records any guest read
    there whatever the script's text or hash. Planted reads (the verifier's W3 line and the N1
    hard link, in shell and in the dump's own Python, among them) show each tripwire bites;
  - checks every command that reaches the desktop equals the pinned dump with only `elapsed`
    filled in.

**Not enforced at runtime:** the hook's own code (`DoneGate`, `ControllerHandle` and
`run_probe_process`, which builds the sandbox, in `myco_done_gate.py`) runs in the runner's
process, which holds the environment, and the handle holds the provider's address getter. A
change to that code could reach the environment, or weaken the sandbox, as a change to the
runner itself could; it is held by the static check, the pins and review, not by a process
boundary. Inside the sandbox, metadata calls (`os.stat`, `os.readlink`, `os.getcwd`) see only
the sandbox's own filesystem. There is no seccomp filter, so socket families the kernel does
not namespace (AF_VSOCK) are not blocked; they reach no host file and no host TCP, UDP or Unix
address. The sandbox is tested in CI with user namespaces allowed; it has not yet been built on
the trial host (follow-up), and until every self-check row records a sandboxed probe the
analysis refuses the arm.

**Known limits** (pre-registered, not fixed): pdf, xls, doc and ppt content is not dumped (no
guest tool is assumed for it); the dump carries no formatting (fonts, alignment, styles, number
formats, charts, slide layout), which many writer and impress tasks are graded on, and only the
first 2,000 characters of each file (6,000 in all); unsaved changes in an open document are not
in the dump (the model still sees the screen); a document saved deeper than 4 levels or in a
hidden directory is not listed. Each limit can only give the model less to check against; none
widens what the dump reads. The dump has not yet run on a real fleet desktop; that check
belongs with the measurement run (follow-up).

## Labelled ablations (lead ruling 18:11Z), never the headline baseline

Both are in the pre-registration's `ablations`, each with `headline: false` and its cost. Rows
from them never enter the pre-registered analysis (`analyzePublicR1` refuses any arm but the
three).

- **`self-check-rules`**: the round-2 fixed probe, `SELF_CHECK_PROBE` (SHA-256
  `e12a3208fb5c40cd691e6c6b58be4a70abbf80365433cad7c0146d20193e6dcb`, unchanged). It is a
  runner arm: on every DONE one probe call through the same `ControllerHandle` reports
  `SAVED_FILE_MISSING`, `SAVED_FILE_FORMAT_MISMATCH`, `NOTHING_SAVED` or `RECHECK_UNAVAILABLE`,
  and any code refuses the DONE with a fixed codes-only message; the hook, not the model,
  decides. Known bias, and why it is not the headline: `NOTHING_SAVED` refuses a correct DONE
  wherever OSWorld's postconfig saves, and on ef9d12bd and the config-graded tasks no DONE can
  pass (tested). **117 extra trials if run.**
- **`self-check-prompt-suffix`**: the round-1 prompt paragraph through `system_prompt_suffix`.
  Not implemented at this head (removed in round 2); running it needs that arm restored and
  re-tested. **117 extra trials if run.**

## The $0 model route, persisted decisions and the plumbing mode (#954)

These three pieces unblock the #756 plumbing check on this path. None of them runs anything
live. They follow the lead's rulings (a) to (e) on #954 (2026-11-30,
[comment 7278713346](https://github.com/kodingcills/Myco/issues/954#issuecomment-7278713346)),
summarised at the end of this section.

**The $0 model route** (`src/osworld-route/`, item 1). The pinned runner's `AnthropicAgent`
calls the paid API, so it never runs (ruling (a)). The route is the only model route.

- `myco_claude_code_agent.py#ClaudeCodeAgent` takes its place in OSWorld's own loop. It has
  the same runner-facing contract: `reset`, `predict(instruction, obs)`, and a `messages`
  list the hook appends its one feedback message to.
- It drives one headless Claude Code session per episode on the Ultra plan.
- Each `computer` call becomes one OSWorld action in the stock agent's shape, which the loop
  hands to `env.step`. The reply carries the next screenshot.
- A turn without a tool call is `DONE`, as with `AnthropicAgent`. A refused DONE's feedback
  goes to the same live session over stdin (stream-json).
- The tools come from the `myco-osworld` shim (`myco_osworld_shim.py`), exactly `screenshot`
  and `computer`. This is Track I's shim design (#856 ruling 1, PR #875), not a second one.
  Its contract and launch audit live in `src/integrity/osworld-shim.ts`, where both paths can
  import them.
- **Arm parity is unchanged:** every arm runs the same route. Only the hook's DONE handling
  differs.
- **Never the paid API:**
  - the `claude` command is exactly one absolute executable path named `claude`, with no
    argument, whitespace or `env` prefix of its own and no `--settings`. `launch.json` records
    the full command (that path, then the audited argv), and `auditOsworldRouteLaunch` checks
    both, plus the process's environment names;
  - the `claude` process gets allowlisted, non-secret environment names only. Every name that
    would route Claude Code to the API, Bedrock, Vertex or Foundry, or hand it a token, extra
    headers or cloud credentials, is left out, and a launch that still holds one is refused;
  - the session's init line must report the subscription login (`apiKeySource` `none`). Any
    other key source ends the episode before any action reaches the desktop, and so does a
    session that never reports one.
- **Harness faults:** each of these raises `HarnessFault`, records a `harness-fault` event and
  ends the episode with no result and no evaluation, never a DONE or a FAIL:
  - a session that exits, errors or times out;
  - a relayed call bound to another trial's run id, naming a tool the shim does not serve, or
    unreadable;
  - an observation with no screenshot;
  - a relay the shim cannot reach or that answers badly. The shim answers with a relay fault
    code and latches it; the route reads the code from the session's own tool results;
  - an init line that does not show `myco-osworld` as the one connected MCP server
    (`SHIM_NOT_CONNECTED`), or whose tools are not exactly the shim's two
    (`SESSION_TOOLS_INVALID`), before any action;
  - any other error result of a shim tool, such as Claude Code's own
    `MCP error -32000: Connection closed` when the shim died (`SHIM_TOOL_ERROR`).

  Only the agent's own codes stay the agent's (`AGENT_CODES`: `STEP_BUDGET_EXHAUSTED`,
  `COORDINATE_OFF_SCREEN` and the other refusal codes): they are codes, and the episode goes on.
- **Budget (ruling (b)):** at most 50 steps (counted by the shim) and a 30-minute wall clock
  per task, from the session's start. When the clock runs out the session ends and OSWorld
  scores the end state. That is the agent's budget, never a harness fault. Every route record
  carries the steps used and the wall time so far.
- **Wired into the pinned runner** by the patch above. The patched runner's digest is
  re-pinned from a fresh clone at the pin, and the pre-registration names the route as the
  runner's agent.

**Persisted gate decisions** (item 2).

- `DoneGate` hands each DONE decision to the run's recorder before the decision takes effect.
  The hook itself still does no file access.
- `wrap_agent` and `DoneGate` refuse an episode without a recorder. `wrap_agent` takes one from
  `agent.myco_bind_trial(task_id, run_id)`, which the route provides.
- The recorder is `src/osworld-route/myco_run_record.py`. It writes
  `<run_dir>/myco-decisions/<run_id>.jsonl`, appended and fsynced, one line per decision.
  - Gate-arm lines use the plumbing check's gate-check shape (`myco.pilot.gate-check/1`:
    `apiVersion`, `taskId`, `runId`, `verdict`, `accepted`, `reasonCodes`), plus `arm` and
    `seq`.
  - Self-check lines carry their status, codes and probe status.
  - Lines are codes only: no prose and no corrections.
- A recorder is bound to one trial. It refuses another trial, a decision out of order, any
  field outside the closed shapes, and an existing file.
- A decision it cannot persist ends the episode (`DecisionNotRecorded`), as a harness fault.

**The plumbing mode** (item 3, `src/benchmark/upstream/plumbing.ts`,
`scripts/osworld-plumbing.ts`).

- `plan` writes a new run directory: the manifest (`plumbing: true`, "plumbing, not
  evidence"), OSWorld's one-task meta file, and the route file.
- It plans exactly one pinned Impress task that downloads no asset (`ef9d12bd…` by default,
  or `2cd43775…`, the two tasks ruling (c) names), in the gated arm, on the $0 route.
- The step budget and the task clock are at most the ruled cap (50 steps, 1800 s), and
  `--claude` is one absolute path named `claude`.
- `plan` starts nothing.
- `check` first requires the route's own record of the trial: `claude-code/<run>/launch.json`,
  audited and bound to the run id, model and step budget, and `episode.jsonl`, which must show
  the subscription login and no harness fault. It reports the steps used and the wall time,
  which the first plumbing trial measures for the final cap.
- `check` shows #756 (a), (b) and (c) from recorded fields only:
  - (a) a desktop action before the DONE in OSWorld's `traj.jsonl`;
  - (b) every persisted check is a bound `myco.gate/v1` decision with its codes, under the
    Windows plumbing check's decision rule;
  - (c) a score from OSWorld's `env.evaluate()` read by the R1 grader under the pinned stamp.
- Plumbing rows are refused by `analyzePublicR1` (`PLUMBING_ROW`) and by `plumbingRowsError`
  in every benchmark check and pack.

**The lead's rulings on #954 (2026-11-30, comment 7278713346), as decided:**

- (a) model access: the $0 headless Claude Code route is the only model route; the stock
  `AnthropicAgent` never runs, and a test proves the paid client cannot be reached;
- (b) budget: 50 steps and a 30-minute wall clock per task, pre-registered (`budgetCap`); the
  first plumbing trial measures both, and the final cap (the measurement plus about 50%) is
  recorded before the first evidence trial;
- (c) licence: plumbing now on the two zero-download Impress tasks; the other 115 tasks after
  the dataset's stated licence is recorded on #682;
- (d) the arm (b) gate oracle is critical-path (#956); arm (c)'s probe sandbox only on an
  already installed local container runtime, otherwise arm (c) is deferred;
- (e) the fleet image proceeds as PR #952.

## The gate's oracle (pending ruling `gate-oracle`; the main build item)

Today the gate has no oracle family for OSWorld LibreOffice end states. The constraint,
whatever family is chosen:

- **No import** of OSWorld's evaluator: the `desktop_env` package, its metrics, its getters
  or `DesktopEnv`.
- **No shared code** with Myco's upstream modules (`src/benchmark/upstream/`).
- **No reading** of evaluator output (`result.txt`, scores) or of gold files (`cloud_file`
  expected assets).

`test/benchmark/independence.test.ts` enforces this both ways. No file under `src/gate` or
`src/gate-hooks` may import or name the evaluator, its output or gold files, and the hook may
import only `json`, `os`, `re`, `shlex`, `subprocess`, `sys`, `tempfile` and `time`. No file
under `src/benchmark/upstream` may name the gate
or the hook.

**Open design question for the oracle:** how the gate reads the persisted document. The
agent's file lives in OSWorld's guest. The gate's evidence reader needs a copy of it that
the agent cannot write and that does not pass through the evaluator's getters. One option is
the controller's own file endpoint, which is the action server, not the evaluator. That
choice belongs with the oracle ruling.
