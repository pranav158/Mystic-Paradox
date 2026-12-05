# Installing Dauntless 1.14.7

Mystic Paradox needs the Windows client of Dauntless 1.14.7 (`rel-1.14.7-Archon`, changelist `647472`). The Mystic
Paradox launcher downloads it for you, with no manual setup, whether you play on the official server or self-host from
the code in this repository. For self-hosting you can also download it yourself with Legendary or a similar tool and
the 1.14.7 manifest: see [Self-hosting: Legendary and the manifest](#self-hosting-legendary-and-the-manifest).

Mystic Paradox never ships game files: the launcher downloads the game from the game's own download servers, the same
files the store gave out, and checks every one of them. The same steps, for players, are on mysticparadox.com:
[Get the game](https://mysticparadox.com/docs/get-the-game).

## Why 1.14.7?

Mystic Paradox runs Dauntless 1.14.7. The Epic Games Launcher, Heroic and Legendary all install 2.1.1, the last build
handed out, which Mystic Paradox does not run. The Mystic Paradox launcher fetches 1.14.7 itself.

## What you need

- Windows 10 or 11, 64-bit.
- About 17 GB free on the drive you install to: the download is 14.9 GB and the installed game 15.4 GB.
- The Mystic Paradox launcher from [mysticparadox.com](https://mysticparadox.com/docs/launcher), and an account in it:
  it asks you to sign in before it downloads the game.

## 1. Install the launcher

Download the launcher from [mysticparadox.com](https://mysticparadox.com/docs/launcher), install it, and sign in or
create an account ([Install the launcher](https://mysticparadox.com/docs/launcher)).

## 2. Download the game

1. On **Home**, press **Download game**.
2. Choose where Dauntless goes. The launcher suggests a `Games\Dauntless` folder on the drive with the most free
   space; **Change folder** picks another.
3. Press **Start download**. The launcher checks every piece before it is written, then every file once more at the
   end. When the card reads **Dauntless is ready**, the game is installed.

You can pause, or close the launcher: the download carries on from where it stopped the next time you open it.

**Already have 1.14.7?** Skip the download: press **Locate my game** and pick the folder that holds `Dauntless.exe`.
The launcher checks that it is 1.14.7.

## 3. Check the result (optional)

The launcher has already checked every file. To confirm the build yourself:

    Get-FileHash -Algorithm SHA256 -LiteralPath 'D:\Games\Dauntless\Archon\Binaries\Win64\Dauntless-Win64-Shipping.exe'

| Check | Expected value |
|---|---|
| `Archon\Binaries\Win64\Dauntless-Win64-Shipping.exe`, SHA-256 | `F3F95FBF22709EF077A11632ED95D675B7209B7E0172D9ECB9BA7D02A1FBB66B` |
| `Version.txt` in the `Dauntless` folder | `dauntless_rel-1.14.7_Shipping_2024-04-01_14-59-21_647472` |
| Number of game files | 611 |
| 1.14.7 manifest, SHA-1 | `aa70748e4c0a776a991f2bac10ad342adaa31476` |

## 4. Self-hosting from this code

Use the same folder for your own server:

- In the launcher you built from this repository, select **Locate game** and choose the `Dauntless` folder, for
  example `D:\Games\Dauntless`. The launcher finds `Archon\Binaries\Win64\Dauntless-Win64-Shipping.exe` and checks
  its hash.
- Generate the SDK and the game data from it: [Generating the SDK](GENERATING_SDK.md) and
  [Generating game data](GENERATING_GAME_DATA.md). [Self-hosting](SELF_HOSTING.md) walks on from there.

Always start the game from a Mystic Paradox launcher.

## Keep it on 1.14.7

Anything that updates Dauntless replaces 1.14.7 with 2.1.1. Don't install, import or update Dauntless in the Epic
Games Launcher, Heroic or Legendary, and don't point them at this folder.

If it happens anyway, or game files are damaged or missing, run **Settings > Verify & repair** in the Mystic Paradox
launcher: it checks every file against 1.14.7 and downloads again only the ones that are missing or wrong.

## Troubleshooting

| Problem | What to do |
|---|---|
| The download stopped or the launcher was closed | Open the launcher and press **Continue download**, or **Try again** if something interrupted it. |
| The launcher refuses the game files when you press Play | Run **Verify & repair**. |
| The executable's SHA-256 differs from step 3 | It is a different build or a modified file: run **Verify & repair**. |

More fixes: [Troubleshooting](https://mysticparadox.com/docs/troubleshooting) on mysticparadox.com.

## Self-hosting: Legendary and the manifest

If you self-host and would rather download the game yourself, you can use the open-source launcher
[Legendary](https://github.com/legendary-gl/legendary), or a similar tool, with the 1.14.7 *manifest*: a small file
(about 1 MB) listing the pieces of the game that Epic's download servers should send. Epic only hands out the manifest
for its current build, 2.1.1. The 1.14.7 manifest was preserved by the community
[Dauntless Manifest Archive](https://github.com/addison2k/DauntlessManifestArchive); Mystic Paradox serves a checked copy
of it. The manifest contains no game content, and the game itself still comes from Epic's servers.

> [!IMPORTANT]
> Legendary signs in to Epic before it downloads, so this route works only with an Epic account that has Dauntless in
> its library, that is, one that added it before the game left the store in May 2025. It can no longer be added.

> [!NOTE]
> Legendary is an external, third-party tool. It is not made, maintained or reviewed by Mystic Paradox, and this
> guide uses it only as one example. Any similar tool that can install an Epic build from a manifest works too, as
> long as it uses the manifest from this guide and the result passes the checks in
> [step 3](#3-check-the-result-optional). Mystic Paradox takes no responsibility for Legendary or any other third-party
> tool, for how it handles your files or your Epic account, or for the results of using it. You use these tools at
> your own risk.

You also need Legendary 0.21.1 or newer, and the same free space as above.

### L1. Get Legendary

Download `legendary_windows_x64.exe` from the
[Legendary releases page](https://github.com/legendary-gl/legendary/releases/latest), put it in a folder of its
own, for example `D:\Tools\Legendary`, and rename it to `legendary.exe`.

Open PowerShell in that folder: open the folder in File Explorer, click the address bar, type `powershell` and
press Enter. Check that Legendary runs:

    .\legendary.exe --version

### L2. Sign in to Epic

    .\legendary.exe auth

A window opens on Epic's sign-in page. Sign in with the account that has Dauntless.

If no window appears, run `.\legendary.exe auth --disable-webview` instead. Your browser opens; after you sign in,
the page shows a short block of text containing an `authorizationCode`. Paste that code into PowerShell when
Legendary asks for it.

The authorization code signs in to your Epic account, so treat it like a password: never post it in an issue,
on Discord or anywhere else. Legendary keeps the session in `%USERPROFILE%\.config\legendary`;
[Signing out](#signing-out) removes it.

### L3. Check that Dauntless is in your library

Epic's internal name for Dauntless is `Jackal`.

    .\legendary.exe info Jackal

If it prints details about Dauntless, continue. It may name 2.1.1 as the current version; that is expected.
If it reports that the game cannot be found, Dauntless is not in this account's library and the next step will
not work.

### L4. Download 1.14.7

Replace `D:\Games` with the folder you want the game in. Legendary creates a `Dauntless` folder inside it.

    .\legendary.exe install Jackal --manifest "https://api.mysticfox.dev/v2/Dauntless_1.14.7.647472.manifest" --base-url "https://egs-cloudfront-chunks.epicgamescdn.com/Builds/Org/o-krlzxj88qrtb69fredeuaf887bl5az/Jackal/default" --base-path "D:\Games" --skip-sdl

Legendary prints the install path and the sizes (about 15,245 MiB to download, 15,756 MiB installed) and asks
whether to continue. Type `y` and press Enter.

- `--manifest` selects build 1.14.7. Do not swap it for a manifest from anywhere else: a manifest decides which
  files are written and what they contain.
- `--base-url` is Epic's download server for Dauntless, the same location Epic's own servers give Legendary for
  the game. It is the same for every build of the game.

If the download is interrupted, run the same command again. Legendary continues where it stopped.

**Optional: check the manifest first.** Download it, compare its SHA-1 with the value below, and give Legendary
the file instead of the link:

    Invoke-WebRequest -Uri https://api.mysticfox.dev/v2/Dauntless_1.14.7.647472.manifest -OutFile Dauntless_1.14.7.647472.manifest
    Get-FileHash -Algorithm SHA1 -LiteralPath .\Dauntless_1.14.7.647472.manifest

The hash must be `AA70748E4C0A776A991F2BAC10AD342ADAA31476`. Then use `--manifest ".\Dauntless_1.14.7.647472.manifest"`
in the install command.

### L5. Check the result

    .\legendary.exe verify Jackal

Legendary re-reads every file and compares it with the manifest. It should say it is verifying version
`1.14.7.647472` and end with `Verification finished successfully.` Then check the executable against the table in
[step 3](#3-check-the-result-optional), and continue with [step 4](#4-self-hosting-from-this-code).

### Keep a Legendary copy on 1.14.7

- Do not run `legendary update Jackal`, or `legendary install Jackal` without the `--manifest` option.
- `legendary list-installed --check-updates` reports an update for Dauntless. Ignore it.

If the game was updated by mistake, run the install command from step L4 again. Legendary downloads only the files
that differ and returns the folder to 1.14.7. If game files are damaged or missing, repair against the same manifest
and server:

    .\legendary.exe repair Jackal --manifest "https://api.mysticfox.dev/v2/Dauntless_1.14.7.647472.manifest" --base-url "https://egs-cloudfront-chunks.epicgamescdn.com/Builds/Org/o-krlzxj88qrtb69fredeuaf887bl5az/Jackal/default"

Repair checks every file and downloads only the bad ones. Never add `--repair-and-update`: it also updates the
game to 2.1.1.

### Troubleshooting Legendary

| Problem | What to do |
|---|---|
| `Could not find "Jackal" in list of available games` | Dauntless is not in the signed-in account's library. `.\legendary.exe status` shows which account is signed in. |
| `Login failed! Cannot continue with download process.` | Run `.\legendary.exe auth` again. |
| The download stopped or the window was closed | Run the same install command again. It resumes. |
| The download is very slow | Stop it with `Ctrl+C` and run the command again with another Epic host in `--base-url`: replace `https://egs-cloudfront-chunks.epicgamescdn.com` with `https://epicgames-download1.akamaized.net` or `https://egdownload.fastly-edge.com` and keep the rest of the address. |
| `403` or `404` errors on chunks | Epic has removed the 1.14.7 files from its servers, which it can do at any time. Please open an issue so this guide can be updated. |
| `verify` lists failed or missing files | Run the repair command above. |
| The launcher rejects the executable | Check its SHA-256 (step 3). Any other value is a different build or a modified file; run the repair command. |

### Signing out

To remove the Epic session that Legendary saved:

    .\legendary.exe auth --delete

The installed game keeps working with the Mystic Paradox launcher without it. Repairs need you to sign in again.

## Dauntless 1.12.0

`main` targets 1.14.7, and the Mystic Paradox launcher downloads 1.14.7 only. If you build the older
[`dauntless-1.12.0`](https://github.com/pranav158/Mystic-Paradox/tree/dauntless-1.12.0) tag instead, follow the
Legendary steps above with the 1.12.0 manifest, `https://api.mysticfox.dev/v2/Dauntless_1.12.0.392819.manifest`.

Legendary manages only one copy of `Jackal`. If it already installed 1.14.7, the install command ignores
`--base-path` and converts that folder to 1.12.0. To keep both versions, first make Legendary forget the 1.14.7
copy without deleting it, then install 1.12.0 with a different `--base-path`:

    .\legendary.exe uninstall Jackal --keep-files

Legendary can then verify and repair only the copy it installed last.

| Check | Expected value |
|---|---|
| Download / installed size | about 15,089 MiB / 15,661 MiB |
| `legendary verify Jackal` version | `1.12.0.392819` |
| `Archon\Binaries\Win64\Dauntless-Win64-Shipping.exe`, SHA-256 | `EE30D1821B4020FF1BCAA89A63FA6EF3515EFB622F2969546B91BF018A379F43` |
| `Version.txt` in the `Dauntless` folder | `dauntless_rel-1.12.0_Shipping_2022-10-03_14-36-04_392819` |
| Number of game files | 609 |
| 1.12.0 manifest, SHA-1 | `46b4097c070afc29ed783e77a68ffa936b6a3504` |

## Credits

The 1.14.7 and 1.12.0 manifests were preserved by the
[Dauntless Manifest Archive](https://github.com/addison2k/DauntlessManifestArchive) (contributed by Moyka009 and
zgh95); the launcher downloads with the same 1.14.7 manifest. [Legendary](https://github.com/legendary-gl/legendary)
is an independent open-source Epic Games launcher. Neither is affiliated with Mystic Paradox, and Mystic Paradox is not
affiliated with Epic Games, Phoenix Labs, Forte Labs or any current or former Dauntless rights holder. Third-party
tools are used at your own risk; see the note in [Self-hosting: Legendary and the manifest](#self-hosting-legendary-and-the-manifest).
