// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// GB-1's CHAIN mode for the web synth: the take slots played in a row, the same as the firmware's
// (firmware/src/gb1_chain.c). Pure: no DOM, no clock; it drives a Recorder (js/recorder.js) through its chainHook.
// README.md "CHAIN mode" is the manual.
//
// A chain is up to 16 steps, each a take slot (0..7) and its repeats (1..16), LOOP or ONCE, and where a live jump
// waits: the end of the pass (quant 0) or of the step (quant 1). As bytes (the firmware's chain_t, 44):
//   0..3 "GB1C"  4 version (1)  5 steps  6 once  7 quant  8..23 the slots  24..39 the repeats
//   40..43 CRC-32 (little endian) of bytes 4..39

export const CHAIN_MAX = 16, CHAIN_SLOTS = 4, CHAIN_BYTES = 44, CHAIN_VER = 1;
export const Q_PASS = 0, Q_STEP = 1;
// the channel 16 reports (README "Confirmations"): code, value
export const RP = {
  CHAIN_QUEUE: 0x08, CHAIN_JUMP: 0x09, CHAIN_STATE: 0x0c, CHAIN_STEP: 0x0d, CHAIN_SKIP: 0x0e, CHAIN_SAVED: 0x0f,
  CHAIN_LOADED: 0x10, CHAIN_EMPTY: 0x11, CHAIN_ASK_SAVE: 0x12, CHAIN_ERROR: 0x13,
  TAKE_SAVED: 0x14, TAKE_LOADED: 0x15, TAKE_EMPTY: 0x16, TAKE_ASK_SAVE: 0x17, TAKE_ASK_CLEAR: 0x18, TAKE_CLEARED: 0x19,
  TAKE_ERROR: 0x1a, PAT_SAVED: 0x20, PAT_LOADED: 0x21, PAT_EMPTY: 0x22, PAT_ASK_SAVE: 0x23, PAT_ERROR: 0x24,
  MODE: 0x25, TAKE_STATE: 0x26, PAT_STATE: 0x27,
};

const CRC_T = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = CRC_T[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** Every slot that holds a take, in order, once each, looping. */
export function defaultChain(used) {
  const steps = [];
  for (let s = 0; s < 8; s++) if (used[s]) steps.push({ slot: s, rep: 1 });
  return { steps: steps.length ? steps : [{ slot: 0, rep: 1 }], once: 0, quant: Q_PASS };
}

export function packChain(c) {
  const b = new Uint8Array(CHAIN_BYTES);
  b.set([0x47, 0x42, 0x31, 0x43, CHAIN_VER, c.steps.length, c.once ? 1 : 0, c.quant ? 1 : 0]);
  for (let i = 0; i < CHAIN_MAX; i++) { const st = c.steps[i]; b[8 + i] = st ? st.slot : 0; b[24 + i] = st ? st.rep : 1; }
  const k = crc32(b.subarray(4, 40));
  b[40] = k & 0xff; b[41] = (k >>> 8) & 0xff; b[42] = (k >>> 16) & 0xff; b[43] = k >>> 24;
  return b;
}

/** The chain in b, or null when it is not a whole, sane one (a damaged chain is never loaded). */
export function unpackChain(b) {
  if (!b || b.length !== CHAIN_BYTES || b[0] !== 0x47 || b[1] !== 0x42 || b[2] !== 0x31 || b[3] !== 0x43) return null;
  const n = b[5];
  if (b[4] !== CHAIN_VER || n < 1 || n > CHAIN_MAX || b[6] > 1 || b[7] > 1) return null;
  for (let i = 0; i < CHAIN_MAX; i++) if (b[8 + i] > 7 || b[24 + i] < 1 || b[24 + i] > 16) return null;
  if (((b[40] | (b[41] << 8) | (b[42] << 16) | (b[43] << 24)) >>> 0) !== crc32(b.subarray(4, 40))) return null;
  const steps = [];
  for (let i = 0; i < n; i++) steps.push({ slot: b[8 + i], rep: b[24 + i] });
  return { steps, once: b[6], quant: b[7] };
}

/**
 * Plays a chain on a Recorder. loadTake(slot) gives a slot's take (its toJSON) or null; sink gets
 * report(code, value), chirp(name) and restore(snap) (each take plays with its own patch).
 * The next take starts at the very ms the last pass ended (recorder.pass moves on by the take's length).
 */
export class ChainPlayer {
  constructor(rec, loadTake, sink) {
    this.rec = rec; this.loadTake = loadTake; this.sink = sink;
    this.chain = defaultChain([]);
    this.playing = false; this.cur = 0; this.pass = 0; this.next = -1;
    rec.chainHook = null;
  }

  _enter(i) {                                   // step i's take, or the next that has one (each empty buzzed)
    const n = this.chain.steps.length;
    for (let k = 0; k < n; k++, i++) {
      if (i >= n) { if (this.chain.once) return false; i = 0; }
      const st = this.chain.steps[i], t = this.loadTake(st.slot);
      if (t) {
        try { this.rec.read(t, true); } catch (e) { this.sink.report(RP.CHAIN_SKIP, st.slot + 1); this.sink.chirp('EMPTY'); continue; }
        this.cur = i; this.pass = 0;
        this.sink.report(RP.CHAIN_STEP, i + 1);
        return true;
      }
      this.sink.report(RP.CHAIN_SKIP, st.slot + 1);
      this.sink.chirp('EMPTY');
    }
    return false;
  }

  _restore() { this.sink.restore(this.rec.snap); }

  start(now) {
    const r = this.rec;
    if (r.state === 'REC' || r.state === 'DUB' || r.state === 'ARMED') return false;
    if (r.state === 'PLAY') r.play(now);        // (stops it)
    if (!this._enter(0)) { this.sink.report(RP.CHAIN_STATE, 0); this.sink.chirp('EMPTY'); return false; }
    this.playing = true; this.next = -1;
    r.chainHook = (t) => this._onEnd(t);
    this.sink.report(RP.CHAIN_STATE, 1);
    r.pass = now; r.ip = 0;
    this._restore();
    r._set('PLAY');
    r.run(now);
    return true;
  }

  stop(now) {
    if (!this.playing) return;
    this.playing = false; this.next = -1;
    this.rec.chainHook = null;
    if (this.rec.state === 'PLAY') this.rec.play(now);
    this.sink.report(RP.CHAIN_STATE, 0);
  }

  _onEnd(now) {                                 // the recorder, at a take's end: true = the next pass is set up
    const r = this.rec, end = r.pass + r.len, c = this.chain;
    this.pass++;
    if (this.next >= 0 && this.next < c.steps.length && (c.quant === Q_PASS || this.pass >= c.steps[this.cur].rep)) {
      const i = this.next;
      this.next = -1;
      if (!this._enter(i)) { this._halt(); return false; }
      this.sink.report(RP.CHAIN_JUMP, this.cur + 1);
    } else if (this.pass >= c.steps[this.cur].rep) {
      const i = this.cur + 1;
      if (i >= c.steps.length && c.once) { this._halt(); return false; }
      if (!this._enter(i >= c.steps.length ? 0 : i)) { this._halt(); return false; }
    }
    r.pass = end;
    if (now - r.pass >= r.len) r.pass = now;    // (far behind: from now)
    r.ip = 0;
    this._restore();
    return true;
  }

  _halt() {
    this.playing = false; this.next = -1;
    this.rec.chainHook = null;
    this.rec._stop();
    this.sink.report(RP.CHAIN_STATE, 0);
  }

  /** The step that plays next anyway: this one while it has repeats left (and jumps wait for the pass), else the next. */
  natural() {
    const c = this.chain;
    if (c.quant === Q_PASS && this.pass + 1 < c.steps[this.cur].rep) return this.cur;
    return this.cur + 1 >= c.steps.length ? 0 : this.cur + 1;
  }

  /** Queue step i to play next (live; the stored chain never changes). The step coming anyway clears the queue. */
  queue(i) {
    if (!this.playing || i < 0 || i >= this.chain.steps.length) { this.sink.chirp('EMPTY'); return; }
    this.next = i === this.natural() ? -1 : i;
    this.sink.chirp('TICK');
    this.sink.report(RP.CHAIN_QUEUE, this.next >= 0 ? i + 1 : 0);
  }

  queueBy(d) {
    const n = this.chain.steps.length, q = this.next >= 0 ? this.next : this.natural();
    this.queue((((q + d) % n) + n) % n);
  }

  /** The queued step (else the next one) from now: the hanging notes end first. */
  jumpNow(now) {
    if (!this.playing) return;
    const i = this.next >= 0 ? this.next : this.natural(), r = this.rec;
    this.next = -1;
    r._release();
    if (!this._enter(i)) { this._halt(); return; }
    this.sink.report(RP.CHAIN_JUMP, this.cur + 1);
    r.pass = now; r.ip = 0;
    this._restore();
    r.run(now);
  }
}
