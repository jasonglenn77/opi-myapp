// Crew portal views (#/field, 12/6 redesign): the crew's dashboard and one job,
// in the Projects Dashboard look (dark page, white cards, coloured KPI tiles,
// a timeline, column charts). Pure HTML builders: crew-forms.js owns the data,
// the routing (#/field = dashboard, #/field?p=<id> = job) and every form flow.
// Data: GET /api/crew-portal/dashboard and /api/crew-portal/job/<id>
// (backend/app/crewportal/home.py, crew-scoped server-side). Pay and offers
// only arrive for a BOSS code. Never anything about another crew company,
// OPI's contract value, invoices, costs or margins.
import { escapeHtml as esc } from "../utils/html.js";
import { FORM_SHORT } from "../utils/form-render.js";
import { chatHtml } from "../utils/portal-chat.js";
import { homeIconStrip } from "../utils/home-icon.js";

const DAY = 864e5;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const pd = (s) => { if (!s) return null; const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return y ? new Date(y, m - 1, d) : null; };
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addD = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const days = (a, b) => Math.round((b - a) / DAY);
export const fd = (s) => { const d = typeof s === "string" ? pd(s) : s; return d ? `${MON[d.getMonth()]} ${d.getDate()}` : "—"; };
const fdw = (s) => { const d = typeof s === "string" ? pd(s) : s; return d ? `${DOW[d.getDay()]} ${MON[d.getMonth()]} ${d.getDate()}` : "—"; };
const usd = (v) => "$" + Math.round(Number(v) || 0).toLocaleString("en-US");
const usdK = (v) => { v = Number(v) || 0; return v >= 1e4 ? "$" + (v / 1e3).toFixed(v >= 1e5 ? 0 : 1) + "K" : usd(v); };
const pct = (a, b) => (b ? Math.max(0, Math.min(100, (a / b) * 100)) : 0);
export const sn = (n) => String(n || "").split(" - ").slice(0, 2).join(" ");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const chip = (t, k) => `<span class="crx-chip crx-${k}">${esc(t)}</span>`;

// job groups, Projects Dashboard colours
const G = {
  onsite: ["On site", "#0d9488", "#14b8a6"],
  soon: ["Starting in 2 weeks", "#2563eb", "#60a5fa"],
  later: ["Later", "#7c3aed", "#a78bfa"],
};
export function group(j, today) {
  if (j.on_site) return "onsite";
  const s = pd(j.next_start || j.start);
  return s && days(today, s) <= 14 ? "soon" : "later";
}

// ── forms: one row per form; the Daily Update one row per crew line ─────────
const STATE_TXT = {
  done: ["Done", "good"], due: ["Due today", "warn"], late: ["Late", "bad"], off: ["Off today", "q"],
  later: ["Later in the job", "q"], as_needed: ["As needed", "info"], not_required: ["Not required", "q"],
  closed: ["Job finished", "q"],
};
function dueText(f) {
  if (f.state === "closed") return f.count ? `${f.count} filed` : "None filed";
  if (f.state === "late") return f.overdue_days ? `Late: ${plural(f.overdue_days, "day")} missed` : "Late";
  if (f.state === "due" && f.code === "daily_update") {
    const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(new Date()));
    return h >= 19 ? "Late: was due by 7 PM" : "Due today by 7 PM";
  }
  if (f.state === "due" && f.cadence === "one_time") return "Due now";
  if (f.state === "done" && f.cadence === "one_time") return "Done";
  if (f.state === "done") return "Done today";
  if (f.state === "as_needed") return `${f.count || 0} sent so far`;
  return STATE_TXT[f.state]?.[0] || f.state;
}
const toneOf = (f) => (f.state === "due" && /Late/.test(dueText(f)) ? "bad" : STATE_TXT[f.state]?.[1] || "q");
const fillKey = (jobId, f) => `${jobId}|${f.code}|${f.row ?? ""}`;

function formRow(jobId, f, { draft, readOnly } = {}) {
  const t = dueText(f), tone = toneOf(f);
  const name = FORM_SHORT[f.code] || f.title;
  const act = readOnly
    ? `<button type="button" class="crx-btn2" data-fill="${esc(fillKey(jobId, f))}">View</button>`
    : f.state === "due" || f.state === "late"
      ? `<button type="button" class="crx-btn" data-fill="${esc(fillKey(jobId, f))}">Fill</button>`
      : f.state === "as_needed" || f.state === "later" || f.state === "not_required"
        ? `<button type="button" class="crx-btn2" data-fill="${esc(fillKey(jobId, f))}">Fill</button>`
        : `<button type="button" class="crx-btn2" data-fill="${esc(fillKey(jobId, f))}" aria-label="Fill ${esc(name)} again">Again</button>`;
  const ic = f.state === "done" ? "✓" : f.state === "late" || tone === "bad" ? "!" : f.state === "due" ? "•" : f.state === "as_needed" ? "+" : "–";
  return `<div class="crx-fr">
    <span class="crx-ic crx-${tone}" aria-hidden="true">${ic}</span>
    <span class="crx-fn"><b>${esc(name)}${f.per_line && f.line ? ` <em>· ${esc(f.line)}</em>` : ""}</b>
      <small>${chip(t, tone)}${draft ? ` <span class="crx-draft">draft saved</span>` : ""}</small></span>
    ${act}</div>`;
}

/** The job's forms list: due first, then done, as-needed, later, off, not required. */
export function formsList(jobId, forms, opts = {}) {
  if (!forms || !forms.length) return `<p class="crx-sub">No forms for this job right now.</p>`;
  const by = (s) => forms.filter((f) => s.includes(f.state));
  const sec = (title, list, extra = "") => (list.length ? `<div class="crx-fsec${extra}"><div class="crx-fh">${title}</div>${list.map((f) => formRow(jobId, f, { draft: opts.draft?.(f), readOnly: opts.readOnly })).join("")}</div>` : "");
  const nr = by(["not_required"]);
  return sec("To do", by(["due", "late"]))
    + sec("Forms filed on this job", by(["closed"]))
    + sec("Done", by(["done"]))
    + sec("Send when it happens", by(["as_needed"]))
    + sec("Off today", by(["off"]))
    + sec("Later in the job", by(["later"]))
    + (nr.length ? `<details class="crx-more"><summary>${plural(nr.length, "other form")} (not required on this job)</summary>${nr.map((f) => formRow(jobId, f, { readOnly: opts.readOnly })).join("")}</details>` : "");
}

// ── dashboard ───────────────────────────────────────────────────────────────
export function dashHtml(D, st) {
  const today = pd(D.today);
  const boss = D.role === "boss";
  const who = boss ? "Crew boss" : "Lead";
  return `
    <div class="crx-top">
      <div class="crx-hello"><h1>${esc(D.crew?.name || "Your crew")}</h1>
        <p>${esc(fdw(today))} · ${esc(who)}: ${esc(D.label || "")}</p></div>
      <div class="crx-tools"><button type="button" class="crx-dk" id="crxRefresh">Refresh</button><button type="button" class="crx-dk" id="ffSwitch">Switch code</button></div>
    </div>${st.nav || ""}
    ${homeIconStrip()}
    <div id="crxMsgs"></div>
    <div class="crx-kpis">${kpis(D, st)}</div>
    <div class="crx-r2${D.offers && D.offers.length ? "" : " one"}">
      <section class="card crx-c" id="crxToday"><div class="crx-hd"><h2>Today</h2><span class="crx-sub">${esc(fdw(today))}: jobs you're on site at</span></div>${todayPanel(D)}</section>
      ${D.offers && D.offers.length ? `<section class="card crx-c" id="crxOffers"><div class="crx-hd"><h2>Offers waiting for you</h2><span class="crx-sub">accept or decline</span></div>${offersHtml(D.offers)}</section>` : ""}
    </div>
    <section class="card crx-c"><div class="crx-hd"><h2>Your jobs</h2><span class="crx-sub" id="crxTlSub">${timelineSub(D, st)}</span>
      <span class="crx-r crx-leg">${Object.values(G).map(([l, c]) => `<span><i style="background:${c}"></i>${l}</span>`).join("")}</span></div>
      <div class="crx-tl" id="crxTl">${timeline(D, st)}</div></section>
    <div class="crx-r2${boss ? "" : " one"}">
      ${boss ? `<section class="card crx-c" id="crxPay"><div class="crx-hd"><h2>Upcoming pay</h2><span class="crx-sub">your company's next pay Fridays, from OPI's pay schedules</span></div>${payChart(D.pay)}</section>` : ""}
      ${pastHtml(D)}
    </div>`;
}

function formsDueCount(D) {
  let due = 0, late = 0;
  for (const j of D.jobs) for (const f of j.forms || []) { if (f.state === "due") due++; if (f.state === "late") late++; }
  return { due, late };
}

function kpis(D, st) {
  const today = pd(D.today);
  const J = D.jobs;
  const on = J.filter((j) => j.on_site), wd = on.filter((j) => j.work_day);
  const soon = J.filter((j) => !j.on_site && group(j, today) === "soon").sort((a, b) => (a.next_start || a.start || "").localeCompare(b.next_start || b.start || ""));
  const fc = formsDueCount(D);
  const T = [
    ["onsite", "On site today", plural(on.length, "job"), on.length ? (wd.length ? `${wd.length} with a work day today` : "not a work day today") : "no job on site today", G.onsite[1]],
    ["soon", "Starting soon", plural(soon.length, "job"), soon.length ? `next: ${esc(sn(soon[0].name))}, ${fd(soon[0].next_start || soon[0].start)}` : "nothing starts in the next 2 weeks", G.soon[1]],
    ["forms", "Forms due today", String(fc.due + fc.late), fc.late ? `${fc.late} late: fill these first` : fc.due ? "tap Fill under Today" : "all caught up", "#d97706", fc.late > 0],
  ];
  if (D.role === "boss" && D.pay) {
    const n = D.pay.upcoming[0];
    T.push(["pay", "Next pay", n ? usd(n.amount) : "—", n ? `${fdw(n.date)} · ${plural(n.jobs.length, "job")}` : "nothing scheduled yet", "#4f7f61"]);
    T.push(["pay", `Paid in ${D.pay.year}`, usd(D.pay.paid_ytd), "payments marked paid this year", "#0891b2"]);
  } else {
    const wk = J.reduce((s, j) => s + (j.planned_week || 0), 0), mo = J.reduce((s, j) => s + (j.worked_month || 0), 0);
    T.push(["onsite", "Work days this week", String(wk), "planned by your PM, all your jobs", "#4f7f61"]);
    T.push(["onsite", "Days worked this month", String(mo), "confirmed or sent a Daily Update", "#0891b2"]);
  }
  return T.map(([k, l, v, c, h, bad]) => `<button type="button" class="card crx-kpi" data-k="${k}" style="--hue:${h}" aria-pressed="${st.kf === k && (k === "onsite" || k === "soon")}">
    <span class="k">${l}</span><span class="v${bad ? " bad" : ""}">${v}</span><span class="c">${c}</span></button>`).join("");
}

function todayPanel(D) {
  const on = D.jobs.filter((j) => j.on_site);
  if (!on.length) return `<p class="crx-sub crx-empty">No job on site today. Your next jobs are on the timeline below.</p>`;
  return `<div class="crx-today">${on.map((j) => {
    const fs = (j.forms || []).filter((f) => ["due", "late"].includes(f.state) || (f.per_line && f.line) || (f.state === "done" && f.cadence !== "one_time" && f.code !== "daily_update"));
    const wd = j.work_day ? chip("Work day", "good") : chip("Not a work day", "q");
    return `<div class="crx-tj">
      <button type="button" class="crx-tjh" data-job="${esc(j.id)}"><span class="sw" style="background:${G.onsite[1]}"></span>
        <span class="nm"><b>${esc(sn(j.name))}</b><small>${esc(j.site || "")}${j.pm ? ` · PM ${esc(j.pm.name)}` : ""}</small></span>${wd}<span class="go" aria-hidden="true">›</span></button>
      ${j.forms_error ? `<p class="crx-sub">Couldn't load this job's forms.</p>` : fs.length ? fs.map((f) => formRow(j.id, f)).join("") : `<p class="crx-sub" style="padding:4px 2px">${j.work_day ? "Nothing due today." : "No forms due today."}</p>`}
    </div>`;
  }).join("")}</div>`;
}

// 12/7 (owner): the boss reads the offer email itself here (the office's
// wording and the payment table), then accepts or declines. The email is shown
// in a sandboxed frame: no scripts, no links out of the portal page.
function offerView(o) {
  let body = "";
  if (o.email_html) {
    const doc = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:12px;font:14px/1.45 Calibri,Arial,sans-serif;color:#111}table{max-width:100%}td{white-space:nowrap}</style></head><body>${o.email_html}</body></html>`;
    body = `<iframe class="crx-ofv-frame" sandbox="" title="Offer email" srcdoc="${esc(doc)}"></iframe>`;
  } else if (o.email_text) {
    body = `<pre class="crx-ofv-text">${esc(o.email_text)}</pre>`;
  } else if (o.schedule && (o.schedule.rows || []).length) {
    const S = o.schedule;
    body = `<div class="crx-ofv-sum"><p>Dates: ${esc(S.start === "TBD" ? "TBD" : fd(S.start))} to ${esc(S.end === "TBD" ? "TBD" : fd(S.end))}</p>
      <table class="crx-ofv-tbl"><thead><tr><th>#</th><th>Payment date</th><th>Amount</th><th>Send invoice</th></tr></thead><tbody>
      ${S.rows.map((r, i) => `<tr><td>${i + 1}</td><td>${esc(r.pay_date ? fd(r.pay_date) : "TBD")}</td><td>${r.basis ? esc(r.basis) : usd(r.amount)}</td><td>${esc(r.send_invoice ? fd(r.send_invoice) : "")}</td></tr>`).join("")}
      </tbody></table></div>`;
  } else {
    body = `<p class="crx-sub">The office didn't keep a copy of this offer's email. Ask them to send it again, or call the office.</p>`;
  }
  return `<details class="crx-ofv"><summary>View offer</summary>${body}</details>`;
}

function offersHtml(offers) {
  return `<div class="crx-offers">${offers.map((o) => `<div class="crx-of">
      <div class="crx-ofh"><b>${esc(o.job || "Job " + o.job_id)}</b><span class="amt">${o.daily ? `${usd(o.daily.rate)}/day` : usd(o.amount)}</span></div>
      ${o.revised ? `<div class="crx-ofrev">Revised offer: it replaces the offer you accepted before. Please look it over and accept it again.</div>` : ""}
      ${o.conditional && o.status !== "co_declined" ? `<div class="crx-ofrev">This work depends on the customer approving change order #${esc(o.conditional.doc || "")}. We'll confirm before you start.</div>` : ""}
      <div class="crx-sub">Sent ${esc(fd(o.sent_at))} · ${o.daily ? `daily rate, about ${esc(String(o.daily.days))} days: paid for the days worked` : "labor for this job"}</div>
      ${o.scope ? `<div class="crx-scope">${esc(o.scope)}</div>` : ""}
      ${o.status === "co_declined" ? "" : offerView(o)}
      ${o.status === "co_declined" ? `<div class="crx-ofw">Not going ahead: the customer didn't approve change order #${esc((o.conditional && o.conditional.doc) || "")}, so this offer was withdrawn. Nothing to do.</div>`
        : o.status === "crew_accepted" ? `<div class="crx-ofw">✓ You accepted. Waiting for the office to confirm${o.conditional ? " and the customer to approve the change order" : ""}.</div>`
        : `<div class="crx-ofa"><button type="button" class="crx-btn" data-offer="${o.id}" data-ans="accepted">Accept</button>
        <button type="button" class="crx-btn2" data-offer="${o.id}" data-ans="declined">Decline</button></div>`}
    </div>`).join("")}</div>`;
}

function timelineSub(D, st) {
  const f = st.kf === "onsite" ? " · showing jobs on site" : st.kf === "soon" ? " · showing jobs starting soon" : "";
  return `${plural(D.jobs.length, "open job")}, 2 weeks back to 4 months ahead. Tap a job to open it${f}.`;
}

function timeline(D, st) {
  const today = pd(D.today), t0 = addD(today, -14), t1 = addD(today, 112);
  const span = days(t0, t1), X = (d) => pct(days(t0, d), span);
  const J = D.jobs.filter((j) => !st.kf || (st.kf !== "onsite" && st.kf !== "soon") || group(j, today) === st.kf);
  let ax = "", gl = "";
  for (let d = new Date(t0); d <= t1; d = addD(d, 1)) {
    if (d.getDay() === 1) { gl += `<i class="gl" style="left:${X(d)}%"></i>`; ax += `<span class="w" style="left:${X(d)}%">${d.getDate()}</span>`; }
    if (d.getDate() === 1 || (+d === +t0 && d.getDate() <= 15)) ax += `<span class="m" style="left:calc(${X(d)}% + 3px)">${MON[d.getMonth()]}</span>`;
  }
  const tod = `<i class="crx-now" style="left:${X(today)}%"></i>`;
  let h = `<div class="crx-tlh"><div class="l">Job</div><div class="ax">${ax}<i class="crx-now" style="left:${X(today)}%;top:auto;height:8px"><span>Today</span></i></div></div>`;
  const dated = J.filter((j) => j.ranges.length), undated = J.filter((j) => !j.ranges.length);
  for (const g of ["onsite", "soon", "later"]) {
    const R = dated.filter((j) => group(j, today) === g).sort((a, b) => (a.start || "").localeCompare(b.start || ""));
    if (!R.length) continue;
    h += `<div class="crx-tg"><div><i class="sw" style="background:${G[g][1]}"></i>${G[g][0]} <span class="n">${R.length}</span></div><div class="trk">${tod}</div></div>`;
    for (const j of R) {
      const seen = new Map();
      for (const r of j.ranges) { const k = r.s + r.e; seen.set(k, { ...r, n: (seen.get(k)?.n || 0) + 1 }); }
      const bars = [...seen.values()].map((r) => {
        const a = pd(r.s), b = addD(pd(r.e), 1);
        if (b < t0 || a > t1) return "";
        const l = X(a < t0 ? t0 : a), w = Math.max(0.8, X(b > t1 ? t1 : b) - l);
        const lab = `${fd(r.s)} – ${fd(r.e)}${r.n > 1 ? ` · ${r.n} crews` : ""}`;
        return `<span class="bar${a < t0 ? " cl" : ""}${b > t1 ? " cr" : ""}" style="left:${l}%;width:${w}%;--hue:${G[g][1]};--hue2:${G[g][2]}" title="${esc(`${j.name}: ${lab}`)}">${w > 16 ? esc(lab) : ""}</span>`;
      }).join("");
      h += `<div class="crx-tr" role="button" tabindex="0" data-job="${esc(j.id)}"><div class="nm"><b title="${esc(j.name)}">${esc(sn(j.name))}</b><small>${esc(j.site || `${fd(j.start)} – ${fd(j.end)}`)}</small></div><div class="trk">${gl}${tod}${bars}</div></div>`;
    }
  }
  if (!dated.length) h += `<div class="crx-empty">${st.kf ? "No jobs for this tile. Tap it again to see all." : "No dated jobs yet."}</div>`;
  if (undated.length) h += `<div class="crx-nod"><span class="crx-sub">No dates yet:</span>${undated.map((j) => `<button type="button" data-job="${esc(j.id)}">${esc(sn(j.name))}</button>`).join("")}</div>`;
  return h;
}

function payChart(pay) {
  const U = (pay && pay.upcoming) || [];
  if (!U.length) return `<p class="crx-sub crx-empty">No upcoming payments on the schedule yet.</p>`;
  const mx = Math.max(1, ...U.map((u) => u.amount));
  return `<div class="crx-cols">${U.map((u, i) => `<div class="col${i === 0 ? " nx" : ""}" title="${esc(`${fdw(u.date)}: ${usd(u.amount)} · ${u.jobs.map(sn).join(", ")}`)}">
      <em>${usdK(u.amount)}</em><i style="height:${Math.max(3, pct(u.amount, mx))}%"></i></div>`).join("")}</div>
    <div class="crx-xl">${U.map((u) => `<span>${esc(fd(u.date))}</span>`).join("")}</div>
    <div class="crx-paylist">${U.map((u, i) => `<div><span>${esc(fdw(u.date))}${i === 0 ? " <b class=\"crx-chip crx-good\">next</b>" : ""}</span><span class="crx-sub">${esc(u.jobs.map(sn).join(", "))}</span><b class="amt">${usd(u.amount)}</b></div>`).join("")}</div>
    <p class="crx-sub" style="margin-top:8px">Paid so far in ${pay.year}: <b style="color:#111827">${usd(pay.paid_ytd)}</b>. Questions about a payment: ask the OPI office.</p>`;
}

function pastHtml(D) {
  const P = D.past || [];
  return `<section class="card crx-c"><div class="crx-hd"><h2>Finished jobs</h2><span class="crx-sub">${P.length ? "view forms and documents" : ""}</span></div>
    ${P.length ? `<details class="crx-more"><summary>${plural(P.length, "finished job")}</summary><div class="crx-past">${P.map((p) => `<button type="button" data-job="${esc(p.id)}"><b>${esc(sn(p.name))}</b><small>${esc(p.start ? `${fd(p.start)} – ${fd(p.end)}` : "")}</small></button>`).join("")}</div></details>` : `<p class="crx-sub">None yet.</p>`}</section>`;
}

// ── job view ────────────────────────────────────────────────────────────────
export function jobHtml(J, ctx) {
  const today = pd(J.today);
  const g = J.read_only ? null : J.on_site ? "onsite" : group({ ...J, next_start: J.start }, today);
  const hue = g ? G[g][1] : "#64748b";
  const pm = J.pms[0];
  const tel = (p) => String(p || "").replace(/[^\d+]/g, "");
  const stChip = J.read_only ? chip("Finished: view only", "q") : J.on_site ? (J.work_day ? chip("On site · work day today", "good") : chip("On site · not a work day today", "q")) : chip(J.start ? `Starts ${fd(J.start)}` : "No dates yet", "info");
  const tot = J.lines.reduce((a, l) => ({ p: a.p + l.totals.planned, w: a.w + l.totals.worked, left: a.left + l.totals.left }), { p: 0, w: 0, left: 0 });
  const due = J.forms.filter((f) => f.state === "due" || f.state === "late").length;
  const late = J.forms.filter((f) => f.state === "late").length;
  const rail = ctx.rail ? `<nav class="crx-rail" id="crxRail" aria-label="Your jobs">${ctx.rail}</nav>` : "";
  return `<div class="crx-work${rail ? "" : " norail"}">${rail}<div class="crx-ws">
    <section class="card crx-c crx-jh" style="--hue:${hue}">
      <div class="crx-jt"><h2>${esc(J.name)}</h2>
        <div class="meta">${J.site ? `${esc(J.site)} · ` : ""}${J.start ? `${esc(fd(J.start))} – ${esc(fd(J.end))}` : "dates not set yet"}</div>
        <div class="crx-chiprow">${stChip}${J.role === "user" ? chip("PM view", "info") : ""}</div></div>
      ${pm ? `<div class="crx-pm"><div><small>Your OPI PM</small><b>${esc(pm.name)}</b>${J.pms.length > 1 ? `<small>also ${esc(J.pms.slice(1).map((p) => p.name).join(", "))}</small>` : ""}</div>
        ${pm.phone || J.role !== "user" ? `<div class="crx-pma">${pm.phone ? `<a class="crx-btn" href="tel:${esc(tel(pm.phone))}">Call ${esc(pm.phone)}</a><a class="crx-btn2" href="sms:${esc(tel(pm.phone))}">Text</a>` : ""}${J.role !== "user" ? `<button type="button" class="crx-btn2" data-chat>Message</button>` : ""}</div>` : ""}</div>` : `<div class="crx-pm"><div><small>Your OPI PM</small><b>Not set yet</b></div>${J.role !== "user" ? `<div class="crx-pma"><button type="button" class="crx-btn2" data-chat>Message the office</button></div>` : ""}</div>`}
    </section>
    <div class="crx-meters">
      ${meter("Work days", `${tot.w}`, `of ${tot.p} planned`, pct(tot.w, tot.p), "#0d9488", `${tot.left} planned days left${J.lines.length > 1 ? ` · ${J.lines.length} crews` : ""}`)}
      ${meter("Forms to do", `${due}`, due === 1 ? "form" : "forms", null, null, late ? `${late} late: fill those first` : due ? "due now" : "nothing due")}
      ${J.pay && J.pay.rows.length ? meter("Pay on this job", usd(J.pay.paid), `of ${usd(J.pay.total)} paid`, pct(J.pay.paid, J.pay.total), "#4f7f61", `${usd(J.pay.total - J.pay.paid)} still to be paid`) : ""}
    </div>
    <div class="crx-cols2">
      <div class="crx-ws">
        <section class="card crx-c" id="crxForms"><div class="crx-hd"><h2>Forms</h2><span class="crx-sub">${J.read_only ? "this job is finished: forms are view only" : "answers save on this phone until you submit"}</span></div>
          ${J.forms_error ? `<div class="ff-err">Couldn't load the forms: ${esc(J.forms_error)}</div>` : formsList(J.id, J.forms, { draft: ctx.draft, readOnly: J.read_only })}</section>
        <section class="card crx-c"><div class="crx-hd"><h2>Work days</h2><span class="crx-sub">set by your PM; tap a day to see it</span></div>${calendar(J)}</section>
      </div>
      <div class="crx-ws">
        ${J.role === "user" ? "" : `<section class="card crx-c">${chatHtml("crxChat", pm?.name)}</section>`}
        ${J.pay ? `<section class="card crx-c"><div class="crx-hd"><h2>Pay schedule</h2><span class="crx-sub">your company, this job</span></div>${payTable(J.pay, today)}</section>` : ""}
        <section class="card crx-c"><div class="crx-hd"><h2>Documents</h2><span class="crx-sub">shared by your PM</span></div><div id="ffDocs"><p class="crx-sub">Loading documents…</p></div></section>
        <section class="card crx-c"><div class="crx-hd"><h2>Receipts</h2><span class="crx-sub">travel, materials, propane/fuel: snap it when you buy</span></div>
          <div id="ffReceipts"><p class="crx-sub">Loading receipts…</p></div>
          ${J.read_only ? "" : `<button type="button" id="ffRcAdd" class="crx-btn crx-wide">＋ Add receipt</button>`}</section>
      </div>
    </div></div></div>`;
}

function meter(k, v, sm, p, col, c) {
  return `<div class="card crx-c crx-mt"><div class="k">${k}</div><div class="v">${v} <small>${sm}</small></div>${p == null ? "" : `<div class="crx-pb"><i style="width:${p}%;background:${col}"></i></div>`}<div class="c">${c}</div></div>`;
}

export function railHtml(D, id) {
  const today = pd(D.today);
  let h = `<a class="crx-back" href="#/field">← Dashboard</a>`;
  for (const j of D.jobs.slice().sort((a, b) => ["onsite", "soon", "later"].indexOf(group(a, today)) - ["onsite", "soon", "later"].indexOf(group(b, today)) || (a.start || "9").localeCompare(b.start || "9"))) {
    const g = group(j, today), n = (j.forms || []).filter((f) => f.state === "due" || f.state === "late").length;
    h += `<a class="crx-ri" href="#/field?p=${encodeURIComponent(j.id)}" aria-current="${j.id === id}" style="--hue:${G[g][1]}"><i class="sw"></i><b>${esc(sn(j.name))}</b>${n ? `<span class="bd">${n}</span>` : "<span></span>"}<small>${esc(j.on_site ? (j.work_day ? "On site · work day" : "On site") : `Starts ${fd(j.next_start || j.start)}`)}</small></a>`;
  }
  return h;
}

const CAL = {
  worked: ["Worked", "w"], assumed: ["Worked", "w"], extra: ["Extra day worked", "w"],
  planned: ["Planned work day", "p"], unconfirmed: ["Planned (PM hasn't confirmed yet)", "u"],
  not_worked: ["Not worked", "x"], off: ["Off", "o"],
};
function calendar(J) {
  if (!J.lines.length) return `<p class="crx-sub">No work days planned for your crew yet.</p>`;
  const today = J.today;
  return J.lines.map((l) => {
    const isos = Object.keys(l.days).sort();
    const a = pd([l.start, isos[0]].filter(Boolean).sort()[0]), b = pd([l.end, isos[isos.length - 1]].filter(Boolean).sort().pop());
    const s = addD(a, -((a.getDay() + 6) % 7)), e = addD(b, 6 - ((b.getDay() + 6) % 7));
    let cells = "";
    let lastM = -1, old = 0;
    const cut = addD(pd(today), -14);   // weeks ending before this fold away
    for (let d = s; d <= e; d = addD(d, 1)) {
      const wkOld = addD(d, 6 - ((d.getDay() + 6) % 7)) < cut;
      if (wkOld && d.getDay() === 1) old++;
      const k = iso(d), c = l.days[k], m = c ? CAL[c.st] : null;
      const fm = c && c.f ? c.f : null;     // [filed, missing] required forms that day
      const tip = `${fdw(d)}: ${m ? m[0] : "No work planned"}${c && c.why ? ` (${c.why})` : ""}${fm && fm[1] ? ` · ${plural(fm[1], "form")} missing` : fm && fm[0] ? " · forms in" : ""}${c && c.note ? " · PM note" : ""}`;
      const mk = `${fm ? `<i class="crx-dm ${fm[1] ? "m" : "k"}" aria-hidden="true"></i>` : ""}${c && c.note ? `<i class="crx-dn" aria-hidden="true"></i>` : ""}`;
      const mo = d.getMonth() !== lastM && d.getDate() <= 7 && d.getDay() === 1 ? MON[d.getMonth()] : "";
      if (d.getDay() === 1 && mo) lastM = d.getMonth();
      cells += `<button type="button" class="crx-d${m ? " s-" + m[1] : ""}${k === today ? " t" : ""}${wkOld ? " old" : ""}" data-tip="${esc(tip)}" data-day="${k}" data-row="${esc(l.row)}" aria-label="${esc(tip)}">${d.getDate() === 1 || +d === +s ? `<small>${MON[d.getMonth()]}</small>` : ""}${d.getDate()}${mk}</button>`;
    }
    return `<div class="crx-cal">
      ${J.lines.length > 1 || J.role !== "lead" ? `<div class="crx-calh"><b>${esc(l.label)}</b><span class="crx-sub">${l.totals.worked} worked · ${l.totals.left} left of ${l.totals.planned}</span></div>` : ""}
      <div class="crx-dow">${["M", "T", "W", "T", "F", "S", "S"].map((x) => `<span>${x}</span>`).join("")}</div>
      ${old ? `<button type="button" class="crx-earlier" data-earlier="1">Show ${plural(old, "earlier week")}</button>` : ""}
      <div class="crx-grid">${cells}</div></div>`;
  }).join("") + `<div class="crx-calnote crx-sub" aria-live="polite">Tap a day to see its forms and notes.</div>
    <div class="crx-dayp" id="crxDay" hidden></div>
    <div class="crx-leg">${[["w", "Worked"], ["p", "Planned"], ["u", "Not confirmed yet"], ["x", "Not worked"], ["o", "Off"]].map(([k, t]) => `<span><i class="crx-d s-${k}"></i>${t}</span>`).join("")}
      <span><i class="crx-lm m"></i>Form missing</span><span><i class="crx-lm k"></i>Forms in</span><span><i class="crx-lm n"></i>PM note</span></div>`;
}

// ── one work day (12/7): tap a day in the calendar ─────────────────────────
const DAY_ST = {
  worked: ["Worked", "good"], assumed: ["Worked", "good"], extra: ["Extra day worked", "good"],
  planned: ["Planned work day", "info"], unconfirmed: ["Planned: your PM hasn't confirmed it yet", "warn"],
  not_worked: ["Not worked", "bad"], off: ["Off", "q"],
};
const tm = (s) => { const d = s ? new Date(String(s).replace(" ", "T")) : null; return d && !isNaN(d) ? d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : ""; };
export function dayPanelHtml(D) {
  if (!D) return "";
  if (D.error) return `<div class="ff-err">Couldn't load this day: ${esc(D.error)}</div>`;
  const st = DAY_ST[D.state] || ["No work planned", "q"];
  const past = D.day <= D.today;
  const filed = D.filed.map((f) => `<div class="crx-fr">
      <span class="crx-ic crx-good" aria-hidden="true">✓</span>
      <span class="crx-fn"><b>${esc(FORM_SHORT[f.code] || f.title)}</b>
        <small>${esc([f.who, f.at ? (f.late ? `filed ${fd(f.at.slice(0, 10))} ${tm(f.at)}` : `filed ${tm(f.at)}`) : ""].filter(Boolean).join(" · "))}${f.late ? ` ${chip("Filed late", "warn")}` : ""}${f.red_flag ? ` ${chip("Red flag", "bad")}` : ""}</small></span>
      <button type="button" class="crx-btn2" data-subview="${esc(f.id)}">View</button></div>`).join("");
  const miss = D.missing.map((f) => `<div class="crx-fr">
      <span class="crx-ic crx-bad" aria-hidden="true">!</span>
      <span class="crx-fn"><b>${esc(FORM_SHORT[f.code] || f.title)}</b><small>${chip(D.finished ? "Not filed" : "Missed", "bad")}</small></span>
      ${D.can_fill ? `<button type="button" class="crx-btn" data-fillday="${esc(`${f.code}|${f.code === "daily_update" ? D.row : ""}|${D.day}`)}">Fill it in now</button>` : "<span></span>"}</div>`).join("");
  return `<div class="crx-dayh"><b>${esc(fdw(D.day))}</b>${D.line ? `<span class="crx-sub">${esc(D.line)}</span>` : ""}
      <button type="button" class="crx-dayx" data-dayclose aria-label="Close this day">✕</button></div>
    <div class="crx-chiprow">${chip(st[0] + (D.why ? `: ${D.why}` : ""), st[1])}${D.finished ? chip("Job finished: view only", "q") : ""}</div>
    ${D.note ? `<div class="crx-daynote"><small>Note from your PM</small>${esc(D.note)}</div>` : ""}
    ${miss ? `<div class="crx-fsec"><div class="crx-fh">${D.can_fill ? "Missed: fill it in now" : "Not filed"}</div>${miss}
      ${D.can_fill ? `<p class="crx-sub">It's dated ${esc(fd(D.day))} and shows your PM it was filed late.</p>` : ""}</div>` : ""}
    ${filed ? `<div class="crx-fsec"><div class="crx-fh">Filed this day</div>${filed}</div>`
      : !miss ? `<p class="crx-sub">${past ? "No forms filed this day." : "Nothing to fill in yet: forms for this day open on the day."}</p>` : ""}`;
}

function payTable(pay, today) {
  if (!pay.rows.length) return `<p class="crx-sub">No pay schedule for your company on this job yet. Ask the OPI office.</p>`;
  return `<div class="crx-pt">${pay.rows.map((r) => {
    const d = pd(r.date);
    const st = r.paid ? chip("Paid", "good") : d && d < today ? chip("Not marked paid yet", "q") : chip("Upcoming", "info");
    return `<div><span>${esc(r.date ? fdw(r.date) : "Date to be set")}</span><b class="amt">${usd(r.amount)}</b>${st}${r.housing ? `<small>includes ${usd(r.housing)} housing</small>` : ""}</div>`;
  }).join("")}</div>
  <div class="crx-ptt"><span>Total</span><b class="amt">${usd(pay.total)}</b><span class="crx-sub">${usd(pay.paid)} paid</span></div>`;
}
