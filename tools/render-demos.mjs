// Render short WAV demos offline from the pure core. No browser needed.
// Usage: node tools/render-demos.mjs [outDir]   (default ./demos)
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { GBSynth } from '../js/engine.js';
import { FACTORY } from '../js/patches.js';

const SR = 22050;
const outDir = process.argv[2] || 'demos';
mkdirSync(outDir, { recursive: true });
const patch = (name) => { const p = FACTORY.find((x) => x.name === name); if (!p) throw new Error(name); return p; };

/** parts: [{patch, mode, voices, events: [[timeSec, note, durSec, vel]]}] mixed to mono. */
function render(seconds, parts) {
  const n = Math.round(seconds * SR), mix = new Float32Array(n), B = 64;
  for (const part of parts) {
    const s = new GBSynth(SR, { mode: part.mode || 'authentic', voices: part.voices || 6, grit: part.grit !== false });
    s.setPatch(patch(part.patch));
    const ev = [];
    for (const [t, note, dur, vel = 110] of part.events) { ev.push([t, 1, note, vel]); ev.push([t + dur, 0, note]); }
    ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const L = new Float32Array(B), R = new Float32Array(B);
    let k = 0;
    for (let i = 0; i < n; i += B) {
      const t = i / SR;
      while (k < ev.length && ev[k][0] <= t) { const e = ev[k++]; if (e[1]) s.noteOn(e[2], e[3]); else s.noteOff(e[2]); }
      const m = Math.min(B, n - i);
      s.render(L, R, m);
      for (let j = 0; j < m; j++) mix[i + j] += ((L[j] + R[j]) / 2) * (part.gain || 1);
    }
  }
  return mix;
}

function writeWav(file, data) {
  let peak = 0; for (const x of data) peak = Math.max(peak, Math.abs(x));
  const g = peak > 0.95 ? 0.95 / peak : 1;
  const buf = Buffer.alloc(44 + data.length * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + data.length * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(data.length * 2, 40);
  for (let i = 0; i < data.length; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(data[i] * g * 32767))), 44 + i * 2);
  writeFileSync(file, buf);
  console.log(`${file}  ${(data.length / SR).toFixed(1)} s  peak ${(peak).toFixed(2)}`);
}

const beat = 0.25; // 120 bpm sixteenth-ish grid: 1 beat = 0.5 s, step = 0.125 s
const st = 0.125;

// 1. Arp chords: major/minor GB chord arps over C - Am - F - G, then a stab line.
{
  const prog = [[60, 'MAJOR ARP'], [57, 'MINOR ARP'], [53, 'MAJOR ARP'], [55, 'MAJOR ARP']];
  const parts = prog.map(([root, p], i) => ({ patch: p, events: [[i * 1.5, root, 1.35, 110]] }));
  parts.push({ patch: 'ARP STAB', events: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [6.2 + i * 0.25, [60, 60, 67, 65, 64, 62, 64, 60][i], 0.12, 120]) });
  writeWav(join(outDir, 'gb1-demo-arp-chords.wav'), render(8.5, parts));
}

// 2. Wave bass groove + echo lead melody.
{
  const bass = [];
  const line = [36, 36, 48, 36, 43, 36, 46, 48];
  for (let bar = 0; bar < 4; bar++) for (let i = 0; i < 8; i++) bass.push([bar * 2 + i * 0.25, line[i] + [0, 0, 5, 7][bar], 0.2, 115]);
  const mel = [[72, 0.5], [74, 0.25], [76, 0.75], [79, 0.5], [76, 0.5], [74, 1], [72, 0.5], [71, 0.5], [72, 1.5], [0, 2]];
  let t = 0.5; const lead = [];
  for (const [n, d] of mel) { if (n) lead.push([t, n, d * 0.9, 100]); t += d; }
  writeWav(join(outDir, 'gb1-demo-wave-bass.wav'), render(8.4, [{ patch: 'WAVE BASS', events: bass }, { patch: 'ECHO LEAD', events: lead, gain: 0.7 }]));
}

// 3. Noise drums: kick / snare / hat, two bars at 120 bpm, then a fill.
{
  const kick = [], snare = [], hat = [];
  for (let bar = 0; bar < 4; bar++) {
    const o = bar * 2;
    kick.push([o, 36, 0.1], [o + 0.75, 36, 0.1], [o + 1.0, 36, 0.1]);
    snare.push([o + 0.5, 38, 0.1], [o + 1.5, 38, 0.1]);
    for (let i = 0; i < 8; i++) hat.push([o + i * 0.25, 42, 0.05, i % 2 ? 70 : 115]);
  }
  for (let i = 0; i < 6; i++) snare.push([8 + i * st, 38, 0.08, 80 + i * 8]);
  writeWav(join(outDir, 'gb1-demo-noise-drums.wav'), render(9.2, [
    { patch: 'KICK', events: kick }, { patch: 'SNARE', events: snare }, { patch: 'NOISE HAT', events: hat, gain: 0.8 },
  ]));
}

// 4. Sweep SFX: jump, laser, power up, coin, menu blip, tom fill.
{
  const parts = [
    { patch: 'JUMP', events: [[0.0, 60, 0.4], [0.6, 67, 0.4]] },
    { patch: 'LASER', events: [[1.3, 84, 0.3], [1.65, 84, 0.3], [2.0, 88, 0.3]] },
    { patch: 'POWER UP', events: [[2.6, 60, 1.2]] },
    { patch: 'COIN', events: [[4.1, 83, 0.6]] },
    { patch: 'MENU BLIP', events: [[5.0, 72, 0.05], [5.15, 76, 0.05], [5.3, 79, 0.05]] },
    { patch: 'TOM', events: [[5.8, 55, 0.2], [6.05, 52, 0.2], [6.3, 48, 0.2], [6.55, 45, 0.3]] },
  ];
  writeWav(join(outDir, 'gb1-demo-sweep-sfx.wav'), render(7.4, parts));
}

// 5. Poly pad: SWELL PAD chords in POLY mode (6 APUs).
{
  const chords = [[60, 64, 67, 71], [57, 60, 64, 67], [53, 57, 60, 64], [55, 59, 62, 67]];
  const ev = []; chords.forEach((c, i) => c.forEach((n) => ev.push([i * 2, n, 1.8, 100])));
  writeWav(join(outDir, 'gb1-demo-poly-pad.wav'), render(8.6, [{ patch: 'SWELL PAD', mode: 'poly', voices: 6, events: ev }]));
}
