// Ultrahuman Ring AIR protocol, as observed on firmware 02.00.96.00.
// Sources: Gadgetbridge docs + source (UltrahumanWriteTime.kt), Loophole notes,
// and our own captures from a real ring.

import { hex } from './util.js';

const STD = n => `0000${n}-0000-1000-8000-00805f9b34fb`;
export const DEVICE_INFO_SVC = STD('180a');
export const DI_CHARS = {          // serial (2a25) skipped: Chrome blocklists it
  model: STD('2a24'), firmware: STD('2a26'), hardware: STD('2a27'), manufacturer: STD('2a29'),
};
export const STATE_SVC  = '86f61000-f706-58a0-95b2-1fb9261e4dc7';
export const STATE_CHAR = '86f61001-f706-58a0-95b2-1fb9261e4dc7';
export const CMD_SVC    = '86f65000-f706-58a0-95b2-1fb9261e4dc7';
export const CMD_WRITE  = '86f65001-f706-58a0-95b2-1fb9261e4dc7';
export const CMD_RESP   = '86f65002-f706-58a0-95b2-1fb9261e4dc7';
// 8d53dc1d-1db7-4cd3-868b-8a527460aa84 is the firmware-update (SMP/DFU) service: never touch it.

// SAFETY: the ring layer may only send these. Read-only queries with exact lengths:
export const QUERY_WHITELIST = { 0x05: 1, 0x07: 1, 0x08: 1, 0x04: 3 };
// State-changing, only with a private token after the user confirms: 0x02 = set time.
export const CONFIRMED_ONLY = { 0x02: 5 };
// Never sent: 0x98 reset, 0x70 airplane mode, 0xD1/0xD2 SpO2/power saving, exercise/breathing.

export const RESULT = { 0x00: 'OK', 0xee: 'no data', 0xff: 'FAILED', 0x13: 'end of batch', 0x0f: 'no newer records' };
// Byte 7 reads as a wear/contact state (OpenStrap's interpretation, consistent with
// our captures: 10 seen on the charger). Gadgetbridge calls it "record type".
export const TYPES = { 0: 'normal', 1: 'normal', 2: 'live HR', 5: 'exercise', 6: 'breathing', 7: 'normal', 9: 'normal', 11: 'normal',
  10: 'no skin contact', 100: 'charging', 110: 'charging, no contact' };
const NOT_WORN = new Set([10, 100, 110]);
// Off the finger the ring repeats its last HRV value, so every reading is gated on this.
export const isWorn = (type, hr) => !NOT_WORN.has(type) && hr != null && hr >= 25;

// Record indexes are uint16 and wrap after 65535.
export const idxDist = (from, to) => (to - from + 0x10000) % 0x10000;

// Reply trailer = CRC-16/CCITT-FALSE over bytes 3..n-3, little-endian.
export function crc16(bytes) {
  let c = 0xffff;
  for (const b of bytes) {
    c ^= b << 8;
    for (let i = 0; i < 8; i++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
  }
  return c;
}
export function crcOk(v) {
  if (v.byteLength < 5) return null;
  const a = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return crc16(a.subarray(3, a.length - 2)) === (a[a.length - 2] | (a[a.length - 1] << 8));
}

// Device State (7 bytes): battery %, 4 unknown, state (0x03 charging), temp °C.
export function decodeState(v) {
  const a = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (a.every(b => b === 0) || a.length < 7) return null;
  return { battery: a[0], charging: a[5] === 0x03, stateByte: a[5], temp: v.getInt8(6), raw: hex(v) };
}

// One 32-byte history record. `offsetFor(idx)` returns seconds to add to ring
// time to get real UTC time (or null if unknown). 0 / 0xFF readings -> null.
export function parseRecord(d, offsetFor) {
  const idx = d.getUint16(30, true);
  const ringT = d.getUint32(0, true);
  const off = offsetFor(idx);
  const spo2 = d.getUint8(6);
  const sb = d.getUint8(28);
  const type = d.getUint8(7);
  const hrRaw = d.getUint8(4);
  const worn = isWorn(type, hrRaw);
  // Not worn: no HR/HRV/SpO2/skin temp (the ring repeats stale HRV and reads room temp).
  const temp = x => worn && Number.isFinite(x) && x >= 10 && x <= 44 ? Math.round(x * 100) / 100 : null;
  return {
    idx, ringT, realT: off == null ? null : ringT + off, worn,
    hr: worn ? hrRaw : null, hrv: worn && d.getUint8(5) ? d.getUint8(5) : null,
    spo2: !worn || spo2 === 0 || spo2 > 100 ? null : spo2,
    type,
    skinMax: temp(d.getFloat32(12, true)), skinMin: temp(d.getFloat32(16, true)),
    activity: d.getUint16(24, true), steps: d.getUint16(26, true),
    // Bytes 28/29 are disputed (Gadgetbridge: stress; OpenStrap: SDNN + temp quality).
    // Keep Gadgetbridge's reading for now, but `raw` keeps the bytes for later.
    stress: worn && sb ? Math.round(sb * 100 / 255) : null,
    raw: hex(d),
  };
}
