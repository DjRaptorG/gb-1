// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// GB-1's CHAIN mode for the web synth: takes and STEP patterns played in a row, the same as the firmware's
// (firmware/src/gb1_chain.c). Pure: no DOM, no clock; it drives a Recorder (js/recorder.js) through its chainHook,
// and, for pattern steps, the synth's sequencer through a host (GBSynth.chainPlay, in the AudioWorklet), so pattern
// boundaries are exact to the sample. README.md "CHAIN mode" is the manual.
//
// A chain is up to 16 steps, each a slot code and its repeats (1..16), LOOP or ONCE, and where a live jump waits:
// the end of the pass (quant 0) or of the step (quant 1). A slot code is 0..7 a take slot (T1..T8), 8..15 a pattern
// slot (P1..P8), 16..23 a demo pattern (D1..D8, read-only, built in). As bytes (the firmware's chain_t, 44):
//   0..3 "GB1C"  4 version  5 steps  6 once  7 quant  8..23 the slot codes  24..39 the repeats
//   40..43 CRC-32 (little endian) of bytes 4..39
// Version 1 is 0.3's: every step a take (codes 0..7). Version 2 allows 0..23. A chain of takes only is written as
// version 1, so 0.3 still reads it; 0.3's chains load as they are.

export const CHAIN_MAX = 16, CHAIN_SLOTS = 4, CHAIN_BYTES = 44, CHAIN_VER = 2;
export const Q_PASS = 0, Q_STEP = 1;
export const K_TAKE = 0, K_PAT = 1, K_DEMO = 2, SLOT_CODES = 24;
export const slotKind = (code) => code >> 3;
export const slotName = (code) => 'TPD'[code >> 3] + ((code & 7) + 1);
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
  const ver = c.steps.some((st) => st.slot >= 8) ? 2 : 1;
  b.set([0x47, 0x42, 0x31, 0x43, ver, c.steps.length, c.once ? 1 : 0, c.quant ? 1 : 0]);
  for (let i = 0; i < CHAIN_MAX; i++) { const st = c.steps[i]; b[8 + i] = st ? st.slot : 0; b[24 + i] = st ? st.rep : 1; }
  const k = crc32(b.subarray(4, 40));
  b[40] = k & 0xff; b[41] = (k >>> 8) & 0xff; b[42] = (k >>> 16) & 0xff; b[43] = k >>> 24;
  return b;
}

/** The chain in b, or null when it is not a whole, sane one (a damaged chain is never loaded). */
export function unpackChain(b) {
  if (!b || b.length !== CHAIN_BYTES || b[0] !== 0x47 || b[1] !== 0x42 || b[2] !== 0x31 || b[3] !== 0x43) return null;
  const n = b[5], codes = b[4] === 1 ? 8 : b[4] === 2 ? SLOT_CODES : 0;
  if (!codes || n < 1 || n > CHAIN_MAX || b[6] > 1 || b[7] > 1) return null;
  for (let i = 0; i < CHAIN_MAX; i++) if (b[8 + i] >= codes || b[24 + i] < 1 || b[24 + i] > 16) return null;
  if (((b[40] | (b[41] << 8) | (b[42] << 16) | (b[43] << 24)) >>> 0) !== crc32(b.subarray(4, 40))) return null;
  const steps = [];
  for (let i = 0; i < n; i++) steps.push({ slot: b[8 + i], rep: b[24 + i] });
  return { steps, once: b[6], quant: b[7] };
}

/**
 * Where a chain is and what comes next: the step, its pass, the step queued live. Shared by the page's
 * ChainPlayer and the synth's pattern half (js/engine.js), so both decide alike. tryEnter(i, step) readies step
 * i (true) or says it is empty (false: skipped, with a buzz); sink gets report(code, value) and chirp(name).
 */
export class ChainCursor {
  constructor(chain, tryEnter, sink) {
    this.chain = chain; this.tryEnter = tryEnter; this.sink = sink;
    this.cur = 0; this.pass = 0; this.next = -1;
  }

  /** Step i, or the next that is not empty (each empty one buzzed); false: none (or ONCE ran out). */
  enter(i) {
    const n = this.chain.steps.length;
    for (let k = 0; k < n; k++, i++) {
      if (i >= n) { if (this.chain.once) return false; i = 0; }
      const st = this.chain.steps[i];
      if (this.tryEnter(i, st)) { this.cur = i; this.pass = 0; this.sink.report(RP.CHAIN_STEP, i + 1); return true; }
      this.sink.report(RP.CHAIN_SKIP, st.slot + 1);
      this.sink.chirp('EMPTY');
    }
    return false;
  }

  /** A pass has ended: 0 the chain stops, 1 the same step plays again (a repeat), 2 a step was entered. */
  passEnd() {
    const c = this.chain;
    this.pass++;
    if (this.next >= 0 && this.next < c.steps.length && (c.quant === Q_PASS || this.pass >= c.steps[this.cur].rep)) {
      const i = this.next;
      this.next = -1;
      if (!this.enter(i)) return 0;
      this.sink.report(RP.CHAIN_JUMP, this.cur + 1);
      return 2;
    }
    if (this.pass < c.steps[this.cur].rep) return 1;
    const i = this.cur + 1;
    if (i >= c.steps.length && c.once) return 0;
    return this.enter(i >= c.steps.length ? 0 : i) ? 2 : 0;
  }

  /** The step that plays next anyway: this one while it has repeats left (and jumps wait for the pass), else the next. */
  natural() {
    const c = this.chain;
    if (c.quant === Q_PASS && this.pass + 1 < c.steps[this.cur].rep) return this.cur;
    return this.cur + 1 >= c.steps.length ? 0 : this.cur + 1;
  }
}

/**
 * Plays a chain. load(code) gives a take slot's take (its toJSON) or a pattern's {bytes, lanes, patch}, or null
 * when the slot is empty; sink gets report(code, value), chirp(name), restore(snap) (each take plays with its own
 * patch) and, optionally, patch(p) (a demo step set the patch playing). host, for chains with patterns, is the
 * synth's pattern half: play(cfg), queue(next), jump(), halt(); its messages come back through fromHost(m, now).
 * A take starts at the very ms the last pass ended (recorder.pass moves on by the take's length).
 */
export class ChainPlayer {
  constructor(rec, load, sink, host = null) {
    this.rec = rec; this.load = load; this.sink = sink; this.host = host;
    this.cc = new ChainCursor(defaultChain([]), (i, st) => this._try(st), sink);
    this.playing = false; this.phase = 'take';
    rec.chainHook = null;
  }

  get chain() { return this.cc.chain; }
  set chain(c) { this.cc.chain = c; }
  get cur() { return this.cc.cur; }
  get pass() { return this.cc.pass; }
  get next() { return this.cc.next; }
  set next(v) { this.cc.next = v; }

  _try(st) {                                    // ready a step: a take into the recorder, or a pattern for the host
    const d = this.load(st.slot);
    if (!d) return false;
    if (slotKind(st.slot) === K_TAKE) {
      try { this.rec.read(d, true); } catch (e) { return false; }
      this.phase = 'take';
      return true;
    }
    if (!this.host) return false;               // (patterns play on the synth's sequencer)
    this.phase = 'pat';
    return true;
  }

  /** Every step as the synth's pattern half needs it: a pattern's bytes, a take, or empty. */
  resolve() {
    return this.chain.steps.map((st) => {
      const d = this.load(st.slot);
      if (!d) return { kind: 'empty' };
      if (slotKind(st.slot) === K_TAKE) return { kind: 'take' };
      return { kind: 'pat', bytes: d.bytes, lanes: d.lanes || null, patch: d.patch || null };
    });
  }

  _restore() { this.sink.restore(this.rec.snap); }

  _go(now) {                                    // the step just entered, from now
    const r = this.rec;
    if (this.phase === 'take') {
      r.pass = now; r.ip = 0;
      this._restore();
      if (r.state !== 'PLAY') r._set('PLAY');
      r.run(now);
      return;
    }
    if (r.state === 'PLAY') r._stop();
    this.host.play({ chain: this.chain, res: this.resolve(), cur: this.cur, next: this.next });
  }

  start(now) {
    const r = this.rec;
    if (r.state === 'REC' || r.state === 'DUB' || r.state === 'ARMED') return false;
    if (r.state === 'PLAY') r.play(now);        // (stops it)
    if (!this.cc.enter(0)) { this.sink.report(RP.CHAIN_STATE, 0); this.sink.chirp('EMPTY'); return false; }
    this.playing = true; this.next = -1;
    r.chainHook = (t) => this._onEnd(t);
    this.sink.report(RP.CHAIN_STATE, 1);
    this._go(now);
    return true;
  }

  stop(now) {
    if (!this.playing) return;
    this.playing = false; this.next = -1;
    this.rec.chainHook = null;
    if (this.phase === 'pat' && this.host) this.host.halt();
    if (this.rec.state === 'PLAY') this.rec.play(now);
    this.sink.report(RP.CHAIN_STATE, 0);
  }

  _onEnd(now) {                                 // the recorder, at a take's end: true = the next pass is set up
    const r = this.rec, end = r.pass + r.len;
    const k = this.cc.passEnd();
    if (!k) { this._halt(); return false; }
    if (this.phase === 'pat') { this._go(now); return false; }   // (a pattern next: the take stops here)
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

  /** The synth's pattern half says where it is, or hands a take back. */
  fromHost(m, now) {
    if (!this.playing) return;
    const cc = this.cc;
    switch (m.type) {
      case 'report':
        if (m.code === RP.CHAIN_STEP || m.code === RP.CHAIN_JUMP) { cc.cur = m.v - 1; if (m.code === RP.CHAIN_STEP) cc.pass = 0; }
        this.sink.report(m.code, m.v);
        break;
      case 'chirp': this.sink.chirp(m.name); break;
      case 'pos': cc.cur = m.cur; cc.pass = m.pass; cc.next = m.next; break;
      case 'patch': if (this.sink.patch) this.sink.patch(m.patch); break;
      case 'end': this.playing = false; cc.next = -1; this.rec.chainHook = null; this.sink.report(RP.CHAIN_STATE, 0); break;
      case 'take': {                            // the patterns stop here; step m.i's take from now
        cc.cur = m.i; cc.pass = 0;
        if (this._try(cc.chain.steps[m.i])) { this._go(now); break; }
        this.sink.report(RP.CHAIN_SKIP, cc.chain.steps[m.i].slot + 1);
        this.sink.chirp('EMPTY');
        const i = m.i + 1;
        if ((i >= cc.chain.steps.length && cc.chain.once) || !cc.enter(i >= cc.chain.steps.length ? 0 : i)) { this._halt(); break; }
        this._go(now);
        break;
      }
      default: break;
    }
  }

  natural() { return this.cc.natural(); }

  /** Queue step i to play next (live; the stored chain never changes). The step coming anyway clears the queue. */
  queue(i) {
    if (!this.playing || i < 0 || i >= this.chain.steps.length) { this.sink.chirp('EMPTY'); return; }
    this.next = i === this.natural() ? -1 : i;
    if (this.phase === 'pat' && this.host) this.host.queue(this.next);
    this.sink.chirp('TICK');
    this.sink.report(RP.CHAIN_QUEUE, this.next >= 0 ? i + 1 : 0);
  }

  queueBy(d) {
    const n = this.chain.steps.length, q = this.next >= 0 ? this.next : this.natural();
    this.queue((((q + d) % n) + n) % n);
  }

  /** The queued step (else the next one) from now: the hanging notes end first. Returns the step it goes to. */
  jumpNow(now) {
    if (!this.playing) return -1;
    const i = this.next >= 0 ? this.next : this.natural(), r = this.rec;
    if (this.phase === 'pat') { this.next = -1; this.host.jump(); return i; }
    this.next = -1;
    r._release();
    if (!this.cc.enter(i)) { this._halt(); return -1; }
    this.sink.report(RP.CHAIN_JUMP, this.cur + 1);
    this._go(now);
    return this.cur;
  }
}
