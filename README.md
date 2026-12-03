<p align="center">
  <img src="docs/assets/banner.webp" alt="Mystic Paradox — Dauntless private server project" width="100%">
</p>

<h1 align="center">Mystic Paradox</h1>

<p align="center">
  <b>Private server for Dauntless</b> — play Dauntless 1.14.7 again on the official Mystic Paradox server. This
  repository holds the code released before 10 November 2026, under AGPL-3.0.
</p>

<p align="center">
  <a href="NOTICE.md"><img alt="License: AGPL-3.0-only, code before 10 November 2026" src="https://img.shields.io/badge/license-AGPL--3.0--only%20(before%2010%20Nov%202026)-blue"></a>
  <a href="docs/DAUNTLESS_1_14_7_PORT.md"><img alt="Dauntless: 1.14.7" src="https://img.shields.io/badge/Dauntless-1.14.7-orange"></a>
  <a href="https://github.com/pranav158/Mystic-Paradox/releases"><img alt="Launcher: download" src="https://img.shields.io/badge/launcher-download-brightgreen"></a>
  <img alt="Platform: Windows x64" src="https://img.shields.io/badge/platform-Windows%20x64-lightgrey">
  <a href="https://discord.gg/e3HuAZGdU3"><img alt="Discord: join the server" src="https://img.shields.io/badge/Discord-join%20the%20server-5865F2?logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="#-what-this-repository-holds">This repository</a> ·
  <a href="#-play-on-the-official-server">Play</a> ·
  <a href="#-on-the-official-server">Official server</a> ·
  <a href="#-host-your-own-server">Host your own</a> ·
  <a href="#-documentation">Docs</a> ·
  <a href="docs/FAQ.md">FAQ</a> ·
  <a href="#-community-and-help">Community</a>
</p>

<div align="center">
  <table>
    <tr>
      <td align="center" width="680">
        <br>
        <a href="https://discord.gg/e3HuAZGdU3"><img src="https://cdn.simpleicons.org/discord/5865F2" width="72" alt="Discord"></a>
        <h2>Join the Mystic Paradox Discord</h2>
        <p>Server news and updates, help with the launcher, and other Slayers to hunt with.</p>
        <a href="https://discord.gg/e3HuAZGdU3"><img alt="Join our Discord server" src="https://img.shields.io/badge/Join%20our%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" width="340"></a>
        <br><br>
      </td>
    </tr>
  </table>
</div>

> [!IMPORTANT]
> Unofficial and community-developed. Not affiliated with, endorsed by, or sponsored by Phoenix Labs,
> Epic Games, Forte Labs, or any current or former Dauntless rights holder. This repository ships
> **source code only** — no game files, SDK, game data or assets.

## 📦 What this repository holds

> [!IMPORTANT]
> The source here is the code Mystic Paradox released before 10 November 2026, under AGPL-3.0. Later releases are not
> published here and are not open source.

The official server runs a newer, rewritten version that is not published here. If you use code from this project, keep
the credits and follow the [license](#-license-and-credits), also for code that has been refactored or rewritten with
tools.

### What this repository does not contain

- **Game files, assets and game data** — Dauntless, its files, assets and the SDK headers belong to Phoenix Labs and its
  owners and are not distributed here. Nothing extracted from the game either, such as store or catalogue tables.
- **Our own art and content** — new models, armour, animations, icons and other assets made for the official server.
- **Anti-cheat** and other parts whose purpose depends on not being public.
- **NVIDIA DLSS and Reflex** — NVIDIA's licence (section 4(e)) does not allow its SDK to become
  subject to an open-source licence such as the AGPL, so they are kept in a separate module that is not part of this repository. AMD FidelityFX Super
  Resolution 2.2 is included under its own MIT licence.

## 🎮 Play on the official server

1. **Install Dauntless 1.14.7** from Epic with your own account — [Installing Dauntless](docs/INSTALLING_DAUNTLESS.md).
2. **Download the Mystic Paradox launcher** from the [Releases](https://github.com/pranav158/Mystic-Paradox/releases)
   page and install it. It keeps itself and the game's runtime up to date. Each release lists the installer's
   SHA-256 in `SHA256SUMS` if you want to check your download.
3. **Create your account** in the launcher, with an email and a password or through Discord.
4. **Point the launcher at your Dauntless folder and press Play.**

Questions, news and help are on our [Discord server](https://discord.gg/e3HuAZGdU3).

## ✨ On the official server

The official server runs a newer, rewritten version of the Mystic Paradox code that is not published here. This is
what players get there today. It is not a list of what this repository contains.

- **Hubs:** Ramsgate and the Training Grounds.
- **Hunts:** the Shattered Isles and the Hunting Grounds, **Escalations**, **Trials**, **the Gauntlet** and
  **Paradox Isle events**.
- **Together:** parties, also across realms (invite a friend who is in another realm, start a hunt, and you land in
  the same hunt), friends, chat, **guilds** and **leaderboards**.
- **Your Slayer, saved on the server:** loot, XP, weapon levels, reforge, mastery, bounties, **Slayer's Path**, the
  **Hunt Pass**, **loadouts**, **pets** and the in-game store.
- **Paradox realms:** every hub and hunt on the official server is hosted on a player's PC and joined through
  **Mystic Relay**, so the game does not depend on rented game servers. Host a realm of your own from the launcher
  and choose who can join: Solo, Allowlisted or Public. A self-hosted server can run realms too, or classic
  dedicated hubs and hunts.
- **Graphics:** NVIDIA **DLSS** upscaling, turned on in the launcher's settings; the DLSS module is not part of this
  repository. AMD **FSR 2.2** is in this repository's runtime, off unless switched on (see
  [ParadoxRuntime/fsr](ParadoxRuntime/fsr/README.md)).
- **Launcher:** sign in with email or Discord; the launcher and the game's runtime update themselves; install checks;
  and **About → Check this build** confirms that your launcher and its files match the official release.

| Game version | State |
|---|---|
| **Dauntless 1.14.7** (CL `647472`) | ✅ **Live** on the official server; `main` targets 1.14.7 — [progress notes](docs/DAUNTLESS_1_14_7_PORT.md) · [co-op and realms](docs/SELF_HOSTING.md#co-op-hunts-and-paradox-realms) |
| **Dauntless 1.12.0** (CL `392819`) | 🗄️ Legacy, no longer updated — build it from the [`dauntless-1.12.0`](https://github.com/pranav158/Mystic-Paradox/tree/dauntless-1.12.0) tag |

## 🏠 Host your own server

Run Mystic Paradox for yourself and your friends, from source. These steps are for the current code in `main`.

1. **Read the [FAQ](docs/FAQ.md)** — what the project is, what it isn't, and where to get help.
2. **Install Dauntless 1.14.7** from Epic with your own account — [Installing Dauntless](docs/INSTALLING_DAUNTLESS.md).
3. **Generate the SDK** from your own 1.14.7 install — [Generating the SDK](docs/GENERATING_SDK.md).
4. **Generate the game data** from the same install — [Generating game data](docs/GENERATING_GAME_DATA.md).
5. **Deploy and play** — [Self-hosting](docs/SELF_HOSTING.md) walks from source to Ramsgate:
   prerequisites, DNS/TLS, services, launcher and the first acceptance test.

## 📚 Documentation

| Guide | What's inside |
|---|---|
| 🎮 [Installing Dauntless](docs/INSTALLING_DAUNTLESS.md) | Getting the 1.14.7 client from Epic with your own account and Legendary |
| 🏠 [Self-hosting](docs/SELF_HOSTING.md) | Full deployment: prerequisites, configuration helper, ports, validation, troubleshooting |
| 🧩 [Generating the SDK](docs/GENERATING_SDK.md) | Dumping the Unreal SDK with Dumper-7 and building the C++ projects |
| 📦 [Generating game data](docs/GENERATING_GAME_DATA.md) | Exporting the catalogue and tables from your install |
| 🔭 [1.14.7 port](docs/DAUNTLESS_1_14_7_PORT.md) | How the final game release was ported, and what changed along the way |
| ❓ [FAQ](docs/FAQ.md) | Common questions, support and contact |
| ⚖️ [Scope and legal](docs/SCOPE_AND_LEGAL.md) | What isn't included, responsible use, license details |
| 🔒 [Security](SECURITY.md) | Safe configuration and how to report a vulnerability |
| 🖥️ [Launcher](ParadoxLauncher/README.md) · [Update channel](ParadoxLauncher/UPDATE_CHANNEL.md) | Building, signing and publishing the launcher and runtime |

## 🗂️ Repository layout

The layout of the code released before 10 November 2026.

| Folder | What it is |
|---|---|
| [`ParadoxBackend`](ParadoxBackend) | Account and metagame backend (login, characters, inventory, progression, store, party, co-op hunts, Paradox realms…) — Node/TypeScript + MongoDB (or SQLite for a local realm) |
| [`ParadoxDirector`](ParadoxDirector) | Starts and supervises dedicated game servers for hubs and hunts on a self-hosted server |
| [`ParadoxRuntime`](ParadoxRuntime) | C++ DLL loaded into the client and servers to adapt them to the private backend (MSVC + MinHook) |
| [`ParadoxLauncher`](ParadoxLauncher) | Windows launcher: sign-in, servers and realms, install checks, signed runtime updates, game sessions, realm hosting (Tauri) |
| [`ParadoxTransport`](ParadoxTransport) | Co-op transport module: ICE connections with STUN/TURN relays (libjuice) for player-hosted hubs and hunts; Mystic Relay on the official server |
| [`shared/hunt-manifest`](shared/hunt-manifest) | Hunt manifest resolution shared by the backend and the Director |
| [`tools/RuntimeLoader`](tools/RuntimeLoader) | `winmm.dll` proxy that loads the runtime at startup |
| [`tools/CatalogExporter`](tools/CatalogExporter) | Exports compatibility data from your own installation |

## 💬 Community and help

- 💬 **Discord:** [join our server](https://discord.gg/e3HuAZGdU3) for help, announcements and news. You can also
  add the maintainer, **`uwumystic`**; please include a short note with your friend request explaining why you're
  reaching out, so project requests don't get lost among unrelated ones.
- 🐛 **Bugs and feature requests:** open a [GitHub issue](../../issues). Include the component, commit,
  configuration with secrets removed, reproduction steps and logs.
- 🔒 **Security problems:** report them privately — see [SECURITY.md](SECURITY.md).

Pull requests are welcome. The official server runs a newer, rewritten version, so a change here may not reach it;
ask on Discord first. Never submit game files, leaked source or secrets. Project support is not provided on
Reddit.

## 🕰️ History

| When | What |
|---|---|
| **July 2026** | Mystic Paradox starts from **Undaunted**, a private server stack for Dauntless 1.4.4, used as the upstream |
| **July 2026** | The stack is ported to **Dauntless 1.12.0**: backend and game runtime moved to the newer game build |
| **October 2026** | Ported again to **Dauntless 1.14.7**, the game's final release; Paradox realms (player-hosted hubs and hunts) go live |
| **10 November 2026** | Releases from this date on are not open source; this repository keeps the code released before it |

## 📜 License and credits

The source here is the code Mystic Paradox released before 10 November 2026, under AGPL-3.0
([AGPL-3.0-only](LICENSE), with additional terms in [ADDITIONAL_TERMS.md](ADDITIONAL_TERMS.md)). Later releases are
not published here and are not open source. Details in [Scope and legal](docs/SCOPE_AND_LEGAL.md) and
[NOTICE.md](NOTICE.md).

- **Backend and runtime:** they began as a modified version of
  **[Undaunted](https://github.com/SyST3MDeV/Undaunted)** by gwog / Gregory Morford (AGPL-3.0), the Dauntless 1.4.4
  server stack this project started from. The code in this repository is that version, as released before
  10 November 2026. Mystic Paradox has since rewritten the codebase. What stays the same is what the game itself
  defines: its endpoints, request and reply formats, status codes and engine hooks. Any server for Dauntless has to match these. They belong to the game, not to
  Undaunted, and the 1.14.7 hooks are our own reverse-engineering work.
- **Launcher, transport and runtime loader:** our own work; the loader builds on
  [coldloader-proxy](https://github.com/denuvosanctuary/coldloader-proxy), whose licence (LGPL-3.0) still covers its
  parts. Versions released before 10 November 2026 were published under AGPL-3.0, and those copies keep that licence.
  From 10 November 2026 they are rewritten, proprietary, and no longer offered under the AGPL.
- **The game:** Dauntless, its files, assets and the SDK headers belong to Phoenix Labs and its owners and are not
  distributed here.
- **Graphics:** NVIDIA DLSS and Reflex are not included: NVIDIA's licence (section 4(e)) does not
  allow its SDK to become subject to an open-source licence such as the AGPL, so they are kept in a separate module that is not part of this repository.
  AMD FidelityFX Super Resolution 2.2 is included under its own MIT licence.
- **Mystic Paradox** is a separate community project, maintained by **Mystic / Pranav Karande**.
- Development assistance: [Claude](https://www.anthropic.com/claude) (Anthropic).
- AMD and FidelityFX are trademarks of Advanced Micro Devices, Inc. NVIDIA, DLSS and Reflex are trademarks and/or
  registered trademarks of NVIDIA Corporation in the U.S. and other countries.

Full provenance in [NOTICE.md](NOTICE.md).

<p align="center"><sub>Made by the community, for the Slayers who aren't ready to say goodbye. 🗡️</sub></p>
