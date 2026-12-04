// PM Portal v2, Phase 1 (2026-11-24): the PM home board, the Lifecycle tab,
// the email composer and the kickoff checklist PDFs. Backend: app/pm/lifecycle.py.
// Built from Leo's Project Lifecycle and what real 2026 jobs show (PM & Crew
// Portal Plan). Every screen sits on the dark page with white cards (UI-STYLE.md).
import { api, getToken } from "../api.js";
import { escapeHtml as esc } from "../utils/html.js";
import { chip, C } from "../utils/ui.js";

const WHO = {
  pm: ["PM", "pm-chip-lane-pm"], crew: ["Crew", "pm-chip-lane-crew"],
  office: ["Office", "pm-chip-muted"], auto: ["App", "pm-chip-muted"],
};
const STAGE = {
  precon: ["Pre-con", C.quiet], active: ["Active", C.info], finishing: ["Finishing", C.warn], done: ["Done", C.good],
};
const shortDay = (s) => s ? new Date(`${String(s).slice(0, 10)}T00:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) : "";
const md = (s) => s ? new Date(`${String(s).slice(0, 10)}T00:00:00`).toLocaleDateString([], { month: "short", day: "numeric" }) : "";
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 86400000);
const whoChip = (w) => { const [l, c] = WHO[w] || [w, "pm-chip-muted"]; return `<span class="pm-chip ${c}">${l}</span>`; };
export const stageChip = (s) => { const [l, c] = STAGE[s] || [s, C.quiet]; return chip(l, c); };

function dueText(step, today) {
  if (!step) return "";
  if (step.state === "overdue") { const n = daysBetween(step.due, today); return `Overdue ${n} day${n === 1 ? "" : "s"} (${md(step.due)})`; }
  if (step.state === "due_today") return "Due today";
  if (step.due) return `Due ${shortDay(step.due)}`;
  return "";
}

// A bar with its numbers. pct is 0..n; warn at 0.9 (days) / 0.8 (spend), red past 1.
function meter(label, pct, text, warnAt, title = "") {
  if (pct == null) return `<div class="pmb-metric" title="${esc(title)}"><div class="pmb-mlabel">${label}</div><div class="text-[11px] text-black/40">${esc(text || "—")}</div></div>`;
  const cls = pct > 1 ? "over" : pct >= warnAt ? "warn" : "";
  return `<div class="pmb-metric" title="${esc(title)}"><div class="pmb-mlabel">${label}</div>
    <div class="pmb-bar ${cls}"><i style="width:${Math.min(100, Math.round(pct * 100))}%"></i></div>
    <div class="pmb-mval ${cls}">${esc(text)}</div></div>`;
}

export function daysMeter(cd) {
  if (!cd || !cd.quoted) return meter("Crew-days", null, cd && cd.used ? `${cd.used} used · no quote days` : "No quote days yet");
  const t = `${cd.used} / ${cd.estimated ? "≈" : ""}${cd.quoted}`;
  const title = `Crew-days used so far, from ${cd.source || "the schedule"}, against the days quoted` +
    (cd.estimated ? " (worked out from the quote's contract labor at $1,600 a crew-day)" : " (the quote's labor days)") +
    (cd.planned ? `. ${cd.planned} are scheduled in all.` : "");
  return meter("Crew-days", cd.used / cd.quoted, t, 0.9, title);
}

export function spendMeter(sp) {
  if (!sp || !sp.budget) return meter("Spend", null, sp && sp.known ? `$${Math.round(sp.known).toLocaleString()} · no budget` : "No budget yet");
  const worst = sp.worst_line && sp.worst_line.pct >= 0.8 ? ` · ${sp.worst_line.bucket} ${Math.round(sp.worst_line.pct * 100)}%` : "";
  return meter("Spend", sp.pct, `${Math.round(sp.pct * 100)}%${worst}`, 0.8,
    `$${Math.round(sp.known).toLocaleString()} of the $${Math.round(sp.budget).toLocaleString()} cost budget, counting receipts and card entries still waiting on QuickBooks`);
}

export function todayChips(td, deadline = 19) {
  if (!td) return "";
  const out = [];
  if (td.work_day) {
    if (td.daily === "in") out.push(`<span class="pm-chip pm-chip-ok">Daily in</span>`);
    else if (td.daily === "photos") out.push(`<span class="pm-chip pm-chip-ok" title="Photos or drawings came in today; no Daily Update form">Photos in</span>`);
    else if (td.daily === "missing") out.push(`<span class="pm-chip pm-chip-flag" title="No Daily Update by ${deadline > 12 ? deadline - 12 : deadline} PM">Daily missing</span>`);
    else out.push(`<span class="pm-chip pm-chip-muted" title="The crew's Daily Update is due by ${deadline > 12 ? deadline - 12 : deadline} PM">Daily due</span>`);
    if (td.customer_update === "due") out.push(`<span class="pm-chip pm-chip-review">Customer update</span>`);
  }
  if (td.to_confirm) out.push(`<span class="pm-chip pm-chip-review" title="Past crew-days not confirmed as worked or not worked">${td.to_confirm} day${td.to_confirm === 1 ? "" : "s"} to confirm</span>`);
  if (td.receipts) out.push(`<span class="pm-chip pm-chip-lane-crew">${td.receipts} receipt${td.receipts === 1 ? "" : "s"}</span>`);
  if (td.flags) out.push(`<span class="pm-chip pm-chip-flag">⚑ ${td.flags}</span>`);
  if (td.to_review) out.push(`<span class="pm-chip pm-chip-review">${td.to_review} to review</span>`);
  return out.join(" ");
}

// ── PM home board ───────────────────────────────────────────────────────────
export function todayStripHtml(s, nowHour, deadline) {
  const tile = (key, label, n, cap, bad) => `
    <button type="button" class="pmb-tile ${n ? "" : "zero"}" data-focus="${key}">
      <div class="pmb-tile-l">${label}</div>
      <div class="pmb-tile-n ${bad && n ? "bad" : ""}">${n}</div>
      <div class="pmb-tile-c">${cap}</div>
    </button>`;
  const late = nowHour >= deadline;
  return `<div class="pmb-tiles">
    ${tile("overdue", "Steps overdue", s.overdue, "lifecycle steps past due", true)}
    ${tile("due_today", "Due today", s.due_today, "steps due today", false)}
    ${tile("daily", late ? "Daily updates missing" : "Daily updates", late ? s.daily_missing : s.updates_due, late ? "no crew update by the deadline" : "jobs working today", late)}
    ${tile("confirm", "Days to confirm", s.to_confirm || 0, "crew-days worked or not", false)}
    ${tile("updates", "Customer updates", s.updates_due, "to send today", false)}
    ${tile("notready", "Setup not finished", s.not_ready || 0, "the office is still setting up", false)}
    ${tile("review", "To review", s.to_review, `crew forms${s.flags ? ` · ⚑ ${s.flags} red flag${s.flags === 1 ? "" : "s"}` : ""}`, s.flags > 0)}
    ${tile("alerts", "Alerts", s.alerts, "days, spend or completion", true)}
  </div>`;
}

export function focusMatch(j, focus) {
  switch (focus) {
    case "overdue": return j.overdue > 0;
    case "due_today": return j.due_today > 0;
    case "daily": return j.today && j.today.work_day;
    case "updates": return j.today && j.today.customer_update === "due";
    case "review": return j.today && j.today.to_review > 0;
    case "alerts": return (j.alerts || []).length > 0;
    case "confirm": return j.today && j.today.to_confirm > 0;
    case "notready": return !!j.setup_open;
    default: return true;
  }
}

export function boardRowsHtml(jobs, { scope, today, deadline, holdPill = () => "", statusBadge = () => "" }) {
  if (!jobs.length) return `<div class="px-4 py-8 text-center text-sm text-black/45">No jobs match.</div>`;
  const head = `<div class="pmb-row pmb-head"><span>Job</span><span>Stage · next step</span><span>Crew-days used / quoted</span><span>Spend / budget</span><span>Today</span></div>`;
  return head + jobs.map((j) => {
    const nx = j.next;
    const dates = j.start_date ? `${md(j.start_date)} → ${md(j.finish || j.end_date)}` : "Dates TBD";
    const alerts = (j.alerts || []).map((a) => chip(a.text, a.sev === "bad" ? C.bad : C.warn)).join(" ");
    return `<a class="pmb-row" href="#/pm/project/${encodeURIComponent(j.qbo_id)}">
      <div class="pmb-job min-w-0">
        <div class="text-sm font-bold text-ink-900 truncate">${esc(j.name || "(unnamed)")}</div>
        <div class="text-[11px] text-black/50 truncate">${esc(j.customer || "")} · ${esc(dates)}${j.work_days ? ` · ${j.work_days} work days` : ""}</div>
        <div class="mt-1 flex items-center gap-1.5 flex-wrap">${statusBadge(j.status)}${holdPill(j.qbo_id)}${j.short ? chip("Short job", C.quiet, "5 work days or fewer: the optional steps are marked optional") : ""}
          ${j.leads_due ? `<span class="pm-chip pm-chip-flag">Pick crew lead</span>` : ""}
          ${j.setup_open ? `<span class="pm-chip pm-chip-review" title="${esc(j.setup_open)}">Setup not finished</span>` : j.needs_review ? `<span class="pm-chip pm-chip-review" title="The office is re-checking part of the setup after a change">Office re-checking</span>` : ""}
          ${scope === "all" && j.pm_names ? `<span class="text-[10px] text-black/40 truncate">PM: ${esc(j.pm_names)}</span>` : ""}</div>
      </div>
      <div class="pmb-next min-w-0">
        <div class="flex items-center gap-1.5">${stageChip(j.stage)}<span class="text-[11px] text-black/45 tabular-nums">${j.steps_done}/${j.steps_total} steps</span></div>
        ${nx ? `<div class="text-xs font-semibold text-ink-900 mt-1 line-clamp-2">${esc(nx.label)}</div>
                <div class="text-[11px] ${nx.state === "overdue" ? "text-rose-700 font-bold" : nx.state === "due_today" ? "text-amber-700 font-bold" : "text-black/50"}">${esc(dueText(nx, today))}</div>`
             : `<div class="text-[11px] text-black/45 mt-1">Nothing due</div>`}
      </div>
      ${daysMeter(j.crew_days)}
      ${spendMeter(j.spend)}
      <div class="pmb-today">${todayChips(j.today, deadline) || `<span class="pmb-dash text-[11px] text-black/35">—</span>`}</div>
      ${alerts ? `<div class="pmb-alerts">${alerts}</div>` : ""}
    </a>`;
  }).join("");
}

// ── Lifecycle tab ───────────────────────────────────────────────────────────
const STATE_CHIP = {
  done: ["Done", C.good], not_needed: ["Not needed", C.quiet], optional: ["Optional", C.quiet],
  not_recorded: ["Not recorded", C.quiet], waiting: ["Waiting", C.quiet], overdue: ["Overdue", C.bad],
  due_today: ["Due today", C.warn], due_soon: ["Due soon", C.info], later: ["Later", C.quiet],
};

export async function mountPmLifecycle(container, qboId, switchTab) {
  container.innerHTML = `<div class="p-5 text-sm text-black/40">Loading the job's lifecycle…</div>`;
  let d, ov = null, cl = null;
  const q = encodeURIComponent(qboId);
  try {
    // The Job card (people, crews, travel, equipment, notes) and the crew-lead
    // prompt come from the endpoints the old Overview tab used; best-effort.
    [d, ov, cl] = await Promise.all([
      api(`/pm/project/${q}/lifecycle`),
      api(`/pm/project/${q}/job`).catch(() => null),
      api(`/pm/project/${q}/crew-leads`).catch(() => null),
    ]);
  }
  catch (e) { container.innerHTML = `<div class="p-5 text-sm text-red-700">Couldn't load the lifecycle: ${esc(e?.message || String(e))}</div>`; return; }
  const reload = () => mountPmLifecycle(container, qboId, switchTab);
  const j = d.job, today = d.today_date;

  const actions = (s) => {
    const b = [];
    if (s.email && !["done", "not_needed"].includes(s.state)) b.push(`<button type="button" class="pd-btn pmb-act-main" data-email="${s.email}">Write email</button>`);
    else if (s.email) b.push(`<button type="button" class="pd-btn" data-email="${s.email}">Email again</button>`);
    if (s.form) b.push(`<button type="button" class="pd-btn" data-open-form="${s.form}">Open checklist</button>`);
    if (s.pdf) b.push(`<button type="button" class="pd-btn" data-pdf="${s.pdf}">Checklist PDF</button>`);
    if (s.tab) b.push(`<button type="button" class="pd-btn${s.state === "done" ? "" : " pmb-act-main"}" data-goto="${s.tab}">${{ crew: "Crew tab", schedule: "Work days", forms: "Forms" }[s.tab] || "Open"}</button>`);
    if (s.key === "pm_complete") {
      return b.concat(s.state === "done" ? [`<button type="button" class="pd-btn" data-reopen>Reopen</button>`]
        : [`<button type="button" class="pd-btn pmb-act-main" data-complete>Mark complete</button>`]).join("");
    }
    if (s.key === "setup_ready") return b.join("");
    if (s.ticked) b.push(`<button type="button" class="pd-btn" data-step="${s.key}" data-state="open" title="Undo the tick">Reopen</button>`);
    else if (!["done", "not_needed"].includes(s.state)) {
      b.push(`<button type="button" class="pd-btn" data-step="${s.key}" data-state="done">Mark done</button>`);
      b.push(`<button type="button" class="pd-btn" data-step="${s.key}" data-state="not_needed">Not needed</button>`);
    }
    return b.join("");
  };

  const stepRow = (s) => {
    const [l, c] = STATE_CHIP[s.state] || [s.state, C.quiet];
    const muted = ["done", "not_needed", "optional", "not_recorded"].includes(s.state);
    const when = s.state === "done" || s.state === "not_needed"
      ? `${s.when ? md(s.when) + " · " : ""}${esc(s.how || "")}${s.by ? ` · ${esc(s.by)}` : ""}`
      : s.state === "overdue" || s.state === "due_today" || s.due ? esc(dueText(s, today)) : esc(s.how || "");
    return `<div class="pml-step ${muted ? "muted" : ""}">
      <div class="pml-step-main">
        <div class="flex items-center gap-1.5 flex-wrap">${whoChip(s.who)}${chip(l, c)}<span class="text-[11px] text-black/50">${when}</span></div>
        <div class="text-[13px] font-semibold text-ink-900 mt-1">${esc(s.label)}</div>
        ${s.hint && !muted ? `<div class="text-[11px] text-black/45">${esc(s.hint)}</div>` : ""}
        ${s.note && s.ticked ? `<div class="text-[11px] text-black/55 mt-0.5">Note: ${esc(s.note)}</div>` : ""}
      </div>
      <div class="pml-step-act">${actions(s)}</div>
    </div>`;
  };

  const td = d.today || {};
  const dl = d.deadline_hour > 12 ? `${d.deadline_hour - 12} PM` : `${d.deadline_hour} AM`;
  const dailyCard = () => {
    if (!j.start || today < j.start) return `<div class="text-xs text-black/45 px-1">Starts ${shortDay(j.start)}. From the first work day: the crew's Daily Update by ${dl}, receipts the same day, and the customer update.</div>`;
    if (!td.work_day) return `<div class="text-xs text-black/45 px-1">${j.finish && today > j.finish ? "The scheduled work days are over." : "Not a work day today."}</div>`;
    const crew = td.daily === "in" ? chip("Daily Update in", C.good) : td.daily === "photos" ? chip(`${td.photos} photos in, no Daily Update form`, C.good)
      : td.daily === "missing" ? chip(`No Daily Update by ${dl}`, C.bad) : chip(`Daily Update due by ${dl}`, C.quiet);
    return `<div class="pml-today">
      <div class="pml-today-row"><span class="pml-today-l">Crew</span>${crew}<button type="button" class="pd-btn" data-goto="forms">Forms</button><button type="button" class="pd-btn" data-goto="schedule">Confirm days</button></div>
      <div class="pml-today-row"><span class="pml-today-l">Receipts</span>${td.receipts ? chip(`${td.receipts} since yesterday`, C.info) : chip("None yet", C.quiet)}<button type="button" class="pd-btn" data-goto="receipts">Receipts</button></div>
      <div class="pml-today-row"><span class="pml-today-l">To review</span>${td.to_review ? chip(`${td.to_review} crew form${td.to_review === 1 ? "" : "s"}${td.flags ? ` · ⚑ ${td.flags}` : ""}`, td.flags ? C.bad : C.warn) : chip("Nothing", C.good)}</div>
      <div class="pml-today-row"><span class="pml-today-l">Customer</span>${td.customer_update === "sent" ? chip("Update sent today", C.good) : chip("Update not sent today", C.warn)}
        <button type="button" class="pd-btn pmb-act-main" data-email="daily">Write customer update</button></div>
    </div>`;
  };

  const review = (rv, title, form) => {
    if (!rv || !rv.answered) return "";
    const cost = rv.cost.length ? `<div class="mt-2"><div class="text-[11px] font-bold uppercase tracking-wide text-amber-800">Usually costs money: check the quote covers it, or raise a change order</div>
        <ul class="pml-list">${rv.cost.map((c) => `<li>${esc(c.text)}${c.note ? ` <span class="text-black/45">(${esc(c.note)})</span>` : ""}</li>`).join("")}</ul></div>` : "";
    const conf = rv.open.filter((o) => o.kind === "confirm"), blank = rv.open.filter((o) => o.kind === "blank");
    const open = rv.open.length ? `<div class="mt-2"><div class="text-[11px] font-bold uppercase tracking-wide text-black/50">Open items (${rv.open.length})</div>
        <ul class="pml-list">${conf.map((o) => `<li>${esc(o.text)}</li>`).join("")}${blank.length ? `<li class="text-black/50">${blank.length} not answered: ${esc(blank.slice(0, 6).map((o) => o.text.replace(": not answered yet", "")).join(", "))}${blank.length > 6 ? "…" : ""}</li>` : ""}</ul></div>` : "";
    if (!cost && !open) return "";
    return `<div class="pml-review"><div class="flex items-center gap-2"><div class="text-xs font-extrabold text-ink-900">${title}</div>
      <button type="button" class="pd-btn" data-open-form="${form}">Open checklist</button></div>${cost}${open}</div>`;
  };

  const msgs = d.messages || [];
  const stageHtml = d.stages.map((st) => {
    const steps = st.steps.map(stepRow).join("");
    const extra = st.key === "daily" ? dailyCard()
      : st.key === "precon" ? review(d.customer_review, "From the customer kickoff checklist", "customer") + review(d.crew_review, "From the crew kickoff checklist", "crew") : "";
    const counted = st.steps.filter((s) => !["optional", "not_recorded"].includes(s.state));
    const doneN = counted.filter((s) => ["done", "not_needed"].includes(s.state)).length;
    return `<section class="pml-stage">
      <div class="pml-stage-h"><span class="text-sm font-extrabold text-ink-900">${esc(st.label)}</span>
        <span class="text-[11px] text-black/45">${esc(st.when)}</span>
        ${counted.length ? `<span class="ml-auto text-[11px] text-black/45 tabular-nums">${doneN}/${counted.length} done</span>` : ""}</div>
      ${extra}${steps}
    </section>`;
  }).join("");

  const nx = d.next;
  const banners = [];
  if (d.pm && d.pm.completed_on) banners.push(`<div class="pml-banner good"><b>Marked complete ${md(d.pm.completed_on)}</b>${d.pm.completed_by ? ` by ${esc(d.pm.completed_by)}` : ""}. It's in the office's Closeout now.${d.pm.complete_note ? ` Note: ${esc(d.pm.complete_note)}` : ""}
      <button type="button" class="pd-btn" data-reopen>Reopen</button></div>`);
  if (d.ready && d.ready.status === "setup") banners.push(`<div class="pml-banner warn"><b>The office hasn't finished Project Setup for this job.</b> ${esc(d.ready.why || "")}. Dates, crews and money may still change; you'll get an alert when they do.</div>`);
  else if (d.ready && d.ready.needs_review) banners.push(`<div class="pml-banner info"><b>The office is re-checking part of the setup</b> after a change. See "Changes from the office" below.</div>`);

  container.innerHTML = `<div class="p-4 sm:p-5">
    ${banners.join("")}
    <div class="pml-summary">
      <div class="min-w-0">
        <div class="flex items-center gap-1.5 flex-wrap">${stageChip(j.stage)}
          ${j.work_days ? chip(`${j.work_days} work days${j.overage ? ` (incl. ${j.overage} overage)` : ""}`, C.quiet) : ""}
          ${j.short ? chip("Short job: optional steps marked optional", C.quiet) : ""}</div>
        ${nx ? `<div class="mt-2 text-[11px] font-bold uppercase tracking-wide text-black/45">Next step</div>
          <div class="text-sm font-bold text-ink-900">${esc(nx.label)}</div>
          <div class="text-[11px] ${nx.state === "overdue" ? "text-rose-700 font-bold" : "text-black/50"}">${esc(dueText(nx, today))}</div>`
          : `<div class="mt-2 text-sm text-black/50">Nothing due right now.</div>`}
      </div>
      ${daysMeter(d.crew_days)}
      ${spendMeter(d.spend)}
    </div>
    ${jobCardsHtml(d, ov && ov.assignment, cl)}
    ${stageHtml}
    <section class="pml-stage">
      <div class="pml-stage-h"><span class="text-sm font-extrabold text-ink-900">Messages</span><span class="text-[11px] text-black/45">emails recorded for this job, newest first</span></div>
      ${msgs.length ? msgs.map((m) => `<div class="pml-msg">
          <span class="text-[11px] text-black/45 tabular-nums w-16 shrink-0">${md(m.at)}</span>
          <div class="min-w-0 flex-1"><div class="text-xs font-semibold text-ink-900 truncate">${esc(m.subject || m.label)}</div>
            <div class="text-[11px] text-black/50 truncate">${m.status === "sent" ? "Sent" : "Not needed"}${m.to_addr ? ` to ${esc(m.to_addr)}` : ""}${m.note ? ` · ${esc(m.note)}` : ""}${m.by_email ? ` · ${esc(m.by_email)}` : ""}</div></div>
        </div>`).join("") : `<div class="text-xs text-black/45 px-1 py-2">No emails recorded yet. Emails written here are saved to this list and filed to "7 Notes".</div>`}
    </section>
    <section class="pml-stage">
      <div class="pml-stage-h"><span class="text-sm font-extrabold text-ink-900">Changes from the office</span><span class="text-[11px] text-black/45">dates, crews, PM, schedules and setup, last 60 days</span></div>
      <div data-changes><div class="text-xs text-black/40 px-1 py-2">Loading…</div></div>
    </section>
  </div>`;

  container.addEventListener("click", async (e) => {
    const t = e.target.closest("button");
    if (!t || !container.contains(t)) return;
    if (t.hasAttribute("data-complete")) { openCompleteModal(qboId, reload); return; }
    if (t.hasAttribute("data-reopen")) {
      if (!confirm("Reopen this job? It leaves the office's Closeout and comes back to your board.")) return;
      t.disabled = true;
      try { await api(`/pm/project/${encodeURIComponent(qboId)}/complete`, { method: "DELETE" }); reload(); }
      catch (err) { t.disabled = false; alert(err?.message || String(err)); }
      return;
    }
    if (t.dataset.email) { openEmailComposer(qboId, t.dataset.email, reload); return; }
    if (t.dataset.pdf) { openChecklistPdf(qboId, t.dataset.pdf, t); return; }
    if (t.dataset.openForm || t.dataset.goto) { switchTab(t.dataset.openForm ? "checklists" : t.dataset.goto, t.dataset.openForm); return; }
    if (t.dataset.step) {
      const state = t.dataset.state;
      let note = null;
      if (state === "not_needed") {
        note = window.prompt("Why isn't it needed? (optional)", "");
        if (note === null) return;
      }
      t.disabled = true;
      try { await api(`/pm/project/${encodeURIComponent(qboId)}/step`, { method: "POST", body: JSON.stringify({ key: t.dataset.step, state, note }) }); reload(); }
      catch (err) { t.disabled = false; alert(`Couldn't save: ${err?.message || err}`); }
    }
  });

  // The office's changes (dates, crews, PM, schedules, setup), loaded after the page.
  const ch = container.querySelector("[data-changes]");
  try {
    const r = await api(`/pm/project/${encodeURIComponent(qboId)}/changes`);
    ch.innerHTML = r.changes.length ? r.changes.slice(0, 30).map((x) => `<div class="pml-msg">
        <span class="text-[11px] text-black/45 tabular-nums w-16 shrink-0">${md(x.at)}</span>
        <div class="min-w-0 flex-1"><div class="text-xs text-ink-900"><b>${esc(x.what)}</b> ${esc(x.text)}</div>
          <div class="text-[11px] text-black/45">${esc(x.who)}</div></div></div>`).join("")
      : `<div class="text-xs text-black/45 px-1 py-2">No changes by the office in the last 60 days.</div>`;
  } catch (e) { ch.innerHTML = `<div class="text-xs text-red-700 px-1 py-2">Couldn't load the changes: ${esc(e?.message || String(e))}</div>`; }
}

const money = (n) => `${n < 0 ? "-" : ""}$${Math.round(Math.abs(n || 0)).toLocaleString()}`;

// Schedule, money and progress for the job, from the same data Project Setup,
// Closeout and Cash Flow use (Leo: labor, travel, materials, equipment budgets and spend).
// Calendar days start→end (both counted) and which day today is (Leo 11/22).
function dayCount(start, end) {
  const d = (v) => { if (!v) return null; const [y, m, dd] = String(v).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, dd); };
  const s = d(start), e = d(end);
  if (!s || !e || e < s) return "";
  const n = Math.round((e - s) / 86400000) + 1;
  const t = new Date(); const now = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  const k = Math.round((now - s) / 86400000) + 1;
  return `${n} day${n === 1 ? "" : "s"}${k >= 1 && k <= n ? ` · today is day ${k}` : k > n ? " · past the last day" : ` · starts in ${1 - k} day${1 - k === 1 ? "" : "s"}`}`;
}

// The Job card: who's on it and what the office set up (was the Overview tab).
function jobCardHtml(a, cl) {
  if (!a) return "";
  const crewLabel = (c) => {
    const co = c.company || {};
    const bits = [co.name || c.name || "—"];
    if (co.boss_name) bits.push(co.boss_name);
    bits.push(c.lead_name || (co.id != null && String(co.id) === String(c.id) ? null : c.name) || "lead TBD");
    return bits.join(" · ");
  };
  const kv = (l, v) => `<div class="pml-kv"><span>${l}</span><b>${v}</b></div>`;
  const pms = (a.pms || []).map((p) => esc(p.name || "—")).join(", ");
  const crews = (a.crews || []).map((c) => `<div>${esc(crewLabel(c))}${c.slot_code ? ` <span class="text-[10px] text-black/45">${esc(c.slot_code)}</span>` : ""}</div>`).join("");
  const days = dayCount(a.start_date, a.end_date);
  return `<div class="pml-card">
      <div class="pml-card-h">Job <button type="button" class="pd-btn" data-goto="crew">Crew</button></div>
      ${cl && cl.leads_due ? `<button type="button" class="pml-banner warn w-full text-left mb-2" data-goto="crew">${cl.leads_due} crew line${cl.leads_due === 1 ? " has" : "s have"} no lead yet (in progress or starting within ${cl.due_days} days). Set the lead ›</button>` : ""}
      ${kv("Project manager", pms || "—")}
      ${kv("Crews", crews || "—")}
      ${days ? kv("Length", esc(days)) : ""}
      ${kv("Travel days", a.travel_days ? `${a.travel_days}` : "None")}
      ${kv("Overage days", a.overage_days ? `${a.overage_days}` : "None")}
      ${kv("Wire guidance", a.wire_guidance ? "Yes" : "No")}
      ${a.equipment ? kv("Equipment", esc(a.equipment)) : ""}
      ${a.notes ? `<div class="text-[11px] text-black/55 mt-1 whitespace-pre-wrap"><b>Notes:</b> ${esc(a.notes)}</div>` : ""}
    </div>`;
}

function jobCardsHtml(d, assignment, cl) {
  const cd = d.crew_days || {}, sp = d.spend || {}, td = d.today || {};
  const ranges = (d.ranges || []).map((r) => `<div class="pml-kv"><span>${esc(r.package || "Dates")}</span><b>${md(r.start)} → ${md(r.end)}${r.overage ? ` +${r.overage} overage` : ""}</b></div>`).join("");
  const sched = `<div class="pml-card">
      <div class="pml-card-h">Schedule <button type="button" class="pd-btn" data-goto="schedule">Work days</button></div>
      ${ranges || `<div class="text-xs text-black/45">No dates yet.</div>`}
      <div class="pml-kv"><span>Crew-days quoted</span><b>${cd.quoted ? `${cd.estimated ? "≈" : ""}${cd.quoted}` : "—"}</b></div>
      <div class="pml-kv"><span>Planned</span><b>${cd.planned ?? "—"}</b></div>
      <div class="pml-kv"><span>Used so far</span><b>${cd.used ?? 0}${cd.unconfirmed ? ` <span class="text-amber-700">(${cd.unconfirmed} to confirm)</span>` : ""}</b></div>
      <div class="pml-kv"><span>Still ahead</span><b>${cd.left ?? 0}</b></div>
      ${cd.sheet ? `<div class="text-[11px] text-black/45 mt-1" title="Ashley's Job Schedule, shown as a check only">Check: the Job Schedule shows ${cd.sheet.used} used of ${cd.sheet.planned}${cd.sheet.used !== cd.used ? " (differs)" : ""}</div>` : ""}
      <div class="text-[11px] text-black/45 mt-1">From ${esc(cd.source || "the schedule")}</div>
    </div>`;
  const lines = (sp.lines || []).filter((l) => l.budget || l.spent);
  const ests = d.estimates || [];
  const acc = ests.filter((e) => ["Accepted", "Converted", "Closed"].includes(e.status));
  const pend = ests.filter((e) => e.status === "Pending");
  const moneyCard = `<div class="pml-card">
      <div class="pml-card-h">Money <button type="button" class="pd-btn" data-goto="financials">Details</button></div>
      <div class="pml-kv"><span>Contract</span><b>${money(sp.contract)}${sp.pending_contract ? ` <span class="text-black/45">+ ${money(sp.pending_contract)} pending</span>` : ""}</b></div>
      <div class="pml-kv"><span>Invoiced</span><b>${money(sp.invoiced)}</b></div>
      <div class="pml-kv"><span>Owed by the customer</span><b>${money(sp.open_ar)}</b></div>
      <div class="pml-kv"><span>Estimates / change orders</span><b>${acc.length} accepted${pend.length ? `, ${pend.length} pending` : ""}</b></div>
      ${ests.some((e) => e.co) ? `<table class="pml-budget pml-cos"><thead><tr><th>Change order</th><th>Amount</th></tr></thead><tbody>
        ${ests.filter((e) => e.co).map((e) => {
          const w = e.work && (e.work.start || e.work.end) ? `Work ${md(e.work.start)}–${md(e.work.finish || e.work.end)}` : "No work dates yet";
          const stl = e.status === "Pending" ? "Waiting on the customer" : e.status === "Rejected" ? "Declined" : (e.invoiced ? "Approved · invoiced" : "Approved · not invoiced");
          return `<tr><td>#${esc(e.doc || "")} <span class="text-[11px] font-semibold ${e.status === "Pending" ? "text-amber-700" : e.status === "Rejected" ? "text-black/45" : "text-emerald-700"}">${esc(stl)}</span><div class="text-[10px] text-black/45">${esc(w)}</div></td><td>${money(e.total)}</td></tr>`; }).join("")}
        </tbody></table>
        <div class="text-[11px] text-black/45 mt-1">Something the customer should pay for? Tell the office: they write the change order in QuickBooks, and it shows here once it's synced.</div>` : ""}
      ${lines.length ? `<table class="pml-budget"><thead><tr><th>Budget line</th><th>Spent</th><th>Budget</th></tr></thead><tbody>
        ${lines.map((l) => { const pct = l.budget ? l.spent / l.budget : null; const cls = pct == null ? "" : pct > 1 ? "over" : pct >= 0.8 ? "warn" : "";
          return `<tr><td>${esc(l.bucket)}<div class="pmb-bar ${cls}"><i style="width:${Math.min(100, Math.round((pct || 0) * 100))}%"></i></div></td>
            <td class="${cls}">${money(l.spent)}${l.waiting ? `<div class="text-[10px] text-black/45">${money(l.waiting)} not in QB yet</div>` : ""}</td><td>${money(l.budget)}</td></tr>`; }).join("")}
        </tbody></table>` : `<div class="text-xs text-black/45 mt-1">No budget lines yet.</div>`}
    </div>`;
  const steps = (d.stages || []).flatMap((s) => s.steps);
  const counted = steps.filter((s) => !["optional", "not_recorded"].includes(s.state));
  const doneN = counted.filter((s) => ["done", "not_needed"].includes(s.state)).length;
  const prog = `<div class="pml-card">
      <div class="pml-card-h">Progress</div>
      <div class="pml-kv"><span>Lifecycle steps</span><b>${doneN} of ${counted.length} done</b></div>
      <div class="pml-kv"><span>Overdue</span><b class="${steps.some((s) => s.state === "overdue") ? "text-rose-700" : ""}">${steps.filter((s) => s.state === "overdue").length}</b></div>
      <div class="pml-kv"><span>Crew forms to review</span><b>${td.to_review || 0}${td.flags ? ` · ⚑ ${td.flags}` : ""}</b></div>
      <div class="pml-kv"><span>Receipts since yesterday</span><b>${td.receipts || 0}</b></div>
      <div class="pml-kv"><span>Emails sent</span><b>${(d.messages || []).filter((m) => m.status === "sent").length}</b></div>
      <div class="text-[11px] text-black/45 mt-1">% complete by area comes with the daily loop (next phase).</div>
    </div>`;
  return `<div class="pml-cards">${jobCardHtml(assignment, cl)}${sched}${moneyCard}${prog}</div>`;
}

// ── the PM marks the job complete ───────────────────────────────────────────
async function openCompleteModal(qboId, onDone) {
  const overlay = document.createElement("div");
  overlay.className = "fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3";
  overlay.innerHTML = `<div class="pm-modal-card" style="max-width:560px"><div class="pm-modal-body"><div class="text-sm text-black/40 py-4">Checking the job…</div></div></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  const el = overlay.querySelector(".pm-modal-body");
  let c;
  try { c = await api(`/pm/project/${encodeURIComponent(qboId)}/complete`); }
  catch (e) { el.innerHTML = `<div class="text-sm text-red-700 py-4">${esc(e?.message || String(e))}</div>`; return; }
  const today = new Date().toLocaleDateString("en-CA");
  el.innerHTML = `
    <div class="text-base font-extrabold text-ink-900">Mark the job complete</div>
    <div class="text-xs text-black/55 mt-1">This hands the job to the office's Closeout (final invoice, final crew pay, books) and takes it off your board. The office is told.</div>
    ${c.missing.length ? `<div class="pml-review mt-3"><div class="text-[11px] font-bold uppercase tracking-wide text-amber-800">Still open</div>
        <ul class="pml-list">${c.missing.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>
        <div class="text-[11px] text-black/55 mt-1">Finish these first, or say below why it's complete anyway. The office sees your note in Closeout.</div></div>`
      : `<div class="pml-banner good mt-3">Everything's in: completion form, work days confirmed, equipment off-rented.</div>`}
    <label class="pmc-f mt-3"><span>Last day</span><input type="date" class="input text-sm" data-on value="${today}"></label>
    <textarea class="input text-sm mt-2 w-full" rows="3" data-note placeholder="${c.missing.length ? "Why it's complete anyway (required)" : "Note for the office (optional)"}"></textarea>
    <div class="flex items-center gap-2 justify-end mt-3">
      <button type="button" class="pd-btn" data-x>Cancel</button>
      <button type="button" class="btn-primary text-sm px-4 py-2 rounded-lg" data-go>Mark complete</button>
    </div>
    <div class="text-xs text-red-700 mt-2" data-msg></div>`;
  el.querySelector("[data-x]").addEventListener("click", close);
  el.querySelector("[data-go]").addEventListener("click", async (e) => {
    const note = el.querySelector("[data-note]").value.trim();
    if (c.missing.length && !note) { el.querySelector("[data-msg]").textContent = "Add a note saying why it's complete with these still open."; return; }
    e.target.disabled = true;
    try {
      await api(`/pm/project/${encodeURIComponent(qboId)}/complete`, { method: "POST", body: JSON.stringify({ note, on: el.querySelector("[data-on]").value }) });
      close(); onDone && onDone();
    } catch (err) { e.target.disabled = false; el.querySelector("[data-msg]").textContent = err?.message || String(err); }
  });
}

// ── Work days tab: the PM's management setup and the daily record ───────────
const DAY_STATE = {
  worked: ["Worked", "wd-worked"], extra: ["Worked (added day)", "wd-worked"], not_worked: ["Didn't work", "wd-not"],
  unconfirmed: ["Not confirmed yet", "wd-unconf"], assumed: ["Before the app tracked days: counted as worked", "wd-assumed"],
  planned: ["Planned", "wd-planned"], off: ["Off", "wd-off"],
};
const iso = (d) => d.toLocaleDateString("en-CA");
const addDays = (s, n) => { const d = new Date(`${s}T00:00:00`); d.setDate(d.getDate() + n); return iso(d); };

export async function mountPmSchedule(container, qboId, switchTab) {
  container.innerHTML = `<div class="p-5 text-sm text-black/40">Loading the work days…</div>`;
  let w;
  try { w = await api(`/pm/project/${encodeURIComponent(qboId)}/workdays`); }
  catch (e) { container.innerHTML = `<div class="p-5 text-sm text-red-700">Couldn't load the work days: ${esc(e?.message || String(e))}</div>`; return; }
  const reload = () => mountPmSchedule(container, qboId, switchTab);
  const t = w.totals, today = w.today;
  const reasons = w.reasons;
  const save = async (changes, extra = {}) => {
    const r = await api(`/pm/project/${encodeURIComponent(qboId)}/workdays`, { method: "POST", body: JSON.stringify({ changes, ...extra }) });
    if (r.outside && r.outside.length) alert(`Added outside the scheduled dates: ${r.outside.join(", ")}.\n\nThe office has been told; they'll update the schedule and crew pay in Project Setup.`);
    reload();
  };

  // Days to confirm: today and past unconfirmed days, per crew
  const toConfirm = [];
  for (const l of w.lines) {
    const cells = w.cells[String(l.row)] || {};
    for (const [day, c] of Object.entries(cells)) {
      if ((c.state === "unconfirmed") || (day === today && c.state === "planned")) toConfirm.push({ l, day, c });
    }
  }
  toConfirm.sort((a, b) => a.day.localeCompare(b.day));
  const confirmHtml = toConfirm.length ? `<div class="pml-card" style="margin-bottom:14px">
      <div class="pml-card-h">Confirm the crews' days <span class="text-[11px] font-normal text-black/45">${toConfirm.length} to confirm</span></div>
      ${toConfirm.slice(0, 20).map(({ l, day }) => `<div class="wd-confirm">
        <div class="min-w-0 flex-1"><b>${esc(l.company)}${l.lead ? ` · ${esc(l.lead)}` : ""}</b> <span class="text-black/50">${day === today ? "today" : new Date(`${day}T00:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}</span></div>
        <button type="button" class="pd-btn" data-w="1" data-row="${l.row}" data-day="${day}">Worked</button>
        <button type="button" class="pd-btn" data-w="0" data-row="${l.row}" data-day="${day}">Didn't work</button></div>`).join("")}
      ${toConfirm.length > 20 ? `<div class="text-[11px] text-black/45 mt-1">${toConfirm.length - 20} more below on the calendar.</div>` : ""}
      ${toConfirm.filter((x) => x.day !== today).length > 1 ? `<button type="button" class="pd-btn mt-2" data-allworked>All past days worked</button>` : ""}
    </div>` : "";

  const grid = (l) => {
    const cells = w.cells[String(l.row)] || {};
    const days = Object.keys(cells).sort();
    let start = [l.start, days[0]].filter(Boolean).sort()[0];
    let end = [l.end, days[days.length - 1]].filter(Boolean).sort().reverse()[0];
    const s0 = new Date(`${start}T00:00:00`);
    start = addDays(start, -((s0.getDay() + 6) % 7));            // back to Monday
    const e0 = new Date(`${end}T00:00:00`);
    end = addDays(end, (7 - e0.getDay()) % 7);                    // on to Sunday
    let html = "";
    for (let d = start; d <= end; d = addDays(d, 1)) {
      const c = cells[d];
      const inRange = d >= l.start && d <= l.end;
      const st = c ? c.state : (inRange ? "off" : "none");
      const [label, cls] = DAY_STATE[st] || ["", "wd-none"];
      const dd = new Date(`${d}T00:00:00`);
      const tip = `${dd.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}: ${label}${c && c.reason ? ` (${(reasons.find((r) => r.key === c.reason) || {}).label || c.reason})` : ""}${c && c.added ? " · added by the PM" : ""}${c && c.removed ? " · taken off the plan" : ""}${c && c.outside ? " · outside the scheduled dates" : ""}${c && c.source === "daily_update" ? " · from the crew's Daily Update" : ""}`;
      html += `<button type="button" class="wd-cell ${cls}${d === today ? " today" : ""}${c && c.outside ? " outside" : ""}" data-cell="${l.row}|${d}" title="${esc(tip)}" ${st === "none" ? "" : ""}>
        <span class="wd-n">${dd.getDate() === 1 || d === start ? dd.toLocaleDateString([], { month: "short", day: "numeric" }) : dd.getDate()}</span>${st === "not_worked" ? '<span class="wd-x">×</span>' : st === "unconfirmed" ? '<span class="wd-x">?</span>' : ""}</button>`;
    }
    const lt = l.totals || {};
    return `<div class="wd-crew">
      <div class="wd-crew-h"><b>${esc(l.company)}</b>${l.lead ? ` · ${esc(l.lead)}` : ` · <span class="text-amber-700">lead TBD</span>`}${l.slot ? ` <span class="text-black/40">${esc(l.slot)}</span>` : ""}
        <span class="text-[11px] text-black/50">${md(l.start)} → ${md(l.end)}</span>
        <span class="ml-auto text-[11px] text-black/55 tabular-nums">${lt.planned || 0} planned · ${(lt.worked || 0) + (lt.assumed || 0)} worked · ${lt.not_worked || 0} not · ${lt.left || 0} ahead</span></div>
      <div class="wd-week wd-dow"><span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span><span>Sun</span></div>
      <div class="wd-week">${html}</div>
    </div>`;
  };

  container.innerHTML = `<div class="p-4 sm:p-5">
    <div class="pml-summary" style="grid-template-columns:minmax(0,1.4fr) repeat(2,minmax(120px,1fr))">
      <div>
        <div class="text-sm font-extrabold text-ink-900">Crew work days</div>
        <div class="text-xs text-black/55 mt-0.5">Set which days each crew works inside the office's dates, then confirm each day as worked or not. Crew-days used come from here. A day added outside the dates goes to the office as a date change.</div>
        <label class="flex items-center gap-2 mt-2 text-xs font-semibold text-ink-900"><button type="button" class="pm-switch ${w.work_weekends ? "on" : ""}" data-weekends aria-pressed="${w.work_weekends}"></button> Crews work weekends on this job</label>
      </div>
      <div class="pmb-metric"><div class="pmb-mlabel" style="display:block">Used / quoted</div>
        <div class="text-lg font-extrabold tabular-nums text-ink-900">${t.used} / ${w.quoted ? `${w.quoted_estimated ? "≈" : ""}${w.quoted}` : "—"}</div>
        <div class="text-[11px] text-black/50">${t.planned} planned · ${t.planned_left} ahead${t.unconfirmed ? ` · <span class="text-amber-700">${t.unconfirmed} to confirm</span>` : ""}</div></div>
      <div class="pmb-metric"><div class="pmb-mlabel" style="display:block">Check</div>
        <div class="text-[12px] text-ink-900">${w.sheet ? `Job Schedule: ${w.sheet.used} used of ${w.sheet.planned}` : "Not on the Job Schedule"}</div>
        <div class="text-[11px] text-black/45">Reference only, not used for the numbers</div></div>
    </div>
    <div class="pml-banner ${w.setup_done_at ? "good" : "info"}">${w.setup_done_at
      ? `<b>Management setup done</b> ${md(w.setup_done_at)}${w.setup_done_by ? ` by ${esc(w.setup_done_by)}` : ""}. Changes you make here are still saved.`
      : `<b>When the work days and the crew forms are set,</b> confirm it here. <button type="button" class="pd-btn" data-goto="forms">Check the forms</button>`}
      ${w.setup_done_at ? "" : `<button type="button" class="btn-primary text-xs px-3 py-1.5 rounded-lg" data-setupdone>Management setup done</button>`}</div>
    ${confirmHtml}
    <div class="wd-legend">${["worked", "not_worked", "unconfirmed", "planned", "assumed", "off"].map((k) => `<span><i class="wd-cell ${DAY_STATE[k][1]}"></i>${k === "assumed" ? "Before tracking" : DAY_STATE[k][0]}</span>`).join("")}<span>Click a day to change it</span></div>
    ${w.lines.length ? w.lines.map(grid).join("") : `<div class="text-sm text-black/50 py-4">No crews on dated schedule lines yet. The office assigns crews and dates in Project Setup.</div>`}
  </div>`;

  container.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b || !container.contains(b)) return;
    try {
      if (b.dataset.goto) { switchTab(b.dataset.goto); return; }
      if (b.hasAttribute("data-weekends")) { await save([], { weekends: !w.work_weekends }); return; }
      if (b.hasAttribute("data-setupdone")) { b.disabled = true; await api(`/pm/project/${encodeURIComponent(qboId)}/workdays/confirm`, { method: "POST" }); reload(); return; }
      if (b.hasAttribute("data-allworked")) {
        const ch = toConfirm.filter((x) => x.day !== today).map((x) => ({ row: x.l.row, day: x.day, worked: 1 }));
        if (confirm(`Mark ${ch.length} past days as worked?`)) await save(ch);
        return;
      }
      if (b.dataset.w) {
        if (b.dataset.w === "1") await save([{ row: +b.dataset.row, day: b.dataset.day, worked: 1 }]);
        else { const r = await pickReason(reasons); if (r) await save([{ row: +b.dataset.row, day: b.dataset.day, worked: 0, reason: r.reason, note: r.note }]); }
        return;
      }
      if (b.dataset.cell) {
        const [row, day] = b.dataset.cell.split("|");
        const c = (w.cells[row] || {})[day];
        const act = await dayMenu(day, c, today, reasons);
        if (act) await save([{ row: +row, day, ...act }]);
      }
    } catch (err) { alert(err?.message || String(err)); }
  });
}

function miniModal(html) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3";
    overlay.innerHTML = `<div class="pm-modal-card" style="max-width:420px"><div class="pm-modal-body">${html}</div></div>`;
    document.body.appendChild(overlay);
    const done = (v) => { overlay.remove(); resolve(v); };
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(null); });
    overlay.addEventListener("click", (e) => {
      const b = e.target.closest("[data-act]");
      if (!b) return;
      const a = b.getAttribute("data-act");
      if (a === "cancel") return done(null);
      const sel = overlay.querySelector("[data-reason]"), note = overlay.querySelector("[data-rnote]");
      const v = JSON.parse(a);
      if (v.worked === 0) {
        if (sel && !sel.value) { sel.focus(); return; }
        v.reason = sel ? sel.value : undefined; v.note = note ? note.value : undefined;
      }
      done(v);
    });
  });
}

function reasonFields(reasons) {
  return `<select class="input text-sm w-full mt-2" data-reason><option value="">Why didn't the crew work?</option>${reasons.map((r) => `<option value="${r.key}">${esc(r.label)}</option>`).join("")}</select>
    <input class="input text-sm w-full mt-2" data-rnote placeholder="Note (optional)">`;
}

async function pickReason(reasons) {
  const v = await miniModal(`<div class="text-sm font-extrabold text-ink-900">Crew didn't work</div>${reasonFields(reasons)}
    <div class="flex gap-2 justify-end mt-3"><button class="pd-btn" data-act="cancel">Cancel</button><button class="btn-primary text-sm px-3 py-1.5 rounded-lg" data-act='{"worked":0}'>Save</button></div>`);
  return v;
}

async function dayMenu(day, c, today, reasons) {
  const past = day <= today;
  const st = c ? c.state : "off";
  const label = new Date(`${day}T00:00:00`).toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
  const btn = (txt, v, main) => `<button class="${main ? "btn-primary text-sm px-3 py-1.5 rounded-lg" : "pd-btn"}" data-act='${JSON.stringify(v)}'>${txt}</button>`;
  const opts = [];
  if (past) {
    if (st !== "worked" && st !== "extra") opts.push(btn("Worked", { worked: 1, ...(c && c.planned ? {} : { planned: 1 }) }, true));
    if (c && c.planned && st !== "not_worked") opts.push(`<div class="w-full">${reasonFields(reasons)}<div class="mt-2">${btn("Didn't work", { worked: 0 })}</div></div>`);
    if (c && (st === "worked" || st === "not_worked") && c.source !== "daily_update") opts.push(btn("Not confirmed", { worked: -1 }));
  }
  if (c && c.planned && !past) opts.push(btn("Take off the plan", { planned: 0 }));
  if ((!c || !c.planned) && !past) opts.push(btn("Add as a work day", { planned: 1 }, true));
  if (c && (c.added || c.removed)) opts.push(btn("Back to the plan", { planned: -1 }));
  return miniModal(`<div class="text-sm font-extrabold text-ink-900">${esc(label)}</div>
    <div class="text-xs text-black/55 mb-2">${esc((DAY_STATE[st] || ["Off"])[0])}${c && c.reason ? ` · ${esc((reasons.find((r) => r.key === c.reason) || {}).label || c.reason)}` : ""}${c && c.by ? ` · ${esc(c.by)}` : ""}</div>
    <div class="flex flex-wrap gap-2">${opts.join("") || `<span class="text-xs text-black/45">Nothing to change on this day.</span>`}</div>
    <div class="flex justify-end mt-3"><button class="pd-btn" data-act="cancel">Close</button></div>`);
}

// ── kickoff checklist PDF ───────────────────────────────────────────────────
export async function openChecklistPdf(qboId, form, btn) {
  const w = window.open("", "_blank");
  if (btn) btn.disabled = true;
  try {
    const res = await fetch(`/api/pm/project/${encodeURIComponent(qboId)}/checklist/${form}.pdf`, { headers: { Authorization: `Bearer ${getToken()}` } });
    if (!res.ok) throw new Error(`couldn't make the PDF (${res.status})`);
    const url = URL.createObjectURL(await res.blob());
    if (w) w.location.href = url; else window.location.href = url;
  } catch (e) { if (w) w.close(); alert(e?.message || String(e)); }
  finally { if (btn) btn.disabled = false; }
}

// ── email composer ──────────────────────────────────────────────────────────
export async function openEmailComposer(qboId, kind, onDone) {
  const overlay = document.createElement("div");
  overlay.className = "fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3";
  overlay.innerHTML = `<div class="pm-modal-card" style="max-width:760px"><div class="pm-modal-body"><div class="text-sm text-black/40 py-4">Writing the email…</div></div></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  const bodyEl = overlay.querySelector(".pm-modal-body");
  let m;
  try { m = await api(`/pm/project/${encodeURIComponent(qboId)}/email/${kind}`); }
  catch (e) { bodyEl.innerHTML = `<div class="text-sm text-red-700 py-4">Couldn't write the email: ${esc(e?.message || String(e))}</div>`; return; }

  const people = m.people || [];
  const extra = [];
  if (m.cost && m.cost.length) extra.push(`<div class="pml-review" style="margin:0"><div class="text-[11px] font-bold uppercase tracking-wide text-amber-800">Usually costs money: check the quote covers it</div><ul class="pml-list">${m.cost.map((c) => `<li>${esc(c.text)}</li>`).join("")}</ul></div>`);
  bodyEl.innerHTML = `
    <div class="flex items-start gap-2 mb-3">
      <div class="min-w-0 flex-1"><div class="text-base font-extrabold text-ink-900">${esc(m.label || "Email")}</div>
        <div class="text-xs text-black/50 truncate">${esc(m.job.name)}${m.last_sent ? ` · last sent ${md(m.last_sent.at)}` : ""}${m.from_last ? " · starts from the last update" : ""}</div></div>
      <button type="button" class="pd-btn" data-x>Close</button>
    </div>
    <div class="grid gap-2">
      <label class="pmc-f"><span>To</span><input class="input text-sm" data-f="to" value="${esc(m.to || "")}" placeholder="name@company.com"></label>
      <label class="pmc-f"><span>CC</span><input class="input text-sm" data-f="cc" value="" placeholder="Optional"></label>
      ${people.length ? `<div class="pmc-people">${people.map((p, i) => `<span class="pmc-person" title="${esc(p.email)}">
          <span class="truncate"><b>${esc(p.name || p.email)}</b> <span class="text-black/45">${esc(p.role || "")}</span></span>
          <button type="button" data-add="to" data-i="${i}">To</button><button type="button" data-add="cc" data-i="${i}">CC</button></span>`).join("")}</div>`
        : `<div class="text-[11px] text-black/45">No contacts with an email on this job yet. Add them on the Contacts tab.</div>`}
      <label class="pmc-f"><span>Subject</span><input class="input text-sm" data-f="subject" value="${esc(m.subject || "")}"></label>
      <textarea class="input text-sm pmc-body" data-f="body" rows="14">${esc(m.body || "")}</textarea>
      ${m.attach || m.pdf ? `<div class="flex items-center gap-2 flex-wrap text-xs text-black/60"><span>📎 Attach: ${esc(m.attach || "the kickoff checklist PDF")}</span>
          ${m.pdf ? `<button type="button" class="pd-btn" data-pdf="${m.pdf}">Download checklist PDF</button>` : ""}</div>` : ""}
      ${extra.join("")}
      ${m.portal && /#\/client/.test(m.body || "") ? `<div class="text-[11px] ${m.portal.has_access ? "text-black/55" : "text-amber-800"}">${m.portal.has_access
        ? "The photo link opens the customer portal; this customer has a portal link from the office."
        : "The photo link opens the customer portal, but this customer has no portal link yet. Ask the office to make one on the Customer Portal page, so the customer can open the photos."}</div>` : ""}
      <div class="text-[11px] text-black/45">"Open in my email" starts the message in your own email app (Outlook) so the customer replies to you. Send it there, then come back and press <b>Mark as sent</b> to record it on the job and file a copy to "7 Notes"${m.pdf ? ' (and the checklist PDF to "1 Kickoff")' : ""}.</div>
      <div class="flex items-center gap-2 flex-wrap pt-1">
        <button type="button" class="pd-btn" data-open>Open in my email</button>
        <button type="button" class="pd-btn" data-copy>Copy text</button>
        <span class="flex-1"></span>
        <button type="button" class="pd-btn" data-nn>Not needed</button>
        <button type="button" class="btn-primary text-sm px-4 py-2 rounded-lg" data-sent>Mark as sent</button>
      </div>
      <div class="text-xs" data-msg></div>
    </div>`;
  const f = (k) => bodyEl.querySelector(`[data-f="${k}"]`);
  const addTo = (field, email) => {
    const cur = f(field).value.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
    if (!cur.includes(email)) cur.push(email);
    f(field).value = cur.join(", ");
  };
  const say = (t, bad) => { const el = bodyEl.querySelector("[data-msg]"); el.className = `text-xs ${bad ? "text-red-700" : "text-emerald-700"}`; el.textContent = t; };
  const save = async (status, btn) => {
    let note = null;
    if (status === "not_needed") { note = window.prompt("Why isn't it needed? (optional)", ""); if (note === null) return; }
    btn.disabled = true;
    try {
      const r = await api(`/pm/project/${encodeURIComponent(qboId)}/email/${kind}`, { method: "POST", body: JSON.stringify({
        status, to: f("to").value.trim(), cc: f("cc").value.trim(), subject: f("subject").value, body: f("body").value, note }) });
      const errs = (r.filed || []).filter((x) => x.error).map((x) => x.error);
      if (errs.length) alert(`Recorded. ${errs.join(" ")}`);
      close(); onDone && onDone();
    } catch (e) { btn.disabled = false; say(`Couldn't save: ${e?.message || e}`, true); }
  };
  bodyEl.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.hasAttribute("data-x")) close();
    else if (b.dataset.add) addTo(b.dataset.add, people[+b.dataset.i].email);
    else if (b.dataset.pdf) openChecklistPdf(qboId, b.dataset.pdf, b);
    else if (b.hasAttribute("data-open")) {
      const q = [];
      if (f("cc").value.trim()) q.push(`cc=${encodeURIComponent(f("cc").value.trim())}`);
      q.push(`subject=${encodeURIComponent(f("subject").value)}`);
      q.push(`body=${encodeURIComponent(f("body").value)}`);
      window.location.href = `mailto:${encodeURIComponent(f("to").value.trim()).replace(/%2C/gi, ",").replace(/%40/g, "@")}?${q.join("&")}`;
      say("Opened in your email app. After you send it, press Mark as sent.");
    } else if (b.hasAttribute("data-copy")) {
      try { await navigator.clipboard.writeText(`Subject: ${f("subject").value}\n\n${f("body").value}`); say("Copied."); }
      catch (_) { f("body").select(); say("Select-all done: press Ctrl+C to copy.", false); }
    } else if (b.hasAttribute("data-nn")) save("not_needed", b);
    else if (b.hasAttribute("data-sent")) save("sent", b);
  });
}
