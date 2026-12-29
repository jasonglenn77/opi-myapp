// Home screen icon (12/29, owner): put the app on a phone's home screen like an app.
//
//   manifest      three small files, one per front door, so the icon opens the right place:
//                 /manifest.json (staff), manifest-crew.json (#/field), manifest-customer.json
//                 (#/client). index.html picks one before the page loads; setManifest() keeps
//                 it right as the route changes.
//   help          Android shows its own install box when we ask; iPhone has no such box, so
//                 the steps are shown instead. Staff: account menu. Crews and customers: one
//                 line on their dashboard, on phones only, gone for good once used or closed;
//                 a link stays in the footer.
//
// There is deliberately no service worker: nothing is stored on the phone, so the icon
// always opens the current version (installing doesn't need one).
const KINDS = {
  staff: { file: "/manifest.json", title: "OPI", icon: "OPI", what: "the app" },
  crew: { file: "/manifest-crew.json", title: "OPI Crew", icon: "OPI Crew", what: "your jobs" },
  customer: { file: "/manifest-customer.json", title: "OnPoint", icon: "OnPoint", what: "your projects" },
};
const SEEN = "opi_home_icon_seen";
let ask = null;          // Android's install prompt, held until someone asks for it

const kindOf = (hash = location.hash) => (hash.startsWith("#/field") ? "crew" : hash.startsWith("#/client") ? "customer" : "staff");
const isIos = () => /iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
export const isPhone = () => isIos() || /Android/i.test(navigator.userAgent);
export const fromIcon = () => navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
const offer = () => isPhone() && !fromIcon();
const seen = () => { try { return !!localStorage.getItem(SEEN); } catch (_) { return true; } };
const markSeen = () => { try { localStorage.setItem(SEEN, "1"); } catch (_) { /* private window */ } };

export function setManifest() {
  const k = KINDS[kindOf()], l = document.querySelector('link[rel="manifest"]');
  if (l && l.getAttribute("href") !== k.file) { l.setAttribute("href", k.file); ask = null; }
  document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute("content", k.title);
}

export function initHomeIcon() {
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); ask = e; });   // no pop-up of its own accord
  window.addEventListener("appinstalled", () => { ask = null; markSeen(); drop(); });
  document.addEventListener("click", (e) => {
    const t = e.target.closest?.("[data-homeicon]");
    if (!t) return;
    e.preventDefault();
    if (t.dataset.homeicon === "close") { markSeen(); drop(); } else openHelp();
  });
  setManifest();
}
const drop = () => document.querySelectorAll(".hic-strip").forEach((x) => x.remove());

/** One dismissible line for a dashboard; "" on computers, from the icon, or once seen. */
export function homeIconStrip() {
  if (!offer() || seen()) return "";
  css();
  return `<div class="hic-strip"><img src="/assets/icons/icon-192.png" alt="" width="32" height="32">
    <span>Put ${KINDS[kindOf()].what} on your home screen.</span>
    <button type="button" data-homeicon="open">Show me</button>
    <button type="button" class="hic-x" data-homeicon="close" aria-label="Don't show this again">×</button></div>`;
}
/** Footer link that stays after the line is gone. */
export function homeIconLink() {
  if (!offer()) return "";
  css();
  return `<br><button type="button" class="hic-link" data-homeicon="open">Add to home screen</button>`;
}

async function openHelp() {
  markSeen(); drop();
  if (ask) {              // Android: the phone's own box does the rest
    const e = ask; ask = null;
    try { e.prompt(); await e.userChoice; return; } catch (_) { /* show the steps */ }
  }
  css();
  const k = KINDS[kindOf()], ios = isIos();
  const share = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M6 11H5v10h14V11h-1"/></svg>`;
  const steps = ios
    ? [`Tap Share ${share} in Safari's toolbar. If you don't see it, tap the ••• button first.`, "Scroll down and tap <b>Add to Home Screen</b>.", "Tap <b>Add</b>."]
    : ["Tap the menu <b>⋮</b> at the top right of Chrome.", "Tap <b>Add to Home screen</b>, then <b>Install</b> if it asks.", "Tap <b>Add</b>."];
  const d = document.createElement("dialog");
  d.className = "hic-dlg";
  d.setAttribute("aria-labelledby", "hicT");
  d.innerHTML = `<div class="hic-h"><img src="/assets/icons/icon-192.png" alt="" width="52" height="52"><div><h2 id="hicT">Add to home screen</h2><p>An “${k.icon}” icon that opens ${k.what} full screen.</p></div></div>
    <ol>${steps.map((s) => `<li>${s}</li>`).join("")}</ol>
    ${ios ? `<p class="hic-n">${kindOf() === "customer" ? "The first time you open it from the icon, you'll be asked to sign in once more. Ask for a sign-in link there and paste it in." : "The first time you open it from the icon, you'll sign in once more."}</p>` : ""}
    <button type="button" class="hic-ok">Got it</button>`;
  document.body.appendChild(d);
  d.addEventListener("close", () => d.remove());
  d.addEventListener("click", (e) => { if (e.target === d || e.target.closest(".hic-ok")) d.close(); });
  d.showModal();
}

function css() {
  if (document.getElementById("hicCss")) return;
  const s = document.createElement("style");
  s.id = "hicCss";
  s.textContent = `
.hic-strip{display:flex;align-items:center;gap:10px;background:#fff;color:#111827;border:1px solid rgba(0,0,0,.1);border-radius:14px;padding:8px 6px 8px 10px;margin:0;font-size:14px;line-height:1.3}
.hic-strip img{border-radius:8px;flex:none}.hic-strip span{flex:1;min-width:0}
.hic-strip button{font-weight:700;color:#325241;min-height:44px;padding:0 10px;white-space:nowrap}
.hic-strip .hic-x{color:#6b7280;font-size:20px;min-width:44px;padding:0}
.hic-link{text-decoration:underline;color:inherit;min-height:44px;padding:0 12px}
.hic-dlg{margin:auto;border:0;border-radius:18px;padding:20px;width:min(400px,calc(100vw - 32px));background:#fff;color:#111827}
.hic-dlg::backdrop{background:rgba(0,0,0,.55)}
.hic-h{display:flex;gap:14px;align-items:center}.hic-h img{border-radius:12px;flex:none}
.hic-h h2{font-size:18px;font-weight:800;margin:0}.hic-h p{font-size:14px;color:#4b5563;margin:2px 0 0}
.hic-dlg ol{list-style:decimal;margin:16px 0 0;padding-left:22px;font-size:15px;line-height:1.45}.hic-dlg li+li{margin-top:10px}
.hic-dlg li svg{display:inline;vertical-align:-3px}
.hic-n{font-size:13px;color:#4b5563;margin:14px 0 0}
.hic-ok{display:block;width:100%;margin-top:18px;min-height:46px;border-radius:12px;background:#325241;color:#fff;font-weight:700}`;
  document.head.appendChild(s);
}
