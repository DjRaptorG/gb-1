// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// The web installer's logic (js/gb1install.js over js/vendor/fm1ota.js) against a simulated FM-1 on mocked WebMIDI
// ports: identities, the pinned packages, the full install (check, loader, write, restart), force, resume after a
// lost connection, the connection diagnostics and GB-1's version query. Run: node tests/install.test.mjs
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  GB1Updater, PACKAGES, verifyPackage, classifyIdentity, diagnose, readGb1Version, pack7, unpack7, productOf,
} from '../js/gb1install.js';

// fm1ota.js waits seconds between steps (for real hardware); run its timers 50x faster
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms = 0, ...a) => realSetTimeout(fn, Math.ceil(ms / 50), ...a);

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ok    ${name}`); } else { fail++; console.log(`  FAIL  ${name} ${detail}`); }
}
const ROOT = new URL('../', import.meta.url);
const file = (p) => new Uint8Array(readFileSync(new URL(p, ROOT)));
const hex = (b) => createHash('sha256').update(b).digest('hex');

// ------------------------------------------------------------------ simulated FM-1
const HS = [0xF0, 0x00, 0x32, 0x45, 0x00, 0x00, 0x00, 0x40, 0x7F, 0xF7];
const UP = [0xF0, 0x22, 0x24, 0x35, 0x7F, 0xF7];
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

class MockAccess {
  constructor() { this.inputs = new Map(); this.outputs = new Map(); this.onstatechange = null; }
}

/** One FM-1: answers the identity query, runs step 1 (a few reads, then E0000000), restarts into its loader,
 *  runs step 2 (the whole image, then F0000000) and restarts into after(). */
class MockFM1 {
  constructor(access, identity, { image, after, port = 'GB-1 FM-1', dropAt = -1, version = [0, 1, 0], openFails = false, silent = false } = {}) {
    Object.assign(this, { access, identity, image, after, port, dropAt, version, openFails, silent });
    this.written = image ? new Uint8Array(image.length) : null;
    this.upgrades = 0; this.served = 0; this.n = 0;
    this.plug();
  }
  plug() {
    const id = `p${++this.n}`, dev = this;
    this.input = { id, name: this.port, state: 'connected', onmidimessage: null,
      open: async () => { if (dev.openFails) throw new Error('busy'); } };
    this.output = { id, name: this.port, state: 'connected',
      open: async () => { if (dev.openFails) throw new Error('busy'); },
      send: (b) => { if (this.output.state !== 'connected') throw new Error('disconnected'); realSetTimeout(() => dev.rx([...b]), 0); } };
    this.access.inputs.set(id, this.input); this.access.outputs.set(id, this.output);
  }
  unplug() {
    this.input.state = this.output.state = 'disconnected';
    this.access.inputs.delete(this.input.id); this.access.outputs.delete(this.output.id);
  }
  restart(identity, ms = 30) { this.unplug(); this.pending = null; if (identity) realSetTimeout(() => { this.identity = identity; this.plug(); }, ms); }
  tx(bytes) { const h = this.input.onmidimessage; if (h) realSetTimeout(() => h({ data: Uint8Array.from(bytes) }), 0); }
  identityPacket() {
    const d = [0x00, 0x59, 0x11, 0, 0, 0, ...Array.from({ length: 27 }, (_, i) => this.identity.charCodeAt(i) || 0), 0];
    return [0xF0, ...pack7(d), 0xF7];
  }
  request(addr, len) {
    const u = [0x00, 0x59, 0x30, 8, 0, 0, 0, addr & 255, (addr >>> 8) & 255, (addr >>> 16) & 255, (addr >>> 24) & 255, len & 255, (len >> 8) & 255, 0];
    let s = 0; for (let i = 6; i < 14; i++) s += u[i];
    u.push(~s & 255);
    this.pending = { addr, len };
    this.tx([0xF0, ...pack7(u), 0xF7]);
  }
  rx(b) {
    if (this.silent) return;
    if (same(b, HS)) { this.tx(this.identityPacket()); return; }
    if (b[0] === 0xBF && b[1] === 0x1F && this.identity === 'FM-1_935') {
      [[0x1B, 3], [0x1C, this.version[0]], [0x1D, this.version[1]], [0x1E, this.version[2]]].forEach(([c, v]) => this.tx([0xBF, c, v]));
      return;
    }
    if (same(b, UP)) {
      this.upgrades++;
      this.loader = /^ota-/.test(this.identity);
      this.queue = this.loader
        ? [...Array.from({ length: Math.ceil(this.image.length / 512) }, (_, i) => [i * 512, Math.min(512, this.image.length - i * 512)]), [0xF0000000, 8]]
        : [[0, 64], [0x1000, 512], [this.image.length - 100, 100], [0xE0000000, 8]];
      realSetTimeout(() => this.next(), 1);
      return;
    }
    if (b[0] === 0xF0 && this.pending) {
      const u = unpack7(b.slice(1, -1));
      const addr = (u[7] | (u[8] << 8) | (u[9] << 16) | (u[10] << 24)) >>> 0, len = u[11] | (u[12] << 8);
      if (addr !== this.pending.addr) return;
      const data = u.slice(14, 14 + len);
      if (addr >= 0xE0000000) {
        this.restart(addr === 0xE0000000 ? 'ota-FM-1_900' : this.after);
        return;
      }
      if (!same(data, [...this.image.subarray(addr, addr + len)])) this.bad = true;
      if (this.loader) this.written.set(data, addr);
      this.served++;
      if (this.loader && this.served === this.dropAt) { this.restart('ota-FM-1_900', 60); return; }
      this.next();
    }
  }
  next() { const q = this.queue.shift(); if (q) this.request(q[0], q[1]); }
}

// ------------------------------------------------------------------ the tests
const gbBytes = file(PACKAGES.gb1.file), stBytes = file(PACKAGES.stock.file);
console.log('== packages');
check('the page\'s GB-1 SHA-256 is the file\'s', hex(gbBytes) === PACKAGES.gb1.sha256, hex(gbBytes));
check('the page\'s stock V15 SHA-256 is the file\'s', hex(stBytes) === PACKAGES.stock.sha256, hex(stBytes));
check('the GB-1 package identity is FM-1_935', productOf(gbBytes) === 'FM-1_935');
check('the stock package identity is FM-1_015', productOf(stBytes) === 'FM-1_015');
const gb = await verifyPackage(gbBytes, PACKAGES.gb1);
check(`verifyPackage accepts ${PACKAGES.gb1.name} (the latest)`, gb.product === 'FM-1_935' && gb.image.length === gbBytes.length - 20);
const prevBytes = file(PACKAGES.gb1prev.file);
check(`the previous release (${PACKAGES.gb1prev.name}) is still served, its SHA-256 pinned`, hex(prevBytes) === PACKAGES.gb1prev.sha256 &&
  PACKAGES.gb1prev.version !== PACKAGES.gb1.version);
check('... and verifies', (await verifyPackage(prevBytes, PACKAGES.gb1prev)).product === 'FM-1_935');
const prev2 = file(PACKAGES.gb1prev2.file);
check(`and ${PACKAGES.gb1prev2.name} too, pinned and verified`, hex(prev2) === PACKAGES.gb1prev2.sha256 &&
  (await verifyPackage(prev2, PACKAGES.gb1prev2)).product === 'FM-1_935');
const st = await verifyPackage(stBytes, PACKAGES.stock);
check('verifyPackage accepts stock V15', st.product === 'FM-1_015');
const bad = gbBytes.slice(); bad[5000] ^= 1;
let e1 = null; try { await verifyPackage(bad, PACKAGES.gb1); } catch (e) { e1 = e; }
check('a one-bit change is refused (badpkg)', e1 && e1.code === 'badpkg');
let e2 = null; try { await verifyPackage(gbBytes, PACKAGES.stock); } catch (e) { e2 = e; }
check('the wrong package for the pin is refused', e2 && e2.code === 'badpkg');

console.log('== identities');
const K = {
  'FM-1_935': ['gb1', false], 'FM-1_015': ['stock15', false], 'miniFM_015': ['stockmini', true], 'FM-1_016': ['stock', false],
  'FM-1_960': ['felucca', false], 'FM-1_939': ['felucca', false], 'FM-1_2010203': ['felucca', false], 'FM-1_000': ['rescue', false],
  'ota-FM-1_900': ['loader', false], 'ota-FM-1_015': ['foreignloader', true], 'ota-FM1C_0123456789abcdef': ['foreignloader', true],
  'Doom-FM-1_7': ['unknown', true], 'FM-1_500': ['unknown', true], 'SMK-37_953': ['unknown', true], '': ['unknown', true],
};
for (const [t, [kind, force]] of Object.entries(K)) {
  const c = classifyIdentity(t);
  check(`${t || '(empty)'} -> ${kind}${force ? ', force only' : ''}`, c.kind === kind && c.force === force, `${c.kind} ${c.force}`);
}
check('SID-1 is named', /SID-1/.test(classifyIdentity('FM-1_960').label));
check('GameDude is named', /GameDude/.test(classifyIdentity('FM-1_939').label));
check('CRT-4 is named with its version', /CRT-4 1\.2\.3/.test(classifyIdentity('FM-1_2010203').label));

console.log('== install');
async function install(start, opts = {}, how = {}) {
  const access = new MockAccess();
  const dev = new MockFM1(access, start, { image: gb.image, after: 'FM-1_935', ...opts });
  const up = new GB1Updater(access, () => {});
  const steps = [];
  let got = null, error = null;
  try { got = await up.installTo(gb.image, gb.product, (k, a) => steps.push(k), how); } catch (e) { error = e; }
  return { access, dev, up, steps, got, error };
}
{
  const r = await install('FM-1_015');
  check('stock V15 -> GB-1: restart verified as FM-1_935', r.got === 'FM-1_935', r.error && r.error.message);
  check('... every byte written is the package\'s', !r.dev.bad && same([...r.dev.written], [...gb.image]));
  const order = [...new Set(r.steps)];
  check('... steps: start, verify, loader, write, reboot, done', same(order, ['start', 'verify', 'loader', 'write', 'reboot', 'done']), order.join(','));
  const after = await r.up.connect();
  check('... reconnects after the restart and reads the new identity', after && after.id.text === 'FM-1_935' && after.info.kind === 'gb1');
  after.link.close();
  const v = await readGb1Version(after.link.input, after.link.output);
  check('... GB-1 version over channel 16 CCs (1F 0 -> 1B 3, 1C 1D 1E)', v === '0.1', String(v));
}
{
  const r = await install('FM-1_935');
  check('GB-1 -> GB-1 (update / reinstall) works', r.got === 'FM-1_935' && !r.dev.bad, r.error && r.error.message);
}
{
  const r = await install('miniFM_015');
  check('miniFM_015 without force: refused (needforce)', r.error && r.error.code === 'needforce');
  check('... and nothing was sent to start an update', r.dev.upgrades === 0);
  const f = await install('miniFM_015', {}, { force: true });
  check('miniFM_015 with force: installed', f.got === 'FM-1_935' && !f.dev.bad, f.error && f.error.message);
}
{
  const r = await install('FM-1_500');
  check('unknown identity without force: refused', r.error && r.error.code === 'needforce' && r.dev.upgrades === 0);
}
{
  const r = await install('ota-FM-1_900');
  check('a device left in update mode: the write is finished (resume)', r.got === 'FM-1_935' && same([...r.dev.written], [...gb.image]), r.error && r.error.message);
  check('... without step 1', !r.steps.includes('start') && r.steps.includes('resume'));
}
{
  const r = await install('FM-1_015', { dropAt: 300 });
  check('USB lost during the write: error "lost"', r.error && r.error.code === 'lost', r.error && r.error.code);
  await new Promise((res) => realSetTimeout(res, 100));
  const up = new GB1Updater(r.access, () => {});
  const dev = await up.connect();
  check('... the FM-1 comes back in update mode', dev && dev.info.kind === 'loader', dev && dev.id.text);
  dev.link.close();
  let got = null; try { got = await up.installTo(gb.image, gb.product, () => {}); } catch (e) { got = e.message; }
  check('... and Install again finishes it', got === 'FM-1_935' && same([...r.dev.written], [...gb.image]), String(got));
}
{
  const r = await install('FM-1_935', { after: 'FM-1_999' });
  check('another identity after the restart: error "mismatch"', r.error && r.error.code === 'mismatch' && r.error.detail === 'FM-1_999');
}
{
  const access = new MockAccess();
  const dev = new MockFM1(access, 'FM-1_935', { image: st.image, after: 'FM-1_015' });
  const up = new GB1Updater(access, () => {});
  let got = null; try { got = await up.installTo(st.image, st.product, () => {}, { accept: (t) => /^(FM-1|miniFM)_0\d\d$/.test(t) }); } catch (e) { got = e.message; }
  check('restore: GB-1 -> stock V15, restart verified as FM-1_015', got === 'FM-1_015' && same([...dev.written], [...st.image]), String(got));
}

console.log('== connection diagnostics');
{
  const a = new MockAccess();
  check('no ports at all -> noports', (await diagnose(a)).code === 'noports');
  new MockFM1(a, 'FM-1_015', { port: 'Some Keyboard' });
  const up = new GB1Updater(a, () => {});
  check('a port not named like an FM-1 is not probed', (await up.connect()) === null);
  check('... -> nopair', (await diagnose(a)).code === 'nopair');
  const b = new MockAccess();
  new MockFM1(b, 'FM-1_015', { openFails: true });
  check('an FM-1 port another app holds -> nopair', (await diagnose(b)).code === 'nopair');
  const c = new MockAccess();
  new MockFM1(c, 'FM-1_015', { silent: true });
  check('an FM-1 port that does not answer -> no device', (await new GB1Updater(c, () => {}).connect()) === null);
  check('... -> noreply', (await diagnose(c)).code === 'noreply');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
