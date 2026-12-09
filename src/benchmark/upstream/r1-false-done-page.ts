/**
 * The false-done storyboard: one self-contained static HTML page drawn only from the demo data
 * (`./r1-false-done-demo.ts`). No script, no network (a `default-src 'none'` CSP, inline style
 * only), no host paths (the root is named by its basename only). Catches and misses sit side by
 * side, and the page states the misses against the bar in a plain sentence
 * (`missSentence`). It never says or implies the gate catches all false DONEs; the test greps
 * the page for such a claim.
 */
import type { DemoMiss, DemoTrial, FalseDoneDemo, HookDecision } from "./r1-false-done-demo.ts";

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
<p class="lede">An agent says DONE. In the gate arm, the gate reads what the application saved and accepts or refuses that DONE. OSWorld's own evaluator then grades the end state. This page sets the gate's catches beside its misses, from the completed measured-R1 run (<code>${e(demo.root)}</code>).</p>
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
</ul>
<div class="cols">
<section>
<h2 class="catch">Caught: ${c.catches}</h2>
<p class="sub">The agent claimed DONE, the gate refused each claim, and OSWorld's evaluator confirms the task was not done.</p>
${demo.catches.map(catchCard).join("\n")}
</section>
<section>
<h2 class="miss">Missed: ${c.misses}</h2>
<p class="sub">The gate accepted DONE and OSWorld's evaluator did not pass the result. Each links its root-cause verdict.</p>
${demo.misses.map(missCard).join("\n")}
</section>
</div>
<footer>
<p>Not shown in either list: ${c.gateArmRefusedThenAcceptedPassed} gate-arm trials where the gate refused a DONE, the agent kept working, and a later DONE was accepted and passed (the evaluator grades only the final state, so it cannot confirm the earlier claim), and ${c.gateArmRefusedButPassed} where the gate refused each DONE claim but the evaluator passed the end state.</p>
<p>Ungraded pairs (no gradable attempt under the grading rule):</p>
<ul>${ungraded}</ul>
<p>Grading: <code>gradeMeasuredR1Root</code> and <code>gradeR1Run</code> only. Gate decisions: the DONE hook's own records. Generated by <code>scripts/r1-false-done-demo.ts</code>; see <code>docs/product/demo-false-done-r1.md</code>.</p>
</footer>
</main>
</body>
</html>
`;
}
