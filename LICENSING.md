# Licensing

GB-1 is free software under the GNU General Public License, version 3 only (`GPL-3.0-only`, full text in `LICENSE`).
If you give someone a firmware built from it, give them its complete source under the same licence too.

## Who made what

| | |
| --- | --- |
| The FM-1 platform: `firmware/hal/`, `firmware/loader/`, `firmware/crt0.S`, `firmware/app.ld`, `firmware/src/` (`usb.c`, `midi_uart.c`, `ota.c`, `recovery.c`, `lcd.c`, `gfx.c`, `libc.c`, `bootguard.h`, `uac_fir.h`), `tools/build.py`, `tools/fm1_install.py`, `tools/fm1pkg_make.py`, `tools/lz4blk.py`, `tools/get_toolchain.sh`, `build.sh` | Copyright (C) 2026 Leo Kuroshita (@kurogedelic), Hügelton Instruments ([Felucca](https://github.com/hugelton/Felucca)), with the changes of [SLOOP](https://github.com/isod89/sloop-fm1) (isod89), as kept in putchdev's [SID-1](https://github.com/putchdev/sid-1) 1.0.1 (commit d73d09d) |
| The wiring `firmware/src/platform.c`, the host mode `tests/fw/host.c`, `docs/API.md`, `docs/RULES.md` | zvenson ([Dinghy](https://github.com/zvenson/dinghy)), with OPN-1's and SID-1's changes (putchdev) |
| `tools/gen_font.py`; the write-queue audio pattern, the library store and the channel 16 patch protocol in `firmware/src/gb1.c`; `tests/fw/library_test.py` and `tests/fw/run_host.sh`, adapted | The SID-1 authors (putchdev) |
| The FM-1 update protocol and package reader for the browser, `js/vendor/fm1ota.js` and `js/vendor/fm1pkg.js`, unmodified, as published in [CRT-4](https://github.com/devrvega/CRT-4) (commit 661fc79) | Copyright (C) 2026 Leo Kuroshita (@kurogedelic), Hügelton Instruments ([Felucca](https://github.com/hugelton/Felucca)) |
| GB-1's own code: `firmware/src/gb_apu.c`, `gb_apu.h`, `gb1.c`, `gb1_take.c`, `gb1_step.c`, `gb1_chain.c`, `gb1_pitch.h`, the generated `gb1_tables.h`, `gb1_factory.h` and `gb1_demo.h`, `tools/gen_gb_tables.py`, `tools/gen_factory.mjs`, `tools/demo_korobeiniki.mjs` and `tools/render-demo-song.mjs`, `docs/DEMO.md`, `tests/fw/seq_test.py`, `tests/fw/apu_test.c`, `tests/fw/gen_apu_ref.mjs`, `tests/fw/run_tests.sh`, `tests/fw/take_test.py`, the web synth and installer (`index.html`, `install.html`, `css/`, `js/` but `js/vendor/`, `tests/*.test.mjs`, `tools/render-demos.mjs`) | Copyright (C) 2026 Amy (DjRaptorG) and Rai |

GB-1's changes to the platform files: its name, USB product string and identity (`platform.c`, `usb.c`,
`tools/build.py`), its flash store address and take area (`platform.c`), the host build switch (`platform.c`, `tests/fw/host.c`),
and the app it builds (`tools/build.py`, `build.sh`). Their copyright and SPDX headers are kept as they were.

None of SID-1's SID chip emulation (`sid.c`, `sid.h`, `sid_tables.h`, reSID) is in GB-1.

The demo song (`tools/demo_korobeiniki.mjs` and the files written from it): the melody is Korobeiniki, a
traditional Russian folk song (1861), in the public domain; the arrangement is original, by Amy (DjRaptorG) for
GB-1, under GPL-3.0. It is not the Tetris arrangement.

## Third-party material

| What | Licence | Where |
| --- | --- | --- |
| Press Start 2P by CodeMan38 (The Press Start 2P Project Authors), rendered into `firmware/gen/felucca_font.h` by `tools/gen_font.py` | SIL OFL 1.1 | `assets/fonts/PressStart2P-OFL.txt` |
| M-VAVE FM-1 V15 recovery image `firmware/stock/FM-1_015.fwsc`, unmodified, from [m-vave/fm1_open](https://github.com/m-vave/fm1_open) (commit 4c7496d). Not part of GB-1 and not under its GPL; offered by the install page as "Restore stock M-VAVE V15" | Apache-2.0, Copyright 珠海笙科智能科技有限公司 (M-VAVE) | `firmware/stock/LICENSE-Apache-2.0.txt`, `firmware/stock/README.md` |
| JieLi AC79 SDK: `uboot.boot`, `cfg_tool.bin`, `eq_cfg_hw.bin` are read from your SDK checkout at build time and placed in the package; no SDK files are in this tree | Apache-2.0 | <https://gitee.com/Jieli-Tech/fw-AC79_AIoT_SDK> |

## No warranty

GB-1 comes with no warranty, as sections 15 and 16 of the GPL set out. Installing it on an FM-1 is done at the
owner's own risk, and its authors accept no responsibility for damaged or unusable devices.

## Trademarks

"Game Boy" is a trademark of Nintendo. "Felucca" and "Hügelton Instruments" are names of Hügelton Instruments;
"M-VAVE" and "FM-1" belong to their owners. GB-1 is not made or endorsed by any of them.
