import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type CSSProperties, type SVGProps } from "react";
import { acceptConsent, cleanOldSessions, getRecentSessions, isGameRunning, onLogUploadProgress, openLogFolder, planSessionUpload, uploadLogs } from "../../api/tauri";
import type { LogCleanupReport, LogSourceKind, LogUploadPreview, LogUploadProgress, LogUploadReport } from "../../api/types";
import { useAuth } from "../../auth/AuthContext";
import { usePolicy } from "../../policy/PolicyContext";
import { ArtBackdrop } from "../../components/ArtBackdrop";
import { Button } from "../../components/Button";
import { Modal } from "../../components/Modal";
import { LegalConsentChecks } from "../../components/LegalConsentChecks";
import { useLegalViewer } from "../../components/LegalDocument";
import {
  AlertIcon, BuildIcon, CheckIcon, CopyIcon, CoopIcon, FolderIcon, HistoryIcon, InfoIcon, LibraryIcon, RuntimeIcon, SettingsIcon, ShieldIcon,
  ServersIcon, SparkIcon, UploadIcon,
} from "../../components/icons";
import { LEGAL } from "../../legal/legalMeta";
import { sanitizeError } from "../../lib/sanitize";
import { prefersReducedMotion } from "../../lib/platform";
import {
  crashExplanation, describeExit, describeSent, formatDuration, formatSessionDay, formatTimeOfDay, groupSessionsByPeriod, isCrashCode,
  type SessionSummary,
} from "../../lib/sessions";

// [2026-11-08] The Sessions page: every game
// started from this PC on the left, one session on the right with what happened, what its upload would send (native_plan_session_upload,
// nothing sent) and its Send button. An earlier session sends only its own logs, up to where the next session began. "Send latest" in the
// header sends the newest session (or, with none, the logs of the servers this account hosted). Layout from the launcher-redesign preview.

type Filter = "all" | "crashed";
/** [2026-11-08] Clean up removes this account's sessions older than this from the PC (the newest is always kept). */
const CLEANUP_DAYS = 7;
type UploadState =
  | { status: "uploading"; progress: LogUploadProgress | null }
  | { status: "done"; report: LogUploadReport }
  | { status: "error"; message: string };
type PlanState = { status: "loading" } | { status: "ready"; plan: LogUploadPreview } | { status: "error"; message: string };

/** The most sessions the page reads (Clean up keeps the folder short). */
const LISTED_SESSIONS = 500;
/** [2026-11-08] Rows drawn at first and per step as the list scrolls. */
const ROWS_PER_STEP = 60;
const NOTE_MAX = 1000;

function at(index: number): CSSProperties {
  return { "--i": index } as CSSProperties;
}

function errorText(err: unknown): string {
  return sanitizeError(err instanceof Error ? err.message : String(err));
}

/** "812 B", "14 KB", "3.2 MB". */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "–";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/** What each group of an upload is, in the player's words. */
const GROUP_TEXT: Record<LogSourceKind, { name: string; desc: (files: number) => string; icon: Icon }> = {
  session: { name: "Session details", desc: () => "When, where and with which versions you played", icon: InfoIcon },
  launcher: { name: "Launcher log", desc: () => "What the launcher did for this game", icon: LibraryIcon },
  gameClient: { name: "Game client log", desc: () => "This session's lines of the Mystic Paradox log", icon: RuntimeIcon },
  gameLog: { name: "Game's own log", desc: (n) => (n > 1 ? "The engine's log for this run and the one before" : "The engine's log for this run"), icon: BuildIcon },
  gameCrash: { name: "Crash report", desc: () => "What the game wrote when it crashed (never the memory snapshot)", icon: AlertIcon },
  hostedServer: { name: "Hosted server logs", desc: (n) => `${n} file${n === 1 ? "" : "s"} from the game servers you hosted; they name the players in your realm`, icon: ServersIcon },
  realmHost: { name: "Realm host log", desc: () => "Your realm's starts, stops and players", icon: ServersIcon },
  connection: { name: "Connection logs", desc: (n) => `${n} file${n === 1 ? "" : "s"}: relay, host and join`, icon: CoopIcon },
  config: { name: "Game settings", desc: (n) => `${n} file${n === 1 ? "" : "s"}: your graphics and game options`, icon: SettingsIcon },
  launcherExit: { name: "Launcher exit log", desc: () => "Why the launcher closed", icon: LibraryIcon },
  connectionCheck: { name: "Connection check", desc: () => "The results of the last check", icon: ShieldIcon },
  runtimeUpdate: { name: "Update log", desc: () => "The launcher's downloads", icon: UploadIcon },
};

/** A file the plan leaves out, named as its group is. */
function unavailableName(file: string): string {
  if (/^runtime-mysticparadox_dll_port0\.log$/i.test(file)) return "Game client log";
  const port = /^runtime-mysticparadox_dll_port(\d+)\.log$/i.exec(file);
  if (port) return `Hosted server log (port ${port[1]})`;
  if (/^game-Archon/i.test(file)) return "Game's own log";
  if (/^realm-host\.log$/i.test(file)) return "Realm host log";
  if (/^p2p-/i.test(file)) return "Connection log";
  return file;
}

export function SessionsTab({ initialSessionId, onSessionsChanged }: { initialSessionId?: string | null; onSessionsChanged?: () => void }) {
  const { account } = useAuth();
  const { policy, refreshPolicy } = usePolicy();
  const accountId = account?.userId;
  const isTester = policy?.roles.includes("tester") ?? false;
  // [2026-11-01] Testers always; every player once the server opens uploads, after accepting the Privacy Policy that says so.
  const canUpload = isTester || policy?.logUpload.allowed === true;
  const privacyNeeded = !isTester && policy?.logUpload.privacyNeeded === true;

  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(initialSessionId ?? null);
  const [gameRunning, setGameRunning] = useState(false);
  const [plans, setPlans] = useState<Record<string, PlanState>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [upload, setUpload] = useState<{ key: string; state: UploadState } | null>(null);
  const [nonce, setNonce] = useState(0);
  const [folderError, setFolderError] = useState<string | null>(null);
  const uploading = upload?.state.status === "uploading";
  const listRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [rowsShown, setRowsShown] = useState(ROWS_PER_STEP);

  // In a narrow window the details sit under the list: picking a session brings them into view.
  const pick = useCallback((id: string) => {
    setSelectedId(id);
    requestAnimationFrame(() => {
      const list = listRef.current;
      const detail = detailRef.current;
      if (!list || !detail || detail.offsetTop <= list.offsetTop + 8) return;
      detail.scrollIntoView?.({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    });
  }, []);

  useEffect(() => {
    if (initialSessionId) setSelectedId(initialSessionId);
  }, [initialSessionId]);

  useEffect(() => {
    let cancelled = false;
    isGameRunning().then((running) => { if (!cancelled) setGameRunning(running); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [nonce]);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    getRecentSessions(accountId, LISTED_SESSIONS)
      .then((next) => {
        if (cancelled) return;
        setSessions(next);
        setLoadError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setSessions([]);
        setLoadError(errorText(err));
      });
    return () => { cancelled = true; };
  }, [accountId, nonce]);

  const latestId = sessions?.[0]?.id ?? null;
  const counts = useMemo(() => ({
    all: sessions?.length ?? 0,
    crashed: sessions?.filter((session) => isCrashCode(session.exitCode)).length ?? 0,
  }), [sessions]);
  const visible = useMemo(() => (sessions ?? []).filter((session) => filter === "all" || isCrashCode(session.exitCode)), [sessions, filter]);
  const groups = useMemo(() => groupSessionsByPeriod(visible.slice(0, rowsShown)), [visible, rowsShown]);
  const moreRows = visible.length > rowsShown;

  // A long history draws its rows a step at a time, as the list nears its end.
  useEffect(() => {
    setRowsShown(ROWS_PER_STEP);
    scrollRef.current?.scrollTo?.({ top: 0 });
  }, [filter]);
  const onListScroll = useCallback(() => {
    const list = scrollRef.current;
    if (!list || !moreRows) return;
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 320) setRowsShown((value) => value + ROWS_PER_STEP);
  }, [moreRows]);
  const selected = sessions?.find((session) => session.id === selectedId) ?? null;

  // The first session of the list is shown until the player picks one (or a card on Home named one).
  useEffect(() => {
    if (sessions === null) return;
    if (selectedId && sessions.some((session) => session.id === selectedId)) return;
    setSelectedId(visible[0]?.id ?? sessions[0]?.id ?? null);
  }, [sessions, visible, selectedId]);

  const loadPlan = useCallback((id: string) => {
    setPlans((current) => ({ ...current, [id]: { status: "loading" } }));
    planSessionUpload(id)
      .then((plan) => setPlans((current) => ({ ...current, [id]: { status: "ready", plan } })))
      .catch((err) => setPlans((current) => ({ ...current, [id]: { status: "error", message: errorText(err) } })));
  }, []);

  useEffect(() => {
    if (!selected || !(canUpload || privacyNeeded) || selected.uploadable === false) return;
    if (plans[selected.id]) return;
    loadPlan(selected.id);
  }, [selected, canUpload, privacyNeeded, plans, loadPlan]);

  const send = useCallback(async (sessionId: string | null) => {
    const key = sessionId ?? "host";
    setUpload({ key, state: { status: "uploading", progress: null } });
    const stopListening = await onLogUploadProgress((progress) => {
      setUpload((current) => (current?.key === key && current.state.status === "uploading"
        ? { key, state: { status: "uploading", progress } }
        : current));
    }).catch(() => null);
    try {
      const note = sessionId ? notes[sessionId]?.trim() : undefined;
      const report = await uploadLogs({ sessionId: sessionId ?? undefined, note: note || undefined });
      setUpload({ key, state: { status: "done", report } });
      if (sessionId && report.uploaded > 0) setNotes((current) => ({ ...current, [sessionId]: "" }));
      if (sessionId) loadPlan(sessionId);
      setNonce((value) => value + 1);
      onSessionsChanged?.();
    } catch (err) {
      setUpload({ key, state: { status: "error", message: errorText(err) } });
    } finally {
      stopListening?.();
    }
  }, [notes, loadPlan, onSessionsChanged]);

  const sendLatest = useCallback(() => {
    if (latestId) {
      setFilter("all");
      setSelectedId(latestId);
      void send(latestId);
    } else {
      void send(null);
    }
  }, [latestId, send]);

  // [2026-11-08] Clean up: count first, then a confirmation that names what goes; nothing is removed before it.
  const [cleanup, setCleanup] = useState<
    | { status: "checking" }
    | { status: "confirm"; preview: LogCleanupReport }
    | { status: "cleaning"; preview: LogCleanupReport }
    | { status: "done"; report: LogCleanupReport }
    | { status: "error"; message: string }
    | null
  >(null);

  const startCleanup = useCallback(async () => {
    if (!accountId) return;
    setCleanup({ status: "checking" });
    try {
      const preview = await cleanOldSessions(accountId, { olderThanDays: CLEANUP_DAYS, dryRun: true });
      setCleanup(preview.sessions > 0 ? { status: "confirm", preview } : { status: "done", report: preview });
    } catch (err) {
      setCleanup({ status: "error", message: errorText(err) });
    }
  }, [accountId]);

  const confirmCleanup = useCallback(async (preview: LogCleanupReport) => {
    if (!accountId) return;
    setCleanup({ status: "cleaning", preview });
    try {
      const report = await cleanOldSessions(accountId, { olderThanDays: CLEANUP_DAYS });
      setCleanup({ status: "done", report });
      setNonce((value) => value + 1);
      onSessionsChanged?.();
    } catch (err) {
      setCleanup({ status: "error", message: errorText(err) });
    }
  }, [accountId, onSessionsChanged]);

  const openFolder = useCallback(async () => {
    try {
      await openLogFolder();
      setFolderError(null);
    } catch (err) {
      setFolderError(errorText(err));
    }
  }, []);

  const noSessions = sessions !== null && sessions.length === 0;

  return (
    <div className="subpage sessions-page">
      <ArtBackdrop motes={false} depth={6} />
      <div className="subpage-inner">
        <header className="page-head sessions-head reveal" style={at(0)}>
          <div className="min-w-0">
            <p className="eyebrow">Play history</p>
            <h1 className="page-title">Sessions</h1>
            <p className="page-desc">
              Every game you started from this PC. Pick one to see what happened and send its logs to the team, older sessions too.
            </p>
          </div>
          <div className="sessions-head-actions">
            <button type="button" className="btn btn-secondary" disabled={uploading || cleanup?.status === "checking" || cleanup?.status === "cleaning"}
              onClick={() => void startCleanup()} aria-label="Clean up old logs"
              title={`Removes your sessions older than ${CLEANUP_DAYS} days from this PC. Your newest session is always kept.`}>
              {cleanup?.status === "checking" ? <><span className="spinner" aria-hidden="true" />Checking…</> : <><SparkIcon />Clean up old logs</>}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => void openFolder()}>
              <FolderIcon />Open log folder
            </button>
            {canUpload && (
              <button type="button" className="btn btn-primary sessions-send-latest" disabled={uploading || sessions === null} onClick={sendLatest}
                title={noSessions ? "No game started from this PC: sends the logs of the game servers you hosted in the last day." : undefined}>
                {uploading && (upload?.key === latestId || upload?.key === "host")
                  ? <><span className="spinner" aria-hidden="true" />Sending…</>
                  : <><UploadIcon />{noSessions ? "Send host logs" : "Send latest"}</>}
              </button>
            )}
          </div>
        </header>
        {folderError && <p className="feedback bad" role="alert">{folderError}</p>}
        {cleanup?.status === "error" && <p className="feedback bad" role="alert">{cleanup.message}</p>}
        {cleanup?.status === "done" && (
          <p className={`feedback ${cleanup.report.failed > 0 ? "bad" : "ok"}`} role="status">
            {cleanup.report.dryRun
              ? `Nothing to clean up: no session older than ${cleanup.report.olderThanDays} days besides your newest.`
              : `Removed ${cleanup.report.sessions} session${cleanup.report.sessions === 1 ? "" : "s"} older than ${cleanup.report.olderThanDays} days (${formatSize(cleanup.report.bytes)}).`
                + (cleanup.report.failed > 0 ? ` ${cleanup.report.failed} could not be removed (a file in use); try again later.` : "")}
          </p>
        )}
        {(cleanup?.status === "confirm" || cleanup?.status === "cleaning") && (
          <Modal
            title="Clean up old logs?"
            tone="danger"
            onClose={cleanup.status === "cleaning" ? () => {} : () => setCleanup(null)}
            footer={(
              <>
                <Button variant="ghost" onClick={() => setCleanup(null)} disabled={cleanup.status === "cleaning"}>Cancel</Button>
                <Button variant="danger" onClick={() => void confirmCleanup(cleanup.preview)} loading={cleanup.status === "cleaning"} loadingLabel="Removing…">
                  Remove {cleanup.preview.sessions} session{cleanup.preview.sessions === 1 ? "" : "s"}
                </Button>
              </>
            )}
          >
            <ul className="modal-points">
              <li>
                {cleanup.preview.sessions} session{cleanup.preview.sessions === 1 ? "" : "s"} older than {cleanup.preview.olderThanDays} days
                ({formatSize(cleanup.preview.bytes)}) are removed from this PC. This cannot be undone.
              </li>
              <li>Your newest session is always kept, and so is everything newer than {cleanup.preview.olderThanDays} days.</li>
              <li>Logs you already sent stay with the team.</li>
            </ul>
          </Modal>
        )}
        {loadError && <p className="feedback bad" role="alert">{loadError}</p>}

        {noSessions ? (
          <section className="glass card sessions-empty reveal" style={at(1)}>
            <HistoryIcon aria-hidden="true" />
            <h2>No games started from this PC yet</h2>
            <p>Your sessions show up here after you press Play.{canUpload ? " Send host logs sends the logs of the game servers you hosted in the last day." : ""}</p>
            {upload?.key === "host" && <SendOutcome state={upload.state} />}
          </section>
        ) : (
          <div className="sessions-split reveal" style={at(1)}>
            <section ref={listRef} className="glass card sessions-list" aria-label="Sessions">
              <div className="sessions-list-head">
              <div className="sessions-filter" role="group" aria-label="Show">
                {([["all", "All"], ["crashed", "Crashed"]] as [Filter, string][]).map(([id, label]) => (
                  <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>
                    {label}<span className="sessions-filter-count">{counts[id]}</span>
                  </button>
                ))}
              </div>
              </div>
              <div ref={scrollRef} className="sessions-list-scroll" onScroll={onListScroll}>
              {sessions === null ? (
                <div className="loader-bar" />
              ) : groups.length === 0 ? (
                <p className="sessions-list-empty">No crashed sessions.</p>
              ) : (
                groups.map((group) => (
                  <div key={group.key} className="sessions-group">
                    <h2 className="sessions-group-head">{group.label}</h2>
                    {group.sessions.map((session) => {
                      const outcome = describeExit(session.exitCode, session.exitedAt, gameRunning && session.id === latestId);
                      const duration = session.exitedAt || outcome.tone === "live" ? formatDuration(session.startedAt, session.exitedAt) : null;
                      const sending = uploading && upload?.key === session.id;
                      return (
                        <button key={session.id} type="button" className="session-row" aria-current={session.id === selectedId ? "true" : undefined}
                          onClick={() => pick(session.id)}>
                          <span className={`dot tone-${outcome.tone}${outcome.tone === "live" ? " pulse" : ""}`} aria-hidden="true" />
                          <span className="session-row-body">
                            <span className="session-row-title">
                              {formatSessionDay(session.startedAt)}
                              {session.id === latestId && <span className="chip accent session-row-tag">Latest</span>}
                            </span>
                            <span className="session-row-sub">
                              {[duration, outcome.label].filter(Boolean).join(" · ")}
                            </span>
                          </span>
                          <span className="session-row-side">
                            {sending ? <span className="spinner" aria-label="Sending" /> : session.logsSentAt
                              ? (
                                <span className={`chip ${(session.logsFailed ?? 0) > 0 ? "warn" : "good"} session-row-chip`}
                                  title={(session.logsFailed ?? 0) > 0 ? `${session.logsFailed} file(s) did not arrive` : describeSent(session) ?? undefined}>
                                  Sent
                                </span>
                              )
                              : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
              {moreRows && (
                <div className="sessions-list-more">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRowsShown((value) => value + ROWS_PER_STEP)}>
                    Show more ({visible.length - rowsShown} older)
                  </button>
                </div>
              )}
              </div>
            </section>

            <section ref={detailRef} className="glass card session-detail" aria-live="polite" aria-label="Session">
              {selected ? (
                <SessionDetail
                  key={selected.id}
                  session={selected}
                  latest={selected.id === latestId}
                  running={gameRunning && selected.id === latestId}
                  plan={plans[selected.id]}
                  canUpload={canUpload}
                  privacyNeeded={privacyNeeded}
                  onPrivacyAccepted={() => void refreshPolicy()}
                  note={notes[selected.id] ?? ""}
                  onNote={(text) => setNotes((current) => ({ ...current, [selected.id]: text }))}
                  upload={upload?.key === selected.id ? upload.state : null}
                  busy={uploading}
                  onSend={() => void send(selected.id)}
                />
              ) : (
                <div className="loader-bar" />
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

function SessionDetail({ session, latest, running, plan, canUpload, privacyNeeded, onPrivacyAccepted, note, onNote, upload, busy, onSend }: {
  session: SessionSummary;
  latest: boolean;
  running: boolean;
  plan: PlanState | undefined;
  canUpload: boolean;
  privacyNeeded: boolean;
  onPrivacyAccepted: () => void;
  note: string;
  onNote: (text: string) => void;
  upload: UploadState | null;
  busy: boolean;
  onSend: () => void;
}) {
  const outcome = describeExit(session.exitCode, session.exitedAt, running);
  const duration = session.exitedAt || running ? formatDuration(session.startedAt, session.exitedAt) : null;
  const place = session.serverName ?? session.realmName ?? null;
  const crash = crashExplanation(session.exitCode);
  const sent = describeSent(session);
  const sendable = session.uploadable !== false;
  const range = session.exitedAt ? `${formatSessionDay(session.startedAt)} – ${formatTimeOfDay(session.exitedAt)}` : formatSessionDay(session.startedAt);
  const facts: [string, string][] = [
    ["Played", duration ?? (running ? "Playing now" : "Not recorded")],
    ...(place ? [["Where", place] as [string, string]] : []),
    ...(session.runtimeVersion ? [["Runtime", `v${session.runtimeVersion}`] as [string, string]] : []),
    ...(session.launcherVersion ? [["Launcher", `v${session.launcherVersion}`] as [string, string]] : []),
    ...(session.channel !== "stable" ? [["Channel", session.channel] as [string, string]] : []),
  ];

  const canSend = sendable && canUpload && !privacyNeeded;

  return (
    <div className="session-detail-inner">
      <div className="session-detail-top">
        <div className="min-w-0">
          <div className="session-detail-chips">
            <span className={`chip ${outcome.tone === "bad" ? "bad" : outcome.tone === "good" ? "good" : outcome.tone === "live" ? "live" : ""}`}>{outcome.label}</span>
            {latest && <span className="chip accent">Latest</span>}
          </div>
          <h2 className="session-detail-title">{range.replace(" · ", ", ")}</h2>
          <p className="session-detail-sub">{[duration, place ? `on ${place}` : null].filter(Boolean).join(" ") || "No details recorded for this session."}</p>
        </div>
        {canSend && (
          <button type="button" className="btn btn-primary session-send" disabled={busy} onClick={onSend}>
            {upload?.status === "uploading"
              ? <><span className="spinner" aria-hidden="true" />Sending…</>
              : <><UploadIcon />{sent ? "Send again" : "Send logs of this session"}</>}
          </button>
        )}
      </div>
      {canSend && upload && <SendOutcome state={upload} />}

      <dl className="session-facts">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd title={value}>{value}</dd>
          </div>
        ))}
      </dl>

      {crash && (
        <p className="session-explain bad"><AlertIcon aria-hidden="true" /><span>{crash}</span></p>
      )}
      {!crash && !session.exitedAt && !running && (
        <p className="session-explain"><InfoIcon aria-hidden="true" /><span>No exit was recorded: the launcher closed before the game, or the PC shut down.</span></p>
      )}

      {sent && sendable && (
        <div className={`session-sent-box${(session.logsFailed ?? 0) > 0 ? " partial" : ""}`}>
          <span className="session-sent-icon"><CheckIcon aria-hidden="true" /></span>
          <div className="session-sent-text">
            <p className="session-sent-title">{sent}</p>
            <p className="session-sent-desc">
              {(session.logsFailed ?? 0) > 0
                ? `${session.logsFailed} file${session.logsFailed === 1 ? "" : "s"} did not arrive. Send again to try them once more.`
                : "Quote the reference when you ask for help. Sending again replaces the copy the team has."}
            </p>
          </div>
          {session.reference && <Reference value={session.reference} />}
        </div>
      )}

      {!sendable ? (
        <p className="session-explain"><InfoIcon aria-hidden="true" /><span>This session was played on a local server: its logs are never sent to Mystic Paradox.</span></p>
      ) : (canUpload || privacyNeeded) ? (
        <>
          {privacyNeeded && <LogPrivacyAccept onAccepted={onPrivacyAccepted} />}
          {canSend && (
            <label className="session-note">
              <span className="session-label">Anything to add? <span>(optional, sent with the logs)</span></span>
              <textarea className="input" rows={2} maxLength={NOTE_MAX} value={note} disabled={busy}
                placeholder="What were you doing when it happened?" onChange={(event) => onNote(event.target.value)} />
              <span className="session-note-count">{note.length} / {NOTE_MAX}</span>
            </label>
          )}
          <PlanList plan={plan} />
          <p className="session-files-foot">
            <ShieldIcon aria-hidden="true" />
            Only the files listed above are sent, nothing else from your PC. Only the Mystic Paradox team reads them, and they are deleted after 90 days.
          </p>
        </>
      ) : (
        <p className="session-explain"><InfoIcon aria-hidden="true" /><span>Sending logs is open to tester accounts.</span></p>
      )}
    </div>
  );
}

function PlanList({ plan }: { plan: PlanState | undefined }) {
  if (!plan || plan.status === "loading") {
    return (
      <>
        <h3 className="session-label">What will be sent</h3>
        <div className="loader-bar" />
      </>
    );
  }
  if (plan.status === "error") return <p className="feedback bad" role="alert">{plan.message}</p>;
  const { groups, unavailable, totalBytes, budgetBytes } = plan.plan;
  return (
    <>
      <h3 className="session-label">What will be sent<span className="session-label-total">about {formatSize(Math.min(totalBytes, budgetBytes))}</span></h3>
      <ul className="session-files">
        {groups.map((group) => {
          const text = GROUP_TEXT[group.kind] ?? { name: group.kind, desc: () => "", icon: InfoIcon };
          const GroupIcon = text.icon;
          return (
            <li key={group.kind} className="session-file">
              <span className="session-file-icon"><GroupIcon aria-hidden="true" /></span>
              <span className="min-w-0">
                <span className="session-file-name">{text.name}</span>
                <span className="session-file-desc">{text.desc(group.files.length)}</span>
              </span>
              <span className="session-file-size">{formatSize(group.bytes)}</span>
              <CheckIcon className="session-file-state" aria-hidden="true" />
            </li>
          );
        })}
        {unavailable.map((item) => (
          <li key={item.name} className="session-file gone">
            <span className="session-file-icon"><InfoIcon aria-hidden="true" /></span>
            <span className="min-w-0">
              <span className="session-file-name">{unavailableName(item.name)}</span>
              <span className="session-file-desc">Not available: {item.reason}</span>
            </span>
            <span className="session-file-size">–</span>
            <span aria-hidden="true" />
          </li>
        ))}
      </ul>
      {totalBytes > budgetBytes && (
        <p className="note">One upload sends at most {formatSize(budgetBytes)}; the largest files are cut to their newest lines.</p>
      )}
    </>
  );
}

function Reference({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };
  return (
    <span className="session-ref">
      <span className="mono" aria-label={`Reference ${value}`}>{value}</span>
      <button type="button" onClick={() => void copy()} aria-label={copied ? "Reference copied" : "Copy the reference"} title={copied ? "Copied" : "Copy"}>
        {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
      </button>
    </span>
  );
}

/** The send's progress, then what came of it: how many files went, which did not and why, why it stopped, and the reference. */
function SendOutcome({ state }: { state: UploadState }) {
  if (state.status === "uploading") {
    const progress = state.progress;
    const share = progress ? Math.min(1, progress.index / Math.max(progress.total, 1)) : 0;
    return (
      <div className="session-progress" role="status">
        <span className="session-progress-label">
          <span>{progress ? `Sending ${progress.index} of ${progress.total}…` : "Preparing the upload…"}</span>
          {progress && <span>{Math.round(share * 100)}%</span>}
        </span>
        <span className="session-progress-bar"><i style={{ width: `${share * 100}%` }} /></span>
      </div>
    );
  }
  if (state.status === "error") return <p className="feedback bad" role="alert">{state.message}</p>;
  const { report } = state;
  const complete = report.failed.length === 0 && report.stopped === null;
  return (
    <div className="log-result">
      <p className={`feedback ${complete ? "ok" : "bad"}`} role={complete ? "status" : "alert"}>
        Sent {report.uploaded} of {report.total} file{report.total === 1 ? "" : "s"}
        {report.uploadKind === "host" ? " (your hosted servers; no game started from this PC)" : ""}.
        {report.reference && report.uploaded > 0 ? <> Reference <span className="mono">{report.reference}</span>.</> : null}
        {report.stopped ? ` Stopped: ${report.stopped}` : ""}
      </p>
      {report.failed.length > 0 && (
        <ul className="log-problems">
          {report.failed.map((problem) => (
            <li key={problem.name}><span className="mono">{problem.name}</span>: {problem.reason}</li>
          ))}
        </ul>
      )}
      {report.skipped.length > 0 && (
        <details className="log-contents">
          <summary>{report.skipped.length} left out</summary>
          <ul className="log-problems">
            {report.skipped.map((problem) => (
              <li key={problem.name}><span className="mono">{problem.name}</span>: {problem.reason}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/**
 * [2026-11-01] Log upload is open to everyone, and this account has not accepted the Privacy Policy that says so: the same two boxes as the
 * consent screen, then the account's consent is recorded with the launcher's own versions and the policy read again.
 */
function LogPrivacyAccept({ onAccepted }: { onAccepted: () => void }) {
  const viewer = useLegalViewer();
  const [age, setAge] = useState(false);
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      await acceptConsent(LEGAL.termsVersion, LEGAL.privacyVersion);
      onAccepted();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="log-privacy">
      <p className="note">To send logs, accept the updated Privacy Policy. It says what is sent, who reads it and how long we keep it.</p>
      <LegalConsentChecks minimumAge={LEGAL.minimumAge} age={age} agree={agree} disabled={busy}
        onAgeChange={setAge} onAgreeChange={setAgree} onOpen={viewer.open} />
      <button type="button" className="btn btn-secondary" disabled={!age || !agree || busy} onClick={() => void accept()}>
        {busy ? <><span className="spinner" aria-hidden="true" />Saving…</> : "Accept and continue"}
      </button>
      {error && <p className="feedback bad" role="alert">{error}</p>}
      {viewer.dialog}
    </div>
  );
}
