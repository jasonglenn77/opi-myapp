// Project Closeout (12/14 rebuild to the approved mock): the office closes the
// books on a finished job.
//   Left   the jobs, by scope: Ready for closeout (the PM ticked "Ready for
//          closeout", or marked it complete the older way) · Past end, PM not
//          done (finished, the PM hasn't handed it over: nudge the PM) · Closed
//          with money left (to bill, crew owed or expenses still planned: Reopen)
//          · Closed (search, Reopen).
//   Right  one job: header (Documents, Open in Project Setup, Job history), six
//          KPI tiles, four step cards, "Needs a look" chips that jump to a step,
//          then the steps in four sections (PM handoff, Money in, Money out,
//          Close the books), each a row that opens (utils/stepcards.js, the
//          Project Setup look). "What closing will change" previews the effect
//          on Cash Flow and holds "Close the books" with the uncollected sign-off.
// Backend: backend/app/closeout/routes.py (steps, queue, close, reopen),
// closeout/books.py (what's behind each step, Clear leftover), closeout/ready.py
// (the PM's hand-off).
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import "../utils/project-drawer.js";          // the right-side panel styles (.pd-backdrop, .pd-panel, …)
import { openSetupOverlay } from "../utils/setup-overlay.js";
import { chip, C, money0, money2 } from "../utils/ui.js";
import { openDocsOverlay } from "../utils/docs-overlay.js";
import { openDocViewer, DOC_ICON } from "../utils/doc-viewer.js";
import { stepCardHtml, bindStepCards, STATE_ICON } from "../utils/stepcards.js";
import { modal, closeModal, toast } from "../utils/help.js";
import { mountHistory } from "./setup-history.js";

export { openDocsOverlay };   // moved to utils/docs-overlay.js (12/9), shared with Project Setup

const SCOPES = [["ready", "Ready for closeout"], ["past", "Past end, PM not done"], ["closed_money", "Closed with money left"], ["closed", "Closed"]];
const SECTIONS = [
  ["PM handoff", "check the PM's closeout work"],
  ["Money in", "every dollar of the contract invoiced and collected"],
  ["Money out", "crews paid, expenses paid, receipts matched"],
  ["Close the books", "final margin, what closing changes, sign-off"],
];
const PAST_SUB = [["all", "All"], ["recent", "Ended since 10/01/26"], ["open", "Older: money open"], ["paperwork", "Older: paperwork only"]];
const WONT_COLLECT = ["Customer short-paid / disputed", "Scope reduced, estimate not updated", "Billed under another job", "Bad debt / written off", "Other (say in the note)"];
const ANS = { done: ["Done", C.good], not_yet: ["Not yet", C.warn], na: ["N/A", C.quiet] };

// MM/DD/YY
const mdy = (s) => { if (!s) return "—"; const [y, m, d] = String(s).slice(0, 10).split("-"); return d ? `${m}/${d}/${y.slice(2)}` : String(s); };
const md = (s) => { if (!s) return ""; const [, m, d] = String(s).slice(0, 10).split("-"); return d ? `${m}/${d}` : ""; };
const done = (s) => s && s.state !== "todo";
// 12/14 (owner): a job closed with contract money never invoiced says so, with who
// signed off "we will not collect this", when, and why (the margin step's mark).
const person = (e) => (!e ? "someone" : String(e).split("@")[0].split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" "));
function uncollected(j) {
  if (!j || !j.closed) return null;
  const u = (j.money_left || []).find((x) => x.key === "unbilled");
  if (!u || !(u.amount > 1)) return null;
  const m = (j.steps || []).find((s) => s.key === "margin")?.mark || {};
  return { amount: u.amount, by: m.by_email, text: `Closed with ${money0(u.amount)} not collected — signed off by ${person(m.by_email)}${m.at ? ` on ${mdy(m.at)}` : ""}${m.note ? `: ${m.note}` : ""}` };
}

export async function closeoutPage(routeFn) {
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem("opi_closeout2") || "{}"); } catch (_) {}
  const want = new URLSearchParams(location.hash.split("?")[1] || "").get("job");   // links from the bell, cost alerts, Margins
  const st = {
    open: [], closed: null, counts: {}, meta: {},
    scope: SCOPES.some(([k]) => k === saved.scope) ? saved.scope : "ready", sub: "all", q: "",
    sel: want || saved.sel || null, extra: null, view: "job",
  };
  const remember = () => { try { sessionStorage.setItem("opi_closeout2", JSON.stringify({ scope: st.scope, sel: st.sel })); } catch (_) {} };

  setShell({
    title: "Project Closeout",
    subtitle: "The office closes the books on jobs the PM marked ready: every dollar invoiced and collected, crews and expenses paid, the PM's work checked, then Close the books.",
    bodyHtml: `<div id="coRoot" class="cox"><div class="card p-6 text-sm text-black/45">Loading the jobs…</div></div>`,
    routeFn,
  });
  const root = document.getElementById("coRoot");

  // ── data ────────────────────────────────────────────────────────────────
  async function loadClosed(force) {
    if (st.closed && !force) return;
    try { st.closed = (await api("/closeout/queue?closed=1")).jobs; } catch (_) { st.closed = []; }
  }
  async function load() {
    try {
      const d = await api("/closeout/queue");
      st.open = d.jobs; st.meta = d; st.counts = d.counts || {};
      if (st.scope.startsWith("closed")) await loadClosed(true);
      if (want && !all().some((j) => j.entity_id === want)) {
        await loadClosed();
        const j = all().find((x) => x.entity_id === want);
        if (j) st.scope = j.scope || (j.closed ? "closed" : "past");
        else { try { st.extra = await api(`/closeout/job/${encodeURIComponent(want)}`); } catch (_) { st.extra = null; } }
      } else if (want) {
        st.scope = (all().find((x) => x.entity_id === want) || {}).scope || st.scope;
      }
      if (!st.counts.ready && !want && st.scope === "ready" && !saved.scope) st.scope = "past";
      if (!st.sel || !all().some((j) => j.entity_id === st.sel)) st.sel = visible()[0]?.entity_id || (st.extra ? st.extra.entity_id : null);
      render();
    } catch (e) {
      root.innerHTML = `<div class="card p-6 text-sm text-rose-700">Couldn't load the jobs: ${esc(e?.message || String(e))}</div>`;
    }
  }
  const all = () => [...st.open, ...(st.closed || []), ...(st.extra ? [st.extra] : [])];
  const pool = () => (st.scope === "closed" ? (st.closed || []) : st.scope === "closed_money" ? (st.closed || []).filter((j) => j.scope === "closed_money") : st.open.filter((j) => j.scope === st.scope));
  function visible() {
    const q = st.q.trim().toLowerCase();
    let rows = pool();
    if (st.scope === "past" && st.sub !== "all") rows = rows.filter((j) => j.bucket === st.sub);
    if (q) rows = rows.filter((j) => `${j.name} ${j.dealer || ""} ${(j.pms || []).join(" ")}`.toLowerCase().includes(q));
    if (st.scope === "ready") rows = [...rows].sort((a, b) => String(a.ready?.at || a.pm_done || "").localeCompare(String(b.ready?.at || b.pm_done || "")));
    if (st.scope === "past") rows = [...rows].sort((a, b) => String(b.end || "").localeCompare(String(a.end || "")));
    return rows;
  }
  const current = () => all().find((j) => j.entity_id === st.sel) || null;

  // ── the page ────────────────────────────────────────────────────────────
  function render() {
    remember();
    root.innerHTML = `
      <div class="cox-flow" aria-label="Where this page sits"><span>Project Setup</span>→<span>Underway (PM)</span>→<span>PM: Ready for closeout</span>→<span class="on">Closeout: office closes the books</span>→<span>Closed</span></div>
      <div class="cox-grid">
        <aside class="card cox-list" id="coList">${listHtml()}</aside>
        <main id="coMain" class="min-w-0"></main>
      </div>`;
    bindList();
    renderMain();
  }

  function count(k) {
    if (k === "closed") return st.counts.closed != null ? (st.counts.closed || 0) + (st.counts.closed_money || 0) : "";
    return st.counts[k] ?? "";
  }
  function listHtml() {
    const rows = visible();
    const canBulk = st.meta.can_sign && (st.scope === "past" || st.scope === "ready") && rows.length > 0;
    const hint = st.scope === "past" ? `<div class="cox-hint">Ended, but the PM hasn't ticked “Ready for closeout”. They stay Underway; nudge the PM. Older jobs can be closed in bulk.</div>`
      : st.scope === "closed_money" ? `<div class="cox-hint">Closed jobs that still had money to bill or pay. Open A/R still counts in Cash Flow; the rest dropped out. Reopen brings the plans back.</div>`
      : st.scope === "closed" ? `<div class="cox-hint">Closed jobs, newest end first. Open one to Reopen it.</div>` : "";
    return `<div class="font-extrabold text-sm">Project Closeout</div><div class="cox-sub2">Office closes the books</div>
      <div class="cox-scope" role="group" aria-label="Which jobs">${SCOPES.map(([k, l]) => `<button type="button" data-scope="${k}" aria-pressed="${st.scope === k}">${l}${count(k) !== "" ? ` · ${count(k)}` : ""}</button>`).join("")}</div>
      <input class="input text-sm w-full" id="coQ" placeholder="Job #, customer or PM" aria-label="Search jobs" value="${esc(st.q)}">
      ${st.scope === "past" ? `<select class="input text-sm w-full mt-2" id="coSub" aria-label="Which past jobs">${PAST_SUB.map(([k, l]) => `<option value="${k}"${st.sub === k ? " selected" : ""}>${l}</option>`).join("")}</select>` : ""}
      ${hint}
      ${canBulk ? `<button type="button" class="pd-btn mt-1" id="coBulk" title="Close the books on every job in this list at once, with one note (jobs with money still planned are held back)">${rows.length === 1 ? "Close this one in bulk…" : `Close these ${rows.length} in bulk…`}</button>` : ""}
      <div id="coJobs">${rows.length ? rows.slice(0, 400).map(jobRow).join("") + (rows.length > 400 ? `<div class="cox-sub2 mt-2">${rows.length - 400} more: search to find them.</div>` : "") : `<div class="cox-sub2 mt-3">No jobs here.</div>`}</div>`;
  }
  function jobRow(j) {
    const m = j.money || {};
    const tag = j.closed ? ((j.money_left || []).length ? chip(`${money0((j.money_left || []).reduce((a, x) => a + x.amount, 0))} left`, C.warn) : chip("Closed", C.quiet))
      : m.unbilled > 1 ? chip(`${money0(m.unbilled)} to bill`, C.bad) : m.open_ar > 1 ? chip(`${money0(m.open_ar)} A/R`, C.info) : chip(`${j.done}/${j.total}`, C.quiet);
    const line2 = j.scope === "ready"
      ? `Ready ${md(j.ready?.at || j.pm_done)}${j.ready ? "" : " (marked complete)"} · ${j.done}/${j.total} done`
      : j.closed ? `Closed${j.closed_at ? ` ${mdy(j.closed_at)}` : ""} · ended ${mdy(j.end)}`
      : `Past end ${mdy(j.end)} · ${j.ready?.status === "sent_back" ? "sent back to the PM" : "PM not done"}`;
    return `<button type="button" class="cox-job${j.entity_id === st.sel ? " on" : ""}" data-key="${esc(j.entity_id)}" aria-current="${j.entity_id === st.sel}">
      <div class="flex items-start gap-2"><b class="min-w-0 flex-1 truncate">${esc(j.name)}</b>${tag}</div>
      <div class="s truncate">${esc([j.dealer, (j.pms || [])[0]].filter(Boolean).join(" · ") || "—")}</div>
      <div class="s">${esc(line2)}</div>${(() => { const u = uncollected(j); return u ? `<div class="s cox-unc" title="${esc(`${u.text}${u.by ? ` (${u.by})` : ""}`)}">${esc(u.text)}</div>` : ""; })()}</button>`;
  }
  function bindList() {
    const L = root.querySelector("#coList");
    L.querySelectorAll("[data-scope]").forEach((b) => b.addEventListener("click", async () => {
      st.scope = b.dataset.scope; st.view = "job";
      if (st.scope.startsWith("closed")) { L.querySelector("#coJobs").innerHTML = `<div class="cox-sub2 mt-3">Loading…</div>`; await loadClosed(); }
      if (!visible().some((j) => j.entity_id === st.sel)) st.sel = visible()[0]?.entity_id || null;
      if (st.scope === "closed_money") st.view = "review";
      render();
    }));
    const q = L.querySelector("#coQ");
    q.addEventListener("input", () => { st.q = q.value; L.querySelector("#coJobs").innerHTML = visible().slice(0, 400).map(jobRow).join("") || `<div class="cox-sub2 mt-3">No jobs here.</div>`; bindJobs(); });
    L.querySelector("#coSub")?.addEventListener("change", (e) => { st.sub = e.target.value; render(); });
    L.querySelector("#coBulk")?.addEventListener("click", bulkClose);
    bindJobs();
  }
  function bindJobs() {
    root.querySelectorAll(".cox-job").forEach((b) => b.addEventListener("click", () => {
      st.sel = b.dataset.key; st.view = "job"; remember();
      root.querySelectorAll(".cox-job").forEach((x) => x.classList.toggle("on", x === b));
      renderMain();
      if (window.matchMedia("(max-width: 1023px)").matches) root.querySelector("#coMain")?.scrollIntoView({ block: "start" });
    }));
  }

  function renderMain() {
    const main = root.querySelector("#coMain");
    if (!main) return;
    const fresh = main.cloneNode(false); main.replaceWith(fresh);    // drop the last job's listeners
    if (st.scope === "closed_money" && st.view === "review") { reviewView(fresh); return; }
    const j = current();
    if (!j) { fresh.innerHTML = `<div class="card p-6 text-sm text-black/50">${st.scope === "ready" ? "No job is marked ready for closeout. PMs tick “Ready for closeout” on the job in the Projects dashboard; jobs past their end date are under “Past end, PM not done”." : "Pick a job on the left."}</div>`; return; }
    jobView(fresh, j);
  }

  // ── Closed with money left: the review table (Reopen selected) ───────────
  function reviewView(el) {
    const rows = visible();
    const amt = (j, k) => ((j.money_left || []).find((x) => x.key === k) || {}).amount || 0;
    const tot = (k) => rows.reduce((a, j) => a + (k === "ar" ? (j.money?.open_ar || 0) : amt(j, k)), 0);
    el.innerHTML = `<div class="cox-head"><div><h1>Closed with money still planned</h1>
        <div class="sub">These jobs were closed while money was still to bill or pay. Their open QuickBooks invoices (A/R) still count in Cash Flow; the planned rows dropped out.</div></div>
        <div class="cox-acts"><button type="button" class="btn-primary" data-reopensel disabled>Reopen selected</button></div></div>
      <div class="card p-3">
        <div class="cox-infobox">Reopening puts the job back in Closeout and its plans back into Cash Flow, Invoice &amp; Pay Dates and Contractor Payments, so the office can finish it properly. Tick the jobs to reopen, or open one on the left.</div>
        ${rows.length ? `<div class="overflow-x-auto"><table class="cox-tbl"><thead><tr><th></th><th>Job</th><th>Ended</th><th>Closed</th><th class="n">To bill</th><th class="n">Open A/R (still counted)</th><th class="n">Crew owed</th><th class="n">Expenses planned</th></tr></thead><tbody>
          ${rows.map((j) => `<tr><td><input type="checkbox" data-rv="${esc(j.entity_id)}" aria-label="Reopen ${esc(j.name)}"></td>
            <td><button type="button" class="cox-link" data-openjob="${esc(j.entity_id)}">${esc(j.name)}</button></td><td>${mdy(j.end)}</td><td>${mdy(j.closed_at)}</td>
            <td class="n">${amt(j, "unbilled") ? `<b style="color:#be123c">${money0(amt(j, "unbilled"))}</b>` : "–"}</td><td class="n">${j.money?.open_ar > 1 ? money0(j.money.open_ar) : "–"}</td>
            <td class="n">${amt(j, "crew") ? money0(amt(j, "crew")) : "–"}</td><td class="n">${amt(j, "expenses") ? money0(amt(j, "expenses")) : "–"}</td></tr>`).join("")}
          <tr class="tot"><td></td><td>${rows.length} job${rows.length === 1 ? "" : "s"}</td><td></td><td></td><td class="n">${money0(tot("unbilled"))}</td><td class="n">${money0(tot("ar"))}</td><td class="n">${money0(tot("crew"))}</td><td class="n">${money0(tot("expenses"))}</td></tr>
          </tbody></table></div>` : `<div class="cox-sub2">No closed job has money still planned.</div>`}
        <div class="cox-sub2 mt-2">Expenses planned = Setup's expense schedule not yet spent (bills and card charges on the job).</div>
      </div>`;
    const btn = el.querySelector("[data-reopensel]");
    el.addEventListener("change", (e) => {
      if (!e.target.matches("[data-rv]")) return;
      e.target.closest("tr").classList.toggle("sel", e.target.checked);
      const n = el.querySelectorAll("[data-rv]:checked").length;
      btn.disabled = !n; btn.textContent = n ? `Reopen ${n} selected` : "Reopen selected";
    });
    el.addEventListener("click", (e) => {
      const o = e.target.closest("[data-openjob]");
      if (o) { st.sel = o.dataset.openjob; st.view = "job"; remember(); root.querySelectorAll(".cox-job").forEach((x) => x.classList.toggle("on", x.dataset.key === st.sel)); renderMain(); }
    });
    btn.addEventListener("click", () => {
      const ids = [...el.querySelectorAll("[data-rv]:checked")].map((x) => x.dataset.rv);
      reopenModal(ids.map((id) => all().find((j) => j.entity_id === id)).filter(Boolean));
    });
  }

  function reopenModal(jobs) {
    if (!jobs.length) return;
    const m = modal(`<div class="text-lg font-extrabold">Reopen ${jobs.length === 1 ? esc(jobs[0].name) : `${jobs.length} jobs`}</div>
      <div class="text-sm text-black/60 mt-1">The books open again: ${jobs.length === 1 ? "its" : "their"} plans come back into Cash Flow, Invoice &amp; Pay Dates and Contractor Payments, and Project Setup is editable. The steps the close marked Reviewed open again.</div>
      <label class="grid gap-1 mt-3 text-sm"><span class="font-semibold">Why reopen? (required, kept with the job)</span>
        <textarea data-note class="input" rows="2" placeholder="e.g. closed too early, still billing the last invoices"></textarea></label>
      <div class="text-xs text-rose-700 mt-1" data-msg></div>
      <div class="flex justify-end gap-2 mt-4"><button type="button" class="pd-btn" data-x>Cancel</button><button type="button" class="btn-primary" data-go>Reopen</button></div>`);
    m.querySelector("[data-go]").addEventListener("click", async (e) => {
      const note = m.querySelector("[data-note]").value.trim();
      if (!note) { m.querySelector("[data-msg]").textContent = "Say why."; return; }
      e.target.disabled = true; e.target.textContent = "Reopening…";
      const bad = [];
      for (const j of jobs) {
        try { await api(`/closeout/job/${encodeURIComponent(j.entity_id)}/reopen`, { method: "POST", body: JSON.stringify({ note }) }); }
        catch (er) { bad.push(`${j.name}: ${er?.message || er}`); }
      }
      closeModal(m);
      if (bad.length) alert(`Couldn't reopen:\n${bad.join("\n")}`);
      toast(`${jobs.length - bad.length} reopened: back in Closeout and Cash Flow.`);
      st.closed = null; st.view = "job";
      if (jobs.length === 1) st.sel = jobs[0].entity_id;
      await load();
    });
  }

  // ── one job ─────────────────────────────────────────────────────────────
  let D = null;
  const cache = {};
  const getDetail = (eid, fresh) => { if (fresh) delete cache[eid]; return (cache[eid] ||= api(`/closeout/job/${encodeURIComponent(eid)}/detail`).catch((e) => { delete cache[eid]; throw e; })); };
  const stepOf = (j, k) => j.steps.find((s) => s.key === k);
  const secSteps = (j, sec) => j.steps.filter((s) => s.group === sec);
  const openSteps = (j) => j.steps.filter((s) => s.key !== "margin" && s.state === "todo");

  function kpiHtml(j, d) {
    const m = j.money || {};
    const coll = Math.max(0, (m.invoiced || 0) - (m.open_ar || 0) - (m.retainage || 0));
    const left = (m.unbilled || 0) + (m.open_ar || 0) + (m.retainage || 0);
    const ests = d && d.invoiced && !d.invoiced.error ? new Set(d.invoiced.milestones.map((x) => x.estimate)).size : null;
    const crews = d && d.crews && !d.crews.error ? d.crews.crews.filter((c) => c.owed > 1).map((c) => c.crew) : [];
    const plan = d && d.plan && !d.plan.error ? d.plan : null;
    const expLeft = plan ? plan.still : (m.exp_planned_left || 0);
    const tile = (l, v, c, cls = "") => `<div class="card cox-kpi"><div class="l">${l}</div><div class="v ${cls}">${v}</div><div class="c">${c}</div></div>`;
    const fin = j.final_margin_pct, est = j.est_margin_pct;
    return `<div class="cox-kpis">
      ${tile("Contract", money0(m.contract), ests != null ? `${ests} accepted estimate${ests === 1 ? "" : "s"}` : "accepted estimates")}
      ${tile("Collected", money0(coll), m.contract ? `${Math.round((100 * coll) / m.contract)}% of contract` : "no contract")}
      ${tile("Still to collect", money0(left), `${money0(m.unbilled)} not invoiced · ${money0(m.open_ar)} A/R${m.retainage > 1 ? ` · ${money0(m.retainage)} retainage` : ""}`, left > 1 ? "bad" : "good")}
      ${tile("Crew owed", money0((m.crew_deal_owed || 0) + (m.crew_billed || 0)), m.crew_billed > 1 ? `${money0(m.crew_billed)} billed in QuickBooks, not paid yet` : crews.length ? esc(crews.join(", ")) : m.crew_deal_owed > 1 ? "on the crew pay lines" : "every crew paid", (m.crew_deal_owed || 0) + (m.crew_billed || 0) > 1 ? "bad" : "")}
      ${tile("Expenses still planned", money0(expLeft), plan ? `${money0(plan.spent)} spent of ${money0(plan.planned)} planned` : `${money0(m.exp_spent)} spent`, expLeft > 1 ? "bad" : "")}
      ${tile("Margin", j.closed && fin != null ? `${fin.toFixed(1)}%` : m.unbilled > 1 || fin == null ? "—" : `${fin.toFixed(1)}%`,
        j.closed ? `final${est != null ? `, ${est.toFixed(1)}% estimated` : ""}` : m.unbilled > 1 ? `final once all is billed${est != null ? ` (est. ${est.toFixed(1)}%)` : ""}` : est != null ? `vs ${est.toFixed(1)}% estimated` : "")}
    </div>`;
  }
  function cardsHtml(j) {
    return `<div class="cox-cards">${SECTIONS.map(([sec]) => { const ss = secSteps(j, sec);
      return `<div class="card cox-sc"><h3>${sec}<span>${ss.filter(done).length}/${ss.length}</span></h3>
        ${ss.map((s) => `<button type="button" class="cox-sl" data-go="${s.key}">${STATE_ICON[s.state] || STATE_ICON.todo}<span>${esc(s.label)}</span></button>`).join("")}</div>`; }).join("")}</div>`;
  }
  function lookHtml(j, d) {
    const m = j.money || {}, out = [];
    const S = (k) => stepOf(j, k) || {};
    const noDate = d && d.invoiced && !d.invoiced.error ? d.invoiced.milestones.filter((x) => x.remaining > 1 && !x.invoice_date).length : 0;
    if (j.closed) return `<b>Books closed</b>${chip("Reopen it to change anything", C.quiet)}`;
    if (S("pm_ready").state === "todo") out.push(chip(j.ready?.status === "sent_back" ? "Sent back to the PM" : "PM hasn't marked it ready", C.info) + "|pm_ready");
    if (m.unbilled > 1) out.push(chip(`${money0(m.unbilled)} never invoiced${noDate ? ` · ${noDate} milestone${noDate === 1 ? " has" : "s have"} no date` : ""}`, C.bad) + "|final_invoice");
    if (m.open_ar > 1) out.push(chip(`${money0(m.open_ar)} sent, waiting on payment`, C.warn) + "|paid");
    if (m.retainage > 1) out.push(chip(`${money0(m.retainage)} retainage held`, C.warn) + "|retainage");
    if (S("change_orders").state === "todo") out.push(chip("Change order pending", C.warn) + "|change_orders");
    if (m.crew_deal_owed > 1) { const cr = d && d.crews && !d.crews.error ? d.crews.crews.find((c) => c.owed > 1) : null;
      out.push(chip(`${money0(m.crew_deal_owed)} crew pay owed${cr ? ` to ${cr.crew}${cr.lines[0]?.date ? ` (pay date ${md(cr.lines[0].date)})` : ""}` : ""}`, C.warn) + "|crew_paid"); }
    const expLeft = d && d.plan && !d.plan.error ? d.plan.still : m.exp_planned_left;
    if (expLeft > 1) out.push(chip(`${money0(expLeft)} of planned expenses not spent`, C.warn) + "|expenses");
    if (m.bills_open > 1) out.push(chip(`${money0(m.bills_open)} of bills unpaid`, C.warn) + "|expenses");
    if (m.receipts_open) out.push(chip(`${m.receipts_open} receipt${m.receipts_open === 1 ? "" : "s"} not matched`, C.warn) + "|receipts");
    if (S("media").state === "todo") out.push(chip("Marketing videos not filed", C.quiet) + "|media");
    if (S("completion_form").state === "todo") out.push(chip("No completion form", C.quiet) + "|completion_form");
    if (S("signoff").state === "todo") out.push(chip("100% sign-off missing", C.quiet) + "|signoff");
    if (j.needs_reason && S("margin_review").state === "todo") out.push(chip(`Margin ${j.gap_pts > 0 ? "+" : ""}${j.gap_pts} pts off: needs a reason`, C.warn) + "|margin_review");
    return `<b>Needs a look</b>${out.length ? out.map((x) => { const [h, k] = x.split("|"); return `<button type="button" data-go="${k}" title="Open the step">${h}</button>`; }).join("") : chip("Nothing: ready to close", C.good)}`;
  }
  const secHead = (j, sec, sum) => { const ss = secSteps(j, sec), n = ss.filter(done).length;
    return `<svg class="sc-chev" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M7 5l5 5-5 5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
      <h2>${sec}</h2>${chip(`${n}/${ss.length}`, n === ss.length ? C.good : C.warn)}<span class="sum">${sum}</span>`; };

  function headParts(j, s) {
    const acts = [];
    const can = st.meta.can_sign;
    if (!j.closed && s.key !== "margin") {
      if (s.state === "todo") {
        if (s.key === "signoff") { if (can) acts.push(`<button type="button" class="pd-btn" data-mark="done" data-step="signoff">Sign off</button>`); }
        else if (s.key === "customer_docs") acts.push(`<button type="button" class="pd-btn" data-mark="done" data-step="customer_docs">Mark checked</button>`);
        else if (s.key === "margin_review" && j.needs_reason) acts.push(`<button type="button" class="pd-btn" data-go="margin_review">Give the reason…</button>`);
        else acts.push(`<button type="button" class="pd-btn" data-mark="reviewed" data-step="${s.key}">Mark reviewed</button>`);
      } else if (s.mark && s.mark.status !== "noted") acts.push(`<button type="button" class="cox-link" data-mark="" data-step="${s.key}">Undo</button>`);
    }
    const mk = s.mark && s.mark.status !== "noted" ? `<div class="text-[11px] text-black/45 mt-0.5">${s.mark.status === "reviewed" ? "Reviewed" : s.mark.status === "not_needed" ? "Not needed" : "Marked"} by ${esc(s.mark.by_email || "")} ${s.mark.at ? mdy(s.mark.at) : ""}${s.mark.note ? `: ${esc(s.mark.note)}` : ""}</div>` : "";
    return { key: s.key, state: s.key === "margin" ? (j.closed ? "done" : "todo") : s.state, label: s.label, detail: s.key === "margin" ? impactLine(j, D?.d) : s.why, actions: acts.join(""), extra: mk };
  }
  function impactLine(j, d) {
    if (j.closed) return "Books closed";
    const im = d && d.impact && !d.impact.error ? d.impact : null;
    if (!im) return "Loading what closing drops…";
    const inn = im.in.weekly + im.in.past + im.in.undated, out = im.crew.weekly + im.crew.past + im.expense.weekly + im.expense.past + im.out_undated;
    return inn < 1 && out < 1 ? "Nothing left: closing changes no Cash Flow numbers" : `Closing drops ${money0(inn)} in and ${money0(out)} out of the job's plans`;
  }

  function jobView(el, j) {
    D = { j, d: null };
    const pm = (j.pms || []).join(", ") || "PM not set";
    const rd = j.ready;
    const sub = [pm, j.start ? `worked ${mdy(j.start)} – ${mdy(j.end)}` : null,
      rd && rd.status === "ready" ? `PM marked ready for closeout ${mdy(rd.at)}` : j.pm_done ? `PM marked complete ${mdy(j.pm_done)}` : rd && rd.status === "sent_back" ? `sent back to the PM ${mdy(rd.cleared_at)}` : "PM hasn't marked it ready"].filter(Boolean).join(" · ");
    el.innerHTML = `
      ${st.scope === "closed_money" ? `<button type="button" class="pd-btn mb-2" data-backreview>← Closed with money left</button>` : ""}
      <div class="cox-head"><div class="min-w-0"><h1>${esc(j.name)}</h1><div class="sub">${esc(sub)}</div></div>
        <div class="cox-acts">
          <button type="button" class="pd-btn" data-act="docs" title="The job's Documents folders, over this page">Documents</button>
          <a class="pd-btn" href="#/setup?job=${encodeURIComponent(j.entity_id)}">Open in Project Setup</a>
          <button type="button" class="pd-btn" data-act="history" title="Estimates, POs, Job Schedule, crew pay and invoices on one page (read-only)">Job history</button>
        </div></div>
      ${j.closed ? closedBanner(j) : ""}
      <div data-kpis>${kpiHtml(j, null)}</div>
      <div data-cards>${cardsHtml(j)}</div>
      <div class="card cox-look" data-look>${lookHtml(j, null)}</div>
      <section class="card p-4 mb-3" data-history hidden><div class="flex items-center gap-2"><h3 class="su-h flex-1">Job history</h3><button type="button" class="cox-link" data-histclose>Close</button></div><div class="mt-2" data-histbody></div></section>
      ${SECTIONS.map(([sec, sum]) => { const ss = secSteps(j, sec); const open = !j.closed && ss.some((s) => s.state === "todo" || s.key === "margin");
        return `<section class="card cox-sec${open ? " open" : ""}" data-sec="${sec}">
          <button type="button" class="cox-sech" data-sectoggle aria-expanded="${open}">${secHead(j, sec, sum)}</button>
          <div class="cox-secb" data-secbody${open ? "" : " hidden"}>${ss.map((s) => stepCardHtml({ ...headParts(j, s), open: false })).join("")}</div></section>`; }).join("")}`;

    el.querySelector("[data-backreview]")?.addEventListener("click", () => { st.view = "review"; renderMain(); });
    D.cards = bindStepCards(el, { onOpen: async (key, body) => { const d = await getDetail(j.entity_id); (BODY[key] || (() => { body.innerHTML = ""; }))(j, d, body); } });
    const hist = el.querySelector("[data-history]");
    el.addEventListener("click", async (e) => {
      const a = e.target.closest("[data-act]");
      if (a) {
        if (a.dataset.act === "docs") openDocsOverlay(j.entity_id, j.name);
        if (a.dataset.act === "history") {
          hist.hidden = !hist.hidden;
          if (!hist.hidden) { const b = hist.querySelector("[data-histbody]"); if (!b.dataset.loaded) { b.dataset.loaded = "1"; mountHistory(b, j.entity_id); } hist.scrollIntoView({ behavior: "smooth", block: "start" }); }
        }
        return;
      }
      if (e.target.closest("[data-histclose]")) { hist.hidden = true; return; }
      const g = e.target.closest("[data-go]");
      if (g) { e.preventDefault(); go(g.dataset.go); return; }
      const t = e.target.closest("[data-sectoggle]");
      if (t) { setSec(t.closest("[data-sec]"), t.getAttribute("aria-expanded") !== "true"); return; }
      const b = e.target.closest("[data-mark]");
      if (b) { e.preventDefault(); await mark(j, b.dataset.step, b.dataset.mark || null, b); }
    });
    el.querySelector("[data-reopen]")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const f = ev.currentTarget, note = f.note.value.trim(), msg = f.querySelector("[data-rmsg]");
      if (!note) { msg.textContent = "Say why."; return; }
      f.querySelector("button").disabled = true; msg.textContent = "Reopening…";
      try {
        await api(`/closeout/job/${encodeURIComponent(j.entity_id)}/reopen`, { method: "POST", body: JSON.stringify({ note }) });
        toast("Reopened: back in Closeout and Cash Flow.");
        st.closed = null; delete cache[j.entity_id]; await load();
      } catch (er) { f.querySelector("button").disabled = false; msg.textContent = `Couldn't reopen: ${er?.message || er}`; }
    });
    // the money step and "What closing will change" start open (the mock)
    if (!j.closed) {
      const first = j.steps.find((s) => s.group !== "PM handoff" && s.state === "todo" && s.key !== "margin");
      if (first) D.cards.open(first.key, { scroll: false });
      D.cards.open("margin", { scroll: false });
    }
    getDetail(j.entity_id).then((d) => {
      if (!D || D.j !== j) return;
      D.d = d;
      el.querySelector("[data-kpis]").innerHTML = kpiHtml(j, d);
      el.querySelector("[data-look]").innerHTML = lookHtml(j, d);
      D.cards.setHead("margin", headParts(j, stepOf(j, "margin")));
    }).catch(() => {});
  }
  function setSec(sec, on) {
    if (!sec) return;
    sec.classList.toggle("open", on);
    sec.querySelector("[data-sectoggle]").setAttribute("aria-expanded", String(on));
    sec.querySelector("[data-secbody]").hidden = !on;
  }
  function go(key) {
    const el = root.querySelector("#coMain");
    const s = D && stepOf(D.j, key);
    if (!el || !s) return;
    setSec(el.querySelector(`[data-sec="${CSS.escape(s.group)}"]`), true);
    D.cards.open(key, { scroll: false });
    const c = el.querySelector(`.sc[data-sc="${CSS.escape(key)}"]`);
    if (!c) return;
    c.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    c.classList.remove("cox-flash"); void c.offsetWidth; c.classList.add("cox-flash");
  }
  function closedBanner(j) {
    const m = stepOf(j, "margin")?.mark || {};
    const unc = uncollected(j);
    const left = (j.money_left || []).filter((x) => !(unc && x.key === "unbilled"));
    return `<div class="cox-banner" style="background:#f1f5f9"><b>Books closed</b>${m.by_email ? ` by ${esc(m.by_email)}` : ""}${m.at ? ` on ${mdy(m.at)}` : ""}${m.note ? ` (“${esc(m.note)}”)` : ""}. Its plans are out of Cash Flow and Project Setup is read-only.
      ${unc ? `<div class="mt-1 cox-unc" title="${esc(unc.by || "")}"><b>${esc(unc.text)}</b></div>` : ""}
      ${left.length ? `<div class="mt-1" style="color:#92400e">Still planned when it closed: ${esc(left.map((x) => x.text).join(" · "))}.</div>` : ""}
      <form class="flex flex-wrap gap-2 mt-2" data-reopen><input class="input text-sm flex-1" style="min-width:220px" name="note" maxlength="500" placeholder="Why reopen? e.g. closed too early, still billing the last invoices" aria-label="Why reopen">
        <button type="submit" class="btn-primary">Reopen</button><span class="text-xs self-center" data-rmsg></span></form></div>`;
  }

  async function mark(j, step, status, btn, extra = {}) {
    if (btn) btn.disabled = true;
    try {
      const row = await api(`/closeout/job/${encodeURIComponent(j.entity_id)}/step/${step}`, { method: "POST", body: JSON.stringify({ status, note: extra.note || null, reason: extra.reason || null, accept_uncollected: extra.accept || null }) });
      Object.assign(j, row);
      if (row.closed) {
        toast("Books closed · find it under Closed.");
        st.closed = null; delete cache[j.entity_id];
        await load();
        return row;
      }
      if (!extra.quiet) toast(status ? (status === "reviewed" ? "Marked reviewed" : "Saved") : "Undone");
      refreshHeads(j);
      return row;
    } catch (er) {
      if (btn) btn.disabled = false;
      if (!extra.quiet) alert(`Couldn't save: ${er?.message || er}`);
      throw er;
    }
  }
  function refreshHeads(j) {
    const el = root.querySelector("#coMain");
    if (!el || !D || D.j !== j) return;
    el.querySelector("[data-kpis]").innerHTML = kpiHtml(j, D.d);
    el.querySelector("[data-cards]").innerHTML = cardsHtml(j);
    el.querySelector("[data-look]").innerHTML = lookHtml(j, D.d);
    for (const [sec, sum] of SECTIONS) { const h = el.querySelector(`[data-sec="${CSS.escape(sec)}"] [data-sectoggle]`); if (h) h.innerHTML = secHead(j, sec, sum); }
    for (const s of j.steps) D.cards.setHead(s.key, headParts(j, s));
    const close = el.querySelector("[data-closebox]");
    if (close && D.d) paintClose(j, D.d, close);
    const L = root.querySelector("#coJobs"); if (L) { L.innerHTML = visible().slice(0, 400).map(jobRow).join(""); bindJobs(); }
  }
  async function reloadJob(j) {
    try {
      const row = await api(`/closeout/job/${encodeURIComponent(j.entity_id)}`);
      Object.assign(j, row);
      const d = await getDetail(j.entity_id, true);
      if (D && D.j === j) { D.d = d; jobView(root.querySelector("#coMain"), j); }
      const L = root.querySelector("#coJobs"); if (L) { L.innerHTML = visible().slice(0, 400).map(jobRow).join(""); bindJobs(); }
    } catch (_) { /* the next load catches up */ }
  }

  // ── step bodies ─────────────────────────────────────────────────────────
  const err = (x) => (x && x.error ? `<div class="text-xs text-rose-700">Couldn't load this: ${esc(x.error)}</div>` : "");
  const tbl = (heads, rows, empty) => (rows.length ? `<div class="overflow-x-auto"><table class="cox-tbl"><thead><tr>${heads.map((h) => `<th class="${h.startsWith(">") ? "n" : ""}">${esc(h.replace(/^>/, ""))}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>` : `<div class="cox-sub2">${empty}</div>`);
  const n = (v, cls = "") => `<td class="n ${cls}">${v}</td>`;
  const docBtn = (f) => `<button type="button" class="pd-btn su-doc" data-doc="${f.id}" data-fn="${esc(f.filename)}" title="${esc(f.filename)}">${DOC_ICON}<span class="truncate">${esc(f.filename)}</span></button>`;
  const wireDocs = (el) => el.querySelectorAll("[data-doc]").forEach((b) => b.addEventListener("click", () => openDocViewer({ id: Number(b.dataset.doc), filename: b.dataset.fn })));
  const nice = (f) => (f || "Top folder").split("/").map((p) => p.replace(/^\d+_/, "").replace(/_/g, " ")).join(" › ");
  const setupBtn = (label, tab) => `<button type="button" class="pd-btn" data-setup="${tab || ""}">${label}</button>`;
  const wireSetup = (j, body) => body.querySelectorAll("[data-setup]").forEach((b) => b.addEventListener("click", () =>
    openSetupOverlay({ qboId: j.entity_id, name: j.name, moneyTab: b.dataset.setup || undefined, onClose: (changed) => { if (changed) reloadJob(j); } })));

  const BODY = {
    pm_ready(j, d, body) {
      const r = j.ready;
      const rows = (r?.checklist || []).map((i) => `<tr><td>${esc(i.label)}</td><td>${chip(...(ANS[i.status] || [i.status, C.quiet]))}</td><td class="cox-sub2">${esc(i.note || "")}</td></tr>`);
      body.innerHTML = r && r.status === "ready" ? `
          <div class="cox-hint">From the PM's closeout checklist. A job reaches “Ready for closeout” when its PM ticks it on the job in the Projects dashboard; it no longer moves here on its own after the end date.</div>
          <div class="text-sm"><b>${esc(r.by || "The PM")}</b> marked it ready on ${mdy(r.at)}. The office and the execs were notified.${r.note ? ` Note: “${esc(r.note)}”` : ""}</div>
          <div class="mt-2">${tbl(["PM checklist item", "Status", "PM's note"], rows, "")}</div>
          ${j.closed ? "" : `<form class="flex flex-wrap gap-2 mt-3" data-sendback><input class="input text-sm flex-1" style="min-width:220px" name="note" maxlength="500" placeholder="What does the PM still need to do?" aria-label="Note for the PM">
            <button type="submit" class="pd-btn">Send back to the PM</button><span class="text-xs self-center" data-smsg></span></form>
            <div class="cox-sub2 mt-1">Sending it back takes it off this list and alerts the PM with your note.</div>`}`
        : j.pm_done ? `<div class="text-sm">The PM marked it complete on ${mdy(j.pm_done)} (the older “Mark complete”, before the closeout checklist), so it counts as ready.</div>`
        : `${r && r.status === "sent_back" ? `<div class="cox-warnbox">Sent back to the PM by ${esc(r.cleared_by || "the office")} on ${mdy(r.cleared_at)}: “${esc(r.cleared_note || "")}”</div>` : ""}
          ${r && r.status === "withdrawn" ? `<div class="cox-warnbox">The PM took back the Ready mark on ${mdy(r.cleared_at)}${r.cleared_note ? `: “${esc(r.cleared_note)}”` : ""}.</div>` : ""}
          <div class="text-sm">The PM (${esc((j.pms || []).join(", ") || "not set")}) hasn't ticked “Ready for closeout”. Ask them to, on the job in the Projects dashboard; or mark this step reviewed if the office is closing it without the PM.</div>
          <a class="pd-btn mt-2" href="#/pm/project/${encodeURIComponent(j.entity_id)}">Open in the Projects dashboard</a>`;
      body.querySelector("[data-sendback]")?.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const f = ev.currentTarget, note = f.note.value.trim(), msg = f.querySelector("[data-smsg]");
        if (!note) { msg.textContent = "Say what's missing."; return; }
        f.querySelector("button").disabled = true;
        try {
          const res = await api(`/closeout/job/${encodeURIComponent(j.entity_id)}/ready/send-back`, { method: "POST", body: JSON.stringify({ note }) });
          toast(`Sent back to the PM${res.notified ? "" : " (no PM user to alert: tell them directly)"}.`);
          await load();
        } catch (er) { f.querySelector("button").disabled = false; msg.textContent = er?.message || String(er); }
      });
    },
    completion_form(j, d, body) {
      const x = d.completion_form || {};
      if (x.error) { body.innerHTML = err(x); return; }
      const docs = x.documents || [];
      body.innerHTML = `${(x.submissions || []).length ? tbl(["Submitted", "By", "Signed by", "Status"], x.submissions.map((s) => `<tr><td>${mdy(s.submitted_at)}</td><td>${esc(s.by || "")}</td><td>${esc(s.signer || "")}</td><td>${esc(s.status || "")}</td></tr>`), "") : ""}
        <div class="cox-sub2 mt-2 mb-1">Completion paperwork in the job's folders</div>
        ${docs.filter((f) => !/\.(jpe?g|png|heic|gif|webp)$/i.test(f.filename || "")).map(docBtn).join("") || `<div class="cox-sub2">No completion form in the job's folders or the crew portal.</div>`}`;
      wireDocs(body);
    },
    media(j, d, body) {
      const x = d.media || {};
      if (x.error) { body.innerHTML = err(x); return; }
      body.innerHTML = `${x.videos || x.marketing ? "" : `<div class="cox-warnbox">No videos on this job yet${j.ready?.checklist?.find((i) => i.key === "marketing_videos")?.status === "not_yet" ? ": the PM's checklist says they're coming" : ""}.</div>`}
        <div class="cox-row">${chip(`${x.photos || 0} photos in the construction folders`, C.quiet)}${chip(`${x.videos || 0} videos`, x.videos ? C.good : C.warn)}${x.marketing ? chip(`${x.marketing} in 9 Marketing / the Marketing page`, C.good) : ""}
          <button type="button" class="pd-btn" data-act2="docs">Open Documents</button></div>
        ${(x.video_files || []).length ? `<details class="mt-2"><summary class="text-xs font-semibold text-black/60 cursor-pointer">Newest videos</summary><div class="mt-2">${x.video_files.map(docBtn).join("")}</div></details>` : ""}
        <div class="cox-sub2 mt-2">Counted from the job's Documents (videos anywhere on the job; photos in 6 Project management › Construction). Mark it reviewed if there won't be any.</div>`;
      wireDocs(body);
      body.querySelector("[data-act2=docs]")?.addEventListener("click", () => openDocsOverlay(j.entity_id, j.name));
    },
    customer_docs(j, d, body) {
      const x = d.customer_docs || {};
      if (x.error) { body.innerHTML = err(x); return; }
      const docs = x.documents || [];
      body.innerHTML = `<div class="cox-hint">These are the files the customer will see in their portal (the sharing rule: quotes, POs, photos, completion forms and drawing updates, plus anything the office switched on). Check that nothing internal is shared and nothing is missing.</div>
        ${tbl(["File", "Folder", "Shared by", ""], docs.map((f) => `<tr data-row="${f.id}"><td>${esc(f.filename)}</td><td class="cox-sub2">${esc(nice(f.folder))}</td><td class="cox-sub2">${f.chosen ? esc(f.set_by || "the office") : "the rule"}</td>
          <td class="n"><button type="button" class="cox-link" data-doc="${f.id}" data-fn="${esc(f.filename)}">View</button> · <button type="button" class="cox-link" data-unshare="${f.id}">Unshare</button></td></tr>`), "No documents shared with the customer (other than photos).")}
        ${x.media_total ? `<div class="cox-sub2 mt-2">Plus ${x.media_total} photo${x.media_total === 1 ? "" : "s"} and video${x.media_total === 1 ? "" : "s"}: ${esc(x.media.map((m) => `${m.count} in ${nice(m.folder)}`).join(", "))}. Change single files in Documents.</div>` : ""}`;
      wireDocs(body);
      body.querySelectorAll("[data-unshare]").forEach((b) => b.addEventListener("click", async () => {
        if (!confirm("Hide this file from the customer portal?")) return;
        b.disabled = true;
        try { await api(`/documents/file/${b.dataset.unshare}/share`, { method: "PATCH", body: JSON.stringify({ share: false }) }); b.closest("tr").remove(); toast("Hidden from the customer."); delete cache[j.entity_id]; }
        catch (er) { b.disabled = false; alert(`Couldn't change it: ${er?.message || er}`); }
      }));
    },
    signoff(j, d, body) {
      const x = d.signoff || {};
      if (x.error) { body.innerHTML = err(x); return; }
      const p = x.progress;
      const pc = (v) => (v == null ? "—" : `${Math.round(v * 100)}%`);
      body.innerHTML = `<div class="text-sm">Owner sign-off on the job reaching 100%, every job at close-out. ${st.meta.can_sign ? "Sign off with the button above." : "Someone with sign-off access (owners) signs it off here or on Progress Checks."}</div>
        ${p ? `<div class="su-facts mt-2">${[["Progress check", esc(p.status || "—")], ["Time used", pc(p.pct_time)], ["Invoiced", pc(p.pct_invoiced)], ["Labor paid", pc(p.pct_labor)], ["Cost spent", pc(p.pct_cost)]].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("")}</div>` : ""}
        ${(x.signoffs || []).length ? `<div class="mt-2">${tbl(["Milestone", "Decision", "By", "When", "Note"], x.signoffs.map((s) => `<tr><td>${esc(String(s.milestone))}%</td><td>${esc(s.decision || "")}</td><td>${esc(s.by || "")}</td><td>${mdy(s.at)}</td><td>${esc(s.note || "")}</td></tr>`), "")}</div>` : ""}`;
    },
    final_invoice(j, d, body) {
      const x = d.invoiced || {};
      if (x.error) { body.innerHTML = err(x); return; }
      const ms = x.milestones || [];
      const stChip = (m) => m.tier === "realized" ? chip("Paid", C.good) : m.tier === "committed" ? chip(m.status || "Sent · A/R", C.info) : m.tier === "retainage" ? chip("Retainage held", C.warn) : m.tier === "partial" ? chip(m.status || "Partial", C.warn) : chip("To bill", C.warn);
      const tb = j.money.unbilled;
      body.innerHTML = `${tb > 1 ? `<div class="cox-warnbox"><b>${money0(tb)} of the contract has never been invoiced.</b> OPI collects the full contract on almost every job: send these invoices in QuickBooks, or sign off under “What closing will change” that it won't be collected.</div>` : ""}
        ${tbl(["Estimate", "Milestone", ">Amount", ">Not invoiced", "Invoice date", "Status"], ms.map((m) => `<tr><td>#${esc(m.estimate || "")}${m.pass_through ? ` ${chip("Pass-through", C.quiet)}` : ""}</td><td>${esc(m.label || "")}${m.invoice ? ` <span class="cox-sub2">· invoice #${esc(m.invoice)}</span>` : ""}</td>${n(money0(m.amount))}${n(m.remaining > 1 ? `<b style="color:#be123c">${money0(m.remaining)}</b>` : "–")}
          <td>${m.invoice_date ? mdy(m.invoice_date) : m.remaining > 1 ? chip("no date", C.warn) : "—"}</td><td>${stChip(m)}</td></tr>`), "No invoice schedule on the accepted estimates.")}
        ${(x.pending || []).length ? `<div class="cox-sub2 mt-2">Not in the contract yet (pending in QuickBooks): ${esc(x.pending.map((p) => `#${p.doc} ${money0(p.value)}`).join(", "))}.</div>` : ""}
        <div class="cox-row mt-2">${setupBtn("Edit the invoice schedule", "invoice")}<span class="cox-sub2">“Sent” comes from QuickBooks: invoice it there and the row turns Sent on the next sync.</span></div>`;
      wireSetup(j, body);
    },
    paid(j, d, body) { invoicesBody(d.paid, body); },
    retainage(j, d, body) { invoicesBody(d.retainage, body, true); },
    change_orders(j, d, body) {
      const x = d.change_orders || {};
      if (x.error) { body.innerHTML = err(x); return; }
      const rows = [
        ...(x.estimates || []).map((e) => `<tr><td>#${esc(e.number || "")}${e.original ? ` ${chip("Contract", C.quiet)}` : ""}</td><td>QuickBooks</td><td>${mdy(e.date)}</td>${n(money0(e.amount))}<td>${esc(e.status || "")}</td></tr>`),
        ...(x.app_change_orders || []).map((c) => `<tr><td>${esc(c.number || c.title || "")}</td><td>App</td><td>${mdy(c.date)}</td>${n(money0(c.amount))}<td>${esc(c.status || "")}</td></tr>`),
      ];
      body.innerHTML = `${x.pending ? `<div class="cox-warnbox">${x.pending} change order${x.pending === 1 ? " is" : "s are"} still pending: accept it (and invoice it) or decline it before the books close.</div>` : `<div class="cox-sub2 mb-2">No pending or draft change orders.</div>`}
        ${tbl(["Estimate / CO", "Where", "Date", ">Amount", "Status"], rows, "No change orders on this job.")}
        <a class="pd-btn mt-2" href="#/change-orders">Change orders</a>`;
    },
    crew_paid(j, d, body) {
      const x = d.crews || {};
      if (x.error) { body.innerHTML = err(x); return; }
      body.innerHTML = `${tbl(["Crew", ">Scheduled", ">Paid in QuickBooks", ">Billed, not paid", ">Owed", "Open lines"], (x.crews || []).map((c) => `<tr><td class="font-semibold">${esc(c.crew)}</td>${n(money0(c.scheduled))}${n(money0(c.paid))}${n(c.billed > 1 ? `<b style="color:#b45309" title="${esc((c.open_bills || []).map((b) => `${b.doc ? `#${b.doc} ` : ""}${money0(b.open)} entered ${mdy(b.date)}${b.due ? `, due ${mdy(b.due)}` : ""}`).join("; "))}">${money0(c.billed)}</b>` : "–")}${n(c.owed > 1 ? `<b style="color:#be123c">${money0(c.owed)}</b>` : "–")}
          <td>${c.lines.length ? c.lines.map((l) => `#${esc(l.estimate || "")} · ${money0(l.amount)} · pay date ${mdy(l.date)}`).join("<br>") : (c.billed > 1 ? chip("Bill entered, not paid", C.warn) : chip("Paid", C.good))}${c.lines.length && c.billed > 1 ? `<br>${chip("Bill entered, not paid", C.warn)}` : ""}</td></tr>`), "No crew pay lines or crew bills on this job.")}
        <div class="cox-row mt-2">${setupBtn("Fix crew pay in Project Setup", "crew")}<a class="pd-btn" href="#/crew-payments?job=${encodeURIComponent(j.entity_id)}">Contractor Payments</a></div>
        <div class="cox-sub2 mt-1">Same lines as Project Setup › Crew pay and Contractor Payments: each crew's QuickBooks bills pay its lines off in pay-date order. A line that isn't owed is removed there (it leaves Cash Flow and Contractor Payments together).</div>`;
      wireSetup(j, body);
    },
    expenses(j, d, body) {
      const x = d.plan || {};
      if (x.error) { body.innerHTML = err(x); return; }
      const bills = (d.expenses && d.expenses.bills) || [];
      const cats = x.categories || [];
      body.innerHTML = `<div class="cox-hint">After a job ends, a planned expense that wasn't spent is usually budget left over. Clear it so Cash Flow stops expecting it, or leave it if a bill is still coming.</div>
        ${tbl(["Type", ">Estimate", ">Planned", ">Spent", ">Still planned", "In Cash Flow", ""], cats.map((c) => `<tr><td class="font-semibold">${esc(c.category)}</td>${n(money0(c.estimate))}${n(money0(c.planned))}${n(money0(c.spent))}${n(c.still > 1 ? `<b>${money0(c.still)}</b>` : "–")}
          <td class="cox-sub2">${c.still > 1 ? [c.still_future > 1 ? `${money0(c.still_future)} in the weekly totals` : "", c.still_past > 1 ? `${money0(c.still_past)} dated past (overdue plans)` : "", c.still_undated > 1 ? `${money0(c.still_undated)} undated` : ""].filter(Boolean).join(" · ") : ""}</td>
          <td class="n">${c.still > 1 && !j.closed ? `<button type="button" class="pd-btn" data-clear="${esc(c.category)}">Clear leftover</button>` : c.still > 1 ? "" : chip("Done", C.good)}</td></tr>`)
          .concat(cats.length > 1 ? [`<tr class="tot"><td>Total</td>${n(money0(cats.reduce((a, c) => a + c.estimate, 0)))}${n(money0(x.planned))}${n(money0(x.spent))}${n(money0(x.still))}<td></td><td></td></tr>`] : []), "No expense plan on this job.")}
        <div class="cox-row mt-2">${x.still > 1 && !j.closed ? `<button type="button" class="pd-btn" data-clear="">Clear all leftover plans</button>` : ""}${setupBtn("Edit the expense schedule", "expense")}</div>
        <div class="cox-sub2 mt-3 mb-1 font-bold">Unpaid bills on this job</div>
        ${tbl(["Vendor", "Bill", "Date", "Due", ">On this job", ">Open"], bills.map((b) => `<tr><td class="font-semibold">${esc(b.vendor || "")}</td><td>${esc(b.doc_number || "")}</td><td>${mdy(b.date)}</td><td>${mdy(b.due_date)} ${b.past_due ? chip("Past due", C.bad) : ""}</td>${n(money2(b.job_amount))}${n(money2(b.balance))}</tr>`), "None: every bill on the job is paid.")}
        <div class="cox-sub2 mt-2">Planned = Project Setup's expense schedule (what Cash Flow counts). Spent = bills and card charges on the job in QuickBooks.</div>`;
      wireSetup(j, body);
      body.querySelectorAll("[data-clear]").forEach((b) => b.addEventListener("click", () => clearLeftover(j, b.dataset.clear ? [b.dataset.clear] : null)));
    },
    receipts(j, d, body) {
      const x = d.receipts || {};
      if (x.error) { body.innerHTML = err(x); return; }
      const rc = x.receipts || [];
      const stc = (r) => r.state === "matched" ? chip(r.line ? `${r.line.type}${r.line.date ? ` ${mdy(r.line.date)}` : ""}` : "Entered in QuickBooks", C.good)
        : r.state === "charged_back" ? chip("Charged back to the crew", C.quiet) : r.state === "found" ? chip("Matching charge found: tag it to this job in QuickBooks", C.info) : chip("Not matched", C.warn);
      body.innerHTML = `<div class="cox-hint">Receipts the PM, crews and office logged on this job. Each clears itself when the matching QuickBooks bill or card charge posts on this job (amount and date, checked after every sync).</div>
        ${tbl(["From", "Receipt", ">Amount", "Matched to"], rc.map((r) => `<tr><td>${esc(r.who || r.source || "")}</td><td>${esc([r.vendor, r.category].filter(Boolean).join(" · ") || r.file || "Receipt")}${r.date ? ` <span class="cox-sub2">${mdy(r.date)}</span>` : ""}${r.document_id ? ` <button type="button" class="cox-link" data-doc="${r.document_id}" data-fn="${esc(r.file || "receipt")}">View</button>` : ""}</td>${n(r.amount != null ? money2(r.amount) : "—")}<td>${stc(r)}</td></tr>`), "No receipts logged on this job.")}`;
      wireDocs(body);
    },
    margin_review(j, d, body) {
      const x = d.margin || {};
      if (x.error) { body.innerHTML = err(x); return; }
      const g = x.gap_pts, pct1 = (v) => (v == null ? "—" : `${Number(v).toFixed(1)}%`);
      const signed = (v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${money0(Math.abs(v))}`;
      const rs = x.reason;
      const s = stepOf(j, "margin_review");
      body.innerHTML = `<div class="su-facts">${[["Contract", money0(x.contract)], ["Estimated margin", pct1(x.planned_margin_pct)], [j.closed ? "Final margin" : "Margin so far", pct1(x.final_margin_pct)],
          ["Against the estimate", g == null ? "—" : `${g > 0 ? "+" : ""}${g.toFixed(1)} pts`], ["Profit", money0(x.final_profit ?? x.profit)], ["Cost", money0(x.cost)]].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("")}</div>
        ${j.money.unbilled > 1 ? `<div class="cox-warnbox mt-2">${money0(j.money.unbilled)} isn't invoiced yet: the final margin waits on the last invoices.</div>` : ""}
        <div class="mt-2">${tbl(["Cost type", ">Estimate", ">Actual", ">Over / under", ">Margin effect"], (x.categories || []).map((c) => `<tr><td>${esc(c.category || "")}</td>${n(money0(c.estimate))}${n(money0(c.actual))}${n(signed(c.over), c.over > 0 ? "font-bold text-rose-700" : "text-emerald-700")}${n(c.pts == null ? "" : `${c.pts > 0 ? "+" : ""}${c.pts.toFixed(1)} pts`)}</tr>`), "No cost categories on record.")}</div>
        <div class="cox-sub2 mt-2">Margins are measured against the contract (accepted estimates incl. change orders). 5+ points off the estimate needs a reason; margins by PM and estimator use this final number.</div>
        ${rs ? `<div class="cox-infobox mt-2"><b>Reason:</b> ${esc(rs.label)}${rs.note ? `: ${esc(rs.note)}` : ""} <span class="cox-sub2">· ${esc(rs.by || "")} ${mdy(rs.at)}</span></div>` : ""}
        ${!j.closed && x.needs_reason && s && s.state === "todo" ? `<div class="mt-3 rounded-lg border border-black/10 p-3" data-reasonform>
          <div class="font-bold text-sm">Main reason it ${g < 0 ? "went over" : "came in under"} (${g > 0 ? "+" : ""}${g.toFixed(1)} pts)</div>
          <fieldset class="mt-2 grid gap-1 text-sm">${(x.reasons || []).map(([k, l]) => `<label class="inline-flex items-center gap-2"><input type="radio" name="coReason" value="${k}"${rs && rs.reason === k ? " checked" : ""}> ${esc(l)}</label>`).join("")}</fieldset>
          <textarea class="input text-sm w-full mt-2" rows="2" data-rnote placeholder="What happened, in a sentence or two" aria-label="Note">${esc(rs?.note || "")}</textarea>
          <div class="flex items-center gap-2 mt-2"><button type="button" class="btn-primary" data-rsave>Save the reason, mark reviewed</button><span class="text-xs text-rose-700" data-rmsg></span></div></div>` : ""}`;
      body.querySelector("[data-rsave]")?.addEventListener("click", async (e) => {
        const f = body.querySelector("[data-reasonform]"), msg = f.querySelector("[data-rmsg]");
        const reason = f.querySelector("input[name=coReason]:checked")?.value, note = f.querySelector("[data-rnote]").value.trim();
        if (!reason) { msg.textContent = "Pick the main reason."; return; }
        if (reason === "other" && !note) { msg.textContent = "Say what happened in the note."; return; }
        try { await mark(j, "margin_review", "done", e.target, { reason, note }); f.remove(); delete cache[j.entity_id]; }
        catch (er) { msg.textContent = er?.message || String(er); }
      });
    },
    margin(j, d, body) {
      body.innerHTML = `<div data-closebox></div>`;
      paintClose(j, d, body.querySelector("[data-closebox]"));
    },
  };

  function invoicesBody(x, body, retOnly) {
    x = x || {};
    if (x.error) { body.innerHTML = err(x); return; }
    const rows = (x.invoices || []).filter((i) => !retOnly || i.retainage).map((i) => `<tr><td class="font-semibold">#${esc(i.doc_number || "")}${i.retainage ? ` ${chip("Retainage", C.info)}` : ""}</td><td>${mdy(i.date)}</td><td>${mdy(i.due_date)}</td>${n(money2(i.total))}${n(i.balance > 0.5 ? `<b>${money2(i.balance)}</b>` : "Paid", i.balance > 0.5 ? "" : "text-emerald-700")}</tr>`);
    body.innerHTML = `<div class="cox-sub2 mb-2">Open A/R on this job: ${money0(x.open_ar)}${x.open_ar > 1 ? " (stays in Cash Flow by its due date until paid, closed or not)" : ""} · retainage held: ${money0(x.retainage)}</div>
      ${tbl(["Invoice", "Date", "Due", ">Amount", ">Open"], rows, retOnly ? "No retainage invoices." : "No invoices yet.")}`;
  }

  // ── What closing will change + Close the books ──────────────────────────
  const sign = { on: false, why: "", note: "" };
  function paintClose(j, d, el) {
    if (!el) return;
    if (j.closed) { el.innerHTML = `<div class="text-sm">Books closed. Reopen it with the box at the top to change anything.</div>`; return; }
    const im = d.impact || {};
    if (im.error) { el.innerHTML = err(im); return; }
    const tb = j.money.unbilled || 0;
    const inSum = im.in.weekly + im.in.past + im.in.undated, crew = im.crew.weekly + im.crew.past, exp = im.expense.weekly + im.expense.past;
    const wk = (v, p, u) => [v > 1 ? `${money0(v)} in the weekly totals` : "", p > 1 ? `${money0(p)} dated past (overdue plans)` : "", u > 1 ? `${money0(u)} undated (Won, not scheduled)` : ""].filter(Boolean).join(" · ");
    const line = (label, amt, detail, bad) => `<tr><td>${label}</td><td class="n">${amt > 1 ? `<b${bad ? ' style="color:#be123c"' : ""}>−${money0(amt)}</b> dropped` : "no change"}</td><td class="cox-sub2">${detail || ""}</td></tr>`;
    const open = openSteps(j);
    const needSign = tb > 1;
    const signed = sign.on && sign.why && (!sign.why.startsWith("Other") || sign.note.trim());
    const can = !open.length && (!needSign || signed);
    const canMark = open.filter((s) => !(s.key === "signoff" && !st.meta.can_sign) && !(s.key === "margin_review" && j.needs_reason));
    el.innerHTML = `<div class="cox-imp"><b class="text-sm">If you close the books today</b>
        <table class="cox-tbl mt-1"><tbody>
          ${line("Cash Flow: money in (invoices still to send)", inSum, wk(im.in.weekly, im.in.past, im.in.undated), true)}
          ${line("Cash Flow: crew pay out", crew, wk(im.crew.weekly, im.crew.past, 0))}
          ${line("Cash Flow: planned expenses out", exp + (im.out_undated || 0), wk(im.expense.weekly, im.expense.past, im.out_undated || 0))}
          <tr><td>Open QuickBooks invoices and bills</td><td class="n">stay in Cash Flow until paid</td><td></td></tr>
          <tr><td>Invoice &amp; Pay Dates, Contractor Payments</td><td class="n">the same rows leave those lists</td><td></td></tr>
          <tr><td>Project Setup</td><td class="n">read-only (Reopen from Closed)</td><td></td></tr>
          <tr><td>Reports and margins</td><td class="n">margin becomes final</td><td></td></tr>
        </tbody></table>
        <div class="cox-sub2 mt-1">Only what's dated today or later counts in Cash Flow's weekly totals; past-dated plans are listed as overdue and undated ones in “Won, not scheduled”.</div></div>
      ${needSign ? `<div class="cox-sign${signed ? " ok" : ""}">
        <label><input type="checkbox" data-wo${sign.on ? " checked" : ""}> <span><b>We will not collect the remaining ${money0(tb)}.</b> Closing writes it off as uncollected on this job and takes it out of Cash Flow.</span></label>
        <div class="cox-row mt-2"><select class="input text-sm" data-why aria-label="Why it won't be collected"><option value="">Why? (required)</option>${WONT_COLLECT.map((o) => `<option${sign.why === o ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>
          <input class="input text-sm flex-1" style="min-width:200px" data-wnote maxlength="400" placeholder="Note (required for Other)" value="${esc(sign.note)}" aria-label="Note"></div>
        <div class="cox-sub2 mt-1">Saved with the job (the close note) and in the audit log with your name.</div></div>` : ""}
      <div class="cox-row mt-3"><button type="button" class="btn-primary" data-close ${can ? "" : "disabled"}>Close the books</button>
        <span class="cox-sub2">${open.length ? `${open.length} step${open.length === 1 ? "" : "s"} still open: ${esc(open.map((s) => s.label).join(", "))}. Finish them or mark them reviewed.` : needSign && !signed ? "Sign off on the uncollected amount first." : "Everything is done."}</span></div>
      ${open.length && canMark.length ? `<button type="button" class="cox-link mt-2" data-markall>Mark the ${canMark.length} open step${canMark.length === 1 ? "" : "s"} reviewed…</button>` : ""}
      ${open.some((s) => s.key === "signoff") && !st.meta.can_sign ? `<div class="cox-sub2 mt-1">The 100% sign-off needs an owner.</div>` : ""}`;
    el.querySelector("[data-wo]")?.addEventListener("change", (e) => { sign.on = e.target.checked; paintClose(j, d, el); });
    el.querySelector("[data-why]")?.addEventListener("change", (e) => { sign.why = e.target.value; paintClose(j, d, el); });
    el.querySelector("[data-wnote]")?.addEventListener("change", (e) => { sign.note = e.target.value; paintClose(j, d, el); });
    el.querySelector("[data-markall]")?.addEventListener("click", async (e) => {
      const note = prompt(`Mark these reviewed?\n• ${canMark.map((s) => s.label).join("\n• ")}\n\nNote for the record (kept with each step):`, "Reviewed at close-out");
      if (note === null) return;
      e.target.disabled = true;
      for (const s of canMark) { try { await mark(j, s.key, "reviewed", null, { note: note || "Reviewed at close-out", quiet: true }); } catch (_) { /* shown below */ } }
      toast("Marked reviewed");
      refreshHeads(j);
    });
    el.querySelector("[data-close]")?.addEventListener("click", async (e) => {
      const note = needSign ? `We will not collect ${money0(tb)}: ${sign.why}${sign.note.trim() ? `. ${sign.note.trim()}` : ""}` : (prompt("Note for the record (optional): e.g. numbers reviewed with Luke") ?? null);
      if (note === null) return;
      if (!confirm(`Close the books on ${j.name}?${inSum + crew + exp > 1 ? `\n\nIts remaining plans (${money0(inSum)} in, ${money0(crew + exp)} out) leave Cash Flow.` : ""}`)) return;
      try { await mark(j, "margin", "done", e.target, { note: note || null, accept: needSign || null }); sign.on = false; sign.why = ""; sign.note = ""; }
      catch (_) { /* alerted */ }
    });
  }

  // ── Clear leftover expense plans (moves Cash Flow: preview, confirm, audit) ──
  async function clearLeftover(j, cats) {
    let p;
    try { p = await api(`/closeout/job/${encodeURIComponent(j.entity_id)}/clear-leftover`, { method: "POST", body: JSON.stringify({ categories: cats, preview: true }) }); }
    catch (er) { alert(`Couldn't work it out: ${er?.message || er}`); return; }
    if (!p.changes.length) { toast("Nothing left to clear."); return; }
    const e = p.effect;
    const byCat = {};
    for (const c of p.changes) byCat[c.category] = (byCat[c.category] || 0) + (c.from - c.to);
    const m = modal(`<div class="text-lg font-extrabold">Clear leftover ${cats ? esc(cats[0]) : "expense"} plan${cats ? "" : "s"}</div>
      <div class="text-sm text-black/60 mt-1">Sets the planned ${cats ? esc(cats[0]) : "expenses"} on ${esc(j.name)} to what was spent, so Cash Flow stops expecting the rest. Same as editing the rows in Project Setup's expense schedule; kept as typed.</div>
      <table class="w-full text-sm mt-3"><tbody>${Object.entries(byCat).map(([c, v]) => `<tr><td>${esc(c)}</td><td class="text-right tabular-nums">−${money0(v)}</td></tr>`).join("")}
        <tr class="font-bold"><td>Total planned out, removed</td><td class="text-right tabular-nums">−${money0(e.total)}</td></tr></tbody></table>
      <div class="text-sm mt-3 rounded-lg p-2" style="background:#e0f2fe;color:#075985"><b>Effect on Cash Flow:</b> ${e.future > 1 ? `weekly totals out go down ${money0(e.future)}` : "no change to the weekly totals"}${e.past > 1 ? `; ${money0(e.past)} leaves the overdue plans list` : ""}${e.undated > 1 ? `; ${money0(e.undated)} leaves “Won, not scheduled”` : ""}.</div>
      <label class="grid gap-1 mt-3 text-sm"><span class="font-semibold">Note (optional)</span><input class="input" data-note maxlength="300" placeholder="e.g. job ended, no more bills coming per the PM"></label>
      <div class="flex justify-end gap-2 mt-4"><button type="button" class="pd-btn" data-x>Cancel</button><button type="button" class="btn-primary" data-go>Clear ${money0(e.total)}</button></div>`);
    m.querySelector("[data-go]").addEventListener("click", async (ev) => {
      ev.target.disabled = true;
      try {
        const r = await api(`/closeout/job/${encodeURIComponent(j.entity_id)}/clear-leftover`, { method: "POST", body: JSON.stringify({ categories: cats, note: m.querySelector("[data-note]").value.trim() || null }) });
        closeModal(m);
        toast(`Cleared ${money0(r.effect.total)} of leftover plans.`);
        await reloadJob(j);
        go("expenses");
      } catch (er) { ev.target.disabled = false; alert(`Couldn't clear it: ${er?.message || er}`); }
    });
  }

  // ── bulk close (owners): older jobs with nothing left (money jobs held) ───
  function bulkClose() {
    const rows = visible();
    if (!rows.length) return;
    const left = (j) => (j.money?.unbilled || 0) > 1 || (j.money?.crew_deal_owed || 0) + (j.money?.crew_billed || 0) > 1;
    const jobs = rows.filter((j) => !left(j)), held = rows.filter(left);
    const heldHtml = held.length ? `<div class="text-sm mt-3 rounded-lg p-2" style="background:#fffbeb;border:1px solid #fcd34d;color:#92400e"><b>${held.length} job${held.length === 1 ? "" : "s"} left open</b>: money still planned (contract never invoiced or crew pay still scheduled). Close each on its own after a look.</div>` : "";
    if (!jobs.length) {
      const m0 = modal(`<div class="text-lg font-extrabold">Nothing to close in bulk</div>${heldHtml}<div class="flex justify-end mt-4"><button type="button" class="pd-btn" data-x>OK</button></div>`, { wide: true });
      return m0;
    }
    const m = modal(`<div class="text-lg font-extrabold">Close the books on ${jobs.length} job${jobs.length === 1 ? "" : "s"}</div>
      <div class="text-sm text-black/60 mt-1">On each job, every step still open is marked <b>Reviewed</b> with this note, the 100% sign-off included, and the books are closed. Each is kept in its history with your name.</div>
      <div class="text-xs text-black/55 mt-2 max-h-40 overflow-y-auto border border-black/10 rounded-lg p-2">${jobs.slice(0, 60).map((j) => `<div class="truncate">${esc(j.name)} <span class="text-black/40">· ended ${mdy(j.end)}</span></div>`).join("")}${jobs.length > 60 ? `<div class="text-black/45">and ${jobs.length - 60} more</div>` : ""}</div>
      <label class="grid gap-1 mt-3 text-sm"><span class="font-semibold">Note (required)</span><textarea data-note class="input" rows="2" placeholder="e.g. Finished before the app tracked crew pay and completion forms; reviewed with Luke"></textarea></label>
      ${heldHtml}
      <div class="flex justify-end gap-2 mt-4"><button type="button" class="pd-btn" data-x>Cancel</button><button type="button" class="btn-primary" data-go>Close ${jobs.length}</button></div>`, { wide: true });
    m.querySelector("[data-go]").addEventListener("click", async (e) => {
      const note = m.querySelector("[data-note]").value.trim();
      if (!note) { m.querySelector("[data-note]").focus(); return; }
      e.target.disabled = true; e.target.textContent = "Closing…";
      try {
        const r = await api("/closeout/bulk-close", { method: "POST", body: JSON.stringify({ entity_ids: jobs.map((j) => j.entity_id), note }) });
        closeModal(m);
        toast(`${r.closed} closed.${r.held?.length ? ` ${r.held.length} left open: money still planned.` : ""}`);
        st.closed = null; st.sel = null;
        load();
      } catch (er) { e.target.disabled = false; e.target.textContent = `Close ${jobs.length}`; alert(`Couldn't close them: ${er?.message || er}`); }
    });
    return m;
  }

  load();
}
