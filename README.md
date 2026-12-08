# GB-1

**A Game Boy (DMG) sound chip you play as a synth, in the browser and on the M-VAVE FM-1.**

GB-1 emulates the original Game Boy's audio unit (the APU) and turns it into a "pick a patch, play it on the keys"
chip synth, in the spirit of putchdev's OPN-1 and SID-1 firmwares for the M-VAVE FM-1. Since 0.3 it also strings your
recorded takes into songs (CHAIN) and has a small four-lane step sequencer (STEP); since 0.3.1 a chain can string
patterns too, and a [demo song](#the-demo-song) is built in. The web version is the sound-design prototype, and later the patch manager; the FM-1 firmware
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
- **REC while a take loops is an overdub**, and GB-1 says so (OVERDUB, big). To start a fresh take instead, **hold
  REC** for 0.6 s while it loops (the page: **NEW TAKE**): the overdub just begun is dropped, playback stops and REC is
  armed.
- **SAVE over a slot that already holds a take asks first**: "OVERWRITE TAKE 3? SAVE AGAIN", with a ticking sound.
  Only a second SAVE within 3 s saves. An empty slot saves at once. **Clearing a slot** asks the same way (FM-1: turn
  K4, CLEAR, twice; the page: CLEAR SLOT twice).
- Every message names the slot: TAKE 3 SAVED, TAKE 3 LOADED, SLOT 3 EMPTY, SLOT 3 CLEARED.
- The TAKE page always shows **SLOT n** in big letters, and when idle the hint **SEL LOAD  SAVE STORE  REC NEW**.
  The take slot can be picked from any page: **hold SEQ and turn K1**, or hold SEQ and press one of the first 8
  white keys (from the left: F G A B C D E F = slots 1 to 8).

### Confirmations

Every take, chain and step action is confirmed three ways, so nothing depends on reading small text:

- **A toast in the big font** over the page for 2.5 s, with the slot number (TAKE 3 SAVED).
- **A chirp**, played by GB-1's own sound chip (an APU of its own, at half the voices' level, so it is heard over
  playback). On the FM-1 they follow LOCAL (LOCAL OFF: silent there; the page plays its own). Turn them off on the FM-1
  with GLO, GLO again (MASTER page), K4 CHIRPS; on the page with the CHIRPS box.

| Chirp | Sounds like | Means |
| --- | --- | --- |
| SAVED | two notes going up | saved; a chain step added |
| LOADED | one note sliding up | loaded |
| EMPTY | a low buzz | that slot is empty; nothing to save; a chain step skipped |
| TICK | a short tick, every 0.3 s | a question waits (press again to do it); a knob detent when queueing |
| CLEARED | a note dropping an octave | slot cleared; chain step deleted |
| ERROR | three notes falling | it failed (flash, a damaged slot, not allowed now) |
| RECORD | two low knocks | RECORD mode |
| CHAIN | four notes swinging | CHAIN mode |
| STEP | four quick notes running up | STEP mode |

- **A report on MIDI channel 16**, a control change whose number says what happened and whose value says where, so a
  computer can log it. The page shows the FM-1's reports in its FM-1 box.

| CC | Value | Report |
| --- | --- | --- |
| 0x08 (8) | step 1..16, 0 none | CHAIN: the step queued to play next |
| 0x09 (9) | step | CHAIN: jumped to this step |
| 0x0C (12) | 1 / 0 | CHAIN started / stopped |
| 0x0D (13) | step | CHAIN: this step began |
| 0x0E (14) | slot code + 1 | CHAIN: step skipped, its slot is empty (1..8 T1..T8, 9..16 P1..P8, 17..24 D1..D8) |
| 0x0F to 0x13 (15 to 19) | chain slot 1..4, 5 DEMO | CHAIN saved, loaded, empty, overwrite asked, error |
| 0x14 to 0x1A (20 to 26) | take slot 1..8 | TAKE saved, loaded, empty (0: nothing to save), overwrite asked, clear asked, cleared, error |
| 0x20 to 0x24 (32 to 36) | pattern slot 1..8, 9..16 D1..D8 | PATTERN saved, loaded, empty, overwrite asked, error |
| 0x25 (37) | 0 RECORD, 1 STEP, 2 CHAIN | the mode changed |
| 0x26 (38) | 0 stop, 1 armed, 2 rec, 3 play, 4 overdub | the recorder's state changed |
| 0x27 (39) | bit 0 playing, bit 1 step entry | the pattern's state changed |

## CHAIN mode

CHAIN plays your saved takes and patterns one after another, as a song: take 1, then pattern 2, then take 3, and
round again (LOOP) or once through (ONCE). Chain your loops into a song. It is made for performing.

- A chain has up to **16 steps**. Each step is a **slot** and how many times it plays, its **repeats (1 to 16)**:
  step 1 x4, step 2 x2, steps 3 to 5 x1. A slot is a **take (T1 to T8)**, a **STEP pattern (P1 to P8)** or a
  **demo pattern (D1 to D8**, the [demo song](#the-demo-song)'s, read-only). A pattern's pass is its whole length.
- Until you edit one, the chain is **every slot that holds a take, in order, once each, looping**.
- Each take plays as the recorder plays it, with its own patch. Its own LOOP / ONCE does not count here; each repeat
  is one pass. The next take starts at the very millisecond the last one ends: no gap, no overlap (the old take's
  notes end, then the new one's begin), no drift.
- **Pattern to pattern is exact to the sample**: the next pattern's first step is the 16th after the last one's
  last step, with no gap and no drift however long it runs. If the two patterns' tempos differ, the next pattern's
  tempo applies from its first step (while the tempo stays the same, the step grid carries straight on). Between a
  take and a pattern the hand-over is within one audio buffer (5.8 ms), as takes are timed in milliseconds.
- A pattern step plays in AUTHENTIC with the patch playing (a take step before it leaves its own patch there); a
  demo step sets the demo patch. In POLY each lane plays the pattern's own lane patches.
- A step whose slot is empty is skipped, with the low buzz.
- You can play live over the chain.
- **Live next step.** While a chain plays, turn **K1** on the CHAIN page, or **hold SEQ and turn K1** on any page, or
  **hold SEQ and press a white key** (the first 8 from the left are steps 1 to 8): that step plays next. It shows as
  **NEXT 5** in big letters and ticks once per detent. Choosing the step that would come next anyway clears it. The
  jump happens at the end of the take's current **pass** (the default: its remaining repeats are skipped) or at the
  end of the **step** (after all its repeats); turn K4 while playing to choose (JUMP AT PASS / STEP). **SEL** jumps
  now: the hanging notes end and the step starts on the next audio buffer. Then the chain goes on in its stored order
  from there. Live jumps never change the stored chain.
- While SEQ is held the keys only pick steps (or take slots when no chain plays): they do not sound, and they are
  not recorded. Let go of SEQ and they play again. SEQ used this way does not change the page.
- **4 chains** are kept in flash (and 4 in the page), each with a CRC: a damaged one is never loaded. Past them is
  **DEMO**, the demo song's chain: play it, edit it in memory, but SAVE refuses it (it is not in your slots).

On the FM-1, the CHAIN page:

| Control | What it does |
| --- | --- |
| K1 | stopped: the cursor (a step). Playing: NEXT, the step queued to play next |
| K2 | the cursor step's slot: T1 to T8, P1 to P8, D1 to D8 |
| K3 | its repeats |
| K4 | stopped: the chain's length (new steps take the slot after the last one). Playing: JUMP AT PASS / STEP |
| SEL | stopped: insert a copy of the cursor step after it. Playing: jump now |
| REC | delete the cursor step (in CHAIN mode, on this page) |
| ALGORITHM | LOOP / ONCE |
| PRESETS | the chain slot, 1 to 4, then DEMO: it loads at once (an empty slot gives the default chain) |
| SAVE | keep the chain in its slot (over a kept chain: asks first, SAVE again) |
| PLAY | start / stop the chain |

Starting a chain replaces the take in memory. If that take was never saved, PLAY asks first ("TAKE NOT SAVED! PLAY
AGAIN TO DROP IT"). Going back to RECORD mode stops the chain.

### How to chain your takes (FM-1), by sound

Each step: what to press, then what you hear and see.

1. **Record take A.** Press **REC** (its light blinks). Play. Press **REC** again: the take loops.
2. **Save it in slot 1.** Press **SEQ**: the TAKE page, with big "SLOT 1" (GB-1 starts in RECORD mode, so no mode sound yet). Press
   **SAVE**: two notes going up, "TAKE 1 SAVED". (If you hear ticking and see "OVERWRITE TAKE 1? SAVE AGAIN", the slot
   already holds a take: press **SAVE** again within 3 seconds to replace it, or wait for the ticking to stop to keep
   it.)
3. **Record take B and save it in slot 2.** Turn **K1** one click right: "SLOT 2". Hold **REC** until you hear two low knocks and see "NEW TAKE: ARMED" (or press PLAY to stop, then REC). Play take B, press **REC**, then
   **SAVE**: two notes up, "TAKE 2 SAVED".
4. **Go to CHAIN.** Press **SEQ** once more: four swinging notes, big "CHAIN MODE". The chain is already "1 2".
5. **Play it.** Press **PLAY**: take 1, then take 2, round and round. Press **PLAY** again to stop.
6. **Make take 1 play four times.** With the chain stopped, K1 picks the step (big frame on step 1), turn **K3** to
   x4.
7. **Keep it.** Press **SAVE**: two notes up, "CHAIN 1 SAVED".
8. **Perform.** While it plays, hold **SEQ** and press the 2nd white key: a tick, "NEXT: 2". At the end of the pass
   step 2 plays. Press **SEL** to jump at once.

## STEP mode

A small step sequencer for the four channels.

- A pattern is **16 to 64 steps** (1 to 64, in pages of 16) in **four lanes**: pulse 1, pulse 2, wave, noise. Each
  step is a **note, a rest, or a tie**, with a **velocity** and an **accent** (plays at velocity 127). Per pattern:
  **tempo** (40 to 300 BPM, steps are 16ths), **swing** (50 to 75 %: where the off-beat 16th falls; 50 is straight)
  and **length**.
- **AUTHENTIC:** lane n drives the APU's channel n with the patch playing's settings for that channel (duty, envelope,
  wave, noise), whether or not the patch has that channel on. The keys share the channels with the pattern.
- **POLY:** lanes 1 to 3 each play a library slot (or the patch playing) on a voice of their own; **lane 4 is noise
  drums**: the note's name picks a factory drum: **C, C# KICK; D, D#, E SNARE; F to G# NOISE HAT; A to B TOM** (so
  C2 kick, D2 snare, F#2 hat, A2 tom, as in General MIDI).
- A **tie** keeps the note before it sounding; tied to another note, it slides there without a new attack. A note
  ends at the next step that is not a tie.
- **Timing** is counted in samples: step k falls at start + floor(k x 44100 x 15 / BPM) (the page: its sample rate),
  kept exactly, plus the swing on odd steps, so a pattern never drifts. On the FM-1 the notes are queued two audio
  buffers early and applied at their very sample.
- **MIDI out:** lane n's notes on channel n (1 to 4), as they sound, also with LOCAL OFF. MIDI clock (24 a beat,
  START, STOP) while it plays, unless CLOCK is off (GLO, GLO again, K3).
- 8 patterns in flash (and 8 in the page), each with a CRC. Past them, the demo song's 8 patterns, **D1 to D8**:
  read-only, built in. Load one to look at it, play it and edit it (its patch comes with it); SAVE never writes a demo
  slot. **COPY DEMO TO SLOT**: on the FM-1, load the D pattern, turn K4 to one of your slots (1 to 8) and SAVE (over
  a kept pattern it asks first: SAVE again within 3 s); on the page, COPY DEMO, TO SLOT, COPY DEMO TO SLOT (the same
  two presses).

On the FM-1: SEQ from the CHAIN page gives the STEP page, SEQ again its PATTERN page.

| Control | STEP page | PATTERN page |
| --- | --- | --- |
| K1 | NOTE (turn left past the lowest: REST) | TEMPO |
| K2 | VELOCITY | SWING |
| K3 | ACCENT | LENGTH |
| K4 | TIE | the pattern slot (1 to 8, then D1 to D8) |
| ALGORITHM | the cursor | the armed lane's patch slot (POLY, lanes 1 to 3) |
| SEL | the next lane; in step entry: a REST | load the slot (empty: a new pattern) |
| SAVE | keep the pattern; in step entry: a TIE | keep the pattern (over a kept one: asks first) |
| REC | step entry on / off: the keys (and MIDI notes) write notes and move on | |
| PLAY | start / stop the pattern | |

The screen shows the lane, the grid of the cursor's page (a block per note, a bar for a tie, a dot for a rest),
the cursor, the playhead and the tempo. The page has a clickable grid with page tabs: click a step to move there,
again to switch it on or off; ENTRY makes the keys write notes; Backspace or [ rests, ] ties, Space plays.

### Pattern frame

528 bytes, the same on the FM-1 and in the page (`js/sequencer.js`, `firmware/src/gb1_step.c`); the page's pattern
files carry them as hex (`bytes`) beside readable fields.

| Byte | Contents |
| --- | --- |
| 0 to 3 | "GB1P" |
| 4 | format version, 1 |
| 5 | length, 1 to 64 steps |
| 6, 7 | tempo, 40 to 300 BPM, little endian |
| 8 | swing, 50 to 75 |
| 9 to 11 | POLY: lanes 1 to 3's library slot (0 to 127), 255 = the patch playing |
| 12 to 15 | CRC-32 (little endian) of all 528 bytes with these four as 0 |
| 16 to 527 | the steps, lane by lane, 64 each, 2 bytes a step: tie << 7 or the note; accent << 7 or the velocity (0 = rest) |

A chain is 44 bytes: "GB1C", the version, steps, once, jump at (0 pass, 1 step), the 16 slot codes, the 16 repeats,
and a CRC-32 of bytes 4 to 39. A slot code is 0 to 7 a take (T1 to T8), 8 to 15 a pattern (P1 to P8), 16 to 23 a
demo pattern (D1 to D8). Version 1 (0.3's) allows takes only; version 2 allows all 24. A chain of takes only is
still written as version 1, byte for byte as 0.3 wrote it, so 0.3 can read it, and every 0.3 chain loads in 0.3.1.

## The demo song

**Melody: Korobeiniki, traditional Russian folk song (1861), public domain. Arrangement: original, by Amy
(DjRaptorG) for GB-1, GPL-3.0. Not the Tetris arrangement.**

A complete song in GB-1 itself, for learning how a STEP song is built: E minor, 150 BPM, 8 patterns of 4 bars (D1 to
D8) and a chain (DEMO, once through, 51.2 seconds). A sparse intro statement of the A section, the full band, a
contrasting B section of new material, and a final A an octave up with a fill and an ending. The melody plays on
pulse 1 with ties and accents, pulse 2 has a counter-line, the wave channel a walking bass, the noise channel the
drums with a fill at every section's end. [docs/DEMO.md](docs/DEMO.md) walks through it pattern by pattern.

- **Page:** DEMO SONG plays it (again: stops), and the CHAIN pane shows the grid of the pattern playing with its
  playhead. COPY TO MY SLOT copies the demo pattern playing into a slot of your own.
- **FM-1:** SEQ to the CHAIN page, PRESETS back once to DEMO SONG, PLAY.
- It lives in the firmware (`firmware/src/gb1_demo.h`, in flash) and the page (`js/demo.js`), never in your
  slots, so it overwrites nothing and every update brings it back. Both are written by one file,
  `tools/demo_korobeiniki.mjs` (`node tools/demo_korobeiniki.mjs`; `--check` fails if they drift), which holds
  every note in a small text language.
- `node tools/render-demo-song.mjs out.wav` renders it offline from the page's core (22,050 Hz mono).

### Playing the web synth from the FM-1

With GB-1 0.2 or later on an FM-1 connected over USB, the page picks the port named like an FM-1 as its MIDI input by itself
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
node tests/seq.test.mjs        # CHAIN, STEP, the two-press confirm, REC held for a new take, the chirps, the demo
node tests/install.test.mjs    # the install page's logic against a simulated FM-1 on mocked WebMIDI ports
```

`tests/seq.test.mjs` checks chain boundaries to the millisecond (no gap, no overlap), repeats, LOOP and ONCE, empty
slots skipped, the live queue applied at the end of the pass or of the step, replaced and cleared, jump now (the
hanging notes end first), the stored chain untouched, the 44-byte chain and 528-byte pattern frames round trip and
refuse damaged data; step times at 44.1 and 48 kHz from 40 to 300 BPM with swing over 20,000 steps (no drift),
rest, tie and accent, length 20 as two pages, the lanes in AUTHENTIC (lane 2 on CH2 of voice 0, at its sample) and
POLY (a lane's own patch, lane 4's SNARE); and that every chirp sounds on its own APU and is silent when off. Since
0.3.1 also: 0.3's chain frames load as take steps and a take-only chain is written as 0.3 wrote it; version 2 frames
round trip and bad ones are refused; takes and patterns in one chain, hand-over to the ms; pattern to pattern exact
to the sample with tempo changes over 20 minutes (and a minute on the firmware); jump now and the live NEXT inside
patterns; the demo the same bytes in C and JS, read-only, copied to a slot with the two-press confirm and back byte
for byte (also after a reboot on the firmware); the DEMO chain read-only and to the sample.

`window.gb1` in the page is a small automation and debug hook (`gb1.noteOn(60)`, `gb1.selectPatch('KICK')`,
`gb1.setMode('poly', 6)`, `gb1.state()`, `gb1.recorder`, `gb1.chain`, `gb1.seq()`, `gb1.setSeqMode('step')`,
`gb1.midi(0xB0, 70, 96)`).

## Files

| File | What |
| --- | --- |
| `index.html`, `css/style.css` | the page |
| `install.html`, `css/install.css`, `js/install-page.js`, `js/gb1install.js` | the web installer |
| `js/vendor/fm1ota.js`, `js/vendor/fm1pkg.js` | the FM-1 update protocol over WebMIDI and the package reader (Felucca, GPL-3.0, unmodified) |
| `js/recorder.js` | the take recorder, and the two-press Confirm |
| `js/chain.js` | CHAIN mode: the chain player and its 44-byte frame |
| `js/sequencer.js` | STEP mode: the pattern frame and the step clock |
| `js/chirps.js` | the confirmation chirps |
| `js/demo.js`, `firmware/src/gb1_demo.h` | the demo song (written by `tools/demo_korobeiniki.mjs`, its one source) |
| `tools/render-demo-song.mjs`, `docs/DEMO.md` | the demo song as a WAV, and how it is built |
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

Version 0.3.1. Version 0.1 ran on a real FM-1 (flash chip 0xB36014): the sound, the keys and patch select, editing
and SAVE, a saved patch surviving a power cycle, and the AUTHENTIC and POLY modes all worked. 0.2's take recorder
was then tried on hardware too: record, overdub, save, a power cycle, load and playback all worked. 0.3 adds CHAIN
mode, STEP mode, the overwrite and clear confirmations, the big toasts, the chirps and the channel 16 reports; those
pass every test that runs on a computer but **have not yet been tried on hardware**; 0.3 itself has been installed on
one. 0.3.1's patterns in chains and the demo song are likewise **not yet tried on hardware**. The GLOBAL page's audio load
figure has not been read on hardware yet either.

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
| GLO | GLOBAL: mode (AUTH / POLY), voices, grit, bend range, and the audio load. Again: MASTER (NR50), LOCAL (OFF: silent, MIDI out only), CLOCK (MIDI clock out while a pattern plays) and CHIRPS |
| SEL | turns the page's channel on or off. On TAKE: loads the take in K1's slot. On CHAIN and STEP: see [CHAIN mode](#chain-mode), [STEP mode](#step-mode) |
| SELECT | steps through the pages |
| REC | RECORD mode: arm, record, overdub (see [Recording](#recording)); held 0.6 s while a take loops: a new take. Its LED blinks when armed, lights while recording. STEP mode: step entry. CHAIN page: delete the cursor step |
| PLAY | RECORD mode: play or stop the take. CHAIN mode: the chain. STEP mode: the pattern. Its LED lights while it plays |
| SEQ | the modes, each with its sound and big name: RECORD (the TAKE page) -> CHAIN -> STEP -> PATTERN -> RECORD; from any other page, back to the mode's page. The mode is the one of the sequencer page last shown. SEQ acts when let go, and not at all if it was held to pick something |
| SEQ held | + K1, or + one of the first 8 white keys (F G A B C D E F from the left): a chain playing queues that step next; else it picks the take slot. The keys do not sound while SEQ is held |
| TAKE page | big SLOT n and the recorder's state, time, events and the 8 slots. K1 the slot, K2 LOOP / ONCE, K4 CLEAR (turn twice), SAVE keeps the take in the slot (twice over a kept one), SEL loads it, ALGORITHM undoes the last overdub |

PLAY no longer means all notes off (it did in 0.1); MIDI CC 120 or 123 still silences everything. The footer shows
ARM, REC, PLAY or DUB on every page while the recorder runs, else CHAIN or STEP in those modes (ENTRY in step
entry). Messages appear in the big font over the page for 2.5 s.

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
changes, the replies below, and the action reports in [Confirmations](#confirmations). A pattern's lanes go out on
channels 1 to 4, and MIDI clock while it plays (see [STEP mode](#step-mode)); a chain's takes play out on channel 1
as a take does.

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

### Flash map

| Flash | What | Kept as |
| --- | --- | --- |
| 0xB0000 to 0xB4000 | the patch library (128 slots) and the settings | a header with a CRC, written last |
| 0xB4000 to 0xC4000 | 8 take slots, 8 KiB each | a header with a CRC, written last |
| 0xC4000 to 0xCC000 | 8 STEP patterns, 4 KiB each | the 528-byte frame, its header (with its CRC) written last |
| 0xCC000 to 0xD0000 | 4 chains, 4 KiB each | the 44-byte frame with its CRC, the magic written last |

The demo song is not in this map: it is part of the firmware image (const data, read from flash in place).

The library sits past OPN-1's (0x97000) and SID-1's (0xA7000 to 0xB0000) stores, so switching between the three keeps
all their patches. A save cut short reads as an empty slot, and damaged data (a wrong CRC or a value out of range)
is never loaded. The takes, patterns and chains are inside the region other Felucca-platform firmwares may use for
their own data, so installing another firmware can overwrite them. Erasing a 4 KiB sector stops the sound for a
moment, so a save drops out briefly; a pattern or chain keeps its timing across it.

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
2. The package is in the project as `firmware/releases/gb1-0.3.1.fwsc`, and attached to the
   [latest release](https://github.com/DjRaptorG/gb-1/releases/latest).

Close anything else that talks to the FM-1 over MIDI first, including the GB-1 pages and any DAW. On Windows only
one program at a time can use it.

**Windows.** Install Python from [python.org](https://www.python.org/downloads/), ticking "Add python.exe to PATH".
Open Command Prompt in the project folder and run:

```bat
py -m pip install mido python-rtmidi
py tools\fm1_install.py firmware\releases\gb1-0.3.1.fwsc
```

**macOS.** Install Python from [python.org](https://www.python.org/downloads/) (or `brew install python`). Open
Terminal in the project folder and run:

```sh
python3 -m venv ~/.venv/fm1
~/.venv/fm1/bin/pip install mido python-rtmidi
~/.venv/fm1/bin/python tools/fm1_install.py firmware/releases/gb1-0.3.1.fwsc
```

**Linux.** On Debian or Ubuntu:

```sh
sudo apt install python3-mido python3-rtmidi
python3 tools/fm1_install.py firmware/releases/gb1-0.3.1.fwsc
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
4. **0.3:** CHAIN mode (the saved takes as a song, with live next-step control), STEP mode (four lanes, 16 to 64
   steps), confirmations you can hear and read big. Built and tested on a computer; installed on hardware, its modes
   to be tried there.
5. **0.3.1:** patterns in chains, the demo song. Built and tested on a computer; to be tried on hardware.

## Release notes

### 0.3.1 (not yet tried on hardware)

- **Patterns in chains**: a chain step is a take (T1 to T8), a pattern (P1 to P8) or a demo pattern (D1 to D8), with
  the same repeats, live NEXT, jump now and JUMP AT PASS / STEP (a pattern's pass is its whole length). Pattern to
  pattern is exact to the sample, each pattern at its own tempo from its first step. Chains of takes only are saved
  as 0.3 saved them; 0.3's chains load as they are.
- **The demo song**: Korobeiniki (traditional, 1861, public domain) in an original arrangement for GB-1 (not the
  Tetris arrangement): 8 read-only patterns D1 to D8 and the DEMO chain, built into the firmware and the page. DEMO
  SONG on the page (with the grid following), PRESETS to DEMO on the FM-1. COPY DEMO TO SLOT, asking first over a
  kept pattern. [docs/DEMO.md](docs/DEMO.md) explains it.
- The page's layout keeps a 16 px side margin on phones.
- 0.3 and 0.2 stay installable from the web installer.

### 0.3 (installed on hardware; its new modes not yet tried there)

- **CHAIN mode**: the take slots played in a row, up to 16 steps of a slot and 1 to 16 repeats, LOOP or ONCE,
  seamless to the millisecond; live next step (K1, or SEQ held with K1 or a white key), jumping at the end of the
  pass or the step, or at once with SEL; 4 chains in flash. The page has the same, with NEXT buttons and JUMP NOW.
- **STEP mode**: four lanes on the four channels (AUTHENTIC) or on patches and drums (POLY), notes, rests, ties,
  velocity and accent, 40 to 300 BPM with swing, 1 to 64 steps; timed to the sample; lane n out on MIDI channel n,
  MIDI clock; 8 patterns in flash. The page has a clickable grid.
- **Safer takes**: SAVE over a kept take and CLEAR ask first (press again within 3 s); messages name the slot; the
  TAKE page shows SLOT n big and a hint; the take slot can be picked from any page (SEQ held + K1 or a white key);
  OVERDUB is said; REC held starts a new take.
- **Confirmations**: big 2.5 s toasts, chirps from the sound chip (CHIRPS to turn off), and channel 16 reports.
- SEQ now changes page when let go, so it can be held as a modifier.
- 0.2 (the previous release) stays installable from the web installer.

### 0.2 (its take recorder tried on hardware)

The take recorder, MIDI out to play the web synth, LOCAL OFF, the web installer.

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
