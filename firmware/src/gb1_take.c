/* SPDX-License-Identifier: GPL-3.0-only */
/* Copyright (C) 2026 Amy (DjRaptorG) and Rai */
/* The take recorder, included by gb1.c after the driver and the knobs: a performance recorder and looper on REC and
 * PLAY, not a sequencer. js/recorder.js is the same recorder for the web synth; README.md "Recording" is the manual.
 *
 *   REC     stopped: arm (the take starts at the first note, no dead air). Armed: cancel. Recording: close the
 *           take and loop it. Playing: overdub a new layer. Overdubbing: close the layer, keep playing
 *   PLAY    stopped: play the take. Armed: cancel. Recording or overdubbing: close it and stop. Playing: stop
 *   TAKE    (SEQ) the page: K1 the take slot (1..8), K2 LOOP / ONCE; SAVE keeps the take in the slot, SEL loads
 *           the slot, ALGORITHM undoes the last overdub layer
 *
 * A take is up to TAKE_MAX events in RAM, each at a millisecond from the take's start: notes (from the keys and
 * MIDI), slot changes, the patch CCs, pitch bend and the patch knobs. It keeps the patch it started with: a take
 * with patch events puts that patch back at the start of every pass, so each pass sounds the same. Playback goes
 * through the same voices as the keys (play over it) and out on USB MIDI channel 1. The main loop runs it; the
 * audio interrupt never sees it. Flash: 8 slots of 8 KiB at TAKE_AT, the header written last. */

#define TAKE_MAX 2000u
#define TAKE_SLOTS 8u
#define TAKE_SLOT_LEN 0x2000u
enum { TS_STOP, TS_ARMED, TS_REC, TS_PLAY, TS_DUB };
typedef struct { uint32_t t; uint8_t type, a, b, layer; } tev_t;
#ifdef GB1_HOST
#define TK_POOL
#else
#define TK_POOL __attribute__((section(".pool")))
#endif
static tev_t tk_ev[TAKE_MAX] TK_POOL;
static struct {
    uint32_t n, len, ip, t0, pass, top, used;
    uint8_t state, once, params, slot, ctx, snap_slot, snap_edited, live_n, unsaved;
    uint8_t snap[PATCH_BYTES];
    uint8_t pb_held[16], live_held[16];
} tk;

#define BIT_GET(m, n) ((m)[(n) >> 3] >> ((n) & 7u) & 1u)
#define BIT_SET(m, n) ((m)[(n) >> 3] |= (uint8_t)(1u << ((n) & 7u)))
#define BIT_CLR(m, n) ((m)[(n) >> 3] &= (uint8_t)~(1u << ((n) & 7u)))

#ifdef GB1_HOST
static const char *const TS_NAME[5] = {"STOP", "ARMED", "REC", "PLAY", "DUB"};
#define TK_LOG(...) printf(__VA_ARGS__)
#else
#define TK_LOG(...) ((void)0)
#endif

/* ---- what the FM-1 says it did, three ways (README.md "Confirmations"): a toast in the big font for 2.5 s
 * (draw_toast), a chirp from an APU of its own, and a CC on channel 16 (code, value) so a computer can log it */
#define TOAST_MS 2500u
enum { RP_TAKE_SAVED = 0x14, RP_TAKE_LOADED, RP_TAKE_EMPTY, RP_TAKE_ASK_SAVE, RP_TAKE_ASK_CLEAR, RP_TAKE_CLEARED,
       RP_TAKE_ERROR,                           /* 0x14..0x1A: value the take slot 1..8 (TAKE_EMPTY 0: nothing to save) */
       RP_PAT_SAVED = 0x20, RP_PAT_LOADED, RP_PAT_EMPTY, RP_PAT_ASK_SAVE, RP_PAT_ERROR,   /* 0x20..0x24: the pattern slot */
       RP_MODE, RP_TAKE_STATE, RP_PAT_STATE };  /* 0x25 0 RECORD 1 STEP 2 CHAIN; 0x26 the recorder 0 STOP 1 ARMED 2 REC 3 PLAY 4 DUB;
                                                   0x27 the pattern, bit 0 playing, bit 1 step entry */
enum { CH_SAVED, CH_LOADED, CH_EMPTY, CH_TICK, CH_CLEARED, CH_ERROR, CH_RECORD, CH_STEP, CH_CHAIN, NCHIRP };
typedef struct { uint8_t note, ms, duty, sweep; } cn_t;   /* note 0: a gap; ms 0 ends the chirp */
static const cn_t CN_SAVED[] = {{72, 70, 2, 0}, {79, 120, 2, 0}, {0, 0, 0, 0}};                   /* rising two-tone */
static const cn_t CN_LOADED[] = {{64, 110, 2, 0x25}, {0, 0, 0, 0}};                               /* one note, sweeping up */
static const cn_t CN_EMPTY[] = {{38, 220, 0, 0}, {0, 0, 0, 0}};                                   /* a low buzz */
static const cn_t CN_TICK[] = {{96, 12, 1, 0}, {0, 0, 0, 0}};                                     /* (again every 300 ms) */
static const cn_t CN_CLEARED[] = {{84, 50, 1, 0}, {72, 90, 1, 0}, {0, 0, 0, 0}};                  /* a drop of an octave */
static const cn_t CN_ERROR[] = {{67, 90, 2, 0}, {60, 90, 2, 0}, {52, 160, 2, 0}, {0, 0, 0, 0}};   /* three, falling */
static const cn_t CN_RECORD[] = {{60, 60, 1, 0}, {0, 40, 0, 0}, {60, 60, 1, 0}, {0, 0, 0, 0}};    /* two low knocks */
static const cn_t CN_STEP[] = {{72, 35, 2, 0}, {76, 35, 2, 0}, {79, 35, 2, 0}, {84, 35, 2, 0}, {0, 0, 0, 0}};   /* a run up */
static const cn_t CN_CHAIN[] = {{67, 50, 2, 0}, {72, 50, 2, 0}, {67, 50, 2, 0}, {72, 90, 2, 0}, {0, 0, 0, 0}};   /* a swing */
static const cn_t *const CHIRP[NCHIRP] = {CN_SAVED, CN_LOADED, CN_EMPTY, CN_TICK, CN_CLEARED, CN_ERROR, CN_RECORD, CN_STEP,
                                          CN_CHAIN};
#ifdef GB1_HOST
static const char *const CHIRP_NAME[NCHIRP] = {"SAVED", "LOADED", "EMPTY", "TICK", "CLEARED", "ERROR", "RECORD", "STEP",
                                               "CHAIN"};
#endif
static struct { const cn_t *p; uint32_t t, tick_t, end; uint8_t on; } chs;

static void chirp_note(const cn_t *n)
{
    if (n->note) {
        int32_t x = period_of((int32_t)n->note << 8, 0);
        q(CHIRP_DEV, GB_NR10, n->sweep);
        q(CHIRP_DEV, GB_NR11, (uint32_t)n->duty << 6);
        q(CHIRP_DEV, GB_NR12, 0xC0);
        q(CHIRP_DEV, GB_NR13, (uint32_t)x & 0xFFu);
        q(CHIRP_DEV, GB_NR14, 0x80u | ((uint32_t)x >> 8 & 7u));
    } else { q(CHIRP_DEV, GB_NR12, 0x08); q(CHIRP_DEV, GB_NR14, 0x80); }   /* (silent, the DAC kept on) */
}
static void chirp(uint32_t kind)
{
    if (chirp_off || kind >= NCHIRP) return;
    if (!chs.on) { q(CHIRP_DEV, CHIRP_WAKE, 0); chs.on = 1; }
    chs.p = CHIRP[kind];
    chs.t = fm1_ms;
    if (kind == CH_TICK) chs.tick_t = fm1_ms;
    chirp_note(chs.p);
#ifdef GB1_HOST
    printf("%6u ms  chirp %s\n", fm1_ms, CHIRP_NAME[kind]);
#endif
}
static int cfm_waiting(void);
static void chirp_run(void)                     /* the main loop: the chirp's next note; ticks while a question waits */
{
    if (chs.p && fm1_ms - chs.t >= chs.p->ms) {
        chs.p++;
        chs.t = fm1_ms;
        if (!chs.p->ms) { chirp_note(chs.p); chs.p = 0; chs.end = fm1_ms; }
        else chirp_note(chs.p);
    }
    if (!chs.p && cfm_waiting() && fm1_ms - chs.tick_t >= 300u) chirp(CH_TICK);
    if (chs.on && !chs.p && !cfm_waiting() && fm1_ms - chs.end > 300u) { q(CHIRP_DEV, CHIRP_SLEEP, 0); chs.on = 0; }
}

static void report(uint32_t code, uint32_t v)   /* CC code on channel 16, and its chirp */
{
    static const uint8_t K[] = {CH_SAVED, CH_LOADED, CH_EMPTY, CH_TICK, CH_TICK, CH_CLEARED, CH_ERROR};
    out16(code, v);
#ifdef GB1_HOST
    printf("%6u ms  report %02X %u\n", fm1_ms, code, v);
#endif
    if (code >= RP_TAKE_SAVED && code <= RP_TAKE_ERROR) chirp(K[code - RP_TAKE_SAVED]);
    else if (code >= RP_PAT_SAVED && code <= RP_PAT_ERROR) {
        static const uint8_t KP[] = {CH_SAVED, CH_LOADED, CH_EMPTY, CH_TICK, CH_ERROR};
        chirp(KP[code - RP_PAT_SAVED]);
    } else if (code == RP_MODE) chirp(v == 1u ? CH_STEP : v == 2u ? CH_CHAIN : CH_RECORD);
}

static void tk_say(const char *s)
{
    msg = s; msg_until = fm1_ms + TOAST_MS; dirty = BANDS_ALL;
#ifdef GB1_HOST
    printf("%6u ms  say %s\n", fm1_ms, s);
#endif
}
static char say_buf[32];
static void tk_sayn(const char *a, uint32_t n, const char *b, uint32_t ms)   /* "TAKE 3 SAVED": a word with a slot */
{
    if (ms < TOAST_MS) ms = TOAST_MS;
    char *p = say_buf, *e = say_buf + sizeof say_buf - 1;
    while (*a && p < e) *p++ = *a++;
    if (n >= 10u && p < e) *p++ = (char)('0' + n / 10u);
    if (p < e) *p++ = (char)('0' + n % 10u);
    while (*b && p < e) *p++ = *b++;
    *p = 0;
    msg = say_buf; msg_until = fm1_ms + ms; dirty = BANDS_ALL;
#ifdef GB1_HOST
    printf("%6u ms  say %s\n", fm1_ms, say_buf);
#endif
}

/* two presses for anything that overwrites or empties a kept slot: the first asks, a second within 3 s does it */
enum { CF_NONE, CF_TAKE_SAVE, CF_TAKE_CLEAR, CF_PAT_SAVE, CF_CHAIN_SAVE, CF_CHAIN_PLAY };
static struct { uint8_t what, slot; uint32_t until; } cfm;
static int cfm_waiting(void) { return cfm.what != CF_NONE && (int32_t)(cfm.until - fm1_ms) > 0; }
static int confirmed(uint32_t what, uint32_t slot)   /* 1: go ahead (asked already); 0: this press only asks */
{
    if (cfm.what == what && cfm.slot == slot && (int32_t)(cfm.until - fm1_ms) > 0) { cfm.what = CF_NONE; return 1; }
    cfm.what = (uint8_t)what; cfm.slot = (uint8_t)slot; cfm.until = fm1_ms + 3000u;
    return 0;
}
static void tk_set_state(uint32_t s)
{
    if (tk.state != s) out16(RP_TAKE_STATE, s);
    tk.state = (uint8_t)s;
    dirty = BANDS_ALL;
    TK_LOG("%6u ms  take %s, %u events, %u ms, layer %u\n", fm1_ms, TS_NAME[s], tk.n, tk.len, tk.top);
}

static void tk_note_out(int on, uint32_t n, uint32_t v) { midi_send(on ? 0x90u : 0x80u, n, on ? v : 0u); }

static void tk_release(void)                    /* the notes playback holds: off */
{
    uint32_t n;
    for (n = 0; n < 128u; n++)
        if (BIT_GET(tk.pb_held, n)) { BIT_CLR(tk.pb_held, n); note_off(n); tk_note_out(0, n, 0); }
}

static void tk_restore(void)                    /* a pass starts: the take's patch again, if the take changes it */
{
    if (!tk.params) return;
    unpack(&cur, tk.snap);
    cur_slot = tk.snap_slot;
    edited = tk.snap_edited;
    bend14 = 0;
    set_patch_live();
    dirty = BANDS_ALL;
}

static void tk_apply(const tev_t *e)            /* playback: one event, through the same paths as the panel */
{
    TK_LOG("%6u ms  take ev %u %u %u\n", fm1_ms, e->type, e->a, e->b);
    switch (e->type) {
    case TK_ON: note_on(e->a, e->b); BIT_SET(tk.pb_held, e->a); tk_note_out(1, e->a, e->b); break;
    case TK_OFF:
        if (BIT_GET(tk.pb_held, e->a)) { BIT_CLR(tk.pb_held, e->a); note_off(e->a); tk_note_out(0, e->a, 0); }
        break;
    case TK_SLOT: load_slot(e->a); dirty = BANDS_ALL; break;
    case TK_CC:
        if (e->a == 1u) mod8 = (e->b * 8u + 63u) / 127u;
        else if (e->a == 64u) set_sustain(e->b >= 64u);
        else cc_patch(e->a, e->b);
        break;
    case TK_BEND: bend14 = (int32_t)(e->a | (uint32_t)e->b << 7) - 8192; break;
    case TK_KNOB: {
        uint32_t pg = e->a >> 2, k = e->a & 3u, tc = tune_ch, dp = draw_pos;
        if (pg >= PG_GLO) break;
        tune_ch = tk.ctx & 3u;
        draw_pos = (uint32_t)(tk.ctx >> 2) & 31u;
        knob_set(pg, k, (int32_t)e->b + KNOB[pg][k].lo);
        tune_ch = tc;
        draw_pos = dp;
        dirty = BANDS_ALL;
        break;
    }
    case TK_CTX: tk.ctx = e->a; break;
    }
}

static void tk_full(void);
static void tk_run(void);
static int chain_next(void);

static void tk_put(uint32_t t, uint32_t type, uint32_t a, uint32_t b)   /* in time order; already "played" */
{
    uint32_t i = tk.n;
    while (i > 0u && tk_ev[i - 1u].t > t) { tk_ev[i] = tk_ev[i - 1u]; i--; }   /* (the later ones up one) */
    tk_ev[i].t = t; tk_ev[i].type = (uint8_t)type; tk_ev[i].a = (uint8_t)a; tk_ev[i].b = (uint8_t)b;
    tk_ev[i].layer = (uint8_t)tk.top;
    tk.n++;
    if (i <= tk.ip && (tk.state == TS_DUB || tk.state == TS_PLAY)) tk.ip++;
    if (type >= TK_SLOT) tk.params = 1;
}

static void tk_close_held(uint32_t t)           /* the live notes still down: off at t, in the take */
{
    uint32_t n;
    for (n = 0; n < 128u; n++)
        if (BIT_GET(tk.live_held, n)) { BIT_CLR(tk.live_held, n); tk_put(t, TK_OFF, n, 0); }
    tk.live_n = 0;
}

static void tk_start_play(void)
{
    if (!tk.n) { tk_set_state(TS_STOP); return; }
    tk.pass = fm1_ms;
    tk.ip = 0;
    tk.ctx = 0;
    tk_restore();
    tk_set_state(TS_PLAY);
    tk_run();                                   /* (what is at 0 plays now, not a loop later) */
}

static void tk_stop(void) { tk_release(); tk.ip = 0; tk_set_state(TS_STOP); }

static void tk_end_rec(int play)                /* close the take: its length is now */
{
    tk.len = fm1_ms - tk.t0;
    if (!tk.len) tk.len = 1;
    tk.unsaved = 1;
    tk_close_held(tk.len);
    if (play) tk_start_play();
    else tk_stop();
}

static void tk_end_dub(int play)
{
    uint32_t pos = fm1_ms - tk.pass;
    tk_close_held(pos < tk.len ? pos : tk.len);
    tk.unsaved = 1;
    tk_set_state(TS_PLAY);
    if (!play) tk_stop();
}

static void tk_full(void)
{
    TK_LOG("%6u ms  take full\n", fm1_ms);
    if (tk.state == TS_REC) tk_end_rec(0);
    else if (tk.state == TS_DUB) tk_end_dub(1);
    tk_say("TAKE FULL");
}

/* live input: the panel and MIDI in call this before they act (playback does not) */
static void tk_in(uint32_t type, uint32_t a, uint32_t b)
{
    uint32_t t;
    if (tk.state == TS_ARMED) {
        if (type != TK_ON) return;              /* (before the first note: in the patch it starts with) */
        tk.n = tk.len = tk.ip = tk.top = 0;
        tk.params = 0;
        tk.ctx = 0;
        tk.t0 = fm1_ms;
        pack(&cur, tk.snap);
        tk.snap_slot = (uint8_t)cur_slot;
        tk.snap_edited = (uint8_t)edited;
        memset(tk.live_held, 0, sizeof tk.live_held);
        tk.live_n = 0;
        tk_set_state(TS_REC);
    }
    if (tk.state == TS_REC) t = fm1_ms - tk.t0;
    else if (tk.state == TS_DUB) { t = fm1_ms - tk.pass; if (t >= tk.len) t = tk.len - 1u; }
    else return;
    if (type == TK_OFF) {
        if (!BIT_GET(tk.live_held, a)) return;  /* (down before the take: not in it) */
        BIT_CLR(tk.live_held, a);
        tk.live_n--;
    } else if (tk.n + tk.live_n + 2u > TAKE_MAX) { tk_full(); return; }   /* (room kept for the closing offs) */
    if (type == TK_ON) {
        if (BIT_GET(tk.live_held, a)) { BIT_CLR(tk.live_held, a); tk.live_n--; tk_put(t, TK_OFF, a, 0); }
        BIT_SET(tk.live_held, a);
        tk.live_n++;
    }
    tk_put(t, type, a, b);
}

static void tk_in_knob(uint32_t pg, uint32_t k, int32_t v)
{
    if (pg >= PG_GLO || (pg == PG_DRAW && k == 0u)) return;
    if (pg == PG_TUNE || pg == PG_DRAW) tk_in(TK_CTX, tune_ch | draw_pos << 2, 0);
    tk_in(TK_KNOB, pg * 4u + k, (uint32_t)(v - KNOB[pg][k].lo));
}

static void tk_rec_button(void)
{
    switch (tk.state) {
    case TS_STOP: tk_set_state(TS_ARMED); break;
    case TS_ARMED: tk_set_state(TS_STOP); break;
    case TS_REC: tk_end_rec(1); break;
    case TS_PLAY:                               /* an overdub on the take looping, said loud: not a new take */
        tk.top++; tk.live_n = 0; memset(tk.live_held, 0, sizeof tk.live_held); tk_set_state(TS_DUB);
        tk_say("OVERDUB  HOLD REC: NEW");
        break;
    case TS_DUB: tk_end_dub(1); break;
    }
}

static void tk_drop_top(void)                   /* the last overdub layer's events go */
{
    uint32_t i, m = 0;
    tk.params = 0;
    for (i = 0; i < tk.n; i++)
        if (tk_ev[i].layer != tk.top) { tk_ev[m++] = tk_ev[i]; if (tk_ev[i].type >= TK_SLOT) tk.params = 1; }
    tk.n = m;
    if (tk.top) tk.top--;
}

static void tk_rec_new(void)                    /* REC held while a take loops: a new take instead of an overdub. The
                                                   layer just begun goes, playback stops, REC arms */
{
    if (tk.state == TS_DUB) { tk_end_dub(0); tk_drop_top(); }
    else if (tk.state == TS_PLAY) tk_stop();
    else return;
    tk_set_state(TS_ARMED);
    tk_say("NEW TAKE: ARMED");
    chirp(CH_RECORD);                           /* (heard: the REC hold took) */
}

static void tk_play_button(void)
{
    switch (tk.state) {
    case TS_STOP: tk_start_play(); break;
    case TS_ARMED: tk_set_state(TS_STOP); break;
    case TS_REC: tk_end_rec(0); break;
    case TS_PLAY: tk_stop(); break;
    case TS_DUB: tk_end_dub(0); break;
    }
}

static void tk_run(void)                        /* the main loop, each time round: what is due, and the wraps */
{
    uint32_t now = fm1_ms, pos;
    if (tk.state != TS_PLAY && tk.state != TS_DUB) return;
    if ((int32_t)(now - tk.pass) < 0) return;   /* (a chain's take, due when its pattern ends: not yet) */
    for (;;) {
        pos = now - tk.pass;
        while (tk.ip < tk.n && tk_ev[tk.ip].t <= pos) { tk_apply(&tk_ev[tk.ip]); tk.ip++; }
        if (pos < tk.len) return;
        tk_release();                           /* the end of the take */
        if (tk.state == TS_DUB) tk_close_held(tk.len);
        if (chain_on) {                         /* a chain: the take again, or the next step's, from this very ms */
            if (tk.state == TS_DUB) { tk_end_dub(1); tk.unsaved = 1; }
            if (!chain_next()) return;
            continue;
        }
        if (tk.once) { if (tk.state == TS_DUB) tk_end_dub(0); else tk_stop(); return; }
        tk.pass += tk.len;
        if (now - tk.pass >= tk.len) tk.pass = now;   /* (far behind, after a flash save: start again now) */
        tk.ip = 0;
        tk.ctx = 0;
        tk_restore();
    }
}

static void tk_drop_top(void);
static void tk_undo(void)                       /* the last overdub layer goes */
{
    uint32_t pos;
    if (tk.state == TS_REC || tk.state == TS_DUB || tk.state == TS_ARMED) return;
    if (!tk.top) { tk_say("NOTHING TO UNDO"); return; }
    tk_drop_top();
    tk_release();
    pos = fm1_ms - tk.pass;
    for (tk.ip = 0; tk.state == TS_PLAY && tk.ip < tk.n && tk_ev[tk.ip].t <= pos; tk.ip++)
        if (tk_ev[tk.ip].type == TK_CTX) tk.ctx = tk_ev[tk.ip].a;
    if (tk.state != TS_PLAY) tk.ip = 0;
    tk_say("UNDONE");
    TK_LOG("%6u ms  take undo: %u events, layer %u\n", fm1_ms, tk.n, tk.top);
}

/* ---- the take slots in flash: [header][words], a word an event: dt 14 bits (ms after the one before), type 3,
 * a 7, b 8; TK_WAIT words carry only time, for gaps over 16.383 s */
#define TAKE_MAGIC 0x54314247u                  /* "GB1T" */
#define TAKE_VER (1u | PATCH_BYTES << 8)
typedef struct { uint32_t magic, ver, len, nw, crc; uint8_t slot, edited, once, pad; uint8_t snap[PATCH_BYTES]; } take_head_t;
#define TAKE_WORDS ((TAKE_SLOT_LEN - sizeof(take_head_t)) / 4u)
static uint32_t tk_words[TAKE_WORDS] TK_POOL;

static uint32_t tk_encode(void)                 /* the words, or 0 when they do not fit */
{
    uint32_t i, nw = 0, prev = 0;
    for (i = 0; i < tk.n; i++) {
        const tev_t *e = &tk_ev[i];
        uint32_t dt = e->t - prev;
        while (dt > 16383u) { if (nw >= TAKE_WORDS) return 0; tk_words[nw++] = 16383u; dt -= 16383u; }
        if (nw >= TAKE_WORDS) return 0;
        tk_words[nw++] = dt | (uint32_t)e->type << 14 | (uint32_t)(e->a & 0x7Fu) << 17 | (uint32_t)e->b << 24;
        prev = e->t;
    }
    return nw;
}

static void tk_scan(void)                       /* which slots hold a take (a header with the magic) */
{
    uint32_t s;
    take_head_t h;
    tk.used = 0;
    for (s = 0; s < TAKE_SLOTS; s++)
        if (!store_read(TAKE_AT + s * TAKE_SLOT_LEN, &h, sizeof h) && h.magic == TAKE_MAGIC && h.ver == TAKE_VER)
            tk.used |= 1u << s;
}

static uint32_t tk_save(uint32_t s)             /* 0 kept; 4 erase failed; 5 write failed; 6 no take; 7 too long */
{
    take_head_t h;
    uint32_t nw, off, at = TAKE_AT + s * TAKE_SLOT_LEN;
    if (tk.state == TS_REC || tk.state == TS_DUB || tk.state == TS_ARMED) return 6;
    if (!tk.n) return 6;
    if (tk.state == TS_PLAY) tk_stop();         /* (the flash stalls the main loop: no half-played pass) */
    nw = tk_encode();
    if (!nw) return 7;
    memset(&h, 0, sizeof h);
    h.magic = TAKE_MAGIC; h.ver = TAKE_VER; h.len = tk.len; h.nw = nw; h.crc = crc(tk_words, nw * 4u);
    h.slot = tk.snap_slot; h.edited = tk.snap_edited; h.once = tk.once;
    memcpy(h.snap, tk.snap, PATCH_BYTES);
    for (off = 0; off < TAKE_SLOT_LEN; off += 0x1000u) {
        platform_poll();
        if (store_erase(at + off)) return 4;
    }
    if (store_write(at + sizeof h, tk_words, nw * 4u)) return 5;
    if (store_write(at, &h, sizeof h)) return 5;
    tk_scan();
    tk.unsaved = 0;
    TK_LOG("%6u ms  take saved to slot %u: %u events, %u words\n", fm1_ms, s + 1u, tk.n, nw);
    return 0;
}

static int tk_read(uint32_t s, int chain)       /* 0 loaded; -1 nothing whole there. chain: as the next step of a
                                                   chain plays (the state left as it is, playback not stopped) */
{
    take_head_t h;
    uint32_t i, n = 0, t = 0, at = TAKE_AT + s * TAKE_SLOT_LEN;
    if (s >= TAKE_SLOTS) return -1;
    if (store_read(at, &h, sizeof h) || h.magic != TAKE_MAGIC || h.ver != TAKE_VER || !h.nw || h.nw > TAKE_WORDS ||
        !h.len || store_read(at + sizeof h, tk_words, h.nw * 4u) || crc(tk_words, h.nw * 4u) != h.crc)
        return -1;
    if (tk.state == TS_PLAY && !chain) tk_stop();
    tk.params = 0;
    for (i = 0; i < h.nw; i++) {
        uint32_t w = tk_words[i], type = w >> 14 & 7u;
        t += w & 16383u;
        if (type == TK_WAIT) continue;
        if (n >= TAKE_MAX) return -1;
        tk_ev[n].t = t; tk_ev[n].type = (uint8_t)type; tk_ev[n].a = (uint8_t)(w >> 17 & 0x7Fu);
        tk_ev[n].b = (uint8_t)(w >> 24); tk_ev[n].layer = 0;
        if (type >= TK_SLOT) tk.params = 1;
        n++;
    }
    tk.n = n;
    tk.len = h.len > t ? h.len : t + 1u;
    tk.top = 0;
    tk.once = h.once ? 1u : 0u;
    tk.snap_slot = (uint8_t)(slot_used(h.slot) ? h.slot : cur_slot);
    tk.snap_edited = h.edited ? 1u : 0u;
    memcpy(tk.snap, h.snap, PATCH_BYTES);
    patch_sane(tk.snap);
    tk.ip = 0;
    tk.unsaved = 0;
    if (!chain) tk_set_state(TS_STOP);
    TK_LOG("%6u ms  take loaded from slot %u: %u events, %u ms\n", fm1_ms, s + 1u, tk.n, tk.len);
    return 0;
}
static int tk_load(uint32_t s) { return tk.state == TS_REC || tk.state == TS_DUB ? -1 : tk_read(s, 0); }

static uint32_t tk_clear(uint32_t s)            /* the slot's take gone from flash (the take in RAM stays) */
{
    uint32_t off;
    for (off = 0; off < TAKE_SLOT_LEN; off += 0x1000u) {
        platform_poll();
        if (store_erase(TAKE_AT + s * TAKE_SLOT_LEN + off)) return 4;
    }
    tk_scan();
    TK_LOG("%6u ms  take slot %u cleared\n", fm1_ms, s + 1u);
    return 0;
}

/* the TAKE page: SAVE stores (twice over a kept take), SEL loads, K4 (CLEAR) turned twice empties the slot */
static void tk_save_button(void)
{
    uint32_t s = tk.slot, r;
    if (tk.state == TS_REC || tk.state == TS_DUB || tk.state == TS_ARMED || !tk.n) {
        tk_say("NO TAKE TO SAVE"); report(RP_TAKE_EMPTY, 0); return;
    }
    if ((tk.used >> s & 1u) && !confirmed(CF_TAKE_SAVE, s)) {
        tk_sayn("OVERWRITE TAKE ", s + 1u, "? SAVE AGAIN", 3000u); report(RP_TAKE_ASK_SAVE, s + 1u); return;
    }
    r = tk_save(s);
    if (!r) { tk_sayn("TAKE ", s + 1u, " SAVED", 0); report(RP_TAKE_SAVED, s + 1u); }
    else { tk_say(r == 6u ? "NO TAKE TO SAVE" : r == 7u ? "TAKE TOO LONG" : "SAVE FAILED"); report(RP_TAKE_ERROR, s + 1u); }
}
static void tk_load_button(void)
{
    uint32_t s = tk.slot;
    cfm.what = CF_NONE;
    if (!tk_load(s)) { tk_sayn("TAKE ", s + 1u, " LOADED", 0); report(RP_TAKE_LOADED, s + 1u); }
    else if (tk.used >> s & 1u) { tk_sayn("TAKE ", s + 1u, " DAMAGED", 0); report(RP_TAKE_ERROR, s + 1u); }
    else { tk_sayn("SLOT ", s + 1u, " EMPTY", 0); report(RP_TAKE_EMPTY, s + 1u); }
}
static void tk_clear_knob(void)
{
    uint32_t s = tk.slot;
    if (!(tk.used >> s & 1u)) { tk_sayn("SLOT ", s + 1u, " EMPTY", 0); report(RP_TAKE_EMPTY, s + 1u); return; }
    if (!confirmed(CF_TAKE_CLEAR, s)) {
        tk_sayn("CLEAR TAKE ", s + 1u, "? TURN AGAIN", 3000u); report(RP_TAKE_ASK_CLEAR, s + 1u); return;
    }
    if (tk_clear(s)) { tk_say("CLEAR FAILED"); report(RP_TAKE_ERROR, s + 1u); }
    else { tk_sayn("SLOT ", s + 1u, " CLEARED", 0); report(RP_TAKE_CLEARED, s + 1u); }
}

static int32_t tk_knob_get(uint32_t k) { return k == 0u ? (int32_t)tk.slot + 1 : k == 1u ? (int32_t)tk.once : 0; }
static void tk_knob_set(uint32_t k, int32_t v)
{
    if (k == 0u) { tk.slot = (uint8_t)(v - 1); cfm.what = CF_NONE; }
    else if (k == 1u) tk.once = v != 0;
    else if (k == 3u && v) tk_clear_knob();     /* (CLEAR: either way; the knob reads 0 again) */
}

static void tk_init(void)
{
    memset(&tk, 0, sizeof tk);
    tk_scan();
}
