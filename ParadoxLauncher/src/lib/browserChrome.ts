/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-20] The launcher is an app, not a web page: WebView2's own right-click menu (Back, Refresh, Save as, Print, Share)
// and its page shortcuts (reload, print, save, back) are turned off. A reload would drop the launcher's state mid-task. Text fields
// keep their menu (cut, copy, paste) and selected text can still be copied. Development builds keep everything, for inspecting.

/** Pure: whether the browser's menu stays for this element (an editable field). */
export function keepsContextMenu(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || typeof element.closest !== "function") return false;
  return element.closest("input, textarea, [contenteditable=''], [contenteditable='true']") !== null;
}

/** Pure: whether a key press is one of the page shortcuts the launcher turns off. */
export function isPageShortcut(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): boolean {
  const key = event.key.toLowerCase();
  const command = event.ctrlKey || event.metaKey;
  if (key === "f5" || key === "browserback" || key === "browserforward" || key === "browserrefresh") return true;
  if (command && (key === "r" || key === "p" || key === "s" || key === "u")) return true;
  if (command && event.shiftKey && key === "r") return true;
  if (event.altKey && (key === "arrowleft" || key === "arrowright")) return true;
  return false;
}

/** Pure: whether a drag carries files from outside (the browser would open a dropped file in place of the launcher). */
export function isFileDrag(event: Pick<DragEvent, "dataTransfer">): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

/**
 * Turns the browser's menu and page shortcuts off; `development` (a dev build) keeps them. A file dropped on the window is
 * always refused: the window does not take Tauri's drag-and-drop (tauri.conf.json `dragDropEnabled: false`), so WebView2 would
 * otherwise open the file in place of the launcher.
 */
export function installAppChrome(development: boolean, target: Window = window): void {
  const refuseFileDrop = (event: DragEvent) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
  };
  target.addEventListener("dragover", refuseFileDrop);
  target.addEventListener("drop", refuseFileDrop);
  if (development) return;
  target.addEventListener("contextmenu", (event) => {
    if (!keepsContextMenu(event.target)) event.preventDefault();
  });
  target.addEventListener("keydown", (event) => {
    if (isPageShortcut(event)) event.preventDefault();
  }, { capture: true });
}
