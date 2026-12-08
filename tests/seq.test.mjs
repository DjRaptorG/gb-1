// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// GB-1 0.3 in the web synth, the same scenes and times as the firmware's (tests/fw/seq_test.py):
//   CHAIN  (js/chain.js) boundaries to the ms, repeats, LOOP / ONCE, empty slots skipped, the live queue at the
//          pass's or the step's end, replaced and cleared, jump now, the stored chain untouched, the 44-byte frame
//          round trip and a damaged one refused
//   TAKE   (js/recorder.js) the two-press Confirm, REC held for a new take
//   STEP   (js/sequencer.js, js/engine.js) step times at several tempos with swing and no drift, rest and tie,
//          length and pages, the lanes in AUTHENTIC and POLY to the sample, the pattern frame round trip and
//          damaged ones refused
//   SONG   (0.3.1) chain frames v1 and v2, takes and patterns in one chain, pattern to pattern exact to the sample
//          over 20 minutes with tempo changes, jump now in a pattern, the demo (C and JS alike, read-only, copied)
//   CHIRPS (js/chirps.js, js/engine.js) each one plays on its own APU, off when off
// Run: node tests/seq.test.mjs
import { Recorder, EV, ST, Confirm } from '../js/recorder.js';
import { ChainPlayer, defaultChain, packChain, unpackChain, RP, Q_STEP, slotName, slotKind, K_PAT, K_DEMO } from '../js/chain.js';
import * as SQ from '../js/sequencer.js';
import { GBSynth, packPatch } from '../js/engine.js';
import * as DEMO from '../js/demo.js';
import { readFileSync } from 'node:fs';
import { CHIRPS } from '../js/chirps.js';
import { FACTORY } from '../js/patches.js';
import { REG } from '../js/apu.js';

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FAIL  ${name} ${JSON.stringify(detail).slice(0, 400)}`); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- CHAIN
console.log('CHAIN');
// two takes as the firmware test has them: A = C4 0..250 of 1000 ms, B = E4 0..100 of 500 ms
const take = (note, off, len) => ({ format: 'gb1-take', version: 1, len, once: 0, snap: { patch: note },
  events: [[0, EV.ON, note, 127], [off, EV.OFF, note, 0]] });
const TAKES = { 0: take(60, 250, 1000), 1: take(64, 100, 500) };

function chainScene(chain, script, end, start = 3500) {
  let now = 0;
  const out = [], reports = [], chirps = [];
  const sink = { noteOn: (n) => out.push([now, true, n]), noteOff: (n) => out.push([now, false, n]), apply: () => {},
    snapshot: () => null, restore: () => {} };
  const r = new Recorder(sink);
  const cp = new ChainPlayer(r, (s) => TAKES[s] || null,
    { report: (c, v) => reports.push([now, c, v]), chirp: (n) => chirps.push([now, n]), restore: () => {} });
  cp.chain = JSON.parse(JSON.stringify(chain));
  for (now = 0; now <= end; now++) {
    r.run(now);
    if (now === start) cp.start(now);
    for (const f of script[now] || []) f(cp, now);
  }
  return { out, reports, chirps, cp, ons: out.filter((x) => x[1]) };
}
const dflt = defaultChain([true, true]);
const x4 = { ...dflt, steps: [{ slot: 0, rep: 4 }, { slot: 1, rep: 1 }] };
{
  const c = { ...dflt, steps: [{ slot: 0, rep: 2 }, { slot: 1, rep: 1 }] };
  const s = chainScene(c, { 9000: [(cp, t) => cp.stop(t)] }, 9500);
  check('default chain: step 1 x2, step 2, looping, each to the ms', same(s.ons,
    [[3500, true, 60], [4500, true, 60], [5500, true, 64], [6000, true, 60], [7000, true, 60], [8000, true, 64], [8500, true, 60]]), s.ons);
  check('each take\'s notes end before the next begins (no overlap)', s.out.every((x, i) => i === 0 || s.out[i - 1][0] <= x[0]) &&
    s.out.filter((x) => x[1]).length === s.out.filter((x) => !x[1]).length, s.out);
  check('reports: 0C 1 start, 0D 2 at 5500, 0D 1 at 6000, 0C 0 stop', [[3500, 0x0c, 1], [5500, 0x0d, 2], [6000, 0x0d, 1], [9000, 0x0c, 0]]
    .every((r) => s.reports.some((x) => same(x, r))), s.reports);
}
{
  const c = { ...dflt, once: 1, steps: [{ slot: 0, rep: 1 }, { slot: 1, rep: 1 }, { slot: 2, rep: 1 }] };
  const s = chainScene(c, {}, 6000);
  check('ONCE: 1, 2, then slot 3 (empty) skipped with a buzz, then it stops',
    same(s.ons, [[3500, true, 60], [4500, true, 64]]) && s.reports.some((x) => same(x, [5000, RP.CHAIN_SKIP, 3])) &&
    s.chirps.some((x) => same(x, [5000, 'EMPTY'])) && !s.cp.playing, [s.ons, s.reports]);
}
{
  const s = chainScene(x4, { 3700: [(cp) => cp.queueBy(1)] }, 6000);
  check('queued in step 1\'s first pass: at that pass\'s end step 2 (the other repeats skipped)',
    same(s.ons.slice(0, 3), [[3500, true, 60], [4500, true, 64], [5000, true, 60]]), s.ons);
  check('queue and jump reported: 08 2, 09 2', s.reports.some((x) => same(x, [3700, 8, 2])) && s.reports.some((x) => same(x, [4500, 9, 2])), s.reports);
  const t = chainScene({ ...x4, quant: Q_STEP }, { 3700: [(cp) => cp.queueBy(1)] }, 9000);
  check('JUMP AT STEP: step 1 queued waits for its 4 passes, then starts over (no E4)',
    same(t.ons.slice(0, 6), [3500, 4500, 5500, 6500, 7500, 8500].map((m) => [m, true, 60])) &&
    t.reports.some((x) => same(x, [7500, 9, 1])), [t.ons, t.reports]);
  const u = chainScene(x4, { 3600: [(cp) => cp.queueBy(1)], 3650: [(cp) => cp.queueBy(1)] }, 6000);
  check('queue replaced, then the step coming anyway clears it (08 2, 08 0); step 1 goes on',
    same(u.reports.filter((x) => x[1] === 8), [[3600, 8, 2], [3650, 8, 0]]) &&
    same(u.ons.slice(0, 3), [[3500, true, 60], [4500, true, 60], [5500, true, 60]]), [u.reports, u.ons]);
}
{
  const s = chainScene(dflt, { 3600: [(cp) => cp.queue(0)], 3650: [(cp, t) => cp.jumpNow(t)], 8000: [(cp, t) => cp.stop(t)] }, 8500);
  check('jump now: the hanging C4 ends, step 1 again from 3650, then the stored order (E4 at 4650)',
    same(s.out.slice(0, 4), [[3500, true, 60], [3650, false, 60], [3650, true, 60], [3900, false, 60]]) &&
    s.ons.some((x) => same(x, [4650, true, 64])), s.out);
  check('live jumps never change the stored chain', same(s.cp.chain, dflt), s.cp.chain);
}
{
  const c = { steps: [{ slot: 3, rep: 4 }, { slot: 0, rep: 16 }, { slot: 7, rep: 1 }], once: 1, quant: 1 };
  const b = packChain(c);
  check('a chain as the firmware\'s 44 bytes, and back', b.length === 44 && same(unpackChain(b), c), unpackChain(b));
  const d = Uint8Array.from(b); d[9] ^= 0x10;
  check('a damaged chain is refused (CRC)', unpackChain(d) === null);
  const e = Uint8Array.from(b); e[24] = 0;
  check('a chain with a repeat of 0 is refused', unpackChain(e) === null);
}

// ---------------------------------------------------------------- TAKE
console.log('TAKE');
{
  const c = new Confirm(3000);
  check('Confirm: the first press asks, a second within 3 s goes ahead',
    c.ask('save', 2, 1000) === false && c.waiting(1500) && c.ask('save', 2, 1100) === true && !c.waiting(1200));
  check('... a lapsed or different question asks again',
    c.ask('save', 2, 2000) === false && c.ask('save', 2, 5100) === false && c.ask('clear', 2, 5200) === false && c.ask('save', 3, 5300) === false);
}
{
  const out = [];
  const r = new Recorder({ noteOn: (n) => out.push(n), noteOff: () => {}, apply: () => {}, snapshot: () => null, restore: () => {} });
  r.rec(0); r.input(100, EV.ON, 60, 127); r.input(200, EV.OFF, 60, 0); r.rec(600);   // a take, looping
  r.rec(800);                                                                        // overdub
  r.input(900, EV.ON, 67, 127);
  const ok = r.recNew(1400);
  check('REC held while it loops: the overdub dropped, playback stopped, a new take armed',
    ok && r.state === ST.ARMED && r.events.every((e) => e.a !== 67) && r.top === 0, [r.state, r.events]);
  r.input(2000, EV.ON, 64, 127); r.input(2100, EV.OFF, 64, 0); r.rec(2400);
  check('... and the next note starts it: E4 alone', r.events.length === 2 && r.events[0].a === 64 && r.unsaved);
}

// ---------------------------------------------------------------- STEP
console.log('STEP');
{
  for (const [rate, bpm, sw] of [[44100, 120, 50], [44100, 97, 66], [48000, 300, 75], [48000, 40, 58]]) {
    const q = new SQ.Sequencer(rate), b = SQ.newPattern();
    SQ.setTempo(b, bpm); SQ.setSwing(b, sw); q.setPattern(b); q.start(1000);
    const per = Math.floor((rate * 15) / bpm), off = Math.floor((per * (sw - 50)) / 50);
    let ok = true, last = 0;
    for (let k = 0; k < 20000; k++) {
      const f = q.fire(), want = 1000 + Math.floor((k * rate * 15) / bpm) + (k & 1 ? off : 0);
      if (f.at !== want) { ok = false; break; }
      last = f.at;
    }
    check(`${rate} Hz, ${bpm} BPM, swing ${sw}%: 20000 steps exactly at start + floor(k rate 15 / BPM) (+ swing), no drift`, ok, last);
  }
}
{
  const b = SQ.newPattern(), q = new SQ.Sequencer(44100);
  SQ.setStep(b, 0, 0, { note: 60, vel: 100 });
  SQ.setStep(b, 0, 1, { note: 60, vel: 100, tie: 1 });
  SQ.setStep(b, 0, 3, { note: 64, vel: 90, accent: 1 });
  SQ.setStep(b, 0, 4, { note: 67, vel: 90, tie: 1 });
  q.setPattern(b); q.start(0);
  const a = [0, 1, 2, 3, 4].map(() => q.fire().actions.filter((x) => x.lane === 0));
  check('note, tie (nothing new), rest (off), accent (velocity 127), tie to another note (legato)',
    same(a[0], [{ lane: 0, kind: 'on', note: 60, vel: 100, prev: -1, replaces: -1 }]) && a[1].length === 0 &&
    same(a[2], [{ lane: 0, kind: 'off', note: 60 }]) && a[3][0].vel === 127 && a[4][0].kind === 'legato' && a[4][0].prev === 64, a);
}
{
  const b = SQ.newPattern(), q = new SQ.Sequencer(44100);
  SQ.setLength(b, 20); q.setPattern(b); q.start(0);
  const st = Array.from({ length: 21 }, () => q.fire().step);
  check('length 20: steps 0..19 then 0 (two pages)', same(st, [...Array(20).keys(), 0]), st);
}
{
  const b = SQ.newPattern();
  SQ.setTempo(b, 97); SQ.setSwing(b, 61); SQ.setLength(b, 33); SQ.setLaneSlot(b, 1, 8);
  SQ.setStep(b, 3, 32, { note: 38, vel: 77, accent: 1, tie: 1 });
  const j = JSON.parse(JSON.stringify(SQ.patternToJSON(b)));
  const c = SQ.patternFromJSON(j), d = SQ.patternFromJSON({ ...j, bytes: undefined });
  check('pattern -> JSON -> pattern, from the bytes and from the fields alike', same([...c], [...b]) && same([...d], [...b]) && SQ.checkPattern(c) === '');
  const bad = Uint8Array.from(b); bad[100] ^= 1;
  let threw = false;
  try { SQ.patternFromJSON({ ...j, bytes: SQ.toHex(bad) }); } catch (e) { threw = /CRC/.test(e.message); }
  check('a damaged pattern is refused (CRC), as is a bad magic, length or tempo',
    threw && SQ.checkPattern(bad) !== '' && SQ.checkPattern(Uint8Array.from(b, (x, i) => (i === 0 ? 0 : x))) !== '' &&
    SQ.checkPattern(SQ.sealPattern(Uint8Array.from(b, (x, i) => (i === 5 ? 65 : x)))) !== '' &&
    SQ.checkPattern(SQ.sealPattern(Uint8Array.from(b, (x, i) => (i === 6 ? 20 : i === 7 ? 0 : x)))) !== '');
  check('the firmware\'s byte layout: GB1P, v1, length, tempo LE, swing, lane slots, steps at 16 + (lane 64 + step) 2',
    b[0] === 0x47 && b[3] === 0x50 && b[4] === 1 && b[5] === 33 && b[6] === 97 && b[7] === 0 && b[8] === 61 && b[10] === 8 &&
    b[16 + (3 * 64 + 32) * 2] === (0x80 | 38) && b[17 + (3 * 64 + 32) * 2] === (0x80 | 77));
}
// the lanes in the engine, to the sample: trigger writes logged with the engine's clock
function engineRun(mode, setup, samples) {
  const s = new GBSynth(44100, { mode, voices: 4 });
  s.setPatch(FACTORY[0]);                       // THIN LEAD: CH1 only
  const b = SQ.newPattern();
  setup(b, s);
  s.setPattern(b);
  const log = [];
  s.voices.forEach((v, vi) => {
    const w = v.apu.write.bind(v.apu);
    v.apu.write = (reg, val) => { if ([REG.NR14, REG.NR24, REG.NR34, REG.NR44].includes(reg) && val & 0x80) log.push([s.clock, vi, reg]); w(reg, val); };
  });
  const L = new Float32Array(128), R = new Float32Array(128);
  s.render(L, R, 128);
  s.seqStart();
  for (let n = 0; n < samples; n += 128) s.render(L, R, 128);
  return { s, log };
}
{
  const { log } = engineRun('authentic', (b) => {
    SQ.setTempo(b, 133);
    for (let k = 0; k < 16; k++) SQ.setStep(b, 1, k, { note: 60 + k, vel: 100 });
  }, 44100 * 3);
  const per = (44100 * 15) / 133;
  const want = log.map((_, k) => 128 + Math.floor((k * 44100 * 15) / 133));
  check('AUTHENTIC lane 2 drives CH2 (NR24) of voice 0, the patch having CH2 off, each at its step\'s sample',
    log.length >= 20 && log.every((x) => x[1] === 0 && x[2] === REG.NR24) && same(log.map((x) => x[0]), want), [log.slice(0, 3), want.slice(0, 3), per]);
}
{
  const drums = ['KICK', 'SNARE', 'NOISE HAT', 'TOM'].map((n) => FACTORY.find((p) => p.name === n));
  const wave = FACTORY.find((p) => p.name === 'WAVE BASS');
  const { s, log } = engineRun('poly', (b, syn) => {
    syn.setLanePatches([wave, null, null], drums);
    SQ.setStep(b, 0, 0, { note: 48, vel: 100 });
    SQ.setStep(b, 3, 0, { note: 38, vel: 100 });
  }, 44100);
  const v1 = s.voices.find((v) => v.lane === 1), v4 = s.voices.find((v) => v.lane === 4);
  check('POLY lane 1 plays its slot\'s patch (WAVE BASS: CH3) on a voice of its own',
    v1 && v1.pp.name === 'WAVE BASS' && log.some((x) => x[2] === REG.NR34 && x[0] === 128), log);
  check('POLY lane 4, note D: the SNARE (noise) on another voice', v4 && v4.pp.name === 'SNARE' && v4 !== v1 &&
    log.some((x) => x[2] === REG.NR44 && x[0] === 128), log);
}

// ---------------------------------------------------------------- SONG: chains with patterns, the demo
console.log('SONG');
{
  // 0.3's chain writer (CHAIN_VER 1 always), to show its frames still load
  const pack03 = (c) => { const b = packChain(c); b[4] = 1; const k = [...b.subarray(4, 40)];
    let x = 0xffffffff; for (const v of k) { x ^= v; for (let i = 0; i < 8; i++) x = x & 1 ? (x >>> 1) ^ 0xedb88320 : x >>> 1; }
    x = (x ^ 0xffffffff) >>> 0; b[40] = x & 255; b[41] = (x >>> 8) & 255; b[42] = (x >>> 16) & 255; b[43] = x >>> 24; return b; };
  const takes = { steps: [{ slot: 2, rep: 3 }, { slot: 0, rep: 1 }, { slot: 7, rep: 16 }], once: 0, quant: 1 };
  check('a 0.3 chain frame (version 1) loads as take steps', same(unpackChain(pack03(takes)), takes), unpackChain(pack03(takes)));
  check('a chain of takes is still written as version 1, byte for byte as 0.3 wrote it', same([...packChain(takes)], [...pack03(takes)]));
  const mixed = { steps: [{ slot: 0, rep: 2 }, { slot: 8, rep: 1 }, { slot: 15, rep: 4 }, { slot: 16, rep: 1 }, { slot: 23, rep: 2 }], once: 1, quant: 0 };
  const mb = packChain(mixed);
  check('a chain with patterns (P1..P8 = 8..15, D1..D8 = 16..23) is version 2 and round trips', mb[4] === 2 && same(unpackChain(mb), mixed), unpackChain(mb));
  check('slot names: T1 P1 D8', slotName(0) === 'T1' && slotName(8) === 'P1' && slotName(23) === 'D8' && slotKind(12) === K_PAT && slotKind(17) === K_DEMO);
  const v1bad = Uint8Array.from(mb); v1bad[4] = 1;
  const v3 = Uint8Array.from(mb); v3[4] = 3;
  const big = { ...mixed, steps: [{ slot: 24, rep: 1 }] };
  check('refused: a version 1 frame with a pattern step, a version 3 frame, a slot code past D8',
    unpackChain(pack03(mixed)) === null && unpackChain(v1bad) === null && unpackChain(v3) === null && unpackChain(packChain(big)) === null);
}
// a chain's patterns in the engine: pattern to pattern, exact to the sample, tempo per pattern, no drift
function patOf(len, bpm, swing, notes = []) {
  const b = SQ.newPattern();
  SQ.setLength(b, len); SQ.setTempo(b, bpm); SQ.setSwing(b, swing);
  for (const [l, st, n] of notes) SQ.setStep(b, l, st, { note: n, vel: 100 });
  return SQ.sealPattern(b);
}
{
  const rate = 44100, num = rate * 15;
  const P = [patOf(16, 120, 50), patOf(12, 97, 60), patOf(20, 120, 50), patOf(7, 300, 75)];
  const chain = { steps: [{ slot: 8, rep: 2 }, { slot: 9, rep: 1 }, { slot: 10, rep: 1 }, { slot: 8, rep: 1 }, { slot: 11, rep: 3 }], once: 0, quant: 0 };
  const res = chain.steps.map((st) => ({ kind: 'pat', bytes: P[st.slot - 8] }));
  const s = new GBSynth(rate, { mode: 'authentic' });
  const got = [];
  s.onStep = (step, at) => got.push([step, at, s.clock]);
  const L = new Float32Array(512), R = new Float32Array(512);
  s.render(L, R, 100);
  s.chainPlay({ chain, res, cur: 0, next: -1 });
  const minutes = 20;
  for (let n = 0; n < rate * 60 * minutes; n += 512) s.render(L, R, 512);
  // the plan, worked out on its own: a run of passes at one tempo keeps one grid; a new tempo starts a new one
  const want = [];
  let base = 100, k = 0, bpm = 120, i = 0, pass = 0;
  while (want.length < got.length) {
    const b = res[i].bytes, len = SQ.patLength(b), t = SQ.patTempo(b), sw = SQ.patSwing(b);
    if (t !== bpm) { base += Math.floor((k * num) / bpm); k = 0; bpm = t; }
    const off = Math.floor((Math.floor(num / t) * (sw - 50)) / 50);
    for (let j = 0; j < len; j++, k++) want.push([j, base + Math.floor((k * num) / t) + (j & 1 ? off : 0)]);
    if (++pass >= chain.steps[i].rep) { pass = 0; i = (i + 1) % chain.steps.length; }
  }
  const bad = got.findIndex((g, x) => g[0] !== want[x][0] || g[1] !== want[x][1] || g[2] !== g[1]);
  check(`${minutes} minutes of a 5-step pattern chain (16/120, 12/97 swing 60, 20/120, 7/300 swing 75): ` +
    `${got.length} steps, each exactly where the plan puts it, fired at that very sample (no drift)`, bad < 0 && got.length > 10000,
  bad < 0 ? got.length : [bad, got[bad], want[bad]]);
}
{
  // takes and patterns in one chain: T1, P1, T2 x2, looping; the page's ChainPlayer, the engine as its host
  const rate = 44100, num = rate * 15;
  const P1 = patOf(16, 120, 50, [[0, 0, 72]]);
  let now = 0;
  const out = [], reports = [];
  const recSink = { noteOn: (n) => out.push([now, true, n]), noteOff: (n) => out.push([now, false, n]), apply: () => {}, snapshot: () => null, restore: () => {} };
  const r = new Recorder(recSink);
  const s = new GBSynth(rate, { mode: 'authentic' });
  s.setPatch(FACTORY[0]);
  const host = { play: (cfg) => s.chainPlay(cfg), queue: (n) => s.chainQueue(n), jump: () => s.chainJump(), halt: () => s.chainHalt() };
  const load = (code) => (code < 8 ? TAKES[code] || null : code === 8 ? { bytes: P1 } : null);
  const cp = new ChainPlayer(r, load, { report: (c, v) => reports.push([now, c, v]), chirp: () => {}, restore: () => {} }, host);
  s.onChain = (m) => cp.fromHost(m, now);
  const steps = [];
  s.onStep = (step, at) => steps.push([step, at]);
  cp.chain = { steps: [{ slot: 0, rep: 1 }, { slot: 8, rep: 1 }, { slot: 1, rep: 2 }], once: 0, quant: 0 };
  const L = new Float32Array(64), R = new Float32Array(64);
  const script = { 1000: (t) => cp.start(t), 7000: (t) => cp.queue(0), 9500: (t) => cp.stop(t) };
  for (now = 0; now < 10000; now++) {
    r.run(now);
    if (script[now]) script[now](now);
    const n = Math.floor(((now + 1) * rate) / 1000) - s.clock;
    if (n > 0) { s.render(L.length >= n ? L : new Float32Array(n), R.length >= n ? R : new Float32Array(n), n); }
  }
  const ons = out.filter((x) => x[1]);
  check('T1 (1000 ms), then P1 from the very ms T1 ends (sample 88200), then T2 twice from the ms P1 ends (4000, 4500), round again',
    same(ons.slice(0, 4), [[1000, true, 60], [4000, true, 64], [4500, true, 64], [5000, true, 60]]) &&
    steps[0][1] === 88200 && steps[15][1] === 88200 + Math.floor((15 * num) / 120) && steps[16][1] === 264600, [ons.slice(0, 5), steps[0], steps[16]]);
  check('... no take note while the pattern plays (2000..4000), all 16 of its steps in between, then the synth idle',
    !out.some((x) => x[0] > 2000 && x[0] < 4000) && steps.filter((x) => x[1] >= 88200 && x[1] < 176400).length === 16 &&
    !s.cc && !s.seq.playing, out.filter((x) => x[0] >= 1900 && x[0] <= 4100));
  check('reports: step 2 (the pattern) at 2000, step 3 (the take, from the synth) at 4000',
    reports.some((x) => same(x, [2000, 0x0d, 2])) && reports.some((x) => same(x, [4000, 0x0d, 3])), reports);
  check('live NEXT while a pattern plays: queued T1 (step 1) plays at P1\'s end (8000), not T2',
    ons.some((x) => same(x, [8000, true, 60])) && !ons.some((x) => same(x, [8000, true, 64])) && reports.some((x) => same(x, [7000, 0x08, 1])), ons.filter((x) => x[0] >= 7000));
  check('STOP while... stopped: the chain says so (0C 0), nothing more plays', reports.some((x) => same(x, [9500, 0x0c, 0])) && !ons.some((x) => x[0] > 9500));
}
{
  const s = new GBSynth(44100, { mode: 'authentic' });
  const A = patOf(16, 120, 50, [[1, 0, 60]]), B = patOf(16, 90, 50, [[1, 0, 67]]);
  const res = [{ kind: 'pat', bytes: A }, { kind: 'pat', bytes: B }];
  const msgs = [], steps = [];
  s.onChain = (m) => msgs.push([s.clock, m]);
  s.onStep = (st, at) => steps.push([st, at]);
  const L = new Float32Array(128), R = new Float32Array(128);
  s.chainPlay({ chain: { steps: [{ slot: 8, rep: 4 }, { slot: 9, rep: 1 }], once: 0, quant: 0 }, res, cur: 0, next: -1 });
  for (let n = 0; n < 30000; n += 128) s.render(L, R, 128);
  s.chainQueue(1);
  s.chainJump();
  const at = s.clock;
  for (let n = 0; n < 4000; n += 128) s.render(L, R, 128);
  const after = steps.filter((x) => x[1] >= at);
  check('jump now in a pattern: the queued step (B, 90 BPM) starts at once, from step 0',
    after[0] && after[0][0] === 0 && after[0][1] === at && msgs.some((x) => x[1].type === 'report' && x[1].code === 0x09 && x[1].v === 2), [after[0], at]);
}
{
  // the demo: the same bytes in C and JS, read-only, copied to a slot with the two-press confirm
  const h = readFileSync(new URL('../firmware/src/gb1_demo.h', import.meta.url), 'utf8');
  const arr = (name) => { const m = new RegExp(`${name}[^=]*=\\s*\\{([\\s\\S]*?)\\n\\};`).exec(h); return m ? [...m[1].replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/0x([0-9a-f]{2})/g)].map((x) => parseInt(x[1], 16)) : []; };
  const cpats = arr('DEMO_PAT'), jpats = DEMO.DEMO_PATTERNS.flatMap((x) => [...SQ.fromHex(x)]);
  check('the demo is the same bytes in firmware/src/gb1_demo.h and js/demo.js (8 patterns, the chain, the patch)',
    cpats.length === 8 * 528 && same(cpats, jpats) && same(arr('DEMO_CHAIN'), [...SQ.fromHex(DEMO.DEMO_CHAIN)]) && same(arr('DEMO_PATCH'), [...SQ.fromHex(DEMO.DEMO_PATCH)]));
  const pats = [0, 1, 2, 3, 4, 5, 6, 7].map(DEMO.demoPattern), c = DEMO.demoChain(), p = DEMO.demoPatch();
  check('8 whole 64-step patterns at 150 BPM, a ONCE chain D1..D8, the KOROBEINIKI patch (round trips)',
    pats.every((b) => SQ.checkPattern(b) === '' && SQ.patLength(b) === 64 && SQ.patTempo(b) === 150) &&
    same(c, { steps: [16, 17, 18, 19, 20, 21, 22, 23].map((slot) => ({ slot, rep: 1 })), once: 1, quant: 0 }) &&
    p.name === 'KOROBEINIKI' && same([...packPatch(p)], [...SQ.fromHex(DEMO.DEMO_PATCH)]));
  check('every lane works in every pattern (notes on lanes 1 to 4), lane 1 uses ties and accents',
    pats.every((b) => [0, 1, 2, 3].every((l) => Array.from({ length: 64 }, (_, k) => SQ.getStep(b, l, k)).some((x) => !x.rest))) &&
    pats.every((b) => Array.from({ length: 64 }, (_, k) => SQ.getStep(b, 0, k)).some((x) => x.tie && !x.rest)) &&
    pats.every((b) => Array.from({ length: 64 }, (_, k) => SQ.getStep(b, 0, k)).some((x) => x.accent)));
  const d = DEMO.demoPattern(2); d[100] ^= 0xff; d[6] = 99;
  check('demo slots are read-only: editing a loaded demo pattern leaves the demo as it was',
    same([...DEMO.demoPattern(2)], [...SQ.fromHex(DEMO.DEMO_PATTERNS[2])]) && SQ.checkPattern(DEMO.demoPattern(2)) === '');
  const kept = {};
  const store = { has: (n) => !!kept[n], put: (n, b) => { kept[n] = JSON.stringify(SQ.patternToJSON(b)); } };
  const cf = new Confirm(3000);
  check('COPY DEMO TO SLOT: not to a demo slot (read-only)', DEMO.copyDemoToSlot(2, 9, store, cf, 0) === 'readonly' && DEMO.copyDemoToSlot(8, 1, store, cf, 0) === 'readonly');
  const a = DEMO.copyDemoToSlot(2, 5, store, cf, 100);                 // an empty slot: at once
  const b = DEMO.copyDemoToSlot(3, 5, store, cf, 1000);                // kept: asks
  const was = kept[5];
  const c2 = DEMO.copyDemoToSlot(3, 5, store, cf, 2500);               // again within 3 s: copies
  const back = SQ.patternFromJSON(JSON.parse(kept[5]));
  check('... to an empty slot at once; over a kept one it asks, and a second press within 3 s copies',
    a === 'copied' && b === 'ask' && c2 === 'copied' && was !== kept[5],
    [a, b, c2]);
  check('... and the copy loads back byte for byte (D4 in slot 5), an editable pattern of its own',
    c2 === 'copied' && same([...back], [...DEMO.demoPattern(3)]) && SQ.checkPattern(back) === '');
  const lapsed = [DEMO.copyDemoToSlot(1, 5, store, cf, 10000), DEMO.copyDemoToSlot(1, 5, store, cf, 14000)];
  check('... a second press after 3 s asks again', same(lapsed, ['ask', 'ask']), lapsed);
}
{
  const s = new GBSynth(44100, { mode: 'authentic' });
  const begins = [];
  let end = -1;
  s.onChain = (m) => { if (m.type === 'report' && m.code === 0x0d) begins.push([m.v, s.clock]); if (m.type === 'end') end = s.clock; if (m.type === 'patch') begins.push(['patch', m.patch.name]); };
  const res = [0, 1, 2, 3, 4, 5, 6, 7].map((d) => ({ kind: 'pat', bytes: DEMO.demoPattern(d), patch: DEMO.demoPatch() }));
  const L = new Float32Array(441), R = new Float32Array(441);
  s.chainPlay({ chain: DEMO.demoChain(), res, cur: 0, next: -1 });
  for (let n = 0; n < 44100 * 53; n += 441) s.render(L, R, 441);
  check('the DEMO chain plays D2..D8 at exactly 64 x 4410 samples apart (150 BPM) and ends after D8 (51.2 s)',
    same(begins.filter((x) => x[0] !== 'patch'), [2, 3, 4, 5, 6, 7, 8].map((v) => [v, (v - 1) * 64 * 4410])) && end === 8 * 64 * 4410 &&
    begins[0][1] === 'KOROBEINIKI', [begins, end]);
}

// ---------------------------------------------------------------- CHIRPS
console.log('CHIRPS');
{
  const s = new GBSynth(48000, {});
  const L = new Float32Array(128), R = new Float32Array(128);
  let all = true;
  for (const name of Object.keys(CHIRPS)) {
    s.chirp(name);
    let peak = 0;
    for (let n = 0; n < 48000 * 0.05; n += 128) { s.render(L, R, 128); for (const x of L) peak = Math.max(peak, Math.abs(x)); }
    if (name !== 'TICK' && peak < 0.05) { all = false; console.log('   ', name, peak); }
    for (let n = 0; n < 48000 * 0.4; n += 128) s.render(L, R, 128);
  }
  check('every chirp sounds (on its own APU, no voice playing)', all);
  let peak = 0;
  for (let n = 0; n < 48000; n += 128) { s.render(L, R, 128); for (const x of L) peak = Math.max(peak, Math.abs(x)); }
  check('... and is silent after', peak < 0.01, peak);
  s.chirpOn = false;
  check('CHIRPS off: chirp() plays nothing', s.chirp('SAVED') === false);
  check('the motifs are the firmware\'s: SAVED rises, ERROR falls, modes differ',
    CHIRPS.SAVED[1][0] > CHIRPS.SAVED[0][0] && CHIRPS.ERROR[2][0] < CHIRPS.ERROR[0][0] &&
    new Set([CHIRPS.RECORD, CHIRPS.STEP, CHIRPS.CHAIN].map((x) => JSON.stringify(x))).size === 3);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
