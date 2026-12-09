# Fast desktops Q5: does fast provisioning make Myco an environment provider?

Tier 0 decision memo for issue #900 (part of #895, fast disposable desktops).
**This is a proposal for Tiffany, not a decision. It changes no scope. Every decision stays Tiffany's.**

**Current baseline.** `docs/m2-scorecard.md` stands at **0 of 8 rows DONE** (8 PENDING, 0 NOT DONE). No M2 capability is claimed as measured here. The committed `fleet-sim-throughput` artifact (`docs/research/experiments/fleet-sim-throughput-2026-11-29/throughput.json`, summarized in `docs/product/linux-fleet.md` §8) is **MOCK / SIMULATED** plumbing only; it is not used as evidence for any number or claim in this memo.

**Evidence labels.** Every factual claim or number below carries a tag:

| Label | Meaning |
|---|---|
| **[M]** | Committed Myco measurement in this repo (`path` and section/table) |
| **[P]** | External primary source read directly on **2026-12-08** (licence, official pricing page, or official API) |
| **[E]** | Arithmetic or estimate derived from **[M]** or **[P]** inputs, never a measurement |
| **[UNVERIFIED]** | Primary text could not be read directly (timed out or search summary only); reason stated |

---

## 1. The question and strategic fit

**Question (#900):** Does fast, faithful desktop provisioning change what Myco is — from an agent verifier and manager to also an environment provider?

**Short answer:** No for M2, and probably not as a commodity desktop cloud later. Fast Linux provisioning solves Myco's own evaluation bottleneck and enables repeatable self-hosted runs. Selling managed desktop-hours to third parties is a separate, low-margin infrastructure business with steep licensing and security overhead.

**Who would use fast environments, and what it adds to "verify before done":**

- **Near-term users** (`docs/research/fleet-use-cases.md` §Q5 table): Rank 1 is **public benchmark evals** (high demand from labs and agent startups; medium adjacent spend; high competition from official harnesses, HAL, E2B, and Daytona). Rank 2 is **verified RL task and grader packs** (high demand; $200–$2,000/task adjacent pricing; blocked on Myco-authored tasks until a §7 ruling). **Commodity RL compute** ranks 5th: raw desktop-hours carry low margin, and graders carry the value.
- **Fit with open core** (`docs/product/vision.md`, "Future: hosted API (open core)"): Myco stays Apache-2.0 (`LICENSE`) and self-hostable for free, with a later paid hosted gate API (billed per verified check or subscription) after the demo and R1 results. Nothing in M2 builds billing, accounts, or hosting (`docs/product/m2-plan-draft.md` §7.6).
- **What fast provisioning adds to "verify before done":** Today Myco's Windows trial VM takes **134–152 s** quiet (**182.8 s** median on C1 scored rows) to cold-reset plus **~100 s** redeploy overhead, at **K = 1** desktop (**[M]**, `docs/research/experiments/fleet-first-numbers-2026-11-27/results.md`, "Results"). Fast Linux containers cut cold start to **1.09 s** median to painted Calc (**[M]**, same table). That lets Myco run repeated gated trials, retries, and CI checks quickly without turning Myco into a VM host for others.
- **Demand is still unproven:** `docs/research/fleet-use-cases.md` ("Open questions for Tiffany", item 4, "First eval contract") records that the first paying buyer, target batch size, permitted endpoints, validity threshold, and willingness to pay are all **unknown**.
- **Market signal on hosted fleets:** Cua ended **Cua Cloud and Cua Fleets** (pools, warm replicas, Terraform provider) on **18 October 2026** and pivoted to local sandboxes plus user-owned AWS, GCP, or Modal accounts (**[P]**, `cua.ai/docs/cua-sdk/guides/cua-cloud-ended`, accessed 2026-12-08).

---

## 2. Options

Three core options cover the full spectrum from verification-only to hosted provider. (Option B corresponds to #900's "self-host fast desktops"; Option C corresponds to "hosted desktops later".)

| Option | What Myco ships | What it takes | Key risks | M2 relevance (`docs/m2-scorecard.md`: 0/8 DONE) |
|---|---|---|---|---|
| **A. Stay verification layer only** (agent-side; BYO environment) | Apache-2.0 gate (`myco-gate`), oracles, evidence ledger, and MCP adapter. Users bring their own VM, container, or sandbox cloud. | Maintain `DesktopBackend` adapter seam; document integration with Docker/UTM/third-party sandboxes. No image recipes or fleet runtime beyond R8's minimum Linux path. | Slow local Windows resets (134–183 s **[M]**) and inconsistent third-party images can still slow Myco's own evals and hurt reproducibility for outside users. | **Directly aligned** with R1–R7 and critical path (§7.0), but leaves Track U / R8 Linux eval throughput weaker unless paired with a fast Linux setup. |
| **B. Fast Linux desktops as a self-hosted byproduct** (recipes-only, BYO images) | Everything in A, plus Apache-2.0 recipes and local/CI runner for fast disposable Linux desktops (container L1 now; microVM L2 only if Q4 requires kernel isolation). Users build images from upstream repos and supply any Windows ISO. | Fix missing AT-SPI (`libreoffice-gtk3`, D-Bus) and `pyautogui` in the Linux image; measure active density and Q4 fidelity; keep `DesktopBackend` clean for future third-party cloud backends. No billing, no multi-tenant cloud, no image hosting. | Moderate engineering scope if Track U expands prematurely into microVM memory snapshots (L3) or Windows RAM templates (W1) before R1–R8 pass. Must not steal focus or VM time from M2 critical path. | **High.** Directly supports R8 (Linux path in public CI) and repeatable internal evals without violating §7.6 ("no billing, accounts, or hosting") or the #974 M2 purpose audit. |
| **C. Become a hosted environment provider for others** (managed desktop-hours / hosted fleet) | Multi-tenant cloud control plane selling on-demand Linux (and later Windows) desktops by the hour or subscription, plus hosted image registry. | Hardened microVM isolation (Firecracker/KVM), multi-tenant networking and egress filtering, abuse/crypto-mining controls, 24/7 SRE/on-call, billing/accounts, commercial Windows licensing, and dedicated cloud spend. | Competes head-on with E2B, Daytona, Orgo, and hyperscalers at **$0.055–$0.17/h** Linux commodity rates **[P]**. Pulls focus off R1–R8 integrity and trials. High legal/licensing and security liability. | **Negative for M2.** Explicitly out of M2 scope (`docs/product/m2-plan-draft.md` §7.6; #900 comment citing #974). Adds months of infra work before proving the gate beats `hcu+shell` (R2). |

*Note on a post-M2 middle ground:* After M2 ships, a paid **hosted gate + verified eval service** (`docs/product/vision.md`, "Future: hosted API") can run batches on **customer-owned cloud accounts or third-party sandboxes** (AWS, Azure, E2B, Daytona) via `DesktopBackend`, keeping verification as the product without owning bare-metal desktop hosting.

---

## 3. Licensing constraints on redistributing task assets and images

Redistribution rules differ sharply between shipping **build recipes** (Option B) and redistributing **pre-baked images** or operating a **hosted multi-tenant service** (Option C).

### Component rules

- **OSWorld** (`xlang-ai/OSWorld/LICENSE`, accessed 2026-12-08 **[P]**): Repository code and task definitions are **Apache-2.0**. However, OSWorld's reference Ubuntu VM images bundle third-party desktop apps (LibreOffice, Chrome, VS Code, GIMP, VLC), and 8 Google Drive tasks require manual user credentials (`docs/research/fleet-use-cases.md` §Q2 table). Apache-2.0 covers OSWorld's code, not third-party binaries or Google account terms.
- **WindowsAgentArena (WAA)** (`microsoft/WindowsAgentArena/LICENSE` and `README.md` §3.1, accessed 2026-12-08 **[P]**): Harness code is **MIT**. WAA does **not** redistribute any Windows image; its README requires each user to visit the Microsoft Evaluation Center, accept Microsoft's Terms of Service, and download their own 90-day `Windows 11 Enterprise Evaluation` ISO (`setup.iso`).
- **Windows 11 Enterprise Evaluation licence** (`microsoft.com/en-us/evalcenter/evaluate-windows-11-enterprise` timed out on 2026-12-08; search summaries + WAA README **[UNVERIFIED]**): Strictly a 90-day evaluation licence for testing; cannot be activated with production keys, cannot be redistributed in pre-built images, and cannot legally power a commercial hosted service.
- **Commercial Windows client hosting** (`microsoft.com/licensing/terms` timed out on 2026-12-08; search summaries **[UNVERIFIED]**): Hosting Windows 10/11 client desktops for third parties is heavily restricted. SPLA targets service-provider hosting of Windows Server/RDS, not general Windows client OS resale. Customer BYOL on shared hardware via Microsoft's **Flexible Virtualization Benefit (FVB)** requires eligible customer subscriptions/Software Assurance on an **Authorized Outsourcer** and excludes **Listed Providers** (AWS, Google Cloud, Alibaba, Azure — where Microsoft steers hosted Windows desktops to Azure Virtual Desktop or Windows 365). Commercial Windows hosting would require formal Microsoft licensing counsel and partner qualification. *(Housekeeping note: record the licence basis of Myco's own Mac trial VM before shipping any Windows build scripts.)*
- **Ubuntu images** (`ubuntu.com/legal/intellectual-property-policy`, accessed 2026-12-08 **[P]**): Canonical's Intellectual Property Rights Policy states: *"You can redistribute Ubuntu, but only where there has been no modification to it."* *"Any redistribution of modified versions of Ubuntu must be approved, certified or provided by Canonical if you are going to associate it with the Trademarks. Otherwise you must remove and replace the Trademarks and will need to recompile the source code to create your own binaries."* This explicitly covers *"the publication or launch of virtual machine images."*
- **Debian base (Myco's measured prototype):** Myco's Linux container uses `debian:bookworm-slim` (`docs/research/experiments/fleet-first-numbers-2026-11-27/results.md`, "What a 'desktop' is"), avoiding Canonical's Ubuntu trademark rule. Redistributing a built Debian image still triggers GPL/LGPL corresponding-source duties for included copyleft packages.
- **LibreOffice** (`libreoffice.org/about-us/licenses/`, accessed 2026-12-08 **[P]**): Licensed under **Mozilla Public License v2.0 (MPL-2.0)** alongside Apache-2.0, GPL, and other open-source components. Distributing LibreOffice executables inside a downloadable image requires making the corresponding Source Code Form available under MPL-2.0 §3.2 (and honoring bundled GPL/LGPL terms). Shipping a `Dockerfile` that installs upstream distro packages avoids binary redistribution.

### Licensing matrix by option

| Asset / obligation | Option A (verification only) | Option B (self-hosted recipes, BYO images) | Option C (hosted environment provider) |
|---|---|---|---|
| **Myco code** | Apache-2.0 (`LICENSE`). Clean. | Apache-2.0 (`LICENSE`). Clean. | Apache-2.0 core + proprietary control plane if open-core. |
| **OSWorld / WAA harnesses** | Apache-2.0 / MIT **[P]**. User brings assets. | Apache-2.0 / MIT **[P]**. Recipes fetch public tasks; user supplies credentials for restricted tasks. | Must exclude or gate third-party/account-bound tasks (e.g., Google Drive); audit third-party app terms. |
| **Linux OS + LibreOffice** | User's responsibility. | **Clean if recipes-only** (`debian:bookworm-slim` + upstream `apt`). If Myco hosts pre-built images: MPL-2.0/GPL source-offer duties **[P]**, and no modified Ubuntu branding without Canonical approval **[P]**. | Avoid modified Ubuntu branding unless Canonical-approved **[P]**. Network use of MPL-2.0 LibreOffice does not trigger binary distribution, but any AGPL component in the stack must be audited. |
| **Windows guest OS** | User's responsibility. | User supplies their own licensed or 90-day eval ISO (same model as WAA **[P]**). Never redistribute Windows images. | **Major blocker.** Eval ISOs forbidden **[UNVERIFIED]**. Requires Authorized Outsourcer / QMTH / AVD / Windows 365 licensing structure and legal sign-off **[UNVERIFIED]**. |
| **macOS guest OS** | User's responsibility. | Developer machine only; 2-VM local cap (§4 **[P]**). | **Structurally blocked** by Apple SLA §2B(iii) and §3A (§4 **[P]**). |

---

## 4. macOS guest limits

Apple's **macOS Tahoe Software License Agreement** (`apple.com/legal/sla/docs/macOSTahoe.pdf`, accessed 2026-12-08 **[P]**) blocks high-density or short-lived hosted macOS desktops:

- **Apple hardware only and 2-VM cap — Section 2B(iii):** Grants a licence *"to install, use and run up to two (2) additional copies or instances of the Apple Software, or any prior macOS or OS X operating system software or subsequent release of the Apple Software, within virtual operating system environments on each Apple-branded computer you own or control that is already running the Apple Software, for purposes of: (a) software development; (b) testing during software development; (c) using macOS Server; or (d) personal, non-commercial use."*
- **Ban on hosted VDI / time-sharing — Section 2B(iii):** *"Except as expressly permitted in Section 3, the grant set forth in Section 2B(iii) above does not permit you to use the virtualized copies or instances of the Apple Software in connection with service bureau, time-sharing, terminal sharing, relay service or other similar types of services."*
- **24-hour minimum exclusive lease — Section 3A (Leasing for Permitted Developer Services):** Permits leasing macOS only for Permitted Developer Services when *"(ii) each lease period must be for a minimum period of twenty-four (24) consecutive hours"* and *"(iii) during the lease period, the End User Lessee must have sole and exclusive use and control."* AWS EC2 Mac reflects this directly: Mac instances run only on bare-metal Dedicated Hosts with a **24-hour minimum allocation** (`docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-mac-instances.html`, accessed 2026-12-08 **[P]**).

**Virtualization.framework technical limits** (`developer.apple.com` documentation, accessed 2026-12-08 **[P]**; `docs/research/fast-desktops/q2-techniques.md` §2.3):

- **Enforced VM cap:** The framework enforces the macOS guest cap and returns `VZError.Code.virtualMachineLimitExceeded` (`macOS 12.0+` **[P]**) when exceeded.
- **Save/restore:** `saveMachineStateTo(url:completionHandler:)` and `restoreMachineStateFrom(url:completionHandler:)` exist on `macOS 14.0+` **[P]** for paused VMs with compatible configs. Apple publishes no latency target; a forum report of ~3.4 s to restore 1,280 MB is **[UNVERIFIED]** (`q2-techniques.md` §2.3).
- **Guest OS scope:** Apple Virtualization runs macOS and Linux (ARM) guests only, never Windows (`q2-techniques.md` §0, §5.1).

**Takeaway:** At K ≤ 2 VMs per physical Mac, seconds-scale restore, and a 24-hour exclusive-lease floor for hosted use, macOS is a poor fit for disposable desktop fleets. Keep macOS as the developer workstation (`docs/product/vision.md`, "Platforms").

---

## 5. Cost per environment-hour and at scale

### 5.1 Measured Myco baselines (and what is not measured)

- **Linux container prototype** (`docs/research/experiments/fleet-first-numbers-2026-11-27/results.md`, "Results" and "Concurrency ladder" **[M]**): `debian:bookworm-slim` + Xvfb + openbox + Calc reached **1.09 s** median cold start to painted Calc (1.21 s max), **87.1 MiB** idle RAM (`docker stats`; 88.3 MiB cgroup), and **K = 28** idle desktops with 0 failures on a 2 CPU / 4 GiB Colima VM (~3.0 GiB usable). **Unmeasured:** active CPU/RAM under real agent work, real `.xlsx` files, and the memory added by `libreoffice-gtk3`, D-Bus/AT-SPI, and `pyautogui` (all missing from the measured image).
- **Windows trial VM** (`docs/research/experiments/fleet-first-numbers-2026-11-27/results.md`, "Results"; `docs/research/fast-desktops/q2-techniques.md` §0, §2.1, §4 **[M]**): **6 GiB** RAM pinned, **K = 1** on the Mac; cold reset **134–152 s** quiet, **158 s** pilot median, **182.8 s** C1 scored-row median; **~100 s** redeploy overhead until baked in. Live restore (~8.3–8.6 s, later 42–58 s) wedges UTM after 2–3 rapid cycles. A cold-booted Windows warm pool at 158 s reset and 69 s median episode needs **~20 GiB RAM and ~7 booting cores per active trial** (`14 VMs / 84 GiB` for K = 4 **[E]**, `q2-techniques.md` §4).
- **Fast-desktops Q1/Q3/Q4 status:** On `main` as of 2026-12-08, only `docs/research/fast-desktops/q2-techniques.md` is merged (reconciled against Q1 PR #949 at `b4ab57b1`); Q1 (#1214/#949), Q3 (#1213/#947), and Q4 (#1215/#951) remain open PRs and have not yet produced measured fidelity or density packs.
- **MOCK exclusion:** `docs/research/experiments/fleet-sim-throughput-2026-11-29/throughput.json` (**MOCK / SIMULATED**) used scripted agents on `linux-plain` with `counted = 0` and no model or grader. It supplies zero cost or throughput evidence.

### 5.2 Cloud VM and comparable desktop-hour prices

All primary prices accessed **2026-12-08**.

| Provider / product | Spec | Published list rate | Implied $/env-h | Source & status |
|---|---|---|---|---|
| **Orgo** (Linux, PAYG) | 2 vCPU / 8 GB / 40 GB (Medium) | $0.055/h (Small 0.5 vCPU/4 GB: $0.023/h; Large 4 vCPU/16 GB: $0.11/h) | **$0.055/h** | `orgo.ai/pricing` **[P]** |
| **Orgo** (Windows) | Medium + Windows add-on | +$15/mo on top of size | **$0.076–$0.25+/h** (depends on hours/mo) **[E]** | `orgo.ai/pricing` **[P]** |
| **E2B** (Linux microVM) | 2 vCPU / 0.5 GiB (default) / 2 vCPU / 4 GiB | $0.000014/vCPU-s ($0.0504/h) + $0.0000045/GiB-s ($0.0162/h); Pro $150/mo (100 slots; +$500/mo per 500) | **$0.109/h** (0.5 GiB) / **$0.166/h** (4 GiB) before plan fee **[E]** | `e2b.dev/pricing`, `docs.e2b.dev/billing.md` **[P]** |
| **Daytona** (Linux) | 2 vCPU / 4 GiB | $0.0504/vCPU-h + $0.0162/GiB-h + $0.000108/GiB-h storage (>5 GiB) | **$0.166/h** before storage **[E]** | `daytona.io/pricing` **[P]** |
| **Daytona** (Windows, Tier 3+ orgs) | 2 vCPU / 4 GiB | Linux compute + $0.0858/vCPU-h Windows OS | **$0.337/h** before storage **[E]** | `daytona.io/pricing`, `daytona.io/docs/en/windows-sandboxes.md` **[P]** |
| **Azure `Standard_D2s_v5`** (`eastus`) | 2 vCPU / 8 GiB | $0.096/h Linux; $0.188/h Windows Server | **$0.096/h** Linux; **$0.188/h** Windows | Azure Retail Prices API (`prices.azure.com`) **[P]** |
| **Azure `Standard_D8_v3`** (`eastus`, WAA worker) | 8 vCPU / 32 GiB | $0.384/h Linux; $0.752/h Windows Server | **$0.384/h** Linux (40 × 0.5 h = **$7.68**, matching WAA's `~$8` FAQ **[E]**) | Azure Retail Prices API **[P]**; `fleet-use-cases.md` §Q2 |
| **Azure `Standard_D16s_v5`** (`eastus`, UX-5 host class) | 16 vCPU / 64 GiB | $0.768/h Linux; $1.504/h Windows Server | **$0.024–$0.048/h** Linux at 32–16 desktops/host, 100% util **[E]** | Azure Retail Prices API **[P]** |
| **Windows 365** (Business / Enterprise) | 2 vCPU / 4–8 GB | ~$25.60–$41/user/month | Monthly per-user (not bursty agent-hour) | Search summary of `microsoft.com` **[UNVERIFIED]** |
| **AWS EC2 Mac** (`mac2.metal`, Dedicated Host) | 8 vCPU / 16 GiB (M1), max 2 macOS VMs | ~$0.65/host-h **[UNVERIFIED]**, **24-h min** ($15.60 floor) **[P]** | **≥$0.325/VM-h** at 2 VMs × 100% of 24 h **[E, UNVERIFIED]** | `docs.aws.amazon.com/.../ec2-mac-instances.html` **[P]**; rate **[UNVERIFIED]** |

### 5.3 Estimated cost at scale (estimates only — **[E]**)

Assumptions for self-operated Myco Linux hosts: Azure `Standard_D16s_v5` ($0.768/h **[P]**), **50% average fleet utilization** (bursty eval demand), **16 active desktops/host** conservative (1 vCPU / 4 GiB ceiling each; **unmeasured**) vs **32 active desktops/host** aggressive (UX-5 proposed target; **unmeasured**). All figures below exclude storage, network egress, control-plane servers, abuse mitigation, and engineering/on-call labour.

| Scale (env-hours / month) | Myco Linux raw compute (16/host, 50% util) **[E]** | Myco Linux raw compute (32/host, 50% util) **[E]** | Buying Daytona Linux (2 vCPU / 4 GiB) **[E]** | Windows (Daytona 2 vCPU/4 GiB list or Azure D2s_v5 at 50% util) **[E]** |
|---|---|---|---|---|
| **1,000 env-h/mo** (~1.4 avg concurrent) | **$96/mo** ($0.096/h) | **$48/mo** ($0.048/h) | **$166/mo** ($0.166/h) | **$337–$376/mo** ($0.337–$0.376/h) |
| **10,000 env-h/mo** (~14 avg concurrent) | **$960/mo** ($0.096/h) | **$480/mo** ($0.048/h) | **$1,660/mo** ($0.166/h) | **$3,370–$3,760/mo** ($0.337–$0.376/h) |
| **100,000 env-h/mo** (~137 avg concurrent) | **$9,600/mo** ($0.096/h) | **$4,800/mo** ($0.048/h) | **$16,600/mo** ($0.166/h) | **$33,700–$37,600/mo** ($0.337–$0.376/h) |

**Economic takeaway:**
1. **Desktop compute is small next to model inference.** In `docs/research/fleet-use-cases.md` §Q2, OSWorld-Verified BJudge averages **$0.72/rollout** (~$260 per 361-task pass) and OSWorld 2.0/2.1 runs **$1.46–$14.34/task** (~$158–$1,549 per 108-task pass) in model API spend alone. On a 15-minute rollout, desktop compute at $0.055–$0.17/h is **$0.014–$0.042** — a few percent of total run cost.
2. **Hosted resale margins are thin.** Competing with Orgo ($0.055/h **[P]**) or E2B/Daytona ($0.11–$0.17/h **[P]**) at 10,000–100,000 env-h/mo yields only a few thousand dollars a month in gross compute spread — nowhere near enough to cover 24/7 SRE, multi-tenant kernel security, abuse handling, and commercial Windows licensing.
3. **Self-hosted / BYO-cloud flips the economics.** When users run Myco's Linux recipes on their own boxes or cloud accounts (Option B), Myco pays **$0** in hosting and keeps 100% of its focus on verification quality.

---

## 6. Scope risk and smallest proposal

**What Option C would pull focus from:** `docs/m2-scorecard.md` is **0 of 8 rows DONE**. The M2 critical path (`docs/product/m2-plan-draft.md` §7.0) is: (1) integrity fixes (§7.3), (2) real trial runs on Claude Ultra (R1 false-done, R2 head-to-head vs `hcu+shell`, corrections ON/OFF A/B), and (3) the 90-second demo (R8, Track F), alongside Tracks A–V. Building a multi-tenant hosted desktop provider would add billing, accounts, tenant isolation, abuse controls, SRE, and Microsoft licensing work — directly violating §7.6 ("Nothing in M2 is built for billing, accounts or hosting") and competing with every M2 deliverable.

**Smallest proposal that captures most of the value (minimal Option B):**

1. **Keep Myco's identity as a verification and evidence layer.** Fast provisioning is an internal and self-hosted enabler, not a hosted compute business.
2. **Ship recipes, not hosted fleets or redistributed OS images.** Build the minimal Linux container recipe (`debian:bookworm-slim` + Xvfb + LibreOffice + AT-SPI/GTK3 + controller) to satisfy R8 public CI and Myco's own repeatable evals. Measure active RAM/density and Q4 fidelity before touching microVM snapshots (L3) or Windows RAM templates (W1).
3. **Keep `DesktopBackend` substrate-agnostic.** Make it easy post-M2 to attach customer-owned AWS/Azure/GCP, E2B, or Daytona backends underneath a paid hosted gate or verified-eval service (`docs/product/vision.md`), capturing the high-margin trust layer while others absorb commodity VM operations.

---

## 7. Recommendation

> **Recommendation (proposal only — not a decision):** Adopt **Option B** (fast disposable Linux desktops as a **self-hosted, recipes-only byproduct** for Myco's own evals and R8 Linux CI). **Do not** pursue **Option C** (hosted environment provider) during M2, and do not revisit Option C unless M2 is complete and a concrete paid contract proves hosted-compute demand.

**Reasoning:**

1. **Prove the core wedge first.** With **0 of 8 M2 rows DONE** (`docs/m2-scorecard.md`), Myco's highest-leverage question is R1/R2 — proving persisted-state gating beats `hcu+shell` with zero accepted false DONEs. Hosted desktop infra does not answer that question.
2. **Commodity pricing and competitor retreat warn against Option C.** Competitors already price Linux desktops at **$0.055–$0.17/h** (**[P]**), model inference dominates batch cost, and Cua retired **Cua Cloud / Fleets** on 2026-10-18 to focus on local and user-owned clouds (**[P]**).
3. **Licensing penalizes hosting far more than recipes.** Option B avoids Windows evaluation/FVB/QMTH commercial hosting traps, avoids Canonical's modified-Ubuntu redistribution rule (**[P]**), avoids MPL-2.0/GPL binary-image source-offer maintenance (**[P]**), and avoids Apple's 2-VM / 24-hour macOS SLA ceiling (**[P]**).
4. **No strategic upside is lost.** Keeping `DesktopBackend` and `myco-gate` clean preserves the option to sell verified eval batches or a hosted gate API over customer-owned or third-party sandboxes once `docs/research/fleet-use-cases.md` Open Question 4 ("First eval contract") has a real buyer.

---

## 8. Decisions for Tiffany

Every decision below is yours; none is made by this memo:

1. **Product identity (A / B / C):** Keep Myco verification-only (A), ship self-hosted fast Linux desktop recipes as an eval/CI byproduct (B, recommended), or build a hosted environment provider (C)?
2. **Image distribution (A / B):** Ship build recipes only with user-fetched OS/app packages and BYO Windows ISOs (A, recommended), or host pre-built Linux images and maintain MPL-2.0/GPL source offers (B)?
3. **Linux base distro (A / B):** Standardize self-hosted Linux recipes on Debian to avoid Canonical's modified-Ubuntu trademark restriction (A, recommended), or use Ubuntu recipes under a strict no-image-redistribution rule (B)?
4. **Windows environment scope (A / B):** Keep Windows strictly user-supplied/local with zero hosted Windows or image redistribution (A, recommended), or schedule a post-M2 Microsoft licensing review for hosted Windows on Azure/Windows 365 (B)?
5. **macOS fleet scope (Yes / No):** Formally exclude macOS guests from fleet and environment-provider scope given Apple SLA §2B(iii) (2-VM cap) and §3A (24-hour exclusive lease)?
6. **Re-opening Option C (Yes / No):** Require all 8 M2 scorecard rows DONE plus a concrete paying eval/RL buyer (`docs/research/fleet-use-cases.md` Open Question 4) before revisiting a hosted desktop offering?
7. **Post-M2 hosted path (A / B):** If Myco launches a hosted gate or verified-eval service post-M2, run desktops on customer-owned cloud or third-party sandboxes (A, recommended) or on Myco-operated bare metal (B)?

---

## 9. Sources

### Repo sources

- `docs/m2-scorecard.md` (status line: 0 of 8 rows DONE; R1–R8 criteria).
- `docs/research/fleet-use-cases.md` (§Q1–Q2 cost and competition tables; §Q5 ranking table; "Open questions for Tiffany" item 4, "First eval contract").
- `docs/research/experiments/fleet-first-numbers-2026-11-27/results.md` ("What a 'desktop' is", "Results", "Concurrency ladder", "Gaps for OSWorld's controller", "Caveats") — measured numbers only.
- `docs/research/experiments/fleet-sim-throughput-2026-11-29/throughput.json` and `docs/product/linux-fleet.md` §8 — explicitly **MOCK / SIMULATED**, excluded from evidence.
- `docs/research/fast-desktops/q2-techniques.md` (§0 Q1 reconciliation against #949 `b4ab57b1`, §2.1–2.3 OS rankings, §4 Windows warm-pool math, §5.1 hypervisor table).
- `docs/product/vision.md` ("Future: hosted API (open core)", "Platforms").
- `docs/product/m2-plan-draft.md` (§1.1 goal, §7.0 priority order, §7.4 Tracks I–V, §7.6 constraints).
- `LICENSE` (Apache License 2.0).

### External primary sources (accessed 2026-12-08)

| Topic | Source URL and locator | Status |
|---|---|---|
| OSWorld licence | `https://raw.githubusercontent.com/xlang-ai/OSWorld/main/LICENSE` (Apache-2.0) and `README.md` | **[P]** |
| WindowsAgentArena licence & eval ISO rule | `https://raw.githubusercontent.com/microsoft/WindowsAgentArena/main/LICENSE` (MIT) and `README.md` §3.1 | **[P]** |
| LibreOffice licence | `https://www.libreoffice.org/about-us/licenses/` (MPL-2.0, §3.2 executable distribution) | **[P]** |
| Canonical / Ubuntu IP rights policy | `https://ubuntu.com/legal/intellectual-property-policy` (§1 Summary; modified-image & VM redistribution clause) | **[P]** |
| Apple macOS Tahoe SLA | `https://www.apple.com/legal/sla/docs/macOSTahoe.pdf` (§2B(iii) 2-VM cap & service-bureau ban; §3A 24-hour exclusive lease) | **[P]** |
| Apple Virtualization.framework | `https://developer.apple.com/documentation/virtualization/vzerror/code/virtualmachinelimitexceeded`, `.../vzvirtualmachine/savemachinestateto(url:completionhandler:)`, `.../restoremachinestatefrom(url:completionhandler:)` | **[P]** |
| AWS EC2 Mac 24-hour allocation | `https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-mac-instances.html` ("Dedicated Hosts", 24-hour minimum) | **[P]** (hourly `mac2.metal` ~$0.65/h **[UNVERIFIED]**) |
| Cua Cloud / Fleets shutdown | `https://cua.ai/docs/cua-sdk/guides/cua-cloud-ended` ("Cua Cloud (Fleets) has ended", 2026-10-18) | **[P]** |
| E2B pricing & limits | `https://e2b.dev/pricing` (per-second vCPU/RAM rates) and `https://docs.e2b.dev/billing.md` (Hobby/Pro plans & concurrency) | **[P]** |
| Daytona pricing & Windows sandboxes | `https://www.daytona.io/pricing` (vCPU, RAM, storage, Windows OS rates) and `https://www.daytona.io/docs/en/windows-sandboxes.md` (Tier 3+ access) | **[P]** |
| Orgo pricing | `https://www.orgo.ai/pricing` (Small–XL Linux PAYG rates; Windows $15/mo add-on) | **[P]** |
| Azure VM `eastus` on-demand rates | `https://prices.azure.com/api/retail/prices` (`Standard_D2s_v5`, `Standard_D8_v3`, `Standard_D16s_v5`, Consumption, Linux and Windows) | **[P]** |
| Microsoft Windows 11 Eval, Product Terms (FVB / Listed Providers / SPLA), Windows 365 | `https://www.microsoft.com/en-us/evalcenter/evaluate-windows-11-enterprise`, `https://www.microsoft.com/licensing/terms` (HTTP read timed out on 2026-12-08; claims drawn from search summaries and WAA README) | **[UNVERIFIED]** |
