// GB-1 factory bank. Generic names only. Every value is an integer that maps
// 1:1 to the 64-byte patch frame (see engine.js packPatch and README.md).
// Units: delay/porta/vib.delay/arp.speed in 64 Hz frames, fine in cents,
// vib.depth in 1/8 semitone, vib.rate r = r/2 Hz, envPeriod n = n/64 s per step.

import { normalizePatch, WAVE_PRESETS, CATEGORIES } from './engine.js';

const W = {
  ...WAVE_PRESETS,
  bass: [8, 12, 14, 15, 15, 14, 12, 10, 9, 8, 8, 9, 10, 12, 13, 13, 12, 10, 7, 4, 2, 1, 1, 2, 4, 6, 7, 7, 6, 4, 3, 4],
  flute: [8, 10, 12, 14, 15, 15, 14, 13, 12, 11, 10, 10, 9, 9, 8, 8, 8, 7, 7, 6, 6, 5, 5, 4, 3, 2, 1, 0, 0, 1, 3, 5],
  organ: [15, 15, 13, 9, 7, 9, 13, 15, 15, 12, 6, 2, 2, 6, 12, 15, 0, 3, 9, 13, 13, 9, 3, 0, 0, 2, 6, 8, 6, 2, 0, 0],
  hollow: [0, 2, 5, 9, 12, 14, 15, 15, 14, 12, 9, 5, 2, 0, 0, 0, 15, 13, 10, 6, 3, 1, 0, 0, 1, 3, 6, 10, 13, 15, 15, 15],
};

const cat = (name) => CATEGORIES.indexOf(name);

function P(name, category, o) {
  return normalizePatch({
    name, category: cat(category),
    ch1: { on: 0, ...(o.ch1 || {}) },
    ch2: { on: 0, ...(o.ch2 || {}) },
    ch3: { on: 0, ...(o.ch3 || {}) },
    ch4: { on: 0, ...(o.ch4 || {}) },
    vib: o.vib || { depth: 0, rate: 11, delay: 13 },
    porta: o.porta || 0,
    arp: o.arp || { on: 0, speed: 1, notes: [0, 4, 7] },
    release: o.release || 0,
    velSens: o.velSens === undefined ? 1 : o.velSens,
    legato: o.legato === undefined ? 1 : o.legato,
  });
}

export const FACTORY = [
  P('THIN LEAD', 'lead', { ch1: { on: 1, duty: 0, vol: 13 }, vib: { depth: 2, rate: 11, delay: 16 }, release: 2 }),
  P('QUARTER LEAD', 'lead', { ch1: { on: 1, duty: 1, vol: 14 }, vib: { depth: 2, rate: 11, delay: 13 }, release: 3 }),
  P('BRICK LEAD', 'lead', { ch1: { on: 1, duty: 1, vol: 13, envPeriod: 6 }, ch2: { on: 1, duty: 2, vol: 5, envPeriod: 7, fine: 5 }, vib: { depth: 1, rate: 10, delay: 20 }, release: 2 }),
  P('ECHO LEAD', 'lead', { ch1: { on: 1, duty: 2, vol: 13, pan: 3 }, ch2: { on: 1, duty: 2, vol: 6, delay: 8, fine: 6, pan: 1 }, vib: { depth: 2, rate: 11, delay: 20 }, release: 2 }),
  P('OCTAVE LEAD', 'lead', { ch1: { on: 1, duty: 2, vol: 13 }, ch2: { on: 1, duty: 1, vol: 7, coarse: 12 }, vib: { depth: 1, rate: 11, delay: 16 }, release: 2 }),
  P('SAW LEAD', 'lead', { ch3: { on: 1, level: 1, wave: W.saw }, porta: 6, vib: { depth: 2, rate: 11, delay: 16 }, release: 3 }),
  P('BUZZ LEAD', 'lead', { ch4: { on: 1, vol: 12, width7: 1, keyTrack: 1 }, vib: { depth: 1, rate: 11, delay: 16 }, release: 1 }),

  P('SQUARE BASS', 'bass', { ch1: { on: 1, duty: 2, vol: 15, envPeriod: 7, coarse: -12 }, release: 1 }),
  P('WAVE BASS', 'bass', { ch3: { on: 1, level: 1, wave: W.bass, coarse: -12 }, release: 1 }),
  P('BOUNCY BASS', 'bass', { ch2: { on: 1, duty: 3, vol: 15, envPeriod: 3, coarse: -12 }, arp: { on: 1, speed: 4, notes: [0, 12] }, release: 1 }),
  P('PLUCK BASS', 'bass', { ch1: { on: 1, duty: 1, vol: 15, envPeriod: 2, coarse: -12 }, ch3: { on: 1, level: 2, wave: W.triangle, coarse: -12 }, release: 1 }),

  P('WAVE PAD', 'pad', { ch3: { on: 1, level: 1, wave: W.triangle }, vib: { depth: 1, rate: 9, delay: 24 }, release: 6 }),
  P('SWELL PAD', 'pad', { ch1: { on: 1, duty: 2, vol: 0, envUp: 1, envPeriod: 5 }, ch2: { on: 1, duty: 1, vol: 0, envUp: 1, envPeriod: 6, fine: -8 }, vib: { depth: 1, rate: 8, delay: 32 }, release: 5, velSens: 0 }),
  P('FLUTE', 'pad', { ch3: { on: 1, level: 1, wave: W.flute }, vib: { depth: 2, rate: 10, delay: 20 }, porta: 4, release: 3 }),
  P('CHIP ORGAN', 'keys', { ch3: { on: 1, level: 1, wave: W.organ }, ch1: { on: 1, duty: 0, vol: 5, coarse: 12 }, release: 1 }),

  P('PLUCK KEYS', 'pluck', { ch1: { on: 1, duty: 2, vol: 15, envPeriod: 2 }, ch2: { on: 1, duty: 1, vol: 8, envPeriod: 3, fine: 8 }, release: 2, legato: 0 }),
  P('HOLLOW BELL', 'pluck', { ch3: { on: 1, level: 1, wave: W.hollow, coarse: 12 }, ch1: { on: 1, duty: 0, vol: 10, envPeriod: 3, coarse: 19 }, release: 4, legato: 0 }),

  P('MAJOR ARP', 'chord', { ch1: { on: 1, duty: 1, vol: 12 }, arp: { on: 1, speed: 1, notes: [0, 4, 7] }, release: 2 }),
  P('MINOR ARP', 'chord', { ch1: { on: 1, duty: 1, vol: 12 }, arp: { on: 1, speed: 1, notes: [0, 3, 7] }, release: 2 }),
  P('ARP STAB', 'chord', { ch1: { on: 1, duty: 2, vol: 15, envPeriod: 2 }, arp: { on: 1, speed: 2, notes: [0, 4, 7, 12] }, legato: 0 }),

  P('JUMP', 'fx', { ch1: { on: 1, duty: 2, vol: 13, envPeriod: 3, sweepPeriod: 1, sweepShift: 3 }, legato: 0 }),
  P('LASER', 'fx', { ch1: { on: 1, duty: 1, vol: 15, envPeriod: 2, sweepPeriod: 1, sweepNeg: 1, sweepShift: 2 }, legato: 0 }),
  P('POWER UP', 'fx', { ch1: { on: 1, duty: 2, vol: 13, envPeriod: 7, sweepPeriod: 7, sweepShift: 6 }, ch2: { on: 1, duty: 1, vol: 6, envPeriod: 6, coarse: 12 }, arp: { on: 1, speed: 2, notes: [0, 4, 7] }, legato: 0 }),
  P('COIN', 'fx', { ch1: { on: 1, duty: 1, vol: 13, envPeriod: 3 }, arp: { on: 1, speed: 5, notes: [0, 5] }, legato: 0 }),
  P('MENU BLIP', 'fx', { ch1: { on: 1, duty: 2, vol: 12, length: 6 }, legato: 0 }),

  P('NOISE HAT', 'drum', { ch4: { on: 1, vol: 10, envPeriod: 1, shift: 1, divisor: 0 }, legato: 0 }),
  P('SNARE', 'drum', { ch4: { on: 1, vol: 15, envPeriod: 2, shift: 3, divisor: 1 }, ch1: { on: 1, duty: 2, vol: 11, envPeriod: 1, sweepPeriod: 1, sweepNeg: 1, sweepShift: 1, fixed: 55 }, legato: 0 }),
  P('KICK', 'drum', { ch1: { on: 1, duty: 2, vol: 15, envPeriod: 2, sweepPeriod: 1, sweepNeg: 1, sweepShift: 1, fixed: 50 }, ch4: { on: 1, vol: 8, envPeriod: 1, shift: 6, divisor: 2 }, legato: 0 }),
  P('TOM', 'drum', { ch1: { on: 1, duty: 2, vol: 15, envPeriod: 3, sweepPeriod: 2, sweepNeg: 1, sweepShift: 3 }, legato: 0 }),
];

