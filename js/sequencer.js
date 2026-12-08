// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// GB-1's STEP mode for the web synth: the pattern frame and the step clock, the same as the firmware's
// (firmware/src/gb1_step.c), so a pattern is the same bytes and plays at the same samples on both. Pure: no DOM,
// no clock of its own. README.md "STEP mode" is the manual, "Pattern frame" the layout.
//
// A pattern is 528 bytes:
//   0..3   "GB1P"            4   format version (1)       5   length, 1..64 steps
//   6, 7   tempo, BPM 40..300 (little endian)            8   swing, 50..75 (%: where the off-beat 16th falls)
//   9..11  POLY: lanes 1..3's library slot (0..127), 255 = the patch playing
//   12..15 CRC-32 (little endian) of all 528 bytes with these four as 0
//   16..   the steps, lane by lane (64 each), 2 bytes a step:
//          [tie << 7 | note]  [accent << 7 | velocity]; velocity 0 is a rest (the note is kept)

export const PAT_BYTES = 528, PAT_STEPS = 64, PAT_LANES = 4, PAT_VER = 1, SLOT_PLAYING = 0xff;
export const BPM_MIN = 40, BPM_MAX = 300, SWING_MIN = 50, SWING_MAX = 75;
// POLY lane 4 is noise drums: the note's name picks one (C, C# KICK; D..E SNARE; F..G# NOISE HAT; A..B TOM)
export const DRUM_NAMES = ['KICK', 'SNARE', 'NOISE HAT', 'TOM'];
export const DRUM_OF = [0, 0, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3];

const CRC_T = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_T[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export function patternCrc(b) { const t = Uint8Array.from(b); t[12] = t[13] = t[14] = t[15] = 0; return crc32(t); }
export function sealPattern(b) {
  const c = patternCrc(b);
  b[12] = c & 0xff; b[13] = (c >>> 8) & 0xff; b[14] = (c >>> 16) & 0xff; b[15] = c >>> 24;
  return b;
}

export const patLength = (b) => b[5];
export const patTempo = (b) => b[6] | (b[7] << 8);
export const patSwing = (b) => b[8];
export const laneSlot = (b, l) => b[9 + l];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(+v) || 0));
export function setLength(b, n) { b[5] = clamp(n, 1, PAT_STEPS); }
export function setTempo(b, bpm) { const v = clamp(bpm, BPM_MIN, BPM_MAX); b[6] = v & 0xff; b[7] = v >> 8; }
export function setSwing(b, s) { b[8] = clamp(s, SWING_MIN, SWING_MAX); }
export function setLaneSlot(b, l, s) { if (l < 3) b[9 + l] = s === SLOT_PLAYING || s == null ? SLOT_PLAYING : clamp(s, 0, 127); }

/** A new pattern: 16 steps of rests, 120 BPM, straight, the lanes on the patch playing. */
export function newPattern() {
  const b = new Uint8Array(PAT_BYTES);
  b.set([0x47, 0x42, 0x31, 0x50, PAT_VER, 16, 120, 0, 50, SLOT_PLAYING, SLOT_PLAYING, SLOT_PLAYING]);
  return sealPattern(b);
}

/** '' when b is a whole, sane pattern, else why not. A pattern that fails is never loaded. */
export function checkPattern(b) {
  if (!b || b.length !== PAT_BYTES) return 'not 528 bytes';
  if (b[0] !== 0x47 || b[1] !== 0x42 || b[2] !== 0x31 || b[3] !== 0x50) return 'not a GB-1 pattern';
  if (b[4] !== PAT_VER) return `format ${b[4]} is not known`;
  const bpm = patTempo(b);
  if (b[5] < 1 || b[5] > PAT_STEPS || bpm < BPM_MIN || bpm > BPM_MAX || b[8] < SWING_MIN || b[8] > SWING_MAX) return 'a value out of range';
  for (let l = 0; l < 3; l++) if (b[9 + l] > 127 && b[9 + l] !== SLOT_PLAYING) return 'a lane slot out of range';
  const c = (b[12] | (b[13] << 8) | (b[14] << 16) | (b[15] << 24)) >>> 0;
  if (c !== patternCrc(b)) return 'damaged (CRC)';
  return '';
}

const at = (l, s) => 16 + (l * PAT_STEPS + s) * 2;
export function getStep(b, l, s) {
  const o = at(l, s), vel = b[o + 1] & 0x7f;
  return { note: b[o] & 0x7f, vel, accent: b[o + 1] >> 7, tie: b[o] >> 7, rest: vel === 0 };
}
/** Write a step: {note, vel (0 = rest), accent, tie}; fields left out keep their value. */
export function setStep(b, l, s, st) {
  const o = at(l, s), cur = getStep(b, l, s);
  const note = st.note ?? cur.note, vel = st.vel ?? cur.vel, acc = st.accent ?? cur.accent, tie = st.tie ?? cur.tie;
  b[o] = (tie ? 0x80 : 0) | clamp(note, 0, 127);
  b[o + 1] = (acc ? 0x80 : 0) | clamp(vel, 0, 127);
}

export const toHex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
export function fromHex(h) {
  const s = String(h);
  if (!/^([0-9a-f]{2})*$/i.test(s)) throw new Error('bad hex');
  return Uint8Array.from(s.match(/../g) || [], (x) => parseInt(x, 16));
}

/** The pattern as JSON (a file, or a slot in localStorage): readable fields and the exact bytes. */
export function patternToJSON(b) {
  sealPattern(b);
  const lanes = [];
  for (let l = 0; l < PAT_LANES; l++) {
    const row = [];
    for (let s = 0; s < patLength(b); s++) { const st = getStep(b, l, s); row.push(st.rest ? null : [st.note, st.vel, st.accent, st.tie]); }
    lanes.push(row);
  }
  return { format: 'gb1-pattern', version: PAT_VER, length: patLength(b), tempo: patTempo(b), swing: patSwing(b),
    laneSlots: [0, 1, 2].map((l) => (laneSlot(b, l) === SLOT_PLAYING ? null : laneSlot(b, l))), lanes, bytes: toHex(b) };
}

/** A pattern from JSON. With `bytes`, they must be a whole pattern (a damaged one throws); without, the fields
 *  are checked and the bytes built from them. */
export function patternFromJSON(o) {
  if (!o || o.format !== 'gb1-pattern') throw new Error('not a GB-1 pattern');
  if (o.bytes !== undefined) {
    const b = fromHex(o.bytes), why = checkPattern(b);
    if (why) throw new Error(why);
    return b;
  }
  const b = newPattern();
  setLength(b, o.length); setTempo(b, o.tempo); setSwing(b, o.swing);
  (o.laneSlots || []).slice(0, 3).forEach((s, l) => setLaneSlot(b, l, s));
  (o.lanes || []).slice(0, PAT_LANES).forEach((row, l) => (row || []).slice(0, PAT_STEPS).forEach((st, s) => {
    if (Array.isArray(st)) setStep(b, l, s, { note: st[0], vel: Math.max(1, clamp(st[1], 1, 127)), accent: st[2] ? 1 : 0, tie: st[3] ? 1 : 0 });
  }));
  return sealPattern(b);
}

/**
 * The step clock and the lanes' notes. Time is in samples: step k of a run falls at
 * start + floor(k * rate * 15 / BPM), kept as a whole part and a remainder (no drift), plus the swing on odd steps:
 * floor(per * (swing - 50) / 50), per = floor(rate * 15 / BPM). fire() gives each lane's action:
 *   {lane, kind: 'off', note}                       a rest (or stop) ends the note
 *   {lane, kind: 'on', note, vel, prev, replaces}   a new note (replaces: the note it cuts, else -1)
 *   {lane, kind: 'legato', note, vel, prev}         a tie to another note: no new attack
 * A tie to the same note, or a rest with nothing sounding, does nothing. An accent plays at velocity 127.
 */
export class Sequencer {
  constructor(sampleRate = 44100) {
    this.num = Math.round(sampleRate) * 15;
    this.pat = newPattern();
    this.playing = false;
    this.step = 0; this.gridAt = 0; this.gridRem = 0;
    this.snd = [-1, -1, -1, -1]; this.prev = [-1, -1, -1, -1];
    this.fired = false;   // a step of this run has played (so step 0 again is a new pass)
    this.onPass = null;   // (at) => bool: a chain (js/engine.js): at each pass's end, may set the next pattern;
                          // false stops here (the notes end at `at`)
  }

  setPattern(b) { this.pat = b; }

  start(at) {
    this.playing = true; this.step = 0; this.gridAt = at; this.gridRem = 0; this.fired = false;
    this.snd = [-1, -1, -1, -1]; this.prev = [-1, -1, -1, -1];
  }

  /** The notes still sounding, as 'off' actions; the clock stops. */
  stop() {
    const acts = [];
    for (let l = 0; l < PAT_LANES; l++) if (this.snd[l] >= 0) { acts.push({ lane: l, kind: 'off', note: this.snd[l] }); this.snd[l] = -1; }
    this.playing = false;
    return acts;
  }

  /** The sample the next step is due at (Infinity when stopped). */
  nextAt() {
    if (!this.playing) return Infinity;
    if (this.step >= patLength(this.pat)) this.step = 0;
    const per = Math.floor(this.num / patTempo(this.pat));
    return this.gridAt + (this.step & 1 ? Math.floor((per * (patSwing(this.pat) - 50)) / 50) : 0);
  }

  /** Play the next step: {step, at, actions}. At a pass's end onPass may change the pattern (its tempo counts
   *  from this very sample: the grid's remainder is kept only when the tempo stays) or stop: {step: -1, at, the
   *  notes' 'off' actions}. */
  fire() {
    const at = this.nextAt();
    if (this.step === 0 && this.fired && this.onPass) {
      const bpm0 = patTempo(this.pat);
      if (this.onPass(at) === false) return { step: -1, at, actions: this.stop() };
      if (patTempo(this.pat) !== bpm0) this.gridRem = 0;
    }
    this.fired = true;
    const s = this.step, b = this.pat, bpm = patTempo(b), acts = [];
    for (let l = 0; l < PAT_LANES; l++) {
      const st = getStep(b, l, s), old = this.snd[l];
      const vel = st.accent ? 127 : st.vel;
      if (st.rest) { if (old >= 0) { acts.push({ lane: l, kind: 'off', note: old }); this.snd[l] = -1; } }
      else if (st.tie && old >= 0) {
        if (st.note !== old) { acts.push({ lane: l, kind: 'legato', note: st.note, vel, prev: old, replaces: old }); this.snd[l] = this.prev[l] = st.note; }
      } else {
        acts.push({ lane: l, kind: 'on', note: st.note, vel, prev: this.prev[l], replaces: old });
        this.snd[l] = this.prev[l] = st.note;
      }
    }
    this.gridAt += Math.floor(this.num / bpm);
    this.gridRem += this.num % bpm;
    while (this.gridRem >= bpm) { this.gridRem -= bpm; this.gridAt++; }
    this.step = s + 1 >= patLength(b) ? 0 : s + 1;
    return { step: s, at, actions: acts };
  }
}
