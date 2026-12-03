# Playing Mystic Paradox on Linux (and macOS)

The launcher is a Windows program. On Linux it runs through Wine or Proton, the same way Dauntless does, and it runs **in the same
Wine prefix as the game**: the launcher starts the game and your realm's servers itself, so all three must see each other.

## What the launcher does for you

The launcher notices it is running under Wine or Proton and:

- starts the game and the realm servers with the game folder's `winmm.dll` (`WINEDLLOVERRIDES=winmm=n,b`). Without it, Wine uses its
  own `winmm.dll`, the Mystic Paradox runtime never loads, and the plain game starts: Easy Anti-Cheat errors and "An error occurred
  while communicating with the game server";
- says so on Home after a game that ran without the runtime, and in Diagnostics ("System" and "Last game");
- accepts a game folder reached through a Linux symlink (Wine reports those as links; only a link inside the game's `Archon` folder
  is refused).

Updates work as on Windows: the launcher updates itself and the runtime files in the same prefix.

## Set up with Steam (Proton)

1. Download the launcher installer (`MysticParadoxLauncher_<version>_x64-setup.exe`).
2. In Steam: **Games > Add a Non-Steam Game to My Library**, choose the installer. Open its **Properties > Compatibility**, tick
   **Force the use of a specific Steam Play compatibility tool** and pick Proton 9 or Proton Experimental.
3. Press **Play** on it: the installer runs (it may install Microsoft Edge WebView2 first; let it).
4. Point the same Steam entry at the installed launcher: **Properties > Shortcut > Target** =
   `<Steam library>/steamapps/compatdata/<id>/pfx/drive_c/users/steamuser/AppData/Local/Mystic Paradox Launcher/Paradox.exe`
   (the `<id>` folder is the newest one in `compatdata` after step 3).
5. Start it, sign in, and choose your **Dauntless 1.14.7** folder in **Library**. It can live anywhere on your Linux drive (it shows
   as `Z:\...`).

## Set up with Lutris, Heroic, Bottles or Faugus

Make one game entry (one prefix) for the launcher with a Proton or Wine-GE runner, run the installer in it, then set the entry's
executable to the installed `Paradox.exe` (`drive_c/users/<you>/AppData/Local/Mystic Paradox Launcher/Paradox.exe` inside that
prefix). Do not start Dauntless from a separate entry: the launcher starts it.

## If something goes wrong

- **Easy Anti-Cheat error, or the game cannot reach the server:** the runtime did not load. Start Dauntless from the launcher only.
  If it still happens, open `winecfg` for the launcher's prefix, **Libraries**, add `winmm` and set it to **native, builtin**, or start
  the launcher with `WINEDLLOVERRIDES="winmm=n,b"` (Steam: launch options `WINEDLLOVERRIDES="winmm=n,b" %command%`).
- **The launcher window is empty or asks for WebView2:** the entry uses a fresh prefix. Install the launcher into the prefix you
  start it from (step 3 above).
- **Very low frame rate:** plain Wine renders Direct3D 11 slowly. Use Proton (it includes DXVK) or install DXVK into the prefix.
- **Diagnostics** (Home) shows what the launcher sees: the system, the game version, the files, and whether the runtime ran in your
  last game.
