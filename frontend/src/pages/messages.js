// Messages (2026-12-27): inbox and sent on the left, the open conversation on the right.
//   #/messages            the inbox          #/messages?id=<n>   one conversation
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { tabs } from "../utils/ui.js";
import { MAX_BODY, canMessage, compose, errText, projectHref, refreshMessages, rowHtml, toLine } from "../utils/messages.js";
import { sentFilesHtml, wireSentFiles } from "../utils/pay-run-send.js";

let box = "inbox";
let onMessage = null;

export async function messagesPage(routeFn) {
  const id = Number((location.hash.match(/[?&]id=(\d+)/) || [])[1]) || null;
  if (!canMessage()) {
    setShell({ title: "Messages", bodyHtml: `<div class="card p-6">Messages are for office and project staff.</div>`, routeFn });
    return;
  }
  setShell({
    title: "Messages",
    subtitle: "Only the people in a conversation can open it. With a project attached, it's also kept in the job's notes.",
    bodyHtml: `
      <div class="card msg-page" id="msgPage">
        <div class="msg-side">
          <div class="msg-head"><div id="msgTabs">${tabs([["inbox", "Inbox"], ["sent", "Sent"]], box, "data-box", true)}</div><button type="button" class="btn-primary" id="msgNew">New message</button></div>
          <div id="msgList" class="msg-list"><div class="hp-ph">Loading…</div></div>
        </div>
        <div id="msgView" class="msg-view"></div>
      </div>`,
    routeFn,
  });
  const page = document.getElementById("msgPage"), list = document.getElementById("msgList"), view = document.getElementById("msgView");
  const here = () => document.getElementById("msgPage") === page;     // false once they've left the page
  let current = null, opening = 0;

  const loadList = async () => {
    const mine = box;
    let r;
    try { r = await api(`/messages?box=${mine}`); } catch (_) { if (here()) list.innerHTML = `<div class="hp-ph">Couldn't load messages.</div>`; return; }
    if (!here() || mine !== box) return;
    list.innerHTML = r.items.map((t) => rowHtml(t, mine, current)).join("")
      || `<div class="hp-ph">${mine === "sent" ? "You haven't sent anything yet." : "No messages yet."}</div>`;
    list.querySelectorAll("[data-t]").forEach((b) => b.addEventListener("click", () => open(+b.dataset.t)));
  };

  const setHash = () => history.replaceState(null, "", location.pathname + (current ? `#/messages?id=${current}` : "#/messages"));
  const close = () => {
    current = null; setHash();
    page.classList.remove("msg-open");
    view.innerHTML = `<div class="msg-none">Pick a message to read it.</div>`;
    list.querySelector("[aria-current]")?.removeAttribute("aria-current");
  };

  const open = async (tid, { draft = "" } = {}) => {
    const run = ++opening;
    let t;
    try { t = await api(`/messages/${tid}`); }
    catch (e) { if (here() && run === opening) { close(); view.innerHTML = `<div class="msg-none">${esc(errText(e, "Couldn't open that message."))}</div>`; } return; }
    if (!here() || run !== opening) return;
    current = tid; setHash();
    page.classList.add("msg-open");
    view.innerHTML = `
      <div class="msg-top">
        <button type="button" class="hp-link msg-back" id="msgBack">← Back to the list</button>
        <h2 class="msg-title">${esc(t.subject)}</h2>
        <div class="msg-with" title="${esc(t.people.join(", "))}">${t.reply_only_to ? `From ${esc(t.reply_only_to)} to everyone` : `With ${esc(toLine(t))}`}</div>
        ${t.portal ? `<div class="msg-out">${esc(t.portal.name)} reads this conversation in the ${t.portal.kind === "crew" ? "crew" : "customer"} portal. Keep internal notes out of it.</div>` : ""}
        ${t.project ? `<a class="hp-link" href="${projectHref(t.project.qbo_id)}">${esc(t.project.name)}</a>${t.on_job ? `<span class="msg-with"> · also kept in the job's notes, replies too</span>` : ""}` : ""}
      </div>
      <div class="msg-thread" id="msgThread">${t.messages.map((x, i) => `
        <div class="msg-one ${x.mine ? "msg-mine" : ""}"><div class="msg-meta">${x.mine ? "You" : esc(x.sender)} · ${new Date(x.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</div><div class="msg-text">${esc(x.body)}</div>${i === 0 ? sentFilesHtml(t.pay_runs) : ""}</div>`).join("")}</div>
      <form class="msg-reply" id="msgReply">
        <label class="msg-lab" for="msgReplyBody">${t.portal ? `Reply to ${esc(t.portal.name)} (${t.portal.kind})` : t.reply_only_to ? `Reply (only ${esc(t.reply_only_to)} sees it)` : t.everyone ? "Write to everyone again" : t.people.length > 1 ? `Reply to all ${t.people.length}` : "Reply"}</label>
        <textarea id="msgReplyBody" class="input w-full" rows="3" maxlength="${MAX_BODY}"></textarea>
        <div class="flex items-center justify-between gap-3 mt-2"><span id="msgReplyErr" class="text-sm text-rose-600" role="alert"></span><button class="btn-primary">Send</button></div>
      </form>`;
    const body = view.querySelector("#msgReplyBody"), thread = view.querySelector("#msgThread");
    body.value = draft;
    wireSentFiles(view);
    thread.scrollTop = thread.scrollHeight;
    view.querySelector("#msgBack").addEventListener("click", close);
    view.querySelector("#msgReply").addEventListener("submit", async (e) => {
      e.preventDefault();
      const err = view.querySelector("#msgReplyErr"), btn = view.querySelector(".msg-reply .btn-primary");
      if (!body.value.trim()) { err.textContent = "Write a reply first."; return; }
      err.textContent = ""; btn.disabled = true;
      try {
        const r = await api(`/messages/${tid}/reply`, { method: "POST", body: JSON.stringify({ body: body.value }) });
        if (here()) { await open(r.id); loadList(); }
      } catch (x) { btn.disabled = false; err.textContent = errText(x, "It didn't send. Try again."); }
    });
    loadList();
    refreshMessages();
  };

  page.querySelectorAll("[data-box]").forEach((b) => b.addEventListener("click", () => {
    box = b.dataset.box;
    page.querySelectorAll("[data-box]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    loadList();
  }));
  document.getElementById("msgNew").addEventListener("click", () => compose((tid) => { if (here()) open(tid); }));

  // Something new while the page is open: refresh the list, and the conversation if
  // it's this one (keeping what they're typing).
  if (onMessage) window.removeEventListener("opi:message", onMessage);
  onMessage = (e) => {
    if (!here()) return;
    if (e.detail.thread_id === current) open(current, { draft: view.querySelector("#msgReplyBody")?.value || "" });
    else loadList();
  };
  window.addEventListener("opi:message", onMessage);

  if (id) await open(id); else { close(); loadList(); }
}
