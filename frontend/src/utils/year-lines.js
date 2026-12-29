// Bookings & revenue charts (feedback #62, 12/29): one line per year, January to
// December, so a month reads straight up against the same month last year.
//   mountYearLines(el, trend, state, onPick)  trend: GET /api/bookings/trend
// By month, or a running total through the year. Years switch on and off. Hover (or
// focus and use the arrow keys) reads a month for every year shown; a click opens the
// estimates or payments behind it. The current month is dashed: it isn't over yet.
import { escapeHtml as esc } from "./html.js";
import { money0 } from "./ui.js";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// A year keeps its colour when others are switched off (told apart for colour-blind readers too).
const HUES = ["#6b7280", "#d9730d", "#1d4ed8", "#be4bdb"];
const hue = (y) => HUES[y % 4];
const short = (v) => (Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(Math.abs(v) >= 1e7 ? 1 : 2).replace(/\.?0+$/, "")}M` : Math.abs(v) >= 1e3 ? `$${Math.round(v / 1e3)}K` : `$${Math.round(v)}`);
const KINDS = [["bookings", "Bookings", "Estimates accepted"], ["revenue", "Revenue", "Customer payments received"]];

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v || 1)), f = v / p;
  const top = [1, 1.5, 2, 3, 4, 5, 6, 8, 10].find((x) => f <= x) * p;
  return { top, step: top / (([1.5, 3, 6].includes(top / p)) ? 3 : 4) };
}

export function mountYearLines(el, d, st, onPick) {
  if (!el) return;
  st.on ||= new Set(d.years.slice(-3).map((y) => y.year));
  st.mode ||= "month";
  const last = (y) => (y === d.this_year ? d.this_month : 12);   // months to draw
  const vals = (yr, kind) => {
    const raw = yr[kind].slice(0, last(yr.year));
    if (st.mode === "month") return raw;
    let t = 0; return raw.map((v) => (t += v));
  };

  function chart(kind, w) {
    const h = 250, L = 46, R = 46, T = 14, B = 24;
    const yrs = d.years.filter((y) => st.on.has(y.year));
    const { top, step } = niceMax(Math.max(1, ...yrs.flatMap((y) => vals(y, kind))));
    const x = (i) => L + ((w - L - R) * i) / 11, y = (v) => T + (h - T - B) * (1 - v / top);
    let g = "";
    for (let v = 0; v <= top + 1; v += step) g += `<line x1="${L}" x2="${w - R}" y1="${y(v)}" y2="${y(v)}" class="yl-grid"/><text x="${L - 7}" y="${y(v) + 3.5}" text-anchor="end" class="yl-ax">${short(v)}</text>`;
    MON.forEach((m, i) => { g += `<text x="${x(i)}" y="${h - 6}" text-anchor="middle" class="yl-ax">${w < 420 ? m[0] : m}</text>`; });
    g += `<line class="yl-cross" y1="${T}" y2="${h - B}" x1="0" x2="0" visibility="hidden"/>`;
    const ends = [];
    for (const yr of yrs) {
      const v = vals(yr, kind), c = hue(yr.year), n = v.length, cur = yr.year === d.this_year;
      const pts = v.map((a, i) => `${x(i).toFixed(1)},${y(a).toFixed(1)}`);
      const solid = cur ? pts.slice(0, n - 1) : pts;
      g += `<g data-y="${yr.year}">${solid.length > 1 ? `<polyline points="${solid.join(" ")}" fill="none" stroke="${c}" stroke-width="${cur ? 2.75 : 1.75}" stroke-linejoin="round" stroke-linecap="round"/>` : ""}
        ${cur && n > 1 ? `<polyline points="${pts.slice(n - 2).join(" ")}" fill="none" stroke="${c}" stroke-width="2.75" stroke-dasharray="4 5" stroke-linecap="round"/>` : ""}
        ${v.map((a, i) => `<circle cx="${x(i)}" cy="${y(a)}" r="${cur ? 3.5 : 2.5}" data-i="${i}" fill="${cur && i === n - 1 ? "#fff" : c}" stroke="${cur && i === n - 1 ? c : "#fff"}" stroke-width="${cur && i === n - 1 ? 2 : 1}"/>`).join("")}</g>`;
      if (n) ends.push({ year: yr.year, x: x(n - 1) + 8, y: y(v[n - 1]) + 4, c });
    }
    // Year at the end of each line, pushed apart when two lines finish together
    ends.sort((a, b) => a.y - b.y).forEach((e, i) => { if (i && e.y - ends[i - 1].y < 13 && Math.abs(e.x - ends[i - 1].x) < 40) e.y = ends[i - 1].y + 13; });
    g += ends.map((e) => `<text x="${e.x}" y="${e.y}" class="yl-end" style="fill:${e.c}">${e.year}</text>`).join("");
    return { svg: `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(kind)} by month, one line per year. Use the arrow keys to read a month." tabindex="0" data-kind="${kind}">${g}</svg>`, x, yrs };
  }

  const total = (yr, kind, through = 12) => yr[kind].slice(0, through).reduce((a, b) => a + b, 0);
  function draw() {
    const yrs = d.years.filter((y) => st.on.has(y.year));
    el.innerHTML = `<section class="card yl mt-4" aria-label="Bookings and revenue, year over year">
      <div class="yl-h"><h2>Year over year</h2>
        <span class="yl-seg" role="group" aria-label="How to add it up">${[["month", "By month"], ["total", "Running total"]].map(([k, t]) => `<button type="button" data-mode="${k}" aria-pressed="${st.mode === k}">${t}</button>`).join("")}</span>
        <span class="yl-yrs" role="group" aria-label="Years shown">${[...d.years].reverse().map((y) => `<button type="button" data-year="${y.year}" aria-pressed="${st.on.has(y.year)}"><i style="background:${hue(y.year)}"></i>${y.year}</button>`).join("")}</span></div>
      <div class="yl-two">${KINDS.map(([k, t, sub]) => `<div class="yl-c"><h3>${t} <span>${sub}</span></h3>
        <p>${[...yrs].reverse().map((y) => `<b>${y.year}</b> ${short(total(y, k))}${y.year === d.this_year ? " so far" : ""}`).join(" · ")}</p>
        <div class="yl-plot" data-plot="${k}"></div></div>`).join("")}</div>
      <p class="yl-foot">${MON[d.this_month - 1]} ${d.this_year} is dashed because the month isn't over. Click a month to see what's in it.${st.on.has(2023) ? " QuickBooks has few accepted dates before 2024, so 2023 bookings are incomplete." : ""}</p></section>`;
    KINDS.forEach(([k]) => plot(k));
    el.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => { st.mode = b.dataset.mode; draw(); el.querySelector(`[data-mode="${st.mode}"]`).focus(); }));
    el.querySelectorAll("[data-year]").forEach((b) => b.addEventListener("click", () => {
      const y = +b.dataset.year;
      if (st.on.has(y)) { if (st.on.size === 1) return; st.on.delete(y); } else st.on.add(y);
      draw(); el.querySelector(`[data-year="${y}"]`).focus();
    }));
  }

  function plot(kind) {
    const box = el.querySelector(`[data-plot="${kind}"]`), w = Math.max(280, Math.floor(box.clientWidth));
    const { svg, x, yrs } = chart(kind, w);
    box.innerHTML = `${svg}<div class="yl-tip" hidden></div>`;
    const s = box.querySelector("svg"), tip = box.querySelector(".yl-tip"), cross = s.querySelector(".yl-cross");
    let at = null;
    const show = (i) => {
      at = i;
      cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
      s.querySelectorAll("circle").forEach((c) => c.classList.toggle("on", +c.dataset.i === i));
      const rows = [...yrs].reverse().map((y) => ({ y: y.year, v: vals(y, kind)[i] }));
      const a = rows.find((r) => r.y === d.this_year), b = rows.find((r) => r.y === d.this_year - 1);
      const partial = i === d.this_month - 1;
      const pct = a && b && a.v != null && b.v ? Math.round((a.v / b.v - 1) * 100) : null;
      tip.innerHTML = `<b>${MON[i]}${st.mode === "total" ? ", year to date" : ""}</b>${rows.map((r) => `<div><i style="background:${hue(r.y)}"></i>${r.y}<span>${r.v == null ? "not yet" : money0(r.v)}</span></div>`).join("")}
        ${pct != null ? `<em>${pct >= 0 ? "Up" : "Down"} ${Math.abs(pct)}% on ${d.this_year - 1}${partial ? `, ${MON[i]} so far` : ""}</em>` : ""}`;
      tip.hidden = false;
      const tw = tip.offsetWidth, left = x(i) + 12 + tw > w ? x(i) - tw - 12 : x(i) + 12;
      tip.style.left = `${Math.max(0, left)}px`;
    };
    const hide = () => { at = null; tip.hidden = true; cross.setAttribute("visibility", "hidden"); s.querySelectorAll("circle.on").forEach((c) => c.classList.remove("on")); };
    const idx = (e) => { const r = s.getBoundingClientRect(), px = e.clientX - r.left; return Math.max(0, Math.min(11, Math.round(((px - x(0)) / (x(11) - x(0))) * 11))); };
    // A click opens the year whose point is nearest the pointer in that month
    const pick = (i, py) => {
      const c = yrs.map((y) => ({ y: y.year, c: s.querySelector(`[data-y="${y.year}"] circle[data-i="${i}"]`) })).filter((z) => z.c);
      if (!c.length) return;
      c.sort((a, b) => (py == null ? b.y - a.y : Math.abs(a.c.cy.baseVal.value - py) - Math.abs(b.c.cy.baseVal.value - py)));
      onPick(c[0].y, i + 1, kind);
    };
    s.addEventListener("pointermove", (e) => show(idx(e)));
    s.addEventListener("pointerleave", hide);
    s.addEventListener("blur", hide);
    s.addEventListener("click", (e) => { const i = idx(e); show(i); if (e.pointerType !== "touch") pick(i, e.clientY - s.getBoundingClientRect().top); });
    s.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); show(Math.max(0, Math.min(11, at == null ? d.this_month - 1 : at + (e.key === "ArrowRight" ? 1 : -1)))); }
      else if (e.key === "Enter" && at != null) pick(at);
      else if (e.key === "Escape") hide();
    });
  }

  draw();
  el._ylRO?.disconnect();
  let w0 = el.clientWidth;
  el._ylRO = new ResizeObserver(() => { if (Math.abs(el.clientWidth - w0) > 8) { w0 = el.clientWidth; KINDS.forEach(([k]) => plot(k)); } });
  el._ylRO.observe(el);
}
