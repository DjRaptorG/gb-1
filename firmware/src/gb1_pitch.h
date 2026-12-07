/* SPDX-License-Identifier: GPL-3.0-only */
/* Copyright (C) 2026 Amy (DjRaptorG) and Rai */
/* GB-1: pitches to registers, without floats. A pitch is a MIDI note in 1/256 semitones (q8); the tables are
 * tools/gen_gb_tables.py's. */
#pragma once
#include <stdint.h>
#include "gb1_tables.h"

static int32_t period_of(int32_t n, int wave)   /* js periodForNote: the nearest 11-bit period for pitch n (q8) */
{
    uint32_t s, p;
    if (n < 0) return 0;
    s = (uint32_t)n >> 8;
    if (s > 191u) return 2047;
    p = (uint32_t)(((uint64_t)PSEMI[s] * TFRAC[n & 255]) >> 30);   /* 131072 / f, Q16 */
    if (wave) p >>= 1;
    p = (p + 32767u) >> 16;                     /* (js Math.round(2048 - P): halves round P down) */
    return p >= 2048u ? 0 : (int32_t)(2048u - p) > 2047 ? 2047 : (int32_t)(2048u - p);
}

static uint32_t noise_of(int32_t n)             /* js noiseForNote: NR43's shift << 4 | divisor for the nearest rate */
{
    uint32_t k, best = 0;
    int32_t bd = 0x7FFFFFFF;
    for (k = 0; k < 112u; k++) {
        int32_t e = NOISE_Q8[k] - n;
        if (e < 0) e = -e;
        if (e < bd) { bd = e; best = k; }
    }
    return (best >> 3) << 4 | (best & 7u);
}
