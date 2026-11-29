/**
 * Track S: THE ONE SWITCH for the pending lead ruling on property bars vs simulated case
 * results (GitHub #860, "Lead ruling needed, shared with Tracks T and C").
 *
 * The question: do scripted conformance runs of S's property bar count as that property's
 * evidence (never as a capability result, never as R1 evidence), or does a simulated case
 * result keep the bar at "not shown" for ever?
 *
 *  - `"pending"` (the default, and the behaviour before #860): the analysis applies the
 *    shared capability-analysis guard's rule 2 to every case result as it stands. A case
 *    result marked simulated (`simulated` present and not exactly `false`) adds
 *    `SIMULATED_CASE_RESULT` and blocks "property holds" (fail closed). The conformance runner
 *    marks every case result `simulated: true`, so its results never read "property holds".
 *  - `"scripted-case-results-are-property-evidence"`: only once the lead has ruled so, and the
 *    ruling is recorded in the s-v1 pre-registration's `leadRulings`. Case results that are
 *    simulated only because they come from the $0 scripted executor stop blocking the bar.
 *    Everything else still applies: the results file must declare `simulated: true` and
 *    `evidence: false`, the report says `evidence: false`, and the guard's rules 1 (pending
 *    rulings) and 3 (committed pre-registration hash) are unchanged.
 *
 * This file is one of the analysis modules the s-v1 pre-registration hashes, so flipping it
 * changes the pre-registration hash: it is allowed only before the first committed conformance
 * run (a re-freeze of s-v1); after that, the change is s-v2 (capability-spec §3 item 3).
 * Nothing else in the analysis reads the ruling: this constant is the only place to change.
 */

export type ScriptedCaseResultsRuling = "pending" | "scripted-case-results-are-property-evidence";

// ---------------------------------------------------------------------------------------------
// LEAD RULING SWITCH (#860). Default: "pending" (fail closed). Do not flip without the ruling.
export const SCRIPTED_CASE_RESULTS_RULING: ScriptedCaseResultsRuling = "pending";
// ---------------------------------------------------------------------------------------------
