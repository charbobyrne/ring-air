// Simulated records for demo mode (?demo). Everything shown from this is labelled
// "Demo data" in the UI. Deterministic: the same seed gives the same two weeks.

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function demoRecords(days = 14, seed = 7) {
  const r = rng(seed);
  const STEP = 360;
  // End at the most recent 9:30 AM so the demo always shows a finished night.
  const end = new Date(); if (end.getHours() * 60 + end.getMinutes() < 9 * 60 + 30) end.setDate(end.getDate() - 1);
  end.setHours(9, 30, 0, 0);
  const now = Math.floor(Math.min(Date.now(), end.getTime()) / 1000 / STEP) * STEP;
  const start = now - days * 86400;
  const recs = [];
  // Per-night plan: bedtime ~23:00±40m, wake ~7:00±40m, a couple of brief wakes.
  const nights = new Map();
  const nightFor = dayKey => {
    if (!nights.has(dayKey)) {
      const bed = 23 * 60 - 20 + Math.round((r() - 0.4) * 80);         // minutes after midnight (can exceed 24h)
      const wake = 24 * 60 + 7 * 60 + Math.round((r() - 0.5) * 80);
      const wakes = [0, 1].map(() => bed + 90 + Math.round(r() * (wake - bed - 150)));
      const quality = 0.75 + r() * 0.35;                              // drives HRV/RHR
      nights.set(dayKey, { bed, wake, wakes, quality, workout: r() < 0.35 ? 17 * 60 + Math.round(r() * 120) : null });
    }
    return nights.get(dayKey);
  };
  let idx = 20000;
  for (let t = start; t <= now; t += STEP) {
    const d = new Date(t * 1000);
    const mins = d.getHours() * 60 + d.getMinutes();
    const dayKey = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const prevKey = dayKey - 86400000;
    const tonight = nightFor(dayKey), lastNight = nightFor(prevKey);
    // asleep if after tonight's bedtime, or before last night's wake time (mins + 24h)
    let night = null;
    if (mins >= tonight.bed) night = { n: tonight, m: mins };
    else if (mins + 1440 < lastNight.wake) night = { n: lastNight, m: mins + 1440 };
    const briefWake = night && night.n.wakes.some(w => Math.abs(night.m - w) < 8);
    const asleep = night && !briefWake;
    const showering = !night && Math.abs(mins - 7.5 * 60) < 15;
    const charging = !night && d.getDay() === 0 && Math.abs(mins - 13 * 60) < 40;
    const workout = !night && tonight.workout && mins >= tonight.workout && mins < tonight.workout + 45;
    const rec = { idx: idx++, ringT: t, realT: t, type: 1, hr: null, hrv: null, spo2: null, skinMax: null, skinMin: null, activity: 0, steps: 0, stress: null, raw: '', demo: true };
    if (charging) { rec.type = 10; }
    else if (showering) { rec.type = 100; }
    else if (asleep) {
      const q = night.n.quality;
      const depth = Math.sin(Math.PI * (night.m - night.n.bed) / (night.n.wake - night.n.bed)); // 0..1..0
      rec.hr = Math.round(62 - 12 * depth * q + r() * 3);
      rec.hrv = Math.round(45 + 30 * depth * q + r() * 8);
      rec.spo2 = Math.round(95 + r() * 3);
      rec.skinMax = +(34.6 + 0.7 * depth + r() * 0.15).toFixed(2); rec.skinMin = +(rec.skinMax - 0.2).toFixed(2);
      rec.activity = Math.round(r() < 0.8 ? r() * 30 : 30 + r() * 45); // like the real ring: mostly low, some twitches
    } else {
      const walk = r() < 0.1;
      rec.type = workout ? 5 : 1;
      rec.hr = Math.round((workout ? 128 + r() * 30 : walk ? 88 + r() * 15 : 66 + r() * 12));
      rec.hrv = Math.round(workout ? 18 + r() * 8 : 34 + r() * 18);
      rec.spo2 = r() < 0.3 ? Math.round(96 + r() * 3) : null;
      rec.skinMax = +(33.2 + r() * 0.8).toFixed(2); rec.skinMin = +(rec.skinMax - 0.3).toFixed(2);
      rec.activity = Math.round(workout || walk ? 150 : r() < 0.85 ? 150 : 90 + r() * 60); // awake reads at the 150 cap
      rec.steps = Math.round(workout ? 450 + r() * 250 : walk ? 150 + r() * 250 : r() * 30);
      rec.stress = r() < 0.5 ? Math.round(20 + r() * 50) : null;
    }
    recs.push(rec);
  }
  return recs;
}
