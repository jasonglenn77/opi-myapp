// Job costs to tag (#/progress): costs the app knows about before QuickBooks does
// (receipts from the crew and PM portals, typed entries) and bills or card charges
// with no job. They count toward the job until the real line reaches QuickBooks,
// then clear by themselves.
//
// 2026-12-02 (page review step 3): this was Progress Checks' second tab. The Jobs
// tab (25 / 50 / 75 / 100% checkpoints and sign-offs) was retired with Running Jobs
// on 12/29 (never used); the 100% sign-off is on Closeout, and the Excel export on Contractor Payments.
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { fmtMoney } from "../utils/format.js";
import { escapeHtml } from "../utils/html.js";
import { openDocViewer } from "../utils/doc-viewer.js";
import { chip, C } from "../utils/ui.js";

const day = (s) => s ? new Date(`${s.slice(0, 10)}T00:00:00`).toLocaleDateString([], { month: "short", day: "numeric", year: "2-digit" }) : "—";

export async function progressPage(routeFn) {
  const st = { costs: null };
  setShell({
    title: "Job costs to tag",
    subtitle: "Costs that aren't in QuickBooks yet, and bills or card charges with no job. Tag them here and they count toward the job right away.",
    bodyHtml: `<div id="prRoot"><div class="card p-6 text-sm text-black/45">Loading…</div></div>`,
    routeFn,
  });
  const root = document.getElementById("prRoot");

  async function loadCosts() {
    try { st.costs = await api("/receipts/open"); }
    catch (e) { st.costs = { error: e?.message || String(e) }; }
    render();
  }

  function costsTab() {
    const c = st.costs;
    if (!c) return `<div class="card p-6 text-sm text-black/45">Loading…</div>`;
    if (c.error) return `<div class="card p-6 text-sm text-red-700">Couldn't load costs: ${escapeHtml(c.error)}</div>`;
    const jobOpts = c.jobs.map((j) => `<option value="${escapeHtml(j.id)}">${escapeHtml(j.name)}</option>`).join("");
    const by = (r) => r.submitted_by?.crew_name || r.submitted_by?.user || r.submitted_by?.email || "";
    const SRC = { receipt: "Receipt", manual: "Typed in", card: "Card charge" };
    const today = new Date().toISOString().slice(0, 10);
    return `<div class="grid gap-3">
      <div class="card p-4 text-sm text-black/65" style="max-width:60rem">Anything here counts toward the job right away. When the matching bill or charge reaches QuickBooks, the entry clears by itself, so nothing is counted twice. ${c.cleared_30d ? `<b>${c.cleared_30d}</b> cleared in the last 30 days.` : ""}</div>
      <section class="card p-4">
        <h2 class="text-sm font-bold">Add a cost that isn't in QuickBooks yet</h2>
        <p class="text-xs text-black/55 mt-0.5">A lift booked, a hotel block, a material order. Crews and PMs add receipts with a photo from their portals.</p>
        <form id="prAdd" class="mt-2" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;align-items:end">
          <label class="text-xs grid gap-1" style="grid-column:span 2;min-width:0"><span class="text-black/55">Job</span><select name="project_qbo_id" required class="input text-sm"><option value="">Choose a job</option>${jobOpts}</select></label>
          <label class="text-xs grid gap-1"><span class="text-black/55">Type</span><select name="category" class="input text-sm">${c.categories.map(([k, l]) => `<option value="${k}">${escapeHtml(l)}</option>`).join("")}</select></label>
          <label class="text-xs grid gap-1"><span class="text-black/55">Amount</span><input name="amount" required type="number" min="0.01" step="0.01" class="input text-sm tabular-nums"></label>
          <label class="text-xs grid gap-1"><span class="text-black/55">Vendor</span><input name="vendor" maxlength="200" class="input text-sm"></label>
          <label class="text-xs grid gap-1"><span class="text-black/55">Date of charge</span><input name="entry_date" type="date" value="${today}" class="input text-sm"></label>
          <label class="text-xs grid gap-1" style="grid-column:span 2;min-width:0"><span class="text-black/55">Note</span><input name="notes" maxlength="500" class="input text-sm"></label>
          <button class="btn-primary text-sm" type="submit">Add cost</button>
        </form>
        <div id="prAddMsg" class="text-xs mt-2" aria-live="polite"></div>
      </section>
      <section class="card p-4">
        <div class="flex flex-wrap justify-between gap-2"><h2 class="text-sm font-bold">Waiting on QuickBooks</h2><div class="text-xs text-black/55 tabular-nums">${c.entries.length} entries · ${fmtMoney(c.total)}</div></div>
        <div class="overflow-x-auto mt-2"><table class="w-full text-sm"><thead><tr class="text-[11px] uppercase tracking-wide text-black/45"><th class="py-1.5 pr-3 text-left">Date</th><th class="py-1.5 pr-3 text-left">Job</th><th class="py-1.5 pr-3 text-left">Type</th><th class="py-1.5 pr-3 text-left">Vendor</th><th class="py-1.5 pr-3 text-left">From</th><th class="py-1.5 pr-3 text-right">Amount</th><th></th></tr></thead>
        <tbody>${c.entries.map((r) => `<tr class="border-t border-black/[0.06] align-top">
          <td class="py-1.5 pr-3 whitespace-nowrap tabular-nums">${day(r.receipt_date || r.created_at)}</td>
          <td class="py-1.5 pr-3">${escapeHtml(r.job || "")}${r.matched_how === "found" ? `<div class="mt-0.5">${chip("Found on a card or bill, needs its job tag", C.warn)}</div>` : ""}${r.charged_back ? `<div class="mt-0.5">${chip("Needs a change order", C.bad)}</div>` : ""}</td>
          <td class="py-1.5 pr-3">${escapeHtml(r.category_label)}</td><td class="py-1.5 pr-3">${escapeHtml(r.vendor || "")}</td>
          <td class="py-1.5 pr-3 text-xs text-black/55">${escapeHtml(SRC[r.source] || r.source || "")}${by(r) ? ` · ${escapeHtml(by(r))}` : ""}</td>
          <td class="py-1.5 pr-3 text-right tabular-nums font-semibold">${r.amount != null ? fmtMoney(r.amount) : ""}</td>
          <td class="py-1.5 text-right whitespace-nowrap">${r.document_id ? `<button class="pd-btn" data-doc="${r.document_id}" data-fn="${escapeHtml(r.filename || "Receipt")}">View</button>` : ""}${r.source !== "receipt" ? ` <button class="pd-btn" data-del="${r.id}">Remove</button>` : ""}</td></tr>`).join("") || `<tr><td colspan="7" class="py-3 text-black/45">Nothing waiting. Costs added here, or from the crew and PM portals, show up until QuickBooks has them.</td></tr>`}</tbody></table></div>
      </section>
      <section class="card p-4">
        <div class="flex flex-wrap justify-between gap-2"><div><h2 class="text-sm font-bold">Charges with no job</h2><p class="text-xs text-black/55 mt-0.5">Bills and card charges from the last 90 days that look like job costs but have no job in QuickBooks. Pick the job here and it counts right away. QuickBooks isn't changed: it stays on this list for Ashley and Julie until the charge is tagged there.</p></div><div class="text-xs text-black/55 tabular-nums whitespace-nowrap">${c.charges.length} charges · ${fmtMoney(c.charges_total)}</div></div>
        <div class="overflow-x-auto mt-2"><table class="w-full text-sm"><thead><tr class="text-[11px] uppercase tracking-wide text-black/45"><th class="py-1.5 pr-3 text-left">Date</th><th class="py-1.5 pr-3 text-left">Vendor</th><th class="py-1.5 pr-3 text-left">Type</th><th class="py-1.5 pr-3 text-left">Description</th><th class="py-1.5 pr-3 text-right">Amount</th><th class="py-1.5 text-left">Job</th></tr></thead>
        <tbody>${c.charges.slice(0, 200).map((x) => `<tr class="border-t border-black/[0.06] align-top">
          <td class="py-1.5 pr-3 whitespace-nowrap tabular-nums">${day(x.date)}</td><td class="py-1.5 pr-3">${escapeHtml(x.vendor)}<div class="text-[11px] text-black/45">${escapeHtml(x.type)}${x.doc ? ` ${escapeHtml(x.doc)}` : ""}</div></td>
          <td class="py-1.5 pr-3">${escapeHtml(x.category)}</td><td class="py-1.5 pr-3 text-xs text-black/55">${escapeHtml(x.description || x.item || "")}</td>
          <td class="py-1.5 pr-3 text-right tabular-nums font-semibold">${fmtMoney(x.amount)}</td>
          <td class="py-1.5"><select class="input text-xs" style="max-width:220px" data-tag="${x.line_id}"><option value="">${x.suggested ? `Receipt says: ${escapeHtml(x.suggested.name)}` : "Choose a job"}</option>${x.suggested ? `<option value="${escapeHtml(x.suggested.entity_id)}">Confirm ${escapeHtml(x.suggested.name)}</option>` : ""}${jobOpts}</select></td></tr>`).join("") || `<tr><td colspan="6" class="py-3 text-black/45">No untagged charges in the last 90 days.</td></tr>`}</tbody></table></div>
        ${c.charges.length > 200 ? `<div class="text-xs text-black/50 mt-2">Showing the newest 200.</div>` : ""}
      </section></div>`;
  }

  function render() {
    root.innerHTML = costsTab();
  }

  root.addEventListener("change", async (ev) => {
    const t = ev.target;
    if (t.dataset.tag) {
      if (!t.value) return;
      try { await api("/receipts/tag-charge", { method: "POST", body: JSON.stringify({ line_id: Number(t.dataset.tag), project_qbo_id: t.value }) }); await loadCosts(); }
      catch (e) { alert(`Couldn't save: ${e?.message || e}`); }
    }
  });
  root.addEventListener("submit", async (ev) => {
    if (ev.target.id !== "prAdd") return;
    ev.preventDefault();
    const f = new FormData(ev.target);
    const body = Object.fromEntries(f.entries());
    body.amount = Number(body.amount);
    try {
      await api("/receipts/manual", { method: "POST", body: JSON.stringify(body) });
      await loadCosts();
      const m = document.getElementById("prAddMsg");
      if (m) { m.className = "text-xs mt-2 text-emerald-700"; m.textContent = `Added ${fmtMoney(body.amount)}. It counts toward the job now.`; }
    } catch (e) {
      const m = document.getElementById("prAddMsg");
      if (m) { m.className = "text-xs mt-2 text-red-700"; m.textContent = `Couldn't add it: ${e?.message || e}`; }
    }
  });
  root.addEventListener("click", async (ev) => {
    const t = ev.target.closest("button");
    if (!t) return;
    if (t.dataset.doc) { openDocViewer({ id: Number(t.dataset.doc), filename: t.dataset.fn }); return; }
    if (t.dataset.del) {
      if (!confirm("Remove this entry?")) return;
      await api(`/receipts/${t.dataset.del}`, { method: "DELETE" });
      await loadCosts();
    }
  });

  await loadCosts();
}
