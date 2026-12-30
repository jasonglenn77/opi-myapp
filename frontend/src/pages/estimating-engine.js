// Estimating (new) — the pricing side. NO new formulas live here: every number
// comes from the validated quoting engine.
//
//   utils/qm-rollup.js  computeSetRollup / computeSetBundles — the per-set sheet
//                       math (labor days, travel, lodging, rentals, OH&P bundles).
//   base-quoting-metrics.js mountBaseQuotingMetrics — mounted hidden so its own
//                       auto-rental logic (scissor/forklift qty, propane, hauling,
//                       environmental fees) writes the same rows the old Estimate
//                       page writes. Prices then come from the SAVED lines, exactly
//                       like the Estimate page.
//
// What this file adds is the cross-set roll-up that estimate.js keeps inside its
// General Info tab (computeRollupResults / setForecast: D32 Price to Customer =
// sum of the 7 bundle totals over enabled sets, D33 OH&P, D35 buffer, G32 duration)
// and its PDF/pipeline helpers (createPdfEngine.buildDefaultModel /
// computeSyncMetrics). Those are closures there, not exports, so they are mirrored
// here line for line with the sheet references. If estimate.js changes them,
// change these too (or better: lift both into utils/qm-rollup.js).

import { api } from "../api.js";
import { computeSetRollup, computeSetBundles, applyLineOverrides } from "../utils/qm-rollup.js";
import { publishEstimateBridge, estimateStateFromRow } from "../utils/estimate-bridge.js";
import { mountBaseQuotingMetrics } from "./base-quoting-metrics.js";

// Productivity category → BASE-tab section code (base-quoting-metrics.js SECTIONS).
export const CATEGORY_SECTION = {
  "Teardrop Racking": "teardrop_racking",
  "Bolted Racking": "bolted_racking",
  "Wire Decking": "wire_decking",
  "Anchors": "anchors",
  "Cantilever Racking": "cantilever_racking",
  "High Density Storage": "high_density_storage",
  "Mezz and Pick Modules": "mezz_pick_modules",
  "Rack Protection": "rack_protection",
  "Safety Netting": "safety_netting",
  "Shelving": "shelving",
  "Miscellaneous": "miscellaneous",
  "Wire Guidance": "wire_guidance_contract_labor",
};
export const SECTION_CATEGORY = Object.fromEntries(Object.entries(CATEGORY_SECTION).map(([c, s]) => [s, c]));

// The keys the General Info (ROLL UP) tab hydrates from the estimate row — its
// `state` object, which is what computeRollupResults prices with.
const GI_KEYS = [
  "quote_number", "quote_description", "contact_first", "contact_last", "end_user", "quoted_by",
  "quote_notes", "date_of_request", "start_date", "project_city", "project_state", "end_date",
  "one_way_travel_hrs", "equipment_requirement", "rack_height", "estimate_type",
  "breaking_out_mobilization", "rent_wire_guidance_equipment", "crew_count", "crew_size",
  "project_time_budget_adder", "project_time_budget_pct", "lodging_cost_per_day",
  "mgmt_travel_multiplier", "rack_install_profit_target", "rental_rack_profit_target",
  "wire_guidance_profit_target", "rental_wire_profit_target", "mobilization_profit_target",
  "price_adjustment",
];
export function rollupStateFromRow(row) {
  const s = { mgmt_travel_multiplier: 3.56559 };
  for (const k of GI_KEYS) {
    if (row && Object.prototype.hasOwnProperty.call(row, k)) {
      const v = row[k];
      s[k] = (v === null || v === undefined) ? "" : v;
    } else if (!(k in s)) s[k] = "";
  }
  return s;
}

const ceilHalf = (x) => Math.ceil((Number(x) || 0) * 2) / 2;

// ── Loading ──────────────────────────────────────────────────────────────────
export async function loadQuote(estimateId) {
  const [row, sets, lines, lookups, ov, prodRates, rentalRates] = await Promise.all([
    api(`/estimates/${estimateId}`),
    api(`/quoting/metric-sets?estimate_id=${estimateId}`),
    api(`/quoting/metric-lines?estimate_id=${estimateId}`),
    api(`/quoting/lookup-values?estimate_id=${estimateId}`),
    api(`/estimates/${estimateId}/cell-overrides`).catch(() => ({ overrides: {} })),
    api(`/quoting/productivity-rates?estimate_id=${estimateId}`),
    api(`/quoting/rental-rates?estimate_id=${estimateId}`),
  ]);
  return { estimateId, row, sets, lines, lookups: lookups || {}, overrides: (ov && ov.overrides) || {},
           prodRates: prodRates || [], rentalRates: rentalRates || [] };
}

export function orderedSets(sets) {
  return [
    ...(sets || []).filter(s => s.kind === "base"),
    ...(sets || []).filter(s => s.kind === "option").sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)),
    ...(sets || []).filter(s => s.kind === "project_rentals"),
  ];
}

function linesBySet(q) {
  const m = new Map();
  for (const l of applyLineOverrides(q.lines || [], q.overrides || {})) {
    if (!m.has(l.metric_set_id)) m.set(l.metric_set_id, []);
    m.get(l.metric_set_id).push(l);
  }
  return m;
}

// ── The ROLL UP (estimate.js computeRollupResults + setForecast) ──────────────
const BUNDLE_ORDER = ["installation", "rentals", "wg_labor", "wg_additional", "mobilization", "remobilization", "downtime"];

export function computeQuote(q, { estimateType = null } = {}) {
  const state = rollupStateFromRow(q.row);
  if (estimateType) state.estimate_type = estimateType;
  const ov = q.overrides || {};
  const rv = (ref, v) => (("r:" + ref) in ov ? Number(ov["r:" + ref]) : v);
  const bySet = linesBySet(q);
  const sets = orderedSets(q.sets);
  const perSet = sets.map(set => {
    const args = { set, lines: bySet.get(set.id) || [], lookups: q.lookups, estimateState: state,
                   overrides: ov, keyPrefix: `s${set.id}:` };
    return { set, en: Number(set.is_enabled) === 1, rollup: computeSetRollup(args), bundles: computeSetBundles(args) };
  });
  const B = (bKey, idx) => perSet.reduce((s, p) => {
    if (!p.en) return s;
    const b = p.bundles?.[bKey];
    if (!b) return s;
    return s + (idx == null ? (Number(b.total) || 0) : (Number(b.lines?.[idx]?.[1]) || 0));
  }, 0);
  // setForecast O-W, summed over enabled Base + Options (sheet rows 11:20, not PR).
  let O9 = 0, P9 = 0, Q9 = 0, T9 = 0, U9 = 0, N9 = 0, V9 = 0, stdDays = 0, aggDays = 0;
  for (const p of perSet) {
    if (p.set.kind === "project_rentals") continue;
    const en = p.en;
    const O = en ? (Number(p.rollup.D23) || 0) : 0;
    const P = en ? (Number(p.rollup.D24) || 0) : 0;
    const Q = en ? (Number(p.rollup.D22) || 0) : 0;
    const S = en ? (Number(state.crew_count) || 0) : 0;
    const T = en ? ceilHalf(p.set.downtime_labor_day_override) : 0;
    const U = S > 0 ? (O + T) / S + P : 0;
    O9 += O; P9 += P; Q9 += Q; T9 += T; U9 += U;
    N9 += Number(p.set.wire_guidance_linear_footage) || 0;
    if (en) {
      V9 += Number(p.rollup.rack_days) || 0;
      // Production days at both paces (line std_total / agg_total sums, via the engine).
      const base = { set: { ...p.set, estimate_type_override: "" }, lines: bySet.get(p.set.id) || [], lookups: q.lookups };
      const daysAt = (type) => {
        const r = computeSetRollup({ ...base, estimateState: { ...state, estimate_type: type } });
        return (Number(r.rack_days) || 0) + (Number(r.wire_days) || 0);
      };
      stdDays += daysAt("Standard");
      aggDays += daysAt("Aggressive");
    }
  }
  const D32 = rv("D32", B("installation") + B("rentals") + B("wg_labor") + B("wg_additional")
                        + B("mobilization") + B("remobilization") + B("downtime"));
  const D33 = rv("D33", B("installation", 5) + B("rentals", 3) + B("wg_labor", 7) + B("wg_additional", 4)
                        + B("mobilization", 4) + B("remobilization", 4) + B("downtime", 4));
  const D35 = rv("D35", B("installation", 3) + B("wg_labor", 4));
  const D34 = rv("D34", D32 - D33 - D35);
  const D36 = rv("D36", (D33 + D34) !== 0 ? D33 / (D33 + D34) : NaN);
  const G32 = rv("G32", U9);
  const G33 = rv("G33", Math.ceil((G32 / 7) * 2) / 2);

  // Bundles summed across enabled sets, in the QuickBooks order.
  const bundles = BUNDLE_ORDER.map(k => {
    const any = perSet.find(p => p.bundles?.[k]);
    const title = any ? any.bundles[k].title : k;
    const lines = (any ? any.bundles[k].lines : []).map(([label], i) => [label, B(k, i)]);
    return { key: k, title, total: B(k), lines };
  });
  const base = perSet.find(p => p.set.kind === "base");
  return {
    estimateType: state.estimate_type || "Standard",
    price: D32, ohp: D33, cost: D34, buffer: D35, margin: D36,
    durationDays: G32, durationWeeks: G33,
    laborDaysRack: O9, laborDaysWire: P9, travelDays: Q9, downtimeDays: T9,
    laborDays: O9 + P9, productionDays: V9, stdDays, aggDays, wireFeet: N9,
    crewCount: Number(state.crew_count) || 0,
    laborCostPerDay: base ? base.rollup.labor_cost_per_day : 0,
    lodgingPerDay: base ? base.rollup.lodging_per_day : 0,
    travelDaysPerCrew: base ? base.rollup.travel_days_per_crew : 0,
    envFactor: base ? base.rollup.env_factor : 1,
    bundles, perSet,
  };
}

// ── One set of lifts shared by several areas ─────────────────────────────────
// The BASE tab sizes lifts from its own days only. When the areas run back to back
// with the same lifts, the base set carries them for the whole stay. Same rules as
// the BASE tab (rackRentalTerm, propane = MIN(day cap, lifts × period rate)), just
// fed the days of every area in the price. Returns [line, changes] pairs to save.
export function sharedLiftRows(q) {
  const r = computeQuote(q), state = rollupStateFromRow(q.row), crew = Number(state.crew_count) || 0;
  const base = r.perSet.find(p => p.set.kind === "base");
  const days = r.perSet.filter(p => p.en && p.set.kind !== "project_rentals").reduce((s, p) => s + (Number(p.rollup.D23) || 0), 0);
  const each = crew > 0 ? Math.ceil(days / crew) : 0;
  const [periods, period, fuel] = each < 1 ? [0, null, 0] : each === 1 ? [1, "day", 40] : each < 8 ? [1, "week", 200] : [Math.ceil(each / 28), "month", 500];
  const mine = (q.lines || []).filter(l => l.metric_set_id === base.set.id), out = [];
  let lifts = 0;
  for (const [kind, type, col] of [["scissor", "Scissor Lift", "scissor_lifts_per_crew"], ["forklift", "Forklift", "forklifts_per_crew"]]) {
    const l = mine.find(x => x.section_code === "rentals_rack_install" && new RegExp(`^(auto|manual):${kind}$`).test(x.notes || ""));
    const per = Number(base.set[col]) || 0, qty = periods * per * crew; lifts += qty;
    const rate = period && (q.rentalRates || []).find(x => x.equipment_type === type && x.power_source === state.equipment_requirement && x.size_class === state.rack_height && x.duration === period);
    if (l && (Number(l.qty) !== qty || (rate && l.rental_rate_id !== rate.id) || l.notes !== `manual:${kind}`)) out.push([l, { qty, rental_rate_id: rate ? rate.id : l.rental_rate_id, notes: `manual:${kind}` }]);
  }
  const p = mine.find(x => x.section_code === "other_rentals_rack_install" && /propane/i.test(x.label || ""));
  const perCrew = (Number(base.set.scissor_lifts_per_crew) || 0) + (Number(base.set.forklifts_per_crew) || 0);
  const cost = /^electric/i.test(state.equipment_requirement || "") ? 0 : Math.min(crew * perCrew * days * 40, lifts * fuel);
  if (p && (Number(p.unit_price) !== cost || p.notes !== "manual:propane")) out.push([p, { qty: 1, mobilizations: 1, unit_price: cost, notes: "manual:propane" }]);
  return out;
}

// ── Pipeline sync (estimate.js createPdfEngine.computeSyncMetrics) ────────────
export function syncMetrics(q, pdfTotal) {
  const state = rollupStateFromRow(q.row);
  const bySet = linesBySet(q);
  const sets = orderedSets(q.sets).filter(s => Number(s.is_enabled) === 1);
  const perSet = sets.map(set => computeSetRollup({ set, lines: bySet.get(set.id) || [], lookups: q.lookups,
    estimateState: state, overrides: q.overrides || {}, keyPrefix: `s${set.id}:` }));
  const sumOf = (k) => perSet.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  const pct = (v) => (Number(v ?? 0) || 0) / 100;
  const markUp = (cost, p) => (p > 0 && p < 1 ? cost / (1 - p) : cost);
  const price = markUp(sumOf("H38"), pct(state.rack_install_profit_target))
    + markUp(sumOf("H213"), pct(state.wire_guidance_profit_target))
    + markUp(sumOf("H187"), pct(state.rental_rack_profit_target))
    + markUp(sumOf("H226"), pct(state.rental_wire_profit_target))
    + sumOf("travel_costs_total") + sumOf("H248");
  const profit = price - sumOf("grand_total");
  const d32 = (q.overrides || {})["r:D32"];
  return {
    contract_value: (d32 != null && Number.isFinite(Number(d32))) ? Number(d32) : pdfTotal,
    ohp_amount: profit,
    ohp_pct: Math.round((price > 0 ? profit / price : 0) * 1000) / 10,
    labor_days: perSet.reduce((s, r) => s + (Number(r.D23) || 0) + (Number(r.D24) || 0), 0),
    travel_days: perSet.reduce((s, r) => s + (Number(r.D22) || 0), 0),
  };
}

// ── PDF model (estimate.js createPdfEngine.buildDefaultModel) ─────────────────
const BUNDLE_ITEM = {
  installation: "Installation (Labor)", rentals: "Rentals", wg_labor: "Wire Guidance (Labor)",
  wg_additional: "Wire Guidance - Additional", mobilization: "Mobilization",
  remobilization: "Remobilization", downtime: "Downtime",
};
/** "Rentals: 4 scissor lifts, 2 forklifts" from the lift rows in the price (12/30, Luke #46). */
export function rentalWords(q) {
  const crews = Number(q.row?.crew_count) || 1, on = (q.sets || []).filter(s => Number(s.is_enabled) === 1);
  const rented = (s, re) => (q.lines || []).some(l => l.metric_set_id === s.id && l.section_code === "rentals_rack_install" && Number(l.qty) > 0 && re.test(l.notes || ""));
  const most = (col, re) => Math.max(0, ...on.filter(s => s.kind !== "project_rentals" && rented(s, re)).map(s => (Number(s[col]) || 0) * crews));
  const say = (n, w) => (n ? `${n} ${w}${n === 1 ? "" : "s"}` : "");
  const parts = [say(most("scissor_lifts_per_crew", /scissor/), "scissor lift"), say(most("forklifts_per_crew", /forklift/), "forklift")].filter(Boolean);
  return parts.length ? `Rentals: ${parts.join(", ")}` : "";
}
export function buildPdfModel(q, dfl = {}, { bom = "", dayRate = null } = {}) {
  const e = q.row || {};
  const loc = [e.project_city, e.project_state].filter(Boolean).join(", ");
  const contact = e.project_qbo_id ? (e.project_name || "") : [e.contact_first, e.contact_last].filter(Boolean).join(" ");
  const initials = (name) => (name || "").trim().split(/\s+/).map(w => w[0] || "").join("").toUpperCase().slice(0, 4) || "";
  const priced = new Set((q.sets || []).filter(s => Number(s.is_enabled) === 1).map(s => s.id));
  const feet = (q.sets || []).filter(s => priced.has(s.id)).reduce((t, s) => t + (Number(s.wire_guidance_linear_footage) || 0), 0);
  const extras = (q.lines || []).filter(l => priced.has(l.metric_set_id) && l.section_code === "wire_guidance_additional" && Number(l.qty) > 0);
  const drivers = extras.some(l => /line driver/i.test(l.label || ""));
  const desc = (label) => {
    if (label === "Installation (Labor)")
      return `${e.quote_description || "Installation"}${loc ? " in " + loc : ""}\n\nScope of work (BOM):\n${bom || ""}`;
    if (label === "Rentals") return `${rentalWords(q) || "Forklift and Scissor Lift Rental"}\n\n${dfl.rentals_note || ""}`;
    if (label === "Wire Guidance (Labor)")
      return `Wire Guidance Installation${loc ? " in " + loc : ""}${feet ? `: ${feet.toLocaleString("en-US")} linear feet` : ""}\n\n**${drivers ? "" : "Line driver to be provided by customer. "}Includes floor scrubber finish along wire guidance cut path.`;
    if (label === "Wire Guidance - Additional") return extras.map(l => `${l.label}: ${Number(l.qty).toLocaleString("en-US")}`).join("\n");
    return "";
  };
  const r = computeQuote(q);
  const agg = new Map(); const order = [];
  for (const p of r.perSet) {
    if (!p.en) continue;
    for (const bk of BUNDLE_ORDER) {
      const b = p.bundles[bk]; if (!b) continue;
      const total = (b.lines || []).reduce((s, [, v]) => s + (Number(v) || 0), 0);
      if (total <= 0) continue;
      const label = BUNDLE_ITEM[bk] || b.title;
      if (!agg.has(label)) { agg.set(label, 0); order.push(label); }
      agg.set(label, agg.get(label) + total);
    }
  }
  const lines = order.map(label => (dayRate && label === BUNDLE_ITEM.installation
    ? { label, description: `${desc(label)}\n\nCrew by the day. Days beyond ${dayRate.days} are billed at the same daily price.`, qty: dayRate.days, rate: dayRate.price, amount: dayRate.days * dayRate.price }
    : { label, description: desc(label), qty: 1, rate: agg.get(label), amount: agg.get(label) }));
  // Options the customer can add: shown with their price, never added to the total.
  for (const p of r.perSet) {
    if (p.en || p.set.kind !== "option") continue;
    const price = BUNDLE_ORDER.reduce((s, bk) => s + (Number(p.bundles[bk]?.total) || 0), 0);
    if (price <= 0) continue;
    const name = String(p.set.label || "Option"), what = name.replace(/^(option|instead):\s*/i, ""), amt = Math.round(price).toLocaleString("en-US");
    lines.push({ label: "Option (not in the total)", qty: 0, rate: price, amount: 0,
      description: /^instead:/i.test(name) ? `${what}, in place of the work above: \$${amt}.` : `${what}: add \$${amt} if you want it included.` });
  }
  lines.push({ label: "Dumpster & Porta Potty Rental", description: dfl.dumpster_note || "", qty: 0, rate: 1000, amount: 0 });
  lines.push({ label: "Payment Terms", description: dfl.payment_terms || "", qty: 1, rate: 0, amount: 0 });
  lines.push({ label: "Stipulations", description: dfl.stipulations || "", qty: 1, rate: 0, amount: 0 });
  return {
    bill_to: [e.customer_display_name, contact, loc].filter(Boolean).join("\n"),
    sales_rep: dfl.sales_rep || "", preparer: initials(e.quoted_by),
    footer_title: `${e.quote_description || ""}${loc ? " in " + loc : ""}`.trim(),
    quote_date: new Date().toISOString().slice(0, 10),
    lines,
  };
}

// ── Keep the auto rental rows in step (exactly as the old BASE tab does) ──────
// The BASE tab re-derives the scissor/forklift rental qty, propane, hauling and
// environmental-fee rows whenever it is shown, and saves them. Mount it off-screen
// for each enabled set, wait for its saves to finish, then drop it.
let _syncing = null;
export function syncAutoRows(q) {
  if (_syncing) return _syncing;
  _syncing = (async () => {
    // The BASE tab reads the ROLL UP inputs through the per-quote bridge; publish
    // this quote's current row so a stale copy from another tab can't win.
    try { publishEstimateBridge(q.estimateId, estimateStateFromRow(q.row, q.lookups)); } catch (_) { /* ignore */ }
    const pending = new Set();
    const orig = window.fetch;
    window.fetch = function (...a) {
      const p = orig.apply(this, a);
      pending.add(p);
      p.then(() => pending.delete(p), () => pending.delete(p));
      return p;
    };
    const host = document.createElement("div");
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "position:absolute;left:-99999px;top:0;width:1200px;height:1px;overflow:hidden;visibility:hidden";
    document.body.appendChild(host);
    try {
      for (const set of orderedSets(q.sets).filter(s => s.kind !== "project_rentals")) {
        const box = document.createElement("div");
        host.appendChild(box);
        const cleanup = await mountBaseQuotingMetrics({
          container: box, estimateId: q.estimateId,
          metricSetId: set.kind === "base" ? null : set.id, locked: !!q.row?.locked,
        });
        for (let i = 0; i < 120; i++) {           // ≤ 6 s for the auto-row saves
          await new Promise(r => setTimeout(r, 50));
          if (!pending.size) { await new Promise(r => setTimeout(r, 60)); if (!pending.size) break; }
        }
        try { cleanup && cleanup(); } catch (_) { /* ignore */ }
        box.remove();
      }
    } finally {
      window.fetch = orig;
      host.remove();
      _syncing = null;
    }
  })();
  return _syncing;
}
