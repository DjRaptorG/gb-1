// GB-1 UI: audio bootstrap, patch browser + editor, keyboards, WebMIDI, library.
import { normalizePatch, packPatch, unpackPatch, WAVE_PRESETS, CATEGORIES, TICK_HZ } from './engine.js';
import { FACTORY } from './patches.js';
import { Recorder, EV, ST } from './recorder.js';

const $ = (id) => document.getElementById(id);
const clone = (o) => JSON.parse(JSON.stringify(o));
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const noteName = (n) => NOTE_NAMES[n % 12] + (Math.floor(n / 12) - 1);
const FRAME_MS = 1000 / TICK_HZ;

// ------------------------------------------------------------------ state
const state = {
  mode: 'authentic', voices: 6, grit: true, master: 7, bendRange: 2,
  octave: 3, // on-screen + computer keyboard base note = 12 * (octave + 1)
  sel: { bank: 'F', i: 0 },
  patch: clone(FACTORY[0]),
  dirty: false,
  tab: 'ch1',
  user: [],
};

function store(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* storage unavailable */ } }
function load(key, dflt) { try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : dflt; } catch (e) { return dflt; } }

state.user = (load('gb1.user', []) || []).map(normalizePatch);
Object.assign(state, (() => {
  const s = load('gb1.settings', {}) || {};
  const o = {};
  if (s.mode === 'poly' || s.mode === 'authentic') o.mode = s.mode;
  if ([2, 3, 4, 6, 8].includes(s.voices)) o.voices = s.voices;
  if (typeof s.grit === 'boolean') o.grit = s.grit;
  if (Number.isInteger(s.octave) && s.octave >= 0 && s.octave <= 7) o.octave = s.octave;
  if (Number.isInteger(s.master) && s.master >= 0 && s.master <= 7) o.master = s.master;
  return o;
})());
const saveSettings = () => store('gb1.settings', { mode: state.mode, voices: state.voices, grit: state.grit, octave: state.octave, master: state.master });

// ------------------------------------------------------------------ audio
let ctx = null, node = null;
const pending = [];
function post(msg) { if (node) node.port.postMessage(msg); else pending.push(msg); }
function pushAllSettings() {
  post({ type: 'mode', mode: state.mode, voices: state.voices });
  post({ type: 'grit', on: state.grit });
  post({ type: 'master', value: state.master });
  post({ type: 'bendRange', value: state.bendRange });
  post({ type: 'patch', patch: state.patch });
}

async function startAudio() {
  if (ctx) { if (ctx.state !== 'running') await ctx.resume(); return; }
  ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  await ctx.audioWorklet.addModule(new URL('./worklet.js', import.meta.url));
  node = new AudioWorkletNode(ctx, 'gb1-processor', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
  node.connect(ctx.destination);
  node.port.onmessage = (e) => {
    if (e.data.type !== 'viz') return;
    const d = e.data;
    if (window.gb1) window.gb1.lastViz = { meters: d.meters, voices: d.voices, peak: d.scope.reduce((m, x) => Math.max(m, Math.abs(x)), 0) };
    onViz(d);
  };
  pushAllSettings();
  pending.length = 0;
  if (ctx.state !== 'running') await ctx.resume();
  $('led').classList.add('on');
  $('start').hidden = true;
}

// ------------------------------------------------------------------ notes
const down = new Map(); // source key -> note
function noteOn(note, vel = 100, src = 'api') {
  if (note < 0 || note > 127) return;
  if (!ctx) startAudio();
  recorder.input(nowMs(), EV.ON, note, vel);
  post({ type: 'noteOn', note, vel });
  down.set(src + ':' + note, note);
  setKeyLit(note, true);
}
function noteOff(note, src = 'api') {
  recorder.input(nowMs(), EV.OFF, note, 0);
  post({ type: 'noteOff', note });
  down.delete(src + ':' + note);
  if (![...down.values()].includes(note)) setKeyLit(note, false);
}
function allOff() { post({ type: 'allOff' }); down.clear(); document.querySelectorAll('.key.down').forEach((k) => k.classList.remove('down')); }

// ------------------------------------------------------------------ patches
const bankList = () => [
  ...FACTORY.map((p, i) => ({ bank: 'F', i, p })),
  ...state.user.map((p, i) => ({ bank: 'U', i, p })),
];
function selectPatch(bank, i) {
  const src = bank === 'U' ? state.user : FACTORY;
  if (!src[i]) return;
  state.sel = { bank, i };
  state.patch = clone(src[i]);
  state.dirty = false;
  post({ type: 'patch', patch: state.patch });
  refreshAll();
}
function userSelectPatch(bank, i) {           // a patch picked live: in the take too
  recorder.input(nowMs(), EV.SLOT, bank + i, 0);
  selectPatch(bank, i);
}
function stepPatch(d) {
  const list = bankList();
  let k = list.findIndex((x) => x.bank === state.sel.bank && x.i === state.sel.i);
  k = (k + d + list.length) % list.length;
  userSelectPatch(list[k].bank, list[k].i);
}
const toHex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h) => Uint8Array.from(String(h).match(/../g) || [], (x) => parseInt(x, 16));
function patchChanged(rerender = false, log = true) {
  state.patch = normalizePatch(state.patch);
  if (log) recorder.input(nowMs(), EV.PATCH, toHex(packPatch(state.patch)), 0);
  state.dirty = true;
  post({ type: 'patch', patch: state.patch });
  refreshHeader();
  if (rerender) renderEditor();
}

function fillPatchSelect() {
  const sel = $('patchSelect');
  sel.innerHTML = '';
  const groups = [['FACTORY', 'F', FACTORY], ['USER', 'U', state.user]];
  for (const [label, bank, arr] of groups) {
    if (!arr.length) continue;
    const g = document.createElement('optgroup');
    g.label = label;
    arr.forEach((p, i) => {
      const o = document.createElement('option');
      o.value = bank + i;
      o.textContent = `${bank}${String(i + 1).padStart(2, '0')} ${p.name} (${CATEGORIES[p.category] || 'misc'})`;
      g.appendChild(o);
    });
    sel.appendChild(g);
  }
  sel.value = state.sel.bank + state.sel.i;
}

function refreshHeader() {
  $('lcdNum').textContent = state.sel.bank + String(state.sel.i + 1).padStart(2, '0');
  $('lcdName').textContent = state.patch.name + (state.dirty ? '*' : '');
  $('lcdMode').textContent = state.mode === 'poly' ? `POLY${state.voices}` : 'AUTH';
  $('lcdInfo').textContent = `OCT ${state.octave}  ${noteName(baseNote())}`;
  $('patchName').value = state.patch.name;
  $('patchHex').textContent = [...packPatch(state.patch)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
  document.querySelectorAll('#tabs button').forEach((b) => {
    const t = b.dataset.tab;
    b.classList.toggle('on', t === state.tab);
    b.classList.toggle('lit', t !== 'mod' && !!state.patch[t]?.on);
  });
}
function refreshAll() { fillPatchSelect(); refreshHeader(); renderEditor(); renderKeyboard(); }

// ------------------------------------------------------------------ editor schema
const ms = (f) => `${Math.round(f * FRAME_MS)}ms`;
const PAN = ['MUTE', 'R', 'L', 'L+R'];
const fmt = {
  env: (v) => (v === 0 ? 'HOLD' : `${Math.round((v * 1000) / 64)}ms/step`),
  sweep: (v) => (v === 0 ? 'OFF' : `${Math.round((v * 1000) / 128)}ms`),
  len: (v) => (v === 0 ? 'OFF' : `${Math.round((v * 1000) / 256)}ms`),
  frames: (v) => (v === 0 ? '0' : ms(v)),
  semi: (v) => `${v > 0 ? '+' : ''}${v} st`,
  cents: (v) => `${v > 0 ? '+' : ''}${v} c`,
  fixed: (v) => (v === 0 ? 'KEYS' : noteName(v)),
  depth: (v) => (v === 0 ? 'OFF' : `${(v / 8).toFixed(2)} st`),
  rate: (v) => `${(v / 2).toFixed(1)} Hz`,
  rel: (v) => (v === 0 ? 'CUT' : `${Math.round((v * 1000) / 64)}ms/step`),
  arpSpeed: (v) => `${v}f (${(TICK_HZ / v).toFixed(0)} Hz)`,
  num: (v) => String(v),
};
const R = (path, label, min, max, f = fmt.num) => ({ t: 'range', path, label, min, max, f });
const S = (path, label, opts) => ({ t: 'seg', path, label, opts });
const tone = (wave) => [
  S('pan', 'PAN (NR51)', PAN),
  R('length', 'LENGTH', 0, wave ? 255 : 64, fmt.len),
  R('coarse', 'COARSE', -24, 24, fmt.semi),
  R('fine', 'FINE', -50, 50, fmt.cents),
  R('delay', 'DELAY', 0, 64, fmt.frames),
  R('fixed', 'FIXED NOTE', 0, 127, fmt.fixed),
];
const env = [S('envUp', 'ENV DIR', ['DOWN', 'UP']), R('vol', 'VOLUME', 0, 15), R('envPeriod', 'ENV PERIOD', 0, 7, fmt.env)];
const SCHEMA = {
  ch1: [S('on', 'CH1', ['OFF', 'ON']), S('duty', 'DUTY', ['12.5%', '25%', '50%', '75%']), ...env,
    R('sweepPeriod', 'SWEEP TIME', 0, 7, fmt.sweep), S('sweepNeg', 'SWEEP DIR', ['UP', 'DOWN']), R('sweepShift', 'SWEEP SHIFT', 0, 7), ...tone(false)],
  ch2: [S('on', 'CH2', ['OFF', 'ON']), S('duty', 'DUTY', ['12.5%', '25%', '50%', '75%']), ...env, ...tone(false)],
  ch3: [S('on', 'CH3', ['OFF', 'ON']), S('level', 'OUTPUT LEVEL', ['MUTE', '100%', '50%', '25%']), ...tone(true)],
  ch4: [S('on', 'CH4', ['OFF', 'ON']), ...env, R('shift', 'CLOCK SHIFT', 0, 15),
    S('divisor', 'DIVISOR', ['8', '16', '32', '48', '64', '80', '96', '112']),
    S('width7', 'LFSR WIDTH', ['15-BIT', '7-BIT']), S('keyTrack', 'KEY TRACK', ['OFF', 'ON']),
    S('pan', 'PAN (NR51)', PAN), R('length', 'LENGTH', 0, 64, fmt.len), R('delay', 'DELAY', 0, 64, fmt.frames)],
  mod: [R('vib.depth', 'VIBRATO DEPTH', 0, 15, fmt.depth), R('vib.rate', 'VIBRATO RATE', 0, 15, fmt.rate), R('vib.delay', 'VIBRATO DELAY', 0, 128, fmt.frames),
    R('porta', 'PORTAMENTO', 0, 64, fmt.frames), S('arp.on', 'ARPEGGIO', ['OFF', 'ON']), R('arp.speed', 'ARP SPEED', 1, 15, fmt.arpSpeed),
    { t: 'text', path: 'arp.notes', label: 'ARP NOTES (up to 4, semitones)' },
    R('release', 'RELEASE', 0, 7, fmt.rel), S('velSens', 'VELOCITY', ['OFF', 'ON']), S('legato', 'MONO LEGATO', ['OFF', 'ON']),
    { t: 'text', path: 'category', label: 'CATEGORY', opts: CATEGORIES }],
};

function getPath(path) { return path.split('.').reduce((o, k) => o[k], state.tab === 'mod' ? state.patch : state.patch[state.tab]); }
function setPath(path, v) {
  const keys = path.split('.'), last = keys.pop();
  const o = keys.reduce((o2, k) => o2[k], state.tab === 'mod' ? state.patch : state.patch[state.tab]);
  o[last] = v;
}

function renderEditor() {
  const body = $('editorBody');
  body.innerHTML = '';
  const grid = document.createElement('div');
  grid.className = 'fields';
  for (const f of SCHEMA[state.tab]) {
    const el = document.createElement('div');
    el.className = 'field';
    const lab = document.createElement('div');
    lab.className = 'lab';
    const val = document.createElement('b');
    lab.append(f.label, val);
    el.appendChild(lab);
    const cur = getPath(f.path);
    if (f.t === 'range') {
      const r = document.createElement('input');
      Object.assign(r, { type: 'range', min: f.min, max: f.max, step: 1, value: cur });
      r.setAttribute('aria-label', f.label);
      val.textContent = f.f(cur);
      r.addEventListener('input', () => { const v = +r.value; setPath(f.path, v); val.textContent = f.f(v); patchChanged(); });
      el.appendChild(r);
    } else if (f.t === 'seg') {
      const seg = document.createElement('div');
      seg.className = 'seg';
      seg.setAttribute('role', 'group');
      seg.setAttribute('aria-label', f.label);
      f.opts.forEach((o, i) => {
        const b = document.createElement('button');
        b.textContent = o;
        b.className = i === cur ? 'on' : '';
        b.addEventListener('click', () => { setPath(f.path, i); patchChanged(true); });
        seg.appendChild(b);
      });
      el.appendChild(seg);
      if (f.opts.length > 4) el.classList.add('wide');
    } else if (f.path === 'category') {
      const s = document.createElement('select');
      f.opts.forEach((o, i) => { const op = document.createElement('option'); op.value = i; op.textContent = o.toUpperCase(); s.appendChild(op); });
      s.value = state.patch.category;
      s.addEventListener('change', () => { state.patch.category = +s.value; patchChanged(); });
      el.appendChild(s);
    } else {
      const t = document.createElement('input');
      t.type = 'text';
      t.value = cur.join(',');
      t.setAttribute('aria-label', f.label);
      t.addEventListener('change', () => {
        const arr = t.value.split(/[\s,]+/).filter(Boolean).map(Number).filter((x) => Number.isFinite(x)).slice(0, 4);
        setPath(f.path, arr.length ? arr : [0]);
        patchChanged(true);
      });
      el.appendChild(t);
      el.classList.add('wide');
    }
    grid.appendChild(el);
  }
  body.appendChild(grid);
  $('waveEditor').hidden = state.tab !== 'ch3';
  if (state.tab === 'ch3') drawWave();
  refreshHeader();
}

// ------------------------------------------------------------------ wave drawer
const waveCanvas = $('waveCanvas');
function drawWave() {
  const c = waveCanvas.getContext('2d'), W = waveCanvas.width, H = waveCanvas.height;
  const css = getComputedStyle(document.documentElement);
  c.fillStyle = css.getPropertyValue('--lcd3'); c.fillRect(0, 0, W, H);
  c.strokeStyle = css.getPropertyValue('--lcd2'); c.lineWidth = 1;
  for (let i = 0; i <= 32; i++) { c.beginPath(); c.moveTo((i * W) / 32, 0); c.lineTo((i * W) / 32, H); c.stroke(); }
  for (let j = 0; j <= 16; j++) { c.beginPath(); c.moveTo(0, (j * H) / 16); c.lineTo(W, (j * H) / 16); c.stroke(); }
  const w = state.patch.ch3.wave, cw = W / 32, ch = H / 16;
  for (let i = 0; i < 32; i++) {
    c.fillStyle = css.getPropertyValue('--lcd1');
    c.fillRect(i * cw + 1, H - (w[i] + 1) * ch, cw - 2, (w[i] + 1) * ch);
    c.fillStyle = css.getPropertyValue('--lcd0');
    c.fillRect(i * cw + 1, H - (w[i] + 1) * ch, cw - 2, ch);
  }
}
let waveDrawing = false;
function waveAt(e) {
  const r = waveCanvas.getBoundingClientRect();
  const i = Math.max(0, Math.min(31, Math.floor(((e.clientX - r.left) / r.width) * 32)));
  const v = Math.max(0, Math.min(15, 15 - Math.floor(((e.clientY - r.top) / r.height) * 16)));
  if (state.patch.ch3.wave[i] !== v) { state.patch.ch3.wave[i] = v; drawWave(); patchChanged(); }
}
waveCanvas.addEventListener('pointerdown', (e) => { waveDrawing = true; waveCanvas.setPointerCapture(e.pointerId); waveAt(e); });
waveCanvas.addEventListener('pointermove', (e) => { if (waveDrawing) waveAt(e); });
waveCanvas.addEventListener('pointerup', () => { waveDrawing = false; });
waveCanvas.addEventListener('pointercancel', () => { waveDrawing = false; });
{
  const presets = { SINE: WAVE_PRESETS.sine, TRI: WAVE_PRESETS.triangle, SAW: WAVE_PRESETS.saw, SQUARE: WAVE_PRESETS.square, 'PULSE 25': WAVE_PRESETS.pulse25 };
  const box = $('wavePresets');
  const add = (label, fn) => { const b = document.createElement('button'); b.className = 'pill'; b.textContent = label; b.addEventListener('click', fn); box.appendChild(b); };
  for (const [k, w] of Object.entries(presets)) add(k, () => { state.patch.ch3.wave = w.slice(); drawWave(); patchChanged(); });
  add('RANDOM', () => { state.patch.ch3.wave = Array.from({ length: 32 }, () => (Math.random() * 16) | 0); drawWave(); patchChanged(); });
  add('SMOOTH', () => {
    const w = state.patch.ch3.wave;
    state.patch.ch3.wave = w.map((v, i) => Math.round((w[(i + 31) % 32] + 2 * v + w[(i + 1) % 32]) / 4));
    drawWave(); patchChanged();
  });
}

// ------------------------------------------------------------------ scope + meters
const scope = $('scope');
function onViz({ scope: s, meters }) {
  const c = scope.getContext('2d'), W = scope.width, H = scope.height;
  const css = getComputedStyle(document.documentElement);
  c.fillStyle = css.getPropertyValue('--lcd2'); c.fillRect(0, 0, W, H);
  let t = 0;
  for (let i = 1; i < 512; i++) if (s[i - 1] < 0 && s[i] >= 0) { t = i; break; }
  let peak = 0.05;
  for (let i = 0; i < 1024; i++) peak = Math.max(peak, Math.abs(s[i]));
  const g = Math.min(4, 0.9 / peak);
  c.strokeStyle = css.getPropertyValue('--lcd0'); c.lineWidth = 3; c.beginPath();
  for (let x = 0; x < 512; x++) {
    const y = H / 2 - s[t + x] * g * (H / 2);
    if (x === 0) c.moveTo(0, y); else c.lineTo((x * W) / 511, y);
  }
  c.stroke();
  document.querySelectorAll('#meters .meter i').forEach((el, k) => el.style.setProperty('--lv', meters[k].toFixed(3)));
}

// ------------------------------------------------------------------ on-screen keyboard
const kb = $('keyboard');
const baseNote = () => 12 * (state.octave + 1);
function setKeyLit(note, on) { const k = kb.querySelector(`[data-note="${note}"]`); if (k) k.classList.toggle('down', on); }
function renderKeyboard() {
  kb.innerHTML = '';
  const base = baseNote(), whites = [];
  for (let n = base; n <= base + 24; n++) if (![1, 3, 6, 8, 10].includes(n % 12)) whites.push(n);
  const ww = 100 / whites.length;
  whites.forEach((n, i) => {
    const k = document.createElement('div');
    k.className = 'key white'; k.dataset.note = n;
    k.style.left = `${i * ww}%`; k.style.width = `${ww}%`;
    if (n % 12 === 0) { const l = document.createElement('span'); l.className = 'lbl'; l.textContent = noteName(n); k.appendChild(l); }
    kb.appendChild(k);
    if ([0, 2, 5, 7, 9].includes(n % 12) && n + 1 <= base + 24) {
      const b = document.createElement('div');
      b.className = 'key black'; b.dataset.note = n + 1;
      b.style.left = `${(i + 0.68) * ww}%`; b.style.width = `${ww * 0.64}%`;
      kb.appendChild(b);
    }
  });
  for (const n of down.values()) setKeyLit(n, true);
}
const ptrNote = new Map();
function keyFromPoint(x, y) { const el = document.elementFromPoint(x, y); return el && el.classList && el.classList.contains('key') ? el : null; }
function velFromPoint(el, y) { const r = el.getBoundingClientRect(); return Math.round(40 + 87 * Math.max(0, Math.min(1, (y - r.top) / r.height))); }
kb.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  if (!ctx) startAudio();
  const k = keyFromPoint(e.clientX, e.clientY); if (!k) return;
  const n = +k.dataset.note;
  ptrNote.set(e.pointerId, n);
  noteOn(n, velFromPoint(k, e.clientY), 'ptr' + e.pointerId);
});
kb.addEventListener('pointermove', (e) => {
  if (!ptrNote.has(e.pointerId)) return;
  const k = keyFromPoint(e.clientX, e.clientY); if (!k) return;
  const n = +k.dataset.note, old = ptrNote.get(e.pointerId);
  if (n !== old) { noteOff(old, 'ptr' + e.pointerId); ptrNote.set(e.pointerId, n); noteOn(n, velFromPoint(k, e.clientY), 'ptr' + e.pointerId); }
});
const ptrEnd = (e) => { if (ptrNote.has(e.pointerId)) { noteOff(ptrNote.get(e.pointerId), 'ptr' + e.pointerId); ptrNote.delete(e.pointerId); } };
window.addEventListener('pointerup', ptrEnd);
window.addEventListener('pointercancel', ptrEnd);

// ------------------------------------------------------------------ computer keyboard
const LOWER = ['z', 's', 'x', 'd', 'c', 'v', 'g', 'b', 'h', 'n', 'j', 'm', ',', 'l', '.', ';', '/'];
const UPPER = ['q', '2', 'w', '3', 'e', 'r', '5', 't', '6', 'y', '7', 'u', 'i', '9', 'o', '0', 'p'];
const keyNote = (key) => {
  let i = LOWER.indexOf(key); if (i >= 0) return baseNote() + i;
  i = UPPER.indexOf(key); if (i >= 0) return baseNote() + 12 + i;
  return -1;
};
const typing = (e) => ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName) && e.target.type !== 'range' && e.target.type !== 'checkbox';
window.addEventListener('keydown', (e) => {
  if (typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === '-' || k === 'arrowleft') { setOctave(state.octave - 1); e.preventDefault(); return; }
  if (k === '=' || k === 'arrowright') { setOctave(state.octave + 1); e.preventDefault(); return; }
  if (k === 'arrowup') { stepPatch(-1); e.preventDefault(); return; }
  if (k === 'arrowdown') { stepPatch(1); e.preventDefault(); return; }
  if (k === 'escape') { allOff(); return; }
  if (e.repeat) return;
  const n = keyNote(k);
  if (n >= 0) { noteOn(n, 100, 'kb' + k); e.preventDefault(); }
});
window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  for (const [src, n] of [...down.entries()]) if (src.startsWith('kb' + k + ':')) noteOff(n, 'kb' + k);
});
window.addEventListener('blur', () => { for (const [src, n] of [...down.entries()]) if (src.startsWith('kb')) noteOff(n, src.split(':')[0]); });
function setOctave(o) {
  const nv = Math.max(0, Math.min(7, o));
  if (nv === state.octave) return;
  state.octave = nv; saveSettings(); renderKeyboard(); refreshHeader();
}

// ------------------------------------------------------------------ MIDI
// CC map (documented in README.md). Each entry: [label, apply(value 0..127)].
const cc = (fn) => fn;
export const CC_MAP = {
  1: ['Mod wheel: vibrato', cc((v) => post({ type: 'mod', value: v / 127 }))],
  5: ['Portamento time', cc((v) => { state.patch.porta = v >> 1; })],
  7: ['Master volume (NR50)', cc((v) => { state.master = v >> 4; $('master').value = state.master; post({ type: 'master', value: state.master }); })],
  10: ['Pan all channels', cc((v) => { const p = v < 43 ? 2 : v > 84 ? 1 : 3; for (const k of ['ch1', 'ch2', 'ch3', 'ch4']) state.patch[k].pan = p; })],
  64: ['Sustain pedal', cc((v) => post({ type: 'sustain', on: v >= 64 }))],
  70: ['CH1 duty', cc((v) => { state.patch.ch1.duty = v >> 5; })],
  71: ['CH2 duty', cc((v) => { state.patch.ch2.duty = v >> 5; })],
  72: ['Release', cc((v) => { state.patch.release = v >> 4; })],
  73: ['Envelope initial volume CH1/2/4', cc((v) => { for (const k of ['ch1', 'ch2', 'ch4']) state.patch[k].vol = v >> 3; })],
  74: ['Envelope period CH1/2/4', cc((v) => { for (const k of ['ch1', 'ch2', 'ch4']) state.patch[k].envPeriod = v >> 4; })],
  75: ['CH1 sweep shift', cc((v) => { state.patch.ch1.sweepShift = v >> 4; })],
  76: ['CH1 sweep time', cc((v) => { state.patch.ch1.sweepPeriod = v >> 4; })],
  77: ['Vibrato depth', cc((v) => { state.patch.vib.depth = v >> 3; })],
  78: ['Vibrato rate', cc((v) => { state.patch.vib.rate = v >> 3; })],
  79: ['Arp speed', cc((v) => { state.patch.arp.speed = 1 + (v >> 3) > 15 ? 15 : 1 + (v >> 3); })],
  80: ['Arp on/off', cc((v) => { state.patch.arp.on = v >= 64 ? 1 : 0; })],
  81: ['CH3 output level', cc((v) => { state.patch.ch3.level = v >> 5; })],
  82: ['CH4 clock shift', cc((v) => { state.patch.ch4.shift = v >> 3; })],
  83: ['CH4 7-bit LFSR', cc((v) => { state.patch.ch4.width7 = v >= 64 ? 1 : 0; })],
  84: ['CH2 fine detune', cc((v) => { state.patch.ch2.fine = Math.round(((v - 64) * 50) / 64); })],
  120: ['All sound off', cc(() => allOff())],
  123: ['All notes off', cc(() => allOff())],
};
const PATCH_CCS = new Set([5, 10, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84]);
let midiAccess = null, rpn = [127, 127], editorRefreshQueued = false;
function onMidi(e) {
  const [st, d1 = 0, d2 = 0] = e.data;
  const type = st & 0xf0;
  if (st === 0xbf && DEVICE_CCS.has(d1)) { deviceCC(d1, d2); return; }   // the FM-1 talking to the page
  if (type === 0x90 && d2 > 0) noteOn(d1, d2, 'midi');
  else if (type === 0x80 || (type === 0x90 && d2 === 0)) noteOff(d1, 'midi');
  else if (type === 0xe0) { recorder.input(nowMs(), EV.BEND, d1, d2); post({ type: 'bend', value: (((d2 << 7) | d1) - 8192) / 8192 }); }
  else if (type === 0xc0) { const list = bankList(); if (list[d1]) userSelectPatch(list[d1].bank, list[d1].i); }
  else if (type === 0xb0) {
    if (d1 === 101) rpn[0] = d2; else if (d1 === 100) rpn[1] = d2;
    else if (d1 === 6 && rpn[0] === 0 && rpn[1] === 0) { state.bendRange = Math.min(24, d2); $('bendRange').value = String(state.bendRange); post({ type: 'bendRange', value: state.bendRange }); }
    else if (CC_MAP[d1]) {
      if (PATCH_CCS.has(d1) || d1 === 1 || d1 === 64) recorder.input(nowMs(), EV.CC, d1, d2);
      applyCC(d1, d2);
    }
  }
}
function applyCC(d1, d2) {                      // live and from a take
  CC_MAP[d1][1](d2);
  if (PATCH_CCS.has(d1)) { patchChanged(false, false); queueEditor(); }
}
function queueEditor() {
  if (!editorRefreshQueued) { editorRefreshQueued = true; requestAnimationFrame(() => { editorRefreshQueued = false; renderEditor(); }); }
}
// The FM-1 as a controller: a port named like an FM-1 is picked as MIDI IN by itself. Its keys and knobs (CCs on
// channel 1) play and edit this page; on channel 16 it says when its patch changed (3C), and the page reads that patch
// (5D -> 37 + 64 bytes), so every edit made on the FM-1 shows here. README "Playing the web synth from the FM-1".
const FM1_RE = /fm-1|gb-1/i;
const DEVICE_CCS = new Set([0x1b, 0x1c, 0x1d, 0x1e, 0x28, 0x30, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x3c, 0x3d, 0x3e, 0x3f, 0x4c, 0x4d, 0x56, 0x57, 0x6e]);
let fm1Out = null, autoPicked = false, devRx = null, devAsked = 0;
function fm1Send(d1, d2) { if (fm1Out) try { fm1Out.send([0xbf, d1, d2 & 0x7f]); } catch (e) { /* unplugged */ } }
function fm1Msg(t) { $('fm1Msg').textContent = t; }
function deviceCC(d1, d2) {
  if (d1 === 0x3c || d1 === 0x28) {           // the FM-1's patch changed: read it (at most every 100 ms)
    const t = nowMs();
    if (t - devAsked > 100) { devAsked = t; fm1Send(0x5d, 0); }
  } else if (d1 === 0x37 || d1 === 0x30) devRx = { slot: d2, bytes: [], lo: 0, sum: 0, live: d1 === 0x37 };
  else if (devRx && d1 === 0x32) devRx.lo = d2;
  else if (devRx && d1 === 0x33) devRx.bytes.push(devRx.lo | (d2 << 7));
  else if (devRx && d1 === 0x34) devRx.sum = d2;
  else if (devRx && d1 === 0x35) {
    const r = devRx; devRx = null;
    const sum = r.bytes.reduce((a, b) => a + b, 0) & 0x3fff;
    if (r.bytes.length !== 64 || (r.sum | (d2 << 7)) !== sum) { fm1Msg('A patch from the FM-1 arrived damaged; ignored.'); return; }
    if (r.live) {
      state.patch = unpackPatch(Uint8Array.from(r.bytes));
      patchChanged(true, true);                 // (an edit on the FM-1: in a take as a patch event)
      fm1Msg(`Following the FM-1: ${state.patch.name.trim()} (FM-1 slot ${r.slot + 1}).`);
    }
  } else if (d1 === 0x56 || d1 === 0x3e) fm1Msg(`The FM-1 took the patch (slot ${d2 + 1}).`);
  else if (d1 === 0x57 || d1 === 0x3f) fm1Msg(`The FM-1 refused the patch (slot ${d2 + 1}).`);
  else if (d1 === 0x4d) fm1Msg(d2 ? `The FM-1 could not keep its library (error ${d2}).` : 'Kept in the FM-1\'s flash.');
}
async function fm1SendFrame(begin, slot) {
  if (!fm1Out) return;
  const b = [...packPatch(state.patch)], sum = b.reduce((a, x) => a + x, 0) & 0x3fff;
  fm1Send(begin, slot);
  for (let i = 0; i < b.length; i++) {
    fm1Send(0x52, b[i] & 0x7f); fm1Send(0x53, b[i] >> 7);
    if (i % 16 === 15) await new Promise((r) => setTimeout(r, 5));   // (the FM-1's USB queue holds 64)
  }
  fm1Send(0x54, sum & 0x7f); fm1Send(0x55, sum >> 7);
}
function bindMidiInputs() {
  if (!midiAccess) return;
  const sel = $('midiIn');
  let want = sel.value;
  const inputs = [...midiAccess.inputs.values()];
  const fm1 = inputs.find((i) => FM1_RE.test(i.name || ''));
  if (fm1 && !autoPicked && (want === '' || want === '*')) { want = fm1.id; autoPicked = true; }
  if (!fm1) autoPicked = false;
  sel.innerHTML = '<option value="">(off)</option><option value="*">ALL INPUTS</option>';
  for (const inp of inputs) { const o = document.createElement('option'); o.value = inp.id; o.textContent = inp.name; sel.appendChild(o); }
  sel.value = inputs.some((i) => i.id === want) || want === '' ? want : '*';
  let n = 0, viaFm1 = null;
  for (const inp of inputs) {
    const on = sel.value === '*' || sel.value === inp.id;
    inp.onmidimessage = on ? onMidi : null;
    if (on) { n++; if (FM1_RE.test(inp.name || '')) viaFm1 = inp; }
  }
  fm1Out = viaFm1 ? [...midiAccess.outputs.values()].find((o) => o.name === viaFm1.name) || null : null;
  $('fm1Box').hidden = !viaFm1;
  if (viaFm1) $('fm1Status').textContent = `FM-1 connected (${viaFm1.name})`;
  $('lcdMidi').textContent = viaFm1 ? 'FM-1' : n ? `MIDI ${n} IN` : 'MIDI --';
  if (viaFm1) fm1Send(0x5d, 0);                 // (start in step with the FM-1's patch)
}
async function initMidi() {
  if (!navigator.requestMIDIAccess) { $('lcdMidi').textContent = 'NO WEBMIDI'; return; }
  try {
    midiAccess = await navigator.requestMIDIAccess({ sysex: false });
    midiAccess.onstatechange = bindMidiInputs;
    bindMidiInputs();
  } catch (e) { $('lcdMidi').textContent = 'MIDI DENIED'; }
}

// ------------------------------------------------------------------ recorder (js/recorder.js; README "Recording")
const nowMs = () => Math.round(performance.now());
const pbDown = new Set();
const recorder = new Recorder({
  noteOn: (n, v) => { if (!ctx) startAudio(); post({ type: 'noteOn', note: n, vel: v }); pbDown.add(n); setKeyLit(n, true); },
  noteOff: (n) => { post({ type: 'noteOff', note: n }); pbDown.delete(n); if (![...down.values()].includes(n)) setKeyLit(n, false); },
  apply: (e) => {
    if (e.type === EV.SLOT) { const b = String(e.a)[0], i = +String(e.a).slice(1); selectPatch(b, i); }
    else if (e.type === EV.CC && CC_MAP[e.a]) applyCC(e.a, e.b);
    else if (e.type === EV.BEND) post({ type: 'bend', value: (((e.b << 7) | e.a) - 8192) / 8192 });
    else if (e.type === EV.PATCH) { state.patch = unpackPatch(fromHex(e.a)); patchChanged(false, false); queueEditor(); }
  },
  snapshot: () => ({ sel: { ...state.sel }, patch: clone(state.patch), dirty: state.dirty }),
  restore: (snap) => {
    if (!snap || !snap.patch) return;
    state.sel = { ...snap.sel }; state.patch = normalizePatch(clone(snap.patch)); state.dirty = !!snap.dirty;
    post({ type: 'patch', patch: state.patch }); post({ type: 'bend', value: 0 });
    refreshAll();
  },
  state: () => renderRecorder(),
});
const TAKE_SLOTS = 8;
const secs = (ms) => (Math.max(0, ms) / 1000).toFixed(1);
function renderRecorder() {
  const r = recorder, now = nowMs();
  const label = { STOP: r.events.length ? 'STOPPED' : 'NO TAKE', ARMED: 'ARMED: PLAY A NOTE', REC: 'RECORDING', PLAY: 'PLAYING', DUB: 'OVERDUB' }[r.state];
  let t = label;
  if (r.state === ST.REC) t += `  ${secs(r.position(now))} s`;
  else if (r.events.length) t += `  ${secs(Math.min(r.position(now), r.len))} / ${secs(r.len)} s`;
  if (r.events.length) t += `  ${r.events.length} events${r.top ? `, ${r.top} dub${r.top > 1 ? 's' : ''}` : ''}`;
  if (r.full) t += '  FULL';
  $('recStatus').textContent = t;
  $('recStatus').classList.toggle('rec', r.state === ST.REC || r.state === ST.DUB || r.state === ST.ARMED);
  $('recBtn').classList.toggle('on', r.state === ST.REC || r.state === ST.DUB || r.state === ST.ARMED);
  $('playBtn').classList.toggle('on', r.state === ST.PLAY || r.state === ST.DUB);
  $('undoBtn').disabled = !r.top || r.state !== ST.PLAY && r.state !== ST.STOP;
  document.querySelectorAll('#loopSeg button').forEach((b) => b.classList.toggle('on', (b.dataset.v === 'once') === r.once));
  $('lcdMode').textContent = r.state === ST.STOP ? (state.mode === 'poly' ? `POLY${state.voices}` : 'AUTH') : r.state === ST.ARMED ? 'ARM' : r.state;
}
function fillTakeSlots() {
  const sel = $('takeSlot'), k = sel.value || '1';
  sel.innerHTML = '';
  for (let i = 1; i <= TAKE_SLOTS; i++) {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = `${i}${load('gb1.take.' + i, null) ? ' *' : ''}`;
    sel.appendChild(o);
  }
  sel.value = k;
}
let recTimer = null;
function recRun() {
  recorder.run(nowMs());
  const active = recorder.state !== ST.STOP;
  if (active && !recTimer) recTimer = setInterval(() => { recorder.run(nowMs()); }, 4);
  if (!active && recTimer) { clearInterval(recTimer); recTimer = null; }
}
setInterval(() => { recRun(); if (recorder.state !== ST.STOP) renderRecorder(); }, 100);
$('recBtn').addEventListener('click', () => { if (!ctx) startAudio(); recorder.rec(nowMs()); recRun(); renderRecorder(); });
$('playBtn').addEventListener('click', () => { if (!ctx) startAudio(); recorder.play(nowMs()); recRun(); renderRecorder(); });
$('undoBtn').addEventListener('click', () => { recorder.undo(nowMs()); renderRecorder(); });
document.querySelectorAll('#loopSeg button').forEach((b) => b.addEventListener('click', () => { recorder.once = b.dataset.v === 'once'; renderRecorder(); }));
$('takeSave').addEventListener('click', () => {
  if (!recorder.events.length || recorder.state === ST.REC || recorder.state === ST.DUB) { msg('Nothing to save: record a take first.'); return; }
  try { localStorage.setItem('gb1.take.' + $('takeSlot').value, JSON.stringify(recorder.toJSON())); msg(`Take saved in slot ${$('takeSlot').value}.`); }
  catch (e) { msg('This browser would not keep the take (storage full or blocked). Use EXPORT TAKE instead.'); }
  fillTakeSlots();
});
$('takeLoad').addEventListener('click', () => {
  const t = load('gb1.take.' + $('takeSlot').value, null);
  if (!t) { msg(`Take slot ${$('takeSlot').value} is empty.`); return; }
  try { recorder.load(t); msg(`Take ${$('takeSlot').value} loaded. Press PLAY.`); } catch (e) { msg('Could not load that take: ' + e.message); }
  renderRecorder();
});
$('takeExport').addEventListener('click', () => {
  if (!recorder.events.length) { msg('Nothing to export: record a take first.'); return; }
  download(`gb1-take-${$('takeSlot').value}.json`, recorder.toJSON());
});
$('takeImport').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) f.text().then((txt) => { try { recorder.load(JSON.parse(txt)); msg(`Take imported (${recorder.events.length} events). Press PLAY.`); } catch (err) { msg('Not a GB-1 take: ' + err.message); } renderRecorder(); });
  e.target.value = '';
});

// ------------------------------------------------------------------ library
function msg(t) { $('libMsg').textContent = t; }
function download(name, obj) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const bankFile = (patches) => ({ format: 'gb1-bank', version: 1, patches: patches.map((p) => ({ ...p, bytes: [...packPatch(p)].map((b) => b.toString(16).padStart(2, '0')).join('') })) });
function saveUser() {
  const name = ($('patchName').value || state.patch.name).toUpperCase().slice(0, 12);
  state.patch.name = name;
  const p = normalizePatch(state.patch);
  if (state.sel.bank === 'U' && state.user[state.sel.i] && state.user[state.sel.i].name === name) state.user[state.sel.i] = p;
  else { state.user.push(p); state.sel = { bank: 'U', i: state.user.length - 1 }; }
  store('gb1.user', state.user);
  state.patch = clone(p); state.dirty = false;
  msg(`Saved ${name} as U${String(state.sel.i + 1).padStart(2, '0')}.`);
  refreshAll();
}
function importJson(text) {
  let data;
  try { data = JSON.parse(text); } catch (e) { msg('That file is not valid JSON.'); return; }
  const arr = Array.isArray(data) ? data : Array.isArray(data.patches) ? data.patches : [data];
  const ps = arr.filter((x) => x && typeof x === 'object').map(normalizePatch);
  if (!ps.length) { msg('No patches found in that file.'); return; }
  state.user.push(...ps);
  store('gb1.user', state.user);
  msg(`Imported ${ps.length} patch${ps.length > 1 ? 'es' : ''} into USER.`);
  selectPatch('U', state.user.length - ps.length);
}

// ------------------------------------------------------------------ wiring
$('startBtn').addEventListener('click', () => startAudio());
$('start').addEventListener('click', (e) => { if (e.target === $('start')) startAudio(); });
$('prevPatch').addEventListener('click', () => stepPatch(-1));
$('nextPatch').addEventListener('click', () => stepPatch(1));
$('patchSelect').addEventListener('change', (e) => { const v = e.target.value; userSelectPatch(v[0], +v.slice(1)); e.target.blur(); });
$('fm1Pull').addEventListener('click', () => { fm1Send(0x5d, 0); fm1Msg('Reading the FM-1\'s patch.'); });
$('fm1Push').addEventListener('click', () => { fm1SendFrame(0x50, Math.max(0, Math.min(127, +$('fm1Slot').value - 1))); });
$('fm1Store').addEventListener('click', async () => {
  const slot = Math.max(0, Math.min(127, +$('fm1Slot').value - 1));
  if (!confirm(`Store ${state.patch.name.trim()} in the FM-1's slot ${slot + 1} and keep its library in flash?`)) return;
  await fm1SendFrame(0x5b, slot);
  setTimeout(() => fm1Send(0x4e, 0), 200);
});
document.querySelectorAll('#modeSeg button').forEach((b) => b.addEventListener('click', () => {
  state.mode = b.dataset.v; saveSettings();
  document.querySelectorAll('#modeSeg button').forEach((x) => x.classList.toggle('on', x === b));
  down.clear(); post({ type: 'mode', mode: state.mode, voices: state.voices }); post({ type: 'patch', patch: state.patch }); refreshHeader(); renderKeyboard();
}));
$('voices').addEventListener('change', (e) => { state.voices = +e.target.value; saveSettings(); if (state.mode === 'poly') { post({ type: 'mode', mode: 'poly', voices: state.voices }); post({ type: 'patch', patch: state.patch }); } refreshHeader(); });
$('grit').addEventListener('change', (e) => { state.grit = e.target.checked; saveSettings(); post({ type: 'grit', on: state.grit }); });
$('master').addEventListener('input', (e) => { state.master = +e.target.value; saveSettings(); post({ type: 'master', value: state.master }); });
$('bendRange').addEventListener('change', (e) => { state.bendRange = +e.target.value; post({ type: 'bendRange', value: state.bendRange }); });
$('octDown').addEventListener('click', () => setOctave(state.octave - 1));
$('octUp').addEventListener('click', () => setOctave(state.octave + 1));
$('panic').addEventListener('click', allOff);
$('midiIn').addEventListener('change', bindMidiInputs);
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => { state.tab = b.dataset.tab; renderEditor(); }));
$('patchName').addEventListener('change', (e) => { state.patch.name = e.target.value.toUpperCase().slice(0, 12) || 'UNTITLED'; patchChanged(); });
$('savePatch').addEventListener('click', saveUser);
$('exportBank').addEventListener('click', () => download('gb1-bank.json', bankFile([...FACTORY, ...state.user])));
$('exportPatch').addEventListener('click', () => download(`${state.patch.name.trim().replace(/\W+/g, '-').toLowerCase() || 'patch'}.json`, bankFile([state.patch])));
$('importFile').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) f.text().then(importJson); e.target.value = ''; });
$('deletePatch').addEventListener('click', () => {
  if (state.sel.bank !== 'U') { msg('Factory patches cannot be deleted. Select a USER patch.'); return; }
  const [gone] = state.user.splice(state.sel.i, 1);
  store('gb1.user', state.user);
  msg(`Deleted ${gone.name}.`);
  selectPatch('F', 0);
});

$('grit').checked = state.grit;
$('master').value = state.master;
$('voices').value = String(state.voices);
document.querySelectorAll('#modeSeg button').forEach((x) => x.classList.toggle('on', x.dataset.v === state.mode));
refreshAll();
fillTakeSlots();
renderRecorder();
initMidi();

// Debug / automation hook (used by the Playwright check; handy from the console too).
window.gb1 = {
  start: startAudio,
  noteOn: (n, v = 100) => noteOn(n, v, 'api'),
  noteOff: (n) => noteOff(n, 'api'),
  allOff,
  selectPatch: (nameOrIndex) => {
    const list = bankList();
    const k = typeof nameOrIndex === 'number' ? nameOrIndex : list.findIndex((x) => x.p.name === String(nameOrIndex).toUpperCase());
    if (list[k]) selectPatch(list[k].bank, list[k].i);
    return state.patch.name;
  },
  setMode: (m, v) => { const b = document.querySelector(`#modeSeg button[data-v="${m}"]`); if (v) { state.voices = v; $('voices').value = String(v); } if (b) b.click(); },
  state: () => ({ mode: state.mode, voices: state.voices, patch: state.patch.name, audio: ctx ? ctx.state : 'off', sampleRate: ctx ? ctx.sampleRate : 0 }),
  ccMap: () => Object.fromEntries(Object.entries(CC_MAP).map(([k, v]) => [k, v[0]])),
  lastViz: null,
  recorder,
  midi: (...data) => onMidi({ data: Uint8Array.from(data) }),   // a MIDI message as if from a port (tests)
  patch: () => clone(state.patch),
};
