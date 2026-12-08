// 12/8 (owner #46, Ashley + Shanna): pending change orders on Project Setup.
//
// "Pending: not approved yet": QuickBooks estimates still Pending and app change
// orders sent but not approved. They don't count toward a step, readiness,
// re-review or any total. "Plan it" keeps TENTATIVE dates, a crew company and a
// crew pay schedule on the change order itself (backend app/pending_plans), so a
// CONDITIONAL crew offer can go out before the customer approves. Nothing here
// reaches the Cash Flow forecast, Pay Dates, Contractor Payments, the schedules or
// crew availability. When the change order is approved the plan becomes the job's
// own date range and crew pay schedule; if it's rejected the plan is set aside and
// the conditional offer withdrawn.
//
//   mountPendingPlans(el, entityId, { mode: "estimate" | "dates" | "crew", openOffer, onChange })
//
// openOffer = billing.js openEstimateOfferModal (the same Send offer window, .eml
// "Open in Outlook" and 7 Notes copy as every other crew offer).
import { api } from "../api.js";
import { escapeHtml } from "./html.js";

const esc = escapeHtml;
const money = (n) => (n == null || n === "" ? "—" : "$" + Math.round(Number(n)).toLocaleString("en-US"));
const md = (s) => { if (!s) return "—"; const [y, m, d] = String(s).slice(0, 10).split("-"); return `${Number(m)}/${Number(d)}/${y.slice(2)}`; };
const chip = (txt, cls, title = "") => `<span class="inline-flex items-center text-[10px] font-bold rounded px-1.5 py-0.5 border whitespace-nowrap ${cls}"${title ? ` title="${esc(title)}"` : ""}>${esc(txt)}</span>`;
const C = {
  bad: "text-rose-700 bg-rose-50 border-rose-200",
  warn: "text-amber-700 bg-amber-50 border-amber-200",
  good: "text-emerald-700 bg-emerald-50 border-emerald-200",
  info: "text-sky-700 bg-sky-50 border-sky-200",
  quiet: "text-slate-600 bg-slate-100 border-black/10",
};
const LINE = "border-top:1px solid rgba(253,230,138,.7)";

const label = (it) => `${it.kind === "change_order" && it.co_number ? `CO ${it.co_number}` : "Estimate"}${it.doc_number ? ` #${it.doc_number}` : ""}`;
const coName = (it) => (it.doc_number ? `change order #${it.doc_number}` : "the change order");

function offerLine(it) {
  const o = it.plan && it.plan.offer;
  if (!o) return "";
  const who = esc(o.crew_name || "the crew");
  if (o.status === "sent") return `<span class="text-[11.5px] text-black/60">${chip("Conditional offer sent", C.info)} to ${who} ${md(o.sent_at)}, no answer yet
      <button type="button" class="su-linkbtn" data-pcp-withdraw="${o.id}">Withdraw</button></span>`;
  if (o.status === "crew_accepted") return `<span class="text-[11.5px] text-black/60">${chip("Crew accepted: approve", C.warn)} ${who} accepted in the crew portal ${md(o.responded_at)}.
      <button type="button" class="text-[12px] font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg px-3 py-1" data-pcp-approve="${o.id}">Approve</button>
      <button type="button" class="su-linkbtn" data-pcp-noapprove="${o.id}">Not approved…</button></span>`;
  if (o.status === "accepted") return `<span class="text-[11.5px] text-black/60">${chip("Conditional offer accepted", C.good)} ${who} · ${money(o.labor_amount)}. The crew goes on the job when the customer approves ${esc(coName(it))}.</span>`;
  if (o.status === "declined") return `<span class="text-[11.5px] text-black/60">${chip("Crew declined", C.bad)} ${who}${o.response_note ? `: ${esc(o.response_note)}` : ""}</span>`;
  return "";
}

function planSummary(it) {
  const p = it.plan;
  if (!p) return `<span class="text-[11.5px] text-black/45">Not planned</span>`;
  const n = p.rows.length;
  return `<span class="text-[11.5px] text-black/70">${chip("Tentative", C.warn, "Kept on the change order only: not on the schedule, crew pay or Cash Flow until the customer approves")}
    ${p.start_date ? `<b class="tabular-nums">${md(p.start_date)} – ${md(p.end_date)}</b>` : "no dates yet"}
    · ${esc(p.crew_name || "no crew yet")}
    · ${n ? `${n} payment${n === 1 ? "" : "s"} <b class="tabular-nums">${money(p.total)}</b>` : "no crew pay yet"}</span>`;
}

function editorHtml(it, crews) {
  const p = it.plan || { rows: [], contract_labor: it.contract_labor };
  const labor = Number(p.contract_labor || it.contract_labor || 0);
  const rows = (p.rows || []).map((r, k) => `<tr data-row>
      <td class="py-1 pr-2"><input type="date" class="input text-sm" data-f="pay_date" value="${esc(r.pay_date || "")}"></td>
      <td class="py-1 pr-2"><input type="number" step="0.01" class="input text-sm text-right" style="width:110px" data-f="amount" value="${r.amount ?? ""}"></td>
      <td class="py-1 pr-2 w-full"><input class="input text-sm w-full" data-f="note" value="${esc(r.note || "")}" placeholder="Comment"></td>
      <td class="py-1"><button type="button" class="su-linkbtn" data-row-del title="Remove this payment">✕</button></td></tr>`).join("");
  const tot = (p.rows || []).reduce((s, r) => s + (Number(r.amount) || 0), 0);
  return `<form class="px-4 py-3 grid gap-2" data-pcp-form style="${LINE};background:#fff">
    <div class="text-[11.5px] text-black/55">Tentative plan for ${esc(label(it))}. It stays on the change order: the job's dates, crew pay, Cash Flow and crew availability don't change until the customer approves it. Then these dates become the change order's own date range and these payments its crew pay schedule (Setup asks you to confirm them).</div>
    <div class="flex flex-wrap gap-2 items-end">
      <label class="text-xs grid gap-1"><span class="text-black/55">Tentative start</span><input type="date" class="input text-sm" name="start_date" value="${esc(p.start_date || "")}"></label>
      <label class="text-xs grid gap-1"><span class="text-black/55">Tentative end</span><input type="date" class="input text-sm" name="end_date" value="${esc(p.end_date || "")}"></label>
      <label class="text-xs grid gap-1"><span class="text-black/55">Crew company</span><select class="input text-sm" name="crew_id"><option value="">Not picked yet</option>
        ${crews.map((c) => `<option value="${c.id}"${String(c.id) === String(p.crew_id || "") ? " selected" : ""}>${esc(c.label)}</option>`).join("")}</select></label>
      <label class="text-xs grid gap-1"><span class="text-black/55">Contract labor</span><input type="number" step="0.01" class="input text-sm text-right" style="width:120px" name="contract_labor" value="${labor || ""}"></label>
      <button type="button" class="pd-btn" data-pcp-build title="Bi-weekly paydays from the tentative start to the end, the labor split evenly (the same rule as a crew pay schedule)">${(p.rows || []).length ? "Rebuild crew pay from dates" : "Build crew pay from dates"}</button>
    </div>
    <div class="overflow-x-auto"><table class="w-full text-[12px]"><thead><tr class="text-[10px] font-bold uppercase tracking-wide text-black/40 text-left"><th class="py-1">Pay date</th><th class="py-1 text-right">Amount</th><th class="py-1">Comment</th><th></th></tr></thead>
      <tbody data-rows>${rows || `<tr data-empty><td colspan="4" class="py-1 text-black/45">No crew pay yet: build it from the dates or add payments.</td></tr>`}</tbody></table></div>
    <div class="flex items-center gap-3 flex-wrap text-[11.5px]">
      <button type="button" class="su-linkbtn" data-row-add>+ Add payment</button>
      <span class="tabular-nums text-black/55" data-tot>Total ${money(tot)}${labor ? ` of ${money(labor)} contract labor` : ""}</span>
      <span class="ml-auto flex gap-2 items-center">
        <span data-msg class="text-xs font-semibold"></span>
        ${it.plan ? `<button type="button" class="su-linkbtn" data-pcp-remove="${it.plan.id}" title="Take the plan back (withdraws a conditional offer)">Take back plan</button>` : ""}
        <button type="button" class="pd-btn" data-pcp-cancel>Cancel</button>
        <button type="submit" class="btn-primary text-sm px-4 py-1.5">Save plan</button>
      </span>
    </div>
  </form>`;
}

export async function mountPendingPlans(el, entityId, opts = {}) {
  if (!el || !entityId) return;
  let d;
  try { d = await api(`/pending-plans/${encodeURIComponent(entityId)}`); }
  catch (e) { el.innerHTML = `<div class="text-xs text-rose-700">Couldn't load the pending change orders: ${esc(e?.message || "error")}</div>`; return; }
  const state = { open: null };
  const paint = () => {
    const items = d.items || [], hist = d.history || [];
    if (!items.length && !hist.length) { el.innerHTML = ""; return; }
    const total = items.reduce((s, i) => s + (Number(i.amount) || 0), 0);
    const cap = {
      estimate: "Not in the contract, the steps or re-review. Plan one to send a crew offer before the customer approves.",
      dates: "Tentative dates kept on the change order: not on the schedule or crew availability until it's approved.",
      crew: "Tentative crew pay kept on the change order: not in crew pay, Pay Dates or Cash Flow until it's approved. A crew offer on it is conditional.",
    }[opts.mode || "crew"];
    el.innerHTML = `<div class="rounded-xl border border-dashed border-amber-300 mt-2" style="background:rgba(255,251,235,.55)" data-pcp>
      <div class="flex items-center gap-2 px-4 py-2.5 flex-wrap">
        <span class="text-[10.5px] font-bold uppercase tracking-wide text-amber-800">Pending: not approved yet</span>
        <span class="text-[11px] text-black/50">${esc(cap)}</span>
        ${items.length ? `<span class="ml-auto tabular-nums text-[12.5px] font-bold text-ink-900">${money(total)}</span>` : ""}
      </div>
      ${items.map((it) => `<div data-item="${esc(it.key)}">
        <div class="flex items-center gap-2 px-4 py-2 text-[12.5px] flex-wrap" style="${LINE}">
          ${chip(it.status === "draft" ? "Draft (app)" : "Sent · awaiting approval", it.status === "draft" ? C.quiet : C.warn)}
          <span class="font-semibold text-ink-900">${esc(label(it))}</span>
          ${it.title ? `<span class="text-black/60">${esc(it.title)}</span>` : ""}
          ${it.txn_date ? `<span class="text-black/40 text-[11px]">${md(it.txn_date)}</span>` : ""}
          ${it.estimate_qbo_id ? `<button type="button" class="su-linkbtn" data-est-pane="${esc(it.estimate_qbo_id)}" title="See the change order line by line">Scope</button>` : ""}
          <span class="ml-auto tabular-nums font-semibold">${money(it.amount)}</span>
        </div>
        <div class="flex items-center gap-2 px-4 pb-2 flex-wrap">
          ${planSummary(it)}
          ${offerLine(it)}
          <span class="ml-auto flex items-center gap-2">
            ${it.plan && it.plan.rows.length && it.plan.crew_id && !(it.plan.offer && ["sent", "crew_accepted", "accepted"].includes(it.plan.offer.status)) && opts.openOffer
              ? `<button type="button" class="text-[12px] font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-lg px-3 py-1" data-pcp-offer="${esc(it.key)}" title="A crew offer that depends on the customer approving this change order">Send conditional offer…</button>` : ""}
            <button type="button" class="pd-btn" data-pcp-edit="${esc(it.key)}">${it.plan ? "Edit plan" : "Plan it"}</button>
          </span>
        </div>
        ${state.open === it.key ? editorHtml(it, d.crews || []) : ""}
      </div>`).join("")}
      ${hist.map((h) => `<div class="px-4 py-1.5 text-[11.5px] ${h.status === "promoted" ? "text-emerald-800" : "text-black/55"}" style="${LINE}">${h.status === "promoted"
        ? `✓ ${h.doc_number ? `#${esc(h.doc_number)}` : "A change order"} was approved ${md(h.at)}: its plan moved to the job's dates and crew pay. Confirm them on the steps that reopened.`
        : `${h.doc_number ? `#${esc(h.doc_number)}` : "A change order"} ${h.note === "Taken back by the office" ? "plan taken back" : "wasn't approved"} ${md(h.at)}: its plan was set aside${h.note && h.note !== "Taken back by the office" ? ` (${esc(h.note)})` : ""} and any conditional offer withdrawn.`}</div>`).join("")}
    </div>`;
    wire();
  };
  const refresh = (next) => { d = next; paint(); if (opts.onChange) opts.onChange(); };
  const itemOf = (key) => (d.items || []).find((i) => i.key === key);
  const ident = (it) => (it.estimate_qbo_id ? { estimate_qbo_id: it.estimate_qbo_id } : { co_id: it.co_id });
  const save = (it, body) => api(`/pending-plans/${encodeURIComponent(entityId)}/plan`, { method: "PUT", body: JSON.stringify({ ...ident(it), ...body }) });
  const formVals = (f) => {
    const rows = [...f.querySelectorAll("[data-row]")].map((tr) => ({
      pay_date: tr.querySelector('[data-f="pay_date"]').value || null,
      amount: tr.querySelector('[data-f="amount"]').value === "" ? null : Number(tr.querySelector('[data-f="amount"]').value),
      note: tr.querySelector('[data-f="note"]').value || null }));
    const cl = f.contract_labor.value;
    return { start_date: f.start_date.value || null, end_date: f.end_date.value || null,
      crew_id: f.crew_id.value ? Number(f.crew_id.value) : null, contract_labor: cl === "" ? null : Number(cl), rows };
  };
  function wire() {
    el.querySelectorAll("[data-pcp-edit]").forEach((b) => b.addEventListener("click", () => {
      state.open = state.open === b.dataset.pcpEdit ? null : b.dataset.pcpEdit; paint();
    }));
    const f = el.querySelector("[data-pcp-form]");
    if (f) {
      const it = itemOf(state.open);
      const msg = f.querySelector("[data-msg]");
      const say = (t, bad) => { msg.className = `text-xs font-semibold ${bad ? "text-rose-700" : "text-emerald-700"}`; msg.textContent = t; };
      const retotal = () => {
        const t = [...f.querySelectorAll('[data-f="amount"]')].reduce((s, i) => s + (Number(i.value) || 0), 0);
        const lab = Number(f.contract_labor.value) || 0;
        f.querySelector("[data-tot]").textContent = `Total ${money(t)}${lab ? ` of ${money(lab)} contract labor` : ""}`;
      };
      f.addEventListener("input", retotal);
      f.querySelector("[data-row-add]").addEventListener("click", () => {
        f.querySelector("[data-empty]")?.remove();
        const tr = document.createElement("tr"); tr.setAttribute("data-row", "");
        tr.innerHTML = `<td class="py-1 pr-2"><input type="date" class="input text-sm" data-f="pay_date"></td>
          <td class="py-1 pr-2"><input type="number" step="0.01" class="input text-sm text-right" style="width:110px" data-f="amount"></td>
          <td class="py-1 pr-2 w-full"><input class="input text-sm w-full" data-f="note" placeholder="Comment"></td>
          <td class="py-1"><button type="button" class="su-linkbtn" data-row-del title="Remove this payment">✕</button></td>`;
        f.querySelector("[data-rows]").appendChild(tr);
      });
      f.addEventListener("click", (e) => { const x = e.target.closest("[data-row-del]"); if (x) { x.closest("tr").remove(); retotal(); } });
      f.querySelector("[data-pcp-cancel]").addEventListener("click", () => { state.open = null; paint(); });
      f.querySelector("[data-pcp-build]").addEventListener("click", async (e) => {
        const b = e.currentTarget; b.disabled = true; say("Building…");
        const v = formVals(f); delete v.rows;
        try { const r = await save(it, { ...v, build: true }); refresh(r); }
        catch (er) { b.disabled = false; say(er?.message || "Couldn't build", true); }
      });
      f.querySelector("[data-pcp-remove]")?.addEventListener("click", async (e) => {
        const o = it.plan && it.plan.offer;
        const live = o && ["sent", "crew_accepted", "accepted"].includes(o.status);
        if (!confirm(`Take back the plan for ${label(it)}?${live ? " Its conditional crew offer is withdrawn too." : ""}`)) return;
        e.currentTarget.disabled = true;
        try { const r = await api(`/pending-plans/${encodeURIComponent(entityId)}/plan/${it.plan.id}`, { method: "DELETE" }); state.open = null; refresh(r); }
        catch (er) { say(er?.message || "Couldn't take it back", true); }
      });
      f.addEventListener("submit", async (e) => {
        e.preventDefault(); say("Saving…");
        try { const r = await save(it, formVals(f)); state.open = null; refresh(r); }
        catch (er) { say(er?.message || "Couldn't save", true); }
      });
    }
    el.querySelectorAll("[data-pcp-offer]").forEach((b) => b.addEventListener("click", () => {
      const it = itemOf(b.dataset.pcpOffer), p = it.plan;
      const crew = (d.crews || []).find((c) => String(c.id) === String(p.crew_id));
      const a = {
        qbo_id: it.estimate_qbo_id, doc: it.doc_number, labor: p.total, crew_id: p.crew_id, crew_housing: 0, crew_housing_placed: 0,
        crew_installments: p.rows.map((r) => ({ ...r, status: "pending" })), crew_invoice_lead_days: p.invoice_lead_days,
        est_start: p.start_date, est_end: p.end_date, offer_scope: it.scope || "", offer_daily: it.offer_daily || null, plan_id: p.id, crew_schedule_id: "plan",
        conditional: { doc: it.doc_number, co_number: it.co_number }, offer: null,
      };
      opts.openOffer({ entityId, a, project: d.project, crewLabel: crew ? crew.label : "the crew", canSend: true,
        onSent: async () => refresh(await api(`/pending-plans/${encodeURIComponent(entityId)}`)) });
    }));
    const act = async (b, url, body) => {
      b.disabled = true;
      try { await api(url, { method: "POST", body: JSON.stringify(body || {}) }); refresh(await api(`/pending-plans/${encodeURIComponent(entityId)}`)); }
      catch (er) { b.disabled = false; alert(er?.message || "Couldn't save"); }
    };
    el.querySelectorAll("[data-pcp-approve]").forEach((b) => b.addEventListener("click", () => act(b, `/offers/${b.dataset.pcpApprove}/approve`, {})));
    el.querySelectorAll("[data-pcp-noapprove]").forEach((b) => b.addEventListener("click", () => {
      const note = prompt("Why isn't it approved? (the crew sees the offer withdrawn)");
      if (note === null) return;
      act(b, `/offers/${b.dataset.pcpNoapprove}/not-approved`, { note });
    }));
    el.querySelectorAll("[data-pcp-withdraw]").forEach((b) => b.addEventListener("click", () => {
      if (confirm("Withdraw this conditional offer?")) act(b, `/offers/${b.dataset.pcpWithdraw}/withdraw`, {});
    }));
  }
  paint();
}
