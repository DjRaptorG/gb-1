// GB-1: Game Boy (DMG) APU core.
// Pure JS, no DOM, no Web Audio. Runs in an AudioWorklet, in Node, and is
// written so it can be ported line for line to integer-only C later.
//
// Everything chip-side is integer state clocked off the 4,194,304 Hz master
// clock. Only the analog stage (DAC, mixer, high-pass) uses floats, and that
// part will become Q15 fixed point in the C port.
//
// References: Pan Docs (Audio, Audio Registers, Audio Details), blargg's
// dmg_sound notes, and gbdev's "Game Boy Sound Hardware" wiki page.

export const MASTER_CLOCK = 4194304;          // Hz
export const FRAME_SEQ_CYCLES = 8192;         // 512 Hz frame sequencer
export const DRIVER_TICK_CYCLES = 70224;      // one LCD frame, ~59.7275 Hz (VBlank)
export const NOISE_DIVISORS = [8, 16, 32, 48, 64, 80, 96, 112];

// Duty waveforms as the hardware steps them (Pan Docs / gbdev wiki).
export const DUTY_TABLE = [
  [0, 0, 0, 0, 0, 0, 0, 1], // 12.5%
  [1, 0, 0, 0, 0, 0, 0, 1], // 25%
  [1, 0, 0, 0, 0, 1, 1, 1], // 50%
  [0, 1, 1, 1, 1, 1, 1, 0], // 75%
];

// NR32 output level code -> right shift (0 = mute, 1 = 100%, 2 = 50%, 3 = 25%)
const WAVE_SHIFT = [4, 0, 1, 2];

// Register addresses (low byte of 0xFFxx).
export const REG = {
  NR10: 0x10, NR11: 0x11, NR12: 0x12, NR13: 0x13, NR14: 0x14,
  NR21: 0x16, NR22: 0x17, NR23: 0x18, NR24: 0x19,
  NR30: 0x1a, NR31: 0x1b, NR32: 0x1c, NR33: 0x1d, NR34: 0x1e,
  NR41: 0x20, NR42: 0x21, NR43: 0x22, NR44: 0x23,
  NR50: 0x24, NR51: 0x25, NR52: 0x26,
  WAVE: 0x30,
};

/** Tone frequency (Hz) of pulse channel for 11-bit period register x. */
export const pulseFreq = (x) => 131072 / (2048 - x);
/** Tone frequency (Hz) of wave channel for 11-bit period register x. */
export const waveFreq = (x) => 65536 / (2048 - x);

/** Nearest 11-bit period for a frequency, as a GB driver's note table would hold. */
export function periodForFreq(f, wave = false) {
  const base = wave ? 65536 : 131072;
  let x = Math.round(2048 - base / f);
  if (x < 0) x = 0;
  if (x > 2047) x = 2047;
  return x;
}

/** MIDI note (may be fractional) -> nearest 11-bit period. */
export function periodForNote(note, wave = false) {
  return periodForFreq(440 * Math.pow(2, (note - 69) / 12), wave);
}

/** One LFSR clock. Returns new 15-bit state. width7: also copy into bit 6. */
export function lfsrStep(lfsr, width7) {
  const x = (lfsr ^ (lfsr >> 1)) & 1;
  lfsr = (lfsr >> 1) | (x << 14);
  if (width7) lfsr = (lfsr & ~0x40) | (x << 6);
  return lfsr;
}

function makePulse(hasSweep) {
  return {
    kind: 'pulse', hasSweep,
    enabled: false, dac: false,
    duty: 2, dutyPos: 0, timer: 8192, freq: 0,
    vol: 0, envInit: 0, envUp: 0, envPeriod: 0, envTimer: 0,
    lenCounter: 0, lenEnable: 0,
    sweepPeriod: 0, sweepNeg: 0, sweepShift: 0, sweepTimer: 0, sweepEnabled: false,
    shadow: 0, negUsed: false,
    acc: 0, out: 0,
  };
}

export class APU {
  /**
   * @param {number} sampleRate output rate the APU is resampled to
   */
  constructor(sampleRate = 48000) {
    this.ch1 = makePulse(true);
    this.ch2 = makePulse(false);
    this.ch3 = {
      kind: 'wave', enabled: false, dac: false, freq: 0, timer: 8192, pos: 0, buffer: 0,
      level: 0, lenCounter: 0, lenEnable: 0, acc: 0, out: 0,
    };
    this.ch4 = {
      kind: 'noise', enabled: false, dac: false, timer: 8192,
      shift: 0, width7: 0, divCode: 0, lfsr: 0x7fff,
      vol: 0, envInit: 0, envUp: 0, envPeriod: 0, envTimer: 0,
      lenCounter: 0, lenEnable: 0, acc: 0, out: 0,
    };
    this.chans = [this.ch1, this.ch2, this.ch3, this.ch4];
    this.wave = new Uint8Array(32); // 32 x 4-bit samples (16 bytes of wave RAM)
    this.power = true;
    this.volL = 7; this.volR = 7;   // NR50
    this.nr51 = 0xff;               // NR51 panning: bits 4-7 left, 0-3 right
    this.fsStep = 0;
    this.fsCounter = FRAME_SEQ_CYCLES;
    this.grit = true;               // true: point-sampled 4-bit DAC steps; false: cycle-averaged + smoothed
    this.meter = new Float32Array(4);
    this.hpL = 0; this.hpR = 0;     // high-pass "capacitor" per side
    this.lpL = 0; this.lpR = 0;
    this.setSampleRate(sampleRate);
  }

  setSampleRate(sr) {
    this.sampleRate = sr;
    this.cyclesPerSample = MASTER_CLOCK / sr;
    this.cycFrac = 0;
    // DMG output capacitor: charge factor 0.999958 per master cycle (Pan Docs).
    this.hpFactor = Math.pow(0.999958, this.cyclesPerSample);
    // Clean mode smoothing: one-pole low-pass around 12 kHz.
    this.lpCoef = 1 - Math.exp(-2 * Math.PI * Math.min(12000, sr * 0.45) / sr);
  }

  // ---------------------------------------------------------------- registers
  /** Write a sound register. addr is 0x10..0x3F (or 0xFF10..0xFF3F). */
  write(addr, v) {
    addr &= 0xff; v &= 0xff;
    if (addr >= 0x30 && addr <= 0x3f) {
      const i = (addr - 0x30) * 2;
      this.wave[i] = v >> 4; this.wave[i + 1] = v & 15;
      return;
    }
    if (addr === REG.NR52) {
      const on = !!(v & 0x80);
      if (!on && this.power) this._powerOff();
      if (on && !this.power) { this.fsStep = 0; this.fsCounter = FRAME_SEQ_CYCLES; }
      this.power = on;
      return;
    }
    if (!this.power) return;
    const c1 = this.ch1, c2 = this.ch2, c3 = this.ch3, c4 = this.ch4;
    switch (addr) {
      case REG.NR10: {
        c1.sweepPeriod = (v >> 4) & 7; c1.sweepShift = v & 7;
        const neg = (v >> 3) & 1;
        // Clearing negate after a negate-mode calculation disables the channel.
        if (c1.sweepNeg && !neg && c1.negUsed) c1.enabled = false;
        c1.sweepNeg = neg;
        break;
      }
      case REG.NR11: case REG.NR21: {
        const c = addr === REG.NR11 ? c1 : c2;
        c.duty = v >> 6; c.lenCounter = 64 - (v & 63);
        break;
      }
      case REG.NR12: case REG.NR22: case REG.NR42: {
        const c = addr === REG.NR12 ? c1 : addr === REG.NR22 ? c2 : c4;
        c.envInit = v >> 4; c.envUp = (v >> 3) & 1; c.envPeriod = v & 7;
        c.dac = (v & 0xf8) !== 0;
        if (!c.dac) c.enabled = false;
        break;
      }
      case REG.NR13: c1.freq = (c1.freq & 0x700) | v; break;
      case REG.NR23: c2.freq = (c2.freq & 0x700) | v; break;
      case REG.NR33: c3.freq = (c3.freq & 0x700) | v; break;
      case REG.NR14: case REG.NR24: {
        const c = addr === REG.NR14 ? c1 : c2;
        c.freq = (c.freq & 0xff) | ((v & 7) << 8);
        c.lenEnable = (v >> 6) & 1;
        if (v & 0x80) this._triggerPulse(c);
        break;
      }
      case REG.NR30: c3.dac = !!(v & 0x80); if (!c3.dac) c3.enabled = false; break;
      case REG.NR31: c3.lenCounter = 256 - v; break;
      case REG.NR32: c3.level = (v >> 5) & 3; break;
      case REG.NR34:
        c3.freq = (c3.freq & 0xff) | ((v & 7) << 8);
        c3.lenEnable = (v >> 6) & 1;
        if (v & 0x80) {
          c3.enabled = c3.dac;
          if (c3.lenCounter === 0) c3.lenCounter = 256;
          c3.timer = (2048 - c3.freq) * 2 + 6; // DMG: first sample read is delayed slightly
          c3.pos = 0; // buffer keeps the old sample until the first tick, as on DMG
        }
        break;
      case REG.NR41: c4.lenCounter = 64 - (v & 63); break;
      case REG.NR43: c4.shift = v >> 4; c4.width7 = (v >> 3) & 1; c4.divCode = v & 7; break;
      case REG.NR44:
        c4.lenEnable = (v >> 6) & 1;
        if (v & 0x80) {
          c4.enabled = c4.dac;
          if (c4.lenCounter === 0) c4.lenCounter = 64;
          c4.timer = this._noisePeriod();
          c4.lfsr = 0x7fff;
          c4.vol = c4.envInit; c4.envTimer = c4.envPeriod || 8;
        }
        break;
      case REG.NR50: this.volL = (v >> 4) & 7; this.volR = v & 7; break;
      case REG.NR51: this.nr51 = v; break;
      default: break;
    }
  }

  /** Load all 32 wave samples (values 0..15) at once, as 16 writes to wave RAM. */
  loadWave(samples) {
    for (let i = 0; i < 16; i++) {
      this.write(0x30 + i, ((samples[i * 2] & 15) << 4) | (samples[i * 2 + 1] & 15));
    }
  }

  /** Change an 11-bit period without retriggering (NRx3 + NRx4 without bit 7). */
  setPeriod(chIndex, x) {
    const c = this.chans[chIndex];
    const lo = [REG.NR13, REG.NR23, REG.NR33][chIndex];
    const hi = [REG.NR14, REG.NR24, REG.NR34][chIndex];
    this.write(lo, x & 0xff);
    this.write(hi, ((x >> 8) & 7) | (c.lenEnable << 6));
  }

  _powerOff() {
    for (let a = 0x10; a <= 0x25; a++) this.write(a, 0);
    for (const c of this.chans) { c.enabled = false; c.dac = false; }
  }

  _triggerPulse(c) {
    c.enabled = c.dac;
    if (c.lenCounter === 0) c.lenCounter = 64;
    c.timer = (2048 - c.freq) * 4;
    c.vol = c.envInit; c.envTimer = c.envPeriod || 8;
    if (c.hasSweep) {
      c.shadow = c.freq;
      c.sweepTimer = c.sweepPeriod || 8;
      c.sweepEnabled = c.sweepPeriod !== 0 || c.sweepShift !== 0;
      c.negUsed = false;
      if (c.sweepShift) this._sweepCalc(c);
    }
  }

  _sweepCalc(c) {
    const d = c.shadow >> c.sweepShift;
    let nf;
    if (c.sweepNeg) { nf = c.shadow - d; c.negUsed = true; } else nf = c.shadow + d;
    if (nf > 2047) c.enabled = false;
    return nf;
  }

  _noisePeriod() {
    const c = this.ch4;
    if (c.shift >= 14) return 0; // shift 14/15: LFSR receives no clocks
    return NOISE_DIVISORS[c.divCode] << c.shift;
  }

  // ---------------------------------------------------------- frame sequencer
  _clockFrameSequencer() {
    const s = this.fsStep;
    if ((s & 1) === 0) this._clockLength();
    if (s === 2 || s === 6) this._clockSweep();
    if (s === 7) this._clockEnvelope();
    this.fsStep = (s + 1) & 7;
  }

  _clockLength() {
    for (const c of this.chans) {
      if (c.lenEnable && c.lenCounter > 0) {
        c.lenCounter--;
        if (c.lenCounter === 0) c.enabled = false;
      }
    }
  }

  _clockSweep() {
    const c = this.ch1;
    if (--c.sweepTimer <= 0) {
      c.sweepTimer = c.sweepPeriod || 8;
      if (c.sweepEnabled && c.sweepPeriod) {
        const nf = this._sweepCalc(c);
        if (nf <= 2047 && c.sweepShift) {
          c.freq = nf; c.shadow = nf;
          this._sweepCalc(c); // overflow check again with the new value
        }
      }
    }
  }

  _clockEnvelope() {
    for (const c of [this.ch1, this.ch2, this.ch4]) {
      if (c.envPeriod === 0) continue;
      if (--c.envTimer <= 0) {
        c.envTimer = c.envPeriod;
        if (c.envUp && c.vol < 15) c.vol++;
        else if (!c.envUp && c.vol > 0) c.vol--;
      }
    }
  }

  // ------------------------------------------------------------------ clocking
  /** Run the chip for `cycles` master clocks, integrating each channel's 4-bit output. */
  step(cycles) {
    while (cycles > 0) {
      const chunk = cycles < this.fsCounter ? cycles : this.fsCounter;
      this._runChannels(chunk);
      this.fsCounter -= chunk; cycles -= chunk;
      if (this.fsCounter === 0) { this.fsCounter = FRAME_SEQ_CYCLES; this._clockFrameSequencer(); }
    }
  }

  _runChannels(n) {
    // CH1 + CH2: pulse. Duty position advances every (2048 - x) * 4 cycles.
    for (let k = 0; k < 2; k++) {
      const c = k === 0 ? this.ch1 : this.ch2;
      if (!c.enabled) { c.out = 0; continue; }
      const dt = DUTY_TABLE[c.duty];
      let out = dt[c.dutyPos] ? c.vol : 0, t = n, acc = 0;
      while (t > 0) {
        const s = t < c.timer ? t : c.timer;
        acc += s * out; t -= s; c.timer -= s;
        if (c.timer === 0) {
          c.timer = (2048 - c.freq) * 4;
          c.dutyPos = (c.dutyPos + 1) & 7;
          out = dt[c.dutyPos] ? c.vol : 0;
        }
      }
      c.acc += acc; c.out = out;
    }
    // CH3: wave. Position advances every (2048 - x) * 2 cycles.
    {
      const c = this.ch3;
      if (!c.enabled) c.out = 0;
      else {
        const sh = WAVE_SHIFT[c.level];
        let out = c.buffer >> sh, t = n, acc = 0;
        while (t > 0) {
          const s = t < c.timer ? t : c.timer;
          acc += s * out; t -= s; c.timer -= s;
          if (c.timer === 0) {
            c.timer = (2048 - c.freq) * 2;
            c.pos = (c.pos + 1) & 31;
            c.buffer = this.wave[c.pos];
            out = c.buffer >> sh;
          }
        }
        c.acc += acc; c.out = out;
      }
    }
    // CH4: noise. LFSR clocks every divisor << shift cycles; output is inverted bit 0.
    {
      const c = this.ch4;
      if (!c.enabled) c.out = 0;
      else {
        let out = (c.lfsr & 1) ? 0 : c.vol, t = n, acc = 0;
        if (c.timer === 0) acc = n * out; // shift 14/15: frozen
        else {
          while (t > 0) {
            const s = t < c.timer ? t : c.timer;
            acc += s * out; t -= s; c.timer -= s;
            if (c.timer === 0) {
              c.timer = this._noisePeriod() || 0x7fffffff;
              c.lfsr = lfsrStep(c.lfsr, c.width7);
              out = (c.lfsr & 1) ? 0 : c.vol;
            }
          }
        }
        c.acc += acc; c.out = out;
      }
    }
  }

  /** Current 4-bit digital output (0..15) of channel i (0..3). */
  digital(i) { return this.chans[i].out; }

  // --------------------------------------------------------------- rendering
  /**
   * Render n samples, ADDING into outL/outR starting at offset, scaled by gain.
   * DAC: digital 0..15 -> analog +1..-1 (when the DAC is on), mixed per NR51,
   * scaled by NR50, then the output capacitor high-pass.
   */
  render(outL, outR, offset, n, gain = 1) {
    const chans = this.chans, meter = this.meter, grit = this.grit;
    const panL = this.nr51 >> 4, panR = this.nr51 & 15;
    for (let i = 0; i < n; i++) {
      this.cycFrac += this.cyclesPerSample;
      const cyc = this.cycFrac | 0;
      this.cycFrac -= cyc;
      for (let k = 0; k < 4; k++) chans[k].acc = 0;
      this.step(cyc);
      let l = 0, r = 0;
      for (let k = 0; k < 4; k++) {
        const c = chans[k];
        const d = grit ? c.out : c.acc / cyc;
        if (d > meter[k]) meter[k] = d;
        if (!c.dac) continue;
        const a = 1 - d / 7.5; // DAC: 0 -> +1, 15 -> -1 (the DMG DACs are inverting)
        if (panL & (1 << k)) l += a;
        if (panR & (1 << k)) r += a;
      }
      l *= (this.volL + 1) / 32; // /8 for NR50, /4 for four channels
      r *= (this.volR + 1) / 32;
      // High-pass (DC blocking capacitor).
      let ol = l - this.hpL; this.hpL = l - ol * this.hpFactor;
      let or = r - this.hpR; this.hpR = r - or * this.hpFactor;
      if (!grit) {
        this.lpL += (ol - this.lpL) * this.lpCoef; ol = this.lpL;
        this.lpR += (or - this.lpR) * this.lpCoef; or = this.lpR;
      }
      outL[offset + i] += ol * gain;
      outR[offset + i] += or * gain;
    }
  }

  /** True when nothing can make sound until the next register write. */
  isQuiet() {
    const q = (c) => !c.enabled || (c.vol === 0 && !(c.envUp && c.envPeriod));
    return q(this.ch1) && q(this.ch2) && q(this.ch4) &&
      (!this.ch3.enabled || this.ch3.level === 0) &&
      Math.abs(this.hpL - this._lastL()) < 1e-4 && Math.abs(this.hpR - this._lastR()) < 1e-4;
  }
  /** The output capacitor already charged to the current routing (no thump), the low-pass at rest. C gb_apu_settle. */
  settle() { this.hpL = this._lastL(); this.hpR = this._lastR(); this.lpL = 0; this.lpR = 0; }
  _lastL() { return this._steadyLevel(this.nr51 >> 4, this.volL); }
  _lastR() { return this._steadyLevel(this.nr51 & 15, this.volR); }
  _steadyLevel(pan, vol) {
    let s = 0;
    for (let k = 0; k < 4; k++) if (this.chans[k].dac && (pan & (1 << k))) s += 1;
    return s * (vol + 1) / 32;
  }
}
