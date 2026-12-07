/* SPDX-License-Identifier: GPL-3.0-only */
/* Copyright (C) 2026 Amy (DjRaptorG) and Rai */
/* GB-1: the DMG APU, a port of js/apu.js to integer C (see gb_apu.h). Each piece below names the js function it
 * follows; the behaviour is meant to be the same to the master cycle. References: Pan Docs (Audio, Audio
 * Registers, Audio Details), blargg's dmg_sound notes, gbdev's "Game Boy Sound Hardware". */
#include "gb_apu.h"

const int32_t GB_HP_K23 = 33443;                /* 1 - 0.996013, Q23 */
const int32_t GB_LP_Q15 = 26840;                /* 0.819082 */
#define GRIT_MUL 2236962                        /* 512 * 65536 / 15: (15 n - 2 d) (vol + 1) -> Q14 */

static const uint8_t DUTY_MASK[4] = {0x80, 0x81, 0xE1, 0x7E};   /* bit k: duty step k is high (js DUTY_TABLE) */
#define INL static inline __attribute__((always_inline))
static const uint8_t WAVE_SHIFT[4] = {4, 0, 1, 2};               /* NR32 output level -> right shift */
static const uint8_t NOISE_DIV[8] = {8, 16, 32, 48, 64, 80, 96, 112};

static uint32_t clean_base;                     /* the clean mixer's 1 / cycles, for cycles base and base + 1 */
static int32_t clean_mul[2];

/* ---- the sample clock */
void gb_clock_init(gb_clock_t *c, uint32_t sr)  /* 4194304 / sr as an integer and a 32-bit fraction, by long
                                                   division in 32 bits (sr < 65536; no 64-bit divide) */
{
    uint32_t q = GB_MASTER_CLOCK / sr, r = GB_MASTER_CLOCK % sr, hi, k;
    hi = (r << 16) / sr;
    r = (r << 16) % sr;
    c->step = q;
    c->step_frac = hi << 16 | (r << 16) / sr;
    c->frac = 0;
    clean_base = q;
    for (k = 0; k < 2u; k++) clean_mul[k] = (int32_t)((512u << 16) / (15u * (q + k)));
}

void gb_clock_take(gb_clock_t *c, uint16_t *cyc, uint32_t n)
{
    uint32_t i;
    for (i = 0; i < n; i++) {
        uint32_t f = c->frac + c->step_frac;
        cyc[i] = (uint16_t)(c->step + (f < c->frac));   /* (the carry) */
        c->frac = f;
    }
}

/* ---- registers (js write, _triggerPulse, _sweepCalc, _noisePeriod, _powerOff) */
INL int32_t noise_period(const gb_ch_t *c)
{
    if (c->shift >= 14u) return 0;              /* shift 14/15: the LFSR gets no clocks */
    return (int32_t)NOISE_DIV[c->div_code] << c->shift;
}

INL uint32_t sweep_calc(gb_ch_t *c)
{
    uint32_t d = (uint32_t)c->shadow >> c->sweep_shift, nf;
    if (c->sweep_neg) { nf = c->shadow - d; c->neg_used = 1; }
    else nf = c->shadow + d;
    if (nf > 2047u) c->enabled = 0;
    return nf;
}

static void trigger_pulse(gb_ch_t *c, int has_sweep)
{
    c->enabled = c->dac;
    if (c->len_counter == 0) c->len_counter = 64;
    c->timer = (2048 - (int32_t)c->freq) * 4;
    c->vol = c->env_init;
    c->env_timer = c->env_period ? c->env_period : 8u;
    if (has_sweep) {
        c->shadow = c->freq;
        c->sweep_timer = c->sweep_period ? c->sweep_period : 8u;
        c->sweep_enabled = c->sweep_period != 0 || c->sweep_shift != 0;
        c->neg_used = 0;
        if (c->sweep_shift) sweep_calc(c);
    }
}

static void power_off(gb_apu_t *a)
{
    uint32_t r, k;
    for (r = 0x10; r <= 0x25u; r++) gb_apu_write(a, r, 0);
    for (k = 0; k < 4u; k++) { a->ch[k].enabled = 0; a->ch[k].dac = 0; }
}

void gb_apu_write(gb_apu_t *a, uint32_t reg, uint32_t v)
{
    gb_ch_t *c1 = &a->ch[0], *c2 = &a->ch[1], *c3 = &a->ch[2], *c4 = &a->ch[3], *c;
    reg &= 0xFFu;
    v &= 0xFFu;
    if (reg >= 0x30u && reg <= 0x3Fu) {
        uint32_t i = (reg - 0x30u) * 2u;
        a->wave[i] = (uint8_t)(v >> 4);
        a->wave[i + 1u] = (uint8_t)(v & 15u);
        return;
    }
    if (reg == GB_NR52) {
        uint32_t on = (v & 0x80u) != 0;
        if (!on && a->power) power_off(a);
        if (on && !a->power) { a->fs_step = 0; a->fs_counter = GB_FS_CYCLES; }
        a->power = (uint8_t)on;
        return;
    }
    if (!a->power) return;
    switch (reg) {
    case GB_NR10: {
        uint32_t neg = (v >> 3) & 1u;
        c1->sweep_period = (uint8_t)((v >> 4) & 7u);
        c1->sweep_shift = (uint8_t)(v & 7u);
        if (c1->sweep_neg && !neg && c1->neg_used) c1->enabled = 0;   /* negate cleared after a negate calc */
        c1->sweep_neg = (uint8_t)neg;
        break;
    }
    case GB_NR11: case GB_NR21:
        c = reg == GB_NR11 ? c1 : c2;
        c->duty = (uint8_t)(v >> 6);
        c->len_counter = (uint16_t)(64u - (v & 63u));
        break;
    case GB_NR12: case GB_NR22: case GB_NR42:
        c = reg == GB_NR12 ? c1 : reg == GB_NR22 ? c2 : c4;
        c->env_init = (uint8_t)(v >> 4);
        c->env_up = (uint8_t)((v >> 3) & 1u);
        c->env_period = (uint8_t)(v & 7u);
        c->dac = (v & 0xF8u) != 0;
        if (!c->dac) c->enabled = 0;
        break;
    case GB_NR13: c1->freq = (uint16_t)((c1->freq & 0x700u) | v); break;
    case GB_NR23: c2->freq = (uint16_t)((c2->freq & 0x700u) | v); break;
    case GB_NR33: c3->freq = (uint16_t)((c3->freq & 0x700u) | v); break;
    case GB_NR14: case GB_NR24:
        c = reg == GB_NR14 ? c1 : c2;
        c->freq = (uint16_t)((c->freq & 0xFFu) | (v & 7u) << 8);
        c->len_enable = (uint8_t)((v >> 6) & 1u);
        if (v & 0x80u) trigger_pulse(c, reg == GB_NR14);
        break;
    case GB_NR30: c3->dac = (v & 0x80u) != 0; if (!c3->dac) c3->enabled = 0; break;
    case GB_NR31: c3->len_counter = (uint16_t)(256u - v); break;
    case GB_NR32: c3->level = (uint8_t)((v >> 5) & 3u); break;
    case GB_NR34:
        c3->freq = (uint16_t)((c3->freq & 0xFFu) | (v & 7u) << 8);
        c3->len_enable = (uint8_t)((v >> 6) & 1u);
        if (v & 0x80u) {
            c3->enabled = c3->dac;
            if (c3->len_counter == 0) c3->len_counter = 256;
            c3->timer = (2048 - (int32_t)c3->freq) * 2 + 6;   /* DMG: the first read comes a little late */
            c3->pos = 0;                        /* (buffer keeps the old sample until the first step, as on DMG) */
        }
        break;
    case GB_NR41: c4->len_counter = (uint16_t)(64u - (v & 63u)); break;
    case GB_NR43: c4->shift = (uint8_t)(v >> 4); c4->width7 = (uint8_t)((v >> 3) & 1u); c4->div_code = (uint8_t)(v & 7u); break;
    case GB_NR44:
        c4->len_enable = (uint8_t)((v >> 6) & 1u);
        if (v & 0x80u) {
            c4->enabled = c4->dac;
            if (c4->len_counter == 0) c4->len_counter = 64;
            c4->timer = noise_period(c4);
            c4->lfsr = 0x7FFF;
            c4->vol = c4->env_init;
            c4->env_timer = c4->env_period ? c4->env_period : 8u;
        }
        break;
    case GB_NR50: a->vol_l = (uint8_t)((v >> 4) & 7u); a->vol_r = (uint8_t)(v & 7u); break;
    case GB_NR51: a->nr51 = (uint8_t)v; break;
    default: break;
    }
}

void gb_apu_init(gb_apu_t *a)
{
    uint32_t k, i;
    uint8_t *p = (uint8_t *)a;
    for (i = 0; i < sizeof *a; i++) p[i] = 0;
    for (k = 0; k < 4u; k++) a->ch[k].timer = 8192;
    a->ch[0].duty = a->ch[1].duty = 2;
    a->ch[3].lfsr = 0x7FFF;
    a->power = 1;
    a->vol_l = a->vol_r = 7;
    a->nr51 = 0xFF;
    a->fs_counter = GB_FS_CYCLES;
}

/* ---- the frame sequencer (js _clockFrameSequencer, _clockLength, _clockSweep, _clockEnvelope) */
INL void clock_fs(gb_apu_t *a)
{
    uint32_t s = a->fs_step, k;
    if ((s & 1u) == 0) {
        for (k = 0; k < 4u; k++) {
            gb_ch_t *c = &a->ch[k];
            if (c->len_enable && c->len_counter > 0 && --c->len_counter == 0) c->enabled = 0;
        }
    }
    if (s == 2u || s == 6u) {
        gb_ch_t *c = &a->ch[0];
        if (c->sweep_timer <= 1u) {             /* (js: --sweepTimer <= 0) */
            c->sweep_timer = c->sweep_period ? c->sweep_period : 8u;
            if (c->sweep_enabled && c->sweep_period) {
                uint32_t nf = sweep_calc(c);
                if (nf <= 2047u && c->sweep_shift) {
                    c->freq = (uint16_t)nf;
                    c->shadow = (uint16_t)nf;
                    sweep_calc(c);              /* the overflow check again, with the new value */
                }
            }
        } else c->sweep_timer--;
    }
    if (s == 7u) {
        static const uint8_t ENV_CH[3] = {0, 1, 3};
        for (k = 0; k < 3u; k++) {
            gb_ch_t *c = &a->ch[ENV_CH[k]];
            if (c->env_period == 0) continue;
            if (c->env_timer <= 1u) {
                c->env_timer = c->env_period;
                if (c->env_up && c->vol < 15u) c->vol++;
                else if (!c->env_up && c->vol > 0) c->vol--;
            } else c->env_timer--;
        }
    }
    a->fs_step = (uint8_t)((s + 1u) & 7u);
}

/* ---- the channels (js _runChannels): samples i..j-1, sample i with `first` cycles, the others cyc[s]. Each
 * sample's digital value goes to d[s] times the pan weights: grit, the value at the sample's end; clean, the value
 * summed over the sample's cycles. A run of one "sample" with zero weights only advances the channel. */

INL void run_pulse(gb_ch_t *c, const uint16_t *cyc, uint32_t i, uint32_t j, int32_t first, int clean,
                   int32_t wl, int32_t wr, int32_t *dl, int32_t *dr)
{
    int32_t t = c->timer, per = (2048 - (int32_t)c->freq) * 4, vol = c->vol;
    uint32_t pos = c->pos, mask = DUTY_MASK[c->duty & 3u], s;
    if (!c->enabled) { c->out = 0; return; }
    for (s = i; s < j; s++) {
        int32_t cy = s == i ? first : (int32_t)cyc[s], d;
        if (!clean) {
            t -= cy;
            while (t <= 0) { t += per; pos = (pos + 1u) & 7u; }
            d = (mask >> pos) & 1u ? vol : 0;
        } else {
            int32_t out = (mask >> pos) & 1u ? vol : 0;
            d = 0;
            while (cy >= t) { d += t * out; cy -= t; t = per; pos = (pos + 1u) & 7u; out = (mask >> pos) & 1u ? vol : 0; }
            d += cy * out;
            t -= cy;
        }
        dl[s] += wl * d;
        dr[s] += wr * d;
    }
    c->timer = t;
    c->pos = (uint8_t)pos;
    c->out = (uint8_t)((mask >> pos) & 1u ? vol : 0);
}

INL void run_wave(gb_ch_t *c, const uint8_t *wave, const uint16_t *cyc, uint32_t i, uint32_t j, int32_t first,
                  int clean, int32_t wl, int32_t wr, int32_t *dl, int32_t *dr)
{
    int32_t t = c->timer, per = (2048 - (int32_t)c->freq) * 2;
    uint32_t pos = c->pos, buf = c->buffer, sh = WAVE_SHIFT[c->level & 3u], s;
    if (!c->enabled) { c->out = 0; return; }
    for (s = i; s < j; s++) {
        int32_t cy = s == i ? first : (int32_t)cyc[s], d;
        if (!clean) {
            t -= cy;
            while (t <= 0) { t += per; pos = (pos + 1u) & 31u; buf = wave[pos]; }
            d = (int32_t)(buf >> sh);
        } else {
            int32_t out = (int32_t)(buf >> sh);
            d = 0;
            while (cy >= t) { d += t * out; cy -= t; t = per; pos = (pos + 1u) & 31u; buf = wave[pos]; out = (int32_t)(buf >> sh); }
            d += cy * out;
            t -= cy;
        }
        dl[s] += wl * d;
        dr[s] += wr * d;
    }
    c->timer = t;
    c->pos = (uint8_t)pos;
    c->buffer = (uint8_t)buf;
    c->out = (uint8_t)(buf >> sh);
}

INL uint32_t popcount16(uint32_t x)            /* (no library call: this runs from RAM) */
{
    x = x - ((x >> 1) & 0x5555u);
    x = (x & 0x3333u) + ((x >> 2) & 0x3333u);
    x = (x + (x >> 4)) & 0x0F0Fu;
    return (x + (x >> 8)) & 0x1Fu;
}

/* k LFSR clocks at once, exactly (js lfsrStep k times): the next c feedback bits only read bits the shift has not
 * reached yet, for c up to 14 (15-bit) or 6 (7-bit: the feedback also lands in bit 6) */
INL uint32_t lfsr_steps(uint32_t l, uint32_t k, uint32_t w7)
{
    uint32_t lim = w7 ? 6u : 14u;
    while (k) {
        uint32_t c = k > lim ? lim : k, m = (1u << c) - 1u, x = (l ^ (l >> 1)) & m;
        l = (l >> c) | x << (15u - c);
        if (w7) l = (l & ~(m << (7u - c))) | x << (7u - c);
        k -= c;
    }
    return l;
}

INL void run_noise(gb_ch_t *c, const uint16_t *cyc, uint32_t i, uint32_t j, int32_t first, int clean,
                   int32_t wl, int32_t wr, int32_t *dl, int32_t *dr)
{
    int32_t t = c->timer, per = noise_period(c), vol = c->vol;
    uint32_t l = c->lfsr, w7 = c->width7, s;
    if (!c->enabled) { c->out = 0; return; }
    if (!per) per = 0x7FFFFFFF;                 /* (js: _noisePeriod() || 0x7fffffff) */
    for (s = i; s < j; s++) {
        int32_t cy = s == i ? first : (int32_t)cyc[s], d;
        if (t == 0) d = clean ? cy * ((l & 1u) ? 0 : vol) : ((l & 1u) ? 0 : vol);   /* stopped */
        else if (!clean) {
            uint32_t k = 0;
            t -= cy;
            while (t <= 0) { t += per; k++; }
            if (k) l = lfsr_steps(l, k, w7);
            d = (l & 1u) ? 0 : vol;
        } else if (cy < t) {                    /* clean, no clock in this sample */
            d = cy * ((l & 1u) ? 0 : vol);
            t -= cy;
        } else {                                /* clean: K clocks; the output after the first K-1 lasts a period
                                                   each, the K-th the rest of the sample. Bit 0 after the next c
                                                   clocks is bits 1..c now (c as lfsr_steps), so their outputs are
                                                   counted in one go */
            uint32_t k = 1, full, lim = w7 ? 6u : 14u;
            d = t * ((l & 1u) ? 0 : vol);
            cy -= t;
            while (cy >= per) { cy -= per; k++; }
            full = k - 1u;
            while (k) {
                uint32_t c = k > lim ? lim : k, f = full < c ? full : c, ones = popcount16((l >> 1) & ((1u << f) - 1u));
                d += (int32_t)(f - ones) * per * vol;
                full -= f;
                l = lfsr_steps(l, c, w7);
                k -= c;
            }
            d += cy * ((l & 1u) ? 0 : vol);
            t = per - cy;
        }
        dl[s] += wl * d;
        dr[s] += wr * d;
    }
    c->timer = t;
    c->lfsr = (uint16_t)l;
    c->out = (uint8_t)((l & 1u) ? 0 : vol);
}

INL void run_all(gb_apu_t *a, const uint16_t *cyc, uint32_t i, uint32_t j, int32_t first, int clean,
                 uint32_t pl, uint32_t pr, int32_t *dl, int32_t *dr)
{
    run_pulse(&a->ch[0], cyc, i, j, first, clean, (int32_t)(pl & 1u), (int32_t)(pr & 1u), dl, dr);
    run_pulse(&a->ch[1], cyc, i, j, first, clean, (int32_t)(pl >> 1 & 1u), (int32_t)(pr >> 1 & 1u), dl, dr);
    run_wave(&a->ch[2], a->wave, cyc, i, j, first, clean, (int32_t)(pl >> 2 & 1u), (int32_t)(pr >> 2 & 1u), dl, dr);
    run_noise(&a->ch[3], cyc, i, j, first, clean, (int32_t)(pl >> 3 & 1u), (int32_t)(pr >> 3 & 1u), dl, dr);
}

void gb_apu_step(gb_apu_t *a, uint32_t cycles)  /* js step(): the channels and the frame sequencer, no output */
{
    int32_t dummy[2] = {0, 0};
    while (cycles) {
        uint32_t chunk = cycles < (uint32_t)a->fs_counter ? cycles : (uint32_t)a->fs_counter;
        run_all(a, 0, 0, 1, (int32_t)chunk, 0, 0, 0, dummy, dummy + 1);
        a->fs_counter -= (int32_t)chunk;
        cycles -= chunk;
        if (a->fs_counter == 0) { a->fs_counter = GB_FS_CYCLES; clock_fs(a); }
    }
}

/* the channels that count on each side: DAC on and routed there (a channel with its DAC on but stopped still
 * outputs its DAC's zero level, +1, as js render does) */
INL uint32_t side_mask(const gb_apu_t *a, uint32_t pan)
{
    uint32_t k, m = 0;
    for (k = 0; k < 4u; k++) if (a->ch[k].dac && (pan >> k & 1u)) m |= 1u << k;
    return m;
}
INL int32_t count4(uint32_t m) { return (int32_t)((m & 1u) + (m >> 1 & 1u) + (m >> 2 & 1u) + (m >> 3 & 1u)); }

int32_t gb_apu_rest_l(const gb_apu_t *a) { return count4(side_mask(a, a->nr51 >> 4)) * (a->vol_l + 1) * 512; }
int32_t gb_apu_rest_r(const gb_apu_t *a) { return count4(side_mask(a, a->nr51 & 15u)) * (a->vol_r + 1) * 512; }
void gb_apu_settle(gb_apu_t *a) { a->hp_l = gb_apu_rest_l(a) * 32768; a->hp_r = gb_apu_rest_r(a) * 32768; a->lp_l = a->lp_r = 0; }

uint32_t gb_apu_status(const gb_apu_t *a, uint32_t ch)
{
    const gb_ch_t *c = &a->ch[ch & 3u];
    return (uint32_t)c->enabled | (uint32_t)(c->vol & 15u) << 1 | (uint32_t)(c->freq & 2047u) << 5;
}

int gb_apu_quiet(const gb_apu_t *a)            /* js isQuiet; the capacitor settled to within 2/16384 */
{
    uint32_t k;
    int32_t dl, dr;
    static const uint8_t ENV_CH[3] = {0, 1, 3};
    for (k = 0; k < 3u; k++) {
        const gb_ch_t *c = &a->ch[ENV_CH[k]];
        if (c->enabled && !(c->vol == 0 && !(c->env_up && c->env_period))) return 0;
    }
    if (a->ch[2].enabled && a->ch[2].level != 0) return 0;
    dl = ((a->hp_l + 16384) >> 15) - gb_apu_rest_l(a);
    dr = ((a->hp_r + 16384) >> 15) - gb_apu_rest_r(a);
    return dl < 3 && dl > -3 && dr < 3 && dr > -3;
}

/* ---- render (js render) */
static int32_t dL[GB_BLOCK_MAX], dR[GB_BLOCK_MAX];   /* the digital sums of a block, each side */

GB_HOT void gb_apu_render(gb_apu_t *a, const uint16_t *cyc, uint32_t n, int clean, int32_t gain, int32_t *out)
{
    uint32_t pl = side_mask(a, a->nr51 >> 4), pr = side_mask(a, a->nr51 & 15u), i, j, s, k;
    int32_t nl = count4(pl) * 15, nr = count4(pr) * 15, vl = a->vol_l + 1, vr = a->vol_r + 1, lead = 0;
    int32_t hpl = a->hp_l, hpr = a->hp_r, lpl = a->lp_l, lpr = a->lp_r;
    if (n > GB_BLOCK_MAX) n = GB_BLOCK_MAX;
    for (s = 0; s < n; s++) dL[s] = dR[s] = 0;
    for (k = 0; k < 4u; k++) a->peak[k] = 0;
    /* segments between frame-sequencer ticks: whole samples, then the cycles of a sample up to a tick inside it */
    i = 0;
    while (i < n) {
        int32_t rem = a->fs_counter, c = (int32_t)cyc[i] - lead;
        j = i;
        while (j < n && c <= rem) {             /* sample j ends at or before the tick */
            rem -= c;
            j++;
            c = j < n ? (int32_t)cyc[j] : 0;
            if (rem == 0) break;
        }
        if (j > i) {
            if (clean) run_all(a, cyc, i, j, (int32_t)cyc[i] - lead, 1, pl, pr, dL, dR);
            else run_all(a, cyc, i, j, (int32_t)cyc[i] - lead, 0, pl, pr, dL, dR);
            for (k = 0; k < 4u; k++) if (a->ch[k].out > a->peak[k]) a->peak[k] = a->ch[k].out;
        }
        if (rem == 0) { clock_fs(a); a->fs_counter = GB_FS_CYCLES; lead = 0; i = j; continue; }
        if (j == n) { a->fs_counter = rem; break; }
        /* the tick falls inside sample j: run up to it (clean: summed into sample j), tick, the rest next */
        if (clean) run_all(a, cyc, 0, 1, rem, 1, pl, pr, dL + j, dR + j);
        else run_all(a, cyc, 0, 1, rem, 0, 0, 0, dL + j, dR + j);
        clock_fs(a);
        a->fs_counter = GB_FS_CYCLES;
        lead = (j == i ? lead : 0) + rem;
        i = j;
    }
    /* the DACs (0..15 -> +1..-1), NR51, NR50, the output capacitor, the gain */
    for (s = 0; s < n; s++) {
        int32_t l, r, ol, or_;
        if (clean) {
            int32_t cy = (int32_t)cyc[s], m = clean_mul[((uint32_t)cy - clean_base) & 1u];
            l = ((nl * cy - 2 * dL[s]) * vl * m) >> 16;
            r = ((nr * cy - 2 * dR[s]) * vr * m) >> 16;
        } else {
            l = ((nl - 2 * dL[s]) * vl * GRIT_MUL) >> 16;
            r = ((nr - 2 * dR[s]) * vr * GRIT_MUL) >> 16;
        }
        ol = l - ((hpl + 16384) >> 15);         /* (js: ol = l - hp; hp = l - ol * factor, i.e. hp += ol (1 - factor)) */
        hpl += (ol * GB_HP_K23) >> 8;
        or_ = r - ((hpr + 16384) >> 15);
        hpr += (or_ * GB_HP_K23) >> 8;
        if (clean) {
            lpl += ((ol - lpl) * GB_LP_Q15) >> 15;
            lpr += ((or_ - lpr) * GB_LP_Q15) >> 15;
            ol = lpl;
            or_ = lpr;
        }
        out[2u * s] += (ol * gain) >> 11;
        out[2u * s + 1u] += (or_ * gain) >> 11;
    }
    a->hp_l = hpl; a->hp_r = hpr; a->lp_l = lpl; a->lp_r = lpr;
}
