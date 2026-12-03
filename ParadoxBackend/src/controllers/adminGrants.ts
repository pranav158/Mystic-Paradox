/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import crypto from "node:crypto";
import { Request, Response } from "express";
import type { ClientSession } from "mongodb";
import { GetRepositories, GetUnitOfWork, LauncherAccountRecord } from "../persistence";
import { logger } from "../logger";
import { GetInventoryStoragePolicy } from "../inventoryStoragePolicy";
import { IsPlatinumCatalogId, SumPlatinum } from "../platinumWallet";
import { sessionRegistry } from "../realtime/SessionRegistry";
import { IsGameRecentlyActive } from "../activity/activityMonitor";
import { GetOperationsPolicy, SetGrantsStop } from "../services/operationsPolicy";
import { GrantError, OperatorGrantDeps, OperatorGrants } from "../services/operatorGrants";
import { InsufficientStackedItemError, RunInventoryTransaction } from "./inventory";
import { ConfirmPublicProgressionRank, GetTrackCurve, GrantProgressionXp, IsApprovedXpProgressionTrack, MAX_PROGRESSION_GRANT_AMOUNT, RankForProgress } from "./progression";
import { WeaponCurve, WeaponGrantDeps, WeaponGrants } from "../services/weaponGrants";
import { AETHERHEART_CATALOG_ID, InsufficientBalanceError, IsPrestigeSourceTrack } from "./wallet";

// [2026-10-18] The admin API of operator grants (services/operatorGrants.ts) and of the grant emergency stop:
//   POST  /admin/v1/players/:userId/grants/preview             { items: [{ catalogId, amount }], reason, allowOnline? }
//   POST  /admin/v1/grants/:previewId/apply                    applies a preview once (a repeat answers the first result)
//   POST  /admin/v1/players/:userId/grants/:grantId/revert     { reason }
//   GET   /admin/v1/operations/grants-stop                     { stopped, stoppedAt, stoppedBy, reason, version }
//   PATCH /admin/v1/operations/grants-stop                     { stopped, reason, expectedVersion? }
//   POST  /admin/v1/players/:userId/weapons/preview            { progressionId, mode: "max"|"level", level?, reason, allowOnline? }
//   POST  /admin/v1/weapons/:previewId/apply                   a weapon level up once (services/weaponGrants.ts; no undo)
// [2026-10-19] The Discord bot's account lookup (GET /admin/v1/players/resolve) is gone with the bot's grants.
// Every write is audited. Refusals answer { error: { code, message, ...numbers } }.

const ONLINE_WINDOW_MS = 60_000;
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The production reads and writes of the grant core. `grantsStopped` reads inside the write's session when it has one. */
export function ProductionGrantDeps(overrides: Partial<OperatorGrantDeps> & { grantsStoppedIn?: (session?: ClientSession) => Promise<boolean> } = {}): OperatorGrantDeps {
    const stoppedIn = overrides.grantsStoppedIn ?? (async (session?: ClientSession) => (await GetOperationsPolicy(session)).grantsStopped === true);
    return {
        nowMs: () => Date.now(),
        grantsStopped: () => stoppedIn(),
        findAccount: (userId) => GetRepositories().launcherAccounts.findByUserId(userId),
        findCharacterId: async (userId) => (await GetRepositories().characters.findManyByUserId(userId))[0]?.characterId,
        isOnline: (userId) => sessionRegistry.isOnline(userId) || IsGameRecentlyActive(userId, ONLINE_WINDOW_MS),
        storagePolicy: (catalogId) => GetInventoryStoragePolicy(catalogId),
        readBalances: async (userId, characterId, catalogIds) => {
            const Repos = GetRepositories();
            const Wallet = await Repos.wallets.findByUserId(userId);
            const Balances = Wallet?.balances ?? {};
            const Inventory = catalogIds.some((id) => !id.startsWith("CURRENCY_")) ? await Repos.inventories.findByCharacterId(characterId) : undefined;
            let Stacked: any[] = [];
            try {
                Stacked = Inventory ? JSON.parse(Inventory.stackedItems) : [];
            } catch {
                Stacked = [];
            }
            const Out = new Map<string, number>();
            for (const Id of catalogIds) {
                if (IsPlatinumCatalogId(Id)) Out.set(Id, SumPlatinum(Balances));
                else if (Id.startsWith("CURRENCY_")) Out.set(Id, Number(Balances[Id] ?? 0) || 0);
                else Out.set(Id, Number(Stacked.find((Item: any) => Item?.catalogId === Id)?.quantity ?? 0) || 0);
            }
            return Out;
        },
        transact: async ({ userId, characterId, transactionId, adds, removes, note, instanced }) => {
            try {
                const Result = await RunInventoryTransaction(userId, characterId, transactionId, instanced ?? [], adds, [], removes, [], {
                    ownershipAlreadyValidated: true,
                    // Same funding rule as the tester tool: a prestige-gated reward currency may be granted without banked prestige.
                    operatorTestFunding: true,
                    economy: { source: "OPERATOR" },
                    diagnosticLabel: "operator-grant",
                    // The stop is read again inside the write, so a grant can never land after the stop was turned on.
                    onGrant: async (_repos, session) => {
                        if (await stoppedIn(session)) throw new GrantError(423, "GRANTS_STOPPED", "Item grants are stopped by the emergency switch.");
                        return () => note;
                    },
                });
                if (Result === false) throw new GrantError(500, "GRANT_FAILED", "The grant could not be written.");
            } catch (error) {
                if (error instanceof GrantError) throw error;
                if (error instanceof InsufficientBalanceError || error instanceof InsufficientStackedItemError) {
                    throw new GrantError(409, "GRANT_NOT_HELD", "The player no longer holds what that grant added.");
                }
                logger.error(`[OperatorGrant] write failed transaction=${transactionId} user=${userId}: ${error instanceof Error ? error.message : String(error)}`);
                throw new GrantError(500, "GRANT_FAILED", "The grant could not be written.");
            }
        },
        findLedgerRow: async (userId, characterId, transactionId) =>
            (await GetRepositories().inventoryTransactions.findRecord(userId, characterId, transactionId)) as Record<string, any> | undefined,
        ...overrides,
    };
}

/** [2026-10-18] The production reads and writes of weapon levels: the tester tool's XP ledger and rank confirm. */
const PLAYER_LEVEL_TRACK = "ExperienceTrack_PlayerLevel";

export function ProductionWeaponDeps(overrides: Partial<WeaponGrantDeps> = {},
    grantOverrides: Parameters<typeof ProductionGrantDeps>[0] = {}): WeaponGrantDeps {
    // grantOverrides: the item-grant deps behind the reforge's Aetherheart transaction (tests replace the stop read inside it).
    const Base = ProductionGrantDeps(grantOverrides);
    const CurveOf = (progressionId: string): WeaponCurve | undefined => {
        const Curve = IsApprovedXpProgressionTrack(progressionId) ? GetTrackCurve(progressionId) : undefined;
        if (Curve === undefined) return undefined;
        return {
            maxRank: Curve.maxRank,
            xpForRank: (rank) => (Number.isInteger(rank) && rank >= 0 && rank <= Curve.maxRank ? Curve.cumulativeXpForRank.get(rank) ?? 0 : undefined),
            rankForXp: (xp) => RankForProgress(progressionId, xp) ?? 0,
        };
    };
    // [2026-10-20] The player level (the XP Slayer's Path counts): weapon raises add the same XP to it, as a hunt does.
    const PlayerCurve = CurveOf(PLAYER_LEVEL_TRACK);
    const Deps: WeaponGrantDeps = {
        nowMs: Base.nowMs, grantsStopped: Base.grantsStopped, findAccount: Base.findAccount,
        findCharacterId: Base.findCharacterId, isOnline: Base.isOnline,
        weaponCurve: CurveOf,
        ...(PlayerCurve !== undefined ? { playerLevel: { progressionId: PLAYER_LEVEL_TRACK, curve: PlayerCurve } } : {}),
        readProgress: async (userId, progressionId) => (await GetRepositories().progressionTracks.get(userId, progressionId))?.progress ?? 0,
        grantXp: async (userId, progressionId, amount, grantId) => {
            await GrantProgressionXp(userId, progressionId, amount, grantId, GetUnitOfWork(), undefined, "gameserver", "OPERATOR");
        },
        confirmRank: async (userId, progressionId, rank) => {
            const Result = await ConfirmPublicProgressionRank(userId, progressionId, rank);
            if (!Result.ok) throw new GrantError(500, "GRANT_FAILED", `The rank could not be confirmed (${Result.reason}).`);
        },
        maxXpGrant: MAX_PROGRESSION_GRANT_AMOUNT,
        // [2026-10-20] Lowering a weapon level: progress to the level's XP and both confirmed ranks at most the level, in one guarded
        // write (the row as read, no open reforge). The ledger's grants stay as they are.
        lowerLevel: async (userId, progressionId, expectedXp, xp, rank) => {
            const Tracks = GetRepositories().progressionTracks;
            const Row = await Tracks.get(userId, progressionId);
            if (Row === undefined || Row.progress !== expectedXp || Row.reforge?.status === "open") return false;
            const After = await Tracks.lowerTrack(userId, progressionId, Row.progress, Row.updateVersion, {
                progress: xp,
                confirmedFremiumRank: Math.min(Row.confirmedFremiumRank, rank),
                confirmedPremiumRank: Math.min(Row.confirmedPremiumRank, rank),
                updatedAt: new Date(Deps.nowMs()).toISOString(),
            });
            if (After !== undefined) {
                logger.info(`[OperatorGrant] weapon LOWER user=${userId} track=${progressionId} progress=${Row.progress}->${After.progress}`
                    + ` rank=${Row.confirmedFremiumRank}->${After.confirmedFremiumRank}`);
            }
            return After !== undefined;
        },
        // [2026-10-19] Reforge levels: the added levels are marked paid (prestigeClaimed, as a reforge's Heart claim does), then the
        // Hearts are one operator ledger transaction (funded like an operator grant, so they claim nothing more).
        reforge: {
            isTrack: (progressionId) => progressionId.startsWith("PrestigeTrack_Weapon_") && IsApprovedXpProgressionTrack(progressionId)
                && IsPrestigeSourceTrack(progressionId),
            settle: async ({ userId, progressionId, levels, hearts, transactionId }) => {
                let Paid = 0;
                for (let Attempt = 0; Attempt < 3 && Paid === 0; Attempt++) {
                    const Track = await GetRepositories().progressionTracks.get(userId, progressionId);
                    const ClaimedBefore = Track?.prestigeClaimed ?? 0;
                    const Take = Math.min(levels, Math.max(0, Math.floor(Track?.progress ?? 0) - ClaimedBefore));
                    if (Take <= 0) break;
                    if (await GetRepositories().progressionTracks.claimPrestigeLevels(userId, progressionId, ClaimedBefore, Take, ClaimedBefore + Take)) Paid = Take;
                }
                if (!hearts || Paid === 0) return { hearts: 0 };
                const CharacterId = await Deps.findCharacterId(userId);
                if (CharacterId === undefined) throw new GrantError(409, "TARGET_NO_CHARACTER", "That account has no character yet.");
                await Base.transact({ userId, characterId: CharacterId, transactionId, adds: [{ catalogId: AETHERHEART_CATALOG_ID, quantity: Paid }], removes: [],
                    note: { operatorReforgeHearts: { progressionId, levels: Paid } } });
                return { hearts: Paid };
            },
        },
        ...overrides,
    };
    return Deps;
}

let Weapons: WeaponGrants | undefined;
export function GetWeaponGrants(): WeaponGrants {
    Weapons ??= new WeaponGrants(ProductionWeaponDeps());
    return Weapons;
}

let Grants: OperatorGrants | undefined;
/** The process-wide grant core (previews live in memory for their 10 minutes). */
export function GetOperatorGrants(): OperatorGrants {
    Grants ??= new OperatorGrants(ProductionGrantDeps());
    return Grants;
}
/** Tests: another core in place of the production one (undefined restores it). */
export function UseOperatorGrantsForTest(grants: OperatorGrants | undefined): void {
    Grants = grants;
}

function Actor(req: Request): LauncherAccountRecord {
    return (req as any).AdminAuth.account as LauncherAccountRecord;
}

function Fail(res: Response, status: number, code: string, message: string, extra: Record<string, unknown> = {}): void {
    res.status(status).json({ error: { code, message, ...extra } });
}

function SendGrantError(res: Response, error: unknown, what: string): void {
    if (error instanceof GrantError) return Fail(res, error.status, error.code, error.message, error.extra);
    logger.error(`[OperatorGrant] ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    Fail(res, 500, "GRANT_FAILED", "The request could not be completed.");
}

async function Audit(req: Request, action: string, targetUserId: string | undefined, newState: unknown, reason?: string): Promise<string> {
    const RequestId = crypto.randomUUID();
    await GetRepositories().admin.appendAudit({
        id: crypto.randomUUID(),
        actorUserId: Actor(req).userId,
        ...(targetUserId !== undefined ? { targetUserId } : {}),
        action,
        newState,
        reason,
        ip: req.ip ?? "unknown",
        requestId: RequestId,
        createdAt: new Date().toISOString(),
    });
    return RequestId;
}

export async function PreviewGrant(req: Request, res: Response): Promise<void> {
    const UserId = String(req.params.userId ?? "");
    if (!USER_ID.test(UserId)) return Fail(res, 400, "GRANT_BAD_REQUEST", "That is not an account id.");
    try {
        const Preview = await GetOperatorGrants().preview({
            userId: UserId, items: req.body?.items, reason: req.body?.reason, actor: Actor(req).userId, allowOnline: req.body?.allowOnline === true,
        });
        res.json(Preview);
    } catch (error) {
        SendGrantError(res, error, "preview");
    }
}

/**
 * [2026-10-21] GET /admin/v1/players/:userId/balances?ids=A,B: the balances a grant would start from (wallet currencies, the Platinum
 * total for a Platinum bucket, item stacks), so the grant form can show them and a "set to" line is clear. Read-only, at most 30 ids.
 */
export async function GetPlayerBalances(req: Request, res: Response): Promise<void> {
    const UserId = String(req.params.userId ?? "");
    if (!USER_ID.test(UserId)) return Fail(res, 400, "GRANT_BAD_REQUEST", "That is not an account id.");
    const Ids = [...new Set(String(req.query.ids ?? "").split(",").map((id) => id.trim()).filter((id) => /^[A-Za-z0-9_]{1,128}$/.test(id)))];
    if (Ids.length === 0 || Ids.length > 30) return Fail(res, 400, "GRANT_BAD_REQUEST", "Send 1 to 30 item ids.");
    const Deps = ProductionGrantDeps();
    const CharacterId = await Deps.findCharacterId(UserId);
    if (CharacterId === undefined) return void res.json({ userId: UserId, hasCharacter: false, balances: {} });
    const Balances = await Deps.readBalances(UserId, CharacterId, Ids);
    res.json({ userId: UserId, hasCharacter: true, balances: Object.fromEntries(Balances) });
}

export async function ApplyGrant(req: Request, res: Response): Promise<void> {
    const PreviewId = String(req.params.previewId ?? "");
    if (!/^gp-[0-9a-f]{32}$/.test(PreviewId)) return Fail(res, 410, "PREVIEW_EXPIRED", "That preview is gone; preview again.");
    try {
        const Result = await GetOperatorGrants().apply({ previewId: PreviewId, actor: Actor(req).userId });
        // The audit names the grant once per apply call; a repeated call is visible as a second entry with the same grant id.
        const RequestId = await Audit(req, "player.grant", Result.userId, { grantId: Result.grantId, lines: Result.lines, warnings: Result.warnings },
            `grant ${Result.grantId}`);
        logger.info(`[OperatorGrant] applied grant=${Result.grantId} user=${Result.userId} actor=${Actor(req).userId} lines=${Result.lines.length}`);
        res.json({ ...Result, requestId: RequestId });
    } catch (error) {
        SendGrantError(res, error, "apply");
    }
}

export async function RevertGrant(req: Request, res: Response): Promise<void> {
    const UserId = String(req.params.userId ?? "");
    const GrantId = String(req.params.grantId ?? "");
    if (!USER_ID.test(UserId)) return Fail(res, 400, "GRANT_BAD_REQUEST", "That is not an account id.");
    try {
        const Result = await GetOperatorGrants().revert({ userId: UserId, grantId: GrantId, actor: Actor(req).userId, reason: req.body?.reason });
        const RequestId = await Audit(req, "player.grant.revert", UserId, { grantId: GrantId, lines: Result.lines },
            typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : undefined);
        logger.info(`[OperatorGrant] reverted grant=${GrantId} user=${UserId} actor=${Actor(req).userId}`);
        res.json({ ...Result, requestId: RequestId });
    } catch (error) {
        SendGrantError(res, error, "revert");
    }
}

function StopView(policy: Awaited<ReturnType<typeof GetOperationsPolicy>>) {
    return {
        stopped: policy.grantsStopped === true,
        stoppedAt: policy.grantsStoppedAt ?? null,
        stoppedBy: policy.grantsStoppedBy ?? null,
        reason: policy.grantsStopReason ?? null,
        version: policy.version,
    };
}

export async function GetGrantsStop(_req: Request, res: Response): Promise<void> {
    res.json(StopView(await GetOperationsPolicy()));
}

/**
 * PATCH /admin/v1/operations/grants-stop. Without expectedVersion the current version is used (a stop must always go through): the
 * write is retried a few times when another policy edit lands in between. Turning the stop on when it is on already changes nothing.
 */
export async function UpdateGrantsStop(req: Request, res: Response): Promise<void> {
    const Stopped = req.body?.stopped;
    const Reason = typeof req.body?.reason === "string" ? req.body.reason.replace(/[\r\n\t]/g, " ").trim().slice(0, 500) : "";
    const Expected = req.body?.expectedVersion;
    if (typeof Stopped !== "boolean" || Reason.length < 3 || (Expected !== undefined && (!Number.isSafeInteger(Expected) || Expected < 0))) {
        return Fail(res, 400, "GRANT_BAD_REQUEST", "Send stopped (true or false) and a reason of at least 3 characters.");
    }
    const ActorId = Actor(req).userId;
    for (let Attempt = 0; Attempt < 4; Attempt++) {
        const Outcome = await GetUnitOfWork().withTransaction(async (_repos, session) => {
            const Before = await GetOperationsPolicy(session);
            if (Expected !== undefined && Before.version !== Expected) return { kind: "CONFLICT" as const, before: Before };
            if ((Before.grantsStopped === true) === Stopped) return { kind: "UNCHANGED" as const, before: Before };
            const After = await SetGrantsStop(Stopped, ActorId, Reason, Before.version, session);
            return After === undefined ? { kind: "RACED" as const, before: Before } : { kind: "UPDATED" as const, before: Before, after: After };
        });
        if (Outcome.kind === "CONFLICT") {
            return Fail(res, 409, "ADMIN_POLICY_CONFLICT", "The operations policy changed. Refresh it before trying again.");
        }
        if (Outcome.kind === "RACED") continue;
        if (Outcome.kind === "UNCHANGED") return void res.json({ ...StopView(Outcome.before), changed: false });
        const RequestId = await Audit(req, Stopped ? "operations.grants_stop.activate" : "operations.grants_stop.clear", undefined,
            { grantsStopped: Stopped }, Reason);
        logger.warn(`[OperatorGrant] grant stop ${Stopped ? "ON" : "OFF"} actor=${ActorId}`);
        return void res.json({ ...StopView(Outcome.after), changed: true, requestId: RequestId });
    }
    Fail(res, 409, "ADMIN_POLICY_CONFLICT", "The operations policy kept changing; try again.");
}

export async function PreviewWeapon(req: Request, res: Response): Promise<void> {
    const UserId = String(req.params.userId ?? "");
    if (!USER_ID.test(UserId)) return Fail(res, 400, "GRANT_BAD_REQUEST", "That is not an account id.");
    try {
        res.json(await GetWeaponGrants().preview({
            userId: UserId, progressionId: req.body?.progressionId, mode: req.body?.mode, level: req.body?.level, reason: req.body?.reason,
            actor: Actor(req).userId, allowOnline: req.body?.allowOnline === true, kind: req.body?.kind, aetherhearts: req.body?.aetherhearts,
            amount: req.body?.amount, playerXp: req.body?.playerXp,
        }));
    } catch (error) {
        SendGrantError(res, error, "weapon preview");
    }
}

export async function ApplyWeapon(req: Request, res: Response): Promise<void> {
    const PreviewId = String(req.params.previewId ?? "");
    if (!/^wp-[0-9a-f]{32}$/.test(PreviewId)) return Fail(res, 410, "PREVIEW_EXPIRED", "That preview is gone; preview again.");
    try {
        const Result = await GetWeaponGrants().apply({ previewId: PreviewId, actor: Actor(req).userId });
        const Reforge = Result.kind === "reforge";
        const Action = Reforge ? "player.weapon_reforge" : Result.kind === "player" ? "player.level_xp" : "player.weapon_level";
        const RequestId = await Audit(req, Action, Result.userId,
            { grantId: Result.grantId, progressionId: Result.progressionId, before: Result.before, after: Result.after,
                ...(Reforge ? { aetherhearts: Result.aetherhearts ?? 0 } : {}), ...(Result.playerXp !== undefined ? { playerXp: Result.playerXp } : {}) },
            `weapon ${Result.grantId}`);
        logger.info(`[OperatorGrant] ${Result.kind === "player" ? "player level xp" : `weapon ${Reforge ? "reforge" : "level"}`} grant=${Result.grantId}`
            + ` user=${Result.userId} track=${Result.progressionId} level=${Result.before.level}->${Result.after.level}`
            + `${Reforge ? ` hearts=${Result.aetherhearts ?? 0}` : ""}${Result.playerXp !== undefined ? ` playerXp=+${Result.playerXp.amount}` : ""}`
            + ` actor=${Actor(req).userId}`);
        res.json({ ...Result, requestId: RequestId });
    } catch (error) {
        SendGrantError(res, error, "weapon apply");
    }
}
