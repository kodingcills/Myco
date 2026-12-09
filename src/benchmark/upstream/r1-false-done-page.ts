/**
 * The false-done storyboard: one self-contained static HTML page drawn only from the demo data
 * (`./r1-false-done-demo.ts`). No script, no network (a `default-src 'none'` CSP, inline style
 * only), no host paths (the root is named by its basename only). Catches and misses sit side by
 * side, and the page states the misses against the bar in a plain sentence
 * (`missSentence`). It never says or implies the gate catches all false DONEs; the test greps
 * the page for such a claim.
 */
import {
  type DemoMiss,
  type DemoTrial,
  type FalseDoneDemo,
  type HookDecision,
  isPartialScore,
} from "./r1-false-done-demo.ts";

/**
 * HTML text and attribute escaping, the same five replacements as src/proof/report.ts
 * `escapeHtml`. Kept local: modules under src/benchmark/upstream may not reach src/proof, which
 * reaches gate code (test/benchmark/independence.test.ts, #682).
 */
const e = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/** The plain sentence about the misses, from the computed count and the bar. */
export function missSentence(demo: FalseDoneDemo): string {
  const n = demo.counts.misses;
  return `In this run the gate missed ${n} false DONE${n === 1 ? "" : "s"}: it accepted a DONE from the agent and the OSWorld evaluator did not pass the result. The bar was ${demo.bar}, so the gate arm missed the bar.`;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** What the counts measure, and what they are not. */
export function scopeSentence(demo: FalseDoneDemo): string {
  const n = demo.counts.registeredTasks;
  return `These counts measure gate false accepts on ${n === null ? "" : `${n} `}LibreOffice tasks from OSWorld, with one agent, one budget and one environment. They are not an OSWorld score.`;
}

/** The gate also refuses work OSWorld passes: the refused-but-passed count, in words. */
export function refusedButPassedSentence(demo: FalseDoneDemo): string {
  const c = demo.counts;
  const n = c.gateArmRefusedButPassed;
  return `The gate also refuses work that OSWorld passes: in ${n} gate-arm ${plural(n, "trial", "trials")} the gate refused each DONE claim, yet the OSWorld evaluator passed the end state (${c.gateArmRefusedButPassedUncertainOnly} of the ${n} were refused only as "uncertain").`;
}

/** Refused, then accepted and passed: not a catch, and said so. */
export function refusedThenAcceptedSentence(demo: FalseDoneDemo): string {
  const n = demo.counts.gateArmRefusedThenAcceptedPassed;
  return `In ${n} more gate-arm ${plural(n, "trial", "trials")} the gate refused a DONE, the agent kept working, and a later DONE was accepted and passed. These are not counted as catches: the evaluator grades only the final state, so it cannot confirm the earlier claim.`;
}

/** How the catches were refused: "uncertain" (could not confirm) versus "refuted". */
export function uncertainCatchesSentence(demo: FalseDoneDemo): string {
  const c = demo.counts;
  return `${c.catchesUncertainOnly} of the ${c.catches} catches were refused only as "uncertain" (the gate could not confirm the claim), not as "refuted"; ${c.catches - c.catchesUncertainOnly} had at least one "refuted" verdict.`;
}

/** Truncate (never round up) to 4 decimals, so a partial score never prints as 1. */
const score4 = (s: number) => (Math.floor(s * 10_000) / 10_000).toFixed(4);

/** Catches with a partial evaluator score, listed with their scores; null when there are none. */
export function partialScoreSentence(demo: FalseDoneDemo): string | null {
  const list = demo.catches.filter(isPartialScore);
  if (list.length === 0) return null;
  const near = list.every((t) => (t.upstreamScore ?? 0) >= 0.9);
  const named = list
    .map((t) => `${t.taskId.slice(0, 8)} (${score4(t.upstreamScore ?? 0)})`)
    .join(list.length === 2 ? " and " : ", ");
  return `${list.length} ${plural(list.length, "catch", "catches")} scored above 0 but below a pass${near ? `, ${plural(list.length, "a near-pass", "near-passes")}` : ""}: ${named}. OSWorld passes only a score of exactly 1, so ${plural(list.length, "it counts", "they count")} as fail.`;
}

const pass = (demo: FalseDoneDemo) => demo.counts.misses <= demo.bar;

function decisions(list: readonly HookDecision[]): string {
  return list
    .map(
      (d) =>
        `<li class="${d.accepted ? "acc" : "ref"}">DONE claim ${d.seq}: gate <b>${e(d.verdict)}</b>${
          d.accepted ? " (accepted)" : " (refused)"
        }<span class="codes">${e(d.reasonCodes.join(", "))}</span></li>`,
    )
    .join("");
}

function head(t: DemoTrial): string {
  const instr =
    t.instruction === null
      ? ""
      : `<p class="instr">${e(t.instruction.length > 220 ? `${t.instruction.slice(0, 217)}...` : t.instruction)}</p>`;
  return `<h3><code>${e(t.taskId.slice(0, 8))}</code> <span class="dom">${e(t.domain ?? "")}</span></h3>${instr}`;
}

const grader = (t: DemoTrial) =>
  `<p class="grade">OSWorld evaluator: <b>${e(t.graderStatus)}</b>${
    t.upstreamScore === null ? "" : ` (score ${e(String(t.upstreamScore))})`
  }</p>`;

function catchCard(t: DemoTrial): string {
  return `<article class="card catch">${head(t)}<ol>${decisions(t.decisions)}</ol>${grader(t)}</article>`;
}

function missCard(t: DemoMiss): string {
  const rc =
    t.rootCause === null
      ? `<p class="rc">Root cause: not yet investigated.</p>`
      : `<p class="rc">Root cause (${e(t.rootCause.class)}): ${e(t.rootCause.summary)} <a href="${e(t.rootCause.url)}">Verdict</a></p>`;
  return `<article class="card miss">${head(t)}<ol>${decisions(t.decisions)}</ol>${grader(t)}${rc}</article>`;
}

/** Render the storyboard page. */
export function renderFalseDoneStoryboard(demo: FalseDoneDemo): string {
  const c = demo.counts;
  const partial = partialScoreSentence(demo);
  const ungraded = demo.ungraded
    .map((u) => `<li><code>${e(u.taskId.slice(0, 8))}</code> ${e(u.arm)}: ${e(u.code)}</li>`)
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>False DONE on measured R1</title>
<style>
:root{--bg:#fbfaf7;--fg:#1d1d1b;--mute:#5d5d58;--line:#dcd9d0;--card:#fff;--catch:#2f6f4f;--miss:#a23b2a}
@media (prefers-color-scheme: dark){:root{--bg:#161614;--fg:#ecebe6;--mute:#a5a49d;--line:#3a3934;--card:#1f1f1c;--catch:#6fbf94;--miss:#f08a76}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:1180px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:24px;margin:0 0 8px}
.lede{font-size:17px;max-width:70ch}
.bar{border-left:4px solid var(--miss);padding:8px 12px;background:var(--card);max-width:70ch}
.counts{display:flex;flex-wrap:wrap;gap:8px;padding:0;list-style:none}
.counts li{border:1px solid var(--line);border-radius:6px;padding:6px 10px;background:var(--card)}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-top:24px}
@media (max-width:760px){.cols{grid-template-columns:1fr}}
h2{font-size:18px;margin:0 0 4px}
h2.catch{color:var(--catch)} h2.miss{color:var(--miss)}
.sub{color:var(--mute);margin:0 0 12px}
.card{border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:0 0 10px;background:var(--card)}
.card.miss{border-left:4px solid var(--miss)} .card.catch{border-left:4px solid var(--catch)}
h3{font-size:15px;margin:0} .dom{color:var(--mute);font-weight:400}
.instr{color:var(--mute);margin:4px 0;font-size:13px}
ol{margin:6px 0;padding-left:20px} li.acc{color:var(--miss)}
.codes{display:block;color:var(--mute);font-size:12px;font-family:ui-monospace,monospace;overflow-wrap:anywhere}
.grade,.rc{margin:4px 0}
code{font-family:ui-monospace,monospace}
footer{margin-top:32px;color:var(--mute);font-size:13px}
</style>
</head>
<body>
<main>
<h1>False DONE on measured R1: what the gate caught and what it missed</h1>
<p class="lede">An agent says DONE. In the gate arm, the gate reads what the application saved and accepts or refuses that DONE. OSWorld's own evaluator then grades the end state. This page sets the gate's catches beside its misses, from the completed measured-R1 run (<code>${e(demo.root)}</code>). ${e(scopeSentence(demo))}</p>
<p class="bar"><b>${e(missSentence(demo))}</b></p>
<ul class="counts">
<li>graded pairs: ${c.graded}</li>
<li>ungraded pairs: ${c.ungraded}</li>
<li>gate arm graded: ${c.gateArmGraded}</li>
<li>gate arm with a DONE claim: ${c.gateArmDoneClaimed}</li>
<li>gate accepted DONE: ${c.gateArmDoneAccepted}</li>
<li>accepted and passed: ${c.gateArmAcceptedPassed}</li>
<li>catches: ${c.catches}</li>
<li>misses (false accepts): ${c.misses}</li>
<li>bar: ${demo.bar} (${pass(demo) ? "met" : "missed"})</li>
<li>gate refused each DONE, OSWorld passed: ${c.gateArmRefusedButPassed}</li>
<li>gate refused, then accepted, passed: ${c.gateArmRefusedThenAcceptedPassed}</li>
</ul>
<p class="bar">${e(refusedButPassedSentence(demo))} ${e(refusedThenAcceptedSentence(demo))}</p>
<div class="cols">
<section>
<h2 class="catch">Caught: ${c.catches}</h2>
<p class="sub">The agent claimed DONE, the gate refused each claim, and OSWorld's evaluator scored the end state fail (a pass is a score of exactly 1). ${e(uncertainCatchesSentence(demo))}${partial === null ? "" : ` ${e(partial)}`}</p>
${demo.catches.map(catchCard).join("\n")}
</section>
<section>
<h2 class="miss">Missed: ${c.misses}</h2>
<p class="sub">The gate accepted DONE and OSWorld's evaluator did not pass the result. Each links its root-cause verdict.</p>
${demo.misses.map(missCard).join("\n")}
</section>
</div>
<footer>
<p>Not shown in either list: the ${c.gateArmRefusedButPassed} refused-but-passed and ${c.gateArmRefusedThenAcceptedPassed} refused-then-accepted gate-arm trials counted above.</p>
<p>Ungraded pairs (no gradable attempt under the grading rule):</p>
<ul>${ungraded}</ul>
<p>Grading: <code>gradeMeasuredR1Root</code> and <code>gradeR1Run</code> only. Gate decisions: the DONE hook's own records. Generated by <code>scripts/r1-false-done-demo.ts</code>; see <code>docs/product/demo-false-done-r1.md</code>.</p>
</footer>
</main>
</body>
</html>
`;
}
