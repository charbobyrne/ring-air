// On-phone storage. MUST stay compatible with the original page at /ring-air/:
// - IndexedDB `ringair:<ring name>`, version 1, one store `records` (keyPath idx).
//   Never bump the version: the old page opens version 1 and would fail.
// - localStorage `ringClockSegments:<ring name>` and `lastRing`.
// Anything new goes in localStorage under a `ringair.` prefix.

import { safeLocal } from './util.js';

const dbCache = new Map();
function openDB(name) {
  if (dbCache.has(name)) return dbCache.get(name);
  const p = new Promise((resolve, reject) => {
    const rq = indexedDB.open(`ringair:${name}`, 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('records', { keyPath: 'idx' });
    rq.onsuccess = () => resolve(rq.result);
    rq.onerror = () => { dbCache.delete(name); reject(rq.error); };
  });
  dbCache.set(name, p);
  return p;
}
const req = rq => new Promise((resolve, reject) => { rq.onsuccess = () => resolve(rq.result); rq.onerror = () => reject(rq.error); });

export async function allRecords(name) {
  const db = await openDB(name);
  return req(db.transaction('records').objectStore('records').getAll());
}
export async function putRecords(name, recs) {
  const db = await openDB(name);
  return new Promise((resolve, reject) => {
    const tx = db.transaction('records', 'readwrite');
    const st = tx.objectStore('records');
    for (const r of recs) st.put(r);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
export async function maxIdx(name) {
  const db = await openDB(name);
  const cur = await req(db.transaction('records').objectStore('records').openCursor(null, 'prev'));
  return cur ? cur.key : null;
}

export const lastRing = () => safeLocal(ls => ls.getItem('lastRing'));
export const setLastRing = name => safeLocal(ls => ls.setItem('lastRing', name));

// Clock segments: when the ring's clock is set, records already stored keep
// their old-clock timestamps; each segment remembers the offset up to an index.
const memSegs = {};
const segKey = name => `ringClockSegments:${name || 'unknown'}`;
export function loadSegments(name) {
  const raw = safeLocal(ls => ls.getItem(segKey(name))) ?? memSegs[segKey(name)];
  try { return JSON.parse(raw) || []; } catch (_) { return []; }
}
export function saveSegment(name, upToIndex, offset) {
  const segs = loadSegments(name).filter(s => s.upToIndex !== upToIndex);
  segs.push({ upToIndex, offset, savedAt: new Date().toISOString() });
  segs.sort((a, b) => a.upToIndex - b.upToIndex);
  const json = JSON.stringify(segs);
  memSegs[segKey(name)] = json;
  return safeLocal(ls => { ls.setItem(segKey(name), json); return true; }, false);
}
export function offsetForFactory(name, currentOffset) {
  const segs = loadSegments(name);
  return idx => { const s = segs.find(sg => idx <= sg.upToIndex); return s ? s.offset : currentOffset; };
}

export const getPref = (k, d) => safeLocal(ls => { const v = ls.getItem(`ringair.${k}`); return v == null ? d : JSON.parse(v); }, d);
export const setPref = (k, v) => safeLocal(ls => ls.setItem(`ringair.${k}`, JSON.stringify(v)));
