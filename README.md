# GB-1

**A Game Boy (DMG) sound chip you play as a synth, in the browser and on the M-VAVE FM-1.**

GB-1 emulates the original Game Boy's audio unit (the APU) and turns it into a "pick a patch, play it on the keys"
chip synth, in the spirit of putchdev's OPN-1 and SID-1 firmwares for the M-VAVE FM-1. It is not a tracker or a
groovebox. The web version is the sound-design prototype, and later the patch manager; the FM-1 firmware
(`firmware/`, [below](#fm-1-firmware)) runs the same chip and driver, ported to integer C.

By [Amy (DjRaptorG)](https://github.com/DjRaptorG) for [Rai](https://github.com/tsali).

**[Play it](https://djraptorg.github.io/gb-1/)** in Chrome, Edge, Firefox or Safari.
**[Install it on an FM-1](https://djraptorg.github.io/gb-1/install.html)** from Chrome or Edge over USB, or with the
[command line installer](#installing).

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

### Recording

A performance recorder and looper, the same on the page and on the FM-1 (`js/recorder.js`,
`firmware/src/gb1_take.c`). It records what you play, not steps.

- **REC** arms. Recording starts with the first note, so there is no dead air at the start.
- **REC** again closes the take and loops it straight away. **PLAY** instead closes it and stops.
- **REC** while a take plays overdubs a new layer on it; **REC** again closes the layer and keeps playing.
  **UNDO DUB** (on the FM-1: ALGORITHM on the TAKE page) removes the last layer.
- **PLAY** plays or stops the take. **LOOP** or **ONCE** decides what happens at its end.
- A take holds up to 2,000 events: notes with their velocity, patch changes, the patch CCs, the mod wheel, the
  sustain pedal, pitch bend and patch edits (the editor on the page, the patch knobs on the FM-1), each at its
  millisecond. When it is full, recording stops and the page or the FM-1 says FULL.
- A take keeps the patch it started with. If it changes the patch along the way, every pass starts from that patch
  again, so each pass sounds the same.
- Playback goes through the same voices as the keys, so you can play over it.
- The page keeps 8 takes in this browser (localStorage) and exports and imports them as JSON. The FM-1 keeps 8
  takes in flash.

### Playing the web synth from the FM-1

With GB-1 0.2 on an FM-1 connected over USB, the page picks the port named like an FM-1 as its MIDI input by itself
and shows "FM-1 connected". The FM-1's keys play the page (MIDI notes on channel 1), and its knobs edit the page's
patch: the knobs that have a CC in the map below send it as they turn, and every other edit reaches the page
through the channel 16 protocol (the FM-1 says its patch changed with `3C`, the page reads it with `5D`). To hear
only the browser, set **LOCAL OFF** on the FM-1 (GLO, GLO again, knob 2): the FM-1 goes silent and only sends MIDI.

The page's FM-1 box also has **GET FM-1 PATCH**, **SEND TO FM-1** (play this patch on the FM-1 now, not stored)
and **STORE IN FM-1 SLOT** (store it in a library slot and keep the library in flash), over the same protocol.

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

```sh
node tests/recorder.test.mjs   # the recorder: timing, overdub and undo, once, a full take, JSON round trip
node tests/install.test.mjs    # the install page's logic against a simulated FM-1 on mocked WebMIDI ports
```

`window.gb1` in the page is a small automation and debug hook (`gb1.noteOn(60)`, `gb1.selectPatch('KICK')`,
`gb1.setMode('poly', 6)`, `gb1.state()`, `gb1.recorder`, `gb1.midi(0xB0, 70, 96)`).

## Files

| File | What |
| --- | --- |
| `index.html`, `css/style.css` | the page |
| `install.html`, `css/install.css`, `js/install-page.js`, `js/gb1install.js` | the web installer |
| `js/vendor/fm1ota.js`, `js/vendor/fm1pkg.js` | the FM-1 update protocol over WebMIDI and the package reader (Felucca, GPL-3.0, unmodified) |
| `js/recorder.js` | the take recorder |
| `firmware/releases/` | the released packages, served to the web installer |
| `firmware/stock/` | M-VAVE's FM-1 V15 recovery image (Apache-2.0, unmodified) for "Restore stock" |
| `js/apu.js` | the DMG APU core (pure, portable) |
| `js/engine.js` | the driver: voices, modes, modulation, patch format, 64-byte frame |
| `js/worklet.js` | the AudioWorkletProcessor hosting the engine |
| `js/patches.js` | the factory bank |
| `js/ui.js` | editor, keyboards, WebMIDI, library |
| `tests/*.test.mjs` | Node tests |
| `tools/render-demos.mjs` | offline WAV renderer |
| `firmware/`, `build.sh`, `tools/*.py`, `tools/gen_factory.mjs`, `tests/fw/`, `docs/` | the FM-1 firmware (below) |

## FM-1 firmware

Version 0.2. Version 0.1 ran on a real FM-1 (flash chip 0xB36014): the sound, the keys and patch select, editing
and SAVE, a saved patch surviving a power cycle, and the AUTHENTIC and POLY modes all worked. 0.2 adds the take
recorder, MIDI out for playing the web synth, LOCAL OFF and a fix for a thump in the web synth; those pass every
test that runs on a computer but **have not yet been tried on hardware**. The GLOBAL page's audio load figure has
not been read on hardware yet either.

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
- (Since 0.2 the web engine settles a waking voice's output capacitor too, as the firmware always did, so the first
  note after a patch change no longer thumps in the browser.)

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
| GLO | GLOBAL: mode (AUTH / POLY), voices, grit, bend range, and the audio load. Again: MASTER (NR50) and LOCAL (OFF: silent, MIDI out only) |
| SEL | turns the page's channel on or off. On TAKE: loads the take in K1's slot |
| SELECT | steps through the pages |
| REC | arm, record, overdub (see [Recording](#recording)); its LED blinks when armed, lights while recording |
| PLAY | play or stop the take; its LED lights while it plays |
| SEQ | TAKE: the recorder's state, time, events and the 8 slots. K1 the slot, K2 LOOP / ONCE, SAVE keeps the take in the slot, SEL loads it, ALGORITHM undoes the last overdub |

PLAY no longer means all notes off (it did in 0.1); MIDI CC 120 or 123 still silences everything. The footer shows
ARM, REC, PLAY or DUB on every page while the recorder runs.

### MIDI

Notes on every channel; program change picks a library slot; pitch bend (2 semitones, RPN 0 sets up to 24); the
CC map above (mod wheel, portamento, master, pan, sustain, CCs 70 to 84, 120 and 123), on channels 1 to 15 and on
16 where it does not clash with the page's CCs below. Notes and CCs from MIDI are recorded into a take like the
keys.

MIDI out (USB only; the TRS jack is an input on this platform), so the FM-1 can play the web synth or anything else:
the keys as notes on channel 1 (velocity 127), a take's playback as notes on channel 1, and the knobs that have a
CC in the map as that CC on channel 1, at most one every 2 ms: PULSE 1 and 2 DUTY (70, 71), SWEEP TIME (76),
SWEEP SHIFT (75, its size), RELEASE (72), MOD DEPTH and RATE (77, 78), PORTA up to 63 (5), ARP SPEED (79), WAVE
LEVEL (81), NOISE SHIFT (82), 7-BIT (83) and MASTER (7). Each value is chosen so the map's scaling gives the knob's
value back. Every other edit reaches a page through `3C` below. On channel 16 it also sends `28 s` when the slot
changes, and the replies below.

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
so switching between the three keeps all their patches. The 8 take slots are 8 KiB each at 0xB4000 to 0xC4000, a
header (with a CRC) written last, so a save cut short reads as an empty slot. That area is inside the region other
Felucca-platform firmwares may use for their own data, so installing another firmware can overwrite saved takes;
a damaged take is never loaded.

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

**From the browser:** the [web installer](https://djraptorg.github.io/gb-1/install.html), in Chrome or Edge on a
computer, with the FM-1 on USB. It reads the FM-1's identity and shows it before writing, downloads the package
from this site and checks its SHA-256 against the one built into the page, asks for a backup, writes, and waits
until the FM-1 has restarted as `FM-1_935`. It can also put M-VAVE's stock V15 back. The page cannot read the
FM-1's flash or its flash chip's ID over MIDI; for a full backup, read the flash with a hardware programmer first.

**From the command line.** You need the FM-1 plugged in over USB and Python 3. The commands below run from the
GB-1 project folder:

1. Get the project: **Code > Download ZIP** on GitHub and unzip it, or
   `git clone https://github.com/DjRaptorG/gb-1.git`.
2. The package is in the project as `firmware/releases/gb1-0.2.fwsc`, and attached to the
   [latest release](https://github.com/DjRaptorG/gb-1/releases/latest).

Close anything else that talks to the FM-1 over MIDI first, including the GB-1 pages and any DAW. On Windows only
one program at a time can use it.

**Windows.** Install Python from [python.org](https://www.python.org/downloads/), ticking "Add python.exe to PATH".
Open Command Prompt in the project folder and run:

```bat
py -m pip install mido python-rtmidi
py tools\fm1_install.py firmware\releases\gb1-0.2.fwsc
```

**macOS.** Install Python from [python.org](https://www.python.org/downloads/) (or `brew install python`). Open
Terminal in the project folder and run:

```sh
python3 -m venv ~/.venv/fm1
~/.venv/fm1/bin/pip install mido python-rtmidi
~/.venv/fm1/bin/python tools/fm1_install.py firmware/releases/gb1-0.2.fwsc
```

**Linux.** On Debian or Ubuntu:

```sh
sudo apt install python3-mido python3-rtmidi
python3 tools/fm1_install.py firmware/releases/gb1-0.2.fwsc
```

On other distributions, use the macOS commands (Python's `venv` module may be a separate package).

The installer shows the package and the FM-1's identity and asks before it writes anything. The FM-1 then restarts
into GB-1, shows its version on the screen and appears to the computer as **GB-1 FM-1**.
`tools/fm1_install.py --info` shows what the connected FM-1 runs. If an install is cut off, run the same command
again and it finishes. If the FM-1 ever fails to start, hold OCT- while switching it on for the USB rescue, and
install again.

To go back to M-VAVE's firmware, use the web installer's "Restore stock M-VAVE V15", M-VAVE's
[FM1 workbench](https://open.m-vave.com/fm1-workbench), or the [FM-1 Firmware Hub](https://fm1.designburgapps.com).

Installing custom firmware on an FM-1 is at the owner's own risk; GB-1 comes with no warranty (GPL-3.0 sections 15
and 16).

## Roadmap

1. **Phase 1:** the web synth, the chip accuracy tests, the patch format. Done.
2. **C core:** `apu.js` and the driver in integer-only C, tested sample for sample against the JS core. Done
   (`firmware/src/gb_apu.c`, `gb1.c`, `tests/fw/`).
3. **FM-1 firmware:** 0.1 played on a real FM-1. 0.2: the take recorder, MIDI out and LOCAL OFF to play the web
   synth from the FM-1, the page following the FM-1's patch, and the web installer.
4. **0.3:** a STEP mode beside the recorder (SEQ switching RECORD / STEP): 16 to 64 steps, four lanes for the four
   channels, note, rest, tie and accent per step, tempo and swing, 8 patterns in flash, and the same in the page
   with a clickable grid.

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

The web installer:

- `js/vendor/fm1ota.js` and `fm1pkg.js`, the FM-1 USB-MIDI update protocol (M-UPGRADE compatible) over WebMIDI, are
  Felucca's (Leo Kuroshita, Hügelton Instruments, GPL-3.0), taken unmodified from
  [CRT-4](https://github.com/devrvega/CRT-4) by devrvega (commit 661fc79).
- The install flow follows [GameDude](https://chancethemaker.github.io/gamedude-fm1-smk/)'s page (ChanceTheMaker):
  connect, confirm, a verified download with no file picker, a log to save, the restart verified, a restore path.
- The backup gate, the separate force flash and the named connection failures follow M-VAVE's
  [FM1 workbench](https://github.com/m-vave/fm1_open).
- `firmware/stock/FM-1_015.fwsc` is M-VAVE's FM-1 V15 recovery image, published by M-VAVE under the Apache License
  2.0 in [m-vave/fm1_open](https://github.com/m-vave/fm1_open), unmodified (`firmware/stock/README.md`).

See [LICENSING.md](LICENSING.md) for who made which file.

## License

GPL-3.0 (see `LICENSE`), the licence of the FM-1 firmware platform it runs on. Copyright (C) 2026 Amy (DjRaptorG)
and Rai for GB-1's own code; the platform files keep their authors' copyright (LICENSING.md). If you give someone a
firmware built from this tree, give them its source too. Not affiliated with Nintendo, M-VAVE or the authors of the
projects above.

"Game Boy" is a trademark of Nintendo, used here only to describe the hardware being emulated. "M-VAVE" and "FM-1"
belong to their owners; "Felucca" and "Hügelton Instruments" are names of Hügelton Instruments.
