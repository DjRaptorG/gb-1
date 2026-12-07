# M-VAVE FM-1 V15 (recovery image)

`FM-1_015.fwsc` is M-VAVE's own FM-1 firmware V15, unmodified. GB-1's install page (`install.html`) offers it as
"Restore stock M-VAVE V15" and checks its SHA-256 before anything is sent to the FM-1.

| | |
| --- | --- |
| File | `FM-1_015.fwsc`, 699,956 bytes, identity `FM-1_015` |
| SHA-256 | `db1642b2b6fa5c2cccb11ffd13878068bb28601678d3644049f99dc40e7edb8a` |
| Source | [m-vave/fm1_open](https://github.com/m-vave/fm1_open), `sdk/firmware/FM-1_015.fwsc`, commit `4c7496daac04a95ff10d1afdcc8f9ead2dbabc41` (2026-10-21) |
| Cross-check | the same SHA-256 is pinned as M-VAVE's V15 by the official FM1 Open workbench (`sdk/WebUpdate.js`) and by CRT-4's installer |
| Copyright | 珠海笙科智能科技有限公司 (M-VAVE) |
| Licence | Apache License 2.0 (`LICENSE-Apache-2.0.txt` here) |

M-VAVE's terms for this file, from `THIRD_PARTY.md` in m-vave/fm1_open:

> The boot/update files in `sdk/tools/pack/` (`uboot.boot`, `ota.bin`, `cfg_tool.bin`, `boot-config.bin`) and the
> recovery image `sdk/firmware/FM-1_015.fwsc` are distributed by M-VAVE under the Apache License, Version 2.0. That
> license permits use, modification and redistribution, including binary redistribution for commercial or
> non-commercial purposes, subject to its terms.

This file is not part of GB-1 and is not under GB-1's GPL-3.0. It is redistributed here unmodified, only so the
install page can fetch it from the same origin. M-VAVE's own updater and workbench are at
<https://open.m-vave.com/fm1-workbench> and <https://www.m-vave.com/download>.

Note: on 2026-12-07 the download link on M-VAVE's site
(`yms-file-store.oss-cn-hongkong.aliyuncs.com/software/firmware/FM-1.fwsc`) served a different file, identity
`FM-1_016` (718,196 bytes, SHA-256 `d017fb65e70aca97ee29d944470c3515a74581df5c0576bf70de917c7b2b61d5`), which has
no licence statement next to it, so it is not redistributed here.
