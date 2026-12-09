// Entity detail (Phase 2) — per estimate/job/project document workspace that
// mirrors OPI's Google Drive 9-folder structure. Reached by clicking a
// Customers-table row. Folders gated by stage (estimates: 1-5; jobs/projects:
// all). Upload / download / delete per folder. Backed by /api/documents.
import { shareChip, handleShareClick } from "../utils/doc-share.js";
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml } from "../utils/html.js";
import { driveSourceHtml } from "../utils/drive-link.js";
import { openDocViewer } from "../utils/doc-viewer.js";
import { mountKickoffPanel } from "./kickoff.js";
import { mountChangeOrdersPanel } from "./change-orders.js";
import { mountAssignmentPanel } from "./assignment-panel.js";
// 0062: non-working day math for the Overview days-remaining calculator.
import { countNonWorkingBetween } from "../utils/nonworking.js";
import { mountBillingPanel, prefetchBilling, dropBillingPrefetch } from "./billing.js";
// 0078: "On hold until …" pill on the project header.
import { loadHolds, holdPillHtml } from "../utils/hold.js";

const TYPE_STYLE = {
  estimate: "bg-blue-100 text-blue-700",
  job: "bg-violet-100 text-violet-700",
  project: "bg-emerald-100 text-emerald-700",
};
const CHEV = `<svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 6l6 6-6 6"/></svg>`;
const FOLDER_ICON = `<svg class="size-4 text-amber-500" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>`;
const FILE_ICON = `<svg class="size-4 text-black/40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`;
const UPLOAD_ICON = `<svg class="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`;
const TRASH_ICON = `<svg class="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`;
const EYE_ICON = `<svg class="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>`;
const DOWNLOAD_ICON =`<svg class="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`;

function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB"]; let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}
function fmtDate(v) { return v ? String(v).slice(0, 10) : ""; }
const fmtMoney = (n) => (n == null || n === "" ? "—" : "$" + Math.round(Number(n)).toLocaleString());

// Operational status → label + pill (mirrors the Projects hub).
const OP_STATUS = {
  needs_assignment: { label: "Needs assignment", cls: "bg-amber-100 text-amber-800" },
  assigned:         { label: "Assigned",         cls: "bg-slate-200 text-slate-700" },
  scheduled:        { label: "Scheduled",        cls: "bg-sky-100 text-sky-800" },
  in_progress:      { label: "In progress",      cls: "bg-indigo-100 text-indigo-800" },
  on_hold:          { label: "On hold",          cls: "bg-slate-200 text-slate-700" },
  complete:         { label: "Complete",         cls: "bg-emerald-100 text-emerald-800" },
  canceled:         { label: "Canceled",         cls: "bg-black/10 text-black/50" },
};
const opStatusBadge = (s) => {
  const m = OP_STATUS[s] || { label: s || "—", cls: "bg-black/10 text-black/50" };
  return `<span class="text-[11px] font-semibold rounded px-2 py-0.5 ${m.cls}">${escapeHtml(m.label)}</span>`;
};

// Where "← Back" should return to. Defaults to Customers, but a page that
// linked here (e.g. the Pipeline's project link) can set `opi_entity_back`
// scoped to this exact entity so we send the user back where they came from,
// preserving that page's remembered view.
const BACK_LABELS = {
  "#/projects": "All Projects", "#/tracker": "Ashley's Tracker", "#/customers": "Customers",
  "#/pipeline": "Pipeline", "#/schedule": "Schedules", "#/assignment": "Assignments",
  "#/financials": "Financials", "#/cashflow": "Cash Flow",
  "#/pm": "Projects Dashboard",
};
function resolveBackLink(entityType, entityId) {
  // The page the user actually came from (tracked by the router) wins.
  try {
    const prev = sessionStorage.getItem("opi_prev_route") || "";
    const base = prev.split("?")[0];
    const label = BACK_LABELS[base] || (base.startsWith("#/pm/") ? "Projects Dashboard" : null);
    if (label && !prev.startsWith("#/entity/")) return { hash: prev, label };
  } catch (_) {}
  // Fallback (e.g. after a reload): a hint left by the page that linked here.
  try {
    const b = JSON.parse(sessionStorage.getItem("opi_entity_back") || "null");
    if (b && b.entity === `${entityType}/${entityId}` && b.hash && b.label) {
      return { hash: b.hash, label: b.label };
    }
  } catch (_) {}
  return entityType === "project" ? { hash: "#/projects", label: "All Projects" } : { hash: "#/pm", label: "Projects Dashboard" };   // Customers retired 12/9
}

export async function entityDetailPage(routeFn, { entityType, entityId }) {
  const back = resolveBackLink(entityType, entityId);
  let data;
  try { data = await api(`/documents/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`); }
  catch (e) {
    mount(`<div class="w-full"><div class="card p-5 text-sm text-red-700">Failed to load documents: ${escapeHtml(e?.message || String(e))}</div><div class="mt-3"><a href="${back.hash}" class="text-sm font-semibold text-blue-600 hover:underline">← Back to ${escapeHtml(back.label)}</a></div></div>`, routeFn);
    return;
  }
  const entity = data.entity || {};
  const tree = data.tree || [];
  let files = data.files || {};                       // { folderKey: [ {id, filename, ...} ] }
  const expanded = new Set();                          // all folders collapsed by default

  // count files within a node, including descendants (so container folders show totals)
  const countDeep = (node) => {
    let n = (files[node.key] || []).length;
    (node.children || []).forEach(c => { n += countDeep(c); });
    return n;
  };

  const fileRow = (f) => `
    <div class="flex items-center gap-2 py-1.5 pr-2 group">
      ${FILE_ICON}
      <div class="min-w-0 flex-1">
        <button type="button" data-view="${f.id}" data-vname="${escapeHtml(f.filename || "")}" class="block max-w-full truncate text-left text-xs font-medium text-ink-900 hover:text-blue-600 hover:underline" title="View ${escapeHtml(f.filename || "")}">${escapeHtml(f.filename || "(unnamed)")}</button>
        <div class="text-[10px] text-black/45">${f.link_only ? "Google file" : fmtBytes(f.size_bytes)}${f.created_at ? " · " + fmtDate(f.created_at) : ""}${f.uploaded_by ? " · " + escapeHtml(f.uploaded_by) : ""}${f.from_drive ? " · " + driveSourceHtml(f) : ""}</div>
      </div>
      <button type="button" data-view="${f.id}" data-vname="${escapeHtml(f.filename || "")}" title="View" class="inline-flex h-7 w-7 items-center justify-center rounded-lg text-black/45 hover:bg-black/5 hover:text-blue-600">${EYE_ICON}</button>
      ${shareChip(f)}
      <button type="button" data-dl="${f.id}" title="Download" class="inline-flex h-7 w-7 items-center justify-center rounded-lg text-black/45 hover:bg-black/5 hover:text-blue-600">${DOWNLOAD_ICON}</button>
      <button type="button" data-del="${f.id}" data-dname="${escapeHtml(f.filename || "")}" title="Delete" class="inline-flex h-7 w-7 items-center justify-center rounded-lg text-black/40 hover:bg-red-50 hover:text-red-600">${TRASH_ICON}</button>
    </div>`;

  const renderNode = (node, depth) => {
    const open = expanded.has(node.key);
    const fls = files[node.key] || [];
    const deep = countDeep(node);
    const subCount = (node.children || []).length;
    const hasKids = subCount > 0;
    const pad = 8 + depth * 18;
    const folderBadge = subCount ? `<span class="ml-2 inline-flex rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">${subCount} folder${subCount === 1 ? "" : "s"}</span>` : "";
    const fileBadge = deep ? `<span class="ml-1.5 inline-flex rounded-full bg-black/[0.06] px-1.5 py-0.5 text-[10px] font-semibold text-black/55">${deep} file${deep === 1 ? "" : "s"}</span>` : "";
    return `
      <div data-node="${escapeHtml(node.key)}">
        <div class="flex items-center gap-2 border-b border-black/5 py-2 hover:bg-black/[0.015]" data-drop="${escapeHtml(node.key)}" data-drop-label="${escapeHtml(node.label)}" style="padding-left:${pad}px;padding-right:8px">
          <button type="button" data-toggle="${escapeHtml(node.key)}" class="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-black/40 hover:bg-black/5">
            <span class="inline-flex transition-transform ${open ? "rotate-90" : ""}">${CHEV}</span>
          </button>
          ${FOLDER_ICON}
          <button type="button" data-toggle="${escapeHtml(node.key)}" class="min-w-0 flex-1 text-left">
            <span class="text-xs font-bold text-ink-900">${escapeHtml(node.label)}</span>${folderBadge}${fileBadge}
          </button>
          <button type="button" data-up="${escapeHtml(node.key)}" class="inline-flex items-center gap-1 rounded-lg border border-black/10 bg-white px-2 py-1 text-[11px] font-semibold text-black/70 hover:bg-black/5">${UPLOAD_ICON} Upload</button>
        </div>
        <div data-body="${escapeHtml(node.key)}" class="${open ? "" : "hidden"}">
          ${fls.length ? `<div style="padding-left:${pad + 26}px">${fls.map(fileRow).join("")}</div>`
            : (!hasKids ? `<div class="text-[11px] text-black/35 py-1.5" style="padding-left:${pad + 26}px">No files yet.</div>` : "")}
          ${(node.children || []).map(c => renderNode(c, depth + 1)).join("")}
        </div>
      </div>`;
  };

  const renderTree = () => {
    const host = document.getElementById("docTree");
    if (host) host.innerHTML = tree.map(n => renderNode(n, 0)).join("");
  };

  const refetch = async () => {
    const d = await api(`/documents/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`);
    files = d.files || {};
    renderTree();
  };

  const typeBadge = `<span class="inline-flex rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${TYPE_STYLE[entityType] || "bg-black/10 text-black/50"}">${escapeHtml(entityType)}</span>`;
  const isProject = entityType === "project";   // only projects get the Kickoff tab
  let activeTab = "documents";

  mount(`
    <div class="w-full">
      <div class="mb-3 flex items-center gap-4">
        <a href="${back.hash}" class="inline-flex items-center gap-1 text-xs font-semibold text-white/60 hover:text-white">← Back to ${escapeHtml(back.label)}</a>
      </div>
      <div class="card flex flex-col overflow-hidden" style="height: calc(100vh - 150px); min-height: 420px;">
        <div class="shrink-0 px-4 sm:px-5 pt-4 border-b border-black/10">
          <div class="flex items-center gap-2 flex-wrap">
            ${typeBadge}
            <div class="text-base font-extrabold text-ink-900">${escapeHtml(entity.name || "Entity")}</div>
            ${isProject ? `<span id="edHoldPill"></span>` : ""}
          </div>
          <div class="text-xs text-black/50 mt-0.5 ${isProject ? "mb-2" : "pb-3"}">${escapeHtml(entity.customer_name || "")}</div>
          ${isProject ? `<div id="tabBar" class="flex gap-1 -mb-px"></div>` : ""}
        </div>
        <div id="tabBody" class="flex-1 overflow-auto"></div>
      </div>
    </div>`, routeFn);

  // 0078: hold pill — refreshed after hold changes in the Assignment tab.
  async function refreshHoldPill(force) {
    const el = document.getElementById("edHoldPill");
    if (!el) return;
    const { byEntity } = await loadHolds(force);
    el.innerHTML = holdPillHtml(byEntity.get(String(entityId)));
  }
  if (isProject) refreshHoldPill(false);

  // "Go to Projects" surfaces this project on the hub (All filter, searched to it).
  if (isProject) {
    document.getElementById("edGoProjects")?.addEventListener("click", () => {
      const jobNo = ((entity.name || "").match(/^\s*(\d+)/) || [])[1] || entity.name || "";
      try { sessionStorage.setItem("opi_hub_state", JSON.stringify({ statusFilter: "all", search: jobNo, open: [], sortKey: "project_name", sortDir: "asc" })); } catch (_) {}
    });
  }

  // ── documents tab ───────────────────────────────────────────────────────────
  // Drag & drop into a folder row: validate, then the SAME upload POST the
  // Upload button uses, one file at a time with a per-file corner toast.
  function docToast() {
    const t = document.createElement("div");
    t.className = "doc-toast";
    document.body.appendChild(t);
    return { set(html) { t.innerHTML = html; }, done(ms) { setTimeout(() => t.remove(), ms || 2600); } };
  }
  async function handleDocDrop(fileList, folder, folderLabel) {
    const all = [...(fileList || [])];
    if (!all.length) return;
    const bad = [], good = [];
    for (const f of all) {
      if (f.size > 100 * 1024 * 1024) bad.push(`${f.name} — over the 100 MB limit`);
      else if (f.size === 0 && !f.type) bad.push(`${f.name} — empty file (folders can't be dropped)`);
      else good.push(f);
    }
    const toast = docToast();
    let ok = 0; const fail = [];
    for (let i = 0; i < good.length; i++) {
      toast.set(`<b>Uploading to ${escapeHtml(folderLabel)}…</b><br>${escapeHtml(good[i].name)} · file ${i + 1} of ${good.length}`);
      try {
        const fd = new FormData();
        fd.append("file", good[i]);
        await api(`/documents/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}?folder=${encodeURIComponent(folder)}`, { method: "POST", body: fd });
        ok++;
      } catch (err) { fail.push(`${good[i].name} — ${err?.message || "upload failed"}`); }
    }
    const bits = [];
    if (ok) bits.push(`✓ ${ok} file${ok === 1 ? "" : "s"} uploaded to ${escapeHtml(folderLabel)}`);
    for (const b of [...fail, ...bad]) bits.push(`✕ ${escapeHtml(b)}`);
    toast.set(bits.join("<br>") || "Nothing to upload.");
    toast.done(bad.length || fail.length ? 7000 : 2600);
    if (ok) { expanded.add(folder); try { await refetch(); } catch (_) {} }
  }
  function attachDocDropTargets(host) {
    let hover = null;
    const clear = () => { if (hover) { hover.classList.remove("doc-drop-hover"); hover = null; } };
    const isFiles = (e) => !!e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
    const disarm = () => { host.classList.remove("doc-drop-armed"); clear(); };
    host.addEventListener("dragenter", (e) => { if (isFiles(e)) host.classList.add("doc-drop-armed"); });
    host.addEventListener("dragover", (e) => {
      if (isFiles(e)) host.classList.add("doc-drop-armed");
      const row = e.target.closest("[data-drop]");
      if (!row) { clear(); return; }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      if (hover !== row) { clear(); row.classList.add("doc-drop-hover"); hover = row; }
    });
    host.addEventListener("dragleave", (e) => {
      if (!host.contains(e.relatedTarget)) { disarm(); return; }
      if (hover && !hover.contains(e.relatedTarget)) clear();
    });
    host.addEventListener("drop", (e) => {
      const row = e.target.closest("[data-drop]");
      disarm();
      if (!row) return;
      e.preventDefault();
      handleDocDrop(e.dataTransfer && e.dataTransfer.files,
                    row.getAttribute("data-drop"),
                    row.getAttribute("data-drop-label") || row.getAttribute("data-drop"));
    });
  }
  function attachDocHandlers() {
    const host = document.getElementById("docTree");
    if (!host) return;
    host.addEventListener("click", async (e) => {
      const tog = e.target.closest("[data-toggle]");
      if (tog) {
        const k = tog.getAttribute("data-toggle");
        expanded.has(k) ? expanded.delete(k) : expanded.add(k);
        renderTree();
        return;
      }
      const up = e.target.closest("[data-up]");
      if (up) {
        const folder = up.getAttribute("data-up");
        const input = document.createElement("input");
        input.type = "file";
        input.onchange = async () => {
          const file = input.files?.[0];
          if (!file) return;
          const fd = new FormData();
          fd.append("file", file);
          up.disabled = true; up.textContent = "Uploading…";
          try {
            await api(`/documents/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}?folder=${encodeURIComponent(folder)}`, { method: "POST", body: fd });
            expanded.add(folder);
            await refetch();
          } catch (err) { alert(`Upload failed: ${err.message}`); renderTree(); }
        };
        input.click();
        return;
      }
      const vw = e.target.closest("[data-view]");
      if (vw) {
        openDocViewer({ id: Number(vw.getAttribute("data-view")), filename: vw.getAttribute("data-vname") || "" });
        return;
      }
      if (await handleShareClick(e, (id) => Object.values(files).flat().find((x) => String(x.id) === String(id)))) return;
      const dl = e.target.closest("[data-dl]");
      if (dl) {
        try {
          const res = await api(`/documents/file/${dl.getAttribute("data-dl")}/url?download=1`);
          if (res.url) window.open(res.url, "_blank");
        } catch (err) { alert(`Could not open file: ${err.message}`); }
        return;
      }
      const del = e.target.closest("[data-del]");
      if (del) {
        const name = del.getAttribute("data-dname") || "this file";
        if (!confirm(`Delete "${name}"? This cannot be undone.`)) return;
        try {
          await api(`/documents/file/${del.getAttribute("data-del")}`, { method: "DELETE" });
          await refetch();
        } catch (err) { alert(`Delete failed: ${err.message}`); }
        return;
      }
    });
  }

  function showDocuments() {
    const body = document.getElementById("tabBody");
    body.innerHTML = `<div class="doc-drop-hint"><span class="doc-drop-hint-icon">⇪</span><span><b>Drag &amp; drop</b> files from your computer onto any folder below — or use the folder's <b>Upload</b> button.</span></div><div id="docTree"></div>`;
    renderTree();
    attachDocHandlers();
    const host = document.getElementById("docTree");
    if (host) attachDocDropTargets(host);
  }

  // The kickoff checklists are filled in on the PM Portal; the office sees a
  // read-only copy.
  function showKickoff() {
    const body = document.getElementById("tabBody");
    body.innerHTML = "";
    mountKickoffPanel(body, entityId, { readOnly: true });
  }

  function showBilling() {
    const body = document.getElementById("tabBody");
    body.innerHTML = "";
    mountBillingPanel(body, entityId);
  }

  function showChangeOrders() {
    const body = document.getElementById("tabBody");
    body.innerHTML = "";
    mountChangeOrdersPanel(body, entityId);
  }

  // ── overview tab (Projects-hub Phase 2: the project's operational snapshot) ──
  let _ovProj = null, _ovFin = null, _ovBundle = null;   // cached across tab switches
  async function ensureProjectData() {
    if (_ovProj === null) {
      const [pb, ff] = await Promise.all([
        api("/projects/basic"),
        api("/projects/financials").catch(() => ({ financials: [] })),
      ]);
      _ovProj = (pb.projects || []).find(p => String(p.project_qbo_id) === String(entityId)) || {};
      _ovFin = (ff.financials || []).find(f => String(f.qbo_customer_id) === String(_ovProj.qbo_customer_id)) || {};
    }
    return _ovProj;
  }
  // CR5 B2: the Work Crew two-column block (Company · Boss | Lead) needs the
  // company/boss/lead split, which /projects/basic's "Company · Lead" strings
  // don't carry — the assignment bundle (same feed the Assignment tab uses)
  // does. Fetched once, invalidated together with _ovProj on assignment edits.
  // false = fetch failed (render falls back to the all_work_crews strings).
  async function ensureOvBundle() {
    if (_ovBundle === null && _ovProj && _ovProj.qbo_customer_id) {
      try { _ovBundle = await api(`/assignment/bundle?qbo_customer_id=${encodeURIComponent(_ovProj.qbo_customer_id)}`); }
      catch (_) { _ovBundle = false; }
    }
    return _ovBundle;
  }
  async function showOverview() {
    const body = document.getElementById("tabBody");
    body.innerHTML = `<div class="p-4 text-sm text-black/40">Loading…</div>`;
    try {
      await ensureProjectData();
      await ensureOvBundle();
      if (activeTab !== "overview") return; // user switched tabs while loading — don't clobber
      body.innerHTML = overviewHtml(_ovProj, _ovFin, _ovBundle);
      wireOverview();
    } catch (e) {
      if (activeTab !== "overview") return;
      body.innerHTML = `<div class="p-4 text-sm text-red-600">Failed to load overview: ${escapeHtml(e?.message || String(e))}</div>`;
    }
  }
  async function showAssignment() {
    const body = document.getElementById("tabBody");
    body.innerHTML = `<div class="p-4 text-sm text-black/40">Loading…</div>`;
    try {
      const proj = await ensureProjectData();
      if (activeTab !== "assignment") return; // switched away while loading
      if (!proj || !proj.qbo_customer_id) {
        body.innerHTML = `<div class="p-4 text-sm text-black/50">This project isn't linked to an assignable record yet.</div>`;
        return;
      }
      // 2026-12-02 (page review step 3): read-only here. Project Setup is where
      // dates, PMs and crews are edited (same editor), so All Projects doesn't
      // become a second place to change them. `inert` keeps every control
      // visible but not clickable or focusable.
      body.innerHTML = `
        <div class="m-3 mb-0 rounded-xl border border-sky-200 bg-sky-50 px-4 py-2.5 text-sm text-sky-900 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>Read-only here. Dates, PMs, crews, holds and cancelling are edited in Project Setup.</span>
          <a class="font-semibold underline" href="#/setup?job=${encodeURIComponent(entityId)}">Edit in Project Setup</a>
        </div>
        <div class="ap-readonly" inert></div>`;
      mountAssignmentPanel(body.querySelector(".ap-readonly"), proj.qbo_customer_id, () => {});
    } catch (e) {
      body.innerHTML = `<div class="p-4 text-sm text-red-600">Failed to load assignment: ${escapeHtml(e?.message || String(e))}</div>`;
    }
  }
  // ── CR5 B2 helpers: local-date math + M/D/YY for the timeline + true end ──
  const ovDayDiff = (a, b) => {
    const pa = String(a).slice(0, 10).split("-").map(Number), pb = String(b).slice(0, 10).split("-").map(Number);
    if (pa.length !== 3 || pb.length !== 3 || !pa[0] || !pb[0]) return null;
    return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 864e5);
  };
  const fmtMDY = (s) => {
    if (!s) return "—";
    const [y, m, d] = String(s).slice(0, 10).split("-");
    return (y && m && d) ? `${Number(m)}/${Number(d)}/${String(y).slice(-2)}` : "—";
  };
  const todayYmd = () => {
    const t = new Date();
    return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  };

  // 0062: the project's non-working config — union of the bundle's schedule
  // items' non_working ({weekends_off, dates}); null when none.
  function projectNonWorking(bundle) {
    let weekends = false;
    const dates = new Set();
    for (const it of (bundle?.schedule_items || [])) {
      const nw = it.non_working;
      if (!nw || (it.status || "") === "canceled") continue;
      weekends = weekends || !!nw.weekends_off;
      for (const d of (nw.dates || [])) dates.add(String(d).slice(0, 10));
    }
    if (!weekends && !dates.size) return null;
    return { weekends_off: weekends, dates: [...dates].sort() };
  }

  // Timeline: start → scheduled end (solid) → true end (hatched overage
  // segment), a TODAY marker (clamped to an edge when outside the range) and
  // a calculator line ("starts in N days" / "N days remaining (M with
  // overage)" / "ended N days ago"). Text labels always; real CSS (.ovtl-*).
  // 0062: non-working days subtract from the remaining counts — the line
  // reads "N working days remaining (M with overage)" when exclusions exist.
  // The bar keeps its calendar span (no hatching for day-offs there).
  function timelineHtml(p, bundle) {
    const s = p.start_date && String(p.start_date).slice(0, 10);
    const e = p.end_date && String(p.end_date).slice(0, 10);
    if (!s || !e) return "";
    let te = p.true_end_date ? String(p.true_end_date).slice(0, 10) : e;
    if (ovDayDiff(e, te) < 0) te = e;                    // never earlier than the end
    const od = ovDayDiff(e, te) || 0;
    const total = Math.max(1, ovDayDiff(s, te));
    const mainPct = Math.max(0, Math.min(100, ((ovDayDiff(s, e) || 0) / total) * 100));
    const today = todayYmd();
    const tPos = ovDayDiff(s, today);
    const tPct = Math.max(0, Math.min(100, (tPos / total) * 100));
    const nw = projectNonWorking(bundle);
    let calc;
    if (tPos < 0) calc = `starts in ${-tPos} day${tPos === -1 ? "" : "s"}`;
    else if (ovDayDiff(today, te) >= 0) {
      let rem = Math.max(0, ovDayDiff(today, e));
      let remOd = Math.max(0, ovDayDiff(today, te));
      let unit = "day";
      if (nw) {
        // exclusions in (today, end] / (today, true end]
        rem = Math.max(0, rem - countNonWorkingBetween(nw, today, e));
        remOd = Math.max(0, remOd - countNonWorkingBetween(nw, today, te));
        unit = "working day";
      }
      calc = `${rem} ${unit}${rem === 1 ? "" : "s"} remaining${od > 0 ? ` (${remOd} with overage)` : ""}`;
    } else {
      const ago = ovDayDiff(te, today);
      calc = `ended ${ago} day${ago === 1 ? "" : "s"} ago`;
    }
    const outside = tPos < 0 || ovDayDiff(today, te) < 0;
    return `
      <div class="ovtl-wrap">
        <div class="ovtl-track">
          <div class="ovtl-main" style="width:${mainPct}%"></div>
          ${od > 0 ? `<div class="ovtl-od" style="left:${mainPct}%;width:${100 - mainPct}%" title="${od} overage day${od === 1 ? "" : "s"}"></div>` : ""}
          <div class="ovtl-today ${outside ? "ovtl-today-out" : ""}" style="left:${tPct}%"><span class="ovtl-today-lbl">today</span></div>
        </div>
        <div class="ovtl-ends">
          <span>start ${escapeHtml(fmtMDY(s))}</span>
          <span>${od > 0
            ? `end ${escapeHtml(fmtMDY(e))} · <b>true end ${escapeHtml(fmtMDY(te))}</b> <span class="ovtl-odchip">+${od} od</span>`
            : `end ${escapeHtml(fmtMDY(e))}`}</span>
        </div>
        <div class="ovtl-calc">${escapeHtml(calc)}</div>
      </div>`;
  }

  // Work Crew two columns: "Company · Boss" | "Lead" ("lead TBD" when unset),
  // from the assignment bundle (companies carry boss_name; schedule items carry
  // company_id/lead_crew_id). Falls back to the "Company · Lead" strings from
  // /projects/basic when the bundle isn't available.
  function workCrewRows(p, bundle) {
    const rows = [];
    if (bundle && bundle.schedule_items) {
      const companies = bundle.companies || [];
      const crews = bundle.work_crews || [];
      const nameOf = (id) => {
        const c = crews.find((x) => String(x.id) === String(id));
        return c ? c.name : null;
      };
      const seen = new Set();
      for (const it of bundle.schedule_items) {
        for (const e of (it.active_work_crews || [])) {
          const co = companies.find((c) => String(c.id) === String(e.company_id));
          const coLabel = co ? `${co.name}${co.boss_name ? ` · ${co.boss_name}` : ""}`
                             : (e.company_id != null ? (nameOf(e.company_id) || `Company #${e.company_id}`) : "—");
          const lead = e.lead_crew_id != null ? (nameOf(e.lead_crew_id) || `Crew #${e.lead_crew_id}`) : null;
          const key = `${coLabel}|${lead || ""}`;
          if (seen.has(key)) continue;
          seen.add(key);
          rows.push({ company: coLabel, lead });
        }
      }
    }
    if (!rows.length) {
      // fallback: "Company · Lead" csv strings (no boss info available)
      for (const s of String(p.all_work_crews || "").split(",").map((x) => x.trim()).filter(Boolean)) {
        const parts = s.split("·").map((x) => x.trim());
        rows.push({ company: parts[0] || s, lead: parts[1] && parts[1] !== "lead TBD" ? parts[1] : null });
      }
    }
    return rows;
  }

  function overviewHtml(p, f, bundle) {
    const fact = (label, val, opts = {}) => `
      <div>
        <div class="text-[10px] font-bold uppercase tracking-wide text-black/40">${escapeHtml(label)}</div>
        <div class="text-sm font-semibold ${opts.color || "text-ink-900"} mt-0.5">${val}</div>
      </div>`;
    const dash = (s) => (s == null || s === "" ? "—" : escapeHtml(String(s)));
    // CR5 B2 facts: Contract value (estimate_line_amt) · Est. expenses
    // (estimate_cost_amt, actual = expense_line_amt in parens) · Est. profit
    // (line − cost, actual = actual_profit in parens). Actual-in-parens reads
    // red when worse than the estimate (expenses over / profit under), green
    // when better — with a text label always ("actual …").
    const contractValue = f ? (Number(f.estimate_line_amt) || 0) : null;
    const estExp = f ? (Number(f.estimate_cost_amt) || 0) : null;
    const actExp = f ? (Number(f.expense_line_amt) || 0) : null;
    const estProfit = (contractValue != null && estExp != null) ? contractValue - estExp : null;
    const actProfit = f && f.actual_profit != null ? Number(f.actual_profit) : null;
    const paren = (act, worse) => act == null ? ""
      : ` <span class="text-xs font-semibold ${worse ? "text-red-600" : "text-emerald-700"}">(actual ${fmtMoney(act)})</span>`;
    const expFact = estExp == null ? "—"
      : `${fmtMoney(estExp)}${paren(actExp, actExp != null && actExp > estExp + 0.5)}`;
    const profitFact = estProfit == null ? "—"
      : `${fmtMoney(estProfit)}${paren(actProfit, actProfit != null && actProfit < estProfit - 0.5)}`;
    // True end (end + overage) — only shown when overage pushes past the end.
    const od = (p.true_end_date && p.end_date) ? (ovDayDiff(p.end_date, p.true_end_date) || 0) : 0;
    const quote = p.linked_quote_number
      ? `<button data-view-quote="${escapeHtml(String(p.linked_quote_number))}" class="text-blue-700 hover:underline font-semibold">#${escapeHtml(String(p.linked_quote_number))} →</button>`
      : `<span class="text-black/40">— not linked</span>`;
    const crewRows = workCrewRows(p, bundle);
    const crewBlock = `
      <div class="mt-5 pt-4 border-t border-black/10">
        <div class="text-[10px] font-bold uppercase tracking-wide text-black/40 mb-1.5">Work Crew</div>
        ${crewRows.length ? `
          <div class="ovcrew">
            <div class="ovcrew-h">Company · Boss</div><div class="ovcrew-h">Lead</div>
            ${crewRows.map((r) => `
              <div class="ovcrew-c">${escapeHtml(r.company)}</div>
              <div class="ovcrew-c">${r.lead ? escapeHtml(r.lead) : `<span class="ovcrew-tbd">lead TBD</span>`}</div>`).join("")}
          </div>` : `<div class="text-sm text-black/40">No crew assigned yet.</div>`}
      </div>`;
    return `
      <div class="p-4 sm:p-5 max-w-4xl">
        <div class="flex items-center gap-3 mb-4">
          ${p.life ? `<span class="text-[11px] font-semibold rounded px-2 py-0.5 ${{ setup: "bg-amber-100 text-amber-800", ready: "bg-sky-100 text-sky-800", in_progress: "bg-emerald-100 text-emerald-800", closing: "bg-amber-100 text-amber-800", closed: "bg-black/10 text-black/60", on_hold: "bg-rose-100 text-rose-800", canceled: "bg-black/10 text-black/50" }[p.life.status] || "bg-black/10 text-black/50"}">${escapeHtml(p.life.label)}</span>` : opStatusBadge(p.operational_status)}
          <span class="text-xs text-black/45">${p.life && p.life.why ? escapeHtml(p.life.why) : "Status follows the job's dates, setup and closeout"}</span>
        </div>
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-4">
          ${fact("Start", dash(fmtDate(p.start_date)))}
          ${fact("End", dash(fmtDate(p.end_date)))}
          ${od > 0 ? fact("True end", `${escapeHtml(fmtMDY(p.true_end_date))} <span class="ovtl-odchip">+${od} od</span>`) : ""}
          ${fact("Linked quote", quote)}
          ${fact("Project Manager", dash(p.all_project_managers || p.primary_project_manager))}
          ${fact("Documents", `${p.file_count || 0} file${(p.file_count || 0) === 1 ? "" : "s"}`)}
          ${fact("Contract value", fmtMoney(contractValue))}
          ${fact("Est. expenses", expFact)}
          ${fact("Est. profit", profitFact, { color: (estProfit ?? 0) >= 0 ? "text-ink-900" : "text-red-600" })}
        </div>
        ${timelineHtml(p, bundle)}
        ${crewBlock}
        <div class="mt-5 pt-4 border-t border-black/10 flex flex-wrap gap-2">
          <button type="button" data-goto="financials" class="rounded-lg border border-black/15 px-3 py-1.5 text-xs font-semibold text-ink-900 hover:bg-black/5">Financials →</button>
          <button type="button" data-goto="billing" class="rounded-lg border border-black/15 px-3 py-1.5 text-xs font-semibold text-ink-900 hover:bg-black/5">Schedule →</button>
        </div>
      </div>`;
  }
  // Financial Breakdown by Item Type — Contract / Cost / Profit per item, with
  // drill-down to the underlying transactions. Mirrors the Financials page modal.
  const ITEM_ORDER = ["Contract Labor", "Materials", "Mgmt Travel", "Lodging", "Buffer", "Rentals", "Propane"];
  function financialsBreakdownHtml(d, f) {
    const est = d.estimate_line || {}, cost = d.estimate_cost || {}, inv = d.invoice_line || {}, exp = d.expense_line || {};
    const names = d.items || [];
    if (!names.length) return `<div class="p-4 sm:p-5 text-sm text-black/50">No item-type financial data for this project yet.</div>`;
    const ordered = [...ITEM_ORDER.filter((i) => names.includes(i)), ...names.filter((i) => !ITEM_ORDER.includes(i))];
    const N = (o, k) => Number(o[k] || 0);
    const m = (v) => (Math.abs(v) < 0.5 ? "—" : "$" + Math.round(v).toLocaleString("en-US"));
    const signed = (v, goodPositive = true) => {
      if (Math.abs(v) < 0.5) return `<span class="text-black/25">—</span>`;
      const good = goodPositive ? v >= 0 : v <= 0;
      return `<span class="${good ? "text-emerald-700" : "text-red-600"} font-semibold">${v >= 0 ? "+" : "−"}$${Math.abs(Math.round(v)).toLocaleString("en-US")}</span>`;
    };
    const pctTxt = (v) => (v == null ? "" : ` <span class="text-[10px] text-black/40">(${v >= 0 ? "" : "-"}${Math.abs(v).toFixed(1)}%)</span>`);

    // per-item + running totals
    let tEst = 0, tInv = 0, tCost = 0, tExp = 0;
    const rowsHtml = ordered.map((it) => {
      const e = N(est, it), i = N(inv, it), c = N(cost, it), x = N(exp, it);
      tEst += e; tInv += i; tCost += c; tExp += x;
      const contractDiff = i - e, contractPct = e ? (contractDiff / e) * 100 : null;
      const costDiff = c - x, costPct = c ? ((x - c) / c) * 100 : null;
      const projP = e - c, projPct = e ? (projP / e) * 100 : null;
      const actP = i - x, actPct = i ? (actP / i) * 100 : null;
      const hasDetail = e || i || c || x;
      return `
        <tr class="border-b border-black/5 hover:bg-black/[0.015]">
          <td class="py-1.5 pl-3 pr-2 whitespace-nowrap">${hasDetail ? `<button data-fin-item="${escapeHtml(it)}" class="text-black/25 hover:text-black/60 mr-1 align-middle"><svg data-fin-chev class="w-3 h-3 inline transition-transform" viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l6 5-6 5z"/></svg></button>` : `<span class="inline-block w-4"></span>`}<span class="font-semibold text-ink-900">${escapeHtml(it)}</span></td>
          <td class="py-1.5 px-2 text-right tabular-nums bg-slate-50">${m(e)}</td>
          <td class="py-1.5 px-2 text-right tabular-nums bg-slate-50">${m(i)}</td>
          <td class="py-1.5 px-2 text-right tabular-nums bg-slate-50">${signed(contractDiff)}${pctTxt(contractPct)}</td>
          <td class="py-1.5 px-2 text-right tabular-nums bg-orange-50/60">${m(c)}</td>
          <td class="py-1.5 px-2 text-right tabular-nums bg-orange-50/60">${m(x)}</td>
          <td class="py-1.5 px-2 text-right tabular-nums bg-orange-50/60">${signed(costDiff)}${pctTxt(costPct)}</td>
          <td class="py-1.5 px-2 text-right tabular-nums bg-emerald-50/60">${signed(projP)}${pctTxt(projPct)}</td>
          <td class="py-1.5 pr-3 px-2 text-right tabular-nums bg-emerald-50/60">${signed(actP)}${pctTxt(actPct)}</td>
        </tr>
        <tr data-fin-lines="${escapeHtml(it)}" hidden><td colspan="9" class="bg-black/[0.02] px-4 py-2 border-b border-black/5"><div data-fin-lines-body class="text-[11px] text-black/50">Loading…</div></td></tr>`;
    }).join("");

    const tcDiff = tInv - tEst, tcostDiff = tCost - tExp, tproj = tEst - tCost, tact = tInv - tExp;
    const th = (t, cls = "") => `<th class="py-1.5 px-2 text-right text-[10px] font-bold text-black/50 ${cls}">${t}</th>`;
    return `
      <div class="p-4 sm:p-5">
        <div class="mb-3">
          <div class="text-base font-extrabold text-ink-900">Financial Breakdown by Item Type</div>
          <div class="text-xs text-black/50 mt-0.5">Estimate vs. invoice vs. actual cost, by line-item type. Click an item to drill into its transactions.</div>
        </div>
        <div class="card overflow-x-auto">
          <table class="w-full text-[12px]" style="min-width:900px">
            <thead>
              <tr class="border-b border-black/10">
                <th class="py-1.5 pl-3 text-left text-[10px] font-bold text-black/40">Item</th>
                <th colspan="3" class="py-1.5 text-center text-[10px] font-extrabold uppercase tracking-wide text-slate-500 bg-slate-100">Contract</th>
                <th colspan="3" class="py-1.5 text-center text-[10px] font-extrabold uppercase tracking-wide text-orange-700/70 bg-orange-100/70">Cost</th>
                <th colspan="2" class="py-1.5 text-center text-[10px] font-extrabold uppercase tracking-wide text-emerald-700/80 bg-emerald-100/70">Profit</th>
              </tr>
              <tr class="border-b border-black/10">
                <th></th>
                ${th("Estimate", "bg-slate-50")}${th("Invoice", "bg-slate-50")}${th("Difference", "bg-slate-50")}
                ${th("Est. Cost Basis", "bg-orange-50/60")}${th("Expense", "bg-orange-50/60")}${th("Difference", "bg-orange-50/60")}
                ${th("Projected Profit", "bg-emerald-50/60")}${th("Actual Profit", "bg-emerald-50/60 pr-3")}
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
            <tfoot>
              <tr class="border-t-2 border-black/15 font-bold">
                <td class="py-2 pl-3 text-ink-900">Total</td>
                <td class="py-2 px-2 text-right tabular-nums bg-slate-100">${m(tEst)}</td>
                <td class="py-2 px-2 text-right tabular-nums bg-slate-100">${m(tInv)}</td>
                <td class="py-2 px-2 text-right tabular-nums bg-slate-100">${signed(tcDiff)}${pctTxt(tEst ? (tcDiff / tEst) * 100 : null)}</td>
                <td class="py-2 px-2 text-right tabular-nums bg-orange-100/70">${m(tCost)}</td>
                <td class="py-2 px-2 text-right tabular-nums bg-orange-100/70">${m(tExp)}</td>
                <td class="py-2 px-2 text-right tabular-nums bg-orange-100/70">${signed(tcostDiff)}${pctTxt(tCost ? ((tExp - tCost) / tCost) * 100 : null)}</td>
                <td class="py-2 px-2 text-right tabular-nums bg-emerald-100/70">${signed(tproj)}${pctTxt(tEst ? (tproj / tEst) * 100 : null)}</td>
                <td class="py-2 pr-3 px-2 text-right tabular-nums bg-emerald-100/70">${signed(tact)}${pctTxt(tInv ? (tact / tInv) * 100 : null)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div class="text-[11px] text-black/40 mt-3">Contract Difference = invoiced − estimated · Cost Difference = estimated cost − actual expense (green = under) · same figures as the Financials page, scoped to this project.</div>
      </div>`;
  }

  function wireFinancials() {
    const body = document.getElementById("tabBody");
    const cache = {};
    body?.querySelectorAll("[data-fin-item]").forEach((btn) => btn.addEventListener("click", async () => {
      const it = btn.getAttribute("data-fin-item");
      const row = body.querySelector(`[data-fin-lines="${CSS.escape(it)}"]`);
      const chev = btn.querySelector("[data-fin-chev]");
      if (!row) return;
      const opening = row.hidden;
      row.hidden = !opening;
      if (chev) chev.style.transform = opening ? "rotate(90deg)" : "";
      if (!opening) return;
      const bodyEl = row.querySelector("[data-fin-lines-body]");
      if (cache[it]) { bodyEl.innerHTML = cache[it]; return; }
      try {
        const r = await api("/projects/financials/by-item/lines", { method: "POST", body: JSON.stringify({ project_qbo_ids: [String(entityId)], item_name: it, kind: "expense" }) });
        const lines = r.lines || [];
        cache[it] = lines.length
          ? `<table class="w-full text-[11px]"><thead><tr class="text-left text-black/40"><th class="py-1 pr-3 font-bold">Date</th><th class="py-1 pr-3 font-bold">Vendor / source</th><th class="py-1 pr-3 font-bold">Description</th><th class="py-1 text-right font-bold">Amount</th></tr></thead><tbody>${lines.map((l) => `<tr class="border-t border-black/5"><td class="py-1 pr-3 tabular-nums text-black/60">${escapeHtml(String(l.txn_date || l.date || "—").slice(0, 10))}</td><td class="py-1 pr-3">${escapeHtml(l.vendor || l.name || "—")}</td><td class="py-1 pr-3 text-black/55 max-w-[300px] truncate">${escapeHtml(l.description || "")}</td><td class="py-1 text-right tabular-nums font-semibold">$${Math.round(Number(l.amount || 0)).toLocaleString("en-US")}</td></tr>`).join("")}</tbody></table>`
          : `<span class="text-black/40">No actual-expense transactions for ${escapeHtml(it)} yet.</span>`;
        bodyEl.innerHTML = cache[it];
      } catch (e) { bodyEl.innerHTML = `<span class="text-red-600">Failed to load detail.</span>`; }
    }));
  }

  async function showFinancials() {
    const body = document.getElementById("tabBody");
    body.innerHTML = `<div class="p-4 text-sm text-black/40">Loading financials…</div>`;
    try {
      const d = await api("/projects/financials/by-item", { method: "POST", body: JSON.stringify({ project_qbo_ids: [String(entityId)] }) });
      if (activeTab !== "financials") return;
      body.innerHTML = financialsBreakdownHtml(d, _ovFin);
      wireFinancials();
    } catch (e) {
      if (activeTab !== "financials") return;
      body.innerHTML = `<div class="p-4 text-sm text-red-600">Failed to load financials: ${escapeHtml(e?.message || String(e))}</div>`;
    }
  }
  function wireOverview() {
    const body = document.getElementById("tabBody");
    body?.querySelectorAll("[data-goto]").forEach((b) => b.addEventListener("click", () => goTab(b.getAttribute("data-goto"))));
    body?.querySelector("[data-view-quote]")?.addEventListener("click", (e) => {
      const q = e.currentTarget.getAttribute("data-view-quote");
      // Focus the Pipeline on this quote (merge into its remembered view).
      try {
        const v = JSON.parse(sessionStorage.getItem("opi_pipeline_view") || "{}") || {};
        v.searchQ = q; v.statusFilter = ""; v.page = 0;
        sessionStorage.setItem("opi_pipeline_view", JSON.stringify(v));
      } catch (_) {}
      location.hash = "#/pipeline";
    });
  }

  function goTab(t) {
    if (t === activeTab) return;
    activeTab = t; renderTabs();
    // Fresh element per tab: panels attach click handlers to their host, and a
    // reused host would keep the previous tab's handlers firing.
    const oldBody = document.getElementById("tabBody");
    if (oldBody) oldBody.replaceWith(oldBody.cloneNode(false));
    if (t === "overview") showOverview();
    else if (t === "assignment") showAssignment();
    else if (t === "kickoff") showKickoff();
    else if (t === "changeorders") showChangeOrders();
    else if (t === "billing") showBilling();
    else if (t === "financials") showFinancials();
    else showDocuments();
  }

  function renderTabs() {
    const bar = document.getElementById("tabBar");
    if (!bar) return;
    const btn = (key, label) => `<button type="button" data-tab="${key}" class="px-3 py-2 text-xs font-bold border-b-2 ${activeTab === key ? "border-blue-600 text-ink-900" : "border-transparent text-black/40 hover:text-black/70"}">${label}</button>`;
    bar.innerHTML = btn("overview", "Overview") + btn("assignment", "Assignment") + btn("documents", "Documents") + btn("kickoff", "Checklists") + btn("changeorders", "Change Orders") + btn("billing", "Billing &amp; Schedule") + btn("financials", "Financials");
    bar.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => goTab(b.getAttribute("data-tab"))));
  }

  // Projects land on Overview; other entity types keep the Documents view.
  if (isProject) {
    // A caller (e.g. the Projects hub's "Kick-off →" link) can request a
    // specific opening tab via a one-shot sessionStorage hint.
    let wantTab = null;
    try { wantTab = sessionStorage.getItem("opi_entity_tab"); sessionStorage.removeItem("opi_entity_tab"); } catch (_) {}
    const TABS = ["overview", "assignment", "documents", "kickoff", "changeorders", "billing", "financials"];
    activeTab = "overview";
    renderTabs();
    showOverview();
    prefetchBilling(entityId); // warm the Billing & Schedule bundle in the background
    if (wantTab && TABS.includes(wantTab) && wantTab !== "overview") goTab(wantTab);
  } else {
    showDocuments();
  }
}

function mount(bodyHtml, routeFn) {
  setShell({ title: "", subtitle: "", bodyHtml, showLogout: true, routeFn });
  const pageTitleBlock = document.getElementById("pageTitle")?.closest(".mb-5");
  if (pageTitleBlock && pageTitleBlock.style.display !== "none") {
    pageTitleBlock.style.display = "none";
    window.addEventListener("hashchange", () => { if (pageTitleBlock) pageTitleBlock.style.display = ""; }, { once: true });
  }
}
