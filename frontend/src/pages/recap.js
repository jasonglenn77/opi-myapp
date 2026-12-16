// 2026 recap & 2027 plan (2026-12-16, owner): the exec presentation, inside the app
// and built from its live data. Admin only (the backend refuses anyone else).
//
//   Slides     one at a time: Prev / Next, arrow keys (PageUp/PageDown, Home/End),
//              the slide menu to jump, "Full screen" for presenting.
//   Print      every slide on its own landscape page (Print / PDF).
//   Data       GET /api/recap/2026 (backend/app/recap/service.py: where every number
//              comes from). Cached 15 minutes; "Refresh data" rebuilds it now.
// Each data slide: a headline written from the numbers, the figures, a Source
// line, a "Preliminary" tag on money slides, and "Manage this in the app" links
// to the page where that area is run from now on.
import { api, getMe } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";

const TITLE = "2026 recap & 2027 plan";
let keyHandler = null;

// ---- formatting ----
const money = (v) => {
  if (v == null || isNaN(v)) return "n/a";
  const a = Math.abs(v), s = v < 0 ? "-" : "";
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (a >= 1e4) return `${s}$${Math.round(a / 1e3).toLocaleString("en-US")}K`;
  return `${s}$${Math.round(a).toLocaleString("en-US")}`;
};
const full$ = (v) => (v == null ? "n/a" : (v < 0 ? "-$" : "$") + Math.round(Math.abs(v)).toLocaleString("en-US"));
const pct = (v, d = 0) => (v == null ? "n/a" : `${(v * 100).toFixed(d)}%`);
const num = (v) => (v == null ? "n/a" : Number(v).toLocaleString("en-US"));
const fmtV = (v, f) => (f === "money" ? money(v) : f === "pct" ? pct(v) : f === "pct1" ? pct(v, 1) : f === "days" ? (v == null ? "n/a" : `${Math.round(v)} days`) : f === "num1" ? (v == null ? "n/a" : Number(v).toFixed(1)) : num(v));
const md = (s) => { if (!s) return ""; const [y, m, d] = s.slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric" }); };

// ---- shared slide parts ----
const tag = () => `<span class="rc-prelim" title="Numbers are worked out live from the app's data, which is still being completed and reviewed">Preliminary: current state of the app's data</span>`;
const links = (ls) => (ls && ls.length ? `<div class="rc-links"><span class="rc-links-l">Manage this in the app</span>${ls.map((l) => `<a class="pd-btn rc-go" href="${esc(l.href)}">${esc(l.label)} →</a>`).join("")}</div>` : "");
const tiles = (ts, cls = "") => `<div class="rc-tiles ${cls}">${(ts || []).map((t) => `
  <div class="rc-tile"><div class="rc-tl">${esc(t.label)}</div><div class="rc-tv${t.bad ? " bad" : ""}">${esc(fmtV(t.value, t.fmt))}</div><div class="rc-tc">${esc(t.cap || "")}</div></div>`).join("")}</div>`;
const note = (s) => (s ? `<div class="rc-note">${esc(s)}</div>` : "");
const openA = (href, label = "Open") => (href ? `<a class="rc-open" href="${esc(href)}">${esc(label)} →</a>` : "");

// Horizontal bars: rows [{label, v, text, sub, href}], one accent color, direct labels.
function hbars(rows, { max, cls = "", marker } = {}) {
  const m = max || Math.max(1, ...rows.map((r) => Math.abs(r.v || 0)));
  return `<div class="rc-hb ${cls}">${rows.map((r) => {
    const w = Math.max(0, Math.min(100, ((r.v || 0) / m) * 100));
    return `<div class="rc-hbr" title="${esc(r.tip || `${r.label}: ${r.text}`)}"><div class="rc-hbl">${esc(r.label)}${r.sub ? `<small>${esc(r.sub)}</small>` : ""}</div>
      <div class="rc-hbt"><i class="${r.warn ? "warn" : ""}" style="width:${w.toFixed(2)}%"></i>${marker != null ? `<b class="rc-mk" style="left:${((marker / m) * 100).toFixed(2)}%"></b>` : ""}</div>
      <div class="rc-hbv">${esc(r.text)}</div></div>`;
  }).join("")}</div>`;
}

// Vertical column chart (SVG): bars [{label, v, tip, low, partial}], optional ticks (second measure as a short line).
function columns(bars, { h = 210, ticks = null, fmt = money, labelAll = false, valueEvery = 0 } = {}) {
  const W = 560, top = 20, bot = 24, left = 50, right = 6;
  const vals = bars.map((b) => b.v || 0).concat(ticks ? ticks.map((t) => t || 0) : []);
  const max = Math.max(1, ...vals), min = Math.min(0, ...vals);
  const axf = fmt === money ? (v) => (Math.abs(v) >= 1e6 ? `$${+(v / 1e6).toFixed(1)}M` : Math.abs(v) >= 1e3 ? `$${Math.round(v / 1e3)}K` : `$${v}`) : fmt;
  const nice = (x) => { const p = Math.pow(10, Math.floor(Math.log10(x))); const f = x / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p; };
  const step = nice((max - min) / 4), top$ = Math.ceil(max / step) * step, bot$ = Math.floor(min / step) * step;
  const y = (v) => top + (h - top - bot) * (1 - (v - bot$) / (top$ - bot$ || 1));
  const bw = (W - left - right) / bars.length, barW = Math.max(6, Math.min(34, bw * 0.55));
  let g = "";
  for (let v = bot$; v <= top$ + 1e-6; v += step) g += `<line x1="${left}" x2="${W - right}" y1="${y(v)}" y2="${y(v)}" class="rc-grid"/><text x="${left - 6}" y="${y(v) + 3.5}" class="rc-ax" text-anchor="end">${axf(v)}</text>`;
  const bmax = bars.reduce((b, x, i) => ((x.v || 0) > (bars[b].v || 0) ? i : b), 0);
  bars.forEach((b, i) => {
    const cx = left + bw * i + bw / 2, v = b.v || 0, y0 = y(Math.max(0, v)), y1 = y(Math.min(0, v));
    g += `<g><title>${esc(b.tip || `${b.label}: ${fmt(v)}`)}</title><rect x="${cx - bw / 2}" y="${top}" width="${bw}" height="${h - top - bot}" fill="transparent"/>
      <rect x="${cx - barW / 2}" y="${y0}" width="${barW}" height="${Math.max(1, y1 - y0)}" rx="3" class="rc-bar${b.low ? " low" : ""}${b.partial ? " part" : ""}"/>`;
    if (ticks && ticks[i] != null) g += `<line x1="${cx - barW / 2 - 4}" x2="${cx + barW / 2 + 4}" y1="${y(ticks[i])}" y2="${y(ticks[i])}" class="rc-tick"/>`;
    if (labelAll || b.low || b.show || i === bmax || (valueEvery && i % valueEvery === 0)) g += `<text x="${cx}" y="${v >= 0 ? y0 - 5 : y1 + 12}" class="rc-val" text-anchor="middle">${esc(fmt(v))}</text>`;
    g += `<text x="${cx}" y="${h - 8}" class="rc-ax" text-anchor="middle">${esc(b.label)}</text></g>`;
  });
  g += `<line x1="${left}" x2="${W - right}" y1="${y(0)}" y2="${y(0)}" class="rc-base"/>`;
  return `<svg class="rc-svg" viewBox="0 0 ${W} ${h}" role="img" preserveAspectRatio="xMidYMid meet">${g}</svg>`;
}

// 13-week net cash flow (SVG): weekly net bars (green in > out, red out > in) and the running
// total from today as a line, one axis; the lowest point of the running total is labeled.
function netChart(fc, { h = 200 } = {}) {
  const W = 560, top = 18, bot = 24, left = 52, right = 8, wk = fc.weeks || [];
  if (!wk.length) return "";
  const vals = wk.flatMap((w) => [w.net, w.cum]).concat([0]);
  const max = Math.max(...vals), min = Math.min(...vals);
  const nice = (x) => { const p = Math.pow(10, Math.floor(Math.log10(x || 1))); const f = x / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p; };
  const step = nice((max - min) / 4 || 1), hi = Math.ceil(max / step) * step, lo = Math.floor(min / step) * step;
  const y = (v) => top + (h - top - bot) * (1 - (v - lo) / (hi - lo || 1));
  const axf = (v) => (Math.abs(v) >= 1e6 ? `$${+(v / 1e6).toFixed(1)}M` : Math.abs(v) >= 1e3 ? `$${Math.round(v / 1e3)}K` : `$${v}`);
  const bw = (W - left - right) / wk.length, barW = Math.max(6, Math.min(26, bw * 0.5));
  const cx = (i) => left + bw * i + bw / 2;
  let g = "";
  for (let v = lo; v <= hi + 1e-6; v += step) g += `<line x1="${left}" x2="${W - right}" y1="${y(v)}" y2="${y(v)}" class="rc-grid"/><text x="${left - 6}" y="${y(v) + 3.5}" class="rc-ax" text-anchor="end">${axf(v)}</text>`;
  const lowI = wk.reduce((b, w, i) => (w.cum < wk[b].cum ? i : b), 0);
  wk.forEach((w, i) => {
    const y0 = y(Math.max(0, w.net)), y1 = y(Math.min(0, w.net));
    g += `<g><title>${esc(`Week ending ${md(w.end)}: in ${full$(w.in)}, out ${full$(w.out)}, net ${full$(w.net)}; running total ${full$(w.cum)}`)}</title>
      <rect x="${cx(i) - bw / 2}" y="${top}" width="${bw}" height="${h - top - bot}" fill="transparent"/>
      <rect x="${cx(i) - barW / 2}" y="${y0}" width="${barW}" height="${Math.max(1, y1 - y0)}" rx="2" class="rc-nb${w.net < 0 ? " neg" : ""}"/>
      <text x="${cx(i)}" y="${h - 8}" class="rc-ax" text-anchor="middle">${esc(md(w.end))}</text></g>`;
  });
  g += `<line x1="${left}" x2="${W - right}" y1="${y(0)}" y2="${y(0)}" class="rc-base"/>`;
  g += `<polyline class="rc-cum" points="${wk.map((w, i) => `${cx(i)},${y(w.cum)}`).join(" ")}"/>`;
  wk.forEach((w, i) => { g += `<circle cx="${cx(i)}" cy="${y(w.cum)}" r="${i === lowI ? 4.5 : 2.5}" class="rc-cumd${i === lowI && w.cum < 0 ? " low" : ""}"/>`; });
  const lw = wk[lowI], last = wk.length - 1;
  if (lw.cum < 0) g += `<text x="${cx(lowI) - 8}" y="${y(lw.cum) + 4}" class="rc-val neg" text-anchor="end">${esc(money(lw.cum))}</text>`;
  g += `<text x="${Math.min(cx(last), W - right - 4)}" y="${y(wk[last].cum) - 8}" class="rc-val" text-anchor="end">${esc((wk[last].cum >= 0 ? "+" : "") + money(wk[last].cum))}</text>`;
  return `<svg class="rc-svg" viewBox="0 0 ${W} ${h}" role="img" aria-label="Weekly net cash flow and running total" preserveAspectRatio="xMidYMid meet">${g}</svg>`;
}

function table(head, rows, { cls = "" } = {}) {
  return `<table class="rc-t ${cls}"><thead><tr>${head.map((h) => `<th class="${h.r ? "r" : ""}">${esc(h.t)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td class="${head[i].r ? "r" : ""}">${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}
const ratioCell = (r, n) => (r == null ? '<span class="rc-faint">n/a</span>' : `<span class="${r > 1.1 ? "rc-neg" : ""}">${pct(r)}</span>${n != null ? `<small class="rc-faint"> (${n})</small>` : ""}`);
const miniBar = (v, max) => `<span class="rc-mini"><i style="width:${Math.max(0, Math.min(100, (v / (max || 1)) * 100)).toFixed(1)}%"></i></span>`;
const cards = (items, cols = 3) => `<div class="rc-cards c${cols}">${items.map((it) => `
  <div class="rc-card"><div class="rc-ct">${esc(it.t)}</div><div class="rc-cd">${esc(it.d || "")}</div>${openA(it.href)}</div>`).join("")}</div>`;

// ---- generic blocks (round 2): slides defined by the backend as s.blocks + s.grid ----
const sgn = (v, f) => (v == null ? null : (v > 0 ? "+" : "") + f(v));
function cell(c) {
  if (c == null || typeof c !== "object") return esc(c ?? "");
  const f = c.f || "text", v = c.v;
  if (f === "link") return openA(c.href, c.label);
  let t;
  if (c.chip) return `<span class="rc-new">${esc(v)}</span>${c.sub ? `<small class="rc-faint rc-csub">${esc(c.sub)}</small>` : ""}`;
  if (v == null || v === "") t = '<span class="rc-faint">n/a</span>';
  else {
    t = esc(f === "money" ? money(v) : f === "moneyd" ? sgn(v, money) : f === "pct" ? pct(v) : f === "pct1" ? pct(v, 1)
      : f === "pctd" ? sgn(v, (x) => pct(x)) : f === "int" ? num(Math.round(v)) : f === "num1" ? Number(v).toFixed(1)
      : f === "days" ? `${Math.round(v)} d` : String(v));
    if (c.strong) t = `<b>${t}</b>`;
    const cls = c.bad ? "rc-neg" : c.warn ? "rc-warn" : c.faint ? "rc-faint" : "";
    if (cls) t = `<span class="${cls}">${t}</span>`;
    if (c.bar) t = `${miniBar(v, c.bar)} ${t}`;
  }
  if (c.href && f !== "link") t = `<a class="rc-cl" href="${esc(c.href)}">${t}</a>`;
  return c.sub ? `${t}<small class="rc-faint rc-csub">${esc(c.sub)}</small>` : t;
}
const h3 = (t) => (t ? `<div class="rc-h3">${esc(t)}</div>` : "");
const BLOCK = {
  tiles: (b) => tiles(b.tiles, `c${b.cols || b.tiles.length}`),
  table: (b) => h3(b.title) + table(b.head, b.rows.map((r) => r.map(cell)), { cls: `rc-gt ${b.cls || ""}` }),
  hbars: (b) => h3(b.title) + hbars(b.rows, { max: b.max }),
  note: (b) => note(b.text),
  facts: (b) => `<div class="rc-facts">${b.items.map((f) => (f.text != null ? `<span>${esc(f.label)} <b class="rc-new">${esc(f.text)}</b></span>` : `<span>${esc(f.label)} <b>${num(f.value)}</b></span>`)).join("")}</div>`,
  list: (b) => h3(b.title) + `<ul class="rc-list">${b.items.map((it) => `<li><a href="${esc(it.href || "#")}"><b>${esc(it.t)}</b></a><span>${esc(it.d || "")}</span></li>`).join("")}</ul>`,
  pmwhy: (b) => `<div class="rc-pmw">${b.items.map((p) => `<div class="rc-card">
    <div class="rc-pmh"><b>${esc(p.name)}</b><span class="${(p.ratio || 0) > 1.1 ? "rc-neg" : ""}">${pct(p.ratio)} of estimate</span></div>
    <div class="rc-pms">${num(p.n)} finished jobs · ${num(p.over)} ran 10%+ over · ${p.d >= 0 ? "+" : ""}${money(p.d)} vs estimate</div>
    <div class="rc-pmc">${p.cats.map((c) => `<span class="${(c.ratio || 0) > 1.1 ? "over" : ""}"><em>${esc(c.k)}</em> ${pct(c.ratio)} <small>${c.d >= 0 ? "+" : ""}${money(c.d)}</small></span>`).join("")}</div>
    <div class="rc-pmj"><div class="rc-pml">Biggest gaps</div>${p.jobs.map((j) => `<div><span>${esc(j.label)}</span><b class="${j.d > 0 ? "rc-neg" : ""}">${j.d >= 0 ? "+" : ""}${money(j.d)}</b><small>${esc(j.cat.toLowerCase())}</small></div>`).join("")}</div>
    ${p.caveats.length ? `<div class="rc-pmv">${p.caveats.map(esc).join(" ")}</div>` : ""}</div>`).join("")}</div>`,
  cards: (b) => h3(b.title) + cards(b.items, b.cols || 2),
  compare: (b) => `<div class="rc-cmp"><div><div class="rc-h3">Before: sheets, Drive, email</div><ul>${b.before.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>
    <div class="now"><div class="rc-h3">Now: one record in the app</div><ul>${b.after.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div></div>`,
  qa: (b) => `<ol class="rc-qa">${b.items.map((q) => `<li><a href="${esc(q.href)}"><span>${esc(q.q)}</span><em>${esc(q.label)} →</em></a></li>`).join("")}</ol>`,
  people: (b) => `<div class="rc-people">${b.items.map((c) => `<div class="rc-card"><div class="rc-ct">${esc(c.t)}</div>
    ${c.people.length ? c.people.map((p) => `<div class="rc-pp"><b>${esc(p.name || "(no name)")}</b>${p.primary ? ' <span class="rc-chip">Primary</span>' : ""}${p.title ? ` <span class="rc-faint">${esc(p.title)}</span>` : ""}${p.rfqs ? ` <span class="rc-faint">· ${p.rfqs} RFQs</span>` : ""}
      <div class="rc-pc">${[p.email, p.phone].filter(Boolean).map(esc).join(" · ") || '<span class="rc-faint">no email or phone on file</span>'}</div></div>`).join("")
      : '<div class="rc-cd rc-faint">No contact on file yet</div>'}${c.n > c.people.length ? `<div class="rc-faint rc-pmore">+${c.n - c.people.length} more in Contacts</div>` : ""}</div>`).join("")}</div>`,
  sized: (b) => `<div class="rc-sized">${b.items.map((it) => `<div class="rc-si"><div class="rc-sa">${money(it.amt)}<small class="k-${esc(it.kind.split(" ")[0].toLowerCase())}">${esc(it.kind)}</small></div>
    <div><div class="rc-ct">${esc(it.what)}</div><div class="rc-cd">${esc(it.d)}</div></div>${openA(it.href)}</div>`).join("")}</div>`,
  outside: (b) => `<div class="rc-out">${b.sections.map((sec) => `<div><div class="rc-h3">${esc(sec.title)}</div>${(sec.items || []).map((it) => `<div class="rc-oi">
    <div class="rc-ct">${esc(it.what)}${it.when ? ` <span class="rc-faint">· ${esc(it.when)}</span>` : ""}</div><div class="rc-cd">${esc(it.why_opi || "")}
    ${it.source ? ` <a class="rc-osrc" href="${esc(it.source)}" target="_blank" rel="noopener noreferrer">${esc(it.source.replace(/^https?:\/\/(www\.)?/, "").split("/")[0])} ↗</a>` : ""}</div></div>`).join("")}</div>`).join("")}</div>`,
};
function blocks(s) {
  const one = (b) => `<div class="rc-blk">${(BLOCK[b.type] || (() => ""))(b)}</div>`;
  let html;
  if (!s.grid) html = s.blocks.map(one).join("");
  else {
    const n = s.grid === "split4" ? 4 : s.grid === "split3" ? 3 : 2, cols = Array.from({ length: n }, () => []);
    s.blocks.forEach((b) => cols[Math.min(n - 1, b.col || 0)].push(one(b)));
    html = `<div class="rc-grid g-${esc(s.grid)}">${cols.map((c) => `<div>${c.join("")}</div>`).join("")}</div>`;
  }
  const chips = s.chips ? `<div class="rc-chips"><b>${esc(s.chips.title)}</b>${s.chips.items.map((x) => `<span>${esc(x)}</span>`).join("")}</div>` : "";
  return html + chips + note(s.note);
}

// ---- one renderer per slide ----
const R = {
  title(s, D) {
    return `<div class="rc-hero"><div class="rc-kicker">OnPoint Installers</div><h1>${esc(TITLE.replace(/^./, (c) => c.toUpperCase()))}</h1>
      <div class="rc-heros">${esc(s.sub)}</div><div class="rc-by">${esc(s.by)}</div>
      <div class="rc-asof">Numbers as of ${esc(new Date(D.as_of).toLocaleString("en-US", { month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }))}, live from the app (QuickBooks syncs nightly)</div>
      <ol class="rc-agenda"><li>Why the app matters: now we can see everything</li><li>2026 results: revenue, pipeline, cash, job costs</li><li>Which jobs, customers, PMs and crews pay best</li><li>Savings and growth opportunities</li><li>What the app found, what's working, what to fix</li><li>2027 plan, decisions and the numbers to move</li></ol></div>`;
  },
  process(s) {
    return `<div class="rc-flow">${s.steps.map((st, i) => `
      <a class="rc-step" href="${esc(st.href)}"><span class="rc-sn">${i + 1}</span><b>${esc(st.step)}</b><span class="rc-so">${esc(st.owner)}</span>
        <span class="rc-then"><em>Then</em> ${esc(st.then)}</span><span class="rc-now"><em>Now</em> the app →</span></a>`).join("")}</div>
      <div class="rc-note">QuickBooks stays the books (invoices, bills, payments). The app reads it nightly and holds everything QuickBooks doesn't: the pipeline, schedules, crews, PM steps and the forecast.</div>`;
  },
  glance(s) { return tiles(s.tiles, "c3 big") + note(s.note); },
  revenue(s) {
    const bars = s.months.map((m) => ({ label: m.m, v: m.inv, partial: m.partial, tip: `${m.m}: invoiced ${full$(m.inv)} · collected ${full$(m.paid)}${m.partial ? " (month to date)" : ""}` }));
    const c = s.concentration;
    return `<div class="rc-split">
      <div><div class="rc-h3">Invoiced by month, 2026 <span class="rc-key"><i class="k-bar"></i>Invoiced <i class="k-tick"></i>Collected</span></div>${columns(bars, { ticks: s.months.map((m) => m.paid), h: 250 })}
        <div class="rc-sub">Total ${full$(s.total)} · December is month to date</div></div>
      <div><div class="rc-h3">Top 10 customers, share of 2026 revenue</div>
        ${hbars(s.customers.map((x) => ({ label: x.name, v: x.revenue, text: `${money(x.revenue)} · ${pct(x.share)}` })))}
        <div class="rc-conc"><span>Top 1 <b>${pct(c.top1)}</b></span><span>Top 3 <b>${pct(c.top3)}</b></span><span>Top 5 <b>${pct(c.top5)}</b></span><span>Top 10 <b>${pct(c.top10)}</b></span><span>${num(c.customers)} customers billed</span></div></div></div>`;
  },
  pipeline(s) {
    const tot = s.funnel.reduce((t, f) => t + f.n, 0);
    return tiles(s.tiles, "c6") + `<div class="rc-split">
      <div><div class="rc-h3">Where the 2026 RFQs ended up</div>${hbars(s.funnel.map((f) => ({ label: f.label, v: f.n, text: `${num(f.n)} · ${pct(f.n / (tot || 1))}` })), { max: tot })}</div>
      <div><div class="rc-h3">RFQs received by month</div>${columns(s.months.map((m) => ({ label: m.m, v: m.rfq, tip: `${m.m}: ${m.rfq} RFQs received, ${m.won} POs dated` })), { h: 180, fmt: (v) => num(Math.round(v)) })}</div></div>` + note(s.note);
  },
  jobcost(s) {
    const max = Math.max(1.6, ...s.cats.map((c) => c.ratio || 0));
    const rows = s.cats.map((c) => [esc(c.cat), num(c.jobs), full$(c.est), full$(c.act),
      `<div class="rc-ratio">${hbars([{ label: "", v: c.ratio || 0, text: pct(c.ratio), warn: (c.ratio || 0) > 1.1 }], { max, marker: 1, cls: "bare" })}</div>`,
      c.over_jobs ? `${c.over_jobs}` : "0"]);
    const left = s.sources ? `<div><div class="rc-h3">How these costs are recorded (2026)</div>${table([{ t: "Category" }, { t: "Spend", r: 1 }, { t: "Bills", r: 1 }, { t: "Cards", r: 1 }, { t: "Tagged", r: 1 }],
        s.sources.map((r) => [`<b>${esc(r.cat)}</b>`, money(r.total), pct(r.bill), pct(r.card), pct(Math.min(1, r.job))]), { cls: "rc-gt rc-dense" })}
        <div class="rc-note rc-srcn">${esc(s.sources_note)}</div></div>` : tiles(s.tiles, "c1");
    return `<div class="rc-split ${s.sources ? "w40" : "w37"}">${left}<div>
      <div class="rc-h3">Actual vs estimate by cost category <span class="rc-key"><b class="k-mk"></b>100% = on the estimate</span></div>
      ${table([{ t: "Category" }, { t: "Jobs", r: 1 }, { t: "Estimated", r: 1 }, { t: "Actual", r: 1 }, { t: "Actual / estimate" }, { t: "Jobs 10%+ over", r: 1 }], rows, { cls: "rc-jc" })}
      <div class="rc-sub">All categories: ${full$(s.total.act)} actual vs ${full$(s.total.est)} estimated (${pct(s.total.ratio)}), ${s.total.jobs} jobs.</div></div></div>` +
      note(s.note);
  },
  cash(s) {
    const fc = s.forecast;
    const ag = s.aging.map((a) => ({ label: a.label, v: a.amt, text: `${money(a.amt)} · ${a.n}`, warn: ["1_30", "31_60", "61_90", "90_plus"].includes(a.k) && a.amt > 0 }));
    return tiles(s.tiles, "c6") + `<div class="rc-split">
      <div><div class="rc-h3">Open A/R by age (${money(s.ar_total)})</div>${hbars(ag)}</div>
      <div><div class="rc-h3">Next 13 weeks: net cash flow <span class="rc-key"><i class="k-bar"></i>in > out <i class="k-bar neg"></i>out > in <i class="k-line"></i>running total from today</span></div>${netChart(fc)}</div></div>` + note(s.note);
  },
  pms(s) {
    const mx = Math.max(...s.rows.map((r) => r.jobs));
    const rows = s.rows.map((r) => [`<b>${esc(r.pm)}</b>`, `${miniBar(r.jobs, mx)} ${num(r.jobs)}`, num(r.running), num(r.finished), money(r.contract), pct(r.est_margin, 1), ratioCell(r.cost_ratio, r.cost_jobs), num(r.over_jobs)]);
    return `<div class="rc-facts">${s.facts.map((f) => `<span>${esc(f.label)} <b>${num(f.value)}</b></span>`).join("")}</div>` +
      table([{ t: "Project manager" }, { t: "Jobs in 2026" }, { t: "Running", r: 1 }, { t: "Finished", r: 1 }, { t: "Contract", r: 1 }, { t: "Est. margin", r: 1 }, { t: "Cost vs estimate (jobs)", r: 1 }, { t: "Jobs 10%+ over", r: 1 }], rows) + note(s.note);
  },
  estimators(s) {
    const rows = s.rows.map((r) => [`<b>${esc(r.who)}</b>`, num(r.quotes), num(r.won), pct(r.win_rate), money(r.won_value), num(r.finished_jobs), ratioCell(r.labor_ratio), ratioCell(r.cost_ratio), pct(r.est_margin, 1)]);
    return table([{ t: "Estimator" }, { t: "RFQs quoted", r: 1 }, { t: "Won", r: 1 }, { t: "Win rate", r: 1 }, { t: "$ won", r: 1 }, { t: "Finished jobs", r: 1 }, { t: "Labor: actual / est.", r: 1 }, { t: "All cost: actual / est.", r: 1 }, { t: "Est. margin", r: 1 }], rows) + note(s.note);
  },
  customers(s) {
    const mx = Math.max(...s.rows.map((r) => r.revenue));
    const rows = s.rows.map((r) => [`<b>${esc(r.name)}</b>`, `${miniBar(r.revenue, mx)} ${money(r.revenue)}`, pct(r.share), num(r.jobs), pct(r.est_margin, 1),
      r.days_to_pay == null ? "n/a" : `<span class="${r.days_to_pay > 45 ? "rc-neg" : ""}">${Math.round(r.days_to_pay)}</span>`, r.open_ar ? money(r.open_ar) : '<span class="rc-faint">none</span>']);
    return table([{ t: "Customer" }, { t: "2026 revenue" }, { t: "Share", r: 1 }, { t: "Jobs billed", r: 1 }, { t: "Est. margin", r: 1 }, { t: "Avg days to pay", r: 1 }, { t: "Open A/R", r: 1 }], rows);
  },
  crews(s) {
    const mx = Math.max(...s.rows.map((r) => r.spend));
    const rows = s.rows.map((r) => [`<b>${esc(r.name)}</b>${r.in_app ? "" : ' <small class="rc-faint">(not a crew in the app)</small>'}`, `${miniBar(r.spend, mx)} ${money(r.spend)}`, num(r.jobs), money(r.per_job),
      r.open_sched == null ? '<span class="rc-faint">n/a</span>' : money(r.open_sched), r.open_paid == null ? '<span class="rc-faint">n/a</span>' : money(r.open_paid),
      r.ahead ? `<span class="rc-warn">${money(r.ahead)}</span>` : '<span class="rc-faint">none</span>']);
    return table([{ t: "Crew company" }, { t: "2026 contract labor" }, { t: "Jobs", r: 1 }, { t: "Per job", r: 1 }, { t: "Open jobs: scheduled", r: 1 }, { t: "Open jobs: paid", r: 1 }, { t: "Paid ahead", r: 1 }], rows) + note(s.note);
  },
  found(s) {
    return `<div class="rc-found">${s.items.map((it) => `<div class="rc-fi"><div class="rc-fa${it.amt != null && it.amt < 0 ? " neg" : ""}">${it.amt != null ? full$(it.amt) : it.n != null ? num(it.n) : "Fixed"}</div>
      <div><div class="rc-ct">${esc(it.what)}</div><div class="rc-cd">${esc(it.detail)}</div></div><div class="rc-fw"><span>${esc(it.when)}</span>${openA(it.href)}</div></div>`).join("")}</div>`;
  },
  working(s) { return cards(s.items, 3); },
  improve(s) {
    return `<div class="rc-cards c5">${s.items.map((it) => `<div class="rc-card${it.new ? " rc-newcard" : ""}">${it.new ? `<div class="rc-cn new">New in 2027</div>` : `<div class="rc-cn${it.n ? " bad" : ""}">${num(it.n)}${it.amt ? `<small>${money(it.amt)}</small>` : ""}</div>`}
      <div class="rc-ct">${esc(it.t)}</div><div class="rc-cd">${esc(it.d)}</div>${openA(it.href)}</div>`).join("")}</div>`;
  },
  kpis(s) {
    return table([{ t: "KPI (monthly)" }, { t: "2026 baseline", r: 1 }, { t: "2027 goal" }, { t: "Where it's tracked" }],
      s.rows.map((r) => [`<b>${esc(r.kpi)}</b>`, `<b class="rc-base-v">${esc(r.base)}</b>`, esc(r.goal), openA(r.href, r.where || "Open")]), { cls: "rc-kpi" });
  },
  standards(s) { return cards(s.items, 3); },
  money(s) { return cards(s.items, 2); },
  people(s) { return cards(s.items, 2); },
  tech(s) { return cards(s.items, 2); },
  decisions(s) {
    return `<ol class="rc-dec">${s.items.map((it) => `<li><b>${esc(it.t)}</b><span>${esc(it.d)}</span><i class="rc-box" aria-hidden="true"></i></li>`).join("")}</ol>`;
  },
};

function slideHtml(s, D, i, n) {
  const body = s.blocks ? blocks(s) : (R[s.key] || (() => ""))(s, D);
  if (s.key === "title") return `<section class="rc-slide rc-s-title" data-i="${i}" aria-label="Slide ${i + 1}">${body}<div class="rc-pn">${i + 1} / ${n}</div></section>`;
  return `<section class="rc-slide" data-i="${i}" aria-label="Slide ${i + 1}: ${esc(s.title)}">
    <header class="rc-hd"><h2>${esc(s.title)}</h2>${s.prelim ? tag() : ""}</header>
    ${s.headline ? `<p class="rc-head">${esc(s.headline)}</p>` : ""}
    <div class="rc-body">${body}</div>
    <footer class="rc-ft"><div class="rc-src">${s.source ? `Source: ${esc(s.source)}` : ""}</div>${links(s.links)}<div class="rc-pn">${i + 1} / ${n}</div></footer>
  </section>`;
}

export async function recapPage(routeFn) {
  setShell({ title: TITLE, subtitle: "Live from the app's data: present it, or print it to PDF (one slide per page).", bodyHtml: `<div id="rc" class="rc"><div class="card p-6 text-sm text-black/45">Building the recap from the app's data…</div></div>`, routeFn });
  const root = document.getElementById("rc");
  const me = getMe();
  if (me && me.role !== "admin") {
    root.innerHTML = `<div class="card p-6 text-sm">The 2026 recap is for administrators.</div>`;
    return;
  }
  const hp = new URLSearchParams(location.hash.split("?")[1] || "");
  let cur = Math.max(0, (parseInt(hp.get("s"), 10) || 1) - 1);
  let D;

  let polls = 0, pollT = null;
  async function load(fresh) {
    try {
      D = await api(`/recap/2026${fresh ? "?fresh=1" : ""}`);
    } catch (e) {
      root.innerHTML = `<div class="card p-6 text-sm">Couldn't build the recap: ${esc(e.message || e)}</div>`;
      return;
    }
    render();
    polls = 0;
    if (D.cache && D.cache.refreshing) poll();
  }
  // 12/17: the page always opens from the saved copy; while it's being rebuilt, check back
  // quietly and swap the new numbers in (same slide) when they're ready.
  function poll() {
    clearTimeout(pollT);
    pollT = setTimeout(async () => {
      if (!document.body.contains(root)) return;
      let N;
      try { N = await api("/recap/2026"); } catch { return; }
      if (N.as_of !== D.as_of) { D = N; render(); return; }
      if (N.cache && N.cache.refreshing && ++polls < 40) poll();
      else { D = N; render(); }
    }, 8000);
  }

  function render() {
    const S = D.slides, n = S.length;
    cur = Math.min(cur, n - 1);
    root.innerHTML = `
      <div class="rc-toolbar rc-noprint">
        <button type="button" class="pd-btn" id="rcPrev" aria-label="Previous slide">← Prev</button>
        <select id="rcMenu" class="input rc-menu" aria-label="Jump to slide">${S.map((s, i) => `<option value="${i}">${i + 1}. ${esc(s.title)}</option>`).join("")}</select>
        <button type="button" class="pd-btn" id="rcNext" aria-label="Next slide">Next →</button>
        <span class="rc-count" id="rcCount"></span>
        <span class="rc-sp"></span>
        <span class="rc-asof-s">Numbers as of ${esc(new Date(D.as_of).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}</span>
        <button type="button" class="pd-btn" id="rcFresh" title="Rebuild every number from the app's data; the slides update by themselves when it's done"${D.cache && D.cache.refreshing ? " disabled" : ""}>${D.cache && D.cache.refreshing ? "Updating… numbers will refresh" : "Refresh data"}</button>
        <button type="button" class="pd-btn" id="rcFull" title="Present full screen (Esc to leave)">Full screen</button>
        <button type="button" class="pd-btn" id="rcPrint" title="Print or save as PDF: one slide per page">Print / PDF</button>
      </div>
      <div class="rc-stage" id="rcStage">${S.map((s, i) => slideHtml(s, D, i, n)).join("")}
        <div class="rc-fsnav rc-noprint"><button type="button" class="rc-fsb" id="rcFsPrev" aria-label="Previous slide">‹</button><button type="button" class="rc-fsb" id="rcFsNext" aria-label="Next slide">›</button></div>
      </div>`;
    const go = (i) => {
      cur = Math.max(0, Math.min(n - 1, i));
      root.querySelectorAll(".rc-slide").forEach((el) => el.classList.toggle("on", +el.dataset.i === cur));
      root.querySelector("#rcMenu").value = String(cur);
      root.querySelector("#rcCount").textContent = `Slide ${cur + 1} of ${n}`;
      root.querySelector("#rcPrev").disabled = cur === 0;
      root.querySelector("#rcNext").disabled = cur === n - 1;
      history.replaceState(null, "", `${location.pathname}#/recap?s=${cur + 1}`);
    };
    root.querySelector("#rcPrev").onclick = () => go(cur - 1);
    root.querySelector("#rcNext").onclick = () => go(cur + 1);
    root.querySelector("#rcFsPrev").onclick = () => go(cur - 1);
    root.querySelector("#rcFsNext").onclick = () => go(cur + 1);
    root.querySelector("#rcMenu").onchange = (e) => go(+e.target.value);
    root.querySelector("#rcPrint").onclick = () => window.print();
    root.querySelector("#rcFresh").onclick = async (e) => { e.target.disabled = true; e.target.textContent = "Updating… numbers will refresh"; await load(true); };
    root.querySelector("#rcFull").onclick = () => {
      const st = root.querySelector("#rcStage");
      if (document.fullscreenElement) document.exitFullscreen();
      else if (st.requestFullscreen) st.requestFullscreen().catch(() => {});
    };
    if (keyHandler) document.removeEventListener("keydown", keyHandler);
    keyHandler = (e) => {
      if (!document.body.contains(root)) { document.removeEventListener("keydown", keyHandler); keyHandler = null; return; }
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (["ArrowRight", "PageDown"].includes(e.key)) { e.preventDefault(); go(cur + 1); }
      else if (["ArrowLeft", "PageUp"].includes(e.key)) { e.preventDefault(); go(cur - 1); }
      else if (e.key === "Home") { e.preventDefault(); go(0); }
      else if (e.key === "End") { e.preventDefault(); go(n - 1); }
    };
    document.addEventListener("keydown", keyHandler);
    go(cur);
  }

  await load(false);
}
