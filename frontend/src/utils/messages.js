// Messages between staff (2026-12-27): the envelope in the top bar, its panel, and
// the "New message" form. The full page is pages/messages.js; the API is
// backend/app/messages. Only the people in a conversation can open it; with a
// project attached it's also kept in the job's Notes & office changes.
import { api, getMe, hasCapability } from "../api.js";
import { escapeHtml as esc } from "./html.js";
import { modal, closeModal, toast } from "./help.js";

export const MAX_BODY = 5000;
const ICON = `<svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.5 7l8.5 6 8.5-6"/></svg>`;
const POLL = 60000;
let lastSeen = null;      // newest message id we've already told them about

export const canMessage = () => !["crew_lead", "crew_foreman"].includes(String(getMe()?.role || "").toLowerCase());

export const buttonHtml = () => `
  <div class="relative">
    <button id="msgBtn" type="button" class="hp-iconbtn" aria-label="Messages" title="Messages">${ICON}<span id="msgBadge" class="hp-badge hidden">0</span></button>
    <div id="msgPanel" class="hp-panel hidden" role="dialog" aria-label="Messages"></div>
  </div>`;

export function startMessages() {
  refreshMessages();
  setInterval(() => { if (!document.hidden) refreshMessages(); }, POLL);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshMessages(); });
}

export async function refreshMessages() {
  if (!document.getElementById("msgBadge") || !getMe()) return;
  let r;
  try { r = await api("/messages/unread"); } catch (_) { return; }     // signed out or offline
  const b = document.getElementById("msgBadge");
  if (!b) return;
  b.textContent = r.unread > 99 ? "99+" : String(r.unread);
  b.classList.toggle("hidden", !r.unread);
  document.getElementById("msgBtn").setAttribute("aria-label", r.unread ? `Messages, ${r.unread} unread` : "Messages");
  const id = r.latest?.id || 0;
  // A new one while they're working: say so once. Not on page load, and not on the
  // Messages page, which shows it by itself.
  if (lastSeen !== null && id > lastSeen) {
    window.dispatchEvent(new CustomEvent("opi:message", { detail: r.latest }));
    if (!location.hash.startsWith("#/messages")) {
      toast(`${r.latest.sender}: ${r.latest.subject}`, [{ label: "Open", fn: () => openThread(r.latest.thread_id) }, { label: "Later", fn: () => {} }]);
    }
  }
  lastSeen = Math.max(lastSeen || 0, id);
}

export const openThread = (id) => { location.hash = `#/messages?id=${id}`; };

// The API answers {"detail": "..."}: show the sentence, not the wrapping.
export function errText(e, fallback) {
  try { const d = JSON.parse(e.message).detail; if (typeof d === "string") return d; } catch (_) { /* not ours */ }
  return fallback;
}

export function when(iso) {
  const d = new Date(iso), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toLocaleDateString([], d.getFullYear() === now.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "2-digit" });
}

export const toLine = (t) => t.everyone ? "Everyone" : t.people.length > 3 ? `${t.people.slice(0, 2).join(", ")} +${t.people.length - 2}` : t.people.join(", ");

// One conversation in a list (panel and page).
export const rowHtml = (t, box, current = null) => `
  <button type="button" class="msg-row ${t.unread ? "msg-new" : ""}" data-t="${t.id}" ${t.id === current ? 'aria-current="true"' : ""}>
    <span class="msg-who">${esc(box === "sent" ? `To ${toLine(t)}` : t.sender)}</span><span class="msg-at">${when(t.at)}</span>
    <span class="msg-subj">${t.unread ? '<span class="sr-only">Unread. </span>' : ""}${esc(t.subject)}${t.everyone && box !== "sent" ? ' <span class="hp-n-tag">Everyone</span>' : ""}${t.portal ? ` <span class="hp-n-tag msg-tag">${t.portal === "crew" ? "Crew" : "Customer"}</span>` : ""}${t.n > 1 ? ` <span class="msg-n">${t.n}</span>` : ""}</span>
    <span class="msg-snip">${esc(t.snippet)}</span>
  </button>`;

export async function renderPanel(p) {
  const hide = () => p.classList.add("hidden");
  p.innerHTML = `<div class="hp-ph">Loading…</div>`;
  let r;
  try { r = await api("/messages?box=inbox&limit=8"); } catch (_) { p.innerHTML = `<div class="hp-ph">Couldn't load messages.</div>`; return; }
  p.innerHTML = `
    <div class="hp-phead"><span class="font-bold">Messages</span>
      <span class="flex gap-3"><button type="button" class="hp-link" data-new>New message</button><button type="button" class="hp-link" data-all>Inbox and sent</button></span></div>
    ${r.items.map((t) => rowHtml(t, "inbox")).join("") || `<div class="hp-ph">No messages yet. New message writes to one person, several, or everyone.</div>`}`;
  p.querySelector("[data-new]").addEventListener("click", () => { hide(); compose(); });
  p.querySelector("[data-all]").addEventListener("click", () => { hide(); location.hash = "#/messages"; });
  p.querySelectorAll("[data-t]").forEach((b) => b.addEventListener("click", () => { hide(); openThread(b.dataset.t); }));
}

export const projectHref = (qboId) => `#/${hasCapability("page.pm_portal") ? "pm" : "entity"}/project/${encodeURIComponent(qboId)}`;

// The job on screen, so a message written from its page starts with it attached.
function jobOnScreen() {
  const m = location.hash.match(/^#\/(?:pm|entity)\/project\/([^?]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

// What's typed is kept until it's sent, so closing the form by accident loses nothing.
const DRAFT = "opi_msg_draft";
const readDraft = () => { try { return JSON.parse(sessionStorage.getItem(DRAFT)) || {}; } catch (_) { return {}; } };
const saveDraft = (d) => { try { d ? sessionStorage.setItem(DRAFT, JSON.stringify(d)) : sessionStorage.removeItem(DRAFT); } catch (_) {} };

// Write to the customer or a crew on one job (12/29). They read it in their portal.
export async function composePortal(qboId, onSent) {
  let r;
  try { r = await api(`/messages/portal/${encodeURIComponent(qboId)}`); }
  catch (e) { toast(errText(e, "Couldn't open that. Try again in a moment.")); return; }
  const first = r.options.findIndex((o) => o.ready);
  const m = modal(`
    <div class="text-lg font-extrabold">Message the customer or a crew</div>
    <div class="msg-with mb-3">${esc(r.project)}</div>
    <fieldset class="msg-opts"><legend class="msg-lab">Who it's for</legend>${r.options.map((o, i) => `<label class="${o.ready ? "" : "off"}"><input type="radio" name="msgPo" value="${i}"${i === first ? " checked" : ""}${o.ready ? "" : " disabled"}><span><b>${esc(o.name)}</b> ${esc(o.role)}${o.why ? `<small>${esc(o.why)}</small>` : ""}</span></label>`).join("")}</fieldset>
    <label class="msg-lab" for="msgPb">Message</label>
    <textarea id="msgPb" class="input w-full" rows="5" maxlength="${MAX_BODY}"${first < 0 ? " disabled" : ""}></textarea>
    <div class="msg-out">They read exactly this in their portal${r.email ? ", and get it by email" : ". They aren't emailed yet: the app's mailbox isn't set up"}. It's also kept in the job's notes.</div>
    <div id="msgPe" class="text-sm text-rose-600 min-h-[1.25rem] mt-1" role="alert"></div>
    <div class="flex justify-end gap-2 mt-1"><button type="button" class="pd-btn" data-x>Close</button><button type="button" class="btn-primary" id="msgPs"${first < 0 ? " disabled" : ""}>Send</button></div>`, { wide: true });
  m.querySelector("#msgPs").addEventListener("click", async (e) => {
    const o = r.options[+(m.querySelector("[name=msgPo]:checked")?.value ?? -1)], body = m.querySelector("#msgPb").value, err = m.querySelector("#msgPe");
    if (!o) { err.textContent = "Choose who it's for."; return; }
    if (!body.trim()) { err.textContent = "Write a message first."; m.querySelector("#msgPb").focus(); return; }
    err.textContent = ""; e.target.disabled = true;
    try {
      const x = await api("/messages/portal", { method: "POST", body: JSON.stringify({ project_qbo_id: String(qboId), portal: o.portal, key: o.key, body }) });
      closeModal(m); toast(`Sent to ${o.name}`); onSent?.(x.id);
    } catch (x) { e.target.disabled = false; err.textContent = errText(x, "It didn't send. Try again."); }
  });
}

export async function compose(onSent) {
  let everyoneCount, all;
  try { all = (await api("/messages/people")).people; everyoneCount = all.length; }
  catch (_) { toast("Couldn't open a new message. Try again in a moment."); return; }
  const d = { to: [], everyone: false, subject: "", body: "", project: null, ...readDraft() };
  d.to = d.to.filter((id) => all.some((u) => u.id === id));
  const job = jobOnScreen();
  if (!d.body && !d.project && job) {
    try { d.project = (await api(`/messages/projects?id=${encodeURIComponent(job)}`)).items[0] || null; }
    catch (_) { /* they can still pick it */ }
  }
  const m = modal(`
    <div class="text-lg font-extrabold mb-3">New message</div>
    <label class="msg-lab" for="msgTo">To</label>
    <div class="msg-to input" id="msgToBox"><span id="msgChips" class="contents"></span><input id="msgTo" type="text" autocomplete="off" placeholder="Type a name" role="combobox" aria-expanded="false" aria-controls="msgPick"></div>
    <div id="msgPick" class="msg-pick hidden" role="listbox"></div>
    <label class="msg-all"><input type="checkbox" id="msgEveryone"> Everyone (${everyoneCount} people)</label>
    <label class="msg-lab" for="msgSubject">Subject</label>
    <input id="msgSubject" class="input w-full" maxlength="200" autocomplete="off">
    <label class="msg-lab" for="msgBody">Message</label>
    <textarea id="msgBody" class="input w-full" rows="6" maxlength="${MAX_BODY}"></textarea>
    <label class="msg-lab" for="msgProj">Project (optional)</label>
    <div id="msgProjBox"></div>
    <div id="msgErr" class="text-sm text-rose-600 min-h-[1.25rem] mt-1" role="alert"></div>
    <div class="flex justify-end gap-2 mt-1"><button type="button" class="pd-btn" data-x>Close</button><button type="button" class="btn-primary" id="msgSend">Send</button></div>`, { wide: true });
  const $ = (s) => m.querySelector(s);
  const keep = () => saveDraft(d);
  const name = (id) => all.find((u) => u.id === id)?.name || "";
  $("#msgSubject").value = d.subject; $("#msgBody").value = d.body; $("#msgEveryone").checked = d.everyone;

  // ---- people
  const input = $("#msgTo"), pick = $("#msgPick");
  let hits = [], at = 0;
  const chips = () => {
    $("#msgToBox").classList.toggle("msg-off", d.everyone);
    input.disabled = d.everyone;
    input.placeholder = d.everyone ? "Everyone" : d.to.length ? "" : "Type a name";
    $("#msgChips").innerHTML = d.everyone ? "" : d.to.map((id) => `<span class="msg-chip">${esc(name(id))}<button type="button" data-rm="${id}" aria-label="Remove ${esc(name(id))}">×</button></span>`).join("");
    m.querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", () => { d.to = d.to.filter((x) => x !== +b.dataset.rm); chips(); keep(); input.focus(); }));
  };
  const closePick = () => { pick.classList.add("hidden"); input.setAttribute("aria-expanded", "false"); };
  const drawPick = () => {
    const q = input.value.trim().toLowerCase();
    hits = all.filter((u) => !d.to.includes(u.id) && (!q || u.name.toLowerCase().includes(q)));
    at = Math.min(at, Math.max(0, hits.length - 1));
    pick.innerHTML = hits.map((u, i) => `<button type="button" role="option" tabindex="-1" aria-selected="${i === at}" data-u="${u.id}"><span>${esc(u.name)}</span><span class="msg-role">${esc(u.role)}</span></button>`).join("") || `<div class="hp-ph">Nobody by that name.</div>`;
    pick.classList.remove("hidden"); input.setAttribute("aria-expanded", "true");
    pick.querySelectorAll("[data-u]").forEach((b) => b.addEventListener("mousedown", (e) => { e.preventDefault(); add(+b.dataset.u); }));
    pick.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  };
  const add = (id) => { d.to.push(id); input.value = ""; at = 0; err(""); chips(); keep(); closePick(); input.focus(); };
  input.addEventListener("click", drawPick);
  input.addEventListener("input", () => { at = 0; drawPick(); });
  input.addEventListener("blur", closePick);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (!pick.classList.contains("hidden")) at = Math.max(0, Math.min(hits.length - 1, at + (e.key === "ArrowDown" ? 1 : -1))); drawPick(); }
    else if (e.key === "Enter") { e.preventDefault(); if (!pick.classList.contains("hidden") && hits[at]) add(hits[at].id); }
    else if (e.key === "Backspace" && !input.value && d.to.length) { d.to.pop(); chips(); keep(); }
  });
  $("#msgEveryone").addEventListener("change", (e) => { d.everyone = e.target.checked; closePick(); chips(); keep(); });
  $("#msgSubject").addEventListener("input", (e) => { d.subject = e.target.value; keep(); });
  $("#msgBody").addEventListener("input", (e) => { d.body = e.target.value; keep(); });

  // ---- project
  const drawProj = () => {
    const box = $("#msgProjBox");
    if (d.project) {
      box.innerHTML = `<span class="msg-chip">${esc(d.project.name)}<button type="button" aria-label="Remove the project">×</button></span>
        <div class="msg-onjob">This message and its replies are also kept in the job's Notes & office changes, where everyone who works on the job can read them. Remove the project to keep it private.</div>`;
      box.querySelector("button").addEventListener("click", () => { d.project = null; keep(); drawProj(); });
      return;
    }
    box.innerHTML = `<input id="msgProj" class="input w-full" autocomplete="off" placeholder="Job number or name"><div class="msg-pick hidden"></div>`;
    const inp = box.querySelector("input"), list = box.querySelector(".msg-pick");
    let timer, run = 0;
    inp.addEventListener("input", () => {
      clearTimeout(timer);
      const q = inp.value.trim(), mine = ++run;
      if (q.length < 2) { list.classList.add("hidden"); return; }
      timer = setTimeout(async () => {
        let items;
        try { items = (await api(`/messages/projects?q=${encodeURIComponent(q)}`)).items; } catch (_) { return; }
        if (mine !== run) return;
        list.innerHTML = items.map((x, i) => `<button type="button" data-i="${i}"><span>${esc(x.name)}</span></button>`).join("") || `<div class="hp-ph">No project matches.</div>`;
        list.classList.remove("hidden");
        list.querySelectorAll("[data-i]").forEach((b) => b.addEventListener("click", () => { d.project = items[+b.dataset.i]; keep(); drawProj(); }));
      }, 250);
    });
  };

  const err = (t) => { $("#msgErr").textContent = t; };
  $("#msgSend").addEventListener("click", async (e) => {
    if (!d.everyone && !d.to.length) { err(input.value.trim() ? "Pick the person from the list." : "Choose who it's for."); input.focus(); return; }
    if (!d.body.trim()) { err("Write a message first."); $("#msgBody").focus(); return; }
    err(""); e.target.disabled = true;
    try {
      const r = await api("/messages", { method: "POST", body: JSON.stringify({ to: d.everyone ? [] : d.to, everyone: d.everyone, subject: d.subject, body: d.body, project_qbo_id: d.project?.qbo_id || null }) });
      saveDraft(null); closeModal(m);
      toast(`Sent to ${d.everyone ? `everyone (${r.sent_to})` : r.sent_to === 1 ? name(d.to[0]) : `${r.sent_to} people`}`);
      onSent?.(r.id);
    } catch (x) { e.target.disabled = false; err(errText(x, "It didn't send. Try again.")); }
  });
  chips(); drawProj();
}
