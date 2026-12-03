import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useAuth } from "../../auth/AuthContext";
import { useAccountRules } from "../../auth/AccountRules";
import { usePolicy } from "../../policy/PolicyContext";
import { useServices } from "../../services/ServicesContext";
import {
  checkRuntimeUpdate,
  getInstallStatus,
  gameFolderRefusal,
  isRealmRestartRefusal,
  getRecentSessions,
  installRuntimeUpdate,
  isGameRunning,
  onGameExited,
  onGameRuntimeMissing,
  pickInstallPath,
  REALM_HOST_KEY_REQUIRED,
  REALM_JOIN_REQUESTED,
  REALM_OWNER_CHANGED,
  realmRequestJoin,
  secureLaunch,
  type InstallStatus,
  type RuntimeUpdateStatus,
} from "../../api/tauri";
import { sanitizeError } from "../../lib/sanitize";
import { deactivationMessage, isDeactivationRefusal } from "../../lib/accountDeletion";
import { buildName, describeExit, formatClock, formatDuration, formatWhen, type SessionSummary } from "../../lib/sessions";
import {
  AccountIcon, AlertIcon, BuildIcon, CheckIcon, ChevronRightIcon, HistoryIcon, HostRealmIcon, LibraryIcon, PlayIcon, RefreshIcon, RuntimeIcon,
  ServersIcon, ShieldIcon,
} from "../../components/icons";
import { Modal } from "../../components/Modal";
import { ConnectionCheckSection } from "../../components/ConnectionCheckCard";
import { AetherMark } from "../../components/AetherMark";
import { BrandLogo } from "../../components/BrandLogo";
import { ArtBackdrop } from "../../components/ArtBackdrop";
import { Banner } from "../../components/Banner";
import { DownloadProgress } from "../../components/DownloadProgress";
import { DeactivationBanner } from "../../components/DeactivationBanner";
import { LocalServerBadge } from "../../components/LocalServerWarning";
import { useServer } from "../../servers/ServerContext";
import { realmNameForUsername, serverNaming, statusNaming } from "../../servers/serverNames";
import { officialPlayStep, serverStatusBadge } from "../../servers/officialPlay";
import { useRealmTrust } from "../../servers/RealmTrust";
import { realmJoinStep, realmPlayBlock } from "../../servers/realmStatus";
import { LOCAL_REALM_HOST, LOCAL_REALM_START, LOCAL_REALM_STOP } from "../../lib/optionalRealmHost";
import { useRealmStatus } from "../../servers/useRealmStatus";

function gameRootPath(exePath: string): string {
  return exePath
    .replace(/\\Archon\\Binaries\\Win64\\Dauntless-Win64-Shipping\.exe$/i, "")
    .replace(/\\Binaries\\Win64\\Dauntless-Win64-Shipping\.exe$/i, "")
    .replace(/\\Dauntless-Win64-Shipping\.exe$/i, "");
}

/** Stagger index for the `.reveal` entry animation. */
function at(index: number): CSSProperties {
  return { "--i": index } as CSSProperties;
}

type PlayPhase =
  | { status: "idle" }
  | { status: "locating" }
  | { status: "verifying" }
  | { status: "checkingStatus" }
  | { status: "updatingRuntime" }
  | { status: "requestingSession" }
  | { status: "launching" }
  | { status: "running" }
  | { status: "error"; message: string; verify?: boolean; realmRestart?: boolean };

function phaseLabel(phase: PlayPhase): string | null {
  switch (phase.status) {
    case "verifying": return "Verifying installation…";
    case "checkingStatus": return "Verifying game status…";
    case "updatingRuntime": return "Updating runtime…";
    case "locating": return "Selecting install path…";
    case "requestingSession": return "Requesting game session…";
    case "launching": return "Launching Dauntless…";
    default: return null;
  }
}

/** [2026-10-28] The Play button's word while a step runs. The step itself is the card's title; a short word keeps the button
 *  at its width, so the card does not move while Play runs. */
function phaseButton(phase: PlayPhase): string {
  switch (phase.status) {
    case "verifying":
    case "checkingStatus": return "Verifying…";
    case "updatingRuntime": return "Updating…";
    case "locating": return "Selecting…";
    default: return "Launching…";
  }
}

/** [2026-10-28] Restart realm's steps: the card's title, then the button's short word (the button keeps its width). */
type RealmRestartStep = "stopping" | "updating" | "starting";
const REALM_RESTART_TITLE: Record<RealmRestartStep, string> = {
  stopping: "Stopping your realm…",
  updating: "Updating the runtime…",
  starting: "Starting your realm…",
};
const REALM_RESTART_BUTTON: Record<RealmRestartStep, string> = {
  stopping: "Stopping…",
  updating: "Updating…",
  starting: "Starting…",
};

type RuntimeView =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "known"; status: RuntimeUpdateStatus }
  | { state: "unavailable" };

// The manifest check is a network call; reuse a recent answer when Home remounts on tab switches.
let runtimeCache: { channel: string; serverId: string; at: number; status: RuntimeUpdateStatus } | null = null;
const RUNTIME_CACHE_MS = 120_000;

interface HomeTabProps {
  onOpenAccount?: () => void;
  // [2026-10-16] "servers" (the Realms page): an invite is answered there. [2026-10-19] "host": the Host realm page.
  onNavigate?: (tab: "settings" | "library" | "servers" | "host" | "sessions") => void;
  /** [2026-10-19] This build has the Host realm page (an optional panel): Home then offers to create a realm there. */
  hostAvailable?: boolean;
  /** [2026-10-23] Realm invites waiting for an answer (the Realms tile says so). */
  inviteCount?: number;
}

export function HomeTab({ onOpenAccount = () => {}, onNavigate = () => {}, hostAvailable = false, inviteCount = 0 }: HomeTabProps) {
  const { account, accountCheckedAt, accountRefreshing, accountRefreshError, refreshAccount } = useAuth();
  const { policy, refreshPolicy } = usePolicy();
  const services = useServices();
  const { openWarning, selected, officialPlay, servers, select } = useServer();
  const realmTrust = useRealmTrust();
  // [2026-10-16] A selected Paradox realm's own state (its host may not have started it), for the badge and Play.
  // [2026-10-16] Read for the signed-in account: the realm list is the PC's, so another account may not be in the realm yet.
  const { status: realmStatus, refresh: refreshRealm, markRequested } = useRealmStatus(selected, account?.userId);
  // [2026-10-16] "Ask to join" on Home: the request was sent from here (the line says so), its call runs, or it failed.
  const [joinRequestedHere, setJoinRequestedHere] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  // [2026-10-29] Refresh says "Updated" for a moment once everything was read again.
  const [refreshedNow, setRefreshedNow] = useState(false);
  // [2026-10-23] The Diagnostics popup (the connection check).
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  // [2026-10-26] Play is starting the player's own realm before the game ("Start your realm and play").
  const [startingRealm, setStartingRealm] = useState(false);
  // [2026-10-28] Restart realm (a runtime update waits for this PC's realm) is at this step.
  const [realmRestartStep, setRealmRestartStep] = useState<RealmRestartStep | null>(null);
  // Players in this PC's realm, read when Restart realm is offered (a restart disconnects them for a moment).
  const [realmPlayers, setRealmPlayers] = useState<number | null>(null);
  useEffect(() => {
    setJoinRequestedHere(false);
    setJoinError(null);
  }, [selected?.id, account?.userId]);
  // [2026-10-14] A deactivated account (a deletion was requested) cannot start the game: Play says why instead.
  const rules = useAccountRules();
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [install, setInstall] = useState<InstallStatus | null>(null);
  const [phase, setPhase] = useState<PlayPhase>({ status: "idle" });
  // [2026-10-15] Play asked a realm's host for approval: this is information (the player waits), not an error.
  const [playNotice, setPlayNotice] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<RuntimeView>({ state: "idle" });
  const [runtimeNonce, setRuntimeNonce] = useState(0);
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [sessionsNonce, setSessionsNonce] = useState(0);
  const mountedRef = useRef(true);
  const playLockRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const refreshInstall = useCallback(async () => {
    setPhase({ status: "verifying" });
    try {
      // Startup prefetch already lives in Rust. Home only reads installation health;
      // policy changes must not restart repair or reset an active Play operation.
      const status = await getInstallStatus();
      // Home remounts on every tab switch; keep showing a running game instead of offering Play.
      const running = await isGameRunning().catch(() => false);
      if (mountedRef.current) {
        setInstall(status);
        setPhase({ status: running ? "running" : "idle" });
      }
    } catch {
      if (mountedRef.current) {
        setPhase({ status: "error", message: "Couldn't check your installation." });
      }
    }
  }, []);

  useEffect(() => {
    refreshInstall();
  }, [refreshInstall]);

  useEffect(() => {
    // Rust emits this when the client it launched exits, so Play comes back on its own.
    const unlistenPromise = onGameExited(() => {
      if (!mountedRef.current) return;
      setPhase((current) => current.status === "running" ? { status: "idle" } : current);
      setSessionsNonce((value) => value + 1);
      getInstallStatus()
        .then((status) => { if (mountedRef.current) setInstall(status); })
        .catch(() => {});
    });
    // [2026-10-29] A game that ran without our runtime reached none of our servers: say why under Play.
    const missingPromise = onGameRuntimeMissing((message) => {
      if (!mountedRef.current) return;
      setPhase({ status: "error", message });
    });
    return () => {
      void unlistenPromise.then((unlisten) => unlisten());
      void missingPromise.then((unlisten) => unlisten());
    };
  }, []);

  // Real runtime state from the signed manifest for this account's channel.
  const channel = policy?.channel;
  const located = install?.located === true;
  // [2026-10-13 realms S1] The status describes the selected server. A local server's runtime files are the realm's
  // own, so there is no signed manifest to check for them; the cached answer belongs to one server.
  const serverId = install?.serverId ?? "official";
  const serverKind = install?.serverKind ?? "official";
  const runtimeManaged = install?.runtimeManaged !== false;
  useEffect(() => {
    if (!channel || !located || !runtimeManaged) {
      setRuntime({ state: "idle" });
      return;
    }
    if (runtimeCache && runtimeCache.channel === channel && runtimeCache.serverId === serverId && Date.now() - runtimeCache.at < RUNTIME_CACHE_MS) {
      setRuntime({ state: "known", status: runtimeCache.status });
      return;
    }
    let cancelled = false;
    setRuntime({ state: "checking" });
    checkRuntimeUpdate(channel)
      .then((status) => {
        runtimeCache = { channel, serverId, at: Date.now(), status };
        if (!cancelled) setRuntime({ state: "known", status });
      })
      .catch(() => { if (!cancelled) setRuntime({ state: "unavailable" }); });
    return () => { cancelled = true; };
  }, [channel, located, runtimeManaged, serverId, runtimeNonce]);

  const invalidateRuntime = useCallback(() => {
    runtimeCache = null;
    setRuntimeNonce((value) => value + 1);
  }, []);

  // This account's recent Play sessions, read from the local session folders.
  const accountId = account?.userId;
  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    getRecentSessions(accountId, 4)
      .then((next) => { if (!cancelled) setSessions(next); })
      .catch(() => { if (!cancelled) setSessions([]); });
    return () => { cancelled = true; };
  }, [accountId, sessionsNonce]);

  const handleLocate = useCallback(async () => {
    if (playLockRef.current) return;
    playLockRef.current = true;
    setPhase({ status: "locating" });
    try {
      let status = await pickInstallPath();
      if (status.located) {
        try {
          const freshPolicy = await refreshPolicy();
          if (!mountedRef.current) return;
          if (!freshPolicy) throw new Error("Account policy unavailable");
          await installRuntimeUpdate(freshPolicy.channel);
          status = await getInstallStatus();
        } catch {
          // Keep the selected path. Play will retry signed runtime repair if this first pass fails.
        }
      }
      if (mountedRef.current) {
        setInstall(status);
        setPhase({ status: "idle" });
        invalidateRuntime();
      }
    } catch (err) {
      if (mountedRef.current) {
        setPhase({ status: "error", message: sanitizeError(typeof err === "string" ? err : undefined) || "Couldn't locate Dauntless." });
      }
    } finally {
      playLockRef.current = false;
    }
  }, [refreshPolicy, invalidateRuntime]);

  const handleRepair = useCallback(async () => {
    if (!install || !install.located || !install.error || playLockRef.current || (phase.status !== "idle" && phase.status !== "error")) return;
    playLockRef.current = true;
    setPhase({ status: "updatingRuntime" });
    try {
      const freshPolicy = await refreshPolicy();
      if (!freshPolicy) throw "Couldn't verify your account access. Check your connection and try again.";
      if (!mountedRef.current) return;
      await installRuntimeUpdate(freshPolicy.channel);
      const refreshed = await getInstallStatus();
      if (mountedRef.current) {
        setInstall(refreshed);
        setPhase({ status: "idle" });
        invalidateRuntime();
      }
    } catch (err) {
      if (mountedRef.current) {
        setPhase({ status: "error", message: sanitizeError(typeof err === "string" ? err : undefined) || "Couldn't repair the installation." });
      }
    } finally {
      playLockRef.current = false;
    }
  }, [install, phase.status, refreshPolicy, invalidateRuntime]);

  const handlePlay = useCallback(async () => {
    if (!install || !account || playLockRef.current || (phase.status !== "idle" && phase.status !== "error")) return;
    if (rules.deactivatedUntil !== null || rules.deletionChecking) return;
    playLockRef.current = true;
    setPlayNotice(null);
    setPhase({ status: "requestingSession" });

    try {
      // Re-sync flags and channel from current account policy immediately before launch.
      const freshPolicy = await refreshPolicy();
      if (!freshPolicy) throw new Error("Couldn't verify your account access. Check your connection and try again.");
      if (!mountedRef.current) return;
      // [2026-10-14 realms] A realm is entered only with the host the player agreed to: they are asked first when there is none.
      if (selected && !(await realmTrust.ensureHost(selected))) {
        if (mountedRef.current) setPhase({ status: "idle" });
        return;
      }
      // Rust repairs/verifies signed runtime, validates the executable and entitlement, then requests the ticket.
      setPhase({ status: "launching" });
      try {
        await secureLaunch(freshPolicy.channel);
      } catch (err) {
        // [2026-10-14 realms] The realm's name now belongs to another host: the player decides before anything starts. Trusting
        // the new host carries on with this Play; cancelling keeps the old host and starts nothing.
        if (err !== REALM_OWNER_CHANGED || !selected) throw err;
        if (!(await realmTrust.trustNewHost(selected))) {
          if (mountedRef.current) setPhase({ status: "idle" });
          return;
        }
        await secureLaunch(freshPolicy.channel);
      }
      if (mountedRef.current) {
        setPhase({ status: "running" });
        setSessionsNonce((value) => value + 1);
        invalidateRuntime();
      }
    } catch (err) {
      // [2026-10-15] The request to the host is sent: the player waits for an answer and presses Play again after it.
      if (err === REALM_JOIN_REQUESTED) {
        refreshRealm();
        if (mountedRef.current) {
          const realmName = selected ? serverNaming(selected).primary : "";
          setPlayNotice(realmName
            ? `Request sent to ${realmName}. Wait for the host to approve it, then press Play again.`
            : "Request sent to the host. Wait for the host to approve it, then press Play again.");
          setPhase({ status: "idle" });
        }
        return;
      }
      // [2026-10-14] A refusal for a deactivated account: the sentence names the day, and the banner is read again.
      const deactivated = isDeactivationRefusal(err);
      if (deactivated) void rules.reloadDeletion().catch(() => {});
      if (mountedRef.current) {
        // [2026-10-14 realms] The host check's token reads as a sentence (the host is confirmed before the next Play).
        const text = err === REALM_HOST_KEY_REQUIRED ? "Confirm this realm's host before you play." : typeof err === "string" ? err : err instanceof Error ? err.message : undefined;
        // [2026-10-20] The game-files check: the sentence without its code. [2026-11-03] Extra files, damaged files or another game version: Play becomes Verify, which opens Library's checks.
        const gameFiles = gameFolderRefusal(text);
        // [2026-10-28] The runtime update waits only for this PC's realm: Play becomes Restart realm (not an error) where this build
        // can stop and start the realm.
        const realmRestart = isRealmRestartRefusal(text) && LOCAL_REALM_STOP != null && LOCAL_REALM_START != null;
        setPhase(realmRestart
          ? { status: "error", message: sanitizeError(text), realmRestart: true }
          : gameFiles
            ? { status: "error", message: gameFiles.message, verify: true }
            : { status: "error", message: sanitizeError(text) || "Couldn't launch Dauntless." });
      }
    } finally {
      playLockRef.current = false;
    }
  }, [install, account, phase.status, refreshPolicy, invalidateRuntime, selected, realmTrust, rules, refreshRealm]);


  // [2026-10-16] Asks the selected realm's host to let this account in (the call the Realms page makes when a realm is added).
  // [2026-10-26] Starts this PC's realm with its
  // saved limits, waits until it is online (at most 3 minutes), then plays as usual. A refusal is shown under Play.
  const handleStartAndPlay = useCallback(async () => {
    if (!LOCAL_REALM_START || startingRealm || playLockRef.current) return;
    setStartingRealm(true);
    setJoinError(null);
    try {
      // [2026-11-05] A waiting runtime update is installed
      // while the realm is still stopped, so the realm starts on the new runtime and Play does not turn into Restart realm.
      if (runtime.state === "known" && runtime.status.available) {
        const freshPolicy = await refreshPolicy();
        if (!freshPolicy) throw "Couldn't verify your account access. Check your connection and try again.";
        setRealmRestartStep("updating");
        try {
          await installRuntimeUpdate(freshPolicy.channel);
        } finally {
          if (mountedRef.current) setRealmRestartStep(null);
        }
        invalidateRuntime();
      }
      const refused = await LOCAL_REALM_START();
      if (refused) {
        if (mountedRef.current) setJoinError(refused);
        return;
      }
      const deadline = Date.now() + 180_000;
      for (;;) {
        const local = LOCAL_REALM_HOST ? await LOCAL_REALM_HOST().catch(() => null) : null;
        if (!mountedRef.current) return;
        if (local?.state === "online") break;
        if (local?.state === "stopped" || Date.now() > deadline) {
          setJoinError("Your realm did not start. Open the Host realm page to see why.");
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 2000));
      }
      refreshRealm();
      setStartingRealm(false);
      await handlePlay();
    } catch (err) {
      if (mountedRef.current) setJoinError(sanitizeError(typeof err === "string" ? err : err instanceof Error ? err.message : "") || "Your realm did not start.");
    } finally {
      if (mountedRef.current) setStartingRealm(false);
    }
  }, [startingRealm, refreshRealm, handlePlay, runtime, refreshPolicy, invalidateRuntime]);

  // [2026-10-28] Restart realm: a runtime update waits while this PC's realm servers use the runtime. Stop the realm, install the
  // update, start the realm again with its saved limits (at most 3 minutes), then play. A refusal at any step shows under the button;
  // a failed update still starts the realm again, so the realm is never left stopped by this button.
  const handleRestartAndPlay = useCallback(async () => {
    if (!LOCAL_REALM_STOP || !LOCAL_REALM_START || !LOCAL_REALM_HOST || realmRestartStep || startingRealm || playLockRef.current) return;
    const readHost = LOCAL_REALM_HOST;
    const waitFor = async (want: "stopped" | "online", limitMs: number): Promise<boolean> => {
      const deadline = Date.now() + limitMs;
      for (;;) {
        // [2026-11-05] Not tied to Home being open: leaving Home mid-restart
        // returned here and left the realm stopped. The realm steps run to the end; only the page updates need Home.
        const local = await readHost().catch(() => null);
        if (local?.state === want) return true;
        if ((want === "online" && local?.state === "stopped") || Date.now() > deadline) return false;
        await new Promise((resolve) => window.setTimeout(resolve, 1500));
      }
    };
    setJoinError(null);
    setPlayNotice(null);
    setPhase({ status: "idle" });
    let updateError: string | null = null;
    try {
      setRealmRestartStep("stopping");
      const stopRefused = await LOCAL_REALM_STOP();
      if (stopRefused || !(await waitFor("stopped", 60_000))) {
        if (mountedRef.current) setJoinError(stopRefused ?? "Your realm did not stop. Open the Host realm page to stop it.");
        return;
      }
      if (mountedRef.current) setRealmRestartStep("updating");
      try {
        const freshPolicy = await refreshPolicy();
        if (!freshPolicy) throw "Couldn't verify your account access. Check your connection and try again.";
        await installRuntimeUpdate(freshPolicy.channel);
        invalidateRuntime();
      } catch (err) {
        updateError = sanitizeError(typeof err === "string" ? err : err instanceof Error ? err.message : "") || "The runtime could not be updated.";
      }
      // The realm is stopped now: it starts again whatever page is open, so this button never leaves it stopped.
      if (mountedRef.current) setRealmRestartStep("starting");
      const startRefused = await LOCAL_REALM_START();
      if (startRefused || !(await waitFor("online", 180_000))) {
        if (mountedRef.current) setJoinError(updateError ?? startRefused ?? "Your realm did not start. Open the Host realm page to see why.");
        return;
      }
      if (!mountedRef.current) return;
      refreshRealm();
      if (updateError) {
        setJoinError(updateError);
        return;
      }
      setRealmRestartStep(null);
      await handlePlay();
    } catch (err) {
      if (mountedRef.current) setJoinError(sanitizeError(typeof err === "string" ? err : err instanceof Error ? err.message : "") || "Your realm could not be restarted.");
    } finally {
      if (mountedRef.current) setRealmRestartStep(null);
    }
  }, [realmRestartStep, startingRealm, refreshPolicy, invalidateRuntime, refreshRealm, handlePlay]);

  const handleAskToJoin = useCallback(async () => {
    if (!selected || joinBusy) return;
    setJoinBusy(true);
    setJoinError(null);
    try {
      const answer = await realmRequestJoin(selected.id);
      if (!mountedRef.current) return;
      if (answer === "REQUESTED") {
        setJoinRequestedHere(true);
        markRequested();
      }
      refreshRealm();
    } catch (err) {
      if (mountedRef.current) {
        setJoinError(typeof err === "string" && err.trim() ? err : err instanceof Error ? err.message : "Couldn't send the request. Try again.");
      }
    } finally {
      if (mountedRef.current) setJoinBusy(false);
    }
  }, [selected, joinBusy, markRequested, refreshRealm]);

  const restoreFromHome = useCallback(async () => {
    setRestoreError(null);
    try {
      await rules.restoreAccount();
    } catch (err) {
      setRestoreError(typeof err === "string" ? err : err instanceof Error ? err.message : "Couldn't restore the account.");
    }
  }, [rules]);

  const handleCheckStatus = useCallback(async () => {
    if (playLockRef.current) return;
    playLockRef.current = true;
    setPhase({ status: "checkingStatus" });
    try {
      const running = await isGameRunning();
      if (!mountedRef.current) return;
      if (running) {
        setPhase({ status: "running" });
      } else {
        const fresh = await getInstallStatus();
        if (mountedRef.current) setInstall(fresh);
        if (mountedRef.current) setPhase({ status: "idle" });
        setSessionsNonce((value) => value + 1);
      }
    } catch {
      if (mountedRef.current) setPhase({ status: "running" });
    } finally {
      playLockRef.current = false;
    }
  }, []);

  const progressLabel = phaseLabel(phase);
  const hasError = install?.error != null;
  const runtimeRepairRequired = install?.runtimeRepairRequired === true;
  const fatalInstallError = hasError && !runtimeRepairRequired;
  const gameRunning = phase.status === "running";
  const ready = located && !fatalInstallError;
  // Play can be off for a whole server (a local server whose warning has not been accepted).
  // [2026-10-14] While the account is deactivated Play says the deletion day; while its state is being read, Play waits.
  const accountBlock = rules.deactivatedUntil !== null
    ? deactivationMessage(rules.deactivatedUntil)
    : rules.deletionChecking ? "Checking your account…" : null;
  // [2026-10-15] The official server's play switch is off: Play waits there, and says so (the backend's message, if any).
  // [2026-10-19] And offers the next step instead of a dead "Unavailable": the account's own realm when this PC lists it
  // ("Use my realm"), otherwise "Create your realm" (the Host realm page; the Realms page in a build without hosting).
  const ownRealmName = account && !account.needsUsername ? realmNameForUsername(account.displayName ?? "") : "";
  const ownRealm = ownRealmName
    ? (servers ?? []).find((server) => server.kind === "paradox_realm" && server.realmName === ownRealmName) ?? null
    : null;
  const officialStep = serverKind === "official" ? officialPlayStep(officialPlay, { ownRealm: ownRealm != null, hostAvailable }) : null;
  const officialBlock = officialStep?.line ?? null;
  // [2026-10-16] A realm that has not let this account in yet: the step comes first (Ask to join, the request waits, or an
  // invite to accept on the Realms page). Then a realm whose host has not started it: Play waits and says so.
  const realmLabel = selected ? serverNaming(selected).primary : "this realm";
  const joinStep = serverKind === "paradox_realm" ? realmJoinStep(realmStatus, realmLabel, joinRequestedHere) : null;
  // [2026-10-26] The player's own realm, stopped: Play starts it first (this launcher hosts), so it does not hold Play.
  const startOwnFirst = serverKind === "paradox_realm" && LOCAL_REALM_START != null && realmStatus?.own === true && realmStatus.state === "offline";
  const realmBlock = serverKind === "paradox_realm" ? realmPlayBlock(realmStatus, { canStartOwn: LOCAL_REALM_START != null }) : null;
  const playBlocked = ready ? install?.playBlockedReason ?? officialBlock ?? accountBlock ?? joinStep?.line ?? realmBlock : null;
  const joinStepShown = joinStep != null && playBlocked === joinStep.line;
  const officialStepShown = officialStep != null && playBlocked === officialStep.line;
  // [2026-10-26] Play becomes "Choose another
  // realm" (the Realms page), with "Start your own realm" under it.
  const otherRealmOffline = realmBlock != null && playBlocked === realmBlock && realmStatus?.own === false && realmStatus.state === "offline";
  const canPlay = ready && !playBlocked && (install?.exeSha256 != null || runtimeRepairRequired) && (phase.status === "idle" || phase.status === "error");
  const canRepair = located && runtimeRepairRequired && !gameRunning && (phase.status === "idle" || phase.status === "error");
  const busy = startingRealm || realmRestartStep != null || (phase.status !== "idle" && phase.status !== "error" && phase.status !== "running");
  // [2026-10-28] Play becomes Restart realm when the runtime update waits for this PC's realm: after Play was refused for it, or
  // known ahead (an update is published and the selected realm is this PC's own, serving).
  const realmRestartNeeded = LOCAL_REALM_STOP != null && LOCAL_REALM_START != null && !gameRunning && (
    (phase.status === "error" && phase.realmRestart === true)
    || (runtime.state === "known" && runtime.status.available && realmStatus?.own === true && realmStatus.state === "serving")
  );
  useEffect(() => {
    if (!realmRestartNeeded || !LOCAL_REALM_HOST) {
      setRealmPlayers(null);
      return;
    }
    let cancelled = false;
    LOCAL_REALM_HOST().then((local) => { if (!cancelled) setRealmPlayers(local.players ?? null); }).catch(() => {});
    return () => { cancelled = true; };
  }, [realmRestartNeeded]);
  const busyTitle = realmRestartStep ? REALM_RESTART_TITLE[realmRestartStep] : startingRealm ? "Starting your realm…" : progressLabel;
  const liveSession = gameRunning && sessions?.[0] && !sessions[0].exitedAt ? sessions[0] : null;

  // [2026-11-03] Play was refused for the game
  // folder (other projects' files, damaged files, another game version): the card says so and Play becomes Verify.
  const verifyNeeded = !gameRunning && !busy && phase.status === "error" && phase.verify === true;
  const statusTitle = gameRunning
    ? "Dauntless is running"
    : verifyNeeded
      ? "Check your game files"
    : ready
      ? joinStepShown
        ? realmStatus?.standing === "requested"
          ? "Waiting for the host"
          : realmStatus?.standing === "invited"
            ? "You're invited"
            : realmStatus?.standing === "solo" ? "Unavailable: solo mode" : "Not in this realm yet"
        : officialStepShown && officialStep ? officialStep.title
        : otherRealmOffline ? "Realm offline"
        : playBlocked ? "Play isn't available yet" : realmRestartNeeded ? "Runtime update ready" : runtimeRepairRequired ? "Runtime will be repaired"
        : startOwnFirst ? "Start your realm and play" : "Ready to launch"
      : located
        ? install?.gameBuild?.verdict === "otherVersion" ? "Wrong Dauntless version" : "Installation needs attention"
        : "Select your game folder";
  const statusDescription = gameRunning
    ? liveSession
      ? `Started at ${formatClock(Date.parse(liveSession.startedAt))}. Play returns when the game closes.`
      : "Play returns when the game closes."
    : verifyNeeded && phase.status === "error"
      ? phase.message
    // [2026-10-28] Through Restart realm's steps (the realm is down meanwhile, which is no reason to say Play is held).
    : realmRestartStep
      ? startingRealm ? "The runtime update installs first, then your realm and Dauntless start." : "Your realm restarts with the new runtime, then Dauntless starts."
    : ready && playBlocked
      ? playBlocked
    : ready && realmRestartNeeded
      // One line, so the card keeps its height through the restart.
      ? realmPlayers
        ? `Restart your realm to update the runtime, then play. ${realmPlayers === 1 ? "1 player" : `${realmPlayers} players`} in it reconnect${realmPlayers === 1 ? "s" : ""} in about a minute.`
        : "Your realm is running on this PC. Restart it to update the runtime, then play."
    : ready && startOwnFirst
      ? "Play starts your realm on this PC (Ramsgate, Training and hunts), then the game."
    : ready && runtimeRepairRequired
      ? "The signed runtime is downloaded and verified when you press Play."
      : ready
        ? runtimeManaged
          ? "Game folder found. Files and the signed runtime are verified with the server on Play."
          : "Game folder found. This server's own backend checks your files when you press Play."
        : located && hasError
          ? sanitizeError(install?.error)
          : "Point the launcher at your Dauntless folder to get started.";

  const buttonText = gameRunning
    ? "Check status"
    : verifyNeeded
      ? "Verify"
    : busy
      ? realmRestartStep ? REALM_RESTART_BUTTON[realmRestartStep] : startingRealm ? "Starting realm…" : phaseButton(phase)
      : canPlay
        ? realmRestartNeeded ? "Restart realm" : "Play"
        : playBlocked
          ? joinStepShown && joinStep
            ? joinBusy ? "Sending…" : joinStep.button
            : officialStepShown && officialStep
              ? officialStep.button
            : playBlocked === realmBlock
              ? otherRealmOffline ? "Choose another realm" : realmStatus?.state === "starting" ? "Realm starting" : "Realm offline"
              : "Unavailable"
          : canRepair
            ? "Repair"
            : "Locate game";
  const joinAction = !gameRunning && !busy && joinStepShown && joinStep?.action
    ? joinStep.action === "ask" ? () => void handleAskToJoin() : () => onNavigate("servers")
    : null;
  const officialAction = !gameRunning && !busy && officialStepShown && officialStep
    ? officialStep.action === "use-realm" && ownRealm
      ? () => void select(ownRealm.id).catch((err: unknown) => setJoinError(sanitizeError(typeof err === "string" ? err : err instanceof Error ? err.message : "")))
      : () => onNavigate(officialStep.action === "create-realm" ? "host" : "servers")
    : null;
  const offlineAction = !gameRunning && !busy && otherRealmOffline ? () => onNavigate("servers") : null;
  // [2026-10-26] "Start your own realm": the player's realm when this PC lists it (Home then offers to start it and play), else the
  // Host realm page to create it.
  const startOwnInstead = () => {
    if (ownRealm) void select(ownRealm.id).catch((err: unknown) => setJoinError(sanitizeError(typeof err === "string" ? err : err instanceof Error ? err.message : "")));
    else onNavigate(hostAvailable ? "host" : "servers");
  };
  const buttonAction = gameRunning ? handleCheckStatus : verifyNeeded ? () => onNavigate("library") : joinAction ?? officialAction ?? offlineAction
    ?? (canPlay
      ? realmRestartNeeded ? () => void handleRestartAndPlay() : startOwnFirst ? () => void handleStartAndPlay() : handlePlay
      : canRepair ? handleRepair : handleLocate);
  // [2026-10-30] Restart realm is gold, so a waiting runtime update reads apart from Play.
  const updateWaiting = !busy && !gameRunning && canPlay && realmRestartNeeded;
  const playVariant = busy ? " is-busy" : gameRunning ? " is-running" : verifyNeeded ? " is-update" : canPlay ? updateWaiting ? " is-update" : "" : " is-secondary";

  // ---- Status cards: every value below comes from a native call or the backend. ----
  const target = install?.targetChangelist ?? null;
  const targetName = buildName(target);
  // [2026-10-28] The located folder holding another release (2.1.1 and the like) is named here, not the launcher's target.
  const otherRelease = located && install?.gameBuild?.verdict === "otherVersion" ? install.gameBuild : null;
  const buildValue = otherRelease
    ? `Dauntless ${otherRelease.version && otherRelease.version !== "2.x" ? otherRelease.version : "2.x"}`
    : target ? `Dauntless ${targetName ?? `CL ${target}`}` : "Dauntless";
  const serverChangelist = services.supportedChangelist;
  const buildMatches = !otherRelease && target != null && serverChangelist != null && target === serverChangelist;
  const buildMismatch = otherRelease != null || (target != null && serverChangelist != null && target !== serverChangelist);
  const buildNote = otherRelease
    ? "Not supported · needs Dauntless 1.14.7"
    : target == null
      ? "Reading the launcher target…"
      : serverChangelist == null
        ? services.health === "unreachable" ? `CL ${target} · server unreachable` : `CL ${target}`
        : buildMatches
          ? `CL ${target} · matches server`
          : `Server expects CL ${serverChangelist}`;

  const accountStatus = account?.status === "banned"
    ? "Account banned"
    : account?.status === "disabled"
      ? "Account disabled"
      : account?.approvalStatus === "pending"
        ? "Approval pending"
        : account?.approvalStatus === "rejected"
          ? "Access rejected"
          : account?.status === "active" && account.approvalStatus === "approved"
            ? "Access approved"
            : "Status unavailable";
  const accountNote = accountRefreshing
    ? "Refreshing status…"
    : accountRefreshError
      ? "Status sync delayed"
      : accountCheckedAt
        ? `${accountStatus} · ${formatClock(accountCheckedAt)}`
        : accountStatus;

  let runtimeValue = "Needs setup";
  let runtimeNote = "Select your game folder";
  let runtimeTone: "" | " good" | " warn" | " busy" = "";
  if (located && !runtimeManaged) {
    runtimeValue = "Realm's own files";
    runtimeNote = "Not updated by the launcher";
  } else if (located && runtimeRepairRequired) {
    runtimeValue = "Repair needed";
    runtimeNote = "Fixed automatically on Play";
    runtimeTone = " warn";
  } else if (located && runtime.state === "checking") {
    runtimeValue = "Checking…";
    runtimeNote = `Signed ${channel ?? "runtime"} manifest`;
    runtimeTone = " busy";
  } else if (located && runtime.state === "known" && runtime.status.version) {
    runtimeValue = `Runtime v${runtime.status.version}`;
    runtimeNote = runtime.status.available ? "Update installs on Play" : `Up to date · ${channel ?? "stable"} channel`;
    runtimeTone = runtime.status.available ? " warn" : " good";
  } else if (located && runtime.state === "known") {
    runtimeValue = "No release published";
    runtimeNote = `Nothing on the ${channel ?? "stable"} channel`;
    runtimeTone = " warn";
  } else if (located && runtime.state === "unavailable") {
    runtimeValue = "Not checked";
    runtimeNote = "Play verifies it anyway";
  } else if (located) {
    runtimeValue = "Waiting for account";
    runtimeNote = "Checked once your policy loads";
  }

  // [2026-10-15] The line under the player's name (the kicker above the name says "Welcome back,"). [2026-10-29] One line in both
  // states, so the Play card does not move when the game starts.
  const heroCopy = gameRunning
    ? "Your Slayer is out in the Shattered Isles. Happy hunting."
    : "Good to see you again. Grab your gear and let's hunt.";
  // [2026-10-15] One status badge for the selected server, next to its kind (the official server, a realm or a local one).
  // [2026-10-16] A realm's badge follows the realm (its host's state), not only our backend's health.
  const statusBadge = serverStatusBadge({ kind: serverKind, health: services.health, officialPlay, realm: realmStatus });
  const nonStableChannel = channel && channel !== "stable" ? channel : null;
  // [2026-10-14] Which server Play uses: the kind in words, then its name (the official server is "Mystic Paradox"). A
  // realm is named by its realm name; the player's own name for it is a smaller line under that, only when it differs.
  const serverKindLabel = serverKind === "paradox_realm" ? "Paradox realm" : serverKind === "local" ? "Local server" : "Official server";
  const playNaming = statusNaming(install, selected);
  const playServerName = serverKind === "official" ? "Mystic Paradox" : playNaming?.primary || null;
  const playServerDetail = serverKind === "official" ? null : playNaming?.secondary ?? null;

  async function refreshAll(): Promise<void> {
    setRefreshingAll(true);
    setRefreshedNow(false);
    try {
      await Promise.allSettled([services.refresh(), refreshAccount(), refreshPolicy(), refreshInstall()]);
    } finally {
      if (mountedRef.current) {
        setRefreshingAll(false);
        setRefreshedNow(true);
        window.setTimeout(() => { if (mountedRef.current) setRefreshedNow(false); }, 1800);
      }
    }
  }

  // [2026-10-23] The quick tiles under the launch bar. Each says the one thing worth knowing before opening it.
  const quickTiles: Array<{ id: string; label: string; note: string; icon: ReactNode; tone?: "accent"; onClick: () => void }> = [
    {
      id: "servers",
      label: "Realms",
      note: inviteCount > 0 ? `${inviteCount} ${inviteCount === 1 ? "invite" : "invites"} waiting` : "Join or switch realms",
      icon: <ServersIcon />,
      tone: inviteCount > 0 ? "accent" : undefined,
      onClick: () => onNavigate("servers"),
    },
    ...(hostAvailable ? [{
      id: "host",
      label: "Host realm",
      note: "Start and manage your realm",
      icon: <HostRealmIcon />,
      onClick: () => onNavigate("host"),
    }] : []),
    {
      id: "library",
      label: "Library",
      note: located ? "Game folder and files" : "Choose your game folder",
      icon: <LibraryIcon />,
      onClick: () => onNavigate("library"),
    },
    {
      id: "diagnostics",
      label: "Diagnostics",
      note: "Check your connection",
      icon: <ShieldIcon />,
      onClick: () => setDiagnosticsOpen(true),
    },
  ];

  return (
    <div className="home home-a">
      <ArtBackdrop />
      <div className="watermark" aria-hidden="true"><AetherMark title={null} /></div>

      <div className="home-top">
        <header className="hero">
          {/* [2026-10-28] "Playing now" and the channel sit on the "Welcome back," line: a row of their own under the hero line
              pushed the Play card down when the game started. */}
          <div className="hero-kicker reveal" style={at(0)}>
            <p className="eyebrow">Welcome back,</p>
            {(gameRunning || nonStableChannel) && (
              <div className="hero-chips">
                {gameRunning && <span className="chip good"><span className="dot pulse" />Playing now</span>}
                {nonStableChannel && <span className="chip accent">{nonStableChannel === "beta" ? "Beta" : "Dev"} channel</span>}
              </div>
            )}
          </div>
          <h1 className="hero-name reveal" style={at(1)} title={account?.displayName}>{account?.displayName ?? "Slayer"}</h1>
          <span className="hero-rule" aria-hidden="true" />
          <p className="hero-copy reveal" style={at(2)}>{heroCopy}</p>
        </header>
      </div>

      {/* [2026-10-14] The account is deactivated and waits for its deletion: restore it, or the deletion day stands. */}
      {rules.deactivatedUntil !== null && (
        <div className="home-notice">
          <DeactivationBanner
            scheduledFor={rules.deactivatedUntil}
            restoring={rules.deletionBusy}
            error={restoreError}
            onRestore={() => void restoreFromHome()}
          />
        </div>
      )}

      {/* [2026-10-14 realms] A realm this player is in ended for them (the host went offline, or they were removed or banned). */}
      {realmTrust.notice && (
        <div className="home-notice">
          <Banner
            tone={realmTrust.notice.reason === "HOST_OFFLINE" || realmTrust.notice.reason === "OPERATOR" ? "muted" : "danger"}
            onDismiss={realmTrust.dismissNotice}
          >
            {/* [2026-10-14] A realm is named by its realm name, first, so the player knows which realm it was. */}
            {realmTrust.notice.realm && <strong>{realmTrust.notice.realm}: </strong>}
            {realmTrust.notice.message}
          </Banner>
        </div>
      )}

      <div className="home-body">
        <section className="glass glow launch reveal" style={at(3)} aria-label="Installation and launch status">
          <div className="launch-emblem"><BrandLogo /></div>
          <div className="launch-copy">
            <h2 className={`launch-title${updateWaiting || verifyNeeded ? " is-update" : ""}`} aria-live="polite">
              <span key={busy ? busyTitle : statusTitle} className="swap">{busy ? busyTitle : statusTitle}</span>
              {ready && !busy && !gameRunning && !runtimeRepairRequired && !playBlocked && !realmRestartNeeded && !verifyNeeded && (
                <span className="badge-ok" aria-label="Verified"><CheckIcon /></span>
              )}
            </h2>
            <p className="launch-desc">{statusDescription}</p>
            {/* [2026-10-28] The launcher's version moved to the sidebar's foot; the game folder has this line to itself. */}
            {located && install?.exePath && (
              <p className="launch-path mono" title={gameRootPath(install.exePath)}>{gameRootPath(install.exePath)}</p>
            )}
            {busy && <div className="loader-bar" role="progressbar" aria-label="Launcher task in progress" aria-valuetext={progressLabel ?? "Working"} />}
            {/* [2026-11-01] A runtime file download (at startup, or one Play waits for): how far it is. */}
            <DownloadProgress />
            {/* [2026-11-03] A game-folder refusal is the card's own text (Verify), not a second line under it. */}
            {phase.status === "error" && !phase.realmRestart && !phase.verify && <p className="launch-error" role="alert">{phase.message}</p>}
            {playNotice && phase.status !== "error" && <p className="launch-notice" role="status">{playNotice}</p>}
            {joinError && <p className="launch-error" role="alert">{joinError}</p>}
          </div>
          <div className="launch-actions">
            {/* [2026-10-14] The server Play will use, named in words (kind and name), so it is never a surprise. */}
            <div className="play-server" data-kind={serverKind}>
              <div className="play-server-head">
                <span className="play-server-kind">{serverKindLabel}</span>
                {statusBadge && (
                  <span className={`chip${statusBadge.tone === "neutral" ? "" : ` ${statusBadge.tone}`}`} data-testid="server-status">
                    {statusBadge.text}
                  </span>
                )}
                {serverKind === "local" && (
                  <LocalServerBadge onOpen={() => openWarning(serverId)}>LOCAL SERVER WARNING</LocalServerBadge>
                )}
              </div>
              {/* [2026-10-29] The name alone: the realm id (the host's username again) is in its tooltip, not a third line. */}
              {playServerName && (
                <p className="play-server-name" title={playServerDetail ? `${playServerName} (${playServerDetail})` : playServerName}>{playServerName}</p>
              )}
            </div>
            <div className="play-stack">
              <div className={`play-wrap${canPlay && !gameRunning && !busy ? " is-ready" : ""}`}>
                <button type="button" onClick={buttonAction} disabled={busy || joinBusy || (playBlocked != null && !gameRunning && !joinAction && !officialAction && !offlineAction)} className={`play${playVariant}`}>
                  {busy ? <span className="spinner" aria-hidden="true" /> : gameRunning ? <span className="dot pulse" aria-hidden="true" /> : verifyNeeded ? <ShieldIcon /> : canPlay ? realmRestartNeeded ? <RefreshIcon /> : <PlayIcon /> : null}
                  <span key={buttonText} className="swap">{buttonText}</span>
                </button>
              </div>
              {canRepair && canPlay && (
                <button type="button" className="btn btn-ghost btn-sm launch-secondary" onClick={handleRepair}>
                  Repair
                </button>
              )}
              {otherRealmOffline && !busy && (hostAvailable || ownRealm) && (
                <button type="button" className="btn btn-ghost btn-sm launch-secondary" onClick={startOwnInstead}>
                  Start your own realm
                </button>
              )}
            </div>
          </div>
        </section>

        {/* [2026-10-23] Quick links to the other pages, and the diagnostics popup. */}
        <nav className="home-quick" aria-label="Quick links">
          {quickTiles.map((tile, index) => (
            <button key={tile.id} type="button" className="glass glow home-tile reveal" style={at(4 + index)} onClick={tile.onClick}>
              <span className={`stat-icon${tile.tone === "accent" ? " good" : ""}`}>{tile.icon}</span>
              <span className="home-tile-copy">
                <span className="home-tile-label">{tile.label}</span>
                <span className="home-tile-note">{tile.note}</span>
              </span>
              <ChevronRightIcon className="home-tile-chev" />
            </button>
          ))}
        </nav>

        <div className="home-grid">
          <section className="glass panel home-details reveal" style={at(8)} aria-label="Launcher details">
            <div className="panel-head">
              <h2 className="panel-title"><BuildIcon />This PC</h2>
              {/* [2026-10-19] Reads the server status, the account (its access), the policy and the install again, without a restart.
                  [2026-10-28] In this card's head, like Logs opposite (it floated over the art). [2026-10-29] An outlined button (as
                  a ghost it read as text beside the gold line); a spinner while it reads, then "Updated" for a moment. */}
              <button
                type="button"
                className="btn btn-secondary btn-sm panel-action panel-refresh"
                onClick={() => void refreshAll()}
                disabled={refreshingAll}
                aria-busy={refreshingAll}
              >
                {refreshingAll
                  ? <><span className="spinner" aria-hidden="true" />Refresh</>
                  : refreshedNow ? <><CheckIcon />Updated</> : <><RefreshIcon />Refresh</>}
              </button>
            </div>
            <div className="stats">
              <article className="stat">
                <div className={`stat-icon${buildMatches ? " good" : buildMismatch ? " warn" : ""}`}><BuildIcon /></div>
                <div className="stat-copy">
                  <div className="stat-label">Build</div>
                  <div className="stat-value">{buildValue}</div>
                  <div className="stat-note"><span key={buildNote} className="swap">{buildNote}</span></div>
                </div>
              </article>
              <button
                type="button"
                className="stat"
                onClick={onOpenAccount}
                aria-label={`Manage ${account?.displayName ?? "your"} account. ${accountNote}.`}
              >
                <div className="stat-icon"><AccountIcon /></div>
                <div className="stat-copy">
                  <div className="stat-label">Account</div>
                  <div className="stat-value">{account?.displayName ?? "Signed in"}</div>
                  <div className="stat-note" aria-live="polite"><span key={accountNote} className="swap">{accountNote}</span></div>
                </div>
              </button>
              <button
                type="button"
                className="stat"
                onClick={() => onNavigate("library")}
                aria-label={`Runtime: ${runtimeValue}. ${runtimeNote}. Open the library.`}
              >
                <div className={`stat-icon${runtimeTone}`}>{runtimeTone === " warn" ? <AlertIcon /> : <RuntimeIcon />}</div>
                <div className="stat-copy">
                  <div className="stat-label">Runtime</div>
                  <div className="stat-value"><span key={runtimeValue} className="swap">{runtimeValue}</span></div>
                  <div className="stat-note"><span key={runtimeNote} className="swap">{runtimeNote}</span></div>
                </div>
              </button>
            </div>
          </section>

          <section className="glass panel home-sessions reveal" style={at(9)} aria-label="Recent sessions">
            <div className="panel-head">
              <h2 className="panel-title"><HistoryIcon />Recent sessions</h2>
              <button type="button" className="btn btn-secondary btn-sm panel-action" onClick={() => onNavigate("sessions")}>All sessions<ChevronRightIcon /></button>
            </div>
            {sessions == null ? (
              <div className="loader-bar" />
            ) : sessions.length === 0 ? (
              <p className="panel-empty">No sessions yet. Your Play history on this PC appears here.</p>
            ) : (
              <ul className="session-list">
                {sessions.map((session, index) => {
                  const outcome = describeExit(session.exitCode, session.exitedAt, gameRunning && index === 0);
                  const duration = session.exitedAt || outcome.tone === "live" ? formatDuration(session.startedAt, session.exitedAt) : null;
                  return (
                    <li key={session.id}>
                      <span className={`dot tone-${outcome.tone}${outcome.tone === "live" ? " pulse" : ""}`} aria-hidden="true" />
                      <div className="session-body">
                        <div className="session-when">{formatWhen(session.startedAt)}</div>
                        <div className="session-meta">{outcome.label}{session.channel !== "stable" ? ` · ${session.channel}` : ""}</div>
                      </div>
                      <span className="session-meta">{duration ?? ""}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </div>

      {/* [2026-10-23] Diagnostics: the Settings connection check (it includes our game files), run as the popup opens. */}
      {diagnosticsOpen && (
        <Modal
          title="Diagnostics"
          size="wide"
          onClose={() => setDiagnosticsOpen(false)}
          footer={(
            <>
              <button type="button" className="btn btn-ghost" onClick={() => { setDiagnosticsOpen(false); onNavigate("library"); }}>
                Scan game files in Library
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setDiagnosticsOpen(false)}>Close</button>
            </>
          )}
        >
          <ConnectionCheckSection autoRun />
        </Modal>
      )}
    </div>
  );
}
