// PM Portal v2, Phase 1 (2026-11-24): the PM home board, the Lifecycle tab,
// the email composer and the kickoff checklist PDFs. Backend: app/pm/lifecycle.py.
// Built from Leo's Project Lifecycle and what real 2026 jobs show (PM & Crew
// Portal Plan). Every screen sits on the dark page with white cards (UI-STYLE.md).
import { api, getToken } from "../api.js";
import { escapeHtml as esc } from "../utils/html.js";
import { chip, C } from "../utils/ui.js";
import { shareChip, handleShareClick } from "../utils/doc-share.js";
import { openDocViewer } from "../utils/doc-viewer.js";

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

// ── Lifecycle tab ───────────────────────────────────────────────────────────
const STATE_CHIP = {
  done: ["Done", C.good], not_needed: ["Not needed", C.quiet], optional: ["Optional", C.quiet],
  not_recorded: ["Not recorded", C.quiet], waiting: ["Waiting", C.quiet], overdue: ["Overdue", C.bad],
  due_today: ["Due today", C.warn], due_soon: ["Due soon", C.info], later: ["Later", C.quiet],
};

// opts.stepper (Projects dashboard working mode): one stage at a time behind
// stage tabs, no summary (the working view's header has the meters).
const _stageSel = new Map();   // qboId -> selected stage key (stepper mode)
export async function mountPmLifecycle(container, qboId, switchTab, opts = {}) {
  // reload() mounts into the same container: drop the previous mount's click handler
  container._pmlAc?.abort();
  const ac = container._pmlAc = new AbortController();
  container.innerHTML = `<div class="p-5 text-sm text-black/40">Loading the job's lifecycle…</div>`;
  let d, ov = null, cl = null, docs = null;
  const q = encodeURIComponent(qboId);
  try {
    // The Job card (people, crews, travel, equipment, notes) and the crew-lead
    // prompt come from the endpoints the old Overview tab used; best-effort.
    [d, ov, cl, docs] = await Promise.all([
      api(`/pm/project/${q}/lifecycle`),
      api(`/pm/project/${q}/job`).catch(() => null),
      api(`/pm/project/${q}/crew-leads`).catch(() => null),
      // 12/7 (owner): the upload boxes list what's already in their folder
      api(`/documents/project/${q}`).catch(() => null),
    ]);
  }
  catch (e) { container.innerHTML = `<div class="p-5 text-sm text-red-700">Couldn't load the lifecycle: ${esc(e?.message || String(e))}</div>`; return; }
  const reload = () => mountPmLifecycle(container, qboId, switchTab, opts);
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
    // the crew boss accepts in their portal, or the office records it in Setup
    if (s.key === "crew_offer") return s.state === "done" ? "" : `<a class="pd-btn" href="#/setup?job=${encodeURIComponent(qboId)}" title="The office records an offer accepted outside the app in Project Setup → Schedules → Crew payments">In Project Setup</a>`;
    if (s.ticked) b.push(`<button type="button" class="pd-btn" data-step="${s.key}" data-state="open" title="Undo the tick">Reopen</button>`);
    else if (!["done", "not_needed"].includes(s.state)) {
      b.push(`<button type="button" class="pd-btn" data-step="${s.key}" data-state="done">Mark done</button>`);
      b.push(`<button type="button" class="pd-btn" data-step="${s.key}" data-state="not_needed">Not needed</button>`);
    }
    return b.join("");
  };

  // Project Setup's own steps and flags (12/6): the office does these; the PM sees
  // what's still open, e.g. the Job Schedule showing a different crew.
  const su = d.setup;
  const setupDetail = () => {
    if (!su) return "";
    const fl = su.flags.filter((f) => f.tone !== "info" && !/^Dates set/.test(f.text));
    if (!su.open.length && !fl.length) return "";
    return `<div class="pml-setupd">
      <div class="text-[11px] text-black/60"><b>Project Setup: ${su.done} of ${su.total} steps done.</b>${su.open.length ? ` Still open: ${su.open.map((x) => esc(x.label.replace(/ \(.*\)$/, "")) + (x.state === "review" ? " (re-review)" : x.state === "waiting" ? " (waiting)" : "")).join("; ")}.` : ""}</div>
      ${fl.map((f) => `<div class="text-[11px] ${f.tone === "bad" ? "text-rose-700" : "text-amber-800"} mt-0.5">⚑ ${esc(f.text)}</div>`).join("")}
      <a class="text-[11px] underline text-black/60" href="#/setup?job=${encodeURIComponent(su.key)}">Open in Project Setup</a></div>`;
  };

  // What's in an upload box's folder (12/7): name, a thumbnail for photos, the
  // customer-portal switch, and a shortcut to the folder in Documents.
  const isImg = (n) => /\.(png|jpe?g|gif|webp|heic|heif)$/i.test(String(n || ""));
  const folderFiles = (f) => (docs && docs.files && docs.files[f]) || [];
  const upFiles = (f, lab) => {
    if (!docs) return "";
    const fs = folderFiles(f), shown = fs.slice(0, 8);
    return `<div class="pml-upf">
      <div class="pml-upf-h"><span>${fs.length ? `${fs.length} file${fs.length === 1 ? "" : "s"} in ${esc(lab)}` : `Nothing in ${esc(lab)} yet`}</span>
        ${switchTab ? `<button type="button" class="pml-upf-go" data-gofolder="${esc(f)}">Open the folder in Documents →</button>` : ""}</div>
      ${shown.map((x) => `<div class="pml-upf-row">
          <button type="button" class="pml-upf-th" data-docview="${x.id}" data-docname="${esc(x.filename || "")}" title="View ${esc(x.filename || "")}">${isImg(x.filename) && !x.link_only ? `<img data-upimg="${x.id}" alt="">` : `<span>${esc((String(x.filename || "").split(".").pop() || "file").slice(0, 4).toUpperCase())}</span>`}</button>
          <button type="button" class="pml-upf-n" data-docview="${x.id}" data-docname="${esc(x.filename || "")}">${esc(x.filename || "(unnamed)")}<small>${x.created_at ? md(x.created_at) : ""}${x.uploaded_by ? ` · ${esc(x.uploaded_by)}` : ""}</small></button>
          ${shareChip(x)}</div>`).join("")}
      ${fs.length > shown.length ? `<div class="text-[11px] text-black/45">${fs.length - shown.length} more in the folder.</div>` : ""}</div>`;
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
        ${s.key === "setup_ready" ? setupDetail() : ""}
        ${UPLOADS[s.key] ? UPLOADS[s.key].map(([f, lab]) => `<div class="pml-drop" data-upfolder="${f}" data-uplabel="${esc(lab)}">
            <span>Drop ${esc(/^[A-Z][a-z]/.test(lab) ? lab[0].toLowerCase() + lab.slice(1) : lab)} here, or</span> <button type="button" class="pd-btn" data-pick-up="${f}">Choose files</button></div>${upFiles(f, lab)}`).join("") : ""}
      </div>
      <div class="pml-step-act">${actions(s)}</div>
    </div>`;
  };

  const td = d.today || {};
  const dl = d.deadline_hour > 12 ? `${d.deadline_hour - 12} PM` : `${d.deadline_hour} AM`;
  const dailyCard = () => {
    if (!j.start || today < j.start) return `<div class="text-xs text-black/45 px-1">Starts ${shortDay(j.start)}. From the first work day: the crew's Daily Update by ${dl}, receipts the same day, and the customer update.</div>`;
    if (!td.work_day) return `<div class="text-xs text-black/45 px-1">${j.finish && today > j.finish ? "The scheduled work days are over." : "Not a work day today."}</div>`;
    const dlx = td.daily_lines && td.daily_lines.of > 1 ? ` (${td.daily_lines.in} of ${td.daily_lines.of} crews)` : "";
    const crew = td.daily === "in" ? chip(`Daily Update in${dlx}`, C.good) : td.daily === "photos" ? chip(`${td.photos} photos in, no Daily Update form`, C.good)
      : td.daily === "missing" ? chip(`No Daily Update by ${dl}${dlx}`, C.bad) : chip(`Daily Update due by ${dl}${dlx}`, C.quiet);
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
  const counts = (st) => {
    const counted = st.steps.filter((s) => !["optional", "not_recorded"].includes(s.state));
    return [counted.filter((s) => ["done", "not_needed"].includes(s.state)).length, counted.length];
  };
  const due = (s) => ["overdue", "due_today", "due_soon"].includes(s.state);
  let sel = _stageSel.get(qboId);
  if (opts.stepper && !sel) {
    const pick = d.stages.find((st) => st.steps.some((s) => due(s) && s.who === "pm")) || d.stages.find((st) => st.steps.some(due))
      || d.stages.find((st) => st.steps.some((s) => !["done", "not_needed", "optional", "not_recorded"].includes(s.state))) || d.stages[0];
    sel = pick ? pick.key : "messages";
  }
  const stageTabsHtml = () => `<div class="pml-stagetabs" role="tablist">${d.stages.map((st) => {
      const [dn, tot] = counts(st), late = st.steps.some((s) => s.state === "overdue");
      return `<button type="button" role="tab" class="pml-stab${st.key === sel ? " on" : ""}" data-stg="${st.key}" aria-selected="${st.key === sel}">
        <b>${esc(st.label)}</b><small>${tot ? `${dn} of ${tot}` : "—"}${late ? ` · <span class="late">overdue</span>` : ""}</small>
        <span class="pml-sbar"><i style="width:${tot ? Math.round(dn / tot * 100) : 0}%;background:${late ? "#e11d48" : "#059669"}"></i></span></button>`;
    }).join("")}
    <button type="button" role="tab" class="pml-stab${sel === "messages" ? " on" : ""}" data-stg="messages" aria-selected="${sel === "messages"}"><b>Emails</b><small>${msgs.length} recorded</small></button>
    <button type="button" role="tab" class="pml-stab${sel === "changes" ? " on" : ""}" data-stg="changes" aria-selected="${sel === "changes"}"><b>Office changes</b><small>last 60 days</small></button>
    </div>`;
  const stageHtml = d.stages.filter((st) => !opts.stepper || st.key === sel).map((st) => {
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

  const msgSec = `<section class="pml-stage">
      <div class="pml-stage-h"><span class="text-sm font-extrabold text-ink-900">Messages</span><span class="text-[11px] text-black/45">emails recorded for this job, newest first</span></div>
      ${msgs.length ? msgs.map((m) => `<div class="pml-msg">
          <span class="text-[11px] text-black/45 tabular-nums w-16 shrink-0">${md(m.at)}</span>
          <div class="min-w-0 flex-1"><div class="text-xs font-semibold text-ink-900 truncate">${esc(m.subject || m.label)}</div>
            <div class="text-[11px] text-black/50 truncate">${m.status === "sent" ? "Sent" : "Not needed"}${m.to_addr ? ` to ${esc(m.to_addr)}` : ""}${m.note ? ` · ${esc(m.note)}` : ""}${m.by_email ? ` · ${esc(m.by_email)}` : ""}</div></div>
        </div>`).join("") : `<div class="text-xs text-black/45 px-1 py-2">No emails recorded yet. Emails written here are saved to this list and filed to "7 Notes".</div>`}
    </section>`;
  const chgSec = `<section class="pml-stage">
      <div class="pml-stage-h"><span class="text-sm font-extrabold text-ink-900">Changes from the office</span><span class="text-[11px] text-black/45">dates, crews, PM, schedules and setup, last 60 days</span></div>
      <div data-changes><div class="text-xs text-black/40 px-1 py-2">Loading…</div></div>
    </section>`;
  if (opts.stepper) {
    container.innerHTML = `<div class="p-4 sm:p-5">
      ${banners.join("")}
      ${stageTabsHtml()}
      ${sel === "messages" ? msgSec : sel === "changes" ? chgSec : stageHtml}
      <details class="pml-jobcard"><summary>Job card: people, crews, travel, equipment and notes</summary>${jobCardsHtml(d, ov && ov.assignment, cl)}</details>
    </div>`;
  } else container.innerHTML = `<div class="p-4 sm:p-5">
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
    ${msgSec}
    ${chgSec}
  </div>`;

  // photo thumbnails in the upload boxes: a signed URL each, only for the few shown
  container.querySelectorAll("[data-upimg]").forEach(async (img) => {
    img.onerror = () => { img.replaceWith(Object.assign(document.createElement("span"), { textContent: "IMG" })); };
    try { const r = await api(`/documents/file/${img.dataset.upimg}/url`); if (r.url) img.src = r.url; } catch (_) { /* name still shows */ }
  });

  // Upload boxes on steps (12/6): files go to the job's Documents folder the
  // step reads, so the step ticks itself (the folder tree mirrors OPI's Drive).
  const upload = async (files, folder, label) => {
    files = [...(files || [])].filter((f) => f.size > 0 && f.size <= 100 * 1024 * 1024);
    if (!files.length) return;
    const box = container.querySelector(`[data-upfolder="${folder}"]`);
    let ok = 0; const bad = [];
    for (const [i, f] of files.entries()) {
      if (box) box.firstElementChild.textContent = `Uploading ${i + 1} of ${files.length}: ${f.name}…`;
      const fd = new FormData(); fd.append("file", f);
      try { await api(`/documents/project/${encodeURIComponent(qboId)}?folder=${encodeURIComponent(folder)}`, { method: "POST", body: fd }); ok++; }
      catch (err) { bad.push(`${f.name}: ${err?.message || err}`); }
    }
    if (bad.length) alert(`${ok} uploaded to ${label}. Not uploaded: ${bad.join("; ")}`);
    opts.onChange?.(); reload();
  };
  container.addEventListener("dragover", (e) => {
    const z = e.target.closest("[data-upfolder]");
    if (!z) return;
    e.preventDefault(); z.classList.add("over");
  }, { signal: ac.signal });
  container.addEventListener("dragleave", (e) => { const z = e.target.closest("[data-upfolder]"); if (z && !z.contains(e.relatedTarget)) z.classList.remove("over"); }, { signal: ac.signal });
  container.addEventListener("drop", (e) => {
    const z = e.target.closest("[data-upfolder]");
    if (!z) return;
    e.preventDefault(); z.classList.remove("over");
    upload(e.dataTransfer?.files, z.dataset.upfolder, z.dataset.uplabel);
  }, { signal: ac.signal });

  container.addEventListener("click", async (e) => {
    const t = e.target.closest("button");
    if (!t || !container.contains(t)) return;
    if (t.dataset.share) { await handleShareClick(e, (id) => Object.values(docs?.files || {}).flat().find((x) => String(x.id) === String(id))); return; }
    if (t.dataset.docview) { openDocViewer({ id: Number(t.dataset.docview), filename: t.dataset.docname || "" }); return; }
    if (t.dataset.gofolder) { switchTab && switchTab("documents", t.dataset.gofolder); return; }
    if (t.dataset.pickUp) {
      const z = t.closest("[data-upfolder]");
      const inp = document.createElement("input");
      inp.type = "file"; inp.multiple = true;
      inp.onchange = () => upload(inp.files, z.dataset.upfolder, z.dataset.uplabel);
      inp.click();
      return;
    }
    if (t.dataset.stg) { _stageSel.set(qboId, t.dataset.stg); reload(); return; }
    if (t.hasAttribute("data-complete")) { openCompleteModal(qboId, () => { opts.onChange?.(); reload(); }); return; }
    if (t.hasAttribute("data-reopen")) {
      if (!confirm("Reopen this job? It leaves the office's Closeout and comes back to your board.")) return;
      t.disabled = true;
      try { await api(`/pm/project/${encodeURIComponent(qboId)}/complete`, { method: "DELETE" }); opts.onChange?.(); reload(); }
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
      try { await api(`/pm/project/${encodeURIComponent(qboId)}/step`, { method: "POST", body: JSON.stringify({ key: t.dataset.step, state, note }) }); opts.onChange?.(); reload(); }
      catch (err) { t.disabled = false; alert(`Couldn't save: ${err?.message || err}`); }
    }
  }, { signal: ac.signal });

  // The office's changes (dates, crews, PM, schedules, setup), loaded after the page.
  const ch = container.querySelector("[data-changes]");
  if (!ch) return;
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
export function jobCardHtml(a, cl) {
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
export async function openCompleteModal(qboId, onDone) {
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

// Steps with an upload box: [Documents folder, what goes in it]
export const UPLOADS = {
  before_photos: [["6_project_management/2_construction/1_before_pictures", "Before photos"], ["6_project_management/2_construction/3_bols", "BOLs"]],
  completion_media: [["6_project_management/2_construction/6_project_completion", "Completion form and photos"]],
};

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
  try { w = await api(`/pm/project/${encodeURIComponent(qboId)}/workdays`); w.forms = w.forms || {}; }
  catch (e) { container.innerHTML = `<div class="p-5 text-sm text-red-700">Couldn't load the work days: ${esc(e?.message || String(e))}</div>`; return; }
  const reload = () => mountPmSchedule(container, qboId, switchTab);
  // one click handler per container: each reload re-mounts, so drop the old one
  // (12/6: they stacked up, so one click opened two or three pop-ups)
  container._wdAc?.abort();
  const ac = container._wdAc = new AbortController();
  // the day's crews, Daily Updates and planned forms (GET /api/forms/day)
  const dayInfo = (day) => api(`/forms/day?project_qbo_id=${encodeURIComponent(qboId)}&day=${day}`).catch(() => null);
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
      // 12/7 (owner): a badge for a note (its text on hover / focus) and one for
      // the day's crew forms: all in, still due today, or missing.
      const fm = (w.forms[String(l.row)] || {})[d];
      const note = c && c.note ? String(c.note) : "";
      const fstate = !fm ? "" : !fm.missing.length ? "in" : d === today ? "due" : "miss";
      const ftext = !fm ? "" : fstate === "in" ? `Forms in: ${fm.filed.join(", ")}`
        : `${fstate === "due" ? "Forms due today" : "Forms missing"}: ${fm.missing.join(", ")}${fm.filed.length ? ` (in: ${fm.filed.join(", ")})` : ""}`;
      const head = `${dd.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}: ${label}${c && c.reason ? ` (${(reasons.find((r) => r.key === c.reason) || {}).label || c.reason})` : ""}${c && c.added ? " · added by the PM" : ""}${c && c.removed ? " · taken off the plan" : ""}${c && c.outside ? " · outside the scheduled dates" : ""}${c && c.source === "daily_update" ? " · from the crew's Daily Update" : ""}`;
      const tip = [head, ftext, note && `Note: ${note}`].filter(Boolean).join(". ");
      html += `<button type="button" class="wd-cell ${cls}${d === today ? " today" : ""}${c && c.outside ? " outside" : ""}" data-cell="${l.row}|${d}"${note || ftext ? "" : ` title="${esc(tip)}"`} aria-label="${esc(tip)}">
        <span class="wd-n">${dd.getDate() === 1 || d === start ? dd.toLocaleDateString([], { month: "short", day: "numeric" }) : dd.getDate()}</span>${st === "not_worked" ? '<span class="wd-x">×</span>' : st === "unconfirmed" ? '<span class="wd-x">?</span>' : ""}${note ? '<span class="wd-note" aria-hidden="true">✎</span>' : ""}${fstate ? `<span class="wd-form ${fstate}" aria-hidden="true">${fstate === "in" ? "✓" : fstate === "due" ? "•" : "!"}</span>` : ""}${note || ftext ? `<span class="wd-pop" aria-hidden="true"><em>${esc(head)}</em>${ftext ? `<b class="${fstate}">${esc(ftext)}</b>` : ""}${note ? `<span>Note: ${esc(note)}</span>` : ""}</span>` : ""}</button>`;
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
        <label class="flex items-center gap-2 mt-2 text-xs font-semibold text-ink-900"><button type="button" class="pm-switch ${w.work_weekends ? "on" : ""}" data-weekends aria-pressed="${w.work_weekends}"></button> Crews work weekends on this job <span class="font-normal text-black/50">(on unless you turn it off; Setup can also mark weekends off per date range)</span></label>
      </div>
      <div class="pmb-metric"><div class="pmb-mlabel" style="display:block">Used / quoted</div>
        <div class="text-lg font-extrabold tabular-nums text-ink-900">${t.used} / ${w.quoted ? `${w.quoted_estimated ? "≈" : ""}${w.quoted}` : "—"}</div>
        <div class="text-[11px] text-black/50">${t.planned} planned · ${t.planned_left} ahead${t.unconfirmed ? ` · <span class="text-amber-700">${t.unconfirmed} to confirm</span>` : ""}</div></div>
      <div class="pmb-metric"><div class="pmb-mlabel" style="display:block">Check</div>
        <div class="text-[12px] text-ink-900">${w.sheet ? `Job Schedule: ${w.sheet.used} used of ${w.sheet.planned}` : "Not on the Job Schedule"}</div>
        <div class="text-[11px] text-black/45">Reference only, not used for the numbers</div></div>
    </div>
    <div class="pml-banner ${w.setup_done_at ? "good" : "info"}">${w.setup_done_at
      ? `<b>Work days and crew forms set</b> ${md(w.setup_done_at)}${w.setup_done_by ? ` by ${esc(w.setup_done_by)}` : ""}. Changes you make here are still saved.`
      : `<b>When the work days and the crew forms are both set,</b> confirm it here (it ticks both steps). <button type="button" class="pd-btn" data-goto="forms">Check the forms</button>`}
      ${w.setup_done_at ? "" : `<button type="button" class="btn-primary text-xs px-3 py-1.5 rounded-lg" data-setupdone>Work days and forms are set</button>`}</div>
    ${confirmHtml}
    <div class="wd-legend">${["worked", "not_worked", "unconfirmed", "planned", "assumed", "off"].map((k) => `<span><i class="wd-cell ${DAY_STATE[k][1]}"></i>${k === "assumed" ? "Before tracking" : DAY_STATE[k][0]}</span>`).join("")}
      <span><i class="wd-form in">✓</i>Forms in</span><span><i class="wd-form miss">!</i>Form missing</span><span><i class="wd-note">✎</i>Note (hover to read)</span><span>Click a day to change it</span></div>
    ${w.lines.length ? w.lines.map(grid).join("") : `<div class="text-sm text-black/50 py-4">No crews on dated schedule lines yet. The office assigns crews and dates in Project Setup.</div>`}
  </div>`;

  const openDay = async (row, day, preset) => {
    const l = w.lines.find((x) => String(x.row) === String(row));
    const c = (w.cells[String(row)] || {})[day];
    const act = await daySheet({ l, day, c, today, reasons, preset, info: dayInfo(day), qboId });
    if (act) await save([{ row: +row, day, ...act }]);
  };

  container.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b || !container.contains(b)) return;
    try {
      if (b.dataset.goto) { switchTab(b.dataset.goto); return; }
      if (b.hasAttribute("data-weekends")) { await save([], { weekends: !w.work_weekends }); return; }
      if (b.hasAttribute("data-setupdone")) {
        if (!confirm("This ticks two steps: \"Crew work days set\" and \"Crew forms set\". Are both done?")) return;
        b.disabled = true; await api(`/pm/project/${encodeURIComponent(qboId)}/workdays/confirm`, { method: "POST" }); reload(); return; }
      if (b.hasAttribute("data-allworked")) {
        const ch = toConfirm.filter((x) => x.day !== today).map((x) => ({ row: x.l.row, day: x.day, worked: 1 }));
        if (confirm(`Mark ${ch.length} past days as worked?`)) await save(ch);
        return;
      }
      if (b.dataset.w) {
        if (b.dataset.w === "1") { b.disabled = true; await save([{ row: +b.dataset.row, day: b.dataset.day, worked: 1 }]); }
        else await openDay(b.dataset.row, b.dataset.day, "not_worked");
        return;
      }
      if (b.dataset.cell) {
        const [row, day] = b.dataset.cell.split("|");
        await openDay(row, day);
      }
    } catch (err) { alert(err?.message || String(err)); }
  }, { signal: ac.signal });
}

// One day, one pop-up (12/6): pick what happened, add a note (and a reason when
// the crew didn't work), Save. Below it, the crew forms filed for that day.
function daySheet({ l, day, c, today, reasons, preset, info, qboId }) {
  const past = day <= today;
  const st = c ? c.state : "off";
  const fromDaily = c && c.source === "daily_update";
  const label = new Date(`${day}T00:00:00`).toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
  const planned = !!(c && c.planned);
  const cur = past ? (st === "worked" || st === "extra" || st === "assumed" ? "worked" : st === "not_worked" ? "not_worked" : planned ? "unconfirmed" : null)
    : (planned ? "planned" : "off");
  let pick = preset || cur;
  const choices = past
    ? [["worked", planned ? "Worked" : "Worked (add the day)", "wd-worked"], ["unconfirmed", "Not confirmed", "wd-unconf"], ...(planned ? [["not_worked", "Didn't work", "wd-not"]] : [])]
    : [["planned", "Work day", "wd-planned"], ["off", "Off", "wd-off"]];
  const reasonLabel = (k) => (reasons.find((r) => r.key === k) || {}).label || k;
  return new Promise((resolve) => {
    const ov = document.createElement("div");
    ov.className = "fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3";
    ov.setAttribute("aria-modal", "true");
    ov.innerHTML = `<div class="pm-modal-card" style="max-width:480px" role="dialog" aria-label="${esc(label)}"><div class="pm-modal-body">
      <div class="flex items-start gap-2"><div class="min-w-0 flex-1">
        <div class="text-base font-extrabold text-ink-900">${esc(label)}</div>
        <div class="text-xs text-black/55">${esc(l ? `${l.company}${l.lead ? ` · ${l.lead}` : ""}${l.slot ? ` · ${l.slot}` : ""}` : "")} · now: ${esc((DAY_STATE[st] || ["Off"])[0])}${c && c.reason ? ` (${esc(reasonLabel(c.reason))})` : ""}${c && c.by ? ` · ${esc(c.by)}` : ""}</div></div>
        <button type="button" class="pd-btn" data-x>Close</button></div>
      <div class="text-[11px] font-bold uppercase tracking-wide text-black/45 mt-3 mb-1.5">${past ? "Was the crew on site?" : "Planned?"}</div>
      <div class="wd-pick" role="radiogroup">${choices.map(([k, t, cls]) => `<button type="button" role="radio" data-pick="${k}" aria-checked="${pick === k}"><i class="wd-cell ${cls}"></i>${t}</button>`).join("")}</div>
      ${fromDaily ? `<div class="text-[11px] text-black/50 mt-1.5">Set from the crew's Daily Update.</div>` : ""}
      <div data-why class="mt-2"${pick === "not_worked" ? "" : " hidden"}><select class="input text-sm w-full" data-reason><option value="">Why didn't the crew work?</option>${reasons.map((r) => `<option value="${r.key}"${c && c.reason === r.key ? " selected" : ""}>${esc(r.label)}</option>`).join("")}</select></div>
      <textarea class="input text-sm w-full mt-2" rows="2" data-note placeholder="Note (optional)">${esc((c && c.note) || "")}</textarea>
      ${c && (c.added || c.removed) ? `<button type="button" class="text-xs underline text-black/60 mt-1" data-back>Put this day back to the office's plan</button>` : ""}
      <div class="text-xs text-red-700 mt-1" data-msg></div>
      <div class="flex justify-end gap-2 mt-3"><button type="button" class="pd-btn" data-x>Cancel</button><button type="button" class="btn-primary text-sm px-4 py-1.5 rounded-lg" data-save>Save</button></div>
      <div class="border-t border-black/10 mt-4 pt-3">
        <div class="text-[11px] font-bold uppercase tracking-wide text-black/45 mb-1.5">Crew forms for this day</div>
        <div data-subs class="grid gap-2 text-xs text-black/45">Loading…</div></div>
    </div></div>`;
    document.body.appendChild(ov);
    const done = (v) => { ov.remove(); document.removeEventListener("keydown", onKey, true); resolve(v); };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); done(null); } };
    document.addEventListener("keydown", onKey, true);
    const why = ov.querySelector("[data-why]"), msg = ov.querySelector("[data-msg]");
    // Crew forms for the day (12/6): each crew's Daily Update, the forms planned
    // that day with an on/off switch (off = skipped that day), and anything else filed.
    const subsHost = ov.querySelector("[data-subs]");
    const drawForms = (d) => {
      if (!subsHost) return;
      if (!d) { subsHost.textContent = "Couldn't load the forms for this day."; return; }
      const open = (id, t) => `<button type="button" class="wd-fopen" data-sub="${id}">${esc(t)}</button>`;
      const lineRow = (x) => `<div class="wd-frow${l && x.row === l.row ? " me" : ""}"><span class="min-w-0 flex-1 truncate"><b>Daily Update</b> · ${esc(x.company)}${x.lead ? ` · ${esc(x.lead)}` : ""}${x.slot ? ` ${esc(x.slot)}` : ""}</span>
        ${x.daily.length ? x.daily.map((id, i) => open(id, i ? "Open (another)" : "Filed · open")).join("") : `<span class="wd-fmiss">${past ? "Not filed" : "Due that day"}</span>`}</div>`;
      const formRow = (f) => {
        const sw = d.can_edit && f.off !== "weekday"
          ? `<button type="button" class="pm-switch ${f.off ? "" : "on"}" data-fday="${f.code}" aria-pressed="${!f.off}" title="${f.off ? "Off this day: switch on to expect it" : "Expected this day: switch off to skip it"}"></button>` : "";
        const state = f.off === "weekday" ? `<span class="text-black/45">Off on ${new Date(`${day}T00:00:00`).toLocaleDateString([], { weekday: "long" })}s (Forms tab)</span>`
          : f.off ? `<span class="text-black/45">Skipped this day</span>`
          : f.per_line ? "" : f.filed.length ? f.filed.map((id) => open(id, "Filed · open")).join("") : `<span class="wd-fmiss">${past ? "Not filed" : "Due that day"}</span>`;
        return `<div class="wd-frow">${sw}<span class="min-w-0 flex-1 truncate"><b>${esc(f.title)}</b>${f.per_line ? " (one per crew)" : " (one per job)"}</span>${state}</div>${f.per_line && !f.off ? d.lines.map(lineRow).join("") : ""}`;
      };
      const forms = d.forms.map(formRow).join("");
      const other = d.other.map((x) => `<div class="wd-frow"><span class="min-w-0 flex-1 truncate">${esc(x.code.replace(/_/g, " "))}</span>${open(x.id, "Filed · open")}</div>`).join("");
      subsHost.innerHTML = (forms || `<div>No daily forms set for this job (Forms tab).</div>`) + other
        + (d.can_edit ? `<div class="text-[11px] text-black/45">Switch a form off to skip it this day. Weekdays it's never expected are set on the Forms tab.</div>` : "");
    };
    info.then(drawForms);
    subsHost?.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-sub]");
      if (b) { const { openSubmissionModal } = await import("./pm.js"); openSubmissionModal(b.dataset.sub, () => {}); return; }
      const sw = e.target.closest("[data-fday]");
      if (!sw) return;
      sw.disabled = true;
      try {
        const cfg = await api(`/forms/project-settings/${encodeURIComponent(qboId)}`);
        const cur = new Set(((cfg.forms || {})[sw.dataset.fday] || {}).skipped_dates || []);
        if (cur.has(day)) cur.delete(day); else cur.add(day);
        await api(`/forms/project-settings/${encodeURIComponent(qboId)}`, { method: "PUT", body: JSON.stringify({ forms: { [sw.dataset.fday]: { skipped_dates: [...cur].sort() } } }) });
        drawForms(await api(`/forms/day?project_qbo_id=${encodeURIComponent(qboId)}&day=${day}`));
      } catch (err) { sw.disabled = false; msg.textContent = err?.message || String(err); }
    });
    ov.addEventListener("click", (e) => {
      if (e.target === ov || e.target.closest("[data-x]")) return done(null);
      const p = e.target.closest("[data-pick]");
      if (p) {
        pick = p.dataset.pick;
        ov.querySelectorAll("[data-pick]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.pick === pick)));
        why.hidden = pick !== "not_worked";
        msg.textContent = "";
        return;
      }
      if (e.target.closest("[data-back]")) return done({ planned: -1 });
      if (!e.target.closest("[data-save]")) return;
      const note = ov.querySelector("[data-note]").value.trim();
      const reason = ov.querySelector("[data-reason]").value;
      if (pick === "not_worked" && !reason) { msg.textContent = "Pick why the crew didn't work."; ov.querySelector("[data-reason]").focus(); return; }
      if (!pick) return done(null);
      const v = { note };
      if (pick === "worked") Object.assign(v, { worked: 1 }, c && c.planned ? {} : { planned: 1 });
      else if (pick === "unconfirmed") v.worked = -1;
      else if (pick === "not_worked") Object.assign(v, { worked: 0, reason });
      else if (pick === "planned") { if (!(c && c.planned)) v.planned = 1; }
      else if (pick === "off") { if (c && c.planned) v.planned = 0; }
      done(v);
    });
  });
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

  let people = m.people || [];
  const peopleHtml = () => people.length ? `<div class="pmc-people">${people.map((p, i) => `<span class="pmc-person${p.main ? " main" : ""}" title="${esc(p.email)}">
          <span class="truncate">${p.main ? `<span class="pmc-main" title="Main contact on this job">★</span> ` : ""}<b>${esc(p.name || p.email)}</b> <span class="text-black/45">${esc(p.role || "")}</span></span>
          <button type="button" data-add="to" data-i="${i}">To</button><button type="button" data-add="cc" data-i="${i}">CC</button></span>`).join("")}</div>`
    : `<div class="text-[11px] text-black/45">No contacts with an email on this job yet. Add one below.</div>`;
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
      <div data-people>${peopleHtml()}</div>
      <details class="pmc-newc" data-newc><summary>+ Add a contact without leaving this email</summary>
        <div class="pmc-newc-grid">
          <input class="input text-sm" data-nc="name" placeholder="Name">
          <input class="input text-sm" data-nc="email" placeholder="Email">
          <input class="input text-sm" data-nc="phone" placeholder="Phone">
          <input class="input text-sm" data-nc="title" placeholder="Role (e.g. Site super)">
          <select class="input text-sm" data-nc="where"><option value="site">On this job</option><option value="customer">On the customer (all their jobs)</option></select>
          <label class="text-xs flex items-center gap-1.5"><input type="checkbox" data-nc="main" checked> Main contact for this job</label>
        </div>
        <div class="flex items-center gap-2 mt-2"><button type="button" class="pd-btn" data-ncsave>Save and add to To</button><span class="text-xs" data-ncmsg></span></div>
      </details>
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
    else if (b.hasAttribute("data-ncsave")) {
      const g = (k) => bodyEl.querySelector(`[data-nc="${k}"]`);
      const nm = bodyEl.querySelector("[data-ncmsg]");
      const v = { name: g("name").value.trim(), email: g("email").value.trim(), phone: g("phone").value.trim(),
        title: g("title").value.trim(), where: g("where").value, main: g("main").checked };
      if (!v.email) { nm.className = "text-xs text-red-700"; nm.textContent = "Add an email so the message can go to them."; return; }
      b.disabled = true;
      try {
        await api(`/pm/project/${encodeURIComponent(qboId)}/contacts`, { method: "POST", body: JSON.stringify(v) });
        const me = v.email.toLowerCase();
        if (!people.some((p) => (p.email || "").toLowerCase() === me)) people = [{ name: v.name, email: v.email, role: v.title || (v.where === "customer" ? "Customer contact" : "Site contact"), main: v.main }, ...people];
        bodyEl.querySelector("[data-people]").innerHTML = peopleHtml();
        addTo("to", v.email);
        ["name", "email", "phone", "title"].forEach((k) => { g(k).value = ""; });
        nm.className = "text-xs text-emerald-700"; nm.textContent = "Saved to the job's contacts and added to To.";
      } catch (err) { nm.className = "text-xs text-red-700"; nm.textContent = `Couldn't save: ${err?.message || err}`; }
      b.disabled = false;
    }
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
