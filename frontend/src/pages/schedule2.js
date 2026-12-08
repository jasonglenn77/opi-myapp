// Schedule2 (2026-12-04): the scheduling desk. Crew companies down the side, weeks
// across, every dated job as a bar, with a capacity strip per company (crews in
// use per week against how many crews it has). Won jobs with no dates wait in a
// side pane: set crew and dates in the place panel (a preview shows on the
// schedule as you go), take a suggested slot, or drag one onto a crew's row.
// Placing saves through Project Setup's own paths (POST /api/schedule2/place,
// backend/app/schedule2/routes.py), so Setup shows the dates, crew and PM steps
// done. Jobs that already have dates are changed in Project Setup.
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { toast } from "../utils/help.js";
import { projectLink } from "../utils/ui.js";

const DAY = 86400000;
const pd = (s) => { const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addD = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const days = (a, b) => Math.round((b - a) / DAY);
const money = (n) => n >= 1e6 ? "$" + (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? "$" + Math.round(n / 1e3) + "K" : "$" + Math.round(n || 0);
const md = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
const STATUS = { in_progress: "Running", not_started: "Not started", needs_attention: "Needs attention", completed: "Finished", canceled: "Canceled" };
const CHIP = { in_progress: "ch-g", not_started: "ch-i", needs_attention: "ch-w", completed: "ch-q", canceled: "ch-q" };
const FINISHED = ["completed", "canceled"];
const PREF = "opi_schedule2";

export async function schedule2Page(routeFn) {
  setShell({
    title: "Schedule2",
    subtitle: "Crews down the side, weeks across. Place won jobs with no dates from the side pane.",
    bodyHtml: `<div class="s2" id="s2"><div class="sempty" style="color:rgba(255,255,255,.6)">Loading the schedule…</div></div>`,
    routeFn,
  });
  let D;
  try { D = await api("/schedule2"); }
  catch (e) { document.getElementById("s2").innerHTML = `<div class="sempty" style="color:#fda4af">Couldn't load the schedule: ${esc(e?.message || e)}</div>`; return; }
  if (!document.getElementById("s2")) return;      // left the page while loading
  mount(D);
}

function mount(D) {
  const root = document.getElementById("s2");
  root.innerHTML = `
  <div class="tb">
    <div class="ssum" id="kpis" role="group" aria-label="Show only"></div>
    <button class="sbtn todo" id="trayBtn" type="button" aria-expanded="false" aria-controls="trayPane"><span id="trayN">0</span>&nbsp;to schedule</button>
  </div>
  <div class="sbar">
    <input class="sinput" id="q" type="search" placeholder="Search job, customer, PM, crew lead" aria-label="Search">
    <select id="pm" aria-label="Project manager"><option value="">All PMs</option></select>
    <select id="co" aria-label="Crew company"><option value="">All crews</option></select>
    <div class="stabs" role="tablist" aria-label="Group by">
      <button class="stab" role="tab" data-grp="crew">Crew</button>
      <button class="stab" role="tab" data-grp="pm">PM</button>
      <button class="stab" role="tab" data-grp="project">Project</button>
    </div>
    <div class="stabs" role="tablist" aria-label="Zoom">
      <button class="stab" role="tab" data-z="22">Weeks</button>
      <button class="stab" role="tab" data-z="9">Months</button>
      <button class="stab" role="tab" data-z="4">Quarter</button>
    </div>
    <button class="pd dk" id="todayBtn" type="button">Today</button>
    <details class="smore"><summary class="pd dk">View</summary><div class="smenu">
      <label><input type="checkbox" id="fin"> Include finished jobs</label>
      <label><input type="checkbox" id="dense"> Compact rows</label>
      <button class="pd" type="button" id="collapseAll">Collapse all groups</button>
      <button class="pd" type="button" id="fs">Full screen</button>
      <div class="slegend">
        <span><i style="background:var(--run)"></i>Running</span><span><i style="background:var(--next)"></i>Not started</span>
        <span><i style="background:var(--warn)"></i>Needs attention</span><span><i style="background:var(--done)"></i>Finished</span>
        <span><i style="background:#fde047;border-radius:50%"></i>Setup steps open</span><span><i style="border:2px solid var(--bad)"></i>Crew booked twice</span>
        <span style="grid-column:1/-1"><b class="stag" style="margin:0;border:1px solid #fecdd3">No crew</b> / <b class="stag pm" style="margin:0;border:1px solid #fde68a">No PM</b> not picked yet</span>
      </div></div></details>
  </div>
  <div class="smain" id="main">
    <div class="tl" id="tl"><div class="tgrid" id="grid"></div></div>
    <div class="dcatch" id="dcatch"></div>
    <div class="pp" id="pp" role="dialog" aria-label="Place a job on the schedule"></div>
    <aside class="tray" id="trayPane" aria-label="Won, not scheduled" aria-hidden="true">
      <div class="trh"><h2 id="trayH">Won, not scheduled</h2><button class="x2" id="trayX" type="button" aria-label="Close">×</button></div>
      <p>Won jobs in Project Setup with no start date. Set crew and dates, ask for a slot, or drag one onto a crew's row. The pane stays open while you place them.</p>
      <div class="tlist" id="tray"></div>
    </aside>
  </div>
  <div class="stip" id="tip" role="tooltip"></div>
  <div class="sdrawer" id="drawer" aria-hidden="true"><button class="sx" id="dx" type="button" aria-label="Close">×</button><div class="dh" id="dh"></div><div class="db" id="db"></div></div>`;

  const $ = (s) => root.querySelector(s);
  const ac = new AbortController();
  const on = (t, ev, fn) => t.addEventListener(ev, fn, { signal: ac.signal });
  // window-level listeners go away when the page is left
  on(window, "hashchange", () => { if (!location.hash.startsWith("#/schedule2")) ac.abort(); });

  const now = new Date(); const TODAY = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const LABW = () => (innerWidth <= 600 ? 132 : 210);
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(PREF) || "{}"); } catch (_) {}
  const state = { q: "", pm: "", co: "", show: "active", grp: saved.grp || "crew", z: saved.z || 9, sel: null, sugg: {}, suggN: {}, focus: "",
                  shut: {}, preview: null, flash: null, plan: null, busy: false, dense: !!saved.dense };
  const remember = () => { try { localStorage.setItem(PREF, JSON.stringify({ grp: state.grp, z: state.z, dense: state.dense })); } catch (_) {} };

  let T0, T1, cos, coById, jobByPq, jobByKey, ranges, undated, pmNames;
  function load(data) {
    D = data;
    T0 = pd(D.start); T1 = pd(D.end);
    cos = D.cos; coById = Object.fromEntries(cos.map((c) => [c.id, c]));
    jobByKey = Object.fromEntries(D.jobs.map((j) => [j.key, j]));
    jobByPq = Object.fromEntries(D.jobs.filter((j) => j.pq).map((j) => [j.pq, j]));
    ranges = D.asg.map((a) => {
      const j = jobByPq[a.pq] || { key: a.pq, pq: a.pq, name: a.name, customer: "", value: 0, labor: null, status: a.st, pms: [], crews: [], open: [], done: 0, total: 0 };
      return { id: a.id, pq: a.pq, s: pd(a.s), e: pd(a.e), st: a.st, slots: a.slots.map(([slot, lead, coid]) => ({ slot, lead, coid })), pm: a.pms, ests: a.ests, j };
    });
    const bySlot = {};
    ranges.forEach((r) => r.slots.forEach((s) => { if (s.slot) (bySlot[`${s.coid}|${s.slot}`] ||= []).push(r); }));
    Object.values(bySlot).forEach((list) => { list.sort((a, b) => a.s - b.s); for (let i = 0; i < list.length; i++) for (let k = i + 1; k < list.length && list[k].s <= list[i].e; k++) if (list[k].pq !== list[i].pq) { list[i].clash = list[k].clash = true; } });
    undated = D.jobs.filter((j) => !j.start && !FINISHED.includes(j.status) && j.value > 0 && !j.pass_through).sort((a, b) => b.value - a.value);
    pmNames = D.pm_list.map((p) => p.name);
  }
  load(D);
  $("#pm").insertAdjacentHTML("beforeend", [...new Set(pmNames.concat(ranges.flatMap((r) => r.pm)))].filter(Boolean).sort().map((p) => `<option>${esc(p)}</option>`).join(""));
  $("#co").insertAdjacentHTML("beforeend", cos.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join(""));
  const sub = document.getElementById("pageSubtitle");
  if (sub) sub.textContent = `Crews down the side, weeks across. Place won jobs with no dates from the side pane. As of ${md(pd(D.asof))}.`;
  root.querySelectorAll("[data-grp]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.grp === state.grp)));
  root.querySelectorAll("[data-z]").forEach((b) => b.setAttribute("aria-selected", String(+b.dataset.z === state.z)));
  $("#dense").checked = state.dense;

  // fill the window below the page title: the schedule is the page
  const main = $("#main"), tl = $("#tl"), pane = $("#trayPane"), pp = $("#pp"), tip = $("#tip"), dc = $("#dcatch");
  const fit = () => { const top = main.getBoundingClientRect().top + scrollY; main.style.height = Math.max(420, innerHeight - top - (innerWidth < 1024 ? 90 : 18)) + "px"; };
  fit();

  const noPM = (r) => !r.ghost && !(r.pm && r.pm.length) && !r.j.pms.length;
  const noCrew = (r) => !r.ghost && !r.slots.length;
  const stOf = (r) => r.st || r.j.status;
  function visible(r) {
    if (state.show === "active" && (FINISHED.includes(stOf(r)) || r.e < addD(TODAY, -14))) return false;
    if (state.pm && !(r.pm.includes(state.pm) || r.j.pms.includes(state.pm))) return false;
    if (state.co && !r.slots.some((s) => String(s.coid) === state.co)) return false;
    if (state.focus === "onsite" && !(r.s <= TODAY && r.e >= TODAY)) return false;
    if (state.focus === "soon" && !(r.s > TODAY && r.s <= addD(TODAY, 30))) return false;
    if (state.focus === "clash" && !r.clash) return false;
    if (state.focus === "setup" && !r.j.open.length) return false;
    if (state.focus === "staff" && !(noPM(r) || noCrew(r))) return false;
    if (state.q) {
      const hay = [r.j.name, r.j.customer, r.pm.join(" "), r.j.pms.join(" "), r.slots.map((s) => `${s.lead || ""} ${coById[s.coid]?.name || ""}`).join(" "), r.ests].join(" ").toLowerCase();
      if (!hay.includes(state.q)) return false;
    }
    return true;
  }
  function pack(items) {
    const lanes = [];
    items.sort((a, b) => a.s - b.s || b.e - a.e).forEach((it) => {
      let k = lanes.findIndex((l) => l[l.length - 1].e < it.s);
      if (k < 0) { lanes.push([]); k = lanes.length - 1; }
      lanes[k].push(it);
    });
    return lanes;
  }
  const nOn = (r, coid) => r.ghost ? (r.coid === coid ? r.crewsN : 0) : r.slots.filter((s) => s.coid === coid).length;
  // 12/7 (owner): in the crew view a job on N crews of a company is N rows tall, so
  // a job's size in crews shows at a glance. Each job gets the first N rows that are
  // all free for its dates; rows past the company's crew count are over capacity.
  function packCrews(items) {
    const ends = [], placed = [];
    items.slice().sort((a, b) => a.s - b.s || (b.n || 1) - (a.n || 1) || b.e - a.e).forEach((it) => {
      const n = Math.max(1, it.n || 1);
      let k = 0;
      for (;; k++) {
        let ok = true;
        for (let i = k; i < k + n; i++) if (ends[i] && ends[i] >= it.s) { ok = false; k = i; break; }
        if (ok) break;
      }
      for (let i = k; i < k + n; i++) ends[i] = it.e;
      placed.push({ it, k, n });
    });
    return { placed, rows: Math.max(1, ends.length) };
  }
  function groups() {
    const vis = ranges.filter(visible).concat(state.preview ? [state.preview] : []);
    const out = [];
    if (state.grp === "crew") {
      cos.forEach((c) => {
        const items = vis.filter((r) => nOn(r, c.id) > 0).map((r) => ({ ...r, n: nOn(r, c.id) }));
        if (items.length || (!state.q && !state.pm && (!state.co || String(c.id) === state.co) && c.cap > 0)) out.push({ key: "c" + c.id, title: c.name, sub: `${c.cap} crew${c.cap === 1 ? "" : "s"}`, co: c, items });
      });
      const none = vis.filter((r) => !r.ghost && !r.slots.length);
      if (none.length) out.unshift({ key: "none", title: "No crew yet", sub: "pick one in Setup", items: none.map((r) => ({ ...r, n: 0 })) });
    } else if (state.grp === "project") {
      const byJob = {};
      vis.forEach((r) => (byJob[r.pq] ||= []).push({ ...r, n: r.ghost ? r.crewsN : r.slots.length }));
      const first = (pq) => byJob[pq].reduce((m, r) => (r.s < m ? r.s : m), byJob[pq][0].s);
      const last = (pq) => byJob[pq].reduce((m, r) => (r.e > m ? r.e : m), byJob[pq][0].e);
      const bucket = (pq) => { const r0 = byJob[pq][0]; if (r0.ghost) return "Preview";
        if (FINISHED.includes(stOf(r0))) return "Finished";
        if (first(pq) <= TODAY && last(pq) >= TODAY) return "On site now";
        if (last(pq) < TODAY) return "Dates passed, not closed";
        return first(pq) <= addD(TODAY, 30) ? "Starting in the next 30 days" : "Later"; };
      const order = ["Preview", "On site now", "Starting in the next 30 days", "Later", "Dates passed, not closed", "Finished"];
      const pqs = Object.keys(byJob).sort((a, b) => first(a) - first(b));
      order.forEach((name) => {
        const list = pqs.filter((pq) => bucket(pq) === name);
        if (!list.length) return;
        out.push({ key: "b" + name, title: name, sub: `${list.length} job${list.length > 1 ? "s" : ""} · ${money(list.reduce((t, pq) => t + (byJob[pq][0].j.value || 0), 0))}`,
          rows: list.map((pq) => { const j = byJob[pq][0].j; const crews = [...new Set(byJob[pq].flatMap((r) => r.ghost ? [coById[r.coid]?.name] : r.slots.map((s) => coById[s.coid]?.name)))].filter(Boolean);
            return { label: j.name.replace(/\s*-\s*[^-]*,\s*[A-Z]{2}\b.*$/, ""), sub: [money(j.value), (byJob[pq][0].pm[0] || j.pms[0] || ""), crews.join(", ")].filter(Boolean).join(" · "), items: byJob[pq] }; }) });
      });
    } else {
      const by = {};
      vis.forEach((r) => { const k = (r.pm[0] || r.j.pms[0] || "No PM"); (by[k] ||= []).push({ ...r, n: r.ghost ? r.crewsN : r.slots.length }); });
      Object.keys(by).sort().forEach((k) => out.push({ key: "p" + k, title: k, sub: `${new Set(by[k].map((r) => r.pq)).size} jobs`, items: by[k] }));
    }
    return out;
  }
  const X = (d) => days(T0, d) * state.z;
  const mondays = function* () { for (let d = addD(T0, (8 - T0.getDay()) % 7); d <= T1; d = addD(d, 7)) yield d; };

  function render() {
    const lw = LABW(), W = days(T0, T1) * state.z;
    let h = `<div class="hdr"><div class="corner" style="width:${lw}px">${state.grp === "crew" ? "Crew · crews in use per week" : state.grp === "pm" ? "Project manager" : "Project · value · PM · crew"}</div><div class="scale" style="width:${W}px">`;
    for (let d = new Date(T0.getFullYear(), T0.getMonth(), 1); d <= T1; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) if (d >= T0) h += `<div class="mo" style="left:${X(d)}px">${d.toLocaleDateString("en-US", { month: "short", year: state.z < 6 || d.getMonth() === 0 ? "numeric" : undefined })}</div>`;
    if (state.z >= 9) for (const d of mondays()) h += `<div class="wk" style="left:${X(d)}px">${state.z >= 20 ? md(d) : d.getDate()}</div>`;
    h += `</div></div><div style="position:relative">`;
    for (const d of mondays()) h += `<div class="wkline" style="left:${lw + X(d)}px"></div>`;
    h += `<div class="stoday" style="left:${lw + X(TODAY)}px"></div>`;
    const gs = groups();
    if (!gs.length) h += `<div class="sempty">No jobs match. Clear the search or filters.</div>`;
    gs.forEach((g) => {
      let cap = "";
      if (g.co) {
        for (const d of mondays()) {
          const we = addD(d, 6);
          const used = g.items.filter((r) => r.s <= we && r.e >= d).reduce((t, r) => t + (r.n || 1), 0);
          const c = g.co.cap || 1, cls = used === 0 ? "c0" : used < c ? "c1" : used === c ? "c2" : "c3";
          // 12/7: the rows below show each job's crews, so only an over-capacity
          // week is marked here (red, "9 of 6")
          if (used > (g.co.cap || 0) && used) cap += `<div class="scell c3" style="left:${X(d) + 1}px;width:${7 * state.z - 2}px" title="${md(d)}: ${used} crews booked, ${g.co.cap} available">${state.z >= 9 ? `${used} of ${g.co.cap}` : ""}</div>`;
        }
      }
      const shut = !!state.shut[g.key];
      h += `<div class="trow grp${shut ? " shut" : ""}${state.grp === "crew" ? " cogrp" : ""}" data-drop="${g.co ? g.co.id : ""}"><div class="lab" style="width:${lw}px" data-gk="${esc(g.key)}" title="${shut ? "Show" : "Hide"} this group's jobs">${esc(g.title)}<small>${esc(g.sub)}</small></div><div class="scap" style="width:${W}px">${cap}</div></div>`;
      if (shut) return;
      if (state.grp === "crew") { h += crewBlock(g, lw, W); return; }
      (g.rows ? g.rows.flatMap((r) => pack(r.items.slice()).map((ln, i) => Object.assign(ln, { proj: true, label: i ? "" : r.label, sub: i ? "" : r.sub }))) : pack(g.items)).forEach((lane) => {
        h += `<div class="trow" data-drop="${g.co ? g.co.id : ""}"><div class="lab" style="width:${lw}px">${lane.label ? `<span style="font-weight:600">${esc(lane.label)}</span><small>${esc(lane.sub)}</small>` : ""}</div><div class="slane" style="width:${W}px">`;
        lane.forEach((r) => {
          const left = X(r.s), w = Math.max(state.z * (days(r.s, r.e) + 1), 18);
          const num = (r.j.name.match(/^\s*(\d+)/) || [])[1] || "";
          const short = r.j.name.replace(/^\s*\d+\s*-\s*/, "").split(" - ")[0];
          const crewTxt = r.ghost ? coById[r.coid]?.name || "" : [...new Set(r.slots.map((s) => coById[s.coid]?.name))].filter(Boolean).join(" + ");
          const lbl = lane.proj ? `${crewTxt || "No crew yet"}${r.n > 1 ? ` · ${r.n} crews` : ""}${r.ests ? ` · est. ${r.ests}` : ""}`
            : `${num} ${short}${r.n > 1 ? ` · ${r.n} crews` : ""}${r.j.value ? ` · ${money(r.j.value)}` : ""}`;
          const cls = r.ghost ? `ghost${r.over ? " over" : ""}` : `s-${stOf(r)}`;
          const glbl = r.ghost ? `Preview · ${num} ${short} · ${r.crewsN} crew${r.crewsN > 1 ? "s" : ""} · ${md(r.s)} – ${md(r.e)}${r.over ? " · over capacity" : ""}` : lbl;
          const tags = r.ghost ? "" : `${noCrew(r) && !lane.proj ? '<span class="stag">No crew</span>' : ""}${noPM(r) ? '<span class="stag pm">No PM</span>' : ""}`;
          h += `<div class="jb ${cls}${r.clash ? " clash" : ""}${state.sel === r.pq ? " sel" : ""}${state.flash === r.pq && !r.ghost ? " flash" : ""}" data-pq="${esc(r.pq)}" data-rid="${r.id}" style="left:${left}px;width:${w}px"><span class="t">${r.j.open.length && !r.ghost ? '<span class="sdot"></span>' : ""}${esc(glbl)}${tags}</span></div>`;
        });
        h += `</div></div>`;
      });
    });
    h += `</div>`;
    const grid = $("#grid");
    grid.innerHTML = h;
    grid.style.width = lw + W + "px";
    grid.style.setProperty("--lw", lw + 4 + "px");
    grid.classList.toggle("dense", state.dense);
    kpis();
  }
  function crewBlock(g, lw, W) {
    const LH = state.dense ? 25 : 34, pad = state.dense ? 2 : 5;
    const { placed, rows } = packCrews(g.items.map((r) => ({ ...r, n: Math.max(1, r.n || 1) })));
    const cap = g.co ? g.co.cap || 0 : rows;
    let lanes = "";
    for (let i = 1; i < rows; i++) lanes += `<div class="cl${g.co && i === cap ? " capline" : ""}" style="top:${i * LH}px"></div>`;
    if (g.co && rows > cap) lanes += `<div class="overcap" style="top:${cap * LH}px;height:${(rows - cap) * LH}px"></div>`;
    let bars = "";
    placed.forEach(({ it: r, k, n }) => {
      const left = X(r.s), w = Math.max(state.z * (days(r.s, r.e) + 1), 18);
      const num = (r.j.name.match(/^\s*(\d+)/) || [])[1] || "";
      const short = r.j.name.replace(/^\s*\d+\s*-\s*/, "").split(" - ")[0];
      const cls = r.ghost ? `ghost${r.over ? " over" : ""}` : `s-${stOf(r)}`;
      const head = r.ghost ? `Preview · ${num} ${short}` : `${num} ${short}`;
      const more = [`${n} crew${n > 1 ? "s" : ""}`, r.ghost ? `${md(r.s)} – ${md(r.e)}${r.over ? " · over capacity" : ""}` : (r.j.value ? money(r.j.value) : "")].filter(Boolean).join(" · ");
      const tags = r.ghost ? "" : `${noCrew(r) ? '<span class="stag">No crew</span>' : ""}${noPM(r) ? '<span class="stag pm">No PM</span>' : ""}`;
      const two = n > 1 && !state.dense;
      bars += `<div class="jb ${cls}${two ? " tall" : ""}${r.clash ? " clash" : ""}${state.sel === r.pq ? " sel" : ""}${state.flash === r.pq && !r.ghost ? " flash" : ""}" data-pq="${esc(r.pq)}" data-rid="${r.id}" style="left:${left}px;width:${w}px;top:${k * LH + pad}px;height:${n * LH - 2 * pad}px"><span class="t">${r.j.open.length && !r.ghost ? '<span class="sdot"></span>' : ""}${esc(head)}${two ? "<br>" : " · "}<small>${esc(more)}</small>${tags}</span></div>`;
    });
    const label = g.co ? `${rows > cap ? `<b class="ovl">${rows - cap} over</b>` : ""}` : "";
    return `<div class="trow coblk" data-drop="${g.co ? g.co.id : ""}"><div class="lab" style="width:${lw}px">${label}</div><div class="slane" style="width:${W}px;height:${rows * LH}px">${lanes}${bars}</div></div>`;
  }
  function kpis() {
    const act = ranges.filter((r) => !FINISHED.includes(stOf(r)));
    const run = new Set(act.filter((r) => r.s <= TODAY && r.e >= TODAY).map((r) => r.pq)).size;
    const soon = new Set(act.filter((r) => r.s > TODAY && r.s <= addD(TODAY, 30)).map((r) => r.pq)).size;
    const clash = new Set(ranges.filter((r) => r.clash && r.e >= TODAY).map((r) => r.pq)).size;
    const opn = new Set(act.filter((r) => r.j.open.length && r.e >= addD(TODAY, -14)).map((r) => r.pq)).size;
    const staff = new Set(act.filter((r) => r.e >= TODAY && (noPM(r) || noCrew(r))).map((r) => r.pq)).size;
    $("#kpis").innerHTML = [
      ["onsite", "", run, "on site"], ["soon", "", soon, "start in 30 days"],
      ["clash", clash ? "bad" : "", clash, "crew booked twice"], ["staff", staff ? "bad" : "", staff, "need a PM or crew"], ["setup", opn ? "bad" : "", opn, "Setup steps open"],
    ].map(([k, c, n, t]) => `<button type="button" class="sc ${c}" data-focus="${k}" aria-pressed="${state.focus === k}" title="Show only these jobs">${"<b>" + n + "</b>"}${esc(t)}</button>`).join("");
    $("#trayH").textContent = `Won, not scheduled · ${undated.length}`;
    $("#trayN").textContent = undated.length;
    $("#trayBtn").classList.toggle("none", !undated.length);
    $("#trayBtn").title = `${money(undated.reduce((t, j) => t + j.value, 0))} of won work with no dates`;
  }
  // working days for a job: labor days split across crews (5 when not set)
  const plan = (j, n) => Math.max(2, Math.ceil((j.labor || 5) / n));
  const endFor = (j, s, n) => addD(s, Math.ceil(plan(j, n) * 7 / 5) - 1);
  // crews of a company in use the week of d (Mon–Sun), without one job
  const usedWeek = (coid, ws, skipPq) => { const we = addD(ws, 6);
    return ranges.filter((r) => r.pq !== skipPq && !FINISHED.includes(stOf(r)) && r.s <= we && r.e >= ws).reduce((t, r) => t + r.slots.filter((x) => x.coid === coid).length, 0); };
  function overWeeks(co, s, e, n, skipPq) {
    const out = [];
    for (let d = new Date(s); d <= e; d = addD(d, 7)) {
      const ws = addD(d, -((d.getDay() + 6) % 7));
      if (usedWeek(co.id, ws, skipPq) + n > co.cap) out.push(ws);
    }
    return out;
  }
  // 12/7 (owner): how many crews to suggest. It used to try 2 crews and 1 crew at
  // every company and keep the earliest, preferring 2 on a tie, so nearly every job
  // came back as 2 crews. Now it comes from the job's estimate: the crew count on the
  // app estimate when there is one, else its labor days (1 crew up to 40 labor days,
  // 2 up to 120, 3 above; on dev, 8 in 10 jobs of 40 labor days or less ran on one
  // crew). The tray's 1 / 2 / 3 buttons change it.
  function crewRule(j) {
    const L = Number(j.labor) || 0;
    const src = j.quote ? `estimate #${j.quote}` : "the estimate";
    if (j.crews_est > 0) return { n: Math.min(3, j.crews_est), why: `Suggested from ${src}: ${j.crews_est} crew${j.crews_est > 1 ? "s" : ""} on the quote${L ? `, ${L} labor days` : ""}` };
    if (!L) return { n: 1, why: `Labor days aren't set on ${src}: 1 crew, 5 days assumed` };
    const n = L > 120 ? 3 : L > 40 ? 2 : 1;
    return { n, why: `Suggested from ${src} (${L} labor days)` };
  }
  const crewsFor = (j) => state.suggN[j.key] || crewRule(j).n;
  function suggest(j, want) {
    const out = [];
    want = want || crewsFor(j);
    cos.filter((c) => c.cap > 0).forEach((c) => {
      const n = Math.min(want, c.cap);
      const dur = plan(j, n);
      for (let s = addD(TODAY, 7); s < addD(TODAY, 240); s = addD(s, 1)) {
        if (s.getDay() !== 1) continue;
        const e = addD(s, Math.ceil(dur * 7 / 5) - 1);
        if (!overWeeks(c, s, e, n, j.pq).length) { out.push({ co: c, n, s, e, dur, short: n < want }); break; }
      }
    });
    return out.sort((a, b) => (a.short - b.short) || a.s - b.s).slice(0, 3);
  }
  function tray() {
    $("#tray").innerHTML = undated.length ? undated.map((j) => {
      const sg = state.sugg[j.key];
      const can = D.can_place && j.pq;
      return `<div class="tj${can ? "" : " nodrag"}" draggable="${can ? "true" : "false"}" data-tkey="${esc(j.key)}"><b>${esc(j.name)}</b>
        <div class="meta"><span>${money(j.value)}</span><span>${j.labor ? `${j.labor} labor days` : "labor days not set"}</span>${j.won ? `<span>won ${md(pd(j.won))}</span>` : ""}${j.pms[0] ? `<span>${esc(j.pms[0])}</span>` : ""}</div>
        ${!j.pq ? `<div class="why">No QuickBooks project yet: create it in Project Setup first.</div>` : !D.can_place ? `<div class="why">You can see this job but not place it.</div>` : ""}
        <div class="acts">${can ? `<button class="pd" type="button" data-plan="${esc(j.key)}">Set crew and dates</button><button class="pd" type="button" data-sugg="${esc(j.key)}">Suggest a slot</button>` : ""}<a class="pd" href="#/setup?job=${encodeURIComponent(j.key)}">Open in Setup</a></div>
        ${sg ? `<div class="sugg"><div class="sgn"><span>Crews</span>${[1, 2, 3].map((n) => `<button type="button" data-sgn="${esc(j.key)}|${n}" aria-pressed="${crewsFor(j) === n}">${n}</button>`).join("")}<small>${esc(crewRule(j).why)}${state.suggN[j.key] && state.suggN[j.key] !== crewRule(j).n ? ` · you picked ${state.suggN[j.key]}` : ""}</small></div>${sg.length ? sg.map((x, k) => `<div class="sg" data-pv="${esc(j.key)}|${k}" title="Point here to preview it on the schedule"><span><b>${esc(x.co.name)}</b> · ${x.n} crew${x.n > 1 ? "s" : ""}${x.short ? ` (has only ${x.co.cap})` : ""}<br>${md(x.s)} – ${md(x.e)} (${x.dur} work days)</span><button class="sbtn" type="button" data-take="${esc(j.key)}|${k}">Review &amp; place</button></div>`).join("") : `<div class="sg">No crew company has ${crewsFor(j)} free crew${crewsFor(j) > 1 ? "s" : ""} in the next 8 months. Try fewer crews.</div>`}</div>` : ""}
      </div>`;
    }).join("") : `<div class="sempty">Every won job has dates.</div>`;
  }
  function setPreview(key, co, s, n, e) {
    const j = jobByKey[key]; e = e || endFor(j, s, n);
    state.preview = { id: "preview", pq: j.pq, s, e, ghost: true, coid: co.id, crewsN: n, slots: [], pm: j.pms, ests: "", j, over: overWeeks(co, s, e, n, j.pq).length > 0 };
    render();
  }
  function clearPreview() { if (state.preview) { state.preview = null; render(); } }
  // scroll the timeline so a job's bars are in view (both directions)
  function bringIntoView(pq, ghost) {
    const b = root.querySelector(`.jb${ghost ? ".ghost" : ":not(.ghost)"}[data-pq="${CSS.escape(pq)}"]`); if (!b) return;
    const tlb = tl.getBoundingClientRect(), bb = b.getBoundingClientRect(), lw = LABW();
    const visL = tlb.left + lw, visR = tlb.right - (pane.classList.contains("open") ? pane.offsetWidth : 0);
    let dx = 0, dy = 0;
    if (bb.left < visL + 20 || bb.left > visR - 120) dx = bb.left - visL - 120;
    if (bb.top < tlb.top + 50 || bb.bottom > tlb.bottom - (pp.classList.contains("open") ? pp.offsetHeight + 30 : 20)) dy = bb.top - tlb.top - 140;
    if (dx || dy) tl.scrollBy({ left: dx, top: dy, behavior: "smooth" });
  }
  // the place panel: crew company, crews, start/end, PM, with the preview live on the schedule
  function openPlan(key, co, s, n) {
    const j = jobByKey[key];
    if (!co) { const sg = suggest(j, crewsFor(j))[0]; co = sg ? sg.co : cos.find((c) => c.cap > 0) || cos[0]; s = s || (sg ? sg.s : null); n = n || (sg ? sg.n : 1); }
    if (!s) { s = addD(TODAY, 7); while (s.getDay() !== 1) s = addD(s, 1); }
    n = Math.max(1, Math.min(n || 1, co.cap || 1));
    const pm = D.pm_list.find((p) => p.name === j.pms[0]);
    state.plan = { key, coid: co.id, s, n, e: endFor(j, s, n), endTyped: false, pmId: pm ? pm.id : "" };
    drawPlan(true);
  }
  function drawPlan(scroll) {
    const P = state.plan; if (!P) return;
    const j = jobByKey[P.key], co = coById[P.coid];
    const ow = overWeeks(co, P.s, P.e, P.n, j.pq);
    const work = Math.round((days(P.s, P.e) + 1) * 5 / 7);
    pp.innerHTML = `<h3>Place ${esc(j.name.split(" - ").slice(0, 2).join(" - "))}</h3>
      <div class="sub2">${money(j.value)} · ${j.labor ? `${j.labor} labor days ÷ ${P.n} crew${P.n > 1 ? "s" : ""} ≈ ${plan(j, P.n)} work days` : "labor days not set, using 5"}</div>
      <div class="f">
        <label>Crew company<select id="ppCo">${cos.filter((c) => c.cap > 0 || c.id === P.coid).map((c) => `<option value="${c.id}"${c.id === P.coid ? " selected" : ""}>${esc(c.name)} (${c.cap})</option>`).join("")}</select></label>
        <label>Crews on the job<select id="ppN">${Array.from({ length: Math.max(1, co.cap) }, (_, i) => `<option${i + 1 === P.n ? " selected" : ""}>${i + 1}</option>`).join("")}</select></label>
        <label>Start<input type="date" id="ppS" value="${iso(P.s)}"></label>
        <label>End${P.endTyped ? "" : " (from labor days)"}<input type="date" id="ppE" value="${iso(P.e)}"></label>
        <label style="grid-column:1/-1">Project manager<select id="ppPm"><option value="">Pick later</option>${D.pm_list.map((x) => `<option value="${x.id}"${x.id === +P.pmId ? " selected" : ""}>${esc(x.name)}</option>`).join("")}</select></label>
      </div>
      <div class="fit ${ow.length ? "bad" : "ok"}">${ow.length ? `${esc(co.name)} would be over its ${co.cap} crew${co.cap === 1 ? "" : "s"} in ${ow.length} week${ow.length > 1 ? "s" : ""} (${ow.slice(0, 3).map(md).join(", ")}${ow.length > 3 ? "…" : ""}). You can still place it.` : `Fits: ${esc(co.name)} has ${P.n} free crew${P.n > 1 ? "s" : ""} every week, ${md(P.s)} – ${md(P.e)} (about ${work} work days).`}</div>
      <div class="acts"><button class="pd" type="button" id="ppX">Cancel</button><button class="sbtn" type="button" id="ppGo"${state.busy ? " disabled" : ""}>${state.busy ? "Saving…" : "Place on schedule"}</button></div>`;
    pp.classList.add("open");
    setPreview(P.key, co, P.s, P.n, P.e);
    if (scroll) requestAnimationFrame(() => bringIntoView(j.pq, true));
  }
  function closePlan() { state.plan = null; pp.classList.remove("open"); clearPreview(); }
  on(pp, "change", (e) => {
    const P = state.plan; if (!P) return; const j = jobByKey[P.key];
    if (e.target.id === "ppPm") { P.pmId = e.target.value; return; }
    if (e.target.id === "ppCo") { P.coid = +e.target.value; P.n = Math.max(1, Math.min(P.n, coById[P.coid].cap || 1)); }
    if (e.target.id === "ppN") P.n = +e.target.value;
    if (e.target.id === "ppS" && e.target.value) P.s = pd(e.target.value);
    if (e.target.id === "ppE" && e.target.value) { P.e = pd(e.target.value); P.endTyped = true; }
    if (!P.endTyped || P.e < P.s) { P.e = endFor(j, P.s, P.n); P.endTyped = false; }
    drawPlan(true);
  });
  on(pp, "click", (e) => {
    if (e.target.id === "ppX") closePlan();
    if (e.target.id === "ppGo" && !state.busy) place();
  });
  async function place() {
    const P = state.plan, j = jobByKey[P.key], co = coById[P.coid];
    state.busy = true; drawPlan(false);
    try {
      const r = await api("/schedule2/place", { method: "POST", body: JSON.stringify({ key: P.key, company_id: P.coid, crews: P.n, start: iso(P.s), end: iso(P.e), pm_id: P.pmId ? +P.pmId : null }) });
      state.busy = false; closePlan();
      delete state.sugg[P.key];
      load(await api("/schedule2"));
      state.flash = j.pq;
      render(); tray();
      toast(`Placed ${j.name.split(" - ")[0]} with ${co.name}, ${md(P.s)} – ${md(P.e)}${r.estimates?.length ? ` (estimate ${r.estimates.join(", ")})` : ""}. Project Setup has the dates and crew.`,
        [{ label: "Open in Setup", fn: () => { location.hash = `#/setup?job=${encodeURIComponent(P.key)}`; } }], 8000);
      requestAnimationFrame(() => {
        bringIntoView(j.pq, false);
        root.querySelectorAll(".jb.flash").forEach((b) => b.closest(".trow")?.classList.add("flashrow"));
      });
      setTimeout(() => { state.flash = null; root.querySelectorAll(".jb.flash").forEach((b) => b.classList.remove("flash")); root.querySelectorAll(".flashrow").forEach((x) => x.classList.remove("flashrow")); }, 3200);
    } catch (err) {
      state.busy = false; drawPlan(false);
      toast(`Couldn't place it: ${err?.message || err}`, null, 8000);
    }
  }
  function openDrawer(pq) {
    const j = jobByPq[pq] || ranges.find((r) => r.pq === pq)?.j; if (!j) return;
    state.sel = pq;
    const rs = ranges.filter((r) => r.pq === pq);
    const leads = [...new Set(rs.flatMap((r) => r.slots.map((s) => `${coById[s.coid]?.name || ""}${s.lead ? " · " + s.lead : ""}`)))];
    const pms = j.pms.length ? j.pms : [...new Set(rs.flatMap((r) => r.pm))];
    const st = rs[0] ? stOf(rs[0]) : j.status;
    $("#dh").innerHTML = `<h3>${esc(j.name)}</h3><div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap"><span class="schip ${CHIP[st] || "ch-q"}">${esc(STATUS[st] || st)}</span>${j.total ? `<span class="schip ${j.open.length ? "ch-w" : "ch-g"}">Setup ${j.done}/${j.total}</span>` : ""}${rs.some((r) => r.clash) ? '<span class="schip ch-b">Crew booked twice</span>' : ""}</div>`;
    $("#db").innerHTML = `<dl class="skv"><dt>Customer</dt><dd>${esc(j.customer || "—")}</dd><dt>Value</dt><dd>${j.value ? money(j.value) : "—"}</dd><dt>Labor</dt><dd>${j.labor ? j.labor + " days" : "—"}</dd><dt>PM</dt><dd>${esc(pms.join(", ") || "not picked yet")}</dd><dt>Crew</dt><dd>${esc(leads.join("; ") || j.crews.join(", ") || "not picked yet")}</dd><dt>Dates</dt><dd>${rs.length ? rs.map((r) => `${md(r.s)} – ${md(r.e)}${r.ests ? ` <span style="color:var(--faint)">(est. ${esc(r.ests)})</span>` : ""}`).join("<br>") : "none yet"}</dd><dt>Won</dt><dd>${j.won ? md(pd(j.won)) : "—"}</dd></dl>
      ${j.total ? (j.open.length ? `<div><b style="font-size:13.5px">Setup steps still open</b><ul class="ssteps" style="margin-top:6px">${j.open.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>` : `<div class="snote">Setup is finished for this job.</div>`) : ""}
      <div class="snote">Dates, crew and PM for a job that's already scheduled are changed in Project Setup, range by range.</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><a class="sbtn" href="#/setup?job=${encodeURIComponent(j.key || pq)}">Open in Project Setup</a><a class="pd" href="${projectLink(pq)}">Project page</a></div>`;
    $("#drawer").classList.add("open"); $("#drawer").setAttribute("aria-hidden", "false");
    root.querySelectorAll(".jb.sel").forEach((b) => b.classList.remove("sel"));
    root.querySelectorAll(`.jb[data-pq="${CSS.escape(pq)}"]`).forEach((b) => b.classList.add("sel"));
  }
  function closeDrawer() { $("#drawer").classList.remove("open"); $("#drawer").setAttribute("aria-hidden", "true"); state.sel = null; root.querySelectorAll(".jb.sel").forEach((b) => b.classList.remove("sel")); }

  // events
  on($("#q"), "input", (e) => { state.q = e.target.value.trim().toLowerCase(); render(); });
  on($("#pm"), "change", (e) => { state.pm = e.target.value; render(); });
  on($("#co"), "change", (e) => { state.co = e.target.value; render(); });
  root.querySelectorAll("[data-grp],[data-z]").forEach((b) => on(b, "click", () => {
    const k = b.dataset.grp ? "grp" : "z";
    const mid = (tl.scrollLeft + tl.clientWidth / 2 - LABW()) / state.z;
    state[k] = k === "z" ? Number(b.dataset.z) : b.dataset.grp;
    b.parentElement.querySelectorAll(".stab").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    remember(); render();
    if (k === "z") tl.scrollLeft = mid * state.z + LABW() - tl.clientWidth / 2;
  }));
  on($("#kpis"), "click", (e) => { const b = e.target.closest("[data-focus]"); if (!b) return; state.focus = state.focus === b.dataset.focus ? "" : b.dataset.focus; render(); });
  on($("#fin"), "change", (e) => { state.show = e.target.checked ? "all" : "active"; render(); });
  on($("#dense"), "change", (e) => { state.dense = e.target.checked; remember(); $("#grid").classList.toggle("dense", state.dense); });
  on($("#collapseAll"), "click", () => { const gs = groups(); const allShut = gs.length && gs.every((g) => state.shut[g.key]); state.shut = {}; if (!allShut) gs.forEach((g) => (state.shut[g.key] = true)); $("#collapseAll").textContent = allShut ? "Collapse all groups" : "Expand all groups"; render(); });
  on($("#fs"), "click", async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await root.requestFullscreen(); } catch (_) { toast("Full screen isn't available in this browser."); } });
  on(document, "fullscreenchange", () => { main.style.height = document.fullscreenElement === root ? `${innerHeight - main.getBoundingClientRect().top - 12}px` : ""; if (!document.fullscreenElement) fit(); });
  const setTray = (open) => { pane.classList.toggle("open", open); pane.setAttribute("aria-hidden", String(!open)); $("#trayBtn").setAttribute("aria-expanded", String(open)); };
  on($("#trayBtn"), "click", () => setTray(!pane.classList.contains("open")));
  on($("#trayX"), "click", () => setTray(false));
  const goToday = () => { tl.scrollLeft = Math.max(0, X(addD(TODAY, -21))); };
  on($("#todayBtn"), "click", goToday);
  // drag the timeline to pan
  let pan = null;
  on(tl, "pointerdown", (e) => { if (e.target.closest(".jb,.lab,.corner")) return; pan = { x: e.clientX, y: e.clientY, l: tl.scrollLeft, t: tl.scrollTop }; tl.classList.add("drag"); });
  on(window, "pointermove", (e) => { if (!pan) return; tl.scrollLeft = pan.l - (e.clientX - pan.x); tl.scrollTop = pan.t - (e.clientY - pan.y); });
  on(window, "pointerup", () => { pan = null; tl.classList.remove("drag"); });
  // tooltip + click
  on(tl, "mousemove", (e) => {
    const b = e.target.closest(".jb"); if (!b || b.classList.contains("ghost")) { tip.style.display = "none"; return; }
    const r = ranges.find((x) => String(x.id) === b.dataset.rid);
    if (!r) return;
    const leads = r.slots.map((s) => `${coById[s.coid]?.name || ""}${s.lead ? " · " + s.lead : ""}`);
    tip.innerHTML = `<b>${esc(r.j.name)}</b><br>${md(r.s)} – ${md(r.e)}${r.j.value ? ` · ${money(r.j.value)}` : ""}<br>${esc(STATUS[stOf(r)] || "")}${r.pm.length ? " · PM " + esc(r.pm.join(", ")) : ""}${leads.length ? "<br>" + esc(leads.join("; ")) : ""}${noCrew(r) ? "<br><b style='color:#fda4af'>No crew picked yet</b>" : ""}${noPM(r) ? "<br><b style='color:#fcd34d'>No PM picked yet</b>" : ""}${r.clash ? "<br><b style='color:#fda4af'>A crew here is booked on another job these days</b>" : ""}${r.j.open.length ? `<br>${r.j.open.length} Setup step${r.j.open.length > 1 ? "s" : ""} open` : ""}`;
    tip.style.display = "block";
    tip.style.left = Math.min(e.clientX + 14, innerWidth - 330) + "px"; tip.style.top = e.clientY + 16 + "px";
  });
  on(tl, "mouseleave", () => (tip.style.display = "none"));
  on(tl, "click", (e) => {
    const g = e.target.closest("[data-gk]"); if (g) { state.shut[g.dataset.gk] = !state.shut[g.dataset.gk]; render(); return; }
    const b = e.target.closest(".jb:not(.ghost)"); if (b) openDrawer(b.dataset.pq);
  });
  on($("#dx"), "click", closeDrawer);
  on(window, "keydown", (e) => { if (e.key === "Escape") { if (state.plan) closePlan(); else closeDrawer(); } });
  // tray: suggest, place, drag onto a crew row
  on($("#tray"), "click", (e) => {
    const s = e.target.closest("[data-sugg]"), t = e.target.closest("[data-take]"), pl = e.target.closest("[data-plan]");
    if (s) { state.sugg[s.dataset.sugg] = suggest(jobByKey[s.dataset.sugg]); tray(); }
    const sn = e.target.closest("[data-sgn]");
    if (sn) { const [key, n] = sn.dataset.sgn.split("|"); state.suggN[key] = +n; state.sugg[key] = suggest(jobByKey[key], +n); clearPreview(); tray(); return; }
    if (t) { const [key, k] = t.dataset.take.split("|"); const x = state.sugg[key][+k]; openPlan(key, x.co, x.s, x.n); }
    if (pl) openPlan(pl.dataset.plan);
  });
  let dragKey = null;
  on($("#tray"), "dragstart", (e) => { const c = e.target.closest("[data-tkey]"); if (c && c.draggable) { dragKey = c.dataset.tkey; e.dataTransfer.setData("text/plain", dragKey); e.dataTransfer.effectAllowed = "move"; requestAnimationFrame(() => dc.classList.add("on")); } });
  on($("#tray"), "dragend", () => { dragKey = null; dc.classList.remove("on"); if (!state.plan) clearPreview(); });
  // point at a suggestion: preview it; move away: back to none
  on($("#tray"), "mouseover", (e) => { const s = e.target.closest("[data-pv]"); if (!s || state.plan) return; const [key, k] = s.dataset.pv.split("|"); const x = state.sugg[key]?.[+k]; const j = jobByKey[key];
    if (x && !(state.preview && state.preview.pq === j.pq && +state.preview.s === +x.s && state.preview.coid === x.co.id)) { setPreview(key, x.co, x.s, x.n); bringIntoView(j.pq, true); } });
  on($("#tray"), "mouseout", (e) => { const s = e.target.closest("[data-pv]"); if (s && !s.contains(e.relatedTarget) && !state.plan) clearPreview(); });
  const weekAt = (clientX) => { const x = clientX - tl.getBoundingClientRect().left + tl.scrollLeft - LABW(); let s = addD(T0, Math.round(x / state.z)); while (s.getDay() !== 1) s = addD(s, -1); return s; };
  // the drop target is an overlay that never re-renders (re-rendering the row
  // under the pointer mid-drag cancels the drop); the row is found by position
  const rowAt = (x, y) => { dc.style.pointerEvents = "none"; const el = document.elementFromPoint(x, y); dc.style.pointerEvents = ""; const r = el && el.closest("[data-drop]"); return r && r.dataset.drop ? r : null; };
  on(dc, "dragover", (e) => {
    e.preventDefault(); if (!dragKey) return;
    const r = rowAt(e.clientX, e.clientY); if (!r) return;
    const co = coById[+r.dataset.drop], s = weekAt(e.clientX), n = Math.max(1, Math.min(crewsFor(jobByKey[dragKey]), co.cap || 1));
    const P = state.preview, j = jobByKey[dragKey]; if (P && P.pq === j.pq && P.coid === co.id && +P.s === +s) return;
    setPreview(dragKey, co, s, n);
  });
  on(dc, "dragleave", (e) => { if (e.relatedTarget && dc.contains(e.relatedTarget)) return; if (!state.plan) clearPreview(); });
  on(dc, "drop", (e) => {
    e.preventDefault(); dc.classList.remove("on");
    const key = e.dataTransfer.getData("text/plain") || dragKey; dragKey = null;
    const P = state.preview; if (!key || !P || P.pq !== jobByKey[key]?.pq) { clearPreview(); return; }
    openPlan(key, coById[P.coid], P.s, P.crewsN);
  });
  on(window, "resize", () => { fit(); render(); });
  render(); tray(); goToday();
}
