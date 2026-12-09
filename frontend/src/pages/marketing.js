// Marketing (#/marketing), 2026-12-09: OPI staff send photos, videos, ideas and
// website requests for marketing material and the website. Plans such as the
// 2027 social schedule live here too. Backend: app/marketing.
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";

const KINDS = { media: "Photos & videos", idea: "Idea", website: "Website request", social_plan: "Social schedule" };
const KIND_TONE = { media: "#0b5d4b", idea: "#7a4b00", website: "#1d4ed8", social_plan: "#6d28d9" };
const STATUS = { new: "New", in_progress: "In progress", used: "Used", not_used: "Not used" };
const USE_FOR = { website: "Website", social: "Social", both: "Website + social", unsure: "Not sure" };
const FILTERS = [["all", "All"], ["media", "Photos & videos"], ["idea", "Ideas"], ["website", "Website requests"], ["social_plan", "Social schedule"]];

let filter = "all";

const when = (s) => {
  if (!s) return "";
  const d = new Date(String(s).replace(" ", "T"));
  return isNaN(d) ? s : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
};
const size = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round((b || 0) / 1024)) + " KB");
const icon = (ct) => ((ct || "").startsWith("image/") ? "🖼" : (ct || "").startsWith("video/") ? "🎬" : "📄");

function formHtml() {
  return `
  <div class="mk-card">
    <div class="mk-h">Send something to marketing</div>
    <p class="mk-sub">Job photos and videos, a post idea, or a change you'd like on the website. Add files, a link, or both.</p>
    <form id="mkForm" class="mk-form">
      <label>What is it?
        <select name="kind">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select>
      </label>
      <label>For
        <select name="use_for"><option value="">—</option>${Object.entries(USE_FOR).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select>
      </label>
      <label class="mk-wide">Title<input name="title" required maxlength="200" placeholder="e.g. 6025 Maersk racking finished, drone video"></label>
      <label class="mk-wide">Details<textarea name="details" rows="3" placeholder="What it shows, who's in it, any customer approvals or captions you'd like"></textarea></label>
      <label>Job (optional)<input name="job_ref" maxlength="120" placeholder="Project # or name"></label>
      <label>Link (optional)<input name="link_url" maxlength="500" placeholder="Google Drive, Dropbox, YouTube…"></label>
      <div class="mk-wide mk-drop" id="mkDrop">
        <input type="file" id="mkFiles" multiple hidden>
        <span>Drag photos, videos or files here, or <a href="#" id="mkPick">choose files</a></span>
        <div id="mkChosen" class="mk-chosen"></div>
      </div>
      <div class="mk-wide mk-actions"><span id="mkMsg" class="mk-msg"></span><button type="submit" class="mk-btn">Send to marketing</button></div>
    </form>
  </div>`;
}

function itemHtml(i) {
  const files = (i.files || []).map((f) =>
    `<a href="#" class="mk-file" data-doc="${f.id}">${icon(f.content_type)} ${esc(f.original_filename)} <small>${size(f.size_bytes)}</small></a>`).join("");
  return `
  <div class="mk-item">
    <div class="mk-row">
      <span class="mk-kind" style="color:${KIND_TONE[i.kind] || "#334155"};border-color:${KIND_TONE[i.kind] || "#cbd5e1"}">${KINDS[i.kind] || esc(i.kind)}</span>
      ${i.use_for ? `<span class="mk-tag">${USE_FOR[i.use_for] || esc(i.use_for)}</span>` : ""}
      ${i.job_ref ? `<span class="mk-tag">Job ${esc(i.job_ref)}</span>` : ""}
      <select class="mk-status" data-id="${i.id}">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === i.status ? "selected" : ""}>${v}</option>`).join("")}</select>
    </div>
    <div class="mk-title">${esc(i.title)}</div>
    ${i.details ? `<div class="mk-details">${esc(i.details)}</div>` : ""}
    ${i.link_url ? `<div><a class="mk-link" href="${esc(i.link_url)}" target="_blank" rel="noopener">${esc(i.link_url)}</a></div>` : ""}
    ${files ? `<div class="mk-files">${files}</div>` : ""}
    <div class="mk-meta">Sent by ${esc(i.submitted_by_name || i.submitted_email || "—")} · ${when(i.created_at)}</div>
  </div>`;
}

const STYLE = `<style>
.mk-wrap{display:grid;grid-template-columns:minmax(300px,420px) 1fr;gap:16px;align-items:start}
@media (max-width:900px){.mk-wrap{grid-template-columns:1fr}}
.mk-card,.mk-item{background:#fff;border-radius:14px;padding:16px;color:#0f172a;box-shadow:0 1px 2px rgba(0,0,0,.06)}
.mk-h{font-weight:700;font-size:16px}.mk-sub{color:#475569;font-size:13px;margin:4px 0 12px}
.mk-form{display:grid;grid-template-columns:1fr 1fr;gap:10px}.mk-form label{display:flex;flex-direction:column;font-size:12px;font-weight:600;color:#334155;gap:4px}
.mk-form input,.mk-form select,.mk-form textarea{border:1px solid #cbd5e1;border-radius:8px;padding:7px 9px;font-size:14px;font-weight:400;color:#0f172a;background:#fff}
.mk-wide{grid-column:1/-1}.mk-drop{border:2px dashed #cbd5e1;border-radius:10px;padding:14px;text-align:center;font-size:13px;color:#475569}
.mk-drop.over{border-color:#0b5d4b;background:#f0fdf8}.mk-drop a{color:#0b5d4b;font-weight:600}
.mk-chosen{margin-top:6px;font-size:12px;color:#0f172a;text-align:left}
.mk-actions{display:flex;justify-content:flex-end;align-items:center;gap:10px}.mk-msg{font-size:13px;color:#475569}
.mk-btn{background:#0b5d4b;color:#fff;border-radius:9px;padding:8px 14px;font-weight:600;font-size:14px}.mk-btn:disabled{opacity:.6}
.mk-list{display:flex;flex-direction:column;gap:10px}
.mk-filters{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}
.mk-f{border:1px solid rgba(255,255,255,.25);color:#e2e8f0;border-radius:999px;padding:4px 12px;font-size:13px}
.mk-f.on{background:#fff;color:#0f172a;border-color:#fff}
.mk-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.mk-kind{border:1px solid;border-radius:999px;padding:1px 9px;font-size:12px;font-weight:600}
.mk-tag{background:#f1f5f9;border-radius:999px;padding:1px 9px;font-size:12px;color:#334155}
.mk-status{margin-left:auto;border:1px solid #cbd5e1;border-radius:8px;padding:3px 6px;font-size:12px}
.mk-title{font-weight:700;margin-top:8px}.mk-details{white-space:pre-wrap;color:#334155;font-size:14px;margin-top:4px}
.mk-link{color:#1d4ed8;font-size:13px;word-break:break-all}
.mk-files{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.mk-file{border:1px solid #e2e8f0;border-radius:8px;padding:4px 8px;font-size:13px;color:#0f172a}.mk-file small{color:#64748b}
.mk-meta{color:#64748b;font-size:12px;margin-top:8px}
.mk-empty{color:#cbd5e1;padding:20px;text-align:center}
</style>`;

export async function marketingPage(routeFn) {
  setShell({
    title: "Marketing",
    subtitle: "Send photos, videos, ideas and website requests. Marketing builds posts, the website and other material from them.",
    bodyHtml: `${STYLE}<div class="mk-wrap"><div>${formHtml()}</div><div>
      <div class="mk-filters" id="mkFilters">${FILTERS.map(([k, v]) => `<button class="mk-f ${k === filter ? "on" : ""}" data-f="${k}">${v}</button>`).join("")}</div>
      <div class="mk-list" id="mkList"><div class="mk-empty">Loading…</div></div></div></div>`,
    routeFn,
  });

  let items = [];
  let chosen = [];
  const listEl = document.getElementById("mkList");
  const render = () => {
    const rows = items.filter((i) => filter === "all" || i.kind === filter);
    listEl.innerHTML = rows.length ? rows.map(itemHtml).join("") : `<div class="mk-empty">Nothing here yet.</div>`;
  };
  const load = async () => {
    try { items = (await api("/api/marketing")).items || []; render(); }
    catch (e) { listEl.innerHTML = `<div class="mk-empty">Couldn't load: ${esc(e.message)}</div>`; }
  };

  document.getElementById("mkFilters").addEventListener("click", (e) => {
    const b = e.target.closest("[data-f]"); if (!b) return;
    filter = b.dataset.f;
    document.querySelectorAll(".mk-f").forEach((x) => x.classList.toggle("on", x.dataset.f === filter));
    render();
  });

  listEl.addEventListener("change", async (e) => {
    const s = e.target.closest(".mk-status"); if (!s) return;
    try { await api(`/api/marketing/${s.dataset.id}`, { method: "PATCH", body: JSON.stringify({ status: s.value }) });
      const it = items.find((x) => String(x.id) === s.dataset.id); if (it) it.status = s.value; }
    catch (err) { alert("Couldn't save: " + err.message); }
  });
  listEl.addEventListener("click", async (e) => {
    const a = e.target.closest(".mk-file"); if (!a) return;
    e.preventDefault();
    const w = window.open("", "_blank");
    try { const r = await api(`/api/marketing/file/${a.dataset.doc}`); if (w) w.location = r.url; else location.href = r.url; }
    catch (err) { if (w) w.close(); alert("Couldn't open the file: " + err.message); }
  });

  const drop = document.getElementById("mkDrop");
  const input = document.getElementById("mkFiles");
  const showChosen = () => {
    document.getElementById("mkChosen").innerHTML = chosen.map((f) => `${icon(f.type)} ${esc(f.name)} <small>${size(f.size)}</small>`).join("<br>");
  };
  document.getElementById("mkPick").addEventListener("click", (e) => { e.preventDefault(); input.click(); });
  input.addEventListener("change", () => { chosen = chosen.concat([...input.files]); input.value = ""; showChosen(); });
  ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => { chosen = chosen.concat([...(e.dataTransfer?.files || [])]); showChosen(); });

  const form = document.getElementById("mkForm");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = form.querySelector("button[type=submit]");
    const msg = document.getElementById("mkMsg");
    const data = Object.fromEntries(new FormData(form).entries());
    btn.disabled = true; msg.textContent = "Sending…";
    try {
      const r = await api("/api/marketing", { method: "POST", body: JSON.stringify(data) });
      for (let n = 0; n < chosen.length; n++) {
        msg.textContent = `Uploading ${n + 1} of ${chosen.length}…`;
        const fd = new FormData(); fd.append("file", chosen[n]);
        await api(`/api/marketing/${r.id}/files`, { method: "POST", body: fd });
      }
      form.reset(); chosen = []; showChosen();
      msg.textContent = "Sent. Thank you!";
      await load();
    } catch (err) { msg.textContent = "Couldn't send: " + err.message; }
    finally { btn.disabled = false; }
  });

  await load();
}
