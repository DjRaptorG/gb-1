// GB-1 engine: the "sound driver" that sits on top of the APU core.
// Pure JS (no DOM). It plays patches by writing APU registers on note events
// and on a 64 Hz driver frame tick (65536 master clocks, the same rate as the
// APU's envelope clock), so vibrato, arpeggio, portamento and pitch bend are
// all period-register modulation, as a real GB music driver does it.
//
// Every patch parameter is a small integer and the patch maps 1:1 to a 64-byte
// frame (packPatch / unpackPatch), so the FM-1 firmware (no FPU) can store and
// send the same patches. See README.md "Patch format".

import { APU, REG, MASTER_CLOCK, NOISE_DIVISORS, periodForNote } from './apu.js';
import { Sequencer, DRUM_OF } from './sequencer.js';
import { ChainCursor, RP } from './chain.js';
import { CHIRPS } from './chirps.js';

export const FRAME_CYCLES = 65536;
export const TICK_HZ = MASTER_CLOCK / FRAME_CYCLES; // exactly 64
export const PATCH_BYTES = 64;
export const CATEGORIES = ['lead', 'bass', 'pad', 'pluck', 'chord', 'fx', 'drum', 'keys'];

// ------------------------------------------------------------------ patches
export const WAVE_PRESETS = {
  triangle: Array.from({ length: 32 }, (_, i) => (i < 16 ? i : 31 - i)),
  sine: Array.from({ length: 32 }, (_, i) => Math.round(7.5 + 7.5 * Math.sin((i / 32) * 2 * Math.PI))),
  saw: Array.from({ length: 32 }, (_, i) => i >> 1),
  square: Array.from({ length: 32 }, (_, i) => (i < 16 ? 15 : 0)),
  pulse25: Array.from({ length: 32 }, (_, i) => (i < 8 ? 15 : 0)),
};

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const int = (v, d, lo, hi) => (typeof v === 'number' && isFinite(v) ? clamp(Math.round(v), lo, hi) : d);
const flag = (v, d) => (v === undefined ? d : v ? 1 : 0);

// pan: bit 1 = left, bit 0 = right (3 = both, 0 = muted), as NR51 holds it
export function defaultPatch() {
  return {
    name: 'INIT', category: 0,
    ch1: { on: 1, duty: 2, vol: 12, envUp: 0, envPeriod: 0, sweepPeriod: 0, sweepNeg: 0, sweepShift: 0, length: 0, pan: 3, coarse: 0, fine: 0, delay: 0, fixed: 0 },
    ch2: { on: 0, duty: 2, vol: 12, envUp: 0, envPeriod: 0, length: 0, pan: 3, coarse: 0, fine: 0, delay: 0, fixed: 0 },
    ch3: { on: 0, level: 1, wave: WAVE_PRESETS.triangle.slice(), length: 0, pan: 3, coarse: 0, fine: 0, delay: 0, fixed: 0 },
    ch4: { on: 0, vol: 12, envUp: 0, envPeriod: 2, shift: 2, width7: 0, divisor: 0, keyTrack: 0, length: 0, pan: 3, delay: 0 },
    vib: { depth: 0, rate: 11, delay: 13 },
    porta: 0,
    arp: { on: 0, speed: 1, notes: [0, 4, 7] },
    release: 0, velSens: 1, legato: 1,
  };
}

function normTone(s, d, wave) {
  return {
    length: int(s.length, d.length, 0, wave ? 255 : 64),
    pan: int(s.pan, d.pan, 0, 3),
    coarse: int(s.coarse, d.coarse, -24, 24),
    fine: int(s.fine, d.fine, -50, 50),
    delay: int(s.delay, d.delay, 0, 255),
    fixed: int(s.fixed, d.fixed, 0, 127),
  };
}

/** Validate/complete a patch (e.g. from an imported JSON file). All fields become integers in range. */
export function normalizePatch(p) {
  const d = defaultPatch();
  if (!p || typeof p !== 'object') return d;
  const c1 = p.ch1 || {}, c2 = p.ch2 || {}, c3 = p.ch3 || {}, c4 = p.ch4 || {}, vib = p.vib || {}, arp = p.arp || {};
  let cat = p.category;
  if (typeof cat === 'string') cat = Math.max(0, CATEGORIES.indexOf(cat));
  return {
    name: String(p.name || 'UNTITLED').toUpperCase().replace(/[^\x20-\x7e]/g, '?').slice(0, 12),
    category: int(cat, 0, 0, 15),
    ch1: {
      on: flag(c1.on, d.ch1.on), duty: int(c1.duty, 2, 0, 3), vol: int(c1.vol, 12, 0, 15),
      envUp: flag(c1.envUp, 0), envPeriod: int(c1.envPeriod, 0, 0, 7),
      sweepPeriod: int(c1.sweepPeriod, 0, 0, 7), sweepNeg: flag(c1.sweepNeg, 0), sweepShift: int(c1.sweepShift, 0, 0, 7),
      ...normTone(c1, d.ch1, false),
    },
    ch2: {
      on: flag(c2.on, d.ch2.on), duty: int(c2.duty, 2, 0, 3), vol: int(c2.vol, 12, 0, 15),
      envUp: flag(c2.envUp, 0), envPeriod: int(c2.envPeriod, 0, 0, 7),
      ...normTone(c2, d.ch2, false),
    },
    ch3: {
      on: flag(c3.on, d.ch3.on), level: int(c3.level, 1, 0, 3),
      wave: (Array.isArray(c3.wave) && c3.wave.length === 32 ? c3.wave : d.ch3.wave).map((x) => int(x, 0, 0, 15)),
      ...normTone(c3, d.ch3, true),
    },
    ch4: {
      on: flag(c4.on, d.ch4.on), vol: int(c4.vol, 12, 0, 15), envUp: flag(c4.envUp, 0), envPeriod: int(c4.envPeriod, 2, 0, 7),
      shift: int(c4.shift, 2, 0, 15), width7: flag(c4.width7, 0), divisor: int(c4.divisor, 0, 0, 7),
      keyTrack: flag(c4.keyTrack, 0), length: int(c4.length, 0, 0, 64), pan: int(c4.pan, 3, 0, 3), delay: int(c4.delay, 0, 0, 255),
    },
    vib: { depth: int(vib.depth, 0, 0, 15), rate: int(vib.rate, 11, 0, 15), delay: int(vib.delay, 13, 0, 255) },
    porta: int(p.porta, 0, 0, 255),
    arp: {
      on: flag(arp.on, 0), speed: int(arp.speed, 1, 1, 15),
      notes: (Array.isArray(arp.notes) && arp.notes.length ? arp.notes : [0, 4, 7]).slice(0, 4).map((x) => int(x, 0, -48, 48)),
    },
    release: int(p.release, 0, 0, 7), velSens: flag(p.velSens, 1), legato: flag(p.legato, 1),
  };
}

// ------------------------------------------------------- 64-byte patch frame
const s8 = (v) => v & 0xff;
const u8s = (b) => (b > 127 ? b - 256 : b);

/** Patch -> 64-byte Uint8Array (layout in README.md). */
export function packPatch(patch) {
  const p = normalizePatch(patch), b = new Uint8Array(PATCH_BYTES);
  const name = p.name.padEnd(12, ' ');
  for (let i = 0; i < 12; i++) b[i] = name.charCodeAt(i);
  b[12] = p.ch1.on | (p.ch2.on << 1) | (p.ch3.on << 2) | (p.ch4.on << 3) | (p.arp.on << 4) | (p.velSens << 5) | (p.legato << 6);
  b[13] = (p.category << 4) | p.release;
  const c1 = p.ch1, c2 = p.ch2, c3 = p.ch3, c4 = p.ch4;
  b[14] = (c1.sweepPeriod << 4) | (c1.sweepNeg << 3) | c1.sweepShift;
  b[15] = (c1.vol << 4) | (c1.envUp << 3) | c1.envPeriod;
  b[16] = (c1.duty << 4) | c1.pan;
  b[17] = c1.length; b[18] = s8(c1.coarse); b[19] = s8(c1.fine); b[20] = c1.delay; b[21] = c1.fixed;
  b[22] = (c2.vol << 4) | (c2.envUp << 3) | c2.envPeriod;
  b[23] = (c2.duty << 4) | c2.pan;
  b[24] = c2.length; b[25] = s8(c2.coarse); b[26] = s8(c2.fine); b[27] = c2.delay; b[28] = c2.fixed;
  b[29] = (c3.level << 4) | c3.pan;
  b[30] = c3.length; b[31] = s8(c3.coarse); b[32] = s8(c3.fine); b[33] = c3.delay; b[34] = c3.fixed;
  for (let i = 0; i < 16; i++) b[35 + i] = (c3.wave[i * 2] << 4) | c3.wave[i * 2 + 1];
  b[51] = (c4.vol << 4) | (c4.envUp << 3) | c4.envPeriod;
  b[52] = (c4.shift << 4) | (c4.width7 << 3) | c4.divisor;
  b[53] = (c4.keyTrack << 4) | c4.pan;
  b[54] = c4.length; b[55] = c4.delay;
  b[56] = (p.vib.depth << 4) | p.vib.rate;
  b[57] = p.vib.delay; b[58] = p.porta;
  b[59] = (p.arp.notes.length << 4) | p.arp.speed;
  for (let i = 0; i < 4; i++) b[60 + i] = s8(p.arp.notes[i] || 0);
  return b;
}

/** 64 bytes -> patch object. */
export function unpackPatch(b) {
  const tone = (o) => ({ length: b[o], coarse: u8s(b[o + 1]), fine: u8s(b[o + 2]), delay: b[o + 3], fixed: b[o + 4] });
  const nArp = Math.max(1, b[59] >> 4);
  return normalizePatch({
    name: String.fromCharCode(...b.slice(0, 12)).trimEnd(),
    category: b[13] >> 4, release: b[13] & 7,
    ch1: {
      on: b[12] & 1, sweepPeriod: (b[14] >> 4) & 7, sweepNeg: (b[14] >> 3) & 1, sweepShift: b[14] & 7,
      vol: b[15] >> 4, envUp: (b[15] >> 3) & 1, envPeriod: b[15] & 7, duty: b[16] >> 4, pan: b[16] & 3, ...tone(17),
    },
    ch2: { on: (b[12] >> 1) & 1, vol: b[22] >> 4, envUp: (b[22] >> 3) & 1, envPeriod: b[22] & 7, duty: b[23] >> 4, pan: b[23] & 3, ...tone(24) },
    ch3: {
      on: (b[12] >> 2) & 1, level: b[29] >> 4, pan: b[29] & 3, ...tone(30),
      wave: Array.from({ length: 32 }, (_, i) => (i & 1 ? b[35 + (i >> 1)] & 15 : b[35 + (i >> 1)] >> 4)),
    },
    ch4: {
      on: (b[12] >> 3) & 1, vol: b[51] >> 4, envUp: (b[51] >> 3) & 1, envPeriod: b[51] & 7,
      shift: b[52] >> 4, width7: (b[52] >> 3) & 1, divisor: b[52] & 7, keyTrack: (b[53] >> 4) & 1, pan: b[53] & 3,
      length: b[54], delay: b[55],
    },
    vib: { depth: b[56] >> 4, rate: b[56] & 15, delay: b[57] },
    porta: b[58],
    arp: { on: (b[12] >> 4) & 1, speed: b[59] & 15, notes: Array.from(b.slice(60, 60 + nArp), u8s) },
    velSens: (b[12] >> 5) & 1, legato: (b[12] >> 6) & 1,
  });
}

// Noise key tracking: every reachable LFSR clock rate, for nearest-match lookup.
const NOISE_RATES = [];
for (let s = 0; s < 14; s++) for (let d = 0; d < 8; d++) NOISE_RATES.push({ s, d, lg: Math.log2(MASTER_CLOCK / (NOISE_DIVISORS[d] << s)) });
function noiseForNote(note) {
  // LFSR clock = 64x the note frequency.
  const target = Math.log2(440 * Math.pow(2, (note - 69) / 12) * 64);
  let best = NOISE_RATES[0], bd = 1e9;
  for (const r of NOISE_RATES) { const e = Math.abs(r.lg - target); if (e < bd) { bd = e; best = r; } }
  return best;
}

const CH_KEYS = ['ch1', 'ch2', 'ch3', 'ch4'];
const ENV_REG = [REG.NR12, REG.NR22, 0, REG.NR42];
const HI_REG = [REG.NR14, REG.NR24, REG.NR34, REG.NR44];

// ------------------------------------------------------------------ voice
/** One voice = one APU running one patch's channel stack. */
class Voice {
  constructor(synth) {
    this.s = synth;
    const a = (this.apu = new APU(synth.sampleRate));
    a.grit = synth.grit;
    a.write(REG.NR52, 0x80);
    a.write(REG.NR50, (synth.master << 4) | synth.master);
    a.write(REG.NR51, 0xff);
    // DACs on, volume 0: a GB driver keeps DACs enabled between notes to avoid pops.
    a.write(REG.NR12, 0x08); a.write(REG.NR22, 0x08); a.write(REG.NR42, 0x08);
    a.write(REG.NR30, 0x80); a.write(REG.NR32, 0x00);
    a.settle(); // output capacitor already charged
    this.note = -1; this.gate = false; this.idle = true;
    this.offTick = -1e9; this.startOrder = 0;
    this.queue = []; // delayed channel events {at, ch, kind, note, vel}
    this.cs = [0, 1, 2, 3].map(() => ({ note: 60, target: 60, glide: 0, sounding: false, onTick: 0, vibPhase: 0, waveLvl: 0, waveRelCount: 0, lastP: -1, lastNoise: -1 }));
    this.loadedWave = null;
    this.pp = null;  // the patch a STEP lane gives it (POLY), else the synth's
    this.lane = 0;   // POLY: 1..4 while a STEP lane plays it
  }

  get patch() { return this.pp || this.s.patch; }

  // the patch sounds channel i, or (AUTHENTIC, voice 0) a STEP lane drives it
  chLive(p, i) { return !!p[CH_KEYS[i]].on || (this.s.seqAuth && this.s.mode === 'authentic' && this === this.s.voices[0]); }

  applyPatchStatic() {
    const p = this.patch, a = this.apu;
    let nr51 = 0;
    CH_KEYS.forEach((k, i) => {
      if (!this.chLive(p, i)) return;
      if (p[k].pan & 2) nr51 |= 0x10 << i;
      if (p[k].pan & 1) nr51 |= 0x01 << i;
    });
    a.write(REG.NR51, nr51);
    if (this.loadedWave !== p.ch3.wave) {
      // A real driver turns the wave DAC off to write wave RAM; we write directly to avoid the DC pop.
      a.loadWave(p.ch3.wave);
      this.loadedWave = p.ch3.wave;
    }
  }

  dispatch(ev) {
    const cp = this.patch[CH_KEYS[ev.ch]];
    if (cp.delay === 0) this.channelEvent(ev);
    else { ev.at = this.s.tick + cp.delay; this.queue.push(ev); }
  }

  start(note, vel, legato, prev = this.s.lastNote) {
    const p = this.patch, wasIdle = this.idle;
    if (!legato) { this.applyPatchStatic(); this.startOrder = ++this.s.order; }
    // Asleep, a real DMG's capacitor would have settled to the new NR51 long ago: no thump on the first note
    // after a patch change. Same as the firmware's voice_start (CTL_SETTLE).
    if (wasIdle) this.apu.settle();
    this.idle = false; this.gate = true;
    this.note = note;
    for (let i = 0; i < 4; i++) if (p[CH_KEYS[i]].on) this.dispatch({ ch: i, kind: legato ? 'legato' : 'on', note, vel, prev });
  }

  release() {
    this.gate = false; this.offTick = this.s.tick;
    for (let i = 0; i < 4; i++) if (this.patch[CH_KEYS[i]].on) this.dispatch({ ch: i, kind: 'off' });
  }

  kill() {
    const a = this.apu;
    this.queue.length = 0;
    for (const i of [0, 1, 3]) { a.write(ENV_REG[i], 0x08); a.write(HI_REG[i], 0x80); }
    a.write(REG.NR32, 0x00);
    for (const c of this.cs) { c.sounding = false; c.waveLvl = 0; }
    this.gate = false; this.offTick = this.s.tick;
  }

  glideFrom(c, from, to) {
    const p = this.patch;
    c.target = to;
    if (p.porta > 0 && from >= 0) { c.note = from; c.glide = Math.abs(to - from) / p.porta; }
    else { c.note = to; c.glide = 0; }
  }

  channelEvent(ev) {
    const p = this.patch, a = this.apu, i = ev.ch, c = this.cs[i], cp = p[CH_KEYS[i]];
    if (ev.kind === 'off') {
      c.sounding = false;
      if (i === 2) {
        if (p.release > 0) c.waveRelCount = p.release * 2;
        else { c.waveLvl = 0; a.write(REG.NR32, 0); }
        return;
      }
      const ch = a.chans[i];
      // Release: retrigger decaying from the current volume, or mute (DAC on, volume 0).
      a.write(ENV_REG[i], p.release > 0 && ch.enabled && ch.vol > 0 ? (ch.vol << 4) | p.release : 0x08);
      if (i === 0) a.write(REG.NR10, 0);
      a.write(HI_REG[i], 0x80 | (i < 2 ? (ch.freq >> 8) & 7 : 0));
      return;
    }
    if (ev.kind === 'legato') {
      this.glideFrom(c, c.note, ev.note);
      this.updatePitch(i, true);
      return;
    }
    // note on
    c.onTick = this.s.tick; c.sounding = true; c.vibPhase = 0;
    this.glideFrom(c, ev.prev, ev.note);
    const velScale = p.velSens ? ev.vel / 127 : 1;
    if (i !== 2) {
      let vol = cp.vol;
      if (vol > 0) vol = Math.max(1, Math.round(vol * velScale));
      const env = (vol << 4) | (cp.envUp << 3) | cp.envPeriod;
      a.write(ENV_REG[i], env & 0xf8 ? env : 0x08); // never let the DAC switch off
      const len = cp.length ? 64 - cp.length : 0;
      if (i === 0) a.write(REG.NR10, (cp.sweepPeriod << 4) | (cp.sweepNeg << 3) | cp.sweepShift);
      if (i < 2) {
        a.write(i === 0 ? REG.NR11 : REG.NR21, (cp.duty << 6) | (len & 63));
        const x = (c.lastP = this.periodFor(i));
        a.write(i === 0 ? REG.NR13 : REG.NR23, x & 0xff);
        a.write(HI_REG[i], 0x80 | (cp.length ? 0x40 : 0) | ((x >> 8) & 7));
      } else {
        a.write(REG.NR41, len & 63);
        this.writeNoise(true);
        a.write(REG.NR44, 0x80 | (cp.length ? 0x40 : 0));
      }
    } else {
      // Wave has no envelope: velocity picks 100/50/25% for soft notes.
      let lvl = cp.level;
      if (lvl > 0 && p.velSens) { if (ev.vel < 40) lvl = Math.min(3, lvl + 2); else if (ev.vel < 80) lvl = Math.min(3, lvl + 1); }
      c.waveLvl = lvl; c.waveRelCount = 0;
      a.write(REG.NR30, 0x80);
      a.write(REG.NR32, lvl << 5);
      a.write(REG.NR31, cp.length ? 256 - cp.length : 0);
      const x = (c.lastP = this.periodFor(2));
      a.write(REG.NR33, x & 0xff);
      a.write(REG.NR34, 0x80 | (cp.length ? 0x40 : 0) | ((x >> 8) & 7));
    }
  }

  /** Pitch (fractional MIDI note) for channel i right now, with all modulation. */
  pitchFor(i) {
    const p = this.patch, s = this.s, c = this.cs[i], cp = p[CH_KEYS[i]];
    if (cp.fixed > 0) return cp.fixed;
    let n = c.note + (cp.coarse || 0) + (cp.fine || 0) / 100 + s.bend * s.bendRange;
    if (p.arp.on) n += p.arp.notes[Math.floor((s.tick - c.onTick) / p.arp.speed) % p.arp.notes.length];
    const depth = p.vib.depth + Math.round(s.mod * 8); // 1/8 semitone units; mod wheel adds up to 1 semitone
    if (depth > 0) {
      // Triangle LFO, phase 0..127, advanced p.vib.rate per frame after the delay (rate r = r/2 Hz).
      const ph = c.vibPhase & 127;
      const tri = ph < 32 ? ph : ph < 96 ? 64 - ph : ph - 128; // -32..32
      n += (tri / 32) * (depth / 8);
    }
    return n;
  }

  periodFor(i) { return periodForNote(this.pitchFor(i), i === 2); }

  writeNoise(force) {
    const cp = this.patch.ch4, c = this.cs[3];
    let s = cp.shift, d = cp.divisor;
    if (cp.keyTrack) { const r = noiseForNote(this.pitchFor(3)); s = r.s; d = r.d; }
    const v = (s << 4) | (cp.width7 << 3) | d;
    if (force || v !== c.lastNoise) { this.apu.write(REG.NR43, v); c.lastNoise = v; }
  }

  updatePitch(i, force) {
    const p = this.patch, c = this.cs[i];
    if (i === 3) { if (p.ch4.keyTrack) this.writeNoise(force); return; }
    if (i === 0 && p.ch1.sweepShift && p.ch1.sweepPeriod) return; // the sweep unit owns CH1's period
    const x = this.periodFor(i);
    if (force || x !== c.lastP) { this.apu.setPeriod(i, x); c.lastP = x; }
  }

  tick() {
    const s = this.s, p = this.patch, a = this.apu;
    if (this.queue.length) {
      const due = this.queue.filter((e) => e.at <= s.tick);
      if (due.length) { this.queue = this.queue.filter((e) => e.at > s.tick); due.forEach((e) => this.channelEvent(e)); }
    }
    const modOn = s.mod > 0;
    for (let i = 0; i < 4; i++) {
      if (!this.chLive(p, i)) continue;
      const c = this.cs[i];
      if (c.glide > 0) {
        if (Math.abs(c.target - c.note) <= c.glide) { c.note = c.target; c.glide = 0; }
        else c.note += c.target > c.note ? c.glide : -c.glide;
      }
      if (modOn || s.tick - c.onTick >= p.vib.delay) c.vibPhase = (c.vibPhase + p.vib.rate) & 127;
      this.updatePitch(i, false);
      if (i === 2 && !c.sounding && c.waveLvl > 0 && c.waveRelCount > 0) {
        // Software release for the wave channel: 100 -> 50 -> 25 -> off.
        if (--c.waveRelCount === 0) {
          c.waveLvl = c.waveLvl === 1 ? 2 : c.waveLvl === 2 ? 3 : 0;
          a.write(REG.NR32, c.waveLvl << 5);
          if (c.waveLvl) c.waveRelCount = p.release * 2;
        }
      }
    }
    if (!this.gate && !this.queue.length && s.tick - this.offTick > 32 && a.isQuiet()) this.idle = true;
  }
}

// ------------------------------------------------------------------ synth
export class GBSynth {
  /**
   * @param {number} sampleRate
   * @param {{mode?: 'authentic'|'poly', voices?: number, grit?: boolean}} opts
   */
  constructor(sampleRate = 48000, opts = {}) {
    this.sampleRate = sampleRate;
    this.patch = defaultPatch();
    this.master = 7;
    this.grit = opts.grit !== undefined ? !!opts.grit : true;
    this.bend = 0; this.bendRange = 2; this.mod = 0;
    this.tick = 0; this.order = 0; this.lastNote = -1;
    this.samplesPerTick = sampleRate / TICK_HZ;
    this.toNextTick = this.samplesPerTick;
    this.held = [];
    this.sustain = false; this.sustained = new Set();
    // STEP mode (js/sequencer.js): the pattern's lanes, timed to the sample
    this.seq = new Sequencer(sampleRate);
    this.clock = 0;               // samples rendered
    this.seqAuth = false;         // a pattern plays: in AUTHENTIC its lanes own voice 0's four channels
    this.lanePatches = [null, null, null];   // POLY lanes 1..3 (null: the patch playing)
    this.drums = [null, null, null, null];   // POLY lane 4: KICK SNARE NOISE HAT TOM
    this.laneVoice = [-1, -1, -1, -1];
    this.onStep = null;           // (step) => void, as each step plays
    // a chain's patterns (js/chain.js ChainPlayer is the page's half): played here, so each boundary is exact
    this.cc = null;               // the ChainCursor while a chain's pattern plays
    this.chainRes = null;         // its steps resolved: {kind: 'pat', bytes, lanes, patch} | {kind: 'take'} | {kind: 'empty'}
    this.chainPatch = null;       // the demo patch a step set (set again only when it changes)
    this.onChain = null;          // (msg) => void: {type: 'report'|'chirp'|'pos'|'take'|'end'|'patch', ...}
    // the confirmation chirps (js/chirps.js): an APU of their own, CH1 only, at half the voices' level
    this.chirpOn = true; this.chirpApu = null; this.chirpQ = []; this.chirpLeft = 0; this.chirpIdle = 0;
    this.setMode(opts.mode || 'authentic', opts.voices || 6);
  }

  setMode(mode, voices = 6) {
    this.mode = mode === 'poly' ? 'poly' : 'authentic';
    const n = this.mode === 'poly' ? clamp(voices | 0, 1, 16) : 1;
    this.voices = Array.from({ length: n }, () => new Voice(this));
    this.held = []; this.sustained.clear();
    this.laneVoice = [-1, -1, -1, -1];
  }

  setPatch(p) {
    this.patch = normalizePatch(p);
    for (const v of this.voices) { v.loadedWave = null; if (!v.gate) v.applyPatchStatic(); }
  }

  setGrit(on) { this.grit = !!on; for (const v of this.voices) v.apu.grit = this.grit; }

  setMaster(v) {
    this.master = clamp(v | 0, 0, 7);
    for (const vo of this.voices) vo.apu.write(REG.NR50, (this.master << 4) | this.master);
  }

  setBend(v) { this.bend = clamp(v, -1, 1); }
  setMod(v) { this.mod = clamp(v, 0, 1); }
  setBendRange(st) { this.bendRange = clamp(st | 0, 0, 24); }

  noteOn(note, vel = 100) {
    if (vel <= 0) return this.noteOff(note);
    this.sustained.delete(note);
    if (this.mode === 'authentic') {
      const v = this.voices[0];
      this.held = this.held.filter((n) => n !== note);
      this.held.push(note);
      v.start(note, vel, !!(v.gate && this.patch.legato));
    } else {
      let v = this.voices.find((x) => x.gate && x.note === note && !x.lane);   // (a STEP lane's voice is not the key's)
      if (!v) v = this.pickVoice();
      v.pp = null; v.lane = 0;
      v.start(note, vel, false);
    }
    this.lastNote = note;
  }

  noteOff(note) {
    if (this.sustain) { this.sustained.add(note); return; }
    if (this.mode === 'authentic') {
      const v = this.voices[0];
      const wasTop = this.held[this.held.length - 1] === note;
      this.held = this.held.filter((n) => n !== note);
      if (!wasTop) return;
      if (this.held.length) v.start(this.held[this.held.length - 1], 100, !!this.patch.legato);
      else if (v.gate) v.release();
    } else {
      for (const v of this.voices) if (v.gate && v.note === note && !v.lane) v.release();
    }
  }

  pickVoice() {
    return this.voices.filter((x) => !x.gate).sort((a, b) => a.offTick - b.offTick)[0]   // released longest ago
      || this.voices.slice().sort((a, b) => a.startOrder - b.startOrder)[0];              // else steal the oldest
  }

  /** Play a chirp by name (CHIRPS); a new one cuts the one sounding. Returns false when off or unknown. */
  chirp(name) {
    if (!this.chirpOn || !CHIRPS[name]) return false;
    if (!this.chirpApu) {
      const a = (this.chirpApu = new APU(this.sampleRate));
      a.write(REG.NR52, 0x80); a.write(REG.NR50, 0x77); a.write(REG.NR51, 0x11); a.write(REG.NR12, 0x08);
      a.settle();
    }
    this.chirpApu.grit = this.grit;
    this.chirpQ = CHIRPS[name].slice();
    this.chirpLeft = 0;
    this.chirpIdle = this.sampleRate;           // (rendered until 1 s after it ends)
    return true;
  }

  _chirpNote() {                                // the next note of the chirp, or silence
    const a = this.chirpApu, n = this.chirpQ.shift();
    if (!n) { a.write(REG.NR12, 0x08); a.write(REG.NR14, 0x80); this.chirpLeft = Infinity; return; }
    if (n[0]) {
      const x = periodForNote(n[0], false);
      a.write(REG.NR10, n[3]); a.write(REG.NR11, n[2] << 6); a.write(REG.NR12, 0xc0);
      a.write(REG.NR13, x & 0xff); a.write(REG.NR14, 0x80 | ((x >> 8) & 7));
    } else { a.write(REG.NR12, 0x08); a.write(REG.NR14, 0x80); }
    this.chirpLeft = Math.max(1, Math.round((n[1] * this.sampleRate) / 1000));
  }

  _renderChirp(L, R, n) {
    if (!this.chirpApu || this.chirpIdle <= 0) return;
    let i = 0;
    while (i < n) {
      if (this.chirpLeft <= 0) this._chirpNote();
      const k = Math.min(n - i, this.chirpLeft);
      this.chirpApu.render(L, R, i, k, 0.5);
      this.chirpLeft -= k; i += k;
    }
    this.chirpIdle -= n;
  }

  // ---------------------------------------------------------------- STEP mode (README "STEP mode")
  setPattern(bytes) { this.seq.setPattern(bytes); }
  setLanePatches(lanes, drums) {
    if (lanes) this.lanePatches = [0, 1, 2].map((l) => (lanes[l] ? normalizePatch(lanes[l]) : null));
    if (drums) this.drums = [0, 1, 2, 3].map((k) => (drums[k] ? normalizePatch(drums[k]) : null));
  }
  lanePatch(l, note) { return l === 3 ? this.drums[DRUM_OF[note % 12]] || this.patch : this.lanePatches[l] || this.patch; }
  seqStart() {
    if (this.seq.playing) return;
    this.seq.start(this.clock);
    this.seqAuth = true;
    this.laneVoice = [-1, -1, -1, -1];
    const v0 = this.voices[0];
    if (this.mode === 'authentic' && !v0.gate) v0.applyPatchStatic();
  }
  seqStop() {
    if (!this.seq.playing) return;
    for (const a of this.seq.stop()) this.laneAction(a);
    this.seqAuth = false;
    for (const v of this.voices) if (!v.gate) v.applyPatchStatic();
  }
  /** One lane action from the sequencer, on the voices (AUTHENTIC: voice 0's channel; POLY: a voice of its own). */
  laneAction(a) {
    const l = a.lane;
    if (this.mode === 'authentic') {
      const v = this.voices[0];
      if (a.kind !== 'off' && v.idle) { v.idle = false; v.applyPatchStatic(); v.apu.settle(); }
      if (a.kind === 'off') { if (!v.idle) v.dispatch({ ch: l, kind: 'off' }); }
      else v.dispatch({ ch: l, kind: a.kind, note: a.note, vel: a.vel, prev: a.prev });
      v.offTick = this.tick;
      return;
    }
    const own = this.voices[this.laneVoice[l]];
    const owned = own && own.lane === l + 1 && own.gate;
    if (a.kind === 'off') { if (owned) own.release(); return; }
    const p = this.lanePatch(l, a.note);
    if (a.kind === 'legato' && owned && own.pp === p) { own.start(a.note, a.vel, true, a.prev); return; }
    if (owned) own.release();
    const v = this.pickVoice();
    v.pp = p; v.lane = l + 1;
    v.start(a.note, a.vel, false, a.prev);
    this.laneVoice[l] = this.voices.indexOf(v);
  }
  _seqFire() {
    const r = this.seq.fire();
    for (const a of r.actions) this.laneAction(a);
    if (r.step < 0) { this._seqIdle(); return; }   // (a chain's patterns stopped at this pass's end)
    if (this.onStep) this.onStep(r.step, r.at);
  }
  _seqIdle() { this.seqAuth = false; for (const v of this.voices) if (!v.gate) v.applyPatchStatic(); }

  // ---------------------------------------------------------------- a chain's patterns (README "CHAIN mode")
  _chainOut(m) { if (this.onChain) this.onChain(m); }
  _chainLoad(i) {                               // step i's pattern into the sequencer (at a pass's end: seamless)
    const r = this.chainRes[i];
    this.seq.setPattern(r.bytes);
    this.lanePatches = [0, 1, 2].map((l) => (r.lanes && r.lanes[l] ? normalizePatch(r.lanes[l]) : null));
    const key = r.patch ? JSON.stringify(r.patch) : null;   // (by content: the steps' copies come from the page)
    if (key && key !== this.chainPatch) { this.setPatch(r.patch); this._chainOut({ type: 'patch', patch: r.patch }); }
    this.chainPatch = key;
  }
  _chainDone() { this.seq.onPass = null; this.cc = null; this.chainPatch = null; }
  /** Play a chain from its step cfg.cur, a pattern, now: cfg = {chain, res, cur, next} (js/chain.js resolve()). */
  chainPlay(cfg) {
    if (this.seq.playing) { for (const a of this.seq.stop()) this.laneAction(a); }
    const res = cfg.res;
    this.cc = new ChainCursor(cfg.chain, (i) => !!res[i] && res[i].kind !== 'empty', {
      report: (code, v) => this._chainOut({ type: 'report', code, v }),
      chirp: (name) => this._chainOut({ type: 'chirp', name }),
    });
    this.cc.cur = cfg.cur; this.cc.pass = 0; this.cc.next = cfg.next >= 0 ? cfg.next : -1;
    this.chainRes = res; this.chainPatch = null;
    this._chainLoad(cfg.cur);
    this.seq.onPass = (at) => this._chainPass(at);
    this.seqStart();
  }
  _chainPass() {                                // the sequencer, at a pass's end: true = it plays on (maybe a new pattern)
    const cc = this.cc, k = cc.passEnd();
    this._chainOut({ type: 'pos', cur: cc.cur, pass: cc.pass, next: cc.next });
    if (!k) { this._chainDone(); this._chainOut({ type: 'end' }); return false; }
    if (k === 1) return true;
    if (this.chainRes[cc.cur].kind === 'pat') { this._chainLoad(cc.cur); return true; }
    const i = cc.cur;
    this._chainDone();
    this._chainOut({ type: 'take', i });
    return false;
  }
  chainQueue(next) { if (this.cc) this.cc.next = next; }
  /** The queued step (else the next) now: the hanging notes end first. */
  chainJump() {
    const cc = this.cc;
    if (!cc) return;
    const i = cc.next >= 0 ? cc.next : cc.natural();
    cc.next = -1;
    for (const a of this.seq.stop()) this.laneAction(a);
    if (!cc.enter(i)) { this._chainDone(); this._seqIdle(); this._chainOut({ type: 'end' }); return; }
    this._chainOut({ type: 'report', code: RP.CHAIN_JUMP, v: cc.cur + 1 });
    if (this.chainRes[cc.cur].kind === 'pat') { this._chainLoad(cc.cur); this.seqAuth = false; this.seqStart(); return; }
    const t = cc.cur;
    this._chainDone(); this._seqIdle();
    this._chainOut({ type: 'take', i: t });
  }
  chainHalt() { if (!this.cc) return; this._chainDone(); this.seqStop(); }
  chainPlaying() { return !!this.cc; }

  setSustain(on) {
    this.sustain = !!on;
    if (!on) { const s = [...this.sustained]; this.sustained.clear(); s.forEach((n) => this.noteOff(n)); }
  }

  allOff() { this.held = []; this.sustained.clear(); this.sustain = false; for (const v of this.voices) v.kill(); }

  /** Per-channel peak 0..1 since the last call (for meters). */
  takeMeters() {
    const m = [0, 0, 0, 0];
    for (const v of this.voices) for (let k = 0; k < 4; k++) { m[k] = Math.max(m[k], v.apu.meter[k] / 15); v.apu.meter[k] = 0; }
    return m;
  }

  activeVoices() { return this.voices.filter((v) => !v.idle).length; }

  /** Render n frames into L/R (overwrites). */
  render(L, R, n) {
    L.fill(0, 0, n); R.fill(0, 0, n);
    const gain = this.mode === 'poly' ? 1.6 / Math.sqrt(this.voices.length) : 1.2;
    let i = 0;
    while (i < n) {
      if (this.toNextTick <= 0) {
        this.tick++;
        for (const v of this.voices) if (!v.idle) v.tick();
        this.toNextTick += this.samplesPerTick;
      }
      let k = Math.min(n - i, Math.ceil(this.toNextTick));
      if (this.seq.playing) {                   // a step due inside: up to it, then the step, to the sample
        const due = this.seq.nextAt() - this.clock;
        if (due <= 0) { this._seqFire(); continue; }
        if (due < k) k = due;
      }
      for (const v of this.voices) if (!v.idle) v.apu.render(L, R, i, k, gain);
      this.toNextTick -= k;
      this.clock += k;
      i += k;
    }
    this._renderChirp(L, R, n);
    // Soft knee so stacked poly voices never hard-clip.
    for (let j = 0; j < n; j++) {
      const l = L[j], r = R[j];
      if (l > 0.8 || l < -0.8) L[j] = Math.sign(l) * (0.8 + 0.2 * Math.tanh((Math.abs(l) - 0.8) / 0.2));
      if (r > 0.8 || r < -0.8) R[j] = Math.sign(r) * (0.8 + 0.2 * Math.tanh((Math.abs(r) - 0.8) / 0.2));
    }
  }
}
