// The conversation with OnPoint Installers on one job, in the customer and crew
// portals (12/29). Same box in both: what was said, then a place to write.
//   mountChat(el, { load, send, pm, phone, focus, signal })
//     load()      -> { messages: [{id, body, at, sender, mine}], email, preview }
//     send(body)  -> { ok, emailed, to_pm }
//   pm = the project manager's name (or null: the office answers).
// Backend: backend/app/messages/portal.py. Half-typed text is kept for the tab.
import { escapeHtml as esc } from "./html.js";

const MAX = 5000;
const stamp = (iso) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export const chatHtml = (id, pm) => `<div class="pc" id="${id}"><div class="pc-h"><h2>Messages</h2><span>with ${pm ? esc(pm) : "the OnPoint Installers office"}</span></div>
  <div class="pc-list" data-list aria-live="polite"><p class="pc-note">Loading…</p></div>
  <form class="pc-form" data-form><label for="${id}-t">${pm ? `Write to ${esc(pm.split(" ")[0])}` : "Write to the office"}</label>
    <textarea id="${id}-t" rows="2" maxlength="${MAX}"></textarea>
    <div class="pc-foot"><span class="pc-note" data-note role="status"></span><button type="submit" class="pc-send">Send</button></div></form></div>`;

export function mountChat(el, { key, load, send, pm, phone, focus = false, signal }) {
  if (!el) return;
  const $ = (s) => el.querySelector(s);
  const list = $("[data-list]"), form = $("[data-form]"), box = $("textarea"), note = $("[data-note]"), btn = $(".pc-send");
  const KEY = `opi_pc_${key}`;
  const who = pm ? pm.split(" ")[0] : "The office";
  let last = -1, info = { email: false, preview: false };
  const hint = () => {
    note.classList.remove("bad");
    note.textContent = info.preview ? "Staff preview: messages can't be sent from here."
      : `${info.email ? "You'll get an email copy, and another when we answer." : `${who === "The office" ? "The office answers" : `${who} answers`} here.`}${phone ? " Urgent? Please call." : ""}`;
  };
  try { box.value = sessionStorage.getItem(KEY) || ""; } catch (_) { /* private mode */ }

  async function draw(scroll) {
    let r;
    try { r = await load(); } catch (e) { if (last < 0) list.innerHTML = `<p class="pc-note bad">Couldn't load the messages. ${esc(e.message || "")}</p>`; return; }
    if (!el.isConnected) return;
    info = r;
    box.disabled = btn.disabled = !!r.preview;
    const top = r.messages.length ? r.messages[r.messages.length - 1].id : 0;
    if (top === last) return;
    const grew = last >= 0 && top > last;
    last = top;
    list.innerHTML = r.messages.map((m) => `<div class="pc-m${m.mine ? " mine" : ""}"><small>${esc(m.sender)} · ${stamp(m.at)}</small><div>${esc(m.body)}</div></div>`).join("")
      || `<p class="pc-note">Nothing yet. Ask a question or send an update about this job.</p>`;
    if (scroll || grew) list.scrollTop = list.scrollHeight;
    if (last === top && !note.dataset.sent) hint();
  }

  box.addEventListener("input", () => { try { sessionStorage.setItem(KEY, box.value); } catch (_) { /* private mode */ } if (note.dataset.sent) { delete note.dataset.sent; hint(); } });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = box.value.trim();
    note.classList.remove("bad");
    if (!body) { note.textContent = "Write a message first."; box.focus(); return; }
    btn.disabled = true; btn.textContent = "Sending…";
    try {
      const r = await send(body);
      box.value = ""; try { sessionStorage.removeItem(KEY); } catch (_) { /* private mode */ }
      note.dataset.sent = "1";
      note.textContent = r.emailed ? "Sent. We emailed you a copy." : "Sent.";
      await draw(true);
    } catch (x) { note.classList.add("bad"); note.textContent = x.message || "It didn't send. Try again."; }
    btn.disabled = false; btn.textContent = "Send";
  });
  draw(true).then(() => { if (focus) { el.scrollIntoView({ block: "center" }); if (!box.disabled) box.focus({ preventScroll: true }); } });
  const t = setInterval(() => { if (!el.isConnected) return clearInterval(t); if (!document.hidden) draw(false); }, 45000);
  signal?.addEventListener("abort", () => clearInterval(t));
}
