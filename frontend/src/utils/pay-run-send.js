// Send an approved pay run (2026-12-30, Julie): Crews > Pay runs. An in-app message to
// the people picked, with the list kept as sent (backend/app/crewpay/runsend.py).
import { api, getToken } from "../api.js";
import { escapeHtml as esc } from "./html.js";
import { modal, closeModal, toast } from "./help.js";
import { errText } from "./messages.js";

const money = (n) => `$${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export async function payRunFile(path, date, fmt) {
  try {
    const r = await fetch(`/api/crew-payments/run-send/${path}fmt=${fmt}`, { headers: { Authorization: `Bearer ${getToken()}` } });
    if (!r.ok) throw new Error();
    const u = URL.createObjectURL(await r.blob()), a = document.createElement("a");
    a.href = u; a.download = `Pay run ${date}.${fmt}`; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 10000);
  } catch (_) { toast("Couldn't make the file. Try again in a moment."); }
}

// The buttons under a message that carried a pay run.
export const sentFilesHtml = (files) => (files || []).map((f) => `<div class="flex flex-wrap gap-2 mt-3">
  <button type="button" class="pd-btn" data-prf="${f.id}" data-d="${esc(f.date)}" data-fmt="xlsx">Excel, as sent</button>
  <button type="button" class="pd-btn" data-prf="${f.id}" data-d="${esc(f.date)}" data-fmt="pdf">PDF, as sent</button></div>`).join("");
export const wireSentFiles = (root) => root.querySelectorAll("[data-prf]").forEach((b) =>
  b.addEventListener("click", () => payRunFile(`${b.dataset.prf}/file?`, b.dataset.d, b.dataset.fmt)));

export async function sendPayRun({ date, label, rows, onSent }) {
  let r;
  try { r = await api("/crew-payments/run-send/people"); }
  catch (_) { toast("Couldn't open that. Try again in a moment."); return; }
  const left = (x) => x.left ?? x.amount;
  const sum = (g) => Math.round(g.reduce((t, x) => t + left(x), 0) * 100) / 100;
  const ok = rows.filter((x) => x.approval?.decision === "approved"), held = rows.filter((x) => x.approval?.decision === "hold");
  const m = modal(`
    <div class="text-lg font-extrabold">Send pay run</div>
    <div class="msg-with mb-3">${esc(label)} · ${ok.length} approved, <b>${money(sum(ok))}</b>${held.length ? ` · ${held.length} on hold, ${money(sum(held))}` : ""}</div>
    <fieldset class="msg-opts"><legend class="msg-lab">Who it's for</legend>${r.people.map((p) => `<label><input type="checkbox" name="prTo" value="${p.id}"${r.last.includes(p.id) ? " checked" : ""}><span><b>${esc(p.name)}</b> ${esc(p.role)}</span></label>`).join("") || "Nobody else can open crew pay."}</fieldset>
    <label class="msg-lab" for="prNote">Note (optional)</label>
    <textarea id="prNote" class="input w-full" rows="2" maxlength="1000"></textarea>
    <div class="msg-with mt-2">They get a message in the app with the total for each crew, and the list as Excel and PDF. It stays as it is now, even if something changes later. The app can't email yet; to email it yourself, download it from the pay run.</div>
    <div id="prErr" class="text-sm text-rose-600 min-h-[1.25rem] mt-1" role="alert"></div>
    <div class="flex justify-end gap-2 mt-1"><button type="button" class="pd-btn" data-x>Close</button><button type="button" class="btn-primary" id="prSend">Send</button></div>`, { wide: true });
  m.querySelector("#prSend").addEventListener("click", async (e) => {
    const to = [...m.querySelectorAll("[name=prTo]:checked")].map((x) => +x.value), err = m.querySelector("#prErr");
    if (!to.length) { err.textContent = "Choose who it's for."; return; }
    err.textContent = ""; e.target.disabled = true;
    try {
      const x = await api("/crew-payments/run-send", { method: "POST", body: JSON.stringify({ date, to, note: m.querySelector("#prNote").value, seen: sum(ok) }) });
      closeModal(m); toast(`Sent to ${x.sent_to.join(", ")}`); onSent?.();
    } catch (x) { e.target.disabled = false; err.textContent = errText(x, "It didn't send. Try again."); }
  });
}
