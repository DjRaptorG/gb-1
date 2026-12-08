/* SPDX-License-Identifier: GPL-3.0-only */
/* Copyright (C) 2026 Amy (DjRaptorG) and Rai. The write queue, the library store, the channel 16 patch protocol
 * and the panel's drawing follow SID-1's sid1.c (putchdev, GPL-3.0). */
/* GB-1: the Game Boy's sound chip (gb_apu.c, a port of js/apu.js) as an instrument on the FM-1. The sound driver
 * is js/engine.js ported to integers: a patch says which of the four channels sound on a note, and a 64 Hz driver
 * frame (the envelope clock's rate) rewrites the period registers for vibrato, arpeggio, portamento and pitch bend,
 * as a GB music driver does from its interrupt.
 *
 *   AUTHENTIC  one APU, four channels, mono with legato (last note wins; held notes come back)
 *   POLY       N APUs (1 to 8), one note each; a new note takes the voice released longest ago, else the oldest
 *
 *   keys         play (full velocity: the FM-1's keys have none); MIDI on any channel (16 is also the page's)
 *   PRESETS      the library slot (128, empty ones skipped); SAVE keeps the patch as edited in its slot
 *   pages        HOME pulse 1 (again: sweep), ENV pulse 2 (again: tune), EDIT wave (again: draw), FX noise
 *                (again: noise 2), LFO mod, ARP arpeggio (again: patch), GLO global (again: master). Four knobs
 *                each; SEL turns the page's channel on or off; ALGORITHM picks the channel on TUNE, the arpeggio's
 *                notes on ARP, the shape on WAVE, the step on DRAW; SELECT steps through the pages
 *   REC PLAY     the take recorder (gb1_take.c): record what is played, loop it, overdub; SEQ its page (TAKE)
 *   OCT- OCT+    the octave
 *   MIDI out     the keys as notes and the knobs as the README's CCs on channel 1, so the FM-1 can play the web
 *                synth; LOCAL OFF (GLO again) silences the FM-1's own sound
 *
 * The main loop never touches the APUs: it queues register writes (wq_*), which the audio interrupt applies
 * before it renders, as SID-1 does. */
#define APP_NAME "GB-1"                       /* the rescue and the crash screen say this */
#include "platform.c"
#include "gb_apu.h"
#include "gb1_pitch.h"
#include "gb1_factory.h"

#ifdef GB1_HOST
#define FM1_TICKS_PER_US 24u
static uint32_t fm1_ticks(void) { return fm1_ms * 24000u; }   /* host: the same 24 MHz units, simulated time */
#endif

#define NV_MAX 8u                               /* APUs */
#define PATCH_BYTES 64u

/* ---- the register write queue: the main loop writes, the audio interrupt applies (one writer each) */
#define WQ 1024u
#define WQ_CTL 0x10u                            /* dev WQ_CTL | v: a command for APU v (reg = CTL_...) */
enum { CTL_RESET = 1, CTL_SETTLE, CTL_WAKE, CTL_SLEEP };
#define WQ_AT 0x80000000u                       /* an entry with the top bit: what follows is due at sample (e & 0x7FFFFFFF)
                                                   (STEP mode's notes, gb1_step.c); the interrupt renders up to it first */
static uint32_t wq[WQ];                         /* dev << 16 | reg << 8 | value */
static volatile uint32_t wq_w, wq_r;
static volatile uint32_t smp_now;               /* interrupt -> main loop: the samples rendered (the next buffer starts here) */
#ifdef GB1_HOST
static int host_trig;                           /* GB_TRIG set: each trigger write, at its sample (tests/fw/step_test.py) */
#endif

static void q(uint32_t dev, uint32_t reg, uint32_t val)
{
    while (wq_w + 1u - wq_r > WQ) platform_poll();   /* full: the interrupt empties it every 5.8 ms */
    wq[wq_w % WQ] = dev << 16 | (reg & 0xFFu) << 8 | (val & 0xFFu);
    RING_PUBLISH();
    wq_w++;
#ifdef GB1_HOST
    if (host_log && dev < NV_MAX) printf("%6u ms  APU %u %02X %02X\n", fm1_ms, dev, reg & 0xFFu, val & 0xFFu);
#endif
}

static void q_at(uint32_t at)                   /* the writes queued next are due at sample `at` (never earlier) */
{
    while (wq_w + 1u - wq_r > WQ) platform_poll();
    wq[wq_w % WQ] = WQ_AT | (at & 0x7FFFFFFFu);
    RING_PUBLISH();
    wq_w++;
}

/* ---- the sound (audio interrupt) */
static gb_apu_t apu[NV_MAX];
static uint8_t awake[NV_MAX];                   /* the interrupt's own: rendered */
static gb_clock_t clk;
static uint16_t cyc[HALF_FRAMES];
static volatile uint32_t grit = 1;              /* main loop -> interrupt: 1 = DMG grit, 0 = clean */
static volatile uint32_t local_off;             /* main loop -> interrupt: 1 = LOCAL OFF, the FM-1 only a controller */
static volatile int32_t gain_q12 = 4915;        /* main loop -> interrupt: the voices' gain (js render) */
static volatile uint32_t ch_stat[NV_MAX][4];    /* interrupt -> main loop: gb_apu_status, as of stat_seq */
static volatile uint32_t stat_seq[NV_MAX];      /* wq_r + 1 when the status was taken (0: never) */
static volatile uint32_t quiet_seq[NV_MAX];     /* wq_r + 1 when the APU was last found quiet, else 0 */
static volatile uint32_t meter;                 /* the four channels' peaks of the last buffer, a byte each */
static volatile uint32_t load_ticks;            /* the interrupt's time, the worst since the main loop read it */
#define SETTLE_BUFFERS 24u                      /* 140 ms of silence at power-on */
static uint32_t settle = SETTLE_BUFFERS;
/* gb_apu_render lives in RAM, out of a direct call's reach from flash */
static void (*volatile render)(gb_apu_t *, const uint16_t *, uint32_t, int, int32_t, int32_t *) = gb_apu_render;

static int32_t knee(int32_t x)                  /* js render's soft knee above 0.8, so stacked voices never clip hard */
{
    int32_t a = x < 0 ? -x : x, e, k, f, y;
    if (a <= 26214) return x;
    e = (a - 26214) * 5;                        /* in 1/2048 of a table step (409.6) */
    k = e >> 11;
    if (k >= 128) y = 26214 + KNEE[128];
    else { f = e & 2047; y = 26214 + KNEE[k] + (((int32_t)KNEE[k + 1] - KNEE[k]) * f >> 11); }
    return x < 0 ? -y : y;
}

/* the chirps (gb1_take.c chirp()): one more APU of its own, only its CH1, mixed under the voices */
#define CHIRP_DEV NV_MAX                        /* q() device: the chirp APU */
#define CHIRP_WAKE 0xF0u                        /* its "registers" past the real ones: wake (settled), sleep */
#define CHIRP_SLEEP 0xF1u
#define CHIRP_GAIN 2048                         /* Q12: 0.5, against the voices' 1.2 */
static gb_apu_t chirp_apu;
static uint8_t chirp_awake;                     /* the interrupt's own */

static uint32_t render_seg(uint32_t s0, uint32_t s1, int clean, int32_t g, int32_t *out, uint32_t pk)
{                                               /* samples s0..s1 of the buffer, every APU awake; the peaks so far */
    uint32_t v, k;
    if (s1 <= s0) return pk;
    if (chirp_awake) render(&chirp_apu, cyc + s0, s1 - s0, clean, CHIRP_GAIN, out + 2u * s0);
    for (v = 0; v < NV_MAX; v++) {
        gb_apu_t *a = &apu[v];
        if (!awake[v]) continue;
        render(a, cyc + s0, s1 - s0, clean, g, out + 2u * s0);
        for (k = 0; k < 4u; k++) {
            uint32_t sh = k * 8u;
            if (a->peak[k] > (pk >> sh & 0xFFu)) pk = (pk & ~(0xFFu << sh)) | (uint32_t)a->peak[k] << sh;
        }
    }
    return pk;
}

static void app_audio(int32_t *out, uint32_t n)
{
    uint32_t i, v, t0 = fm1_ticks(), dt, pk = 0, r, seg = 0;
    int clean = !grit;
    int32_t g = gain_q12;
    gb_clock_take(&clk, cyc, n);
    while (wq_r != wq_w) {
        uint32_t e = wq[wq_r % WQ], dev = e >> 16, reg = e >> 8 & 0xFFu, val = e & 0xFFu;
        if (e & WQ_AT) {                        /* the rest is due at a sample: render up to it, or wait for it */
            uint32_t at = (e - smp_now) & 0x7FFFFFFFu;
            if (at >= 0x40000000u) at = 0;     /* (already past: now) */
            if (at >= n) break;                 /* a later buffer's */
            if (at > seg) { pk = render_seg(seg, at, clean, g, out, pk); seg = at; }
            wq_r++;
            continue;
        }
        if (dev == CHIRP_DEV) {
            if (reg == CHIRP_WAKE) {            /* CH1 only, both sides, its DAC on at volume 0, the capacitor charged */
                gb_apu_init(&chirp_apu);
                gb_apu_write(&chirp_apu, GB_NR51, 0x11);
                gb_apu_write(&chirp_apu, GB_NR12, 0x08);
                gb_apu_settle(&chirp_apu);
                chirp_awake = 1;
            }
            else if (reg == CHIRP_SLEEP) chirp_awake = 0;
            else gb_apu_write(&chirp_apu, reg, val);
        } else if (dev & WQ_CTL) {
            v = dev & (NV_MAX - 1u);
            if (reg == CTL_RESET) { gb_apu_init(&apu[v]); awake[v] = 0; quiet_seq[v] = 0; }
            else if (reg == CTL_SETTLE) gb_apu_settle(&apu[v]);
            else if (reg == CTL_WAKE) awake[v] = 1;
            else if (reg == CTL_SLEEP) awake[v] = 0;
        } else if (dev < NV_MAX) {
            gb_apu_write(&apu[dev], reg, val);
#ifdef GB1_HOST
            if (host_trig && (val & 0x80u) && (reg == GB_NR14 || reg == GB_NR24 || reg == GB_NR34 || reg == GB_NR44))
                printf("smp %u APU %u trig %02X\n", smp_now + seg, dev, reg);
#endif
        }
        wq_r++;
    }
    r = wq_r + 1u;
    pk = render_seg(seg, n, clean, g, out, pk);
    for (v = 0; v < NV_MAX; v++) {
        gb_apu_t *a = &apu[v];
        uint32_t k;
        if (!awake[v]) continue;
        for (k = 0; k < 4u; k++) ch_stat[v][k] = gb_apu_status(a, k);
        stat_seq[v] = r;
        quiet_seq[v] = gb_apu_quiet(a) ? r : 0u;
    }
    meter = pk;
    smp_now += n;
    for (i = 0; i < 2u * n; i++) out[i] = settle || local_off ? 0 : knee(out[i]);
    if (settle) settle--;
    dt = fm1_ticks() - t0;
    if (dt > load_ticks) load_ticks = dt;
}

/* ---- patches: the 64-byte frame of js/engine.js (packPatch / unpackPatch, README.md "64-byte patch frame"),
 * unpacked into ranges the driver can trust (js normalizePatch) */
typedef struct {
    uint8_t on, duty, vol, env_up, env_period, length, pan, delay, fixed, level, shift, width7, divisor, key_track;
    int8_t coarse, fine;
} chp_t;
typedef struct {
    char name[13];
    uint8_t category, release, vel_sens, legato, sw_period, sw_neg, sw_shift;
    chp_t ch[4];
    uint8_t wave[32];
    uint8_t vib_depth, vib_rate, vib_delay, porta, arp_on, arp_speed, arp_n;
    int8_t arp[4];
} gbp_t;

static int32_t clampi(int32_t v, int32_t lo, int32_t hi) { return v < lo ? lo : v > hi ? hi : v; }

static void unpack(gbp_t *p, const uint8_t *b)  /* js unpackPatch + normalizePatch */
{
    uint32_t i, n = 12, k;
    static const uint8_t TONE[3] = {17, 24, 30};
    memset(p, 0, sizeof *p);
    while (n && (b[n - 1u] == ' ' || (b[n - 1u] >= 9u && b[n - 1u] <= 13u) || b[n - 1u] == 0xA0u)) n--;   /* trimEnd */
    for (i = 0; i < n; i++) {
        uint8_t c = b[i];
        if (c >= 'a' && c <= 'z') c = (uint8_t)(c - 32);
        p->name[i] = (char)(c >= 0x20u && c <= 0x7Eu ? c : '?');
    }
    if (!n) memcpy(p->name, "UNTITLED", 9);
    p->category = b[13] >> 4;
    p->release = b[13] & 7u;
    for (k = 0; k < 4u; k++) p->ch[k].on = b[12] >> k & 1u;
    p->arp_on = b[12] >> 4 & 1u;
    p->vel_sens = b[12] >> 5 & 1u;
    p->legato = b[12] >> 6 & 1u;
    p->sw_period = b[14] >> 4 & 7u; p->sw_neg = b[14] >> 3 & 1u; p->sw_shift = b[14] & 7u;
    for (k = 0; k < 2u; k++) {
        chp_t *c = &p->ch[k];
        uint8_t env = b[k ? 22 : 15], dp = b[k ? 23 : 16];
        c->vol = env >> 4; c->env_up = env >> 3 & 1u; c->env_period = env & 7u;
        c->duty = (uint8_t)clampi(dp >> 4, 0, 3); c->pan = dp & 3u;
    }
    p->ch[2].level = (uint8_t)clampi(b[29] >> 4, 0, 3);
    p->ch[2].pan = b[29] & 3u;
    for (k = 0; k < 3u; k++) {
        chp_t *c = &p->ch[k];
        const uint8_t *t = b + TONE[k];
        c->length = (uint8_t)clampi(t[0], 0, k == 2u ? 255 : 64);
        c->coarse = (int8_t)clampi((int8_t)t[1], -24, 24);
        c->fine = (int8_t)clampi((int8_t)t[2], -50, 50);
        c->delay = t[3];
        c->fixed = (uint8_t)clampi(t[4], 0, 127);
    }
    for (i = 0; i < 32u; i++) p->wave[i] = i & 1u ? b[35 + (i >> 1)] & 15u : b[35 + (i >> 1)] >> 4;
    p->ch[3].vol = b[51] >> 4; p->ch[3].env_up = b[51] >> 3 & 1u; p->ch[3].env_period = b[51] & 7u;
    p->ch[3].shift = b[52] >> 4; p->ch[3].width7 = b[52] >> 3 & 1u; p->ch[3].divisor = b[52] & 7u;
    p->ch[3].key_track = b[53] >> 4 & 1u; p->ch[3].pan = b[53] & 3u;
    p->ch[3].length = (uint8_t)clampi(b[54], 0, 64);
    p->ch[3].delay = b[55];
    p->vib_depth = b[56] >> 4; p->vib_rate = b[56] & 15u; p->vib_delay = b[57];
    p->porta = b[58];
    p->arp_speed = (uint8_t)clampi(b[59] & 15u, 1, 15);
    p->arp_n = (uint8_t)clampi(b[59] >> 4, 1, 4);
    for (i = 0; i < 4u; i++) p->arp[i] = i < p->arp_n ? (int8_t)clampi((int8_t)b[60 + i], -48, 48) : 0;
}

static void pack(const gbp_t *p, uint8_t *b)    /* js packPatch */
{
    uint32_t i, k;
    static const uint8_t TONE[3] = {17, 24, 30};
    memset(b, 0, PATCH_BYTES);
    for (i = 0; i < 12u && p->name[i]; i++) b[i] = (uint8_t)p->name[i];
    for (; i < 12u; i++) b[i] = ' ';           /* (space padded) */
    b[12] = (uint8_t)(p->ch[0].on | p->ch[1].on << 1 | p->ch[2].on << 2 | p->ch[3].on << 3 | p->arp_on << 4 |
                      p->vel_sens << 5 | p->legato << 6);
    b[13] = (uint8_t)(p->category << 4 | p->release);
    b[14] = (uint8_t)(p->sw_period << 4 | p->sw_neg << 3 | p->sw_shift);
    for (k = 0; k < 2u; k++) {
        const chp_t *c = &p->ch[k];
        b[k ? 22 : 15] = (uint8_t)(c->vol << 4 | c->env_up << 3 | c->env_period);
        b[k ? 23 : 16] = (uint8_t)(c->duty << 4 | c->pan);
    }
    b[29] = (uint8_t)(p->ch[2].level << 4 | p->ch[2].pan);
    for (k = 0; k < 3u; k++) {
        const chp_t *c = &p->ch[k];
        uint8_t *t = b + TONE[k];
        t[0] = c->length; t[1] = (uint8_t)c->coarse; t[2] = (uint8_t)c->fine; t[3] = c->delay; t[4] = c->fixed;
    }
    for (i = 0; i < 16u; i++) b[35 + i] = (uint8_t)(p->wave[2u * i] << 4 | p->wave[2u * i + 1u]);
    b[51] = (uint8_t)(p->ch[3].vol << 4 | p->ch[3].env_up << 3 | p->ch[3].env_period);
    b[52] = (uint8_t)(p->ch[3].shift << 4 | p->ch[3].width7 << 3 | p->ch[3].divisor);
    b[53] = (uint8_t)(p->ch[3].key_track << 4 | p->ch[3].pan);
    b[54] = p->ch[3].length; b[55] = p->ch[3].delay;
    b[56] = (uint8_t)(p->vib_depth << 4 | p->vib_rate);
    b[57] = p->vib_delay; b[58] = p->porta;
    b[59] = (uint8_t)(p->arp_n << 4 | p->arp_speed);
    for (i = 0; i < 4u; i++) b[60 + i] = (uint8_t)(i < p->arp_n ? p->arp[i] : 0);
}

static void patch_sane(uint8_t *b)              /* whatever came in, as the page's normalizePatch would leave it */
{
    gbp_t p;
    unpack(&p, b);
    pack(&p, b);
}

#define NSLOT 128u
static uint8_t lib[NSLOT][PATCH_BYTES];         /* empty: name byte 0 is 0 (a real name never has a 0) */
static uint32_t slot_used(uint32_t i) { return i < NSLOT && lib[i][0] != 0; }

static int32_t slot_step(uint32_t from, int32_t turn)   /* the next used slot that way (-1: none) */
{
    uint32_t i = from, k;
    int32_t step = turn > 0 ? 1 : -1;
    for (; turn; turn -= step) {
        for (k = 0; k < NSLOT; k++) {
            i = (uint32_t)((int32_t)i + step + (int32_t)NSLOT) % NSLOT;
            if (slot_used(i)) break;
        }
        if (k == NSLOT) return -1;
    }
    return (int32_t)i;
}

/* ---- the library in flash, read back at boot: [header][lib], the header written last, so a save cut short reads
 * as none. Its own place past SID-1's (0xA7000..0xB0000) and OPN-1's (0x97000..0xA7000), so switching keeps all */
#ifndef STORE_AT                                /* (platform.c has them; the host build does not) */
#define STORE_AT 0x000B0000u
#define STORE_LEN (16u * 1024u)
#endif
#ifndef TAKE_AT                                 /* the take slots (gb1_take.c): 8 x 8 KiB after the library */
#define TAKE_AT 0x000B4000u
#define TAKE_LEN (64u * 1024u)
#endif
#ifndef PAT_AT                                  /* the STEP patterns (gb1_step.c): 8 x 4 KiB after the takes */
#define PAT_AT 0x000C4000u
#define PAT_LEN (32u * 1024u)
#endif
#ifndef CHAIN_AT                                /* the chains (gb1_chain.c): 4 x 4 KiB after the patterns */
#define CHAIN_AT 0x000CC000u
#define CHAIN_LEN (16u * 1024u)
#endif
#define STORE_MAGIC 0x4C314247u                 /* "GB1L" */
#define STORE_VER (PATCH_BYTES | 1u << 24)
typedef struct { uint32_t magic, ver, len, crc; } store_head_t;

#ifdef GB1_HOST                                 /* host: the flash as a RAM array (one run) */
static uint8_t host_flash[CHAIN_AT + CHAIN_LEN - STORE_AT];
static int store_erase(uint32_t off) { uint32_t i; for (i = 0; i < 0x1000u; i++) host_flash[off - STORE_AT + i] = 0xFF; return 0; }
static int store_write(uint32_t off, const void *p, uint32_t n) { const uint8_t *b = p; while (n--) host_flash[off++ - STORE_AT] &= *b++; return 0; }
static int store_read(uint32_t off, void *p, uint32_t n) { uint8_t *b = p; while (n--) *b++ = host_flash[off++ - STORE_AT]; return 0; }
#else
static int store_erase(uint32_t off) { uint32_t took; return fl_erase4k(off, &took); }
static int store_write(uint32_t off, const void *p, uint32_t n) { return fl_write(off, p, n); }
static int store_read(uint32_t off, void *p, uint32_t n) { return st_read(off, p, n); }
#endif

static uint32_t crc(const void *p, uint32_t n)
{
    const uint8_t *b = p;
    uint32_t c = 0xFFFFFFFFu, k;
    while (n--) {
        c ^= *b++;
        for (k = 0; k < 8u; k++) c = c & 1u ? (c >> 1) ^ 0xEDB88320u : c >> 1;
    }
    return ~c;
}

static uint32_t store_save(void)                /* 0 kept; 4 erase failed; 5 write failed */
{
    store_head_t h = {STORE_MAGIC, STORE_VER, sizeof lib, 0};
    uint32_t off;
    h.crc = crc(lib, sizeof lib);
    for (off = 0; off < sizeof h + sizeof lib; off += 0x1000u) {
        platform_poll();                        /* (USB and the watchdog between the erases) */
        if (store_erase(STORE_AT + off)) return 4;
    }
    if (store_write(STORE_AT + sizeof h, lib, sizeof lib)) return 5;
    return store_write(STORE_AT, &h, sizeof h) ? 5u : 0u;
}

static void store_load(void)                    /* at boot: what was kept if it is whole, else the factory patches */
{
    store_head_t h;
    uint32_t i;
    if (!store_read(STORE_AT, &h, sizeof h) && h.magic == STORE_MAGIC && h.ver == STORE_VER && h.len == sizeof lib &&
        !store_read(STORE_AT + sizeof h, lib, sizeof lib) && crc(lib, sizeof lib) == h.crc) {
        for (i = 0; i < NSLOT; i++) if (slot_used(i)) patch_sane(lib[i]);
        return;
    }
    memset(lib, 0, sizeof lib);
    for (i = 0; i < NFACTORY; i++) memcpy(lib[i], FACTORY[i], PATCH_BYTES);
}

/* ---- the driver (js engine.js Voice and GBSynth), in the main loop. Pitches are in 1/256 semitones (q8) */
enum { MODE_AUTH, MODE_POLY, NMODE };
static gbp_t cur;                               /* the patch playing, as the knobs and the page left it */
static uint32_t cur_slot, edited;
static uint32_t mode = MODE_AUTH, poly_n = 6, nv = 1, master = 7, bend_range = 2, mod8;
static int32_t bend14;                          /* -8192..8191 */
static int32_t tick, last_note = -1;
static uint32_t order;
static uint8_t held[32], nheld, sustain, sustained[16];

#define QN 32u
enum { EV_ON, EV_LEGATO, EV_OFF };
typedef struct { int32_t at; uint8_t ch, kind, note, vel; int16_t prev; } ev_t;
typedef struct {
    int32_t note, target, glide, on_tick, last_p, last_noise;
    uint32_t trig_w;                            /* wq_w after its trigger: older status words do not know it */
    uint8_t sounding, vib_phase, wave_lvl, wave_rel, trig_vol, len_en;
} vch_t;
typedef struct {
    int32_t note, off_tick;
    uint32_t start_order, last_w, nq;
    uint8_t gate, idle, wave_ok, wave[16];
    uint8_t lane;                               /* POLY: 1..4 when a STEP lane plays it (gb1_step.c), else 0 */
    const gbp_t *pp;                            /* the patch it plays: &cur, or a STEP lane's (gb1_step.c) */
    ev_t q[QN];
    vch_t cs[4];
} voice_t;
static voice_t vo[NV_MAX];
static uint32_t sq_auth;                        /* 1: a pattern plays in AUTHENTIC; its lanes own voice 0's four channels */
static int ch_live(uint32_t v, const gbp_t *P, uint32_t i)   /* the patch sounds channel i, or a STEP lane drives it */
{
    return P->ch[i].on || (v == 0u && sq_auth && mode == MODE_AUTH);
}

static const uint8_t ENV_REG[4] = {GB_NR12, GB_NR22, 0, GB_NR42};
static const uint8_t HI_REG[4] = {GB_NR14, GB_NR24, GB_NR34, GB_NR44};
static const uint8_t LO_REG[3] = {GB_NR13, GB_NR23, GB_NR33};

static void wr(uint32_t v, uint32_t reg, uint32_t val) { q(v, reg, val); vo[v].last_w = wq_w; }
static void ctl(uint32_t v, uint32_t cmd) { q(WQ_CTL | v, cmd, 0); vo[v].last_w = wq_w; }

static int32_t pitch_for(uint32_t v, uint32_t i)   /* js pitchFor, q8 */
{
    const voice_t *w = &vo[v];
    const gbp_t *P = w->pp;
    const vch_t *c = &w->cs[i];
    const chp_t *cp = &P->ch[i];
    int32_t n, depth;
    if (i < 3u && cp->fixed > 0) return (int32_t)cp->fixed << 8;
    n = c->note;
    if (i < 3u) n += cp->coarse * 256 + (cp->fine * 256 + (cp->fine < 0 ? -50 : 50)) / 100;
    n += bend14 * (int32_t)bend_range / 32;
    if (P->arp_on) n += P->arp[(uint32_t)((tick - c->on_tick) / P->arp_speed) % P->arp_n] * 256;
    depth = P->vib_depth + (int32_t)mod8;
    if (depth > 0) {
        int32_t ph = c->vib_phase & 127, tri = ph < 32 ? ph : ph < 96 ? 64 - ph : ph - 128;
        n += tri * depth;                       /* (tri / 32) (depth / 8) semitones */
    }
    return n;
}

static uint32_t chan_stat(uint32_t v, uint32_t i)   /* enabled | vol << 1 | freq << 5, or what the trigger set */
{
    const vch_t *c = &vo[v].cs[i];
    uint32_t s = stat_seq[v];
    if (s && (int32_t)(s - 1u - c->trig_w) >= 0) return ch_stat[v][i];
    return (c->trig_vol ? 1u : 0u) | (uint32_t)c->trig_vol << 1 | (uint32_t)(c->last_p & 2047) << 5;
}

static void apply_static(uint32_t v)            /* js applyPatchStatic: NR51 and the wave RAM */
{
    voice_t *w = &vo[v];
    const gbp_t *P = w->pp;
    uint32_t i, nr51 = 0;
    uint8_t wb[16];
    for (i = 0; i < 4u; i++) {
        if (!ch_live(v, P, i)) continue;
        if (P->ch[i].pan & 2u) nr51 |= 0x10u << i;
        if (P->ch[i].pan & 1u) nr51 |= 0x01u << i;
    }
    wr(v, GB_NR51, nr51);
    for (i = 0; i < 16u; i++) wb[i] = (uint8_t)(P->wave[2u * i] << 4 | P->wave[2u * i + 1u]);
    if (!w->wave_ok || memcmp(wb, w->wave, 16)) {
        for (i = 0; i < 16u; i++) wr(v, GB_WAVE + i, wb[i]);
        memcpy(w->wave, wb, 16);
        w->wave_ok = 1;
    }
}

static void write_noise(uint32_t v, int force)
{
    const chp_t *cp = &vo[v].pp->ch[3];
    vch_t *c = &vo[v].cs[3];
    uint32_t sd = cp->key_track ? noise_of(pitch_for(v, 3)) : (uint32_t)cp->shift << 4 | cp->divisor;
    int32_t x = (int32_t)((sd & 0xF0u) | (uint32_t)cp->width7 << 3 | (sd & 7u));
    if (force || x != c->last_noise) { wr(v, GB_NR43, (uint32_t)x); c->last_noise = x; }
}

static void update_pitch(uint32_t v, uint32_t i, int force)
{
    vch_t *c = &vo[v].cs[i];
    const gbp_t *P = vo[v].pp;
    int32_t x;
    if (i == 3u) { if (P->ch[3].key_track) write_noise(v, force); return; }
    if (i == 0u && P->sw_shift && P->sw_period) return;   /* the sweep unit owns CH1's period */
    x = period_of(pitch_for(v, i), i == 2u);
    if (force || x != c->last_p) {
        wr(v, LO_REG[i], (uint32_t)x & 0xFFu);
        wr(v, HI_REG[i], ((uint32_t)x >> 8 & 7u) | (uint32_t)c->len_en << 6);
        c->last_p = x;
    }
}

static void glide_from(const gbp_t *P, vch_t *c, int32_t from, int32_t to)   /* q8 */
{
    c->target = to;
    if (P->porta > 0 && from >= 0) {
        int32_t d = to > from ? to - from : from - to;
        c->note = from;
        c->glide = (d + P->porta - 1) / P->porta;
    } else { c->note = to; c->glide = 0; }
}

static void channel_event(uint32_t v, const ev_t *ev)   /* js channelEvent */
{
    voice_t *w = &vo[v];
    uint32_t i = ev->ch;
    vch_t *c = &w->cs[i];
    const gbp_t *P = w->pp;
    const chp_t *cp = &P->ch[i];
    if (ev->kind == EV_OFF) {
        uint32_t st;
        c->sounding = 0;
        if (i == 2u) {
            if (P->release > 0) c->wave_rel = (uint8_t)(P->release * 2u);
            else { c->wave_lvl = 0; wr(v, GB_NR32, 0); }
            return;
        }
        st = chan_stat(v, i);               /* release: retrigger decaying from the volume now, or mute */
        wr(v, ENV_REG[i], P->release > 0 && (st & 1u) && (st >> 1 & 15u) ? (st >> 1 & 15u) << 4 | P->release : 0x08u);
        if (i == 0u) wr(v, GB_NR10, 0);
        wr(v, HI_REG[i], 0x80u | (i < 2u ? (st >> 5 >> 8) & 7u : 0u));
        return;
    }
    if (ev->kind == EV_LEGATO) {
        glide_from(w->pp, c, c->note, (int32_t)ev->note << 8);
        update_pitch(v, i, 1);
        return;
    }
    c->on_tick = tick;
    c->sounding = 1;
    c->vib_phase = 0;
    glide_from(w->pp, c, ev->prev >= 0 ? (int32_t)ev->prev << 8 : -1, (int32_t)ev->note << 8);
    if (i != 2u) {
        int32_t vol = cp->vol, env, len = cp->length ? 64 - cp->length : 0;
        if (vol > 0 && P->vel_sens) { vol = (vol * ev->vel * 2 + 127) / 254; if (vol < 1) vol = 1; }
        env = vol << 4 | cp->env_up << 3 | cp->env_period;
        wr(v, ENV_REG[i], env & 0xF8 ? (uint32_t)env : 0x08u);   /* never let the DAC switch off */
        c->len_en = cp->length ? 1u : 0u;
        if (i == 0u) wr(v, GB_NR10, (uint32_t)(P->sw_period << 4 | P->sw_neg << 3 | P->sw_shift));
        if (i < 2u) {
            int32_t x = c->last_p = period_of(pitch_for(v, i), 0);
            wr(v, i == 0u ? GB_NR11 : GB_NR21, (uint32_t)(cp->duty << 6) | ((uint32_t)len & 63u));
            wr(v, LO_REG[i], (uint32_t)x & 0xFFu);
            wr(v, HI_REG[i], 0x80u | (uint32_t)c->len_en << 6 | ((uint32_t)x >> 8 & 7u));
        } else {
            wr(v, GB_NR41, (uint32_t)len & 63u);
            write_noise(v, 1);
            wr(v, GB_NR44, 0x80u | (uint32_t)c->len_en << 6);
        }
        c->trig_vol = (uint8_t)(env & 0xF8 ? vol : 0);
        c->trig_w = wq_w;
    } else {                                    /* wave: no envelope; velocity picks 100/50/25% for soft notes */
        int32_t lvl = cp->level, x;
        if (lvl > 0 && P->vel_sens) { if (ev->vel < 40) lvl = lvl + 2 > 3 ? 3 : lvl + 2; else if (ev->vel < 80) lvl = lvl + 1 > 3 ? 3 : lvl + 1; }
        c->wave_lvl = (uint8_t)lvl;
        c->wave_rel = 0;
        c->len_en = cp->length ? 1u : 0u;
        wr(v, GB_NR30, 0x80);
        wr(v, GB_NR32, (uint32_t)lvl << 5);
        wr(v, GB_NR31, cp->length ? 256u - cp->length : 0u);
        x = c->last_p = period_of(pitch_for(v, 2), 1);
        wr(v, GB_NR33, (uint32_t)x & 0xFFu);
        wr(v, GB_NR34, 0x80u | (uint32_t)c->len_en << 6 | ((uint32_t)x >> 8 & 7u));
        c->trig_w = wq_w;
    }
}

static void dispatch(uint32_t v, ev_t ev)
{
    voice_t *w = &vo[v];
    uint32_t d = w->pp->ch[ev.ch].delay;
    if (d == 0 || w->nq >= QN) { channel_event(v, &ev); return; }   /* (a full queue plays it now) */
    ev.at = tick + (int32_t)d;
    w->q[w->nq++] = ev;
}

static void voice_init(uint32_t v)              /* js new Voice: DACs on at volume 0, the capacitor charged */
{
    voice_t *w = &vo[v];
    uint32_t i;
    memset(w, 0, sizeof *w);
    ctl(v, CTL_RESET);
    wr(v, GB_NR52, 0x80);
    wr(v, GB_NR50, master << 4 | master);
    wr(v, GB_NR51, 0xFF);
    wr(v, GB_NR12, 0x08); wr(v, GB_NR22, 0x08); wr(v, GB_NR42, 0x08);
    wr(v, GB_NR30, 0x80); wr(v, GB_NR32, 0x00);
    ctl(v, CTL_SETTLE);
    w->pp = &cur;
    w->note = -1;
    w->idle = 1;
    w->off_tick = -1000000000;
    for (i = 0; i < 4u; i++) {
        w->cs[i].note = w->cs[i].target = 60 << 8;
        w->cs[i].last_p = w->cs[i].last_noise = -1;
    }
}

static void voice_start(uint32_t v, uint32_t note, uint32_t vel, int legato, int32_t prev)
{
    voice_t *w = &vo[v];
    const gbp_t *P = w->pp;
    uint32_t i, was_idle = w->idle;
    if (was_idle) ctl(v, CTL_WAKE);
    if (!legato) { apply_static(v); w->start_order = ++order; }
    if (was_idle) ctl(v, CTL_SETTLE);           /* (asleep, its capacitor had time to settle to the new NR51: no
                                                   thump, as on a real DMG. js Voice.start does the same) */
    w->idle = 0;
    w->gate = 1;
    w->note = (int32_t)note;
    for (i = 0; i < 4u; i++)
        if (P->ch[i].on) {
            ev_t e = {0, (uint8_t)i, (uint8_t)(legato ? EV_LEGATO : EV_ON), (uint8_t)note, (uint8_t)vel, (int16_t)prev};
            dispatch(v, e);
        }
}

static void voice_release(uint32_t v)
{
    uint32_t i;
    vo[v].gate = 0;
    vo[v].off_tick = tick;
    for (i = 0; i < 4u; i++)
        if (vo[v].pp->ch[i].on) { ev_t e = {0, (uint8_t)i, EV_OFF, 0, 0, -1}; dispatch(v, e); }
}

static void voice_kill(uint32_t v)
{
    static const uint8_t K[3] = {0, 1, 3};
    voice_t *w = &vo[v];
    uint32_t i;
    w->nq = 0;
    for (i = 0; i < 3u; i++) { wr(v, ENV_REG[K[i]], 0x08); wr(v, HI_REG[K[i]], 0x80); }
    wr(v, GB_NR32, 0x00);
    for (i = 0; i < 4u; i++) { w->cs[i].sounding = 0; w->cs[i].wave_lvl = 0; }
    w->gate = 0;
    w->off_tick = tick;
}

static void voice_tick(uint32_t v)              /* js Voice.tick: a driver frame */
{
    voice_t *w = &vo[v];
    const gbp_t *P = w->pp;
    uint32_t i, k, m = 0;
    if (w->nq) {                                /* the delayed events that are due, in order */
        ev_t due[QN];
        uint32_t nd = 0;
        for (k = 0; k < w->nq; k++) {
            if (w->q[k].at <= tick) due[nd++] = w->q[k];
            else w->q[m++] = w->q[k];
        }
        w->nq = m;
        for (k = 0; k < nd; k++) channel_event(v, &due[k]);
    }
    for (i = 0; i < 4u; i++) {
        vch_t *c = &w->cs[i];
        if (!ch_live(v, P, i)) continue;
        if (c->glide > 0) {
            int32_t d = c->target - c->note;
            if ((d < 0 ? -d : d) <= c->glide) { c->note = c->target; c->glide = 0; }
            else c->note += d > 0 ? c->glide : -c->glide;
        }
        if (mod8 > 0 || tick - c->on_tick >= P->vib_delay) c->vib_phase = (uint8_t)((c->vib_phase + P->vib_rate) & 127u);
        update_pitch(v, i, 0);
        if (i == 2u && !c->sounding && c->wave_lvl > 0 && c->wave_rel > 0 && --c->wave_rel == 0) {
            c->wave_lvl = c->wave_lvl == 1u ? 2u : c->wave_lvl == 2u ? 3u : 0u;   /* 100 -> 50 -> 25 -> off */
            wr(v, GB_NR32, (uint32_t)c->wave_lvl << 5);
            if (c->wave_lvl) c->wave_rel = (uint8_t)(P->release * 2u);
        }
    }
    if (!w->gate && !w->nq && tick - w->off_tick > 32) {
        uint32_t qs = quiet_seq[v];
        if (qs && (int32_t)(qs - 1u - w->last_w) >= 0) { w->idle = 1; ctl(v, CTL_SLEEP); }
    }
}

static void frame(void)                         /* the 64 Hz driver frame */
{
    uint32_t v;
    tick++;
    for (v = 0; v < nv; v++) if (!vo[v].idle) voice_tick(v);
}

static const int16_t POLY_GAIN[NV_MAX + 1] = {0, 6554, 4634, 3784, 3277, 2931, 2675, 2477, 2317};   /* 1.6 / sqrt(n), Q12 */

static void set_mode(uint32_t m, uint32_t n)    /* js setMode: fresh voices */
{
    uint32_t v;
    mode = m < NMODE ? m : MODE_AUTH;
    poly_n = n < 1u ? 1u : n > NV_MAX ? NV_MAX : n;
    nv = mode == MODE_POLY ? poly_n : 1u;
    for (v = 0; v < NV_MAX; v++) {
        if (v < nv) voice_init(v);
        else { ctl(v, CTL_SLEEP); vo[v].idle = 1; vo[v].gate = 0; vo[v].nq = 0; }
    }
    gain_q12 = mode == MODE_POLY ? POLY_GAIN[nv] : 4915;   /* (authentic: 1.2) */
    nheld = 0;
    memset(sustained, 0, sizeof sustained);
}

static void set_patch_live(void)                /* js setPatch: idle voices take the new NR51 and wave now */
{
    uint32_t v;
    for (v = 0; v < nv; v++) { vo[v].wave_ok = 0; if (!vo[v].gate) apply_static(v); }
}

static void set_master(uint32_t m)
{
    uint32_t v;
    master = m > 7u ? 7u : m;
    for (v = 0; v < nv; v++) wr(v, GB_NR50, master << 4 | master);
}

static void note_off(uint32_t note);

static uint32_t pick_voice(void)                /* POLY: the voice released longest ago, else the oldest */
{
    uint32_t k, best;
    for (best = nv, k = 0; k < nv; k++)
        if (!vo[k].gate && (best == nv || vo[k].off_tick < vo[best].off_tick)) best = k;
    if (best == nv)
        for (best = 0, k = 1; k < nv; k++) if ((int32_t)(vo[k].start_order - vo[best].start_order) < 0) best = k;
    return best;
}

static void note_on(uint32_t note, uint32_t vel)
{
    uint32_t v, k;
    if (note > 127u) return;
    if (!vel) { note_off(note); return; }
    sustained[note >> 3] &= (uint8_t)~(1u << (note & 7u));
    if (mode == MODE_AUTH) {
        for (k = 0, v = 0; k < nheld; k++) if (held[k] != note) held[v++] = held[k];
        nheld = (uint8_t)v;
        if (nheld == sizeof held) { for (k = 1; k < nheld; k++) held[k - 1u] = held[k]; nheld--; }   /* (the oldest goes) */
        held[nheld++] = (uint8_t)note;
        voice_start(0, note, vel, vo[0].gate && cur.legato, last_note);
    } else {                                    /* (a STEP lane's voice is not the key's) */
        for (v = 0; v < nv && !(vo[v].gate && vo[v].note == (int32_t)note && !vo[v].lane); v++) ;
        if (v == nv) v = pick_voice();
        vo[v].pp = &cur;
        vo[v].lane = 0;
        voice_start(v, note, vel, 0, last_note);
    }
    last_note = (int32_t)note;
}

static void note_off(uint32_t note)
{
    uint32_t v, k;
    if (note > 127u) return;
    if (sustain) { sustained[note >> 3] |= (uint8_t)(1u << (note & 7u)); return; }
    if (mode == MODE_AUTH) {
        int top = nheld && held[nheld - 1u] == note;
        for (k = 0, v = 0; k < nheld; k++) if (held[k] != note) held[v++] = held[k];
        nheld = (uint8_t)v;
        if (!top) return;
        if (nheld) voice_start(0, held[nheld - 1u], 100, cur.legato, last_note);
        else if (vo[0].gate) voice_release(0);
    } else {
        for (v = 0; v < nv; v++) if (vo[v].gate && vo[v].note == (int32_t)note && !vo[v].lane) voice_release(v);
    }
}

static void set_sustain(int on)
{
    uint32_t n;
    sustain = (uint8_t)(on != 0);
    if (!on)
        for (n = 0; n < 128u; n++)
            if (sustained[n >> 3] >> (n & 7u) & 1u) { sustained[n >> 3] &= (uint8_t)~(1u << (n & 7u)); note_off(n); }
}

static void all_off(void)
{
    uint32_t v;
    nheld = 0;
    sustain = 0;
    memset(sustained, 0, sizeof sustained);
    for (v = 0; v < nv; v++) voice_kill(v);
}

/* ---- settings, in the store's last sector, apart from the library */
#define SET_AT (STORE_AT + STORE_LEN - 0x1000u)
#define SET_MAGIC 0x53314247u                   /* "GB1S" */
typedef struct { uint8_t mode, poly_n, grit, bend_range, master, slot, local_off, quiet; } settings_t;   /* (0.1: local_off 0;
                                                   quiet: bit 0 no MIDI clock, bit 1 no chirps; 0.1 and 0.2 kept 0: both on) */
static uint32_t clock_off;                      /* 1: no MIDI clock out while a pattern plays */
static uint32_t chirp_off;                      /* 1: no chirps (gb1_take.c chirp()) */

static uint32_t settings_keep(void)             /* 0 kept; 4 erase failed; 5 write failed */
{
    settings_t s;
    uint32_t h[2];
    memset(&s, 0, sizeof s);
    s.mode = (uint8_t)mode; s.poly_n = (uint8_t)poly_n; s.grit = (uint8_t)grit; s.bend_range = (uint8_t)bend_range;
    s.master = (uint8_t)master; s.slot = (uint8_t)cur_slot; s.local_off = (uint8_t)local_off; s.quiet = (uint8_t)(clock_off | chirp_off << 1);
    h[0] = SET_MAGIC;
    h[1] = crc(&s, sizeof s);
    if (store_erase(SET_AT)) return 4;
    if (store_write(SET_AT + sizeof h, &s, sizeof s)) return 5;
    return store_write(SET_AT, h, sizeof h) ? 5u : 0u;
}

static void out16(uint32_t cc, uint32_t v);

static void load_slot(uint32_t s)               /* program change, PRESETS: the slot's patch plays */
{
    if (!slot_used(s)) return;
    if (s != cur_slot) out16(0x28, s);
    unpack(&cur, lib[s]);
    cur_slot = s;
    edited = 0;
    set_patch_live();
}

static void settings_init(void)                 /* what was kept if it is whole, else AUTHENTIC, grit, slot 1 */
{
    settings_t s;
    uint32_t h[2], first = slot_used(0) ? 0u : (uint32_t)(slot_step(0, 1) < 0 ? 0 : slot_step(0, 1));
    int kept = !store_read(SET_AT, h, sizeof h) && h[0] == SET_MAGIC && !store_read(SET_AT + sizeof h, &s, sizeof s) &&
               crc(&s, sizeof s) == h[1] && s.mode < NMODE && s.poly_n >= 1u && s.poly_n <= NV_MAX && s.bend_range <= 24u &&
               s.master <= 7u;
    if (kept) {
        grit = s.grit ? 1u : 0u; bend_range = s.bend_range; master = s.master; local_off = s.local_off ? 1u : 0u;
        clock_off = s.quiet & 1u; chirp_off = s.quiet >> 1 & 1u;
    }
    set_mode(kept ? s.mode : MODE_AUTH, kept ? s.poly_n : 6u);
    cur_slot = kept && slot_used(s.slot) ? s.slot : first;
    unpack(&cur, lib[cur_slot]);
    edited = 0;
    set_patch_live();
}

/* ---- MIDI in: notes on every channel, the README's CC map, program change = slot */
static uint32_t rpn = 0x3FFFu;
static uint32_t dirty;
#define BANDS_ALL 0x1Fu
#define BAND_FOOT 0x10u

static void cc_patch(uint32_t cc, uint32_t v)   /* the README's map; 1 if it changed the patch */
{
    uint32_t k;
    switch (cc) {
    case 5: cur.porta = (uint8_t)(v >> 1); break;
    case 10: for (k = 0; k < 4u; k++) cur.ch[k].pan = (uint8_t)(v < 43u ? 2u : v > 84u ? 1u : 3u); break;
    case 70: cur.ch[0].duty = (uint8_t)(v >> 5); break;
    case 71: cur.ch[1].duty = (uint8_t)(v >> 5); break;
    case 72: cur.release = (uint8_t)(v >> 4); break;
    case 73: cur.ch[0].vol = cur.ch[1].vol = cur.ch[3].vol = (uint8_t)(v >> 3); break;
    case 74: cur.ch[0].env_period = cur.ch[1].env_period = cur.ch[3].env_period = (uint8_t)(v >> 4); break;
    case 75: cur.sw_shift = (uint8_t)(v >> 4); break;
    case 76: cur.sw_period = (uint8_t)(v >> 4); break;
    case 77: cur.vib_depth = (uint8_t)(v >> 3); break;
    case 78: cur.vib_rate = (uint8_t)(v >> 3); break;
    case 79: cur.arp_speed = (uint8_t)(1u + (v >> 3) > 15u ? 15u : 1u + (v >> 3)); break;
    case 80: cur.arp_on = v >= 64u; break;
    case 81: cur.ch[2].level = (uint8_t)(v >> 5); break;
    case 82: cur.ch[3].shift = (uint8_t)(v >> 3); break;
    case 83: cur.ch[3].width7 = v >= 64u; break;
    case 84: {                                  /* js Math.round((v - 64) * 50 / 64) */
        int32_t x = ((int32_t)v - 64) * 50;
        cur.ch[1].fine = (int8_t)(x >= 0 ? (x + 32) / 64 : -((-x + 31) / 64));
        break;
    }
    default: return;
    }
    edited = 1;
    set_patch_live();
    dirty = BANDS_ALL;
}

/* the take recorder's events (gb1_take.c); live input is logged with tk_in before it acts */
enum { TK_WAIT, TK_ON, TK_OFF, TK_SLOT, TK_CC, TK_BEND, TK_KNOB, TK_CTX };
static void tk_in(uint32_t type, uint32_t a, uint32_t b);
static void tk_init(void);
static int patch_cc(uint32_t cc) { return cc == 5u || cc == 10u || (cc >= 70u && cc <= 84u); }
static void sq_key(uint32_t note, uint32_t vel);   /* STEP entry (gb1_step.c): a note played is written to the step */
static void sq_init(void);
static void chain_init(void);

static void midi_in(uint32_t st, uint32_t d1, uint32_t d2)
{
    uint32_t type = st & 0xF0u;
    if (type == 0x90u && d2) { tk_in(TK_ON, d1, d2); note_on(d1, d2); sq_key(d1, d2); }
    else if (type == 0x80u || type == 0x90u) { tk_in(TK_OFF, d1, 0); note_off(d1); }
    else if (type == 0xE0u) { tk_in(TK_BEND, d1, d2); bend14 = (int32_t)(d1 | d2 << 7) - 8192; }
    else if (type == 0xC0u) { if (slot_used(d1)) tk_in(TK_SLOT, d1, 0); load_slot(d1); dirty = BANDS_ALL; }
    else if (type == 0xB0u) {
        if (d1 == 101u) rpn = (rpn & 0x7Fu) | d2 << 7;
        else if (d1 == 100u) rpn = (rpn & ~0x7Fu) | d2;
        else if (d1 == 6u) { if (rpn == 0u) { bend_range = d2 > 24u ? 24u : d2; dirty = BANDS_ALL; } }
        else if (d1 == 1u) { tk_in(TK_CC, 1, d2); mod8 = (d2 * 8u + 63u) / 127u; }
        else if (d1 == 7u) { set_master(d2 >> 4); dirty = BANDS_ALL; }
        else if (d1 == 64u) { tk_in(TK_CC, 64, d2); set_sustain(d2 >= 64u); }
        else if (d1 == 120u || d1 == 123u) all_off();
        else { if (patch_cc(d1)) tk_in(TK_CC, d1, d2); cc_patch(d1, d2); }
    }
}

/* ---- the page (a GB-1 patch manager, as SID-1's web page): CCs on channel 16, SID-1's protocol (its docs/MIDI.md)
 * with GB-1's 64-byte frame. Each byte as CC 52 (low 7 bits) and 53 (the top bit), between a begin and a checksum
 * (54, 55: the bytes' sum mod 2^14) */
#define APP_ID 3u                               /* CC 1B: which firmware (SID-1 2; OPN-1 sends none) */
static struct { uint8_t on, kind, target, hi_due, sum_lo; uint32_t n, sum; uint8_t b[PATCH_BYTES]; } rx;
enum { RX_SLOT = 1, RX_PLAY };
static uint8_t told[PATCH_BYTES];               /* the patch playing as the page last knew it (from it, or 3C) */
static uint32_t told_slot = NSLOT;

static void out16(uint32_t cc, uint32_t v)      /* a CC to the page, paced: USB's queue holds 64 and drops the rest */
{
    static uint32_t n;
    if (++n % 32u == 0u) { uint32_t t = fm1_ms; while (fm1_ms - t < 2u) platform_poll(); }
    midi_send(0xBF, cc, v & 0x7Fu);
}

static void patch_send(uint32_t begin, uint32_t s, const uint8_t *b)   /* a dump: begin s, the bytes, the sum */
{
    uint32_t k, sum = 0;
    out16(begin, s);
    for (k = 0; k < PATCH_BYTES; k++) { out16(0x32, b[k]); out16(0x33, b[k] >> 7); sum += b[k]; }
    out16(0x34, sum);
    out16(0x35, sum >> 7);
}

static void version_send(void)                  /* 1B the firmware, then APP_VER as 1C major, 1D minor, 1E patch
                                                   (1C 127: a DEV build) */
{
    const char *s = APP_VER;
    uint32_t n[3] = {127u, 0, 0}, k = 0;
    if (*s >= '0' && *s <= '9')
        for (n[0] = 0; *s && k < 3u; s++) {
            if (*s == '.') k++;
            else if (*s >= '0' && *s <= '9') n[k] = n[k] * 10u + (uint32_t)(*s - '0');
            else break;
        }
    out16(0x1B, APP_ID);
    out16(0x1C, n[0]);
    out16(0x1D, n[1]);
    out16(0x1E, n[2]);
}

static void cur_bytes(uint8_t *b) { pack(&cur, b); }

static void rx_done(void)                       /* a frame's checksum is in: take it, or refuse it */
{
    uint32_t ok = rx.n == PATCH_BYTES && !rx.hi_due;
    uint8_t now[PATCH_BYTES];
    rx.on = 0;
    if (ok) patch_sane(rx.b);
    if (rx.kind == RX_SLOT) {
        if (ok) {
            memcpy(lib[rx.target], rx.b, PATCH_BYTES);
            cur_bytes(now);
            if (rx.target == cur_slot && !memcmp(now, rx.b, PATCH_BYTES)) edited = 0;   /* (the page saved what plays) */
        }
        out16(ok ? 0x3E : 0x3F, rx.target);
    } else {
        if (ok) {
            if (rx.target != cur_slot) out16(0x28, rx.target);
            unpack(&cur, rx.b);
            cur_slot = rx.target;
            edited = 1;                         /* (the page's edit, not yet in the library) */
            set_patch_live();
            cur_bytes(told);
            told_slot = cur_slot;
        }
        out16(ok ? 0x56 : 0x57, rx.target);
    }
    dirty = BANDS_ALL;
}

static int page_cc(uint32_t cc, uint32_t v)     /* 1: a channel 16 CC that was the page's */
{
    switch (cc) {
    case 0x1F: version_send(); return 1;
    case 0x5B: case 0x50:                       /* a patch begins: for slot v, or to play now as slot v's */
        if (v >= NSLOT) return 1;
        rx.on = 1; rx.kind = cc == 0x5B ? RX_SLOT : RX_PLAY; rx.target = (uint8_t)v;
        rx.n = rx.sum = 0; rx.hi_due = 0;
        return 1;
    case 0x52:
        if (rx.on && !rx.hi_due && rx.n < sizeof rx.b) { rx.b[rx.n] = (uint8_t)v; rx.hi_due = 1; }
        else rx.n = sizeof rx.b + 1u;           /* (out of order: refused at the end) */
        return 1;
    case 0x53:
        if (rx.on && rx.hi_due) { rx.b[rx.n] |= (uint8_t)(v << 7); rx.sum += rx.b[rx.n]; rx.n++; rx.hi_due = 0; }
        return 1;
    case 0x54: rx.sum_lo = (uint8_t)v; return 1;
    case 0x55:
        if (rx.on) {
            if ((rx.sum_lo | v << 7) != (rx.sum & 0x3FFFu)) rx.n = sizeof rx.b + 1u;
            rx_done();
        }
        return 1;
    case 0x5C:                                  /* read slot v */
        if (v < NSLOT && slot_used(v)) patch_send(0x30, v, lib[v]);
        else out16(0x36, v);
        return 1;
    case 0x5D: {                                /* read the patch playing (3C: changed on the FM-1) */
        uint8_t b[PATCH_BYTES];
        cur_bytes(b);
        patch_send(0x37, cur_slot, b);
        out16(0x38, edited);
        memcpy(told, b, PATCH_BYTES);
        told_slot = cur_slot;
        return 1;
    }
    case 0x5E:                                  /* empty slot v */
        if (v < NSLOT) memset(lib[v], 0, PATCH_BYTES);
        out16(0x3D, v);
        dirty = BANDS_ALL;
        return 1;
    case 0x4E: {                                /* the library and the settings to flash: 6E 4E at once, 4D the outcome */
        uint32_t r;
        out16(0x6E, 0x4E);
        r = store_save();
        out16(0x4D, r ? r : settings_keep());
        return 1;
    }
#ifdef GB1_HOST
    case 0x4C:                                  /* host tests only: as a reboot, the library from the store alone */
        memset(lib, 0xAA, sizeof lib);
        store_load();
        tk_init();                              /* (and the take in RAM is gone) */
        sq_init();                              /* (the pattern too: slot 1's again) */
        chain_init();
        out16(0x4C, 0);
        return 1;
    case 0x4B: case 0x4A: {                     /* host tests only: damage pattern slot v's (4B) or chain slot v's (4A)
                                                   flash, one byte */
        uint32_t at = cc == 0x4Bu ? PAT_AT + (v & 7u) * 0x1000u + 100u : CHAIN_AT + (v & 3u) * 0x1000u + 9u;
        host_flash[at - STORE_AT] ^= 0x10u;
        out16(cc, v);
        return 1;
    }
#endif
    }
    return 0;
}

static void page_tell(void)                     /* the patch playing changed on the FM-1: CC 3C its slot, once */
{
    uint8_t b[PATCH_BYTES];
    cur_bytes(b);
    if (cur_slot == told_slot && !memcmp(b, told, PATCH_BYTES)) return;
    memcpy(told, b, PATCH_BYTES);
    told_slot = cur_slot;
    out16(0x3C, cur_slot);
}

/* ---- the pages: a button each (again: its second page), four knobs each */
enum { PG_CH1, PG_SWEEP, PG_CH2, PG_TUNE, PG_WAVE, PG_DRAW, PG_NOISE, PG_NOISE2, PG_MOD, PG_ARP, PG_PATCH, PG_GLO,
       PG_GLO2, PG_TAKE, PG_CHAIN, PG_STEP, PG_PAT, NPAGE };
static const char *const PAGE_NAME[NPAGE] = {"PULSE 1", "SWEEP", "PULSE 2", "TUNE", "WAVE", "WAVE DRAW", "NOISE",
                                             "NOISE 2", "MOD", "ARP", "PATCH", "GLOBAL", "MASTER", "RECORD: TAKE",
                                             "CHAIN", "STEP", "STEP: PATTERN"};
static const int8_t PAGE_CH[NPAGE] = {0, 0, 1, -2, 2, 2, 3, 3, -1, -1, -1, -1, -1, -1, -1, -1, -1};   /* -2: the TUNE channel */
typedef struct { const char *name; int16_t lo, hi, step; } knob_t;
static const knob_t KNOB[NPAGE][4] = {
    {{"DUTY", 0, 3, 1}, {"VOLUME", 0, 15, 1}, {"ENV", -7, 7, 1}, {"PAN", 0, 3, 1}},
    {{"TIME", 0, 7, 1}, {"SHIFT", -7, 7, 1}, {"LENGTH", 0, 64, 1}, {"RELEASE", 0, 7, 1}},
    {{"DUTY", 0, 3, 1}, {"VOLUME", 0, 15, 1}, {"ENV", -7, 7, 1}, {"PAN", 0, 3, 1}},
    {{"COARSE", -24, 24, 1}, {"FINE", -50, 50, 1}, {"DELAY", 0, 255, 1}, {"FIXED", 0, 127, 1}},
    {{"LEVEL", 0, 3, 1}, {"SHAPE", 0, NSHAPES - 1, 1}, {"LENGTH", 0, 255, 1}, {"PAN", 0, 3, 1}},
    {{"STEP", 1, 32, 1}, {"VALUE", 0, 15, 1}, {"", 0, 0, 0}, {"", 0, 0, 0}},
    {{"VOLUME", 0, 15, 1}, {"ENV", -7, 7, 1}, {"SHIFT", 0, 15, 1}, {"DIVISOR", 0, 7, 1}},
    {{"7-BIT", 0, 1, 1}, {"KEYTRACK", 0, 1, 1}, {"LENGTH", 0, 64, 1}, {"PAN", 0, 3, 1}},
    {{"DEPTH", 0, 15, 1}, {"RATE", 0, 15, 1}, {"DELAY", 0, 255, 1}, {"PORTA", 0, 255, 1}},
    {{"SPEED", 1, 15, 1}, {"NOTE 2", -48, 48, 1}, {"NOTE 3", -48, 48, 1}, {"NOTE 4", -48, 48, 1}},
    {{"NOTE 1", -48, 48, 1}, {"VELOCITY", 0, 1, 1}, {"LEGATO", 0, 1, 1}, {"TYPE", 0, 7, 1}},
    {{"MODE", 0, NMODE - 1, 1}, {"VOICES", 1, NV_MAX, 1}, {"GRIT", 0, 1, 1}, {"BEND", 0, 24, 1}},
    {{"MASTER", 0, 7, 1}, {"LOCAL", 0, 1, 1}, {"CLOCK", 0, 1, 1}, {"CHIRPS", 0, 1, 1}},
    {{"SLOT", 1, 8, 1}, {"MODE", 0, 1, 1}, {"", 0, 0, 0}, {"CLEAR", -1, 1, 1}},
    {{"STEP", 1, 16, 1}, {"SLOT", 1, 24, 1}, {"REPEATS", 1, 16, 1}, {"LENGTH", 1, 16, 1}},
    {{"NOTE", -1, 127, 1}, {"VELOCITY", 1, 127, 1}, {"ACCENT", 0, 1, 1}, {"TIE", 0, 1, 1}},
    {{"TEMPO", 40, 300, 1}, {"SWING", 50, 75, 1}, {"LENGTH", 1, 64, 1}, {"SLOT", 1, 16, 1}},
};
static int32_t tk_knob_get(uint32_t k);
static void tk_knob_set(uint32_t k, int32_t v);
static int32_t sq_knob_get(uint32_t pg, uint32_t k);
static void sq_knob_set(uint32_t pg, uint32_t k, int32_t v);
static int sq_knob_live(uint32_t pg, uint32_t k);
static int32_t chn_knob_get(uint32_t k);
static void chn_knob_set(uint32_t k, int32_t v);
static uint8_t chain_on;
static const char *const CATEGORY[8] = {"LEAD", "BASS", "PAD", "PLUCK", "CHORD", "FX", "DRUM", "KEYS"};
static uint32_t page, tune_ch, draw_pos;

static int32_t env_get(const chp_t *c) { return c->env_period ? (c->env_up ? c->env_period : -(int32_t)c->env_period) : 0; }
static void env_set(chp_t *c, int32_t v) { c->env_up = v > 0; c->env_period = (uint8_t)(v < 0 ? -v : v); }

static int32_t shape_of(void)                   /* the shape the wave is, or -1: drawn */
{
    uint32_t s;
    for (s = 0; s < NSHAPES; s++) if (!memcmp(cur.wave, SHAPE[s], 32)) return (int32_t)s;
    return -1;
}

static int32_t knob_get(uint32_t pg, uint32_t k)
{
    const chp_t *t = &cur.ch[tune_ch];
    switch (pg * 4u + k) {
    case PG_CH1 * 4 + 0: return cur.ch[0].duty;
    case PG_CH1 * 4 + 1: return cur.ch[0].vol;
    case PG_CH1 * 4 + 2: return env_get(&cur.ch[0]);
    case PG_CH1 * 4 + 3: return cur.ch[0].pan;
    case PG_SWEEP * 4 + 0: return cur.sw_period;
    case PG_SWEEP * 4 + 1: return cur.sw_neg ? -(int32_t)cur.sw_shift : cur.sw_shift;
    case PG_SWEEP * 4 + 2: return cur.ch[0].length;
    case PG_SWEEP * 4 + 3: return cur.release;
    case PG_CH2 * 4 + 0: return cur.ch[1].duty;
    case PG_CH2 * 4 + 1: return cur.ch[1].vol;
    case PG_CH2 * 4 + 2: return env_get(&cur.ch[1]);
    case PG_CH2 * 4 + 3: return cur.ch[1].pan;
    case PG_TUNE * 4 + 0: return t->coarse;
    case PG_TUNE * 4 + 1: return t->fine;
    case PG_TUNE * 4 + 2: return t->delay;
    case PG_TUNE * 4 + 3: return t->fixed;
    case PG_WAVE * 4 + 0: return cur.ch[2].level;
    case PG_WAVE * 4 + 1: { int32_t s = shape_of(); return s < 0 ? 0 : s; }
    case PG_WAVE * 4 + 2: return cur.ch[2].length;
    case PG_WAVE * 4 + 3: return cur.ch[2].pan;
    case PG_DRAW * 4 + 0: return (int32_t)draw_pos + 1;
    case PG_DRAW * 4 + 1: return cur.wave[draw_pos];
    case PG_NOISE * 4 + 0: return cur.ch[3].vol;
    case PG_NOISE * 4 + 1: return env_get(&cur.ch[3]);
    case PG_NOISE * 4 + 2: return cur.ch[3].shift;
    case PG_NOISE * 4 + 3: return cur.ch[3].divisor;
    case PG_NOISE2 * 4 + 0: return cur.ch[3].width7;
    case PG_NOISE2 * 4 + 1: return cur.ch[3].key_track;
    case PG_NOISE2 * 4 + 2: return cur.ch[3].length;
    case PG_NOISE2 * 4 + 3: return cur.ch[3].pan;
    case PG_MOD * 4 + 0: return cur.vib_depth;
    case PG_MOD * 4 + 1: return cur.vib_rate;
    case PG_MOD * 4 + 2: return cur.vib_delay;
    case PG_MOD * 4 + 3: return cur.porta;
    case PG_ARP * 4 + 0: return cur.arp_speed;
    case PG_ARP * 4 + 1: case PG_ARP * 4 + 2: case PG_ARP * 4 + 3: return cur.arp[k];
    case PG_PATCH * 4 + 0: return cur.arp[0];
    case PG_PATCH * 4 + 1: return cur.vel_sens;
    case PG_PATCH * 4 + 2: return cur.legato;
    case PG_PATCH * 4 + 3: return cur.category & 7u;
    case PG_GLO * 4 + 0: return (int32_t)mode;
    case PG_GLO * 4 + 1: return (int32_t)poly_n;
    case PG_GLO * 4 + 2: return (int32_t)grit;
    case PG_GLO * 4 + 3: return (int32_t)bend_range;
    case PG_GLO2 * 4 + 0: return (int32_t)master;
    case PG_GLO2 * 4 + 1: return !local_off;
    case PG_GLO2 * 4 + 2: return !clock_off;
    case PG_GLO2 * 4 + 3: return !chirp_off;
    case PG_TAKE * 4 + 0: case PG_TAKE * 4 + 1: return tk_knob_get(k);
    }
    if (pg == PG_STEP || pg == PG_PAT) return sq_knob_get(pg, k);
    if (pg == PG_CHAIN) return chn_knob_get(k);
    return 0;
}

static int knob_live(uint32_t pg, uint32_t k)   /* 1: the knob is there on this page (TUNE on CH4: DELAY only) */
{
    if (!KNOB[pg][k].name[0]) return 0;
    if (pg == PG_STEP) return sq_knob_live(pg, k);
    return !(pg == PG_TUNE && tune_ch == 3u && k != 2u);
}

static void knob_set(uint32_t pg, uint32_t k, int32_t v)   /* to the patch (heard at the next note or frame) */
{
    chp_t *t = &cur.ch[tune_ch];
    switch (pg * 4u + k) {
    case PG_CH1 * 4 + 0: cur.ch[0].duty = (uint8_t)v; break;
    case PG_CH1 * 4 + 1: cur.ch[0].vol = (uint8_t)v; break;
    case PG_CH1 * 4 + 2: env_set(&cur.ch[0], v); break;
    case PG_CH1 * 4 + 3: cur.ch[0].pan = (uint8_t)v; break;
    case PG_SWEEP * 4 + 0: cur.sw_period = (uint8_t)v; break;
    case PG_SWEEP * 4 + 1: cur.sw_neg = v < 0; cur.sw_shift = (uint8_t)(v < 0 ? -v : v); break;
    case PG_SWEEP * 4 + 2: cur.ch[0].length = (uint8_t)v; break;
    case PG_SWEEP * 4 + 3: cur.release = (uint8_t)v; break;
    case PG_CH2 * 4 + 0: cur.ch[1].duty = (uint8_t)v; break;
    case PG_CH2 * 4 + 1: cur.ch[1].vol = (uint8_t)v; break;
    case PG_CH2 * 4 + 2: env_set(&cur.ch[1], v); break;
    case PG_CH2 * 4 + 3: cur.ch[1].pan = (uint8_t)v; break;
    case PG_TUNE * 4 + 0: t->coarse = (int8_t)v; break;
    case PG_TUNE * 4 + 1: t->fine = (int8_t)v; break;
    case PG_TUNE * 4 + 2: t->delay = (uint8_t)v; break;
    case PG_TUNE * 4 + 3: t->fixed = (uint8_t)v; break;
    case PG_WAVE * 4 + 0: cur.ch[2].level = (uint8_t)v; break;
    case PG_WAVE * 4 + 1: memcpy(cur.wave, SHAPE[(uint32_t)v % NSHAPES], 32); break;
    case PG_WAVE * 4 + 2: cur.ch[2].length = (uint8_t)v; break;
    case PG_WAVE * 4 + 3: cur.ch[2].pan = (uint8_t)v; break;
    case PG_DRAW * 4 + 0: draw_pos = (uint32_t)v - 1u; return;
    case PG_DRAW * 4 + 1: cur.wave[draw_pos] = (uint8_t)v; break;
    case PG_NOISE * 4 + 0: cur.ch[3].vol = (uint8_t)v; break;
    case PG_NOISE * 4 + 1: env_set(&cur.ch[3], v); break;
    case PG_NOISE * 4 + 2: cur.ch[3].shift = (uint8_t)v; break;
    case PG_NOISE * 4 + 3: cur.ch[3].divisor = (uint8_t)v; break;
    case PG_NOISE2 * 4 + 0: cur.ch[3].width7 = (uint8_t)v; break;
    case PG_NOISE2 * 4 + 1: cur.ch[3].key_track = (uint8_t)v; break;
    case PG_NOISE2 * 4 + 2: cur.ch[3].length = (uint8_t)v; break;
    case PG_NOISE2 * 4 + 3: cur.ch[3].pan = (uint8_t)v; break;
    case PG_MOD * 4 + 0: cur.vib_depth = (uint8_t)v; break;
    case PG_MOD * 4 + 1: cur.vib_rate = (uint8_t)v; break;
    case PG_MOD * 4 + 2: cur.vib_delay = (uint8_t)v; break;
    case PG_MOD * 4 + 3: cur.porta = (uint8_t)v; break;
    case PG_ARP * 4 + 0: cur.arp_speed = (uint8_t)v; break;
    case PG_ARP * 4 + 1: case PG_ARP * 4 + 2: case PG_ARP * 4 + 3:
        cur.arp[k] = (int8_t)v;
        if (cur.arp_n < k + 1u) cur.arp_n = (uint8_t)(k + 1u);   /* (a note past the count adds it) */
        break;
    case PG_PATCH * 4 + 0: cur.arp[0] = (int8_t)v; break;
    case PG_PATCH * 4 + 1: cur.vel_sens = (uint8_t)v; break;
    case PG_PATCH * 4 + 2: cur.legato = (uint8_t)v; break;
    case PG_PATCH * 4 + 3: cur.category = (uint8_t)v; break;
    case PG_GLO * 4 + 0: all_off(); set_mode((uint32_t)v, poly_n); set_patch_live(); return;
    case PG_GLO * 4 + 1: all_off(); set_mode(mode, (uint32_t)v); set_patch_live(); return;
    case PG_GLO * 4 + 2: grit = (uint32_t)v; return;
    case PG_GLO * 4 + 3: bend_range = (uint32_t)v; return;
    case PG_GLO2 * 4 + 0: set_master((uint32_t)v); return;
    case PG_GLO2 * 4 + 1: local_off = v ? 0u : 1u; return;
    case PG_GLO2 * 4 + 2: clock_off = v ? 0u : 1u; return;
    case PG_GLO2 * 4 + 3: chirp_off = v ? 0u : 1u; return;
    case PG_TAKE * 4 + 0: case PG_TAKE * 4 + 1: case PG_TAKE * 4 + 3: tk_knob_set(k, v); return;
    case PG_STEP * 4 + 0: case PG_STEP * 4 + 1: case PG_STEP * 4 + 2: case PG_STEP * 4 + 3:
    case PG_PAT * 4 + 0: case PG_PAT * 4 + 1: case PG_PAT * 4 + 2: case PG_PAT * 4 + 3: sq_knob_set(pg, k, v); return;
    case PG_CHAIN * 4 + 0: case PG_CHAIN * 4 + 1: case PG_CHAIN * 4 + 2: case PG_CHAIN * 4 + 3: chn_knob_set(k, v); return;
    default: return;
    }
    edited = 1;
    set_patch_live();
}

/* ---- MIDI out, so the FM-1 can play the web synth: the keys as notes, and the knobs that have a CC in the README's
 * map as that CC (channel 1), each value so the receiver's scaling gives the knob's value back. The rest of an edit
 * reaches the page as CC 3C (page_tell), and the page reads the patch (5D). Paced from the main loop */
static uint8_t cc_due[128];                     /* 0x80 | value: waiting to go out */
static uint32_t cc_pending, cc_last_ms;
static int cc_for_knob(uint32_t pg, uint32_t k, int32_t v, uint32_t *val)   /* the CC, or -1 */
{
    uint32_t a = (uint32_t)(v < 0 ? -v : v);
    switch (pg * 4u + k) {
    case PG_CH1 * 4 + 0: *val = a * 32u; return 70;
    case PG_CH2 * 4 + 0: *val = a * 32u; return 71;
    case PG_SWEEP * 4 + 3: *val = a * 16u; return 72;
    case PG_SWEEP * 4 + 1: *val = a * 16u; return 75;   /* (the size; the direction comes with the patch read) */
    case PG_SWEEP * 4 + 0: *val = a * 16u; return 76;
    case PG_MOD * 4 + 0: *val = a * 8u; return 77;
    case PG_MOD * 4 + 1: *val = a * 8u; return 78;
    case PG_MOD * 4 + 3: if (a > 63u) return -1; *val = a * 2u; return 5;
    case PG_ARP * 4 + 0: *val = (a - 1u) * 8u; return 79;
    case PG_WAVE * 4 + 0: *val = a * 32u; return 81;
    case PG_NOISE * 4 + 2: *val = a * 8u; return 82;
    case PG_NOISE2 * 4 + 0: *val = a ? 127u : 0u; return 83;
    case PG_GLO2 * 4 + 0: *val = a * 16u; return 7;
    }
    return -1;
}
static void cc_out_knob(uint32_t pg, uint32_t k, int32_t v)
{
    uint32_t val;
    int cc = cc_for_knob(pg, k, v, &val);
    if (cc < 0) return;
    cc_due[cc] = (uint8_t)(0x80u | (val > 127u ? 127u : val));
    cc_pending = 1;
}
static void cc_out_poll(void)                   /* one waiting CC every 2 ms at most */
{
    uint32_t c;
    if (!cc_pending || fm1_ms - cc_last_ms < 2u) return;
    for (c = 0; c < 128u && !(cc_due[c] & 0x80u); c++) ;
    if (c == 128u) { cc_pending = 0; return; }
    midi_send(0xB0u, c, cc_due[c] & 0x7Fu);
    cc_due[c] = 0;
    cc_last_ms = fm1_ms;
}

/* ---- the screen: five bands, each drawn whole into the canvas and sent, one a loop, so MIDI never waits for a
 * whole screen. In the DMG's four greens */
#define G_BG RGB(15, 56, 15)                    /* darkest: the screen */
#define G_DIM RGB(48, 98, 48)
#define G_MID RGB(139, 172, 15)
#define G_LITE RGB(155, 188, 15)
#define G_PALE RGB(210, 230, 160)
#define G_BOX RGB(30, 76, 30)
#define G_SEL RGB(40, 90, 40)
#define G_WARN RGB(230, 170, 60)
static const uint16_t KNOB_C[4] = {G_LITE, G_PALE, G_MID, G_PALE};
static const uint8_t BAND_Y[6] = {0, 22, 86, 150, 214, 240};
static int32_t ui_oct;
static uint32_t load_us;
static const char *msg;                         /* a word for a moment in the header (SAVED) */
static uint32_t msg_until;

#include "gb1_take.c"

static char *put_str(char *d, const char *s) { while (*s) *d++ = *s++; *d = 0; return d; }
static char *put_int(char *d, int32_t v, int plus)
{
    char t[12];
    uint32_t n = 0, u = (uint32_t)(v < 0 ? -v : v);
    if (v < 0) *d++ = '-';
    else if (plus && v > 0) *d++ = '+';
    do { t[n++] = (char)('0' + u % 10u); u /= 10u; } while (u);
    while (n) *d++ = t[--n];
    *d = 0;
    return d;
}
static char *put_note(char *d, uint32_t n)      /* MIDI 60 = C4 */
{
    static const char *const N[12] = {"C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"};
    d = put_str(d, N[n % 12u]);
    return put_int(d, (int32_t)n / 12 - 1, 0);
}
static void text_r(int32_t x1, int32_t y, const char *s, uint16_t c) { cv_text(x1 - text_w(&FONT_S, s), y, &FONT_S, s, c); }
static void text_c(int32_t x, int32_t w, int32_t y, const char *s, uint16_t c) { cv_text(x + (w - text_w(&FONT_S, s)) / 2, y, &FONT_S, s, c); }

static uint32_t page_ch(void) { return PAGE_CH[page] == -2 ? tune_ch : (uint32_t)PAGE_CH[page]; }

#include "gb1_step.c"                          /* (STEP mode: after the drawing helpers it uses) */

static void knob_text(uint32_t pg, uint32_t k, int32_t v, char *s)
{
    static const char *const DUTY[4] = {"12.5%", "25%", "50%", "75%"};
    static const char *const PAN[4] = {"OFF", "R", "L", "L+R"};
    static const char *const LEVEL[4] = {"MUTE", "100%", "50%", "25%"};
    if (!knob_live(pg, k)) { put_str(s, "-"); return; }
    switch (pg * 4u + k) {
    case PG_CH1 * 4 + 0: case PG_CH2 * 4 + 0: put_str(s, DUTY[v & 3]); return;
    case PG_CH1 * 4 + 3: case PG_CH2 * 4 + 3: case PG_WAVE * 4 + 3: case PG_NOISE2 * 4 + 3: put_str(s, PAN[v & 3]); return;
    case PG_CH1 * 4 + 2: case PG_CH2 * 4 + 2: case PG_NOISE * 4 + 1:
        if (!v) { put_str(s, "HOLD"); return; }
        put_int(put_str(s, v > 0 ? "UP " : "DN "), v < 0 ? -v : v, 0);
        return;
    case PG_SWEEP * 4 + 0: if (!v) { put_str(s, "OFF"); return; } break;
    case PG_SWEEP * 4 + 1: case PG_TUNE * 4 + 0: case PG_TUNE * 4 + 1: case PG_ARP * 4 + 1: case PG_ARP * 4 + 2:
    case PG_ARP * 4 + 3: case PG_PATCH * 4 + 0: put_int(s, v, 1); return;
    case PG_SWEEP * 4 + 2: case PG_WAVE * 4 + 2: case PG_NOISE2 * 4 + 2: if (!v) { put_str(s, "OFF"); return; } break;
    case PG_TUNE * 4 + 3: if (!v) { put_str(s, "KEY"); return; } put_note(s, (uint32_t)v); return;
    case PG_WAVE * 4 + 0: put_str(s, LEVEL[v & 3]); return;
    case PG_WAVE * 4 + 1: put_str(s, shape_of() < 0 ? "DRAWN" : SHAPE_NAME[v]); return;
    case PG_NOISE * 4 + 3: put_int(s, (int32_t)(v ? 16u * (uint32_t)v : 8u), 0); return;   /* the divisor itself */
    case PG_NOISE2 * 4 + 0: put_str(s, v ? "7-BIT" : "15-BIT"); return;
    case PG_NOISE2 * 4 + 1: case PG_PATCH * 4 + 1: case PG_PATCH * 4 + 2: put_str(s, v ? "ON" : "OFF"); return;
    case PG_PATCH * 4 + 3: put_str(s, CATEGORY[v & 7]); return;
    case PG_GLO * 4 + 0: put_str(s, v ? "POLY" : "AUTH"); return;
    case PG_GLO * 4 + 2: case PG_GLO2 * 4 + 1: case PG_GLO2 * 4 + 2: case PG_GLO2 * 4 + 3: case PG_STEP * 4 + 2: case PG_STEP * 4 + 3:
        put_str(s, v ? "ON" : "OFF"); return;
    case PG_TAKE * 4 + 1: put_str(s, v ? "ONCE" : "LOOP"); return;
    case PG_TAKE * 4 + 3: put_str(s, "TURN x2"); return;
    case PG_STEP * 4 + 0: if (v < 0) put_str(s, "REST"); else put_note(s, (uint32_t)v); return;
    case PG_PAT * 4 + 1: put_str(put_int(s, v, 0), "%"); return;
    case PG_CHAIN * 4 + 1: s[0] = "TPD"[(v - 1) >> 3 & 3]; put_int(s + 1, ((v - 1) & 7) + 1, 0); return;   /* T1..T8 P1..P8 D1..D8 */
    case PG_PAT * 4 + 3: if (v > 8) { s[0] = 'D'; put_int(s + 1, v - 8, 0); return; } break;
    case PG_CHAIN * 4 + 2: put_int(put_str(s, "x"), v, 0); return;
    case PG_CHAIN * 4 + 3: if (chain_on) { put_str(s, v >= 2 ? "STEP" : "PASS"); return; } break;
    }
    put_int(s, v, 0);
}

static void draw_head(void)
{
    char s[24], *p = s;
    uint32_t k;
    {
        p = put_int(p, (int32_t)cur_slot + 1, 0);
        *p++ = ' ';
        for (k = 0; k < 12u && cur.name[k]; k++) *p++ = cur.name[k];
        while (p > s && p[-1] == ' ') p--;
        if (edited) *p++ = '*';
        *p = 0;
        cv_text(6, 3, &FONT_S, s, G_PALE);
    }
    text_r(234, 3, PAGE_NAME[page], G_MID);
    cv_rect(0, 19, 240, 2, G_MID);
}

static void draw_onoff(uint32_t ch)             /* the page's channel: on or off (SEL) */
{
    static const char *const CH[4] = {"CH1", "CH2", "CH3", "CH4"};
    char s[16], *p = put_str(s, CH[ch]);
    put_str(p, cur.ch[ch].on ? " ON" : " OFF");
    cv_text(150, 30, &FONT_S, s, cur.ch[ch].on ? G_PALE : G_DIM);
    cv_text(150, 48, &FONT_S, "SEL:", G_DIM);
    cv_text(150, 64, &FONT_S, cur.ch[ch].on ? "OFF" : "ON", G_DIM);
}

static void draw_pulse(uint32_t ch)             /* two cycles of the duty, and the envelope's volume over 1 s */
{
    static const uint8_t DM[4] = {0x80, 0x81, 0xE1, 0x7E};
    const chp_t *c = &cur.ch[ch];
    int32_t i, py = 0, y0 = 40, h = 40, x0 = 12, vol = c->vol, t;
    uint16_t col = c->on ? G_LITE : G_DIM;
    for (i = 0; i < 16; i++) {                  /* 16 duty steps, 7 px each */
        int32_t y = (DM[c->duty & 3u] >> (i & 7) & 1) ? y0 : y0 + h, x = x0 + i * 7;
        if (i) cv_line(x, py, x, y, col);
        cv_line(x, y, x + 7, y, col);
        py = y;
    }
    cv_rect(x0, 96, 120, 1, G_BOX);             /* the envelope: a step every period / 64 s, 64 frames */
    cv_rect(x0, 128, 120, 1, G_BOX);
    for (t = 0; t < 64; t++) {
        int32_t y = 128 - vol * 2;
        cv_rect(x0 + t * 120 / 64, y, 2, 2, col);
        if (c->env_period && t % c->env_period == c->env_period - 1) {
            if (c->env_up && vol < 15) vol++;
            else if (!c->env_up && vol > 0) vol--;
        }
    }
    cv_text(12, 132, &FONT_S, "1 S", G_DIM);
    draw_onoff(ch);
}

static void draw_sweep(void)                    /* the period register over 1 s from A4, as the sweep unit runs it */
{
    int32_t x = 1750, f, py = 0, on = 1, timer = cur.sw_period ? cur.sw_period : 8;
    char s[24];
    for (f = 0; f < 128; f++) {                 /* 128 Hz sweep clocks */
        int32_t y = 124 - (x * 90 >> 11), xx = 12 + f;
        if (f && on) cv_line(12 + (f - 1), py, xx, y, G_LITE);
        py = y;
        if (on && cur.sw_period && cur.sw_shift && --timer <= 0) {
            int32_t d = x >> cur.sw_shift, nx = cur.sw_neg ? x - d : x + d;
            timer = cur.sw_period;
            if (nx > 2047) on = 0;
            else x = nx;
        }
    }
    if (cur.release) put_int(put_str(s, "RELEASE "), cur.release, 0);
    else put_str(s, "RELEASE CUT");
    cv_text(12, 132, &FONT_S, s, G_DIM);
    draw_onoff(0);
}

static void draw_tune(void)                     /* the four channels, the picked one bright */
{
    static const char *const CH[4] = {"CH1", "CH2", "CH3", "CH4"};
    uint32_t k;
    char s[32], *p;
    cv_text(12, 28, &FONT_S, "    CRS FINE DLY FIX", G_DIM);
    for (k = 0; k < 4u; k++) {
        const chp_t *c = &cur.ch[k];
        int32_t y = 48 + 18 * (int32_t)k;
        uint16_t col = k == tune_ch ? G_PALE : c->on ? G_MID : G_DIM;
        if (k == tune_ch) cv_rect(8, y - 2, 224, 18, G_SEL);
        cv_text(12, y, &FONT_S, CH[k], col);
        if (k < 3u) {
            put_int(s, c->coarse, 1); text_r(100, y, s, col);
            put_int(s, c->fine, 1); text_r(140, y, s, col);
        }
        put_int(s, c->delay, 0); text_r(180, y, s, col);
        p = s;
        if (k < 3u && c->fixed) put_note(p, c->fixed); else put_str(p, "-");
        text_r(228, y, s, col);
    }
    cv_text(12, 124, &FONT_S, "ALGORITHM: CHANNEL", G_DIM);
}

static void draw_wavetbl(int cursor)            /* the 32 samples as bars */
{
    uint32_t i;
    for (i = 0; i < 32u; i++) {
        int32_t x = 8 + (int32_t)i * 7, hgt = 4 + cur.wave[i] * 6, on = cursor && i == draw_pos;
        if (on) cv_rect(x - 1, 28, 8, 100, G_SEL);
        cv_rect(x, 124 - hgt, 6, hgt, on ? G_PALE : cur.ch[2].on ? G_LITE : G_DIM);
    }
    if (!cursor) {
        char s[16];
        put_str(put_str(s, "CH3 "), cur.ch[2].on ? "ON" : "OFF");
        cv_text(12, 132, &FONT_S, s, cur.ch[2].on ? G_PALE : G_DIM);
        text_r(228, 132, "SEL: ON/OFF", G_DIM);
    } else cv_text(12, 132, &FONT_S, "ALGORITHM: STEP", G_DIM);
}

static void draw_noise(void)                    /* the LFSR's output, and its clock */
{
    const chp_t *c = &cur.ch[3];
    uint32_t l = 0x7FFF, i;
    int32_t div = c->divisor ? 16 * c->divisor : 8;
    char s[24], *p;
    for (i = 0; i < 64u; i++) {
        uint32_t x = (l ^ (l >> 1)) & 1u;
        l = (l >> 1) | x << 14;
        if (c->width7) l = (l & ~0x40u) | x << 6;
        cv_rect(12 + (int32_t)i * 2, (l & 1u) ? 84 : 44, 2, 2, c->on ? G_LITE : G_DIM);
    }
    p = put_str(s, "CLOCK ");
    if (c->shift >= 14u) put_str(p, "STOPPED");
    else {
        uint32_t hz = 4194304u / ((uint32_t)div << c->shift);
        if (hz >= 1000u) { p = put_int(p, (int32_t)(hz / 1000u), 0); put_str(p, " KHZ"); }
        else { p = put_int(p, (int32_t)hz, 0); put_str(p, " HZ"); }
    }
    cv_text(12, 100, &FONT_S, c->key_track ? "CLOCK FOLLOWS KEYS" : s, G_MID);
    cv_text(12, 118, &FONT_S, c->width7 ? "7-BIT: TONE" : "15-BIT: NOISE", G_DIM);
    draw_onoff(3);
}

static void draw_mod(void)                      /* 2 s of the vibrato (from a note's start), and the glide */
{
    int32_t f, ph = 0, py = 0;
    char s[24], *p;
    cv_rect(12, 80, 216, 1, G_BOX);
    for (f = 0; f < 128; f++) {
        int32_t tri = 0, y, x = 12 + f * 216 / 128;
        if (cur.vib_depth) { int32_t q = ph & 127; tri = q < 32 ? q : q < 96 ? 64 - q : q - 128; }
        y = 80 - tri * cur.vib_depth / 12;
        if (f) cv_line(x - 2, py, x, y, G_LITE);
        py = y;
        if (f >= cur.vib_delay) ph = (ph + cur.vib_rate) & 127;
    }
    p = put_str(s, "GLIDE ");
    if (cur.porta) { p = put_int(p, cur.porta * 1000 / 64, 0); put_str(p, " MS"); } else put_str(p, "OFF");
    cv_text(12, 118, &FONT_S, s, G_MID);
    cv_text(12, 134, &FONT_S, "MOD WHEEL ADDS DEPTH", G_DIM);
}

static void draw_arp(void)                      /* the steps */
{
    uint32_t i;
    char s[16], *p;
    for (i = 0; i < 4u; i++) {
        int32_t x = 12 + (int32_t)i * 54, on = cur.arp_on && i < cur.arp_n;
        cv_rect(x, 34, 50, 44, on ? G_SEL : G_BOX);
        put_int(s, cur.arp[i], 1);
        text_c(x, 50, 50, s, on ? G_PALE : G_DIM);
    }
    p = put_str(s, cur.arp_on ? "ON " : "OFF");
    if (cur.arp_on) { p = put_int(p, cur.arp_n, 0); put_str(p, " NOTES"); }
    cv_text(12, 92, &FONT_S, s, cur.arp_on ? G_LITE : G_DIM);
    p = put_str(s, "STEP ");
    p = put_int(p, cur.arp_speed * 1000 / 64, 0);
    put_str(p, " MS");
    cv_text(12, 110, &FONT_S, s, G_MID);
    cv_text(12, 132, &FONT_S, "ALGORITHM: NOTES", G_DIM);
}

static void draw_patch(void)
{
    char s[24];
    cv_text(12, 32, &FONT_S, "TYPE", G_DIM);
    cv_text(100, 32, &FONT_S, CATEGORY[cur.category & 7u], G_PALE);
    cv_text(12, 52, &FONT_S, "VELOCITY", G_DIM);
    cv_text(100, 52, &FONT_S, cur.vel_sens ? "ON" : "OFF", G_PALE);
    cv_text(12, 72, &FONT_S, "LEGATO", G_DIM);
    cv_text(100, 72, &FONT_S, cur.legato ? "ON" : "OFF", G_PALE);
    put_int(put_str(s, "ARP NOTE 1 "), cur.arp[0], 1);
    cv_text(12, 92, &FONT_S, s, G_MID);
}

static void draw_glo(void)
{
    char s[32], *p;
    p = put_str(s, "LOAD "); p = put_int(p, (int32_t)load_us, 0); p = put_str(p, "US ");
    p = put_int(p, (int32_t)(load_us * 100u / 5805u), 0);
    put_str(p, "%");
    cv_text(12, 30, &FONT_S, s, G_MID);
    p = put_str(s, mode == MODE_POLY ? "POLY, " : "AUTHENTIC, 1 APU");
    if (mode == MODE_POLY) { p = put_int(p, (int32_t)nv, 0); put_str(p, nv > 1u ? " APUS" : " APU"); }
    cv_text(12, 50, &FONT_S, s, G_PALE);
    cv_text(12, 70, &FONT_S, grit ? "DMG GRIT: STEPS, ALIASING" : "CLEAN: AVERAGED, 12 KHZ LP", G_DIM);
    p = put_str(s, "BEND +-"); p = put_int(p, (int32_t)bend_range, 0); put_str(p, " SEMITONES");
    cv_text(12, 90, &FONT_S, s, G_DIM);
    p = put_str(s, "NR50 MASTER "); put_int(p, (int32_t)master, 0);
    cv_text(12, 110, &FONT_S, s, G_DIM);
    cv_text(12, 130, &FONT_S, local_off ? "LOCAL OFF: MIDI OUT ONLY" : "LOCAL ON: SOUND AND MIDI OUT", local_off ? G_WARN : G_DIM);
    text_r(234, 110, "GB-1 " APP_VER, G_DIM);
}

static char *put_secs(char *d, uint32_t ms)     /* 12.3 */
{
    d = put_int(d, (int32_t)(ms / 1000u), 0);
    *d++ = '.';
    *d++ = (char)('0' + ms % 1000u / 100u);
    *d = 0;
    return d;
}

static void draw_take(void)                     /* the take recorder: state, time, events, the slots */
{
    static const char *const ST[5] = {"STOPPED", "ARMED", "REC", "PLAY", "OVERDUB"};
    char s[32], *p;
    uint32_t i, pos = 0;
    uint16_t c = tk.state == TS_PLAY ? G_LITE : tk.state == TS_STOP ? G_MID : G_WARN;
    cv_text(12, 28, &FONT_L, ST[tk.state], c);
    p = put_int(put_str(s, "SLOT "), (int32_t)tk.slot + 1, 0);   /* the slot SAVE and SEL act on, always big */
    cv_text(234 - text_w(&FONT_L, s), 28, &FONT_L, s, G_PALE);
    if (tk.state == TS_REC) pos = fm1_ms - tk.t0;
    else if (tk.state == TS_PLAY || tk.state == TS_DUB) pos = fm1_ms - tk.pass;
    p = put_secs(s, pos);
    if (tk.state != TS_REC) { p = put_str(p, " / "); p = put_secs(p, tk.len); }
    put_str(p, " S");
    cv_text(12, 66, &FONT_S, tk.n || tk.state == TS_REC ? s : "NO TAKE: REC, THEN PLAY", G_PALE);
    p = put_int(s, (int32_t)tk.n, 0);
    p = put_str(p, " EVENTS");
    if (tk.top) { p = put_str(p, " +"); p = put_int(p, (int32_t)tk.top, 0); put_str(p, " DUB"); }
    cv_text(12, 88, &FONT_S, s, G_DIM);
    p = put_str(s, tk.once ? "ONCE" : "LOOP");
    if (tk.n + 2u >= TAKE_MAX) put_str(p, "   FULL");
    if (tk.state == TS_STOP && tk.n + 2u < TAKE_MAX) cv_text(6, 106, &FONT_S, "SEL LOAD  SAVE STORE  REC NEW", G_DIM);
    else cv_text(12, 106, &FONT_S, s, tk.n + 2u >= TAKE_MAX ? G_WARN : G_MID);
    for (i = 0; i < TAKE_SLOTS; i++) {          /* the slots: filled = a take kept there; framed = K1's */
        int32_t x = 10 + 28 * (int32_t)i, y = 126;
        char n[2] = {(char)('1' + i), 0};
        if (i == tk.slot) cv_rect(x - 2, y - 2, 26, 22, G_PALE);
        cv_rect(x, y, 22, 18, tk.used >> i & 1u ? G_MID : G_BOX);
        text_c(x, 22, y + 1, n, tk.used >> i & 1u ? G_BG : G_DIM);
    }
}

static const int8_t ARC[46][2] = {
    {-8, 8}, {-9, 8}, {-10, 7}, {-11, 5}, {-11, 4}, {-12, 3}, {-12, 2}, {-12, 1}, {-12, -1}, {-12, -2}, {-12, -3},
    {-11, -4}, {-11, -5}, {-10, -7}, {-9, -8}, {-8, -8}, {-8, -9}, {-7, -10}, {-5, -11}, {-4, -11}, {-3, -12},
    {-2, -12}, {-1, -12}, {1, -12}, {2, -12}, {3, -12}, {4, -11}, {5, -11}, {7, -10}, {8, -9}, {8, -8}, {9, -8},
    {10, -7}, {11, -5}, {11, -4}, {12, -3}, {12, -2}, {12, -1}, {12, 1}, {12, 2}, {12, 3}, {11, 4}, {11, 5},
    {10, 7}, {9, 8}, {8, 8}};

static void draw_knobs(void)                    /* the page's four: an arc, the value, the name */
{
    uint32_t k, i;
    char s[12];
    for (k = 0; k < 4u; k++) {
        const knob_t *kn = &KNOB[page][k];
        int32_t v, cx = 30 + 60 * (int32_t)k, cy = 166;
        uint32_t lit;
        if (!kn->name[0]) continue;
        v = knob_get(page, k);
        lit = knob_live(page, k) ? (uint32_t)((v - kn->lo) * 45 / (kn->hi - kn->lo) + 1) : 0u;
        for (i = 0; i < 46u; i++) cv_rect(cx + ARC[i][0] - 1, cy + ARC[i][1] - 1, 3, 3, i < lit ? KNOB_C[k] : G_BOX);
        knob_text(page, k, v, s);
        text_c(cx - 30, 60, 178, s, G_PALE);
        text_c(cx - 30, 60, 195, page == PG_CHAIN && chain_on && k == 0u ? "NEXT" :
                                 page == PG_CHAIN && chain_on && k == 3u ? "JUMP AT" : kn->name, G_MID);
    }
}

static void draw_foot(void)
{
    char s[16], *p = s;
    uint32_t v, k, m = meter;
    cv_rect(0, 214, 240, 1, G_MID);
    p = put_str(p, "OCT "); *p++ = ui_oct < 0 ? '-' : '+'; *p++ = (char)('0' + (ui_oct < 0 ? -ui_oct : ui_oct)); *p = 0;
    cv_text(6, 220, &FONT_S, s, G_MID);
    for (v = 0; v < nv; v++)                    /* the voices: gated, sounding, free */
        cv_rect(92 + 9 * (int32_t)v, 224, 7, 7, vo[v].gate ? G_LITE : !vo[v].idle ? G_DIM : G_BOX);
    for (k = 0; k < 4u; k++) {                  /* the channels' meters */
        int32_t hgt = (int32_t)(m >> (8u * k) & 15u);
        cv_rect(170 + 6 * (int32_t)k, 234 - hgt, 4, hgt, G_LITE);
    }
    if (tk.state != TS_STOP) {                  /* the recorder, on every page */
        static const char *const TS_FOOT[5] = {"", "ARM", "REC", "PLAY", "DUB"};
        text_r(234, 220, TS_FOOT[tk.state], tk.state == TS_PLAY ? G_LITE : G_WARN);
    } else if (sq.mode == SEQ_STEP && sq.entry) text_r(234, 220, "ENTRY", G_WARN);   /* STEP mode, and the pattern */
    else if (sq.mode == SEQ_CHAIN || chain_on) text_r(234, 220, "CHAIN", chain_on ? G_LITE : G_MID);
    else if (sq.mode == SEQ_STEP || sq.playing) text_r(234, 220, "STEP", sq.playing ? G_LITE : G_MID);
    else text_r(234, 220, grit ? "GRIT" : "CLN", G_DIM);
}

#include "gb1_chain.c"                         /* (CHAIN mode: after the drawing helpers and the recorder) */

static void draw_toast(void)                    /* the message, in the big font over the page: up to 3 lines of 14 */
{
    char ln[3][16];
    const char *m = msg;
    uint32_t n = 0, k, i;
    while (*m && n < 3u) {                      /* words to lines */
        uint32_t len = 0, wl;
        for (;;) {
            while (*m == ' ') m++;
            if (!*m) break;
            for (wl = 0; m[wl] && m[wl] != ' '; wl++) ;
            if (len && len + 1u + wl > 14u) break;
            if (len) ln[n][len++] = ' ';
            for (k = 0; k < wl && len < 14u; k++) ln[n][len++] = m[k];
            m += wl;
        }
        ln[n][len] = 0;
        if (!len) break;
        n++;
    }
    if (!n) return;
    cv_rect(2, 30, 236, 16 + 32 * (int32_t)n, G_WARN);
    cv_rect(5, 33, 230, 10 + 32 * (int32_t)n, G_BG);
    for (i = 0; i < n; i++) cv_text(8 + (224 - text_w(&FONT_L, ln[i])) / 2, 38 + 32 * (int32_t)i, &FONT_L, ln[i], G_PALE);
}

static void draw_scene(void)                    /* everything; the canvas keeps only its band */
{
    draw_head();
    switch (page) {
    case PG_CH1: draw_pulse(0); break;
    case PG_CH2: draw_pulse(1); break;
    case PG_SWEEP: draw_sweep(); break;
    case PG_TUNE: draw_tune(); break;
    case PG_WAVE: draw_wavetbl(0); break;
    case PG_DRAW: draw_wavetbl(1); break;
    case PG_NOISE: case PG_NOISE2: draw_noise(); break;
    case PG_MOD: draw_mod(); break;
    case PG_ARP: draw_arp(); break;
    case PG_PATCH: draw_patch(); break;
    case PG_TAKE: draw_take(); break;
    case PG_CHAIN: draw_chain(); break;
    case PG_STEP: draw_step(); break;
    case PG_PAT: draw_pat(); break;
    default: draw_glo(); break;
    }
    if (msg && (int32_t)(msg_until - fm1_ms) > 0) draw_toast();
    draw_knobs();
    draw_foot();
}

static void draw_band(void)                     /* the first dirty band, if any */
{
    uint32_t b;
    for (b = 0; b < 5u && !(dirty >> b & 1u); b++) ;
    if (b == 5u) return;
    dirty &= ~(1u << b);
    cv_begin(240, BAND_Y[b + 1u] - BAND_Y[b], G_BG);
    cv_oy = -(int32_t)BAND_Y[b];
    draw_scene();
    cv_oy = 0;
    cv_blit(0, BAND_Y[b]);
}

/* ---- the main loop */
static void app_main(void)
{
    static const uint8_t PAGE_BTN[][3] = {      /* a button, its page, its second page (again) */
        {BTN_HOME, PG_CH1, PG_SWEEP}, {BTN_ENV, PG_CH2, PG_TUNE}, {BTN_EDIT, PG_WAVE, PG_DRAW},
        {BTN_FX, PG_NOISE, PG_NOISE2}, {BTN_LFO, PG_MOD, PG_MOD}, {BTN_ARP, PG_ARP, PG_PATCH}, {BTN_GLO, PG_GLO, PG_GLO2}};
    uint32_t prev = 0, k, t_load = 0, t_tell = 0, t_last, frame_acc = 0, shown_v = 0, shown_m = 0, rec_t = 0;
    uint8_t seq_mod = 0, rec_long = 0, shown_mode = SEQ_RECORD;          /* SEQ used as a modifier (no page change); REC may become a long press */
    int32_t oct = 0;
    uint8_t held_key[27] = {0};
    uint32_t sel_keys = 0;                      /* keys pressed while SEQ was held: selectors, never notes */

#ifdef GB1_HOST
    host_trig = getenv("GB_TRIG") != NULL;
#endif
    gb_clock_init(&clk, FS);
    store_load();
    settings_init();
    tk_init();
    sq_init();
    chain_init();
    cur_bytes(told);
    told_slot = cur_slot;
    msg = "GB-1 " APP_VER;                      /* (the version, a moment at power-on) */
    msg_until = fm1_ms + 2000u;
    dirty = BANDS_ALL;
    t_last = fm1_ms;

    for (;;) {
        uint32_t keys, down, up, b, rel, base, m, now;
        uint8_t st, d1, d2;
        int32_t w;
        platform_poll();
        tk_run();                               /* (first: so what a key adds to an overdub is not played back now) */
        sq_run();
        chirp_run();

        base = (uint32_t)(53 + 12 * oct);       /* key 0 = F3 */
        keys = fm1_in.notes;
        down = keys & ~prev;
        up = prev & ~keys;
        prev = keys;
        for (k = 0; k < 27u; k++) {
            if (up >> k & 1u && sel_keys >> k & 1u) sel_keys &= ~(1u << k);   /* (a selector let go: nothing) */
            else if (up >> k & 1u) { midi_send(0x80u, held_key[k], 0); tk_in(TK_OFF, held_key[k], 0); note_off(held_key[k]); }
            if (down >> k & 1u && (fm1_in.buttons >> BTN_SEQ & 1u)) {   /* SEQ held: the first 8 white keys pick 1..8 */
                static const uint8_t WHITE[27] = {1, 0, 2, 0, 3, 0, 4, 5, 0, 6, 0, 7, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0};
                sel_keys |= 1u << k;
                seq_mod = 1;
                if (WHITE[k]) seq_key(WHITE[k] - 1u);
                else chirp(CH_EMPTY);           /* (a black key, or past the 8th white one: not a selector) */
                continue;
            }
            if (down >> k & 1u) {
                held_key[k] = (uint8_t)(base + k);
                midi_send(0x90u, held_key[k], 127);
                tk_in(TK_ON, held_key[k], 127);
                note_on(held_key[k], 127);
                sq_key(held_key[k], 100);       /* (step entry: 100, so an accent is louder) */
            }
            fm1_led_key(KEY_LED(k), keys >> k & 1u);
        }

        b = fm1_input_edges(&rel);
        if (b & (1u << BTN_OCT_DOWN) && oct > -3) oct--;
        if (b & (1u << BTN_OCT_UP) && oct < 3) oct++;
        for (k = 0; k < sizeof PAGE_BTN / sizeof PAGE_BTN[0]; k++)
            if (b & (1u << PAGE_BTN[k][0])) page = page == PAGE_BTN[k][1] ? PAGE_BTN[k][2] : PAGE_BTN[k][1];
        if (b & (1u << BTN_SEQ)) seq_mod = 0;
        if (rel & (1u << BTN_SEQ) && !seq_mod) {   /* SEQ let go: RECORD (TAKE) -> STEP -> PATTERN -> RECORD; from
                                                   elsewhere, the mode's. (Held, with K1 turned: the take slot, below) */
            page = page == PG_TAKE ? PG_CHAIN : page == PG_CHAIN ? PG_STEP : page == PG_STEP ? PG_PAT :
                   page == PG_PAT ? PG_TAKE : sq.mode == SEQ_STEP ? PG_STEP : sq.mode == SEQ_CHAIN ? PG_CHAIN : PG_TAKE;
            dirty = BANDS_ALL;
        }
        if (b & (1u << BTN_SEL) && page == PG_TAKE) tk_load_button();   /* the TAKE page: SEL loads K1's slot */
        if (b & (1u << BTN_SEL) && page == PG_STEP) {      /* STEP: a rest in entry, else the next lane */
            if (sq.entry) sq_rest();
            else sq.lane = (uint8_t)((sq.lane + 1u) & 3u);
        }
        if (b & (1u << BTN_SEL) && page == PG_PAT) sq_load_button();
        if (b & (1u << BTN_SEL) && page == PG_CHAIN) { if (chain_on) chn_jump_now(); else chn_insert(); }   /* PATTERN: K4's slot (empty: a new pattern) */
        if (b & (1u << BTN_SEL) && PAGE_CH[page] != -1) {   /* the page's channel on or off */
            uint32_t c = page_ch();
            cur.ch[c].on = !cur.ch[c].on;
            edited = 1;
            set_patch_live();
        }
        if (page == PG_TAKE) sq.mode = SEQ_RECORD;   /* (the mode is the one of the sequencer page last shown) */
        else if (page == PG_CHAIN) sq.mode = SEQ_CHAIN;
        else if (page == PG_STEP || page == PG_PAT) sq.mode = SEQ_STEP;
        if (sq.mode != shown_mode) {            /* a mode switch: said in big letters, chirped and reported */
            shown_mode = sq.mode;
            if (sq.mode == SEQ_RECORD) chain_stop();   /* (the looper needs its player back) */
            if (sq.mode == SEQ_CHAIN && !chn.custom) chn_default();   /* (every take kept, as of now) */
            tk_say(sq.mode == SEQ_STEP ? "STEP MODE" : sq.mode == SEQ_CHAIN ? "CHAIN MODE" : "RECORD MODE");
            report(RP_MODE, sq.mode);
        }
        if (b & (1u << BTN_REC)) {
            if (sq.mode == SEQ_STEP) sq_rec_button();
            else if (sq.mode == SEQ_CHAIN) { if (page == PG_CHAIN) chn_delete(); }
            else { rec_long = tk.state == TS_PLAY || tk.state == TS_DUB; rec_t = fm1_ms; tk_rec_button(); }
        }
        if (rec_long && !(fm1_in.buttons >> BTN_REC & 1u)) rec_long = 0;
        if (rec_long && fm1_ms - rec_t >= 600u) { rec_long = 0; tk_rec_new(); }   /* REC held: a new take */
        if (b & (1u << BTN_PLAY)) {
            if (sq.mode == SEQ_STEP) sq_play_button();
            else if (sq.mode == SEQ_CHAIN) chain_play_button();
            else tk_play_button();
        }
        if (b & (1u << BTN_SAVE) && page == PG_CHAIN) chn_save_button();
        else if (b & (1u << BTN_SAVE) && page == PG_STEP && sq.entry) sq_tie();
        else if (b & (1u << BTN_SAVE) && (page == PG_STEP || page == PG_PAT)) sq_save_button();   /* to its slot */ else if (b & (1u << BTN_SAVE) && page == PG_TAKE) tk_save_button();   /* the take, to K1's slot (twice over one) */ else if (b & (1u << BTN_SAVE)) {      /* the patch as the knobs left it, over its slot, and the settings */
            pack(&cur, lib[cur_slot]);
            msg = store_save() || settings_keep() ? "SAVE FAILED" : "PATCH SAVED";
            msg_until = fm1_ms + TOAST_MS;
            edited = 0;
        }
        if (b & ~(1u << BTN_OCT_DOWN | 1u << BTN_OCT_UP)) dirty = BANDS_ALL;
        if (oct != ui_oct) { ui_oct = oct; dirty |= BAND_FOOT; }

        w = fm1_enc_take(ENC_PRESETS);
        if (w && page == PG_CHAIN) { chn_bank(w); w = 0; }   /* (CHAIN: the chain slot, not the patch) */
        if (w) {
            int32_t s = slot_step(cur_slot, w);
            if (s >= 0) { tk_in(TK_SLOT, (uint32_t)s, 0); load_slot((uint32_t)s); }
            dirty = BANDS_ALL;
        }
        w = fm1_enc_take(ENC_SELECT);           /* the pages in a row */
        if (w) {
            page = (uint32_t)((int32_t)page + (w > 0 ? 1 : -1) + NPAGE) % NPAGE;
            if (page == PG_TAKE) sq.mode = SEQ_RECORD;
            else if (page == PG_STEP || page == PG_PAT) sq.mode = SEQ_STEP;
            dirty = BANDS_ALL;
        }
        w = fm1_enc_take(ENC_ALGORITHM);
        if (w) {
            int32_t d = w > 0 ? 1 : -1;
            if (page == PG_TAKE) tk_undo();
            else if (page == PG_STEP) {         /* the cursor, round the pattern's length */
                int32_t n = (int32_t)pat_len();
                sq.cursor = (uint8_t)(((int32_t)sq.cursor + w % n + n) % n);
            } else if (page == PG_PAT) sq_lane_slot(d);
            else if (page == PG_CHAIN) chn_loop_toggle();
            else if (page == PG_TUNE) tune_ch = (uint32_t)((int32_t)tune_ch + w % 4 + 4) & 3u;
            else if (page == PG_DRAW) draw_pos = (uint32_t)((int32_t)draw_pos + w % 32 + 32) & 31u;
            else if (page == PG_WAVE) {
                int32_t s = shape_of();
                s = s < 0 ? 0 : (s + d + (int32_t)NSHAPES) % (int32_t)NSHAPES;
                tk_in_knob(PG_WAVE, 1, s);
                knob_set(PG_WAVE, 1, s);
            } else if (page == PG_ARP) {        /* off, then 1 to 4 notes */
                int32_t a = cur.arp_on ? cur.arp_n : 0;
                a = clampi(a + d, 0, 4);
                cur.arp_on = a > 0;
                if (a) cur.arp_n = (uint8_t)a;
                edited = 1;
            }
            dirty = BANDS_ALL;
        }
        for (k = 0; k < 4u; k++) {              /* the page's knobs */
            const knob_t *kn = &KNOB[page][k];
            int32_t t = fm1_enc_take(ENC_KNOB1 + k), v, nv2;
            if (t && k == 0u && (chain_on && (page == PG_CHAIN || (fm1_in.buttons >> BTN_SEQ & 1u)))) {
                chn_queue(t);                   /* a chain playing: K1 on CHAIN, or SEQ held + K1 anywhere, queues next */
                seq_mod = 1;
                continue;
            }
            if (t && k == 0u && (fm1_in.buttons >> BTN_SEQ & 1u)) {   /* SEQ held + K1, any page: the take slot */
                tk_knob_set(0, ((int32_t)tk.slot + t % 8 + 8) % 8 + 1);
                tk_sayn("TAKE SLOT ", tk.slot + 1u, tk.used >> tk.slot & 1u ? " (KEPT)" : " (EMPTY)", 1500u);
                seq_mod = 1;
                continue;
            }
            if (!t || !knob_live(page, k)) continue;
            v = knob_get(page, k);
            nv2 = clampi(v + t * kn->step, kn->lo, kn->hi);
            if (nv2 == v) continue;
            if (page != PG_TAKE) tk_in_knob(page, k, nv2);
            knob_set(page, k, nv2);
            cc_out_knob(page, k, nv2);
            dirty = BANDS_ALL;
        }

        while (midi_get(&st, &d1, &d2)) {
            if (st == 0xBFu && page_cc(d1, d2)) continue;
            midi_in(st, d1, d2);
        }

        now = fm1_ms;                           /* 64 driver frames a second (late: catch up, a frame at a time) */
        frame_acc += (now - t_last) * 64u;
        t_last = now;
        if (frame_acc >= 1000u) { frame_acc -= 1000u; frame(); if (frame_acc > 8000u) frame_acc = 0; }

        fm1_led_key(BTN_OCT_DOWN, oct < 0);
        fm1_led_key(BTN_OCT_UP, oct > 0);
        fm1_led_key(BTN_HOME, page == PG_CH1 || page == PG_SWEEP);
        fm1_led_key(BTN_ENV, page == PG_CH2 || page == PG_TUNE);
        fm1_led_key(BTN_EDIT, page == PG_WAVE || page == PG_DRAW);
        fm1_led_key(BTN_FX, page == PG_NOISE || page == PG_NOISE2);
        fm1_led_key(BTN_LFO, page == PG_MOD);
        fm1_led_key(BTN_ARP, page == PG_ARP || page == PG_PATCH);
        fm1_led_key(BTN_GLO, page == PG_GLO || page == PG_GLO2);
        fm1_led_key(BTN_SAVE, edited);
        fm1_led_key(BTN_SEQ, page == PG_TAKE || page == PG_CHAIN || page == PG_STEP || page == PG_PAT);
        if (sq.mode == SEQ_CHAIN) { fm1_led_key(BTN_REC, 0); fm1_led_key(BTN_PLAY, chain_on); }
        else if (sq.mode == SEQ_STEP) {              /* STEP: REC lit in step entry, PLAY while the pattern plays */
            fm1_led_key(BTN_REC, sq.entry);
            fm1_led_key(BTN_PLAY, sq.playing);
        } else {
            fm1_led_key(BTN_REC, tk.state == TS_REC || tk.state == TS_DUB || (tk.state == TS_ARMED && (fm1_ms >> 8 & 1u)));
            fm1_led_key(BTN_PLAY, tk.state == TS_PLAY || tk.state == TS_DUB);
        }
        cc_out_poll();
        for (m = 0, k = 0; k < nv; k++) m |= (uint32_t)vo[k].gate << k | (uint32_t)!vo[k].idle << (k + 8u);
        if (m != shown_v) { shown_v = m; dirty |= BAND_FOOT; }
        if (fm1_ms - t_tell >= 200u) { t_tell = fm1_ms; page_tell(); }
        if (fm1_ms - t_load >= 100u) {          /* the meters; each half second the worst interrupt */
            uint32_t mt = meter;
            t_load += 100u;
            if (mt != shown_m) { shown_m = mt; dirty |= BAND_FOOT; }
            if ((t_load / 100u) % 5u == 0u) {
                load_us = load_ticks / FM1_TICKS_PER_US;
                load_ticks = 0;
                if (page == PG_GLO) dirty |= 0x06u;
            }
            if ((page == PG_TAKE || page == PG_CHAIN) && tk.state != TS_STOP) dirty |= 0x02u;   /* (the time, ten times a second) */
            if (msg && (int32_t)(msg_until - fm1_ms) <= 0) { msg = 0; dirty |= 0x07u; }   /* (the toast goes) */
        }
        draw_band();
    }
}
