// Estimating (new) — the guidance content: the six steps, the "questions to ask"
// at each one, a short reference note, and the exception cards. Plain data so it
// can grow without touching the page: add a step prompt or a RULES entry here.
//
// A rule: { id, step, sev: "bad" | "warn" | "info", test(ctx) → false | { title, body } }.
// ctx = { f: session answers, row: estimate row (or null before the quote exists),
//         lines: metric lines, r: computeQuote() result (or null), similar: /similar reply }.

const n = (v) => Number(v) || 0;
const money = (v) => "$" + Math.round(n(v)).toLocaleString("en-US");

export const STEPS = [
  {
    n: 1, key: "rfq", title: "RFQ in", sub: "Paste or type what the customer sent",
    ask: [
      "Is this a firm bid or budgetary pricing?",
      "When is the quote due back, and who gets it?",
      "Are drawings and a bill of materials attached? If not, ask for them.",
    ],
    ref: "Log the RFQ the day it arrives: the Pipeline's 24-hour clock starts when it is received. Attachments you add here are filed in the job's “1 Request for Quote” folder.",
  },
  {
    n: 2, key: "site", title: "Customer & site", sub: "Who it's for, where, and how far",
    ask: [
      "Who is the end user, and is the building operating while we work?",
      "Union, prevailing wage, badging or a safety orientation?",
      "Site hours: days, nights, weekends? Any blackout dates?",
      "Where do lifts get delivered, and is there laydown space?",
    ],
    ref: "One-way travel time sets the labor rate (local is 1 hour or less), lodging and the travel days per crew (the travel-day step table). Saving this step logs the RFQ on the Pipeline and opens the quote.",
  },
  {
    n: 3, key: "scope", title: "Scope", sub: "What we're installing, and with what",
    ask: [
      "Teardrop (roll-formed) or bolted (structural)? Beam lengths and face heights?",
      "Who supplies the anchors, and what size? Slab thickness?",
      "Any removal or relocation of existing rack first?",
      "Rack over 25 ft? Are electric or propane lifts allowed?",
    ],
    ref: "Each line's days = quantity ÷ the productivity rate per day (standard or aggressive), from the rate tables frozen on this quote when it was started.",
  },
  {
    n: 4, key: "crew", title: "Crew & schedule", sub: "Crews, pace and dates",
    ask: [
      "Requested start date, and any hard finish date?",
      "Is there room (and work) for more than one crew?",
      "Phased work, or more than one trip (mobilization)?",
      "Downtime risk: waiting on material or other trades?",
    ],
    ref: "Tab labor days = production days plus the project-time adder (5% when on), times the environment factor, rounded up to the half day. Duration = (rack days + downtime) ÷ crews + wire-guidance days.",
  },
  {
    n: 5, key: "price", title: "Price review", sub: "Price, margin and a sanity check",
    ask: [
      "Does the margin hold at the targets (rack 42%, rentals 30%)?",
      "Is the price in line with similar past jobs?",
      "Round up or discount? Write down why.",
    ],
    ref: "Price to customer is the sum of the seven QuickBooks bundles (Installation, Rentals, Wire Guidance, WG Additional, Mobilization, Remobilization, Downtime), each marked up to its margin target: the same engine as the Estimate page and OPI's workbook.",
  },
  {
    n: 6, key: "deliver", title: "Deliver", sub: "The PDF, the Pipeline and the follow-up",
    ask: [
      "Is the scope / BOM description on the PDF right, with exclusions?",
      "Do the payment terms and stipulations fit this customer?",
      "Who receives it, and when do we follow up?",
    ],
    ref: "Save & send files the PDF in the job's “4 Quotes” folder, updates the Pipeline row (value, OH&P, labor and travel days; stage to Sent) and locks this revision. Start a new revision on the Estimate page to change it later.",
  },
];

const HIGH_SEISMIC = new Set(["CA", "WA", "OR", "AK", "NV", "UT", "HI"]);
const yes = (v) => v === "yes";

export const RULES = [
  { id: "no_customer", step: 2, sev: "bad",
    test: ({ f, row }) => !row && !f.customer_qbo_id && { title: "No customer picked yet", body: "Pick the customer on step 2 to open the quote and start pricing." } },
  { id: "no_start", step: 4, sev: "warn",
    test: ({ f, row }) => !(f.requested_start_date || row?.start_date) && { title: "No install date given", body: "Ask for the requested start. Crew availability and how long the price holds depend on it." } },
  { id: "bid_due", step: 1, sev: "info",
    test: ({ f }) => {
      if (!f.bid_due_date) return false;
      const d = (new Date(f.bid_due_date + "T00:00:00") - new Date()) / 864e5;
      return d < 3 && { title: `Quote due ${f.bid_due_date}`, body: d < 0 ? "The due date has passed. Confirm they still want it." : "Due within 3 days." };
    } },
  { id: "union", step: 2, sev: "bad",
    test: ({ f }) => (yes(f.union_site) || yes(f.prevailing_wage)) && { title: "Union or prevailing-wage site", body: "OPI's labor rates assume open-shop crews. Check with the office before this goes out." } },
  { id: "long_travel", step: 2, sev: "info",
    test: ({ row }) => n(row?.one_way_travel_hrs) > 6 && n(row?.one_way_travel_hrs) <= 38 && { title: `Long-distance job (${n(row.one_way_travel_hrs)} h one-way)`, body: "Lodging, travel days and management travel are in the price. Confirm the crew can stay for the whole job." } },
  { id: "travel_range", step: 2, sev: "bad",
    test: ({ row }) => n(row?.one_way_travel_hrs) > 38 && { title: "Travel time is off the table", body: "The travel-day table stops at 38 hours one-way (the workbook asks “what country is this job in?”). Check the hours." } },
  { id: "mezz", step: 3, sev: "warn",
    test: ({ f, lines }) => (yes(f.multi_level) || (lines || []).some(l => l.section_code === "mezz_pick_modules" && n(l.qty) > 0)) && { title: "Multi-level or mezzanine", body: "Check stairs, handrail, decking, kick plate and fall protection lines; lifts may need to reach higher." } },
  { id: "seismic", step: 3, sev: "warn",
    test: ({ f, row }) => (yes(f.seismic) || HIGH_SEISMIC.has(String(row?.project_state || f.state || "").toUpperCase())) && { title: "Seismic zone", body: "Seismic jobs often need larger or more anchors, base plates and special inspection. Confirm the anchor spec and count." } },
  { id: "anchors", step: 3, sev: "info",
    test: ({ f, lines }) => !["yes", "no"].includes(f.anchors_by_customer) && (lines || []).some(l => l.line_kind === "productivity" && n(l.qty) > 0) && { title: "Who supplies the anchors?", body: "Not stated yet. If OPI supplies them, add them under Materials." } },
  { id: "removal", step: 3, sev: "warn",
    test: ({ f }) => (f.work_types || []).some(w => w === "removal" || w === "relocation") && { title: "Removal or relocation in scope", body: "Price the teardown quantities as their own lines (or as an Option in the full workspace), and think about banding and a dumpster." } },
  { id: "permits", step: 3, sev: "info",
    test: ({ f }) => yes(f.permits) && { title: "Permits are on us", body: "Add the permit fee and runner time as a Materials line so it carries OH&P." } },
  { id: "tall", step: 3, sev: "info",
    test: ({ row }) => /taller/i.test(row?.rack_height || "") && { title: "Rack over 25 ft", body: "Lifts are priced at the taller-than-25-ft rental rates." } },
  { id: "cold", step: 3, sev: "warn",
    test: ({ r }) => r && n(r.envFactor) > 1 && { title: `Cold storage (labor × ${n(r.envFactor)})`, body: "Freezer work multiplies the labor days by the environment factor. Confirm the temperature zone." } },
  { id: "night", step: 4, sev: "warn",
    test: ({ f }) => yes(f.night_weekend) && { title: "Night or weekend work", body: "The productivity rates assume day shifts. Consider the pace you pick and any premium." } },
  { id: "occupied", step: 4, sev: "info",
    test: ({ f }) => yes(f.occupied) && { title: "Live, operating facility", body: "Plan for downtime days, barricades and working around their traffic." } },
  { id: "partial_crew", step: 4, sev: "warn",
    test: ({ row }) => row && row.crew_size && row.crew_size !== "Full" && { title: "Partial crew", body: "The workbook rule: partial crews should only use manual day counts (enter the labor days yourself on step 4)." } },
  { id: "one_crew_long", step: 4, sev: "info",
    test: ({ r }) => r && r.crewCount === 1 && r.laborDaysRack > 20 && { title: `Long job for one crew (${r.laborDaysRack} labor days)`, body: "Consider two crews if the site has room; it shortens the duration and the lodging." } },
  { id: "no_days", step: 3, sev: "bad",
    test: ({ row, r }) => row && r && r.laborDays === 0 && { title: "No labor days yet", body: "Add scope lines with quantities, or enter the labor days yourself on step 4." } },
  { id: "low_margin", step: 5, sev: "warn",
    test: ({ r }) => r && r.price > 0 && Number.isFinite(r.margin) && r.margin < 0.30 && { title: `Margin ${(r.margin * 100).toFixed(1)}%`, body: "Below 30%. Check the profit targets and any discount before sending." } },
  { id: "vs_similar", step: 5, sev: "info",
    test: ({ r, similar }) => {
      const m = similar && similar.median_price_per_labor_day;
      if (!r || !m || !r.laborDays || !r.price) return false;
      const ours = r.price / r.laborDays;
      const diff = ours / m - 1;
      return Math.abs(diff) > 0.35 && { title: `Price per labor day ${diff > 0 ? "above" : "below"} similar jobs`, body: `This quote is ${money(ours)} per labor day; similar ${similar.median_basis === "won" ? "won " : ""}jobs ran about ${money(m)}. Worth a second look.` };
    } },
];

export function evaluateRules(ctx) {
  const out = [];
  for (const r of RULES) {
    let hit = false;
    try { hit = r.test(ctx); } catch (_) { hit = false; }
    if (hit) out.push({ id: r.id, step: r.step, sev: r.sev, ...hit });
  }
  const rank = { bad: 0, warn: 1, info: 2 };
  return out.sort((a, b) => rank[a.sev] - rank[b.sev] || a.step - b.step);
}
