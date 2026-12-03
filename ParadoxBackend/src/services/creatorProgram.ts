/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import crypto from "node:crypto";
import type { InventoryStoragePolicyEntry } from "../inventoryStoragePolicy";
import { logger } from "../logger";
import type { CreatorClaimFilter, CreatorProgramRepository } from "../persistence/contracts/CreatorProgramRepository";
import type { LauncherAccountRecord } from "../persistence/contracts/LauncherAccountRepository";
import type {
    CreatorClaimKind,
    CreatorClaimRecord,
    CreatorClaimStatus,
    CreatorCodeRecord,
    CreatorKitLine,
    CreatorMilestone,
    CreatorProgramSettingsRecord,
    CreatorRecord,
    CreatorRewardKitRecord,
    CreatorSupporterRecord
} from "../persistence/mapping/domainTypes";
import { IsAccountEligible } from "../security/accountEligibility";
import { IsPlatinumCatalogId, PLATINUM_AGGREGATE_ID } from "../platinumWallet";
import { GRANT_BALANCE_CEILING, GrantError, MAX_GRANT_LINE_AMOUNT } from "./operatorGrants";

// [2026-10-24] Support a Creator. The game's General Store has a "support a creator" screen (USupportCreatorScreen): the
// player types a creator's code, the game POSTs it to the store's /creator route and later GETs the creator back (routes/store.ts).
// This module is everything behind those two routes and the manager's Creators page:
//   - reward kits (currencies and stackable items with amounts), made on the dashboard and linked to creators and codes;
//   - creators (a name, optionally their own account) and the codes players type (a creator may have several);
//   - whom each player supports: it lasts until the player enters another code;
//   - rewards: the player's supporter kit (once per account, or once per creator), and for the creator's account a kit per new
//     supporter and a kit at each supporter milestone. Each reward is a claim whose id is also the inventory transaction id, so a kit
//     is written once at most; a claim the recipient cannot take yet (no character, the grant stop on) waits as "pending" and is
//     tried again when that player next opens the game, or from the dashboard.
// Kits are checked against the storage policy when they are saved and again when they are paid (the game's ceilings).

export const CREATOR_KIT_MAX_LINES = 20;
export const CREATOR_MAX_MILESTONES = 20;
export const CREATOR_MAX_CLAIMS_LIST = 200;
/** A player may try this many codes in CREATOR_ATTEMPT_WINDOW_MS. */
export const CREATOR_ATTEMPTS = 10;
export const CREATOR_ATTEMPT_WINDOW_MS = 10 * 60_000;
const CODE_TEXT = /^[A-Za-z0-9_.-]{2,32}$/;
const CATALOG_ID = /^[A-Za-z0-9_]{1,128}$/;
const KIT_ID = /^kit-[0-9a-f]{12}$/;
const CREATOR_ID = /^cr-[0-9a-f]{12}$/;
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const DEFAULT_CREATOR_SETTINGS: Readonly<CreatorProgramSettingsRecord> = { enabled: true, supporterRewardScope: "account", version: 0 };

export type CreatorErrorCode =
    | "CREATOR_BAD_REQUEST" | "CREATOR_NOT_FOUND" | "KIT_NOT_FOUND" | "KIT_ARCHIVED" | "CODE_NOT_FOUND" | "CODE_TAKEN"
    | "ACCOUNT_NOT_FOUND" | "ITEM_UNKNOWN" | "ITEM_NOT_ALLOWED" | "VERSION_CONFLICT" | "CLAIM_NOT_FOUND" | "CLAIM_NOT_RETRYABLE"
    | "CODE_IN_USE" | "CREATOR_HAS_CODES" | "CREATOR_IN_USE";

/** A refusal of a dashboard request, with its HTTP status. */
export class CreatorProgramError extends Error {
    constructor(readonly status: number, readonly code: CreatorErrorCode, message: string) {
        super(message);
        this.name = "CreatorProgramError";
    }
}

/** Why the game's POST /creator did not set the creator. Only "notfound" has its own text in the game ("Creator not found..."). */
export type SetCreatorRefusal = "notfound" | "disabled" | "self" | "ratelimited" | "failed";
export type SetCreatorResult = { success: true; code: string; creatorId: string; changed: boolean } | { success: false; reason: SetCreatorRefusal };

export interface CreatorProgramDeps {
    repo(): CreatorProgramRepository;
    nowMs(): number;
    storagePolicy(catalogId: string): InventoryStoragePolicyEntry | undefined;
    findAccount(userId: string): Promise<LauncherAccountRecord | undefined>;
    grantsStopped(): Promise<boolean>;
    findCharacterId(userId: string): Promise<string | undefined>;
    readBalances(userId: string, characterId: string, catalogIds: string[]): Promise<Map<string, number>>;
    /** One inventory transaction of additions under `transactionId` (the claim id), `note` on its ledger row. */
    transact(input: { userId: string; characterId: string; transactionId: string; adds: Array<{ catalogId: string; quantity: number }>;
        removes: Array<{ catalogId: string; quantity: number }>; note: Record<string, unknown> }): Promise<void>;
    findLedgerRow(userId: string, characterId: string, transactionId: string): Promise<Record<string, any> | undefined>;
}

export interface KitInput { name?: unknown; description?: unknown; items?: unknown; archived?: unknown; expectedVersion?: unknown }
export interface CreatorInput {
    name?: unknown; userId?: unknown; active?: unknown; note?: unknown; supporterKitId?: unknown; perSupporterKitId?: unknown;
    milestones?: unknown; expectedVersion?: unknown;
}
export interface CodeInput { code?: unknown; creatorId?: unknown; active?: unknown; supporterKitId?: unknown; expectedVersion?: unknown }

export interface CreatorStats {
    supportersEver: number;
    supportingNow: number;
    claims: Record<CreatorClaimStatus, number>;
}

export interface CreatorProgramOverview {
    settings: CreatorProgramSettingsRecord;
    kits: CreatorRewardKitRecord[];
    creators: Array<CreatorRecord & { stats: CreatorStats }>;
    codes: CreatorCodeRecord[];
}

function Bad(message: string): CreatorProgramError {
    return new CreatorProgramError(400, "CREATOR_BAD_REQUEST", message);
}

function CleanText(value: unknown, max: number): string {
    return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";
}

function Name(value: unknown, what: string): string {
    const Text = CleanText(value, 64);
    if (Text.length === 0) throw Bad(`Give the ${what} a name (1 to 64 characters).`);
    return Text;
}

function OptionalText(value: unknown, max: number): string | undefined {
    const Text = CleanText(value, max);
    return Text.length > 0 ? Text : undefined;
}

/** The version a save read: a whole number from 1 (an update) or 0 (the settings before their first save). */
function ExpectedVersion(value: unknown, allowZero = false): number {
    if (!Number.isSafeInteger(value) || (value as number) < (allowZero ? 0 : 1)) throw Bad("Send the version you read (expectedVersion).");
    return value as number;
}

function OptionalId(value: unknown, pattern: RegExp, what: string): string | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string" || !pattern.test(value)) throw Bad(`That is not a ${what} id.`);
    return value;
}

function Hash(...parts: string[]): string {
    return crypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}

/** The claim ids: the same reward always gets the same id, so it can be claimed once. */
export function SupporterClaimId(scope: "account" | "creator", userId: string, creatorId: string): string {
    return scope === "account" ? `crs-${Hash("supporter", userId)}` : `crs-${Hash("supporter", userId, creatorId)}`;
}
export function PerSupporterClaimId(creatorId: string, supporterUserId: string): string {
    return `crp-${Hash("per-supporter", creatorId, supporterUserId)}`;
}
export function MilestoneClaimId(creatorId: string, supporters: number): string {
    return `crm-${Hash("milestone", creatorId, String(supporters))}`;
}
const CLAIM_ID = /^cr[spm]-[0-9a-f]{32}$/;

/** A code as the game sends it: trimmed; letters, digits, _ . - only, 2 to 32 characters. */
export function NormalizeCreatorCode(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const Text = value.trim();
    return CODE_TEXT.test(Text) ? Text : undefined;
}

export class CreatorProgram {
    private readonly attempts = new Map<string, number[]>();
    private readonly delivering = new Set<string>();

    constructor(private readonly deps: CreatorProgramDeps) {}

    private iso(): string {
        return new Date(this.deps.nowMs()).toISOString();
    }

    async settings(): Promise<CreatorProgramSettingsRecord> {
        return (await this.deps.repo().getSettings()) ?? { ...DEFAULT_CREATOR_SETTINGS };
    }

    // ---- the dashboard ----

    async overview(): Promise<CreatorProgramOverview> {
        const Repo = this.deps.repo();
        const [Settings, Kits, Creators, Codes, Ever, Now, Claims] = await Promise.all([
            this.settings(), Repo.listKits(), Repo.listCreators(), Repo.listCodes(), Repo.countAllSupporters(), Repo.countCurrentSupporters(), Repo.countClaims(),
        ]);
        return {
            settings: Settings,
            kits: Kits,
            codes: Codes,
            creators: Creators.map((creator) => {
                const ClaimCounts: Record<CreatorClaimStatus, number> = { pending: 0, granted: 0, failed: 0 };
                for (const Row of Claims) if (Row.creatorId === creator.creatorId) ClaimCounts[Row.status] += Row.count;
                return { ...creator, stats: { supportersEver: Ever[creator.creatorId] ?? 0, supportingNow: Now[creator.creatorId] ?? 0, claims: ClaimCounts } };
            }),
        };
    }

    async saveSettings(input: { enabled?: unknown; supporterRewardScope?: unknown; expectedVersion?: unknown }, actor: string): Promise<CreatorProgramSettingsRecord> {
        if (typeof input.enabled !== "boolean") throw Bad("Send enabled (true or false).");
        if (input.supporterRewardScope !== "account" && input.supporterRewardScope !== "creator") throw Bad("supporterRewardScope is account or creator.");
        const Expected = ExpectedVersion(input.expectedVersion, true);
        const Record: CreatorProgramSettingsRecord = {
            enabled: input.enabled, supporterRewardScope: input.supporterRewardScope, version: Expected + 1, updatedAt: this.iso(), updatedBy: actor,
        };
        if (!(await this.deps.repo().saveSettings(Record, Expected))) {
            throw new CreatorProgramError(409, "VERSION_CONFLICT", "The settings changed since you read them; reload and try again.");
        }
        return Record;
    }

    /** The kit lines: known to the game, stackable, within the game's ceiling, one Platinum line at most. */
    private kitLines(value: unknown): CreatorKitLine[] {
        if (!Array.isArray(value) || value.length === 0 || value.length > CREATOR_KIT_MAX_LINES) throw Bad(`A kit holds 1 to ${CREATOR_KIT_MAX_LINES} lines.`);
        const Seen = new Set<string>();
        const Lines = value.map((line: any): CreatorKitLine => {
            const CatalogId = line?.catalogId;
            const Amount = line?.amount;
            if (typeof CatalogId !== "string" || !CATALOG_ID.test(CatalogId)) throw new CreatorProgramError(400, "ITEM_UNKNOWN", "An item id is not valid.");
            if (Seen.has(CatalogId)) throw Bad("Each item may appear once in a kit.");
            Seen.add(CatalogId);
            if (CatalogId === PLATINUM_AGGREGATE_ID) throw new CreatorProgramError(400, "ITEM_NOT_ALLOWED", "Use a Platinum bucket (for example CURRENCY_PLATINUM_CS), not the total.");
            const Policy = this.deps.storagePolicy(CatalogId);
            if (Policy === undefined) throw new CreatorProgramError(400, "ITEM_UNKNOWN", `${CatalogId} is not known to the game.`);
            if (Policy.storage !== "stacked") throw new CreatorProgramError(400, "ITEM_NOT_ALLOWED", `${CatalogId}: only currencies and stackable items can be in a kit.`);
            const Ceiling = Policy.maxQuantity > 0 ? Math.min(Policy.maxQuantity, GRANT_BALANCE_CEILING) : GRANT_BALANCE_CEILING;
            if (!Number.isSafeInteger(Amount) || Amount < 1 || Amount > Math.min(MAX_GRANT_LINE_AMOUNT, Ceiling)) {
                throw Bad(`${CatalogId}: the amount is a whole number from 1 to ${Math.min(MAX_GRANT_LINE_AMOUNT, Ceiling)}.`);
            }
            const Label = OptionalText(line?.label, 80);
            return { catalogId: CatalogId, amount: Amount, ...(Label !== undefined ? { label: Label } : {}) };
        });
        if (Lines.filter((line) => IsPlatinumCatalogId(line.catalogId)).length > 1) throw new CreatorProgramError(400, "ITEM_NOT_ALLOWED", "Put Platinum in one line.");
        return Lines;
    }

    async createKit(input: KitInput, actor: string): Promise<CreatorRewardKitRecord> {
        const Now = this.iso();
        const Description = OptionalText(input.description, 500);
        const Record: CreatorRewardKitRecord = {
            kitId: `kit-${crypto.randomBytes(6).toString("hex")}`, name: Name(input.name, "kit"), ...(Description !== undefined ? { description: Description } : {}),
            items: this.kitLines(input.items), archived: false, createdAt: Now, createdBy: actor, updatedAt: Now, updatedBy: actor, version: 1,
        };
        if (!(await this.deps.repo().insertKit(Record))) throw new CreatorProgramError(409, "VERSION_CONFLICT", "That kit id is taken; try again.");
        return Record;
    }

    async updateKit(kitId: string, input: KitInput, actor: string): Promise<CreatorRewardKitRecord> {
        const Before = KIT_ID.test(kitId) ? await this.deps.repo().findKit(kitId) : undefined;
        if (Before === undefined) throw new CreatorProgramError(404, "KIT_NOT_FOUND", "No kit with that id.");
        const Expected = ExpectedVersion(input.expectedVersion);
        if (input.archived !== undefined && typeof input.archived !== "boolean") throw Bad("archived is true or false.");
        const Description = OptionalText(input.description, 500);
        const Record: CreatorRewardKitRecord = {
            ...Before, name: Name(input.name, "kit"), items: this.kitLines(input.items), archived: input.archived === undefined ? Before.archived : input.archived,
            updatedAt: this.iso(), updatedBy: actor, version: Expected + 1,
        };
        delete Record.description;
        if (Description !== undefined) Record.description = Description;
        if (!(await this.deps.repo().replaceKit(Record, Expected))) {
            throw new CreatorProgramError(409, "VERSION_CONFLICT", "The kit changed since you read it; reload and try again.");
        }
        return Record;
    }

    /** A kit a creator or code links to: it exists, and a newly made link may not name an archived kit. */
    private async linkedKit(value: unknown, previous: string | undefined, what: string): Promise<string | undefined> {
        const KitId = OptionalId(value, KIT_ID, "kit");
        if (KitId === undefined) return undefined;
        const Kit = await this.deps.repo().findKit(KitId);
        if (Kit === undefined) throw new CreatorProgramError(404, "KIT_NOT_FOUND", `The ${what} kit does not exist.`);
        if (Kit.archived && KitId !== previous) throw new CreatorProgramError(409, "KIT_ARCHIVED", `The ${what} kit "${Kit.name}" is archived.`);
        return KitId;
    }

    private async milestones(value: unknown, previous: CreatorMilestone[]): Promise<CreatorMilestone[]> {
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value) || value.length > CREATOR_MAX_MILESTONES) throw Bad(`Up to ${CREATOR_MAX_MILESTONES} milestones.`);
        const Seen = new Set<number>();
        const Out: CreatorMilestone[] = [];
        for (const Entry of value as any[]) {
            const Supporters = Entry?.supporters;
            if (!Number.isSafeInteger(Supporters) || Supporters < 1 || Supporters > 1_000_000) throw Bad("A milestone is a number of supporters from 1 to 1000000.");
            if (Seen.has(Supporters)) throw Bad(`Two milestones at ${Supporters} supporters.`);
            Seen.add(Supporters);
            const Previous = previous.find((milestone) => milestone.supporters === Supporters)?.kitId;
            const KitId = await this.linkedKit(Entry?.kitId, Previous, `${Supporters}-supporter milestone`);
            if (KitId === undefined) throw Bad(`Pick a kit for the ${Supporters}-supporter milestone.`);
            Out.push({ supporters: Supporters, kitId: KitId });
        }
        return Out.sort((a, b) => a.supporters - b.supporters);
    }

    private async creatorAccount(value: unknown): Promise<string | undefined> {
        if (value === undefined || value === null || value === "") return undefined;
        if (typeof value !== "string" || !USER_ID.test(value)) throw Bad("That is not an account id.");
        if ((await this.deps.findAccount(value)) === undefined) throw new CreatorProgramError(404, "ACCOUNT_NOT_FOUND", "No account with that id.");
        return value;
    }

    private async creatorFields(input: CreatorInput, before: CreatorRecord | undefined): Promise<Omit<CreatorRecord,
        "creatorId" | "createdAt" | "createdBy" | "updatedAt" | "updatedBy" | "version">> {
        if (input.active !== undefined && typeof input.active !== "boolean") throw Bad("active is true or false.");
        const UserId = await this.creatorAccount(input.userId);
        const Note = OptionalText(input.note, 500);
        const SupporterKitId = await this.linkedKit(input.supporterKitId, before?.supporterKitId, "supporter");
        const PerSupporterKitId = await this.linkedKit(input.perSupporterKitId, before?.perSupporterKitId, "per-supporter");
        return {
            name: Name(input.name, "creator"),
            ...(UserId !== undefined ? { userId: UserId } : {}),
            active: input.active === undefined ? before?.active ?? true : input.active,
            ...(Note !== undefined ? { note: Note } : {}),
            ...(SupporterKitId !== undefined ? { supporterKitId: SupporterKitId } : {}),
            ...(PerSupporterKitId !== undefined ? { perSupporterKitId: PerSupporterKitId } : {}),
            milestones: await this.milestones(input.milestones, before?.milestones ?? []),
        };
    }

    async createCreator(input: CreatorInput, actor: string): Promise<CreatorRecord> {
        const Now = this.iso();
        const Record: CreatorRecord = {
            creatorId: `cr-${crypto.randomBytes(6).toString("hex")}`, ...(await this.creatorFields(input, undefined)),
            createdAt: Now, createdBy: actor, updatedAt: Now, updatedBy: actor, version: 1,
        };
        if (!(await this.deps.repo().insertCreator(Record))) throw new CreatorProgramError(409, "VERSION_CONFLICT", "That creator id is taken; try again.");
        return Record;
    }

    async updateCreator(creatorId: string, input: CreatorInput, actor: string): Promise<CreatorRecord> {
        const Before = CREATOR_ID.test(creatorId) ? await this.deps.repo().findCreator(creatorId) : undefined;
        if (Before === undefined) throw new CreatorProgramError(404, "CREATOR_NOT_FOUND", "No creator with that id.");
        const Expected = ExpectedVersion(input.expectedVersion);
        const Record: CreatorRecord = {
            creatorId, ...(await this.creatorFields(input, Before)),
            createdAt: Before.createdAt, createdBy: Before.createdBy, updatedAt: this.iso(), updatedBy: actor, version: Expected + 1,
        };
        if (!(await this.deps.repo().replaceCreator(Record, Expected))) {
            throw new CreatorProgramError(409, "VERSION_CONFLICT", "The creator changed since you read it; reload and try again.");
        }
        // A newly linked account or a new milestone may already be reached: pay what is due now.
        if (Record.active) await this.payMilestones(Record, undefined);
        return Record;
    }

    async createCode(input: CodeInput, actor: string): Promise<CreatorCodeRecord> {
        const Code = NormalizeCreatorCode(input.code);
        if (Code === undefined) throw Bad("A code is 2 to 32 letters, digits, _ . or -.");
        const CreatorId = OptionalId(input.creatorId, CREATOR_ID, "creator");
        const Creator = CreatorId === undefined ? undefined : await this.deps.repo().findCreator(CreatorId);
        if (Creator === undefined) throw new CreatorProgramError(404, "CREATOR_NOT_FOUND", "Pick the creator this code belongs to.");
        const KitId = await this.linkedKit(input.supporterKitId, undefined, "supporter");
        const Now = this.iso();
        const Record: CreatorCodeRecord = {
            code: Code, creatorId: Creator.creatorId, active: input.active === false ? false : true, ...(KitId !== undefined ? { supporterKitId: KitId } : {}),
            createdAt: Now, createdBy: actor, updatedAt: Now, updatedBy: actor, version: 1,
        };
        if (!(await this.deps.repo().insertCode(Record))) throw new CreatorProgramError(409, "CODE_TAKEN", `The code ${Code} exists already (codes ignore case).`);
        return Record;
    }

    /** A code's switch and kit; its text and creator never change (make a new code instead). */
    async updateCode(code: string, input: CodeInput, actor: string): Promise<CreatorCodeRecord> {
        const Before = NormalizeCreatorCode(code) === undefined ? undefined : await this.deps.repo().findCode(code);
        if (Before === undefined) throw new CreatorProgramError(404, "CODE_NOT_FOUND", "No such code.");
        const Expected = ExpectedVersion(input.expectedVersion);
        if (typeof input.active !== "boolean") throw Bad("Send active (true or false).");
        const KitId = await this.linkedKit(input.supporterKitId, Before.supporterKitId, "supporter");
        const Record: CreatorCodeRecord = { ...Before, active: input.active, updatedAt: this.iso(), updatedBy: actor, version: Expected + 1 };
        delete Record.supporterKitId;
        if (KitId !== undefined) Record.supporterKitId = KitId;
        if (!(await this.deps.repo().replaceCode(Record, Expected))) {
            throw new CreatorProgramError(409, "VERSION_CONFLICT", "The code changed since you read it; reload and try again.");
        }
        return Record;
    }

    /**
     * [2026-11-07] Deletes a code nobody has used: no player ever supported a creator through it
     * and nobody supports through it now. A used code stays (supporters and claims name it); switch it off instead.
     */
    async deleteCode(code: string, input: { expectedVersion?: unknown }): Promise<{ deleted: CreatorCodeRecord }> {
        const Before = NormalizeCreatorCode(code) === undefined ? undefined : await this.deps.repo().findCode(code);
        if (Before === undefined) throw new CreatorProgramError(404, "CODE_NOT_FOUND", "No such code.");
        const Expected = ExpectedVersion(input.expectedVersion);
        const Uses = await this.deps.repo().countCodeUses(Before.code);
        if (Uses > 0) {
            throw new CreatorProgramError(409, "CODE_IN_USE", `Players used the code ${Before.code}, so it is kept with their history. Switch it off instead.`);
        }
        if (!(await this.deps.repo().deleteCode(Before.code, Expected))) {
            throw new CreatorProgramError(409, "VERSION_CONFLICT", "The code changed since you read it; reload and try again.");
        }
        return { deleted: Before };
    }

    /**
     * [2026-11-07] Deletes a creator with no codes left, no supporter ever and no reward claim. A creator with history stays; switch it
     * off instead. Its kits are not touched (kits are shared and archived on their own).
     */
    async deleteCreator(creatorId: string, input: { expectedVersion?: unknown }): Promise<{ deleted: CreatorRecord }> {
        const Repo = this.deps.repo();
        const Before = CREATOR_ID.test(creatorId) ? await Repo.findCreator(creatorId) : undefined;
        if (Before === undefined) throw new CreatorProgramError(404, "CREATOR_NOT_FOUND", "No creator with that id.");
        const Expected = ExpectedVersion(input.expectedVersion);
        const [Codes, Ever, Now, Claims] = await Promise.all([
            Repo.listCodes(), Repo.countSupporters(creatorId), Repo.countCurrentSupporters(), Repo.listClaims({ creatorId, limit: 1 }),
        ]);
        const Own = Codes.filter((entry) => entry.creatorId === creatorId);
        if (Own.length > 0) {
            throw new CreatorProgramError(409, "CREATOR_HAS_CODES", `${Before.name} still has ${Own.length === 1 ? "the code" : "the codes"} ${Own.map((entry) => entry.code).join(", ")}. Delete ${Own.length === 1 ? "it" : "them"} first.`);
        }
        if (Ever > 0 || (Now[creatorId] ?? 0) > 0 || Claims.length > 0) {
            throw new CreatorProgramError(409, "CREATOR_IN_USE", `${Before.name} has supporters or reward claims, so the creator is kept with that history. Switch it off instead.`);
        }
        if (!(await Repo.deleteCreator(creatorId, Expected))) {
            throw new CreatorProgramError(409, "VERSION_CONFLICT", "The creator changed since you read it; reload and try again.");
        }
        return { deleted: Before };
    }

    async listClaims(query: { creatorId?: unknown; status?: unknown; kind?: unknown; userId?: unknown; before?: unknown; limit?: unknown }): Promise<CreatorClaimRecord[]> {
        const Filter: CreatorClaimFilter = { limit: CREATOR_MAX_CLAIMS_LIST };
        const CreatorId = OptionalId(query.creatorId, CREATOR_ID, "creator");
        if (CreatorId !== undefined) Filter.creatorId = CreatorId;
        if (query.status !== undefined && query.status !== "") {
            if (query.status !== "pending" && query.status !== "granted" && query.status !== "failed") throw Bad("status is pending, granted or failed.");
            Filter.status = query.status;
        }
        if (query.kind !== undefined && query.kind !== "") {
            if (query.kind !== "supporter" && query.kind !== "per_supporter" && query.kind !== "milestone") throw Bad("kind is supporter, per_supporter or milestone.");
            Filter.kind = query.kind;
        }
        const UserId = OptionalId(query.userId, USER_ID, "account");
        if (UserId !== undefined) Filter.userId = UserId;
        if (typeof query.before === "string" && Number.isFinite(Date.parse(query.before))) Filter.before = query.before;
        const Limit = Number(query.limit);
        if (Number.isSafeInteger(Limit) && Limit >= 1 && Limit <= CREATOR_MAX_CLAIMS_LIST) Filter.limit = Limit;
        return this.deps.repo().listClaims(Filter);
    }

    async listSupporters(creatorId: string): Promise<CreatorSupporterRecord[]> {
        if (!CREATOR_ID.test(creatorId) || (await this.deps.repo().findCreator(creatorId)) === undefined) {
            throw new CreatorProgramError(404, "CREATOR_NOT_FOUND", "No creator with that id.");
        }
        return this.deps.repo().listSupporters(creatorId, 500);
    }

    /** The operator tries a pending or failed claim again. */
    async retryClaim(claimId: string): Promise<CreatorClaimRecord> {
        const Claim = CLAIM_ID.test(claimId) ? await this.deps.repo().findClaim(claimId) : undefined;
        if (Claim === undefined) throw new CreatorProgramError(404, "CLAIM_NOT_FOUND", "No claim with that id.");
        if (Claim.status === "granted") throw new CreatorProgramError(409, "CLAIM_NOT_RETRYABLE", "That claim was paid already.");
        return this.deliver(Claim);
    }

    // ---- the game ----

    /** The code the player supports, as the game shows it ("" when none, or when the code or creator is switched off). */
    async currentCode(userId: string): Promise<string> {
        const Settings = await this.settings();
        if (!Settings.enabled) return "";
        const Support = await this.deps.repo().findSupport(userId);
        if (Support === undefined) return "";
        const [Code, Creator] = await Promise.all([this.deps.repo().findCode(Support.code), this.deps.repo().findCreator(Support.creatorId)]);
        return Code?.active === true && Creator?.active === true ? Code.code : "";
    }

    private allowAttempt(userId: string): boolean {
        const Now = this.deps.nowMs();
        const Recent = (this.attempts.get(userId) ?? []).filter((at) => Now - at < CREATOR_ATTEMPT_WINDOW_MS);
        if (Recent.length >= CREATOR_ATTEMPTS) {
            this.attempts.set(userId, Recent);
            return false;
        }
        Recent.push(Now);
        this.attempts.set(userId, Recent);
        if (this.attempts.size > 10_000) {
            for (const [Key, Times] of this.attempts) if (Times.every((at) => Now - at >= CREATOR_ATTEMPT_WINDOW_MS)) this.attempts.delete(Key);
        }
        return true;
    }

    /** The game's POST /creator: the player now supports the code's creator, and the rewards that are due are claimed and paid. */
    async setCreator(userId: string, slug: unknown): Promise<SetCreatorResult> {
        const Settings = await this.settings();
        if (!Settings.enabled) return { success: false, reason: "disabled" };
        if (!this.allowAttempt(userId)) return { success: false, reason: "ratelimited" };
        const Text = NormalizeCreatorCode(slug);
        if (Text === undefined) return { success: false, reason: "notfound" };
        const Repo = this.deps.repo();
        const Code = await Repo.findCode(Text);
        const Creator = Code?.active === true ? await Repo.findCreator(Code.creatorId) : undefined;
        if (Code === undefined || Creator === undefined || !Creator.active) return { success: false, reason: "notfound" };
        if (Creator.userId === userId) return { success: false, reason: "self" };

        const Now = this.iso();
        const Current = await Repo.findSupport(userId);
        const Changed = Current?.creatorId !== Creator.creatorId || Current?.code !== Code.code;
        if (Changed) {
            await Repo.saveSupport({
                userId, creatorId: Creator.creatorId, code: Code.code, since: Now, firstSetAt: Current?.firstSetAt ?? Now,
                changes: (Current?.changes ?? 0) + (Current === undefined ? 0 : 1),
            });
        }
        const NewSupporter = await Repo.addSupporter({ creatorId: Creator.creatorId, userId, code: Code.code, firstAt: Now });
        logger.info(`[CreatorProgram] support user=${userId} code=${Code.code} creator=${Creator.creatorId} changed=${Changed} newSupporter=${NewSupporter}`);

        const Claims: CreatorClaimRecord[] = [];
        const SupporterKitId = Code.supporterKitId ?? Creator.supporterKitId;
        if (SupporterKitId !== undefined) {
            const Claim = await this.claim("supporter", SupporterClaimId(Settings.supporterRewardScope, userId, Creator.creatorId), userId, userId, Creator, Code.code, SupporterKitId);
            if (Claim !== undefined) Claims.push(Claim);
        }
        if (NewSupporter && Creator.userId !== undefined && Creator.perSupporterKitId !== undefined) {
            const Claim = await this.claim("per_supporter", PerSupporterClaimId(Creator.creatorId, userId), Creator.userId, userId, Creator, Code.code, Creator.perSupporterKitId);
            if (Claim !== undefined) Claims.push(Claim);
        }
        if (NewSupporter) Claims.push(...await this.payMilestones(Creator, { userId, code: Code.code }, true));
        for (const Claim of Claims) await this.deliverQuietly(Claim);
        return { success: true, code: Code.code, creatorId: Creator.creatorId, changed: Changed };
    }

    /** Claims (and, unless `deferDelivery`, pays) every milestone of the creator that its supporter count has reached. */
    private async payMilestones(creator: CreatorRecord, cause: { userId: string; code: string } | undefined, deferDelivery = false): Promise<CreatorClaimRecord[]> {
        if (creator.userId === undefined || creator.milestones.length === 0) return [];
        const Supporters = await this.deps.repo().countSupporters(creator.creatorId);
        const Claims: CreatorClaimRecord[] = [];
        for (const Milestone of creator.milestones) {
            if (Milestone.supporters > Supporters) continue;
            const Claim = await this.claim("milestone", MilestoneClaimId(creator.creatorId, Milestone.supporters), creator.userId,
                cause?.userId ?? "", creator, cause?.code ?? "", Milestone.kitId, Milestone.supporters);
            if (Claim !== undefined) Claims.push(Claim);
        }
        if (!deferDelivery) for (const Claim of Claims) await this.deliverQuietly(Claim);
        return Claims;
    }

    /** Records a reward claim once. Returns it when this call made it (undefined when it existed already or the kit is gone). */
    private async claim(kind: CreatorClaimKind, claimId: string, recipientUserId: string, supporterUserId: string, creator: CreatorRecord,
        code: string, kitId: string, milestone?: number): Promise<CreatorClaimRecord | undefined> {
        const Kit = await this.deps.repo().findKit(kitId);
        if (Kit === undefined) {
            logger.warn(`[CreatorProgram] ${kind} reward skipped: kit ${kitId} of creator ${creator.creatorId} is missing`);
            return undefined;
        }
        const Now = this.iso();
        const Record: CreatorClaimRecord = {
            claimId, kind, recipientUserId, supporterUserId, creatorId: creator.creatorId, code, kitId,
            ...(milestone !== undefined ? { milestone } : {}), items: Kit.items.map((line) => ({ ...line })),
            status: "pending", attempts: 0, createdAt: Now, updatedAt: Now,
        };
        return (await this.deps.repo().insertClaim(Record)) ? Record : undefined;
    }

    /** Pays the account's pending claims (the game's GET /creator: when the player opens the game). Never throws. */
    async deliverPendingFor(userId: string): Promise<void> {
        try {
            const Pending = await this.deps.repo().listClaims({ userId, status: "pending", limit: 20 });
            for (const Claim of Pending) if (Claim.recipientUserId === userId) await this.deliverQuietly(Claim);
        } catch (error) {
            logger.error(`[CreatorProgram] pending rewards of ${userId} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private async deliverQuietly(claim: CreatorClaimRecord): Promise<void> {
        try {
            await this.deliver(claim);
        } catch (error) {
            logger.error(`[CreatorProgram] claim ${claim.claimId} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** Writes a claim's kit to its recipient once, or records why it waits (pending) or needs the operator (failed). */
    private async deliver(claim: CreatorClaimRecord): Promise<CreatorClaimRecord> {
        if (claim.status === "granted" || this.delivering.has(claim.claimId)) return claim;
        this.delivering.add(claim.claimId);
        try {
            const Outcome = await this.tryDeliver(claim);
            const Next = { status: Outcome.status, attempts: claim.attempts + 1, updatedAt: this.iso(),
                ...(Outcome.reason !== undefined ? { reason: Outcome.reason } : {}), ...(Outcome.status === "granted" ? { grantedAt: this.iso() } : {}) };
            const Written = await this.deps.repo().updateClaim(claim.claimId, claim.status, Next);
            const After = (await this.deps.repo().findClaim(claim.claimId)) ?? { ...claim, ...Next };
            logger.info(`[CreatorProgram] claim ${claim.claimId} kind=${claim.kind} to=${claim.recipientUserId} kit=${claim.kitId}`
                + ` ${claim.status}->${After.status}${Written ? "" : " (already moved)"}${Outcome.reason !== undefined ? `: ${Outcome.reason}` : ""}`);
            return After;
        } finally {
            this.delivering.delete(claim.claimId);
        }
    }

    private async tryDeliver(claim: CreatorClaimRecord): Promise<{ status: CreatorClaimStatus; reason?: string }> {
        if (await this.deps.grantsStopped()) return { status: "pending", reason: "Grants are stopped by the emergency switch." };
        const Account = await this.deps.findAccount(claim.recipientUserId);
        if (Account === undefined) return { status: "failed", reason: "The account no longer exists." };
        if (!IsAccountEligible(Account) || Account.deletion !== undefined) {
            return { status: "pending", reason: "The account may not receive rewards now (not allowed, disabled or leaving)." };
        }
        const CharacterId = await this.deps.findCharacterId(claim.recipientUserId);
        if (CharacterId === undefined) return { status: "pending", reason: "No character yet: paid after the first play." };
        const Ledger = await this.deps.findLedgerRow(claim.recipientUserId, CharacterId, claim.claimId);
        if (Ledger?.status === "completed") return { status: "granted" };
        const Ids = claim.items.map((line) => line.catalogId);
        const Balances = await this.deps.readBalances(claim.recipientUserId, CharacterId, Ids);
        for (const Line of claim.items) {
            const Policy = this.deps.storagePolicy(Line.catalogId);
            if (Policy === undefined || Policy.storage !== "stacked") return { status: "failed", reason: `${Line.catalogId} can no longer be granted.` };
            const Ceiling = Policy.maxQuantity > 0 ? Math.min(Policy.maxQuantity, GRANT_BALANCE_CEILING) : GRANT_BALANCE_CEILING;
            const Before = Balances.get(Line.catalogId) ?? 0;
            if (Before + Line.amount > Ceiling) return { status: "failed", reason: `${Line.catalogId}: the player has ${Before}, the game holds at most ${Ceiling}.` };
        }
        try {
            await this.deps.transact({
                userId: claim.recipientUserId, characterId: CharacterId, transactionId: claim.claimId,
                adds: claim.items.map((line) => ({ catalogId: line.catalogId, quantity: line.amount })), removes: [],
                note: { creatorReward: { claimId: claim.claimId, kind: claim.kind, creatorId: claim.creatorId, code: claim.code, kitId: claim.kitId,
                    supporterUserId: claim.supporterUserId, ...(claim.milestone !== undefined ? { milestone: claim.milestone } : {}) } },
            });
            return { status: "granted" };
        } catch (error) {
            if (error instanceof GrantError && error.code === "GRANTS_STOPPED") return { status: "pending", reason: "Grants are stopped by the emergency switch." };
            return { status: "failed", reason: error instanceof Error ? error.message.slice(0, 300) : "The reward could not be written." };
        }
    }
}
