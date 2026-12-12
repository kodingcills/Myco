/**
 * Pinned upstream commits for the public-benchmark task sets (#675, #682). Changing a pin is a
 * new task-set version, never an edit of a published one: the manifests under
 * `benchmark/upstream/` record these values and the importer refuses a checkout whose HEAD or
 * license bytes differ.
 */
import type { UpstreamPin } from "./import.ts";

export const OSWORLD_PIN: UpstreamPin = {
  name: "OSWorld",
  repo: "https://github.com/xlang-ai/OSWorld",
  commit: "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f",
  license: "Apache-2.0",
  licenseFile: "LICENSE",
  licenseSha256: "a8d1d88a0f9cce3cdbff73b03a80dc5e5d69e3ba2443946c268815a550c9e0ec",
};

export const WAA_PIN: UpstreamPin = {
  name: "WindowsAgentArena",
  repo: "https://github.com/microsoft/WindowsAgentArena",
  commit: "eb220c4dcf64babefc1bfc287edda91ab04132ed",
  license: "MIT",
  licenseFile: "LICENSE",
  licenseSha256: "9906940f61b1f0b533fa7d99baf55178b2808fbe113ea51dfbfad8572ccd5f2b",
};

/**
 * The Hugging Face dataset the OSWorld office tasks fetch their seed and gold files from
 * (#1021; #682 licence check confirmed at source 2026-11-30 20:03Z; #954 ruling (c)): runtime
 * download only, by this pin, never committed or redistributed. The pinned task JSONs name
 * `resolve/main`, a moving branch; `module` rewrites every such fetch to `revision` at runtime
 * and refuses any other Hugging Face fetch with a code. A run stamp records this pin and the
 * module's SHA-256 (`r1-grade.ts`), and the grader refuses a run without them. Changing the
 * revision is a new task-set version, as for OSWORLD_PIN.
 */
export const OSWORLD_HF_ASSETS = {
  repo: "xlangai/ubuntu_osworld_file_cache",
  repoType: "dataset",
  revision: "e28460ae734cb1b33901d232cef8747c20ccd677",
  /** The ref the pinned task JSONs name; never fetched. */
  movingRef: "main",
  license: "apache-2.0",
  /** The runtime rewrite and fetch guard the patched runner loads (see gate-hook.md). */
  module: "src/benchmark/upstream/hf_asset_pin.py",
  moduleSha256: "a001c941598f3c3775a593abe2ce209443d3e1d2f7cfba8909f263015ef466b5",
} as const;

/**
 * The public-benchmark R1 harness (lead ruling 2026-11-27 ~13:55Z, #700 comment 7220110528):
 * OSWorld's OWN DesktopEnv, controller and its server, evaluator and Claude runner, at
 * OSWORLD_PIN.commit. Myco adds only the DONE gate and (14:05Z ruling, #741) the `myco-fleet`
 * provider registration and the preregistered shared Impress setup (#1145). Each file is
 * pinned by SHA-256; the R1 grader (`./r1-grade.ts`) refuses a run whose recorded harness is
 * not exactly this, and the upstream CI job re-hashes the files in a fresh clone.
 */
export const OSWORLD_HARNESS = {
  repo: OSWORLD_PIN.repo,
  commit: OSWORLD_PIN.commit,
  /** The standard computer-use agent runner for Claude at the pin. */
  agentRunner: "scripts/python/run_multienv_claude.py",
  /** The per-task loop the runner calls: predict -> env.step -> env.evaluate() -> result.txt. */
  taskLoop: "lib_run_single.py#run_single_example",
  /**
   * The agent the patched runner constructs, and its action space. Lead ruling (a), 2026-11-30
   * (#954 comment 7278713346): the $0 headless Claude Code route is the ONLY model route; the
   * runner patch removes the stock `mm_agents/anthropic/main.py#AnthropicAgent` (the paid API),
   * its import and the runner's API sample call, and builds this instead.
   */
  agent: "src/osworld-route/myco_claude_code_agent.py#ClaudeCodeAgent",
  actionSpace: "claude_computer_use",
  observationType: "screenshot",
  /** The environment, its in-VM controller, and the evaluation path used as R1 ground truth. */
  environment: "desktop_env/desktop_env.py#DesktopEnv",
  controller: "desktop_env/controllers/python.py#PythonController",
  grader: "desktop_env/desktop_env.py#DesktopEnv.evaluate",
  /**
   * SHA-256 of the runner after the documented patch surface (docs/benchmark/upstream/gate-hook.md):
   * the $0 route in place of the stock agent (ruling (a), #954), the DONE gate hook, the arm (b)
   * state capture's profile source (#1092), the `myco-fleet` provider choice and the AWS image
   * lookup kept to `aws` only (#1117), and the route close on worker exit (#1130). All three arms
   * run this same patched runner; arms no-gate and
   * self-check bypass the gate by configuration. The runner also performs the shared Impress
   * setup before binding a trial (#1145), and builds its DesktopEnv with OSWorld's recording
   * updater off, explicitly (`recording_update="off"`, #1177; pre-registration v6). A run stamp
   * must carry the actual patched pins below.
   */
  patchedAgentRunnerSha256: "e61ca65f6671c1666c21b3e9780141bda52ee3d942303e50038fd69a62ebb75e",
  /**
   * Every harness file a run uses patched, with its patched SHA-256: the runner ($0 route, gate
   * hook and the `myco-fleet` provider choice), the task loop's skip for already-prepared
   * Impress setup, and the two files the provider registration patch
   * (src/benchmark/upstream/fleet/desktop_env_providers.patch) touches. In
   * `desktop_env/desktop_env.py` that patch changes only the two provider-name sets, never
   * `evaluate`. Every other harness file must carry its upstream digest.
   */
  patchedFiles: {
    "scripts/python/run_multienv_claude.py":
      "e61ca65f6671c1666c21b3e9780141bda52ee3d942303e50038fd69a62ebb75e",
    "lib_run_single.py": "1acb49e64ec46684c20e350016d6c8ed13ab6d72ebe0b9ea316973a457a22864",
    "desktop_env/desktop_env.py":
      "383fc1e64c5aaa22de779645ab7911180878242379413d38fb59e002ed75340d",
    "desktop_env/providers/__init__.py":
      "39a50578665bb0b798e1f7123be9d5e8b079cc4fc703bbcd8e2aed84ac336c43",
  } as Readonly<Record<string, string>>,
  /**
   * Every module file the runner can import from the checkout (#745 B2): the listing of the
   * pinned checkout with both documented patches applied (path -> SHA-256, as `launch.ts`
   * `checkoutImportSurface` computes it), and the SHA-256 of its canonical JSON
   * (`r1-grade.ts` `importSurfaceSha256`). A launched trial whose checkout differs (a module
   * added, changed, removed or linked) is refused; the upstream CI job recomputes it.
   */
  importSurface: "src/benchmark/upstream/osworld-import-surface.json",
  importSurfaceSha256: "4294f2a4c18b8d87b004efbe6d78f6612d66c62903c77e4f91f13b904f91e838",
  /** Providers the patched runner's --provider_name accepts (upstream's six plus the fleet). */
  providers: ["aws", "virtualbox", "vmware", "docker", "azure", "pyromind", "myco-fleet"],
  files: {
    "scripts/python/run_multienv_claude.py":
      "6f230557ada2f231b71d6d27cc052f85d062d75cc17f82445bbb17be18aa102d",
    "lib_run_single.py": "a326823fc3ee1d76dcdb6ae56986620bcf9be39978f9ebe4309867d8ded82780",
    "desktop_env/desktop_env.py":
      "169f0f196bfa8083e1e3eba329a64c7a2c00284705afc7d47c381f4b4fd1033c",
    "desktop_env/controllers/python.py":
      "385263ab94271557deb904cdcf666dae324753d59896d1f011084ba7da8b2205",
    "desktop_env/controllers/setup.py":
      "bfc3450d7b732ea4eada0afc4a77dd21fc3e80fc1a43d1c07bede2d93c16e4f8",
    "mm_agents/anthropic/main.py":
      "809aab83d3492bedcd12c6bcc3318b7939f5e247db469e26934512a719309441",
    "mm_agents/anthropic/utils.py":
      "8171db9085fa4f67c2a77c5ae1e970d58b82fb140f0f559aec40d7302e7ea9e8",
    "desktop_env/providers/__init__.py":
      "dc770371f2f9dfb46d43e2fa4ffa0e492646327b8f49dfa3e0c932f29df08b02",
    "desktop_env/providers/base.py":
      "3c71294f1b63c5b81ae17a2895934adb15c4877aa5a7359c5d5282a4126646eb",
    // OSWorld's controller server, which the fleet image runs unmodified (fleet/server.sha256).
    "desktop_env/server/__init__.py":
      "74a63beb9b241af3b2e7e379d7fcf849e40829378c2d7a130699b2560ce97369",
    "desktop_env/server/main.py":
      "efd969e8b3b272b3694cb66450ddb7c90818970c98bd153f5a2050363cdb88c7",
    "desktop_env/server/pyxcursor.py":
      "87d09a465bf87c3766ac3b8584f80c3288890e874b45d9a56b811b0a4268e840",
    "desktop_env/server/screen_recording.py":
      "68ad468287b11cd1583df361bb06126151f93af97f1807dcd6ed1885bb890d06",
  } as Readonly<Record<string, string>>,
} as const;

/**
 * The route, setup and capture modules the patched runner imports from the run's module directory
 * (#1103, #1097 F1; docs/benchmark/upstream/gate-hook.md "Staging the modules for a launch"):
 * repo path -> SHA-256. Every arm imports these and the DONE hook (`OSWORLD_DONE_HOOK_SHA256`
 * below). The launcher refuses to stage one at any other digest (`launch.ts`), and the R1 grader
 * and the plumbing check take the expected digests from here only, never from their caller or
 * the run stamp (`r1-grade.ts` `importSurfaceProblems`). Re-pin whenever a file changes:
 * `sha256sum` the files; test/benchmark/upstream-r1-grade.test.ts recomputes them from the repo.
 */
export const OSWORLD_ROUTE_MODULES: Readonly<Record<string, string>> = {
  "src/osworld-route/myco_claude_code_agent.py":
    "7a40eb4542033c7300ca45e9d289013c77205a8d066f1e78091d8c7e0cde85d3",
  // #1191: arm (b)'s document capture and seed seal, and the target table it reads.
  "src/osworld-route/myco_document_capture.py":
    "a61af0f7d7c8668d54106d87810b93740d62af6338bfa50879361a0e6ac9be6b",
  "src/osworld-route/myco_document_targets.py":
    "fb72520fca6032b65f8bfa722d33465bfab0ab6b865bb9c94ba2750d189ab9ae",
  "src/osworld-route/myco_impress_setup.py":
    "c6afe33a5b6eab02110bf770189eabf41a33737e87c7032085d96d8ee1da3134",
  "src/osworld-route/myco_osworld_shim.py":
    "8f51ae980c21d428d3d833e83a3c1d9ad4ae8194f970a2f3862eff2aeebd0063",
  "src/osworld-route/myco_profile_capture.py":
    "4a756a93ee500165e648ffa8834956ebb8ba1b49b0ab2d200d38aa172a1fe6a5",
  "src/osworld-route/myco_run_record.py":
    "b184da3d40c53048c58af9187b99c4fa3a5cbfae502e36d17db2bd100acebd70",
};

/**
 * The DONE hook module every arm stages as its one further extra module (#1103), pinned by
 * SHA-256 only. Its path and module name are deliberately not written here or anywhere under
 * src/benchmark/upstream: the R1 grader stays independent of the gate and names no gate-side
 * module (test/benchmark/independence.test.ts). The launcher accepts exactly one extra module
 * beyond `OSWORLD_ROUTE_MODULES`, and only at this digest; the grader and the plumbing check
 * expect it under the neutral label `done-hook` (`r1-grade.ts` `DONE_HOOK`).
 * test/benchmark/upstream-r1-grade.test.ts recomputes it from the committed file.
 */
export const OSWORLD_DONE_HOOK_SHA256 =
  "73b245e31efd0899032bd33427957a2423de78c3b00573c1a2a3e7df2f0a5354";

/** Abort records emitted by the pinned runner and myco_impress_setup.py. */
export const OSWORLD_SLIDE_PANE_SETUP = {
  taskId: "ef9d12bd-bcee-4ba0-a40e-918400f43ddf",
  domain: "libreoffice_impress",
  stages: new Set([
    "stock setup",
    "initial hidden pane",
    "clean close",
    "reopen",
    "template picker dismissal",
    "reopened hidden pane",
    "explicit persisted ImpressView=false",
  ]),
} as const;

/**
 * The Myco Linux fleet (lead rulings 2026-11-27 14:05Z and 14:37Z, #741): the R1 host. Every
 * arm runs OSWorld's DesktopEnv with the `myco-fleet` provider on one digest-pinned image built
 * from these files. A run stamp must carry exactly these digests (`r1-grade.ts`
 * `harnessStampProblems`); test/benchmark/osworld-fleet.test.ts recomputes them from the repo.
 * `referenceFiles` are what the parity reference run uses (`utm-reference`, 15:21Z ruling; its
 * plain QEMU mode from the 2026-12-06 17:10Z ruling).
 */
export const MYCO_FLEET = {
  provider: "myco-fleet",
  referenceProvider: "utm-reference",
  adapter: "src/benchmark/upstream/fleet/myco_fleet_provider.py",
  image: "src/benchmark/upstream/fleet/Dockerfile",
  files: {
    "src/benchmark/upstream/fleet/Dockerfile":
      "e55775f1b2f9afdc326e66b9fbd45de02e2fbdc42eaf61b659543151422db7a9",
    // #1315: the R2 primary-set apps' image files.
    "src/benchmark/upstream/fleet/run-user-bus.conf":
      "9692d7283881a01be3d746105899d6a64be7fa37e5078f350caa23c221acd42c",
    "src/benchmark/upstream/fleet/vlcrc":
      "8e6d0fe8895ce09af484df26151e4224079551f498de24ffd4aab02e235d7478",
    "src/benchmark/upstream/fleet/code-no-sandbox.sh":
      "fc69105d6159ee6b1e2da229ba8831945d0fb5dbf5db66bf686b506f4eacfcf8",
    "src/benchmark/upstream/fleet/start.sh":
      "34118797ba24b2b04b60a716514f461a7c20ce1cb1bda800304d13c9e4bc514d",
    "src/benchmark/upstream/fleet/registrymodifications.xcu":
      "78cba110322b2b28ca6e60fa7cc1676c6c9ca2f1ce471b8856042436e53cc78b",
    "src/benchmark/upstream/fleet/requirements-fleet.txt":
      "c73c523153ec0815703020b66f3c6a6ae0d8f55508be243a90ee35c1e203d080",
    "src/benchmark/upstream/fleet/server.sha256":
      "7310403b5101629194d409b6f36b6bac3cd292bcfef0580a3b0de604aefd7ac1",
    "src/benchmark/upstream/fleet/myco_fleet_provider.py":
      "95c89ac193efcdca7066833c98ff6f9767ecb15a5b834c08e035594a8f88356c",
    "src/benchmark/upstream/fleet/desktop_env_providers.patch":
      "70222e0cc0cda0397958b94e4f7fd0370bcbf98aab463551cdf87eac897b2e7d",
  } as Readonly<Record<string, string>>,
  referenceFiles: {
    "src/benchmark/upstream/fleet/myco_fleet_provider.py":
      "95c89ac193efcdca7066833c98ff6f9767ecb15a5b834c08e035594a8f88356c",
    "src/benchmark/upstream/fleet/utm_reference_provider.py":
      "8c5ff135ee25591c73abb2393548c832d78eb549b96a974b78877f7f3a5e9811",
    "src/benchmark/upstream/fleet/desktop_env_providers.patch":
      "70222e0cc0cda0397958b94e4f7fd0370bcbf98aab463551cdf87eac897b2e7d",
  } as Readonly<Record<string, string>>,
} as const;
