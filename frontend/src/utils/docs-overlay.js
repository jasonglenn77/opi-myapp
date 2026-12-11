// A job's Documents folders in a right-side panel over the current page (12/9):
// the same folders view as the Projects Dashboard's Documents tab (browse, open a
// file in the viewer, drop files on a folder to upload). Used by Project Setup and
// Project Closeout, so neither sends people to the All Projects workspace.
import { escapeHtml as esc } from "./html.js";
import "./project-drawer.js";          // the right-side panel styles (.pd-backdrop, .pd-panel, …)
import { mountPmDocuments } from "../pages/pm.js";

export function openDocsOverlay(entityId, name, { onClose } = {}) {
  const wrap = document.createElement("div");
  wrap.className = "pd-backdrop";
  wrap.innerHTML = `<div class="pd-panel" role="dialog" aria-modal="true" aria-label="Documents" style="width:min(980px,96vw)">
      <div class="pd-head"><div class="pd-title"><div class="pd-name">${esc(name || "Project")}</div><div class="pd-sub">Documents: the job's folders. Open a file to view it, or drop files on a folder to upload.</div></div>
        <button type="button" class="pd-x" data-x aria-label="Close">×</button></div>
      <div class="pd-body"><section class="card" data-docs></section></div></div>`;
  document.body.appendChild(wrap);
  const close = () => { wrap.remove(); document.removeEventListener("keydown", onKey); onClose?.(); };
  const onKey = (e) => { if (e.key === "Escape" && !document.querySelector(".dv-backdrop")) close(); };
  document.addEventListener("keydown", onKey);
  wrap.addEventListener("click", (e) => { if (e.target === wrap || e.target.closest("[data-x]")) close(); });
  wrap.querySelector("[data-x]").focus();
  mountPmDocuments(wrap.querySelector("[data-docs]"), entityId);
  return close;
}
