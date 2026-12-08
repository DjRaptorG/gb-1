// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// GB-1's web installer logic, without the page: the packages it offers (hash-pinned), what an FM-1's identity
// means, why a connection failed, and the install itself. The FM-1 update protocol is Felucca's
// (js/vendor/fm1ota.js, from CRT-4); this module only adds the identity checks, the force path and the
// diagnostics around it, so the vendored file stays as it was published.

import { Updater, pack7, unpack7 } from './vendor/fm1ota.js';
import { productOf, logicalImage } from './vendor/fm1pkg.js';

export { productOf, logicalImage, pack7, unpack7 };

export const GB1_PRODUCT = 'FM-1_935';

// The packages, fetched from the page's own origin and checked against these hashes before anything is sent.
export const PACKAGES = {
  gb1: {                                        // the latest release
    name: 'GB-1 0.3.1', version: '0.3.1', product: GB1_PRODUCT, file: 'firmware/releases/gb1-0.3.1.fwsc', size: 610131,
    sha256: 'a99faef9c94e586f6ae4bd182ba658b9f916e39d747789b420af027881984633',
  },
  gb1prev: {                                    // the one before it, kept installable
    name: 'GB-1 0.3', version: '0.3', product: GB1_PRODUCT, file: 'firmware/releases/gb1-0.3.fwsc', size: 610131,
    sha256: 'b3ba802d98feb2969508f4caf20d231bdcfb04edea59eb96b4f24d6f8e9e0d8c',
  },
  gb1prev2: {                                   // and the one before that (its recorder tried on hardware)
    name: 'GB-1 0.2', version: '0.2', product: GB1_PRODUCT, file: 'firmware/releases/gb1-0.2.fwsc', size: 610131,
    sha256: 'd45fe0e4e8ba0852d7f45bbab22d5d60b0d63db8dab9ee225fa7814222b4a6c8',
  },
  stock: {
    name: 'M-VAVE FM-1 V15', version: 'V15', product: 'FM-1_015', file: 'firmware/stock/FM-1_015.fwsc', size: 699956,
    sha256: 'db1642b2b6fa5c2cccb11ffd13878068bb28601678d3644049f99dc40e7edb8a',
  },
};

const UPGRADE = [0xF0, 0x22, 0x24, 0x35, 0x7F, 0xF7];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isLoader = (id) => /^ota-/i.test(id.model);
// the port names Felucca's updater will talk to (fm1ota.js find); other gear is never probed
export const PORT_RE = /fm-1|felucca|ota|composite|sinco|usb-midi/i;

// Felucca-platform firmwares (FM-1_9NN) whose identity is public. Others in 900..999 are still Felucca apps.
const FELUCCA_APPS = { 935: 'GB-1', 939: 'GameDude', 940: 'sloopDX', 960: 'SID-1' };

function err(code, message, detail = '') { const e = new Error(message); e.code = code; e.detail = detail; return e; }

export async function sha256hex(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Check a downloaded package against its pinned entry; returns { image, product, sha256 }. */
export async function verifyPackage(bytes, pkg) {
  if (bytes.length !== pkg.size) throw err('badpkg', `${pkg.file}: ${bytes.length} bytes, expected ${pkg.size}`);
  const sha = await sha256hex(bytes);
  if (sha !== pkg.sha256) throw err('badpkg', `${pkg.file}: SHA-256 ${sha} does not match ${pkg.sha256}`);
  const product = productOf(bytes);
  if (product !== pkg.product) throw err('badpkg', `${pkg.file}: identity ${product}, expected ${pkg.product}`);
  return { image: logicalImage(bytes), product, sha256: sha };
}

/**
 * What an identity reply means for GB-1. kind:
 *   gb1        GB-1 already installed: update or reinstall
 *   rescue     the USB rescue of GB-1 or another Felucca firmware (FM-1_000, OCT- held at power-on)
 *   stock15    M-VAVE V15, FM-1_015
 *   stockmini  M-VAVE V15 that names itself miniFM_015: force only (the model name differs)
 *   stock      another M-VAVE stock version (FM-1_0NN)
 *   felucca    another Felucca-platform firmware (FM-1_9NN, or CRT-4's FM-1_2XXYYZZ)
 *   loader     an interrupted Felucca update (ota-FM-1_9NN; Felucca's loader says ota-FM-1_900): finish it
 *   foreignloader  another firmware's update mode: finish with its own updater, or force
 *   unknown    anything else: force only
 * force: the normal install refuses it; the force path is the only way.
 */
export function classifyIdentity(text) {
  const t = String(text || '');
  let m;
  if (/^ota-/i.test(t)) {
    if ((m = /^ota-FM-1_(9\d\d)$/i.exec(t))) {
      const app = FELUCCA_APPS[m[1]];
      return { kind: 'loader', force: false, text: t, label: `Update mode (an install was cut off${app ? `, ${app}` : ''})` };
    }
    return { kind: 'foreignloader', force: true, text: t, label: 'Update mode of another firmware' };
  }
  if (t === GB1_PRODUCT) return { kind: 'gb1', force: false, text: t, label: 'GB-1 (installed)' };
  if (t === 'FM-1_000') return { kind: 'rescue', force: false, text: t, label: 'USB rescue of a Felucca-platform firmware (OCT- held at power-on)' };
  if (t === 'FM-1_015') return { kind: 'stock15', force: false, text: t, label: 'M-VAVE stock firmware V15' };
  if (t === 'miniFM_015') return { kind: 'stockmini', force: true, text: t, label: 'M-VAVE stock firmware V15 (miniFM identity)' };
  if ((m = /^FM-1_0(\d\d)$/.exec(t))) return { kind: 'stock', force: false, text: t, label: `M-VAVE stock firmware (version ${m[1]})` };
  if ((m = /^FM-1_(9\d\d)$/.exec(t))) {
    const app = FELUCCA_APPS[m[1]];
    return { kind: 'felucca', force: false, text: t, label: app ? `${app} (Felucca platform)` : 'Another Felucca-platform firmware' };
  }
  if ((m = /^FM-1_2(\d\d)(\d\d)(\d\d)$/.exec(t))) {
    return { kind: 'felucca', force: false, text: t, label: `CRT-4 ${+m[1]}.${+m[2]}.${+m[3]} (Felucca platform)` };
  }
  return { kind: 'unknown', force: true, text: t, label: 'Unknown firmware' };
}

/**
 * Why no FM-1 answered, as the M-VAVE workbench names it:
 *   noports  the browser sees no MIDI input and output at all
 *   nopair   there are ports, but none named like an FM-1, or they could not be opened (another app has them)
 *   noreply  an FM-1-like port opened but nothing answered the identity query
 */
export async function diagnose(access) {
  const ins = [...access.inputs.values()].filter((p) => p.state !== 'disconnected');
  const outs = [...access.outputs.values()].filter((p) => p.state !== 'disconnected');
  const names = ins.map((p) => p.name || '?');
  if (!ins.length || !outs.length) return { code: 'noports', names };
  let opened = 0;
  for (const input of ins) {
    if (!PORT_RE.test(input.name || '')) continue;
    const output = outs.find((o) => o.name === input.name) || (outs.length === 1 ? outs[0] : null);
    if (!output) continue;
    try { await input.open(); await output.open(); opened++; } catch (_) { /* busy */ }
  }
  return { code: opened ? 'noreply' : 'nopair', names };
}

/** Read GB-1's version over its channel 16 CCs (1F 0 -> 1B 3, 1C, 1D, 1E); null when it does not answer. */
export async function readGb1Version(input, output, ms = 800) {
  const got = {};
  const prev = input.onmidimessage;
  input.onmidimessage = (ev) => {
    const d = ev.data;
    if (d.length === 3 && d[0] === 0xBF && d[1] >= 0x1B && d[1] <= 0x1E) got[d[1]] = d[2];
  };
  try {
    output.send([0xBF, 0x1F, 0]);
    const end = Date.now() + ms;
    while (Date.now() < end && !(0x1E in got)) await sleep(20);
  } catch (_) { /* the port went away */ } finally { input.onmidimessage = prev; }
  if (got[0x1B] !== 3 || !(0x1E in got)) return null;
  return got[0x1C] === 127 ? 'DEV' : `${got[0x1C]}.${got[0x1D]}${got[0x1E] ? '.' + got[0x1E] : ''}`;
}

export class GB1Updater extends Updater {
  /** The FM-1 (or its loader) on USB: { link, id, name, info } or null. The link is left open. */
  async connect() {
    const dev = await this.find(() => true);
    if (!dev) return null;
    dev.info = classifyIdentity(dev.id.text);
    return dev;
  }

  /**
   * Install image (identity product) on the connected device:
   *   running firmware -> update loader -> new firmware -> restart, then the identity is checked.
   * A device already in Felucca's update mode only needs the write (a resume).
   * opts.force: allow a device the normal path refuses (another model name, an unknown or foreign loader).
   * opts.accept(identity): true when the identity after the restart counts as done (default: === product).
   * step(kind, arg): start, verify n, loader, write n, reboot, done identity.
   */
  async installTo(image, product, step = () => {}, opts = {}) {
    const accept = opts.accept || ((t) => t === product);
    const dev = await this.find(() => true);
    if (!dev) throw err('notfound', 'FM-1 not found');
    const info = classifyIdentity(dev.id.text);
    if (info.force && !opts.force) { dev.link.close(); throw err('needforce', `${dev.id.text} needs force flash`, dev.id.text); }
    let ota = null;
    if (isLoader(dev.id)) {
      ota = dev;
      step('resume', dev.id.text);
    } else {
      step('start', dev.id.text);
      dev.link.send(UPGRADE);
      await sleep(2000);
      const s1 = await this.serve(dev.link, image, 0xE0000000, 8000, (n) => step('verify', n));
      dev.link.close();
      if (!s1.finished) throw err(s1.lost ? 'lost' : 'stopped', `the device ${s1.lost ? 'was disconnected' : 'stopped'} after ${s1.served} requests: nothing was written`);
      step('loader');
      await sleep(3000);
      ota = await this.waitFor(isLoader, 30000);
      if (!ota) throw err('noloader', 'the update loader did not appear');
    }
    const s2 = await this.write(ota, image, step);
    if (!s2.finished) throw err(s2.lost ? 'lost' : 'stopped', `the loader ${s2.lost ? 'was disconnected' : 'stopped'} after ${s2.served} requests`);
    step('reboot');
    await sleep(3000);
    const back = await this.waitFor((id) => !isLoader(id), 40000);
    if (!back) throw err('noreturn', 'the device did not come back after the write');
    back.link.close();
    if (!accept(back.id.text)) throw err('mismatch', `written, but the device reports ${back.id.text}`, back.id.text);
    step('done', back.id.text);
    return back.id.text;
  }
}
