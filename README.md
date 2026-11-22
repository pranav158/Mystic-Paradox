<p align="center">
  <img src="docs/assets/banner.webp" alt="Mystic Paradox — open-source Dauntless server project" width="100%">
</p>

<h1 align="center">Mystic Paradox</h1>

<p align="center">
  <b>Open-source private server for Dauntless</b> — play Dauntless 1.14.7 again on the official Mystic Paradox
  server, or run a server of your own.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-blue"></a>
  <a href="docs/DAUNTLESS_1_14_7_PORT.md"><img alt="Dauntless: 1.14.7" src="https://img.shields.io/badge/Dauntless-1.14.7-orange"></a>
  <a href="https://github.com/pranav158/Mystic-Paradox/releases"><img alt="Launcher: download" src="https://img.shields.io/badge/launcher-download-brightgreen"></a>
  <img alt="Platform: Windows x64" src="https://img.shields.io/badge/platform-Windows%20x64-lightgrey">
  <img alt="Status: rewrite in progress" src="https://img.shields.io/badge/status-rewrite%20in%20progress-yellow">
  <a href="https://discord.gg/e3HuAZGdU3"><img alt="Discord: join the server" src="https://img.shields.io/badge/Discord-join%20the%20server-5865F2?logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="#-mystic-paradox-is-being-rewritten">The rewrite</a> ·
  <a href="#-play-on-the-official-server">Play</a> ·
  <a href="#-whats-in-the-game">What works</a> ·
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

## 🔧 Mystic Paradox is being rewritten

> [!IMPORTANT]
> Mystic Paradox is being rebuilt from the ground up: the server stack, the launcher, realms, game performance and parts
> of the game side. The new code is written from scratch and does not reuse the old code this project started from. The
> official server keeps running while the work goes on.
>
> **Some of the new code may be published here from time to time; what is published, and when, is up to the
> maintainer.** The official server runs newer code than `main`, and `main` holds the latest public version.

If you use code from this project, keep the credits and follow the [license](#-license-and-credits), also for code that
has been refactored or rewritten with tools.

### What this repository will not contain

- **Game files, assets and game data** — nothing from the game, nothing extracted from it, and no SDK.
- **Our own art and content** — new models, armour, animations, icons and other assets made for the official server
  are not published here.
- **Server infrastructure** — the official server's hosting, deployment and moderation tools.
- **Anti-cheat** and other parts whose purpose depends on not being public.

## 🎮 Play on the official server

1. **Install Dauntless 1.14.7** from Epic with your own account — [Installing Dauntless](docs/INSTALLING_DAUNTLESS.md).
2. **Download the Mystic Paradox launcher** from the [Releases](https://github.com/pranav158/Mystic-Paradox/releases)
   page and install it. It keeps itself and the game's runtime up to date. Each release lists the installer's
   SHA-256 in `SHA256SUMS` if you want to check your download.
3. **Create your account** in the launcher, with an email and a password or through Discord.
4. **Point the launcher at your Dauntless folder and press Play.**

Questions, news and help are on our [Discord server](https://discord.gg/e3HuAZGdU3).

## ✨ What's in the game

Everything here runs on the official server today.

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
- **Graphics:** NVIDIA **DLSS** upscaling, turned on in the launcher's settings. The DLSS module is not part of this
  repository.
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

The current layout; it will change with the rewrite.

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

Pull requests are welcome. While the rewrite is in progress, a change to a part that is being rewritten may not be
merged; ask on Discord first. Never submit game files, leaked source or secrets. Project support is not provided on
Reddit.

## 🕰️ History

| When | What |
|---|---|
| **July 2026** | Mystic Paradox starts from **Undaunted**, a private server stack for Dauntless 1.4.4, used as the upstream |
| **July 2026** | The stack is ported to **Dauntless 1.12.0**: backend and game runtime moved to the newer game build |
| **October 2026** | Ported again to **Dauntless 1.14.7**, the game's final release; Paradox realms (player-hosted hubs and hunts) go live |
| **November 2026** | The rewrite begins: the whole project is rebuilt with new code |

## 📜 License and credits

[AGPL-3.0-only](LICENSE), with additional terms in [ADDITIONAL_TERMS.md](ADDITIONAL_TERMS.md) — details in
[Scope and legal](docs/SCOPE_AND_LEGAL.md).

- Upstream: **[Undaunted](https://github.com/SyST3MDeV/Undaunted)** by gwog / Gregory Morford (AGPLv3), the
  Dauntless 1.4.4 server stack this project started from. Mystic Paradox ported that stack to Dauntless 1.12.0 and
  then to 1.14.7.
- The rewrite replaces the whole project with new code, not only the parts that came from Undaunted.
- **Mystic Paradox** is a separate community project with substantial independent changes, maintained
  by **Mystic / Pranav Karande**.
- Development assistance: [Claude](https://www.anthropic.com/claude) (Anthropic).
- DLSS upscaling uses **NVIDIA DLSS**. NVIDIA and DLSS are trademarks and/or registered trademarks of NVIDIA
  Corporation in the U.S. and other countries.

Full provenance in [NOTICE.md](NOTICE.md).

<p align="center"><sub>Made by the community, for the Slayers who aren't ready to say goodbye. 🗡️</sub></p>
