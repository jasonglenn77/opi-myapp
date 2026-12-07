// 12/6 (owner): per file, does the customer portal show it? The rule lives in
// backend/app/custportal/sharing.py; the office flips it per file here.
import { api } from "../api.js";
import { escapeHtml } from "./html.js";

export function shareChip(f) {
  const c = f && f.customer;
  if (!c) return "";
  const label = c.locked ? "Internal only" : c.shown ? "Customer sees it" : "Not shared";
  return `<button type="button" class="doc-share${c.shown ? " on" : ""}${c.locked ? " locked" : ""}" data-share="${f.id}"
    ${c.locked ? "disabled" : ""} title="${escapeHtml(c.why || "")}${c.locked ? "" : ". Click to change"}" aria-pressed="${c.shown}">${label}</button>`;
}

// Flip the file's share and redraw the chip. Returns true when it handled the click.
export async function handleShareClick(e, findFile) {
  const b = e.target.closest("[data-share]");
  if (!b || b.disabled) return false;
  const f = findFile(b.dataset.share);
  if (!f || !f.customer) return true;
  b.disabled = true;
  try {
    const r = await api(`/documents/file/${b.dataset.share}/share`, { method: "PATCH", body: JSON.stringify({ share: !f.customer.shown }) });
    f.customer = r.customer;
    b.outerHTML = shareChip(f);
  } catch (err) {
    b.disabled = false;
    alert(`Couldn't change it: ${err?.message || err}`);
  }
  return true;
}
