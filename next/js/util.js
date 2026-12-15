// Small shared helpers. No dependencies.

export const hex = dv => Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength))
  .map(b => b.toString(16).padStart(2, '0')).join(' ');

export const sleep = ms => new Promise(r => setTimeout(r, ms));

// Bluefy can reject with a string or a plain object rather than an Error.
export function errText(e) {
  if (e == null) return String(e);
  if (typeof e === 'string') return e;
  if (e.name || e.message) return `${e.name || 'Error'}: ${e.message || '(no message)'}`;
  try { const j = JSON.stringify(e); if (j && j !== '{}') return j; } catch (_) {}
  return `${Object.prototype.toString.call(e)} ${String(e)}`;
}

export function fmtDur(sec) {
  sec = Math.abs(sec);
  if (sec < 120) return `${Math.round(sec)} s`;
  if (sec < 7200) return `${Math.round(sec / 60)} min`;
  if (sec < 172800) return `${(sec / 3600).toFixed(1)} h`;
  return `${(sec / 86400).toFixed(1)} days`;
}

// A tiny in-memory log that the Device screen renders.
export const logBus = new EventTarget();
export const logLines = [];
export function log(msg, level = 'info') {
  const line = { t: Date.now(), msg, level };
  logLines.push(line);
  if (logLines.length > 600) logLines.splice(0, logLines.length - 600);
  logBus.dispatchEvent(new CustomEvent('line', { detail: line }));
}

export function safeLocal(fn, fallback = null) {
  try { return fn(localStorage); } catch (_) { return fallback; }
}
