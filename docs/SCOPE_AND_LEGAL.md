# Scope, legal and responsible use

Mystic Paradox is an unofficial, community-developed preservation project. It is not affiliated with,
endorsed by, or sponsored by Phoenix Labs, Epic Games, Forte Labs, or any current or former Dauntless
rights holder.

## What is not included

The source here is the code Mystic Paradox released before 10 November 2026, under AGPL-3.0. Later releases are not
published here and are not open source.

This repository contains **source code only**. For legal reasons it does not ship, and will never ship:

- the game client or any game binaries or packaged assets. Dauntless, its files, assets and the SDK headers belong to
  Phoenix Labs and its owners and are not distributed here;
- the generated Unreal Engine SDK (Dumper-7 output);
- **bulk extracted game-data tables** — progression, hunt tables, store, Slayer's Path and so on. These
  are Phoenix Labs content; you generate them from your own installation;
- NVIDIA DLSS and Reflex: NVIDIA's licence (section 4(e)) does not allow its SDK to become subject to
  an open-source licence such as the AGPL, so they are kept in a separate module that is not part of this repository;
- any credentials, TLS certificates or private keys.

The Node.js services (`ParadoxBackend`, `ParadoxDirector`) compile and test without any of the above:
synthetic `*.example.json` placeholders let them build and smoke-test. The C++ projects
(`ParadoxRuntime`, `tools/CatalogExporter`) need a locally generated Dumper-7 SDK from your own
installation and do not build from a fresh clone alone. Real game data must be generated locally in
all cases — see [Generating the SDK](GENERATING_SDK.md) and [Generating game data](GENERATING_GAME_DATA.md).

### Scope of this claim

This repository does not distribute the game client, packaged game assets, generated SDK headers or
bulk extracted game-data tables. It does necessarily contain interoperability information —
protocol and endpoint names, catalog identifiers, class names and engine hook offsets — as any
compatibility layer must. Users must generate the required compatibility data from their own lawful
installation.

## Responsible development

This project is intended for preservation, interoperability research, education and privately
operated community play. Do not use it to access systems without authorization, interfere with
official or third-party services, impersonate an official Dauntless service, or mislead users about
its unofficial status. Operators are responsible for complying with the laws that apply where they
operate.

## License

The code in this repository, released before 10 November 2026, is licensed under the **GNU Affero General Public
License, version 3 only** (`AGPL-3.0-only`); see [LICENSE](../LICENSE). Additional terms under AGPLv3 Section 7 apply
to the Mystic Paradox contributions — see [ADDITIONAL_TERMS.md](../ADDITIONAL_TERMS.md). Original Undaunted copyright
notices are kept in the source-file headers as the AGPL requires; full provenance is in [NOTICE.md](../NOTICE.md).

Third-party parts keep their own licences: AMD FidelityFX Super Resolution 2.2 is included under its own MIT licence
(`ParadoxRuntime/fsr/ffx-fsr2-api/LICENSE.txt`), the runtime loader builds on coldloader-proxy, whose LGPL-3.0 licence
still covers its parts (`tools/RuntimeLoader/LICENSE`), and MinHook keeps its BSD 2-Clause licence.

The launcher, the co-op transport and the runtime loader are our own work. Versions released before 10 November 2026
were published under AGPL-3.0, and those copies keep that licence. From 10 November 2026 they are rewritten,
proprietary, and no longer offered under the AGPL.

If you operate a modified version that users interact with over a network, you are responsible for
meeting the AGPLv3 source-availability requirements.

Contributions to covered components are distributed under the same license. Please describe the scope
of your change, keep unrelated changes separate, and do not submit proprietary game files, leaked
source or secrets. Acceptance is not guaranteed.

## No warranty

This software is provided without any warranty, to the extent permitted by applicable law. Use it at
your own risk.
