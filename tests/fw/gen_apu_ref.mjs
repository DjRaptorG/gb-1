// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
// The JS reference for tests/fw/apu_test.c: js/apu.js renders register scripts at 44.1 kHz in both modes, and
// js/engine.js's note -> period and note -> noise mappings, written as text the C test reads.
//   node tests/fw/gen_apu_ref.mjs OUT.txt
import { writeFileSync } from 'node:fs';
import { APU, MASTER_CLOCK, NOISE_DIVISORS, periodForNote } from '../../js/apu.js';
import { WAVE_PRESETS } from '../../js/engine.js';

const SR = 44100, N = 22050;
const waveWrites = (at, w) => w.length === 32 ? Array.from({ length: 16 }, (_, i) => [at, 0x30 + i, (w[2 * i] << 4) | w[2 * i + 1]]) : [];
const per = (at, lo, hi, x, trig, len = 0) => [[at, lo, x & 255], [at, hi, (trig ? 0x80 : 0) | (len ? 0x40 : 0) | ((x >> 8) & 7)]];
const base = [[0, 0x26, 0x80], [0, 0x24, 0x77], [0, 0x25, 0xff]];

// [name, writes [sample, reg, value]]
const CASES = [
  ['ch2 pulse 50% x=1750', [...base, [0, 0x16, 0x80], [0, 0x17, 0xf0], ...per(0, 0x18, 0x19, 1750, 1)]],
  ['ch1 pulse 12.5% x=1546, envelope down 3', [...base, [0, 0x11, 0x00], [0, 0x12, 0xf3], ...per(0, 0x13, 0x14, 1546, 1)]],
  ['ch1 sweep up, then overflow', [...base, [0, 0x10, 0x11], [0, 0x12, 0xf0], ...per(0, 0x13, 0x14, 1024, 1)]],
  ['ch1 sweep down, retriggered', [...base, [0, 0x10, 0x19], [0, 0x11, 0x40], [0, 0x12, 0xf0], ...per(0, 0x13, 0x14, 1024, 1),
    ...per(9000, 0x13, 0x14, 1300, 1)]],
  ['ch3 triangle x=1750, 100%', [...base, [0, 0x1a, 0x80], ...waveWrites(0, WAVE_PRESETS.triangle), [0, 0x1c, 0x20], ...per(0, 0x1d, 0x1e, 1750, 1)]],
  ['ch3 saw x=1200, 50% then 25%', [...base, [0, 0x1a, 0x80], ...waveWrites(0, WAVE_PRESETS.saw), [0, 0x1c, 0x40], ...per(0, 0x1d, 0x1e, 1200, 1),
    [7000, 0x1c, 0x60]]],
  ['ch4 15-bit noise, divisor 8, shift 0', [...base, [0, 0x21, 0xf1], [0, 0x22, 0x00], [0, 0x23, 0x80]]],
  ['ch4 7-bit noise, shift 3, divisor 2', [...base, [0, 0x21, 0xf0], [0, 0x22, 0x3a], [0, 0x23, 0x80]]],
  ['ch4 stopped (shift 14)', [...base, [0, 0x21, 0xf0], [0, 0x22, 0xe0], [0, 0x23, 0x80]]],
  ['ch2 length 32', [...base, [0, 0x16, 0x80 | 32], [0, 0x17, 0xf0], [0, 0x18, 0], [0, 0x19, 0xc7]]],
  ['all four, panned, NR50 0x53, writes mid-buffer', [...base, [0, 0x24, 0x53], [0, 0x25, 0x5a],
    [0, 0x11, 0x80], [0, 0x12, 0xc5], ...per(0, 0x13, 0x14, 1600, 1),
    [0, 0x16, 0x40], [0, 0x17, 0x0d], ...per(0, 0x18, 0x19, 1700, 1),
    [0, 0x1a, 0x80], ...waveWrites(0, WAVE_PRESETS.sine), [0, 0x1c, 0x20], ...per(0, 0x1d, 0x1e, 1400, 1),
    [0, 0x21, 0xa2], [0, 0x22, 0x21], [0, 0x23, 0x80],
    ...per(1234, 0x13, 0x14, 1650, 0), ...per(2345, 0x18, 0x19, 1720, 1), [3333, 0x25, 0xff], [4444, 0x12, 0x00],
    [5555, 0x1c, 0x60], ...per(6789, 0x1d, 0x1e, 1500, 0), [8000, 0x22, 0x08], [8000, 0x23, 0x80], [12345, 0x24, 0x77]]],
];

let out = '';
for (const grit of [1, 0]) {
  for (const [name, writes] of CASES) {
    const a = new APU(SR);
    a.grit = !!grit;
    const L = new Float32Array(N), R = new Float32Array(N);
    const ws = writes.slice().sort((x, y) => x[0] - y[0]);
    out += `case ${grit} ${N} ${name}\n`;
    for (const [at, r, v] of ws) out += `w ${at} ${r} ${v}\n`;
    let i = 0, k = 0;
    while (i < N) {
      while (k < ws.length && ws[k][0] <= i) { a.write(ws[k][1], ws[k][2]); k++; }
      const next = k < ws.length ? ws[k][0] : N;
      a.render(L, R, i, next - i);
      i = next;
    }
    out += 'L ' + Array.from(L, (x) => Math.round(x * 32768)).join(' ') + '\n';
    out += 'R ' + Array.from(R, (x) => Math.round(x * 32768)).join(' ') + '\n';
  }
}

// note -> period: every note, and fractions of one, in 1/256 semitones
for (let n = 0; n < 128; n++) {
  for (const f of [0, 37, 74, 111, 128, 148, 185, 222]) {
    const q = n * 256 + f;
    out += `p ${q} ${periodForNote(q / 256)} ${periodForNote(q / 256, true)}\n`;
  }
}
// note -> noise clock: js/engine.js noiseForNote (module private there; the same code)
const RATES = [];
for (let s = 0; s < 14; s++) for (let d = 0; d < 8; d++) RATES.push({ s, d, lg: Math.log2(MASTER_CLOCK / (NOISE_DIVISORS[d] << s)) });
for (let n = 0; n < 128; n++) {
  const target = Math.log2(440 * Math.pow(2, (n - 69) / 12) * 64);
  let best = RATES[0], bd = 1e9;
  for (const r of RATES) { const e = Math.abs(r.lg - target); if (e < bd) { bd = e; best = r; } }
  out += `n ${n * 256} ${(best.s << 4) | best.d}\n`;
}
writeFileSync(process.argv[2] || 'apu_ref.txt', out);
console.log(`wrote ${process.argv[2]}: ${CASES.length * 2} renders`);
