// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// The web synth's take recorder (js/recorder.js), in the same scenes as the firmware's (tests/fw/take_test.py), with
// the same expected times: recording starts on the first note, playback to the millisecond, overdub and undo, once,
// a full take, and a take saved as JSON and loaded back. Run: node tests/recorder.test.mjs
import { Recorder, EV, ST, TAKE_MAX } from '../js/recorder.js';

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FAIL  ${name} ${detail}`); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** A recorder on a 1 ms clock, with a script: {t: [fn, ...]}; the sink's notes as [ms, on, note]. */
function scene(script, end, setup) {
  let now = 0;
  const out = [], applied = [], states = [];
  const sink = {
    noteOn: (n) => out.push([now, true, n]), noteOff: (n) => out.push([now, false, n]),
    apply: (e) => applied.push([now, e.type, e.a, e.b]), snapshot: () => ({ patch: 'P' }), restore: () => {},
    state: (r) => states.push([now, r.state, r.events.length, r.len]),
  };
  const r = new Recorder(sink);
  if (setup) setup(r);
  for (now = 0; now <= end; now++) {
    r.run(now);                       // first, as the firmware's main loop
    for (const f of script[now] || []) f(r, now);
  }
  return { r, out, applied, states };
}
const key = (n) => (r, now) => r.input(now, EV.ON, n, 127);
const keyUp = (n) => (r, now) => r.input(now, EV.OFF, n, 0);
const rec = (r, now) => r.rec(now), play = (r, now) => r.play(now), undo = (r, now) => r.undo(now);

{
  const s = scene({
    1000: [rec], 1500: [key(60)], 1750: [keyUp(60)], 2000: [key(64)], 2300: [keyUp(64)], 2500: [rec],
    3600: [rec], 3700: [key(67)], 3800: [keyUp(67)], 3900: [rec], 5210: [undo], 6800: [play],
  }, 7500);
  check('REC arms; recording starts on the first note (no dead air)', same(s.states.slice(0, 2).map((x) => x.slice(0, 2)), [[1000, 'ARMED'], [1500, 'REC']]));
  check('closing the take: 4 events, 1000 ms, looping', same(s.states[2], [2500, 'PLAY', 4, 1000]), JSON.stringify(s.states[2]));
  const pb = s.out.filter(([t]) => t >= 2500 && t < 3600);
  check('playback to the millisecond', same(pb, [[2500, true, 60], [2750, false, 60], [3000, true, 64], [3300, false, 64], [3500, true, 60]]), JSON.stringify(pb));
  const pb2 = s.out.filter(([t]) => t >= 4500 && t < 5000);
  check('the overdub plays on the next pass', pb2.some((x) => same(x, [4700, true, 67])) && pb2.some((x) => same(x, [4800, false, 67])));
  const pb3 = s.out.filter(([t]) => t >= 5500 && t < 6500);
  check('undo takes the overdub away', pb3.every(([, , n]) => n !== 67) && pb3.some((x) => same(x, [5500, true, 60])));
  check('PLAY stops, nothing after', s.r.state === ST.STOP && !s.out.some(([t]) => t > 6800));
}
{
  const s = scene({ 500: [rec], 600: [rec], 1000: [rec], 1200: [key(60)], 1400: [keyUp(60)], 1600: [play],
    1750: [(r) => { r.once = true; }], 2000: [play] }, 4000);
  check('REC while armed cancels', same(s.states.slice(0, 2).map((x) => x[1]), ['ARMED', 'STOP']));
  check('PLAY closes the take and stops', s.states.some((x) => same(x.slice(1), ['STOP', 2, 400])));
  const pb = s.out.filter(([t]) => t >= 1900);
  check('ONCE: one pass, then it stops', same(pb, [[2000, true, 60], [2200, false, 60]]) && same(s.states.at(-1).slice(0, 2), [2400, 'STOP']), JSON.stringify(s.states.at(-1)));
}
{
  const script = { 100: [rec] };
  let t = 200;
  for (let i = 0; i < 1100; i++) { (script[t] ||= []).push(key(40 + (i % 40))); (script[t + 1] ||= []).push(keyUp(40 + (i % 40))); t += 2; }
  const s = scene(script, t + 500);
  check(`a full take stops recording (${TAKE_MAX} events)`, s.r.full && s.r.state === ST.STOP && s.r.events.length >= TAKE_MAX - 10 && s.r.events.length <= TAKE_MAX, s.r.events.length);
}
{
  // save as JSON, load into a fresh recorder: the same events at the same times (notes, CC, edit, bend, a long gap)
  const s = scene({ 1000: [rec], 1500: [key(60)], 1600: [(r, n) => r.input(n, EV.CC, 70, 0)], 1700: [(r, n) => r.input(n, EV.PATCH, 'ab', 0)],
    1800: [(r, n) => r.input(n, EV.BEND, 0, 80)], 1900: [keyUp(60)], 21900: [key(64)], 22000: [keyUp(64)], 22500: [play] }, 22600);
  const json = JSON.parse(JSON.stringify(s.r.toJSON()));
  const s2 = scene({ 100: [play] }, 21099, (r) => r.load(json));
  const notes = s2.out.map(([t, on, n]) => [t - 100, on, n]);
  const other = s2.applied.map(([t, ...x]) => [t - 100, ...x]);
  check('a take saved as JSON and loaded plays the same notes', same(notes, [[0, true, 60], [400, false, 60], [20400, true, 64], [20500, false, 64]]), JSON.stringify(notes));
  check('... and the same CC, patch edit and bend at their milliseconds', same(other, [[100, EV.CC, 70, 0], [200, EV.PATCH, 'ab', 0], [300, EV.BEND, 0, 80]]), JSON.stringify(other));
  check('... and the same length', s2.r.len === 21000);
  let bad = null; try { s2.r.load({ format: 'nope' }); } catch (e) { bad = e; }
  check('a file that is not a take is refused', !!bad);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
