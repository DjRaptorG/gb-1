/* SPDX-License-Identifier: GPL-3.0-only */
/* Copyright (C) 2026 Amy (DjRaptorG) and Rai */
/* GB-1's C core on this computer (tests/fw/run_tests.sh builds and runs it):
 *  - the cases of tests/apu.test.mjs, on gb_apu.c: frequency by zero crossings, duty ratios, envelope step timing,
 *    LFSR periods, sweep, length;
 *  - gb_apu.c against js/apu.js, sample for sample, in both modes (the reference from tests/fw/gen_apu_ref.mjs);
 *  - the driver's note -> period and note -> noise clock against js/engine.js;
 *  - the driver (gb1.c): the factory bank's 64-byte frames, every patch rendering in both modes, the arpeggio's
 *    64 Hz steps, the library's flash store;
 *  - a timing of the render on this computer.
 *   build/host/apu_test [build/apu_ref.txt] */
#define main host_main                          /* (the host's main: this file has its own) */
#include "../../firmware/src/gb1.c"
#undef main
#include <time.h>
#include <math.h>

static int fails, passes;
static void check(int ok, const char *what, const char *detail)
{
    printf("  %s  %s%s%s%s\n", ok ? "ok  " : "FAIL", what, detail[0] ? "  (" : "", detail, detail[0] ? ")" : "");
    if (ok) passes++; else fails++;
}

static void fresh(gb_apu_t *a)
{
    gb_apu_init(a);
    gb_apu_write(a, GB_NR52, 0x80); gb_apu_write(a, GB_NR50, 0x77); gb_apu_write(a, GB_NR51, 0xFF);
}

/* render n samples at 44.1 kHz into L (and R), writes applied before sample 0 by the caller */
static void render_n(gb_apu_t *a, gb_clock_t *c, int clean, int32_t *L, int32_t *R, uint32_t n)
{
    static uint16_t cy[256];
    static int32_t buf[512];
    uint32_t i = 0, k;
    while (i < n) {
        uint32_t m = n - i > 256u ? 256u : n - i;
        memset(buf, 0, sizeof buf);
        gb_clock_take(c, cy, m);
        gb_apu_render(a, cy, m, clean, 4096, buf);
        for (k = 0; k < m; k++) { L[i + k] = buf[2u * k]; if (R) R[i + k] = buf[2u * k + 1u]; }
        i += m;
    }
}

static double rising(const int32_t *b, uint32_t from, uint32_t n)
{
    uint32_t i, c = 0;
    for (i = from + 1u; i < n; i++) if (b[i - 1u] < 0 && b[i] >= 0) c++;
    return c;
}

static void test_chip(void)
{
    static int32_t L[88200];
    char d[96];
    gb_apu_t a;
    gb_clock_t c;
    uint32_t duty, i;
    printf("pitch\n");
    snprintf(d, sizeof d, "x=%d", period_of(69 << 8, 0));
    check(period_of(69 << 8, 0) == 1750, "A4 maps to period 1750", d);

    printf("frequency by zero crossings (2 s at 44.1 kHz, first 0.25 s skipped)\n");
    for (i = 0; i < 3u; i++) {
        static const char *const NAME[3] = {"CH2 pulse 50% x=1750", "CH1 pulse 12.5% x=1546", "CH3 wave triangle x=1750"};
        double f, want;
        uint32_t k;
        fresh(&a);
        gb_clock_init(&c, 44100);
        if (i == 0u) { gb_apu_write(&a, GB_NR21, 0x80); gb_apu_write(&a, GB_NR22, 0xF0); gb_apu_write(&a, GB_NR23, 1750 & 255); gb_apu_write(&a, GB_NR24, 0x80 | 1750 >> 8); want = 131072.0 / (2048 - 1750); }
        else if (i == 1u) { gb_apu_write(&a, GB_NR11, 0); gb_apu_write(&a, GB_NR12, 0xF0); gb_apu_write(&a, GB_NR13, 1546 & 255); gb_apu_write(&a, GB_NR14, 0x80 | 1546 >> 8); want = 131072.0 / (2048 - 1546); }
        else {
            gb_apu_write(&a, GB_NR30, 0x80);
            for (k = 0; k < 16u; k++) gb_apu_write(&a, 0x30 + k, (uint32_t)((SHAPE[0][2 * k] << 4) | SHAPE[0][2 * k + 1]));
            gb_apu_write(&a, GB_NR32, 0x20); gb_apu_write(&a, GB_NR33, 1750 & 255); gb_apu_write(&a, GB_NR34, 0x80 | 1750 >> 8);
            want = 65536.0 / (2048 - 1750);
        }
        render_n(&a, &c, 0, L, 0, 88200);
        f = rising(L, 11025, 88200) / 1.75;
        snprintf(d, sizeof d, "measured %.2f Hz, expected %.2f Hz", f, want);
        check(f - want < 1 && want - f < 1, NAME[i], d);
    }

    printf("duty ratio (digital output sampled every 4 cycles)\n");
    for (duty = 0; duty < 4u; duty++) {
        static const double WANT[4] = {0.125, 0.25, 0.5, 0.75};
        uint32_t hi = 0, n = 0;
        double r;
        fresh(&a);
        gb_apu_write(&a, GB_NR11, duty << 6); gb_apu_write(&a, GB_NR12, 0xF0); gb_apu_write(&a, GB_NR13, 0); gb_apu_write(&a, GB_NR14, 0x87);
        for (i = 0; i < 1024u * 8u * 4u; i++) { gb_apu_step(&a, 4); if (a.ch[0].out > 0) hi++; n++; }
        r = (double)hi / n;
        snprintf(d, sizeof d, "duty %u: measured %.2f%%", duty, r * 100);
        check(r - WANT[duty] < 0.002 && WANT[duty] - r < 0.002, "duty ratio", d);
    }

    printf("envelope step timing (64 Hz)\n");
    for (i = 0; i < 3u; i++) {
        static const uint32_t PER[3] = {1, 3, 7};
        uint32_t ch[6], nc = 0, t = 0, last, ok = 1, k;
        fresh(&a);
        gb_apu_write(&a, GB_NR12, 0xF0 | PER[i]); gb_apu_write(&a, GB_NR13, 0); gb_apu_write(&a, GB_NR14, 0x87);
        last = a.ch[0].vol;
        while (nc < 6u && t < 4194304u * 2u) { gb_apu_step(&a, 64); t += 64; if (a.ch[0].vol != last) { ch[nc++] = t; last = a.ch[0].vol; } }
        for (k = 1; k < nc; k++) ok &= ch[k] - ch[k - 1u] == 65536u * PER[i];
        snprintf(d, sizeof d, "period %u: a step every %u cycles", PER[i], 65536u * PER[i]);
        check(nc == 6u && ok, "envelope step", d);
    }
    fresh(&a);
    gb_apu_write(&a, GB_NR12, 0x0D); gb_apu_write(&a, GB_NR14, 0x80);
    gb_apu_step(&a, 65536u * 5u * 20u);
    check(a.ch[0].vol == 15u, "envelope up stops at 15", "");

    printf("noise LFSR (through CH4: divisor 8, shift 0 = a clock every 8 cycles)\n");
    for (i = 0; i < 2u; i++) {
        uint32_t start, n = 0;
        fresh(&a);
        gb_apu_write(&a, GB_NR42, 0xF0); gb_apu_write(&a, GB_NR43, i ? 0x08 : 0x00); gb_apu_write(&a, GB_NR44, 0x80);
        gb_apu_step(&a, 8 * 1000);
        start = a.ch[3].lfsr;
        do { gb_apu_step(&a, 8); n++; } while (a.ch[3].lfsr != start && n < 70000u);
        snprintf(d, sizeof d, "measured %u", n);
        check(n == (i ? 127u : 32767u), i ? "7-bit LFSR period = 127" : "15-bit LFSR period = 32767", d);
    }

    printf("sweep, length\n");
    fresh(&a);
    gb_apu_write(&a, GB_NR10, 0x11); gb_apu_write(&a, GB_NR12, 0xF0); gb_apu_write(&a, GB_NR13, 0); gb_apu_write(&a, GB_NR14, 0x84);
    i = a.ch[0].freq;
    gb_apu_step(&a, 8192 * 8);
    snprintf(d, sizeof d, "%u -> %u", i, a.ch[0].freq);
    check(a.ch[0].freq > i, "sweep up raises the period register", d);
    gb_apu_step(&a, 8192 * 8);
    check(!a.ch[0].enabled, "sweep overflow past 2047 disables CH1", "");
    fresh(&a);
    gb_apu_write(&a, GB_NR10, 0x19); gb_apu_write(&a, GB_NR12, 0xF0); gb_apu_write(&a, GB_NR13, 0); gb_apu_write(&a, GB_NR14, 0x84);
    gb_apu_step(&a, 8192 * 4);
    snprintf(d, sizeof d, "1024 -> %u", a.ch[0].freq);
    check(a.ch[0].freq < 1024u, "sweep down lowers the period register", d);
    fresh(&a);
    gb_apu_write(&a, GB_NR21, 0x80 | (64 - 32)); gb_apu_write(&a, GB_NR22, 0xF0); gb_apu_write(&a, GB_NR24, 0xC7);
    {
        uint32_t t = 0;
        double ms;
        while (a.ch[1].enabled && t < 4194304u) { gb_apu_step(&a, 256); t += 256; }
        ms = t * 1000.0 / 4194304;
        snprintf(d, sizeof d, "%.1f ms", ms);
        check(ms > 120.5 && ms < 129.5, "length 32 cuts CH2 after 32/256 s", d);
    }
}

/* ---- against js/apu.js */
static void test_vs_js(const char *path)
{
    FILE *f = fopen(path, "r");
    static char line[1 << 20];
    static int32_t L[44100], R[44100], JL[44100], JR[44100];
    static uint32_t wat[256], wreg[256], wval[256];
    char d[160];
    uint32_t cases = 0, pn = 0, pbad = 0, pint_bad = 0, nn = 0, nbad = 0;
    int32_t worst_all = 0;
    if (!f) { printf("  skip  no %s (node tests/fw/gen_apu_ref.mjs %s)\n", path, path); return; }
    printf("gb_apu.c against js/apu.js (44.1 kHz, 0.5 s each, Q15)\n");
    while (fgets(line, sizeof line, f)) {
        if (!strncmp(line, "case ", 5)) {
            unsigned grit_, n, nw = 0, i, k, big = 0;
            char name[128];
            int32_t worst = 0;
            double se = 0, ss = 0;
            gb_apu_t a;
            gb_clock_t c;
            sscanf(line, "case %u %u %127[^\n]", &grit_, &n, name);
            while (fgets(line, sizeof line, f) && line[0] == 'w') { sscanf(line, "w %u %u %u", &wat[nw], &wreg[nw], &wval[nw]); nw++; }
            for (k = 0, i = 0; k < 2u; k++) {   /* the L line is in `line`; then R */
                char *p = line + 2, *e;
                int32_t *dst = k ? JR : JL;
                if (k) fgets(line, sizeof line, f), p = line + 2;
                for (i = 0; i < n; i++) { dst[i] = (int32_t)strtol(p, &e, 10); p = e; }
            }
            gb_apu_init(&a);
            gb_clock_init(&c, 44100);
            for (i = 0, k = 0; i < n;) {
                uint32_t next;
                while (k < nw && wat[k] <= i) { gb_apu_write(&a, wreg[k], wval[k]); k++; }
                next = k < nw ? wat[k] : n;
                render_n(&a, &c, !grit_, L + i, R + i, next - i);
                i = next;
            }
            for (i = 0; i < n; i++) {
                int32_t dl = L[i] - JL[i], dr = R[i] - JR[i];
                if (dl < 0) dl = -dl;
                if (dr < 0) dr = -dr;
                if (dl > worst) worst = dl;
                if (dr > worst) worst = dr;
                if (dl > 16 || dr > 16) big++;
                se += (double)dl * dl + (double)dr * dr;
                ss += (double)JL[i] * JL[i] + (double)JR[i] * JR[i];
            }
            if (worst > worst_all) worst_all = worst;
            snprintf(d, sizeof d, "max diff %d LSB, %u of %u samples off by more than 16, error %.1f dB under the signal",
                     worst, big, n, ss > 0 ? 10 * log10(ss / (se + 1e-9)) : 0.0);
            check(worst <= 32 && big <= n / 1000u, name, d);
            printf("        (%s)\n", grit_ ? "grit" : "clean");
            cases++;
        }
        if (line[0] == 'p') {
            unsigned q, xp, xw;
            sscanf(line, "p %u %u %u", &q, &xp, &xw);
            pn++;
            if ((uint32_t)period_of((int32_t)q, 0) != xp || (uint32_t)period_of((int32_t)q, 1) != xw) { pbad++; if (q % 256u == 0) pint_bad++; }
        }
        if (line[0] == 'n') {
            unsigned q, want;
            sscanf(line, "n %u %u", &q, &want);
            nn++;
            if (noise_of((int32_t)q) != want) nbad++;
        }
    }
    fclose(f);
    printf("the driver's tables against js/engine.js\n");
    snprintf(d, sizeof d, "%u pitches, %u differ (%u of them whole notes)", pn, pbad, pint_bad);
    check(pint_bad == 0 && pbad * 200u <= pn, "note -> 11-bit period, pulse and wave", d);
    snprintf(d, sizeof d, "%u notes, %u differ", nn, nbad);
    check(nbad == 0, "note -> noise clock (key tracking)", d);
    (void)cases; (void)worst_all;
}

/* ---- the driver */
static int32_t blk[2u * HALF_FRAMES];
static int32_t run_blocks(uint32_t nb)          /* the audio interrupt nb times; the peak */
{
    int32_t pk = 0;
    uint32_t b, i;
    for (b = 0; b < nb; b++) {
        memset(blk, 0, sizeof blk);
        app_audio(blk, HALF_FRAMES);
        for (i = 0; i < 2u * HALF_FRAMES; i++) { int32_t x = blk[i] < 0 ? -blk[i] : blk[i]; if (x > pk) pk = x; }
    }
    return pk;
}

static void test_driver(void)
{
    char d[96];
    uint32_t i, bad = 0, m;
    uint8_t b[PATCH_BYTES];
    printf("patches and driver\n");
    snprintf(d, sizeof d, "%u patches", NFACTORY);
    check(NFACTORY >= 24u, "factory bank", d);
    for (i = 0; i < NFACTORY; i++) {
        gbp_t p;
        unpack(&p, FACTORY[i]);
        pack(&p, b);
        if (memcmp(b, FACTORY[i], PATCH_BYTES)) { bad++; printf("        %.12s differs\n", (const char *)FACTORY[i]); }
    }
    check(bad == 0, "every factory frame round-trips through unpack/pack (as the page's)", "");
    memcpy(b, FACTORY[0], PATCH_BYTES);
    b[0] = 0; b[1] = 'x'; b[16] = 0xF7; b[59] = 0xF0; b[61] = 0x7F; b[29] = 0x73;
    patch_sane(b);
    check(b[0] == '?' && b[1] == 'X' && (b[16] >> 4) == 3u && (b[16] & 3u) == 3u && (b[59] & 15u) == 1u &&
          (b[59] >> 4) == 4u && (int8_t)b[61] == 48 && (b[29] >> 4) == 3u, "a wild frame is made safe (as normalizePatch)", "");

    gb_clock_init(&clk, FS);
    settle = 0;
    store_load();
    for (m = 0; m < 2u; m++) {
        int32_t peak = 0;
        uint32_t s;
        all_off();
        set_mode(m, 6);
        run_blocks(2);
        for (s = 0; s < NFACTORY; s++) {
            static const uint8_t CHORD[6] = {60, 64, 67, 71, 74, 77};
            uint32_t k;
            load_slot(s);
            for (k = 0; k < (m ? 6u : 1u); k++) note_on(CHORD[k], 110);
            for (k = 0; k < 12u; k++) {         /* (12 buffers, a driver frame every ~2.7) */
                int32_t p = run_blocks(1);
                if (p > peak) peak = p;
                if (k % 3u == 2u) frame();
            }
            all_off();
            for (k = 0; k < 4u; k++) { run_blocks(1); frame(); }
        }
        snprintf(d, sizeof d, "%s: peak %.2f", m ? "poly (6)" : "authentic", peak / 32768.0);
        check(peak > 1638 && peak <= 32768, "every factory patch renders, peak within (0.05, 1]", d);
    }
    {
        uint32_t s, changes = 0, k;
        int32_t last = -1;
        all_off();
        set_mode(MODE_AUTH, 6);
        for (s = 0; s < NFACTORY && memcmp(lib[s], "MAJOR ARP", 9); s++) ;
        load_slot(s);
        note_on(60, 100);
        for (k = 0; k < 64u; k++) {
            frame();
            if (vo[0].cs[0].last_p != last) { changes++; last = vo[0].cs[0].last_p; }
            run_blocks(3);
        }
        snprintf(d, sizeof d, "%u changes in 64 frames", changes);
        check(changes >= 62u && changes <= 66u, "major arp changes pitch every driver frame", d);
        all_off();
    }
    {
        uint8_t keep[PATCH_BYTES];
        memset(host_flash, 0xFF, sizeof host_flash);
        store_load();
        check(!memcmp(lib[0], FACTORY[0], PATCH_BYTES) && !slot_used(NFACTORY), "an empty store gives the factory bank", "");
        memcpy(lib[40], FACTORY[3], PATCH_BYTES);
        memcpy(lib[40], "MY LEAD     ", 12);
        memcpy(keep, lib[40], PATCH_BYTES);
        check(store_save() == 0u, "save", "");
        memset(lib, 0, sizeof lib);
        store_load();
        check(!memcmp(lib[40], keep, PATCH_BYTES) && !memcmp(lib[0], FACTORY[0], PATCH_BYTES), "a save reads back", "");
        host_flash[sizeof(store_head_t) + 200u] ^= 0x10;
        store_load();
        check(!slot_used(40) && !memcmp(lib[0], FACTORY[0], PATCH_BYTES), "a damaged store gives the factory bank", "");
    }
}

/* ---- the render's time on this computer: the worst case, every APU with every channel sounding, the noise at its
 * fastest clock (12 LFSR steps a sample) */
static void bench(void)
{
    static gb_apu_t a[NV_MAX];
    static uint16_t cy[HALF_FRAMES];
    static int32_t buf[2u * HALF_FRAMES];
    gb_clock_t c;
    uint32_t v, k, mode_, trial, reps = 1000;
    printf("render time on this computer (worst case: all four channels, noise at 512 kHz)\n");
    for (mode_ = 0; mode_ < 2u; mode_++) {
        struct timespec t0, t1;
        double us;
        for (v = 0; v < NV_MAX; v++) {
            fresh(&a[v]);
            gb_apu_write(&a[v], GB_NR11, 0x80); gb_apu_write(&a[v], GB_NR12, 0xF0); gb_apu_write(&a[v], GB_NR13, 0x00); gb_apu_write(&a[v], GB_NR14, 0x87);
            gb_apu_write(&a[v], GB_NR21, 0x40); gb_apu_write(&a[v], GB_NR22, 0xF0); gb_apu_write(&a[v], GB_NR23, 0x80); gb_apu_write(&a[v], GB_NR24, 0x87);
            gb_apu_write(&a[v], GB_NR30, 0x80); gb_apu_write(&a[v], GB_NR32, 0x20); gb_apu_write(&a[v], GB_NR33, 0x40); gb_apu_write(&a[v], GB_NR34, 0x87);
            gb_apu_write(&a[v], GB_NR42, 0xF0); gb_apu_write(&a[v], GB_NR43, 0x00); gb_apu_write(&a[v], GB_NR44, 0x80);
        }
        gb_clock_init(&c, 44100);
        for (us = 1e9, trial = 0; trial < 7u; trial++) {   /* (the best of 7: this computer may be busy) */
            double t;
            clock_gettime(CLOCK_MONOTONIC, &t0);
            for (k = 0; k < reps; k++) {
                gb_clock_take(&c, cy, HALF_FRAMES);
                for (v = 0; v < NV_MAX; v++) gb_apu_render(&a[v], cy, HALF_FRAMES, (int)mode_, 2000, buf);
            }
            clock_gettime(CLOCK_MONOTONIC, &t1);
            t = ((t1.tv_sec - t0.tv_sec) * 1e9 + (t1.tv_nsec - t0.tv_nsec)) / 1e3 / reps;
            if (t < us) us = t;
        }
        printf("        %s: %.1f us a 256-frame buffer for %u APUs, %.1f us an APU (%.0f ns a sample-APU)\n",
               mode_ ? "clean" : "grit", us, NV_MAX, us / NV_MAX, us / NV_MAX / HALF_FRAMES * 1000);
    }
}

int main(int argc, char **argv)
{
    host_midi_quiet = 1;
    test_chip();
    test_vs_js(argc > 1 ? argv[1] : "build/apu_ref.txt");
    test_driver();
    bench();
    printf("\n%d passed, %d failed\n", passes, fails);
    return fails ? 1 : 0;
}
