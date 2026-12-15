// Hand-written SVG charts. One series per chart, one y-axis, recessive grid,
// personal-range bands, tap/hover to read values, and an aria-label that states
// the finding. Colours come from CSS variables (validated palette).

const NS = 'http://www.w3.org/2000/svg';
export function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) if (attrs[k] != null) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
}
export const fmtClock = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const fmtHour = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric' });
export const fmtDay = ms => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
export const fmtWeekday = ms => new Date(ms).toLocaleDateString([], { weekday: 'short' });

function niceTicks(lo, hi, n = 3) {
  if (!(hi > lo)) { lo -= 1; hi += 1; }
  const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw * 0.999);
  const a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step;
  const t = []; for (let v = a; v <= b + step / 2; v += step) t.push(+v.toFixed(6));
  return t;
}

function frame({ W = 340, H = 150, ML = 32, MR = 8, MT = 10, MB = 22, from, to, yTicks, xTicks, fmtY = v => v, aria }) {
  const box = document.createElement('div'); box.className = 'chart';
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': aria }, box);
  const g = el('g', { 'aria-hidden': 'true' }, svg);
  const x = t => ML + (t - from) / (to - from) * (W - ML - MR);
  const y0 = yTicks[0], y1 = yTicks[yTicks.length - 1];
  const y = v => MT + (1 - (v - y0) / (y1 - y0)) * (H - MT - MB);
  for (const v of yTicks) {
    el('line', { x1: ML, x2: W - MR, y1: y(v), y2: y(v), stroke: 'var(--grid)', 'stroke-width': 1 }, g);
    el('text', { x: ML - 6, y: y(v) + 3.5, 'text-anchor': 'end' }, g).textContent = fmtY(v);
  }
  for (const [t, label, anchor] of xTicks) el('text', { x: x(t), y: H - 6, 'text-anchor': anchor || 'middle' }, g).textContent = label;
  const tip = document.createElement('div'); tip.className = 'tip'; tip.hidden = true; box.appendChild(tip);
  return { box, svg, g, x, y, tip, W, H, ML, MR, MT, MB };
}

function timeTicks(from, to) {
  const span = to - from, out = [];
  if (span <= 36 * 3600e3) {
    const stepH = span <= 14 * 3600e3 ? 2 : span <= 26 * 3600e3 ? 6 : 12;
    const d = new Date(from); d.setMinutes(0, 0, 0); d.setHours(Math.ceil(d.getHours() / stepH) * stepH);
    for (let t = d.getTime(); t <= to; t += stepH * 3600e3) if (t >= from) out.push([t, fmtHour(t)]);
  } else {
    const days = span / 86400e3, every = days <= 8 ? 1 : days <= 16 ? 2 : days <= 35 ? 7 : 14;
    const d = new Date(to); d.setHours(0, 0, 0, 0);
    for (let t = d.getTime(); t >= from; t -= every * 86400e3) out.unshift([t, every === 1 ? fmtWeekday(t) : fmtDay(t)]);
  }
  // keep labels from crowding
  while (out.length > 6) out.splice(1, 1);
  return out;
}

// Crosshair + nearest-point tooltip. points: [{t, v?, y?, label}]
function hover(f, points, html) {
  const { svg, x, y, tip, box, MT, H, MB } = f;
  const cross = el('line', { y1: MT, y2: H - MB, stroke: 'var(--text-3)', 'stroke-width': 1, visibility: 'hidden', 'aria-hidden': 'true' }, svg);
  const dot = el('circle', { r: 5, fill: 'var(--accent)', stroke: 'var(--card)', 'stroke-width': 2, visibility: 'hidden', 'aria-hidden': 'true' }, svg);
  const hit = el('rect', { x: 0, y: 0, width: f.W, height: f.H, fill: 'transparent' }, svg);
  const show = ev => {
    const r = svg.getBoundingClientRect();
    const sx = (ev.clientX - r.left) * f.W / r.width;
    let best = null, bd = Infinity;
    for (const p of points) { const d = Math.abs((p.x ?? x(p.t)) - sx); if (d < bd) { bd = d; best = p; } }
    if (!best || bd > 28) return hide();
    const px = best.x ?? x(best.t), py = best.y ?? y(best.v);
    cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', px); dot.setAttribute('cy', py); dot.setAttribute('visibility', best.noDot ? 'hidden' : 'visible');
    dot.setAttribute('fill', best.color || 'var(--accent)');
    tip.innerHTML = html(best);
    const left = px * r.width / f.W;
    tip.style.left = `${Math.min(Math.max(left, 70), r.width - 70)}px`;
    tip.style.top = `${py * r.height / f.H}px`;
    tip.hidden = false;
  };
  const hide = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.hidden = true; };
  hit.addEventListener('pointermove', show);
  hit.addEventListener('pointerdown', show);
  hit.addEventListener('pointerleave', hide);
}

// Line over time, with optional personal-range band {lo, hi} and gap breaking.
export function lineChart({ points, from, to, band, span, unit = '', digits = 0, gapMs = 20 * 60e3, aria, color = 'var(--accent)', H = 150, yMin, yMax, fmtTip, dots = false }) {
  const vals = points.map(p => p.v).concat(band ? [band.lo, band.hi] : []);
  // yMin/yMax fix the axis; span = [lo, hi] only guarantees at least that range.
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (span) { lo = Math.min(lo, span[0]); hi = Math.max(hi, span[1]); }
  const pad = yMin != null || yMax != null ? 0 : (hi - lo) * 0.08 || 1;
  const ticks = niceTicks(yMin ?? lo - pad, yMax ?? hi + pad);
  const step = ticks[1] - ticks[0];
  const f = frame({ H, from, to, yTicks: ticks, xTicks: timeTicks(from, to), fmtY: v => step < 1 ? v.toFixed(step < 0.1 ? 2 : 1).replace('-', '−') : String(v).replace('-', '−'), aria });
  if (band) el('rect', { x: f.ML, width: f.W - f.ML - f.MR, y: f.y(band.hi), height: Math.max(1, f.y(band.lo) - f.y(band.hi)), fill: 'var(--band)', rx: 3 }, f.g);
  let d = '', prev = null;
  const lone = [];
  points.forEach((p, i) => {
    const gap = !prev || p.t - prev.t > gapMs;
    const nextGap = i === points.length - 1 || points[i + 1].t - p.t > gapMs;
    if (gap && nextGap) lone.push(p);
    d += `${gap ? 'M' : 'L'}${f.x(p.t).toFixed(1)},${f.y(p.v).toFixed(1)}`;
    prev = p;
  });
  el('path', { d, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, f.g);
  for (const p of (dots ? points : lone)) el('circle', { cx: f.x(p.t), cy: f.y(p.v), r: 4, fill: color, stroke: 'var(--card)', 'stroke-width': 2 }, f.g);
  const last = points[points.length - 1];
  if (last && !dots) el('circle', { cx: f.x(last.t), cy: f.y(last.v), r: 4, fill: color, stroke: 'var(--card)', 'stroke-width': 2 }, f.g);
  hover(f, points.map(p => ({ ...p, color })), fmtTip || (p => `<b>${p.v.toFixed(digits)}</b> ${unit} · ${fmtDay(p.t)} ${fmtClock(p.t)}`));
  return f.box;
}

// Bars: [{t, v}] each spanning bucketMs. Optional goal line (dashed reference).
export function barChart({ bars, from, to, bucketMs, goal, minMax = 1, aria, color = 'var(--accent)', H = 150, fmtTip, unit = '' }) {
  const max = Math.max(minMax, ...bars.map(b => b.v), goal || 0);
  const f = frame({ H, from, to, yTicks: niceTicks(0, max), xTicks: timeTicks(from, to), fmtY: v => v >= 1000 ? `${v / 1000}k` : v, aria });
  const slot = f.x(from + bucketMs) - f.x(from);
  const bw = Math.max(2, Math.min(22, slot - 3));
  const base = f.y(0);
  const pts = [];
  for (const b of bars) {
    const cx = f.x(b.t + bucketMs / 2);
    if (b.v > 0) {
      const top = f.y(b.v), r = Math.min(4, bw / 2, base - top), l = cx - bw / 2, rr = cx + bw / 2;
      el('path', { d: `M${l},${base}V${top + r}Q${l},${top} ${l + r},${top}H${rr - r}Q${rr},${top} ${rr},${top + r}V${base}Z`, fill: b.color || color, opacity: b.dim ? .45 : 1 }, f.g);
    }
    pts.push({ ...b, x: cx, y: b.v > 0 ? f.y(b.v) : base, noDot: true });
  }
  if (goal) {
    el('line', { x1: f.ML, x2: f.W - f.MR, y1: f.y(goal), y2: f.y(goal), stroke: 'var(--text-3)', 'stroke-width': 1.5, 'stroke-dasharray': '6 4' }, f.g);
    el('text', { x: f.W - f.MR, y: f.y(goal) - 5, 'text-anchor': 'end' }, f.g).textContent = `Goal ${goal.toLocaleString()}`;
  }
  hover(f, pts, fmtTip || (b => `<b>${b.v.toLocaleString()}</b> ${unit} · ${fmtDay(b.t)}`));
  return f.box;
}

// Sleep ribbon: blocks of asleep / awake / not worn, with heart rate underneath.
export function sleepRibbon({ segments, start, end, hr = [], rhrAt, aria, compact = false }) {
  const W = 340, H = compact ? 46 : 150, ML = 8, MR = 8, rowY = 8, rowH = compact ? 22 : 30;
  const box = document.createElement('div'); box.className = 'chart';
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': aria }, box);
  const g = el('g', { 'aria-hidden': 'true' }, svg);
  const defs = el('defs', {}, svg);
  const pat = el('pattern', { id: `hatch-${Math.random().toString(36).slice(2, 7)}`, width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, defs);
  el('line', { x1: 0, y1: 0, x2: 0, y2: 6, stroke: 'var(--text-3)', 'stroke-width': 2, opacity: .6 }, pat);
  const x = t => ML + (t - start) / (end - start) * (W - ML - MR);
  el('rect', { x: ML, y: rowY, width: W - ML - MR, height: rowH, rx: rowH / 2, fill: 'var(--card-2)' }, g);
  const fills = { sleep: 'var(--sleep)', awake: 'var(--notice)', gap: `url(#${pat.id})` };
  for (const s of segments) {
    const x0 = x(Math.max(s.start, start)), x1 = x(Math.min(s.end, end));
    if (x1 - x0 < .5) continue;
    el('rect', { x: x0 + .5, y: rowY + (s.kind === 'sleep' ? 0 : rowH * .2), width: Math.max(1, x1 - x0 - 1), height: s.kind === 'sleep' ? rowH : rowH * .6, rx: 4, fill: fills[s.kind], opacity: s.kind === 'awake' ? .85 : 1 }, g);
  }
  const pts = [];
  if (!compact && hr.length) {
    const top = rowY + rowH + 16, bottom = H - 20;
    const vals = hr.map(p => p.v), lo = Math.min(...vals) - 2, hi = Math.max(...vals) + 2;
    const y = v => bottom - (v - lo) / (hi - lo) * (bottom - top);
    let d = '', prev = null;
    for (const p of hr) { const gap = !prev || p.t - prev.t > 20 * 60e3; d += `${gap ? 'M' : 'L'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`; prev = p; pts.push({ ...p, x: x(p.t), y: y(p.v), color: 'var(--accent)' }); }
    el('text', { x: ML, y: top - 4 }, g).textContent = `Heart rate ${Math.round(lo + 2)}–${Math.round(hi - 2)} bpm`;
    el('path', { d, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2, 'stroke-linejoin': 'round' }, g);
    if (rhrAt) { const p = hr.reduce((a, b) => Math.abs(b.t - rhrAt) < Math.abs(a.t - rhrAt) ? b : a); el('circle', { cx: x(p.t), cy: y(p.v), r: 4.5, fill: 'var(--accent)', stroke: 'var(--card)', 'stroke-width': 2 }, g); }
    el('text', { x: ML, y: H - 4, 'text-anchor': 'start' }, g).textContent = fmtClock(start);
    el('text', { x: W - MR, y: H - 4, 'text-anchor': 'end' }, g).textContent = fmtClock(end);
    const mid = start + (end - start) / 2;
    el('text', { x: x(mid), y: H - 4, 'text-anchor': 'middle' }, g).textContent = fmtClock(mid);
    const tip = document.createElement('div'); tip.className = 'tip'; tip.hidden = true; box.appendChild(tip);
    hover({ box, svg, x, y: v => v, tip, W, H, MT: rowY, MB: 20 }, pts, p => `<b>${p.v}</b> bpm · ${fmtClock(p.t)}`);
  }
  return box;
}

// Several nights stacked as rows on a shared 20:00 → 12:00 clock: shows consistency.
export function sleepBarcode({ nights, aria }) {
  const W = 340, rowH = 14, gap = 6, ML = 40, MR = 8, MT = 4, MB = 18;
  const H = MT + nights.length * (rowH + gap) + MB;
  const box = document.createElement('div'); box.className = 'chart';
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': aria }, box);
  const g = el('g', { 'aria-hidden': 'true' }, svg);
  const SPAN = 16 * 3600e3; // 20:00 → 12:00
  const x = (ms, base) => ML + (ms - base) / SPAN * (W - ML - MR);
  nights.forEach((n, i) => {
    const y = MT + i * (rowH + gap);
    const m = new Date(n.morningMs); m.setHours(0, 0, 0, 0);
    const base = m.getTime() - 4 * 3600e3;
    el('text', { x: ML - 6, y: y + rowH - 3, 'text-anchor': 'end' }, g).textContent = fmtWeekday(m.getTime());
    el('rect', { x: ML, y, width: W - ML - MR, height: rowH, rx: rowH / 2, fill: 'var(--card-2)' }, g);
    if (!n.found) return;
    for (const s of n.segments) {
      if (s.kind !== 'sleep') continue;
      const x0 = Math.max(ML, x(s.start, base)), x1 = Math.min(W - MR, x(s.end, base));
      if (x1 > x0) el('rect', { x: x0, y, width: x1 - x0, height: rowH, rx: 3, fill: 'var(--sleep)' }, g);
    }
  });
  const yb = H - 4;
  for (const [h, label] of [[20, '8 PM'], [24, '12 AM'], [28, '4 AM'], [32, '8 AM'], [36, '12 PM']]) {
    const xx = ML + (h - 20) / 16 * (W - ML - MR);
    el('text', { x: xx, y: yb, 'text-anchor': h === 20 ? 'start' : h === 36 ? 'end' : 'middle' }, g).textContent = label;
  }
  return box;
}

// Tiny trend line with a faint band, no axes.
export function sparkline({ values, band, W = 96, H = 30 }) {
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, 'aria-hidden': 'true' });
  const vs = values.filter(v => v != null);
  if (vs.length < 2) return svg;
  const all = vs.concat(band ? [band.lo, band.hi] : []);
  const lo = Math.min(...all), hi = Math.max(...all), p = 3;
  const x = i => p + i / (values.length - 1) * (W - 2 * p), y = v => H - p - (v - lo) / ((hi - lo) || 1) * (H - 2 * p);
  if (band) el('rect', { x: 0, width: W, y: y(band.hi), height: Math.max(1, y(band.lo) - y(band.hi)), fill: 'var(--band)', rx: 2 }, svg);
  let d = '', started = false;
  values.forEach((v, i) => { if (v == null) { started = false; return; } d += `${started ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`; started = true; });
  el('path', { d, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, svg);
  const li = values.length - 1;
  if (values[li] != null) el('circle', { cx: x(li), cy: y(values[li]), r: 3, fill: 'var(--accent)' }, svg);
  return svg;
}

// Accessible data table in a <details>.
export function dataTable(caption, cols, rows) {
  const d = document.createElement('details'); d.className = 'data';
  const s = document.createElement('summary'); s.textContent = 'Show data'; d.appendChild(s);
  const t = document.createElement('table');
  const cap = document.createElement('caption'); cap.className = 'sr-only'; cap.textContent = caption; t.appendChild(cap);
  const hr = t.insertRow(); for (const c of cols) { const th = document.createElement('th'); th.textContent = c; hr.appendChild(th); }
  for (const r of rows) { const tr = t.insertRow(); for (const c of r) tr.insertCell().textContent = c; }
  d.appendChild(t);
  return d;
}
