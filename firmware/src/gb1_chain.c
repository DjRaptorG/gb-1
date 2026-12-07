/* SPDX-License-Identifier: GPL-3.0-only */
/* Copyright (C) 2026 Amy (DjRaptorG) and Rai */
/* CHAIN mode: the take slots played in a row, a song made of takes. Included by gb1.c after gb1_take.c (whose
 * player it drives) and the drawing helpers. js/chain.js is the same for the web synth; README.md "CHAIN mode" is
 * the manual.
 *
 * A chain is up to 16 steps; a step is a take slot (1..8) and how many times it plays (1..16). PLAY plays step
 * 1's take that many passes, then step 2's, and so on; then from step 1 again (LOOP) or it stops (ONCE). Each take
 * plays with its own patch, as the recorder plays it; its own LOOP / ONCE does not count here. The next take
 * starts at the very millisecond the last one ends (the recorder's clock moves on by the take's length, not by when
 * the main loop got there), so steps neither drift nor gap nor overlap: the old take's notes end, then the new
 * one's begin. A step whose slot holds no take is skipped, with a low buzz.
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
 * Until a chain is edited or loaded, it is every take slot that holds a take, in order, once each.
 * Flash: 4 chains of 4 KiB at CHAIN_AT, the magic written last, with a CRC; a damaged one is never loaded. */

#define CHAIN_MAX 16u
#define CHAIN_SLOTS 4u
#define CHAIN_SLOT_LEN 0x1000u
#define CHAIN_MAGIC 0x43314247u                 /* "GB1C" */
#define CHAIN_VER 1u
enum { RP_CHAIN_QUEUE = 0x08, RP_CHAIN_JUMP,   /* 0x08 the step queued (0: none), 0x09 the step jumped to */
       RP_CHAIN_STATE = 0x0C, RP_CHAIN_STEP, RP_CHAIN_SKIP, RP_CHAIN_SAVED, RP_CHAIN_LOADED, RP_CHAIN_EMPTY,
       RP_CHAIN_ASK_SAVE, RP_CHAIN_ERROR };     /* channel 16 CCs 0x0C..0x13 (README.md "Confirmations") */
typedef struct { uint32_t magic; uint8_t ver, n, once, quant; uint8_t slot[CHAIN_MAX], rep[CHAIN_MAX]; uint32_t crc; } chain_t;
static chain_t chn_c;                           /* the chain (magic and crc only in flash) */
static struct {
    uint8_t cur, pass, cursor, bank, custom, used, next;   /* next: the step queued live, CHAIN_MAX: none */
} chn;
enum { Q_PASS, Q_STEP };                        /* chn_c.quant: a queued jump at the end of the pass, or of the step */

static uint32_t chn_crc(const chain_t *c) { return crc(&c->ver, (uint32_t)(sizeof *c - 8u)); }   /* ver .. rep */

static void chn_default(void)                   /* every slot with a take, in order, once each */
{
    uint32_t s;
    memset(&chn_c, 0, sizeof chn_c);
    chn_c.ver = CHAIN_VER;
    for (s = 0; s < TAKE_SLOTS; s++)
        if (tk.used >> s & 1u) { chn_c.slot[chn_c.n] = (uint8_t)s; chn_c.rep[chn_c.n] = 1; chn_c.n++; }
    if (!chn_c.n) { chn_c.n = 1; chn_c.rep[0] = 1; }
    chn.custom = 0;
    if (chn.cursor >= chn_c.n) chn.cursor = 0;
}

static int chn_sane(const chain_t *c)
{
    uint32_t i;
    if (c->magic != CHAIN_MAGIC || c->ver != CHAIN_VER || c->n < 1u || c->n > CHAIN_MAX || c->once > 1u || c->quant > 1u) return 0;
    for (i = 0; i < CHAIN_MAX; i++) if (c->slot[i] >= TAKE_SLOTS || c->rep[i] < 1u || c->rep[i] > 16u) return 0;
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
    chn_c.ver = CHAIN_VER;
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
    if (b >= CHAIN_SLOTS || store_read(CHAIN_AT + b * CHAIN_SLOT_LEN, &c, sizeof c) || !chn_sane(&c)) return -1;
    chn_c = c;
    chn.custom = 1;
    if (chn.cursor >= chn_c.n) chn.cursor = 0;
    return 0;
}

/* ---- playing */
static int chn_enter(uint32_t i)                /* step i's take into the player, or the next one that has a take
                                                   (each empty one buzzed); 0 none at all */
{
    uint32_t k;
    for (k = 0; k < chn_c.n; k++, i++) {
        if (i >= chn_c.n) { if (chn_c.once) return 0; i = 0; }
        if (!tk_read(chn_c.slot[i], 1)) { chn.cur = (uint8_t)i; chn.pass = 0; report(RP_CHAIN_STEP, i + 1u); return 1; }
        report(RP_CHAIN_SKIP, chn_c.slot[i] + 1u);
        chirp(CH_EMPTY);
    }
    return 0;
}

static void chain_stop(void)
{
    if (!chain_on) return;
    chain_on = 0;
    chn.next = CHAIN_MAX;
    tk_stop();
    report(RP_CHAIN_STATE, 0);
    dirty = BANDS_ALL;
}

static int chain_next(void)                     /* tk_run, at a take's end: 1 the next pass is set up, 0 stopped */
{
    uint32_t end = tk.pass + tk.len, i;
    ++chn.pass;
    if (chn.next < chn_c.n && (chn_c.quant == Q_PASS || chn.pass >= chn_c.rep[chn.cur])) {   /* a queued jump, due */
        i = chn.next;
        chn.next = CHAIN_MAX;
        if (!chn_enter(i)) { chain_stop(); return 0; }
        report(RP_CHAIN_JUMP, chn.cur + 1u);
    } else if (chn.pass >= chn_c.rep[chn.cur]) {   /* this step done: the next */
        i = chn.cur + 1u;
        if (i >= chn_c.n && chn_c.once) { chain_stop(); return 0; }
        if (!chn_enter(i >= chn_c.n ? 0u : i)) { chain_stop(); return 0; }
    }
    tk.pass = end;                              /* (seamless: from the ms the last pass ended) */
    if (fm1_ms - tk.pass >= tk.len) tk.pass = fm1_ms;   /* (far behind, after a flash stall: from now) */
    tk.ip = 0;
    tk.ctx = 0;
    { uint8_t keep = tk.params; tk.params = 1; tk_restore(); tk.params = keep; }   /* (each take its own patch) */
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
    if (!chn_enter(0)) { tk_say("NO TAKES TO CHAIN"); chirp(CH_EMPTY); report(RP_CHAIN_STATE, 0); return; }
    chain_on = 1;
    report(RP_CHAIN_STATE, 1);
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
    if (!chn_enter(i)) { chain_stop(); return; }
    report(RP_CHAIN_JUMP, chn.cur + 1u);
    tk.pass = fm1_ms;
    tk.ip = 0;
    tk.ctx = 0;
    { uint8_t keep = tk.params; tk.params = 1; tk_restore(); tk.params = keep; }
    tk_run();
    dirty = BANDS_ALL;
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
    if ((chn.used >> b & 1u) && !confirmed(CF_CHAIN_SAVE, b)) {
        tk_sayn("OVERWRITE CHAIN ", b + 1u, "? SAVE AGAIN", 3000u); report(RP_CHAIN_ASK_SAVE, b + 1u); return;
    }
    if (chn_save(b)) { tk_say("SAVE FAILED"); report(RP_CHAIN_ERROR, b + 1u); chirp(CH_ERROR); }
    else { tk_sayn("CHAIN ", b + 1u, " SAVED", 0); report(RP_CHAIN_SAVED, b + 1u); chirp(CH_SAVED); }
}
static void chn_bank(int32_t d)                 /* PRESETS on CHAIN: the chain slot, loaded at once */
{
    uint32_t b = (chn.bank + (d > 0 ? 1u : CHAIN_SLOTS - 1u)) % CHAIN_SLOTS;
    chn.bank = (uint8_t)b;
    cfm.what = CF_NONE;
    if (chain_on) chain_stop();
    if (!chn_load(b)) { tk_sayn("CHAIN ", b + 1u, " LOADED", 0); report(RP_CHAIN_LOADED, b + 1u); chirp(CH_LOADED); }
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
    default:                                    /* new steps: the slot after the last step's, once */
        if (chain_on && (uint32_t)v <= chn.cur) return;
        for (i = chn_c.n; i < (uint32_t)v; i++) { chn_c.slot[i] = (uint8_t)((chn_c.slot[i - 1u] + 1u) % TAKE_SLOTS); chn_c.rep[i] = 1; }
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
    p = put_int(put_str(s, "CHAIN "), (int32_t)chn.bank + 1, 0);
    cv_text(6, 26, &FONT_L, s, G_PALE);
    if (chain_on && chn.next < chn_c.n) {       /* the step queued live, big */
        put_int(put_str(s, "NEXT "), (int32_t)chn.next + 1, 0);
        cv_text(234 - text_w(&FONT_L, s), 26, &FONT_L, s, G_WARN);
    } else {
        p = put_str(s, chn_c.once ? "ONCE " : "LOOP ");
        put_str(p, chn_c.quant ? "AT STEP" : "AT PASS");
        text_r(234, 26, s, G_MID);
        text_r(234, 42, chn.custom ? (chn.used >> chn.bank & 1u ? "SAVED" : "EDITED") : "ALL TAKES", G_DIM);
    }
    if (chain_on) {
        p = put_int(put_str(s, "STEP "), (int32_t)chn.cur + 1, 0);
        p = put_int(put_str(p, " TAKE "), (int32_t)chn_c.slot[chn.cur] + 1, 0);
        p = put_int(put_str(p, " PASS "), (int32_t)chn.pass + 1, 0);
        p = put_int(put_str(p, "/"), chn_c.rep[chn.cur], 0);
        p = put_str(p, " ");
        put_secs(p, fm1_ms - tk.pass < tk.len ? fm1_ms - tk.pass : tk.len);
        cv_text(6, 62, &FONT_S, s, G_LITE);
    } else cv_text(6, 62, &FONT_S, "PLAY: START  SEL ADD  REC DEL", G_DIM);
    for (i = 0; i < CHAIN_MAX; i++) {           /* the steps: take slot, xN; framed = the cursor, bright = playing */
        int32_t x = 6 + 29 * (int32_t)(i % 8u), y = 84 + 30 * (int32_t)(i / 8u);
        uint16_t bg = i >= chn_c.n ? G_BG : chain_on && i == chn.cur ? G_LITE : (tk.used >> chn_c.slot[i] & 1u) ? G_BOX : G_SEL;
        if (i >= chn_c.n) continue;
        if (i == chn.cursor) cv_rect(x - 2, y - 2, 30, 28, G_PALE);
        cv_rect(x, y, 26, 24, bg);
        p = put_int(s, chn_c.slot[i] + 1, 0);
        if (chn_c.rep[i] > 1u) { *p++ = 'x'; put_int(p, chn_c.rep[i], 0); }
        text_c(x, 26, y + 4, s, chain_on && i == chn.cur ? G_BG : (tk.used >> chn_c.slot[i] & 1u) ? G_PALE : G_DIM);
    }
}
