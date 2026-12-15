// Staff page for the customer portal (#/customer-portal).
//   Give access     (12/14) every customer company with active or recent projects, the
//                   emails we have for its people, and who already has a login. Create a
//                   login per row or for many at once. No email is sent: the customer signs
//                   in with their email on the website's "Customer login" (#/client).
//   Tell customers  (12/14) what the customer sees in the portal's Updates: open PM flags
//                   and date changes to pass on in plain words, a note to any project, and
//                   what was told lately (can be taken back).
//   Logins          give one person a private link, see who has one and when they last
//                   used it, revoke links. "View as customer" opens the portal as that
//                   customer sees it, in a new tab, read-only (12/7).
//   View as customer (12/14) the box above the tabs: any customer (login or not, QuickBooks
//                   history only too), one login, or a project (opens on that project).
//                   Also on every customer row, login and project here.
import { api } from "../api.js";
import { setShell } from "../shell.js";
import { escapeHtml as esc } from "../utils/html.js";
import { chip, C, day } from "../utils/ui.js";
import { toast } from "../utils/help.js";

const mdy = (s) => {
  if (!s) return "—";
  if (String(s).length > 10) {        // a UTC timestamp: show the local date
    const t = new Date(String(s).replace(" ", "T") + "Z");
    if (!isNaN(t)) return `${String(t.getMonth() + 1).padStart(2, "0")}/${String(t.getDate()).padStart(2, "0")}/${String(t.getFullYear()).slice(2)}`;
  }
  const [y, m, d] = String(s).slice(0, 10).split("-");
  return `${m}/${d}/${y.slice(2)}`;
};
const TAB_KEY = "opi_cpa_tab";
const KIND = { message: "Note", schedule: "Dates", issue: "Issue", issue_resolved: "Resolved" };

export async function customerPortalAdminPage(routeFn) {
  setShell({
    title: "Customer Portal",
    subtitle: "Give customers access to their projects (status and dates, photos, invoices, documents, change orders) and tell them about issues and date changes. View as customer shows you exactly what they see.",
    bodyHtml: `<div id="cpaView" class="mb-3"></div><div id="cpaTabs" class="mb-3"></div><div id="cpaRoot"><div class="card p-6 text-sm text-black/45">Loading…</div></div>`, routeFn,
  });
  const root = document.getElementById("cpaRoot"), tabsEl = document.getElementById("cpaTabs");
  viewBox(document.getElementById("cpaView"));
  let tab = localStorage.getItem(TAB_KEY) || "give";
  const T = [["give", "Give access"], ["tell", "Tell customers"], ["links", "Logins"]];
  const drawTabs = () => {
    tabsEl.innerHTML = `<div class="tabs" role="tablist">${T.map(([k, l]) => `<button type="button" role="tab" class="tab" data-t="${k}" aria-selected="${tab === k}">${l}</button>`).join("")}</div>`;
    tabsEl.querySelectorAll("[data-t]").forEach((b) => b.addEventListener("click", () => { tab = b.dataset.t; localStorage.setItem(TAB_KEY, tab); go(); }));
  };
  const go = () => {
    drawTabs();
    root.innerHTML = `<div class="card p-6 text-sm text-black/45">Loading…</div>`;
    (tab === "give" ? giveAccess : tab === "tell" ? tellCustomers : links)(root).catch((e) => {
      root.innerHTML = `<div class="card p-6 text-sm text-rose-700">${esc(e?.message || e)}</div>`;
    });
  };
  go();
}

// Open the tab first (in the click) so the browser doesn't block it, then point it
// at the portal with the preview session (kept in that tab only).
// cq: a QuickBooks customer id, or {access_id} for one login; project: open on that project.
async function viewAs(cq, project = null) {
  const w = window.open("", "_blank");
  try {
    const body = cq && typeof cq === "object" ? cq : { customer_qbo_id: cq };
    const r = await api("/customer-portal/preview", { method: "POST", body: JSON.stringify(body) });
    const url = `${location.origin}${location.pathname}#/client${project ? `/project/${encodeURIComponent(project)}` : ""}?preview=${encodeURIComponent(r.session)}`;
    if (w) w.location.href = url; else location.href = url;
  } catch (e) {
    if (w) w.close();
    toast(`Couldn't open the preview: ${e?.message || e}`);
  }
}

// ── View as customer (12/14) ────────────────────────────────────────────────
// One box for every way in: a customer company (with or without a login, or only
// QuickBooks history), one person's login, or a project.
function viewBox(el) {
  el.innerHTML = `<section class="card p-4"><div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <div class="font-extrabold text-ink-900">View as customer</div>
      <div class="text-xs text-black/50 flex-1 min-w-[220px]">Open the portal exactly as a customer sees it, in a new tab, to check it or to help them find their way. Read-only: nothing you do there changes their portal.</div></div>
    <div class="relative mt-2"><input id="cpvQ" class="input" placeholder="Customer, person's email or project #" autocomplete="off" aria-label="Find a customer, login or project to view as">
      <div id="cpvHits" class="grid gap-1 mt-1"></div></div></section>`;
  const q = el.querySelector("#cpvQ"), hits = el.querySelector("#cpvHits");
  let t, seq = 0;
  const row = (k, i, title, sub, tag) => `<button type="button" class="text-left text-sm px-2 py-1.5 rounded-lg hover:bg-slate-100 flex flex-wrap items-center gap-x-2" data-k="${k}" data-i="${i}">
      <b class="text-ink-900">${esc(title)}</b><span class="text-black/50">${esc(sub)}</span>${tag || ""}<span class="ml-auto text-xs font-bold text-sky-700">View as customer ›</span></button>`;
  const head = (l) => `<div class="text-[11px] font-bold uppercase tracking-wide text-black/45 px-2 pt-1">${l}</div>`;
  q.addEventListener("input", () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      const v = q.value.trim(), my = ++seq;
      if (v.length < 2) { hits.innerHTML = ""; return; }
      let r;
      try { r = await api(`/customer-portal/preview/options?q=${encodeURIComponent(v)}`); } catch (e) { hits.innerHTML = `<div class="text-xs text-rose-700 px-2">${esc(e.message)}</div>`; return; }
      if (my !== seq) return;
      const CU = r.customers, L = r.logins, P = r.projects;
      hits.innerHTML = (CU.length ? head("Customers") + CU.map((c, i) => row("c", i, c.name, [plural(c.projects, "project"), c.invoices ? plural(c.invoices, "QuickBooks invoice") : ""].filter(Boolean).join(" · "),
          c.logins ? chip(plural(c.logins, "login"), C.good) : c.projects ? chip("No login yet", C.warn) : chip("QuickBooks history only", C.quiet))).join("") : "")
        + (L.length ? head("Logins") + L.map((a, i) => row("l", i, a.name || a.email || "Login", [a.name && a.email ? a.email : "", a.customer].filter(Boolean).join(" · "), a.active ? "" : chip("Ended", C.quiet))).join("") : "")
        + (P.length ? head("Projects") + P.map((p, i) => row("p", i, p.name, p.customer || "")).join("") : "")
        || `<div class="text-xs text-black/45 px-2">Nothing matches. Customers show here when they have projects or QuickBooks invoices.</div>`;
      hits.querySelectorAll("[data-k]").forEach((b) => b.addEventListener("click", () => {
        const i = +b.dataset.i;
        if (b.dataset.k === "c") viewAs(CU[i].qbo_id);
        else if (b.dataset.k === "l") viewAs({ access_id: L[i].id });
        else viewAs(P[i].customer_qbo_id, P[i].qbo_id);
      }));
    }, 250);
  });
}
const plural = (n, w) => `${n} ${n === 1 ? w : w + "s"}`;

function copy(text, done = "Copied.") {
  navigator.clipboard.writeText(text).then(() => toast(done), () => toast("Couldn't copy. Select the text and copy it."));
}

// ── Give access (12/14) ─────────────────────────────────────────────────────
async function giveAccess(root) {
  const st = { q: "", showHave: false, days: 365, sel: new Set(), made: null };
  let d = await api(`/customer-portal/candidates?recent_days=${st.days}`);
  const pick = {};          // qbo_id -> {email, name, contact_id}
  const firstPick = (c) => {
    const e = c.emails.find((x) => !x.has_login && x.source !== "QuickBooks billing email") || c.emails.find((x) => !x.has_login);
    return e ? { email: e.email, name: e.name || "", contact_id: e.contact_id } : { email: "", name: "", contact_id: null };
  };
  const rowsOf = () => d.items.filter((c) => (st.showHave || !c.logins.length) && (!st.q || (c.name || "").toLowerCase().includes(st.q.toLowerCase())));
  const draw = () => {
    const s = d.summary, R = rowsOf();
    for (const c of d.items) pick[c.qbo_id] ||= firstPick(c);
    const nSel = [...st.sel].filter((q) => pick[q]?.email).length;
    root.innerHTML = `
      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 mb-3">
        ${[["Customers with active or recent work", s.customers, `projects underway or finished in the last ${st.days >= 700 ? "2 years" : "12 months"}`],
          ["Have a login", s.with_login, "can sign in today"],
          ["Need a login", s.without_login, "no portal access yet"],
          ["No email on file", s.no_email, s.only_billing_email ? `${s.only_billing_email} more have only a QuickBooks billing email` : "add a contact with an email first"]]
          .map(([l, v, c], i) => `<div class="card px-4 py-3"><div class="text-[11px] font-bold uppercase tracking-wide text-black/55">${l}</div>
            <div class="text-2xl font-extrabold tabular-nums ${i === 3 && v ? "text-rose-600" : "text-ink-900"}">${v}</div><div class="text-xs text-black/50">${esc(c)}</div></div>`).join("")}
      </div>
      ${st.made ? madeHtml(st.made) : ""}
      <section class="card overflow-hidden">
        <div class="px-4 py-3 flex flex-wrap items-center gap-2 border-b border-black/5">
          <div class="font-extrabold text-ink-900 mr-auto">Customers <span class="text-black/45 font-semibold">${R.length}</span></div>
          <input id="cpgQ" class="input !w-56" placeholder="Search customers" value="${esc(st.q)}">
          <select id="cpgDays" class="input !w-auto"><option value="365"${st.days === 365 ? " selected" : ""}>Work in the last 12 months</option><option value="730"${st.days === 730 ? " selected" : ""}>Last 2 years</option></select>
          <label class="text-sm text-black/60 flex items-center gap-1.5"><input type="checkbox" id="cpgHave"${st.showHave ? " checked" : ""}> Show ones with a login</label>
          <button type="button" class="btn-primary disabled:opacity-50" id="cpgBulk"${nSel ? "" : " disabled"}>Create ${nSel || ""} login${nSel === 1 ? "" : "s"}</button>
        </div>
        <div class="px-4 py-2 text-xs text-black/50 border-b border-black/5">No email is sent. Each person signs in on the website's <b>Customer login</b> by typing the email you pick here${d.email_configured ? "; the app emails them a sign-in link" : "; until the app can send email, the office gets a bell with their sign-in link to pass on"}. Pick the email of the person who follows the projects (a main contact on a job is best; a QuickBooks billing email usually goes to accounts payable).</div>
        ${R.length ? `<div class="divide-y divide-black/[0.05]">${R.map(rowHtml).join("")}</div>` : `<div class="p-6 text-sm text-black/50">${st.showHave ? "No customers match." : "Every customer with recent work has a login. Tick “Show ones with a login” to see them."}</div>`}
      </section>`;
    wire();
  };
  const rowHtml = (c) => {
    const p = pick[c.qbo_id], other = p.email && !c.emails.some((e) => e.email === p.email);
    return `<div class="px-4 py-3 grid gap-2 lg:grid-cols-[24px_minmax(0,1.2fr)_minmax(0,1.6fr)_auto] items-start" data-c="${esc(c.qbo_id)}">
      <input type="checkbox" class="mt-1" data-sel${st.sel.has(c.qbo_id) ? " checked" : ""} aria-label="Select ${esc(c.name)}">
      <div class="min-w-0"><div class="font-semibold text-ink-900">${esc(c.name)}</div>
        <div class="text-xs text-black/55">${c.active ? `${c.active} active` : ""}${c.active && c.recent ? " · " : ""}${c.recent ? `${c.recent} finished recently` : ""} · ${c.last && c.last > new Date().toISOString().slice(0, 10) ? "work planned through" : "last activity"} ${mdy(c.last)}</div>
        ${c.logins.length ? `<div class="mt-1 flex flex-wrap gap-1">${c.logins.map((l) => chip(`${l.email || l.name || "Link"}${l.last_used ? ` · opened ${mdy(l.last_used)}` : " · not opened yet"}`, C.good)).join("")}</div>` : ""}</div>
      <div class="grid gap-1.5 sm:grid-cols-2">
        <select class="input text-sm" data-em aria-label="Email for ${esc(c.name)}">
          ${c.emails.map((e) => `<option value="${esc(e.email)}"${p.email === e.email ? " selected" : ""}${e.has_login ? " disabled" : ""}>${esc(e.email)}${e.name ? ` (${esc(e.name)})` : ""} · ${esc(e.has_login ? "has a login" : e.source)}</option>`).join("")}
          <option value=""${!c.emails.length && !other ? " selected" : ""}>${c.emails.length ? "Another email…" : "No email on file: type one…"}</option>
          ${other ? `<option value="${esc(p.email)}" selected>${esc(p.email)}</option>` : ""}</select>
        <input class="input text-sm" data-nm placeholder="Their name" value="${esc(p.name || "")}" aria-label="Name">
        <input class="input text-sm sm:col-span-2" data-other placeholder="name@company.com" value="${other ? esc(p.email) : ""}"${!p.email || other ? "" : " hidden"} aria-label="Type an email">
      </div>
      <div class="flex gap-2 flex-wrap"><button type="button" class="pd-btn" data-one>Create login</button><button type="button" class="pd-btn" data-view title="See the portal exactly as this customer does, in a new tab (read-only)">View as customer</button></div>
    </div>`;
  };
  const madeHtml = (m) => `<section class="card p-4 mb-3">
      <div class="flex items-center gap-2 mb-2"><div class="font-extrabold text-ink-900 mr-auto">${m.made.length} login${m.made.length === 1 ? "" : "s"} created${m.skipped.length ? `, ${m.skipped.length} skipped` : ""}</div>
        ${m.made.length ? `<button type="button" class="pd-btn" id="cpgCopy">Copy the private links</button>` : ""}<button type="button" class="pd-btn" id="cpgHide">Close</button></div>
      <div class="text-xs text-black/50 mb-2">They sign in with their email on the website's Customer login. The private links are shown only now; you don't need to send them.</div>
      ${m.made.map((x) => `<div class="text-sm py-1 border-t border-black/[0.05]">${chip("Created", C.good)} <b>${esc(x.customer)}</b> · ${esc(x.email)}${x.name ? ` (${esc(x.name)})` : ""}</div>`).join("")}
      ${m.skipped.map((x) => `<div class="text-sm py-1 border-t border-black/[0.05]">${chip("Skipped", C.quiet)} ${esc(x.customer || x.customer_qbo_id)} · ${esc(x.email || "")}: ${esc(x.why)}</div>`).join("")}
    </section>`;
  const create = async (items) => {
    const r = await api("/customer-portal/access/bulk", { method: "POST", body: JSON.stringify({ items }) });
    st.made = r; st.sel.clear();
    d = await api(`/customer-portal/candidates?recent_days=${st.days}`);
    for (const it of items) delete pick[it.customer_qbo_id];
    draw();
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const itemOf = (q) => ({ customer_qbo_id: q, email: pick[q].email, name: pick[q].name || null, contact_id: pick[q].contact_id || null });
  function wire() {
    let t;
    root.querySelector("#cpgQ").addEventListener("input", (e) => { clearTimeout(t); t = setTimeout(() => { st.q = e.target.value.trim(); draw(); const q = root.querySelector("#cpgQ"); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }, 250); });
    root.querySelector("#cpgHave").addEventListener("change", (e) => { st.showHave = e.target.checked; draw(); });
    root.querySelector("#cpgDays").addEventListener("change", async (e) => { st.days = +e.target.value; d = await api(`/customer-portal/candidates?recent_days=${st.days}`); draw(); });
    root.querySelector("#cpgHide")?.addEventListener("click", () => { st.made = null; draw(); });
    root.querySelector("#cpgCopy")?.addEventListener("click", () => copy(st.made.made.map((x) => `${x.customer}\t${x.email}\t${x.link}`).join("\n"), "Links copied."));
    root.querySelector("#cpgBulk").addEventListener("click", async (e) => {
      const L = [...st.sel].filter((q) => pick[q]?.email);
      if (!L.length) return;
      if (!confirm(`Create ${L.length} login${L.length === 1 ? "" : "s"}? No email is sent; each person signs in with their email on the website's Customer login.`)) return;
      e.target.disabled = true;
      try { await create(L.map(itemOf)); } catch (err) { toast(err.message); e.target.disabled = false; }
    });
    root.querySelectorAll("[data-c]").forEach((row) => {
      const q = row.dataset.c, p = pick[q];
      const em = row.querySelector("[data-em]"), other = row.querySelector("[data-other]");
      em.addEventListener("change", () => {
        const c = d.items.find((x) => x.qbo_id === q), e = c.emails.find((x) => x.email === em.value);
        p.email = em.value; p.contact_id = e?.contact_id || null;
        if (e?.name) { p.name = e.name; row.querySelector("[data-nm]").value = e.name; }
        other.hidden = !!em.value;
        if (!em.value) other.focus();
        const b = root.querySelector("#cpgBulk"), n = [...st.sel].filter((x) => pick[x]?.email).length;
        b.disabled = !n; b.textContent = `Create ${n || ""} login${n === 1 ? "" : "s"}`;
      });
      other.addEventListener("input", () => { p.email = other.value.trim(); p.contact_id = null; });
      row.querySelector("[data-nm]").addEventListener("input", (e) => { p.name = e.target.value; });
      row.querySelector("[data-sel]").addEventListener("change", (e) => { if (e.target.checked) st.sel.add(q); else st.sel.delete(q);
        const b = root.querySelector("#cpgBulk"), n = [...st.sel].filter((x) => pick[x]?.email).length;
        b.disabled = !n; b.textContent = `Create ${n || ""} login${n === 1 ? "" : "s"}`; });
      row.querySelector("[data-view]").addEventListener("click", () => viewAs(q));
      row.querySelector("[data-one]").addEventListener("click", async (e) => {
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email || "")) { toast("Pick or type their email first."); other.hidden = false; other.focus(); return; }
        e.target.disabled = true;
        try { await create([itemOf(q)]); } catch (err) { toast(err.message); e.target.disabled = false; }
      });
    });
  }
  draw();
}

// ── Tell customers (12/14) ──────────────────────────────────────────────────
async function tellCustomers(root) {
  let d = await api("/customer-portal/updates");
  const skipped = new Set();
  let picked = null;
  const draw = () => {
    const S = d.suggestions.filter((x) => !skipped.has(`${x.type}:${x.source_id}:${x.kind}`));
    root.innerHTML = `
      <div class="grid gap-3 lg:grid-cols-[minmax(0,420px)_minmax(0,1fr)] items-start">
        <section class="card p-4">
          <div class="font-extrabold text-ink-900 mb-1">Write to a customer</div>
          <div class="text-xs text-black/50 mb-2">Shows in their portal's Updates and on the project page${d.email_configured ? ", and is emailed to people who turned email on" : ""}. Plain words only: they see exactly what you type.</div>
          <label class="text-xs text-black/55">Project</label>
          <input id="cptQ" class="input mt-1" placeholder="Search projects" autocomplete="off">
          <div id="cptHits" class="grid gap-1 mt-1"></div>
          <div id="cptPicked" class="text-sm mt-1">${picked ? `Project: <b>${esc(picked.name)}</b>${picked.customer ? ` · ${esc(picked.customer)}` : ""} ${picked.has_login ? chip("Has a login", C.good) : chip("No login yet", C.warn)}` : ""}</div>
          <label class="text-xs text-black/55 block mt-3">What it is</label>
          <select id="cptKind" class="input mt-1"><option value="message">A note</option><option value="schedule">Dates changed</option><option value="issue">An issue on the job</option><option value="issue_resolved">An issue is resolved</option></select>
          <input id="cptTitle" class="input mt-2" placeholder="Headline (optional), e.g. Crew starts Monday" maxlength="200">
          <textarea id="cptBody" class="input mt-2" rows="4" placeholder="What the customer should know"></textarea>
          <button type="button" class="btn-primary w-full mt-3" id="cptSend">Post to the customer's portal</button>
        </section>
        <div class="grid gap-3">
          <section class="card overflow-hidden">
            <div class="px-4 py-3 font-extrabold text-ink-900 border-b border-black/5">To tell customers <span class="text-black/45 font-semibold">${S.length}</span>
              <div class="text-xs font-normal text-black/50">Open PM flags and date changes from the last 3 weeks. The internal note is never shown; write what the customer should read.</div></div>
            ${S.length ? S.map(sugHtml).join("") : `<div class="p-6 text-sm text-black/50">Nothing waiting. Open flags and date changes show up here.</div>`}
          </section>
          <section class="card overflow-hidden">
            <div class="px-4 py-3 font-extrabold text-ink-900 border-b border-black/5">Told in the last 60 days <span class="text-black/45 font-semibold">${d.told.length}</span></div>
            ${d.told.length ? d.told.map((x) => `<div class="px-4 py-3 border-t border-black/[0.05] flex flex-wrap gap-3 items-start">
              <div class="min-w-0 flex-1"><div class="font-semibold text-ink-900">${chip(KIND[x.kind] || "Note", C.info)} ${esc(x.title)} ${x.hidden ? chip("Taken back", C.quiet) : ""}</div>
                <div class="text-sm text-black/70 whitespace-pre-line">${esc(x.body || "")}</div>
                <div class="text-xs text-black/45">${esc(x.project_name || "")}${x.customer ? ` · ${esc(x.customer)}` : ""} · ${mdy(x.at)} by ${esc(x.by || "")} · ${x.has_login ? (x.reads ? `read by ${x.reads}` : "not read yet") : "customer has no login yet"}</div></div>
              ${x.hidden ? "" : `<button type="button" class="pd-btn" data-hide="${x.id}">Take back</button>`}</div>`).join("") : `<div class="p-6 text-sm text-black/50">Nothing told yet.</div>`}
          </section>
        </div>
      </div>`;
    wire();
  };
  const sugHtml = (x) => `<div class="px-4 py-3 border-t border-black/[0.05] grid gap-2" data-s="${esc(`${x.type}:${x.source_id}:${x.kind}`)}">
      <div class="flex flex-wrap items-center gap-2"><b class="text-ink-900">${esc(x.project_name || x.project)}</b><span class="text-xs text-black/50">${esc(x.customer || "")}</span>
        ${chip(x.type === "flag" ? (x.kind === "issue_resolved" ? "Flag resolved" : "Open flag") : "Dates changed", x.type === "flag" && x.kind === "issue" ? C.bad : C.info)}
        ${x.has_login ? chip("Has a login", C.good) : chip("No login yet", C.warn)}<span class="text-xs text-black/45 ml-auto">${mdy(x.at)}</span>
        ${x.customer_qbo_id ? `<button type="button" class="pd-btn" data-viewp title="See this project in the portal exactly as the customer does, in a new tab (read-only)">View as customer</button>` : ""}</div>
      <div class="text-xs text-black/55"><b>Internal (not shown):</b> ${esc(x.internal)}${x.by && !String(x.internal).includes(x.by) ? ` · ${esc(x.by)}` : ""}</div>
      <input class="input text-sm" data-title value="${esc(x.title)}" maxlength="200" aria-label="Headline">
      <textarea class="input text-sm" rows="2" data-body placeholder="${x.type === "flag" ? "e.g. Material for aisle 4 arrives Thursday; the crew keeps working on aisles 1-3 meanwhile." : ""}" aria-label="Message">${esc(x.body)}</textarea>
      <div class="flex gap-2"><button type="button" class="btn-primary" data-tell>Tell the customer</button><button type="button" class="pd-btn" data-skip>Don't tell</button></div>
    </div>`;
  function wire() {
    const q = root.querySelector("#cptQ"), hits = root.querySelector("#cptHits");
    let t;
    q.addEventListener("input", () => {
      clearTimeout(t);
      t = setTimeout(async () => {
        if (q.value.trim().length < 2) { hits.innerHTML = ""; return; }
        const r = await api(`/customer-portal/projects-search?q=${encodeURIComponent(q.value.trim())}`);
        hits.innerHTML = r.items.map((p, i) => `<button type="button" class="text-left text-sm px-2 py-1.5 rounded-lg hover:bg-slate-100" data-i="${i}">${esc(p.name)} <span class="text-black/45">· ${esc(p.customer || "")}</span></button>`).join("") || `<div class="text-xs text-black/45 px-2">No project matches.</div>`;
        hits.querySelectorAll("[data-i]").forEach((b) => b.addEventListener("click", () => {
          picked = r.items[+b.dataset.i];
          root.querySelector("#cptPicked").innerHTML = `Project: <b>${esc(picked.name)}</b>${picked.customer ? ` · ${esc(picked.customer)}` : ""} ${picked.has_login ? chip("Has a login", C.good) : chip("No login yet", C.warn)}`;
          hits.innerHTML = ""; q.value = "";
        }));
      }, 250);
    });
    root.querySelector("#cptSend").addEventListener("click", async (e) => {
      const body = root.querySelector("#cptBody").value.trim();
      if (!picked) { toast("Pick a project first."); return; }
      if (body.length < 3) { toast("Write the message the customer will see."); return; }
      e.target.disabled = true;
      try {
        await api("/customer-portal/notices", { method: "POST", body: JSON.stringify({ project_qbo_id: picked.qbo_id, kind: root.querySelector("#cptKind").value, title: root.querySelector("#cptTitle").value, body }) });
        toast("Posted to the customer's portal.");
        picked = null;
        d = await api("/customer-portal/updates"); draw();
      } catch (err) { toast(err.message); e.target.disabled = false; }
    });
    root.querySelectorAll("[data-s]").forEach((row) => {
      const [type, sid, kind] = row.dataset.s.split(":");
      const x = d.suggestions.find((y) => `${y.type}:${y.source_id}:${y.kind}` === row.dataset.s);
      row.querySelector("[data-skip]").addEventListener("click", () => { skipped.add(row.dataset.s); draw(); });
      row.querySelector("[data-viewp]")?.addEventListener("click", () => viewAs(x.customer_qbo_id, x.project));
      row.querySelector("[data-tell]").addEventListener("click", async (e) => {
        const body = row.querySelector("[data-body]").value.trim();
        if (body.length < 3) { toast("Write the message the customer will see."); row.querySelector("[data-body]").focus(); return; }
        e.target.disabled = true;
        try {
          await api("/customer-portal/notices", { method: "POST", body: JSON.stringify({ project_qbo_id: x.project, kind, title: row.querySelector("[data-title]").value, body, source_type: type, source_id: sid }) });
          toast("Posted to the customer's portal.");
          d = await api("/customer-portal/updates"); draw();
        } catch (err) { toast(err.message); e.target.disabled = false; }
      });
    });
    root.querySelectorAll("[data-hide]").forEach((b) => b.addEventListener("click", async () => {
      if (!confirm("Take this back? It disappears from the customer's portal.")) return;
      await api(`/customer-portal/notices/${b.dataset.hide}/hide`, { method: "POST" });
      d = await api("/customer-portal/updates"); draw();
    }));
  }
  draw();
}

// ── Logins (the 12/5 page) ──────────────────────────────────────────────────
async function links(root) {
  let picked = null;
  async function render(newLink = null) {
    const d = await api("/customer-portal/access");
    root.innerHTML = `
      <div class="grid gap-3 lg:grid-cols-[minmax(0,420px)_minmax(0,1fr)] items-start">
        <section class="card p-4">
          <div class="font-extrabold text-ink-900 mb-2">New link</div>
          <label class="text-xs text-black/55">Customer or dealer</label>
          <input id="cpaQ" class="input mt-1" placeholder="Search customers" autocomplete="off">
          <div id="cpaHits" class="grid gap-1 mt-1"></div>
          <div id="cpaPicked" class="text-sm mt-2"></div>
          <label class="text-xs text-black/55 block mt-3">Who it's for</label>
          <input id="cpaName" class="input mt-1" placeholder="Name, e.g. Pat Smith">
          <input id="cpaEmail" class="input mt-2" placeholder="Email (optional)">
          <label class="text-xs text-black/55 block mt-3">Link works for</label>
          <select id="cpaDays" class="input mt-1"><option value="90">90 days</option><option value="365" selected>1 year</option><option value="730">2 years</option></select>
          <div class="flex gap-2 mt-3"><button type="button" class="btn-primary flex-1" id="cpaMake">Create link</button>
            <button type="button" class="pd-btn" id="cpaView" title="See the portal exactly as this customer does, in a new tab (read-only)">View as customer</button></div>
          <div class="text-xs text-black/45 mt-2">${d.email_configured ? "With an email, the link is also emailed to them." : "Email isn't set up yet: copy the link and send it yourself."} Anyone with the link sees this customer's projects, so send it only to them.</div>
          ${newLink ? `<div class="mt-3 rounded-xl bg-emerald-50 border border-emerald-200 p-3"><div class="text-xs font-bold text-emerald-800 mb-1">Link created. Copy it now; it isn't shown again.</div>
            <div class="flex gap-2"><input class="input text-xs" readonly value="${esc(newLink)}" id="cpaLink"><button type="button" class="pd-btn" id="cpaCopy">Copy</button></div></div>` : ""}
        </section>
        <section class="card overflow-hidden">
          <div class="px-4 py-3 font-extrabold text-ink-900 border-b border-black/5">Links (${d.items.filter((x) => x.active).length} active)</div>
          ${d.items.length ? d.items.map((a) => `
            <div class="px-4 py-3 border-t border-black/[0.05] flex flex-wrap items-center gap-3">
              <div class="min-w-0 flex-1"><div class="font-semibold text-ink-900">${esc(a.customer || a.customer_qbo_id)} ${a.active ? chip("Active", C.good) : chip("Revoked", C.quiet)}</div>
                <div class="text-xs text-black/55">${esc([a.name, a.email].filter(Boolean).join(" · ") || "No name")} · made ${day(a.created_at)} by ${esc(a.created_by || "")}</div>
                <div class="text-xs text-black/45">${a.last_used_at ? `Last opened ${day(a.last_used_at)}` : "Not opened yet"}${a.expires_at ? ` · works until ${day(a.expires_at)}` : ""}</div></div>
              <button type="button" class="pd-btn" data-viewl="${a.id}" title="See the portal exactly as this person does (their name and which updates they've read), in a new tab, read-only">View as customer</button>
              ${a.active ? `<button type="button" class="pd-btn !text-rose-700" data-revoke="${a.id}">Revoke</button>` : ""}
            </div>`).join("") : `<div class="p-6 text-sm text-black/50">No links yet.</div>`}
        </section>
      </div>`;
    const q = root.querySelector("#cpaQ"), hits = root.querySelector("#cpaHits");
    let t;
    q.addEventListener("input", () => {
      clearTimeout(t);
      t = setTimeout(async () => {
        if (q.value.trim().length < 2) { hits.innerHTML = ""; return; }
        const r = await api(`/customer-portal/customers?q=${encodeURIComponent(q.value.trim())}`);
        hits.innerHTML = r.items.map((c) => `<button type="button" class="text-left text-sm px-2 py-1.5 rounded-lg hover:bg-slate-100" data-c="${esc(c.qbo_id)}" data-n="${esc(c.display_name)}">${esc(c.display_name)} <span class="text-black/45">· ${c.projects} projects</span></button>`).join("") || `<div class="text-xs text-black/45 px-2">No customer with projects matches.</div>`;
        hits.querySelectorAll("[data-c]").forEach((b) => b.addEventListener("click", () => {
          picked = { id: b.dataset.c, name: b.dataset.n };
          root.querySelector("#cpaPicked").innerHTML = `Customer: <b>${esc(picked.name)}</b>`;
          hits.innerHTML = ""; q.value = "";
        }));
      }, 250);
    });
    root.querySelector("#cpaMake").addEventListener("click", async () => {
      if (!picked) { toast("Pick a customer first."); return; }
      const r = await api("/customer-portal/access", { method: "POST", body: JSON.stringify({
        customer_qbo_id: picked.id, name: root.querySelector("#cpaName").value, email: root.querySelector("#cpaEmail").value,
        days: +root.querySelector("#cpaDays").value }) });
      picked = null;
      render(r.link);
      if (r.emailed) toast("Link created and emailed.");
    });
    root.querySelector("#cpaView").addEventListener("click", () => {
      if (!picked) { toast("Pick a customer first."); return; }
      viewAs(picked.id);
    });
    root.querySelectorAll("[data-viewl]").forEach((b) => b.addEventListener("click", () => viewAs({ access_id: +b.dataset.viewl })));
    root.querySelector("#cpaCopy")?.addEventListener("click", async () => {
      const v = root.querySelector("#cpaLink").value;
      try { await navigator.clipboard.writeText(v); toast("Link copied."); } catch (_) { root.querySelector("#cpaLink").select(); }
    });
    root.querySelectorAll("[data-revoke]").forEach((b) => b.addEventListener("click", async () => {
      if (!confirm("Revoke this link? It stops working at once.")) return;
      await api(`/customer-portal/access/${b.dataset.revoke}/revoke`, { method: "POST" });
      render();
    }));
  }
  await render();
}
