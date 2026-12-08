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
  if (animate && document.startViewTransition && !reduced()) document.startViewTransition(fn); else fn();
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
