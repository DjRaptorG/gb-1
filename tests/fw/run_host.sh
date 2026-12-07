#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# Run the app on this computer (tests/fw/host.c, Dinghy's host mode as SID-1 has it): build/host/gb1.wav and the
# screens as PNG. Extra arguments: a script file (see tests/fw/host.c).
set -e
cd "$(dirname "$0")/../.."
mkdir -p build/host
cc -O2 -Wall -Wno-unused-function -DGB1_HOST -DAPP_VER="\"${APP_VER:-dev}\"" -Ifirmware/src -Ifirmware/gen \
    -o build/host/gb1 firmware/src/gb1.c firmware/src/gb_apu.c
build/host/gb1 build/host/gb1 "$@"
python3 - <<'PY'
from pathlib import Path
from PIL import Image
for p in sorted(Path("build/host").glob("*-*.ppm")):
    Image.open(p).resize((480, 480), Image.NEAREST).save(p.with_suffix(".png"))
    p.unlink()
    print("screen ->", p.with_suffix(".png"))
PY
