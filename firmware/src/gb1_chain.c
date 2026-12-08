/* SPDX-License-Identifier: GPL-3.0-only */
/* Copyright (C) 2026 Amy (DjRaptorG) and Rai */
/* CHAIN mode: the take slots played in a row, a song made of takes. Included by gb1.c after gb1_take.c (whose
 * player it drives) and the drawing helpers. js/chain.js is the same for the web synth; README.md "CHAIN mode" is
 * the manual.
 *
 * A chain is up to 16 steps; a step is a slot and how many times it plays (1..16). Since 0.3.1 the slot is a take
 * (T1..T8, codes 0..7), a STEP pattern (P1..P8, codes 8..15) or one of the demo song's patterns (D1..D8, codes
 * 16..23, gb1_demo.h): "chain your loops into a song". PLAY plays step 1 that many passes (a pass of a pattern is
 * its whole length), then step 2, and so on; then from step 1 again (LOOP) or it stops (ONCE). Each take plays with
 * its own patch, as the recorder plays it; its own LOOP / ONCE does not count here. A demo step sets the demo patch;
 * your patterns play with the patch playing. The next take starts at the very millisecond the last one ends (the
 * recorder's clock moves on by the take's length, not by when the main loop got there), so steps neither drift nor
 * gap nor overlap: the old take's notes end, then the new one's begin. Pattern to pattern is exact to the sample:
 * the next pattern's step 1 is the sample after the last one's last step, at the next pattern's tempo (STEP's
 * clock, gb1_step.c, keeps its grid while the tempo stays). A step whose slot holds nothing is skipped, with a low
 * buzz.
 *
 *   CHAIN page   K1 the cursor (a step), K2 its take slot, K3 its repeats, K4 the chain's length. SEL inserts a step
 *                after the cursor (a copy of it), REC deletes the cursor's step, ALGORITHM switches LOOP / ONCE,
 *                PRESETS picks the chain slot (1..4: it loads at once), SAVE keeps the chain in that slot
 *   PLAY         starts and stops the chain (in CHAIN mode)
 *
 * Live, while it plays (for performing; the stored chain never changes): K1 on the CHAIN page, or SEQ held + K1
 * on any page, queues the step to play next ("NEXT 5", a tick a detent; the step that comes next anyway clears
 * it). The jump waits for the end of the take's pass (JUMP AT PASS, the default: its other repeats are skipped) or
 * of the step's last repeat (JUMP AT STEP): K4 while playing. SEL jumps now: the hanging notes end and the queued
 * step (else the next) starts at once. Then the chain goes on in its stored order from there.
 *
 * Until a chain is edited or loaded, it is every take slot that holds a take, in order, once each. PRESETS past
 * chain 4 is DEMO: the demo song, read-only (SAVE refuses; it lives in flash as const, never in your slots).
 * Flash: 4 chains of 4 KiB at CHAIN_AT, the magic written last, with a CRC; a damaged one is never loaded. Version 1
 * (0.3's) holds takes only and loads as it is; a chain with patterns is written as version 2, one of takes only
 * still as version 1. */

#define CHAIN_MAX 16u
#define CHAIN_SLOTS 4u
#define CHAIN_SLOT_LEN 0x1000u
#define CHAIN_MAGIC 0x43314247u                 /* "GB1C" */
#define CHAIN_VER 2u                            /* 1: takes only (0.3); 2: patterns and demo patterns too */
#define CHAIN_CODES 24u                         /* slot codes: 0..7 T1..T8, 8..15 P1..P8, 16..23 D1..D8 */
#define CHAIN_DEMO CHAIN_SLOTS                  /* chn.bank: the demo song */
enum { CK_TAKE, CK_PAT, CK_DEMO };              /* a slot code >> 3 */
enum { RP_CHAIN_QUEUE = 0x08, RP_CHAIN_JUMP,   /* 0x08 the step queued (0: none), 0x09 the step jumped to */
       RP_CHAIN_STATE = 0x0C, RP_CHAIN_STEP, RP_CHAIN_SKIP, RP_CHAIN_SAVED, RP_CHAIN_LOADED, RP_CHAIN_EMPTY,
       RP_CHAIN_ASK_SAVE, RP_CHAIN_ERROR };     /* channel 16 CCs 0x0C..0x13 (README.md "Confirmations") */
typedef struct { uint32_t magic; uint8_t ver, n, once, quant; uint8_t slot[CHAIN_MAX], rep[CHAIN_MAX]; uint32_t crc; } chain_t;
static chain_t chn_c;                           /* the chain (magic and crc only in flash) */
static struct {
    uint8_t cur, pass, cursor, bank, custom, used, next;   /* next: the step queued live, CHAIN_MAX: none */
    uint8_t kind, demo_patch;                   /* the step playing: CK_*; the demo patch was set by this chain */
} chn;
enum { Q_PASS, Q_STEP };                        /* chn_c.quant: a queued jump at the end of the pass, or of the step */

static uint32_t chn_crc(const chain_t *c) { return crc(&c->ver, (uint32_t)(sizeof *c - 8u)); }   /* ver .. rep */

static void chn_default(void)                   /* every slot with a take, in order, once each */
{
    uint32_t s;
    memset(&chn_c, 0, sizeof chn_c);
    chn_c.ver = 1;
    for (s = 0; s < TAKE_SLOTS; s++)
        if (tk.used >> s & 1u) { chn_c.slot[chn_c.n] = (uint8_t)s; chn_c.rep[chn_c.n] = 1; chn_c.n++; }
    if (!chn_c.n) { chn_c.n = 1; chn_c.rep[0] = 1; }
    chn.custom = 0;
    if (chn.cursor >= chn_c.n) chn.cursor = 0;
}

static int chn_sane(const chain_t *c)
{
    uint32_t i, codes = c->ver == 1u ? TAKE_SLOTS : c->ver == 2u ? CHAIN_CODES : 0u;
    if (c->magic != CHAIN_MAGIC || !codes || c->n < 1u || c->n > CHAIN_MAX || c->once > 1u || c->quant > 1u) return 0;
    for (i = 0; i < CHAIN_MAX; i++) if (c->slot[i] >= codes || c->rep[i] < 1u || c->rep[i] > 16u) return 0;
    return c->crc == chn_crc(c);
}

static void chn_scan(void)
{
    uint32_t b;
    chain_t c;
    chn.used = 0;
    for (b = 0; b < CHAIN_SLOTS; b++)
        if (!store_read(CHAIN_AT + b * CHAIN_SLOT_LEN, &c, sizeof c) && chn_sane(&c)) chn.used |= (uint8_t)(1u << b);
}

static uint32_t chn_save(uint32_t b)            /* 0 kept; 4 erase failed; 5 write failed */
{
    uint32_t at = CHAIN_AT + b * CHAIN_SLOT_LEN, m = CHAIN_MAGIC, i;
    for (i = chn_c.n; i < CHAIN_MAX; i++) { chn_c.slot[i] = 0; chn_c.rep[i] = 1; }
    chn_c.ver = 1;                              /* (takes only: as 0.3 wrote it, so 0.3 reads it) */
    for (i = 0; i < chn_c.n; i++) if (chn_c.slot[i] >= TAKE_SLOTS) chn_c.ver = CHAIN_VER;
    chn_c.crc = chn_crc(&chn_c);
    platform_poll();
    if (store_erase(at)) return 4;
    if (store_write(at + 4u, &chn_c.ver, sizeof chn_c - 4u)) return 5;
    if (store_write(at, &m, 4)) return 5;       /* (the magic last: a save cut short is no chain) */
    chn_scan();
    chn.custom = 1;
    return 0;
}

static int chn_load(uint32_t b)                 /* 0 loaded; -1 nothing whole there */
{
    chain_t c;
    if (b == CHAIN_DEMO) {                      /* the demo song (its bytes are a chain frame too) */
        memcpy(&c, DEMO_CHAIN, sizeof c);
        if (!chn_sane(&c)) return -1;
        chn_c = c; chn.custom = 1;
        if (chn.cursor >= chn_c.n) chn.cursor = 0;
        return 0;
    }
    if (b >= CHAIN_SLOTS || store_read(CHAIN_AT + b * CHAIN_SLOT_LEN, &c, sizeof c) || !chn_sane(&c)) return -1;
    chn_c = c;
    chn.custom = 1;
    if (chn.cursor >= chn_c.n) chn.cursor = 0;
    return 0;
}

/* ---- playing */
static int chn_try(uint32_t code)               /* the slot's take (into the player) or pattern (into cpat) ready: 1;
                                                   0 nothing whole there */
{
    uint32_t s = code & 7u;
    if (code >> 3 == CK_TAKE) { if (tk_read(s, 1)) return 0; chn.kind = CK_TAKE; return 1; }
    if (code >> 3 == CK_PAT) {
        if (store_read(PAT_AT + s * PAT_SLOT_LEN, pat_io, PAT_BYTES) || !pat_ok(pat_io)) return 0;
        memcpy(cpat, pat_io, PAT_BYTES);
        chn.kind = CK_PAT;
        return 1;
    }
    if (s >= DEMO_N) return 0;
    memcpy(cpat, DEMO_PAT[s], PAT_BYTES);
    chn.kind = CK_DEMO;
    return 1;
}

static int chn_enter(uint32_t i)                /* step i ready to play, or the next one that has something (each empty
                                                   one buzzed); 0 none at all */
{
    uint32_t k;
    for (k = 0; k < chn_c.n; k++, i++) {
        if (i >= chn_c.n) { if (chn_c.once) return 0; i = 0; }
        if (chn_try(chn_c.slot[i])) { chn.cur = (uint8_t)i; chn.pass = 0; report(RP_CHAIN_STEP, i + 1u); return 1; }
        report(RP_CHAIN_SKIP, chn_c.slot[i] + 1u);
        chirp(CH_EMPTY);
    }
    return 0;
}

static uint32_t chn_pass_end(void)              /* a pass ended: 0 the chain stops, 1 the step again, 2 a step entered */
{
    uint32_t i;
    ++chn.pass;
    if (chn.next < chn_c.n && (chn_c.quant == Q_PASS || chn.pass >= chn_c.rep[chn.cur])) {   /* a queued jump, due */
        i = chn.next;
        chn.next = CHAIN_MAX;
        if (!chn_enter(i)) return 0;
        report(RP_CHAIN_JUMP, chn.cur + 1u);
        return 2;
    }
    if (chn.pass < chn_c.rep[chn.cur]) return 1;
    i = chn.cur + 1u;                           /* this step done: the next */
    if (i >= chn_c.n && chn_c.once) return 0;
    return chn_enter(i >= chn_c.n ? 0 : i) ? 2u : 0u;
}

static void chn_take_go(uint32_t pass_ms)       /* the step's take, from pass_ms, with its own patch */
{
    tk.pass = pass_ms;
    tk.ip = 0;
    tk.ctx = 0;
    { uint8_t keep = tk.params; tk.params = 1; tk_restore(); tk.params = keep; }
    chn.demo_patch = 0;
    if (tk.state != TS_PLAY) tk_set_state(TS_PLAY);
    dirty = BANDS_ALL;
}

static void chn_pat_ready(void)                 /* the step's pattern (in cpat) is the one the clock plays */
{
    if (chn.kind == CK_DEMO && !chn.demo_patch) { demo_patch_set(); chn.demo_patch = 1; }
    sqp = cpat;
    sq.chain = 1;
    sq_lanes_refresh();
    dirty = BANDS_ALL;
}

static void chn_pat_go(uint32_t at)             /* the step's pattern from sample `at` (the take, if one played, stops) */
{
    if (tk.state == TS_PLAY) { tk_release(); tk.ip = 0; tk_set_state(TS_STOP); }
    if (sq.playing && !sq.chain) sq_stop();     /* (STEP's own pattern: the chain's plays now) */
    chn_pat_ready();
    sq_start_at(at);
}

static void chn_pat_off(void)                   /* the chain plays no pattern now: STEP's own again, for editing */
{
    sq.chain = 0;
    sqp = pat;
    sq_auth = 0;
    sq_lanes_refresh();
    set_patch_live();
}

static void chain_stop(void)
{
    if (!chain_on) return;
    chain_on = 0;
    chn.next = CHAIN_MAX;
    if (sq.chain) { if (sq.playing) sq_stop(); chn_pat_off(); }
    tk_stop();
    report(RP_CHAIN_STATE, 0);
    dirty = BANDS_ALL;
}

static int chain_pat_end(uint32_t at)           /* sq_fire, at a chain pattern's pass end (sample `at`): 1 the patterns
                                                   play on (cpat may be the next one now), 0 they stop here */
{
    uint32_t k = chn_pass_end();
    int32_t d;
    if (k == 1u) return 1;
    if (k == 2u && chn.kind != CK_TAKE) { chn_pat_ready(); return 1; }
    sq_cut(at);                                 /* (the lanes end at `at`; what follows is queued after it) */
    if (!clock_off) sq_midi(at, 0xFC, 0, 0);
    chn_pat_off();
    if (!k) {                                   /* ONCE, run out */
        chain_on = 0;
        chn.next = CHAIN_MAX;
        report(RP_CHAIN_STATE, 0);
        dirty = BANDS_ALL;
        return 0;
    }
    d = (int32_t)(at - smp_now);                /* a take next: it starts at the ms `at` is */
    chn_take_go(fm1_ms + (d > 0 ? ((uint32_t)d * 1000u + FS / 2u) / FS : 0u));
    TK_LOG("%6u ms  chain step %u (slot %u) take from %u\n", fm1_ms, chn.cur + 1u, chn_c.slot[chn.cur] + 1u, tk.pass);
    return 0;
}

static int chain_next(void)                     /* tk_run, at a take's end: 1 the next pass is set up, 0 stopped (or a
                                                   pattern plays next) */
{
    uint32_t end = tk.pass + tk.len, k = chn_pass_end();
    if (!k) { chain_stop(); return 0; }
    if (chn.kind != CK_TAKE) { chn_pat_go(smp_now); return 0; }   /* (a pattern: from now, the take having ended) */
    tk.pass = end;                              /* (seamless: from the ms the last pass ended) */
    if (fm1_ms - tk.pass >= tk.len) tk.pass = fm1_ms;   /* (far behind, after a flash stall: from now) */
    tk.ip = 0;
    tk.ctx = 0;
    { uint8_t keep = tk.params; tk.params = 1; tk_restore(); tk.params = keep; }   /* (each take its own patch) */
    chn.demo_patch = 0;
    dirty = BANDS_ALL;
    TK_LOG("%6u ms  chain step %u (slot %u) pass %u at %u\n", fm1_ms, chn.cur + 1u, chn_c.slot[chn.cur] + 1u, chn.pass + 1u, tk.pass);
    return 1;
}

static void chain_start(void)
{
    if (tk.state == TS_REC || tk.state == TS_DUB || tk.state == TS_ARMED) { tk_say("RECORDING: STOP IT FIRST"); chirp(CH_ERROR); return; }
    if (tk.unsaved && tk.n && !confirmed(CF_CHAIN_PLAY, 0)) {   /* (the chain replaces the take in RAM) */
        tk_say("TAKE NOT SAVED! PLAY AGAIN TO DROP IT");
        report(RP_TAKE_ASK_SAVE, 0);
        return;
    }
    if (!chn.custom) chn_default();
    if (tk.state == TS_PLAY) tk_stop();
    chn.demo_patch = 0;
    if (!chn_enter(0)) { tk_say("NO TAKES TO CHAIN"); chirp(CH_EMPTY); report(RP_CHAIN_STATE, 0); return; }
    chain_on = 1;
    report(RP_CHAIN_STATE, 1);
    if (chn.kind != CK_TAKE) { chn_pat_go(smp_now + 256u); return; }
    tk.pass = fm1_ms;
    tk.ip = 0;
    tk.ctx = 0;
    { uint8_t keep = tk.params; tk.params = 1; tk_restore(); tk.params = keep; }
    tk_set_state(TS_PLAY);
    tk_run();
}

static void chain_play_button(void) { if (chain_on) chain_stop(); else chain_start(); }

static uint32_t chn_natural(void)               /* the step that plays next anyway: this one while it has repeats left
                                                   (and jumps wait for the pass), else the one after it */
{
    if (chn_c.quant == Q_PASS && chn.pass + 1u < chn_c.rep[chn.cur]) return chn.cur;
    return chn.cur + 1u >= chn_c.n ? 0u : chn.cur + 1u;
}
static void chn_queue(int32_t d)                /* K1 while playing (or SEQ + K1): the next step, a detent at a time */
{
    uint32_t n = chn_c.n, q = chn.next < n ? chn.next : chn_natural();
    q = (uint32_t)(((int32_t)q + d % (int32_t)n + (int32_t)n) % (int32_t)n);
    chn.next = (uint8_t)(q == chn_natural() ? CHAIN_MAX : q);   /* (the step coming anyway: no queue) */
    chirp(CH_TICK);
    if (chn.next < n) tk_sayn("NEXT: ", q + 1u, "", 0); else tk_sayn("NEXT: ", q + 1u, " (IN ORDER)", 0);
    report(RP_CHAIN_QUEUE, chn.next < n ? q + 1u : 0u);
    dirty = BANDS_ALL;
}
static void chn_queue_to(uint32_t i)            /* SEQ held + a key: step i next */
{
    if (i >= chn_c.n) { tk_sayn("NO STEP ", i + 1u, "", 0); chirp(CH_EMPTY); return; }
    chn.next = (uint8_t)(i == chn_natural() ? CHAIN_MAX : i);
    chirp(CH_TICK);
    tk_sayn("NEXT: ", i + 1u, chn.next < chn_c.n ? "" : " (IN ORDER)", 0);
    report(RP_CHAIN_QUEUE, chn.next < chn_c.n ? i + 1u : 0u);
    dirty = BANDS_ALL;
}
static void seq_key(uint32_t i)                 /* SEQ held + white key i+1: a chain playing queues step i+1, else
                                                   the take slot i+1 is picked (as SEQ + K1) */
{
    if (chain_on) { chn_queue_to(i); return; }
    tk.slot = (uint8_t)i;
    cfm.what = CF_NONE;
    chirp(CH_TICK);
    tk_sayn("TAKE SLOT ", i + 1u, tk.used >> i & 1u ? " (KEPT)" : " (EMPTY)", 0);
}

static void chn_jump_now(void)                  /* SEL while playing: the queued step (else the next) from now */
{
    uint32_t i = chn.next < chn_c.n ? chn.next : chn_natural();
    chn.next = CHAIN_MAX;
    tk_release();                               /* (the hanging notes end first) */
    if (sq.chain && sq.playing) sq_cut(smp_now);
    if (!chn_enter(i)) { chain_stop(); return; }
    report(RP_CHAIN_JUMP, chn.cur + 1u);
    if (chn.kind != CK_TAKE) { chn_pat_go(smp_now); return; }
    if (sq.chain) chn_pat_off();
    chn_take_go(fm1_ms);
    tk_run();
}

/* ---- editing */
static void chn_edit(void) { chn.custom = 1; dirty = BANDS_ALL; }
static void chn_insert(void)                    /* SEL: a copy of the cursor's step after it */
{
    uint32_t i;
    if (chn_c.n >= CHAIN_MAX) { tk_say("CHAIN FULL: 16 STEPS"); chirp(CH_ERROR); return; }
    for (i = chn_c.n; i > chn.cursor + 1u; i--) { chn_c.slot[i] = chn_c.slot[i - 1u]; chn_c.rep[i] = chn_c.rep[i - 1u]; }
    chn_c.slot[chn.cursor + 1u] = chn_c.slot[chn.cursor];
    chn_c.rep[chn.cursor + 1u] = chn_c.rep[chn.cursor];
    chn_c.n++;
    chn.cursor++;
    chn_edit();
    tk_sayn("STEP ", chn.cursor + 1u, " ADDED", 0);
    chirp(CH_SAVED);
}
static void chn_delete(void)                    /* REC (in CHAIN mode): the cursor's step goes */
{
    uint32_t i, was = chn.cursor;
    if (chn_c.n <= 1u) { tk_say("LAST STEP STAYS"); chirp(CH_ERROR); return; }
    if (chain_on) { tk_say("STOP THE CHAIN FIRST"); chirp(CH_ERROR); return; }
    for (i = chn.cursor; i + 1u < chn_c.n; i++) { chn_c.slot[i] = chn_c.slot[i + 1u]; chn_c.rep[i] = chn_c.rep[i + 1u]; }
    chn_c.n--;
    if (chn.cursor >= chn_c.n) chn.cursor = (uint8_t)(chn_c.n - 1u);
    chn_edit();
    tk_sayn("STEP ", was + 1u, " DELETED", 0);
    chirp(CH_CLEARED);
}
static void chn_save_button(void)
{
    uint32_t b = chn.bank;
    if (b == CHAIN_DEMO) { tk_say("DEMO SONG IS READ-ONLY: PRESETS TO 1-4"); report(RP_CHAIN_ERROR, b + 1u); chirp(CH_ERROR); return; }
    if ((chn.used >> b & 1u) && !confirmed(CF_CHAIN_SAVE, b)) {
        tk_sayn("OVERWRITE CHAIN ", b + 1u, "? SAVE AGAIN", 3000u); report(RP_CHAIN_ASK_SAVE, b + 1u); return;
    }
    if (chn_save(b)) { tk_say("SAVE FAILED"); report(RP_CHAIN_ERROR, b + 1u); chirp(CH_ERROR); }
    else { tk_sayn("CHAIN ", b + 1u, " SAVED", 0); report(RP_CHAIN_SAVED, b + 1u); chirp(CH_SAVED); }
}
static void chn_bank(int32_t d)                 /* PRESETS on CHAIN: the chain slot (1..4, then DEMO), loaded at once */
{
    uint32_t b = (chn.bank + (d > 0 ? 1u : CHAIN_SLOTS)) % (CHAIN_SLOTS + 1u);
    chn.bank = (uint8_t)b;
    cfm.what = CF_NONE;
    if (chain_on) chain_stop();
    if (b == CHAIN_DEMO && !chn_load(b)) { tk_say("DEMO SONG: PLAY"); report(RP_CHAIN_LOADED, b + 1u); chirp(CH_LOADED); }
    else if (!chn_load(b)) { tk_sayn("CHAIN ", b + 1u, " LOADED", 0); report(RP_CHAIN_LOADED, b + 1u); chirp(CH_LOADED); }
    else if (chn.used >> b & 1u) { chn_default(); tk_sayn("CHAIN ", b + 1u, " DAMAGED", 0); report(RP_CHAIN_ERROR, b + 1u); chirp(CH_ERROR); }
    else { chn_default(); tk_sayn("CHAIN ", b + 1u, " EMPTY: ALL TAKES", 0); report(RP_CHAIN_EMPTY, b + 1u); chirp(CH_EMPTY); }
}
static void chn_loop_toggle(void)
{
    chn_c.once = !chn_c.once;
    chn_edit();
    tk_say(chn_c.once ? "CHAIN ONCE" : "CHAIN LOOP");
}

static int32_t chn_knob_get(uint32_t k)
{
    if (chain_on && k == 0u) return (int32_t)(chn.next < chn_c.n ? chn.next : chn_natural()) + 1;
    if (chain_on && k == 3u) return chn_c.quant + 1;
    switch (k) {
    case 0: return (int32_t)chn.cursor + 1;
    case 1: return (int32_t)chn_c.slot[chn.cursor] + 1;
    case 2: return chn_c.rep[chn.cursor];
    default: return chn_c.n;
    }
}
static void chn_knob_set(uint32_t k, int32_t v)
{
    uint32_t i;
    if (chain_on && k == 0u) return;            /* (the knob loop queues instead: chn_queue) */
    if (chain_on && k == 3u) { chn_c.quant = v >= 2 ? Q_STEP : Q_PASS; chn_edit(); tk_say(chn_c.quant ? "JUMP AT STEP END" : "JUMP AT PASS END"); return; }
    switch (k) {
    case 0: chn.cursor = (uint8_t)((uint32_t)v > chn_c.n ? chn_c.n - 1u : (uint32_t)v - 1u); dirty = BANDS_ALL; return;
    case 1: chn_c.slot[chn.cursor] = (uint8_t)(v - 1); break;
    case 2: chn_c.rep[chn.cursor] = (uint8_t)v; break;
    default:                                    /* new steps: the slot after the last step's (of its kind), once */
        if (chain_on && (uint32_t)v <= chn.cur) return;
        for (i = chn_c.n; i < (uint32_t)v; i++) {
            uint32_t c = chn_c.slot[i - 1u];
            chn_c.slot[i] = (uint8_t)((c & ~7u) | ((c + 1u) & 7u));
            chn_c.rep[i] = 1;
        }
        chn_c.n = (uint8_t)v;
        if (chn.cursor >= chn_c.n) chn.cursor = (uint8_t)(chn_c.n - 1u);
        break;
    }
    chn_edit();
}

static void chain_init(void)
{
    memset(&chn, 0, sizeof chn);
    chn.next = CHAIN_MAX;
    chain_on = 0;
    chn_scan();
    if (chn_load(0)) chn_default();
}

/* ---- the screen */
static void draw_chain(void)                    /* the chain's slot, state, where it is, and its steps */
{
    char s[32], *p;
    uint32_t i;
    if (chn.bank == CHAIN_DEMO) put_str(s, "DEMO SONG");
    else put_int(put_str(s, "CHAIN "), (int32_t)chn.bank + 1, 0);
    cv_text(6, 26, &FONT_L, s, G_PALE);
    if (chain_on && chn.next < chn_c.n) {       /* the step queued live, big */
        put_int(put_str(s, "NEXT "), (int32_t)chn.next + 1, 0);
        cv_text(234 - text_w(&FONT_L, s), 26, &FONT_L, s, G_WARN);
    } else {
        p = put_str(s, chn_c.once ? "ONCE " : "LOOP ");
        put_str(p, chn_c.quant ? "AT STEP" : "AT PASS");
        text_r(234, 26, s, G_MID);
        text_r(234, 42, chn.bank == CHAIN_DEMO ? "READ-ONLY" : chn.custom ? (chn.used >> chn.bank & 1u ? "SAVED" : "EDITED") : "ALL TAKES", G_DIM);
    }
    if (chain_on) {
        uint32_t c = chn_c.slot[chn.cur];
        p = put_int(put_str(s, "STEP "), (int32_t)chn.cur + 1, 0);
        *p++ = ' '; *p++ = "TPD"[c >> 3]; p = put_int(p, (int32_t)(c & 7u) + 1, 0);
        p = put_int(put_str(p, " PASS "), (int32_t)chn.pass + 1, 0);
        p = put_int(put_str(p, "/"), chn_c.rep[chn.cur], 0);
        p = put_str(p, " ");
        if (c >> 3 == CK_TAKE) put_secs(p, fm1_ms - tk.pass < tk.len ? fm1_ms - tk.pass : tk.len);
        else put_int(put_str(p, "S"), (int32_t)sq.head + 1, 0);
        cv_text(6, 62, &FONT_S, s, G_LITE);
    } else cv_text(6, 62, &FONT_S, "PLAY: START  SEL ADD  REC DEL", G_DIM);
    for (i = 0; i < CHAIN_MAX; i++) {           /* the steps: T1 / P1 / D1, a bar for the repeats; framed = the cursor,
                                                   bright = playing, dim = nothing there */
        int32_t x = 6 + 29 * (int32_t)(i % 8u), y = 84 + 30 * (int32_t)(i / 8u);
        uint32_t c = chn_c.slot[i], has = c >> 3 == CK_TAKE ? tk.used >> c & 1u : c >> 3 == CK_PAT ? sq.used >> (c & 7u) & 1u : 1u;
        uint16_t bg = i >= chn_c.n ? G_BG : chain_on && i == chn.cur ? G_LITE : has ? G_BOX : G_SEL;
        if (i >= chn_c.n) continue;
        if (i == chn.cursor) cv_rect(x - 2, y - 2, 30, 28, G_PALE);
        cv_rect(x, y, 26, 24, bg);
        s[0] = "TPD"[c >> 3]; put_int(s + 1, (int32_t)(c & 7u) + 1, 0);
        text_c(x, 26, y + 2, s, chain_on && i == chn.cur ? G_BG : has ? G_PALE : G_DIM);
        if (chn_c.rep[i] > 1u) cv_rect(x + 1, y + 20, 1 + (int32_t)(chn_c.rep[i] * 24u / 16u), 2, chain_on && i == chn.cur ? G_BG : G_MID);
    }
}
