"""
Who and what the PM's customer and crew emails are filled in with, and Leo's
templates themselves (docs/feedback/2026-11-10-leo-pm-portal.md): used by the
job's timeline in the Projects Dashboard (pm/lifecycle.py).

Moved here 12/29 when the Running Jobs page was retired; the text is unchanged.
"""
import re
from collections import defaultdict

from sqlalchemy import bindparam, text


def _q(sql, *names):
    return text(sql).bindparams(*[bindparam(n, expanding=True) for n in names])


def _crews(conn, ids):
    out = defaultdict(list)
    if not ids:
        return out
    for r in conn.execute(_q("""
        SELECT DISTINCT qc.qbo_id AS e, c.id, c.name, c.boss_name FROM qbo_customers qc
        JOIN projects p ON p.qbo_customer_id = qc.id
        JOIN project_schedule_items psi ON psi.project_id = p.id
        JOIN project_schedule_item_work_crews wc ON wc.schedule_item_id = psi.id AND wc.unassigned_at IS NULL
        JOIN work_crews c ON c.id = COALESCE(wc.company_id, wc.work_crew_id)
        WHERE qc.qbo_id IN :ids""", "ids"), {"ids": ids}).mappings():
        if not any(x["id"] == r["id"] for x in out[r["e"]]):
            out[r["e"]].append({"id": r["id"], "name": r["name"], "boss": r["boss_name"]})
    return out


def _comms(conn, ids):
    out = defaultdict(list)
    if not ids:
        return out
    for r in conn.execute(_q("""SELECT id, entity_id, kind, status, to_addr, subject, body, note, by_email, at
                                FROM project_comms WHERE entity_id IN :ids ORDER BY at""", "ids"), {"ids": ids}).mappings():
        out[r["entity_id"]].append({**dict(r), "at": str(r["at"])})
    return out


def _folders(conn, eid):
    root = conn.execute(text("""SELECT drive_id, path FROM drive_folders WHERE entity_type = 'project' AND entity_id = :e
                                ORDER BY is_root DESC LIMIT 1"""), {"e": eid}).mappings().first()
    if not root:
        return {}
    url = lambda fid: f"https://drive.google.com/drive/folders/{fid}"
    subs = conn.execute(text("SELECT drive_id, path FROM drive_folders WHERE path LIKE :p"),
                        {"p": root["path"].replace("%", r"\%").replace("_", r"\_") + "/%"}).mappings().all()
    def find(*pats):
        for pat in pats:
            hit = sorted((s for s in subs if re.search(pat, s["path"], re.I)), key=lambda s: len(s["path"]))
            if hit:
                return url(hit[0]["drive_id"])
        return None
    return {"root": url(root["drive_id"]),
            "progress": find(r"/\d*\s*Construction Progression Updates$", r"Progression Updates$", r"Progress"),
            "before": find(r"Before Pictures$"),
            "completion": find(r"/\d*\s*Project Completion$", r"Completion$"),
            "kickoff": find(r"/\d*\s*Kickoff$")}


def _people(conn, eid):
    opp = conn.execute(text("""
        SELECT o.id, o.title, o.city, o.state, o.quote_number, o.contact_id, o.contact_name_raw, o.qbo_customer_id,
               c.full_name, c.first_name, c.email, c.phone
        FROM opportunities o LEFT JOIN contacts c ON c.id = o.contact_id
        WHERE o.project_qbo_id = :e ORDER BY o.order_date IS NULL, o.order_date, o.id LIMIT 1"""), {"e": eid}).mappings().first()
    proj = conn.execute(text("""SELECT qc.display_name, pc.display_name AS customer FROM qbo_customers qc
                                LEFT JOIN qbo_customers pc ON pc.qbo_id = qc.parent_qbo_id WHERE qc.qbo_id = :e"""),
                        {"e": eid}).mappings().first()
    pm = conn.execute(text("""
        SELECT m.first_name, m.last_name, u.email FROM qbo_customers qc
        JOIN projects p ON p.qbo_customer_id = qc.id JOIN project_schedule_items psi ON psi.project_id = p.id
        JOIN project_schedule_item_project_managers spm ON spm.schedule_item_id = psi.id AND spm.unassigned_at IS NULL
        JOIN project_managers m ON m.id = spm.project_manager_id
        LEFT JOIN users u ON u.project_manager_id = m.id
        WHERE qc.qbo_id = :e ORDER BY spm.is_primary DESC LIMIT 1"""), {"e": eid}).mappings().first()
    signer = None
    try:
        r = conn.execute(text("""
            SELECT s.answers FROM form_submissions s
            WHERE s.project_qbo_id = :e AND s.form_code LIKE '%%completion%%' ORDER BY s.id DESC LIMIT 1"""), {"e": eid}).scalar()
        if r:
            import json
            a = json.loads(r) if isinstance(r, str) else r
            for v in (a or {}).values():
                if isinstance(v, dict) and (v.get("name") or v.get("signer")):
                    signer = v.get("name") or v.get("signer")
                    break
    except Exception:
        signer = None
    return opp and dict(opp), proj and dict(proj), pm and dict(pm), signer


def _parts(name, opp):
    """'6945 - USAF - Roselle & Skokie, IL' -> number, company, 'Roselle & Skokie, IL'."""
    bits = [b.strip() for b in (name or "").split(" - ")]
    num = bits[0] if bits and re.match(r"^\d", bits[0]) else (opp or {}).get("quote_number") or ""
    company = bits[1] if len(bits) >= 3 else (bits[1] if len(bits) == 2 else name)
    place = bits[-1] if len(bits) >= 3 else ""
    if opp and opp.get("city"):
        place = f"{opp['city']}, {opp['state']}" if opp.get("state") else opp["city"]
    return num, company, place


def _templates(j, opp, proj, pm, signer, crews, folders, comms):
    num, company, place = _parts(j["name"], opp)
    client = (opp or {}).get("first_name") or ((opp or {}).get("full_name") or (opp or {}).get("contact_name_raw") or "").split(" ")[0] or "[client name]"
    boss = ", ".join(c["boss"] for c in crews if c.get("boss")) or "[crew boss]"
    sig = f"\n\n{pm['first_name']} {pm['last_name']}\nOnPoint Installers" if pm else "\n\nOnPoint Installers"
    head = f"{company} - {place}" if place else company
    q = f" Quote #{num}" if num else ""
    prog = folders.get("progress") or "[link to the progress update folder]"
    before = folders.get("before") or prog
    done = folders.get("completion") or "[link to the completion folder]"
    last_daily = next((c for c in reversed(comms) if c["kind"] == "daily" and c["status"] == "sent" and c.get("body")), None)
    daily_body = last_daily["body"] if last_daily else (
        f"Hello, {client},\n\nPlease see the following link to view photo and drawing updates:\n{prog}\n\n"
        "1. Progress Summary\n   - Percentage Complete: 0%\n\n2. Current Work\n   - \n\n3. Upcoming Tasks\n   - \n   - \n\n"
        "4. Issues or Actionable Items\n   - All good.\n\nPlease let me know if you have any questions or concerns.\n\nThank you," + sig)
    customer_to = (opp or {}).get("email") or ""
    return {
        "kickoff_schedule": {"to": customer_to, "subject": f"Kickoff Call: {head}{q}", "body":
            f"Hello, {client},\n\nI'm looking forward to working on a {company} project! Let's schedule a kickoff call so we can be prepared for when the project starts.\n\n"
            "Which of the following dates and times works for you:\n   - [Day of the week, Month Date @ Time & time zone]\n   - [e.g. Tuesday, October 20th @ 12PM CST]\n\n"
            "If none of the dates above work for you, please let me know a date and time that works best.\n\nThank you," + sig},
        "customer_kickoff": {"to": customer_to, "subject": f"Kickoff Call Recap: {head}{q}", "attach": "Customer Kickoff checklist (PDF) + any other files", "body":
            f"Hello, {client},\n\nThank you for taking the time to go over the {head} project. Please see the attached kickoff checklist filled out on the call. We just need confirmation for the following:\n   - \n   - \n   - \n\n"
            "Feel free to call or text me with any questions or concerns.\n\nThank you," + sig},
        "crew_kickoff": {"to": "", "subject": f"Crew Kickoff Call: {head}", "attach": "Crew Kickoff checklist (PDF) + any other files", "body":
            f"Hello, {boss},\n\nThank you for taking the time to go over the {head} project. Please see the attached kickoff checklist. Make sure we pay attention to the following:\n   - \n   - \n   - \n\n"
            "Feel free to call or text me with any questions or concerns.\n\nThank you," + sig},
        "day1": {"to": customer_to, "subject": f"Project Kickoff: {head}{q}", "body":
            f"Hello, {client},\n\nPlease view the following link to see the facility before photos:\n{before}\n\n"
            f"We have arrived onsite to kick off the {head} project. The layout is being marked and trucks are being unloaded. Please let me know if you have any questions or concerns.\n\n"
            f"Thank you,{sig}\n\nProgress updates: {prog}"},
        "daily": {"to": (last_daily or {}).get("to_addr") or customer_to, "subject": f"Project Update: {head}{q}", "body": daily_body,
                  "from_last": bool(last_daily)},
        "completion": {"to": customer_to, "subject": f"Project Complete: {head}{q}", "body":
            f"Hello, {client},\n\nPlease view the following link to see the signed completion form and photos:\n{done}\n\n"
            f"We have successfully completed the {company} project in {place or '[City, State]'}. The final walkthrough has been completed and we received the completion form signed by {signer or '[name of who signed the completion form]'}. Looking forward to our next project together.\n\n"
            "Please let me know if you have any questions or concerns.\n\nThank you," + sig},
    }
