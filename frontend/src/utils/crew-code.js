// Crew field codes, shown and set in place (12/7 owner feedback): no "Name for the
// code?" prompt, no "read it aloud" alert. The code shows on screen (Projects
// Dashboard → Crew tab, and Teams) for people who may manage it. Codes set before
// 12/7 were stored scrambled only, so they show as hidden until a new code is set.
// Used by pages/pm.js (mountPmCrewTab) and pages/teams.js.
import { api } from "../api.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// The code itself, big enough to read aloud; or why it can't be shown.
export function crewCodeHtml(pc) {
  if (!pc) return "";
  if (pc.code) return `<span class="cc-code" title="Field code: they type this on their phone at ${esc(location.origin)}/#/field">${esc(pc.code)}</span>`;
  return `<span class="cc-hidden" title="This code was set before codes were shown on screen. Set a new code to see it here (the old one stops working).">Code hidden (set before 12/7)</span>`;
}

function randomCode() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(1000 + (a[0] % 9000));
}

// Swap the clicked button's row for a small inline editor: the code box starts
// with a random 4-digit code (type another if you like), then Save / Cancel.
// onDone() re-renders the page section.
export function openCrewCodeEditor(btn, { crewId, role, label, onDone }) {
  const host = btn.closest("[data-cc-host]") || btn.parentElement;
  if (!host || host.querySelector(".cc-edit")) return;
  const kids = [...host.children];
  kids.forEach((k) => { k.dataset.ccDisp = k.style.display; k.style.display = "none"; });
  host.insertAdjacentHTML("beforeend", `<div class="cc-edit">
      <label class="cc-lbl">New code
        <input class="cc-in" inputmode="numeric" pattern="[0-9]*" maxlength="6" value="${randomCode()}" aria-label="New 4-6 digit code"></label>
      <button type="button" class="cc-save">Save code</button>
      <button type="button" class="cc-cancel">Cancel</button>
      <span class="cc-msg" aria-live="polite"></span>
    </div>`);
  const ed = host.querySelector(".cc-edit");
  const inp = ed.querySelector(".cc-in"), msg = ed.querySelector(".cc-msg"), save = ed.querySelector(".cc-save");
  inp.focus(); inp.select();
  const cancel = () => { ed.remove(); kids.forEach((k) => { k.style.display = k.dataset.ccDisp || ""; }); };
  ed.querySelector(".cc-cancel").addEventListener("click", cancel);
  const go = async () => {
    const c = inp.value.trim();
    if (!/^\d{4,6}$/.test(c)) { msg.textContent = "Use 4-6 digits."; return; }
    save.disabled = true; msg.textContent = "Saving…";
    try {
      await api("/crew-auth/passcodes", { method: "POST", body: JSON.stringify({ crew_id: Number(crewId), role, label, code: c }) });
      onDone && onDone(true);
    } catch (err) {
      let d = err?.message || "Couldn't save the code.";
      try { const o = JSON.parse(d); if (o && o.detail) d = o.detail; } catch (_) {}
      save.disabled = false;
      msg.textContent = d;
      if (/already in use/i.test(d)) { inp.value = randomCode(); inp.select(); msg.textContent = "That code is taken. Here's another one."; }
    }
  };
  save.addEventListener("click", go);
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); if (e.key === "Escape") cancel(); });
}
