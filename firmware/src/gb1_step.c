/* SPDX-License-Identifier: GPL-3.0-only */
/* Copyright (C) 2026 Amy (DjRaptorG) and Rai */
/* STEP mode: a four-lane step sequencer beside the take recorder, included by gb1.c after gb1_take.c.
 * js/sequencer.js is the same sequencer for the web synth (the same pattern bytes, the same step times);
 * README.md "STEP mode" is the manual.
 *
 *   SEQ      RECORD (the TAKE page) -> STEP -> PATTERN -> RECORD. The mode is the one of the page last shown:
 *            in RECORD, REC and PLAY run the take recorder; in STEP, PLAY starts and stops the pattern and REC
 *            turns step entry on and off. Switching modes stops neither
 *   STEP     the grid of the cursor's page of 16 steps. ALGORITHM moves the cursor, SEL picks the lane (1..4),
 *            K1 NOTE (or REST), K2 VELOCITY, K3 ACCENT, K4 TIE edit the step under the cursor, SAVE keeps the
 *            pattern in its slot. Step entry: a key (or a MIDI note) writes its note and moves on, SEL writes a
 *            rest, SAVE a tie
 *   PATTERN  K1 TEMPO (40..300 BPM), K2 SWING (50..75 %), K3 LENGTH (1..64 steps), K4 the slot (1..8). SAVE keeps
 *            the pattern there, SEL loads it (an empty slot: a new pattern). ALGORITHM: the lane's patch (POLY)
 *
 * Lanes. AUTHENTIC: lane n drives the APU's channel n (pulse 1, pulse 2, wave, noise) with the patch playing's
 * settings for that channel, whether or not the patch has it on. POLY: lanes 1 to 3 each play a library slot (or
 * the patch playing) on a voice of their own, lane 4 is noise drums: the note's name picks the factory drum (C, C#
 * KICK; D to E SNARE; F to G# NOISE HAT; A to B TOM). The keys play over a running pattern either way.
 *
 * Time is counted in samples (smp_now, the audio interrupt's), so the pattern cannot drift from the sound: a step
 * is due at the start plus k * 44100 * 15 / BPM samples, kept exactly as a whole part and a remainder. The main
 * loop queues each step SQ_AHEAD samples early, behind a WQ_AT mark, and the interrupt applies it at that sample.
 * Its notes go out on USB MIDI, lane n on channel n, as they sound; MIDI clock (24 a beat, START, STOP) too unless
 * CLOCK is off (GLO again, K3).
 *
 * A pattern is PAT_BYTES, the same in the page (README.md "Pattern frame"). Flash: 8 slots of 4 KiB at PAT_AT,
 * the steps written before the header, so a save cut short reads as an empty slot; one whose CRC is wrong is never
 * loaded. Past them, on K4, the demo song's 8 patterns (D1..D8, gb1_demo.h, in flash as const): SEL loads one to
 * look at, play and edit (and sets the demo patch), SAVE never writes a demo slot; turn K4 to a slot of your own and
 * SAVE copies it there (COPY DEMO TO SLOT, asking first over a kept pattern).
 *
 * A chain (gb1_chain.c) plays patterns through the same clock: sqp points at its own copy (cpat), so the pattern
 * being edited stays, and at each pass's end (step 0 again) chain_pat_end() picks what follows: the same pattern,
 * the next one from that very sample (its tempo from there on), or a take. */

#define PAT_BYTES 528u
#define PAT_STEPS 64u
#define PAT_LANES 4u
#define PAT_SLOTS 8u
#define PAT_SLOT_LEN 0x1000u
#define PAT_VER 1u
#define PAT_SLOT_PLAYING 0xFFu                  /* a lane's slot byte: the patch playing */
#define SQ_NUM (FS * 15u)                       /* samples a 16th times BPM (661,500 at 44.1 kHz) */
#define SQ_CLK_NUM (FS * 5u / 2u)               /* samples a MIDI clock (1/24 beat) times BPM */
#define SQ_AHEAD 512u                           /* queued this early: two audio buffers */
enum { SEQ_RECORD, SEQ_STEP, SEQ_CHAIN };

static uint8_t pat[PAT_BYTES];                  /* the pattern being edited (and played in STEP mode) */
static uint8_t pat_io[PAT_BYTES];
static uint8_t cpat[PAT_BYTES];                 /* a chain's pattern playing (gb1_chain.c) */
static uint8_t *sqp = pat;                      /* the pattern the clock plays: pat, or cpat while a chain plays one */
#include "gb1_demo.h"                         /* the demo song: DEMO_PAT, DEMO_CHAIN, DEMO_PATCH */
#define PAT_DEMO PAT_SLOTS                      /* sq.slot 8..15: D1..D8, read-only */
static gbp_t lanep[3], drum[4];
static struct { uint32_t at; uint8_t st, d1, d2, pad; } sq_out[64];   /* MIDI out, sent at its sample */
static uint32_t sq_ow, sq_or;
static struct {
    uint32_t grid_at, grid_rem, clk_at, clk_rem, head_at;
    uint8_t mode, playing, entry, lane, cursor, slot, step, head, head_next, head_due, used, last_note;
    uint8_t chain, fired, from_demo;            /* a chain plays sqp; a step of this run played; pat is demo n (1..8) */
    int16_t snd[PAT_LANES];                     /* the note each lane sounds, -1: none */
    int16_t prev[PAT_LANES];                    /* its last note (portamento glides from it) */
    uint8_t vox[PAT_LANES];                     /* POLY: the voice it plays on */
} sq;
static const uint8_t DRUM_OF[12] = {0, 0, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3};   /* the note's name -> KICK SNARE HAT TOM */

static uint8_t *sq_cell(uint32_t l, uint32_t s) { return pat + 16u + (l * PAT_STEPS + s) * 2u; }
static uint32_t pat_len(void) { return pat[5]; }
static uint32_t pat_bpm(void) { return pat[6] | (uint32_t)pat[7] << 8; }
static uint32_t pat_swing(void) { return pat[8]; }
static const uint8_t *sqp_cell(uint32_t l, uint32_t s) { return sqp + 16u + (l * PAT_STEPS + s) * 2u; }
static uint32_t sqp_len(void) { return sqp[5]; }
static uint32_t sqp_bpm(void) { return sqp[6] | (uint32_t)sqp[7] << 8; }

static uint32_t crc_feed(uint32_t c, const uint8_t *b, uint32_t n)
{
    uint32_t k;
    while (n--) {
        c ^= *b++;
        for (k = 0; k < 8u; k++) c = c & 1u ? (c >> 1) ^ 0xEDB88320u : c >> 1;
    }
    return c;
}
static uint32_t pat_crc(const uint8_t *p)       /* CRC-32 of the frame with bytes 12..15 (the CRC) as 0 */
{
    static const uint8_t z[4];
    uint32_t c = crc_feed(0xFFFFFFFFu, p, 12);
    c = crc_feed(c, z, 4);
    return ~crc_feed(c, p + 16, PAT_BYTES - 16u);
}
static void pat_seal(uint8_t *p)
{
    uint32_t c = pat_crc(p);
    p[12] = (uint8_t)c; p[13] = (uint8_t)(c >> 8); p[14] = (uint8_t)(c >> 16); p[15] = (uint8_t)(c >> 24);
}
static int pat_ok(const uint8_t *p)             /* a whole, sane pattern */
{
    uint32_t i, bpm = p[6] | (uint32_t)p[7] << 8, c;
    if (p[0] != 'G' || p[1] != 'B' || p[2] != '1' || p[3] != 'P' || p[4] != PAT_VER) return 0;
    if (p[5] < 1u || p[5] > PAT_STEPS || bpm < 40u || bpm > 300u || p[8] < 50u || p[8] > 75u) return 0;
    for (i = 0; i < 3u; i++) if (p[9 + i] >= NSLOT && p[9 + i] != PAT_SLOT_PLAYING) return 0;
    c = p[12] | (uint32_t)p[13] << 8 | (uint32_t)p[14] << 16 | (uint32_t)p[15] << 24;
    return c == pat_crc(p);
}
static void pat_new(uint8_t *p)                 /* 16 steps of rests, 120 BPM, straight, the lanes on the patch playing */
{
    memset(p, 0, PAT_BYTES);
    p[0] = 'G'; p[1] = 'B'; p[2] = '1'; p[3] = 'P'; p[4] = PAT_VER;
    p[5] = 16; p[6] = 120; p[7] = 0; p[8] = 50;
    p[9] = p[10] = p[11] = PAT_SLOT_PLAYING;
    pat_seal(p);
}

static void sq_lanes_refresh(void)              /* POLY: the lanes' patches from the library */
{
    uint32_t l;
    for (l = 0; l < 3u; l++) if (slot_used(sqp[9 + l])) unpack(&lanep[l], lib[sqp[9 + l]]);
}
static const gbp_t *lane_patch(uint32_t l, uint32_t note)
{
    if (l == 3u) return &drum[DRUM_OF[note % 12u]];
    return slot_used(sqp[9 + l]) ? &lanep[l] : &cur;
}

/* ---- the lanes */
static void sq_midi(uint32_t at, uint32_t st, uint32_t d1, uint32_t d2)
{
    uint32_t i = sq_ow % 64u;
    if (sq_ow - sq_or >= 64u) return;
    sq_out[i].at = at; sq_out[i].st = (uint8_t)st; sq_out[i].d1 = (uint8_t)d1; sq_out[i].d2 = (uint8_t)d2;
    sq_ow++;
}

static void sq_wake0(void)                      /* AUTHENTIC: voice 0 awake, all four channels routed */
{
    if (!vo[0].idle) return;
    ctl(0, CTL_WAKE);
    apply_static(0);
    ctl(0, CTL_SETTLE);
    vo[0].idle = 0;
}

static void lane_off(uint32_t l, uint32_t at, int sound)   /* the lane's note ends (sound 0: a new one follows) */
{
    int32_t n = sq.snd[l];
    uint32_t v;
    if (n < 0) return;
    sq.snd[l] = -1;
    sq_midi(at, 0x80u | l, (uint32_t)n, 0);
    if (!sound) return;
    if (mode == MODE_AUTH) { ev_t e = {0, (uint8_t)l, EV_OFF, 0, 0, -1}; dispatch(0, e); vo[0].off_tick = tick; }
    else if ((v = sq.vox[l]) < nv && vo[v].lane == l + 1u && vo[v].gate) voice_release(v);
}

static void lane_on(uint32_t l, uint32_t note, uint32_t vel, int legato)
{
    uint32_t v;
    if (mode == MODE_AUTH) {
        ev_t e = {0, (uint8_t)l, (uint8_t)(legato ? EV_LEGATO : EV_ON), (uint8_t)note, (uint8_t)vel, sq.prev[l]};
        sq_wake0();
        dispatch(0, e);
        vo[0].off_tick = tick;                  /* (not asleep while the pattern plays it) */
    } else {
        const gbp_t *P = lane_patch(l, note);
        int own;
        v = sq.vox[l];
        own = v < nv && vo[v].lane == l + 1u && vo[v].gate;
        if (legato && own && vo[v].pp == P)
            voice_start(v, note, vel, 1, sq.prev[l]);
        else {
            if (own) voice_release(v);          /* (a tie to another drum: a new voice) */
            v = pick_voice();
            vo[v].pp = P;
            vo[v].lane = (uint8_t)(l + 1u);
            voice_start(v, note, vel, 0, sq.prev[l]);
            sq.vox[l] = (uint8_t)v;
        }
    }
    sq.prev[l] = (int16_t)note;
    sq.snd[l] = (int16_t)note;
}

static uint32_t sq_step_at(uint32_t s)          /* step s of this beat pair: the grid, plus the swing on the off-beat */
{
    uint32_t per = SQ_NUM / sqp_bpm();
    return sq.grid_at + ((s & 1u) ? per * (sqp[8] - 50u) / 50u : 0u);
}

static int chain_pat_end(uint32_t at);          /* gb1_chain.c: a chain's pattern pass ends at `at`: 1 play on (sqp may be
                                                   a new pattern), 0 the patterns stop here (sq stopped at `at`) */
static void sq_fire(uint32_t at)                /* the step under the playhead, due at sample `at` */
{
    uint32_t s, l, bpm;
    if (sq.step == 0u && sq.fired && sq.chain) {   /* a chain's pass ends here: the next pattern, seamless */
        uint32_t b0 = sqp_bpm();
        if (!chain_pat_end(at)) return;
        if (sqp_bpm() != b0) sq.grid_rem = 0;   /* (a new tempo counts from this sample; the same one keeps its grid) */
    }
    sq.fired = 1;
    s = sq.step; bpm = sqp_bpm();
    q_at(at);
    for (l = 0; l < PAT_LANES; l++) {
        const uint8_t *b = sqp_cell(l, s);
        uint32_t note = b[0] & 0x7Fu, vel = b[1] & 0x7Fu, tie = b[0] >> 7;
        if (!vel) lane_off(l, at, 1);           /* a rest */
        else if (tie && sq.snd[l] >= 0) {       /* a tie: the note goes on; to another note, without a new attack */
            int32_t old = sq.snd[l];
            if ((int32_t)note != old) {
                sq_midi(at, 0x90u | l, note, b[1] & 0x80u ? 127u : vel);
                sq_midi(at, 0x80u | l, (uint32_t)old, 0);
                lane_on(l, note, b[1] & 0x80u ? 127u : vel, 1);
            }
        } else {
            uint32_t v = b[1] & 0x80u ? 127u : vel;   /* an accent plays at full velocity */
            lane_off(l, at, mode != MODE_AUTH);
            sq_midi(at, 0x90u | l, note, v);
            lane_on(l, note, v, 0);
        }
    }
    sq.head_next = (uint8_t)s; sq.head_at = at; sq.head_due = 1;
    sq.grid_at += SQ_NUM / bpm;                 /* the grid moves a step, exactly: the remainder carried */
    sq.grid_rem += SQ_NUM % bpm;
    while (sq.grid_rem >= bpm) { sq.grid_rem -= bpm; sq.grid_at++; }
    sq.step = (uint8_t)(s + 1u >= sqp_len() ? 0u : s + 1u);
#ifdef GB1_HOST
    printf("%6u ms  step %u at smp %u\n", fm1_ms, s, at);
#endif
}

static void sq_start_at(uint32_t at)            /* sqp from sample `at` */
{
    uint32_t l;
    if (sq.playing) return;
    for (l = 0; l < PAT_LANES; l++) { sq.snd[l] = -1; sq.prev[l] = -1; sq.vox[l] = NV_MAX; }
    sq.step = 0;
    sq.fired = 0;
    sq.grid_at = at;
    sq.grid_rem = 0;
    sq.clk_at = sq.grid_at;
    sq.clk_rem = 0;
    sq_lanes_refresh();
    sq.playing = 1;
    sq_auth = 1;
    if (mode == MODE_AUTH && !vo[0].gate) apply_static(0);
    if (!clock_off) sq_midi(sq.grid_at, 0xFA, 0, 0);
    dirty = BANDS_ALL;
}
static void sq_start(void) { sq_start_at(smp_now + 256u); }   /* (the next buffer but one: room to queue step 1) */

static void sq_cut(uint32_t at)                 /* the lanes' notes end at sample `at`; the clock stops */
{
    uint32_t l;
    q_at(at);
    for (l = 0; l < PAT_LANES; l++) lane_off(l, at, 1);
    sq.playing = 0;
    sq.head_due = 0;
}

static void sq_stop(void)
{
    uint32_t now = smp_now;
    if (!sq.playing) return;
    sq_cut(now);
    if (!clock_off) sq_midi(now, 0xFC, 0, 0);
    sq_auth = 0;
    set_patch_live();
    dirty = BANDS_ALL;
}

static void sq_run(void)                        /* the main loop, each time round: MIDI out due, clock, steps due */
{
    uint32_t now = smp_now, bpm = sqp_bpm();
    while (sq_or != sq_ow && (int32_t)(now - sq_out[sq_or % 64u].at) >= 0) {
        const uint8_t *m = &sq_out[sq_or % 64u].st;
        midi_send(m[0], m[1], m[2]);
        sq_or++;
    }
    if (sq.head_due && (int32_t)(now - sq.head_at) >= 0) {
        sq.head_due = 0;
        sq.head = sq.head_next;
        if (page == PG_STEP) dirty |= 0x06u;
    }
    if (!sq.playing) return;
    if ((int32_t)(now - sq.grid_at) > (int32_t)(2u * SQ_NUM / bpm)) {   /* far behind (a long stall): from now */
        sq.grid_at = now + 256u; sq.grid_rem = 0; sq.clk_at = sq.grid_at; sq.clk_rem = 0;
    }
    if (!clock_off)
        while ((int32_t)(now - sq.clk_at) >= 0) {
            midi_send(0xF8, 0, 0);
            sq.clk_at += SQ_CLK_NUM / bpm;
            sq.clk_rem += SQ_CLK_NUM % bpm;
            while (sq.clk_rem >= bpm) { sq.clk_rem -= bpm; sq.clk_at++; }
        }
    for (;;) {
        uint32_t at;
        if (sq.step >= sqp_len()) sq.step = 0;  /* (the length was shortened) */
        at = sq_step_at(sq.step);
        if ((int32_t)(at - now) >= (int32_t)SQ_AHEAD) break;
        sq_fire(at);
        if (!sq.playing) break;                 /* (a chain went on to a take, or ended) */
    }
}

/* ---- step entry and editing */
static void sq_advance(void) { sq.cursor = (uint8_t)(sq.cursor + 1u >= pat_len() ? 0u : sq.cursor + 1u); dirty = BANDS_ALL; }

static void sq_key(uint32_t note, uint32_t vel)  /* a key or a MIDI note: in step entry, the step's note */
{
    uint8_t *b;
    if (sq.mode != SEQ_STEP || !sq.entry || note > 127u) return;
    b = sq_cell(sq.lane, sq.cursor);
    b[0] = (uint8_t)note;
    b[1] = (uint8_t)(vel ? vel & 0x7Fu : 100u);
    sq.last_note = (uint8_t)note;
    sq_advance();
}
static void sq_rest(void) { sq_cell(sq.lane, sq.cursor)[1] = 0; sq_advance(); }
static void sq_tie(void)                        /* the note before, held on */
{
    uint32_t p = sq.cursor ? sq.cursor - 1u : pat_len() - 1u;
    const uint8_t *a = sq_cell(sq.lane, p);
    uint8_t *b = sq_cell(sq.lane, sq.cursor);
    if (a[1] & 0x7Fu) { b[0] = (uint8_t)(0x80u | (a[0] & 0x7Fu)); b[1] = (uint8_t)(a[1] & 0x7Fu); }
    else { b[0] = (uint8_t)(0x80u | sq.last_note); b[1] = 100; }
    sq_advance();
}

static int sq_knob_live(uint32_t pg, uint32_t k)
{
    if (pg != PG_STEP || k == 0u) return 1;
    return (sq_cell(sq.lane, sq.cursor)[1] & 0x7Fu) != 0u;   /* (a rest has no velocity, accent or tie) */
}
static int32_t sq_knob_get(uint32_t pg, uint32_t k)
{
    const uint8_t *b = sq_cell(sq.lane, sq.cursor);
    if (pg == PG_STEP)
        switch (k) {
        case 0: return b[1] & 0x7Fu ? (int32_t)(b[0] & 0x7Fu) : -1;
        case 1: return b[1] & 0x7Fu ? (int32_t)(b[1] & 0x7Fu) : 100;
        case 2: return b[1] >> 7;
        default: return b[0] >> 7;
        }
    switch (k) {
    case 0: return (int32_t)pat_bpm();
    case 1: return (int32_t)pat_swing();
    case 2: return (int32_t)pat_len();
    default: return (int32_t)sq.slot + 1;
    }
}
static void sq_knob_set(uint32_t pg, uint32_t k, int32_t v)
{
    uint8_t *b = sq_cell(sq.lane, sq.cursor);
    if (pg == PG_STEP)
        switch (k) {
        case 0:
            if (v < 0) b[1] = 0;                /* a rest (the note is kept, for turning back) */
            else if (!(b[1] & 0x7Fu)) { b[0] = (uint8_t)((b[0] & 0x80u) | (b[0] & 0x7Fu ? b[0] & 0x7Fu : sq.last_note)); b[1] = 100; }
            else { b[0] = (uint8_t)((b[0] & 0x80u) | (uint32_t)v); sq.last_note = (uint8_t)v; }
            return;
        case 1: b[1] = (uint8_t)((b[1] & 0x80u) | (uint32_t)v); return;
        case 2: b[1] = (uint8_t)((b[1] & 0x7Fu) | (uint32_t)v << 7); return;
        default: b[0] = (uint8_t)((b[0] & 0x7Fu) | (uint32_t)v << 7); return;
        }
    switch (k) {
    case 0: pat[6] = (uint8_t)v; pat[7] = (uint8_t)((uint32_t)v >> 8); return;
    case 1: pat[8] = (uint8_t)v; return;
    case 2: pat[5] = (uint8_t)v; if (sq.cursor >= (uint32_t)v) sq.cursor = (uint8_t)(v - 1); return;
    default: sq.slot = (uint8_t)(v - 1); cfm.what = CF_NONE; return;
    }
}

static void sq_lane_slot(int32_t d)             /* ALGORITHM on PATTERN: the armed lane's patch (POLY) */
{
    uint32_t l = sq.lane, s = pat[9 + l];
    int32_t n;
    if (l == 3u) return;
    if (s == PAT_SLOT_PLAYING) { if (d < 0) return; n = slot_used(0) ? 0 : slot_step(0, 1); }
    else if (d < 0 && s == (uint32_t)(slot_used(0) ? 0 : slot_step(0, 1))) n = PAT_SLOT_PLAYING;
    else n = slot_step(s, d > 0 ? 1 : -1);
    if (n < 0) return;
    pat[9 + l] = (uint8_t)n;
    sq_lanes_refresh();
}

/* ---- the slots in flash */
static void sq_scan(void)
{
    uint32_t s;
    sq.used = 0;
    for (s = 0; s < PAT_SLOTS; s++)
        if (!store_read(PAT_AT + s * PAT_SLOT_LEN, pat_io, PAT_BYTES) && pat_ok(pat_io)) sq.used |= (uint8_t)(1u << s);
}
static uint32_t sq_save(uint32_t s)             /* 0 kept; 4 erase failed; 5 write failed */
{
    uint32_t at = PAT_AT + s * PAT_SLOT_LEN;
    pat_seal(pat);
    platform_poll();
    if (store_erase(at)) return 4;
    if (store_write(at + 16u, pat + 16, PAT_BYTES - 16u)) return 5;
    if (store_write(at, pat, 16)) return 5;    /* (the header last) */
    sq_scan();
#ifdef GB1_HOST
    printf("%6u ms  pattern saved to slot %u\n", fm1_ms, s + 1u);
#endif
    return 0;
}
static void demo_patch_set(void)                /* the demo song's patch, playing (shown as edited; the library keeps its own) */
{
    unpack(&cur, DEMO_PATCH);
    edited = 1;
    bend14 = 0;
    set_patch_live();
    dirty = BANDS_ALL;
}
static int sq_load(uint32_t s)                  /* 0 loaded; -1 nothing whole there */
{
    if (s >= PAT_DEMO && s < PAT_DEMO + DEMO_N) {   /* a demo pattern: a copy to look at, play and edit */
        memcpy(pat, DEMO_PAT[s - PAT_DEMO], PAT_BYTES);
        sq.from_demo = (uint8_t)(s - PAT_DEMO + 1u);
        if (sq.cursor >= pat_len()) sq.cursor = 0;
        if (!sq.playing || sqp == pat) sq_lanes_refresh();
        demo_patch_set();
#ifdef GB1_HOST
        printf("%6u ms  pattern loaded from demo D%u: %u steps, %u BPM, crc %08X\n", fm1_ms, s - PAT_DEMO + 1u, pat_len(), pat_bpm(), pat_crc(pat));
#endif
        return 0;
    }
    if (s >= PAT_SLOTS || store_read(PAT_AT + s * PAT_SLOT_LEN, pat_io, PAT_BYTES) || !pat_ok(pat_io)) {
#ifdef GB1_HOST
        printf("%6u ms  pattern slot %u refused\n", fm1_ms, s + 1u);
#endif
        return -1;
    }
    memcpy(pat, pat_io, PAT_BYTES);
    sq.from_demo = 0;
    if (sq.cursor >= pat_len()) sq.cursor = 0;
    if (!sq.playing || sqp == pat) sq_lanes_refresh();
#ifdef GB1_HOST
    printf("%6u ms  pattern loaded from slot %u: %u steps, %u BPM, crc %08X\n", fm1_ms, s + 1u, pat_len(), pat_bpm(), pat_crc(pat));
#endif
    return 0;
}

static void find_drum(gbp_t *p, const char *name)
{
    uint32_t i, n = 0;
    while (name[n]) n++;                        /* (no strlen on this platform) */
    for (i = 0; i < NFACTORY; i++)
        if (!memcmp(FACTORY[i], name, n) && FACTORY[i][n] == ' ') { unpack(p, FACTORY[i]); return; }
    unpack(p, FACTORY[0]);
}

static void sq_init(void)                       /* power-on: slot 1's pattern if there is one, else a new one */
{
    memset(&sq, 0, sizeof sq);
    sq_or = sq_ow = 0;
    sq.last_note = 60;
    find_drum(&drum[0], "KICK");
    find_drum(&drum[1], "SNARE");
    find_drum(&drum[2], "NOISE HAT");
    find_drum(&drum[3], "TOM");
    sq_scan();
    if (sq_load(0)) pat_new(pat);
    sq_auth = 0;
}

/* ---- the buttons, by the main loop. SAVE over a kept pattern asks first (a second SAVE within 3 s), as takes do */
static void sq_save_button(void)                /* over a demo slot: never; a demo pattern loaded, to a slot: COPY DEMO TO SLOT */
{
    uint32_t s = sq.slot;
    if (s >= PAT_DEMO) {
        tk_sayn("DEMO D", s - PAT_DEMO + 1u, " READ-ONLY: SAVE ON 1-8", 0); report(RP_PAT_ERROR, s + 1u); return;
    }
    if ((sq.used >> s & 1u) && !confirmed(CF_PAT_SAVE, s)) {
        tk_sayn("OVERWRITE PATTERN ", s + 1u, "? SAVE AGAIN", 3000u); report(RP_PAT_ASK_SAVE, s + 1u); return;
    }
    if (sq_save(s)) { tk_say("SAVE FAILED"); report(RP_PAT_ERROR, s + 1u); }
    else if (sq.from_demo) {
        char a[24] = "D? COPIED TO PATTERN ";
        a[1] = (char)('0' + sq.from_demo);
        sq.from_demo = 0;
        tk_sayn(a, s + 1u, "", 0); report(RP_PAT_SAVED, s + 1u);
    }
    else { tk_sayn("PATTERN ", s + 1u, " SAVED", 0); report(RP_PAT_SAVED, s + 1u); }
}
static void sq_load_button(void)                /* an empty slot: a new pattern */
{
    uint32_t s = sq.slot;
    cfm.what = CF_NONE;
    if (s >= PAT_DEMO && !sq_load(s)) { tk_sayn("DEMO D", s - PAT_DEMO + 1u, " LOADED (READ-ONLY)", 0); report(RP_PAT_LOADED, s + 1u); }
    else if (!sq_load(s)) { tk_sayn("PATTERN ", s + 1u, " LOADED", 0); report(RP_PAT_LOADED, s + 1u); }
    else if (sq.used >> s & 1u) { tk_sayn("PATTERN ", s + 1u, " DAMAGED", 0); report(RP_PAT_ERROR, s + 1u); }
    else { pat_new(pat); sq.from_demo = 0; sq.cursor = 0; tk_sayn("SLOT ", s + 1u, " EMPTY: NEW", 0); report(RP_PAT_EMPTY, s + 1u); }
}

static void sq_rec_button(void) { sq.entry = !sq.entry; dirty = BANDS_ALL; out16(RP_PAT_STATE, sq.playing | sq.entry << 1); }
static void chain_stop(void);
static void sq_play_button(void)                /* (a chain playing a pattern: PLAY stops the chain) */
{
    if (sq.chain) chain_stop();
    else if (sq.playing) sq_stop(); else sq_start();
    out16(RP_PAT_STATE, sq.playing | sq.entry << 1);
}

/* ---- the screen */
static void draw_step(void)                     /* the lane, the grid of the cursor's page, the playhead, the tempo */
{
    static const char *const CHN[4] = {"PULSE 1", "PULSE 2", "WAVE", "NOISE"};
    char s[32], *p;
    uint32_t l, i, pg = sq.cursor / 16u, len = pat_len(), pages = (len + 15u) / 16u;
    const uint8_t *cb = sq_cell(sq.lane, sq.cursor);
    p = put_int(put_str(s, "LANE "), (int32_t)sq.lane + 1, 0);
    *p++ = ' ';
    if (mode == MODE_AUTH) put_str(p, CHN[sq.lane]);
    else if (sq.lane == 3u) put_str(p, "DRUMS");
    else if (slot_used(pat[9 + sq.lane])) { for (i = 0; i < 12u && lanep[sq.lane].name[i]; i++) *p++ = lanep[sq.lane].name[i]; *p = 0; }
    else put_str(p, "PATCH");
    cv_text(6, 26, &FONT_S, s, G_PALE);
    p = put_int(put_str(s, "PG "), (int32_t)pg + 1, 0);
    *p++ = '/';
    put_int(p, (int32_t)pages, 0);
    text_r(234, 26, s, G_MID);
    for (l = 0; l < PAT_LANES; l++) {
        int32_t y = 44 + 16 * (int32_t)l;
        char n[2] = {(char)('1' + l), 0};
        if (l == sq.lane) cv_rect(2, y - 1, 236, 16, G_SEL);
        cv_text(5, y, &FONT_S, n, l == sq.lane ? G_PALE : G_DIM);
        for (i = 0; i < 16u; i++) {
            uint32_t st = pg * 16u + i;
            int32_t x = 18 + 13 * (int32_t)i;
            const uint8_t *b = sq_cell(l, st);
            if (st >= len) continue;
            if (!(b[1] & 0x7Fu)) cv_rect(x + 4, y + 5, 4, 4, G_BOX);
            else if (b[0] & 0x80u) cv_rect(x - 1, y + 4, 13, 6, G_MID);   /* a tie: joined to the step before */
            else cv_rect(x, y + 1, 12, 12, b[1] & 0x80u ? G_PALE : G_LITE);
            if (st == sq.cursor && l == sq.lane) {
                uint16_t c = sq.entry ? G_WARN : G_PALE;
                cv_rect(x - 1, y - 1, 14, 1, c); cv_rect(x - 1, y + 13, 14, 1, c);
                cv_rect(x - 1, y - 1, 1, 15, c); cv_rect(x + 12, y - 1, 1, 15, c);
            }
        }
    }
    if (sq.playing && !sq.chain && sq.head / 16u == pg) cv_rect(18 + 13 * (int32_t)(sq.head % 16u), 110, 12, 3, G_LITE);
    p = put_int(put_str(s, "STEP "), (int32_t)sq.cursor + 1, 0);
    *p++ = ' ';
    if (cb[1] & 0x7Fu) { p = put_note(p, cb[0] & 0x7Fu); if (cb[0] & 0x80u) p = put_str(p, " TIE"); if (cb[1] & 0x80u) p = put_str(p, " ACC"); }
    else p = put_str(p, "REST");
    cv_text(6, 116, &FONT_S, s, G_MID);
    p = put_str(put_int(s, (int32_t)pat_bpm(), 0), " BPM");
    text_r(234, 116, s, sq.playing ? G_LITE : G_DIM);
    cv_text(6, 132, &FONT_S, sq.entry ? "ENTRY: KEYS SEL=REST SAVE=TIE" : "REC: ENTRY  PLAY: START/STOP", sq.entry ? G_WARN : G_DIM);
}

static void draw_pat(void)                      /* tempo, swing, length, the lanes' patches, the slots */
{
    char s[32], *p;
    uint32_t l, i;
    p = put_str(put_int(s, (int32_t)pat_bpm(), 0), " BPM  SWING ");
    put_str(put_int(p, (int32_t)pat_swing(), 0), "%");
    cv_text(6, 26, &FONT_S, s, G_PALE);
    p = put_str(put_int(put_str(s, "LENGTH "), (int32_t)pat_len(), 0), " (");
    p = put_int(p, (int32_t)((pat_len() + 15u) / 16u), 0);
    put_str(p, pat_len() > 16u ? " PAGES)" : " PAGE)");
    cv_text(6, 42, &FONT_S, s, G_MID);
    text_r(234, 42, clock_off ? "" : "CLK", G_DIM);
    for (l = 0; l < PAT_LANES; l++) {
        int32_t y = 60 + 16 * (int32_t)l;
        p = put_str(s, l == sq.lane ? ">" : " ");
        p = put_int(p, (int32_t)l + 1, 0);
        *p++ = ' ';
        if (mode == MODE_AUTH) { static const char *const C[4] = {"CH1 PULSE 1", "CH2 PULSE 2", "CH3 WAVE", "CH4 NOISE"}; put_str(p, C[l]); }
        else if (l == 3u) put_str(p, "DRUMS (C D F# A)");
        else if (slot_used(pat[9 + l])) {
            p = put_int(p, pat[9 + l] + 1, 0);
            *p++ = ' ';
            for (i = 0; i < 12u && lanep[l].name[i]; i++) *p++ = lanep[l].name[i];
            *p = 0;
        } else put_str(p, "THE PATCH PLAYING");
        cv_text(6, y, &FONT_S, s, l == sq.lane ? G_PALE : G_DIM);
    }
    for (i = 0; i < PAT_SLOTS; i++) {           /* the slots: filled = a pattern kept there; framed = K4's. K4 past 8:
                                                   the demo's D1..D8 (always there) */
        int32_t x = 10 + 28 * (int32_t)i, y = 126;
        uint32_t demo = sq.slot >= PAT_DEMO, full = demo || (sq.used >> i & 1u);
        char n[3] = {(char)(demo ? 'D' : '1' + i), (char)(demo ? '1' + i : 0), 0};
        if (i == sq.slot % PAT_SLOTS) cv_rect(x - 2, y - 2, 26, 22, G_PALE);
        cv_rect(x, y, 22, 18, full ? (demo ? G_LITE : G_MID) : G_BOX);
        text_c(x, 22, y + 1, n, full ? G_BG : G_DIM);
    }
    if (sq.slot >= PAT_DEMO) cv_text(6, 146, &FONT_S, "DEMO: SEL LOADS, SAVE ON 1-8", G_DIM);
}
