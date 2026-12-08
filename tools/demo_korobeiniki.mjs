// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// GB-1's built-in demo song, the one source of it. Running it writes both copies, so they cannot drift:
//   js/demo.js              the page's (the patterns, the chain and the patch as bytes)
//   firmware/src/gb1_demo.h the FM-1's (the same bytes as const arrays, kept in flash, never in the user's slots)
//   node tools/demo_korobeiniki.mjs           write them
//   node tools/demo_korobeiniki.mjs --check   fail if either is out of step with this file
//
// Melody: Korobeiniki, traditional Russian folk song (1861), public domain.
// Arrangement: original, by Amy (DjRaptorG) for GB-1, GPL-3.0. Not the Tetris arrangement: the harmony, the
// counter-line, the bass, the drums and the B section are written here, for this song.
//
// E minor, 150 BPM, steps are 16ths (16 a bar, 4 bars a pattern). docs/DEMO.md walks through it.
//
//   D1  A, first half   intro: melody alone over a soft pad, bass in half notes, quarter hats
//   D2  A, second half  intro: the counter-line comes in softly, backbeat on 3, a snare roll into the band
//   D3  A, first half   full band: counter-line in thirds, a moving bass, kick-snare groove
//   D4  A, second half  full band, a tom fill into B
//   D5  B, first half   (original) G major: long melody notes, held harmony, a charleston bass, half-time drums
//   D6  B, second half  (original) climbs to G5, half cadence on B7, a snare build
//   D7  A, first half   the melody an octave up, driving kicks
//   D8  A, second half  an octave up, a fill, and the ending: one held E minor hit
//   DEMO chain: D1 D2 D3 D4 D5 D6 D7 D8, once through.
//
// The lane language below: a lane is four bars, a bar is tokens that add up to 16 steps:
//   NOTE:LEN      a note (C4 = 60, sharps only) for LEN steps: held with ties, the last step a rest (LEN >= 3)
//   NOTE:LEN~     held for all LEN steps          NOTE:LEN.   one step, then rests (staccato)
//   ^             in front: an accent (plays at velocity 127)        @V  after: velocity V (else the lane's or drum's)
//   -:LEN         a rest                          K S H T T2 T4   drums on lane 4 (see DRUM below)
import { writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as SQ from '../js/sequencer.js';
import { packChain } from '../js/chain.js';
import { packPatch, normalizePatch } from '../js/engine.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BPM = 150;

// Lane 4 is noise. Its notes are named for DRUM_OF (README "STEP mode"): C KICK, D SNARE, F# NOISE HAT, A TOM, so in
// POLY each plays that factory drum. In AUTHENTIC the demo patch's noise follows the keys, so the same notes are a
// low thump (C2), a mid crack (D5) and a high hiss (F#7); the toms are noise at three heights.
const DRUM = { K: 36, S: 74, H: 102, T: 57, T2: 45, T4: 69 };
const DRUM_VEL = { K: 120, S: 112, H: 58, T: 104, T2: 108, T4: 100 };   // each drum's velocity unless @V says
const NOTE = { C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5, 'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11 };

// The patch the demo sets when it plays (AUTHENTIC: lane n plays channel n with these settings). Its CH1 is on, so
// the keys play a lead over the song. Lane 3 is written an octave above where it sounds (CH3 coarse -12), like the
// factory bass patches.
const BASS_WAVE = [8, 12, 14, 15, 15, 14, 12, 10, 9, 8, 8, 9, 10, 12, 13, 13, 12, 10, 7, 4, 2, 1, 1, 2, 4, 6, 7, 7, 6, 4, 3, 4];
export const PATCH = normalizePatch({
  name: 'KOROBEINIKI', category: 0,
  ch1: { on: 1, duty: 1, vol: 13, envPeriod: 7, pan: 3 },                 // melody: 25 %, a slow fade on long notes
  ch2: { on: 0, duty: 2, vol: 10, envPeriod: 5, pan: 3 },                 // harmony: 50 %, softer, fades sooner
  ch3: { on: 0, level: 1, wave: BASS_WAVE, coarse: -12, pan: 3 },         // bass
  ch4: { on: 0, vol: 13, envPeriod: 1, keyTrack: 1, width7: 0, pan: 3 },  // drums: a short decay, pitch by note
  vib: { depth: 2, rate: 10, delay: 28 },                                  // only notes held past ~0.44 s waver
  porta: 0, arp: { on: 0, speed: 1, notes: [0, 4, 7] }, release: 1, velSens: 1, legato: 1,
});
// POLY: lanes 1 to 3 play these factory library slots (lane 4 is the factory drums)
const POLY_SLOTS = [1, 0, 8];                   // QUARTER LEAD, THIN LEAD, WAVE BASS

// ---------------------------------------------------------------- the song
// chords: Em | B7, Em | C, F#m7b5 | B7, Em  //  Am | D7, G | C, F#m7b5 | B7, Em  (B: G, D/F#, Em, C // Am, D, Em B7, B7)
const MEL_A1 = ['^B4:4 F#4:2 G4:2 A4:4 G4:2 F#4:2', 'E4:4 E4:2 G4:2 B4:4 A4:2 G4:2', 'F#4:6 G4:2 A4:4 B4:4', 'G4:4 E4:4 E4:8'];
const MEL_A2 = ['^A4:6 C5:2 ^E5:4 D5:2 C5:2', 'B4:6 G4:2 B4:4 A4:2 G4:2', 'F#4:4 F#4:2 G4:2 A4:4 B4:4', 'G4:4 E4:4 E4:4 -:4'];
const CTR_A1 = ['G4:4 D4:2 E4:2 F#4:4 E4:2 D#4:2', 'B3:4 C4:2 D4:2 E4:4 C4:4', 'A3:2 C4:2 E4:2 C4:2 D#4:4 F#4:4', 'B3:4 G3:4 B3:2 D4:2 E4:2 F#4:2'];
const CTR_A2 = ['C4:6 E4:2 A4:4 F#4:4', 'D4:6 B3:2 D4:4 E4:4', 'A3:4 C4:2 E4:2 D#4:4 F#4:4', 'B3:4 G3:4 B3:4 -:4'];
const BAS_A1 = ['E3:4 E3:2 G3:2 B2:4 A2:2 F#2:2', 'E3:4 G3:2 E3:2 C3:4 E3:2 G3:2', 'F#3:4 A3:4 B2:4 D#3:2 B2:2', 'E3:4 B2:4 E3:2 F#3:2 G3:2 G#3:2'];
const BAS_A2 = ['A2:4 E3:2 A3:2 D3:4 F#3:2 D3:2', 'G2:4 D3:2 G3:2 C3:4 G3:2 E3:2', 'F#3:4 A3:2 C4:2 B3:4 A3:2 F#3:2', 'E3:4 B2:4 E3:4 -:4'];
const GA = 'K:2 H:2 S:2 H:2 K:2 H:2 S:2 H:1 H:1@40';            // kick 1 and 3, snare 2 and 4, eighth hats
const GB = 'K:2 H:2 S:2 H:1 K:1 K:2 H:2 S:2 H:2';               // the same with a pushed kick
const GC = 'K:2 H:2 S:2 K:2 K:2 H:2 S:2 H:1 K:1';               // final A: more kick
const FILL_SMALL = 'K:2 H:2 S:2 H:2 K:2 S:1 S:1 S:2 H:2';
const up = (bars) => bars.map((b) => b.replace(/([A-G]#?)(\d)/g, (_, n, o) => n + (+o + 1)));

const PATTERNS = [
  { name: 'D1', what: 'A, first half: intro', bpm: BPM, vel: [96, 64, 76], lanes: [
    MEL_A1,
    ['E4:8 D#4:8', 'B3:8 C4:8', 'C4:8 D#4:8', 'B3:8 E4:2 F#4:2 G4:2 A4:2'],
    ['E3:8 B2:8', 'E3:8 C3:8', 'A2:8 B2:8', 'E3:8 E3:4 B2:4'],
    ['H:4@48 H:4@40 H:4@48 H:4@40', 'H:4@48 H:4@40 H:4@48 H:4@40', 'H:4@48 H:4@40 H:4@48 H:4@40', 'K:4@100 H:4@44 K:4@100 H:4@52'],
  ] },
  { name: 'D2', what: 'A, second half: intro', bpm: BPM, vel: [96, 70, 76], lanes: [
    MEL_A2,
    ['C4:8 F#4:8', 'D4:8 E4:8', 'C4:8 D#4:8', 'B3:8 -:4 D#4:2 F#4:2'],
    ['A2:8 D3:8', 'G2:8 C3:8', 'A2:8 B2:8', 'E3:8 -:4 B2:2 D#3:2'],
    ['K:2@104 H:2@44 H:2@56 H:2@44 S:2@96 H:2@44 H:2@56 H:2@44', 'K:2@104 H:2@44 H:2@56 H:2@44 S:2@96 H:2@44 H:2@56 H:2@44',
      'K:2@104 H:2@44 H:2@56 H:2@44 S:2@96 H:2@44 H:2@56 H:2@44',
      'K:2@104 H:2@44 H:2@56 H:2@44 S:1@60 S:1@70 S:1@80 S:1@90 S:1@100 S:1@108 S:1@116 ^S:1'],
  ] },
  { name: 'D3', what: 'A, first half: full band', bpm: BPM, vel: [108, 84, 112], lanes: [
    MEL_A1, CTR_A1, BAS_A1,
    [GA, GB, GA, FILL_SMALL],
  ] },
  { name: 'D4', what: 'A, second half: full band, a fill into B', bpm: BPM, vel: [108, 84, 112], lanes: [
    MEL_A2, CTR_A2, BAS_A2,
    [GA, GB, GA, 'K:2 H:2 S:2 H:2 T4:1@100 T4:1@96 T:1@104 T:1@100 T2:2@112 ^S:2'],
  ] },
  { name: 'D5', what: 'B, first half (original): G major, half-time', bpm: BPM, vel: [104, 80, 110], lanes: [
    ['^D5:6 E5:2 D5:4 B4:4', 'A4:6 B4:2 A4:4 F#4:4', 'G4:4 A4:2 B4:2 E5:4 D5:2 B4:2', 'C5:8 B4:4 A4:4'],
    ['B4:8 G4:8', 'F#4:8 D4:8', 'E4:8 G4:8', 'E4:2 G4:2 A4:2 G4:2 E4:8'],
    ['G2:6 D3:2 G3:4 D3:4', 'F#2:6 D3:2 F#3:4 A3:4', 'E3:6 B2:2 E3:4 G3:4', 'C3:6 G3:2 C4:4 B3:2 A3:2'],
    ['K:2@116 H:2@44 H:2 H:2@44 S:2@110 H:2@44 K:2@100 H:2', 'K:2@116 H:2@44 H:2 H:2@44 S:2@110 H:2@44 K:2@100 H:2',
      'K:2@116 H:2@44 H:2 H:2@44 S:2@110 H:2@44 K:2@100 H:2', 'K:2@116 H:2@44 H:2 H:2@44 S:2@110 S:1@90 S:1@100 T:2@104 T2:2@112'],
  ] },
  { name: 'D6', what: 'B, second half (original): the climb to B7', bpm: BPM, vel: [104, 80, 110], lanes: [
    ['^C5:6 D5:2 C5:4 A4:4', 'D5:6 E5:2 ^F#5:4 D5:4', '^G5:4 F#5:2 E5:2 D#5:4 E5:2 F#5:2', '^F#5:12 -:4'],
    ['E4:8 C4:8', 'F#4:8 A4:8', 'B4:8 A4:4 F#4:4', 'D#4:2 F#4:2 A4:2 B4:2 A4:2 F#4:2 D#4:2 B3:2'],
    ['A2:6 E3:2 A3:4 G3:4', 'D3:6 A3:2 D4:4 C4:4', 'E3:4 E3:2 B2:2 B2:4 B2:2 A2:2', 'B2:2 B2:2 F#3:2 B2:2 A3:2 F#3:2 D#3:2 B2:2'],
    ['K:2@116 H:2@44 H:2 H:2@44 S:2@110 H:2@44 K:2@100 H:2', 'K:2@116 H:2@44 H:2 H:2@44 S:2@110 H:2@44 K:2@100 H:2',
      'K:2@116 H:2@44 H:2 K:2@100 S:2@110 H:2@44 K:2@100 S:2@96',
      'S:2@70 S:2@80 S:2@90 S:2@100 S:1@100 S:1@105 S:1@110 S:1@115 T4:1@110 T:1@114 T2:1@118 ^K:1'],
  ] },
  { name: 'D7', what: 'A, first half: the melody an octave up', bpm: BPM, vel: [112, 88, 112], lanes: [
    up(MEL_A1).map((b, i) => (i === 2 ? '^F#5:6 G5:2 A5:4 ^B5:4' : b)), up(CTR_A1), BAS_A1,
    [GA, GC, GA, FILL_SMALL],
  ] },
  { name: 'D8', what: 'A, second half: an octave up, and the ending', bpm: BPM, vel: [112, 88, 112], lanes: [
    [...up(MEL_A2).slice(0, 3), 'G5:4 E5:4 ^E5:6 -:2'],
    [...up(CTR_A2).slice(0, 3), 'B4:4 G4:4 ^B4:6 -:2'],
    [...BAS_A2.slice(0, 3), 'E3:4 B2:4 ^E3:6 -:2'],
    [GA, GC, 'K:2 H:2 S:2 H:2 S:1 S:1 T4:1 T4:1 T:1 T:1 T2:1 T2:1', 'K:2 H:2 S:2 H:2 ^K:6 -:2'],
  ] },
];
export const CHAIN = { steps: PATTERNS.map((_, i) => ({ slot: 16 + i, rep: 1 })), once: 1, quant: 0 };

// ---------------------------------------------------------------- the language to bytes
function noteOf(name) {
  if (name in DRUM) return DRUM[name];
  const m = /^([A-G]#?)(-?\d)$/.exec(name);
  if (!m) throw new Error(`not a note: ${name}`);
  return 12 * (+m[2] + 1) + NOTE[m[1]];
}

function lane(b, l, bars, vel) {
  if (bars.length !== 4) throw new Error(`lane ${l + 1}: ${bars.length} bars`);
  let s = 0;
  bars.forEach((bar, bi) => {
    const start = s;
    for (const tok of bar.trim().split(/\s+/)) {
      const m = /^(\^?)([^:]+):(\d+)([~.]?)(?:@(\d+))?$/.exec(tok);
      if (!m) throw new Error(`bad token ${tok}`);
      const len = +m[3];
      if (m[2] === '-') { s += len; continue; }
      const note = noteOf(m[2]), v = m[5] ? +m[5] : DRUM_VEL[m[2]] || vel, accent = m[1] ? 1 : 0;
      const held = m[4] === '~' ? len : m[4] === '.' ? 1 : len >= 3 ? len - 1 : len;
      for (let k = 0; k < held; k++) SQ.setStep(b, l, s + k, { note, vel: v, accent: k ? 0 : accent, tie: k ? 1 : 0 });
      s += len;
    }
    if (s - start !== 16) throw new Error(`lane ${l + 1} bar ${bi + 1}: ${s - start} steps, not 16 (${bar})`);
  });
}

export function buildPattern(p) {
  const b = SQ.newPattern();
  SQ.setLength(b, 64); SQ.setTempo(b, p.bpm); SQ.setSwing(b, 50);
  POLY_SLOTS.forEach((s, l) => SQ.setLaneSlot(b, l, s));
  p.lanes.forEach((bars, l) => lane(b, l, bars, p.vel[l]));
  const why = SQ.checkPattern(SQ.sealPattern(b));
  if (why) throw new Error(`${p.name}: ${why}`);
  return b;
}

// ---------------------------------------------------------------- the two copies
const HEAD = `Melody: Korobeiniki, traditional Russian folk song (1861), public domain.
Arrangement: original, by Amy (DjRaptorG) for GB-1, GPL-3.0. Not the Tetris arrangement.
Written by tools/demo_korobeiniki.mjs: edit that, not this file.`;

function outputs() {
  const pats = PATTERNS.map(buildPattern), chain = packChain(CHAIN), patch = packPatch(PATCH);
  const hex = (b) => SQ.toHex(b);
  const js = `// SPDX-License-Identifier: GPL-3.0-only
// GB-1's demo song (README "The demo song", docs/DEMO.md).
${HEAD.split('\n').map((l) => '// ' + l).join('\n')}
// The bytes are the 528-byte pattern frame, the 44-byte chain frame and the 64-byte patch frame, the same as the
// FM-1's firmware/src/gb1_demo.h.
import { fromHex } from './sequencer.js';
import { unpackChain } from './chain.js';
import { unpackPatch } from './engine.js';

export const DEMO_NAMES = ${JSON.stringify(PATTERNS.map((p) => p.name))};
export const DEMO_WHAT = ${JSON.stringify(PATTERNS.map((p) => p.what), null, 2).replace(/\n\s*/g, ' ')};
export const DEMO_PATTERNS = [
${pats.map((b) => `  '${hex(b)}',`).join('\n')}
];
export const DEMO_CHAIN = '${hex(chain)}';
export const DEMO_PATCH = '${hex(patch)}';

/** Demo pattern d (0..7) as bytes: a fresh copy each time, so the demo itself never changes. */
export const demoPattern = (d) => fromHex(DEMO_PATTERNS[d]);
export const demoChain = () => unpackChain(fromHex(DEMO_CHAIN));
export const demoPatch = () => unpackPatch(fromHex(DEMO_PATCH));

/**
 * COPY DEMO TO SLOT: demo pattern d into the user's pattern slot n (1..8), asking first when n holds one (the
 * same two presses as SAVE: confirm is a Confirm from js/recorder.js). store: {has(n), put(n, bytes)}.
 * 'ask' (press again within 3 s), 'copied', 'failed', or 'readonly' (n is not a user slot: the demo stays as it is).
 */
export function copyDemoToSlot(d, n, store, confirm, now) {
  if (!(n >= 1 && n <= 8) || !(d >= 0 && d < DEMO_PATTERNS.length)) return 'readonly';
  if (store.has(n) && !confirm.ask('demo-copy', n, now)) return 'ask';
  try { store.put(n, demoPattern(d)); return 'copied'; } catch (e) { return 'failed'; }
}
`;
  const carr = (b) => {
    const lines = [];
    for (let i = 0; i < b.length; i += 24) lines.push('    ' + [...b.subarray(i, i + 24)].map((x) => `0x${x.toString(16).padStart(2, '0')}`).join(', ') + ',');
    return lines.join('\n');
  };
  const h = `/* SPDX-License-Identifier: GPL-3.0-only */
/* GB-1's demo song (README.md "The demo song", docs/DEMO.md), kept in flash (const), never in the user's slots.
${HEAD.split('\n').map((l) => ' * ' + l).join('\n')}
 * The same bytes as js/demo.js: 8 patterns (528-byte frames), the chain (44 bytes), the patch (64 bytes). */
#define DEMO_N ${pats.length}u
static const uint8_t DEMO_PAT[${pats.length}][528] = {
${pats.map((b, i) => `  { /* ${PATTERNS[i].name}: ${PATTERNS[i].what} */\n${carr(b)}\n  },`).join('\n')}
};
static const uint8_t DEMO_CHAIN[44] = {
${carr(chain)}
};
static const uint8_t DEMO_PATCH[64] = {
${carr(patch)}
};
`;
  return { 'js/demo.js': js, 'firmware/src/gb1_demo.h': h };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = outputs(), check = process.argv.includes('--check');
  let bad = 0;
  for (const [f, text] of Object.entries(out)) {
    const p = join(ROOT, f);
    if (check) {
      let cur = '';
      try { cur = readFileSync(p, 'utf8'); } catch (e) { /* missing */ }
      if (cur !== text) { console.error(`${f} is out of step with tools/demo_korobeiniki.mjs: run it`); bad++; }
    } else { writeFileSync(p, text); console.log(`wrote ${f}`); }
  }
  if (bad) process.exit(1);
  if (check) console.log('demo: js/demo.js and firmware/src/gb1_demo.h match tools/demo_korobeiniki.mjs');
}
