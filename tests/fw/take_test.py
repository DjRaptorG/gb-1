#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Amy (DjRaptorG) and Rai
"""The take recorder (firmware/src/gb1_take.c) and the MIDI out for playing the web synth, in the host build of
firmware/src/gb1.c (tests/fw/host.c: 1 ms a step): recording starts on the first note, playback timing to the
millisecond, loop and once, overdub and undo, the buffer-full stop, save to a flash slot and load back (after the RAM
is cleared, as a reboot), long gaps; the keys as notes out, the knobs as CCs out, LOCAL OFF silent.
  tests/fw/take_test.py"""
import re
import struct
import subprocess
import sys
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "build/host"
BTN_SEL, BTN_SAVE, BTN_SEQ, BTN_PLAY, BTN_REC, BTN_GLO = 3, 9, 11, 12, 13, 7
ENC_ALGORITHM, ENC_KNOB1, ENC_KNOB2 = 1, 2, 3
KEY = lambda k: 1 << k                          # key 7 = C4 (60) at OCT 0
EXE = OUT / "gb1_take_test"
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


def run(lines, name, end):
    path = OUT / f"take_{name}.txt"
    path.write_text("\n".join(lines + [f"{end} end"]) + "\n")
    out = subprocess.run([str(EXE), str(OUT / f"take_{name}"), str(path)], cwd=ROOT, check=True,
                         capture_output=True, text=True).stdout
    return out


def notes_out(out, t_from=0, t_to=1 << 30):
    """the note messages the FM-1 sent: (ms, on, note)"""
    return [(int(t), st == "90", int(n)) for t, st, n in re.findall(r"^\s*(\d+) ms  MIDI out (90|80) (\d+) \d+", out, re.M)
            if t_from <= int(t) < t_to]


def take_events(out):
    return [(int(t), int(a), int(b), int(c)) for t, a, b, c in re.findall(r"^\s*(\d+) ms  take ev (\d+) (\d+) (\d+)", out, re.M)]


def states(out):
    return [(int(t), s, int(n), int(ln)) for t, s, n, ln in re.findall(r"^\s*(\d+) ms  take (\w+), (\d+) events, (\d+) ms", out, re.M)]


def main():
    build()

    # -- record, loop, overdub, undo, stop
    out = run([
        "1000 btn 13",                          # REC: armed
        f"1500 keys {KEY(7)}", "1750 keys 0",   # C4, the take starts here (t 0)
        f"2000 keys {KEY(11)}", "2300 keys 0",  # E4 at t 500
        "2500 btn 13",                          # REC: closed at 1000 ms, loops
        "3600 btn 13",                          # overdub (pos 100)
        f"3700 keys {KEY(14)}", "3800 keys 0",  # G4 at t 200..300
        "3900 btn 13",                          # overdub closed, still playing
        "5200 btn 11", "5210 enc 1 1",          # TAKE page, ALGORITHM: undo the overdub
        "6800 btn 12",                          # PLAY: stop
    ], "loop", 7500)
    st = states(out)
    check("REC arms; recording starts on the first note (no dead air)",
          [s[1] for s in st[:2]] == ["ARMED", "REC"] and st[1][0] == 1500, st[:2])
    check("closing the take: 4 events, 1000 ms long, looping", st[2][1:] == ("PLAY", 4, 1000), st[2])
    pb = notes_out(out, 2500, 3600)
    want = [(2500, True, 60), (2750, False, 60), (3000, True, 64), (3300, False, 64), (3500, True, 60)]
    check("playback to the millisecond, from the moment the take is closed", pb == want, pb)
    pb2 = notes_out(out, 4500, 5000)
    check("the overdub plays on the next pass (G4 at +200..+300 ms)",
          (4700, True, 67) in pb2 and (4800, False, 67) in pb2 and (4500, True, 60) in pb2, pb2)
    pb3 = notes_out(out, 5500, 6500)
    check("undo takes the overdub away", all(n != 67 for _, _, n in pb3) and (5500, True, 60) in pb3, pb3)
    check("PLAY stops, and nothing plays after", st[-1][1] == "STOP" and not notes_out(out, 6801), st[-1])
    keys = notes_out(out, 1400, 2400)
    check("the keys go out as notes too (to play the web synth)", keys == [(1500, True, 60), (1750, False, 60),
                                                                          (2000, True, 64), (2300, False, 64)], keys)

    # -- REC again while armed cancels; PLAY closes a recording and stops; ONCE plays one pass
    out = run([
        "500 btn 13", "600 btn 13",             # armed, cancelled
        "1000 btn 13", f"1200 keys {KEY(7)}", "1400 keys 0", "1600 btn 12",   # PLAY: closed (400 ms), stopped
        "1700 btn 11", "1750 enc 3 1",          # TAKE page, K2: ONCE
        "2000 btn 12",                          # play once
    ], "once", 4000)
    st = states(out)
    check("REC while armed cancels", [s[1] for s in st[:2]] == ["ARMED", "STOP"], st[:2])
    check("PLAY closes the take and stops", ("STOP", 2, 400) in [s[1:] for s in st], st)
    pb = notes_out(out, 1900)
    check("ONCE: one pass, then it stops by itself",
          pb == [(2000, True, 60), (2200, False, 60)] and st[-1][1] == "STOP" and st[-1][0] == 2400, (pb, st[-1]))

    # -- a full buffer stops recording
    lines = ["100 btn 13"]
    t = 200
    for i in range(1100):
        lines += [f"{t} midi 0x90 {40 + i % 40} 100", f"{t + 1} midi 0x80 {40 + i % 40} 0"]
        t += 2
    out = run(lines, "full", t + 500)
    st = states(out)
    full = re.search(r"^\s*(\d+) ms  take full", out, re.M)
    check("recording stops when the take is full (2000 events)", bool(full) and st[-1][1] == "STOP" and
          1990 <= st[-1][2] <= 2000, st[-1])
    check("... and nothing after that is recorded", full and int(full.group(1)) < t - 100)

    # -- save to a slot, clear the RAM (as a reboot), load, play: the same events at the same times
    out = run([
        "1000 btn 13",
        f"1500 keys {KEY(7)}",                  # C4 at 0
        "1600 midi 0xB0 70 0",                  # CC 70 (CH1 duty 0) at 100
        "1700 enc 2 2",                         # a knob: PULSE 1 DUTY (page 0) at 200
        "1800 midi 0xE0 0 80",                  # bend at 300
        "1900 keys 0",                          # off at 400
        f"21900 keys {KEY(11)}", "22000 keys 0",   # E4 at 20400: a gap over 16.4 s (a WAIT word)
        "22500 btn 12",                         # closed (21000 ms), stopped
        "22600 btn 11", "22650 enc 2 2",        # TAKE page, slot 3
        "22700 btn 9",                          # SAVE: to slot 3
        "22800 midi 0xBF 76 0",               # as a reboot: the take in RAM is gone
        "22850 midi 0xBF 92 0",                 # the page reads library slot 1 (5C 0)
        "22900 btn 12",                         # PLAY: nothing to play
        "22950 enc 2 2",                        # slot 3 again (a reboot starts at slot 1)
        "23000 btn 3",                          # SEL: load slot 3
        "23100 btn 12",                         # PLAY
    ], "save", 45000)
    st = states(out)
    saved = re.search(r"take saved to slot 3: (\d+) events, (\d+) words", out)
    loaded = re.search(r"take loaded from slot 3: (\d+) events, (\d+) ms", out)
    check("SAVE on the TAKE page keeps the take in slot 3 (a WAIT word for the long gap)",
          bool(saved) and int(saved.group(2)) == int(saved.group(1)) + 1, saved and saved.groups())
    check("after the RAM is cleared, PLAY has nothing to play",
          not [e for e in take_events(out) if 22800 <= e[0] < 23000])
    check("SEL loads slot 3: the same events and length", bool(loaded) and loaded.groups() == (saved.group(1), "21000"),
          loaded and loaded.groups())
    ev = take_events(out)
    first = [(t - 22500 + 21000 - 21000, a, b, c) for t, a, b, c in ev if t < 22500]
    t0 = 23100
    second = [(t - t0, a, b, c) for t, a, b, c in ev if t0 <= t < t0 + 21000]
    rec = [(t - 1500, a, b, c) for t, a, b, c in [(1500, 1, 60, 127), (1600, 4, 70, 0), (1700, 6, 0, 2), (1800, 5, 0, 80),
                                                  (1900, 2, 60, 0), (21900, 1, 64, 127), (22000, 2, 64, 0)]]
    check("the loaded take plays every event (notes, CC, knob, bend) at its millisecond",
          second == rec, f"{second} vs {rec}")
    check("saving a take leaves the patch library whole: after the reboot slot 1 reads back (30 0)",
          re.search(r"^\s*228\d\d ms  MIDI out BF 48 0$", out, re.M) is not None)

    # -- the knobs go out as CCs; LOCAL OFF silences the FM-1 (it only sends)
    out = run([
        "300 enc 2 2",                            # PULSE 1 DUTY 12.5% -> 50%: CC 70
        "400 btn 4", "500 enc 2 1",             # PULSE 2 DUTY 50% -> 75%: CC 71
        "600 btn 5", "700 enc 2 3",             # MOD DEPTH +3: CC 77
        f"1000 keys {KEY(7)}", "1500 keys 0",  # sound (LOCAL ON)
        "2000 btn 7", "2050 btn 7", "2100 enc 3 -1",   # GLO again (MASTER page): LOCAL OFF
        f"2500 keys {KEY(7)}", "3000 keys 0",  # silent, but the notes go out
    ], "local", 3300)
    ccs = [(int(t), int(c), int(v)) for t, c, v in re.findall(r"^\s*(\d+) ms  MIDI out B0 (\d+) (\d+)", out, re.M)]
    c70 = [c for c in ccs if c[1] == 70]
    c71 = [c for c in ccs if c[1] == 71]
    c77 = [c for c in ccs if c[1] == 77]
    check("a knob goes out as its CC, paced (PULSE 1 DUTY -> CC 70, value >> 5 = the duty)",
          bool(c70) and c70[-1][2] >> 5 == 2 and len(ccs) <= 8, ccs)
    check("PULSE 2 DUTY -> CC 71 (3), MOD DEPTH -> CC 77 (value >> 3 = the depth)",
          bool(c71) and c71[-1][2] >> 5 == 3 and bool(c77) and c77[-1][2] >> 3 >= 3, ccs)
    w = wave.open(str(OUT / "take_local.wav"))
    fr = w.readframes(w.getnframes())
    pcm = struct.unpack(f"<{len(fr) // 2}h", fr)

    def peak(a, b):
        return max(abs(x) for x in pcm[a * 88:b * 88])   # 44.1 frames a ms, 2 channels
    check("LOCAL ON: the keys sound", peak(1050, 1450) > 1000, peak(1050, 1450))
    check("LOCAL OFF: silent", peak(2550, 2950) == 0, peak(2550, 2950))
    check("LOCAL OFF: the notes still go out", (2500, True, 60) in notes_out(out), notes_out(out, 2400))

    print(f"\n{'FAILED' if failed else 'all passed'}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
