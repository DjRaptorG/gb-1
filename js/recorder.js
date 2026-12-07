// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// GB-1's take recorder for the web synth: the same REC / PLAY / overdub / undo / loop or once rules as the
// firmware's (firmware/src/gb1_take.c), so a take behaves the same on both. Pure: no DOM, no clock of its own;
// every call gets `now` in milliseconds, and a sink does the playing:
//   sink.noteOn(note, vel), sink.noteOff(note)  playback notes
//   sink.apply(ev)                              any other event (slot, CC, bend, patch edit)
//   sink.snapshot() -> any, sink.restore(snap)  the patch a take starts with, put back at each pass
//   sink.state(rec)                             the state changed (optional)

export const TAKE_MAX = 2000;
export const EV = { ON: 1, OFF: 2, SLOT: 3, CC: 4, BEND: 5, PATCH: 6 };
export const ST = { STOP: 'STOP', ARMED: 'ARMED', REC: 'REC', PLAY: 'PLAY', DUB: 'DUB' };

export class Recorder {
  constructor(sink) {
    this.sink = sink;
    this.events = []; // {t, type, a, b, layer}, in time order
    this.len = 0; this.state = ST.STOP; this.once = false; this.top = 0;
    this.t0 = 0; this.pass = 0; this.ip = 0; this.params = false; this.snap = null;
    this.pbHeld = new Set(); this.liveHeld = new Set();
    this.full = false;
    this.unsaved = false;   // recorded, overdubbed or undone since it was saved or loaded
    this.chainHook = null;  // (now) => bool: a chain plays (js/chain.js); at a take's end it sets up the next pass
  }

  _set(s) { this.state = s; if (this.sink.state) this.sink.state(this); }

  _release() {
    for (const n of this.pbHeld) this.sink.noteOff(n);
    this.pbHeld.clear();
  }

  _restore() { if (this.params) this.sink.restore(this.snap); }

  _apply(e) {
    if (e.type === EV.ON) { this.sink.noteOn(e.a, e.b); this.pbHeld.add(e.a); }
    else if (e.type === EV.OFF) { if (this.pbHeld.delete(e.a)) this.sink.noteOff(e.a); }
    else this.sink.apply(e);
  }

  _put(t, type, a, b) {
    let i = this.events.length;
    while (i > 0 && this.events[i - 1].t > t) i--;
    this.events.splice(i, 0, { t, type, a, b, layer: this.top });
    if (i <= this.ip && (this.state === ST.DUB || this.state === ST.PLAY)) this.ip++;
    if (type >= EV.SLOT) this.params = true;
  }

  _closeHeld(t) {
    for (const n of this.liveHeld) this._put(t, EV.OFF, n, 0);
    this.liveHeld.clear();
  }

  _startPlay(now) {
    if (!this.events.length) { this._set(ST.STOP); return; }
    this.pass = now; this.ip = 0;
    this._restore();
    this._set(ST.PLAY);
    this.run(now);
  }

  _stop() { this._release(); this.ip = 0; this._set(ST.STOP); }

  _endRec(now, play) {
    this.len = Math.max(1, now - this.t0);
    this.unsaved = true;
    this._closeHeld(this.len);
    if (play) this._startPlay(now); else this._stop();
  }

  _endDub(now, play) {
    const pos = now - this.pass;
    this._closeHeld(Math.min(pos, this.len));
    this.unsaved = true;
    this._set(ST.PLAY);
    if (!play) this._stop();
  }

  _full(now) {
    this.full = true;
    if (this.state === ST.REC) this._endRec(now, false);
    else if (this.state === ST.DUB) this._endDub(now, true);
  }

  /** Live input (keys, MIDI, edits), before it acts. Returns nothing; playback never calls this. */
  input(now, type, a, b = 0) {
    if (this.state === ST.ARMED) {
      if (type !== EV.ON) return;
      this.events = []; this.len = 0; this.ip = 0; this.top = 0; this.params = false; this.full = false;
      this.t0 = now; this.snap = this.sink.snapshot();
      this.liveHeld.clear();
      this._set(ST.REC);
    }
    let t;
    if (this.state === ST.REC) t = now - this.t0;
    else if (this.state === ST.DUB) t = Math.min(now - this.pass, this.len - 1);
    else return;
    if (type === EV.OFF) {
      if (!this.liveHeld.has(a)) return;
      this.liveHeld.delete(a);
    } else if (this.events.length + this.liveHeld.size + 2 > TAKE_MAX) { this._full(now); return; }
    if (type === EV.ON) {
      if (this.liveHeld.has(a)) { this.liveHeld.delete(a); this._put(t, EV.OFF, a, 0); }
      this.liveHeld.add(a);
    }
    this._put(t, type, a, b);
  }

  rec(now) {
    switch (this.state) {
      case ST.STOP: this._set(ST.ARMED); break;
      case ST.ARMED: this._set(ST.STOP); break;
      case ST.REC: this._endRec(now, true); break;
      case ST.PLAY: this.top++; this.liveHeld.clear(); this._set(ST.DUB); break;
      case ST.DUB: this._endDub(now, true); break;
    }
  }

  play(now) {
    switch (this.state) {
      case ST.STOP: this._startPlay(now); break;
      case ST.ARMED: this._set(ST.STOP); break;
      case ST.REC: this._endRec(now, false); break;
      case ST.PLAY: this._stop(); break;
      case ST.DUB: this._endDub(now, false); break;
    }
  }

  /** Call often (every few ms): plays what is due and handles the end of the take. */
  run(now) {
    if (this.state !== ST.PLAY && this.state !== ST.DUB) return;
    for (;;) {
      const pos = now - this.pass;
      while (this.ip < this.events.length && this.events[this.ip].t <= pos) this._apply(this.events[this.ip++]);
      if (pos < this.len) return;
      this._release();
      if (this.state === ST.DUB) this._closeHeld(this.len);
      if (this.chainHook) { if (this.chainHook(now)) continue; return; }   // a chain: its next pass, seamless
      if (this.once) { if (this.state === ST.DUB) this._endDub(now, false); else this._stop(); return; }
      this.pass += this.len;
      if (now - this.pass >= this.len) this.pass = now;
      this.ip = 0;
      this._restore();
    }
  }

  /** REC held while a take loops: a new take instead of an overdub. The layer just begun goes, playback stops,
   *  REC arms. Returns false when there was nothing looping. */
  recNew(now) {
    if (this.state === ST.DUB) { this._endDub(now, false); this._dropTop(); }
    else if (this.state === ST.PLAY) this._stop();
    else return false;
    this._set(ST.ARMED);
    return true;
  }

  _dropTop() {
    this.events = this.events.filter((e) => e.layer !== this.top);
    this.params = this.events.some((e) => e.type >= EV.SLOT);
    if (this.top) this.top--;
  }

  /** The last overdub layer goes. Returns false when there is none (or while recording). */
  undo(now) {
    if (this.state === ST.REC || this.state === ST.DUB || this.state === ST.ARMED || !this.top) return false;
    this.events = this.events.filter((e) => e.layer !== this.top);
    this.params = this.events.some((e) => e.type >= EV.SLOT);
    this.top--;
    this._release();
    const pos = now - this.pass;
    this.ip = 0;
    if (this.state === ST.PLAY) while (this.ip < this.events.length && this.events[this.ip].t <= pos) this.ip++;
    if (this.sink.state) this.sink.state(this);
    return true;
  }

  position(now) {
    if (this.state === ST.REC) return now - this.t0;
    if (this.state === ST.PLAY || this.state === ST.DUB) return now - this.pass;
    return 0;
  }

  /** The take as JSON (a slot in localStorage, or an exported file). */
  toJSON() {
    return { format: 'gb1-take', version: 1, len: this.len, once: this.once ? 1 : 0, snap: this.snap,
      events: this.events.map((e) => [e.t, e.type, e.a, e.b]) };
  }

  /** Load a take (from toJSON). Throws on a file that is not one. Stops playback first. */
  load(obj) {
    if (this.state === ST.REC || this.state === ST.DUB) throw new Error('recording');
    this.read(obj, false);
  }

  /** The take in, as load() does; chain: as a chain's next step, playback and state left as they are. */
  read(obj, chain) {
    if (!obj || obj.format !== 'gb1-take' || !Array.isArray(obj.events) || !(obj.len > 0)) throw new Error('not a GB-1 take');
    const ev = obj.events.slice(0, TAKE_MAX).map(([t, type, a, b]) => ({ t: Math.max(0, Math.floor(+t) || 0), type: +type, a, b, layer: 0 }))
      .filter((e) => e.type >= EV.ON && e.type <= EV.PATCH).sort((x, y) => x.t - y.t);
    if (!chain) this._stop();
    this.events = ev; this.ip = 0; this.unsaved = false; this.len = Math.max(+obj.len, ev.length ? ev[ev.length - 1].t + 1 : 1);
    this.once = !!obj.once; this.snap = obj.snap ?? null; this.top = 0; this.full = false;
    this.params = ev.some((e) => e.type >= EV.SLOT);
    if (this.sink.state) this.sink.state(this);
  }
}

/** Two presses for anything that overwrites or empties a kept slot: ask(what, slot, now) is false the first time
 *  (ask the question) and true for the same question again within `ms` (do it). Same as the firmware's confirmed(). */
export class Confirm {
  constructor(ms = 3000) { this.ms = ms; this.what = null; this.slot = -1; this.until = 0; }
  ask(what, slot, now) {
    if (this.what === what && this.slot === slot && now < this.until) { this.what = null; return true; }
    this.what = what; this.slot = slot; this.until = now + this.ms;
    return false;
  }
  waiting(now) { return this.what !== null && now < this.until; }
  cancel() { this.what = null; }
}
