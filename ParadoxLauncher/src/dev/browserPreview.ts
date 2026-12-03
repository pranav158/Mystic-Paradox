/**
 * DEV ONLY: lets `npm run dev` render the launcher in an ordinary browser for design work and
 * screenshots. main.tsx imports this only when `import.meta.env.DEV` is true and there is no Tauri
 * runtime, so none of it reaches a release build. Every value here is sample data.
 *
 * URL switches: ?screen=login|register|checking|restore|pending, ?running, ?repair, ?nolocate,
 * ?sessions=0, ?channel=beta, ?offline, ?server=<id> (selected server: s-realm or s-local), ?noservers,
 * ?acknowledged (the local server's warning is already accepted), ?remembered (and "Don't show again" is saved),
 * ?localsession (the local server has a saved sign-in). The optional hosting module adds its own switches (src/p2p/*Preview.ts).
 * [2026-10-14 realms] ?realmnokey (Tempest's realm has no agreed host yet: the join popup comes first), ?realmchanged
 * (its name now belongs to another host: Play is refused until the new one is trusted), ?nosignin (the directory cannot be
 * asked: no official sign-in).
 * [2026-10-15] Sign-in: ?unverified (sign-in asks for the emailed code; the code is 123456), ?verify (sign-up asks for the code),
 * "Forgot password?" opens the reset flow (?emailoff: the server cannot send mail), ?officialdown (the official server is
 * unavailable: a red badge, Play waits). Account: ?unlinked (Discord not linked), ?nodiscord (no Discord status from the
 * server). About: ?runtimebad (the installed runtime is not the signed release).
 * [2026-10-16] ?buildkind=unofficial|development: the UNOFFICIAL BUILD / DEVELOPMENT BUILD badge (sidebar, sign-in, About).
 * [2026-10-16] Sign-up: the username check refuses Tempest, LyraSpark, BrannOak, NovaBlade (taken, any case), Admin, AdminBob,
 * Mod7, MysticFox2 (reserved) and Sh1tLord (not allowed); ?nametaken refuses the name at submit (the race).
 * [2026-10-16] Home with ?server=s-realm: ?realmstanding=none|requested|invited (this account is not in the realm yet),
 * ?realmpolicy=solo (the realm is in solo mode),
 * ?realmoffline (its host has not started it), ?realmown (the player's own realm, read
 * from this PC's host: stopped, or online with ?realmonline).
 * [2026-10-14] Terms and deletion: ?gate (the current documents are not accepted: the consent gate opens after sign-in),
 * ?gate=outdated (the acceptance is refused: update the launcher), ?consent404 (a backend without consent routes),
 * ?deactivated (the account is deactivated, deleted 20 days from now), ?nodeletion (a backend without the deletion route).
 * [2026-10-16] Realm invites and join requests: two invites wait by default (?noinvites shows none); a realm added in the
 * preview answers "Request sent" (?realmpublic: "Allowed" at once); Tempest's realm is already "Allowed".
 * [2026-10-15] Launcher notices are on by default (the EXPERIMENTAL BUILD tag and the restart notice for the next 00:00 UTC);
 * ?nonotices shows none.
 */
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { LEGAL } from "../legal/legalMeta";

// IPC mocks of an optional launcher module (src/p2p/*Preview.ts). Each answers its own
// commands and returns `undefined` for any other; a build without that folder has none.
const optionalMocks = Object.values(
  import.meta.glob<{ default: (cmd: string, args: unknown) => unknown }>(["../p2p/*Preview.ts", "../upscaler/*Preview.ts"], { eager: true }),
).map((module) => module.default);

const params = new URLSearchParams(window.location.search);
const screen = params.get("screen");
const now = Date.now();
const iso = (offsetMinutes: number) => new Date(now + offsetMinutes * 60_000).toISOString();

const account = {
  userId: "preview-user",
  displayName: params.get("name") ?? "MysticFox",
  email: "slayer@example.com",
  discordLinked: true,
  // [2026-10-15] ?unlinked: Discord is not linked (Link Discord); ?nodiscord: the server sends no Discord status.
  discord: params.has("nodiscord") ? undefined : params.has("unlinked") ? { linked: false } : { linked: true, username: "MysticFox", avatarUrl: "https://cdn.discordapp.com/embed/avatars/0.png" },
  status: "active",
  approvalStatus: "approved",
  needsUsername: screen === "username",
};

const channel = params.get("channel") ?? "stable";
const running = params.has("running");
// [2026-11-08] Each session also carries where it played, its upload reference and whether its logs were sent (Settings -> Send logs).
const previewSessions = params.get("sessions") === "0" ? [] : [
  ...(running ? [{ id: "a0a0a0a0-0000", startedAt: iso(-18), exitedAt: null, exitCode: null, channel, serverName: "Tempest's Realm", reference: "A0A0-A0A0", uploadable: true }] : []),
  { id: "7f3a2c91-0001", startedAt: iso(-26 * 60), exitedAt: iso(-26 * 60 + 134), exitCode: 0, channel, serverName: "Tempest's Realm", reference: "7F3A-2C91", uploadable: true },
  { id: "c2b81d44-0002", startedAt: iso(-50 * 60), exitedAt: iso(-50 * 60 + 22), exitCode: 0xc0000005, channel, serverName: "Mystic Paradox", reference: "C2B8-1D44", uploadable: true,
    logsSentAt: iso(-40 * 60), logsSendCount: 1, logsFailed: 0 },
  { id: "e91f0a37-0003", startedAt: iso(-4 * 24 * 60), exitedAt: iso(-4 * 24 * 60 + 61), exitCode: 0xe302, channel, reference: "E91F-0A37", uploadable: true },
  { id: "5d6e7f80-0004", startedAt: iso(-6 * 24 * 60), exitedAt: iso(-6 * 24 * 60 + 47), exitCode: 0, channel, reference: "5D6E-7F80", uploadable: true,
    logsSentAt: iso(-6 * 24 * 60 + 60), logsSendCount: 2, logsFailed: 1 },
  // ?manysessions=200: a long history (the list draws it a step at a time).
  ...Array.from({ length: params.has("manysessions") ? Math.min(Number(params.get("manysessions")) || 9, 600) : 0 }, (_, index) => ({
    id: `9${index}000000-00${index}`, startedAt: iso(-(8 + index) * 24 * 60), exitedAt: iso(-(8 + index) * 24 * 60 + 30), exitCode: 0, channel,
    reference: `9${index}00-0000`, uploadable: true,
  })),
];

// [2026-10-28] Which Dauntless the folder holds: ?gameversion=2.1.1 (a later release) or ?gameversion=changed (a changed game program).
const previewGameBuild = params.get("gameversion") === "2.1.1"
  ? { verdict: "otherVersion", version: "2.x", changelist: null, summary: "This folder has a later Dauntless (the Unreal Engine 5 release, 2.x such as 2.1.1). Mystic Paradox runs Dauntless 1.14.7 (build 647472): choose a folder with that version in Library." }
  : params.get("gameversion") === "changed"
    ? { verdict: "changed", version: "1.14.7", changelist: 647472, summary: "The game program (Dauntless-Win64-Shipping.exe) was changed, by another project or a mod. Reinstall Dauntless 1.14.7." }
    : { verdict: "expected", version: "1.14.7", changelist: 647472, summary: "Dauntless 1.14.7 (build 647472), the version Mystic Paradox runs." };
const otherGameVersion = previewGameBuild.verdict === "otherVersion";
// [2026-10-28] ?realmrestart: a runtime update is published and waits for this PC's realm; Restart realm installs it.
let previewRuntimeUpdated = false;

const install = params.has("nolocate")
  ? { located: false, runtimeRepairRequired: false, targetChangelist: 647472 }
  : {
    located: true,
    exePath: "C:\\Games\\Dauntless\\Archon\\Binaries\\Win64\\Dauntless-Win64-Shipping.exe",
    exeSha256: "3a4f9c2be1d07788aa5be0c9311f52d6c8e1f0aa9e27c4b6d1f88f02e4c5a9b7",
    runtimeRepairRequired: params.has("repair") && !otherGameVersion,
    error: otherGameVersion ? previewGameBuild.summary : params.has("repair") ? "winmm.dll is missing from the game folder." : null,
    targetChangelist: 647472,
    gameBuild: previewGameBuild,
  };

const delay = <T,>(value: T, ms = 350) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

// [2026-10-15] The next 00:00 UTC, the event time of the preview's restart notice.
function nextMidnightUtc(): string {
  const next = new Date();
  next.setUTCHours(24, 0, 0, 0);
  return next.toISOString();
}

// [2026-10-13 realms S1] An in-memory server list that follows the native rules closely enough to preview the page.
interface PreviewServer {
  id: string;
  kind: "official" | "paradox_realm" | "local";
  name: string;
  backendUrl?: string;
  realmName?: string;
  gameExePath?: string | null;
  /** [2026-10-14 realms] The host key the player agreed to (a realm only). */
  hostPublicKey?: string | null;
}
const LOCAL_WARNING_REQUIRED = "Read and accept the local server warning before playing here.";
// The LOCAL SERVER WARNING choices and the per-server sign-in, kept in memory like the list.
const acknowledgedServers = new Set<string>(params.has("acknowledged") || params.has("remembered") ? ["s-local"] : []);
const rememberedServers = new Set<string>(params.has("remembered") ? ["s-local"] : []);
const signedInServers = new Set<string>(params.has("localsession") ? ["s-local"] : []);
const localAccount = { ...account, userId: "preview-local-user", displayName: "LocalFriend", email: "friend@example.com", discordLinked: false };
const accountFor = (serverId: string | undefined) => {
  const server = servers.find((candidate) => candidate.id === (serverId ?? selectedServerId));
  return server?.kind === "local" ? localAccount : account;
};
const sampleExe = (folder: string) => `D:\\Games\\${folder}\\Archon\\Binaries\\Win64\\Dauntless-Win64-Shipping.exe`;
// [2026-10-14 realms] The realm directory's host: `?realmchanged` makes the name belong to another host (Play is refused
// until the player trusts it); `?realmnokey` leaves the realm without an agreed host (the join popup comes first).
const previewHostKey = () => (params.has("realmchanged") ? "KEY-NEWHOST0123456789abcd" : "KEY-0123456789abcdefghijklmnop");
const previewFingerprint = (key: string) => (key.length <= 16 ? key : `${key.slice(0, 8)}…${key.slice(-8)}`);
// [2026-10-14] The Terms of Use and deletion state of the official account, kept in memory like the list.
let consentAccepted = !params.has("gate");
let deletionRequest: { requestedAt: string; scheduledFor: string } | null = params.has("deactivated")
  ? { requestedAt: iso(-10 * 24 * 60), scheduledFor: iso(20 * 24 * 60) }
  : null;
const consentView = () => (params.has("consent404")
  ? { supported: false, required: null, accepted: null, upToDate: true }
  : {
    supported: true,
    required: { termsVersion: LEGAL.termsVersion, privacyVersion: LEGAL.privacyVersion, minimumAge: LEGAL.minimumAge },
    accepted: consentAccepted ? { termsVersion: LEGAL.termsVersion, privacyVersion: LEGAL.privacyVersion, ageConfirmed: true, acceptedAt: iso(-40 * 24 * 60) } : null,
    upToDate: consentAccepted,
  });
const deletionView = () => (params.has("nodeletion")
  ? { supported: false, holdDays: 30, request: null }
  : { supported: true, holdDays: 30, request: deletionRequest });
// [2026-10-16] Realm invites waiting for the player, and the realms whose join request waits for its host.
let previewInvites = params.has("noinvites") ? [] : [
  { realmName: "frost-keep", hostName: "Brann", hostAvatarUrl: "https://cdn.discordapp.com/embed/avatars/2.png", at: iso(-25), online: true },
  { realmName: "quiet-vale", hostName: "Mira", at: iso(-3 * 60), online: false },
];
const previewRequested = new Set<string>();

// [2026-10-22] The realms their hosts show in Discover, online first as the directory sorts them. ?nolisted: none;
// ?listedfail: the read is refused (signed out of the official server).
const previewListed = params.has("nolisted") ? [] : [
  { name: "tempest", hostName: "Tempest", online: true, serving: true, playerCount: 4, memberCount: 12, joinPolicy: "INVITE_ONLY", member: true, own: false, requested: false, invited: false, hostedMinutes: 3640 },
  { name: "lyraspark", hostName: "LyraSpark", online: true, serving: true, playerCount: 7, memberCount: 31, joinPolicy: "PUBLIC", member: false, own: false, requested: false, invited: false, featured: true, hostedMinutes: 7215 },
  { name: "frost-keep", hostName: "Brann", online: true, serving: true, playerCount: 2, memberCount: 6, joinPolicy: "INVITE_ONLY", member: false, own: false, requested: false, invited: true, hostedMinutes: 410 },
  { name: "novablade", hostName: "NovaBlade", online: true, serving: true, playerCount: 0, memberCount: 3, joinPolicy: "PUBLIC", member: false, own: false, requested: false, invited: false, hostedMinutes: 45 },
  { name: "ashen-guild", hostName: "AshenGuild", online: true, serving: false, playerCount: 0, memberCount: 18, joinPolicy: "INVITE_ONLY", member: false, own: false, requested: true, invited: false },
  { name: "mysticfox", hostName: "MysticFox", online: true, serving: true, playerCount: 1, memberCount: 9, joinPolicy: "INVITE_ONLY", member: true, own: true, requested: false, invited: false },
  { name: "quiet-vale", hostName: "Mira", online: false, serving: false, playerCount: 0, memberCount: 5, joinPolicy: "PUBLIC", member: false, own: false, requested: false, invited: false },
  { name: "thornwatch", hostName: "Thorn", online: false, serving: false, playerCount: 0, memberCount: 22, joinPolicy: "INVITE_ONLY", member: false, own: false, requested: false, invited: false },
  { name: "skyreach", hostName: "Kestrel", online: false, serving: false, playerCount: 0, memberCount: 2, joinPolicy: "PUBLIC", member: false, own: false, requested: false, invited: false },
  // [2026-10-22] ?manyrealms: enough listed realms for several Discover pages.
  ...(params.has("manyrealms") ? Array.from({ length: 30 }, (_, index) => {
    const host = `Slayer${String(index + 1).padStart(2, "0")}`;
    const serving = index % 3 !== 2;
    return { name: host.toLowerCase(), hostName: host, online: serving, serving, playerCount: serving ? index % 6 : 0, memberCount: 3 + (index % 9), joinPolicy: index % 2 ? "PUBLIC" : "INVITE_ONLY", member: false, own: false, requested: false, invited: false };
  }) : []),
];

// [2026-10-16] The username check, as the backend answers it. Only a few example names, never a word list: the backend alone
// judges reserved and vulgar names (security/usernamePolicy.ts).
const PREVIEW_TAKEN_NAMES = ["Tempest", "LyraSpark", "BrannOak", "NovaBlade"];
const PREVIEW_RESERVED_EXAMPLES = ["admin", "adminbob", "mod7", "mysticfox2"];
const PREVIEW_NOT_ALLOWED_EXAMPLES = ["sh1tlord"];
function previewUsernameAnswer(name: string): { available: boolean; reason?: string } {
  const lower = name.toLowerCase();
  if (PREVIEW_NOT_ALLOWED_EXAMPLES.includes(lower)) return { available: false, reason: "That username isn't allowed. Choose another." };
  if (PREVIEW_RESERVED_EXAMPLES.includes(lower)) return { available: false, reason: "That username is reserved. Choose another." };
  if (PREVIEW_TAKEN_NAMES.some((taken) => taken.toLowerCase() === lower)) return { available: false, reason: "That username is already taken." };
  return { available: true };
}

let servers: PreviewServer[] = [
  { id: "official", kind: "official", name: "Mystic Paradox", gameExePath: "exePath" in install ? install.exePath : null },
  ...(params.has("noservers") ? [] : [
    { id: "s-realm", kind: "paradox_realm" as const, name: "Tempest", realmName: "tempest", gameExePath: null, hostPublicKey: params.has("realmnokey") ? null : "KEY-0123456789abcdefghijklmnop" },
    { id: "s-local", kind: "local" as const, name: "My server", backendUrl: "https://realm.example.com:8443", gameExePath: null },
  ]),
  // [2026-10-22] ?manyrealms: a long list of added realms (the Realms page's scrolling column).
  ...(params.has("manyrealms") ? ["Brann", "Mira", "Kestrel", "Thorn", "Ivy", "Rook", "Sable", "Quill", "Wren"].map((host) => (
    { id: `s-${host.toLowerCase()}`, kind: "paradox_realm" as const, name: `${host}'s Realm`, realmName: host.toLowerCase(), gameExePath: null, hostPublicKey: "KEY-0123456789abcdefghijklmnop" }
  )) : []),
];
let selectedServerId = servers.some((server) => server.id === params.get("server")) ? (params.get("server") as string) : "official";

const warningBlock = (server: PreviewServer) => (server.kind === "local" && !acknowledgedServers.has(server.id) ? LOCAL_WARNING_REQUIRED : null);

// [2026-10-14 realms] A realm with no folder of its own runs from the official install, as the native side does.
const officialExe: string | null = "exePath" in install ? (install.exePath ?? null) : null;
const exeOf = (server: PreviewServer): string | null =>
  server.kind === "official" || (server.kind === "paradox_realm" && !server.gameExePath) ? officialExe : (server.gameExePath ?? null);
const folderSourceOf = (server: PreviewServer): "own" | "official" | "none" => {
  if (server.kind === "official") return "own";
  if (server.kind === "paradox_realm") return server.gameExePath ? "own" : "official";
  return server.gameExePath ? "own" : "none";
};

const serverViews = () => servers.map((server) => ({
  ...server,
  selected: server.id === selectedServerId,
  removable: server.kind !== "official",
  folderSource: folderSourceOf(server),
  folder: exeOf(server),
  located: Boolean(exeOf(server)),
  usesOfficialFeed: server.kind !== "local",
  playBlockedReason: warningBlock(server),
  acknowledged: server.kind !== "local" || acknowledgedServers.has(server.id),
  warningRemembered: server.kind === "local" && rememberedServers.has(server.id),
  // [2026-11-02] ?pings: the realms carry a last measured ping (good, playable, high).
  lastPing: params.has("pings") && server.kind === "paradox_realm"
    ? { ms: [42, 118, 196][servers.filter((other) => other.kind === "paradox_realm").indexOf(server) % 3], at: iso(-90) }
    : null,
}));

// [2026-10-28] About -> "Check this build", against the server's signed release: ?builddiff (a changed runtime loader), ?buildupdate
// (an older runtime: an update is ready).
function previewBuildReport() {
  const hash = (seed: string) => seed.repeat(64 / seed.length);
  const changed = params.has("builddiff");
  const older = params.has("buildupdate");
  const runtimeNote = older ? "An older file: the server has runtime 0.2.81. Play installs it." : "Verified by the server: runtime 0.2.80, the latest on the stable channel.";
  const runtime = (name: string, label: string, seed: string) => ({
    name, label, installedSha256: hash(older ? "0b" : seed), expectedSha256: hash(seed), release: older ? "runtime 0.2.81" : "runtime 0.2.80",
    status: older ? "updateReady" : "verified", note: runtimeNote,
  });
  return {
    channel: "stable",
    files: [
      { name: "Paradox.exe", label: "Launcher", installedSha256: hash("7a"), expectedSha256: hash("7a"), release: "launcher 0.1.97", status: "verified", note: "Verified by the server: the launcher its signed release lists for the stable channel." },
      runtime("MysticParadox.dll", "Runtime", "c4"),
      changed
        ? { name: "winmm.dll", label: "Runtime loader", installedSha256: hash("1f"), expectedSha256: hash("23"), release: "runtime 0.2.80", status: "differs", note: "Not the file the server's signed release lists: it was changed, or comes from somewhere else. Repair in Library restores it." }
        : runtime("winmm.dll", "Runtime loader", "23"),
      runtime("ParadoxTransport.dll", "Co-op transport", "6e"),
    ],
  };
}

function installFor(serverId?: string) {
  const server = servers.find((candidate) => candidate.id === (serverId ?? selectedServerId)) ?? servers[0];
  const identity = { serverId: server.id, serverKind: server.kind, serverName: server.name, runtimeManaged: server.kind !== "local", playBlockedReason: warningBlock(server) };
  if (server.id === "official" || (server.kind === "paradox_realm" && !server.gameExePath)) return { ...install, ...identity };
  if (!server.gameExePath) return { located: false, runtimeRepairRequired: false, targetChangelist: 647472, ...identity };
  return { located: true, exePath: server.gameExePath, exeSha256: "3a4f9c2be1d07788aa5be0c9311f52d6c8e1f0aa9e27c4b6d1f88f02e4c5a9b7", runtimeRepairRequired: false, error: null, targetChangelist: 647472, ...identity };
}

function previewAddServer(request: { kind?: string; name?: string; backendUrl?: string; realmName?: string }): Promise<unknown> {
  const name = (request.name ?? "").trim();
  if (request.kind === "paradox_realm") {
    const realmName = (request.realmName ?? "").trim();
    if (!/^[a-z0-9-]{3,24}$/.test(realmName)) return Promise.reject("A realm name uses 3 to 24 lowercase letters, digits or hyphens, for example mysticfox.");
    servers.push({ id: `s-${Date.now().toString(16)}`, kind: "paradox_realm", name: name || realmName, realmName, gameExePath: null });
  } else {
    const url = (request.backendUrl ?? "").trim().replace(/\/$/, "");
    if (!/^(https:\/\/[a-z0-9.-]+(:\d+)?|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/i.test(url)) return Promise.reject("Only https:// addresses are allowed (http:// only for localhost).");
    if (!name) return Promise.reject("Enter a name for the server.");
    servers.push({ id: `s-${Date.now().toString(16)}`, kind: "local", name, backendUrl: url.toLowerCase(), gameExePath: null });
  }
  return delay(serverViews(), 200);
}

// [2026-10-23] The preview's own event delivery: the listeners the app registers, by event name, so a mocked command can answer
// as a deep link would (`previewEmit`).
const previewListeners = new Map<string, number[]>();
function previewEmit(event: string, payload: unknown): void {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { runCallback?: (id: number, data: unknown) => void } }).__TAURI_INTERNALS__;
  for (const handler of previewListeners.get(event) ?? []) internals?.runCallback?.(handler, { event, id: handler, payload });
}
// [2026-11-01] ?download: Play and Start realm wait for a runtime file download first, as the native side does (install/download.rs):
// a download continued from 18 MB counts up, then the realm starts or the game launches. ?download=startup: the download runs at
// load instead, as the launcher's startup install does.
const previewDownloadMode = params.get("download");
let previewDownloadDone = false;
let previewDownloadRunning: Promise<void> | null = null;
function previewDownload(): Promise<void> {
  previewDownloadRunning ??= new Promise((resolve) => {
    const total = 66_853_101;
    const resumedFrom = 18 * 1024 * 1024;
    let received = resumedFrom;
    previewEmit("runtime-download-progress", { name: "MysticParadoxQuests_P.pak", received, total, resumedFrom, state: "downloading" });
    const timer = setInterval(() => {
      received = Math.min(total, received + 1_600_000);
      const state = received >= total ? "done" : "downloading";
      previewEmit("runtime-download-progress", { name: "MysticParadoxQuests_P.pak", received, total, resumedFrom, state });
      if (state === "done") {
        clearInterval(timer);
        previewDownloadDone = true;
        resolve();
      }
    }, 300);
  });
  return previewDownloadRunning;
}

mockWindows("main");
function previewIpc(cmd: string, args?: Record<string, unknown>): unknown {
  for (const optionalMock of optionalMocks) {
    const answer = optionalMock(cmd, args);
    if (answer !== undefined) return answer;
  }
  const payload = (args ?? {}) as { serverId?: string; remember?: boolean; ownFolder?: boolean; hostPublicKey?: string; confirmUsername?: string; code?: string; displayName?: string; name?: string; channel?: string; full?: boolean; server?: { kind?: string; name?: string; backendUrl?: string; realmName?: string } };
  switch (cmd) {
    case "native_restore_session": {
      if (screen === "checking") return new Promise(() => {});
      if (screen === "restore") return Promise.reject("Couldn't reach the Mystic Paradox account server.");
      const target = servers.find((candidate) => candidate.id === (payload.serverId ?? selectedServerId));
      // A local server keeps a session of its own: signed out here until the player signs in to it.
      if (target?.kind === "local") return delay(signedInServers.has(target.id) ? localAccount : null, 250);
      return delay(screen === "login" || screen === "register" || screen === "pending" ? null : account, 250);
    }
    case "native_login": {
      // [2026-10-15] ?unverified: the email is not verified yet, so the emailed code screen comes next.
      if (params.has("unverified")) return Promise.reject("AUTH_EMAIL_UNVERIFIED: Check your email for the 6-digit code.");
      const target = servers.find((candidate) => candidate.id === (payload.serverId ?? selectedServerId));
      if (target?.kind === "local") signedInServers.add(target.id);
      return delay(accountFor(payload.serverId), 500);
    }
    // [2026-10-15] ?verify: the official sign-up asks for the emailed code. Sign-up takes no name (needsUsername after the code).
    // [2026-10-16] Sign-up takes the name again (0.1.71). ?nametaken: the name was taken between the check and the submit.
    case "native_register": {
      const name = typeof payload.displayName === "string" ? payload.displayName.trim() : "";
      const answer = name ? previewUsernameAnswer(name) : { available: true };
      if (params.has("nametaken") || !answer.available) {
        return Promise.reject(`AUTH_USERNAME_REFUSED: ${answer.reason ?? "That username is already taken."}`);
      }
      return delay({
        account: { ...accountFor(payload.serverId), ...(name ? { displayName: name } : {}), approvalStatus: "pending", needsUsername: !name },
        verificationRequired: params.has("verify"),
      }, 500);
    }
    // [2026-10-15] Email codes: 123456 is the right code in the preview; any other is refused as wrong.
    case "native_verify_email":
      if (payload.code !== "123456") return Promise.reject("AUTH_CODE_INVALID: That code is wrong or has expired. Check the latest email or resend the code.");
      return delay({ approvalRequired: false, account: { ...accountFor(payload.serverId), needsUsername: true } }, 500);
    case "native_reset_password":
      if (payload.code !== "123456") return Promise.reject("AUTH_CODE_INVALID: That code is wrong or has expired. Check the latest email or resend the code.");
      return delay({ approvalRequired: false, account: accountFor(payload.serverId) }, 500);
    case "native_resend_email_code":
      return delay(null, 300);
    case "native_forgot_password":
      if (params.has("emailoff")) return Promise.reject("AUTH_EMAIL_UNAVAILABLE: Email isn't available on this server right now.");
      return delay(null, 300);
    // [2026-10-15] ?officialdown: the official server's play switch is off (Home, the switcher and Servers say so).
    case "native_official_play":
      return delay(params.has("officialdown") ? { available: false } : { available: true }, 200);
    // [2026-10-15] Launcher notices: the experimental tag, and a restart notice for the next 00:00 UTC (?nonotices hides both).
    case "native_launcher_notices":
      return delay(params.has("nonotices") ? { announcements: [], tags: [] } : {
        announcements: [{
          id: "preview-restart",
          text: "The backend service will restart at {time}.",
          tone: "warning",
          eventAt: nextMidnightUtc(),
        }],
        tags: [{ id: "preview-experimental", text: "EXPERIMENTAL BUILD", tone: "warning" }],
      }, 150);
    case "native_start_discord_link":
      return delay(null, 300);
    // [2026-10-15] Unlinking: the start mails a code (answered with the masked address; ?emailoff refuses it), and the
    // confirmation takes 123456 only, as the sign-in code does.
    case "native_start_discord_unlink":
      if (params.has("emailoff")) return Promise.reject("AUTH_EMAIL_UNAVAILABLE: Email isn't available on this server right now.");
      return delay({ email: "s***@example.com" }, 300);
    case "native_confirm_discord_unlink":
      if (payload.code !== "123456") return Promise.reject("AUTH_CODE_INVALID: That code is wrong or has expired. Check the latest email or resend the code.");
      return delay({ ...account, discord: { linked: false } }, 400);
    case "native_logout":
    case "native_forget_session":
      signedInServers.delete(payload.serverId ?? selectedServerId);
      return delay(null, 100);
    case "native_check_username":
      return delay(previewUsernameAnswer(String(payload.name ?? "")), 250);
    case "native_consent_status":
      return delay(consentView(), 250);
    case "native_accept_consent": {
      // The backend answers LEGAL_VERSION_OUTDATED for a launcher whose documents are not the current ones.
      if (params.get("gate") === "outdated") return Promise.reject("Update the launcher to read and accept the current Terms of Use and Privacy Policy, then try again.");
      consentAccepted = true;
      return delay(consentView(), 500);
    }
    case "native_deletion_status":
      return delay(deletionView(), 250);
    case "native_request_deletion": {
      if ((payload.confirmUsername ?? "").trim().toLowerCase() !== account.displayName.toLowerCase()) {
        return Promise.reject("Type your username exactly as it is shown to confirm.");
      }
      deletionRequest = deletionRequest ?? { requestedAt: iso(0), scheduledFor: iso(30 * 24 * 60) };
      return delay(deletionView(), 500);
    }
    case "native_cancel_deletion":
      deletionRequest = null;
      return delay(deletionView(), 500);
    case "acknowledge_local_server":
      if (payload.serverId) {
        acknowledgedServers.add(payload.serverId);
        if (payload.remember) rememberedServers.add(payload.serverId);
        else rememberedServers.delete(payload.serverId);
      }
      return delay(serverViews(), 150);
    // [2026-10-23] The sign-in stays saved in the preview unless a sign-out removed it.
    case "native_has_saved_session":
      return Promise.resolve(screen !== "login" && screen !== "register");
    case "native_refresh_account":
      return delay({ ...accountFor(payload.serverId) });
    case "native_get_policy":
      return delay({ policyVersion: "preview", roles: ["tester"], channel, managedFeatureIds: [], logUpload: { auto: false }, guardEnforcement: "OBSERVE", diagnosticsProfile: "PRODUCTION", coopHunts: false,
        // [2026-10-19] ?testserveroffer: a staff account the main server offers the test server; ?testserver: this run is on it.
        ...(params.has("testserveroffer") || params.has("testserver") ? { testServer: { offered: true, current: params.has("testserver") } } : {}) }, 200);
    case "native_get_server_status":
      return params.has("offline") ? Promise.reject("offline") : delay({ online: true, supportedBuildChangelist: 647472 }, 300);
    case "get_install_status":
      return delay(installFor(payload.serverId), 200);
    // [2026-10-28] Library's game version and files scan (?gameversion=2.1.1 / changed, see previewGameBuild).
    case "check_game_files":
    case "clean_game_files":
      return delay({
        checkedAt: iso(0),
        mode: "block",
        full: payload.full === true,
        available: true,
        scan: { extras: [], missing: otherGameVersion ? ["Archon/Content/Paks/Archon_0-WindowsClient.pak"] : [], wrongSize: [], modified: [], checkedFiles: 609 },
        build: previewGameBuild,
        configIssues: [],
        clean: previewGameBuild.verdict === "expected",
        ...(otherGameVersion ? { refusal: previewGameBuild.summary } : {}),
      }, payload.full === true ? 2500 : 600);
    // [2026-10-15] The update toast's hold (?running holds it, as a running game does).
    case "launcher_update_hold_reason":
      return delay(params.has("running") ? "Installs after you close the game: installing restarts the launcher, which closes the game." : null, 50);
    // [2026-10-15] About -> "Check this build" (previewBuildReport).
    case "check_installed_files":
      return delay(previewBuildReport(), 900);
    // [2026-10-16] The build badge: official (no badge) unless ?buildkind=unofficial or ?buildkind=development.
    // [2026-10-19] The test server switch (?testserver: on it; ?testserverfail: the switch is refused).
    case "native_test_server_status":
      return delay({ available: true, active: params.has("testserver") }, 50);
    case "native_set_test_server":
      return params.has("testserverfail") ? Promise.reject("Close the game first: switching servers restarts the launcher.") : delay(null, 600);
    case "launcher_build_kind": {
      const kind = params.get("buildkind");
      return delay(kind === "unofficial" || kind === "development" ? kind : "official", 50);
    }
    case "list_servers":
      return delay(serverViews(), 150);
    case "add_server":
      return previewAddServer(payload.server ?? {});
    case "remove_server":
      servers = servers.filter((server) => server.id !== payload.serverId || server.kind === "official");
      if (!servers.some((server) => server.id === selectedServerId)) selectedServerId = "official";
      return delay(serverViews(), 150);
    case "select_server":
      if (params.has("running")) return Promise.reject("Close Dauntless before changing servers or install folders.");
      selectedServerId = payload.serverId ?? selectedServerId;
      return delay(serverViews(), 150);
    case "is_game_running":
      return delay(running, 50);
    // [2026-10-15] About -> Runtime. ?runtimebad: the installed file is not the signed release (the one-line reason).
    case "verify_installed_runtime":
      return delay(params.has("runtimebad")
        ? { verified: false, reason: "The installed runtime is not the signed release: Runtime update hash verification failed.", version: "0.2.136" }
        : { verified: true, reason: null, version: "0.2.136" }, 400);
    case "check_hosts_file":
      // [2026-10-20] ?hosts: a hosts file line sending our server elsewhere (the warning and Library's card).
      return delay({
        path: "C:\\Windows\\System32\\drivers\\etc\\hosts",
        readable: true,
        overrides: params.has("hosts")
          ? [{ host: "paradox.example.com", address: "127.0.0.1", line: 23, text: "127.0.0.1 paradox.example.com" }]
          : [],
      }, 300);
    case "wine_graphics_status":
      // [2026-11-01] ?wined3d: the last game drew through WineD3D under Wine (Home's warning); ?wined3d=mac for CrossOver's steps.
      return delay(params.has("wined3d")
        ? { renderer: "wined3d", detectedAt: "2026-11-01T15:00:00Z", wine: params.get("wined3d") === "mac" ? "macOS, Wine 9.0" : "Linux, Wine 9.0",
          system: params.get("wined3d") === "mac" ? "Darwin" : "Linux" }
        : null, 200);
    case "check_runtime_update":
      if (selectedServerId !== "official" && servers.find((server) => server.id === selectedServerId)?.kind === "local") return delay({ available: false, feedManaged: false }, 200);
      return delay({ available: params.has("realmrestart") && !previewRuntimeUpdated, version: "0.2.80", currentSha256: "331829b4e51d69e5c2f0a1b7d8e9f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b", latestSha256: "331829b4e51d69e5c2f0a1b7d8e9f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b", size: 929280 }, 700);
    case "install_runtime_update":
      previewRuntimeUpdated = true;
      return delay({ available: false, version: "0.2.80" }, 1200);
    case "native_recent_sessions":
      return delay(previewSessions.slice(0, Number((payload as { limit?: number }).limit ?? 5)), 300);
    case "native_get_log_paths":
      return delay({ sessionsRoot: "C:\\Users\\Slayer\\AppData\\Local\\MysticParadox\\Logs\\Sessions", latestSessionDir: "C:\\Users\\Slayer\\AppData\\Local\\MysticParadox\\Logs\\Sessions\\s1" });
    // [2026-10-17] Upload logs. ?uploadstopped: the hourly limit stops it after the first files.
    // [2026-11-08] `sessionId` picks the session; the preview marks it sent (and so the list shows it).
    case "native_upload_logs": {
      const wanted = (payload as { sessionId?: string | null }).sessionId ?? previewSessions[0]?.id;
      const index = previewSessions.findIndex((session) => session.id === wanted);
      const target = index >= 0 ? previewSessions[index] : undefined;
      const reference = target?.reference ?? "7C1E-4A90";
      const kind = target ? "play" : "host";
      const selection = target ? (index === 0 ? "latest" : "older") : null;
      if (params.has("uploadstopped")) {
        return delay({ uploadId: wanted ?? "7c1e4a90-2b3d", uploadKind: kind, reference, selection, uploaded: 3, total: 12, failed: [{ name: "runtime-mysticparadox_dll_port0.log", reason: "Too many log files were uploaded in the last hour. Try again later." }], skipped: [], stopped: "Too many log files were uploaded in the last hour. Try again later." }, 1600);
      }
      if (target) Object.assign(target, { logsSentAt: iso(0), logsSendCount: ((target as { logsSendCount?: number }).logsSendCount ?? 0) + 1, logsFailed: 1 });
      return delay({ uploadId: wanted ?? "7c1e4a90-2b3d", uploadKind: kind, reference, selection, uploaded: 11, total: 12, failed: [{ name: "p2p-hub-1-host-a1b2c3.log", reason: "The server refused this file." }], skipped: [{ name: "runtime-mysticparadox_dll_port8790.log", reason: "only the newest 4 server logs are sent" }], stopped: null }, 1600);
    }
    // [2026-11-08] Sessions -> Clean up: the sessions older than 7 days but the newest; ?cleanempty: nothing to clean.
    case "native_clean_old_sessions": {
      const options = payload as { olderThanDays?: number | null; dryRun?: boolean | null };
      const days = options.olderThanDays ?? 7;
      const cutoff = Date.now() - days * 86_400_000;
      const old = params.has("cleanempty") ? [] : previewSessions.slice(1).filter((session) => Date.parse(session.startedAt) < cutoff);
      if (!options.dryRun) {
        for (const session of old) previewSessions.splice(previewSessions.indexOf(session), 1);
      }
      return delay({ sessions: old.length, bytes: old.length * 1_380_000, failed: 0, dryRun: !!options.dryRun, olderThanDays: days }, 400);
    }
    case "native_plan_session_upload": {
      const wanted = (payload as { sessionId?: string | null }).sessionId ?? previewSessions[0]?.id;
      const index = previewSessions.findIndex((session) => session.id === wanted);
      const target = index >= 0 ? previewSessions[index] : undefined;
      return delay({
        uploadId: wanted ?? "7c1e4a90-2b3d", reference: target?.reference ?? "7C1E-4A90", uploadKind: target ? "play" : "host",
        selection: target ? (index === 0 ? "latest" : "older") : null, newerSessions: Math.max(index, 0),
        since: target?.startedAt ?? iso(-24 * 60), until: index > 0 ? previewSessions[index - 1].startedAt : null,
        groups: [
          { kind: "session", files: ["metadata.json"], bytes: 512 },
          { kind: "launcher", files: ["launcher.log"], bytes: 48_200 },
          { kind: "gameClient", files: ["runtime-mysticparadox_dll_port0.log"], bytes: 1_840_000 },
          ...(index > 2 ? [] : [{ kind: "gameLog", files: ["game-Archon.log"], bytes: 912_000 }]),
          { kind: "connection", files: ["p2p-hub-1-host-a1b2c3.log", "p2p-hunt-2-join-d4e5f6.log"], bytes: 220_400 },
          { kind: "config", files: ["config-Game.ini", "config-Engine.ini", "config-GameUserSettings.ini"], bytes: 6_100 },
        ],
        totalBytes: 3_027_212, budgetBytes: 56 * 1024 * 1024,
        unavailable: index > 2 ? [{ name: "game-Archon.log", reason: "the game's own log of this session is no longer on this PC" }] : [],
        sentAt: (target as { logsSentAt?: string } | undefined)?.logsSentAt ?? null,
        sendCount: (target as { logsSendCount?: number } | undefined)?.logsSendCount ?? 0,
      }, 500);
    }
    // [2026-10-22] The connection check. ?checkbad: a slow clock, a firewall block and a removed file.
    case "native_connection_check":
      return delay({
        checkedAt: iso(0),
        logFile: "C:\Users\Slayer\AppData\Local\MysticParadox\Logs\connection-check.log",
        latencyMs: 41,
        items: params.has("checkbad") ? [
          { id: "server", label: "Mystic Paradox server", status: "ok", detail: "Latency 41 ms." },
          { id: "clock", label: "Windows clock", status: "problem", detail: "12 minutes behind the server: sign-in and secure connections fail. Turn on Settings > Time & language > Date & time > Set time automatically, then Sync now." },
          { id: "relay", label: "Co-op relay", status: "warn", detail: "Reached over TCP, but UDP got no answer: a firewall, VPN or router may drop UDP, and co-op may then fail." },
          { id: "firewall", label: "Windows Firewall", status: "problem", detail: "Blocking rule(s): Dauntless (Dauntless-Win64-Shipping.exe, incoming). Remove or turn them off in Windows Defender Firewall > Advanced settings." },
          { id: "version", label: "Game version", status: "problem", detail: "This folder has a later Dauntless (the Unreal Engine 5 release, 2.x such as 2.1.1). Mystic Paradox runs Dauntless 1.14.7 (build 647472): choose a folder with that version in Library." },
          { id: "files", label: "Game files", status: "problem", detail: "Missing: winmm.dll. An antivirus often removes them; press Play or Repair in Library to install them again (Windows Security > Protection history shows what removed them)." },
          { id: "hosts", label: "Hosts file and proxy", status: "ok", detail: "No redirect of our servers and no proxy variables." },
        ] : [
          { id: "server", label: "Mystic Paradox server", status: "ok", detail: "Latency 41 ms." },
          { id: "clock", label: "Windows clock", status: "ok", detail: "In time with the server (2 seconds difference)." },
          { id: "relay", label: "Co-op relay", status: "ok", detail: "Reached over TCP and UDP. Latency 9 ms." },
          { id: "firewall", label: "Windows Firewall", status: "ok", detail: "No rule blocks the launcher or the game (2 allow rule(s))." },
          { id: "version", label: "Game version", status: previewGameBuild.verdict === "expected" ? "ok" : "problem", detail: previewGameBuild.summary },
          { id: "files", label: "Game files", status: "ok", detail: "The Mystic Paradox files are beside the game." },
          { id: "hosts", label: "Hosts file and proxy", status: "ok", detail: "No redirect of our servers and no proxy variables." },
        ],
      }, 2200);
    case "native_get_p2p_host_settings":
      return { available: !params.has("nop2p"), memoryNotice: "Hosting a party hunt uses about 4 GB of extra memory.", transportReady: false, transportStatus: "UNAVAILABLE", transportStatusDetail: "The co-op connection starts automatically when you press Play.", transportCheckedAt: iso(0) };
    // [2026-10-16] Realm invites and join requests (the player's side).
    case "realm_invites":
      return delay([...previewInvites], 200);
    case "realm_answer_invite": {
      const name = (payload as { realmName?: string }).realmName;
      if (!previewInvites.some((invite) => invite.realmName === name)) return Promise.reject("You have no invite to this realm.");
      previewInvites = previewInvites.filter((invite) => invite.realmName !== name);
      return delay(undefined, 300);
    }
    case "realm_request_join": {
      const server = servers.find((candidate) => candidate.id === payload.serverId);
      if (!server || server.kind !== "paradox_realm") return Promise.reject("Only a Paradox realm can be asked to join.");
      const listed = previewListed.find((realm) => realm.name === server.realmName);
      const answer = params.has("realmpublic") || server.id === "s-realm" || listed?.joinPolicy === "PUBLIC" || listed?.member || listed?.invited ? "MEMBER" : "REQUESTED";
      if (listed) {
        listed.member = answer === "MEMBER";
        listed.requested = answer === "REQUESTED";
      }
      if (answer === "REQUESTED") previewRequested.add(server.id);
      return delay(answer, 400);
    }
    case "realm_listed": {
      if (params.has("listedfail")) return Promise.reject("Sign in to Mystic Paradox to see the realms in Discover.");
      const page = (args ?? {}) as { offset?: number; limit?: number };
      const offset = page.offset ?? 0;
      return delay(previewListed.slice(offset, offset + (page.limit ?? 24)).map((realm) => ({ ...realm })), 350);
    }
    case "realm_lookup": {
      const server = servers.find((candidate) => candidate.id === payload.serverId);
      if (!server || server.kind !== "paradox_realm" || !server.realmName) return Promise.reject("Only a Paradox realm has a host to confirm.");
      if (params.has("nosignin")) return Promise.reject("Sign in to Mystic Paradox to look up this realm.");
      const key = previewHostKey();
      return delay({
        name: server.realmName,
        hostName: params.has("realmchanged") ? "Ashen Guild" : "Tempest",
        hostPublicKey: key,
        fingerprint: previewFingerprint(key),
        online: true,
        // [2026-10-16] ?realmoffline: the host's launcher reports in but the realm is not started (Home: Offline, Play waits).
        serving: !params.has("realmoffline") && params.get("realmpolicy") !== "solo",
        ownershipChanged: Boolean(server.hostPublicKey) && server.hostPublicKey !== key,
        // [2026-10-16] ?realmstanding=none|requested|invited: where this account stands (Home: Ask to join, Request sent, an invite).
        // [2026-11-03] Every realm in the list is one the player joined (Your realms), so it lets them in.
        member: !params.has("realmstanding"),
        requested: params.get("realmstanding") === "requested" || previewRequested.has(server.id),
        invited: params.get("realmstanding") === "invited",
        // [2026-10-16] ?realmown: the player hosts this realm (Home then reads this PC's host: stopped unless ?realmonline).
        own: params.has("realmown"),
        // [2026-10-16] ?realmpolicy=solo: the realm is in solo mode (only its host enters; not serving for others).
        joinPolicy: params.get("realmpolicy") === "solo" ? "SOLO" : "INVITE_ONLY",
      }, 300);
    }
    case "set_realm_host_key": {
      const server = servers.find((candidate) => candidate.id === payload.serverId);
      if (!server || server.kind !== "paradox_realm") return Promise.reject("Only a Paradox realm has a host to confirm.");
      server.hostPublicKey = payload.hostPublicKey ?? null;
      return delay(serverViews(), 150);
    }
    case "secure_launch": {
      // [2026-10-28] ?realmrestart: a runtime update waits for this PC's realm until Restart realm installs it.
      if (params.has("realmrestart") && !previewRuntimeUpdated) {
        return new Promise((_, reject) => setTimeout(() => reject("REALM_RUNTIME_RESTART: Your realm is running on this PC and uses the current runtime. Restart your realm to update the runtime, then play."), 800));
      }
      // [2026-11-03] ?playrefused=dirty|damaged|build: Play refused for the game folder (Home: Play becomes Verify).
      if (params.has("playrefused")) {
        const kind = params.get("playrefused");
        return new Promise((_, reject) => setTimeout(() => reject(kind === "build"
          ? "Your Dauntless is not the 1.14.7 release Mystic Paradox runs: a later version, or a game program another program changed. Open Library, Game version and files, and run Full scan; reinstall Dauntless 1.14.7 if it says so."
          : kind === "damaged"
            ? "GAME_FILES_DAMAGED: 3 game files are missing or changed in your Dauntless folder (for example pakchunk0-WindowsClient.pak). Reinstall the game, then try again."
            : "GAME_FILES_DIRTY: Your Dauntless folder has 2 files from other projects or mods (version.dll, ue4ss). Clean up moves them aside (nothing is deleted)."), 800));
      }
      // Play refuses a realm without the host the player agreed to, and one whose name now belongs to another host.
      const server = servers.find((candidate) => candidate.id === selectedServerId);
      if (server?.kind === "paradox_realm") {
        if (!server.hostPublicKey) return Promise.reject("REALM_HOST_KEY_REQUIRED");
        if (server.hostPublicKey !== previewHostKey()) return Promise.reject("REALM_OWNER_CHANGED");
      }
      return delay(null, 2400);
    }
    case "pick_install_path": {
      const server = servers.find((candidate) => candidate.id === (payload.serverId ?? selectedServerId));
      // A realm locates the official install (not modelled here); only a local server or an own folder gets a sample path.
      if (server && server.id !== "official" && (server.kind === "local" || payload.ownFolder === true) && !server.gameExePath) {
        server.gameExePath = sampleExe(`Dauntless ${server.name}`);
      }
      return delay(installFor(payload.serverId), 600);
    }
    case "use_official_install": {
      const server = servers.find((candidate) => candidate.id === payload.serverId);
      if (server && server.kind === "paradox_realm") server.gameExePath = null;
      return delay(serverViews(), 200);
    }
    case "plugin:app|version":
      return "0.1.67";
    case "plugin:updater|check":
      return params.has("update") ? { rid: 1, currentVersion: "0.1.46", version: "0.1.47", date: null, body: "Smoother launcher, real status everywhere.", rawJson: {} } : null;
    case "plugin:window|is_maximized":
      return false;
    case "plugin:event|listen": {
      const { event, handler } = (args ?? {}) as { event?: string; handler?: number };
      if (typeof event === "string" && typeof handler === "number") {
        previewListeners.set(event, [...(previewListeners.get(event) ?? []), handler]);
        if (event === "runtime-download-progress" && previewDownloadMode === "startup") setTimeout(() => void previewDownload(), 300);
        // [2026-11-05] ?realmwarning: the realm the player was in ends for them (Home's realm warning banner).
        if (event === "realm-notice" && params.has("realmwarning")) {
          setTimeout(() => previewEmit("realm-notice", { reason: "HOST_OFFLINE", message: "The realm's host went offline. Your progress up to that point is saved." }), 600);
        }
      }
      return handler ?? 1;
    }
    default:
      return null;
  }
}

mockIPC((cmd, args) => {
  if (previewDownloadMode !== null && previewDownloadMode !== "startup" && !previewDownloadDone
    && (cmd === "realm_host_start" || cmd === "secure_launch")) {
    return previewDownload().then(() => previewIpc(cmd, args as Record<string, unknown> | undefined));
  }
  return previewIpc(cmd, args as Record<string, unknown> | undefined);
});
