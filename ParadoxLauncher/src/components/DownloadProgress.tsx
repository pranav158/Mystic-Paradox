/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { useEffect, useState } from "react";
import { onRuntimeDownloadProgress, type RuntimeDownloadProgress } from "../api/tauri";

// [2026-11-01] Play and Start realm wait for the runtime's files; on a slow link the 66 MB quest pak took ~35 min and the player saw
// nothing, closed the launcher and lost the download (a player, 1 Nov). The launcher now keeps the download on disk and continues it
// (install/download.rs), and this line says how far it is while it runs. A stopped download is Play's or Start realm's own error.

/** The newest progress, so a page opened in the middle of a download shows it at once. */
let latest: RuntimeDownloadProgress | null = null;

/** Pure: "12.3 of 63.8 MB" (the launcher's MB: 1024 x 1024 bytes, as the native side writes it). */
export function megabytes(received: number, total: number): string {
  const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
  return `${mb(received)} of ${mb(total)} MB`;
}

/** Pure: what to show for a download, or null when none runs. */
export function downloadLine(progress: RuntimeDownloadProgress | null): { text: string; percent: number } | null {
  if (!progress || progress.state !== "downloading" || progress.total <= 0) return null;
  const percent = Math.max(0, Math.min(100, Math.floor((progress.received / progress.total) * 100)));
  const continued = progress.resumedFrom > 0 ? ", continued" : "";
  return { text: `Downloading the game update${continued}: ${megabytes(progress.received, progress.total)}`, percent };
}

/** The download running now, or null. */
export function useRuntimeDownload(): RuntimeDownloadProgress | null {
  const [progress, setProgress] = useState<RuntimeDownloadProgress | null>(latest);
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    onRuntimeDownloadProgress((next) => {
      latest = next.state === "downloading" ? next : null;
      if (active) setProgress(latest);
    })
      .then((stop) => { if (active) unlisten = stop; else stop(); })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);
  return progress;
}

export function DownloadProgress() {
  const line = downloadLine(useRuntimeDownload());
  if (!line) return null;
  return (
    <div className="download-progress" role="status">
      <div
        className="download-bar"
        role="progressbar"
        aria-label="Game update download"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={line.percent}
      >
        <span style={{ width: `${line.percent}%` }} />
      </div>
      <p className="download-text">{line.text}</p>
      <p className="download-hint">If the launcher closes, the download continues from here next time.</p>
    </div>
  );
}
