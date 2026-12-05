# macOS support plan (#904)

> **Status: plan only, not a decision.** It changes no scope. Nothing here is built, bought
> or scheduled until Tiffany decides. The recommendation in §6 is marked as one.

Date: 2026-11-29. Every web source was read on that date (UTC). Repo claims cite
`file:line` at main **`516613f7`**. Licence and environment-provider questions are #900's
(fast-desktops Q5, draft PR #906); this plan cites that memo instead of repeating it.

**Labels.** Each claim is one of:

- **[ours]** something already in this repo;
- **[vendor]** a vendor's own documentation, README or licence text;
- **[interpretation]** this plan's reading, not a fact;
- **UNVERIFIED** not checked against a primary source. The reason is given each time.

**Sources this session could not reach.** `www.apple.com`, `support.apple.com`,
`docs.aws.amazon.com`, `aws.amazon.com`, `arxiv.org`, `huggingface.co`, `www.libreoffice.org`
and `www.scaleway.com` failed DNS resolution from this session. `developer.apple.com` and
`raw.githubusercontent.com` were reachable. GitHub sources below are cited at the default
branch as fetched on 2026-11-29, because the commit API was not available for those
repositories; a reviewer should pin them to a SHA.

---

## 0. What exists today

[ours] There is no macOS guest support. The host is a Mac that runs the Windows trial VM
under UTM. macOS appears only in host-side scripts:

- `scripts/vm-state.sh:56-60` asks UTM for VM state through `osascript`, and treats a TCC
  denial as "cannot tell", never as "stopped".
- `src/handoff/notifier.ts:8` and `:54` post a desktop notification through `osascript`,
  passing the message as an argv item.

[ours] The vision already places macOS: "Value is highest on Windows … Linux is the fleet
substrate; macOS is the developer machine" (`docs/product/vision.md:93`), and it names
"macOS licensing" as platform friction (`docs/product/vision.md:32`).

---

## 1. Guests

### 1.1 What the framework supports

All [vendor], Apple developer documentation (JSON at
`https://developer.apple.com/tutorials/data/documentation/virtualization/<page>.json`, field
`abstract`, plus `metadata.platforms`):

| Need | API | Abstract | Since |
|---|---|---|---|
| Run guests | Virtualization framework (`…/documentation/virtualization.json`) | "Create virtual machines and run macOS and Linux-based operating systems." | macOS 11.0 |
| macOS guest | `VZMacPlatformConfiguration` | "The platform configuration for booting macOS on Apple silicon." | macOS 12.0 |
| Install image | `VZMacOSRestoreImage` | "An object that describes a version of macOS to install on to a virtual machine." | macOS 12.0 |
| Installer | `VZMacOSInstaller` | "An object you use to install macOS on the specified virtual machine." | macOS 12.0 |
| Disk | `VZDiskImageStorageDeviceAttachment` | "A device that stores content in a disk image." | macOS 11.0 |
| Shared folder | `VZVirtioFileSystemDeviceConfiguration` | "An object that represents the configuration of a Virtio file system device." | macOS 12.0 |
| Save a running VM | `VZVirtualMachine.saveMachineStateTo(url:completionHandler:)` | "Saves the state of a VM." | macOS 14.0 |

Two consequences [interpretation]:

- **macOS guests need Apple silicon hosts.** No Windows guest is offered by the framework, so
  the Windows trial VM stays on QEMU/UTM as today.
- **Snapshot and restore.** Memory-state save and restore exist from macOS 14. #906 adds that
  restore fails when "The file contents are incompatible with the current configuration" and
  that "Not all configuration options can be safely saved and restored"
  (`docs/research/fast-desktops/q5-environment-provider-proposal.md:244-251` on #906's branch
  @ `7abf69d9`). A disk-level reset (copy a golden disk image per trial; APFS clones make
  that cheap) needs no save-state API at all. UNVERIFIED: APFS clone timing for a macOS guest
  disk was not measured.

### 1.2 Licence limits (cited from #900, not repeated)

#906 §4.3 (`q5-environment-provider-proposal.md:208-259` @ `7abf69d9`) quotes the macOS 27
licence clause (iii): up to "two (2) additional copies or instances … within virtual operating
system environments on each Apple-branded computer you own or control that is already
running the Apple Software, for purposes of: (a) software development; (b) testing during
software development; (c) using macOS Server; or (d) personal, non-commercial use." #906
marks that quotation UNVERIFIED against `www.apple.com` (quoted from Apple developer forum
thread 845455), and records an Apple DTS answer that the framework enforces the cap for
`VZMacPlatformConfiguration` guests only. This session could not reach `www.apple.com`
either, so the clause stays UNVERIFIED here. The leasing clause stays unread (UNVERIFIED).

What it means for Myco [interpretation, as in #906 line 253-258]: **at most two macOS
desktops per Mac, for development and testing.** That fits a developer running Myco on their
own Mac. It does not fit a fleet, and a hosted macOS product needs a lawyer's reading.

### 1.3 Cost per desktop

| Option | Desktops | Cost basis | Source |
|---|---|---|---|
| Own Mac (Apple silicon) | up to 2 macOS guests | hardware already owned; no per-hour fee | licence cap above |
| AWS EC2 Mac | 1 instance per Dedicated Host | billed per host, "released 24 hours after allocation" | macOSWorld's AWS guide, `instructions/configure_aws_env.md:53` (`github.com/showlab/macosworld`) [vendor, third party] |

- The 24-hour floor: macOSWorld's guide says pricing "would start the moment we click
  'Allocate'. To meet compliance requirements, the dedicated host could be released 24
  hours after allocation" (`configure_aws_env.md:53`). It also says a shutdown "occupies the
  dedicated host for approximately one hour" of cleanup (`:134`).
- **UNVERIFIED: the hourly price.** AWS pricing pages were unreachable. A search snippet
  cites a historical launch price, not a current rate, so no number is used here. The
  arithmetic that matters is structural: one desktop costs at least 24 host-hours per
  allocation, whatever the rate.
- [interpretation] Compare Linux desktops at cents per hour (#906 §5, line 44). macOS is the
  costliest desktop Myco could add, by a wide margin, unless it runs on a Mac someone
  already owns.

---

## 2. Perception and actuation

| Channel | API | Abstract / fact | Source |
|---|---|---|---|
| Accessibility tree | `AXUIElement.h`; trust check `AXIsProcessTrustedWithOptions(_:)` | "Returns whether the current process is a trusted accessibility client." (macOS 10.9) | `…/documentation/applicationservices/1459186-axisprocesstrustedwithoptions.json` [vendor] |
| Screenshots | ScreenCaptureKit; `SCScreenshotManager` | "Stream screen content and audio to your app with fine-grained control over what you capture." (macOS 12.3); `SCScreenshotManager`: "An instance for the capture of single frames from a stream." (macOS 14.0) | `…/documentation/screencapturekit.json`, `…/screencapturekit/scscreenshotmanager.json` [vendor] |
| Screen permission check | `CGPreflightScreenCaptureAccess()` | returns `Bool` (macOS 10.15) | `…/documentation/coregraphics/cgpreflightscreencaptureaccess().json` [vendor] |
| Pointer and keys | `CGEvent.post(tap:)` | "Posts a Quartz event into the event stream at a specified location." (macOS 10.4) | `…/documentation/coregraphics/cgevent/post(tap:).json` [vendor] |
| AppleScript | Apple events to scriptable apps | "A scriptable application is one that can be controlled by a script … responsive to interapplication messages, called Apple events" | AppleScript Language Guide, Introduction, "What Is AppleScript?" (`developer.apple.com/library/archive/documentation/AppleScript/Conceptual/AppleScriptLangGuide/introduction/ASLR_intro.html`) [vendor] |
| JXA | JavaScript over the same Apple events | "JavaScript for Automation provides the ability to use JavaScript for interapplication communication between apps in OS X." The page also says "This document is no longer being updated." | JXA Release Notes, Introduction (`developer.apple.com/library/archive/releasenotes/InterapplicationCommunication/RN-JavaScriptForAutomation/Articles/Introduction.html`) [vendor] |
| In-process scripts | `NSAppleScript` | "An object that provides the ability to load, compile, and execute scripts." (macOS 10.0) | `…/documentation/foundation/nsapplescript.json` [vendor] |

### 2.1 The macOS equivalent of the HCU actuator

Microsoft Hybrid Computer Use (HCU) already has a macOS backend; Myco does not need to write
one. [vendor] HCU `docs/PLATFORMS.md` (`github.com/microsoft/Hybrid-Computer-Use`, main):

- line 10: macOS backend is "Swift, AXUIElement, CoreGraphics, ScreenCaptureKit", requiring
  "macOS 14+, graphical login, Accessibility and Screen Recording consent";
- lines 3-4: "The public MCP surface is always `AX` and `GUI`. The binary selects its backend
  at compile time";
- lines 14-16: "the macOS provider [is evaluated] on MacAgentBench … the native macOS and
  Windows providers control a local desktop";
- lines 72-73: "Grant Accessibility and Screen Recording to the native provider. Launch from
  the signed-in user's session, not a headless service account";
- lines 97-100: "Some window and input operations use Apple's private SkyLight SPI … These
  interfaces are not a public compatibility contract and can change between macOS releases."

[ours] The repo already treats HCU as the design reference for the actuator
(`docs/research/mvp-competitive-teardown.md:55-57` lists its three platform backends).

What this means [interpretation]:

- The actuator contract (`AX` + `GUI`) is the same on Windows and macOS. A macOS arm is a
  build of HCU for darwin inside the guest, not new actuator code.
- **The setup cost is TCC consent.** Accessibility and Screen Recording must be granted to
  the provider inside the guest. A golden image must carry those grants, and a re-signed or
  moved bundle needs them again (PLATFORMS.md lines 68-76). UNVERIFIED: whether a
  configuration profile can pre-grant Screen Recording without a user click was not checked
  against Apple's device-management docs (unreachable).
- The private SkyLight dependency is a drift risk on every macOS release (§5).

---

## 3. Gate and grader for macOS apps

[ours] The gate's contract does not change by platform: it takes the task id, run id and
claim, reads the run's persisted state from an operator-configured evidence root, and runs
the task family's oracle (`docs/gate/api.md:11-20`). The evidence root is filled by the
harness after the agent stops, and "the agent must never be able to write to it: no actuator
tool, shell, shared mount or symlink may reach the evidence root" (`docs/gate/api.md:40-48`).
Gate and grader stay independent: no code shared with `src/benchmark/grade` (`CLAUDE.md:58-62`).

### 3.1 LibreOffice on macOS first

- The oracles read saved documents, not the app. A LibreOffice Calc file saved on macOS is
  the same `.xlsx`/`.ods` format the Linux and Windows paths judge today, and the CSV
  comparison already runs through `soffice --convert-to csv` (`docs/gate/api.md:351`) [ours].
  So the gate and grader need no new oracle for LibreOffice on macOS [interpretation].
- What is new is **evidence transport**: copying the saved file out of the macOS guest after
  the agent stops. A Virtio shared folder (`VZVirtioFileSystemDeviceConfiguration`, §1.1)
  must never be the evidence root, because the agent's shell could reach it (`api.md:46-47`).
  The harness should copy out over a channel the agent cannot write to, as on Windows
  [interpretation].
- UNVERIFIED: LibreOffice's macOS minimum version and Apple silicon build; `libreoffice.org`
  was unreachable. HCU notes LibreOffice accessibility quirks on Windows (PLATFORMS.md lines
  171-175); whether VCL exposes a full AX tree on macOS was not checked.

### 3.2 Numbers and Pages

- **No published file format.** The only parser found is reverse-engineered: `numbers-parser`
  reads and edits `.numbers` files, "tested against Numbers documents from 10.0 through to
  14.5", and credits prior reverse-engineering of iWork's "IWA format archives"
  (`pypi.org/project/numbers-parser/`, README and Credits; MIT) [vendor, third party].
  UNVERIFIED: that Apple publishes no specification (Apple's support site was unreachable).
- **Two independent readers would be needed** to keep gate and grader independent
  [interpretation]:
  1. the gate reads the saved `.numbers` file with one reader (for example `numbers-parser`);
  2. the grader reads a separate export of the same saved file made by Numbers itself,
     run by the harness after the agent stops, through AppleScript.
  If the two disagree, the trial is `uncertain`, never `verified`.
- UNVERIFIED: the exact Numbers and Pages AppleScript export dictionary (Excel, CSV, PDF;
  Word for Pages). `support.apple.com` and `iworkautomation.com` were unreachable.
- Pages is a later step: documents need a text-and-structure oracle Myco does not yet have
  for Writer either [interpretation].

---

## 4. Public benchmarks for macOS and the live-run rule

| Benchmark | Latest version found | Environment | Grading | Licence |
|---|---|---|---|---|
| **macOSWorld** (`github.com/showlab/macosworld`) | Repo "Updates": "[18 Sep 2025] macOSWorld accepted to NeurIPS 2025"; "[15 Sep 2025] Optimised the automated benchmark execution experience" (`readme.md:33-34`). arXiv 2506.04135; a search listing shows v4 as the latest (UNVERIFIED: arXiv unreachable). | "cloud-hosted AWS macOS instances" (`readme.md:49`); one `mac2.metal` Dedicated Host (`configure_aws_env.md:17`, `:41`) | snapshot recovery per task; "Each task evaluation takes approximately 15-20 minutes, with snapshot recovery being the primary bottleneck" (`readme.md:268`) | **CC BY-NC 4.0** ("Attribution-NonCommercial 4.0 International", `LICENSE:1`) |
| **MacAgentBench** (`github.com/JetAstra/MacAgentBench`) | README as fetched | "676 tasks across 25 applications" (`README.md:5`, `:42`); "each task runs in an independent Docker container" (`:45`); a ~50 GB macOS image (`:61`); credits Docker-OSX (`:166`), which runs macOS under KVM (`sickcodes/Docker-OSX` README `:34`, `--device /dev/kvm` `:63`) | "Deterministic rule-based evaluation" (`README.md:43`) | MIT (`LICENSE:1`) for code |

Facts from macOSWorld's README: "30 macOS-native apps"; tasks in "English, Chinese, Arabic,
Japanese and Russian"; a "Dedicated subset" for safety (`readme.md:39-41`). The task count
(202 in the paper) is UNVERIFIED here: arXiv was unreachable.

How the rules apply [interpretation of standing rules]:

1. **No live trials on either today.** Live trial tokens go only to the public OSWorld and
   WindowsAgentArena subsets (`CLAUDE.md:72-74`; lead ruling on #675,
   `https://github.com/kodingcills/Myco/issues/675#issuecomment-7215110124`, item 1).
   macOSWorld and MacAgentBench are public but are not those subsets, so live runs on them
   need a new lead ruling first.
2. **macOSWorld costs a paid VM by design.** Each run needs an AWS Mac host with a 24-hour
   floor (§1.3). That is a paid VM under `CLAUDE.md:75` and needs an explicit brief. Its
   CC BY-NC licence also bars commercial use; whether Myco's open-core plan is "commercial"
   for this purpose needs a ruling.
3. **MacAgentBench's image does not fit the licence.** Docker-OSX runs macOS under KVM on
   Linux hosts. The licence clause in §1.2 allows virtual copies only "on each Apple-branded
   computer". Myco should not run that image on non-Apple hardware [interpretation; not a
   legal opinion]. Its MIT tasks and evaluators could in principle be ported to a guest on a
   Mac.
4. Offline work is unaffected: importing task definitions and evaluators, and running them
   against fakes, needs no live model.

---

## 5. Effort, cost and risks

Effort is a planning estimate [interpretation], in builder-sessions of the size this repo
uses for one Tier 1 track.

| Step | Effort | Spend | Main risk |
|---|---|---|---|
| A. macOS guest on a developer's Mac: golden image, disk-clone reset, evidence copy-out | 2-3 sessions | none beyond an owned Apple-silicon Mac | TCC grants in the golden image (§2.1); save/restore incompatibility (§1.1) |
| B. HCU darwin build in the guest as the actuator | 1 session | none | private SkyLight SPI changes per macOS release (§2.1) |
| C. LibreOffice Calc gate path on macOS (existing oracles) | 1 session | none | evidence root reachable through a shared folder if done wrong (§3.1) |
| D. Numbers gate with two independent readers | 2-3 sessions | none | reverse-engineered format drifts with each Numbers release (§3.2) |
| E. Public macOS benchmark import (offline, fakes only) | 1-2 sessions | none | licences: CC BY-NC (macOSWorld); KVM image off Apple hardware (MacAgentBench) |
| F. Live macOS benchmark trials | — | AWS Mac host-days or owned Macs, plus model tokens | needs a lead ruling extending #675 and an explicit spend brief |

Cross-cutting risks:

- **Scale ceiling.** Two macOS guests per Mac by licence and framework (§1.2). macOS cannot
  be the fleet substrate; that matches the vision (`vision.md:93`).
- **Focus.** #906 already warns that environment work pulls from integrity, the R1 public
  run and the demo (#906 table, line 45). macOS adds a third guest OS to maintain.
- **Evidence integrity.** The gated path depends on the agent never reaching the evidence
  root (`docs/gate/api.md:46-48`). macOS adds new reach paths (shared folders, AppleScript
  from the agent's shell); each needs a test like the Windows and Linux ones.

---

## 6. Recommendation

**Recommendation (a recommendation, not a decision): do not start macOS guest work now.
Park it until R1 on the public OSWorld and WindowsAgentArena subsets has landed. When it is
picked up, do steps A-C only (developer-Mac guest, HCU darwin actuator, LibreOffice Calc on
the existing oracles), and step E offline. Defer Numbers (D) and any live macOS trial (F).**

Why:

1. Value is lower than Windows by the vision's own ranking (`vision.md:93`), and macOS
   cannot scale past two desktops per Mac (§1.2).
2. A-C reuse what exists: HCU already drives macOS (§2.1) and the oracles already judge
   LibreOffice files (§3.1). The new work is guest lifecycle and evidence transport.
3. Live macOS evidence has no allowed path today: neither public macOS benchmark is a #675
   subset, macOSWorld needs paid AWS host-days and is non-commercial, and MacAgentBench's
   image runs off Apple hardware (§4).

Decisions this plan needs from Tiffany:

- whether macOS guests are in scope at all, and when;
- whether a lead ruling should extend #675 to a public macOS benchmark, and which one;
- whether Numbers and Pages matter to the target users enough to justify a reverse-engineered
  reader (§3.2).

## 7. Follow-ups (for the coordinator to file if the plan is accepted)

- Pin every GitHub source above to a commit SHA, and re-read the Apple licence, AWS, arXiv
  and LibreOffice pages from a session that can reach them; clear each UNVERIFIED mark.
- Measure APFS-clone reset time for a macOS guest disk on the host Mac (needs the VM lock).
