// GB-1 core tests. Run: node tests/apu.test.mjs
import { APU, REG, MASTER_CLOCK, lfsrStep, periodForNote, pulseFreq, waveFreq } from '../js/apu.js';
import { GBSynth, packPatch, unpackPatch, normalizePatch, TICK_HZ } from '../js/engine.js';
import { FACTORY } from '../js/patches.js';

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ok    ${name}${detail ? '  (' + detail + ')' : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? '  (' + detail + ')' : ''}`); }
}

function freshApu(sr = 48000) {
  const a = new APU(sr);
  a.write(REG.NR52, 0x80); a.write(REG.NR50, 0x77); a.write(REG.NR51, 0xff);
  return a;
}

function risingCrossings(buf, from) {
  let n = 0;
  for (let i = from + 1; i < buf.length; i++) if (buf[i - 1] < 0 && buf[i] >= 0) n++;
  return n;
}

console.log('pitch');
{
  check('A4 maps to period 1750', periodForNote(69) === 1750, `x=${periodForNote(69)}`);
  check('period 1750 is 439.8 Hz', Math.abs(pulseFreq(1750) - 439.83) < 0.01);
  check('wave period 1750 is 219.9 Hz', Math.abs(waveFreq(1750) - 219.91) < 0.01);
}

console.log('frequency by zero crossings (2 s render, first 0.25 s skipped)');
for (const [label, setup, expect] of [
  ['CH2 pulse 50% x=1750', (a) => { a.write(REG.NR21, 0x80); a.write(REG.NR22, 0xf0); a.write(REG.NR23, 1750 & 255); a.write(REG.NR24, 0x80 | (1750 >> 8)); }, pulseFreq(1750)],
  ['CH1 pulse 12.5% x=1546', (a) => { a.write(REG.NR11, 0x00); a.write(REG.NR12, 0xf0); a.write(REG.NR13, 1546 & 255); a.write(REG.NR14, 0x80 | (1546 >> 8)); }, pulseFreq(1546)],
  ['CH3 wave triangle x=1750', (a) => {
    a.write(REG.NR30, 0x80); a.loadWave(Array.from({ length: 32 }, (_, i) => (i < 16 ? i : 31 - i)));
    a.write(REG.NR32, 0x20); a.write(REG.NR33, 1750 & 255); a.write(REG.NR34, 0x80 | (1750 >> 8));
  }, waveFreq(1750)],
]) {
  const sr = 48000, a = freshApu(sr);
  setup(a);
  const L = new Float32Array(sr * 2), R = new Float32Array(sr * 2);
  a.render(L, R, 0, L.length);
  const f = risingCrossings(L, sr / 4) / 1.75;
  check(label, Math.abs(f - expect) < 1, `measured ${f.toFixed(2)} Hz, expected ${expect.toFixed(2)} Hz`);
}

console.log('duty ratio (digital output sampled every 4 cycles)');
for (let duty = 0; duty < 4; duty++) {
  const a = freshApu();
  a.write(REG.NR11, duty << 6); a.write(REG.NR12, 0xf0); a.write(REG.NR13, 0x00); a.write(REG.NR14, 0x87); // x=1792
  let hi = 0, n = 0;
  for (let i = 0; i < 1024 * 8 * 4; i++) { a.step(4); if (a.digital(0) > 0) hi++; n++; }
  const r = hi / n, expect = [0.125, 0.25, 0.5, 0.75][duty];
  check(`duty ${duty} = ${expect * 100}%`, Math.abs(r - expect) < 0.002, `measured ${(r * 100).toFixed(2)}%`);
}

console.log('envelope step timing (64 Hz frame-sequencer clock)');
for (const period of [1, 3, 7]) {
  const a = freshApu();
  a.write(REG.NR12, 0xf0 | period); a.write(REG.NR13, 0); a.write(REG.NR14, 0x87);
  const changes = []; let last = a.ch1.vol, t = 0;
  while (changes.length < 6 && t < MASTER_CLOCK * 2) { a.step(64); t += 64; if (a.ch1.vol !== last) { changes.push(t); last = a.ch1.vol; } }
  const gaps = changes.slice(1).map((c, i) => c - changes[i]);
  const want = 65536 * period;
  check(`period ${period}: a step every ${want} cycles (${(1000 * period / 64).toFixed(1)} ms)`, gaps.length === 5 && gaps.every((g) => g === want), `gaps ${gaps.join(',')}`);
}
{
  const a = freshApu();
  a.write(REG.NR12, 0x0d); a.write(REG.NR14, 0x80); // vol 0, up, period 5
  a.step(65536 * 5 * 20);
  check('envelope up stops at 15', a.ch1.vol === 15);
}

console.log('noise LFSR period');
for (const [w, expect] of [[0, 32767], [1, 127]]) {
  let s = 0x7fff;
  for (let i = 0; i < 1000; i++) s = lfsrStep(s, w);
  const start = s; let n = 0;
  do { s = lfsrStep(s, w); n++; } while (s !== start && n < 70000);
  check(`${w ? 7 : 15}-bit LFSR period = ${expect}`, n === expect, `measured ${n}`);
}
{
  const a = freshApu();
  a.write(REG.NR42, 0xf0); a.write(REG.NR43, 0x00); a.write(REG.NR44, 0x80); // divisor 8, shift 0
  const seq = [];
  for (let i = 0; i < 127 * 3; i++) { a.step(8); seq.push(a.digital(3) ? 1 : 0); }
  const a2 = freshApu();
  a2.write(REG.NR42, 0xf0); a2.write(REG.NR43, 0x08); a2.write(REG.NR44, 0x80); // 7-bit
  const s7 = []; for (let i = 0; i < 127 * 3; i++) { a2.step(8); s7.push(a2.digital(3) ? 1 : 0); }
  const periodic = s7.slice(100, 227).join('') === s7.slice(227, 354).join('');
  check('CH4 7-bit output repeats every 127 clocks (divisor 8 = 8 cycles/clock)', periodic);
  check('CH4 15-bit output does not repeat within 127 clocks', seq.slice(100, 227).join('') !== seq.slice(227, 354).join(''));
}

console.log('sweep, length');
{
  const a = freshApu();
  a.write(REG.NR10, 0x11); a.write(REG.NR12, 0xf0); a.write(REG.NR13, 0x00); a.write(REG.NR14, 0x84); // x=1024, period 1, up, shift 1
  const f0 = a.ch1.freq; a.step(8192 * 8);
  check('sweep up raises the period register', a.ch1.freq > f0, `${f0} -> ${a.ch1.freq}`);
  a.step(8192 * 8);
  check('sweep overflow past 2047 disables CH1', !a.ch1.enabled);
  const b = freshApu();
  b.write(REG.NR10, 0x19); b.write(REG.NR12, 0xf0); b.write(REG.NR13, 0x00); b.write(REG.NR14, 0x84); // down, shift 1
  b.step(8192 * 4);
  check('sweep down lowers the period register', b.ch1.freq < 1024, `1024 -> ${b.ch1.freq}`);
}
{
  const a = freshApu();
  a.write(REG.NR21, 0x80 | (64 - 32)); a.write(REG.NR22, 0xf0); a.write(REG.NR24, 0xc0 | 7); // length 32, enabled
  let t = 0; while (a.ch2.enabled && t < MASTER_CLOCK) { a.step(256); t += 256; }
  const ms = (t / MASTER_CLOCK) * 1000;
  check('length 32 cuts CH2 after 32/256 s', Math.abs(ms - 125) < 4.5, `${ms.toFixed(1)} ms`);
}

console.log('patches and driver');
{
  check(`factory bank has ${FACTORY.length} patches`, FACTORY.length >= 24);
  const bad = FACTORY.filter((p) => JSON.stringify(unpackPatch(packPatch(p))) !== JSON.stringify(normalizePatch(p)));
  check('every factory patch round-trips through the 64-byte frame', bad.length === 0, bad.map((p) => p.name).join(','));
  check('patch frame is 64 bytes', packPatch(FACTORY[0]).length === 64);
  const ints = FACTORY.every((p) => JSON.stringify(p).match(/-?\d+\.\d+/) === null);
  check('every patch parameter is an integer', ints);
  check('driver tick is 64 Hz', TICK_HZ === 64);

  for (const mode of ['authentic', 'poly']) {
    const sr = 22050, s = new GBSynth(sr, { mode });
    let peak = 0, nan = false;
    const L = new Float32Array(512), R = new Float32Array(512);
    for (const p of FACTORY) {
      s.setPatch(p);
      for (const n of mode === 'poly' ? [60, 64, 67, 71, 74, 77] : [60]) s.noteOn(n, 110);
      for (let b = 0; b < 12; b++) { s.render(L, R, 512); for (let i = 0; i < 512; i++) { if (!isFinite(L[i]) || !isFinite(R[i])) nan = true; peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i])); } }
      s.allOff();
      for (let b = 0; b < 4; b++) s.render(L, R, 512);
    }
    check(`${mode}: all patches render, finite, peak ${peak.toFixed(2)} within (0.05, 1]`, !nan && peak > 0.05 && peak <= 1);
  }
  {
    // arpeggio steps on the 64 Hz frame: count period writes on CH1 over 1 s
    const s = new GBSynth(22050); s.setPatch(FACTORY.find((p) => p.name === 'MAJOR ARP'));
    s.noteOn(60, 100);
    const v = s.voices[0]; const seen = []; const L = new Float32Array(1), R = new Float32Array(1);
    let last = -1, changes = 0;
    for (let i = 0; i < 22050; i++) { s.render(L, R, 1); const f = v.apu.ch1.freq; if (f !== last) { changes++; last = f; if (seen.length < 6) seen.push(f); } }
    check('major arp changes pitch every frame (~64 changes/s)', changes >= 62 && changes <= 66, `${changes} changes, periods ${seen.join(',')}`);
  }
}

{
  // voice wake settles the output capacitor to the patch's routing: no thump on the first note after a patch change
  // (the firmware's voice_start does the same). A silent patch (CH1 at volume 0, left only) must stay silent.
  for (const mode of ['authentic', 'poly']) {
    const s = new GBSynth(22050, { mode });
    const p = JSON.parse(JSON.stringify(FACTORY[0]));
    for (const k of ['ch1', 'ch2', 'ch3', 'ch4']) p[k].on = 0;
    Object.assign(p.ch1, { on: 1, vol: 0, envUp: 0, envPeriod: 0, pan: 2, delay: 0, length: 0 });
    p.arp.on = 0; p.vib.depth = 0; p.velSens = 0;
    const L = new Float32Array(512), R = new Float32Array(512);
    s.render(L, R, 512);
    s.setPatch(p); s.noteOn(60, 100);
    let peak = 0;
    for (let b = 0; b < 8; b++) { L.fill(0); R.fill(0); s.render(L, R, 512); for (let i = 0; i < 512; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i])); }
    check(`${mode}: first note after a patch change does not thump (peak ${peak.toExponential(1)})`, peak < 1e-3);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
