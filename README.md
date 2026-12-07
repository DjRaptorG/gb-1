# GB-1

**A Game Boy (DMG) sound chip you play as a synth, in the browser and on the M-VAVE FM-1.**

GB-1 emulates the original Game Boy's audio unit (the APU) and turns it into a "pick a patch, play it on the keys"
chip synth, in the spirit of putchdev's OPN-1 and SID-1 firmwares for the M-VAVE FM-1. It is not a tracker or a
groovebox. The web version is the sound-design prototype, and later the patch manager; the FM-1 firmware
(`firmware/`, [below](#fm-1-firmware)) runs the same chip and driver, ported to integer C.

By [Amy (DjRaptorG)](https://github.com/DjRaptorG) for [Rai](https://github.com/tsali).

## Run it

Plain static files, no build step, no dependencies. Serve the folder over HTTP (an AudioWorklet will not load from
`file://`):

```sh
python3 -m http.server 8000
# open http://localhost:8000/
```

It runs as-is from GitHub Pages or any static host (all paths are relative). Chrome and Edge give you WebMIDI;
Firefox and Safari play from the computer keyboard and the on-screen keys.

## The chip

`js/apu.js` is the core: pure JavaScript, no DOM, no Web Audio, written to be ported line for line to C.

- **Clocked like the hardware.** Every channel timer counts the real 4,194,304 Hz master clock. The output is
  resampled to the AudioContext rate by integrating each channel's 4-bit output over each sample period.
- **Frame sequencer** at 512 Hz: length counters at 256 Hz, CH1 sweep at 128 Hz, envelopes at 64 Hz.
- **CH1 and CH2, pulse.** Duty 12.5 / 25 / 50 / 75 %, period register `x` (11 bit), tone `131072 / (2048 - x)` Hz.
  CH1 has the frequency sweep (time, direction, shift), with the shadow register, the overflow check that silences
  the channel, and the negate-mode quirk.
- **Volume envelope** on CH1, CH2 and CH4: initial volume 0 to 15, up or down, period 0 to 7 (n / 64 s per step).
- **CH3, wave.** 32 four-bit samples (16 bytes of wave RAM), output level mute / 100 / 50 / 25 %, tone
  `65536 / (2048 - x)` Hz.
- **CH4, noise.** The LFSR in 15-bit and 7-bit modes, clock shift 0 to 15 and divisor code 0 to 7 (8, 16, 32, 48,
  64, 80, 96, 112). Shifts 14 and 15 stop the LFSR, as on hardware.
- **Length counters** (64 steps, 256 for wave), optional per patch.
- **Mixer.** Each DAC maps 0..15 to an analog level, NR51 routes channels to left and right, NR50 sets the master
  volume, and the output capacitor high-pass (0.999958 per master clock, from Pan Docs) removes the DC.
- **DMG GRIT** (on by default) point-samples the 4-bit DAC steps with no smoothing, so you hear the aliasing and the
  stair steps. Off, each sample is the average over its master clocks plus a gentle 12 kHz low-pass: a cleaner
  sound from the same chip.

The engine (`js/engine.js`) is the sound driver on top. It writes registers on note events and on a **64 Hz driver
frame** (65,536 master clocks, the envelope clock's rate), the way a GB music driver runs from an interrupt:

- MIDI notes go to the **nearest 11-bit period**. The slight detune that leaves is authentic.
- **Pitch bend, vibrato, arpeggio and portamento** are all done by rewriting the period register each frame. CH1
  leaves its period to the sweep unit when the patch sweeps.
- The driver keeps the DACs on between notes (volume 0) so notes do not pop, and releases a note by retriggering
  the envelope downward from its current volume. CH3 has no envelope, so its release steps the output level
  100 > 50 > 25 > off in software.

## Modes

- **AUTHENTIC**: one APU, four real channels, mono with legato (last-note priority, held notes come back when you
  let go). The patch decides which channels sound on each note, for example pulse plus wave as a layer.
- **POLY**: N independent APUs (default 6), each rendering the patch's channel stack for one note. A new note takes
  the voice that was released longest ago, otherwise it steals the oldest.

## Playing

- **On-screen keyboard**: two octaves, multi-touch, slide across keys. Lower on a key plays louder.
- **Computer keyboard**: `Z S X D C V G B H N J M , L . ; /` is the lower octave and a bit,
  `Q 2 W 3 E R 5 T 6 Y 7 U I 9 O 0 P` the upper. `-` and `=` (or Left and Right) shift octave, Up and Down change
  patch, Esc is panic.
- **WebMIDI**: note on and off, velocity (sets the envelope's initial volume, or the wave output level for soft
  notes), pitch bend (2 semitones, settable on the page or with RPN 0), program change (patch number, factory then
  user), mod wheel and the CC map below.

### MIDI CC map

The map lives in `CC_MAP` in `js/ui.js`. It is meant to be what the FM-1's knobs send later.

| CC | Controls | Scaling |
| --- | --- | --- |
| 1 | Mod wheel: adds vibrato | 0 to 1 semitone, starts at once |
| 5 | Portamento time | 0 to 63 frames |
| 6, 100, 101 | RPN 0: pitch bend range | 0 to 24 semitones |
| 7 | Master volume (NR50) | 0 to 7 |
| 10 | Pan, all channels | left / both / right |
| 64 | Sustain pedal | on at 64 |
| 70 | CH1 duty | 4 steps |
| 71 | CH2 duty | 4 steps |
| 72 | Release | 0 to 7 |
| 73 | Envelope initial volume, CH1 / CH2 / CH4 | 0 to 15 |
| 74 | Envelope period, CH1 / CH2 / CH4 | 0 to 7 |
| 75 | CH1 sweep shift | 0 to 7 |
| 76 | CH1 sweep time | 0 to 7 |
| 77 | Vibrato depth | 0 to 15 |
| 78 | Vibrato rate | 0 to 15 |
| 79 | Arpeggio speed | 1 to 15 frames per step |
| 80 | Arpeggio on / off | on at 64 |
| 81 | CH3 output level | mute / 100 / 50 / 25 % |
| 82 | CH4 clock shift | 0 to 15 |
| 83 | CH4 7-bit LFSR | on at 64 |
| 84 | CH2 fine detune | -50 to +50 cents |
| 120, 123 | All sound / notes off | |

## Patches

29 factory patches: thin, quarter, brick, echo, octave, saw and buzz leads; square, wave, bouncy and pluck basses;
wave and swell pads, flute, chip organ, pluck keys, hollow bell; major and minor arp chords and an arp stab; jump,
laser, power up, coin and menu blip effects; hat, snare, kick and tom.

The editor shows every parameter, with a 32-step wave drawer for CH3, a live scope and a meter per channel.
**SAVE TO USER** keeps a patch in this browser (localStorage). **EXPORT BANK** / **EXPORT PATCH** write JSON files
and **IMPORT JSON** reads them back (a bank file, an array of patches, or one patch).

### Patch JSON

Every value is a small integer, and the JSON maps 1:1 to a 64-byte frame (below) so the same patches can live in
FM-1 flash. Units: frames are the 64 Hz driver frame (15.6 ms).

```jsonc
{
  "name": "ECHO LEAD",            // up to 12 ASCII characters, stored upper case
  "category": 0,                  // 0 lead, 1 bass, 2 pad, 3 pluck, 4 chord, 5 fx, 6 drum, 7 keys
  "ch1": { "on": 1, "duty": 2, "vol": 13, "envUp": 0, "envPeriod": 0,
           "sweepPeriod": 0, "sweepNeg": 0, "sweepShift": 0,
           "length": 0, "pan": 3, "coarse": 0, "fine": 0, "delay": 0, "fixed": 0 },
  "ch2": { "on": 1, "duty": 2, "vol": 6, "envUp": 0, "envPeriod": 0,
           "length": 0, "pan": 1, "coarse": 0, "fine": 6, "delay": 8, "fixed": 0 },
  "ch3": { "on": 0, "level": 1, "wave": [0, 1, 2, "... 32 values 0..15"],
           "length": 0, "pan": 3, "coarse": 0, "fine": 0, "delay": 0, "fixed": 0 },
  "ch4": { "on": 0, "vol": 12, "envUp": 0, "envPeriod": 2, "shift": 2, "width7": 0, "divisor": 0,
           "keyTrack": 0, "length": 0, "pan": 3, "delay": 0 },
  "vib": { "depth": 2, "rate": 11, "delay": 20 },
  "porta": 0,
  "arp": { "on": 0, "speed": 1, "notes": [0, 4, 7] },
  "release": 2, "velSens": 1, "legato": 1
}
```

| Field | Range | Meaning |
| --- | --- | --- |
| `duty` | 0 to 3 | 12.5 / 25 / 50 / 75 % |
| `vol`, `envUp`, `envPeriod` | 0 to 15, 0 or 1, 0 to 7 | NRx2: initial volume, direction, n / 64 s per step (0 holds) |
| `sweepPeriod`, `sweepNeg`, `sweepShift` | 0 to 7, 0 or 1, 0 to 7 | NR10 |
| `length` | 0 to 64 (wave 0 to 255) | 0 off, else n / 256 s |
| `pan` | 0 to 3 | bit 1 left, bit 0 right (NR51) |
| `coarse`, `fine` | -24 to 24 semitones, -50 to 50 cents | detune between layered channels |
| `delay` | 0 to 255 frames | the channel starts (and stops) this late: echo |
| `fixed` | 0 to 127 | 0 follows the keys, else always this note (drums) |
| `level` | 0 to 3 | NR32: mute / 100 / 50 / 25 % |
| `wave` | 32 x 0 to 15 | wave RAM |
| `shift`, `width7`, `divisor` | 0 to 15, 0 or 1, 0 to 7 | NR43 |
| `keyTrack` | 0 or 1 | noise clock follows the keys |
| `vib.depth`, `vib.rate`, `vib.delay` | 0 to 15 (1/8 semitone), 0 to 15 (r / 2 Hz), 0 to 255 frames | triangle vibrato |
| `porta` | 0 to 255 frames | glide time |
| `arp.speed`, `arp.notes` | 1 to 15 frames per step, up to 4 offsets of -48 to 48 | GB chord arpeggio (speed 1 = 64 Hz) |
| `release` | 0 to 7 | 0 cuts, else the release envelope period |
| `velSens`, `legato` | 0 or 1 | velocity to volume; mono legato in AUTHENTIC |

Exported bank files also carry each patch's 64 bytes as hex (`bytes`). The page shows them under "Patch bytes".

### 64-byte patch frame

`packPatch` and `unpackPatch` in `js/engine.js`. The tests check that every factory patch round-trips exactly.
Several bytes are the hardware register values themselves.

| Byte | Contents |
| --- | --- |
| 0 to 11 | name, ASCII, space padded |
| 12 | flags: bit 0 to 3 CH1 to CH4 on, bit 4 arp on, bit 5 velocity, bit 6 legato |
| 13 | category << 4, release |
| 14 | CH1 NR10 (sweep) |
| 15 | CH1 NR12 (envelope) |
| 16 | CH1 duty << 4, pan |
| 17 to 21 | CH1 length, coarse (int8), fine (int8), delay, fixed note |
| 22 | CH2 NR22 |
| 23 | CH2 duty << 4, pan |
| 24 to 28 | CH2 length, coarse, fine, delay, fixed note |
| 29 | CH3 level << 4, pan |
| 30 to 34 | CH3 length, coarse, fine, delay, fixed note |
| 35 to 50 | CH3 wave RAM (16 bytes, first sample in the high nibble) |
| 51 | CH4 NR42 |
| 52 | CH4 NR43 |
| 53 | CH4 key track << 4, pan |
| 54, 55 | CH4 length, delay |
| 56 | vibrato depth << 4, rate |
| 57 | vibrato delay |
| 58 | portamento |
| 59 | arp note count << 4, arp speed |
| 60 to 63 | arp notes (int8) |

## Tests and demos

```sh
node tests/apu.test.mjs
```

The tests render known register settings with the pure core and check: frequency by zero crossings (pulse and
wave), the four duty ratios, envelope step timing (65,536 master clocks per step per period unit), the LFSR periods
(32767 for 15-bit, 127 for 7-bit, also through CH4 itself), sweep up, down and overflow, length timing, the 64-byte
round trip, that every factory patch renders in both modes, and that the arpeggio steps once per 64 Hz frame.

```sh
node tools/render-demos.mjs demos/
```

renders short WAV demos (22,050 Hz mono) offline from the same core: arp chords, wave bass with echo lead, noise
drums, sweep effects and a POLY pad.

`window.gb1` in the page is a small automation and debug hook (`gb1.noteOn(60)`, `gb1.selectPatch('KICK')`,
`gb1.setMode('poly', 6)`, `gb1.state()`).

## Files

| File | What |
| --- | --- |
| `index.html`, `css/style.css` | the page |
| `js/apu.js` | the DMG APU core (pure, portable) |
| `js/engine.js` | the driver: voices, modes, modulation, patch format, 64-byte frame |
| `js/worklet.js` | the AudioWorkletProcessor hosting the engine |
| `js/patches.js` | the factory bank |
| `js/ui.js` | editor, keyboards, WebMIDI, library |
| `tests/apu.test.mjs` | Node tests |
| `tools/render-demos.mjs` | offline WAV renderer |
| `firmware/`, `build.sh`, `tools/*.py`, `tools/gen_factory.mjs`, `tests/fw/`, `docs/` | the FM-1 firmware (below) |

## FM-1 firmware

Version 0.1, the first build. It compiles and passes every check of the build and every test that runs on a
computer, but **it has not yet run on a real FM-1**: the sound, the screen, the knobs, saving to flash and MIDI
over USB are untested on hardware. Treat it as a test build until someone has played it.

### What it is

The same chip and driver as the web page, ported to integer C on the FM-1's platform (Felucca, by way of SID-1):

- `firmware/src/gb_apu.c` is `js/apu.js` in C, with no float, no 64-bit division and no allocation. Every
  channel's timer still counts the 4,194,304 Hz master clock (period `2048 - x`, 131072 / 65536 Hz bases, the LFSR
  clocked at `divisor << shift`), but the renderer takes a sample's worth of cycles (95 or 96 at 44.1 kHz) at a
  time and only handles the timer expiries inside it; the frame sequencer splits a buffer at the exact cycle it
  ticks. The DACs, NR51, NR50, the output capacitor and the clean mode's 12 kHz low-pass are fixed point (Q14 per
  chip, Q15 out). The render loop runs from RAM.
- `firmware/src/gb1.c` is `js/engine.js` in C: AUTHENTIC (one APU, mono legato) and POLY (1 to 8 APUs, default 6,
  the voice released longest ago or else the oldest), the 64 Hz driver frame for vibrato, arpeggio, portamento,
  pitch bend and the wave channel's software release, per-channel delays, fixed notes and noise key tracking.
  Pitches are kept in 1/256 semitones and turned into periods with tables (`tools/gen_gb_tables.py`).
- The main loop is the only writer of a register write queue that the audio interrupt drains before it renders,
  as SID-1 does. Register writes therefore land on the next 5.8 ms audio buffer, so a driver frame can be up to
  one buffer early or late (SID-1 works the same way at 50 Hz).
- A library of 128 slots in flash, starting with the 29 factory patches. `firmware/src/gb1_factory.h` is written
  by `tools/gen_factory.mjs` straight from `js/patches.js` and `packPatch`, and the tests fail if it falls out of
  step, so the two banks cannot drift.

Deliberate differences from the web version:

- The FM-1's keys have no velocity, so they play at full velocity (the patch's volume as set). MIDI notes keep
  their velocity.
- When a voice wakes from silence, its output capacitor starts settled to its new routing. The web engine renders
  the NR51 change of a patch's first note as a full-scale thump (a real DMG would have settled while idle).

### The panel

| Control | What it does |
| --- | --- |
| Keys, OCT- OCT+ | play, three octaves each way. OCT- held at power-on is the USB rescue |
| PRESETS | the library slot (empty ones skipped) |
| SAVE | keep the patch as edited in its slot, and the global settings |
| HOME | PULSE 1: duty, volume, envelope (down / hold / up and its period), pan. Again: SWEEP: time, shift (minus is down), CH1 length, release |
| ENV | PULSE 2: duty, volume, envelope, pan. Again: TUNE: coarse, fine, delay, fixed note of the channel ALGORITHM picks |
| EDIT | WAVE: level, shape, length, pan. Again: WAVE DRAW: step and value (ALGORITHM moves the step) |
| FX | NOISE: volume, envelope, clock shift, divisor. Again: NOISE 2: 7-bit, key tracking, length, pan |
| LFO | MOD: vibrato depth, rate, delay, portamento |
| ARP | ARP: speed and notes 2 to 4 (ALGORITHM: off or 1 to 4 notes). Again: PATCH: note 1, velocity, legato, type |
| GLO | GLOBAL: mode (AUTH / POLY), voices, grit, bend range, and the audio load. Again: MASTER (NR50) |
| SEL | turns the page's channel on or off |
| SELECT | steps through the pages |
| PLAY | all notes off |

### MIDI

Notes on every channel; program change picks a library slot; pitch bend (2 semitones, RPN 0 sets up to 24); the
CC map above (mod wheel, portamento, master, pan, sustain, CCs 70 to 84, 120 and 123), on channels 1 to 15 and on
16 where it does not clash with the page's CCs below. The FM-1 sends nothing for its own knobs; it sends `28 s`
on channel 16 when the slot changes, and the replies below.

### Patch transfer (channel 16 CCs, no SysEx)

SysEx belongs to the updater, so the page and the FM-1 talk in control changes on channel 16, exactly as SID-1's
page does (SID-1's `docs/MIDI.md`), with GB-1's 64-byte frame in place of SID-1's 50 bytes. 14-bit values travel as
a low 7 bits and a high 7 bits.

| Page sends | FM-1 replies |
| --- | --- |
| `1F 0` | `1B 3` (3 is GB-1; SID-1 is 2), then `1C` major, `1D` minor, `1E` patch of the version (`1C 127`: a DEV build) |
| `5B s`, 64 x (`52 lo`, `53 hi`), `54`, `55` | Store the frame in slot s. The checksum is the bytes' sum mod 2^14. Reply `3E s` taken, `3F s` refused |
| `50 s`, the same frame | Play it now as slot s's patch (not stored; shown as edited). Reply `56 s` taken, `57 s` refused |
| `5C s` | Read slot s: `30 s`, its 64 bytes as `32 lo` `33 hi` pairs, `34 lo` `35 hi`. Empty: `36 s` |
| `5D 0` | Read the patch playing: `37 s`, the bytes and the checksum, then `38 e` (1: edited) |
| `5E s` | Empty slot s. Reply `3D s` |
| `4E 0` | Keep the library and the settings in flash. Reply `6E 4E` at once, then `4D r` (0 kept, 4 erase failed, 5 write failed). The sound drops out for a moment |

The FM-1 sends `3C s` when the patch playing changes on the FM-1 itself (PRESETS, a knob, a program change, a CC),
at most every 200 ms. Whatever frame it takes, it first makes safe exactly as the page's `normalizePatch` would.
A slot is empty when its first byte is 0.

The library lives at flash 0xB0000 to 0xB4000, past OPN-1's (0x97000) and SID-1's (0xA7000 to 0xB0000) stores,
so switching between the three keeps all their patches.

### Identity

GB-1 answers **FM-1_935** in every build (the version is in the version CCs and on the screen, not in the
identity). The installers only resume an interrupted update for `FM-1_9NN` identities, and on The Firmware Hub's
catalogue of 2026-12-07 every number from 900 to 999 is claimed by some listing, either as its exact identity or
inside a range of identities it has used. 935 is one of the least contested: no listing uses it as its identity,
and the only claim is sloopDX's range of old builds (`FM-1_93[0-689]`), which has since moved to 940. It is not
SID-1's 960 or GameDude's 939. It should be registered with the hub when GB-1 is listed there.

### Building

You need Python 3 with Pillow, Node, the JieLi Linux toolchain (`tools/get_toolchain.sh`) and the JieLi AC79 SDK
**AC79NN_SDK_V1.2.1** (tag `AC79NN_SDK_V1.2.1_2023-12-13`; the build checks its three files' hashes):

```sh
AC79_SDK=$HOME/fw-AC79_SDK_V1.2.1 sh build.sh --release 0.1   # -> build/gb1-0.1.fwsc, identity FM-1_935
tests/fw/run_tests.sh       # the C core against js/apu.js, the driver, the page protocol, the generated headers
tests/fw/run_host.sh        # the app on this computer -> build/host/gb1.wav and its screens
node tools/gen_factory.mjs  # after changing js/patches.js: rewrites firmware/src/gb1_factory.h
```

The build fails when the image, the RAM or the pool is too big, when code outside `firmware/hal/` touches a
hardware register, or when RAM-resident code calls into flash (`docs/RULES.md`).

### Installing

Not before it has been tried on hardware by someone ready to use the USB rescue. Then, with the FM-1 on USB and
nothing else using its MIDI port: `python3 tools/fm1_install.py gb1-0.1.fwsc` (needs `mido` and `python-rtmidi`).
If it ever fails to start, hold OCT- while switching it on for the USB rescue, and install again. The
[FM-1 Firmware Hub](https://fm1.designburgapps.com) puts the official firmware back.

Installing custom firmware on an FM-1 is at the owner's own risk; GB-1 comes with no warranty (GPL-3.0 sections 15
and 16).

## Roadmap

1. **Phase 1:** the web synth, the chip accuracy tests, the patch format. Done.
2. **C core:** `apu.js` and the driver in integer-only C, tested sample for sample against the JS core. Done
   (`firmware/src/gb_apu.c`, `gb1.c`, `tests/fw/`).
3. **FM-1 firmware:** 0.1 builds; next, playing it on a real FM-1, then this page as the patch manager over MIDI
   (the channel 16 protocol above), and an install page.

## Credits

GB-1's firmware stands on the FM-1 platform others built and shared under the GPL:

- [Felucca](https://github.com/hugelton/Felucca) by Leo Kuroshita (@kurogedelic, Hügelton Instruments): the FM-1
  platform (boot, USB, the updater and its loader, audio, panel, flash), with the changes of
  [SLOOP](https://github.com/isod89/sloop-fm1) by isod89.
- [SID-1](https://github.com/putchdev/sid-1) and [OPN-1](https://github.com/putchdev/opn-1) by putchdev: GB-1's
  firmware tree is SID-1 1.0.1's platform, its build, its write-queue audio pattern, its patch library store and
  its channel 16 patch protocol. None of SID-1's chip emulation or branding is in GB-1.
- [Dinghy](https://github.com/zvenson/dinghy) by zvenson: the platform wiring, the host mode and the build checks.
- The Press Start 2P font by CodeMan38 (SIL OFL 1.1).

See [LICENSING.md](LICENSING.md) for who made which file.

## License

GPL-3.0 (see `LICENSE`), the licence of the FM-1 firmware platform it runs on. Copyright (C) 2026 Amy (DjRaptorG)
and Rai for GB-1's own code; the platform files keep their authors' copyright (LICENSING.md). If you give someone a
firmware built from this tree, give them its source too. Not affiliated with Nintendo, M-VAVE or the authors of the
projects above.

"Game Boy" is a trademark of Nintendo, used here only to describe the hardware being emulated. "M-VAVE" and "FM-1"
belong to their owners; "Felucca" and "Hügelton Instruments" are names of Hügelton Instruments.
