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
to be applied to a pinned checkout only when a run is approved. It patches
`scripts/python/run_multienv_claude.py` and the reset entry in `lib_run_single.py`:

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
   profile=MycoGuestProfile(env.provider.read_guest_file, env.path_to_vm, env.provider.desktop_call),
   controller=MycoControllerHandle(env.provider.get_ip_address, env.path_to_vm)), ...)`.
   `MycoGuestProfile` is imported from `myco_profile_capture` (`src/osworld-route`); it is the
   arm (b) state capture's source (#1092, "The capture" below), kept by arm `gate-before-done`
   only. The three-argument handle was introduced in
   `docs/benchmark/upstream/r1-public-prereg-v2.json` (2026-12-04, #1122, lead ruling on #1128).
   The first pre-registration, `r1-public-prereg.json`, names the two-argument handle.
5. **Hugging Face asset pin (#1021).** It imports `install_fetch_guard` and `pin_example`
   from `hf_asset_pin` (`src/benchmark/upstream/hf_asset_pin.py`, with that directory on
   `PYTHONPATH`) and installs the fetch guard once, at import. Inside the per-task `try`, just
   before `run_single_example`, `example = myco_pin_hf_assets(example)` rewrites every
   `…/ubuntu_osworld_file_cache/resolve/main/…` URL in the task configuration to the pinned
   revision (`OSWORLD_HF_ASSETS` in `src/benchmark/upstream/pins.ts`). Any other Hugging Face
   URL, and any request to the hub that is not the pinned revision (the host is normalised
   first: trailing dot, case, IDNA, percent-encoding; a host that cannot be parsed or
   normalised is refused, and so is any URL with a backslash, an ASCII control character or
   whitespace), raises with a code (`HF_*`), so the task errors before setup and writes no
   score: a harness fault, never an agent outcome. The fetch guard checks both the URL the
   caller gives (`Session.request`) and the prepared request (`Session.send`), so it judges
   the exact URL `requests` sends, for the first hop and every redirect hop. Redirect hops
   are judged as a chain (#1169): a pinned resolve URL may continue only to its own
   same-revision `/api/resolve-cache/datasets/<repo>/<revision>/…` hop on `huggingface.co` or
   to a recorded content delivery host (`us.aws.cdn.hf.co`), and both are refused as a first
   hop or after an unpinned start. The task JSONs on disk are not edited. The gate and the hook never see the
   pin; this change is independent of them.
6. **AWS image lookup only on `aws` (#1117).** Upstream's `run_env_tasks` imports
   `IMAGE_ID_MAP` from `desktop_env.providers.aws.manager` and looks up an AMI for every
   provider. That module calls `dotenv.load_dotenv()` and raises without `AWS_REGION`,
   `AWS_SUBNET_ID` and `AWS_SECURITY_GROUP_ID`, so every `myco-fleet` trial died there. The
   patch runs the import and the lookup only when `--provider_name` is `aws`; any other
   provider gets `DesktopEnv`'s default snapshot name, `init_state`. On `myco-fleet` nothing
   under `desktop_env.providers.aws` is imported. Against a fresh pinned clone, the test drives
   the patched `run_env_tasks` with `--provider_name myco-fleet` and no AWS variables, and
   asserts no such import is attempted (`test/benchmark/upstream-r1-grade.test.ts`).
7. **Recording updater off (#1177, lead ruling 2026-12-07 17:1xZ, pre-registration v6).** The
   runner's `DesktopEnv(...)` gets `recording_update="off"` explicitly, so OSWorld's guest
   recording updater runs in the mode both parity arms ran in (#1176), never the environment
   default (`auto`). The launcher (`src/benchmark/upstream/launch.ts`) also refuses a launch whose
   environment sets `OSWORLD_RECORDING_UPDATE` to another mode (`RECORDING_UPDATE_MISMATCH`),
   sets it to `off` in the runner's environment and writes `recordingUpdate: "off"` in the run
   stamp; the grader refuses a stamp without it (`RUN_STAMP_RECORDING_UPDATE_MISSING`) or with
   another value (`RUN_STAMP_RECORDING_UPDATE_WRONG`). `scripts/r1-setup-probe.py` does the same
   for the setup probe's desktop and records `recordingUpdate` in its report.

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

All arms run the same patched runner and use the same environment, controller and evaluator.
For `ef9d12bd`, the runner completes the setup below before binding a trial, and the task loop
skips the reset that would recreate the stock starting state. The loop performs its usual
reset for other tasks. The runner and loop digests are pinned in `OSWORLD_HARNESS.patchedFiles`.
CI applies the patch to a fresh pinned clone and recomputes both digests
(`test/benchmark/upstream-r1-grade.test.ts`).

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

**Reading per-arm steps, turns and cost (#781).** Arm (c) includes one mandatory
re-verification turn per episode with a DONE: its first DONE always becomes `WAIT` and uses that
step, by design (18:11Z, pre-registered). Arm (b) uses an extra step only on each gate refusal.
So on every episode with a DONE, arm (c) spends at least one more step than an otherwise
identical episode in arm (a), unless the step budget runs out first.
This is not a defect, but a head-to-head step, turn or cost count is misread without it. Any
report or table that shows steps, turns or cost per arm states it next to the numbers. The
analysis output carries it as data: `analyzePublicR1` returns `perArm` on every verdict, and
`perArm["self-check"].notes` always holds this note and the dump's limits below
(`SELF_CHECK_ARM_NOTES` in `src/benchmark/upstream/prereg.ts`), in the same object as that
arm's step count.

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
widens what the dump reads. Readers of a head-to-head result should weigh arm (c)'s numbers with
this in mind: the self-check could not see formatting, or any text past each file's first 2,000
characters. The analysis carries the formatting and 2,000-character limits next to arm (c)'s
numbers (`perArm["self-check"].notes`, #780). The dump has not yet run on a real fleet desktop; that check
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
- On SIGTERM or SIGINT (#1130), the route cleans up before handing the signal back to OSWorld.
  If a signal arrives during spawn, cleanup waits for the child PID. The route sends SIGTERM to
  the Claude process group in its own session, gives it 250 ms to exit, then sends SIGKILL to any
  remaining members. It waits up to another 250 ms to reap Claude, within OSWorld's one-second
  worker shutdown window. Group cleanup also covers the shim if the Claude leader exits first.
  The worker calls the route's `close()` in its `finally` block, so normal worker exit and episode
  teardown use the same cleanup. The headless shutdown test
  checks for surviving processes, and `R13-skip-shutdown-teardown` must fail that assertion.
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
  - **The clock is checked on every event of a turn (#1122),** not only when the wait for the
    next event times out. Before #1122 a turn whose events kept arriving (free screenshot
    calls, refused actions, init lines) outlived the clock, and a turn's end taken after it
    became a DONE that the hook captured and gated after the clock. Now a tool call that comes
    in after the clock is answered `EPISODE_ENDED` and not run, and a turn's end after the clock
    is the clock's (`budget-exhausted` `TASK_TIME_EXHAUSTED`), never a DONE. The clock is
    checked only after every harness-fault check, so a fault that comes in after the clock
    (`CLAUDE_TURN_ERROR`, a relay fault, the session exiting) is still a harness fault, never
    the agent's budget (`test/benchmark/osworld-claude-code.test.ts`, "#1122").
  - **The trial is bounded too (#1122).** The 1800 s is the agent's session clock. What runs
    outside it (two desktop starts, the reset, OSWorld's 60 s and 20 s settles, the step or DONE
    check in flight, the evaluator, shutdown) had no bound, and the launcher started the
    runner with none, so a stuck trial ran on until someone stopped it. The launcher now gives
    the runner the task clock plus `TRIAL_OVERHEAD_S` (1500 s, the documented worst cases
    summed in `launch.ts`). The bound is hard (round 2): `scripts/r1-launch.ts` starts the
    runner in its own process group through `scripts/r1-runner-bound.mjs`, sends a runner
    still running at the bound SIGTERM (OSWorld's handler closes its desktops), and sends
    SIGKILL to the whole group a grace later (a tenth of the bound, at least 1 s, at most
    30 s), so a runner that ignores SIGTERM or hangs in its shutdown cannot outlive the bound by
    more than the grace. A runner stopped at the bound is reported as `RUNNER_TIMED_OUT`
    (exit 124) whatever it exits with (OSWorld's handler exits 0): a harness fault with no
    result.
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
- **One run directory (#1091).** The R1 launcher (`src/benchmark/upstream/launch.ts`) writes
  the same three files itself when it launches a plumbing trial (`plumbing: true`), so the
  launcher, the R1 grader (`gradeR1Run`) and `check` all read one directory:
  - `<results root>/<run id>/`, named by the run id;
  - at its root, the run stamp (`myco-run-stamp.json`), the desktop ledger
    (`myco-fleet-desktops.jsonl`) and the route file (`model-route.json`);
  - the runner's `--result_dir` at `results/`, where upstream writes `result.txt` and
    `traj.jsonl` at the stamp's `resultTxt`;
  - the route's `claude-code/<run id>/` and the recorder's `myco-decisions/` beside them,
    because the route file's `runDir` is this directory.
- The launcher builds the route file with the plan's own builder (`planModelRoute`), for every
  trial, and passes it as `--myco_model_route`, which the runner patch requires. It starts the
  runner once and nothing else.
- **The route file is bound into the run stamp (#1103).** The stamp records the route file's
  SHA-256 (`routeSha256`). `gradeR1Run` and the plumbing `check` refuse a stamp without the
  digest (`RUN_STAMP_NO_ROUTE`), a missing route file (`ROUTE_FILE_MISSING`), or a digest
  mismatch (`ROUTE_FILE_MODIFIED`). They hash the bytes from an open descriptor for a regular
  file with exactly one link. A symlink, hard link, directory, other non-regular file, or
  unreadable route file returns `ROUTE_FILE_INVALID` (#1123). Links are refused even when their
  bytes match the stamped digest.
- **The operator command (#1097)** is `scripts/r1-launch.ts`. It only parses its options and
  calls `launchR1Trial`. Missing option values produce usage and exit 2 before staging or
  starting the runner. Launcher refusals keep their codes. The plumbing trial is `--task
  ef9d12bd-bcee-4ba0-a40e-918400f43ddf --arm gate-before-done --provider myco-fleet
  --plumbing`. The extra modules it stages are one committed list (`R1_ROUTE_MODULES`): the
  DONE hook (`myco_done_gate.py`) and the route (`myco_claude_code_agent.py`,
  `myco_osworld_shim.py`, `myco_run_record.py`), plus `myco_impress_setup.py` and
  `myco_profile_capture.py` in every arm.
- **R2's runner (#1308 open item 7).** `--r2` (passed by R2 mode of
  `scripts/r1-evidence-drive.sh`) launches R2's runner instead; without it every R1 surface
  above is unchanged. R2 stages its own list (`R2_ROUTE_MODULES`: R1's plus the G1/G2 keeper
  `src/benchmark/upstream/myco_r2_scored.py`, at its pin). R2's runner is R1's patched runner
  plus one R2-only patch (`src/benchmark/upstream/runner/run_multienv_claude.r2-keeper.patch`),
  applied only to the runner image's R2 checkout (`/opt/osworld-r2`). Per task it builds a
  `ScoredKeeper`, calls `load_example` where the runner pins the HF assets (a task file off its
  registered `taskFileSha256` is refused, `TASK_FILE_NOT_PINNED`, before any setup) and
  `arm(env)` right before the episode, so `<run>/osworld-scored/manifest.json` is written after
  `DesktopEnv.evaluate`. The launcher refuses an R2 launch on any other runner
  (`R2_RUNNER_NOT_PATCHED`), without the keeper (`R2_KEEPER_NOT_STAGED`) or for a task the R2
  pre-registration does not list (`R2_TASK_NOT_REGISTERED`), and passes the runner the
  registered digest it reads from that file. R2's grader read
  (`src/benchmark/upstream/r2-scored-grade.ts`, `gradeR2Scored` and `gradeR2ScoredRun`) makes a
  trial ungradable (codes only, a harness fault) when the manifest is missing, malformed, names
  another run stamp, task or task digest, shows `evaluate` did not return, carries a not-kept
  code, or a file it names no longer has its recorded digest. Tests:
  `test/benchmark/r2-keeper-wiring.test.ts`; mutants: `scripts/r2-keeper-wiring-mutation-proof.sh`.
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
  - (c) a score from OSWorld's `env.evaluate()` read by the R1 grader (`gradeR1Run`) under
    the launcher's run stamp with the pinned harness. The stamp stays bound to the run, the
    task, the result path, the desktop ledger and the route file (#1103). Every staged module
    is checked against its pin, the route, hook and capture modules included (#1103): a
    stamped digest that is not the pin fails (c). Because a plumbing trial is never evidence,
    one input that only the pre-registration fixes stands in: the image digest is the one
    digest the ledger records for the stamp.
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

## The gate's oracle (#956)

Lead ruling (d) on #954 made the arm (b) oracle critical-path. #956 builds the first family,
`libreoffice-profile` (`src/gate/lo-profile.ts`), for the two zero-download Impress tasks of
the plumbing run. The pre-registration's `gateOracle` stays `PENDING` until the lead records
the family there.

**What it reads.** LibreOffice writes every setting the user changed to its user profile,
`~/.config/libreoffice/4/user/registrymodifications.xcu`. The gate reads a copy of that file
in the run's evidence location, `<evidence root>/<runId>/osworld/libreoffice/registrymodifications.xcu`,
through its own evidence reader and its own strict XML reader. It reads nothing else: not the
request (the claim is recorded, never read), not the task configuration, not the evaluator's
inputs or output, not the accessibility tree.

**The tasks** (`src/gate/osworld-tasks.json`, operator-owned; the agent never sees a spec):

| Task | The instruction asks | The gate needs, in the persisted profile |
|---|---|---|
| `ef9d12bd-bcee-4ba0-a40e-918400f43ddf` | restore the left slide panel | `/org.openoffice.Office.Impress/MultiPaneGUI/SlideSorterBar/Visible` `ImpressView` = `true` (no default: no entry is `uncertain`) |
| `2cd43775-7085-45d8-89fa-9e35c0a915cf` | auto-save every 3 minutes | `/org.openoffice.Office.Recovery/AutoSave` `TimeIntervall` = `3` (default 10) and `Enabled` = `true` (default `true`) |

**Slide-pane setup (#1145).** In every arm, OSWorld first runs the task's existing GUI setup.
The runner checks the hidden pane, cleanly closes Impress, waits for its live threads to exit,
reopens Impress, and dismisses the startup template picker with Escape. It requires a hidden
pane in the reopened presentation and an explicit `ImpressView=false` in the raw XCU read
through the fleet provider. A failed preflight records `SETUP_INVALID` before trial binding
and produces no gate verdict or score. That task is ungradable and is never relaunched
automatically; the results report the `SETUP_INVALID` count for each arm, and (v4, #1148) any
`SETUP_INVALID` in any arm is a protocol failure that stops results being read until it is
investigated and a dated amendment records the outcome. The setup read stays outside the gate's evidence
directory. The gate still judges the captured raw profile at DONE.

**Model-free R1 setup probe.** Before any model trial, run one probe against the pinned fleet
image and an OSWorld checkout with both documented patches applied. Use the fleet venv Python
and a new output directory under an existing parent.

```bash
bash "$MYCO_CHECKOUT/scripts/r1-setup-probe.sh" \
  "$OSWORLD_CHECKOUT" "$MYCO_CHECKOUT" "$VENV_PYTHON" "$FLEET_IMAGE" "$PROBE_OUTPUT_DIR"
```

The driver requires 10 GiB of free disk on `/`, holds the VM lock, uses Docker context
`colima-myco-r1`, and caps the probe at 600 seconds including up to 30 seconds for shutdown.
It writes `progress.log` and `report.json` to the output directory. `PASS` means the shared
setup completed, the reopened Impress accessibility tree showed a hidden pane, and the raw
XCU had explicit `ImpressView=false` both before and after another clean close. The report
records only that property's XML and value from each read. On any other result, file an issue
and hold model trials.

The rule comes from the instruction and LibreOffice's configuration schema, not from
OSWorld's evaluator. A `default` is the schema's value for a setting the profile has no entry
for (LibreOffice writes only changed settings); it is an operator input, like a sealed
fixture. A setting with no default and no entry cannot be judged.

**Decision.** A setting holds, differs, or cannot be judged. The task is `refuted` if any
setting provably differs, otherwise `uncertain` if any cannot be judged, otherwise
`verified`. Cannot be judged: two entries for the setting; the group set through a parent
item's `node`; a path into the component in any form but its plain one (a quoted segment, a
trailing or doubled slash, spaces: the gate does not resolve another spelling, #990 B1);
`oor:op` other than `fuse` or `replace`; an `oor:type` that disagrees with the declared type
(`xs:boolean`; `xs:short`, `xs:int` or `xs:long`); a nil, localized, repeated or missing
value; a value not of the declared type (`true`/`false`; a plain integer, no padding or
leading zero); an attribute LibreOffice does not write there (on any item in the component,
or on the property); an item-level `value` (below) at the setting's property, a group above
it, or a path below it.

**Item-level values (#1120).** For a localized property, such as a toolbar's `UIName` in
`org.openoffice.Office.UI.ImpressWindowState`, LibreOffice writes an item whose path names
the property and whose only child is a `value`, one item per language. Real Impress profiles
hold them, so the reader accepts that shape: one `value`, in no namespace, alone in its item,
in a form LibreOffice's writer produces (core `configmgr/source/writemodfile.cxx`): text, with
or without `xml:lang` (its language) (`writeNode`); `xsi:nil="true"` and empty, with or
without `xml:lang` (`writeNode`); or `oor:op="remove"` and empty, with or without `xml:lang`,
for a removed language value (`writeModifications`). It is read past unless its path is one
a setting reads (above): there, the removal form is unjudged like any other. Any other element
under an item, a `value` beside other children, two of them, or an item-level `value` with
any other attribute, markup inside it, `xsi:nil` other than `true`, a nil value with content,
an `oor:op` other than `remove`, or a removal with content or with `xsi:nil` is still
STATE_CORRUPT (`PROFILE_ELEMENT`). Three forms the writer can produce stay refused on purpose,
as liveness limits: `oor:type` on the value (only for a localized property of type `any`),
`<it>` children (only for a localized list), and `<unicode oor:scalar>` inside the text (for a
control character). Each fails closed, as STATE_CORRUPT, and never yields a verdict.

**Default refuse (#990 round 3).** The gate skips an item only when it positively resolves
the item's path to another component: the path starts with one `/` and a well-formed
component name (dot-separated plain names, such as `org.openoffice.Office.Common`) that is
not the setting's. Any other path (no leading slash, the root `/`, an empty, quoted or
malformed first segment, the setting's component name in another letter case) could name
the setting, so every setting of the task is unjudged. Only the component name is compared
without regard to letter case; group and property names are LibreOffice's, case-sensitive,
so `…/SlideSorterBar/visible` is another group. Bytes that are not a well-formed profile (not UTF-8, not XML, a DTD, another
root, an element LibreOffice does not write) are `uncertain` STATE_CORRUPT; no copy is
`uncertain` STATE_MISSING. The agent gets the verdict and codes only (the hook, above).

**Input surface, against the grader's.** For ef9d12bd, OSWorld grades the live accessibility
tree; the gate reads the persisted profile. For 2cd43775, OSWorld's getter reads the profile
from the guest after the episode, inside `env.evaluate()`; the gate reads Myco's own copy in
the run's evidence at DONE time, through its own reader and parser, and its rule also needs
AutoRecovery on. Nothing is shared and neither side can see the other's result
(`test/gate/lo-profile.test.ts`, "independence": a run directory holding a passing score file,
the task configuration, the cache and an accessibility-tree dump that each contradict the
profile does not move the verdict, and the gate reads exactly one path).

**Persisted decision (as #954 item 2).** The operator's gate command for arm (b) writes every
decision to the run directory: `myco-gate mcp --no-builtin --tasks src/gate/osworld-tasks.json
--evidence-root <evidence root> --task {taskId} --run {runId} --audit <run dir>/gate-decisions-{runId}.jsonl`
(the hook fills `{taskId}` and `{runId}`). Each line is the full `GateResult`: verdict, codes,
the oracle family, version and spec digest, and the evidence digest. A log the gate cannot
write makes the decision `uncertain` AUDIT_FAILED (fail closed). The hook-side record of the
same decision is #954's.

**Known limits** (none can turn a wrong state into `verified` unless noted):
- The copy must exist: the capture below makes it on every DONE; without a copy the check is
  `uncertain` STATE_MISSING (fail closed).
- LibreOffice writes the profile shortly after a change, not at once; a check in that window
  sees the earlier state (a refusal, never an acceptance).
- The slide pane's visibility is written only when Impress closes (the 2026-12-03/04 plumbing
  trial's DONE-time copy had no `MultiPaneGUI` entry). Since #1122 the capture closes
  LibreOffice cleanly and waits for it to exit before it copies the profile ("The capture"
  below).
- The two defaults for 2cd43775 are LibreOffice's schema values; the plumbing trial reads the
  fleet build's schema to confirm them. A wrong `Enabled` default could accept a profile with
  AutoRecovery off (noted: it can turn a wrong state into `verified`).
- Any quoted path in the Recovery component makes 2cd43775 `uncertain`. LibreOffice writes
  one when it changes an existing recovery entry (`…/RecoveryList/…['recovery_item_1']`); a
  new entry written as a `node` under the plain `…/RecoveryList` path is read past. This
  refuses, never accepts; the plumbing trial records how often it happens (#990 N2).
- A profile the agent edits by hand while LibreOffice runs can be overwritten by LibreOffice
  before OSWorld grades it.
- The gate does not model how LibreOffice loads a hand-written profile. If LibreOffice
  refuses an item the gate resolves (one in another component, for example) and stops
  reading the file there, a later entry the gate accepts is never loaded. Only a hand-written
  profile can do this, and only through an item the gate positively resolves; any path the
  gate does not resolve is refused (above). Noted: it can turn a wrong state into `verified`
  (#990 round-2 N2).

The constraint, for this family and any later one:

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

## Instruction specs for the 115 HF-dependent tasks (#1184)

The other 115 tasks of the R1 public path get their seed document from Hugging Face. Each
has a spec in `src/gate/osworld-tasks.json` under the family `osworld-instruction`
(`src/gate/osworld-instruction.ts`). The specs are generated by
`scripts/build-osworld-instruction-specs.ts`, and a test fails if the JSON drifts from it.
Each spec was written from the task's instruction text alone, and its `instructionSha256`
names that text. A spec has this shape:

```json
{ "reader": "xlsx-document | docx | pptx | libreoffice-profile | none",
  "instructionSha256": "<sha256 of the instruction>",
  "checks": [ { "check": "<kind>", "...": "parameters" } ],
  "limits": [ "what the checks do not establish" ] }
```

A spec can hold `"uncertain": { "reason", "detail" }` in place of `checks`.

**Readers.** Each reader is the gate's own code:
- `xlsx-document` reads the first worksheet's cells (formulas by their cached value).
- `docx` (`docx-document.ts`) reads paragraphs and runs with their effective properties,
  resolved through direct formatting, then the character style, the paragraph style chain
  and the document defaults. It also reads tables and footers.
- `pptx` (`pptx-document.ts`) reads slides in presentation order: background, shapes,
  positions, run properties, tables, notes, transitions and media. It reports only what the
  slide itself sets; an inherited value is unknown.
- `libreoffice-profile` reads the raw XCU, as above.

Writer and Impress packages go through the workbook reader's hardened zip walk and strict
XML parser (`ooxml-package.ts`).

**Refusals.** The reader refuses, as STATE_CORRUPT, anything it would otherwise misread:
- tracked changes, text boxes and hidden text;
- grouped shapes;
- macros, embedded objects, and external links other than hyperlinks;
- any text node it did not read.

**Decision.** As for the profile family, each check holds, differs, or cannot be judged:
- refuted if any check differs;
- otherwise uncertain if any check cannot be judged;
- otherwise verified.

A spec marked `uncertain` is always uncertain. If a task has no spec, the gate refuses to
start for it, and the hook answers uncertain.

**Unnamed content (#1191).** Each of the 54 document specs with checks names a `seed`: the
sealed copy of the document the setup opened. The gate compares the saved document with it on
content outside the checked targets (see "Document capture and seed seal" below). What stays
open: formatting outside the checked targets is not compared, and neither is a chart sheet's
content.

**Uncertain: 60 of 115.**

| Reason | Count | What it covers |
|---|---|---|
| `TARGET_UNDETERMINED` | 16 | The instruction does not fix the target cells, layout, formula or setting location. |
| `READER_NO_CHART_OR_PIVOT` | 11 | Charts, pivot tables, sparklines. |
| `SEED_RELATIVE` | 9 | The right result depends on original content that is no longer in the saved file (sorting, deduplication, moved columns). |
| `READER_NO_FORMATTING` | 7 | Calc formatting and sheet properties the cell reader does not expose. |
| `READER_FIRST_SHEET_ONLY` | 6 | The result goes on a second sheet. |
| `NO_READER_FOR_OUTPUT` | 6 | PDF, PNG or ODF output, or a seed with an unknown extension. |
| `INPUT_IDENTITY` | 2 | Which Desktop image was inserted. |
| `VISUAL_JUDGEMENT` | 1 | Whether an image shows real people. |
| `PALETTE_UNPINNED` | 1 | "Dark Red 2" is not pinned in this repository. |
| `NOT_PERSISTED` | 1 | Sharing a document. |

**R2 vocabulary: version 4 (#1411).** R2's instruction-only author (#1411) could not pin R2's
tasks with the kinds above. Version 4 (`src/gate/osworld-vocabulary.ts`, ruling
outer-20261217T1056Z-r2-gate-arm) adds four check kinds and two readers. It is the live
`osworld-instruction` family. A spec that uses only version 3's vocabulary is decided by version
3 itself, so no existing spec's outcome changes. The modules version 3 runs (the decision, its
readers, the seed diff, the audit) are pinned by SHA-256 in pre-registration v7 and in the R2
draft, so version 4 lives in modules of its own and leaves all of them byte-identical.

New readers:
- `csv` (`text-document.ts`) reads a `.csv`, `.tsv` or `.txt` file.
- `text` (`text-document.ts`) reads a `.txt`, `.text`, `.md`, `.log`, `.csv` or `.tsv` file.

Both readers keep the text exactly as saved, after dropping one leading UTF-8 byte-order mark.
They refuse the following as STATE_CORRUPT:
- a file over 16 MiB;
- an empty file;
- bytes that are not UTF-8;
- a control character other than tab, line feed and carriage return (C0, DEL and C1, NEL
  among them);
- a Unicode line or paragraph separator (U+2028, U+2029);
- a carriage return without a line feed after it.

Line ends count exactly. Most editors save a final line end, so `text.equals` on a file saved
as `hello` plus a line end refutes `"hello"` unless the spec's text ends with `\n` or sets
`collapseWhitespace`. `csv.table` with `rows` refutes a trailing blank line, which is an
empty record.

Neither reader takes a `seed`.

New check kinds:

| Kind | Reader | Parameters | Holds when |
|---|---|---|---|
| `docx.tableCell` | `docx` | `table` (a number among the body's top-level tables, or `{ "header": text }`: the one table whose first row has a cell with that text), `row` (row 1 is the first row), `col` (a number, or the text of a first-row cell), `text` | The cell's text (its paragraphs joined with `\n`) equals `text` exactly. |
| `docx.highlight` | `docx` | `text`, optional `color` (an exact hex, `A\|B`, or a colour class) | Every character of every occurrence of `text`, except spaces, carries a highlight (`w:highlight`, or a plain-fill shading `w:shd w:val="clear"`, which is how LibreOffice exports highlighting). Occurrences are searched in the body, its tables, and every header and footer the sections reference that a page draws (below). With `color`, the highlight is that colour. Without `color`, exactly white (`w:highlight w:val="white"` or a fill of `FFFFFF`) is not a highlight; a near-white fill such as `FEFEFE` is. |
| `docx.mediaDigest` | `docx` | `sha256` | A picture in the body, a header or a footer has bytes with that SHA-256. |
| `pptx.mediaDigest` | `pptx` | `sha256`, optional `slides` | A picture or a media part on the selected slides (every slide when omitted) has bytes with that SHA-256. |
| `xlsx.headerRow` | `xlsx-document` | `columns`, optional `row` (default 1) | The first worksheet's row holds exactly `columns`, in order, from column A, and nothing after them. |
| `csv.table` | `csv` | `delimiter` (`,` `;` tab `\|`), `quoting` (`rfc4180` or `none`), `header`, optional `rows` | Read with that delimiter and quoting, the first record equals `header` exactly. With `rows`, the remaining records equal `rows` exactly, in order. |
| `text.equals` | `text` | `text`, optional `caseInsensitive`, `collapseWhitespace` | The whole file equals `text`. |
| `text.lineContains` | `text` | `text` (no line feed or carriage return in it), the same options | Some line contains `text`. |
| `text.lineCount` | `text` | `lines` | The file has that many lines. A final line end does not start another line. |

Comparison is exact unless a check says otherwise: whitespace, case and line ends all count.
`caseInsensitive` and `collapseWhitespace` must be `true` when given. `collapseWhitespace` turns
each run of whitespace into one space and trims both ends.

Fail closed. A check answers unknown (the task: `uncertain`) when it cannot judge:
- a table with merged cells (a `w:gridSpan` other than 1, `w:vMerge`, `w:hMerge`, `w:gridBefore`,
  `w:gridAfter`), a nested table, ragged rows, or an ambiguous header;
- a table the gate cannot place (#1419, B1). The pinned reader takes rows from `w:tbl/w:tr` and
  cells from `w:tr/w:tc` only, so an empty row or cell inside a `w:sdt`, a `w:customXml` or
  `mc:AlternateContent` is left out of its model while Word and LibreOffice draw it. So the table
  is not placed when a `w:tbl` holds any child but `w:tblPr`, `w:tblGrid`, `w:tr` and range
  markup (bookmarks, comment ranges, permissions, `w:proofErr`), or a `w:tr` any child but
  `w:tblPrEx`, `w:trPr`, `w:tc` and range markup. Nor when the reader may read other properties
  than a viewer applies: a second `w:tblPr`, `w:trPr` or `w:tcPr`; a hidden row (`w:hidden`); a
  row inserted or deleted as a tracked change (`w:trPr/w:ins`, `w:trPr/w:del`); a tracked cell
  change (`w:cellIns`, `w:cellDel`, `w:cellMerge`). The reader's properties are read from every
  `w:trPr` and `w:tcPr`, and every `w:gridSpan` in them, not the first only;
- a cell the layout walk cannot place in the reader's model;
- a main part that holds anything in an ISO Strict namespace (`http://purl.oclc.org/ooxml/…`)
  that LibreOffice may read and the reader does not (#1421 round 2, G2; the rule is under the
  highlight shading below): no table is placed;
- a checked cell that holds a field: a paragraph of the cell with a field instruction
  (`w:fldSimple`, `w:instrText`; every paragraph whose text the reader marks as a field's
  result has one), or one that starts inside a complex field begun in an earlier paragraph
  (#1421 round 2, G3). LibreOffice 24.2 recomputes
  many fields on load: a cell whose `PAGE` field stored `42` showed `1`, and one with an empty
  `PAGE` field after `42` showed `421`. A field it keeps (an unknown field name) is unknown all
  the same (fail-closed);
- a header-row cell the workbook reader does not render, in the listed columns or after them
  (a formula with no cached value, an error);
- a highlight value outside Word's palette, a shading fill that is not hex, or an occurrence of
  `text` that is only whitespace;
- shading the gate cannot read. The pinned reader keeps a run shading's `w:fill` only, not its
  pattern (`w:val`) or theme fill, and merges a run's layers (document defaults, styles, the
  run's own properties) so that a highlight and a shading share one value. So version 4 reads
  every run shading itself, in exactly the parts the reader reads run properties from: the main
  part, the styles part, and every part a `w:headerReference` or `w:footerReference` names by
  `r:id`, whatever that relationship's type (#1415 round 2, B3). Then:
  - if any run shading is `nil`, or plain with no fill or an `auto` fill (none shown, while the
    reader may report a fill from a layer below), no shading counts as a highlight (unknown);
  - likewise if some run's properties show a highlight (any `w:highlight` but `none`) while
    another's report a shading: the highlight is drawn over that shading;
  - if any run shading is a pattern (`solid`, `pctNN`, stripes), names none, or carries a theme
    fill (`w:themeFill`, `w:themeFillTint` or `w:themeFillShade`, which supersede `w:fill`; round
    2, B1), or one run's properties hold two shadings, the colour shown is not the one read, so
    neither a shading nor its absence counts (unknown);
  - if one run's properties hold two highlights, no highlight value counts (unknown);
  - likewise where the reader and a viewer may take different properties, anywhere in those
    parts (#1419, #1421):
    - **the allow-list (#1421).** Each element that carries or selects run properties may sit
      only where the reader reads it, or where LibreOffice 24.2 drew it on no run's text in
      #1421's probes, as the reader does not:
      - `w:docDefaults` and `w:style` as children of `w:styles`; `w:rPrDefault` and
        `w:pPrDefault` in `w:docDefaults`; `w:basedOn` in a `w:style`;
      - `w:rPr` in a `w:r`, a `w:style`, a `w:rPrDefault`, a paragraph's `w:pPr` (the
        paragraph mark), a `w:rPrChange` (a tracked change's old properties), a `w:sdtPr` or
        `w:sdtEndPr` (a content control's), or a `w:tblStylePr` (a table style's conditional
        formatting);
      - `w:pPr` in a `w:p`, a `w:style`, a `w:pPrDefault`, a `w:pPrChange` or a
        `w:tblStylePr`;
      - `w:rStyle`, `w:highlight` in a `w:rPr`; `w:pStyle` in a `w:pPr`; `w:shd` in a
        `w:rPr`, or shading a paragraph, a cell, a table or a table exception (`w:pPr`,
        `w:tcPr`, `w:tblPr`, `w:tblPrEx`), a background the reader reads as no run's
        highlight;
      - and in a style, a run highlight or shading only in a paragraph or character style's
        own `w:rPr` (LibreOffice applies a table style's run shading, and its conditional
        formatting's, over a table paragraph's style; the reader applies neither to the
        table's paragraphs).

      Any other place makes highlight values unknown, as does any such element with an
      ancestor outside the main WordprocessingML namespace: `mc:AlternateContent` (which
      LibreOffice resolves and the reader skips: F1), a math run (`m:r`), a drawing, or any
      other. A foreign element that holds no WordprocessingML property, such as Word 365's
      `w14:ligatures` in the document defaults, is left alone by this rule; the reader reads
      nothing from it, and LibreOffice drew the run's highlight the reader reads with
      `w14:ligatures` in the defaults (#1421 round 2, O1) and `w14:shadow` on the run (#1421's
      re-attack).
      ISO Strict elements are the exception, and have a rule of their own (below).
      An ordinary save keeps to the list: a LibreOffice 24.2 save (docx to docx, and through
      odt) of a highlighted run, a plain table and a header verifies `docx.highlight` and
      `docx.tableCell`, and so does a Word-365-like file (`w14:ligatures` in the defaults,
      paragraph marks, `w:tblPrEx`, `w:proofErr`, a bookmark, latent styles and a table
      style with no run shading) before and after a LibreOffice save;
    - **ISO Strict (#1421 round 2, G2).** LibreOffice 24.2 reads an element of the Strict
      WordprocessingML namespace (`http://purl.oclc.org/ooxml/wordprocessingml/main`) as the
      main namespace's, even inside a transitional file, and the reader skips it. So any
      element in a Strict namespace (any namespace under `http://purl.oclc.org/ooxml/`)
      makes highlight values unknown. Of two attributes LibreOffice reads as one (`w:val` and
      a Strict `s:val` on one element) it took the first written, and it read a Strict
      attribute with no transitional twin. So a Strict attribute is unknown too, unless the
      same element carries its transitional twin (WordprocessingML, or relationships for a
      Strict `r:id`) before it;
    - a WordprocessingML element (a part's root included) holds two of a container the pinned
      reader takes only the first of (`w:rPr`, `w:pPr`, `w:rStyle`, `w:pStyle`, `w:basedOn`,
      `w:docDefaults`, `w:rPrDefault`, `w:pPrDefault`), or two `w:name`, which the gate reads
      the first of, while a viewer may apply another (LibreOffice 24.2 applies the last `w:rPr`,
      `w:pPr`, `w:rStyle` and `w:pStyle`: #1415 round 3; and the last `w:docDefaults`: #1421
      F3); or two styles share a `w:styleId`, where the reader keeps the last (B2);
    - two styles of one type (no type is a paragraph style) share a name compared without
      case, where a style with no `w:name` counts its `w:styleId` as its name (#1421 F2).
      LibreOffice builds styles by name and maps Word's built-in names case-insensitively
      (`heading 1` and `Heading 1` are one style there). It kept `Same` and `same` apart,
      which this refuses all the same (fail-closed);
    - a style that is not a paragraph style (`w:type` other than `paragraph`; a style with no
      type is a paragraph style, as the reader takes it) shows a highlight (any `w:highlight`
      in its `w:rPr` but `none`, a missing value included): Word draws a character style's
      highlight, LibreOffice drops it on import (B3);
    - a `w:rStyle` names a style whose type is not `character`, a `w:pStyle` one whose type is
      not `paragraph`, or a `w:basedOn` one of another type than its own style (#1421 round 2,
      G1). The reader applies whatever style these name, with its highlight and its shading;
      LibreOffice 24.2 applied neither a paragraph style's shading through `w:rStyle` nor a
      character style's through `w:pStyle`, and dropped a parent of another type (C1 to C4).
      A reference to a style that does not exist is not refused: the reader applies no style
      there. With this rule a run's `w:rStyle` chain holds character styles only, so B3's
      earlier walk of that chain is no longer needed;
  - **the order rule (#1421 re-attack, narrowed in round 2, O1).** A style is *at risk* when it
    could give a run a highlight value the reader verifies while a later style of the same type
    gives another. LibreOffice also folds some of its own names into its styles (`Default
    Paragraph Style` into the style Word calls `Normal`), and renames others (`Standard`,
    `Footnote`); where it took two styles as one, it kept the last in every probe. So whatever
    the names, the reader's style is the one shown unless a later one is folded into it. A
    paragraph style can give a verified value when its `w:basedOn` chain (or, with none in the
    chain, the document defaults) gives a value other than `none` (a highlight, or a shading
    fill other than `auto`); a character style always can, since the paragraph's highlight
    shows through it. It is at risk when a later style of its type gives another value, or
    none.
    A character of an occurrence is unknown when its run's value comes from a style layer (the
    run's own `w:rPr` has no `w:highlight` and no `w:shd` with a fill other than `auto`) and its
    run goes through a style at risk: its `w:rStyle` chain, and its paragraph's `w:pStyle`
    chain, or the default paragraph style's when the paragraph names none or names a style that
    does not exist. A run's own highlight or filled shading sets its value whatever its styles
    are. A Word-365-shaped file with a hyperlink holds `Hyperlink` and then `Unresolved
    Mention` (shaded `E1DFDD`), as round 2's verdict describes Word 365's output (no Word was
    at hand to save one), which makes `Hyperlink` at risk: a directly highlighted run in such
    a file still verifies (LibreOffice drew it yellow), a run whose only value is the
    `Hyperlink` style's is unknown;
- a character of an occurrence that may be a field's stored result (#1421 round 2, G3). The
  reader reads a field's stored result as text (a `w:fldSimple`'s content, a complex field's
  runs after `separate`), and LibreOffice 24.2 recomputes many fields on load: `PAGE` showed
  `1`, `DOCPROPERTY Title` nothing and `REF` the bookmark's text where the reader read a
  highlighted `key`, and for `MERGEFIELD key` LibreOffice's own search found no `key` text.
  The reader marks a result by leaving it out of `textOutsideFields`. Where the paragraph's
  text repeats, more than one set of characters may have been left out, so a character counts
  as outside every result only when every way of finding `textOutsideFields` in the text keeps
  it. The reader reads each paragraph's fields on their own, so every character of a paragraph
  that starts inside a complex field begun in an earlier paragraph, or where a field ends or
  separates with none open, counts as a result too. A
  field LibreOffice keeps (an unknown field name, `QUOTE`) is unknown all the same
  (fail-closed). Text beside a field, in the same paragraph, is judged as usual;
- headers and footers a page may not draw (#1421 round 2, G4). A section draws its `first`
  part only on its first page and only with `w:titlePg`, its `even` part only on even pages and
  only with `w:evenAndOddHeaders` in the settings, and its `default` part on the other pages;
  by the format, a section with no part of a type takes the previous section's (LibreOffice
  24.2 drew no inherited `first` header in one probe; the gate counts such a part as one a
  page may not draw, either way). LibreOffice 24.2 drew no
  `first` header without `w:titlePg`, no `even` header without `w:evenAndOddHeaders`, and, on
  a one-page document, neither an `even` header with it nor a `default` header with
  `w:titlePg`. The gate cannot count pages, so only the first section's first page is known
  to exist:
  - a part no page draws is not searched: an occurrence there is neither counted nor allowed
    to refute (with no other occurrence, the text is missing);
  - a part the first section draws on its first page (its `default` part with neither
    `w:titlePg` nor `w:evenAndOddHeaders`, its `first` part with `w:titlePg`) is searched like
    the body;
  - a part drawn only on another page (a second or an even page, a later section), or one of
    two references of one type in a section, may not be on any page: a highlighted occurrence
    there does not verify on its own, and an unhighlighted one is unknown, not a refutation;
  - with two `w:titlePg` in a section (LibreOffice took the last; the reader takes the first),
    or two `w:evenAndOddHeaders`, a value that is not `ST_OnOff`, a Strict element or a Strict
    attribute ahead of its twin in the settings, or two settings parts, the parts that depend
    on them may not be drawn;
  - a `w:headerReference`, `w:footerReference` or `w:titlePg` anywhere but directly in a
    section the reader reads (in another namespace, inside `mc:AlternateContent`, in a table
    cell's paragraph) makes the check unknown: a viewer may draw a part the reader never reads;
- an occurrence of the highlight's `text` in a footnote, endnote or comment, where the reader
  keeps no formatting. A note's tabs, breaks and hyphens read as the body reader reads them (tab
  and `ptab` a tab, `br` and `cr` a line feed, a page break a form feed, a no-break hyphen `-`,
  a soft hyphen nothing), so an occurrence is found there exactly where it would be found in the
  body (round 2, B2);
- `slides: "only"` on a deck of more than one slide;
- a picture the reader cannot hash (linked, or with no embedded bytes);
- a CSV record the stated dialect cannot read: the file ends inside quotes, a quote sits inside
  an unquoted field, or text follows a closing quote.

A missing table, row, column or text, or a document with no picture, provably differs.

Locating a table by `{ "header": text }` or a column by its header text compares the first-row
cell's text after trimming spaces at both ends. The checked cell's own text is compared
exactly.

`docx.highlight` with a colour class never verifies: version 3's COLOR_CLASS rule turns any
verified answer with a colour class into uncertain. Name an exact hex (or `A|B`) to verify.

Highlighting on pptx is not offered: the pinned pptx reader does not read `a:highlight`.
`xlsx.headerRow` reads the first worksheet only, as every `xlsx-document` check does.

With a `seed`, the seed diff and version 3's audit leave out the new kinds' targets on both
sides, as they do for the older kinds:
- `docx.tableCell`: the checked cell's text only. Its paragraphs stay in the comparison with
  their text blanked, so a picture, a field or a note reference added inside the checked cell
  still differs from the seed (#1415 round 1, B1);
- `xlsx.headerRow`: the checked header row;
- `docx.mediaDigest`: pictures with the checked digest;
- `pptx.mediaDigest`: on the slides it names, pictures and media parts with the checked digest,
  and as many media shapes as media parts with it were added.

Everything else must still match the seed. A checked cell that cannot be placed on both sides
makes the diff unknown. That includes a table the instruction creates: the diff then answers
uncertain, never verified.

A picture whose digest a `docx.mediaDigest` or `pptx.mediaDigest` check names is left out
everywhere the check reaches. So the seed diff does not see a duplicate or a moved copy of that
picture.

What the pinned docx seed diff never compares, for any kind, version 3's included: run
formatting (a bold or red `42` in the checked cell matches a plain one), and a chart or other
drawing that holds no picture (the reader counts a `w:drawing` only when it holds a blip).
Both are candidates for the next reader pre-registration.

**Capture.** Each spec's `stateFile` is the guest path of the document, under
`osworld/home/user/`, or the captured profile. The path comes from the task setup's own
download and open paths (#1191, below), so Writer and Impress documents are under
`home/user/Desktop/`.

## Document capture and seed seal (#1191)

**Where the documents are.** `scripts/build-osworld-setup-paths.ts` reads each pinned OSWorld
task file and keeps only the setup fields that say which file is opened and where:
- a step's `type`;
- a download step's `files[].path`;
- an open step's `path`;
- a launch step's `command`.

It never reads URLs, the evaluator, getters, expected values or gold files (lead ruling 1 on
#1188; `test/benchmark/independence.test.ts` "#1191"). Its output,
`src/gate/osworld-setup-paths.json`, records each task file's SHA-256, which equals the imported
task set's own digest. A relative setup path lands under `/home/user`, because the desktop's
server runs from there (`fleet/start.sh`). The spec builder places each `stateFile` and `seed`
from this file, and writes the runner's table `src/osworld-route/myco_document_targets.py`.

**Capture at DONE.** In arm `gate-before-done`, for a task whose spec reads a document,
`wrap_agent` binds the runner patch's `GuestDocument(env.provider.read_guest_file,
env.path_to_vm)` (`src/osworld-route/myco_document_capture.py`) in place of the profile capture.
On every DONE, before the gate is asked:
- it copies the `stateFile`'s guest path into `<root>/<runId>/<stateFile>`, atomically and
  read-only, after removing any older copy;
- it appends one line (path, status, SHA-256, size) to `<root>/<runId>/osworld-capture.jsonl`;
- it does not close or reopen LibreOffice: it copies the saved file as it is.

A document missing at DONE leaves no copy, and the gate answers `uncertain` STATE_MISSING. A
provider failure is `StateNotCaptured`, a harness fault. Profile tasks keep the profile capture
above.

**Seed seal.** On the episode's first turn, before the agent's first action runs
(`DoneGate._seal`), the same capture copies the seed into `<root>/<runId>/osworld/seed/<guest
path>`, read-only and hashed in the same record. The runner resets the environment before the
first `predict`, so the sealed copy is the document as the setup left it. A seed missing at that
point ends the episode as `StateNotCaptured` (`SEED_NOT_SEALED`) before the agent acts. The gate
reads the seed beside the document and records both digests; a missing seal is `uncertain`
STATE_MISSING.

**The diff** (`src/gate/osworld-seed-diff.ts`, family version 2):
- **Workbooks:** sheet names and order, and every cell outside the target column(s), on every
  sheet. Both sides are read through `xlsx-structure.ts`, so an Excel-written seed is readable.
- **Writer documents:** paragraph text, tables and pictures. Text the instruction removes or
  adds, and case changes it asks for, are left out.
- **Impress decks:** the slide count (plus the duplicates the instruction adds), and each slide's
  text, tables and pictures outside the shapes the checks name.

Outcomes:
- a provable difference: `refuted`;
- a difference the diff cannot attribute (a formula result, an ambiguous target, an unreadable
  side): `uncertain`;
- an edit in place saved byte-identical to the seed: `refuted`;
- an edit in place on which every check also holds on the seed: `uncertain`, because the checks
  cannot tell it from the untouched document.

**Paths the provider refuses.** The fleet provider's pinned guest-path grammar refuses a space
or `#` in a file name. Four tasks have one. The capture never asks for them and records
`path-unsupported`, and the gate answers `uncertain` for those tasks until the provider is
re-pinned.

## The capture (#1092)

The agent's profile lives in its fleet desktop. Before #1092 nothing copied it into the run's
evidence location, so every arm (b) DONE on the two plumbing tasks was `uncertain`
STATE_MISSING and #756 (b) failed as `GATE_UNDECIDED`. Now, in arm `gate-before-done`, every
DONE attempts profile capture, and the hook asks the gate after capture completes.

**Where it runs.** `src/osworld-route/myco_profile_capture.py`, in the runner's process, called
by the hook (which itself still does no file access):

- The runner patch builds `GuestProfile(env.provider.read_guest_file, env.path_to_vm,
  env.provider.desktop_call)`: two bound methods of the fleet provider (like the address getter,
  they hold nothing of the environment, its task configuration, evaluator or cache) and the
  image reference, in `__slots__`, with one call, `bind`. The patch hands it to `wrap_agent` in
  every arm; only arm `gate-before-done` keeps it. `desktop_call` (#1122) posts one JSON body
  to the desktop's own controller server and returns `(status, bytes)`. It accepts exactly five
  fixed calls, the ones the capture makes, and refuses anything else before any request is
  sent (`DESKTOP_ROUTE_INVALID` for another route, `DESKTOP_BODY_INVALID` for any other body:
  another command, a shell string, an extra or missing key, a value of another type):
  - `/execute` with `{"command": ["ps", "-C", "soffice.bin", "-o", "state=,nlwp="], "shell": false}`;
  - `/execute` with `{"command": ["wmctrl", "-l"], "shell": false}`;
  - `/execute` with the fixed `myco-impress-save-prompt` request, expanded by the provider to
    a three-second read-only AT-SPI probe with a code-only result;
  - `/setup/close_window` with `{"window_name": "LibreOffice", "strict": false, "by_class": false}`;
  - `/setup/launch` with `{"command": ["libreoffice", "--impress"], "shell": false}`.

  The process probe reports the leader state and the kernel thread count in the same row.
  A zombie leader with more than one thread keeps capture waiting. A lone zombie has
  exited. The probe rejects malformed rows, inconsistent exit codes, and stderr.

  So the handle cannot run any other command in the guest. The capture holds no network client
  of its own (the route's independence test forbids one). The whole answer is bounded by one
  10 s deadline, not each socket read, so a server that trickles its answer is cut off
  (`SERVER_UNREACHABLE`).
- The second pre-registration is `docs/benchmark/upstream/r1-public-prereg-v2.json` (2026-12-04,
  #1122). It names this three-argument handle, the fixed calls and the close and restart, and it
  restates the two arm (b) statements of the first pre-registration that #1122 makes false: a
  refused DONE in arm (b) is still upstream's WAIT but no longer a no-op in the guest, and arm
  (b) now holds a call to the same controller server. Its canonical hash (`preregSha256`, printed
  by `scripts/upstream-prereg-hash.ts`) is
  `4de2055eb99792d60958863a0e6d18c079b6041ea57ddc54716bc49ff0245b46`.
- The third pre-registration is [docs/benchmark/upstream/r1-public-prereg-v3.json](r1-public-prereg-v3.json)
  (#1142, #1145). It records the fixed LibreOffice process-state and thread-count request
  from #1143 and the shared slide-pane task setup, including the SETUP_INVALID reporting rule
  and the 2026-12-06 lead approval of that setup (by the engineering lead under Tiffany's
  delegation, recorded in `amendment.taskSetup.approval` and `rulings`).
  Its canonical SHA-256 is
  `c99c6c52c33d147fc5d941308599ebfdb149cb508079bc08ea108e6be9395afd`.
  Both earlier records are preserved under the pre-registration revision rule.
- The fourth pre-registration is [docs/benchmark/upstream/r1-public-prereg-v4.json](r1-public-prereg-v4.json)
  (2026-12-06, #1148). Plumbing runs r1p-20261206p and r1p-20261206q exist under v3, so v4 is a
  new file and v1 to v3 stay byte-identical. v4 changes only `version`, `supersedes`,
  `amendment`, three appended `rulings` entries, `budget`, `agentRunner.taskSetup.failure`,
  `gateOracle` (no longer PENDING) and `leadRulingPending` (asset-license, n, pass-threshold and
  gate-oracle removed; only parity-reference-run remains).
  - SETUP_INVALID: the grader (`r1-grade.ts`) codes a task whose `traj.jsonl` ends with the
    runner's single-key `{"Error": "<domain>/<task id> - SETUP_INVALID: <stage>"}` record and that
    has no `result.txt` as ungradable with `SETUP_INVALID`. The grader requires the registered
    Impress slide-pane task and a stage emitted by its pinned setup. Other missing results use
    `RESULT_MISSING`. The analysis
    (`analyzePublicR1`) lists each arm's count and task ids in `perArm`. Any SETUP_INVALID in any
    arm refuses the analysis with `SETUP_INVALID_PROTOCOL_FAILURE` until the failure is
    investigated and a dated amendment records the outcome. Such a task is never relaunched
    automatically.
  - Budget: the final cap is 32 steps and 100 s wall clock per task, the same for every task and
    every arm. It is the larger plumbing measurement (task 2cd43775, 21 steps and 67.019 s, run
    r1p-20261206q; task ef9d12bd took 4 steps and 13.808 s, run r1p-20261206p) plus 50%
    (31.5 steps and 100.5285 s), set by the lead ruling at 32 steps and 100 s.
    `budgetCap` (50 steps, 1800 s) stays the outer bound. `scripts/r1-launch.ts` refuses an
    evidence launch with any other `--max-steps` (`MAX_STEPS_NOT_PREREGISTERED`) or
    `--task-timeout` (`TASK_TIMEOUT_NOT_PREREGISTERED`); `--plumbing` keeps the plumbing limits.
    The cap changes only by a dated amendment. A turn timeout must fit within the task cap.
    When omitted, it is the smaller of 900 s and the task cap, so 100 s on an evidence launch
    (lead ruling 2026-12-06); values over 100 s are refused (`MODEL_ROUTE_INVALID`). The route
    file records the selected turn timeout, and the run stamp's `turnTimeout` records it with its
    source, `explicit` or `defaulted`, under the stamp's digest. The operator's RECORD.md for
    each evidence run copies that line (seconds and source). The task clock starts at the first prediction and runs through
    capture and verification. The gate process gets at most the time remaining. If capture or
    verification reaches the deadline, the route ends the task before any decision or DONE.
  - Asset licence (lead ruling 2026-12-06, #682): the pending `asset-license` ruling is lifted.
    The dataset card states Apache-2.0, so the 115 tasks that download from
    `xlangai/ubuntu_osworld_file_cache` may run, by runtime download only, never vendored or
    redistributed, with every fetch pinned to revision `e28460ae` by `hf_asset_pin.py`.
  - Rulings toward freezing (lead, 2026-12-06, #1148): n = 117 tasks x 1 trial; an upstream
    score of exactly 1.0 is a pass; the gate oracle family is persisted-state oracles per task
    family (the saved document through the gate's format-native readers, or the profile's raw
    XCU for settings tasks), each from a per-task spec written from the instruction alone and
    `uncertain` when the persisted state cannot decide. Only `parity-reference-run` stays
    pending: it blocks every live evidence run (`PARITY_NOT_PASSED`) but not these rulings. No
    run data exists under v4, so v4 is amended in place before it is frozen.
  - Parity reference hypervisor (lead ruling 2026-12-06 17:10Z): `parity.reference.hypervisor`
    is now plain QEMU with HVF, no UTM, because `utmctl` cannot run in the reference run's
    execution context; `deviation` states the QEMU setup and `hypervisorNote` dates the change.
    The provider name `utm-reference`, the adapter file, the image, the in-guest controller and
    OSWorld's evaluator are unchanged. Amended in place (no run data under v4); the bring-up is
    [parity-qemu-reference-2026-12-06.md](../../research/experiments/parity-qemu-reference-2026-12-06.md).
    With it (#1164 round 2): a fourth appended `rulings` entry records the 17:10Z ruling;
    `deviation` lists the hardware differences and QEMU mode's session-settled wait;
    `parity.status` says the image is downloaded and verified and the run has not happened;
    `leadRulingPending` names plain QEMU instead of UTM. Every reference parity record now
    carries `hypervisor` (mode, QEMU version, vmdk descriptor SHA-256); `osworld_parity.py`
    refuses a reference run, and `assessParity` a reference record, in any mode other than the one
    this record registers (`parityReferenceMode`).
    Round 3: `amendment.changes` gains a line for this amendment, and the parity-reference-run
    pending item no longer waits on the disk question (the image is downloaded and verified;
    the run itself remains). `assessParity` takes the pre-registration, never a mode, and
    records the mode it assessed under; `analyzePublicR1` refuses an assessment made under any
    other mode than its own record's (`PARITY_REFERENCE_MODE_MISMATCH`, `PARITY_NOT_PASSED`).
  - OSWorld's recording updater (lead ruling 2026-12-07 on #1175, option 1):
    `parity.reference.recordingUpdate` records that the updater is `off` for both parity arms.
    `osworld_parity.py` passes `recording_update="off"` to every `DesktopEnv`, refuses a run when
    `OSWORLD_RECORDING_UPDATE` names another mode (`PARITY_RECORDING_UPDATE_MISMATCH`), and writes
    `recordingUpdate: "off"` in every parity record and run stamp; `assessParity` refuses a
    record without it or with another value. Amended in place (no parity run data under v4).
  - Amendment entry for that change (lead must-fix on #1176, 2026-12-07): v4 was merged as
    frozen in #1156, so the change is not silent. `amendment.changes` gains a dated line,
    `parity.reference.recordingUpdate (2026-12-07, #1175)`, that states the ruling and that no
    parity or run data existed under v4 when it was made. The canonical hash below includes
    `amendment.changes`; it supersedes `a875830d22fa0ebf82f8f0a2b04b10e0c7fd8d8c92f4d9617b1ca2bbd8b0259e`
    (the round-1 value without this line).

  Its canonical SHA-256 is
  `6c0574615b6f9dbce40b8e3bb1a28d00df226219668cc536279d802afcc89a7d`.
- The fifth pre-registration is [docs/benchmark/upstream/r1-public-prereg-v5.json](r1-public-prereg-v5.json)
  (2026-12-07, lead ruling option 1 after parity attempt 4). Parity attempt 4 ran under v4 with
  the first parity sample ([r1-parity-sample.json](r1-parity-sample.json)) and `assessParity`
  returned `TASK_SEQUENCE_INVALID:1334ca3e-f9e3-4db8-9ca7-b4c653be7d17`: that task's scripted
  sequences were no-ops on both arms. Parity data exists under v4, so v5 is a new file and v1 to
  v4 stay byte-identical. v5 changes only `version`, `supersedes`, `amendment`, one appended
  `rulings` entry, `parity.sample` and `parity.sampleSha256` (the second sample,
  [r1-parity-sample-v2.json](r1-parity-sample-v2.json), canonical SHA-256
  `5cad5ed84b21e588a16ab40a27ce7f15b69b7bd4a100b3d15dc65ad5f65ff994`), `parity.status` and the
  parity-reference-run item of `leadRulingPending`. The second sample differs from the first
  (`b1329c467cf3a07f1e12ff7ece5cb6e76ad0d57a4441b56cc9e51a3ece692e35`, unchanged) only in task
  1334ca3e's known-good (Ctrl+scroll down three times over the grid) and known-bad (Ctrl+scroll
  up once) sequences and a dated `amendment`; the task list is the same. `preregProblems` holds
  the first record and v1 to v4 to the first sample and v5 on to the second
  (`paritySamplePathFor`). Parity records carry their sample's hash and `assessParity` refuses
  a record from any other sample (`RECORD_OTHER_SAMPLE`), so attempt 4's records do not count
  under v5: a v5 parity verdict needs v2 records for all five tasks, both sequences, both arms.
  `osworld_parity.py --sample` and `scripts/fleet-setup-probe.py` default to the second sample.
  Its canonical SHA-256 is
  `3dcea5a3387896afc2ba2d07c739e10bf82d6b254fdb9175b85ff2af2f5c79e6`.
- The sixth pre-registration is [docs/benchmark/upstream/r1-public-prereg-v6.json](r1-public-prereg-v6.json)
  (2026-12-07, lead rulings 15:2xZ, 17:0xZ and 17:1xZ, the pre-measured-R1 change). Parity
  attempt 5 ran under v5 with the second sample and `assessParity` passed with all five tasks
  MATCH (#1181), so parity data exists under v5: v6 is a new file and v1 to v5 stay
  byte-identical. No R1 runs have happened under v4 or v5. v6 changes only `version`,
  `supersedes`, `amendment`, one appended `rulings` entry, `harness.provider.imageDigest` (the
  image that passed parity,
  `sha256:cdba5103b20057d151949488b5046c1d13176130a1d08251dd1d1be07e475526`, attempt 5's fleet
  stamp), the new `harness.recordingUpdate` (the recording updater `off` for the R1 setup probe
  and the live runner, #1177; patch item 7 above), one sentence appended to
  `agentRunner.modifications`, `parity.status` (attempt 5 and its records' SHA-256) and
  `leadRulingPending`, now empty (parity-reference-run cleared). From v6 `preregProblems`
  refuses any other image digest (`IMAGE_DIGEST_NOT_PARITY_IMAGE`) and a missing or other
  recording mode (`RECORDING_UPDATE_NOT_OFF`); the evidence driver's stamp check
  (`scripts/r1-stamp-check.ts`) refuses a stamp without `recordingUpdate: "off"` (exit 29) and a
  desktop ledger on any other digest (exit 30). Its canonical SHA-256 is
  `ee9d6f2d9a8be537f3b96bfc12e1e333d551a8e3d68b440a6fa27f06a8e6acd1`.
- The current pre-registration, the final one, is
  [docs/benchmark/upstream/r1-public-prereg-v7.json](r1-public-prereg-v7.json) (2026-12-08,
  #1186; lead rulings 2026-12-07 18:3xZ, 2026-12-08 02:2xZ, 2026-12-08 07:18Z and 10:38Z).
  It is a new file and v6 stays byte-identical. No R1 run data exists under v6.
  v7 sets `status` to `frozen`; makes `harness.recordingUpdate` exactly `"off"`, with v6's sentence
  moved unchanged to `harness.recordingUpdateReason`; adds `harness.runner` (the Linux R1 runner,
  #1190: its image and wrapper, the three docker security options, never `--privileged`, and the
  run stamp's `runnerHost` required for arm (c), Linux with user namespaces allowed); adds
  `harness.driverRefusals` (explicitly stating that on exit 30 `IMAGE_DIGEST_NOT_REGISTERED` and
  other stamp refusals `scripts/r1-evidence-drive.sh` writes no `RECORD.md` line and logs
  `REFUSED` to `drive-logs/<run id>/progress.log`, and that the scorecard and analysis count those
  `REFUSED` lines as refusals); appends one sentence each to `agentRunner.modifications` and
  `actionLayer.assertion` and rewrites `gateInterception.how` for arm (b)'s document capture and
  seed seal (#1195); adds `gateEvidence` (the document capture, the seed seal with
  `SEED_NOT_SEALED` a harness fault, the gate inputs, decision rule version 2, the spec file and
  setup-path source by SHA-256 with the path corrections, the 4 path-unsupported tasks answered
  `uncertain`, the R1 reader module SHA-256 digests depending on #1200, and the pinned route
  module, DONE hook, patched runner and import-surface digests) and `armBSplit` (pinned from PR
  #1200's real-file measurement rather than derived from the spec file alone: 30 `decidable`
  tasks, the 32 path-supported reader-accepted tasks (of 33 reader-accepted) less `0f84bef9` and
  less `0e47de2a`; 21 path-supported `uncertainOnRealFiles` tasks with per-reason breakdown in
  `uncertainOnRealFilesByReason`, 20 refused by a reader and `0e47de2a`, which the real-file
  re-measure at `d885cdc7` (PR #1198 comment 7530534136) found refuted by `docxSeedDiff` on every
  valid LibreOffice 7.3 save (`DOCX_SEED_DIFF_CHANGED`: its verdict is `refuted`, not
  `uncertain`, a known false refute, so the group's verdict counts include `refuted`; in arm (b)
  both mean a DONE is never accepted; outer-loop ruling 2026-12-08 about 21:13Z: decidable = 30,
  no HYPERLINK normalisation fix before R1); 60 `uncertain`-by-design tasks; 3 path-unsupported tasks with
  checks in their own `unsupported` line until the fleet provider is re-pinned; and 3
  `profileFamily` tasks, `0f84bef9`, `2cd43775` and `ef9d12bd`, reported separately and counted
  in no denominator. That group is the close-and-restart set: every task whose capture target in
  `myco_document_targets.py` is `PROFILE`, so its DONE capture closes LibreOffice and reopens
  Impress. On `0f84bef9` the reopen loses the task's open document
  (`armBSplit.profileFamilyReason`, round 2 of PR #1198). It also appends five `rulings` entries:
  v7's own, and, in the final data commit, the outer-loop rulings of 2026-12-08 about 18:05Z (host
  arms) and about 20:2xZ (re-measure on real files at the frozen head), the `0e47de2a` move, and
  the outer-loop ruling of about 21:13Z confirming it. From v7 `preregProblems` compares the recording mode exactly (`RECORDING_UPDATE_NOT_OFF`
  on a prefix), refuses another runner registration (`RUNNER_NOT_REGISTERED`), missing driver
  refusal registration (`DRIVER_REFUSALS_NOT_REGISTERED`), other gate digests than `pins.ts`
  (`GATE_PINS_NOT_REGISTERED`), another decision rule or reader-module pin
  (`GATE_EVIDENCE_NOT_REGISTERED`) and groups that do not partition the subset, keep a
  path-unsupported task in `decidable`, or drop the `profileFamily` denominator exclusion or
  real-file reasons (`ARM_B_SPLIT_NOT_REGISTERED`); the grader refuses an arm-(c) run without a
  Linux `runnerHost` with user namespaces allowed (`RUN_STAMP_RUNNER_HOST_MISSING`,
  `RUN_STAMP_RUNNER_HOST_NOT_LINUX`, `RUN_STAMP_RUNNER_USERNS_BLOCKED`); the runner image
  digest binds runner trials (arm (c), and any arm launched in the runner): the driver seals the
  digest docker resolved in the stamp's `runnerImageDigest`, and the stamp check refuses a
  missing field, arm (c) off the runner, or any digest other than
  `harness.runner.runnerImageDigest` (exit 33, `RUNNER_IMAGE_DIGEST_NOT_REGISTERED`, registered
  in `harness.driverRefusals.exit33Code`). Host arms (a) and (b) are bound to a proven host
  launch instead (round 3 of PR #1198): `null` passes only with `runnerHost.container` `false`
  (`runnerLaunchProblems`), the driver passes the check its own result (the digest it resolved,
  or `host`) and a mismatch refuses, and the runner entrypoint, `r1-runner-docker.sh … launch`
  and an in-container launcher refuse a launch without `--runner-image-digest`
  (`RUNNER_IMAGE_DIGEST_REQUIRED`). `gradeR1Run` applies the launch binding to every run and the
  registration check when given the digest; the plumbing check gives it v7's; and `analyzePublicR1`
  emits `armBSplit` (with `profileFamily`-free `denominators`) and `driverRefusals` (counted from
  `progress.log` `REFUSED` lines) on every verdict. **`harness.runner.runnerImageDigest` was the
  placeholder `PENDING_REBUILD_FROM_MAIN`** until the runner image was built, and is now
  `sha256:7d3287254ad3f9c8a2bfa3f553c4092163e5a969ec26d94ab021d69a758e0249`, the image
  `127.0.0.1:55097/myco-r1-runner@sha256:7d3287254ad3f9c8a2bfa3f553c4092163e5a969ec26d94ab021d69a758e0249`
  built on 2026-12-08 from PR #1198's commit `d885cdc7` (`git archive` of that commit, built with
  `src/benchmark/upstream/runner/Dockerfile`), not from main after the merge. The commit that
  filled it changes only `docs/` and `test/` files, so the image's executed files are identical
  to the merged code; `test/benchmark/upstream-prereg.test.ts` checks every path the image
  executes is identical between `d885cdc7` and the registering commit. Run the plumbing check and
  the analysis from the host checkout, never inside the image: its copy of v7 is the stale
  `d885cdc7` one. `gateEvidence.readerModules` holds the reader digests of main `bdb35eba`: #1200's
  merged readers (identical to its measured head `3b4f6555`), with the 5 that #1204 then changed
  (`docx-document`, `osworld-instruction`, `osworld-seed-diff`, `pptx-document`,
  `xlsx-structure`) refreshed in round 3 of PR #1198. While a record's runner digest is the
  placeholder, `preregProblems` refuses it as frozen (`RUNNER_IMAGE_DIGEST_PENDING`) and the
  stamp check refuses every runner trial (exit 33), so nothing counts under it. Its canonical
  SHA-256, with the filled runner digest, the 30/21/60/3/3 split and main `bdb35eba`'s reader
  digests (final data commit of PR #1198), is
  `1b0192aab15123952e20a97bdc96c2914c4cfd8dc27311c0f962c959fe6a539f` (with the placeholder, at
  round 3, it was `a393711869809004a7e5a0f90d5e3afa04b96a5e841b92d2c84faea501390238`).
- `wrap_agent` binds it to this one trial (task id, run id) with the evidence root taken from
  this trial's own gate command: its one `--evidence-root <absolute dir>`, after `{taskId}` and
  `{runId}` are filled in. A gate command without exactly one absolute `--evidence-root`, or
  arm (b) without a profile source, never starts an episode. A root with a `.` or `..` segment
  is refused too (`EVIDENCE_ROOT_NOT_PLAIN`; the capture also refuses one at bind): the gate
  resolves its root lexically and the OS would resolve those segments after links, so the two
  could name different folders. So the capture writes exactly where that trial's gate reads.
- `DoneGate` refuses arm `gate-before-done` without a capture, and any other arm with one. On
  every DONE it calls the capture with the trial's ids. A confirmed save prompt at the close
  deadline refutes the claim locally. A completed capture goes to the gate.

**How it reads.** The provider's `read_guest_file` runs `docker cp <container>:<path> -` on the
desktop's own container (the one the provider started for this trial). The docker daemon reads
the container's filesystem, so no guest process is asked for the bytes: not the agent's, not
OSWorld's controller server, not the evaluator's getters. A link in the guest is copied as a
link, never followed. The output is bounded (the gate's 16 MiB state-file limit plus archive
headers); a larger copy is cut off at once. docker runs in its own process group, and both of
its pipes are read together, without blocking, against one deadline (`COPY_TIMEOUT_S`, 120 s).
On the cut-off or the deadline the read stops, the whole group is killed and the pipe ends are
closed, so a child process that still holds a pipe open, even one that left the group, cannot
keep the capture waiting. Each pipe is read to its own end, so an early end on one never cuts
the other short. A docker that closes both pipes but does not exit is waited for only until the
same deadline, then its group is killed. A copy past the deadline is reported as code -9, a
harness fault.

**What one capture does.** It checks the call names its trial, makes
`<runId>/osworld/libreoffice` under the evidence root (refusing a link or a non-directory on the
way), removes any copy already there and its own temporary files left by a crashed earlier
episode of the same run id (only regular files named `.registrymodifications.xcu.<seq>.tmp`;
a link, a directory or any other name is left alone and never followed), reads the guest's
`/home/user/.config/libreoffice/4/user/registrymodifications.xcu`, and writes a present profile
atomically (temporary file, fsync, rename, fsync of the directory).

| The desktop's profile at this DONE | Copy | The gate |
|---|---|---|
| a regular file within the limit | its bytes | decides from them: `verified`, `refuted` or `uncertain` |
| no such file | none | `uncertain` STATE_MISSING |
| a link, a directory, another file type, over the limit | none | `uncertain` STATE_MISSING |
| a copy from an earlier DONE or episode, or planted, at the evidence path | removed before the read | judges only this DONE's state |

**Harness faults, never agent outcomes.** Each of these raises `CaptureFault` (a code); the hook
turns it into `StateNotCaptured`, which ends the episode with no gate call, no decision and no
result, like `DecisionNotRecorded`: no started desktop, docker failing, a docker copy killed at
the deadline, docker saying the file is missing while not reporting the desktop running (or
while `docker inspect` itself fails), an archive that is not the one file asked for,
an answer outside the provider's closed shape, a call naming another trial, a link or a file in
the evidence path, a copy that cannot be removed, a write that fails (at the temporary file's
open, or after it: write, fsync, rename or the folder's fsync; the temporary file is removed).

**Integrity.** The evidence root is on the host; the agent acts only inside its desktop and
cannot write there. The gate still reads only through its own evidence reader (no link below the
root, the descriptor bound to the path) and is still bound to one trial. The capture imports
only the standard library and shares no code with the gate, its oracle, the hook or the grader;
the gate and the grader do not name it.

**Tests** (`test/benchmark/osworld-profile-capture.test.ts`, fakes only): the real provider read,
the real capture built by the patch's own `profile=` expression, the real hook and the real
`myco-gate mcp` with `src/gate/osworld-tasks.json`, against fake desktops behind a fake `docker
cp`. The gate decides `verified` and `refuted` from the captured state on both tasks; missing, a
link and a directory are STATE_MISSING; each DONE judges its own state; a stale copy is never
judged; two interleaved trials each decide from their own desktop; every capture fault is
`StateNotCaptured` with no gate call, no decision and nothing reaching `env.step` (among them a
rename that fails after the temporary file was written, which leaves no temporary file, and
`docker inspect` failing after docker cp said "missing"); a crashed episode's temporary files
are removed and nothing else is; the agent's feedback is codes only; the profile source reaches
nothing of the environment. The default docker runner is driven against a fake `docker`: an
oversized copy is cut off at once, and a docker that never exits, with a child outside its
process group holding stdout open, is killed at the deadline (lowered to 1 s in the check):
code -9, then `GUEST_COPY_FAILED` through `read_guest_file`, in seconds. A child the fake leaves
inside docker's process group is gone once the runner returns, after the cut-off and after the
deadline. stderr closed first and stdout written a second later returns every byte; stdout
closed first and docker's "missing" text a second later is still read. A docker that closes both
pipes and sleeps on is killed at the deadline (-9). Mutants:
`scripts/osworld-capture-mutation-proof.sh`.

**Staging the modules for a launch (#1096 F1).** The patched runner imports
`myco_profile_capture` at the top of the file, so it is needed in every arm, not only arm (b):
a launch that does not stage it fails at import, a harness fault before any episode. The
launcher (`src/benchmark/upstream/launch.ts`) stages its fixed `STAGED_MODULES`
(`myco_fleet_provider.py`, `hf_asset_pin.py`) and the caller's `extraModules`. The operator
command passes the following files as `extraModules`:

- `src/gate-hooks/osworld/myco_done_gate.py`
- `src/osworld-route/myco_claude_code_agent.py`
- `src/osworld-route/myco_impress_setup.py` (#1145)
- `src/osworld-route/myco_osworld_shim.py` (imported by the route)
- `src/osworld-route/myco_run_record.py` (imported by the route)
- `src/osworld-route/myco_profile_capture.py` (#1092)

**The extra modules are pinned by SHA-256 (#1103)** in `src/benchmark/upstream/pins.ts`. Re-pin one
whenever it changes: `sha256Hex` (or `sha256sum`) of the committed file;
`test/benchmark/upstream-r1-grade.test.ts` recomputes every pin from the repo.
- The route, setup and capture modules are pinned by path in `OSWORLD_ROUTE_MODULES`.
- The DONE hook is pinned **by digest only**, in `OSWORLD_DONE_HOOK_SHA256`. Nothing under
  `src/benchmark/upstream` spells the hook's path or module name: the R1 grader stays
  independent of the gate and names no gate-side module
  (`test/benchmark/independence.test.ts`). The grader and the plumbing check report it under
  the neutral label `done-hook` (`r1-grade.ts` `DONE_HOOK`).
- The launcher refuses a route or capture module whose bytes are not at its pin
  (`MODULE_NOT_AT_PIN:<name>`). Beyond those modules it accepts exactly one further `myco_*.py`
  module, the DONE hook, and only at the hook's digest (`MODULE_NOT_AT_PIN:done-hook`
  otherwise). A second further module is `EXTRA_MODULE_NOT_PINNED:<name>`, even at the
  hook's digest. It refuses before it writes or starts anything.
- `gradeR1Run` and the plumbing check take the expected digests from the pins only. Neither
  the caller nor the run stamp supplies one: `gradeR1Run` takes no module digests.
  - A route or capture module at another digest is `IMPORT_STAGED_MODIFIED:<name>`; one not
    staged is `IMPORT_STAGED_MISSING:<name>`.
  - Exactly one further `myco_*.py` staged module must be at the hook's digest. A lone further
    module at another digest is `IMPORT_STAGED_MODIFIED:done-hook`; none at the hook's digest
    is `IMPORT_STAGED_MISSING:done-hook`; every other further module is
    `IMPORT_STAGED_UNEXPECTED:<name>`. The hook is matched by digest, not by name.

**Close before copy (#1122).** LibreOffice keeps some settings in memory and writes them to the
profile only when it shuts down: the 2026-12-03/04 plumbing trial's DONE-time copy was a valid
profile with no `/org.openoffice.Office.Impress/MultiPaneGUI` entry, although the agent had
changed View > Slide Pane, so every gate decision was `uncertain`. OSWorld at the pin reads an
application's persisted state after closing it, with its `close_window` setup step: the
controller server's `/setup/close_window` (`desktop_env/server/main.py`), which runs `wmctrl -c`,
the window manager's close request that a title bar's close button sends. Neither R1 Impress task
has a postconfig, so the capture does the same itself, on every DONE, through the provider's
`desktop_call` only (`src/osworld-route/myco_profile_capture.py`):

1. It checks every `soffice.bin` process state through `/execute`. A zombie has already exited
   (#1139). With no live process, it copies the final profile without closing or reopening Impress.
2. Otherwise it sends `close_window` for every window whose title names LibreOffice
   (`{"window_name": "LibreOffice", "strict": false, "by_class": false}`), again on each 0.5 s
   poll while `soffice.bin` runs, and waits at most `CLOSE_TIMEOUT_S` (30 s) for the process to
   exit. Only then is the profile copied.
3. At the close deadline, the provider's fixed probe looks for LibreOffice's visible modal
   with Save, Don't Save and Cancel in a session with a single Impress frame. The two pinned
   tasks start a fresh desktop and launch Impress with no pre-existing document. A confirmed
   save prompt therefore refutes the agent's DONE under [lead ruling 7425019348](https://github.com/kodingcills/Myco/pull/1128#issuecomment-7425019348).
   The hook records `refuted`, `accepted: false` and `IMPRESS_UNSAVED_CLOSE_TIMEOUT`, then
   sends WAIT. It leaves the prompt for the agent to resolve, without copying the profile,
   reopening Impress or asking the oracle.
4. Other faults raise `CaptureFault`, so the hook ends the episode as a harness fault
   (`StateNotCaptured`) before the gate is asked, never an agent outcome or a verdict:
   `CLOSE_TIMEOUT` (still running after 30 s without a confirmed Impress save prompt),
   `CLOSE_REQUEST_FAILED` (the server refuses the close),
   `SERVER_UNREACHABLE` (no answer, or the provider fails), `SERVER_ANSWER_INVALID`,
   `PROFILE_MISSING_AFTER_CLOSE` (LibreOffice closed, yet no profile), `REOPEN_REQUEST_FAILED`
   and `REOPEN_TIMEOUT` (below).
5. After a successful close and copy it reopens Impress through `/setup/launch` with the tasks' own launch command
   (`["libreoffice", "--impress"]`, the `launch` step of both R1 Impress tasks at the pin) and
   waits at most `REOPEN_TIMEOUT_S` (60 s) for a window titled "LibreOffice Impress". The server
   must start it: only the server's environment holds the desktop's session D-Bus, without
   which LibreOffice's UI is not on the accessibility bus.

Why reopen. Every DONE in arm `gate-before-done` is judged, and either way the episode needs
Impress back: a refused DONE hands the agent its next turn, which it cannot use with Impress
closed, and an accepted DONE goes to OSWorld's evaluation, which for `ef9d12bd` reads the live
accessibility tree of Impress. Impress reopens from the profile it just wrote, so the settings
the R1 Impress tasks are about (the slide pane, auto-save) are as the agent left them. A
document opens new and untitled, as the task's own launch step opened it. Arms `no-gate` and
`self-check` take no capture, so they never close
Impress. The acceptance test scripts a slide-pane change that the fake LibreOffice writes only
as it exits; the copy holds the `MultiPaneGUI` entry, and the order is close, exit, copy,
reopen, gate: the reopen happens inside the capture, so Impress is back before the gate is
asked (`test/benchmark/osworld-profile-capture.test.ts`, "#1122").

**Known limits.**
- The capture runs inside the DONE's turn and counts against the shared wall clock (one `docker
  cp` of a small file; a hung docker is killed after 120 s, then a harness fault). With
  LibreOffice running, the close and reopen use 30 s and 60 s polling deadlines. A close
  timeout adds at most one controller request for the save-prompt probe.
- The save-prompt probe is tested only against fakes (#1128 N3 round 2):
  `test/benchmark/osworld_close_outcome_check.py`, run in CI by
  `test/benchmark/osworld-profile-capture.test.ts`, sends every call through the provider's
  `desktop_call`, runs the committed `SAVE_PROMPT_SCRIPT` against fake `pyatspi` trees and
  checks that failing or ambiguous probes stay `CLOSE_TIMEOUT` with no gate call. Whether the
  probe sees Impress's real save dialog on a fleet desktop has not been run and stays on the
  plumbing-rerun checklist.
- Only arm `gate-before-done` closes and reopens LibreOffice at a DONE. On a task that OSWorld
  grades from a file the agent saved, or from the profile, the flush can differ from the other
  arms (a follow-up for the arms' parity).
- The guest path is the fleet image's profile for user `user`; another image needs that path
  changed.
- Not built or run against a real fleet desktop yet: the plumbing trial is the first real run.
