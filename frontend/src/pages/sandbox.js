// Practice QuickBooks (#/sandbox), sandbox only (2026-12-02). The app only reads
// QuickBooks, and the sandbox is cut off from it, so this page makes the QuickBooks
// side of a test: a quote estimate, the project, change orders, invoices, payments
// and bills. They're saved exactly like synced records, so Pipeline, Project Setup,
// Billing, Closeout and the cash forecast all react as they would to the real thing.
// It also resets the whole sandbox. Backend: backend/app/sandbox (docs/sandbox.md).
import { api, invalidateCache } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { chip, C, day, money0 } from "../utils/ui.js";
import { isSandbox, initSandbox } from "../utils/sandbox.js";

const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const when = (s) => s ? new Date(s.endsWith("Z") || s.includes("+") ? s : s + "Z").toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
const STATUS_TONE = { Pending: C.warn, Accepted: C.good, Closed: C.quiet, Rejected: C.bad };
const num = (v) => { const n = Number(String(v ?? "").replace(/[$,\s]/g, "")); return Number.isFinite(n) ? n : 0; };

function itemsTable(items, prefix) {
  return `<table class="sbx-items"><thead><tr class="text-[11px] uppercase tracking-wide text-black/50">
      <th class="text-left">Item</th><th class="text-right">Cost</th><th class="text-right">Price</th></tr></thead><tbody>
    ${items.map((it) => `<tr><td class="text-ink-900">${esc(it)}</td>
      <td><input class="input py-1" inputmode="decimal" data-${prefix}-cost="${esc(it)}" placeholder="0"></td>
      <td><input class="input py-1" inputmode="decimal" data-${prefix}-price="${esc(it)}" placeholder="cost × 1.4"></td></tr>`).join("")}
    </tbody></table>`;
}

function readItems(root, prefix, names) {
  const out = {};
  for (const it of names) {
    const cost = num(root.querySelector(`[data-${prefix}-cost="${CSS.escape(it)}"]`)?.value);
    const priceRaw = root.querySelector(`[data-${prefix}-price="${CSS.escape(it)}"]`)?.value;
    const price = priceRaw ? num(priceRaw) : Math.round(cost * 1.4 * 100) / 100;
    if (cost || price) out[it] = { cost, price };
  }
  return out;
}

export async function sandboxPage(routeFn) {
  await initSandbox();
  if (!isSandbox()) {
    setShell({
      title: "Practice QuickBooks", subtitle: "", routeFn,
      bodyHtml: `<div class="card p-6 text-sm">This is the real app. Practice QuickBooks and the reset button only exist on the sandbox copy.</div>`,
    });
    return;
  }
  setShell({
    title: "Practice QuickBooks",
    subtitle: "The sandbox can't reach QuickBooks, so make the QuickBooks side of a test here: the quote's estimate, the project, change orders, invoices, payments and bills. The rest of the app treats them like the real thing.",
    bodyHtml: `<div id="sbxRoot" class="space-y-4"><div class="card p-6 text-sm text-black/45">Loading…</div></div>`,
    routeFn,
  });
  const root = document.getElementById("sbxRoot");
  const st = { status: null, lk: null, made: null, proj: "", docs: [], polling: null };

  const msg = (sel, text, ok = true) => {
    const el = root.querySelector(`[data-msg="${sel}"]`);
    if (el) el.innerHTML = text ? `<div class="mt-2 text-sm ${ok ? "text-emerald-700" : "text-rose-700"}">${esc(text)}</div>` : "";
  };
  const custId = (name) => (st.lk.customers.find((c) => c.name.toLowerCase() === String(name || "").trim().toLowerCase()) || {}).qbo_id;
  const projId = (name) => (st.lk.projects.find((p) => p.name === String(name || "").trim()) || {}).qbo_id;

  async function load() {
    [st.status, st.lk, st.made] = await Promise.all([api("/sandbox/status"), api("/sandbox/qbo/lookups"), api("/sandbox/qbo/made")]);
    if (st.proj) st.docs = await api(`/sandbox/qbo/docs/${encodeURIComponent(st.proj)}`);
    render();
    if (st.status.running) poll();
  }

  function poll() {
    if (st.polling) return;
    st.polling = setInterval(async () => {
      const s = await api("/sandbox/status").catch(() => null);
      if (!s) return;
      st.status = s;
      if (!s.running) {
        clearInterval(st.polling); st.polling = null;
        invalidateCache();
        await load();
        msg("reset", s.last_error ? `Reset failed: ${s.last_error}` : `Reset done: ${s.last_reset_tables} tables put back in ${s.last_reset_seconds}s.`, !s.last_error);
      } else {
        const el = root.querySelector("[data-reset-progress]");
        if (el) el.textContent = `Resetting… ${s.progress_done || 0} of ${s.progress_total || "?"} tables`;
      }
    }, 2000);
  }

  function statusCard() {
    const s = st.status;
    return `<div class="card p-5">
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div class="space-y-1 text-sm">
          <div class="font-extrabold text-ink-900 text-base">Sandbox</div>
          <div class="text-black/60">Copied from the real app ${esc(when(s.snapshot_at))}${s.snapshot_note ? ` (${esc(s.snapshot_note)})` : ""}.</div>
          <div class="text-black/60">Last reset ${esc(when(s.last_reset_at))}${s.last_reset_by ? ` by ${esc(s.last_reset_by)}` : ""}.</div>
          <div class="text-black/45 text-xs max-w-[60ch]">Reset puts everything back the way it was copied: every change anyone made in the sandbox, and everything made on this page, is undone for everyone. It usually takes under a minute (up to 2 minutes when every table is copied).</div>
        </div>
        <div class="flex flex-col items-end gap-2">
          ${s.running
            ? `<div class="text-sm font-semibold text-amber-700" data-reset-progress>Resetting… ${s.progress_done || 0} of ${s.progress_total || "?"} tables</div>`
            : `<button type="button" class="pd-btn text-rose-700" data-act="reset">Reset the sandbox…</button>
               <label class="text-xs text-black/50 flex items-center gap-1"><input type="checkbox" data-full> Copy every table (slower; if something looks off)</label>`}
        </div>
      </div>
      <div data-msg="reset"></div>
    </div>`;
  }

  function estimateCard() {
    const lk = st.lk;
    return `<div class="card p-5 space-y-3" data-card="est">
      <div><div class="font-extrabold text-ink-900">1 · Quote estimate</div>
        <div class="text-xs text-black/50">The estimate for a quote, on the customer, numbered with the quote number (what Pipeline and Setup look for).</div></div>
      ${lk.quotes_without_estimate.length ? `<label class="block text-xs font-semibold text-black/60">Pipeline quote with no estimate yet
        <select class="input w-full mt-1" data-est-quote><option value="">Choose to fill in the form…</option>
          ${lk.quotes_without_estimate.map((q) => `<option value="${q.id}">#${esc(q.quote_number)} · ${esc(q.title || "")}${q.customer ? ` · ${esc(q.customer)}` : ""}</option>`).join("")}
        </select></label>` : ""}
      <div class="grid grid-cols-2 gap-2">
        <label class="block text-xs font-semibold text-black/60 col-span-2">Customer
          <input class="input w-full mt-1" list="sbxCustomers" data-est-cust placeholder="Pick one, or type a new name"></label>
        <label class="block text-xs font-semibold text-black/60">Estimate (quote) number
          <input class="input w-full mt-1" data-est-doc placeholder="${esc(lk.next_estimate_number)}"></label>
        <label class="block text-xs font-semibold text-black/60">Status
          <select class="input w-full mt-1" data-est-status>${lk.statuses.map((s) => `<option${s === "Pending" ? " selected" : ""}>${s}</option>`).join("")}</select></label>
        <label class="block text-xs font-semibold text-black/60 col-span-2">Scope (first line is the memo Pipeline reads)
          <textarea class="input w-full mt-1" rows="2" data-est-scope placeholder="Rack Installation for Acme in Dallas, TX"></textarea></label>
      </div>
      <div class="tabs card" role="tablist">
        <button type="button" class="tab" data-est-mode="items" aria-selected="${st.estMode !== "copy"}">Enter amounts</button>
        <button type="button" class="tab" data-est-mode="copy" aria-selected="${st.estMode === "copy"}">Copy a real estimate</button>
      </div>
      <div data-est-items class="${st.estMode === "copy" ? "hidden" : ""}">${itemsTable(lk.estimate_items, "est")}</div>
      <div data-est-copy class="grid grid-cols-2 gap-2 ${st.estMode === "copy" ? "" : "hidden"}">
        <label class="block text-xs font-semibold text-black/60">Copy estimate #<input class="input w-full mt-1" data-est-copyfrom placeholder="e.g. 8170"></label>
        <label class="block text-xs font-semibold text-black/60">Scale to total $ (optional)<input class="input w-full mt-1" inputmode="decimal" data-est-total></label>
      </div>
      <button type="button" class="btn-primary" data-act="estimate">Make estimate</button>
      <div data-msg="est"></div>
    </div>`;
  }

  function projectCard() {
    const q = st.lk.quote_estimates;
    return `<div class="card p-5 space-y-3" data-card="proj">
      <div><div class="font-extrabold text-ink-900">2 · QuickBooks project</div>
        <div class="text-xs text-black/50">Makes the project under the quote's customer and copies the estimate onto it (Accepted), as the office does in QuickBooks. Pipeline links the quote to it and Project Setup picks it up.</div></div>
      <label class="block text-xs font-semibold text-black/60">Quote estimate
        <select class="input w-full mt-1" data-proj-est>${q.length ? q.map((e) => `<option value="${e.qbo_id}">#${esc(e.doc || "")} · ${esc(e.customer)} · ${money0(e.total)} · ${esc(e.status || "")}</option>`).join("") : `<option value="">No quote estimates waiting for a project</option>`}</select></label>
      <label class="block text-xs font-semibold text-black/60">Project name (optional)
        <input class="input w-full mt-1" data-proj-name placeholder="Number - Customer - City, ST"></label>
      <button type="button" class="btn-primary" data-act="project" ${q.length ? "" : "disabled"}>Make project</button>
      <div data-msg="proj"></div>
    </div>`;
  }

  function docsRows() {
    if (!st.proj) return `<div class="text-sm text-black/45">Pick a project to see its estimates, invoices and bills.</div>`;
    if (!st.docs.length) return `<div class="text-sm text-black/45">Nothing in QuickBooks on this project yet.</div>`;
    return `<div class="overflow-x-auto"><table class="w-full text-sm"><thead><tr class="text-[11px] uppercase tracking-wide text-black/50 text-left">
        <th class="py-1 pr-2">Type</th><th class="pr-2">#</th><th class="pr-2">Date</th><th class="pr-2 text-right">Total</th><th class="pr-2 text-right">Open</th><th class="pr-2">Status</th><th>Do</th></tr></thead><tbody>
      ${st.docs.map((d) => {
        let act = "";
        if (d.type === "Estimate") {
          act = `<select class="input py-1 text-xs" data-est-setstatus="${d.qbo_id}">${st.lk.statuses.map((s) => `<option${s === d.status ? " selected" : ""}>${s}</option>`).join("")}</select>
            <span class="inline-flex items-center gap-1 ml-1"><input class="input py-1 text-xs text-right" style="width:4.5rem" data-inv-pct="${d.qbo_id}" value="100" inputmode="decimal">%
            <input type="date" class="input py-1 text-xs" data-inv-date="${d.qbo_id}" value="${today()}">
            <button type="button" class="pd-btn text-xs" data-act="invoice" data-id="${d.qbo_id}">Invoice</button></span>`;
        } else if (d.type === "Invoice") {
          act = d.balance > 0 ? `<input type="date" class="input py-1 text-xs" data-pay-date="${d.qbo_id}" value="${today()}">
            <button type="button" class="pd-btn text-xs" data-act="payment" data-id="${d.qbo_id}">Record payment</button>` : chip("Paid", C.good);
        } else if (d.type === "Bill") {
          act = d.balance > 0 ? `<input type="date" class="input py-1 text-xs" data-billpay-date="${d.qbo_id}" value="${today()}">
            <button type="button" class="pd-btn text-xs" data-act="paybill" data-id="${d.qbo_id}">Mark paid</button>` : chip("Paid", C.good);
        }
        return `<tr class="border-t border-black/[0.05] align-middle">
          <td class="py-1.5 pr-2 font-semibold text-ink-900">${esc(d.type)}${d.vendor ? `<div class="text-xs font-normal text-black/50">${esc(d.vendor)}</div>` : ""}</td>
          <td class="pr-2">${esc(d.doc || "")}${d.fake ? "" : ` <span class="text-[10px] text-black/40">copied</span>`}</td>
          <td class="pr-2 whitespace-nowrap">${day(d.date)}</td>
          <td class="pr-2 text-right tabular-nums">${money0(d.total)}</td>
          <td class="pr-2 text-right tabular-nums">${d.type === "Estimate" ? "" : money0(d.balance)}</td>
          <td class="pr-2">${d.status ? chip(d.status, STATUS_TONE[d.status] || C.quiet) : ""}</td>
          <td class="whitespace-nowrap sbx-do">${act}</td></tr>`;
      }).join("")}</tbody></table></div>`;
  }

  function jobCard() {
    const lk = st.lk;
    const pname = (lk.projects.find((p) => p.qbo_id === st.proj) || {}).name || "";
    return `<div class="card p-5 space-y-4" data-card="job">
      <div><div class="font-extrabold text-ink-900">3 · On a project: change orders, invoices, payments, bills</div>
        <div class="text-xs text-black/50">Works on any project, including the ones copied from the real app.</div></div>
      <label class="block text-xs font-semibold text-black/60">Project
        <input class="input w-full mt-1" list="sbxProjects" data-job-proj value="${esc(pname)}" placeholder="Type to search projects"></label>
      <div data-job-docs>${docsRows()}</div>
      <div data-msg="job"></div>
      <div class="sbx-grid ${st.proj ? "" : "hidden"}">
        <div class="space-y-2 border border-black/10 rounded-xl p-3">
          <div class="font-bold text-ink-900 text-sm">Add a change order estimate</div>
          <input class="input w-full" data-co-scope placeholder="What changed (e.g. Add 2 bays)">
          ${itemsTable(["Contract Labor", "Materials", "Lodging", "Lifts"], "co")}
          <div class="flex items-center gap-2 sbx-do"><select class="input py-1" data-co-status>${lk.statuses.map((s) => `<option${s === "Pending" ? " selected" : ""}>${s}</option>`).join("")}</select>
            <button type="button" class="btn-primary" data-act="co">Add change order</button></div>
        </div>
        <div class="space-y-2 border border-black/10 rounded-xl p-3">
          <div class="font-bold text-ink-900 text-sm">Add a bill</div>
          <input class="input w-full" list="sbxVendors" data-bill-vendor placeholder="Vendor">
          <div class="grid grid-cols-2 gap-2">
            <select class="input" data-bill-item>${lk.bill_items.map((i) => `<option>${esc(i.name)}</option>`).join("")}</select>
            <input class="input text-right" inputmode="decimal" data-bill-amt placeholder="Amount">
            <label class="text-xs font-semibold text-black/60">Bill date<input type="date" class="input w-full mt-1" data-bill-date value="${today()}"></label>
            <label class="text-xs font-semibold text-black/60">Due in (days)<input class="input w-full mt-1" data-bill-due value="30" inputmode="numeric"></label>
          </div>
          <label class="text-xs text-black/60 flex items-center gap-1"><input type="checkbox" data-bill-paid> Already paid</label>
          <div class="text-[11px] text-black/45">The item sets the expense category (Materials, Lodging, Lifts…). Contract Labor is a crew payment.</div>
          <button type="button" class="btn-primary" data-act="bill">Add bill</button>
        </div>
      </div>
    </div>`;
  }

  function madeCard() {
    const m = st.made;
    const rows = m.transactions;
    return `<div class="card p-5 space-y-2">
      <div class="font-extrabold text-ink-900">Made on this page <span class="text-black/40 font-semibold text-sm">${m.customers.length} customers/projects · ${rows.length} records</span></div>
      ${rows.length ? `<div class="overflow-x-auto"><table class="w-full text-sm"><thead><tr class="text-[11px] uppercase tracking-wide text-black/50 text-left">
          <th class="py-1 pr-2">Type</th><th class="pr-2">#</th><th class="pr-2">Customer / vendor</th><th class="pr-2">Date</th><th class="pr-2 text-right">Total</th><th class="pr-2">Status</th><th></th></tr></thead><tbody>
        ${rows.map((r) => `<tr class="border-t border-black/[0.05]">
          <td class="py-1.5 pr-2 font-semibold text-ink-900">${esc(r.type)}</td><td class="pr-2">${esc(r.doc || "")}</td>
          <td class="pr-2">${esc(r.customer || r.vendor || "")}</td><td class="pr-2 whitespace-nowrap">${day(r.date)}</td>
          <td class="pr-2 text-right tabular-nums">${money0(r.total)}</td>
          <td class="pr-2">${r.status ? chip(r.status, STATUS_TONE[r.status] || C.quiet) : (r.balance === 0 && ["Invoice", "Bill"].includes(r.type) ? chip("Paid", C.good) : "")}</td>
          <td class="text-right"><button type="button" class="pd-btn text-xs text-rose-700" data-act="delete" data-id="${r.qbo_id}">Delete</button></td></tr>`).join("")}
        </tbody></table></div>` : `<div class="text-sm text-black/45">Nothing yet. Reset clears these too.</div>`}
    </div>`;
  }

  function render() {
    const lk = st.lk;
    root.innerHTML = `
      ${statusCard()}
      <div class="sbx-grid">${estimateCard()}${projectCard()}</div>
      ${jobCard()}
      ${madeCard()}
      <datalist id="sbxCustomers">${lk.customers.map((c) => `<option value="${esc(c.name)}"></option>`).join("")}</datalist>
      <datalist id="sbxProjects">${lk.projects.map((p) => `<option value="${esc(p.name)}">${p.fake ? "made here" : ""}</option>`).join("")}</datalist>
      <datalist id="sbxVendors">${lk.vendors.map((v) => `<option value="${esc(v.name)}"></option>`).join("")}</datalist>`;
  }

  async function run(card, btn, fn) {
    btn.disabled = true;
    msg(card, "");
    try {
      const out = await fn();
      invalidateCache();
      return out;
    } catch (e) {
      let t = String(e.message || e);
      try { t = JSON.parse(t).detail || t; } catch (_) {}
      msg(card, t, false);
      return null;
    } finally {
      btn.disabled = false;
    }
  }

  const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body || {}) });

  root.addEventListener("change", async (ev) => {
    const t = ev.target;
    if (t.matches("[data-est-quote]")) {
      const q = st.lk.quotes_without_estimate.find((x) => String(x.id) === t.value);
      if (!q) return;
      root.querySelector("[data-est-cust]").value = q.customer || "";
      root.querySelector("[data-est-doc]").value = q.quote_number || "";
      const where = [q.city, q.state].filter(Boolean).join(", ");
      root.querySelector("[data-est-scope]").value = `${q.title || "Rack Installation"}${where && !(q.title || "").includes(" in ") ? ` in ${where}` : ""}`;
    } else if (t.matches("[data-job-proj]")) {
      const id = projId(t.value);
      if (!id) return;
      st.proj = id;
      st.docs = await api(`/sandbox/qbo/docs/${encodeURIComponent(id)}`);
      render();
    } else if (t.matches("[data-est-setstatus]")) {
      const out = await run("job", t, () => post(`/sandbox/qbo/estimate/${t.dataset.estSetstatus}/status`, { status: t.value }));
      if (out) { await load(); msg("job", `Estimate marked ${t.value}.`); }
    }
  });

  root.addEventListener("click", async (ev) => {
    const mode = ev.target.closest("[data-est-mode]");
    if (mode) {
      st.estMode = mode.dataset.estMode;
      root.querySelectorAll("[data-est-mode]").forEach((b) => b.setAttribute("aria-selected", String(b === mode)));
      root.querySelector("[data-est-items]").classList.toggle("hidden", st.estMode === "copy");
      root.querySelector("[data-est-copy]").classList.toggle("hidden", st.estMode !== "copy");
      return;
    }
    const btn = ev.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act, id = btn.dataset.id;

    if (act === "reset") {
      const full = !!root.querySelector("[data-full]")?.checked;
      if (!confirm("Reset the sandbox for everyone? Every change made here since the last reset is undone.")) return;
      const out = await run("reset", btn, () => post("/sandbox/reset", { full }));
      if (out) { st.status.running = true; render(); poll(); }
      return;
    }
    if (act === "estimate") {
      const name = root.querySelector("[data-est-cust]").value.trim();
      if (!name) { msg("est", "Pick or type a customer", false); return; }
      const out = await run("est", btn, async () => {
        let cid = custId(name);
        if (!cid) {
          if (!confirm(`${name} isn't a QuickBooks customer yet. Make it?`)) throw new Error("Pick a customer from the list");
          cid = (await post("/sandbox/qbo/customer", { name })).result.qbo_id;
        }
        const copyMode = st.estMode === "copy";
        return post("/sandbox/qbo/estimate", {
          customer_qbo_id: cid,
          doc_number: root.querySelector("[data-est-doc]").value.trim() || null,
          status: root.querySelector("[data-est-status]").value,
          scope: root.querySelector("[data-est-scope]").value.trim() || null,
          items: copyMode ? null : readItems(root, "est", st.lk.estimate_items),
          copy_from: copyMode ? root.querySelector("[data-est-copyfrom]").value.trim() || null : null,
          total: copyMode ? (num(root.querySelector("[data-est-total]").value) || null) : null,
        });
      });
      if (out) { await load(); msg("est", `Estimate #${out.result.doc} for ${out.result.customer}: ${money0(out.result.total)} (cost ${money0(out.result.cost)}).`); }
      return;
    }
    if (act === "project") {
      const out = await run("proj", btn, () => post("/sandbox/qbo/project", {
        estimate_qbo_id: root.querySelector("[data-proj-est]").value,
        name: root.querySelector("[data-proj-name]").value.trim() || null,
      }));
      if (out) { st.proj = out.result.qbo_id; await load(); msg("proj", `Project ${out.result.name} made, with estimate #${out.result.doc} on it.`); }
      return;
    }
    if (act === "co") {
      const items = readItems(root, "co", ["Contract Labor", "Materials", "Lodging", "Lifts"]);
      const out = await run("job", btn, () => post("/sandbox/qbo/estimate", {
        customer_qbo_id: st.proj, status: root.querySelector("[data-co-status]").value,
        scope: root.querySelector("[data-co-scope]").value.trim() || "Change order", items,
      }));
      if (out) { await load(); msg("job", `Change order estimate #${out.result.doc}: ${money0(out.result.total)}.`); }
      return;
    }
    if (act === "invoice") {
      const out = await run("job", btn, () => post("/sandbox/qbo/invoice", {
        estimate_qbo_id: id, percent: num(root.querySelector(`[data-inv-pct="${id}"]`).value),
        txn_date: root.querySelector(`[data-inv-date="${id}"]`).value,
      }));
      if (out) { await load(); msg("job", `Invoice #${out.result.doc}: ${money0(out.result.total)}, due ${day(out.result.due)}.`); }
      return;
    }
    if (act === "payment") {
      const out = await run("job", btn, () => post("/sandbox/qbo/payment", { invoice_qbo_id: id, txn_date: root.querySelector(`[data-pay-date="${id}"]`).value }));
      if (out) { await load(); msg("job", `Payment of ${money0(out.result.amount)} recorded.`); }
      return;
    }
    if (act === "paybill") {
      const out = await run("job", btn, () => post(`/sandbox/qbo/bill/${id}/pay`, { txn_date: root.querySelector(`[data-billpay-date="${id}"]`).value }));
      if (out) { await load(); msg("job", `Bill paid (${money0(out.result.amount)}).`); }
      return;
    }
    if (act === "bill") {
      const vname = root.querySelector("[data-bill-vendor]").value.trim();
      const v = st.lk.vendors.find((x) => x.name === vname);
      if (!v) { msg("job", "Pick a vendor from the list", false); return; }
      const out = await run("job", btn, () => post("/sandbox/qbo/bill", {
        project_qbo_id: st.proj, vendor_qbo_id: v.qbo_id, item: root.querySelector("[data-bill-item]").value,
        amount: num(root.querySelector("[data-bill-amt]").value), txn_date: root.querySelector("[data-bill-date]").value,
        due_days: Math.round(num(root.querySelector("[data-bill-due]").value)), paid: root.querySelector("[data-bill-paid]").checked,
      }));
      if (out) { await load(); msg("job", `Bill from ${out.result.vendor}: ${money0(out.result.total)}${out.result.payment ? ", paid" : ""}.`); }
      return;
    }
    if (act === "delete") {
      if (!confirm("Delete this record, as if it were deleted in QuickBooks?")) return;
      const out = await run("job", btn, () => api(`/sandbox/qbo/${id}`, { method: "DELETE" }));
      if (out) await load();
    }
  });

  try {
    await load();
  } catch (e) {
    root.innerHTML = `<div class="card p-6 text-sm text-rose-700">Couldn't load: ${esc(String(e.message || e))}</div>`;
  }
}
