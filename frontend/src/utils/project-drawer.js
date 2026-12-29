// The right-side panel's styles (.pd-backdrop, .pd-panel, .pd-head, .pd-btn ...),
// used by utils/setup-overlay.js, utils/docs-overlay.js and Closeout. The Billing &
// Schedule drawer itself went with the Running Jobs page (12/29): Project Setup's
// overlay (utils/setup-overlay.js) is where a job's schedules are edited.
const CSS = `
.pd-backdrop{position:fixed;inset:0;z-index:60;background:rgba(15,23,33,.35);display:flex;justify-content:flex-end}
.pd-panel{background:#f4f6f8;width:min(1180px,96vw);height:100%;display:flex;flex-direction:column;box-shadow:-12px 0 32px rgba(0,0,0,.28)}
.pd-head{display:flex;align-items:center;gap:10px;padding:10px 16px;background:#fff;border-bottom:1px solid #e5e8ec;flex-wrap:wrap}
.pd-title{flex:1;min-width:180px}
.pd-name{font-size:15px;font-weight:800;color:#1c2430}
.pd-sub{font-size:11.5px;color:#6b7684;margin-top:1px}
.pd-sub b{color:#0f766e}
.pd-btn{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:#1f3a5f;background:#fff;border:1px solid #d5dbe2;border-radius:8px;padding:5px 10px;cursor:pointer;text-decoration:none}
.pd-btn:hover{background:#eef2f6}
.pd-x{font-size:22px;line-height:1;color:#6b7684;background:none;border:0;cursor:pointer;padding:2px 8px;border-radius:6px}
.pd-x:hover{background:#eef2f6;color:#1c2430}
.pd-btn:focus-visible,.pd-x:focus-visible{outline:2px solid #2563eb;outline-offset:2px}
.pd-body{flex:1;min-height:0;overflow:auto;padding:14px 16px 40px}
@media (max-width:640px){.pd-panel{width:100vw}.pd-body{padding:10px 8px 40px}}
`;
(function inject() {
  if (document.getElementById("pd-css")) return;
  const s = document.createElement("style");
  s.id = "pd-css";
  s.textContent = CSS;
  document.head.appendChild(s);
})();
