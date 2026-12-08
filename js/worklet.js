// GB-1 AudioWorklet: hosts the pure engine (engine.js + apu.js) on the audio thread.
import { GBSynth } from './engine.js';

class GB1Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.synth = new GBSynth(sampleRate, { mode: 'authentic' });
    this.scope = new Float32Array(1024);
    this.scopePos = 0;
    this.sinceViz = 0;
    this.port.onmessage = (e) => this.onMessage(e.data);
    this.synth.onStep = (step) => this.port.postMessage({ type: 'seqStep', step });
    this.synth.onChain = (m) => this.port.postMessage({ type: 'chain', m });
  }

  onMessage(m) {
    const s = this.synth;
    switch (m.type) {
      case 'noteOn': s.noteOn(m.note, m.vel); break;
      case 'noteOff': s.noteOff(m.note); break;
      case 'patch': s.setPatch(m.patch); break;
      case 'mode': s.allOff(); s.setMode(m.mode, m.voices); s.setPatch(s.patch); break;
      case 'bend': s.setBend(m.value); break;
      case 'mod': s.setMod(m.value); break;
      case 'bendRange': s.setBendRange(m.value); break;
      case 'sustain': s.setSustain(m.on); break;
      case 'grit': s.setGrit(m.on); break;
      case 'master': s.setMaster(m.value); break;
      case 'allOff': s.allOff(); break;
      case 'chirp': s.chirp(m.name); break;
      case 'chirpOn': s.chirpOn = !!m.on; break;
      case 'pattern': s.setPattern(Uint8Array.from(m.bytes)); break;
      case 'lanePatches': s.setLanePatches(m.lanes, m.drums); break;
      case 'chainPlay': s.chainPlay({ ...m.cfg, res: m.cfg.res.map((r) => (r.bytes ? { ...r, bytes: Uint8Array.from(r.bytes) } : r)) }); break;
      case 'chainQueue': s.chainQueue(m.next); break;
      case 'chainJump': s.chainJump(); break;
      case 'chainHalt': s.chainHalt(); break;
      case 'seqPlay': if (m.on) s.seqStart(); else s.seqStop(); this.port.postMessage({ type: 'seqState', playing: s.seq.playing }); break;
      default: break;
    }
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0], R = out[1] || out[0];
    const n = L.length;
    this.synth.render(L, R, n);
    for (let i = 0; i < n; i++) { this.scope[this.scopePos] = (L[i] + R[i]) * 0.5; this.scopePos = (this.scopePos + 1) & 1023; }
    this.sinceViz += n;
    if (this.sinceViz >= 1536) {
      this.sinceViz = 0;
      const snap = new Float32Array(1024);
      for (let i = 0; i < 1024; i++) snap[i] = this.scope[(this.scopePos + i) & 1023];
      this.port.postMessage({ type: 'viz', scope: snap, meters: this.synth.takeMeters(), voices: this.synth.activeVoices() }, [snap.buffer]);
    }
    return true;
  }
}

registerProcessor('gb1-processor', GB1Processor);
