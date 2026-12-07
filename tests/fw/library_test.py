#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
# Adapted from SID-1's tests/library_test.py (putchdev); GB-1's changes Copyright (C) 2026 Amy (DjRaptorG) and Rai
"""The page's protocol (README.md "Firmware: patch transfer", SID-1's docs/MIDI.md with GB-1's 64-byte frame) in the
host build of firmware/src/gb1.c: patches written to slots and read back, refused when damaged, made safe, kept in
flash across a reload, emptied; a patch played as the current one; the version; the FM-1 telling the page its patch
changed; program change and the CC map. Adapted from SID-1's tests/library_test.py.
  tests/fw/library_test.py"""
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "build/host"
SIZE = 64


def patch_bytes(name="TESTPAT"):
    """a valid GB-1 frame with the top bit set in several bytes (js packPatch's layout)"""
    b = list(name.encode().ljust(12, b" "))
    b += [0x7F, 0x52, 0x1A, 0xD5, 0x23, 10, 0xF4, 0x05, 4, 0, 0xC8, 0x13, 0, 0x0C, 0xFB, 8, 60, 0x23, 200, 0xFF, 0x03, 0x10, 0]
    b += [0x01, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF, 0xFE, 0xDC, 0xBA, 0x98, 0x76, 0x54, 0x32, 0x10]
    b += [0xA3, 0x2A, 0x13, 20, 3, 0x2B, 16, 40, 0x31, 0, 4, 7, 0]
    assert len(b) == SIZE, len(b)
    return b


def frame(begin, target, data, sum_fix=0):
    m = [(begin, target)]
    for v in data:
        m += [(0x52, v & 0x7F), (0x53, v >> 7)]
    s = (sum(data) + sum_fix) & 0x3FFF
    return m + [(0x54, s & 0x7F), (0x55, s >> 7)]


def run(events):
    """build the host app and run the events (CCs on channel 16, ("wait", ms), ("enc", id, steps), ("midi", st, d1,
    d2)); the FM-1's channel 16 CCs, in order"""
    script, t = [], 100
    for e in events:
        if e[0] == "wait":
            t += e[1]
            continue
        if e[0] == "enc":
            script.append(f"{t} enc {e[1]} {e[2]}")
        elif e[0] == "midi":
            script.append(f"{t} midi {e[1]:#x} {e[2]} {e[3]}")
        else:
            script.append(f"{t} midi 0xBF {e[0]} {e[1]}")
        t += 1
    script.append(f"{t + 300} end")
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / "library_script.txt"
    path.write_text("\n".join(script) + "\n")
    exe = OUT / "gb1_test"
    subprocess.run(["cc", "-O2", "-Wall", "-Wno-unused-function", "-DGB1_HOST", '-DAPP_VER="dev"',
                    "-Ifirmware/src", "-Ifirmware/gen", "-o", str(exe), "firmware/src/gb1.c", "firmware/src/gb_apu.c"],
                   cwd=ROOT, check=True)
    out = subprocess.run([str(exe), str(OUT / "library"), str(path)], cwd=ROOT, check=True,
                         capture_output=True, text=True).stdout
    return [(int(a), int(b)) for a, b in re.findall(r"MIDI out BF (\d+) (\d+)", out)]


def dump(replies, begin, slot):
    """a dump (begin slot, 32/33 pairs, 34 35) from the replies: its bytes, None for an empty slot (36)"""
    for i, (d1, d2) in enumerate(replies):
        if d1 == 0x36 and d2 == slot and begin == 0x30:
            return None
        if d1 == begin and d2 == slot:
            data, j = [], i + 1
            while replies[j][0] != 0x34:
                lo, hi = replies[j], replies[j + 1]
                assert lo[0] == 0x32 and hi[0] == 0x33, "dump pairs"
                data.append(lo[1] | hi[1] << 7)
                j += 2
            s = replies[j][1] | replies[j + 1][1] << 7
            assert s == sum(data) & 0x3FFF, "dump sum"
            return data
    raise AssertionError(f"no dump {begin:#x} {slot}")


def after(replies, msg):
    return replies[replies.index(msg):]


def main():
    failed = 0

    def check(what, ok):
        nonlocal failed
        print(("  ok    " if ok else "  FAIL  ") + what)
        failed += not ok

    p = patch_bytes()
    wild = patch_bytes("wild")
    wild[16] = 0xF7      # duty 15 -> 3
    wild[59] = 0xF0      # arp count 15 -> 4, speed 0 -> 1
    wild[61] = 0x7F      # arp note 127 -> 48
    ev = [(0x1F, 0)]
    ev += frame(0x5B, 40, p) + frame(0x5B, 41, p, 1) + frame(0x5B, 42, p[:-1]) + frame(0x5B, 43, wild)
    ev += [(0x5C, 40), (0x5C, 41), (0x5C, 42), (0x5C, 43), (0x5C, 0), (0x5C, 29)]
    ev += [(0x4E, 0), ("wait", 100), (0x4C, 0), ("wait", 50), (0x5C, 40)]
    ev += [(0x5E, 40), ("wait", 5), (0x5C, 40)]
    ev += frame(0x50, 7, patch_bytes("PLAYED")) + [("wait", 300), (0x5D, 0)]
    ev += [("wait", 300), ("enc", 6, 1), ("wait", 400)]
    ev += [("midi", 0xC0, 3, 0), ("wait", 300), ("midi", 0xB0, 70, 0), ("wait", 300), (0x5D, 0)]
    r = run(ev)

    check("version: GB-1 (1B 3), a DEV build (1C 127)", r[:2] == [(0x1B, 3), (0x1C, 127)])
    check("slot 40 taken", (0x3E, 40) in r)
    check("bad sum refused", (0x3F, 41) in r and (0x3E, 41) not in r)
    check("short frame refused", (0x3F, 42) in r and (0x3E, 42) not in r)
    first = r[:r.index((0x6E, 0x4E))]
    check("slot 40 reads back as sent", dump(first, 0x30, 40) == p)
    check("refused slots stay empty", dump(first, 0x30, 41) is None and dump(first, 0x30, 42) is None)
    w = dump(first, 0x30, 43)
    check("a wild frame is made safe: name upper case, duty 3, 4 arp notes, speed 1, note +48",
          w is not None and bytes(w[:4]) == b"WILD" and w[16] >> 4 == 3 and w[59] == 0x41 and w[61] == 48)
    zero = dump(first, 0x30, 0)
    check("slot 0 is the factory THIN LEAD", zero is not None and bytes(zero[:9]) == b"THIN LEAD")
    check("slot 29 (past the 29 factory patches) is empty", dump(first, 0x30, 29) is None)
    check("kept in flash", (0x4D, 0) in r)
    reload = after(r, (0x4C, 0))
    check("slot 40 survives a reload", dump(reload, 0x30, 40) == p)
    emptied = after(reload, (0x3D, 40))
    check("emptied slot reads empty", dump(emptied, 0x30, 40) is None)
    check("a patch to play is taken", (0x56, 7) in r)
    playing = dump(after(r, (0x56, 7)), 0x37, 7)
    check("the patch playing reads back, as slot 7's", playing == patch_bytes("PLAYED"))
    check("... and as edited (38 1)", (0x38, 1) in after(r, (0x56, 7)))
    tail = after(r, (0x38, 1))
    tells = [x for x in tail if x[0] == 0x3C]
    check("PRESETS on the FM-1: 28 and 3C the new slot (8)", (0x28, 8) in tail and tells[:1] == [(0x3C, 8)])
    check("program change 3: 28 3, then 3C 3", (0x28, 3) in tail and (0x3C, 3) in tells)
    last = dump(after(r, (0x3C, 3)), 0x37, 3)
    check("CC 70 (CH1 duty) edits the patch playing: duty 0, edited", last is not None and last[16] >> 4 == 0 and r[-1] == (0x38, 1))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
