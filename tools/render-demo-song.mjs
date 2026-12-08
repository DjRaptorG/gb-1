// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// Render GB-1's demo song (the DEMO chain, js/demo.js) to a WAV, offline, from the same core the page plays it with:
// the engine's chain of patterns, in AUTHENTIC (one APU, the demo patch) or POLY.
//   node tools/render-demo-song.mjs out.wav [authentic|poly] [rate]      (default authentic, 22050 Hz, mono)
import { writeFileSync } from 'node:fs';
import { GBSynth } from '../js/engine.js';
import { demoChain, demoPattern, demoPatch, DEMO_PATTERNS } from '../js/demo.js';
import { FACTORY } from '../js/patches.js';
import * as SQ from '../js/sequencer.js';

const out = process.argv[2] || 'gb1-korobeiniki-demo.wav';
const mode = process.argv[3] === 'poly' ? 'poly' : 'authentic';
const SR = +process.argv[4] || 22050;

const s = new GBSynth(SR, { mode, voices: 6 });
s.setLanePatches(null, SQ.DRUM_NAMES.map((n) => FACTORY.find((p) => p.name === n)));
const patch = demoPatch();
const res = DEMO_PATTERNS.map((_, d) => {
  const b = demoPattern(d);
  return { kind: 'pat', bytes: b, patch, lanes: [0, 1, 2].map((l) => (SQ.laneSlot(b, l) === SQ.SLOT_PLAYING ? null : FACTORY[SQ.laneSlot(b, l)] || null)) };
});
let ended = -1;
const steps = [];
s.onChain = (m) => { if (m.type === 'end') ended = s.clock; if (m.type === 'report' && m.code === 0x0d) steps.push([m.v, s.clock]); };
s.chainPlay({ chain: demoChain(), res, cur: 0, next: -1 });
steps.push([1, 0]);

const B = 64, L = new Float32Array(B), R = new Float32Array(B), chunks = [];
let n = 0;
while (ended < 0 || s.clock < ended + 1.5 * SR) {
  s.render(L, R, B);
  const m = new Float32Array(B);
  for (let j = 0; j < B; j++) m[j] = (L[j] + R[j]) / 2;
  chunks.push(m); n += B;
  if (n > 300 * SR) throw new Error('the demo did not end');
}
const data = new Float32Array(n);
chunks.forEach((c, i) => data.set(c, i * B));
let peak = 0; for (const x of data) peak = Math.max(peak, Math.abs(x));
const g = peak > 0.95 ? 0.95 / peak : 1;
const buf = Buffer.alloc(44 + n * 2);
buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, data[i] * g)) * 32767), 44 + i * 2);
writeFileSync(out, buf);
console.log(`${out}: ${(n / SR).toFixed(2)} s (${mode}, ${SR} Hz mono), the song ends at ${(ended / SR).toFixed(2)} s, peak ${peak.toFixed(3)}`);
console.log('steps began at: ' + steps.map(([v, c]) => `D${v} ${(c / SR).toFixed(3)} s`).join(', '));
