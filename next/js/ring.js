// Bluetooth connection to the ring. UI-agnostic: it emits events and the app renders.
//
// SAFETY: #send() is the ONLY function that writes to the ring. It sends read-only
// queries from QUERY_WHITELIST, and set time (0x02) only with CONFIRM_TOKEN, which
// only setTime() holds and only after the `confirm` callback resolves true.

import * as P from './protocol.js';
import * as store from './store.js';
import { hex, sleep, errText, log, fmtDur } from './util.js';

const CONFIRM_TOKEN = Symbol('user-confirmed');
const POLL_MS = 30000;

export class Ring extends EventTarget {
  constructor() {
    super();
    this.bt = navigator.bluetooth || navigator.webble || null;
    this.device = null; this.server = null;
    this.info = {}; this.state = null; this.lastStateAt = null;
    this.clockOffset = null; this.newestIdx = null; this.oldestIdx = null;
    this.busy = false; this.syncing = false;
    this._stateChar = null; this._cmdWrite = null; this._cmdResp = null;
    this._waiter = null; this._sink = null; this._poll = null; this._lastSet = null;
    this._onState = ev => this._handleState(ev.target.value);
    this._onResp = ev => this._handleResponse(ev.target.value);
  }

  get available() { return !!this.bt; }
  get connected() { return !!(this.device && this.device.gatt && this.device.gatt.connected); }
  get name() { return this.device && this.device.name; }
  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  async checkAdapter() {
    if (!this.bt || !this.bt.getAvailability) return null;
    try { return await this.bt.getAvailability(); } catch (_) { return null; }
  }

  // ---------- connect / disconnect ----------
  async connect({ showAll = false } = {}) {
    if (!this.bt) throw new Error('No Web Bluetooth in this browser. On iPhone use Bluefy; on a computer use Chrome or Edge.');
    const opts = { optionalServices: [P.DEVICE_INFO_SVC, P.STATE_SVC, P.CMD_SVC] };
    if (showAll) opts.acceptAllDevices = true; else opts.filters = [{ namePrefix: 'UH_' }];
    let step = 'pick device';
    try {
      log(showAll ? 'Asking for any device…' : 'Asking for a UH_ device…');
      this.device = await this.bt.requestDevice(opts);
      log(`Picked: ${this.device.name || '(no name)'}`);
      this.device.addEventListener('gattserverdisconnected', () => this._onDisconnect());
      step = 'connect';
      this._emit('status', { phase: 'connecting' });
      this.server = await this.device.gatt.connect();
      log('Connected.');
      if (this.device.name) store.setLastRing(this.device.name);
      step = 'read';
      await this._readInfo();
      await this._startState();
      this._emit('status', { phase: 'connected' });
    } catch (e) {
      log(`Error at step "${step}": ${errText(e)}`, 'warn');
      this._emit('status', { phase: this.connected ? 'connected' : 'idle', error: errText(e) });
      if (!this.connected) throw e;
    }
  }

  disconnect() { if (this.connected) this.device.gatt.disconnect(); }

  _onDisconnect() {
    log('Disconnected.', 'warn');
    clearInterval(this._poll); this._poll = null;
    this._stateChar = this._cmdWrite = this._cmdResp = null;
    this._waiter = null; this.busy = false;
    this._emit('status', { phase: 'idle' });
  }

  async _readInfo() {
    let svc;
    try { svc = await this.server.getPrimaryService(P.DEVICE_INFO_SVC); }
    catch (e) { log(`No Device Information service: ${errText(e)}`, 'warn'); return; }
    const dec = new TextDecoder();
    for (const [k, uuid] of Object.entries(P.DI_CHARS)) {
      try { this.info[k] = dec.decode(await (await svc.getCharacteristic(uuid)).readValue()).replace(/\0+$/, ''); }
      catch (e) { log(`${k}: unreadable (${errText(e)})`); }
    }
    log(`Model ${this.info.model}, firmware ${this.info.firmware}`);
    this._emit('info', this.info);
  }

  // ---------- live battery / temperature ----------
  async _startState() {
    try { this._stateChar = await (await this.server.getPrimaryService(P.STATE_SVC)).getCharacteristic(P.STATE_CHAR); }
    catch (e) { log(`No Device State characteristic: ${errText(e)}`, 'warn'); return; }
    for (let i = 0; i < 5; i++) {
      if (this._handleState(await this._stateChar.readValue())) break;
      await sleep(1000);
    }
    const p = this._stateChar.properties || {};
    if (p.notify || p.indicate) {
      try {
        this._stateChar.addEventListener('characteristicvaluechanged', this._onState);
        await this._stateChar.startNotifications();
      } catch (e) { log(`Could not subscribe to state: ${errText(e)}`, 'warn'); }
    }
    clearInterval(this._poll);
    this._poll = setInterval(async () => {
      if (!this.connected || !this._stateChar) return;
      try { this._handleState(await this._stateChar.readValue()); } catch (_) {}
    }, POLL_MS);
  }
  async refreshState() { if (this._stateChar) this._handleState(await this._stateChar.readValue()); }

  _handleState(v) {
    const s = P.decodeState(v);
    if (!s) return false;
    if (!this.state || s.raw !== this.state.raw) log(`State ${s.raw}: battery ${s.battery}%, ${s.charging ? 'charging' : 'on battery'}, ${Math.round(s.temp * 9 / 5 + 32)} °F`);
    this.state = s; this.lastStateAt = Date.now();
    this._emit('state', s);
    return true;
  }

  // ---------- command channel ----------
  async _cmdChars() {
    if (this._cmdWrite && this._cmdResp) return;
    const svc = await this.server.getPrimaryService(P.CMD_SVC);
    this._cmdWrite = await svc.getCharacteristic(P.CMD_WRITE);
    this._cmdResp = await svc.getCharacteristic(P.CMD_RESP);
    this._cmdResp.addEventListener('characteristicvaluechanged', this._onResp);
    await this._cmdResp.startNotifications();
  }

  _handleResponse(v) {
    const op = v.byteLength ? v.getUint8(0) : -1;
    const res = v.byteLength > 1 ? v.getUint8(1) : -1;
    const ok = P.crcOk(v);
    const hx = hex(v);
    log(`← ${this.syncing && hx.length > 48 ? hx.slice(0, 48) + '…' : hx} (${P.RESULT[res] || 'result 0x' + res.toString(16)}${ok === false ? ', CRC MISMATCH' : ''})`, ok === false ? 'warn' : 'debug');
    if (ok === false) log('Packet failed its checksum: ignored.', 'warn');
    else if (res === 0x00) {
      try { this._decode(op, v); } catch (e) { log(`Decode error: ${errText(e)}`, 'warn'); }
    } else if (op === 0x02) this._lastSet = false;
    if (this._waiter && this._waiter.op === op) this._waiter.got(v);
  }

  _decode(op, v) {
    if (op === 0x05 && v.byteLength >= 7) {
      const t = v.getUint32(3, true);
      this.clockOffset = Math.round(Date.now() / 1000 - t);
      this._emit('clock', { ringTime: t, offset: this.clockOffset });
    } else if ((op === 0x07 || op === 0x08) && v.byteLength >= 5) {
      const idx = v.getUint16(3, true);
      if (op === 0x08) this.newestIdx = idx; else this.oldestIdx = idx;
    } else if (op === 0x02) {
      this._lastSet = v.byteLength >= 3 && v.getUint8(2) === 0x01;
    } else if (op === 0x04) {
      const n = v.getUint8(2), fit = Math.floor((v.byteLength - 3) / 32);
      const offsetFor = store.offsetForFactory(this.name, this.clockOffset);
      for (let r = 0; r < Math.min(n, fit); r++) {
        const rec = P.parseRecord(new DataView(v.buffer, v.byteOffset + 3 + r * 32, 32), offsetFor);
        if (this._sink) this._sink.push(rec);
      }
    }
  }

  // The only function that writes to the ring.
  async #send(bytes, quietMs = 800, token) {
    const op = bytes[0];
    const okQuery = op in P.QUERY_WHITELIST && bytes.length === P.QUERY_WHITELIST[op];
    const okConfirmed = token === CONFIRM_TOKEN && op in P.CONFIRMED_ONLY && bytes.length === P.CONFIRMED_ONLY[op];
    if (!okQuery && !okConfirmed) { log(`Refused to send ${bytes.map(b => b.toString(16).padStart(2, '0')).join(' ')}: not allowed.`, 'warn'); return false; }
    if (!this.connected) throw new Error('Not connected');
    if (this.busy) throw new Error('Busy with another request');
    this.busy = true;
    try {
      await this._cmdChars();
      const pkt = new Uint8Array(bytes);
      log(`→ ${hex(new DataView(pkt.buffer))}`, 'debug');
      let count = 0, timer = null, finish;
      const done = new Promise(r => { finish = () => { this._waiter = null; r(); }; });
      this._waiter = { op, got: v => {
        count++; clearTimeout(timer);
        const endOfBatch = op === 0x04 && v.byteLength > 1 && v.getUint8(1) !== 0x00;
        timer = setTimeout(finish, endOfBatch ? 50 : quietMs);
      } };
      const w = this._cmdWrite;
      if (w.properties.writeWithoutResponse && w.writeValueWithoutResponse) await w.writeValueWithoutResponse(pkt);
      else if (w.writeValueWithResponse) await w.writeValueWithResponse(pkt);
      else await w.writeValue(pkt);
      if (!count) timer = setTimeout(finish, 10000);
      await done;
      if (!count) log(`No reply to 0x${op.toString(16).padStart(2, '0')} within 10 s.`, 'warn');
      return count > 0;
    } finally { this._waiter = null; this.busy = false; }
  }

  readClock() { return this.#send([0x05]); }
  readNewest() { return this.#send([0x08]); }
  readOldest() { return this.#send([0x07]); }
  async readRecords(start) {
    if (!Number.isInteger(start) || start < 0 || start > 0xffff) throw new Error('Index out of range');
    this._sink = [];
    try { await this.#send([0x04, start & 0xff, start >> 8], 2000); return this._sink; }
    finally { this._sink = null; }
  }
  // For tests of the safety net only.
  trySendRaw(bytes) { return this.#send(bytes); }

  // ---------- set ring clock (asks first) ----------
  async setTime(confirm) {
    this.clockOffset = null; this.newestIdx = null;
    await this.readClock(); await this.readNewest();
    if (this.clockOffset == null || this.newestIdx == null) throw new Error('Could not read the ring clock.');
    if (Math.abs(this.clockOffset) <= 5) return { changed: false, offset: this.clockOffset };
    const ok = await confirm({ offset: this.clockOffset, newest: this.newestIdx });
    if (!ok) { log('Set time cancelled. Nothing sent.'); return { changed: false, cancelled: true }; }
    store.saveSegment(this.name, this.newestIdx, this.clockOffset);
    log(`Records up to ${this.newestIdx} keep the old clock offset (${fmtDur(this.clockOffset)}).`);
    const now = Math.floor(Date.now() / 1000);
    this._lastSet = null;
    await this.#send([0x02, now & 0xff, (now >>> 8) & 0xff, (now >>> 16) & 0xff, (now >>> 24) & 0xff], 800, CONFIRM_TOKEN);
    if (this._lastSet !== true) log('The ring did not confirm the new time (expected 02 00 01).', 'warn');
    await sleep(400);
    await this.readClock();
    return { changed: this._lastSet === true, offset: this.clockOffset };
  }

  // ---------- sync all new records into the store ----------
  async sync(onProgress = () => {}) {
    if (this.syncing) return null;
    if (!this.connected) throw new Error('Not connected');
    const name = this.name || 'unknown';
    this.syncing = true;
    try {
      this.clockOffset = null; this.newestIdx = null; this.oldestIdx = null;
      await this.readClock(); await this.readNewest(); await this.readOldest();
      if (this.clockOffset == null || this.newestIdx == null) throw new Error('Could not read the ring clock or newest record.');
      const newest = this.newestIdx, oldest = this.oldestIdx;
      // Stored `idx` is a sequence number that keeps counting past the ring's uint16
      // wrap (identical to the ring index until the first wrap); `ringIdx` is the raw one.
      const lastSeq = await store.maxIdx(name);
      let prevSeq, prevRaw;                 // the record just before the first one to fetch
      if (lastSeq != null) {
        prevSeq = lastSeq; prevRaw = lastSeq % 0x10000;
        const ahead = P.idxDist(prevRaw, newest);
        const wrapped = oldest != null && oldest > newest;
        if (newest < prevRaw && !wrapped) {
          // Ring index went backwards without a wrap: it was reset. Continue the sequence.
          log(`Ring's newest record (${newest}) is below the last saved one (${prevRaw}): it was probably reset.`, 'warn');
          prevSeq = (Math.floor(lastSeq / 0x10000) + 1) * 0x10000 - 1; prevRaw = 0xffff;
        } else if (ahead === 0) { onProgress({ done: 0, total: 0 }); return { saved: 0, upToDate: true, newest }; }
      } else {
        const segs = store.loadSegments(name);
        // First sync: start after the last clock-set point (older records predate it), else the last ~24 h.
        // All index maths is circular (the ring's uint16 index wraps after 65535).
        const avail = oldest != null ? P.idxDist(oldest, newest) : 0xffff;   // records the ring still holds - 1
        let first = avail < 239 ? oldest : (newest - 239 + 0x10000) % 0x10000;
        if (segs.length) {
          const s = (segs[segs.length - 1].upToIndex + 1) % 0x10000;
          if (P.idxDist(s, newest) <= avail) first = s;                      // still on the ring: start there
        }
        prevRaw = (first - 1 + 0x10000) % 0x10000;
        prevSeq = prevRaw;
      }
      const total = P.idxDist(prevRaw, newest);
      if (total === 0) { onProgress({ done: 0, total: 0 }); return { saved: 0, upToDate: true, newest }; }
      let saved = 0, batches = 0;
      log(`Syncing ${total} records up to ${newest}…`);
      onProgress({ done: 0, total });
      while (saved < total && batches < 3000 && this.connected) {
        const start = (prevRaw + 1) % 0x10000;
        const got = [];
        for (const r of await this.readRecords(start)) {
          const step = P.idxDist(prevRaw, r.idx);
          if (step === 0 || step > total - saved) continue;   // duplicate or beyond newest
          r.ringIdx = r.idx; r.idx = prevSeq + step;
          got.push(r);
        }
        if (!got.length) break;
        got.sort((a, b) => a.idx - b.idx);
        await store.putRecords(name, got);
        const last = got[got.length - 1];
        prevSeq = last.idx; prevRaw = last.ringIdx;
        saved += got.length; batches++;
        onProgress({ done: saved, total });
      }
      log(`Sync done: ${saved} records saved.`);
      return { saved, upToDate: saved >= total, newest };
    } finally { this.syncing = false; }
  }
}
