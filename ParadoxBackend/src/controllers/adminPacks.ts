/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import crypto from "node:crypto";
import { Request, Response } from "express";
import { DayOf } from "../activity/activityRules";
import { IsGameRecentlyActive } from "../activity/activityMonitor";
import { GetInventoryStoragePolicy } from "../inventoryStoragePolicy";
import { logger } from "../logger";
import { GetRepositories, GetUnitOfWork, LauncherAccountRecord, ReadPersistenceProvider } from "../persistence";
import type { PackDeliveryFilter, PackDeliverySource, PackDeliveryStatus } from "../persistence/contracts/PackDeliveryRepository";
import { sessionRegistry } from "../realtime/SessionRegistry";
import { CheckCompensationTiers, CheckGrantPacks, CheckPackKits, CheckStarterPack, GrantPack, KitsStopped, PackDeliveries, PackDeliveryDeps, PackDeliveryError } from "../services/grantPacks";
import { GetOperationsPolicy, OperationsPolicy, SetGrantPackSettings } from "../services/operationsPolicy";
import { SearchGearSets, GearItemOf } from "../services/gearCatalog";
import { HasCharacterMap } from "./admin";
import { ProductionGrantDeps } from "./adminGrants";
import { GenerateStarterInstanceId } from "./starterManifest";

// [2026-10-27] Item packs (services/grantPacks.ts):
//   GET  /admin/v1/packs                                   the packs, the starter pack, the compensation tiers, delivery counts
//   PUT  /admin/v1/packs                                   { grantPacks, starterPack, compensationTiers, expectedVersion, reason }
//   GET  /admin/v1/pack-deliveries?userId=&status=&source=&runId=&before=&limit=
//   POST /admin/v1/players/:userId/packs                   { packId } or { name, lines }, reason: queued, given now when it can be
//   POST /admin/v1/packs/:packId/give                      { userIds } or { everyone: true } or { playtime: { minHours, maxHours? } }, giveId,
//                                                          reason: one pack for many
//   GET  /admin/v1/packs/playtime?minHours=&maxHours=      [2026-10-30] who a give by playtime reaches
//   POST /admin/v1/pack-deliveries/:deliveryId/retry       gives a pending or failed delivery now
//   POST /admin/v1/pack-deliveries/:deliveryId/cancel      { reason }
// Every write is audited.

const ONLINE_WINDOW_MS = 5 * 60_000;
const ACCOUNT_SCAN_MAX = 10_000;
const DELIVERY_LIMIT_MAX = 200;

function ProductionPackDeps(): PackDeliveryDeps {
    const Grant = ProductionGrantDeps();
    return {
        repo: () => GetRepositories().packDeliveries,
        nowMs: () => Date.now(),
        packsInForce: async () => {
            const Policy = await GetOperationsPolicy();
            return { packs: Policy.grantPacks ?? [], ...(Policy.starterPack !== undefined ? { starter: Policy.starterPack } : {}),
                ...(Policy.freshStartRunId !== undefined ? { freshStartRunId: Policy.freshStartRunId } : {}),
                ...(Policy.packKits !== undefined ? { kits: Policy.packKits } : {}) };
        },
        grantsStopped: Grant.grantsStopped,
        findAccount: Grant.findAccount,
        findCharacterId: Grant.findCharacterId,
        storagePolicy: (catalogId) => GetInventoryStoragePolicy(catalogId),
        gearItem: (catalogId) => GearItemOf(catalogId),
        ownedInstanced: async (_userId, characterId) => {
            const Inventory = await GetRepositories().inventories.findByCharacterId(characterId);
            let Items: any[] = [];
            try {
                Items = Inventory ? JSON.parse(Inventory.instancedItems) : [];
            } catch {
                Items = [];
            }
            return new Set((Array.isArray(Items) ? Items : []).map((item) => String(item?.catalogId ?? "")).filter(Boolean));
        },
        newInstanceId: () => GenerateStarterInstanceId(),
        readBalances: Grant.readBalances,
        transact: Grant.transact,
        findLedgerRow: Grant.findLedgerRow,
    };
}

let Deliveries: PackDeliveries | undefined;
/** The process-wide pack deliveries (its in-flight set lives in memory). */
export function GetPackDeliveries(): PackDeliveries {
    Deliveries ??= new PackDeliveries(ProductionPackDeps());
    return Deliveries;
}
/** Tests: another instance in place of the production one (undefined restores it). */
export function UsePackDeliveriesForTest(instance: PackDeliveries | undefined): void {
    Deliveries = instance;
}

/** Whether the player is in the game now (a pack for them waits for the next Play). Also the Trials title awards' check. */
export function IsPackTargetOnline(userId: string): boolean {
    return IsOnline(userId);
}

function IsOnline(userId: string): boolean {
    return sessionRegistry.isOnline(userId) || IsGameRecentlyActive(userId, ONLINE_WINDOW_MS);
}

/** Playtime minutes per account: the daily activity rows summed (they reach back as far as the activity is kept). */
async function PlaytimeMinutesByAccount(userIds?: ReadonlySet<string>): Promise<Map<string, number>> {
    const Out = new Map<string, number>();
    for (const Row of await GetRepositories().activity.findDailyRowsInRange("2000-01-01", DayOf(Date.now()), 500_000)) {
        const UserId = String(Row.userId ?? "");
        if (UserId === "" || (userIds !== undefined && !userIds.has(UserId))) continue;
        Out.set(UserId, (Out.get(UserId) ?? 0) + (Number(Row.playtimeMinutes) || 0));
    }
    return Out;
}

/**
 * [2026-10-30] The playtime range of a give: at least minHours, below maxHours when given
 * (0-10000 hours). Undefined when the body names none; an error when it names a bad one.
 */
export function PlaytimeRangeOf(raw: unknown): { minHours: number; maxHours?: number } | undefined {
    if (raw === undefined || raw === null) return undefined;
    const Min = (raw as { minHours?: unknown }).minHours;
    const Max = (raw as { maxHours?: unknown }).maxHours;
    const Hours = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10_000;
    if (!Hours(Min) || (Max !== undefined && Max !== null && (!Hours(Max) || (Max as number) <= (Min as number)))) {
        throw new PackDeliveryError(400, "ADMIN_VALIDATION", "Playtime: at least 0 to 10000 hours, and an upper limit above it if any.");
    }
    return { minHours: Min as number, ...(Max !== undefined && Max !== null ? { maxHours: Max as number } : {}) };
}

/** [2026-10-30] The active accounts whose playtime is inside the range, most played first. */
async function PlaytimeTargets(range: { minHours: number; maxHours?: number }): Promise<Array<{ userId: string; displayName: string; hours: number }>> {
    const Accounts = (await ListAllAccounts()).filter((account) => account.status === "active");
    const Minutes = await PlaytimeMinutesByAccount(new Set(Accounts.map((account) => account.userId)));
    return Accounts
        .map((account) => ({ userId: account.userId, displayName: account.displayName, hours: Math.round(((Minutes.get(account.userId) ?? 0) / 60) * 10) / 10 }))
        .filter((account) => account.hours >= range.minHours && (range.maxHours === undefined || account.hours < range.maxHours))
        .sort((a, b) => b.hours - a.hours || a.displayName.localeCompare(b.displayName));
}

/** GET /admin/v1/packs/playtime?minHours=&maxHours= : who a give by playtime reaches (a preview; nothing is given). */
export async function PlaytimePreviewRoute(req: Request, res: Response): Promise<void> {
    try {
        const Number_ = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? Number(value) : undefined);
        const Range = PlaytimeRangeOf({ minHours: Number_(req.query.minHours), maxHours: Number_(req.query.maxHours) });
        if (Range === undefined) throw new PackDeliveryError(400, "ADMIN_VALIDATION", "Send minHours.");
        const Accounts = await PlaytimeTargets(Range);
        res.json({ ...Range, total: Accounts.length, accounts: Accounts.slice(0, 500) });
    } catch (error) {
        SendError(res, error, "playtime");
    }
}

/** Every account, up to ACCOUNT_SCAN_MAX (the fresh start's list and a pack given to everyone). */
async function ListAllAccounts(): Promise<LauncherAccountRecord[]> {
    const Out: LauncherAccountRecord[] = [];
    for (let Skip = 0; Skip < ACCOUNT_SCAN_MAX; Skip += 500) {
        const Page = await GetRepositories().launcherAccounts.listForAdmin({ skip: Skip, limit: 500 });
        Out.push(...Page.accounts);
        if (Page.accounts.length < 500 || Out.length >= Page.total) break;
    }
    return Out;
}

function Actor(req: Request): LauncherAccountRecord {
    return (req as any).AdminAuth.account as LauncherAccountRecord;
}

function ReasonOf(req: Request, min = 8): string {
    const Reason = typeof req.body?.reason === "string" ? req.body.reason.replace(/[\r\n\t]/g, " ").trim().slice(0, 500) : "";
    if (Reason.length < min) throw new PackDeliveryError(400, "ADMIN_VALIDATION", `Give a reason of at least ${min} characters.`);
    return Reason;
}

function SendError(res: Response, error: unknown, what: string): void {
    if (error instanceof PackDeliveryError) {
        res.status(error.status).json({ error: { code: error.code, message: error.message } });
        return;
    }
    logger.error(`[Packs] ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    res.status(500).json({ error: { code: "PACKS_FAILED", message: "The request could not be completed." } });
}

async function Audit(req: Request, action: string, newState: unknown, reason: string, targetUserId?: string): Promise<string> {
    const RequestId = crypto.randomUUID();
    await GetRepositories().admin.appendAudit({ id: crypto.randomUUID(), actorUserId: Actor(req).userId, ...(targetUserId !== undefined ? { targetUserId } : {}),
        action, newState, reason, ip: req.ip ?? "unknown", requestId: RequestId, createdAt: new Date().toISOString() });
    return RequestId;
}

/**
 * [2026-10-31] What this backend's packs can do, for a manager that also talks to older backends: testerKit (starterPack.testerPackId
 * is kept), give (POST /packs/:packId/give, by playtime too), giveNow (a give pays every account out of the game at once), starterAfterWipe
 * (a wiped account's new character gets the starter or testers' kit again).
 */
export const PACK_FEATURES = ["testerKit", "give", "giveNow", "starterAfterWipe", "kits"] as const;

function PacksView(policy: OperationsPolicy, counts?: Record<PackDeliveryStatus, number>) {
    return {
        features: [...PACK_FEATURES],
        grantPacks: policy.grantPacks ?? [],
        starterPack: policy.starterPack ?? { enabled: false },
        compensationTiers: policy.compensationTiers ?? [],
        // [2026-11-01] One-time kits (feature "kits").
        packKits: policy.packKits ?? [],
        freshStartAt: policy.freshStartAt ?? null,
        version: policy.version,
        updatedAt: policy.grantPacksUpdatedAt ?? null,
        updatedBy: policy.grantPacksUpdatedBy ?? null,
        ...(counts !== undefined ? { deliveryCounts: counts } : {}),
    };
}

export async function GetPacksRoute(_req: Request, res: Response): Promise<void> {
    try {
        res.json(PacksView(await GetOperationsPolicy(), await GetRepositories().packDeliveries.counts()));
    } catch (error) {
        SendError(res, error, "read");
    }
}

export async function UpdatePacksRoute(req: Request, res: Response): Promise<void> {
    const ExpectedVersion = Number(req.body?.expectedVersion);
    const Packs = CheckGrantPacks(req.body?.grantPacks ?? [], (catalogId) => GetInventoryStoragePolicy(catalogId), GearItemOf);
    const Starter = Packs.ok ? CheckStarterPack(req.body?.starterPack ?? { enabled: false }, Packs.value) : Packs;
    const Tiers = Packs.ok ? CheckCompensationTiers(req.body?.compensationTiers ?? [], Packs.value) : Packs;
    // [2026-11-01] The kits: absent from an older manager's save, so the stored ones are kept (checked against the new pack list below).
    const KitsSent = req.body?.packKits !== undefined;
    const Kits = Packs.ok && KitsSent ? CheckPackKits(req.body.packKits, Packs.value) : Packs;
    const Reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";
    if (!Packs.ok || !Starter.ok || !Tiers.ok || !Kits.ok || !Number.isSafeInteger(ExpectedVersion) || ExpectedVersion < 0 || Reason.length < 8) {
        const Problem = !Packs.ok ? Packs.error : !Starter.ok ? Starter.error : !Tiers.ok ? Tiers.error : !Kits.ok ? Kits.error
            : "Send expectedVersion and a reason of at least 8 characters.";
        res.status(400).json({ error: { code: "ADMIN_VALIDATION", message: Problem } });
        return;
    }
    const Settings: { grantPacks: GrantPack[]; starterPack: any; compensationTiers: any; packKits?: any } = { grantPacks: Packs.value,
        starterPack: (Starter as { value: any }).value, compensationTiers: (Tiers as { value: any }).value,
        ...(KitsSent ? { packKits: (Kits as { value: any }).value } : {}) };
    const RequestId = crypto.randomUUID();
    const Outcome = await GetUnitOfWork().withTransaction(async (repos, session) => {
        const Before = await GetOperationsPolicy(session);
        if (Before.version !== ExpectedVersion) return { kind: "CONFLICT" as const, before: Before };
        // A save that leaves the kits out keeps them, but not one naming a pack this save deletes.
        if (!KitsSent && Before.packKits !== undefined) {
            const Kept = CheckPackKits(Before.packKits, Settings.grantPacks);
            if (!Kept.ok) return { kind: "KITS" as const, error: Kept.error };
        }
        const After = await SetGrantPackSettings(Settings, Actor(req).userId, ExpectedVersion, session);
        if (After === undefined) return { kind: "CONFLICT" as const, before: Before };
        await repos.admin.appendAudit({ id: crypto.randomUUID(), actorUserId: Actor(req).userId, action: "operations.packs.update",
            oldState: { grantPacks: Before.grantPacks ?? [], starterPack: Before.starterPack ?? null, compensationTiers: Before.compensationTiers ?? [],
                packKits: Before.packKits ?? [] },
            newState: Settings, reason: Reason, ip: req.ip ?? "unknown", requestId: RequestId, createdAt: new Date().toISOString() }, session);
        return { kind: "UPDATED" as const, after: After, stopped: KitsSent ? KitsStopped(Before.packKits ?? [], Settings.packKits ?? []) : [] };
    });
    if (Outcome.kind === "KITS") {
        res.status(400).json({ error: { code: "ADMIN_VALIDATION", message: `${Outcome.error} Change or delete the kit first.` } });
        return;
    }
    if (Outcome.kind === "CONFLICT") {
        res.status(409).json({ error: { code: "ADMIN_POLICY_CONFLICT", message: "The packs changed meanwhile. Read them again and retry." }, ...PacksView(Outcome.before) });
        return;
    }
    logger.info(`[Packs] packs saved by ${Actor(req).userId}: ${Settings.grantPacks.length} pack(s), starter ${Settings.starterPack.enabled ? `on (${Settings.starterPack.packId})` : "off"}`
        + (KitsSent ? `, kits on: ${(Settings.packKits as any[]).filter((kit) => kit.enabled).map((kit) => kit.id).join(", ") || "none"}` : ""));
    // [2026-11-01] A kit switched off or deleted: what still waits is cancelled (the given ones stay given).
    for (const kitId of Outcome.stopped) {
        const Cancelled = await GetPackDeliveries().cancelKit(kitId, `${Actor(req).userId} (kit off)`);
        logger.info(`[Packs] kit ${kitId} off: ${Cancelled} waiting delivery(ies) cancelled`);
    }
    res.json({ ...PacksView(Outcome.after, await GetRepositories().packDeliveries.counts()), requestId: RequestId });
}

const STATUSES: readonly PackDeliveryStatus[] = ["pending", "granted", "failed", "cancelled"];
const SOURCES: readonly PackDeliverySource[] = ["starter", "compensation", "staff", "kit"];

export async function ListPackDeliveriesRoute(req: Request, res: Response): Promise<void> {
    const Query = req.query ?? {};
    const Limit = Math.min(DELIVERY_LIMIT_MAX, Math.max(1, Number.parseInt(String(Query.limit ?? "50"), 10) || 50));
    const Filter: PackDeliveryFilter = { limit: Limit };
    if (typeof Query.userId === "string" && Query.userId !== "") Filter.userId = Query.userId.slice(0, 64);
    if (STATUSES.includes(Query.status as PackDeliveryStatus)) Filter.status = Query.status as PackDeliveryStatus;
    if (SOURCES.includes(Query.source as PackDeliverySource)) Filter.source = Query.source as PackDeliverySource;
    if (typeof Query.runId === "string" && Query.runId !== "") Filter.runId = Query.runId.slice(0, 64);
    if (typeof Query.before === "string" && Number.isFinite(Date.parse(Query.before))) Filter.before = Query.before;
    try {
        res.json({ deliveries: await GetRepositories().packDeliveries.list(Filter), counts: await GetRepositories().packDeliveries.counts() });
    } catch (error) {
        SendError(res, error, "list");
    }
}

/** Queues a pack (or the staff member's own lines) for one player; given at once when the player has a character and is not in game. */
export async function QueuePlayerPackRoute(req: Request, res: Response): Promise<void> {
    try {
        const UserId = String(req.params.userId ?? "");
        const Reason = ReasonOf(req, 3);
        const Account = await GetRepositories().launcherAccounts.findByUserId(UserId);
        if (Account === undefined) throw new PackDeliveryError(404, "TARGET_NOT_FOUND", "No such account.");
        let Pack: GrantPack | undefined;
        let Lines: GrantPack["lines"] | undefined;
        let Name: string | undefined;
        if (typeof req.body?.packId === "string") {
            Pack = ((await GetOperationsPolicy()).grantPacks ?? []).find((pack) => pack.id === req.body.packId);
            if (Pack === undefined) throw new PackDeliveryError(404, "PACK_NOT_FOUND", "No pack with that id.");
        } else {
            const Name0 = typeof req.body?.name === "string" && req.body.name.trim() !== "" ? req.body.name : "Staff grant";
            const Checked = CheckGrantPacks([{ id: "pack-custom", name: Name0, lines: req.body?.lines }], (catalogId) => GetInventoryStoragePolicy(catalogId), GearItemOf);
            if (!Checked.ok) throw new PackDeliveryError(400, "ADMIN_VALIDATION", Checked.error);
            Lines = Checked.value[0].lines;
            Name = Checked.value[0].name;
        }
        const Deliveries = GetPackDeliveries();
        const { delivery } = await Deliveries.queue({ userId: UserId, source: "staff", ...(Pack !== undefined ? { pack: Pack } : { lines: Lines, name: Name }),
            reason: Reason, actor: Actor(req).userId });
        // [2026-10-27] Given now only while the player is out of the game; otherwise at the next Play (or the first character).
        const After = IsOnline(UserId) ? delivery : ((await Deliveries.deliverPendingFor(UserId)).find((entry) => entry.deliveryId === delivery.deliveryId) ?? delivery);
        const RequestId = await Audit(req, "player.packs.queue", After, Reason, UserId);
        res.json({ delivery: After, online: IsOnline(UserId), requestId: RequestId });
    } catch (error) {
        SendError(res, error, "queue");
    }
}

const GIVE_PLAYERS_MAX = 100;
const GIVE_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
/** [2026-10-31] How long a give pays during its request; the rest out of the game is paid right after the answer. */
const GIVE_BUDGET_MS = 8_000;

/**
 * [2026-10-28] A saved pack for several chosen players ({ userIds }, up to 100) or for every
 * active account ({ everyone: true }), with a reason and the page's giveId. A repeated request with the same giveId queues nothing twice
 * (services/grantPacks.ts giveToMany). One audit row for the whole give.
 * [2026-10-31] The same rule for every kind: an account out of the
 * game with a character is paid at once (past GIVE_BUDGET_MS right after the answer); one in a game at its next Play; one without a
 * character at its first sign-in.
 */
export async function GivePackRoute(req: Request, res: Response): Promise<void> {
    try {
        const PackId = String(req.params.packId ?? "");
        const Reason = ReasonOf(req);
        const GiveId = typeof req.body?.giveId === "string" && GIVE_ID_PATTERN.test(req.body.giveId) ? req.body.giveId : undefined;
        if (GiveId === undefined) throw new PackDeliveryError(400, "ADMIN_VALIDATION", "Send a giveId (8-64 letters, digits or dashes).");
        const Pack = ((await GetOperationsPolicy()).grantPacks ?? []).find((pack) => pack.id === PackId);
        if (Pack === undefined) throw new PackDeliveryError(404, "PACK_NOT_FOUND", "No saved pack with that id: save the packs first.");
        const Everyone = req.body?.everyone === true;
        // [2026-10-30] Every active account with at least minHours of play (below maxHours).
        const Playtime = Everyone ? undefined : PlaytimeRangeOf(req.body?.playtime);
        let Targets: string[];
        if (Playtime !== undefined) {
            Targets = (await PlaytimeTargets(Playtime)).map((account) => account.userId);
            if (Targets.length === 0) throw new PackDeliveryError(400, "NO_TARGETS", "No account has that much playtime.");
        } else if (Everyone) {
            Targets = (await ListAllAccounts()).filter((account) => account.status === "active").map((account) => account.userId);
        } else {
            const Ids = Array.isArray(req.body?.userIds)
                ? [...new Set((req.body.userIds as unknown[]).filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64))]
                : [];
            if (Ids.length === 0 || Ids.length > GIVE_PLAYERS_MAX) {
                throw new PackDeliveryError(400, "ADMIN_VALIDATION", `Choose 1 to ${GIVE_PLAYERS_MAX} players, or everyone.`);
            }
            for (const UserId of Ids) {
                if ((await GetRepositories().launcherAccounts.findByUserId(UserId)) === undefined) {
                    throw new PackDeliveryError(404, "TARGET_NOT_FOUND", `No account ${UserId}.`);
                }
            }
            Targets = Ids;
        }
        const Summary = await GetPackDeliveries().giveToMany({ pack: Pack, userIds: Targets, giveId: GiveId, reason: Reason, actor: Actor(req).userId,
            payNow: (userId) => !IsOnline(userId), budgetMs: GIVE_BUDGET_MS });
        const RequestId = await Audit(req, "packs.give", { packId: Pack.id, packName: Pack.name, everyone: Everyone, ...(Playtime ? { playtime: Playtime } : {}),
            giveId: GiveId, ...Summary }, Reason);
        const Who = Everyone ? "everyone" : Playtime ? `playtime ${Playtime.minHours} h+${Playtime.maxHours !== undefined ? ` below ${Playtime.maxHours} h` : ""}` : "chosen players";
        logger.info(`[Packs] "${Pack.name}" given by ${Actor(req).userId} to ${Who}: ${Summary.accounts} account(s), ` +
            `${Summary.queued} queued, ${Summary.alreadyQueued} already queued, ${Summary.granted} given, ${Summary.givingNow} being given, ` +
            `${Summary.pending} waiting, ${Summary.failed} failed`);
        res.json({ giveId: GiveId, packId: Pack.id, packName: Pack.name, everyone: Everyone, ...(Playtime ? { playtime: Playtime } : {}), ...Summary, requestId: RequestId });
    } catch (error) {
        SendError(res, error, "give");
    }
}

export async function RetryPackDeliveryRoute(req: Request, res: Response): Promise<void> {
    try {
        const After = await GetPackDeliveries().retry(String(req.params.deliveryId ?? ""));
        const RequestId = await Audit(req, "player.packs.retry", After, "retry", After.userId);
        res.json({ delivery: After, requestId: RequestId });
    } catch (error) {
        SendError(res, error, "retry");
    }
}

export async function CancelPackDeliveryRoute(req: Request, res: Response): Promise<void> {
    try {
        const Reason = ReasonOf(req, 3);
        const After = await GetPackDeliveries().cancel(String(req.params.deliveryId ?? ""), Actor(req).userId);
        const RequestId = await Audit(req, "player.packs.cancel", After, Reason, After.userId);
        res.json({ delivery: After, requestId: RequestId });
    } catch (error) {
        SendError(res, error, "cancel");
    }
}

/** [2026-10-27] GET /admin/v1/gear?q= : gear sets. */
export async function SearchGearRoute(req: Request, res: Response): Promise<void> {
    const Query = typeof req.query?.q === "string" ? req.query.q.slice(0, 64) : "";
    res.json({ query: Query, sets: SearchGearSets(Query) });
}

