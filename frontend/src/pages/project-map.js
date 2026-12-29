// Project map (#/map, 12/29, owner): every project as a point on a full-screen map.
//
//   left panel    Filters (search, stage, timeline, PM, crew, customer, state, contract
//                 value) and Jobs (the same jobs as a list, plus the ones with no location)
//   map           a pin per job, coloured by stage and sized by contract value; pins
//                 close together share a ring that shows the mix. Click for the job's card.
//   the address   filters live in the URL (#/map?pm=…), so a view can be shared
//
// Data: GET /api/pm/map (backend/app/pm/map.py): the All projects list's stages and values.
// Pins are placed on our own server at the street address (backend/app/pm/streets.py), or the ZIP
// code or city when that isn't found (dashed pins); no address goes to a map service.
// The street map comes from OpenStreetMap; under it are state outlines from the app itself, so
// the map still works when street tiles don't load. Leaflet is in src/vendor/leaflet.
// The styles are in project-map-css.js.
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { STAGES } from "./projects-portfolio.js";
import { CSS } from "./project-map-css.js";

const OPEN = ["setup", "ready", "in_progress", "ready_closeout", "closing", "on_hold"];
const SC = Object.fromEntries(STAGES.map(([k, l, c]) => [k, { l, c }]));
const stageOf = (j) => (j.status === "billing" || j.status === "history" ? "qb" : j.status);
const m$ = (v) => { v = Math.round(v || 0); return v >= 1e6 ? `$${(v / 1e6).toFixed(v >= 1e7 ? 1 : 2)}M` : v >= 1e4 ? `$${Math.round(v / 1e3)}K` : `$${v.toLocaleString("en-US")}`; };
const full$ = (v) => `$${Math.round(v || 0).toLocaleString("en-US")}`;
const fd = (s) => (s ? `${s.slice(5, 7)}/${s.slice(8, 10)}/${s.slice(2, 4)}` : "");
const addDays = (s, n) => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const PICKS = [["now", "On site now"], ["start30", "Starting in 30 days"], ["end14", "Finishing in 14 days"]];
const VALS = [["", "25000", "Under $25K"], ["25000", "100000", "$25K to $100K"], ["100000", "500000", "$100K to $500K"], ["500000", "", "Over $500K"]];
const FACETS = [["pm", "PM"], ["crew", "Crew"], ["cust", "Customer"], ["st", "State"]];
const NONE = "(none)";

let DATA = null, dataAt = 0, P = null;   // P = the page while it's open (map, layers, state)

// ── filters <-> URL ─────────────────────────────────────────────────────────
const blank = () => ({ q: "", stage: [...OPEN], pick: "", from: "", to: "", pm: [], crew: [], cust: [], st: [], min: "", max: "" });
const isOpenSet = (a) => a.length === OPEN.length && OPEN.every((k) => a.includes(k));
function readUrl() {
  const p = new URLSearchParams(location.hash.split("?")[1] || ""), f = blank();
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : "");
  const num = (v) => (/^\d+$/.test(v || "") ? v : "");
  f.q = p.get("q") || "";
  if (p.get("stage") === "all") f.stage = STAGES.map((s) => s[0]);
  else if (p.has("stage")) f.stage = p.get("stage").split(",").filter((k) => SC[k]);
  f.pick = PICKS.some(([k]) => k === p.get("when")) ? p.get("when") : "";
  f.from = day(p.get("from")); f.to = day(p.get("to"));
  for (const [k] of FACETS) f[k] = p.getAll(k);
  f.min = num(p.get("min")); f.max = num(p.get("max"));
  return f;
}
function writeUrl() {
  const f = P.f, p = new URLSearchParams();
  if (f.q) p.set("q", f.q);
  if (!isOpenSet(f.stage)) p.set("stage", f.stage.length === STAGES.length ? "all" : f.stage.join(","));
  if (f.pick) p.set("when", f.pick);
  if (f.from) p.set("from", f.from);
  if (f.to) p.set("to", f.to);
  for (const [k] of FACETS) f[k].forEach((v) => p.append(k, v));
  if (f.min) p.set("min", f.min);
  if (f.max) p.set("max", f.max);
  const s = p.toString();
  history.replaceState(null, "", `#/map${s ? `?${s}` : ""}`);
}

// ── which jobs match ────────────────────────────────────────────────────────
const vals = (j, k) => (k === "pm" ? (j.pms || [NONE]) : k === "crew" ? (j.crews || [NONE]) : k === "cust" ? [j.cust || NONE] : [j.st || NONE]);
const T = {
  q: (j, f) => !f.q || f.q.toLowerCase().split(/\s+/).every((w) => j.hay.includes(w)),
  stage: (j, f) => f.stage.includes(stageOf(j)),
  when: (j, f) => {
    const t = DATA.today;
    // The dashboard's "On site now": started, and not past its last day (a gap between two
    // visits still counts). The stage "On site" also has jobs with a line left undated.
    if (f.pick === "now") return stageOf(j) === "in_progress" && !!j.s && j.s <= t && !!j.e && j.e >= t;
    if (f.pick === "start30") return !!j.s && j.s > t && j.s <= addDays(t, 30);
    if (f.pick === "end14") return !!j.e && j.e >= t && j.e <= addDays(t, 14) && j.s <= t;
    if (!f.from && !f.to) return true;
    return (j.r || []).some(([a, b]) => (!f.to || a <= f.to) && (!f.from || b >= f.from));
  },
  val: (j, f) => (!f.min || (j.val || 0) >= +f.min) && (!f.max || (j.val || 0) <= +f.max),
};
for (const [k] of FACETS) T[k] = (j, f) => !f[k].length || vals(j, k).some((v) => f[k].includes(v));
const match = (skip) => DATA.jobs.filter((j) => Object.keys(T).every((k) => k === skip || T[k](j, P.f)));

const noneOf = (l) => `No ${l === "PM" ? "PM" : l.toLowerCase()}`;
function activeChips() {
  const f = P.f, out = [];
  if (f.q) out.push(["q", "", `“${f.q}”`]);
  if (!isOpenSet(f.stage)) out.push(["stage", "", f.stage.length === STAGES.length ? "Every stage" : f.stage.length ? f.stage.map((k) => SC[k].l).join(", ") : "No stage picked"]);
  if (f.pick) out.push(["pick", "", PICKS.find(([k]) => k === f.pick)[1]]);
  if (f.from || f.to) out.push(["dates", "", f.from && f.to ? `On site ${fd(f.from)} to ${fd(f.to)}` : f.from ? `On site from ${fd(f.from)}` : `On site until ${fd(f.to)}`]);
  for (const [k, l] of FACETS) f[k].forEach((v) => out.push([k, v, v === NONE ? noneOf(l) : v]));
  if (f.min || f.max) out.push(["val", "", f.min && f.max ? `${m$(f.min)} to ${m$(f.max)}` : f.min ? `Over ${m$(f.min)}` : `Under ${m$(f.max)}`]);
  return out;
}
function clear(k, v) {
  const f = P.f, b = blank();
  if (k === "dates") { f.from = ""; f.to = ""; } else if (k === "val") { f.min = ""; f.max = ""; }
  else if (Array.isArray(f[k]) && k !== "stage") f[k] = f[k].filter((x) => x !== v);
  else f[k] = b[k];
}

// ── map library, loaded the first time the page opens ───────────────────────
let libs = null;
const script = (src) => new Promise((ok, no) => {
  const s = document.createElement("script");
  s.src = src; s.onload = ok; s.onerror = () => no(new Error("The map couldn't load. Reload the page."));
  document.head.appendChild(s);
});
function loadLibs() {
  libs ||= (async () => {
    if (!document.getElementById("leafletCss")) {
      const l = Object.assign(document.createElement("link"), { id: "leafletCss", rel: "stylesheet", href: "/vendor/leaflet/leaflet.css" });
      await new Promise((ok) => { l.onload = l.onerror = ok; document.head.appendChild(l); });
    }
    if (!window.L) await script("/vendor/leaflet/leaflet.js");
    if (!window.L.markerClusterGroup) await script("/vendor/leaflet/leaflet.markercluster.js");
  })().catch((e) => { libs = null; throw e; });
  return libs;
}
let STATES = null;
async function stateOutlines() {      // TopoJSON -> GeoJSON (only what this file needs)
  if (STATES) return STATES;
  const t = await fetch("/vendor/us-states/states.json").then((r) => r.json());
  const [kx, ky] = t.transform.scale, [dx, dy] = t.transform.translate;
  const arcs = t.arcs.map((a) => { let x = 0, y = 0; return a.map(([p, q]) => [(x += p) * kx + dx, (y += q) * ky + dy]); });
  const ring = (ix) => ix.flatMap((i, n) => { const a = i < 0 ? arcs[~i].slice().reverse() : arcs[i]; return n ? a.slice(1) : a; });
  STATES = { type: "FeatureCollection", features: t.objects.states.geometries.map((g) => ({
    type: "Feature", properties: g.properties,
    geometry: { type: "MultiPolygon", coordinates: (g.type === "Polygon" ? [g.arcs] : g.arcs || []).map((p) => p.map(ring)) } })) };
  return STATES;
}

// ── page ────────────────────────────────────────────────────────────────────
export async function projectMapPage(routeFn) {
  leave();
  setShell({ title: "Project map", subtitle: "", routeFn, bodyHtml: `<style>${CSS}</style><div class="pmap" id="pmap"><div class="pjm-load" role="status">Loading the map…</div></div>` });
  const root = document.getElementById("pmap");
  P = { root, f: readUrl(), tab: "filters", panel: innerWidth >= 1024, sort: "val", inView: false, base: store("base") || "streets",
    openF: new Set(["when", "pm"]), fq: {}, full: false, off: [] };
  const me = P;
  document.documentElement.classList.add("pmap-on");
  fit();
  try {
    if (!DATA || Date.now() - dataAt > 60000) { DATA = prep(await api("/pm/map")); dataAt = Date.now(); }
    await loadLibs();
  } catch (e) {
    if (P === me) root.innerHTML = `<div class="pjm-load"><div class="card p-5 text-sm text-red-700">${esc(e?.message || "Couldn't load the map.")}</div></div>`;
    return;
  }
  if (P !== me || !root.isConnected) return;   // moved on while it loaded
  root.innerHTML = frame();
  startMap();
  wire();
  draw(true);
}
// Leaving by any route: take the map down.
window.addEventListener("hashchange", () => { if (P && location.hash.split("?")[0] !== "#/map") leave(); });

function prep(d) {
  const at = {};
  for (const j of d.jobs) {
    j.hay = `${j.name} ${j.cust || ""} ${j.addr || ""}`.toLowerCase();
    if (j.lat == null) continue;
    // Jobs at one address or in one ZIP share a point: fan them out around it (about 45 yards
    // apart at an address, a mile in a ZIP) so each one can be clicked. Same spot every time.
    const near = j.by === "address" || j.by === "street";
    const k = `${j.lat},${j.lon}`, i = (at[k] = (at[k] ?? -1) + 1), r = (near ? 0.0004 : 0.016) * Math.sqrt(i), a = i * 2.4;
    j.ll = [j.lat + r * Math.sin(a), j.lon + (r * Math.cos(a)) / Math.cos((j.lat * Math.PI) / 180)];
  }
  return d;
}
function store(k, v) {
  try { if (v === undefined) return localStorage.getItem(`opi_map_${k}`); localStorage.setItem(`opi_map_${k}`, v); } catch (_) { /* private window */ }
  return null;
}

// Fill the window beside the menu and under the top bar (above the phone's bottom menu).
function fit() {
  if (!P) return;
  const h = (id, k) => { const e = document.getElementById(id); if (!e || getComputedStyle(e).display === "none") return 0; const r = e.getBoundingClientRect(); return r.width ? r[k] : 0; };
  const s = P.root.style, full = P.full;
  s.top = full ? "0" : `${Math.max(0, h("topBar", "bottom"))}px`;
  s.left = full ? "0" : `${Math.max(0, h("sidebar", "right"))}px`;
  s.bottom = full ? "0" : `${h("mobileNav", "height")}px`;
  P.map?.invalidateSize({ animate: false });
}
function leave() {
  if (!P) return;
  P.off.forEach((x) => x());
  try { P.map?.remove(); } catch (_) { /* already gone */ }
  document.documentElement.classList.remove("pmap-on");
  P = null;
}

const icon = (d) => `<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const I = {
  filter: '<path d="M22 3H2l8 9.46V19l4 2v-8.54L22 3z"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  x: '<path d="M18 6L6 18M6 6l12 12"/>',
  fit: '<path d="M8 3H5a2 2 0 00-2 2v3M16 3h3a2 2 0 012 2v3M8 21H5a2 2 0 01-2-2v-3M16 21h3a2 2 0 002-2v-3"/><circle cx="12" cy="12" r="2"/>',
  full: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
};

function frame() {
  return `
  <aside class="pjm-panel" id="pmPanel" aria-label="Filters and jobs">
    <div class="pjm-ptop">
      <div class="tabs card pjm-tabs" role="tablist"><button type="button" role="tab" class="tab" data-ptab="filters">Filters</button><button type="button" role="tab" class="tab" data-ptab="jobs">Jobs <span class="tab-n" id="pmN"></span></button></div>
      <button type="button" class="pjm-ib" id="pmFold" title="Hide this panel" aria-label="Hide this panel">${icon(I.x)}</button>
    </div>
    <div class="pjm-body" id="pmFilters"></div>
    <div class="pjm-body" id="pmJobs" hidden></div>
  </aside>
  <div class="pjm-map">
    <div id="pmLeaf" aria-label="Map of projects"></div>
    <div class="pjm-over">
      <div class="pjm-btns"><button type="button" class="pjm-b" data-open="filters">${icon(I.filter)}Filters<span id="pmFn"></span></button><button type="button" class="pjm-b" data-open="jobs">${icon(I.list)}Jobs</button></div>
      <div class="pjm-sum" id="pmSum" aria-live="polite"></div>
      <div class="pjm-chips" id="pmChips"></div>
    </div>
    <div class="pjm-tools">
      <button type="button" class="pjm-ib" id="pmFull" title="Full screen" aria-label="Full screen" aria-pressed="false">${icon(I.full)}</button>
      <button type="button" class="pjm-ib" id="pmFit" title="Zoom to fit every job shown" aria-label="Zoom to fit every job shown">${icon(I.fit)}</button>
    </div>
    <div class="pjm-note" id="pmNote" hidden role="status"></div>
    <details class="pjm-legend" id="pmLegend" ${innerWidth >= 1024 && store("legend") !== "0" ? "open" : ""}><summary>Legend</summary><div id="pmLeg"></div></details>
  </div>`;
}

// ── drawing ─────────────────────────────────────────────────────────────────
function draw(first = false, refit = true) {
  P.jobs = match();
  writeUrl();
  drawTop();
  drawFilters();
  drawPanel();
  drawPins();
  if (refit) fitPins(first);
  drawJobs();
}
function drawPanel() {
  const { root } = P;
  root.classList.toggle("has-panel", P.panel);
  root.querySelectorAll("[data-ptab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.ptab === P.tab)));
  root.querySelectorAll(".pjm-btns [data-open]").forEach((b) => b.setAttribute("aria-expanded", String(P.panel && b.dataset.open === P.tab)));
  root.querySelector("#pmFilters").hidden = P.tab !== "filters";
  root.querySelector("#pmJobs").hidden = P.tab !== "jobs";
}
function drawTop() {
  const J = P.jobs, ch = activeChips(), $ = (s) => P.root.querySelector(s), off = J.filter((j) => !j.ll).length;
  $("#pmSum").innerHTML = `<b>${J.length.toLocaleString()} job${J.length === 1 ? "" : "s"}</b><span>${m$(J.reduce((s, j) => s + (j.val || 0), 0))} contract value</span>${off ? `<button type="button" class="pjm-link" data-open="jobs">${off} not on the map</button>` : ""}`;
  $("#pmN").textContent = J.length;
  $("#pmFn").textContent = ch.length ? ` ${ch.length}` : "";
  $("#pmChips").innerHTML = ch.map(([k, v, l]) => `<button type="button" class="pjm-chip" data-clear="${esc(k)}" data-v="${esc(v)}" title="Remove this filter"><span>${esc(l)}</span>${icon(I.x)}</button>`).join("")
    + (ch.length ? `<button type="button" class="pjm-chip reset" data-reset>Reset</button>` : "");
  const by = {};
  J.forEach((j) => { by[stageOf(j)] = (by[stageOf(j)] || 0) + 1; });
  $("#pmLeg").innerHTML = STAGES.filter(([k]) => by[k]).map(([k, l, c]) => `<div><i style="--c:${c}"></i>${esc(l)}<b>${by[k]}</b></div>`).join("")
    + `<div class="s"><i class="soft"></i>Approximate spot<b>${J.filter((j) => j.ll && j.by !== "address").length}</b></div><p>A bigger pin is a bigger contract. Solid pins are at the street address, dashed ones are near it.</p>`;
}

function drawFilters() {
  const f = P.f, box = P.root.querySelector("#pmFilters");
  const act = document.activeElement, keep = act && box.contains(act) ? act.dataset.fk : null;
  const caret = keep && "selectionStart" in act ? act.selectionStart : null, top = box.scrollTop;
  const byStage = {};
  match("stage").forEach((j) => { byStage[stageOf(j)] = (byStage[stageOf(j)] || 0) + 1; });
  const sec = (k, l, on, body) => `<details class="pjm-f" data-sec="${k}" ${P.openF.has(k) || on ? "open" : ""}><summary>${l}${on ? `<span class="on">${on === true ? "on" : on}</span>` : ""}</summary>${body}</details>`;
  const facet = ([k, l]) => {
    const n = {};
    match(k).forEach((j) => vals(j, k).forEach((v) => { n[v] = (n[v] || 0) + 1; }));
    f[k].forEach((v) => { n[v] ||= 0; });
    const q = (P.fq[k] || "").toLowerCase();
    let L = Object.entries(n).sort((a, b) => f[k].includes(b[0]) - f[k].includes(a[0]) || (a[0] === NONE) - (b[0] === NONE) || b[1] - a[1] || a[0].localeCompare(b[0]));
    const total = L.length;
    if (q) L = L.filter(([v]) => v.toLowerCase().includes(q));
    const more = L.length - 40;
    L = L.slice(0, 40);
    return sec(k, l, f[k].length, `
      ${total > 10 ? `<input class="input pjm-in" type="search" data-fk="fq-${k}" data-fq="${k}" placeholder="Find a ${l === "PM" ? "PM" : l.toLowerCase()}" aria-label="Find a ${l === "PM" ? "PM" : l.toLowerCase()}" value="${esc(P.fq[k] || "")}">` : ""}
      <div class="pjm-opts">${L.map(([v, c]) => `<label class="${c ? "" : "z"}"><input type="checkbox" data-fk="${k}-${esc(v)}" data-facet="${k}" value="${esc(v)}" ${f[k].includes(v) ? "checked" : ""}><span>${v === NONE ? noneOf(l) : esc(v)}</span><em>${c}</em></label>`).join("") || `<p class="pjm-h">Nothing matches.</p>`}
      ${more > 0 ? `<p class="pjm-h">${more} more: type to find one.</p>` : ""}</div>`);
  };
  box.innerHTML = `
    <div class="pjm-f0"><input class="input pjm-in" type="search" id="pmQ" data-fk="q" placeholder="Search job, customer or address" aria-label="Search job, customer or address" value="${esc(f.q)}"></div>
    <fieldset class="pjm-f0"><legend>Stage</legend>
      <div class="pjm-pre"><button type="button" data-stages="open" aria-pressed="${isOpenSet(f.stage)}">All open</button><button type="button" data-stages="all" aria-pressed="${f.stage.length === STAGES.length}">Every project</button></div>
      <div class="pjm-opts">${STAGES.map(([k, l, c, t]) => `<label title="${esc(t)}" class="${byStage[k] ? "" : "z"}"><input type="checkbox" data-fk="s-${k}" data-stage="${k}" ${f.stage.includes(k) ? "checked" : ""}><i style="--c:${c}"></i><span>${esc(l)}</span><em>${byStage[k] || 0}</em></label>`).join("")}</div></fieldset>
    ${hiddenNote()}
    ${sec("when", "Timeline", !!(f.pick || f.from || f.to), `
      <div class="pjm-pre">${PICKS.map(([k, l]) => `<button type="button" data-pick="${k}" aria-pressed="${f.pick === k}">${l}</button>`).join("")}</div>
      <div class="pjm-two"><label>On site from<input class="input pjm-in" type="date" data-fk="from" data-date="from" value="${f.from}"></label><label>to<input class="input pjm-in" type="date" data-fk="to" data-date="to" value="${f.to}"></label></div>
      <p class="pjm-h">Shows jobs with work scheduled on any day between the two dates, overage included.</p>`)}
    ${FACETS.map(facet).join("")}
    ${sec("val", "Contract value", !!(f.min || f.max), `
      <div class="pjm-pre">${VALS.map(([a, b, l]) => `<button type="button" data-val="${a},${b}" aria-pressed="${f.min === a && f.max === b}">${l}</button>`).join("")}</div>
      <div class="pjm-two"><label>From<input class="input pjm-in" inputmode="numeric" data-fk="min" data-money="min" placeholder="$0" value="${f.min ? full$(+f.min) : ""}"></label><label>to<input class="input pjm-in" inputmode="numeric" data-fk="max" data-money="max" placeholder="Any" value="${f.max ? full$(+f.max) : ""}"></label></div>`)}
    <p class="pjm-h">Same data as the Projects Dashboard. <button type="button" class="pjm-link" id="pmRefresh">Refresh now</button></p>`;
  box.scrollTop = top;
  const e = keep && [...box.querySelectorAll("[data-fk]")].find((x) => x.dataset.fk === keep);
  if (e) { e.focus({ preventScroll: true }); try { if (caret != null) e.setSelectionRange(caret, caret); } catch (_) { /* not a text box */ } }
}
// The page opens on open jobs, which would puzzle someone looking for last year's work.
function hiddenNote() {
  if (P.f.stage.length === STAGES.length || P.f.pick === "now" || !activeChips().some(([k]) => k !== "stage")) return "";
  const n = match("stage").length - P.jobs.length;
  return n > 0 ? `<p class="pjm-hid">${n} more job${n === 1 ? "" : "s"} match in other stages. <button type="button" class="pjm-link" data-stages="all">Show every stage</button></p>` : "";
}

const size = (v) => Math.round(14 + 16 * Math.min(1, Math.sqrt((v || 0) / 1e6)));
function drawPins() {
  const L = window.L;
  P.pins = {};
  P.cluster.clearLayers();
  P.cluster.addLayers(P.jobs.filter((j) => j.ll).map((j) => {
    const n = size(j.val), s = SC[stageOf(j)];
    const m = L.marker(j.ll, { title: j.name, alt: `${j.name}, ${s.l}`, riseOnHover: true, zIndexOffset: 60 - n,
      icon: L.divIcon({ className: "pjm-pin", iconSize: [n, n], html: `<i class="${j.by === "address" ? "" : "soft"}" style="--c:${s.c}"></i>` }) });
    m.job = j;
    P.pins[j.id] = m;
    return m.bindPopup(() => card(j), { minWidth: 250, maxWidth: 300, className: "pjm-pop", autoPanPaddingTopLeft: [12, innerWidth < 1024 ? 104 : 64], autoPanPaddingBottomRight: [56, 12] });
  }));
}
const gmap = (a) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(a)}`;
function card(j) {
  const s = SC[stageOf(j)], who = (a, n) => (a ? a.map(esc).join(", ") : `<span class="mut">${n}</span>`);
  const pin = { address: "The pin is at the street address, worked out along the block, so it can be a few buildings off.",
    street: "<b>Approximate.</b> The pin is on this street, but the building number isn't in the street data.",
    zip: "<b>Approximate.</b> The street isn't in the street data, so the pin is the middle of the ZIP code.",
    city: "<b>Approximate.</b> No usable street or ZIP code on the estimate: the pin is the middle of the city.",
    name: "<b>Approximate.</b> No address on the estimates: the pin is the city in the job's name." }[j.by] || "";
  return `<div class="pjm-card">
    <span class="pjm-stg" style="--c:${s.c}" title="${esc(j.why || "")}">${esc(s.l)}</span>
    <h3>${esc(j.name)}</h3>
    <p class="cu">${esc(j.cust || "")}</p>
    ${j.addr ? `<p class="ad">${esc(j.addr)}${(j.more || []).map((a) => `<br><span class="mut">Also:</span> <a href="${gmap(a)}" target="_blank" rel="noopener noreferrer">${esc(a)}</a>`).join("")}</p>` : ""}
    <dl><dt>Contract</dt><dd><b>${full$(j.val)}</b></dd>
      <dt>Dates</dt><dd>${j.s ? `${fd(j.s)} to ${fd(j.e)}` : `<span class="mut">No dates yet</span>`}</dd>
      <dt>PM</dt><dd>${who(j.pms, "No PM yet")}</dd><dt>Crew</dt><dd>${who(j.crews, "No crew yet")}</dd></dl>
    ${j.warn ? `<p class="w">Check the address. ${esc(j.warn)}</p>` : ""}<p class="mut sm">${pin}</p>
    <div class="ac"><a class="p" href="#/pm/project/${encodeURIComponent(j.id)}">Open the job</a>${j.addr ? `<a href="${gmap(j.addr)}" target="_blank" rel="noopener noreferrer">Google Maps</a>` : ""}</div></div>`;
}

function drawJobs() {
  const box = P.root.querySelector("#pmJobs"), b = P.map.getBounds(), top = box.scrollTop, LIM = 250;
  const on = P.jobs.filter((j) => j.ll), seen = P.inView ? on.filter((j) => b.contains(j.ll)) : on;
  const S = { val: (x, y) => (y.val || 0) - (x.val || 0), s: (x, y) => (x.s || "9999").localeCompare(y.s || "9999"), name: (x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }) };
  const L = seen.slice().sort(S[P.sort]), lost = P.jobs.filter((j) => !j.ll), chk = P.jobs.filter((j) => j.warn || j.by === "name");
  const row = (j) => {
    const s = SC[stageOf(j)];
    const t = `<i style="--c:${s.c}" title="${esc(s.l)}"></i><span class="t"><b>${esc(j.name)}</b><small>${[s.l, j.pms ? j.pms[0] : "no PM", j.s ? `${fd(j.s)} to ${fd(j.e)}` : "no dates"].map(esc).join(" · ")}</small></span><span class="v">${m$(j.val)}</span>`;
    return j.ll ? `<button type="button" class="pjm-row" data-go="${esc(j.id)}">${t}</button>` : `<a class="pjm-row" href="#/pm/project/${encodeURIComponent(j.id)}">${t}</a>`;
  };
  box.innerHTML = `<div class="pjm-lh"><label><input type="checkbox" id="pmView" ${P.inView ? "checked" : ""}> Only what's on screen</label>
      <label>Sort <select class="input" id="pmSort"><option value="val">Value</option><option value="s">Start date</option><option value="name">Job</option></select></label></div>
    <p class="pjm-h">${L.length} job${L.length === 1 ? "" : "s"} · ${m$(L.reduce((s, j) => s + (j.val || 0), 0))}. Click one to find it on the map.</p>
    <div class="pjm-rows">${L.slice(0, LIM).map(row).join("") || `<p class="pjm-h">No jobs ${P.inView ? "on this part of the map" : "match these filters"}.</p>`}</div>
    ${L.length > LIM ? `<p class="pjm-h">The first ${LIM} are listed. Filter or zoom in to see the rest.</p>` : ""}
    ${lost.length ? `<h4>Not on the map (${lost.length})</h4><p class="pjm-h">No address on the estimates and no city in the job's name.</p><div class="pjm-rows">${lost.map(row).join("")}</div>` : ""}
    ${chk.length ? `<h4>Location to check (${chk.length})</h4><p class="pjm-h">No address on the accepted estimates, or one far from the city in the job's name.</p><div class="pjm-rows">${chk.map(row).join("")}</div>` : ""}`;
  box.querySelector("#pmSort").value = P.sort;
  box.scrollTop = top;
}

// ── the map itself ──────────────────────────────────────────────────────────
function startMap() {
  const L = window.L, calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const map = P.map = L.map(P.root.querySelector("#pmLeaf"), { zoomControl: false, minZoom: 3, maxZoom: 18, zoomSnap: 0.5, zoomAnimation: !calm, fadeAnimation: !calm, markerZoomAnimation: !calm }).setView([37.5, -96], 4);
  L.control.zoom({ position: "bottomright" }).addTo(map);
  map.attributionControl.setPrefix(false);
  // State outlines sit under the street map: they show through whenever tiles are missing.
  map.createPane("states").style.zIndex = 150;
  stateOutlines().then((g) => {
    if (!P || P.map !== map) return;
    L.geoJSON(g, { pane: "states", interactive: false, renderer: L.svg({ pane: "states", padding: 1 }), style: { color: "#94a3b8", weight: 1, fillColor: "#fff", fillOpacity: 1 } }).addTo(map);
    g.features.forEach((x) => {
      const big = x.geometry.coordinates.map((p) => p[0]).sort((p, q) => q.length - p.length)[0];
      if (!big) return;
      const xs = big.map((p) => p[0]), ys = big.map((p) => p[1]);
      L.marker([(Math.min(...ys) + Math.max(...ys)) / 2, (Math.min(...xs) + Math.max(...xs)) / 2], { pane: "states", interactive: false, keyboard: false,
        icon: L.divIcon({ className: `pjm-sn${Math.max(...xs) - Math.min(...xs) < 5 ? " sm" : ""}`, iconSize: [90, 14], html: esc(x.properties.name) }) }).addTo(map);
    });
  }).catch(() => {});
  P.tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, className: "pjm-tile",
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors' });
  let bad = 0, good = 0;
  P.tiles.on("tileload", () => { good++; if (good === 1) note(""); });
  P.tiles.on("tileerror", () => { bad++; if (bad >= 4 && !good) note("The street map didn't load, so this shows state outlines. The pins are still right."); });
  P.cluster = L.markerClusterGroup({ maxClusterRadius: (z) => (z < 11 ? 46 : 26), disableClusteringAtZoom: 16, showCoverageOnHover: false, spiderfyOnMaxZoom: false, animate: !calm, iconCreateFunction: ring }).addTo(map);
  const Base = L.Control.extend({ options: { position: "bottomright" }, onAdd() {
    const d = L.DomUtil.create("div", "pjm-base");
    d.innerHTML = [["streets", "Streets"], ["plain", "Plain"]].map(([k, l]) => `<button type="button" data-base="${k}">${l}</button>`).join("");
    return d;
  } });
  new Base().addTo(map);
  setBase(P.base);
  const near = () => P?.root.classList.toggle("near", map.getZoom() >= 6.5);   // small states' names need room
  map.on("zoomend", near);
  let t = null;
  map.on("moveend", () => { if (!P?.inView) return; clearTimeout(t); t = setTimeout(() => P && drawJobs(), 120); });
}
const note = (s) => { const n = P?.root.querySelector("#pmNote"); if (n) { n.textContent = s; n.hidden = !s; } };
function setBase(k) {
  P.base = k;
  store("base", k);
  if (k === "streets") P.tiles.addTo(P.map); else { P.tiles.remove(); note(""); }
  P.root.querySelectorAll("[data-base]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.base === k)));
}
// A group of pins: how many, in a ring split by stage.
function ring(c) {
  const by = {}, kids = c.getAllChildMarkers();
  kids.forEach((m) => { const k = stageOf(m.job); by[k] = (by[k] || 0) + 1; });
  let at = 0;
  const parts = STAGES.filter(([k]) => by[k]).map(([k, , col]) => { const a = at; at += (by[k] / kids.length) * 360; return `${col} ${a}deg ${at}deg`; }).join(",");
  const n = Math.round(30 + 7 * Math.log2(kids.length / 2 + 1));
  return window.L.divIcon({ className: "pjm-ring", iconSize: [n, n], html: `<span style="background:conic-gradient(${parts})"><b>${kids.length}</b></span>` });
}
function fitPins(first) {
  const L = P.jobs.filter((j) => j.ll).map((j) => j.ll);
  if (!L.length) return;
  const wide = P.root.clientWidth >= 1024;
  P.map.fitBounds(L, { paddingTopLeft: [30, wide ? 70 : 110], paddingBottomRight: [60, 40], maxZoom: 9, animate: !first });
}
function goTo(id) {
  const m = P.pins[id], map = P.map;
  if (!m) return;
  if (P.root.clientWidth < 1024) { P.panel = false; drawPanel(); }
  map.closePopup();
  const z = Math.max(map.getZoom(), m.job.by === "address" || m.job.by === "street" ? 16 : 12.5);
  const open = () => { if (P?.map !== map) return; if (m._icon) m.openPopup(); else P.cluster.zoomToShowLayer(m, () => m.openPopup()); };   // it may be inside a ring
  if (map.getZoom() === z && map.distance(map.getCenter(), m.getLatLng()) < 5) { open(); return; }
  map.once("moveend", () => setTimeout(open, 80));
  map.setView(m.getLatLng(), z);
}
function setFull(on) {
  P.full = on;
  P.root.classList.toggle("full", on);
  const b = P.root.querySelector("#pmFull");
  b.title = on ? "Leave full screen (Esc)" : "Full screen";
  b.setAttribute("aria-pressed", String(on));
  b.setAttribute("aria-label", b.title);
  fit();
}

function wire() {
  const { root } = P;
  const on = (el, ev, fn) => { el.addEventListener(ev, fn); P.off.push(() => el.removeEventListener(ev, fn)); };
  on(window, "resize", fit);
  const ro = new ResizeObserver(fit);
  ["sidebar", "topBar", "mobileNav"].forEach((id) => { const e = document.getElementById(id); if (e) ro.observe(e); });
  ro.observe(root.querySelector(".pjm-map"));
  P.off.push(() => ro.disconnect());

  on(document, "keydown", (ev) => {
    if (ev.key !== "Escape" || document.querySelector(".hp-modal,.driver-popover")) return;
    if (root.querySelector(".leaflet-popup")) return P.map.closePopup();
    if (P.panel && root.clientWidth < 1024) { P.panel = false; return drawPanel(); }
    if (P.full) setFull(false);
  });
  root.addEventListener("click", async (ev) => {
    const t = ev.target.closest("button");
    if (!t || !P) return;
    const f = P.f, d = t.dataset;
    if (d.ptab) { P.tab = d.ptab; return drawPanel(); }
    if (d.open) { const same = P.panel && P.tab === d.open && t.classList.contains("pjm-b"); P.tab = d.open; P.panel = !same; return drawPanel(); }
    if (t.id === "pmFold") { P.panel = false; drawPanel(); return root.querySelector(".pjm-btns [data-open]").focus(); }
    if (t.id === "pmFull") return setFull(!P.full);
    if (t.id === "pmFit") return fitPins();
    if (d.base) return setBase(d.base);
    if (d.go) return goTo(d.go);
    if ("reset" in d) { P.f = blank(); P.fq = {}; return draw(); }
    if (d.clear) { clear(d.clear, d.v); return draw(); }
    if (d.stages) { f.stage = d.stages === "all" ? STAGES.map((s) => s[0]) : [...OPEN]; return draw(); }
    if (d.pick) { f.pick = f.pick === d.pick ? "" : d.pick; f.from = f.to = ""; return draw(); }
    if (d.val != null) { const [a, b] = d.val.split(","), same = f.min === a && f.max === b; f.min = same ? "" : a; f.max = same ? "" : b; return draw(); }
    if (t.id === "pmRefresh") {
      t.disabled = true; t.textContent = "Refreshing…";
      try { DATA = prep(await api("/pm/map?fresh=1")); dataAt = Date.now(); if (P) draw(false, false); }
      catch (_) { t.disabled = false; t.textContent = "Couldn't refresh. Try again"; }
    }
  });
  let q = null;
  root.addEventListener("input", (ev) => {
    const t = ev.target;
    if (t.id === "pmQ") { clearTimeout(q); q = setTimeout(() => { if (!P) return; P.f.q = t.value.trim(); draw(); }, 250); }
    if (t.dataset.fq) { P.fq[t.dataset.fq] = t.value; P.openF.add(t.dataset.fq); drawFilters(); }
  });
  root.addEventListener("change", (ev) => {
    const t = ev.target, f = P.f, d = t.dataset;
    const flip = (a, v) => [...a.filter((x) => x !== v), ...(t.checked ? [v] : [])];
    if (d.stage) { const s = flip(f.stage, d.stage); f.stage = STAGES.map((x) => x[0]).filter((k) => s.includes(k)); }
    else if (d.facet) { f[d.facet] = flip(f[d.facet], t.value); P.openF.add(d.facet); }
    else if (d.date) { f[d.date] = t.value; f.pick = ""; if (f.from && f.to && f.from > f.to) [f.from, f.to] = [f.to, f.from]; }
    else if (d.money) {      // "250k", "$1.2M" and "250,000" all work
      const n = parseFloat(t.value.replace(/[$,\s]/g, "")), x = /k\s*$/i.test(t.value) ? 1e3 : /m\s*$/i.test(t.value) ? 1e6 : 1;
      f[d.money] = Number.isFinite(n) && n > 0 ? String(Math.round(n * x)) : "";
      if (f.min && f.max && +f.min > +f.max) [f.min, f.max] = [f.max, f.min];
    }
    else if (t.id === "pmView") { P.inView = t.checked; return drawJobs(); }
    else if (t.id === "pmSort") { P.sort = t.value; return drawJobs(); }
    else return;
    draw();
  });
  root.addEventListener("toggle", (ev) => {
    const t = ev.target;
    if (t.id === "pmLegend") store("legend", t.open ? "1" : "0");
    if (t.dataset?.sec && P) P.openF[t.open ? "add" : "delete"](t.dataset.sec);
  }, true);
  const hl = (ev, v) => { const r = ev.target.closest?.("[data-go]"); r && P?.pins[r.dataset.go]?.getElement?.()?.classList.toggle("hi", v); };
  root.addEventListener("mouseover", (ev) => hl(ev, true));
  root.addEventListener("mouseout", (ev) => hl(ev, false));
}
