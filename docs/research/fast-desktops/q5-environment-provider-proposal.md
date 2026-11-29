# Fast desktops Q5: does fast desktop provisioning make Myco an environment provider?

> **Status: proposal for Tiffany, not a decision.** Research memo for #900, part of #895. It
> changes no scope. Nothing here is built, priced or scheduled until Tiffany decides.

Date: 2026-11-29. Every web source was read on that date (UTC). Repo claims cite
`file:line` at commit **`fa0846ca`** (main when this memo was written).

**Three kinds of claim, kept apart.** Each claim carries one of these labels:

- **[ours]** a measurement already committed in this repo;
- **[vendor]** a vendor's own pricing page, licence text or documentation;
- **[licence]** the text of a licence or licensing guide, quoted;
- **UNVERIFIED** I could not read the primary source, and the claim rests on a search-result
  summary or a secondary quote. Do not rely on it until someone reads the primary.

No peer-reviewed result bears on this question, so none is cited.

---

## 1. The short answer

**Fast, faithful desktops do not, on their own, make Myco an environment provider, and they
should not be sold as one yet.** They make Myco's verification cheaper and more honest: a fresh,
identical desktop per trial is what lets a grader trust that state came from this run alone. That
value stays inside "verify before done". Selling desktops by the hour is a different business,
crowded, priced by commodity hosts at cents per hour, and restricted for Windows and macOS by
licence terms that need a lawyer's reading before any hosted offer (§4).

The part worth claiming is narrower: **verified environments**, meaning a desktop plus a gate
plus an independent grader, that any self-hoster can run. Most of that is already designed as
Track U (`docs/product/capability-spec-2.md:604-677`), which explicitly excludes hosting
(`capability-spec-2.md:613-615`).

## 2. The options

| | **A. Stay agent-side** | **B. Self-host fast desktops (open core)** | **C. Hosted desktops, later** |
|---|---|---|---|
| **What it is** | Fast desktops are internal plumbing for Myco's own trials and the R1 run. Not a product surface. | The desktop backend becomes a documented, Apache-2.0, self-hostable part of Myco: create, fork, verify, destroy, on the user's own hardware. Linux first; Windows as a build recipe the user runs with their own licence. | Myco runs desktops for paying customers, bundled with the paid hosted gate API (`docs/product/vision.md:58-63`). |
| **Who uses it** | Myco itself. | Agent builders running evals; RL and eval teams (the vision's bet 1, `vision.md:79-80`); Track U's "training and eval environments for labs" (`docs/product/linux-scale.md:8-9`). | Teams that will not run their own fleet. |
| **What it adds to "verify before done"** | Faster, cleaner trials: the Windows pilot reset is 158 s of a 255 s trial, the Linux fleet reset is 1.09 s **[ours]** (§3.2). | The same, for anyone: every run on a Myco desktop is gated and graded, so exports are verified data, not just screenshots. | Same as B, without the user running hardware. |
| **Cost to Myco** | Q2's technique work only (already in #895). | Track U as designed, plus public docs, a stable backend interface, a Windows image *recipe* (never an image) and a support load. | Cloud spend, accounts, billing, abuse handling, uptime. All excluded today (`vision.md:62`). |
| **Licence exposure** | Low: one Windows trial VM on one Mac. The repo does not record which Windows edition or licence that VM uses (UNVERIFIED; see §4.1, last bullet). | Linux: none found. Windows: the user's own licence; Myco ships no Windows bits. macOS: at most 2 VMs per Mac, development and testing purposes only (§4.3). | **High.** Windows client on shared third-party hosts is restricted (§4.1). macOS hosting purposes are narrow (§4.3). |
| **Market** | n/a | Free self-host competitors: Cua (MIT/FSL), E2B Desktop (Apache-2.0), OSWorld and WAA harnesses (§4.2, §5). Differentiator: the gate and grader, not the desktop. | Orgo from $0.055/h Linux, Windows 365 for Agents $0.40/VM/h (§5). Myco would compete on price with hosts that own data centres. |
| **Main risk** | Leaves the "environments for labs" story unclaimed. | Support and scope creep pull from the critical path (§6). | A second company inside the first; licence risk on Windows and macOS. |
| **What it would need** | Nothing beyond #895. | Tiffany's ruling that B is in scope; Track U shipped; a written licence position for Windows recipes; Q4's fidelity test passing before any claim that results transfer. | Everything in B, plus legal review of Windows hosting (Azure, Windows 365 or an authorized outsourcer) and the hosted gate API phase starting. |

**Recommendation (a recommendation, not a decision): A now, a thin B after the demo, C not
before R1 results and a legal review.** Concretely:

1. **Now (no scope change):** keep fast desktops agent-side. They serve the critical path:
   integrity, the R1 run and the demo (`capability-spec-2.md:30-32`).
2. **After the demo, if Tiffany agrees:** the smallest B. Publish the `DesktopBackend` seam
   that Track U already defines (`docs/product/linux-scale.md:14-17`) as a documented
   interface, with Myco's Linux backend as the reference. Ship Windows only as a build
   recipe the user runs against their own media and licence, like WAA does (§4.2). Position
   it as "verified environments": the desktop is the substrate, the gate and grader are the
   product.
3. **C stays a later option.** Revisit it with the hosted gate API, after R1 results, and
   only Linux-first, with a lawyer's reading of the Windows terms in §4.1.

This captures most of the value (every Myco run is fast and verified, and labs can self-host
it) at the cost of documentation, not a hosting business.

---

## 3. Follow-up 1: the value of being an environment provider

### 3.1 Who would use it

- **Myco itself.** Today every Windows trial pays a cold boot (§3.2). Faster faithful resets
  mean more trials per hour for R1 and the capability tracks.
- **Agent builders and eval teams.** OSWorld and WAA both ship their own VM harness, so
  benchmark users already run disposable desktops; Myco's baseline doc found neither can be
  pointed at an external VM as-is (`docs/baseline/screenshot-agent.md:206-208`).
- **RL and data teams.** The vision's first paradigm bet is "software as verifiable RL
  environments", with licensing listed as a killer (`docs/product/vision.md:79-80`). Track U
  names "training and eval environments for labs" as its goal
  (`docs/product/linux-scale.md:8-9`; `docs/product/capability-spec-2.md:605-607`).
- **Hosted customers (option C only).** No evidence in the repo of demand; UNVERIFIED.

### 3.2 What it adds to "verify before done" [ours]

| Path | Reset | Per-trial wall | RAM per desktop | Desktops per host | Source |
|---|---|---|---|---|---|
| Windows trial VM, R1 pilot | median 158 s (62% of trial) | median 255 s | 6 GiB pinned | 1 | #741 comment 7224699841, §(a) first table |
| Linux fleet, idle Calc | median 1.09 s to Calc painted | not measured | 87.1 MiB | 28 (colima 2 CPU / 4 GiB) | `docs/research/experiments/fleet-first-numbers-2026-11-27/results.md:35,38,39` |

The fleet numbers are idle, with a plain X11 image; driven numbers are not measured (#741
comment 7224699841, "Data gaps" item 4). Q1 (#896) owns the baseline boot-time table and
supersedes these once its PR lands.

The value to verification is threefold:

1. **Contamination.** A fresh desktop per trial is the precondition for the grader's
   independence; Track U's bar is zero contamination events (`capability-spec-2.md:642-643`, `:646`).
2. **Throughput.** Track U's stage-2 bar is at least 4× throughput at N = 8
   (`capability-spec-2.md:647-649`).
3. **Fork and search.** The vision's "fork live desktops" and "search when uncertain"
   (`vision.md:19`, `:40`) need cheap resets. The vision itself says fork alone is table stakes
   (`vision.md:68`).

None of this needs Myco to *sell* desktops. It needs Myco to *have* them.

### 3.3 Fit with open core

- The decision is open core: Apache-2.0, self-hostable, nothing moves behind a paywall; a
  later paid hosted gate API, billed per verified check or by subscription; no billing,
  accounts or hosting built now (`vision.md:58-63`).
- **B fits that model cleanly**: a self-host desktop backend is more Apache-2.0 code.
- **C extends the paid side from "hosted gate" to "hosted gate plus hosted desktops".**
  That is a new cost line (compute), not just a new feature, and it is the part that meets
  the Windows and macOS restrictions in §4.
- A competitor signal: Cua licenses Spaces under FSL-1.1-MIT, "free to use, self-host and
  build on, with no competing hosted service" [vendor] (`trycua/cua` README, "Licensing",
  line 277, main @ `5328bc4d5c9f`); its Driver Bench was MIT before 11 Oct 2026 (line 278).
  My inference: hosting rights are where that project protects revenue. Myco's Apache-2.0
  gives no such protection, so anyone could host Myco's desktops. That is a reason to make
  the gate and grader, not the desktop, the paid hosted piece.

## 4. Follow-up 2: licensing

### 4.1 Windows guests (disposable or cloned desktops)

**Per-instance rule.** The Windows 11 OEM terms say a licence permits one instance on one
device, "whether that device is physical or virtual", and each further virtual instance needs
its own licence. **UNVERIFIED:** the primary pages
`https://microsoft.com/en-us/UseTerms/OEM/Windows/11/UseTerms_OEM_Windows_11_English.htm` and
`https://www.microsoft.com/en-us/Useterms/Retail/Windows/11/UseTerms_Retail_Windows_11_English.htm`
returned HTTP 404 when fetched; the wording comes from a search summary.

**Virtual desktop rights** [licence], from *Windows 11 Licensing for Virtual Desktops*,
https://www.microsoft.com/licensing/guidance/Windows-11-Licensing-for-Virtual-Desktops :

- "Windows 11 can be virtualized using three primary methods:" Windows 365; Azure or Azure
  Virtual Desktop; and on-premises or outsourcers' servers (section "Virtualization Methods").
- To run and access a Windows 11 VM "you must have one of the following licenses", which lists
  Windows 11 Enterprise E3/E5, Microsoft 365 F3/E3/E5/E7 and Windows VDA E3/E5 (section
  "Summary"). An OEM-only licence "typically doesn't include virtualization rights (with some
  exceptions)" (same section).
- "Each eligible Windows 11 licensed user is entitled to access up to four virtual machines"
  (section "Desktops virtualized on on-premises servers or outsourcers' servers").
- On third-party hosts: "only Windows VDA E3/E5 licenses confer virtualization entitlements"
  when the host is not an Authorized Outsourcer, and VDA holders may run "on a Listed
  Provider's servers that are dedicated to the specific customer's use" (same section).
  "Authorized Outsourcers are all third-party hosts that are not designated as 'Listed
  Providers'". The list is at https://aka.ms/ListedProviders (not fetched; which clouds are
  on it is UNVERIFIED here).
- The page says of itself: "it is not your agreement" (end of page).

The Product Terms say the same in contract form [licence],
https://www.microsoft.com/licensing/terms/productoffering/WindowsDesktopOperatingSystem/MCA :
"Each Licensed User may access up to four instances of the software"; Azure images require
the customer to "indicate their use of the multitenant hosting for Windows"; VDA E3/E5 users
may access Windows "on any Listed Provider's devices dedicated to Customer's use" (section
"Windows 11 Virtualization"). The fetched copy was truncated at about 39,900 of 50,827
characters; "Qualified Multitenant Hoster" did not appear in the part read.

**Evaluation media** [vendor], https://www.microsoft.com/en-us/evalcenter/evaluate-windows-11-enterprise :
"a 90-day evaluation" (section "Prerequisites"); "designed for IT professionals interested in
trying Windows 11 Enterprise on behalf of their organization" (section "Overview"); "if your
evaluation period expires, the desktop background will turn black" (section "Installation
Guidelines"). The evaluation licence text itself was not read; "non-production only" is
UNVERIFIED.

**What this means (interpretation, not legal advice):**

- *Self-host (A, B):* disposable clones are licensable per user, up to four VMs each, under
  Enterprise E3/E5, Microsoft 365 or VDA. A restore-from-snapshot is still an instance of a
  licensed VM. Clone count per licensed user, not boot speed, is the constraint.
- *Hosted (C):* the guidance lets an Authorized Outsourcer run customers' Windows 11 VMs "on
  servers in their data centers (shared or dedicated)" for customers with eligible user
  licences (section "Desktops virtualized on on-premises servers or outsourcers' servers").
  On a Listed Provider's servers, only VDA E3/E5 holders are covered, and only on servers
  "dedicated to the specific customer's use". A hosted Myco built on a large public cloud
  would most likely sit on a Listed Provider (UNVERIFIED: list not read), so shared-hardware
  Windows desktops there are the restricted case; the customer, not Myco, must hold the user
  licence in every route read. Azure (with the multitenant declaration) and Windows 365 are
  Microsoft's own routes, and Windows 365 for Agents sells exactly this (§5). A lawyer must
  read the Product Terms before C includes Windows.
- *Evaluation ISO:* a 90-day, IT-professional evaluation is not a base for a product.
- *Myco's own trial VM:* I found no record in `docs/env/` or `docs/eval-runbook.md` of which
  Windows edition or licence the trial VM runs, and its guest has no route to Windows
  activation (`docs/eval-runbook.md:416`). Before any option ships Windows recipes, the
  coordinator should write down that VM's licence basis.

### 4.2 Redistributing images, and the OSWorld and WAA licences

| Project | Code licence [licence] | Image story [vendor] | Source |
|---|---|---|---|
| OSWorld | Apache-2.0 | Publishes an Ubuntu qcow2 image; README line 84: "The published Ubuntu qcow2 image may contain an older guest server than this checkout" | `xlang-ai/OSWorld` `LICENSE`, README lines 22-23, 84, main @ `98c0c7082d42` |
| OSWorld-V2 | Apache-2.0 | same family | `xlang-ai/OSWorld-V2` `LICENSE`, main @ `3f7bee39938c` |
| Windows Agent Arena | MIT ("Copyright (c) Microsoft Corporation.") | Ships **no** Windows image. The user downloads "Windows 11 Enterprise Evaluation (90-day trial, English, United States)" after accepting Microsoft's terms, and the harness builds a 30 GB golden image locally | `microsoft/WindowsAgentArena` `LICENSE`; README §3.1-3.2, lines 107-112, main @ `eb220c4dcf64` |
| E2B Desktop | Apache-2.0 | Linux desktop template | `e2b-dev/desktop` `LICENSE`, README line 1, main @ `91f23acaab73` |
| Cua | MIT, except Spaces and Driver Bench under FSL-1.1-MIT | macOS VMs built locally from Apple restore images | `trycua/cua` README lines 125-131, 274-280, main @ `5328bc4d5c9f` |

Two points:

- **The code licence does not cover the image or the task assets.** OSWorld's Apache-2.0
  covers its code; the guest OS inside its image and the task seed files carry their own
  terms. The repo already holds the seed-file question as the pending `asset-license` ruling
  (#741 comment 7224699841, lever L4).
- **WAA is the model for Windows.** Microsoft's own benchmark redistributes no Windows bits;
  it ships a recipe. Myco should do the same under any option: ship build scripts, never a
  Windows image. A clause in the Windows terms forbidding image redistribution is likely but
  was not read (the terms page 404'd): UNVERIFIED.

### 4.3 Follow-up 3: macOS guest limits

**The licence clause.** Quoted from the macOS 27 licence by a developer in Apple's forum
(thread "MacOS 27 EULA: Written agreement to run more than 2 VMs per machine?",
https://developer.apple.com/forums/thread/845455, original post, Sep 2026):

> "(iii) except as otherwise provided in writing, signed, or issued by an authorized
> representative of Apple, to install, use and run up to two (2) additional copies or
> instances of the Apple Software, or any prior macOS or OS X operating system software or
> subsequent release of the Apple Software, within virtual operating system environments on
> each Apple-branded computer you own or control that is already running the Apple Software,
> for purposes of: (a) software development; (b) testing during software development; (c)
> using macOS Server; or (d) personal, non-commercial use."

**UNVERIFIED against the primary:** `www.apple.com` was not reachable from this session
(§8), so the clause is quoted as the forum poster quoted it and its section number beyond
"(iii)" is not confirmed. The leasing clause (a minimum lease period for Mac hosting is
commonly cited) was not read: UNVERIFIED.

**What the framework enforces** [vendor]:

- Guests: "Create virtual machines and run macOS and Linux-based operating systems"
  (https://developer.apple.com/tutorials/data/documentation/virtualization.json, abstract). No
  Windows guest is mentioned.
- macOS guests need Apple silicon: `VZMacPlatformConfiguration` is "The platform
  configuration for booting macOS on Apple silicon"
  (https://developer.apple.com/tutorials/data/documentation/virtualization/vzmacplatformconfiguration.json, abstract).
- A running-VM cap exists: `virtualMachineLimitExceeded`, "This error occurs when starting a
  VM would exceed the system's limit on the number of simultaneously running virtual
  machines", macOS 12.0+
  (https://developer.apple.com/tutorials/data/documentation/virtualization/vzerror/code/virtualmachinelimitexceeded.json).
  The page gives no number.
- The number: an Apple DTS engineer answered in the same forum thread that "Virtualization
  enforces this cap for Mac VMs (`VZMacPlatformConfiguration`). But has no fixed cap for
  Linux VMs (`VZGenericPlatformConfiguration`)" (thread 845455, accepted answer). This is an
  Apple employee's forum answer, not documentation.
- Save and restore exist from macOS 14.0. `saveMachineStateTo`: "Use this method to save a
  paused VM to a file"; restore: "restore a stopped VM to a state previously saved", and it
  fails if "The file contents are incompatible with the current configuration"
  (https://developer.apple.com/tutorials/data/documentation/virtualization/vzvirtualmachine/savemachinestateto(url:completionhandler:).md ;
  https://developer.apple.com/documentation/virtualization/vzvirtualmachine/restoremachinestatefrom(url:completionhandler:).md).
  `validateSaveRestoreSupport()`: "Not all configuration options can be safely saved and
  restored"
  (https://developer.apple.com/documentation/virtualization/vzvirtualmachineconfiguration/validatesaverestoresupport().md).

**What this means:** macOS desktops cap at two per Mac by licence and by framework, for
development and testing purposes. They suit a developer's own machine (the vision already
calls macOS "the developer machine", `vision.md:93`, and lists "macOS licensing" as friction,
`vision.md:32`). They do not suit a fleet or a hosted product, and running customers'
production work in hosted macOS VMs does not obviously fall under purposes (a) to (d)
(interpretation; needs a lawyer). Windows guests are not offered by the framework at all, so
on a Mac they run under QEMU/UTM, as today.

## 5. Hosting cost per desktop-hour on comparable products

All prices are vendor list prices, not measured. Several vendor sites were unreachable from
this session (§8).

| Product | Price as published | Basis | Source |
|---|---|---|---|
| Windows 365 for Agents | "$0.40/VM/hr" US on-demand; "$5/VM/month" always-available fee, "in addition to pay-as-you-go based usage"; Europe/UK $0.52/VM/hr | VM size not stated | [vendor] https://www.microsoft.com/en-us/windows-365/agents , FAQ item 05 |
| Windows 365 Enterprise | "$41.00" user/month for 2 vCPU, 8 GB, 128 GB | Per user, not per hour | [vendor] https://www.microsoft.com/en-us/windows-365/all-pricing |
| Azure VM used by WAA | "~$8 ($0.38/h * 40 * 0.5h)" for Standard_D8_v3 | Benchmark FAQ, undated | [vendor] `microsoft/WindowsAgentArena` README lines 340-346, main @ `eb220c4dcf64` |
| Orgo | Medium Linux (8 GB, 2 vCPU) $0.055/hr running, $0.0027/hr stopped; Windows +$15/mo or $0.10/hr Medium; Mac from $100/mo | Captured 2026-11-21; not re-read (host unreachable) | [vendor, repo capture] `docs/research/mvp-competitive-teardown.md:197-199` (source `https://www.orgo.ai/pricing.md`) |
| E2B | about $0.000014 per vCPU-second and about $0.018 per GiB-hour; billed only while running | Linux sandboxes; E2B Desktop is a template on them | **UNVERIFIED** (search summary of https://e2b.dev/pricing ; host unreachable) |
| Cua Spaces | "free for individuals. Pro is $18 a month and Teams is $30 per seat a month" | Runs on the user's own machines or cloud account, not hosted desktop-hours | [vendor] `trycua/cua` README line 87, main @ `5328bc4d5c9f` |
| Myco Linux fleet (self-host) | Licence $0; 87.1 MiB per idle desktop; 28 per 4 GiB VM | Idle, plain X11 | [ours] `results.md:38-39` (path in §3.2) |

**Reading the table (arithmetic on the rows above):** a hosted Linux desktop-hour lists at
roughly $0.06 to $0.17: Orgo Medium $0.055/h, and E2B at 2 vCPU and 4 GiB is
2 × ($0.000014 × 3,600) + 4 × $0.018 = $0.173/h (UNVERIFIED inputs). A hosted Windows
desktop-hour lists at roughly $0.10 to $0.40: Orgo Windows Medium $0.10/h, Windows 365 for
Agents $0.40/VM/h in the US. Microsoft itself sells Windows desktops for agents by the hour. A hosted Myco would
be a reseller in that market, competing on price against the operating system's owner.

## 6. Follow-up 4: scope risk

**The current priority lock** (Tiffany, 10:46 ET): "critical path is integrity fixes -> trial
run (R1, hcu+shell head-to-head, corrections A/B on Ultra) -> 90 s demo; nothing may delay
those or take VM time from them" (`docs/product/capability-spec-2.md:30-32`). Tracks I to V are
built in parallel, non-VM in the cloud, VM work queued for the single VM owner
(`capability-spec-2.md:23-28`).

| Option | What it pulls focus from |
|---|---|
| A | Nothing beyond #895's research and Q2's chosen technique. |
| B (thin) | Review time and docs. Track U already holds the backend, fleet and export code (`docs/product/linux-scale.md:14-17`); B adds a stable public interface and a Windows recipe. Track U says "Not Windows" (`capability-spec-2.md:614`), so the Windows recipe is new scope. Risk: users file desktop bugs that compete with integrity and R1 work for the same reviewers. |
| B (full) | A supported product surface across Linux, Windows recipes and macOS. This would compete with the integrity fixes, R1 and the demo for VM time (Windows recipes need VM testing) and review time. It breaks the lock. |
| C | Everything: hosting, accounts and billing are explicitly not built now (`vision.md:62`); Track U says "Not hosting" (`capability-spec-2.md:613-614`). A new cost line, legal review, uptime. |

**The risk of conflation.** Restored or simulated desktops are not R1 evidence unless Q4's
fidelity test passes and the lead rules (#895, "Constraints"). Marketing Myco as an
environment provider before Q4 passes would invite exactly the claim the integrity work exists
to prevent: that a fast desktop is a faithful one.

**The smallest proposal that captures most of the value** is the recommendation in §2: after
the demo, document Track U's backend seam as a public, self-host interface with a Linux
reference backend and a Windows build recipe, and describe the product as verified
environments. It needs no hosting, no new licence exposure for Myco, and no VM time before the
demo.

## 7. Queued VM jobs (not run)

None of the options needs a VM measurement before Tiffany decides. Two measurements would
inform B and C later; they are written down here and run only by the coordinator under the VM
lock, after the critical path:

1. **Windows desktops per Mac at reduced RAM.** How many concurrent Windows trial VMs fit if
   the guest RAM is lowered below 6 GiB, and does the trial still pass? Needed only for a
   Windows self-host density claim. (Today: one, `results.md:39`.)
2. **Cost per verified trial**, Linux fleet vs Windows VM, once L0 phase timing lands (#741
   comment 7224699841, lever L0). Needed before any hosted price is discussed.

## 8. Method, gaps and blocked sources

- **Read:** issues #900 and #895 with all comments; #741 comment 7224699841; the repo files
  cited above at `fa0846ca`. Web pages were read with the session's WebFetch tool and
  WebSearch; GitHub files with `curl` from `raw.githubusercontent.com` at the commits named.
- **Not reachable from this session** (network policy; not retried, no workaround tried):
  - `www.apple.com` (macOS licence PDFs): `curl: (56) CONNECT tunnel failed, response 403`
    and `getaddrinfo ENOTFOUND www.apple.com`;
  - `www.orgo.ai`: `curl: (56) CONNECT tunnel failed, response 403`;
  - `e2b.dev`, `cua.ai`, `www.daytona.io`, `learn.microsoft.com`, `aws.amazon.com`:
    `getaddrinfo ENOTFOUND`.
- **Re-checked 2026-11-29, about 17:30Z** (finisher session): `www.apple.com`, `e2b.dev`,
  `aka.ms` and `www.orgo.ai` were still unreachable (curl gave no HTTP status), so every
  UNVERIFIED mark above stands. Every repo `file:line` citation was re-read at `fa0846ca` and
  matches.
- **HTTP 404:** the Windows 11 retail and OEM licence-terms pages at the URLs in §4.1.
- **Gaps that matter:** the primary macOS licence (clause (iii) and the leasing clause); the
  Windows terms on image redistribution; the Listed Providers list; current E2B, Cua cloud,
  Daytona and AWS Windows prices. Each is marked UNVERIFIED where used.
- **Sibling memos.** Q1 (#896) owns the boot-time baseline; this memo cites the speed-plan
  comment until Q1's PR is open. Q2 to Q4 are not cited.
