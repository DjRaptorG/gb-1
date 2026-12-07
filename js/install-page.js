// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// install.html: connect, read the identity, download and verify, back up, install (or force, or restore),
// restart verified.

import { GB1Updater, PACKAGES, verifyPackage, diagnose, readGb1Version, classifyIdentity } from './gb1install.js';

const $ = (id) => document.getElementById(id);
const state = { access: null, dev: null, info: null, version: null, pkg: null, stock: null, busy: false, last: null };

// ------------------------------------------------------------------ log and status
function log(text) {
  const t = new Date().toLocaleTimeString();
  const el = $('log');
  el.textContent += `${t}  ${text}\n`;
  el.scrollTop = el.scrollHeight;
}
function status(text, cls = '') {
  $('status').textContent = text;
  $('status').className = 'status' + (cls ? ' ' + cls : '');
  $('lcdStatus').textContent = text.length > 34 ? text.slice(0, 33) + '.' : text;
}
function progress(p) {
  $('barFill').style.width = `${Math.max(0, Math.min(100, p))}%`;
  $('lcdPct').textContent = p > 0 ? `${Math.round(p)}%` : '';
}
$('saveLog').addEventListener('click', () => {
  const head = `GB-1 installer log\npage: ${location.href}\nbrowser: ${navigator.userAgent}\n` +
    `device: ${state.dev ? state.dev.id.text : '-'}\npackage: ${GB.name} ${GB.sha256}\n\n`;
  const url = URL.createObjectURL(new Blob([head + $('log').textContent], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = 'gb1-install-log.txt'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// ------------------------------------------------------------------ messages
const MSG = {
  nomidi: 'This browser has no WebMIDI. Open the page in Chrome or Edge on a computer, or use the command line installer below.',
  insecure: 'WebMIDI needs a secure page (https or localhost).',
  denied: 'MIDI access was not allowed. Click the icon left of the address, set MIDI devices to Allow, reload the page and press Connect again.',
  noports: 'No MIDI ports: the browser sees no MIDI device. Use a USB data cable straight to the computer, switch the FM-1 on, then Connect again.',
  nopair: 'Can\'t pair: MIDI ports exist, but none could be opened as an FM-1. Close other MIDI apps and tabs (DAWs, editors, the GB-1 synth page) and Connect again.',
  noreply: 'No model reply: the FM-1\'s port opened but it did not answer the identity query. Switch it off and on, replug USB and Connect again.',
  needforce: 'This unit needs force flash (see below). Nothing was written.',
  lost: 'The USB connection was lost. Keep the FM-1 powered, replug USB, press Connect, then Install again: it resumes.',
  stopped: 'The FM-1 stopped answering. Keep it powered, replug USB, press Connect, then Install again: it resumes.',
  noloader: 'The update loader did not appear. Keep the FM-1 powered, replug USB, press Connect, then Install again: it stays in update mode until the write is finished.',
  noreturn: 'The write finished but the FM-1 did not come back on USB. Switch it off and on, then press Connect to check what it runs.',
  mismatch: 'The write finished, but after the restart the FM-1 reports another identity: ',
  badpkg: 'The firmware file failed its check, so nothing was written. Reload the page. ',
  notfound: 'FM-1 not found.',
};

// ------------------------------------------------------------------ browser
const ua = navigator.userAgent;
const isFirefox = /firefox/i.test(ua), isSafari = /safari/i.test(ua) && !/chrome|chromium|edg/i.test(ua);
if (!navigator.requestMIDIAccess || isFirefox || isSafari) {
  $('browserWarn').hidden = false;
  if (navigator.requestMIDIAccess && isFirefox) {
    $('browserWarnText').textContent = 'Firefox has WebMIDI only through a site permission add-on, and this installer is only tested in Chrome and Edge. ' +
      'Open this page in Chrome or Edge on a computer, or use the command line installer below.';
  }
}
if (!navigator.requestMIDIAccess) { $('connectBtn').disabled = true; $('connectMsg').textContent = MSG.nomidi; }

async function midiAccess() {
  if (state.access) return state.access;
  if (!navigator.requestMIDIAccess) throw Object.assign(new Error(MSG.nomidi), { code: 'nomidi' });
  if (!window.isSecureContext) throw Object.assign(new Error(MSG.insecure), { code: 'insecure' });
  try {
    state.access = await navigator.requestMIDIAccess({ sysex: true });
  } catch (e) {
    throw Object.assign(new Error(MSG.denied), { code: 'denied', detail: e && e.name });
  }
  state.access.onstatechange = (ev) => {
    if (!state.busy && state.dev && ev.port.state === 'disconnected' && ev.port.name === state.dev.name) {
      log(`USB port "${ev.port.name}" went away`);
      setDevice(null);
      $('connectMsg').textContent = 'The FM-1 was disconnected. Plug it in and press Connect again.';
    }
  };
  return state.access;
}

// ------------------------------------------------------------------ packages
async function loadPackage(pkg) {
  const r = await fetch(pkg.file, { cache: 'no-cache' });
  if (!r.ok) throw Object.assign(new Error(`${pkg.file}: HTTP ${r.status}`), { code: 'badpkg' });
  return verifyPackage(new Uint8Array(await r.arrayBuffer()), pkg);
}

let GB = PACKAGES.gb1;                          // the GB-1 package to install: the latest, or the previous one
$('stSha').textContent = PACKAGES.stock.sha256;
async function pickPackage(key) {
  GB = PACKAGES[key] || PACKAGES.gb1;
  state.pkg = null;
  $('pkName').textContent = `${GB.name}, identity ${GB.product}`;
  $('pkSha').textContent = GB.sha256;
  $('pkState').textContent = 'Downloading...';
  try {
    state.pkg = await loadPackage(GB);
    $('pkState').textContent = `Verified: SHA-256 matches, identity ${state.pkg.product}, ${GB.size.toLocaleString('en-US')} bytes.`;
    $('lcdPkg').textContent = `${GB.name} OK`;
    log(`${GB.name} downloaded and verified (sha256 ${state.pkg.sha256})`);
  } catch (e) {
    $('pkState').textContent = 'Failed: ' + e.message;
    $('lcdPkg').textContent = 'CHECK FAILED';
    log('package check failed: ' + e.message);
  }
  update();
}
$('pkPick').addEventListener('change', (e) => { if (!state.busy) pickPackage(e.target.value); });
pickPackage('gb1');

// ------------------------------------------------------------------ connect
const NOTES = {
  gb1: (v) => `GB-1 is already installed${v ? ` (version ${v})` : ''}. Install writes ${GB.name} over it: an update, or a reinstall if it is the same version. GB-1's saved patches live in a flash area outside the firmware, so they should be kept (not yet confirmed on hardware).`,
  rescue: () => 'The FM-1 is in USB rescue mode (OCT- held at power-on). Install writes GB-1 again.',
  stock15: () => 'M-VAVE\'s stock firmware V15. Install replaces it with GB-1; "Restore stock M-VAVE V15" below puts it back later.',
  stock: () => 'M-VAVE stock firmware, but not V15. It reports the standard FM-1 updater, so the normal install accepts it, but GB-1 has not been installed from this version yet.',
  felucca: () => 'Another firmware on the Felucca platform, which GB-1 shares, with the same updater. Install replaces it with GB-1. Its own saved data may or may not survive; export it with its own editor first.',
  loader: () => `An earlier install was cut off and the FM-1 is waiting in update mode. Install finishes it by writing ${GB.name}. If you were installing a different firmware, finish with that firmware's installer instead.`,
  stockmini: () => 'This unit names itself miniFM_015, M-VAVE\'s V15 under another model name. The normal install checks the model name and refuses it, and GB-1 has not been tried on a unit that reports miniFM.',
  foreignloader: () => 'The unit is in the update mode of a firmware that is not on the Felucca platform. Finish that update with its own updater (for M-VAVE firmware: the FM1 workbench or M-UPGRADE), then connect again.',
  unknown: () => 'This identity is not one this page knows. It may be another firmware, or not an FM-1 at all.',
};

function setDevice(dev, version = null) {
  state.dev = dev; state.info = dev ? dev.info : null; state.version = version;
  $('devFacts').hidden = !dev; $('devNote').hidden = !dev; $('confirmWrap').hidden = !dev;
  $('confirmFm1').checked = false; $('forceOk').checked = false;
  if (dev) {
    $('fIdentity').textContent = dev.id.text;
    $('fFirmware').textContent = dev.info.label + (version ? `, version ${version}` : '');
    $('fPort').textContent = dev.name;
    $('devNote').textContent = NOTES[dev.info.kind](version);
    $('devNote').className = 'note' + (dev.info.force ? ' bad' : '');
    $('lcdDevice').textContent = dev.id.text;
    $('led').classList.add('on');
    $('forceText').textContent = `This unit reports ${dev.id.text} (${dev.info.label}), which the normal install does not accept.`;
  } else {
    $('lcdDevice').textContent = 'NOT CONNECTED';
    $('led').classList.remove('on');
  }
  update();
}

$('connectBtn').addEventListener('click', async () => {
  if (state.busy) return;
  state.busy = true; update();
  $('connectHelp').open = false;
  $('connectMsg').textContent = 'Connecting. If the browser asks to control your MIDI devices, choose Allow.';
  setDevice(null);
  try {
    const access = await midiAccess();
    const up = new GB1Updater(access, log);
    const dev = await up.connect();
    if (!dev) {
      const d = await diagnose(access);
      log(`no FM-1 answered (${d.code}); MIDI inputs: ${d.names.join(', ') || '(none)'}`);
      $('connectMsg').textContent = MSG[d.code];
      $('connectHelp').open = true;
      status('Not connected.', 'bad');
      return;
    }
    dev.link.close();
    let version = null;
    if (dev.info.kind === 'gb1') version = await readGb1Version(dev.link.input, dev.link.output);
    log(`connected: ${dev.id.text} (${dev.info.label}${version ? ', version ' + version : ''}) on "${dev.name}"`);
    $('connectMsg').textContent = 'Connected. Check the identity, then tick "This is an M-VAVE FM-1".';
    setDevice(dev, version);
    status('Connected.');
  } catch (e) {
    $('connectMsg').textContent = e.message;
    status(e.code === 'denied' ? 'MIDI access denied.' : 'Not connected.', 'bad');
    log(`connect: ${e.code || 'error'}: ${e.message}${e.detail ? ' (' + e.detail + ')' : ''}`);
  } finally {
    state.busy = false; update();
  }
});

// ------------------------------------------------------------------ gates
function update() {
  const { dev, info, busy } = state;
  const confirmed = !!dev && $('confirmFm1').checked;
  const backup = $('backupOk').checked;
  const pkgOk = !!state.pkg;
  $('connectBtn').disabled = busy || !navigator.requestMIDIAccess;
  $('confirmFm1').disabled = $('backupOk').disabled = $('forceOk').disabled = busy;

  let why = '';
  if (!dev) why = 'Connect first.';
  else if (info.force) why = 'This unit needs force flash (below).';
  else if (!confirmed) why = 'Tick "This is an M-VAVE FM-1".';
  else if (!pkgOk) why = 'The firmware has not passed its check.';
  else if (!backup) why = 'Tick the backup box.';
  $('installBtn').disabled = busy || !!why;
  $('installBtn').textContent = info && info.kind === 'gb1' ? 'UPDATE / REINSTALL GB-1' : info && info.kind === 'loader' ? 'FINISH THE INSTALL' : 'INSTALL GB-1';
  $('installWhy').textContent = busy ? 'Working.' : why || 'Ready.';

  $('forceBox').hidden = !(dev && info.force);
  $('forceBtn').disabled = busy || !(dev && info.force && confirmed && backup && pkgOk && $('forceOk').checked);

  let rwhy = '';
  if (!dev) rwhy = 'Connect first, and tick the backup box above.';
  else if (info.kind === 'stock15') rwhy = 'This FM-1 already runs M-VAVE V15.';
  else if (info.force) rwhy = 'Not from this identity: use M-VAVE\'s FM1 workbench.';
  else if (!confirmed) rwhy = 'Tick "This is an M-VAVE FM-1".';
  else if (!backup) rwhy = 'Tick the backup box above.';
  $('restoreBtn').disabled = busy || !!rwhy;
  $('restoreWhy').textContent = busy ? 'Working.' : rwhy || 'Ready.';

  $('stepConnect').dataset.state = confirmed ? 'done' : 'current';
  $('stepFirmware').dataset.state = pkgOk ? 'done' : confirmed ? 'current' : '';
  $('stepInstall').dataset.state = confirmed && pkgOk ? 'current' : '';
}
for (const id of ['confirmFm1', 'backupOk', 'forceOk']) $(id).addEventListener('change', update);

// ------------------------------------------------------------------ install
window.addEventListener('beforeunload', (e) => { if (state.busy) { e.preventDefault(); e.returnValue = ''; } });

async function run(action) {
  if (state.busy) return;
  state.last = action;
  const stock = action === 'restore';
  const force = action === 'force';
  const target = stock ? PACKAGES.stock : GB;
  state.busy = true; update();
  $('retryBtn').hidden = true;
  progress(1);
  status('Working. Keep USB and power connected until the restart is verified.');
  let wake = null;
  try { wake = await navigator.wakeLock?.request('screen'); } catch (_) { /* optional */ }
  try {
    let pkg = state.pkg;
    if (stock) {
      log(`downloading ${target.name} (${target.file})`);
      pkg = state.stock = state.stock || await loadPackage(target);
      log(`${target.name} verified (sha256 ${pkg.sha256})`);
    }
    const access = await midiAccess();
    const up = new GB1Updater(access, log);
    const writes = Math.ceil(pkg.image.length / 512);
    let lastV = 0, lastW = 0;
    const step = (k, a) => {
      if (k === 'start') { log(`starting the update on ${a}`); status('Preparing the update. Keep USB and power connected.'); progress(3); }
      if (k === 'resume') { log(`${a} is in update mode: finishing the write`); status('Resuming the write. Keep USB and power connected.'); progress(12); }
      if (k === 'verify') { if (a - lastV >= 20) { lastV = a; log(`FM-1 checking the package (${a} reads)`); } progress(3 + Math.min(7, a / 15)); }
      if (k === 'loader') { log('switching to the update loader (the USB port restarts)'); status('Switching to update mode. Keep USB and power connected.'); progress(11); }
      if (k === 'write') { if (a - lastW >= 100) { lastW = a; log(`writing (${a} of about ${writes} blocks)`); } status('Writing. Keep USB and power connected.'); progress(12 + 84 * Math.min(1, a / writes)); }
      if (k === 'reboot') { log('write finished; waiting for the FM-1 to restart'); status('Restarting. Keep USB and power connected.'); progress(97); }
      if (k === 'done') log(`restart verified: ${a}`);
    };
    const accept = stock ? (t) => /^(FM-1|miniFM)_0\d\d$/.test(t) : undefined;
    log(`${force ? 'FORCE FLASH ' : ''}${stock ? 'restoring' : 'installing'} ${target.name} (${pkg.product})`);
    const got = await up.installTo(pkg.image, pkg.product, step, { force, accept });
    let version = null;
    const back = await up.connect();
    if (back) {
      back.link.close();
      if (back.info.kind === 'gb1') version = await readGb1Version(back.link.input, back.link.output);
      setDevice(back, version);
    }
    progress(100);
    if (stock) status(`Complete, restart verified: the FM-1 runs ${got} (M-VAVE stock).`, 'ok');
    else status(`Complete, restart verified: the FM-1 runs GB-1 (${got}${version ? ', version ' + version : ''}).`, 'ok');
    log('complete');
  } catch (e) {
    const msg = (MSG[e.code] || 'Error: ') + (e.code === 'mismatch' ? e.detail : e.code && MSG[e.code] ? '' : e.message);
    status(msg, 'bad');
    log(`${e.code || 'error'}: ${e.message}`);
    $('retryBtn').hidden = false;
    $('resumeHelp').open = true;
    progress(0);
  } finally {
    try { await wake?.release(); } catch (_) { /* gone */ }
    state.busy = false; update();
  }
}

$('installBtn').addEventListener('click', () => run('install'));
$('forceBtn').addEventListener('click', () => run('force'));
$('restoreBtn').addEventListener('click', () => {
  if (confirm('Write M-VAVE\'s stock V15 to this FM-1? GB-1 and its saved patches may be lost.')) run('restore');
});
$('retryBtn').addEventListener('click', () => { if (state.last) run(state.last); });

// for tests and debugging: the identity table, as the page applies it
window.gb1install = { classifyIdentity, state };
update();
