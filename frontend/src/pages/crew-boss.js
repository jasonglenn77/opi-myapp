// Crew BOSS views in the crew portal (12/16, owner): #/field?v=pay and #/field?v=leads.
// Pure HTML builders; crew-forms.js owns the data, routing and the session.
// Data: GET /api/crew-portal/boss/pay and /boss/leads (backend/app/crewportal/boss.py),
// boss only, and only while "Crews can see pay & lead checklists" is on (Crews page),
// or in a staff preview ("View as crew boss / crew lead", read-only, this tab only).
// Pay is the Crews page's own data for this company: its pay lines and the
// QuickBooks bills paid to it. Never estimates, contract values, margins, OPI's
// other costs, customer invoices or another crew's pay.
import { escapeHtml as esc } from "../utils/html.js";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pd = (s) => { if (!s) return null; const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return y ? new Date(y, m - 1, d) : null; };
const fd = (s) => { const d = pd(s); return d ? `${MON[d.getMonth()]} ${d.getDate()}` : "—"; };
const fdw = (s) => { const d = pd(s); return d ? `${DOW[d.getDay()]} ${MON[d.getMonth()]} ${d.getDate()}` : "—"; };
const fdy = (s) => { const d = pd(s); return d ? `${MON[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}` : "—"; };
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const usd = (v) => (Number(v) < 0 ? "-$" : "$") + Math.round(Math.abs(Number(v) || 0)).toLocaleString("en-US");
const sn = (n) => String(n || "").split(" - ").slice(0, 2).join(" ");
const place = (n) => String(n || "").split(" - ").slice(2).join(" - ");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const chip = (t, k) => `<span class="crx-chip crx-${k}">${esc(t)}</span>`;

/** The staff preview bar (every #/field screen of a preview tab). */
export function previewBarHtml(s) {
  const role = s.role === "boss" ? "boss" : s.role === "lead" ? "lead" : "crew";
  const tail = s.enabled ? "Crews can see pay & lead checklists." : "Crews can't see pay & lead checklists yet.";
  return `<div class="cb-pv" role="region" aria-label="Staff preview">
    <span class="cb-pvt"><b>Preview as ${esc(s.crew?.name || s.label || "this crew")} (${role})</b> — read-only. ${esc(tail)}</span>
    <button type="button" id="cbEndPv">Exit preview</button></div>`;
}

/** Jobs | Pay | Crew leads (a boss, while the views are on). */
export function bossNav(D, cur) {
  if (!D || !D.views) return "";
  const t = (k, href, label) => `<a class="tab" role="tab" href="${href}" aria-selected="${cur === k}">${label}</a>`;
  return `<nav class="tabs cb-nav" role="tablist" aria-label="Crew portal">${t("jobs", "#/field", "Jobs")}${t("pay", "#/field?v=pay", "Pay")}${t("leads", "#/field?v=leads", "Crew leads")}</nav>`;
}

function top(D, title, sub) {
  return `<div class="crx-top">
      <div class="crx-hello"><h1>${esc(D.crew?.name || "Your crew")}</h1><p>${esc(title)}${sub ? ` · ${esc(sub)}` : ""}</p></div>
      <div class="crx-tools"><button type="button" class="crx-dk" id="crxRefresh">Refresh</button><button type="button" class="crx-dk" id="ffSwitch">Switch code</button></div>
    </div>${bossNav(D, title === "Pay" ? "pay" : "leads")}`;
}

function tile(label, value, cap, hue, bad) {
  return `<div class="card crx-kpi cb-kpi" style="--hue:${hue}"><span class="k">${esc(label)}</span><span class="v${bad ? " bad" : ""}">${value}</span><span class="c">${cap}</span></div>`;
}

// ── Pay ──────────────────────────────────────────────────────────────────────
export function payHtml(D, P) {
  const T = P.totals || {};
  const kp = [
    tile("Left to pay", usd(T.left), `${plural(T.payments_left || 0, "payment")} on ${plural(T.jobs || 0, "open job")}`, "#4f7f61"),
    tile("Next payment", T.next_date ? usd(T.next_amount) : "—", T.next_date ? `pay Friday ${esc(fdw(T.next_date))}` : "nothing scheduled yet", "#2563eb"),
    tile("Past due", T.past_due ? usd(T.past_due_amount) : "$0", T.past_due ? `${plural(T.past_due, "payment")}: ask the OPI office` : "nothing past due", "#e11d48", T.past_due > 0),
    tile("Paid", usd(T.paid), "QuickBooks payments to your company on these jobs", "#0891b2"),
    tile("Scheduled", usd(T.scheduled), "your pay schedules on these jobs", "#7c3aed"),
  ].join("");
  const U = P.upcoming || [];
  const jobs = P.jobs || [];
  return `${top(D, "Pay", `as of ${fdw(P.asof)}`)}
    <div class="crx-kpis">${kp}</div>
    <div class="crx-r2">
      <section class="card crx-c"><div class="crx-hd"><h2>Pay by job</h2><span class="crx-sub">open jobs: your pay schedule and what OPI has paid. Tap a job for its payments.</span></div>
        ${jobs.length ? `<div class="cb-jl">${jobs.map((j) => payJob(j, true)).join("")}</div>` : `<p class="crx-sub crx-empty">No open jobs with a pay schedule for your company.</p>`}
      </section>
      <section class="card crx-c"><div class="crx-hd"><h2>Upcoming pay Fridays</h2><span class="crx-sub">what's still to pay, by pay Friday</span></div>
        ${T.past_due ? `<div class="cb-due">${chip("Past due", "bad")} <b>${usd(T.past_due_amount)}</b> <span class="crx-sub">${plural(T.past_due, "payment")} from earlier pay Fridays</span></div>` : ""}
        ${U.length ? `<div class="crx-paylist">${U.map((u, i) => `<div><span>${esc(fdw(u.date))}${i === 0 ? ` ${chip("next", "good")}` : ""}</span><span class="crx-sub">${esc(u.jobs.map(sn).join(", "))}</span><b class="amt">${usd(u.amount)}</b></div>`).join("")}</div>`
          : `<p class="crx-sub crx-empty">No upcoming payments on the schedule.</p>`}
        <p class="crx-sub" style="margin-top:10px">Crews are paid every other Friday. Questions about a payment: ask the OPI office.</p>
      </section>
    </div>
    ${(P.recent || []).length ? `<section class="card crx-c"><div class="crx-hd"><h2>Finished jobs</h2><span class="crx-sub">finished in the last 90 days</span></div>
      <details class="crx-more"><summary>${plural(P.recent.length, "finished job")}</summary><div class="cb-jl">${P.recent.map((j) => payJob(j, false)).join("")}</div></details></section>` : ""}`;
}

function payJob(j, open) {
  const sub = [j.state, place(j.name)].filter(Boolean).join(" · ");
  const flags = [
    j.past_due ? chip(`${j.past_due} past due`, "bad") : "",
    j.closed ? chip("closed out", "q") : "",
    !j.lines.length ? chip("no pay schedule yet", "warn") : "",
  ].join("");
  const pct = j.scheduled ? Math.max(0, Math.min(100, (j.paid / j.scheduled) * 100)) : 0;
  return `<details class="cb-job">
    <summary>
      <span class="cb-jn"><b>${esc(sn(j.name))}</b><small>${esc(sub)}</small>${flags ? `<span class="cb-fl">${flags}</span>` : ""}</span>
      <span class="cb-m"><small>Scheduled</small><b>${usd(j.scheduled)}</b></span>
      <span class="cb-m"><small>Paid</small><b>${usd(j.paid)}</b></span>
      <span class="cb-m"><small>Left to pay</small><b>${j.closed ? "—" : usd(j.left)}</b></span>
      <span class="cb-m cb-nx"><small>Next payment</small><b>${open && j.next_date ? `${esc(fd(j.next_date))} · ${usd(j.next_amount)}` : "—"}</b></span>
      ${j.scheduled ? `<span class="cb-bar" aria-hidden="true"><i style="width:${pct}%"></i></span>` : ""}
    </summary>
    <div class="cb-jd">
      ${j.lines.length ? `<div class="cb-h">Pay schedule</div><div class="cb-lines">${j.lines.map((l) => `<div class="cb-ln">
          <span>${esc(l.pay_friday ? fdw(l.pay_friday) : l.date ? fdw(l.date) : "Date to be set")}<small>payment ${l.seq || ""}${l.rate ? ` · daily rate ${usd(l.rate)}/day × ${(Math.round(Number(l.days || 0) * 100) / 100).toLocaleString("en-US")} est. days, paid for days worked` : ""}${l.housing ? ` · includes ${usd(l.housing)} housing` : ""}</small></span>
          <b class="amt">${usd(l.amount)}</b>${chip(l.state, l.tone)}${l.left && l.paid ? `<small class="cb-left">${usd(l.left)} left</small>` : ""}</div>`).join("")}</div>`
        : `<p class="crx-sub">No pay schedule for your company on this job yet. Ask the OPI office.</p>`}
      <div class="cb-h">Payments received <span class="crx-sub">(QuickBooks)</span></div>
      ${j.payments.length ? `<div class="cb-lines">${j.payments.map((p) => `<div class="cb-ln"><span>${esc(fdy(p.date))}<small>${esc(p.kind)}</small></span><b class="amt">${usd(p.amount)}</b></div>`).join("")}</div>`
        : `<p class="crx-sub">No payments on this job yet.</p>`}
      <a class="crx-btn2 cb-open" href="#/field?p=${encodeURIComponent(j.id)}">Open the job</a>
    </div>
  </details>`;
}

// ── Crew leads ───────────────────────────────────────────────────────────────
export function leadsHtml(D, L) {
  const W = L.window || {};
  const all = [...(L.leads || []), ...(L.no_lead ? [L.no_lead] : [])];
  const wd = all.reduce((t, x) => t + x.work_days, 0), ok = all.reduce((t, x) => t + x.complete_days, 0), miss = all.reduce((t, x) => t + x.missing_days, 0);
  const onJobs = (L.leads || []).filter((x) => x.jobs.length).length;
  const media = all.reduce((t, x) => t + x.photos + x.videos, 0);
  const kp = [
    tile("Crew leads on jobs", String(onJobs), `of ${plural((L.leads || []).length, "lead")} in your company`, "#0d9488"),
    tile("Work days", String(wd), `last ${W.days || 14} days, before today`, "#2563eb"),
    tile("Forms complete", wd ? `${Math.round((ok / wd) * 100)}%` : "—", wd ? `${ok} of ${plural(wd, "day")} with every daily form in` : "no work days yet", "#4f7f61"),
    tile("Days missing forms", String(miss), miss ? "see each lead below" : "all caught up", "#e11d48", miss > 0),
    tile("Photos & videos", String(media), "on your leads' forms, last 2 weeks", "#7c3aed"),
  ].join("");
  const days = [];
  for (let d = pd(W.start); d && d <= pd(W.end); d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) days.push(iso(d));
  return `${top(D, "Crew leads", `${fd(W.start)} – ${fd(W.end)}`)}
    <div class="crx-kpis">${kp}</div>
    <p class="cb-note">Daily forms by day, the same check your PM sees: <span class="cb-k ok"></span> all in <span class="cb-k miss"></span> missing <span class="cb-k td"></span> today <span class="cb-k"></span> no forms due.</p>
    ${all.length ? all.map((x) => leadCard(x, days, L.today)).join("") : `<section class="card crx-c"><p class="crx-sub crx-empty">No crew leads in your company yet.</p></section>`}`;
}

function leadCard(x, days, today) {
  const nolead = !("id" in x);
  const sub = x.jobs.length
    ? `${plural(x.n_jobs, "job")} · ${x.work_days ? `${x.complete_days} of ${plural(x.work_days, "day")} complete` : "no work days yet"}${x.last_daily ? ` · last Daily Update ${fd(x.last_daily)}` : " · no Daily Update yet"}`
    : "no jobs in the last 2 weeks";
  return `<section class="card crx-c cb-lead">
    <div class="crx-hd"><h2>${esc(x.name || "Crew lead")}</h2><span class="crx-sub">${esc(sub)}</span>
      <span class="crx-r">${x.missing_days ? chip(`${plural(x.missing_days, "day")} missing forms`, "bad") : x.work_days ? chip("all forms in", "good") : ""}${x.phone ? ` <a class="cb-tel" href="tel:${esc(x.phone)}">${esc(x.phone)}</a>` : ""}</span></div>
    ${x.jobs.length ? `<div class="cb-lj">${x.jobs.map((j) => leadJob(j, days, today, nolead)).join("")}</div>` : ""}
  </section>`;
}

function leadJob(j, days, today, nolead) {
  const by = Object.fromEntries(j.days.map((d) => [d.day, d]));
  const cells = days.map((d) => {
    const v = by[d];
    const k = !v || !v.due.length ? "" : d === today ? (v.missing.length ? "td" : "ok") : v.missing.length ? "miss" : "ok";
    const tip = !v || !v.due.length ? `${fdw(d)}: no forms due` : `${fdw(d)}: ${v.missing.length ? `missing ${v.missing.join(", ")}` : "all in"}${v.filed.length ? ` · filed ${v.filed.join(", ")}` : ""}`;
    return `<i class="cb-d ${k}" title="${esc(tip)}"><span>${pd(d).getDate()}</span></i>`;
  }).join("");
  const missing = j.days.filter((d) => d.day < today && d.missing.length);
  const t = j.today;
  return `<div class="cb-lr">
    <div class="cb-ljn"><a href="#/field?p=${encodeURIComponent(j.id)}"><b>${esc(sn(j.name))}</b></a>
      <small>${esc(place(j.name))}${nolead && j.slot ? ` · Crew ${esc(j.slot)}` : ""}</small></div>
    <div class="cb-strip" role="img" aria-label="${esc(`${j.complete_days} of ${j.work_days} work days with every daily form in`)}">${cells}</div>
    <div class="cb-ls">
      <span><small>Days complete</small><b>${j.work_days ? `${j.complete_days} / ${j.work_days}` : "—"}</b></span>
      <span><small>Today</small><b>${t && t.due.length ? (t.missing.length ? "due" : "in") : "—"}</b></span>
      <span><small>Last Daily Update</small><b>${j.last_daily ? esc(fd(j.last_daily)) : "none"}</b></span>
      <span><small>Photos · videos</small><b>${j.photos} · ${j.videos}</b></span>
    </div>
    ${missing.length ? `<details class="cb-miss"><summary>${plural(missing.length, "day")} missing forms</summary><ul>${missing.map((d) => `<li><b>${esc(fdw(d.day))}</b> ${esc(d.missing.join(", "))}</li>`).join("")}</ul></details>` : ""}
  </div>`;
}
