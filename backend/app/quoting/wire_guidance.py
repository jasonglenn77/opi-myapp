"""
Wire guidance rows worked out from the linear feet, the way the quoting workbook does
(BASE tab, read from the live template 2026-12-30):

  E216/F216  Wire & Epoxy          linear feet x $0.70
  D222       Wire / Cutting        linear feet at the Wire Guidance rate (labor days)
  D26/E26    how long the scrubber and saw are rented: up to 1,500 ft a day, 3,000 ft two
             days, 10,500 ft a week, 21,000 ft two weeks, then months (feet / 1,500 / 28)
  D235       Floor Scrubber        that many x scrubbers per scope, at the lift power's rate
  D231       Floor Saw w/ Blades   that many x saws per scope (0 unless asked for)
  F250       Slurry Tank           one for every 5,000 ft, $600 each

Management travel needs no row: the engine already takes its share of the wire materials
and labor (G34). It shows under Installation when there's rack labor on the same tab, and
under Wire Guidance only when there isn't (S6 / S18).

Each row remembers what it was set to in `notes` ("auto:wg_wire:5900"). While its value
still matches, it follows the feet; once someone types their own, it's left alone.
"""
import math
import re

from sqlalchemy import text

WIRE_PER_FOOT = 0.70
SLURRY_FEET = 5000
SLURRY_EACH = 600
FIELDS = {"wire_guidance_linear_footage", "scrubbers_per_wire_scope", "saws_per_wire_scope"}


def rental_term(feet: float) -> tuple:
    """(how many, 'day' | 'week' | 'month') the wire guidance equipment is rented (D26, E26)."""
    if feet <= 0:
        return 0, None
    if feet < 3001:
        return (1 if feet < 1501 else 2), "day"
    if feet < 21001:
        return (1 if feet < 10501 else 2), "week"
    return math.ceil(feet / 1500 / 28), "month"


def _g(v) -> str:
    return f"{float(v or 0):.3f}".rstrip("0").rstrip(".") or "0"


def sync(conn, set_id: int) -> int:
    """Bring one tab's wire guidance rows in line with its linear feet. Returns how many
    rows changed. Does nothing on a sent (locked) quote."""
    from app.quoting.routes import MetricLineWrite, _compute_line_totals
    s = conn.execute(text("""
        SELECT s.*, e.locked, e.equipment_requirement, e.rent_wire_guidance_equipment
        FROM quote_metric_sets s JOIN estimates e ON e.id = s.estimate_id WHERE s.id = :i"""), {"i": set_id}).mappings().first()
    if not s or s["locked"] or s["kind"] == "project_rentals":
        return 0
    feet = float(s["wire_guidance_linear_footage"] or 0)
    many, period = rental_term(feet)
    if str(s["rent_wire_guidance_equipment"] or "Yes").lower() == "no":
        many = 0
    labor = conn.execute(text("SELECT id FROM productivity_rates WHERE category = 'Wire Guidance' ORDER BY sort_order, id LIMIT 1")).scalar()

    def rate(kind, power=None):
        return conn.execute(text("""SELECT id FROM rental_rates WHERE equipment_type = :k AND duration = :d
            AND (:p IS NULL OR power_source = :p) ORDER BY id LIMIT 1"""), {"k": kind, "d": period, "p": power}).scalar() if period else None

    scrub, saw = float(s["scrubbers_per_wire_scope"] if s["scrubbers_per_wire_scope"] is not None else 1), float(s["saws_per_wire_scope"] or 0)
    power = "Electric" if str(s["equipment_requirement"] or "").lower().startswith("electric") else "LP (Liquid Propane)"
    # (key, section, kind, label, quantity, price, rate id, finds a row that's already there)
    want = [
        ("wg_wire", "materials_wire_guidance", "free_form", "Wire & Epoxy (linear feet)", feet, WIRE_PER_FOOT, None, r"wire|epoxy"),
        ("wg_labor", "wire_guidance_contract_labor", "productivity", None, feet, None, labor, None),
        ("wg_scrub", "rentals_wire_guidance", "rental", "Floor Scrubber", many * scrub, None, rate("Floor Scrubber", power), r"scrubber"),
        ("wg_saw", "rentals_wire_guidance", "rental", "Floor Saw w/ Blades", many * saw, None, rate("Floor Saw w/ Blades"), r"saw"),
        ("wg_slurry", "wire_guidance_additional", "free_form", "Slurry Tank", math.ceil(feet / SLURRY_FEET), SLURRY_EACH, None, r"slurry"),
    ]
    have = [dict(r) for r in conn.execute(text("""
        SELECT l.*, rr.equipment_type FROM quote_metric_lines l LEFT JOIN rental_rates rr ON rr.id = l.rental_rate_id
        WHERE l.metric_set_id = :s AND l.section_code IN ('materials_wire_guidance', 'wire_guidance_contract_labor',
              'rentals_wire_guidance', 'wire_guidance_additional') ORDER BY l.sort_order, l.id"""), {"s": set_id}).mappings()]
    changed = 0
    for key, section, kind, label, qty, price, rate_id, looks in want:
        rows = [r for r in have if r["section_code"] == section]
        row = next((r for r in rows if str(r["notes"] or "").startswith(f"auto:{key}")), None)
        if row is not None:
            was = str(row["notes"]).split(":")[2:]                    # quantity it was last set to
            if was and _g(row["qty"]) != was[0]:
                continue                                              # someone typed their own
            if kind == "free_form" and row["unit_price"] is not None:
                price = float(row["unit_price"])                      # a changed price stays
        else:
            mine = [r for r in rows if (looks is None and r["productivity_rate_id"] == rate_id and r["custom_std_per_day"] is None)
                    or (looks and re.search(looks, f"{r['label'] or ''} {r['equipment_type'] or ''}", re.I))]
            # Labor is always the feet. For the rest, a row someone filled in is theirs.
            if any(float(r["qty"] or 0) and _g(r["qty"]) != _g(qty) for r in mine) and key != "wg_labor":
                continue
            row = mine[0] if mine else None
        if row is None and not qty:
            continue
        note = f"auto:{key}:{_g(qty)}"
        body = MetricLineWrite(metric_set_id=set_id, section_code=section, line_kind=kind, sort_order=(row or {}).get("sort_order") or 0,
                               productivity_rate_id=rate_id if kind == "productivity" else None,
                               rental_rate_id=(rate_id or (row or {}).get("rental_rate_id")) if kind == "rental" else None,
                               label=(row or {}).get("label") or label, qty=qty, unit_price=price, notes=note)
        ext, std, agg = _compute_line_totals(conn, body)
        if row and _g(row["qty"]) == _g(qty) and row["notes"] == note and _g(row["ext_cost"]) == _g(ext) and row["rental_rate_id"] == body.rental_rate_id:
            continue
        p = {**body.model_dump(), "ext_cost": ext, "std_total": std, "agg_total": agg}
        cols = ["section_code", "line_kind", "sort_order", "productivity_rate_id", "rental_rate_id", "label", "qty", "unit_price", "ext_cost", "std_total", "agg_total", "notes"]
        if row:
            conn.execute(text(f"UPDATE quote_metric_lines SET {', '.join(f'{c} = :{c}' for c in cols)} WHERE id = :id"), {**p, "id": row["id"]})
        else:
            conn.execute(text(f"INSERT INTO quote_metric_lines (metric_set_id, {', '.join(cols)}) VALUES (:metric_set_id, {', '.join(':' + c for c in cols)})"), p)
        changed += 1
    return changed


def sync_estimate(conn, estimate_id: int) -> int:
    ids = [r[0] for r in conn.execute(text("""
        SELECT s.id FROM quote_metric_sets s WHERE s.estimate_id = :e AND (s.wire_guidance_linear_footage > 0
           OR EXISTS (SELECT 1 FROM quote_metric_lines l WHERE l.metric_set_id = s.id AND l.notes LIKE 'auto:wg!_%' ESCAPE '!'))"""), {"e": estimate_id})]
    return sum(sync(conn, i) for i in ids)
