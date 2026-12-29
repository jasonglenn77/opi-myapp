// Customer portal: one project (#/client/project/<id>), opened from the
// dashboard (client.js). Draws at once from the dashboard's data (header, PM
// contact, progress meters, dates), then loads the rest from
// GET /api/customer-portal/project/<id>/detail: change orders to approve,
// photos (before / progress / completion, lightbox), invoices with what's on
// them and when they were paid, and the documents the office shares.
// Query options: ?photos=before|progress|completion, ?inv=1|<invoice id>, ?co=1.
import {
  capi, esc, pd, days, fd, fdy, range, m$, m0, m2, pct, plural, ini, G, ORDER, tone, chip, invChip, SETS,
  DAY, openLightbox, isPreview, lazyImages, updateRow, stepOf,
} from "./client-ui.js";
import { chatHtml, mountChat } from "../utils/portal-chat.js";   // 12/29: messages with the PM

const cache = {};          // id -> {at, d}
const ui = { set: "all", more: 0 };
// 12/14: a staff preview switching customer or login starts from fresh data
export function clearProjectCache() { for (const k of Object.keys(cache)) delete cache[k]; }

function railHtml(D, id) {
  let h = `<a class="cpx-back" href="#/client">← All projects</a>`;
  for (const g of ORDER) {
    let R = D.projects.filter((p) => p.group === g);
    if (g === "done") R = R.filter((p, i) => i < 8 || p.id === id);
    if (!R.length) continue;
    h += `<div class="cpx-rg">${G[g].label}</div>`;
    h += R.map((p) => `<a class="cpx-ri" href="#/client/project/${encodeURIComponent(p.id)}" aria-current="${p.id === id}" style="--hue:${G[g].c}"><i class="sw"></i><b>${esc(p.name)}</b><small>${esc(p.start ? range(p.start, p.end) : p.status)}</small>${p.cos_waiting ? `<span class="bd" title="Waiting on you">!</span>` : ""}</a>`).join("");
  }
  return h;
}

function meter(k, v, sm, p, col, c, id = "") {
  return `<div class="card cpx-c cpx-mt"${id ? ` id="${id}"` : ""}><div class="k">${k}</div><div class="v">${v} <small>${sm}</small></div><div class="cpx-pb"><i style="width:${p}%;background:${col}"></i></div><div class="c">${c}</div></div>`;
}

function pmHtml(p) {
  const pm = p.pms[0];
  if (!pm) return `<div class="cpx-pm"><span class="av" style="background:#94a3b8">?</span><div><small>Your project manager</small><b>Being assigned</b><span class="cpx-sub">Questions in the meantime? <button type="button" class="cpx-si-go" data-chat>Message the office</button></span></div></div>`;
  const tel = (pm.phone || "").replace(/[^\d+]/g, "");
  return `<div class="cpx-pm"><span class="av">${esc(ini(pm.name))}</span><div class="min-w-0"><small>Your project manager</small><b>${esc(pm.name)}</b>
      <span class="cpx-sub">${[pm.phone ? esc(pm.phone) : "", pm.email ? esc(pm.email) : ""].filter(Boolean).join(" · ")}</span>
      <span class="cpx-pmb"><button type="button" class="btn-primary" data-chat>Message ${esc(pm.name.split(" ")[0])}</button>${pm.email ? `<a class="pd-btn" href="mailto:${esc(pm.email)}?subject=${encodeURIComponent(p.name)}">Email</a>` : ""}${tel ? `<a class="pd-btn" href="tel:${esc(tel)}">Call</a>` : ""}${tel ? `<a class="pd-btn" href="sms:${esc(tel)}">Text</a>` : ""}</span>
      ${p.pms.length > 1 ? `<span class="cpx-sub">Also on this project: ${p.pms.slice(1).map((x) => esc(x.name)).join(", ")}</span>` : ""}</div></div>`;
}

function datesHtml(p, today) {
  if (!p.ranges.length) return "";
  const R = p.ranges.map((r) => ({ ...r, a: pd(r.s), b: new Date(+pd(r.e) + DAY * (1 + (r.ov || 0))) }));
  const a0 = Math.min(...R.map((r) => +r.a)), b0 = Math.max(...R.map((r) => +r.b));
  const near = +today >= a0 - 60 * DAY && +today <= b0 + 60 * DAY;      // show "today" only when it's close
  const lo = new Date(Math.min(a0, near ? +today : a0) - 3 * DAY), hi = new Date(Math.max(b0, near ? +today : b0) + 3 * DAY);
  const sp = days(lo, hi), X = (d) => pct(days(lo, d), sp), [c1, c2] = [G[p.group].c, G[p.group].c2];
  const multi = R.length > 1;
  const rows = R.map((r, i) => {
    const l = X(r.a), w = Math.max(1.5, X(r.b) - l), endShown = new Date(+r.b - DAY);
    const txt = `${multi && r.pk ? r.pk + ": " : ""}${fd(r.a)} – ${fd(endShown)}`;
    const lab = w > 26 ? "" : l + w / 2 > 55 ? `<span class="cpx-jl" style="top:${18 + i * 30}px;right:calc(${100 - l}% + 6px)">${esc(txt)}</span>` : `<span class="cpx-jl" style="top:${18 + i * 30}px;left:calc(${l + w}% + 6px)">${esc(txt)}</span>`;
    return `<span class="bar" style="top:${18 + i * 30}px;left:${l}%;width:${w}%;--hue:${c1};--hue2:${c2}" data-tip="${esc(`${multi && r.pk ? r.pk : "On site"}|${fdy(r.a)} – ${fdy(endShown)}`)}">${w > 26 ? esc(txt) : ""}</span>${lab}`;
  }).join("");
  return `<section class="card cpx-c"><div class="cpx-hd"><h2>Dates</h2><span class="cpx-sub">${multi ? `${R.length} visits` : "on site"}${p.wd_total ? ` · ${plural(p.wd_total, "work day")} planned` : ""}</span></div>
    <div class="cpx-jt" style="height:${22 + R.length * 30}px">${rows}${near ? `<i class="cpx-today" style="left:${X(today)}%"><span>Today</span></i>` : ""}</div></section>`;
}

export function projectHtml(D, id) {
  const p = D.P[id], today = pd(D.today);
  if (!p) {
    return `<div class="cpx-work"><nav class="cpx-rail" aria-label="Your projects">${railHtml(D, id)}</nav>
      <div class="cpx-ws"><div class="card cpx-c cpx-msg"><h1>Project not found</h1><p>This project isn't in your list. It may have been canceled, or the link is for another company's project.</p></div></div></div>`;
  }
  if (p.legacy) return legacyHtml(D, id, p);
  const s = pd(p.start), e = pd(p.end);
  const wdc = p.group === "done" ? (e ? `finished ${fdy(e)}` : "finished")
    : p.group === "onsite" ? (p.wd_total ? `day ${Math.min(p.wd_done, p.wd_total)} of ${p.wd_total}${e ? ` · planned to finish ${fd(e)}` : ""}` : "on site")
      : s ? `starts ${fdy(s)}${days(today, s) > 0 ? ` (in ${plural(days(today, s), "day")})` : ""}` : "dates are being set";
  const pc = p.photos || {}, nPh = (pc.before || 0) + (pc.progress || 0) + (pc.completion || 0);
  return `<div class="cpx-work">
    <nav class="cpx-rail" aria-label="Your projects">${railHtml(D, id)}</nav>
    <div class="cpx-ws">
      <section class="card cpx-c cpx-jh" style="--hue:${G[p.group].c}">
        <div class="l"><div class="cpx-chiprow">${chip(p.status, tone(p))}${p.cos_waiting ? chip(`${p.cos_waiting} change order${p.cos_waiting > 1 ? "s" : ""} to approve`, "warn") : ""}${p.past_due > 0 ? chip(`${m0(p.past_due)} past due`, "bad") : ""}</div>
          <h1 id="cpxPName">${esc(p.name)}</h1>
          <div class="meta">${esc(range(p.start, p.end))}${p.wd_total ? ` · ${plural(p.wd_total, "work day")}` : ""}</div></div>
        ${pmHtml(p)}
      </section>
      <div class="cpx-meters">
        ${meter("Work days", p.wd_total ? p.wd_done : "—", p.wd_total ? `of ${p.wd_total}` : "", p.wd_total ? pct(p.wd_done, p.wd_total) : 0, G[p.group].c, wdc, "cpxWdM")}
        ${meter("Billed", m$(p.invoiced), `of ${m$(p.contract)}`, pct(p.invoiced, p.contract), "var(--cpx-brand)", p.contract ? `${Math.round(pct(p.invoiced, p.contract))}% of the contract · ${m$(Math.max(0, p.contract - p.invoiced))} still to bill` : "no contract amount yet")}
        ${meter("Paid", m$(p.paid), `of ${m$(p.invoiced)}`, pct(p.paid, p.invoiced), "var(--cpx-on)", p.invoiced ? `${Math.round(pct(p.paid, p.invoiced))}% of what's been invoiced` : "nothing invoiced yet")}
        ${meter("Open balance", m$(p.open), "", pct(p.past_due, p.open || 1), p.past_due > 0 ? "#e11d48" : "var(--cpx-soon)", p.past_due > 0 ? `<b class="cpx-badt">${m0(p.past_due)} past due</b>` : p.open > 0 ? "none of it past due" : p.invoiced ? "all paid. Thank you!" : "nothing owed")}
      </div>
      <section class="card cpx-c" id="cpxWhere">${whereHtml(p, null, today)}</section>
      <div id="cpxUpd"></div>
      ${datesHtml(p, today)}
      <section class="card cpx-c">${chatHtml("cpxChat", p.pms[0]?.name)}</section>
      <div id="cpxCo"></div>
      <section class="card cpx-c" id="cpxPhotos">${photosHtml(null, pc, nPh)}</section>
      <div class="cpx-2c">
        <section class="card cpx-c" id="cpxPinv"><div class="cpx-hd"><h2>Money</h2><span class="cpx-sub">${plural(p.n_invoices, "invoice")}</span></div><div class="cpx-loading sm">Loading…</div></section>
        <section class="card cpx-c" id="cpxDocs"><div class="cpx-hd"><h2>Documents</h2></div><div class="cpx-loading sm">Loading…</div></section>
      </div>
    </div></div>`;
}

// 12/14: QuickBooks-era records (before the app's projects): invoices and payments only.
function legacyHtml(D, id, p) {
  return `<div class="cpx-work">
    <nav class="cpx-rail" aria-label="Your projects">${railHtml(D, id)}</nav>
    <div class="cpx-ws">
      <section class="card cpx-c cpx-jh" style="--hue:${G.done.c}">
        <div class="l"><div class="cpx-chiprow">${chip("Earlier work", "q")}${p.past_due > 0 ? chip(`${m0(p.past_due)} past due`, "bad") : ""}</div>
          <h1 id="cpxPName">${esc(p.company ? `Billed to ${p.name}` : p.name)}</h1>
          <div class="meta">${p.start ? `${fdy(p.start)} – ${fdy(p.end)}` : ""} · ${plural(p.n_invoices, "invoice")}</div>
          <p class="cpx-sub cpx-mt">Work billed through QuickBooks before OnPoint's project system. These records have the invoices and payments; photos and documents for this work aren't in the portal.</p></div>
      </section>
      <div class="cpx-meters">
        ${meter("Invoiced", m$(p.invoiced), "", 100, "var(--cpx-brand)", plural(p.n_invoices, "invoice"))}
        ${meter("Paid", m$(p.paid), `of ${m$(p.invoiced)}`, pct(p.paid, p.invoiced), "var(--cpx-on)", `${Math.round(pct(p.paid, p.invoiced))}% paid`)}
        ${meter("Open balance", m$(p.open), "", pct(p.past_due, p.open || 1), p.past_due > 0 ? "#e11d48" : "var(--cpx-soon)", p.past_due > 0 ? `<b class="cpx-badt">${m0(p.past_due)} past due</b>` : p.open > 0 ? "none of it past due" : "all paid. Thank you!")}
      </div>
      <section class="card cpx-c" id="cpxPinv"><div class="cpx-hd"><h2>Invoices</h2></div><div class="cpx-loading sm">Loading…</div></section>
      <div id="cpxWhere" hidden></div><div id="cpxUpd"></div><div id="cpxCo"></div><div id="cpxPhotos" hidden></div><div id="cpxDocs" hidden></div>
    </div></div>`;
}

// ── where it is (12/14): four steps, today's status, the crew's days on site ──
function todayLine(p, d, today) {
  const cd = d?.crew_days;
  if (p.group === "done") return p.end ? `Finished ${fdy(p.end)}.` : "Finished.";
  if (p.status === "On hold") return "On hold. Your project manager will let you know when it restarts.";
  if (cd?.today) return "A crew is on site today.";
  if (cd?.next) return `Next crew day: ${fdy(cd.next)}${days(today, pd(cd.next)) > 0 ? ` (in ${plural(days(today, pd(cd.next)), "day")})` : ""}.`;
  if (p.start && pd(p.start) > today) return `Starts ${fdy(p.start)} (in ${plural(days(today, pd(p.start)), "day")}).`;
  if (!p.start) return "Dates are being set. Your project manager will confirm them.";
  return p.status === "Finishing up" ? "Finishing up." : "Underway.";
}

function crewCal(cd, today) {
  if (!cd || !cd.days.length) return "";
  const by = Object.fromEntries(cd.days.map((x) => [x.day, x]));
  const first = pd(cd.days[0].day), last = pd(cd.days[cd.days.length - 1].day);
  const months = [];
  for (let m = new Date(first.getFullYear(), first.getMonth(), 1); m <= last && months.length < 8; m = new Date(m.getFullYear(), m.getMonth() + 1, 1)) months.push(m);
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const cal = (m) => {
    let h = `<div class="cpx-cal"><div class="mh">${["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][m.getMonth()]} ${m.getFullYear()}</div><div class="g">${["S", "M", "T", "W", "T", "F", "S"].map((x) => `<span class="wd">${x}</span>`).join("")}`;
    for (let i = 0; i < m.getDay(); i++) h += "<span></span>";
    for (let d = new Date(m); d.getMonth() === m.getMonth(); d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
      const x = by[iso(d)], t = +d === +today;
      h += `<span class="d${x ? " " + x.state : ""}${t ? " tdy" : ""}"${x ? ` title="${esc(`${fdy(d)}: ${x.state === "planned" ? "crew planned" : x.state === "today" ? "crew on site today" : "crew on site"}${x.crews > 1 ? ` (${x.crews} crews)` : ""}`)}"` : ""}>${d.getDate()}${x && x.crews > 1 ? `<sup>${x.crews}</sup>` : ""}</span>`;
    }
    return h + "</div></div>";
  };
  return `<div class="cpx-cdh"><b>Crew on site</b><span class="cpx-sub">${plural(cd.done, "day")} done${cd.planned - cd.done > 0 ? ` · ${plural(cd.planned - cd.done, "day")} planned` : ""}</span>
      <span class="cpx-leg cpx-r"><span><i style="background:var(--cpx-on)"></i>On site</span><span><i style="background:#fff;border:2px solid var(--cpx-on)"></i>Planned</span></span></div>
    <div class="cpx-cals">${months.map(cal).join("")}</div>`;
}

function whereHtml(p, d, today) {
  const c = stepOf(p);
  const S = d?.stages || ["Scheduled", "On site", "Finishing", "Complete"].map((label, i) => ({ label, state: c === 3 || i < c ? "done" : i === c ? "now" : "next" }));
  return `<div class="cpx-hd"><h2>Where it is</h2><span class="cpx-sub cpx-todayl"><b>Today:</b> ${esc(todayLine(p, d, today))}</span></div>
    <ol class="cpx-steps">${S.map((x, i) => `<li class="${x.state}"><i>${x.state === "done" ? "✓" : i + 1}</i><b>${esc(x.label)}</b><small>${x.caption ? esc(x.caption) + (x.date ? " " + fdy(x.date) : "") : ""}</small></li>`).join("")}</ol>
    ${d ? crewCal(d.crew_days, today) : `<div class="cpx-loading sm">Loading the crew's days…</div>`}`;
}

// ── updates and issues OnPoint shared (12/14) ───────────────────────────────
function updHtml(d) {
  const U = d.updates || [];
  const open = U.filter((x) => x.status === "open").length;
  return `<section class="card cpx-c${open ? " cpx-updw" : ""}" id="cpxUpdCard"><div class="cpx-hd"><h2>Updates and issues</h2><span class="cpx-sub">${open ? `${plural(open, "open issue")}` : U.length ? "from your OnPoint team" : ""}</span></div>
    ${U.length ? `<div class="cpx-ups">${U.map((x) => updateRow(x, { showProject: false })).join("")}</div>` : `<div class="cpx-empty">No issues reported. Your project manager posts any issue or date change here.</div>`}</section>`;
}

// ── money (12/14): the contract from the customer's side, then the invoices ──
function moneyHtml(p) {
  const k = p.contract_parts;
  const rows = [];
  if (k) {
    rows.push(["Original contract", m2(k.original)]);
    if (k.approved || k.n_approved) rows.push([`Approved change orders${k.n_approved ? ` (${k.n_approved})` : ""}`, m2(k.approved)]);
  }
  rows.push(["Contract total", m2(p.contract), "t"]);
  if (k && k.pending) rows.push([`Waiting on your answer (${k.n_pending})`, m2(k.pending), "w"]);
  rows.push(["Invoiced", m2(p.invoiced)], ["Paid", m2(p.paid)], ["Open balance", m2(p.open), p.past_due > 0 ? "bad" : ""]);
  if (p.contract > p.invoiced) rows.push(["Still to bill", m2(p.contract - p.invoiced), "q"]);
  return `<table class="cpx-lines cpx-money"><tbody>${rows.map(([l, v, c]) => `<tr class="${c || ""}"><td>${esc(l)}</td><td class="r">${v}</td></tr>`).join("")}</tbody></table>`;
}

// ── photos ──────────────────────────────────────────────────────────────────
function photosHtml(d, counts, n) {
  const c = d ? { before: 0, progress: 0, completion: 0 } : counts || {};
  if (d) for (const x of d.photos) c[x.set] = (c[x.set] || 0) + 1;
  const total = d ? d.photos.length : n;
  const tabs = [["all", "All", total], ["before", "Before", c.before || 0], ["progress", "Progress", c.progress || 0], ["completion", "Completion", c.completion || 0]];
  const head = `<div class="cpx-hd"><h2>Photos</h2><span class="cpx-sub">${total ? `${plural(total, "photo")} and videos from the site` : ""}</span>
    ${total ? `<div class="tabs cpx-r" role="tablist" aria-label="Which photos">${tabs.filter(([k, , m]) => k === "all" || m).map(([k, l, m]) => `<button type="button" role="tab" class="tab" data-set="${k}" aria-selected="${ui.set === k}">${l} <small>${m}</small></button>`).join("")}</div>` : ""}</div>`;
  if (!d) return head + (total ? `<div class="cpx-loading sm">Loading photos…</div>` : `<div class="cpx-empty">No photos yet. Your project manager shares before, progress and completion photos here as the work happens.</div>`);
  if (!total) return head + `<div class="cpx-empty">No photos yet. Your project manager shares before, progress and completion photos here as the work happens.</div>`;
  const L = d.photos.filter((x) => ui.set === "all" || x.set === ui.set);
  const cap = 120 + ui.more * 120, shown = L.slice(0, cap);
  const byDay = [];
  for (const x of shown) {
    const k = x.date || "";
    if (!byDay.length || byDay[byDay.length - 1].k !== k) byDay.push({ k, L: [] });
    byDay[byDay.length - 1].L.push(x);
  }
  let ix = 0;
  return head + `<div class="cpx-gal">${byDay.map((g) => `<div class="cpx-gday"><div class="cpx-gdh">${g.k ? fdy(g.k) : "Undated"} <span>${g.L.length}</span></div>
    <div class="cpx-gg">${g.L.map((x) => `<button type="button" class="cpx-gi${x.kind === "video" ? " vid" : ""}" data-ix="${ix++}" aria-label="${esc(`${SETS[x.set]} ${x.kind}${x.date ? " from " + fdy(x.date) : ""}`)}">
      ${x.kind === "image" ? `<img data-src="${esc(x.thumb)}" alt="" decoding="async" width="360" height="270">` : `<span class="pl">▶</span><span class="vl">Video</span>`}
      ${x.kind === "image" ? `<span class="nx">Photo can't be previewed. Tap to open.</span>` : ""}
      ${ui.set === "all" ? `<span class="tg">${SETS[x.set]}</span>` : ""}</button>`).join("")}</div></div>`).join("")}</div>
    ${L.length > cap ? `<button type="button" class="pd-btn cpx-more" data-phmore="1">Show more (${L.length - cap} left)</button>` : ""}`;
}

// ── invoices / documents / change orders ────────────────────────────────────
function invoicesHtml(d, openId) {
  const I = d.invoices;
  const open = I.filter((i) => i.balance > 0).reduce((s, i) => s + i.balance, 0);
  const head = `<div class="cpx-hd"><h2>${d.legacy ? "Invoices" : "Money"}</h2><span class="cpx-sub">${plural(I.length, "invoice")}${open > 0 ? ` · ${m0(open)} open` : I.length ? " · all paid" : ""}</span></div>${d.legacy ? "" : moneyHtml(d)}<div class="cpx-k cpx-mt">Invoices</div>`;
  if (!I.length) return head + `<div class="cpx-empty">No invoices yet.</div>`;
  return head + `<div class="cpx-il">${I.map((i) => `<details class="cpx-iv" id="inv-${esc(i.id)}"${String(openId) === String(i.id) ? " open" : ""}>
    <summary><span class="no">#${esc(i.doc || "")}</span><span class="dt">${fdy(i.date)}</span><span class="am">${m2(i.amount)}</span><span class="cpx-sc">${invChip(i)}</span><span class="cv" aria-hidden="true">›</span></summary>
    <div class="bd">
      <dl><div><dt>Due</dt><dd>${i.due ? fdy(i.due) : "—"}${i.terms ? ` (${esc(i.terms)})` : ""}</dd></div>
        <div><dt>Balance</dt><dd class="${i.balance > 0 ? (i.status === "past_due" ? "cpx-badt" : "b") : "cpx-goodt"}">${i.balance > 0 ? m2(i.balance) : "Paid in full"}</dd></div>
        ${i.po ? `<div><dt>Your PO</dt><dd>${esc(i.po)}</dd></div>` : ""}
        ${i.sent ? `<div><dt>Emailed</dt><dd>${fdy(i.sent)}</dd></div>` : ""}</dl>
      ${i.lines && i.lines.length ? `<table class="cpx-lines"><tbody>${i.lines.map((l) => `<tr><td>${esc(l.d)}</td><td class="r">${m2(l.a)}</td></tr>`).join("")}<tr class="t"><td>Total</td><td class="r">${m2(i.amount)}</td></tr></tbody></table>` : ""}
      ${i.payments && i.payments.length ? `<div class="cpx-pays">${i.payments.map((x) => `<span>${chip("Payment", "good")} ${m2(x.amount)} received ${fdy(x.date)}</span>`).join("")}</div>` : ""}
      ${i.memo ? `<p class="cpx-sub">${esc(i.memo)}</p>` : ""}
    </div></details>`).join("")}</div>
    <p class="cpx-sub cpx-mt">Need a copy of an invoice? Ask your project manager and we'll email the PDF.</p>`;
}

function docsHtml(d) {
  const groups = {};
  for (const x of d.documents) (groups[x.group] ||= []).push(x);
  const head = `<div class="cpx-hd"><h2>Documents</h2><span class="cpx-sub">${d.documents.length ? plural(d.documents.length, "file") : ""}</span></div>`;
  if (!d.documents.length) return head + `<div class="cpx-empty">No documents shared yet.</div>`;
  return head + Object.entries(groups).map(([g, L]) => `<div class="cpx-dg"><div class="cpx-dgh">${esc(g)} <span>${L.length}</span></div>
    ${L.slice(0, 40).map((x) => `<button type="button" class="cpx-doc" data-doc="${x.id}"><span class="ex">${esc((x.ext || "file").slice(0, 4).toUpperCase())}</span><span class="nm">${esc(x.name)}</span><span class="dt">${x.date ? fd(x.date) : ""}</span></button>`).join("")}
    ${L.length > 40 ? `<p class="cpx-sub">and ${L.length - 40} more</p>` : ""}</div>`).join("");
}

// 2026-12-07 (test plan 6.6): what the change order changes, before they answer:
// its lines and prices, its terms, the contract with and without it, and the PDF.
// Open on one waiting for an answer; folded away on one already answered.
function coDetail(c) {
  const L = c.lines || [], N = c.notes || [], k = c.contract;
  if (!L.length && !N.length && !k && !c.doc_id) return "";
  const qty = (l) => (l.q != null && l.r != null && !(l.q === 1 && l.r === l.a) ? `<span class="cpx-sub"> · ${l.q} × ${m2(l.r)}</span>` : "");
  const body = `${L.length ? `<table class="cpx-lines cpx-colines"><tbody>${L.map((l) => `<tr><td><span class="cpx-cod">${esc(l.d)}</span>${qty(l)}</td><td class="r">${m2(l.a)}</td></tr>`).join("")}
      <tr class="t"><td>This change order</td><td class="r">${m2(c.amount)}</td></tr></tbody></table>` : ""}
    ${k ? `<div class="cpx-cok">${c.status === "sent"
      ? `<span>Contract now <b>${m2(k.original + k.approved)}</b>${k.approved ? ` <span class="cpx-sub">(original ${m2(k.original)} + approved changes ${m2(k.approved)})</span>` : ""}</span><span>If you approve: <b>${m2(k.if_approved)}</b></span>`
      : `<span>Original contract <b>${m2(k.original)}</b></span><span>With approved changes <b>${m2(k.original + k.approved)}</b></span>`}</div>` : ""}
    ${N.length ? `<details class="cpx-con"><summary>Terms and notes</summary>${N.map((n) => `<p>${esc(n)}</p>`).join("")}</details>` : ""}
    ${c.doc_id ? `<button type="button" class="pd-btn cpx-codoc" data-doc="${esc(c.doc_id)}">View the change order (PDF)</button>` : ""}`;
  return c.status === "sent"
    ? `<div class="cpx-codet"><div class="cpx-k">What's changing</div>${body}</div>`
    : `<details class="cpx-codet"><summary>Details</summary>${body}</details>`;
}

function coHtml(d) {
  if (!d.change_orders.length) return "";
  const w = d.change_orders.filter((c) => c.status === "sent").length;
  return `<section class="card cpx-c${w ? " cpx-cow" : ""}" id="cpxCoCard"><div class="cpx-hd"><h2>Change orders</h2><span class="cpx-sub">${w ? `${w} waiting for your answer` : "all answered"}</span></div>
    <div class="cpx-cos">${d.change_orders.map((c) => `<div class="cpx-co" data-co="${esc(c.id)}">
      <div class="h"><div class="min-w-0"><b>${esc(c.title)}${c.number && !String(c.title).includes(c.number) ? ` <span class="cpx-sub">#${esc(c.number)}</span>` : ""}</b>
        ${c.date ? `<span class="cpx-sub">${fdy(c.date)}</span>` : ""}</div>
        <div class="a"><b>${m2(c.amount)}</b>${c.status === "sent" ? chip("Waiting on you", "warn") : c.status === "approved" ? chip("Approved", "good") : chip("Declined", "bad")}</div></div>
      ${coDetail(c)}
      ${c.response ? `<div class="cpx-sub">${c.response.decision === "approved" ? "Approved" : "Declined"} by ${esc(c.response.by)} on ${esc(c.response.at)}${c.response.note ? `: “${esc(c.response.note)}”` : ""}</div>` : ""}
      ${c.status === "sent" ? (() => { const off = isPreview() ? " disabled" : "";   // 12/7: staff preview = read-only
        return `<div class="f${off ? " cpx-pvoff" : ""}">
        <input class="input" data-f="name" placeholder="Type your full name to sign" autocomplete="name" aria-label="Your full name"${off}>
        <textarea class="input" rows="2" data-f="note" placeholder="Note to OnPoint (optional)" aria-label="Note to OnPoint"${off}></textarea>
        <div class="b"><button type="button" class="btn-primary" data-d="approved"${off}>Approve</button><button type="button" class="pd-btn" data-d="declined"${off}>Decline</button></div>
        ${off ? `<div class="cpx-sub">Staff preview: the customer answers here. Approve/Decline is turned off.</div>` : ""}
        <div class="cpx-err" data-err></div></div>`; })() : ""}
    </div>`).join("")}</div></section>`;
}

// ── wiring ──────────────────────────────────────────────────────────────────
export function wireProject(D, id, hash, { signal, reload, setUnread }) {
  const sig = { signal };
  const q = new URLSearchParams((hash.split("?")[1] || ""));
  ui.set = SETS[q.get("photos")] ? q.get("photos") : "all";
  ui.more = 0;
  document.querySelector(".cpx-rail [aria-current=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  if (!D.P[id]) return;
  let d = null;
  const p = D.P[id];
  const chat = document.getElementById("cpxChat");
  if (chat) {
    mountChat(chat, { key: `c${id}`, pm: p.pms[0]?.name, phone: !!p.pms[0]?.phone, focus: q.get("msg") === "1", signal,
      load: () => capi(`/messages/${encodeURIComponent(id)}`), send: (body) => capi(`/messages/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ body }) }) });
    document.querySelectorAll("#cpx [data-chat]").forEach((b) => b.addEventListener("click", () => { chat.scrollIntoView({ block: "center", behavior: "smooth" }); chat.querySelector("textarea").focus({ preventScroll: true }); }, sig));
  }
  const fill = () => {
    if (!document.getElementById("cpxPName")) return false;
    const set = (k, h) => { const e = document.getElementById(k); if (e) e.innerHTML = h; };
    const cd = d.crew_days;
    if (!d.legacy && cd && cd.planned) {   // 12/14: the PM's record of days on site, when there is one
      const el = document.getElementById("cpxWdM");
      if (el) el.outerHTML = meter("Days on site", cd.done, `of ${cd.planned}`, pct(cd.done, cd.planned), G[p.group].c,
        cd.today ? "a crew is on site today" : cd.next ? `next crew day ${fdy(cd.next)}` : p.group === "done" ? "all done" : `${plural(cd.planned - cd.done, "day")} to go`, "cpxWdM");
    }
    if (!d.legacy) {
      set("cpxWhere", whereHtml(p, d, pd(d.today)));
      set("cpxUpd", updHtml(d));
      set("cpxCo", coHtml(d));
      set("cpxPhotos", photosHtml(d));
      set("cpxDocs", docsHtml(d));
    }
    set("cpxPinv", invoicesHtml(d, q.get("inv")));
    lazyImages(document.getElementById("cpx"));
    markRead();
    return true;
  };
  // 12/14: opening the project reads its updates (they stay marked "New" on this view)
  let marked = false;
  const markRead = () => {
    const ids = d.unread_ids || [];
    if (marked || !ids.length || isPreview()) return;
    marked = true;
    capi("/notices/read", { method: "POST", body: JSON.stringify({ ids }) }).then((r) => {
      const u = D.unread || { total: 0, by_project: {} };
      if (u.by_project) delete u.by_project[id];
      setUnread?.(Math.max(0, (u.total || 0) - (r.marked || 0)));
      d.unread_ids = [];
      if (cache[id]) cache[id].d.unread_ids = [];
    }).catch(() => {});
  };
  const go = (fresh) => {
    const c = cache[id];
    const P = !fresh && c && Date.now() - c.at < 60000 ? Promise.resolve(c.d) : capi(`/project/${encodeURIComponent(id)}/detail`).then((x) => { cache[id] = { at: Date.now(), d: x }; return x; });
    return P.then((x) => {
      if (signal.aborted) return;
      d = x;
      if (!fill()) return;
      const target = q.get("co") ? "cpxCoCard" : q.get("updates") ? "cpxUpdCard" : q.get("photos") ? "cpxPhotos" : q.get("inv") ? (q.get("inv") === "1" ? "cpxPinv" : `inv-${q.get("inv")}`) : null;
      if (target && !fresh) setTimeout(() => document.getElementById(target)?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    }).catch((e) => {
      if (signal.aborted) return;
      const msg = `<div class="cpx-empty cpx-badt">${esc(e.message)}</div>`;
      for (const k of ["cpxPhotos", "cpxPinv", "cpxDocs"]) { const el = document.getElementById(k); if (el) el.querySelector(".cpx-loading")?.replaceWith(Object.assign(document.createElement("div"), { innerHTML: msg })); }
    });
  };
  go(false);

  const root = document.getElementById("cpx");
  root.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-set],[data-ix],[data-phmore],[data-doc],[data-co] [data-d]");
    if (!t || !root.contains(t)) return;
    if (t.dataset.set) {
      ui.set = t.dataset.set; ui.more = 0;
      const pc = p.photos || {};
      document.getElementById("cpxPhotos").innerHTML = photosHtml(d, pc, (pc.before || 0) + (pc.progress || 0) + (pc.completion || 0));
      lazyImages(document.getElementById("cpxPhotos"));
      return;
    }
    if (t.dataset.phmore) { ui.more++; document.getElementById("cpxPhotos").innerHTML = photosHtml(d); lazyImages(document.getElementById("cpxPhotos")); return; }
    if (t.dataset.ix && d) {
      const L = d.photos.filter((x) => ui.set === "all" || x.set === ui.set);
      openLightbox(L, Number(t.dataset.ix), p.name);
      return;
    }
    if (t.dataset.doc) {
      const w = window.open("", "_blank");
      try { const r = await capi(`/file/${t.dataset.doc}/view`); if (w) w.location = r.url; else location.href = r.url; }
      catch (err) { w?.close(); alert(err.message); }
      return;
    }
    if (t.dataset.d) {
      if (isPreview()) return;
      const box = t.closest("[data-co]");
      const name = box.querySelector('[data-f="name"]').value.trim();
      const err = box.querySelector("[data-err]");
      if (name.length < 2) { err.textContent = "Type your full name to sign."; box.querySelector('[data-f="name"]').focus(); return; }
      if (t.dataset.d === "approved" && !confirm(`Approve this change order as ${name}?`)) return;
      t.disabled = true;
      try {
        await capi(`/change-order/${encodeURIComponent(box.dataset.co)}/respond`, { method: "POST", body: JSON.stringify({ decision: t.dataset.d, name, note: box.querySelector('[data-f="note"]').value }) });
        delete cache[id];
        await go(true);
        reload().then((nd) => { p.cos_waiting = nd.P[id]?.cos_waiting || 0; }).catch(() => {});
      } catch (x) { err.textContent = x.message; t.disabled = false; }
    }
  }, sig);
}
