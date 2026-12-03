import React, { useEffect } from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/cinzel";
import "@fontsource-variable/inter";
import App from "./App";
import { installAppChrome } from "./lib/browserChrome";
import { installPointerFx } from "./lib/pointerFx";
import { applyUiScale } from "./lib/prefs";
import { revealMainWindow } from "./lib/windowReveal";
import "./index.css";

/** [2026-10-16] Shows the hidden launcher window once the app has committed its first frame (lib/windowReveal.ts). */
function RevealWindowWhenPainted() {
  useEffect(() => {
    void revealMainWindow();
  }, []);
  return null;
}

async function boot() {
  // `npm run dev` in a normal browser has no Tauri runtime; install IPC mocks so the UI can be
  // previewed and screenshotted. Never part of a production build (the branch is compiled out).
  if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
    await import("./dev/browserPreview");
  }
  // Set the saved interface size before the first paint so the layout never jumps.
  await applyUiScale();
  installPointerFx();
  installAppChrome(import.meta.env.DEV);
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
      <RevealWindowWhenPainted />
    </React.StrictMode>,
  );
}

void boot();
