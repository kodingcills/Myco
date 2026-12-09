# macOS Support Plan — Decision Memo (#904)

- **Status:** Tier 0 decision memo (docs only; no code, no live runs, no spend). **This memo proposes; every decision stays Tiffany's.**
- **Issue & ruling:** Addresses `#904` (desktop-agent gap 5 of 6). Deferred by the M2 purpose audit (`#974`) as a post-M2 strategy document — no M2 scorecard row or track covers macOS guests, and no builder starts on this until an M2 need is shown.
- **Path note:** `#904` originally named `docs/product/macos-support-plan.md`. Because this is an unapproved Tier 0 strategy proposal, it lives under `docs/research/macos-support-plan.md` until Tiffany decides whether to adopt or promote a post-M2 plan.
- **Repo baseline:** `origin/main` at `44e9d584`; coordinates with PR `#1228` (`docs/research/fast-desktops/q5-environment-provider-proposal.md` on `origin/docs/900-environment-provider-memo`) and `docs/research/fast-desktops/q2-techniques.md` (§2.3, §8).
- **Evidence tags:** **`[P]`** = verified directly from a primary source on `2026-12-08`; **`[R]`** = verified directly in this repository; **`[UNVERIFIED]`** = secondary summary, forum report, or unconfirmed pricing/internals not directly verified from a first-party spec.

---

## 1. What "macOS support" could mean

"macOS support" conflates three distinct surfaces with very different costs, constraints, and strategic value:

1. **macOS as the host / developer workstation (what exists today `[R]`):**
   - `docs/product/vision.md` ("Platforms") states: *"Value is highest on Windows (Office, line-of-business apps, Java, Citrix). Linux is the fleet substrate; macOS is the developer machine."*
   - Today on `main`, Myco runs on a Mac host driving a Windows guest VM via UTM (`docs/research/fast-desktops/q2-techniques.md` §2.3, §5.1 `[R]`). Host-side macOS code is limited to `osascript` calls in `scripts/vm-state.sh` (lines 18, 56–60, querying UTM status `[R]`) and `src/handoff/notifier.ts` (lines 8, 54–55, macOS desktop notifications `[R]`), plus GitHub Actions macOS CI (`check (macos-latest)` in `.github/workflows/ci.yml`, with non-required macOS jobs moved to `.github/workflows/macos-post-merge.yml` per `#678` / `#926` to relieve the ~3-runner macOS queue bottleneck `[R]`).
   - No macOS guest VM is booted, and no macOS application is gated, graded, or driven by an agent (`#904` `[R]`).
2. **macOS guests (virtualized macOS environments):**
   - Booting macOS VMs on Apple Silicon using Apple's `Virtualization.framework` (locally on a developer Mac or remotely on leased Apple hardware such as AWS EC2 Mac Dedicated Hosts) to isolate an agent from the host machine.
   - Strictly constrained by Apple's Software License Agreement and hypervisor limits (Section 3; coordinated with PR `#1228` §4 and `q2-techniques.md` §2.3, §8).
3. **macOS app targets (perception, actuation, gate, and independent grader):**
   - Driving and independently verifying real macOS GUI applications (such as LibreOffice on macOS, or Apple Numbers and Pages) inside a macOS guest — or, with much weaker isolation, directly inside a macOS host GUI session.
   - Requires a macOS perception/actuation stack, app-specific or file-format-specific gates and independent graders, and a benchmark story that respects Myco's live-run rule (Section 2).

---

## 2. Technical surface for macOS app targets

### 2.1 Perception and actuation (macOS equivalent of the HCU actuator)

Driving a macOS GUI app requires four OS-level interfaces, all gated by macOS Transparency, Consent, and Control (TCC) permissions and an active graphical WindowServer session (macOS has no headless display server equivalent to Linux `Xvfb`):

- **Accessibility API (`AXUIElement`):** Inspects and interacts with UI hierarchies across running apps (positions, roles, titles, values, actions) and observes UI events via `AXObserver` (`developer.apple.com/documentation/applicationservices/axuielement`, accessed 2026-12-08 `[P]`). Requires Accessibility trust, checkable/promptable via `AXIsProcessTrustedWithOptions` (`developer.apple.com`, accessed 2026-12-08 `[P]`).
- **Screen capture (`ScreenCaptureKit`):** Captures displays, apps, or individual windows via `SCShareableContent` and `SCContentFilter` (`developer.apple.com/documentation/screencapturekit`, accessed 2026-12-08 `[P]`). Requires Screen Recording permission (`CGRequestScreenCaptureAccess`, `developer.apple.com`, accessed 2026-12-08 `[P]`).
- **Input actuation (`CGEvent` / Quartz Event Services — macOS HCU actuator equivalent):** Synthesizes mouse and keyboard input via `CGEventCreateMouseEvent`, `CGEventCreateKeyboardEvent`, and `CGEventPost` (`kCGHIDEventTap` / `kCGSessionEventTap`), with permission checked via `CGPreflightPostEventAccess` (`developer.apple.com/documentation/coregraphics/cgevent`, accessed 2026-12-08 `[P]`).
- **App scripting (AppleScript / JXA):** Open Scripting Architecture (`osascript`, `NSAppleScript`, `OSAKit`; `developer.apple.com`, accessed 2026-12-08 `[P]`) provides high-level app commands where supported (already used host-side in `scripts/vm-state.sh` and `src/handoff/notifier.ts` `[R]`), gated by per-target Automation (Apple Events) TCC consent.
- **Operational implication:** Because TCC prompts block unattended execution, a disposable macOS guest image must pre-authorize Accessibility, Screen Recording, and Automation grants (via pre-baked image state or MDM configuration profile), whereas granting those permissions to an agent directly on a developer's host Mac creates unacceptable blast radius against host files and verdict inputs.

### 2.2 Gate and independent grader for macOS apps

Grader independence stays invariant (`docs/product/m2-plan-draft.md` §2.1 R1 and R4 `[R]`): the independent grader must never share implementation with the gating oracle, and the agent must have no write path to ground truth, fixtures, or oracle code.

- **LibreOffice on macOS first:** LibreOffice reads and writes open OOXML (`.xlsx`, `.docx`) and ODF (`.ods`, `.odt`) files directly on disk. Myco's existing host-side file-based Calc and Writer oracles and independent graders (`docs/product/m2-plan-draft.md` §2.1 R1, R5, R6 `[R]`) can be reused without inventing new document semantics; only file extraction from the macOS guest changes. However, this duplicates app coverage already achieved faster and denser on Linux (`1.09 s` cold start, `K = 28` idle containers in PR `#1228` §5.1 `[R]`).
- **Apple Numbers and Pages (what they would need):** Native `.numbers` and `.pages` bundles store content in Apple's proprietary iWork Archive (IWA) / protobuf format without a published Apple file-format specification (**UNVERIFIED** for format stability across iWork releases). Independent grading faces a hard choice:
  1. *App-driven export:* Numbers and Pages support exporting to Excel (`.xlsx`) and Word (`.docx`) via UI or AppleScript (`support.apple.com`, accessed 2026-12-08 `[P]`). Exporting reuses OOXML graders, but translation is lossy (for example, Numbers allows multiple independent tables per canvas sheet unlike Excel's single grid) and invoking Numbers/Pages inside grading threatens grader independence unless export runs in a separate clean grader environment isolated from the agent's session.
  2. *Direct IWA parsing:* Third-party reverse-engineered parsers (for example, community Python parsers — **UNVERIFIED** coverage and version lag) preserve headless host-side grading, but tie ground truth to an unofficial parser that can silently break on iWork updates.

### 2.3 Public macOS benchmarks and the live-run rule

- **macOSWorld:** *macOSWorld: A Multilingual Interactive Benchmark for GUI Agents* (`arxiv.org/abs/2506.04135`, v1 submitted 2025-06-04; latest version **v4**, revised 2025-10-18 `[P]`; code at `github.com/showlab/macosworld`, last pushed 2026-01-28 `[P]`, accessed 2026-12-08). Covers **202 interactive tasks** across **30 applications** (28 macOS-exclusive) in 5 languages, plus a context-deception safety subset, driven by a local Python harness connecting to cloud-hosted macOS instances (e.g., AWS EC2 Mac) over VNC and SSH.
- **License blocker for commercial reuse:** `github.com/showlab/macosworld/blob/master/LICENSE` (accessed 2026-12-08 `[P]`) is **Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)**. Commercial eval reuse or redistribution requires explicit permission from the authors.
- **Static grounding only:** `ScreenSpot-Pro` (`docs/research/benchmark-survey.md:306` `[R]`) contains 64 macOS Excel 365 items (MIT), but is static screenshot grounding only — not an interactive end-to-end reliability metric.
- **How Myco's live-run rule applies:** Under Myco's live-run rule (`docs/product/capability-prereg/i-v2/prereg.json:19`, `docs/product/capability-prereg/r-v2/README.md:87-88`, `docs/product/recovery-faults-prereg-draft.md:5` `[R]`), live model trial tokens go only to public benchmarks (or Myco-authored sets that pass an independent `#671` value audit *and* have no public benchmark covering the capability). Consequently, Myco cannot run live model trials on ad-hoc Myco-authored macOS task sets while `macOSWorld` exists — yet running `macOSWorld` triggers both AWS EC2 Mac 24-hour Dedicated Host minimums and a CC BY-NC 4.0 commercial-use review.

---

## 3. Constraints: licensing, hardware, snapshot/restore, and cost

This section coordinates with and cites PR `#1228` (`docs/research/fast-desktops/q5-environment-provider-proposal.md` §4 and §5.2) and `docs/research/fast-desktops/q2-techniques.md` (§2.3 and §8) rather than repeating their full cross-OS fleet analysis.

### 3.1 Apple macOS Software License Agreement (SLA)

Verified against Apple's **macOS Tahoe Software License Agreement** (`apple.com/legal/sla/docs/macOSTahoe.pdf`, last-modified 2025-09-09, accessed 2026-12-08 `[P]`; also cited in PR `#1228` §4):

- **Apple hardware only (Sections 2A and 2B(i)) `[P]`:** Preinstalled/single-copy and Mac App Store licenses permit installing and running macOS only on Apple-branded computers you own or control.
- **Two-guest cap and restricted purposes (Section 2B(iii)) `[P]`:** Grants a license *"to install, use and run up to two (2) additional copies or instances of the Apple Software, or any prior macOS or OS X operating system software or subsequent release of the Apple Software, within virtual operating system environments on each Apple-branded computer you own or control that is already running the Apple Software, for purposes of: (a) software development; (b) testing during software development; (c) using macOS Server; or (d) personal, non-commercial use."*
- **Ban on hosted VDI / time-sharing (Sections 2B(iii) and 2I) `[P]`:** Prohibits using virtualized copies or macOS functionality *"in connection with service bureau, time-sharing, terminal sharing, relay service or other similar types of services,"* except as expressly permitted in Section 3.
- **24-hour minimum exclusive lease (Section 3A, Leasing for Permitted Developer Services) `[P]`:** Permits leasing a validly licensed macOS copy and Apple-branded hardware only for Permitted Developer Services, requiring **(ii) a minimum lease period of twenty-four (24) consecutive hours** and **(iii) sole and exclusive use and control by the End User Lessee** during the lease period.

### 3.2 Apple `Virtualization.framework` and snapshot/restore limits

Verified against Apple Developer Documentation (accessed 2026-12-08 `[P]`) and `docs/research/fast-desktops/q2-techniques.md` (§2.3, §8 `[R]`):

- **Apple Silicon macOS guests only:** Configuring a macOS guest requires `VZMacPlatformConfiguration` (`VZMacHardwareModel`, per-VM `VZMacMachineIdentifier`, and `VZMacAuxiliaryStorage`) on Apple Silicon (`developer.apple.com/documentation/virtualization/running-macos-in-a-virtual-machine-on-apple-silicon` `[P]`). Apple Virtualization runs macOS and ARM Linux guests only, never Windows (`q2-techniques.md` §0, §5.1 `[R]`).
- **Hypervisor-enforced two-guest ceiling:** The framework enforces the macOS guest cap and returns `VZError.Code.virtualMachineLimitExceeded` when exceeded (`developer.apple.com/documentation/virtualization/vzerror/code/virtualmachinelimitexceeded` `[P]`).
- **Save/restore limits:** From macOS 14, `VZVirtualMachine.saveMachineStateTo(url:completionHandler:)` saves a *paused* VM and `restoreMachineStateFrom(url:completionHandler:)` restores a *stopped* VM into the paused state, failing if the saved state is incompatible with the target configuration (`savemachinestateto(url:completionhandler:)`, `restoremachinestatefrom(url:completionhandler:)` `[P]`). Not all VM configurations support save/restore; callers must check `VZVirtualMachineConfiguration.validateSaveRestoreSupport()` (`validatesaverestoresupport()` `[P]`).
- **Unverified restore speed & UTM snapshots:** Apple publishes **no latency target** for `restoreMachineStateFrom`. The developer-forum report cited in `q2-techniques.md` §2.3 of **~3.4 s to restore 1,280 MB** (and "a few seconds is certainly expected") is **`[UNVERIFIED]`** (read via search summary; forum page gated by a bot check). APFS `clonefile(2)` provides copy-on-write disk clones (`q2-techniques.md` §2.3 `[R]`). UTM's snapshot feature applies to its QEMU backend rather than the Apple-Virtualization backend used by macOS guests (**`[UNVERIFIED]`**, secondary UTM issue thread per `q2-techniques.md` §2.3).
- **Fleet implication (`q2-techniques.md` §8 `[R]`):** With `K ≤ 2` VMs per physical Mac and seconds-scale restore, macOS guests have no ~1 s path and are a poor fit for K-parallel trials.

### 3.3 Cost per desktop

- **Local Apple Silicon Mac:** `$0` incremental cloud spend, capped at `K ≤ 2` macOS guests per machine under SLA §2B(iii) `[P]`.
- **Cloud macOS (AWS EC2 Mac):** Amazon EC2 Mac instances (`mac2.metal`, etc.) run only on bare-metal Dedicated Hosts with a **24-hour minimum allocation** to satisfy Apple's SLA (`docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-mac-instances.html`, accessed 2026-12-08 `[P]`). PR `#1228` §5.2 cites `mac2.metal` at `~$0.65/host-h` (**`[UNVERIFIED]`** against live AWS pricing), implying a `$15.60` 24-hour floor per host and **`≥$0.325/VM-h`** even at 2 VMs running 100% of all 24 hours (**`[UNVERIFIED]`**). By contrast, PR `#1228` §5.2–5.3 prices Linux agent desktops at `$0.024–$0.096/env-h` on Azure (`Standard_D16s_v5`/`D2s_v5` `[P]` in PR `#1228`). Bursty eval runs on EC2 Mac pay for idle hours inside each 24-hour block, pushing effective per-trial cost higher.

---

## 4. Options, with effort, cost, and risk

| Option | Scope | Effort | Incremental infra cost | Licensing & legal status | Key risks |
|---|---|---|---|---|---|
| **0. Host & CI only (status quo)** | Keep macOS as dev workstation (UTM Windows VM, Colima Linux path, `osascript` helpers) and CI runner (`ci.yml` + `macos-post-merge.yml`). Zero macOS guests or app targets. | None (routine CI hygiene only) | `$0` | Clean (single-machine dev use under SLA §2A/2B) `[P]` | Deferred coverage if a macOS-exclusive app buyer appears later (low near-term impact per `vision.md` "Platforms"). |
| **1. Local macOS guest + LibreOffice prototype** | `Virtualization.framework` guest driver (`K ≤ 2`), macOS actuator (`CGEvent` + `ScreenCaptureKit` + `AXUIElement`), pre-baked TCC grants, reusing Myco's OOXML/ODF gate + grader on LibreOffice for macOS. | Medium–High (3–6 weeks: Swift VM wrapper, APFS `clonefile` + save/restore, actuator, TCC baking) | `$0` cloud on existing Mac (hard cap `K ≤ 2` VMs/Mac) | Permitted locally for dev/testing under SLA §2B(iii)(a)–(b) `[P]` | Duplicates LibreOffice coverage already faster/denser on Linux (`1.09 s`, `K = 28` idle in PR `#1228` §5.1); restore speed `[UNVERIFIED]`; diverts M2 capacity. |
| **2. Local/EC2 macOS guest + native iWork & `macOSWorld`** | Option 1 + Numbers/Pages gate & independent grader (export or IWA parser) + `macOSWorld` harness. | High (2–3+ months: Option 1 + proprietary format grading + per-app AX/AppleScript + harness) | High at eval scale: AWS EC2 Mac 24-h min Dedicated Host (`$15.60`/host floor `[UNVERIFIED]`) + live model tokens | Local dev allowed (§2B(iii)); EC2 Mac allowed only as 24-h exclusive lease (§3A) `[P]`; **`macOSWorld` is CC BY-NC 4.0** (non-commercial) `[P]` | Proprietary `.numbers`/`.pages` format threatens grader independence or parser stability `[UNVERIFIED]`; CC BY-NC 4.0 blocks commercial benchmark reuse; high cost per eval run. |
| **3. Hosted macOS desktop fleet** | Multi-tenant or short-lived hosted macOS VMs for customers or an eval service. | Very High (bare-metal Apple fleet orchestration, 24-h exclusive lease billing) | Structurally uncompetitive (`K ≤ 2`/host, 24-h min; `≥$0.325/VM-h` at 100% util `[UNVERIFIED]` vs Linux `$0.024–$0.096/env-h`) | **Structurally blocked** for multi-tenant / short-lived VDI by Apple SLA §2B(iii) and §3A `[P]` (PR `#1228` §4) | Legal non-compliance for ephemeral multi-tenant hosting; unit economics fail against Linux and Windows sandboxes. |

---

## 5. Relation to M2

**No macOS guest or macOS app-target work is required for M2.**

- **M2 purpose audit (`#974` `[R]`):** Explicitly ruled `#904` and `#907` **DEFER**: *"macOS guest support plan, docs only, no scope change until Tiffany decides; no M2 row or track covers macOS guests."*
- **M2 scorecard check (`docs/product/m2-plan-draft.md` §2.1 `[R]`):**
  - Rows **R1–R7** (and experiment row **AB**) measure false-done gating, `hcu+shell` head-to-head parity, fault/security suites, verdict integrity, oracle mutation self-tests, multi-step Calc + host-only Writer oracles, and cost per verified task on Myco's Windows VM and Linux paths. None requires a macOS guest or macOS app.
  - Row **R8 (Reach)** requires **a Linux path an outsider can run without our Windows VM, exercised in public CI**, a published false-completion benchmark, and the 90-second demo.
- **Only M2-relevant macOS surface:** Keeping macOS working as the **developer host** and keeping GitHub Actions macOS CI healthy (`check (macos-latest)` in `.github/workflows/ci.yml` and post-merge/nightly jobs in `.github/workflows/macos-post-merge.yml`, `#926` `[R]`).

---

## 6. Recommendation

> **Recommendation (proposal only — decisions stay Tiffany's): Adopt Option 0 through M2, formally rule out Option 3, and gate Option 1/2 behind concrete post-M2 triggers.**

1. **Keep macOS as the developer workstation and CI host only (Option 0).** This matches `docs/product/vision.md` ("Platforms"), `docs/research/fast-desktops/q2-techniques.md` §8 (no work proposed for macOS guests), PR `#1228` §4 & §8 (exclude macOS guests from fleet/hosting), and `#974` (post-M2 deferral).
2. **Do not build a hosted macOS fleet (reject Option 3).** Apple SLA §2B(iii) (2-VM cap; service-bureau/time-sharing ban) and §3A (24-hour exclusive lease for Permitted Developer Services only) make ephemeral multi-tenant macOS hosting legally blocked and economically uncompetitive.
3. **Define explicit post-M2 re-open triggers for Option 1/2:** Revisit macOS guests only after all M2 scorecard rows are complete **and** at least one concrete trigger holds:
   - A paying customer or design partner specifically requires verifying a macOS-exclusive app (not LibreOffice, which Linux already covers faster and cheaper); or
   - Myco chooses to publish cross-OS verification results on a macOS benchmark after resolving `macOSWorld`'s CC BY-NC 4.0 license restriction (or adopting a permissively licensed macOS benchmark).
4. **If re-opened post-M2, sequence Option 1 before Option 2:** Use LibreOffice on macOS first *solely* to validate the `Virtualization.framework` lifecycle, TCC baking, and macOS actuator against Myco's existing independent OOXML grader before taking on proprietary Numbers/Pages grading.

---

## 7. Decisions for Tiffany

Every decision below is yours; none is made by this memo:

1. **Adopt Option 0 through M2 (Yes / No):** Keep macOS as developer workstation and CI host only, with zero macOS guest or macOS app-target work during M2?
2. **Rule out hosted macOS fleets (Yes / No):** Formally exclude Option 3 (hosted/ephemeral macOS desktop fleets) under Apple SLA §2B(iii) and §3A, matching PR `#1228` §8 Decision 5?
3. **Post-M2 re-open gate (Yes / No):** Require M2 completion plus a concrete macOS-exclusive buyer or cross-OS benchmark trigger before starting any Option 1/2 work?
4. **First macOS app target if re-opened (A / B):** Validate the macOS guest/actuator/TCC stack on LibreOffice first (A, recommended for independent grader reuse) or start directly on Apple Numbers/Pages (B)?
5. **Benchmark license boundary (Yes / No):** Treat `macOSWorld`'s CC BY-NC 4.0 license as blocking commercial benchmark use unless written permission or a permissively licensed macOS suite is obtained?
6. **Doc location (Keep / Promote):** Keep this memo at `docs/research/macos-support-plan.md` while deferred, or promote an approved plan to `docs/product/macos-support-plan.md` (the path named in `#904`)?

---

## 8. Sources

### Repository sources (read at `origin/main` `44e9d584` and PR `#1228`)

| Source | Section / lines | What it supports |
|---|---|---|
| `docs/product/vision.md` | "Platforms" (lines 92–93) | Windows for value, Linux as fleet substrate, macOS as developer machine `[R]` |
| `docs/product/m2-plan-draft.md` | §2.1 Rows (lines 84–98) | M2 scorecard R1–R8 & AB have no macOS guest/app requirement; grader independence invariant `[R]` |
| `docs/research/fast-desktops/q2-techniques.md` | §2.3 (lines 114–135), §8 (lines 281–291) | No work proposed for macOS guests; `K ≤ 2` cap; save/restore limits; ~3.4 s restore and UTM snapshot claims marked `[UNVERIFIED]` `[R]` |
| `docs/research/fast-desktops/q5-environment-provider-proposal.md` (PR `#1228`, `origin/docs/900-environment-provider-memo`) | §4 (lines 75–92), §5.1–5.3 (lines 96–125), §8 (line 169) | Apple SLA §2B(iii)/§3A summary, `Virtualization.framework` limits, Linux container baseline (`1.09 s`, `K = 28`), EC2 Mac `mac2.metal` rate `[UNVERIFIED]` vs Azure Linux rates `[R]` |
| `docs/research/benchmark-survey.md` | Line 306 | `ScreenSpot-Pro` (64 macOS Excel 365 static items, MIT; grounding check only) `[R]` |
| `docs/product/capability-prereg/i-v2/prereg.json`, `docs/product/capability-prereg/r-v2/README.md`, `docs/product/recovery-faults-prereg-draft.md` | `prereg.json:19`, `README.md:87-88`, `recovery-faults-prereg-draft.md:5` | Live-run rule: live tokens go to public benchmarks unless `#671` keep and no public benchmark covers the capability `[R]` |
| `scripts/vm-state.sh`, `src/handoff/notifier.ts`, `.github/workflows/macos-post-merge.yml` | `vm-state.sh:18,56-60`; `notifier.ts:8,54-55`; `macos-post-merge.yml:1-30` | Existing host-side macOS `osascript` helpers and macOS CI runner queue relief (`#678` / `#926`) `[R]` |
| GitHub issues `#904`, `#974` and closed PR `#907` | `#904` body + comment; `#974` audit table | Original Tier 0 scope, `#974` post-M2 DEFER ruling `[R]` |

### Primary external sources (all accessed `2026-12-08`)

| Source | URL & locator | Verification status |
|---|---|---|
| Apple macOS Tahoe Software License Agreement | `https://www.apple.com/legal/sla/docs/macOSTahoe.pdf` (last-modified 2025-09-09; §2A, §2B(i), §2B(iii) 2-VM cap & service-bureau ban, §2I, §3A 24-hour exclusive lease) | **`[P]`** |
| Apple Virtualization — Running macOS on Apple Silicon | `https://developer.apple.com/documentation/virtualization/running-macos-in-a-virtual-machine-on-apple-silicon` (`VZMacPlatformConfiguration`, `VZMacHardwareModel`, `VZMacMachineIdentifier`, `VZMacAuxiliaryStorage`) | **`[P]`** |
| Apple Virtualization — VM limit error | `https://developer.apple.com/documentation/virtualization/vzerror/code/virtualmachinelimitexceeded` (`VZError.Code.virtualMachineLimitExceeded`) | **`[P]`** |
| Apple Virtualization — Save/restore & validation | `https://developer.apple.com/documentation/virtualization/vzvirtualmachine/savemachinestateto(url:completionhandler:)`, `https://developer.apple.com/documentation/virtualization/vzvirtualmachine/restoremachinestatefrom(url:completionhandler:)`, `https://developer.apple.com/documentation/virtualization/vzvirtualmachineconfiguration/validatesaverestoresupport()` | **`[P]`** (forum ~3.4 s restore claim remains **`[UNVERIFIED]`**) |
| Apple Accessibility, ScreenCaptureKit, Core Graphics | `https://developer.apple.com/documentation/applicationservices/axuielement`, `https://developer.apple.com/documentation/screencapturekit`, `https://developer.apple.com/documentation/coregraphics/cgevent` | **`[P]`** |
| Apple Support — Numbers/Pages export & AppleScript | `https://support.apple.com/` (Numbers/Pages Export to Excel/Word and AppleScript documentation) | **`[P]`** (third-party IWA parser stability **`[UNVERIFIED]`**) |
| AWS EC2 Mac Dedicated Hosts | `https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-mac-instances.html` (bare-metal Dedicated Hosts, 24-hour minimum allocation for Apple SLA compliance) | **`[P]`** (`mac2.metal` ~$0.65/host-h rate remains **`[UNVERIFIED]`**) |
| macOSWorld paper & repository | `https://arxiv.org/abs/2506.04135` (v4, revised 2025-10-18: 202 tasks, 30 apps, 5 languages, safety subset); `https://github.com/showlab/macosworld` (pushed 2026-01-28) and `https://raw.githubusercontent.com/showlab/macosworld/master/LICENSE` (CC BY-NC 4.0) | **`[P]`** |
