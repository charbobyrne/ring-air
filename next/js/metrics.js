// Derived health metrics from ~6-minute ring records. Pure functions, no DOM.
//
// Everything here is a personal wellness estimate, not a medical measurement.
// Methods (explained in the app's "How this works" sheets):
// - Sleep: the main overnight period of stillness (no steps, low activity) while
//   worn, confirmed by heart rate sitting below the day's waking level. Brief
//   restless spells inside it count as awake time, not as the end of sleep.
// - Resting HR: the lowest 30-minute rolling average during sleep (a common
//   definition; a single minimum is too noisy).
// - Baselines: median and spread of the previous 28 nights (robust to outliers),
//   shown once 5 nights exist; scores are "calibrating" until 14 nights.
// - Readiness: starts at 70 and moves with how last night compares with your own
//   baseline: HRV (log scale, as in HRV4Training-style methods), resting HR,
//   skin-temperature deviation and sleep duration. Each contributor's points are shown.

export const STEP_S = 360;            // nominal record spacing
// Activity (bytes 24–25) is a motion score capped at 150. On the real ring it sits at
// 150 while awake (even lying in bed using a phone) and mostly 0–60, briefly ~75,
// while asleep, with steps at 0. Still = no steps and activity at or below STILL_MAX.
export const STILL_MAX = 80;
// Active time = a record with a brisk walk's worth of steps (~10 a minute).
export const ACTIVE_STEPS = 60;
// The night ends at the first clear get-up once this much sleep has built up.
const GETUP_AFTER_S = 4 * 3600, GETUP_ACTIVITY = 140;
const MIN = 60;

const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
// Robust spread: 1.4826 × median absolute deviation ≈ SD for normal data.
// Smallest worthwhile change: differences under 0.5 SD are day-to-day noise and score 0.
const swc = (z, cap) => Math.sign(z) * Math.min(cap, Math.max(0, Math.abs(z) - 0.5));
const robustSD = a => { const m = median(a); if (m == null || a.length < 3) return null; return 1.4826 * median(a.map(x => Math.abs(x - m))) || null; };

export const dayKey = ms => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const startOfDay = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

// Normalise stored records (older ones from the first page may lack `worn`).
export function prepare(records) {
  return records
    .filter(r => r.realT != null)
    .map(r => {
      const worn = r.worn ?? (r.type !== 10 && r.type !== 100 && r.type !== 110 && r.hr != null && r.hr >= 25);
      return { ...r, worn, ms: r.realT * 1000, hr: worn ? r.hr : null, hrv: worn ? r.hrv : null,
        spo2: worn ? r.spo2 : null, skinMax: worn ? r.skinMax : null };
    })
    .sort((a, b) => a.ms - b.ms);
}

// ---------- Sleep ----------
// A "night" belongs to the morning it ends on: window 18:00 the day before → 14:00.
export function detectNight(recs, morningMs) {
  const end = startOfDay(morningMs) + 14 * 3600e3, start = end - 20 * 3600e3;
  const win = recs.filter(r => r.ms >= start && r.ms < end);
  if (!win.length) return null;
  // Waking reference HR: median of worn, active-ish records in the day before the window.
  const still = r => r.worn && (r.steps || 0) === 0 && (r.activity || 0) <= STILL_MAX;
  const getUp = r => r.worn && ((r.activity || 0) >= GETUP_ACTIVITY || (r.steps || 0) > 0);
  const dayRef = recs.filter(r => r.ms >= start - 10 * 3600e3 && r.ms < start + 4 * 3600e3 && r.hr != null).map(r => r.hr);
  // Without enough daytime data, use the awake (non-still) records in the window instead.
  // Never compare the night with itself: with no awake reference, skip the HR check.
  const awakeRef = win.filter(r => r.hr != null && !still(r)).map(r => r.hr);
  const refHR = dayRef.length >= 10 ? median(dayRef) : awakeRef.length >= 3 ? median(awakeRef) : null;
  // Runs of still records; join runs separated by up to ~30 min of restless, worn time
  // (a wake-up in the night), but a not-worn gap over 20 min ends the run.
  const JOIN_MS = 36 * MIN * 1000 + 30e3;
  const runs = [];
  let cur = null;
  for (const r of win) {
    if (still(r)) {
      if (cur && r.ms - cur.lastStill <= JOIN_MS && !cur.brokenByGap) { cur.recs.push(r); cur.lastStill = r.ms; }
      else { cur = { recs: [r], lastStill: r.ms, brokenByGap: false }; runs.push(cur); }
    } else if (cur) {
      if (!r.worn && r.ms - cur.lastStill > 20 * MIN * 1000) cur.brokenByGap = true;
      cur.recs.push(r);
    }
  }
  // Trim trailing non-still records, score runs by still time, require HR below waking level.
  let best = null;
  for (const run of runs) {
    while (run.recs.length && !still(run.recs[run.recs.length - 1])) run.recs.pop();
    // A short still bit (under 20 min) after the last wake-up is lying still awake
    // (e.g. holding the phone), not more sleep: end the night at that wake-up.
    // After 4 h+ of sleep, a clear get-up (full movement or steps) ends the night unless
    // it is followed by an hour of sleep before the next get-up or 2 h in total (a bathroom trip).
    // Lying still in bed in the morning looks like sleep to the ring, so short spells after
    // a get-up are treated as lying awake.
    let nSt = 0;
    for (let i = 0; i < run.recs.length; i++) {
      const r = run.recs[i];
      if (still(r)) { nSt++; continue; }
      if (nSt * STEP_S < GETUP_AFTER_S || !getUp(r)) continue;
      let after = 0, j = i + 1;
      while (j < run.recs.length && !still(run.recs[j])) j++;          // rest of this get-up spell
      for (; j < run.recs.length && !getUp(run.recs[j]); j++) if (still(run.recs[j])) after++;
      const rest = run.recs.slice(i + 1).filter(still).length;          // all sleep left after it
      if (after * STEP_S < 60 * MIN && rest * STEP_S < 120 * MIN) {
        run.recs.length = i;
        while (run.recs.length && !still(run.recs[run.recs.length - 1])) run.recs.pop();
        break;
      }
    }
    const lastAwake = run.recs.findLastIndex(r => !still(r));
    if (lastAwake > 0 && run.recs.length - 1 - lastAwake < 20 / 6) {
      run.recs.length = lastAwake;
      while (run.recs.length && !still(run.recs[run.recs.length - 1])) run.recs.pop();
    }
    const st = run.recs.filter(still);
    const dur = run.recs.length ? run.recs[run.recs.length - 1].ms - run.recs[0].ms + STEP_S * 1000 : 0;
    if (dur < 60 * MIN * 1000) continue;
    const hrs = st.map(r => r.hr).filter(x => x != null);
    // Sleeping HR typically sits 10–20% below waking HR; require at least ~5%.
    const hrOk = refHR == null || !hrs.length || median(hrs) <= refHR * 0.95;
    if (!hrOk) continue;
    if (!best || st.length > best.st.length) best = { run, st };
  }
  if (!best) return { morning: dayKey(morningMs), morningMs: startOfDay(morningMs), found: false, complete: Date.now() >= end, coverage: coverage(win, start, end),
    wornH: win.filter(r => r.worn).length * STEP_S / 3600 };
  const rs = best.run.recs;
  const onset = rs[0].ms, wake = rs[rs.length - 1].ms + STEP_S * 1000;
  const asleepMs = best.st.length * STEP_S * 1000;
  // Awake spells: consecutive non-still records inside the period.
  const segments = [];
  for (const r of rs) {
    const kind = !r.worn ? 'gap' : still(r) ? 'sleep' : 'awake';
    const last = segments[segments.length - 1];
    if (last && last.kind === kind) last.end = r.ms + STEP_S * 1000; else segments.push({ kind, start: r.ms, end: r.ms + STEP_S * 1000 });
  }
  const awakenings = segments.filter(s => s.kind === 'awake').length;
  const hrSeries = rs.filter(r => r.hr != null);
  // Resting HR: lowest 30-min (5-record) rolling mean.
  let rhr = null;
  for (let i = 0; i + 5 <= hrSeries.length; i++) {
    const w = hrSeries.slice(i, i + 5);
    if (w[4].ms - w[0].ms > 40 * MIN * 1000) continue;
    const m = mean(w.map(r => r.hr));
    if (rhr == null || m < rhr.v) rhr = { v: m, ms: w[2].ms };
  }
  if (!rhr && hrSeries.length) { const lo = hrSeries.reduce((a, b) => a.hr <= b.hr ? a : b); rhr = { v: lo.hr, ms: lo.ms }; }
  const hrvs = best.st.map(r => r.hrv).filter(x => x != null && x > 0);
  const temps = best.st.map(r => r.skinMax).filter(x => x != null);
  const spo2s = best.st.map(r => r.spo2).filter(x => x != null);
  // A night is complete once there is worn, awake data at least 30 min after it ends
  // (otherwise you may still be asleep and the night would be scored too early).
  const lastRec = recs[recs.length - 1];
  const complete = lastRec.ms >= wake + 30 * MIN * 1000 || Date.now() >= end;
  return {
    morning: dayKey(morningMs), morningMs: startOfDay(morningMs), found: true, complete, onset, wake,
    inBedMs: wake - onset, asleepMs, efficiency: asleepMs / (wake - onset),
    awakenings, segments, records: rs,
    rhr: rhr && Math.round(rhr.v), rhrAt: rhr && rhr.ms,
    // Nightly HRV = median of sleep records (robust), analysed on a log scale.
    hrv: hrvs.length ? Math.round(median(hrvs)) : null,
    lnHrv: hrvs.length ? median(hrvs.map(Math.log)) : null,
    temp: temps.length ? median(temps) : null,
    spo2: spo2s.length ? Math.round(mean(spo2s)) : null, spo2Min: spo2s.length ? Math.min(...spo2s) : null,
    coverage: coverage(rs, onset, wake),
  };
}

function coverage(recs, start, end) {
  const expected = Math.max(1, Math.round((end - start) / (STEP_S * 1000)));
  return clamp(recs.filter(r => r.worn).length / expected, 0, 1);
}

// All nights covered by the records, newest last.
export function allNights(recs) {
  if (!recs.length) return [];
  const nights = [];
  const first = startOfDay(recs[0].ms), last = startOfDay(recs[recs.length - 1].ms);
  for (let d = first; d <= last; d += 86400e3) {
    const n = detectNight(recs, d + 12 * 3600e3);
    if (n) nights.push(n);
  }
  return nights;
}

// ---------- Baselines ----------
const BASE_WINDOW = 28, BASE_MIN = 5, CALIBRATED = 14;
export function baselineFor(nights, i, key) {
  const prior = nights.slice(Math.max(0, i - BASE_WINDOW), i).filter(n => n.found && n[key] != null).map(n => n[key]);
  if (prior.length < BASE_MIN) return { n: prior.length, ready: false };
  const m = median(prior), sd = robustSD(prior);
  return { n: prior.length, ready: true, median: m, sd: sd || Math.abs(m) * 0.05 || 1, calibrated: prior.length >= CALIBRATED };
}
export const BASELINE = { window: BASE_WINDOW, min: BASE_MIN, calibrated: CALIBRATED };

// ---------- Readiness ----------
export function readiness(nights, i) {
  const n = nights[i];
  if (!n || !n.found || n.complete === false) return null;
  const b = { lnHrv: baselineFor(nights, i, 'lnHrv'), rhr: baselineFor(nights, i, 'rhr'), temp: baselineFor(nights, i, 'temp'),
    asleepMs: baselineFor(nights, i, 'asleepMs') };
  const parts = [];
  if (n.lnHrv != null && b.lnHrv.ready) {
    const z = (n.lnHrv - b.lnHrv.median) / b.lnHrv.sd;
    parts.push({ key: 'hrv', label: 'HRV', value: n.hrv, unit: 'ms', usual: Math.round(Math.exp(b.lnHrv.median)), z, pts: Math.round(swc(z, 2) * 10) });
  }
  if (n.rhr != null && b.rhr.ready) {
    const z = (n.rhr - b.rhr.median) / Math.max(b.rhr.sd, 1);
    parts.push({ key: 'rhr', label: 'Resting HR', value: n.rhr, unit: 'bpm', usual: Math.round(b.rhr.median), z, pts: Math.round(swc(-z, 2) * 7.5) });
  }
  if (n.temp != null && b.temp.ready) {
    const dev = n.temp - b.temp.median;
    parts.push({ key: 'temp', label: 'Skin temp', value: dev, unit: '°C' /* shown in °F by the app */, usual: 0, dev, pts: -Math.round(clamp((Math.abs(dev) - 0.2) / 0.6, 0, 1) * 10) });
  }
  const h = n.asleepMs / 3600e3;
  parts.push({ key: 'sleep', label: 'Sleep', value: h, unit: 'h', usual: b.asleepMs.ready ? b.asleepMs.median / 3600e3 : null,
    pts: Math.round(clamp((h - 7) / 1.5, -1, 0.5) * 15) });
  const baselineNights = b.lnHrv.n;
  const score = clamp(Math.round(70 + parts.reduce((a, p) => a + p.pts, 0)), 1, 100);
  const confidence = baselineNights < BASE_MIN || n.coverage < 0.6 ? 'low' : baselineNights < CALIBRATED || n.coverage < 0.85 ? 'medium' : 'high';
  const label = score >= 80 ? 'Primed' : score >= 60 ? 'Steady' : 'Ease off';
  const top = [...parts].sort((a, c) => Math.abs(c.pts) - Math.abs(a.pts))[0];
  return { score, label, parts, confidence, baselineNights, calibrating: baselineNights < CALIBRATED, top };
}

// ---------- Days ----------
export function dayStats(recs, dayMs) {
  const s = startOfDay(dayMs), e = s + 86400e3;
  const day = recs.filter(r => r.ms >= s && r.ms < e);
  const worn = day.filter(r => r.worn);
  const hourly = Array.from({ length: 24 }, () => 0);
  for (const r of day) hourly[new Date(r.ms).getHours()] += r.steps || 0;
  return {
    key: dayKey(s), start: s,
    steps: day.reduce((a, r) => a + (r.steps || 0), 0),
    activeMin: worn.filter(r => (r.steps || 0) >= ACTIVE_STEPS).length * STEP_S / 60,
    wornH: worn.length * STEP_S / 3600,
    avgHr: worn.length ? Math.round(mean(worn.map(r => r.hr).filter(x => x != null))) : null,
    hourly,
    records: day.length,
  };
}

// ---------- Insights (max 3, calm wording, never diagnostic) ----------
export function insights(nights, days) {
  const out = [];
  const found = nights.filter(n => n.found && n.complete !== false);
  // HRV below usual several nights running.
  let below = 0;
  for (let i = nights.length - 1; i >= 0 && below < 7; i--) {
    const n = nights[i]; if (!n.found || n.lnHrv == null) break;
    const b = baselineFor(nights, i, 'lnHrv'); if (!b.ready) break;
    if (n.lnHrv < b.median - b.sd) below++; else break;
  }
  if (below >= 2) out.push({ tone: 'notice', text: `HRV has been under your usual range ${below} nights running. Lighter days and earlier nights tend to help it recover.`, link: 'trends' });
  const ln = found[found.length - 1];
  if (ln) {
    const i = nights.indexOf(ln);
    const bt = baselineFor(nights, i, 'temp');
    if (ln.temp != null && bt.ready && Math.abs(ln.temp - bt.median) >= 0.5)
      out.push({ tone: 'notice', text: `Skin temperature was ${(Math.abs(ln.temp - bt.median) * 1.8).toFixed(1)} °F ${ln.temp > bt.median ? 'above' : 'below'} your usual last night. Room temperature, alcohol or a cold coming on can all do this.`, link: 'sleep' });
    if (ln.asleepMs < 6 * 3600e3) out.push({ tone: 'notice', text: `You slept ${fmtH(ln.asleepMs)} last night, under 6 hours.`, link: 'sleep' });
  }
  const recent = found.slice(-7);
  if (recent.length >= 5) {
    const onsets = recent.map(n => { const d = new Date(n.onset); let m = d.getHours() * 60 + d.getMinutes(); if (m < 12 * 60) m += 1440; return m; });
    const spread = Math.max(...onsets) - Math.min(...onsets);
    if (spread <= 45) out.push({ tone: 'good', text: `Your bedtime has stayed within ${spread} minutes all week. Consistency like that supports sleep quality.`, link: 'sleep' });
    else if (spread >= 120) out.push({ tone: 'neutral', text: `Bedtimes varied by ${Math.round(spread / 60 * 10) / 10} h this week. A steadier schedule often improves how rested you feel.`, link: 'sleep' });
  }
  const full = days.filter(d => d.wornH >= 12);
  if (full.length >= 4) {
    const today = days[days.length - 1], avg = mean(full.slice(0, -1).map(d => d.steps));
    if (today && avg && new Date().getHours() >= 18 && today.steps > avg * 1.3) out.push({ tone: 'good', text: `${today.steps.toLocaleString()} steps today, well above your recent average of ${Math.round(avg).toLocaleString()}.`, link: 'trends' });
  }
  return out.slice(0, 3);
}

export const fmtH = ms => { const m = Math.round(ms / 60000); return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`; };

// ---------- Weekly summary (calendar weeks, Monday start) ----------
export const weekStart = ms => { const d = new Date(startOfDay(ms)); d.setDate(d.getDate() - (d.getDay() + 6) % 7); return d.getTime(); };
export const addDays = (ms, n) => { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); };

export function weekSummary(nights, scores, days, startMs, stepGoal) {
  const end = addDays(startMs, 7), now = Date.now();
  const idx = nights.map((_, i) => i).filter(i => nights[i].morningMs >= startMs && nights[i].morningMs < end);
  const ns = idx.map(i => nights[i]).filter(n => n.found && n.complete !== false);
  const sc = idx.map(i => scores[i]).filter(Boolean).map(s => s.score);
  // Only finished days count, so a half-day of steps never drags the average down.
  const ds = days.filter(d => d.start >= startMs && d.start < end && d.records > 0 && addDays(d.start, 1) <= now);
  const avgOf = (arr, k) => { const v = arr.map(x => x[k]).filter(x => x != null); return v.length ? mean(v) : null; };
  let best = null;
  for (const n of ns) if (!best || n.asleepMs > best.asleepMs) best = n;
  // Bedtime spread: minutes after noon, so 11 PM and 1 AM sit next to each other.
  const onsets = ns.map(n => { const d = new Date(n.onset); let m = d.getHours() * 60 + d.getMinutes(); if (m < 12 * 60) m += 1440; return m; });
  let elapsed = 0;
  for (let t = startMs; t < end && t <= now; t = addDays(t, 1)) elapsed++;
  return {
    start: startMs, end, elapsedDays: elapsed, complete: end <= now,
    nights: ns.length, asleepMs: avgOf(ns, 'asleepMs'), rhr: avgOf(ns, 'rhr'), hrv: avgOf(ns, 'hrv'),
    efficiency: avgOf(ns, 'efficiency'), readiness: sc.length ? mean(sc) : null,
    steps: ds.length ? mean(ds.map(d => d.steps)) : null, daysWithData: ds.length,
    goalDays: ds.filter(d => d.steps >= stepGoal).length,
    wornH: ds.reduce((a, d) => a + d.wornH, 0),
    best, bedSpread: onsets.length >= 3 ? Math.max(...onsets) - Math.min(...onsets) : null,
  };
}

// Change vs the previous week, judged against a "meaningful" threshold per metric.
// better: +1 when higher is better, -1 when lower is better.
export const WEEK_METRICS = [
  { key: 'asleepMs', label: 'Sleep', better: 1, min: 15 * 60e3 },
  { key: 'readiness', label: 'Readiness', better: 1, min: 5 },
  { key: 'rhr', label: 'Resting HR', better: -1, min: 1.5 },
  { key: 'hrv', label: 'HRV', better: 1, min: 3 },
  { key: 'steps', label: 'Steps', better: 1, min: 1000 },
];
export function weekDelta(cur, prev, m) {
  if (cur[m.key] == null || prev?.[m.key] == null) return null;
  const d = cur[m.key] - prev[m.key];
  return { d, tone: Math.abs(d) < m.min ? 'same' : Math.sign(d) === m.better ? 'good' : 'notice' };
}
