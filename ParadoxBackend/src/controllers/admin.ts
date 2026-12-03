/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "crypto";
import { Request, Response } from "express";
import { GetRepositories, AccountApprovalSource, AccountApprovalStatus, AccountOperationalStatus, LauncherAccountRecord } from "../persistence";
import { SummarizeHuntPlaytime } from "../activity/activityRules";
import { BetaEndedAtMsNow } from "../services/operationsPolicy";
import { VerifyPassword } from "../security/passwords";
import { GenerateOpaqueToken, HashOpaqueToken } from "../security/launcherTokens";
import { EffectiveApprovalStatus, IsAccountEligible } from "../security/accountEligibility";
import { VerifyTotp } from "../security/totp";
import { IsRateLimited } from "../security/rateLimit";
import { ADMIN_COOKIE_NAME } from "../middleware/HasAdminAuth";
import { sessionRegistry } from "../realtime/SessionRegistry";
import { GetP2PExtension } from "../extensions/p2p";
import { logger } from "../logger";
import { OnlineSinceOf, RecentlyActiveAccountIds } from "../activity/activityMonitor";
import { ASSIGNABLE_ROLES, TESTER_ROLE } from "../security/testerFeatures";
import { EnvironmentTestChannelAccounts, TestChannelAccounts } from "../security/runtimeAuthorization";
import { SetTestChannelGrant } from "../services/testChannelGrants";

const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

function PublicAccount(account: LauncherAccountRecord): Record<string, unknown> {
    return {
        userId: account.userId,
        displayName: account.displayName,
        email: account.email ?? "",
        approvalStatus: EffectiveApprovalStatus(account),
        status: account.status,
        roles: account.roles,
        rolesUpdatedAt: account.rolesUpdatedAt,
        rolesUpdatedBy: account.rolesUpdatedBy,
        usernameSet: account.usernameSet !== false,
        createdAt: account.createdAt,
        lastLoginAt: account.lastLoginAt,
        approvalUpdatedAt: account.approvalUpdatedAt,
        approvalUpdatedBy: account.approvalUpdatedBy,
        approvalReason: account.approvalReason,
        // [2026-10-21] On the test (dev) channel; "fixed" = listed in MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS (the dashboard cannot change it).
        testChannel: TestChannelAccounts().has(account.userId),
        testChannelFixed: EnvironmentTestChannelAccounts().has(account.userId)
    };
}

/** The admin view of a list of accounts plus each one's linked Discord identity (id, name, link time), or null when unlinked. */
export async function PublicAccountsWithDiscord(accounts: LauncherAccountRecord[]): Promise<Record<string, unknown>[]> {
    const Identities = GetRepositories().authIdentities;
    return Promise.all(accounts.map(async (Account) => {
        const Identity = await Identities.findByUserId("discord", Account.userId);
        return {
            ...PublicAccount(Account),
            discord: Identity
                ? { id: Identity.providerSubject, username: Identity.providerUsername, linkedAt: Identity.linkedAt }
                : null
        };
    }));
}

function AdminCookieOptions(maxAgeSeconds = ADMIN_SESSION_TTL_MS / 1000): string {
    const Secure = process.env.NODE_ENV === "production" || /^(1|true)$/i.test(process.env.ADMIN_COOKIE_SECURE ?? "");
    return `Path=/admin/v1; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${Secure ? "; Secure" : ""}`;
}

export async function AdminLogin(req: Request, res: Response): Promise<void> {
    const Ip = req.ip ?? "unknown";
    if (IsRateLimited(`admin-login:${Ip}`, 6, 15 * 60 * 1000)) {
        res.status(429).json({ error: { code: "ADMIN_RATE_LIMITED", message: "Too many sign-in attempts." } });
        return;
    }

    const Email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const Password = typeof req.body?.password === "string" ? req.body.password : "";
    const Account = await GetRepositories().launcherAccounts.findByEmail(Email);
    if (!Account || !(await VerifyPassword(Account.passwordHash, Password)) || !Account.roles.includes("admin") || !IsAccountEligible(Account)) {
        res.status(401).json({ error: { code: "ADMIN_INVALID_CREDENTIALS", message: "Administrator credentials are invalid." } });
        return;
    }

    const TotpSecret = process.env.ADMIN_TOTP_SECRET;
    if (!TotpSecret && process.env.NODE_ENV === "production") {
        res.status(503).json({ error: { code: "ADMIN_MFA_NOT_CONFIGURED", message: "Administrator MFA is not configured." } });
        return;
    }
    if (TotpSecret && !VerifyTotp(TotpSecret, req.body?.totp)) {
        res.status(401).json({ error: { code: "ADMIN_MFA_INVALID", message: "The authenticator code is invalid." } });
        return;
    }

    const RawToken = GenerateOpaqueToken();
    const Now = new Date();
    const SessionId = crypto.randomUUID();
    const CsrfToken = GenerateOpaqueToken();
    await GetRepositories().admin.createSession({
        id: SessionId,
        tokenHash: HashOpaqueToken(RawToken),
        userId: Account.userId,
        csrfToken: CsrfToken,
        createdAt: Now.toISOString(),
        expiresAt: new Date(Now.getTime() + ADMIN_SESSION_TTL_MS).toISOString(),
        ip: Ip,
        userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300)
    });

    res.setHeader("Set-Cookie", `${ADMIN_COOKIE_NAME}=${encodeURIComponent(RawToken)}; ${AdminCookieOptions()}`);
    res.json({ csrfToken: CsrfToken, account: PublicAccount(Account) });
}

export async function AdminLogout(req: Request, res: Response): Promise<void> {
    const Session = (req as any).AdminAuth.session;
    // [2026-10-14, P5.1] A manager operator request has no backend session to revoke or cookie to clear.
    if (Session == undefined) {
        res.json({});
        return;
    }
    await GetRepositories().admin.revokeSession(Session.id);
    res.setHeader("Set-Cookie", `${ADMIN_COOKIE_NAME}=; ${AdminCookieOptions(0)}`);
    res.json({});
}

export async function AdminMe(req: Request, res: Response): Promise<void> {
    const Auth = (req as any).AdminAuth;
    // A manager operator request has no session, so no CSRF token (the signature covers the request instead).
    res.json({ csrfToken: Auth.session?.csrfToken ?? null, account: PublicAccount(Auth.account) });
}

/** [2026-10-15] `?ids=a,b,c`: the accounts with these ids (at most 100), for the dashboard's names of players not online. */
export function ParsePlayerIds(value: unknown): string[] | undefined {
    if (typeof value !== "string" || value.trim() === "") return undefined;
    const Ids = [...new Set(value.split(",").map((id) => id.trim()).filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)))];
    return Ids.slice(0, 100);
}

export async function ListPlayers(req: Request, res: Response): Promise<void> {
    const Page = Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1);
    const Limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit ?? "25"), 10) || 25));
    const Ids = ParsePlayerIds(req.query.ids);
    if (Ids !== undefined) {
        const Found = (await Promise.all(Ids.map((UserId) => GetRepositories().launcherAccounts.findByUserId(UserId))))
            .filter((Account): Account is LauncherAccountRecord => Account !== undefined);
        // [2026-10-26] With include=activity (the Players page's Online filter) the last day and time played too.
        const Accounts = await PublicAccountsWithDiscord(Found);
        res.json({ accounts: req.query.include === "activity" ? await WithPlayActivity(Accounts) : Accounts, total: Found.length, page: 1, limit: Ids.length });
        return;
    }
    const Approval = ["pending", "approved", "rejected"].includes(String(req.query.approvalStatus))
        ? String(req.query.approvalStatus) as AccountApprovalStatus : undefined;
    const Status = ["active", "disabled", "banned"].includes(String(req.query.status))
        ? String(req.query.status) as AccountOperationalStatus : undefined;
    // [2026-10-19] "none": accounts with none of these roles (the staff Grants page's "Players" filter).
    const Role = ["tester", "staff", "admin", "none"].includes(String(req.query.role)) ? String(req.query.role) : undefined;
    const Source = ["operator", "discord-role"].includes(String(req.query.approvalSource))
        ? String(req.query.approvalSource) as AccountApprovalSource : undefined;
    const Filters = {
        approvalStatus: Approval,
        status: Status,
        role: Role,
        approvalSource: Source,
        search: typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : undefined,
    } as { approvalStatus?: AccountApprovalStatus; status?: AccountOperationalStatus; role?: string; approvalSource?: AccountApprovalSource;
        search?: string; searchUserIds?: string[] };
    // [2026-10-26] A search also finds the accounts whose
    // linked Discord user id is exactly it or whose Discord username contains it.
    if (Filters.search) {
        Filters.searchUserIds = (await GetRepositories().authIdentities.searchByDiscord(Filters.search, 50)).map((Identity) => Identity.userId);
    }
    // [2026-10-21] Activity filters: never signed in, never played, inactive for N days (default 7). They need every matching
    // account, so the list is read whole (up to ACTIVITY_SCAN_MAX) and paged here.
    const Activity = ACTIVITY_FILTERS.includes(String(req.query.activity) as ActivityFilter) ? String(req.query.activity) as ActivityFilter : undefined;
    // The last day played costs two reads per account: only the Players page asks for it (include=activity), not the role sync's
    // once-a-minute pass over every account.
    const Enrich = (Accounts: Record<string, unknown>[]) => (req.query.include === "activity" ? WithPlayActivity(Accounts) : Promise.resolve(Accounts));
    if (Activity !== undefined) {
        const Days = Math.min(365, Math.max(1, Number.parseInt(String(req.query.inactiveDays ?? "7"), 10) || 7));
        const All = await GetRepositories().launcherAccounts.listForAdmin({ ...Filters, skip: 0, limit: ACTIVITY_SCAN_MAX });
        const Matched = await FilterByActivity(All.accounts, Activity, Days, Date.now());
        const PageAccounts = Matched.slice((Page - 1) * Limit, Page * Limit);
        res.json({ accounts: await Enrich(await PublicAccountsWithDiscord(PageAccounts)), total: Matched.length, page: Page, limit: Limit,
            activity: Activity, inactiveDays: Days, ...(All.total > ACTIVITY_SCAN_MAX ? { truncated: true } : {}) });
        return;
    }
    const Result = await GetRepositories().launcherAccounts.listForAdmin({ ...Filters, skip: (Page - 1) * Limit, limit: Limit });
    res.json({ accounts: await Enrich(await PublicAccountsWithDiscord(Result.accounts)), total: Result.total, page: Page, limit: Limit });
}

/** [2026-10-21] never signed in to the launcher; never played (no character); inactive (seen before, not signed in or played for N days). */
const ACTIVITY_FILTERS = ["never-signed-in", "never-played", "inactive"] as const;
type ActivityFilter = typeof ACTIVITY_FILTERS[number];
const ACTIVITY_SCAN_MAX = 10_000;
/** How far back "last played" looks (the activity rows are kept longer; older play shows as "before"). */
const LAST_PLAYED_LOOKBACK_DAYS = 180;
/** [2026-10-30] Hunt rows read per account for its playtime (far more than a year of hunts). */
const PLAYTIME_HUNT_SCAN = 5000;

function DayIso(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}

/** Whether each account has a character (the Players page; [2026-10-27] the risk meter too). */
export async function HasCharacterMap(userIds: string[]): Promise<Map<string, boolean>> {
    const Characters = GetRepositories().characters;
    const Out = new Map<string, boolean>();
    for (let At = 0; At < userIds.length; At += 25) {
        const Batch = userIds.slice(At, At + 25);
        const Found = await Promise.all(Batch.map(async (UserId) => (await Characters.findManyByUserId(UserId)).length > 0));
        Batch.forEach((UserId, Index) => Out.set(UserId, Found[Index]));
    }
    return Out;
}

/** Keeps the accounts that match the activity filter, in the list's order. */
export async function FilterByActivity(accounts: LauncherAccountRecord[], filter: ActivityFilter, days: number, nowMs: number): Promise<LauncherAccountRecord[]> {
    if (filter === "never-signed-in") return accounts.filter((Account) => !Account.lastLoginAt);
    if (filter === "never-played") {
        const Has = await HasCharacterMap(accounts.map((Account) => Account.userId));
        return accounts.filter((Account) => Has.get(Account.userId) !== true);
    }
    const Since = nowMs - days * 86_400_000;
    const ActiveRows = await GetRepositories().activity.findDailyRowsInRange(DayIso(Since), DayIso(nowMs), 200_000);
    const PlayedRecently = new Set(ActiveRows.map((Row) => String(Row.userId)));
    return accounts.filter((Account) => {
        const Last = Date.parse(Account.lastLoginAt ?? "");
        return Number.isFinite(Last) && Last < Since && !PlayedRecently.has(Account.userId);
    });
}

/** Adds each account's last day of play (from the activity rows) and whether it has a character, for the Players page and its export. */
async function WithPlayActivity(accounts: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
    const Today = DayIso(Date.now());
    const From = DayIso(Date.now() - LAST_PLAYED_LOOKBACK_DAYS * 86_400_000);
    const Has = await HasCharacterMap(accounts.map((Account) => String(Account.userId)));
    const BetaEnd = await BetaEndedAtMsNow();
    return Promise.all(accounts.map(async (Account) => {
        const Rows = await GetRepositories().activity.findDailyRows(String(Account.userId), From, Today, 400);
        const Last = Rows.length > 0 ? String(Rows[Rows.length - 1].day) : null;
        // [2026-10-26] The time of the newest game touch (a row made only by a grant has none; rows written before this field have
        // none either, so the page shows the day then).
        const Played = [...Rows].reverse().find((Row) => typeof Row.lastPlayedAt === "string");
        const LastAt = Played !== undefined ? String(Played.lastPlayedAt) : null;
        // [2026-10-30] Playtime is the minutes the
        // player was in hunts (each hunt row's measured presence), never the time the game sat open in town or a menu, nor hosting.
        // [2026-11-01] Beta play (hunts that ended before the beta's end) apart; the other figures count only the play since.
        const Play = SummarizeHuntPlaytime(await GetRepositories().activity.findHuntsForAccount(String(Account.userId), PLAYTIME_HUNT_SCAN), Date.now(),
            BetaEnd);
        return { ...Account, lastPlayedDay: Last, lastPlayedAt: LastAt, played: Has.get(String(Account.userId)) === true,
            playtimeMinutes: { today: Play.todayMinutes, last24h: Play.last24hMinutes, days7: Play.days7Minutes, days30: Play.days30Minutes,
                days180: Play.days180Minutes, total: Play.totalMinutes, ...(BetaEnd !== undefined ? { beta: Play.betaMinutes } : {}) } };
    }));
}

/**
 * [2026-10-21] PUT /admin/v1/players/:userId/test-channel { on, reason? }: puts the account on the test (dev) channel or takes it
 * off (services/testChannelGrants.ts). An account listed in MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS stays on it either way. It acts at the
 * account's next Play.
 */
export async function SetPlayerTestChannel(req: Request, res: Response): Promise<void> {
    const Actor = (req as any).AdminAuth.account as LauncherAccountRecord;
    const UserId = String(req.params.userId ?? "");
    const On = req.body?.on;
    const Reason = typeof req.body?.reason === "string" ? req.body.reason.replace(/[\r\n\t]/g, " ").trim().slice(0, 300) : "";
    if (typeof On !== "boolean") {
        res.status(400).json({ error: { code: "ADMIN_VALIDATION", message: "Send on: true or false." } });
        return;
    }
    const Account = await GetRepositories().launcherAccounts.findByUserId(UserId);
    if (Account === undefined) {
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Player not found." } });
        return;
    }
    const Changed = await SetTestChannelGrant(Account.userId, On, Actor.userId, Reason);
    const RequestId = crypto.randomUUID();
    if (Changed) {
        await GetRepositories().admin.appendAudit({
            id: crypto.randomUUID(),
            actorUserId: Actor.userId,
            targetUserId: Account.userId,
            action: On ? "player.test_channel.on" : "player.test_channel.off",
            newState: { testChannel: TestChannelAccounts().has(Account.userId) },
            ...(Reason !== "" ? { reason: Reason } : {}),
            ip: req.ip ?? "unknown",
            requestId: RequestId,
            createdAt: new Date().toISOString()
        });
    }
    res.json({ account: (await PublicAccountsWithDiscord([Account]))[0], changed: Changed, requestId: RequestId });
}

/** [2026-10-15] A running game reports in about every 5 s (matchmaking heartbeat); a minute without one is offline. */
const ONLINE_PRESENCE_WINDOW_MS = 60_000;

export async function ListOnlinePlayers(_req: Request, res: Response): Promise<void> {
    // The XMPP registry represents live game-client sockets, not reusable launcher/login
    // sessions. Account IDs are deduplicated there when one client has multiple resources.
    // [2026-10-15] Plus every account whose game reported in within the last minute: a game on a realm or player-hosted
    // server holds no XMPP socket, so the dashboard showed 0 online while people played (15 Oct repro).
    const AccountIds = [...new Set([...sessionRegistry.onlineAccountIds(), ...RecentlyActiveAccountIds(ONLINE_PRESENCE_WINDOW_MS)])];
    const Accounts = await Promise.all(
        AccountIds.map((UserId) => GetRepositories().launcherAccounts.findByUserId(UserId))
    );
    const Players = Accounts
        .filter((Account): Account is LauncherAccountRecord => Account !== undefined)
        .map((Account) => {
            // [2026-11-05] When the player's current online stretch began; `onlineSinceAtLeast` when it began
            // right after a backend restart (the real start may be earlier). Null for a chat-only presence (no game touch).
            const Since = OnlineSinceOf(Account.userId);
            return { userId: Account.userId, displayName: Account.displayName,
                onlineSince: Since === undefined ? null : new Date(Since.sinceMs).toISOString(), onlineSinceAtLeast: Since?.atLeast === true };
        })
        .sort((A, B) => A.displayName.localeCompare(B.displayName, undefined, { sensitivity: "base" }));

    res.json({
        count: Players.length,
        players: Players,
        observedAt: new Date().toISOString(),
        source: "xmpp+presence"
    });
}

export async function UpdatePlayerAccess(req: Request, res: Response): Promise<void> {
    const Actor = (req as any).AdminAuth.account as LauncherAccountRecord;
    const TargetUserId = String(req.params.userId ?? "");
    const Approval = req.body?.approvalStatus;
    const Status = req.body?.status;
    const Reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";

    if (Approval != undefined && !["pending", "approved", "rejected"].includes(Approval)) {
        res.status(400).json({ error: { code: "ADMIN_VALIDATION", message: "Invalid approval status." } });
        return;
    }
    if (Status != undefined && !["active", "disabled", "banned"].includes(Status)) {
        res.status(400).json({ error: { code: "ADMIN_VALIDATION", message: "Invalid account status." } });
        return;
    }
    if (Approval == undefined && Status == undefined) {
        res.status(400).json({ error: { code: "ADMIN_VALIDATION", message: "No access-state change was supplied." } });
        return;
    }
    if (Reason.length < 3) {
        res.status(400).json({
            error: { code: "ADMIN_ACCESS_REASON", message: "Provide a reason of at least 3 characters for every server access change." }
        });
        return;
    }
    const WouldRemoveOwnAccess =
        (Approval != undefined && Approval !== "approved")
        || (Status != undefined && Status !== "active");
    if (TargetUserId === Actor.userId && WouldRemoveOwnAccess) {
        res.status(409).json({
            error: {
                code: "ADMIN_SELF_LOCKOUT",
                message: "You cannot reject, disable, or ban your own administrator account."
            }
        });
        return;
    }

    const Repos = GetRepositories();
    const Before = await Repos.launcherAccounts.findByUserId(TargetUserId);
    if (!Before) {
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Player not found." } });
        return;
    }
    const After = await Repos.launcherAccounts.setAccessState(TargetUserId, {
        approvalStatus: Approval,
        status: Status,
        approvalUpdatedAt: new Date().toISOString(),
        approvalUpdatedBy: Actor.userId,
        approvalReason: Reason
    });
    if (!After) {
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Player not found." } });
        return;
    }

    if (!IsAccountEligible(After)) {
        await Promise.all([
            Repos.refreshSessions.revokeAllForUser(TargetUserId),
            Repos.gameExchangeCodes.revokeUnusedForUser(TargetUserId)
        ]);
    }
    // A ban or a disable acts in game at once: the player is taken out of every realm hub and hunt (and its own hubs end), and its
    // chat connection closes.
    let Kick: KickOutcome | undefined;
    if ((Status === "banned" || Status === "disabled") && Before.status !== Status) {
        Kick = await KickFromGame(TargetUserId, Status === "banned" ? "Your account was banned." : "Your account was disabled.", undefined, true);
    }

    const RequestId = crypto.randomUUID();
    await Repos.admin.appendAudit({
        id: crypto.randomUUID(),
        actorUserId: Actor.userId,
        targetUserId: TargetUserId,
        action: "player.access.update",
        oldState: { approvalStatus: EffectiveApprovalStatus(Before), status: Before.status },
        newState: { approvalStatus: EffectiveApprovalStatus(After), status: After.status, ...(Kick ? { kicked: Kick } : {}) },
        reason: Reason || undefined,
        ip: req.ip ?? "unknown",
        requestId: RequestId,
        createdAt: new Date().toISOString()
    });
    res.json({ account: PublicAccount(After), requestId: RequestId, ...(Kick ? { kick: Kick } : {}) });
}

/** [2026-10-25] What a kick did: the realms the player left as a member, the hubs it hosted that ended, and chat connections closed. */
type KickOutcome = { realms: number; hostedEnded: number; chatClosed: number; nothingLive: boolean };

/**
 * [2026-10-25] Takes a player out of the game now through the P2P module (its operator kick); with `closeChat` (a ban or a
 * disable) its chat connection closes too. Never throws: a failed kick is logged and reported as nothing done, the access change stands.
 */
async function KickFromGame(userId: string, message: string, reasonText: string | undefined, closeChat: boolean): Promise<KickOutcome> {
    let Summary = { realms: [] as string[], hostedEnded: 0, nothingLive: true };
    try {
        Summary = await GetP2PExtension().moderation.kickAccount({ accountId: userId, message, reasonText });
    } catch (error) {
        logger.error(`[OperatorKick] account=${userId} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const ChatClosed = closeChat ? sessionRegistry.closeAccount(userId, 1008, "account access removed") : 0;
    return { realms: Summary.realms.length, hostedEnded: Summary.hostedEnded, chatClosed: ChatClosed, nothingLive: Summary.nothingLive };
}

/** The sentence a kicked player sees: the server's, with the operator's reason when one was given. */
export function OperatorKickMessage(reasonText: string): string {
    return reasonText.length > 0 ? `You were removed from the game by the server: ${reasonText}` : "You were removed from the game by the server.";
}

/**
 * [2026-10-25] POST /admin/v1/players/:userId/kick {reason}: takes the player out of the game now (every
 * realm hub and hunt it is in; the hubs it hosts end) and tells it why. The account is not touched: the player may start again at once.
 * The reason (3-200 characters) is shown to the player.
 */
export async function KickPlayer(req: Request, res: Response): Promise<void> {
    const Actor = (req as any).AdminAuth.account as LauncherAccountRecord;
    const TargetUserId = String(req.params.userId ?? "");
    const Reason = typeof req.body?.reason === "string" ? req.body.reason.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) : "";
    if (Reason.length < 3) {
        res.status(400).json({ error: { code: "ADMIN_KICK_REASON", message: "Give a reason of at least 3 characters; the player is shown it." } });
        return;
    }
    if (TargetUserId === Actor.userId) {
        res.status(409).json({ error: { code: "ADMIN_SELF_KICK", message: "You cannot kick yourself." } });
        return;
    }
    const Repos = GetRepositories();
    const Target = await Repos.launcherAccounts.findByUserId(TargetUserId);
    if (!Target) {
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Player not found." } });
        return;
    }
    const Kick = await KickFromGame(TargetUserId, OperatorKickMessage(Reason), Reason, false);
    const RequestId = crypto.randomUUID();
    await Repos.admin.appendAudit({
        id: crypto.randomUUID(),
        actorUserId: Actor.userId,
        targetUserId: TargetUserId,
        action: "player.kick",
        oldState: {},
        newState: { kicked: Kick },
        reason: Reason,
        ip: req.ip ?? "unknown",
        requestId: RequestId,
        createdAt: new Date().toISOString()
    });
    res.json({ kick: Kick, requestId: RequestId });
}

/** [2026-10-18] MYSTICPARADOX_TESTER_MAX_COUNT: the most accounts that may hold the tester role (default 100). */
export const DEFAULT_TESTER_MAX_COUNT = 100;
export function TesterMaxCount(environment: NodeJS.ProcessEnv = process.env): number {
    const Raw = Number((environment.MYSTICPARADOX_TESTER_MAX_COUNT ?? "").trim());
    return Number.isSafeInteger(Raw) && Raw >= 0 && Raw <= 10_000 && (environment.MYSTICPARADOX_TESTER_MAX_COUNT ?? "").trim() !== ""
        ? Raw : DEFAULT_TESTER_MAX_COUNT;
}

export async function UpdatePlayerRoles(req: Request, res: Response): Promise<void> {
    const Actor = (req as any).AdminAuth.account as LauncherAccountRecord;
    const TargetUserId = String(req.params.userId ?? "");
    const RequestedRoles = req.body?.roles;
    const Reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";

    if (!Array.isArray(RequestedRoles) || !RequestedRoles.every((Role) => typeof Role === "string")) {
        res.status(400).json({ error: { code: "ADMIN_VALIDATION", message: "roles must be an array of strings." } });
        return;
    }
    if (!RequestedRoles.every((Role) => ASSIGNABLE_ROLES.includes(Role))) {
        res.status(400).json({
            error: {
                code: "ADMIN_VALIDATION",
                message: `Only these roles can be toggled here: ${ASSIGNABLE_ROLES.join(", ")}.`
            }
        });
        return;
    }

    const Repos = GetRepositories();
    const Before = await Repos.launcherAccounts.findByUserId(TargetUserId);
    if (!Before) {
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Player not found." } });
        return;
    }

    const PreservedRoles = Before.roles.filter((Role) => !ASSIGNABLE_ROLES.includes(Role));
    const NextRoles = [...PreservedRoles, ...RequestedRoles];
    const Now = new Date().toISOString();

    // [2026-10-18] The number of testers is capped (TesterMaxCount): a new tester above it is refused. Removing a tester, or
    // keeping one, is never refused.
    if (!Before.roles.includes(TESTER_ROLE) && NextRoles.includes(TESTER_ROLE)) {
        const Testers = (await Repos.launcherAccounts.listForAdmin({ role: TESTER_ROLE, skip: 0, limit: 1 })).total;
        const Cap = TesterMaxCount();
        if (Testers >= Cap) {
            res.status(409).json({ error: { code: "TESTER_CAP_REACHED", message: `There are already ${Testers} testers (at most ${Cap}).`, max: Cap } });
            return;
        }
    }

    const After = await Repos.launcherAccounts.updateRoles(TargetUserId, NextRoles, {
        rolesUpdatedAt: Now,
        rolesUpdatedBy: Actor.userId
    });
    if (!After) {
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Player not found." } });
        return;
    }

    // A beta/dev exchange code must not survive removal of Tester during its 60-second lifetime.
    if (Before.roles.includes(TESTER_ROLE) && !After.roles.includes(TESTER_ROLE)) {
        await Repos.gameExchangeCodes.revokeUnusedForUser(TargetUserId);
    }

    const RequestId = crypto.randomUUID();
    await Repos.admin.appendAudit({
        id: crypto.randomUUID(),
        actorUserId: Actor.userId,
        targetUserId: TargetUserId,
        action: "player.roles.update",
        oldState: { roles: Before.roles },
        newState: { roles: After.roles },
        reason: Reason || undefined,
        ip: req.ip ?? "unknown",
        requestId: RequestId,
        createdAt: Now
    });
    res.json({ account: PublicAccount(After), requestId: RequestId });
}

export async function DeletePlayer(req: Request, res: Response): Promise<void> {
    const Actor = (req as any).AdminAuth.account as LauncherAccountRecord;
    const TargetUserId = String(req.params.userId ?? "");
    if (TargetUserId === Actor.userId) {
        res.status(409).json({ error: { code: "ADMIN_SELF_DELETE", message: "You cannot delete your own administrator account." } });
        return;
    }

    const Repos = GetRepositories();
    const Target = await Repos.launcherAccounts.findByUserId(TargetUserId);
    if (!Target) {
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Player not found." } });
        return;
    }

    const ExpectedConfirmation = `DELETE ${Target.displayName}`;
    const Confirmation = typeof req.body?.confirmation === "string" ? req.body.confirmation : "";
    const Reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";
    if (Confirmation !== ExpectedConfirmation) {
        res.status(400).json({
            error: {
                code: "ADMIN_DELETE_CONFIRMATION",
                message: `Type "${ExpectedConfirmation}" to confirm permanent deletion.`
            }
        });
        return;
    }
    if (Reason.length < 3) {
        res.status(400).json({ error: { code: "ADMIN_DELETE_REASON", message: "Provide a deletion reason for the audit log." } });
        return;
    }

    const RequestId = crypto.randomUUID();
    const Result = await Repos.admin.deletePlayerData(TargetUserId, {
        id: crypto.randomUUID(),
        actorUserId: Actor.userId,
        targetUserId: TargetUserId,
        action: "player.account.delete",
        oldState: {
            approvalStatus: EffectiveApprovalStatus(Target),
            status: Target.status,
            roles: Target.roles
        },
        newState: { deleted: true },
        reason: Reason,
        ip: req.ip ?? "unknown",
        requestId: RequestId,
        createdAt: new Date().toISOString()
    });

    res.json({ requestId: RequestId, ...Result });
}

export async function ListAudit(req: Request, res: Response): Promise<void> {
    const Page = Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1);
    const Limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit ?? "50"), 10) || 50));
    const Target = typeof req.query.targetUserId === "string" ? req.query.targetUserId : undefined;
    const Result = await GetRepositories().admin.listAudit(Target, (Page - 1) * Limit, Limit);
    res.json({ records: Result.records, total: Result.total, page: Page, limit: Limit });
}
