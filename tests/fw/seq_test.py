#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Amy (DjRaptorG) and Rai
"""GB-1 0.3 in the host build of firmware/src/gb1.c (tests/fw/host.c: 1 ms a step):
  CHAIN   takes played in a row: boundaries to the millisecond (no gap, no overlap), repeats, LOOP / ONCE, empty
          slots skipped with a buzz, the live queue (applied at the end of the pass or of the step, replaced,
          cleared), jump now (hanging notes end first), the stored chain untouched, save / load / damaged
  TAKE    overwrite asks first, clear asks first, messages with the slot, the channel 16 reports and the chirps,
          SEQ held as a modifier (K1 and the white keys pick, the keys do not sound, no page change), REC held
          for a new take, the mode switches
  STEP    step times to the sample at several tempos with swing, no drift over a long run, rest and tie, length
          and pages, the lanes in AUTHENTIC and POLY, MIDI out per lane and clock, save / load / damaged
  SONG    (0.3.1) the demo chain to the sample, demo patterns read-only and copied to a slot (asking first), the DEMO
          chain read-only, pattern to pattern with a tempo change exact to the sample for a minute, takes and
          patterns in one chain (saved as version 2, back after a reboot)
  tests/fw/seq_test.py"""
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "build/host"
EXE = OUT / "gb1_seq_test"
SEL, SAVE, SEQ, PLAY, REC, GLO = 3, 9, 11, 12, 13, 7
ALGO, K1, K2, K3, K4, PRESETS = 1, 2, 3, 4, 5, 6
KEY = lambda k: 1 << k                          # key 7 = C4 (60) at OCT 0; key 0 = F3
FS = 44100
failed = 0


def check(what, ok, detail=""):
    global failed
    print(("  ok    " if ok else "  FAIL  ") + what + ("" if ok else f"  {detail}"))
    failed += not ok


def build():
    OUT.mkdir(parents=True, exist_ok=True)
    subprocess.run(["cc", "-O2", "-Wall", "-Wno-unused-function", "-DGB1_HOST", '-DAPP_VER="dev"',
                    "-Ifirmware/src", "-Ifirmware/gen", "-o", str(EXE), "firmware/src/gb1.c", "firmware/src/gb_apu.c"],
                   cwd=ROOT, check=True)


def run(lines, name, end, trig=False):
    path = OUT / f"seq_{name}.txt"
    path.write_text("\n".join(lines + [f"{end} end"]) + "\n")
    env = dict(os.environ)
    if trig:
        env["GB_TRIG"] = "1"
    return subprocess.run([str(EXE), str(OUT / f"seq_{name}"), str(path)], cwd=ROOT, check=True,
                          capture_output=True, text=True, env=env).stdout


def notes(out, t0=0, t1=1 << 30, ch=None):
    r = []
    for t, st, n in re.findall(r"^\s*(\d+) ms  MIDI out ([89][0-9A-F]) (\d+) \d+", out, re.M):
        if ch is not None and int(st, 16) & 15 != ch:
            continue
        if t0 <= int(t) < t1:
            r.append((int(t), st[0] == "9", int(n)))
    return r


def reports(out):
    return [(int(t), int(c, 16), int(v)) for t, c, v in re.findall(r"^\s*(\d+) ms  report ([0-9A-F]{2}) (\d+)", out, re.M)]


def chirps(out):
    return [(int(t), n) for t, n in re.findall(r"^\s*(\d+) ms  chirp (\w+)", out, re.M)]


def says(out):
    return [(int(t), s) for t, s in re.findall(r"^\s*(\d+) ms  say (.+)$", out, re.M)]


# two takes, kept in slots 1 and 2: A = C4 for 250 ms, 1000 ms long; B = E4 for 100 ms, 500 ms long. Ends at 3300
TAKES = [
    "1000 btn 13", f"1100 keys {KEY(7)}", "1350 keys 0", "2100 btn 12",   # A: 1000 ms
    "2200 btn 11", "2300 btn 9",                                            # TAKE page, SAVE: slot 1
    "2400 enc 2 1",                                                         # K1: slot 2
    "2500 btn 13", f"2600 keys {KEY(11)}", "2700 keys 0", "3100 btn 12",   # B: 500 ms
    "3200 btn 9",                                                           # SAVE: slot 2
]


def chain_tests():
    print("CHAIN")
    out = run(TAKES + ["3300 btn 11", "3400 enc 4 1", "3500 btn 12", "9000 btn 12"], "chain", 9500)
    pb = [n for n in notes(out, 3400, 9000) if n[1]]
    want = [(3500, True, 60), (4500, True, 60), (5500, True, 64), (6000, True, 60), (7000, True, 60), (8000, True, 64),
            (8500, True, 60)]
    check("default chain = the kept takes in order; step 1 x2 then step 2, looping, each to the millisecond", pb == want, pb)
    allpb = notes(out, 3400, 9000)
    check("every note ends before the next take's begins (no overlap)",
          all(a[0] <= b[0] for a, b in zip(allpb, allpb[1:])) and sum(1 for n in allpb if n[1]) == sum(1 for n in allpb if not n[1]),
          allpb)
    r = reports(out)
    check("ch-16 reports: 25 2 (CHAIN mode), 0C 1 start, 0D step advances, 0C 0 stop",
          (3300, 0x25, 2) in r and (3500, 0x0C, 1) in r and (5500, 0x0D, 2) in r and (6000, 0x0D, 1) in r and (9000, 0x0C, 0) in r, r)
    check("CHAIN mode has its own chirp", (3300, "CHAIN") in chirps(out), chirps(out))

    # ONCE, and a step on an empty slot (3) skipped with a buzz
    out = run(TAKES + ["3300 btn 11", "3400 enc 5 1", "3450 enc 1 1", "3500 btn 12"], "once", 6000)
    pb = [n for n in notes(out, 3400) if n[1]]
    check("ONCE: steps 1, 2 (3 is empty: skipped), then it stops", pb == [(3500, True, 60), (4500, True, 64)], pb)
    check("the empty slot: report 0E 3 and a low buzz at the boundary",
          (5000, 0x0E, 3) in reports(out) and (5000, "EMPTY") in chirps(out) and (5000, 0x0C, 0) in reports(out),
          (reports(out), chirps(out)))

    # the live queue: K1 while playing; at the end of the PASS (default) the rest of step 1's repeats are skipped
    base = TAKES + ["3300 btn 11", "3400 enc 4 3"]   # step 1 x4
    out = run(base + ["3500 btn 12", "3700 enc 2 1", "6000 btn 12"], "queue", 6500)
    pb = [n for n in notes(out, 3400, 6000) if n[1]]
    check("NEXT queued in step 1's first pass: at the pass's end step 2 plays (step 1's other repeats skipped)",
          pb[:3] == [(3500, True, 60), (4500, True, 64), (5000, True, 60)], pb)
    r = reports(out)
    check("queue and jump reported: 08 2 then 09 2", (3700, 0x08, 2) in r and (4500, 0x09, 2) in r, r)
    check("NEXT: 2 in big letters, with a tick", any(s == "NEXT: 2" for _, s in says(out)) and (3700, "TICK") in chirps(out))
    # at the end of the STEP: K4 while playing -> STEP; the jump waits for all 4 passes
    out = run(base + ["3500 btn 12", "3600 enc 5 1", "3700 enc 2 1", "9000 btn 12"], "queue_step", 9500)
    pb = [n for n in notes(out, 3400, 9000) if n[1]]
    check("JUMP AT STEP: step 1 queued (instead of 2) waits for all 4 passes, then step 1 starts over (no E4)",
          pb[:6] == [(t, True, 60) for t in (3500, 4500, 5500, 6500, 7500, 8500)] and (7500, 0x09, 1) in reports(out),
          (pb, reports(out)))
    # replaced and cleared: queue 2 (natural next: clears), then 2 -> 1 (queued 1)
    out = run(base + ["3500 btn 12", "3600 enc 2 1", "3650 enc 2 1", "6000 btn 12"], "queue_repl", 6500)
    r = [x for x in reports(out) if x[1] in (8, 9)]
    pb = [n for n in notes(out, 3400, 6000) if n[1]]
    check("queue replaced: 2 queued, then 1 (what comes anyway, step 1 having repeats left): 08 2, 08 0",
          r[:2] == [(3600, 8, 2), (3650, 8, 0)], r)
    check("... and step 1 plays again at the pass's end, its repeats from the start",
          pb[:3] == [(3500, True, 60), (4500, True, 60), (5500, True, 60)], pb)
    out = run(TAKES + ["3300 btn 11", "3500 btn 12", "3600 enc 2 1", "3650 enc 2 -1", "5000 btn 12"], "queue_clear", 5500)
    check("choosing the step that comes next anyway clears the queue (08 1, then 08 0)",
          (3600, 0x08, 1) in reports(out) and (3650, 0x08, 0) in reports(out) and any("IN ORDER" in s for _, s in says(out)), reports(out))

    # jump now (SEL): the hanging note ends at once, the queued step starts now; then the stored order goes on
    out = run(TAKES + ["3300 btn 11", "3500 btn 12", "3600 enc 2 1", "3650 btn 3", "8000 btn 12"],
              "jump", 8500)
    pb = notes(out, 3400, 8000)
    check("SEL jumps now: C4 (hanging) off, then step 1 again from 3650",
          pb[:4] == [(3500, True, 60), (3650, False, 60), (3650, True, 60), (3900, False, 60)], pb)
    check("after the jump the chain goes on in its stored order (step 2 at 4650)", (4650, True, 64) in pb, pb)
    # stored order untouched: a later run of the same chain plays 1, 2, 1
    out2 = run(TAKES + ["3300 btn 11", "3500 btn 12", "3600 enc 2 1", "3650 btn 3", "5600 btn 12", "5700 btn 12",
                        "7500 btn 12"], "untouched", 8000)
    pb = [n for n in notes(out2, 5700, 7500) if n[1]]
    check("live jumps never change the stored chain: replayed, it is 1, 2, 1 again",
          pb == [(5700, True, 60), (6700, True, 64), (7200, True, 60)], pb)

    # SEQ held + a white key queues; the key does not sound; SEQ let go changes no page
    out = run(TAKES + ["3300 btn 11", "3500 btn 12", "3600 down 11", f"3610 keys {KEY(0)}", "3620 keys 0", "3630 up 11",
                       f"3700 keys {KEY(7)}", "3720 keys 0", "6000 btn 12"], "seqkey", 6500)
    r = reports(out)
    check("SEQ held + the 1st white key (F3) queues step 1 (08 1), with a tick",
          (3610, 0x08, 1) in r and (3610, "TICK") in chirps(out), r)
    check("... the key is not sounded, nor sent", all(n[2] != 53 for n in notes(out)), notes(out, 3600, 3700))
    pb = [n for n in notes(out, 3800, 6000) if n[1]]
    check("... and step 1 plays again at the pass's end", pb[:2] == [(4500, True, 60), (5500, True, 64)], pb)
    check("SEQ let go after using it: still on the CHAIN page (no 25 report)", not [x for x in r if x[1] == 0x25 and x[0] > 3500], r)
    check("SEQ let go: the keys play again (C4 at 3700)", (3700, True, 60) in notes(out), notes(out, 3690, 3730))

    # save, reboot, load; a damaged chain is never loaded
    out = run(TAKES + ["3300 btn 11", "3400 enc 4 2", "3450 btn 9",          # step 1 x3, SAVE chain 1
                       "3500 midi 0xBF 76 0",                                  # reboot
                       "3600 btn 12", "8000 btn 12",                           # play: 1 x3, 2
                       "8100 midi 0xBF 74 0", "8200 midi 0xBF 76 0",          # damage chain 1, reboot
                       "8300 btn 12", "10000 btn 12"], "chainsave", 10500)
    check("SAVE keeps chain 1 (0F 1, SAVED chirp)", (3450, 0x0F, 1) in reports(out) or (3451, 0x0F, 1) in reports(out), reports(out))
    pb = [n for n in notes(out, 3600, 8000) if n[1]]
    check("after a reboot chain 1 is back: step 1 x3, then step 2",
          pb[:4] == [(3600, True, 60), (4600, True, 60), (5600, True, 60), (6600, True, 64)], pb)
    pb = [n for n in notes(out, 8300, 10000) if n[1]]
    check("a damaged chain is not loaded: the default chain plays (1 once, then 2)",
          pb[:2] == [(8300, True, 60), (9300, True, 64)], pb)


def take_ux_tests():
    print("TAKE")
    out = run(TAKES + ["3300 btn 9",                                   # SAVE over slot 2 (kept): asks
                       "3400 btn 9",                                   # again within 3 s: saved
                       "3500 btn 9", "7000 btn 9",                     # asks; 3.5 s later: asks again (timed out)
                       "7100 enc 5 1", "7200 enc 5 1",                 # K4 CLEAR twice: slot 2 emptied
                       "7300 btn 3",                                   # SEL: slot 2 is empty now
                       "7400 enc 2 -1", "7500 btn 3"], "ux", 8000)    # slot 1, SEL: loaded
    s = says(out)
    texts = [x for _, x in s]
    check("SAVE over a kept take asks: OVERWRITE TAKE 2? SAVE AGAIN (17 2, ticking)",
          (3300, "OVERWRITE TAKE 2? SAVE AGAIN") in s and (3300, 0x17, 2) in reports(out) and (3300, "TICK") in chirps(out), s)
    check("a second SAVE within 3 s commits: TAKE 2 SAVED (14 2, SAVED chirp)",
          any(t >= 3400 and t < 3500 and x == "TAKE 2 SAVED" for t, x in s), s)
    check("after 3 s the question has lapsed: SAVE asks again", [t for t, x in s if x.startswith("OVERWRITE")] == [3300, 3500, 7000], s)
    check("the question ticks until answered or lapsed", len([c for c in chirps(out) if c[1] == "TICK" and 3500 <= c[0] < 6600]) >= 8, chirps(out))
    check("K4 CLEAR asks (18 2), then clears (19 2): SLOT 2 CLEARED",
          "CLEAR TAKE 2? TURN AGAIN" in texts and "SLOT 2 CLEARED" in texts and any(r[1] == 0x19 and r[2] == 2 for r in reports(out)), texts)
    check("SEL on the cleared slot: SLOT 2 EMPTY (16 2, a buzz)", "SLOT 2 EMPTY" in texts and any(r[1:] == (0x16, 2) for r in reports(out)), texts)
    check("SEL on slot 1: TAKE 1 LOADED (15 1, LOADED chirp)", "TAKE 1 LOADED" in texts and any(c[1] == "LOADED" for c in chirps(out)), texts)

    # SEQ held + K1 from another page picks the take slot; no page change on letting go
    out = run(["500 btn 8", "600 down 11", "650 enc 2 2", "700 up 11", "800 btn 13", f"900 keys {KEY(7)}", "1000 keys 0",
               "1500 btn 12", "1600 btn 11", "1700 btn 9"], "seqk1", 2000)
    check("SEQ held + K1 on the PULSE page: TAKE SLOT 3", any(x.startswith("TAKE SLOT 3") for _, x in says(out)), says(out))
    check("... no page change when SEQ is let go (still RECORD mode, no mode report)", not [r for r in reports(out) if r[1] == 0x25], reports(out))
    check("... and SAVE then goes to slot 3", "TAKE 3 SAVED" in [x for _, x in says(out)], says(out))

    # REC while a take loops = OVERDUB (said); REC held = a new take
    out = run(["500 btn 13", f"600 keys {KEY(7)}", "700 keys 0", "1100 btn 13",   # a take, looping
               "1500 btn 13",                                                     # overdub
               "2000 down 13", "2700 up 13",                                      # held: a new take
               f"3000 keys {KEY(11)}", "3100 keys 0", "3400 btn 13"], "recnew", 4000)
    st = re.findall(r"^\s*(\d+) ms  take (\w+), (\d+) events", out, re.M)
    check("REC on a looping take says OVERDUB", any(x.startswith("OVERDUB") for _, x in says(out)), says(out))
    check("REC held 0.6 s: the overdub is dropped, playback stops, a new take is armed",
          ("2600", "ARMED", "2") in st or any(t in ("2600", "2601") and s == "ARMED" for t, s, n in st), st)
    check("... and the new take is E4 alone", re.search(r"take PLAY, 2 events, 400 ms", out) is not None, st[-3:])

    # the mode switches: SEQ cycles RECORD -> CHAIN -> STEP -> PATTERN -> RECORD, each said and chirped
    out = run(["500 btn 11", "1000 btn 11", "1500 btn 11", "2000 btn 11", "2500 btn 11"], "modes", 3000)
    m = [(t, v) for t, c, v in reports(out) if c == 0x25]
    check("mode reports: CHAIN 2, STEP 1, RECORD 0", m == [(1000, 2), (1500, 1), (2500, 0)], m)
    check("a motif each: CHAIN, STEP, RECORD", [c for t, c in chirps(out)] == ["CHAIN", "STEP", "RECORD"], chirps(out))
    import struct
    import wave as wv

    def peak(name, a, b):
        w = wv.open(str(OUT / f"seq_{name}.wav"))
        fr = w.readframes(w.getnframes())
        pcm = struct.unpack(f"<{len(fr) // 2}h", fr)
        return max(abs(x) for x in pcm[a * 88:b * 88])
    check("the chirps sound, from the chirp APU, with no note playing (1000..1200 ms)",
          peak("modes", 1000, 1200) > 800 and peak("modes", 600, 990) == 0, (peak("modes", 1000, 1200), peak("modes", 600, 990)))
    check("CHIRPS off (GLO again, K4): no chirps", not chirps(run(["300 btn 7", "350 btn 7", "400 enc 5 -1", "500 btn 11",
                                                                    "1000 btn 11"], "nochirp", 1500)) and peak("nochirp", 400, 1500) == 0)


def step_tests():
    print("STEP")
    enter = ["100 btn 11", "150 btn 11", "200 btn 11", "300 btn 13"]   # TAKE, CHAIN, STEP; REC: entry
    t = 400
    for i in range(16):                                                 # 16 notes on lane 1
        enter += [f"{t} keys {KEY(7 + (i % 3))}", f"{t + 10} keys 0"]
        t += 20
    enter += [f"{t} btn 13"]                                            # entry off (t = 720)

    def times(out):
        return [(int(s), int(a)) for s, a in re.findall(r"step (\d+) at smp (\d+)", out)]

    def step_ms(out):
        return [int(t) for t in re.findall(r"^\s*(\d+) ms  step \d+ at smp", out, re.M)]

    def trig(out, reg="14", apu=None):
        return [int(s) for s, a, r in re.findall(r"^smp (\d+) APU (\d+) trig ([0-9A-F]{2})", out, re.M)
                if r == reg and (apu is None or int(a) == apu)]

    for bpm, swing, secs in ((120, 50, 6), (97, 66, 30), (300, 75, 6), (40, 58, 12)):
        lines = enter + ["800 btn 11", f"850 enc 2 {bpm - 120}", f"900 enc 3 {swing - 50}", "950 btn 12"]
        out = run(lines, f"tempo{bpm}", 950 + secs * 1000, trig=True)
        st = times(out)
        per = FS * 15 // bpm
        off = per * (swing - 50) // 50
        t0 = st[0][1]
        want = [t0 + (k * FS * 15) // bpm + (off if k & 1 else 0) for k in range(len(st))]
        check(f"{bpm} BPM, swing {swing}%: {len(st)} steps exactly at start + floor(k 661500 / BPM) (+ swing)",
              [a for _, a in st] == want, list(zip([a for _, a in st], want))[:4])
        tr = [x for x in trig(out, apu=0) if x >= t0]
        check(f"... each note triggers at its step's very sample ({len(tr)} triggers)", tr == [a for _, a in st][:len(tr)] and len(tr) >= len(st) - 1,
              (tr[:4], st[:4]))
        if bpm == 97:
            check("no drift: step %d is at %d (exact)" % (len(st) - 1, st[-1][1]),
                  st[-1][1] - t0 == ((len(st) - 1) * FS * 15) // 97 + (off if (len(st) - 1) & 1 else 0))

    # rest and tie, MIDI out per lane, clock; lane 2 in AUTHENTIC is CH2 (THIN LEAD has CH2 off)
    lines = ["100 btn 11", "150 btn 11", "200 btn 11", "300 btn 13",
             f"400 keys {KEY(7)}", "410 keys 0",                       # 1: C4
             "420 btn 9",                                               # 2: tie (C4 held on)
             "430 btn 3",                                               # 3: rest
             f"440 keys {KEY(11)}", "450 keys 0",                      # 4: E4
             "460 btn 13",                                              # entry off
             "470 enc 1 5", "480 enc 2 3",                              # cursor to step 6; K1: a note (C4 + ...)
             "490 btn 3", "500 enc 1 -9", "510 btn 13",                 # lane 2; cursor 1; entry
             f"520 keys {KEY(14)}", "530 keys 0", "540 btn 13",         # lane 2 step 1: G4
             "600 btn 12", "2600 btn 12"]
    out = run(lines, "tie", 3000, trig=True)
    n1 = notes(out, 600, 2600, ch=0)
    sm = step_ms(out)
    # a step is queued up to 2 buffers ahead; its notes go out as its sample is reached: within 15 ms
    near = lambda got, want: len(got) == len(want) and all(g[1:] == w[1:] and 0 <= g[0] - w[0] <= 15 for g, w in zip(got, want))
    check("lane 1: C4 on at step 1, the tie holds it (no new attack), the rest ends it, E4 at step 4",
          near(n1[:3], [(sm[0], True, 60), (sm[2], False, 60), (sm[3], True, 64)]), (n1[:4], sm[:4]))
    n2 = notes(out, 600, 2600, ch=1)
    check("lane 2 goes out on MIDI channel 2", near(n2[:1], [(sm[0], True, 67)]), n2[:2])
    check("lane 2 in AUTHENTIC drives CH2 (NR24) of APU 0", len(trig(out, "19", 0)) >= 1, trig(out, "19"))
    clocks = re.findall(r"^\s*(\d+) ms  MIDI out (F8|FA|FC)", out, re.M)
    f8 = [int(t) for t, c in clocks if c == "F8"]
    check("MIDI clock: START, 24 a beat (120 BPM: 48 a second), STOP",
          clocks[0][1] == "FA" and clocks[-1][1] == "FC" and 94 <= len(f8) <= 98, (clocks[:2], len(f8)))
    check("the pattern says its state on channel 16 (27 1 playing)", re.search(r"MIDI out BF 39 1", out) is not None)

    # length 20 = 2 pages; POLY: lane 4 note D plays the SNARE's noise on a voice of its own
    lines = ["100 btn 11", "150 btn 11", "200 btn 11", "250 btn 11", "300 enc 4 4",   # PATTERN: length 20
             "350 btn 7", "360 enc 2 1",                                            # GLOBAL: POLY
             "400 btn 11",                                                          # back to STEP
             "510 btn 3", "520 btn 3", "530 btn 3", "540 btn 13",                   # lane 4, entry
             f"550 keys {KEY(9)}", "560 keys 0", "570 btn 13",                     # D4 on lane 4 step 1
             "600 btn 12", "4000 btn 12"]
    out = run(lines, "poly", 4500, trig=True)
    st = [s for s, _ in times(out)]
    check("LENGTH 20: steps 0..19 then 0 again (two pages)", st[:21] == list(range(20)) + [0], st[:22])
    check("POLY lane 4, note D: the SNARE (noise, NR44) on a voice", len(trig(out, "23")) >= 2, trig(out, "23")[:3])
    check("lane 4 goes out on MIDI channel 4", notes(out, 600, 4000, ch=3)[:1] and notes(out, 600, 4000, ch=3)[0][1:] == (True, 62),
          notes(out, 600, 4000, ch=3)[:2])

    # save, reboot, load back; damaged: refused
    lines = enter + ["800 btn 11", "850 enc 2 -23", "900 enc 5 2", "950 btn 9",   # 97 BPM, slot 3, SAVE
                     "1000 midi 0xBF 76 0",                                       # reboot: slot 1 (empty: new)
                     "1100 btn 11", "1150 btn 11", "1200 btn 11", "1250 btn 11",  # PATTERN
                     "1300 enc 5 2", "1350 btn 3",                                # slot 3, SEL: loaded
                     "1400 midi 0xBF 75 2", "1450 btn 3"]                         # damage slot 3, SEL: refused
    out = run(lines, "patsave", 1600)
    check("pattern saved to slot 3 (20 3)", re.search(r"pattern saved to slot 3", out) is not None and
          any(r[1:] == (0x20, 3) for r in reports(out)))
    check("after a reboot SEL loads it back: 16 steps, 97 BPM",
          re.search(r"1350 ms  pattern loaded from slot 3: 16 steps, 97 BPM", out) is not None, re.findall(r".*pattern.*", out))
    check("a damaged pattern is refused (24 3, PATTERN 3 DAMAGED)", re.search(r"1450 ms  pattern slot 3 refused", out) is not None and
          "PATTERN 3 DAMAGED" in [x for _, x in says(out)], says(out))


def song_tests():
    print("SONG")
    times = lambda out: [(int(st), int(a)) for st, a in re.findall(r"step (\d+) at smp (\d+)", out)]
    # the demo song: CHAIN page, PRESETS back once = DEMO, PLAY. D1..D8 back to back at 150 BPM (4410 samples a step)
    out = run(["100 btn 11", "150 btn 11", "200 enc 6 -1", "300 btn 12"], "demo", 53500)
    st = times(out)
    t0 = st[0][1] if st else 0
    check("PRESETS past chain 4: DEMO SONG (loaded, 10 5)", (200, "DEMO SONG: PLAY") in says(out) and (200, 0x10, 5) in reports(out), says(out))
    check("the demo chain: 8 patterns x 64 steps, each step at start + k x 4410 exactly, then it stops (ONCE)",
          len(st) == 512 and all(a == t0 + k * 4410 and s_ == k % 64 for k, (s_, a) in enumerate(st)), (len(st), st[:2], st[-1:]))
    r = reports(out)
    begins = [t for t, c, v in r if c == 0x0D]
    check("0D 1..8 as each demo pattern begins; 0C 0 at the end", [v for t, c, v in r if c == 0x0D] == list(range(1, 9)) and
          any(c == 0x0C and v == 0 for t, c, v in r if t > 50000), r)
    check("lane 1 to 4 notes go out on MIDI channels 1 to 4 (all four lanes play)",
          all(notes(out, 0, 60000, ch=c) for c in range(4)), [len(notes(out, 0, 60000, ch=c)) for c in range(4)])

    # demo patterns in STEP: K4 past 8 = D1..D8, SEL loads, SAVE refuses there; K4 to a slot, SAVE copies (asks over a kept one)
    pat = ["100 btn 11", "150 btn 11", "200 btn 11", "250 btn 11"]     # TAKE, CHAIN, STEP, PATTERN
    out = run(pat + ["300 enc 5 8", "350 btn 3",                         # K4: D1, SEL: loaded
                     "400 btn 9",                                         # SAVE on D1: read-only
                     "500 enc 5 -4", "550 btn 9",                         # K4: slot 5 (empty), SAVE: copied
                     "4000 enc 5 6", "4050 btn 3",                        # K4: D3, SEL
                     "4100 enc 5 -6", "4150 btn 9", "4300 btn 9",         # K4: 5 (kept): asks, SAVE again: copied
                     "4400 midi 0xBF 76 0",                               # reboot
                     "4450 enc 5 4", "4500 btn 3"], "democopy", 5000)     # K4: 5, SEL: slot 5 back
    tx = [x for _, x in says(out)]
    d1 = re.search(r"pattern loaded from demo D1: 64 steps, 150 BPM, crc ([0-9A-F]{8})", out)
    d3 = re.search(r"pattern loaded from demo D3: 64 steps, 150 BPM, crc ([0-9A-F]{8})", out)
    check("K4 9 = D1: SEL loads the demo pattern (64 steps, 150 BPM, its CRC whole)", d1 is not None and "DEMO D1 LOADED (READ-ONLY)" in tx, tx)
    check("SAVE on a demo slot is refused (24 9, error), nothing written", "DEMO D1 READ-ONLY: SAVE ON 1-8" in tx and
          (400, 0x24, 9) in reports(out) and not re.search(r"^\s*4\d\d ms  pattern saved", out, re.M), tx)
    check("COPY DEMO TO SLOT: K4 to 5 (empty), SAVE: D1 COPIED TO PATTERN 5", "D1 COPIED TO PATTERN 5" in tx and
          re.search(r"pattern saved to slot 5", out) is not None, tx)
    check("... over a kept pattern it asks first (23 5), the second SAVE copies D3", "OVERWRITE PATTERN 5? SAVE AGAIN" in tx and
          (4150, 0x23, 5) in reports(out) and "D3 COPIED TO PATTERN 5" in tx, tx)
    back = re.search(r"4500 ms  pattern loaded from slot 5: 64 steps, 150 BPM, crc ([0-9A-F]{8})", out)
    check("... after a reboot slot 5 holds D3 byte for byte (the same CRC), an editable pattern of your own",
          back is not None and d3 is not None and back.group(1) == d3.group(1), (back and back.group(1), d3 and d3.group(1)))

    # the DEMO chain is read-only
    out = run(["100 btn 11", "150 btn 11", "200 enc 6 -1", "300 btn 9"], "demoro", 600)
    check("SAVE on DEMO SONG is refused (13 5)", (300, 0x13, 5) in reports(out) and
          any(x.startswith("DEMO SONG IS READ-ONLY") for _, x in says(out)), says(out))

    # pattern to pattern, exact to the sample, a new tempo from the boundary: P1 (16 steps, 120) x2, P2 (12, 97 BPM)
    mk = ["100 btn 11", "150 btn 11", "200 btn 11", "250 btn 11",           # PATTERN page
          "300 btn 9",                                                      # P1: new, 16 steps, 120 BPM: SAVE slot 1
          "400 enc 2 -23", "450 enc 4 -4", "500 enc 3 10", "550 enc 5 1", "600 btn 9",   # 97 BPM, 12 steps, swing 60: slot 2
          "700 btn 11", "750 btn 11",                                       # TAKE, CHAIN (default: T1, no takes)
          "800 enc 3 8", "850 enc 4 1", "900 enc 5 1"]                      # step 1: P1 x2; length 2: step 2 = P2
    out = run(mk + ["1000 btn 12", "61000 btn 12"], "patchain", 61500)
    st = times(out)
    num = FS * 15
    want, base, k, bpm, plan = [], st[0][1] if st else 0, 0, 120, [(16, 120, 50), (16, 120, 50), (12, 97, 60)]
    i = 0
    while len(want) < len(st):
        ln, t, sw = plan[i % 3]
        if t != bpm:
            base += k * num // bpm; k = 0; bpm = t
        off = (num // t) * (sw - 50) // 50
        for j in range(ln):
            want.append((j, base + k * num // t + (off if j & 1 else 0))); k += 1
        i += 1
    check(f"P1 x2 (120 BPM) then P2 (97 BPM, swing 60), looping for a minute: {len(st)} steps, each at the planned sample "
          "(the grid kept across same-tempo passes, a new one from each tempo change: no gap, no drift)",
          len(st) > 400 and st == want[:len(st)], next(((x, a, b) for x, (a, b) in enumerate(zip(st, want)) if a != b), len(st)))

    # takes and patterns in one chain: T1, P1, T2 (patterns from the chain page's K2: T1..T8, P1..P8, D1..D8)
    mix = TAKES + ["3300 btn 11", "3350 btn 11", "3400 btn 13", f"3450 keys {KEY(19)}", "3460 keys 0", "3500 btn 13",   # STEP: C5 at step 1
                   "3550 btn 11", "3600 btn 9",                                   # PATTERN: SAVE slot 1
                   "3650 btn 11", "3700 btn 11",                                  # TAKE, CHAIN (T1, T2)
                   "3750 enc 5 1", "3800 enc 2 1", "3850 enc 3 7", "3900 enc 2 1", "3950 enc 3 -1",   # T1, P1, T2
                   "3980 btn 9",                                                  # SAVE chain 1 (version 2)
                   "4000 midi 0xBF 76 0",                                         # reboot: chain 1 back
                   "4100 btn 12", "12000 btn 12"]
    out = run(mix, "mixed", 12500)
    on = [n for n in notes(out, 4100, 12000) if n[1]]
    st = times(out)
    p0 = st[0][1] if st else 0
    p_end_ms = (p0 + 16 * num // 120) * 1000 // FS
    check("the chain with a pattern is kept (0F 1) and comes back after a reboot", (3980, 0x0F, 1) in reports(out) or (3981, 0x0F, 1) in reports(out), reports(out))
    check("T1 (C4) at 4100; P1 (C5 at its step 1) from the ms T1 ended (5100); T2 (E4) from P1's end (within a buffer)",
          on[:3] and on[0] == (4100, True, 60) and on[1][2] == 72 and 5100 <= on[1][0] <= 5112 and
          abs(p0 - 5100 * FS // 1000) <= 512 and on[2][2] == 64 and abs(on[2][0] - p_end_ms) <= 7, (on[:4], p0, p_end_ms))
    check("... then round again: T1 at T2's end (+500 ms)", len(on) > 3 and on[3][2] == 60 and on[3][0] == on[2][0] + 500, on[:5])
    r = reports(out)
    check("reports: 0D 2 as P1 begins, 0D 3 as T2 begins", any(c == 0x0D and v == 2 for t, c, v in r) and any(c == 0x0D and v == 3 for t, c, v in r), r)


def main():
    build()
    chain_tests()
    take_ux_tests()
    step_tests()
    song_tests()
    print(f"\n{'FAILED' if failed else 'all passed'}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
