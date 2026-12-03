# NOTICE

## What this repository holds

The source here is the code Mystic Paradox released before 10 November 2026, under AGPL-3.0. Later releases are not
published here and are not open source.

The code is licensed as a whole under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`), with additional
terms under AGPLv3 Section 7 applying to the Mystic Paradox contributions only (see `ADDITIONAL_TERMS.md`).
Third-party parts keep their own licences: AMD FidelityFX Super Resolution 2.2 (MIT), the parts of the runtime loader
that come from coldloader-proxy (LGPL-3.0) and MinHook (BSD 2-Clause); see below.

## The backend and the runtime

The backend and runtime began as a modified version of Undaunted (AGPL-3.0). The code in this repository is that
version, as released before 10 November 2026. Mystic Paradox has since rewritten the codebase. What stays the same is
what the game itself defines: its endpoints, request and reply formats, status codes and engine hooks. Any server for Dauntless has to match these. They
belong to the game, not to Undaunted, and the 1.14.7 hooks are our own reverse-engineering work.

### Modification notice (AGPLv3 §5)

The code in this repository is a modified version of Undaunted.

- Original project: Undaunted by gwog :3 / Gregory Morford (SyST3MDeV)
  - Copyright (C) 2026 gwog :3 (SyST3MDeV)
  - Upstream: https://github.com/SyST3MDeV/Undaunted
  - Licensed under AGPL-3.0-only.
- Modified work: Mystic Paradox by Pranav Karande, from 5 July 2026
  - Copyright (C) 2026 MysticFox / Pranav Karande
  - Repository: https://github.com/pranav158/Mystic-Paradox

Undaunted provided the initial private-server implementation (reverse-engineered against the `1.4.4_shipping`
build). Its copyright notices are retained in the headers of the source files it originated, as the AGPL requires.

Work by Pranav Karande includes, among other things:

- Ports of the backend and the injected runtime from `1.4.4` to `1.12.0` (UE 4.26.2, changelist 392819) and then to
  `1.14.7` (changelist 647472), including hook re-offsetting and protocol updates.
- The MongoDB persistence layer (off SQLite) and its repository contracts.
- In-process HTTPS redirect and TLS termination in place of the previous nginx proxy.
- Launcher sign-in, Discord sign-in and linking, and signed launcher and runtime updates.
- Realtime XMPP presence and chat services.
- Progression, inventory, store, matchmaking, party and guild systems.
- Paradox realms: player-hosted hubs and hunts over the co-op transport.

## The launcher, the transport and the runtime loader

The launcher (`ParadoxLauncher`), the co-op transport (`ParadoxTransport`) and the runtime loader
(`tools/RuntimeLoader`) are our own work; the loader builds on coldloader-proxy, whose licence still covers its parts.
Versions released before 10 November 2026 were published under AGPL-3.0, and those copies keep that licence. From
10 November 2026 they are rewritten, proprietary, and no longer offered under the AGPL.

### Runtime loader

`tools/RuntimeLoader` is derived from [coldloader-proxy](https://github.com/denuvosanctuary/coldloader-proxy), which
is licensed under the GNU Lesser General Public License v3.0. Its licence is kept at `tools/RuntimeLoader/LICENSE`.

## Third-party components

- **AMD FidelityFX Super Resolution 2.2** (`ParadoxRuntime/fsr/ffx-fsr2-api`): included under its own MIT licence,
  `ParadoxRuntime/fsr/ffx-fsr2-api/LICENSE.txt` (Copyright (c) 2022-2023 Advanced Micro Devices, Inc.).
- **libjuice** (the co-op transport's ICE, STUN and TURN client, MPL-2.0): not stored here;
  `ParadoxTransport/prepare-dependencies.ps1` downloads the pinned release.
- **MinHook** (`ParadoxRuntime/MinHook`, Copyright (C) 2009-2017 Tsuda Kageyu): BSD 2-Clause licence, kept in its
  source headers.

## Not included

- **NVIDIA DLSS and Reflex** are not included: NVIDIA's licence (section 4(e)) does not allow its
  SDK to become subject to an open-source licence such as the AGPL, so they are kept in a separate module that is not part of this repository.
- **The game:** Dauntless, its files, assets and the SDK headers belong to Phoenix Labs and its owners and are not
  distributed here. Nor is any game data extracted from it, such as store or catalogue tables. See `README.md` and
  `docs/` for generating the SDK and the game data from your own installation.
- Credentials, certificates and private keys. Configuration is provided as `.env.example` templates only.

The repository does contain interoperability information (protocol and endpoint names, catalog identifiers, class
names, engine hook offsets), as any compatibility layer must.

AMD and FidelityFX are trademarks of Advanced Micro Devices, Inc. NVIDIA, DLSS and Reflex are trademarks and/or
registered trademarks of NVIDIA Corporation in the U.S. and other countries.
