// PM start-up steps (12/14, owner): the order a PM gets a job ready, at the top
// of the job's working page (#/pm/project/<id>, pages/projects-dashboard.js).
//
//   1 Assigned to you            the office sets the PM; the PM gets a bell alert
//   2 Customer kickoff call      scheduled (date/time), then the kickoff sheet filled
//   3 Project reviewed           five ticks: dates, estimated dates, crew, BOM, money
//   4 Crew lead assigned         or "not known yet"
//   5 Crew working days checked  Work days tab
//   6 Crew kickoff call          scheduled (date/time)
//   7 Crew forms set             Forms tab
//   8 Ready to start             the PM confirms 1-7 (not needed = with a note)
//
// Each step says done or not, who and when, and has a button that opens the
// tool for it (the job's tabs: switchTab from pages/pm.js mountPmJobTabs). After
// "Ready to start" the card shrinks to one line and "While the job runs" shows
// the daily loop: Daily Updates, the customer, alerts to OPI, receipts.
// Data: GET/POST /api/pm/project/<id>/startup (backend/app/pm/startup.py).
import { api } from "../api.js";
import { escapeHtml as esc } from "../utils/html.js";
import { openEmailComposer } from "./pm-lifecycle.js";

const pd = (s) => { if (!s) return null; const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
const md = (s) => { const d = pd(s); return d ? `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${String(d.getFullYear()).slice(2)}` : ""; };
const tm = (s) => { if (!s || String(s).length < 16) return ""; const [h, mi] = String(s).slice(11, 16).split(":").map(Number); return `${h % 12 || 12}:${String(mi).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };
const money = (v) => "$" + Math.round(Number(v || 0)).toLocaleString("en-US");
const chip = (t, k) => `<span class="pdb-st pdb-${k}">${esc(t)}</span>`;
const daysAgo = (iso, today) => { const a = pd(iso), b = pd(today); return a && b ? Math.round((b - a) / 864e5) : null; };

// a step's open tool: [label, action] (action = switchTab target, or a special)
const TOOLS = {
  customer_call: [["Email the customer to schedule", "email:kickoff_schedule"], ["Customer Kickoff Checklist", "checklists:customer"]],
  crew_lead: [["Set the crew lead (Crew tab)", "crew"]],
  workdays: [["Open Work days", "schedule"]],
  crew_call: [["Crew Kickoff Checklist", "checklists:crew"], ["Crew contacts", "contacts"]],
  forms: [["Open Forms", "forms"]],
};

// 12/16 (owner): embed = true draws only the numbered steps (no card, no daily
// loop) for the new PM workspace's timeline (pages/pm-workspace.js), which shows
// the daily loop in its Running stage. sub(key, step) adds the related Steps-list
// rows inside a step; onLoad(d) hands the data over after every load.
export function mountPmStartup(el, id, { switchTab, onChange, onFlag, embed = false, sub = null, onLoad = null } = {}) {
  if (!el) return;
  const ac = new AbortController();
  el._pstAc?.abort();
  el._pstAc = ac;
  let d = null, err = "", openNote = null, showSteps = false;

  const load = async () => {
    try { d = await api(`/pm/project/${encodeURIComponent(id)}/startup`); err = ""; }
    catch (e) { err = e?.message || String(e); }
    if (!ac.signal.aborted) { draw(); if (d && onLoad) onLoad(d); }
  };

  const post = async (body, btn) => {
    if (btn) btn.disabled = true;
    try {
      await api(`/pm/project/${encodeURIComponent(id)}/startup`, { method: "POST", body: JSON.stringify(body) });
      openNote = null;
      await load();
      onChange && onChange(d && d.summary);
    } catch (e) {
      if (btn) btn.disabled = false;
      const m = el.querySelector("[data-pst-msg]");
      if (m) { m.textContent = e?.message || String(e); m.hidden = false; }
    }
  };

  const go = (t) => {
    if (!t) return;
    if (t.startsWith("email:")) { openEmailComposer(id, t.slice(6), () => { load(); onChange && onChange(); }); return; }
    const [tab, sub] = t.split(":");
    switchTab && switchTab(tab, sub || null);
  };

  // ── one step ──
  const who = (s) => [s.by ? `by ${esc(s.by)}` : "", s.at ? md(s.at) : ""].filter(Boolean).join(" · ");
  const mark = (s) => {
    const ok = s.state === "done", nn = s.state === "not_needed";
    const cls = ok ? "ok" : nn ? "nn" : s.late ? "late" : s.state === "partial" ? "part" : "";
    return `<span class="pst-num ${cls}" aria-hidden="true">${ok ? "✓" : nn ? "–" : s.n}</span>`;
  };
  const stateChip = (s) => s.state === "done" ? chip("Done", "good") : s.state === "not_needed" ? chip("Not needed", "q")
    : s.late ? chip(`Late${s.due ? `: due ${md(s.due)}` : ""}`, "bad") : s.state === "partial" ? chip("In progress", "warn")
      : chip(s.due ? `Due ${md(s.due)}` : "Not done", "q");

  const noteBox = (key, label) => openNote === key ? `<div class="pst-note"><input class="input text-sm" data-pst-notein="${key}" maxlength="400" placeholder="${esc(label)}">
      <button type="button" class="pd-btn" data-pst-notesave="${key}">Save</button><button type="button" class="pd-btn" data-pst-notecancel>Cancel</button></div>` : "";

  const callBox = (s) => {
    const v = s.scheduled_at ? String(s.scheduled_at).slice(0, 16).replace(" ", "T") : "";
    return `<label class="pst-call"><span>Call date and time</span><input type="datetime-local" class="input text-sm" data-pst-when="${s.key}" value="${esc(v)}"></label>
      <button type="button" class="pd-btn" data-pst-sched="${s.key}">${s.scheduled_at ? "Change the call time" : "Save the call time"}</button>`;
  };

  const extra = (s) => {
    if (s.key === "assigned") {
      const ns = (s.notified || []).map((p) => {
        const told = !p.login ? `<span class="text-rose-700">${esc(p.name)} has no app login linked, so no alert went out</span>`
          : p.notified_at ? `${esc(p.name)}: alert in the bell ${md(p.notified_at)}${p.seen_at ? `, opened ${md(p.seen_at)}` : ", not opened yet"}${p.emailed_at ? `, emailed ${md(p.emailed_at)}` : ""}`
            : `${esc(p.name)}: no alert recorded (assigned before the app sent them)`;
        return `<li>${told}${p.login && !p.last_login ? " · has never logged in" : p.last_login ? ` · last logged in ${md(p.last_login)}` : ""}</li>`;
      }).join("");
      return ns ? `<ul class="pst-facts">${ns}<li class="text-black/45">Email alerts start when the app can send mail.</li></ul>` : "";
    }
    if (s.key === "review") {
      return `<div class="pst-rev">${(s.items || []).map((it) => {
        const on = it.state !== "open";
        return `<div class="pst-ri${on ? " on" : ""}">
          <button type="button" class="pst-box" role="checkbox" aria-checked="${on}" data-pst-tick="${it.key}" data-on="${on ? 1 : 0}" title="${on ? "Untick" : "Mark reviewed"}">${on ? "✓" : ""}</button>
          <div class="min-w-0"><b>${esc(it.label)}</b>${on ? ` <small>${it.state === "not_needed" ? "not needed · " : ""}${[it.by ? "by " + esc(it.by) : "", md(it.at)].filter(Boolean).join(" · ")}</small>` : ""}
            <ul class="pst-facts">${(it.facts || []).map((f) => `<li>${esc(f)}</li>`).join("")}${it.note ? `<li>Note: ${esc(it.note)}</li>` : ""}</ul></div>
          <button type="button" class="pd-btn pst-open" data-pst-go="${esc(it.link)}">Open</button></div>`;
      }).join("")}</div>`;
    }
    if (s.key === "crew_lead") {
      const rev = (d.steps.find((x) => x.key === "review")?.items || []).find((i) => i.key === "review_crew");
      return rev && rev.facts.length && !/^No crew company/.test(s.how || "") ? `<ul class="pst-facts">${rev.facts.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : "";
    }
    return "";
  };

  const actions = (s) => {
    const b = [];
    if (s.key === "customer_call" || s.key === "crew_call") {
      if (s.state === "open" || s.state === "partial" || (s.state === "done" && !s.held)) b.push(callBox(s));
    }
    const fin = s.state === "done" || s.state === "not_needed";
    // once a step is done only its checklist stays (to look back at the answers)
    for (const [l, t] of TOOLS[s.key] || []) if (!fin || t.startsWith("checklists")) b.push(`<button type="button" class="pd-btn" data-pst-go="${esc(t)}">${esc(l)}</button>`);
    if ((s.key === "workdays" || s.key === "forms") && s.state === "open") b.push(`<button type="button" class="pd-btn pst-yes" data-pst-set="${s.key}" data-st="done">Checked</button>`);
    const canNn = ["customer_call", "crew_call", "workdays", "forms", "crew_lead"].includes(s.key);
    if (canNn && (s.state === "open" || s.state === "partial")) b.push(`<button type="button" class="pd-btn" data-pst-nn="${s.key}">${s.key === "crew_lead" ? "Not known yet" : "Not needed"}</button>`);
    if (s.key === "assigned" && s.state !== "done") b.push(`<a class="pd-btn" href="#/setup?job=${encodeURIComponent(id)}">Project Setup</a>`);
    // a manual mark can be taken back
    const manual = (s.state === "not_needed" && s.key !== "review") || ((s.key === "workdays" || s.key === "forms") && s.state === "done" && s.how === "Checked")
      || ((s.key === "customer_call" || s.key === "crew_call") && s.scheduled_at && !s.held);
    if (manual) b.push(`<button type="button" class="pst-undo" data-pst-set="${s.key}" data-st="open">Undo</button>`);
    return b.join("");
  };

  const stepHtml = (s) => {
    if (s.key === "ready") return readyHtml(s);
    return `<li class="pst-step${s.late ? " late" : ""} ${s.state}">
      ${mark(s)}
      <div class="pst-main">
        <div class="pst-h"><b>${esc(s.label)}</b>${stateChip(s)}</div>
        <div class="pst-how">${esc(s.how || "")}${who(s) ? ` <span>· ${who(s)}</span>` : ""}${s.note && s.key !== "review" ? ` <span>· ${esc(s.note)}</span>` : ""}</div>
        ${s.state === "done" || s.state === "not_needed" ? "" : `<div class="pst-hint">${esc(s.hint || "")}</div>`}
        ${extra(s)}
        <div class="pst-act">${actions(s)}</div>
        ${sub ? sub(s.key, s) : ""}
        ${noteBox(s.key, s.key === "crew_lead" ? "Why isn't the lead known yet? (e.g. the crew boss picks next week)" : "Why isn't it needed?")}
      </div></li>`;
  };

  const readyHtml = (s) => {
    const open = d.steps.filter((x) => x.key !== "ready" && x.state !== "done" && x.state !== "not_needed");
    const done = s.state === "done";
    return `<li class="pst-step pst-ready ${s.state}${s.late ? " late" : ""}">
      ${mark(s)}
      <div class="pst-main">
        <div class="pst-h"><b>${esc(s.label)}</b>${stateChip(s)}</div>
        ${done ? `<div class="pst-how">Confirmed ${md(s.at)}${s.by ? ` by ${esc(s.by)}` : ""}. The job is set up; the daily loop is below.</div>
          <div class="pst-act"><button type="button" class="pst-undo" data-pst-set="ready" data-st="open">Undo</button></div>`
        : `<div class="pst-how">${open.length ? `Still open: ${open.map((x) => `${x.n}. ${esc(x.label)}`).join("; ")}. Finish them, or mark them not needed with a note.` : "Everything above is done or marked not needed."}</div>
          <div class="pst-act"><button type="button" class="btn-primary text-sm px-4 py-2 rounded-lg" data-pst-set="ready" data-st="done"${open.length ? " disabled" : ""}>Confirm: ready to start</button></div>`}
      </div></li>`;
  };

  // ── the daily loop ──
  const runHtml = () => {
    const r = d.running, dl = r.daily, today = d.today;
    const tile = (t, body, btns) => `<div class="pst-tile"><div class="pst-tk">${t}</div>${body}<div class="pst-act">${btns}</div></div>`;
    const dailyNow = dl.today === "in" ? chip("Today's Daily Update is in", "good") : dl.today === "missing" ? chip("Today's Daily Update not in yet (due 7 PM)", "warn") : chip("Not a work day today", "q");
    const cust = r.customer.last ? `${md(r.customer.last)} (${daysAgo(r.customer.last, today)} day${daysAgo(r.customer.last, today) === 1 ? "" : "s"} ago)${r.customer.subject ? `: ${esc(r.customer.subject)}` : ""}` : "No email to the customer recorded in the app yet";
    const fl = r.flags;
    return `<div class="card pdb-c pst-run" id="pstRun">
      <div class="pdb-hd"><h2>While the job runs</h2><span class="pdb-sub">every work day: hear from the crew, keep the customer and OPI up to date, log receipts</span></div>
      <div class="pst-tiles">
        ${tile("Daily Updates from the crew", `<div class="pst-tv">${dailyNow}</div>
          <div class="pst-tl">Last one: ${dl.last ? md(dl.last) : "none yet"}</div>
          ${dl.on_app ? `<div class="pst-tl${dl.missed_n ? " bad" : ""}">${dl.missed_n ? `Missed in the last 2 weeks: ${dl.missed.map(md).join(", ")}` : "No missed days in the last 2 weeks"}</div>`
            : `<div class="pst-tl bad">The crew isn't sending Daily Updates in the app yet: set their forms (step 7) and share the crew link</div>`}
          <div class="pst-tl">${dl.worked} of ${dl.planned} crew-days worked${dl.to_confirm ? ` · <b class="text-amber-700">${dl.to_confirm} to confirm</b>` : ""}</div>`,
        `<button type="button" class="pd-btn" data-pst-go="forms">Forms</button><button type="button" class="pd-btn" data-pst-go="schedule">Confirm days</button>`)}
        ${tile("The customer", `<div class="pst-tl">Last contact: ${cust}</div>`,
          `<button type="button" class="pd-btn" data-pst-go="email:daily">Email an update</button><button type="button" class="pd-btn" data-pst-go="contacts">Contacts</button>`)}
        ${tile("Alerts to OPI", `<div class="pst-tv">${fl.open ? chip(`${fl.open} open flag${fl.open === 1 ? "" : "s"}`, "bad") : chip("Nothing open", "good")}</div>
          <div class="pst-tl">${fl.last ? `Last: ${esc(fl.last.reason)} · ${md(fl.last.at)}${fl.last.by ? ` by ${esc(String(fl.last.by).split("@")[0])}` : ""}` : "No flags raised on this job"}</div>
          <div class="pst-tl text-black/45">Date, crew or scope changes: flag them so the office and execs see it.</div>`,
          `<button type="button" class="pd-btn pdb-flagbtn" data-pst-flag>⚑ Flag / tell the office</button>`)}
        ${tile("Receipts", `<div class="pst-tl">${r.receipts.n ? `${r.receipts.n} logged · ${money(r.receipts.amount)}` : "None logged yet"}</div>
          <div class="pst-tl">${r.receipts.n7 ? `${r.receipts.n7} in the last 7 days` : "None in the last 7 days"}${r.receipts.last ? ` · last ${md(r.receipts.last)}` : ""}</div>`,
          `<button type="button" class="pd-btn" data-pst-go="receipts">Log a receipt</button>`)}
      </div></div>`;
  };

  function draw() {
    if (embed && !d) { el.innerHTML = err ? `<p class="text-sm text-red-700">Couldn't load the start-up steps: ${esc(err)}</p>` : `<p class="pdb-sub">Loading the start-up steps…</p>`; return; }
    if (err && !d) { el.innerHTML = `<div class="card pdb-c text-sm text-red-700">Couldn't load the start-up steps: ${esc(err)}</div>`; return; }
    if (!d) { el.innerHTML = `<div class="card pdb-c"><p class="pdb-sub">Loading the start-up steps…</p></div>`; return; }
    if (embed) { el.innerHTML = `<ol class="pst-list">${d.steps.map(stepHtml).join("")}</ol><p class="pst-msg" data-pst-msg hidden></p>`; return; }
    const S = d.summary, started = d.start && d.start <= d.today;
    const bar = `<div class="pst-bar" aria-hidden="true">${d.steps.map((s) => `<i class="${s.state === "done" || s.state === "not_needed" ? "ok" : s.late ? "late" : s.state === "partial" ? "part" : ""}" title="${s.n}. ${esc(s.label)}"></i>`).join("")}</div>`;
    const headChip = S.ready ? chip(started ? "Running" : "Ready to start", "good") : S.legacy ? chip("Running (started before these steps were tracked)", "info")
      : chip(`Start-up ${S.n} of ${S.of}`, S.late ? "bad" : "warn");
    const collapsed = S.running && !showSteps;
    const steps = `<ol class="pst-list">${d.steps.map(stepHtml).join("")}</ol>`;
    const card = `<div class="card pdb-c pst-card${collapsed ? " pst-min" : ""}" id="pstCard">
      <div class="pdb-hd pst-top"><h2>Get the job ready</h2>${headChip}${S.late ? chip(`${S.late_n} late: ${S.late_why}`, "bad") : ""}
        <span class="pdb-r">${S.running ? `<button type="button" class="pd-btn" data-pst-toggle>${collapsed ? "Show the start-up steps" : "Hide the start-up steps"}</button>` : ""}</span></div>
      ${bar}
      ${collapsed ? `<p class="pdb-sub" style="margin:6px 0 0">${S.ready ? `Ready to start confirmed ${md(S.ready_at)}${S.ready_by ? ` by ${esc(S.ready_by)}` : ""}.` : `This job was already on site when the start-up steps began (${S.n} of ${S.of} recorded).`}</p>`
        : `<p class="pdb-sub" style="margin:6px 0 8px">Do these in order when you get the job. Each one opens the tool for it. Anyone in the office can tick a step for the PM; it shows who did.</p>${steps}`}
      <p class="pst-msg" data-pst-msg hidden></p></div>`;
    el.innerHTML = S.running || started ? (S.running ? runHtml() + card : card + runHtml()) : card;
  }

  el.addEventListener("click", (e) => {
    const t = e.target.closest("button,[data-pst-go]");
    if (!t || !el.contains(t)) return;
    const msg = el.querySelector("[data-pst-msg]"); if (msg) msg.hidden = true;
    if (t.dataset.pstGo) { go(t.dataset.pstGo); return; }
    if (t.hasAttribute("data-pst-toggle")) { showSteps = !showSteps; draw(); return; }
    if (t.hasAttribute("data-pst-flag")) { onFlag && onFlag(); return; }
    if (t.dataset.pstTick) { post({ key: t.dataset.pstTick, state: t.dataset.on === "1" ? "open" : "done" }, t); return; }
    if (t.dataset.pstSet) {
      if (t.dataset.pstSet === "ready" && t.dataset.st === "open" && !confirm("Take back \"Ready to start\"?")) return;
      post({ key: t.dataset.pstSet, state: t.dataset.st }, t); return;
    }
    if (t.dataset.pstNn) { openNote = t.dataset.pstNn; draw(); el.querySelector(`[data-pst-notein="${openNote}"]`)?.focus(); return; }
    if (t.hasAttribute("data-pst-notecancel")) { openNote = null; draw(); return; }
    if (t.dataset.pstNotesave) {
      const k = t.dataset.pstNotesave, note = el.querySelector(`[data-pst-notein="${k}"]`)?.value.trim() || "";
      if (note.length < 3) { if (msg) { msg.textContent = "Add a short note saying why."; msg.hidden = false; } return; }
      post({ key: k, state: "not_needed", note }, t); return;
    }
    if (t.dataset.pstSched) {
      const k = t.dataset.pstSched, v = el.querySelector(`[data-pst-when="${k}"]`)?.value || "";
      if (!v) { if (msg) { msg.textContent = "Pick the call's date and time first."; msg.hidden = false; } return; }
      post({ key: k, state: "scheduled", scheduled_at: v }, t);
    }
  }, { signal: ac.signal });
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.matches("[data-pst-notein]")) el.querySelector(`[data-pst-notesave="${e.target.dataset.pstNotein}"]`)?.click();
  }, { signal: ac.signal });
  window.addEventListener("hashchange", () => ac.abort(), { once: true, signal: ac.signal });

  draw();
  load();
  return { reload: load, redraw: () => draw(), data: () => d };
}
