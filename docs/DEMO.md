# The demo song: how it is built

Melody: Korobeiniki, traditional Russian folk song (1861), public domain.
Arrangement: original, by Amy (DjRaptorG) for GB-1, GPL-3.0. Not the Tetris arrangement.

GB-1 0.3.1 has one song built in, for learning how a STEP song is put together. Play it with **DEMO SONG** on the
page, or on the FM-1: SEQ to the CHAIN page, PRESETS back once (past chain 1) to **DEMO SONG**, then PLAY. Every
pattern can be opened in STEP (pattern slots D1 to D8) and copied into a slot of your own to change.

The source of every note is `tools/demo_korobeiniki.mjs`; the page's copy (`js/demo.js`) and the FM-1's
(`firmware/src/gb1_demo.h`) are written from it.

## The plan

- **Key and tempo.** E minor, 150 BPM, straight (swing 50). Steps are 16ths: 16 steps a bar, so one 64-step
  pattern is 4 bars (6.4 seconds).
- **Form.** The tune has two 4-bar halves (call them A1 and A2), so the A section is two patterns. The song is A
  three times, each time different, with a B section in the middle:

  | Pattern | Section | What happens |
  | --- | --- | --- |
  | D1 | A1, intro | the melody alone over a soft pad, bass in half notes, quarter hats |
  | D2 | A2, intro | the counter-line comes in softly, backbeat on 3, a snare roll into the band |
  | D3 | A1, full band | counter-line, a moving bass, kick and snare |
  | D4 | A2, full band | the same idea, ending in a tom fill into B |
  | D5 | B1 | something new: G major, long notes, half-time drums |
  | D6 | B2 | climbs to the highest note of the song, stops on B7, snare build |
  | D7 | A1, final | the melody an octave up, more kick |
  | D8 | A2, final | the octave-up ending: a fill and one held E minor hit |

- **The chain.** DEMO is D1 D2 D3 D4 D5 D6 D7 D8, each x1, ONCE. A chain step that is a pattern plays its whole
  length as one pass, and the next pattern starts on the very next 16th, so a song made of 4-bar patterns sounds
  like one long piece.
- **Chords.** A1: Em, B7 / Em, C / F#m7b5, B7 / Em. A2: Am, D7 / G, C / F#m7b5, B7 / Em. B: G / D / Em / C, then
  Am / D / Em, B7 / B7. Every lane below is written against these.

## The four lanes, and why

In AUTHENTIC mode lane n plays the Game Boy's channel n with the patch playing's settings for it. The demo sets
its own patch, **KOROBEINIKI**, when it plays (or when you load a D pattern):

- **Lane 1, pulse 1: the melody.** 25 % duty (the bright, thin "lead" sound), volume 13, a slow fade. A note longer
  than one step is the note followed by **ties**: a quarter note is the note, two ties, then a one-step rest, so each
  note is a little detached, like a folk dance. Held notes longer than about half a second get a gentle vibrato
  (the patch's vibrato waits 28 frames). **Accents** (velocity 127) mark where phrases start and the high points:
  the first note of each half, the top E of A2.
- **Lane 2, pulse 2: the counter-line.** 50 % duty and quieter, so it sits under the melody. It mostly moves a third
  below the tune, but where the melody holds a long note it moves on its own (the run up into A2 in bar 4, the
  answering phrases in B while the melody waits on C and on F#). In the intro it is a soft pad; in the final A it
  goes up an octave with the melody.
- **Lane 3, wave: the bass.** Written an octave above where it sounds (the patch's wave channel is coarse -12, as
  the factory basses are), so the grid reads in a comfortable range. It walks: root, a chord tone, a passing note,
  and climbs chromatically into the next chord (E, F#, G, G# into Am). In B it changes to a long-short "charleston"
  rhythm so B feels different before you notice the new tune. Soft notes (velocity under 80) play the wave at
  half level: the intro bass uses that.
- **Lane 4, noise: the drums.** Each note's name picks the drum (DRUM_OF): **C** kick (C2), **D** snare (D5),
  **F#** hat (F#7), **A** tom (A2, A3, A4). In AUTHENTIC the noise follows the keys, so these are a low thump, a
  crack and a hiss; in POLY each name plays the factory drum. Only one noise sound at a time, so the beat is built by
  taking turns: kick on 1 and 3, snare on 2 and 4, hats in between. Hats are soft (velocity 58) so the kick and
  snare speak. Every pattern's last bar is a fill or a turnaround, so you always hear the next section coming.

## Pattern by pattern

- **D1 (A1, intro).** Melody at velocity 96. Pad: two long notes a bar (E, D#; B, C; C, D#), then in bar 4 it climbs
  E F# G A while the melody holds its E. Bass: half notes on the roots, quiet. Drums: hats on the beat; bar 4 adds
  kicks on 1 and 3.
- **D2 (A2, intro).** The pad follows the new chords (Am to D7, G to C). Drums: kick on 1, snare on 3, hats in
  eighths; bar 4 is a 16th-note snare roll getting louder (60 up to an accent), the classic "here comes the band".
- **D3 (A1, full band).** The counter-line in thirds, the walking bass at full level, the groove in two versions
  (bar 2 pushes a kick onto the "and" of 2). Bar 4: a small fill.
- **D4 (A2, full band).** As D3 for the second half. Bar 4: toms down (A4 A4 A3 A3 A2) and an accented snare into B.
- **D5 (B1).** Original material: the melody moves in long notes in G major (D E D B, A B A F#...), the counter-line
  holds half notes under it, and while the melody waits on C in bar 4 the counter-line answers (E G A G). Drums go
  half-time: snare only on 3, which makes the section breathe.
- **D6 (B2).** The melody climbs (C, D, F#, up to G, the highest note in the song) and stops on a long F# over B7:
  the half cadence that asks for the tune to come back. Under it the counter-line runs a B7 arpeggio up and back down, the
  bass plays straight eighths, and the drums build: snare 8ths then 16ths getting louder, toms, a kick.
- **D7 (A1, final).** The melody an octave up, the counter-line an octave up too (still a third below), more kicks
  (groove C kicks on 2's "and" and before 1).
- **D8 (A2, final).** The same, then the ending: bar 3 is a long fill (snare, then toms down), bar 4 is G, E, and on
  beat 3 every lane hits together, accented and held: E minor (E in the melody, B in the harmony, E in the bass, a
  kick), then two steps of rest. The chain is ONCE, so it stops there.

## Things to try

- Copy D3 to one of your slots (STEP: COPY DEMO D3 TO SLOT, or load D3 and SAVE on 1 to 8), then mute a lane by
  turning its notes into rests, and hear what that lane was doing.
- Change a copy's tempo or swing (try swing 58 on B): in a chain, a pattern's tempo starts exactly at its first step.
- Make a chain of your own: P1 x2, then D5 and D6, then your P1 again. Patterns and takes can be mixed in one chain.
- Switch to POLY: lanes 1 to 3 then play the factory patches QUARTER LEAD, THIN LEAD and WAVE BASS (pattern bytes 9
  to 11), lane 4 the factory drums.
