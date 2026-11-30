/**
 * Live watch view: the page. Static HTML, CSS and JS, served from `/`, `/watch.css` and
 * `/watch.js` under a strict CSP (no inline script or style, no external origin).
 *
 * The script builds every node with `textContent` and `setAttribute`, never `innerHTML`, so
 * a value in the stream cannot become markup. It only ever issues GETs to its own origin:
 * `/api/events` (SSE), `/api/state` (polling fallback), `/frames/<run>/<n>` and
 * `/timeline/<run>` (replay scrubber).
 *
 * Replay (spec #589 B2): the scrubber steps frame by frame or jumps decision to decision, and
 * shows the decisions pinned at or before the current frame, from the server's join only (it
 * never guesses a pin). When the join is invalid it shows the code and pins nothing. Lines
 * after the last capture (`unanchored`, no anchor covers them) are listed apart by call number
 * only: never pinned, never a jump target, and their verdict is not shown.
 *
 * MOCK watermark (§2.6): every frame of a run is overlaid with a diagonal `MOCK` and the band
 * `MOCK · NOT EVIDENCE`. It comes off only when both marks say real: the state names the run in
 * `realRuns`, and that run's `/timeline` has arrived and says `mock: false`. Neither mark alone
 * is enough. With no timeline for the shown run (still loading, aborted, a non-2xx answer, or
 * just after a run switch) the watermark stays on, whatever the state says. The held timeline
 * is dropped on a run switch and on a failed refresh (#824 NB2), so a stale `mock: false`
 * from an earlier view can never keep it off.
 */

export const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Myco watch</title>
<link rel="stylesheet" href="/watch.css">
</head>
<body>
<header>
  <h1>Myco watch</h1>
  <span id="mode" class="pill">read-only</span>
  <span id="conn" class="pill">connecting</span>
</header>
<main>
  <section id="desk" aria-label="Agent desktop">
    <div class="bar">
      <label>Run <select id="run"></select></label>
      <label class="follow"><input id="follow" type="checkbox" checked> follow latest</label>
      <span id="frameinfo"></span>
    </div>
    <div id="screen"><img id="frame" alt="agent desktop frame"><p id="noframe">No frames yet.</p><div id="wm" class="wm" aria-hidden="true">MOCK</div><div id="wmband" class="wmband">MOCK · NOT EVIDENCE</div></div>
    <input id="scrub" type="range" min="0" max="0" value="0" aria-label="frame">
    <div class="steps">
      <button id="prevdec" type="button" title="previous decision">« decision</button>
      <button id="prevframe" type="button" title="previous frame">‹ frame</button>
      <button id="nextframe" type="button" title="next frame">frame ›</button>
      <button id="nextdec" type="button" title="next decision">decision »</button>
    </div>
    <div id="replay" aria-live="polite"><p id="joininfo" class="meta"></p><p id="pinned"></p><p id="unanchored" class="meta"></p></div>
  </section>
  <section id="timeline" aria-label="Gate timeline">
    <h2>Gate decisions</h2>
    <p id="summary"></p>
    <ol id="events"></ol>
  </section>
  <section id="pilot" aria-label="Pilot run" hidden>
    <div class="bar"><h2>Pilot run</h2><span id="psim" class="pill"></span><span id="plive" class="pill"></span></div>
    <p id="psummary"></p>
    <ol id="trials"></ol>
  </section>
</main>
<script src="/watch.js"></script>
</body>
</html>
`;

export const PAGE_CSS = `:root{--bg:#0f1115;--panel:#181b22;--fg:#e6e8ee;--muted:#9aa3b2;--ok:#3fb950;--bad:#f85149;--unk:#d29922;--line:#2a2f3a}
@media (prefers-color-scheme: light){:root{--bg:#f6f7f9;--panel:#fff;--fg:#1d2330;--muted:#5b6475;--line:#dde1e8}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
header{display:flex;gap:10px;align-items:center;padding:10px 16px;border-bottom:1px solid var(--line)}
h1{font-size:17px;margin:0 8px 0 0}h2{font-size:15px;margin:0 0 6px}
.pill{font-size:12px;padding:2px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}
main{display:grid;grid-template-columns:minmax(0,3fr) minmax(280px,2fr);gap:16px;padding:16px}
@media (max-width:860px){main{grid-template-columns:1fr}}
section{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px;min-width:0}
.bar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin-bottom:8px;color:var(--muted)}
select{background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:4px;padding:2px 4px}
#screen{background:#000;border-radius:6px;min-height:200px;display:flex;align-items:center;justify-content:center;overflow:hidden}
#frame{max-width:100%;height:auto;display:none}#noframe{color:#888}
#scrub{width:100%;margin-top:8px}
#screen{position:relative}
.wm{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font:900 96px/1 system-ui,sans-serif;letter-spacing:8px;color:rgba(248,81,73,.35);transform:rotate(-30deg);pointer-events:none;user-select:none}
.wmband{position:absolute;left:0;right:0;bottom:0;padding:3px 8px;background:rgba(248,81,73,.85);color:#fff;font:700 13px/1.4 ui-monospace,monospace;text-align:center;pointer-events:none}
.wm.off,.wmband.off{display:none}
.steps{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.steps button{background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:4px;padding:2px 8px;cursor:pointer}
#replay{margin-top:6px}#pinned{margin:4px 0 0}#unanchored{margin:4px 0 0}.pin{font-weight:600}.pin.verified{color:var(--ok)}.pin.refuted{color:var(--bad)}.pin.uncertain{color:var(--unk)}
#events{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;max-height:70vh;overflow:auto}
.ev{border:1px solid var(--line);border-left:4px solid var(--unk);border-radius:6px;padding:8px}
.ev.verified{border-left-color:var(--ok)}.ev.refuted{border-left-color:var(--bad)}
.ev .top{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline}
.verdict{font-weight:600;text-transform:uppercase;font-size:12px}
.verified .verdict{color:var(--ok)}.refuted .verdict{color:var(--bad)}.uncertain .verdict{color:var(--unk)}
.meta{color:var(--muted);font-size:12px}.codes{margin-top:4px;display:flex;flex-wrap:wrap;gap:4px}
.code{font:12px ui-monospace,monospace;padding:1px 6px;border-radius:4px;background:var(--bg);border:1px solid var(--line)}
.cps{display:flex;gap:3px;margin-top:6px;align-items:center}.cp{width:22px;height:18px;border-radius:3px;font-size:11px;display:flex;align-items:center;justify-content:center;color:#fff}
.cp.verified{background:var(--ok)}.cp.refuted{background:var(--bad)}
.retry{color:var(--unk);font-size:12px;font-weight:600}
#pilot{grid-column:1/-1}#pilot[hidden]{display:none}
#trials{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;max-height:60vh;overflow:auto}
.tr{border:1px solid var(--line);border-left:4px solid var(--line);border-radius:6px;padding:6px 8px}
.tr.verified{border-left-color:var(--ok)}.tr.refuted{border-left-color:var(--bad)}.tr.uncertain,.tr.fault{border-left-color:var(--unk)}
.pill.sim{color:var(--unk);border-color:var(--unk);font-weight:600}.pill.stale{color:var(--bad);border-color:var(--bad)}
`;

export const PAGE_JS = `"use strict";
(function () {
  var state = { runs: [], realRuns: [], events: [], omitted: 0, skipped: 0, logPresent: false, pilot: null, pilotRefused: false };
  var selected = null;
  var index = 0;
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = String(text);
    return n;
  }
  function runInfo() {
    for (var i = 0; i < state.runs.length; i++) if (state.runs[i].runId === selected) return state.runs[i];
    return null;
  }
  function renderRuns() {
    var sel = $("run");
    var ids = state.runs.map(function (r) { return r.runId; });
    if (selected === null || ids.indexOf(selected) < 0) selected = ids.length ? ids[0] : null;
    if (sel.options.length !== ids.length || ids.some(function (id, i) { return sel.options[i].value !== id; })) {
      while (sel.firstChild) sel.removeChild(sel.firstChild);
      ids.forEach(function (id) { var o = el("option", "", id); o.value = id; sel.appendChild(o); });
    }
    if (selected !== null) sel.value = selected;
  }
  var timeline = null;
  var timelineKey = "";
  // Numbers every /timeline request. A key can come back into use (run-p, run-q, run-p), so
  // only the request number says which request is the latest (#849 B1).
  var timelineReq = 0;
  function loadTimeline() {
    // A held timeline is only ever the shown run's: on a run switch it is dropped, so a run
    // seen earlier is never shown from its old view when it is selected again (#824 NB2).
    if (timeline !== null && timeline.runId !== selected) timeline = null;
    var info = runInfo();
    if (!info) { timeline = null; timelineKey = ""; return; }
    var key = selected + "|" + info.frames + "|" + state.events.length;
    if (key === timelineKey) return;
    timelineKey = key;
    var want = selected;
    var req = ++timelineReq;
    // An answer is used only while its request is the latest one sent: a superseded request's
    // late answer (say an older request's mock: false arriving after a newer one with the same
    // key answered or failed) is ignored, never shown.
    var stale = function () { return req !== timelineReq || want !== selected; };
    // A failed refresh (non-2xx, unreadable, aborted, or not this run's) drops the held
    // timeline too, so an earlier mock: false never keeps the watermark off; the next state
    // tries again.
    var failed = function () {
      if (stale()) return;
      timeline = null;
      timelineKey = "";
      renderFrame();
    };
    fetch("/timeline/" + encodeURIComponent(want), { method: "GET", credentials: "omit" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (t) {
        if (stale()) return;
        if (t && t.runId === want) { timeline = t; renderFrame(); } else failed();
      })
      .catch(failed);
  }
  function currentTimeline() { return timeline && timeline.runId === selected ? timeline : null; }
  function renderWatermark() {
    // On unless the state names the run in realRuns AND this run's timeline has arrived and
    // says mock: false. No timeline (still loading, aborted, an error, just after a run
    // switch) keeps it on.
    var t = currentTimeline();
    var realRuns = Array.isArray(state.realRuns) ? state.realRuns : [];
    var real = selected !== null && realRuns.indexOf(selected) >= 0 && t !== null && t.mock === false;
    $("wm").className = real ? "wm off" : "wm";
    $("wmband").className = real ? "wmband off" : "wmband";
  }
  function renderReplay() {
    var info = $("joininfo");
    var out = $("pinned");
    var after = $("unanchored");
    while (out.firstChild) out.removeChild(out.firstChild);
    after.textContent = "";
    var t = currentTimeline();
    if (t === null) { info.textContent = ""; return; }
    if (!t.joined) {
      info.textContent = "replay: frames and decisions not joined (" + t.code + "); nothing is pinned";
      return;
    }
    // Lines after the last capture: no anchor covers them, so they are never pinned or judged here.
    var loose = Array.isArray(t.unanchored) ? t.unanchored : [];
    if (loose.length) after.textContent = "after the last frame, not anchored to any capture (not pinned, verdict not shown): " +
      loose.map(function (d) { return "call " + d.call; }).join(", ");
    var upto = t.decisions.filter(function (d) { return d.frame === null || d.frame <= index; });
    var here = null;
    for (var i = 0; i < t.frames.length; i++) if (t.frames[i].frame === index) here = t.frames[i];
    info.textContent = "replay: " + upto.length + " of " + t.decisions.length + " decision(s) at or before this frame" +
      (here && here.straddles.length ? " · a decision landed while this frame was captured" : "");
    var last = upto.length ? upto[upto.length - 1] : null;
    if (last === null) { out.appendChild(el("span", "meta", "no decision yet")); return; }
    out.appendChild(el("span", "pin " + last.verdict, "call " + last.call + ": " + last.verdict));
    out.appendChild(el("span", "meta", " " + last.reasonCodes.join(" ") +
      (last.frame === null ? " · before the first frame" : " · pinned to frame " + (last.frame + 1)) +
      (last.namedAnotherTrial ? " · named another trial" : "")));
  }
  function setIndex(i) {
    var info = runInfo();
    var count = info ? info.frames : 0;
    $("follow").checked = false;
    index = Math.max(0, Math.min(i, count - 1));
    renderFrame();
  }
  function jump(dir) {
    var t = currentTimeline();
    if (t === null || !t.joined) return;
    var target = null;
    t.decisions.forEach(function (d) {
      if (d.frame === null) return;
      if (dir > 0 ? d.frame > index && (target === null || d.frame < target) : d.frame < index && (target === null || d.frame > target)) target = d.frame;
    });
    if (target !== null) setIndex(target);
  }
  function renderFrame() {
    renderFrameImage();
    renderWatermark();
    renderReplay();
  }
  function renderFrameImage() {
    var info = runInfo();
    var count = info ? info.frames : 0;
    var scrub = $("scrub");
    scrub.max = String(Math.max(0, count - 1));
    if ($("follow").checked) index = Math.max(0, count - 1);
    if (index > count - 1) index = Math.max(0, count - 1);
    scrub.value = String(index);
    var img = $("frame");
    if (count === 0) {
      img.style.display = "none"; $("noframe").style.display = "block";
      $("frameinfo").textContent = "";
      return;
    }
    var src = "/frames/" + encodeURIComponent(selected) + "/" + index;
    if (img.getAttribute("src") !== src) img.setAttribute("src", src);
    img.style.display = "block"; $("noframe").style.display = "none";
    $("frameinfo").textContent = "frame " + (index + 1) + " / " + count;
  }
  function renderEvents() {
    var list = $("events");
    while (list.firstChild) list.removeChild(list.firstChild);
    var shown = state.events.filter(function (e) { return selected === null || e.runId === selected; });
    shown.slice().reverse().forEach(function (e) {
      var li = el("li", "ev " + e.verdict);
      var top = el("div", "top");
      top.appendChild(el("span", "verdict", e.verdict));
      top.appendChild(el("span", "", e.accepted ? "accepted" : "not accepted"));
      top.appendChild(el("span", "meta", "#" + e.seq + " · call " + e.call));
      if (e.retry) top.appendChild(el("span", "retry", "retry"));
      li.appendChild(top);
      var meta = [e.runId];
      if (e.taskId) meta.push("task " + e.taskId);
      if (e.checkedAt) meta.push(e.checkedAt);
      li.appendChild(el("div", "meta", meta.join(" · ")));
      var codes = el("div", "codes");
      e.reasonCodes.forEach(function (c) { codes.appendChild(el("span", "code", c)); });
      li.appendChild(codes);
      if (e.checkpoints) {
        var cps = el("div", "cps");
        cps.appendChild(el("span", "meta", "checkpoints"));
        e.checkpoints.verdicts.forEach(function (cp) {
          var box = el("span", "cp " + cp.verdict, cp.checkpoint);
          box.setAttribute("title", "checkpoint " + cp.checkpoint + ": " + cp.verdict);
          cps.appendChild(box);
        });
        cps.appendChild(el("span", "meta", "last verified " + e.checkpoints.lastVerified + "/" + e.checkpoints.total));
        li.appendChild(cps);
      }
      list.appendChild(li);
    });
    var acc = shown.filter(function (e) { return e.accepted; }).length;
    $("summary").textContent = state.logPresent
      ? shown.length + " decision(s) for this run, " + acc + " accepted" + (state.skipped ? " · " + state.skipped + " other line(s) not shown" : "") + (state.omitted ? " · " + state.omitted + " earlier decision(s) not shown" : "")
      : "Waiting for the decision log…";
  }
  function trialLine(t) {
    var cls = t.state === "harness-fault" ? "fault" : t.gate && t.gate.verdict ? t.gate.verdict : "";
    var li = el("li", "tr " + cls);
    var top = el("div", "top");
    top.appendChild(el("span", "verdict", t.state === "decided" ? (t.gate && t.gate.verdict ? t.gate.verdict : "no verdict") : t.state));
    if (t.state === "decided") top.appendChild(el("span", "", t.accepted ? "accepted" : "not accepted"));
    if (t.harnessClass) top.appendChild(el("span", "code", t.harnessClass));
    var head = [t.arm ? "arm " + t.arm : null, t.trialKey, "attempt " + t.attempt].filter(Boolean);
    top.appendChild(el("span", "meta", head.join(" · ")));
    if (t.supersedes) top.appendChild(el("span", "retry", "re-run of " + t.supersedes));
    li.appendChild(top);
    var meta = [];
    if (t.taskId) meta.push("task " + t.taskId);
    if (t.says) meta.push("agent says " + t.says);
    if (t.gate) meta.push(t.gate.unregistrable ? "gate: unregistrable" : t.gate.called ? "gate called" : "gate not called");
    if (t.gate && t.gate.corrections) meta.push("corrections " + t.gate.corrections);
    if (t.grade) meta.push("grader " + t.grade);
    if (t.ledger) meta.push("attempt ledger " + t.ledger);
    if (t.wallClockS !== null) meta.push(t.wallClockS + " s");
    if (t.recovered) meta.push("closed on resume");
    if (meta.length) li.appendChild(el("div", "meta", meta.join(" · ")));
    if (t.actions) {
      var a = t.actions;
      var act = [];
      if (a.turns !== null) act.push(a.turns + " turn(s)");
      act.push(a.toolCalls.gate + " gate call(s)");
      if (a.toolCalls.other) act.push(a.toolCalls.other + " other tool call(s)");
      if (a.denied.gate + a.denied.other) act.push((a.denied.gate + a.denied.other) + " refused tool use(s)");
      li.appendChild(el("div", "meta", "actions: " + act.join(" · ")));
      if (a.gateCalls.length) {
        var codes = el("div", "codes");
        a.gateCalls.forEach(function (g, i) {
          codes.appendChild(el("span", "code", "call " + (i + 1) + ": " + (g.verdict || "no result") + (g.reasonCodes.length ? " " + g.reasonCodes.join(",") : "")));
        });
        li.appendChild(codes);
      }
    }
    return li;
  }
  function renderPilot() {
    var sec = $("pilot");
    var p = state.pilot;
    if (!p) {
      sec.hidden = !state.pilotRefused;
      if (state.pilotRefused) $("psummary").textContent = "The pilot view was refused by the backstop scan and is not shown.";
      return;
    }
    sec.hidden = false;
    var sim = $("psim");
    sim.textContent = p.simulated === true ? "SIMULATED · NOT EVIDENCE" : p.simulated === false ? "live run" : "no header yet";
    sim.className = "pill" + (p.simulated === true ? " sim" : "");
    var live = $("plive");
    if (p.live) {
      var bits = [p.live.runner || "runner?", p.live.state || "state?"];
      if (p.live.status) bits.push(p.live.status);
      if (p.live.stopCode) bits.push("stop " + p.live.stopCode);
      if (p.live.exitCode !== null) bits.push("exit " + p.live.exitCode);
      if (p.live.updatedAt) bits.push("heartbeat " + p.live.updatedAt);
      if (p.live.stale) bits.push("STALE");
      live.textContent = bits.join(" · ");
      live.className = "pill" + (p.live.stale ? " stale" : "");
    } else {
      live.textContent = "no heartbeat";
      live.className = "pill";
    }
    var c = p.counts;
    $("psummary").textContent = p.progressPresent
      ? c.decided + " decided · " + c.accepted + " accepted by the gate (not graded) · " + c.faulted + " harness fault(s) · " + c.running + " running" + (p.skipped ? " · " + p.skipped + " line(s) not shown" : "") + (p.omitted ? " · " + p.omitted + " earlier trial(s) not shown" : "")
      : "Waiting for the run's progress file…";
    var list = $("trials");
    while (list.firstChild) list.removeChild(list.firstChild);
    p.trials.slice().reverse().forEach(function (t) { list.appendChild(trialLine(t)); });
  }
  function render() { renderRuns(); loadTimeline(); renderFrame(); renderEvents(); renderPilot(); }
  function apply(text) {
    try { state = JSON.parse(text); render(); } catch (err) { /* ignore a bad message */ }
  }
  $("run").addEventListener("change", function () { selected = $("run").value; index = 0; render(); });
  $("scrub").addEventListener("input", function () { $("follow").checked = false; index = Number($("scrub").value) || 0; renderFrame(); });
  $("follow").addEventListener("change", renderFrame);
  $("prevframe").addEventListener("click", function () { setIndex(index - 1); });
  $("nextframe").addEventListener("click", function () { setIndex(index + 1); });
  $("prevdec").addEventListener("click", function () { jump(-1); });
  $("nextdec").addEventListener("click", function () { jump(1); });
  function poll() {
    fetch("/api/state", { method: "GET", credentials: "omit" })
      .then(function (r) { return r.text(); })
      .then(function (t) { $("conn").textContent = "polling"; apply(t); })
      .catch(function () { $("conn").textContent = "offline"; })
      .finally(function () { setTimeout(poll, 1000); });
  }
  if (typeof EventSource === "function") {
    var es = new EventSource("/api/events");
    es.addEventListener("state", function (m) { $("conn").textContent = "live"; apply(m.data); });
    es.onerror = function () { $("conn").textContent = "reconnecting"; };
  } else {
    poll();
  }
})();
`;
