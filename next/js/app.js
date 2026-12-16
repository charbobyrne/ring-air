// IncredibleRing app shell: state, routing and the four screens.
import { Ring } from './ring.js';
import * as store from './store.js';
import * as M from './metrics.js';
import * as C from './charts.js';
import { demoRecords } from './demo.js';
import { log, logBus, logLines, errText, fmtDur } from './util.js';
import { TYPES } from './protocol.js';

const $ = id => document.getElementById(id);
const h = (strings, ...vals) => strings.reduce((a, s, i) => a + s + (i < vals.length ? vals[i] ?? '' : ''), '');
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const node = html => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };

const ring = new Ring();
const S = {
  tab: 'today', demo: false, name: null,
  recs: [], nights: [], days: [], scores: [],
  sleepIdx: null, trendDays: 30, weekOffset: null,
  sync: { phase: 'idle', done: 0, total: 0 },
  stepGoal: store.getPref('stepGoal', 8000),
  theme: store.getPref('theme', 'system'),
};

// ---------- Boot ----------
function applyTheme() {
  if (S.theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = S.theme;
}
async function loadData() {
  S.demo = new URLSearchParams(location.search).has('demo') || store.getPref('demo', false);
  $('demoBanner').hidden = !S.demo;
  S.name = ring.name || store.lastRing();
  let raw = [];
  if (S.demo) raw = demoRecords(30);
  else if (S.name) { try { raw = await store.allRecords(S.name); } catch (e) { log(`Could not read saved data: ${errText(e)}`, 'warn'); } }
  // Your history starts at a fixed record. Older records (from before you had the ring)
  // stay stored but are never shown or analysed.
  S.start = S.demo || !S.name ? null : historyStart(S.name);
  S.hidden = 0;
  if (S.start != null) { const n = raw.length; raw = raw.filter(r => r.idx >= S.start); S.hidden = n - raw.length; }
  S.recs = M.prepare(raw);
  S.nights = M.allNights(S.recs);
  S.scores = S.nights.map((_, i) => M.readiness(S.nights, i));
  const today = M.startOfDay(Date.now());
  S.days = [];
  if (S.recs.length) for (let d = Math.max(M.startOfDay(S.recs[0].ms), today - 89 * 86400e3); d <= today; d += 86400e3) S.days.push(M.dayStats(S.recs, d));
  if (S.sleepIdx == null || S.sleepIdx >= S.nights.length) S.sleepIdx = latestNightIdx();
}
// Defaults to the record after the first clock set (that is when you started with the ring),
// then stays fixed even if the clock is set again later.
function historyStart(name) {
  let v = store.getPref(`historyStart:${name}`, null);
  if (v == null) {
    const segs = store.loadSegments(name);
    if (segs.length) { v = segs[0].upToIndex + 1; store.setPref(`historyStart:${name}`, v); }
  }
  return v;
}
const latestNightIdx = () => { for (let i = S.nights.length - 1; i >= 0; i--) if (S.nights[i].found && S.nights[i].complete !== false) return i; return S.nights.length - 1; };

function renderAll() {
  renderHeader();
  renderToday(); renderSleep(); renderTrends(); renderRing();
}

// ---------- Routing ----------
const TITLES = { today: 'Today', sleep: 'Sleep', trends: 'Trends', ring: 'Ring' };
function go(tab, push = true) {
  if (!TITLES[tab]) tab = 'today';
  S.tab = tab;
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  for (const s of document.querySelectorAll('.screen')) s.classList.toggle('active', s.id === `screen-${tab}`);
  $('topTitle').textContent = TITLES[tab];
  if (push && location.hash !== `#${tab}`) history.replaceState(null, '', `#${tab}${location.search ? '' : ''}`);
  window.scrollTo({ top: 0 });
}
document.querySelector('.tabs').addEventListener('click', e => { const b = e.target.closest('button[data-tab]'); if (b) go(b.dataset.tab); });
window.addEventListener('hashchange', () => go(location.hash.slice(1), false));

// ---------- Header / status ----------
function lastSyncAt() { return S.name ? store.getPref(`lastSync:${S.name}`, null) : null; }
function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}
function renderHeader() {
  $('topDate').textContent = new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
  const chip = $('statusChip'), txt = $('statusText');
  chip.className = 'chip';
  const ls = lastSyncAt();
  if (S.demo && !ring.connected) { txt.textContent = 'Demo mode'; return; }
  if (S.sync.phase === 'syncing') { chip.classList.add('busy'); txt.textContent = S.sync.total ? `Syncing ${S.sync.done}/${S.sync.total}` : 'Syncing…'; }
  else if (S.sync.phase === 'connecting') { chip.classList.add('busy'); txt.textContent = 'Connecting…'; }
  else if (S.sync.phase === 'error') { chip.classList.add('err'); txt.textContent = 'Sync failed · retry'; }
  else if (ring.connected) { chip.classList.add('on'); txt.textContent = `${ls ? `Synced ${ago(ls)}` : 'Connected'}${ring.state ? ` · ${ring.state.battery}%` : ''}`; }
  else txt.textContent = ls ? `Synced ${ago(ls)} · Sync` : 'Connect ring';
}
$('statusChip').addEventListener('click', () => connectAndSync());

// ---------- Connect & sync ----------
async function connectAndSync() {
  if (S.sync.phase === 'syncing' || S.sync.phase === 'connecting') return;
  if (S.demo) { toast('Demo mode is on. Switch it off under Ring → Settings to use your ring.'); return; }
  try {
    if (!ring.connected) {
      if (!ring.available) { go('ring'); toast('This browser has no Bluetooth. On iPhone, open this page in Bluefy.'); return; }
      S.sync.phase = 'connecting'; renderHeader();
      await ring.connect();
    }
    S.sync = { phase: 'syncing', done: 0, total: 0 }; renderHeader();
    const res = await ring.sync(p => { S.sync.done = p.done; S.sync.total = p.total; renderHeader(); });
    store.setPref(`lastSync:${ring.name}`, Date.now());
    S.sync.phase = 'idle';
    await loadData(); renderAll();
    const msg = res.upToDate && !res.saved ? 'Already up to date' : `Synced ${res.saved} new record${res.saved === 1 ? '' : 's'}`;
    const clockOff = ring.clockOffset != null && Math.abs(ring.clockOffset) > 300;
    toast(clockOff ? `${msg}. Ring clock is ${fmtDur(ring.clockOffset)} off: fix it under Ring.` : msg);
  } catch (e) {
    S.sync.phase = ring.connected ? 'error' : 'idle';
    const msg = errText(e);
    if (!/cancel/i.test(msg)) toast(/NotFound|cancel/i.test(msg) ? 'No ring chosen' : `Couldn't sync: ${msg}`);
    renderHeader();
  }
}
ring.addEventListener('state', () => { renderHeader(); if (S.tab === 'ring') renderRing(); });
ring.addEventListener('status', ev => { if (ev.detail.phase === 'idle' && S.sync.phase !== 'error') S.sync.phase = 'idle'; renderHeader(); renderRing(); });

// ---------- Helpers ----------
let toastTimer;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 3200); }
function openSheet(html) {
  $('sheet').innerHTML = `<div class="grab"></div>${html}`;
  $('sheetWrap').hidden = false;
  return $('sheet');
}
function closeSheet() { $('sheetWrap').hidden = true; }
$('sheetWrap').addEventListener('click', e => { if (e.target === $('sheetWrap') || e.target.closest('[data-close]')) closeSheet(); });
function confirmSheet(title, body, yes = 'Confirm') {
  return new Promise(resolve => {
    const sh = openSheet(h`<h2>${esc(title)}</h2><p>${body}</p><div class="btn-row" style="margin-top:18px"><button class="btn ghost" data-a="no">Cancel</button><button class="btn" data-a="yes">${esc(yes)}</button></div>`);
    sh.onclick = e => { const b = e.target.closest('[data-a]'); if (!b) return; sh.onclick = null; closeSheet(); resolve(b.dataset.a === 'yes'); };
    $('sheetWrap').addEventListener('click', function f(e) { if (e.target === $('sheetWrap')) { $('sheetWrap').removeEventListener('click', f); resolve(false); } });
  });
}
const fmtH = M.fmtH;
// Temperatures are stored and analysed in °C (as the ring reports them) and shown in °F.
const toF = c => c * 9 / 5 + 32;          // a reading
const dF = c => c * 1.8;                  // a difference
const fmtDev = d => Math.abs(dF(d)) < 0.05 ? '0.0 °F' : `${d > 0 ? '+' : '−'}${Math.abs(dF(d)).toFixed(1)} °F`;
const r0 = v => v == null ? '–' : Math.round(v);
const icon = {
  moon: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z"/></svg>',
  spark: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6"/></svg>',
  eye: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>',
  ring: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="5"/></svg>',
};

// Map a z-score to a minibar position (−3…+3 SD across the bar; usual = ±1 SD).
const zPos = z => `${Math.max(2, Math.min(98, 50 + z / 3 * 50))}%`;
function wordFor(p) {
  if (p.key === 'temp') { const a = Math.abs(p.dev); return a < 0.3 ? ['in range', ''] : [`${p.dev > 0 ? '+' : '−'}${dF(a).toFixed(1)} °F`, 'notice']; }
  if (p.key === 'sleep') return p.value >= 7 ? ['solid', 'good'] : p.value >= 6 ? ['a bit short', ''] : ['short', 'notice'];
  const z = p.key === 'rhr' ? -p.z : p.z;
  return z >= 1 ? [p.key === 'rhr' ? 'lower than usual' : 'above usual', 'good'] : z <= -1 ? [p.key === 'rhr' ? 'higher than usual' : 'below usual', 'notice'] : ['in range', ''];
}
function verdict(r) {
  // Same judgement as the contributor words, so the sentence never contradicts the rows.
  const pos = r.parts.filter(p => wordFor(p)[1] === 'good' && p.key !== 'sleep').map(p => p.label), neg = r.parts.filter(p => wordFor(p)[1] === 'notice').map(p => p.label);
  const list = a => a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}` : a[0];
  if (!pos.length && !neg.length) return 'Everything sits close to your usual. A typical day for your body.';
  if (neg.length && !pos.length) return `${list(neg)} ${neg.length > 1 ? 'are' : 'is'} off your usual. Worth taking it a little easier.`;
  if (pos.length && !neg.length) return `${list(pos)} ${pos.length > 1 ? 'look' : 'looks'} better than usual. Good day to push if you want to.`;
  return `${list(pos)} looked good, but ${list(neg).toLowerCase()} ${neg.length > 1 ? 'were' : 'was'} off your usual.`;
}

// ---------- TODAY ----------
function renderToday() {
  const el = $('screen-today');
  el.innerHTML = '';
  const wrap = node('<div class="stack"></div>'); el.appendChild(wrap);
  if (!S.recs.length) { wrap.appendChild(onboarding()); return; }

  const ni = latestNightIdx();
  const night = S.nights[ni];
  const r = S.scores[ni];
  const todayKey = M.dayKey(Date.now());
  const inProgress = S.nights[S.nights.length - 1] && S.nights[S.nights.length - 1].found && S.nights[S.nights.length - 1].complete === false;
  const stale = night && night.morning !== todayKey && !inProgress;

  // Hero
  if (r && !r.calibrating || r && r.baselineNights >= M.BASELINE.min) {
    const past = S.scores.slice(Math.max(0, ni - 30), ni).filter(Boolean).map(s => s.score).sort((a, b) => a - b);
    const q = f => past.length >= 5 ? past[Math.floor(f * (past.length - 1))] : null;
    const lo = q(.25), hi = q(.75);
    const hero = node(h`<div class="card hero tap" role="button" aria-label="Readiness ${r.score}, ${r.label}. Tap for details.">
      <div class="eyebrow">Readiness${stale ? ` · ${C.fmtDay(night.morningMs)}` : ''} <span class="conf">${r.calibrating ? `calibrating · ${r.baselineNights}/14 nights` : `${r.confidence} confidence`}</span></div>
      <div class="score-row"><div class="score">${r.score}</div><div class="label">${r.label}</div></div>
      <p class="verdict">${verdict(r)}</p>
      <div class="rangebar" aria-hidden="true"><div class="track"></div>${lo != null ? `<div class="usual" style="left:${lo}%;width:${Math.max(2, hi - lo)}%"></div>` : ''}<div class="mark" style="left:${r.score}%"></div></div>
      <div class="rangebar-legend"><span>Ease off</span><span>${lo != null ? 'shaded: your usual range' : ''}</span><span>Primed</span></div>
    </div>`);
    hero.addEventListener('click', () => readinessSheet(r, night));
    wrap.appendChild(hero);

    const contrib = node('<div class="card"><div class="head"><h2>What shaped it</h2><button class="link" data-how>How it works</button></div><div class="rows"></div></div>');
    for (const p of r.parts) {
      const [word, tone] = wordFor(p);
      const val = p.key === 'temp' ? fmtDev(p.dev) : p.key === 'sleep' ? fmtH(p.value * 3600e3) : `${Math.round(p.value)} ${p.unit}`;
      const usual = p.key === 'temp' ? 'vs your usual' : p.key === 'sleep' ? (p.usual ? `usual ${fmtH(p.usual * 3600e3)}` : 'target 7h+') : `usual ${p.usual} ${p.unit}`;
      const z = p.key === 'temp' ? p.dev / 0.3 : p.key === 'sleep' ? (p.value - 7) / 1 : p.z;
      contrib.querySelector('.rows').appendChild(node(h`<div class="contrib">
        <div><div class="name">${p.label}</div><div class="sub">${usual}</div></div>
        <div><div class="val">${val}</div><div class="pts">${p.pts > 0 ? '+' : ''}${p.pts} pts</div></div>
        <div class="minibar" aria-hidden="true"><div class="usual" style="left:${zPos(-1)};right:${zPos(-1)}"></div><div class="mark ${tone === 'notice' ? 'notice' : ''}" style="left:${zPos(z)}"></div></div>
        <div style="grid-column:1/-1"><span class="word ${tone}">${word}</span></div>
      </div>`));
    }
    contrib.querySelector('[data-how]').addEventListener('click', howSheet);
    wrap.appendChild(contrib);
  } else if (night && night.found) {
    const n = r ? r.baselineNights : S.nights.filter(x => x.found).length - 1;
    const segs = Array.from({ length: 14 }, (_, i) => `<i class="${i < n + 1 ? 'on' : ''}"></i>`).join('');
    const c = node(h`<div class="card hero"><div class="eyebrow">Readiness <span class="conf">learning your baseline</span></div>
      <div class="score-row"><div class="label" style="padding:0;font-size:1.5rem">Getting to know you</div></div>
      <p class="verdict">Readiness compares each night with your own usual. It appears after ${M.BASELINE.min} nights and settles after 14. Night ${Math.min(n + 1, 14)} of 14 so far.</p>
      <div class="calib">${segs}</div></div>`);
    wrap.appendChild(c);
  }

  if (inProgress) wrap.appendChild(node(`<div class="card insight"><div class="ic">${icon.moon}</div><div><b>Night in progress</b><p class="muted">It looks like you're asleep or just woke up. Sync again once you've been up for half an hour to see last night.</p></div></div>`));

  // Last night
  if (night && night.found) {
    const c = node(h`<div class="card tap"><div class="head"><h2>${night.morning === todayKey ? 'Last night' : `${C.fmtWeekday(night.morningMs - 86400e3)} night`}</h2><span class="faint">${C.fmtClock(night.onset)} – ${C.fmtClock(night.wake)}</span></div>
      <div class="big-num">${fmtH(night.asleepMs)} <span class="muted" style="font-size:1rem;font-weight:500">asleep</span></div>
      <div class="ribbon"></div>
      <div class="inline-stats">
        <div><div class="v">${r0(night.rhr)}</div><div class="l">resting HR</div></div>
        <div><div class="v">${r0(night.hrv)}</div><div class="l">HRV ms</div></div>
        <div><div class="v">${Math.round(night.efficiency * 100)}%</div><div class="l">efficiency</div></div>
        <div><div class="v">${night.awakenings}</div><div class="l">wake-ups</div></div>
      </div></div>`);
    c.querySelector('.ribbon').appendChild(C.sleepRibbon({ segments: night.segments, start: night.onset, end: night.wake, compact: true, aria: `Sleep from ${C.fmtClock(night.onset)} to ${C.fmtClock(night.wake)}` }));
    c.addEventListener('click', () => { S.sleepIdx = S.nights.indexOf(night); renderSleep(); go('sleep'); });
    wrap.appendChild(c);
  } else if (S.recs.length) {
    wrap.appendChild(node(`<div class="card insight"><div class="ic">${icon.moon}</div><div><b>No sleep found last night</b><p class="muted">The ring needs to be worn overnight. Charging or loose-fit time shows up as gaps.</p></div></div>`));
  }

  // Activity
  const td = S.days[S.days.length - 1];
  if (td) {
    const pct = Math.min(100, td.steps / S.stepGoal * 100);
    const c = node(h`<div class="card"><div class="head"><h2>Activity today</h2><span class="faint">goal ${S.stepGoal.toLocaleString()}</span></div>
      <div class="big-num">${td.steps.toLocaleString()} <span class="muted" style="font-size:1rem;font-weight:500">steps</span></div>
      <div class="progress" role="progressbar" aria-valuenow="${Math.round(pct)}" aria-valuemin="0" aria-valuemax="100" aria-label="Step goal progress"><i style="width:${pct}%"></i></div>
      <div class="faint" style="font-size:.8rem">${pct >= 100 ? 'Goal reached' : `${(S.stepGoal - td.steps).toLocaleString()} to go`} · ${Math.round(td.activeMin)} active min · worn ${td.wornH.toFixed(1)} h</div>
      <div class="hourly" style="margin-top:10px"></div></div>`);
    const from = td.start, now = Date.now();
    c.querySelector('.hourly').appendChild(C.barChart({ bars: td.hourly.map((v, i) => ({ t: from + i * 3600e3, v })).filter(b => b.t <= now), from, to: from + 86400e3, bucketMs: 3600e3, H: 100, minMax: 500, unit: 'steps',
      aria: `Steps per hour today, ${td.steps} in total`, fmtTip: b => `<b>${b.v.toLocaleString()}</b> steps · ${C.fmtHour(b.t)}` }));
    wrap.appendChild(c);
  }

  // Insights
  const ins = M.insights(S.nights, S.days);
  if (ins.length) {
    wrap.appendChild(node('<div class="section-title">Worth knowing</div>'));
    for (const i of ins) {
      const c = node(h`<div class="card insight ${i.tone} tap"><div class="ic">${i.tone === 'good' ? icon.spark : i.tone === 'notice' ? icon.eye : icon.moon}</div><p>${esc(i.text)}</p></div>`);
      c.addEventListener('click', () => go(i.link));
      wrap.appendChild(c);
    }
  }
  wrap.appendChild(node('<p class="faint" style="font-size:.75rem;text-align:center;margin-top:24px">Personal wellness estimates, not medical advice.</p>'));
}

function onboarding() {
  return node(h`<div class="card empty"><div class="ic">${icon.ring}</div><h3>Let's get your first readings</h3>
    <p>Your data stays on this phone. Nothing is uploaded.</p>
    <ol><li>Charge the ring (the light blinks white while charging).</li><li>Wear it through the day and overnight.</li><li>Tap <b>Connect ring</b> at the top, pick your ring, and it syncs.</li></ol>
    <div class="btn-row" style="margin-top:18px"><button class="btn" id="obConnect">Connect ring</button><button class="btn ghost" id="obDemo">Try demo data</button></div></div>`);
}
document.addEventListener('click', e => {
  if (e.target.id === 'obConnect') connectAndSync();
  if (e.target.id === 'obDemo') { store.setPref('demo', true); loadData().then(renderAll); }
});

function readinessSheet(r, night) {
  const rows = r.parts.map(p => `<li><span class="k">${p.label}</span><span class="v">${p.pts > 0 ? '+' : ''}${p.pts} pts</span></li>`).join('');
  openSheet(h`<h2>Readiness ${r.score} · ${r.label}</h2>
    <p>${verdict(r)}</p>
    <ul class="list">${`<li><span class="k">Starting point</span><span class="v">70</span></li>`}${rows}<li><span class="k"><b>Score</b></span><span class="v"><b>${r.score}</b></span></li></ul>
    <p>Confidence: <b>${r.confidence}</b>. Based on ${r.baselineNights} earlier night${r.baselineNights === 1 ? '' : 's'} and ${Math.round(night.coverage * 100)}% wear coverage overnight.</p>
    <button class="btn ghost block" data-close>Close</button>`);
}

function howSheet() {
  openSheet(h`<h2>How readiness works</h2>
    <p>Readiness compares last night with <b>your own</b> recent nights, not with other people. It starts at 70 and moves with four contributors:</p>
    <div class="formula">HRV        ±20  log-scaled, vs your 28-night median (in SDs)
Resting HR ±15  lowest 30-min average while asleep, vs usual
           (differences under half an SD count as 0)
Skin temp  0…−10  only if it moved more than 0.4 °F from usual
Sleep      −15…+7  vs a 7-hour reference

Primed ≥ 80 · Steady 60–79 · Ease off &lt; 60</div>
    <p>It needs ${M.BASELINE.min} earlier nights to start and is considered calibrated after 14. "Usual" uses the median and a robust spread of the last ${M.BASELINE.window} nights, so one odd night doesn't skew it.</p>
    <p>These are personal wellness estimates from a 6-minute record stream, not medical measurements. The ring's HRV value is treated as relative: what matters is how it changes for you.</p>
    <button class="btn ghost block" data-close>Close</button>`);
}

function sleepHowSheet() {
  openSheet(h`<h2>How sleep is estimated</h2>
    <p>The ring saves a record about every 6 minutes. A night is the longest stretch between 6 PM and 2 PM where the ring is worn, you take no steps, and movement is very low, while your heart rate sits clearly below its daytime level.</p>
    <p>Restless spells of up to about 30 minutes inside that stretch count as <b>wake-ups</b>, not the end of the night. Times are accurate to roughly ±6–12 minutes, and short wake-ups can be missed.</p>
    <p>There are no sleep stages here: 6-minute snapshots can't tell light, deep and REM sleep apart reliably, so this app doesn't pretend to.</p>
    <p><b>Resting HR</b> is your lowest 30-minute average while asleep. <b>HRV</b> is the median of the night's readings.</p>
    <button class="btn ghost block" data-close>Close</button>`);
}

// ---------- SLEEP ----------
function renderSleep() {
  const el = $('screen-sleep'); el.innerHTML = '';
  const wrap = node('<div class="stack"></div>'); el.appendChild(wrap);
  const nights = S.nights;
  if (!nights.length) { wrap.appendChild(node(`<div class="card empty"><div class="ic">${icon.moon}</div><h3>No nights yet</h3><p>Wear the ring overnight, then sync in the morning.</p></div>`)); return; }
  const i = Math.max(0, Math.min(S.sleepIdx ?? nights.length - 1, nights.length - 1));
  const n = nights[i];
  const picker = node(h`<div class="picker"><button class="round-btn" data-d="-1" aria-label="Previous night" ${i === 0 ? 'disabled' : ''}>‹</button>
    <div class="t"><b>${new Date(n.morningMs - 86400e3).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} → ${C.fmtWeekday(n.morningMs)}</b><span>${n.found ? `${C.fmtClock(n.onset)} – ${C.fmtClock(n.wake)}` : 'no sleep found'}</span></div>
    <button class="round-btn" data-d="1" aria-label="Next night" ${i === nights.length - 1 ? 'disabled' : ''}>›</button></div>`);
  picker.addEventListener('click', e => { const b = e.target.closest('[data-d]'); if (!b) return; S.sleepIdx = i + +b.dataset.d; renderSleep(); });
  wrap.appendChild(picker);

  if (!n.found) {
    wrap.appendChild(node(`<div class="card empty"><div class="ic">${icon.moon}</div><h3>No sleep found this night</h3><p>${n.wornH ? `The ring was worn for ${n.wornH.toFixed(1)} h between 6 PM and 2 PM, but` : 'The ring has no worn data for this night, so'} no still stretch of an hour or more with a lowered heart rate was found.</p></div>`));
  } else {
    const bR = M.baselineFor(nights, i, 'rhr'), bH = M.baselineFor(nights, i, 'lnHrv'), bT = M.baselineFor(nights, i, 'temp');
    const hr = n.records.filter(r => r.hr != null).map(r => ({ t: r.ms, v: r.hr }));
    const main = node(h`<div class="card"><div class="head"><h2>${fmtH(n.asleepMs)} asleep</h2><button class="info-btn" aria-label="How sleep is estimated">i</button></div><div class="rib"></div>
      <div class="legend"><span><i style="background:var(--sleep)"></i>Asleep</span><span><i style="background:var(--notice)"></i>Awake</span><span><i style="background:repeating-linear-gradient(45deg,var(--text-3) 0 2px,transparent 2px 4px)"></i>Not worn</span><span><i style="background:var(--accent);border-radius:50%"></i>Resting HR</span></div></div>`);
    main.querySelector('.rib').appendChild(C.sleepRibbon({ segments: n.segments, start: n.onset, end: n.wake, hr, rhrAt: n.rhrAt,
      aria: `Sleep ${fmtH(n.asleepMs)} from ${C.fmtClock(n.onset)} to ${C.fmtClock(n.wake)}, ${n.awakenings} wake-ups, heart rate low of ${n.rhr} bpm` }));
    main.querySelector('.info-btn').addEventListener('click', sleepHowSheet);
    wrap.appendChild(main);
    const vs = (v, b, unit, f = x => Math.round(x)) => b.ready && v != null ? `usual ${f(b.median)} ${unit}` : 'building baseline';
    wrap.appendChild(node(h`<div class="stats">
      <div class="stat"><div class="v">${Math.round(n.efficiency * 100)}<small>%</small></div><div class="l">Efficiency</div><div class="d">${fmtH(n.inBedMs)} in bed</div></div>
      <div class="stat"><div class="v">${n.awakenings}</div><div class="l">Wake-ups</div><div class="d">${fmtH(n.inBedMs - n.asleepMs)} awake</div></div>
      <div class="stat"><div class="v">${r0(n.rhr)}<small>bpm</small></div><div class="l">Resting HR</div><div class="d">${vs(n.rhr, bR, 'bpm')}</div></div>
      <div class="stat"><div class="v">${r0(n.hrv)}<small>ms</small></div><div class="l">HRV</div><div class="d">${vs(n.hrv, bH, 'ms', x => Math.round(Math.exp(x)))}</div></div>
      <div class="stat"><div class="v">${n.temp != null && bT.ready ? fmtDev(n.temp - bT.median).replace(' °F', '') : n.temp != null ? toF(n.temp).toFixed(1) : '–'}<small>°F</small></div><div class="l">Skin temp</div><div class="d">${bT.ready ? 'vs your usual' : 'absolute; baseline building'}</div></div>
      <div class="stat"><div class="v">${n.spo2 ?? '–'}<small>${n.spo2 != null ? '%' : ''}</small></div><div class="l">SpO2 average</div><div class="d">${n.spo2Min != null ? `lowest ${n.spo2Min}%` : 'no readings'}</div></div>
    </div>`));
    if (n.coverage < 0.9) wrap.appendChild(node(`<div class="card insight"><div class="ic">${icon.eye}</div><p>The ring was worn for ${Math.round(n.coverage * 100)}% of this night, so some numbers are less certain.</p></div>`));
  }

  const recent = nights.slice(Math.max(0, nights.length - 14));
  const bc = node('<div class="card"><div class="head"><h2>Last 14 nights</h2><span class="faint">8 PM → 12 PM</span></div></div>');
  bc.appendChild(C.sleepBarcode({ nights: recent, aria: `Sleep timing for the last ${recent.length} nights` }));
  const found = recent.filter(x => x.found);
  if (found.length) {
    const avg = found.reduce((a, x) => a + x.asleepMs, 0) / found.length;
    bc.appendChild(node(h`<div class="inline-stats"><div><div class="v">${fmtH(avg)}</div><div class="l">average asleep</div></div><div><div class="v">${found.length}/${recent.length}</div><div class="l">nights tracked</div></div></div>`));
  }
  bc.appendChild(C.dataTable('Nights', ['Night', 'Asleep', 'Bed – wake', 'RHR', 'HRV'], recent.slice().reverse().map(x => [C.fmtDay(x.morningMs), x.found ? fmtH(x.asleepMs) : '–', x.found ? `${C.fmtClock(x.onset)}–${C.fmtClock(x.wake)}` : '–', r0(x.rhr), r0(x.hrv)])));
  wrap.appendChild(bc);
}

// ---------- TRENDS ----------
function renderTrends() {
  const el = $('screen-trends'); el.innerHTML = '';
  const wrap = node('<div class="stack"></div>'); el.appendChild(wrap);
  if (S.recs.length) wrap.appendChild(weekCard());
  const seg = node(h`<div class="seg" role="group" aria-label="Range">${[7, 30, 90].map(d => `<button data-d="${d}" aria-pressed="${S.trendDays === d}">${d === 7 ? 'Week' : d === 30 ? 'Month' : '3 months'}</button>`).join('')}</div>`);
  seg.addEventListener('click', e => { const b = e.target.closest('[data-d]'); if (b) { S.trendDays = +b.dataset.d; renderTrends(); } });
  wrap.appendChild(seg);
  if (!S.recs.length) { wrap.appendChild(node('<div class="card empty"><h3>No data yet</h3><p>Trends appear after a few days of wearing the ring.</p></div>')); return; }

  const to = M.startOfDay(Date.now()) + 86400e3, from = to - S.trendDays * 86400e3;
  const nightsIn = S.nights.map((n, i) => ({ n, i })).filter(({ n }) => n.found && n.complete !== false && n.morningMs >= from);
  const latestI = latestNightIdx();
  const mid = n => n.morningMs + 6 * 3600e3;
  const card = (title, now, chartEl, table, note) => {
    const c = node(h`<div class="card"><div class="chart-head"><h3>${title}</h3><div class="now">${now}</div></div></div>`);
    c.appendChild(chartEl); if (note) c.appendChild(node(`<div class="chart-note">${note}</div>`)); if (table) c.appendChild(table);
    wrap.appendChild(c);
  };
  const empty = msg => node(`<div class="chart-note" style="padding:18px 0;text-align:center">${msg}</div>`);
  const gap = 1.6 * 86400e3;

  // Readiness
  const rs = nightsIn.map(({ n, i }) => S.scores[i] && { t: mid(n), v: S.scores[i].score }).filter(Boolean);
  card('Readiness', rs.length ? `${rs[rs.length - 1].v}` : '–', rs.length >= 2 ? C.lineChart({ points: rs, from, to, gapMs: gap, yMin: 0, yMax: 100, dots: S.trendDays <= 30, aria: `Readiness over ${S.trendDays} days, latest ${rs[rs.length - 1].v}`, fmtTip: p => `<b>${p.v}</b> · ${C.fmtDay(p.t)}` }) : empty('Appears once your baseline has 5 nights.'));

  // Resting HR & HRV with personal band
  const band = (key, f = x => x) => { const b = M.baselineFor(S.nights, latestI + 1, key); return b.ready ? { lo: f(b.median - b.sd), hi: f(b.median + b.sd), median: f(b.median) } : null; };
  const series = (key, f = x => x) => nightsIn.filter(({ n }) => n[key] != null).map(({ n }) => ({ t: mid(n), v: f(n[key]) }));
  const rhr = series('rhr'), bandR = band('rhr');
  card('Resting heart rate', rhr.length ? `${rhr[rhr.length - 1].v} <small>bpm</small>` : '–',
    rhr.length >= 2 ? C.lineChart({ points: rhr, from, to, band: bandR, gapMs: gap, dots: S.trendDays <= 30, unit: 'bpm', aria: `Resting heart rate, latest ${rhr[rhr.length - 1].v} bpm${bandR ? `, usual ${Math.round(bandR.lo)} to ${Math.round(bandR.hi)}` : ''}`, fmtTip: p => `<b>${p.v}</b> bpm · ${C.fmtDay(p.t)}` }) : empty('Needs at least two nights.'),
    rhr.length ? C.dataTable('Resting HR', ['Night', 'bpm'], rhr.slice().reverse().map(p => [C.fmtDay(p.t), p.v])) : null,
    bandR ? `Shaded: your usual range (${Math.round(bandR.lo)}–${Math.round(bandR.hi)} bpm). Lower is generally a sign of recovery.` : 'Your usual range appears after 5 nights.');
  const hrv = series('hrv'), bandH = band('lnHrv', Math.exp);
  card('Heart rate variability', hrv.length ? `${hrv[hrv.length - 1].v} <small>ms</small>` : '–',
    hrv.length >= 2 ? C.lineChart({ points: hrv, from, to, band: bandH, gapMs: gap, dots: S.trendDays <= 30, unit: 'ms', aria: `Overnight HRV, latest ${hrv[hrv.length - 1].v} ms`, fmtTip: p => `<b>${p.v}</b> ms · ${C.fmtDay(p.t)}` }) : empty('Needs at least two nights.'),
    hrv.length ? C.dataTable('HRV', ['Night', 'ms'], hrv.slice().reverse().map(p => [C.fmtDay(p.t), p.v])) : null,
    bandH ? `Shaded: your usual range (${Math.round(bandH.lo)}–${Math.round(bandH.hi)} ms). Day-to-day swings are normal; the trend matters more.` : 'Your usual range appears after 5 nights.');

  // Skin temperature deviation
  const bT = M.baselineFor(S.nights, latestI + 1, 'temp');
  const temp = bT.ready ? nightsIn.filter(({ n }) => n.temp != null).map(({ n }) => ({ t: mid(n), v: +dF(n.temp - bT.median).toFixed(2) })) : [];
  card('Skin temperature', temp.length ? fmtDev(temp[temp.length - 1].v / 1.8).replace(' °F', ' <small>°F</small>') : '–',
    temp.length >= 2 ? C.lineChart({ points: temp, from, to, band: { lo: -dF(bT.sd), hi: dF(bT.sd) }, span: [-0.9, 0.9], gapMs: gap, digits: 1, dots: S.trendDays <= 30, aria: 'Nightly skin temperature compared with your usual', fmtTip: p => `<b>${p.v >= 0 ? '+' : ''}${p.v.toFixed(1)}</b> °F vs usual · ${C.fmtDay(p.t)}` }) : empty('Shown as a difference from your usual once 5 nights exist.'),
    null, 'Difference from your usual overnight skin temperature. Room temperature and bedding affect it.');

  // Sleep duration
  const sl = nightsIn.map(({ n }) => ({ t: n.morningMs - 43200e3, v: +(n.asleepMs / 3600e3).toFixed(2), color: 'var(--sleep)' }));
  card('Time asleep', sl.length ? fmtH(sl[sl.length - 1].v * 3600e3) : '–',
    sl.length ? C.barChart({ bars: sl, from, to, bucketMs: 86400e3, goal: null, color: 'var(--sleep)', aria: `Hours asleep per night over ${S.trendDays} days`, fmtTip: b => `<b>${fmtH(b.v * 3600e3)}</b> · night before ${C.fmtDay(b.t + 43200e3)}` }) : empty('No nights in this range.'));

  // Steps
  const st = S.days.filter(d => d.start >= from).map(d => ({ t: d.start, v: d.steps, dim: d.wornH < 12 }));
  const avg = st.length ? Math.round(st.reduce((a, b) => a + b.v, 0) / st.length) : 0;
  card('Steps', `${avg.toLocaleString()} <small>avg/day</small>`,
    C.barChart({ bars: st, from, to, bucketMs: 86400e3, goal: S.stepGoal, aria: `Steps per day, average ${avg}`, fmtTip: b => `<b>${b.v.toLocaleString()}</b> steps · ${C.fmtDay(b.t)}${b.dim ? ' (worn under 12 h)' : ''}` }),
    C.dataTable('Steps', ['Day', 'Steps', 'Worn'], S.days.filter(d => d.start >= from).reverse().map(d => [C.fmtDay(d.start), d.steps.toLocaleString(), `${d.wornH.toFixed(1)} h`])),
    'Faded bars: days the ring was worn under 12 hours.');
}

// ---------- Weekly summary ----------
function weekCard() {
  const thisWeek = M.weekStart(Date.now());
  const firstWeek = M.weekStart(S.recs[0].ms);
  const maxBack = Math.round((thisWeek - firstWeek) / (7 * 86400e3));
  const enough = w => w && (w.nights >= 3 || w.daysWithData >= 3);
  // Open on last week until this week has enough to say something.
  if (S.weekOffset == null) S.weekOffset = !enough(M.weekSummary(S.nights, S.scores, S.days, thisWeek, S.stepGoal)) && maxBack >= 1 ? 1 : 0;
  S.weekOffset = Math.max(0, Math.min(S.weekOffset, maxBack));
  const start = M.addDays(thisWeek, -7 * S.weekOffset);
  const cur = M.weekSummary(S.nights, S.scores, S.days, start, S.stepGoal);
  const prevStart = M.addDays(start, -7);
  const prev = prevStart >= firstWeek ? M.weekSummary(S.nights, S.scores, S.days, prevStart, S.stepGoal) : null;
  const hasPrev = enough(prev) && enough(cur);
  const range = `${C.fmtDay(start)} – ${C.fmtDay(M.addDays(cur.end, -1))}`;
  const title = S.weekOffset === 0 ? 'This week' : S.weekOffset === 1 ? 'Last week' : `Week of ${C.fmtDay(start)}`;

  const fmt = {
    asleepMs: v => fmtH(v), readiness: v => Math.round(v), rhr: v => `${Math.round(v)} <small>bpm</small>`,
    hrv: v => `${Math.round(v)} <small>ms</small>`, steps: v => Math.round(v).toLocaleString(),
  };
  const fmtD = {
    asleepMs: d => `${d > 0 ? '+' : '−'}${Math.round(Math.abs(d) / 60e3)} min`, readiness: d => `${d > 0 ? '+' : '−'}${Math.round(Math.abs(d))}`,
    rhr: d => `${d > 0 ? '+' : '−'}${Math.abs(d).toFixed(1)} bpm`, hrv: d => `${d > 0 ? '+' : '−'}${Math.round(Math.abs(d))} ms`,
    steps: d => `${d > 0 ? '+' : '−'}${Math.round(Math.abs(d)).toLocaleString()}`,
  };
  const sub = { asleepMs: 'avg asleep', readiness: 'avg readiness', rhr: 'avg resting HR', hrv: 'avg HRV', steps: 'avg steps/day' };

  // Headline: the biggest meaningful changes, in plain words.
  let headline;
  const changes = hasPrev ? M.WEEK_METRICS.map(m => ({ m, x: M.weekDelta(cur, prev, m) })).filter(c => c.x && c.x.tone !== 'same') : [];
  const phrase = ({ m, x }) => ({
    asleepMs: `you slept ${Math.round(Math.abs(x.d) / 60e3)} min ${x.d > 0 ? 'more' : 'less'} a night`,
    readiness: `readiness averaged ${Math.round(Math.abs(x.d))} points ${x.d > 0 ? 'higher' : 'lower'}`,
    rhr: `resting HR was ${Math.abs(x.d).toFixed(1)} bpm ${x.d > 0 ? 'higher' : 'lower'}`,
    hrv: `HRV was ${Math.round(Math.abs(x.d))} ms ${x.d > 0 ? 'higher' : 'lower'}`,
    steps: `you averaged ${Math.round(Math.abs(x.d)).toLocaleString()} ${x.d > 0 ? 'more' : 'fewer'} steps a day`,
  }[m.key]);
  if (!cur.nights && !cur.daysWithData) headline = S.weekOffset === 0 ? 'Nothing to sum up yet. Only finished days count, so today shows up tomorrow.' : 'No data this week.';
  else if (!enough(cur)) headline = cur.complete
    ? `Only ${cur.nights} night${cur.nights === 1 ? '' : 's'} tracked this week: not enough to compare.`
    : `Too early to compare: ${cur.nights} night${cur.nights === 1 ? '' : 's'} tracked so far.`;
  else if (!enough(prev)) headline = 'Your first tracked week. Next week will be compared with this one.';
  else if (!changes.length) headline = 'A steady week: everything stayed close to the week before.';
  else {
    const top = changes.slice(0, 2).map(phrase);
    const t = top.join(', and ');
    headline = `Compared with the week before, ${t}.`;
  }
  if (!cur.complete && S.weekOffset === 0 && cur.nights + cur.daysWithData) headline += ` (${cur.elapsedDays} of 7 days so far.)`;

  const c = node(h`<div class="card week" aria-label="Weekly summary, ${esc(title)}">
    <div class="picker" style="margin:0 0 6px"><button class="round-btn" data-w="1" aria-label="Previous week" ${S.weekOffset >= maxBack ? 'disabled' : ''}>‹</button>
      <div class="t"><b>${esc(title)}</b><span>${range}</span></div>
      <button class="round-btn" data-w="-1" aria-label="Next week" ${S.weekOffset === 0 ? 'disabled' : ''}>›</button></div>
    <p class="verdict" style="margin:4px 0 14px">${esc(headline)}</p>
    <div class="stats"></div>
    <ul class="list week-facts" style="margin-top:10px"></ul></div>`);
  c.querySelector('.picker').addEventListener('click', e => { const b = e.target.closest('[data-w]'); if (b && !b.disabled) { S.weekOffset += +b.dataset.w; renderTrends(); } });
  const grid = c.querySelector('.stats');
  for (const m of M.WEEK_METRICS) {
    if (cur[m.key] == null) continue;
    const x = hasPrev ? M.weekDelta(cur, prev, m) : null;
    const delta = x ? (x.tone === 'same' ? 'about the same' : `${fmtD[m.key](x.d)} vs week before`) : '';
    grid.appendChild(node(h`<div class="stat"><div class="v">${fmt[m.key](cur[m.key])}</div><div class="l">${sub[m.key]}</div>
      ${delta ? `<div class="d"><span class="delta ${x.tone}">${delta}</span></div>` : ''}</div>`));
  }
  const facts = [
    ['Nights tracked', cur.complete ? `${cur.nights} of 7` : `${cur.nights} so far`],
    cur.best && ['Longest night', `${C.fmtWeekday(cur.best.morningMs - 86400e3)} · ${fmtH(cur.best.asleepMs)}`],
    cur.bedSpread != null && ['Bedtimes', cur.bedSpread <= 60 ? `within ${cur.bedSpread} min` : `spread over ${(cur.bedSpread / 60).toFixed(1)} h`],
    cur.daysWithData && ['Step goal reached', `${cur.goalDays} of ${cur.daysWithData} days`],
    cur.daysWithData && ['Ring worn', `${Math.round(cur.wornH)} h · ${(cur.wornH / cur.daysWithData).toFixed(1)} h/day`],
  ].filter(Boolean);
  const ul = c.querySelector('.week-facts');
  for (const [k, v] of facts) ul.appendChild(node(h`<li><span class="k">${k}</span><span class="v">${esc(v)}</span></li>`));
  return c;
}

// ---------- RING ----------
function renderRing() {
  const el = $('screen-ring'); el.innerHTML = '';
  const wrap = node('<div class="stack"></div>'); el.appendChild(wrap);
  const st = ring.state;
  const conn = node(h`<div class="card"><div class="head"><h2>${esc(ring.name || S.name || 'Your ring')}</h2><span class="word ${ring.connected ? 'good' : ''}">${ring.connected ? 'connected' : 'not connected'}</span></div>
    ${ring.connected && st ? `<div class="stats" style="margin-bottom:14px"><div class="stat"><div class="v">${st.battery}<small>%</small></div><div class="l">Battery${st.charging ? ' · charging' : ''}</div></div><div class="stat"><div class="v">${Math.round(toF(st.temp))}<small>°F</small></div><div class="l">Ring temperature</div></div></div>` : ''}
    <div class="btn-row">${ring.connected ? '<button class="btn" data-a="sync">Sync now</button><button class="btn ghost" data-a="disconnect">Disconnect</button>' : '<button class="btn" data-a="connect">Connect &amp; sync</button>'}</div>
    ${!ring.available ? '<p class="faint" style="font-size:.82rem;margin:12px 0 0">This browser has no Web Bluetooth. On iPhone use Bluefy; on a computer use Chrome or Edge.</p>' : ''}
  </div>`);
  conn.addEventListener('click', e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'connect' || a === 'sync') connectAndSync();
    if (a === 'disconnect') ring.disconnect();
  });
  wrap.appendChild(conn);

  const ls = lastSyncAt();
  const first = S.recs[0], last = S.recs[S.recs.length - 1];
  const info = node(h`<div class="card"><div class="head"><h2>Ring &amp; data</h2></div><ul class="list">
    <li><span class="k">Last sync</span><span class="v">${ls ? `${ago(ls)}` : 'never'}</span></li>
    ${S.start != null ? `<li><span class="k">History starts</span><span class="v">record ${S.start}${S.hidden ? ` · ${S.hidden} older ignored` : ''}</span></li>` : ''}
    <li><span class="k">Records saved</span><span class="v">${S.recs.length.toLocaleString()}${S.demo ? ' (demo)' : ''}</span></li>
    <li><span class="k">Covers</span><span class="v">${first ? `${C.fmtDay(first.ms)} – ${C.fmtDay(last.ms)}` : '–'}</span></li>
    <li><span class="k">Nights with sleep</span><span class="v">${S.nights.filter(n => n.found).length}</span></li>
    <li><span class="k">Baseline</span><span class="v">${(() => { const b = M.baselineFor(S.nights, S.nights.length, 'lnHrv'); return b.ready ? (b.calibrated ? `${b.n} nights · calibrated` : `${b.n} nights · calibrating`) : `${b.n}/${M.BASELINE.min} nights`; })()}</span></li>
    <li><span class="k">Firmware</span><span class="v">${esc(ring.info.firmware || '–')}</span></li>
    <li><span class="k">Ring clock</span><span class="v">${ring.clockOffset == null ? 'checked on sync' : Math.abs(ring.clockOffset) <= 60 ? 'correct' : `${fmtDur(ring.clockOffset)} ${ring.clockOffset > 0 ? 'behind' : 'ahead'}`}</span></li>
  </ul>${ring.connected ? '<button class="btn ghost block" data-a="settime" style="margin-top:10px">Set ring clock…</button>' : ''}</div>`);
  info.addEventListener('click', async e => {
    if (e.target.closest('[data-a]')?.dataset.a !== 'settime') return;
    try {
      const res = await ring.setTime(({ offset, newest }) => confirmSheet('Set the ring clock?',
        `The ring is ${fmtDur(offset)} ${offset > 0 ? 'behind' : 'ahead of'} this phone. This sends one command (02) with the phone's time. It erases nothing; records up to ${newest} keep their corrected times.`, 'Set clock'));
      toast(res.cancelled ? 'Cancelled. Nothing sent.' : res.changed ? 'Ring clock set' : Math.abs(res.offset ?? 99) <= 5 ? 'Clock already correct' : 'Ring did not confirm');
      renderRing();
    } catch (err) { toast(`Couldn't set the clock: ${errText(err)}`); }
  });
  wrap.appendChild(info);

  const settings = node(h`<div class="card"><div class="head"><h2>Settings</h2></div><ul class="list">
    <li><label class="k" for="setGoal">Daily step goal</label><input id="setGoal" type="number" min="1000" max="50000" step="500" value="${S.stepGoal}"></li>
    <li><label class="k" for="setTheme">Appearance</label><select id="setTheme"><option value="system">Match phone</option><option value="light">Light</option><option value="dark">Dark</option></select></li>
    <li><label class="k" for="setDemo">Demo data</label><select id="setDemo"><option value="0">Off</option><option value="1">On</option></select></li>
  </ul></div>`);
  settings.querySelector('#setTheme').value = S.theme;
  settings.querySelector('#setDemo').value = S.demo ? '1' : '0';
  settings.querySelector('#setGoal').addEventListener('change', e => { const v = Math.max(1000, Math.min(50000, +e.target.value || 8000)); S.stepGoal = v; store.setPref('stepGoal', v); renderToday(); renderTrends(); });
  settings.querySelector('#setTheme').addEventListener('change', e => { S.theme = e.target.value; store.setPref('theme', S.theme); applyTheme(); });
  settings.querySelector('#setDemo').addEventListener('change', async e => { store.setPref('demo', e.target.value === '1'); if (e.target.value === '0' && location.search.includes('demo')) history.replaceState(null, '', location.pathname + location.hash); await loadData(); renderAll(); });
  wrap.appendChild(settings);

  const data = node(h`<div class="card"><div class="head"><h2>Your data</h2></div>
    <p class="muted" style="margin:0 0 12px;font-size:.9rem">Everything is stored only in this browser on this phone. Back it up before clearing Bluefy's data or moving this app to another address.</p>
    <div class="btn-row"><button class="btn ghost" data-a="backup">Back up</button><button class="btn ghost" data-a="restore">Restore</button><button class="btn ghost" data-a="csv">CSV</button></div>
    <input type="file" accept="application/json,.json" id="restoreFile" hidden></div>`);
  data.addEventListener('click', e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'backup') backup().catch(err => toast(`Backup failed: ${errText(err)}`));
    if (a === 'csv') exportCsv().catch(err => toast(`Export failed: ${errText(err)}`));
    if (a === 'restore') data.querySelector('#restoreFile').click();
  });
  data.querySelector('#restoreFile').addEventListener('change', e => { const f = e.target.files[0]; if (f) restore(f).catch(err => toast(`Restore failed: ${errText(err)}`)); e.target.value = ''; });
  wrap.appendChild(data);

  const about = node(h`<div class="card"><div class="head"><h2>About</h2></div><ul class="list">
    <li><button class="link" data-a="how" style="background:none;border:0;color:var(--accent);padding:0;cursor:pointer">How readiness works</button></li>
    <li><button class="link" data-a="sleephow" style="background:none;border:0;color:var(--accent);padding:0;cursor:pointer">How sleep is estimated</button></li>
  </ul><p class="faint" style="font-size:.8rem">Personal wellness estimates, not medical advice. This app only ever sends the ring read-only queries, plus "set clock" when you confirm it. It never resets the ring, changes its modes or updates its firmware.</p></div>`);
  about.addEventListener('click', e => { const a = e.target.closest('[data-a]')?.dataset.a; if (a === 'how') howSheet(); if (a === 'sleephow') sleepHowSheet(); });
  wrap.appendChild(about);

  const diag = node(h`<details class="card"><summary style="font-weight:650">Diagnostics</summary><div class="log" id="logBox"></div></details>`);
  wrap.appendChild(diag);
  const lb = diag.querySelector('#logBox');
  for (const l of logLines.slice(-200)) lb.appendChild(logLine(l));
}
function logLine(l) { const d = document.createElement('div'); d.className = l.level; d.textContent = `${new Date(l.t).toLocaleTimeString()}  ${l.msg}`; return d; }
logBus.addEventListener('line', ev => { const lb = $('logBox'); if (lb) { lb.appendChild(logLine(ev.detail)); lb.scrollTop = lb.scrollHeight; } });

// ---------- Backup / restore / CSV ----------
// Bluefy (iOS) ignores file downloads, so on phones show the text with Copy / Share instead.
function download(name, text, type) {
  if (matchMedia('(pointer: coarse)').matches) { textSheet(name, text); return; }
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function textSheet(name, text) {
  const canShare = typeof navigator.share === 'function';
  const sh = openSheet(h`<h2>${esc(name)}</h2>
    <p class="muted" style="font-size:.9rem">This browser can't save files. Copy the text below and paste it into Notes, Mail or a message${canShare ? ', or use Share' : ''}.</p>
    <textarea readonly rows="8" style="width:100%;box-sizing:border-box;font:12px/1.35 ui-monospace,Menlo,monospace;background:var(--card-2);color:inherit;border:1px solid var(--line);border-radius:12px;padding:10px;resize:none">${esc(text)}</textarea>
    <p class="faint" style="font-size:.8rem;margin:6px 0 0">${text.length.toLocaleString()} characters</p>
    <div class="btn-row" style="margin-top:14px"><button class="btn ghost" data-close>Close</button>${canShare ? '<button class="btn ghost" data-a="share">Share</button>' : ''}<button class="btn" data-a="copy">Copy</button></div>`);
  const ta = sh.querySelector('textarea');
  sh.querySelector('[data-a="copy"]').addEventListener('click', async () => {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch { /* fall back below */ }
    if (!ok) { ta.focus(); ta.setSelectionRange(0, text.length); try { ok = document.execCommand('copy'); } catch { ok = false; } }
    toast(ok ? 'Copied' : 'Copy blocked: press and hold the text, then Select All and Copy');
  });
  sh.querySelector('[data-a="share"]')?.addEventListener('click', () => navigator.share({ title: name, text }).catch(() => {}));
}
async function backup() {
  if (S.demo || !S.name) { toast('Nothing to back up yet.'); return; }
  const records = await store.allRecords(S.name);
  const body = { app: 'IncredibleRing', format: 1, ring: S.name, exportedAt: new Date().toISOString(), segments: store.loadSegments(S.name), records };
  download(`${S.name}-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(body), 'application/json');
  toast(`Backed up ${records.length} records`);
}
async function restore(file) {
  const body = JSON.parse(await file.text());
  if (body.app !== 'IncredibleRing' || !Array.isArray(body.records) || !body.ring) throw new Error('Not an IncredibleRing backup');
  const ok = await confirmSheet('Restore this backup?', `${body.records.length.toLocaleString()} records for ${esc(body.ring)} from ${esc(body.exportedAt.slice(0, 10))}. They are merged with what's already here; nothing is deleted.`, 'Restore');
  if (!ok) return;
  await store.putRecords(body.ring, body.records.filter(r => Number.isFinite(r.idx)));
  for (const s of body.segments || []) store.saveSegment(body.ring, s.upToIndex, s.offset);
  store.setLastRing(body.ring);
  await loadData(); renderAll();
  toast(`Restored ${body.records.length} records`);
}
async function exportCsv() {
  if (!S.recs.length) { toast('Nothing to export yet.'); return; }
  const cols = ['idx', 'realTime', 'ringTime', 'worn', 'hr', 'hrv', 'spo2', 'type', 'skinMaxF', 'skinMinF', 'activity', 'steps', 'stress', 'raw'];
  const iso = s => s == null ? '' : new Date(s * 1000).toISOString();
  const lines = [cols.join(',')].concat(S.recs.map(r => [r.idx, iso(r.realT), iso(r.ringT), r.worn, r.hr, r.hrv, r.spo2, `${r.type} ${TYPES[r.type] || ''}`.trim(), r.skinMax == null ? null : +toF(r.skinMax).toFixed(2), r.skinMin == null ? null : +toF(r.skinMin).toFixed(2), r.activity, r.steps, r.stress, r.raw]
    .map(v => v == null ? '' : String(v).includes(',') ? `"${v}"` : String(v)).join(',')));
  download(`${S.demo ? 'demo' : S.name}-${new Date().toISOString().slice(0, 10)}.csv`, lines.join('\n'), 'text/csv');
}

// ---------- Start ----------
applyTheme();
go(location.hash.slice(1) || 'today', false);
renderHeader();
loadData().then(renderAll).catch(e => { log(`Startup error: ${errText(e)}`, 'warn'); renderAll(); });
setInterval(renderHeader, 60000);
