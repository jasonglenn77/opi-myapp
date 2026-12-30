// Estimating (new) — the questions the tool asks, step by step. Each one either
// changes the quote or goes on the list for the customer. Plain data so a new
// question is one entry here:
//
//   { id, step, required, park, when(c), ask, why, kind, options, get(c), save(c, v) }
//
//   when(c)   show it? (default: always)
//   ask, why  text, or (c) => text
//   kind      "choice" | "number" | "date" | "confirm" | "anchors" | "dayrate" | "haul"
//   options   [[value, label, note?]] or (c) => […]; for numbers these are quick picks
//   get(c)    the current answer; undefined / "" / null means not answered yet
//   save(c,v) make it so on the quote
//   park      false = the estimator has to answer it (no "Ask the customer")
//
// c = the context estimating.js builds in questionCtx(): f (session answers), row,
// sets, base, lines, drafts, r (priced quote), practice (what OPI's own past
// workbooks did, from /estimating/practice) and the actions (setF, patchEstimate,
// patchSet, …).

const n = (v) => Number(v) || 0;
const known = (v) => (v === "unknown" || v === "" || v == null ? undefined : v);
const YN = [["yes", "Yes"], ["no", "No"]];

const has = (c, k) => (c.f.work_types || []).includes(k);
export const removing = (c) => has(c, "removal") || has(c, "relocation");
export const installing = (c) => has(c, "new_install") || has(c, "relocation") || !(c.f.work_types || []).length;
const RACK = new Set(["teardrop_racking", "bolted_racking"]);
const beams = (c) => c.lines.some(l => RACK.has(l.section_code) && n(l.qty) > 0) || c.drafts.some(d => d.part === "beam");
const noLifts = (c) => c.f.lifts_by_customer === "yes" || c.f.lifts_by_customer === "none";
const racking = (c) => beams(c) || n(c.f.frame_count) > 0;
const allDays = (c) => (c.r ? c.r.laborDaysRack : 0);

export const QUESTIONS = [
  // ── Step 1 ────────────────────────────────────────────────────────────────
  { id: "pricing_basis", step: 1, required: true, kind: "choice",
    ask: "What kind of price do they want?",
    why: "A crew by the day is priced as days × a daily price, not from the parts list.",
    options: [["fixed", "Firm price"], ["budgetary", "Budget number"], ["day_rate", "Crew by the day"]],
    get: (c) => known(c.f.pricing_basis), save: (c, v) => c.setF("pricing_basis", v) },
  { id: "bid_due", step: 1, kind: "date",
    ask: "When is the quote due back?", why: "It shows on the Pipeline and in the checks.",
    get: (c) => c.f.bid_due_date, save: (c, v) => c.setF("bid_due_date", v) },

  // ── Step 2 ────────────────────────────────────────────────────────────────
  { id: "travel", step: 2, required: true, park: false, kind: "number", unit: "hours one way",
    ask: "How far does the crew travel, one way?",
    why: (c) => `${c.travelHint || "Over 1 hour uses the out-of-town labor rate and adds lodging and travel days, so this can move the price by thousands."} OPI counts drive time from Houston or Dallas, whichever is closer.`,
    options: [[0.5, "Local, under 1 h"], [3, "3 h"], [6, "6 h"], [8, "8 h"], [12, "12 h"]],
    get: (c) => c.f.travel_hrs ?? (c.existing ? c.row?.one_way_travel_hrs : undefined), save: (c, v) => c.setTravel(v) },
  { id: "labor_rules", step: 2, required: true, kind: "choice",
    ask: "Union labor or prevailing wage on this site?",
    why: "OPI's labor rates assume neither. If it's either one, check the labor cost with the office first.",
    options: [["none", "Neither"], ["union", "Union"], ["wage", "Prevailing wage"], ["both", "Both"]],
    get: (c) => { const u = known(c.f.union_site), w = known(c.f.prevailing_wage);
      if (u === "yes") return w === "yes" ? "both" : "union";
      if (w === "yes") return "wage";
      return u === "no" && w === "no" ? "none" : undefined; },
    save: (c, v) => { c.setF("union_site", v === "union" || v === "both" ? "yes" : "no"); c.setF("prevailing_wage", v === "wage" || v === "both" ? "yes" : "no"); } },
  { id: "occupied", step: 2, required: true, kind: "choice",
    ask: "Will the building be operating while we work?",
    why: "Working around product, traffic and other people slows the crew. It's one reason to raise the extra time on step 4.",
    options: YN, get: (c) => known(c.f.occupied), save: (c, v) => c.setF("occupied", v) },
  { id: "nights", step: 2, kind: "choice",
    ask: "Any night, weekend or restricted hours?", why: "The labor rates assume normal day shifts.",
    options: YN, get: (c) => known(c.f.night_weekend), save: (c, v) => c.setF("night_weekend", v) },

  // ── Step 3 ────────────────────────────────────────────────────────────────
  { id: "counts", step: 3, required: true, park: false, kind: "confirm",
    when: (c) => c.worked.length > 0,
    ask: (c) => `${c.worked.length === 1 ? "This count was" : `These ${c.worked.length} counts were`} worked out from the RFQ, not stated. ${c.worked.length === 1 ? "Is it" : "Are they"} right?`,
    why: "The math is shown for each one. Fix a wrong count in the table below, then confirm.",
    list: (c) => c.worked.map(w => `${w.area ? w.area + ": " : ""}${w.description}: ${w.quantity_note || w.quantity}`),
    options: [["yes", "They're right"]],
    get: (c) => c.f.counts_ok, save: (c, v) => c.setF("counts_ok", v) },
  { id: "assumed", step: 3, required: true, kind: "confirm", when: (c) => c.assumed.length > 0,
    ask: (c) => `${c.assumed.length === 1 ? "One size or count wasn't" : `${c.assumed.length} sizes or counts weren't`} in the RFQ, so I used what OPI usually assumes. OK?`,
    why: "Change any that are wrong in the table below. The PDF should say what we assumed.",
    list: (c) => c.assumed.map(w => `${w.area ? w.area + ": " : ""}${w.description}: ${w.assumption}`),
    options: [["yes", "Those are fine"]],
    get: (c) => c.f.assumed_ok, save: (c, v) => c.setF("assumed_ok", v) },
  { id: "no_rate", step: 3, required: true, park: false, kind: "choice", when: (c) => c.scoped && !c.lines.some(l => n(l.qty) > 0),
    ask: "Nothing here matches OPI's rate list. How do you want to price it?",
    why: "Cabinets, odd shelving, part swaps and other one-off work have no standard rate. OPI usually sells them as a crew by the day.",
    options: [["day_rate", "Crew by the day"], ["hand", "I'll type the labor days"]],
    get: (c) => c.f.no_rate, save: (c, v) => { c.setF("no_rate", v); if (v === "day_rate") c.setF("pricing_basis", "day_rate"); } },
  { id: "drafts", step: 3, required: true, park: false, kind: "jump",
    when: (c) => c.drafts.length > 0,
    ask: (c) => `${c.drafts.length} scope line${c.drafts.length === 1 ? " isn't" : "s aren't"} in the price yet`,
    why: "Pick the item and the count for each, or remove it. Until then its labor is missing.",
    target: "tr[data-draft]", get: () => undefined },
  { id: "rack_type", step: 3, required: true, kind: "choice", when: beams,
    ask: "Is the rack teardrop or bolted?",
    why: "Bolted (structural) beams go in about 25% slower, so they need more days.",
    options: [["teardrop", "Teardrop (roll-formed)"], ["bolted", "Bolted (structural)"]],
    get: (c) => known(c.f.rack_type), save: (c, v) => c.setRackType(v) },
  { id: "frames", step: 3, required: true, kind: "choice",
    when: (c) => installing(c) && racking(c),
    ask: "How do the frames arrive?",
    why: "OPI's quotes assume frames show up assembled, with no labor for them. If our crew builds them, that's about 100 a day.",
    options: [["assembled", "Already assembled"], ["knocked_down", "Our crew assembles them"]],
    get: (c) => known(c.f.frames_arrive), save: (c, v) => c.setFrames(v) },
  { id: "frame_count", step: 3, required: true, kind: "number", unit: "frames",
    when: (c) => c.f.frames_arrive === "knocked_down" && !c.lines.some(c.isFrameLine),
    ask: "How many frames do we assemble?", why: "Adds the assembly labor to the scope.",
    get: () => undefined, save: (c, v) => c.setFrames("knocked_down", n(v)) },
  { id: "anchors", step: 3, required: true, kind: "anchors",
    when: (c) => installing(c) && racking(c) && !c.lines.some(l => l.section_code === "anchors" && n(l.qty) > 0) || c.f.anchor_scope === "yes",
    ask: "Which anchors do we install, and how many?",
    why: (c) => `When the customer doesn't say, OPI quotes 1/2" x 5-1/2" and says so on the PDF.${n(c.f.frame_count) ? ` ${n(c.f.frame_count)} frames is ${n(c.f.frame_count) * 2} anchors at 2 a frame (light teardrop) or ${n(c.f.frame_count) * 4} at 4.` : " Count 2 a frame for light teardrop, 4 for heavier rack, 8 for seismic."}`,
    get: (c) => (c.f.anchor_scope === "none" ? "Not in our scope"
      : c.lines.some(l => l.section_code === "anchors" && n(l.qty) > 0) ? c.lines.filter(l => l.section_code === "anchors" && n(l.qty) > 0).map(l => `${n(l.qty).toLocaleString("en-US")} × ${c.itemOf(l)?.item_name || "anchors"}`).join(", ") : undefined),
    save: (c, v) => c.setAnchors(v) },
  { id: "anchor_supply", step: 3, kind: "choice",
    when: (c) => c.lines.some(l => l.section_code === "anchors" && n(l.qty) > 0),
    ask: "Who supplies the anchors?", why: "If it's us, they're added under Materials at a cost that sells for OPI's usual price: about $1.75 each for 1/2\", $2.85 for 5/8\" and $3.50 for 3/4\".",
    options: [["yes", "The customer"], ["no", "OPI"]],
    get: (c) => known(c.f.anchors_by_customer), save: (c, v) => c.setAnchorSupply(v) },
  { id: "old_anchors", step: 3, required: true, kind: "choice", when: removing,
    ask: "What happens to the old floor anchors?",
    why: "OPI's teardown quotes say anchors are cut or pounded flush, with no separate charge. Filling the holes with epoxy is priced as its own line.",
    options: [["cut", "Cut or pound flush"], ["leave", "Leave them"], ["fill", "Fill the holes with epoxy"]],
    get: (c) => known(c.f.old_anchors), save: (c, v) => c.setOldAnchors(v) },
  { id: "haul", step: 3, required: true, kind: "haul", when: removing,
    ask: "Where does the material go once it's down?",
    why: "Customers usually arrange the trucks. When OPI hauls, it charges $750 to $1,000 a load, which is about $630 of cost at the 30% rental margin.",
    get: (c) => known(c.f.haul_answer), save: (c, v) => c.setHaul(v) },
  { id: "banding", step: 3, required: true, kind: "choice", when: removing,
    ask: "Do we band the material as it comes down?",
    why: "Yes adds $750 a week for the days we're there, the way OPI's teardown quotes do.",
    options: YN, get: (c) => c.f.banding, save: (c, v) => c.setBanding(v) },
  { id: "cold", step: 3, required: true, kind: "choice", when: (c) => c.areas.length < 2,
    ask: "Is any of the work in a cooler or freezer?",
    why: "Cold work takes longer. Labor days count 1.5 times in a cooler or freezer down to 20°F, and twice below that.",
    options: [["ambient", "No"], ["freezer", "Yes, 20 to 40°F"], ["blast_freezer", "Yes, colder than 20°F"]],
    get: (c) => known(c.f.environment), save: (c, v) => c.setCold(v) },
  { id: "same_trip", step: 3, required: true, kind: "choice", when: (c) => c.areas.length > 1,
    ask: "Are the areas done in one trip?",
    why: "One trip means the crew travels once. Separate trips add travel for each area.",
    options: [["yes", "One trip"], ["no", "Separate trips"]],
    get: (c) => c.f.same_trip, save: (c, v) => c.setSameTrip(v) },
  { id: "share_lifts", step: 3, required: true, park: false, kind: "choice", when: (c) => c.areas.length > 1 && c.f.same_trip === "yes" && !noLifts(c),
    ask: "Do the areas share the same lifts?",
    why: "OPI's past quotes nearly always rent one set of lifts for the whole trip. Pick separate sets if both areas are worked at once, or a freezer needs its own.",
    options: [["yes", "One set of lifts"], ["no", "A set for each area"]],
    get: (c) => c.f.share_lifts, save: (c, v) => c.setShareLifts(v) },
  { id: "tall", step: 3, required: true, kind: "choice",
    ask: "How tall is the rack?", why: "Over 25 ft needs taller, more expensive lifts.",
    options: [["no", "Under 25 ft"], ["yes", "Over 25 ft"]],
    get: (c) => known(c.f.rack_tall), save: (c, v) => c.setTall(v) },
  { id: "lift_supply", step: 3, required: true, kind: "choice",
    ask: "Who supplies the lifts?", why: "If the customer does, the rentals come out of the price.",
    options: [["no", "OPI providing rentals"], ["yes", "The customer"], ["none", "No lifts needed"]],
    get: (c) => known(c.f.lifts_by_customer), save: (c, v) => c.setLiftSupply(v) },
  { id: "power", step: 3, kind: "choice", when: (c) => !noLifts(c),
    ask: "Which lifts does the site allow?", why: "Propane adds fuel to the price. Electric is common in food sites and freezers.",
    options: [["electric", "Electric only"], ["propane", "Propane is fine"]],
    get: (c) => known(c.f.equipment_power), save: (c, v) => c.setPower(v) },
  { id: "permits", step: 3, kind: "choice", when: installing,
    ask: "Do we pull the permits?", why: "If so, add the fee under Materials.",
    options: YN, get: (c) => known(c.f.permits), save: (c, v) => c.setF("permits", v) },

  // ── Step 4 ────────────────────────────────────────────────────────────────
  { id: "day_rate", step: 4, required: true, park: false, kind: "dayrate",
    when: (c) => c.f.pricing_basis === "day_rate",
    ask: "How many days, and what price per day?",
    why: "OPI usually charges $3,000 a day local and $3,500 out of town. Rentals and the trip out are added on top.",
    get: (c) => (n(c.f.day_rate_days) > 0 && n(c.f.day_rate_price) > 0 ? `${n(c.f.day_rate_days)} days at $${n(c.f.day_rate_price).toLocaleString("en-US")}` : undefined),
    save: (c, v) => c.setDayRate(v) },
  { id: "hand_days", step: 4, required: true, park: false, kind: "number", unit: "labor days",
    when: (c) => c.f.no_rate === "hand" && c.f.pricing_basis !== "day_rate",
    ask: "How many labor days will it take?", why: "One labor day is a full crew for a day.",
    get: (c) => n(c.base?.rack_install_labor_day_override) || undefined, save: (c, v) => c.patchSet(c.base, { rack_install_labor_day_override: n(v) || null }) },
  { id: "extra_time", step: 4, required: true, park: false, kind: "number", unit: "% extra time",
    when: (c) => c.f.pricing_basis !== "day_rate",
    ask: "How much extra time should we add?",
    why: (c) => c.adderHint,
    options: [[5, "5%"], [10, "10%"], [15, "15%"], [20, "20%"], [25, "25%"], [40, "40%"]],
    get: (c) => (c.f.time_adder_ok || c.existing ? n(c.row?.project_time_budget_pct) : undefined), save: (c, v) => c.setAdder(v) },
  { id: "crews", step: 4, required: true, park: false, kind: "number", unit: "crews", when: (c) => allDays(c) > 10,
    ask: "How many crews?",
    why: (c) => `${allDays(c) ? `It's ${allDays(c)} labor days, so one crew is on site about ${Math.ceil(allDays(c))} days. ` : ""}OPI nearly always quotes one crew up to 20 labor days. A second one finishes sooner but adds travel and lifts.`,
    options: [[1, "1"], [2, "2"], [3, "3"], [4, "4"]],
    get: (c) => (c.f.crews_ok || c.existing ? n(c.row?.crew_count) : undefined), save: (c, v) => c.setCrews(v) },
  { id: "lift_count", step: 4, required: true, park: false, kind: "lifts", when: (c) => !noLifts(c),
    ask: "How many lifts for each crew?",
    why: (c) => { const d = allDays(c); return d > 20 ? "Past 20 labor days OPI usually adds a second forklift." : d && d <= 1 ? "On jobs of a day or less, OPI rents one of each as often as two scissor lifts and a forklift." : has(c, "reconfiguration") && !removing(c) ? "For moving beams, OPI often rents scissor lifts only. Add a forklift if material has to come down to the floor." : "OPI's usual set is two scissor lifts and a forklift."; },
    options: [["2-1", "2 scissor, 1 forklift"], ["1-1", "1 and 1"], ["2-2", "2 and 2"], ["2-0", "2 scissor only"], ["1-0", "1 scissor only"]],
    get: (c) => c.f.lift_count || (c.existing ? `${n(c.base?.scissor_lifts_per_crew)}-${n(c.base?.forklifts_per_crew)}` : undefined), save: (c, v) => c.setLiftCount(v) },
  { id: "trips", step: 4, required: true, park: false, kind: "number", unit: "trips", when: (c) => n(c.row?.one_way_travel_hrs) > 1,
    ask: "How many trips will it take?",
    why: "Every extra trip (phases, late material, a return visit) pays for the travel again.",
    options: [[1, "1"], [2, "2"], [3, "3"]],
    get: (c) => (c.f.trips_ok || c.existing ? n(c.base?.mobilizations) : undefined), save: (c, v) => c.setTrips(v) },
  { id: "start", step: 4, kind: "date",
    ask: "When do they want us to start?", why: "Crew availability and how long the price holds depend on it.",
    get: (c) => c.row?.start_date || c.f.requested_start_date, save: (c, v) => c.setStart(v) },

  // ── Step 5 ────────────────────────────────────────────────────────────────
  { id: "price_ok", step: 5, required: true, park: false, kind: "confirm",
    ask: "Does the price look right next to similar jobs?",
    why: (c) => c.priceHint, options: [["yes", "It looks right"]],
    get: (c) => (c.f.price_ok && c.f.price_ok === c.priceKey ? "yes" : undefined), save: (c) => c.setF("price_ok", c.priceKey) },
];

const answered = (v) => !(v === undefined || v === null || v === "");

/** Every question that applies now: { q, value, state: "open" | "answered" | "parked" }. */
export function questionState(c, step = null) {
  const parked = c.f.parked || {};
  return QUESTIONS.filter(q => (step == null || q.step === step)).filter(q => {
    try { return q.when ? q.when(c) : true; } catch (_) { return false; }
  }).map(q => {
    let value; try { value = q.get(c); } catch (_) { value = undefined; }
    return { q, value, state: answered(value) ? "answered" : parked[q.id] ? "parked" : "open" };
  });
}
export const openRequired = (c, step = null) => questionState(c, step).filter(s => s.state === "open" && s.q.required);

/** How the customer would be asked, for the ones we can't answer ourselves. */
export const CUSTOMER_WORDING = {
  assumed: "Can you confirm the sizes and counts that weren't in the request?",
  pricing_basis: "Would you like a firm price, a budget number, or a crew by the day?",
  bid_due: "When do you need the quote back?",
  labor_rules: "Is union labor or prevailing wage required on this site?",
  occupied: "Will the building be operating while we work?",
  nights: "Are there any night, weekend or restricted working hours?",
  rack_type: "Is the rack teardrop (roll-formed) or bolted (structural)?",
  frames: "Will the frames arrive assembled, or do you need our crew to assemble them?",
  frame_count: "How many frames need to be assembled?",
  anchors: "What size anchors are needed, and how many per frame?",
  anchor_supply: "Who will supply the anchors?",
  old_anchors: "Should the old floor anchors be left, cut flush, or pulled and patched?",
  haul: "Should the removed material be stacked on site, or do you need us to haul it off?",
  banding: "Does the removed material need to be banded?",
  cold: "Is any of the work in a freezer or cooler? What temperature?",
  same_trip: "Can all areas be done in one continuous trip?",
  tall: "How tall is the rack?",
  lift_supply: "Will you supply the lifts, or should we include rentals?",
  power: "Are propane lifts allowed, or electric only?",
  permits: "Who is responsible for permits?",
  start: "When would you like the work to start and finish?",
};
