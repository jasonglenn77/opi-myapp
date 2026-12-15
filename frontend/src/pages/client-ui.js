// Customer portal helpers shared by the dashboard (client.js) and the project
// page (client-project.js): the customer-session API call, formatting, status
// colours, tooltips and the photo lightbox. CSS: the `.cpx` block in styles.css.
import { escapeHtml as esc } from "../utils/html.js";

export { esc };
export const KEY = "opi_client_session";
export const DAY = 864e5;
export const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// 12/7: a staff preview (Customer Portal → View as customer) lives in this tab only
// (sessionStorage), so it never replaces a real customer session in the browser.
export const PKEY = "opi_client_preview";
export const ctoken = () => sessionStorage.getItem(PKEY) || localStorage.getItem(KEY);
export const isPreview = () => !!sessionStorage.getItem(PKEY);
export function clearSession() {
  if (isPreview()) sessionStorage.removeItem(PKEY);
  else localStorage.removeItem(KEY);
}

// 12/14 View as customer: the banner's customer switcher calls the staff endpoints
// with the staff sign-in of this browser (never the customer session). No staff
// sign-in here (e.g. the link was opened elsewhere) = no switcher, just Exit.
export const staffToken = () => localStorage.getItem("token") || sessionStorage.getItem("token");
export async function sapi(path, opts = {}) {
  const t = staffToken();
  if (!t) { const e = new Error("Sign in to the OPI app to switch customers."); e.status = 401; throw e; }
  const res = await fetch(`/api/customer-portal${path}`, { ...opts, headers: { "Content-Type": "application/json", Authorization: `Bearer ${t}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(body.detail || "Something went wrong"); e.status = res.status; throw e; }
  return body;
}
// body: {customer_qbo_id} or {access_id}. Keeps the new preview session in this tab only.
export async function startPreview(body) {
  const r = await sapi("/preview", { method: "POST", body: JSON.stringify(body) });
  sessionStorage.setItem(PKEY, r.session);
  return r;
}

export async function capi(path, opts = {}) {
  const t = ctoken();
  const res = await fetch(`/api/customer-portal${path}`, { ...opts, headers: { "Content-Type": "application/json", ...(t ? { Authorization: `Bearer ${t}` } : {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(body.detail || "Something went wrong"); e.status = res.status; throw e; }
  return body;
}

export const pd = (s) => { if (!s) return null; const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
export const days = (a, b) => Math.round((b - a) / DAY);
export const fd = (s) => { const d = typeof s === "string" ? pd(s) : s; return d ? `${MON[d.getMonth()]} ${d.getDate()}` : "—"; };
export const fdy = (s) => { const d = typeof s === "string" ? pd(s) : s; return d ? `${MON[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}` : "—"; };
export const range = (s, e) => {
  if (!s) return "Dates being set";
  const a = pd(s), b = pd(e || s);
  if (+a === +b) return fdy(a);
  return a.getFullYear() === b.getFullYear() ? `${fd(a)} – ${fdy(b)}` : `${fdy(a)} – ${fdy(b)}`;
};
export const m$ = (v) => { v = Math.round(v || 0); const a = Math.abs(v), s = v < 0 ? "-$" : "$"; return a >= 1e6 ? s + (a / 1e6).toFixed(a >= 1e7 ? 1 : 2) + "M" : a >= 1e4 ? s + Math.round(a / 1e3) + "K" : s + a.toLocaleString("en-US"); };
export const m0 = (n) => `${n < 0 ? "-" : ""}$${Math.round(Math.abs(n || 0)).toLocaleString("en-US")}`;
export const m2 = (n) => `${n < 0 ? "-" : ""}$${Math.abs(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const pct = (a, b) => (b ? Math.max(0, Math.min(100, (a / b) * 100)) : 0);
export const plural = (n, w, ws = w + "s") => `${n} ${n === 1 ? w : ws}`;
export const ini = (n) => (n ? n.split(/\s+/).map((x) => x[0]).join("").slice(0, 2).toUpperCase() : "?");
export const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// The four groups a project can be in, with their colours (the Projects dashboard's palette).
export const G = {
  onsite: { label: "On site now", c: "var(--cpx-on)", c2: "var(--cpx-on2)" },
  soon: { label: "Starting soon", c: "var(--cpx-soon)", c2: "var(--cpx-soon2)" },
  sched: { label: "Scheduled", c: "var(--cpx-sched)", c2: "var(--cpx-sched2)" },
  done: { label: "Completed", c: "var(--cpx-done)", c2: "var(--cpx-done2)" },
};
export const ORDER = ["onsite", "soon", "sched", "done"];
export const tone = (p) => (p.group === "onsite" ? "good" : p.group === "soon" ? "info" : p.group === "done" ? "q" : p.status === "On hold" ? "warn" : "v");
export const chip = (t, k) => `<span class="cpx-st cpx-${k}">${esc(t)}</span>`;
export const INV = { paid: ["Paid", "good"], open: ["Open", "info"], past_due: ["Past due", "bad"] };
export const invChip = (i) => chip(i.status === "past_due" ? `Past due ${i.days_late} d` : INV[i.status][0], INV[i.status][1]);
export const SETS = { before: "Before", progress: "Progress", completion: "Completion" };

// Tooltips: any [data-tip="Title|line|line"] inside root.
export function wireTips(root, signal) {
  let tip = document.getElementById("cpxTip");
  if (!tip) { tip = document.createElement("div"); tip.id = "cpxTip"; tip.className = "cpx-tip"; tip.setAttribute("role", "tooltip"); document.body.appendChild(tip); }
  tip.style.display = "none";
  signal.addEventListener("abort", () => { tip.style.display = "none"; });
  root.addEventListener("mousemove", (e) => {
    const t = e.target.closest("[data-tip]");
    if (!t) { tip.style.display = "none"; return; }
    const p = t.dataset.tip.split("|");
    tip.innerHTML = `<b>${esc(p[0])}</b>` + p.slice(1).map((x) => "<br>" + esc(x)).join("");
    tip.style.display = "block";
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.max(8, Math.min(innerWidth - w - 8, e.clientX + 14)) + "px";
    tip.style.top = (e.clientY + h + 20 > innerHeight ? e.clientY - h - 10 : e.clientY + 14) + "px";
  }, { signal });
  root.addEventListener("mouseleave", () => { tip.style.display = "none"; }, { signal });
}

// Swap the page's content, with a view transition when the browser has one.
export function swap(fn, animate = true) {
  if (animate && document.startViewTransition && !reduced()) {
    const t = document.startViewTransition(fn);
    t.ready?.catch(() => {});        // 12/14: a newer page swap skipped this one (quick switching): not an error
    t.finished?.catch(() => {});
  } else fn();
}

// ── lightbox ────────────────────────────────────────────────────────────────
// items: [{id, kind: image|video, full, date, set}], opens at index i.
export function openLightbox(items, i = 0, title = "") {
  if (!items.length) return;
  document.getElementById("cpxLb")?.remove();
  const lb = document.createElement("div");
  lb.id = "cpxLb";
  lb.className = "cpx-lb";
  lb.setAttribute("role", "dialog");
  lb.setAttribute("aria-modal", "true");
  lb.setAttribute("aria-label", "Photo viewer");
  lb.innerHTML = `
    <div class="cpx-lb-top"><div class="cpx-lb-cap" id="cpxLbCap"></div>
      <a class="cpx-lb-btn" id="cpxLbOpen" target="_blank" rel="noopener" title="Open full size">Full size</a>
      <button type="button" class="cpx-lb-btn" id="cpxLbX" aria-label="Close">✕</button></div>
    <div class="cpx-lb-stage" id="cpxLbStage"></div>
    <button type="button" class="cpx-lb-nav prev" id="cpxLbPrev" aria-label="Previous photo">‹</button>
    <button type="button" class="cpx-lb-nav next" id="cpxLbNext" aria-label="Next photo">›</button>`;
  document.body.appendChild(lb);
  const prevFocus = document.activeElement;
  const ac = new AbortController(), sig = { signal: ac.signal };
  const stage = lb.querySelector("#cpxLbStage"), cap = lb.querySelector("#cpxLbCap"), open = lb.querySelector("#cpxLbOpen");
  document.documentElement.classList.add("cpx-noscroll");
  const close = () => { ac.abort(); lb.remove(); document.documentElement.classList.remove("cpx-noscroll"); prevFocus?.focus?.(); };
  let n = 0;
  const show = async (k) => {
    i = (k + items.length) % items.length;
    const it = items[i], my = ++n;
    const sub = [SETS[it.set] ? `${SETS[it.set]} ${it.kind === "video" ? "video" : "photo"}` : "", it.date ? fdy(it.date) : "", items.length > 1 ? `${i + 1} of ${items.length}` : ""].filter(Boolean).join(" · ");
    cap.innerHTML = `<b>${esc(title || "Photo")}</b><span>${esc(sub)}</span>`;
    lb.querySelector("#cpxLbPrev").hidden = lb.querySelector("#cpxLbNext").hidden = items.length < 2;
    if (it.kind === "video") {
      stage.innerHTML = `<div class="cpx-lb-wait">Loading the video…</div>`;
      open.removeAttribute("href");
      try {
        const r = await capi(`/file/${it.id}/view`);
        if (my !== n) return;
        stage.innerHTML = `<video controls playsinline preload="metadata" src="${esc(r.url)}"></video>`;
        open.href = r.url;
      } catch (e) { if (my === n) stage.innerHTML = `<div class="cpx-lb-wait">${esc(e.message)}</div>`; }
      return;
    }
    stage.innerHTML = `<div class="cpx-lb-wait">Loading the photo…</div>`;
    const im = new Image();
    im.alt = `${SETS[it.set] || "Project"} photo${it.date ? " from " + fdy(it.date) : ""}`;
    im.onload = () => { if (my === n) stage.replaceChildren(im); };
    im.onerror = () => { if (my === n) stage.innerHTML = `<div class="cpx-lb-wait">This photo can't be shown. Try “Full size”.</div>`; };
    im.src = it.full;
    open.href = it.full;
    const nx = items[(i + 1) % items.length];   // warm the next one
    if (nx && nx.kind === "image") { const im = new Image(); im.src = nx.full; }
  };
  lb.querySelector("#cpxLbX").addEventListener("click", close, sig);
  lb.querySelector("#cpxLbPrev").addEventListener("click", () => show(i - 1), sig);
  lb.querySelector("#cpxLbNext").addEventListener("click", () => show(i + 1), sig);
  lb.addEventListener("click", (e) => { if (e.target === lb || e.target === stage) close(); }, sig);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
    else if (e.key === "ArrowLeft") show(i - 1);
    else if (e.key === "ArrowRight") show(i + 1);
  }, sig);
  let x0 = null, y0 = null;
  stage.addEventListener("touchstart", (e) => { if (e.touches.length === 1) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; } }, { ...sig, passive: true });
  stage.addEventListener("touchend", (e) => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) show(i + (dx < 0 ? 1 : -1));
    else if (dy > 90 && Math.abs(dy) > Math.abs(dx) * 1.5) close();
  }, sig);
  window.addEventListener("hashchange", close, sig);
  show(i);
  lb.querySelector("#cpxLbX").focus();
}

// ── photos load fast (12/14) ────────────────────────────────────────────────
// Grid photos are <img data-src>: the src is set only when the tile is near the
// screen (IntersectionObserver, 600px ahead), so a project with hundreds of photos
// asks the server for the ones the customer can see. A photo that can't be shown
// (e.g. an odd format) gets a plain tile instead of a broken image.
let lazyIO = null;
export function lazyImages(root) {
  const imgs = root.querySelectorAll("img[data-src]");
  if (!imgs.length) return;
  const load = (im) => {
    if (!im.dataset.src) return;
    im.addEventListener("load", () => im.closest(".cpx-gi, .cv")?.classList.add("ok"), { once: true });
    im.addEventListener("error", () => { const t = im.closest(".cpx-gi"); if (t) { t.classList.add("bad"); im.remove(); } }, { once: true });
    im.src = im.dataset.src;
    im.removeAttribute("data-src");
  };
  if (!("IntersectionObserver" in window)) { imgs.forEach(load); return; }
  lazyIO ||= new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) { lazyIO.unobserve(e.target); load(e.target); }
  }, { rootMargin: "600px 400px" });
  imgs.forEach((im) => lazyIO.observe(im));
}

// ── where the project is (12/14) ────────────────────────────────────────────
// Scheduled → On site → Finishing → Complete; `stages` from the project detail, or
// worked out from the card's status on the dashboard.
const STEP_OF = { "Dates being set": 0, Scheduled: 0, "Starting soon": 0, "On hold": 0, "On site now": 1, "In progress": 1, "Finishing up": 2, Complete: 3 };
export const stepOf = (p) => STEP_OF[p.status] ?? 0;
export function miniSteps(p) {
  const c = stepOf(p), L = ["Scheduled", "On site", "Finishing", "Complete"];
  return `<span class="cpx-ms" aria-label="${esc(`Stage: ${L[c]}`)}" title="${esc(L.map((l, i) => (i === c ? `[${l}]` : l)).join(" → "))}">${L.map((l, i) => `<i class="${i < c || c === 3 ? "d" : i === c ? "n" : ""}"></i>`).join("")}<em>${esc(L[c])}</em></span>`;
}

// ── updates (12/14): what OnPoint told the customer + automatic ones ─────────
export const UPD = {
  issue: ["!", "warn", "Issue"], issue_resolved: ["✓", "good", "Resolved"], schedule: ["◷", "info", "Dates"], message: ["✉", "info", "Note"],
  change_order: ["!", "warn", "Change order"], invoice_due: ["$", "info", "Invoice due"], invoice_overdue: ["$", "bad", "Past due"], photos: ["▣", "v", "Photos"],
};
export function fwhen(iso) {
  if (!iso) return "";
  const d = new Date(iso.length > 10 ? iso + "Z" : iso + "T12:00:00");
  return isNaN(d) ? "" : `${MON[d.getMonth()]} ${d.getDate()}${d.getFullYear() !== new Date().getFullYear() ? ", " + d.getFullYear() : ""}`;
}
export function updateRow(x, { showProject = true } = {}) {
  const [ic, k] = UPD[x.kind] || ["•", "q"];
  const st = x.status === "open" ? chip("Open", "warn") : x.status === "resolved" ? chip(`Resolved${x.resolved_at ? " " + fwhen(x.resolved_at) : ""}`, "good") : "";
  return `<a class="cpx-up${x.unread ? " new" : ""}" href="${esc(x.link || "#/client")}" data-nid="${x.id}">
    <span class="ic cpx-${k}">${ic}</span>
    <span class="t"><b>${esc(x.title)}${x.unread ? ` <span class="cpx-newdot">New</span>` : ""}</b>${x.body ? `<span class="bd">${esc(x.body)}</span>` : ""}
      <small>${showProject && x.project_name ? `${esc(x.project_name)} · ` : ""}${fwhen(x.at)}</small>${st ? `<span class="st">${st}</span>` : ""}</span></a>`;
}

// The Updates panel (from the header bell). onChange(unreadTotal) after anything is read.
export async function openUpdates(onChange) {
  document.getElementById("cpxUp")?.remove();
  const box = document.createElement("div");
  box.id = "cpxUp";
  box.className = "cpx-upd";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.setAttribute("aria-label", "Updates");
  box.innerHTML = `<div class="cpx-upd-p"><div class="cpx-upd-h"><b>Updates</b><button type="button" class="pd-btn" id="cpxUpAll" hidden>Mark all as read</button>
      <button type="button" class="cpx-upd-x" id="cpxUpX" aria-label="Close">✕</button></div>
    <div class="cpx-upd-l" id="cpxUpL"><div class="cpx-loading sm">Loading…</div></div>
    <div class="cpx-upd-f" id="cpxUpF"></div></div>`;
  document.body.appendChild(box);
  const prev = document.activeElement;
  const ac = new AbortController(), sig = { signal: ac.signal };
  const close = () => { ac.abort(); box.remove(); prev?.focus?.(); };
  box.querySelector("#cpxUpX").addEventListener("click", close, sig);
  box.addEventListener("click", (e) => { if (e.target === box) close(); }, sig);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); }, sig);
  window.addEventListener("hashchange", close, sig);
  box.querySelector("#cpxUpX").focus();
  let d;
  const draw = () => {
    const L = box.querySelector("#cpxUpL");
    L.innerHTML = d.items.length ? d.items.map((x) => updateRow(x)).join("") : `<div class="cpx-empty">No updates yet. When there's news about your projects (an issue, new dates, a change order or invoice, new photos) it shows here.</div>`;
    box.querySelector("#cpxUpAll").hidden = !d.unread;
    const f = box.querySelector("#cpxUpF");
    f.innerHTML = d.preview ? `<span class="cpx-sub">${d.login
      ? "Staff preview of this login: its read marks show as they are. Marking updates read and the email switch are off."
      : "Staff preview: read marks and the email switch belong to each customer login, so they aren't shown here."}</span>`
      : d.email ? `<label class="cpx-sw"><input type="checkbox" id="cpxUpEm"${d.email_alerts ? " checked" : ""}> <span>Email me updates at <b>${esc(d.email)}</b></span></label>`
        : `<span class="cpx-sub">Want updates by email? Ask your project manager to add your email to your portal access.</span>`;
    f.querySelector("#cpxUpEm")?.addEventListener("change", async (e) => {
      const on = e.target.checked;
      e.target.disabled = true;
      try { await capi("/settings", { method: "POST", body: JSON.stringify({ email_alerts: on }) }); d.email_alerts = on; }
      catch (err) { e.target.checked = !on; alert(err.message); }
      finally { e.target.disabled = false; }
    }, sig);
  };
  const read = async (body) => {
    if (d.preview) return;
    try { await capi("/notices/read", { method: "POST", body: JSON.stringify(body) }); } catch (_) { return; }
    for (const x of d.items) if (body.all || (body.ids || []).includes(x.id)) x.unread = false;
    d.unread = d.items.filter((x) => x.unread).length;
    onChange?.(d.unread);
  };
  box.querySelector("#cpxUpAll").addEventListener("click", async () => { await read({ all: true }); draw(); }, sig);
  box.querySelector("#cpxUpL").addEventListener("click", (e) => {
    const a = e.target.closest("[data-nid]");
    if (!a) return;
    const id = Number(a.dataset.nid), x = d.items.find((y) => y.id === id);
    if (x?.unread) read({ ids: [id] });
  }, sig);
  try { d = await capi("/notices"); draw(); }
  catch (e) { box.querySelector("#cpxUpL").innerHTML = `<div class="cpx-empty cpx-badt">${esc(e.message)}</div>`; }
}
