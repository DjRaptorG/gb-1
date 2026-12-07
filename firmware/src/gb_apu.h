/* SPDX-License-Identifier: GPL-3.0-only */
/* Copyright (C) 2026 Amy (DjRaptorG) and Rai */
/* GB-1: the Game Boy (DMG) APU, integer only. A port of js/apu.js (the reference, tested in tests/apu.test.mjs):
 * the same registers, the same master-clock timers (4,194,304 Hz), frame sequencer, sweep, envelopes, length
 * counters and LFSR, so the period math is exact. No float, no 64-bit divide, no malloc.
 *
 * Rendering does not clock the chip 4 MHz times a sample: each channel keeps its timer as a countdown in master
 * cycles and the renderer takes away a sample's worth of cycles at a time (95 or 96 at 44.1 kHz, from a phase
 * accumulator with a 32-bit fraction, shared by every APU), handling only the timer expiries that fall inside it. The frame
 * sequencer splits a block where it ticks, to the exact cycle. Output: each APU's mix as Q14 after NR50 and the
 * output capacitor's high-pass, times a Q12 gain, added into a Q15 stereo buffer. */
#ifndef GB_APU_H
#define GB_APU_H
#include <stdint.h>

#define GB_MASTER_CLOCK 4194304u
#define GB_FS_CYCLES 8192u                      /* 512 Hz frame sequencer */
#define GB_BLOCK_MAX 256u                       /* the most samples one render call takes */

#ifndef GB_HOT
#define GB_HOT
#endif

enum { GB_NR10 = 0x10, GB_NR11, GB_NR12, GB_NR13, GB_NR14, GB_NR21 = 0x16, GB_NR22, GB_NR23, GB_NR24,
       GB_NR30 = 0x1A, GB_NR31, GB_NR32, GB_NR33, GB_NR34, GB_NR41 = 0x20, GB_NR42, GB_NR43, GB_NR44,
       GB_NR50 = 0x24, GB_NR51, GB_NR52, GB_WAVE = 0x30 };

typedef struct {
    int32_t timer;                              /* master cycles to the next step (0 on CH4: the LFSR is stopped) */
    uint16_t freq, len_counter, shadow, lfsr;
    uint8_t enabled, dac, duty, pos, vol, env_init, env_up, env_period, env_timer, len_enable;
    uint8_t sweep_period, sweep_neg, sweep_shift, sweep_timer, sweep_enabled, neg_used;
    uint8_t level, buffer;                      /* CH3: output level code, the sample last read */
    uint8_t shift, width7, div_code;            /* CH4: NR43 */
    uint8_t out;                                /* the digital output now, 0..15 */
} gb_ch_t;

typedef struct {
    gb_ch_t ch[4];
    uint8_t wave[32];                           /* 32 four-bit samples */
    uint8_t power, vol_l, vol_r, nr51, fs_step, peak[4];
    int32_t fs_counter;
    int32_t hp_l, hp_r;                         /* the output capacitor, Q14 with 15 more bits (Q29) */
    int32_t lp_l, lp_r;                         /* the clean mode's low-pass, Q14 */
} gb_apu_t;

/* the cycles of each of n samples (95 or 96 at 44.1 kHz), from a 16.16 accumulator: one sequence for every APU */
typedef struct { uint32_t step, step_frac, frac; } gb_clock_t;
void gb_clock_init(gb_clock_t *c, uint32_t sample_rate);
void gb_clock_take(gb_clock_t *c, uint16_t *cyc, uint32_t n);

void gb_apu_init(gb_apu_t *a);                  /* powered on, NR50 0x77, NR51 0xFF, everything else 0 */
void gb_apu_write(gb_apu_t *a, uint32_t reg, uint32_t v);
void gb_apu_step(gb_apu_t *a, uint32_t cycles); /* run the chip without output (tests, js step()) */
/* a channel's status in one word, for the main loop: bit 0 enabled, 1-4 volume, 5-15 the period register */
uint32_t gb_apu_status(const gb_apu_t *a, uint32_t ch);
/* the DC level that a silent chip settles to (the high-pass's resting point), Q14 */
int32_t gb_apu_rest_l(const gb_apu_t *a);
int32_t gb_apu_rest_r(const gb_apu_t *a);
void gb_apu_settle(gb_apu_t *a);                /* the capacitor already charged (no thump at start) */
int gb_apu_quiet(const gb_apu_t *a);            /* nothing can sound until the next write (js isQuiet) */

/* render n samples (cycles each from cyc[]); clean: cycle-averaged plus the 12 kHz low-pass, else DMG grit
 * (point sampled). Adds (Q14 * gain_q12) >> 11 to out[2i], out[2i+1] (Q15). */
GB_HOT void gb_apu_render(gb_apu_t *a, const uint16_t *cyc, uint32_t n, int clean, int32_t gain_q12, int32_t *out);

/* the coefficients, for FS = 44100 (computed offline, as RULES.md wants; tools/gen_gb_tables.py) */
extern const int32_t GB_HP_K23;                 /* 1 - 0.999958 ^ (4194304 / 44100), Q23 */
extern const int32_t GB_LP_Q15;                 /* 1 - exp(-2 pi 12000 / 44100), Q15 */
#endif
