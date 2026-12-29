"""
Read an RFQ (pasted email text + attachments) with Claude and return the fields
the Estimating tool needs, as a fixed JSON shape.

- Key: env ANTHROPIC_API_KEY only. Without it, `claude_configured()` is False and
  the endpoint tells the estimator to type the values instead.
- Model: claude-opus-5-5 (the current default Opus), structured output
  (output_config.format = json_schema) so the reply always parses, plus the
  server-side refusal fallback.
- Attachments: PDFs and images go to Claude as document / image blocks; XLSX,
  CSV, TXT, DOCX, EML and Outlook MSG are turned into text here (no model needed).
- Privacy: never log the RFQ text, attachment contents or the key. Errors are
  logged by class / status only.
"""
from __future__ import annotations

import base64
import csv
import email
import email.policy
import io
import json
import logging
import os
from typing import Optional

from app.estimating.msg_reader import html_text, parse_msg

log = logging.getLogger("estimating.rfq")

MODEL = "claude-opus-5-5"
MAX_FILE_BYTES = 20 * 1024 * 1024      # per attachment
MAX_EMAIL_BYTES = 45 * 1024 * 1024     # a whole .msg / .eml with its attachments inside
PHOTO_SIDE = 1800                      # phone photos are shrunk to this before they're read
MAX_TOTAL_BYTES = 28 * 1024 * 1024     # request cap is 32 MB once base64'd text is added
MAX_TEXT_CHARS = 200_000               # pasted text / extracted spreadsheet text

IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
               ".gif": "image/gif", ".webp": "image/webp"}

YNU = ["yes", "no", "unknown"]
CATEGORIES = ["Teardrop Racking", "Bolted Racking", "Wire Decking", "Anchors",
              "Cantilever Racking", "High Density Storage", "Mezz and Pick Modules",
              "Rack Protection", "Safety Netting", "Shelving", "Miscellaneous",
              "Wire Guidance", "Other"]
WORK_TYPES = ["new_install", "removal", "relocation", "reconfiguration", "repair", "other"]
ENVIRONMENTS = ["ambient", "freezer", "blast_freezer", "unknown"]
PARTS = ["beam", "frame", "wire_deck", "anchor", "hardware", "other"]
ACTIONS = ["install", "remove", "reposition", "relocate", "unknown"]
QTY_BASIS = ["stated", "calculated", "not_stated"]
FRAME_ITEMS = {"upright assembly"}     # catalog rows only for frames that arrive in pieces
INLINE_IMAGE_MIN = 40_000              # smaller pictures inside an email body are signature logos


def claude_configured() -> bool:
    return bool((os.environ.get("ANTHROPIC_API_KEY") or "").strip())


# ── The fixed JSON shape Claude fills (structured output) ─────────────────────
def _s(desc):
    return {"type": "string", "description": desc}


def _enum(values, desc):
    return {"type": "string", "enum": values, "description": desc}


SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "properties": {
        "summary": _s("Two or three plain sentences: who is asking, what work, where, when."),
        "customer_company": _s("The company sending the RFQ (OPI's customer, often a rack dealer or GC). Empty if unknown."),
        "contact_name": _s("Person who sent the RFQ."),
        "contact_email": _s("Their email."),
        "contact_phone": _s("Their phone."),
        "contact_title": _s("Their job title."),
        "end_user": _s("The facility owner / end user, if different from the customer."),
        "project_title": _s("Short job name in OPI's style, e.g. 'Tesla - Houston TX - Rack Install'."),
        "site_address": _s("Street address of the job site."),
        "site_city": _s("Job site city."),
        "site_state": _s("Job site state as a 2-letter code."),
        "rfq_received_date": _s("Date the RFQ was sent, YYYY-MM-DD, or empty."),
        "bid_due_date": _s("Date the quote is due back, YYYY-MM-DD, or empty."),
        "requested_start_date": _s("Requested install start date, YYYY-MM-DD, or empty."),
        "requested_end_date": _s("Requested completion date, YYYY-MM-DD, or empty."),
        "work_types": {"type": "array", "items": {"type": "string", "enum": WORK_TYPES},
                       "description": "Kinds of work asked for."},
        "systems": {"type": "array", "items": {"type": "string", "enum": CATEGORIES},
                    "description": "Kinds of product in scope."},
        "areas": {
            "type": "array",
            "description": "Separate work areas that differ (a dry area and a freezer, two buildings). One entry when it's all one area.",
            "items": {
                "type": "object", "additionalProperties": False,
                "properties": {
                    "name": _s("Short name, e.g. 'Main distribution area' or 'Freezer'."),
                    "environment": _enum(ENVIRONMENTS, "freezer = a cooler or freezer from 20 to 45F, blast_freezer = colder than 20F, ambient otherwise."),
                },
                "required": ["name", "environment"],
            },
        },
        "scope_items": {
            "type": "array",
            "description": "Bill-of-materials lines, one per product line, per area and per action.",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "productivity_item_id": {"type": "integer", "description": "Catalog id that matches this line, or 0 if no catalog item matches."},
                    "category": {"type": "string", "enum": CATEGORIES},
                    "description": _s("The line as written in the RFQ/BOM, e.g. '96in x 4in step beams'."),
                    "area": _s("Name of the area this line belongs to, exactly as in `areas`."),
                    "part": _enum(PARTS, "What the line is. Uprights and frames are 'frame'; shims, bolts, clips, pins and tags with no labor item are 'hardware'."),
                    "action": _enum(ACTIONS, "What OPI does with it."),
                    "optional": {"type": "boolean", "description": "True only when the RFQ asks for it as an option or alternate, priced apart from the main work."},
                    "option_name": _s("Short name of the option, or empty."),
                    "option_type": _enum(["add_on", "instead", "none"], "add_on = extra work on top of the main job; instead = another way of doing the whole job, priced on its own; none when not optional."),
                    "quantity": {"type": "number", "description": "Pieces, counted in the catalog item's unit. 0 if it can't be known."},
                    "quantity_basis": _enum(QTY_BASIS, "stated = the RFQ gives the count; calculated = worked out from other numbers in the RFQ."),
                    "quantity_note": _s("For calculated counts, the arithmetic in one short line. Otherwise empty."),
                    "assumption": _s("When the size or count wasn't given and you used OPI's usual one, say so in a few words, e.g. 'face height not given, used 4-5 in'. Otherwise empty."),
                    "opi_supplies": {"type": "boolean", "description": "True only when the RFQ asks OPI to supply this material."},
                    "unit": _s("Unit as stated (each, pairs, bays, SF, LF ...)."),
                    "confidence": {"type": "string", "enum": ["high", "medium", "low"]},
                },
                "required": ["productivity_item_id", "category", "description", "area", "part", "action", "optional",
                             "option_name", "option_type", "quantity", "quantity_basis", "quantity_note", "assumption", "opi_supplies", "unit", "confidence"],
            },
        },
        "pricing_basis": _enum(["fixed", "budgetary", "day_rate", "unknown"], "Day rate only when the customer asks for a daily price or a crew by the day."),
        "rack_type": _enum(["teardrop", "bolted", "unknown"], "Teardrop = roll-formed, boltless. Bolted = structural steel. Unknown unless the RFQ or a drawing shows it."),
        "frames_arrive": _enum(["assembled", "knocked_down", "unknown"], "knocked_down only when the RFQ says frames ship unassembled or asks OPI to assemble them."),
        "haul_off": _enum(YNU, "Does OPI remove, scrap or dispose of material off site?"),
        "rack_height_over_25ft": _enum(YNU, "Is the racking taller than 25 ft (300 in)?"),
        "multi_level_or_mezzanine": _enum(YNU, "Multi-level pick module, catwalk or mezzanine in scope?"),
        "union_site": _enum(YNU, "Union labor required on site?"),
        "prevailing_wage": _enum(YNU, "Prevailing wage / certified payroll required?"),
        "seismic_requirements": _enum(YNU, "Seismic design, calcs or special anchoring mentioned?"),
        "permits_required": _enum(YNU, "Building / rack permits mentioned as OPI's responsibility?"),
        "customer_supplies_anchors": _enum(YNU, "Does the customer supply the anchors?"),
        "customer_supplies_lifts": _enum(YNU, "Does the customer supply lifts / forklifts?"),
        "night_or_weekend_work": _enum(YNU, "Night, weekend or off-shift work required?"),
        "occupied_facility": _enum(YNU, "Working in a live / operating facility?"),
        "drawings_provided": _enum(YNU, "Layout drawings or a BOM were provided?"),
        "environment": _enum(ENVIRONMENTS, "The main area's temperature. Freezer 20-32F, blast freezer -20 to 20F."),
        "equipment_power": _enum(["electric", "propane", "unknown"], "Lift power the site allows."),
        "materials_supplied_by": _enum(["customer", "opi", "mixed", "unknown"], "Who supplies the rack material."),
        "wire_guidance_linear_feet": {"type": "number", "description": "Wire guidance linear feet if in scope, else 0."},
        "special_requirements": {"type": "array", "items": {"type": "string"},
                                 "description": "Site rules, safety, insurance, schedule constraints, anything unusual."},
        "missing_info_questions": {"type": "array", "items": {"type": "string"},
                                   "description": "Questions OPI should ask the customer before pricing."},
    },
}
SCHEMA["required"] = list(SCHEMA["properties"].keys())


def _system_prompt(catalog: list[dict]) -> str:
    lines = [f"{c['id']}\t{c['category']}\t{c['item_name']}\t{c.get('unit') or 'each/day'}" for c in catalog]
    return (
        "You read requests for quote (RFQs) for OnPoint Installers (OPI), a contractor that installs, "
        "removes and relocates warehouse pallet racking, wire decking, shelving, mezzanines and rack protection. "
        "OPI's customer is usually a rack dealer or general contractor; the facility owner is the end user. "
        "The rack material is normally supplied by the customer; OPI quotes the labor, lifts and travel.\n\n"
        "The email may have been forwarded inside OPI (addresses at onpointinstallers.com). The customer is the "
        "outside sender; ignore OPI's own signatures and boilerplate.\n\n"
        "Fill the JSON fields from what the RFQ and its attachments actually say. Do not guess: use an empty "
        "string, 'unknown', 0 or an empty list when something is not stated. Dates as YYYY-MM-DD. "
        "Put the questions an estimator should ask the customer (missing quantities, dates, site conditions, "
        "who supplies anchors or lifts) in missing_info_questions.\n\n"
        "For scope_items, match each bill-of-materials line to the OPI productivity catalog below and give its id "
        "(0 when nothing fits). Beams match on length (L) and face height (T); wire decks on depth (D) and width (T); "
        "anchors on diameter (T) and length (L). Teardrop (roll-formed) and bolted (structural) beams are different "
        "categories. Quantity is the piece count in the catalog unit (beams and decks are counted each; "
        "beam pairs count as 2). Mark a line low confidence when the match or the count is uncertain.\n"
        "- Work counts out when the RFQ gives enough to do it (bays x levels x 2 beams, feet of row / (beam length + 3 in of upright) to the nearest whole bay, "
        "feet of decking / deck width, 'the same again in the freezer'), set quantity_basis to 'calculated' and show "
        "the arithmetic in quantity_note. A usual bay has 2 decks per beam level when beams are 8 to 12 ft long. "
        "If a needed number is missing, leave 0 and 'not_stated'.\n"
        "- When areas differ in temperature or building, list each in `areas` and give every line its own area; "
        "repeat the lines when an area is described as identical to another. But when it's a small job with only a few "
        "pieces in each temperature, use one area at the coldest temperature involved.\n"
        "- Uprights/frames: record them with part 'frame' and the count, but id 0. They normally arrive already "
        "assembled and OPI prices no separate labor for them. Use the Upright Assembly item only when the RFQ says "
        "the frames arrive knocked down or asks OPI to assemble them, including as an option.\n"
        "- When a size isn't given, use what OPI's estimators usually assume, still give the catalog id, and say so in "
        "`assumption`: teardrop rack unless the RFQ says structural, bolted or C-channel; beam face height 4\"-5\"; beam "
        "length 96\"; wire decks as deep as the frames and half the beam length wide; frame anchors 1/2\" x 5-1/2\"; anchors "
        "for guards, column and post protectors 3/4\" x 4-1/2\". When the RFQ clearly includes anchors but gives no count, "
        "use 2 per frame for teardrop and 4 for structural, basis 'calculated', and say so in `assumption`. When a teardown "
        "or beam move gives pallet positions only, work the beams out from them.\n"
        "- Never leave a beam, deck, anchor or spacer line without a catalog id just because a size is missing. Leave id 0 "
        "only when no catalog item is that kind of product.\n"
        "- Shims, bolts, sign clips, safety pins and similar small parts are part 'hardware', id 0, unless the catalog "
        "has an item for them.\n"
        "- Two separate quotes asked for in one email are separate areas, not options.\n"
        "- A line the RFQ calls an option, alternate or add-on has optional true, so it stays out of the base price. "
        "When two ways of doing the job are asked for, the first is the base and the second is the option.\n"
        "- Beams removed and beams re-set at new heights are separate lines (action remove / reposition).\n"
        "- Material that comes down and goes back up somewhere else needs two lines each: one to remove, one to "
        "install. Anchors go only on the install side.\n"
        "- In a teardown, frames are counted but never priced, and wire decks and row spacers get their own lines.\n"
        "- A cooler (33 to 45F) counts as 'freezer'; anything at or below 20F is 'blast_freezer'.\n\n"
        "OPI productivity catalog (id, category, item, unit):\n" + "\n".join(lines)
    )


# ── Attachments → content blocks ─────────────────────────────────────────────
def _ext(name: str) -> str:
    name = (name or "").lower()
    return name[name.rfind("."):] if "." in name else ""


def _xlsx_text(data: bytes) -> str:
    from openpyxl import load_workbook
    wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    out, cells = [], 0
    for ws in wb.worksheets:
        out.append(f"## Sheet: {ws.title}")
        for row in ws.iter_rows(values_only=True):
            vals = ["" if v is None else str(v) for v in row]
            if any(v.strip() for v in vals):
                out.append("\t".join(vals).rstrip())
                cells += len(vals)
            if cells > 60_000:
                out.append("[spreadsheet truncated: too many cells]")
                return "\n".join(out)
    return "\n".join(out)


def _csv_text(data: bytes) -> str:
    txt = data.decode("utf-8", errors="replace")
    return "\n".join("\t".join(r) for r in csv.reader(io.StringIO(txt)))


def _docx_text(data: bytes) -> str:
    import mammoth
    return mammoth.extract_raw_text(io.BytesIO(data)).value or ""


def _heic_to_jpeg(data: bytes) -> Optional[bytes]:
    try:
        import pillow_heif
        from PIL import Image
        pillow_heif.register_heif_opener()
        img = Image.open(io.BytesIO(data)).convert("RGB")
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=85)
        return buf.getvalue()
    except Exception:  # noqa: BLE001 — unreadable image is just skipped
        return None


def _shrink(data: bytes, ext: str) -> tuple[bytes, str]:
    """A big phone photo as a smaller JPEG; anything already small, or unreadable, as it is."""
    if len(data) < 1_500_000:
        return data, ext
    try:
        from PIL import Image, ImageOps
        img = ImageOps.exif_transpose(Image.open(io.BytesIO(data)))
        img.thumbnail((PHOTO_SIDE, PHOTO_SIDE))
        buf = io.BytesIO()
        img.convert("RGB").save(buf, format="JPEG", quality=85)
        return (buf.getvalue(), ".jpg") if buf.tell() < len(data) else (data, ext)
    except Exception:  # noqa: BLE001 - send the original
        return data, ext


def read_email(name: str, data: bytes) -> dict:
    """An .eml or Outlook .msg as {from, to, cc, date, subject, body, attachments}."""
    if _ext(name) == ".msg":
        return parse_msg(data)
    msg = email.message_from_bytes(data, policy=email.policy.default)
    body = msg.get_body(preferencelist=("plain", "html"))
    txt = body.get_content() if body else ""
    if body and body.get_content_type() == "text/html":
        txt = html_text(txt)
    atts = []
    for part in msg.walk():
        fn = part.get_filename()
        if part.is_multipart() or not fn:
            continue
        payload = part.get_payload(decode=True) or b""
        if payload:
            atts.append({"name": fn, "data": payload, "inline": bool(part.get("Content-ID"))})
    return {"from": msg.get("From", ""), "to": msg.get("To", ""), "cc": msg.get("Cc", ""),
            "date": msg.get("Date", ""), "subject": msg.get("Subject", ""), "body": txt, "attachments": atts}


def is_logo(att: dict) -> bool:
    """A signature logo rather than something the customer attached."""
    return _ext(att["name"]) in IMAGE_TYPES and att.get("inline") and len(att.get("data") or b"") < INLINE_IMAGE_MIN


def _email_blocks(label: str, m: dict, depth: int) -> list[dict]:
    head = "\n".join(f"{k}: {m.get(k.lower(), '')}" for k in ("From", "To", "Cc", "Date", "Subject"))
    blocks = [{"type": "text", "text": f"{label} (email)\n{head}\n\n{(m.get('body') or '')[:MAX_TEXT_CHARS]}"}]
    seen = set()
    for a in m.get("attachments") or []:
        if a.get("message"):
            blocks.extend(_email_blocks(f"Attachment: {a['name']}", a["message"], depth + 1))
            continue
        data = a.get("data") or b""
        if is_logo(a) or not data or len(data) > MAX_FILE_BYTES or hash(data) in seen:
            continue
        seen.add(hash(data))
        inner, _ = file_blocks(a["name"], data, depth + 1)
        blocks.extend(inner)
    return blocks


def file_blocks(name: str, data: bytes, depth: int = 0) -> tuple[list[dict], Optional[str]]:
    """Content blocks for one attachment, and a skip reason when it can't be read."""
    ext = _ext(name)
    label = f"Attachment: {name}"
    if ext == ".pdf":
        return ([{"type": "document",
                  "source": {"type": "base64", "media_type": "application/pdf",
                             "data": base64.standard_b64encode(data).decode("ascii")},
                  "title": name[:200]}], None)
    if ext in IMAGE_TYPES:
        data, ext = _shrink(data, ext)
        return ([{"type": "text", "text": label},
                 {"type": "image", "source": {"type": "base64", "media_type": IMAGE_TYPES[ext],
                                              "data": base64.standard_b64encode(data).decode("ascii")}}], None)
    if ext in (".heic", ".heif"):
        jpg = _heic_to_jpeg(data)
        if not jpg:
            return [], "couldn't open the photo"
        return ([{"type": "text", "text": label},
                 {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg",
                                              "data": base64.standard_b64encode(jpg).decode("ascii")}}], None)
    try:
        if ext in (".xlsx", ".xlsm"):
            txt = _xlsx_text(data)
        elif ext == ".csv":
            txt = _csv_text(data)
        elif ext in (".txt", ".md"):
            txt = data.decode("utf-8", errors="replace")
        elif ext == ".docx":
            txt = _docx_text(data)
        elif ext in (".eml", ".msg") and depth == 0:
            return _email_blocks(label, read_email(name, data), depth), None
        else:
            return [], "file type not supported (use PDF, Excel, Word, CSV, text, an email or a photo)"
    except Exception:  # noqa: BLE001
        return [], "couldn't read the file"
    txt = (txt or "").strip()
    if not txt:
        return [], "no text found"
    return [{"type": "text", "text": f"{label}\n{txt[:MAX_TEXT_CHARS]}"}], None


# ── Result normalising (also used by tests with a stubbed reply) ──────────────
def _str(v, n=500):
    return str(v).strip()[:n] if isinstance(v, (str, int, float)) and str(v).strip() else ""


def _date(v):
    s = _str(v, 10)
    if len(s) == 10 and s[4] == "-" and s[7] == "-" and s.replace("-", "").isdigit():
        return s
    return ""


def _pick(v, allowed, default):
    return v if v in allowed else default


def normalize(raw: dict, catalog_ids: set[int], frame_ids: frozenset | set = frozenset()) -> dict:
    """Coerce Claude's JSON into the exact shape the UI reads. Unknown ids → 0.
    `frame_ids`: catalog rows for assembling frames; kept only when frames arrive in pieces."""
    raw = raw if isinstance(raw, dict) else {}
    out = {k: _str(raw.get(k)) for k in (
        "summary", "customer_company", "contact_name", "contact_email", "contact_phone",
        "contact_title", "end_user", "project_title", "site_address", "site_city")}
    out["summary"] = _str(raw.get("summary"), 2000)
    st = _str(raw.get("site_state"), 2).upper()
    out["site_state"] = st if len(st) == 2 and st.isalpha() else ""
    for k in ("rfq_received_date", "bid_due_date", "requested_start_date", "requested_end_date"):
        out[k] = _date(raw.get(k))
    out["work_types"] = [w for w in (raw.get("work_types") or []) if w in WORK_TYPES][:6]
    out["systems"] = [c for c in (raw.get("systems") or []) if c in CATEGORIES][:13]
    out["frames_arrive"] = _pick(raw.get("frames_arrive"), ["assembled", "knocked_down", "unknown"], "unknown")
    out["pricing_basis"] = _pick(raw.get("pricing_basis"), ["fixed", "budgetary", "day_rate", "unknown"], "unknown")
    out["rack_type"] = _pick(raw.get("rack_type"), ["teardrop", "bolted", "unknown"], "unknown")
    areas = []
    for a in (raw.get("areas") or [])[:6]:
        nm = _str(a.get("name") if isinstance(a, dict) else "", 60)
        if nm and nm.lower() not in {x["name"].lower() for x in areas}:
            areas.append({"name": nm, "environment": _pick(a.get("environment"), ENVIRONMENTS, "unknown")})
    out["areas"] = areas
    by_name = {a["name"].lower(): a["name"] for a in areas}
    items = []
    for it in (raw.get("scope_items") or [])[:80]:
        if not isinstance(it, dict):
            continue
        try:
            pid = int(it.get("productivity_item_id") or 0)
        except (TypeError, ValueError):
            pid = 0
        try:
            qty = float(it.get("quantity") or 0)
        except (TypeError, ValueError):
            qty = 0.0
        part = _pick(it.get("part"), PARTS, "other")
        if pid in frame_ids:
            part = "frame"
        asked = out["frames_arrive"] == "knocked_down" or it.get("optional") is True
        if part == "frame" and (not asked or it.get("action") == "remove"):
            pid = 0                                # no labor line unless OPI assembles them
        items.append({
            "area": by_name.get(_str(it.get("area"), 60).lower(), areas[0]["name"] if areas else ""),
            "part": part,
            "action": _pick(it.get("action"), ACTIONS, "unknown"),
            "optional": it.get("optional") is True,
            "option_name": _str(it.get("option_name"), 60),
            "option_type": _pick(it.get("option_type"), ["add_on", "instead", "none"], "add_on" if it.get("optional") is True else "none"),
            "quantity_basis": _pick(it.get("quantity_basis"), QTY_BASIS, "not_stated" if not qty else "stated"),
            "quantity_note": _str(it.get("quantity_note"), 200),
            "assumption": _str(it.get("assumption"), 160),
            "opi_supplies": it.get("opi_supplies") is True,
            "productivity_item_id": pid if pid in catalog_ids else 0,
            "category": _pick(it.get("category"), CATEGORIES, "Other"),
            "description": _str(it.get("description"), 300),
            "quantity": max(0.0, round(qty, 3)),
            "unit": _str(it.get("unit"), 40),
            "confidence": _pick(it.get("confidence"), ["high", "medium", "low"], "low"),
        })
    out["scope_items"] = items
    for k in ("rack_height_over_25ft", "multi_level_or_mezzanine", "union_site", "prevailing_wage",
              "seismic_requirements", "permits_required", "customer_supplies_anchors",
              "customer_supplies_lifts", "night_or_weekend_work", "occupied_facility", "drawings_provided",
              "haul_off"):
        out[k] = _pick(raw.get(k), YNU, "unknown")
    out["environment"] = _pick(raw.get("environment"), ENVIRONMENTS, "unknown")
    out["equipment_power"] = _pick(raw.get("equipment_power"), ["electric", "propane", "unknown"], "unknown")
    out["materials_supplied_by"] = _pick(raw.get("materials_supplied_by"), ["customer", "opi", "mixed", "unknown"], "unknown")
    try:
        out["wire_guidance_linear_feet"] = max(0.0, float(raw.get("wire_guidance_linear_feet") or 0))
    except (TypeError, ValueError):
        out["wire_guidance_linear_feet"] = 0.0
    out["special_requirements"] = [_str(s, 300) for s in (raw.get("special_requirements") or []) if _str(s)][:20]
    out["missing_info_questions"] = [_str(s, 300) for s in (raw.get("missing_info_questions") or []) if _str(s)][:12]
    return out


def parse_message(message, catalog_ids: set[int], frame_ids: frozenset | set = frozenset()) -> dict:
    """Turn a Messages API reply into {ok, fields | reason, message}."""
    stop = getattr(message, "stop_reason", None)
    if stop == "refusal":
        return {"ok": False, "reason": "refused",
                "message": "Claude declined to read this one. Type the values instead."}
    if stop == "max_tokens":
        return {"ok": False, "reason": "too_long",
                "message": "The RFQ was too long to read in one go. Type the values, or send fewer attachments."}
    text_block = next((b for b in (getattr(message, "content", None) or [])
                       if getattr(b, "type", None) == "text"), None)
    if text_block is None:
        return {"ok": False, "reason": "error", "message": "Claude didn't return any values. Type them instead."}
    try:
        raw = json.loads(text_block.text)
    except (TypeError, ValueError):
        return {"ok": False, "reason": "error", "message": "Claude's reply couldn't be read. Type the values instead."}
    usage = getattr(message, "usage", None)
    return {"ok": True, "fields": normalize(raw, catalog_ids, frame_ids), "model": getattr(message, "model", MODEL),
            "usage": {"input_tokens": getattr(usage, "input_tokens", None),
                      "output_tokens": getattr(usage, "output_tokens", None)}}


# ── The call ─────────────────────────────────────────────────────────────────
def _client():
    import anthropic
    return anthropic.Anthropic(api_key=os.environ["ANTHROPIC_API_KEY"].strip(), timeout=180.0, max_retries=2)


def _came_back_empty(f: dict) -> bool:
    """A summary but nothing filled in: the reply stopped short, not an empty RFQ."""
    return bool(f["summary"]) and not (f["scope_items"] or f["contact_name"] or f["customer_company"] or f["work_types"])


def read_rfq(text: str, files: list[tuple[str, bytes]], catalog: list[dict], client=None) -> dict:
    """text: pasted email; files: [(filename, bytes)]; catalog: productivity_rates rows.
    `client` lets tests pass a stub with .beta.messages.create()."""
    text = (text or "").strip()
    if not text and not files:
        return {"ok": False, "reason": "no_input", "message": "Paste the RFQ email or add a file first."}
    if client is None and not claude_configured():
        return {"ok": False, "reason": "not_configured",
                "message": "Reading RFQs with Claude isn't set up on this server yet. Type the values instead."}

    blocks, skipped, total = [], [], 0
    for name, data in files:
        if len(data) > (MAX_EMAIL_BYTES if _ext(name) in (".msg", ".eml") else MAX_FILE_BYTES):
            skipped.append({"name": name, "reason": "too large"})
            continue
        b, why = file_blocks(name, data)
        # What counts is what's sent on: photos are shrunk and an email's logos dropped.
        room = []
        for x in b:
            size = len((x.get("source") or {}).get("data") or x.get("text") or "") * 3 // 4
            if total + size > MAX_TOTAL_BYTES:
                skipped.append({"name": f"part of {name}", "reason": "too large"})
                continue
            total += size
            room.append(x)
        b = room
        if why:
            skipped.append({"name": name, "reason": why})
        blocks.extend(b)
    if text:
        blocks.append({"type": "text", "text": "RFQ email / notes:\n" + text[:MAX_TEXT_CHARS]})
    if not blocks:
        return {"ok": False, "reason": "no_input", "skipped": skipped,
                "message": "None of the files could be read. Paste the email text or type the values."}
    blocks.append({"type": "text", "text": "Fill in the RFQ fields from the material above."})

    import anthropic
    client = client or _client()

    def ask():
        return client.beta.messages.create(
            model=MODEL,
            max_tokens=20000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            system=[{"type": "text", "text": _system_prompt(catalog), "cache_control": {"type": "ephemeral"}}],
            output_config={"effort": "medium", "format": {"type": "json_schema", "schema": SCHEMA}},
            messages=[{"role": "user", "content": blocks}],
        )

    ids = {int(c["id"]) for c in catalog}
    frame_ids = {int(c["id"]) for c in catalog if (c["item_name"] or "").strip().lower() in FRAME_ITEMS}
    try:
        result = parse_message(ask(), ids, frame_ids)
        if result["ok"] and _came_back_empty(result["fields"]):
            log.warning("read_rfq came back nearly empty; asking once more")
            again = parse_message(ask(), ids, frame_ids)
            if again["ok"]:
                result = again
    except anthropic.BadRequestError as e:
        log.warning("read_rfq bad request status=%s", getattr(e, "status_code", None))
        return {"ok": False, "reason": "error", "skipped": skipped,
                "message": "Claude couldn't take these files (too big or an unsupported format). Type the values instead."}
    except anthropic.AuthenticationError:
        log.warning("read_rfq authentication failed (check ANTHROPIC_API_KEY)")
        return {"ok": False, "reason": "not_configured", "skipped": skipped,
                "message": "The Claude key on this server isn't working. Type the values instead."}
    except anthropic.RateLimitError:
        log.warning("read_rfq rate limited")
        return {"ok": False, "reason": "busy", "skipped": skipped,
                "message": "Claude is busy right now. Try again in a minute, or type the values."}
    except anthropic.APIStatusError as e:
        log.warning("read_rfq api error status=%s", getattr(e, "status_code", None))
        return {"ok": False, "reason": "error", "skipped": skipped,
                "message": "Claude had a problem reading this. Try again, or type the values."}
    except anthropic.APIConnectionError:
        log.warning("read_rfq connection error")
        return {"ok": False, "reason": "error", "skipped": skipped,
                "message": "Couldn't reach Claude. Try again, or type the values."}
    result["skipped"] = skipped
    return result
