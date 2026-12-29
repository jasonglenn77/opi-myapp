// Customer portal (public route #/client), redesigned 12/5 in the Projects
// dashboard's look. A customer opens the private link OnPoint gave them
// (#/client?k=<token>) and gets a 30-day customer session (localStorage
// opi_client_session, never a staff token). Backend: backend/app/custportal/routes.py.
//
//   #/client                    dashboard: tiles that filter (active projects, contract
//                               value, invoiced, paid, open balance + past due), a timeline
//                               of their projects, change orders waiting on them, recent
//                               activity (photos, invoices, payments), charts (billed and
//                               paid by month, open invoices by age, billed so far per
//                               project), their projects by group, and their invoices.
//   #/client/project/<id>       one project (pages/client-project.js): PM contact, progress,
//                               dates, change orders to approve, photos with a lightbox,
//                               invoices, shared documents. Also #/client?p=<id>
//                               (optionally &photos=before|progress|completion).
import { showAuth } from "../shell.js";
import {
  KEY, PKEY, ctoken, isPreview, clearSession, DAY as DAYMS, capi, esc, pd, days, fd, fdy, range, m$, m0, pct, plural, ini, G, ORDER, tone, chip, invChip,
  SETS, MON, wireTips, swap, lazyImages, miniSteps, openUpdates, staffToken, sapi, startPreview,
} from "./client-ui.js";
import { projectHtml, wireProject, clearProjectCache } from "./client-project.js";
import { homeIconStrip, homeIconLink, fromIcon } from "../utils/home-icon.js";

let D = null, loadedAt = 0, loadedFor = null, loading = null;
let lastMode = null;
const st = { kf: null, grp: "all", q: "", inv: "open", age: null, showDone: false, invAll: false };

async function load(fresh = false) {
  const tok = ctoken();
  if (!fresh && D && loadedFor === tok && Date.now() - loadedAt < 60000) return D;
  if (loading) return loading;
  loading = capi(`/dashboard${fresh ? "?fresh=1" : ""}`).then((d) => {
    const P = {};
    for (const p of d.projects) P[p.id] = p;
    d.P = P;
    D = d; loadedAt = Date.now(); loadedFor = tok;
    return d;
  }).finally(() => { loading = null; });
  return loading;
}

function root() {
  showAuth();
  const r = document.getElementById("authRoot");
  r.className = "cpx-root";
  return r;
}

function frame(inner, d) {
  const who = d ? `<div class="cpx-who"><b>${esc(d.customer || "")}</b>${d.name ? `<span>${esc(d.name)}</span>` : ""}</div>` : "";
  const pv = isPreview() && d ? previewBar(d) : "";
  return `<div class="cpx" id="cpx">${pv}
    <header class="cpx-top"><div class="cpx-topin">
      <a class="cpx-brand" href="#/client" aria-label="Your projects"><img src="/assets/opi-wordmark-light.webp" alt="" width="40" height="40">
        <span><b>OnPoint Installers</b><small>Customer portal</small></span></a>
      ${who}
      ${d ? bellHtml(d) : ""}
      ${d && !isPreview() ? `<button type="button" class="cpx-out" id="cpxOut">Sign out</button>` : ""}
    </div></header>
    <main class="cpx-main">${inner}</main>
    <footer class="cpx-foot">Questions? Contact your OnPoint Installers project manager. · © ${new Date().getFullYear()} OnPoint Installers${isPreview() ? "" : homeIconLink()}</footer>
  </div>`;
}

// 12/14 View as customer (owner): OPI staff see the portal exactly as the customer
// does, to check it and to walk a customer through it. The bar says whose portal it
// is, switches to another customer, login or project, and exits. Read-only: Approve/
// Decline, read marks and the email switch are off (the server refuses them too).
function previewBar(d) {
  const lg = d.preview_login, who = lg ? [lg.name, lg.email].filter(Boolean).join(" · ") : "";
  return `<div class="cpx-preview" role="region" aria-label="Staff preview">
    <span class="cpx-pvt"><b>Viewing as ${esc(d.customer || "this customer")}</b>${who ? ` <span class="cpx-pvlg">${esc(who)}'s login</span>` : ""} — this is what they see. Read-only: nothing you do here changes their portal.</span>
    ${staffToken() ? `<span class="cpx-pvsw"><input type="search" id="cpxPvQ" autocomplete="off" placeholder="Switch customer, login or project…" aria-label="Switch to another customer, login or project" aria-controls="cpxPvHits" aria-expanded="false">
      <div class="cpx-pvhits" id="cpxPvHits" role="listbox" hidden></div></span>` : ""}
    <button type="button" id="cpxEndPv">Exit preview</button></div>`;
}

function wirePreviewBar(r, sig) {
  r.querySelector("#cpxEndPv")?.addEventListener("click", () => {
    sessionStorage.removeItem(PKEY); D = null;
    try { window.close(); } catch (_) { /* not opened by the app */ }
    setTimeout(() => { location.hash = "#/customer-portal"; }, 150);   // the tab stayed open: back to the office page
  }, sig);
  const q = r.querySelector("#cpxPvQ"), box = r.querySelector("#cpxPvHits");
  if (!q || !box) return;
  let t, seq = 0, res = null;
  const close = () => { box.hidden = true; q.setAttribute("aria-expanded", "false"); };
  const row = (k, i, title, sub) => `<button type="button" role="option" data-pk="${k}" data-pi="${i}"><b>${esc(title)}</b><small>${esc(sub)}</small></button>`;
  const draw = () => {
    const C = res.customers || [], L = res.logins || [], P = res.projects || [];
    const cs = (c) => [c.projects != null ? plural(c.projects, "project") : "", c.invoices ? `${plural(c.invoices, "QuickBooks invoice")}` : "",
      c.logins ? plural(c.logins, "login") : "no login yet"].filter(Boolean).join(" · ");
    box.innerHTML = (C.length ? `<div class="h">Customers</div>${C.map((c, i) => row("c", i, c.name, cs(c))).join("")}` : "")
      + (L.length ? `<div class="h">Logins</div>${L.map((a, i) => row("l", i, a.name || a.email || "Login", [a.email && a.name ? a.email : "", a.customer, a.active ? "" : "ended"].filter(Boolean).join(" · "))).join("")}` : "")
      + (P.length ? `<div class="h">Projects</div>${P.map((p, i) => row("p", i, p.name, p.customer || "")).join("")}` : "")
      || `<div class="e">${q.value.trim().length < 2 ? "Type a customer, email or project." : "Nothing matches."}</div>`;
    box.hidden = false; q.setAttribute("aria-expanded", "true");
  };
  const find = async () => {
    const my = ++seq;
    try { const x = await sapi(`/preview/options?q=${encodeURIComponent(q.value.trim())}`); if (my === seq) { res = x; draw(); } }
    catch (e) { if (my === seq) { box.innerHTML = `<div class="e">${esc(e.message)}</div>`; box.hidden = false; } }
  };
  q.addEventListener("focus", () => { if (res) draw(); else find(); }, sig);
  q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(find, 220); }, sig);
  q.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { close(); q.blur(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); box.querySelector("button")?.focus(); }
  }, sig);
  box.addEventListener("keydown", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (e.key === "ArrowDown") { e.preventDefault(); (b.nextElementSibling?.tagName === "BUTTON" ? b.nextElementSibling : b.nextElementSibling?.nextElementSibling)?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); const p = b.previousElementSibling?.tagName === "BUTTON" ? b.previousElementSibling : b.previousElementSibling?.previousElementSibling; (p || q).focus(); }
    else if (e.key === "Escape") { close(); q.focus(); }
  }, sig);
  document.addEventListener("click", (e) => { if (!e.target.closest(".cpx-pvsw")) close(); }, sig);
  box.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-pk]");
    if (!b || !res) return;
    const i = +b.dataset.pi, k = b.dataset.pk;
    const x = k === "c" ? res.customers[i] : k === "l" ? res.logins[i] : res.projects[i];
    const body = k === "l" ? { access_id: x.id } : { customer_qbo_id: k === "p" ? x.customer_qbo_id : x.qbo_id };
    box.innerHTML = `<div class="e">Opening ${esc(k === "p" ? x.customer || x.name : x.customer || x.name || x.email || "")}…</div>`;
    try {
      await startPreview(body);
    } catch (err) { box.innerHTML = `<div class="e">${esc(err.message)}</div>`; return; }
    D = null; clearProjectCache();
    Object.assign(st, { kf: null, kx: null, grp: "all", q: "", inv: "open", age: null, showDone: false, invAll: false });
    const h = k === "p" ? `#/client/project/${encodeURIComponent(x.qbo_id)}` : "#/client";
    if (location.hash === h) clientPage(); else location.hash = h;
  }, sig);
}

// 12/14: the Updates bell, with the number not read yet.
function bellHtml(d) {
  const n = d.unread?.total || 0;
  return `<button type="button" class="cpx-bell" id="cpxBell" aria-label="${n ? `Updates, ${n} new` : "Updates"}" aria-haspopup="dialog">
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z"/></svg>
    <span>Updates</span>${n ? `<span class="n" id="cpxBellN">${n > 99 ? "99+" : n}</span>` : ""}</button>`;
}
function setUnread(n) {
  if (!D) return;
  D.unread = { ...(D.unread || {}), total: n };
  if (!n) D.unread.by_project = {};
  const b = document.getElementById("cpxBell");
  if (b) b.outerHTML = bellHtml(D);
  document.getElementById("cpxBell")?.addEventListener("click", () => openUpdates(setUnread), pageSignal() ? { signal: pageSignal() } : undefined);
  const nb = document.getElementById("cpxNews");
  if (nb) nb.outerHTML = newsHtml();
}

// 12/9 (owner): the website's Customer Login lands here. With no session, the
// customer types their email and gets a sign-in link (POST /request-link; the
// answer is the same whether or not the email is on file).
// From an iPhone home screen icon, the emailed link opens in Safari, which doesn't
// share its sign-in with the icon: paste the link here instead (12/29).
const pasteHtml = () => (fromIcon() ? `<form id="cpxPaste" novalidate><label for="cpxPasteIn">Have a sign-in link? Copy it and paste it here</label>
        <div class="cpx-si-row"><input id="cpxPasteIn" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Paste the link"><button type="submit">Sign in</button></div></form>` : "");
function wirePaste(el) {
  el.querySelector("#cpxPaste")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const inp = el.querySelector("#cpxPasteIn"), m = inp.value.match(/#\/client[^\s]*[?&]([ks]=[^&\s]+)/);
    if (!m) { inp.setAttribute("aria-invalid", "true"); inp.value = ""; inp.placeholder = "That isn't a sign-in link"; inp.focus(); return; }
    location.hash = `#/client?${m[1]}`;
  });
}
function signIn(note = "") {
  const r = root();
  r.innerHTML = frame(`<div class="card cpx-c cpx-msg cpx-signin">
      <h1>Your projects with OnPoint Installers</h1>
      <p>Sign in to see your projects: status and dates, invoices, documents and change orders.</p>
      ${note ? `<p class="cpx-si-note bad" role="alert">${esc(note)}</p>` : ""}
      <form id="cpxSi" novalidate>
        <label for="cpxSiEmail">Your email</label>
        <div class="cpx-si-row"><input id="cpxSiEmail" type="email" autocomplete="email" inputmode="email" required placeholder="you@company.com">
          <button type="submit">Email me a sign-in link</button></div>
      </form>
      ${pasteHtml()}
      <p class="cpx-si-help">Use the email OnPoint Installers has for you. Already have a link from us? Open it and you're in. Questions? Ask your project manager or email mason@onpointinstallers.com.</p>
    </div>`);
  const f = r.querySelector("#cpxSi"), inp = r.querySelector("#cpxSiEmail");
  inp.focus();
  wirePaste(r);
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = inp.value.trim();
    const btn = f.querySelector("button");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { inp.setAttribute("aria-invalid", "true"); inp.focus(); return; }
    btn.disabled = true; btn.textContent = "Sending…";
    try {
      const d = await capi("/request-link", { method: "POST", body: JSON.stringify({ email }) });
      const card = r.querySelector(".cpx-signin");
      card.innerHTML = d.emailed
        ? `<h1>Check your email</h1><p>If ${esc(email)} has access to the portal, a sign-in link is on its way. It works for one hour. Nothing there in a few minutes? Check your spam folder, or ask your project manager.</p><p class="cpx-si-help"><a href="#/client" id="cpxSiAgain">Use a different email</a></p>`
        : `<h1>Request sent</h1><p>Thanks. The OnPoint Installers office has your request and will send your sign-in link to ${esc(email)}. If you need it sooner, ask your project manager or email mason@onpointinstallers.com.</p><p class="cpx-si-help"><a href="#/client" id="cpxSiAgain">Use a different email</a></p>`;
      if (d.emailed) { card.insertAdjacentHTML("beforeend", pasteHtml()); wirePaste(card); }
      card.querySelector("#cpxSiAgain")?.addEventListener("click", (ev) => { ev.preventDefault(); signIn(); });
    } catch (err) {
      btn.disabled = false; btn.textContent = "Email me a sign-in link";
      signIn(err.message);
    }
  });
}

function message(title, text, tone2 = "") {
  root().innerHTML = frame(`<div class="card cpx-c cpx-msg ${tone2}"><h1>${esc(title)}</h1><p>${esc(text)}</p></div>`);
}

export async function clientPage() {
  const r = root();
  let hash = location.hash;

  // 12/7: a staff preview handed over by Customer Portal → View as customer
  // (#/client?preview=<session>): kept in this tab only, then dropped from the address bar.
  const pvTok = (hash.match(/[?&]preview=([^&]+)/) || [])[1];
  if (pvTok) {
    sessionStorage.setItem(PKEY, decodeURIComponent(pvTok));
    D = null;
    hash = hash.replace(/([?&])preview=[^&]*&?/, "$1").replace(/[?&]$/, "");
    history.replaceState(null, "", location.pathname + hash);
  }
  // A link token in the URL: trade it for a session, then drop it from the address bar.
  const k = (hash.match(/[?&]k=([^&]+)/) || [])[1];
  if (k) {
    if (!r.querySelector("#cpx")) r.innerHTML = frame(`<div class="cpx-loading">Opening your projects…</div>`);
    try {
      const s = await capi("/login", { method: "POST", body: JSON.stringify({ token: decodeURIComponent(k) }) });
      localStorage.setItem(KEY, s.session);
      sessionStorage.removeItem(PKEY);   // a real link always wins over a staff preview
      D = null;
    } catch (e) {
      signIn(e.message);
      return;
    }
    hash = hash.replace(/([?&])k=[^&]*&?/, "$1").replace(/[?&]$/, "");
    history.replaceState(null, "", location.pathname + hash);
  }
  // 12/9: a sign-in link from the email (or passed on by the office): #/client?s=<token>
  const sl = (hash.match(/[?&]s=([^&]+)/) || [])[1];
  if (sl) {
    if (!r.querySelector("#cpx")) r.innerHTML = frame(`<div class="cpx-loading">Signing you in…</div>`);
    hash = hash.replace(/([?&])s=[^&]*&?/, "$1").replace(/[?&]$/, "");
    history.replaceState(null, "", location.pathname + hash);
    try {
      const s2 = await capi("/login-link", { method: "POST", body: JSON.stringify({ token: decodeURIComponent(sl) }) });
      localStorage.setItem(KEY, s2.session);
      sessionStorage.removeItem(PKEY);
      D = null;
    } catch (e) {
      signIn(e.message);
      return;
    }
  }
  // #/client?p=<id>: the same as #/client/project/<id>
  const p = (hash.match(/[?&]p=([^&]+)/) || [])[1];
  if (p) {
    const ph = (hash.match(/[?&]photos=([a-z]+)/) || [])[1];
    hash = `#/client/project/${p}${ph ? `?photos=${ph}` : ""}`;
    history.replaceState(null, "", location.pathname + hash);
  }
  if (!ctoken()) {
    signIn();
    return;
  }

  const m = hash.match(/^#\/client\/project\/([^?]+)/);
  const id = m ? decodeURIComponent(m[1]) : null;
  const mode = id ? "project" : "dash";
  if (!D && !r.querySelector("#cpx")) r.innerHTML = frame(`<div class="cpx-loading">Loading your projects…</div>`);
  try {
    await load();
  } catch (e) {
    if (e.status === 401) {
      const wasPv = isPreview();
      clearSession(); D = null;
      if (wasPv) { message("The preview ended", "A preview lasts 2 hours and needs access to the Customer Portal page. Open it again from Customer Portal → View as customer."); return; }
      return clientPage();
    }
    message("Something went wrong", e.message, "bad");
    return;
  }
  if (location.hash !== hash && !location.hash.startsWith(hash)) return;   // the user moved on

  const flip = lastMode && lastMode !== mode;
  lastMode = mode;
  if (mode === "project") {
    swap(() => {
      r.innerHTML = frame(projectHtml(D, id), D);
      const signal = wireCommon(r);
      wireProject(D, id, hash, { signal, reload: () => load(true), setUnread });
      window.scrollTo({ top: 0 });
    }, flip);
    return;
  }
  swap(() => {
    r.innerHTML = frame(dashHtml(), D);
    wireCommon(r);
    wireDash();
    lazyImages(r);
    newMessages();
  }, flip);
  if (flip) window.scrollTo({ top: 0 });
}

let pageAc = null;
function wireCommon(r) {
  pageAc?.abort();
  pageAc = new AbortController();
  const sig = { signal: pageAc.signal };
  wirePreviewBar(r, sig);
  r.querySelector("#cpxBell")?.addEventListener("click", () => openUpdates(setUnread), sig);
  r.querySelector("#cpxOut")?.addEventListener("click", () => {
    clearSession(); D = null;
    history.replaceState(null, "", location.pathname + "#/client");
    clientPage();
  }, sig);
  wireTips(r, pageAc.signal);
  window.addEventListener("hashchange", () => { if (!location.hash.startsWith("#/client")) pageAc?.abort(); }, sig);
  return pageAc.signal;
}
const pageSignal = () => pageAc?.signal;

// ── dashboard ───────────────────────────────────────────────────────────────
const active = (p) => p.group !== "done";
const yearAgo = () => { const t = pd(D.today); return new Date(t.getFullYear(), t.getMonth() - 11, 1); };   // the chart's 12 months
const inv12 = () => D.invoices.filter((i) => pd(i.date) >= yearAgo());
const AGE = [["cur", "Not due yet", -1e9, 0, "var(--cpx-on)"], ["a1", "1–30 days", 1, 30, "#fbbf24"], ["a2", "31–60", 31, 60, "#f59e0b"],
  ["a3", "61–90", 61, 90, "#ea580c"], ["a4", "90+ days", 91, 1e9, "#e11d48"]];
const ageOf = (i) => AGE.find((b) => i.days_late >= b[2] && i.days_late <= b[3]) || AGE[0];

function projFilter(p) {
  if (st.kf === "active" && !active(p)) return false;
  if (st.kf === "invoiced" && !D.invoices.some((i) => i.project === p.id && pd(i.date) >= yearAgo())) return false;
  if (st.kf === "paid" && !(p.invoiced > 0 && p.open <= 0)) return false;
  if (st.kf === "open" && !(p.open > 0)) return false;
  if (st.grp !== "all" && p.group !== st.grp) return false;
  if (st.q && !p.name.toLowerCase().includes(st.q.toLowerCase())) return false;
  return true;
}

function dashHtml() {
  const first = (D.name || "").split(/\s+/)[0];
  const act = D.projects.filter(active);
  return `
    <div class="cpx-hello"><div><h1>${first ? `Welcome back, ${esc(first)}` : "Your projects"}</h1>
      <p>${esc(D.customer)} · ${plural(act.length, "active project")} with OnPoint Installers</p></div>
      <button type="button" class="pd-btn" id="cpxRefresh" title="Load the latest">Refresh</button></div>
    ${waitingHtml()}
    ${isPreview() ? "" : homeIconStrip()}
    <div id="cpxMsgs"></div>
    ${newsHtml()}
    <div class="cpx-kpis" id="cpxKpis">${kpis()}</div>
    <div class="cpx-r2">
      <section class="card cpx-c"><div class="cpx-hd"><h2>Timeline</h2><span class="cpx-sub">last month to 4 months ahead; the white line in a bar is how far along the work is</span>
        <span class="cpx-r cpx-leg">${ORDER.map((g) => `<span><i style="background:${G[g].c}"></i>${G[g].label}</span>`).join("")}</span></div>
        <div class="cpx-tlwrap" id="cpxTl">${timeline()}</div></section>
      <section class="card cpx-c cpx-actc"><div class="cpx-hd"><h2>Recent activity</h2></div><div class="cpx-act" id="cpxAct">${activity()}</div></section>
    </div>
    <div class="cpx-r3" id="cpxCharts">${charts()}</div>
    <section class="card cpx-c" id="cpxProjects">${projectsHtml()}</section>
    <section class="card cpx-c" id="cpxInvoices">${invoicesHtml()}</section>`;
}

function waitingHtml() {
  if (!D.waiting.length) return "";
  return `<div class="cpx-wait">${D.waiting.map((w) => `<a href="#/client/project/${encodeURIComponent(w.project)}?co=1" class="cpx-waitrow">
    <span class="ic">!</span><span class="t"><b>Waiting on you: ${esc(w.title)}</b><small>${esc(D.P[w.project]?.name || "")} · ${m0(w.amount)} · review and approve or decline</small></span><span class="go">Review ›</span></a>`).join("")}</div>`;
}

// 12/29: answers from OnPoint that haven't been read yet, one line per project
async function newMessages() {
  const box = document.getElementById("cpxMsgs");
  let m;
  try { m = await capi("/messages"); } catch (_) { return; }
  if (!box?.isConnected || !m.total) return;
  box.className = "cpx-wait";
  box.innerHTML = m.jobs.slice(0, 5).map((j) => `<a class="cpx-waitrow msg" href="#/client/project/${encodeURIComponent(j.id)}?msg=1"><span class="ic">${j.n}</span>
    <span class="t"><b>${j.n === 1 ? "New message" : `${j.n} new messages`} from OnPoint Installers</b><small>${esc(j.name)}</small></span><span class="go">Read ›</span></a>`).join("");
}

function newsHtml() {
  const n = D.unread?.total || 0;
  if (!n) return `<div id="cpxNews" hidden></div>`;
  return `<button type="button" class="cpx-news" id="cpxNews" data-news="1"><span class="ic">${n > 99 ? "99+" : n}</span>
    <span class="t"><b>${n === 1 ? "1 new update" : `${n} new updates`} on your projects</b><small>Issues, new dates, change orders, invoices and photos. Open to read them.</small></span><span class="go">See updates ›</span></button>`;
}

function kpis() {
  const P = D.projects, act = P.filter(active), sum = (a, f) => a.reduce((s, x) => s + (f(x) || 0), 0);
  const n = (g) => act.filter((p) => p.group === g).length;
  const cv = sum(act, (p) => p.contract), cb = sum(act, (p) => p.invoiced);
  const I = inv12(), iv = sum(I, (i) => i.amount), ip = sum(I, (i) => i.amount - i.balance);
  const open = D.invoices.filter((i) => i.balance > 0), ob = sum(open, (i) => i.balance);
  const late = open.filter((i) => i.status === "past_due"), lb = sum(late, (i) => i.balance);
  const T = [
    ["active", "Active projects", String(act.length), [n("onsite") && `${n("onsite")} on site`, n("soon") && `${n("soon")} starting soon`, n("sched") && `${n("sched")} scheduled`].filter(Boolean).join(" · ") || "none right now", "var(--cpx-on)"],
    ["active", "Contract value", m$(cv), `<span class="cpx-mb"><i style="width:${pct(cb, cv)}%"></i></span>${m$(cb)} billed · ${m$(Math.max(0, cv - cb))} still to bill`, "var(--cpx-brand)", "cv"],
    ["invoiced", "Invoiced", m$(iv), `${plural(I.length, "invoice")} in the last 12 months`, "var(--cpx-soon)"],
    ["paid", "Paid", m$(ip), `<span class="cpx-mb"><i style="width:${pct(ip, iv)}%;background:var(--cpx-on)"></i></span>${Math.round(pct(ip, iv))}% of what was invoiced in 12 months`, "var(--cpx-on)"],
    ["open", "Open balance", m$(ob), late.length ? `<b class="cpx-badt">${m$(lb)} past due</b> · ${plural(late.length, "invoice")}` : open.length ? `${plural(open.length, "open invoice")}, none past due` : "nothing owed. Thank you!", late.length ? "#e11d48" : "var(--cpx-sched)"],
  ];
  return T.map(([k, l, v, c, h, x]) => `<button type="button" class="card cpx-kpi" data-k="${k}"${x ? ` data-x="${x}"` : ""} style="--hue:${h}" aria-pressed="${st.kf === k && (x ? st.kx === x : !st.kx)}">
    <span class="k">${l}</span><span class="v${k === "open" && late.length ? " bad" : ""}">${v}</span><span class="c">${c}</span></button>`).join("");
}

function timeline() {
  const today = pd(D.today), t0 = new Date(+today - 30 * DAYMS), t1 = new Date(+today + 122 * DAYMS);
  const span = days(t0, t1), X = (d) => pct(days(t0, d), span);
  const J = D.projects.filter(projFilter).filter((p) => p.ranges.some((r) => pd(r.e) >= t0 && pd(r.s) <= t1));
  let ax = "", gl = "";
  for (let d = new Date(t0); d <= t1; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    if (d.getDay() === 1) { gl += `<i class="gl" style="left:${X(d)}%"></i>`; ax += `<span class="w" style="left:${X(d)}%">${d.getDate()}</span>`; }
    if (d.getDate() === 1) ax += `<span class="m" style="left:calc(${X(d)}% + 3px)">${MON[d.getMonth()]}${d.getMonth() === 0 ? " " + d.getFullYear() : ""}</span>`;
  }
  const tod = `<i class="cpx-today" style="left:${X(today)}%"></i>`;
  let h = `<div class="cpx-tl"><div class="cpx-tlh"><div class="cpx-tlh-l">Project</div><div class="ax">${ax}<i class="cpx-today" style="left:${X(today)}%;top:auto;height:8px"><span>Today</span></i></div></div>`;
  for (const g of ORDER) {
    const R = J.filter((p) => p.group === g).sort((a, b) => (a.start || "").localeCompare(b.start || ""));
    if (!R.length) continue;
    h += `<div class="cpx-tg" style="--hue:${G[g].c}"><div><i class="sw"></i>${G[g].label} <span class="n">${R.length}</span></div><div class="trk">${tod}</div></div>`;
    for (const p of R) {
      let lab = 0;
      const prog = p.wd_total ? pct(p.wd_done, p.wd_total) : 0;
      const bars = p.ranges.map((r) => {
        const a = pd(r.s), b = new Date(+pd(r.e) + DAYMS * (1 + (r.ov || 0)));
        if (b < t0 || a > t1) return "";
        const l = X(a < t0 ? t0 : a), w = Math.max(0.8, X(b > t1 ? t1 : b) - l);
        const tip = `${p.name}|${p.ranges.length > 1 && r.pk ? r.pk + ": " : ""}${fd(r.s)} – ${fd(new Date(+pd(r.e) + DAYMS * (r.ov || 0)))}|${p.status}${p.wd_total ? ` · ${p.wd_done} of ${p.wd_total} work days` : ""}|${Math.round(pct(p.invoiced, p.contract))}% billed`;
        return `<span class="bar${a < t0 ? " cl" : ""}${b > t1 ? " cr" : ""}" style="left:${l}%;width:${w}%;--hue:${G[g].c};--hue2:${G[g].c2}" data-tip="${esc(tip)}">${w > 12 && !lab++ ? esc(p.status) : ""}<span class="bf"><i style="width:${prog}%"></i></span></span>`;
      }).join("");
      h += `<div class="cpx-tr" tabindex="0" role="link" data-p="${esc(p.id)}"><div class="nm"><b title="${esc(p.name)}">${esc(p.name)}</b></div><div class="trk">${gl}${tod}${bars}</div></div>`;
    }
  }
  h += `</div>`;
  if (!J.length) h = `<div class="cpx-empty">No project dates in this window${st.kf || st.grp !== "all" || st.q ? " for this filter" : ""}.</div>`;
  const nd = D.projects.filter(projFilter).filter((p) => !p.ranges.length && active(p));
  if (nd.length) h += `<div class="cpx-nod"><span>Dates being set:</span>${nd.map((p) => `<button type="button" data-p="${esc(p.id)}">${esc(p.name)}</button>`).join("")}</div>`;
  return h;
}

function activity() {
  const A = D.activity.slice(0, 14);
  if (!A.length) return `<p class="cpx-sub">Nothing new in the last few months.</p>`;
  return A.map((a) => {
    const p = D.P[a.project], nm = p ? esc(p.name) : "";
    if (a.kind === "photos") {
      return `<a class="cpx-ai" href="#/client/project/${encodeURIComponent(a.project)}?photos=${a.set}"><span class="ic cpx-v">▣</span>
        <span class="t"><b>${plural(a.n, `${SETS[a.set].toLowerCase()} photo`)} added</b><small>${nm} · ${fd(a.date)}</small>
        ${a.thumbs.length ? `<span class="th">${a.thumbs.map((u) => `<img data-src="${esc(u)}" alt="" decoding="async">`).join("")}</span>` : ""}</span></a>`;
    }
    if (a.kind === "invoice") {
      return `<a class="cpx-ai" href="#/client/project/${encodeURIComponent(a.project)}?inv=1"><span class="ic cpx-info">$</span>
        <span class="t"><b>Invoice #${esc(a.doc || "")} · ${m0(a.amount)}</b><small>${nm} · ${fd(a.date)}</small></span></a>`;
    }
    const more = (a.projects || []).length > 1 ? ` · ${a.projects.length} projects` : ` · ${nm}`;
    return `<a class="cpx-ai" href="#/client/project/${encodeURIComponent(a.project)}?inv=1"><span class="ic cpx-good">✓</span>
      <span class="t"><b>Payment received · ${m0(a.amount)}</b><small>Invoice${a.docs.length > 1 ? "s" : ""} #${esc(a.docs.slice(0, 4).join(", #"))}${a.docs.length > 4 ? "…" : ""}${more} · ${fd(a.date)}</small></span></a>`;
  }).join("");
}

function charts() {
  const ms = D.months, mx = Math.max(1, ...ms.map((m) => Math.max(m.billed, m.paid)));
  const lab = (ym) => { const [y, m] = ym.split("-"); return MON[m - 1] + (m === "01" ? " " + y.slice(2) : ""); };
  const cur = D.today.slice(0, 7);
  let h = `<section class="card cpx-c"><div class="cpx-hd"><h2>Billed and paid, by month</h2><span class="cpx-r cpx-leg"><span><i style="background:var(--cpx-soon)"></i>Invoiced</span><span><i style="background:var(--cpx-on)"></i>Paid</span></span></div>
    <div class="cpx-cols">${ms.map((m) => `<div class="col" data-tip="${esc(`${lab(m.ym)}${m.ym === cur ? " (so far)" : ""}|Invoiced ${m0(m.billed)}|Paid ${m0(m.paid)}`)}"><i style="height:${pct(m.billed, mx)}%;background:var(--cpx-soon)"></i><i style="height:${pct(m.paid, mx)}%;background:var(--cpx-on)"></i></div>`).join("")}</div>
    <div class="cpx-xl">${ms.map((m) => `<span>${lab(m.ym)}</span>`).join("")}</div>
    <p class="cpx-sub cpx-mt">12 months: ${m$(ms.reduce((s, m) => s + m.billed, 0))} invoiced, ${m$(ms.reduce((s, m) => s + m.paid, 0))} paid.</p></section>`;

  const open = D.invoices.filter((i) => i.balance > 0);
  const ag = AGE.map((b) => { const I = open.filter((i) => ageOf(i) === b); return { b, n: I.length, v: I.reduce((s, i) => s + i.balance, 0) }; });
  const am = Math.max(1, ...ag.map((x) => x.v));
  h += `<section class="card cpx-c"><div class="cpx-hd"><h2>Open invoices by age</h2><span class="cpx-sub">days past the due date; click a column to list them</span></div>
    ${open.length ? `<div class="cpx-cols cpx-age">${ag.map((x) => `<button type="button" class="col${st.age === x.b[0] ? " sel" : ""}" data-age="${x.b[0]}" data-tip="${esc(`${x.b[1]}${x.b[0] === "cur" ? "" : " past due"}|${plural(x.n, "invoice")} · ${m0(x.v)}`)}" aria-label="${esc(`${x.b[1]}: ${m0(x.v)}`)}"><em>${x.v ? m$(x.v) : ""}</em><i style="height:${pct(x.v, am)}%;background:${x.b[4]}"></i></button>`).join("")}</div>
    <div class="cpx-xl">${AGE.map((b) => `<span>${b[1]}</span>`).join("")}</div>` : `<div class="cpx-allpaid"><b>All paid up</b><span>No open invoices. Thank you!</span></div>`}</section>`;

  const act = D.projects.filter((p) => active(p) && p.contract > 0).sort((a, b) => b.contract - a.contract).slice(0, 8);
  const cm = Math.max(1, ...act.map((p) => p.contract));
  h += `<section class="card cpx-c"><div class="cpx-hd"><h2>Billed so far, active projects</h2><span class="cpx-sub">click one to open it</span></div>
    ${act.length ? `<div class="cpx-hb">${act.map((p) => `<button type="button" data-p="${esc(p.id)}"><span class="nm" title="${esc(p.name)}">${esc(p.name)}</span>
      <span class="tk" style="width:${Math.max(6, pct(p.contract, cm))}%" data-tip="${esc(`${p.name}|Contract ${m0(p.contract)}|Paid ${m0(p.paid)} · Invoiced, not paid ${m0(p.open)}|Still to bill ${m0(Math.max(0, p.contract - p.invoiced))}`)}"><i style="width:${pct(p.paid, p.contract)}%;background:var(--cpx-on)"></i><i style="width:${pct(p.open, p.contract)}%;background:var(--cpx-soon)"></i></span>
      <span class="vv">${m$(p.contract)}</span></button>`).join("")}</div>
    <div class="cpx-leg cpx-mt"><span><i style="background:var(--cpx-on)"></i>Paid</span><span><i style="background:var(--cpx-soon)"></i>Invoiced, not yet paid</span><span><i style="background:#e2e8f0"></i>Still to bill</span></div>`
    : `<p class="cpx-sub">No active projects right now.</p>`}</section>`;
  return h;
}

function projectsHtml() {
  const L = D.projects.filter(projFilter);
  const counts = Object.fromEntries(ORDER.map((g) => [g, D.projects.filter((p) => p.group === g).length]));
  const fl = { active: "Active projects", invoiced: "Invoiced in the last 12 months", paid: "Paid in full", open: "With an open balance" }[st.kf];
  let h = `<div class="cpx-hd"><h2>Your projects</h2><span class="cpx-sub">${plural(L.length, "project")}${fl ? ` · ${fl}` : ""}</span>
      ${st.kf ? `<button type="button" class="cpx-fx" data-clear="1">${esc(fl)} ×</button>` : ""}
      <input type="search" class="input cpx-search cpx-r" id="cpxQ" placeholder="Search your projects" value="${esc(st.q)}" aria-label="Search your projects"></div>
    <div class="cpx-chips" role="group" aria-label="Show">${[["all", "All", D.projects.length], ...ORDER.map((g) => [g, G[g].label, counts[g]])].filter(([, , n], ix) => ix === 0 || n)
      .map(([k, l, n]) => `<button type="button" class="cpx-chip" data-g="${k}" aria-pressed="${st.grp === k}">${k !== "all" ? `<i style="background:${G[k].c}"></i>` : ""}${l} <small>${n}</small></button>`).join("")}</div>`;
  if (!L.length) return h + `<div class="cpx-empty">No projects match.</div>`;
  for (const g of ORDER) {
    let R = L.filter((p) => p.group === g);
    if (!R.length) continue;
    const total = R.length, cap = g === "done" && !st.showDone && st.grp !== "done" && !st.q ? 6 : 1e9;
    R = R.slice(0, cap);
    h += `<div class="cpx-gh" style="--hue:${G[g].c}"><i></i>${G[g].label} <span>${total}</span></div><div class="cpx-pgrid">${R.map(card).join("")}</div>`;
    if (total > R.length) h += `<button type="button" class="pd-btn cpx-more" data-more="done">Show all ${total} completed projects</button>`;
  }
  return h;
}

function card(p) {
  const prog = p.wd_total ? pct(p.wd_done, p.wd_total) : 0, bill = pct(p.invoiced, p.contract);
  const pm = p.pms[0];
  const nPh = Object.values(p.photos || {}).reduce((s, n) => s + n, 0), nNew = D.unread?.by_project?.[p.id] || 0;
  if (p.legacy) {   // 12/14: QuickBooks-era records: invoices and payments only
    return `<a class="cpx-pc cpx-pc-old" href="#/client/project/${encodeURIComponent(p.id)}" style="--hue:${G.done.c}">
      <span class="cv none"><span>QB</span></span>
      <span class="bd"><span class="top">${chip("Earlier work", "q")}${p.past_due > 0 ? chip("Past due", "bad") : ""}</span>
        <b class="nm">${esc(p.company ? `Billed to ${p.name}` : p.name)}</b>
        <span class="dt">${p.start ? esc(p.start.slice(0, 4) === (p.end || "").slice(0, 4) ? p.start.slice(0, 4) : `${p.start.slice(0, 4)} – ${(p.end || "").slice(0, 4)}`) : ""} · ${plural(p.n_invoices, "invoice")} in QuickBooks</span>
        <span class="ln"><span>Invoiced ${m$(p.invoiced)}</span><span class="${p.open > 0 ? (p.past_due > 0 ? "cpx-badt" : "b") : "cpx-goodt"}">${p.open > 0 ? `${m$(p.open)} open` : "Paid"}</span></span>
        <span class="cpx-pb"><i style="width:${pct(p.paid, p.invoiced)}%;background:var(--cpx-on)"></i></span></span></a>`;
  }
  return `<a class="cpx-pc" href="#/client/project/${encodeURIComponent(p.id)}" style="--hue:${G[p.group].c}">
    ${p.cover ? `<span class="cv"><img data-src="${esc(p.cover)}" alt="" decoding="async">${nPh ? `<span class="cpx-phn">${plural(nPh, "photo")}</span>` : ""}</span>` : `<span class="cv none"><span>${esc(ini(p.name.replace(/^\d+\s*-\s*/, "").replace(/[^A-Za-z\s]/g, " ").trim()))}</span>${nPh ? `<span class="cpx-phn">${plural(nPh, "photo")}</span>` : ""}</span>`}
    <span class="bd"><span class="top">${chip(p.status, tone(p))}${p.cos_waiting ? chip("Needs your approval", "warn") : ""}${p.past_due > 0 ? chip("Past due", "bad") : ""}${nNew ? chip(`${nNew} new`, "info") : ""}</span>
      <b class="nm">${esc(p.name)}</b>
      ${miniSteps(p)}
      <span class="dt">${esc(range(p.start, p.end))}${pm ? ` · PM ${esc(pm.name)}` : ""}</span>
      ${p.group !== "done" && p.wd_total ? `<span class="ln"><span>Work days</span><span>${p.wd_done} of ${p.wd_total}</span></span><span class="cpx-pb"><i style="width:${prog}%;background:${G[p.group].c}"></i></span>` : ""}
      <span class="ln"><span>Billed ${m$(p.invoiced)} of ${m$(p.contract)}</span><span class="${p.open > 0 ? (p.past_due > 0 ? "cpx-badt" : "b") : "cpx-goodt"}">${p.open > 0 ? `${m$(p.open)} open` : p.invoiced > 0 ? "Paid" : ""}</span></span>
      <span class="cpx-pb"><i style="width:${bill}%;background:var(--cpx-brand)"></i></span></span></a>`;
}

function invoicesHtml() {
  let I = D.invoices.slice();
  const tabs = [["open", "Open", I.filter((i) => i.balance > 0).length], ["past_due", "Past due", I.filter((i) => i.status === "past_due").length], ["paid", "Paid", I.filter((i) => i.status === "paid").length], ["all", "All", I.length]];
  if (st.inv === "open") I = I.filter((i) => i.balance > 0);
  else if (st.inv !== "all") I = I.filter((i) => i.status === st.inv);
  if (st.age) I = I.filter((i) => i.balance > 0 && ageOf(i)[0] === st.age);
  if (st.kf === "invoiced") I = I.filter((i) => pd(i.date) >= yearAgo());
  if (st.q) I = I.filter((i) => (D.P[i.project]?.name || "").toLowerCase().includes(st.q.toLowerCase()) || String(i.doc || "").includes(st.q));
  if (st.inv === "open" || st.inv === "past_due") I.sort((a, b) => (a.due || "").localeCompare(b.due || ""));
  const tot = I.reduce((s, i) => s + i.balance, 0), cap = st.invAll ? 1e9 : 20;
  const ageL = st.age ? AGE.find((b) => b[0] === st.age)[1] : null;
  return `<div class="cpx-hd"><h2>Invoices</h2><span class="cpx-sub">${plural(I.length, "invoice")}${tot > 0 ? ` · ${m0(tot)} open` : ""}</span>
      ${ageL ? `<button type="button" class="cpx-fx" data-age-clear="1">${esc(ageL)}${st.age === "cur" ? "" : " past due"} ×</button>` : ""}
      <div class="tabs cpx-r" role="tablist">${tabs.map(([k, l, n]) => `<button type="button" role="tab" class="tab" data-inv="${k}" aria-selected="${st.inv === k}">${l} <small>${n}</small></button>`).join("")}</div></div>
    ${I.length ? `<div class="cpx-it"><div class="cpx-ir hd"><span>Invoice</span><span>Project</span><span>Date</span><span>Due</span><span class="r">Amount</span><span class="r">Balance</span><span>Status</span></div>
      ${I.slice(0, cap).map((i) => `<a class="cpx-ir" href="#/client/project/${encodeURIComponent(i.project)}?inv=${encodeURIComponent(i.id)}">
        <span class="no">#${esc(i.doc || "")}</span><span class="pj" title="${esc(D.P[i.project]?.name || "")}">${esc(D.P[i.project]?.name || "")}</span>
        <span class="dt"><small>Dated </small>${fd(i.date)}${pd(i.date)?.getFullYear() !== pd(D.today).getFullYear() ? ", " + pd(i.date).getFullYear() : ""}</span>
        <span class="du"><small>Due </small>${i.due ? fdy(i.due) : "—"}</span>
        <span class="r am">${m0(i.amount)}</span><span class="r bl ${i.balance > 0 ? "b" : ""}">${i.balance > 0 ? m0(i.balance) : "—"}</span>
        <span class="cpx-sc">${invChip(i)}${i.paid_on ? `<small>${fd(i.paid_on)}</small>` : ""}</span></a>`).join("")}</div>
      ${I.length > cap ? `<button type="button" class="pd-btn cpx-more" data-inv-all="1">Show all ${I.length}</button>` : ""}`
    : `<div class="cpx-empty">${st.inv === "open" || st.inv === "past_due" ? "No open invoices. You're all paid up." : "No invoices here."}</div>`}`;
}

function refresh(parts = ["k", "tl", "c", "p", "i"]) {
  const set = (id, h) => { const e = document.getElementById(id); if (e) e.innerHTML = h; };
  if (parts.includes("k")) set("cpxKpis", kpis());
  if (parts.includes("tl")) set("cpxTl", timeline());
  if (parts.includes("c")) set("cpxCharts", charts());
  if (parts.includes("p")) {
    const q = document.getElementById("cpxQ"), focused = document.activeElement === q, pos = q?.selectionStart;
    set("cpxProjects", projectsHtml());
    if (focused) { const n = document.getElementById("cpxQ"); n.focus(); try { n.setSelectionRange(pos, pos); } catch (_) { /* search inputs */ } wireSearch(); } else wireSearch();
  }
  if (parts.includes("i")) set("cpxInvoices", invoicesHtml());
  const c = document.getElementById("cpx");
  if (c) lazyImages(c);
}

function wireSearch() {
  let qt;
  document.getElementById("cpxQ")?.addEventListener("input", (e) => { clearTimeout(qt); qt = setTimeout(() => { st.q = e.target.value.trim(); refresh(["tl", "p", "i"]); }, 180); }, { signal: pageSignal() });
}

function wireDash() {
  const r = document.getElementById("cpx"), sig = { signal: pageSignal() };
  wireSearch();
  r.addEventListener("click", (e) => {
    const t = e.target.closest("[data-p],[data-k],[data-g],[data-inv],[data-age],[data-age-clear],[data-more],[data-inv-all],[data-clear],[data-news]");
    if (!t || !r.contains(t)) return;
    const d = t.dataset;
    if (d.news) { openUpdates(setUnread); return; }
    if (d.p) { location.hash = `#/client/project/${encodeURIComponent(d.p)}`; return; }
    if (d.k) {
      const same = st.kf === d.k && (st.kx || null) === (d.x || null);
      st.kf = same ? null : d.k; st.kx = same ? null : d.x || null;
      if (st.kf === "open") { st.inv = "open"; }
      if (st.kf === "paid") { st.inv = "paid"; }
      if (st.kf === "invoiced") { st.inv = "all"; }
      swap(() => refresh());
      if (st.kf) document.getElementById(st.kf === "open" || st.kf === "invoiced" ? "cpxInvoices" : "cpxProjects")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (d.clear) { st.kf = null; st.kx = null; refresh(); return; }
    if (d.g) { st.grp = d.g; refresh(["tl", "p"]); return; }
    if (d.inv) { st.inv = d.inv; st.invAll = false; refresh(["i"]); return; }
    if (d.ageClear) { st.age = null; refresh(["c", "i"]); return; }
    if (d.age) {
      st.age = st.age === d.age ? null : d.age; st.inv = "open"; st.invAll = false; refresh(["c", "i"]);
      if (st.age) document.getElementById("cpxInvoices")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (d.more) { st.showDone = true; refresh(["p"]); return; }
    if (d.invAll) { st.invAll = true; refresh(["i"]); }
  }, sig);
  r.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.classList.contains("cpx-tr")) location.hash = `#/client/project/${encodeURIComponent(e.target.dataset.p)}`;
  }, sig);
  document.getElementById("cpxRefresh")?.addEventListener("click", async (e) => {
    e.target.disabled = true;
    try { await load(true); swap(() => { document.querySelector("#cpx .cpx-main").innerHTML = dashHtml(); wireSearch(); lazyImages(document.getElementById("cpx")); }); }
    catch (err) { alert(err.message); }
    finally { const b = document.getElementById("cpxRefresh"); if (b) b.disabled = false; }
  }, sig);
}
