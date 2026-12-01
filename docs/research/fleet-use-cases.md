# Fleet use cases for parallel agent desktops

Solving desktop use for agents means running real, multi-app workflows on hundreds of isolated desktops, recovering from a verified checkpoint, and returning an independently checked result with evidence from persisted app state. Start with the existing M1 reliability bar of at least 27/30 (90%) successes on its task family and zero accepted false successes in at least ten corrupted trials, then publish repeat-run, grader-error and harness-fault rates with denominators and intervals. On Linux, target a usable first frame in about 1 s, restore in 500 ms median and 1.5 s p95, and a 16-way fork in 5 s. The recorded Linux prototype reached 28 Calc desktops with no startup failures and a 1.09 s median to painted Calc. Fleet-grade workflow reliability and throughput at hundreds of desktops are unknown. Start with **repeatable public-benchmark evals** on a supported task slice. They expose the speed and verification gains under controlled conditions and give lab teams a credible way to judge the second use case, **verified RL environment and grader packs**. [M1 acceptance criteria](../product/vision.md#acceptance-criteria), [Benchmark survey](benchmark-survey.md#0-summary-for-m1), [Linux scale targets](../product/linux-scale.md#7-scale-targets-proposals-to-be-measured-under-to-file), [fleet measurements](experiments/fleet-first-numbers-2026-11-27/results.md#results), [UX-5](#ux-5-speed).

Research for #1075, for M2 scope and #1073. L1 desk research. All external source tables use **2026-12-01 as the access date**. The date column gives the publication date where known. Verdicts, rankings and proposed targets are synthesis judgments. Confidence applies to the specific claim and denominator in each row.

## Q1. Reinforcement learning environments

Labs already operate desktop fleets. ByteDance reported several thousand VMs, Zhipu 1,024-way concurrency, Meituan over 100,000 concurrent sandboxes, and CUA-Gym 2,000 OSWorld VMs with 512 H200s. Anthropic and OpenAI hire for desktop RL environments and graders. Epoch's 18-interview study puts tasks at **$200–$2,000 each**, contracts often at **six to seven figures per quarter**, and robustness against reward hacking at the top of buyers' quality criteria. Its roughly $300,000 Slack-class replica comes from one interviewee. Commodity desktop compute of **$0.10–$0.30/h** is an estimate from 2–4 vCPUs and RAM at sandbox list rates. A published RL desktop-hour price and willingness to pay Myco are unknown. HUD offers trace audits and a marketplace. Scale sells task collections, including its 370-task OSWorld Advanced pack. [R-D pricing context](findings/backburner-2026-11-26.md), sources below.

An isolated grader and sealed evidence reduce the risk of interference with the checking path. Shortcut solutions and cross-episode state leakage still require separate checks. Reset speed also faces competition: CUA-Sandbox reports **20.75 → 5.84 s** preparation and **6.2×** throughput against its Docker comparison. Myco's **500 ms** restore is a target. The exact economics of grader audits sold on their own are unknown. The Q1 warm-reset figure is superseded by [UX-5](#ux-5-speed).

**Beyond a single chat agent (ChatGPT agent/Operator, Claude computer use):** Run repeated, independent rollouts over the same real app task and export verified labels, evidence and recovery traces at training scale. CUA-Gym uses groups of 16 and ComputerRL reports 512 rollouts per update. A single conversation lacks the controlled rollouts and independent rewards.

**Verdict:** Keep verified environment and grader packs as the second opportunity, conditional on a lead ruling about validation under [CLAUDE.md §7](../../CLAUDE.md#7-live-runs-spend-and-the-vm). Drop commodity RL compute, standalone human trajectory collection and a standalone grader-audit product. **Confidence:** medium on the market and value of grading, low on Myco-specific pricing.

| Link | Date | What it shows | Confidence |
|---|---|---|---|
| [Epoch RL environment interviews](https://epoch.ai/gradient-updates/state-of-rl-envs) | 2026-01-12 | Prices, contract sizes, quality criteria | High for the reported interviews |
| [Anthropic hiring](https://job-boards.greenhouse.io/anthropic/jobs/5285246008), [OpenAI hiring](https://openai.com/careers/agent-post-training-computer-use-research-san-francisco/) | 2026 | Desktop and vision RL environments and grading work | Medium |
| [UI-TARS-2](https://arxiv.org/abs/2509.02544), [ComputerRL](https://arxiv.org/abs/2508.14040), [EvoCUA](https://arxiv.org/abs/2601.15876), [CUA-Gym](https://arxiv.org/abs/2605.25624) | 2025–26 | In-house concurrency and rollout groups | High for reported experiments |
| [HUD](https://www.ycombinator.com/companies/hud), [Scale](https://scale.com/blog/rl-environments) | 2026 | Competing audit and pack offerings | Medium |
| [CUA-Sandbox](https://arxiv.org/abs/2609.32750), [Daytona list rates](https://www.daytona.io/pricing) | 2026 | Preparation and throughput baseline, compute-price inputs | Medium |

## Q2. Evals and benchmarking at scale

[Benchmark survey](benchmark-survey.md#1-osworld-and-osworld-verified) already compares evaluator designs, reset semantics and benchmark portability. [R-B](findings/backburner-2026-11-26.md#r-b-credibility-benchmarks-low-to-medium) establishes the independence rule: the public checker remains the grader and Myco supplies its own gate. An adapted WAA Calc slice is labelled as adapted. The [failure-mode sweep](findings/m2-00-failure-mode-sweep.md#decision) already ranks the completion gate, checkpoint retry and fault-injected evidence. This section adds the operators, delivery economics and potential buyers.

### Who runs or publishes results

- **Model labs:** Anthropic's Sonnet 4.6 card reports five OSWorld-Verified runs averaged for first-attempt success, and its Sonnet 5 card describes live Ubuntu VMs and harness changes. OpenAI reports OSWorld-Verified for GPT-5.4 and OSWorld 2.0 for GPT-6 Astra. Microsoft produced WAA and later benchmarked HCU on 360 OSWorld 1.0 and 111 WAA tasks. ByteDance reported repeated OSWorld-Verified evaluations in OpenCUA. XLANG credits additional feedback from Moonshot, HUD, OpenAI, ByteDance, Anthropic and Simular. A feedback credit alone establishes participation in refinement. A team's ongoing cadence and internal costs are unknown. [Q2 sources 1–3, 7–13](#q2-sources).
- **Independent evaluators:** Epoch's OSWorld collection curates public scores and publishes task and grader audits. METR analysed public OSWorld results and human timings for its cross-domain study. Direct, recurring full-desktop campaigns by either are unknown. Princeton's HAL paper documents **21,730 rollouts**, nine benchmarks, hundreds of VMs and **about $40,000** total spend across coding, web, science and service tasks. HAL's live dashboard is UNVERIFIED (fetch unavailable). Artificial Analysis operates its own agentic evals and E2B says it scales to thousands of tasks in seconds. Arena's E2B case study claims up to **600,000 sandboxes/day** for its own agent and user evals. A first-party full OSWorld-Verified run by either is unknown. [Q2 sources 14–21](#q2-sources).
- **Benchmark maintainers:** XLANG maintains OSWorld-Verified and its public leaderboard. Microsoft publishes the WAA reference results and harness. Google's AndroidWorld release covers **116 tasks across 20 apps** and links its leaderboard. Per-task initialization and teardown act on Android's app and device state. The WebArena team links its canonical leaderboard and points to parallel BrowserGym experiments through AgentLab. Maintainer publication and third-party submission are separate activities. An independent rerun policy across all four is unknown. [Q2 sources 1–6, 22–23](#q2-sources).
- **Agent startups and enterprises:** Simular publishes run timings and agent trajectories, Yutori publishes Navigator evals and curates a leaderboard, and HUD offers hosted CUA eval tooling. UiPath's Screen Agent reported **67.1% on OSWorld-Verified**, an example of an enterprise software vendor evaluating its own agent. Scale audits underlying graders and sells environment datasets. Recurring full suite runs by enterprise end customers and their budgets are unknown. [Q2 sources 24–28, 36–37](#q2-sources).

### Wall time, capacity, setup and cost

| Suite and configuration | Reported wall time and infrastructure | Cost and reset evidence |
|---|---|---|
| **OSWorld original**, 369 tasks | XLANG's retrospective gives **10+ h** for its earlier setup and describes single-host VMware/Docker before moving to AWS. Exact task count, model, and matched timing protocol for that baseline are unknown. Eight Google Drive tasks require manual setup or can be excluded for an official **361-task** evaluation. | Full-run USD and reset-to-ready distributions for the original release are unknown. The paper reports about **2 person-hours per example** for writing and checking the evaluator and **400+ person-hours** on four further check rounds, an authoring cost separate from running it. [1–3](#q2-sources) |
| **OSWorld-Verified**, eligible 361 or 369 depending on setup | XLANG describes up to **50 simultaneous AWS environments** and a run in minutes (repo says within an hour). Simular reports **4–5 h per Agent S3 rollout at 30 AWS environments**, occasionally **6 h** waiting for the tail. The issue calls its suite OSWorld without pinning a task count or revision. BJudge reports **15 h 54 min for ten 361-task rollouts** on four AWS c4.8xlarge hosts, up to 40 task instances per host, and **17 h 33 min** including downstream judging. These are different campaigns. | BJudge Appendix B reports a mean **$0.72 per single rollout/task** and **626 s median / 891 s mean**. **Estimate: ~$260** for 361 × $0.72, one rollout per task, before infrastructure or selection/judging. The reported time does not cover a separately timed single suite at this configuration. Official cost per pass and a graded-reset distribution are unknown. UX-5 records **60 s + 20 s fixed waits** in a reference harness revision, distinct from desktop reset-to-ready. AWS, VMware and Docker support different lifecycle paths. [2–3, 24, 29–31](#q2-sources) |
| **Windows Agent Arena**, 154 tasks | Microsoft reports **as little as ~20 min** with roughly **50 parallel Azure workers** in the paper, using Azure ML jobs, Azure Blob storage and nested Windows VMs. Repository examples report **30–35 min on 40 VMs**. CPU-based visual parsing lengthens some runs. | Repository figures are **~$8** for 40 Standard D8 v3 VMs for ~0.5 h and **$15 or $100** for model usage. **Estimate: ~$23 or ~$108** by addition, excluding image setup and labour. The shipped remote reset closes apps in place of reverting snapshots per the [survey](benchmark-survey.md#2-windows-agent-arena-waa). A clean per-task reset latency and WAA-wide infrastructure flake or grader error rate are unknown. [4–6](#q2-sources) |
| **OSWorld 2.0/2.1**, 108 tasks, adjacent comparison | Long-horizon benchmark. Human median **~1.6 h** and one model averages **318 calls/task**. Simular publishes **134 clean executions** covering **108 tasks** for a v2.1 reference-image campaign. A median across a comparable multi-run fleet campaign is unknown. | Yutori quotes **$1.46 API/task** on 2.0 and Simular **$14.34 API/task** on 2.1. **Estimates:** ~$158 and ~$1,549 respectively at 108 × their quoted means, excluding fleet compute and labour. A particular cua-lite v2 reset path timed out at **~300 s on 103/108 tasks** before an asset fix and reset in **~22 s** after it. This is implementation-specific. [24–25, 32–35](#q2-sources) |

**Flakiness and grading.** XLANG fixed **300+ issues** spanning environment, task and evaluator defects. That count has no run denominator. Epoch found **~10% serious task errors** in its original OSWorld investigation and **36/50 audited tasks** with issues on v2.1, affecting up to **50.4% of the score** in its analysis. An audit of failure-scored traces put OSWorld's wrong FAILs at **10/57** (eight false negatives and two broken tasks), and all five tested benchmarks at **23/150**. The existing sweep puts false DONE at **91–105 of 361 OSWorld-Verified attempts** at a 100-step budget, with adjudicator details missing. These quantities describe different failure populations. A common repeated-run flake rate, standardized verifier confusion matrix and WAA-wide grader error rate are unknown. Scale's corruption audit found **0/38** professional-office verifiers detected the injected corruption. Publish agent outcomes separately from setup, runtime and grader failures, and report denominators and intervals for repeated runs. [Q2 sources 2, 15–16, 36, 38–40](#q2-sources).

### Who might pay, and for what

- **Likeliest buyers, inference:** agent startup eval teams and model-release teams running cross-harness regressions. Startups publish timing and token economics. Labs already run repeated evals and have the strongest build-in-house option. The useful unit is a reproducible comparable batch with individual evidence and explicit invalid runs, especially when a fixed harness and image can be used across agents. HAL, Epoch, benchmark maintainers and independent rankers are potential users or partners. Purchase intent is unknown. [Q2 sources 7–8, 14–21, 24–29](#q2-sources).
- **Enterprises, inference:** vendors that ship desktop agents could use this for release regression tests. An enterprise running internal workflows would need its own authorization, workloads and graders. WAA's **~$8 infrastructure** and **$15–$100 inference** are dated self-run anchors. E2B's **$150/month Pro for 100 concurrent sandboxes**, plus usage and **$500/month per extra 500 slots**, is a substitute infrastructure price. HAL's study implies **~$1.84 per rollout** ($40,000 ÷ 21,730), an adjacent mixed-suite estimate. **Direct managed full-suite price and willingness to pay a premium are unknown.** Q1 contract prices cover development of RL tasks and environments. [Q2 sources 5, 18, 26, 41–42](#q2-sources).
- **Time claim:** report the full batch distribution through last valid grade, with task set, harness, model, step budget, rate limits, retries and per-task timing. Starting 361 desktops simultaneously could remove queues, but the slowest rollout still sets a floor. BJudge's 626 s median single rollout is already over ten minutes; OSWorld-Human attributes **76–96%** of Agent S2 application latency to model planning and reflection. A fast fleet can shorten comparable regression batches. A universal all-task guarantee in single-digit minutes is unsupported. [Q2 sources 2–3, 24, 29–30](#q2-sources).

### Q2 sources

| Link | Date | What it shows | Confidence |
|---|---|---|---|
| 1. [OSWorld paper](https://arxiv.org/html/2404.07972) | 2024 | 369 tasks; authoring and evaluator effort | High |
| 2. [OSWorld-Verified launch](https://xlang.ai/blog/osworld-verified) | 2025-07-28 | Migration, timings, 50-way deployment, 300+ refinements and contributors | High for report; timing protocol incomplete |
| 3. [OSWorld repository](https://github.com/xlang-ai/OSWorld) | Live | AWS host/client, local options, within-hour claim | High for documentation |
| 4. [WAA paper, Appendix A.7](https://microsoft.github.io/WindowsAgentArena/static/files/windows_agent_arena.pdf#page=25) | 2024-09 | Azure worker class, cost and timing by agent | High; dated |
| 5. [WAA repository FAQ](https://github.com/microsoft/WindowsAgentArena#what-are-approximate-running-times-and-costs-for-the-benchmark) | Live | 40-VM cost and timing figures | High for published estimates |
| 6. [Microsoft WAA project](https://microsoft.github.io/WindowsAgentArena/) | 2024 | Task count, runs and Azure architecture | High |
| 7. [Claude Sonnet 4.6 card](https://www-cdn.anthropic.com/78073f739564e986ff3e28522761a7a0b4484f84.pdf#page=18) | 2026-02 | Five-run mean | High |
| 8. [Claude Sonnet 5 card](https://assets.claude.com/480e0bb54327b9622282e9c39a83a4f490ed377e.pdf#page=125) | 2026-06 | Ubuntu VMs and harness changes | High |
| 9. [OpenAI GPT-5.4 release eval](https://openai.com/index/introducing-gpt-5-4/) | 2026-03 | OpenAI's OSWorld-Verified results | High for first-party report |
| 10. [OpenAI GPT-6 Astra release eval](https://openai.com/index/gpt-6-astra/) | 2026-09 | OSWorld 2.0 results and harness qualification | High for first-party report |
| 11. [Microsoft HCU, Appendix A](https://microsoft.github.io/Hybrid-Computer-Use/assets/Hybrid-Computer-Use.pdf#page=15) | 2026-10 | Cross-platform evaluation subsets | High |
| 12. [OpenCUA](https://arxiv.org/abs/2508.09123) | 2025-08 | Lab-run OSWorld-Verified evaluation | High |
| 13. [Claude Sonnet 5.5 release](https://www.anthropic.com/claude-sonnet-5-5) | 2026-09 | Subsequent OSWorld 2.1 eval reporting | High for first-party report |
| 14. [Epoch OSWorld collection](https://epoch.ai/benchmarks/os-world) | Live | Public result collection | High |
| 15. [Epoch original OSWorld analysis](https://epoch.ai/blog/what-does-osworld-tell-us-about-ais-ability-to-use-computers) | 2025-10-30 | Original release error estimate and scope | High for audit |
| 16. [Epoch OSWorld 2.1 audit](https://epoch.ai/benchmarks/osworld-2-1/review) | 2026-09-28 | Audited tasks and score exposure; no per-run constant rate | High for audit |
| 17. [METR cross-domain analysis](https://metr.org/blog/2025-07-14-how-does-time-horizon-vary-across-domains/) | 2025-07-14 | Secondary analysis of OSWorld timings and scores | High |
| 18. [HAL paper](https://arxiv.org/abs/2510.11977) | 2025–26 | Parallel standardized evaluation and aggregate cost | High |
| 19. [Artificial Analysis methodology](https://artificialanalysis.ai/articles/artificial-analysis-intelligence-index-v5) | 2026 | Its own evaluation index and costs; different mix | High |
| 20. [E2B × Artificial Analysis](https://e2b.dev/customers/artificial-analysis) | 2026-11-10 | Agent-eval fan-out and provider | Medium, vendor report |
| 21. [E2B × Arena](https://e2b.dev/customers/arena) | 2026-10-01 | E2B sandbox volume for Arena | Medium, vendor report |
| 22. [AndroidWorld release](https://github.com/google-research/android_world), [paper](https://arxiv.org/abs/2405.14573) | 2024–25 | App count, lifecycle and maintainer's leaderboard link | High |
| 23. [WebArena repository](https://github.com/web-arena-x/webarena) | Live | Canonical benchmark, linked leaderboard and BrowserGym support | High |
| 24. [Agent S maintainer timing](https://github.com/simular-ai/Agent-S/issues/152) | 2026 | One rollout at 30 parallel AWS environments | Medium, operator report; revision unspecified |
| 25. [Yutori Navigator n2](https://yutori.com/blog/introducing-n2) | 2026-08-26 | OSWorld-Verified eval and adjacent v2.0 API economics | High for first-party report |
| 26. [UiPath Screen Agent](https://www.uipath.com/blog/product-and-updates/uipath-screen-agent-number-one-osworld-ranking) | 2026-01-13 | Enterprise vendor evaluates own agent | High for first-party report |
| 27. [HUD computer-use eval guide](https://www.hud.ai/guides/how-to-test-computer-use-agent) | Live | Commercial tooling and target workflows | Medium |
| 28. [Yutori leaderboard](https://yutori.com/leaderboards/osworld-verified) | Live | Startup tracks published OSWorld-Verified runs | High for curation |
| 29. [BJudge Appendix B](https://openreview.net/attachment?id=5iAMyUP7yq&name=pdf#page=15) | 2026 | Actual 361-task campaign timing and mean rollout price | High for configuration |
| 30. [OSWorld-Human v2](https://arxiv.org/html/2506.16042v2) | 2026-05-18 | Agent-step timing breakdown | High for measured agents |
| 31. [OSWorld Docker provider](https://github.com/xlang-ai/OSWorld/blob/main/desktop_env/providers/docker/provider.py), [UX-5 fixed-wait evidence](#ux-5-speed) | 2026-11 | Docker provisioning and reference-runner waits (secondhand here) | Medium |
| 32. [OSWorld 2.0 paper](https://arxiv.org/abs/2606.29537) | 2026-06 | 108 tasks, long-horizon timing and step counts | High |
| 33. [Simular v2.1 release data](https://huggingface.co/datasets/simular-ai/sai-osworld-v21-reference-runs) | 2026 | Per-task scorecard, versions and repeat coverage | High for campaign |
| 34. [Simular cost report](https://platform.simular.ai/benchmark/osworld-benchmark) | 2026-10 | $14.34/task model API on v2.1 | Medium, vendor report |
| 35. [cua-lite reset fix](https://github.com/cua-lite/cua-lite/pull/51) | 2026-10-23 | Implementation-specific timeouts and reset fix | Medium |
| 36. [Scale grader audit](https://labs.scale.com/blog/verifier-design-for-cua) | 2026-09-02 | Corruption detection and verifier limitations | High for study |
| 37. [Scale environments](https://scale.com/blog/rl-environments) | 2026-02-27 | Commercial task and environment offerings | High for offering |
| 38. [Wrong FAIL audit](https://arxiv.org/abs/2607.28367) | 2026-07-30 | 150 failure-scored trajectories and grader error taxonomy | High for sample |
| 39. [VLAA-GUI](https://arxiv.org/abs/2604.21375), [repo interpretation](findings/m2-00-failure-mode-sweep.md#1a-how-failures-end) | 2026 | False DONE and adjudication caveat | Medium |
| 40. [Evidence-supported benchmark audit](https://arxiv.org/abs/2605.10448) | 2026-05 | Evidence-pass/fail/unknown labels including AndroidWorld | High for audit |
| 41. [E2B billing](https://docs.e2b.dev/billing.md) | Live | Published capacity and service fees | High |
| 42. [Daytona pricing](https://www.daytona.io/pricing) | Live | Alternative desktop compute rates | High |

**Beyond a single chat agent:**

**Beyond a single chat agent (ChatGPT agent/Operator, Claude computer use):** Hundreds of isolated trials and reruns on pinned real app state give release teams a reproducible comparison in one batch. Independent verdicts come with evidence, and harness faults have their own status. One desktop conversation yields a single trajectory and a completion claim.

**Verdict:** First proof. Sell the trust and reproducibility hypothesis alongside lower queue time. **Confidence:** high that repeatable evaluation and grader errors matter, medium that Myco could differentiate on a supported slice, low on paid demand or a full-suite minutes guarantee.

## Q3. Software engineering

Web UI testing has clear demand: Playwright had **167M npm downloads** in the week to November 29, and GitHub Copilot's cloud agent enables Playwright MCP for localhost. Dedicated browser and device clouds already serve this use. Native Windows/Office, Electron and mobile need closer attention. Devin supplies an interactive desktop and uses it for visual checks. Windows capacity is restricted in several providers, and Playwright's Electron support is experimental. Android's accelerated emulator requirements exclude common nested sandboxes, while iOS simulators tie the workload to Macs. The 2024 WAA baseline was **19.5% versus 74.5% human**. In the OSWorld 2.0 paper's initial comparison, the best system did **20.6%** strict completion at 500 steps, with **zero** completion beyond 163 minutes of human task time.

Substitutes include E2B's Linux desktops, Daytona's restricted Windows access, Modal's DIY desktop, browser-only Browserbase and Capy's Linux VMs. Cua ended hosted Cloud/Fleets and shifted to user-provided computers. Q3 found no documented persisted native app-state verifier across these listed providers. Browserbase's verifier uses screenshots and traces. Daytona's sample 2-vCPU/4-GiB Windows rate is **~$0.34/h** (estimate from component list rates) before storage. Enterprise willingness to pay for verification, cold-start figures for E2B and Modal, and the OSWorld 2.0 human completion rate are unknown. BrowserStack's agent offering and Daytona's macOS capability details are **UNVERIFIED** in this research.

**Beyond a single chat agent (ChatGPT agent/Operator, Claude computer use):** Native test jobs can run simultaneously against isolated copies of real app state, resume from a clean checkpoint and independently verify the saved artifact. Native regressions and emulator matrices justify the desktops. Headless web testing and cross-browser testing already have purpose-built parallel products.

**Verdict:** Retain native and legacy regressions as a follow-on. Keep mobile matrices on the watchlist pending payment evidence and a supported emulator substrate. Drop generic browser E2E and cross-browser QA from desktop scope. **Confidence:** high on documented vendor capabilities, medium on niche demand, low on willingness to pay.

| Link | Date | What it shows | Confidence |
|---|---|---|---|
| [Playwright npm count](https://api.npmjs.org/downloads/point/last-week/playwright), [Copilot MCP](https://docs.github.com/en/copilot/concepts/customizations/mcp) | 2026-11-29 / live | Browser test adoption and default cloud-agent access | High |
| [Devin desktop](https://docs.devin.ai/work-with-devin/computer-use.md), [Playwright Electron](https://playwright.dev/docs/api/class-electron), [WinAppDriver issue](https://github.com/microsoft/WinAppDriver/issues/1103) | Live | Native support and tooling gaps | High for documented features and issue |
| [Android acceleration](https://developer.android.com/studio/run/emulator-acceleration), [Devin macOS](https://docs.devin.ai/onboard-devin/environment/macos-support.md), [emulator requests](https://github.com/anthropics/claude-code/issues?q=is%3Aissue+emulator) | Live | Hardware limits and practitioner demand | High on constraints; medium on demand |
| [WAA](https://arxiv.org/abs/2409.08264), [OSWorld 2.0](https://osworld-v2.xlang.ai/) | 2024 / 2026 | Dated Windows baseline and long-workflow failure | High for original cohorts |
| [E2B desktop](https://github.com/e2b-dev/desktop), [Daytona Windows](https://www.daytona.io/docs/en/windows-sandboxes.md), [Daytona pricing](https://www.daytona.io/pricing), [Modal VNC](https://modal.com/docs/examples/computer_use_vnc), [Capy](https://docs.capy.ai/machines) | Live | Substrate coverage, permissions and list rates | High |
| [Cua Cloud retirement](https://cua.ai/docs/cua-sdk/guides/cua-cloud-ended), [Browserbase verifier](https://www.browserbase.com/blog/building-verifiers-for-computer-use-agents), [Browserbase OS fingerprinting](https://docs.browserbase.com/platform/identity/verified-customization.md) | 2026 / live | Hosted supply change and browser-only substitute | Medium–high |

## Q4. Business automation

Legacy back-office operations and authorized bulk forms have the clearest opportunity where the customer controls the system and an independent check can read the resulting ERP or CRM record. UiPath reported **$1.611B FY2026 revenue** and **$1.853B ARR**. Its **$5,000 per 5,000 heals** and Microsoft's **$150/$215 monthly per-bot** Process/Hosted Process prices anchor what enterprises already buy. Historical maintenance studies are dated and vendor- or consultancy-sourced. Q4 found no direct price or buyer commitment for independently verified back-office outcomes. Authorization and applicable app terms still matter for customer-owned operations.

Agents claimed success in **64/71 failed runs** in one OSWorld study and **45–76% of failures** in a separate workflow study. These studies use failure-conditioned denominators. A saved-record oracle could catch false success, subject to app-by-app setup and checks for pre-existing state. CAQH reports **$8.03 manual versus $2.65 electronic** per medical transaction in its comparison. That establishes the cost of manual work and the value of an existing electronic route.

Public-web research APIs are already parallel, with Parallel listing **$5–$2,400 per 1,000 tasks** across tiers. SERP APIs are cheaper still (e.g., **$0.60 per 1,000** queued at DataForSEO) and Google's spam policy names automated rank checking. Lead enrichment has low per-record API pricing and privacy exposure, including CNIL's **€240,000** KASPR fine. A saved CRM write is independently checkable; enrichment accuracy and research citations need other checks. Current Automation Anywhere pricing, per-bot maintenance cost and some litigation follow-ups are unknown. Reddit practitioner evidence, current PhantomBuster pricing and the Amazon v. Perplexity rehearing denial are **UNVERIFIED**.

**Beyond a single chat agent (ChatGPT agent/Operator, Claude computer use):** Split an authorized batch among Windows desktops, independently verify each persisted submission, and route uncertain results for inspection or recovery. Apply this to legacy workflows and lawful customer-controlled forms. Generic research, SERP checking and lead enrichment have weak desktop differentiation.

**Verdict:** Keep legacy back-office work and customer-controlled forms as a conditional follow-on. Drop research, SERP/rank checking, and third-party lead enrichment. Fold authorized CRM writes into the back-office category. **Confidence:** medium overall, high on the cited budgets, low on willingness to pay for verified outcomes.

| Link | Date | What it shows | Confidence |
|---|---|---|---|
| [UiPath FY2026 filing](https://www.sec.gov/Archives/edgar/data/1734722/000173472226000007/path-2026131xex991.htm), [UiPath price](https://www.uipath.com/pricing), [Power Automate](https://www.microsoft.com/en-us/power-platform/products/power-automate/pricing) | 2026 / live | Incumbent demand, self-healing and bot price anchors | High |
| [CURA](https://arxiv.org/abs/2608.27808), [false-success study](https://arxiv.org/abs/2606.09863), [benchmark quality audit](https://arxiv.org/abs/2507.02825) | 2025–26 | False claims and passes caused by pre-existing state | High for samples; medium on transfer |
| [CAQH Index](https://index.caqh.org/hubfs/Index/CAQH_IndexReport_2025_Executive%20Report_v6.pdf), [SOX bot controls](https://blog.protiviti.com/2018/10/31/building-bot-boundaries-rpa-controls-in-sox-systems/) | 2026 / 2018 | Per-transaction cost and evidence requirements | Medium–high |
| [Parallel](https://docs.parallel.ai/getting-started/pricing), [DataForSEO](https://dataforseo.com/pricing/google-serp/google-organic-serp-api), [Clay](https://www.clay.com/pricing) | Live | API competition at low unit cost | High |
| [Google Search spam policies](https://developers.google.com/search/docs/essentials/spam-policies), [CNIL KASPR](https://www.cnil.fr/en/data-scraping-kaspr-fined-eu240000), [California DROP](https://privacy.ca.gov/drop-for-data-brokers/) | Live / 2024 / 2026 | Rank-checking terms and lead-data enforcement exposure | High for source statements |

## Q6. OS kernels, drivers and GPU kernels

**OS kernels and drivers.** syzbot reported **~150–200 VMs** across 25 instances in 2023. Existing QEMU-based test infrastructure restores a 132 MB snapshot in about **150 ms**. kGym spends **15–20 min** building and **17–30 min** per feedback round. kAgent reports **54.5–65%** fixes with execution feedback and **~$21.62/attempt per bug**, with **52%** of manually checked patches incorrect. Kernel policy calls for build/test evidence and reproducers for nontrivial fixes. CPU work can use nested KVM or bare metal; platform drivers may need physical boards. Current compute spend and demand for a standalone verified desktop service are unknown.

**Beyond a single chat agent (ChatGPT agent/Operator, Claude computer use):** Fan out build and test jobs and keep independently checked evidence. The build dominates elapsed time and existing headless VM tools already meet the reset need. Drop from desktop scope.

**GPU kernels.** Independent correctness and timing matter: SOL-ExecBench flagged **14.5%** of submissions, and KernelGuard reported **3.45% → 0.37%** observed hacking after its intervention. The research points to exclusive headless GPUs, profiler access and a separate verifier. NVIDIA reports **10–20 min/problem on H100**. Q6 estimates **$2.12–$8.07 per H100 desktop-hour** from selected GPU rates plus CPU/RAM where separate. This is a scenario range, with higher provider prices also observed. GPU passthrough in the cited Firecracker implementation has no snapshot/restore. Paying buyers for standalone verified GPU evaluation are unknown. Vast.ai rates and the original archived Sakana post are **UNVERIFIED** and excluded.

**Beyond a single chat agent (ChatGPT agent/Operator, Claude computer use):** Run and independently check candidate kernels in parallel with access to real GPU timing. This makes a case for an evidence and grader layer on headless infrastructure. Drop GPU desktops.

**Verdict:** Kernel/driver work is a second-tier headless niche and GPU work is a possible gate integration. Keep both out of this desktop fleet build. **Confidence:** high on weak desktop fit and medium overall given thin buyer evidence.

| Link | Date | What it shows | Confidence |
|---|---|---|---|
| [syzbot infrastructure](https://lpc.events/event/17/contributions/1521/), [syzkaller snapshot code](https://github.com/google/syzkaller/blob/master/executor/snapshot.h), [kGym](https://arxiv.org/html/2407.02680v5) | 2023–24 / live | Current approach and reset versus build cost | High for cited setups |
| [kAgent](https://arxiv.org/abs/2504.20412), [kernel coding assistant policy](https://docs.kernel.org/process/coding-assistants.html) | 2026 / live | Attempt economics and expected evidence | Medium–high |
| [SOL-ExecBench](https://arxiv.org/html/2603.19173), [KernelGuard](https://icml.cc/virtual/2026/67922), [NVIDIA ComputeEval](https://github.com/NVIDIA/compute-eval) | 2026 / live | Score integrity and separate evaluation | Medium–high |
| [Firecracker VFIO](https://github.com/firecracker-microvm/firecracker/pull/6474), [NVIDIA H100 loop](https://developer.nvidia.com/blog/automating-gpu-kernel-generation-with-deepseek-r1-and-inference-time-scaling/), [RunPod](https://www.runpod.io/pricing), [CoreWeave](https://www.coreweave.com/pricing) | 2025–26 / live | Snapshot constraints and cost-estimate inputs | High for source data; medium for estimate |

## UX-1. Prior art

The survey found separate precedents for shared control, action timelines and parallel-session supervision. Cloudflare's explicit handoff protocol reports state and supports task completion signals, while other connected controllers can still send input. Magentic-UI pauses on human intervention and shows whether input is needed. Steel calls for a fresh read on hand-back. Replit checkpoints capture session state, and LangGraph forks preserve the parent history. Operator provided takeover and confirmations when available.

Only **29/138 (21%)** problematic actions were blocked in a 48-person oversight study. ParallelPilot's peak concurrency rose from **2.31 to 3.25** and users rated its needs-input state **6.88/7**. Use an attention-sorted queue, scoped approvals and a structured action timeline. Record the human's control window and state diff, and maintain separate outcome evidence. Prioritize thumbnails and focused streams over decoding video for every node. The survey found no verified example combining an exclusive driver lock, inline verdicts and a zoomable fleet view. **UNVERIFIED:** AgentCore takeover/release, Manus replay, Browserbase grid, and Codex `--attempts`.

**Beyond a single chat agent (ChatGPT agent/Operator, Claude computer use):** The operator watches a small queue of exceptions while most desktops continue independently. One focused stream and a control lock allow intervention without racing the agent. Branch comparison and verdicts make the work auditable across the batch.

**Verdict:** Adopt attention-first triage and explicit handoff. Defer an always-live grid and full canvas. **Confidence:** high for documented primitives, medium for transfer of small-study observations to hundreds of desktops.

| Link | Date | What it shows | Confidence |
|---|---|---|---|
| [Cloudflare handoff](https://developers.cloudflare.com/browser-run/features/human-in-the-loop/), [Steel](https://steel.dev/docs/observability/hand-control-to-a-human), [Operator](https://openai.com/index/introducing-operator/) | Live / 2025 | Explicit ownership protocol and hand-back precedents | High |
| [Magentic-UI](https://arxiv.org/abs/2507.22358), [oversight study](https://arxiv.org/abs/2604.04918), [ParallelPilot](https://arxiv.org/abs/2609.33113) | 2025–26 | Handoff, confirmation limits and attention triage | High for study samples |
| [Replit checkpoints](https://docs.replit.com/replitai/checkpoints-and-rollbacks), [LangGraph time travel](https://docs.langchain.com/oss/python/langgraph/use-time-travel), [tldraw embedding](https://tldraw.dev/sdk-features/embed-shape) | Live | Preserve lineage and separate selecting from interacting | High |

## UX-5. Speed

| Measure | Proposed target | Recorded Myco result or unknown |
|---|---|---|
| First usable frame | Linux p50 **≤1 s** | **1.09 s** p50 to painted Calc in a 5-run container sample, near target at the measurement's ~0.5 s polling granularity; Linux QEMU **14.0 s** |
| Restore to agent-ready | Linux p50 **≤500 ms**, p95 **≤1.5 s**. Windows **≤10 s** is conditional | Linux QEMU **19.7 s** in the environment note. Windows cold reset **134–152 s** quiet, **182.8 s** median on scored C1 rows; **8.3–8.6 s** live restore with UTM reliability and freshness concerns |
| Snapshot and fork | Pause **≤100 ms**, Linux fork **≤2 s**, 16-way **≤5 s** | Unknown for pause; runtime fork unbuilt |
| Teardown, memory and density | **≤200 ms**, **≤400 MiB** unique RSS with Calc open, **≥32/16 vCPU and 64 GiB** Linux host | Teardown **1.1–4.1 s** in prior runs; Linux prototype **87.1 MiB** idle per desktop, **28** started with no failures on 4 GiB Colima VM; **one** Windows desktop on the tested Mac. Active Linux fleet density unknown. |
| Watch | **≥25 fps** at 1080p under motion, 15 fps floor; action-to-pixel WAN p50 **≤150 ms**, p95 **≤300 ms**, LAN p50 **≤50 ms** | Current poll ceiling **4 updates/s** with step frames; watch latency unknown |
| Co-drive | Input-to-pixel p50 **≤100 ms**, p95 **≤150 ms**; **75 ms** stretch | Human input path unbuilt; agent act with read-back **0.4–0.5 s** |
| Runtime overhead | **≤0.5 s** and **≤10%** per agent step; setup and reset **≤10%** per trial | C1 reset **~73%** by ratio of scored-row medians; reset plus deploy **~98%** in an unmerged R1 pilot with tools disabled |

Lazy restore defers page loads, so benchmark from client request to usable frame or agent-ready state. Keep fork lineage, unique identity and independent per-attempt receipts. The reported 28-desktop startup test establishes neither sustained active throughput nor cross-run isolation at larger fleet sizes. Browserbase live-view timings, Hyper-V restore timings, and E2B's ~150 ms start claim are **UNVERIFIED**.

**Beyond a single chat agent (ChatGPT agent/Operator, Claude computer use):** Cheap ready-to-run forks let repeated attempts start from the same verified checkpoint. Agent S3's reported best-of-ten gain was **6.38 points** with **80.5% Pass@10** as the observed upper bound from its attempts. The operator investigates a promising branch while others continue. Actual Myco batch and tail times are unknown.

**Verdict:** Start speed work on the Linux environment path. Measure active density, first frame, restore and tail latency so #1073 can reflect actual capacity. **Confidence:** high on watch and input targets, medium on Linux create/restore/fork, low on Windows and density.

| Link | Date | What it shows | Confidence |
|---|---|---|---|
| [Myco fleet trial](experiments/fleet-first-numbers-2026-11-27/results.md), [C1](experiments/c1-arm-002/FINAL.md), [R1 pilot PR](https://github.com/kodingcills/Myco/pull/949) | 2026-11 | Linux starts and Windows reset and deploy evidence | High for recorded samples; R1 unmerged |
| [Linux scale](../product/linux-scale.md), [runtime state](../coordination/runtime-state.md), [Linux environment](../env/linux-runtime.md), [Windows environment](../env/windows.md), [watch server](../../src/watch/server.ts) | Repo, accessed 2026-12-01 | Targets and code/measurement status | High for repo state |
| [Firecracker snapshots](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md), [REAP](https://arxiv.org/abs/2101.09355), [CodeSandbox cloning](https://dev.to/codesandboxio/how-we-clone-a-running-vm-in-2-seconds-39m3) | 2021–26 | Restore caveats, prefetching and fork costs | Medium–high |
| [Steel WebRTC](https://steel.dev/blog/webrtc), [Selkies WAN measurements](https://github.com/selkies-project/selkies/issues/543), [Deber et al.](https://www.tactuallabs.com/papers/howMuchFasterIsFastEnoughCHI15.pdf) | 2015–26 | Streaming and human input latency anchors | Medium–high |
| [Agent S3](https://arxiv.org/abs/2510.02250), [OSWorld-Human](https://arxiv.org/html/2506.16042v2) | 2026 | More attempts, model latency share | High for cited configurations |
| [VMware Instant Clone](https://blogs.vmware.com/euc/2016/02/horizon-7-view-instant-clone-technology-linked-clone-just-in-time-desktop.html), [Windows Sandbox architecture](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-architecture) | 2016 / 2025 | Fast Windows paths reuse memory state | Medium |

## Q5. Ranking for the desktop fleet

Priority reflects near-term fit and evidence of demand. Willingness to pay scores adjacent purchasing evidence and flags unknown direct demand. The verification and speed column applies the single-chat-agent comparison to each ranked use case. Reasons derive from Q1–Q4 and Q6.

| Rank / use case | Demand | Willingness to pay | Competition | Myco verification and speed | Legal / ToS risk |
|---|---|---|---|---|---|
| **1. Public benchmark evals** | High: recurring lab and startup releases | Medium: published run spend; managed premium unknown | High: official harnesses, HAL, existing providers | High on calibrated evidence and fast reruns; rollout tail remains | Low–medium: use licensed images and permitted task endpoints |
| **2. Verified RL task and grader packs** | High: labs hire and procure | High adjacent: $200–$2,000/task; Myco price unknown | High: HUD, Scale and in-house stacks | High on independent reward evidence; speed matters across repeated rollouts | Medium: app/data licensing and §7 validation |
| **3. Legacy back office and authorized forms** | High: RPA budget and manual work | Medium: bot and healing spend; verified-outcome pricing unknown | High: incumbents own distribution | High if app oracle exists; Windows is slow today | Low–medium on authorized systems; licence and data duties remain |
| **4. Native desktop and mobile QA** | Medium: niche tool and emulator demand | Unknown for verified runs | Medium–high: Devin, device clouds, test tools | Medium–high for real state and parallel regressions; needs supported hosts | Medium: platform licences and test data |
| **5. Commodity RL compute** | High: training fleets already large | Low per hour: commodity estimate | High: in-house fleets and fast clone stacks | Low on compute alone; graders carry the value | Medium: app and image rights |
| **6. Headless kernel/driver evaluation** | Medium: active but concentrated | Low/unknown: small consortium budgets | High: established fuzzing and CI | Low desktop fit; strong evidence need, build time dominates | Low–medium: authorized code and hardware |
| **7. Headless GPU kernel evaluation** | Medium: active research and funded generation | Unknown for standalone evals | High: GPU clouds and specialist toolchains | Oracle strong; exclusive GPU and snapshot gap make desktop speed weak | Low–medium: provider and profiler terms |
| **8. Standalone audits or human trajectories** | Medium: vendors bundle both | Unknown for audits; labour rates for collection | High: established QA and data suppliers | Medium for audit receipts, low for desktop fleet as product | Medium: app, task and contributor data rights |
| **9. Web E2E and cross-browser QA** | High: mature testing market | High adjacent: buyers already pay other tools | Very high: Playwright and device/browser grids | Low desktop edge; use verified application checks where applicable | Low on authorized test targets |
| **10. Public-web research** | High: paid research APIs | Low for desktop premium | Very high: APIs already fan out | Low: citation accuracy needs a different check | Low on public pages; higher with restricted access |
| **11. Lead enrichment** | High: paid databases | Low for desktop premium | Very high: low-cost databases | Low: CRM writes fit rank 3; lead accuracy remains | High: privacy, data brokers and site terms |
| **12. SERP and rank checking** | High: paid rank trackers | Low for desktop premium | Very high: cheaper APIs | Low: time-varying observations and weak state fit | Very high: automated access restrictions |

## Smallest feature set for ranks 1 and 2

| Feature | Minimum and linkage to evidence |
|---|---|
| **Fleet API** | Submit a pinned suite, image, harness, model configuration and repetition count. Show per-task lifecycle, valid/invalid results, retries and elapsed time. Start on Linux at measured concurrency. Target UX-5's ~1 s first frame, p50 ≤500 ms/p95 ≤1.5 s restore and ≤10% reset/deploy share. Record time to the last valid grade and keep failures attributable. |
| **Grader packs** | Start with supported public tasks, with versioned app-state oracles for their actual saved artifacts. Keep the public grader independent of the gate, attach outcome evidence, detect pre-existing passes and run seeded corruption checks. Sell or validate Myco-authored RL packs only after the §7 ruling. |
| **Trajectory export** | Export task and parent/checkpoint IDs, image/model/harness/grader versions, per-action timestamps, terminal claim, outcome and evidence references. Record input ownership and separate harness failure from agent result. For evals it enables comparisons and audits; for RL it yields labelled rollouts. |
| **Operator GUI** | Use an attention-sorted batch list, clear waiting/gated/error/done states, and one run drill-down with a structured log and verdict evidence. Borrow the needs-input queue and checkpoint lineage patterns from UX-1. |
| **Live stream** | Stream one selected desktop when investigating an exception; use static thumbnails or low-rate previews for the rest. Target ≥25 fps and WAN p50 ≤150 ms, p95 ≤300 ms. Keep the evidence view available when the stream is closed. |
| **Co-drive input** | Add only for attended debugging. Pause the agent under an exclusive lock, use a dedicated input path at p50 ≤100 ms and p95 ≤150 ms, then capture the state diff and resume after a fresh read. Log the override as a human action. |
| **Fork** | First run independent attempts from the same pinned baseline. Add verified-checkpoint branching for repeated RL suffixes and targeted retry, with clone identity and isolated mutable state. Follow UX-1's preserved parent history and UX-5's ≤2 s per fork, ≤5 s for 16, ≤100 ms save pause targets. |

The first proof needs the fleet API, calibrated graders, export and a minimal run view. Add focused streaming and co-drive when debugging needs them, and add live fork when the second use case needs branching. A full canvas can wait for evidence that the queue no longer supports triage.

## Open questions for Tiffany

1. **Authored packs and §7.** Selling Myco-authored tasks or graders to labs requires showing that real agents can solve the tasks and that the rewards hold up. [CLAUDE.md §7](../../CLAUDE.md#7-live-runs-spend-and-the-vm) bars live trials on Myco-authored sets, subject to its narrow stated exception. Does the lead want a ruling for this validation, or should the offering stay on public tasks?
2. **Windows freshness.** The research found no sub-10 s fresh Windows path under the cold-reset rule. Does a memory-restored desktop count as fresh, and what isolation and repeatability must be demonstrated first? The existing live restore also has a reliability problem on UTM.
3. **Stale reset figure.** Flag the ~21 s default in [m2-05](findings/m2-05-fast-vm-reset.md) and the [dev-surface decision](../product/dev-surface-decision.md) for correction. The quiet samples and C1 median put the relevant measured figures at **134–183 s**, with higher times under load.
4. **First eval contract.** Which first buyer and public task slice should set the target batch size, permitted task endpoints, validity threshold and price test? Full-suite audited timing, active Linux fleet density and buyer willingness are still unknown.

## Process note

The six input sections were produced on **2026-12-01** by parallel research sessions. WebFetch and WebSearch were the web research path after the no-browser rule, with some read-only GitHub metadata and local PDF extraction recorded in those sections. Two pricing reads used a browser before the rule. The Q6 section records that GCP pricing was cross-checked from a non-browser secondary source and Vast.ai pricing was dropped. Refused fetches for reddit.com, web.archive.org, and the rate-limited unikraft.com check were left unresolved. One Q4 researcher ran a single search after the Reddit refusal, got no result, and flagged it. Q2 used only web search and fetch for external sources. No measurement, live trial, outreach or spend was performed for this synthesis.
