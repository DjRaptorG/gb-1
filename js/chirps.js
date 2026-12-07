// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Amy (DjRaptorG) and Rai
//
// The confirmation chirps, the same as the firmware's (firmware/src/gb1_take.c CN_*): short motifs on a Game Boy
// pulse channel of an APU of their own, mixed under the voices. Each note: [MIDI note (0: a gap), ms, duty, NR10].
// README.md "Confirmations" says which sound means what.
export const CHIRPS = {
  SAVED: [[72, 70, 2, 0], [79, 120, 2, 0]],                        // rising two-tone
  LOADED: [[64, 110, 2, 0x25]],                                    // one note, sweeping up
  EMPTY: [[38, 220, 0, 0]],                                        // a low buzz: empty slot, nothing there
  TICK: [[96, 12, 1, 0]],                                          // a question waits (again every 300 ms); a detent
  CLEARED: [[84, 50, 1, 0], [72, 90, 1, 0]],                       // a drop of an octave
  ERROR: [[67, 90, 2, 0], [60, 90, 2, 0], [52, 160, 2, 0]],        // three, falling
  RECORD: [[60, 60, 1, 0], [0, 40, 0, 0], [60, 60, 1, 0]],         // RECORD mode: two low knocks
  STEP: [[72, 35, 2, 0], [76, 35, 2, 0], [79, 35, 2, 0], [84, 35, 2, 0]],   // STEP mode: a run up
  CHAIN: [[67, 50, 2, 0], [72, 50, 2, 0], [67, 50, 2, 0], [72, 90, 2, 0]],  // CHAIN mode: a swing
};
