import { useCallback, useEffect, useState, type ComponentType, type CSSProperties } from "react";
import { getLogPaths, openLogFolder } from "../../api/tauri";
import { sanitizeError } from "../../lib/sanitize";
import { setUiPrefs, useUiPrefs, type SidebarMode, type UiScale } from "../../lib/prefs";
import type { LogPaths } from "../../api/types";
import { CopyIcon, FolderIcon, HistoryIcon, SidebarIcon, SparkIcon, ZoomIcon } from "../../components/icons";
import { ArtBackdrop } from "../../components/ArtBackdrop";
import { TestServerCard } from "../../components/TestServerCard";

type Feedback = { kind: "ok" | "bad"; message: string };

const UI_SIZES: { id: UiScale; label: string }[] = [
  { id: 0.85, label: "Small" },
  { id: 0.92, label: "Medium" },
  { id: 1, label: "Large" },
];

const SIDEBAR_MODES: { id: SidebarMode; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "expanded", label: "Expanded" },
  { id: "compact", label: "Compact" },
];

function at(index: number): CSSProperties {
  return { "--i": index } as CSSProperties;
}

// Extra cards of an optional launcher module (src/p2p/*Card.tsx, absent from the dedicated-only build). [2026-10-26] The co-op
// connection card is gone: the Host realm page covers hosting, with its note on what hosting uses. [2026-10-28] Graphics moved
// from here to its own page (lib/optionalGraphics.ts).
const OPTIONAL_CARDS = Object.values(
  import.meta.glob<{ default: ComponentType<{ style: CSSProperties }> }>("../../p2p/*Card.tsx", { eager: true }),
).map((module) => module.default);

/** [2026-11-08] Sending logs moved to the Sessions page (SessionsTab.tsx); Settings keeps the log folder and a way there. */
export function SettingsTab({ onOpenSessions }: { onOpenSessions?: () => void }) {
  const prefs = useUiPrefs();
  const [paths, setPaths] = useState<LogPaths | null>(null);
  const [pathsError, setPathsError] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<Feedback | null>(null);

  const refreshPaths = useCallback(async () => {
    try {
      setPaths(await getLogPaths());
      setPathsError(null);
    } catch (err) {
      setPathsError(sanitizeError(err instanceof Error ? err.message : String(err)));
    }
  }, []);

  useEffect(() => {
    void refreshPaths();
  }, [refreshPaths]);

  const handleCopyPath = useCallback(async () => {
    if (!paths) return;
    try {
      await navigator.clipboard.writeText(paths.sessionsRoot);
      setActionFeedback({ kind: "ok", message: "Log folder path copied to the clipboard." });
    } catch {
      setActionFeedback({ kind: "bad", message: "Couldn't copy the log folder path." });
    }
  }, [paths]);

  const handleOpenFolder = useCallback(async () => {
    try {
      await openLogFolder();
      setActionFeedback({ kind: "ok", message: "Opened the session log folder." });
    } catch (err) {
      setActionFeedback({ kind: "bad", message: sanitizeError(err instanceof Error ? err.message : String(err)) });
    }
  }, []);

  const sidebarIndex = SIDEBAR_MODES.findIndex((mode) => mode.id === prefs.sidebar);
  const sizeIndex = UI_SIZES.findIndex((size) => size.id === prefs.scale);
  const logsIndex = 2 + OPTIONAL_CARDS.length;

  return (
    <div className="subpage">
      <ArtBackdrop motes={false} depth={6} />
      <div className="subpage-inner">
        <header className="page-head reveal" style={at(0)}>
          <p className="eyebrow">Launcher preferences</p>
          <h1 className="page-title">Settings</h1>
          <p className="page-desc">Layout, motion and diagnostics.</p>
        </header>

        <section className="glass card reveal" style={at(1)} aria-label="Interface">
          <div className="section">
            <div className="section-row">
              <div className="section-head">
                <div className="section-icon"><ZoomIcon /></div>
                <div>
                  <h2 className="section-title">Interface size</h2>
                  <p className="section-desc">Scales text and controls. Small matches the classic launcher density.</p>
                </div>
              </div>
              <div className="segmented" style={{ "--count": UI_SIZES.length, "--index": Math.max(sizeIndex, 0) } as CSSProperties} role="group" aria-label="Interface size">
                <span className="segmented-thumb" aria-hidden="true" />
                {UI_SIZES.map((size) => (
                  <button key={size.id} type="button" aria-pressed={prefs.scale === size.id} onClick={() => setUiPrefs({ scale: size.id })}>
                    {size.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="section">
            <div className="section-row">
              <div className="section-head">
                <div className="section-icon"><SidebarIcon /></div>
                <div>
                  <h2 className="section-title">Sidebar layout</h2>
                  <p className="section-desc">Auto switches to icons only when the window is narrow.</p>
                </div>
              </div>
              <div className="segmented" style={{ "--count": SIDEBAR_MODES.length, "--index": Math.max(sidebarIndex, 0) } as CSSProperties} role="group" aria-label="Sidebar layout">
                <span className="segmented-thumb" aria-hidden="true" />
                {SIDEBAR_MODES.map((mode) => (
                  <button key={mode.id} type="button" aria-pressed={prefs.sidebar === mode.id} onClick={() => setUiPrefs({ sidebar: mode.id })}>
                    {mode.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="section">
            <div className="section-row">
              <div className="section-head">
                <div className="section-icon"><SparkIcon /></div>
                <div>
                  <h2 className="section-title">Reduce motion</h2>
                  <p className="section-desc">Turns off drifting art, glows and page animations. Windows' own reduce-motion setting is always respected.</p>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                className="switch"
                aria-checked={prefs.motion === "reduced"}
                aria-label="Reduce motion"
                onClick={() => setUiPrefs({ motion: prefs.motion === "reduced" ? "full" : "reduced" })}
              />
            </div>
          </div>
        </section>

        {/* [2026-10-19] The test server switch (offered to staff; always shown while on it). */}
        <TestServerCard style={at(2)} />

        {OPTIONAL_CARDS.map((Card, index) => <Card key={index} style={at(2 + index)} />)}

        {/* [2026-10-28] The connection check lives in Home's Diagnostics popup only (it was here too, the same check twice). */}
        <section className="glass card reveal" style={at(logsIndex)} aria-label="Logs">
          <div className="section">
            <div className="section-row">
              <div className="section-head">
                <div className="section-icon"><FolderIcon /></div>
                <div className="min-w-0">
                  <h2 className="section-title">Session logs</h2>
                  {pathsError
                    ? <p className="section-desc status-bad" role="alert">{pathsError}</p>
                    : <p className="section-desc mono truncate" title={paths?.sessionsRoot}>{paths?.sessionsRoot ?? "Loading…"}</p>}
                </div>
              </div>
              <div className="section-actions">
                <button type="button" className="btn btn-secondary" onClick={() => void handleCopyPath()} disabled={!paths}>
                  <CopyIcon />Copy path
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => void handleOpenFolder()} disabled={!paths}>
                  <FolderIcon />Open folder
                </button>
              </div>
            </div>
            {actionFeedback && (
              <p className={`feedback ${actionFeedback.kind}`} role={actionFeedback.kind === "bad" ? "alert" : "status"}>{actionFeedback.message}</p>
            )}
          </div>
          {onOpenSessions && (
            <div className="section">
              <div className="section-row">
                <div className="section-head">
                  <div className="section-icon"><HistoryIcon /></div>
                  <div className="min-w-0">
                    <h2 className="section-title">Send logs</h2>
                    <p className="section-desc">Every game you started from this PC is on the Sessions page, where you can send any session's logs to the team.</p>
                  </div>
                </div>
                <div className="section-actions">
                  <button type="button" className="btn btn-secondary" onClick={onOpenSessions}>
                    <HistoryIcon />Open Sessions
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
