// Projects dashboard → "All projects" view (12/14).
// Every QuickBooks project on one list: where each job is in its life (stage strip),
// its money (contract, billed, collected, open invoices, left to bill, crew pay still
// planned, cost to date) and field activity (photos filed this week — from the app or
// the nightly Google Drive copy — and the last crew Daily Update). Click a job to work
// on it. Data: GET /api/pm/dashboard/all (backend/app/pm/portfolio.py).
import { api } from "../api.js";
import { escapeHtml as esc } from "../utils/html.js";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pd = (s) => { if (!s) return null; const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
const fdy = (s) => { const d = pd(s); return d ? `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${String(d.getFullYear()).slice(2)}` : "—"; };
const fd = (s) => { const d = pd(s); return d ? `${MON[d.getMonth()]} ${d.getDate()}` : "—"; };
const m$ = (v) => { v = Math.round(v || 0); const a = Math.abs(v), s = v < 0 ? "-$" : "$"; return a >= 1e6 ? s + (a / 1e6).toFixed(a >= 1e7 ? 1 : 2) + "M" : a >= 1e4 ? s + Math.round(a / 1e3) + "K" : s + a.toLocaleString("en-US"); };
const full$ = (v) => (v == null ? "" : `$${Math.round(v).toLocaleString("en-US")}`);
const pct = (a, b) => (b ? Math.max(0, Math.min(100, (a / b) * 100)) : 0);
const DAY = 864e5;

// Stages in the order a job moves through them.
export const STAGES = [
  ["setup", "Setup", "#d97706", "won, still being set up"],
  ["ready", "Ready", "#2563eb", "set up, start date ahead"],
  ["in_progress", "On site", "#0d9488", "between first start and last day"],
  ["ready_closeout", "Closeout ready", "#7c3aed", "the PM marked it ready for closeout"],
  ["closing", "Past end date", "#e11d48", "ended, not closed out yet"],
  ["closed", "Closed", "#64748b", "books closed"],
  ["on_hold", "On hold", "#be123c", "a hold is on"],
  ["canceled", "Canceled", "#94a3b8", "every line canceled"],
  ["qb", "QB only", "#475569", "older QuickBooks jobs with no app schedule"],
];
const stageOf = (j) => (j.status === "billing" || j.status === "history" ? "qb" : j.status);
const SC = Object.fromEntries(STAGES.map(([k, , c]) => [k, c]));

let A = null, aAt = 0, aLoading = null;
export function loadAll(fresh = false) {
  if (!fresh && A && Date.now() - aAt < 60000) return Promise.resolve(A);
  if (aLoading) return aLoading;
  aLoading = api(`/pm/dashboard/all${fresh ? "?fresh=1" : ""}`).then((d) => { A = d; aAt = Date.now(); return d; })
    .finally(() => { aLoading = null; });
  return aLoading;
}
export const allData = () => A;

// View state lives with the caller (the dashboard's st object): st.af = { stage, year, sort, dir, act }.
const F = (st) => (st.af ||= { stage: "open", year: "all", sort: "e", dir: -1, act: "" });
const OPEN = new Set(["setup", "ready", "in_progress", "ready_closeout", "closing", "on_hold"]);
const inPm = (j, p) => p === "all" || p == null || (p === "none" ? !j.pms.length : j.pms.includes(p));
const yearOf = (j) => (j.e || j.s || "").slice(0, 4);

function base(st) {
  const q = (st.q || "").toLowerCase();
  return A.jobs.filter((j) => inPm(j, st.pm) && (!q || `${j.name} ${j.cust}`.toLowerCase().includes(q))
    && (F(st).year === "all" || yearOf(j) === F(st).year));
}
function rows(st) {
  const f = F(st), today = pd(A.today);
  let J = base(st).filter((j) => f.stage === "all" ? true : f.stage === "open" ? OPEN.has(stageOf(j)) : stageOf(j) === f.stage);
  if (f.act === "quiet") J = J.filter((j) => stageOf(j) === "in_progress" && !j.ph7 && !(j.du_last && (today - pd(j.du_last)) / DAY <= 2));
  if (f.act === "flags") J = J.filter((j) => j.flags);
  if (f.act === "tobill") J = J.filter((j) => j.unbilled > 0 && ["ready_closeout", "closing"].includes(stageOf(j)));
  const k = f.sort, d = f.dir;
  const v = (j) => (k === "billedp" ? pct(j.billed, j.val) : k === "pm" ? (j.pms[0] || "~") : k === "stage" ? STAGES.findIndex((s) => s[0] === stageOf(j)) : j[k] ?? "");
  return J.slice().sort((a, b) => { const x = v(a), y = v(b); return (x > y ? 1 : x < y ? -1 : 0) * d; });
}

export function allTabCount(st) {
  if (!A) return "…";
  const J = A.jobs.filter((j) => inPm(j, st.pm));
  return `${J.length} jobs · ${m$(J.reduce((s, j) => s + j.val, 0))}`;
}

export function allBody(st) {
  if (!A) return `<div class="card pdb-c text-sm">Loading every project…</div>`;
  return `<div class="pfo">
    <div class="pfo-strip" id="pfoStrip">${strip(st)}</div>
    <div class="pdb-kpis pfo-kpis" id="pfoKpis">${tiles(st)}</div>
    <div class="card pdb-c">
      <div class="pdb-hd"><h2>Projects</h2><span class="pdb-sub" id="pfoSub"></span>
        <span class="pfo-tools">
          <label class="pfo-lab">Year <select id="pfoYear" class="input pfo-sel">${years(st)}</select></label>
          <span class="pfo-acts" role="group" aria-label="Show only">${actBtns(st)}</span>
          <button type="button" class="pd-btn" id="pfoCsv">Download CSV</button>
        </span></div>
      <div class="pfo-scroll" id="pfoTable">${table(st)}</div>
      <div class="pfo-foot">Photos count files in the job's photo folders filed in the last 7 days, from the app or the nightly Google Drive copy (Drive files show up the morning after). "Last update" is the crew's Daily Update form.</div>
    </div></div>`;
}

function strip(st) {
  const J = base(st), f = F(st);
  const n = (k) => J.filter((j) => stageOf(j) === k), open = J.filter((j) => OPEN.has(stageOf(j)));
  const b = (k, l, c, sub, list) => `<button type="button" class="pfo-st" data-stage="${k}" aria-pressed="${f.stage === k}" style="--c:${c}" title="${esc(sub)}">
    <span class="l">${esc(l)}</span><span class="v">${list.length}</span><span class="m">${m$(list.reduce((s, j) => s + j.val, 0))}</span></button>`;
  return b("open", "All open", "#4f7f61", "every job not closed or canceled", open)
    + STAGES.map(([k, l, c, sub]) => b(k, l, c, sub, n(k))).join("")
    + b("all", "Everything", "#111827", "every project", J);
}

function tiles(st) {
  const J = rows(st), sum = (f) => J.reduce((s, j) => s + (f(j) || 0), 0);
  const val = sum((j) => j.val), bil = sum((j) => j.billed), paid = sum((j) => j.paid);
  const T = [
    ["Contract", m$(val), `${J.length} job${J.length === 1 ? "" : "s"} in this list`, "#4f7f61"],
    ["Invoiced", m$(bil), `<span class="pdb-mb"><i style="width:${pct(bil, val)}%"></i></span>${Math.round(pct(bil, val))}% of contract · ${m$(sum((j) => j.unbilled))} left to bill`, "#2563eb"],
    ["Collected", m$(paid), `${m$(sum((j) => j.ar))} in open invoices`, "#0891b2"],
    ["Crew pay still planned", m$(sum((j) => j.crew_left)), "unpaid lines on accepted estimates", "#d97706"],
    A.can_fin ? ["Cost to date", m$(sum((j) => j.cost)), `of ${m$(sum((j) => j.est_cost))} estimated cost · profit ${m$(sum((j) => j.profit))}`, "#7c3aed"]
      : ["Field activity", `${J.filter((j) => j.ph7).length} jobs`, "with photos filed this week", "#7c3aed"],
  ];
  return T.map(([l, v, c, h]) => `<div class="card pdb-kpi pfo-kpi" style="--hue:${h}"><span class="k">${l}</span><span class="v">${v}</span><span class="c">${c}</span></div>`).join("");
}

function years(st) {
  const ys = [...new Set(A.jobs.map(yearOf).filter(Boolean))].sort().reverse();
  return [`<option value="all">All</option>`, ...ys.map((y) => `<option ${F(st).year === y ? "selected" : ""}>${y}</option>`)].join("");
}

function actBtns(st) {
  const f = F(st);
  return [["", "All"], ["quiet", "On site, no photos or update"], ["flags", "Open flags"], ["tobill", "Finished, money to bill"]]
    .map(([k, l]) => `<button type="button" class="pfo-act" data-act="${k}" aria-pressed="${f.act === k}">${l}</button>`).join("");
}

const COLS = [
  ["name", "Job", ""], ["stage", "Stage", ""], ["pm", "PM", ""], ["s", "Start", ""], ["e", "Last day", ""],
  ["val", "Contract", "n"], ["billedp", "Billed", "n"], ["ar", "Open invoices", "n"], ["unbilled", "Left to bill", "n"],
  ["crew_left", "Crew pay left", "n"], ["ph7", "Field activity", ""], ["flags", "Flags", "n"],
];

function table(st) {
  const J = rows(st), f = F(st), today = pd(A.today);
  const cols = A.can_fin ? [...COLS, ["profit", "Profit", "n"]] : COLS;
  const head = cols.map(([k, l, c]) => `<th class="${c}"><button type="button" data-sort="${k}" aria-sort="${f.sort === k ? (f.dir > 0 ? "ascending" : "descending") : "none"}">${l}${f.sort === k ? (f.dir > 0 ? " ▲" : " ▼") : ""}</button></th>`).join("");
  const LIM = 400;
  const body = J.slice(0, LIM).map((j) => {
    const s = stageOf(j), bp = Math.round(pct(j.billed, j.val));
    const du = j.du_last ? Math.round((today - pd(j.du_last)) / DAY) : null;
    const act = s === "in_progress" || s === "ready_closeout" || s === "closing"
      ? `<span class="pfo-ph ${j.ph7 ? "on" : ""}">${j.ph7 ? `${j.ph7} photo${j.ph7 === 1 ? "" : "s"} this week` : "no photos this week"}</span>${j.ph_last && !j.ph7 ? `<small>last ${fd(j.ph_last)}</small>` : ""}${du != null ? `<small>update ${du === 0 ? "today" : du === 1 ? "yesterday" : `${du} days ago`}</small>` : ""}`
      : j.ph_last ? `<small>last photo ${fdy(j.ph_last)}</small>` : "";
    return `<tr data-job="${esc(j.id)}" data-stage="${s}" tabindex="0">
      <td class="pfo-job"><b>${esc(j.name)}</b><small>${esc(j.cust)}</small></td>
      <td><span class="pfo-chip" style="--c:${SC[s]}" title="${esc(j.why || "")}">${esc(j.label)}</span>${j.review ? `<small class="pfo-rv">re-review open</small>` : ""}</td>
      <td class="pfo-pm">${esc(j.pms.join(", ") || "—")}</td><td>${fdy(j.s)}</td><td>${fdy(j.e)}</td>
      <td class="n">${full$(j.val)}</td>
      <td class="n"><span class="pfo-bar" title="${full$(j.billed)} billed"><i style="width:${bp}%"></i></span>${bp}%</td>
      <td class="n">${j.ar ? full$(j.ar) : "—"}</td><td class="n">${j.unbilled ? full$(j.unbilled) : "—"}</td>
      <td class="n">${j.crew_left ? full$(j.crew_left) : "—"}</td>
      <td class="pfo-actcell">${act}</td>
      <td class="n">${j.flags ? `<span class="pfo-flag">⚑ ${j.flags}</span>` : ""}</td>
      ${A.can_fin ? `<td class="n">${j.profit ? full$(j.profit) : "—"}</td>` : ""}</tr>`;
  }).join("");
  return `<table class="pfo-t"><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${cols.length}" class="pfo-none">No projects match.</td></tr>`}</tbody></table>
    ${J.length > LIM ? `<div class="pfo-foot">Showing the first ${LIM} of ${J.length}. Narrow it with the stage, year or search.</div>` : ""}`;
}

function csv(st) {
  const J = rows(st);
  const H = ["Job", "Customer", "Stage", "Why", "PMs", "Crews", "Start", "Last day", "Contract", "Invoiced", "Collected", "Open invoices", "Left to bill", "Crew pay left", "Photos last 7 days", "Last photo", "Last daily update", "Open flags"];
  if (A.can_fin) H.push("Cost to date", "Estimated cost", "Profit");
  const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const L = J.map((j) => [j.name, j.cust, j.label, j.why, j.pms.join("; "), j.crews.join("; "), j.s, j.e, j.val, j.billed, j.paid, j.ar, j.unbilled, j.crew_left, j.ph7, j.ph_last, j.du_last, j.flags,
    ...(A.can_fin ? [j.cost, j.est_cost, j.profit] : [])].map(q).join(","));
  const blob = new Blob([[H.map(q).join(","), ...L].join("\r\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = `projects-${A.today}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// Wire the view inside `root`. openJob(id, row) is the dashboard's way to open a job.
export function wireAll(host, st, openJob) {
  const root = host.querySelector(".pfo");   // fresh element per render, so listeners never stack
  if (!root) return;
  const f = F(st);
  const redraw = () => {
    root.querySelector("#pfoStrip").innerHTML = strip(st);
    root.querySelector("#pfoKpis").innerHTML = tiles(st);
    root.querySelector("#pfoTable").innerHTML = table(st);
    root.querySelector(".pfo-acts").innerHTML = actBtns(st);
    const n = rows(st).length;
    root.querySelector("#pfoSub").textContent = `${n} job${n === 1 ? "" : "s"} · click a job to open it`;
  };
  root.addEventListener("click", (ev) => {
    const t = ev.target.closest("[data-stage],[data-sort],[data-act],#pfoCsv,tr[data-job]");
    if (!t || !root.contains(t)) return;
    if (t.matches("button[data-stage]")) { f.stage = t.dataset.stage; return redraw(); }
    if (t.dataset.sort) { f.dir = f.sort === t.dataset.sort ? -f.dir : (t.dataset.sort === "name" || t.dataset.sort === "pm" ? 1 : -1); f.sort = t.dataset.sort; return redraw(); }
    if (t.dataset.act != null && t.matches("button")) { f.act = t.dataset.act; return redraw(); }
    if (t.id === "pfoCsv") return csv(st);
    if (t.matches("tr[data-job]")) openJob(t.dataset.job, A.jobs.find((j) => j.id === t.dataset.job));
  });
  root.addEventListener("keydown", (ev) => {
    const tr = ev.target.closest && ev.target.closest("tr[data-job]");
    if (tr && ev.key === "Enter") openJob(tr.dataset.job, A.jobs.find((j) => j.id === tr.dataset.job));
  });
  root.querySelector("#pfoYear").addEventListener("change", (ev) => { f.year = ev.target.value; redraw(); });
  redraw();
}

// Refresh hook for the dashboard's Refresh button.
export function refreshAll(st, root, openJob) {
  return loadAll(true).then(() => { if (root) { root.innerHTML = allBody(st); wireAll(root, st, openJob); } });
}
