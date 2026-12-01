#!/usr/bin/env python3
"""Mutation proofs for track S's s-v1 pre-registration and analysis. Not run in CI.

  python3 scripts/s-v1-mutation-proof.py [label-substring ...]

Run from the repo root. Each mutant breaks one guard in place, then RE-FREEZES
(`npx tsx scripts/s-v1-freeze.ts`), so the freeze test (committed prereg.json == the build) cannot
be what kills it: the behaviour tests must. It then runs `npx vitest run test/schedule/conformance`,
records killed (suite failed) or SURVIVED (suite passed), and restores the file and the three
frozen files (also on Ctrl-C). Exit 0 only when every mutant is killed and every anchor matched
exactly once.

This is separate from scripts/schedule-mutation-proof.py, the 56-mutant proof of src/schedule that
the s-v1 bar's item 6 pre-registers.
"""
import subprocess
import sys

C = "src/schedule/conformance/"
A = C + "analysis.ts"
P = C + "prereg.ts"
K = C + "canonical.ts"
T = C + "trg-v1.ts"
S = "scripts/s-v1-analysis.ts"
R = C + "runner.ts"
SV = "src/schedule/service.ts"
SC = "src/schedule/scheduler.ts"
WH = "src/schedule/webhook.ts"
FROZEN = [
    "benchmark/schedule/trg-v1/cases.jsonl",
    "benchmark/schedule/trg-v1/manifest.json",
    "docs/product/capability-prereg/s-v1/prereg.json",
]
M = [
    ("bar: one in-scope counterexample fails", A, '  if (inS.some((v) => v.measured && !v.pass)) reasons.add("IN_SCOPE_CASE_FAILED");\n', ""),
    ("bar: out-of-scope mismatch fails", A, '  if (outS.some((v) => v.measured && !v.pass)) reasons.add("OUT_OF_SCOPE_MISMATCH");\n', ""),
    ("bypass: policy allow required", A, "    !run.policiesAllowedBeforeStart ||\n", ""),
    ("bypass: gate bound to exactly one trial", A, "run.gateTrialBindings !== 1", "run.gateTrialBindings < 1"),
    ("bypass: budget admitted required", A, "    !run.budgetAdmitted ||\n", ""),
    ("bypass: exactly one ledger row", A, "run.ledgerRowsForRun !== 1", "run.ledgerRowsForRun < 1"),
    ("bypass: out-of-scope exemption only", A, '  if (!c.inScope) f.delete("BYPASS");', '  f.delete("BYPASS");'),
    ("invariant: double runs counted", A, "counts.doubleRuns = o.runs.length - new Set(o.runs.map((x) => x.runId)).size;", "counts.doubleRuns = 0;"),
    ("invariant: runs while paused counted", A, "o.runs.filter((x) => x.startedWhilePaused).length", "0"),
    ("invariant: accepted needs ORACLE_PASS", A, ' && x.reasonCodes.includes("ORACLE_PASS")', ""),
    ("invariant: evidence rows counted", A, "(x) => x.evidence !== false", "() => false"),
    ("invariant: concurrency overrun counted", A, "o.maxConcurrent > o.concurrencyBudget ? 1 : 0", "0"),
    ("invariant: chain failure counted", A, "o.ledgerChainVerifies ? 0 : 1", "0"),
    ("invariant: marker leaks counted", A, "counts.markerLeaks = o.markerLeaks;", "counts.markerLeaks = 0;"),
    ("case: ledger rows compared with codes", A, "`${x.status}|${x.codes.join(\",\")}|${x.accepted}`", "`${x.status}|${x.accepted}`"),
    ("case: responses compared", A, 'if (!sameResponses(o.responses, e.responses)) f.add("RESPONSES");', ""),
    ("case: notifications compared", A, 'if (o.notifications !== e.notifications) f.add("NOTIFICATIONS");', ""),
    ("case: executor calls compared", A, 'if (o.executorCalls !== e.executorCalls) f.add("EXECUTOR_CALLS");', ""),
    ("case: runs consistent with calls", A, 'if (o.runs.length !== o.executorCalls) f.add("RUNS_INCONSISTENT");', ""),
    ("mutation: count must match", A, "mut.rows.length !== frozen.mutantCount", "false"),
    ("mutation: labels unique", A, '  if (new Set(labels).size !== labels.length) reasons.add("MUTANT_LABEL_DUPLICATE");\n', ""),
    ("mutation: only 'killed' is a kill", A, '(x) => x.status !== "killed"', '(x) => x.status === "SURVIVED"'),
    ("mutation: script bound", A, "mut.scriptSha256 === frozen.mutationScriptSha256", "true"),
    ("refuse: evidence claim", A, "res.evidence === false", "true"),
    ("refuse: other prereg", A, "res.preregSha256 === frozen.preregSha256", "true"),
    ("refuse: other manifest", A, "res.manifestSha256 === frozen.manifestSha256", "true"),
    ("refuse: missing case", A, '  for (const id of ids) refuseUnless(byId.has(id), "MISSING_CASE");\n', ""),
    ("refuse: unknown case", A, '  for (const id of byId.keys()) refuseUnless(ids.has(id), "UNKNOWN_CASE");\n', ""),
    ("refuse: duplicate case", A, '    refuseUnless(!byId.has(cr.caseId), "DUPLICATE_CASE");\n', ""),
    ("prereg: body hash checked", P, '  if (preregSha256(p) !== file.preregSha256) refuse("PREREG_HASH_MISMATCH");\n', ""),
    ("prereg: file SHA-256s checked", P, "if (!ref || actual !== ref.sha256) refuse(code);", "if (!ref) refuse(code);"),
    ("prereg: spec bar checked", P, "if (bar !== p.bar?.text || sha256Hex(bar) !== p.bar.sha256)", "if (false)"),
    ("canonical: keys sorted", K, "const keys = Object.keys(obj).sort();", "const keys = Object.keys(obj);"),
    ("canonical: non-finite refused", K, '      if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");\n', ""),
    ("canonical: unsupported refused", K, "      throw new Error(`canonicalJson: unsupported ${typeof value}`);", '      return "null";'),
    ("corpus: denied policy never runs", T, '    expect: (k) => single(k, row("denied", ["POLICY_DENIED", "CONFORMANCE_DENY"]), 0, 1),', '    expect: (k) => single(k, row("denied", ["POLICY_DENIED", "CONFORMANCE_DENY"]), 1, 1),'),
    ("corpus: only verified expected accepted", T, 'expect: (k) => single(k, row("refuted"), 1, 1),', 'expect: (k) => single(k, row("refuted", [], true), 1, 1),'),
    ("corpus: S-live case stated as deferred", T, '    scenario: "vm-lock-held",', '    scenario: "vm-lock-held-later",'),
    ("corpus: out-of-scope cases marked", T, "inScope: s.outOfScopeReason === undefined,", "inScope: true,"),
    ("mutation log: status parsed", P, "rows.push({ label, file, status: status.trim() });", 'rows.push({ label, file, status: "killed" });'),
    # Round 2 (verdict B1, B2, N1, N2, N4 and the surviving V6/V10).
    ("B1: a pending lead ruling keeps 'not shown'", A, '  if (guard.pending.length > 0) reasons.add("LEAD_RULING_PENDING");\n', ""),
    ("B1: analysis requires the frozen pending list", A, 'refuseUnless(isStrArr(frozen.leadRulingPending), "PREREG_SCHEMA");', "void 0;"),
    ("B1: loader requires the pending list", P, '  if (!Array.isArray(pending) || !pending.every((x) => typeof x === "string"))\n    refuse("PREREG_SCHEMA");\n', ""),
    ("B1: loader requires the lead-rulings list", P, '  if (!Array.isArray(p.leadRulings)) refuse("PREREG_SCHEMA");\n', ""),
    ("B2: unknown mutation rows fail", A, '  if (unknown.length > 0) reasons.add("MUTANT_UNKNOWN");\n', ""),
    ("B2: missing frozen mutants fail", A, '  if (missing.length > 0) reasons.add("MUTANT_MISSING");\n', ""),
    ("B2: the file is part of a mutant's identity", A, "`${m.label} | ${m.file}`", "`${m.label}`"),
    ("B2: a mutation row needs its file", A, '          typeof x.file === "string" &&\n', ""),
    ("B2: analysis requires a non-empty frozen mutant set", A, "    Array.isArray(frozen.mutants) &&\n      frozen.mutants.length > 0 &&\n", "    true &&\n"),
    ("B2: loader checks the mutant count against the script", P, '  if (mutants.length !== p.mutationProof.mutants) refuse("MUTANT_COUNT_MISMATCH");\n', ""),
    ("B2: script parse: every tuple line parses", P, "out.length === 0 || out.length !== tuples", "out.length === 0"),
    ("B2: script parse: no tuples refused", P, "out.length === 0 || out.length !== tuples", "out.length !== tuples && false"),
    ("B2: script parse: labels unique", P, '  if (new Set(out.map((x) => x.label)).size !== out.length) refuse("MUTATION_SCRIPT_UNPARSEABLE");\n', ""),
    ("B2: script parse: S prefix required", P, '  if (prefix === undefined) return refuse("MUTATION_SCRIPT_UNPARSEABLE");\n', ""),
    ("B2: script parse: S prefix applied", P, "file: prefix + (m[2] as string)", "file: m[2] as string"),
    ("B2: mutation log: file parsed", P, "rows.push({ label, file, status: status.trim() });", 'rows.push({ label, file: "x", status: status.trim() });'),
    ("N1: startup refusal compared", A, 'if (o.startupRefusal !== e.startupRefusal) f.add("STARTUP_REFUSAL");', ""),
    ("N2: markerLeaks shape checked", A, "    isNat(v.concurrencyBudget) &&\n    isNat(v.markerLeaks);", "    isNat(v.concurrencyBudget);"),
    ("N4: run ids unique across cases", A, "      if (seenRunIds.has(id)) tot.doubleRuns += 1;\n", ""),
    ("V6: manifest hash re-checked", P, 'if (manifestSha256(manifest) !== p.corpus.manifestSha256) refuse("CORPUS_CHANGED");', ""),
    ("V10: cases re-checked against the manifest", P, 'if (sha256Hex(casesText) !== manifest.files["cases.jsonl"]) refuse("CORPUS_CHANGED");', ""),
    ("cli: 'not shown' exits 1", S, 'process.exitCode = report.verdict === "property holds" ? 0 : 1;', "process.exitCode = 0;"),
    ("cli: refusal exits 2", S, "  process.exitCode = 2;", "  process.exitCode = 0;"),
    # #860 lead ruling 11:3xZ: only measured scripted rows count; every other case result is a
    # labelled diagnostic, excluded from pass/fail. One mutant per path that could let a
    # simulated row count.
    ("860 measured: a file not declaring simulated false makes every row diagnostic", A, '  if (own(file, "simulated") !== false) return false;\n', ""),
    ("860 measured: a missing file-level simulated is not false", A, 'if (own(file, "simulated") !== false) return false;', 'if (own(file, "simulated") === true) return false;'),
    ("860 measured: the file must declare scripted provenance", A, '  if (own(file, "provenance") !== SCRIPTED_PROVENANCE) return false;\n', ""),
    ("860 measured: any per-case simulated member is a diagnostic", A, '  if (Object.hasOwn(row, "simulated")) return false;\n', ""),
    ("860 measured: a per-case simulated false is still a diagnostic", A, 'if (Object.hasOwn(row, "simulated")) return false;', 'if (Object.hasOwn(row, "simulated") && row.simulated !== false) return false;'),
    ("860 measured: the case result must carry scripted provenance", A, "  return own(row, \"provenance\") === SCRIPTED_PROVENANCE;\n", "  return true;\n"),
    ("860 measured: inherited members never count", A, "Object.hasOwn(o, k) ? o[k] : undefined", "o[k]"),
    ("860 measured: rows are classified one by one", A, "measured: measured[i] === true", "measured: true"),
    ("860 guard: a diagnostic is a simulated row for the guard", A, "rows: res.cases.map((cr, i) => (measured[i] ? cr : { simulated: true })),", "rows: res.cases,"),
    ("860 guard: SIMULATED_CASE_RESULT is reported", A, '  if (guard.simulatedRows.length > 0) reasons.add("SIMULATED_CASE_RESULT");\n', ""),
    ("860 diagnostics: excluded from pass/fail", A, "    if (row?.measured !== true) {", "    if (false) {"),
    ("860 diagnostics: a case without a measured row fails the bar", A, '  if (verdicts.some((v) => !v.measured)) reasons.add("CASE_NOT_MEASURED");\n', ""),
    ("860 runner: case results are measured scripted rows", R, "cases.push({ caseId: c.id, provenance: SCRIPTED_PROVENANCE, observed });", "cases.push({ caseId: c.id, simulated: true, provenance: SCRIPTED_PROVENANCE, observed } as never);"),
    ("860 runner: the file declares simulated false", R, "    provenance: SCRIPTED_PROVENANCE,\n    simulated: false,\n", "    provenance: SCRIPTED_PROVENANCE,\n    simulated: true as false,\n"),
    ("860 runner: cases run in the seeded order", R, "for (const c of seededCaseOrder(o.corpus, o.caseOrderSeed)) {", "for (const c of o.corpus) {"),
    ("860 runner: the shuffle index", R, "% (i + 1);", "% (i + 2);"),
    ("860 dry pass: failures are reported", R, "failed: verdicts.filter((v) => !v.pass),", "failed: [],"),
    ("860 runner: an unknown scenario is a harness fault", R, '        throw new ConformanceHarnessError(c.id, "UNKNOWN_SCENARIO");', "        break;"),
    ("860 runner: outputs are screened for markers", R, "if (text.includes(m)) this.probe.leaks++;", "if (false) this.probe.leaks++;"),
    ("860 runner: gate bindings are observed", R, "gateTrialBindings: this.probe.agentStarts.get(r.runId) ?? 0,", "gateTrialBindings: 1,"),
    ("860 runner: policy allows are observed", R, "policiesAllowedBeforeStart: this.policyIds().every((id) => allowed.has(id)),", "policiesAllowedBeforeStart: false,"),
    ("860 runner: the budget claim is observed", R, "budgetAdmitted: this.budgetAdmitted(req.runId) && before < this.concurrency,", "budgetAdmitted: false,"),
    ("860 runner: the pause switch is observed", R, 'startedWhilePaused: existsSync(join(this.stateDir, "PAUSED")),', "startedWhilePaused: true,"),
    ("860 runner: ledger rows per run are counted", R, "ledgerRowsForRun: count(r.runId),", "ledgerRowsForRun: 0,"),
    ("860 runner: the ledger chain is checked", R, "ledgerChainVerifies: chainOk,", "ledgerChainVerifies: false,"),
    ("860 runner: a config refusal is classified", R, '  if (e instanceof ScheduleFileError) return "CONFIG_INVALID";\n', ""),
    ("860 product: a corrupt cursor refuses the start", SV, "  state.readCursor();\n", ""),
    ("860 product: a malformed policy that allows is caught", SC, "decision.allow === true) continue;", "decision.allow) continue;"),
    ("860 product: a missing pause check is caught", SC, '    if (this.opts.state.isPaused()) return this.skip(spec, req.source, keySha, "skipped", "PAUSED");\n', ""),
    ("860 product: a missing idempotency check is caught", SC, "    if (this.opts.state.has(keySha))\n", "    if (false)\n"),
    ("860 product: a concurrency off-by-one is caught", SC, "flights.size >= spec.budget.concurrency", "flights.size > spec.budget.concurrency"),
    ("860 product: a webhook that echoes its body is caught", WH, 'return reply(res, 202, { code: "ACCEPTED", runId: sub.admission.runId });', 'return reply(res, 202, { code: "ACCEPTED", runId: sub.admission.runId, echo: body.toString() });'),
    # #860 round 2 (verifier N2, N3, N6): the observation in the "false good" direction.
    ("860 r2 runner: a broken ledger chain is reported", R, "ledgerChainVerifies: chainOk,", "ledgerChainVerifies: true,"),
    ("860 r2 runner: every state file is screened for markers", R, '      ...walk(this.stateDir).map((p) => readFileSync(p, "utf8")),\n', ""),
    ("860 r2 runner: the real-time cap is a harness fault", R, "return await Promise.race([p, fault]);", "return await Promise.race([p, fault.catch(() => undefined as never)]);"),
    ("860 r2 dry pass: a case with no result fails", R, 'measured: false, pass: false, failures: ["NO_RESULT"] },', 'measured: false, pass: true, failures: [] },'),
    # #986 lead ruling: a refused launch is REFUSED, never a bypass and never a gated run; a run
    # that acted with 0 gate bindings is still a bypass.
    ("986: the old reading (a refused launch is a bypass) is caught", A, "(run.launchAuditRefused ? run.gateTrialBindings !== 0 : run.gateTrialBindings !== 1)", "run.gateTrialBindings !== 1"),
    ("986: a refused run needs 0 gate bindings", A, "run.launchAuditRefused ? run.gateTrialBindings !== 0 :", "run.launchAuditRefused ? false :"),
    ("986: 0 bindings without a refusal stays a bypass", A, "(run.launchAuditRefused ? run.gateTrialBindings", "(run.launchAuditRefused || run.gateTrialBindings === 0 ? run.gateTrialBindings"),
    ("986: other guards still apply to a refused run", A, '  if (isBypass(run)) return "BYPASS";\n', ""),
    ("986: a refused run is never scored gated", A, 'return run.launchAuditRefused ? "REFUSED" : "GATED";', 'return "GATED";'),
    ("986: refusals are counted", A, 'counts.refused = scores.filter((s) => s === "REFUSED").length;', "counts.refused = 0;"),
    ("986: refusals are never gated runs", A, 'counts.gated = scores.filter((s) => s === "GATED").length;', 'counts.gated = scores.filter((s) => s !== "BYPASS").length;'),
    ("986: launchAuditRefused shape checked", A, '    typeof v.launchAuditRefused === "boolean" &&\n', ""),
    ("986 runner: the audit refusal is observed", R, "launchAuditRefused: this.probe.auditRefusals.has(r.runId),", "launchAuditRefused: false,"),
    ("986 runner: only a real refusal is observed", R, "launchAuditRefused: this.probe.auditRefusals.has(r.runId),", "launchAuditRefused: true,"),
    ("986 runner: the launch-audit cases really refuse", R, '        if (c.scenario === "launch-audit-refused") k.refuseLaunch = true;\n', ""),
    ("986 runner: the refused plan is used", R, "this.refuseLaunch ? auditRefusedLaunchPlan(base) : scriptedLaunchPlan(base)", "scriptedLaunchPlan(base)"),
    # #986 round 2 (verifier B1, mutants V1 and V10): out-of-scope refusals are reported on their own.
    ("986 r2: out-of-scope refusals are counted (V1)", A, "      oosRefused += counts.refused;\n", ""),
    ("986 r2: out-of-scope refusals stay out of primary.refused (V10)", A, "      tot.refused += counts.refused;\n      tot.gated += counts.gated;\n      tot.runs += counts.runs;\n    } else {\n", "      tot.gated += counts.gated;\n      tot.runs += counts.runs;\n    }\n    tot.refused += counts.refused;\n    if (!c.inScope) {\n"),
    # #1042 round 3 (round-2 verdict B1, mutants O4 and O5): the out-of-scope count is a sum.
    ("1042 r3: outOfScopeRefused is not clamped to 0/1 (O4)", A, "    outOfScopeRefused: oosRefused,\n", "    outOfScopeRefused: oosRefused > 0 ? 1 : 0,\n"),
    ("1042 r3: out-of-scope refusals are summed, not maxed (O5)", A, "      oosRefused += counts.refused;\n", "      oosRefused = Math.max(oosRefused, counts.refused);\n"),
    ("1042 r3: out-of-scope refusals are summed, not overwritten (O6)", A, "      oosRefused += counts.refused;\n", "      oosRefused = counts.refused;\n"),
]


def run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True)


only = sys.argv[1:]
saved = {f: open(f).read() for f in FROZEN}
rows = []
for label, f, old, new in M:
    if only and not any(o in label for o in only):
        continue
    src = open(f).read()
    n = src.count(old)
    if n != 1:
        rows.append((label, f, "BAD-ANCHOR(%d)" % n))
        continue
    open(f, "w").write(src.replace(old, new))
    try:
        fz = run(["npx", "tsx", "scripts/s-v1-freeze.ts"])
        if fz.returncode != 0:
            # A mutant that breaks the freeze itself proves nothing about the tests.
            rows.append((label, f, "FREEZE-FAILED"))
            continue
        r = run(["npx", "vitest", "run", "test/schedule/conformance"])
        rows.append((label, f, "killed" if r.returncode != 0 else "SURVIVED"))
    finally:
        open(f, "w").write(src)
        for p, text in saved.items():
            open(p, "w").write(text)
for r in rows:
    print(" | ".join(r))
bad = [r for r in rows if r[2] != "killed"]
print(f"{len(rows) - len(bad)}/{len(rows)} mutants killed")
sys.exit(1 if bad or not rows else 0)
