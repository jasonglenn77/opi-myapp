// The PM's "Ready for closeout" (12/14, owner): on the job in the Projects
// dashboard (#/pm/project/<id>), the PM ticks Ready for closeout with a short
// checklist; the office and the execs get a bell and the job joins Project
// Closeout's "Ready for closeout" list. The office can send it back with a note.
// Backend: backend/app/closeout/ready.py.
//
//   mountReadyBox(el, qboId, { onChange })   the banner / button above the job's tabs
import { api } from "../api.js";
import { escapeHtml as esc } from "./html.js";

const mdy = (s) => { if (!s) return ""; const [y, m, d] = String(s).slice(0, 10).split("-"); return d ? `${m}/${d}/${y.slice(2)}` : String(s); };
const BOX = "card pdb-c cox-ready-box";

export async function mountReadyBox(el, qboId, opts = {}) {
  if (!el) return;
  let r;
  try { r = await api(`/closeout/job/${encodeURIComponent(qboId)}/ready`); }
  catch (_) { el.innerHTML = ""; return; }
  if (!el.isConnected) return;
  const rd = r.ready;
  const reload = () => { mountReadyBox(el, qboId, opts); opts.onChange?.(); };
  if (r.closed) {
    el.innerHTML = `<div class="${BOX}" style="padding:10px 14px"><b>Books closed.</b> <span class="text-sm text-black/60">The office closed this job out in Project Closeout.</span></div>`;
    return;
  }
  if (rd && rd.status === "ready") {
    const notYet = (rd.checklist || []).filter((i) => i.status === "not_yet").map((i) => i.label);
    el.innerHTML = `<div class="${BOX}" style="padding:10px 14px;border-left:4px solid #059669">
      <div class="flex flex-wrap items-center gap-2"><div class="min-w-0 flex-1 text-sm"><b>Ready for closeout</b> since ${mdy(rd.ready_at)}${rd.ready_by ? ` (${esc(rd.ready_by)})` : ""}. The office is closing the books.
        ${notYet.length ? `<div class="text-xs text-amber-800 mt-0.5">Not yet: ${esc(notYet.join("; "))}</div>` : ""}</div>
        <button type="button" class="pd-btn" data-rdedit>Edit the checklist</button><button type="button" class="pd-btn" data-rdback>Take it back</button></div></div>`;
  } else if (rd && rd.status === "sent_back") {
    el.innerHTML = `<div class="${BOX}" style="padding:10px 14px;border-left:4px solid #d97706">
      <div class="flex flex-wrap items-center gap-2"><div class="min-w-0 flex-1 text-sm"><b>The office sent it back</b> on ${mdy(rd.cleared_at)}${rd.cleared_by ? ` (${esc(rd.cleared_by)})` : ""}: “${esc(rd.cleared_note || "")}”</div>
        <button type="button" class="btn-primary" data-rdedit>Ready for closeout…</button></div></div>`;
  } else if (r.started && !r.near_end && !r.pm_complete) {
    // Weeks of work left: a quiet line, not a call to action (the PM can still finish early).
    el.innerHTML = `<div class="text-xs text-white/60 flex flex-wrap items-center gap-2" style="padding:2px 4px">
      <span>Planned last day ${mdy(r.last_day)}. When the work is finished, mark it ready for closeout.</span>
      <button type="button" class="pd-btn" data-rdedit>Ready for closeout…</button></div>`;
  } else if (r.started || r.pm_complete) {
    el.innerHTML = `<div class="${BOX}" style="padding:10px 14px">
      <div class="flex flex-wrap items-center gap-2"><div class="min-w-0 flex-1 text-sm"><b>Work finished?</b> <span class="text-black/60">Tick Ready for closeout with the closeout checklist. The office and the execs are told, and the office closes the books in Project Closeout. Until then the job stays Underway, even past its end date.</span>
        ${r.pm_complete ? `<div class="text-xs text-black/55 mt-0.5">You marked it complete on ${mdy(r.pm_complete.completed_on)}; add the checklist so the office has it.</div>` : ""}</div>
        <button type="button" class="btn-primary" data-rdedit>Ready for closeout…</button></div></div>`;
  } else {
    el.innerHTML = "";
    return;
  }
  el.querySelector("[data-rdedit]")?.addEventListener("click", () => openReadyModal(qboId, r, reload));
  el.querySelector("[data-rdback]")?.addEventListener("click", async (e) => {
    const note = prompt("Take back Ready for closeout? The job leaves the office's Closeout list and they are told.\n\nWhy? (optional)", "");
    if (note === null) return;
    e.target.disabled = true;
    try { await api(`/closeout/job/${encodeURIComponent(qboId)}/ready/withdraw`, { method: "POST", body: JSON.stringify({ note }) }); reload(); }
    catch (er) { e.target.disabled = false; alert(er?.message || String(er)); }
  });
}

function openReadyModal(qboId, r, onDone) {
  const prev = Object.fromEntries(((r.ready && r.ready.checklist) || []).map((i) => [i.key, i]));
  const val = {};
  for (const it of r.items) {
    const p = prev[it.key], h = (r.hints || {})[it.key] || {};
    val[it.key] = { status: p ? p.status : (h.suggest || null), note: p ? (p.note || "") : "" };
  }
  const ov = document.createElement("div");
  ov.className = "fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3";
  ov.innerHTML = `<div class="bg-white rounded-2xl shadow-xl cox-ready-box w-full overflow-auto" style="max-width:780px;max-height:92vh" role="dialog" aria-modal="true" aria-label="Ready for closeout">
    <div class="p-5">
      <div class="text-base font-extrabold text-ink-900">Ready for closeout: ${esc(r.name)}</div>
      <div class="text-xs text-black/55 mt-1">Answer each item. The office and the execs get an alert, and the job moves to Project Closeout, where the office closes the books. “Not yet” is fine: say what's coming in the note.</div>
      <table class="cox-ready-tbl mt-3"><thead><tr><th>Checklist</th><th>Status</th><th>Note</th></tr></thead><tbody>
        ${r.items.map((it) => { const h = (r.hints || {})[it.key] || {};
          return `<tr data-item="${it.key}"><td><div class="font-semibold">${esc(it.label)}</div>${h.text ? `<div class="text-[11px] text-black/50">App: ${esc(h.text)}</div>` : ""}</td>
            <td><span class="cox-ready-opts" role="group" aria-label="${esc(it.label)}">${Object.entries(r.answers).map(([k, l]) => `<button type="button" data-v="${k}" aria-pressed="${val[it.key].status === k}">${esc(l)}</button>`).join("")}</span></td>
            <td><input class="input text-sm w-full" data-inote maxlength="300" value="${esc(val[it.key].note)}" aria-label="Note for ${esc(it.label)}"></td></tr>`; }).join("")}
      </tbody></table>
      <label class="block text-[11px] uppercase tracking-wide font-bold text-black/45 mt-3" for="crdNote">Note for the office (optional)</label>
      <textarea id="crdNote" class="input text-sm w-full" rows="2" data-note>${esc((r.ready && r.ready.status === "ready" && r.ready.note) || "")}</textarea>
      <div class="flex items-center gap-2 justify-end mt-3"><span class="text-xs text-red-700 mr-auto" data-msg></span>
        <button type="button" class="pd-btn" data-x>Cancel</button>
        <button type="button" class="btn-primary text-sm px-4 py-2 rounded-lg" data-go>Mark ready for closeout</button></div>
    </div></div>`;
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.addEventListener("click", (e) => {
    if (e.target === ov || e.target.closest("[data-x]")) { close(); return; }
    const b = e.target.closest("[data-v]");
    if (b) {
      const tr = b.closest("[data-item]");
      val[tr.dataset.item].status = b.dataset.v;
      tr.querySelectorAll("[data-v]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    }
  });
  ov.querySelector("[data-go]").addEventListener("click", async (e) => {
    const msg = ov.querySelector("[data-msg]");
    const items = r.items.map((it) => ({ key: it.key, status: val[it.key].status, note: ov.querySelector(`[data-item="${it.key}"] [data-inote]`).value.trim() }));
    const miss = items.filter((i) => !i.status);
    if (miss.length) { msg.textContent = `Answer every item (${miss.length} left).`; return; }
    e.target.disabled = true;
    try {
      await api(`/closeout/job/${encodeURIComponent(qboId)}/ready`, { method: "POST", body: JSON.stringify({ items, note: ov.querySelector("[data-note]").value.trim() }) });
      close(); onDone && onDone();
    } catch (er) { e.target.disabled = false; msg.textContent = er?.message || String(er); }
  });
}
