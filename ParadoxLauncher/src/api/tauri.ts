import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ConnectionCheckReport, LauncherNotices, LauncherPolicy, LogCleanupReport, LogPaths, LogUploadPreview, LogUploadProgress, LogUploadReport, OfficialPlay, ServerStatusResponse, UsernameAvailabilityResponse } from "./types";
import type { SessionSummary } from "../lib/sessions";

/** [2026-10-13 realms S1] The three kinds of server the launcher can play on. */
export type ServerKind = "official" | "paradox_realm" | "local";

export interface InstallStatus {
  located: boolean;
  exePath?: string | null;
  exeSha256?: string | null;
  runtimeRepairRequired: boolean;
  error?: string | null;
  /** The Dauntless changelist this launcher and its signed runtime target. */
  targetChangelist?: number;
  /** Which server this status describes: the selected one unless a call named another. Absent = official. */
  serverId?: string;
  serverKind?: ServerKind;
  serverName?: string;
  /** Set when Play is off for this server whatever its installation holds (a local server whose warning is not accepted). */
  playBlockedReason?: string | null;
  /** False when the realm's own runtime files are used and the launcher neither checks nor updates them. */
  runtimeManaged?: boolean;
  /** [2026-10-28] Which Dauntless the located folder holds (read from the folder alone). */
  gameBuild?: GameBuild | null;
}

/** [2026-10-28] Which Dauntless a game folder holds (launch/game_build.rs): 1.14.7, another release (such as 2.1.1), a changed
 *  game program, or a folder that does not say. */
export interface GameBuild {
  verdict: "expected" | "otherVersion" | "changed" | "unknown";
  /** "1.14.7", "2.1.1", or "2.x" for a later release known only by its engine. */
  version?: string | null;
  changelist?: number | null;
  /** One sentence for the player. */
  summary: string;
}

/** The selected server's installation, or `serverId`'s. */
export async function getInstallStatus(serverId?: string): Promise<InstallStatus> {
  return invoke<InstallStatus>("get_install_status", { serverId });
}

/**
 * Opens the folder picker for the selected server, or for `serverId`. A cancelled dialog changes nothing. A Paradox realm
 * with no folder of its own runs from the official install, so its picker locates that install; `ownFolder` makes the
 * picked folder the realm's own instead.
 */
export async function pickInstallPath(serverId?: string, ownFolder?: boolean): Promise<InstallStatus> {
  return invoke<InstallStatus>("pick_install_path", { serverId, ownFolder });
}

export interface ServerView {
  id: string;
  kind: ServerKind;
  name: string;
  /** Local servers: `scheme://host[:port]`. */
  backendUrl?: string | null;
  /** Paradox realms: the realm's directory name. */
  realmName?: string | null;
  gameExePath?: string | null;
  /** Where the folder comes from: the server's own, the official install (a realm with no folder of its own), or none. */
  folderSource: "own" | "official" | "none";
  /** The game executable the server runs from (its own, or the official install's), when it has one. */
  folder?: string | null;
  /**
   * [2026-10-14 realms] Paradox realms: the host key the player agreed to. Absent until the host is confirmed; Play
   * needs it. The key itself is not a secret; the UI shows its short fingerprint.
   */
  hostPublicKey?: string | null;
  /** The server Play, the updater and the install check work on. */
  selected: boolean;
  /** Everything but the built-in official server. */
  removable: boolean;
  /** The game executable exists on disk. */
  located: boolean;
  /** Our signed runtime feed serves this server (false: the realm's own files). */
  usesOfficialFeed: boolean;
  playBlockedReason?: string | null;
  /** Why the saved folder cannot be used (for example it is the official install). */
  folderProblem?: string | null;
  /**
   * [2026-10-13 realms S5] The LOCAL SERVER WARNING was accepted for this launcher run, or remembered. Always true for
   * a server that has no such warning. Nothing is sent to a local server before this.
   */
  acknowledged: boolean;
  /** "Don't show again" is saved for this server. */
  warningRemembered: boolean;
  /** [2026-11-02] A realm's last measured ping from this PC (servers/RealmPing.tsx), when it was played. */
  lastPing?: { ms: number; at: string } | null;
}

export interface NewServerRequest {
  kind: "paradox_realm" | "local";
  name?: string;
  backendUrl?: string;
  realmName?: string;
}

export async function listServers(): Promise<ServerView[]> {
  return invoke<ServerView[]>("list_servers");
}

/** Rejects with a readable validation message. Resolves with the refreshed list. */
export async function addServer(server: NewServerRequest): Promise<ServerView[]> {
  return invoke<ServerView[]>("add_server", { server });
}

export async function removeServer(serverId: string): Promise<ServerView[]> {
  return invoke<ServerView[]>("remove_server", { serverId });
}

export async function selectServer(serverId: string): Promise<ServerView[]> {
  return invoke<ServerView[]>("select_server", { serverId });
}

/**
 * The player's "I agree" in a local server's warning. `remember` is the "Don't show again" box: ticked it is saved for
 * this server, clear it only lasts for this launcher run. Resolves with the refreshed list.
 */
export async function acknowledgeLocalServer(serverId: string, remember: boolean): Promise<ServerView[]> {
  return invoke<ServerView[]>("acknowledge_local_server", { serverId, remember });
}

/** `path` is the game executable or the folder that holds it. */
export async function setServerGameExe(serverId: string, path: string): Promise<ServerView[]> {
  return invoke<ServerView[]>("set_server_game_exe", { serverId, path });
}

/** A Paradox realm gives up its own folder and runs from the official install again. Resolves with the refreshed list. */
export async function useOfficialInstall(serverId: string): Promise<ServerView[]> {
  return invoke<ServerView[]>("use_official_install", { serverId });
}

/**
 * [2026-10-14 realms] What the realm directory says about a Paradox realm's host. With a host key stored,
 * `ownershipChanged` says whether the realm's name now belongs to a different key. Needs the official sign-in.
 */
export interface RealmLookup {
  name: string;
  hostName?: string | null;
  hostPublicKey: string;
  /** The short form of the key, for the player to compare. */
  fingerprint: string;
  online: boolean;
  serving: boolean;
  ownershipChanged: boolean;
  /** [2026-10-16] The player may enter (a member, or the host). */
  member?: boolean;
  /** [2026-10-16] The player's join request waits for the host. */
  requested?: boolean;
  /** [2026-10-16] The host invited the player and the player has not answered. */
  invited?: boolean;
  /** [2026-10-16] The player is this realm's host. */
  own?: boolean;
  /** [2026-10-16] Who may join: "PUBLIC" (anyone signed in; Play joins) or "INVITE_ONLY", when the directory says. */
  joinPolicy?: string | null;
}

export async function realmLookup(serverId: string): Promise<RealmLookup> {
  return invoke<RealmLookup>("realm_lookup", { serverId });
}

/**
 * [2026-10-22] A realm its host shows in Discover (the directory's listed realms, online first). What anyone signed in may
 * see: no address, only the realm, its host's name, whether it can be entered, how many play there and who may join.
 */
export interface ListedRealm {
  /** The realm name (the host's username in lower case): what `addServer` takes. */
  name: string;
  hostName: string | null;
  /** The host's launcher is reporting in. */
  online: boolean;
  /** The host is online and the realm's Ramsgate is running: Play can enter it. */
  serving: boolean;
  /** Players in the realm right now. */
  playerCount: number;
  memberCount: number;
  /** "PUBLIC" (anyone signed in) or "INVITE_ONLY" (allowlisted: others ask to join). */
  joinPolicy: string;
  /** The signed-in player may enter (a member, or the host). */
  member: boolean;
  /** The signed-in player hosts this realm. */
  own: boolean;
  /** The signed-in player's join request waits for the host. */
  requested: boolean;
  /** The host invited the signed-in player. */
  invited: boolean;
  /** [2026-10-26] The operator features this realm (it comes first); absent from an older launcher core. */
  featured?: boolean;
  /** [2026-10-26] Minutes the realm served with someone playing in it ("Hosted: 60 hrs"). */
  hostedMinutes?: number;
}

/** [2026-10-22] One page of the realms shown in Discover (needs the official sign-in). */
export async function realmListed(offset: number, limit: number): Promise<ListedRealm[]> {
  return invoke<ListedRealm[]>("realm_listed", { offset, limit });
}

/** [2026-10-16] A realm invite the signed-in player has not answered. */
export interface RealmInvite {
  realmName: string;
  hostName: string | null;
  /** [2026-10-23] The host's Discord picture, when the host's account is linked to Discord. */
  hostAvatarUrl?: string;
  at: string | null;
  online: boolean;
}

/** [2026-10-16] The realm invites the signed-in player has not answered (needs the official sign-in). */
export async function realmInvites(): Promise<RealmInvite[]> {
  return invoke<RealmInvite[]>("realm_invites");
}

/** [2026-10-16] Accepts or declines a realm invite. After an accept, add the realm to the list with addServer. */
export async function realmAnswerInvite(realmName: string, accept: boolean): Promise<void> {
  return invoke<void>("realm_answer_invite", { realmName, accept });
}

/** [2026-10-16] MEMBER: the player may enter now. REQUESTED: the request waits for the host. */
export type RealmJoinAnswer = "MEMBER" | "REQUESTED";

/** [2026-10-16] Asks to join a Paradox realm in the list (sent when it is added, and from its row). */
export async function realmRequestJoin(serverId: string): Promise<RealmJoinAnswer> {
  return invoke<RealmJoinAnswer>("realm_request_join", { serverId });
}

/** Stores the host key the player agreed to for a Paradox realm. Resolves with the refreshed list. */
export async function setRealmHostKey(serverId: string, hostPublicKey: string): Promise<ServerView[]> {
  return invoke<ServerView[]>("set_realm_host_key", { serverId, hostPublicKey });
}

/**
 * [2026-10-14 realms] Play was refused because the realm's name now belongs to another host (REALM_OWNER_CHANGED), or
 * because the realm has no host key yet (REALM_HOST_KEY_REQUIRED). The native side answers these exact tokens.
 */
export const REALM_OWNER_CHANGED = "REALM_OWNER_CHANGED";
export const REALM_HOST_KEY_REQUIRED = "REALM_HOST_KEY_REQUIRED";
/** [2026-10-15] Play asked the realm's host for approval (invite-only, no invite): information, not a failure. */
export const REALM_JOIN_REQUESTED = "REALM_JOIN_REQUESTED";

/** A member's realm session ended for a reason worth a banner. The game keeps running. */
export interface RealmNotice {
  // [2026-10-26] OPERATOR: Mystic Paradox stopped or restarted the player's own realm from the dashboard.
  reason: "HOST_OFFLINE" | "KICKED" | "BANNED" | "OPERATOR";
  message: string;
  /** [2026-10-21] A kick or ban told by the backend: its sentence names the realm itself (and the host's reason). */
  namesRealm?: boolean;
}

/** Fires when a realm this player is in ends for them (the host went offline, or they were removed or banned). */
export function onRealmNotice(handler: (notice: RealmNotice) => void): Promise<UnlistenFn> {
  return listen<RealmNotice>("realm-notice", (event) => handler(event.payload));
}

/** [2026-10-19] Fires when the launcher changed the server list by itself (it added the account's own realm). */
export function onServersChanged(handler: () => void): Promise<UnlistenFn> {
  return listen("servers-changed", () => handler());
}

export async function isGameRunning(): Promise<boolean> {
  return invoke<boolean>("is_game_running");
}

/** Fires with the exit code when the game client started by this launcher exits. */
export function onGameExited(handler: (exitCode: number) => void): Promise<UnlistenFn> {
  return listen<number>("game-exited", (event) => handler(event.payload));
}

/** [2026-10-29] After "game-exited", when the game ran without the Mystic Paradox runtime: why, and what to do (launch/process.rs). */
export function onGameRuntimeMissing(handler: (message: string) => void): Promise<UnlistenFn> {
  return listen<string>("game-runtime-missing", (event) => handler(event.payload));
}

/** [2026-10-20] The game-files check (launch/game_files.rs): Play's refusal codes. */
export const GAME_FILES_DIRTY = "GAME_FILES_DIRTY";
export const GAME_FILES_DAMAGED = "GAME_FILES_DAMAGED";

export interface GameFilesExtra {
  path: string;
  isDir: boolean;
  bytes: number;
}

export interface GameFilesReport {
  checkedAt: string;
  mode: "block" | "warn" | "off";
  full: boolean;
  /** False when no signed list could be had: nothing was checked. */
  available: boolean;
  unavailableReason?: string;
  scan: { extras: GameFilesExtra[]; missing: string[]; wrongSize: string[]; modified: string[]; checkedFiles: number };
  /** [2026-10-28] Which Dauntless the folder holds, its game program checked against the signed list. */
  build?: GameBuild;
  configIssues: Array<{ file: string; lines: string[]; wholeFile?: boolean; backup?: string }>;
  moved?: { folder?: string | null; moved: string[]; failed: string[] };
  runtimeError?: string;
  clean: boolean;
  refusal?: string;
}

/** Checks the selected server's game folder: names and sizes, or with `full` every file's hash (progress events). */
export async function checkGameFiles(full: boolean): Promise<GameFilesReport> {
  return invoke<GameFilesReport>("check_game_files", { full });
}

/** Moves other projects' files aside, removes config lines pointing at other servers, then repairs our runtime. */
export async function cleanGameFiles(): Promise<GameFilesReport> {
  return invoke<GameFilesReport>("clean_game_files");
}

/** Progress of a full check. */
export function onGameFilesProgress(handler: (progress: { done: number; total: number }) => void): Promise<UnlistenFn> {
  return listen<{ done: number; total: number }>("game-files-progress", (event) => handler(event.payload));
}

/** [2026-10-20] A Windows hosts file line that sends one of our servers' names, or the co-op relay's, somewhere else. */
export interface HostsOverride {
  host: string;
  address: string;
  line: number;
  text: string;
}

export interface HostsReport {
  path: string;
  readable: boolean;
  overrides: HostsOverride[];
}

/** Reads the hosts file (no administrator needed) for lines naming our servers or the relay. */
export async function checkHostsFile(): Promise<HostsReport> {
  return invoke<HostsReport>("check_hosts_file");
}

/** [2026-11-01] A runtime or extra-file download (install/download.rs): kept on disk while it runs and continued after a stop. */
export interface RuntimeDownloadProgress {
  name: string;
  received: number;
  total: number;
  /** The bytes an earlier attempt or launcher run had kept when this one started. */
  resumedFrom: number;
  state: "downloading" | "done" | "failed";
  error?: string | null;
}

/** Fires about four times a second while the launcher downloads a runtime file, then once with "done" or "failed". */
export function onRuntimeDownloadProgress(handler: (progress: RuntimeDownloadProgress) => void): Promise<UnlistenFn> {
  return listen<RuntimeDownloadProgress>("runtime-download-progress", (event) => handler(event.payload));
}

/** [2026-11-01] Under Wine: what the last game drew through (launch/wine_graphics.rs). WineD3D is Wine's slow OpenGL mode. */
export interface WineGraphics {
  renderer: "wined3d" | "other";
  detectedAt: string;
  /** The Wine the launcher runs on, e.g. "Linux, Proton (Wine 9.0)". */
  wine: string;
  /** "Linux" or "Darwin" (macOS), when Wine says. */
  system?: string | null;
}

/** The last game's graphics layer under Wine; null on Windows or before the first game. */
export async function wineGraphicsStatus(): Promise<WineGraphics | null> {
  return invoke<WineGraphics | null>("wine_graphics_status");
}

/** Fires a few seconds after Play under Wine, once the game's graphics layer is known. */
export function onWineGraphics(handler: (record: WineGraphics) => void): Promise<UnlistenFn> {
  return listen<WineGraphics>("wine-graphics", (event) => handler(event.payload));
}

/** [2026-10-20] Play's refusal for a folder with other projects' files (`GAME_FILES_DIRTY: ...`): its sentence, or null. */
export function gameFilesRefusal(text: string | undefined | null): { dirty: boolean; message: string } | null {
  if (!text) return null;
  for (const code of [GAME_FILES_DIRTY, GAME_FILES_DAMAGED]) {
    if (text.startsWith(`${code}: `)) return { dirty: code === GAME_FILES_DIRTY, message: text.slice(code.length + 2) };
  }
  return null;
}

/**
 * [2026-11-03] Play refused for the game folder
 * itself: other projects' files, missing or changed game files, or a game program that is not 1.14.7's (GAME_BUILD_UNSUPPORTED,
 * which reaches the page as its sentence from commands/auth.rs). Home then offers Verify, which opens Library's checks.
 */
export function gameFolderRefusal(text: string | undefined | null): { message: string } | null {
  const files = gameFilesRefusal(text);
  if (files) return { message: files.message };
  if (text?.startsWith("Your Dauntless is not the 1.14.7 release")) return { message: text };
  return null;
}

/** [2026-10-28] A runtime update that waits only for this PC's realm, whose servers use the runtime (commands/updates.rs). */
export const REALM_RUNTIME_RESTART = "REALM_RUNTIME_RESTART";

/** Whether Play was refused because this PC's realm must restart for the runtime update. */
export function isRealmRestartRefusal(text: string | undefined | null): boolean {
  return typeof text === "string" && text.startsWith(`${REALM_RUNTIME_RESTART}: `);
}

export async function secureLaunch(expectedChannel: string): Promise<void> {
  return invoke<void>("secure_launch", { expectedChannel });
}

export interface RuntimeUpdateStatus {
  available: boolean;
  version?: string | null;
  currentSha256?: string | null;
  latestSha256?: string | null;
  size?: number | null;
  /** False for a local server: its runtime files are the realm's own and the launcher does not update them. */
  feedManaged?: boolean;
}

export async function checkRuntimeUpdate(channel = "stable"): Promise<RuntimeUpdateStatus> {
  return invoke<RuntimeUpdateStatus>("check_runtime_update", { channel });
}

export async function installRuntimeUpdate(channel = "stable"): Promise<RuntimeUpdateStatus> {
  return invoke<RuntimeUpdateStatus>("install_runtime_update", { channel });
}

/** The selected server's policy. `serverId` is the server the screen shows: a different selection is refused. */
export async function getPolicy(serverId?: string): Promise<LauncherPolicy> {
  return invoke<LauncherPolicy>("native_get_policy", { serverId });
}

/** The selected server's backend status (`/launcher/v1/status` of that server, never of another). */
export async function getServerStatus(serverId?: string): Promise<ServerStatusResponse> {
  return invoke<ServerStatusResponse>("native_get_server_status", { serverId });
}

/**
 * [2026-10-15] The official server's play switch, read from its own status whatever server is selected. It rejects when
 * the status cannot be read; the caller then shows no note (the official server is not marked unavailable).
 */
export async function getOfficialPlay(): Promise<OfficialPlay> {
  return invoke<OfficialPlay>("native_official_play");
}

/**
 * [2026-10-15] The launcher notices from the official backend. No sign-in. Rejects only when the backend cannot be
 * reached; any other answer (including none, from an older backend) is an answer with no notices.
 */
export async function getLauncherNotices(): Promise<LauncherNotices> {
  return invoke<LauncherNotices>("native_launcher_notices");
}

/** Whether a username is free on the selected server (a local server's usernames are its own). */
export async function checkUsername(name: string, serverId?: string): Promise<UsernameAvailabilityResponse> {
  return invoke<UsernameAvailabilityResponse>("native_check_username", { serverId, name });
}

export async function getLogPaths(): Promise<LogPaths> {
  return invoke<LogPaths>("native_get_log_paths");
}

export async function openLogFolder(): Promise<void> {
  return invoke<void>("native_open_log_folder");
}

/**
 * [2026-10-17] Uploads this account's newest session and the logs written since (tester accounts). [2026-11-08] `sessionId` sends an
 * earlier session instead (its logs end where the next session began); `note` is the player's own words about the problem.
 */
export async function uploadLogs(options: { sessionId?: string; note?: string } = {}): Promise<LogUploadReport> {
  return invoke<LogUploadReport>("native_upload_logs", { sessionId: options.sessionId ?? null, note: options.note ?? null });
}

/**
 * [2026-11-08] Removes this account's session folders older than `olderThanDays` (7) from this PC, its newest session always kept;
 * `dryRun` only counts them.
 */
export async function cleanOldSessions(accountId: string, options: { olderThanDays?: number; dryRun?: boolean } = {}): Promise<LogCleanupReport> {
  return invoke<LogCleanupReport>("native_clean_old_sessions", {
    accountId, olderThanDays: options.olderThanDays ?? null, dryRun: options.dryRun ?? null,
  });
}

/** [2026-11-08] What `uploadLogs` would send for a session (none = the newest), file group by file group; sends nothing. */
export async function planSessionUpload(sessionId?: string): Promise<LogUploadPreview> {
  return invoke<LogUploadPreview>("native_plan_session_upload", { sessionId: sessionId ?? null });
}

/** [2026-10-22] Checks the PC's connection (clock, server, relay, firewall, game files, hosts); read only, logged. */
export async function runConnectionCheck(): Promise<ConnectionCheckReport> {
  return invoke<ConnectionCheckReport>("native_connection_check");
}

export function onLogUploadProgress(handler: (progress: LogUploadProgress) => void): Promise<UnlistenFn> {
  return listen<LogUploadProgress>("log-upload-progress", (event) => handler(event.payload));
}

/** This account's newest Play sessions on this PC, newest first. */
export async function getRecentSessions(accountId: string, limit = 5): Promise<SessionSummary[]> {
  return invoke<SessionSummary[]>("native_recent_sessions", { accountId, limit });
}


// [2026-10-14] The Terms of Use and Privacy Policy, and account deletion. They belong to Mystic Paradox accounts (the
// official server and Paradox realms): the native side refuses them for a local server, which keeps its own accounts.

export interface LegalRequirements {
  termsVersion: string;
  privacyVersion: string;
  minimumAge: number;
}

export interface ConsentRecord {
  termsVersion: string;
  privacyVersion: string;
  ageConfirmed: boolean;
  acceptedAt: string;
}

export interface ConsentStatus {
  /** False when the backend has no consent routes: nothing is asked and no gate is shown. */
  supported: boolean;
  required: LegalRequirements | null;
  accepted: ConsentRecord | null;
  /** The accepted versions are the current ones. */
  upToDate: boolean;
}

export interface DeletionRequest {
  requestedAt: string;
  /** The day the account is deleted for good (ISO 8601). */
  scheduledFor: string;
}

export interface DeletionStatus {
  /** False when the backend has no deletion route: nothing is offered. */
  supported: boolean;
  holdDays: number;
  /** Set while the account is deactivated and waiting for its deletion. */
  request: DeletionRequest | null;
}

/** What a registration carries: the player ticked both boxes. */
export interface ConsentInput {
  termsVersion: string;
  privacyVersion: string;
  ageConfirmed: true;
}

/** The selected server's consent state (the official backend's). */
export async function getConsentStatus(serverId?: string): Promise<ConsentStatus> {
  return invoke<ConsentStatus>("native_consent_status", { serverId });
}

/** Records the player's acceptance of these versions. Rejects with a readable message (an outdated launcher, for one). */
export async function acceptConsent(termsVersion: string, privacyVersion: string, serverId?: string): Promise<ConsentStatus> {
  return invoke<ConsentStatus>("native_accept_consent", { serverId, termsVersion, privacyVersion, ageConfirmed: true });
}

export async function getDeletionStatus(serverId?: string): Promise<DeletionStatus> {
  return invoke<DeletionStatus>("native_deletion_status", { serverId });
}

/** Deactivates the account at once and schedules its deletion. `confirmUsername` must be the account's username. */
export async function requestAccountDeletion(confirmUsername: string, serverId?: string): Promise<DeletionStatus> {
  return invoke<DeletionStatus>("native_request_deletion", { serverId, confirmUsername });
}

/** Restores a deactivated account while its 30-day hold lasts. */
export async function cancelAccountDeletion(serverId?: string): Promise<DeletionStatus> {
  return invoke<DeletionStatus>("native_cancel_deletion", { serverId });
}

// ---- [2026-10-28] About -> "Check this build": verified against the server's signed release ----

export type InstalledFileStatus = "verified" | "updateReady" | "differs" | "notListed" | "missing" | "unavailable";

/** This launcher or a runtime file, against the server's signed release for the account's channel (commands/provenance.rs). */
export interface InstalledFileCheck {
  name: string;
  label: string;
  installedSha256?: string | null;
  /** The hash the server's signed release lists. */
  expectedSha256?: string | null;
  /** The release it belongs to ("runtime 0.2.248", "launcher 0.1.97"). */
  release?: string | null;
  status: InstalledFileStatus;
  note: string;
}

export interface InstalledFilesReport {
  /** The account's channel whose release was checked. */
  channel?: string | null;
  files: InstalledFileCheck[];
}

/** Checks this launcher and the runtime files in the game folder against the server's signed release (read-only). */
export async function checkInstalledFiles(): Promise<InstalledFilesReport> {
  return invoke<InstalledFilesReport>("check_installed_files");
}

/** [2026-10-16] "official" (built by the official release with its build profile), "unofficial" (any other release build) or
 * "development" (a debug build). A courtesy label for the badge, not a security check. */
export type BuildKind = "official" | "unofficial" | "development";

export async function launcherBuildKind(): Promise<BuildKind> {
  return invoke<BuildKind>("launcher_build_kind");
}

/** [2026-10-19] The launcher's test server switch (src-tauri/src/auth/test_server.rs). */
export interface TestServerStatus {
  /** This build has a test server. */
  available: boolean;
  /** This run talks to it. */
  active: boolean;
  /** [2026-10-26] The switch is on but the test server did not answer at startup: this run uses the main server. */
  fellBack?: boolean;
}

export async function testServerStatus(): Promise<TestServerStatus> {
  return invoke<TestServerStatus>("native_test_server_status");
}

/** Turns the test server on or off; the launcher restarts (refused while a game runs or this PC hosts). */
export async function setTestServer(enabled: boolean): Promise<void> {
  await invoke("native_set_test_server", { enabled });
}
